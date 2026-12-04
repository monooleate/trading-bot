// B85 — slow funding-carry backtest (pure, no I/O).
//
// Delta-neutral carry: long N spot + short N perp, the short leg receives the
// perp funding (`+rate × N` per funding event; a negative rate is paid). The
// rule, costs and verdict are PRE-REGISTERED in internal-docs/roadmap/sprints.md
// (B85) before the first run — `PREREG` below must match that text, and it is not
// to be tuned. Doc: internal-docs/math/42-funding-carry-backtest.md.
//
// Timing (no look-ahead): one decision per UTC day at its 00:00 boundary D. The
// signal reads funding events with t ≤ D (settled by then); a position held over
// day D accrues the events in (D, D + 1 day]. Costs are booked on the day they
// are paid; capital is 1.5 N (spot + 2× perp margin) whether in or out, idle = 0%.

export const DAY_MS = 86_400_000;

export interface FundingEvent { t: number; rate: number }      // ms epoch, per-event rate (fraction of notional)
export interface DayBar { t: number; open: number; high: number; close: number } // t = UTC day start

export type CarryRule = "carry" | "always" | "botlike";

export interface CarryParams {
  rule: CarryRule;
  minHoldDays: number;       // carry: no exit before this
  entryLookbackDays: number; // carry: trailing window of the entry signal
  exitLookbackDays: number;  // carry: trailing window of the exit signal
  entryCostMult: number;     // carry: expected carry over minHold must be ≥ this × round-trip cost
  costPerSide: number;       // fraction of N per entry or exit (both legs, incl. slippage)
  marginFrac: number;        // perp margin as a fraction of N (2× leverage → 0.5)
  rebalanceUp: number;       // close ≥ this × ref → rebalance
  rebalanceCost: number;     // fraction of N per rebalance
  liqUp: number;             // high ≥ this × ref → liquidation
  liqLoss: number;           // fraction of N lost on liquidation
}

/** The pre-registered B85 parameters (sprints.md). Do not tune — a change is a new trial. */
export const PREREG: CarryParams = {
  rule: "carry",
  minHoldDays: 14,
  entryLookbackDays: 7,
  exitLookbackDays: 3,
  entryCostMult: 2,
  costPerSide: 0.002,
  marginFrac: 0.5,
  rebalanceUp: 1.25,
  rebalanceCost: 0.002,
  liqUp: 1.45,
  liqLoss: 0.375,
};

export interface DayResult { day: number; ret: number; inMarket: boolean }
export interface CarryResult {
  daily: DayResult[];
  trades: number;        // entries
  liquidations: number;
  rebalances: number;
  funding: number;       // Σ funding received, in N
  costs: number;         // Σ costs paid (entry/exit/rebalance/liquidation), in N
}

/** Σ rate over events with lo < t ≤ hi. `events` must be sorted by t. */
export function sumWindow(events: FundingEvent[], lo: number, hi: number): number {
  let s = 0;
  // binary search for the first t > lo
  let a = 0, b = events.length;
  while (a < b) { const m = (a + b) >> 1; if (events[m].t <= lo) a = m + 1; else b = m; }
  for (let i = a; i < events.length && events[i].t <= hi; i++) s += events[i].rate;
  return s;
}

export const utcDayStart = (t: number): number => Math.floor(t / DAY_MS) * DAY_MS;

/** Simulates one asset over the UTC days [start, end). */
export function simulateCarry(
  events: FundingEvent[],
  bars: DayBar[],
  start: number,
  end: number,
  p: CarryParams = PREREG,
): CarryResult {
  const ev = [...events].sort((x, y) => x.t - y.t);
  const barOf = new Map<number, DayBar>(bars.map((b) => [utcDayStart(b.t), b]));
  const capital = 1 + p.marginFrac;
  const out: CarryResult = { daily: [], trades: 0, liquidations: 0, rebalances: 0, funding: 0, costs: 0 };

  let held = false;
  let entryDay = 0;
  let ref = 0;

  for (let D = utcDayStart(start); D < end; D += DAY_MS) {
    let pnl = 0;
    const bar = barOf.get(D);

    // 1) decision at D (signal: events t ≤ D)
    if (held) {
      let exit = false;
      if (p.rule === "carry") {
        exit = (D - entryDay) / DAY_MS >= p.minHoldDays && sumWindow(ev, D - p.exitLookbackDays * DAY_MS, D) < 0;
      } else if (p.rule === "botlike") {
        exit = true;
      }
      if (exit) { pnl -= p.costPerSide; out.costs += p.costPerSide; held = false; }
    }
    if (!held) {
      let enter = false;
      if (p.rule === "carry") {
        const expected = sumWindow(ev, D - p.entryLookbackDays * DAY_MS, D) * (p.minHoldDays / p.entryLookbackDays);
        enter = expected >= p.entryCostMult * 2 * p.costPerSide;
      } else if (p.rule === "always") {
        enter = true;
      } else {
        enter = sumWindow(ev, D - DAY_MS, D) > 0;
      }
      if (enter && bar) {
        pnl -= p.costPerSide; out.costs += p.costPerSide;
        held = true; entryDay = D; ref = bar.open; out.trades++;
      }
    }

    // 2) the day: funding over (D, D+1d], then the margin checks on the day's bar
    const inMarket = held;
    if (held) {
      const f = sumWindow(ev, D, D + DAY_MS);
      pnl += f; out.funding += f;
      if (bar && ref > 0) {
        if (bar.high >= p.liqUp * ref) {
          const loss = p.liqLoss + p.costPerSide;
          pnl -= loss; out.costs += loss; out.liquidations++; held = false;
        } else if (bar.close >= p.rebalanceUp * ref) {
          pnl -= p.rebalanceCost; out.costs += p.rebalanceCost; out.rebalances++; ref = bar.close;
        }
      }
    }
    out.daily.push({ day: D, ret: pnl / capital, inMarket });
  }
  return out;
}

/** Equal-weight portfolio of per-asset daily results (same day grid). */
export function portfolioDaily(assets: DayResult[][]): DayResult[] {
  if (assets.length === 0) return [];
  const n = assets.length;
  return assets[0].map((d, i) => ({
    day: d.day,
    ret: assets.reduce((s, a) => s + (a[i]?.ret ?? 0), 0) / n,
    inMarket: assets.some((a) => a[i]?.inMarket),
  }));
}

const monthKey = (t: number): string => new Date(t).toISOString().slice(0, 7);
const yearKey = (t: number): string => new Date(t).toISOString().slice(0, 4);

export function bucketSum(daily: DayResult[], key: (t: number) => string): { key: string; ret: number }[] {
  const m = new Map<string, number>();
  for (const d of daily) m.set(key(d.day), (m.get(key(d.day)) ?? 0) + d.ret);
  return [...m.entries()].map(([k, ret]) => ({ key: k, ret }));
}

/** Deterministic PRNG (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 90% CI of mean(x) × scale by circular block bootstrap. */
export function blockBootstrapCI(x: number[], block: number, reps: number, seed: number, scale = 1): [number, number] | null {
  const n = x.length;
  if (n < 2) return null;
  const r = rng(seed);
  const stats: number[] = [];
  for (let k = 0; k < reps; k++) {
    let s = 0, c = 0;
    while (c < n) {
      const i0 = Math.floor(r() * n);
      for (let j = 0; j < block && c < n; j++, c++) s += x[(i0 + j) % n];
    }
    stats.push((s / n) * scale);
  }
  stats.sort((a, b) => a - b);
  return [stats[Math.floor(0.05 * (reps - 1))], stats[Math.ceil(0.95 * (reps - 1))]];
}

export type CarryVerdict = "PROMISING" | "MARGINAL" | "FAIL";

export interface CarrySummary {
  months: number;
  annualized: number;              // mean monthly × 12
  ci90: [number, number] | null;   // of the annualized mean
  years: { key: string; ret: number }[];
  worstYear: number;
  inMarketFrac: number;
  verdict: CarryVerdict;
}

export const HURDLE_ANNUAL = 0.04;
export const WORST_YEAR_FLOOR = -0.02;

export function summarizeCarry(daily: DayResult[]): CarrySummary {
  const months = bucketSum(daily, monthKey).map((m) => m.ret);
  const years = bucketSum(daily, yearKey);
  const annualized = months.length ? (months.reduce((a, b) => a + b, 0) / months.length) * 12 : 0;
  const ci90 = blockBootstrapCI(months, 3, 10_000, 42, 12);
  const worstYear = years.length ? Math.min(...years.map((y) => y.ret)) : 0;
  const inMarketFrac = daily.length ? daily.filter((d) => d.inMarket).length / daily.length : 0;
  const verdict: CarryVerdict =
    annualized >= HURDLE_ANNUAL && ci90 !== null && ci90[0] > 0 && worstYear >= WORST_YEAR_FLOOR
      ? "PROMISING"
      : annualized > 0 ? "MARGINAL" : "FAIL";
  return { months: months.length, annualized, ci90, years, worstYear, inMarketFrac, verdict };
}

const RANK: Record<CarryVerdict, number> = { FAIL: 0, MARGINAL: 1, PROMISING: 2 };
/** B85 overall: PROMISING only if every venue is; otherwise the worst venue verdict. */
export function combineVerdicts(vs: CarryVerdict[]): CarryVerdict {
  return vs.reduce((w, v) => (RANK[v] < RANK[w] ? v : w), "PROMISING" as CarryVerdict);
}
