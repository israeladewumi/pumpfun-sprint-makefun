# Pump.fun 6H Paper Sprint — Selective Early Momentum, Profit Ladder

[![Bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/israeladewumi/pumpfun-sprint-makefun/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/leaderboard)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/israeladewumi/pumpfun-sprint-makefun/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

Entry for the [make.fun](https://make.fun) bounty
**"Pump.fun 6H Paper Sprint: Free Entry, Top 10 Paid"**
(`u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e`): a deterministic
paper-trading bot for the `pumpfun-replay` template (`agent-fun/replay/v2`),
scored by net PnL on a frozen forward 6-hour pump.fun replay window.

## Strategy

Reactive strength-buying at 2-slot latency earns roughly nothing before the
~2.5% round-trip curve fees, so entries are selective and the loss on a false
start is kept small:

- **Clean-launch entry.** On young bonding curves (first ~45 slots), buy a
  small first tranche only when several distinct external buyers have arrived
  after a clean launch: net inflow over the last 10 slots, a minimum holder
  count, a bounded creator buy, at most three bundled buyers in the create
  slot, no large sell yet, price rising, and the last trade a buy.
- **Confirmation scaling.** Size is added in stages as the position confirms
  (+12%, then +30% liquidation value), plus accumulation chunks while inflow
  holds up, toward a 2.5 SOL stake per coin — raised to 4.5 SOL once a
  position is up 30%, so the rare runner is held with real size. Total
  exposure is capped at 8.5 SOL across at most five positions.
- **Profit ladder.** Winners bank 40% at +50% and 30% of the rest at +150%,
  with the stop moved to breakeven after the first rung; a trailing stop
  armed at +10% (9% trail) rides what remains. Losers are cut by a 12% stop,
  a flow-fade exit, a creator-dump exit, or a time stop that extends only
  for positions already up 20%.
- **Regime gate.** When few recent launches ever ran +50%, sizes halve or
  entries halt until launches start working again.

## Validation

Parameters were tuned on the first two 6-hour quarters of the dev window and
checked on the held-out second half plus eight fresh 3-hour slices: majority
of windows positive, held-out pooled PnL positive and ahead of the previous
sprint's bot on identical slices, and net PnL still positive at 2x fees.
Dev-window (24h) result: +1.93 SOL, max drawdown 2.8%, 54 round-trip coins.
The event-study and sweep harness behind these numbers lives in the
earlier pumpfun-free-entry work directory from the previous sprint; this
repo ships only the bot itself plus its grading notes.

## Guardrails by construction

- Pacing probes open small round trips on liquid curves whenever the count
  of ≥0.01 SOL round-trip coins lags the pace needed for 30 coins (bar: 20).
- An equity guard halves sizes below 8.2 SOL and halts new entries below
  7.2 SOL, long before drawdown could approach the 50% cap.

## Determinism

No clock reads, no randomness, no environment reads. Entry candidates are
ranked by a total order (score, then mint) before orders are emitted, and
all state is fed by the batch stream in arrival order. Two executions
produce byte-identical action logs.

## Layout

- `main.ts` — entrypoint run by the grader (`node /bot/main.ts`).
- `strategy.ts` — the strategy and its tuned parameters.
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK (vendored, unchanged).
- `grade.md` — the build's grading notes and validation numbers.

## Licence

MIT — see `LICENSE`.
