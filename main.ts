// Breadth-gated volatility-adjusted momentum for hourly Solana bars.
//
// Every 6 bars the bot ranks the universe by 48-bar (two-day) return divided
// by the volatility of that window's hourly log returns, so a steady climb
// outranks a jumpy one of the same size. It holds the top four symbols whose
// score is positive, each up to the weight cap, and holds cash instead when
// market breadth is weak: if two or fewer symbols are above their price of
// 48 bars ago, the whole book goes to cash until breadth recovers. That gate
// is what keeps a falling market from dragging the book down with it, while
// a broad advance still gets the book fully invested across four names.
//
// Sells fill at the next open and their proceeds never fund a buy in the
// same reply, so buys chosen at a rebalance go out on the following batch
// whenever anything was sold. Deterministic: no clock, no randomness, only
// the bars the harness hands over.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 48;
const REBALANCE_EVERY = 6;
const TOP_N = 4;
const MIN_BREADTH = 3;
/** Wide open: the modelled slippage and impact are small next to a missed fill. */
const MAX_SLIPPAGE_BPS = 10_000;

/** Latest close per symbol per batch seq (null before its first bar). */
const history = new Map<string, (number | null)[]>();
/** Symbols to buy on this batch, chosen at the rebalance before it. */
let entering: string[] | null = null;

function score(closes: (number | null)[], seq: number): number | null {
  const now = closes[seq];
  const then = closes[seq - LOOKBACK];
  if (now === null || now === undefined || then === null || then === undefined) return null;
  let sumSq = 0;
  let n = 0;
  for (let i = seq - LOOKBACK + 1; i <= seq; i++) {
    const a = closes[i];
    const b = closes[i - 1];
    if (a === null || a === undefined || b === null || b === undefined || a <= 0 || b <= 0) continue;
    const r = Math.log(a / b);
    sumSq += r * r;
    n++;
  }
  if (n < LOOKBACK / 2) return null;
  const vol = Math.sqrt(sumSq / n) * Math.sqrt(LOOKBACK);
  if (vol <= 0) return null;
  return (now / then - 1) / vol;
}

function target(state: BarsState, seq: number): string[] {
  const ranked: { symbol: string; score: number; up: boolean }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const closes = history.get(symbol)!;
    const s = score(closes, seq);
    if (s === null) continue;
    ranked.push({ symbol, score: s, up: closes[seq]! > closes[seq - LOOKBACK]! });
  }
  const breadth = ranked.filter((x) => x.up).length;
  if (breadth < MIN_BREADTH) return [];
  ranked.sort((a, b) => b.score - a.score);
  return ranked.filter((x) => x.score > 0).slice(0, TOP_N).map((x) => x.symbol);
}

function buys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const room = TOP_N - state.positions.size;
  const coming = symbols
    .filter((s) => !state.positions.has(s) && state.close(s) !== null)
    .slice(0, room > 0 ? room : 0);
  if (coming.length === 0) return [];
  const even = state.cash / BigInt(coming.length);
  const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const slice = even < byWeight ? even : byWeight;
  if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) return [];
  return coming.map((symbol) => ({
    side: 'buy',
    symbol,
    notional_quote_units: slice,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  }));
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      const c = state.close(symbol);
      closes[batch.seq] = c === null ? (closes[batch.seq - 1] ?? null) : Number(c);
      history.set(symbol, closes);
    }
    if (state.warmingUp) return [];
    if (entering !== null) {
      const orders = buys(state, entering);
      entering = null;
      return orders;
    }
    const firstTrade = Math.max(state.warmupBars, LOOKBACK);
    if (batch.seq < firstTrade || (batch.seq - firstTrade) % REBALANCE_EVERY !== 0) return [];
    const want = target(state, batch.seq);
    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => !want.includes(symbol))
      .map(([symbol, p]) => ({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
    if (sells.length === 0) return buys(state, want);
    entering = want;
    return sells;
  },
});
