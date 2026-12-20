#!/usr/bin/env node
/**
 * Critical governance proposal for the UnifiedFeeVault token-aware UUPS upgrade
 * (CSW 2.5).
 *
 * Action (one CRITICAL action on OmniGovernance, 7-day timelock):
 *   UnifiedFeeVault.upgradeToAndCall(<newImplementation>, "0x")
 * The timelock is DEFAULT_ADMIN_ROLE on the vault, so the proposal executes as
 * a normal governance action after the vote + 7-day timelock. No initializer is
 * called; the new implementation is storage-layout compatible. DEFAULT_ADMIN_ROLE
 * stays with the timelock before and after the upgrade.
 *
 * SAFETY: dry-run by default; requires --execute to send. The proposal is
 * created with the treasury key selected by DERIVED ADDRESS (never filename).
 *
 * Usage (founder laptop, PowerShell, from C:\Users\rickc\ob-keys):
 *   node propose-vault-token-aware-upgrade.mjs --impl <newImplementationAddress>
 *   node propose-vault-token-aware-upgrade.mjs --impl <newImplementationAddress> --execute
 */
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const RPC_URL = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const GOVERNOR = "0xa812904860c615FeCE377F17F87670EcA0E0899c";
const TIMELOCK = "0x4f78386cA05E333639151fe0508b21D893CaD222";
const TREASURY = "0x5169ce023c76f516710395BDad053d935C054aa2";
const VAULT = "0xf702f60683c5AFd2351d0b0941c0AADEa62015e1";
const EXPECTED_CURRENT_IMPL = "0xcbC4Ea2A3f1DcE8bA4250Fe1b63BEdf10B1B3C98";
const CANONICAL_TRUSTED_FORWARDER = "0xaF8c638b69A61e28617e0C71178D4910aB4e83E5";
// Runtime codehash of the exact deployed implementation 0x7c6929dE2A508c88d1b81542260855Ab1B113E55
// (tx 0xbc7eff30ba2f5cd221676816c3abf699d45a7fcc64eed6824481e47fffc211c5, block 3944279).
// Includes the constructor-set Solidity immutables (canonical trustedForwarder
// 0xaF8c…83E5 and the implementation's own address). The linked artifact
// runtime with those immutable slots zeroed is 0x539ee28f…c2b7.
const EXPECTED_IMPL_CODEHASH =
  "0x4feaaa2941d962047378f436142c6d330bb12072aba3bbccc7f48d942415df17";

const CRITICAL = 1;

const GOVERNOR_ABI = [
  "function propose(uint8 proposalType, address[] targets, uint256[] values, bytes[] calldatas, string description) returns (uint256)",
  "function proposalCount() view returns (uint256)",
];
const VAULT_ABI = [
  "function DEFAULT_ADMIN_ROLE() view returns (bytes32)",
  "function hasRole(bytes32,address) view returns (bool)",
  "function xomToken() view returns (address)",
  "function stakingPool() view returns (address)",
  "function protocolTreasury() view returns (address)",
  "function paused() view returns (bool)",
  "function isOssified() view returns (bool)",
  "function trustedForwarder() view returns (address)",
  "function pendingBridge(address) view returns (uint256)",
  "function totalPendingClaims(address) view returns (uint256)",
  "function upgradeToAndCall(address newImplementation, bytes data) payable",
];

function log(m) {
  console.log(`[vault-upgrade] ${m}`);
}
function assert(cond, msg) {
  if (!cond) throw new Error(`STOP: ${msg}`);
}
function parseArgs() {
  const argv = process.argv.slice(2);
  const implIdx = argv.indexOf("--impl");
  const impl =
    implIdx >= 0
      ? argv[implIdx + 1]
      : argv.find((a) => a.startsWith("--impl="))?.slice(7);
  const keyDirIdx = argv.indexOf("--key-dir");
  const keyDir =
    keyDirIdx >= 0
      ? argv[keyDirIdx + 1]
      : argv.find((a) => a.startsWith("--key-dir="))?.slice(10) ?? process.cwd();
  return { impl: String(impl || ""), execute: argv.includes("--execute"), keyDir };
}
function keyByAddress(keyDir, wanted) {
  for (const name of fs.readdirSync(keyDir)) {
    if (!name.toLowerCase().endsWith(".pk")) continue;
    const raw = fs
      .readFileSync(path.join(keyDir, name), "utf8")
      .trim()
      .replace(/^["']|["']$/g, "");
    const hex = raw.startsWith("0x") ? raw : `0x${raw}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) continue;
    const wallet = new ethers.Wallet(hex);
    if (wallet.address.toLowerCase() === wanted.toLowerCase()) {
      return { wallet, file: name };
    }
  }
  throw new Error(`no .pk in ${keyDir} derives ${wanted}`);
}

async function main() {
  const { impl, execute, keyDir } = parseArgs();
  assert(ethers.isAddress(impl), `--impl must be a valid address, got "${impl}"`);
  const implAddr = ethers.getAddress(impl);
  const provider = new ethers.JsonRpcProvider(RPC_URL, 88008);
  const network = await provider.getNetwork();
  assert(Number(network.chainId) === 88008, `wrong chain ${network.chainId}`);

  const vault = new ethers.Contract(VAULT, VAULT_ABI, provider);
  const dar = await vault.DEFAULT_ADMIN_ROLE();
  const timelockAdmin = await vault.hasRole(dar, TIMELOCK);
  const xomToken = await vault.xomToken();
  const stakingPool = await vault.stakingPool();
  const protocolTreasury = await vault.protocolTreasury();
  const paused = await vault.paused();
  const ossified = await vault.isOssified();
  const trustedForwarder = await vault.trustedForwarder();
  const implCode = await provider.getCode(implAddr);
  const implSize = (implCode.length - 2) / 2;
  const implCodeHash = ethers.keccak256(implCode);
  const slot = await provider.getStorage(
    VAULT,
    "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",
  );
  const currentImpl = ethers.getAddress(`0x${slot.slice(-40)}`);
  const pendingXom = await vault.pendingBridge(xomToken);
  const pendingClaimsXom = await vault.totalPendingClaims(xomToken);

  log(`vault ${VAULT}`);
  log(`current implementation ${currentImpl}`);
  log(`proposed implementation ${implAddr} (code ${implSize} bytes)`);
  log(`DEFAULT_ADMIN_ROLE ${dar}`);
  log(`timelock holds DEFAULT_ADMIN_ROLE ${timelockAdmin}`);
  log(`xomToken ${xomToken} stakingPool ${stakingPool} protocolTreasury ${protocolTreasury}`);
  log(`paused ${paused} ossified ${ossified} trustedForwarder ${trustedForwarder}`);
  log(`impl codehash ${implCodeHash} (expected ${EXPECTED_IMPL_CODEHASH})`);
  log(`pendingBridge(XOM) ${pendingXom.toString()} totalPendingClaims(XOM) ${pendingClaimsXom.toString()}`);

  assert(
    currentImpl.toLowerCase() === EXPECTED_CURRENT_IMPL.toLowerCase(),
    `current implementation ${currentImpl} != expected ${EXPECTED_CURRENT_IMPL}`,
  );
  assert(
    trustedForwarder.toLowerCase() === CANONICAL_TRUSTED_FORWARDER.toLowerCase(),
    `vault trustedForwarder ${trustedForwarder} != canonical ${CANONICAL_TRUSTED_FORWARDER}`,
  );
  assert(
    implCodeHash === EXPECTED_IMPL_CODEHASH,
    `implementation codehash ${implCodeHash} != expected deployed ${EXPECTED_IMPL_CODEHASH}`,
  );
  const implVault = new ethers.Contract(implAddr, ["function trustedForwarder() view returns (address)"], provider);
  const implForwarder = await implVault.trustedForwarder();
  log(`implementation trustedForwarder ${implForwarder}`);
  assert(
    implForwarder.toLowerCase() === CANONICAL_TRUSTED_FORWARDER.toLowerCase(),
    `implementation trustedForwarder ${implForwarder} != canonical ${CANONICAL_TRUSTED_FORWARDER}`,
  );
  assert(timelockAdmin, "timelock is not DEFAULT_ADMIN_ROLE on UnifiedFeeVault");
  assert(!paused, "vault is paused");
  assert(!ossified, "vault is ossified — upgrades are permanently off");
  assert(xomToken !== ethers.ZeroAddress, "xomToken is not configured");
  assert(implSize > 0 && implSize <= 24576, `implementation code size ${implSize} invalid for EIP-170`);
  assert(implAddr.toLowerCase() !== currentImpl.toLowerCase(), "implementation is already live");

  const iface = new ethers.Interface(VAULT_ABI);
  const calldata = iface.encodeFunctionData("upgradeToAndCall", [implAddr, "0x"]);
  const description =
    "Liquidity v2 (2.5 token-aware fee vault): upgrade UnifiedFeeVault " +
    `${VAULT} implementation ${currentImpl} -> ${implAddr} via upgradeToAndCall(impl, "0x"). ` +
    "Non-XOM fee tokens route the 20% staking slice to the protocol treasury (70% ODDAO / 0% staking / 30% protocol) " +
    "so non-XOM tokens are never pushed into StakingRewardPool; XOM routing is unchanged (70/20/10). " +
    "No initializer, no role change, no pause; DEFAULT_ADMIN_ROLE remains the timelock. " +
    "Storage layout unchanged; critical 7-day timelock.";

  log(`proposalType CRITICAL(1)`);
  log(`action 1: target=${VAULT} value=0 calldata=${calldata}`);
  log(`description: ${description}`);

  const governor = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, provider);
  const proposeData = governor.interface.encodeFunctionData("propose", [
    CRITICAL,
    [VAULT],
    [0n],
    [calldata],
    description,
  ]);
  const returned = await provider.call({ from: TREASURY, to: GOVERNOR, data: proposeData });
  const nextId = BigInt(returned);
  log(`governor dry-run passed; proposal would be id ${nextId.toString()}`);

  if (!execute) {
    log("DRY RUN — nothing sent. Add --execute from the founder laptop (treasury key) after CSW approval.");
    return;
  }

  const { wallet, file } = keyByAddress(keyDir, TREASURY);
  log(`signing with treasury key matched by derived address from file ${file}`);
  const signer = wallet.connect(provider);
  const tx = await signer.sendTransaction({
    to: GOVERNOR,
    data: proposeData,
    gasPrice: 2n,
    gasLimit: 3_000_000,
  });
  log(`proposal tx sent ${tx.hash}`);
  const receipt = await tx.wait();
  assert(receipt !== null && receipt.status === 1, "proposal transaction reverted");
  const count = await governor.proposalCount();
  log(`proposal created: id ${count.toString()} block ${receipt.blockNumber} tx ${tx.hash}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
