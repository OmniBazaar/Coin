"use strict";
/**
 * Shared deployment logic for the PerpetualSettlement replacement (v2).
 *
 * Shape: UUPS implementation + ERC1967 proxy, initialized with the LIVE
 * mainnet parameters read on chain at execution time, `admin` = the successor
 * deployer (Pioneer phase), `pauser` = the EmergencyGuardian (pause-only),
 * `unpauser` = the 3-of-5 Safe (delayed unpause). Both are passed on the
 * command line; UNPAUSER_ROLE is granted right after the proxy is created
 * because `initialize` is fixed at 10 arguments.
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
const { execSync } = require("node:child_process");

/** EIP-170 deployed-code ceiling (the chain's genesis sets no override). */
const EIP170_LIMIT = 24576;

/** The only key permitted to sign a mainnet deploy (Pioneer-phase deployer). */
const EXPECTED_DEPLOYER = "0x021868f2E3D49C059EF52B539AAa933B437e0321";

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
  "function getMarketCount() view returns (uint256)",
  "function marketList(uint256) view returns (bytes32)",
  "function markets(bytes32) view returns (string name, address token, uint256 maintenanceMarginBps, uint256 initialMarginBps, uint256 takerFeeBps, uint256 makerFeeBps, uint256 maxLeverage, uint256 maxPositionSize, bool active)",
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
  "function ORACLE_ROLE() view returns (bytes32)",
  "function LIQUIDATOR_ROLE() view returns (bytes32)",
  "function INSURANCE_MANAGER_ROLE() view returns (bytes32)",
  "function totalTraderCollateral() view returns (uint256)",
  "function totalBondEscrowed() view returns (uint256)",
  "function totalOpenInterest() view returns (uint256)",
  "function coverageRatioBps() view returns (uint256)",
];

function fail(message) {
  throw new Error(message);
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
    params.markets.push({
      id,
      name: m.name,
      token: m.token,
      maintenanceMarginBps: m.maintenanceMarginBps,
      initialMarginBps: m.initialMarginBps,
      takerFeeBps: m.takerFeeBps,
      maxLeverage: m.maxLeverage,
      maxPositionSize: m.maxPositionSize,
      // The old contract had no OI/account caps. Start both at the per-position
      // cap; governance can raise them through updateMarket after the fund is
      // seeded. This is printed by the dry run.
      maxOpenInterest: m.maxPositionSize,
      maxAccountNotional: m.maxPositionSize,
    });
  }
  return params;
}

/**
 * Assemble everything a deploy needs. Pure reads; no transaction is built.
 */
async function buildPlan(ethers, { provider, pauser, unpauser, admin, initialPrice, artifact }) {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  const integrationSource = fs.readFileSync(INTEGRATION, "utf8");

  const integration = {
    perpsCommitteeVerifier: checkAddress(
      ethers, "PerpsCommitteeVerifier", readIntegrationAddress(integrationSource, "PerpsCommitteeVerifier"),
    ),
    forwarder: checkAddress(ethers, "OmniForwarder", readIntegrationAddress(integrationSource, "OmniForwarder")),
  };

  const c = manifest.contracts;
  const adminAddress = admin === undefined || admin === null
    ? checkAddress(ethers, "admin (successor deployer)", SUCCESSOR_ADMIN)
    : checkAddress(ethers, "admin", admin);
  const liveProxy = checkAddress(ethers, "live PerpetualSettlement", c.PerpetualSettlement);
  const pauserAddress = checkAddress(ethers, "pauser", pauser);
  if (pauserAddress === ethers.ZeroAddress) fail("pauser must not be the zero address");
  const unpauserAddress = checkAddress(ethers, "unpauser", unpauser);
  if (unpauserAddress === ethers.ZeroAddress) fail("unpauser must not be the zero address");

  const live = await readLiveParams(ethers, provider, liveProxy, integration);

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
  ];

  let anchor = 0n;
  if (initialPrice !== undefined && initialPrice !== null && String(initialPrice) !== "") {
    anchor = BigInt(initialPrice);
    if (anchor <= 0n) fail("--initial-price must be > 0");
  }

  return {
    manifest, integration, live, liveProxy,
    admin: adminAddress, pauser: pauserAddress, unpauser: unpauserAddress,
    initArgs, size, artifact, initialPrice: anchor,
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
  if (reads.collateralToken.toLowerCase() !== plan.live.collateralToken.toLowerCase()) {
    fail("collateralToken read-back mismatch");
  }
  if (reads.paused) fail("fresh proxy reports paused");

  // Provenance from the deployed artifact and the running code, not from the
  // source tree (T5.7). Source commit is the Coin repo's HEAD at build time.
  let sourceCommit = "unknown";
  try {
    sourceCommit = execSync("git rev-parse HEAD", { cwd: path.join(__dirname, "..", "..") })
      .toString().trim();
  } catch {
    /* leave "unknown" when git is unavailable */
  }
  const deployedCode = await provider.getCode(implAddress);
  const provenance = {
    sourceCommit,
    solc: "0.8.24",
    optimizerRuns: 1,
    viaIR: true,
    evmVersion: "paris",
    bytecodeHash: "none",
    implementationBytecodeKeccak: ethers.keccak256(deployedCode),
    library: lib.address,
    builtAt: new Date().toISOString(),
  };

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
  console.log("   3. grantRole(ORACLE_ROLE, <oracle aggregator>)");
  console.log("   4. grantRole(LIQUIDATOR_ROLE, <liquidation keeper>)");
  console.log("   5. fund the book: depositInsurance(<amount>) before opening the market.");
  console.log("      The insurance fund is the counterparty; with a zero fund every");
  console.log("      winner is capped to zero. coverageRatioBps is 1000 (10% of OI).");
  console.log(`   UNPAUSER_ROLE is already granted to ${plan.unpauser} by this script.`);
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
  if (oracle) await send(`grantRole(ORACLE_ROLE, ${oracle})`, c.grantRole(await c.ORACLE_ROLE(), oracle));
  if (liquidator) {
    await send(`grantRole(LIQUIDATOR_ROLE, ${liquidator})`, c.grantRole(await c.LIQUIDATOR_ROLE(), liquidator));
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
  EXPECTED_DEPLOYER,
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
};
