// pool-price-target.mjs — sets the L1 pool-6 XOM/USDC price to the exact point
// where (the counterparties' LP position + their accrued rewards) is worth a
// given USD amount. Read-only unless --send is passed.
//
//   node pool-price-target.mjs --parties 0xAAA...,0xBBB...                  # show plan
//   node pool-price-target.mjs --parties 0xAAA...,0xBBB... --target-usd 1000 --send
//
// Requires ethers v6 in the same folder and a plain-hex key in omnirick.pk.

import { readFileSync } from 'node:fs';
import { JsonRpcProvider, Wallet, Contract, formatUnits, MaxUint256 } from 'ethers';

const RPC = 'https://rpc.omnicoin.net';
const CHAIN_ID = 88008;
const AMM = '0xDca3809D05c9F00A18E60c2e1D6e113F91969748';
const PAIR = '0xc2aab143574099d7420A7a4cE4dc6c91a2a0fDf5';
const POOL = '0x3e3FB3416236fCab0dB9A45171c5532Aff665EC8';
const XOM = '0x1eE61487F08F715055358A1F020A86c9E571ED78';
const USDC = '0x81f4072fCca24d373FFCB34c248995DFC6c1219C';
const POOL_ID = 6;

const argv = process.argv;
const arg = (name, dflt) => { const i = argv.indexOf(name); return i > -1 ? argv[i + 1] : dflt; };
const SEND = argv.includes('--send');
const TARGET_USD = Number(arg('--target-usd', '1000'));
const PARTIES = (arg('--parties', '') || '').split(',').map(s => s.trim()).filter(Boolean);
if (PARTIES.length === 0) {
  console.error('Pass --parties <addr>[,<addr>...]  (the staked LP holders you are pricing an offer to).');
  process.exit(2);
}
for (const a of PARTIES) if (!/^0x[0-9a-fA-F]{40}$/.test(a)) { console.error('bad address:', a); process.exit(2); }

const ERC20 = ['function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)', 'function approve(address,uint256) returns (bool)'];
const PAIR_ABI = ['function getReserves() view returns (uint256,uint256,uint32)', 'function totalSupply() view returns (uint256)'];
const POOL_ABI = [
  'function getUserStake(uint256,address) view returns (uint256 amount,uint256 rewardDebt,uint256 pendingImmediate,uint256 vestingTotal,uint256 vestingClaimed,uint256 vestingStart,uint256 stakeTimestamp)',
  'function pendingRewards(uint256,address) view returns (uint256 immediate,uint256 vested,uint256 vestingRemaining)',
  'function pools(uint256) view returns (address lpToken,uint256 weightBps,uint256 accRewardPerShare,uint256 totalStaked,uint256 immediateBps,uint256 vestingPeriod,bool active)',
];
const AMM_ABI = [
  'function swap(address,address,uint256,uint256,uint256,address) returns (tuple(uint256 amountIn,uint256 amountOut,uint256 protocolFee,uint256 priceImpact,uint256 timestamp))',
  'function getQuote(address,address,uint256) view returns (uint256,uint256,uint256)',
];

const PROTOCOL_FEE_BPS = 30n, LP_FEE_BPS = 7000n, BPS = 10000n;
const usd = (raw6) => Number(raw6) / 1e6;
const xomv = (raw18) => Number(raw18) / 1e18;
const money = (v) => '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const num = (v, d = 0) => v.toLocaleString('en-US', { maximumFractionDigits: d });

// exact RWAAMM.swap + RWAPool accounting for USDC -> XOM
function afterBuy(D, X0, Y0) {
  const fee = (D * PROTOCOL_FEE_BPS) / BPS;
  const afterFee = D - fee;
  const out = (X0 * afterFee) / (Y0 + afterFee);
  return { out, X: X0 - out, Y: Y0 + afterFee + (fee * LP_FEE_BPS) / BPS };
}
const offerValue = (st, share, R) => share * 2 * usd(st.Y) + xomv(R) * (usd(st.Y) / xomv(st.X));

(async () => {
  const p = new JsonRpcProvider(RPC, CHAIN_ID, { staticNetwork: true });
  const pair = new Contract(PAIR, PAIR_ABI, p);
  const pool = new Contract(POOL, POOL_ABI, p);
  const amm = new Contract(AMM, AMM_ABI, p);
  const usdc = new Contract(USDC, ERC20, p);

  const res = await pair.getReserves();
  const [X0, Y0] = [res[0], res[1]];
  const supply = await pair.totalSupply();
  const pinfo = await pool.pools(POOL_ID);

  let lp = 0n, R = 0n;
  console.log('\n--- position now ---');
  console.log('pool 6 weight  ', pinfo[1].toString(), 'bps of', '10000  (active:' , pinfo[6], ')');
  for (const a of PARTIES) {
    const s = await pool.getUserStake(POOL_ID, a);
    const pr = await pool.pendingRewards(POOL_ID, a);
    lp += s[0]; R += pr[0] + pr[1] + pr[2];
    console.log(`  ${a}  lp ${s[0]}  rewards ${num(xomv(pr[0] + pr[1] + pr[2]))} XOM`);
  }
  const share = Number(lp) / Number(supply);
  console.log('their share of LP supply:', (share * 100).toFixed(4) + '%');
  console.log('pool XOM ', num(xomv(X0), 2), ' / USDC', usd(Y0).toFixed(6));
  console.log('price now $' + (usd(Y0) / xomv(X0)).toExponential(4));

  let lo = 1n, hi = 10n ** 8n;
  for (let i = 0; i < 120; i++) {
    const mid = (lo + hi) / 2n;
    if (offerValue(afterBuy(mid, X0, Y0), share, R) < TARGET_USD) lo = mid; else hi = mid;
  }
  const D = hi, st = afterBuy(D, X0, Y0);
  const price = usd(st.Y) / xomv(st.X);
  const quote = await amm.getQuote(USDC, XOM, D);

  console.log('\n--- the buy ---');
  console.log('spend         ', usd(D).toFixed(6), 'USDC');
  console.log('XOM received  ', num(xomv(st.out), 2));
  console.log('price after   $' + price.toExponential(6));
  console.log('pool after    ', num(xomv(st.X), 2), 'XOM /', money(usd(st.Y)));
  console.log('quote agrees  ', st.out === quote[0]);
  console.log('their LP worth', money(share * 2 * usd(st.Y)), '| rewards worth', money(xomv(R) * price),
              '| total', money(offerValue(st, share, R)));

  // follow-on deposit maths (proportional add at the post-buy ratio)
  const matchUsdc = st.out * st.Y / st.X;
  const lpMint = st.out * supply / st.X;
  const myShare = Number(lpMint) / (Number(lpMint) + Number(pinfo[3]));
  console.log('\n--- if you then add the bought XOM and stake it ---');
  console.log('deposit       ', num(xomv(st.out), 0), 'XOM +', money(usd(matchUsdc)), 'USDC');
  console.log('staked share  ', (myShare * 100).toFixed(3) + '% of all staked LP');
  console.log('at ~618,000 XOM/day of overflow that is', num(618000 * myShare), 'XOM/day');
  console.log('\nNOTE: this print is far above the LFJ price. Seeding USDC here before');
  console.log('LFJ is repriced lets an arbitrageur buy XOM on LFJ and drain the USDC side.');

  if (!SEND) { console.log('\nDry run. Nothing signed. Re-run with --send to execute.\n'); return; }

  const w = new Wallet('0x' + readFileSync('omnirick.pk', 'utf8').trim().replace(/^0x/, ''), p);
  console.log('\nsigner', w.address);
  const bal = await usdc.balanceOf(w.address);
  if (bal < D) { console.error(`Need ${usd(D - bal).toFixed(6)} more BridgedUSDC on OmniCoin L1. Nothing sent.`); process.exit(3); }
  if ((await usdc.allowance(w.address, AMM)) < D) {
    console.log('approving USDC to the AMM ...');
    const t = await usdc.approve(AMM, MaxUint256);
    console.log('approve tx', t.hash, 'status', (await t.wait()).status);
  }
  const minOut = (st.out * 99n) / 100n;
  const tx = await amm.swap(USDC, XOM, D, minOut, Math.floor(Date.now() / 1000) + 900, '0x0000000000000000000000000000000000000000');
  console.log('swap tx', tx.hash);
  const rc = await tx.wait();
  console.log('mined block', rc.blockNumber, 'status', rc.status);
  console.log('XOM out', formatUnits(st.out, 18));
})().catch(e => { console.error(e.shortMessage || e.message); process.exit(1); });
