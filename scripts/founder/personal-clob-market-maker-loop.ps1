# personal-clob-market-maker-loop.ps1
# Keeps the disclosed personal CLOB XOM/USDC market maker refreshed every
# 10 minutes. Run on the founder's laptop from C:\Users\rickc\ob-keys:
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\personal-clob-market-maker-loop.ps1
# Output is appended to %USERPROFILE%\.ob-mm-loop.log.
# The bot itself remains fail-closed: it refuses to quote while any blocker
# other than an allowance shortfall exists, and --auto-approve only renews
# the durable XOM/USDC allowance to DEXSettlement.
param(
  [string]$WorkDir = (Join-Path $env:USERPROFILE "ob-keys"),
  [int]$IntervalSeconds = 600
)

Set-Location -LiteralPath $WorkDir
$logPath = Join-Path $env:USERPROFILE ".ob-mm-loop.log"

while ($true) {
  $stamp = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
  Add-Content -LiteralPath $logPath -Value "[$stamp] cycle start"
  try {
    & node .\personal-clob-market-maker.mjs --key-dir . --replace --execute --auto-approve 2>&1 |
      ForEach-Object { "$_" } |
      Add-Content -LiteralPath $logPath
  } catch {
    Add-Content -LiteralPath $logPath -Value "[$stamp] cycle error: $($_.Exception.Message)"
  }
  Start-Sleep -Seconds $IntervalSeconds
}
