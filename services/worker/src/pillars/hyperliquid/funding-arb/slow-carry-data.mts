// B85b — Hyperliquid funding history for the slow-carry rule (@core/slow-carry.mts).
// One public `fundingHistory` call per coin per tick (~8 days of hourly events,
// < 500 rows). Never throws: a failure returns null and the rule then neither
// enters (incomplete history) nor exits (hold on a feed outage).

import type { FundingEvent } from "@core/carry-backtest.mts";
import { slowCarrySignal, type SlowCarrySignal } from "@core/slow-carry.mts";

const HL_INFO = "https://api.hyperliquid.xyz/info";
const WINDOW_MS = 8 * 86_400_000;

export async function fetchHlFundingEvents(coin: string, now: number): Promise<FundingEvent[] | null> {
  try {
    const res = await fetch(HL_INFO, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "fundingHistory", coin, startTime: now - WINDOW_MS }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const rows = (await res.json()) as unknown;
    if (!Array.isArray(rows)) return null;
    const out: FundingEvent[] = [];
    for (const r of rows as Array<{ time?: unknown; fundingRate?: unknown }>) {
      const t = Number(r?.time), rate = Number(r?.fundingRate);
      if (Number.isFinite(t) && Number.isFinite(rate)) out.push({ t, rate });
    }
    return out;
  } catch {
    return null;
  }
}

/** Slow-carry signals for the given coins; a coin whose history failed maps to null. */
export async function loadSlowCarrySignals(coins: readonly string[], now: number): Promise<Map<string, SlowCarrySignal | null>> {
  const pairs = await Promise.all(
    coins.map(async (c) => {
      const ev = await fetchHlFundingEvents(c, now);
      return [c, ev ? slowCarrySignal(ev, now) : null] as const;
    }),
  );
  return new Map(pairs);
}
