// netlify/functions/auto-trader/hyperliquid/funding-arb/index.mts
// Main funding-arb loop. Scheduled alongside the directional Hyperliquid
// trader, but with its own session store and control endpoints.
//
// Per run:
//   1. Accrue funding on all open arb positions
//   2. Scan HL + Binance for current spreads
//   3. Close any open position whose spread has decayed below threshold
//      (or whose max-hold-days has elapsed, or whose spread flipped sign)
//   4. Open new positions from the top-ranked viable opportunities,
//      respecting position count, per-coin uniqueness, and capital cap.

import { log } from "../../shared/logger.mts";
import { alertError, alertLiveBlocked, alertSlowCarry } from "../../shared/telegram.mts";
import { computeLiveReadiness, shouldForcePaper, type LiveReadinessReport } from "../../shared/live-readiness.mts";
import type { HlCoin } from "../types.mts";
import { scanFundings } from "./fr-scanner.mts";
import { detectArbOpportunity, rankOpportunities, computeArbPositionSize } from "./arb-detector.mts";
import { openArbPosition, closeArbPosition } from "./fr-executor.mts";
import {
  loadArbSession,
  saveArbSession,
  addArbPosition,
  accrueFunding,
  replacePosition,
  openArbPositions,
  deployedCapital,
  stopArbSession,
  resumeArbSession,
  resetArbSession,
  topupArbSession,
  creditArbPnl,
  DEFAULT_ARB_BANKROLL,
} from "./fr-session.mts";
import { getFrArbConfig, getEffectiveFrArbConfig } from "./config.mts";
import { loadSlowCarrySignals } from "./slow-carry-data.mts";
import { slowCarryEntry, slowCarryExit, SLOW_CARRY_COINS, type SlowCarrySignal } from "@core/slow-carry.mts";
import { markArbRunStart, markArbRunFinish, getArbRunStatus } from "./arb-run-state.mts";
import type { ArbSessionState, ArbPosition } from "./types.mts";

// Broader coin universe than directional — funding edge is coin-agnostic
const ARB_COINS: HlCoin[] = ["BTC", "ETH", "SOL", "XRP", "AVAX"];

export async function runFundingArbLoop(
  source: "manual" | "cron" = "manual",
): Promise<any> {
  await markArbRunStart(source).catch(() => {});
  let result: any;
  try {
    result = await runFundingArbInner();
  } catch (err: any) {
    result = { ok: false, action: "error", error: err?.message || "unknown", source };
  }
  await markArbRunFinish(result).catch(() => {});
  return { ...result, source };
}

async function runFundingArbInner(): Promise<any> {
  // Pull runtime Settings overrides every tick — same pattern as HL perp,
  // so the Loose/Normal/Strict preset propagates without a redeploy.
  const baseConfig = await getEffectiveFrArbConfig();
  // Mutable clone so the live-readiness gate can flip paperMode back to
  // true if the paper track record hasn't yet met validation thresholds.
  const config: typeof baseConfig = { ...baseConfig };
  let session  = await loadArbSession(config.paperMode);

  // Live-readiness gate: funding-arb is rate-driven (not prediction-driven),
  // so IC / calibration gates are N/A. We still enforce trade count, sharpe,
  // drawdown, sim version, and session-active gates.
  let liveReadiness: LiveReadinessReport | null = null;
  try {
    const closedTrades = (session.positions ?? [])
      .filter((p) => p.closedAt && (p.closeFundingNet ?? null) !== null)
      .map((p) => ({
        market:     p.coin,
        direction:  "NO" as const,                  // SHORT leg by convention
        entryPrice: p.hlEntryPrice ?? 0,
        exitPrice:  0,
        shares:     p.sizeCoins ?? 0,
        pnl:        p.closeFundingNet ?? 0,
        pnlPct:     p.sizeUSDC > 0 ? ((p.closeFundingNet ?? 0) / p.sizeUSDC) * 100 : 0,
        openedAt:   p.openedAt,
        closedAt:   p.closedAt!,
        category:   "funding-arb" as any,
      }));
    let readyOv: any = {};
    try {
      const mod: any = await import("@api/routes/trader-settings.mts");
      readyOv = (await mod.loadRuntimeOverrides()) ?? {};
    } catch {}
    liveReadiness = computeLiveReadiness({
      category: "funding-arb",
      session: {
        closedTrades: [],
        stopped: session.stopped,
        stoppedReason: session.stoppedReason,
        bankrollStart: session.bankrollStart,
      } as any,
      trades: closedTrades,
      simVersionExpected: null,
      thresholds: {
        minTrades:         readyOv.liveReadyMinTrades,
        minWinRate:        readyOv.liveReadyMinWinRate,
        minSharpe:         readyOv.liveReadyMinSharpe,
        maxDrawdownPct:    readyOv.liveReadyMaxDrawdownPct,
      } as any,
    });
    const overrideEnabled = readyOv.liveReadyOverrideEnabled === 1;
    const force = shouldForcePaper(config.paperMode, liveReadiness, overrideEnabled);
    if (force.forcePaper) {
      log("ERROR", true, { liveBlocked: true, category: "funding-arb", reason: force.reason });
      const failed = liveReadiness.gates.filter((g) => g.applicable && !g.passed).map((g) => g.label);
      await alertLiveBlocked("funding-arb", force.reason!, failed);
      config.paperMode = true;
    } else if (force.overrideActive) {
      log("ERROR", false, { liveOverride: true, category: "funding-arb", reason: "OVERRIDE ACTIVE — readiness gate bypassed" });
    }
  } catch {}

  if (session.stopped) {
    return { ok: true, action: "skipped", reason: `Arb session stopped: ${session.stoppedReason}`, session: summarize(session), liveReadiness };
  }

  const results: any[] = [];

  try {
    // 1. Scan fundings (HL + Binance) — done BEFORE accrual so we can
    //    accrue at the latest observed HL hourly rate AND latest markPrice
    //    rather than the entry-time snapshot. See accrueFunding in
    //    fr-session for the mark-to-market math.
    const fundings = await scanFundings(ARB_COINS, config.paperMode);
    // Snapshot BOTH rates + markPrice so accrueFunding can compute the
    // direction-aware carry (reverse positions need the Binance rate — see
    // fr-session.accrueFunding).
    const hlSnapshotByCoin = new Map<string, { rate: number; markPrice: number; binanceRate: number }>();
    for (const f of fundings) {
      hlSnapshotByCoin.set(f.coin, { rate: f.hlFundingHourly, markPrice: f.markPrice, binanceRate: f.binanceFundingHourly });
    }

    // 2. Accrue funding using the freshest HL rate × current notional.
    session = accrueFunding(session, new Date(), hlSnapshotByCoin);

    // B85b: trailing HL funding for the slow rule — needed when the knob is ON, or
    // while a slow-carry position is open (it keeps its own exit rule).
    const needSlow = config.slowCarry || openArbPositions(session).some((p) => p.strategy === "slow-carry");
    const slowSig: Map<string, SlowCarrySignal | null> = needSlow
      ? await loadSlowCarrySignals(SLOW_CARRY_COINS, Date.now())
      : new Map();

    const opportunities = fundings.map(f => detectArbOpportunity(f, config));
    const viable = rankOpportunities(opportunities.filter(o => o.isViable));

    // 3. Close-check existing open positions
    const fundingByCoin = new Map(fundings.map(f => [f.coin, f]));
    const maxHoldMs = config.maxHoldDays * 86_400_000;

    for (const pos of openArbPositions(session)) {
      const nowAge = Date.now() - new Date(pos.openedAt).getTime();
      const current = fundingByCoin.get(pos.coin);
      const currentSpread = current ? (current.hlFundingHourly - current.binanceFundingHourly) : pos.entrySpread;
      const currentHl     = current ? current.hlFundingHourly : pos.entryHlFunding;
      const posDir = pos.direction ?? "forward";
      // Direction-aware carry MUST match accrueFunding's `effRate` (fr-session.mts):
      // FORWARD earns HL funding ALONE (the Binance spot leg pays none), REVERSE
      // earns binance − hl (= −spread). Using the raw spread for forward (the old
      // bug) kept positions open on a healthy spread even after the actual HL
      // income had decayed below cost.
      const carry  = posDir === "reverse" ? -currentSpread : currentHl;

      let closeReason: string | null = null;
      // Close ONLY on the time stop or when the position starts PAYING (carry < 0).
      // The previous `carry < minSpreadToClose` early-close fired whenever carry
      // dipped below the (higher) close floor while still POSITIVE — closing a
      // profitable position before its funding could amortize the ~0.69% roundtrip
      // cost, i.e. open-then-close churn, each cycle a locked-in loss. A
      // positive-carry position now rides until maxHold or until carry flips
      // negative. (Post-2026-07 profitability audit.)
      if (pos.strategy === "slow-carry") {
        // B85b: ≥ 14 d minimum hold, then only a negative 3-day HL funding sum
        // closes it; no time stop, a feed outage holds (@core/slow-carry.mts).
        const ex = slowCarryExit(nowAge, slowSig.get(pos.coin) ?? null);
        if (ex.exit) closeReason = ex.reason;
      }
      else if (nowAge >= maxHoldMs) closeReason = `Max hold ${config.maxHoldDays}d reached`;
      else if (carry < 0)           closeReason = `Carry flipped negative (${posDir}) — position now pays`;

      if (closeReason) {
        const closeResp = await closeArbPosition(pos, closeReason, config, current?.markPrice);
        if (closeResp.ok) {
          session = replacePosition(session, pos);
          // Realised PnL flows into F-Arb's OWN bankroll (no margin was
          // debited at open, so this is the only ledger move on close).
          session = creditArbPnl(session, closeResp.netPnl ?? 0);
          log("ARB_CLOSE", config.paperMode, {
            id:       pos.id,
            coin:     pos.coin,
            reason:   closeReason,
            netPnl:   closeResp.netPnl,
            funding:  pos.accumulatedFunding,
          });
          if (pos.strategy === "slow-carry") {
            const days = (nowAge / 86_400_000).toFixed(1);
            await alertSlowCarry(config.paperMode, "close", pos.coin,
              `${closeReason}
Held ${days}d · funding $${pos.accumulatedFunding.toFixed(2)} · net $${(closeResp.netPnl ?? 0).toFixed(2)}`);
          }
          results.push({ coin: pos.coin, action: "closed", reason: closeReason, netPnl: closeResp.netPnl });
        } else {
          log("ERROR", config.paperMode, { event: "ARB_CLOSE_FAIL", coin: pos.coin, error: closeResp.error });
          results.push({ coin: pos.coin, action: "close_error", error: closeResp.error });
        }
      }
    }

    // 4. Per-coin scan: every coin emits a result row with the full gate
    //    list, regardless of whether we end up opening a position. This
    //    feeds the unified "X/Y gates ✓" chip + hover popover on the
    //    FundingArbPanel — same UX as the other 3 bots.
    const bankroll = session.bankrollCurrent;   // F-Arb's OWN bankroll (no longer shared with HL)
    const maxCapital = bankroll * config.maxCapitalPct;
    const openCoinSet = new Set(openArbPositions(session).map((p) => p.coin));
    const viableCoinSet = new Set(viable.map((o) => o.coin));
    const oppByCoin = new Map(opportunities.map((o) => [o.coin, o]));
    const ARB_GATE_LABELS = [
      "Spread ≥ küszöb",
      "Spread ≤ sanity cap",
      "Break-even hold ≤ max",
      "Open interest ≥ küszöb",
      "Per-coin uniqueness",
      // Cross-position consistency (2026-05-14e). Mirrors the existing
      // per-coin uniqueness check but framed explicitly as the "coin-
      // capacity" gate from the cross-market-consistency spec: an F-Arb
      // entry on a coin we already hold offers no diversification and
      // doubles the correlated exit risk. Layered with the upstream
      // uniqueness check so both fail together — informational, but
      // names the constraint loudly in the UI.
      //
      // Outcome-overlap coverage (2026-05-15): an F-Arb position IS a
      // structurally fixed HL-short + Binance-long pair on a single coin,
      // so a second F-Arb on the same coin = redundant exposure (not a
      // disjoint outcome problem like crypto NO+YES). The per-coin
      // uniqueness gate already blocks this case completely.
      "Coin-capacity (cross-position)",
      "Pozíció szám < max",
      "Capital cap (sizing)",
    ] as const;
    function arbNotEval(label: string, hint?: string): import("@core/types.mts").DecisionGate {
      return { label, passed: false, actual: "not evaluated", required: "—", hint };
    }
    type Gate = import("@core/types.mts").DecisionGate;

    for (const coin of ARB_COINS) {
      // Note: a coin may have been closed earlier this tick (its row is
      // already in `results`). We still evaluate it here so the operator
      // sees the post-close scan verdict — typically "skip" because the
      // spread that just triggered the close is below the open threshold.
      const rawOpp = oppByCoin.get(coin);
      const coinGates: Gate[] = [];
      const snapGates = (): Gate[] => {
        const list = [...coinGates];
        for (let i = list.length; i < ARB_GATE_LABELS.length; i++) {
          list.push(arbNotEval(ARB_GATE_LABELS[i]));
        }
        return list;
      };

      // No funding data at all (scan failed for this coin).
      if (!rawOpp) {
        coinGates.push(arbNotEval(ARB_GATE_LABELS[0], "Funding rate scan failed for this coin."));
        results.push({
          coin, action: "skip", reason: "no funding data", gates: snapGates(),
        });
        continue;
      }

      // B85b: in slow mode a coin is judged by the slow rule — forward only, carry =
      // HL funding, viability = the 7-day entry test (not the instantaneous spread).
      const slowEntry = config.slowCarry ? slowCarryEntry(coin, slowSig.get(coin) ?? null) : null;
      const opp = slowEntry
        ? { ...rawOpp, direction: "forward" as const, score: rawOpp.hlFundingHourly, isViable: slowEntry.ok, reason: slowEntry.reason }
        : rawOpp;

      // Gate 1 — Carry ≥ minimum hourly (direction-aware: forward=spread,
      // reverse=−spread). `opp.score` is the chosen direction's carry
      // magnitude, so a strongly negative spread passes as a reverse entry.
      const dirTag = opp.direction === "reverse" ? "reverse (HL-long)" : "forward (HL-short)";
      const spreadOk = slowEntry ? slowEntry.ok : opp.score >= config.minSpreadHourly;
      if (slowEntry) coinGates.push({
        label: ARB_GATE_LABELS[0],
        passed: slowEntry.ok,
        actual: `7 napos HL funding → 14 napra ${(slowEntry.expected * 100).toFixed(3)}% · forward (HL-short)`,
        required: `≥ ${(slowEntry.required * 100).toFixed(2)}% (2 × 0,40% kör, B85)`,
        hint: slowEntry.reason,
      });
      else coinGates.push({
        label: ARB_GATE_LABELS[0],
        passed: spreadOk,
        actual: `${(opp.score * 100).toFixed(4)}%/h · ${dirTag} (spread ${(opp.spread * 100).toFixed(4)}%/h)`,
        required: `≥ ${(config.minSpreadHourly * 100).toFixed(4)}%/h`,
        hint: "Irány-tudatos carry: forward = HL−Binance, reverse = Binance−HL (|spread|).",
      });

      // Gate 2 — Carry sanity cap. Funding spreads ~max around 0.1%/h
      // even in extreme directional regimes; |carry| above 0.5%/h is
      // almost certainly a feed glitch (NaN, stale cache, decimal-place
      // error). Defensive guard — rarely fires under normal conditions.
      // Uses the magnitude (opp.score = |spread|) so a glitchy huge NEGATIVE
      // spread is caught too.
      const maxSpreadHourly = config.maxSpreadHourly ?? 0.005;
      const spreadSaneOk = opp.score <= maxSpreadHourly;
      coinGates.push({
        label: ARB_GATE_LABELS[1],
        passed: spreadSaneOk,
        actual: `${(opp.score * 100).toFixed(4)}%/h`,
        required: `≤ ${(maxSpreadHourly * 100).toFixed(3)}%/h`,
        hint: "Túl nagy carry tipikusan adat-hiba (NaN, stale cache, rossz decimal).",
      });

      // Gate 3 — Fee-aware break-even hold (uses the direction-aware carry).
      // Include the paper-mode slippage the close actually charges so the
      // displayed break-even matches the DETECTOR's decision gate
      // (arb-detector.mts) — previously this showed a rosier fees-only
      // break-even (~0.29% vs the real ~0.69%). (Post-2026-07 audit.)
      const totalFees = config.feeRoundtripHl + config.feeRoundtripBinance
                      + (config.paperMode ? config.paperSlippageRoundtrip : 0);
      const breakEvenH = totalFees / Math.max(opp.score, 1e-9);
      const breakEvenDays = breakEvenH / 24;
      const beOk = slowEntry ? spreadOk : spreadOk && breakEvenDays <= config.maxHoldDays;
      coinGates.push({
        label: ARB_GATE_LABELS[2],
        passed: beOk,
        actual: spreadOk ? `${breakEvenDays.toFixed(1)}d` : "spread fail",
        required: slowEntry ? "informatív (B85b: ≥ 14 nap tartás)" : `≤ ${config.maxHoldDays}d`,
        hint: "Spread × holdHours fedezze a teljes roundtrip fee-t.",
      });

      // Gate 4 — Open interest floor
      const oiOk = opp.openInterestUSD >= config.minOpenInterestUSD;
      coinGates.push({
        label: ARB_GATE_LABELS[3],
        passed: oiOk,
        actual: `$${(opp.openInterestUSD / 1e6).toFixed(1)}M`,
        required: `≥ $${(config.minOpenInterestUSD / 1e6).toFixed(0)}M`,
        hint: "Vékony piacon a hedge nem fillel slippage nélkül.",
      });

      // Gate 5 — Per-coin uniqueness (no existing arb position)
      const uniqOk = !openCoinSet.has(coin);
      coinGates.push({
        label: ARB_GATE_LABELS[4],
        passed: uniqOk,
        actual: uniqOk ? "no existing arb position" : "already open",
        required: "no duplicate",
        hint: "Egy coinra max 1 nyitott arb pozíció.",
      });

      // Gate 6 — Coin-capacity (cross-position consistency). Same predicate
      // as the upstream uniqueness gate, surfaced under its own label so the
      // cross-position layer is visible in the UI. Will always pass/fail in
      // lockstep with gate 5 today; kept separate so future per-coin sizing
      // tweaks (e.g. allow 2× BTC during regime shifts) can relax one
      // without dropping the other.
      const capacityCount = openCoinSet.has(coin) ? 1 : 0;
      const capacityOk = capacityCount === 0;
      coinGates.push({
        label: ARB_GATE_LABELS[5],
        passed: capacityOk,
        actual: capacityOk ? `${coin} kapacitás szabad` : `már van nyitott F-Arb pozíció ${coin}-n`,
        required: "0 nyitott F-Arb pozíció ezen a coin-on",
        hint: "F-Arb pozíció = 1 HL-short + 1 Binance-long. Több coin-szintű párhuzamos pozíció = redundáns kapacitás + korrelált exit-risk.",
      });

      // Gate 7 — Position-count cap
      const posCount = openArbPositions(session).length;
      const posOk = posCount < config.maxArbPositions;
      coinGates.push({
        label: ARB_GATE_LABELS[6],
        passed: posOk,
        actual: `${posCount}`,
        required: `< ${config.maxArbPositions}`,
        hint: "Egyszerre legfeljebb N arb pozíció.",
      });

      // Coin must pass gates 1–7 (incl. new coin-capacity cross-check) to
      // be opening-eligible. Sanity cap is also a hard fail (don't trade
      // hallucinated spreads).
      const isViable = slowEntry ? slowEntry.ok : viableCoinSet.has(coin);
      const eligible = isViable && uniqOk && capacityOk && posOk && spreadSaneOk;

      if (!eligible) {
        // Build a row reason — prefer the detector's wording, then the
        // session-level fail.
        let reason = opp.reason || "not viable";
        if (!spreadSaneOk) reason = `Spread sanity cap: ${(opp.spread * 100).toFixed(4)}%/h > ${(maxSpreadHourly * 100).toFixed(3)}%/h — likely feed glitch`;
        else if (!uniqOk || !capacityOk) reason = `Already have open arb position on ${coin}`;
        else if (!posOk) reason = `Max arb positions (${config.maxArbPositions}) reached`;
        // Fill capital-cap gate as not-evaluated (no sizing attempted).
        coinGates.push(arbNotEval(ARB_GATE_LABELS[7], "Sizing only happens on viable+open-eligible rows."));
        results.push({
          coin, action: "skip", reason,
          spreadHourly:    parseFloat((opp.spread * 100).toFixed(4)),
          spreadAnnualized: parseFloat(opp.spreadAnnualized.toFixed(1)),
          openInterestM:   parseFloat((opp.openInterestUSD / 1e6).toFixed(1)),
          gates: snapGates(),
        });
        continue;
      }

      // Gate 8 — Capital cap + sizing.
      const used = deployedCapital(session);
      const headroom = maxCapital - used;
      if (headroom <= 0) {
        coinGates.push({
          label: ARB_GATE_LABELS[7],
          passed: false,
          actual: `headroom $${headroom.toFixed(0)}`,
          required: `headroom ≥ $${config.minPositionUSDC} · ≤ ${(config.maxCapitalPct * 100).toFixed(0)}% bankroll`,
          hint: "min(headroom × 0.5, OI × 0.1%) sizing.",
        });
        results.push({
          coin, action: "skip", reason: `Capital cap reached ($${maxCapital.toFixed(0)})`,
          spreadHourly:    parseFloat((opp.spread * 100).toFixed(4)),
          spreadAnnualized: parseFloat(opp.spreadAnnualized.toFixed(1)),
          openInterestM:   parseFloat((opp.openInterestUSD / 1e6).toFixed(1)),
          gates: snapGates(),
        });
        // Capital is shared across coins — once cap is hit, no further opens.
        break;
      }

      // Conservative sizing: half of remaining headroom, capped at 0.1% of
      // OI so we never become a meaningful share of the book. Falls back
      // to plain headroom when OI data is missing.
      const oiCap = opp.openInterestUSD > 0
        ? Math.min(opp.openInterestUSD * 0.001, headroom)
        : headroom;
      // Conservative half-headroom sizing with a bump-to-min floor — see
      // computeArbPositionSize. Fixes the structural blocker where a small
      // bankroll's first position ($200 × 40% × 0.5 = $40) never cleared the
      // per-position minimum (confirmed live: BTC → "Size $40 < min $50").
      const sizeUSDC = computeArbPositionSize(headroom, oiCap, config.minPositionUSDC);
      if (sizeUSDC < config.minPositionUSDC) {
        coinGates.push({
          label: ARB_GATE_LABELS[7],
          passed: false,
          actual: `$${sizeUSDC.toFixed(2)} (headroom $${headroom.toFixed(0)})`,
          required: `≥ $${config.minPositionUSDC} · ≤ ${(config.maxCapitalPct * 100).toFixed(0)}% bankroll`,
          hint: "min(headroom × 0.5, OI × 0.1%) sizing.",
        });
        results.push({
          coin, action: "skip", reason: `Size $${sizeUSDC.toFixed(0)} < min $${config.minPositionUSDC}`,
          spreadHourly:    parseFloat((opp.spread * 100).toFixed(4)),
          spreadAnnualized: parseFloat(opp.spreadAnnualized.toFixed(1)),
          openInterestM:   parseFloat((opp.openInterestUSD / 1e6).toFixed(1)),
          gates: snapGates(),
        });
        continue;
      }
      coinGates.push({
        label: ARB_GATE_LABELS[7],
        passed: true,
        actual: `$${sizeUSDC.toFixed(2)} (${bankroll > 0 ? ((sizeUSDC / bankroll) * 100).toFixed(1) : "0"}% of bankroll)`,
        required: `≥ $${config.minPositionUSDC} · ≤ ${(config.maxCapitalPct * 100).toFixed(0)}% bankroll`,
        hint: "min(headroom × 0.5, OI × 0.1%) sizing.",
      });

      // Build the spread-flavor entry-decision snapshot — same
      // `EntryDecisionSnapshot` shape as crypto/weather/HL, so the
      // unified UI's RationaleBlock renders the "Why?" panel without
      // a per-bot branch. flavor:"spread" swaps the thesis line and
      // grid layout client-side.
      const feePct = config.feeRoundtripHl + config.feeRoundtripBinance;
      // Direction-aware edge: the realised carry is opp.score (forward=spread,
      // reverse=−spread), so net edge nets fees off the carry magnitude.
      const netSpread = opp.score - feePct;
      const capPct    = config.maxCapitalPct;
      const usedFracBankroll = bankroll > 0 ? sizeUSDC / bankroll : 0;
      const entryDecision: import("@core/types.mts").EntryDecisionSnapshot = {
        decidedAt:        new Date().toISOString(),
        flavor:           "spread",
        finalProb:        opp.hlFundingHourly,
        marketPrice:      opp.binanceFundingHourly,
        grossEdge:        opp.score,
        netEdge:          netSpread,
        feePct,
        direction:        opp.direction === "reverse" ? "LONG" : "SHORT",
        kellyRaw:         usedFracBankroll,
        kellyCapped:      Math.min(usedFracBankroll, capPct),
        kellyCap:         capPct,
        positionSizeUSDC: sizeUSDC,
        entryPrice:       opp.markPrice,
        entryPriceLabel:  `$${opp.markPrice.toLocaleString(undefined, { maximumFractionDigits: 2 })}`,
        marketPriceLabel: `${(opp.binanceFundingHourly * 100).toFixed(4)}%/h`,
        spreadAnnualizedPct: opp.spreadAnnualized,
        openInterestUSD:  opp.openInterestUSD,
        activeSignals:    0,
        signalBreakdown:  null,
        obImbalance:      null,
        // Reuse the per-coin gate list — all 6 already passed at this point.
        gates: [...coinGates],
        reason: `${opp.direction === "reverse" ? "Reverse (HL-long)" : "Forward (HL-short)"} carry ` +
                `${(opp.score * 100).toFixed(4)}%/h (${(opp.score * 8760 * 100).toFixed(1)}%/yr ann.) ` +
                `· OI $${(opp.openInterestUSD / 1e6).toFixed(1)}M · size $${sizeUSDC.toFixed(0)}`,
      };

      const resp = await openArbPosition(opp, sizeUSDC, config, entryDecision);
      if (!resp.ok || !resp.position) {
        results.push({ coin: opp.coin, action: "error", error: resp.error, gates: snapGates() });
        continue;
      }
      if (slowEntry) resp.position.strategy = "slow-carry";
      session = addArbPosition(session, resp.position);
      if (slowEntry) await alertSlowCarry(config.paperMode, "open", opp.coin, `${slowEntry.reason}
Size $${sizeUSDC.toFixed(0)} · min hold 14d`);
      openCoinSet.add(opp.coin);

      log("ARB_OPEN", config.paperMode, {
        id:               resp.position.id,
        coin:             opp.coin,
        direction:        opp.direction,
        strategy:         slowEntry ? "slow-carry" : "spread",
        sizeUSDC,
        spread:           opp.spread,
        score:            opp.score,
        spreadAnnualized: opp.spreadAnnualized,
      });
      results.push({
        coin:             opp.coin,
        action:           "opened",
        direction:        opp.direction,
        sizeUSDC:         parseFloat(sizeUSDC.toFixed(2)),
        spreadHourly:     opp.spread,
        scoreHourly:      parseFloat((opp.score * 100).toFixed(4)),
        spreadAnnualized: parseFloat(opp.spreadAnnualized.toFixed(1)),
        openInterestM:    parseFloat((opp.openInterestUSD / 1e6).toFixed(1)),
        gates:            snapGates(),
      });
    }

    // Attach top-5 opportunity snapshot for UI
    const topSnapshot = rankOpportunities(opportunities).slice(0, 5).map(o => ({
      coin:             o.coin,
      spreadHourly:     parseFloat((o.spread * 100).toFixed(4)),
      annualized:       parseFloat(o.spreadAnnualized.toFixed(1)),
      viable:           o.isViable,
      reason:           o.reason,
      openInterestM:    parseFloat((o.openInterestUSD / 1e6).toFixed(1)),
    }));

    await saveArbSession(session);

    return {
      ok:           true,
      action:       "run",
      category:     "hyperliquid-arb",
      paperMode:    config.paperMode,
      coinsScanned: ARB_COINS.length,
      results,
      opportunities: topSnapshot,
      session:      summarize(session),
      liveReadiness,
    };
  } catch (err: any) {
    log("ERROR", config.paperMode, { venue: "hyperliquid-arb", error: err.message });
    await alertError(`[hyperliquid-arb] ${err.message}`);
    await saveArbSession(session);
    return { ok: false, error: err.message, session: summarize(session) };
  }
}

// ─── Status / control handlers ─────────────────────────────────────────────
export async function getArbStatus(): Promise<any> {
  const config    = getFrArbConfig();
  const session   = await loadArbSession(config.paperMode);
  const runStatus = await getArbRunStatus();

  // Live-readiness verdict for the UI badge — same shape as getHlStatus
  // returns for the directional bot, so the home-page banner can poll
  // `category=hyperliquid&layer=arb` and read it from a single field.
  let liveReadiness: LiveReadinessReport | null = null;
  try {
    const closedTrades = (session.positions ?? [])
      .filter((p) => p.closedAt && (p.closeFundingNet ?? null) !== null)
      .map((p) => ({
        market:     p.coin,
        direction:  "NO" as const,
        entryPrice: p.hlEntryPrice ?? 0,
        exitPrice:  0,
        shares:     p.sizeCoins ?? 0,
        pnl:        p.closeFundingNet ?? 0,
        pnlPct:     p.sizeUSDC > 0 ? ((p.closeFundingNet ?? 0) / p.sizeUSDC) * 100 : 0,
        openedAt:   p.openedAt,
        closedAt:   p.closedAt!,
        category:   "funding-arb" as any,
      }));
    let readyOv: any = {};
    try {
      const mod: any = await import("@api/routes/trader-settings.mts");
      readyOv = (await mod.loadRuntimeOverrides()) ?? {};
    } catch {}
    liveReadiness = computeLiveReadiness({
      category: "funding-arb",
      session: {
        closedTrades: [],
        stopped: session.stopped,
        stoppedReason: session.stoppedReason,
        bankrollStart: session.bankrollStart,
      } as any,
      trades: closedTrades,
      simVersionExpected: null,
      thresholds: {
        minTrades:         readyOv.liveReadyMinTrades,
        minWinRate:        readyOv.liveReadyMinWinRate,
        minSharpe:         readyOv.liveReadyMinSharpe,
        maxDrawdownPct:    readyOv.liveReadyMaxDrawdownPct,
      } as any,
    });
  } catch {}

  return {
    ok: true,
    action:   "status",
    category: "hyperliquid-arb",
    session:  summarize(
      session,
      runStatus?.lastResult?.results ?? null,
      runStatus?.lastResult?.finishedAt ?? runStatus?.lastRunAt ?? null,
    ),
    runStatus,
    // Funding-arb is wired into auto-trader-multi-cron */3 * * * *,
    // always-on (same as the directional HL bot).
    cronEnabled: true,
    liveReadiness,
  };
}

export async function arbReset(bankrollOverride?: number): Promise<any> {
  const config = getFrArbConfig();
  // F-Arb now has its OWN bankroll (independent of the directional HL
  // session). Reset to the supplied amount or the default — no longer touches
  // the HL session at all.
  const bankroll = (typeof bankrollOverride === "number" && Number.isFinite(bankrollOverride))
    ? bankrollOverride
    : DEFAULT_ARB_BANKROLL;
  const session = resetArbSession(config.paperMode, bankroll);
  await saveArbSession(session);

  return {
    ok: true,
    action: "reset",
    category: "hyperliquid-arb",
    session: summarize(session),
    bankrollApplied: bankroll,
  };
}

// Topup F-Arb's OWN bankroll (no longer delegates to hlTopup — the two
// strategies have separate capital pools as of 2026-05-29).
export async function arbTopup(amount?: number): Promise<any> {
  const config = getFrArbConfig();
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
    return { ok: false, error: "Topup amount must be a positive number", category: "hyperliquid-arb" };
  }
  const loaded  = await loadArbSession(config.paperMode);
  const toppedUp = topupArbSession(loaded, amount);
  await saveArbSession(toppedUp);
  return { ok: true, action: "topup", category: "hyperliquid-arb", session: summarize(toppedUp), amountApplied: amount };
}

export async function arbStop(): Promise<any> {
  const config  = getFrArbConfig();
  const loaded  = await loadArbSession(config.paperMode);
  const stopped = stopArbSession(loaded, "Manual stop");
  await saveArbSession(stopped);
  return { ok: true, action: "stopped", category: "hyperliquid-arb", session: summarize(stopped) };
}

export async function arbResume(): Promise<any> {
  const config  = getFrArbConfig();
  const loaded  = await loadArbSession(config.paperMode);
  const resumed = resumeArbSession(loaded);
  await saveArbSession(resumed);
  return { ok: true, action: "resumed", category: "hyperliquid-arb", session: summarize(resumed) };
}

// Summarize the F-Arb session for the UI. F-Arb now has its OWN bankroll
// (2026-05-29) — no longer shared with the directional HL session — surfaced
// as `bankroll`/`bankrollStart` for the dashboard's 4-cell stats grid.
function summarize(
  s: ArbSessionState,
  lastScanResults: any[] | null = null,
  tickFinishedAt: string | null = null,
) {
  const open    = openArbPositions(s);
  const closed  = (s.positions ?? []).filter((p) => p.closedAt);
  // Live-gate snapshot per open coin from the most recent scan tick.
  const pickLive = (coin: string) => {
    if (!Array.isArray(lastScanResults)) return null;
    const r = lastScanResults.find((x: any) => x?.coin === coin);
    if (!r) return null;
    return {
      evaluatedAt: r.evaluatedAt ?? tickFinishedAt ?? null,
      action:      r.action      ?? null,
      reason:      r.reason      ?? null,
      direction:   r.direction   ?? null,
      edge:        r.edge        ?? null,
      gates:       Array.isArray(r.gates) ? r.gates : [],
    };
  };
  return {
    paperMode:            s.paperMode,
    stopped:              s.stopped,
    stoppedReason:        s.stoppedReason,
    openPositions:        open.length,
    closedTradesCount:    closed.length,
    deployedCapital:      parseFloat(deployedCapital(s).toFixed(2)),
    totalFundingAllTime:  parseFloat(s.totalFundingAllTime.toFixed(2)),
    totalFundingToday:    parseFloat(s.totalFundingToday.amount.toFixed(2)),
    fundingDate:          s.totalFundingToday.date,
    startedAt:            s.startedAt,
    bankroll:             parseFloat(s.bankrollCurrent.toFixed(2)),
    bankrollStart:        parseFloat(s.bankrollStart.toFixed(2)),
    openDetails:          open.map((p: ArbPosition) => ({
      id:                 p.id,
      coin:               p.coin,
      direction:          p.direction ?? "forward",
      sizeUSDC:           p.sizeUSDC,
      spreadEntry:        parseFloat((p.entrySpread * 100).toFixed(4)),
      accumulatedFunding: parseFloat(p.accumulatedFunding.toFixed(2)),
      openedAt:           p.openedAt,
      entryDecision:      p.entryDecision ?? null,
      liveGates:          pickLive(p.coin),
    })),
  };
}
