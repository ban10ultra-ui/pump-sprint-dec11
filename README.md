# Breadth-Velocity Paper Bot — Pump.fun 6h Paper Sprint

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/ban10ultra-ui/pump-sprint-dec11/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/ban10ultra-ui/pump-sprint-dec11/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic paper-trading bot for the make.fun
[Pump.fun 6h Paper Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
(`pumpfun-replay`, ranked by net PnL on 10 SOL of paper capital). No real funds are traded.

## Strategy

Most fresh pump.fun curves die within slots, late momentum is a top, and dip-buying mature
coins bleeds fees. The entry shape that kept a positive expectancy after fees on the dev
window was **breadth arriving fast**: at least seven distinct non-creator wallets buying
within the first eight slots of a coin's life, at least 3 SOL of buy flow, almost no selling,
and the price not yet run (under +45% from launch). That is organic discovery before the
markup, as opposed to one whale or a create-slot bundle moving the price first.

A second leg trades **big launches**: 20+ SOL from at least five wallets in the first slot
or two, with no early sells and no single whale dominating. (Curves that complete do so
inside the create slot, before any fill can land, so this leg trades the momentum of a big
launch rather than the completion itself.)

- **Sizing.** Breadth positions start with a small tranche and add only inside the first
  ten slots, while the price holds near the entry and fresh buyers keep arriving. Every
  tranche respects the replay's 1%-of-real-reserve cap. Big-launch tickets are single
  tranches of up to 0.3 SOL. Total exposure is capped and at most four main positions run
  at once.
- **Exits.** Mechanical: a 10% stop against cost, a trailing stop (armed at +5%, 4.5%
  trail), a +50% take-profit, exits on creator sells, flow fades, staleness, and a hard
  time limit (200 slots; 60 for big-launch tickets).
- **Guardrail pacing.** The run needs a ≥0.01 SOL round trip on at least 20 coins. The bot
  counts finished round trips and, whenever they lag a slot-based pace, runs a tiny
  0.02 SOL round trip on a liquid coin, so the run stays legal even in a window where the
  signal never fires.
- **Drawdown brake.** Stakes halve after a 10% give-back from peak equity and new entries
  stop after 18%, keeping drawdown far from the 50% guardrail.

## Determinism

No clock, no randomness, no environment reads, no network. Every decision is a function of
the batches received so far; candidate ties break on the mint string. Two executions on the
same window produce byte-identical action logs (verified by `grade-local`, which runs the
bot twice).

## Layout

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`).
- `strategy.ts` — the strategy and its parameters.
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` SDK shim, vendored.

## Dev-window result

`grade-local` on the published dev window: **+0.56 SOL** net PnL, 77 round trips over 77
coins, max drawdown 5.1%, guardrails met, still positive (+0.31 SOL) at double fees.

## License

MIT — see `LICENSE`.
