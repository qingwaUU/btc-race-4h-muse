// btc-race-4h-20261202-1000 — EMA dip-buying grid bot (long only, $100 clips).
//
// Strategy (one $100 clip = one unit, at most 10 clips = $1,000):
//   * Buy one $100 clip whenever the close sits at least 18 bps below its
//     10-bar EMA, scaling in up to 10 clips.
//   * Sell one clip at a time whenever the close is at least 25 bps above the
//     EMA, or 40 bps above the last buy's fill price. On a strong bounce
//     (50+ bps above the EMA) sell three clips at once.
//   * Stuck release: when 8 or more clips sit unsold for 60 bars, loosen the
//     sell side to 10 bps above the EMA / 35 bps above the last buy. Buys are
//     untouched.
//   * Stop out: dump the whole position if the close falls 300 bps below the
//     average entry price.
//   * Quiet window: late in a run (120+ bars) with very few trades (under 10)
//     and no fill for 50 bars, loosen the buy side to an 8 bps dip (at most
//     3 clips) so the bot still reaches the 20-trade bar. Sells keep the
//     base thresholds, so quiet buys never cut a base clip's exit short.
//
// Every order names a 150 bps max slippage. All math is integer (bigint) and
// deterministic: no clock, no randomness, no environment, no network. Two
// runs on the same data produce byte-identical action logs.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** One clip: $100 in quote units (USDC, 6 decimals). */
const CLIP_NOTIONAL = 100_000_000n;
/** Every order names this max slippage (bps) from the latest close. */
const MAX_SLIPPAGE_BPS = 150;

/** EMA length (bars). */
const EMA_LEN = 10;
/** Buy when the close is this far (bps) below the EMA. */
const DIP_BPS = 18;
/** Sell one clip when the close is this far (bps) above the EMA. */
const SELL_EMA_BPS = 25;
/** Sell one clip when the close is this far (bps) above the last buy. */
const SELL_BUY_BPS = 40;
/** Strong bounce: sell this many clips when the close is this far above the EMA. */
const STRONG_BPS = 50;
const STRONG_CLIPS = 3;
/** Stuck release: this many clips unsold for this many bars loosens the sells. */
const STUCK_BARS = 60;
const STUCK_MIN_CLIPS = 8;
const STUCK_SELL_EMA_BPS = 10;
const STUCK_SELL_BUY_BPS = 35;
/** Stop out: dump everything this far (bps) below the average entry price. */
const STOP_BPS = 300;
/** At most this many clips ($1,000) in the book. */
const MAX_CLIPS = 10;
/** Skip trading for this many bars while the EMA settles. */
const WARMUP_BARS = 20;
/** Quiet window: past this many bars, under this many trades, no fill for
 *  this many bars, loosen the buy dip to QUIET_DIP_BPS (at most this many clips). */
const QUIET_AFTER_BARS = 120;
const QUIET_MAX_TRADES = 10;
const QUIET_DROUGHT_BARS = 50;
const QUIET_DIP_BPS = 8;
const QUIET_MAX_CLIPS = 3;

/** One open clip: the quantity bought, its fill price, and its decided bar. */
interface Clip {
  qty: bigint;
  price: bigint;
  bar: number;
}

// ---------------------------------------------------------------- bot state
// (module-level: one process, one run, fully deterministic)

let ema: bigint | null = null;
let trades = 0;
let lastFillBar = -1_000_000;
let lastBuyPrice = 0n;
const clips: Clip[] = [];

/** Basis points of `a` over `b` (a - b) / b * 10000, truncated, bigint. */
function bpsOver(a: bigint, b: bigint): bigint {
  return ((a - b) * 10_000n) / b;
}

/** Basis points `val` sits below `ref`, (ref - val) / ref * 10000, truncated. */
function bpsBelow(ref: bigint, val: bigint): bigint {
  return ((ref - val) * 10_000n) / ref;
}

/** Fold a batch's fills into the clip book and the trade counters. */
function applyFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.client_id.startsWith('_')) continue; // the harness's own closes
    trades += 1;
    lastFillBar = f.fill_bar;
    if (f.side === 'buy') {
      clips.push({ qty: BigInt(f.qty), price: BigInt(f.price), bar: f.decided_bar });
      lastBuyPrice = BigInt(f.price);
    } else {
      let rem = BigInt(f.qty);
      while (rem > 0n && clips.length > 0) {
        const oldest = clips[0];
        if (oldest.qty <= rem) {
          rem -= oldest.qty;
          clips.shift();
        } else {
          oldest.qty -= rem;
          rem = 0n;
        }
      }
    }
  }
}

// ---------------------------------------------------------------- decision

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const close = state.close(SYMBOL);
  if (close === null) return [];

  // EMA of closes, k = 2 / (EMA_LEN + 1), seeded at the first close.
  if (ema === null) ema = close;
  else ema = ema + (2n * (close - ema)) / BigInt(EMA_LEN + 1);

  const seq = batch.seq;
  applyFills(batch);

  // Defensive sync: if the account holds a position but the clip book is
  // empty (should not happen), treat it as one clip at the average entry.
  const pos = state.positions.get(SYMBOL);
  const heldQty = pos ? pos.qty : 0n;
  if (heldQty > 0n && clips.length === 0 && pos) {
    const avgEntry = (pos.cost * 10_000_000n) / heldQty;
    clips.push({ qty: heldQty, price: avgEntry, bar: seq });
    lastBuyPrice = avgEntry;
  }

  if (state.warmingUp) return [];
  if (seq < WARMUP_BARS) return [];

  // Quiet window: late, few trades, long drought -> looser buy dip, capped book.
  const quiet =
    seq >= QUIET_AFTER_BARS &&
    trades < QUIET_MAX_TRADES &&
    seq - lastFillBar >= QUIET_DROUGHT_BARS &&
    clips.length < QUIET_MAX_CLIPS;
  const dipThr = quiet ? QUIET_DIP_BPS : DIP_BPS;
  let sellEmaThr = SELL_EMA_BPS;
  let sellBuyThr = SELL_BUY_BPS;

  // Stuck release: many old clips -> loosen the sells (buys untouched).
  if (clips.length >= STUCK_MIN_CLIPS && clips.length > 0 && seq - clips[0].bar >= STUCK_BARS) {
    sellEmaThr = Math.min(sellEmaThr, STUCK_SELL_EMA_BPS);
    sellBuyThr = Math.min(sellBuyThr, STUCK_SELL_BUY_BPS);
  }

  const orders: OrderInput[] = [];

  // Stop out: dump the whole position if it fell far below the average entry.
  let avgEntry = 0n;
  if (heldQty > 0n && pos) avgEntry = (pos.cost * 10_000_000n) / heldQty;
  if (heldQty > 0n && avgEntry > 0n && bpsBelow(avgEntry, close) >= BigInt(STOP_BPS)) {
    orders.push({ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    return orders;
  }

  // Sells: one clip at a time (three on a strong bounce), oldest first.
  if (heldQty > 0n && ema !== null) {
    const upEma = bpsOver(close, ema);
    let nSell = 0;
    if (upEma >= BigInt(STRONG_BPS)) nSell = Math.min(STRONG_CLIPS, clips.length);
    else if (upEma >= BigInt(sellEmaThr)) nSell = 1;
    else if (lastBuyPrice > 0n && bpsOver(close, lastBuyPrice) >= BigInt(sellBuyThr)) nSell = 1;
    if (nSell > 0) {
      let sellQty = 0n;
      for (let k = 0; k < nSell && k < clips.length; k++) sellQty += clips[k].qty;
      // A sell must be worth at least one clip at the latest close unless it
      // empties the position: add clips until it is, or sell everything.
      let n = nSell;
      while (n < clips.length && state.value(SYMBOL, sellQty, close) < CLIP_NOTIONAL) {
        sellQty += clips[n].qty;
        n += 1;
      }
      if (state.value(SYMBOL, sellQty, close) < CLIP_NOTIONAL && sellQty < heldQty) {
        sellQty = heldQty;
      }
      orders.push({ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }

  // Buys: one $100 clip on a dip below the EMA, up to the book cap.
  if (ema !== null) {
    const dip = bpsBelow(ema, close);
    const buyCap = quiet ? QUIET_MAX_CLIPS : MAX_CLIPS;
    if (dip >= BigInt(dipThr) && clips.length < buyCap && state.cash >= CLIP_NOTIONAL) {
      orders.push({
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: CLIP_NOTIONAL,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }

  return orders;
}

await runBars({ onBatch });
