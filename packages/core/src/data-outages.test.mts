// packages/core/src/data-outages.test.mts — regression guard for the outage registry.
// Run: npx tsx packages/core/src/data-outages.test.mts

import { DATA_OUTAGES, outagesAt, outageCoverage } from "./data-outages.mts";

const failures: string[] = [];
const expect = (c: boolean, m: string) => { if (!c) failures.push(m); };

expect(outagesAt("2026-11-15T00:00:00Z", "crypto").some((o) => o.id === "B84-apex-v1-410"), "mid-window crypto row is in the B84 outage");
expect(outagesAt("2026-11-15T00:00:00Z", "weather").length === 0, "weather is not affected");
expect(outagesAt("2026-11-02T22:14:00Z", "crypto").length === 0, "the last good value is outside (exclusive)");
expect(outagesAt("2026-12-04T19:26:00Z", "crypto").length === 0, "the first good value again is outside (exclusive)");
expect(outagesAt("not a date").length === 0, "garbage timestamp → none");
for (const o of DATA_OUTAGES) expect(Date.parse(o.from) < Date.parse(o.to), `${o.id}: from < to`);

const cov = outageCoverage([
  { category: "crypto", firstTs: "2026-11-10T00:00:00Z", ts: "2026-12-10T00:00:00Z" }, // first seen inside
  { category: "crypto", firstTs: "2026-10-01T00:00:00Z", ts: "2026-11-10T00:00:00Z" }, // first seen before
  { category: "crypto", firstTs: null, ts: "2026-11-20T00:00:00Z" },                      // legacy → ts
  { category: "weather", firstTs: "2026-11-10T00:00:00Z", ts: "2026-11-10T00:00:00Z" },
]);
expect(cov.length === 1 && cov[0].affected === 2 && cov[0].total === 3, `coverage counts first sighting: ${JSON.stringify(cov)}`);
expect(outageCoverage([{ category: "crypto", firstTs: "2026-01-01T00:00:00Z", ts: "2026-01-01T00:00:00Z" }]).length === 0, "no affected rows → no row");

if (failures.length === 0) { console.log("data-outages.test: all checks passed"); process.exit(0); }
console.log(`data-outages.test: ${failures.length} failure(s)`); for (const f of failures) console.log("  ✗ " + f);
process.exit(1);
