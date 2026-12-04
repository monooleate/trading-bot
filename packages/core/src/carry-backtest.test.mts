// packages/core/src/carry-backtest.test.mts
//
// Regression guard for the B85 slow funding-carry backtest. Pure, no I/O.
// Run: npx tsx packages/core/src/carry-backtest.test.mts

import {
  DAY_MS,
  PREREG,
  sumWindow,
  simulateCarry,
  portfolioDaily,
  summarizeCarry,
  blockBootstrapCI,
  combineVerdicts,
  type FundingEvent,
  type DayBar,
  type DayResult,
} from "./carry-backtest.mts";

interface Failure { test: string; message: string; }
const failures: Failure[] = [];
function expect(cond: boolean, test: string, message: string) {
  if (!cond) failures.push({ test, message });
}
const approx = (a: number, b: number, eps = 1e-9) => Math.abs(a - b) < eps;

const T0 = Date.UTC(2024, 0, 1);
/** 8-hourly events at a constant rate (or rateAt(t)) over [from, to). */
function events8h(from: number, to: number, rateAt: (t: number) => number): FundingEvent[] {
  const out: FundingEvent[] = [];
  for (let t = from; t < to; t += 8 * 3600_000) out.push({ t, rate: rateAt(t) });
  return out;
}
function flatBars(from: number, to: number, px = 100, high = px): DayBar[] {
  const out: DayBar[] = [];
  for (let t = from; t < to; t += DAY_MS) out.push({ t, open: px, high, close: px });
  return out;
}

// ── window sum: (lo, hi] ─────────────────────────────────────────────────────
{
  const t = "sumWindow";
  const ev = [{ t: 10, rate: 1 }, { t: 20, rate: 2 }, { t: 30, rate: 4 }];
  expect(sumWindow(ev, 10, 30) === 6, t, "lo is exclusive, hi inclusive");
  expect(sumWindow(ev, 0, 9) === 0 && sumWindow(ev, 30, 99) === 0, t, "empty windows");
}

// ── positive control: steady funding well above cost → in, earns funding − costs ──
{
  const t = "steady-positive";
  const start = T0 + 10 * DAY_MS, end = T0 + 70 * DAY_MS;
  const rate = 0.0003; // 0.03%/8h ≈ 33%/yr (the prereg entry bar is ≈ 21%/yr: 2 × 0.4% over 14 days)
  const ev = events8h(T0, end + DAY_MS, () => rate);
  const r = simulateCarry(ev, flatBars(T0, end), start, end);
  expect(r.trades === 1, t, `one entry, got ${r.trades}`);
  expect(r.daily.every((d) => d.inMarket), t, "in the market every day");
  const fundingExpected = 60 * 3 * rate;
  expect(approx(r.funding, fundingExpected, 1e-12), t, `funding ${r.funding} vs ${fundingExpected}`);
  const total = r.daily.reduce((s, d) => s + d.ret, 0);
  expect(approx(total, (fundingExpected - PREREG.costPerSide) / 1.5, 1e-12), t, "return = (funding − entry cost) / 1.5 N");
}

// ── negative control: funding below the entry bar → never enters ─────────────
{
  const t = "below-threshold";
  // 7d sum × 2 must be ≥ 2 × 0.4% = 0.8% → 7d sum ≥ 0.4% → per 8h ≥ 0.4%/21 ≈ 0.019%
  const ev = events8h(T0, T0 + 60 * DAY_MS, () => 0.00015);
  const r = simulateCarry(ev, flatBars(T0, T0 + 60 * DAY_MS), T0 + 10 * DAY_MS, T0 + 50 * DAY_MS);
  expect(r.trades === 0 && r.daily.every((d) => d.ret === 0), t, "flat, zero return");
  const neg = simulateCarry(events8h(T0, T0 + 60 * DAY_MS, () => -0.001), flatBars(T0, T0 + 60 * DAY_MS), T0 + 10 * DAY_MS, T0 + 50 * DAY_MS);
  expect(neg.trades === 0, t, "negative funding never enters");
}

// ── min hold + exit on a 3-day negative sum ───────────────────────────────────
{
  const t = "exit-rule";
  const flip = T0 + 15 * DAY_MS; // funding turns negative 5 days after entry (entry at T0+10d)
  const ev = events8h(T0, T0 + 60 * DAY_MS, (x) => (x < flip ? 0.0005 : -0.0005));
  const r = simulateCarry(ev, flatBars(T0, T0 + 60 * DAY_MS), T0 + 10 * DAY_MS, T0 + 40 * DAY_MS);
  const days = r.daily.filter((d) => d.inMarket).length;
  // entered day 10, must hold ≥ 14 days → exit decided at day 24 (3d sum < 0 by then)
  expect(r.trades === 1, t, "one entry");
  expect(days === 14, t, `held exactly the 14-day minimum, got ${days}`);
}

// ── no look-ahead: a funding spike right AFTER the decision is not used ───────
{
  const t = "no-lookahead";
  const D = T0 + 10 * DAY_MS;
  const ev: FundingEvent[] = [{ t: D + 1, rate: 1 }]; // huge, but after the decision instant
  const r = simulateCarry(ev, flatBars(T0, T0 + 12 * DAY_MS), D, D + DAY_MS);
  expect(r.trades === 0, t, "the future spike does not trigger an entry");
}

// ── rebalance and liquidation on the up move ──────────────────────────────────
{
  const t = "margin";
  const ev = events8h(T0, T0 + 40 * DAY_MS, () => 0.0005);
  const start = T0 + 10 * DAY_MS;
  const bars = flatBars(T0, T0 + 40 * DAY_MS);
  const i = bars.findIndex((b) => b.t === start + 3 * DAY_MS);
  bars[i] = { ...bars[i], close: 130, high: 130 };                 // +30% close → rebalance, ref 130
  const r = simulateCarry(ev, bars, start, start + 10 * DAY_MS);
  expect(r.rebalances === 1 && r.liquidations === 0, t, `one rebalance, got ${r.rebalances}/${r.liquidations}`);

  const bars2 = flatBars(T0, T0 + 40 * DAY_MS);
  bars2[i] = { ...bars2[i], close: 120, high: 150 };               // +50% wick → liquidation
  const r2 = simulateCarry(ev, bars2, start, start + 10 * DAY_MS);
  expect(r2.liquidations === 1, t, "a +50% wick liquidates");
  const liqDay = r2.daily.find((d) => d.day === start + 3 * DAY_MS)!;
  expect(liqDay.ret < -0.25, t, `liquidation day loses ≥ 0.375 N / 1.5 N, got ${liqDay.ret}`);
}

// ── diagnostics rules ─────────────────────────────────────────────────────────
{
  const t = "rules";
  const ev = events8h(T0, T0 + 40 * DAY_MS, () => 0.0001);
  const bars = flatBars(T0, T0 + 40 * DAY_MS);
  const always = simulateCarry(ev, bars, T0 + 10 * DAY_MS, T0 + 30 * DAY_MS, { ...PREREG, rule: "always" });
  expect(always.trades === 1 && always.daily.every((d) => d.inMarket), t, "always: one entry, always in");
  const bot = simulateCarry(ev, bars, T0 + 10 * DAY_MS, T0 + 30 * DAY_MS, { ...PREREG, rule: "botlike" });
  expect(bot.trades === 20, t, `botlike: re-enters every day, got ${bot.trades}`);
  expect(bot.costs > always.costs * 10, t, "botlike pays the round trip daily");
}

// ── portfolio + verdict controls ──────────────────────────────────────────────
function dailyOf(perDay: (i: number) => number, nDays: number): DayResult[] {
  return Array.from({ length: nDays }, (_, i) => ({ day: T0 + i * DAY_MS, ret: perDay(i), inMarket: true }));
}
{
  const t = "portfolio";
  const p = portfolioDaily([dailyOf(() => 0.002, 3), dailyOf(() => 0, 3)]);
  expect(p.length === 3 && approx(p[0].ret, 0.001), t, "equal-weight mean");
}
{
  const t = "verdict";
  const days = 3 * 365;
  // positive control: ~8%/yr with mild noise → PROMISING
  const good = summarizeCarry(dailyOf((i) => 0.08 / 365 + (i % 7 === 0 ? -0.0004 : 0.00007), days));
  expect(good.verdict === "PROMISING", t, `steady 8%/yr → PROMISING, got ${good.verdict} (${good.annualized})`);
  // marginal: positive but under the 4% hurdle
  const small = summarizeCarry(dailyOf(() => 0.02 / 365, days));
  expect(small.verdict === "MARGINAL", t, `2%/yr → MARGINAL, got ${small.verdict}`);
  // negative control: losing → FAIL
  const bad = summarizeCarry(dailyOf(() => -0.01 / 365, days));
  expect(bad.verdict === "FAIL", t, `−1%/yr → FAIL, got ${bad.verdict}`);
  // a high mean with one disastrous year is not PROMISING
  const crash = summarizeCarry(dailyOf((i) => (i === 400 ? -0.2 : 0.15 / 365), days));
  expect(crash.verdict === "MARGINAL", t, `a −10%+ year blocks PROMISING, got ${crash.verdict}`);
  expect(combineVerdicts(["PROMISING", "MARGINAL"]) === "MARGINAL", t, "overall = worst venue");
  expect(combineVerdicts(["PROMISING", "PROMISING"]) === "PROMISING", t, "both promising");
}
{
  const t = "bootstrap";
  const a = blockBootstrapCI([1, 2, 3, 4, 5, 6], 3, 2000, 42);
  const b = blockBootstrapCI([1, 2, 3, 4, 5, 6], 3, 2000, 42);
  expect(!!a && !!b && a[0] === b[0] && a[1] === b[1], t, "deterministic with a seed");
  expect(!!a && a[0] < 3.5 && a[1] > 3.5, t, "the CI brackets the mean");
}

const isMain = (() => {
  try {
    const entry = process.argv?.[1] || "";
    return entry.endsWith("carry-backtest.test.mts") || entry.endsWith("carry-backtest.test.js");
  } catch { return false; }
})();
if (isMain) {
  if (failures.length === 0) { console.log("carry-backtest.test: all checks passed"); process.exit(0); }
  console.log(`carry-backtest.test: ${failures.length} failure(s)`);
  for (const f of failures) console.log(`  ✗ [${f.test}] ${f.message}`);
  process.exit(1);
}
export { failures };
