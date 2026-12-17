/**
 * Finish the EscrowV2 deployment recorded by scripts/deploy-escrowv2.cjs.
 *
 * The first run deployed the contract but stopped at `grantRole` because the
 * deployer does not hold DEFAULT_ADMIN_ROLE on UnifiedFeeVault (verified
 * on-chain: neither does the v1 escrow, so fee deposits have always used the
 * direct-transfer fallback). That is recorded, not fatal.
 *
 * This script is idempotent: manifest entry, arbitrator seed, and verification.
 * It also backfills the provenance block on an escrow recorded before CSW 7, and
 * refuses to write the manifest when the build cannot be named.
 *
 * Dry run (no key, no transaction, nothing written):
 *   DRY_RUN=1 npx hardhat run scripts/finish-escrowv2.cjs --network mainnet --no-compile
 *
 * The manifest's `EscrowV2` is the source of truth: with no ESCROW_ADDRESS the
 * script finishes that address, and an ESCROW_ADDRESS that disagrees with the
 * manifest is refused before anything is read or written.
 */
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { buildProvenance, formatProvenance } = require("./lib/provenance.cjs");

const EXPECTED_DEPLOYER = "0x021868f2E3D49C059EF52B539AAa933B437e0321";
const MANIFEST = path.join(__dirname, "..", "deployments", "mainnet.json");

/**
 * True when the script only prints. `DRY_RUN=1` is the switch that works —
 * hardhat's `run` task rejects unknown CLI flags (HH305).
 */
const DRY_RUN = process.env.DRY_RUN === "1" || process.argv.includes("--dry-run");

/**
 * Resolve the escrow address this run will finish.
 * Defaults to the manifest's `EscrowV2`; refuses an explicit ESCROW_ADDRESS
 * that disagrees with it so the manifest cannot be rewritten to another
 * contract by accident.
 * @param {{contracts?: Record<string, unknown>}} manifest Parsed manifest.
 * @returns {string} Escrow address to operate on.
 */
function resolveEscrowAddress(manifest) {
  const manifestEscrow = manifest.contracts?.EscrowV2;
  const envEscrow = process.env.ESCROW_ADDRESS;
  if (envEscrow !== undefined && !hre.ethers.isAddress(envEscrow)) {
    throw new Error(`ESCROW_ADDRESS is not an address: ${envEscrow}`);
  }
  if (manifestEscrow !== undefined && !hre.ethers.isAddress(manifestEscrow)) {
    throw new Error(`manifest EscrowV2 is not an address: ${String(manifestEscrow)}`);
  }
  if (
    envEscrow !== undefined &&
    manifestEscrow !== undefined &&
    envEscrow.toLowerCase() !== manifestEscrow.toLowerCase()
  ) {
    throw new Error(
      `ESCROW_ADDRESS ${envEscrow} disagrees with manifest EscrowV2 ${manifestEscrow}; refusing to overwrite the manifest`,
    );
  }
  const escrow = envEscrow || manifestEscrow;
  if (!escrow) {
    throw new Error("no EscrowV2 address in the manifest and ESCROW_ADDRESS is not set");
  }
  return escrow;
}

async function main() {
  const { ethers } = hre;
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  const ESCROW = resolveEscrowAddress(manifest);
  let deployer = null;
  if (DRY_RUN) {
    console.log("DRY RUN — no key is used, nothing is signed, the manifest is not written");
  } else {
    [deployer] = await ethers.getSigners();
    if (!deployer || deployer.address.toLowerCase() !== EXPECTED_DEPLOYER.toLowerCase()) {
      throw new Error(`wrong signer: ${deployer ? deployer.address : "(none configured)"}`);
    }
  }
  const network = await ethers.provider.getNetwork();
  if (network.chainId !== 88008n) throw new Error("wrong chain");

  const escrow = await ethers.getContractAt("EscrowV2", ESCROW);
  const c = manifest.contracts;

  console.log("EscrowV2:", ESCROW);
  console.log("admin:", await escrow.admin());
  console.log("fee bps:", (await escrow.MARKETPLACE_FEE_BPS()).toString());

  // 1. Provenance — required BEFORE any manifest write (CSW 7). The hash is of
  // the running code, so this also proves the address the manifest would name is
  // the build the artifact describes. A missing build-info refuses here.
  const artifact = await hre.artifacts.readArtifact("EscrowV2");
  const provenance = await buildProvenance({
    artifact,
    deployedCode: await ethers.provider.getCode(ESCROW),
    provider: ethers.provider,
  });
  console.log("provenance for", ESCROW, "\n" + formatProvenance(provenance));

  // 2. Manifest.
  let changed = false;
  if (c.EscrowV2 !== ESCROW) {
    manifest.contracts.EscrowV2 = ESCROW;
    manifest.contracts.EscrowV2DeployedAt = manifest.contracts.EscrowV2DeployedAt ||
      provenance.deployedAt;
    manifest.contracts.EscrowV2DeployTx = manifest.contracts.EscrowV2DeployTx ||
      "0x3a0feb1fe28831551b91b112af08f0f111df02f5e510423b8855556dd413aeb1";
    changed = true;
  }
  if (
    !c.EscrowV2Provenance ||
    c.EscrowV2Provenance.implementationBytecodeKeccak !== provenance.implementationBytecodeKeccak
  ) {
    manifest.contracts.EscrowV2Provenance = provenance;
    changed = true;
  }

  if (!changed) {
    console.log("manifest already contains EscrowV2 with this build");
  } else if (DRY_RUN) {
    console.log(`DRY RUN: would write ${MANIFEST}`);
  } else {
    fs.writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
    console.log("manifest updated");
  }

  if (DRY_RUN) {
    console.log("\nDRY RUN complete — arbitrator seed and role checks were not performed");
    return;
  }

  // 3. Arbitrator seed — without one, every revealDispute reverts.
  let count = await escrow.arbitratorCount();
  if (count === 0n) {
    const tx = await escrow.addArbitrator(deployer.address);
    await tx.wait();
    console.log("arbitrator seeded:", deployer.address, "tx:", tx.hash);
    count = await escrow.arbitratorCount();
  }
  console.log("arbitratorCount:", count.toString());
  for (let i = 0n; i < count; i += 1n) {
    console.log("  ", i.toString(), await escrow.arbitratorList(i));
  }

  // 4. DEPOSITOR_ROLE status (informational — the fallback keeps releases live).
  const vault = await ethers.getContractAt(
    ["function DEPOSITOR_ROLE() view returns (bytes32)", "function hasRole(bytes32,address) view returns (bool)"],
    c.UnifiedFeeVault,
  );
  const role = await vault.DEPOSITOR_ROLE();
  console.log(
    "escrow holds DEPOSITOR_ROLE:",
    await vault.hasRole(role, ESCROW),
    "(false => the 1% goes to the vault via the direct-transfer fallback, same as v1)",
  );

  console.log("\nDONE");
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
