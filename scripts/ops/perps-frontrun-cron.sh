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

err_file="$(mktemp)"
# Extra arguments are passed straight through to the detector, so the alert
# path can be exercised end to end (`... --fixture events.json`); cron passes
# none.
out="$("$NODE" "$REPO/Coin/scripts/ops/perps-frontrun-alert.cjs" \
  --contract "$PROXY" --blocks 5000 "$@" 2>"$err_file")"
rc=$?
ts="$(date -u +%FT%TZ)"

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
