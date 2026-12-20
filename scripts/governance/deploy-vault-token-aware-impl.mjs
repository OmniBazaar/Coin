#!/usr/bin/env node
/**
 * Deploy the token-aware UnifiedFeeVault implementation (CSW 2.5) for the
 * UUPS proxy at 0xf702f60683c5AFd2351d0b0941c0AADEa62015e1.
 *
 * Change: only XOM is a staking reward token. Non-XOM fee tokens route the
 * would-be 20% staking slice to protocolTreasury (70% ODDAO / 0% staking /
 * 30% protocol) instead of pushing a non-XOM token into StakingRewardPool.
 * Existing linked libraries are unchanged and reused by address.
 *
 * SAFETY: dry-run by default. Requires --execute to broadcast. Refuses to use
 * the compromised deployer address. Prints the new implementation address and
 * the exact governance calldata; never sends the governance proposal.
 *
 * Usage:
 *   node scripts/governance/deploy-vault-token-aware-impl.mjs
 *   node scripts/governance/deploy-vault-token-aware-impl.mjs --execute
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COIN = path.resolve(__dirname, "../..");
const RPC_URL = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const GAS_PRICE = BigInt(process.env.OB_GAS_PRICE_WEI || "2");
const CHAIN_ID = 88008;

const VAULT = "0xf702f60683c5AFd2351d0b0941c0AADEa62015e1";
const COMPROMISED_DEPLOYER = "0x021868f2E3D49C059EF52B539AAa933B437e0321";
const CANONICAL_TRUSTED_FORWARDER = "0xaF8c638b69A61e28617e0C71178D4910aB4e83E5";
const EXPECTED_RUNTIME_CODEHASH =
  "0x539ee28f8c018e07eb8ad189a9aa9607f6f7024436fafa7038e2b3ce47d7c2b7";
const EIP170_LIMIT = 24576;
const IMPLEMENTATION_SLOT =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

const ARTIFACT = JSON.parse(
  fs.readFileSync(
    path.join(
      COIN,
      "artifacts/contracts/UnifiedFeeVault.sol/UnifiedFeeVault.json",
    ),
    "utf8",
  ),
);
const DEPLOYMENTS = JSON.parse(
  fs.readFileSync(path.join(COIN, "deployments/mainnet.json"), "utf8"),
);
const LIBRARIES = {
  MarketplaceFeeSplitter: DEPLOYMENTS.contracts.MarketplaceFeeSplitter,
  CoinAgnosticSettlement: DEPLOYMENTS.contracts.CoinAgnosticSettlement,
  PrioritySettlement: DEPLOYMENTS.contracts.PrioritySettlement,
  NftSellerConsent: DEPLOYMENTS.contracts.NftSellerConsent,
  BridgeDestinationLib: DEPLOYMENTS.contracts.BridgeDestinationLib,
};

function log(m) {
  console.log(`[vault-impl] ${m}`);
}
function assert(cond, msg) {
  if (!cond) throw new Error(`STOP: ${msg}`);
}

/**
 * Link library addresses into Hardhat bytecode using its linkReferences map.
 * @param {string} hex - Creation or runtime bytecode (0x-prefixed).
 * @param {Record<string, Record<string, Array<{start:number,length:number}>>>} refs
 * @returns {string} Linked bytecode.
 */
export function linkBytecode(hex, refs) {
  const chars = hex.startsWith("0x") ? hex.slice(2).split("") : hex.split("");
  for (const [file, libs] of Object.entries(refs ?? {})) {
    for (const [libName, positions] of Object.entries(libs)) {
      const addr = LIBRARIES[libName] ?? DEPLOYMENTS.contracts[libName];
      if (!addr) {
        throw new Error(`missing library address for ${libName} (${file})`);
      }
      const clean = addr.toLowerCase().replace(/^0x/, "");
      assert(/^[0-9a-f]{40}$/.test(clean), `bad library address ${libName}`);
      for (const { start, length } of positions) {
        assert(length === 20, `unexpected link length ${length} for ${libName}`);
        for (let i = 0; i < 40; i++) {
          chars[start * 2 + i] = clean[i];
        }
      }
    }
  }
  const out = chars.join("");
  assert(!out.includes("__$"), "unlinked library placeholder remains");
  return `0x${out}`;
}

function parseArgs() {
  return { execute: process.argv.slice(2).includes("--execute") };
}

/** Load the executor gas key from the sealed store or GOV_EXEC_GAS_KEY_FILE. */
function loadGasWallet() {
  if (process.env.GOV_EXEC_GAS_KEY_FILE) {
    const raw = fs
      .readFileSync(process.env.GOV_EXEC_GAS_KEY_FILE, "utf8")
      .trim()
      .replace(/^["']|["']$/g, "");
    const wallet = new ethers.Wallet(raw.startsWith("0x") ? raw : `0x${raw}`);
    assert(
      wallet.address.toLowerCase() !== COMPROMISED_DEPLOYER.toLowerCase(),
      "refusing compromised deployer key",
    );
    return { wallet, source: "GOV_EXEC_GAS_KEY_FILE" };
  }
  // The sealed-store path is read by the shell wrapper in the CSW; this
  // script reads GOV_EXEC_GAS_KEY directly when exported by that wrapper.
  const raw = process.env.GOV_EXEC_GAS_KEY;
  assert(
    typeof raw === "string" && raw.length > 0,
    "GOV_EXEC_GAS_KEY is not set (use ob-agent env get GOV_EXEC_GAS_KEY via the CSW command)",
  );
  const wallet = new ethers.Wallet(raw.startsWith("0x") ? raw : `0x${raw}`);
  assert(
    wallet.address.toLowerCase() !== COMPROMISED_DEPLOYER.toLowerCase(),
    "refusing compromised deployer key",
  );
  return { wallet, source: "GOV_EXEC_GAS_KEY" };
}

/** Find the build-info immutableReferences matching the compiled artifact. */
function findImmutableReferences() {
  const buildDir = path.join(COIN, "artifacts/build-info");
  const want = ARTIFACT.deployedBytecode.replace(/^0x/, "").toLowerCase();
  for (const name of fs.readdirSync(buildDir)) {
    let info;
    try {
      info = JSON.parse(fs.readFileSync(path.join(buildDir, name), "utf8"));
    } catch {
      continue;
    }
    const compiled = info.output?.contracts?.["contracts/UnifiedFeeVault.sol"]?.UnifiedFeeVault;
    if (!compiled) continue;
    const obj = (compiled.evm?.deployedBytecode?.object ?? "").toLowerCase();
    if (obj !== want) continue;
    const refs = compiled.evm?.deployedBytecode?.immutableReferences;
    assert(refs && Object.keys(refs).length > 0, `no immutableReferences in ${name}`);
    return refs;
  }
  throw new Error("no build-info file matches UnifiedFeeVault deployedBytecode");
}

async function main() {
  const { execute } = parseArgs();
  const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID);
  const network = await provider.getNetwork();
  assert(Number(network.chainId) === CHAIN_ID, `wrong chain ${network.chainId}`);

  const linkedCreation = linkBytecode(
    ARTIFACT.bytecode,
    ARTIFACT.linkReferences,
  );
  const linkedRuntime = linkBytecode(
    ARTIFACT.deployedBytecode,
    ARTIFACT.deployedLinkReferences,
  );
  const runtimeBytes = (linkedRuntime.length - 2) / 2;
  log(`linked runtime bytecode: ${runtimeBytes} bytes (EIP-170 limit ${EIP170_LIMIT})`);
  assert(
    runtimeBytes > 0 && runtimeBytes <= EIP170_LIMIT,
    `runtime size ${runtimeBytes} exceeds EIP-170 or is empty`,
  );

  const slot = await provider.getStorage(VAULT, IMPLEMENTATION_SLOT);
  const currentImpl = ethers.getAddress(`0x${slot.slice(-40)}`);
  const vaultView = new ethers.Contract(
    VAULT,
    ["function trustedForwarder() view returns (address)"],
    provider,
  );
  const trustedForwarder = await vaultView.trustedForwarder();
  assert(
    trustedForwarder.toLowerCase() === CANONICAL_TRUSTED_FORWARDER.toLowerCase(),
    `unexpected live trustedForwarder ${trustedForwarder}; expected ${CANONICAL_TRUSTED_FORWARDER}`,
  );
  const linkedRuntimeHash = ethers.keccak256(linkedRuntime);
  // NOTE: the artifact runtime keeps zeroed placeholder slots for Solidity
  // immutables (trustedForwarder + self-address). The audited artifact hash is
  // the linked runtime with those slots zeroed; the deployed runtime hash
  // includes the constructor-set immutables and is validated after deploy.
  assert(
    linkedRuntimeHash === EXPECTED_RUNTIME_CODEHASH,
    `linked runtime codehash ${linkedRuntimeHash} != audited artifact ${EXPECTED_RUNTIME_CODEHASH}`,
  );
  const block = await provider.getBlock("latest");
  log(`chain ${CHAIN_ID} block ${block.number} ${new Date(block.timestamp * 1000).toISOString()}`);
  log(`proxy ${VAULT}`);
  log(`current implementation ${currentImpl}`);
  log(`trustedForwarder (immutable in constructor) ${trustedForwarder}`);
  log(`libraries ${JSON.stringify(LIBRARIES)}`);

  if (!execute) {
    log("DRY RUN — nothing deployed. Run with --execute (after CSW approval).");
    return;
  }

  const { wallet, source } = loadGasWallet();
  log(`deploying from gas wallet ${wallet.address} (${source})`);
  const balance = await provider.getBalance(wallet.address);
  log(`gas wallet native balance ${ethers.formatEther(balance)} XOM`);
  assert(balance > 0n, "gas wallet has no native XOM for gas");

  const factory = new ethers.ContractFactory(
    ARTIFACT.abi,
    linkedCreation,
    new ethers.NonceManager(wallet.connect(provider)),
  );
  // UnifiedFeeVault stores the ERC-2771 trusted forwarder as an immutable in
  // the implementation bytecode. The new implementation MUST keep the live
  // proxy's forwarder (0xaF8c…83E5, OmniForwarder) or meta-tx callers break.
  const impl = await factory.deploy(trustedForwarder, {
    gasPrice: GAS_PRICE,
    gasLimit: 15_000_000,
  });
  const deployTx = impl.deploymentTransaction();
  assert(deployTx !== null, "missing deployment transaction");
  log(`deploy tx sent ${deployTx.hash}`);
  const receipt = await deployTx.wait();
  assert(receipt !== null && receipt.status === 1, "implementation deploy reverted");
  const implAddr = await impl.getAddress();
  const code = await provider.getCode(implAddr);
  const deployedBytes = (code.length - 2) / 2;
  log(`new implementation ${implAddr} block ${receipt.blockNumber} tx ${deployTx.hash}`);
  log(`deployed code size ${deployedBytes} bytes`);
  assert(
    deployedBytes === runtimeBytes && deployedBytes <= EIP170_LIMIT,
    `deployed size mismatch ${deployedBytes} vs ${runtimeBytes}`,
  );
  const deployedCodeHash = ethers.keccak256(code);
  // Verify the deployed runtime equals the linked artifact runtime at every
  // byte except Solidity immutable slots, and that each immutable slot holds
  // one of the two expected values (canonical forwarder or this impl address).
  const immutableRefs = findImmutableReferences();
  const deployedLower = code.toLowerCase();
  const linkedLower = linkedRuntime.toLowerCase();
  const allowed = [
    ethers.zeroPadValue(trustedForwarder.toLowerCase(), 32),
    ethers.zeroPadValue(implAddr.toLowerCase(), 32),
  ];
  const immutableBytes = new Set();
  for (const refs of Object.values(immutableRefs)) {
    for (const { start, length } of refs) {
      assert(length === 32, `unexpected immutable length ${length}`);
      const slotHex = "0x" + deployedLower.slice(2 + start * 2, 2 + (start + length) * 2);
      assert(
        allowed.includes(slotHex),
        `unexpected immutable value at byte ${start}: ${slotHex}`,
      );
      const linkedSlot = "0x" + linkedLower.slice(2 + start * 2, 2 + (start + length) * 2);
      assert(
        /^0x0+$/.test(linkedSlot),
        `linked runtime immutable slot at byte ${start} is not zeroed: ${linkedSlot}`,
      );
      for (let i = 0; i < length * 2; i += 2) {
        immutableBytes.add((start * 2) + i);
      }
    }
  }
  assert(
    deployedLower.length === linkedLower.length,
    `deployed runtime length ${deployedLower.length} != linked ${linkedLower.length}`,
  );
  let unexpectedDiff = null;
  for (let i = 2; i < deployedLower.length; i += 2) {
    if (deployedLower.slice(i, i + 2) !== linkedLower.slice(i, i + 2) && !immutableBytes.has(i - 2)) {
      unexpectedDiff = { byte: (i - 2) / 2, deployed: deployedLower.slice(i, i + 2), linked: linkedLower.slice(i, i + 2) };
      break;
    }
  }
  assert(
    unexpectedDiff === null,
    `deployed runtime differs from linked artifact outside immutable slots: ${JSON.stringify(unexpectedDiff)}`,
  );
  log(`deployed runtime codehash ${deployedCodeHash} (immutables: forwarder + self ${implAddr})`);
  log(`audited linked artifact codehash (zeroed immutables) ${EXPECTED_RUNTIME_CODEHASH}`);
  const vault = new ethers.Contract(
    VAULT,
    ["function upgradeToAndCall(address newImplementation, bytes data) payable"],
    provider,
  );
  const upgradeCalldata = vault.interface.encodeFunctionData(
    "upgradeToAndCall",
    [implAddr, "0x"],
  );
  log(`NEXT: governance CRITICAL proposal action on ${VAULT}:`);
  log(`  calldata ${upgradeCalldata}`);
  log(`  selector ${upgradeCalldata.slice(0, 10)} (timelock CRITICAL / 7 days)`);
  log("No governance proposal was created by this script.");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
