// packages/core/src/slow-carry.test.mts
//
// Regression guard for the B85b slow-carry paper rule. Pure, no I/O.
// Run: npx tsx packages/core/src/slow-carry.test.mts

import { DAY_MS, PREREG } from "./carry-backtest.mts";
import { slowCarrySignal, slowCarryEntry, slowCarryExit } from "./slow-carry.mts";

interface Failure { test: string; message: string; }
const failures: Failure[] = [];
function expect(cond: boolean, test: string, message: string) {
  if (!cond) failures.push({ test, message });
}

const NOW = Date.UTC(2026, 11, 4, 12);
const hourly = (days: number, rateAt: (t: number) => number) =>
  Array.from({ length: days * 24 }, (_, i) => { const t = NOW - i * 3600_000; return { t, rate: rateAt(t) }; });

// required = 2 × 2 × 0.2% = 0.8% over 14 d → 7 d sum ≥ 0.4% → hourly ≥ 0.4%/168 ≈ 0.00238%
{
  const t = "entry";
  const strong = slowCarrySignal(hourly(10, () => 0.00003), NOW); // 0.003%/h ≈ 26%/yr
  expect(strong.complete && strong.events === 168, t, `7d window has 168 events, got ${strong.events}`);
  expect(slowCarryEntry("BTC", strong).ok, t, "≈26%/yr enters (positive control)");
  const weak = slowCarrySignal(hourly(10, () => 0.0000125), NOW); // ≈ 11%/yr — below the B85 bar
  expect(!slowCarryEntry("BTC", weak).ok, t, "≈11%/yr stays out (negative control)");
  expect(!slowCarryEntry("SOL", strong).ok, t, "only BTC/ETH");
  expect(slowCarryEntry("ETH", strong).ok, t, "ETH allowed");
}
{
  const t = "data";
  const sparse = slowCarrySignal(hourly(10, () => 0.00003).filter((_, i) => i % 2 === 0), NOW);
  expect(!sparse.complete, t, "half the hourly events → incomplete");
  expect(!slowCarryEntry("BTC", sparse).ok, t, "incomplete history never enters");
  expect(!slowCarryEntry("BTC", null).ok, t, "no history never enters");
  const future = slowCarrySignal([{ t: NOW + 1, rate: 1 }], NOW);
  expect(future.sumEntry === 0, t, "an event after now is not used (no look-ahead)");
}
{
  const t = "exit";
  const neg = slowCarrySignal(hourly(10, (x) => (x > NOW - 3 * DAY_MS ? -0.00002 : 0.00003)), NOW);
  expect(!slowCarryExit(13.9 * DAY_MS, neg).exit, t, "never before the 14-day minimum");
  expect(slowCarryExit(PREREG.minHoldDays * DAY_MS, neg).exit, t, "negative 3d sum after 14 d → exit");
  const pos = slowCarrySignal(hourly(10, () => 0.00001), NOW);
  expect(!slowCarryExit(40 * DAY_MS, pos).exit, t, "positive carry rides past 14 d (no time stop)");
  expect(!slowCarryExit(40 * DAY_MS, null).exit, t, "feed outage → hold");
}

const isMain = (() => {
  try {
    const entry = process.argv?.[1] || "";
    return entry.endsWith("slow-carry.test.mts") || entry.endsWith("slow-carry.test.js");
  } catch { return false; }
})();
if (isMain) {
  if (failures.length === 0) { console.log("slow-carry.test: all checks passed"); process.exit(0); }
  console.log(`slow-carry.test: ${failures.length} failure(s)`);
  for (const f of failures) console.log(`  ✗ [${f.test}] ${f.message}`);
  process.exit(1);
}
export { failures };
