# Sign a listing-node artifact manifest with the on-chain publisher key.
#
# Run on the publisher's Windows laptop from any folder:
#
#   .\sign-listing-node-manifest.ps1 -Manifest C:\path\to\listing-node-artifacts.json
#
# It downloads the signer script into your ob-keys folder when it is not already
# present, finds the key whose DERIVED ADDRESS equals the on-chain publishedBy
# address, signs the exact manifest UTF-8 text, and writes
# listing-node-artifacts.json.sig beside the manifest. The private key is never
# printed or passed on the command line. Nothing is broadcast.
param(
  [Parameter(Mandatory = $true)]
  [string]$Manifest,
  [string]$KeyDir = (Join-Path $env:USERPROFILE 'ob-keys'),
  [string]$ExpectedAddress = '',
  [string]$SignerScript = ''
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $Manifest -PathType Leaf)) {
  throw "Manifest not found: $Manifest"
}
$Manifest = (Resolve-Path -LiteralPath $Manifest).Path
if (-not (Test-Path -LiteralPath $KeyDir -PathType Container)) {
  throw "Key folder not found: $KeyDir"
}
if (-not $SignerScript) {
  $candidates = @(
    (Join-Path $KeyDir 'sign-listing-node-manifest.mjs'),
    (Join-Path $PSScriptRoot 'sign-listing-node-manifest.mjs'),
    (Join-Path $PSScriptRoot '..\sign-listing-node-manifest.mjs')
  )
  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
      $SignerScript = (Resolve-Path -LiteralPath $candidate).Path
      break
    }
  }
}
if (-not $SignerScript) {
  $SignerScript = Join-Path $KeyDir 'sign-listing-node-manifest.mjs'
  & curl.exe -fsSL -o $SignerScript 'https://raw.githubusercontent.com/OmniBazaar/Coin/main/scripts/sign-listing-node-manifest.mjs'
  if ($LASTEXITCODE -ne 0) {
    throw "Could not download sign-listing-node-manifest.mjs. Download it into $KeyDir and retry. Nothing was signed."
  }
}
$nodeArgs = @($SignerScript, '--manifest', $Manifest, '--key-dir', $KeyDir)
if ($ExpectedAddress) {
  $nodeArgs += @('--expected-address', $ExpectedAddress)
}
Set-Location -LiteralPath $KeyDir
& node @nodeArgs
if ($LASTEXITCODE -ne 0) {
  throw "Manifest signing failed. Nothing was broadcast."
}
Write-Host "Manifest signature written beside: $Manifest"
Write-Host "Upload both listing-node-artifacts.json and listing-node-artifacts.json.sig together."
