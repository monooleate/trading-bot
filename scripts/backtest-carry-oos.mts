#!/usr/bin/env bun
// B85-2 — always-in funding carry on OUT-OF-SAMPLE venues (pre-registered, sprints.md B85-2).
//
// B85's diagnostic showed always-in beating the B85 rule on Binance and Hyperliquid, but
// that was seen data. This script tests the same rule on venues nobody looked at:
//   C = Bybit USDT perp (8-hour events)   · D = Deribit perpetual (hourly interest_1h)
// Spot leg = Binance daily bars (same cache as B85). Public endpoints only, no keys:
//
//   npx tsx scripts/backtest-carry-oos.mts [--json] [--refresh]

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

const C_START_MIN = Date.UTC(2020, 5, 1);
const D_START = Date.UTC(2020, 0, 1);
const END = Date.UTC(2026, 11, 1);
const LOOKBACK = 10 * DAY_MS;
const ASSETS = ["BTC", "ETH"] as const;
const RULE: CarryParams = { ...PREREG, rule: "always" }; // the pre-registered B85-2 rule

const log = (...a: unknown[]) => { if (!json) console.error(...a); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function getJson(url: string): Promise<any> {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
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

/** Bybit v5 returns ≤ 200 events before endTime, newest first → page backwards. */
async function bybitFunding(sym: string, from: number, to: number): Promise<FundingEvent[]> {
  const out: FundingEvent[] = [];
  let end = to;
  for (;;) {
    const j = await getJson(`https://api.bybit.com/v5/market/funding/history?category=linear&symbol=${sym}&endTime=${end}&limit=200`);
    if (j?.retCode !== 0) throw new Error(`bybit ${sym}: ${j?.retMsg}`);
    const rows: any[] = j.result.list ?? [];
    if (!rows.length) break;
    for (const r of rows) { const t = +r.fundingRateTimestamp; if (t >= from && t < to) out.push({ t, rate: +r.fundingRate }); }
    const oldest = Math.min(...rows.map((r) => +r.fundingRateTimestamp));
    if (oldest <= from || oldest - 1 >= end) break;
    end = oldest - 1;
    await sleep(120);
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Deribit hourly realized funding (interest_1h), fetched in 20-day chunks. */
async function deribitFunding(inst: string, from: number, to: number): Promise<FundingEvent[]> {
  const out = new Map<number, number>();
  for (let s = from; s < to; s += 20 * DAY_MS) {
    const e = Math.min(to, s + 20 * DAY_MS);
    const j = await getJson(`https://www.deribit.com/api/v2/public/get_funding_rate_history?instrument_name=${inst}&start_timestamp=${s}&end_timestamp=${e}`);
    for (const r of j?.result ?? []) if (r.timestamp >= from && r.timestamp < to) out.set(+r.timestamp, +r.interest_1h);
    await sleep(120);
  }
  return [...out].map(([t, rate]) => ({ t, rate })).sort((a, b) => a.t - b.t);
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

const firstFullMonthAfter = (t: number, min: number) => {
  let s = min;
  while (s < t) { const d = new Date(s); s = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); }
  return s;
};

// ── data ──────────────────────────────────────────────────────────────────────
const bars: Record<string, DayBar[]> = {};
const byEv: Record<string, FundingEvent[]> = {};
const drEv: Record<string, FundingEvent[]> = {};
for (const a of ASSETS) {
  log(`[data] ${a}: Binance spot daily, Bybit funding, Deribit funding …`);
  bars[a] = await cached(`binance-spot-1d-${a}`, () => binanceDaily(`${a}USDT`, Date.UTC(2020, 0, 1) - LOOKBACK, END));
  byEv[a] = await cached(`bybit-funding-${a}`, () => bybitFunding(`${a}USDT`, Date.UTC(2019, 11, 1), END));
  drEv[a] = await cached(`deribit-funding-${a}`, () => deribitFunding(`${a}-PERPETUAL`, D_START - LOOKBACK, END));
  const first = (ev: FundingEvent[]) => (ev[0] ? new Date(ev[0].t).toISOString().slice(0, 10) : "—");
  log(`        ${bars[a].length} bars · ${byEv[a].length} Bybit events (from ${first(byEv[a])}) · ${drEv[a].length} Deribit events (from ${first(drEv[a])})`);
}

const cStart = firstFullMonthAfter(Math.max(...ASSETS.map((a) => byEv[a][0]?.t ?? Infinity)) + LOOKBACK, C_START_MIN);
const dataC = Object.fromEntries(ASSETS.map((a) => [a, { ev: byEv[a], bars: bars[a] }]));
const dataD = Object.fromEntries(ASSETS.map((a) => [a, { ev: drEv[a], bars: bars[a] }]));

// ── pre-registered runs (the verdict) + diagnostics ──────────────────────────
const C = runVenue("C · Bybit perp + spot", cStart, dataC, RULE);
const D = runVenue("D · Deribit perp + spot", D_START, dataD, RULE);
const overall = combineVerdicts([C.portfolio.verdict, D.portfolio.verdict]);
const diag = [runVenue("C B85 rule", cStart, dataC, PREREG), runVenue("D B85 rule", D_START, dataD, PREREG)];

if (json) {
  console.log(JSON.stringify({ rule: RULE, end: END, C, D, overall, diag }, null, 2));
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

console.log("B85-2 — always-in carry on out-of-sample venues (pre-registered: BTC+ETH, 0.40% round trip, capital 1.5 N)");
printVenue(C);
printVenue(D);
console.log(`\nB85-2 overall verdict: ${overall}`);
console.log("\n-- diagnostics (not gates): the B85 rule on C/D");
for (const v of diag) console.log(`  ${v.venue.padEnd(12)} ${pct(v.portfolio.annualized).padStart(8)} · worst ${pct(v.portfolio.worstYear).padStart(8)} · in ${pct(v.portfolio.inMarketFrac, 0)}`);
process.exit(0);
