#!/usr/bin/env node
/**
 * CSW 5 fork rehearsal — PreFundedTranche on an Anvil fork of OmniCoin L1.
 *
 * Deploys the audited PreFundedTrancheFactory and a tranche with the approved
 * tranche-1 parameters (5,000,000 XOM personal seed from rick, 180 days, 25%
 * per-wallet cap, allowlist Merkle root, PERSONAL funding, 100% roll-forward),
 * opens it, stakes real pool-6 LP tokens (transferred from the president
 * account on the fork), claims, unstakes, closes, settles, rolls forward, and
 * reconciles every wei.
 *
 * SAFETY: fork-only. Refuses any RPC that is not 127.0.0.1 / localhost / ::1.
 * No transaction is ever sent to mainnet. Run:
 *   anvil --fork-url https://rpc.omnicoin.net --port 8550 --chain-id 88008
 *   FORK_RPC=http://127.0.0.1:8550 node scripts/liquidity/rehearse-tranche-fork.mjs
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
  // Keep it explicit — this impersonates accounts and mutates only the fork.
  console.log("Set CONFIRM_FORK=YES to run the local fork rehearsal.");
  process.exit(0);
}

const XOM = "0x1eE61487F08F715055358A1F020A86c9E571ED78";
const LP = "0xc2aab143574099d7420A7a4cE4dc6c91a2a0fDf5";
const RICK = "0xEFc0015487b4fF046981bB427553496d14D0873A";
const PRESIDENT = "0x062A30E755cC3633EeCd3cDa505725aa50ef222C";
const STAKER1 = "0x00000000000000000000000000000000000A0001";
const STAKER2 = "0x00000000000000000000000000000000000A0002";
const BUDGET = ethers.parseEther("5000000");
const DURATION = 180n * 86400n;
const CAP_BPS = 2500n;
const DAY = 86400;

const p = new ethers.JsonRpcProvider(RPC, 88008, { staticNetwork: true });
const log = (m) => console.log(`[tranche-fork] ${m}`);
const assert = (c, m) => { if (!c) throw new Error(`ASSERT: ${m}`); };

async function impersonate(addr) {
  await p.send("anvil_impersonateAccount", [addr]);
  await p.send("anvil_setBalance", [addr, "0x56BC75E2D63100000"]); // 100 native XOM
}
async function send(from, to, iface, fn, args = []) {
  const signer = await p.getSigner(from);
  const c = new ethers.Contract(to, iface, signer);
  const tx = await c[fn](...args, { gasLimit: 15_000_000 });
  const r = await tx.wait();
  if (!r || r.status !== 1) throw new Error(`${fn} reverted`);
  return r;
}
async function advance(days) {
  await p.send("evm_increaseTime", [days * DAY]);
  await p.send("evm_mine", []);
}
const hashPair = (a, b) => (BigInt(a) <= BigInt(b) ? ethers.keccak256(ethers.concat([a, b])) : ethers.keccak256(ethers.concat([b, a])));
const leaf = (addr) => ethers.keccak256(ethers.solidityPacked(["address"], [addr]));

async function main() {
  const factoryArt = JSON.parse(fs.readFileSync(path.join(ARTIFACTS, "PreFundedTrancheFactory.sol/PreFundedTrancheFactory.json"), "utf8"));
  const trancheArt = JSON.parse(fs.readFileSync(path.join(ARTIFACTS, "PreFundedTranche.sol/PreFundedTranche.json"), "utf8"));
  const block = await p.getBlock("latest");
  log(`fork block ${block.number} ${new Date(block.timestamp * 1000).toISOString()}`);

  for (const a of [RICK, PRESIDENT, STAKER1, STAKER2]) await impersonate(a);
  const xom = new ethers.Contract(XOM, ["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)"], p);
  const lp = new ethers.Contract(LP, ["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)"], p);

  const xomBefore = await xom.balanceOf(RICK);
  log(`rick XOM before ${ethers.formatEther(xomBefore)}`);

  // Deploy factory (from rick's impersonated laptop key on the fork)
  const rickSigner = await p.getSigner(RICK);
  const Factory = new ethers.ContractFactory(factoryArt.abi, factoryArt.bytecode, rickSigner);
  const factory = await Factory.deploy({ gasLimit: 15_000_000 });
  await factory.waitForDeployment();
  const factoryAddr = await factory.getAddress();
  log(`factory deployed ${factoryAddr}`);

  const l1 = leaf(STAKER1);
  const l2 = leaf(STAKER2);
  const root = hashPair(l1, l2);
  const proof1 = [l2];
  const proof2 = [l1];
  const now = Number((await p.getBlock("latest")).timestamp);
  const params = [
    XOM, LP, 0 /* PERSONAL */, RICK, BUDGET, now + 30 * DAY, DURATION, CAP_BPS, root, 10000,
  ];
  const createTx = await factory.create(...params, { gasLimit: 15_000_000 });
  const createRc = await createTx.wait();
  let trancheAddr;
  for (const l of createRc.logs) {
    try {
      const parsed = factory.interface.parseLog(l);
      if (parsed && parsed.name === "TrancheCreated") trancheAddr = parsed.args.tranche;
    } catch { /* ignore */ }
  }
  assert(trancheAddr, "TrancheCreated event missing");
  log(`tranche deployed ${trancheAddr}`);
  const tranche = new ethers.Contract(trancheAddr, trancheArt.abi, p);
  const tIface = new ethers.Interface(trancheArt.abi);

  // Verify immutables
  assert((await tranche.targetAmount()) === BUDGET, "targetAmount");
  assert((await tranche.rewardDuration()) === DURATION, "rewardDuration");
  assert((await tranche.perWalletCapBps()) === CAP_BPS, "perWalletCapBps");
  assert((await tranche.eligibilityRoot()) === root, "eligibilityRoot");
  assert((await tranche.rollForwardBps()) === 10000n, "rollForwardBps");
  assert((await tranche.allowedFunder()).toLowerCase() === RICK.toLowerCase(), "allowedFunder");

  // Seed from rick: approve + fund 5,000,000 XOM
  await send(RICK, XOM, new ethers.Interface(["function approve(address,uint256) returns (bool)"]), "approve", [trancheAddr, BUDGET]);
  await send(RICK, trancheAddr, tIface, "fund", [BUDGET]);
  assert((await tranche.totalDeposited()) === BUDGET, "totalDeposited");
  assert((await tranche.state()) === 0n, "state should be ACCUMULATING");
  log(`seeded ${ethers.formatEther(BUDGET)} XOM (rick XOM after ${ethers.formatEther(await xom.balanceOf(RICK))})`);

  // Open
  await send(RICK, trancheAddr, tIface, "open", []);
  assert((await tranche.state()) === 1n, "state should be OPEN");
  log("opened");

  // Move real LP from the president account on the fork and stake two wallets
  const lpBalP = await lp.balanceOf(PRESIDENT);
  const stakeAmt = lpBalP / 4n; // two equal stakes, leave remainder with president
  assert(stakeAmt > 0n, "president has no unstaked LP");
  log(`president unstaked LP ${lpBalP}; transferring ${stakeAmt} to each staker`);
  const lpIface = new ethers.Interface(["function transfer(address,uint256) returns (bool)", "function approve(address,uint256) returns (bool)"]);
  await send(PRESIDENT, LP, lpIface, "transfer", [STAKER1, stakeAmt]);
  await send(PRESIDENT, LP, lpIface, "transfer", [STAKER2, stakeAmt]);
  for (const [s, proof] of [[STAKER1, proof1], [STAKER2, proof2]]) {
    await send(s, LP, lpIface, "approve", [trancheAddr, stakeAmt]);
    await send(s, trancheAddr, tIface, "stake", [stakeAmt, proof]);
  }
  assert((await tranche.totalStaked()) === stakeAmt * 2n, "totalStaked");
  log(`staked ${stakeAmt * 2n} LP (2 wallets)`);

  // Halfway: staker1 claims, staker2 unstakes (principal) + claims credit
  await advance(90);
  const cap = (BUDGET * CAP_BPS) / 10000n;
  await send(STAKER1, trancheAddr, tIface, "claim", []);
  const stake2 = await tranche.users(STAKER2);
  await send(STAKER2, trancheAddr, tIface, "unstake", [stake2.amount]);
  await send(STAKER2, trancheAddr, tIface, "claim", []);
  const s1credit = await tranche.credit(STAKER1);
  log(`day 90: staker1 paid/credit=${ethers.formatEther(await tranche.credit(STAKER1))} cap=${ethers.formatEther(cap)} staker1 totalPaid=${ethers.formatEther((await tranche.users(STAKER1)).paid)} staker2 paid=${ethers.formatEther((await tranche.users(STAKER2)).paid)} remaining credit1=${s1credit}`);
  assert((await lp.balanceOf(STAKER2)) >= stakeAmt, "staker2 LP principal returned");

  // Close at rewardEnd
  await advance(91);
  assert((await tranche.state()) === 2n, "state should be CLOSED");
  await send(RICK, trancheAddr, tIface, "finalize", []);
  for (const s of [STAKER1, STAKER2]) {
    await send(RICK, trancheAddr, tIface, "settleFor", [s]);
  }
  await send(RICK, trancheAddr, tIface, "claim", []); // no-op for rick
  // Settle any remaining credit for staker1 (settleFor pushed) — claim again to be safe
  await send(STAKER1, trancheAddr, tIface, "claim", []);
  const unalloc = await tranche.unallocated();
  const roll = await tranche.rollForwardAmount();
  log(`closed: totalPaid=${ethers.formatEther(await tranche.totalPaid())} totalForfeited=${ethers.formatEther(await tranche.totalForfeited())} unallocated=${ethers.formatEther(unalloc)} rollForwardAmount=${ethers.formatEther(roll)}`);
  assert(roll === unalloc, "100% roll-forward must equal unallocated");

  // Roll forward
  const rollTx = await send(RICK, trancheAddr, tIface, "startNextTranche", []);
  let nextAddr;
  for (const l of rollTx.logs) {
    try {
      const parsed = tIface.parseLog(l);
      if (parsed && parsed.name === "NextTrancheStarted") nextAddr = parsed.args.nextTranche;
    } catch { /* ignore */ }
  }
  assert(nextAddr, "NextTrancheStarted missing");
  const next = new ethers.Contract(nextAddr, trancheArt.abi, p);
  const nextBal = await xom.balanceOf(nextAddr);
  log(`next tranche ${nextAddr} balance=${ethers.formatEther(nextBal)}`);
  assert(nextBal === roll, "next tranche funded exactly the roll-forward amount");

  // Reconcile every wei: initial budget == paid + rolled forward + remaining dust in old tranche
  const oldBal = await xom.balanceOf(trancheAddr);
  const paid = await tranche.totalPaid();
  const sum = paid + nextBal + oldBal;
  log(`reconcile: paid ${paid} + next ${nextBal} + oldRemainder ${oldBal} = ${sum} ; budget ${BUDGET} ; diff ${sum - BUDGET}`);
  assert(sum === BUDGET, "wei reconciliation failed");
  assert((await tranche.rolledForward()) === roll, "rolledForward mismatch");
  log("PASS — every wei reconciled");
}
main().catch((e) => { console.error("[tranche-fork] FAIL", e); process.exit(1); });
