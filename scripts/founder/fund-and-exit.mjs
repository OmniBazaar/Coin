// fund-and-exit.mjs — fund gas and drain the founder's positions in one burst.
//
//   node fund-and-exit.mjs --address 0x2134...                  # read-only plan
//   node fund-and-exit.mjs --send --collector 0xYourColdAddr    # fund + transact
//   node fund-and-exit.mjs --send --collector 0x... --chain polygon --max-gwei 80
//
// Needs president.pk and omnirick.pk in the same folder, plus ethers v6.
//
// Design notes:
//  * Every transaction is signed BEFORE a single wei moves, so the moment the
//    funding tx is mined the whole burst goes out in one pass.
//  * The burst order is claim -> approve -> unstake -> removeLiquidity ->
//    sweep XOM -> sweep USDC, so nothing of value sits on the address.
//  * Sweep amounts are computed from the pair's live balances and floored, so
//    a donation to the pair can only leave dust behind, never make a transfer
//    revert and strand the nonce.

import { readFileSync } from 'node:fs';
import { JsonRpcProvider, Wallet, Contract, Interface, formatEther, formatUnits } from 'ethers';

const argv = process.argv;
const flag = (n) => argv.includes(n);
const opt = (n, d) => { const i = argv.indexOf(n); return i > -1 ? argv[i + 1] : d; };
const SEND = flag('--send');
const ONLY = opt('--chain', '');
const COLLECTOR = opt('--collector', '0x062A30E755cC3633EeCd3cDa505725aa50ef222C'); // president
const ADDRESS_ONLY = opt('--address', '');
const MAX_GWEI = Number(opt('--max-gwei', '0'));

const GAS = { claim: 200000n, approve: 65000n, unstake: 220000n, remove: 280000n, transfer: 90000n };
const I = {
  pool: new Interface([
    'function getUserStake(uint256,address) view returns (uint256 amount,uint256 rewardDebt,uint256 pendingImmediate,uint256 vestingTotal,uint256 vestingClaimed,uint256 vestingStart,uint256 stakeTimestamp)',
    'function pendingRewards(uint256,address) view returns (uint256 immediate,uint256 vested,uint256 vestingRemaining)',
    'function claimRewards(uint256)',
    'function unstake(uint256,uint256)',
  ]),
  amm: new Interface(['function removeLiquidity(address,address,uint256,uint256,uint256,uint256)']),
  erc20: new Interface([
    'function balanceOf(address) view returns (uint256)',
    'function approve(address,uint256) returns (bool)',
    'function transfer(address,uint256) returns (bool)',
  ]),
  pair: new Interface(['function totalSupply() view returns (uint256)', 'function balanceOf(address) view returns (uint256)']),
};

const CHAINS = [
  { key: 'l1', name: 'OmniCoin L1', id: 88008, rpcs: ['https://rpc.omnicoin.net'],
    pool: '0x3e3FB3416236fCab0dB9A45171c5532Aff665EC8',
    amm: '0xDca3809D05c9F00A18E60c2e1D6e113F91969748',
    pair: '0xc2aab143574099d7420A7a4cE4dc6c91a2a0fDf5',
    xom: '0x1eE61487F08F715055358A1F020A86c9E571ED78',
    usdc: '0x81f4072fCca24d373FFCB34c248995DFC6c1219C',
    poolId: 6, gasCap: 1000000000000n, flatBuffer: 0n },
  { key: 'ethereum', name: 'Ethereum', id: 1, rpcs: ['https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org', 'https://rpc.mevblocker.io'],
    pool: '0x4F1CbE46d42e2F880aE1aE8c091c9BA365bC0B33',
    amm: '0x958b07d5C302338C8302c6b5a1Bff49bbF9aa934',
    pair: '0x425DF6b845F24f96CBAf308B167A1a458102F648',
    xom: '0x2E37f5a6D09D575e287A742062DAfEeb1A0721a2',
    usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    poolId: 0, gasCap: 1000000000000000n, flatBuffer: 0n },
  { key: 'arbitrum', name: 'Arbitrum', id: 42161, rpcs: ['https://arbitrum-one-rpc.publicnode.com', 'https://arb1.arbitrum.io/rpc', 'https://arbitrum.drpc.org'],
    pool: '0x9D4C97BF6C8064D32e8Fa9DEC5364ff2dC01aB7f',
    amm: '0x50356d70A06A8850D3F4b98b9cA92083dd97747B',
    pair: '0xb9b602d51e411cf9D65bD2CFF0528Fe8B8f484b2',
    xom: '0x79B7480feEb8fD4509993c78ef8DdE9786Fc9ded',
    usdc: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    poolId: 0, gasCap: 300000000000000n, flatBuffer: 40000000000000n },
  { key: 'base', name: 'Base', id: 8453, rpcs: ['https://mainnet.base.org', 'https://base.publicnode.com', 'https://base.drpc.org'],
    pool: '0xdB993473060739a523c5c3fdDCf8705BaF84a1DF',
    amm: '0x9D4C97BF6C8064D32e8Fa9DEC5364ff2dC01aB7f',
    pair: '0x8Bf4142F6C1B3F9938390658E1a73CC49139e336',
    xom: '0x79B7480feEb8fD4509993c78ef8DdE9786Fc9ded',
    usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    poolId: 0, gasCap: 300000000000000n, flatBuffer: 40000000000000n },
  { key: 'polygon', name: 'Polygon', id: 137, rpcs: ['https://polygon-bor-rpc.publicnode.com', 'https://polygon.drpc.org', 'https://1rpc.io/matic'],
    pool: '0xdB993473060739a523c5c3fdDCf8705BaF84a1DF',
    amm: '0x9D4C97BF6C8064D32e8Fa9DEC5364ff2dC01aB7f',
    pair: '0x8Bf4142F6C1B3F9938390658E1a73CC49139e336',
    xom: '0x4aA156F02bd5edd0c1Ed2719E525998B4Ba8fA17',
    usdc: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
    poolId: 0, gasCap: 500000000000000000n, flatBuffer: 2000000000000000n },
];

const readKey = (f) => new Wallet('0x' + readFileSync(f, 'utf8').trim().replace(/^0x/, ''));

async function gather(chain, founder, provider) {
  const pool = new Contract(chain.pool, I.pool, provider);
  const pair = new Contract(chain.pair, I.pair, provider);
  const xom = new Contract(chain.xom, I.erc20, provider);
  const usdc = new Contract(chain.usdc, I.erc20, provider);

  const st = await pool.getUserStake(chain.poolId, founder);
  const pr = await pool.pendingRewards(chain.poolId, founder);
  const lpFree = await pair.balanceOf(founder);
  const xomBal = await xom.balanceOf(founder);
  const usdcBal = await usdc.balanceOf(founder);
  const supply = await pair.totalSupply();
  const pairXom = await xom.balanceOf(chain.pair);
  const pairUsdc = await usdc.balanceOf(chain.pair);

  const lpTotal = lpFree + st[0];
  const xomOut = supply > 0n ? (lpTotal * pairXom) / supply : 0n;
  const usdcOut = supply > 0n ? (lpTotal * pairUsdc) / supply : 0n;
  const claim = pr[0] + pr[1];
  return { st, pr, lpFree, lpTotal, xomBal, usdcBal, claim, xomOut, usdcOut, pairXom, pairUsdc, supply };
}

function planOf(chain, g) {
  const txs = [];
  if (g.claim > 0n) txs.push({ label: 'claimRewards', to: chain.pool, data: I.pool.encodeFunctionData('claimRewards', [chain.poolId]), gas: GAS.claim });
  if (g.lpTotal > 0n) txs.push({ label: 'approve LP', to: chain.pair, data: I.erc20.encodeFunctionData('approve', [chain.pair, g.lpFree + g.st[0]]), gas: GAS.approve });
  if (g.st[0] > 0n) txs.push({ label: 'unstake', to: chain.pool, data: I.pool.encodeFunctionData('unstake', [chain.poolId, g.st[0]]), gas: GAS.unstake });
  if (g.lpTotal > 0n) txs.push({ label: 'removeLiquidity', to: chain.amm, data: I.amm.encodeFunctionData('removeLiquidity', [chain.xom, chain.usdc, g.lpTotal, 0n, 0n, 0n]), gas: GAS.remove });
  if (COLLECTOR) {
    const sweepXom = g.xomBal + g.claim + g.xomOut;
    const sweepUsdc = g.usdcBal + g.usdcOut;
    if (sweepXom > 0n) txs.push({ label: 'sweep XOM', to: chain.xom, data: I.erc20.encodeFunctionData('transfer', [COLLECTOR, sweepXom]), gas: GAS.transfer });
    if (sweepUsdc > 0n) txs.push({ label: 'sweep USDC', to: chain.usdc, data: I.erc20.encodeFunctionData('transfer', [COLLECTOR, sweepUsdc]), gas: GAS.transfer });
  }
  return txs;
}

async function run(chain, founderOrWallet, rpcUrl) {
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
  // Already funded (within 10%)? Then do not top up: a retry after a partial
  // run must not stall because president happens to hold no gas on this chain.
  const alreadyFunded = native * 10n >= gasCost * 9n;
  const need = alreadyFunded ? 0n : (gasCost > native ? gasCost - native : 0n);
  const fund = need > chain.gasCap ? chain.gasCap : need;

  console.log(`\n[${chain.name}] via ${rpcUrl} | native ${formatEther(native)} | maxFee ${formatUnits(maxFee, 'gwei')} gwei`);
  console.log(`   claim ${fmt(g.claim)} XOM | staked LP ${g.st[0]} | free LP ${g.lpFree}`);
  console.log(`   pair holds ${fmt(g.pairXom)} XOM / ${fmt(g.pairUsdc, 6)} USDC; this position would withdraw ${fmt(g.xomOut)} XOM + ${fmt(g.usdcOut, 6)} USDC`);
  console.log(`   plan ${txs.length} tx: ${txs.map(t => t.label).join(' -> ') || '(nothing)'} | gas ${totalGas}`);
  console.log(`   gas cost ${formatEther(gasCost)} | need ${formatEther(need)} | fund ${formatEther(fund)}${need > chain.gasCap ? '   *** ABOVE CAP ***' : ''}${alreadyFunded ? '   (already funded)' : ''}`);
  if (MAX_GWEI > 0 && Number(formatUnits(maxFee, 'gwei')) > MAX_GWEI) { console.log(`   SKIPPED: gas above --max-gwei ${MAX_GWEI}`); return null; }
  if (!SEND) return { name: chain.name, fund };

  if (txs.length === 0) return null;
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
    const pres = readKey('president.pk').connect(provider);
    const presBal = await provider.getBalance(pres.address);
    if (presBal <= fund) { console.error(`   president holds ${formatEther(presBal)} here, needs ${formatEther(fund)} — skipping`); return null; }
    const fTx = await pres.sendTransaction({ to: founder, value: fund, maxFeePerGas: maxFee, maxPriorityFeePerGas: prio, chainId: chain.id });
    console.log(`   fund tx ${fTx.hash} (${formatEther(fund)})`);
    const rc = await fTx.wait(1);
    console.log(`   funded in block ${rc.blockNumber} — bursting`);
  }

  const hashes = new Array(signed.length).fill(null);
  const started = Date.now();
  while (hashes.some(h => !h) && Date.now() - started < 300000) {
    let retry = false;
    for (let i = 0; i < signed.length; i++) {
      if (hashes[i]) continue;
      try { hashes[i] = (await provider.broadcastTransaction(signed[i])).hash; }
      catch (e) { if (/insufficient funds|nonce too high|nonce too low/i.test(e.message)) retry = true; else hashes[i] = 'REJECTED:' + e.shortMessage; }
    }
    if (retry) await new Promise(r => setTimeout(r, 700));
    else if (hashes.some(h => !h)) await new Promise(r => setTimeout(r, 700));
  }
  for (let i = 0; i < signed.length; i++) {
    console.log(`   ${txs[i].label}: ${hashes[i]}`);
    if (hashes[i] && !hashes[i].startsWith('REJECTED')) { try { await provider.waitForTransaction(hashes[i], 1, 240000); } catch { console.log('      no receipt yet'); } }
  }
  const after = await gather(chain, founder, provider);
  console.log(`   residual: ${fmt(after.xomBal)} XOM, ${fmt(after.usdcBal, 6)} USDC, staked ${after.st[0]}, free LP ${after.lpFree}`);
  return null;
}

function fmt(v, d = 18) { return Number(formatUnits(v, d)).toLocaleString('en-US', { maximumFractionDigits: 2 }); }

(async () => {
  if (SEND && !COLLECTOR) { console.error('Refusing: --send requires a collector address.'); process.exit(2); }
  const founder = ADDRESS_ONLY ? ADDRESS_ONLY : readKey('omnirick.pk');
  const list = CHAINS.filter(c => !ONLY || c.key === ONLY);
  const funds = [];
  for (const c of list) {
    let done = false;
    for (const rpc of c.rpcs) {
      try { const r = await run(c, founder, rpc); if (r) funds.push(r); done = true; break; }
      catch (e) { console.error(`[${c.name}] ${rpc} failed: ${e.shortMessage || e.message}`); }
    }
    if (!done) console.error(`[${c.name}] every RPC failed — position untouched, re-run later`);
  }
  if (!SEND) {
    console.log('\n--- funding that would be sent ---');
    for (const f of funds) console.log(`${f.name.padEnd(14)} ${formatEther(f.fund)}`);
    console.log('\nDry run. Nothing signed, nothing sent.');
  }
})();
