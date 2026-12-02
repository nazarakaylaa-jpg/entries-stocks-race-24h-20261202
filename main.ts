// TrendRider — a long-only bot for make.fun stocks-race-24h-20261202-0400
// (NVDAX, QQQX, SPYX, TSLAX on 1-minute bars, $1,000 paper, 24h race).
//
// What the dev window teaches (see README): 1-minute moves are tiny (median
// |move| 0-2 bps) against a ~42 bps full-size round trip, so scalping loses.
// The money is in multi-hour legs (hourly moves up to ~190 bps) and the
// baselines all lose by churning: EMA-cross -$64.77 on 175 trades,
// ADX-momentum -$54.51, RSI-Bollinger -$31.87, momentum -$36.40,
// buy-and-hold +$1.96 on 4 trades. So this bot does two things:
//
//   1. Core — slow Donchian-breakout trend rider. Per symbol it buys up to
//      50% of equity when the close breaks above the highest high of the
//      last 240 bars, the trailing 240-bar return is at least +60 bps, the
//      60-bar range is at least 40 bps (dead-flat symbols stay out), and
//      EMA(12) sits above EMA(48). It exits the whole position on a 120 bps
//      trailing stop from its peak, or when EMA(12) crosses back below
//      EMA(48). Every core decision is price-only — never a cost-basis
//      ratio — so the filler below can never flip the core's path.
//   2. Filler — $25 momentum probes that keep the bot over the 20-trade
//      guardrail on a quiet day. Every 20 bars (from bar 240 on), when no
//      filler is open and at least 5 bars passed since the last filler exit,
//      it buys $25 of the symbol with the best trailing 30-bar return, when
//      that return is at least +10 bps. It exits at +20 bps, -30 bps, or
//      after 8 bars, whichever comes first. One filler at a time, never on a
//      symbol the core holds, and $25 of cash is always reserved for it, so
//      the filler can still buy while the core is fully deployed.
//
// The core and the filler own their symbols exclusively: a symbol holds one
// sleeve at a time, so a sell always empties the position it belongs to and
// no sleeve ever touches the other's quantity. Orders cap slippage at 100
// bps (1% past the close decided on); a fill past that is refused and the
// signal is simply re-read on the next bar.
//
// Determinism: only float64 + - * / on bar closes, a fixed universe order,
// and a stable sort; no clock, no environment, no randomness.
//
// Tuned on the frozen dev window with a faithful local replay of the kit's
// harness (validated byte-exact on net PnL/trades/fees against grade-local
// on the EMA-cross baseline), then verified with the kit's own grade-local.
// The parameters sit on a plateau, not a spike: 22 nearby parameter sets all
// clear the dev gate with 20+ trades and 2x-fee PnL above $0.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// --- core (Donchian trend rider) ---
const LOOKBACK_BARS = 240;
const ENTRY_RETURN_BPS = 60;
const MIN_RANGE_BPS = 40;
const FAST_SPAN = 12;
const SLOW_SPAN = 48;
const TRAIL_BPS = 120;
const COOLDOWN_BARS = 0;
const CORE_FRACTION_BPS = 5000; // up to 50% of equity per core buy
// --- filler ($25 momentum probes) ---
const FILLER_USDC = 25;
const FILLER_EVERY_BARS = 20;
const FILLER_START_SEQ = 240;
const FILLER_GAP_BARS = 5;
const FILLER_MIN_RETURN_BPS = 10;
const FILLER_TP_BPS = 20;
const FILLER_SL_BPS = 30;
const FILLER_MAX_BARS = 8;
const MAX_SLIPPAGE_BPS = 100;

const HISTORY_BARS = LOOKBACK_BARS + 2;

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

type Sleeve = 'core' | 'filler' | null;

interface Series {
  fast: Ema;
  slow: Ema;
  closes: number[];
  highs: number[];
  /** The core position's peak close since entry (trailing stop). */
  peak: number;
  /** First bar after which this symbol may re-enter the core. */
  coolUntil: number;
  sleeve: Sleeve;
  /** The filler's entry close and entry bar, while a filler is open. */
  fillEntry: number;
  fillSince: number;
}

const series = new Map<string, Series>();
/** The symbol with an open filler, if any. */
let fillerSymbol: string | null = null;
let lastFillerExit = -1_000_000_000;

function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

function push(bar: Bar): Series {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = {
      fast: { span: FAST_SPAN, warm: [], value: null },
      slow: { span: SLOW_SPAN, warm: [], value: null },
      closes: [], highs: [], peak: 0, coolUntil: -1, sleeve: null, fillEntry: 0, fillSince: -1,
    };
    series.set(bar.symbol, s);
  }
  const c = Number(bar.c);
  s.closes.push(c);
  s.highs.push(Number(bar.h));
  if (s.closes.length > HISTORY_BARS) {
    s.closes.shift();
    s.highs.shift();
  }
  emaStep(s.fast, c);
  emaStep(s.slow, c);
  return s;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      push(bar);
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];

    const sells: SellInput[] = [];
    const entries: { symbol: string; retL: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const s = series.get(symbol)!;
      const held = state.positions.get(symbol);
      if (held === undefined) {
        // No position: a sleeve whose order was refused leaves nothing behind.
        if (s.sleeve !== null) s.sleeve = null;
        continue;
      }
      const c = Number(state.close(symbol)!);
      if (s.sleeve === 'core') {
        if (c > s.peak) s.peak = c;
        const trailDropBps = (1 - c / s.peak) * 10000;
        const flipped = s.fast.value !== null && s.slow.value !== null && s.fast.value < s.slow.value;
        if (trailDropBps >= TRAIL_BPS || flipped) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          s.sleeve = null;
          s.coolUntil = state.seq + COOLDOWN_BARS;
          s.peak = 0;
        }
      } else if (s.sleeve === 'filler') {
        const moveBps = (c / s.fillEntry - 1) * 10000;
        if (moveBps >= FILLER_TP_BPS || moveBps <= -FILLER_SL_BPS || state.seq - s.fillSince >= FILLER_MAX_BARS) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          s.sleeve = null;
          fillerSymbol = null;
          lastFillerExit = state.seq;
        }
      }
    }

    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const s = series.get(symbol)!;
      if (state.positions.has(symbol) || s.sleeve !== null) continue;
      if (s.fast.value === null || s.slow.value === null || s.closes.length <= LOOKBACK_BARS) continue;
      if (state.seq < s.coolUntil) continue;
      const c = s.closes[s.closes.length - 1]!;
      const retL = (c / s.closes[s.closes.length - 1 - LOOKBACK_BARS]! - 1) * 10000;
      const win = s.closes.slice(-60);
      const rangeBps = ((Math.max(...win) - Math.min(...win)) / c) * 10000;
      const donchian = Math.max(...s.highs.slice(0, -1));
      if (rangeBps >= MIN_RANGE_BPS && c > donchian && retL >= ENTRY_RETURN_BPS) entries.push({ symbol, retL });
    }

    const orders: OrderInput[] = sells.slice(0, state.hello.caps.max_orders_per_bar);
    entries.sort((a, b) => b.retL - a.retL);
    const reserve = BigInt(FILLER_USDC) * 1_000_000n;
    let cash = state.cash - reserve;
    const perSymbol = (BigInt(CORE_FRACTION_BPS) * state.equity) / BPS;
    const byWeight = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
    for (const e of entries) {
      if (orders.length >= state.hello.caps.max_orders_per_bar) break;
      let slice = perSymbol < byWeight ? perSymbol : byWeight;
      if (cash < slice) slice = cash;
      if (slice === 0n || slice < BigInt(state.hello.fees.min_notional_quote_units)) break;
      orders.push({ side: 'buy', symbol: e.symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= slice;
      const s = series.get(e.symbol)!;
      s.peak = Number(state.close(e.symbol)!);
      s.sleeve = 'core';
    }

    if (
      fillerSymbol === null &&
      state.seq - lastFillerExit >= FILLER_GAP_BARS &&
      state.seq >= FILLER_START_SEQ &&
      state.seq % FILLER_EVERY_BARS === 0
    ) {
      let best: string | null = null;
      let bestRet = -Infinity;
      for (const { symbol } of state.hello.symbols) {
        const s = series.get(symbol);
        if (s === undefined || s.closes.length < 31 || state.positions.has(symbol) || s.sleeve !== null) continue;
        const r30 = (Number(state.close(symbol)!) / s.closes[s.closes.length - 31]! - 1) * 10000;
        if (r30 > bestRet) {
          bestRet = r30;
          best = symbol;
        }
      }
      if (best !== null && bestRet >= FILLER_MIN_RETURN_BPS) {
        const notional = BigInt(FILLER_USDC) * 1_000_000n;
        const spent = orders.filter((o) => o.side === 'buy').reduce((a, o) => a + BigInt((o as BuyInput).notional_quote_units), 0n);
        if (state.cash - spent >= notional && orders.length < state.hello.caps.max_orders_per_bar) {
          orders.push({ side: 'buy', symbol: best, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
          const s = series.get(best)!;
          s.sleeve = 'filler';
          s.fillEntry = Number(state.close(best)!);
          s.fillSince = state.seq;
          fillerSymbol = best;
        }
      }
    }
    return orders;
  },
});
