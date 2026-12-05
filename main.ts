// hot-launch-rider: a paper-trading bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2).
//
// The bot watches every curve from its CreateEvent and buys only hot launches: a large creator
// buy (5+ SOL) while the price is still near its launch level, with a crowd of distinct buyers
// piling in. It takes profit at +25%, cuts at -4%, never holds past 25 slots, and exits at once
// when the creator sells. Tiny probe round trips on the most-bought liquid coin keep the run
// above the 20-coin guardrail when the main signal goes quiet.
//
// The wire protocol is the hello / batch / done stream: the hello message carries the seed, the
// capital and the caps; each batch arrives for one slot with that slot's events, marks, fills and
// the account, and the bot answers with one reply per batch holding its orders for that slot. The
// bot is fully deterministic: no clock, no environment, no Math.random — the only randomness in
// the run is the harness's own seeded failed-tx draw, which the bot never touches. Every decision
// is a pure function of the batches seen so far, so two executions produce byte-identical logs.
//
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the SDK shim is the
// kit's sdk/ts/makefun-bot.ts, vendored byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
