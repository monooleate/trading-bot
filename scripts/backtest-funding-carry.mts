#!/usr/bin/env bun
// B85 — slow funding-carry backtest on public funding history (pre-registered).
//
// Answers the pre-registered question (sprints.md B85): does a slow BTC/ETH carry
// (long spot + short perp, ≥ 14-day hold, 0.40% round trip, capital 1.5 N) beat
// the costs and a 4%/yr hurdle on Binance (2020–) and on Hyperliquid (2023–)?
// Public endpoints only, no keys, no DB; runs anywhere:
//
//   npx tsx scripts/backtest-funding-carry.mts [--json] [--refresh]
//
// Data is cached under .cache/funding-carry/ (git-ignored); --refresh re-downloads.
// The verdict uses ONLY the pre-registered parameters (PREREG). The maker-cost,
// always-in and bot-like rows are diagnostics, not gates.

import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  DAY_MS,
  PREREG,
  simulateCarry,
  portfolioDaily,
  summarizeCarry,
  combineVerdicts,
  type CarryParams,
  type CarrySummary,
  type DayBar,
  type FundingEvent,
} from "../packages/core/src/carry-backtest.mts";

const json = process.argv.includes("--json");
const refresh = process.argv.includes("--refresh");
const CACHE = join(process.cwd(), ".cache", "funding-carry");
mkdirSync(CACHE, { recursive: true });

const A_START = Date.UTC(2020, 0, 1);
const B_START_MIN = Date.UTC(2023, 5, 1);
const END = Date.UTC(2026, 11, 1);
const LOOKBACK = 10 * DAY_MS;
const ASSETS = ["BTC", "ETH"] as const;

const log = (...a: unknown[]) => { if (!json) console.error(...a); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function getJson(url: string, init?: RequestInit): Promise<any> {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
      if (res.status === 429 || res.status >= 500) { await sleep(2000 * (attempt + 1)); continue; }
      if (!res.ok) throw new Error(`${res.status} ${url}`);
      return await res.json();
    } catch (e) {
      if (attempt === 3) throw e;
      await sleep(1500 * (attempt + 1));
    }
  }
}

async function cached<T>(name: string, load: () => Promise<T>): Promise<T> {
  const f = join(CACHE, `${name}.json`);
  if (!refresh && existsSync(f)) return JSON.parse(readFileSync(f, "utf8")) as T;
  const v = await load();
  writeFileSync(f, JSON.stringify(v));
  return v;
}

async function binanceFunding(sym: string, from: number, to: number): Promise<FundingEvent[]> {
  const out: FundingEvent[] = [];
  let s = from;
  while (s < to) {
    const rows: any[] = await getJson(`https://fapi.binance.com/fapi/v1/fundingRate?symbol=${sym}&startTime=${s}&endTime=${to}&limit=1000`);
    if (!rows.length) break;
    for (const r of rows) out.push({ t: +r.fundingTime, rate: +r.fundingRate });
    s = +rows[rows.length - 1].fundingTime + 1;
    if (rows.length < 1000) break;
    await sleep(150);
  }
  return out;
}

async function binanceDaily(sym: string, from: number, to: number): Promise<DayBar[]> {
  const out: DayBar[] = [];
  let s = from;
  while (s < to) {
    const rows: any[] = await getJson(`https://api.binance.com/api/v3/klines?symbol=${sym}&interval=1d&startTime=${s}&endTime=${to}&limit=1000`);
    if (!rows.length) break;
    for (const k of rows) out.push({ t: +k[0], open: +k[1], high: +k[2], close: +k[4] });
    s = +rows[rows.length - 1][0] + DAY_MS;
    if (rows.length < 1000) break;
    await sleep(150);
  }
  return out;
}

async function hlFunding(coin: string, from: number, to: number): Promise<FundingEvent[]> {
  const out: FundingEvent[] = [];
  let s = from;
  while (s < to) {
    const rows: any[] = await getJson("https://api.hyperliquid.xyz/info", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "fundingHistory", coin, startTime: s, endTime: to }),
    });
    if (!rows.length) break;
    for (const r of rows) out.push({ t: +r.time, rate: +r.fundingRate });
    const last = +rows[rows.length - 1].time;
    if (last + 1 <= s) break;
    s = last + 1;
    if (rows.length < 500) break;
    await sleep(250);
  }
  return out;
}

interface VenueRun {
  venue: string;
  start: number;
  perAsset: Record<string, { trades: number; liquidations: number; rebalances: number; funding: number; costs: number; summary: CarrySummary }>;
  portfolio: CarrySummary;
}

function runVenue(venue: string, start: number, data: Record<string, { ev: FundingEvent[]; bars: DayBar[] }>, p: CarryParams): VenueRun {
  const perAsset: VenueRun["perAsset"] = {};
  const dailies = [];
  for (const a of ASSETS) {
    const r = simulateCarry(data[a].ev, data[a].bars, start, END, p);
    dailies.push(r.daily);
    perAsset[a] = { trades: r.trades, liquidations: r.liquidations, rebalances: r.rebalances, funding: r.funding, costs: r.costs, summary: summarizeCarry(r.daily) };
  }
  return { venue, start, perAsset, portfolio: summarizeCarry(portfolioDaily(dailies)) };
}

// ── data ──────────────────────────────────────────────────────────────────────
const bars: Record<string, DayBar[]> = {};
const bnEv: Record<string, FundingEvent[]> = {};
const hlEv: Record<string, FundingEvent[]> = {};
for (const a of ASSETS) {
  log(`[data] ${a}: Binance spot daily, Binance funding, Hyperliquid funding …`);
  bars[a] = await cached(`binance-spot-1d-${a}`, () => binanceDaily(`${a}USDT`, A_START - LOOKBACK, END));
  bnEv[a] = await cached(`binance-funding-${a}`, () => binanceFunding(`${a}USDT`, A_START - LOOKBACK, END));
  hlEv[a] = await cached(`hl-funding-${a}`, () => hlFunding(a, B_START_MIN - LOOKBACK - 60 * DAY_MS, END));
  log(`        ${bars[a].length} bars · ${bnEv[a].length} Binance events · ${hlEv[a].length} HL events (from ${hlEv[a][0] ? new Date(hlEv[a][0].t).toISOString().slice(0, 10) : "—"})`);
}

// B window: 2023-06-01, or the first full UTC month with HL data for every asset (+ lookback)
const hlFirst = Math.max(...ASSETS.map((a) => hlEv[a][0]?.t ?? Infinity));
let bStart = B_START_MIN;
while (bStart < hlFirst + LOOKBACK) { const d = new Date(bStart); bStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); }

const dataA = Object.fromEntries(ASSETS.map((a) => [a, { ev: bnEv[a], bars: bars[a] }]));
const dataB = Object.fromEntries(ASSETS.map((a) => [a, { ev: hlEv[a], bars: bars[a] }]));

// ── pre-registered runs (the verdict) + diagnostics ──────────────────────────
const A = runVenue("A · Binance perp + spot", A_START, dataA, PREREG);
const B = runVenue("B · Hyperliquid perp + Binance spot", bStart, dataB, PREREG);
const overall = combineVerdicts([A.portfolio.verdict, B.portfolio.verdict]);

const diag = {
  maker: [runVenue("A maker", A_START, dataA, { ...PREREG, costPerSide: 0.001 }), runVenue("B maker", bStart, dataB, { ...PREREG, costPerSide: 0.001 })],
  always: [runVenue("A always-in", A_START, dataA, { ...PREREG, rule: "always" }), runVenue("B always-in", bStart, dataB, { ...PREREG, rule: "always" })],
  botlike: [runVenue("A bot-like 1d", A_START, dataA, { ...PREREG, rule: "botlike" }), runVenue("B bot-like 1d", bStart, dataB, { ...PREREG, rule: "botlike" })],
};

if (json) {
  console.log(JSON.stringify({ prereg: PREREG, end: END, A, B, overall, diag }, null, 2));
  process.exit(0);
}

const pct = (x: number | null | undefined, d = 2) => (x === null || x === undefined ? "—" : `${(x * 100).toFixed(d)}%`);
const ci = (s: CarrySummary) => (s.ci90 ? `[${pct(s.ci90[0])}, ${pct(s.ci90[1])}]` : "—");

function printVenue(v: VenueRun) {
  console.log(`\n== ${v.venue} · ${new Date(v.start).toISOString().slice(0, 10)} → ${new Date(END).toISOString().slice(0, 10)}`);
  for (const a of ASSETS) {
    const x = v.perAsset[a];
    console.log(`  ${a}: ann ${pct(x.summary.annualized).padStart(7)} · in-market ${pct(x.summary.inMarketFrac, 0).padStart(4)} · entries ${String(x.trades).padStart(3)} · funding ${pct(x.funding)} · costs ${pct(x.costs)} of N · rebal ${x.rebalances} · liq ${x.liquidations}`);
  }
  const s = v.portfolio;
  console.log(`  portfolio: annualized ${pct(s.annualized)} · 90% CI ${ci(s)} · worst year ${pct(s.worstYear)} · months ${s.months} → ${s.verdict}`);
  console.log(`  years: ${s.years.map((y) => `${y.key} ${pct(y.ret)}`).join(" · ")}`);
}

console.log("B85 — slow funding carry (pre-registered: BTC+ETH, ≥14 d hold, entry 2× round-trip, 0.40% round trip, capital 1.5 N)");
printVenue(A);
printVenue(B);
console.log(`\nB85 overall verdict: ${overall}`);
console.log(
  overall === "PROMISING"
    ? "→ PROMISING: B85b (switch the paper F-Arb to this rule behind a default-OFF knob) is worth building. Live stays B20-gated."
    : overall === "MARGINAL"
      ? "→ MARGINAL: positive but below the pre-registered bar. No live; no re-tuning (a new parameter set is a new trial)."
      : "→ FAIL: the carry does not survive the costs. Close B85; no re-tuning.",
);

console.log("\n-- diagnostics (not gates): portfolio annualized · worst year · in-market");
for (const [name, runs] of Object.entries(diag)) {
  for (const v of runs) console.log(`  ${v.venue.padEnd(16)} ${pct(v.portfolio.annualized).padStart(8)} · worst ${pct(v.portfolio.worstYear).padStart(8)} · in ${pct(v.portfolio.inMarketFrac, 0)}`);
  void name;
}
process.exit(0);
