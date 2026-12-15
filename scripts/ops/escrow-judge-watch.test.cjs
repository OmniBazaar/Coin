"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SCRIPT = path.join(__dirname, "escrow-judge-watch.cjs");
const {
  buildAlerts,
  normalizeEvents,
  loadEscrowAddress,
} = require("./escrow-judge-watch.cjs");

test("fixture addition emits exactly one escrow.judge.added alert", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "escrow-watch-"));
  const fixture = path.join(dir, "events.json");
  fs.writeFileSync(
    fixture,
    JSON.stringify([
      {
        chainId: 88008,
        contract: "0x7144B011ce241eecA38CD0c4948777B761985864",
        blockNumber: 123,
        transactionHash: "0x" + "ab".repeat(32),
        logIndex: 0,
        event: { judge: "0xB475206e51E99a4D4905751a02A12eA5E052B94d", allowed: true },
      },
    ]),
  );
  const result = spawnSync(process.execPath, [SCRIPT, "--fixture", fixture], {
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  const alertLines = result.stderr
    .split("\n")
    .filter((line) => line.includes("sentryAlert: escrow.judge.added"));
  assert.equal(alertLines.length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("no fixture events exits 0 with no alerts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "escrow-watch-"));
  const fixture = path.join(dir, "empty.json");
  fs.writeFileSync(fixture, "[]");
  const result = spawnSync(process.execPath, [SCRIPT, "--fixture", fixture], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0);
  assert.equal(result.stderr.trim(), "");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("normalizeEvents decodes raw topics via the ABI", () => {
  const { ethers } = require("ethers");
  const iface = new ethers.Interface([
    "event VerdictJudgeUpdated(address indexed judge, bool allowed)",
  ]);
  const judge = "0xB475206e51E99a4D4905751a02A12eA5E052B94d";
  const encoded = iface.encodeEventLog("VerdictJudgeUpdated", [judge, true]);
  const events = normalizeEvents([
    {
      chainId: 88008,
      address: "0x7144B011ce241eecA38CD0c4948777B761985864",
      topics: encoded.topics,
      data: encoded.data,
      blockNumber: 7,
      transactionHash: "0x" + "cd".repeat(32),
      logIndex: 2,
    },
  ]);
  assert.equal(events.length, 1);
  assert.equal(events[0].judge, ethers.getAddress(judge));
  assert.equal(events[0].allowed, true);
  const alerts = buildAlerts(events);
  assert.equal(alerts[0].key, "escrow.judge.added");
});

test("removal events are alerted separately", () => {
  const alerts = buildAlerts(
    normalizeEvents([
      {
        chainId: 88008,
        event: { judge: "0xB475206e51E99a4D4905751a02A12eA5E052B94d", allowed: false },
      },
    ]),
  );
  assert.equal(alerts[0].key, "escrow.judge.removed");
});

test("loadEscrowAddress resolves the OmniCoin EscrowV2 deployment", () => {
  assert.equal(
    loadEscrowAddress("mainnet.json").toLowerCase(),
    "0x7144b011ce241eeca38cd0c4948777b761985864",
  );
});
