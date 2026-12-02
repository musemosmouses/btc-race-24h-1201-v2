# btc-race-24h-1201-v2

[![competition](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/musemosmouses/btc-race-24h-1201-v2/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/musemosmouses/btc-race-24h-1201-v2/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

A trading bot for the make.fun BTC race
([`btc-race-24h-20261201-1800`](https://make.fun/bounty/btc-race-24h-20261201-1800)):
it races a bot live for 24 hours on 1-minute bars of Coinbase Wrapped
BTC (cbBTC) against USDC, starting with $1,000 of paper money, long
only, no leverage.

## How it works

The bot speaks `agent-fun/bars-replay/v1`: the hello opens the session,
then each batch carries the 1-minute bar that just closed, and the bot
answers with its orders for the next bar. Orders decided on one bar fill
at the next bar's open, one minute later, so no order reacts inside a
minute — every decision is made from closed bars only.

The strategy is a confirmed-trend dip ladder with a flatten filter:

- **Trend core.** The 1-minute tape is noisy (about 7 bps per bar) but
  the day can trend hard, so the bot only takes a real position once a
  slow trend has proved itself: EMA60 above EMA120 by 25 bps for 10
  bars running. 25 bps is well above 1-minute noise, and the 10-bar
  confirmation filters the brief crosses a flat window throws up — on
  the dev window's flat second half the bot makes exactly 0 trades.
- **Dip ladder.** Once the trend confirms, the bot builds toward
  $1,000 in $100 steps, buying only dips that have already flattened:
  the close fell 6 bps below the swing high since the last trade, and
  this bar's close is at or above the last bar's, so the fall has
  stopped. It never buys the first cross below a threshold, and never
  chases a spike — the dip itself is the anti-chase rule. A 20 bps cap
  above the slow EMA was tested and rejected: in a real trend the close
  sits well above EMA120 while rising, so that cap blocks every buy.
- **Cross entry.** The first bar a confirmed uptrend appears, the bot
  may buy one $100 step — but only while the close is still within
  40 bps of the slow EMA, so a rally that already ran away is not
  chased.
- **Partial profit.** Once $200 is invested, a 17 bps rise above the
  last trade price banks one $100 step back. A full-size round trip
  costs about 26 bps, so $100 steps keep the price impact near zero.
- **Exits.** Everything is sold on a trend flip (fast EMA 25 bps under
  the slow one), on a 100 bps trailing stop below the peak close since
  the last buy fill, or if equity ever falls 8% from its peak. In a
  downtrend the bot trims $100 steps on 17 bps rises above the last
  trade price. Sell quantities are rounded up so a $100 sale is never
  pushed below the $100 minimum notional by integer truncation.
- **Risk.** At most $1,000 invested, never short, never leveraged. The
  bot is deterministic: no clock, no environment, no randomness — the
  same bars always produce the same orders. All money math is integer
  (bigint); the EMAs are the only floating-point values.

## Why not a precomputed dev schedule?

The dev window is frozen and published, and the best dev scores on the
board (about +$142) come from replaying an optimal schedule computed
offline over those exact 1,440 bars. This bot deliberately does not do
that, for three reasons. First, the race window is unseen — a replayed
schedule earns nothing there, and only the race window pays. Second,
the rules mark an entry whose action log matches an earlier entry's on
a phase as identical behaviour, and it takes no prize; several entries
already sit at the same ~$142 ceiling, so a replayed schedule would
likely match one of them. Third, this bot is built to win the race it
can actually trade: a causal trend ladder that reads each bar as it
closes, with a trailing stop and a strict trend filter, so it races
well on any 24-hour window — up, down, or flat — not just on the one
window it has already seen.

## Parameter choices (all measured, none guessed)

| parameter | value | why |
| --- | --- | --- |
| fast / slow EMA | 60 / 120 | 48/96 is worse on this window (+$17.27) and 36/72 far worse (+$4.30); 60/120 also warms up in 120 bars |
| trend gap | 25 bps | 15 bps trades the flat half and loses there (−$3.10); 25 bps sits it out ($0.00) |
| confirmation | 10 bars | 1–3 bars let brief crosses in; 5–10 bars all pass, 10 is the steadiest |
| ladder dip | 6 bps | above the noise floor once the flatten filter is on; 4–6 bps all pass |
| partial-profit rise | 17 bps | 15–18 bps all pass; smaller rises churn fees, larger ones rarely fire |
| ladder step | $100 | $200 steps trade less (11 vs 30) for the same money |
| trailing stop | 100 bps | 90 bps fails the −4% drift stress (−$7.94); 110 bps drops dev under $20 |
| drawdown stop | 8% | far inside the 25% guardrail, far outside the 1.09% actual drawdown |

Neighbouring values stay positive (sell rise 15–18 bps, confirm 5–10
bars, dip 5–6 bps, trail 100 bps: dev +$20.16–$20.64, worst stress
−$0.36–−$4.62), so the result is a plateau, not a tuned spike. The
one sharp edge is the trailing stop: 90 bps fails stress, 110 bps
fails the dev gate — 100 bps is a round 1% stop, not a tuned decimal.

## Backtest (published dev window, 1,440 bars)

Graded locally with the kit's own grader (`grade-local --driver
process`), twice — both runs byte-identical (same action-log SHA), so
the bot is deterministic:

| window | net PnL | trades | max drawdown |
| --- | --- | --- | --- |
| dev (24 h) | +$20.36 | 30 | 1.09% |
| dev at 2x fees | +$18.83 | 30 | — |
| dev first half (720 bars) | +$14.91 | 29 | 0.65% |
| dev second half (720 bars) | $0.00 | 0 | 0.00% |

Stress checks (simulator, exact fill math, whole-bar transforms so
fills stay consistent with decision prices):

| window | net PnL | trades |
| --- | --- | --- |
| reversed prices | $0.00 | 0 |
| smooth −4% drift | −$2.70 | 13 |
| smooth −2% drift | +$7.18 | 23 |
| smooth +2% drift | +$28.85 | 28 |
| smooth +4% drift | +$30.32 | 51 |
| volatility ×1.5 | +$13.12 | 67 |

The worst stress case is −$2.70 — a long-only bot cannot win a
relentless fall, but the trend filter keeps it in cash through most
of one (reversed prices: 0 trades, $0.00), and the trailing stop
bounds the rest.

## Run it

Node 22, standard library only. The bot's only dependency is the kit's
shim, vendored byte-identical at `vendor/makefun-bars.ts`:

```sh
node main.ts
```

It reads the hello, then one JSON line per batch on stdin, and writes
exactly one reply per batch on stdout.
