#!/usr/bin/env node
/**
 * Fix EscrowV2's retired fee beneficiaries.
 *
 * WHAT IS WRONG: EscrowV2 (0x7144B011…) still routes 20% of each marketplace
 * transaction fee to STAKING_POOL = 0x5cDeEd30… (the retired 2026-10-20 staking
 * reserve key, copied 2026-11-15) and 10% to PROTOCOL_TREASURY = 0x78417313…
 * (the retired 2026-10-20 treasury key, copied 2026-11-15 and swept). On
 * 2026-12-21 the contract held 0.625 XOM claimable to the retired treasury and
 * 1.25 XOM claimable to the retired staking reserve, and every future escrow
 * fee keeps crediting them. `withdrawClaimable` pays the caller, so whoever
 * holds those compromised keys can take the balance.
 *
 * WHO CAN FIX IT: EscrowV2.admin() is the cold successor
 * 0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e (laptop key). It takes two
 * transactions 48 hours apart:
 *   1. proposeBeneficiaries(ODDAO, StakingRewardPool, OmniTreasuryV2)
 *   2. acceptBeneficiaries() after BENEFICIARY_DELAY (48h)
 *
 * RUN IT (default is a read-only status/simulation):
 *   node fix-escrowv2-beneficiaries.mjs status
 *   node fix-escrowv2-beneficiaries.mjs propose --key-dir . --execute
 *   node fix-escrowv2-beneficiaries.mjs accept  --key-dir . --execute
 *
 * The key is selected by DERIVED ADDRESS (never by filename); no key material
 * is printed. Refuses the compromised deployer key. No tx is sent without
 * --execute.
 */
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const RPC_URL = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const ESCROW_V2 = "0x7144B011ce241eecA38CD0c4948777B761985864";
const ADMIN = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";
const ODDAO = "0x664B6347a69A22b35348D42E4640CA92e1609378";
const NEW_STAKING_POOL = "0xb53aDA994b2929228DfB9bc95A2151DE135E8A77"; // StakingRewardPool
const NEW_TREASURY = "0x17624a2DCCc71E4c35DA97d633025fE2badD3477"; // OmniTreasuryV2
const COMPROMISED = "0x021868f2E3D49C059EF52B539AAa933B437e0321";
const XOM = "0x1eE61487F08F715055358A1F020A86c9E571ED78";
const RETIRED_SINKS = new Set([
  "0x78417313f74ea2b208913730db3e879425ed3e92", // old treasury
  "0x5cdeed30431b7ef3b92260c666c49eab85e21b27", // old staking reserve
]);

const ESCROW_ABI = [
  "function admin() view returns (address)",
  "function ODDAO() view returns (address)",
  "function STAKING_POOL() view returns (address)",
  "function PROTOCOL_TREASURY() view returns (address)",
  "function pendingOddao() view returns (address)",
  "function pendingStakingPool() view returns (address)",
  "function pendingTreasury() view returns (address)",
  "function beneficiaryProposedAt() view returns (uint256)",
  "function BENEFICIARY_DELAY() view returns (uint256)",
  "function claimable(address token, address user) view returns (uint256)",
  "function proposeBeneficiaries(address oddao, address stakingPool, address treasury)",
  "function acceptBeneficiaries()",
  "function cancelBeneficiaries()",
];

function parseArgs() {
  const argv = process.argv.slice(2);
  const mode = argv.find((a) => !a.startsWith("--")) || "status";
  let keyDir = ".";
  let keyFile;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--key-dir") keyDir = argv[++i] ?? keyDir;
    else if (argv[i].startsWith("--key-dir=")) keyDir = argv[i].slice(10);
    else if (argv[i] === "--key-file") keyFile = argv[++i];
    else if (argv[i].startsWith("--key-file=")) keyFile = argv[i].slice(11);
  }
  return { mode, keyDir, keyFile, execute: argv.includes("--execute") };
}

function resolveKeyByAddress({ keyDir, keyFile }, wanted) {
  if (wanted.toLowerCase() === COMPROMISED.toLowerCase()) {
    throw new Error("refusing: target address is the compromised deployer");
  }
  let files = [];
  if (keyFile) files = [keyFile];
  else {
    files = fs
      .readdirSync(keyDir)
      .filter((n) => n.toLowerCase().endsWith(".pk"))
      .map((n) => path.join(keyDir, n));
  }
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

async function main() {
  const args = parseArgs();
  if (!["status", "propose", "accept", "cancel"].includes(args.mode)) {
    throw new Error(`unknown mode ${args.mode}; use status|propose|accept|cancel`);
  }
  const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true });
  const net = await provider.getNetwork();
  if (Number(net.chainId) !== CHAIN_ID) throw new Error(`RPC chain ${net.chainId} != ${CHAIN_ID}`);
  const escrow = new ethers.Contract(ESCROW_V2, ESCROW_ABI, provider);
  const iface = new ethers.Interface(ESCROW_ABI);

  const [admin, oddao, staking, treasury, pOddao, pStaking, pTreasury, proposedAt, delay] =
    await Promise.all([
      escrow.admin(),
      escrow.ODDAO(),
      escrow.STAKING_POOL(),
      escrow.PROTOCOL_TREASURY(),
      escrow.pendingOddao(),
      escrow.pendingStakingPool(),
      escrow.pendingTreasury(),
      escrow.beneficiaryProposedAt(),
      escrow.BENEFICIARY_DELAY(),
    ]);
  const oldTreasuryClaimable = await escrow.claimable(XOM, treasury);
  const oldStakingClaimable = await escrow.claimable(XOM, staking);

  console.log("chain                  :", CHAIN_ID);
  console.log("EscrowV2               :", ESCROW_V2);
  console.log("admin (successor)      :", admin);
  console.log("ODDAO                  :", oddao);
  console.log("STAKING_POOL           :", staking, RETIRED_SINKS.has(staking.toLowerCase()) ? "<-- RETIRED" : "");
  console.log("PROTOCOL_TREASURY      :", treasury, RETIRED_SINKS.has(treasury.toLowerCase()) ? "<-- RETIRED" : "");
  console.log("claimable(XOM, treasury):", ethers.formatEther(oldTreasuryClaimable), "XOM");
  console.log("claimable(XOM, staking):", ethers.formatEther(oldStakingClaimable), "XOM");
  console.log("pending                :", pOddao, pStaking, pTreasury);
  console.log("beneficiaryProposedAt  :", Number(proposedAt) === 0 ? "none" : new Date(Number(proposedAt) * 1000).toISOString());
  console.log("BENEFICIARY_DELAY      :", Number(delay) / 3600, "hours");
  if (Number(proposedAt) !== 0) {
    const readyAt = Number(proposedAt) + Number(delay);
    console.log("accept ready at        :", new Date(readyAt * 1000).toISOString(), readyAt <= Math.floor(Date.now() / 1000) ? "(READY)" : "(NOT YET)");
  }
  if (admin.toLowerCase() !== ADMIN.toLowerCase()) {
    throw new Error(`EscrowV2 admin is ${admin}, expected successor ${ADMIN}; do not continue.`);
  }

  const desired = { oddao: ODDAO, stakingPool: NEW_STAKING_POOL, treasury: NEW_TREASURY };
  console.log("\nplanned beneficiaries   :", desired.oddao, desired.stakingPool, desired.treasury);

  const fixed =
    oddao.toLowerCase() === desired.oddao.toLowerCase() &&
    staking.toLowerCase() === desired.stakingPool.toLowerCase() &&
    treasury.toLowerCase() === desired.treasury.toLowerCase();
  if (args.mode === "status" && fixed && Number(proposedAt) === 0) {
    console.log("\nAlready fixed — beneficiaries are current; nothing to propose.");
    return;
  }

  if (args.mode === "propose" || args.mode === "status") {
    const calldata = iface.encodeFunctionData("proposeBeneficiaries", [
      desired.oddao,
      desired.stakingPool,
      desired.treasury,
    ]);
    console.log("\nproposeBeneficiaries calldata:", calldata);
    if (Number(proposedAt) === 0 && !fixed) {
      await provider.call({ from: ADMIN, to: ESCROW_V2, data: calldata });
      console.log("simulation from admin  : OK");
    }
    if (args.mode === "status") {
      if (!args.execute) {
        console.log("\nDRY RUN — nothing sent. Run `propose --key-dir <dir> --execute` from the successor-key laptop.");
        return;
      }
    }
    if (args.mode === "propose") {
      if (fixed) {
        console.log("Beneficiaries are already current — nothing to propose.");
        return;
      }
      if (Number(proposedAt) !== 0) {
        console.log("A proposal is already pending; use status/accept instead.");
        return;
      }
      if (!args.execute) {
        console.log("\nDRY RUN — nothing sent. Re-run with --execute to send proposeBeneficiaries.");
        return;
      }
      const { wallet, file } = resolveKeyByAddress(args, ADMIN);
      const connected = escrow.connect(wallet.connect(provider));
      const tx = await connected.proposeBeneficiaries(
        desired.oddao,
        desired.stakingPool,
        desired.treasury,
        { maxFeePerGas: 100n, maxPriorityFeePerGas: 1n },
      );
      console.log(`sent ${tx.hash} (key file: ${file}) — waiting…`);
      const receipt = await tx.wait();
      console.log(`status ${receipt.status} block ${receipt.blockNumber}`);
      console.log("Next: run `node fix-escrowv2-beneficiaries.mjs accept --key-dir . --execute` after the 48h delay.");
      return;
    }
  }

  if (args.mode === "accept") {
    if (Number(proposedAt) === 0) {
      console.log("\nNo pending beneficiary proposal — run propose first.");
      return;
    }
    const readyAt = Number(proposedAt) + Number(delay);
    if (readyAt > Math.floor(Date.now() / 1000)) {
      console.log(`\nNot ready yet — delayed until ${new Date(readyAt * 1000).toISOString()}.`);
      return;
    }
    const calldata = iface.encodeFunctionData("acceptBeneficiaries", []);
    await provider.call({ from: ADMIN, to: ESCROW_V2, data: calldata });
    console.log("acceptBeneficiaries simulation from admin: OK");
    if (!args.execute) {
      console.log("\nDRY RUN — nothing sent. Re-run with --execute.");
      return;
    }
    const { wallet, file } = resolveKeyByAddress(args, ADMIN);
    const connected = escrow.connect(wallet.connect(provider));
    const tx = await connected.acceptBeneficiaries({
      maxFeePerGas: 100n,
      maxPriorityFeePerGas: 1n,
    });
    console.log(`sent ${tx.hash} (key file: ${file}) — waiting…`);
    const receipt = await tx.wait();
    console.log(`status ${receipt.status} block ${receipt.blockNumber}`);
    const [s2, t2] = await Promise.all([escrow.STAKING_POOL(), escrow.PROTOCOL_TREASURY()]);
    console.log("STAKING_POOL now      :", s2);
    console.log("PROTOCOL_TREASURY now :", t2);
  }
}

main().catch((error) => {
  console.error("\n" + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
