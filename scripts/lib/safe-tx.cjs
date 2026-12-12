"use strict";
/**
 * Build, sign and execute a Safe (v1.4.1) transaction from owner keys held on
 * one machine.
 *
 * WHY THIS EXISTS
 * The perps deployment makes the 3-of-5 Safe the admin of ORACLE_ROLE and
 * LIQUIDATOR_ROLE and the direct holder of INSURANCE_MANAGER_ROLE, but the
 * repository had no way to send a Safe transaction: `execTransaction` appears
 * only inside the artifact bundle. Without this, the deployed market can never
 * have an oracle or a liquidator.
 *
 * HOW SAFE SIGNING WORKS (v1.4.1)
 *   - the transaction hash is `getTransactionHash(to, value, data, operation,
 *     safeTxGas, baseGas, gasPrice, gasToken, refundReceiver, nonce)`;
 *   - every owner signs that hash with plain ECDSA (v = 27 or 28);
 *   - `execTransaction` takes the signatures concatenated and SORTED by owner
 *     address ascending, and needs at least `threshold` of them;
 *   - `gasPrice` is zero here, so the Safe pays nothing and needs no native
 *     balance: the executor (msg.sender) pays the gas for the outer call.
 *
 * The dry run simulates with `eth_call` first, so a bad signature set is
 * refused before anything is spent.
 *
 * @file safe-tx.cjs
 */

const fs = require("node:fs");
const path = require("node:path");
const { ethers } = require("ethers");

/** Arguments the Safe hashes; every one of them is part of the signature. */
const TX_DEFAULTS = Object.freeze({
  value: 0n,
  operation: 0, // 0 = CALL, 1 = DELEGATECALL
  safeTxGas: 0n,
  baseGas: 0n,
  gasPrice: 0n,
  gasToken: ethers.ZeroAddress,
  refundReceiver: ethers.ZeroAddress,
});

const SAFE_ABI = [
  "function nonce() view returns (uint256)",
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function VERSION() view returns (string)",
  "function getFallbackHandler() view returns (address)",
  "function setFallbackHandler(address)",
  "function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)",
];

function fail(message) {
  throw new Error(message);
}

/**
 * Read the Safe's identity and current nonce.
 * @param provider - JSON-RPC provider.
 * @param safeAddress - The Safe proxy.
 * @returns `{ safe, version, owners, threshold, nonce }`.
 */
async function readSafe(provider, safeAddress) {
  const safe = new ethers.Contract(safeAddress, SAFE_ABI, provider);
  const [version, owners, threshold, nonce] = await Promise.all([
    safe.VERSION(),
    safe.getOwners(),
    safe.getThreshold(),
    safe.nonce(),
  ]);
  return { safe, version, owners: [...owners], threshold: Number(threshold), nonce };
}

/**
 * Compute the hash every owner must sign.
 * @param safe - A Safe contract instance (read-only is enough).
 * @param tx - `{ to, data, value?, ... }`.
 * @param nonce - Safe nonce.
 * @returns The 32-byte transaction hash.
 */
async function transactionHash(safe, tx, nonce) {
  const t = { ...TX_DEFAULTS, ...tx };
  return safe.getTransactionHash(
    t.to,
    t.value,
    t.data,
    t.operation,
    t.safeTxGas,
    t.baseGas,
    t.gasPrice,
    t.gasToken,
    t.refundReceiver,
    nonce,
  );
}

/**
 * Sign the Safe transaction hash with each wallet.
 * @param wallets - ethers Wallet/Signer instances, all owners.
 * @param hash - The Safe transaction hash.
 * @returns Sorted `{ owner, signature }` entries.
 */
async function signHash(wallets, hash) {
  const signed = [];
  for (const wallet of wallets) {
    const owner = await wallet.getAddress();
    const sig = wallet.signingKey.sign(hash);
    // v is 27/28 for a direct ECDSA signature over the Safe tx hash. Safe
    // rejects a non-canonical s (EIP-2), which ethers already enforces.
    signed.push({ owner, signature: ethers.concat([sig.r, sig.s, ethers.toBeHex(sig.v, 1)]) });
  }
  // Safe requires ascending owner address order.
  signed.sort((a, b) => (a.owner.toLowerCase() < b.owner.toLowerCase() ? -1 : 1));
  return signed;
}

/**
 * Concatenate signatures in the order Safe expects.
 * @param signed - Output of signHash.
 * @returns The `signatures` bytes.
 */
function packSignatures(signed) {
  return ethers.concat(signed.map((s) => s.signature));
}

/**
 * Sign and execute one Safe transaction.
 * @param options - provider, safe address, transaction, wallets, executor.
 * @returns `{ hash, signed, txHash, receipt }` or `{ hash, signed, simulationOnly }`.
 */
async function signAndExecute({
  provider,
  safeAddress,
  tx,
  wallets,
  executor,
  gasLimit,
  maxFeePerGas,
  maxPriorityFeePerGas,
  simulateOnly = true,
}) {
  const { safe, nonce, threshold } = await readSafe(provider, safeAddress);
  if (wallets.length < threshold) {
    fail(`need ${threshold} owner signatures, got ${wallets.length}`);
  }
  const hash = await transactionHash(safe, tx, nonce);
  const signed = await signHash(wallets, hash);
  const signatures = packSignatures(signed.slice(0, threshold));
  const t = { ...TX_DEFAULTS, ...tx };

  const call = [
    t.to, t.value, t.data, t.operation, t.safeTxGas, t.baseGas,
    t.gasPrice, t.gasToken, t.refundReceiver, signatures,
  ];

  // Prove the signature set is accepted before spending anything.
  const writer = safe.connect(executor);
  await writer.execTransaction.staticCall(...call);
  if (simulateOnly) {
    return { hash, signed, nonce, simulationOnly: true };
  }

  const overrides = {
    ...(gasLimit !== undefined && { gasLimit }),
    ...(maxFeePerGas !== undefined && { maxFeePerGas }),
    ...(maxPriorityFeePerGas !== undefined && { maxPriorityFeePerGas }),
  };
  const sent = await writer.execTransaction(...call, overrides);
  const receipt = await sent.wait(1);
  return { hash, signed, nonce, txHash: receipt.hash, receipt };
}

/**
 * Find the owner keys that exist in a folder, by derived address only.
 * Prints file names and addresses, never a key.
 * @param folder - Key directory.
 * @param owners - The Safe's owner set.
 * @returns `{ wallet, owner, file }` for each owner key found.
 */
function discoverOwnerKeys(folder, owners) {
  if (!fs.existsSync(folder)) fail(`key folder does not exist: ${folder}`);
  const ownerSet = new Map(owners.map((o) => [o.toLowerCase(), o]));
  const found = [];
  for (const name of fs.readdirSync(folder)) {
    let stat;
    try {
      stat = fs.statSync(path.join(folder, name));
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > 4096) continue;
    const ext = path.extname(name).toLowerCase();
    if (ext !== ".pk" && ext !== ".key" && ext !== ".txt" && ext !== "") continue;
    let raw;
    try {
      raw = fs.readFileSync(path.join(folder, name), "utf8").trim();
    } catch {
      continue;
    }
    const hex = raw.replace(/^0x/i, "");
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) continue;
    let address;
    try {
      address = ethers.computeAddress(`0x${hex}`);
    } catch {
      continue;
    }
    const owner = ownerSet.get(address.toLowerCase());
    if (owner !== undefined) found.push({ owner, file: name, hex });
  }
  return found;
}

module.exports = {
  SAFE_ABI,
  TX_DEFAULTS,
  readSafe,
  transactionHash,
  signHash,
  packSignatures,
  signAndExecute,
  discoverOwnerKeys,
};
