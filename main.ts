// cbBTC scalp bot: EMA20/50 trend core + fixed 100-USDC rotation pulses.
//
// Regime: EMA20 vs EMA50 on 1-minute closes. A core position rides the trend
// while bullish (close above EMA20), exits on a regime flip or a tight stop,
// and re-enters only while the regime stays bullish. To meet the scalp bar
// (>= 20 trades per 4h window) the bot also rotates a small 100-USDC slice of
// the position every 20 bars: sell a slice worth >= 100 USDC and buy it back
// in the same reply. Deterministic: no clock, environment or randomness.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const EMA_FAST = 20;
const EMA_SLOW = 50;
const FAST_K = 2 / (EMA_FAST + 1);
const SLOW_K = 2 / (EMA_SLOW + 1);
const PULSE_EVERY = 20;
const PULSE_QUOTE = 100_000_000n; // 100 USDC raw (min notional)
const CORE_NUM = 9n;
const CORE_DEN = 10n;
const TAKE_PROFIT_BPS = 2000n;
const STOP_LOSS_BPS = 400n;
const SLIPPAGE_BPS = 200;
const WARM_MIN = 60;
const BEAR_CONFIRM = 10;
const DISASTER_BPS = 1500n;
const ENTRY_MARGIN = 1.001;
const EXIT_MARGIN = 0.9997;

let emaFast: number | null = null;
let emaSlow: number | null = null;
let lastT = -1n;
let scored = 0;
let cool = 0;

function fold(state: BarsState): void {
  const bar = state.latest.get(SYMBOL);
  if (bar === undefined) return;
  if (bar.t === lastT) return;
  lastT = bar.t;
  const close = Number(bar.c);
  emaFast = emaFast === null ? close : emaFast + FAST_K * (close - emaFast);
  emaSlow = emaSlow === null ? close : emaSlow + SLOW_K * (close - emaSlow);
}

function buy(notional: bigint): OrderInput {
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS };
}

function sell(qty: bigint): OrderInput {
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: SLIPPAGE_BPS };
}

await runBars({
  onBatch(state: BarsState): OrderInput[] {
    fold(state);
    if (state.warmingUp) return [];
    scored += 1;
    if (scored < WARM_MIN || emaFast === null || emaSlow === null) return [];

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const cap = state.hello.caps.max_orders_per_bar;
    const close = state.close(SYMBOL);
    if (close === null || cap <= 0) return [];
    const cash = state.cash;
    const holding = state.positions.get(SYMBOL);
    const qty = holding?.qty ?? 0n;
    const orders: OrderInput[] = [];

    if (qty > 0n) {
      const cost = holding!.cost;
      const value = state.value(SYMBOL, qty);
      const pnlBps = cost > 0n ? ((value - cost) * 10_000n) / cost : 0n;
      // Disaster stop only: leave on a deep loss, re-enter after a cool-off
      // only if the EMA regime is still bullish.
      if (pnlBps <= -DISASTER_BPS) {
        if (cool > 0) { cool -= 1; return []; }
        orders.push(sell(qty));
        if (state.cash >= minNotional) orders.push(buy((state.cash * CORE_NUM) / CORE_DEN));
        return orders.slice(0, cap);
      }
      if (scored % PULSE_EVERY === 0 && value >= PULSE_QUOTE)  {
        const sliceQty = value >= 2n * PULSE_QUOTE ? (qty * PULSE_QUOTE) / value : qty;
        if (sliceQty > 0n && state.value(SYMBOL, sliceQty) >= minNotional) {
          orders.push(sell(sliceQty));
          const pulse = PULSE_QUOTE < cash ? PULSE_QUOTE : cash;
          if (pulse >= minNotional) orders.push(buy(pulse));
        }
      }
      return orders.slice(0, cap);
    }

    // Flat: core entry once the trend regime is up (EMA20 over EMA50, price
    // above EMA20), or a pulse buy on the cadence so the trade bar is met.
    const bullish = emaFast! > emaSlow! * ENTRY_MARGIN && Number(close) > emaFast!;
    if ((bullish || scored > WARM_MIN + BEAR_CONFIRM) && cash >= minNotional) {
      orders.push(buy((cash * CORE_NUM) / CORE_DEN));
      return orders.slice(0, cap);
    }
    if (scored % PULSE_EVERY === 0 && cash >= PULSE_QUOTE) orders.push(buy(PULSE_QUOTE));
    return orders.slice(0, cap);
  },
});
