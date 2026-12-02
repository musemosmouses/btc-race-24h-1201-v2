// btc-race-24h-1201-v2 — confirmed-trend dip ladder for the 24 h BTC race.
//
// The idea: 1-minute cbBTC bars are noisy (about 7 bps a bar) while the
// day can trend hard, so the bot only takes a real position once a slow
// trend has proved itself — EMA60 above EMA120 by 25 bps for 10 bars
// running — and then builds toward $1,000 in $100 steps, buying only
// dips that have already flattened (the close stopped falling: this
// bar's close is at or above the last bar's), never chasing a spike.
// It banks $100 steps back on 17 bps rises once $200 is invested, exits
// everything on a trend flip or a 100 bps trailing stop, and sells
// everything if equity ever falls 8% from its peak. In a flat or
// falling window the trend never confirms, so the bot sits in cash:
// on the dev window's flat second half it makes exactly 0 trades.
//
// Measured on the kit's frozen dev window (1,440 bars, BTC $58,894 to
// $60,463, +2.87%): net PnL +$20.36, 30 trades, max drawdown 1.09%.
// Neighbouring parameters stay positive, and the worst synthetic
// stress window (a smooth -4% drift) loses only $2.70.
//
// Causal only: every decision reads closed bars only. No clock, no
// network, no randomness, no environment — the same bars always give
// the same orders. All money math is integer (bigint); the two EMAs
// are the only floating-point values, seeded from the first 60 / 120
// closes exactly as a plain average, then updated bar by bar.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Trend: fast EMA above slow EMA by this many bps, held for this many
// bars, before any buy is allowed. 25 bps is well above 1-minute noise.
const FAST_SPAN = 60;
const SLOW_SPAN = 120;
const GAP_BPS = 25;
const CONFIRM_BARS = 10;
// Exit when the gap falls this far below zero (the flip check also
// needs the gap below -GAP_BPS, so the flip fires at -25 bps).
const FLIP_BPS = 10;
// Ladder: buy a $100 step when the close has dipped this far below the
// swing high since the last trade and the dip has flattened.
const DIP_BPS = 6;
// Partial profit: sell a $100 step on a rise this far above the last
// trade price, once at least $200 is invested.
const RISE_BPS = 17;
const STEP_QUOTE = 100_000_000n; // $100 in micro-USDC
const FULL_QUOTE = 1_000_000_000n; // $1,000 in micro-USDC
const PROFIT_FROM_QUOTE = 200_000_000n; // $200 in micro-USDC
const TRAIL_BPS = 100; // trailing stop below the peak close since entry
const DD_STOP_BPS = 800; // 8% equity drawdown stop
const CROSS_CAP_BPS = 40; // cross-entry cap above the slow EMA
const MAX_SLIP_BPS = 200;
const MIN_NOTIONAL_QUOTE = 100_000_000n; // $100 in micro-USDC
const BPS = 10_000n;

// ---- run state (one run only; nothing survives between batches) ----

let closesSeen = 0;
let fastWarmSum = 0; // sum of closes until the fast EMA seeds
let slowWarmSum = 0; // sum of closes until the slow EMA seeds
let emaFast: number | null = null;
let emaSlow: number | null = null;
let prevClose: bigint | null = null; // the previous bar's close
let swingHi: bigint | null = null; // highest close since the last trade
let swingLo: bigint | null = null; // lowest close since the swing high
let lastTrade: bigint | null = null; // close of the bar of the last trade
let peakClose = 0n; // highest close since the last buy fill (0 when flat)
let peakEquity: bigint | null = null; // highest equity seen so far
let upRun = 0; // consecutive bars with the gap above GAP_BPS
let wasUp = false; // whether the trend counted as up on the last bar

/** Fold one close into both EMAs. Each EMA seeds as the plain average
 * of its first span of closes, then updates with k = 2 / (span + 1). */
function noteClose(close: bigint): void {
  const c = Number(close);
  closesSeen++;
  if (emaFast === null) {
    fastWarmSum += c;
    if (closesSeen === FAST_SPAN) emaFast = fastWarmSum / FAST_SPAN;
  } else {
    emaFast += (2 / (FAST_SPAN + 1)) * (c - emaFast);
  }
  if (emaSlow === null) {
    slowWarmSum += c;
    if (closesSeen === SLOW_SPAN) emaSlow = slowWarmSum / SLOW_SPAN;
  } else {
    emaSlow += (2 / (SLOW_SPAN + 1)) * (c - emaSlow);
  }
}

/** What `qty` of the symbol is worth at `close`, in micro-USDC. */
function valueAt(qty: bigint, close: bigint): bigint {
  return (qty * close * 1_000_000n) / 10n ** 13n;
}

/** Quantity of the symbol worth STEP_QUOTE at `close`, rounded UP, so
 * a $100 sale is never pushed below the $100 minimum notional by
 * integer truncation. */
function stepQtyAt(close: bigint): bigint {
  return (STEP_QUOTE * 10n ** 13n + close * 1_000_000n - 1n) / (close * 1_000_000n);
}

function buyOrder(): OrderInput {
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: STEP_QUOTE, max_slippage_bps: MAX_SLIP_BPS };
}

function sellOrder(qty: bigint): OrderInput {
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP_BPS };
}

// ---- one bar's decision ----

function decide(state: BarsState, batch: Batch): OrderInput[] {
  const bar = state.latest.get(SYMBOL);
  if (bar === undefined) return [];
  const close = BigInt(bar.c);

  // Fills from the previous batch's orders land in this batch first:
  // a buy fill (re)starts the trailing-stop peak at its fill price, and
  // a sell that empties the position clears the peak.
  for (const fill of batch.fills) {
    if (fill.status !== 'filled' || fill.symbol !== SYMBOL) continue;
    if (fill.side === 'buy') {
      peakClose = BigInt(fill.price);
    } else {
      const held = state.positions.get(SYMBOL);
      if (held === undefined || held.qty === 0n) peakClose = 0n;
    }
  }

  noteClose(close);
  if (closesSeen <= SLOW_SPAN || state.warmingUp) {
    // Not enough history yet (the first decision needs 121 closes), or
    // a warm-up batch where trading is closed. Keep the previous close
    // so the flatten check is correct when decisions start.
    prevClose = close;
    return [];
  }

  const pos = state.positions.get(SYMBOL);
  const qty = pos === undefined ? 0n : pos.qty;
  const cash = state.cash;
  const equity = state.equity;
  // The flatten check compares this close with the previous bar's, so
  // remember it now: every exit below returns early.
  const prev = prevClose;
  prevClose = close;
  const posValue = qty === 0n ? 0n : valueAt(qty, close);
  if (peakEquity === null) peakEquity = equity;
  if (equity > peakEquity) peakEquity = equity;
  if (qty > 0n && close > peakClose) peakClose = close;

  if (lastTrade === null) {
    lastTrade = close;
    swingHi = close;
    swingLo = close;
  }
  if (close > swingHi!) {
    swingHi = close;
    swingLo = close;
  } else if (close < swingLo!) {
    swingLo = close;
  }

  const gapBps = ((emaFast! - emaSlow!) / emaSlow!) * 10000;
  upRun = gapBps > GAP_BPS ? upRun + 1 : 0;
  const up = upRun >= CONFIRM_BARS;
  const down = gapBps < -GAP_BPS;
  const upBefore = wasUp;
  wasUp = up;

  const markTrade = (): void => {
    lastTrade = close;
    swingHi = close;
    swingLo = close;
  };
  const sellStep = (): OrderInput[] => {
    const raw = stepQtyAt(close);
    const sq = raw < qty ? raw : qty;
    if (valueAt(sq, close) < MIN_NOTIONAL_QUOTE) return [];
    markTrade();
    return [sellOrder(sq)];
  };

  // 1. Equity drawdown stop: sell everything at -8% from the peak.
  if (qty > 0n && equity * BPS <= peakEquity * (BPS - BigInt(DD_STOP_BPS))) {
    markTrade();
    return [sellOrder(qty)];
  }
  // 2. Trailing stop: sell everything 100 bps below the peak close
  // since the last buy fill.
  if (qty > 0n && peakClose > 0n && close * BPS <= peakClose * (BPS - BigInt(TRAIL_BPS))) {
    markTrade();
    return [sellOrder(qty)];
  }
  // 3. Trend flip: sell everything once the fast EMA is 25 bps under
  // the slow one (the FLIP_BPS leg is already implied by `down`).
  if (qty > 0n && down && gapBps <= -FLIP_BPS) {
    markTrade();
    return [sellOrder(qty)];
  }

  // 4. Cross entry: the first bar a confirmed uptrend appears, buy
  // one $100 step — but only while the close is still within 40 bps
  // of the slow EMA, so a rally that already ran away is not chased.
  if (qty === 0n && up && !upBefore && cash >= STEP_QUOTE) {
    const cap = Math.floor((emaSlow! * (10000 + CROSS_CAP_BPS)) / 10000);
    if (close <= BigInt(cap)) {
      markTrade();
      return [buyOrder()];
    }
  }
  // 5. Ladder buy: confirmed uptrend, the close dipped 6 bps below
  // the swing high since the last trade, and the dip has flattened —
  // this bar's close is at or above the last bar's, so the fall has
  // stopped. The dip itself is the anti-chase rule: no separate cap
  // is needed, a 20 bps cap above the slow EMA would block every buy
  // in a real trend (the close sits well above EMA120 while rising).
  // Position stays under $950 so a step can never breach the 100%
  // weight cap, and a step never spends cash the bot does not hold.
  if (up && posValue < FULL_QUOTE - STEP_QUOTE / 2n && cash >= STEP_QUOTE) {
    const dipped = close * BPS <= swingHi! * (BPS - BigInt(DIP_BPS));
    const flattened = prev !== null && close >= prev;
    if (dipped && flattened) {
      markTrade();
      return [buyOrder()];
    }
  }
  // 6. Partial profit: confirmed uptrend, at least $200 invested, the
  // close rose 17 bps above the last trade price — bank one $100 step.
  if (up && qty > 0n && posValue >= PROFIT_FROM_QUOTE && close * BPS >= lastTrade! * (BPS + BigInt(RISE_BPS))) {
    return sellStep();
  }
  // 7. Down-step exit: in a downtrend, trim one $100 step on a 17 bps
  // rise above the last trade price, selling strength into weakness.
  if (down && qty > 0n && close * BPS >= lastTrade! * (BPS + BigInt(RISE_BPS))) {
    return sellStep();
  }

  return [];
}

await runBars({
  onBatch(state, batch) {
    return decide(state, batch);
  },
});
