/**
 * End-to-end test of the Safe execution path against a locally deployed Safe
 * v1.4.1. The perps deployment makes the 3-of-5 Safe the only account that can
 * grant ORACLE_ROLE/LIQUIDATOR_ROLE, so the signing and packing must be proven,
 * not assumed: a wrong signature order or v value reverts on chain.
 *
 * Deploys the real vendored Safe contracts from `artifacts-safe/`, creates a
 * 3-of-5 proxy with five local signers, then executes a call through the same
 * library the founder-run CLI uses.
 *
 * @module tests/SafeExec
 */

/* eslint-disable @typescript-eslint/no-var-requires */
const { expect } = require("chai");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const hre = require("hardhat");
const { signAndExecute, readSafe, packSignatures, signHash, transactionHash } =
  require("../scripts/lib/safe-tx.cjs");

const ROOT = join(__dirname, "..");
const SAFE_ARTIFACTS = join(ROOT, "artifacts-safe", "contracts-safe");

/**
 * Load one vendored Safe artifact.
 * @param relative - Path under artifacts-safe/contracts-safe.
 * @returns The artifact.
 */
function artifact(relative) {
  return JSON.parse(readFileSync(join(SAFE_ARTIFACTS, relative), "utf8"));
}

/**
 * Build five local signers that can sign raw hashes. Hardhat's JsonRpcSigner
 * cannot (it has no signingKey), so derive the same accounts from the network
 * mnemonic and connect them to the in-process provider.
 * @returns Five connected HD wallets.
 */
function localSigners() {
  const { ethers } = hre;
  const accounts = hre.network.config.accounts;
  const phrase =
    accounts !== null && typeof accounts === "object" && typeof accounts.mnemonic === "string"
      ? accounts.mnemonic
      : "test test test test test test test test test test test junk";
  const out = [];
  for (let i = 0; i < 5; i++) {
    out.push(
      ethers.HDNodeWallet.fromPhrase(phrase, "", `m/44'/60'/0'/0/${i}`).connect(ethers.provider),
    );
  }
  return out;
}

/**
 * Deploy a 3-of-5 Safe with the given signers.
 * @param signers - Five signer objects.
 * @returns `{ safeAddress, safe, owners, threshold }`.
 */
async function deploySafe(signers) {
  const { ethers } = hre;
  const owners = signers.map((s) => s.address).sort((a, b) =>
    a.toLowerCase() < b.toLowerCase() ? -1 : 1,
  );

  const singletonArtifact = artifact("Safe.sol/Safe.json");
  const Singleton = new ethers.ContractFactory(
    singletonArtifact.abi, singletonArtifact.bytecode, signers[0],
  );
  const singleton = await Singleton.deploy();
  await singleton.waitForDeployment();

  const proxyArtifact = artifact("proxies/SafeProxy.sol/SafeProxy.json");
  const Proxy = new ethers.ContractFactory(proxyArtifact.abi, proxyArtifact.bytecode, signers[0]);
  const proxy = await Proxy.deploy(await singleton.getAddress());
  await proxy.waitForDeployment();
  const safeAddress = await proxy.getAddress();

  const safeArtifact = artifact("Safe.sol/Safe.json");
  const safe = new ethers.Contract(safeAddress, safeArtifact.abi, signers[0]);
  await (
    await safe.setup(owners, 3, ethers.ZeroAddress, "0x", ethers.ZeroAddress, ethers.ZeroAddress, 0, ethers.ZeroAddress)
  ).wait();

  return { safeAddress, safe, owners, threshold: 3 };
}

describe("Safe execution (3-of-5)", () => {
  it("executes a call with three sorted owner signatures and advances the nonce", async () => {
    const { ethers } = hre;
    const five = localSigners();
    const { safeAddress, owners, threshold } = await deploySafe(five);

    // Observable through the ABI the vendored artifact actually carries:
    // adding an owner changes getOwners(), which readSafe already reads.
    const extraOwner = "0x000000000000000000000000000000000000dEaD";
    const data = new ethers.Interface(["function addOwnerWithThreshold(address,uint256)"])
      .encodeFunctionData("addOwnerWithThreshold", [extraOwner, 3]);

    // Three keys, deliberately not the first three by index, so the sort in
    // packSignatures is what makes the set valid.
    const wallets = [five[4], five[0], five[2]];

    const result = await signAndExecute({
      provider: ethers.provider,
      safeAddress,
      tx: { to: safeAddress, data },
      wallets,
      executor: five[0],
      simulateOnly: false,
      gasLimit: 500_000,
    });

    expect(result.receipt.status).to.equal(1);
    const after = await readSafe(ethers.provider, safeAddress);
    expect(after.nonce).to.equal(1);
    expect(after.owners.length).to.equal(6);
    expect(after.owners.map((o) => o.toLowerCase())).to.include(extraOwner.toLowerCase());
    expect(threshold).to.equal(3);
    expect(owners.length).to.equal(5);
  });

  it("refuses to sign with fewer keys than the threshold", async () => {
    const { ethers } = hre;
    const signers = localSigners();
    const { safeAddress } = await deploySafe(signers);
    const data = new ethers.Interface(["function pause()"]).encodeFunctionData("pause", []);

    let message = "";
    try {
      await signAndExecute({
        provider: ethers.provider,
        safeAddress,
        tx: { to: safeAddress, data },
        wallets: [signers[0], signers[1]],
        executor: signers[0],
        simulateOnly: true,
      });
    } catch (error) {
      message = error.message;
    }
    expect(message).to.include("need 3 owner signatures, got 2");
  });

  it("produces a signature set the Safe accepts, and rejects one that is out of order", async () => {
    const { ethers } = hre;
    const signers = localSigners();
    const { safeAddress, safe } = await deploySafe(signers);
    const handler = "0x000000000000000000000000000000000000bEEF";
    const data = new ethers.Interface(["function setFallbackHandler(address)"])
      .encodeFunctionData("setFallbackHandler", [handler]);
    const wallets = [signers[0], signers[2], signers[4]];

    const hash = await transactionHash(safe, { to: safeAddress, data }, await safe.nonce());
    const signed = await signHash(wallets, hash);
    const good = packSignatures(signed);
    const bad = packSignatures([...signed].reverse());

    // The call the library makes must pass; the unsorted set must not.
    await safe.connect(signers[0]).execTransaction.staticCall(
      safeAddress, 0, data, 0, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, good,
    );
    let reverted = false;
    try {
      await safe.connect(signers[0]).execTransaction.staticCall(
        safeAddress, 0, data, 0, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, bad,
      );
    } catch {
      reverted = true;
    }
    expect(reverted, "unsorted signatures must be rejected by GS020/GS026").to.equal(true);
  });
});
