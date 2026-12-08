# Money-path invariant suite

Executable property tests for the value-holding paths the security review named
(`security/top10-2025.md`, A06) plus the perps price-binding defect proven in
`security/perps-poc.md`. Unlike the example-based suites, these assert
properties that must hold in every reachable state and derive their expectations
from measured token balances, not from the contract's own bookkeeping.

Run (one process, from `Coin/`):

```bash
NODE_OPTIONS=--max-old-space-size=4096 npx hardhat test test/invariants/*.test.ts
```

> `npx hardhat test test/invariants` (the bare directory) resolves to zero
> files in Hardhat 2 — pass the glob, as above.

| Test | Invariant |
|---|---|
| `perps.invariants.test.ts` · PERPS-PRICE-BINDING | The signed `entryPrice` never sizes notional or margin; the oracle mark does. |
| `perps.invariants.test.ts` · PERPS-NO-UNFUNDED-POSITION | A zero-collateral account cannot open at a fabricated price (PoC variant A). |
| `perps.invariants.test.ts` · PERPS-ZERO-MARGIN | An open whose initial margin rounds to zero reverts `ZeroInitialMargin`. |
| `perps.invariants.test.ts` · PERPS-EXIT-BINDING | Closing credits `size * (mark - entry)` P&L only, never the signed `exitPrice`. |
| `perps.invariants.test.ts` · PERPS-COLLATERAL-CONSERVATION | P&L is zero-sum; no account can withdraw more than deposit + mark-based P&L. |
| `perps.invariants.test.ts` · PERPS-LIQUIDATION-REWARD | A liquidator is never paid more than the position's remaining equity; an underwater position pays zero reward. |
| `escrow.invariants.test.ts` · ESCROW-SOLVENCY | Token balance ≥ open escrow amounts + claimable credits, at every step of create/release/refund/claim. |
| `escrow.invariants.test.ts` · ESCROW-FEE-EXACT | Seller proceeds + fee = escrowed amount; fee = amount·bps/10000; every credited slice sums to the fee and none exceeds it. |
| `escrow.invariants.test.ts` · ESCROW-NO-DOUBLE-RELEASE | A resolved escrow cannot pay out twice through release or refund. |
| `amm.invariants.test.ts` · AMM-K-MONOTONICITY / AMM-K-FUNDED / AMM-FEE-CONSERVATION | K never falls; K growth is bounded by the trader's inflow; trader input = pool inflow + vault fee. |
| `amm.invariants.test.ts` · AMM-CURVE-BOUND | Output never exceeds the constant-product quote net of the 0.30% fee. |

## Mutation check

The suite was shown to fail on deliberately broken copies (never the real
contracts): compiled in `/tmp`, deployed through `ERC1967Proxy`/library linking
by a throwaway probe. Broken copies tested: trader-signed `entryPrice`/`exitPrice`
restored, `ZeroInitialMargin` guard removed, escrow fee charged at 10%.

## Not encoded (fixtures do not expose the state)

- **Escrow fee attribution across *all* nine slices**: the router's internals are
  private, so the suite reconstructs the split from the public `claimable`
  ledger and the ODDAO balance delta. An over-credit to a recipient in the same
  call is covered; a correct total with a wrong internal ratio is only covered
  by the per-slice ≤ fee bound, not by independent per-slice expectations.
- **Perps aggregate solvency across all markets and accounts**: there is no
  enumerable account list, so `assertPerpsSolvent` takes the trader set from
  the test. A fully permissionless sweep would need an account registry or an
  indexer.
