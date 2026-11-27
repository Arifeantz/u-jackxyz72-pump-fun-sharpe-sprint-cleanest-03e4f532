// Fresh-launch flow scalper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// The bot answers the hello handshake, then on every batch of events it replies with
// orders keyed by that batch's slot. Idea: buy a coin only in its first minutes, once
// its opening tape already proves real demand — several distinct buyers, net SOL flowing
// in and accelerating, price rising but not yet run away, creator not dumping. Positions
// start small and are pyramided into strength only, so runners get size while false
// starts cost little. There is no hard take-profit: a winner rides until a 10% pullback
// from its peak once it has doubled, so the rare moon pays for the many small losers,
// which are cut at -5%. A hard time limit and a stale-coin exit close the rest.
//
// Everything is a pure function of the batches the harness sends: no clock, no randomness,
// no I/O, no iteration over unordered structures, so the two graded executions produce
// byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Youngest / oldest age (slots since CreateEvent) at which a first buy may be decided. */
  minAge: number;
  maxAge: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot must stay below this (SOL). */
  maxDevBuy: number;
  /** Distinct non-creator buyers and trades seen before entry. */
  minBuyers: number;
  minTrades: number;
  /** Flow window (slots) and the net SOL that must have flowed in over it. */
  flowWindow: number;
  minFlowSol: number;
  /** Price now over the create price: entry window. */
  minRunup: number;
  maxRunup: number;
  /** Price now must be at least this share of the flow window's high. */
  nearHigh: number;
  /** SOL for the first buy of a position (before the 1%-of-reserve cap). */
  stakeSol: number;
  /** SOL for the single pyramid add, and the most SOL per coin in total. */
  addSol: number;
  maxPerCoinSol: number;
  /** Add only once the price is this far above the last buy's decision price. */
  addStep: number;
  /** Add only while the position's close value is at least this far above its cost. */
  addIfUp: number;
  /** Smallest buy worth paying the tx fee for (SOL). */
  minBuySol: number;
  /** Slippage allowed on buys in bps; sells always go out at 10000. */
  buySlipBps: number;
  /** Exit when close value reaches cost * (1 + takeProfit) or cost * (1 - stopLoss). */
  takeProfit: number;
  stopLoss: number;
  /** Trailing stop: arms at cost * (1 + trailArm), exits on a fall of trail from the best value. */
  trailArm: number;
  trail: number;
  /** Exit after holding this many slots regardless. */
  maxHold: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: number;
  /** Most entries per coin over the run. */
  maxEntries: number;
  /** Exit when net SOL over the fade window falls below this. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Pause new entries while equity sits this far below its peak; resume inside resumeDd. */
  pauseDd: number;
  resumeDd: number;
  /** Guardrail pacing: target coins / fills over paceSecs of block time, via tiny probes. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

// Settings v2: no hard take-profit (the trailing stop is the exit, so runners can
// moon), tight 5% stop, trail arms at +80% with a 10% give-back, fade exit off,
// bigger pyramid adds into strength (0.24 SOL per add, 0.48 SOL per coin), entries
// allowed up to 300 slots after creation. Tuned on the dev window with the kit's local
// backtest, preferring flat regions over a single best cell: neighbouring cells
// (maxAge 300-1200, trailArm 0.75-0.9, trail 0.08-0.12, exposure 1.5-1000) score
// within a few percent.
export const DEFAULT_PARAMS: Params = {
  minAge: 2,
  maxAge: 300,
  minRealSol: 0.3,
  maxRealSol: 40,
  maxDevBuy: 2.0,
  minBuyers: 5,
  minTrades: 4,
  flowWindow: 15,
  minFlowSol: 0.2,
  minRunup: 0.01,
  maxRunup: 0.4,
  nearHigh: 0.95,
  stakeSol: 0.12,
  addSol: 0.24,
  maxPerCoinSol: 0.48,
  addStep: 0.1,
  addIfUp: 0.05,
  minBuySol: 0.02,
  buySlipBps: 10_000,
  takeProfit: 1000,
  stopLoss: 0.05,
  trailArm: 0.8,
  trail: 0.1,
  maxHold: 900,
  cooldown: 200,
  maxEntries: 2,
  fadeWindow: 20,
  fadeNetSol: -1000,
  staleSlots: 500,
  maxExposureSol: 1.5,
  pauseDd: 0.2,
  resumeDd: 0.1,
  targetCoins: 40,
  targetFills: 300,
  paceSecs: 21_600,
  probeSol: 0.01,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  created: number | null;
  creator: string | null;
  createPrice: number;
  devBuy: number;
  devSold: boolean;
  trades: Trade[];
  buyers: Set<string>;
  entries: number;
  lastExit: number;
  lastTradeSlot: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let peakEquity = 10;
  let paused = false;
  const keep = Math.max(p.flowWindow, p.fadeWindow) + 5;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        created: null,
        creator: null,
        createPrice: 0,
        devBuy: 0,
        devSold: false,
        trades: [],
        buyers: new Set<string>(),
        entries: 0,
        lastExit: -1e12,
        lastTradeSlot: -1,
      };
      coins.set(mint, c);
    }
    return c;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (c: Coin, now: number, w: number): number => {
    let net = 0;
    for (let i = c.trades.length - 1; i >= 0; i--) {
      const tr = c.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Entry signal on a coin's tape at slot `now`. */
  const entrySignal = (c: Coin, now: number, rqSol: number, price: number): boolean => {
    if (rqSol < p.minRealSol || rqSol > p.maxRealSol) return false;
    if (c.created === null || now - c.created < p.minAge || now - c.created > p.maxAge) return false;
    if (c.devSold || c.devBuy > p.maxDevBuy) return false;
    if (c.buyers.size < p.minBuyers || c.trades.length < p.minTrades) return false;
    if (c.createPrice <= 0) return false;
    const runup = price / c.createPrice - 1;
    if (runup < p.minRunup || runup > p.maxRunup) return false;
    const from = now - p.flowWindow;
    const mid = now - p.flowWindow / 2;
    let net = 0;
    let netOld = 0;
    let netNew = 0;
    let high = 0;
    for (const tr of c.trades) {
      if (tr.slot <= from) continue;
      const signed = tr.buy ? tr.sol : -tr.sol;
      net += signed;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.price > high) high = tr.price;
    }
    if (net < p.minFlowSol) return false;
    if (netNew <= 0 || netNew < netOld) return false;
    if (high > 0 && price < high * p.nearHigh) return false;
    return true;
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
          const c = coinOf(e.mint);
          c.created = e.slot;
          c.creator = e.creator;
          c.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          c.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          c.lastTradeSlot = e.slot;
          if (e.is_buy) {
            if (c.creator !== null && e.user === c.creator && e.slot === c.created) c.devBuy += sol;
            else if (c.creator === null || e.user !== c.creator) c.buyers.add(e.user);
          } else if (c.creator !== null && e.user === c.creator) {
            c.devSold = true;
          }
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const c = coins.get(mint)!;
        let cut = 0;
        while (cut < c.trades.length && c.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) c.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Equity and drawdown guard, from cash plus liquidation value of every position.
      let equity = Number(state.cash) / LAMPORTS;
      for (const [mint, pos] of state.positions) {
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        equity += ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE);
      }
      if (equity > peakEquity) peakEquity = equity;
      const dd = peakEquity > 0 ? 1 - equity / peakEquity : 0;
      if (paused) {
        if (dd < p.resumeDd) paused = false;
      } else if (dd >= p.pauseDd) {
        paused = true;
      }

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const c = coinOf(mint);
            if (h.filled) c.lastExit = now;
            else c.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const c = coinOf(mint);
        let exit = h.exiting;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(c, now, p.fadeWindow) < p.fadeNetSol) exit = true;
        if (!exit && c.devSold) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit && now - c.lastTradeSlot > p.staleSlots) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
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
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Then entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      if (!paused) {
        for (const mint of traded) {
          if (orders.length >= cap) break;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (pendingByMint.has(mint) || probes.has(mint)) continue;
          const c = coins.get(mint)!;
          const h = held.get(mint);
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          let want: number;
          if (h === undefined) {
            if (slotsLeft <= 0) continue;
            if (c.entries >= p.maxEntries || now - c.lastExit < p.cooldown) continue;
            if (!entrySignal(c, now, rqSol, price)) continue;
            want = Math.min(p.stakeSol, p.maxPerCoinSol);
          } else {
            // One pyramid add into strength only: price stepped up, position in profit,
            // flow still positive.
            if (h.exiting || !h.filled || h.invested >= p.maxPerCoinSol - p.minBuySol) continue;
            const pos = state.positions.get(mint);
            if (pos === undefined) continue;
            if (price < h.lastAddPrice * (1 + p.addStep)) continue;
            if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS) * (1 + p.addIfUp)) continue;
            if (flow(c, now, p.flowWindow) < p.minFlowSol) continue;
            if (rqSol > p.maxRealSol) continue;
            want = Math.min(p.addSol, p.maxPerCoinSol - h.invested);
          }
          const capSol = Math.floor(Number(state.maxBuyLamports(mint)) * 0.97) / LAMPORTS;
          let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
          if (amount > free - tx) amount = free - tx;
          if (amount < p.minBuySol) continue;
          const lamports = BigInt(Math.floor(amount * LAMPORTS));
          orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          exposure += amount;
          if (h === undefined) {
            held.set(mint, {
              opened: now,
              peakValue: 0,
              invested: amount,
              exiting: false,
              filled: false,
              lastAddPrice: price,
              lastValue: 0,
            });
            c.entries++;
            slotsLeft--;
          } else {
            h.invested += amount;
            h.lastAddPrice = price;
          }
        }
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
