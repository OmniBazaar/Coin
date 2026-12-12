/**
 * Separate Hardhat config for the vendored Safe v1.4.1 contracts.
 *
 * Safe v1.4.1 was audited and released with solc 0.7.6 (optimizer runs 200,
 * no viaIR). Its `execTransaction` assembly hits a stack-too-deep under the
 * 0.8.24 + viaIR toolchain used by the rest of Coin, so it gets its own
 * compiler and its own source/artifact roots. evmVersion is "berlin", the
 * closest pre-Paris target 0.7.6 supports; OmniCoin runs Paris, which is a
 * superset for these opcodes. (An earlier comment said "london" — the setting
 * was always berlin, and the deployed bytecode hashes prove it.)
 */
require("@nomicfoundation/hardhat-toolbox");

module.exports = {
  solidity: {
    version: "0.7.6",
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: "berlin",
    },
  },
  paths: {
    sources: "./contracts-safe",
    artifacts: "./artifacts-safe",
    cache: "./cache-safe",
  },
};
