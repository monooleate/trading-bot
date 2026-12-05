// Known data outages — the "mark" on ledger rows that were written while an input
// was silently missing. Historical rows are NOT rewritten; consumers ask this
// registry instead, so a cross-window comparison can see (or drop) the affected
// rows. Pure, no I/O. Add an entry whenever a post-mortem measures a gap.

export interface DataOutage {
  id: string;
  signal: string;          // the missing input (signal-combiner key or feed name)
  categories: string[];    // ledger categories whose rows were affected
  from: string;            // ISO, last good value (exclusive)
  to: string;              // ISO, first good value again (exclusive)
  note: string;
  ref: string;             // where the measurement is documented
}

export const DATA_OUTAGES: readonly DataOutage[] = [
  {
    id: "B84-apex-v1-410",
    signal: "apex_consensus",
    categories: ["crypto"],
    from: "2026-11-02T22:14:00Z",
    to: "2026-12-04T19:26:00Z",
    note: "Polymarket data-api v1 retired (HTTP 410): the combiner ran without the apex signal (renormalised, no false signal) for ~1,121 evaluations.",
    ref: "internal-docs/roadmap/sprints.md B84",
  },
];

/** Outages active at `ts` (optionally only those affecting `category`). */
export function outagesAt(ts: string | number, category?: string, list: readonly DataOutage[] = DATA_OUTAGES): DataOutage[] {
  const t = typeof ts === "number" ? ts : Date.parse(ts);
  if (!Number.isFinite(t)) return [];
  return list.filter((o) =>
    t > Date.parse(o.from) && t < Date.parse(o.to) && (category === undefined || o.categories.includes(category)));
}

export interface OutageCoverageRow { id: string; signal: string; affected: number; total: number; ref: string }

/**
 * Per outage: how many ledger records of an affected category were first
 * observed inside the window (firstTs, falling back to ts). Only outages that
 * touch at least one record are returned.
 */
export function outageCoverage(
  records: { category: string; firstTs?: string | null; ts: string }[],
  list: readonly DataOutage[] = DATA_OUTAGES,
): OutageCoverageRow[] {
  return list
    .map((o) => {
      const pool = records.filter((r) => o.categories.includes(r.category));
      const affected = pool.filter((r) => outagesAt(r.firstTs || r.ts, r.category, [o]).length > 0).length;
      return { id: o.id, signal: o.signal, affected, total: pool.length, ref: o.ref };
    })
    .filter((r) => r.affected > 0);
}
