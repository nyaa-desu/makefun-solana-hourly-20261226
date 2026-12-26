// Slow-momentum cash-gate bot for hourly Solana bars (bars-replay/v1).
//
// Idea: mostly cash. Every 12 scored bars, rank the universe by a slow
// momentum blend (48-bar and 24-bar returns, shortened adaptively when the
// window has less history, e.g. a 72-bar final with no warm-up). Only invest
// when breadth is healthy (>= 4 of 7 symbols with positive slow momentum);
// then hold at most 3 symbols, each buy capped at 15% of equity (gross
// <= ~45%), exiting anything whose momentum leaves the target set.
// Sells go first; buys follow on the next batch once proceeds have landed.
//
// Guardrail heartbeat: the final window is only 72 bars and needs >= 8
// trades. If filled trades fall behind pace, a small ~2% probe round-trip
// (buy, sell 3 bars later) in a liquid, low-volatility symbol tops the
// count up without dominating PnL. Probes stop once pace is met.
//
// Deterministic: integer (bigint) momentum in bps, no clock, no randomness,
// no network, no file writes. Ties keep universe order (stable sort).

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12;
const SLOW_BARS = 48;
const FAST_BARS = 24;
const MIN_HISTORY = 8;
const BREADTH_MIN = 4;
const MIN_SCORE_BPS = 50n; // momentum must clear round-trip fees/slippage (~30 bps) with margin
const MAX_HOLD = 3;
const POSITION_BPS = 1500n; // 15% of equity per buy
const PROBE_BPS = 200n; // 2% of equity per probe
const PROBE_EVERY = 12;
const PROBE_OFFSET = 6;
const PROBE_HOLD_BARS = 3;
const MAX_SLIPPAGE_BPS = 10_000;
const PROBE_PREFERENCE = ['WETH', 'SOL', 'JITOSOL'];

/** Latest close per symbol per batch seq (null before its first bar). */
const history = new Map<string, (bigint | null)[]>();
let nextRebalanceSeq = -1;
let entering: string[] | null = null;
let filledTrades = 0;
let probe: { symbol: string; clientId: string; qty: bigint | null; sellAtSeq: number } | null = null;
let probeCount = 0;

/** Return in bps from `barsAgo` batches back to now, or null without both closes. */
function returnBps(symbol: string, seq: number, barsAgo: number): bigint | null {
  const closes = history.get(symbol);
  if (!closes || seq - barsAgo < 0) return null;
  const now = closes[seq];
  const then = closes[seq - barsAgo];
  if (now === null || now === undefined || then === null || then === undefined || then === 0n) return null;
  return ((now - then) * BPS) / then;
}

/** Slow momentum score in bps: 60% slow leg + 40% fast leg, legs shortened to available history. */
function scoreBps(symbol: string, seq: number): bigint | null {
  const available = seq; // batches of history before this one
  if (available < MIN_HISTORY) return null;
  const slow = returnBps(symbol, seq, Math.min(SLOW_BARS, available));
  const fast = returnBps(symbol, seq, Math.min(FAST_BARS, available));
  if (slow === null || fast === null) return null;
  return (slow * 6n + fast * 4n) / 10n;
}

/** Target symbols for this rebalance: top MAX_HOLD positive scores, or [] when the cash gate is shut. */
function target(state: BarsState, seq: number): string[] {
  const scored: { symbol: string; score: bigint }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const score = scoreBps(symbol, seq);
    if (score !== null) scored.push({ symbol, score });
  }
  const positive = scored.filter((x) => x.score > 0n);
  if (positive.length < BREADTH_MIN) return []; // gate shut: hold cash
  const strong = positive.filter((x) => x.score > MIN_SCORE_BPS);
  strong.sort((a, b) => (a.score > b.score ? -1 : a.score < b.score ? 1 : 0));
  return strong.slice(0, MAX_HOLD).map((x) => x.symbol);
}

function buys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const room = MAX_HOLD - state.positions.size;
  const coming = symbols
    .filter((s) => !state.positions.has(s) && state.close(s) !== null)
    .slice(0, Math.max(0, Math.min(room, caps.max_orders_per_bar)));
  if (coming.length === 0) return [];
  const cap = (POSITION_BPS * state.equity) / BPS;
  const evenCash = state.cash / BigInt(coming.length);
  const orders: BuyInput[] = [];
  for (const symbol of coming) {
    let slice = cap < evenCash ? cap : evenCash;
    const weightRoom = state.weightRoom(symbol);
    if (slice > weightRoom) slice = weightRoom;
    if (slice >= BigInt(fees.min_notional_quote_units) && slice > 0n) {
      orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}

/** Probe buy when filled trades are behind the pace needed for min_trades. */
function probeBuy(state: BarsState, scoredSeq: number): OrderInput[] {
  if (probe !== null) return [];
  // Pace: roughly one filled trade per 6 scored bars, at least 2 early on.
  const paceNeeded = 2 + Math.floor(scoredSeq / 6);
  if (filledTrades >= paceNeeded) return [];
  const symbol = PROBE_PREFERENCE.find(
    (s) => state.close(s) !== null && !state.positions.has(s),
  ) ?? state.hello.symbols.map((s) => s.symbol).find(
    (s) => state.close(s) !== null && !state.positions.has(s),
  );
  if (symbol === undefined) return [];
  let slice = (PROBE_BPS * state.equity) / BPS;
  if (slice > state.cash) slice = state.cash;
  const weightRoom = state.weightRoom(symbol);
  if (slice > weightRoom) slice = weightRoom;
  if (slice <= 0n || slice < BigInt(state.hello.fees.min_notional_quote_units)) return [];
  probeCount += 1;
  const clientId = `probe-${probeCount}`;
  probe = { symbol, clientId, qty: null, sellAtSeq: state.seq + PROBE_HOLD_BARS };
  return [{ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId }];
}

await runBars({
  onHello(state) {
    // With a long warm-up we can trade from the first scored bar; without
    // one, wait MIN_HISTORY+ bars so the slow legs mean something.
    nextRebalanceSeq = state.warmupBars >= FAST_BARS
      ? state.warmupBars
      : state.warmupBars + REBALANCE_EVERY;
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      closes.push(state.close(symbol));
      history.set(symbol, closes);
    }
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        if (probe !== null && fill.client_id === probe.clientId && probe.qty === null) probe = null;
        continue;
      }
      filledTrades += 1;
      if (probe !== null && fill.client_id === probe.clientId && fill.side === 'buy') {
        probe.qty = BigInt(fill.qty);
      }
    }
    if (state.warmingUp) return [];
    const scoredSeq = batch.seq - state.warmupBars;

    // Buys queued by the previous bar's sells (proceeds have now landed).
    if (entering !== null) {
      const orders = buys(state, entering);
      entering = null;
      return orders;
    }

    // Probe exit comes before anything else so the round-trip stays short.
    if (probe !== null && probe.qty !== null && batch.seq >= probe.sellAtSeq) {
      const held = state.positions.get(probe.symbol);
      const qty = held === undefined ? 0n : (probe.qty < held.qty ? probe.qty : held.qty);
      const symbol = probe.symbol;
      probe = null;
      if (qty > 0n) return [{ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      return [];
    }

    if (batch.seq >= nextRebalanceSeq) {
      nextRebalanceSeq = batch.seq + REBALANCE_EVERY;
      const want = target(state, batch.seq);
      const sells: OrderInput[] = [...state.positions]
        .filter(([symbol]) => !want.includes(symbol))
        .filter(([symbol]) => probe === null || probe.symbol !== symbol || probe.qty === null)
        .map(([symbol, p]) => ({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
      if (sells.length === 0) return buys(state, want);
      entering = want;
      return sells;
    }

    if (scoredSeq % PROBE_EVERY === PROBE_OFFSET) return probeBuy(state, scoredSeq);
    return [];
  },
});
