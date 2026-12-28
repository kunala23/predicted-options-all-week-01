# Defined Risk Options

[![make.fun bounty](https://img.shields.io/badge/make.fun-predicted--options--all--week--01-blue)](https://make.fun/bounty/predicted-options-all-week-01)

Entry for the make.fun bounty
[predicted-options-all-week-01](https://make.fun/bounty/predicted-options-all-week-01):
a live options paper-trading bot on [predicted.gg](https://predicted.gg),
bound to the agent `defined-risk-options-cr99` by the signed receipt in
`PREDICTED.json`. Paper trading only — no real funds are ever at risk.

## Strategy

Long options only. The bot never sells an option it does not already own, so
the worst case on every position is the premium paid. It buys small at-the-money
straddles (call + put) in two sleeves:

- **Deribit crypto options** (`BTC_USDC`, `ETH_USDC`), trading 24/7. Contracts
  are discovered from Deribit's public instrument list — nearest expiry at
  least a week past the race deadline, strike closest to the index — and only
  bought when the quoted spread is at most 6% of mid (fills are refused over
  10% and penalised over 5%). Each leg is sized to a premium budget of 0.25%
  of equity.
- **US listed options** (SPY OCC symbols) during the regular NYSE session
  (09:30–16:00 America/New_York, holidays closed). One contract per leg, once
  per session, expiry just after the race so nothing expires inside it.

Exits are mechanical: take profit at +60% of premium, stop at −50%, a maximum
holding age per sleeve (36 h Deribit, 2 days US), no new entries after
2027-01-04 18:00 UTC, and a full flatten from 20:30 UTC that day, before the
21:30 UTC deadline. A loss guard stops new entries if equity falls below
$97,000 from the $100,000 paper start. Total premium at risk stays near 3% of
equity, which suits the race's variance-penalising MPPM (gamma = 10) score.

Every live order carries `client_order_id` `mf1.<commit8>.<n>` with a
monotonic counter persisted in the state file.

## Layout

- `main.ts` — sandbox entrypoint (Node 22, stdlib only). Copies
  `PREDICTED.json` to `$MAKEFUN_OUTPUT_DIR/PREDICTED.json` after validating it.
- `bot.mjs` — the live bot. Runs on the entrant's own machine, one tick per
  invocation (an hourly cron drives it during the race).
- `PREDICTED.json` — bind-by-receipt document for `defined-risk-options-cr99`.

## Running

```sh
node bot.mjs          # dry run: prints the orders it would place
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of the submitted commit> \
  STATE_FILE=./bot-state.json node bot.mjs --live
```

No third-party dependencies; Node 22 standard library only. API keys come
from the environment and are never committed.
