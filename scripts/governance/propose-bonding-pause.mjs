#!/usr/bin/env node
/**
 * SUPERSEDED 2026-12-20 — DO NOT BROADCAST.
 * Founder chose to redeploy OmniBonding as OmniBondingV2 (multi-seller,
 * market-following price) instead of pausing the old contract by governance.
 * This script is kept only as historical record; its dry-run id 36 was never
 * proposed. Use scripts/liquidity/deploy-bonding-v2.mjs plus
 * scripts/governance/propose-bonding-v2-migration.mjs instead.
 *
 * CRITICAL governance proposal to pause OmniBonding (POL).
 *
 * Why: OmniBonding's fixed contract price is $0.004 XOM, far above the live
 * market reference (~$0.0000504, ~79x). The owner is the timelock, so only a
 * governance action can call pause(). Pausing stops new bond() calls while
 * leaving claim / vested-bond redemption paths usable.
 *
 * Action (one CRITICAL action on OmniGovernance, 7-day timelock):
 *   OmniBonding.pause()
 * The timelock is owner() of OmniBonding, so the proposal executes as a normal
 * governance action after the vote + 7-day timelock.
 *
 * SAFETY: dry-run by default; requires --execute to send. The proposal is
 * created with the treasury key selected by DERIVED ADDRESS (never filename).
 *
 * Usage (founder laptop, PowerShell, from C:\Users\rickc\ob-keys):
 *   node propose-bonding-pause.mjs
 *   node propose-bonding-pause.mjs --execute
 */
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const RPC_URL = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const GOVERNOR = "0xa812904860c615FeCE377F17F87670EcA0E0899c";
const TIMELOCK = "0x4f78386cA05E333639151fe0508b21D893CaD222";
const TREASURY = "0x5169ce023c76f516710395BDad053d935C054aa2";
const BONDING = "0xdC6F422daF15575D8FDbB633B929C0333212f168";
const XOM = "0x1eE61487F08F715055358A1F020A86c9E571ED78";
const COMPROMISED_DEPLOYER = "0x021868f2E3D49C059EF52B539AAa933B437e0321";

const CRITICAL = 1;

const GOVERNOR_ABI = [
  "function propose(uint8 proposalType, address[] targets, uint256[] values, bytes[] calldatas, string description) returns (uint256)",
  "function proposalCount() view returns (uint256)",
];
const BONDING_ABI = [
  "function owner() view returns (address)",
  "function paused() view returns (bool)",
  "function fixedXomPrice() view returns (uint256)",
  "function priceOracle() view returns (address)",
  "function bondAssets(uint256) view returns (address)",
  "function pause()",
];
const ERC20_ABI = ["function balanceOf(address) view returns (uint256)"];

function log(m) {
  console.log(`[bonding-pause] ${m}`);
}
function assert(cond, msg) {
  if (!cond) throw new Error(`STOP: ${msg}`);
}
function parseArgs() {
  const argv = process.argv.slice(2);
  const keyDirIdx = argv.indexOf("--key-dir");
  const keyDir =
    keyDirIdx >= 0
      ? argv[keyDirIdx + 1]
      : argv.find((a) => a.startsWith("--key-dir="))?.slice(10) ?? process.cwd();
  return { execute: argv.includes("--execute"), keyDir };
}
function keyByAddress(keyDir, wanted) {
  for (const name of fs.readdirSync(keyDir)) {
    if (!name.toLowerCase().endsWith(".pk")) continue;
    const raw = fs
      .readFileSync(path.join(keyDir, name), "utf8")
      .trim()
      .replace(/^["']|["']$/g, "");
    const hex = raw.startsWith("0x") ? raw : `0x${raw}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) continue;
    const wallet = new ethers.Wallet(hex);
    if (wallet.address.toLowerCase() === wanted.toLowerCase()) {
      return { wallet, file: name };
    }
  }
  throw new Error(`no .pk in ${keyDir} derives ${wanted}`);
}

async function main() {
  const { execute, keyDir } = parseArgs();
  const provider = new ethers.JsonRpcProvider(RPC_URL, 88008);
  const network = await provider.getNetwork();
  assert(Number(network.chainId) === 88008, `wrong chain ${network.chainId}`);

  const bonding = new ethers.Contract(BONDING, BONDING_ABI, provider);
  const owner = await bonding.owner();
  const paused = await bonding.paused();
  const fixedXomPrice = await bonding.fixedXomPrice();
  const priceOracle = await bonding.priceOracle();
  const asset0 = await bonding.bondAssets(0);
  const xom = new ethers.Contract(XOM, ERC20_ABI, provider);
  const bondingXom = await xom.balanceOf(BONDING);

  log(`OmniBonding ${BONDING}`);
  log(`owner ${owner}`);
  log(`paused ${paused}`);
  log(`fixedXomPrice ${fixedXomPrice.toString()} (${ethers.formatEther(fixedXomPrice)} XOM/USD)`);
  log(`priceOracle ${priceOracle}`);
  log(`bondAssets(0) ${asset0}`);
  log(`XOM balance ${ethers.formatEther(bondingXom)}`);

  assert(
    owner.toLowerCase() === TIMELOCK.toLowerCase(),
    `owner ${owner} != timelock ${TIMELOCK}`,
  );
  assert(!paused, "OmniBonding is already paused");
  assert(xom.target.toLowerCase() !== ethers.ZeroAddress, "XOM token unset");
  assert(asset0 !== ethers.ZeroAddress, "bond asset not configured");
  assert(
    TREASURY.toLowerCase() !== COMPROMISED_DEPLOYER.toLowerCase(),
    "treasury address must not be the compromised deployer",
  );

  const iface = new ethers.Interface(BONDING_ABI);
  const calldata = iface.encodeFunctionData("pause", []);
  assert(
    calldata.slice(0, 10) === ethers.id("pause()").slice(0, 10),
    "unexpected pause selector",
  );
  const description =
    "Liquidity v2 (bonding safety): pause OmniBonding " +
    `${BONDING}. The contract fixes the bond price at ${ethers.formatEther(fixedXomPrice)} XOM/USD, ` +
    "far above the live market reference, and new app purchases are disabled pending governance review. " +
    "pause() is owner-only (owner is the timelock); claim and vested-bond redemption remain available. " +
    "Critical 7-day timelock.";

  log(`proposalType CRITICAL(1)`);
  log(`action 1: target=${BONDING} value=0 calldata=${calldata}`);
  log(`description: ${description}`);

  const governor = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, provider);
  const proposeData = governor.interface.encodeFunctionData("propose", [
    CRITICAL,
    [BONDING],
    [0n],
    [calldata],
    description,
  ]);
  const returned = await provider.call({ from: TREASURY, to: GOVERNOR, data: proposeData });
  const nextId = BigInt(returned);
  log(`governor dry-run passed; proposal would be id ${nextId.toString()}`);

  if (!execute) {
    log("DRY RUN — nothing sent. Add --execute from the founder laptop (treasury key) after CSW approval.");
    return;
  }

  const { wallet, file } = keyByAddress(keyDir, TREASURY);
  assert(
    wallet.address.toLowerCase() !== COMPROMISED_DEPLOYER.toLowerCase(),
    "refusing compromised deployer key",
  );
  log(`signing with treasury key matched by derived address from file ${file}`);
  const signer = wallet.connect(provider);
  const tx = await signer.sendTransaction({
    to: GOVERNOR,
    data: proposeData,
    gasPrice: 2n,
    gasLimit: 3_000_000,
  });
  log(`proposal tx sent ${tx.hash}`);
  const receipt = await tx.wait();
  assert(receipt !== null && receipt.status === 1, "proposal transaction reverted");
  const count = await governor.proposalCount();
  log(`proposal created: id ${count.toString()} block ${receipt.blockNumber} tx ${tx.hash}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
