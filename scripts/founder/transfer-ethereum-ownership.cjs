#!/usr/bin/env node
/**
 * Transfer ownership/admin of the five Ethereum mainnet contracts still
 * controlled by the deployer EOA `0x021868f2E3D49C059EF52B539AAa933B437e0321`
 * to the cold successor `0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e`.
 *
 * Founder-approved 2026-12-15 (explicit decision to use the local deployer key
 * backup for the ownership handover instead of redeploying).
 *
 * Handshakes per contract (current deployer key proposes, successor accepts):
 *   EscrowV2                        transferAdmin -> acceptAdmin
 *   CrossChainNFTMarketplaceEscrow  proposeAdmin  -> acceptAdmin
 *   NFTExchange                     proposeAdmin  -> acceptAdmin
 *   OmniConduit                     proposeOwner  -> acceptOwnership
 *   BridgedFeeCollector             transferOwnership -> acceptOwnership
 *
 * Usage (Windows PowerShell, from C:\Users\rickc\ob-keys; ethers installed):
 *   node .\transfer-ethereum-ownership.cjs
 *   node .\transfer-ethereum-ownership.cjs --execute
 *
 * If the deployer-key backup is in another folder:
 *   node .\transfer-ethereum-ownership.cjs --deployer-key-dir "C:\path\to\backup" --execute
 *
 * Both keys are selected BY DERIVED ADDRESS, never by file name; no key is
 * printed. The script resumes safely if interrupted: it skips contracts whose
 * owner/admin is already the successor and accepts a pending successor handshake.
 * If the deployer address has too little ETH for the five proposal transactions,
 * the script sends the exact shortfall from the successor account first.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { ethers } = require("ethers");

const RPC_DEFAULT = "https://ethereum-rpc.publicnode.com";
const CHAIN_ID = 1;
const DEPLOYER = "0x021868f2E3D49C059EF52B539AAa933B437e0321";
const SUCCESSOR = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";
const ZERO = "0x0000000000000000000000000000000000000000";

const ACTIONS = [
  {
    name: "EscrowV2",
    address: "0x10eAB8AB3dF628eDb6bF3B3B0Fff4B3e17e2CdF6",
    kind: "admin",
    propose: "transferAdmin",
    accept: "acceptAdmin",
  },
  {
    name: "CrossChainNFTMarketplaceEscrow",
    address: "0x10F816Dfc0a2B7Cf7dd6940fE5525e0a028CcFcA",
    kind: "admin",
    propose: "proposeAdmin",
    accept: "acceptAdmin",
  },
  {
    name: "NFTExchange",
    address: "0xCB9695361ea70E8F478a88B33919d2693A63B311",
    kind: "admin",
    propose: "proposeAdmin",
    accept: "acceptAdmin",
  },
  {
    name: "OmniConduit",
    address: "0x44942a17299E11d9362dA437B16144bF050D8Ee3",
    kind: "owner",
    propose: "proposeOwner",
    accept: "acceptOwnership",
  },
  {
    name: "BridgedFeeCollector",
    address: "0x85A978c95E6eb5eD69d7bc082947bDD0B1eC8Ab5",
    kind: "owner",
    propose: "transferOwnership",
    accept: "acceptOwnership",
  },
];

const MAX_PRIORITY_FEE = 100_000_000n; // 0.1 gwei
const ACCEPT_GAS_LIMIT = 120_000n;

function fail(msg) {
  console.error("\n🛑 STOP: " + msg);
  process.exit(1);
}
function assert(cond, msg) {
  if (!cond) fail(msg);
}

function parseArgs() {
  const argv = process.argv.slice(2);
  const out = {
    keyDir: "C:\\Users\\rickc\\ob-keys",
    deployerKeyDir: null,
    successorKeyDir: null,
    rpc: RPC_DEFAULT,
    execute: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--execute") out.execute = true;
    else if (a === "--rpc") out.rpc = argv[++i] ?? out.rpc;
    else if (a.startsWith("--rpc=")) out.rpc = a.slice("--rpc=".length);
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
    else fail(`unknown argument ${a} (use --key-dir <path> [--deployer-key-dir <path>] [--successor-key-dir <path>] [--rpc <url>] [--execute])`);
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
    const m = text.match(/(?:0x)?[0-9a-fA-F]{64}/);
    if (!m) continue;
    const hex = m[0].startsWith("0x") ? m[0] : "0x" + m[0];
    let wallet;
    try {
      wallet = new ethers.Wallet(hex);
    } catch {
      continue;
    }
    seen.push(wallet.address);
    if (wallet.address.toLowerCase() === wanted.toLowerCase()) return { wallet, file: name };
  }
  fail(
    `no key in ${keyDir} derives to ${wanted}. Addresses present: ${seen.join(", ") || "(none)"} — ` +
      "send this list back rather than renaming anything.",
  );
}

function ifaceFor(a) {
  const pending = a.kind === "admin" ? "pendingAdmin" : "pendingOwner";
  return new ethers.Interface([
    `function ${a.kind}() view returns (address)`,
    `function ${pending}() view returns (address)`,
    `function ${a.propose}(address newAddress)`,
    `function ${a.accept}()`,
  ]);
}

async function readState(provider, a) {
  const c = new ethers.Contract(a.address, ifaceFor(a), provider);
  const pendingName = a.kind === "admin" ? "pendingAdmin" : "pendingOwner";
  const [current, pending] = await Promise.all([c[a.kind](), c[pendingName]()]);
  return { current, pending };
}

function eq(x, y) {
  return x.toLowerCase() === y.toLowerCase();
}

async function main() {
  const { keyDir, deployerKeyDir, successorKeyDir, rpc, execute } = parseArgs();
  const provider = new ethers.JsonRpcProvider(rpc, CHAIN_ID, { staticNetwork: true });
  const net = await provider.getNetwork();
  assert(net.chainId === BigInt(CHAIN_ID), `RPC is chain ${net.chainId}, expected Ethereum mainnet (1)`);
  const block = await provider.getBlockNumber();
  const fee = await provider.getFeeData();
  const baseMaxFee = fee.maxFeePerGas ?? fee.gasPrice ?? 1_000_000_000n;
  const maxFeePerGas = baseMaxFee * 2n > 1_000_000_000n ? baseMaxFee * 2n : 1_000_000_000n;

  console.log(`Ethereum mainnet block ${block}`);
  console.log(`deployer (signing old role): ${DEPLOYER}`);
  console.log(`successor (accepting role) : ${SUCCESSOR}`);
  console.log(`key folders                : deployer=${deployerKeyDir} successor=${successorKeyDir}`);

  const states = {};
  const plans = [];
  let totalProposeGas = 0n;
  let totalAcceptGas = 0n;
  for (const a of ACTIONS) {
    const s = await readState(provider, a);
    states[a.name] = s;
    let plan;
    if (eq(s.current, SUCCESSOR) && eq(s.pending, ZERO)) {
      plan = "already-successor";
    } else if (eq(s.current, DEPLOYER) && eq(s.pending, ZERO)) {
      plan = "propose+accept";
    } else if (eq(s.current, DEPLOYER) && eq(s.pending, SUCCESSOR)) {
      plan = "accept-only";
    } else {
      fail(
        `${a.name} ${a.address} is in an unexpected state: ${a.kind}=${s.current}, pending=${s.pending}. ` +
          "Refusing to touch it.",
      );
    }
    console.log(
      `${a.name.padEnd(31)} ${a.kind}=${s.current} pending=${s.pending} -> ${plan}`,
    );

    if (a.kind === "admin") {
      // nothing extra
    }
    plans.push({ action: a, plan });

    if (plan === "propose+accept") {
      const iface = ifaceFor(a);
      const data = iface.encodeFunctionData(a.propose, [SUCCESSOR]);
      let est;
      try {
        est = await provider.estimateGas({ from: DEPLOYER, to: a.address, data });
      } catch {
        est = 80_000n;
      }
      totalProposeGas += est + 30_000n;
    }
    if (plan === "propose+accept" || plan === "accept-only") {
      totalAcceptGas += ACCEPT_GAS_LIMIT;
    }
  }

  const deployerBalance = await provider.getBalance(DEPLOYER);
  const successorBalance = await provider.getBalance(SUCCESSOR);
  const proposeMaxCost = totalProposeGas * maxFeePerGas;
  const acceptMaxCost = totalAcceptGas * maxFeePerGas;
  const fundingBuffer = 50_000_000_000_000n; // 0.00005 ETH
  const deployerTarget = proposeMaxCost > 0n ? proposeMaxCost + fundingBuffer : 0n;
  const deployerShortfall = deployerBalance < deployerTarget ? deployerTarget - deployerBalance : 0n;

  console.log(`\npropose gas limit total : ${totalProposeGas.toString()}`);
  console.log(`accept gas limit total  : ${totalAcceptGas.toString()}`);
  console.log(`maxFeePerGas            : ${maxFeePerGas.toString()} wei (priority ${MAX_PRIORITY_FEE.toString()})`);
  console.log(`deployer ETH balance    : ${ethers.formatEther(deployerBalance)} ETH`);
  console.log(`successor ETH balance   : ${ethers.formatEther(successorBalance)} ETH`);
  console.log(`max propose cost        : ${ethers.formatEther(proposeMaxCost)} ETH`);
  console.log(`max accept cost (succ)  : ${ethers.formatEther(acceptMaxCost)} ETH`);
  if (deployerShortfall > 0n) {
    console.log(`funding needed          : ${ethers.formatEther(deployerShortfall)} ETH from successor to deployer`);
  }

  if (!execute) {
    console.log("\nDRY RUN — nothing sent. Re-run with --execute to perform the handshakes.");
    return;
  }

  // Resolve both keys before sending anything, so a missing backup cannot leave
  // a pending handshake half-done.
  const dep = resolveKeyByAddress(deployerKeyDir, DEPLOYER);
  const succ = resolveKeyByAddress(successorKeyDir, SUCCESSOR);
  if (dep.file === succ.file) {
    fail(`deployer and successor keys resolved to the same file ${dep.file}; refusing`);
  }
  const deployerSigner = dep.wallet.connect(provider);
  const successorSigner = succ.wallet.connect(provider);
  console.log(`\nsigning propose with key file ${dep.file} (derived ${deployerSigner.address})`);
  console.log(`signing accept  with key file ${succ.file} (derived ${successorSigner.address})`);

  const txs = [];
  if (deployerShortfall > 0n) {
    const fundTx = await successorSigner.sendTransaction({
      to: DEPLOYER,
      value: deployerShortfall,
      gasLimit: 21_000n,
      maxFeePerGas,
      maxPriorityFeePerGas: MAX_PRIORITY_FEE,
    });
    console.log(`fund deployer sent ${fundTx.hash} (${ethers.formatEther(deployerShortfall)} ETH) — waiting…`);
    const fundReceipt = await fundTx.wait();
    assert(fundReceipt.status === 1, `funding tx failed (status ${fundReceipt.status})`);
    txs.push({
      step: "fund deployer",
      hash: fundTx.hash,
      block: fundReceipt.blockNumber,
      gas: String(fundReceipt.gasUsed),
    });
    const bal = await provider.getBalance(DEPLOYER);
    assert(bal >= deployerTarget, `deployer balance ${bal} is still below target ${deployerTarget}`);
  }

  const overrides = {
    maxFeePerGas,
    maxPriorityFeePerGas: MAX_PRIORITY_FEE,
  };

  for (const { action: a, plan } of plans) {
    if (plan === "already-successor") {
      console.log(`\n${a.name}: already successor-owned, skipping`);
      continue;
    }
    console.log(`\n${a.name} (${a.address})`);
    const iface = ifaceFor(a);
    const pendingName = a.kind === "admin" ? "pendingAdmin" : "pendingOwner";

    if (plan === "propose+accept") {
      const depContract = new ethers.Contract(a.address, iface, deployerSigner);
      let gasLimit;
      try {
        gasLimit = (await provider.estimateGas({
          from: DEPLOYER,
          to: a.address,
          data: iface.encodeFunctionData(a.propose, [SUCCESSOR]),
        })) + 30_000n;
      } catch {
        gasLimit = 80_000n;
      }
      const tx = await depContract[a.propose](SUCCESSOR, { ...overrides, gasLimit });
      console.log(`  ${a.propose}(${SUCCESSOR}) sent ${tx.hash} — waiting…`);
      const receipt = await tx.wait();
      assert(receipt.status === 1, `${a.name} ${a.propose} failed (status ${receipt.status})`);
      txs.push({ step: `${a.name}.${a.propose}`, hash: tx.hash, block: receipt.blockNumber, gas: String(receipt.gasUsed) });
      const mid = await readState(provider, a);
      assert(eq(mid.pending, SUCCESSOR), `${a.name} pending is ${mid.pending}, expected successor after propose`);
      assert(eq(mid.current, DEPLOYER), `${a.name} admin changed unexpectedly during handshake`);
    }

    const succContract = new ethers.Contract(a.address, iface, successorSigner);
    const before = await readState(provider, a);
    assert(eq(before.pending, SUCCESSOR), `${a.name} pending is ${before.pending}, expected successor before accept`);
    const acceptTx = await succContract[a.accept]({ ...overrides, gasLimit: ACCEPT_GAS_LIMIT });
    console.log(`  ${a.accept}() sent ${acceptTx.hash} — waiting…`);
    const acceptReceipt = await acceptTx.wait();
    assert(acceptReceipt.status === 1, `${a.name} ${a.accept} failed (status ${acceptReceipt.status})`);
    txs.push({ step: `${a.name}.${a.accept}`, hash: acceptTx.hash, block: acceptReceipt.blockNumber, gas: String(acceptReceipt.gasUsed) });

    const after = await readState(provider, a);
    assert(eq(after.current, SUCCESSOR), `${a.name} ${a.kind} is ${after.current}, expected successor`);
    assert(eq(after.pending, ZERO), `${a.name} pending is ${after.pending}, expected zero`);
    console.log(`  verified ${a.kind} = successor, pending = 0`);
  }

  // Final full read-back.
  console.log("\nfinal verification:");
  for (const a of ACTIONS) {
    const s = await readState(provider, a);
    assert(eq(s.current, SUCCESSOR), `${a.name} final ${a.kind} is ${s.current}`);
    assert(eq(s.pending, ZERO), `${a.name} final pending is ${s.pending}`);
    console.log(`  ${a.name.padEnd(31)} ${a.kind}=${s.current} pending=${s.pending}`);
  }
  console.log("\ntransactions:");
  for (const t of txs) console.log(`  ${t.step.padEnd(48)} ${t.hash} block=${t.block} gas=${t.gas}`);
  console.log("\nDONE — all five Ethereum contracts are now owned/administered by the successor.");
}

main().catch((err) => {
  console.error("\n" + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
