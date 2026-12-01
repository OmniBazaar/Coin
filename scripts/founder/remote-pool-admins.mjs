// remote-pool-admins.mjs — move control of the four remote overflow pools
// away from the compromised deployer key, without redeploying anything.
//
//   node remote-pool-admins.mjs --check --key-dir C:\Users\rickc\ob-keys
//   node remote-pool-admins.mjs --new-admin 0x... --key-dir ...            # plan
//   node remote-pool-admins.mjs --new-admin 0x... --key-dir ... --send     # do it
//
// The four pools are UUPS proxies whose DEFAULT_ADMIN_ROLE and
// POOL_MANAGER_ROLE are held by 0x021868f2…, the compromised deployer. The
// same key is the only account that can grant or renounce those roles, so the
// fix is: grant both roles to a new admin, then renounce both from the
// deployer. After that the key cannot upgrade, pause or re-weight the pool.
//
// Safety properties:
//  * The key is found by DERIVING every file in --key-dir; a file name proves
//    nothing (that folder's names have been inverted before).
//  * Every call is simulated from the deployer before anything is signed.
//  * All transactions are signed before any is broadcast, then broadcast
//    back-to-back so the window between grant and renounce is as small as the
//    chain allows.
//  * The new admin may not be the deployer, and may not be the local
//    OmniTimelockController (the deployer is PROPOSER on those, so that
//    timelock is not a safe home for the role).

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { JsonRpcProvider, Wallet, Contract, Interface, formatEther } from 'ethers';

const argv = process.argv;
const opt = (n, d) => { const i = argv.indexOf(n); return i > -1 ? argv[i + 1] : d; };
const flag = (n) => argv.includes(n);

const KEY_DIR = opt('--key-dir', '.');
const NEW_ADMIN = opt('--new-admin', '');
const SEND = flag('--send');
const CHECK_ONLY = flag('--check');
const ONLY = opt('--chain', '');

const EXPECTED_DEPLOYER = '0x021868f2E3D49C059EF52B539AAa933B437e0321';
const ADMIN = '0x' + '0'.repeat(64);
const PM = '0x6077685936c8169d09204a1d97db12e41713588c38e1d29a61867d3dcee98aff'; // POOL_MANAGER_ROLE

const I = new Interface([
  'function hasRole(bytes32,address) view returns (bool)',
  'function grantRole(bytes32,address)',
  'function renounceRole(bytes32,address)',
  'function paused() view returns (bool)',
]);

const CHAINS = [
  { key: 'ethereum', name: 'Ethereum', id: 1, rpcs: ['https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org'],
    pool: '0x4F1CbE46d42e2F880aE1aE8c091c9BA365bC0B33',
    timelock: '0x95e461f65157D7B1504B6c7901aEb01f34f29DCf' },
  { key: 'arbitrum', name: 'Arbitrum', id: 42161, rpcs: ['https://arb1.arbitrum.io/rpc', 'https://arbitrum-one-rpc.publicnode.com'],
    pool: '0x9D4C97BF6C8064D32e8Fa9DEC5364ff2dC01aB7f',
    timelock: '0xf26a5828b2D9c2a23E9b03eD6322991ef3C22c0D' },
  { key: 'base', name: 'Base', id: 8453, rpcs: ['https://mainnet.base.org', 'https://base.publicnode.com'],
    pool: '0xdB993473060739a523c5c3fdDCf8705BaF84a1DF',
    timelock: '0x45D0D34097E7D4c7017a82887a50b8e8C0fD4Ddd' },
  { key: 'polygon', name: 'Polygon', id: 137, rpcs: ['https://polygon-bor-rpc.publicnode.com', 'https://polygon.drpc.org'],
    pool: '0xdB993473060739a523c5c3fdDCf8705BaF84a1DF',
    timelock: '0xf671221EeA4bBf7c72b16E9328594040f7f4F628' },
];

const GAS = { grant: 90000n, renounce: 60000n };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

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

function scanKeys(dir) {
  const out = [];
  for (const name of readdirSync(dir)) out.push(...[tryKeyFile(join(dir, name))].filter(Boolean));
  return out;
}

async function waitReceipt(providers, hash, timeoutMs = 240000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    for (const p of providers) {
      try { const rc = await p.getTransactionReceipt(hash); if (rc) return rc; } catch { /* next */ }
    }
    await sleep(2000);
  }
  return null;
}

async function run(chain, deployer) {
  const provider = new JsonRpcProvider(chain.rpcs[0], chain.id, { staticNetwork: true });
  const providers = chain.rpcs.map(u => new JsonRpcProvider(u, chain.id, { staticNetwork: true }));
  const pool = new Contract(chain.pool, I, provider);

  const [depAdmin, depPm, newAdmin, newPm, paused] = await Promise.all([
    pool.hasRole(ADMIN, deployer.address),
    pool.hasRole(PM, deployer.address),
    pool.hasRole(ADMIN, NEW_ADMIN),
    pool.hasRole(PM, NEW_ADMIN),
    pool.paused(),
  ]);

  console.log(`\n[${chain.name}] pool ${chain.pool} paused=${paused}`);
  console.log(`   deployer admin=${depAdmin} manager=${depPm} | new admin=${newAdmin} manager=${newPm}`);

  if (!depAdmin && !depPm) { console.log('   nothing to do: the deployer holds neither role'); return null; }

  const txs = [];
  if (!newAdmin) txs.push({ label: 'grant DEFAULT_ADMIN -> new', data: I.encodeFunctionData('grantRole', [ADMIN, NEW_ADMIN]), gas: GAS.grant });
  if (!newPm) txs.push({ label: 'grant POOL_MANAGER -> new', data: I.encodeFunctionData('grantRole', [PM, NEW_ADMIN]), gas: GAS.grant });
  if (depPm) txs.push({ label: 'renounce POOL_MANAGER (deployer)', data: I.encodeFunctionData('renounceRole', [PM, deployer.address]), gas: GAS.renounce });
  if (depAdmin) txs.push({ label: 'renounce DEFAULT_ADMIN (deployer)', data: I.encodeFunctionData('renounceRole', [ADMIN, deployer.address]), gas: GAS.renounce });

  console.log(`   plan ${txs.length} tx: ${txs.map(t => t.label).join(' -> ')}`);

  // Simulate every call from the deployer before signing anything.
  for (const t of txs) {
    try { await provider.call({ from: deployer.address, to: chain.pool, data: t.data }); }
    catch (e) { throw new Error(`${chain.name}: simulation failed for "${t.label}": ${e.shortMessage || e.message}`); }
  }
  console.log('   all calls simulate');

  if (!SEND) return { chain: chain.key, txs: txs.length };

  const signer = deployer.connect(provider);
  const nonce0 = await provider.getTransactionCount(deployer.address, 'pending');
  const fee = await provider.getFeeData();
  const maxFee = ((fee.maxFeePerGas ?? fee.gasPrice ?? 1000000000n) * 13n) / 10n;
  const prio = fee.maxPriorityFeePerGas ?? (maxFee / 2n);

  const signed = [];
  for (let i = 0; i < txs.length; i++) {
    signed.push(await signer.signTransaction({
      to: chain.pool, data: txs[i].data, gasLimit: txs[i].gas, nonce: nonce0 + i,
      maxFeePerGas: maxFee, maxPriorityFeePerGas: prio, chainId: chain.id, type: 2,
    }));
  }

  for (let i = 0; i < signed.length; i++) {
    let hash = null;
    for (let attempt = 0; attempt < 30 && !hash; attempt++) {
      try { hash = (await provider.broadcastTransaction(signed[i])).hash; }
      catch (e) {
        const m = (e.shortMessage || e.message || '').toLowerCase();
        if (m.includes('already known') || m.includes('nonce too low')) { hash = 'already-mined'; break; }
        if (m.includes('insufficient funds') || m.includes('nonce too high')) { await sleep(1000); continue; }
        throw new Error(`${chain.name}: broadcast failed for "${txs[i].label}": ${e.shortMessage || e.message}`);
      }
    }
    console.log(`   ${txs[i].label}: ${hash}`);
    if (hash && hash !== 'already-mined') {
      const rc = await waitReceipt(providers, hash);
      console.log(rc ? `      mined block ${rc.blockNumber} status ${rc.status}` : '      no receipt after 4 minutes');
      if (rc && rc.status === 0) throw new Error(`${chain.name}: "${txs[i].label}" reverted — stopping`);
    }
  }

  const after = {
    depAdmin: await pool.hasRole(ADMIN, deployer.address),
    depPm: await pool.hasRole(PM, deployer.address),
    newAdmin: await pool.hasRole(ADMIN, NEW_ADMIN),
    newPm: await pool.hasRole(PM, NEW_ADMIN),
  };
  console.log(`   after: deployer admin=${after.depAdmin} manager=${after.depPm} | new admin=${after.newAdmin} manager=${after.newPm}`);
  if (after.depAdmin || after.depPm) throw new Error(`${chain.name}: the deployer still holds a role`);
  return { chain: chain.key, done: true };
}

(async () => {
  const keys = scanKeys(KEY_DIR);
  console.log(`\nkeys in ${KEY_DIR}`);
  for (const k of keys) console.log(`   ${k.wallet.address}  <- ${k.file}`);

  if (CHECK_ONLY) {
    const hit = keys.filter(k => k.wallet.address.toLowerCase() === EXPECTED_DEPLOYER.toLowerCase());
    console.log(hit.length === 1
      ? `\nfound the deployer key: ${hit[0].file}`
      : `\nno single file derives ${EXPECTED_DEPLOYER} (found ${hit.length})`);
    return;
  }

  if (!NEW_ADMIN || !/^0x[0-9a-fA-F]{40}$/.test(NEW_ADMIN)) throw new Error('--new-admin 0x… is required');
  if (NEW_ADMIN.toLowerCase() === EXPECTED_DEPLOYER.toLowerCase()) throw new Error('the new admin is the compromised key');

  const hits = keys.filter(k => k.wallet.address.toLowerCase() === EXPECTED_DEPLOYER.toLowerCase());
  if (hits.length !== 1) throw new Error(`expected exactly one file deriving ${EXPECTED_DEPLOYER}, found ${hits.length}`);
  const deployer = hits[0].wallet;

  const list = CHAINS.filter(c => !ONLY || c.key === ONLY);
  for (const chain of list) {
    if (NEW_ADMIN.toLowerCase() === chain.timelock.toLowerCase()) {
      throw new Error(`${chain.name}: the deployer is PROPOSER on that timelock, so it is not a safe admin. Use a fresh multisig.`);
    }
  }

  console.log(`\ndeployer key ${deployer.address} from ${hits[0].file}`);
  console.log(`new admin     ${NEW_ADMIN}`);
  const results = [];
  for (const chain of list) results.push(await run(chain, deployer));
  console.log(SEND ? '\ndone' : '\ndry run — nothing signed, nothing sent');
})().catch(e => { console.error(`\nFAILED: ${e.message}\n`); process.exit(1); });
