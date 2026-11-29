#!/usr/bin/env node
/**
 * ob-publish — attest a release to the on-chain UpdateRegistry, from Windows PowerShell.
 *
 * Publishing needs TWO things at once, and this script automates both:
 *   1. `threshold` signatures over the release message (one per published component),
 *   2. a transaction from an account holding DEFAULT_ADMIN_ROLE.
 * With a 2-of-3 signer set whose first member is also the admin, that is two keys —
 * the admin key plus one other signer. All of them are found by DERIVING addresses
 * from the key files, never by trusting a file name (in the founder's directory the
 * names are inverted).
 *
 * Commands
 *   node ob-publish.mjs check   --key-dir .
 *   node ob-publish.mjs publish --manifest release.json --key-dir .
 *   node ob-publish.mjs publish --component wallet --version 1.0.17 --file dist/wallet.zip --key-dir .
 *
 * Nothing is sent unless --execute is present. Without it you get the message hash,
 * the signers that would be used, and the admin that would send — the whole plan.
 *
 * Exit codes: 0 success, 1 failure, 2 bad usage.
 */

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { ethers } from 'ethers';

/** Default registry on chain 88008 (pre-redeploy). Override with --registry. */
const DEFAULT_REGISTRY = '0xd8E2a242dd344BE4A61c3DdD4332717766EB648B';
const DEFAULT_RPC = 'https://rpc.omnicoin.net';
const CHAIN_ID = 88008;

const REGISTRY_ABI = [
  'function getSigners() view returns (address[])',
  'function getSignerThreshold() view returns (uint256)',
  'function operationNonce() view returns (uint256)',
  'function isSigner(address) view returns (bool)',
  'function hasRole(bytes32,address) view returns (bool)',
  'function getLatestVersion(string) view returns (string)',
  'function getRelease(string,string) view returns (tuple(uint256 publishedAt, bytes32 binaryHash, address publishedBy, bool revoked, string version, string minimumVersion, string revokeReason, string changelogCID))',
  'function publishRelease(string,string,bytes32,string,string,uint256,bytes[])',
  'function computeReleaseHash(string,string,bytes32,string,uint256) view returns (bytes32)',
];

const ADMIN_ROLE = `0x${'0'.repeat(64)}`;
const VALUED = new Set(['--key-dir', '--manifest', '--component', '--version', '--file', '--hash', '--min', '--changelog', '--registry', '--rpc']);

/**
 * Parse `--flag value` and boolean flags.
 * @param {string[]} argv - Arguments.
 * @returns {Map<string, string|boolean>} Flags.
 */
function parseFlags(argv) {
  const flags = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    if (VALUED.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      flags.set(arg, value);
      i += 1;
    } else {
      flags.set(arg, true);
    }
  }
  return flags;
}

/**
 * Every private key in a directory, with its derived address. Names are ignored.
 * @param {string} dir - Directory holding `*.pk` files.
 * @returns {Array<{file: string, address: string, key: string}>} Discovered keys.
 */
function discoverKeys(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/\.(pk|key)$/iu.test(entry.name)) continue;
    const raw = readFileSync(join(dir, entry.name), 'utf8').trim().replace(/^0x/u, '');
    if (!/^[0-9a-fA-F]{64}$/u.test(raw)) continue;
    try {
      found.push({ file: entry.name, address: ethers.getAddress(new ethers.Wallet(`0x${raw}`).address), key: `0x${raw}` });
    } catch {
      // Not a key; ignore.
    }
  }
  return found;
}

/**
 * SHA-256 of a file, as bytes32. The registry's `binaryHash` is a SHA-256 of the artifact.
 * @param {string} file - Path to the artifact.
 * @returns {string} 0x-prefixed 32-byte hash.
 */
function sha256OfFile(file) {
  return `0x${createHash('sha256').update(readFileSync(file)).digest('hex')}`;
}

/**
 * Build the exact message the contract verifies.
 * @param {string} registry - Registry address (it is inside the message).
 * @param {object} entry - {component, version, binaryHash, minVersion, nonce}.
 * @returns {string} keccak256 of the abi-encoded payload.
 */
function releaseMessageHash(registry, entry) {
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const encoded = coder.encode(
    ['string', 'string', 'string', 'bytes32', 'string', 'uint256', 'uint256', 'address'],
    ['PUBLISH_RELEASE', entry.component, entry.version, entry.binaryHash, entry.minVersion, entry.nonce, CHAIN_ID, registry],
  );
  return ethers.keccak256(encoded);
}

/**
 * Read a manifest file into publishable entries.
 * @param {string} file - JSON with a `components` array.
 * @returns {Array<object>} Entries.
 */
function loadManifest(file) {
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  const list = Array.isArray(parsed) ? parsed : parsed.components;
  if (!Array.isArray(list) || list.length === 0) throw new Error('manifest has no components');
  return list;
}

/**
 * Entry point.
 * @returns {Promise<number>} Exit code.
 */
async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);
  const keyDir = String(flags.get('--key-dir') ?? '.');
  const registryAddress = ethers.getAddress(String(flags.get('--registry') ?? DEFAULT_REGISTRY));
  const rpc = String(flags.get('--rpc') ?? DEFAULT_RPC);
  const execute = flags.get('--execute') === true;
  const provider = new ethers.JsonRpcProvider(rpc, { chainId: CHAIN_ID, name: 'OmniCoin' }, { staticNetwork: true });
  const registry = new ethers.Contract(registryAddress, REGISTRY_ABI, provider);

  const [signers, thresholdRaw, nonceRaw] = await Promise.all([
    registry.getSigners(),
    registry.getSignerThreshold(),
    registry.operationNonce(),
  ]);
  const threshold = Number(thresholdRaw);
  const keys = discoverKeys(keyDir);
  const adminKey = (await Promise.all(
    keys.map(async (k) => ((await registry.hasRole(ADMIN_ROLE, k.address)) ? k : undefined)),
  )).find(Boolean);
  const signerKeys = (await Promise.all(keys.map(async (k) => ((await registry.isSigner(k.address)) ? k : undefined)))).filter(Boolean);

  if (command === 'check') {
    console.log(`registry      ${registryAddress}`);
    console.log(`signers (${signers.length}), threshold ${threshold}: ${signers.join(', ')}`);
    console.log(`nonce         ${nonceRaw.toString()}`);
    console.log(`admin key     ${adminKey === undefined ? 'NOT FOUND in ' + keyDir : adminKey.address + ' (' + adminKey.file + ')'}`);
    console.log(`signer keys   ${signerKeys.length} of ${threshold} needed: ${signerKeys.map((k) => k.address).join(', ') || 'NONE'}`);
    for (const component of ['wallet', 'mobile', 'webapp', 'validator', 'service-node', 'listing-node']) {
      console.log(`latest ${component.padEnd(12)} ${await registry.getLatestVersion(component) || '(none)'}`);
    }
    return 0;
  }

  if (command !== 'publish') {
    console.error('usage: node ob-publish.mjs <check|publish> [--manifest file | --component c --version v --file f] [--key-dir .] [--execute]');
    return 2;
  }

  const entries = flags.has('--manifest')
    ? loadManifest(String(flags.get('--manifest')))
    : [{
        component: String(flags.get('--component') ?? ''),
        version: String(flags.get('--version') ?? ''),
        file: flags.has('--file') ? String(flags.get('--file')) : undefined,
        hash: flags.has('--hash') ? String(flags.get('--hash')) : undefined,
        minVersion: String(flags.get('--min') ?? ''),
        changelogCID: String(flags.get('--changelog') ?? ''),
      }];

  if (signerKeys.length < threshold) {
    console.error(`refusing: found ${signerKeys.length} signer key(s) in ${keyDir}, threshold is ${threshold}`);
    return 1;
  }
  if (execute && adminKey === undefined) {
    console.error(`refusing: no key in ${keyDir} holds DEFAULT_ADMIN_ROLE on ${registryAddress}`);
    return 1;
  }

  // Prefer the admin key as one of the signatures: with 2-of-3 and the admin inside the
  // set, that is all that is needed, and it keeps the required key count at the minimum.
  const ordered = adminKey === undefined
    ? signerKeys
    : [adminKey, ...signerKeys.filter((k) => k.address !== adminKey.address)].filter((k) => signerKeys.includes(k));
  const usedSigners = ordered.slice(0, threshold);
  console.log(`signing with ${usedSigners.map((k) => k.address).join(', ')} (${threshold} of ${signers.length})`);
  console.log(`admin        ${adminKey === undefined ? '(dry run)' : adminKey.address}`);

  let nonce = Number(nonceRaw);
  let failures = 0;
  for (const raw of entries) {
    const entry = {
      component: String(raw.component ?? ''),
      version: String(raw.version ?? ''),
      binaryHash: raw.hash !== undefined ? String(raw.hash) : sha256OfFile(String(raw.file)),
      minVersion: String(raw.minVersion ?? raw.min ?? ''),
      changelogCID: String(raw.changelogCID ?? ''),
      nonce,
    };
    if (entry.component === '' || entry.version === '') {
      console.error('refusing: an entry has no component or no version');
      failures += 1;
      continue;
    }
    const existing = await registry.getRelease(entry.component, entry.version);
    if (Number(existing.publishedAt) !== 0) {
      console.log(`  ${entry.component} ${entry.version}: already on chain at ${new Date(Number(existing.publishedAt) * 1000).toISOString()} — skipped`);
      continue;
    }
    const messageHash = releaseMessageHash(registryAddress, entry);
    const onChainHash = await registry.computeReleaseHash(entry.component, entry.version, entry.binaryHash, entry.minVersion, entry.nonce);
    if (onChainHash.toLowerCase() !== messageHash.toLowerCase()) {
      console.error(`  ${entry.component} ${entry.version}: local message hash does not match the contract's — refusing`);
      failures += 1;
      continue;
    }
    const signatures = usedSigners.map((k) => new ethers.Wallet(k.key).signMessage(ethers.getBytes(messageHash)));
    const recovered = signatures.map((s) => ethers.verifyMessage(ethers.getBytes(messageHash), s));
    if (recovered.some((a, i) => a !== usedSigners[i].address)) {
      console.error(`  ${entry.component} ${entry.version}: a signature does not recover to its signer — refusing`);
      failures += 1;
      continue;
    }
    console.log(`  ${entry.component} ${entry.version} nonce ${entry.nonce} hash ${entry.binaryHash}`);
    console.log(`    message ${messageHash}`);
    if (!execute) {
      console.log('    dry run — add --execute to send');
      nonce += 1;
      continue;
    }
    try {
      const writer = new ethers.Contract(registryAddress, REGISTRY_ABI, new ethers.Wallet(adminKey.key, provider));
      const tx = await writer.publishRelease(entry.component, entry.version, entry.binaryHash, entry.minVersion, entry.changelogCID, entry.nonce, signatures);
      const receipt = await tx.wait();
      if (receipt === null || receipt.status !== 1) throw new Error('transaction failed');
      console.log(`    published — tx ${tx.hash}`);
      nonce = Number(await registry.operationNonce());
    } catch (error) {
      console.error(`    FAILED: ${error instanceof Error ? error.message : String(error)}`);
      failures += 1;
      break;
    }
  }
  console.log(`${execute ? '' : '[dry run] '}done — ${failures} failure(s)`);
  return failures === 0 ? 0 : 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
