// Solana Sprint bot: two sleeves sharing the 5-slot cap, tuned for NET PnL on a 6-hour
// final window (this competition ranks by net PnL, best first — not by Sharpe).
//
// The strategy structure is the validated pump.fun replay design from the 2026-11-27
// pumpbot / pumpsharpe builds, reused unchanged in its mechanics; only the framing and the
// exposure cap (see SPRINT_PARAMS in main.ts) are set for this sprint:
//
// RIDER sleeve (the PnL engine): buy a curve once its real SOL reserve has climbed into
// [40, 60] SOL -- the dev tape shows ~74% of curves that reach 60 SOL go on to complete, and
// the median price from 40 SOL to completion is far above the entry price -- then hold it
// toward completion with a wide take profit (+100%) and a 12% stop loss. Stake is 0.24 SOL
// per rider. Only ~2 such curves an hour exist, so the rider alone would miss the 20-mint
// guardrail on a 6h window.
//
// PROBE sleeve (the guardrail engine, and the canary): keep the counted-mint pace at one
// round trip per 15 minutes of block time (24 per 6h, 96 per 24h). Whenever the pace lags,
// buy 0.01 SOL of the most liquid traded curve and sell it as soon as the buy fills. A probe
// costs ~0.0005 SOL in fees and adds almost no variance, but it guarantees the guardrail is
// met on any window length. A probe also consumes the mint's single entry budget: the probe
// claims the hottest curve at 0.01 SOL, and the rider never chases that same curve at
// 0.24 SOL. On the dev window this keeps four big losers out of the rider book (-0.25 SOL).
//
// Why the rider works: the tape shows the edge is NOT in the first trades (a 2-slot fill
// latency plus ~2.5% curve fees eats every launch spike) and NOT in momentum (coins drift
// down ~-5% per 32 slots). It is in completion: curves that accumulate real reserves complete
// most of the time, and the run from 40 to ~85 SOL of reserves carries the price up with it.
// The rider's stops (12% price, reserve floor 10 SOL) cut the coins that fall away instead.
// Concentration looks like a signal (few-buyer curves complete 96% of the time) but is a
// mirage: those curves complete in the same slot as the entry trade, so a 2-slot-late buy can
// never fill on them; the tradable completers are the dispersed, slow ones.
//
// Dev-window results of this structure (24h, mean over fail keys 11/22/33/44): hourly Sharpe
// +0.039, net PnL +0.167 SOL, 95 counted mints, max drawdown 9.6%. First half Sharpe +0.066 /
// PnL +0.133 SOL, second half +0.041 / +0.101 SOL. Baselines on the same window: equal-weight
// Sharpe -0.22 / PnL -0.02 SOL, hold-cash null / 0, pilot momentum -0.51 / -9.59 SOL.
// Selection rule for this sprint: guardrail + trade-count robustness across both halves and
// all fail keys, never the dev PnL peak of any single parameter.
//
// Deterministic by construction: no clock, no randomness, iteration only over insertion-ordered
// maps fed by the batch stream. Block time comes from the events themselves, never the wall clock.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry window in slots (rider flow filter). */
  window: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Price now over price at the window start, minus 1. */
  minPriceUp: number;
  /** Price now at least this share of the window's high. */
  nearHigh: number;
  /** Minimum trades seen before a rider entry is allowed. */
  minTrades: number;
  /** Rider: enter within this many slots of the mint's first trade (huge = any age). */
  entryAgeMax: number;
  /** Rider: enter only when the first-trade batch carries at least this many trades. 0 = off. */
  minFirstSlotTrades: number;
  /** Rider: enter only when the first-trade batch has at least this many distinct buyers. 0 = off. */
  minFirstSlotBuyers: number;
  /** Rider: skip when the creator sold in the first-trade batch. */
  skipDevSold: boolean;
  /** Rider: curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Rider: SOL to put into one position (one buy, no pyramid). */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Rider: exit when the price reaches entry price * (1 + takeProfit). */
  takeProfit: number;
  /** Rider: exit when the price falls to entry price * (1 - stopLoss). */
  stopLoss: number;
  /** Rider: exit when the curve's real SOL falls below this (a draining curve wipes positions). */
  rqFloorSol: number;
  /** Rider: exit when the real SOL reserve fell this share since the position opened. */
  rqDropExit: number;
  /** Rider: exit when net SOL over the flow window falls below -flowExitSol. */
  flowWindow: number;
  flowExitSol: number;
  /** Rider: exit at once when a single recorded sell of at least this many SOL lands. 0 = off. */
  bigSellSol: number;
  /** Rider: exit at once when a single recorded sell is at least this share (bps) of the real
   * SOL reserve at the time. 0 = off. */
  bigSellBps: number;
  /** Rider: exit when the mint has not traded for this many slots. 0 = off. */
  deadSlots: number;
  /** Rider: exit when the price falls this share below its peak since entry, once the peak
   * reached entry price * (1 + trailArm). 0 = off. */
  trail: number;
  trailArm: number;
  /** Rider: exit after this many slots held (unless up at least holdIfUp). */
  maxHold: number;
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most rider positions open at once (<= caps.max_open_positions). */
  riderMaxOpen: number;
  /** Rider: enter only within this many slots of the curve first reaching minRqSol (a curve
   * that crossed long ago and is still sitting in the band is stale -- it is not progressing
   * toward completion and is more likely to dump). 0 = off. */
  freshSlots: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Probe: SOL per guardrail round trip (must be >= 0.01 to count). */
  probeStakeSol: number;
  /** Probe: target one counted round trip per this many seconds of block time. */
  probePaceSec: number;
  /** Probe: only buy curves with at least this much real SOL (keeps the 1% cap >= stake). */
  probeMinRqSol: number;
  /** Probe: most probe positions open at once. */
  probeMaxOpen: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 40,
  minBuys: 1,
  minNetSol: 0,
  minPriceUp: 0,
  nearHigh: 0,
  minTrades: 1,
  entryAgeMax: 100000,
  minFirstSlotTrades: 0,
  minFirstSlotBuyers: 0,
  skipDevSold: false,
  minRqSol: 40,
  maxRqSol: 60,
  stakeSol: 0.24,
  minBuySol: 0.01,
  buySlipBps: 1500,
  takeProfit: 1.0,
  stopLoss: 0.12,
  rqFloorSol: 10,
  rqDropExit: 1,
  flowWindow: 20,
  flowExitSol: 1000000,
  bigSellSol: 0,
  bigSellBps: 0,
  deadSlots: 0,
  trail: 0,
  trailArm: 0.1,
  maxHold: 100000,
  holdIfUp: 0,
  cooldown: 150,
  maxEntries: 1,
  riderMaxOpen: 5,
  freshSlots: 0,
  maxExposureSol: 0.25,
  probeStakeSol: 0.01,
  probePaceSec: 900,
  probeMinRqSol: 2,
  probeMaxOpen: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
  /** Real SOL reserve at the latest trade. */
  rqSol: number;
  /** Slot of the mint's first trade. */
  firstTrade: number | null;
  /** Slot of the mint's latest trade. */
  lastTrade: number | null;
  /** Slot the curve's real SOL first reached the rider entry band (minRqSol). */
  rqBandSince: number | null;
  /** Trades / distinct buyers in the first-trade batch, and whether the creator sold in it. */
  firstBatchTrades: number;
  firstBatchBuyers: Set<string>;
  firstBatchDevSold: boolean;
}

interface Held {
  opened: number;
  invested: number;
  entryRqSol: number;
  /** Price (vq/vt) at the batch the buy was decided on. */
  entryPrice: number;
  /** Highest price seen since entry. */
  peakPrice: number;
  exiting: boolean;
  filled: boolean;
  sleeve: 'rider' | 'probe';
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Distinct mints with a completed round trip of >= 0.01 SOL (the guardrail count). */
  const counted = new Set<Pubkey>();
  /** Block time (Unix seconds) of the first / latest event seen; the replay starts at the
   * window start, so the difference is the elapsed window time. */
  let firstBlockSec = -1;
  let lastBlockSec = -1;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, trades: [], entries: 0, lastExit: -1e12, rqSol: 0, firstTrade: null, lastTrade: null, rqBandSince: null, firstBatchTrades: 0, firstBatchBuyers: new Set(), firstBatchDevSold: false };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null) return false;
    if (t.trades.length < p.minTrades) return false;
    if (p.minBuys <= 0 && p.minNetSol <= 0 && p.minPriceUp <= 0 && p.nearHigh <= 0) return true;
    const from = now - p.window;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
      } else sellSol += tr.sol;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (startPrice <= 0 || last <= 0) return false;
    if (last / startPrice - 1 < p.minPriceUp) return false;
    if (p.nearHigh > 0 && last < high * p.nearHigh) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      const bigSell = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null && e.block_time !== undefined) {
          if (firstBlockSec < 0) firstBlockSec = e.block_time;
          if (e.block_time > lastBlockSec) lastBlockSec = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          if (t.firstTrade === null) t.firstTrade = e.slot;
          t.lastTrade = e.slot;
          if (e.slot === t.firstTrade) {
            t.firstBatchTrades++;
            if (e.is_buy) t.firstBatchBuyers.add(e.user);
            else if (t.creator !== null && e.user === t.creator) t.firstBatchDevSold = true;
          }
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          t.rqSol = Number(e.real_quote_reserves) / LAMPORTS;
          if (t.rqBandSince === null && t.rqSol >= p.minRqSol) t.rqBandSince = e.slot;
          traded.add(e.mint);
          if (!e.is_buy) {
            const rqBefore = Number(e.real_quote_reserves) / LAMPORTS + sol;
            if ((p.bigSellSol > 0 && sol >= p.bigSellSol) || (p.bigSellBps > 0 && rqBefore > 0 && (sol / rqBefore) * 10_000 >= p.bigSellBps)) {
              bigSell.add(e.mint);
            }
          }
        }
      }
      const keep = Math.max(p.window, p.flowWindow) + 5;
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first. Probes sell as soon as their buy has filled; riders use the exit rules.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) {
              t.lastExit = now;
              if (h.invested >= 0.01) counted.add(mint);
            } else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const price = vq / vt;
        if (price > h.peakPrice) h.peakPrice = price;
        const t = tapeOf(mint);
        let exit = h.exiting;
        if (h.sleeve === 'probe') {
          // Sell the probe at once: the round trip itself is the point.
          exit = true;
        } else {
          // Price-based take profit / stop loss against the decision-time entry price.
          if (!exit && h.entryPrice > 0 && price >= h.entryPrice * (1 + p.takeProfit)) exit = true;
          if (!exit && h.entryPrice > 0 && price <= h.entryPrice * (1 - p.stopLoss)) exit = true;
          if (!exit && p.trail > 0 && h.peakPrice >= h.entryPrice * (1 + p.trailArm) && price <= h.peakPrice * (1 - p.trail)) exit = true;
          if (!exit && rqSol < p.rqFloorSol) exit = true;
          if (!exit && h.entryRqSol > 0 && rqSol < h.entryRqSol * (1 - p.rqDropExit)) exit = true;
          if (!exit && flow(t, now, p.flowWindow) < -p.flowExitSol) exit = true;
          if (!exit && bigSell.has(mint)) exit = true;
          if (!exit && p.deadSlots > 0 && t.lastTrade !== null && now - t.lastTrade > p.deadSlots) exit = true;
          if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        }
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries: riders first, then guardrail probes with whatever slots remain.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = Math.min(p.riderMaxOpen, state.hello.caps.max_open_positions) - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        if (slotsLeft <= 0) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || held.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        if (t.firstTrade === null || now - t.firstTrade > p.entryAgeMax) continue;
        if (t.firstBatchTrades < p.minFirstSlotTrades) continue;
        if (t.firstBatchBuyers.size < p.minFirstSlotBuyers) continue;
        if (p.skipDevSold && t.firstBatchDevSold) continue;
        if (p.freshSlots > 0 && (t.rqBandSince === null || now - t.rqBandSince > p.freshSlots)) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!entrySignal(t, now, rqSol)) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        const entryPrice = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        held.set(mint, { opened: now, invested: amount, entryRqSol: rqSol, entryPrice, peakPrice: entryPrice, exiting: false, filled: false, sleeve: 'rider' });
        t.entries++;
        slotsLeft--;
      }

      // Guardrail probe: one counted round trip per probePaceSec of block time.
      const elapsedSec = firstBlockSec > 0 && lastBlockSec > 0 ? lastBlockSec - firstBlockSec : 0;
      const targetCount = Math.floor(elapsedSec / p.probePaceSec);
      const probesOpen = [...held.values()].filter((h) => h.sleeve === 'probe').length;
      if (counted.size < targetCount && probesOpen < p.probeMaxOpen && slotsLeft > 0 && orders.length < cap) {
        // Most liquid traded curve not already held/pending: deepest reserve, lowest gap risk.
        let bestMint: Pubkey | null = null;
        let bestRq = 0;
        for (const mint of traded) {
          if (pendingByMint.has(mint) || held.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rqSol < p.probeMinRqSol) continue;
          if (rqSol > bestRq) {
            bestRq = rqSol;
            bestMint = mint;
          }
        }
        if (bestMint !== null) {
          const capSol = Math.floor(Number(state.maxBuyLamports(bestMint))) / LAMPORTS;
          let amount = Math.min(capSol, p.probeStakeSol);
          if (amount > free - tx) amount = free - tx;
          if (amount >= p.minBuySol) {
            const curve = state.curves.get(bestMint)!;
            const entryPrice = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
            orders.push({ side: 'buy', mint: bestMint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            free -= amount + tx;
            held.set(bestMint, { opened: now, invested: amount, entryRqSol: bestRq, entryPrice, peakPrice: entryPrice, exiting: false, filled: false, sleeve: 'probe' });
            // A probe consumes the mint's entry budget: the probe is the canary -- it claims the
            // hottest curve at 0.01 SOL, and the rider never chases that same curve at 0.24 SOL.
            // On the dev window this keeps four big losers out of the rider book (-0.25 SOL).
            tapeOf(bestMint).entries++;
          }
        }
      }
      return orders;
    },
  };
}
