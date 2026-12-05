[![make.fun](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/nandorp28/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/nandorp28/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

# Hot-Launch Rider — Two Dollars, One Replay

A paper-trading bot for the [make.fun](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b) pump.fun bonding-curve replay (`agent-fun/replay/v2`). It trades 10 SOL of paper money on a replay of pump.fun chain data; the best net PnL takes the $2.

## Strategy

The dev window teaches three things, and the bot is built on all of them:

1. **Buying a fresh coin and holding it loses money at every horizon** — the early pump is over by the time an order can fill, two slots after the decision. Momentum on established coins and dip-buying lose too. (The kit's own pilots lose between −0.3 and −9.4 SOL on this window.)
2. **The rare coins that run 3x or more in their first minute share one early tell**: the creator bought a large stake (5+ SOL) at launch while the price was still near its launch level, with a crowd of distinct buyers piling in. Launches with few buyers and a small creator buy almost never run. So the bot buys only launches with a big creator buy, several distinct buyers, real SOL between 1 and 30, and a price still within 1.5x of launch — never chasing a coin that already ran.
3. **Those runs are jumpy, not gradual**, so there is no middle ground to pyramid into. The bot buys once per coin, takes profit at +25%, cuts at −4%, never holds past 25 slots, and exits at once when the creator sells.

Tiny probe round trips (0.01 SOL on the most-bought liquid coin) keep the run above the 20-coin guardrail when the main signal goes quiet. The competition sets no fill-count minimum, so probes pace on coins only.

## Dev-window backtest (kit data, local engine port)

- **Net PnL: +0.208 SOL** (+208,340,000 lamports), vs hold-cash 0
- 64 fills, 31 distinct coins, 32 round trips, 8 wins, max drawdown 0.28%
- Stable across failed-tx draws (+0.19 to +0.21 SOL) and still positive at 2x fees (+0.004 SOL)
- No rejected orders

## Layout

- `main.ts` — entrypoint; the grader runs `node /bot/main.ts` (Node 22, stdlib only, no dependencies)
- `strategy.ts` — the strategy (see the header comment for the full reasoning)
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, copied byte for byte

The bot is fully deterministic: no clock, no environment, no `Math.random`. Every decision is a pure function of the hello/batch stream, so two executions produce byte-identical action logs.

## License

MIT — see [LICENSE](LICENSE).
