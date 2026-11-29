# btc-scalp-race

[![btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/Nadanese93/btc-scalp-race/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/Nadanese93/btc-scalp-race/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

Mean-reversion grid scalp bot for the BTC scalp race
(`btc-race-4h-20261129-1500`): it trades Coinbase Wrapped BTC (cbBTC) against
USDC on 1-minute bars, starting from $1,000 of paper money.

## Strategy

- **Core ($700):** bought on the first dip of 5+ bps below the 20-bar mean,
  or forced by bar 60, so the bot harvests BTC's slow drift instead of
  sitting in cash.
- **Grid scalp:** a moving anchor at the last fill price. Sell a $300
  tranche when the close rises one adaptive spacing above the anchor, buy it
  back 0.7 spacings below it. Spacing is 2x the 20-bar close stdev, floored
  at 10 bps and capped at 22 bps. Anchoring on the executed price (not the
  decision close) matters: a close that spikes to trigger a leg usually
  fills lower at the next open. In a downtrend, dip-buys need a real dip
  (15+ bps below the 20-bar mean) instead of any dip off the anchor, and a
  momentum guard blocks buys while the 5-bar return is under -25 bps.
  A 50+ bps fall below the anchor allows one $100 average-down buy.
- **Cash reserve:** the position is capped at $800, never the full $1,000,
  so $200 stays dry. A bot that fills to the max on the first bars of a
  crash sits cashless through the whole fall (dev bars 1011–1275: zero
  trades without the reserve); the reserve funds the deep-reset buys that
  keep the grid alive exactly when the market moves most.
- **Trend filter:** grid buys only fire while the close holds above the
  60-bar mean — no catching falling knives.
- **Crash ladder:** in a downtrend, buy $100 rungs at deep dips (-30 / -45 /
  -60 bps vs the 20-bar mean) and sell the ladder back when the close
  recovers to the 20-bar mean.
- **Small tranches:** every leg is sent as $100 orders. A $100 fill pays
  ~1.6 bps of price impact vs ~16 bps for a full-size $1,000 fill, so a
  round trip costs ~15 bps instead of ~43 bps.
- **No stop-loss:** in the dev window every sharp fall recovered within
  hours; a tight stop only locks in the bottom. Drawdown stays small
  because tranches are small and the position is capped at $1,000.

## Run

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

Node 22, standard library only. The protocol shim in `vendor/` is a
byte-for-byte copy of the kit's `sdk/makefun-bars.ts`. Deterministic: every
decision is a pure function of the bars seen so far — no clock, no network,
no files, no randomness.

## License

MIT — see [LICENSE](LICENSE).
