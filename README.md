# Pump.fun 6H Paper Sprint (Dec 16) — paper momentum bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/0xsolsepatu/pump-dec16-paper-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/0xsolsepatu/pump-dec16-paper-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

A deterministic, paper-only trading bot for make.fun's
[pumpfun-replay/v2](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
harness: 10 SOL of paper money, a 6-hour pump.fun bonding-curve replay,
ranked by net PnL after every fee. No wallet, no key, no network, no real
funds — the bot only answers the harness's batches with orders.

## Strategy

Selective momentum bought on pullbacks. The dev window shows most pump.fun
coins decay and the 2-slot fill latency punishes chasing vertical moves, so
the bot trades rarely and leaves quickly:

- **Entry filter** — real SOL reserve between 6 and 70 SOL (so the
  1%-of-reserve order cap allows a meaningful position, and the curve is not
  about to complete), a clear ~6-minute uptrend (+25% to +300% over ~900
  slots), a shallow short pullback (−12% to +8% over ~140 slots),
  buy-dominated flow (≥80% of ≥1.5 SOL in the last ~320 slots) from at
  least 15 distinct buyers, and not already rolling over from its peak.
- **Sizing** — 92% of the harness order cap, at most 0.35 SOL per position,
  at most 5 open positions (the harness cap), long cooldown before
  re-entering a coin.
- **Exits** — take-profit at +18%, stop-loss at −3%, a trailing stop that
  arms at +9% and fires on a 6% give-back, an ~8-minute time stop, and a
  stale-coin exit. Exits are evaluated before entries every batch.
- **Guardrail fallback** — the competition wants round trips of ≥0.01 SOL on
  at least 20 coins with ≤50% drawdown; if the bot is short of that count
  late in the window it makes small qualifying trades on liquid, rising,
  buy-dominated coins (any liquid coin in the final stretch).
- **Determinism** — no clock, no environment, no `Math.random`; every
  decision is a pure function of the batches received, so the harness's two
  executions produce byte-identical action logs.

## Layout

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`).
- `strategy.ts` — the whole strategy, parameters at the top.
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte; it
  owns the `agent-fun/replay/v2` wire protocol.

## Run / grade locally

```sh
node cli/makefun.mjs grade-local --kit <kit dir> --bot . --driver process
```

(from the competition kit directory; `--driver docker` is the server's
sandbox where Docker is available.)

## License

MIT — see [LICENSE](LICENSE).
