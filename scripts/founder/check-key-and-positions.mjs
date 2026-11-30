// check-key-and-positions.mjs — READ-ONLY verification of a founder key.
// Signs nothing. Sends nothing. Prints no secret.
//
//   node check-key-and-positions.mjs
//   node check-key-and-positions.mjs --key omnirick.pk
//
// Requires ethers v6 in the same folder:  npm i ethers@6

import { readFileSync } from 'node:fs';
import { JsonRpcProvider, Wallet, Contract, formatEther, formatUnits } from 'ethers';

const EXPECTED = '0x213490a7C0E1681ad4239FBbE829994aeEecd193';
const keyArg = process.argv.indexOf('--key');
const keyFile = keyArg > -1 ? process.argv[keyArg + 1] : 'omnirick.pk';

const ERC20 = [
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
];
const POOL = [
  'function poolCount() view returns (uint256)',
  'function getUserStake(uint256,address) view returns (uint256 amount,uint256 rewardDebt,uint256 pendingImmediate,uint256 vestingTotal,uint256 vestingClaimed,uint256 vestingStart,uint256 stakeTimestamp)',
  'function pendingRewards(uint256,address) view returns (uint256 immediate,uint256 vested,uint256 vestingRemaining)',
];
const PAIR = [
  'function getReserves() view returns (uint256,uint256,uint32)',
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
];

const CHAINS = [
  { name: 'OmniCoin L1', id: 88008, rpc: 'https://rpc.omnicoin.net',
    pair: '0xc2aab143574099d7420A7a4cE4dc6c91a2a0fDf5',
    pool: '0x3e3FB3416236fCab0dB9A45171c5532Aff665EC8',
    tokens: ['0x1eE61487F08F715055358A1F020A86c9E571ED78', '0x81f4072fCca24d373FFCB34c248995DFC6c1219C'],
    gasFloor: 0n, gasAdvice: 'gas is 100 wei/gas here; dust is enough' },
  { name: 'Ethereum', id: 1, rpc: 'https://ethereum-rpc.publicnode.com',
    pair: '0x425DF6b845F24f96CBAf308B167A1a458102F648',
    pool: '0x4F1CbE46d42e2F880aE1aE8c091c9BA365bC0B33',
    tokens: ['0x2E37f5a6D09D575e287A742062DAfEeb1A0721a2', '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'],
    gasFloor: 500000000000000n, gasAdvice: 'top up to 0.002 ETH' },
  { name: 'Arbitrum', id: 42161, rpc: 'https://arbitrum-one-rpc.publicnode.com',
    pair: '0xb9b602d51e411cf9D65bD2CFF0528Fe8B8f484b2',
    pool: '0x9D4C97BF6C8064D32e8Fa9DEC5364ff2dC01aB7f',
    tokens: ['0x79B7480feEb8fD4509993c78ef8DdE9786Fc9ded', '0xaf88d065e77c8cC2239327C5EDb3A432268e5831'],
    gasFloor: 100000000000000n, gasAdvice: 'top up to 0.0005 ETH' },
  { name: 'Base', id: 8453, rpc: 'https://mainnet.base.org',
    pair: '0x8Bf4142F6C1B3F9938390658E1a73CC49139e336',
    pool: '0xdB993473060739a523c5c3fdDCf8705BaF84a1DF',
    tokens: ['0x79B7480feEb8fD4509993c78ef8DdE9786Fc9ded', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'],
    gasFloor: 100000000000000n, gasAdvice: 'top up to 0.0005 ETH' },
  { name: 'Polygon', id: 137, rpc: 'https://polygon-bor-rpc.publicnode.com',
    pair: '0x8Bf4142F6C1B3F9938390658E1a73CC49139e336',
    pool: '0xdB993473060739a523c5c3fdDCf8705BaF84a1DF',
    tokens: ['0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', '0x4aA156F02bd5edd0c1Ed2719E525998B4Ba8fA17'],
    gasFloor: 50000000000000000n, gasAdvice: 'top up to 0.2 POL' },
];

const fmt = (v, d) => Number(formatUnits(v, d)).toLocaleString('en-US', { maximumFractionDigits: 2 });

function loadKey(file) {
  let raw = readFileSync(file, 'utf8').trim();
  if (raw.startsWith('{')) {
    const j = JSON.parse(raw);
    if (!j.privateKey) throw new Error('JSON key file: only a plain hex key is supported');
    raw = j.privateKey;
  }
  raw = raw.replace(/^0x/, '').replace(/\s+/g, '');
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) throw new Error('not a 32-byte hex private key');
  return new Wallet('0x' + raw);
}

async function scan(chain, addr) {
  const p = new JsonRpcProvider(chain.rpc, chain.id, { staticNetwork: true });
  const pair = new Contract(chain.pair, PAIR, p);
  const pool = new Contract(chain.pool, POOL, p);
  const out = { name: chain.name, native: await p.getBalance(addr) };
  out.lpTotal = await pair.totalSupply();
  out.lpFree = await pair.balanceOf(addr);
  const res = await pair.getReserves();
  out.reserves = [res[0], res[1]];
  const n = Number(await pool.poolCount());
  out.stakes = [];
  for (let i = 0; i < n; i++) {
    const s = await pool.getUserStake(i, addr);
    if (s[0] === 0n && s[2] === 0n && s[3] === 0n) continue;
    const pr = await pool.pendingRewards(i, addr);
    out.stakes.push({ pool: i, staked: s[0], imm: pr[0], vested: pr[1], remaining: pr[2] });
  }
  out.tokens = [];
  for (const t of chain.tokens) {
    const c = new Contract(t, ERC20, p);
    const [bal, dec, sym] = await Promise.all([c.balanceOf(addr), c.decimals(), c.symbol()]);
    out.tokens.push({ sym, dec, bal });
  }
  return out;
}

(async () => {
  let w;
  try {
    w = loadKey(keyFile);
  } catch (e) {
    console.error(`\nCould not load "${keyFile}": ${e.message}`);
    console.error('Put the plain 64-character hex key in that file, one line, no quotes.');
    process.exit(2);
  }
  const addr = w.address;
  console.log('\n================ KEY CHECK ================');
  console.log('derived address :', addr);
  console.log('expected        :', EXPECTED);
  const ok = addr.toLowerCase() === EXPECTED.toLowerCase();
  console.log(ok ? 'MATCH — this is the founder key.' : '*** MISMATCH — STOP. Do not sign with this file. ***');
  if (!ok) process.exit(1);

  console.log('\n============ POSITIONS AND GAS ============');
  for (const chain of CHAINS) {
    try {
      const r = await scan(chain, addr);
      const low = r.native < chain.gasFloor;
      console.log(`\n[${r.name}]  native ${formatEther(r.native)}${low ? '   <-- LOW: ' + chain.gasAdvice : ''}`);
      for (const t of r.tokens) console.log(`   ${t.sym.padEnd(10)} ${fmt(t.bal, t.dec)}`);
      console.log(`   LP free    ${r.lpFree} of supply ${r.lpTotal}`);
      if (!r.stakes.length) console.log('   no staked position found');
      for (const s of r.stakes) {
        console.log(`   pool ${s.pool}: staked ${s.staked}`);
        console.log(`      rewards: immediate ${fmt(s.imm, 18)} | vested-now ${fmt(s.vested, 18)} | still-vesting ${fmt(s.remaining, 18)} XOM`);
      }
    } catch (e) {
      console.log(`\n[${chain.name}] READ FAILED: ${e.shortMessage || e.message}`);
    }
  }
  console.log('\nNothing was signed or sent.\n');
})();
