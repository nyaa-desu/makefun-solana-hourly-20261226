# Slow Momentum, Cash Gate — Hourly Solana Bot

[![make.fun · u-anhtan7d123-hourly-solana-trading-bb48c7e2](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/nyaa-desu/makefun-solana-hourly-20261226/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/nyaa-desu/makefun-solana-hourly-20261226/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)

A deterministic TypeScript bot for the make.fun bars-replay/v1 hourly Solana
competition (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF). The grader runs
`node main.ts`; `vendor/makefun-bars.ts` is the house SDK shim, copied
byte-identical from the kit.

## Strategy

Mostly cash, by design:

- **Slow momentum ranking** every 12 scored bars: score = 60% of the 48-bar
  return + 40% of the 24-bar return, in exact integer bps (legs shorten
  adaptively when the window has less history, e.g. a 72-bar final with no
  warm-up; warm-up bars count as history when present).
- **Breadth cash gate**: invest only when at least 4 of 7 symbols have
  positive slow momentum; otherwise hold cash (exiting any positions).
- **Small capped positions**: at most 3 symbols, each buy capped at 15% of
  equity (gross ≲ 45%), and only symbols whose momentum clears 50 bps —
  enough to cover round-trip fees/slippage with margin. Sells go first;
  buys follow next batch once proceeds land.
- **Guardrail heartbeat**: the final window is 72 bars with a minimum of 8
  trades. If filled trades fall behind pace (~1 per 6 scored bars), a small
  2%-of-equity probe round-trip (buy a liquid symbol such as WETH/SOL, sell
  3 bars later) tops the count up without dominating PnL.

No clock, no randomness, no network, no file writes: two runs produce
byte-identical action logs.

## Backtest (dev window, honest numbers)

`grade-local --driver process` on the kit dev window (136 hourly bars,
$10,000 capital):

| bot | net PnL (USDC) | trades | max drawdown | exposure |
| --- | ---: | ---: | ---: | ---: |
| this entry | **-86.65** | 24 | 0.94% | 8.2% |
| buy-and-hold baseline | -869.34 | 7 | 10.92% | 99.3% |

Delta vs buy-and-hold: **+782.69 USDC** on the dev window. The dev window is
a down market, so this mostly says the cash gate avoided the drawdown; it is
not evidence the bot beats buy-and-hold in a rising final window, where its
~45% gross cap will lag a fully invested baseline. Fees were 15.10 USDC
(at 2x fees, net PnL would be -101.65 USDC). Guardrails met (trades,
drawdown). The local grader's L1 regrade reproduced the action log byte for
byte.
