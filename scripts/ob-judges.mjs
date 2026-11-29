#!/usr/bin/env node
/**
 * ob-judges — seat arbitrators on every EscrowV2, from Windows PowerShell.
 *
 * 🛑 KEY NAMES ARE NOT TRUSTWORTHY. In the founder's key directory the names are
 * inverted (`deployer.pk` holds the successor, `.deployer-temp.pk` holds the retired
 * deployer). This script never selects a key by name: it derives the address from
 * every key file it finds and matches that address against the chain.
 *
 * Commands
 *   node ob-judges.mjs list  --key-dir .              list key files and their addresses
 *   node ob-judges.mjs plan  [--chain 88008]          who is in the pool, who is rostered
 *   node ob-judges.mjs seat  [--chain 88008] --key-dir . --execute
 *   node ob-judges.mjs seat  --extra 0xabc --execute    seat an address the pool does not list
 *   node ob-judges.mjs seat  --rpc http://127.0.0.1:8545  point at a fork or another node
 *
 * `plan` and `list` never write and never need a key with authority. `seat` writes
 * only when --execute is given; without it, it prints exactly what it would do.
 *
 * Authority, measured 2026-11-29: the OmniCoin escrow is owned by the successor
 * 0x68d002Bb…; the six EVM-chain escrows are still owned by the deployer
 * 0x021868f2…. `seat` therefore picks, per chain, the key whose address equals that
 * chain's `admin()` — run it once per chain if the two live under different keys.
 *
 * Exit codes: 0 success, 1 failure, 2 bad usage.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ethers } from 'ethers';

const POOL_ABI = [
  'function arbitratorPoolSize() view returns (uint256)',
  'function arbitratorPool(uint256) view returns (address)',
  'function canBeArbitrator(address) view returns (bool)',
  'function isInArbitratorPool(address) view returns (bool)',
];

const ESCROW_ABI = [
  'function admin() view returns (address)',
  'function verdictJudge(address) view returns (bool)',
  'function getVerdictJudges(uint256,uint256) view returns (address[])',
  'function setVerdictJudge(address,bool)',
];

/** L1 arbitration pool and the escrow on each chain. Addresses measured 2026-11-29. */
const POOL = { rpc: 'https://rpc.omnicoin.net', chainId: 88008, address: '0x73d0Ea976850D2E8C0262255f1955B05973C0C38' };

const CHAINS = [
  { name: 'OmniCoin', chainId: 88008, rpc: 'https://rpc.omnicoin.net', escrow: '0x7144B011ce241eecA38CD0c4948777B761985864' },
  { name: 'Avalanche', chainId: 43114, rpc: 'https://avalanche-c-chain-rpc.publicnode.com', escrow: '0xbC657fF4a6E27B3ABB8cB5AFa6a659A45CEb6eD1' },
  { name: 'Ethereum', chainId: 1, rpc: 'https://ethereum.publicnode.com', escrow: '0x10eAB8AB3dF628eDb6bF3B3B0Fff4B3e17e2CdF6' },
  { name: 'Arbitrum', chainId: 42161, rpc: 'https://arbitrum-one-rpc.publicnode.com', escrow: '0x9317b5c995271FE5008C8bd295f1D750Ed962664' },
  { name: 'Base', chainId: 8453, rpc: 'https://base-rpc.publicnode.com', escrow: '0x006B3b87f8340B76576261003Dd716495d401679' },
  { name: 'Polygon', chainId: 137, rpc: 'https://polygon-bor-rpc.publicnode.com', escrow: '0x1F57034C41B330014C6560056833B2F9c9cDce51' },
  { name: 'BSC', chainId: 56, rpc: 'https://bsc-dataseed.binance.org', escrow: '0xf97F133b7a135212Dff206ca3CcFEFF72a72643C' },
];

/** Flags that take a value. */
const VALUED = new Set(['--key-dir', '--chain', '--escrow', '--rpc', '--pool', '--extra']);

/**
 * Parse `--flag value` and boolean flags.
 * @param {string[]} argv - Arguments after the command.
 * @returns {{flags: Map<string,string|boolean>}} Parsed flags.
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
  return { flags };
}

/**
 * Every private key in a directory, with its derived address. Names are ignored.
 * @param {string} dir - Directory holding `*.pk` files.
 * @returns {Array<{file: string, address: string, key: string}>} Discovered keys.
 */
function discoverKeys(dir) {
  const entries = readdirSync(dir, { withFileTypes: true });
  const found = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!/\.(pk|key)$/iu.test(entry.name)) continue;
    const raw = readFileSync(join(dir, entry.name), 'utf8').trim().replace(/^0x/u, '');
    if (!/^[0-9a-fA-F]{64}$/u.test(raw)) continue;
    try {
      found.push({ file: entry.name, address: ethers.getAddress(new ethers.Wallet(`0x${raw}`).address), key: `0x${raw}` });
    } catch {
      // A 64-hex file that is not a valid key is not a key; skip it silently.
    }
  }
  return found;
}

/**
 * Read the qualified members of the L1 arbitration pool.
 * @param {object} pool - Pool definition.
 * @returns {Promise<{members: string[], skipped: Array<{address: string, reason: string}>}>} Pool state.
 */
async function readPool(pool) {
  const provider = new ethers.JsonRpcProvider(pool.rpc, { chainId: pool.chainId, name: 'OmniCoin' }, { staticNetwork: true });
  const contract = new ethers.Contract(pool.address, POOL_ABI, provider);
  const size = Number(await contract.arbitratorPoolSize());
  const members = [];
  const skipped = [];
  for (let i = 0; i < size; i += 1) {
    const address = ethers.getAddress(await contract.arbitratorPool(i));
    if (!(await contract.isInArbitratorPool(address))) continue;
    if (!(await contract.canBeArbitrator(address))) {
      skipped.push({ address, reason: 'in pool but not currently qualified' });
      continue;
    }
    members.push(address);
  }
  return { members, skipped };
}

/**
 * Report a chain's roster and what is missing, and optionally seat it.
 * @param {object} chain - Chain definition.
 * @param {string[]} members - Qualified pool members.
 * @param {{execute: boolean, keys: Array<{file: string, address: string, key: string}>}} options - Run options.
 * @returns {Promise<{added: string[], missing: string[], error?: string}>} Result.
 */
async function syncChain(chain, members, options) {
  const provider = new ethers.JsonRpcProvider(chain.rpc, { chainId: chain.chainId, name: chain.name }, { staticNetwork: true });
  const escrow = new ethers.Contract(chain.escrow, ESCROW_ABI, provider);
  const admin = ethers.getAddress(await escrow.admin());
  const roster = (await escrow.getVerdictJudges(0, 200)).map((a) => ethers.getAddress(a));
  const missing = members.filter((m) => !roster.includes(m));

  console.log(`  ${chain.name}: admin ${admin} | roster ${roster.length} [${roster.join(', ')}]`);
  if (missing.length === 0) {
    console.log(`  ${chain.name}: nothing to seat (${members.length} qualified pool member(s))`);
    return { added: [], missing };
  }
  console.log(`  ${chain.name}: MISSING from roster: ${missing.join(', ')}`);

  if (!options.execute) {
    console.log(`  ${chain.name}: dry run — add --execute to seat them`);
    return { added: [], missing };
  }

  const signer = options.keys.find((k) => k.address === admin);
  if (signer === undefined) {
    return { added: [], missing, error: `no key in the key directory controls this escrow (admin ${admin})` };
  }

  const writer = new ethers.Contract(chain.escrow, ESCROW_ABI, new ethers.Wallet(signer.key, provider));
  const added = [];
  for (const judge of missing) {
    const tx = await writer.setVerdictJudge(judge, true);
    const receipt = await tx.wait();
    if (receipt === null || receipt.status !== 1) throw new Error(`transaction failed for ${judge}`);
    added.push(judge);
    console.log(`  ${chain.name}: seated ${judge} — tx ${tx.hash}`);
  }
  return { added, missing };
}

/**
 * Entry point.
 * @returns {Promise<number>} Exit code.
 */
async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { flags } = parseFlags(rest);
  const keyDir = String(flags.get('--key-dir') ?? '.');
  const onlyChain = flags.has('--chain') ? Number(flags.get('--chain')) : undefined;
  const rpcOverride = flags.has('--rpc') ? String(flags.get('--rpc')) : undefined;
  const extras = String(flags.get('--extra') ?? '')
    .split(',')
    .map((a) => a.trim())
    .filter((a) => a !== '')
    .map((a) => ethers.getAddress(a));
  const execute = flags.get('--execute') === true;

  if (command === 'list') {
    const keys = discoverKeys(keyDir);
    console.log(`${keys.length} key file(s) in ${keyDir}:`);
    for (const k of keys) console.log(`  ${k.file.padEnd(28)} ${k.address}`);
    return 0;
  }

  if (command !== 'plan' && command !== 'seat') {
    console.error('usage: node ob-judges.mjs <list|plan|seat> [--key-dir .] [--chain <id>] [--execute]');
    return 2;
  }

  const { members: pooled, skipped } = await readPool(POOL);
  const members = [...new Set([...pooled, ...extras])];
  console.log(`candidates (L1 pool + --extra): ${members.length}`);
  for (const s of skipped) console.log(`  skipped ${s.address}: ${s.reason}`);

  const keys = command === 'seat' ? discoverKeys(keyDir) : [];
  if (command === 'seat') console.log(`key files: ${keys.length} in ${keyDir}`);

  const chains = onlyChain === undefined ? CHAINS : CHAINS.filter((c) => c.chainId === onlyChain);
  if (chains.length === 0) {
    console.error(`no configured chain with id ${onlyChain}`);
    return 2;
  }

  let failures = 0;
  let seated = 0;
  for (const chain of chains) {
    try {
      const target = rpcOverride === undefined ? chain : { ...chain, rpc: rpcOverride };
      const result = await syncChain(target, members, { execute, keys });
      if (result.error !== undefined) {
        console.error(`  ${chain.name}: ${result.error}`);
        failures += 1;
      }
      seated += result.added.length;
    } catch (error) {
      console.error(`  ${chain.name}: ${error instanceof Error ? error.message : String(error)}`);
      failures += 1;
    }
  }
  console.log(`${execute ? '' : '[dry run] '}done — ${seated} judge(s) seated, ${failures} failure(s)`);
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
