// services/worker/src/recorders/mm-reward.mts
//
// B82 — forward recorder for the SHADOW liquidity-reward market maker
// (@core/mm-reward.mts holds the pure model, sprints.md B82 the pre-registration).
// Measurement only: no order is placed, no session or knob is touched. Every
// function is best-effort and non-throwing — a recorder failure must never break
// the worker tick (same doctrine as the OI / CLOB-book recorders).
//
// Per tick: refresh the universe every 6 h (top 20 reward markets by daily rate,
// end ≥ 48 h away), then for each tracked market fetch the book + the new prints
// and step the shadow quoter; markets that left the universe are flattened at
// taker prices; a market whose book vanished is settled from Gamma.
//
// Not backfillable: the book (and so the reward share) of the past minutes is
// gone. Env-gated, default OFF: RECORD_MM_REWARD=true|1.

import { getStore } from "@netlify/blobs";
import { fetchGammaYesResolution } from "@core/prediction-ledger.mts";
import {
  stepMarket,
  flattenMarket,
  settleMarket,
  toYesTrade,
  type Level,
  type MmDayRow,
  type MmMarketState,
  type YesTrade,
} from "@core/mm-reward.mts";
import { CLOB_API, DATA_API } from "../pillars/shared/config.mts";

const STORE = "mm-reward-shadow";
const KEY = "v1";
export const UNIVERSE_K = 20;
const UNIVERSE_REFRESH_MS = 6 * 3600_000;
const MIN_TIME_TO_END_MS = 48 * 3600_000;
const ROWS_CAP = 8000;
const CONCURRENCY = 5;
const TIMEOUT_MS = 6000;

export interface MmSaved { universeAt: number; markets: MmMarketState[]; rows: MmDayRow[] }

export async function loadMmState(): Promise<MmSaved> {
  try {
    const raw = await getStore(STORE).get(KEY);
    if (!raw) return { universeAt: 0, markets: [], rows: [] };
    const p = JSON.parse(raw as string);
    return {
      universeAt: Number(p?.universeAt) || 0,
      markets: Array.isArray(p?.markets) ? p.markets : [],
      rows: Array.isArray(p?.rows) ? p.rows : [],
    };
  } catch {
    return { universeAt: 0, markets: [], rows: [] };
  }
}

async function saveMmState(s: MmSaved): Promise<void> {
  try {
    const rows = s.rows.length > ROWS_CAP ? [...s.rows].sort((a, b) => b.day.localeCompare(a.day)).slice(0, ROWS_CAP) : s.rows;
    await getStore(STORE).set(KEY, JSON.stringify({ ...s, rows, savedAt: new Date().toISOString() }));
  } catch { /* best-effort */ }
}

async function getJson(url: string): Promise<any | null> {
  try {
    const res = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

/** "2027-02-01 04:59:00+00" → ms (the rewards API's end_date format), or null. */
export function parseEndDate(s: unknown): number | null {
  if (typeof s !== "string" || !s) return null;
  const iso = s.replace(" ", "T").replace(/\+00$/, "+00:00");
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

export interface UniverseEntry { conditionId: string; slug: string; yesTokenId: string; endDate: string | null; ratePerDay: number; v: number; minSize: number }

/** Pure: pick the pre-registered universe from a rewards/markets/multi page. */
export function pickUniverse(data: any[], now: number, k = UNIVERSE_K): UniverseEntry[] {
  const out: UniverseEntry[] = [];
  for (const m of data ?? []) {
    const rate = (m?.rewards_config ?? []).reduce((a: number, c: any) => a + (Number(c?.rate_per_day) || 0), 0);
    const v = Number(m?.rewards_max_spread) / 100;
    const minSize = Number(m?.rewards_min_size) || 0;
    const end = parseEndDate(m?.end_date);
    const yes = (m?.tokens ?? []).find((t: any) => String(t?.outcome).toLowerCase() === "yes") ?? m?.tokens?.[0];
    if (!(rate > 0) || !(v > 0) || !yes?.token_id || !m?.condition_id) continue;
    if (end === null || end - now < MIN_TIME_TO_END_MS) continue;
    out.push({ conditionId: m.condition_id, slug: String(m.market_slug ?? ""), yesTokenId: String(yes.token_id), endDate: new Date(end).toISOString(), ratePerDay: rate, v, minSize });
  }
  return out.sort((a, b) => b.ratePerDay - a.ratePerDay).slice(0, k);
}

async function fetchBook(tokenId: string): Promise<{ bids: Level[]; asks: Level[]; tick: number } | null> {
  const raw = await getJson(`${CLOB_API}/book?token_id=${encodeURIComponent(tokenId)}`);
  if (!raw) return null;
  const parse = (arr: any): Level[] =>
    Array.isArray(arr)
      ? arr.map((l: any) => ({ price: parseFloat(l?.price), size: parseFloat(l?.size) }))
          .filter((l: Level) => Number.isFinite(l.price) && Number.isFinite(l.size) && l.size > 0)
      : [];
  const bids = parse(raw.bids), asks = parse(raw.asks);
  if (!bids.length && !asks.length) return null;
  const tick = parseFloat(raw.tick_size);
  return { bids, asks, tick: Number.isFinite(tick) && tick > 0 ? tick : 0.01 };
}

/**
 * Pure: the prints not yet consumed (newer than lastTradeTs, or same second but
 * unseen), YES-equivalent, plus the new watermark. On the first observation the
 * history is only used to set the watermark (nothing rested before).
 */
export function newTrades(raw: any[], s: Pick<MmMarketState, "lastTradeTs" | "seenTradeIds" | "lastTs">): { trades: YesTrade[]; lastTradeTs: number; seenTradeIds: string[] } {
  const parsed = (raw ?? []).map((t: any) => ({
    id: `${t?.transaction_hash}:${t?.token_id}:${t?.price}:${t?.size}`,
    price: Number(t?.price), size: Number(t?.size), ts: Number(t?.timestamp), outcomeIndex: Number(t?.outcome_index),
  })).filter((t) => Number.isFinite(t.ts));
  const maxTs = parsed.reduce((a, t) => Math.max(a, t.ts), s.lastTradeTs);
  const seen = new Set(s.seenTradeIds);
  const fresh = s.lastTs === null ? [] : parsed.filter((t) => t.ts > s.lastTradeTs || (t.ts === s.lastTradeTs && !seen.has(t.id)));
  const atMax = parsed.filter((t) => t.ts === maxTs).map((t) => t.id);
  return {
    trades: fresh.map(toYesTrade).filter((t): t is YesTrade => t !== null),
    lastTradeTs: maxTs,
    seenTradeIds: maxTs === s.lastTradeTs ? [...new Set([...s.seenTradeIds, ...atMax])].slice(-200) : atMax.slice(-200),
  };
}

async function inBatches<T>(items: T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += n) await Promise.all(items.slice(i, i + n).map(fn));
}

const fresh = (u: UniverseEntry): MmMarketState => ({
  ...u, inUniverse: true, pos: 0, cash: 0, quote: null, lastTs: null, lastMid: null,
  lastTradeTs: 0, seenTradeIds: [], status: "active",
});

/** One recorder pass. Best-effort; never throws. */
export async function recordMmReward(now = Date.now()): Promise<void> {
  try {
    const st = await loadMmState();
    let markets = st.markets;

    if (now - st.universeAt >= UNIVERSE_REFRESH_MS) {
      const page = await getJson(`${CLOB_API}/rewards/markets/multi?order_by=rate_per_day&position=DESC&page_size=100`);
      if (page && Array.isArray(page.data)) {
        const uni = pickUniverse(page.data, now);
        if (uni.length) {
          markets = markets.map((m) => {
            const u = uni.find((x) => x.conditionId === m.conditionId);
            // a returning market resumes quoting with refreshed reward parameters
            return u ? { ...m, ...u, inUniverse: true, status: "active" as const } : { ...m, inUniverse: false };
          });
          for (const u of uni) if (!markets.some((m) => m.conditionId === u.conditionId)) markets.push(fresh(u));
          st.universeAt = now;
        }
      }
    }

    const rows = st.rows;
    const work = markets.filter((m) => m.status === "active" || (m.status !== "settled" && Math.abs(m.pos) > 1e-9));
    const updated = new Map<string, MmMarketState>();
    await inBatches(work, CONCURRENCY, async (m) => {
      try {
        const book = await fetchBook(m.yesTokenId);
        if (!book) {
          // no book: the market may have resolved early → settle from Gamma
          if (Math.abs(m.pos) > 1e-9 || m.lastMid !== null) {
            const yes = await fetchGammaYesResolution(m.conditionId);
            if (yes === 0 || yes === 1) updated.set(m.conditionId, settleMarket(m, yes, now, rows));
          }
          return;
        }
        const bestBid = book.bids.length ? Math.max(...book.bids.map((l) => l.price)) : null;
        const bestAsk = book.asks.length ? Math.min(...book.asks.map((l) => l.price)) : null;
        if (!m.inUniverse) {
          updated.set(m.conditionId, flattenMarket(m, { bestBid, bestAsk }, now, rows));
          return;
        }
        const tr = await getJson(`${DATA_API}/v2/trades?condition=${encodeURIComponent(m.conditionId)}&limit=500`);
        const nt = newTrades(Array.isArray(tr?.data) ? tr.data : [], m);
        const stepped = stepMarket(m, { bids: book.bids, asks: book.asks, tick: book.tick, trades: nt.trades, now, quoteNew: true }, rows);
        updated.set(m.conditionId, { ...stepped, lastTradeTs: nt.lastTradeTs, seenTradeIds: nt.seenTradeIds });
      } catch { /* skip this market this tick */ }
    });

    markets = markets
      .map((m) => updated.get(m.conditionId) ?? m)
      // keep: universe members, and anything still holding inventory
      .filter((m) => m.inUniverse || (m.status !== "settled" && m.status !== "flat"));
    await saveMmState({ universeAt: st.universeAt, markets, rows });
  } catch { /* never break the tick */ }
}
