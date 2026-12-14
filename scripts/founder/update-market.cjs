#!/usr/bin/env node
/**
 * Change one perpetual market's taker fee and risk caps.
 *
 * WHY THIS EXISTS
 * `PerpetualSettlement.updateMarket(bytes32,uint256,uint256,uint256,uint256)`
 * is `onlyRole(ADMIN_ROLE)`, and the ADMIN_ROLE holder is the cold successor
 * key on the signing laptop. There was no command for it: the caps set at
 * deployment (200,000 XOM position / 1,000,000 XOM open interest) were frozen
 * because raising them needed hand-built calldata. This is that command.
 *
 * WHAT IT DOES *NOT* DO
 * `updateMarket` does NOT re-check insurance-fund coverage. The fund must
 * already cover `maxOpenInterest * coverageRatioBps / 10000` or the next
 * position that would cross the old coverage line reverts in `_openPosition`.
 * So this tool reads the fund, the coverage ratio and the caps, and refuses to
 * broadcast an increase the fund cannot back. Read the "coverage" line in the
 * dry run; it is the reason the numbers are safe or not.
 *
 * USAGE (PowerShell on the signing laptop, from the install folder)
 *   node update-market.cjs                       # dry run, prints before/after
 *   node update-market.cjs --max-oi 5000000 --max-position 1000000 --max-account 1000000
 *   node update-market.cjs ... --broadcast       # sends the transaction
 *
 * Read-only unless --broadcast is passed. The key is found by DERIVED ADDRESS,
 * never by file name, and is never printed.
 *
 * @file update-market.cjs
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ethers } = require("ethers");

const RPC = process.env.MAINNET_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const DEFAULT_PROXY = "0xEE4Ad4c818c70F809Da8051E750335e599ACc355";
const DEFAULT_ADMIN = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";
const DEFAULT_MARKET = "XOMUSD";
const GAS_PRICE = 100n;
// The ADMIN_ROLE key is the cold successor, whose file sits in the ob-keys
// root next to the treasury key — not in the perps-deploy subfolder the
// installer creates. Same default as propose-guardian-pausable.cjs.
const DEFAULT_KEY_FOLDER = process.env.OB_KEY_FOLDER
  || path.join(process.env.USERPROFILE || os.homedir(), "ob-keys");

const ABI = [
  "function markets(bytes32) view returns (tuple(uint256 maintenanceMarginBps,uint256 initialMarginBps,uint256 takerFeeBps,uint256 maxLeverage,uint256 maxPositionSize,uint256 maxOpenInterest,uint256 maxAccountNotional,bool active))",
  "function getMarketCount() view returns (uint256)",
  "function marketList(uint256) view returns (bytes32)",
  "function getInsuranceFund() view returns (uint256)",
  "function coverageRatioBps() view returns (uint256)",
  "function totalOpenInterest() view returns (uint256)",
  "function MAX_FEE_BPS() view returns (uint256)",
  "function ADMIN_ROLE() view returns (bytes32)",
  "function hasRole(bytes32,address) view returns (bool)",
  "function updateMarket(bytes32,uint256,uint256,uint256,uint256)",
];

/**
 * Read `--flag value` from argv.
 * @param flag - Flag name including the dashes.
 * @returns The value, or null.
 */
function arg(flag) {
  const i = process.argv.indexOf(flag);
  return i === -1 ? null : process.argv[i + 1];
}

/**
 * Read a `--flag` boolean.
 * @param flag - Flag name including the dashes.
 * @returns True when present.
 */
function has(flag) {
  return process.argv.includes(flag);
}

/**
 * Turn a human decimal amount into 18-decimal base units unless it is already
 * a base-unit integer and --raw was passed.
 * @param value - Decimal string such as "1000000".
 * @param raw - When true, treat the value as base units.
 * @returns The amount in base units.
 */
function toUnits(value, raw) {
  return raw ? BigInt(value) : ethers.parseUnits(value, 18);
}

/**
 * Find the key file whose address derives `expected`. Prints file names and
 * derived addresses only — never the key.
 * @param folder - Directory holding candidate key files.
 * @param expected - The address that must sign.
 * @returns The 64-hex key without 0x.
 */
function discoverKey(folder, expected) {
  if (!fs.existsSync(folder)) {
    throw new Error(`key folder does not exist: ${folder} (pass --key-folder)`);
  }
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
    try {
      found.push({ file: name, address: ethers.computeAddress(`0x${hex}`), hex });
    } catch {
      /* not a key */
    }
  }
  const match = found.find((c) => c.address.toLowerCase() === expected.toLowerCase());
  if (match === undefined) {
    console.log(`No file in ${folder} derives ${expected}.`);
    for (const c of found) console.log(`  ${c.file}  ->  ${c.address}`);
    throw new Error("refusing to sign; nothing was sent");
  }
  console.log(`key file     : ${match.file} (derives ${expected})`);
  return match.hex;
}

/**
 * Render a cap row so before/after are visibly different.
 * @param label - Human label.
 * @param before - Current value.
 * @param after - Proposed value.
 * @param format - How to render a value (caps are 18-decimal, fees are whole bps).
 * @returns Formatted line.
 */
function row(label, before, after, format) {
  const b = format(before);
  const a = format(after);
  const marker = before === after ? "  (unchanged)" : `  -> ${a}`;
  return `${label.padEnd(22)} ${b}${marker}`;
}

/** Render a cap in 18-decimal token units. @param v - Base units. @returns Text. */
const units = (v) => ethers.formatUnits(v, 18);
/** Render a fee in whole basis points. @param v - Bps. @returns Text. */
const bps = (v) => `${v.toString()} bps`;

async function main() {
  const proxy = ethers.getAddress(arg("--proxy") || DEFAULT_PROXY);
  const admin = ethers.getAddress(arg("--admin") || DEFAULT_ADMIN);
  const marketArg = arg("--market") || DEFAULT_MARKET;
  const keyFolder = arg("--key-folder") || DEFAULT_KEY_FOLDER;
  const raw = has("--raw");
  const broadcast = has("--broadcast");

  const marketId = /^0x[0-9a-fA-F]{64}$/.test(marketArg)
    ? marketArg
    : ethers.encodeBytes32String(marketArg);

  const provider = new ethers.JsonRpcProvider(RPC, CHAIN_ID, { staticNetwork: true });
  if ((await provider.getNetwork()).chainId !== BigInt(CHAIN_ID)) {
    throw new Error(`wrong chain, expected ${CHAIN_ID}`);
  }
  const code = await provider.getCode(proxy);
  if (code === "0x") throw new Error(`no contract at ${proxy}`);

  const c = new ethers.Contract(proxy, ABI, provider);
  // `marketExists` is a private mapping — there is no getter. The public list is
  // the only way to know a market id is real.
  const marketCount = Number(await c.getMarketCount());
  const listed = [];
  for (let i = 0; i < marketCount; i++) {
    listed.push((await c.marketList(i)).toLowerCase());
  }
  if (!listed.includes(marketId.toLowerCase())) {
    throw new Error(
      `market ${marketArg} (${marketId}) is not one of the ${marketCount} active market(s) on ${proxy}. ` +
        "Use the bytes32 id, e.g. XOMUSD — not XOM/USDC.",
    );
  }

  const [current, fund, coverageBps, oi, adminRole] = await Promise.all([
    c.markets(marketId),
    c.getInsuranceFund(),
    c.coverageRatioBps(),
    c.totalOpenInterest(),
    c.ADMIN_ROLE(),
  ]);

  const maxFee = await c.MAX_FEE_BPS().catch(() => 1000n);

  const wantFee = arg("--fee-bps") !== null ? BigInt(arg("--fee-bps")) : current[2];
  const wantPosition = arg("--max-position") !== null ? toUnits(arg("--max-position"), raw) : current[4];
  const wantOi = arg("--max-oi") !== null ? toUnits(arg("--max-oi"), raw) : current[5];
  const wantAccount = arg("--max-account") !== null ? toUnits(arg("--max-account"), raw) : current[6];

  if (wantFee > maxFee) throw new Error(`taker fee ${wantFee} bps exceeds MAX_FEE_BPS ${maxFee}`);
  if (wantPosition === 0n) throw new Error("max position size must be non-zero");
  if (wantOi < wantPosition) throw new Error("max open interest must be >= max position size");
  if (wantAccount === 0n) throw new Error("max account notional must be non-zero");

  const isAdmin = await c.hasRole(adminRole, admin);
  const requiredCoverage = (wantOi * coverageBps) / 10_000n;

  console.log("=== update-market ===");
  console.log(`chain        : ${CHAIN_ID}, block ${await provider.getBlockNumber()}`);
  console.log(`proxy        : ${proxy}`);
  console.log(`market       : ${marketArg} (${marketId})`);
  console.log(`admin key    : ${admin} (holds ADMIN_ROLE: ${isAdmin})`);
  console.log("");
  console.log(row("taker fee", current[2], wantFee, bps));
  console.log(row("max position", current[4], wantPosition, units));
  console.log(row("max open interest", current[5], wantOi, units));
  console.log(row("max account", current[6], wantAccount, units));
  console.log("");
  console.log(`insurance fund         : ${ethers.formatUnits(fund, 18)} XOM`);
  console.log(`coverage ratio         : ${coverageBps} bps (${Number(coverageBps) / 100}%)`);
  console.log(`open interest now      : ${ethers.formatUnits(oi, 18)} XOM`);
  console.log(
    `coverage required      : ${ethers.formatUnits(requiredCoverage, 18)} XOM for the new OI cap`,
  );
  console.log(
    `fund covers new cap    : ${fund >= requiredCoverage}${fund < requiredCoverage ? "  <== STOP: the fund cannot back this cap" : ""}`,
  );

  const iface = new ethers.Interface(ABI);
  const data = iface.encodeFunctionData("updateMarket", [
    marketId, wantFee, wantPosition, wantOi, wantAccount,
  ]);

  const unchanged =
    current[2] === wantFee && current[4] === wantPosition
    && current[5] === wantOi && current[6] === wantAccount;
  if (unchanged) {
    console.log("\nnothing to change: the market already has these values");
    return;
  }
  if (!isAdmin) {
    throw new Error(`${admin} does not hold ADMIN_ROLE on ${proxy}; nothing was sent`);
  }
  if (fund < requiredCoverage) {
    throw new Error(
      `insurance fund ${ethers.formatUnits(fund, 18)} XOM does not cover ${ethers.formatUnits(requiredCoverage, 18)} XOM required for the new OI cap`,
    );
  }

  // Simulate from the admin address: proves the call would not revert.
  await provider.call({ from: admin, to: proxy, data });
  console.log("\ndry run      : the proxy accepts this updateMarket from the admin (eth_call ok)");

  if (!broadcast) {
    console.log("\nNo transaction sent. Re-run the same line with --broadcast to send it.");
    return;
  }

  const hex = discoverKey(keyFolder, admin);
  const signer = new ethers.Wallet(`0x${hex}`, provider);
  if (signer.address.toLowerCase() !== admin.toLowerCase()) {
    throw new Error("discovered key does not derive the admin; refusing to sign");
  }

  const tx = await signer.sendTransaction({
    to: proxy,
    data,
    gasLimit: 200_000n,
    maxFeePerGas: GAS_PRICE,
    maxPriorityFeePerGas: 1n,
  });
  console.log(`\nsent         : ${tx.hash} — waiting for the receipt…`);
  const receipt = await tx.wait(1);
  if (receipt.status !== 1) throw new Error(`updateMarket reverted in ${receipt.hash}`);

  const after = await c.markets(marketId);
  console.log(`confirmed    : block ${receipt.blockNumber}, tx ${receipt.hash}`);
  console.log("");
  console.log(row("taker fee", wantFee, after[2], bps));
  console.log(row("max position", wantPosition, after[4], units));
  console.log(row("max open interest", wantOi, after[5], units));
  console.log(row("max account", wantAccount, after[6], units));

  const ok = after[2] === wantFee && after[4] === wantPosition
    && after[5] === wantOi && after[6] === wantAccount;
  console.log(`\nread-back matches the request: ${ok}`);
  process.exitCode = ok ? 0 : 1;
}

main().catch((error) => {
  console.error(`[update-market] FAILED: ${error.message}`);
  process.exitCode = 1;
});
