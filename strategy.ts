// Hot-launch rider for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// What the dev window teaches, in order:
//  - Buying a fresh coin and holding it loses money at every horizon: the early pump is over by
//    the time an order can fill, two slots after the decision. Momentum on established coins and
//    dip-buying lose too. The pilots lose between -0.3 and -9.4 SOL here.
//  - The rare coins that run 3x or more in their first minute share one early tell: the creator
//    bought a large stake (5+ SOL) at launch while the price was still near its launch level, and
//    a crowd of distinct buyers piled in with them. Launches with few buyers and a small creator
//    buy almost never run; launches with many buyers and a big creator buy run most often. The
//    sniper pilot's filter (at most 3 buyers, creator buy at most 2.5 SOL) excludes exactly the
//    coins that run, so this bot inverts it.
//  - Those runs are jumpy, not gradual: a position is either up multiples within a few slots or
//    drifting down, so there is no middle ground to pyramid into. The bot therefore buys once per
//    coin, takes profit at +25%, cuts at -4%, and never holds past 25 slots; the creator selling
//    exits at once. A rocket that keeps running past the take-profit is re-caught only by its
//    fill landing later, which the two-slot latency sometimes gifts.
//  - The guardrail (20 distinct mints with a >=0.01 SOL round trip) is met with tiny probe round
//    trips on the most-bought liquid coin whenever the bot's own coin count lags the pace; the
//    competition sets no fill-count minimum, so probes pace on coins only.
//
// Deterministic by construction: no clock, no randomness, no environment; iteration only over
// insertion-ordered maps fed by the batch stream, so the two graded executions agree byte for
// byte. The only output is the reply protocol; diagnostics go to stderr.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Distinct non-creator buyers seen before entry. */
  minBuyers: number;
  /** The creator's own buys (SOL) seen before entry. */
  minDevBuy: number;
  /** Real SOL (SOL) a curve must hold before it is a candidate. */
  minRq: number;
  /** Real SOL above which the curve is too far along to chase. */
  maxRq: number;
  /** Price now over the create price, at least. */
  minRunup: number;
  /** Price now over the create price, at most: never chase a coin that already ran. */
  maxRunup: number;
  /** Net buy SOL over the last 10 slots, at least. */
  minNetFlow: number;
  /** SOL to put into one position in total (one buy, no adds). */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys and sells (bps); wide open so a fill is never refused on price. */
  slipBps: number;
  /** Exit when liquidation value reaches cost * (1 + tp). */
  tp: number;
  /** Exit when liquidation value falls to cost * (1 - sl). */
  sl: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit on a fall of this share from the position's best value. */
  trail: number;
  /** Exit after holding this many slots regardless. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitDevSell: boolean;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /**
   * Guardrail pacing: the run must end with at least 20 coins with a >=0.01 SOL round trip.
   * When the bot's own distinct coins lag targetCoins scaled by the share of paceSecs elapsed
   * (block time since the first batch), it opens tiny probe round trips (buy probeSol, sell it
   * all as soon as the buy lands) until it is back on pace.
   */
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 2,
  maxAge: 30,
  minBuyers: 2,
  minDevBuy: 5,
  minRq: 1,
  maxRq: 30,
  minRunup: 1.0,
  maxRunup: 1.5,
  minNetFlow: 0,
  stakeSol: 0.1,
  minBuySol: 0.01,
  slipBps: 10_000,
  tp: 0.25,
  sl: 0.04,
  trailArm: 0.1,
  trail: 0.15,
  maxHold: 25,
  exitDevSell: true,
  cooldown: 300,
  maxEntries: 1,
  targetCoins: 25,
  paceSecs: 21_600,
  probeSol: 0.01,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
/** Curve fees: 95 bps protocol + 30 bps creator. */
const CURVE_FEE_BPS = 125n;
const BPS = 10_000n;

interface Coin {
  create: number;
  creator: string;
  vq0: bigint;
  vt0: bigint;
  devBuy: number;
  devSold: boolean;
  buyers: Set<string>;
  lastTradeSlot: number;
  recent: { slot: number; buy: boolean; sol: number }[];
  entries: number;
  lastExit: number;
  done: boolean;
  complete: boolean;
}

interface Held {
  opened: number;
  peakValue: bigint;
  exiting: boolean;
  filled: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  /** Liquidation value of `tokens` against (vq, vt) after curve fees, minus one tx fee. */
  const sellValue = (tokens: bigint, vq: bigint, vt: bigint, tx: bigint): bigint => {
    if (tokens <= 0n || vt <= 0n) return 0n;
    const q = (tokens * vq) / (vt + tokens);
    const fee = (q * CURVE_FEE_BPS + BPS - 1n) / BPS;
    const v = q - fee - tx;
    return v > 0n ? v : 0n;
  };

  /** Net buy SOL over the last 10 slots of a coin's recent tape. */
  const recentFlow = (c: Coin, now: number): number => {
    let net = 0;
    for (let i = c.recent.length - 1; i >= 0; i--) {
      const t = c.recent[i]!;
      if (t.slot <= now - 10) break;
      net += t.buy ? t.sol : -t.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            create: e.slot,
            creator: e.creator,
            vq0: BigInt(e.virtual_quote_reserves),
            vt0: BigInt(e.virtual_token_reserves),
            devBuy: 0,
            devSold: false,
            buyers: new Set(),
            lastTradeSlot: e.slot,
            recent: [],
            entries: 0,
            lastExit: -1e12,
            done: false,
            complete: false,
          });
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c === undefined) continue;
          const sol = Number(e.sol_amount) / LAMPORTS;
          c.lastTradeSlot = e.slot;
          c.recent.push({ slot: e.slot, buy: e.is_buy, sol });
          if (c.recent.length > 200) c.recent.splice(0, c.recent.length - 200);
          if (e.is_buy) {
            if (e.user === c.creator) c.devBuy += sol;
            else c.buyers.add(e.user);
          } else if (e.user === c.creator) {
            c.devSold = true;
          }
          traded.add(e.mint);
        } else {
          const c = coins.get(e.mint);
          if (c !== undefined) {
            c.complete = true;
            c.done = true;
          }
        }
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const c = coins.get(mint);
            if (c !== undefined) {
              if (h.filled) c.lastExit = now;
              else c.entries--;
            }
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const value = sellValue(pos.token_amount, vq, vt, tx);
        const cost = BigInt(pos.cost_lamports) + tx;
        if (value > h.peakValue) h.peakValue = value;
        let exit = h.exiting;
        if (!exit && value >= (cost * BigInt(Math.round((1 + p.tp) * 10_000))) / BPS) exit = true;
        if (!exit && value <= (cost * BigInt(Math.round((1 - p.sl) * 10_000))) / BPS) exit = true;
        if (!exit && h.peakValue >= (cost * BigInt(Math.round((1 + p.trailArm) * 10_000))) / BPS && value <= (h.peakValue * BigInt(Math.round((1 - p.trail) * 10_000))) / BPS) exit = true;
        if (!exit && now - h.opened >= p.maxHold) exit = true;
        const c = coins.get(mint);
        if (!exit && p.exitDevSell && c !== undefined && c.devSold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.slipBps });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.slipBps });
        if (!selling) probes.set(mint, true);
      }

      // Entries: hot launches only.
      let free = state.freeCashLamports();
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const [mint, c] of coins) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const age = now - c.create;
        if (age < p.minAge || age > p.maxAge) {
          if (age > p.maxAge) c.done = true;
          continue;
        }
        if (c.entries >= p.maxEntries || now - c.lastExit < p.cooldown) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
        if (slotsLeft <= 0) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (c.buyers.size < p.minBuyers) continue;
        if (c.devBuy < p.minDevBuy) continue;
        if (p.exitDevSell && c.devSold) {
          c.done = true;
          continue;
        }
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < p.minRq || rqSol > p.maxRq) continue;
        const runup = (Number(curve.virtual_quote_reserves) * Number(c.vt0)) / (Number(curve.virtual_token_reserves) * Number(c.vq0));
        if (runup < p.minRunup || runup > p.maxRunup) continue;
        if (recentFlow(c, now) < p.minNetFlow) continue;
        const capLamports = (state.maxBuyLamports(mint) * 97n) / 100n;
        const stake = BigInt(Math.floor(p.stakeSol * LAMPORTS));
        let amount = stake < capLamports ? stake : capLamports;
        if (amount > free - tx) amount = free - tx;
        if (amount < BigInt(Math.floor(p.minBuySol * LAMPORTS))) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.slipBps });
        free -= amount + tx;
        held.set(mint, { opened: now, peakValue: 0n, exiting: false, filled: false });
        c.entries++;
        slotsLeft--;
      }

      // Guardrail pacing: open a probe on the most-bought liquid coin when the coin count lags.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        if (myCoins.size < Math.ceil(p.targetCoins * pace)) {
          const minRq = (p.probeSol * Number(BPS)) / state.hello.caps.max_order_bps_of_real_reserve;
          let bestMint: Pubkey | null = null;
          let bestScore = -1;
          for (const mint of traded) {
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            const c = coins.get(mint);
            const buyers = c !== undefined ? c.buyers.size : 0;
            const net = c !== undefined ? recentFlow(c, now) : 0;
            const score = buyers * 1000 + Math.max(0, Math.floor(net * 100));
            if (score > bestScore) {
              bestScore = score;
              bestMint = mint;
            }
          }
          if (bestMint !== null && orders.length < cap && free >= BigInt(Math.floor(p.probeSol * LAMPORTS)) + 2n * tx) {
            orders.push({ side: 'buy', mint: bestMint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.slipBps });
            probes.set(bestMint, false);
            free -= BigInt(Math.floor(p.probeSol * LAMPORTS)) + tx;
          }
        }
      }
      return orders;
    },
  };
}
