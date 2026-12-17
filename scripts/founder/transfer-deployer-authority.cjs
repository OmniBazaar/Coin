#!/usr/bin/env node
/**
 * Remove the compromised deployer EOA's remaining authority from LIVE contracts
 * on OmniCoin, Ethereum, Avalanche, Polygon, Base, Arbitrum, BSC and COTI, and
 * hand it to the cold successor `0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e`.
 *
 * Usage (Windows PowerShell, from C:\Users\rickc\ob-keys; ethers installed):
 *   node .\transfer-deployer-authority.cjs                 # dry run, all chains
 *   node .\transfer-deployer-authority.cjs --chain 137     # dry run, one chain
 *   node .\transfer-deployer-authority.cjs --chain all --execute
 *   node .\transfer-deployer-authority.cjs --deployer-key-dir "C:\path\to\backup" --execute
 *
 * Key files are selected BY DERIVED ADDRESS, never by name; no key is printed.
 * The script is resume-safe (skips work already done), simulates every call
 * before sending, refuses to start a chain unless both keys resolve and the
 * successor can cover the gas/funding shortfall, and verifies every result
 * on chain after sending.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { ethers } = require("ethers");

const DEPLOYER = "0x021868f2E3D49C059EF52B539AAa933B437e0321";
const SUCCESSOR = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";
const ZERO = "0x0000000000000000000000000000000000000000";
const ZERO_ROLE = "0x" + "00".repeat(32);

const CHAINS = {
  88008: { name: "omnicoin", rpc: "https://rpc.omnicoin.net", maxFeeCap: 100n },
  1: { name: "ethereum", rpc: "https://ethereum-rpc.publicnode.com" },
  43114: { name: "avalanche", rpc: "https://avalanche-c-chain-rpc.publicnode.com", fallbackRpc: "https://api.avax.network/ext/bc/C/rpc" },
  137: { name: "polygon", rpc: "https://polygon-bor-rpc.publicnode.com", minPriorityFee: 25_000_000_000n },
  8453: { name: "base", rpc: "https://base-rpc.publicnode.com" },
  42161: { name: "arbitrum", rpc: "https://arbitrum-one-rpc.publicnode.com", fallbackRpc: "https://arb1.arbitrum.io/rpc" },
  56: { name: "bsc", rpc: "https://bsc-rpc.publicnode.com", fallbackRpc: "https://bsc-dataseed.binance.org", legacy: true },
  2632500: { name: "coti", rpc: "https://mainnet.coti.io/rpc" },
};

const D = "0x021868f2e3d49c059ef52b539aaa933b437e0321";

const ACTIONS = [
  // ───────────────────────────── OmniCoin L1 (88008) ─────────────────────────
  { chain: 88008, name: "OmniRegistration roles", address: "0x2b05cba7740ee483f6151fa40cf5d48c45a1ad88", kind: "renounceOnly", roles: ["PROVISIONER_ROLE", "VALIDATOR_ROLE", "KYC_ATTESTOR_ROLE"] },
  { chain: 88008, name: "ValidatorActivityLedger role", address: "0xd87a8673f95a2ed17e13ade4d4f88ce73b0a439e", kind: "renounceOnly", roles: ["RECORDER_ROLE"] },
  { chain: 88008, name: "Old OmniAttestationGateway ownership", address: "0x633ae1a137a658818513f16a5c041ac20a1862ee", kind: "ownable2step" },
  { chain: 88008, name: "HypXomCollateralRouter ownership", address: "0x3591a63d34cf14986b438e100043bf3c170bccfd", kind: "ownable1" },
  { chain: 88008, name: "HypXomCollateralRouter ProxyAdmin", address: "0xf9a339259400d5432206e7bed29268b8169c12b9", kind: "ownable1" },
  { chain: 88008, name: "POLManager roles", address: "0x7a2fe2d9ecfa1d1b753d8ae46dcad84933359c75", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE", "GOVERNANCE_ROLE", "GUARDIAN_ROLE"] },
  { chain: 88008, name: "Untracked contract holding 2,301.5 XOM (roles)", address: "0x84e6effd385320be911a07c7737df8024a449111", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE", "GOVERNANCE_ROLE", "GUARDIAN_ROLE"] },
  { chain: 88008, name: "Bootstrap_Old_RedTeamCampaign admin", address: "0x6b96a83655040ab3c315195c3cb0cabad42c981b", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE"] },
  { chain: 88008, name: "EscrowV2 2026-11-11 superseded", address: "0x239d66026a45f5780003b96c44903f773fe3356e", kind: "escrowAdmin" },
  { chain: 88008, name: "EscrowV2 2026-11-09 superseded", address: "0x311e88d98ab1b9f140f28b657a86b78e671c5fc7", kind: "escrowAdmin" },
  { chain: 88008, name: "EscrowV2 2026-10-19 superseded", address: "0x07ae62cffe705e004babdece2a336b0f548f230b", kind: "escrowAdmin" },
  { chain: 88008, name: "EscrowV2 2026-10-21 superseded", address: "0x4602efbd8ce41c12aaacf2fe69cf5d7e634fa84d", kind: "escrowAdmin" },

  // ───────────────────────────── Ethereum mainnet (1) ─────────────────────────
  { chain: 1, name: "XOMOft ownership", address: "0x2e37f5a6d09d575e287a742062dafeeb1a0721a2", kind: "ownable2step" },
  { chain: 1, name: "DEXSettlement ownership", address: "0xf144f7329284b35c0fa80815ff8b97672d896c17", kind: "ownable2step" },
  { chain: 1, name: "VolumeDiscountOracle ownership", address: "0x39cb04e2be89539d848084bc06690a20a2cf1207", kind: "ownable2step" },
  { chain: 1, name: "OmniFeeRouter ownership", address: "0xf26a5828b2d9c2a23e9b03ed6322991ef3c22c0d", kind: "ownable2step" },
  { chain: 1, name: "OverflowOFTReceiver ownership", address: "0x4f49eaba5bd7b3317e21e2ff5d99d9bf570d76fa", kind: "ownable2step" },
  { chain: 1, name: "LiquidityOverflowPoolPermissionless roles", address: "0x4f1cbe46d42e2f880ae1ae8c091c9ba365bc0b33", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE", "POOL_MANAGER_ROLE"] },
  { chain: 1, name: "OmniTimelockController roles", address: "0x95e461f65157d7b1504b6c7901aeb01f34f29dcf", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE", "PROPOSER_ROLE", "CANCELLER_ROLE"] },
  { chain: 1, name: "EscrowV2 superseded admin", address: "0x3ccfd81f8c12eacaeb42d12be745b7503a95d4fe", kind: "escrowAdmin" },
  { chain: 1, name: "DEXSettlement_Old_PreVT04 ownership (legacy)", address: "0x218d21ac7d25136dc16b1dada608bd2b964e517f", kind: "ownable2step", legacy: true },
  { chain: 1, name: "Old OmniBazaarResolver ownership (dereferenced)", address: "0xe55b5be90960558663179d2f74b797a834ce0b92", kind: "ownable2step", legacy: true },

  // ───────────────────────────── Avalanche C-Chain (43114) ────────────────────
  { chain: 43114, name: "EscrowV2 admin", address: "0xbc657ff4a6e27b3abb8cb5afa6a659a45ceb6ed1", kind: "escrowAdmin" },
  { chain: 43114, name: "XOMCanonical ownership", address: "0xd6755530435f670778168cdb5927a5a9280b455a", kind: "ownable2step" },
  { chain: 43114, name: "XOMOftAdapter ownership", address: "0x7320c95a79698af70c64a9cc1b2c37f10657ccd7", kind: "ownable2step" },
  { chain: 43114, name: "BridgedXOM ownership", address: "0xaf72f6caf76775daeabaf5c82ce05d97359c8fa1", kind: "ownable1" },
  { chain: 43114, name: "OmniFeeRouter ownership", address: "0x355b2bce27dabda0104e50f4e9da9c23f673645c", kind: "ownable2step" },
  { chain: 43114, name: "OverflowOFTSender ownership", address: "0xc59029fb6fa509624a958734c4b2f3d006922bcb", kind: "ownable2step" },
  { chain: 43114, name: "EscrowV2 2026-11-11 superseded admin", address: "0xbf1d20e78b81a92398dac980c8f9ccff84994aaf", kind: "escrowAdmin" },
  { chain: 43114, name: "EscrowV2 superseded admin", address: "0xba8d788606dfc0a8f4cd692f65a59bae2c587e22", kind: "escrowAdmin" },
  { chain: 43114, name: "XOMCanonical_Old ownership (legacy)", address: "0x43401c7bf0d397d206f3b5df894a719116d58e2e", kind: "ownable2step", legacy: true },
  { chain: 43114, name: "XOMOftAdapter_Old ownership (legacy)", address: "0xc7d3628b980d486ea758152e83060c6c12f5e7b4", kind: "ownable2step", legacy: true },
  { chain: 43114, name: "XOMOftAdapter_Old_XOMCanonical ownership (legacy)", address: "0xd679319e20cd10af685bf105f24b2cd810f8f7b8", kind: "ownable2step", legacy: true },

  // ───────────────────────────── Polygon (137) ────────────────────────────────
  { chain: 137, name: "EscrowV2 admin", address: "0x1f57034c41b330014c6560056833b2f9c9cdce51", kind: "escrowAdmin" },
  { chain: 137, name: "XOMOft ownership", address: "0x4aa156f02bd5edd0c1ed2719e525998b4ba8fa17", kind: "ownable2step" },
  { chain: 137, name: "DEXSettlement ownership", address: "0xf701f221cbc7601e9aedd822da44217b0e53e8ee", kind: "ownable2step" },
  { chain: 137, name: "VolumeDiscountOracle ownership", address: "0xb8da2f2d2ceea489dbc70acadc89ad5e6e0329c3", kind: "ownable2step" },
  { chain: 137, name: "OmniFeeRouter ownership", address: "0x218d21ac7d25136dc16b1dada608bd2b964e517f", kind: "ownable2step" },
  { chain: 137, name: "OverflowOFTReceiver ownership", address: "0x8662e5d0e758bd7f65661fcf401fac9e98950cbc", kind: "ownable2step" },
  { chain: 137, name: "BridgedFeeCollector ownership", address: "0xa2bb4d1faedce0fd21dc6068d4ee366ee8c0a448", kind: "ownable2step" },
  { chain: 137, name: "CrossChainNFTMarketplaceEscrow admin", address: "0x63b0e9c7e2884830bc877b12053a73736bbf5387", kind: "admin2" },
  { chain: 137, name: "OmniConduit ownership", address: "0x355b2bce27dabda0104e50f4e9da9c23f673645c", kind: "conduit" },
  { chain: 137, name: "NFTExchange admin", address: "0x19c01a5c9d23f432ecb56ef976f55b4fb6eacfd5", kind: "admin2" },
  { chain: 137, name: "OmniTimelockController roles", address: "0xf671221eea4bbf7c72b16e9328594040f7f4f628", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE", "PROPOSER_ROLE", "CANCELLER_ROLE"] },
  { chain: 137, name: "LiquidityOverflowPoolPermissionless roles", address: "0xdb993473060739a523c5c3fddcf8705baf84a1df", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE", "POOL_MANAGER_ROLE"] },
  { chain: 137, name: "EscrowV2 2026-11-11 superseded admin", address: "0xdbe9101f6c8f33dff37c4df8041b64f89d9ab12f", kind: "escrowAdmin" },

  // ───────────────────────────── Base (8453) ──────────────────────────────────
  { chain: 8453, name: "EscrowV2 admin", address: "0x006b3b87f8340b76576261003dd716495d401679", kind: "escrowAdmin" },
  { chain: 8453, name: "XOMOft ownership", address: "0x79b7480feeb8fd4509993c78ef8dde9786fc9ded", kind: "ownable2step" },
  { chain: 8453, name: "DEXSettlement ownership", address: "0xbc12b6d606fb53311290f38b76b4780f4324e41b", kind: "ownable2step" },
  { chain: 8453, name: "VolumeDiscountOracle ownership", address: "0x1821f5e83bad3188d1a1ff28895faa6638dce0e5", kind: "ownable2step" },
  { chain: 8453, name: "OverflowOFTReceiver ownership", address: "0x4f49eaba5bd7b3317e21e2ff5d99d9bf570d76fa", kind: "ownable2step" },
  { chain: 8453, name: "BridgedFeeCollector ownership", address: "0x7320c95a79698af70c64a9cc1b2c37f10657ccd7", kind: "ownable2step" },
  { chain: 8453, name: "OmniConduit ownership", address: "0x81f4072fcca24d373ffcb34c248995dfc6c1219c", kind: "conduit" },
  { chain: 8453, name: "NFTExchange admin", address: "0xbd4c35b1e488b9a45290261dd2f7193dc4d9ff26", kind: "admin2" },
  { chain: 8453, name: "OmniTimelockController roles", address: "0x45d0d34097e7d4c7017a82887a50b8e8c0fd4ddd", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE", "PROPOSER_ROLE", "CANCELLER_ROLE"] },
  { chain: 8453, name: "LiquidityOverflowPoolPermissionless roles", address: "0xdb993473060739a523c5c3fddcf8705baf84a1df", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE", "POOL_MANAGER_ROLE"] },
  { chain: 8453, name: "EscrowV2 2026-11-11 superseded admin", address: "0x43d216073d3c7b494fa3626c0607fff14758a670", kind: "escrowAdmin" },

  // ───────────────────────────── Arbitrum One (42161) ─────────────────────────
  { chain: 42161, name: "EscrowV2 admin", address: "0x9317b5c995271fe5008c8bd295f1d750ed962664", kind: "escrowAdmin" },
  { chain: 42161, name: "XOMOft ownership", address: "0x79b7480feeb8fd4509993c78ef8dde9786fc9ded", kind: "ownable2step" },
  { chain: 42161, name: "DEXSettlement ownership", address: "0x958b07d5c302338c8302c6b5a1bff49bbf9aa934", kind: "ownable2step" },
  { chain: 42161, name: "VolumeDiscountOracle ownership", address: "0x19c650a1f505d98710bad4e282f221d52c2603cb", kind: "ownable2step" },
  { chain: 42161, name: "OmniFeeRouter ownership", address: "0xcf2c43ea94e4bdb84503a895ad04abd561ebe280", kind: "ownable2step" },
  { chain: 42161, name: "OverflowOFTReceiver ownership", address: "0xbc12b6d606fb53311290f38b76b4780f4324e41b", kind: "ownable2step" },
  { chain: 42161, name: "BridgedFeeCollector ownership", address: "0xce3e23f456a57b2d0723c4018f019504a9451d86", kind: "ownable2step" },
  { chain: 42161, name: "OmniTimelockController roles", address: "0xf26a5828b2d9c2a23e9b03ed6322991ef3c22c0d", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE", "PROPOSER_ROLE", "CANCELLER_ROLE"] },
  { chain: 42161, name: "LiquidityOverflowPoolPermissionless roles", address: "0x9d4c97bf6c8064d32e8fa9dec5364ff2dc01ab7f", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE", "POOL_MANAGER_ROLE"] },
  { chain: 42161, name: "EscrowV2 2026-11-11 superseded admin", address: "0x5d1f5f81e96071c784ee1a6d684b0333efa865be", kind: "escrowAdmin" },
  { chain: 42161, name: "Untracked admin/pendingAdmin contract (legacy)", address: "0xc59029fb6fa509624a958734c4b2f3d006922bcb", kind: "escrowAdmin", legacy: true },

  // ───────────────────────────── BNB Smart Chain (56) ─────────────────────────
  { chain: 56, name: "EscrowV2 admin", address: "0xf97f133b7a135212dff206ca3ccfeff72a72643c", kind: "escrowAdmin" },
  { chain: 56, name: "OmniFeeRouter ownership", address: "0xcf98a100094de535039e28db8ed2fdf49535241c", kind: "ownable2step" },
  { chain: 56, name: "EscrowV2 2026-11-11 superseded admin", address: "0x39cb04e2be89539d848084bc06690a20a2cf1207", kind: "escrowAdmin" },

  // ───────────────────────────── COTI mainnet (2632500) ───────────────────────
  { chain: 2632500, name: "PrivateRWAAMM oracle role", address: "0xe6380a2a3e548150c37505237fe1203ec6905fa2", kind: "renounceOnly", roles: ["ESCROW_ORACLE_ROLE"] },
  { chain: 2632500, name: "PrivatePredictionMarket oracle role", address: "0xfcc6cda5784d1532704acbc0ec555b10cb96bd28", kind: "renounceOnly", roles: ["MARKET_ORACLE_ROLE"] },
  // Deprecated / orphaned COTI contracts (not wired; include with --include-legacy)
  { chain: 2632500, name: "Legacy PrivateOmniCoin v1 admin (legacy)", address: "0x9338b9ef1291b0266d28e520797ed57020a84d3b", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE"], legacy: true },
  { chain: 2632500, name: "Legacy OmniPrivacyBridge admin (legacy)", address: "0x0d6bd1c10edae3dec57f426760686130759c84ab", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE"], legacy: true },
  { chain: 2632500, name: "Legacy PrivateDEX roles (legacy)", address: "0xf20765a9eb38a4753c5774c86677251cfbecc690", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE", "MATCHER_ROLE"], legacy: true },
  { chain: 2632500, name: "Legacy PrivateDEXSettlement roles (legacy)", address: "0x1cf276d04257785062a6c7a99897f4913386e486", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE", "SETTLER_ROLE"], legacy: true },
  { chain: 2632500, name: "Orphaned PrivateUSDC V2 admin (legacy)", address: "0x4f1cbe46d42e2f880ae1ae8c091c9ba365bc0b33", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE"], legacy: true },
  { chain: 2632500, name: "Legacy PrivateUSDC roles (legacy)", address: "0x031f1761e2163b7f0ed47edd17d7e110d4411b37", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE", "BRIDGE_ROLE"], legacy: true },
  { chain: 2632500, name: "Orphaned PrivateWBTC V2 admin (legacy)", address: "0xf701f221cbc7601e9aedd822da44217b0e53e8ee", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE"], legacy: true },
  { chain: 2632500, name: "Legacy PrivateWBTC roles (legacy)", address: "0xd95a682e06a618a1c1a5e2aeb2086aed87140e0f", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE", "BRIDGE_ROLE"], legacy: true },
  { chain: 2632500, name: "Orphaned PrivateWETH V2 admin (legacy)", address: "0x39bf69ba95a4da34508799b949454d548e18f970", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE"], legacy: true },
  { chain: 2632500, name: "Legacy PrivateWETH roles (legacy)", address: "0xae3d9bdf72a7160712cb99f01e937ee2f5af339c", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE", "BRIDGE_ROLE"], legacy: true },
  { chain: 2632500, name: "Legacy bridge_COTI ownership (legacy)", address: "0x43401c7bf0d397d206f3b5df894a719116d58e2e", kind: "ownable2step", legacy: true },
  { chain: 2632500, name: "Legacy privacyV2 verifier ownership (legacy)", address: "0xd499123c47fa216f23baec9b26cd46854ae5f274", kind: "ownable2step", legacy: true },
  { chain: 2632500, name: "Old shield 0x184E ownership (legacy)", address: "0x184e4ba49986be4df1aa2831c790013c83576106", kind: "ownable2step", legacy: true },
  { chain: 2632500, name: "Old shield 0x8968 ownership (legacy)", address: "0x8968a41ee5208eaf6e9fe290558bccd1d0a482c3", kind: "ownable2step", legacy: true },
  { chain: 2632500, name: "Previous PrivateMarketplaceEscrow roles (legacy)", address: "0xf26a5828b2d9c2a23e9b03ed6322991ef3c22c0d", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE", "ARBITRATOR_ROLE", "RELAYER_ROLE"], legacy: true },
  { chain: 2632500, name: "Previous PrivateYieldVault roles (legacy)", address: "0x98e41345f3deca076711cfc30cc53e1b466514be", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE", "RELAYER_ROLE"], legacy: true },
  { chain: 2632500, name: "Previous PrivateRWAAMM roles (legacy)", address: "0x45d0d34097e7d4c7017a82887a50b8e8c0fd4ddd", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE", "ESCROW_ORACLE_ROLE", "RELAYER_ROLE"], legacy: true },
  { chain: 2632500, name: "Previous PrivatePredictionMarket roles (legacy)", address: "0xf671221eea4bbf7c72b16e9328594040f7f4f628", kind: "accessGrantRenounce", roles: ["DEFAULT_ADMIN_ROLE", "ESCROW_ORACLE_ROLE", "MARKET_ORACLE_ROLE", "RELAYER_ROLE"], legacy: true },
];

const MAX_PRIORITY_ETH = 100_000_000_000n; // 100 gwei safety cap (Polygon needs >=25 gwei, COTI suggests 20 gwei)
const LEGACY_MIN_GAS_PRICE = 50_000_000n; // BSC requires >= 50 Mwei legacy gasPrice
const FUND_GAS_LIMIT = 100_000n; // Arbitrum funding transfer needs >21,000 intrinsic gas
const FALLBACK_GAS = 150_000n;
const BUFFER_GAS = 30_000n;
const FUND_BUFFER_WEI = 50_000_000_000_000n;

function fail(msg) {
  console.error("\n🛑 STOP: " + msg);
  process.exit(1);
}
function assert(cond, msg) {
  if (!cond) fail(msg);
}
function eq(a, b) {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}
function roleId(name) {
  return name === "DEFAULT_ADMIN_ROLE" ? ZERO_ROLE : ethers.keccak256(ethers.toUtf8Bytes(name));
}
function parseArgs() {
  const argv = process.argv.slice(2);
  const out = {
    keyDir: "C:\\Users\\rickc\\ob-keys",
    deployerKeyDir: null,
    successorKeyDir: null,
    chains: "all",
    execute: false,
    includeLegacy: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--execute") out.execute = true;
    else if (a === "--include-legacy") out.includeLegacy = true;
    else if (a === "--chain") out.chains = String(argv[++i] ?? "");
    else if (a.startsWith("--chain=")) out.chains = a.slice("--chain=".length);
    else if (a === "--key-dir") {
      out.keyDir = argv[++i] ?? out.keyDir;
      out.deployerKeyDir = null;
      out.successorKeyDir = null;
    } else if (a.startsWith("--key-dir=")) {
      out.keyDir = a.slice("--key-dir=".length);
      out.deployerKeyDir = null;
      out.successorKeyDir = null;
    } else if (a === "--deployer-key-dir") out.deployerKeyDir = argv[++i] ?? null;
    else if (a.startsWith("--deployer-key-dir=")) out.deployerKeyDir = a.slice("--deployer-key-dir=".length);
    else if (a === "--successor-key-dir") out.successorKeyDir = argv[++i] ?? null;
    else if (a.startsWith("--successor-key-dir=")) out.successorKeyDir = a.slice("--successor-key-dir=".length);
    else fail(`unknown argument ${a}`);
  }
  out.deployerKeyDir = out.deployerKeyDir ?? out.keyDir;
  out.successorKeyDir = out.successorKeyDir ?? out.keyDir;
  return out;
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
    for (const m of text.matchAll(/(?:0x)?[0-9a-fA-F]{64}/g)) {
      const hex = m[0].startsWith("0x") ? m[0] : "0x" + m[0];
      let wallet;
      try {
        wallet = new ethers.Wallet(hex);
      } catch {
        continue;
      }
      seen.push(wallet.address);
      if (eq(wallet.address, wanted)) return { wallet, file: name };
    }
  }
  const uniq = [...new Set(seen)];
  fail(
    `no key in ${keyDir} derives to ${wanted}. Addresses present: ${uniq.join(", ") || "(none)"} — ` +
      "send this list back rather than renaming anything.",
  );
}

const IFACES = {
  ownable2step: new ethers.Interface([
    "function owner() view returns (address)",
    "function pendingOwner() view returns (address)",
    "function transferOwnership(address newOwner)",
    "function acceptOwnership()",
  ]),
  ownable1: new ethers.Interface([
    "function owner() view returns (address)",
    "function transferOwnership(address newOwner)",
  ]),
  conduit: new ethers.Interface([
    "function owner() view returns (address)",
    "function pendingOwner() view returns (address)",
    "function proposeOwner(address newOwner)",
    "function acceptOwnership()",
  ]),
  escrowAdmin: new ethers.Interface([
    "function admin() view returns (address)",
    "function pendingAdmin() view returns (address)",
    "function transferAdmin(address newAdmin)",
    "function acceptAdmin()",
  ]),
  admin2: new ethers.Interface([
    "function admin() view returns (address)",
    "function pendingAdmin() view returns (address)",
    "function proposeAdmin(address newAdmin)",
    "function acceptAdmin()",
  ]),
  access: new ethers.Interface([
    "function hasRole(bytes32 role, address account) view returns (bool)",
    "function grantRole(bytes32 role, address account)",
    "function revokeRole(bytes32 role, address account)",
    "function renounceRole(bytes32 role, address account)",
  ]),
};

async function feeFor(provider, chainId) {
  const chain = CHAINS[chainId];
  if (chain.maxFeeCap) {
    return { maxFeePerGas: chain.maxFeeCap, maxPriorityFeePerGas: 1n };
  }
  const fee = await provider.getFeeData();
  if (chain.legacy) {
    // BSC rejects EIP-1559 type-2 transactions; send legacy type 0 with an explicit gasPrice.
    let gasPrice = fee.gasPrice ?? fee.maxFeePerGas ?? LEGACY_MIN_GAS_PRICE;
    if (gasPrice < LEGACY_MIN_GAS_PRICE) gasPrice = LEGACY_MIN_GAS_PRICE;
    return { gasPrice };
  }
  const base = fee.maxFeePerGas ?? fee.gasPrice ?? 1_000_000_000n;
  // ethers already computes maxFeePerGas as 2*baseFee + priority; do not double it again.
  let maxFeePerGas = base;
  let prio = fee.maxPriorityFeePerGas ?? 0n;
  if (prio > MAX_PRIORITY_ETH) prio = MAX_PRIORITY_ETH;
  const minPrio = chain.minPriorityFee ?? 0n;
  if (prio < minPrio) prio = minPrio;
  if (prio > maxFeePerGas) maxFeePerGas = prio;
  return { maxFeePerGas, maxPriorityFeePerGas: prio };
}

async function sendTransaction(signer, request) {
  try {
    const tx = await signer.sendTransaction(request);
    return tx.hash;
  } catch (e) {
    const msg = String(e?.error?.message || e?.shortMessage || e?.message || "").toLowerCase();
    if (msg.includes("already known") || msg.includes("transaction already exists")) {
      const raw = e?.payload?.params?.[0];
      assert(typeof raw === "string" && raw.startsWith("0x"), "RPC reported 'already known' without the raw transaction; rerun after the transaction confirms");
      return ethers.keccak256(raw);
    }
    throw e;
  }
}

async function waitForReceipt(provider, chainId, hash) {
  const chain = CHAINS[chainId];
  const fallback = chain.fallbackRpc
    ? new ethers.JsonRpcProvider(chain.fallbackRpc, chainId, { staticNetwork: true })
    : null;
  const deadline = Date.now() + 5 * 60_000;
  let lastErr = null;
  let warned = false;
  while (Date.now() < deadline) {
    try {
      const rc = await provider.getTransactionReceipt(hash);
      if (rc) return rc;
      lastErr = null;
    } catch (e) {
      lastErr = e;
      if (fallback) {
        try {
          const rc = await fallback.getTransactionReceipt(hash);
          if (rc) return rc;
        } catch (e2) {
          lastErr = e2;
        }
      }
      if (!warned) {
        warned = true;
        const msg = (lastErr.shortMessage || lastErr.message || String(lastErr)).slice(0, 140);
        console.log(`    waiting for receipt ${hash}: RPC error (${msg}); retrying`);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`${chain.name}: timed out waiting for receipt ${hash}${lastErr ? ` (last error: ${lastErr.shortMessage || lastErr.message})` : ""}`);
}

async function buildPlan(provider, chainId, action, fee) {
  const kind = action.kind;
  const steps = [];
  const add = (from, to, data, desc, opts = {}) =>
    steps.push({ from, to, data, desc, simulate: opts.simulate !== false, gasFallback: opts.gasFallback ?? FALLBACK_GAS });

  if (kind === "ownable2step" || kind === "conduit" || kind === "escrowAdmin" || kind === "admin2") {
    const iface = IFACES[kind];
    const c = new ethers.Contract(action.address, iface, provider);
    const currentName = kind === "escrowAdmin" || kind === "admin2" ? "admin" : "owner";
    const pendingName = currentName === "admin" ? "pendingAdmin" : "pendingOwner";
    const proposeName =
      kind === "conduit" ? "proposeOwner" : kind === "admin2" ? "proposeAdmin" : kind === "escrowAdmin" ? "transferAdmin" : "transferOwnership";
    const acceptName = kind === "ownable2step" ? "acceptOwnership" : kind === "admin2" || kind === "escrowAdmin" ? "acceptAdmin" : "acceptOwnership";
    let current, pending;
    try {
      [current, pending] = await Promise.all([c[currentName](), c[pendingName]()]);
    } catch (e) {
      throw new Error(`cannot read ${currentName}/${pendingName}: ${e.shortMessage || e.message}`);
    }
    if (eq(current, SUCCESSOR) && eq(pending, ZERO)) return { steps, done: "already successor" };
    if (eq(current, DEPLOYER) && (eq(pending, ZERO) || eq(pending, DEPLOYER))) {
      add(DEPLOYER, action.address, iface.encodeFunctionData(proposeName, [SUCCESSOR]), `${proposeName}(${SUCCESSOR})`);
      add(SUCCESSOR, action.address, iface.encodeFunctionData(acceptName, []), `${acceptName}()`, { simulate: false });
      return { steps, done: null };
    }
    if (eq(current, DEPLOYER) && eq(pending, SUCCESSOR)) {
      add(SUCCESSOR, action.address, iface.encodeFunctionData(acceptName, []), `${acceptName}()`, { simulate: true });
      return { steps, done: null };
    }
    throw new Error(`unexpected state ${currentName}=${current} ${pendingName}=${pending}`);
  }

  if (kind === "ownable1") {
    const iface = IFACES.ownable1;
    const c = new ethers.Contract(action.address, iface, provider);
    const current = await c.owner();
    if (eq(current, SUCCESSOR)) return { steps, done: "already successor" };
    if (!eq(current, DEPLOYER)) throw new Error(`unexpected owner ${current}`);
    add(DEPLOYER, action.address, iface.encodeFunctionData("transferOwnership", [SUCCESSOR]), `transferOwnership(${SUCCESSOR})`);
    return { steps, done: null };
  }

  if (kind === "renounceOnly") {
    const iface = IFACES.access;
    const c = new ethers.Contract(action.address, iface, provider);
    for (const rn of action.roles) {
      const rh = roleId(rn);
      const has = await c.hasRole(rh, DEPLOYER);
      if (has) add(DEPLOYER, action.address, iface.encodeFunctionData("renounceRole", [rh, DEPLOYER]), `renounceRole(${rn}, deployer)`);
    }
    return { steps, done: steps.length ? null : "no matching role held by deployer" };
  }

  if (kind === "accessGrantRenounce") {
    const iface = IFACES.access;
    const c = new ethers.Contract(action.address, iface, provider);
    const held = [];
    for (const rn of action.roles) {
      const rh = roleId(rn);
      if (await c.hasRole(rh, DEPLOYER)) held.push(rn);
    }
    if (!held.length) return { steps, done: "deployer holds none of these roles" };
    const ordered = [
      ...held.filter((r) => r === "DEFAULT_ADMIN_ROLE"),
      ...held.filter((r) => r !== "DEFAULT_ADMIN_ROLE"),
    ];
    for (const rn of ordered) {
      const rh = roleId(rn);
      if (!(await c.hasRole(rh, SUCCESSOR))) {
        add(DEPLOYER, action.address, iface.encodeFunctionData("grantRole", [rh, SUCCESSOR]), `grantRole(${rn}, successor)`);
      }
    }
    const renounceOrder = [
      ...held.filter((r) => r !== "DEFAULT_ADMIN_ROLE"),
      ...held.filter((r) => r === "DEFAULT_ADMIN_ROLE"),
    ];
    for (const rn of renounceOrder) {
      const rh = roleId(rn);
      // Some contracts (the COTI privacy contracts, audit M-04) override
      // renounceRole to revert CannotRenounceAdmin() for DEFAULT_ADMIN_ROLE.
      // Fall back to revokeRole(DEFAULT_ADMIN_ROLE, deployer), which the role
      // holder may call on itself and which is not overridden. Always simulate
      // the exact call before queueing it.
      let fn = "renounceRole";
      let data = iface.encodeFunctionData("renounceRole", [rh, DEPLOYER]);
      try {
        await provider.call({ from: DEPLOYER, to: action.address, data });
      } catch (e) {
        const errData = String(e?.data || e?.info?.error?.data || "").toLowerCase();
        if (rn === "DEFAULT_ADMIN_ROLE" && errData.startsWith("0x8e3b14a6")) {
          fn = "revokeRole";
          data = iface.encodeFunctionData("revokeRole", [rh, DEPLOYER]);
          try {
            await provider.call({ from: DEPLOYER, to: action.address, data });
          } catch (e2) {
            throw new Error(`renounceRole(${rn}) reverts CannotRenounceAdmin and revokeRole fallback also failed: ${e2.shortMessage || e2.message}`);
          }
        } else {
          throw new Error(`renounceRole(${rn}, deployer) simulation failed: ${(e.shortMessage || e.data || e.message || "").toString().slice(0, 180)}`);
        }
      }
      add(DEPLOYER, action.address, data, `${fn}(${rn}, deployer)`, { simulate: true });
    }
    return { steps, done: null };
  }

  throw new Error(`unknown kind ${kind}`);
}

async function main() {
  const args = parseArgs();
  const selected = (() => {
    if (!args.chains || args.chains === "all") return Object.keys(CHAINS).map(Number);
    const parts = args.chains.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    const out = [];
    for (const p of parts) {
      const byName = Object.entries(CHAINS).find(([, c]) => c.name === p);
      const id = byName ? Number(byName[0]) : Number(p);
      if (!CHAINS[id]) fail(`unknown chain ${p}`);
      out.push(id);
    }
    return out;
  })();

  const started = [];
  let grandTxs = 0;

  for (const chainId of selected) {
    const chain = CHAINS[chainId];
    const provider = new ethers.JsonRpcProvider(chain.rpc, chainId, { staticNetwork: true });
    const net = await provider.getNetwork();
    assert(Number(net.chainId) === chainId, `RPC ${chain.rpc} is chain ${net.chainId}, expected ${chainId}`);
    const block = await provider.getBlockNumber();
    const fee = await feeFor(provider, chainId);
    const actions = ACTIONS.filter((a) => a.chain === chainId && (args.includeLegacy || !a.legacy));

    const feePrice = fee.gasPrice ?? fee.maxFeePerGas;
    console.log(`\n════════ ${chain.name.toUpperCase()} (${chainId}) block ${block} ════════`);
    console.log(
      fee.gasPrice !== undefined
        ? `fee: gasPrice=${fee.gasPrice} (legacy)`
        : `fee: maxFeePerGas=${fee.maxFeePerGas} maxPriorityFeePerGas=${fee.maxPriorityFeePerGas}`,
    );

    const plan = [];
    let simulatedError = false;
    for (const action of actions) {
      let result;
      try {
        result = await buildPlan(provider, chainId, action, fee);
      } catch (e) {
        console.log(`  ✗ ${action.name}: ${e.message}`);
        simulatedError = true;
        continue;
      }
      if (result.done) {
        console.log(`  = ${action.name} ${action.address}: ${result.done}`);
        continue;
      }
      console.log(`  • ${action.name} ${action.address}`);
      for (const step of result.steps) {
        const signerAddr = step.from === DEPLOYER ? DEPLOYER : SUCCESSOR;
        let gas;
        if (step.simulate) {
          try {
            await provider.call({ from: signerAddr, to: step.to, data: step.data });
            gas = (await provider.estimateGas({ from: signerAddr, to: step.to, data: step.data })) + BUFFER_GAS;
          } catch (e) {
            console.log(`      ✗ ${step.from} ${step.desc}: simulation failed: ${(e.shortMessage || e.data || e.message || "").toString().slice(0, 180)}`);
            simulatedError = true;
            continue;
          }
        } else {
          gas = step.gasFallback;
        }
        step.gasLimit = gas;
        console.log(`      ${step.from.padEnd(8)} ${step.desc}  gas=${gas}`);
      }
      plan.push({ action, steps: result.steps.filter((s) => s.gasLimit) });
    }
    if (simulatedError) fail(`${chain.name}: one or more actions failed preflight simulation; nothing sent on this chain.`);

    const deployerSteps = plan.flatMap((p) => p.steps.filter((s) => s.from === DEPLOYER));
    const successorSteps = plan.flatMap((p) => p.steps.filter((s) => s.from === SUCCESSOR));
    if (!deployerSteps.length && !successorSteps.length) {
      console.log("  nothing to do on this chain.");
      continue;
    }

    const totalDeployerGas = deployerSteps.reduce((s, x) => s + x.gasLimit, 0n);
    const totalSuccessorGas = successorSteps.reduce((s, x) => s + x.gasLimit, 0n);
    const deployerCost = totalDeployerGas * feePrice;
    const successorCost = totalSuccessorGas * feePrice;
    const deployerBal = await provider.getBalance(DEPLOYER);
    const successorBal = await provider.getBalance(SUCCESSOR);
    const deployerTarget = deployerCost > 0n ? deployerCost + FUND_BUFFER_WEI : 0n;
    const shortfall = deployerBal < deployerTarget ? deployerTarget - deployerBal : 0n;
    const fundGas = shortfall > 0n ? FUND_GAS_LIMIT * feePrice : 0n;
    const successorNeed = successorCost + shortfall + fundGas;

    console.log(`  deployer gas total : ${totalDeployerGas} cost≤${ethers.formatUnits(deployerCost, 18)} native`);
    console.log(`  successor gas total: ${totalSuccessorGas} cost≤${ethers.formatUnits(successorCost, 18)} native`);
    console.log(`  deployer balance   : ${ethers.formatUnits(deployerBal, 18)} native`);
    console.log(`  successor balance  : ${ethers.formatUnits(successorBal, 18)} native`);
    if (shortfall > 0n) console.log(`  deployer shortfall : ${ethers.formatUnits(shortfall, 18)} native (will be sent from successor)`);
    if (successorBal < successorNeed) {
      console.log(`  🛑 successor needs ${ethers.formatUnits(successorNeed, 18)} native on ${chain.name}; short by ${ethers.formatUnits(successorNeed - successorBal, 18)} native.`);
    }

    if (!args.execute) {
      console.log(`  DRY RUN ok (${plan.reduce((n, p) => n + p.steps.length, 0)} txs planned).`);
      continue;
    }

    assert(successorBal >= successorNeed, `${chain.name}: successor ${SUCCESSOR} needs ${ethers.formatUnits(successorNeed, 18)} native, has ${ethers.formatUnits(successorBal, 18)}. Send at least ${ethers.formatUnits(successorNeed - successorBal, 18)} native to the successor first. Nothing sent on this chain.`);
    const dep = resolveKeyByAddress(args.deployerKeyDir, DEPLOYER);
    const succ = resolveKeyByAddress(args.successorKeyDir, SUCCESSOR);
    assert(dep.file !== succ.file, "deployer and successor keys resolved to the same file; refusing");
    const { NonceManager } = ethers;
    const depSigner = new NonceManager(dep.wallet.connect(provider));
    const succSigner = new NonceManager(succ.wallet.connect(provider));
    console.log(`  keys: deployer=${dep.file} successor=${succ.file} (addresses verified by derivation)`);

    const overridesBase =
      fee.gasPrice !== undefined
        ? { gasPrice: fee.gasPrice }
        : { maxFeePerGas: fee.maxFeePerGas, maxPriorityFeePerGas: fee.maxPriorityFeePerGas };
    if (shortfall > 0n) {
      const fundHash = await sendTransaction(succSigner, {
        to: DEPLOYER,
        value: shortfall,
        gasLimit: FUND_GAS_LIMIT,
        ...overridesBase,
      });
      console.log(`  funding deployer: ${fundHash}`);
      const rc = await waitForReceipt(provider, chainId, fundHash);
      assert(rc && rc.status === 1, "funding tx failed");
      started.push({ chain: chain.name, step: "fund deployer", hash: fundHash, block: rc.blockNumber });
    }

    for (const { action, steps } of plan) {
      console.log(`  ▶ ${action.name}`);
      for (const step of steps) {
        const signer = step.from === DEPLOYER ? depSigner : succSigner;
        const txHash = await sendTransaction(signer, {
          to: step.to,
          data: step.data,
          gasLimit: step.gasLimit,
          ...overridesBase,
        });
        console.log(`    sent ${step.desc}: ${txHash}`);
        const rc = await waitForReceipt(provider, chainId, txHash);
        assert(rc && rc.status === 1, `${action.name} ${step.desc} reverted (hash ${txHash})`);
        started.push({ chain: chain.name, action: action.name, step: step.desc, hash: txHash, block: rc.blockNumber });
        grandTxs += 1;
      }
    }

    // Verify every action on this chain after executing.
    console.log("  final verification:");
    for (const action of actions) {
      const after = await buildPlan(provider, chainId, action, fee);
      if (after.steps.length) fail(`${chain.name} ${action.name}: still has pending work after execution: ${after.steps.map((s) => s.desc).join(", ")}`);
      console.log(`    ✓ ${action.name}`);
    }
  }

  if (!args.execute) {
    console.log("\nDRY RUN complete — nothing sent. Re-run with --execute (after funding successor where noted).");
  } else {
    console.log(`\nDONE — ${grandTxs} transactions confirmed.`);
    console.log("transactions:");
    for (const t of started) console.log(`  ${t.chain.padEnd(10)} ${String(t.action || t.step).padEnd(45)} ${t.hash} block=${t.block}`);
  }
}

main().catch((err) => {
  console.error("\n" + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
