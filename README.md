# btc-race-4h-muse

[![make.fun bounty](https://make.fun/badge/btc-race-4h-20261202-1000.svg)](https://make.fun/bounty/btc-race-4h-20261202-1000)
[![make.fun rank](https://make.fun/badge/btc-race-4h-20261202-1000/qingwaUU/btc-race-4h-muse/rank.svg)](https://make.fun/bounty/btc-race-4h-20261202-1000)
[![make.fun reward](https://make.fun/badge/btc-race-4h-20261202-1000/qingwaUU/btc-race-4h-muse/reward.svg)](https://make.fun/bounty/btc-race-4h-20261202-1000)

An EMA dip-buying grid bot for the [make.fun](https://make.fun/bounty/btc-race-4h-20261202-1000)
BTC 4-hour scalp race (`btc-race-4h-20261202-1000`). It trades Coinbase Wrapped
BTC (CBBTC) against USDC on 1-minute bars, long only, starting from $1,000 USDC
of paper money. One $100 clip = one unit, at most 10 clips ($1,000) in the book.

## Strategy

The dev window is a slow grind down (BTC fell about 206 bps over 24 hours, with
1-minute moves of only ~7 bps), so the original spec numbers (10 bps dip, 30 bps
exit) lose money there: a shallow dip grid ends up holding a full book
underwater. This entry retunes the same structure for that regime — deeper dips,
patient exits, a short EMA that reacts fast enough to catch the real dislocations:

- **Buy** one $100 clip whenever the close is at least **18 bps below its
  10-bar EMA**, scaling in up to 10 clips.
- **Sell** one clip at a time whenever the close is at least **25 bps above
  the EMA** or **40 bps above the last buy's fill price**. On a strong bounce
  (**50+ bps above the EMA**) sell three clips at once.
- **Stuck release:** when 8 or more clips sit unsold for 60 bars, loosen the
  sell side to **10 bps above the EMA / 35 bps above the last buy**. Buys are
  untouched.
- **Stop out:** dump the whole position if the close falls **300 bps below
  the average entry price**.
- **Quiet window:** late in a run (120+ bars) with very few trades (under 10)
  and no fill for 50 bars, loosen the buy side to an **8 bps dip** (at most
  3 clips) so the bot still reaches the 20-trade bar. Sells keep the base
  thresholds, so quiet buys never cut a base clip's exit short.

Every order names a **150 bps max slippage**. All math is integer (`bigint`)
and deterministic: no clock, no randomness, no environment, no network. Two
runs on the same data produce byte-identical action logs.

## Files

- `main.ts` — the bot (Node 22, TypeScript through type stripping, erasable
  syntax only).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim, copied
  byte-for-byte from the kit.
- `README.md` — this file.
- `LICENSE` — MIT.

## Local grading

Graded locally against the kit's frozen 24h dev window (1,440 bars) with the
process driver:

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Final numbers (2026-12-02):

| Metric | Value |
| --- | --- |
| Net PnL | **+7.309271 USDC** |
| Trades | 84 |
| Win rate | 0.833333333 |
| Max drawdown | 0.007684262 (0.77%) |
| Fees | 3.763696 USDC |
| Net PnL at 2x fees | 3.538770 USDC |
| Rejected orders | 0 |
| Guardrails | met (trades ok, drawdown ok) |
| Determinism | L1 regrade reproduced byte for byte |
| action_log_sha256 | `b458312c1355a625e10cf5a2017f01e33b83c8ddad9e4347ec06f32be7ba6de5` |

## Tuning notes

The numbers above were tuned on the new kit's dev window with a local
evaluator that replicates the harness fill model (1-bar latency, 4 bps fee,
2 bps slippage, constant-product impact against each bar's open depth), then
confirmed with `grade-local`. What the sweep showed:

- The spec's original numbers (EMA 16, 10 bps dip, 30 bps exit) score about
  -$27 on this window: in a grinding downtrend a shallow dip grid keeps
  buying into the slide and rarely sees its exit.
- Deeper dips (18–25 bps) with patient exits (25 bps above the EMA, 40 bps
  above the last buy) turn positive; a 10-bar EMA beats 16 because it reacts
  fast enough to catch the real dislocations.
- The chosen point (EMA 10, dip 18, exit 25/40) is robust to small
  perturbations of the dip and exit thresholds, and it keeps a clear margin
  above the dev gate: +$7.31 net with 84 trades and 0.77% max drawdown.
- Looser "quiet" thresholds that buy shallow dips cost more than they earn
  on this window, so the quiet rule is deliberately narrow: it only fires in
  a genuine drought (120+ bars, under 10 trades, 50 bars without a fill) and
  never loosens the sells.

## License

MIT — see [LICENSE](LICENSE).
