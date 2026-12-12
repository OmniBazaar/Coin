/**
 * Regression tests for the T1 deploy economics (approved 2026-12-12).
 *
 * The guard is pure: it compares the maximum one-step mark move with the
 * round-trip taker fee. If the fee does not cover the step, a trader can open
 * immediately before an accepted update and close immediately after it for a
 * risk-free move. These cases pin the approved numbers and the deliberate
 * exception path.
 * @module tests/perpetual/PerpsDeployEconomics
 */

/* eslint-disable @typescript-eslint/no-var-requires */
const { expect } = require("chai");
const {
  frontrunGuard,
  parseBps,
  parseAmount,
  reconcileRiskLimits,
  MIN_DEVIATION_BPS,
  MAX_DEVIATION_BPS,
  MAX_FEE_BPS,
} = require("../../scripts/lib/perps-v2-deploy.cjs");

describe("perps deploy economics guard", () => {
  const market = (feeBps: number) => [{ label: "XOM-USD", feeBps }];

  it("refuses the live 20 bps fee against a 500 bps step", () => {
    const result = frontrunGuard({
      fees: market(20),
      maxDeviationBps: 500,
      allow: false,
    });

    expect(result.ok).to.equal(false);
    expect(result.requiredFeeBps).to.equal(250);
    expect(result.message).to.include("risk-free 460 bps");
  });

  it("accepts the approved 55 bps fee against a 100 bps step", () => {
    const result = frontrunGuard({
      fees: market(55),
      maxDeviationBps: 100,
      allow: false,
    });

    expect(result.ok).to.equal(true);
    expect(result.requiredFeeBps).to.equal(50);
    expect(result.unsafe).to.have.length(0);
    expect(result.atBreakEven).to.have.length(0);
    expect(result.message).to.be.undefined;
  });

  it("accepts 50 bps at 100 bps as break-even but warns for a strict margin", () => {
    const result = frontrunGuard({
      fees: market(50),
      maxDeviationBps: 100,
      allow: false,
    });

    expect(result.ok).to.equal(true);
    expect(result.atBreakEven).to.have.length(1);
    expect(result.message).to.include("55 bps");
  });

  it("accepts an unsafe combination only with the explicit override", () => {
    const unsafe = frontrunGuard({
      fees: market(20),
      maxDeviationBps: 100,
      allow: false,
    });
    const allowed = frontrunGuard({
      fees: market(20),
      maxDeviationBps: 100,
      allow: true,
    });

    expect(unsafe.ok).to.equal(false);
    expect(allowed.ok).to.equal(true);
    expect(allowed.unsafe).to.have.length(1);
  });

  it("bounds the CLI overrides to the contract's accepted ranges", () => {
    expect(parseBps("55", "--taker-fee-bps", 0, MAX_FEE_BPS)).to.equal(55);
    expect(parseBps(undefined, "--taker-fee-bps", 0, MAX_FEE_BPS)).to.be.null;
    expect(() => parseBps("1001", "--taker-fee-bps", 0, MAX_FEE_BPS)).to.throw(
      "between 0 and 1000",
    );
    expect(() =>
      parseBps(
        String(MIN_DEVIATION_BPS - 1),
        "--max-deviation-bps",
        MIN_DEVIATION_BPS,
        MAX_DEVIATION_BPS,
      ),
    ).to.throw("between 100 and 2000");
    expect(() =>
      parseBps(
        String(MAX_DEVIATION_BPS + 1),
        "--max-deviation-bps",
        MIN_DEVIATION_BPS,
        MAX_DEVIATION_BPS,
      ),
    ).to.throw("between 100 and 2000");
  });

  it("parses the book-sizing overrides as positive base units", () => {
    expect(
      parseAmount("5000000000000000000000000", "--max-open-interest"),
    ).to.equal(5_000_000_000_000_000_000_000_000n);
    expect(parseAmount(undefined, "--max-open-interest")).to.be.null;
    expect(() => parseAmount("0", "--max-open-interest")).to.throw(
      "greater than zero",
    );
    expect(() => parseAmount("-1", "--max-open-interest")).to.throw(
      "greater than zero",
    );
  });

  it("pulls the per-position and account caps under the OI cap", () => {
    expect(
      reconcileRiskLimits({
        maxPositionSize: 100n,
        maxOpenInterest: 50n,
        maxAccountNotional: 80n,
      }),
    ).to.deep.equal({ maxPositionSize: 50n, maxAccountNotional: 50n });

    expect(
      reconcileRiskLimits({
        maxPositionSize: 10n,
        maxOpenInterest: 50n,
        maxAccountNotional: 20n,
      }),
    ).to.deep.equal({ maxPositionSize: 10n, maxAccountNotional: 20n });
  });
});
