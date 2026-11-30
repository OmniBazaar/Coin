// lfj-buy-xom.mjs — Avalanche C-Chain only. Buys XOM in the LFJ/WAVAX pool
// until the print reaches a target USD price.
//
//   node lfj-buy-xom.mjs --address 0x2134... --price 0.0001
//   node lfj-buy-xom.mjs --price 0.0001 --send
//
// Dry run unless --send. Uses the TraderJoe V1 pair 0x4c41EE13… (WAVAX /
// BridgedXOM) and JoeRouter02. Native AVAX is wrapped by the router.

import { readFileSync } from 'node:fs';
import { JsonRpcProvider, Wallet, Contract, Interface, formatEther, parseEther, formatUnits } from 'ethers';

const RPC = 'https://api.avax.network/ext/bc/C/rpc', CHAIN_ID = 43114;
const PAIR = '0x4c41EE1327b5c3A00e313eBAa1DC22fC045F96DE';
const ROUTER = '0x60aE616a2155Ee3d9A68541Ba4544862310933d4'; // JoeRouter02
const WAVAX = '0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7';
const XOM = '0xAF72f6caF76775DaEAbAf5C82Ce05D97359C8Fa1';    // BridgedXOM
const CHAINLINK_AVAX_USD = '0x0A77230d17318075983913bC2145DB16C7366156';

const argv = process.argv;
const opt = (n, d) => { const i = argv.indexOf(n); return i > -1 ? argv[i + 1] : d; };
const SEND = argv.includes('--send');
const ADDR = opt('--address', '');
const KEYFILE = opt('--key', 'omnirick.pk');
const TARGET = Number(opt('--price', '0.0001'));

const I = {
  pair: new Interface(['function getReserves() view returns (uint112,uint112,uint32)', 'function token0() view returns (address)', 'function token1() view returns (address)']),
  router: new Interface([
    'function getAmountsOut(uint256,address[]) view returns (uint256[])',
    'function swapExactAVAXForTokens(uint256,address[],address,uint256) returns (uint256[])',
  ]),
  feed: new Interface(['function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)', 'function decimals() view returns (uint8)']),
};

(async () => {
  const p = new JsonRpcProvider(RPC, CHAIN_ID, { staticNetwork: true });
  const pair = new Contract(PAIR, I.pair, p);
  const router = new Contract(ROUTER, I.router, p);
  const feed = new Contract(CHAINLINK_AVAX_USD, I.feed, p);

  const [r, t0, t1] = await Promise.all([pair.getReserves(), pair.token0(), pair.token1()]);
  const avaxUsd = Number((await feed.latestRoundData())[1]) / Number(10n ** BigInt(await feed.decimals()));
  const xomIs0 = t0.toLowerCase() === XOM.toLowerCase();
  const XOMr = xomIs0 ? BigInt(r[0]) : BigInt(r[1]);
  const WAVAXr = xomIs0 ? BigInt(r[1]) : BigInt(r[0]);
  const price = Number(WAVAXr) * avaxUsd / Number(XOMr);

  console.log('\nAVAX/USD %s (chainlink)', avaxUsd);
  console.log('LFJ pair: %s XOM / %s WAVAX', fmt(XOMr), fmt(WAVAXr));
  console.log('price now $%s per XOM', price.toExponential(6));

  if (price >= TARGET) { console.log('Already at or above the target. Nothing to do.\n'); return; }

  const targetWavax = TARGET / avaxUsd;
  const k = Number(XOMr) / 1e18 * (Number(WAVAXr) / 1e18);
  const newY = Math.sqrt(k * targetWavax);
  const dY = newY - Number(WAVAXr) / 1e18;
  const amountIn = parseEther((dY / 0.997 * 1.001).toFixed(6));

  const amounts = await router.getAmountsOut(amountIn, [WAVAX, XOM]);
  const out = amounts[1];
  console.log('\n--- plan ---');
  console.log('spend        %s AVAX ($%s)', formatEther(amountIn), (Number(formatEther(amountIn)) * avaxUsd).toFixed(2));
  console.log('receive     %s XOM', fmt(out));
  console.log('final price $%s per XOM', TARGET.toExponential(4));
  console.log('pool after  %s XOM / %s WAVAX', fmt(BigInt(XOMr) - out), (newY).toFixed(4));

  if (!SEND) { console.log('\nDry run. Nothing signed.\n'); return; }
  const w = new Wallet('0x' + readFileSync(KEYFILE, 'utf8').trim().replace(/^0x/, ''), p);
  const bal = await p.getBalance(w.address);
  console.log('\nsigner %s  native %s AVAX', w.address, formatEther(bal));
  if (bal <= amountIn) { console.error('Not enough AVAX for the swap plus gas. Nothing sent.'); process.exit(3); }
  const minOut = (out * 99n) / 100n;
  const tx = await router.connect(w).swapExactAVAXForTokens(minOut, [WAVAX, XOM], w.address, Math.floor(Date.now() / 1000) + 900, { value: amountIn });
  console.log('swap tx', tx.hash);
  const rc = await tx.wait();
  console.log('mined', rc.blockNumber, 'status', rc.status);
  const r2 = await pair.getReserves();
  const X2 = xomIs0 ? BigInt(r2[0]) : BigInt(r2[1]);
  const Y2 = xomIs0 ? BigInt(r2[1]) : BigInt(r2[0]);
  console.log('new price $%s', (Number(Y2) * avaxUsd / Number(X2)).toExponential(6));
})().catch(e => { console.error(e.shortMessage || e.message); process.exit(1); });

function fmt(v, d = 18) { return Number(formatUnits(v, d)).toLocaleString('en-US', { maximumFractionDigits: 2 }); }
