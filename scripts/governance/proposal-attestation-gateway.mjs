#!/usr/bin/env node
/**
 * proposal-attestation-gateway.mjs — repoint both KYC attestation consumers at
 * the new successor-owned OmniAttestationGateway.
 *
 * Prerequisite: run Coin/scripts/deploy-attestation-gateway.cjs --execute on
 * the founder's machine first. That deploys the new gateway (owner = successor)
 * and configures its verifier, consumer allowlist and legacy-path latch.
 *
 * This proposal has two calls and is ROUTINE:
 *   OmniRegistration.setAttestationGateway(newGateway)
 *   OmniRegistrationKYCTiers.setAttestationGateway(newGateway)
 *
 * Both contracts are owned for admin purposes by the timelock (DEFAULT_ADMIN_ROLE
 * = OmniTimelockController), whose only proposer is OmniGovernance. The selector
 * 0x59a6ea6e is NOT critical on the timelock, so the delay is the 48-hour
 * ROUTINE delay — but the current 2-day voting delay + 7-day vote still apply
 * unless P-01 has already executed (it shortens future proposals to 1d + 4d).
 *
 * USAGE (from the folder holding your .pk files):
 *   node proposal-attestation-gateway.mjs --gateway 0xNEW --key-dir C:\Users\rickc\ob-keys
 *       -> reads chain, verifies the new gateway, prints targets/calldata/ETA; sends nothing
 *   node proposal-attestation-gateway.mjs --gateway 0xNEW --key-dir C:\Users\rickc\ob-keys --execute
 *       -> submits the ROUTINE proposal and prints its id
 *
 * The key is selected BY DERIVED ADDRESS, never by file name. It is never printed.
 */
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const RPC_URL = process.env.OMNICOIN_RPC_URL ?? "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const GOVERNOR = "0xa812904860c615FeCE377F17F87670EcA0E0899c";
const TIMELOCK = "0x4f78386cA05E333639151fe0508b21D893CaD222";
const PROPOSAL_SENDER = "0x5169ce023c76f516710395bdad053d935c054aa2";
const SUCCESSOR = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";
const OMNI_REGISTRATION = "0x2B05cbA7740EE483f6151Fa40CF5D48C45A1AD88";
const OMNI_KYCTIERS = "0x78851a03D8A8D72661C119E32Fad32874c5F1c0B";
const VERIFIER = "0x543af7B01261a561e74744f7cb0851f3FFDDb90d";
const OLD_GATEWAY = "0x633Ae1a137A658818513f16a5C041ac20a1862Ee";
const PROPOSAL_TYPE_ROUTINE = 0;

const GOVERNOR_ABI = [
  "function propose(uint8 proposalType, address[] targets, uint256[] values, bytes[] calldatas, string description) returns (uint256)",
  "function proposalThreshold() view returns (uint256)",
  "function getVotingPowerAt(address account, uint256 blockNumber) view returns (uint256)",
  "function proposalCount() view returns (uint256)",
  "function votingDelay() view returns (uint256)",
  "function votingPeriod() view returns (uint256)",
];
const TIMELOCK_ABI = [
  "function ROUTINE_DELAY() view returns (uint256)",
  "function isCriticalSelector(bytes4 selector) view returns (bool)",
  "function getRequiredDelay(bytes data) view returns (uint256)",
];
const CONSUMER_ABI = ["function setAttestationGateway(address newGateway)", "function attestationGateway() view returns (address)"];
const GATEWAY_ABI = [
  "function owner() view returns (address)",
  "function guardian() view returns (address)",
  "function trustedVerificationKey() view returns (address)",
  "function committeeVerifier() view returns (address)",
  "function minAttestersForCommittee() view returns (uint256)",
  "function legacyDisabled() view returns (bool)",
  "function paused() view returns (bool)",
  "function authorizedConsumers(address) view returns (bool)",
];

function fail(msg) {
  console.error("\n🛑 STOP: " + msg);
  process.exit(1);
}
function assert(cond, msg) {
  if (!cond) fail(msg);
}

function parseArgs() {
  const argv = process.argv.slice(2);
  let keyDir = "C:\\Users\\rickc\\ob-keys";
  let gateway = null;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--execute" || a === "--help" || a === "-h") continue;
    if (a === "--key-dir") {
      keyDir = argv[i + 1] ?? keyDir;
      i += 1;
    } else if (a.startsWith("--key-dir=")) {
      keyDir = a.slice("--key-dir=".length);
    } else if (a === "--gateway") {
      gateway = argv[i + 1] ?? null;
      i += 1;
    } else if (a.startsWith("--gateway=")) {
      gateway = a.slice("--gateway=".length);
    } else {
      throw new Error(`unknown argument: ${a} (use --gateway <addr> --key-dir <path> [--execute])`);
    }
  }
  return { keyDir, gateway, execute: argv.includes("--execute") };
}

function resolveKeyByAddress(keyDir, wanted) {
  let names;
  try {
    names = fs.readdirSync(keyDir);
  } catch (e) {
    fail(`cannot read key directory ${keyDir}: ${e.message}`);
  }
  const seen = [];
  for (const name of names) {
    const full = path.join(keyDir, name);
    let st;
    try {
      st = fs.statSync(full);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > 65536) continue;
    let text;
    try {
      text = fs.readFileSync(full, "utf8");
    } catch {
      continue;
    }
    const m = text.match(/(?:0x)?[0-9a-fA-F]{64}/);
    if (!m) continue;
    const hex = m[0].startsWith("0x") ? m[0] : "0x" + m[0];
    let wallet;
    try {
      wallet = new ethers.Wallet(hex);
    } catch {
      continue;
    }
    seen.push(wallet.address);
    if (wallet.address.toLowerCase() === wanted.toLowerCase()) {
      return { wallet, file: name, seen };
    }
  }
  fail(
    `no key in ${keyDir} derives to ${wanted}. Addresses present: ${seen.join(", ") || "(none)"} — ` +
      `send this list back rather than renaming anything.`,
  );
}

function human(seconds) {
  const s = Number(seconds);
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3_600);
  const m = Math.floor((s % 3_600) / 60);
  return [d ? `${d}d` : "", h ? `${h}h` : "", m ? `${m}m` : ""].filter(Boolean).join(" ") || "0m";
}

async function main() {
  const { keyDir, gateway, execute } = parseArgs();
  assert(gateway, "pass --gateway <newGatewayAddress>");
  const newGateway = ethers.getAddress(gateway);
  const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true });
  const net = await provider.getNetwork();
  assert(net.chainId === BigInt(CHAIN_ID), `RPC is chain ${net.chainId}, expected ${CHAIN_ID}`);

  const code = await provider.getCode(newGateway);
  assert(code !== "0x", `no contract code at ${newGateway} — deploy the new gateway first`);

  const gw = new ethers.Contract(newGateway, GATEWAY_ABI, provider);
  const [owner, guardian, trustedKey, verifier, minAtt, legacyDisabled, paused, authReg, authKy] =
    await Promise.all([
      gw.owner(),
      gw.guardian(),
      gw.trustedVerificationKey(),
      gw.committeeVerifier(),
      gw.minAttestersForCommittee(),
      gw.legacyDisabled(),
      gw.paused(),
      gw.authorizedConsumers(OMNI_REGISTRATION),
      gw.authorizedConsumers(OMNI_KYCTIERS),
    ]);
  assert(owner.toLowerCase() === SUCCESSOR.toLowerCase(), `new gateway owner is ${owner}, expected successor ${SUCCESSOR}`);
  assert(guardian.toLowerCase() === SUCCESSOR.toLowerCase(), `new gateway guardian is ${guardian}, expected successor`);
  assert(trustedKey === ethers.ZeroAddress, `new gateway trustedVerificationKey is ${trustedKey}, expected zero`);
  assert(verifier.toLowerCase() === VERIFIER.toLowerCase(), `new gateway verifier is ${verifier}, expected ${VERIFIER}`);
  assert(minAtt === 4n, `minAttestersForCommittee is ${minAtt}, expected 4`);
  assert(legacyDisabled === true, "new gateway legacyDisabled is not true");
  assert(paused === false, "new gateway is paused");
  assert(authReg === true, "new gateway does not authorize OmniRegistration");
  assert(authKy === true, "new gateway does not authorize OmniRegistrationKYCTiers");

  const reg = new ethers.Contract(OMNI_REGISTRATION, CONSUMER_ABI, provider);
  const ky = new ethers.Contract(OMNI_KYCTIERS, CONSUMER_ABI, provider);
  const [curReg, curKy] = await Promise.all([reg.attestationGateway(), ky.attestationGateway()]);
  console.log("current OmniRegistration gateway:", curReg);
  console.log("current KYCTiers gateway       :", curKy);
  assert(
    curReg.toLowerCase() === OLD_GATEWAY.toLowerCase() && curKy.toLowerCase() === OLD_GATEWAY.toLowerCase(),
    "consumers no longer both point at the old gateway — re-check state before proposing",
  );

  const governor = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, provider);
  const timelock = new ethers.Contract(TIMELOCK, TIMELOCK_ABI, provider);
  const iface = new ethers.Interface(CONSUMER_ABI);
  const calldatas = [
    iface.encodeFunctionData("setAttestationGateway", [newGateway]),
    iface.encodeFunctionData("setAttestationGateway", [newGateway]),
  ];
  const selector = calldatas[0].slice(0, 10);
  const isCritical = await timelock.isCriticalSelector(selector);
  const requiredDelay = await timelock.getRequiredDelay(calldatas[0]);
  const routineDelay = await timelock.ROUTINE_DELAY();
  const [votingDelay, votingPeriod, threshold, blockNumber] = await Promise.all([
    governor.votingDelay(),
    governor.votingPeriod(),
    governor.proposalThreshold(),
    provider.getBlockNumber(),
  ]);
  const power = await governor.getVotingPowerAt(PROPOSAL_SENDER, blockNumber - 1);
  const block = await provider.getBlock("latest");
  const now = BigInt(block.timestamp);

  const description =
    `Replace the compromised-deployer-owned KYC attestation gateway with a successor-owned gateway. ` +
    `Point OmniRegistration (${OMNI_REGISTRATION}) and OmniRegistrationKYCTiers (${OMNI_KYCTIERS}) ` +
    `at ${newGateway}, whose owner and guardian are the cold successor ${SUCCESSOR}, committeeVerifier ` +
    `is ${VERIFIER} (4-of-5, legacy path permanently disabled), and both consumers are authorized. ` +
    `Two routine setAttestationGateway calls; no value moves.`;

  console.log("chain                    : 88008 (OmniCoin L1)");
  console.log("new gateway verified     :", JSON.stringify({ address: newGateway, owner, guardian, verifier, minAtt: String(minAtt), legacyDisabled, paused, authReg, authKy }));
  console.log("proposal sender          :", PROPOSAL_SENDER);
  console.log("voting power (prior blk) :", power.toString());
  console.log("proposal threshold       :", threshold.toString());
  console.log("selector critical?       :", selector, isCritical);
  console.log("required delay           :", requiredDelay.toString(), `(${human(requiredDelay)})`);
  console.log("call 1: OmniRegistration.setAttestationGateway(new)");
  console.log("  to      :", OMNI_REGISTRATION);
  console.log("  calldata:", calldatas[0]);
  console.log("call 2: OmniRegistrationKYCTiers.setAttestationGateway(new)");
  console.log("  to      :", OMNI_KYCTIERS);
  console.log("  calldata:", calldatas[1]);
  console.log("description:", description);

  if (isCritical) {
    fail("setAttestationGateway is classified CRITICAL on the timelock; this ROUTINE proposal would revert. Stop and re-plan.");
  }
  if (power < threshold) fail("proposal sender is below proposalThreshold — do not execute.");

  const voteStart = now + votingDelay;
  const voteEnd = voteStart + votingPeriod;
  const executable = voteEnd + routineDelay;
  const fmt = (t) => new Date(Number(t) * 1000).toISOString().replace(".000Z", "Z");
  console.log("");
  console.log("schedule if submitted now:");
  console.log("  voting opens :", fmt(voteStart), `(+${human(votingDelay)})`);
  console.log("  voting closes:", fmt(voteEnd), `(+${human(votingPeriod)})`);
  console.log("  executable   :", fmt(executable), `(+${human(routineDelay)} routine timelock)`);
  console.log("  note: P-01 (proposal 25) changes the clocks only for proposals created after it executes.");

  if (!execute) {
    console.log("\nDRY RUN — nothing sent. Re-run with --execute to submit the proposal.");
    return;
  }

  const { wallet, file } = resolveKeyByAddress(keyDir, PROPOSAL_SENDER);
  const connected = governor.connect(wallet.connect(provider));
  const before = await governor.proposalCount();
  const tx = await connected.propose(
    PROPOSAL_TYPE_ROUTINE,
    [OMNI_REGISTRATION, OMNI_KYCTIERS],
    [0n, 0n],
    calldatas,
    description,
    { maxFeePerGas: 100n, maxPriorityFeePerGas: 1n, gasLimit: 1_500_000n },
  );
  console.log(`\nsent ${tx.hash} (key file: ${file}) — waiting for the receipt…`);
  const receipt = await tx.wait();
  assert(receipt.status === 1, `propose tx failed (status ${receipt.status})`);
  const after = await governor.proposalCount();
  console.log(`status ${receipt.status} in block ${receipt.blockNumber}`);
  console.log(`proposal id: ${after.toString()} (was ${before.toString()})`);
  console.log("Next: vote FOR once voting opens (vote-proposal.mjs --id <id> --execute), then queue and execute after the timelock.");
}

main().catch((error) => {
  console.error("\n" + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
