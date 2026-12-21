import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Wallet, verifyMessage, verifyTypedData } from "ethers";
import {
  DEX_SETTLEMENT,
  EIP712_DOMAIN,
  ORDER_TYPES,
  TEST_ACCOUNTS,
  TOKENS,
  buildOrderStruct,
  buildExecuteAuthPayload,
  findKeyForAddress,
  loadSigner,
  parseArgs,
  signClobOrder,
  signExecuteIntent,
} from "./clob-swap-test.mjs";

const META = {
  pair: "XOM/USDC",
  orderSide: "SELL",
  baseQuantity: "1.0",
  limitPrice: "0.00004813",
  limitPriceInt: "4813",
  signedAmountInWei: "1000000000000000000",
  signedAmountOutWei: "48",
  amountOutMin: "0.047",
  priceImpactBps: 0,
  averagePrice: "0.00004800",
  levelsUsed: 1,
  bookSide: "bids",
  deadline: 2000000000,
  timeInForce: "IOC",
  tokenIn: TOKENS.XOM.address,
  tokenOut: TOKENS.USDC.address,
};

test("parseArgs defaults to dry-run and validates the test accounts", () => {
  const opts = parseArgs([
    "--key-dir", ".",
    "--account", "alan",
    "--from", "usdc",
    "--to", "xom",
    "--amount", "1",
  ]);
  assert.equal(opts.execute, false);
  assert.equal(opts.from, "USDC");
  assert.equal(opts.to, "XOM");
  assert.equal(opts.slippageBps, 100);
  assert.equal(opts.timeoutSec, 45);
  assert.equal(parseArgs(["--account", "beth", "--from", "XOM", "--to", "USDC", "--amount", "20000", "--execute"]).execute, true);
  assert.throws(() => parseArgs(["--account", "rick", "--from", "XOM", "--to", "USDC", "--amount", "1"]));
  assert.throws(() => parseArgs(["--account", "alan", "--from", "XOM", "--to", "XOM", "--amount", "1"]));
  assert.throws(() => parseArgs(["--account", "alan", "--from", "XOM", "--to", "USDC", "--amount", "-1"]));
  assert.throws(() => parseArgs(["--account", "alan", "--from", "XOM", "--to", "USDC", "--amount", "1", "--bogus"]));
});

test("test account addresses are the three approved testers", () => {
  assert.equal(TEST_ACCOUNTS.alan.toLowerCase(), "0x2adee9a4336917ec6b2ff10ef0dae3fa810576d0");
  assert.equal(TEST_ACCOUNTS.beth.toLowerCase(), "0x94c660fad1d6f48bfe681c89e6a063c79a2ed95a");
  assert.equal(TEST_ACCOUNTS.carl.toLowerCase(), "0x70c9acd75d7a4fa8b492cbcdaceec6b7e4ddff89");
});

test("findKeyForAddress selects by derived address, not filename", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "clob-test-"));
  try {
    const w = Wallet.createRandom();
    writeFileSync(path.join(dir, "not-alan.txt"), "not a key");
    writeFileSync(path.join(dir, "inverted-name.pk"), w.privateKey);
    const found = findKeyForAddress(dir, w.address);
    assert.equal(found.source, "inverted-name.pk");
    assert.equal(found.address, w.address);
    assert.throws(() => findKeyForAddress(dir, TEST_ACCOUNTS.alan));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadSigner refuses a key file for the wrong account", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "clob-test-"));
  try {
    const w = Wallet.createRandom();
    const keyFile = path.join(dir, "alan.pk");
    writeFileSync(keyFile, w.privateKey);
    assert.throws(() => loadSigner({ account: "alan", keyFile }), /derives .* not alan/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLOB order EIP-712 struct matches the DEXSettlement domain and verifies recovery", async () => {
  const wallet = Wallet.createRandom();
  const envelope = await signClobOrder({
    wallet,
    meta: META,
    nonce: "7363886579174433",
    salt: `0x${"11".repeat(32)}`,
  });
  assert.equal(envelope.order.trader, wallet.address);
  assert.equal(envelope.order.isBuy, false);
  assert.equal(envelope.order.tokenIn, TOKENS.XOM.address);
  assert.equal(envelope.order.tokenOut, TOKENS.USDC.address);
  assert.equal(envelope.order.amountIn, META.signedAmountInWei);
  assert.equal(envelope.order.amountOut, META.signedAmountOutWei);
  assert.equal(envelope.order.price, META.limitPriceInt);
  assert.equal(envelope.order.deadline, String(META.deadline));
  assert.equal(envelope.order.matchingValidator, "0x0000000000000000000000000000000000000001");
  assert.equal(EIP712_DOMAIN.verifyingContract, DEX_SETTLEMENT);
  assert.equal(EIP712_DOMAIN.chainId, 88008);
  assert.equal(EIP712_DOMAIN.version, "3");
  const recovered = verifyTypedData(EIP712_DOMAIN, ORDER_TYPES, envelope.order, envelope.signature);
  assert.equal(recovered.toLowerCase(), wallet.address.toLowerCase());
  assert.equal(envelope.pair, "XOM/USDC");
  assert.equal(envelope.quantity, "1.0");
  assert.equal(envelope.price, "0.00004813");
  assert.equal(envelope.timeInForce, "IOC");
});

test("buy-side order maps USDC input to BUY XOM with exact amounts", () => {
  const order = buildOrderStruct(
    {
      ...META,
      orderSide: "BUY",
      tokenIn: TOKENS.USDC.address,
      tokenOut: TOKENS.XOM.address,
      signedAmountInWei: "999999",
      signedAmountOutWei: "19565642731363725298376",
      limitPriceInt: "5111",
    },
    { trader: TEST_ACCOUNTS.alan, nonce: "7" },
  );
  assert.equal(order.isBuy, true);
  assert.equal(order.tokenIn, TOKENS.USDC.address);
  assert.equal(order.tokenOut, TOKENS.XOM.address);
  assert.equal(order.amountIn, "999999");
  assert.equal(order.price, "5111");
  assert.equal(order.deadline, String(META.deadline));
});

test("execute intent signs the exact canonical payload and recovers the wallet", async () => {
  const wallet = Wallet.createRandom();
  const quote = { quoteId: "q1", amountOut: "0.000048", amountOutMin: "0.000047" };
  const auth = await signExecuteIntent({
    wallet,
    operationId: "op1",
    quoteId: "q1",
    amountIn: "1",
    quote,
    tokenIn: TOKENS.XOM.address,
    tokenOut: TOKENS.USDC.address,
  });
  const parsed = JSON.parse(auth.signedPayload);
  assert.equal(parsed.action, "UNIVERSAL_SWAP_EXECUTE");
  assert.equal(parsed.address, wallet.address);
  assert.equal(parsed.operationId, "op1");
  assert.equal(parsed.quoteId, "q1");
  assert.equal(parsed.amountIn, "1");
  assert.equal(parsed.amountOutMin, "0.000047");
  assert.equal(parsed.tokenIn, TOKENS.XOM.address);
  assert.equal(parsed.tokenOut, TOKENS.USDC.address);
  assert.equal(parsed.sourceChainId, 88008);
  assert.equal(parsed.targetChainId, 88008);
  assert.equal(auth.timestamp, parsed.timestamp);
  assert.equal(
    auth.signedPayload,
    buildExecuteAuthPayload({
      action: "UNIVERSAL_SWAP_EXECUTE",
      address: wallet.address,
      timestamp: auth.timestamp,
      params: {
        operationId: "op1",
        quoteId: "q1",
        amountIn: "1",
        amountOutMin: "0.000047",
        tokenIn: TOKENS.XOM.address,
        tokenOut: TOKENS.USDC.address,
        sourceChainId: 88008,
        targetChainId: 88008,
      },
    }),
  );
  assert.equal(verifyMessage(auth.signedPayload, auth.signature), wallet.address);
});
