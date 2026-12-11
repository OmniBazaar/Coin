/**
 * Deploy the hardened arbitration panel as a FRESH proxy (2026-10-20).
 *
 * Founder decision 1: the hardened OmniArbitration ships as a new ERC1967
 * proxy wired to the PRODUCTION escrow (MinimalEscrow), NOT as an upgrade of
 * the live proxy — that proxy's OpenZeppelin manifest record diverges and an
 * upgrade would need the timelock. The deployer is the sole admin of the new
 * proxy, so the qualification wiring is a deployer action.
 *
 * WHAT THIS SCRIPT DOES
 *   1. deploys the OmniArbitration implementation;
 *   2. deploys an ERC1967 proxy and initializes it with
 *      (participation, escrow, xom, feeVault);
 *   3. verifies: admin is the deployer, escrow/participation/xom/feeVault read
 *      back, implementation <= 24,576 bytes, dispute counter empty;
 *   4. records the new address (and keeps the previous one under
 *      `OmniArbitrationLegacy`) in deployments/mainnet.json.
 *
 * WHAT IT DOES NOT DO (run scripts/post-revision-wiring.cjs afterwards):
 *   setRegistration, setFounderArbitrator ×3, and pointing the production
 *   escrow at the new panel. Those change live arbitration routing, so they are
 *   a separate, explicit step.
 *
 * Usage:
 *   MAINNET_DEPLOYER_PRIVATE_KEY=$(cat ~/.avalanche-cli/key/deployer.pk) \
 *     npx hardhat run scripts/deploy-arbitration-panel.cjs --network mainnet
 *
 * Dry run (no key, no transaction, nothing written):
 *   DRY_RUN=1 npx hardhat run scripts/deploy-arbitration-panel.cjs --network mainnet --no-compile
 */
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { buildProvenance, formatProvenance } = require("./lib/provenance.cjs");

/** The only key permitted to sign a mainnet deploy (Pioneer-phase admin). */
const EXPECTED_DEPLOYER = "0x021868f2E3D49C059EF52B539AAa933B437e0321";

/** EIP-170 deployed-code ceiling. */
const EIP170_LIMIT = 24576;

const MANIFEST = path.join(__dirname, "..", "deployments", "mainnet.json");

/**
 * True when the script only prints: no key, no transaction, no manifest write.
 * `DRY_RUN=1` is the switch that works — hardhat's `run` task rejects unknown
 * CLI flags (HH305).
 */
const DRY_RUN = process.env.DRY_RUN === "1" || process.argv.includes("--dry-run");

/** Wait between eth_getCode attempts while a fresh deploy propagates. */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Provenance for a just-deployed contract, hashed over the RUNNING code.
 * Throws (never records) when the build cannot be named or the code is absent.
 * @param {string} name Contract name as Hardhat knows it.
 * @param {string} address Deployed address.
 * @returns {Promise<object>}
 */
async function provenanceFor(name, address) {
  const { ethers } = hre;
  const artifact = await hre.artifacts.readArtifact(name);
  let code = "0x";
  for (let attempt = 0; attempt < 20 && code === "0x"; attempt += 1) {
    code = await ethers.provider.getCode(address);
    if (code === "0x") await sleep(2000);
  }
  if (code === "0x") {
    throw new Error(
      `no code at ${address} after 40s — refusing to record ${name} without its build. ` +
        `The address is deployed; once the code is visible, record it (with provenance) by hand.`,
    );
  }
  try {
    return await buildProvenance({ artifact, deployedCode: code, provider: ethers.provider });
  } catch (err) {
    throw new Error(
      `${err.message}\n  NOT RECORDED: ${name} is deployed at ${address} — the manifest was ` +
        `left untouched; record it by hand once the build is available.`,
    );
  }
}

async function main() {
  const { ethers } = hre;

  console.log("=== OmniArbitration fresh panel deployment ===");
  let deployer = null;
  if (DRY_RUN) {
    console.log("DRY RUN — no signer is loaded, nothing is signed, nothing is written");
  } else {
    [deployer] = await ethers.getSigners();
    console.log("deployer:", deployer.address);
    if (deployer.address.toLowerCase() !== EXPECTED_DEPLOYER.toLowerCase()) {
      throw new Error(
        `Refusing to deploy: signer ${deployer.address} is not the canonical deployer ${EXPECTED_DEPLOYER}`,
      );
    }
  }
  const network = DRY_RUN
    ? { chainId: BigInt(hre.network.config.chainId ?? 88008) }
    : await ethers.provider.getNetwork();
  if (network.chainId !== 88008n) {
    throw new Error(`Wrong chain: ${network.chainId}, expected 88008`);
  }

  const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  const c = manifest.contracts;
  const participation = c.OmniParticipation;
  const productionEscrow = c.MinimalEscrow;
  const xom = c.OmniCoin;
  const feeVault = c.UnifiedFeeVault;
  const forwarder = c.OmniForwarder;
  for (const [name, addr] of Object.entries({
    participation,
    productionEscrow,
    xom,
    feeVault,
  })) {
    if (!addr || !ethers.isAddress(addr)) throw new Error(`manifest missing ${name}`);
    if (DRY_RUN) continue; // no provider read in a dry run (nothing is deployed)
    if ((await ethers.provider.getCode(addr)) === "0x") {
      throw new Error(`${name} has no code at ${addr}`);
    }
  }
  console.log("\n-- constructor / initializer inputs --");
  console.log("participation:", participation);
  console.log("escrow       :", productionEscrow, "(the escrow the Validator uses)");
  console.log("xom          :", xom);
  console.log("feeVault     :", feeVault);
  console.log("forwarder    :", forwarder || "(none)");

  // ── Dry run: print the provenance the deploy WOULD record, then stop ────
  // Same call the real deploy makes after the implementation lands, so a missing
  // build-info refuses HERE (non-zero exit) instead of on a gas-spending run.
  if (DRY_RUN) {
    const artifact = await hre.artifacts.readArtifact("OmniArbitration");
    const provenance = await buildProvenance({ artifact });
    console.log("\n-- provenance (would be recorded with OmniArbitrationImplementation) --");
    console.log(formatProvenance(provenance));
    console.log(
      "\n  The real run hashes eth_getCode of the implementation and records the same\n" +
        "  block under OmniArbitrationProvenance with the proxy address attached.",
    );
    console.log(`\nDRY RUN complete — nothing signed, nothing written. Target: ${MANIFEST}`);
    return;
  }

  // ── Implementation ─────────────────────────────────────────────────────
  const Arbitration = await ethers.getContractFactory("OmniArbitration");
  const impl = await Arbitration.deploy(forwarder || ethers.ZeroAddress);
  await impl.waitForDeployment();
  const implAddress = await impl.getAddress();
  console.log("\nimplementation:", implAddress, "tx:", impl.deploymentTransaction()?.hash);
  // Provenance BEFORE the record (CSW 7): an address is never written without
  // the build it came from, and a missing build-info leaves the manifest intact.
  const implProvenance = await provenanceFor("OmniArbitration", implAddress);
  console.log(`OmniArbitrationImplementation provenance:\n${formatProvenance(implProvenance)}`);
  manifest.contracts.OmniArbitrationImplementation = implAddress;
  manifest.contracts.OmniArbitrationImplementationDeployedAt = implProvenance.deployedAt;
  manifest.contracts.OmniArbitrationImplementationProvenance = implProvenance;
  fs.writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);

  const implCode = await ethers.provider.getCode(implAddress);
  if (implCode === "0x") throw new Error(`no code at implementation ${implAddress}`);
  const implSize = (implCode.length - 2) / 2;
  if (implSize > EIP170_LIMIT) {
    throw new Error(`implementation is ${implSize} bytes — over ${EIP170_LIMIT}`);
  }
  console.log("implementation bytes:", implSize, "of", EIP170_LIMIT);

  // ── Proxy ──────────────────────────────────────────────────────────────
  const initData = Arbitration.interface.encodeFunctionData("initialize", [
    participation,
    productionEscrow,
    xom,
    feeVault,
  ]);
  const Proxy = await ethers.getContractFactory(
    "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol:ERC1967Proxy",
  );
  const proxy = await Proxy.deploy(implAddress, initData);
  await proxy.waitForDeployment();
  const proxyAddress = await proxy.getAddress();
  console.log("\nproxy:", proxyAddress, "tx:", proxy.deploymentTransaction()?.hash);

  const panel = Arbitration.attach(proxyAddress);

  // ── Verify ─────────────────────────────────────────────────────────────
  const adminRole = await panel.DEFAULT_ADMIN_ROLE();
  const reads = {
    admin_holds_default_admin: await panel.hasRole(adminRole, deployer.address),
    escrow: await panel.escrow(),
    participation: await panel.participation(),
    xomToken: await panel.xomToken(),
    feeVault: await panel.feeVault(),
    nextDisputeId: (await panel.nextDisputeId()).toString(),
    minArbitratorStake: ethers.formatEther(await panel.minArbitratorStake()),
    arbitratorPoolSize: (await panel.arbitratorPoolSize()).toString(),
    // 0 means running; `pausedAt` is the timestamp the panel was paused.
    pausedAt: (await panel.pausedAt()).toString(),
  };
  console.log("\n-- deployed state --");
  for (const [k, v] of Object.entries(reads)) console.log(`${k}: ${v}`);

  if (!reads.admin_holds_default_admin) {
    throw new Error("deployer does not hold DEFAULT_ADMIN_ROLE on the new panel");
  }
  if (reads.escrow.toLowerCase() !== productionEscrow.toLowerCase()) {
    throw new Error("panel escrow is not the production escrow");
  }
  if (reads.participation.toLowerCase() !== participation.toLowerCase()) {
    throw new Error("panel participation mismatch");
  }
  if (reads.xomToken.toLowerCase() !== xom.toLowerCase()) {
    throw new Error("panel XOM address mismatch");
  }
  // initialize() seeds nextDisputeId = 1 so dispute id 0 is never valid.
  if (reads.nextDisputeId !== "1") {
    throw new Error(`fresh panel has nextDisputeId ${reads.nextDisputeId}`);
  }
  if (reads.pausedAt !== "0") throw new Error("fresh panel is paused");

  // ── Record ─────────────────────────────────────────────────────────────
  // The block describes the IMPLEMENTATION build behind the proxy, because that
  // is the code with the panel's logic; the proxy's own runtime is the standard
  // ERC1967 forwarder, so its hash is recorded alongside for completeness.
  // Field names avoid a bare `proxy`/`implementation` on purpose:
  // scripts/sync-contract-addresses.js treats `{ proxy: "0x…" }` as an address
  // entry, and a provenance block must never look like one.
  const proxyCode = await ethers.provider.getCode(proxyAddress);
  if (proxyCode === "0x") throw new Error(`no code at proxy ${proxyAddress}`);
  const panelProvenance = {
    ...implProvenance,
    deployedAt: new Date().toISOString(),
    implementationAddress: implAddress,
    proxyAddress,
    proxyBytecodeKeccak: ethers.keccak256(proxyCode).toLowerCase(),
  };
  console.log(`OmniArbitration (proxy) provenance:\n${formatProvenance(panelProvenance)}`);

  if (c.OmniArbitration && c.OmniArbitration.toLowerCase() !== proxyAddress.toLowerCase()) {
    manifest.contracts.OmniArbitrationLegacy = c.OmniArbitration;
  }
  manifest.contracts.OmniArbitration = proxyAddress;
  manifest.contracts.OmniArbitrationDeployedAt = panelProvenance.deployedAt;
  manifest.contracts.OmniArbitrationDeployTx = proxy.deploymentTransaction()?.hash ?? "";
  manifest.contracts.OmniArbitrationProvenance = panelProvenance;
  fs.writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log("\nmanifest updated:", MANIFEST);

  console.log("\n-- next (scripts/post-revision-wiring.cjs) --");
  console.log("  1. panel.setRegistration(OmniRegistration)");
  console.log("  2. panel.setFounderArbitrator(<founder>, true)  × 3");
  console.log("  3. MinimalEscrow.setArbitrationContract(newPanel)  [live routing change]");
  console.log("  4. verify canBeArbitrator(addr) == true for all three founders");
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
