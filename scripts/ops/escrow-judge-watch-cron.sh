#!/usr/bin/env bash
# Run escrow-judge-watch and forward its sentryAlert lines to journald.
# Installed in omnirick's crontab every 15 minutes.
set -u

REPO="/home/omnirick/OmniBazaar"
LOG="$REPO/Validator/backups/escrow-judge-watch.log"
NODE="/usr/bin/node"

cd "$REPO" || exit 0

err_file="$(mktemp)"
out="$("$NODE" "$REPO/Coin/scripts/ops/escrow-judge-watch.cjs" 2>"$err_file")"
rc=$?
ts="$(date -u +%FT%TZ)"

if [ -s "$err_file" ]; then
  while IFS= read -r line; do
    [ -n "$line" ] && logger -t escrow-judge-watch -p user.warning "$line"
  done <"$err_file"
fi

echo "$ts exit=$rc $out $(tr '\n' ' ' <"$err_file")" >>"$LOG"

rm -f "$err_file"
exit 0
