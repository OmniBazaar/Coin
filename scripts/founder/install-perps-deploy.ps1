# Download the perps deploy files into C:\Users\rickc\ob-keys\perps-deploy
# and verify each one byte-for-byte. Run in PowerShell on the signing laptop.
#
# What this does NOT do: it never touches a key, never prints a key, and never
# sends a transaction. It only writes the files the deploy, seed, verify and
# Safe-execution commands need, under a folder inside ob-keys so
# `require("ethers")` resolves to the package already installed there.
#
# Usage (one line in PowerShell):
#   powershell -ExecutionPolicy Bypass -File install-perps-deploy.ps1

$ErrorActionPreference = 'Stop'

$KeyFolder = Join-Path $env:USERPROFILE 'ob-keys'
$Target    = Join-Path $KeyFolder 'perps-deploy'
$Lib       = Join-Path $Target 'lib'
# Pinned to the commit that contains these exact bytes; a moving `main` can be
# served from a stale cache for a few minutes after a push.
$Base      = 'https://raw.githubusercontent.com/OmniBazaar/Coin/5f24ff8'

if (-not (Test-Path $KeyFolder)) { throw "key folder not found: $KeyFolder" }
New-Item -ItemType Directory -Force -Path $Lib | Out-Null

# path in the repo, local name, expected sha256
$Files = @(
  @{ Repo = 'scripts/deploy-perps-v2.cjs';              Local = 'deploy-perps-v2.cjs';                    Sha = '8af9f083a2848e9bf08407ca2dbb572dfd6195c6e0b95f3f05fba22b08267620' },
  @{ Repo = 'scripts/lib/perps-v2-deploy.cjs';          Local = 'lib\perps-v2-deploy.cjs';                Sha = '188a46dca9df0ffdef4243c59c45a4ffa8e1ec07f147ad159c9ec43a42e3ad4c' },
  @{ Repo = 'scripts/lib/provenance.cjs';               Local = 'lib\provenance.cjs';                     Sha = '190a1a32f82cc9be6ade6ae1bd6e5b8e427b40abbc8d8a2f3b65ef8508378438' },
  @{ Repo = 'scripts/lib/hre-standalone.cjs';           Local = 'lib\hre-standalone.cjs';                 Sha = '8c9f6dde74a46797a0e089aae542ef77caabeadbfb1e7e0d8d9a83009dcef131' },
  @{ Repo = 'scripts/lib/perps-v2-artifacts.json';      Local = 'lib\perps-v2-artifacts.json';            Sha = 'b7092f45511ee8314dde34e8c43d8174df6d078dd0b425cf51d71f6c7fa2881a' },
  @{ Repo = 'scripts/lib/safe-tx.cjs';                  Local = 'lib\safe-tx.cjs';                        Sha = 'f5ebb414e588b3417e8e44e3d7dac5b2a99c088df3461b3430f9e78c90f0d76f' },
  @{ Repo = 'scripts/founder/seed-perps-fund.cjs';      Local = 'seed-perps-fund.cjs';                    Sha = 'fe3bb1daa3b884d09c7c5266be53d7eeb062366696134962f87af50d44358fae' },
  @{ Repo = 'scripts/founder/verify-perps-deploy.cjs';  Local = 'verify-perps-deploy.cjs';                Sha = 'd59df10aa6e67f5a7834d18e82898276a305f4f0b3b1146be5e348004a421a65' },
  @{ Repo = 'scripts/founder/safe-exec.cjs';            Local = 'safe-exec.cjs';                          Sha = '87eb95f86395b04e240807dad7194c03f18f433b6220e67cb17169f94f74316e' },
  @{ Repo = 'scripts/founder/send-native.cjs';          Local = 'send-native.cjs';                        Sha = 'a8eff5cf541e284ed92ab7fc23acd7f516c7aff76a412365a83b9263d0261dee' },
  @{ Repo = 'scripts/founder/propose-guardian-pausable.cjs'; Local = 'propose-guardian-pausable.cjs';      Sha = '84092c4bdff3af9766f5ce599975706f1b5027348537892a0107ad929268688b' },
  @{ Repo = 'scripts/founder/send-token.cjs';           Local = 'send-token.cjs';                         Sha = '2e2e4f351774b3bd28588163ee954c6adf1408686c3eae076f531a46caba2fc4' },
  @{ Repo = 'scripts/founder/update-market.cjs';        Local = 'update-market.cjs';                      Sha = '0a2a51632ad7ccde3b0f3d9014158adf4c2853455d7c1c25fbda8f4e5ca00a4d' },
  @{ Repo = 'scripts/founder/propose-action.cjs';       Local = 'propose-action.cjs';                     Sha = '1b5009133eb6751d876e8798b42fef69b24547baf6c9a4126de59c54f2568666' }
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
Write-Host "  node safe-exec.cjs --safe 0x8333D14009345EF1Fe80b3266A845Eeac17C1a27 --check"
Write-Host ""
Write-Host "Then, when you want a change (all of these dry-run by default):"
Write-Host "  node update-market.cjs --max-oi 5000000 --max-position 1000000 --max-account 1000000"
Write-Host "  node propose-action.cjs status --action recover-old-proxy-fund"
