#!/usr/bin/env node
/**
 * clob-swap-test.mjs — verify the OmniCoin L1 XOM/USDC CLOB swap path end-to-end
 * with one of the allowlisted test accounts (alan, beth, carl).
 *
 * The test-account keys live ONLY on the founder's Windows laptop
 * (`C:\Users\rickc\ob-keys`). This script finds the right key by deriving the
 * address from candidate `.pk` / `.key` / `.txt` files — it never prints or
 * copies key material. It refuses rick/omnirick and retired diana/charlie.
 *
 * Flow:
 *   1. Read-only quote from POST /api/v1/universal-swap/quote (must return an
 *      `OmniBazaar CLOB` quote with `clob` metadata).
 *   2. Check live XOM/USDC balances and DEXSettlement allowances on chain 88008.
 *   3. If the input allowance is short, send an exact ERC-20 `approve` for the
 *      quoted input amount (only with --execute) and re-quote for a fresh
 *      60-second deadline.
 *   4. Sign the DEXSettlement V3 EIP-712 marketable-limit order and the
 *      UNIVERSAL_SWAP_EXECUTE EIP-191 intent, then POST /execute with
 *      `clobOrder`.
 *   5. Poll balances until the on-chain settlement changes them, and report the
 *      order id/hash, fill, and balance deltas.
 *
 * Dry run is the DEFAULT: nothing is approved, submitted, or broadcast.
 *
 * USAGE (PowerShell at C:\Users\rickc\ob-keys):
 *   node .\clob-swap-test.mjs --key-dir . --account alan --from USDC --to XOM --amount 1 --dry-run
 *   node .\clob-swap-test.mjs --key-dir . --account alan --from USDC --to XOM --amount 1 --execute
 *   node .\clob-swap-test.mjs --key-dir . --account beth --from XOM --to USDC --amount 20000 --execute
 */

import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  Contract,
  JsonRpcProvider,
  TypedDataEncoder,
  Wallet,
  ZeroAddress,
  formatUnits,
  getAddress,
  hexlify,
  verifyMessage,
  verifyTypedData,
} from "ethers";

export const CHAIN_ID = 88008;
export const RPC_URL = process.env.CLOB_TEST_RPC_URL || "https://rpc.omnicoin.net";
export const API_URL = process.env.CLOB_TEST_API_URL || "https://api.omnibazaar.com";
export const PAIR = "XOM/USDC";
export const DEX_SETTLEMENT = "0x6d846F3AD935AeBd2f245a04228B030949B6e761";
export const XOM = "0x1eE61487F08F715055358A1F020A86c9E571ED78";
export const USDC = "0x81f4072fcca24d373ffcb34c248995dfc6c1219c";
export const MATCHING_VALIDATOR = "0x0000000000000000000000000000000000000001";

export const TEST_ACCOUNTS = {
  alan: "0x2ADeE9a4336917Ec6b2Ff10Ef0DAE3fa810576d0",
  beth: "0x94c660FAd1D6F48bFe681c89e6a063c79A2ED95a",
  carl: "0x70C9aCd75d7A4fa8B492cbCDACEeC6B7E4ddff89",
};

export const TOKENS = {
  XOM: { address: XOM, decimals: 18 },
  USDC: { address: USDC, decimals: 6 },
};

export const EIP712_DOMAIN = {
  name: "OmniCoin DEX Settlement",
  version: "3",
  chainId: CHAIN_ID,
  verifyingContract: DEX_SETTLEMENT,
};

export const ORDER_TYPES = {
  Order: [
    { name: "trader", type: "address" },
    { name: "isBuy", type: "bool" },
    { name: "tokenIn", type: "address" },
    { name: "tokenOut", type: "address" },
    { name: "amountIn", type: "uint256" },
    { name: "amountOut", type: "uint256" },
    { name: "price", type: "uint256" },
    { name: "deadline", type: "uint256" },
    { name: "salt", type: "bytes32" },
    { name: "matchingValidator", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "referrer", type: "address" },
    { name: "referrer2", type: "address" },
  ],
};

export function log(msg) {
  console.log(`[clob-test] ${msg}`);
}

export function normalizeKey(raw) {
  const trimmed = String(raw).trim().replace(/^["']|["']$/g, "");
  const hex = trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`;
  return /^0x[0-9a-fA-F]{64}$/.test(hex) ? hex : null;
}

export function findKeyForAddress(keyDir, expectedAddress) {
  let names = [];
  try {
    names = readdirSync(keyDir).sort();
  } catch (e) {
    throw new Error(`cannot read --key-dir ${keyDir}: ${e instanceof Error ? e.message : String(e)}`);
  }
  for (const name of names) {
    if (!/\.(pk|key|txt)$/i.test(name)) continue;
    const full = path.join(keyDir, name);
    try {
      const st = statSync(full);
      if (!st.isFile() || st.size >= 4096) continue;
      const key = normalizeKey(readFileSync(full, "utf8"));
      if (!key) continue;
      const wallet = new Wallet(key);
      if (wallet.address.toLowerCase() === String(expectedAddress).toLowerCase()) {
        return { key, source: name, address: wallet.address };
      }
    } catch {
      /* skip unreadable or non-key files */
    }
  }
  throw new Error(
    `no key file in ${keyDir} derives ${expectedAddress} — checked *.pk, *.key, *.txt bare 64-hex files (key not printed)`,
  );
}

export function loadSigner({ account, keyDir = "", keyFile = "" }) {
  const expected = TEST_ACCOUNTS[String(account).toLowerCase()];
  if (!expected) {
    throw new Error(`unknown test account ${JSON.stringify(account)}; use alan, beth, or carl`);
  }
  if (keyFile) {
    if (!existsSync(keyFile)) throw new Error(`--key-file ${keyFile} does not exist`);
    const key = normalizeKey(readFileSync(keyFile, "utf8"));
    if (!key) throw new Error(`${keyFile} does not contain a bare 64-hex private key`);
    const wallet = new Wallet(key);
    if (wallet.address.toLowerCase() !== expected.toLowerCase()) {
      throw new Error(
        `${path.basename(keyFile)} derives ${wallet.address}, not ${account} (${expected}) — refusing`,
      );
    }
    return { wallet, source: path.basename(keyFile), address: wallet.address };
  }
  if (keyDir) {
    const found = findKeyForAddress(keyDir, expected);
    return { wallet: new Wallet(found.key), source: found.source, address: found.address };
  }
  return null;
}

export function parseArgs(argv) {
  const opts = {
    execute: false,
    help: false,
    keyDir: "",
    keyFile: process.env.CLOB_TEST_KEY_FILE || "",
    account: "",
    from: "",
    to: "",
    amount: "",
    slippageBps: 100,
    timeoutSec: 45,
  };
  const valued = new Set([
    "--key-dir",
    "--key-file",
    "--account",
    "--from",
    "--to",
    "--amount",
    "--slippage-bps",
    "--timeout-sec",
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--execute") opts.execute = true;
    else if (a === "--dry-run") opts.execute = false;
    else if (valued.has(a)) {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`${a} requires a value`);
      i += 1;
      if (a === "--key-dir") opts.keyDir = v;
      else if (a === "--key-file") opts.keyFile = v;
      else if (a === "--account") opts.account = v;
      else if (a === "--from") opts.from = v.toUpperCase();
      else if (a === "--to") opts.to = v.toUpperCase();
      else if (a === "--amount") opts.amount = v;
      else if (a === "--slippage-bps") opts.slippageBps = Number(v);
      else if (a === "--timeout-sec") opts.timeoutSec = Number(v);
    } else {
      throw new Error(`unknown argument ${a} (use --help for usage)`);
    }
  }
  if (opts.help) return opts;
  if (!opts.account) throw new Error("--account alan|beth|carl is required");
  if (!TEST_ACCOUNTS[opts.account.toLowerCase()]) {
    throw new Error(`--account must be alan, beth, or carl (got ${JSON.stringify(opts.account)})`);
  }
  if (!opts.from || !opts.to) throw new Error("--from and --to are required (XOM or USDC)");
  if (opts.from === opts.to) throw new Error("--from and --to must be different tokens");
  for (const sym of [opts.from, opts.to]) {
    if (!TOKENS[sym]) throw new Error(`unsupported token ${sym}; use XOM or USDC`);
  }
  if (!/^\d+(\.\d+)?$/.test(String(opts.amount)) || Number(opts.amount) <= 0) {
    throw new Error(`--amount must be a positive decimal number (got ${JSON.stringify(opts.amount)})`);
  }
  if (!Number.isFinite(opts.slippageBps) || opts.slippageBps < 0 || opts.slippageBps >= 10000) {
    throw new Error("--slippage-bps must be between 0 and 9999");
  }
  if (!Number.isFinite(opts.timeoutSec) || opts.timeoutSec <= 0 || opts.timeoutSec > 300) {
    throw new Error("--timeout-sec must be between 1 and 300");
  }
  return opts;
}

export function buildOrderStruct(meta, { trader, nonce, salt, deadline, referrer, referrer2 }) {
  return {
    trader,
    isBuy: meta.orderSide === "BUY",
    tokenIn: meta.tokenIn,
    tokenOut: meta.tokenOut,
    amountIn: String(meta.signedAmountInWei),
    amountOut: String(meta.signedAmountOutWei),
    price: String(meta.limitPriceInt),
    deadline: String(deadline ?? meta.deadline),
    salt: salt ?? hexlify(randomBytes(32)),
    matchingValidator: MATCHING_VALIDATOR,
    nonce: String(nonce),
    referrer: referrer ?? ZeroAddress,
    referrer2: referrer2 ?? ZeroAddress,
  };
}

export async function signClobOrder({ wallet, meta, nonce, deadline, salt }) {
  const trader = await wallet.getAddress();
  const order = buildOrderStruct(meta, { trader, nonce, deadline, salt });
  const signature = await wallet.signTypedData(EIP712_DOMAIN, ORDER_TYPES, order);
  const orderHash = TypedDataEncoder.hash(EIP712_DOMAIN, ORDER_TYPES, order);
  const recovered = verifyTypedData(EIP712_DOMAIN, ORDER_TYPES, order, signature);
  if (recovered.toLowerCase() !== trader.toLowerCase()) {
    throw new Error(`local EIP-712 signature verification failed (recovered ${recovered})`);
  }
  return {
    order,
    signature,
    orderHash,
    pair: meta.pair,
    quantity: meta.baseQuantity,
    price: meta.limitPrice,
    timeInForce: meta.timeInForce,
  };
}

export function buildExecuteAuthPayload({ action, address, timestamp, params }) {
  return JSON.stringify({ action, address, timestamp, ...params });
}

export async function signExecuteIntent({ wallet, operationId, quoteId, amountIn, quote, tokenIn, tokenOut }) {
  const address = await wallet.getAddress();
  const timestamp = Date.now();
  const signedPayload = buildExecuteAuthPayload({
    action: "UNIVERSAL_SWAP_EXECUTE",
    address,
    timestamp,
    params: {
      operationId,
      quoteId,
      amountIn,
      amountOutMin: quote.amountOutMin,
      tokenIn,
      tokenOut,
      sourceChainId: CHAIN_ID,
      targetChainId: CHAIN_ID,
    },
  });
  const signature = await wallet.signMessage(signedPayload);
  const recovered = verifyMessage(signedPayload, signature);
  if (recovered.toLowerCase() !== address.toLowerCase()) {
    throw new Error(`local EIP-191 execute signature verification failed (recovered ${recovered})`);
  }
  return { signature, timestamp, signedPayload, address };
}

async function fetchJson(url, opts = {}) {
  const resp = await fetch(url, opts);
  const text = await resp.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text };
  }
  return { ok: resp.ok, status: resp.status, body };
}

async function fetchOrderBook() {
  const { ok, body } = await fetchJson(`${API_URL}/api/v1/dex/orderbook/${encodeURIComponent(PAIR)}`);
  if (!ok) return { bids: [], asks: [] };
  const payload = body?.data ?? body;
  return {
    bids: Array.isArray(payload?.bids) ? payload.bids : [],
    asks: Array.isArray(payload?.asks) ? payload.asks : [],
  };
}

function logBook(label, book) {
  const lvl = (level) =>
    level ? `${level.price} x ${level.amount ?? level.quantity}` : "none";
  log(`${label} book: best bid ${lvl(book.bids[0])}; best ask ${lvl(book.asks[0])}`);
}

async function fetchClobQuote({ trader, from, to, amount, slippageBps }) {
  const tokenIn = TOKENS[from];
  const tokenOut = TOKENS[to];
  const body = {
    tokenIn: tokenIn.address,
    tokenInSymbol: from,
    tokenOut: tokenOut.address,
    tokenOutSymbol: to,
    sourceChainId: CHAIN_ID,
    targetChainId: CHAIN_ID,
    walletAddress: trader,
    amountIn: amount,
    maxSlippageBps: slippageBps,
  };
  const res = await fetchJson(`${API_URL}/api/v1/universal-swap/quote`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(
      `quote failed HTTP ${res.status}: ${res.body?.error ?? JSON.stringify(res.body)}`,
    );
  }
  const quotes = Array.isArray(res.body?.quotes) ? res.body.quotes : [];
  const sources = quotes.map((q) => q.source ?? "unknown");
  const clob = quotes.find((q) => q?.clob !== undefined && q?.clob !== null);
  if (!clob) {
    throw new Error(
      `no executable CLOB quote (sources: ${sources.length ? sources.join(", ") : "none"}). ` +
        "The book may be empty/expired, or the book cannot fill the amount inside the slippage band.",
    );
  }
  return {
    operationId: res.body.operationId,
    quote: { ...clob, amountIn: clob.amountIn ?? amount },
    sources,
  };
}

function logQuote(quote, sources, operationId = "") {
  const c = quote.clob;
  log(`quote source=${quote.source} operationId=${operationId} quoteId=${quote.quoteId}`);
  log(`  amountIn=${quote.amountIn} amountOut=${quote.amountOut} amountOutMin=${quote.amountOutMin}`);
  log(
    `  clob side=${c.orderSide} baseQuantity=${c.baseQuantity} limitPrice=${c.limitPrice} ` +
      `priceInt=${c.limitPriceInt} signedIn=${c.signedAmountInWei} signedOut=${c.signedAmountOutWei}`,
  );
  log(
    `  avgPrice=${c.averagePrice} impactBps=${c.priceImpactBps} levelsUsed=${c.levelsUsed} ` +
      `bookSide=${c.bookSide} deadline=${c.deadline} tif=${c.timeInForce}`,
  );
  if (sources.length > 1) log(`  all quote sources: ${sources.join(", ")}`);
}

async function readNonce(trader) {
  const { ok, body } = await fetchJson(
    `${API_URL}/api/v1/dex/orders/nonce/${encodeURIComponent(trader)}`,
  );
  if (!ok) throw new Error(`nonce endpoint failed HTTP ${body?.error ?? body?.status ?? "?"}`);
  const nonce = body?.data?.nonce ?? body?.nonce;
  if (nonce === undefined || nonce === null) throw new Error("nonce endpoint returned no nonce");
  return String(nonce);
}

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
];

async function readTokenBalancesRaw(provider, owner) {
  const xom = new Contract(XOM, ERC20_ABI, provider);
  const usdc = new Contract(USDC, ERC20_ABI, provider);
  const [xomBal, usdcBal, nativeBal] = await Promise.all([
    xom.balanceOf(owner),
    usdc.balanceOf(owner),
    provider.getBalance(owner),
  ]);
  return { XOM: xomBal, USDC: usdcBal, native: nativeBal };
}

async function readAllowance(provider, tokenAddress, owner) {
  const token = new Contract(tokenAddress, ERC20_ABI, provider);
  return token.allowance(owner, DEX_SETTLEMENT);
}

function fmtBalancesRaw(raw) {
  return `XOM=${formatUnits(raw.XOM, 18)} USDC=${formatUnits(raw.USDC, 6)} nativeXOM=${formatUnits(raw.native, 18)}`;
}

function fmtRaw(raw, decimals) {
  return formatUnits(raw, decimals);
}

async function approveExact(wallet, provider, tokenAddress, amountRaw) {
  const connected = wallet.connect(provider);
  const token = new Contract(tokenAddress, ERC20_ABI, connected);
  const tx = await token.approve(DEX_SETTLEMENT, amountRaw, { gasPrice: 2n });
  log(`approve tx ${tx.hash}`);
  const receipt = await tx.wait();
  if (!receipt || receipt.status !== 1) throw new Error("approve transaction reverted");
  log(`approve confirmed in block ${receipt.blockNumber}`);
  return receipt;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    log(
      "usage: node clob-swap-test.mjs --key-dir . --account alan|beth|carl " +
        "--from XOM|USDC --to USDC|XOM --amount <human> [--dry-run|--execute]",
    );
    return;
  }
  const accountName = opts.account.toLowerCase();
  const trader = getAddress(TEST_ACCOUNTS[accountName]);
  const tokenIn = TOKENS[opts.from];
  const tokenOut = TOKENS[opts.to];

  const signer = loadSigner({
    account: accountName,
    keyDir: opts.keyDir,
    keyFile: opts.keyFile,
  });
  if (opts.execute && !signer) {
    throw new Error("--execute requires --key-dir . (or --key-file) with the account's key");
  }

  log(
    `mode=${opts.execute ? "EXECUTE" : "DRY-RUN"} account=${accountName} address=${trader} ` +
      `swap=${opts.from}->${opts.to} amount=${opts.amount} slippageBps=${opts.slippageBps} api=${API_URL}`,
  );
  if (signer) {
    log(`signer loaded and verified for ${signer.address} from ${signer.source} (key not printed)`);
  } else {
    log("no key loaded (read-only dry run; pass --key-dir to verify the signer and signature)");
  }

  const provider = new JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true });
  const net = await provider.getNetwork();
  if (net.chainId !== BigInt(CHAIN_ID)) {
    throw new Error(`wrong chain: expected ${CHAIN_ID}, got ${net.chainId}`);
  }
  const block = await provider.getBlock("latest");
  log(`chain ${CHAIN_ID} block ${block?.number ?? "?"}`);
  const settlement = new Contract(
    DEX_SETTLEMENT,
    ["function paused() view returns (bool)", "function emergencyStop() view returns (bool)"],
    provider,
  );
  const paused = await settlement.paused().catch(() => null);
  const emergencyStop = await settlement.emergencyStop().catch(() => null);
  log(`DEXSettlement ${DEX_SETTLEMENT} paused=${paused} emergencyStop=${emergencyStop}`);
  if (paused === true || emergencyStop === true) {
    throw new Error("DEXSettlement is paused/emergencyStopped — refusing to test");
  }

  const bookBefore = await fetchOrderBook();
  logBook("before", bookBefore);
  const rawBefore = await readTokenBalancesRaw(provider, trader);
  log(`balances before: ${fmtBalancesRaw(rawBefore)}`);

  let quoted = await fetchClobQuote({
    trader,
    from: opts.from,
    to: opts.to,
    amount: opts.amount,
    slippageBps: opts.slippageBps,
  });
  logQuote(quoted.quote, quoted.sources, quoted.operationId);
  let meta = quoted.quote.clob;
  let requiredIn = BigInt(meta.signedAmountInWei);
  let allowance = await readAllowance(provider, tokenIn.address, trader);
  log(
    `allowance ${opts.from} to DEXSettlement: ${fmtRaw(allowance, tokenIn.decimals)} ` +
      `(required for this swap: ${fmtRaw(requiredIn, tokenIn.decimals)})`,
  );

  if (rawBefore[opts.from] < requiredIn) {
    throw new Error(
      `INSUFFICIENT_BALANCE: ${accountName} has ${fmtRaw(rawBefore[opts.from], tokenIn.decimals)} ${opts.from}, ` +
        `needs ${fmtRaw(requiredIn, tokenIn.decimals)} ${opts.from}`,
    );
  }

  if (allowance < requiredIn) {
    if (!opts.execute) {
      log(
        `BLOCKER APPROVAL_REQUIRED: would approve ${fmtRaw(requiredIn, tokenIn.decimals)} ${opts.from} ` +
          "to DEXSettlement, then re-quote and execute",
      );
    } else {
      log(
        `approval short — approving exact ${fmtRaw(requiredIn, tokenIn.decimals)} ${opts.from} ` +
          "to DEXSettlement, then re-quoting",
      );
      await approveExact(signer.wallet, provider, tokenIn.address, requiredIn);
      quoted = await fetchClobQuote({
        trader,
        from: opts.from,
        to: opts.to,
        amount: opts.amount,
        slippageBps: opts.slippageBps,
      });
      logQuote(quoted.quote, quoted.sources, quoted.operationId);
      meta = quoted.quote.clob;
      requiredIn = BigInt(meta.signedAmountInWei);
      allowance = await readAllowance(provider, tokenIn.address, trader);
      if (allowance < requiredIn) {
        log("fresh quote needs more allowance — approving the new exact amount");
        await approveExact(signer.wallet, provider, tokenIn.address, requiredIn);
        quoted = await fetchClobQuote({
          trader,
          from: opts.from,
          to: opts.to,
          amount: opts.amount,
          slippageBps: opts.slippageBps,
        });
        logQuote(quoted.quote, quoted.sources, quoted.operationId);
        meta = quoted.quote.clob;
        requiredIn = BigInt(meta.signedAmountInWei);
        allowance = await readAllowance(provider, tokenIn.address, trader);
        if (allowance < requiredIn) throw new Error("allowance still short after approve");
      }
    }
  }

  let quote = quoted.quote;
  let operationId = quoted.operationId;

  // Build and locally verify the signatures when a signer was provided in
  // dry-run; this proves key/address and EIP-712 domain match without
  // broadcasting anything.
  if (signer && !opts.execute) {
    const nonce = await readNonce(trader);
    const envelope = await signClobOrder({
      wallet: signer.wallet,
      meta,
      nonce,
    });
    log(
      `EIP-712 order signed locally: orderHash=${envelope.orderHash} ` +
        `recovered=${signer.address} (verified, not sent)`,
    );
    const auth = await signExecuteIntent({
      wallet: signer.wallet,
      operationId,
      quoteId: quote.quoteId,
      amountIn: opts.amount,
      quote,
      tokenIn: tokenIn.address,
      tokenOut: tokenOut.address,
    });
    log(
      `EIP-191 execute intent signed locally: address=${auth.address} ` +
        `timestamp=${auth.timestamp} (verified, not sent)`,
    );
  }

  if (!opts.execute) {
    log(`DRY-RUN complete — nothing was approved, submitted, or broadcast (deadline=${meta.deadline})`);
    return;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (Number(meta.deadline) <= nowSec + 2) {
    log("quote deadline too close — fetching a fresh quote");
    quoted = await fetchClobQuote({
      trader,
      from: opts.from,
      to: opts.to,
      amount: opts.amount,
      slippageBps: opts.slippageBps,
    });
    logQuote(quoted.quote, quoted.sources, quoted.operationId);
    quote = quoted.quote;
    operationId = quoted.operationId;
    meta = quoted.quote.clob;
    allowance = await readAllowance(provider, tokenIn.address, trader);
    requiredIn = BigInt(meta.signedAmountInWei);
    if (allowance < requiredIn) {
      throw new Error("allowance became short after re-quote — rerun the command");
    }
  }

  const nonce = await readNonce(trader);
  const envelope = await signClobOrder({
    wallet: signer.wallet,
    meta,
    nonce,
  });
  log(`EIP-712 order signed: orderHash=${envelope.orderHash} nonce=${nonce} deadline=${meta.deadline}`);

  const auth = await signExecuteIntent({
    wallet: signer.wallet,
    operationId,
    quoteId: quote.quoteId,
    amountIn: opts.amount,
    quote,
    tokenIn: tokenIn.address,
    tokenOut: tokenOut.address,
  });

  const execRes = await fetchJson(`${API_URL}/api/v1/universal-swap/execute`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      operationId,
      quoteId: quote.quoteId,
      walletAddress: trader,
      ...auth,
      clobOrder: envelope,
    }),
  });
  if (!execRes.ok) {
    throw new Error(
      `execute failed HTTP ${execRes.status}: ${execRes.body?.error ?? JSON.stringify(execRes.body)}`,
    );
  }
  const eb = execRes.body ?? {};
  log(
    `execute HTTP ${execRes.status}: status=${eb.status} message=${eb.message ?? ""} ` +
      `clobOrderId=${eb.clobOrderId ?? ""} clobOrderHash=${eb.clobOrderHash ?? ""} ` +
      `clobStatus=${eb.clobStatus ?? ""} clobFilledBase=${eb.clobFilledBase ?? ""} ` +
      `settlementQueued=${eb.settlementQueued}`,
  );
  if (eb.clobApprovalRequired === true) {
    throw new Error(
      `execute returned clobApprovalRequired despite pre-approval — rerun the command (approval already sent)`,
    );
  }
  if (!eb.clobOrderId || Number(eb.clobFilledBase ?? 0) <= 0) {
    throw new Error(`execute did not report a matched CLOB fill: ${JSON.stringify(eb)}`);
  }

  // Wait for the validator settlement queue to broadcast DEXSettlement.settleTrade
  // and for the on-chain balances to move.
  log(`waiting up to ${opts.timeoutSec}s for on-chain settlement balance changes...`);
  const waitUntil = Date.now() + opts.timeoutSec * 1000;
  let rawAfter = await readTokenBalancesRaw(provider, trader);
  let moved =
    rawAfter[opts.from] < rawBefore[opts.from] && rawAfter[opts.to] > rawBefore[opts.to];
  while (!moved && Date.now() < waitUntil) {
    await sleep(2000);
    rawAfter = await readTokenBalancesRaw(provider, trader);
    moved =
      rawAfter[opts.from] < rawBefore[opts.from] && rawAfter[opts.to] > rawBefore[opts.to];
  }
  const deltaIn = rawBefore[opts.from] - rawAfter[opts.from];
  const deltaOut = rawAfter[opts.to] - rawBefore[opts.to];
  log(`balances after: ${fmtBalancesRaw(rawAfter)}`);
  log(
    `balance deltas: ${opts.from} ${deltaIn >= 0n ? "-" : "+"}${fmtRaw(deltaIn >= 0n ? deltaIn : -deltaIn, tokenIn.decimals)}; ` +
      `${opts.to} ${deltaOut >= 0n ? "+" : "-"}${fmtRaw(deltaOut >= 0n ? deltaOut : -deltaOut, tokenOut.decimals)}`,
  );

  const bookAfter = await fetchOrderBook();
  logBook("after", bookAfter);
  const trades = await fetchJson(`${API_URL}/api/v1/dex/trades/${encodeURIComponent(PAIR)}?limit=5`);
  const recent = Array.isArray(trades.body?.trades) ? trades.body.trades : [];
  if (recent.length > 0) {
    const t = recent[recent.length - 1];
    log(
      `latest trade: id=${t.id} price=${t.price} amount=${t.amount} side=${t.side} ` +
        `maker=${t.maker} taker=${t.taker}`,
    );
  } else {
    log("latest trade: none returned by /api/v1/dex/trades/XOM/USDC");
  }

  if (!moved) {
    log(
      `RESULT: FAIL — CLOB order matched (${eb.clobOrderId}) but balances did not settle ` +
        `within ${opts.timeoutSec}s. Check validator settlement logs / DEXSettlement.`,
    );
    process.exitCode = 1;
    return;
  }
  log(
    `RESULT: PASS — CLOB swap matched and settled on-chain: ${opts.from}->${opts.to} ` +
      `amount=${opts.amount} orderId=${eb.clobOrderId} orderHash=${eb.clobOrderHash}`,
  );
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main().catch((err) => {
    console.error(`[clob-test] STOPPED: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
