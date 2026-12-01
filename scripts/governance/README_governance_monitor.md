# Governance monitoring and execution (2026-10-31)

Founder directive: **governance issues are ALERT class** — they must reach the
alert system (journald `sentryAlert:` → Vector → Sentry) when they happen, not sit
in a markdown file until someone reads it. Two units implement that:

| Unit | What it does |
|---|---|
| `omnibazaar-gov-monitor.timer` → `governance-monitor.sh` | Every 10 min: reads `OmniGovernance.state(id)` for every proposal and **pages** on any state that needs a human. |
| `omnibazaar-gov-execute-16.timer` → `execute-proposal.sh 16` | Every 15 min: performs the one legal step for proposal 16, and only when the on-chain timelock says it is legal. Disarms itself after success. |

Both run as `omnirick`, use absolute paths (`cast` lives in
`~/.foundry/bin`; a bare `cast` under cron silently resolved to nothing once —
TODO 13a7).

## What pages, and what does not

| State | Key | Class |
|---|---|---|
| Active, vote NOT yet cast by `$GOV_VOTER`, past the 45-minute grace window | `gov.proposal.<id>.voting-open` | **ALERT** (needs votes) |
| Active, vote NOT yet cast, still inside the grace window | — | journald line only (the auto-voter ticks every 15 min) |
| Active, vote already cast by `$GOV_VOTER` | — | journald line only (nothing left to do) |
| Succeeded | `gov.proposal.<id>.queue-due` | **ALERT** (expires 14 days after voting closed) |
| Queued, timelock elapsed | `gov.proposal.<id>.execute-due` | **ALERT** |
| Expired | `gov.proposal.<id>.expired` | **ALERT** (the vote is lost) |
| Executed | `gov.proposal.<id>.executed` | **ALERT, once ever** — follow-through is work (rebuild + roll) |
| Queued, timelock pending | — | journald line only |
| Defeated / Cancelled | — | journald line only (nothing to do) |
| Monitor cannot read state | `gov.monitor.failed` | **ALERT** — silence must never look like health |
| A legal step cannot pay for its own gas | `gov.proposal.<id>.gas-low` | **ALERT** — fund the printed address, next tick acts |

ALERT = `logger -p user.warning` (files a Sentry issue). Recovery (`…resolved`)
and one-off success notices are `user.info`, which the forwarder drops: a
self-heal must not sit in the issue list forever
(`memory/alerting_hygiene_2026-10-25.md`).

Standing conditions re-emit at most once an hour while they persist. `executed`
fires once, and only for a proposal the monitor previously saw awaiting action —
otherwise the first run pages once per historical execution (it did, 2026-10-31:
six issues for proposals 10–15, all ignored afterwards).

🛑 **The hourly hysteresis only works if the ledger advances its own timestamp.**
`want()` must write `now` for the key it just emitted; keeping the old timestamp
inverts the guard an hour later, after which every run re-emits. That defect
turned proposal 17's `voting-open` into 78 pages in 14 hours (2026-11-12, one per
10-minute tick). The executor's failure paths have the same rule
(`emit_failure` in `execute-proposal.sh`): page on a changed error, otherwise at
most hourly — the un-deduplicated vote path produced 54 pages from a single,
already-successful vote.

## The timelock is read, never assumed

`gov_timelock_ready_at(id)` computes the operation id exactly as
`OmniGovernance._getTimelockId` does —

```
salt = keccak256(abi.encodePacked("OmniGov", proposalId))
id   = keccak256(abi.encode(targets, values, calldatas, bytes32(0), salt))
```

— then asks the timelock controller for `getTimestamp(id)`. Verified against the
live `ProposalQueued` log for proposal 16.

🛑 **Proposal 16's delay is 7 days, not 48 hours.** The contract classifies the
proposal's selectors, and `upgradeToAndCall` (participation-proxy upgrade) is a
CRITICAL selector, so `OmniTimelockController` applied the 7-day critical delay.
Two documents carried the 48-hour ROUTINE figure; the measured ETA is
**2026-11-07T18:56Z**. Executing before then reverts (`operation is not ready`).

## Verifying the alert path without waiting for a timelock

```
GOV_DRY_RUN=1 GOV_CLOCK_SKEW=864000 GOV_STATE_FILE=/tmp/govstate \
  Coin/scripts/governance/governance-monitor.sh
```

prints what would be sent, including `gov.proposal.16.execute-due`, and the
second run is suppressed by the hourly hysteresis. `GOV_CLOCK_SKEW` is test-only;
production runs never set it.

## Adding a proposal to the executor

`omnibazaar-gov-execute-16.{service,timer}` are deliberately proposal-specific:
auto-executing arbitrary governance actions is a policy decision, not a default.
For another proposal, copy the pair with the new id in `ExecStart`, set
`GOV_EXEC_DISARM_UNIT` to the new timer, and `systemctl daemon-reload && enable
--now`. The monitor pages for it either way.

**Since 2026-11-25 there are also cron entries** (`crontab -l`, lines
`*/15 * * * * execute-proposal.sh <id>`), which is how proposals 18, 19 and the
registry repair are advanced. Same contract: one id per entry, idempotent, reads
the on-chain state first. `advance-registry-repair.sh` finds its proposal by
description hash and delegates here.

## The execute/queue signer carries no authority — but it must be funded

`execute(id)` and `queue(id)` are permissionless (`OmniGovernance.sol:700,639`
check only the state), so the signer of those two steps pays gas and nothing
more. That means any funded key works; it does **not** mean any key works.

- The executor key lives in the **sealed store** as `GOV_EXEC_GAS_KEY`
  (address `0x41f87481…ed7B`) and is read with
  `sudo -n /usr/local/sbin/ob-agent env get GOV_EXEC_GAS_KEY` for the length of
  one process. No private key sits as a plaintext file on a server — founder
  directive 2026-12-01, and the reason the 2026-12-01 outage happened at all was
  a stale plaintext `.pk`. `GOV_EXEC_GAS_KEY_FILE` still works for a machine that
  holds the key as a mode-600 file.
- `GOV_KEY_FILE` (treasury successor `0x5169ce02…`, cold, not on this host)
  signs **vote** — that one needs the voting weight.

🛑 **The 2026-12-01 failure (NODE-3F):** the executor used to read a plaintext
`.pk` copy of the *public node gas faucet* key. That key was rotated out on
2026-11-28 (it had leaked into a log) and the file was left behind holding
0.00616 XOM, so proposal 18's execute broadcast from a wallet that could not pay
for its own transaction: `insufficient funds for gas * price + value`. Three
rules came out of it:

1. The executor never shares a key with a public-facing payout wallet.
2. The executor key lives in the sealed store, never as a plaintext file.
3. `preflight_gas` checks balance against `cast estimate × gas price × 1.3`
   **before** broadcasting, and pages
   `gov.proposal.<id>.gas-low` with the address, the balance and the shortfall.
   A dry key is now an actionable one-line page instead of a raw node error
   that retries identically every 15 minutes.

When the page says the key is dry: send XOM to the printed address and the next
15-minute tick executes the proposal. Nothing else needs touching.
