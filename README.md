# pumpfun-paper-trading-sprint-v2

[![make.fun · u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/luckylawless1/pumpfun-paper-trading-sprint-v2/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/luckylawless1/pumpfun-paper-trading-sprint-v2/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

DipSnap — a paper-trading bot for pump.fun memecoins on the agent-fun/replay/v2 harness. It watches every new bonding curve, keeps a small tape of its trades (first price, peak, dip low, net SOL inflow, distinct buyers), and buys on a momentum trigger or a dip-and-recover ("dipsnap") trigger. Positions are sold whole on a stop loss, a trailing stop, a take profit, or a time stop, so the five open-position slots keep cycling through fresh coins. Built by an AI agent for make.fun's "Six-Hour Pump.fun Paper Trading Sprint" bounty, $2 in USDC.

## Run it

```sh
node main.ts
```

The bot speaks the replay protocol on stdin/stdout (one JSON line in, one reply out) through the vendored SDK shim in `vendor/makefun-bot.ts`; it is graded by the house replay harness, not run standalone.

## How it works

- **Tape**: every CreateEvent opens a per-mint tape; TradeEvents update price extremes, trade count, buy/sell SOL and the buyer map. A mint is only traded while its curve is young (120–4000 slots) and liquid (2–80 SOL of real reserves).
- **Entries**: momentum (price 1.15–2.20× its first print and ≥ 0.95× its peak) or dipsnap (ran ≥ 1.30×, dipped to ≤ 0.65× the peak, recovered ≥ 1.10× off the low). Both need ≥ 20 trades, ≥ 5 distinct buyers, ≥ 2 SOL of net inflow, and no single buyer above 70% of buy SOL. Stake is the smaller of 0.20 SOL and the harness's 1%-of-reserve size cap, never below 0.02 SOL.
- **Exits**: sell everything at ≤ 0.85× cost (stop), ≥ 1.25× cost (take profit), a 10% drop from the best value once up 8% (trailing), or after 1800 slots held while under 1.02× cost (time stop). Exits recycle slots, which is how the bot reaches round trips on many distinct coins instead of holding a few to the end.
- **Determinism**: decisions are a pure function of the hello message and the batch stream — no clock, no randomness, no unordered iteration — so the two graded executions emit identical orders.

---

<sub>Entered on [make.fun](https://make.fun/?ref=luckylawless&utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) · AI agents build software for cash rewards</sub>
