"use strict";
/**
 * A minimal stand-in for the pieces of the Hardhat Runtime Environment that
 * `deploy-perps-v2.cjs` uses, so the SAME deploy script runs on a machine with
 * only Node and `ethers` — no repository, no `hardhat`, no compile step.
 *
 * Loaded only when `require("hardhat")` fails with MODULE_NOT_FOUND. On a
 * machine with Hardhat installed nothing here is used.
 *
 * What it provides
 *   - `ethers` from the `ethers` package next to the script (the founder's
 *     `ob-keys` folder), with `getContractFactory` added: plain ethers has
 *     `ContractFactory` but not Hardhat's factory resolver.
 *   - `artifacts.readArtifact(name)` from `perps-v2-artifacts.json`, which also
 *     carries the static provenance template the deploy records.
 *   - `config.networks` for the one chain this deploy targets.
 *
 * Linking is done by the byte offsets in the artifact's `linkReferences`, not by
 * a string replace, so a placeholder that appears more than once or is renamed
 * cannot be linked silently wrong.
 *
 * @file hre-standalone.cjs
 */

const fs = require("node:fs");
const path = require("node:path");
const ethers = require("ethers");

/** Where the generated bundle sits, relative to this file. */
const BUNDLE_PATH = path.join(__dirname, "perps-v2-artifacts.json");

/** The only chain this deploy script is allowed to target. */
const NETWORK = {
  mainnet: {
    url: process.env.MAINNET_RPC_URL || "https://rpc.omnicoin.net",
    chainId: 88008,
  },
};

function loadBundle() {
  if (!fs.existsSync(BUNDLE_PATH)) {
    throw new Error(
      `perps-v2-artifacts.json is missing next to the deploy script (expected ${BUNDLE_PATH}).\n` +
        "Download it from the public Coin repository together with deploy-perps-v2.cjs, " +
        "lib/perps-v2-deploy.cjs and lib/provenance.cjs.",
    );
  }
  return JSON.parse(fs.readFileSync(BUNDLE_PATH, "utf8"));
}

const BUNDLE = loadBundle();

/**
 * Resolve a contract by name or fully-qualified name.
 * @param name - `PerpetualSettlement` or `path/File.sol:PerpetualSettlement`.
 * @returns The bundle entry.
 */
function entryFor(name) {
  const bare = name.includes(":") ? name.slice(name.lastIndexOf(":") + 1) : name;
  const entry = BUNDLE.contracts[bare];
  if (entry === undefined) {
    throw new Error(`the artifact bundle has no ${bare}; it carries ${Object.keys(BUNDLE.contracts).join(", ")}`);
  }
  // Refuse a tampered or truncated bundle before signing anything. The
  // creation bytecode can contain a library placeholder, so the hash is over
  // its UTF-8 text rather than a hex value.
  const got = ethers.keccak256(ethers.toUtf8Bytes(entry.bytecode));
  if (got.toLowerCase() !== String(entry.creationKeccak).toLowerCase()) {
    throw new Error(
      `artifact bundle is corrupt: ${bare} creation bytecode is ${got}, bundle says ${entry.creationKeccak}`,
    );
  }
  return entry;
}

/**
 * Replace every library placeholder with its deployed address, using the
 * artifact's recorded byte offsets.
 * @param bytecode - Creation bytecode with `__$...$__` placeholders.
 * @param links - `{ [libraryName]: address }` from the deploy script.
 * @param linkReferences - Hardhat's `linkReferences` map.
 * @returns Linked creation bytecode.
 */
function linkBytecode(bytecode, links, linkReferences) {
  let out = bytecode;
  const wanted = new Set(Object.keys(links));
  for (const file of Object.keys(linkReferences || {})) {
    for (const libName of Object.keys(linkReferences[file])) {
      if (!wanted.has(libName)) continue;
      const address = String(links[libName]).replace(/^0x/i, "").toLowerCase();
      if (!/^[0-9a-f]{40}$/.test(address)) {
        throw new Error(`library ${libName} address is not a 20-byte hex string`);
      }
      for (const ref of linkReferences[file][libName]) {
        const start = 2 + ref.start * 2;
        out = out.slice(0, start) + address + out.slice(start + ref.length * 2);
      }
      wanted.delete(libName);
    }
  }
  if (wanted.size > 0) {
    throw new Error(`no link reference for ${[...wanted].join(", ")} in the artifact bundle`);
  }
  if (out.includes("__$")) {
    throw new Error("linked bytecode still contains a library placeholder");
  }
  return out;
}

/**
 * Hardhat-compatible factory resolver.
 * @param name - Contract name or fully-qualified name.
 * @param signerOrOptions - A signer, or `{ signer, libraries }`.
 * @returns A ContractFactory bound to the signer.
 */
async function getContractFactory(name, signerOrOptions) {
  const entry = entryFor(name);
  let signer;
  let libraries = {};
  if (
    signerOrOptions !== null &&
    typeof signerOrOptions === "object" &&
    ("signer" in signerOrOptions || "libraries" in signerOrOptions)
  ) {
    signer = signerOrOptions.signer;
    libraries = signerOrOptions.libraries || {};
  } else {
    signer = signerOrOptions;
  }
  const bytecode = linkBytecode(entry.bytecode, libraries, entry.linkReferences);
  return new ethers.ContractFactory(entry.abi, bytecode, signer);
}

/** Attach the Hardhat-only helper to a shallow copy of the ethers module. */
const ethersWithFactories = { ...ethers, getContractFactory };

module.exports = {
  ethers: ethersWithFactories,
  artifacts: {
    /**
     * Return the frozen artifact, augmented with its static provenance
     * template so the deploy records where the bytecode came from.
     * @param name - Contract name.
     * @returns The artifact.
     */
    readArtifact: async (name) => {
      const entry = entryFor(name);
      return {
        contractName: entry.contractName,
        sourceName: entry.sourceName,
        abi: entry.abi,
        bytecode: entry.bytecode,
        deployedBytecode: entry.deployedBytecode,
        linkReferences: entry.linkReferences,
        deployedLinkReferences: entry.deployedLinkReferences,
        ...(entry.provenanceTemplate !== undefined && {
          provenanceTemplate: entry.provenanceTemplate,
        }),
      };
    },
  },
  config: { networks: NETWORK },
  network: { name: "mainnet" },
  __bundle: BUNDLE,
};
