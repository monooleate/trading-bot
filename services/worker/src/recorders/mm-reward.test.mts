// services/worker/src/recorders/mm-reward.test.mts
//
// Wiring test for the B82 shadow liquidity-reward recorder against STUBBED
// rewards / book / trades / Gamma endpoints, no database (blobs-compat degrades
// to in-process). The pure model is pinned in packages/core/src/mm-reward.test.mts;
// this proves the recorder picks the pre-registered universe, consumes each print
// once, flattens dropped markets and never throws into a tick.
//
// Run: npx tsx services/worker/src/recorders/mm-reward.test.mts

import { recordMmReward, loadMmState, pickUniverse, parseEndDate, newTrades } from "./mm-reward.mts";

interface Failure { test: string; message: string; }
const failures: Failure[] = [];
function expect(cond: boolean, test: string, message: string) {
  if (!cond) failures.push({ test, message });
}

const NOW = Date.parse("2026-12-04T12:00:00Z");
const mkt = (i: number, rate: number, end = "2027-03-01 00:00:00+00") => ({
  condition_id: `0xc${i}`, market_slug: `m${i}`, rewards_max_spread: 4, rewards_min_size: 50, end_date: end,
  rewards_config: [{ rate_per_day: rate }],
  tokens: [{ token_id: `yes${i}`, outcome: "Yes" }, { token_id: `no${i}`, outcome: "No" }],
});

// ── pure helpers ────────────────────────────────────────────────────────────
{
  const t = "parseEndDate";
  expect(parseEndDate("2027-02-01 04:59:00+00") === Date.parse("2027-02-01T04:59:00Z"), t, "rewards API format parses as UTC");
  expect(parseEndDate("") === null && parseEndDate(null) === null, t, "empty → null");
}
{
  const t = "pickUniverse";
  const data = [
    ...Array.from({ length: 25 }, (_, i) => mkt(i, 100 + i)),
    mkt(90, 5000, "2026-12-05 00:00:00+00"),   // ends in 12 h → excluded
    { ...mkt(91, 4000), rewards_config: [] }, // no reward → excluded
  ];
  const u = pickUniverse(data, NOW);
  expect(u.length === 20, t, `top 20, got ${u.length}`);
  expect(u[0].conditionId === "0xc24" && u[0].ratePerDay === 124, t, `sorted by rate, got ${u[0].conditionId}`);
  expect(!u.some((x) => x.conditionId === "0xc90"), t, "a market ending within 48 h is excluded");
  expect(u[0].v === 0.04 && u[0].yesTokenId === "yes24", t, "max spread cents → price, YES token");
}
{
  const t = "newTrades";
  const raw = [
    { transaction_hash: "a", token_id: "no1", price: 0.6, size: 10, timestamp: 100, outcome_index: 1 },
    { transaction_hash: "b", token_id: "yes1", price: 0.4, size: 5, timestamp: 90, outcome_index: 0 },
  ];
  const first = newTrades(raw, { lastTradeTs: 0, seenTradeIds: [], lastTs: null });
  expect(first.trades.length === 0 && first.lastTradeTs === 100, t, "first observation only sets the watermark");
  const again = newTrades(raw, { lastTradeTs: 100, seenTradeIds: first.seenTradeIds, lastTs: NOW });
  expect(again.trades.length === 0, t, "the same prints are not consumed twice");
  const more = newTrades([{ transaction_hash: "c", token_id: "no1", price: 0.6, size: 7, timestamp: 100, outcome_index: 1 }, ...raw], { lastTradeTs: 100, seenTradeIds: first.seenTradeIds, lastTs: NOW });
  expect(more.trades.length === 1 && Math.abs(more.trades[0].price - 0.4) < 1e-9, t, "a new same-second print is consumed, as YES 0.40");
}

// ── wiring against stubbed endpoints ────────────────────────────────────────
let universe: any[] = Array.from({ length: 25 }, (_, i) => mkt(i, 100 + i));
let trades: any[] = [];
let throwAll = false;
const calls = { rewards: 0, book: 0, trades: 0 };
(globalThis as any).fetch = async (url: string) => {
  if (throwAll) throw new Error("network down");
  const u = String(url);
  if (u.includes("/rewards/markets/multi")) { calls.rewards++; return { ok: true, json: async () => ({ data: universe }) }; }
  if (u.includes("/book")) {
    calls.book++;
    return { ok: true, json: async () => ({ tick_size: "0.01", bids: [{ price: "0.49", size: "500" }], asks: [{ price: "0.51", size: "500" }] }) };
  }
  if (u.includes("/v2/trades")) { calls.trades++; return { ok: true, json: async () => ({ data: trades }) }; }
  if (u.includes("gamma-api")) return { ok: true, json: async () => [] };
  return { ok: false, json: async () => ({}) };
};

{
  const t = "recorder";
  await recordMmReward(NOW);
  let s = await loadMmState();
  expect(calls.rewards === 1 && s.markets.length === 20, t, `universe of 20 placed, got ${s.markets.length}`);
  expect(s.markets.every((m) => m.quote !== null && m.quote.bid === 0.48 && m.quote.ask === 0.52), t, "every market quotes 0.48 / 0.52");

  // a print through the bid of market 24 (a NO buy at 0.54 = YES sale at 0.46)
  trades = [{ transaction_hash: "x", token_id: "no24", price: 0.54, size: 1000, timestamp: 200, outcome_index: 1 }];
  await recordMmReward(NOW + 180_000);
  s = await loadMmState();
  expect(calls.rewards === 1, t, "the universe is not refetched within 6 h");
  const m24 = s.markets.find((m) => m.conditionId === "0xc24")!;
  // every stub market shares the same trades endpoint, so all 20 get the fill
  expect(m24.pos > 0, t, `the through-print fills the bid, pos ${m24.pos}`);
  expect(s.rows.length === 20 && s.rows.every((r) => r.reward > 0), t, "a day row per market with reward accrued");

  // the same prints again: no second fill
  const posBefore = m24.pos;
  await recordMmReward(NOW + 360_000);
  s = await loadMmState();
  expect(s.markets.find((m) => m.conditionId === "0xc24")!.pos === posBefore, t, "a print is consumed once");

  // 6 h later the universe drops market 24 → flattened and removed
  universe = Array.from({ length: 24 }, (_, i) => mkt(i, 100 + i));
  await recordMmReward(NOW + 7 * 3600_000);
  s = await loadMmState();
  expect(calls.rewards === 2, t, "universe refreshed after 6 h");
  expect(!s.markets.some((m) => m.conditionId === "0xc24"), t, "the dropped market is flattened and removed");
  expect(s.rows.some((r) => r.conditionId === "0xc24" && r.mtmDelta < 0), t, "its taker exit is booked");

  throwAll = true;
  let threw = false;
  try { await recordMmReward(NOW + 8 * 3600_000); } catch { threw = true; }
  expect(!threw, t, "a network outage never throws into the tick");
}

const isMain = (() => {
  try {
    const entry = process.argv?.[1] || "";
    return entry.endsWith("mm-reward.test.mts") || entry.endsWith("mm-reward.test.js");
  } catch { return false; }
})();
if (isMain) {
  if (failures.length === 0) { console.log("mm-reward recorder test: all checks passed"); process.exit(0); }
  console.log(`mm-reward recorder test: ${failures.length} failure(s)`);
  for (const f of failures) console.log(`  ✗ [${f.test}] ${f.message}`);
  process.exit(1);
}
export { failures };
