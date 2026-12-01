// fund-and-exit.mjs — fund gas and drain the founder's positions in one burst.
//
//   node fund-and-exit.mjs --address 0x2134...                  # read-only plan
//   node fund-and-exit.mjs --send --chain arbitrum --key-dir C:\Users\rickc\ob-keys
//   node fund-and-exit.mjs --send --chain polygon --max-gwei 700 --key-dir ...
//
// Keys are never chosen by file name. Every file in --key-dir (default ".") is
// read once, its address derived, and the file whose address matches the
// expected founder / president address is used. A missing key, a mismatched
// key, or two files deriving the same address stops the run before anything is
// signed.
//
// Safety properties:
//  * Every transaction is signed before any wei moves.
//  * The plan is rebuilt from live state on every run, so a partial run
//    resumes: a step whose precondition is already satisfied is skipped.
//  * Once any transaction has been broadcast the chain is never restarted —
//    receipts are polled across the failover list and the run reports.
//  * Broadcast errors are classified; nothing spins on "nonce too low".

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { JsonRpcProvider, Wallet, Contract, Interface, formatEther, formatUnits } from 'ethers';

const argv = process.argv;
const flag = (n) => argv.includes(n);
const opt = (n, d) => { const i = argv.indexOf(n); return i > -1 ? argv[i + 1] : d; };
const SEND = flag('--send');
const ONLY = opt('--chain', '');
const NO_FUND = flag('--no-fund');
const COLLECTOR = opt('--collector', '0x062A30E755cC3633EeCd3cDa505725aa50ef222C');
const ADDRESS_ONLY = opt('--address', '');
const KEY_DIR = opt('--key-dir', '.');
const MAX_GWEI = Number(opt('--max-gwei', '0'));

// The only two keys this script may spend from. Everything else in the key
// folder is ignored, so a renamed or inverted key file cannot be used by
// accident.
const EXPECTED_FOUNDER = '0x213490a7C0E1681ad4239FBbE829994aeEecd193';
const EXPECTED_PRESIDENT = '0x062A30E755cC3633EeCd3cDa505725aa50ef222C';
// AMM removeLiquidity enforces `block.timestamp > deadline` => revert, so a zero
// deadline always reverts. Give an hour of headroom for the funding wait.
const DEADLINE = BigInt(Math.floor(Date.now() / 1000) + 3600);

// Measured on Polygon: claimRewards 237,295 and unstake 246,265. The old limits
// (200k/220k) reverted out of gas there. These are ceilings; only gas used is
// paid, and the excess costs nothing at 100-500 gwei.
const GAS = { claim: 400000n, approve: 100000n, unstake: 400000n, remove: 400000n, transfer: 120000n };

const I = {
  pool: new Interface([
    'function getUserStake(uint256,address) view returns (uint256 amount,uint256 rewardDebt,uint256 pendingImmediate,uint256 vestingTotal,uint256 vestingClaimed,uint256 vestingStart,uint256 stakeTimestamp)',
    'function pendingRewards(uint256,address) view returns (uint256 immediate,uint256 vested,uint256 vestingRemaining)',
    'function claimRewards(uint256)',
    'function unstake(uint256,uint256)',
  ]),
  amm: new Interface([
    'function removeLiquidity(address,address,uint256,uint256,uint256,uint256)',
    'function removeLiquidity(address,address,uint256,uint256,uint256,uint256,address)',
  ]),
  erc20: new Interface([
    'function balanceOf(address) view returns (uint256)',
    'function approve(address,uint256) returns (bool)',
    'function transfer(address,uint256) returns (bool)',
  ]),
  pair: new Interface(['function totalSupply() view returns (uint256)', 'function balanceOf(address) view returns (uint256)']),
};

const CHAINS = [
  { key: 'l1', name: 'OmniCoin L1', id: 88008, rpcs: ['https://rpc.omnicoin.net'],
    pool: '0x3e3FB3416236fCab0dB9A45171c5532Aff665EC8', amm: '0xDca3809D05c9F00A18E60c2e1D6e113F91969748',
    pair: '0xc2aab143574099d7420A7a4cE4dc6c91a2a0fDf5', xom: '0x1eE61487F08F715055358A1F020A86c9E571ED78',
    usdc: '0x81f4072fcca24d373ffcb34c248995dfc6c1219c', poolId: 6,
    gasCap: 1000000000000n, flatBuffer: 0n },
  { key: 'ethereum', name: 'Ethereum', id: 1, rpcs: ['https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org', 'https://rpc.mevblocker.io'],
    pool: '0x4F1CbE46d42e2F880aE1aE8c091c9BA365bC0B33', amm: '0x958b07d5C302338C8302c6b5a1Bff49bbF9aa934',
    pair: '0x425DF6b845F24f96CBAf308B167A1a458102F648', xom: '0x2E37f5a6D09D575e287A742062DAfEeb1A0721a2',
    usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', poolId: 0,
    gasCap: 1000000000000000n, flatBuffer: 0n },
  { key: 'arbitrum', name: 'Arbitrum', id: 42161, rpcs: ['https://arb1.arbitrum.io/rpc', 'https://arbitrum.drpc.org', 'https://arbitrum-one-rpc.publicnode.com'],
    pool: '0x9D4C97BF6C8064D32e8Fa9DEC5364ff2dC01aB7f', amm: '0x50356d70A06A8850D3F4b98b9cA92083dd97747B',
    pair: '0xb9b602d51e411cf9D65bD2CFF0528Fe8B8f484b2', xom: '0x79B7480feEb8fD4509993c78ef8DdE9786Fc9ded',
    usdc: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', poolId: 0,
    gasCap: 300000000000000n, flatBuffer: 40000000000000n },
  { key: 'base', name: 'Base', id: 8453, rpcs: ['https://mainnet.base.org', 'https://base.publicnode.com', 'https://base.drpc.org'],
    pool: '0xdB993473060739a523c5c3fdDCf8705BaF84a1DF', amm: '0x9D4C97BF6C8064D32e8Fa9DEC5364ff2dC01aB7f',
    pair: '0x8Bf4142F6C1B3F9938390658E1a73CC49139e336', xom: '0x79B7480feEb8fD4509993c78ef8DdE9786Fc9ded',
    usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', poolId: 0,
    gasCap: 300000000000000n, flatBuffer: 40000000000000n },
  { key: 'polygon', name: 'Polygon', id: 137, rpcs: ['https://polygon-bor-rpc.publicnode.com', 'https://polygon.drpc.org', 'https://1rpc.io/matic'],
    pool: '0xdB993473060739a523c5c3fdDCf8705BaF84a1DF', amm: '0x9D4C97BF6C8064D32e8Fa9DEC5364ff2dC01aB7f',
    pair: '0x8Bf4142F6C1B3F9938390658E1a73CC49139e336', xom: '0x4aA156F02bd5edd0c1Ed2719E525998B4Ba8fA17',
    usdc: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', poolId: 0,
    gasCap: 1500000000000000000n, flatBuffer: 2000000000000000n },
];


/** Derive the key in one file, or null if it is not a plain 32-byte hex key. */
function tryKeyFile(file) {
  try {
    if (!statSync(file).isFile() || statSync(file).size > 8192) return null;
    let raw = readFileSync(file, 'utf8').trim();
    if (raw.startsWith('{')) raw = JSON.parse(raw).privateKey || '';
    raw = raw.replace(/^0x/, '').replace(/\s+/g, '');
    if (!/^[0-9a-fA-F]{64}$/.test(raw)) return null;
    return { wallet: new Wallet('0x' + raw), file };
  } catch { return null; }
}

/**
 * Find the one key file in `dir` that derives `expected`. Never selects by
 * name: the folder is allowed to contain unrelated keys, and the file names
 * there have been inverted before.
 */
function resolveKey(dir, expected, label) {
  const want = expected.toLowerCase();
  const hits = [];
  for (const name of readdirSync(dir)) hits.push(...[tryKeyFile(join(dir, name))].filter(Boolean));
  const match = hits.filter(h => h.wallet.address.toLowerCase() === want);
  if (match.length === 0) {
    throw new Error(`no key file in ${dir} derives the ${label} address ${expected}`);
  }
  if (match.length > 1) {
    throw new Error(`${match.length} files in ${dir} derive the ${label} address ${expected}: ${match.map(m => m.file).join(', ')} — refusing`);
  }
  console.log(`   ${label.padEnd(9)} ${match[0].wallet.address} from ${match[0].file}`);
  return match[0].wallet;
}

const fmt = (v, d = 18) => Number(formatUnits(v, d)).toLocaleString('en-US', { maximumFractionDigits: 2 });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let broadcastStarted = false; // set once anything has been sent on the current chain
let PRESIDENT = null;        // resolved from --key-dir by address, never by file name

async function gather(chain, founder, provider) {
  const pool = new Contract(chain.pool, I.pool, provider);
  const pair = new Contract(chain.pair, I.pair, provider);
  const xom = new Contract(chain.xom, I.erc20, provider);
  const usdc = new Contract(chain.usdc, I.erc20, provider);
  const st = await pool.getUserStake(chain.poolId, founder);
  const pr = await pool.pendingRewards(chain.poolId, founder);
  const lpFree = await pair.balanceOf(founder);
  const supply = await pair.totalSupply();
  const lpTotal = lpFree + st[0];
  const pairXom = await xom.balanceOf(chain.pair);
  const pairUsdc = await usdc.balanceOf(chain.pair);
  return {
    st, pr, lpFree, lpTotal,
    xomBal: await xom.balanceOf(founder),
    usdcBal: await usdc.balanceOf(founder),
    claim: pr[0] + pr[1],
    xomOut: supply > 0n ? (lpTotal * pairXom) / supply : 0n,
    usdcOut: supply > 0n ? (lpTotal * pairUsdc) / supply : 0n,
    pairXom, pairUsdc,
  };
}

function planOf(chain, g) {
  const txs = [];
  // L1 runs the RWAAMM (7 args incl. onBehalfOf); remotes run the
  // permissionless AMM (6 args). Amount minimums stay 0 on purpose: we are
  // removing 95-99% of each pair's LP, so the caller sets the price in its
  // own removal and there is no counterparty to slip against.
  const removeData = chain.key === 'l1'
    ? I.amm.encodeFunctionData(
        I.amm.getFunction('removeLiquidity(address,address,uint256,uint256,uint256,uint256,address)'),
        [chain.xom, chain.usdc, g.lpTotal, 0n, 0n, DEADLINE, '0x0000000000000000000000000000000000000000'])
    : I.amm.encodeFunctionData(
        I.amm.getFunction('removeLiquidity(address,address,uint256,uint256,uint256,uint256)'),
        [chain.xom, chain.usdc, g.lpTotal, 0n, 0n, DEADLINE]);
  if (g.claim > 0n) txs.push({ label: 'claimRewards', to: chain.pool, data: I.pool.encodeFunctionData('claimRewards', [chain.poolId]), gas: GAS.claim });
  // The LP token IS the pool; removeLiquidity on the AMM calls transferFrom, so
  // the token sees the AMM as msg.sender and checks allowance[user][AMM].
  // Approving the pair leaves that allowance at 0 (ERC20InsufficientAllowance
  // 0xfb8f41b2) and the removal reverts at ~38k gas.
  if (g.lpTotal > 0n) txs.push({ label: 'approve LP', to: chain.pair, data: I.erc20.encodeFunctionData('approve', [chain.amm, g.lpTotal]), gas: GAS.approve });
  if (g.st[0] > 0n) txs.push({ label: 'unstake', to: chain.pool, data: I.pool.encodeFunctionData('unstake', [chain.poolId, g.st[0]]), gas: GAS.unstake });
  if (g.lpTotal > 0n) txs.push({ label: 'removeLiquidity', to: chain.amm, data: removeData, gas: GAS.remove });
  if (COLLECTOR) {
    const sweepXom = g.xomBal + g.claim + g.xomOut;
    const sweepUsdc = g.usdcBal + g.usdcOut;
    if (sweepXom > 0n) txs.push({ label: 'sweep XOM', to: chain.xom, data: I.erc20.encodeFunctionData('transfer', [COLLECTOR, sweepXom]), gas: GAS.transfer });
    if (sweepUsdc > 0n) txs.push({ label: 'sweep USDC', to: chain.usdc, data: I.erc20.encodeFunctionData('transfer', [COLLECTOR, sweepUsdc]), gas: GAS.transfer });
  }
  return txs;
}

/** Poll a receipt across every RPC in the chain's failover list. */
async function waitReceipt(hash, providers, timeoutMs = 180000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    for (const p of providers) {
      try { const rc = await p.getTransactionReceipt(hash); if (rc) return rc; } catch { /* try the next endpoint */ }
    }
    await sleep(2000);
  }
  return null;
}

async function run(chain, founderOrWallet, rpcUrl, providers) {
  const provider = new JsonRpcProvider(rpcUrl, chain.id, { staticNetwork: true });
  const founder = typeof founderOrWallet === 'string' ? founderOrWallet : founderOrWallet.address;
  const g = await gather(chain, founder, provider);
  const native = await provider.getBalance(founder);
  const fd = await provider.getFeeData();
  const maxFee = ((fd.maxFeePerGas ?? fd.gasPrice ?? 1000000000n) * 13n) / 10n || 1000000000n;
  const prio = fd.maxPriorityFeePerGas ?? (maxFee / 2n);
  const txs = planOf(chain, g);
  const totalGas = txs.reduce((a, t) => a + t.gas, 0n);
  const gasCost = totalGas * maxFee + chain.flatBuffer;
  // No tolerance: with 10% slack the last transaction in the burst could run
  // out of gas after the earlier ones have already spent it.
  const alreadyFunded = native >= gasCost;
  const need = (NO_FUND || alreadyFunded) ? 0n : (gasCost > native ? gasCost - native : 0n);
  const fund = need > chain.gasCap ? chain.gasCap : need;

  console.log(`\n[${chain.name}] via ${rpcUrl} | native ${formatEther(native)} | maxFee ${formatUnits(maxFee, 'gwei')} gwei`);
  console.log(`   claim ${fmt(g.claim)} XOM | staked LP ${g.st[0]} | free LP ${g.lpFree}`);
  console.log(`   pair holds ${fmt(g.pairXom)} XOM / ${fmt(g.pairUsdc, 6)} USDC; this position would withdraw ${fmt(g.xomOut)} XOM + ${fmt(g.usdcOut, 6)} USDC`);
  console.log(`   plan ${txs.length} tx: ${txs.map(t => t.label).join(' -> ') || '(nothing)'} | gas ${totalGas}`);
  console.log(`   gas cost ${formatEther(gasCost)} | need ${formatEther(need)} | fund ${formatEther(fund)}${need > chain.gasCap ? '   *** ABOVE CAP ***' : ''}${alreadyFunded && !NO_FUND ? '   (already funded)' : ''}`);
  if (MAX_GWEI > 0 && Number(formatUnits(maxFee, 'gwei')) > MAX_GWEI) { console.log(`   SKIPPED: gas above --max-gwei ${MAX_GWEI}`); return null; }
  if (!SEND) return { name: chain.name, fund };
  if (txs.length === 0) { console.log('   nothing left to do on this chain'); return null; }

  const signer = founderOrWallet.connect ? founderOrWallet.connect(provider) : founderOrWallet;
  const nonce0 = await provider.getTransactionCount(founder, 'pending');
  const signed = [];
  for (let i = 0; i < txs.length; i++) {
    signed.push(await signer.signTransaction({
      to: txs[i].to, data: txs[i].data, gasLimit: txs[i].gas, nonce: nonce0 + i,
      maxFeePerGas: maxFee, maxPriorityFeePerGas: prio, chainId: chain.id, type: 2,
    }));
  }

  if (fund > 0n) {
    broadcastStarted = true;
    const pres = PRESIDENT.connect(provider);
    if ((await provider.getBalance(pres.address)) <= fund) { console.error(`   president holds too little on ${chain.name} to fund this`); return null; }
    const fTx = await pres.sendTransaction({ to: founder, value: fund, maxFeePerGas: maxFee, maxPriorityFeePerGas: prio, chainId: chain.id });
    console.log(`   fund tx ${fTx.hash} (${formatEther(fund)})`);
    const rc = await waitReceipt(fTx.hash, providers, 180000);
    if (!rc) { console.error('   funding tx not mined yet; stopping before the burst'); return null; }
    console.log(`   funded in block ${rc.blockNumber} — bursting`);
  }

  // ---- burst: broadcast once, then wait. Never restarts the chain. ----
  broadcastStarted = true;
  const hashes = new Array(signed.length).fill(null);
  const failed = [];
  for (let i = 0; i < signed.length; i++) {
    for (let attempt = 0; attempt < 40 && !hashes[i]; attempt++) {
      try { hashes[i] = (await provider.broadcastTransaction(signed[i])).hash; }
      catch (e) {
        const m = (e.shortMessage || e.message || '').toLowerCase();
        if (m.includes('already known') || m.includes('nonce too low') || m.includes('already exists')) { hashes[i] = 'already-mined-or-used'; break; }
        if (m.includes('insufficient funds') || m.includes('nonce too high')) { await sleep(1000); continue; }
        hashes[i] = 'REJECTED: ' + (e.shortMessage || e.message);
        break;
      }
    }
  }
  for (let i = 0; i < signed.length; i++) {
    console.log(`   ${txs[i].label}: ${hashes[i] || 'NOT BROADCAST'}`);
    if (hashes[i] && !String(hashes[i]).startsWith('REJECTED') && hashes[i] !== 'already-mined-or-used') {
      const rc = await waitReceipt(hashes[i], providers, 180000);
      console.log(rc ? `      mined in block ${rc.blockNumber} status ${rc.status}` : '      no receipt after 3 minutes');
      if (rc && rc.status === 0) { failed.push(txs[i].label); console.error(`      *** ${txs[i].label} REVERTED`); }
    }
  }
  if (failed.length) { console.error(`   ${failed.length} transaction(s) reverted: ${failed.join(', ')} — re-run to resume`); process.exitCode = 1; }
  try {
    const after = await gather(chain, founder, provider);
    console.log(`   residual: ${fmt(after.xomBal)} XOM, ${fmt(after.usdcBal, 6)} USDC, staked ${after.st[0]}, free LP ${after.lpFree}`);
  } catch (e) { console.error(`   state read after the burst failed: ${e.shortMessage || e.message}`); }
  return null;
}

(async () => {
  // Resolve both keys up front so a wrong folder fails before any network call.
  let founder;
  try {
    if (SEND && ADDRESS_ONLY) throw new Error('--address is read-only; drop --send or drop --address');
    if (ADDRESS_ONLY) {
      founder = ADDRESS_ONLY;
    } else {
      console.log(`\nkeys in ${KEY_DIR}`);
      founder = resolveKey(KEY_DIR, EXPECTED_FOUNDER, 'founder');
      if (!NO_FUND) PRESIDENT = resolveKey(KEY_DIR, EXPECTED_PRESIDENT, 'president');
    }
  } catch (e) {
    console.error(`\nSTOP: ${e.message}`);
    console.error('Nothing was signed and nothing was sent.\n');
    process.exit(2);
  }
  const list = CHAINS.filter(c => !ONLY || c.key === ONLY);
  const funds = [];
  for (const c of list) {
    broadcastStarted = false;
    const providers = c.rpcs.map(u => new JsonRpcProvider(u, c.id, { staticNetwork: true }));
    for (const rpc of c.rpcs) {
      try { const r = await run(c, founder, rpc, providers); if (r) funds.push(r); break; }
      catch (e) {
        console.error(`[${c.name}] ${rpc} failed: ${e.shortMessage || e.message}`);
        if (broadcastStarted) { console.error(`[${c.name}] something was already broadcast — stopping instead of re-sending. Re-run to resume.`); break; }
        console.error(`[${c.name}] nothing was sent; trying the next endpoint`);
      }
    }
  }
  if (!SEND) {
    console.log('\n--- funding that would be sent ---');
    for (const f of funds) console.log(`${f.name.padEnd(14)} ${formatEther(f.fund)}`);
    console.log('\nDry run. Nothing signed, nothing sent.');
  }
})();
