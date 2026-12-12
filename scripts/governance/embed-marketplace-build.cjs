#!/usr/bin/env node
/**
 * Refresh the embedded ABI and bytecode in the self-contained marketplace
 * deploy script from the Hardhat artifact.
 *
 * The self-contained script exists so a machine with only node + ethers can
 * deploy (the founder's desktop has no build toolchain). Its copies are
 * therefore hand-maintained unless something rewrites them, and a stale copy
 * deploys stale code silently. This script rewrites the two `const` lines in
 * place, then proves the result matches the artifact byte-for-byte.
 *
 * Usage:
 *   cd Coin && npx hardhat compile && node scripts/governance/embed-marketplace-build.cjs
 *   cd Coin && node scripts/governance/embed-marketplace-build.cjs --check   # verify only
 *
 * Exits non-zero on mismatch in --check mode or when the artifact is missing.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const ARTIFACT = path.join(
  __dirname,
  "..",
  "..",
  "artifacts",
  "contracts",
  "marketplace",
  "OmniMarketplace.sol",
  "OmniMarketplace.json",
);
const TARGET = path.join(__dirname, "deploy-marketplace-v2-selfcontained.cjs");
const EIP170_LIMIT = 24576;

/**
 * Serialize a value the way the target file expects it: one line, no spaces.
 * @param {unknown} value JSON-serializable value.
 * @returns {string} Minified JSON.
 */
function minify(value) {
  return JSON.stringify(value);
}

function main() {
  const checkOnly = process.argv.includes("--check");

  if (!fs.existsSync(ARTIFACT)) {
    console.error(
      `Missing artifact: ${ARTIFACT}\nRun \`npx hardhat compile\` first.`,
    );
    process.exit(1);
  }
  const artifact = JSON.parse(fs.readFileSync(ARTIFACT, "utf8"));
  if (typeof artifact.bytecode !== "string" || artifact.bytecode.length <= 2) {
    console.error("Artifact has no creation bytecode.");
    process.exit(1);
  }
  const runtimeBytes = (artifact.deployedBytecode.length - 2) / 2;
  if (runtimeBytes > EIP170_LIMIT) {
    console.error(
      `Runtime is ${String(runtimeBytes)} bytes, above the EIP-170 limit of ${String(EIP170_LIMIT)}.`,
    );
    process.exit(1);
  }

  const abiLine = `const IMPL_ABI = ${minify(artifact.abi)};`;
  const bytecodeLine = `const IMPL_BYTECODE = ${minify(artifact.bytecode)};`;

  const source = fs.readFileSync(TARGET, "utf8");
  const abiRe = /^const IMPL_ABI = .*;$/m;
  const bytecodeRe = /^const IMPL_BYTECODE = "0x[0-9a-fA-F]*";$/m;
  if (!abiRe.test(source) || !bytecodeRe.test(source)) {
    console.error(
      `Could not find the IMPL_ABI / IMPL_BYTECODE lines in ${TARGET}.`,
    );
    process.exit(1);
  }

  const updated = source
    .replace(abiRe, () => abiLine)
    .replace(bytecodeRe, () => bytecodeLine)
    .replace(
      /^ \* Generated \d{4}-\d{2}-\d{2} from the (?:patched )?OmniMarketplace build \(\d[\d,]* bytes(?: runtime)?\)\. \*\/$/m,
      () => {
        const today = new Date().toISOString().slice(0, 10);
        return ` * Generated ${today} from the OmniMarketplace build (${String(runtimeBytes)} bytes runtime). */`;
      },
    );

  if (checkOnly) {
    if (updated !== source) {
      console.error(
        `Embedded build is stale. Run: node scripts/governance/embed-marketplace-build.cjs`,
      );
      process.exit(1);
    }
    console.log(`Embedded build matches the artifact (${String(runtimeBytes)} bytes runtime).`);
    return;
  }

  if (updated !== source) fs.writeFileSync(TARGET, updated);
  console.log(
    `Embedded build refreshed from the artifact (${String(runtimeBytes)} bytes runtime).`,
  );
}

main();
