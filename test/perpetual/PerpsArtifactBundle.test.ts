/**
 * The standalone (founder laptop) deploy path runs from
 * `scripts/lib/perps-v2-artifacts.json`. That bundle is generated, and a stale
 * bundle would deploy old bytecode while every source-level test still passes.
 * This test binds the bundle to the compiled artifact: if a Solidity change
 * moves the implementation, the bundle must be regenerated in the same commit.
 *
 * @module tests/perpetual/PerpsArtifactBundle
 */

/* eslint-disable @typescript-eslint/no-var-requires */
const { expect } = require("chai");
const { readFileSync, existsSync } = require("node:fs");
const { join } = require("node:path");

const ROOT = join(__dirname, "..", "..");
const BUNDLE = join(ROOT, "scripts", "lib", "perps-v2-artifacts.json");
const EIP170_LIMIT = 24576;

/**
 * Load the generated bundle.
 * @returns The parsed bundle.
 */
function readBundle() {
  expect(existsSync(BUNDLE), "run node scripts/founder/build-perps-artifacts.cjs").to.equal(true);
  return JSON.parse(readFileSync(BUNDLE, "utf8"));
}

/**
 * Load the compiled artifact the bundle is supposed to mirror.
 * @param name - Contract name.
 * @returns The artifact with bytecode fields.
 */
function artifactFor(name) {
  const files = {
    PerpetualAccounting: join(
      ROOT, "artifacts", "contracts", "perpetual", "PerpetualAccounting.sol", "PerpetualAccounting.json",
    ),
    PerpetualSettlement: join(
      ROOT, "artifacts", "contracts", "perpetual", "PerpetualSettlement.sol", "PerpetualSettlement.json",
    ),
    ERC1967Proxy: join(
      ROOT, "artifacts", "@openzeppelin", "contracts", "proxy", "ERC1967",
      "ERC1967Proxy.sol", "ERC1967Proxy.json",
    ),
  };
  return JSON.parse(readFileSync(files[name], "utf8"));
}

describe("perps standalone artifact bundle", () => {
  it("is bound to the compiled bytecode and the EIP-170 limit", () => {
    const bundle = readBundle();
    const settlement = bundle.contracts.PerpetualSettlement;
    const artifact = artifactFor("PerpetualSettlement");
    expect(settlement.bytecode).to.equal(artifact.bytecode);
    expect(settlement.deployedBytecode).to.equal(artifact.deployedBytecode);
    const size = (settlement.deployedBytecode.length - 2) / 2;
    expect(size).to.be.at.most(EIP170_LIMIT);
    expect(size).to.equal(24510);
  });

  it('pins the reviewed storage layout of the implementation', () => {
    const bundle = readBundle();
    // Reviewed 2026-12-14: no storage variable moved in the unit-accounting
    // upgrade. An upgrade tool/build that changes this hash must be re-reviewed.
    expect(bundle.contracts.PerpetualSettlement.storageLayoutKeccak).to.equal(
      '0x76b74f141a6a29689733e48e401ad8b6272448320370202c01aeea3090bb55e5',
    );
  });

  it("carries the forwarder the manifest records", () => {
    const bundle = readBundle();
    expect(bundle.integration.OmniForwarder.toLowerCase()).to.equal(
      bundle.manifest.contracts.OmniForwarder.toLowerCase(),
    );
    expect(bundle.chainId).to.equal(88008);
  });

  it("has an offset link reference for the accounting library", () => {
    const bundle = readBundle();
    const settlement = bundle.contracts.PerpetualSettlement;
    const refs = Object.keys(settlement.linkReferences ?? {}).flatMap((file) =>
      Object.keys(settlement.linkReferences[file]),
    );
    expect(refs).to.include("PerpetualAccounting");
    expect(settlement.bytecode).to.include("__$");
  });
});
