// Curve-progress breakout with volume confirmation and staged exits.
//
// Idea: pump.fun coins are born on a bonding curve whose real SOL reserve grows
// from 0 toward completion (about 85 SOL of real reserves). The cheapest, most
// explosive stretch of a coin's life is early, while the curve is still young
// and real buyers are piling in. This strategy watches each mint's curve
// progress from its reserves, and enters only when three things line up on the
// same mint in the same batch: the curve is still early, the recent buy-volume
// share is high and rising, and the price has already lifted off its own early
// baseline. Positions are small (about 0.2 SOL) so the 10 SOL of paper capital
// rotates across many coins, and every exit is staged: half off at +25%, the
// rest at +60%, a hard stop at -15%, and a time exit when a coin goes quiet.
//
// Everything here is deterministic: decisions come only from the slot numbers
// and reserves the harness delivers in each batch, never from the clock, the
// environment, or Math.random.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000n;

// Real SOL reserves at which a pump.fun curve completes and migrates.
const COMPLETION_REAL_SOL = 85_000_000_000n;
// How much SOL one position spends when the caps allow it.
const TARGET_BUY_LAMPORTS = 200_000_000n;
// Smaller ticket once cash runs thin, so rotation never stalls.
const SMALL_BUY_LAMPORTS = 150_000_000n;
// A round trip must be at least 0.01 SOL; never open below twice that.
const MIN_BUY_LAMPORTS = 20_000_000n;
// Trade history kept per mint, in slots (about 0.4 s per slot).
const RECENT_WINDOW_SLOTS = 120;
const HISTORY_WINDOW_SLOTS = 400;
const EARLIER_WINDOW_START = 120;
const EARLIER_WINDOW_END = 400;
// Entry gates, strict tier first, relaxed tier once the run is well under way.
const STRICT_PROGRESS_MAX = 0.35;
const RELAXED_PROGRESS_MAX = 0.5;
const STRICT_BUY_SHARE = 0.6;
const RELAXED_BUY_SHARE = 0.52;
const STRICT_PRICE_LIFT = 1.04;
const RELAXED_PRICE_LIFT = 1.02;
const MIN_TRADES_IN_WINDOW = 6;
// After this many slots the relaxed tier takes over, so the bot keeps finding
// fresh coins late in the 6h window instead of going quiet.
const RELAX_AFTER_SLOTS = 20_000;
// Exits.
const TAKE_PROFIT_1 = 1.25;
const TAKE_PROFIT_2 = 1.6;
const STOP_LOSS = 0.85;
const MAX_HOLD_SLOTS = 1800;
const REENTRY_COOLDOWN_SLOTS = 300;
// Keep a little cash back so a sell never strands the bot with zero room.
const CASH_RESERVE_LAMPORTS = 500_000_000n;
const SLIPPAGE_BPS = 500;

interface MintTrade {
  slot: number;
  buy: boolean;
  sol: bigint;
}

interface MintTrack {
  /** Price (SOL per token) when the mint was first seen. */
  baselinePrice: number;
  firstSlot: number;
  trades: MintTrade[];
  /** Slot the buy fill for the current holding landed, or null. */
  entrySlot: number | null;
  /** SOL per token actually paid on the current holding, or null. */
  entryPrice: number | null;
  /** Tokens received on the buy fill for the current holding. */
  entryTokens: bigint;
  /** Slot of the last sell on this mint, for the re-entry cooldown. */
  lastSellSlot: number;
  /** Slot of the most recent trade seen, for pruning stale mints. */
  lastTradeSlot: number;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n || virtualQuote <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Share of SOL volume that was buys inside a trade list. */
function buyShare(trades: readonly MintTrade[]): number {
  let buys = 0n;
  let total = 0n;
  for (const t of trades) {
    total += t.sol;
    if (t.buy) buys += t.sol;
  }
  if (total <= 0n) return 0;
  return Number(buys) / Number(total);
}

export class CurveBreakoutStrategy {
  readonly #tracks = new Map<string, MintTrack>();
  #startSlot: number | null = null;

  /** Decide the orders for one batch. Exits are decided before entries. */
  decide(state: BotState, batch: Batch): OrderInput[] {
    if (this.#startSlot === null) this.#startSlot = batch.slot;
    const slot = batch.slot;
    const orders: OrderInput[] = [];

    this.#learnFromFills(batch);
    const traded = this.#learnFromEvents(state, batch);
    this.#prune(slot);

    orders.push(...this.#exits(state, slot));

    const room = state.hello.caps.max_open_positions - state.committedPositionCount();
    const orderRoom = state.hello.caps.max_orders_per_batch - orders.length;
    if (room > 0 && orderRoom > 0) {
      orders.push(...this.#entries(state, slot, traded, room, orderRoom));
    }
    return orders;
  }

  /** Record buy fills so exits know the entry price, slot and size. */
  #learnFromFills(batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const track = this.#tracks.get(fill.mint);
      if (track === undefined) continue;
      if (fill.side === 'buy') {
        const tokens = BigInt(fill.token_amount);
        const paid = BigInt(fill.quote_lamports);
        if (tokens > 0n && paid > 0n) {
          track.entrySlot = fill.slot;
          track.entryPrice = Number(paid) / Number(tokens);
          track.entryTokens = tokens;
        }
      }
    }
  }

  /**
   * Fold this batch's events into the per-mint tracks. Returns the mints that
   * traded in this batch, which are the only entry candidates considered.
   */
  #learnFromEvents(state: BotState, batch: Batch): Set<string> {
    const traded = new Set<string>();
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        // The baseline must come from THIS event's own reserves: by the time
        // onBatch runs, state.curves already reflects the whole batch, so
        // reading the curve here would price the mint after its first trades
        // and erase the lift the entry gate looks for.
        const baseline = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
        let track = this.#tracks.get(event.mint);
        if (track === undefined) {
          track = {
            baselinePrice: baseline,
            firstSlot: event.slot,
            trades: [],
            entrySlot: null,
            entryPrice: null,
            entryTokens: 0n,
            lastSellSlot: -1_000_000,
            lastTradeSlot: event.slot,
          };
          this.#tracks.set(event.mint, track);
        }
        if (track.baselinePrice === 0 && baseline > 0) track.baselinePrice = baseline;
      } else if (event.event === 'TradeEvent') {
        traded.add(event.mint);
        let track = this.#tracks.get(event.mint);
        if (track === undefined) {
          // Same batch-end trap as on CreateEvent: the curve already holds
          // the batch's last trade, so the baseline comes from this trade's
          // own reserves, the earliest price this session has seen.
          const baseline = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
          track = {
            baselinePrice: baseline,
            firstSlot: event.slot,
            trades: [],
            entrySlot: null,
            entryPrice: null,
            entryTokens: 0n,
            lastSellSlot: -1_000_000,
            lastTradeSlot: event.slot,
          };
          this.#tracks.set(event.mint, track);
        }
        track.trades.push({ slot: event.slot, buy: event.is_buy, sol: BigInt(event.sol_amount) });
        track.lastTradeSlot = event.slot;
        if (track.baselinePrice === 0) {
          track.baselinePrice = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
        }
      }
    }
    return traded;
  }

  /** Drop old trades and stale mints so memory stays bounded over 6 hours. */
  #prune(slot: number): void {
    const cutoff = slot - HISTORY_WINDOW_SLOTS;
    for (const [mint, track] of this.#tracks) {
      if (track.trades.length > 0) {
        let keep = 0;
        while (keep < track.trades.length && track.trades[keep].slot < cutoff) keep++;
        if (keep > 0) track.trades.splice(0, keep);
      }
      const idle = slot - track.lastTradeSlot;
      const holding = track.entrySlot !== null;
      if (!holding && idle > 2000 && track.trades.length === 0) this.#tracks.delete(mint);
    }
  }

  /** Staged exits for every open position: ladder, stop, and time exit. */
  #exits(state: BotState, slot: number): OrderInput[] {
    const orders: OrderInput[] = [];
    for (const [mint, holding] of state.positions) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (this.#hasPendingSell(state, mint)) continue;
      const track = this.#tracks.get(mint);
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const entryPrice = this.#entryPriceOf(track, holding);
      if (entryPrice === null || entryPrice <= 0) continue;

      const tokens = holding.token_amount;
      const entrySlot = track === undefined || track.entrySlot === null ? slot : track.entrySlot;
      const halfSold = track !== undefined && track.entryTokens > 0n && tokens < (track.entryTokens * 3n) / 4n;
      const heldLong = slot - entrySlot > MAX_HOLD_SLOTS;

      if (price >= entryPrice * TAKE_PROFIT_2) {
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SLIPPAGE_BPS });
        this.#noteSell(track, slot);
      } else if (price >= entryPrice * TAKE_PROFIT_1 && !halfSold) {
        const half = tokens / 2n;
        if (half > 0n) {
          orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: SLIPPAGE_BPS });
          this.#noteSell(track, slot);
        }
      } else if (price <= entryPrice * STOP_LOSS) {
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SLIPPAGE_BPS });
        this.#noteSell(track, slot);
      } else if (heldLong) {
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SLIPPAGE_BPS });
        this.#noteSell(track, slot);
      }
    }
    return orders;
  }

  #entryPriceOf(track: MintTrack | undefined, holding: { cost_lamports: bigint; token_amount: bigint }): number | null {
    if (track !== undefined && track.entryPrice !== null) return track.entryPrice;
    if (holding.token_amount > 0n && holding.cost_lamports > 0n) {
      return Number(holding.cost_lamports) / Number(holding.token_amount);
    }
    return null;
  }

  #hasPendingSell(state: BotState, mint: string): boolean {
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'sell' && pending.order.mint === mint) return true;
    }
    return false;
  }

  #noteSell(track: MintTrack | undefined, slot: number): void {
    if (track !== undefined) track.lastSellSlot = slot;
  }

  /** Fresh entries on mints that traded in this batch and pass every gate. */
  #entries(state: BotState, slot: number, traded: Set<string>, room: number, orderRoom: number): OrderInput[] {
    const elapsed = this.#startSlot === null ? 0 : slot - this.#startSlot;
    const relaxed = elapsed > RELAX_AFTER_SLOTS;
    const progressMax = relaxed ? RELAXED_PROGRESS_MAX : STRICT_PROGRESS_MAX;
    const buyShareMin = relaxed ? RELAXED_BUY_SHARE : STRICT_BUY_SHARE;
    const liftMin = relaxed ? RELAXED_PRICE_LIFT : STRICT_PRICE_LIFT;

    const candidates: { mint: string; score: number }[] = [];
    for (const mint of traded) {
      if (state.positions.has(mint)) continue;
      if (this.#hasPendingBuy(state, mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const track = this.#tracks.get(mint);
      if (track === undefined) continue;
      if (slot - track.lastSellSlot < REENTRY_COOLDOWN_SLOTS) continue;

      const progress = Number(curve.real_quote_reserves) / Number(COMPLETION_REAL_SOL);
      if (progress >= progressMax) continue;
      if (track.baselinePrice <= 0) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      if (price < track.baselinePrice * liftMin) continue;

      const recentStart = slot - RECENT_WINDOW_SLOTS;
      const earlierStart = slot - EARLIER_WINDOW_END;
      const recent: MintTrade[] = [];
      const earlier: MintTrade[] = [];
      for (const t of track.trades) {
        if (t.slot >= recentStart) recent.push(t);
        else if (t.slot >= earlierStart) earlier.push(t);
      }
      if (recent.length < MIN_TRADES_IN_WINDOW) continue;
      const recentShare = buyShare(recent);
      if (recentShare < buyShareMin) continue;
      const earlierShare = earlier.length === 0 ? 0 : buyShare(earlier);
      if (earlier.length > 0 && recentShare <= earlierShare) continue;

      // Rank by buy pressure first, then by lift off the baseline, then by
      // mint so ties always resolve the same way in both executions.
      const score = recentShare * 100 + (price / track.baselinePrice - 1) * 10;
      candidates.push({ mint, score });
    }

    candidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
    });

    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();
    for (const candidate of candidates) {
      if (orders.length >= Math.min(room, orderRoom)) break;
      const curve = state.curves.get(candidate.mint);
      if (curve === undefined) continue;
      const cap = state.maxBuyLamports(candidate.mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      const free = state.freeCashLamports();
      if (free <= CASH_RESERVE_LAMPORTS + txFee + MIN_BUY_LAMPORTS) continue;
      const target = free < 2_000_000_000n ? SMALL_BUY_LAMPORTS : TARGET_BUY_LAMPORTS;
      let size = target < cap ? target : cap;
      const affordable = free - CASH_RESERVE_LAMPORTS - txFee;
      if (size > affordable) size = affordable;
      if (size < MIN_BUY_LAMPORTS) continue;
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: size,
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
    return orders;
  }

  #hasPendingBuy(state: BotState, mint: string): boolean {
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy' && pending.order.mint === mint) return true;
    }
    return false;
  }
}
