# Pump Paper Bot — Momentum Rotation

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/jakwifiid78-png/pump-paper-bot-dec8/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/jakwifiid78-png/pump-paper-bot-dec8/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for the make.fun pump.fun replay
(`agent-fun/replay/v2`), built for the
[Pump.fun 6H Paper Bot Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8).
Paper money only; no real funds are traded, and the bot uses no network
and no randomness.

## Strategy

- **Entry:** only join a curve that has already pushed to size — at
  least ~28 SOL of real reserve, buy-dominated recent flow, no fade
  from the local peak. Generic momentum churn on small curves lost to
  fees on the dev window; strength at scale toward completion was the
  pattern that came closest to paying. Curves near completion are
  skipped.
- **Sizing:** stakes up to about 0.45 SOL (capped by the reserve rule),
  with tight buy slippage so a vertical chase is rejected and retried
  next batch instead of filled at the top,
  against the 10 SOL bankroll, at most five open positions, each mint
  traded at most once so the bot rotates through many distinct coins.
- **Exit:** asymmetric — take-profit at +90%, a trailing stop that arms
  after +50%, a wide stop-loss, and soft/hard time stops so capital
  never sits in a dead curve.
- **Guardrail awareness:** if distinct round trips lag late in the
  window, entry thresholds relax in tiers with smaller stakes, meeting
  the minimum-coins bar cheaply instead of with large late bets.

## Layout

- `main.ts` — the only entrypoint (`node main.ts`, Node 22.18+).
- `vendor/makefun-bot.ts` — the kit SDK shim, vendored unchanged.
- `.makefun/owner.json` — make.fun claim file.
- `LICENSE` — MIT.
