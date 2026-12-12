# Download the perps deploy files into C:\Users\rickc\ob-keys\perps-deploy
# and verify each one byte-for-byte. Run in PowerShell on the signing laptop.
#
# What this does NOT do: it never touches a key, never prints a key, and never
# sends a transaction. It only writes the seven files the deploy and seed scripts
# need, under a folder inside ob-keys so `require("ethers")` resolves to the
# package already installed there.
#
# Usage (one line in PowerShell):
#   powershell -ExecutionPolicy Bypass -File install-perps-deploy.ps1

$ErrorActionPreference = 'Stop'

$KeyFolder = Join-Path $env:USERPROFILE 'ob-keys'
$Target    = Join-Path $KeyFolder 'perps-deploy'
$Lib       = Join-Path $Target 'lib'
$Base      = 'https://raw.githubusercontent.com/OmniBazaar/Coin/939e156'

if (-not (Test-Path $KeyFolder)) { throw "key folder not found: $KeyFolder" }
New-Item -ItemType Directory -Force -Path $Lib | Out-Null

# path in the repo, local name, expected sha256
$Files = @(
  @{ Repo = 'scripts/deploy-perps-v2.cjs';              Local = 'deploy-perps-v2.cjs';                    Sha = '8af9f083a2848e9bf08407ca2dbb572dfd6195c6e0b95f3f05fba22b08267620' },
  @{ Repo = 'scripts/lib/perps-v2-deploy.cjs';          Local = 'lib\perps-v2-deploy.cjs';                Sha = '188a46dca9df0ffdef4243c59c45a4ffa8e1ec07f147ad159c9ec43a42e3ad4c' },
  @{ Repo = 'scripts/lib/provenance.cjs';               Local = 'lib\provenance.cjs';                     Sha = '190a1a32f82cc9be6ade6ae1bd6e5b8e427b40abbc8d8a2f3b65ef8508378438' },
  @{ Repo = 'scripts/lib/hre-standalone.cjs';           Local = 'lib\hre-standalone.cjs';                 Sha = '8c9f6dde74a46797a0e089aae542ef77caabeadbfb1e7e0d8d9a83009dcef131' },
  @{ Repo = 'scripts/lib/perps-v2-artifacts.json';      Local = 'lib\perps-v2-artifacts.json';            Sha = 'b7092f45511ee8314dde34e8c43d8174df6d078dd0b425cf51d71f6c7fa2881a' },
  @{ Repo = 'scripts/founder/seed-perps-fund.cjs';      Local = 'seed-perps-fund.cjs';                    Sha = 'fe3bb1daa3b884d09c7c5266be53d7eeb062366696134962f87af50d44358fae' },
  @{ Repo = 'scripts/founder/verify-perps-deploy.cjs';  Local = 'verify-perps-deploy.cjs';                Sha = 'e18d4ca580dbfb30f6f4d6888956aa764a20edff770c3a5c70f3d25b125e1e61' }
)

foreach ($f in $Files) {
  $dest = Join-Path $Target $f.Local
  $url  = "$Base/$($f.Repo)"
  Write-Host "GET $url"
  Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $dest
  $got = (Get-FileHash -Algorithm SHA256 -Path $dest).Hash.ToLower()
  if ($got -ne $f.Sha) {
    throw "CHECKSUM MISMATCH for $($f.Local): got $got expected $($f.Sha). Do not run it."
  }
  $size = (Get-Item $dest).Length
  Write-Host ("  OK  {0}  {1} bytes  sha256 {2}" -f $f.Local, $size, $got)
}

Write-Host ""
Write-Host "Installed into $Target"
Write-Host "Next (read-only checks, no transaction):"
Write-Host "  cd `"$Target`""
Write-Host "  node deploy-perps-v2.cjs --check-key"
Write-Host "  node seed-perps-fund.cjs --proxy 0x<perps proxy> --amount 1000000 --signer 0x062A30E755cC3633EeCd3cDa505725aa50ef222C"
