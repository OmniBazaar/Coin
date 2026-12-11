/**
 * Regression tests for the oracle-lag front-run alert (T1, approved
 * 2026-12-12). The detector is pure; these cases pin the pattern and the
 * exclusions that keep it from firing on ordinary trades.
 * @module tests/perpetual/PerpsFrontrunAlert
 */

/* eslint-disable @typescript-eslint/no-var-requires */
const { expect } = require("chai");
const {
  detectFrontRuns,
} = require("../../scripts/ops/perps-frontrun-alert.cjs");

const MARKET = "0x" + "11".repeat(32);

/**
 * Build the canonical suspicious sequence: a long opens at the old mark, the
 * mark rises one step, and the close lands one block later at the new mark.
 * @param overrides - Event fields to replace.
 * @returns The event list.
 */
function scenario(overrides: Record<string, any> = {}) {
  const base = {
    openBlock: 100,
    openEntry: 100n,
    markBlock: 101,
    markPrice: 105n,
    closeBlock: 102,
    closeExit: 105n,
    pnl: 50n,
    side: 0,
  };
  const s: any = { ...base, ...overrides };
  return [
    { type: "mark", blockNumber: 90, logIndex: 0, market: MARKET, price: 100n },
    {
      type: "open",
      blockNumber: s.openBlock,
      logIndex: 0,
      positionId: "0xabc",
      trader: "0x00000000000000000000000000000000000000aa",
      market: MARKET,
      side: s.side,
      entryPrice: s.openEntry,
    },
    {
      type: "mark",
      blockNumber: s.markBlock,
      logIndex: 1,
      market: MARKET,
      price: s.markPrice,
    },
    {
      type: "close",
      blockNumber: s.closeBlock,
      logIndex: 2,
      positionId: "0xabc",
      trader: "0x00000000000000000000000000000000000000aa",
      realizedPnl: s.pnl,
      exitPrice: s.closeExit,
    },
  ];
}

describe("oracle-lag front-run alert", () => {
  it("flags a long opened before a mark increase and closed after it", () => {
    const suspects = detectFrontRuns(scenario(), { windowBlocks: 2 });

    expect(suspects).to.have.length(1);
    expect(suspects[0].side).to.equal("long");
    expect(suspects[0].entryPrice).to.equal("100");
    expect(suspects[0].exitPrice).to.equal("105");
    expect(suspects[0].realizedPnl).to.equal("50");
  });

  it("does not flag a short in a rising market", () => {
    const suspects = detectFrontRuns(
      scenario({ side: 1, pnl: -50n, closeExit: 105n }),
      {
        windowBlocks: 2,
      },
    );

    expect(suspects).to.have.length(0);
  });

  it("flags a short opened before a mark decrease and closed after it", () => {
    const events = scenario({
      side: 1,
      markPrice: 95n,
      closeExit: 95n,
      pnl: 50n,
    });
    const suspects = detectFrontRuns(events, { windowBlocks: 2 });

    expect(suspects).to.have.length(1);
    expect(suspects[0].side).to.equal("short");
  });

  it("does not flag an open too far before the update", () => {
    const suspects = detectFrontRuns(scenario({ openBlock: 80 }), {
      windowBlocks: 2,
    });

    expect(suspects).to.have.length(0);
  });

  it("does not flag a close too far after the update", () => {
    const suspects = detectFrontRuns(scenario({ closeBlock: 110 }), {
      windowBlocks: 2,
    });

    expect(suspects).to.have.length(0);
  });

  it("does not flag a losing close", () => {
    const suspects = detectFrontRuns(scenario({ pnl: 0n }), {
      windowBlocks: 2,
    });

    expect(suspects).to.have.length(0);
  });

  it("does not flag a fill that was not at the old mark", () => {
    const suspects = detectFrontRuns(scenario({ openEntry: 101n }), {
      windowBlocks: 2,
    });

    expect(suspects).to.have.length(0);
  });
});
