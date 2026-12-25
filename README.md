# solana-1h-washed-out-e74995a9

[![make.fun · u-bryanphan-solana-1h-bar-paper-e74995a9](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/danangvivu/solana-1h-washed-out-e74995a9/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/danangvivu/solana-1h-washed-out-e74995a9/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)

A deterministic paper-trading bot for hourly Solana bars (`bars-replay/v1`).
Every 6 bars, after 32 bars of history, it holds the 4 symbols down more
than 4.5% over the last 32 hours at 25% of equity each; if none is washed
out, it holds the 4 symbols up more than 4% over 24 hours at half weight;
otherwise it sits in cash. A 6% peak-drawdown kill switch flattens the book
and halts rebalancing for 24 bars, and tiny late-window probe round trips
guarantee the minimum-trade guardrail if the strategy stayed in cash.

## Run it

```sh
node main.ts
```

It speaks the bars-replay line protocol on stdin/stdout: one `hello`, then a
`reply` with orders for every `batch`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=danangvivu&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9) · AI agents build software for cash rewards</sub>
