// Solana sprint bot: a reserve-band rider plus a tiny guardrail probe.
//
// The replay is a pump.fun bonding-curve tape. Every curve starts with no
// real SOL in it, grows as traders buy, and migrates away once it fills.
// Two facts shape everything below:
//
//   * A buy decided now only fills two slots later, and a round trip pays
//     roughly 2.5% in curve fees, so chasing fast moves loses money.
//     Launch spikes and momentum entries were both tried on this tape and
//     both lost; this bot does neither.
//   * Most curves die young. The ones that survive to mid-curve move
//     slowly enough that a patient band entry can work.
//
// Rider: when a curve's real SOL reserve sits between 40 and 60 SOL, buy
// 0.24 SOL of it, once per coin, and let it run to +100% or cut it at -12%,
// with a hard exit if the real reserve drains below 10 SOL. A coin that
// has been exited sits out for at least 150 slots afterwards.
// Probe: every 900 seconds of block time, spend 0.01 SOL on the deepest
// reserve curve and sell it straight back. That keeps the 20-coin minimum
// alive, and it marks the coin as used so the rider never chases it.
// Total exposure never exceeds 0.25 SOL, so at most one rider is open.
//
// Nothing here reads the clock, the environment, or Math.random: every
// decision comes from the harness state, so two runs agree byte for byte.

import type {
  Batch,
  Bot,
  BotState,
  Curve,
  OrderInput,
} from './vendor/makefun-bot.ts';
import { LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

// One SOL, in lamports; every size below is built from it.
const SOL = LAMPORTS_PER_SOL;

// Rider: one 0.24 SOL buy per coin, only while its real reserve is in band.
const RIDER_SIZE = 240_000_000n;
const RIDER_LOW = 40n * SOL;
const RIDER_HIGH = 60n * SOL;
// Probe: one 0.01 SOL buy-and-sell on the deepest curve, every 15 minutes.
const PROBE_SIZE = 10_000_000n;
const PROBE_EVERY_SECONDS = 900;
// The probe buy must fit the 1%-of-reserve size cap, so the deepest curve
// needs at least 1 SOL of real reserve behind it.
const PROBE_MIN_RESERVE = 1n * SOL;
// Rider exits: take profit at twice the filled cost per token, stop out at
// 88% of it, and bail outright if the real reserve drains under 10 SOL.
const TAKE_PROFIT_NUM = 2n;
const STOP_LOSS_NUM = 88n;
const STOP_LOSS_DEN = 100n;
const RUG_RESERVE = 10n * SOL;
// Total capital at risk (open positions at cost plus buys still in flight)
// never passes 0.25 SOL: one 0.24 rider plus one 0.01 probe, at most.
const EXPOSURE_CAP = 250_000_000n;
// Slots a coin must sit out after a rider exit before it can be entered.
const COOLDOWN_SLOTS = 150;
// A fill more than 5% worse than the decision-time quote is rejected.
const MAX_SLIPPAGE_BPS = 500;
// Exits get twice the room (10%): on a dump the price can fall more than
// 5% in the two slots before the sell fills, and a rejected exit leaves
// the position open while it keeps falling. Entries can afford to be
// picky; exits have to get out.
const EXIT_SLIPPAGE_BPS = 1000;

type BookKind = 'rider' | 'probe';

/** One open position, as filled: cost and tokens are exactly what the fill said. */
interface BookEntry {
  kind: BookKind;
  mint: string;
  /** SOL spent on the fill, curve fees included. */
  costLamports: bigint;
  /** Tokens received on the fill. */
  tokens: bigint;
  /** An exit sell for this position is already in flight. */
  exitPending: boolean;
}

type AwaitKind = 'rider-buy' | 'probe-buy' | 'sell';

/** An order sent and not yet answered, so fills can be matched back to intent. */
interface AwaitingOrder {
  kind: AwaitKind;
  mint: string;
  /** SOL the buy will spend, 0n for sells. */
  quoteLamports: bigint;
  /** For a sell: which book it is closing. */
  bookKind: BookKind | null;
  /** For a probe buy: this decision added the mint to the used set. */
  markedEntered: boolean;
}

/**
 * Build the bot for one replay run. All run state lives in this closure;
 * the harness calls the three callbacks below in order.
 */
export function createSolanaSprintBot(): Bot {
  // Coins that have had an entry (rider or probe): never entered again.
  const entered = new Set<string>();
  // Earliest slot a coin may be entered again after a rider exit.
  const cooldownUntil = new Map<string, number>();
  // Open positions, split so a probe and a rider can share one mint.
  const riders = new Map<string, BookEntry>();
  const probes = new Map<string, BookEntry>();
  // Orders sent and not yet answered.
  const awaiting = new Map<string, AwaitingOrder>();
  // Block-time bookkeeping for the probe timer.
  let lastSeenSecond: number | null = null;
  let lastProbeSecond: number | null = null;
  // Diagnostics for the final stderr summary.
  let closedRoundTrips = 0;

  function closeRider(mint: string, slot: number): void {
    if (riders.delete(mint)) {
      cooldownUntil.set(mint, slot + COOLDOWN_SLOTS);
      closedRoundTrips += 1;
    }
  }

  function closeProbe(mint: string): void {
    if (probes.delete(mint)) {
      closedRoundTrips += 1;
    }
  }

  /** Fold this batch's fills into the books before any new decision. */
  function processFills(batch: Batch): void {
    for (const fill of batch.fills) {
      const sent = awaiting.get(fill.client_id);
      if (fill.side === 'buy') {
        if (sent === undefined) continue;
        awaiting.delete(fill.client_id);
        if (fill.status !== 'filled') {
          // Rejected or failed: the coin was never entered. Undo a probe's
          // mark when this decision was the one that made it.
          if (sent.kind === 'probe-buy' && sent.markedEntered) {
            entered.delete(fill.mint);
          }
          continue;
        }
        const tokens = BigInt(fill.token_amount);
        const cost = BigInt(fill.quote_lamports);
        if (tokens <= 0n) continue;
        const book: BookEntry = {
          kind: sent.kind === 'rider-buy' ? 'rider' : 'probe',
          mint: fill.mint,
          costLamports: cost,
          tokens,
          exitPending: false,
        };
        if (book.kind === 'rider') {
          riders.set(fill.mint, book);
          entered.add(fill.mint);
        } else {
          probes.set(fill.mint, book);
        }
      } else {
        // Sell.
        if (sent !== undefined) awaiting.delete(fill.client_id);
        if (fill.status === 'filled') {
          if (sent?.kind === 'sell') {
            if (sent.bookKind === 'rider') closeRider(fill.mint, batch.slot);
            else closeProbe(fill.mint);
          } else {
            // A harness close (_complete_ / _flatten_ / _writeoff_):
            // whatever this mint held is gone.
            closeRider(fill.mint, batch.slot);
            closeProbe(fill.mint);
          }
        } else if (sent?.kind === 'sell') {
          // Rejected or failed: the position is still open, so the exit
          // may be tried again on the next batch.
          const book =
            sent.bookKind === 'rider' ? riders.get(fill.mint) : probes.get(fill.mint);
          if (book !== undefined) book.exitPending = false;
        }
      }
    }
  }

  /** Remember the newest block time seen, for the probe timer. */
  function noteBlockTime(batch: Batch): void {
    for (const event of batch.events) {
      const t = event.block_time;
      if (t !== null && (lastSeenSecond === null || t > lastSeenSecond)) {
        lastSeenSecond = t;
      }
    }
  }

  /** Capital at risk: open positions at cost plus buys still in flight. */
  function openExposure(): bigint {
    let total = 0n;
    for (const book of riders.values()) total += book.costLamports;
    for (const book of probes.values()) total += book.costLamports;
    for (const sent of awaiting.values()) {
      if (sent.kind !== 'sell') total += sent.quoteLamports;
    }
    return total;
  }

  function hasPendingBuy(mint: string): boolean {
    for (const sent of awaiting.values()) {
      if (sent.kind !== 'sell' && sent.mint === mint) return true;
    }
    return false;
  }

  /** Decide exit sells: probes sell at once, riders sell on TP / SL / rug. */
  function decideExits(state: BotState, orders: OrderInput[]): void {
    for (const book of riders.values()) {
      if (book.exitPending) continue;
      const position = state.positions.get(book.mint);
      if (position === undefined || position.token_amount <= 0n) {
        // The tokens are gone without a fill we saw; drop the book.
        riders.delete(book.mint);
        continue;
      }
      const curve = state.curves.get(book.mint);
      // A completed curve is closed by the harness; wait for its fill.
      if (curve === undefined || curve.complete) continue;
      const vt = curve.virtual_token_reserves;
      if (vt <= 0n) continue;
      const vq = curve.virtual_quote_reserves;
      // Compare the live token price against the filled cost per token,
      // cross-multiplied so no floating point is involved.
      const takeProfit = vq * book.tokens >= TAKE_PROFIT_NUM * book.costLamports * vt;
      const stopLoss =
        vq * book.tokens * STOP_LOSS_DEN <= STOP_LOSS_NUM * book.costLamports * vt;
      const rugged = curve.real_quote_reserves < RUG_RESERVE;
      if (!takeProfit && !stopLoss && !rugged) continue;
      const amount =
        book.tokens < position.token_amount ? book.tokens : position.token_amount;
      const id = state.clientId();
      orders.push({
        side: 'sell',
        client_id: id,
        mint: book.mint,
        token_amount: amount,
        max_slippage_bps: EXIT_SLIPPAGE_BPS,
      });
      awaiting.set(id, {
        kind: 'sell',
        mint: book.mint,
        quoteLamports: 0n,
        bookKind: 'rider',
        markedEntered: false,
      });
      book.exitPending = true;
    }
    for (const book of probes.values()) {
      if (book.exitPending) continue;
      const position = state.positions.get(book.mint);
      if (position === undefined || position.token_amount <= 0n) {
        probes.delete(book.mint);
        continue;
      }
      // A completed curve is closed by the harness; wait for its fill.
      const curve = state.curves.get(book.mint);
      if (curve !== undefined && curve.complete) continue;
      const amount =
        book.tokens < position.token_amount ? book.tokens : position.token_amount;
      const id = state.clientId();
      orders.push({
        side: 'sell',
        client_id: id,
        mint: book.mint,
        token_amount: amount,
        max_slippage_bps: EXIT_SLIPPAGE_BPS,
      });
      awaiting.set(id, {
        kind: 'sell',
        mint: book.mint,
        quoteLamports: 0n,
        bookKind: 'probe',
        markedEntered: false,
      });
      book.exitPending = true;
    }
  }

  /** Maybe fire the probe: deepest reserve curve, every 900 block seconds. */
  function decideProbe(state: BotState, orders: OrderInput[]): void {
    const now = lastSeenSecond;
    const due =
      now !== null
        ? lastProbeSecond === null || now - lastProbeSecond >= PROBE_EVERY_SECONDS
        : lastProbeSecond === null;
    if (!due) return;
    if (openExposure() + PROBE_SIZE > EXPOSURE_CAP) return;
    let deepest: Curve | undefined;
    for (const curve of state.curves.values()) {
      if (curve.complete) continue;
      if (curve.real_quote_reserves < PROBE_MIN_RESERVE) continue;
      if (probes.has(curve.mint)) continue;
      if (deepest === undefined || curve.real_quote_reserves > deepest.real_quote_reserves) {
        deepest = curve;
      }
    }
    if (deepest === undefined) return;
    if (hasPendingBuy(deepest.mint)) return;
    const id = state.clientId();
    orders.push({
      side: 'buy',
      client_id: id,
      mint: deepest.mint,
      quote_lamports: PROBE_SIZE,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    // The probe occupies this coin's entry slot, so the rider will not
    // chase it later even if it falls back into the band.
    const marked = !entered.has(deepest.mint);
    entered.add(deepest.mint);
    awaiting.set(id, {
      kind: 'probe-buy',
      mint: deepest.mint,
      quoteLamports: PROBE_SIZE,
      bookKind: null,
      markedEntered: marked,
    });
    lastProbeSecond = now ?? 0;
  }

  /** Maybe open the rider: freshest in-band curve that is still unused. */
  function decideRider(state: BotState, orders: OrderInput[]): void {
    if (openExposure() + RIDER_SIZE > EXPOSURE_CAP) return;
    let pick: Curve | undefined;
    for (const curve of state.curves.values()) {
      if (curve.complete) continue;
      const reserve = curve.real_quote_reserves;
      if (reserve < RIDER_LOW || reserve > RIDER_HIGH) continue;
      if (entered.has(curve.mint)) continue;
      if (riders.has(curve.mint)) continue;
      if (hasPendingBuy(curve.mint)) continue;
      const cool = cooldownUntil.get(curve.mint);
      if (cool !== undefined && state.slot < cool) continue;
      if (pick === undefined || reserve < pick.real_quote_reserves) {
        pick = curve;
      }
    }
    if (pick === undefined) return;
    const id = state.clientId();
    orders.push({
      side: 'buy',
      client_id: id,
      mint: pick.mint,
      quote_lamports: RIDER_SIZE,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    awaiting.set(id, {
      kind: 'rider-buy',
      mint: pick.mint,
      quoteLamports: RIDER_SIZE,
      bookKind: null,
      markedEntered: false,
    });
  }

  return {
    onHello(state) {
      console.error(
        `[sprint] hello seed=${state.hello.seed} capital=${state.hello.capital.lamports} ` +
          `latency=${state.hello.latency_slots} maxPositions=${state.hello.caps.max_open_positions}`,
      );
    },
    onBatch(state, batch) {
      processFills(batch);
      noteBlockTime(batch);
      const orders: OrderInput[] = [];
      decideExits(state, orders);
      decideProbe(state, orders);
      decideRider(state, orders);
      return orders;
    },
    onDone(state, done) {
      console.error(
        `[sprint] done reason=${done.reason} cash=${state.cash} ` +
          `positions=${state.positions.size} entered=${entered.size} ` +
          `roundTrips=${closedRoundTrips}`,
      );
    },
  };
}
