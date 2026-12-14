"use strict";
/**
 * Upgrade the live PerpetualSettlement UUPS proxy in place.
 *
 * WHAT THIS DOES
 *   Deploys a new PerpetualAccounting library and a new PerpetualSettlement
 *   implementation linked to it, then calls
 *       upgradeToAndCall(newImplementation, "0x")
 *   on the existing proxy as DEFAULT_ADMIN_ROLE (the cold successor key).
 *   The proxy address, all roles, the insurance fund, the market, oracle
 *   marks, and every account/position stay exactly where they are; only the
 *   implementation slot changes.
 *
 * SAFETY (fail closed)
 *   - dry run by default: reads only, sends nothing;
 *   - `--broadcast` must be explicit and is only accepted on chain 88008;
 *   - the proxy's current implementation must equal the manifest's recorded
 *     implementation (so this cannot silently upgrade the wrong contract);
 *   - the new implementation is deployed with the canonical OmniForwarder
 *     constructor argument and checked for size, link reference, and
 *     proxiableUUID before the upgrade call;
 *   - the reviewed storage-layout hash and the frozen artifact bundle are
 *     cross-checked;
 *   - after the upgrade the proxy is read back: implementation slot, raw
 *     storage slots 1..63, roles, market config, fund, mark, pause state and
 *     the trusted forwarder must all match the pre-upgrade snapshot (config
 *     and roles are strict; activity-dependent mark/fund fields are reported).
 *
 * The library and implementation are deployed with the same signing key; only
 * that key's address is ever printed.
 *
 * @file perps-upgrade.cjs
 */

const MANIFEST_PROXY_KEY = "PerpetualSettlement";
const MANIFEST_IMPL_KEY = "PerpetualSettlementV2Implementation";
const MANIFEST_LIBRARY_KEY = "PerpetualSettlementV2AccountingLibrary";

/** ERC-1967 implementation slot (keccak256("eip1967.proxy.implementation") - 1). */
const IMPLEMENTATION_SLOT =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

/**
 * Reviewed storage layout of PerpetualSettlement (keccak256 of the solc
 * storageLayout JSON). Any change to this hash means state variables moved or
 * changed type — an upgrade with a different layout must be reviewed again.
 * Filled from the generated bundle at load time and asserted by
 * PerpetualSettlement/PerpertualArtifactBundle.test.ts; the value is also
 * pinned here so a silently regenerated bundle cannot widen it.
 */
const REVIEWED_STORAGE_LAYOUT_KECCAK =
  "0x76b74f141a6a29689733e48e401ad8b6272448320370202c01aeea3090bb55e5";

const UPGRADE_ABI = [
  "function DEFAULT_ADMIN_ROLE() view returns (bytes32)",
  "function ADMIN_ROLE() view returns (bytes32)",
  "function PAUSER_ROLE() view returns (bytes32)",
  "function UNPAUSER_ROLE() view returns (bytes32)",
  "function ORACLE_ROLE() view returns (bytes32)",
  "function LIQUIDATOR_ROLE() view returns (bytes32)",
  "function INSURANCE_MANAGER_ROLE() view returns (bytes32)",
  "function OPS_ADMIN_ROLE() view returns (bytes32)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function collateralToken() view returns (address)",
  "function insuranceTreasury() view returns (address)",
  "function committeeVerifier() view returns (address)",
  "function isTrustedForwarder(address forwarder) view returns (bool)",
  "function getMarketCount() view returns (uint256)",
  "function marketList(uint256 index) view returns (bytes32)",
  "function markets(bytes32 marketId) view returns (uint256 maintenanceMarginBps, uint256 initialMarginBps, uint256 takerFeeBps, uint256 maxLeverage, uint256 maxPositionSize, uint256 maxOpenInterest, uint256 maxAccountNotional, bool active)",
  "function getMarkPrice(bytes32 market) view returns (uint256 price, uint256 timestamp, uint256 round)",
  "function getInsuranceFund() view returns (tuple(uint256 balance, uint256 totalContributions, uint256 totalPayouts, uint256 shortfallsCovered, uint256 totalProfitCapped))",
  "function paused() view returns (bool)",
  "function maxPriceAge() view returns (uint256)",
  "function maxPriceDeviationBps() view returns (uint256)",
  "function unpauseDelay() view returns (uint256)",
  "function totalTraderCollateral() view returns (uint256)",
  "function totalBondEscrowed() view returns (uint256)",
  "function totalOpenInterest() view returns (uint256)",
  "function coverageRatioBps() view returns (uint256)",
  "function liquidationChallengeWindow() view returns (uint256)",
  "function liquidatorBondBps() view returns (uint256)",
  "function maintenanceMarginBps() view returns (uint256)",
  "function initialMarginBps() view returns (uint256)",
  "function maxLeverage() view returns (uint256)",
  "function minPositionSize() view returns (uint256)",
  "function UPGRADE_INTERFACE_VERSION() view returns (string)",
  "function upgradeToAndCall(address newImplementation, bytes data) payable",
  "function pause()",
  "function unpause()",
];

function fail(message) {
  throw new Error(message);
}

/**
 * Convert an ethers Result (nested arrays/objects/bigints) to a plain
 * JSON-serialisable value.
 * @param value - Any ethers return value.
 * @returns Plain JS value.
 */
function plain(value) {
  if (typeof value === "bigint") return value.toString();
  if (value !== null && typeof value === "object" && typeof value.toObject === "function") {
    return plain(value.toObject(true));
  }
  if (Array.isArray(value)) return value.map(plain);
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value)) {
      if (/^\d+$/.test(key)) continue;
      out[key] = plain(value[key]);
    }
    return out;
  }
  return value;
}

/**
 * Read the proxy's current implementation address from the ERC-1967 slot.
 * @param provider - ethers provider.
 * @param proxyAddress - Proxy address.
 * @returns The implementation address.
 */
async function readImplementation(provider, proxyAddress) {
  const raw = await provider.getStorage(proxyAddress, IMPLEMENTATION_SLOT);
  return `0x${raw.slice(-40)}`;
}

/**
 * Read the reviewed pre/post state from the proxy.
 * @param provider - ethers provider.
 * @param proxyAddress - Proxy address.
 * @param forwarder - Canonical OmniForwarder address.
 * @param other - A non-forwarder address to check returns false.
 * @returns Snapshot object.
 */
async function snapshotState(provider, proxyAddress, forwarder, other) {
  const { ethers } = require("ethers");
  const c = new ethers.Contract(proxyAddress, UPGRADE_ABI, provider);
  const roleNames = [
    "DEFAULT_ADMIN_ROLE",
    "ADMIN_ROLE",
    "PAUSER_ROLE",
    "UNPAUSER_ROLE",
    "ORACLE_ROLE",
    "LIQUIDATOR_ROLE",
    "INSURANCE_MANAGER_ROLE",
    "OPS_ADMIN_ROLE",
  ];
  const roles = {};
  for (const name of roleNames) roles[name] = plain(await c[name]());
  const holders = {};
  const known = [
    ["successor", "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e"],
    ["opsSafe", "0x8333D14009345EF1Fe80b3266A845Eeac17C1a27"],
    ["guardian", "0xe33c9718767fe77C610Ad4F7DA29dA58Ca0a85Ee"],
    ["oracleKeeper", "0x3c45D7aD4F98dB49806F662F5A2623ad631373b4"],
    ["liquidatorKeeper", "0xa5d5693760E927dff60ef1340a2d4c4d4B8B7F06"],
    ["insuranceTreasury", "0x664B6347a69A22b35348D42E4640CA92e1609378"],
  ];
  for (const [label, address] of known) {
    const row = {};
    for (const name of roleNames) {
      row[name] = await c.hasRole(roles[name], address);
    }
    holders[label] = row;
  }
  const marketCount = Number(await c.getMarketCount());
  const markets = [];
  for (let i = 0; i < marketCount; i += 1) {
    const id = await c.marketList(i);
    const config = await c.markets(id);
    const mark = await c.getMarkPrice(id);
    markets.push({ index: i, id, config: plain(config), mark: plain(mark) });
  }
  return {
    implementation: await readImplementation(provider, proxyAddress),
    collateralToken: await c.collateralToken(),
    insuranceTreasury: await c.insuranceTreasury(),
    committeeVerifier: await c.committeeVerifier(),
    trustedForwarder: await c.isTrustedForwarder(forwarder),
    nonForwarder: await c.isTrustedForwarder(other),
    paused: await c.paused(),
    upgradeInterfaceVersion: await c.UPGRADE_INTERFACE_VERSION(),
    roles,
    holders,
    markets,
    fund: plain(await c.getInsuranceFund()),
    maxPriceAge: plain(await c.maxPriceAge()),
    maxPriceDeviationBps: plain(await c.maxPriceDeviationBps()),
    unpauseDelay: plain(await c.unpauseDelay()),
    totalTraderCollateral: plain(await c.totalTraderCollateral()),
    totalBondEscrowed: plain(await c.totalBondEscrowed()),
    totalOpenInterest: plain(await c.totalOpenInterest()),
    coverageRatioBps: plain(await c.coverageRatioBps()),
    liquidationChallengeWindow: plain(await c.liquidationChallengeWindow()),
    liquidatorBondBps: plain(await c.liquidatorBondBps()),
    maintenanceMarginBps: plain(await c.maintenanceMarginBps()),
    initialMarginBps: plain(await c.initialMarginBps()),
    maxLeverage: plain(await c.maxLeverage()),
    minPositionSize: plain(await c.minPositionSize()),
  };
}

/**
 * Read raw storage slots 0..63 of the proxy (all direct state variables of the
 * reviewed layout live there; mappings/arrays hold data elsewhere and are
 * covered by the public getters in snapshotState).
 * @param provider - ethers provider.
 * @param proxyAddress - Proxy address.
 * @returns Array of 64 32-byte hex strings.
 */
async function snapshotRawSlots(provider, proxyAddress) {
  const slots = [];
  for (let i = 0; i < 64; i += 1) {
    slots.push((await provider.getStorage(proxyAddress, i)).toLowerCase());
  }
  return slots;
}

/**
 * Resolve the canonical address and check the bundle's frozen artifacts.
 * @param ethers - ethers module.
 * @param bundle - Parsed perps-v2-artifacts.json.
 * @param artifact - Settlement artifact from hardhat/standalone HRE.
 * @param proxyArg - Optional proxy override.
 * @returns Validated upgrade plan (no transactions).
 */
async function buildUpgradePlan({ ethers, provider, bundle, artifact, proxyArg }) {
  const manifest = bundle.manifest;
  const contracts = manifest.contracts || {};
  const proxyAddress = String(proxyArg || contracts[MANIFEST_PROXY_KEY] || "").toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(proxyAddress)) {
    fail(`no valid proxy address (got ${proxyAddress || "empty"})`);
  }
  const expectedImplementation = String(contracts[MANIFEST_IMPL_KEY] || "").toLowerCase();
  const expectedLibrary = String(contracts[MANIFEST_LIBRARY_KEY] || "").toLowerCase();
  const forwarder = String(bundle.integration?.OmniForwarder || "").toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(forwarder)) fail("bundle has no OmniForwarder");
  if (!/^0x[0-9a-f]{40}$/.test(expectedImplementation)) {
    fail("manifest has no PerpetualSettlementV2Implementation");
  }
  if (!/^0x[0-9a-f]{40}$/.test(expectedLibrary)) {
    fail("manifest has no PerpetualSettlementV2AccountingLibrary");
  }

  const proxyCode = await provider.getCode(proxyAddress);
  if (proxyCode === "0x" || proxyCode === "0x0") fail(`no code at proxy ${proxyAddress}`);
  const liveImpl = await readImplementation(provider, proxyAddress);
  if (liveImpl.toLowerCase() !== expectedImplementation) {
    fail(
      `proxy implementation is ${liveImpl}, manifest expects ${expectedImplementation}; ` +
        "refusing to upgrade an unexpected state",
    );
  }
  const implCode = await provider.getCode(expectedImplementation);
  if (implCode === "0x") fail(`no code at current implementation ${expectedImplementation}`);
  const libraryCode = await provider.getCode(expectedLibrary);
  if (libraryCode === "0x") fail(`no code at current library ${expectedLibrary}`);

  const settlement = bundle.contracts.PerpetualSettlement;
  const accounting = bundle.contracts.PerpetualAccounting;
  if (settlement === undefined || accounting === undefined) {
    fail("artifact bundle is missing PerpetualSettlement or PerpetualAccounting");
  }
  if (artifact.bytecode !== settlement.bytecode || artifact.deployedBytecode !== settlement.deployedBytecode) {
    fail("compiled PerpetualSettlement differs from the frozen artifact bundle — rebuild the bundle");
  }
  const runtimeSize = (settlement.deployedBytecode.length - 2) / 2;
  if (runtimeSize > 24576) fail(`new implementation is ${runtimeSize} bytes (> EIP-170 24576)`);
  if (!settlement.storageLayoutKeccak) fail("bundle has no storageLayoutKeccak");
  if (settlement.storageLayoutKeccak !== REVIEWED_STORAGE_LAYOUT_KECCAK) {
    fail(
      `storage layout hash ${settlement.storageLayoutKeccak} differs from the reviewed ` +
        `layout ${REVIEWED_STORAGE_LAYOUT_KECCAK}; review the storage change before upgrading`,
    );
  }

  const c = new ethers.Contract(proxyAddress, UPGRADE_ABI, provider);
  const successor = await c.DEFAULT_ADMIN_ROLE();
  const successorAddress = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";
  const isAdmin = await c.hasRole(successor, successorAddress);
  const forwarderOk = await c.isTrustedForwarder(forwarder);
  const nonForwarderOk = await c.isTrustedForwarder("0x000000000000000000000000000000000000dEaD");
  const before = await snapshotState(provider, proxyAddress, forwarder, "0x000000000000000000000000000000000000dEaD");
  const rawSlots = await snapshotRawSlots(provider, proxyAddress);

  return {
    proxyAddress,
    expectedImplementation,
    expectedLibrary,
    forwarder,
    runtimeSize,
    creationKeccak: settlement.creationKeccak,
    storageLayoutKeccak: settlement.storageLayoutKeccak,
    successorAdmin: isAdmin,
    successorAddress,
    forwarderOk,
    nonForwarderOk,
    before,
    rawSlots,
    upgradeSelector: ethers.id("upgradeToAndCall(address,bytes)").slice(0, 10),
    emptyCallData: "0x",
  };
}

/**
 * The unit-accounting upgrade changes the meaning of persisted Position
 * fields, so it is only safe when no position, bond or trader collateral is
 * open. Fail before touching anything otherwise (audit 2026-12-14 HIGH-1).
 * @param state - Snapshot state.
 */
function assertFlat(state) {
  const oi = BigInt(state.totalOpenInterest);
  const bonds = BigInt(state.totalBondEscrowed);
  const collateral = BigInt(state.totalTraderCollateral);
  if (oi !== 0n || bonds !== 0n || collateral !== 0n) {
    fail(
      `proxy is not flat: openInterest=${oi}, bondEscrowed=${bonds}, ` +
        `traderCollateral=${collateral}; the unit upgrade requires 0/0/0`,
    );
  }
}

/**
 * Compare the config/role surface that must never move during an upgrade.
 * @param a - Snapshot.
 * @param b - Snapshot.
 * @returns Array of mismatched key names.
 */
function configMismatches(a, b) {
  const strictKeys = [
    "collateralToken",
    "insuranceTreasury",
    "committeeVerifier",
    "trustedForwarder",
    "nonForwarder",
    "paused",
    "upgradeInterfaceVersion",
    "roles",
    "holders",
    "maxPriceAge",
    "maxPriceDeviationBps",
    "unpauseDelay",
    "coverageRatioBps",
    "liquidationChallengeWindow",
    "liquidatorBondBps",
    "maintenanceMarginBps",
    "initialMarginBps",
    "maxLeverage",
    "minPositionSize",
  ];
  const mismatches = [];
  for (const key of strictKeys) {
    if (JSON.stringify(plain(a[key])) !== JSON.stringify(plain(b[key]))) mismatches.push(key);
  }
  if (JSON.stringify(plain(a.markets.map((m) => ({ id: m.id, config: m.config })))) !==
      JSON.stringify(plain(b.markets.map((m) => ({ id: m.id, config: m.config }))))) {
    mismatches.push("markets");
  }
  return mismatches;
}

/**
 * Assert the pre-state is fit for an upgrade.
 * @param plan - Result of buildUpgradePlan.
 */
function assertPlanReady(plan) {
  if (!plan.successorAdmin) fail(`successor ${plan.successorAddress} does not hold DEFAULT_ADMIN_ROLE`);
  if (!plan.forwarderOk) fail("proxy does not trust the canonical OmniForwarder");
  if (plan.nonForwarderOk) fail("proxy trusts a random forwarder — unexpected");
  if (plan.before.upgradeInterfaceVersion !== "5.0.0") {
    fail(`unexpected UPGRADE_INTERFACE_VERSION ${plan.before.upgradeInterfaceVersion}`);
  }
  assertFlat(plan.before);
}

/**
 * Deploy the new library + implementation and upgrade the proxy through
 * `upgradeToAndCall(newImplementation, "0x")` as the signer.
 *
 * The proxy is paused for the duration (signer ADMIN_ROLE), so no position or
 * liquidation can be opened between the flatness check and the upgrade; it is
 * unpaused afterwards unless it was already paused. On any failure the
 * temporary pause is rolled back before rethrowing.
 *
 * @param args - { ethers, provider, signer, bundle, artifact, plan, strictState }
 * @returns Receipt and post-upgrade verification report.
 */
async function executeUpgrade({ ethers, provider, signer, bundle, artifact, plan, strictState }) {
  if (!signer) fail("broadcast needs a signing account");
  assertPlanReady(plan);
  const c = new ethers.Contract(plan.proxyAddress, UPGRADE_ABI, provider);
  const signerAddress = await signer.getAddress();
  if (!(await c.hasRole(await c.DEFAULT_ADMIN_ROLE(), signerAddress))) {
    fail(`signer ${signerAddress} does not hold DEFAULT_ADMIN_ROLE on ${plan.proxyAddress}`);
  }
  const signerHasAdmin = await c.hasRole(await c.ADMIN_ROLE(), signerAddress);
  const originallyPaused = plan.before.paused;
  const writable = new ethers.Contract(plan.proxyAddress, UPGRADE_ABI, signer);
  let pausedByUs = false;

  try {
    if (!originallyPaused) {
      if (!signerHasAdmin) fail("signer lacks ADMIN_ROLE required to pause the proxy during the upgrade");
      const pauseTx = await writable.pause();
      await pauseTx.wait(1);
      pausedByUs = true;
      console.log(`pause:              ${pauseTx.hash}`);
    }
    const pausedSnap = await snapshotState(
      provider, plan.proxyAddress, plan.forwarder, "0x000000000000000000000000000000000000dEaD",
    );
    if (!pausedSnap.paused) fail("proxy is not paused; refusing to upgrade with trading live");
    assertFlat(pausedSnap);

    const Lib = await ethers.getContractFactory("PerpetualAccounting", signer);
    const lib = await Lib.deploy();
    await lib.waitForDeployment();
    const libraryAddress = await lib.getAddress();
    const libReceipt = await lib.deploymentTransaction().wait(1);
    console.log(`new library:        ${libraryAddress} (tx ${libReceipt.hash})`);

    const Factory = await ethers.getContractFactory("PerpetualSettlement", {
      signer,
      libraries: { PerpetualAccounting: libraryAddress },
    });
    const impl = await Factory.deploy(plan.forwarder);
    await impl.waitForDeployment();
    const implementationAddress = await impl.getAddress();
    const implReceipt = await impl.deploymentTransaction().wait(1);
    console.log(`new implementation: ${implementationAddress} (tx ${implReceipt.hash})`);

    const deployedCode = await provider.getCode(implementationAddress);
    const codeSize = (deployedCode.length - 2) / 2;
    if (codeSize !== plan.runtimeSize) {
      fail(`new implementation runtime is ${codeSize} bytes, expected ${plan.runtimeSize}`);
    }
    const proxiable = new ethers.Contract(
      implementationAddress,
      ["function proxiableUUID() view returns (bytes32)"],
      provider,
    );
    const uuid = await proxiable.proxiableUUID();
    if (uuid.toLowerCase() !== IMPLEMENTATION_SLOT) {
      fail(`new implementation proxiableUUID returned ${uuid}`);
    }
    const forwarderCheck = new ethers.Contract(
      implementationAddress,
      ["function isTrustedForwarder(address) view returns (bool)"],
      provider,
    );
    if (!(await forwarderCheck.isTrustedForwarder(plan.forwarder))) {
      fail("new implementation was not constructed with the canonical forwarder");
    }

    // Final flatness + same-implementation check immediately before the call.
    const fresh = await snapshotState(
      provider, plan.proxyAddress, plan.forwarder, "0x000000000000000000000000000000000000dEaD",
    );
    assertFlat(fresh);
    const stillImpl = await readImplementation(provider, plan.proxyAddress);
    if (stillImpl.toLowerCase() !== plan.expectedImplementation.toLowerCase()) {
      fail(`implementation changed before upgrade: now ${stillImpl}`);
    }
    const preRaw = await snapshotRawSlots(provider, plan.proxyAddress);
    const preState = fresh;

    const upgradeTx = await writable.upgradeToAndCall(implementationAddress, "0x");
    const upgradeReceipt = await upgradeTx.wait(1);
    console.log(`upgradeToAndCall:   ${upgradeReceipt.hash}`);

    const afterImpl = await readImplementation(provider, plan.proxyAddress);
    if (afterImpl.toLowerCase() !== implementationAddress.toLowerCase()) {
      fail(`post-upgrade implementation slot is ${afterImpl}, expected ${implementationAddress}`);
    }
    const postState = await snapshotState(
      provider, plan.proxyAddress, plan.forwarder, "0x000000000000000000000000000000000000dEaD",
    );
    const postRaw = await snapshotRawSlots(provider, plan.proxyAddress);
    const rawMismatch = [];
    for (let i = 0; i < preRaw.length; i += 1) {
      if (preRaw[i] !== postRaw[i]) rawMismatch.push(i);
    }
    if (rawMismatch.length > 0) {
      fail(`storage slots changed during upgrade: ${rawMismatch.join(",")}`);
    }
    const upgradeMismatches = configMismatches(preState, postState);
    if (upgradeMismatches.length > 0) {
      fail(`post-upgrade state mismatch: ${upgradeMismatches.join(", ")}`);
    }

    if (pausedByUs) {
      const unpauseTx = await writable.unpause();
      await unpauseTx.wait(1);
      pausedByUs = false;
      console.log(`unpause:            ${unpauseTx.hash}`);
    }
    const after = await snapshotState(
      provider, plan.proxyAddress, plan.forwarder, "0x000000000000000000000000000000000000dEaD",
    );
    if (after.paused !== originallyPaused) {
      fail(`paused state changed: was ${originallyPaused}, now ${after.paused}`);
    }
    const finalMismatches = configMismatches(plan.before, after);
    if (finalMismatches.length > 0) {
      fail(`post-upgrade state mismatch: ${finalMismatches.join(", ")}`);
    }
    assertFlat(after);
    if (!after.trustedForwarder || after.nonForwarder) fail("forwarder validity changed after upgrade");

    const marksChanged =
      JSON.stringify(plan.before.markets.map((m) => m.mark)) !==
      JSON.stringify(after.markets.map((m) => m.mark));
    const fundChanged =
      JSON.stringify(plan.before.fund) !== JSON.stringify(after.fund);
    if (marksChanged || fundChanged) {
      if (strictState) fail("mark/fund changed during the upgrade (strict mode)");
      console.log("note: mark/fund changed during the upgrade (normal live activity); verify separately");
    }

    return {
      libraryAddress,
      libraryTx: libReceipt.hash,
      implementationAddress,
      implementationTx: implReceipt.hash,
      upgradeTx: upgradeReceipt.hash,
      block: upgradeReceipt.blockNumber,
      runtimeSize: codeSize,
      storageLayoutKeccak: plan.storageLayoutKeccak,
      after,
    };
  } catch (error) {
    if (pausedByUs) {
      try {
        const pausedNow = await c.paused();
        if (pausedNow) {
          const unpauseTx = await writable.unpause();
          await unpauseTx.wait(1);
          console.log("rollback:           unpaused after failure");
        }
      } catch {
        console.error("WARNING: failed to unpause after upgrade failure; proxy may remain paused");
      }
    }
    throw error;
  }
}

module.exports = {
  IMPLEMENTATION_SLOT,
  UPGRADE_ABI,
  buildUpgradePlan,
  assertPlanReady,
  executeUpgrade,
  snapshotState,
  snapshotRawSlots,
  readImplementation,
  plain,
  REVIEWED_STORAGE_LAYOUT_KECCAK,
};
