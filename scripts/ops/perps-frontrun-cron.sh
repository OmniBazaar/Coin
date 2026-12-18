#!/usr/bin/env bash
# Run the perps front-run detector on a schedule and turn its exit code into a
# sentryAlert line.
#
# The detector (Coin/scripts/ops/perps-frontrun-alert.cjs) exits:
#   0 = no suspects   1 = suspect found   2 = the scan could not run
# Exit 2 matters as much as exit 1: a scan that silently stops working is the
# same as no scan at all.
#
# Installed in omnirick's crontab every 5 minutes. Alerts land in journald as
# `sentryAlert: <key> - <json>`, which the Vector forwarder ships to Sentry —
# the same path every other monitor on this host uses.
#
# Read-only: the detector only calls eth_getLogs.
set -u

REPO="/home/omnirick/OmniBazaar"
PROXY="0xEE4Ad4c818c70F809Da8051E750335e599ACc355"
LOG="$REPO/Validator/backups/perps-frontrun.log"
NODE="/usr/bin/node"

cd "$REPO" || exit 0

# Extra arguments are passed through to the detector so a planted fixture can
# exercise decode/detection (`... --fixture events.json`). 🛑 A fixture is
# synthetic: it must NEVER reach the live Sentry channel. On 2026-12-14 a
# fixture run through this wrapper paged `perps.oracle_lag_frontrun` with
# positionId 0xabc, trader 0x…aa, blocks 100–103 (NODE-4M). Fixture mode now
# logs locally and skips `logger` entirely; a real scan (cron passes no
# `--fixture`) is the only path to a page.
fixture_mode=0
for arg in "$@"; do
  [ "$arg" = "--fixture" ] && fixture_mode=1
done

err_file="$(mktemp)"
out="$("$NODE" "$REPO/Coin/scripts/ops/perps-frontrun-alert.cjs" \
  --contract "$PROXY" --blocks 5000 "$@" 2>"$err_file")"
rc=$?
ts="$(date -u +%FT%TZ)"

if [ "$fixture_mode" = "1" ]; then
  detail="$(tr '\n' ' ' <"$err_file")"
  echo "$ts FIXTURE exit=$rc $out $detail" >>"$LOG"
  rm -f "$err_file"
  exit 0
fi

case "$rc" in
  0)
    echo "$ts ok  $out" >>"$LOG"
    ;;
  1)
    # The detector already printed the full sentryAlert JSON on stderr.
    detail="$(tr '\n' ' ' <"$err_file")"
    logger -t perps-frontrun -p user.warning "sentryAlert: perps.oracle_lag_frontrun - $detail"
    echo "$ts SUSPECT $detail" >>"$LOG"
    ;;
  *)
    detail="$(tr '\n' ' ' <"$err_file")"
    logger -t perps-frontrun -p user.warning \
      "sentryAlert: perps.frontrun.scan_failed - exit $rc: $detail"
    echo "$ts SCAN-FAILED exit=$rc $detail" >>"$LOG"
    ;;
esac

rm -f "$err_file"
# Never exit nonzero: cron would mail a bounce for every suspect.
exit 0
