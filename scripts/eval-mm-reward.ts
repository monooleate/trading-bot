#!/usr/bin/env bun
// B82 — read-out of the shadow liquidity-reward market maker.
//
// Answers the pre-registered question (sprints.md B82): does a small two-sided
// quoter on the top-20 reward markets earn more in rewards than it loses to
// adverse fills and inventory moves? Read-only; run ON THE BOX:
//
//   docker exec edgecalc-workers bun scripts/eval-mm-reward.ts [--json]
//
// Reading it:
//   · the independent unit is the MARKET: per-market mean daily net return per $
//     tied up, then mean and 90% CI over markets. Only completed UTC days count.
//   · net = reward + MTM. The reward/MTM split is diagnostic, not a gate: a big
//     reward eaten by an equally big negative MTM is exactly the adverse-selection
//     failure this measures.
//   · the reward share is conservative (the book is scored as one competitor) and
//     so are the fills (only prints THROUGH our price) — see @core/mm-reward.mts.
//   · PROMISING needs ≥ 14 days AND ≥ 20 markets AND a positive lower CI bound;
//     below the data floor it says INSUFFICIENT and nothing else.

import { pool } from "@core/db.ts";
import { setBlobsDb } from "@core/blobs-compat.ts";
import { loadMmState } from "@worker/recorders/mm-reward.mts";
import { summarizeMm, utcDay } from "@core/mm-reward.mts";

setBlobsDb(await pool());
const json = process.argv.includes("--json");

const st = await loadMmState();
const s = summarizeMm(st.rows, utcDay(Date.now()));

if (json) {
  console.log(JSON.stringify({ universeAt: st.universeAt, tracked: st.markets.length, summary: s }, null, 2));
  process.exit(0);
}

const pct = (x: number | null, d = 2) => (x === null ? "  —  " : `${(x * 100).toFixed(d)}%`);
if (st.rows.length === 0) {
  console.log("[eval-mm-reward] no rows yet — is RECORD_MM_REWARD=true on the worker?");
  process.exit(0);
}

const open = st.markets.filter((m) => Math.abs(m.pos) > 1e-9);
console.log(`tracked=${st.markets.length} · open inventory in ${open.length} · universe refreshed ${st.universeAt ? new Date(st.universeAt).toISOString() : "never"}`);
console.log(`completed rows=${s.rows} · span=${s.spanDays.toFixed(0)} d · markets=${s.markets}`);
console.log(`total reward $${s.totalReward.toFixed(2)} · total MTM $${s.totalMtm.toFixed(2)} · net $${(s.totalReward + s.totalMtm).toFixed(2)}\n`);

console.log("slug                                              days  fills   reward/$/d    MTM/$/d    net/$/d");
for (const m of [...s.perMarket].sort((a, b) => b.meanNet - a.meanNet)) {
  console.log(
    `${m.slug.slice(0, 48).padEnd(48)}  ${String(m.days).padStart(4)}  ${String(m.fills).padStart(5)}  ` +
    `${pct(m.meanReward).padStart(10)}  ${pct(m.meanMtm).padStart(9)}  ${pct(m.meanNet).padStart(9)}`,
  );
}

const ci = s.ci90 ? `[${pct(s.ci90[0])}, ${pct(s.ci90[1])}]` : "—";
console.log(`\nmarket mean: reward ${pct(s.meanReward)} + MTM ${pct(s.meanMtm)} = net ${pct(s.meanNet)} per $ per day · 90% CI ${ci}`);
console.log(
  s.verdict === "PROMISING"
    ? "→ PROMISING: B82b (a paper market-making pillar behind a default-OFF knob) is worth building. Live stays B10-blocked."
    : s.verdict === "INSUFFICIENT"
      ? "→ INSUFFICIENT — keep collecting (needs ≥ 14 days and ≥ 20 markets). No decision is supported yet."
      : "→ FAIL: the reward does not survive the fills. Close B82; no parameter re-tuning (that would be a new trial).",
);
process.exit(0);
