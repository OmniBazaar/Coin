// read-early-lp.mjs — READ-ONLY. Prints the settlement numbers for pool 6.
// Signs nothing, holds no key. Run this immediately before sending any email
// so the quoted numbers come from the chain, not from a handoff.
//
//   node read-early-lp.mjs

import { JsonRpcProvider, Contract, formatUnits } from 'ethers';

const POOL = '0x3e3FB3416236fCab0dB9A45171c5532Aff665EC8';
const PAIR = '0xc2aab143574099d7420A7a4cE4dc6c91a2a0fDf5';
const XOM = '0x1eE61487F08F715055358A1F020A86c9E571ED78';
const USDC = '0x81f4072fcca24d373ffcb34c248995dfc6c1219c';
const POOL_ID = 6;
const USERS = {
  iulian81: '0xFc823A9414e8c218c1d625748036080886A7BebC',
  erixbuil11: '0xb824416Ded5E213725EC77779e90Ca362d069Afe',
};

const A = [
  'function getUserStake(uint256,address) view returns (tuple(uint256 amount,uint256 rewardDebt,uint256 pendingImmediate,uint256 vestingTotal,uint256 vestingClaimed,uint256 vestingStart,uint256 stakeTimestamp))',
  'function pendingRewards(uint256,address) view returns (uint256,uint256,uint256)',
  'function getPoolInfo(uint256) view returns (tuple(address lpToken,uint256 weightBps,uint256 accRewardPerShare,uint256 totalStaked,uint256 immediateBps,uint256 vestingPeriod,bool active))',
  'function balanceOf(address) view returns (uint256)',
  'function totalSupply() view returns (uint256)',
];

const n = (v, d = 18) => Number(formatUnits(v, d));
const usd = (x) => '$' + x.toLocaleString('en-US', { maximumFractionDigits: 2 });

const p = new JsonRpcProvider('https://rpc.omnicoin.net', 88008, { staticNetwork: true });
const pool = new Contract(POOL, A, p);
const pair = new Contract(PAIR, A, p);
const xom = new Contract(XOM, A, p);
const usdc = new Contract(USDC, A, p);

const supply = await pair.totalSupply();
const pairXom = n(await xom.balanceOf(PAIR));
const pairUsdc = n(await usdc.balanceOf(PAIR), 6);
const staked = (await pool.getPoolInfo(POOL_ID))[3];
const price = pairUsdc / pairXom;
const block = await p.getBlockNumber();

console.log(`\nL1 block ${block}`);
console.log(`pair: ${pairXom.toLocaleString('en-US',{maximumFractionDigits:2})} XOM / ${pairUsdc.toFixed(6)} USDC`);
console.log(`price: $${price.toExponential(4)} | LP supply ${supply} | totalStaked ${staked}`);

let totalUnpaid = 0, totalSellable = 0, totalLpXom = 0, totalLpUsdc = 0;
for (const [name, addr] of Object.entries(USERS)) {
  const st = await pool.getUserStake(POOL_ID, addr);
  const pr = await pool.pendingRewards(POOL_ID, addr);
  const bal = await xom.balanceOf(addr);
  const share = Number(st[0]) / Number(supply);
  const lpXom = pairXom * share, lpUsdc = pairUsdc * share;
  const claimable = n(pr[0] + pr[1]);
  const vesting = n(pr[2]);
  totalUnpaid += claimable + vesting;
  totalSellable += claimable + vesting + n(bal) + lpXom;
  totalLpXom += lpXom; totalLpUsdc += lpUsdc;
  console.log(`\n${name} ${addr}`);
  console.log(`  staked LP ${st[0]} = ${(share * 100).toFixed(3)}% of supply`);
  console.log(`  remove LP -> ${lpXom.toLocaleString('en-US',{maximumFractionDigits:0})} XOM + ${usd(lpUsdc)}`);
  console.log(`  rewards    ${claimable.toLocaleString('en-US',{maximumFractionDigits:0})} claimable + ${vesting.toLocaleString('en-US',{maximumFractionDigits:0})} still vesting`);
  console.log(`  wallet     ${n(bal).toLocaleString('en-US',{maximumFractionDigits:0})} XOM`);
  console.log(`  paper      ${usd((claimable + vesting + lpXom) * price + lpUsdc)}`);
}

// Constant-product: what a sell of everything actually returns, in sequence.
const sellAll = (pairUsdc * totalSellable) / (pairXom + totalSellable);
console.log(`\ncombined unpaid rewards ${totalUnpaid.toLocaleString('en-US',{maximumFractionDigits:0})} XOM = ${usd(totalUnpaid * price)} paper`);
console.log(`combined LP removal     ${totalLpXom.toLocaleString('en-US',{maximumFractionDigits:0})} XOM + ${usd(totalLpUsdc)}`);
console.log(`cash-out ceiling        both users selling everything (rewards + wallet + LP XOM) into this pair returns ~${usd(sellAll)}`);
console.log(`\nNothing signed. Numbers are live as of the block above.\n`);
