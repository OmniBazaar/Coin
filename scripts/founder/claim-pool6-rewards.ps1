# claim-pool6-rewards.ps1 — Windows PowerShell 5.1 / PowerShell 7
#
# Claim LiquidityOverflowPool pool-6 rewards owed to 0x213490a7… (the retired
# omnirick wallet, whose key the intruder copied) and sweep EVERY XOM in that
# wallet to the president successor 0x062A30E7…222C, in the same run.
#
# THIS IS THE KEY-DISCOVERY TEMPLATE for every command handed to the founder's
# laptop. The key is NEVER pasted, never a command-line argument, never read
# with Read-Host, and never printed. The script scans C:\Users\rickc\ob-keys,
# derives the address of every candidate key file, and selects the file whose
# address is the intended sender. File names are not evidence: deployer.pk is
# also the name of the compromised key.
#
# Flow:
#   1. a keyless read-only dry run (nothing signed, no key read);
#   2. one confirmation prompt (the word YES, not a key);
#   3. discovery by address, then claim + sweep, with the key held in the Node
#      process environment only and deleted before exit.
#
# Safety built in, not optional:
#   - the key must derive 0x213490a7… exactly, or the script refuses to sign;
#   - on a miss it prints only file names and derived addresses (addresses are
#     not secret) and exits 1;
#   - the destination is a constant inside the script (president), not an
#     argument, so there is no way to make it pay a different address;
#   - the sweep amount is read from the token after the claim, so nothing is left
#     behind for the next claimant.
#
# REQUIREMENTS: Node.js 18 or newer on PATH, and the `ethers` v6 package inside
# the key folder (default C:\Users\rickc\ob-keys). If it is missing:
#   cd C:\Users\rickc\ob-keys ; npm install ethers@6
#
# USAGE (do not paste a key on the command line):
#   powershell -ExecutionPolicy Bypass -File .\claim-pool6-rewards.ps1
#
# Optional: -KeyFolder "D:\somewhere" if the key files and node_modules live
# somewhere else.

param(
  [string]$KeyFolder = "C:\Users\rickc\ob-keys"
)

$ErrorActionPreference = "Stop"

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw "node is not on PATH. Install Node.js 18+ and reopen PowerShell."
}
if (-not (Test-Path (Join-Path $KeyFolder "node_modules\ethers"))) {
  throw "ethers v6 not found under $KeyFolder\node_modules. Run:  cd `"$KeyFolder`" ; npm install ethers@6"
}

$scriptPath = Join-Path $KeyFolder "claim-pool6.cjs"

# --- the payload -----------------------------------------------------------
# Single-quoted here-string: PowerShell performs no interpolation, so every $
# and backtick below reaches Node exactly as written.
$payload = @'
// Claim LiquidityOverflowPool pool-6 rewards owed to 0x213490a7… and sweep every
// XOM to the president successor.
//
// Key handling: the key is read from a file under OB_KEY_FOLDER, selected by
// DERIVED ADDRESS, never printed, held in process.env only, and deleted before
// exit. Run with --sign to sign; the default is a keyless dry run.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { JsonRpcProvider, Wallet, Contract, formatEther, computeAddress } = require("ethers");

const RPC = "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const POOL = "0x3e3FB3416236fCab0dB9A45171c5532Aff665EC8";
const FROM = "0x213490a7c0e1681ad4239fbbe829994aeeecd193";
const TO = "0x062A30E755cC3633EeCd3cDa505725aa50ef222C"; // president
const XOM = "0x1eE61487F08F715055358A1F020A86c9E571ED78";
const POOL_ID = 6;
const SIGN = process.argv.includes("--sign");
const DISCOVER_ONLY = process.argv.includes("--discover-only");
const KEY_FOLDER = process.env.OB_KEY_FOLDER || "C:\\Users\\rickc\\ob-keys";

const POOL_ABI = [
  "function pendingRewards(uint256 poolId, address user) view returns (uint256 immediate, uint256 vested, uint256 vestingRemaining)",
  "function claimRewards(uint256 poolId)",
];
const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
];

// Always clear the key from the environment, however the process ends.
process.on("exit", () => { try { delete process.env.OB_PK; } catch { /* ignore */ } });

/**
 * List candidate key files: *.pk, *.key, *.txt, and extensionless files.
 * Only small regular files; a huge binary is not a key.
 */
function candidateFiles() {
  const out = [];
  for (const name of fs.readdirSync(KEY_FOLDER)) {
    let st;
    try {
      st = fs.statSync(path.join(KEY_FOLDER, name));
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > 4096) continue;
    const ext = path.extname(name).toLowerCase();
    if (ext === ".pk" || ext === ".key" || ext === ".txt" || ext === "") out.push(name);
  }
  return out;
}

/**
 * Find the file whose key derives FROM. Prints file names and derived
 * addresses only (addresses are not secret), never the key.
 * @returns The 64-hex key (without 0x) for the matching file.
 */
function discoverKey() {
  const found = [];
  for (const file of candidateFiles()) {
    let raw;
    try {
      raw = fs.readFileSync(path.join(KEY_FOLDER, file), "utf8").trim();
    } catch {
      continue;
    }
    const hex = raw.replace(/^0x/i, "");
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) continue;
    try {
      found.push({ file, address: computeAddress("0x" + hex), hex });
    } catch {
      // Not a valid secp256k1 scalar: not a key file.
    }
  }

  const match = found.find((x) => x.address.toLowerCase() === FROM.toLowerCase());
  if (!match) {
    console.log("No file in " + KEY_FOLDER + " derives " + FROM + ".");
    console.log("Candidate key files (file name -> derived address):");
    if (found.length === 0) {
      console.log("  (none found: no 64-hex key in *.pk, *.key, *.txt or extensionless files)");
    } else {
      for (const x of found) console.log("  " + x.file + "  ->  " + x.address);
    }
    console.log("Refusing to sign. Nothing was sent.");
    process.exit(1);
  }
  console.log("key file          ", match.file, "(derives the intended address)");
  return match.hex;
}

(async () => {
  if (DISCOVER_ONLY) {
    process.env.OB_PK = discoverKey();
    console.log("discover-only: key file selected; nothing signed");
    delete process.env.OB_PK;
    return;
  }

  const provider = new JsonRpcProvider(RPC, CHAIN_ID, { staticNetwork: true });
  const pool = new Contract(POOL, POOL_ABI, provider);
  const xom = new Contract(XOM, ERC20_ABI, provider);

  const [immediate, vested, remaining] = await pool.pendingRewards(POOL_ID, FROM);
  const claimable = immediate + vested;
  let balance = await xom.balanceOf(FROM);
  const native = await provider.getBalance(FROM);

  console.log("wallet            ", FROM);
  console.log("destination       ", TO, "(president)");
  console.log("claimable now     ", formatEther(claimable), "XOM");
  console.log("still vesting     ", formatEther(remaining), "XOM");
  console.log("erc20 balance     ", formatEther(balance), "XOM");
  console.log("native gas balance", formatEther(native), "XOM");

  if (claimable === 0n && balance === 0n) {
    console.log("nothing to claim or sweep; exiting");
    return;
  }

  if (!SIGN) {
    if (claimable > 0n) {
      const data = pool.interface.encodeFunctionData("claimRewards", [POOL_ID]);
      await provider.call({ from: FROM, to: POOL, data, gasLimit: 800000n, gasPrice: 2n });
      console.log("SIM claimRewards  : OK");
    }
    if (balance > 0n) {
      const data = xom.interface.encodeFunctionData("transfer", [TO, balance]);
      await provider.call({ from: FROM, to: XOM, data, gasLimit: 200000n, gasPrice: 2n });
      console.log("SIM transfer      : OK  amount", formatEther(balance), "XOM (current balance)");
    }
    console.log("expected sweep    :", formatEther(balance + claimable), "XOM");
    console.log("DRY RUN — nothing sent, no key read");
    return;
  }

  // ---- signing path: discover by address, never paste ----
  process.env.OB_PK = discoverKey();
  const wallet = new Wallet("0x" + process.env.OB_PK, provider);
  if (wallet.address.toLowerCase() !== FROM.toLowerCase()) {
    throw new Error("discovered key does not derive the intended address; refusing to sign");
  }
  delete process.env.OB_PK;

  if (claimable > 0n) {
    const tx = await pool.connect(wallet).claimRewards(POOL_ID, { gasLimit: 800000n, gasPrice: 2n });
    console.log("claimRewards tx   ", tx.hash);
    await tx.wait();
    console.log("claimRewards      : mined");
  }

  balance = await xom.balanceOf(FROM);
  console.log("balance after     ", formatEther(balance), "XOM");
  if (balance > 0n) {
    const tx2 = await xom.connect(wallet).transfer(TO, balance, { gasLimit: 200000n, gasPrice: 2n });
    console.log("transfer tx       ", tx2.hash);
    await tx2.wait();
    console.log("swept             ", formatEther(balance), "XOM to president");
  }
  const left = await xom.balanceOf(FROM);
  console.log("wallet XOM left   ", formatEther(left));
})().catch((e) => {
  delete process.env.OB_PK;
  console.error("FAILED:", e.shortMessage || e.message);
  process.exit(1);
});
'@

$payload | Set-Content -Encoding UTF8 -Path $scriptPath
$env:OB_KEY_FOLDER = $KeyFolder
try {
  Write-Host ""
  Write-Host "=== 1. READ-ONLY DRY RUN (nothing is signed, no key is read) ===" -ForegroundColor Cyan
  & node $scriptPath
  if ($LASTEXITCODE -ne 0) { throw "dry run failed; nothing was sent" }

  Write-Host ""
  $answer = Read-Host "Proceed, claim and sweep to president? Type YES (anything else aborts)"
  if ($answer -cne "YES") { Write-Host "Aborted. Nothing was sent."; return }

  Write-Host ""
  Write-Host "=== 2. KEY DISCOVERY BY ADDRESS + CLAIM/SWEEP ===" -ForegroundColor Cyan
  Write-Host "Scanning $KeyFolder for the file that derives 0x213490a7… (no key is printed)."
  & node $scriptPath --sign
  if ($LASTEXITCODE -ne 0) { throw "claim failed; inspect the output above" }
} finally {
  Remove-Item Env:OB_KEY_FOLDER -ErrorAction SilentlyContinue
}

Write-Host ""
Write-Host "Done. The script at $scriptPath contains no key and can be deleted."
