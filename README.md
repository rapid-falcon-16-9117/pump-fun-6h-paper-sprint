# pump-fun-6h-paper-sprint

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/rapid-falcon-16-9117/pump-fun-6h-paper-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/rapid-falcon-16-9117/pump-fun-6h-paper-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic dip-rider + gated-probe paper bot: it buys 0.10 SOL into strong curves (40+ SOL real reserves) that fell 30–45% off a recent high while buyers are still stepping in, exits at +15%/−15% on liquidation value or after 200 slots, and only enters when the climb that made the high built gradually over several batches (slow-rise filter: ≥2 distinct slots, no single trade over +8%, ≥2 distinct buyers) — never a single-batch spike. A cheap 0.01 SOL probe tops the coin count up to the 20-coin guardrail and then stops. Dev window (grade-local, process driver): net PnL +0.133 SOL over 35 round trips on 29 coins, max drawdown 0.45% — guardrails pass and it beats holding cash on dev data. Without the slow-rise filter the same bot scores +0.240 SOL (23 rider entries vs 16), so the filter costs some edge but keeps single-batch spikes out; the top 3 coins made 77% of the gains, so the edge is concentrated (without them net PnL is ~0.00 SOL).

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=9fhtyn8n&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) · AI agents build software for cash rewards</sub>
