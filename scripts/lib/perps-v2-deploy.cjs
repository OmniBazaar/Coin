"use strict";
/**
 * Shared deployment logic for the PerpetualSettlement replacement (v2).
 *
 * Shape: UUPS implementation + ERC1967 proxy, initialized with the LIVE
 * mainnet parameters read on chain at execution time, `admin` = the successor
 * deployer (Pioneer phase), `pauser` = the EmergencyGuardian (pause-only),
 * `unpauser` = the 3-of-5 Safe (delayed unpause). Both are passed on the
 * command line; UNPAUSER_ROLE is granted right after the proxy is created
 * because `initialize` is fixed at 11 arguments.
 *
 * The implementation links `PerpetualAccounting` (an external library) so the
 * contract stays under EIP-170. `deployAccountingLibrary()` and the linked
 * factory below keep the deploy and the fork rehearsal on one code path.
 *
 * NOTHING here signs or sends unless the caller passes `record`/`broadcast` —
 * and the CLI only reaches `deploy()` when `--broadcast` is on the command
 * line.
 */

const fs = require("node:fs");
const path = require("node:path");
const { buildProvenance } = require("./provenance.cjs");

/** EIP-170 deployed-code ceiling (the chain's genesis sets no override). */
const EIP170_LIMIT = 24576;

/**
 * The COMPROMISED legacy deployer. It must never sign anything. Kept named so
 * a reader cannot mistake old scripts for guidance; the deploy guard below
 * requires the successor.
 */
const COMPROMISED_LEGACY_DEPLOYER = "0x021868f2E3D49C059EF52B539AAa933B437e0321";

/**
 * The successor deployer (founder-held key, `PLATFORM_ADMIN_ADDRESS` in the
 * Validator env). Pioneer rule: the deployer EOA is the sole admin, so the
 * replacement is administered by this address by default.
 */
const SUCCESSOR_ADMIN = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";

/** OmniCoin L1. Manifest writes are refused on every other chain id. */
const MAINNET_CHAIN_ID = 88008n;

const PROXY_FQN = "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol:ERC1967Proxy";

const MANIFEST = path.join(__dirname, "..", "..", "deployments", "mainnet.json");
const INTEGRATION = path.join(
  __dirname, "..", "..", "..",
  "Validator", "src", "config", "omnicoin-integration.ts",
);

/** Minimal read surface of the live (old) proxy; parameter intake only. */
const LIVE_ABI = [
  "function collateralToken() view returns (address)",
  "function insuranceTreasury() view returns (address)",
  "function maintenanceMarginBps() view returns (uint256)",
  "function initialMarginBps() view returns (uint256)",
  "function maxLeverage() view returns (uint256)",
  "function committeeVerifier() view returns (address)",
  "function liquidationChallengeWindow() view returns (uint256)",
  "function liquidatorBondBps() view returns (uint256)",
  "function maxPriceAge() view returns (uint256)",
  "function maxPriceDeviationBps() view returns (uint256)",
  "function getMarketCount() view returns (uint256)",
  "function marketList(uint256) view returns (bytes32)",
  "function markets(bytes32) view returns (uint256 maintenanceMarginBps, uint256 initialMarginBps, uint256 takerFeeBps, uint256 maxLeverage, uint256 maxPositionSize, uint256 maxOpenInterest, uint256 maxAccountNotional, bool active)",
];

/** The new contract's read surface used for post-deploy verification. */
const NEW_ABI = [
  "function DEFAULT_ADMIN_ROLE() view returns (bytes32)",
  "function ADMIN_ROLE() view returns (bytes32)",
  "function PAUSER_ROLE() view returns (bytes32)",
  "function UNPAUSER_ROLE() view returns (bytes32)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function collateralToken() view returns (address)",
  "function insuranceTreasury() view returns (address)",
  "function committeeVerifier() view returns (address)",
  "function getMarketCount() view returns (uint256)",
  "function marketList(uint256) view returns (bytes32)",
  "function markets(bytes32) view returns (tuple(uint256 maintenanceMarginBps,uint256 initialMarginBps,uint256 takerFeeBps,uint256 maxLeverage,uint256 maxPositionSize,uint256 maxOpenInterest,uint256 maxAccountNotional,bool active))",
  "function paused() view returns (bool)",
  "function unpauseDelay() view returns (uint256)",
  "function unpauseEligibleAt() view returns (uint256)",
  "function requestUnpause()",
  "function cancelUnpause()",
  "function setUnpauseDelay(uint256)",
  "function unpause()",
  "function configureMarket(bytes32,uint256,uint256,uint256,uint256,uint256,uint256,uint256)",
  "function updateMarket(bytes32,uint256,uint256,uint256,uint256)",
  "function setInitialMarkPrice(bytes32,uint256)",
  "function setOracleParams(uint256,uint256)",
  "function grantRole(bytes32,address)",
  "function hasRole(bytes32,address) view returns (bool)",
  "function ORACLE_ROLE() view returns (bytes32)",
  "function LIQUIDATOR_ROLE() view returns (bytes32)",
  "function INSURANCE_MANAGER_ROLE() view returns (bytes32)",
  "function OPS_ADMIN_ROLE() view returns (bytes32)",
  "function totalTraderCollateral() view returns (uint256)",
  "function totalBondEscrowed() view returns (uint256)",
  "function totalOpenInterest() view returns (uint256)",
  "function coverageRatioBps() view returns (uint256)",
  "function getInsuranceFund() view returns (tuple(uint256 balance,uint256 totalContributions,uint256 totalPayouts,uint256 shortfallsCovered,uint256 totalProfitCapped))",
  "function maxPriceAge() view returns (uint256)",
  "function maxPriceDeviationBps() view returns (uint256)",
];

function fail(message) {
  throw new Error(message);
}

/**
 * The frozen bundle the standalone (laptop) path runs from. Only read when the
 * repository files are absent, so a normal checkout never depends on it.
 * @returns The parsed `scripts/lib/perps-v2-artifacts.json`.
 */
function standaloneBundle() {
  try {
    return require("./perps-v2-artifacts.json");
  } catch (error) {
    fail(
      "no repository files and no perps-v2-artifacts.json beside the script: " +
        "download the bundle from the public Coin repository (see scripts/founder/install-perps-deploy.ps1)",
    );
    throw error;
  }
}

/**
 * Render the two integration addresses in the shape `readIntegrationAddress`
 * expects, for the standalone path where the private Validator config is
 * absent. The forwarder is still cross-checked against the manifest and live
 * code by `buildPlan`, so a wrong value here cannot pass.
 * @returns A synthetic source fragment.
 */
function integrationSourceFromBundle(bundle) {
  return [
    `OmniForwarder: "${bundle.integration.OmniForwarder}",`,
    `PerpsCommitteeVerifier: "${bundle.integration.PerpsCommitteeVerifier}",`,
  ].join("\n");
}

/** Contract bounds for the two oracle parameters (PerpetualSettlement). */
const MIN_DEVIATION_BPS = 100;
const MAX_DEVIATION_BPS = 2000;
/** Per-market taker fee ceiling (`MAX_FEE_BPS` in the contract). */
const MAX_FEE_BPS = 1000;
/**
 * Default assumption for the largest gap the fund must survive before an
 * operator can respond: 20% of notional. The fund-coverage check at configure
 * time is `fund >= maxGapBps/10000 * sum(maxOpenInterest)`.
 */
const DEFAULT_MAX_GAP_BPS = 2000;

/**
 * Parse a bps override from a CLI string. Returns null when unset.
 * @param value - Raw flag value.
 * @param label - Flag name for the error.
 * @param min - Inclusive lower bound.
 * @param max - Inclusive upper bound.
 * @returns The integer, or null.
 */
function parseBps(value, label, min, max) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    fail(`${label} must be an integer between ${min} and ${max}, got ${value}`);
  }
  return n;
}

/**
 * Parse a raw token amount (wei, 18 decimals) from a CLI string.
 * @param value - Raw flag value.
 * @param label - Flag name for the error.
 * @returns The positive BigInt, or null.
 */
function parseAmount(value, label) {
  if (value === undefined || value === null || value === "") return null;
  let n;
  try {
    n = BigInt(value);
  } catch {
    fail(`${label} must be a whole number of base units (wei), got ${value}`);
  }
  if (n <= 0n) fail(`${label} must be greater than zero`);
  return n;
}

/**
 * Keep the three risk limits in the order the contract requires:
 * `maxOpenInterest >= maxPositionSize` and `maxOpenInterest >= maxAccountNotional`.
 * The live values are placeholders copied from the old market, so an OI
 * override must pull the other two down with it or `configureMarket` reverts
 * `InvalidRiskLimit`.
 * @param limits - The three values.
 * @returns The reconciled values.
 */
function reconcileRiskLimits({ maxPositionSize, maxOpenInterest, maxAccountNotional }) {
  return {
    maxPositionSize:
      maxPositionSize > maxOpenInterest ? maxOpenInterest : maxPositionSize,
    maxAccountNotional:
      maxAccountNotional > maxOpenInterest ? maxOpenInterest : maxAccountNotional,
  };
}

/**
 * The economic guard behind the T1 recommendation (2026-12-12).
 *
 * A trader can open immediately before an accepted mark update and close
 * immediately after it. The risk-free move is at most `maxDeviationBps` of
 * notional, and the round trip costs `2 * takerFeeBps`. If the fee does not
 * cover the step, the trade is profitable before gas. This is a pure function
 * so the deploy tests can exercise it without a chain.
 * @param fees - Per-market `{ label, feeBps }`.
 * @param maxDeviationBps - The effective per-step deviation bound.
 * @param allow - Explicit override for a deliberate exposure.
 * @returns `{ ok, requiredFeeBps, unsafe, atBreakEven, message }`.
 */
function frontrunGuard({ fees, maxDeviationBps, allow }) {
  const requiredFeeBps = Math.ceil(maxDeviationBps / 2);
  const unsafe = fees.filter((f) => f.feeBps * 2 < maxDeviationBps);
  const atBreakEven = fees.filter((f) => f.feeBps * 2 === maxDeviationBps);
  const detail = fees
    .map((f) => `${f.label}: fee ${f.feeBps} bps, round trip ${f.feeBps * 2} bps`)
    .join("; ");
  if (unsafe.length > 0 && !allow) {
    return {
      ok: false,
      requiredFeeBps,
      unsafe,
      atBreakEven,
      message:
        `front-run guard: the one-step move is ${maxDeviationBps} bps but ` +
        `${detail}. A trader can open before an update and close after it for ` +
        `a risk-free ${maxDeviationBps - unsafe[0].feeBps * 2} bps of notional. ` +
        `Set a taker fee of at least ${requiredFeeBps} bps (the plan recommends ` +
        `${requiredFeeBps + 5}) or pass --allow-frontrun-exposure deliberately.`,
    };
  }
  return {
    ok: true,
    requiredFeeBps,
    unsafe,
    atBreakEven,
    message:
      atBreakEven.length > 0
        ? `front-run guard: at break-even (${detail}); gas makes it negative, ` +
          `but the plan recommends ${requiredFeeBps + 5} bps for a strict margin.`
        : undefined,
  };
}

/**
 * Pull one `Key: "0x..."` value out of the Validator's TypeScript config.
 * That module cannot be `require`d from a .cjs script, so the literal is
 * parsed — the deploy then reads the same source of truth the backend uses
 * instead of a second hard-coded copy.
 */
function readIntegrationAddress(source, key) {
  const match = source.match(new RegExp(`${key}\\s*:\\s*["'](0x[0-9a-fA-F]{40})["']`));
  if (!match) fail(`omnicoin-integration.ts has no ${key} address`);
  return match[1];
}

function checkAddress(ethers, label, address) {
  if (!ethers.isAddress(address)) fail(`${label} is not an address: ${address}`);
  const canonical = ethers.getAddress(address.toLowerCase());
  if (canonical !== address) fail(`${label} fails its checksum: ${address} should be ${canonical}`);
  return address;
}

/**
 * Read the live deployment parameters. Runs against whatever provider the
 * caller supplies — the real chain for a broadcast, a fork for a rehearsal.
 */
async function readLiveParams(ethers, provider, liveProxy, integration) {
  if ((await provider.getCode(liveProxy)) === "0x") {
    fail(`live PerpetualSettlement ${liveProxy} has no code on this chain`);
  }

  const live = new ethers.Contract(liveProxy, LIVE_ABI, provider);
  const params = {
    collateralToken: await live.collateralToken(),
    insuranceTreasury: await live.insuranceTreasury(),
    maintenanceMarginBps: await live.maintenanceMarginBps(),
    initialMarginBps: await live.initialMarginBps(),
    maxLeverage: await live.maxLeverage(),
    committeeVerifier: await live.committeeVerifier(),
    liquidationChallengeWindow: await live.liquidationChallengeWindow(),
    liquidatorBondBps: await live.liquidatorBondBps(),
    maxPriceAge: await live.maxPriceAge(),
    maxPriceDeviationBps: await live.maxPriceDeviationBps(),
  };

  if (params.committeeVerifier.toLowerCase() !== integration.perpsCommitteeVerifier.toLowerCase()) {
    fail(
      `live committeeVerifier ${params.committeeVerifier} != Validator config ` +
        `${integration.perpsCommitteeVerifier}; resolve before deploying`,
    );
  }

  params.markets = [];
  const count = Number(await live.getMarketCount());
  for (let i = 0; i < count; i++) {
    const id = await live.marketList(i);
    const m = await live.markets(id);
    // The v2 contract's MarketConfig has 8 fields (no name/token/makerFeeBps).
    // The display name is the right-padded symbol in the bytes32 market id.
    let name = id;
    try {
      name = ethers.decodeBytes32String(id);
    } catch {
      // keep the raw id when it is not a printable symbol
    }
    params.markets.push({
      id,
      name,
      token: params.collateralToken,
      maintenanceMarginBps: m.maintenanceMarginBps,
      initialMarginBps: m.initialMarginBps,
      takerFeeBps: m.takerFeeBps,
      maxLeverage: m.maxLeverage,
      maxPositionSize: m.maxPositionSize,
      maxOpenInterest: m.maxOpenInterest,
      maxAccountNotional: m.maxAccountNotional,
    });
  }
  return params;
}

/**
 * Assemble everything a deploy needs. Pure reads; no transaction is built.
 */
async function buildPlan(ethers, {
  provider, pauser, unpauser, admin, opsAdmin, initialPrice, artifact,
  takerFeeBps, maxDeviationBps, maxGapBps, allowFrontrunExposure,
  maxOpenInterest, maxAccountNotional, maxPositionSize,
}) {
  const manifest = fs.existsSync(MANIFEST)
    ? JSON.parse(fs.readFileSync(MANIFEST, "utf8"))
    : standaloneBundle().manifest;
  const integrationSource = fs.existsSync(INTEGRATION)
    ? fs.readFileSync(INTEGRATION, "utf8")
    : integrationSourceFromBundle(standaloneBundle());

  const integration = {
    perpsCommitteeVerifier: checkAddress(
      ethers, "PerpsCommitteeVerifier", readIntegrationAddress(integrationSource, "PerpsCommitteeVerifier"),
    ),
    forwarder: checkAddress(ethers, "OmniForwarder", readIntegrationAddress(integrationSource, "OmniForwarder")),
  };

  // The ERC-2771 trusted forwarder is a permanent constructor immutable with no
  // setter: whoever holds it can impersonate any address, including the admin
  // and the upgrade authority. Validate it against the recorded manifest and
  // against live bytecode before anything is signed (red-team F-4.6).
  const manifestForwarder = manifest.contracts.OmniForwarder;
  if (typeof manifestForwarder !== "string" || !ethers.isAddress(manifestForwarder)) {
    fail("deployments/mainnet.json has no OmniForwarder address to validate the trusted forwarder against");
  }
  if (integration.forwarder.toLowerCase() !== manifestForwarder.toLowerCase()) {
    fail(
      `trusted forwarder mismatch: integration says ${integration.forwarder}, ` +
        `manifest says ${manifestForwarder}. Refusing to deploy a takeover-capable forwarder.`,
    );
  }
  const forwarderCode = await provider.getCode(integration.forwarder);
  if (forwarderCode === "0x" || forwarderCode === "0x0") {
    fail(`trusted forwarder ${integration.forwarder} has no code on chain ${MAINNET_CHAIN_ID}`);
  }

  const c = manifest.contracts;
  const adminAddress = admin === undefined || admin === null
    ? checkAddress(ethers, "admin (successor deployer)", SUCCESSOR_ADMIN)
    : checkAddress(ethers, "admin", admin);
  const liveProxy = checkAddress(ethers, "live PerpetualSettlement", c.PerpetualSettlement);
  const pauserAddress = checkAddress(ethers, "pauser", pauser);
  if (pauserAddress === ethers.ZeroAddress) fail("pauser must not be the zero address");
  const unpauserAddress = checkAddress(ethers, "unpauser", unpauser);
  if (unpauserAddress === ethers.ZeroAddress) fail("unpauser must not be the zero address");

  // OPS_ADMIN_ROLE administers ORACLE/LIQUIDATOR so those keys rotate in a
  // routine 48-hour action, not a ~12-day timelock proposal. INSURANCE_MANAGER
  // is held by the ops Safe directly but its admin stays DEFAULT_ADMIN_ROLE
  // (the timelock), so governance can revoke it in one action.
  // Default holder is the unpauser Safe (the ops multisig).
  const opsAdminAddress = opsAdmin === undefined || opsAdmin === null || opsAdmin === ""
    ? unpauserAddress
    : checkAddress(ethers, "ops admin", opsAdmin);
  if (opsAdminAddress === ethers.ZeroAddress) fail("ops admin must not be the zero address");

  const live = await readLiveParams(ethers, provider, liveProxy, integration);

  // T1 (approved 2026-12-12): the deploy carries the economics that make the
  // oracle-lag front-run unprofitable. The fee override applies to every
  // market; the deviation override is applied by the --configure step through
  // setOracleParams. The guard refuses a combination where the round-trip fee
  // does not cover one maximum step.
  const feeOverride = parseBps(takerFeeBps, "--taker-fee-bps", 0, MAX_FEE_BPS);
  const deviationOverride = parseBps(
    maxDeviationBps, "--max-deviation-bps", MIN_DEVIATION_BPS, MAX_DEVIATION_BPS,
  );
  const gapBps = parseBps(maxGapBps, "--max-gap-bps", 1, 10000) ?? DEFAULT_MAX_GAP_BPS;
  if (feeOverride !== null) {
    for (const m of live.markets) m.takerFeeBps = feeOverride;
  }
  // F (T1): size the book to the fund, not the other way around. The live
  // per-position cap is a placeholder; these overrides let the operator set a
  // market cap that the fund can actually cover.
  const oiOverride = parseAmount(maxOpenInterest, "--max-open-interest");
  const accountOverride = parseAmount(maxAccountNotional, "--max-account-notional");
  const positionOverride = parseAmount(maxPositionSize, "--max-position-size");
  if (oiOverride !== null) {
    for (const m of live.markets) m.maxOpenInterest = oiOverride;
  }
  if (accountOverride !== null) {
    for (const m of live.markets) m.maxAccountNotional = accountOverride;
  }
  if (positionOverride !== null) {
    for (const m of live.markets) m.maxPositionSize = positionOverride;
  }
  if (accountOverride !== null && oiOverride !== null && accountOverride > oiOverride) {
    fail("--max-account-notional must not exceed --max-open-interest");
  }
  if (positionOverride !== null && oiOverride !== null && positionOverride > oiOverride) {
    fail("--max-position-size must not exceed --max-open-interest");
  }
  for (const m of live.markets) {
    const fixed = reconcileRiskLimits({
      maxPositionSize: m.maxPositionSize,
      maxOpenInterest: m.maxOpenInterest,
      maxAccountNotional: m.maxAccountNotional,
    });
    m.maxPositionSize = fixed.maxPositionSize;
    m.maxAccountNotional = fixed.maxAccountNotional;
  }
  const effectiveDeviationBps = deviationOverride ?? Number(live.maxPriceDeviationBps);
  const fees = live.markets.map((m) => ({ label: m.name, feeBps: Number(m.takerFeeBps) }));
  const guard = frontrunGuard({
    fees, maxDeviationBps: effectiveDeviationBps, allow: allowFrontrunExposure,
  });
  if (!guard.ok) fail(guard.message);
  if (guard.message) console.warn(`WARNING: ${guard.message}`);

  // initialize() enforces these bounds; checking them here avoids burning the
  // library + implementation deployments before the proxy tx reverts.
  if (live.maintenanceMarginBps < 50n || live.maintenanceMarginBps >= live.initialMarginBps) {
    fail(`live maintenanceMarginBps ${live.maintenanceMarginBps} is outside the initializer bounds`);
  }
  if (live.initialMarginBps < 100n || live.initialMarginBps > 10000n) {
    fail(`live initialMarginBps ${live.initialMarginBps} is outside the initializer bounds`);
  }
  if (live.maxLeverage === 0n || live.maxLeverage > 100n) {
    fail(`live maxLeverage ${live.maxLeverage} is outside the initializer bounds`);
  }
  if (live.liquidationChallengeWindow === 0n || live.liquidationChallengeWindow > 86400n) {
    fail(`live liquidationChallengeWindow ${live.liquidationChallengeWindow} is outside the initializer bounds`);
  }
  if (live.liquidatorBondBps === 0n || live.liquidatorBondBps > 2000n) {
    fail(`live liquidatorBondBps ${live.liquidatorBondBps} is outside the initializer bounds`);
  }
  if (opsAdminAddress.toLowerCase() === adminAddress.toLowerCase()) {
    console.warn(
      "WARNING: --ops-admin is the deployer admin. OPS_ADMIN_ROLE is meant for the ops Safe; " +
        "using the same key collapses the rotation/upgrade separation.",
    );
  }

  const size = (artifact.deployedBytecode.length - 2) / 2;
  if (size > EIP170_LIMIT) {
    fail(`implementation is ${size} bytes — over the ${EIP170_LIMIT}-byte EIP-170 limit; it cannot be deployed`);
  }

  const initArgs = [
    live.collateralToken,
    adminAddress,
    live.insuranceTreasury,
    live.maintenanceMarginBps,
    live.initialMarginBps,
    live.maxLeverage,
    pauserAddress,
    live.committeeVerifier,
    live.liquidationChallengeWindow,
    live.liquidatorBondBps,
    opsAdminAddress,
  ];

  let anchor = 0n;
  if (initialPrice !== undefined && initialPrice !== null && String(initialPrice) !== "") {
    anchor = BigInt(initialPrice);
    if (anchor <= 0n) fail("--initial-price must be > 0");
  }

  return {
    manifest, integration, live, liveProxy,
    admin: adminAddress, pauser: pauserAddress, unpauser: unpauserAddress,
    opsAdmin: opsAdminAddress,
    initArgs, size, artifact, initialPrice: anchor,
    takerFeeBps: feeOverride,
    // Always carry the effective deviation so --configure calls setOracleParams;
    // initialize() defaults to 500 bps and the front-run guard must match the
    // value the proxy will actually enforce (audit 2026-12-14 MEDIUM-4).
    maxDeviationBps: effectiveDeviationBps,
    effectiveDeviationBps,
    maxGapBps: gapBps,
    maxOpenInterest: oiOverride,
    maxAccountNotional: accountOverride,
    maxPositionSize: positionOverride,
    frontrunGuard: guard,
  };
}

/** Deploy the external accounting library. */
async function deployAccountingLibrary({ ethers, signer }) {
  if (!signer) fail("broadcast needs a signing account");
  const Lib = await ethers.getContractFactory("PerpetualAccounting", signer);
  const lib = await Lib.deploy();
  await lib.waitForDeployment();
  const address = await lib.getAddress();
  const receipt = await lib.deploymentTransaction().wait();
  console.log(`library:        ${address} (tx ${receipt.hash})`);
  return { address, receipt };
}

/** Build a factory for the settlement implementation linked to the library. */
async function linkedFactory({ ethers, signer, libraryAddress }) {
  return ethers.getContractFactory("PerpetualSettlement", {
    signer,
    libraries: { PerpetualAccounting: libraryAddress },
  });
}

/**
 * Deploy implementation + ERC1967 proxy. Only reached with an explicit
 * `--broadcast` on the command line.
 */
async function deploy({ ethers, provider, signer }, plan, { record }) {
  if (!signer) fail("broadcast needs a signing account");

  // initialize() grants every role to plan.admin. A different signer cannot
  // grant UNPAUSER_ROLE and the deploy would revert AFTER the library,
  // implementation and proxy are already mined (red-team F-4.16 / F-7.7).
  const signerAddress = await signer.getAddress();
  if ((await provider.getNetwork()).chainId === MAINNET_CHAIN_ID) {
    const opsCode = await provider.getCode(plan.opsAdmin);
    if (opsCode === "0x" || opsCode === "0x0") {
      fail(
        `ops admin ${plan.opsAdmin} has no code on chain ${MAINNET_CHAIN_ID}. ` +
          "Deploy the ops Safe first (its address is the --unpauser/--ops-admin), then re-run.",
      );
    }
  }
  if (signerAddress.toLowerCase() !== plan.admin.toLowerCase()) {
    fail(
      `the signing key ${signerAddress} is not the configured admin ${plan.admin}.\n` +
        `initialize() makes the admin the only role grantor, so this key cannot finish the wiring.\n` +
        `Re-run with --admin ${signerAddress} (the founder-run deploy does this by default).`,
    );
  }

  const lib = await deployAccountingLibrary({ ethers, signer });
  const factory = await linkedFactory({ ethers, signer, libraryAddress: lib.address });

  const impl = await factory.deploy(plan.integration.forwarder);
  await impl.waitForDeployment();
  const implAddress = await impl.getAddress();
  const implReceipt = await impl.deploymentTransaction().wait();
  console.log(`implementation: ${implAddress} (tx ${implReceipt.hash})`);
  console.log(`  runtime bytes : ${plan.size} of ${EIP170_LIMIT}`);

  const initData = factory.interface.encodeFunctionData("initialize", plan.initArgs);
  const Proxy = await ethers.getContractFactory(PROXY_FQN, signer);
  const proxy = await Proxy.deploy(implAddress, initData);
  await proxy.waitForDeployment();
  const proxyAddress = await proxy.getAddress();
  const proxyReceipt = await proxy.deploymentTransaction().wait();
  console.log(`proxy:          ${proxyAddress} (tx ${proxyReceipt.hash})`);
  console.log(`  init data     : ${initData}`);

  const attached = new ethers.Contract(proxyAddress, NEW_ABI, provider);

  const writable = new ethers.Contract(proxyAddress, NEW_ABI, signer);
  const unpauserTx = await writable.grantRole(await writable.UNPAUSER_ROLE(), plan.unpauser);
  const unpauserReceipt = await unpauserTx.wait(1);
  console.log(`unpauser:       ${plan.unpauser} granted UNPAUSER_ROLE (tx ${unpauserReceipt.hash})`);

  console.log(`unpause delay:  ${await attached.unpauseDelay()} seconds`);

  const reads = {
    defaultAdmin: await attached.hasRole(await attached.DEFAULT_ADMIN_ROLE(), plan.admin),
    adminRole: await attached.hasRole(await attached.ADMIN_ROLE(), plan.admin),
    pauserRole: await attached.hasRole(await attached.PAUSER_ROLE(), plan.pauser),
    unpauserRole: await attached.hasRole(await attached.UNPAUSER_ROLE(), plan.unpauser),
    opsAdminRole: await attached.hasRole(await attached.OPS_ADMIN_ROLE(), plan.opsAdmin),
    insuranceManagerRole: await attached.hasRole(await attached.INSURANCE_MANAGER_ROLE(), plan.opsAdmin),
    collateralToken: await attached.collateralToken(),
    insuranceTreasury: await attached.insuranceTreasury(),
    committeeVerifier: await attached.committeeVerifier(),
    marketCount: (await attached.getMarketCount()).toString(),
    unpauseDelay: (await attached.unpauseDelay()).toString(),
    unpauseEligibleAt: (await attached.unpauseEligibleAt()).toString(),
    paused: await attached.paused(),
    coverageRatioBps: (await attached.coverageRatioBps()).toString(),
  };
  console.log("-- post-deploy reads --");
  for (const [k, v] of Object.entries(reads)) console.log(`  ${k}: ${v}`);

  if (!reads.defaultAdmin || !reads.adminRole) fail("the configured admin does not hold DEFAULT_ADMIN_ROLE/ADMIN_ROLE");
  if (!reads.pauserRole) fail("the pauser does not hold PAUSER_ROLE");
  if (!reads.unpauserRole) fail("the unpauser does not hold UNPAUSER_ROLE");
  if (!reads.opsAdminRole) fail("the ops admin does not hold OPS_ADMIN_ROLE");
  if (!reads.insuranceManagerRole) fail("the ops admin does not hold INSURANCE_MANAGER_ROLE");
  if (reads.collateralToken.toLowerCase() !== plan.live.collateralToken.toLowerCase()) {
    fail("collateralToken read-back mismatch");
  }
  if (reads.paused) fail("fresh proxy reports paused");

  // Provenance from the deployed artifact and the running code, not from the
  // source tree (CSW 7). The shared helper refuses rather than recording
  // "unknown"; settings come from the build-info job whose bytecode matches.
  // Only computed when the record is actually written: the standalone path has
  // no build-info on disk and records the deployment from the repository host.
  const deployedCode = await provider.getCode(implAddress);
  const provenance = record
    ? {
        ...(await buildProvenance({ artifact: plan.artifact, deployedCode })),
        library: lib.address,
      }
    : { library: lib.address, implementationBytecodeKeccak: ethers.keccak256(deployedCode) };

  if (record) {
    const manifest = plan.manifest;
    manifest.contracts.PerpetualSettlementV2 = proxyAddress;
    manifest.contracts.PerpetualSettlementV2Implementation = implAddress;
    manifest.contracts.PerpetualSettlementV2DeployedAt = new Date().toISOString();
    manifest.contracts.PerpetualSettlementV2DeployTx = proxyReceipt.hash;
    manifest.contracts.PerpetualSettlementV2AccountingLibrary = lib.address;
    manifest.contracts.PerpetualSettlementV2Provenance = provenance;
    manifest.contracts.PerpetualSettlementV2InitializedWith = {
      collateralToken: plan.live.collateralToken,
      admin: plan.admin,
      insuranceTreasury: plan.live.insuranceTreasury,
      maintenanceMarginBps: plan.live.maintenanceMarginBps.toString(),
      initialMarginBps: plan.live.initialMarginBps.toString(),
      maxLeverage: plan.live.maxLeverage.toString(),
      pauser: plan.pauser,
      unpauser: plan.unpauser,
      committeeVerifier: plan.live.committeeVerifier,
      challengeWindow: plan.live.liquidationChallengeWindow.toString(),
      bondBps: plan.live.liquidatorBondBps.toString(),
    };
    fs.writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(`manifest: new PerpetualSettlementV2 record written to ${MANIFEST}`);
    console.log("          existing PerpetualSettlement / PerpetualSettlementImplementation entries untouched");
  }

  return { implAddress, proxyAddress, libraryAddress: lib.address, provenance, reads };
}

/** The calls the ADMIN must make next. With admin = deployer these are direct. */
function printFollowUps(plan) {
  const totalMaxOi = plan.live.markets.reduce(
    (sum, m) => sum + BigInt(m.maxOpenInterest), 0n,
  );
  const requiredFund = (totalMaxOi * BigInt(plan.maxGapBps)) / 10_000n;
  console.log(`\n-- T1 economics (approved 2026-12-12) --`);
  console.log(
    `   taker fee ${plan.takerFeeBps === null ? "(copied from the live market)" : `${plan.takerFeeBps} bps`}; ` +
      `deviation ${plan.effectiveDeviationBps} bps; max gap ${plan.maxGapBps} bps`,
  );
  console.log(
    `   required insurance fund >= ${requiredFund} ` +
      `(${plan.maxGapBps} bps of ${totalMaxOi} allowed open interest)`,
  );
  console.log(`\n-- wiring calls, made by the admin (${plan.admin}) --`);
  for (const m of plan.live.markets) {
    console.log(
      `   1. configureMarket(${m.id}, ${m.maintenanceMarginBps}, ${m.initialMarginBps}, ` +
        `${m.takerFeeBps}, ${m.maxLeverage}, ${m.maxPositionSize}, ${m.maxOpenInterest}, ${m.maxAccountNotional})`,
    );
    console.log(
      `   2. setInitialMarkPrice(${m.id}, <fresh committee median>)` +
        (plan.initialPrice > 0n ? `  [--initial-price ${plan.initialPrice}]` : ""),
    );
  }
  console.log("   3. grantRole(ORACLE_ROLE, <oracle aggregator>)   -- from the OPS ADMIN (the Safe), not the deployer EOA");
  console.log("   4. grantRole(LIQUIDATOR_ROLE, <liquidation keeper>) -- from the OPS ADMIN");
  console.log("   5. fund the book: depositInsurance(<amount>) before opening the market.");
  console.log("      The insurance fund is the counterparty; with a zero fund every");
  console.log("      winner is capped to zero. coverageRatioBps is 1000 (10% of OI).");
  console.log(`   UNPAUSER_ROLE is granted to ${plan.unpauser} by this script;`);
  console.log("   OPS_ADMIN_ROLE + INSURANCE_MANAGER_ROLE were granted in initialize().");
  console.log("   until 1 and 2 land, openPosition reverts InitialPriceNotSet / PriceZero.");
  console.log("   run the same script with --configure to send 1 and 2 (and any");
  console.log("   --oracle/--liquidator grants) from the admin key.");
  console.log("   The old proxy keeps its ~1,000,000 XOM insurance balance: withdrawInsurance");
  console.log("   needs INSURANCE_MANAGER_ROLE, which no address holds on the old contract.");
}

/**
 * Wire a freshly deployed proxy: markets, initial marks, and optional role
 * grants. With `admin` = the deployer these are ordinary signed calls.
 */
async function configure({ ethers, proxyAddress, signer, plan, oracle, liquidator, unpauser }) {
  if (!signer) fail("--configure needs a signing account");
  const c = new ethers.Contract(proxyAddress, NEW_ABI, signer);
  const sent = [];
  const send = async (label, promise) => {
    const tx = await promise;
    const receipt = await tx.wait(1);
    console.log(`  ${label}: tx ${receipt.hash}`);
    sent.push(receipt.hash);
  };

  // F (T1, approved 2026-12-12): do not activate a market unless the fund can
  // absorb the assumed maximum gap against the full allowed open interest.
  // This is the check that stops a one-sided book from being opened against a
  // fund that one move would exhaust.
  const maxOpenInterest = plan.live.markets.reduce(
    (sum, m) => sum + BigInt(m.maxOpenInterest), 0n,
  );
  const requiredFund = (maxOpenInterest * BigInt(plan.maxGapBps)) / 10_000n;
  const fund = await c.getInsuranceFund();
  if (fund.balance < requiredFund) {
    fail(
      `insurance fund ${fund.balance} is below the ${requiredFund} required for a ` +
        `${plan.maxGapBps} bps gap against the allowed open interest ${maxOpenInterest}. ` +
        `Deposit ${requiredFund - fund.balance} with depositInsurance() first; ` +
        `the market stays inactive until the fund is sized.`,
    );
  }
  console.log(
    `  fund check: ${fund.balance} >= ${requiredFund} ` +
      `(max gap ${plan.maxGapBps} bps of ${maxOpenInterest})`,
  );

  // E (T1): the approved deviation bound. initialize() starts at 500 bps; this
  // is the one call that moves it to the configured value.
  if (plan.maxDeviationBps !== null) {
    const age = await c.maxPriceAge();
    await send(
      `setOracleParams(${age}, ${plan.effectiveDeviationBps})`,
      c.setOracleParams(age, plan.effectiveDeviationBps),
    );
  }

  for (const m of plan.live.markets) {
    await send(
      `configureMarket(${m.name})`,
      c.configureMarket(
        m.id,
        m.maintenanceMarginBps,
        m.initialMarginBps,
        m.takerFeeBps,
        m.maxLeverage,
        m.maxPositionSize,
        m.maxOpenInterest,
        m.maxAccountNotional,
      ),
    );
    if (plan.initialPrice > 0n) {
      await send(
        `setInitialMarkPrice(${m.name})`,
        c.setInitialMarkPrice(m.id, plan.initialPrice),
      );
    }
  }
  // ORACLE_ROLE and LIQUIDATOR_ROLE are administered by OPS_ADMIN_ROLE (the
  // ops Safe), not by ADMIN_ROLE. A deployer-EOA run cannot grant them; print
  // the Safe transactions instead of sending a reverting call.
  const isOpsAdmin = await c.hasRole(await c.OPS_ADMIN_ROLE(), await signer.getAddress());
  if (!isOpsAdmin && (oracle || liquidator)) {
    console.log("\n  signer is not OPS_ADMIN_ROLE; these grants must come from the ops Safe:");
    if (oracle) console.log(`    grantRole(ORACLE_ROLE, ${oracle})`);
    if (liquidator) console.log(`    grantRole(LIQUIDATOR_ROLE, ${liquidator})`);
  } else {
    if (oracle) await send(`grantRole(ORACLE_ROLE, ${oracle})`, c.grantRole(await c.ORACLE_ROLE(), oracle));
    if (liquidator) {
      await send(`grantRole(LIQUIDATOR_ROLE, ${liquidator})`, c.grantRole(await c.LIQUIDATOR_ROLE(), liquidator));
    }
  }
  if (unpauser) {
    await send(
      `grantRole(UNPAUSER_ROLE, ${unpauser})`,
      c.grantRole(await c.UNPAUSER_ROLE(), unpauser),
    );
  }
  return sent;
}

module.exports = {
  EIP170_LIMIT,
  SUCCESSOR_ADMIN,
  COMPROMISED_LEGACY_DEPLOYER,
  MAINNET_CHAIN_ID,
  MANIFEST,
  INTEGRATION,
  PROXY_FQN,
  buildPlan,
  configure,
  deploy,
  deployAccountingLibrary,
  linkedFactory,
  printFollowUps,
  checkAddress,
  fail,
  frontrunGuard,
  parseBps,
  parseAmount,
  reconcileRiskLimits,
  MIN_DEVIATION_BPS,
  MAX_DEVIATION_BPS,
  MAX_FEE_BPS,
  DEFAULT_MAX_GAP_BPS,
};
