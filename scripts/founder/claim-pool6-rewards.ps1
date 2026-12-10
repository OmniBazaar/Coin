# claim-pool6-rewards.ps1 — Windows PowerShell 5.1 / PowerShell 7
#
# Claim LiquidityOverflowPool pool-6 rewards owed to 0x213490a7… (the retired
# omnirick wallet, whose key the intruder copied) and sweep EVERY XOM in that
# wallet to the president successor 0x062A30E7…222C, in the same run.
#
# It always runs a read-only dry run first (no key needed, nothing signed), shows
# the exact amounts, and only then asks for the key.
#
# Safety built in, not optional:
#   - the key must derive 0x213490a7… exactly, or the script refuses to sign;
#   - the destination is a constant inside the script (president), not an
#     argument, so there is no way to make it pay a different address;
#   - the sweep amount is read from the token after the claim, so nothing is left
#     behind for the next claimant.
#
# REQUIREMENTS: Node.js 18 or newer on PATH, and the `ethers` v6 package inside
# the folder that holds your key (default C:\Users\rickc\ob-keys). If it is
# missing:  cd C:\Users\rickc\ob-keys ; npm install ethers@6
#
# USAGE (do not paste a key on the command line):
#   powershell -ExecutionPolicy Bypass -File .\claim-pool6-rewards.ps1
#
# Optional: -KeyFolder "D:\somewhere" if your ethers/node_modules lives elsewhere.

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
// XOM to the president successor. Safety: refuses to sign unless the key derives
// 0x213490a7, and the destination is a constant.
"use strict";
const { JsonRpcProvider, Wallet, Contract, formatEther } = require("ethers");

const RPC = "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const POOL = "0x3e3FB3416236fCab0dB9A45171c5532Aff665EC8";
const FROM = "0x213490a7c0e1681ad4239fbbe829994aeeecd193";
const TO = "0x062A30E755cC3633EeCd3cDa505725aa50ef222C"; // president
const XOM = "0x1eE61487F08F715055358A1F020A86c9E571ED78";
const POOL_ID = 6;
const DRY = process.env.OB_DRY === "1";

const POOL_ABI = [
  "function pendingRewards(uint256 poolId, address user) view returns (uint256 immediate, uint256 vested, uint256 vestingRemaining)",
  "function claimRewards(uint256 poolId)",
];
const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
];

(async () => {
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

  if (DRY) {
    if (claimable > 0n) {
      const data = pool.interface.encodeFunctionData("claimRewards", [POOL_ID]);
      await provider.call({ from: FROM, to: POOL, data, gasLimit: 800000n, gasPrice: 2n });
      console.log("SIM claimRewards  : OK");
    }
    // The post-claim balance does not exist yet in this block, so the transfer
    // is simulated with the balance that does exist. The real run reads the
    // balance again after the claim and sweeps whatever is there.
    if (balance > 0n) {
      const data = xom.interface.encodeFunctionData("transfer", [TO, balance]);
      await provider.call({ from: FROM, to: XOM, data, gasLimit: 200000n, gasPrice: 2n });
      console.log("SIM transfer      : OK  amount", formatEther(balance), "XOM (current balance)");
    }
    console.log("expected sweep    :", formatEther(balance + claimable), "XOM");
    console.log("DRY RUN — nothing sent");
    return;
  }

  let pk = (process.env.OB_PK || "").trim();
  if (pk === "") throw new Error("OB_PK is not set");
  if (/^[0-9a-fA-F]{64}$/.test(pk)) pk = "0x" + pk;
  const wallet = new Wallet(pk, provider);
  if (wallet.address.toLowerCase() !== FROM.toLowerCase()) {
    throw new Error(`key derives ${wallet.address}, expected ${FROM}; refusing to sign`);
  }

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
  console.error("FAILED:", e.shortMessage || e.message);
  process.exit(1);
});
'@

$payload | Set-Content -Encoding UTF8 -Path $scriptPath
Write-Host ""
Write-Host "=== 1. READ-ONLY DRY RUN (nothing is signed) ===" -ForegroundColor Cyan
$env:OB_DRY = "1"
& node $scriptPath
if ($LASTEXITCODE -ne 0) { throw "dry run failed; nothing was sent" }
Remove-Item Env:OB_DRY

Write-Host ""
$answer = Read-Host "Proceed, claim and sweep to president? Type YES (anything else aborts)"
if ($answer -cne "YES") { Write-Host "Aborted. Nothing was sent."; return }

Write-Host ""
Write-Host "=== 2. KEY ===" -ForegroundColor Cyan
Write-Host "Paste the omnirick private key (64 hex characters, 0x optional)."
Write-Host "It is read without echo, held in this process's environment only, and cleared after the run."
$secure = Read-Host -AsSecureString -Prompt "Key"
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $env:OB_PK = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
}

Write-Host ""
Write-Host "=== 3. CLAIM AND SWEEP ===" -ForegroundColor Cyan
try {
  & node $scriptPath
} finally {
  Remove-Item Env:OB_PK -ErrorAction SilentlyContinue
}

Write-Host ""
Write-Host "Done. The script left at $scriptPath contains no key and can be deleted."
