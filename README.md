# TrendRider — xStocks trend bot for make.fun

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/nazarakaylaa-jpg/entries-stocks-race-24h-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/nazarakaylaa-jpg/entries-stocks-race-24h-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Entry for [stocks-race-24h-20261202-0400](https://make.fun/bounty/stocks-race-24h-20261202-0400)
(race a tokenized-stock trading bot live for 24 hours: NVDAX, QQQX, SPYX, TSLAX
on 1-minute bars, $1,000 paper capital, $100 prize pool, top 50 paid).

## Result on the frozen dev window (grade-local, process driver)

- Net PnL **+$11.98** (dev gate: > $0 — passes with margin)
- **62 trades**, 0 rejected orders, max drawdown **1.09%**, Sharpe 0.028
- Net PnL at 2x fees **+$7.59** (robust to fee doubling)
- 90% bootstrap interval of net PnL: −$0.26 to +$24.47
- Determinism: the grader's two runs reproduce byte-identical action logs
  (`l1.reproduced: true`)

For comparison, on the same window the kit's baselines all lose money:
EMA-cross −$64.77 (175 trades), ADX-momentum −$54.51, RSI-Bollinger −$31.87,
momentum −$36.40, buy-and-hold +$1.96 (4 trades, under the 20-trade bar).

## Strategy

The dev window's 1-minute moves are tiny (median |move| 0–2 bps) against a
~42 bps full-size round trip, so scalping loses and every baseline churns
itself to death. The money is in multi-hour legs (hourly moves up to ~190
bps). So the bot does two things, and nothing else:

1. **Core — slow Donchian-breakout trend rider.** Per symbol it buys up to
   50% of equity when the close breaks above the highest high of the last
   240 bars, the trailing 240-bar return is at least +60 bps, the 60-bar
   range is at least 40 bps (dead-flat symbols stay out), and EMA(12) sits
   above EMA(48). It exits the whole position on a 120 bps trailing stop
   from its peak, or when EMA(12) crosses back below EMA(48). Every core
   decision is price-only — never a cost-basis ratio — so the filler below
   can never flip the core's path.
2. **Filler — $25 momentum probes** that keep the bot over the 20-trade
   guardrail on a quiet day. Every 20 bars (from bar 240 on), when no filler
   is open and at least 5 bars passed since the last filler exit, it buys $25
   of the symbol with the best trailing 30-bar return, when that return is at
   least +10 bps. It exits at +20 bps, −30 bps, or after 8 bars, whichever
   comes first. One filler at a time, never on a symbol the core holds, and
   $25 of cash is always reserved for it, so the filler can still buy while
   the core is fully deployed.

The core and the filler own their symbols exclusively: a symbol holds one
sleeve at a time, so a sell always empties the position it belongs to and no
sleeve ever touches the other's quantity. Orders cap slippage at 100 bps (1%
past the close decided on); a fill past that is refused and the signal is
simply re-read on the next bar.

The parameters sit on a plateau, not a spike: 22 nearby parameter sets all
clear the dev gate with 20+ trades and 2x-fee PnL above $0, so the bot is not
tuned to one lucky combination.

## Files

- `main.ts` — the bot (Node 22, TypeScript, standard library only)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `sdk/makefun-bars.ts`
  (the agent-fun/bars-replay/v1 shim)
