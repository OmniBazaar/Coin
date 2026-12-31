import test from "node:test";
import assert from "node:assert/strict";
import { evaluateSnapshot } from "./rewards-liveness-monitor.mjs";

const base = {
  nowSec: 1_000_000,
  paused: false,
  currentEpoch: 12_000_100,
  lastProcessedEpoch: 12_000_099,
  activeAtLast: 5,
  lastActiveEpoch: 12_000_099,
  lastActiveTs: 999_990,
  expectedOverflow: 14_320_980_000_000_000_000n,
  lastOverflowEpoch: 12_000_099,
  lastOverflowTs: 999_990,
  lookbackBlocks: 900,
};

test("healthy snapshot has no alerts", () => {
  assert.deepEqual(evaluateSnapshot(base), []);
});

test("brief activeValidators == 0 epoch within threshold does not page", () => {
  const alerts = evaluateSnapshot({ ...base, activeAtLast: 0 });
  assert.ok(!alerts.some((a) => a.key === "rewards.activity.active_zero"));
});

test("activeValidators == 0 persisting past threshold raises active_zero", () => {
  const alerts = evaluateSnapshot({
    ...base,
    activeAtLast: 0,
    lastActiveTs: 999_000,
  });
  assert.ok(alerts.some((a) => a.key === "rewards.activity.active_zero"));
});

test("stale last active epoch raises active_zero", () => {
  const alerts = evaluateSnapshot({ ...base, lastActiveTs: 999_000 });
  assert.ok(alerts.some((a) => a.key === "rewards.activity.active_zero"));
});

test("stalled epoch processing raises processing_stalled", () => {
  const alerts = evaluateSnapshot({ ...base, lastProcessedEpoch: 11_999_900 });
  assert.ok(alerts.some((a) => a.key === "rewards.epoch.processing_stalled"));
});

test("stalled overflow raises overflow stall only when expected > 0", () => {
  const stalled = { ...base, lastOverflowEpoch: 11_999_000, lastOverflowTs: 990_000 };
  assert.ok(evaluateSnapshot(stalled).some((a) => a.key === "rewards.overflow.stalled"));
  const zeroExpected = { ...stalled, expectedOverflow: 0n };
  assert.ok(!evaluateSnapshot(zeroExpected).some((a) => a.key === "rewards.overflow.stalled"));
});

test("disabled overflow routing suppresses overflow stall even when caps leave a gap", () => {
  const stalled = { ...base, lastOverflowEpoch: 11_999_000, lastOverflowTs: 990_000 };
  const disabled = { ...stalled, overflowEnabled: false };
  assert.ok(!evaluateSnapshot(disabled).some((a) => a.key === "rewards.overflow.stalled"));
  // Historical snapshots without the field keep the old enabled behaviour.
  assert.ok(evaluateSnapshot(stalled).some((a) => a.key === "rewards.overflow.stalled"));
});

test("paused contract raises paused", () => {
  assert.ok(evaluateSnapshot({ ...base, paused: true }).some((a) => a.key === "rewards.contract.paused"));
});
