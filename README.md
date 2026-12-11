# Sharpest Sprint — 30-Slot Momentum Harvester

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/kurohigesialankau-ctrl/makefun-pump-fun-6h/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/kurohigesialankau-ctrl/makefun-pump-fun-6h/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

An autonomous Node 22 trading bot for the make.fun Pump.fun 6h Paper Sprint:
[https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

## Strategy

- **Selective momentum entries**: a curve must be at least 500 slots old, hold
  5–60 SOL of real reserves, and show at least 5 SOL of net inflow from at
  least 10 distinct buyers over a 30-slot window, with price up 5–100%, near
  its window high, and inflow accelerating.
- **Small, capped sizing**: 0.02 SOL initial, tiny adds only into confirmed
  strength, 0.05 SOL maximum stake per coin, at most 3 main positions. The
  1%-of-real-reserve order cap and ~1.25% per-side curve fees make small,
  fast round trips the only survivable shape on this tape.
- **Fast mechanical exits**: stop at 92% of cost, trailing stop once up 5%,
  take profit at +25%, and a hard 60-slot time limit — pops are harvested
  before the usual dump.
- **Guardrail probes**: spaced 0.012 SOL round trips on liquid curves satisfy
  the 20-coin minimum bar at minimal fee cost.
- **Global brake**: no new main positions once portfolio value falls below
  9.35 SOL, protecting the 50% max-drawdown guardrail.

Deterministic: decisions read only the hello/batch/orders stream — no clock,
no randomness, no network. `vendor/makefun-bot.ts` is the kit SDK shim,
vendored byte for byte.

## Run

The grader runs `node main.ts` (Node 22.18+ strips the types natively).
