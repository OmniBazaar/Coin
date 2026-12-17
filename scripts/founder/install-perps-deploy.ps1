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
$Base      = 'https://raw.githubusercontent.com/OmniBazaar/Coin/2df271cb4b1f9d5c193ee573096dba66da71df29'

if (-not (Test-Path $KeyFolder)) { throw "key folder not found: $KeyFolder" }
New-Item -ItemType Directory -Force -Path $Lib | Out-Null

# path in the repo, local name, expected sha256
$Files = @(
  @{ Repo = 'scripts/deploy-perps-v2.cjs'; Local = 'deploy-perps-v2.cjs'; Sha = '8af9f083a2848e9bf08407ca2dbb572dfd6195c6e0b95f3f05fba22b08267620' },
  @{ Repo = 'scripts/lib/perps-v2-deploy.cjs'; Local = 'lib\perps-v2-deploy.cjs'; Sha = '0fab3f78b6c5d2d2a0f1a6c04907a5457c356b03f40226ce388c87316084a66a' },
  @{ Repo = 'scripts/lib/provenance.cjs'; Local = 'lib\provenance.cjs'; Sha = '190a1a32f82cc9be6ade6ae1bd6e5b8e427b40abbc8d8a2f3b65ef8508378438' },
  @{ Repo = 'scripts/lib/hre-standalone.cjs'; Local = 'lib\hre-standalone.cjs'; Sha = '8c9f6dde74a46797a0e089aae542ef77caabeadbfb1e7e0d8d9a83009dcef131' },
  @{ Repo = 'scripts/lib/perps-v2-artifacts.json'; Local = 'lib\perps-v2-artifacts.json'; Sha = '102b2c3dca2f87a0993b1e8143aed49432daf0c1037fc230ad8d7821b2ac9eba' },
  @{ Repo = 'scripts/lib/safe-tx.cjs'; Local = 'lib\safe-tx.cjs'; Sha = 'f5ebb414e588b3417e8e44e3d7dac5b2a99c088df3461b3430f9e78c90f0d76f' },
  @{ Repo = 'scripts/lib/perps-upgrade.cjs'; Local = 'lib\perps-upgrade.cjs'; Sha = '3f53f5b185e24900f8fb89f8ede77b2ad5819fb0b064f76eb2f58df0ce432105' },
  @{ Repo = 'scripts/founder/seed-perps-fund.cjs'; Local = 'seed-perps-fund.cjs'; Sha = 'fe3bb1daa3b884d09c7c5266be53d7eeb062366696134962f87af50d44358fae' },
  @{ Repo = 'scripts/founder/verify-perps-deploy.cjs'; Local = 'verify-perps-deploy.cjs'; Sha = 'd59df10aa6e67f5a7834d18e82898276a305f4f0b3b1146be5e348004a421a65' },
  @{ Repo = 'scripts/founder/safe-exec.cjs'; Local = 'safe-exec.cjs'; Sha = '87eb95f86395b04e240807dad7194c03f18f433b6220e67cb17169f94f74316e' },
  @{ Repo = 'scripts/founder/send-native.cjs'; Local = 'send-native.cjs'; Sha = 'a8eff5cf541e284ed92ab7fc23acd7f516c7aff76a412365a83b9263d0261dee' },
  @{ Repo = 'scripts/founder/propose-guardian-pausable.cjs'; Local = 'propose-guardian-pausable.cjs'; Sha = '84092c4bdff3af9766f5ce599975706f1b5027348537892a0107ad929268688b' },
  @{ Repo = 'scripts/founder/send-token.cjs'; Local = 'send-token.cjs'; Sha = '1beed497cff3dee1d0488caaaeb93e64966cb34ae43e5dacb0e3008654ddf6e2' },
  @{ Repo = 'scripts/founder/update-market.cjs'; Local = 'update-market.cjs'; Sha = '2468b46df3a437287feb63a0ed8ca04e95a4df7892aacf071f5a5dcae1ab6143' },
  @{ Repo = 'scripts/founder/propose-action.cjs'; Local = 'propose-action.cjs'; Sha = '14c365c8cc432cb6884ffde2188ae1aaca81788c64c2d1a3c3daf49b18544a84' },
  @{ Repo = 'scripts/founder/update-oracle-params.cjs'; Local = 'update-oracle-params.cjs'; Sha = '7e3134212797f5ee9b5f16f3b1076e0efa556f4ea0fbfa9b14fbb9917638d71a' },
  @{ Repo = 'scripts/founder/upgrade-perps-v2.cjs'; Local = 'upgrade-perps-v2.cjs'; Sha = '3ff2358b51f578c0f458e56f166f0917fe21c3b37fb84b93108e48e4d3799765' },
  @{ Repo = 'scripts/founder/generate-builder-keys.mjs'; Local = 'generate-builder-keys.mjs'; Sha = '6ea0d9343077ddfeb0410a34d8e8bf83adf47fdccf69f93578e6d1816a701aaa' }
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
Write-Host "  node upgrade-perps-v2.cjs"
Write-Host ""
Write-Host "Builder-key rotation (laptop only; dry run creates nothing):"
Write-Host "  node generate-builder-keys.mjs --dry-run"

