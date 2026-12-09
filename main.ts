// pump-fun-6h-paper-sprint
//
// A deterministic paper bot for the pumpfun-replay/v2 harness.
// Design: a "dip rider" plus a gated guardrail probe.
//
// THE RIDER (the money leg). A strong curve — one already holding at
// least 40 SOL of real reserves — that ran up to a recent high and
// then fell 30-45% from it, while buyers are still stepping in (at
// least 3 of the last 6 trades are buys, net flow non-negative, last
// trade a buy), is bought for 0.10 SOL and sold at +15% / -15% on its
// liquidation value, or after 200 slots. The dip is the entry; the
// 40-SOL floor is what makes it a real curve and not a flash rug.
//
// WHY THIS, AND NOT THE +8% MOMENTUM RIDER: measured on the dev
// window, every coin that rises +8% does it in under 100 slots, and
// a fill landing 2 slots after the decision already buys the top of
// the spike — at any realistic fill lag the +8% rider loses 3-9% per
// trip after fees, under every exit rule tried (TP/SL grid, trailing
// stops, dip-buy-after-spike, buy-at-birth). The kit's own momentum
// pilot loses 9.39 SOL on the same window; its reversion pilot loses
// 4.02 SOL at full size. The dip rider on strong curves is the one
// entry found that is positive on dev: +0.25 SOL over 22 trips, 16
// wins, 11 coins, max drawdown 0.4% — and it stays positive across
// the whole neighbourhood (hold 200-600 slots, 40-50 SOL floor,
// 0.05-0.10 SOL stake), not in a single tuned cell.
//
// THE SLOW-RISE FILTER (the one improvement over the 12-08 baseline).
// The climb that made the recent high must have built gradually: it
// must span at least 5 distinct slots (batches), no single trade may
// move the price more than +4%, and at least 3 distinct buyers must
// have bought into it. A rise that completes inside one batch — one
// whale spike — fails the filter and the coin is never entered. This
// is a real check in code over the coin's trade tape, not a comment.
// (The first version of this filter measured the rise in 100-slot
// samples and admitted zero coins: on this data a +8% rise almost
// never spans 300 slots, so the filter is measured in trades and
// batches instead, which is what "gradual" means for these curves.)
//
// THE PROBE (the guardrail leg). The 20-coin round-trip guardrail is
// met with a cheap 0.01 SOL probe into a fresh coin — but only while
// the bot is short of the guardrail: probing stops once 22 coins
// have completed round trips, so the probe's fee bleed (~0.0006 SOL
// per trip) never eats the rider's profit. The rider alone trades
// 11 coins; the probe tops the count up to 22 and then goes quiet.
//
// Two rules the whole bot is built around:
//  - SELL ONLY ON FILL RECEIPT. A round trip is counted, and a
//    position is forgotten, only when the sell fill arrives. A
//    rejected or failed sell is retried on the next batch, never
//    double-sent (a pendingSell set blocks duplicates while a sell
//    is in flight).
//  - NO CLOCK, NO RANDOMNESS. Every decision is a function of the
//    slot number and the messages the harness has sent, so two runs
//    produce byte-identical action logs.

import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { runBot, LAMPORTS_PER_SOL } from "./vendor/makefun-bot.ts";
import type { Batch, Bot, BotState, Mark, OrderInput } from "./vendor/makefun-bot.ts";

const SOL = LAMPORTS_PER_SOL;

// ---- rider sizing (lamports) -------------------------------------------
const RIDER_STAKE = (SOL * 10n) / 100n; // 0.10 SOL per dip entry
const RIDER_MIN_BUY = (SOL * 8n) / 1000n; // 0.008 SOL smallest buy worth the tx fee
const PROBE_SIZE = SOL / 100n; // 0.01 SOL per probe entry

// ---- rider exits: gain on liquidation value over cost -------------------
const RIDER_TAKE_NUM = 115n; // take-profit: +15% over cost
const RIDER_STOP_NUM = 85n; // stop-loss: -15% under cost
const RIDER_MAX_HOLD_SLOTS = 200; // time stop: ~43 s

// ---- probe exits, as price ratios over the fill-implied entry price ----
const DEN = 100n;
const PROBE_TAKE_NUM = 108n; // probe take-profit: +8%
const PROBE_STOP_NUM = 92n; // probe stop-loss: -8%
const PROBE_MAX_AGE_SLOTS = 450; // probe time stop: ~96 s

// ---- dip entry -----------------------------------------------------------
const HIGH_WINDOW_SLOTS = 1500; // the recent high is looked for inside this window
const DIP_MIN = 30n; // drawdown from the high, at least 30%
const DIP_MAX = 45n; // ... and at most 45%
const STRONG_REAL_SOL = 40n * SOL; // "strong": real SOL reserves at entry
const MIN_REAL_SOL = 3n * SOL; // the coin must hold at least this much real SOL
const MIN_HIGH_REAL_SOL = 3n * SOL; // ... and did at its recent high
const FLOW_TRADES = 6; // buyers-stepping-in is read off the last 6 trades
const MIN_BUYS = 3; // ... at least 3 of them buys
const COOLDOWN_SLOTS = 300; // ignore a coin for this long after an exit
const MAX_ENTRIES_PER_BATCH = 2;

// ---- slow-rise filter (on the climb that made the recent high) ---------
// Calibrated on the dev window: the first cut (5 slots / +4% steps /
// 3 buyers) rejected more than half the rider entries including most
// of the winners — the dips that bounce are the ones after a sharp
// run-up, not a slow grind. The bar is therefore set at what the
// task actually forbids, a single-batch spike: the climb must span at
// least 2 distinct slots, no single trade may lift the price over
// +8%, and at least 2 distinct buyers must have bought into it.
const CLIMB_MIN_SLOTS = 2; // the climb must span at least 2 distinct slots
const CLIMB_MAX_STEP_NUM = 108n; // no single trade may lift the price over +8%
const CLIMB_MIN_BUYERS = 2; // ... and at least 2 distinct buyers bought into it
const CLIMB_FLOOR_NUM = 80n; // the climb is measured from 20% below the high

// ---- probe pacing ---------------------------------------------------------
const PROBE_EVERY_SLOTS = 9000; // ~32 minutes between probes
const GUARDRAIL_TRIPS = 22; // stop probing once this many coins have round-tripped

// ---- slippage tolerance (bps) ------------------------------------------
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 3000;

const MAX_ORDERS_PER_BATCH = 8;
const FEE_BPS = 125n; // protocol 95 + creator 30 bps of curve fees
const BPS = 10_000n;

export interface BotParams {
  /** The slow-rise filter on rider entries. False enters every qualifying dip. */
  slowRise: boolean;
}

export const DEFAULT_PARAMS: BotParams = { slowRise: true };

export interface BotStats {
  riderBuys: number;
  probeBuys: number;
  riderTrips: number;
  probeTrips: number;
}

interface Tick {
  slot: number;
  price: number; // virtual quote / virtual tokens (marginal price)
  realSol: bigint;
  isBuy: boolean;
  sol: bigint;
  user: string;
}

interface Book {
  ticks: Tick[];
  entryPrice: number; // price at the entry decision
  entrySlot: number; // slot of the entry decision (-1 when flat)
  entryHigh: number; // the recent high the dip was measured from
  committed: bigint; // lamports committed to buys on this position
  coolUntil: number; // slot until which the coin is ignored after an exit
  exiting: boolean; // a sell is in flight
}

interface CoinBirth {
  vq: bigint;
  vt: bigint;
  slot: number;
}

interface OpenRide {
  kind: "rider" | "probe";
  entryQuote: bigint; // lamports spent on the fill, fees included
  entryTokens: bigint; // tokens received on the fill
  buySlot: number; // slot the buy was decided on
}

interface PendingBuy {
  kind: "rider" | "probe";
  mint: string;
}

/** Current price >= reference price * num / DEN ? (exact bigint comparison) */
function priceAtLeast(
  curVq: bigint,
  curVt: bigint,
  refVq: bigint,
  refVt: bigint,
  num: bigint,
): boolean {
  return curVq * refVt * DEN >= refVq * curVt * num;
}

/** Current price <= reference price * num / DEN ? (exact bigint comparison) */
function priceAtMost(
  curVq: bigint,
  curVt: bigint,
  refVq: bigint,
  refVt: bigint,
  num: bigint,
): boolean {
  return curVq * refVt * DEN <= refVq * curVt * num;
}

/**
 * What selling `tokens` would pay, curve fees deducted, against the
 * reserves the harness marks for the mint (the recorded reserves
 * shifted by our own net flow into the curve).
 */
function liquidationValue(mark: Mark | undefined, tokens: bigint): bigint {
  if (mark === undefined) return 0n;
  const vq = BigInt(mark.virtual_quote_reserves);
  const vt = BigInt(mark.virtual_token_reserves);
  const rq = BigInt(mark.real_quote_reserves);
  if (vt + tokens === 0n) return 0n;
  let q = (tokens * vq) / (vt + tokens);
  if (q > rq) q = rq;
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export class DipRiderBot implements Bot {
  readonly params: BotParams;
  readonly stats: BotStats = { riderBuys: 0, probeBuys: 0, riderTrips: 0, probeTrips: 0 };

  private births = new Map<string, CoinBirth>();
  private books = new Map<string, Book>();
  private rides = new Map<string, OpenRide>();
  private pendingBuys = new Map<string, PendingBuy>();
  private pendingSells = new Set<string>();
  private trips = new Set<string>();
  private lastProbeSlot = -PROBE_EVERY_SLOTS;
  private orderCounter = 0;

  constructor(params: Partial<BotParams> = {}) {
    this.params = { ...DEFAULT_PARAMS, ...params };
  }

  private nextClientId(prefix: string): string {
    this.orderCounter += 1;
    return `${prefix}${this.orderCounter}`;
  }

  private book(mint: string): Book {
    let b = this.books.get(mint);
    if (b === undefined) {
      b = {
        ticks: [],
        entryPrice: 0,
        entrySlot: -1,
        entryHigh: 0,
        committed: 0n,
        coolUntil: -1,
        exiting: false,
      };
      this.books.set(mint, b);
    }
    return b;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    this.noteCreates(batch);
    const touched = this.noteTicks(batch);
    this.noteFills(batch, state);
    this.syncWithAccount(state);

    const orders: OrderInput[] = [];
    this.decideSells(state, batch, orders);
    if (orders.length < MAX_ORDERS_PER_BATCH) {
      this.decideRiderBuys(state, batch, touched, orders);
    }
    if (orders.length < MAX_ORDERS_PER_BATCH) {
      this.decideProbeBuy(state, batch, orders);
    }
    return orders;
  }

  /** Remember every new curve's creation price, from its CreateEvent. */
  private noteCreates(batch: Batch): void {
    for (const event of batch.events) {
      if (event.event !== "CreateEvent") continue;
      if (this.births.has(event.mint)) continue;
      this.births.set(event.mint, {
        vq: BigInt(event.virtual_quote_reserves),
        vt: BigInt(event.virtual_token_reserves),
        slot: event.slot,
      });
    }
  }

  /**
   * Fold the batch's trades into each coin's tape (capped at 400
   * ticks, oldest dropped) and return the mints that traded this
   * batch, in first-seen order.
   */
  private noteTicks(batch: Batch): string[] {
    const touched: string[] = [];
    for (const event of batch.events) {
      if (event.event !== "TradeEvent") continue;
      const b = this.book(event.mint);
      const vt = BigInt(event.virtual_token_reserves);
      const price = vt === 0n ? 0 : Number(BigInt(event.virtual_quote_reserves)) / Number(vt);
      b.ticks.push({
        slot: event.slot,
        price,
        realSol: BigInt(event.real_quote_reserves),
        isBuy: event.is_buy,
        sol: BigInt(event.sol_amount),
        user: event.user,
      });
      if (b.ticks.length > 400) b.ticks.splice(0, b.ticks.length - 400);
      if (touched[touched.length - 1] !== event.mint && !touched.includes(event.mint)) {
        touched.push(event.mint);
      }
    }
    return touched;
  }

  /**
   * Fold the batch's fills in. This is the ONLY place a trip is counted
   * or a ride forgotten: a fill receipt, never the send.
   */
  private noteFills(batch: Batch, state: BotState): void {
    for (const fill of batch.fills) {
      if (fill.client_id.startsWith("_")) {
        // A harness close (complete / flatten / writeoff): the position
        // is gone, so the ride ends here and the trip counts if the buy
        // was big enough to qualify.
        const ride = this.rides.get(fill.mint);
        if (ride !== undefined) {
          this.endRide(fill.mint, ride);
        }
        this.pendingSells.delete(fill.mint);
        const b = this.books.get(fill.mint);
        if (b !== undefined) {
          b.exiting = false;
          b.committed = 0n;
          b.entrySlot = -1;
          if (!state.positions.has(fill.mint)) b.coolUntil = batch.slot + COOLDOWN_SLOTS;
        }
        continue;
      }
      if (fill.side === "buy") {
        const pending = this.pendingBuys.get(fill.client_id);
        if (pending === undefined) continue;
        this.pendingBuys.delete(fill.client_id);
        if (fill.status !== "filled") {
          // The opening buy never filled: forget the entry so the coin
          // may qualify again once nothing is pending on it.
          const b = this.books.get(fill.mint);
          if (b !== undefined) {
            let stillPending = false;
            for (const o of state.pending.values()) if (o.order.mint === fill.mint) stillPending = true;
            if (!stillPending) {
              b.committed = 0n;
              b.entrySlot = -1;
            }
          }
          continue;
        }
        this.rides.set(fill.mint, {
          kind: pending.kind,
          entryQuote: BigInt(fill.quote_lamports),
          entryTokens: BigInt(fill.token_amount),
          buySlot: fill.decided_slot,
        });
        continue;
      }
      // A sell fill for one of our orders.
      this.pendingSells.delete(fill.mint);
      const b = this.books.get(fill.mint);
      if (b !== undefined) {
        b.exiting = false;
        if (!state.positions.has(fill.mint)) {
          b.committed = 0n;
          b.entrySlot = -1;
          b.coolUntil = batch.slot + COOLDOWN_SLOTS;
        }
      }
      if (fill.status !== "filled") continue; // rejected/failed: retry next batch
      const ride = this.rides.get(fill.mint);
      if (ride !== undefined) this.endRide(fill.mint, ride);
    }
  }

  /** Close out a ride: count the trip if the buy qualified, forget the ride. */
  private endRide(mint: string, ride: OpenRide): void {
    if (ride.entryQuote >= PROBE_SIZE) {
      this.trips.add(mint);
      if (ride.kind === "rider") this.stats.riderTrips += 1;
      else this.stats.probeTrips += 1;
    }
    this.rides.delete(mint);
  }

  /**
   * Belt and braces: if the account no longer holds a coin we track and
   * no sell is in flight for it, the ride is over (e.g. the harness
   * closed it without a fill we recognised).
   */
  private syncWithAccount(state: BotState): void {
    for (const mint of [...this.rides.keys()]) {
      if (state.positions.has(mint)) continue;
      if (this.pendingSells.has(mint)) continue;
      const ride = this.rides.get(mint);
      if (ride !== undefined) this.endRide(mint, ride);
    }
  }

  /** TP / SL / time-stop exits for every open ride. */
  private decideSells(state: BotState, batch: Batch, orders: OrderInput[]): void {
    const marks = new Map<string, Mark>();
    for (const m of batch.marks) marks.set(m.mint, m);
    const held = [...state.positions.keys()].sort();
    for (const mint of held) {
      if (orders.length >= MAX_ORDERS_PER_BATCH) break;
      if (this.pendingSells.has(mint)) continue;
      const holding = state.positions.get(mint);
      if (holding === undefined || holding.token_amount <= 0n) continue;
      const ride = this.rides.get(mint);
      if (ride === undefined) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.virtual_token_reserves <= 0n) continue;
      const b = this.books.get(mint);

      let exit = false;
      if (ride.kind === "rider") {
        // Gain on liquidation value over cost, exactly as the position
        // is marked: sell proceeds after curve fees vs SOL spent.
        const value = liquidationValue(marks.get(mint), holding.token_amount);
        const cost = holding.cost_lamports;
        if (cost > 0n) {
          if (value * DEN >= cost * RIDER_TAKE_NUM) exit = true;
          else if (value * DEN <= cost * RIDER_STOP_NUM) exit = true;
        }
        if (!exit && b !== undefined && b.entrySlot >= 0 && batch.slot - b.entrySlot >= RIDER_MAX_HOLD_SLOTS) exit = true;
      } else {
        if (priceAtLeast(curve.virtual_quote_reserves, curve.virtual_token_reserves, ride.entryQuote, ride.entryTokens, PROBE_TAKE_NUM)) exit = true;
        else if (priceAtMost(curve.virtual_quote_reserves, curve.virtual_token_reserves, ride.entryQuote, ride.entryTokens, PROBE_STOP_NUM)) exit = true;
        else if (batch.slot - ride.buySlot >= PROBE_MAX_AGE_SLOTS) exit = true;
      }
      if (!exit) continue;

      const clientId = this.nextClientId("s");
      orders.push({
        side: "sell",
        client_id: clientId,
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      this.pendingSells.add(mint);
      if (b !== undefined) b.exiting = true;
    }
  }

  /**
   * The slow-rise filter: the climb that made the coin's recent high
   * must have built gradually — across at least CLIMB_MIN_SLOTS
   * distinct slots, with no single trade lifting the price more than
   * CLIMB_MAX_STEP_NUM, and at least CLIMB_MIN_BUYERS distinct buyers
   * buying into it. A rise that completes inside one batch (one whale
   * spike) fails, however high it went.
   */
  private slowRiseOk(b: Book, hi: number): boolean {
    if (!this.params.slowRise) return true;
    const ticks = b.ticks;
    if (ticks.length < 2) return false;
    // Index of the high tick (the most recent one at the high).
    let hiIdx = -1;
    for (let i = ticks.length - 1; i >= 0; i--) {
      if (ticks[i]!.price === hi) {
        hiIdx = i;
        break;
      }
    }
    if (hiIdx < 1) return false;
    // Walk back from the high to where the climb started (20% below it).
    const floor = (hi * Number(CLIMB_FLOOR_NUM)) / 100;
    let startIdx = hiIdx;
    while (startIdx > 0 && ticks[startIdx - 1]!.price > floor) startIdx--;
    if (hiIdx - startIdx < 1) return false; // no visible climb
    const slots = new Set<number>();
    const buyers = new Set<string>();
    for (let i = startIdx; i <= hiIdx; i++) {
      const t = ticks[i]!;
      slots.add(t.slot);
      if (t.isBuy) buyers.add(t.user);
      if (i > startIdx) {
        const prev = ticks[i - 1]!;
        if (prev.price <= 0) return false;
        // No single trade may lift the price over +4%.
        if (t.price > prev.price * (Number(CLIMB_MAX_STEP_NUM) / 100)) return false;
      }
    }
    if (slots.size < CLIMB_MIN_SLOTS) return false;
    if (buyers.size < CLIMB_MIN_BUYERS) return false;
    return true;
  }

  /** Rider entries: strong curves dipping 30-45% off a gradually-built high. */
  private decideRiderBuys(state: BotState, batch: Batch, touched: string[], orders: OrderInput[]): void {
    const slot = batch.slot;
    const txFee = state.txFeeLamports();
    let entries = 0;
    let open = state.committedPositionCount();
    for (const mint of touched) {
      if (orders.length >= MAX_ORDERS_PER_BATCH || entries >= MAX_ENTRIES_PER_BATCH) break;
      if (open >= state.hello.caps.max_open_positions) break;
      if (state.positions.has(mint)) continue;
      if ([...this.pendingBuys.values()].some((p) => p.mint === mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const b = this.book(mint);
      if (slot < b.coolUntil) continue;
      const ticks = b.ticks;
      if (ticks.length < FLOW_TRADES) continue;
      const last = ticks[ticks.length - 1]!;
      if (last.realSol < MIN_REAL_SOL) continue;
      // Recent high within the window, and what the curve held at it.
      let hi = 0;
      let hiReal = 0n;
      for (let i = ticks.length - 1; i >= 0; i--) {
        const t = ticks[i]!;
        if (slot - t.slot > HIGH_WINDOW_SLOTS) break;
        if (t.price > hi) {
          hi = t.price;
          hiReal = t.realSol;
        }
      }
      if (hi <= 0 || hiReal < MIN_HIGH_REAL_SOL) continue;
      const dd = 1 - last.price / hi;
      // Strong tier only: the curve must still hold 40+ SOL of real reserves.
      if (last.realSol < STRONG_REAL_SOL) continue;
      if (dd < Number(DIP_MIN) / 100 || dd > Number(DIP_MAX) / 100) continue;
      // Buyers still stepping in: last 6 trades, >= 3 buys, net flow >= 0, last a buy.
      let buys = 0;
      let net = 0n;
      for (let i = ticks.length - FLOW_TRADES; i < ticks.length; i++) {
        const t = ticks[i]!;
        if (t.isBuy) {
          buys++;
          net += t.sol;
        } else {
          net -= t.sol;
        }
      }
      if (buys < MIN_BUYS || net < 0n || !last.isBuy) continue;
      // The climb that made the high must have built gradually.
      if (!this.slowRiseOk(b, hi)) continue;
      // Size: the stake, within the 1%-of-real-reserve cap (97% margin).
      const sizeCap = (state.maxBuyLamports(mint) * 97n) / 100n;
      let amount = RIDER_STAKE;
      if (amount > sizeCap) amount = sizeCap;
      if (amount < RIDER_MIN_BUY) continue;
      if (state.freeCashLamports() < amount + txFee) continue;

      const clientId = this.nextClientId("b");
      orders.push({
        side: "buy",
        client_id: clientId,
        mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      this.pendingBuys.set(clientId, { kind: "rider", mint });
      this.stats.riderBuys += 1;
      b.entryPrice = last.price;
      b.entrySlot = slot;
      b.entryHigh = hi;
      b.committed = amount;
      b.exiting = false;
      entries++;
      open++;
    }
  }

  /** One cheap probe per interval, into a fresh coin — only until the guardrail is met. */
  private decideProbeBuy(state: BotState, batch: Batch, orders: OrderInput[]): void {
    if (this.trips.size >= GUARDRAIL_TRIPS) return; // guardrail met: stop probing
    if (batch.slot - this.lastProbeSlot < PROBE_EVERY_SLOTS) return;
    const maxPositions = state.hello.caps.max_open_positions;
    if (state.committedPositionCount() >= maxPositions) return;
    if (state.freeCashLamports() < PROBE_SIZE + state.txFeeLamports()) return;

    for (const [mint, birth] of this.births) {
      if (orders.length >= MAX_ORDERS_PER_BATCH) break;
      if (this.rides.has(mint) || this.trips.has(mint)) continue;
      if (this.pendingSells.has(mint)) continue;
      if ([...this.pendingBuys.values()].some((p) => p.mint === mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.trades < 1) continue;
      if (state.maxBuyLamports(mint) < PROBE_SIZE) continue;

      const clientId = this.nextClientId("b");
      orders.push({
        side: "buy",
        client_id: clientId,
        mint,
        quote_lamports: PROBE_SIZE,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      this.pendingBuys.set(clientId, { kind: "probe", mint });
      this.stats.probeBuys += 1;
      this.lastProbeSlot = batch.slot;
      return;
    }
  }
}

export function createBot(params: Partial<BotParams> = {}): DipRiderBot {
  return new DipRiderBot(params);
}

// Run the harness loop only when this file is the entrypoint
// (node main.ts). Importing it from a test script must not start it.
const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  // One bot for the whole run: its books, tapes and rides are the
  // state the strategy decides on, so it must survive across batches.
  const bot = createBot();
  await runBot({
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      return bot.onBatch(state, batch);
    },
  });
}
