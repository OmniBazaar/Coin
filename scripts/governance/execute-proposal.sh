#!/usr/bin/env bash
# execute-proposal.sh <proposalId> — perform the ONE legal governance step, gated
# on the on-chain timelock.
#
# Founder directive 2026-10-31: execute proposal 16 once its timelock expires.
# This script is what the armed timer runs; it is safe to run at any time because
# it reads the state first and refuses to act early:
#
#   Executed  -> nothing to do, alert once (info), disarm the timer
#   Succeeded -> queue it (idempotent; the 14-day QUEUE_DEADLINE is running)
#   Queued    -> only if `timelock.getTimestamp(id) <= now`, execute; otherwise
#                exit quietly and let the interval come round again
#   Expired   -> alert (the vote is lost) and disarm
#   else      -> quiet exit
#
# The ETA is read from the timelock controller — never assumed from a checklist.
# Proposal 16's delay is 7 days (CRITICAL selector: a proxy upgrade), so the
# 48-hour figure that two documents carried would have produced a revert loop.
#
# Environment:
#   GOV_EXEC_DISARM_UNIT   systemd timer to disable after success (optional)
#   GOV_DRY_RUN=1          print instead of logging / instead of broadcasting
set -uo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=governance-lib.sh
source "$HERE/governance-lib.sh"

ID=${1:?usage: execute-proposal.sh <proposalId>}
LOG_TAG="omnibazaar-gov-executor"
COIN_DIR=${COIN_DIR:-/home/omnirick/OmniBazaar/Coin}
FINALIZER=${GOV_FINALIZER:-scripts/governance/finalize-revision-2026-10.cjs}
# 🛑 Repointed 2026-11-18. The old default was iceberg-omnibazaar.pk, the retired
# treasury key that the intruder copied on 2026-11-15. The treasury successor key
# never touches this host (it is cold), so there is deliberately no default path:
# set GOV_KEY_FILE to the successor key's location on the machine that runs this.
#
# 🛑 2026-11-21 — this was an unconditional `${GOV_KEY_FILE:?}` expansion, which
# killed the script on EVERY tick before it had read the proposal state. Once
# proposal 17 reached Succeeded (2026-11-18T23:55Z) that turned
# omnibazaar-gov-advance-17.service into a permanent silent failure: 253 failed
# runs, no page, no reason, and `systemctl status` showed only a bare shell error
# while the monitor separately paged `queue-due` with no hint that the executor
# could never act. A key is now required only by the branches that broadcast, and
# a missing key pages through emit_failure with the step that is stuck.
KEY_FILE="${GOV_KEY_FILE:-}"
ERR_STATE=${GOV_EXEC_ERR_STATE:-/tmp/.gov-exec-last-error}
# Which key signs the EXECUTE step.
#
# 🛑 execute(uint256) is PERMISSIONLESS — Coin/contracts/OmniGovernance.sol:700
# checks only that the state is Queued — so the signer of an execute carries no
# authority whatsoever; it pays gas and nothing else. Vote and queue are the
# opposite: they need the treasury's weight and admin role respectively, so they
# stay on GOV_KEY_FILE.
#
# Founder decision 2026-11-23, after proposal 17 sat past its timelock for four
# hours paging key-missing while a permissionless execute had nothing to wait
# for: the execute step signs with a local gas key so a queued proposal can never
# stall on a cold key again. Verified that day by executing proposal 17 with this
# key (tx 0xb4a26e98…b55c, block 3311430) — the recorder authorization landed.
#
# GAS_KEY_FILE is a DEDICATED executor key (0x41f87481…ed7B), not the node gas
# faucet. 🛑 History: until 2026-12-01 this defaulted to
# ~/.omnibazaar-keys/node-gas-faucet.pk, a plaintext copy of the OLD public
# faucet key. That key was rotated out on 2026-11-28 (leaked in a log) and the
# file was left behind as dust — 0.00616 XOM. Proposal 18's execute therefore
# broadcast with a wallet that could not pay for its own transaction and died on
# "insufficient funds for gas * price + value" (NODE-3F, 2026-12-01T19:15Z).
# Two lessons are encoded here: the executor must never share a key with a
# public-facing payout wallet, and the gas is checked BEFORE broadcasting
# (preflight_gas below).
#
# 🛑 2026-12-01 (founder): NO private key lives as a plaintext file on a server.
# The executor key is in the sealed store and is read into memory for the length
# of one process — same path as every other credential on this host:
#     sudo -n /usr/local/sbin/ob-agent env get GOV_EXEC_GAS_KEY
# GOV_EXEC_GAS_KEY_FILE stays supported for a machine that holds the key as a
# mode-600 file (the founder's), and for tests; it is never the default here.
GAS_KEY_ENV=${GOV_EXEC_GAS_KEY_ENV:-GOV_EXEC_GAS_KEY}
GAS_KEY_FILE=${GOV_EXEC_GAS_KEY_FILE:-}
GAS_KEY_ADDR=${GOV_EXEC_GAS_ADDR:-0x41f874818D98CD00fE655265c5186aFAaF20ed7B}
OB_AGENT=${OB_AGENT_BIN:-/usr/local/sbin/ob-agent}
now=$(date +%s)

emit() { gov_emit "$LOG_TAG" "$@"; }

emit_failure() {  # emit_failure <key> <message-body>
    # One page per DISTINCT failure, then at most hourly while it persists, so a
    # fault that the next tick cannot fix does not become a drumbeat. The timer
    # ticks every 15 minutes; on 2026-11-12 the un-deduplicated vote path paged
    # 54 times in 13 hours.
    local key="$1" body="$2" last
    last=$(cat "$ERR_STATE" 2>/dev/null || true)
    if [[ "$key|$body" != "${last#*|}" ]] || (( now - ${last%%|*} > 3600 )); then
        printf '%s|%s|%s\n' "$now" "$key" "$body" >"$ERR_STATE"
        emit "$key" user.warning "$body"
    else
        echo "$(date -u '+%Y-%m-%d %H:%M:%S UTC') $key unchanged and already paged within the hour; not paging again"
    fi
}

need_key() {  # need_key <step> — stop, and page, when no signing key is configured
    # The treasury successor key is cold and deliberately absent from this host,
    # so "no key here" is a possible STEADY state, not a crash. Say so loudly and
    # once (emit_failure pages on a changed message, then hourly) instead of dying
    # with a bare shell error nobody sees.
    if [[ -n "$KEY_FILE" && -r "$KEY_FILE" ]]; then
        return 0
    fi
    emit_failure "gov.proposal.${ID}.key-missing" \
        "proposal $ID is $1 and needs a signature, but GOV_KEY_FILE is unset or unreadable — the treasury successor key 0x5169ce02 is cold and deliberately absent from this host; run this step from the machine that holds it: GOV_KEY_FILE=<path to successor key> $0 $ID"
    exit 1
}

exec_signer() {  # print the KEY MATERIAL that signs queue/execute; non-zero if none
    # Prefer the treasury key when it happens to be on this host (same outcome,
    # one fewer key in play); then an explicitly configured key file (a machine
    # that holds one); then the sealed store, which is the normal case. Nothing
    # here writes a key to disk: the value lives in this process and the one
    # child it signs with.
    local k=""
    if [[ -n "$KEY_FILE" && -r "$KEY_FILE" ]]; then
        tr -d '\n\r' <"$KEY_FILE"
        return 0
    fi
    if [[ -n "$GAS_KEY_FILE" && -r "$GAS_KEY_FILE" ]]; then
        tr -d '\n\r' <"$GAS_KEY_FILE"
        return 0
    fi
    k=$(sudo -n "$OB_AGENT" env get "$GAS_KEY_ENV" 2>/dev/null | tr -d '\n\r') || true
    if [[ -n "$k" ]]; then printf '%s' "$k"; return 0; fi
    return 1
}

signer_address() {  # signer_address <key-material> -> address, or "" if unusable
    "$CAST" wallet address --private-key "$1" 2>/dev/null | head -1
}

preflight_gas() {  # preflight_gas <key-material> <fn> <step> — non-zero when it cannot pay
    # 🛑 A broadcast from an unfunded key is not a transient error: it retries
    # identically every 15 minutes and the raw RPC string ("insufficient funds
    # for gas * price + value: balance …, tx cost …") says nothing about WHICH
    # key was dry or what to do. So compare balance against the real price of
    # the call first and page `gas-low` with the address, the balance and the
    # shortfall — an actionable step, not a mystery (NODE-3F, 2026-12-01).
    local key="$1" fn="$2" step="$3" addr bal price gas need
    addr=$(signer_address "$key")
    if [[ -z "$addr" ]]; then
        emit_failure "gov.proposal.${ID}.gas-low" \
            "proposal $ID is $step, but the executor key could not be read (store name $GAS_KEY_ENV via ob-agent, or GOV_EXEC_GAS_KEY_FILE) — check that the credential exists: sudo -n $OB_AGENT env list"
        return 1
    fi
    bal=$("$CAST" balance "$addr" --rpc-url "$RPC" 2>/dev/null | head -1)
    price=$("$CAST" gas-price --rpc-url "$RPC" 2>/dev/null | head -1)
    if [[ ! "$bal" =~ ^[0-9]+$ || ! "$price" =~ ^[0-9]+$ ]]; then
        emit_failure "gov.proposal.${ID}.gas-low" \
            "proposal $ID is $step, but the gas balance of $addr could not be read (balance=…$bal… price=…$price…) — refusing to broadcast blind"
        return 1
    fi
    # Exact cost when the chain will estimate it; otherwise a deliberately
    # generous 10M-gas ceiling, which is above every governance op we have run.
    gas=$("$CAST" estimate "$GOV" "${fn}(uint256)" "$ID" --from "$addr" --rpc-url "$RPC" 2>/dev/null | head -1)
    [[ "$gas" =~ ^[0-9]+$ ]] || gas=10000000
    need=$(( gas * price * 13 / 10 ))
    if [[ ! "$need" =~ ^[0-9]+$ ]]; then need=$(( gas * price )); fi
    # 🛑 Compare in awk, never in bash `(( ))`: a healthy balance (1e19 wei)
    # overflows int64 and silently reads as NEGATIVE, which made the first
    # version of this gate page "DRY" for a properly funded key.
    if ! awk -v b="$bal" -v n="$need" 'BEGIN{exit !(b+0 >= n+0)}'; then
        emit_failure "gov.proposal.${ID}.gas-low" \
            "proposal $ID is $step but its gas key $addr is DRY: balance $bal wei, needs ~$need wei ($gas gas @ $price wei) — send XOM to $addr, then the next 15-minute tick executes. Nothing else is wrong."
        return 1
    fi
    echo "gas preflight ok: $addr balance $bal wei >= ~$need wei"
    return 0
}

disarm() {
    local unit="${GOV_EXEC_DISARM_UNIT:-}"
    [[ -n "$unit" ]] || return 0
    if [[ "${GOV_DRY_RUN:-0}" == "1" ]]; then
        echo "DRY: would disable $unit"
        return 0
    fi
    sudo -n systemctl disable --now "$unit" 2>/dev/null || true
}

run_finalizer() {  # run_finalizer <key-material> — stdout+stderr of the hardhat script
    # The key reaches the child through its environment only. It is never
    # written to a temp file and never echoed.
    local key="${1:-}"
    # 🛑 GOV_DRY_RUN must mean NO BROADCAST. Until 2026-12-13 this guard did not
    # exist here, so a "dry run" against proposal 19's armed flow would have
    # queued it for real; a dry run of proposal 21 on 2026-12-13 did exactly
    # that. The header promised "print instead of broadcasting" and only
    # disarm() honoured it.
    if [[ "${GOV_DRY_RUN:-0}" == "1" ]]; then
        echo "executed: DRY-RUN — $FINALIZER was NOT run for proposal $ID (no transaction broadcast)"
        return 0
    fi
    ( cd "$COIN_DIR" && \
      MAINNET_DEPLOYER_PRIVATE_KEY="$key" PROPOSAL_ID="$ID" \
      timeout 900 npx hardhat run "$FINALIZER" --network mainnet 2>&1 )
}

run_voter() {  # cast a FOR vote once the window opens; non-zero on failure
    if [[ "${GOV_DRY_RUN:-0}" == "1" ]]; then
        echo "executed: DRY-RUN — no vote was cast for proposal $ID"
        return 0
    fi
    ( cd "$COIN_DIR" && \
      MAINNET_DEPLOYER_PRIVATE_KEY="$(cat "$KEY_FILE")" PROPOSAL_ID="$ID" VOTE_SUPPORT=1 \
      timeout 900 npx hardhat run "${GOV_VOTER:-scripts/governance/vote-revision-2026-10.cjs}" \
      --network mainnet 2>&1 )
}

st=$(gov_prop_state "$ID")
name=$(gov_prop_state_name "$st")
echo "$(date -u '+%Y-%m-%d %H:%M:%S UTC') proposal $ID state: $name"

case "$st" in
    ERROR)
        emit "gov.proposal.${ID}.execute-blocked" user.warning \
            "could not read proposal $ID state — governance is UNWATCHED until this is fixed"
        exit 2
        ;;
    5)
        echo "already executed; disarming"
        disarm
        exit 0
        ;;
    7)
        emit "gov.proposal.${ID}.expired" user.warning \
            "proposal $ID EXPIRED before it was queued — the vote is lost and must be re-proposed"
        disarm
        exit 1
        ;;
    1)
        # Voting is open. Cast the governance-weight FOR vote once. Check the
        # chain FIRST: a repeat run after the vote landed reverts AlreadyVoted
        # (selector 0x7c9a1cf9) and the node's message is a bare "execution
        # reverted", so string-matching the error alone pages a false failure
        # every interval (observed 2026-11-12 on proposal 17).
        voted=$(gov_has_voted "$ID")
        if [[ "$voted" == "true" ]]; then
            echo "vote already cast by $GOV_VOTER; nothing to do"
            exit 0
        fi
        need_key "Active, no vote from $GOV_VOTER"
        out=$(run_voter) && {
            if [[ "${GOV_DRY_RUN:-0}" == "1" ]]; then
                echo "DRY: vote NOT cast; proposal $ID still has no vote from $GOV_VOTER"
                exit 0
            fi
            emit "gov.proposal.${ID}.vote-cast" user.info \
                "proposal $ID: FOR vote cast by the governance-weight account"
            exit 0
        }
        if gov_is_already_voted_error "$out"; then
            echo "vote already cast by $GOV_VOTER (revert); nothing to do"
            exit 0
        fi
        emit_failure "gov.proposal.${ID}.vote-failed" \
            "proposal $ID is Active but the vote FAILED — $(tail -3 <<<"$out" | tr '\n' ' ' | cut -c1-300)"
        exit 1
        ;;
    3)
        # 🛑 `queue(uint256)` is PERMISSIONLESS, exactly like execute:
        # Coin/contracts/OmniGovernance.sol:639 checks only that the state is
        # Succeeded and that the QUEUE_DEADLINE has not passed — no role, no
        # caller check. 2026-11-25: this branch used to require the cold treasury
        # key (need_key), which meant a Succeeded proposal could only be queued
        # from the machine that holds 0x5169ce02. That is wrong — the signer
        # carries no authority, it only pays gas. Same treatment as the execute
        # step (founder decision 2026-11-23).
        QUEUE_KEY=$(exec_signer) || {
            emit_failure "gov.proposal.${ID}.key-missing" \
                "proposal $ID is Succeeded, but no executor key is available — queue is permissionless, so any funded key works: the store credential $GAS_KEY_ENV (sudo -n $OB_AGENT env get $GAS_KEY_ENV) or GOV_EXEC_GAS_KEY_FILE"
            exit 1
        }
        echo "signing queue with $(signer_address "$QUEUE_KEY") from the store (queue is permissionless; the signer holds no authority, it only pays gas)"
        preflight_gas "$QUEUE_KEY" queue "Succeeded (queue due)" || exit 1
        out=$(run_finalizer "$QUEUE_KEY") || {
            emit "gov.proposal.${ID}.queue-failed" user.warning \
                "queueing proposal $ID FAILED — $(tail -3 <<<"$out" | tr '\n' ' ' | cut -c1-300)"
            exit 1
        }
        if [[ "${GOV_DRY_RUN:-0}" == "1" ]]; then
            echo "DRY: queue NOT broadcast; proposal $ID is still $(gov_prop_state_name "$(gov_prop_state "$ID")")"
            exit 0
        fi
        st2=$(gov_prop_state "$ID")
        emit "gov.proposal.${ID}.queued" user.info \
            "proposal $ID queued (state now $(gov_prop_state_name "$st2"))"
        exit 0
        ;;
    4)
        eta=$(gov_timelock_ready_at "$ID")
        if [[ -z "$eta" ]]; then
            emit "gov.proposal.${ID}.execute-blocked" user.warning \
                "proposal $ID is Queued but its timelock ETA could not be read — refusing to broadcast blind"
            exit 2
        fi
        if (( eta > now )); then
            echo "not ready until $(date -u -d "@$eta" '+%Y-%m-%dT%H:%MZ'); nothing to do"
            exit 0
        fi
        echo "timelock expired at $(date -u -d "@$eta" '+%Y-%m-%dT%H:%MZ') — executing"
        EXEC_KEY=$(exec_signer) || {
            emit_failure "gov.proposal.${ID}.key-missing" \
                "proposal $ID is Queued and past its timelock ETA, but no executor key is available — execute is permissionless, so any funded key works: the store credential $GAS_KEY_ENV (sudo -n $OB_AGENT env get $GAS_KEY_ENV) or GOV_EXEC_GAS_KEY_FILE"
            exit 1
        }
        echo "signing execute with $(signer_address "$EXEC_KEY") from the store (execute is permissionless; the signer holds no authority, it only pays gas)"
        preflight_gas "$EXEC_KEY" execute "Queued and past its timelock ETA" || exit 1
        out=$(run_finalizer "$EXEC_KEY")
        rc=$?
        if [[ "${GOV_DRY_RUN:-0}" == "1" ]]; then
            echo "DRY: execute NOT broadcast; proposal $ID is still $(gov_prop_state_name "$(gov_prop_state "$ID")")"
            exit 0
        fi
        st2=$(gov_prop_state "$ID")
        if [[ "$st2" == "5" ]]; then
            tx=$(grep -oE '^(executed|queued): 0x[0-9a-fA-F]{64}' <<<"$out" | tail -1)
            emit "gov.proposal.${ID}.executed" user.warning \
                "proposal $ID EXECUTED${tx:+ ($tx)} — follow-through: rebuild + roll the five gateways, then post-revision-wiring.cjs if this revision needs it"
            rm -f "$ERR_STATE"
            disarm
            exit 0
        fi
        # Failed while legally ready. De-duplicate (emit_failure): page when the
        # error changes, and at most once an hour otherwise.
        emit_failure "gov.proposal.${ID}.execute-failed" \
            "proposal $ID is legally ready but execute FAILED (rc=$rc) — $(tail -3 <<<"$out" | tr '\n' ' ' | cut -c1-300)"
        exit 1
        ;;
    *)
        echo "nothing to do in state $name"
        exit 0
        ;;
esac
