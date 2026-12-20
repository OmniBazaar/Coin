#!/usr/bin/env node
/**
 * ROUTINE governance proposal to migrate the old OmniBonding's excess XOM into
 * the newly deployed OmniBondingV2 and hand its ownership to the timelock.
 *
 * Actions (one batch, all non-critical selectors → ROUTINE, 48h timelock):
 *   1. newBond.acceptOwnership()                      (timelock accepts pending owner)
 *   2. oldBond.setTreasury(newBond)                   (direct old withdrawals to newBond)
 *   3. oldBond.withdrawXom(excess)                    (moves old excess; leaves the
 *                                                       existing claim funded)
 *   4. newBond.creditSellerXom(rick, excess)          (credits rick's seller inventory)
 *   5. newBond.setActiveSeller(rick)                  (makes rick the active seller)
 *
 * The old contract's existing bond (2,777.777… XOM owed to the retired wallet
 * 0x2134…d193) stays funded on the old contract and remains claimable there.
 *
 * SAFETY: dry-run by default; requires --execute to send. Signs with the
 * treasury key selected by derived address (never filename). Refuses the
 * compromised deployer address. Never prints key material.
 *
 * Usage (founder laptop, PowerShell, from C:\Users\rickc\ob-keys):
 *   node .\propose-bonding-v2-migration.mjs --new-bonding 0x<deployed>
 *   node .\propose-bonding-v2-migration.mjs --new-bonding 0x<deployed> --execute
 */
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const RPC_URL = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const GOVERNOR = "0xa812904860c615FeCE377F17F87670EcA0E0899c";
const TIMELOCK = "0x4f78386cA05E333639151fe0508b21D893CaD222";
const TREASURY = "0x5169ce023c76f516710395BDad053d935C054aa2";
const OLD_BONDING = "0xdC6F422daF15575D8FDbB633B929C0333212f168";
const XOM = "0x1eE61487F08F715055358A1F020A86c9E571ED78";
const RICK = "0xEFc0015487b4fF046981bB427553496d14D0873A";
const USDC = "0x81f4072fCca24d373FFCB34c248995DFC6c1219C";
const COMPROMISED_DEPLOYER = "0x021868f2E3D49C059EF52B539AAa933B437e0321";

const GOVERNOR_ABI = [
  "function propose(uint8 proposalType, address[] targets, uint256[] values, bytes[] calldatas, string description) returns (uint256)",
  "function proposalCount() view returns (uint256)",
  "function state(uint256) view returns (uint8)",
];
const TIMELOCK_ABI = [
  "function isCriticalSelector(bytes4 selector) view returns (bool)",
];
const OLD_ABI = [
  "function owner() view returns (address)",
  "function totalXomOutstanding() view returns (uint256)",
  "function setTreasury(address)",
  "function withdrawXom(uint256 amount)",
];
const NEW_ABI = [
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function acceptOwnership()",
  "function creditSellerXom(address seller, uint256 amount)",
  "function setActiveSeller(address seller)",
  "function getSellerInfo(address seller) view returns (tuple(bool exists, bool active, address payout, uint256 xomAvailable, uint256 xomOutstanding, uint256 totalXomDispensed, uint256 totalValueReceived))",
  "function activeSeller() view returns (address)",
  "function paused() view returns (bool)",
  "function XOM() view returns (address)",
  "function getBondTerms(address asset) view returns (bool enabled, uint256 discountBps, uint256 vestingPeriod, uint256 dailyCapacity, uint256 dailyRemaining)",
];
const ERC20_ABI = ["function balanceOf(address) view returns (uint256)"];

function log(m) { console.log(`[bonding-v2-migration] ${m}`); }
function assert(cond, msg) { if (!cond) throw new Error(`STOP: ${msg}`); }

function parseArgs() {
  const argv = process.argv.slice(2);
  const get = (flag) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : argv.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1);
  };
  return {
    execute: argv.includes("--execute"),
    newBonding: get("--new-bonding"),
    seller: get("--seller") || RICK,
    keyDir: get("--key-dir") || process.cwd(),
  };
}

function keyByAddress(keyDir, wanted) {
  const addresses = [];
  for (const name of fs.readdirSync(keyDir)) {
    if (!name.toLowerCase().endsWith(".pk")) continue;
    const raw = fs.readFileSync(path.join(keyDir, name), "utf8").trim().replace(/^["']|["']$/g, "");
    const hex = raw.startsWith("0x") ? raw : `0x${raw}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) continue;
    const wallet = new ethers.Wallet(hex);
    addresses.push(wallet.address);
    if (wallet.address.toLowerCase() === COMPROMISED_DEPLOYER.toLowerCase()) {
      throw new Error("refusing the compromised deployer key");
    }
    if (wallet.address.toLowerCase() === wanted.toLowerCase()) {
      return { wallet, file: name };
    }
  }
  throw new Error(`no .pk in ${keyDir} derives ${wanted}; addresses present: ${addresses.join(", ") || "(none)"}`);
}

async function main() {
  const args = parseArgs();
  assert(args.newBonding && ethers.isAddress(args.newBonding), "pass --new-bonding 0x<deployed OmniBondingV2>");
  const newBonding = ethers.getAddress(args.newBonding);
  const seller = ethers.getAddress(args.seller);
  assert(newBonding.toLowerCase() !== OLD_BONDING.toLowerCase(), "new bonding must differ from old");
  assert(seller.toLowerCase() !== COMPROMISED_DEPLOYER.toLowerCase(), "refusing compromised seller");

  const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true });
  const network = await provider.getNetwork();
  assert(Number(network.chainId) === CHAIN_ID, `wrong chain ${network.chainId}`);
  const block = await provider.getBlock("latest");
  log(`chain ${CHAIN_ID} block ${block.number} ${new Date(block.timestamp * 1000).toISOString()}`);

  const xom = new ethers.Contract(XOM, ERC20_ABI, provider);
  const old = new ethers.Contract(OLD_BONDING, OLD_ABI, provider);
  const fresh = new ethers.Contract(newBonding, NEW_ABI, provider);
  assert((await provider.getCode(newBonding)).length > 2, "newBonding has no code");
  const oldOwner = await old.owner();
  assert(oldOwner.toLowerCase() === TIMELOCK.toLowerCase(), `old owner ${oldOwner} != timelock`);
  const oldBalance = await xom.balanceOf(OLD_BONDING);
  const oldOutstanding = await old.totalXomOutstanding();
  assert(oldBalance > oldOutstanding, `old balance ${oldBalance} <= outstanding ${oldOutstanding}`);
  const excess = oldBalance - oldOutstanding;
  log(`old OmniBonding ${OLD_BONDING}: balance ${ethers.formatEther(oldBalance)}, outstanding ${ethers.formatEther(oldOutstanding)}, excess ${ethers.formatEther(excess)}`);

  const newOwner = await fresh.owner();
  const pending = await fresh.pendingOwner();
  const paused = await fresh.paused();
  const activeSeller = await fresh.activeSeller();
  const sellerInfo = await fresh.getSellerInfo(seller);
  const newXom = await fresh.XOM();
  const terms = await fresh.getBondTerms(USDC);
  log(`new ${newBonding}: owner ${newOwner}, pendingOwner ${pending}, paused ${paused}, activeSeller ${activeSeller}`);
  log(`seller ${seller}: exists=${sellerInfo.exists} active=${sellerInfo.active} available=${ethers.formatEther(sellerInfo.xomAvailable)}`);
  log(`new XOM ${newXom}; USDC terms enabled=${terms[0]} discountBps=${terms[1]} vesting=${terms[2]} cap=${terms[3]}`);
  assert(newOwner.toLowerCase() !== TIMELOCK.toLowerCase(), "new owner is already timelock; acceptOwnership would revert");
  assert(pending.toLowerCase() === TIMELOCK.toLowerCase(), "pendingOwner is not the timelock");
  assert(newXom.toLowerCase() === XOM.toLowerCase(), "new contract XOM mismatch");
  assert(terms[0] === true && terms[1] === 1_000n && terms[2] === 604_800n && terms[3] === 10_000n * 10n ** 6n,
    "USDC terms mismatch (expected enabled 10%, 7d, 10,000 USDC cap)");
  assert(!paused, "new contract is paused");
  assert(sellerInfo.exists, `seller ${seller} not added on new contract`);
  assert(activeSeller === ethers.ZeroAddress, "new contract already has an active seller");

  const oldIface = ethers.Interface.from(OLD_ABI);
  const newIface = ethers.Interface.from(NEW_ABI);
  const targets = [newBonding, OLD_BONDING, OLD_BONDING, newBonding, newBonding];
  const values = [0n, 0n, 0n, 0n, 0n];
  const calldatas = [
    newIface.encodeFunctionData("acceptOwnership", []),
    oldIface.encodeFunctionData("setTreasury", [newBonding]),
    oldIface.encodeFunctionData("withdrawXom", [excess]),
    newIface.encodeFunctionData("creditSellerXom", [seller, excess]),
    newIface.encodeFunctionData("setActiveSeller", [seller]),
  ];
  const labels = [
    "newBond.acceptOwnership()",
    `oldBond.setTreasury(${newBonding})`,
    `oldBond.withdrawXom(${excess})`,
    `newBond.creditSellerXom(${seller}, ${excess})`,
    `newBond.setActiveSeller(${seller})`,
  ];

  const timelock = new ethers.Contract(TIMELOCK, TIMELOCK_ABI, provider);
  let critical = false;
  for (let i = 0; i < calldatas.length; i += 1) {
    const selector = calldatas[i].slice(0, 10);
    const isCrit = await timelock.isCriticalSelector(selector);
    log(`action ${i + 1}: ${labels[i]} selector ${selector} critical=${isCrit}`);
    if (isCrit) critical = true;
  }
  const proposalType = critical ? 1 : 0;
  const description =
    `Bonding v2 migration: accept ownership of OmniBondingV2 ${newBonding}, ` +
    `move the old OmniBonding excess ${ethers.formatEther(excess)} XOM into it as seller ${seller}'s inventory, ` +
    `and activate ${seller} as the seller. The old contract retains ${ethers.formatEther(oldOutstanding)} XOM ` +
    `for its existing bond claim. ${critical ? "CRITICAL 7-day timelock." : "ROUTINE 48h timelock."}`;
  log(`proposalType ${critical ? "CRITICAL(1)" : "ROUTINE(0)"}`);
  log(`description: ${description}`);

  const governor = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, provider);
  const proposeData = governor.interface.encodeFunctionData("propose", [
    proposalType, targets, values, calldatas, description,
  ]);
  const returned = await provider.call({ from: TREASURY, to: GOVERNOR, data: proposeData });
  const nextId = BigInt(returned);
  log(`governor dry-run passed; proposal would be id ${nextId.toString()}`);

  if (!args.execute) {
    log("DRY RUN — nothing sent. Add --execute from the founder laptop (treasury key) after CSW approval.");
    return;
  }

  const { wallet, file } = keyByAddress(args.keyDir, TREASURY);
  assert(wallet.address.toLowerCase() !== COMPROMISED_DEPLOYER.toLowerCase(), "refusing compromised deployer key");
  log(`signing with treasury key matched by derived address from file ${file}`);
  const signer = wallet.connect(provider);
  const tx = await signer.sendTransaction({
    to: GOVERNOR, data: proposeData, gasPrice: 2n, gasLimit: 3_000_000,
  });
  log(`proposal tx sent ${tx.hash}`);
  const receipt = await tx.wait();
  assert(receipt !== null && receipt.status === 1, "proposal transaction reverted");
  const count = await governor.proposalCount();
  log(`proposal created: id ${count.toString()} block ${receipt.blockNumber} tx ${tx.hash}`);
}

main().catch((err) => {
  console.error(`[bonding-v2-migration] FAIL ${err.shortMessage || err.message || err}`);
  process.exitCode = 1;
});
