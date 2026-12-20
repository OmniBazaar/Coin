#!/usr/bin/env node
/**
 * Fork rehearsal for OmniBondingV2 + migration from the old OmniBonding.
 *
 * Fork-only (refuses any non-local RPC). Rehearses:
 *   1. deploy OmniBondingV2 at the live reference price, configure USDC terms,
 *      add rick as seller, grant priceUpdater, transfer ownership to timelock;
 *   2. impersonate the timelock to run the exact migration batch:
 *      acceptOwnership -> old.setTreasury(new) -> old.withdrawXom(excess) ->
 *      new.creditSellerXom(rick, excess) -> new.setActiveSeller(rick);
 *   3. confirm the old contract keeps the existing 2,777.77 XOM claim funded
 *      and the retired wallet can still claim it on the old contract;
 *   4. price update by the authorized updater, then bond + 7-day claim on the
 *      fork, with the accounting invariant balance == totalAccountedXom;
 *   5. seller substitution moves only unencumbered XOM and leaves bonds intact.
 *
 * Run:
 *   anvil --fork-url https://rpc.omnicoin.net --port 8550 --chain-id 88008
 *   CONFIRM_FORK=YES FORK_RPC=http://127.0.0.1:8550 \
 *     node scripts/liquidity/rehearse-bonding-v2-fork.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ARTIFACTS = path.resolve(__dirname, "../../artifacts/contracts/liquidity");
const RPC = process.env.FORK_RPC || "http://127.0.0.1:8550";
if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(RPC)) {
  throw new Error(`refusing non-local RPC ${RPC}; this rehearsal is fork-only`);
}
if (process.env.CONFIRM_FORK !== "YES") {
  console.log("Set CONFIRM_FORK=YES to run the local fork rehearsal.");
  process.exit(0);
}

const XOM = "0x1eE61487F08F715055358A1F020A86c9E571ED78";
const USDC = "0x81f4072fCca24d373FFCB34c248995DFC6c1219C";
const TREASURY = "0x17624a2DCCc71E4c35DA97d633025fE2badD3477";
const FORWARDER = "0xaF8c638b69A61e28617e0C71178D4910aB4e83E5";
const TIMELOCK = "0x4f78386cA05E333639151fe0508b21D893CaD222";
const SUCCESSOR = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";
const RICK = "0xEFc0015487b4fF046981bB427553496d14D0873A";
const EXECUTOR = "0x41f874818D98CD00fE655265c5186aFAaF20ed7B";
const OLD_BONDING = "0xdC6F422daF15575D8FDbB633B929C0333212f168";
const RETIRED = "0x213490a7C0E1681ad4239FBbE829994aeEecd193";
const BUYER = "0x00000000000000000000000000000000000A11CE";
const SELLER2 = "0x0000000000000000000000000000000000000B0B";
const INITIAL_PRICE = ethers.parseUnits("0.0000505", 18);
const DISCOUNT_BPS = 1_000n;
const VESTING = 7n * 86_400n;
const CAPACITY = 10_000n * 10n ** 6n;

const p = new ethers.JsonRpcProvider(RPC, 88008, { staticNetwork: true });
const log = (m) => console.log(`[bonding-v2-fork] ${m}`);
const assert = (c, m) => { if (!c) throw new Error(`ASSERT: ${m}`); };

async function impersonate(addr) {
  await p.send("anvil_impersonateAccount", [addr]);
  await p.send("anvil_setBalance", [addr, "0x56BC75E2D63100000"]); // 100 native XOM
}
async function signer(addr) { return p.getSigner(addr); }
async function send(from, to, abi, fn, args = []) {
  const s = await signer(from);
  const c = new ethers.Contract(to, abi, s);
  const tx = await c[fn](...args, { gasLimit: 15_000_000 });
  const r = await tx.wait();
  if (!r || r.status !== 1) throw new Error(`${fn} reverted`);
  return r;
}
async function advance(seconds) {
  await p.send("evm_increaseTime", [seconds]);
  await p.send("evm_mine", []);
}

async function main() {
  const newArt = JSON.parse(fs.readFileSync(path.join(ARTIFACTS, "OmniBondingV2.sol/OmniBondingV2.json"), "utf8"));
  const oldArt = JSON.parse(fs.readFileSync(path.join(ARTIFACTS, "OmniBonding.sol/OmniBonding.json"), "utf8"));
  const block = await p.getBlock("latest");
  log(`fork block ${block.number} ${new Date(block.timestamp * 1000).toISOString()}`);
  log(`initial price ${INITIAL_PRICE} ($${ethers.formatUnits(INITIAL_PRICE, 18)})`);

  for (const a of [SUCCESSOR, TIMELOCK, RICK, EXECUTOR, RETIRED, BUYER, SELLER2]) await impersonate(a);

  const erc20 = new ethers.Interface([
    "function balanceOf(address) view returns (uint256)",
    "function approve(address,uint256) returns (bool)",
    "function transfer(address,uint256) returns (bool)",
  ]);
  const xom = new ethers.Contract(XOM, erc20, p);
  const usdc = new ethers.Contract(USDC, erc20, p);
  const old = new ethers.Contract(OLD_BONDING, oldArt.abi, p);

  // 1. Read old contract state.
  const oldOwner = await old.owner();
  assert(oldOwner.toLowerCase() === TIMELOCK.toLowerCase(), `old owner ${oldOwner} != timelock`);
  const oldBalance = await xom.balanceOf(OLD_BONDING);
  const oldOutstanding = await old.totalXomOutstanding();
  const excess = oldBalance - oldOutstanding;
  assert(excess > 0n, "old contract has no excess XOM");
  const oldBondBefore = await old.getBondInfo(RETIRED, USDC);
  log(`old balance ${ethers.formatEther(oldBalance)} XOM, outstanding ${ethers.formatEther(oldOutstanding)}, excess ${ethers.formatEther(excess)}`);
  log(`old bond for retired wallet: owed=${ethers.formatEther(oldBondBefore[0])} claimed=${ethers.formatEther(oldBondBefore[1])} claimable=${ethers.formatEther(oldBondBefore[2])}`);
  assert(oldBondBefore[0] > 0n, "expected existing old bond");

  // 2. Deploy new contract as the successor and configure it.
  const successorSigner = await signer(SUCCESSOR);
  const Factory = new ethers.ContractFactory(newArt.abi, newArt.bytecode, successorSigner);
  const fresh = await Factory.deploy(XOM, TREASURY, INITIAL_PRICE, FORWARDER, { gasLimit: 6_000_000 });
  await fresh.waitForDeployment();
  const deployReceipt = await fresh.deploymentTransaction().wait();
  const newAddr = await fresh.getAddress();
  log(`OmniBondingV2 deployed ${newAddr} (block ${deployReceipt.blockNumber})`);
  const ci = new ethers.Interface(newArt.abi);
  await send(SUCCESSOR, newAddr, ci, "addBondAsset", [USDC, 6, DISCOUNT_BPS, VESTING, CAPACITY]);
  await send(SUCCESSOR, newAddr, ci, "addSeller", [RICK, RICK]);
  await send(SUCCESSOR, newAddr, ci, "setPriceUpdater", [EXECUTOR, true]);
  await send(SUCCESSOR, newAddr, ci, "transferOwnership", [TIMELOCK]);
  assert((await fresh.pendingOwner()).toLowerCase() === TIMELOCK.toLowerCase(), "pendingOwner not timelock");
  assert((await fresh.owner()).toLowerCase() === SUCCESSOR.toLowerCase(), "owner should remain successor pending accept");

  // 3. Migration batch as the timelock (simulates governance executeBatch order).
  await send(TIMELOCK, newAddr, ci, "acceptOwnership", []);
  await send(TIMELOCK, OLD_BONDING, oldArt.abi, "setTreasury", [newAddr]);
  await send(TIMELOCK, OLD_BONDING, oldArt.abi, "withdrawXom", [excess]);
  await send(TIMELOCK, newAddr, ci, "creditSellerXom", [RICK, excess]);
  await send(TIMELOCK, newAddr, ci, "setActiveSeller", [RICK]);
  assert((await fresh.owner()).toLowerCase() === TIMELOCK.toLowerCase(), "new owner not timelock");
  assert((await old.owner()).toLowerCase() === TIMELOCK.toLowerCase(), "old owner changed");
  assert((await xom.balanceOf(OLD_BONDING)) === oldOutstanding, "old contract should retain exactly the outstanding claim");
  assert((await old.totalXomOutstanding()) === oldOutstanding, "old outstanding changed");
  assert((await xom.balanceOf(newAddr)) === excess, "new contract should hold the migrated excess");
  assert((await fresh.totalAccountedXom()) === excess, "totalAccountedXom mismatch");
  const seller = await fresh.getSellerInfo(RICK);
  assert(seller.exists && seller.active && seller.xomAvailable === excess && seller.xomOutstanding === 0n, "seller not credited/active");
  assert((await fresh.activeSeller()).toLowerCase() === RICK.toLowerCase(), "activeSeller not rick");
  log(`migration OK: old keeps ${ethers.formatEther(await xom.balanceOf(OLD_BONDING))} XOM for the legacy claim; new holds ${ethers.formatEther(await xom.balanceOf(newAddr))} XOM credited to seller rick`);

  // 4. Legacy claim still works on the old contract.
  const retiredXomBefore = await xom.balanceOf(RETIRED);
  const claimable = oldBondBefore[2];
  assert(claimable > 0n, "legacy claim should be claimable (vesting ended)");
  await send(RETIRED, OLD_BONDING, oldArt.abi, "claim", [USDC]);
  const retiredGain = (await xom.balanceOf(RETIRED)) - retiredXomBefore;
  assert(retiredGain === claimable, `legacy claim paid ${retiredGain} != ${claimable}`);
  assert((await xom.balanceOf(OLD_BONDING)) === oldOutstanding - claimable, "old balance after legacy claim mismatch");
  log(`legacy claim OK: retired wallet received ${ethers.formatEther(retiredGain)} XOM from old contract; old balance now ${ethers.formatEther(await xom.balanceOf(OLD_BONDING))}`);

  // 5. Price follow by authorized updater; unauthorized rejected.
  await advance(301);
  const nextPrice = (INITIAL_PRICE * 102n) / 100n;
  let unauthorizedReverted = false;
  try {
    await send(RICK, newAddr, ci, "setXomPrice", [nextPrice]);
  } catch { unauthorizedReverted = true; }
  assert(unauthorizedReverted, "non-updater should not set price");
  await send(EXECUTOR, newAddr, ci, "setXomPrice", [nextPrice]);
  assert((await fresh.fixedXomPrice()) === nextPrice, "price not updated");
  log(`price update OK: ${INITIAL_PRICE} -> ${nextPrice}`);

  // 6. Buyer bonds 10 USDC, seller receives USDC; 7-day claim succeeds.
  const usdcIf = new ethers.Interface(["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)"]);
  const bondAmount = 10n * 10n ** 6n;
  await send(RICK, USDC, usdcIf, "transfer", [BUYER, bondAmount]);
  const sellerUsdcBeforeBond = await usdc.balanceOf(RICK);
  await send(BUYER, USDC, usdcIf, "approve", [newAddr, bondAmount]);
  await send(BUYER, newAddr, ci, "bond", [USDC, bondAmount]);
  const expectedOwed = (bondAmount * 10n ** 12n * 10n ** 18n) / ((nextPrice * (10_000n - DISCOUNT_BPS)) / 10_000n);
  const bondInfo = await fresh.getBondInfo(BUYER, USDC);
  assert(bondInfo[0] === expectedOwed, `xomOwed ${bondInfo[0]} != ${expectedOwed}`);
  assert((await usdc.balanceOf(RICK)) === sellerUsdcBeforeBond + bondAmount, "seller did not receive USDC");
  const sellerAfterBond = await fresh.getSellerInfo(RICK);
  assert(sellerAfterBond.xomOutstanding === expectedOwed, "seller outstanding mismatch");
  assert(sellerAfterBond.xomAvailable === excess - expectedOwed, "seller available mismatch");
  assert((await xom.balanceOf(newAddr)) === (await fresh.totalAccountedXom()), "accounting invariant broken after bond");
  log(`bond OK: 10 USDC -> ${ethers.formatEther(expectedOwed)} XOM owed; seller rick received 10 USDC`);

  await advance(Number(VESTING) + 1);
  const buyerXomBefore = await xom.balanceOf(BUYER);
  await send(BUYER, newAddr, ci, "claim", [USDC]);
  const buyerGain = (await xom.balanceOf(BUYER)) - buyerXomBefore;
  assert(buyerGain === expectedOwed, `claim paid ${buyerGain} != ${expectedOwed}`);
  assert((await fresh.totalXomOutstanding()) === 0n, "outstanding should be zero after claim");
  assert((await xom.balanceOf(newAddr)) === (await fresh.totalAccountedXom()), "accounting invariant broken after claim");
  log(`claim OK: buyer received ${ethers.formatEther(buyerGain)} XOM; contract XOM == totalAccountedXom`);

  // 7. Seller substitution leaves accounting intact.
  const availBefore = (await fresh.getSellerInfo(RICK)).xomAvailable;
  await send(TIMELOCK, newAddr, ci, "substituteSeller", [RICK, SELLER2, SELLER2]);
  const oldSeller = await fresh.getSellerInfo(RICK);
  const newSeller = await fresh.getSellerInfo(SELLER2);
  assert(oldSeller.xomAvailable === 0n && oldSeller.active === false, "old seller not cleared/deactivated");
  assert(newSeller.xomAvailable === availBefore && newSeller.active === true, "new seller did not receive available XOM");
  assert((await fresh.activeSeller()).toLowerCase() === SELLER2.toLowerCase(), "active seller not substituted");
  assert((await xom.balanceOf(newAddr)) === (await fresh.totalAccountedXom()), "accounting invariant broken after substitution");
  log(`substitution OK: ${ethers.formatEther(availBefore)} XOM moved to seller2; accounting intact`);

  log("PASS — deployment, migration, legacy claim, price follow, bond/claim and seller substitution rehearsed on fork");
}

main().catch((e) => { console.error("[bonding-v2-fork] FAIL", e); process.exit(1); });
