// packages/core/src/polymarket-data-v2.test.mts
//
// Regression guard for the B84 Data API v2 adapter. Pure, no I/O. Fixtures are
// trimmed copies of live v2 rows (2026-12-04).
// Run: npx tsx packages/core/src/polymarket-data-v2.test.mts

import {
  v2Rows,
  v2Object,
  v2TradeToV1,
  v2PositionToV1,
  v2LeaderToV1,
  v2TimePeriod,
} from "./polymarket-data-v2.mts";

interface Failure { test: string; message: string; }
const failures: Failure[] = [];
function expect(cond: boolean, test: string, message: string) {
  if (!cond) failures.push({ test, message });
}

const TRADE = {
  proxy_wallet: "0x80a8", side: "BUY", token_id: "4937", condition_id: "0x0117",
  size: 5, price: 0.4, timestamp: 1796388401, outcome_index: 0, transaction_hash: "0x1db0", event_slug: "btc",
};

// ── envelope ─────────────────────────────────────────────────────────────────
{
  const t = "v2Rows";
  expect(v2Rows({ data: [TRADE], pagination: { has_more: false } }).length === 1, t, "unwraps data[]");
  expect(v2Rows({ data: null }).length === 0, t, "a documented miss (data: null) is []");
  expect(v2Rows([TRADE]).length === 1, t, "tolerates a bare array");
  // negative control: the v1-retired error body must not look like rows
  expect(v2Rows({ error: "Data API v1 has been retired" }).length === 0, t, "an error body is []");
  expect(v2Rows({ data: [null, 3, TRADE] }).length === 1, t, "drops non-object rows");
  expect(v2Rows(null).length === 0 && v2Rows("x").length === 0, t, "junk is []");
}
{
  const t = "v2Object";
  expect(v2Object({ data: { proxy_wallet: "0x1", value: 12.5 } })?.value === 12.5, t, "unwraps the /value object");
  expect(v2Object({ data: [TRADE] }) === null, t, "an array payload is not an object");
}

// ── field aliases ────────────────────────────────────────────────────────────
{
  const t = "v2TradeToV1";
  const r = v2TradeToV1(TRADE);
  expect(r.proxyWallet === "0x80a8" && r.conditionId === "0x0117" && r.market === "0x0117", t, "wallet + condition aliases");
  expect(r.asset === "4937" && r.outcomeIndex === 0 && r.transactionHash === "0x1db0", t, "token/outcome/tx aliases");
  expect(r.price === 0.4 && r.size === 5 && r.side === "BUY", t, "v2 fields kept as they are");
  expect(!("cashAmount" in r), t, "a trade has no cash amount");
  const a = v2TradeToV1({ ...TRADE, type: "REDEEM", usdc_size: 40.82 });
  expect(a.cashAmount === 40.82 && a.usdcSize === 40.82, t, "an activity row exposes usdc_size as cashAmount");
}
{
  const t = "v2PositionToV1";
  const p = v2PositionToV1({
    proxy_wallet: "0x17b8", token_id: "5464", condition_id: "0x1474", current_size: 0.9909,
    avg_price: 0.9699, current_price: 1, current_value: 0.9909, realized_pnl: -2.5978,
    unrealized_pnl: 0.0296, redeemable: true, end_date: "2026-11-30",
  });
  expect(p.size === 0.9909 && p.avgPrice === 0.9699 && p.curPrice === 1, t, "size/avgPrice/curPrice");
  expect(p.conditionId === "0x1474" && p.asset === "5464" && p.redeemable === true, t, "ids + redeemable");
  expect(p.cashPnl === 0.0296 && p.realizedPnl === -2.5978, t, "pnl fields");
}
{
  const t = "v2LeaderToV1";
  const l = v2LeaderToV1({ rank: 1, user_id: "0x629c", pnl: 10, volume: 20, user_name: "x" });
  expect(l.proxyWalletAddress === "0x629c" && l.address === "0x629c" && l.pnl === 10, t, "wallet alias");
}
{
  const t = "v2TimePeriod";
  expect(v2TimePeriod("1d") === "day", t, "1d → day");
  expect(v2TimePeriod("7d") === "week", t, "7d → week");
  expect(v2TimePeriod("30d") === "month", t, "30d → month");
  expect(v2TimePeriod("all") === "all" && v2TimePeriod("365d") === "all", t, "all / long → all");
}

const isMain = (() => {
  try {
    const entry = process.argv?.[1] || "";
    return entry.endsWith("polymarket-data-v2.test.mts") || entry.endsWith("polymarket-data-v2.test.js");
  } catch { return false; }
})();
if (isMain) {
  if (failures.length === 0) { console.log("polymarket-data-v2.test: all checks passed"); process.exit(0); }
  console.log(`polymarket-data-v2.test: ${failures.length} failure(s)`);
  for (const f of failures) console.log(`  ✗ [${f.test}] ${f.message}`);
  process.exit(1);
}
export { failures };
