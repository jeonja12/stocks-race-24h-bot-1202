[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/jeonja12/stocks-race-24h-bot-1202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/jeonja12/stocks-race-24h-bot-1202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

# Stocks 24h race bot — two-leg trend + dip trader

Entry for make.fun competition **stocks-race-24h-20261202-0400**
("Race a tokenized stock trading bot live for 24 hours"). Simulation only:
the bot trades $1,000 of paper money against real NVDAX / QQQX / SPYX /
TSLAX pool prices on Solana. No real money is traded.

## Strategy

On 1-minute bars, the dev window's moves are thin (mean |1m move| about
5 bps on NVDAX, under 2 bps on the other three) while a round trip costs
~42 bps in fees, slippage and price impact. Single-signal strategies either
trade too rarely to clear the 20-trade guardrail or churn themselves to
death — the kit's momentum baseline makes 75 trades for -$36.40 on the dev
window, ema-cross 175 trades for -$64.77. This bot therefore runs two
independent legs per symbol, each sized at 25% of equity, each tracking
only its own filled quantity:

- **RIDE leg:** buys when the 90-bar return **crosses up through +20 bps**
  (edge-triggered, so it never re-buys an already-elevated top), then scales
  out in two tranches: half when the close falls **80 bps** below the
  highest close since entry, the rest at **160 bps** below it.
- **DIP leg:** buys when the 30-bar return falls to **-80 bps** or worse,
  then sells everything at **+100 bps** above its entry close, or on a
  **120 bps** trailing stop below the highest close since entry (30-bar
  cooldown after an exit).

Both legs are deterministic (no clock, no randomness, no environment) and
use only closes the harness has sent.

## Local dev grade

Kit `grade-local`, process driver, on the frozen 24h dev window
(verified twice, identical metrics both runs):

- Net PnL: **+$2.88** (dev gate: > $0 — passes)
- Trades: **27** (guardrail: ≥ 20)
- Max drawdown: **1.62%** (guardrail: ≤ 25%)
- Fees: $5.80
