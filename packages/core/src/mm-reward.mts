// packages/core/src/mm-reward.mts
//
// B82 — SHADOW market making for Polymarket liquidity rewards. Pure, zero I/O.
//
// WHY: every forecast-based branch (B73–B81) lost to the market price. Polymarket
// however PAYS resting two-sided liquidity near the midpoint (liquidity rewards,
// docs.polymarket.com/market-makers/liquidity-rewards). That is structural income,
// not a forecast. The open question is whether the reward survives the adverse
// selection of the fills and the inventory risk. This module records, forward,
// what a small two-sided quoter WOULD have earned and lost. Nothing here places
// an order; the paper pillar (B82b) waits for a PROMISING verdict, live is B10.
//
// Every parameter below is pre-registered in sprints.md B82 — changing one is a
// new trial, not a tune.
//
// UNITS: prices in [0,1]; `v` (max spread) in PRICE units (rewards_max_spread is
// quoted in cents → /100 by the caller). Everything is in YES-equivalents: buying
// NO at (1−a) ≡ selling YES at a, so one signed position `pos` (+ = long YES,
// − = long NO) and one `cash` describe the inventory; value = cash + pos × mid.

export const REWARD_C = 3;                       // single-sided scaling factor (docs: 3.0 on all markets)
export const TWO_SIDED_LOW = 0.10;               // outside [0.10, 0.90] two-sided is required
export const TWO_SIDED_HIGH = 0.90;
export const QUOTE_DIST_FRAC = 0.5;              // d = 0.5 × v
export const NOTIONAL_USD = 100;                 // per market, both sides
export const INVENTORY_CAP_MULT = 2;             // |pos| ≤ 2q
export const MAX_ACCRUAL_MS = 10 * 60_000;       // a gap longer than this earns nothing
export const TAKER_FEE_RATE = 0.05;              // flatten cost: worst published category rate
export const EPS = 1e-9;

export interface Level { price: number; size: number }

/** Polymarket order score S(v, s) = ((v − s) / v)², 0 at or beyond the max spread. */
export function rewardScore(v: number, s: number): number {
  if (!(v > 0) || !(s >= -EPS) || s >= v - EPS) return 0;
  const x = (v - Math.max(0, s)) / v;
  return x * x;
}

/**
 * Size-cutoff-adjusted midpoint: the mean of the best bid and the best ask among
 * levels of at least `minSize` shares (dust at the top of the book does not move
 * it). Null when either side has no such level.
 */
export function adjustedMid(bids: readonly Level[], asks: readonly Level[], minSize: number): number | null {
  const b = bids.filter((l) => l.size >= minSize - EPS).map((l) => l.price);
  const a = asks.filter((l) => l.size >= minSize - EPS).map((l) => l.price);
  if (!b.length || !a.length) return null;
  const bb = Math.max(...b), ba = Math.min(...a);
  if (!(ba > bb)) return null;
  return (bb + ba) / 2;
}

/** Buy-side (bids) and sell-side (asks) scores of a set of levels around `mid`. */
export function sideScores(
  bids: readonly Level[],
  asks: readonly Level[],
  mid: number,
  v: number,
): { qBuy: number; qSell: number } {
  let qBuy = 0, qSell = 0;
  for (const l of bids) qBuy += rewardScore(v, mid - l.price) * l.size;
  for (const l of asks) qSell += rewardScore(v, l.price - mid) * l.size;
  return { qBuy, qSell };
}

/**
 * Q_min of one maker: inside [0.10, 0.90] max(min(Q1, Q2), max(Q1/c, Q2/c)) —
 * a single-sided maker still scores at 1/c; outside the band min(Q1, Q2) —
 * two-sided is required.
 */
export function combineQ(qBuy: number, qSell: number, mid: number, c = REWARD_C): number {
  if (mid >= TWO_SIDED_LOW - EPS && mid <= TWO_SIDED_HIGH + EPS) {
    return Math.max(Math.min(qBuy, qSell), Math.max(qBuy / c, qSell / c));
  }
  return Math.min(qBuy, qSell);
}

/**
 * The rest of the book scored as ONE maker. Levels cannot be split into makers,
 * and Σ min(aᵢ, bᵢ) ≤ min(Σa, Σb), so this OVER-states the competition and
 * UNDER-states our share — the conservative side.
 */
export function bookQ(bids: readonly Level[], asks: readonly Level[], mid: number, v: number): number {
  const { qBuy, qSell } = sideScores(bids, asks, mid, v);
  return combineQ(qBuy, qSell, mid);
}

export interface Quote {
  bid: number | null;       // YES buy price
  ask: number | null;       // YES sell price (= NO buy at 1 − ask)
  size: number;             // shares per side at placement
  bidLeft: number;          // unfilled shares
  askLeft: number;
  capital: number;          // $ tied up: size × (bid + 1 − ask) over the quoted sides
}

const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

export interface PlanQuoteInput {
  mid: number;
  v: number;
  minSize: number;
  tick: number;
  bestBid: number | null;
  bestAsk: number | null;
  pos: number;
  notionalUsd?: number;
}

/**
 * The pre-registered quote: YES bid at mid − d, YES ask at mid + d, d = 0.5 v,
 * snapped AWAY from the mid onto the tick grid; never marketable (bid < best ask,
 * ask > best bid); size q = max(minSize, ⌈notional / (bid + 1 − ask)⌉); a side
 * whose fill would push |pos| past 2q is not quoted. Null when nothing is quotable.
 */
export function planQuote(p: PlanQuoteInput): Quote | null {
  if (!(p.v > 0) || !(p.tick > 0) || !(p.mid > 0 && p.mid < 1)) return null;
  const d = QUOTE_DIST_FRAC * p.v;
  let bid: number | null = r6(Math.floor((p.mid - d) / p.tick + EPS) * p.tick);
  let ask: number | null = r6(Math.ceil((p.mid + d) / p.tick - EPS) * p.tick);
  if (!(bid >= p.tick - EPS) || (p.bestAsk !== null && bid >= p.bestAsk - EPS)) bid = null;
  if (!(ask <= 1 - p.tick + EPS) || (p.bestBid !== null && ask <= p.bestBid + EPS)) ask = null;
  if (bid !== null && rewardScore(p.v, p.mid - bid) === 0) bid = null;
  if (ask !== null && rewardScore(p.v, ask - p.mid) === 0) ask = null;
  if (bid === null && ask === null) return null;

  const costPerPair = (bid ?? 0) + (ask !== null ? 1 - ask : 0);
  const size = Math.max(p.minSize, Math.ceil((p.notionalUsd ?? NOTIONAL_USD) / Math.max(costPerPair, 0.01)));
  const cap = INVENTORY_CAP_MULT * size;
  if (bid !== null && p.pos + size > cap + EPS) bid = null;
  if (ask !== null && p.pos - size < -cap - EPS) ask = null;
  if (bid === null && ask === null) return null;

  return {
    bid, ask, size,
    bidLeft: bid !== null ? size : 0,
    askLeft: ask !== null ? size : 0,
    capital: r6(size * ((bid ?? 0) + (ask !== null ? 1 - ask : 0))),
  };
}

/** Our own Q_min for a resting quote against the CURRENT mid (moved away → 0). */
export function quoteQ(q: Quote, mid: number, v: number): number {
  const qBuy = q.bid !== null ? rewardScore(v, mid - q.bid) * q.bidLeft : 0;
  const qSell = q.ask !== null ? rewardScore(v, q.ask - mid) * q.askLeft : 0;
  return combineQ(qBuy, qSell, mid);
}

/** Reward credited for one observed interval: rate × share × min(Δt, 10 min) / 1 day. */
export function accrueReward(ratePerDay: number, ourQ: number, theirQ: number, dtMs: number): number {
  if (!(ratePerDay > 0) || !(ourQ > 0) || !(dtMs > 0)) return 0;
  const share = ourQ / (ourQ + Math.max(0, theirQ));
  return (ratePerDay * share * Math.min(dtMs, MAX_ACCRUAL_MS)) / 86_400_000;
}

// ─── Fills ──────────────────────────────────────────────────────────────────

export interface RawTrade { id: string; price: number; size: number; ts: number; outcomeIndex: number }
export interface YesTrade { id: string; price: number; size: number; ts: number }

/** A NO print at x is a YES print at 1 − x. Unknown outcome index → dropped. */
export function toYesTrade(t: RawTrade): YesTrade | null {
  if (!(t.price > 0 && t.price < 1) || !(t.size > 0)) return null;
  if (t.outcomeIndex === 0) return { id: t.id, price: t.price, size: t.size, ts: t.ts };
  if (t.outcomeIndex === 1) return { id: t.id, price: r6(1 - t.price), size: t.size, ts: t.ts };
  return null;
}

export interface Fill { side: "BUY" | "SELL"; price: number; size: number; ts: number }

/**
 * Fills of a resting quote over one interval — CONSERVATIVE: a print strictly
 * THROUGH our price (a seller below our bid / a buyer above our ask) would have
 * matched us first by price priority; a print AT our price is not credited (we
 * would sit at the back of the queue). A book observed crossing our price at the
 * tick fills the rest. Fill price = our price. Returns a NEW quote and the fills.
 */
export function applyFills(
  q: Quote,
  trades: readonly YesTrade[],
  book: { bestBid: number | null; bestAsk: number | null },
  now: number,
): { quote: Quote; fills: Fill[] } {
  const next: Quote = { ...q };
  const fills: Fill[] = [];
  for (const t of [...trades].sort((a, b) => a.ts - b.ts)) {
    if (next.bid !== null && next.bidLeft > EPS && t.price < next.bid - EPS) {
      const sz = Math.min(t.size, next.bidLeft);
      next.bidLeft = r6(next.bidLeft - sz);
      fills.push({ side: "BUY", price: next.bid, size: sz, ts: t.ts });
    }
    if (next.ask !== null && next.askLeft > EPS && t.price > next.ask + EPS) {
      const sz = Math.min(t.size, next.askLeft);
      next.askLeft = r6(next.askLeft - sz);
      fills.push({ side: "SELL", price: next.ask, size: sz, ts: t.ts });
    }
  }
  if (next.bid !== null && next.bidLeft > EPS && book.bestAsk !== null && book.bestAsk <= next.bid + EPS) {
    fills.push({ side: "BUY", price: next.bid, size: next.bidLeft, ts: now });
    next.bidLeft = 0;
  }
  if (next.ask !== null && next.askLeft > EPS && book.bestBid !== null && book.bestBid >= next.ask - EPS) {
    fills.push({ side: "SELL", price: next.ask, size: next.askLeft, ts: now });
    next.askLeft = 0;
  }
  return { quote: next, fills };
}

// ─── Per-market state + one tick ────────────────────────────────────────────

export interface MmMarketState {
  conditionId: string;
  slug: string;
  yesTokenId: string;
  endDate: string | null;
  ratePerDay: number;
  v: number;                    // max spread, price units
  minSize: number;
  inUniverse: boolean;
  pos: number;                  // YES-equivalent shares
  cash: number;                 // YES-equivalent $
  quote: Quote | null;
  lastTs: number | null;        // ms, last observation
  lastMid: number | null;
  lastTradeTs: number;          // sec (data-api timestamp), trades at or before are consumed
  seenTradeIds: string[];       // ids at exactly lastTradeTs (same-second dedupe)
  status: "active" | "flat" | "awaiting_resolution" | "settled";
  outcomeYes?: 0 | 1;
}

export interface MmDayRow {
  conditionId: string;
  slug: string;
  day: string;                  // YYYY-MM-DD UTC
  reward: number;
  mtmDelta: number;
  fills: number;
  filledShares: number;
  samples: number;
  capital: number;              // max $ tied up that day
}

export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Add to (or create) the (market, day) row. Mutates `rows`. */
export function bumpDay(rows: MmDayRow[], s: Pick<MmMarketState, "conditionId" | "slug">, now: number, d: Partial<Omit<MmDayRow, "conditionId" | "slug" | "day">>): void {
  const day = utcDay(now);
  let r = rows.find((x) => x.conditionId === s.conditionId && x.day === day);
  if (!r) {
    r = { conditionId: s.conditionId, slug: s.slug, day, reward: 0, mtmDelta: 0, fills: 0, filledShares: 0, samples: 0, capital: 0 };
    rows.push(r);
  }
  r.reward = r6(r.reward + (d.reward ?? 0));
  r.mtmDelta = r6(r.mtmDelta + (d.mtmDelta ?? 0));
  r.fills += d.fills ?? 0;
  r.filledShares = r6(r.filledShares + (d.filledShares ?? 0));
  r.samples += d.samples ?? 0;
  r.capital = Math.max(r.capital, d.capital ?? 0);
}

export interface TickInput {
  bids: Level[];
  asks: Level[];
  tick: number;
  trades: YesTrade[];           // new prints since lastTradeTs (already YES-equivalent, deduped)
  now: number;
  quoteNew: boolean;            // false once the market left the universe / is near its end
}

/**
 * One observation of one market: (1) fill the RESTING quote from the interval's
 * prints and the crossing book, (2) credit the interval's reward to the resting
 * quote scored at the current mid, (3) mark the inventory to the new mid,
 * (4) place the next quote (cancel/replace). Returns a NEW state; mutates `rows`.
 */
export function stepMarket(s: MmMarketState, inp: TickInput, rows: MmDayRow[]): MmMarketState {
  const next: MmMarketState = { ...s };
  const bestBid = inp.bids.length ? Math.max(...inp.bids.map((l) => l.price)) : null;
  const bestAsk = inp.asks.length ? Math.min(...inp.asks.map((l) => l.price)) : null;
  const mid = adjustedMid(inp.bids, inp.asks, s.minSize);
  const valueBefore = s.lastMid !== null ? s.cash + s.pos * s.lastMid : null;

  let fillsN = 0, filledShares = 0, reward = 0;
  if (s.quote) {
    const { quote, fills } = applyFills(s.quote, inp.trades, { bestBid, bestAsk }, inp.now);
    for (const f of fills) {
      if (f.side === "BUY") { next.pos = r6(next.pos + f.size); next.cash = r6(next.cash - f.size * f.price); }
      else { next.pos = r6(next.pos - f.size); next.cash = r6(next.cash + f.size * f.price); }
      fillsN++; filledShares += f.size;
    }
    next.quote = quote;
    if (mid !== null && s.lastTs !== null) {
      reward = accrueReward(s.ratePerDay, quoteQ(quote, mid, s.v), bookQ(inp.bids, inp.asks, mid, s.v), inp.now - s.lastTs);
    }
  }

  let mtmDelta = 0;
  if (mid !== null) {
    const valueAfter = next.cash + next.pos * mid;
    // first observation: nothing held yet, so nothing to mark.
    if (valueBefore !== null) mtmDelta = valueAfter - valueBefore;
    next.lastMid = mid;
  }
  next.lastTs = inp.now;

  next.quote = inp.quoteNew && mid !== null
    ? planQuote({ mid, v: s.v, minSize: s.minSize, tick: inp.tick, bestBid, bestAsk, pos: next.pos })
    : null;

  bumpDay(rows, s, inp.now, {
    reward, mtmDelta, fills: fillsN, filledShares, samples: 1,
    capital: Math.max(next.quote?.capital ?? 0, Math.abs(next.pos) * (mid ?? 0.5)),
  });
  return next;
}

/** Taker fee per share at price p: rate × p × (1 − p). */
export const takerFee = (p: number, rate = TAKER_FEE_RATE): number => rate * p * (1 - p);

/**
 * Leave a market (dropped from the universe): flatten the inventory at the
 * opposite best price plus the taker fee; the difference to the last mark goes
 * to the day row as MTM. Without the needed side of the book the position is
 * kept and retried next tick. Returns a NEW state; mutates `rows`.
 */
export function flattenMarket(s: MmMarketState, book: { bestBid: number | null; bestAsk: number | null }, now: number, rows: MmDayRow[]): MmMarketState {
  if (Math.abs(s.pos) <= EPS) return { ...s, quote: null, status: "flat" };
  const px = s.pos > 0 ? book.bestBid : book.bestAsk;
  if (px === null) return { ...s, quote: null };
  const n = Math.abs(s.pos);
  const proceeds = s.pos > 0 ? n * px : -n * px;                 // sell YES / buy YES back
  const cashAfter = s.cash + proceeds - n * takerFee(px);
  const before = s.lastMid !== null ? s.cash + s.pos * s.lastMid : cashAfter;
  bumpDay(rows, s, now, { mtmDelta: cashAfter - before, fills: 1, filledShares: n, capital: n * (s.lastMid ?? px) });
  return { ...s, pos: 0, cash: r6(cashAfter), quote: null, status: "flat", lastTs: now };
}

/** Resolve a market at 0/1: the inventory pays out, the difference to the last mark is MTM. */
export function settleMarket(s: MmMarketState, outcomeYes: 0 | 1, now: number, rows: MmDayRow[]): MmMarketState {
  const before = s.lastMid !== null ? s.cash + s.pos * s.lastMid : s.cash;
  const after = s.cash + s.pos * outcomeYes;
  if (Math.abs(s.pos) > EPS) bumpDay(rows, s, now, { mtmDelta: after - before, capital: Math.abs(s.pos) * (s.lastMid ?? 0.5) });
  return { ...s, quote: null, status: "settled", outcomeYes, lastMid: outcomeYes, lastTs: now };
}

// ─── Read-out (the pre-registered B82 verdict) ──────────────────────────────

export interface MmMarketSummary {
  conditionId: string;
  slug: string;
  days: number;
  meanNet: number;              // mean daily (reward + mtm) / capital
  meanReward: number;
  meanMtm: number;
  totalReward: number;
  totalMtm: number;
  fills: number;
}

export interface MmSummary {
  rows: number;
  spanDays: number;
  markets: number;
  meanNet: number | null;
  ci90: [number, number] | null;
  meanReward: number | null;
  meanMtm: number | null;
  totalReward: number;
  totalMtm: number;
  perMarket: MmMarketSummary[];
  verdict: "INSUFFICIENT" | "FAIL" | "PROMISING";
}

const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);

/**
 * Pre-registered B82 verdict. Only COMPLETED UTC days (day < today) with capital
 * > 0 count. The independent unit is the MARKET: per-market mean daily net
 * return per $, then mean and 90% CI over markets. PROMISING = span ≥ 14 days
 * AND ≥ 20 markets AND lower CI bound > 0; below the data floor INSUFFICIENT,
 * otherwise FAIL. Pure.
 */
export function summarizeMm(rows: readonly MmDayRow[], today: string, opts: { minDays?: number; minMarkets?: number } = {}): MmSummary {
  const minDays = opts.minDays ?? 14, minMarkets = opts.minMarkets ?? 20;
  const done = rows.filter((r) => r.day < today && r.capital > EPS);
  const by = new Map<string, MmDayRow[]>();
  for (const r of done) (by.get(r.conditionId) ?? by.set(r.conditionId, []).get(r.conditionId)!).push(r);
  const perMarket: MmMarketSummary[] = [...by.values()].map((rs) => ({
    conditionId: rs[0].conditionId,
    slug: rs[0].slug,
    days: rs.length,
    meanNet: mean(rs.map((r) => (r.reward + r.mtmDelta) / r.capital)),
    meanReward: mean(rs.map((r) => r.reward / r.capital)),
    meanMtm: mean(rs.map((r) => r.mtmDelta / r.capital)),
    totalReward: r6(rs.reduce((a, r) => a + r.reward, 0)),
    totalMtm: r6(rs.reduce((a, r) => a + r.mtmDelta, 0)),
    fills: rs.reduce((a, r) => a + r.fills, 0),
  }));
  const days = [...new Set(done.map((r) => r.day))].sort();
  const spanDays = days.length ? (Date.parse(days[days.length - 1]) - Date.parse(days[0])) / 86_400_000 + 1 : 0;
  const nets = perMarket.map((m) => m.meanNet);
  const m = nets.length ? mean(nets) : null;
  let ci: [number, number] | null = null;
  if (nets.length >= 2 && m !== null) {
    const sd = Math.sqrt(nets.reduce((s, x) => s + (x - m) ** 2, 0) / (nets.length - 1));
    const se = sd / Math.sqrt(nets.length);
    ci = [m - 1.645 * se, m + 1.645 * se];
  }
  let verdict: MmSummary["verdict"] = "INSUFFICIENT";
  if (spanDays >= minDays && perMarket.length >= minMarkets) verdict = ci !== null && ci[0] > 0 ? "PROMISING" : "FAIL";
  return {
    rows: done.length,
    spanDays,
    markets: perMarket.length,
    meanNet: m,
    ci90: ci,
    meanReward: perMarket.length ? mean(perMarket.map((x) => x.meanReward)) : null,
    meanMtm: perMarket.length ? mean(perMarket.map((x) => x.meanMtm)) : null,
    totalReward: r6(perMarket.reduce((a, x) => a + x.totalReward, 0)),
    totalMtm: r6(perMarket.reduce((a, x) => a + x.totalMtm, 0)),
    perMarket,
    verdict,
  };
}
