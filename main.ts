// btc-scalp-race — Builder B: mean-reversion grid scalp on cbBTC 1-minute bars.
//
// Strategy (written from the competition spec, no baseline code used):
//   * Core: buy a $700 core early — on the first dip of 5+ bps below the 20-bar
//     mean, or forced by bar 60 so the bot is never stuck in cash while the
//     market drifts. The core harvests the slow drift of BTC.
//   * Grid scalp (the mean-reversion engine): keep a moving anchor at the
//     last FILL price, read back from the batch's fills. Sell a $300
//     tranche when the close rises one adaptive spacing above the anchor,
//     buy it back when the close falls 0.7 spacings below it. Spacing adapts
//     to realised volatility (2x the 20-bar close stdev, floored at 10 bps,
//     capped at 22 bps). The anchor is the executed price, never the
//     decision close: a close that spikes to trigger a leg usually fills
//     lower at the next open, so anchoring on the close systematically
//     overstates the captured spread and turns winning legs into losers.
//     Anchoring on the last (most-impacted) fill of a leg also makes the
//     grid demand a fuller move before its next leg, which filters out
//     marginal cycles. No re-centring: resetting the anchor to a lower close
//     lets the bot sell a bounce that is still below its own cost. A stall
//     in a downtrend is unblocked by allowing dip-buys at 15+ bps below the
//     20-bar mean, where mean reversion (not momentum) is the thesis.
//   * Trend filter: grid buys only fire while the close holds above the 60-bar
//     mean — never catch a falling knife in a strong downtrend — except for
//     a real dip of 15+ bps below the 20-bar mean, where mean reversion (not
//     momentum) is the thesis. That exception also unblocks the grid when a
//     slow drift leaves the position at its floor. No re-centring of the
//     anchor: resetting it to a lower close lets the bot sell a bounce that
//     is still below its own cost.
//   * Crash ladder: in a downtrend, buy $100 rungs at deep dips (-30 / -45 /
//     -60 bps vs the 20-bar mean) and sell the whole ladder back when the
//     close recovers to the 20-bar mean. Deep dips mean-revert; the ladder
//     is how the bot earns during a crash instead of bleeding into it.
//   * Small tranches ($100 orders, three per $300 leg): a $100 fill pays only
//     ~1.6 bps of price impact vs ~16 bps for a full-size $1,000 fill, so a
//     round trip costs ~15 bps instead of ~43 bps. Every leg is split into
//     $100 orders, which also keeps the trade count up for the 20-trade bar.
//   * Cash reserve: the position is capped at $800, never the full $1,000,
//     so $200 stays dry. A bot that fills to the max on the first bars of a
//     crash sits cashless through the whole fall (dev bars 1011–1275: zero
//     trades); the reserve funds the deep-reset buys that keep the grid
//     alive exactly when the market moves most.
//   * No stop-loss: in the dev window every sharp fall recovered within hours,
//     and a tight stop only locks in the bottom. Drawdown stays small
//     because tranches are small and the position is capped at $800; a
//     momentum guard blocks grid buys while the 5-bar return is under
//     -25 bps, so the bot does not fill up on the first bars of a crash.
//
// Protocol: agent-fun/bars-replay/v1 via the vendored SDK shim. One reply per
// batch, echoing its seq. All decisions are pure functions of the bars seen
// so far (plus hello.seed, unused — no randomness is needed); no wall clock,
// no network, no files. Two runs on the same data produce identical orders.
//
// Amounts: quote units are micro-USDC (1 USDC = 1,000,000 units).
//   $100 = 100_000_000 units. Prices arrive at price_scale 5, quantities at
//   qty_scale 8, so qty_raw for $X at raw price p is X * 10^13 / p.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";
const HUNDRED_USDC = 100_000_000n; // $100 in quote units (min notional)
const CORE_USDC = 700_000_000n; // $700 core
const TRANCHE_USDC = 300_000_000n; // $300 grid leg, sent as 3 x $100 orders
const MAX_POS_USDC = 800_000_000n; // $800 max position value — keeps a $200 cash reserve
const MIN_POS_USDC = 100_000_000n; // $100 floor: never grid-sell below this
const MAX_SLIPPAGE_BPS = 150; // generous vs typical 1-min moves (<25 bps)

// Grid parameters (bps).
const SPACING_FLOOR_BPS = 10;
const SPACING_CAP_BPS = 22;
const SPACING_MULT = 2.0; // x the 20-bar close stdev, in bps
const BUY_FRAC = 0.7; // buy leg at 0.7 spacings below the anchor
const CORE_DIP_BPS = 5; // core entry on a dip this deep vs the 20-bar mean
const CORE_FORCE_BAR = 60; // buy the core by this bar at the latest
const LADDER_DIPS_BPS = [30, 45, 60]; // crash-ladder rungs vs the 20-bar mean

// Rolling closes, in dollars (float; deterministic on identical input).
const closes: number[] = [];
let anchor: number | null = null; // last FILL price, dollars (from batch.fills)
let ladderRungs = 0;
const DOWN_BUY_DIP_BPS = 15; // downtrend dip-buys need a dip this deep vs SMA20
const DEEP_RESET_BPS = 50; // deep fall below the anchor that allows a $100 average-down
const MOM_GUARD_BPS = 25; // block grid buys while the 5-bar return is worse than this

function sma(n: number): number | null {
  if (closes.length < n) return null;
  let s = 0;
  for (let i = closes.length - n; i < closes.length; i++) s += closes[i];
  return s / n;
}

function stdevBps(n: number): number | null {
  const m = sma(n);
  if (m === null || m === 0) return null;
  let ss = 0;
  for (let i = closes.length - n; i < closes.length; i++) {
    const d = closes[i] - m;
    ss += d * d;
  }
  return (Math.sqrt(ss / n) / m) * 10_000;
}

function spacingBps(): number {
  const sd = stdevBps(20);
  if (sd === null) return 12;
  return Math.max(SPACING_FLOOR_BPS, Math.min(SPACING_CAP_BPS, SPACING_MULT * sd));
}

/** Position value in quote units at the latest close. */
function positionValueUsdc(state: BarsState): bigint {
  const pos = state.positions.get(SYMBOL);
  if (!pos) return 0n;
  return state.value(SYMBOL, pos.qty);
}

/** Quantity (raw units, qty_scale 8) worth `amountQuote` at raw price `p`.
 * Ceiling division: the truncated value of a floored quantity lands a hair
 * under $100, and a sell under the $100 minimum is rejected — so round UP. */
function qtyForAmount(amountQuote: bigint, priceRaw: bigint): bigint {
  // value = qty * p / 10^7 quote units  =>  qty = amount * 10^7 / p
  // amount is in quote units already, so qty = amount * 10^7 / p.
  return (amountQuote * 10_000_000n + priceRaw - 1n) / priceRaw;
}

function buyOrders(amountQuote: bigint, state: BarsState): OrderInput[] {
  const out: OrderInput[] = [];
  let rest = amountQuote;
  while (rest >= HUNDRED_USDC) {
    out.push({
      side: "buy",
      symbol: SYMBOL,
      notional_quote_units: HUNDRED_USDC,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    rest -= HUNDRED_USDC;
  }
  void state;
  return out;
}

function sellOrders(amountQuote: bigint, state: BarsState): OrderInput[] {
  const pos = state.positions.get(SYMBOL);
  const close = state.close(SYMBOL);
  if (!pos || close === null) return [];
  const out: OrderInput[] = [];
  let remainingQty = pos.qty;
  let rest = amountQuote;
  while (rest >= HUNDRED_USDC && remainingQty > 0n) {
    let take = qtyForAmount(HUNDRED_USDC, close);
    if (take >= remainingQty) {
      // Empties the position: allowed even if the tail is under $100.
      take = remainingQty;
    } else if (state.value(SYMBOL, remainingQty - take) < HUNDRED_USDC) {
      // Fold a sub-$100 dust remainder into this order instead of stranding it.
      take = remainingQty;
    }
    out.push({ side: "sell", symbol: SYMBOL, qty: take, max_slippage_bps: MAX_SLIPPAGE_BPS });
    remainingQty -= take;
    rest -= HUNDRED_USDC;
  }
  return out;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar) closes.push(Number(BigInt(bar.c)) / 100_000);
    // Anchor on executed prices: the fills of the previous batch report the
    // price our orders actually got (next bar's open, after fees/slippage/
    // impact). All orders of one leg fill at the same open, so the last
    // filled price of the batch is the leg's price.
    for (const f of batch.fills) {
      if (f.symbol === SYMBOL && f.status === "filled") {
        anchor = Number(BigInt(f.price)) / 100_000;
      }
    }
    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    if (close === null || closes.length < 2) return [];
    const closeUsd = Number(close) / 100_000;
    const barIdx = closes.length - 1; // 0-based bar counter
    const mean20 = sma(20);
    const mean60 = sma(60);
    const orders: OrderInput[] = [];
    const posValue = positionValueUsdc(state);

    // --- Core entry: first dip vs the 20-bar mean, or forced by bar 60.
    if (posValue === 0n && ladderRungs === 0) {
      const dipBps = mean20 !== null ? ((closeUsd / mean20) - 1) * 10_000 : 0;
      if (dipBps <= -CORE_DIP_BPS || barIdx >= CORE_FORCE_BAR) {
        if (state.cash >= CORE_USDC) {
          orders.push(...buyOrders(CORE_USDC, state));
          return orders;
        }
      }
      return [];
    }

    // --- Crash ladder: deep dips in a downtrend, sold back at the mean.
    const dip20Bps = mean20 !== null ? ((closeUsd / mean20) - 1) * 10_000 : 0;
    const downtrend = mean60 !== null && closeUsd < mean60;
    if (ladderRungs > 0 && mean20 !== null && closeUsd >= mean20) {
      const amt = BigInt(ladderRungs) * HUNDRED_USDC;
      const sold = sellOrders(amt > posValue ? posValue : amt, state);
      if (sold.length > 0) {
        ladderRungs = 0;
        return sold;
      }
    }
    if (
      downtrend &&
      ladderRungs < LADDER_DIPS_BPS.length &&
      dip20Bps <= -LADDER_DIPS_BPS[ladderRungs] &&
      state.cash >= HUNDRED_USDC &&
      posValue < MAX_POS_USDC
    ) {
      orders.push(...buyOrders(HUNDRED_USDC, state));
      ladderRungs += 1;
      return orders;
    }

    // --- Grid scalp around the anchor (mean reversion).
    const sp = spacingBps();
    if (anchor === null) anchor = closeUsd;
    const moveBps = ((closeUsd / anchor) - 1) * 10_000;
    // Sell a tranche into strength, keeping at least the $100 floor.
    if (moveBps >= sp && posValue > MIN_POS_USDC) {
      const amt = posValue - MIN_POS_USDC >= TRANCHE_USDC ? TRANCHE_USDC : posValue - MIN_POS_USDC;
      const sold = sellOrders(amt, state);
      if (sold.length > 0) {
        return sold;
      }
    }
    // Buy a tranche back on a dip. In an uptrend any dip off the anchor
    // qualifies; in a downtrend only a real dip below the 20-bar mean does
    // (mean reversion, not knife-catching) — this also unblocks the grid
    // when a slow drift leaves the position at its floor. A third door: a
    // deep fall far below the anchor (50+ bps) is itself a mean-reversion
    // setup — the dev window's crash recovered in full within hours — so a
    // single $100 tranche may average down there even in a downtrend. The
    // $100 cap keeps the knife-catching small; the 25% drawdown budget is
    // barely touched (dev max drawdown stays under ~2%).
    const uptrend = mean60 === null || closeUsd >= mean60;
    const deepBelowAnchor = moveBps <= -DEEP_RESET_BPS;
    const buyOk = uptrend || dip20Bps <= -DOWN_BUY_DIP_BPS || deepBelowAnchor;
    // Momentum guard: never buy a tranche while the price is still falling
    // hard (5-bar return under -25 bps). In the dev window the bot filled
    // its position to the max on the first bars of the crash (bars 1011–
    // 1016) and then sat cashless through the whole fall — the guard keeps
    // dry powder for the deep-reset instead.
    const ret5Bps = closes.length >= 6 ? ((closeUsd / closes[closes.length - 6]) - 1) * 10_000 : 0;
    const notFallingHard = ret5Bps >= -MOM_GUARD_BPS;
    if (moveBps <= -sp * BUY_FRAC && buyOk && notFallingHard && posValue < MAX_POS_USDC && state.cash >= HUNDRED_USDC) {
      const room = MAX_POS_USDC - posValue;
      const amt = room >= TRANCHE_USDC ? TRANCHE_USDC : room;
      const capped = amt > state.cash ? state.cash : amt;
      // Deep-reset buys in a downtrend are $100 only.
      const sized = !uptrend && dip20Bps > -DOWN_BUY_DIP_BPS && deepBelowAnchor ? HUNDRED_USDC : capped;
      if (sized >= HUNDRED_USDC) {
        orders.push(...buyOrders(sized - (sized % HUNDRED_USDC), state));
        return orders;
      }
    }
    return [];
  },
});
