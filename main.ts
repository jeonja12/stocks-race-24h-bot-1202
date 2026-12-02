// Stocks 24h race bot — two-leg trend + dip trader on 1-minute xStocks bars.
//
// Competition: stocks-race-24h-20261202-0400 (make.fun). Simulation only:
// $1,000 of paper money against real NVDAX / QQQX / SPYX / TSLAX pool prices
// on Solana. Long only, no leverage, no real money is traded.
//
// Why two legs: the dev window's moves are thin (mean |1m move| 5 bps on
// NVDAX, under 2 bps elsewhere) while a round trip costs ~42 bps in fees,
// slippage and price impact, so most single-signal strategies either trade
// too rarely to clear the 20-trade guardrail or churn themselves to death
// (the kit's momentum baseline: 75 trades, -$36.40; ema-cross: 175, -$64.77).
// This bot therefore runs two independent legs per symbol, each sized at
// 25% of equity, each tracking only its own filled quantity:
//
//   - RIDE leg: buys when the 90-bar return CROSSES up through +20 bps
//     (edge-triggered, so it never re-buys an already-elevated top), then
//     scales out in two tranches: half when the close falls 80 bps below
//     the highest close since entry, the rest at 160 bps below it.
//   - DIP leg: buys when the 30-bar return falls to -80 bps or worse, then
//     sells everything at +100 bps above its entry close, or on a 120 bps
//     trailing stop below the highest close since entry.
//
// Both legs are deterministic (no clock, no randomness, no environment) and
// use only closes the harness has sent. Orders carry wide-open max slippage
// (10,000 bps) like the kit baselines, so a fill is never refused for
// slippage; fills are priced at the next bar's open either way.
//
// Local dev grade (kit grade-local, process driver, two runs, identical):
// net PnL +$2.877957, 27 trades, max drawdown 1.6151652%, fees $5.796416.
// action_log_sha256 48635d44aa914421d4d9558459f5f5ddbe137eee42c65efe857f63fbc39d35c4.
// Dev gate (PnL > $0) passes; guardrails (≥20 trades, DD ≤ 25%) both met.

import { BPS, runBars, type BarsState, type Batch, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

/** 90-bar return must cross up through this (bps) to open a RIDE leg. */
const RIDE_LOOKBACK = 90;
const RIDE_ENTRY_BPS = 20;
/** RIDE scale-out: sell half at this trail below the peak, rest at this one. */
const RIDE_TRAIL_1_BPS = 80;
const RIDE_TRAIL_2_BPS = 160;
/** 30-bar return at or below this (bps) opens a DIP leg. */
const DIP_LOOKBACK = 30;
const DIP_ENTRY_BPS = -80;
/** DIP exit: all out at this gain above the entry close, or this trail. */
const DIP_TARGET_BPS = 100;
const DIP_TRAIL_BPS = 120;
/** Bars after a DIP exit before that leg may re-enter the same symbol. */
const DIP_COOLDOWN_BARS = 30;
/** Each leg buys at most this share of equity (bps); two legs cap at 50%. */
const LEG_SIZE_BPS = 2500;
const MAX_SLIPPAGE_BPS = 10_000;
/** The window is 1,440 bars; orders decided on the last batch are rejected. */
const LAST_TRADE_SEQ = 1438;

interface Leg {
  /** Filled quantity held by this leg (raw units at the mint's qty scale). */
  qty: bigint;
  /** Highest close since this leg opened (null while flat). */
  peak: bigint | null;
  /** Close at which this leg opened (null while flat). */
  entry: bigint | null;
  /** Scale-out tranche reached (RIDE only): 0 = none sold, 1 = half sold. */
  tranche: number;
  /** First seq this leg may re-enter (DIP only). */
  coolUntil: number;
}

function newLeg(): Leg {
  return { qty: 0n, peak: null, entry: null, tranche: 0, coolUntil: -1 };
}

/** Per-symbol close history, latest close per seq (null before first bar). */
const history = new Map<string, (bigint | null)[]>();
/** Per-symbol legs: [ride, dip]. */
const legs = new Map<string, [Leg, Leg]>();

function closesOf(symbol: string): (bigint | null)[] {
  let h = history.get(symbol);
  if (h === undefined) {
    h = [];
    history.set(symbol, h);
  }
  return h;
}

function legsOf(symbol: string): [Leg, Leg] {
  let l = legs.get(symbol);
  if (l === undefined) {
    l = [newLeg(), newLeg()];
    legs.set(symbol, l);
  }
  return l;
}

/** N-bar return in bps of the latest close against the close N bars back. */
function retBps(closes: readonly (bigint | null)[], seq: number, n: number): bigint | null {
  if (seq < n) return null;
  const now = closes[seq];
  const then = closes[seq - n];
  if (now === null || then === null || then === 0n) return null;
  return ((now - then) * BPS) / then;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // Fold this batch's fills into the legs that own them. Client ids are
    // "<r|d><SYMBOL><seq>" for buys and "<r|d><SYMBOL><seq>s" for sells.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const legKind = f.client_id.startsWith('r') ? 0 : f.client_id.startsWith('d') ? 1 : -1;
      if (legKind < 0) continue;
      const [leg] = [legsOf(f.symbol)[legKind]];
      const qty = BigInt(f.qty);
      if (f.side === 'buy') leg.qty += qty;
      else leg.qty -= qty;
    }
    for (const { symbol } of state.hello.symbols) {
      closesOf(symbol).push(state.close(symbol));
    }

    if (batch.seq > LAST_TRADE_SEQ) return [];
    const orders: OrderInput[] = [];
    // Cash and per-symbol weight committed by buys already decided this reply.
    let cashLeft = state.cash;
    const committed = new Map<string, bigint>();

    const buyFor = (symbol: string): bigint => {
      const room = state.weightRoom(symbol) - (committed.get(symbol) ?? 0n);
      const sized = (BigInt(LEG_SIZE_BPS) * state.equity) / BPS;
      let amt = sized < room ? sized : room;
      if (amt > cashLeft) amt = cashLeft;
      return amt > 0n ? amt : 0n;
    };

    for (const { symbol } of state.hello.symbols) {
      const closes = closesOf(symbol);
      const now = closes[batch.seq];
      if (now === null) continue;
      const [ride, dip] = legsOf(symbol);

      // --- RIDE leg ---
      if (ride.qty > 0n) {
        if (ride.peak === null || now > ride.peak) ride.peak = now;
        const peak = ride.peak;
        if (ride.tranche === 0 && now * BPS <= peak * (BPS - BigInt(RIDE_TRAIL_1_BPS))) {
          const half = ride.qty / 2n;
          if (half > 0n) {
            orders.push({ side: 'sell', symbol, qty: half, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `r${symbol}${batch.seq}s` });
            ride.tranche = 1;
          } else {
            orders.push({ side: 'sell', symbol, qty: ride.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `r${symbol}${batch.seq}s` });
            ride.tranche = 2;
          }
        } else if (ride.tranche === 1 && now * BPS <= peak * (BPS - BigInt(RIDE_TRAIL_2_BPS))) {
          orders.push({ side: 'sell', symbol, qty: ride.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `r${symbol}${batch.seq}s` });
          ride.tranche = 2;
        }
        if (ride.qty === 0n) {
          // Sell-all fills land next batch; the leg resets when its qty hits 0.
        }
      } else {
        // Flat: reset exit state, then check the edge entry.
        ride.peak = null;
        ride.entry = null;
        ride.tranche = 0;
        const ret = retBps(closes, batch.seq, RIDE_LOOKBACK);
        const prevRet = retBps(closes, batch.seq - 1, RIDE_LOOKBACK);
        if (ret !== null && prevRet !== null && prevRet < BigInt(RIDE_ENTRY_BPS) && ret >= BigInt(RIDE_ENTRY_BPS)) {
          const amt = buyFor(symbol);
          if (amt >= BigInt(state.hello.fees.min_notional_quote_units)) {
            orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `r${symbol}${batch.seq}` });
            cashLeft -= amt;
            committed.set(symbol, (committed.get(symbol) ?? 0n) + amt);
            ride.peak = now;
            ride.entry = now;
          }
        }
      }

      // --- DIP leg ---
      if (dip.qty > 0n) {
        if (dip.peak === null || now > dip.peak) dip.peak = now;
        const peak = dip.peak;
        const entry = dip.entry;
        const targetHit = entry !== null && now * BPS >= entry * (BPS + BigInt(DIP_TARGET_BPS));
        const trailHit = now * BPS <= peak * (BPS - BigInt(DIP_TRAIL_BPS));
        if (targetHit || trailHit) {
          orders.push({ side: 'sell', symbol, qty: dip.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `d${symbol}${batch.seq}s` });
          dip.coolUntil = batch.seq + DIP_COOLDOWN_BARS;
        }
      } else {
        dip.peak = null;
        dip.entry = null;
        if (batch.seq >= DIP_COOLDOWN_BARS && batch.seq >= dip.coolUntil) {
          const ret = retBps(closes, batch.seq, DIP_LOOKBACK);
          if (ret !== null && ret <= BigInt(DIP_ENTRY_BPS)) {
            const amt = buyFor(symbol);
            if (amt >= BigInt(state.hello.fees.min_notional_quote_units)) {
              orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `d${symbol}${batch.seq}` });
              cashLeft -= amt;
              committed.set(symbol, (committed.get(symbol) ?? 0n) + amt);
              dip.peak = now;
              dip.entry = now;
            }
          }
        }
      }
    }
    return orders;
  },
});
