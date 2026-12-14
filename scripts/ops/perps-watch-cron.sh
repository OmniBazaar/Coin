#!/usr/bin/env bash
# Run the perps mark/keeper health check on a schedule and forward its
# sentryAlert lines to journald.
#
# The check (Coin/scripts/ops/perps-watch.cjs) writes every alert to stderr as
# `sentryAlert: <key> - <json>` and exits 1 when any fired. This wrapper hands
# those lines to `logger`, which is how every other monitor on this host reaches
# the Vector forwarder, and keeps a plain-text trail on disk.
#
# Installed in omnirick's crontab every 5 minutes, offset two minutes from the
# front-run scan so two RPC scans do not start in the same second.
set -u

REPO="/home/omnirick/OmniBazaar"
PROXY="0xEE4Ad4c818c70F809Da8051E750335e599ACc355"
LOG="$REPO/Validator/backups/perps-watch.log"
NODE="/usr/bin/node"

cd "$REPO" || exit 0

err_file="$(mktemp)"
out="$("$NODE" "$REPO/Coin/scripts/ops/perps-watch.cjs" \
  --proxy "$PROXY" --market XOMUSD 2>"$err_file")"
rc=$?
ts="$(date -u +%FT%TZ)"

if [ -s "$err_file" ]; then
  while IFS= read -r line; do
    [ -n "$line" ] && logger -t perps-watch -p user.warning "$line"
  done <"$err_file"
fi

echo "$ts exit=$rc $out $(tr '\n' ' ' <"$err_file")" >>"$LOG"

rm -f "$err_file"
exit 0
