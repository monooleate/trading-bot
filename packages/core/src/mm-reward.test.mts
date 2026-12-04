// packages/core/src/mm-reward.test.mts
//
// Regression guard for the B82 shadow market maker (liquidity rewards). Pure, no I/O.
// Run: npx tsx packages/core/src/mm-reward.test.mts

import {
  rewardScore,
  adjustedMid,
  combineQ,
  bookQ,
  planQuote,
  quoteQ,
  accrueReward,
  toYesTrade,
  applyFills,
  stepMarket,
  flattenMarket,
  settleMarket,
  summarizeMm,
  takerFee,
  type MmMarketState,
  type MmDayRow,
  type Quote,
} from "./mm-reward.mts";

interface Failure { test: string; message: string; }
const failures: Failure[] = [];
function expect(cond: boolean, test: string, message: string) {
  if (!cond) failures.push({ test, message });
}
const approx = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) < eps;

const NOW = Date.parse("2026-12-04T12:00:00Z");

// ── score function (docs: S = ((v − s)/v)²) ─────────────────────────────────
{
  const t = "rewardScore";
  expect(approx(rewardScore(0.03, 0), 1), t, "at the mid the score is 1");
  expect(approx(rewardScore(0.03, 0.015), 0.25), t, "half the max spread → 0.25");
  expect(rewardScore(0.03, 0.03) === 0, t, "at the max spread → 0");
  expect(rewardScore(0.03, 0.05) === 0, t, "beyond the max spread → 0");
}

// ── single-sided rule: 1/c inside [0.10, 0.90], zero outside ───────────────
{
  const t = "combineQ";
  expect(approx(combineQ(300, 0, 0.5), 100), t, "one-sided at mid 0.5 scores Q/3");
  expect(approx(combineQ(300, 300, 0.5), 300), t, "balanced two-sided scores min");
  expect(approx(combineQ(300, 30, 0.5), 100), t, "lopsided: max(min, max/3)");
  expect(combineQ(300, 0, 0.05) === 0, t, "one-sided at mid 0.05 scores 0 (two-sided required)");
  expect(approx(combineQ(300, 200, 0.95), 200), t, "outside the band: min");
}

// ── adjusted mid ignores dust ───────────────────────────────────────────────
{
  const t = "adjustedMid";
  const bids = [{ price: 0.49, size: 5 }, { price: 0.47, size: 500 }];
  const asks = [{ price: 0.51, size: 5 }, { price: 0.53, size: 500 }];
  expect(approx(adjustedMid(bids, asks, 100)!, 0.50), t, `dust-free mid 0.50, got ${adjustedMid(bids, asks, 100)}`);
  expect(adjustedMid(bids, [{ price: 0.51, size: 5 }], 100) === null, t, "no qualifying ask → null");
}

// ── quote placement ─────────────────────────────────────────────────────────
{
  const t = "planQuote";
  const q = planQuote({ mid: 0.50, v: 0.04, minSize: 50, tick: 0.01, bestBid: 0.49, bestAsk: 0.51, pos: 0 })!;
  expect(q.bid === 0.48 && q.ask === 0.52, t, `d = 0.02 → 0.48 / 0.52, got ${q.bid}/${q.ask}`);
  expect(q.size === Math.max(50, Math.ceil(100 / (0.48 + 0.48))), t, `size from notional, got ${q.size}`);
  expect(approx(q.capital, q.size * 0.96), t, `capital = size × (bid + 1 − ask), got ${q.capital}`);
  // snapping is AWAY from the mid: mid 0.505, d 0.0175 → 0.4875↓0.48, 0.5225↑0.53
  const s = planQuote({ mid: 0.505, v: 0.035, minSize: 20, tick: 0.01, bestBid: 0.50, bestAsk: 0.51, pos: 0 })!;
  expect(s.bid === 0.48 && s.ask === 0.53, t, `snap away from mid, got ${s.bid}/${s.ask}`);
  // never marketable: a 1-tick wide book far from our levels is fine, but a book
  // whose best ask sits at/below our bid suppresses the bid.
  const m = planQuote({ mid: 0.50, v: 0.04, minSize: 50, tick: 0.01, bestBid: 0.40, bestAsk: 0.48, pos: 0 })!;
  expect(m.bid === null && m.ask === 0.52, t, `marketable bid suppressed, got ${m.bid}/${m.ask}`);
  // inventory cap: long 2q → no more bids
  const c = planQuote({ mid: 0.50, v: 0.04, minSize: 200, tick: 0.01, bestBid: 0.49, bestAsk: 0.51, pos: 400 })!;
  expect(c.bid === null && c.ask !== null, t, "long at the cap → only the ask is quoted");
  // min size dominates small notional
  expect(c.size === 200, t, `minSize 200 dominates, got ${c.size}`);
}

// ── reward accrual: share and interval cap ──────────────────────────────────
{
  const t = "accrueReward";
  expect(approx(accrueReward(1440, 100, 300, 60_000), 1440 * 0.25 / 1440), t, "25% share for one minute of a $1440/day pool = $0.25");
  expect(approx(accrueReward(1440, 100, 300, 3600_000), accrueReward(1440, 100, 300, 600_000)), t, "a gap is capped at 10 minutes");
  expect(accrueReward(1440, 0, 300, 60_000) === 0, t, "no score → no reward");
}

// ── our score vs the book: a quote moved out of band earns nothing ──────────
{
  const t = "quoteQ";
  const q: Quote = { bid: 0.48, ask: 0.52, size: 100, bidLeft: 100, askLeft: 100, capital: 96 };
  expect(approx(quoteQ(q, 0.50, 0.04), 25), t, `s = 0.02 of 0.04 → 0.25 × 100, got ${quoteQ(q, 0.50, 0.04)}`);
  expect(quoteQ(q, 0.60, 0.04) === 0 || quoteQ(q, 0.60, 0.04) < 1e-9, t, "mid ran away beyond both sides' band (bid side out, two-sided min) → ~0");
  const bq = bookQ([{ price: 0.49, size: 100 }], [{ price: 0.51, size: 100 }], 0.50, 0.04);
  expect(approx(bq, 0.5625 * 100), t, `book at 1c from mid: ((0.04-0.01)/0.04)² × 100, got ${bq}`);
}

// ── YES-equivalent prints ───────────────────────────────────────────────────
{
  const t = "toYesTrade";
  expect(toYesTrade({ id: "a", price: 0.3, size: 10, ts: 1, outcomeIndex: 1 })!.price === 0.7, t, "a NO print at 0.30 is a YES print at 0.70");
  expect(toYesTrade({ id: "a", price: 0.3, size: 10, ts: 1, outcomeIndex: 2 }) === null, t, "unknown outcome index dropped");
}

// ── fills: strictly-through only (positive + negative control) ─────────────
{
  const t = "applyFills";
  const q: Quote = { bid: 0.48, ask: 0.52, size: 100, bidLeft: 100, askLeft: 100, capital: 96 };
  const none = { bestBid: 0.49, bestAsk: 0.51 };
  const atPrice = applyFills(q, [{ id: "1", price: 0.48, size: 50, ts: 1 }], none, NOW);
  expect(atPrice.fills.length === 0, t, "NEGATIVE control: a print AT our bid is not a fill (queue)");
  const through = applyFills(q, [{ id: "1", price: 0.47, size: 60, ts: 1 }, { id: "2", price: 0.46, size: 60, ts: 2 }], none, NOW);
  expect(through.fills.length === 2 && approx(through.quote.bidLeft, 0), t, "POSITIVE control: prints through the bid fill it, capped at size");
  expect(through.fills.every((f) => f.price === 0.48), t, "fill price is OUR price");
  expect(approx(through.fills[1].size, 40), t, `second fill takes only the remainder, got ${through.fills[1].size}`);
  const crossed = applyFills(q, [], { bestBid: 0.53, bestAsk: 0.54 }, NOW);
  expect(crossed.fills.length === 1 && crossed.fills[0].side === "SELL", t, "a book bid at/above our ask fills the ask");
}

// ── one tick: fill → reward → MTM → requote ─────────────────────────────────
const baseState = (over: Partial<MmMarketState> = {}): MmMarketState => ({
  conditionId: "0xc", slug: "m", yesTokenId: "tok", endDate: "2027-01-01T00:00:00Z",
  ratePerDay: 1440, v: 0.04, minSize: 50, inUniverse: true, pos: 0, cash: 0, quote: null,
  lastTs: null, lastMid: null, lastTradeTs: 0, seenTradeIds: [], status: "active", ...over,
});
const book = (bb: number, ba: number, size = 500) => ({ bids: [{ price: bb, size }], asks: [{ price: ba, size }] });
{
  const t = "stepMarket";
  const rows: MmDayRow[] = [];
  let s = stepMarket(baseState(), { ...book(0.49, 0.51), tick: 0.01, trades: [], now: NOW, quoteNew: true }, rows);
  expect(s.quote !== null && s.quote.bid === 0.48, t, "first tick places a quote");
  expect(rows[0].reward === 0 && rows[0].mtmDelta === 0, t, "first tick: nothing rested, nothing earned");
  // second tick, same book, no prints: reward accrues, no MTM
  s = stepMarket(s, { ...book(0.49, 0.51), tick: 0.01, trades: [], now: NOW + 180_000, quoteNew: true }, rows);
  expect(rows[0].reward > 0 && approx(rows[0].mtmDelta, 0), t, `reward > 0, mtm 0, got ${rows[0].reward}/${rows[0].mtmDelta}`);
  // third tick: price drops through our bid (adverse) and the mid moves to 0.45
  const size = s.quote!.size;
  s = stepMarket(s, { ...book(0.44, 0.46), tick: 0.01, trades: [{ id: "x", price: 0.45, size: 10_000, ts: 1 }], now: NOW + 360_000, quoteNew: true }, rows);
  expect(approx(s.pos, size), t, `long the full bid size, got ${s.pos}`);
  expect(approx(rows[0].mtmDelta, size * (0.45 - 0.48)), t, `adverse fill marks to −3c/share, got ${rows[0].mtmDelta}`);
  expect(rows[0].samples === 3 && rows[0].fills === 1, t, "row counters");
}

// ── flatten and settle ──────────────────────────────────────────────────────
{
  const t = "flatten/settle";
  const rows: MmDayRow[] = [];
  const long = baseState({ pos: 100, cash: -48, lastMid: 0.50 });
  const f = flattenMarket(long, { bestBid: 0.49, bestAsk: 0.51 }, NOW, rows);
  expect(f.pos === 0 && f.status === "flat", t, "flattened");
  expect(approx(rows[0].mtmDelta, 100 * 0.49 - 100 * takerFee(0.49) - 100 * 0.50), t, `taker exit vs last mark, got ${rows[0].mtmDelta}`);
  const rows2: MmDayRow[] = [];
  const st = settleMarket(baseState({ pos: -100, cash: 52, lastMid: 0.50 }), 0, NOW, rows2);
  expect(st.status === "settled" && approx(rows2[0].mtmDelta, 52 - (52 - 50)), t, `short YES settles at 0: +$50 vs mark, got ${rows2[0].mtmDelta}`);
}

// ── verdict: data floor, positive and negative controls ─────────────────────
{
  const t = "summarizeMm";
  const mk = (markets: number, days: number, netPerDay: (m: number, d: number) => number): MmDayRow[] => {
    const out: MmDayRow[] = [];
    for (let m = 0; m < markets; m++) for (let d = 0; d < days; d++) {
      const day = new Date(Date.parse("2026-11-01") + d * 86_400_000).toISOString().slice(0, 10);
      out.push({ conditionId: `c${m}`, slug: `s${m}`, day, reward: 1, mtmDelta: netPerDay(m, d) * 100 - 1, fills: 0, filledShares: 0, samples: 480, capital: 100 });
    }
    return out;
  };
  const today = "2026-12-01";
  const pos = summarizeMm(mk(25, 20, (m) => 0.01 + (m % 5) * 0.001), today);
  expect(pos.verdict === "PROMISING", t, `POSITIVE control → PROMISING, got ${pos.verdict}`);
  const neg = summarizeMm(mk(25, 20, (m) => (m % 2 ? 0.01 : -0.01)), today);
  expect(neg.verdict === "FAIL", t, `NEGATIVE control (zero-mean) → FAIL, got ${neg.verdict} ci=${neg.ci90}`);
  const few = summarizeMm(mk(10, 20, () => 0.05), today);
  expect(few.verdict === "INSUFFICIENT", t, "10 markets < 20 → INSUFFICIENT, however good");
  const short = summarizeMm(mk(25, 10, () => 0.05), today);
  expect(short.verdict === "INSUFFICIENT" && short.spanDays === 10, t, `10-day span → INSUFFICIENT, got ${short.verdict}/${short.spanDays}`);
  const partial = summarizeMm(mk(25, 20, () => 0.05), "2026-11-10");
  expect(partial.spanDays === 9, t, `today and later excluded, got ${partial.spanDays}`);
  expect(approx(pos.meanReward!, 0.01), t, `reward-only breakdown $1/$100, got ${pos.meanReward}`);
}

const isMain = (() => {
  try {
    const entry = process.argv?.[1] || "";
    return entry.endsWith("mm-reward.test.mts") || entry.endsWith("mm-reward.test.js");
  } catch { return false; }
})();
if (isMain) {
  if (failures.length === 0) { console.log("mm-reward.test: all checks passed"); process.exit(0); }
  console.log(`mm-reward.test: ${failures.length} failure(s)`);
  for (const f of failures) console.log(`  ✗ [${f.test}] ${f.message}`);
  process.exit(1);
}
export { failures };
