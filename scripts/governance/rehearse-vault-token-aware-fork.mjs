#!/usr/bin/env node
/**
 * CSW 2.5 fork rehearsal — token-aware UnifiedFeeVault UUPS upgrade.
 *
 * On a local Anvil fork of OmniCoin L1 (chain 88008):
 *   1. deploy the new UnifiedFeeVault implementation with the existing linked
 *      library addresses;
 *   2. upgrade the live proxy as the timelock (DEFAULT_ADMIN_ROLE) via
 *      upgradeToAndCall(newImpl, "0x"), exactly as a CRITICAL governance
 *      proposal executes;
 *   3. prove storage/roles state is preserved and DEFAULT_ADMIN_ROLE stays
 *      with the timelock;
 *   4. distribute non-XOM USDC and XOM and reconcile every unit: USDC routes
 *      70% ODDAO / 0% staking / 30% protocol (no push to StakingRewardPool),
 *      XOM keeps 70% ODDAO / 20% staking / 10% protocol.
 *
 * SAFETY: fork-only. Refuses any RPC that is not 127.0.0.1 / localhost / ::1.
 * Run:
 *   anvil --fork-url https://rpc.omnicoin.net --port 8551 --chain-id 88008
 *   FORK_RPC=http://127.0.0.1:8551 CONFIRM_FORK=YES node scripts/governance/rehearse-vault-token-aware-fork.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { linkBytecode } from "./deploy-vault-token-aware-impl.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COIN = path.resolve(__dirname, "../..");
const RPC = process.env.FORK_RPC || "http://127.0.0.1:8551";
let rpcHost = "";
try {
  const parsed = new URL(RPC);
  rpcHost = parsed.hostname;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("bad scheme");
} catch {
  throw new Error(`invalid FORK_RPC ${RPC}`);
}
if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(rpcHost)) {
  throw new Error(`refusing non-local RPC ${RPC} (host ${rpcHost}); this rehearsal is fork-only`);
}
if (process.env.CONFIRM_FORK !== "YES") {
  console.log("Set CONFIRM_FORK=YES to run the local fork rehearsal.");
  process.exit(0);
}

const VAULT = "0xf702f60683c5AFd2351d0b0941c0AADEa62015e1";
const TIMELOCK = "0x4f78386cA05E333639151fe0508b21D893CaD222";
const XOM = "0x1eE61487F08F715055358A1F020A86c9E571ED78";
const USDC = "0x81f4072fCca24d373FFCB34c248995DFC6c1219C";
const RICK = "0xEFc0015487b4fF046981bB427553496d14D0873A";
const EXECUTOR = "0x41f874818D98CD00fE655265c5186aFAaF20ed7B";
const EIP170_LIMIT = 24576;
const IMPL_SLOT =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

const ARTIFACT = JSON.parse(
  fs.readFileSync(
    path.join(COIN, "artifacts/contracts/UnifiedFeeVault.sol/UnifiedFeeVault.json"),
    "utf8",
  ),
);

const p = new ethers.JsonRpcProvider(RPC, 88008, { staticNetwork: true });
const log = (m) => console.log(`[vault-fork] ${m}`);
const assert = (cond, msg) => {
  if (!cond) throw new Error(`ASSERT: ${msg}`);
};

async function impersonate(addr) {
  await p.send("anvil_impersonateAccount", [addr]);
  await p.send("anvil_setBalance", [addr, "0x56BC75E2D63100000"]);
  return p.getSigner(addr);
}

function findEvent(vault, receipt, name) {
  for (const l of receipt.logs) {
    try {
      const parsed = vault.interface.parseLog(l);
      if (parsed && parsed.name === name) return parsed;
    } catch {
      /* ignore unrelated logs */
    }
  }
  return undefined;
}

async function main() {
  const block = await p.getBlock("latest");
  log(`fork block ${block.number} ${new Date(block.timestamp * 1000).toISOString()}`);

  const vault = new ethers.Contract(VAULT, ARTIFACT.abi, p);
  const erc20Abi = [
    "function balanceOf(address) view returns (uint256)",
    "function transfer(address,uint256) returns (bool)",
  ];
  const xom = new ethers.Contract(XOM, erc20Abi, p);
  const usdc = new ethers.Contract(USDC, erc20Abi, p);

  const dar = await vault.DEFAULT_ADMIN_ROLE();
  const BRIDGE_ROLE = await vault.BRIDGE_ROLE();
  const ADMIN_ROLE = await vault.ADMIN_ROLE();
  const timelockIsAdminBefore = await vault.hasRole(dar, TIMELOCK);
  const timelockBridgeBefore = await vault.hasRole(BRIDGE_ROLE, TIMELOCK);
  const timelockAdminRoleBefore = await vault.hasRole(ADMIN_ROLE, TIMELOCK);
  const xomToken = await vault.xomToken();
  const stakingPool = await vault.stakingPool();
  const protocolTreasury = await vault.protocolTreasury();
  const trustedForwarderBefore = await vault.trustedForwarder();
  const pausedBefore = await vault.paused();
  const ossifiedBefore = await vault.isOssified();
  const pendingXomBefore = await vault.pendingBridge(XOM);
  const pendingUsdcBefore = await vault.pendingBridge(USDC);
  const claimsXomBefore = await vault.totalPendingClaims(XOM);
  const claimsUsdcBefore = await vault.totalPendingClaims(USDC);
  const currentImpl = ethers.getAddress(
    `0x${(await p.getStorage(VAULT, IMPL_SLOT)).slice(-40)}`,
  );

  log(`current implementation ${currentImpl}`);
  log(`xomToken ${xomToken} stakingPool ${stakingPool} protocolTreasury ${protocolTreasury}`);
  log(`timelock DEFAULT_ADMIN=${timelockIsAdminBefore} BRIDGE=${timelockBridgeBefore} ADMIN=${timelockAdminRoleBefore}`);
  log(`paused=${pausedBefore} ossified=${ossifiedBefore}`);
  log(`trustedForwarder ${trustedForwarderBefore}`);
  log(`pendingBridge(XOM)=${pendingXomBefore} pendingBridge(USDC)=${pendingUsdcBefore}`);

  assert(timelockIsAdminBefore, "timelock does not hold DEFAULT_ADMIN_ROLE on fork");
  assert(xomToken.toLowerCase() === XOM.toLowerCase(), "xomToken mismatch");
  assert(!pausedBefore && !ossifiedBefore, "vault paused or ossified on fork");

  const linkedCreation = linkBytecode(ARTIFACT.bytecode, ARTIFACT.linkReferences);
  const linkedRuntime = linkBytecode(ARTIFACT.deployedBytecode, ARTIFACT.deployedLinkReferences);
  const runtimeBytes = (linkedRuntime.length - 2) / 2;
  log(`linked implementation runtime ${runtimeBytes} bytes (limit ${EIP170_LIMIT})`);
  assert(runtimeBytes > 0 && runtimeBytes <= EIP170_LIMIT, "EIP-170 size violation");

  // 1. Deploy new implementation from the executor gas address (fork only).
  const executor = await impersonate(EXECUTOR);
  const factory = new ethers.ContractFactory(ARTIFACT.abi, linkedCreation, executor);
  // UnifiedFeeVault stores the ERC-2771 trusted forwarder as an immutable in
  // the implementation bytecode; the new implementation must keep the live
  // forwarder or meta-tx callers break.
  const impl = await factory.deploy(trustedForwarderBefore, { gasLimit: 15_000_000 });
  const deployTx = impl.deploymentTransaction();
  const deployRc = await deployTx.wait();
  assert(deployRc !== null && deployRc.status === 1, "implementation deploy reverted");
  const implAddr = await impl.getAddress();
  const implCode = await p.getCode(implAddr);
  assert((implCode.length - 2) / 2 === runtimeBytes, "deployed implementation size mismatch");
  log(`new implementation deployed ${implAddr} tx ${deployTx.hash}`);

  // 2. Upgrade the proxy as the timelock (the governance executor path).
  const timelock = await impersonate(TIMELOCK);
  const writeVault = vault.connect(timelock);
  const upgradeTx = await writeVault.upgradeToAndCall(implAddr, "0x", {
    gasLimit: 15_000_000,
  });
  const upgradeRc = await upgradeTx.wait();
  assert(upgradeRc !== null && upgradeRc.status === 1, "upgradeToAndCall reverted");
  log(`upgradeToAndCall executed from timelock tx ${upgradeTx.hash}`);

  // 3. Post-upgrade state + role checks.
  const liveImplSlot = await p.send("eth_getStorageAt", [VAULT, IMPL_SLOT, "latest"]);
  const liveImpl = ethers.getAddress(`0x${liveImplSlot.slice(-40)}`);
  assert(liveImpl.toLowerCase() === implAddr.toLowerCase(), "ERC-1967 implementation slot mismatch");
  assert((await vault.hasRole(dar, TIMELOCK)) === true, "timelock lost DEFAULT_ADMIN_ROLE");
  assert((await vault.hasRole(BRIDGE_ROLE, TIMELOCK)) === timelockBridgeBefore, "BRIDGE_ROLE changed");
  assert((await vault.hasRole(ADMIN_ROLE, TIMELOCK)) === timelockAdminRoleBefore, "ADMIN_ROLE changed");
  assert((await vault.paused()) === false, "vault became paused");
  assert((await vault.isOssified()) === false, "vault became ossified");
  assert((await vault.xomToken()).toLowerCase() === xomToken.toLowerCase(), "xomToken changed");
  assert(
    (await vault.trustedForwarder()).toLowerCase() === trustedForwarderBefore.toLowerCase(),
    "trustedForwarder changed",
  );
  assert((await vault.stakingPool()).toLowerCase() === stakingPool.toLowerCase(), "stakingPool changed");
  assert(
    (await vault.protocolTreasury()).toLowerCase() === protocolTreasury.toLowerCase(),
    "protocolTreasury changed",
  );
  assert((await vault.pendingBridge(XOM)) === pendingXomBefore, "pendingBridge(XOM) changed");
  assert((await vault.pendingBridge(USDC)) === pendingUsdcBefore, "pendingBridge(USDC) changed");
  assert((await vault.totalPendingClaims(XOM)) === claimsXomBefore, "totalPendingClaims(XOM) changed");
  assert((await vault.totalPendingClaims(USDC)) === claimsUsdcBefore, "totalPendingClaims(USDC) changed");
  log(`post-upgrade implementation ${liveImpl}; state and roles preserved`);

  // 4. Non-XOM routing: USDC -> 70% ODDAO / 0% staking / 30% protocol.
  const rick = await impersonate(RICK);
  const usdcFunding = 100_000_000n; // 100 USDC (6 decimals)
  const rickUsdc = await usdc.balanceOf(RICK);
  assert(rickUsdc >= usdcFunding, `rick USDC ${rickUsdc} < ${usdcFunding} on fork`);
  const fundTx = await usdc.connect(rick).transfer(VAULT, usdcFunding, { gasLimit: 200_000 });
  await fundTx.wait();

  const vaultUsdcBefore = await usdc.balanceOf(VAULT);
  const stakingUsdcBefore = await usdc.balanceOf(stakingPool);
  const protocolUsdcBefore = await usdc.balanceOf(protocolTreasury);
  const pendingUsdcPre = await vault.pendingBridge(USDC);
  const claimsUsdcPre = await vault.totalPendingClaims(USDC);
  const distributableUsdc = vaultUsdcBefore - pendingUsdcPre - claimsUsdcPre;
  assert(distributableUsdc > 0n, "no distributable USDC");

  const usdcTx = await vault.connect(rick).distribute(USDC, { gasLimit: 1_000_000 });
  const usdcRc = await usdcTx.wait();
  assert(usdcRc !== null && usdcRc.status === 1, "distribute(USDC) reverted");
  const usdcEvt = findEvent(vault, usdcRc, "FeesDistributed");
  assert(usdcEvt !== undefined, "FeesDistributed event missing for USDC");

  const oddaoUsdc = (distributableUsdc * 7000n) / 10000n;
  const stakingUsdc = (distributableUsdc * 2000n) / 10000n;
  const protocolUsdc = distributableUsdc - oddaoUsdc - stakingUsdc;
  const stakingUsdcAfter = await usdc.balanceOf(stakingPool);
  const protocolUsdcAfter = await usdc.balanceOf(protocolTreasury);
  const vaultUsdcAfter = await usdc.balanceOf(VAULT);

  assert(usdcEvt.args[0].toLowerCase() === USDC.toLowerCase(), "USDC event token");
  assert(usdcEvt.args[1] === oddaoUsdc, "USDC oddaoShare");
  assert(usdcEvt.args[2] === 0n, "USDC event stakingShare must be 0");
  assert(usdcEvt.args[3] === stakingUsdc + protocolUsdc, "USDC event protocolShare");
  assert(stakingUsdcAfter === stakingUsdcBefore, "USDC was pushed to StakingRewardPool");
  assert(protocolUsdcAfter - protocolUsdcBefore === stakingUsdc + protocolUsdc, "USDC protocol delta");
  assert(vaultUsdcAfter === vaultUsdcBefore - (stakingUsdc + protocolUsdc), "USDC vault delta");
  assert((await vault.pendingBridge(USDC)) === pendingUsdcPre + oddaoUsdc, "USDC pendingBridge delta");
  log(
    `USDC distributable=${distributableUsdc} oddao+=${oddaoUsdc} stakingPool+=0 ` +
      `protocolTreasury+=${stakingUsdc + protocolUsdc} (20% slice ${stakingUsdc} + 10% ${protocolUsdc})`,
  );

  // 5. XOM routing: unchanged 70% ODDAO / 20% staking / 10% protocol.
  const vaultXomBefore = await xom.balanceOf(VAULT);
  const stakingXomBefore = await xom.balanceOf(stakingPool);
  const protocolXomBefore = await xom.balanceOf(protocolTreasury);
  const pendingXomPre = await vault.pendingBridge(XOM);
  const claimsXomPre = await vault.totalPendingClaims(XOM);
  const distributableXom = vaultXomBefore - pendingXomPre - claimsXomPre;
  assert(distributableXom >= 10n, `XOM distributable too small: ${distributableXom}`);

  const xomTx = await vault.connect(rick).distribute(XOM, { gasLimit: 1_000_000 });
  const xomRc = await xomTx.wait();
  assert(xomRc !== null && xomRc.status === 1, "distribute(XOM) reverted");
  const xomEvt = findEvent(vault, xomRc, "FeesDistributed");
  assert(xomEvt !== undefined, "FeesDistributed event missing for XOM");

  const oddaoXom = (distributableXom * 7000n) / 10000n;
  const stakingXom = (distributableXom * 2000n) / 10000n;
  const protocolXom = distributableXom - oddaoXom - stakingXom;
  const stakingXomAfter = await xom.balanceOf(stakingPool);
  const protocolXomAfter = await xom.balanceOf(protocolTreasury);

  assert(xomEvt.args[1] === oddaoXom, "XOM oddaoShare");
  assert(xomEvt.args[2] === stakingXom, "XOM stakingShare");
  assert(xomEvt.args[3] === protocolXom, "XOM protocolShare");
  assert(stakingXomAfter - stakingXomBefore === stakingXom, "XOM staking delta");
  assert(protocolXomAfter - protocolXomBefore === protocolXom, "XOM protocol delta");
  assert((await vault.pendingBridge(XOM)) === pendingXomPre + oddaoXom, "XOM pendingBridge delta");
  log(
    `XOM distributable=${distributableXom} oddao+=${oddaoXom} stakingPool+=${stakingXom} ` +
      `protocolTreasury+=${protocolXom} (unchanged 70/20/10)`,
  );

  log("FORK REHEARSAL PASSED — nothing was sent to mainnet");
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
