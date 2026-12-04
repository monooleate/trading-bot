// B85b — slow funding-carry decision rule for the paper F-Arb (pure, no I/O).
//
// The same rule the B85 historical backtest validated (PROMISING, math/42), applied
// live to the paper F-Arb behind the `frSlowCarry` knob (default OFF):
//   · only BTC and ETH, only FORWARD (HL perp short + Binance spot long);
//   · enter when the trailing-7-day HL funding sum × (14/7) ≥ 2 × round-trip cost;
//   · hold at least 14 days, then exit when the trailing-3-day sum turns negative.
// The thresholds come from PREREG (0.40% round trip) — NOT from the paper close
// charge, which is more pessimistic (fees + 0.4% paper slippage ≈ 0.69%) — so the
// paper run tests the validated rule under harsher costs.

import { DAY_MS, PREREG, sumWindow, type CarryParams, type FundingEvent } from "./carry-backtest.mts";

export const SLOW_CARRY_COINS: readonly string[] = ["BTC", "ETH"];
export const SLOW_CARRY_STRATEGY = "slow-carry";

export interface SlowCarrySignal {
  sumEntry: number;   // Σ funding over the entry lookback (7 d), fraction of notional
  sumExit: number;    // Σ funding over the exit lookback (3 d)
  events: number;     // events inside the entry lookback
  complete: boolean;  // enough hourly events to trust the sums
}

/** Hourly venue (Hyperliquid): ≥ 90% of the expected events must be present. */
export function slowCarrySignal(events: FundingEvent[], now: number, eventsPerDay = 24, p: CarryParams = PREREG): SlowCarrySignal {
  const ev = [...events].sort((a, b) => a.t - b.t);
  const lo = now - p.entryLookbackDays * DAY_MS;
  const n = ev.filter((e) => e.t > lo && e.t <= now).length;
  return {
    sumEntry: sumWindow(ev, lo, now),
    sumExit: sumWindow(ev, now - p.exitLookbackDays * DAY_MS, now),
    events: n,
    complete: n >= 0.9 * eventsPerDay * p.entryLookbackDays,
  };
}

export interface SlowCarryEntry { ok: boolean; expected: number; required: number; reason: string }

export function slowCarryEntry(coin: string, sig: SlowCarrySignal | null, p: CarryParams = PREREG): SlowCarryEntry {
  const required = p.entryCostMult * 2 * p.costPerSide;
  if (!SLOW_CARRY_COINS.includes(coin)) {
    return { ok: false, expected: 0, required, reason: `Slow carry (B85b): only ${SLOW_CARRY_COINS.join("/")}` };
  }
  if (!sig || !sig.complete) {
    return { ok: false, expected: 0, required, reason: `Slow carry (B85b): incomplete ${p.entryLookbackDays}d funding history (${sig?.events ?? 0} events)` };
  }
  const expected = sig.sumEntry * (p.minHoldDays / p.entryLookbackDays);
  const ok = expected >= required;
  return {
    ok,
    expected,
    required,
    reason: `Slow carry (B85b): ${p.entryLookbackDays}d HL funding ${(sig.sumEntry * 100).toFixed(3)}% → ${p.minHoldDays}d expected ${(expected * 100).toFixed(3)}% ${ok ? "≥" : "<"} ${(required * 100).toFixed(2)}%`,
  };
}

/**
 * Exit check for a slow-carry position. Before the minimum hold it never exits; after
 * it, only a negative trailing-3-day sum closes it. Missing data → hold (no exit on a
 * feed outage).
 */
export function slowCarryExit(heldMs: number, sig: SlowCarrySignal | null, p: CarryParams = PREREG): { exit: boolean; reason: string } {
  const heldDays = heldMs / DAY_MS;
  if (heldDays < p.minHoldDays) return { exit: false, reason: `min hold ${p.minHoldDays}d (${heldDays.toFixed(1)}d)` };
  if (!sig) return { exit: false, reason: "no funding history — hold" };
  if (sig.sumExit < 0) {
    return { exit: true, reason: `Slow carry (B85b): ${p.exitLookbackDays}d HL funding ${(sig.sumExit * 100).toFixed(4)}% < 0 after ${heldDays.toFixed(1)}d` };
  }
  return { exit: false, reason: `${p.exitLookbackDays}d HL funding ${(sig.sumExit * 100).toFixed(4)}% ≥ 0` };
}
