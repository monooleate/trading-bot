// B84 — Polymarket Data API v2 adapter (pure).
//
// v1 (`data-api.polymarket.com/{trades,positions,value,activity,holders}`)
// returns 410 Gone since 2026-12. v2 lives under `/v2/…` and differs in three ways
// that matter to callers:
//   · every response is an envelope: `{ data, pagination? }` (a miss is `data: null` / `[]`);
//   · fields are snake_case (`proxy_wallet`, `condition_id`, `token_id`, `usdc_size`, …);
//   · a few filters changed: trades take `condition` (no `asset`/`market`), positions take
//     `status` (`OPEN` default, `REDEEMABLE` for claimables) and `filter_amount` instead of
//     `sizeThreshold`, the leaderboard takes `time_period` (`day|week|month|all`).
// The mappers below keep the old camelCase names ALONGSIDE the v2 ones, so the existing
// consumers (which read `proxyWallet`, `conditionId`, `cashAmount`, …) keep working.
// Spec: https://data-api.polymarket.com/v2/openapi.json

export const DATA_API_V2 = "https://data-api.polymarket.com/v2";

type Row = Record<string, unknown>;

/** Rows of a v2 envelope; tolerates a bare array, `data: null` and junk (→ []). */
export function v2Rows(json: unknown): Row[] {
  const d = Array.isArray(json) ? json : (json as { data?: unknown } | null)?.data;
  return Array.isArray(d) ? d.filter((r): r is Row => !!r && typeof r === "object") : [];
}

/** Object payload of a v2 envelope (`/v2/value`, `/v2/leaderboard?user=`), else null. */
export function v2Object(json: unknown): Row | null {
  const d = (json as { data?: unknown } | null)?.data;
  return d && typeof d === "object" && !Array.isArray(d) ? (d as Row) : null;
}

/** A v2 trade or activity row with the v1 camelCase aliases added. */
export function v2TradeToV1(r: Row): Row {
  return {
    ...r,
    proxyWallet: r.proxy_wallet,
    conditionId: r.condition_id,
    market: r.condition_id,
    asset: r.token_id,
    outcomeIndex: r.outcome_index,
    transactionHash: r.transaction_hash,
    eventSlug: r.event_slug,
    ...(r.usdc_size !== undefined ? { usdcSize: r.usdc_size, cashAmount: r.usdc_size } : {}),
  };
}

/** A v2 position row in the v1 `/positions` shape (plus the v2 fields). */
export function v2PositionToV1(r: Row): Row {
  return {
    ...r,
    proxyWallet: r.proxy_wallet,
    conditionId: r.condition_id,
    asset: r.token_id,
    size: r.current_size,
    avgPrice: r.avg_price,
    curPrice: r.current_price,
    currentValue: r.current_value,
    cashPnl: r.unrealized_pnl,
    realizedPnl: r.realized_pnl,
    endDate: r.end_date,
    outcomeIndex: r.outcome_index,
  };
}

/** A v2 leaderboard row with the aliases the old consumers look for. */
export function v2LeaderToV1(r: Row): Row {
  return { ...r, proxyWalletAddress: r.user_id, address: r.user_id, userName: r.user_name };
}

/** v1-style window ("1d", "7d", "30d", "all", …) → v2 `time_period`. */
export function v2TimePeriod(window: string): "day" | "week" | "month" | "all" {
  const w = window.trim().toLowerCase();
  if (w === "all") return "all";
  const n = parseInt(w, 10);
  if (w.startsWith("day") || n === 1) return "day";
  if (w.startsWith("week") || (n > 1 && n <= 7)) return "week";
  if (w.startsWith("month") || (n > 7 && n <= 31)) return "month";
  return n > 31 ? "all" : "week";
}
