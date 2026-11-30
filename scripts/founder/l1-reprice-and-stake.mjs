// l1-reprice-and-stake.mjs — L1 only. Reprices pool 6 to a target USD print,
// then adds liquidity and stakes it to take most of the overflow.
//
//   node l1-reprice-and-stake.mjs --address 0x2134... --price 0.0001 --share-bps 9900
//   node l1-reprice-and-stake.mjs --price 0.0001 --share-bps 9900 --send
//
// Dry run unless --send. Needs ethers v6 and omnirick.pk (0x prefix optional).
//
// Order matters: the swap moves the price, the deposit only adds depth. Adding
// liquidity at a different ratio does NOT reprice (the AMM deposits only the
// optimal pair and leaves the rest), so a swap is always step one.

import { readFileSync } from 'node:fs';
import { JsonRpcProvider, Wallet, Contract, Interface, formatUnits, parseUnits } from 'ethers';

const SCRIPT_VERSION = 'l1-reprice-and-stake 2026-11-30d (signer-bound writes)';
const RPC = 'https://rpc.omnicoin.net', CHAIN_ID = 88008;
const AMM = '0xDca3809D05c9F00A18E60c2e1D6e113F91969748';
const PAIR = '0xc2aab143574099d7420A7a4cE4dc6c91a2a0fDf5';
const POOL = '0x3e3FB3416236fCab0dB9A45171c5532Aff665EC8';
const XOM = '0x1eE61487F08F715055358A1F020A86c9E571ED78';
const USDC = '0x81f4072fCca24d373FFCB34c248995DFC6c1219C';
const POOL_ID = 6;

const argv = process.argv;
const opt = (n, d) => { const i = argv.indexOf(n); return i > -1 ? argv[i + 1] : d; };
const SEND = argv.includes('--send');
const ADDR = opt('--address', '');
const PRICE = Number(opt('--price', '0.0001'));
const SHARE_BPS = BigInt(opt('--share-bps', '9900'));
const KEYFILE = opt('--key', 'omnirick.pk');
const PHASE = opt('--phase', 'both'); // swap | deposit | both

const I = {
  erc20: new Interface([
    'function balanceOf(address) view returns (uint256)',
    'function allowance(address,address) view returns (uint256)',
    'function approve(address,uint256) returns (bool)',
  ]),
  pair: new Interface(['function getReserves() view returns (uint256,uint256,uint32)', 'function totalSupply() view returns (uint256)']),
  pool: new Interface([
    'function getUserStake(uint256,address) view returns (uint256 amount,uint256 rewardDebt,uint256 pendingImmediate,uint256 vestingTotal,uint256 vestingClaimed,uint256 vestingStart,uint256 stakeTimestamp)',
    'function stake(uint256,uint256)',
  ]),
  amm: new Interface([
    'function swap(address,address,uint256,uint256,uint256,address) returns (tuple(uint256,uint256,uint256,uint256,uint256))',
    'function addLiquidity(address,address,uint256,uint256,uint256,uint256,uint256,address) returns (uint256,uint256,uint256)',
  ]),
};

const FEES_BPS = 30n, LP_SHARE = 7000n, BPS = 10000n;
const AVAX_RPC = 'https://api.avax.network/ext/bc/C/rpc';
const LFJ_PAIR = '0x4c41EE1327b5c3A00e313eBAa1DC22fC045F96DE';
const WAVAX = '0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7';
const XOM_C = '0xAF72f6caF76775DaEAbAf5C82Ce05D97359C8Fa1';
const AVAX_USD_FEED = '0x0A77230d17318075983913bC2145DB16C7366156';

async function lfjPriceUsd() {
  try {
    const rpc = new JsonRpcProvider(AVAX_RPC, 43114, { staticNetwork: true });
    const pair = new Contract(LFJ_PAIR, new Interface(['function getReserves() view returns (uint112,uint112,uint32)', 'function token0() view returns (address)']), rpc);
    const feed = new Contract(AVAX_USD_FEED, new Interface(['function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)', 'function decimals() view returns (uint8)']), rpc);
    const [r, t0, dec, round] = await Promise.all([pair.getReserves(), pair.token0(), feed.decimals(), feed.latestRoundData()]);
    const avax = Number(round[1]) / Number(10n ** BigInt(dec));
    const xomIs0 = t0.toLowerCase() === XOM_C.toLowerCase();
    const X = xomIs0 ? BigInt(r[0]) : BigInt(r[1]);
    const Y = xomIs0 ? BigInt(r[1]) : BigInt(r[0]);
    return Number(Y) / 1e18 * avax / (Number(X) / 1e18);
  } catch { return null; }
}

function afterBuy(D, X0, Y0) {
  const fee = (D * FEES_BPS) / BPS;
  const after = D - fee;
  const out = (X0 * after) / (Y0 + after);
  return { out, X: X0 - out, Y: Y0 + after + (fee * LP_SHARE) / BPS };
}
const priceOf = (X, Y) => Number(Y) * 1e12 / Number(X);   // USD per XOM

(async () => {
  const p = new JsonRpcProvider(RPC, CHAIN_ID, { staticNetwork: true });
  const pair = new Contract(PAIR, I.pair, p);
  const pool = new Contract(POOL, I.pool, p);
  const amm = new Contract(AMM, I.amm, p);
  const xom = new Contract(XOM, I.erc20, p);
  const usdc = new Contract(USDC, I.erc20, p);
  const lpTok = new Contract(PAIR, I.erc20, p);

  const res = await pair.getReserves();
  const X0 = res[0], Y0 = res[1];
  const TS = await pair.totalSupply();
  const staked = (await pool.getUserStake(POOL_ID, '0xFc823A9414e8c218c1d625748036080886A7BebC'))[0]
    + (await pool.getUserStake(POOL_ID, '0xb824416Ded5E213725EC77779e90Ca362d069Afe'))[0];

  console.log('\n[%s]', SCRIPT_VERSION);
  console.log('now: %s XOM / $%s  price $%s', fmt(X0), fmt(Y0, 6), priceOf(X0, Y0).toExponential(4));
  console.log('staked LP (the two counterparties) %s of supply %s', staked.toString(), TS.toString());

  let lo = 1n, hi = 10n ** 8n;
  for (let i = 0; i < 120; i++) {
    const m = (lo + hi) / 2n;
    if (priceOf(afterBuy(m, X0, Y0).X, afterBuy(m, X0, Y0).Y) < PRICE) lo = m; else hi = m;
  }
  const D = PHASE === 'deposit' ? 0n : hi;
  const s = PHASE === 'deposit' ? { out: 0n, X: X0, Y: Y0 } : afterBuy(D, X0, Y0);

  const lpMint = (staked * SHARE_BPS) / (BPS - SHARE_BPS);
  const addX = (lpMint * s.X) / TS;
  const addUsdc = (addX * s.Y) / s.X;
  const usdcNeeded = D + addUsdc;

  console.log('\n--- plan ---');
  if (PHASE !== 'deposit') console.log('swap        $%s -> %s XOM   (print $%s)', fmt(D, 6), fmt(s.out), priceOf(s.X, s.Y).toExponential(4));
  else console.log('swap        skipped (--phase deposit): depositing at the live ratio $%s', priceOf(X0, Y0).toExponential(4));
  console.log('deposit     %s XOM + $%s', fmt(addX), fmt(addUsdc, 6));
  console.log('share after %s%% of staked LP  ->  their flow falls to ~%s XOM/day',
    (Number(SHARE_BPS) / 100).toFixed(2), Math.round(618000 * (Number(BPS - SHARE_BPS) / 10000)));
  console.log('USDC needed $%s  (plus a few cents of gas)', fmt(usdcNeeded, 6));
  console.log('pool after  %s XOM / $%s  price $%s', fmt(s.X + addX), fmt(s.Y + addUsdc, 6), priceOf(s.X + addX, s.Y + addUsdc).toExponential(4));
  const l1P = priceOf(X0, Y0);
  const lfj = await lfjPriceUsd();
  console.log('');
  if (lfj === null) {
    console.log('L1 $%s | LFJ price unavailable', l1P.toExponential(4));
  } else {
    const ratio = l1P / lfj;
    const rel = ratio >= 0.01 ? `${ratio.toFixed(2)}x` : `1/${Math.round(1 / ratio).toLocaleString('en-US')} of`;
    console.log('L1 $%s  vs  LFJ $%s  (L1 is %s LFJ)', l1P.toExponential(4), lfj.toExponential(4), rel);
    if (ratio > 2) console.log('ARB RISK: XOM is cheaper on LFJ. Your USDC here can be bought out until the prints meet.');
    else if (ratio < 0.5) console.log('ARB RISK: XOM is cheaper HERE. Anyone can buy this pool for cents and dump it on LFJ — swap now.');
    else console.log('The two prints agree; no arbitrage gap.');
  }

  if (PHASE !== 'swap' && !argv.includes('--any-price')) {
    const liveP = priceOf(X0, Y0);
    if (liveP < PRICE / 2 || liveP > PRICE * 2) {
      console.error(`\nREFUSING: the pool prints $${liveP.toExponential(4)} but the target is $${PRICE}.`);
      console.error('Run the swap phase first, or pass --any-price to deposit at the live ratio anyway.');
      process.exit(4);
    }
  }

  if (!SEND) { console.log('\nDry run. Nothing signed.\n'); return; }
  const w = new Wallet('0x' + readFileSync(KEYFILE, 'utf8').trim().replace(/^0x/, ''), p);
  // Write-side contract handles. The objects built above are bound to the
  // provider for reads only; using them for a state-changing call throws
  // "contract runner does not support sending transactions".
  const wAmm = amm.connect(w), wUsdc = usdc.connect(w), wXom = xom.connect(w);
  const wPool = pool.connect(w), wLp = lpTok.connect(w);
  console.log('\nsigner', w.address);
  const bal = await usdc.balanceOf(w.address);
  if (bal < usdcNeeded) { console.error(`Need $${fmt(usdcNeeded - bal, 6)} more BridgedUSDC on L1. Nothing sent.`); process.exit(3); }

  const deadline = Math.floor(Date.now() / 1000) + 1800;
  const tx = async (label, promise) => { const t = await promise; const r = await t.wait(); console.log(`${label}: ${t.hash} status ${r.status}`); return r; };

  if (PHASE !== 'deposit') {
    if ((await usdc.allowance(w.address, AMM)) < usdcNeeded) await tx('approve USDC', wUsdc.approve(AMM, usdcNeeded));
    await tx('swap', wAmm.swap(USDC, XOM, D, (s.out * 99n) / 100n, deadline, '0x0000000000000000000000000000000000000000'));
  } else {
    console.log('--phase deposit: skipping the swap; the price is assumed set.');
  }
  if (PHASE === 'swap') { console.log('\n--phase swap: stopped after the reprice. Run again with --phase deposit after LFJ is aligned.'); return; }

  // re-read after the swap in case anything moved
  const post = await pair.getReserves();
  const pX = post[0], pY = post[1];
  const addXlive = (lpMint * pX) / TS;
  const addUsdcLive = (addXlive * pY) / pX;
  console.log('post-swap: %s XOM / $%s', fmt(pX), fmt(pY, 6));

  if ((await xom.allowance(w.address, AMM)) < addXlive) await tx('approve XOM', wXom.approve(AMM, addXlive));
  if ((await usdc.allowance(w.address, AMM)) < addUsdcLive) await tx('approve USDC (add)', wUsdc.approve(AMM, addUsdcLive));
  await tx('addLiquidity', wAmm.addLiquidity(XOM, USDC, addXlive, addUsdcLive, (addXlive * 99n) / 100n, (addUsdcLive * 99n) / 100n, deadline, '0x0000000000000000000000000000000000000000'));

  const lpBal = await lpTok.balanceOf(w.address);
  console.log('LP in wallet', lpBal.toString());
  if ((await lpTok.allowance(w.address, POOL)) < lpBal) await tx('approve LP', wLp.approve(POOL, lpBal));
  await tx('stake', wPool.stake(POOL_ID, lpBal));

  const r2 = await pair.getReserves();
  const totalStaked = (await pool.getUserStake(POOL_ID, '0xFc823A9414e8c218c1d625748036080886A7BebC'))[0]
    + (await pool.getUserStake(POOL_ID, '0xb824416Ded5E213725EC77779e90Ca362d069Afe'))[0] + lpBal;
  console.log('\nfinal: %s XOM / $%s  price $%s', fmt(r2[0]), fmt(r2[1], 6), priceOf(r2[0], r2[1]).toExponential(4));
  console.log('your share of staked LP: %s%%', (Number(lpBal) / Number(totalStaked) * 100).toFixed(2));
})().catch(e => { console.error(e.shortMessage || e.message); process.exit(1); });

function fmt(v, d = 18) { return Number(formatUnits(v, d)).toLocaleString('en-US', { maximumFractionDigits: 2 }); }
