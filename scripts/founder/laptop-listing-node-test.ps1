param(
  [string]$Url = 'https://app.omnibazaar.com/node-software/test/v1.0.100/omnibazaar-listing-node-1.0.100-win-x64-setup.exe',
  [string]$Sha256 = '96eabbbaa99801126996e20b4e5a865e8dfc17f1a710d72ac085897fd2f59c9c',
  [string]$Installer = '',
  [string]$Root = (Join-Path $env:LOCALAPPDATA 'OmniBazaar\ListingNode'),
  [int]$NodePort = 3200,
  [int]$TimeoutSeconds = 75
)
$ErrorActionPreference = 'Stop'
function Pass([string]$message) { Write-Host "PASS: $message" }
function Fail([string]$message) { throw $message }
function Wait-Health([int]$timeout) {
  $deadline = (Get-Date).AddSeconds($timeout)
  while ((Get-Date) -lt $deadline) {
    try {
      $r = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$NodePort/health" -TimeoutSec 3
      if ($r.StatusCode -eq 200) {
        $body = $r.Content | ConvertFrom-Json
        if ($body.component -eq 'omnibazaar-listing-node' -and $body.status -eq 'ok') { return $body }
      }
    } catch { }
    Start-Sleep -Milliseconds 500
  }
  Fail "Node did not answer healthy on http://127.0.0.1:$NodePort/health within $timeout seconds."
}

if ($Installer -eq '') {
  $Installer = Join-Path $env:TEMP 'omnibazaar-listing-node-1.0.100-win-x64-setup.exe'
  Write-Host "Downloading $Url"
  Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $Installer
}
if (-not (Test-Path -LiteralPath $Installer)) { Fail "Installer not found: $Installer" }
$actualHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $Installer).Hash.ToLower()
if ($actualHash -ne $Sha256.ToLower()) { Fail "SHA-256 mismatch: got $actualHash, expected $Sha256" }
Pass 'installer SHA-256 matches the staged 1.0.100 test build'

$signature = Get-AuthenticodeSignature -LiteralPath $Installer
if ($signature.Status -eq 'Valid') {
  $cert = $signature.SignerCertificate
  if ($cert.Subject -notmatch 'O=Omni Administration Ltd' -or
      $cert.Subject -notmatch 'CN=Omni Administration Ltd' -or
      $cert.Issuer -notmatch 'CN=Certum Code Signing 2021 CA') {
    Fail "Unexpected signer: $($cert.Subject) / $($cert.Issuer)"
  }
  Pass 'installer Authenticode signature is valid and issued to Omni Administration Ltd'
} else {
  Write-Host "NOTE: this 1.0.100 test build is unsigned (status: $($signature.Status)); its SHA-256 matched exactly."
}

$identity = Join-Path $Root 'config\listing-node.env'
if (Test-Path -LiteralPath $Root) {
  if (-not (Test-Path -LiteralPath $identity)) {
    Write-Host "Removing incomplete prior test install (no identity present): $Root"
    Remove-Item -LiteralPath $Root -Recurse -Force
  } else {
    Write-Host "Existing identity found at $identity; installer will keep it."
  }
}

$install = Start-Process -FilePath $Installer -ArgumentList '/S' -Wait -PassThru
if ($install.ExitCode -ne 0) {
  $logPath = Join-Path $Root 'logs\install.log'
  if (Test-Path -LiteralPath $logPath) { Write-Host (Get-Content -LiteralPath $logPath -Raw) }
  Fail "Installer exited $($install.ExitCode)"
}
Pass 'installer exited 0'

foreach ($relative in @(
  'app\node.exe',
  'app\dist\cli\listingNodeManage.js',
  'app\obz-listing-node.cmd',
  'pgsql\bin\initdb.exe',
  'pgsql\bin\pg_ctl.exe',
  'pgsql\bin\postgres.exe',
  'config\listing-node.env'
)) {
  $path = Join-Path $Root $relative
  if (-not (Test-Path -LiteralPath $path)) { Fail "Missing installed file: $path" }
}
Pass "installed files are present under $Root"

$wrapper = Join-Path $Root 'app\obz-listing-node.cmd'
$startOutput = & cmd.exe /d /c "`"$wrapper`" start --root `"$Root`"" 2>&1
if ($LASTEXITCODE -ne 0) { Fail "Node start failed: $($startOutput -join ' ')" }
$health = Wait-Health $TimeoutSeconds
Pass "health is ok (component=$($health.component), status=$($health.status))"

$console = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$NodePort/console.json" -TimeoutSec 10
if ($console.StatusCode -ne 200) { Fail "Console facts returned HTTP $($console.StatusCode)" }
$facts = $console.Content | ConvertFrom-Json
if ([string]::IsNullOrWhiteSpace([string]$facts.node)) { Fail 'Console did not report the node address.' }
Pass "node address: $($facts.node)"

$catalogue = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$NodePort/api/v1/marketplace/listings?limit=1" -TimeoutSec 10
if ($catalogue.StatusCode -ne 200) { Fail "Local catalogue route returned HTTP $($catalogue.StatusCode)" }
Pass 'local catalogue route answers HTTP 200'

$pidFile = Join-Path $Root 'listing-node.pid'
if (-not (Test-Path -LiteralPath $pidFile)) { Fail "PID file missing: $pidFile" }
$nodePid = [int](Get-Content -LiteralPath $pidFile -Raw).Trim()
if ($nodePid -le 0) { Fail "PID file is not numeric: $nodePid" }
Pass "node PID is $nodePid"

Write-Host ''
Write-Host 'Manual success tests (open these on the laptop):'
Write-Host "  1. Open http://127.0.0.1:$NodePort/ and confirm the dashboard loads and lists this node."
Write-Host '  2. Optional registration proof: click "Register this node" in the dashboard and wait for "Registered on chain."'
Write-Host '  3. Local-market sync/listing proof: click "Publish a listing" (the URL carries ?homeNode=<this node>), sign in as a test seller, and publish one pickup listing. The brand-new node may not appear in the market picker until it has a published storefront, but the home-node value from the URL is still signed into the listing.'
Write-Host '  4. After a minute reload the dashboard and confirm the listing count increased (own-feed sync).'
Write-Host ''
Write-Host 'No pre-existing test key is required: the installer generated a fresh node identity locally.'
Write-Host 'Do not copy production keys to the laptop.'
Write-Host 'To remove this test install later:'
Write-Host "  Start-Process -FilePath `"$(Join-Path $Root 'uninstall.exe')`" -ArgumentList '/S' -Wait"
Write-Host ''
Write-Host 'LAPTOP LISTING NODE CHECK PASSED'
