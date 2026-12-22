#!/usr/bin/env node
/**
 * Deprovision the five retired 2026-11-15 validator keys through the
 * permissionless ValidatorProvisioner path — no governance proposals needed.
 *
 * WHAT THIS DOES: calls ValidatorProvisioner.deprovisionValidator(oldKey)
 * for each of the five retired keys. All five are still recorded as
 * provisioned (provisionedCount = 5) but fail qualification (stake inactive,
 * amount 0), so ANYONE may call deprovisionValidator. Each call revokes:
 *   - OmniRegistration VALIDATOR_ROLE + KYC_ATTESTOR_ROLE
 *   - OmniParticipation VERIFIER_ROLE
 *   - OmniValidatorRewards BLOCKCHAIN_ROLE
 *   - OmniCore AVALANCHE_VALIDATOR_ROLE and validators[oldKey] = false
 *     (closes OmniPriceOracle submitPrice capture)
 *
 * RUN IT (Windows PowerShell from C:\Users\rickc\ob-keys):
 *   node deprovision-retired-validators.mjs --key-dir .
 *       read-only: prints state and simulates all five calls
 *   node deprovision-retired-validators.mjs --key-dir . --execute
 *       sends the five transactions (one per key) and verifies roles revoked
 *
 * The signer is selected by DERIVED ADDRESS (successor wallet); it carries no
 * special authority because deprovisionValidator is permissionless. No key
 * material is printed. Refuses the compromised deployer key.
 */
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const RPC_URL = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const PROVISIONER = "0xef66d84281c642AaD8341617759a69224011484e";
const SIGNER_ADDRESS = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";
const COMPROMISED = "0x021868f2E3D49C059EF52B539AAa933B437e0321";
const OLD_VALIDATORS = [
  "0xA1E8114f119568F544b17E971B8E385D51e6Ec94",
  "0x70578755D55734155720295D89E5d5B8a0cB1e53",
  "0xde1292e1d0dA189B97E5dcBfa030A5E402748C3A",
  "0xE7CDD15C675594C0B21f9E50C73E6D33288A90d1",
  "0x1eba49E6dD1D52663339aB071BF770F97fFd8a3C",
];

const VP_ABI = [
  "function owner() view returns (address)",
  "function provisionedCount() view returns (uint256)",
  "function provisionedValidators(address) view returns (bool)",
  "function isQualified(address) view returns (bool)",
  "function omniRegistration() view returns (address)",
  "function omniParticipation() view returns (address)",
  "function omniCore() view returns (address)",
  "function omniValidatorRewards() view returns (address)",
  "function deprovisionValidator(address validator)",
];
const REG_ABI = [
  "function VALIDATOR_ROLE() view returns (bytes32)",
  "function KYC_ATTESTOR_ROLE() view returns (bytes32)",
  "function hasRole(bytes32,address) view returns (bool)",
];
const PART_ABI = [
  "function VERIFIER_ROLE() view returns (bytes32)",
  "function hasRole(bytes32,address) view returns (bool)",
];
const REW_ABI = [
  "function BLOCKCHAIN_ROLE() view returns (bytes32)",
  "function hasRole(bytes32,address) view returns (bool)",
];
const CORE_ABI = [
  "function AVALANCHE_VALIDATOR_ROLE() view returns (bytes32)",
  "function hasRole(bytes32,address) view returns (bool)",
  "function isValidator(address) view returns (bool)",
];

function parseArgs() {
  const argv = process.argv.slice(2);
  let keyDir = ".";
  let keyFile;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--execute") continue;
    if (a === "--key-dir") keyDir = argv[++i] ?? keyDir;
    else if (a.startsWith("--key-dir=")) keyDir = a.slice(10);
    else if (a === "--key-file") keyFile = argv[++i];
    else if (a.startsWith("--key-file=")) keyFile = a.slice(11);
    else throw new Error(`unknown argument: ${a}`);
  }
  return { keyDir, keyFile, execute: argv.includes("--execute") };
}

function resolveKeyByAddress({ keyDir, keyFile }, wanted) {
  if (wanted.toLowerCase() === COMPROMISED.toLowerCase()) {
    throw new Error("refusing: target address is the compromised deployer");
  }
  const files = keyFile
    ? [keyFile]
    : fs
        .readdirSync(keyDir)
        .filter((n) => n.toLowerCase().endsWith(".pk"))
        .map((n) => path.join(keyDir, n));
  const found = [];
  for (const f of files) {
    const raw = fs
      .readFileSync(f, "utf8")
      .trim()
      .replace(/^["']|["']$/g, "");
    const hex = raw.startsWith("0x") ? raw : `0x${raw}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) continue;
    const wallet = new ethers.Wallet(hex);
    found.push(wallet.address.toLowerCase());
    if (wallet.address.toLowerCase() === wanted.toLowerCase()) {
      return { wallet, file: path.basename(f) };
    }
  }
  throw new Error(
    `no key derives ${wanted}. Addresses present: ${found.join(", ") || "(none)"} — send this list back rather than renaming anything.`,
  );
}

async function roleState(provider, targets) {
  const vp = new ethers.Contract(PROVISIONER, VP_ABI, provider);
  const [regAddr, partAddr, coreAddr, rewAddr] = await Promise.all([
    vp.omniRegistration(),
    vp.omniParticipation(),
    vp.omniCore(),
    vp.omniValidatorRewards(),
  ]);
  const reg = new ethers.Contract(regAddr, REG_ABI, provider);
  const part = new ethers.Contract(partAddr, PART_ABI, provider);
  const core = new ethers.Contract(coreAddr, CORE_ABI, provider);
  const rew = new ethers.Contract(rewAddr, REW_ABI, provider);
  const [vr, kr, er, ar] = await Promise.all([
    reg.VALIDATOR_ROLE(),
    reg.KYC_ATTESTOR_ROLE(),
    part.VERIFIER_ROLE(),
    core.AVALANCHE_VALIDATOR_ROLE(),
  ]);
  let br;
  try {
    br = await rew.BLOCKCHAIN_ROLE();
  } catch {
    br = null;
  }
  const out = [];
  for (const a of targets) {
    const [registered, kyc, verifier, blockchain, avalanche, isVal] =
      await Promise.all([
        reg.hasRole(vr, a),
        reg.hasRole(kr, a),
        part.hasRole(er, a),
        br ? rew.hasRole(br, a).catch(() => null) : Promise.resolve(null),
        core.hasRole(ar, a),
        core.isValidator(a),
      ]);
    out.push({ a, registered, kyc, verifier, blockchain, avalanche, isVal });
  }
  return out;
}

async function main() {
  const args = parseArgs();
  const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, {
    staticNetwork: true,
  });
  const net = await provider.getNetwork();
  if (Number(net.chainId) !== CHAIN_ID) {
    throw new Error(`RPC chain ${net.chainId} != ${CHAIN_ID}`);
  }
  const vp = new ethers.Contract(PROVISIONER, VP_ABI, provider);
  const owner = await vp.owner();
  const count = await vp.provisionedCount();
  console.log("chain                  :", CHAIN_ID, "(OmniCoin L1)");
  console.log("ValidatorProvisioner   :", PROVISIONER);
  console.log("owner (timelock)       :", owner);
  console.log("signer (permissionless):", SIGNER_ADDRESS);
  console.log("provisionedCount       :", count.toString());

  const before = await roleState(provider, OLD_VALIDATORS);
  let allGood = true;
  for (const a of OLD_VALIDATORS) {
    const provisioned = await vp.provisionedValidators(a);
    const qualified = await vp.isQualified(a);
    const row = before.find((r) => r.a.toLowerCase() === a.toLowerCase());
    let sim = "OK";
    try {
      await provider.call({
        from: SIGNER_ADDRESS,
        to: PROVISIONER,
        data: vp.interface.encodeFunctionData("deprovisionValidator", [a]),
      });
    } catch (error) {
      sim = "REVERT " + (error instanceof Error ? error.message.slice(0, 120) : String(error));
      allGood = false;
    }
    if (!provisioned || qualified || sim !== "OK") allGood = false;
    console.log(
      `  ${a} provisioned=${provisioned} qualified=${qualified} sim=${sim} ` +
        `reg=${row.registered}/${row.kyc} verifier=${row.verifier} blockchain=${row.blockchain} ` +
        `coreRole=${row.avalanche} isValidator=${row.isVal}`,
    );
  }
  if (!allGood) {
    throw new Error(
      "refusing: at least one retired key is not provisioned, is still qualified, or deprovision simulation failed",
    );
  }
  if (!args.execute) {
    console.log(
      "\nDRY RUN — all five deprovision simulations OK; nothing sent. Re-run with --execute to send.",
    );
    return;
  }
  const { wallet, file } = resolveKeyByAddress(args, SIGNER_ADDRESS);
  const connected = vp.connect(wallet.connect(provider));
  for (const a of OLD_VALIDATORS) {
    const tx = await connected.deprovisionValidator(a, {
      maxFeePerGas: 100n,
      maxPriorityFeePerGas: 1n,
      gasLimit: 2_000_000n,
    });
    console.log(`\nsent ${tx.hash} for ${a} (key file: ${file}) — waiting…`);
    const receipt = await tx.wait();
    console.log(`status ${receipt.status} block ${receipt.blockNumber}`);
    if (receipt.status !== 1) throw new Error(`transaction failed for ${a}: ${tx.hash}`);
  }
  const after = await roleState(provider, OLD_VALIDATORS);
  const remainingProvisioned = await vp.provisionedCount();
  let clean = Number(remainingProvisioned) === 0;
  for (const r of after) {
    console.log(
      `after ${r.a} reg=${r.registered}/${r.kyc} verifier=${r.verifier} blockchain=${r.blockchain} ` +
        `coreRole=${r.avalanche} isValidator=${r.isVal}`,
    );
    if (r.registered || r.kyc || r.verifier || r.avalanche || r.isVal || r.blockchain === true) {
      clean = false;
    }
  }
  console.log(`\nprovisionedCount after : ${remainingProvisioned.toString()}`);
  if (!clean) {
    throw new Error("verification failed: one or more retired roles remain");
  }
  console.log("DONE — all five retired keys are deprovisioned and all checked roles are revoked.");
}

main().catch((error) => {
  console.error(
    "\n" + (error instanceof Error ? error.message : String(error)),
  );
  process.exitCode = 1;
});
