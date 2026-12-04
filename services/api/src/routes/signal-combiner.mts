// netlify/functions/signal-combiner.mts
// GET /.netlify/functions/signal-combiner?slug=us-x-iran-ceasefire-by-april-30
// GET /.netlify/functions/signal-combiner  (auto: top volume piac)
//
// Fundamental Law of Active Management: IR = IC × √N
// Market-specific: minden signal az adott piacra fut
// Output: combined_probability, kelly_fraction, BUY YES/NO/WAIT ajánlás

import type { Context } from "@netlify/functions";
import { getStore } from "@netlify/blobs";
import {
  analyseResolutionRisk,
  applyResolutionAdjustment,
  type MarketMeta,
  type ResolutionRiskScore,
} from "./_resolution-risk.js";
// #5 HAR-RV vol engine (pure math; imported-only, no cycle). Default-off σ source.
import { harRvSigma, type OHLC } from "@core/har-rv.mts";
// #6 first-passage / one-touch pricing + barrier classifier. Default-off routing.
import { oneTouchProbability, classifyBarrierMarket } from "@core/first-passage.mts";
// #7 Deribit risk-neutral density (Breeden–Litzenberger). Default-off σ/prob source.
import { blDigitalAbove, type SmilePoint } from "@core/deribit-rnd.mts";
// B49 #5 OI-Δ × price signal (pure math). Default-off; strike-blind (K_BLIND).
import { oiDeltaProb, classifyOiQuadrant } from "@core/oi-delta.mts";
// B51 multi-coin: shared coin detector + threshold-strike parser (SSOT).
import { coinFromText, parseCryptoAboveStrike, type CoinInfo } from "@core/coin.mts";

// Resolve the coin descriptor for a market (slug + question). Defaults to BTC
// when no coin token is present, so any legacy/ambiguous call prices BTC —
// identical to the pre-B51 hardcoded behaviour.
const BTC_DEFAULT: CoinInfo = coinFromText("bitcoin")!;
function coinOf(m: MarketInfo): CoinInfo {
  return coinFromText(`${m.slug ?? ""} ${m.question ?? ""}`) ?? BTC_DEFAULT;
}

const CORS = {
  "Access-Control-Allow-Origin":  "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Content-Type": "application/json",
};

const GAMMA    = "https://gamma-api.polymarket.com";
const CLOB     = "https://clob.polymarket.com";
import { DATA_API_V2, v2Rows, v2TradeToV1 } from "@core/polymarket-data-v2.mts";
const CACHE_TTL = 3 * 60 * 1000;

const SIGNAL_ICS: Record<string, number> = {
  vol_divergence: 0.06,
  orderflow:      0.09,
  apex_consensus: 0.08,
  cond_prob:      0.07,
  funding_rate:   0.05,
  momentum:       0.06,  // Kakushadze 3.1: price momentum (Jegadeesh & Titman 1993)
  contrarian:     0.05,  // Kakushadze 10.3: mean-reversion vs market index (Wang & Yu 2004)
  pairs_spread:   0.07,  // Kakushadze 3.8: pairs Z-score on related markets
  oi_delta:       0.07,  // B49 #5: open-interest change × price (leverage-flow); measure-first
};

// ─── Market info type ─────────────────────────────────────────────────────────
interface MarketInfo {
  question:         string;
  slug:             string;
  conditionId:      string;
  yesTokenId:       string;
  noTokenId:        string;
  yesPrice:         number;
  noPrice:          number;
  volume24h:        number;
  endDate:          string;
  url:              string;
  // Extra fields for resolution-risk analysis
  rules:            string;
  resolutionSource: string;
  category:         string;
  closed:           boolean;
}

// ─── Helpers shared by both resolution paths ─────────────────────────────────

// Parse the YES / NO clob token IDs from a Gamma market object. The Gamma
// API consistently returns `clobTokenIds` as a JSON-encoded string (e.g.
// '["123…", "456…"]') and does NOT include a top-level `tokens` array on the
// markets endpoint — even though the legacy code path expected one. We keep
// the `tokens` fallback for forward compatibility in case the API ever
// surfaces it, but in practice every modern Polymarket market goes through
// the clobTokenIds JSON-string branch.
function parseTokenIds(m: any): { yesTokenId: string; noTokenId: string } | null {
  // Preferred path — clobTokenIds is the documented field.
  if (m.clobTokenIds) {
    try {
      const ids = typeof m.clobTokenIds === "string"
        ? JSON.parse(m.clobTokenIds)
        : m.clobTokenIds;
      if (Array.isArray(ids) && ids.length >= 2 && ids[0] && ids[1]) {
        return { yesTokenId: String(ids[0]), noTokenId: String(ids[1]) };
      }
    } catch { /* fall through */ }
  }
  // Forward-compatible fallback — if Gamma ever returns a tokens array.
  if (Array.isArray(m.tokens) && m.tokens.length >= 2) {
    const yes = m.tokens.find((t: any) => (t.outcome || "").toUpperCase() === "YES");
    const no  = m.tokens.find((t: any) => (t.outcome || "").toUpperCase() === "NO");
    const a = yes?.token_id ?? m.tokens[0]?.token_id;
    const b = no?.token_id  ?? m.tokens[1]?.token_id;
    if (a && b) return { yesTokenId: String(a), noTokenId: String(b) };
  }
  return null;
}

function parseYesNoPrices(m: any): { yp: number; np: number } {
  try {
    const op = typeof m.outcomePrices === "string"
      ? JSON.parse(m.outcomePrices)
      : m.outcomePrices;
    if (Array.isArray(op) && op.length >= 2) {
      const yp = parseFloat(op[0]);
      const np = parseFloat(op[1]);
      if (Number.isFinite(yp) && Number.isFinite(np)) return { yp, np };
    }
  } catch { /* fall through */ }
  return { yp: 0.5, np: 0.5 };
}

// Resolve a market by its market slug (e.g. "bitcoin-above-80k-on-may-9").
// Returns null if no live market matches. The Gamma `/markets?slug=` endpoint
// returns an array; the market object also carries an `events` array whose
// first entry yields the event slug for URL building.
async function resolveByMarketSlug(slug: string): Promise<MarketInfo | null> {
  try {
    const r = await fetch(
      `${GAMMA}/markets?slug=${encodeURIComponent(slug)}&limit=1`,
      { signal: AbortSignal.timeout(6000) },
    );
    if (!r.ok) return null;
    const data: any = await r.json();
    const list: any[] = Array.isArray(data) ? data : [];
    const m = list[0];
    if (!m) return null;
    if (m.closed === true) return null;
    if (m.endDate && new Date(m.endDate).getTime() < Date.now()) return null;

    const tokens = parseTokenIds(m);
    if (!tokens) return null;
    const { yp, np } = parseYesNoPrices(m);

    const eventSlug = Array.isArray(m.events) && m.events[0]?.slug
      ? String(m.events[0].slug)
      : "";
    const eventDescription = Array.isArray(m.events) && m.events[0]?.description
      ? String(m.events[0].description)
      : "";
    const tags = (Array.isArray(m.events) && m.events[0]?.tags) || m.tags || [];
    const catRaw = Array.isArray(tags) && tags[0]
      ? ((typeof tags[0] === "object" ? tags[0].label : tags[0]) || "").toString()
      : "";

    const marketSlug = String(m.slug || slug);
    return {
      question:         String(m.question || m.title || ""),
      slug:             marketSlug,
      conditionId:      String(m.conditionId || m.id || ""),
      yesTokenId:       tokens.yesTokenId,
      noTokenId:        tokens.noTokenId,
      yesPrice:         yp,
      noPrice:          np,
      volume24h:        parseFloat(m.volume24hr || m.volume || "0") || 0,
      endDate:          String(m.endDate || ""),
      url: eventSlug
        ? `https://polymarket.com/event/${eventSlug}/${marketSlug}`
        : `https://polymarket.com/market/${marketSlug}`,
      rules:            String(m.description || eventDescription || ""),
      resolutionSource: String(m.resolutionSource || ""),
      category:         catRaw,
      closed:           !!m.closed,
    };
  } catch { return null; }
}

// ─── Resolve market from slug or auto-pick top volume ─────────────────────────
async function resolveMarket(slug?: string): Promise<MarketInfo | null> {
  try {
    // FAST PATH — try market-slug lookup first. The auto-trader's signal
    // aggregator passes a *market* slug (e.g. "bitcoin-above-80k-on-may-9"),
    // not an event slug; the legacy events lookup below would return 0
    // hits for those and the function used to 404. The /markets?slug=
    // endpoint resolves the exact market in one call and exposes the
    // parent event slug for URL building.
    if (slug) {
      const fast = await resolveByMarketSlug(slug);
      if (fast) return fast;
    }

    // Use events API for correct event_slug → URL mapping
    const eventsUrl = slug
      ? `${GAMMA}/events?slug=${encodeURIComponent(slug.replace(/-\d+$/, ""))}&limit=5`
      : `${GAMMA}/events?limit=5&order=volume24hr&ascending=false&active=true`;
    const evRes = await fetch(eventsUrl, { signal: AbortSignal.timeout(6000) });
    if (!evRes.ok) return null;
    const events: any[] = await evRes.json().then(d => Array.isArray(d) ? d : []);

    // If slug search returned nothing, try top events
    if (events.length === 0 && slug) {
      const fallback = await fetch(`${GAMMA}/events?limit=10&order=volume24hr&ascending=false&active=true`, { signal: AbortSignal.timeout(6000) });
      if (fallback.ok) {
        const all: any[] = await fallback.json().then(d => Array.isArray(d) ? d : []);
        // Search within all event markets for matching slug
        for (const evt of all) {
          for (const m of (evt.markets || [])) {
            if ((m.slug || "").includes(slug.replace(/-\d+$/, "").slice(0, 15))) {
              events.push(evt);
              break;
            }
          }
          if (events.length > 0) break;
        }
      }
    }

    // Find the right market within events (skip closed/expired)
    for (const evt of events) {
      const eventSlug = evt.slug || "";
      for (const m of (evt.markets || [])) {
        if (m.closed === true) continue;
        if (m.endDate && new Date(m.endDate).getTime() < Date.now()) continue;
        // If specific slug requested, match it
        if (slug && !(m.slug || "").includes(slug.replace(/-\d+$/, "").slice(0, 15))) continue;

        // Parse tokens
        let yesToken: any = null, noToken: any = null;
        if (m.tokens?.length > 0) {
          yesToken = m.tokens.find((t: any) => (t.outcome || "").toUpperCase() === "YES");
          noToken  = m.tokens.find((t: any) => (t.outcome || "").toUpperCase() === "NO");
        }
        if (!yesToken?.token_id && m.clobTokenIds) {
          try {
            const ids = typeof m.clobTokenIds === "string" ? JSON.parse(m.clobTokenIds) : m.clobTokenIds;
            if (ids.length >= 2) { yesToken = { token_id: ids[0] }; noToken = { token_id: ids[1] }; }
          } catch {}
        }
        if (!yesToken?.token_id) continue;

        let yp = 0.5, np = 0.5;
        try {
          const op = typeof m.outcomePrices === "string" ? JSON.parse(m.outcomePrices) : m.outcomePrices;
          if (Array.isArray(op) && op.length >= 2) { yp = parseFloat(op[0]); np = parseFloat(op[1]); }
        } catch {}

        const marketSlug = m.slug || "";
        const tags = evt.tags || m.tags || [];
        const catRaw = Array.isArray(tags) && tags[0]
          ? ((typeof tags[0] === "object" ? tags[0].label : tags[0]) || "").toString()
          : "";
        return {
          question:         m.question || m.title || evt.title || "",
          slug:             marketSlug,
          conditionId:      m.id || m.conditionId || "",
          yesTokenId:       yesToken.token_id,
          noTokenId:        noToken?.token_id || "",
          yesPrice:         yp,
          noPrice:          np,
          volume24h:        parseFloat(m.volume24hr || m.volume || 0),
          endDate:          m.endDate || "",
          url:              eventSlug && marketSlug
            ? `https://polymarket.com/event/${eventSlug}/${marketSlug}`
            : eventSlug
              ? `https://polymarket.com/event/${eventSlug}`
              : "",
          rules:            m.description || evt.description || "",
          resolutionSource: m.resolutionSource || "",
          category:         catRaw,
          closed:           !!m.closed,
        };
      }
    }
    return null;
  } catch { return null; }
}

// ─── Price data with geo-block fallback ───────────────────────────────────────
// B51: coin-parametrized (default BTC). Each source is asked for the coin's own
// symbol/id so ETH/SOL markets get their own spot + realized-vol series.
async function fetchCloses(limit: number, coin: CoinInfo = BTC_DEFAULT): Promise<number[]> {
  // 1. Binance Futures
  try {
    const r = await fetch(`https://fapi.binance.com/fapi/v1/klines?symbol=${coin.binance}&interval=1m&limit=${limit}`, { signal: AbortSignal.timeout(5000) });
    if (r.ok) { const k = await r.json() as any[][]; return k.map(c => parseFloat(c[4])); }
  } catch {}
  // 2. CoinGecko OHLC
  try {
    const r = await fetch(`https://api.coingecko.com/api/v3/coins/${coin.coingecko}/ohlc?vs_currency=usd&days=1`, { signal: AbortSignal.timeout(8000) });
    if (r.ok) { const d = await r.json() as number[][]; return d.slice(-limit).map(c => c[4]); }
  } catch {}
  // 3. CryptoCompare
  try {
    const r = await fetch(`https://min-api.cryptocompare.com/data/v2/histominute?fsym=${coin.fsym}&tsym=USD&limit=${limit}`, { signal: AbortSignal.timeout(6000) });
    if (r.ok) { const d = await r.json() as any; return (d.Data?.Data || []).map((c: any) => c.close); }
  } catch {}
  return [];
}

// #5 HAR-RV: daily OHLC bars (oldest→newest) for the persistence-aware σ.
// Binance Futures 1d klines primary; CryptoCompare histoday fallback. Returns
// [] on failure so getVolSignal falls back to the legacy 20-min RV.
async function fetchDailyOHLC(days: number, coin: CoinInfo = BTC_DEFAULT): Promise<OHLC[]> {
  // 1. Binance Futures 1d klines: [openTime, open, high, low, close, ...]
  try {
    const r = await fetch(`https://fapi.binance.com/fapi/v1/klines?symbol=${coin.binance}&interval=1d&limit=${days}`, { signal: AbortSignal.timeout(6000) });
    if (r.ok) {
      const k = await r.json() as any[][];
      return k.map((c) => ({ open: +c[1], high: +c[2], low: +c[3], close: +c[4] }));
    }
  } catch {}
  // 2. CryptoCompare histoday
  try {
    const r = await fetch(`https://min-api.cryptocompare.com/data/v2/histoday?fsym=${coin.fsym}&tsym=USD&limit=${days}`, { signal: AbortSignal.timeout(8000) });
    if (r.ok) {
      const d = await r.json() as any;
      return (d.Data?.Data || []).map((c: any) => ({ open: +c.open, high: +c.high, low: +c.low, close: +c.close }));
    }
  } catch {}
  return [];
}

// #7 Deribit BTC option chain (5-min in-process cache; the smile is the same
// across BTC markets in one scan). get_instruments → strike/expiry/name;
// get_book_summary_by_currency → per-instrument mark_iv (percent).
// B51: per-currency cache (Deribit lists BTC + ETH option chains; SOL/others
// have none → getVolSignal skips the Deribit path and falls back to model σ).
const _deribitCache = new Map<string, { ts: number; instruments: any[]; ivMap: Map<string, number> }>();
async function fetchDeribitRaw(currency: string = "BTC"): Promise<{ instruments: any[]; ivMap: Map<string, number> } | null> {
  const cached = _deribitCache.get(currency);
  if (cached && Date.now() - cached.ts < 5 * 60 * 1000) return cached;
  try {
    const [instR, sumR] = await Promise.all([
      fetch(`https://www.deribit.com/api/v2/public/get_instruments?currency=${currency}&kind=option&expired=false`, { signal: AbortSignal.timeout(6000) }),
      fetch(`https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=${currency}&kind=option`, { signal: AbortSignal.timeout(6000) }),
    ]);
    if (!instR.ok || !sumR.ok) return null;
    const instruments = ((await instR.json()) as any).result || [];
    const summary = ((await sumR.json()) as any).result || [];
    const ivMap = new Map<string, number>();
    for (const s of summary) {
      if (typeof s.mark_iv === "number" && s.mark_iv > 0) ivMap.set(s.instrument_name, s.mark_iv);
    }
    const entry = { ts: Date.now(), instruments, ivMap };
    _deribitCache.set(currency, entry);
    return entry;
  } catch { return null; }
}

// Build the call-option implied-vol smile for the Deribit expiry nearest ≥ the
// market's endDate (else the latest available). Returns [] on failure so
// getVolSignal falls back to the model σ. Note: the smile provides the vol
// LEVEL + skew; pricing uses the Polymarket horizon T (flat term-structure
// proxy — full term-structure interpolation is a Hetzner/SSVI follow-up).
async function fetchDeribitSmile(endDateMs: number, currency: string = "BTC"): Promise<SmilePoint[]> {
  const raw = await fetchDeribitRaw(currency);
  if (!raw) return [];
  const calls = raw.instruments.filter(
    (i: any) =>
      (i.option_type === "call" || /-C$/.test(String(i.instrument_name || ""))) &&
      typeof i.strike === "number" &&
      typeof i.expiration_timestamp === "number",
  );
  if (calls.length === 0) return [];
  const expiries = [...new Set(calls.map((c: any) => c.expiration_timestamp as number))].sort((a, b) => a - b);
  const chosen = expiries.find((e) => e >= endDateMs) ?? expiries[expiries.length - 1];
  const smile: SmilePoint[] = [];
  for (const c of calls) {
    if (c.expiration_timestamp !== chosen) continue;
    const iv = raw.ivMap.get(c.instrument_name);
    if (typeof iv === "number" && iv > 0) smile.push({ strike: c.strike, iv: iv / 100 });
  }
  return smile;
}

// ─── 1. VOL DIVERGENCE SIGNAL — Black-Scholes digital option pricing ─────────
//
// 2026-05-11 (Tier 1) redesign: a korábbi képlet (`iv = 2|yp−0.5|/√T × 100`)
// nem volt érvényes Black-Scholes implied vol — egy önkényes mapping ami a
// YES árat kvázi-újraskálázta IV-be. Short horizonton degenerált
// (1h-os gate kellett, 30. session A-fix), és az output [0.1, 0.9]
// clamp-elt normalizált zaj volt, nem fair value.
//
// Új megközelítés: a Polymarket BTC up/down piacok matematikailag
// **digitális call opciók** — payoff $1 ha S(T) > K, $0 ha S(T) ≤ K. A
// Black-Scholes digital pricing zárt formában létezik:
//
//     fair YES = N(d₂),   d₂ = [ln(S/K) − σ²/2 · T] / (σ · √T)
//
// ahol:
//   • S = current BTC spot price
//   • K = reference / strike price (a piac kezdetekor érvényes BTC ár)
//   • T = idő a resolution-ig (years)
//   • σ = realized vol annualizált
//
// Output: a `prob` MOST a fair YES price közvetlenül (nem önkényes score) —
// a signal-combiner ezt 0–1 között súlyozza a többi 7 signal-lal, és a
// `signal-aggregator` ezt veti össze a market YES árához mint edge.
//
// A short-horizon gate eltűnik: a d₂ képlet T → 0 limit-en jól viselkedik,
// és a 1h gate csak az előző (helytelen) formula degenerációja miatt
// kellett. Az új signal a 5m/15m BTC piacokon is érvényes jelet ad.

// Standard normal CDF (Abramowitz & Stegun 26.2.17 approximation, max
// error ≈ 7.5e-8). Minden bemeneten finite output, két oldali szimmetria.
function normalCdf(z: number): number {
  if (!Number.isFinite(z)) return 0.5;
  const absZ = Math.abs(z);
  const t = 1 / (1 + 0.2316419 * absZ);
  const pdf = Math.exp(-0.5 * absZ * absZ) / Math.sqrt(2 * Math.PI);
  const poly =
    0.319381530 * t -
    0.356563782 * t * t +
    1.781477937 * t * t * t -
    1.821255978 * t * t * t * t +
    1.330274429 * t * t * t * t * t;
  const cdf = 1 - pdf * poly;
  return z >= 0 ? cdf : 1 - cdf;
}

// Slug-based threshold K-parser for `bitcoin-above-Nk-on-...` markets.
// These markets pay $1 if BTC > $N×1000 at resolution — so the strike
// price is LITERALLY $N×1000, not the spot at market-open. Without this
// parser the vol_divergence signal falls back to K=S (or openedAt-fetched
// K which only works for up-or-down markets), making d₂ ≈ −σ·√T/2 and
// fair YES ≈ 0.5 for ALL above-Nk markets regardless of N. The combiner
// then averages this near-noise output with 7 K-blind directional signals
// and outputs finalProb ≈ 0.5 ± small drift — the bot reads this as "huge
// edge" against the actual market price, opening contrarian trades on
// noise. Bug surfaced 2026-05-15 with 3 simultaneous contrarian trades
// on near-identical finalProb values (0.46, 0.47, 0.47 across 78K/80K/82K
// markets). B51: delegates to the shared `parseCryptoAboveStrike` (@core/coin),
// which is now the single source of truth also used by cross-position-gates.
// Returns K in USD and handles both BTC "k"-suffix (78k→78000) and ETH literal
// (3000→3000) conventions.
function parseThresholdK(slug: string | undefined | null): number | null {
  return parseCryptoAboveStrike(slug)?.K ?? null;
}

// Strike-price estimate: a BTC up/down piacok jellemzően a `openedAt`-kori
// BTC árhoz képest mérnek. Ha a piac kezdete kiszámítható (durationMs-ből),
// a referencia árat egy 1m Binance kline lekérdezéssel kapjuk meg arra a
// timestamp-re. Ha nincs durationMs (legacy / daily piacok), fallback a
// jelenlegi spot árra → d₂ ≈ −σ·√T/2 → fair YES ≈ 0.5 (semleges signal).
// 2026-05-15: az `above-Nk` piacokra a `parseThresholdK` veszi át (literal
// strike). Az up-or-down logika ezen kívül változatlan.
async function fetchBtcPriceAt(timestampMs: number, coin: CoinInfo = BTC_DEFAULT): Promise<number | null> {
  try {
    const r = await fetch(
      `https://fapi.binance.com/fapi/v1/klines?symbol=${coin.binance}&interval=1m&startTime=${timestampMs}&endTime=${
        timestampMs + 60_000
      }&limit=1`,
      { signal: AbortSignal.timeout(5000) },
    );
    if (!r.ok) return null;
    const k = (await r.json()) as any[][];
    if (!Array.isArray(k) || k.length === 0) return null;
    const close = parseFloat(k[0][4]);
    return Number.isFinite(close) ? close : null;
  } catch {
    return null;
  }
}

interface VolSignalOptions {
  /** Master kill-switch for the BS digital signal. Default true. */
  enabled?: boolean;
  /** Fetch the strike from Binance 1m kline at openedAt. If false, K=S
   *  fallback (ATM, signal ≈ 0.5). Saves 1 Binance call per signal. */
  strikeFetchEnabled?: boolean;
  /** #5 vol engine for σ. "legacy" = 20-min minutely RV (default, unchanged);
   *  "har-rv" = HAR-RV on daily Rogers–Satchell RV (persistence-aware, stabler
   *  — the discovery §7 #5 upgrade). Default-off: flip via Settings `useHarRv`
   *  after the #1 harness shows a threshold-market Brier gain. */
  volEngine?: "legacy" | "har-rv";
  /** #6 first-passage routing. When true, a market classified as a "touch"
   *  ("reach/hit K by date") is priced with the one-touch first-passage
   *  probability instead of the terminal N(d₂) (which understates it up to
   *  ~2×). Default-off; only fires on real-strike touch markets → zero effect
   *  on the current up-or-down / above-on (terminal) mix. */
  firstPassage?: boolean;
  /** #7 Deribit market-implied pricing. When true, a terminal threshold market
   *  with a real strike is priced with the Breeden–Litzenberger market-implied
   *  P(S_T>K) from the Deribit BTC option smile (a far better, forward-looking
   *  estimate than realized vol) instead of our own N(d₂). Default-off; falls
   *  back to the model σ on any Deribit fetch failure. */
  deribitIV?: boolean;
}

async function getVolSignal(
  market: MarketInfo,
  options: VolSignalOptions = {},
): Promise<{ prob: number | null; detail: any }> {
  // Master kill-switch: if disabled, return null so the combiner skips
  // this signal entirely (effectively reverts to the pre-Tier 1 7-signal
  // setup). Useful if the new BS pricing turns out to be IC-noise on the
  // user's market mix.
  if (options.enabled === false) {
    return { prob: null, detail: { skipped: "vol_divergence disabled via Settings" } };
  }
  const strikeFetchEnabled = options.strikeFetchEnabled !== false;
  const coin = coinOf(market);   // B51: price the market's own coin (default BTC)
  try {
    // Time horizon (years) a resolution-ig. Negatív/nulla horizonton skip.
    let timeHours = 0.25; // default 15min — overridden below
    if (market.endDate) {
      const rem = (new Date(market.endDate).getTime() - Date.now()) / 3600000;
      if (!Number.isFinite(rem) || rem <= 0) {
        return { prob: null, detail: { skipped: "endDate in past or invalid", rem } };
      }
      if (rem > 720) {
        return { prob: null, detail: { skipped: "horizon > 30 days, BS not applicable", rem } };
      }
      timeHours = rem;
    }
    const T = timeHours / (365 * 24);

    // 1. Realized vol annualizált (jelenlegi RV15 logika érintetlen).
    const closes = await fetchCloses(20, coin);
    if (closes.length < 5) return { prob: null, detail: { error: "no price data" } };
    // B21 (2026-06-04) σ-glitch guard. The 20-sample minutely realized-vol
    // is dominated by its single largest |return|: one spurious ~3%/min
    // print inflates the annualized σ ~10× (observed 46.9% → 495.5% on
    // repeat calls for the SAME market), which collapses the BS-digital
    // fairYes toward 0.5 for EVERY strike — the K-aware signal silently
    // dies and the bot trades flat noise. Two guards:
    //   (1) winsorize each per-minute log-return to ±2.5% (no normal BTC
    //       minute moves that much; beyond it is almost always a feed
    //       glitch), damping single-bar leverage on the variance; and
    //   (2) if the annualized σ still lands outside a sane BTC band
    //       [10%, 200%], treat the reading as unreliable and return null.
    //       A MISSING vol signal is safe (no K-anchor → combiner stays near
    //       0.5 → the confidence gate blocks the trade); a GLITCHED one is
    //       not (it flattens fairYes and fabricates edge).
    const RET_CLIP = 0.025;
    const returns = closes.slice(1).map((c, i) => {
      const r = Math.log(c / closes[i]);
      return Math.max(-RET_CLIP, Math.min(RET_CLIP, r));
    });
    const mean = returns.reduce((s, v) => s + v, 0) / returns.length;
    let sigmaAnnual = Math.sqrt(
      (returns.reduce((s, v) => s + (v - mean) ** 2, 0) / returns.length) * 365 * 24 * 60,
    );
    let sigmaSource = "rv15-minutely";

    // #5 (model-discovery) — HAR-RV vol engine override (default-OFF via
    // Settings `useHarRv`). Replaces the noisy 20-minute RV with a HAR blend of
    // daily Rogers–Satchell realized variance (day/week/month averages) —
    // persistence-aware and far more stable, so the K-aware BS-digital anchor
    // gets a better σ. On any fetch/estimation failure we KEEP the legacy σ
    // (graceful fallback → zero regression). The sane-band guard below applies
    // to whichever σ is chosen.
    if (options.volEngine === "har-rv") {
      const dailyBars = await fetchDailyOHLC(30, coin);
      const har = harRvSigma(dailyBars);
      if (har.ok && Number.isFinite(har.sigmaAnnual) && har.sigmaAnnual > 0) {
        sigmaAnnual = har.sigmaAnnual;
        sigmaSource = `har-rv(${har.nBars}d)`;
      }
    }

    if (!Number.isFinite(sigmaAnnual) || sigmaAnnual <= 0) {
      return { prob: null, detail: { error: "sigma invalid", sigmaAnnual, sigmaSource } };
    }
    const SIGMA_MIN = 0.10, SIGMA_MAX = 2.0;
    if (sigmaAnnual < SIGMA_MIN || sigmaAnnual > SIGMA_MAX) {
      return {
        prob: null,
        detail: {
          skipped: "sigma out of sane band — glitch guard (B21)",
          sigmaAnnual: (sigmaAnnual * 100).toFixed(1) + "%",
          band: `[${SIGMA_MIN * 100}%, ${SIGMA_MAX * 100}%]`,
        },
      };
    }

    // 2. Spot ár (S) — a legfrissebb close.
    const S = closes[closes.length - 1];
    if (!Number.isFinite(S) || S <= 0) return { prob: null, detail: { error: "spot invalid" } };

    // 3. Strike ár (K) — a piac kezdetekor érvényes BTC ár, ha tudjuk.
    //    `openedAtEstimate`-et a btc-market-finder számolja a durationMs-ből.
    //    Külső input itt: a MarketInfo-ban a `endDate` + signal-combiner
    //    saját parsing-jából csak az endDate van; az openedAt-et a
    //    durationMs-ből származtatjuk a kérdésből.
    let K = S; // fallback: ATM (signal ≈ 0.5)
    let strikeSource: "slug-threshold" | "fetched" | "spot-fallback" | "fetch-disabled" =
      "spot-fallback";
    // Priority 1: literal threshold from slug (above-Nk markets). This is
    // the most reliable K source because it's the market's resolution
    // criterion verbatim — no Binance round-trip needed, no openedAt
    // estimation error. Skips the fetch-disabled guard since slug parsing
    // is local + free.
    const thresholdK = parseThresholdK(market.slug);
    if (thresholdK !== null) {
      K = thresholdK;
      strikeSource = "slug-threshold";
    } else if (!strikeFetchEnabled) {
      strikeSource = "fetch-disabled";
    } else {
      // Priority 2 (up-or-down markets): K = BTC price at openedAt.
      const durationMs = parseDurationFromQuestion(market.question);
      if (durationMs && market.endDate) {
        const endTs = new Date(market.endDate).getTime();
        if (Number.isFinite(endTs)) {
          const openTs = endTs - durationMs;
          if (openTs < Date.now() && openTs > Date.now() - 24 * 60 * 60 * 1000) {
            const fetched = await fetchBtcPriceAt(openTs, coin);
            if (fetched && fetched > 0) {
              K = fetched;
              strikeSource = "fetched";
            }
          }
        }
      }
    }

    // 4. Black-Scholes digital call: fair YES = N(d₂).
    //    r = 0 short horizonton (5m–48h, intra-day kamatlábat elhanyagoljuk).
    const sqrtT = Math.sqrt(T);
    const d2 = (Math.log(S / K) - 0.5 * sigmaAnnual * sigmaAnnual * T) / (sigmaAnnual * sqrtT);
    if (!Number.isFinite(d2)) {
      return { prob: null, detail: { error: "d2 non-finite", S, K, sigmaAnnual, T } };
    }
    let fairYes = normalCdf(d2);
    let pricingKind: "terminal" | "touch" | "deribit-rnd" = "terminal";

    // #7 (model-discovery) — Deribit market-implied pricing (default-OFF via
    // Settings `useDeribitIV`). On a TERMINAL threshold market with a real
    // strike, replace our N(d₂) with the Breeden–Litzenberger market-implied
    // P(S_T>K) read off the Deribit BTC option smile (forward-looking, reflects
    // the real IV level + skew — a strictly better risk-neutral estimate than
    // our realized-vol σ; the RN→physical gap is corrected downstream by #2
    // calibration). Any fetch/estimation failure keeps the model fairYes →
    // zero regression. Touch markets are handled by #6 below instead.
    if (
      options.deribitIV &&
      coin.deribit &&   // B51: only BTC/ETH have a Deribit option chain; else keep model σ
      market.endDate &&
      (strikeSource === "slug-threshold" || strikeSource === "fetched") &&
      classifyBarrierMarket(market.slug, market.question) === "terminal"
    ) {
      const smile = await fetchDeribitSmile(new Date(market.endDate).getTime(), coin.deribit);
      if (smile.length >= 2) {
        const p = blDigitalAbove(S, K, smile, T);
        if (Number.isFinite(p)) { fairYes = p; pricingKind = "deribit-rnd"; }
      }
    }

    // #6 (model-discovery) — first-passage routing (default-OFF via Settings
    // `useFirstPassage`). A "touch" market ("reach/hit K by date") resolves YES
    // if the price EVER hits K before T → strictly higher than the terminal
    // N(d₂), which understates it up to ~2×. Only fires when (a) the knob is on,
    // (b) the question/slug carries a touch verb, and (c) K is a REAL strike
    // (slug-threshold or fetched), never the ATM K=S fallback. Zero effect on
    // the current up-or-down / above-on (terminal) mix.
    if (
      options.firstPassage &&
      (strikeSource === "slug-threshold" || strikeSource === "fetched") &&
      classifyBarrierMarket(market.slug, market.question) === "touch"
    ) {
      const touch = oneTouchProbability(S, K, sigmaAnnual, T);
      if (Number.isFinite(touch)) {
        fairYes = touch;
        pricingKind = "touch";
      }
    }

    return {
      prob: fairYes,
      detail: {
        coin: coin.base,
        S: S.toFixed(2),
        K: K.toFixed(2),
        strikeSource,
        sigmaAnnual: (sigmaAnnual * 100).toFixed(1) + "%",
        sigmaSource,
        pricingKind,
        timeHours: timeHours.toFixed(3),
        d2: d2.toFixed(3),
        fairYes: fairYes.toFixed(3),
        marketYes: market.yesPrice.toFixed(3),
        edge: (fairYes - market.yesPrice).toFixed(3),
      },
    };
  } catch (err: any) {
    return { prob: null, detail: { error: err?.message ?? "unknown" } };
  }
}

// Load the Tier 1 vol-signal toggles from the trader-settings Blobs store.
// Dynamic import + try/catch so a settings outage doesn't take down the
// signal combiner. Defaults match the hardcoded values: signal ON, strike
// fetch ON.
async function loadVolSignalOptions(): Promise<VolSignalOptions> {
  try {
    const mod: any = await import("./trader-settings.mts");
    const ov = await mod.loadRuntimeOverrides();
    return {
      enabled:            ov.volSignalEnabled      === undefined ? true : ov.volSignalEnabled === 1,
      strikeFetchEnabled: ov.volStrikeFetchEnabled === undefined ? true : ov.volStrikeFetchEnabled === 1,
      volEngine:          ov.useHarRv === 1 ? "har-rv" : "legacy",
      firstPassage:       ov.useFirstPassage === 1,
      deribitIV:          ov.useDeribitIV === 1,
    };
  } catch {
    return { enabled: true, strikeFetchEnabled: true, volEngine: "legacy", firstPassage: false, deribitIV: false };
  }
}

// Sprint 42A (2026-05-15): load the K-blind downweight knob from the
// trader-settings Blobs store. Default 1.0 (zero behavior change). The
// combiner uses this only on threshold (BTC-above-K) markets; on
// directional / up-or-down markets the value is ignored. Safe-fallback
// on any settings outage so the combiner never breaks.
async function loadKBlindDownweight(): Promise<number> {
  try {
    const mod: any = await import("./trader-settings.mts");
    const ov = await mod.loadRuntimeOverrides();
    if (typeof ov.combinerKBlindDownweight === "number" && Number.isFinite(ov.combinerKBlindDownweight)) {
      return Math.max(0, Math.min(1, ov.combinerKBlindDownweight));
    }
    return 1.0;
  } catch {
    return 1.0;
  }
}

// B21 (2026-06-04): load the K-anchor strength knob. Default 1.0 = anchoring
// ON (threshold markets only). The diagnosis proved the K-blind downweight
// alone is insufficient — the IC-weighted average still floors the combined
// toward 0.5 — so anchoring is enabled by default. Safe-fallback on outage.
async function loadKAnchorStrength(): Promise<number> {
  try {
    const mod: any = await import("./trader-settings.mts");
    const ov = await mod.loadRuntimeOverrides();
    if (typeof ov.combinerKAnchorStrength === "number" && Number.isFinite(ov.combinerKAnchorStrength)) {
      return Math.max(0, Math.min(1, ov.combinerKAnchorStrength));
    }
    return 1.0;
  } catch {
    return 1.0;
  }
}

// #3 (model-discovery, 2026-09-01): load the general log-odds pool strength.
// Default 0 = OFF (pure linear pool, ZERO behaviour change) — the safe,
// measure-first rollout. On DIRECTIONAL markets, s>0 blends the linear
// combined with a weighted-mean log-odds pool (more decisive than the
// arithmetic mean, but bounded — the mean form does NOT over-count redundant
// signals the way a log-odds SUM would). Threshold markets are untouched
// (the B21 K-anchor already pools in log-odds space there). Flip only after
// the proper-scoring harness (#1) shows a gain. Safe-fallback on outage.
async function loadLogOddsStrength(): Promise<number> {
  try {
    const mod: any = await import("./trader-settings.mts");
    const ov = await mod.loadRuntimeOverrides();
    if (typeof ov.combinerLogOddsStrength === "number" && Number.isFinite(ov.combinerLogOddsStrength)) {
      return Math.max(0, Math.min(1, ov.combinerLogOddsStrength));
    }
    return 0;
  } catch {
    return 0;
  }
}

// #8 (model-discovery): disagreement-gated extremizing strength. Default 0 =
// OFF (a=1, no change). Safe-fallback on outage.
async function loadExtremizeStrength(): Promise<number> {
  try {
    const mod: any = await import("./trader-settings.mts");
    const ov = await mod.loadRuntimeOverrides();
    if (typeof ov.combinerExtremizeStrength === "number" && Number.isFinite(ov.combinerExtremizeStrength)) {
      return Math.max(0, Math.min(1, ov.combinerExtremizeStrength));
    }
    return 0;
  } catch {
    return 0;
  }
}

// Duration parser — egyezik a btc-market-finder.mts logikájával, de ott a
// MarketInfo `question` mezőben van, itt is. Másolat hogy az import-cikkust
// elkerüljük (signal-combiner.mts top-level, auto-trader almodul → körutas).
function parseDurationFromQuestion(question: string): number | null {
  if (!question) return null;
  const q = question.toLowerCase();
  const re = /(\d+)\s*(second|sec|s|minute|min|m|hour|hr|h)\b/;
  const match = q.match(re);
  if (!match) return null;
  const n = parseInt(match[1], 10);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = match[2];
  if (unit.startsWith("s")) return n * 1000;
  if (unit.startsWith("h")) return n * 60 * 60 * 1000;
  return n * 60 * 1000; // minutes
}

// ─── 2. ORDER FLOW SIGNAL ────────────────────────────────────────────────────
// Market-specific: az adott piac CLOB order book imbalance-a
async function getOrderflowSignal(market: MarketInfo): Promise<{ prob: number | null; detail: any }> {
  try {
    if (!market.yesTokenId) return { prob: null, detail: { note: "no token_id" } };

    const bookRes = await fetch(`${CLOB}/book?token_id=${market.yesTokenId}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!bookRes.ok) return { prob: 0.5, detail: { note: "book unavailable" } };
    const book = await bookRes.json() as any;

    const bidVol = (book.bids || []).reduce((s: number, b: any) => s + parseFloat(b.size || 0), 0);
    const askVol = (book.asks || []).reduce((s: number, a: any) => s + parseFloat(a.size || 0), 0);
    const total  = bidVol + askVol;

    if (total === 0) {
      // Fallback: midpoint vs current price
      try {
        const midRes = await fetch(`${CLOB}/midpoint?token_id=${market.yesTokenId}`, { signal: AbortSignal.timeout(4000) });
        if (midRes.ok) {
          const midData = await midRes.json() as any;
          const mid = parseFloat(midData.mid || 0.5);
          const drift = mid - market.yesPrice;
          const prob = Math.max(0.1, Math.min(0.9, 0.5 + drift * 2));
          return { prob, detail: { mid, drift: drift.toFixed(3), source: "midpoint" } };
        }
      } catch {}
      return { prob: 0.5, detail: { note: "empty book" } };
    }

    const bidPct = bidVol / total;
    const prob   = Math.max(0.1, Math.min(0.9, 0.3 + bidPct * 0.4));
    return { prob, detail: { bid_pct: bidPct.toFixed(2), bid_vol: bidVol.toFixed(0), ask_vol: askVol.toFixed(0) } };
  } catch { return { prob: null, detail: null }; }
}

// ─── 3. APEX CONSENSUS SIGNAL ─────────────────────────────────────────────────
// Market-specific: top walletok trade-jeit szűri az adott piac conditionId-jára.
//
// Wallet ranking (2026-05-11 audit fix #C): a régi képlet a "PnL"-t úgy
// számolta, hogy `SELL → +cash`, `BUY → -cash`. Ez csak a CASH FLOW, NEM a
// realised PnL — egy 100% BUY wallet ami nyer a settlement-en is negatív
// "PnL"-t mutatott (mert a settlement-bevétel nem szerepel a /trades
// feedben). Így a "top 10" valójában a "top sellers" volt. Az új ranking
// a wallet **aktivitását** méri: total notional traded × distinct markets,
// ami a "honnan vannak az informált trader-ek" arányos proxy-ja. A
// részletes per-wallet PnL kalkuláció a /apex-wallets endpoint dolga
// (Tab 8) — ez a signal csak quick aggregate consensus.
async function getApexSignal(market: MarketInfo): Promise<{ prob: number | null; detail: any }> {
  try {
    const tradesRes = await fetch(
      `${DATA_API_V2}/trades?limit=500`, // B84: v1 retired (410); the bare v2 feed is newest first
      { signal: AbortSignal.timeout(8000) },
    );
    if (!tradesRes.ok) return { prob: null, detail: null };
    const allTrades: any[] = v2Rows(await tradesRes.json()).map(v2TradeToV1);
    if (!allTrades.length) return { prob: null, detail: null };

    // Aggregate activity per wallet — total notional + distinct markets.
    // Distinct-markets count is a better diversity proxy than raw trade
    // count (single-market spammers get filtered out by the multiplier).
    const walletMap: Record<string, { notional: number; markets: Set<string>; trades: any[] }> = {};
    for (const t of allTrades) {
      const addr = t.proxyWallet || t.maker || "";
      if (!addr) continue;
      if (!walletMap[addr]) walletMap[addr] = { notional: 0, markets: new Set(), trades: [] };
      const size  = parseFloat(t.size  || 0);
      const price = parseFloat(t.price || 0);
      walletMap[addr].notional += size * price;
      const cid = String(t.conditionId || t.market || "");
      if (cid) walletMap[addr].markets.add(cid);
      walletMap[addr].trades.push(t);
    }

    // Top 10 wallets by activity score = notional × √distinctMarkets.
    // √ shrinks the bonus so a wallet trading 100 markets isn't 10× a
    // wallet trading 10 markets — diminishing returns matches the
    // empirical "informed trader" pattern.
    const topWallets = Object.entries(walletMap)
      .map(([addr, w]) => ({
        addr,
        score: w.notional * Math.sqrt(w.markets.size),
        data: w,
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 10)
      .map((w) => [w.addr, w.data] as [string, { notional: number; markets: Set<string>; trades: any[] }]);

    // Filter trades for THIS market's conditionId
    const cid = market.conditionId;
    let marketBuys = 0, marketSells = 0, marketWallets = 0;
    for (const [, data] of topWallets) {
      const mktTrades = data.trades.filter((t: any) =>
        (t.conditionId || t.market || "") === cid
      );
      if (mktTrades.length > 0) {
        marketWallets++;
        for (const t of mktTrades) {
          if ((t.side || "").toUpperCase() === "BUY") marketBuys++;
          else marketSells++;
        }
      }
    }

    const total = marketBuys + marketSells;
    if (total === 0) {
      // No apex trades for this specific market → use global signal
      let globalBuys = 0, globalTotal = 0;
      for (const [, data] of topWallets.slice(0, 5)) {
        for (const t of data.trades.slice(0, 10)) {
          globalTotal++;
          if ((t.side || "").toUpperCase() === "BUY") globalBuys++;
        }
      }
      if (globalTotal === 0) return { prob: 0.5, detail: { note: "no data" } };
      const gBuyPct = globalBuys / globalTotal;
      return {
        prob: Math.max(0.1, Math.min(0.9, 0.5 + (gBuyPct - 0.5) * 0.3)),
        detail: { buy_pct: gBuyPct.toFixed(2), scope: "global", wallets: topWallets.length },
      };
    }

    const buyPct = marketBuys / total;
    const prob = Math.max(0.1, Math.min(0.9, 0.5 + (buyPct - 0.5) * 0.6));
    return {
      prob,
      detail: {
        buy_pct: buyPct.toFixed(2),
        buys: marketBuys, sells: marketSells,
        apex_wallets: marketWallets,
        scope: "market-specific",
      },
    };
  } catch { return { prob: null, detail: null }; }
}

// ─── 4. CONDITIONAL PROBABILITY SIGNAL ────────────────────────────────────────
// Market-specific: az adott piac complement check + related markets monotonicity.
//
// Direction-aware violation (2026-05-11 audit fix #D): a régi kód a
// `violationDir`-t csak a complement-check előjeléből származtatta, és
// a monoton-violation magnitúdóját VAKON adta hozzá. Két különböző
// violation-irány kioltása NEM működött — egy "YES overpriced via
// complement" + "YES underpriced via earlier related" nettó signed
// 0-ra konvergált volna a helyes képletben, de a régi kódban az
// abszolút értékeket összeadta. Most:
//
//   - complementDir = ha complement > 1 → YES overpriced → -1 (NO bias)
//                     ha complement < 1 → YES underpriced → +1 (YES bias)
//   - monotonDir:   per-related-market signed contribution
//   - netDir × magnitude → signed shift a 0.5-ről
async function getCondProbSignal(market: MarketInfo): Promise<{ prob: number | null; detail: any }> {
  try {
    // 1. Complement check for THIS market — signed
    const complement = market.yesPrice + market.noPrice;
    const dev = complement - 1.0;
    // dev > 0 (YES+NO > 1) → YES overpriced → NO bias (−1)
    // dev < 0 (YES+NO < 1) → YES underpriced → YES bias (+1)
    const complementSigned = -dev;  // signed contribution toward p(YES)

    // 2. Search related markets for monotonicity violations
    //
    // 2026-06-14 fix (cond_prob cross-strike contamination): the monotonicity
    // invariant P(YES by earlier deadline) ≤ P(YES by later deadline) only
    // holds for the SAME strike across different dates. The old code matched
    // related markets by shared question keywords ("bitcoin", "above") with NO
    // strike check, so it compared DIFFERENT strikes (e.g. above-60k @ ~0.84
    // vs our above-66k @ ~0.10) as if they were the same series — generating
    // huge spurious "violations" that saturated the signed shift at its −0.3
    // cap. That pinned cond_prob to 0.2 (a constant bearish pull carrying
    // ~0.17 combiner weight) and biased every BTC threshold market toward NO,
    // contributing to the 2026-06 crypto losing streak. Now we only compare
    // markets with the IDENTICAL parsed strike K, and skip the monotonicity
    // component entirely for non-threshold markets (up-or-down has no strike →
    // no monotonic family, so cond_prob falls back to the complement check).
    // B51: match related markets on the SAME coin AND strike. parseThresholdK
    // now returns USD across coins, so a BTC $78,000 and a (hypothetical) ETH
    // $78,000 strike would otherwise collide — compare the full {coin,K} identity.
    const self = parseCryptoAboveStrike(market.slug);
    const selfK = self?.K ?? null;
    let monotonSigned = 0;  // signed contribution from related markets
    let monotonAbsSum = 0;  // for detail display only
    let relatedCount = 0;

    if (self !== null) {
      try {
        const mRes = await fetch(
          `${GAMMA}/markets?active=true&closed=false&limit=30&order=volume24hr&ascending=false`,
          { signal: AbortSignal.timeout(5000) },
        );
        if (mRes.ok) {
          const mData = await mRes.json() as any;
          const all = Array.isArray(mData) ? mData : (mData.markets || []);
          const related = all.filter((m: any) => {
            if (m.slug === market.slug) return false;
            const other = parseCryptoAboveStrike(m.slug);   // SAME coin + strike only
            return other !== null && other.coin === self.coin && other.K === self.K;
          });

          for (const r of related.slice(0, 5)) {
            try {
              const op = typeof r.outcomePrices === "string" ? JSON.parse(r.outcomePrices) : r.outcomePrices;
              const rYes = parseFloat(op?.[0] || 0.5);
              relatedCount++;
              // Monotonicity: P(YES by earlier deadline) ≤ P(YES by later deadline).
              // Each violation contributes a SIGNED nudge toward the correct direction.
              if (r.endDate && market.endDate) {
                const rEnd = new Date(r.endDate).getTime();
                const mEnd = new Date(market.endDate).getTime();
                if (rEnd < mEnd && rYes > market.yesPrice + 0.03) {
                  // Earlier related > our YES → our YES underpriced → +1
                  const violation = rYes - market.yesPrice;
                  monotonSigned += violation;
                  monotonAbsSum += violation;
                } else if (rEnd > mEnd && rYes < market.yesPrice - 0.03) {
                  // Later related < our YES → our YES overpriced → -1
                  const violation = market.yesPrice - rYes;
                  monotonSigned -= violation;
                  monotonAbsSum += violation;
                }
              }
            } catch {}
          }
        }
      } catch {}
    }

    // Net signed signal — direction emerges from the SUM, not from a
    // single component. Magnitude capped at 0.3 (±30% from 0.5).
    const netSigned = complementSigned + monotonSigned;
    const totalMagnitude = Math.abs(netSigned);
    if (totalMagnitude < 0.02) {
      return {
        prob: 0.5,
        detail: {
          complement: complement.toFixed(3), monotonicity: "ok",
          strike: selfK, same_strike_related: relatedCount,
        },
      };
    }

    const shift = Math.sign(netSigned) * Math.min(totalMagnitude, 0.3);
    const prob = Math.max(0.1, Math.min(0.9, 0.5 + shift));
    return {
      prob,
      detail: {
        complement: complement.toFixed(3),
        complement_signed: (complementSigned * 100).toFixed(1) + "¢",
        monoton_signed:    (monotonSigned    * 100).toFixed(1) + "¢",
        monoton_abs_sum:   (monotonAbsSum    * 100).toFixed(1) + "¢",
        net_signed:        (netSigned        * 100).toFixed(1) + "¢",
        strike:            selfK,
        same_strike_related: relatedCount,
      },
    };
  } catch { return { prob: null, detail: null }; }
}

// ─── 5. FUNDING RATE SIGNAL ───────────────────────────────────────────────────
// Cross-venue perp funding for the market's coin (B51: coin-parametrized).
async function getFundingSignal(coin: CoinInfo = BTC_DEFAULT): Promise<{ prob: number | null; detail: any }> {
  let rate: number | null = null;
  let source = "";

  try {
    const res = await fetch(`https://api.bybit.com/v5/market/tickers?category=linear&symbol=${coin.binance}`, { signal: AbortSignal.timeout(5000) });
    if (res.ok) { const d = await res.json() as any; const t = d?.result?.list?.[0]; if (t?.fundingRate) { rate = parseFloat(t.fundingRate); source = "bybit"; } }
  } catch {}

  if (rate === null) {
    try {
      const res = await fetch(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${coin.binance}`, { signal: AbortSignal.timeout(5000) });
      if (res.ok) { const d = await res.json() as any; if (d.lastFundingRate) { rate = parseFloat(d.lastFundingRate); source = "binance"; } }
    } catch {}
  }

  if (rate === null) {
    try {
      const [s, f] = await Promise.all([
        fetch(`https://min-api.cryptocompare.com/data/price?fsym=${coin.fsym}&tsyms=USD`, { signal: AbortSignal.timeout(5000) }),
        fetch(`https://min-api.cryptocompare.com/data/price?fsym=${coin.fsym}&tsyms=USDT`, { signal: AbortSignal.timeout(5000) }),
      ]);
      if (s.ok && f.ok) { const sd = await s.json() as any; const fd = await f.json() as any; if (sd.USD && fd.USDT) { rate = (fd.USDT - sd.USD) / sd.USD; source = "premium_proxy"; } }
    } catch {}
  }

  if (rate === null) return { prob: null, detail: { error: "all sources failed" } };
  const prob = Math.max(0.1, Math.min(0.9, 0.5 + rate * 50));
  return { prob, detail: { coin: coin.base, funding_rate: (rate * 100).toFixed(4) + "%", source } };
}

// ─── OI-Δ × price signal (B49 #5) ─────────────────────────────────────────────
// Open-interest change × price move → leverage-flow quadrant (see @core/oi-delta).
// Default-OFF (anti-overfit: the combiner does not grow live until measured) — the
// signal returns null unless `oiDeltaEnabled=1`, so combine() drops it and the
// existing 8-signal output is bit-identical. Natively multi-coin: the coin is
// parsed from the market so BTC/ETH/SOL/… all get their own OI feed.
async function loadOiDeltaEnabled(): Promise<boolean> {
  try {
    const mod: any = await import("./trader-settings.mts");
    const ov = await mod.loadRuntimeOverrides();
    return ov.oiDeltaEnabled === 1;
  } catch { return false; }
}

function parseCoinSymbol(m: MarketInfo): string | null {
  // B51: delegate to the shared detector (SSOT). Returns null when no coin is
  // named, so oi_delta stays a no-op on ambiguous markets (unchanged contract).
  return coinFromText(`${m.slug ?? ""} ${m.question ?? ""}`)?.binance ?? null;
}

async function getOiDeltaSignal(market: MarketInfo): Promise<{ prob: number | null; detail: any }> {
  if (!(await loadOiDeltaEnabled())) return { prob: null, detail: { disabled: true } };
  const symbol = parseCoinSymbol(market);
  if (!symbol) return { prob: null, detail: { error: "coin not identified" } };
  try {
    const period = "5m", limit = 7;   // ~30-min window
    const [oiRes, klRes] = await Promise.all([
      fetch(`https://fapi.binance.com/futures/data/openInterestHist?symbol=${symbol}&period=${period}&limit=${limit}`, { signal: AbortSignal.timeout(5000) }),
      fetch(`https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=${period}&limit=${limit}`, { signal: AbortSignal.timeout(5000) }),
    ]);
    if (!oiRes.ok || !klRes.ok) return { prob: null, detail: { error: "fetch failed" } };
    const oiArr = await oiRes.json() as any[];
    const klArr = await klRes.json() as any[];
    if (!Array.isArray(oiArr) || oiArr.length < 2 || !Array.isArray(klArr) || klArr.length < 2) {
      return { prob: null, detail: { error: "insufficient data" } };
    }
    const oi0 = parseFloat(oiArr[0].sumOpenInterest);
    const oiN = parseFloat(oiArr[oiArr.length - 1].sumOpenInterest);
    const p0 = parseFloat(klArr[0][4]);                 // close of oldest bar
    const pN = parseFloat(klArr[klArr.length - 1][4]);  // close of latest bar
    if (!(oi0 > 0) || !(p0 > 0) || !Number.isFinite(oiN) || !Number.isFinite(pN)) {
      return { prob: null, detail: { error: "bad data" } };
    }
    const oiChange = (oiN - oi0) / oi0;
    const priceReturn = (pN - p0) / p0;
    const prob = oiDeltaProb(priceReturn, oiChange);
    return {
      prob: Number.isFinite(prob) ? prob : null,
      detail: {
        symbol,
        priceReturnPct: (priceReturn * 100).toFixed(2) + "%",
        oiChangePct: (oiChange * 100).toFixed(2) + "%",
        quadrant: classifyOiQuadrant(priceReturn, oiChange),
      },
    };
  } catch {
    return { prob: null, detail: { error: "exception" } };
  }
}

// ─── 6. MOMENTUM SIGNAL (Kakushadze 3.1: Price Momentum) ──────────────────────
// "future returns are positively correlated with past returns"
// Rcum = (P_now - P_past) / P_past → short-term directional bias
//
// The legacy implementation read `pastPrice` from the same Gamma `?slug=`
// endpoint as the current price → both queries returned the *current*
// midpoint, Rcum was always ~0, and the function silently fell back to a
// "distance from 0.5" proxy which has no momentum signal at all.
//
// v9 fix: keep a per-slug snapshot in Netlify Blobs. Each call:
//   1. Fetch current midpoint.
//   2. Load saved snapshot for this slug (if any).
//   3. If snapshot age ∈ [MIN_AGE, MAX_AGE], compute Rcum vs the saved
//      price — that's a real over-time return.
//   4. Always update the snapshot to the current state.
//
// The combiner is cached for 3 min, so consecutive snapshot updates land
// roughly every 3-15 minutes (between manual scans + cron ticks). That
// gives Rcum a meaningful 3-15 min look-back window for short BTC markets.
const MOMENTUM_MIN_AGE_MS =  60_000;        // < 1 min: too noisy, skip
const MOMENTUM_MAX_AGE_MS =  60 * 60_000;   // > 1 hour: stale, treat as no data

interface MomentumSnapshot { ts: number; yes: number; }

async function loadMomentumSnapshot(slug: string): Promise<MomentumSnapshot | null> {
  try {
    const raw = await getStore("momentum-snapshots").get(`v1:${slug}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw as string);
    if (typeof parsed?.ts !== "number" || typeof parsed?.yes !== "number") return null;
    return parsed;
  } catch { return null; }
}

async function saveMomentumSnapshot(slug: string, snap: MomentumSnapshot): Promise<void> {
  try { await getStore("momentum-snapshots").set(`v1:${slug}`, JSON.stringify(snap)); } catch {}
}

async function getMomentumSignal(market: MarketInfo): Promise<{ prob: number | null; detail: any }> {
  try {
    if (!market.yesTokenId) return { prob: null, detail: null };

    // 1. Current midpoint (CLOB authoritative for short-term ticks).
    let currentMid = market.yesPrice;
    try {
      const midRes = await fetch(`${CLOB}/midpoint?token_id=${market.yesTokenId}`, { signal: AbortSignal.timeout(4000) });
      if (midRes.ok) {
        const d = await midRes.json() as any;
        const m = parseFloat(d.mid);
        if (Number.isFinite(m) && m > 0) currentMid = m;
      }
    } catch {}

    // 2. Past snapshot.
    const snap = await loadMomentumSnapshot(market.slug);
    const ageMs = snap ? Date.now() - snap.ts : null;

    // 4. Always refresh the snapshot before returning, so the next call has
    //    a fresh anchor regardless of whether we emit a signal this time.
    await saveMomentumSnapshot(market.slug, { ts: Date.now(), yes: currentMid });

    // 3. Decide what to return based on snapshot age.
    if (!snap || ageMs === null || ageMs < MOMENTUM_MIN_AGE_MS) {
      // First time we see this slug, or anchor is too fresh — neutral signal.
      return {
        prob: 0.5,
        detail: {
          current: currentMid.toFixed(3),
          source: snap ? "anchor_too_fresh" : "no_anchor",
          ageSec: snap ? Math.round((ageMs ?? 0) / 1000) : null,
        },
      };
    }
    if (ageMs > MOMENTUM_MAX_AGE_MS) {
      // Anchor too stale — treat as no signal but the snapshot has just
      // been refreshed above so the *next* call gets a fresh anchor.
      return {
        prob: 0.5,
        detail: {
          current: currentMid.toFixed(3),
          source: "anchor_stale",
          ageSec: Math.round(ageMs / 1000),
        },
      };
    }

    // Rcum = (P_now - P_past) / P_past — Kakushadze Eq. 3.1
    //
    // Regime-aware interpretation (2026-05-11 audit fix #E): a Polymarket
    // YES midpoint mozgása reflexív — a saját piacunkat mérjük, NEM a BTC
    // árat. Empirikus szabály: kis mozgások (|Rcum| < 5%) trend-folytatást
    // jeleznek (Jegadeesh & Titman), de >5% gyors mozgások a prediction
    // market microstructure-ben tipikusan likviditás-driven és
    // mean-reverting. A momentum-signalt ezért két regime-re osztjuk:
    //
    //   |rcum| < 5%  → momentum mode: prob = 0.5 + rcum × 2.0   (trend follow)
    //   |rcum| ≥ 5%  → contrarian mode: prob = 0.5 − rcum × 1.0 (mean revert)
    //
    // A kisebb multiplier a contrarian ágban azt tükrözi, hogy a regime
    // detection nem tökéletes — ne reagáljunk túl agresszíven egyik
    // irányba sem.
    const rcum = snap.yes > 0.01 ? (currentMid - snap.yes) / snap.yes : 0;
    const REGIME_THRESHOLD = 0.05;
    const isContrarian = Math.abs(rcum) >= REGIME_THRESHOLD;
    const prob = isContrarian
      ? Math.max(0.1, Math.min(0.9, 0.5 - rcum * 1.0))
      : Math.max(0.1, Math.min(0.9, 0.5 + rcum * 2.0));
    return {
      prob,
      detail: {
        current: currentMid.toFixed(3),
        past:    snap.yes.toFixed(3),
        rcum:    (rcum * 100).toFixed(1) + "%",
        regime:  isContrarian ? "contrarian (large move)" : "momentum (small move)",
        ageSec:  Math.round(ageMs / 1000),
        source:  "blobs_anchor",
      },
    };
  } catch { return { prob: null, detail: null }; }
}

// ─── 7. CONTRARIAN SIGNAL (Kakushadze 10.3: Mean-Reversion) ──────────────────
// wi = -α × [Ri - Rm] — buy losers, sell winners relative to market index
async function getContrarianSignal(market: MarketInfo): Promise<{ prob: number | null; detail: any }> {
  try {
    // Fetch top active markets to compute "market index"
    const mRes = await fetch(
      `${GAMMA}/markets?active=true&closed=false&limit=15&order=volume24hr&ascending=false`,
      { signal: AbortSignal.timeout(5000) },
    );
    if (!mRes.ok) return { prob: null, detail: null };
    const mData = await mRes.json() as any;
    const all = Array.isArray(mData) ? mData : [];

    const prices: number[] = [];
    for (const m of all) {
      try {
        const op = typeof m.outcomePrices === "string" ? JSON.parse(m.outcomePrices) : m.outcomePrices;
        if (Array.isArray(op)) prices.push(parseFloat(op[0]));
      } catch {}
    }

    if (prices.length < 3) return { prob: null, detail: null };

    // Rm = market index (mean YES price)  — Kakushadze Eq. 10.7
    const rm = prices.reduce((s, p) => s + p, 0) / prices.length;

    // Deviation from market mean — Kakushadze Eq. 10.8
    const dev = market.yesPrice - rm;

    // Contrarian: if price is above market mean → expect reversion down (NO bias)
    // If below mean → expect reversion up (YES bias)
    if (Math.abs(dev) < 0.05) return { prob: 0.5, detail: { rm: rm.toFixed(3), dev: dev.toFixed(3), note: "within normal range" } };

    const prob = Math.max(0.1, Math.min(0.9, 0.5 - dev * 0.3));
    return {
      prob,
      detail: { rm: rm.toFixed(3), dev: dev.toFixed(3), markets_sampled: prices.length },
    };
  } catch { return { prob: null, detail: null }; }
}

// ─── 8. PAIRS SPREAD SIGNAL (Kakushadze 3.8: Pairs Z-Score) ──────────────────
// If related markets exist (same event, different deadlines), check spread consistency
async function getPairsSpreadSignal(market: MarketInfo): Promise<{ prob: number | null; detail: any }> {
  try {
    // Find related markets by keyword matching (same base event)
    const q = market.question.toLowerCase();
    const keywords = q.split(/\s+/).filter(w => w.length > 3 && !["will","the","by","and","for","from","with","this","that","what"].includes(w)).slice(0, 4);
    if (keywords.length < 2) return { prob: null, detail: { note: "insufficient keywords" } };

    const mRes = await fetch(
      `${GAMMA}/markets?active=true&closed=false&limit=30&order=volume24hr&ascending=false`,
      { signal: AbortSignal.timeout(5000) },
    );
    if (!mRes.ok) return { prob: null, detail: null };
    const mData = await mRes.json() as any;
    const all = Array.isArray(mData) ? mData : [];

    // Find related markets (share 2+ keywords, different slug)
    const related: { slug: string; yesPrice: number; question: string; endDate: string }[] = [];
    for (const m of all) {
      if ((m.slug || "") === market.slug) continue;
      const mq = (m.question || "").toLowerCase();
      const matches = keywords.filter(kw => mq.includes(kw)).length;
      if (matches >= 2) {
        try {
          const op = typeof m.outcomePrices === "string" ? JSON.parse(m.outcomePrices) : m.outcomePrices;
          if (Array.isArray(op)) {
            related.push({
              slug: m.slug, yesPrice: parseFloat(op[0]),
              question: m.question || "", endDate: m.endDate || "",
            });
          }
        } catch {}
      }
    }

    if (related.length === 0) return { prob: 0.5, detail: { note: "no related markets", keywords: keywords.slice(0, 3).join(",") } };

    // Calculate spread vs each related market — Kakushadze Eq. 3.18-3.22
    let totalSpreadDev = 0;
    let pairCount = 0;
    const pairDetails: string[] = [];

    for (const r of related.slice(0, 3)) {
      const spread = market.yesPrice - r.yesPrice;

      // Expected spread based on deadline difference
      let expectedSpread = 0;
      if (market.endDate && r.endDate) {
        const mEnd = new Date(market.endDate).getTime();
        const rEnd = new Date(r.endDate).getTime();
        const daysDiff = (mEnd - rEnd) / 86400000;
        // Later deadline → should have higher or equal price
        expectedSpread = daysDiff > 0 ? -Math.abs(daysDiff) * 0.002 : Math.abs(daysDiff) * 0.002;
      }

      const dev = spread - expectedSpread;
      totalSpreadDev += dev;
      pairCount++;
      pairDetails.push(`${r.slug.slice(0, 20)}:${(dev * 100).toFixed(1)}c`);
    }

    if (pairCount === 0) return { prob: 0.5, detail: { note: "no valid pairs" } };

    const avgDev = totalSpreadDev / pairCount;
    // Positive dev = market overpriced vs pairs → NO bias
    // Negative dev = market underpriced → YES bias
    const prob = Math.max(0.1, Math.min(0.9, 0.5 - avgDev * 2.0));
    return {
      prob,
      detail: { pairs: pairCount, avg_dev: (avgDev * 100).toFixed(1) + "c", pairs_detail: pairDetails },
    };
  } catch { return { prob: null, detail: null }; }
}

// Sprint 42A (2026-05-15): K-blind signal classification for the
// market-aware re-weighting. The 4 signals below provide BTC-wide
// directional sentiment with no per-K dependence (momentum / contrarian
// look at BTC price; funding_rate is a single Bybit funding number;
// pairs_spread compares BTC/ETH-style related markets). On
// `bitcoin-above-Nk-on-...` threshold markets these 4 signals therefore
// mean-revert the combined output toward 0.5 regardless of how far BTC
// is from K. The other 4 signals (vol_divergence, orderflow,
// apex_consensus, cond_prob) ARE per-market / per-K aware.
//
// The `combinerKBlindDownweight` Settings knob (default 1.0 = zero
// behavior change) multiplies the IC of K_BLIND_SIGNALS on threshold
// markets so the combiner output becomes meaningfully K-sensitive. Set
// to 0.5 to halve K-blind contribution, 0 to fully suppress.
const K_BLIND_SIGNALS = new Set([
  "momentum",
  "contrarian",
  "funding_rate",
  "pairs_spread",
  "oi_delta",     // B49 #5: underlying leverage-flow, strike-blind → downweight on threshold markets
]);

type MarketKind = "threshold" | "directional";

// ─── KOMBINÁTOR ───────────────────────────────────────────────────────────────
// `icMap` (optional): per-signal IC override map. When provided, the combiner
// uses these IC values instead of the static SIGNAL_ICS priors. The
// signal-calibration pipeline computes these as Bayes-shrinkage blends of
// realized IC (from closedTrades) and the academic priors. Falling back to
// SIGNAL_ICS when a signal is missing from icMap (or the whole map is
// undefined) means existing callers behave exactly as before.
//
// `marketKind` (optional, default "directional"): when set to "threshold",
// the IC for K_BLIND_SIGNALS is multiplied by `kBlindDownweight` so K-aware
// signals get proportionally more weight in the combined output. Sprint 42A
// (2026-05-15). On "directional" markets (up-or-down, generic) the
// downweight is NEVER applied, regardless of the knob — zero regression
// risk for the existing market types.
//
// `kBlindDownweight` (optional, default 1.0 = no change): the multiplier
// applied to K_BLIND_SIGNALS' IC on threshold markets. Settings-tunable
// via `combinerKBlindDownweight` (range [0, 1]).
// B21 (2026-06-04) log-odds helpers for K-anchored combining.
function clampProb01(p: number): number { return Math.max(1e-4, Math.min(1 - 1e-4, p)); }
function logit(p: number): number { const c = clampProb01(p); return Math.log(c / (1 - c)); }
function sigmoid(x: number): number { return 1 / (1 + Math.exp(-x)); }

function combine(
  signals: Record<string, number | null>,
  icMap?: Record<string, number>,
  marketKind: MarketKind = "directional",
  kBlindDownweight: number = 1.0,
  // B21: on threshold markets, anchor the combined probability to the
  // K-aware vol_divergence signal (log-odds base) and let the other
  // signals only TILT it (bounded). s=1 → fully anchored, s=0 → legacy
  // weighted average. Default 0 keeps existing callers unchanged; the
  // handler loads the Settings knob (default 1.0) and passes it.
  kAnchorStrength: number = 0,
  // #3 (model-discovery): general log-odds pool strength on DIRECTIONAL
  // markets. 0 = pure linear pool (default, zero change). s>0 blends the
  // linear combined with sigmoid(Σ wₖ·logit(pₖ)) — decisive-but-bounded.
  logOddsStrength: number = 0,
  // #8 (model-discovery): disagreement-gated extremizing strength [0,1].
  // 0 = no extremizing (a=1, default). >0 sharpens the pooled log-odds by
  // a = 1 + strength·0.7·disagreement (→ up to 1.7 Neyman when signals
  // disperse; ≈1 when they cluster/agree → no over-extremizing of redundant
  // signals). Applied to the final `combined` on every market kind.
  extremizeStrength: number = 0,
) {
  const valid: Record<string, number> = {};
  for (const [k, v] of Object.entries(signals)) {
    if (v !== null && !isNaN(v)) valid[k] = v;
  }

  const names = Object.keys(valid);
  const n     = names.length;
  if (n === 0) return { combined: 0.5, weights: {}, ir: 0, kelly_q: 0, cv_edge: 1 };

  // Sprint 42A: clamp downweight to [0, 1] defensively. On
  // non-threshold markets the multiplier never applies — we just keep
  // baseIC as the priors define it.
  const effectiveDownweight = marketKind === "threshold"
    ? Math.max(0, Math.min(1, kBlindDownweight))
    : 1.0;
  const icFor = (k: string) => {
    const baseIC = (icMap && Number.isFinite(icMap[k]) ? icMap[k] : SIGNAL_ICS[k]) || 0.05;
    if (effectiveDownweight !== 1.0 && K_BLIND_SIGNALS.has(k)) {
      return baseIC * effectiveDownweight;
    }
    return baseIC;
  };

  const mean = names.reduce((s, k) => s + valid[k], 0) / n;
  const demeaned: Record<string, number> = {};
  for (const k of names) demeaned[k] = valid[k] - mean;

  let totalW = 0;
  const weights: Record<string, number> = {};
  for (const k of names) {
    const ic = icFor(k);
    const w  = ic * (1 + Math.abs(demeaned[k]) * 0.5);
    weights[k] = w;
    totalW += w;
  }
  // Guard against sign-cancellation. Once realized-IC blending is enabled a
  // signal can carry a NEGATIVE effective IC, so the weights become mixed-sign
  // and totalW can collapse toward 0 (or flip negative) — normalizing by a
  // near-zero denominator would blow `combined` far outside [0,1]. Fall back to
  // equal weights when the net weight is degenerate. Strict no-op while every
  // IC is a positive static prior. (Post-2026-07 profitability audit.)
  if (!Number.isFinite(totalW) || Math.abs(totalW) < 1e-9) {
    for (const k of names) weights[k] = parseFloat((1 / n).toFixed(4));
  } else {
    for (const k of names) weights[k] = parseFloat((weights[k] / totalW).toFixed(4));
  }

  let combined = 0;
  for (const k of names) combined += weights[k] * valid[k];

  // #3 (model-discovery, 2026-09-01) — general LOG-ODDS POOL on directional
  // markets. The linear (arithmetic-mean) pool is provably under-confident
  // when signals carry independent information — it regresses toward 0.5.
  // The weighted-mean log-odds pool sigmoid(Σ wₖ·logit(pₖ)) is the log-loss-
  // optimal family and is more decisive, yet BOUNDED (a mean, not a sum, so
  // it does not over-count redundant signals — that would need extremizing,
  // deliberately deferred to #8). Skips threshold markets: the B21 K-anchor
  // already pools in log-odds space there, so applying this too would double-
  // transform. `weights` are already normalized (Σ≈1), so the weighted sum of
  // logits IS the weighted mean. s=0 (default) → exact legacy linear pool.
  if (marketKind !== "threshold" && logOddsStrength > 0) {
    let logitSum = 0, wSum = 0;
    for (const k of names) { logitSum += weights[k] * logit(valid[k]); wSum += weights[k]; }
    const pLogOdds = sigmoid(wSum > 1e-9 ? logitSum / wSum : 0);
    const s = Math.max(0, Math.min(1, logOddsStrength));
    combined = (1 - s) * combined + s * pLogOdds;
  }

  // B21 (2026-06-04) K-anchoring. On threshold (BTC-above-K) markets the
  // ONLY properly K-aware signal is vol_divergence (Black-Scholes digital
  // on the literal strike). A plain IC-weighted average lets the ~7 other
  // signals — which cluster near 0.5 on threshold markets because they
  // carry no strike information — FLOOR the combined toward 0.5 even when
  // vol_div is at 0.001 (diagnosed 2026-06-04: vol_div 0.001 but combined
  // 0.461 on above-70k → catastrophic YES-bias on deep-OTM calls). Anchor
  // in log-odds space: vol_div's log-odds is the base, the other signals
  // add a BOUNDED IC-weighted log-odds tilt, so they ADJUST the anchor but
  // can never drag it back to 0.5. Fires only on threshold markets when
  // vol_div is present — zero effect on directional/up-or-down markets and
  // when vol_div is null (e.g. σ-glitch guard tripped → no anchor → the
  // average stays near 0.5 → confidence gate blocks).
  const anchor = valid["vol_divergence"];
  if (
    marketKind === "threshold" &&
    kAnchorStrength > 0 &&
    typeof anchor === "number" && Number.isFinite(anchor)
  ) {
    let tiltSum = 0, tiltW = 0;
    for (const k of names) {
      if (k === "vol_divergence") continue;
      const ic = icFor(k); // K-blind downweight already folded in
      tiltSum += ic * logit(valid[k]);
      tiltW   += ic;
    }
    const meanTiltLogit = tiltW > 0 ? tiltSum / tiltW : 0;
    const TILT_CAP = 1.5; // ≤ ±1.5 logit: the panel can nudge ~±0.3 prob, not flip the anchor
    const boundedTilt = Math.max(-TILT_CAP, Math.min(TILT_CAP, meanTiltLogit));
    const anchoredProb = sigmoid(logit(anchor) + boundedTilt);
    const s = Math.max(0, Math.min(1, kAnchorStrength));
    combined = (1 - s) * combined + s * anchoredProb;
  }

  // #8 (model-discovery, 2026-09-01) — DISAGREEMENT-GATED EXTREMIZING. Pooling
  // is provably under-confident when combining independent information; the
  // extremizing transform (Satopää/GJP) sharpens it: sigmoid(a·logit(p)), a>1.
  // But a blanket a would OVER-extremize our partly-redundant 8 signals, so we
  // GATE a on the observed cross-signal DISAGREEMENT — the weighted dispersion
  // of the per-signal log-odds. Signals that disperse (diverse information) get
  // a → up to 1.7 (Neyman); signals that cluster/agree get a ≈ 1 (no change).
  // strength=0 (default) → a=1 → exact no-op. Applied to the final `combined`.
  const es = Math.max(0, Math.min(1, extremizeStrength));
  if (es > 0 && n >= 2) {
    let Lbar = 0, wTot = 0;
    for (const k of names) { Lbar += weights[k] * logit(valid[k]); wTot += weights[k]; }
    Lbar /= (wTot || 1);
    let varL = 0;
    for (const k of names) varL += weights[k] * (logit(valid[k]) - Lbar) ** 2;
    varL /= (wTot || 1);
    const stdL = Math.sqrt(Math.max(0, varL));
    const disagreement = Math.min(1, stdL / 1.5);   // ~1.5 logit dispersion ≈ full diversity
    const aMax = 1 + es * 0.7;                        // strength=1 → aMax=1.7 (Neyman)
    const a = 1 + (aMax - 1) * disagreement;
    combined = sigmoid(a * logit(combined));
  }

  // Load-bearing clamp: `combined` is consumed as a probability below — it
  // drives the IR estimate and, critically, Kelly's `b = 1/p − 1`. With any
  // negative effective IC the mixed-sign weighted average (and, in edge cases,
  // the K-anchor blend) can land outside [0,1], which yields a negative Kelly
  // `b` and corrupts edge sizing + direction downstream. Clamping to a strict
  // open interval here is the prerequisite that makes enabling realized-IC
  // safe; it is a no-op while all ICs are the positive static priors.
  // (Post-2026-07 profitability audit.)
  combined = Math.max(1e-4, Math.min(1 - 1e-4, combined));

  const avgIC = names.reduce((s, k) => s + icFor(k), 0) / n;
  const effN  = Math.max(1, n * 0.6);
  const ir    = avgIC * Math.sqrt(effN);

  const p      = combined;
  const b      = Math.abs(p - 0.5) > 0.01 ? (1 / p) - 1 : 1;
  const kelly  = Math.max(0, (p * b - (1 - p)) / b);
  const cvEdge = Math.max(0, 1 - ir * 0.8);
  const kellyQ = kelly * (1 - cvEdge) * 0.25;

  return {
    combined: parseFloat(combined.toFixed(4)),
    weights,
    ir:       parseFloat(ir.toFixed(4)),
    kelly_q:  parseFloat(kellyQ.toFixed(4)),
    cv_edge:  parseFloat(cvEdge.toFixed(3)),
  };
}

function recommend(p: number, ir: number, kellyQ: number) {
  const edge = p - 0.5;
  if (Math.abs(edge) < 0.05 || ir < 0.1) {
    return { action: "WAIT", confidence: "LOW", rationale: "Jelzések nem konvergálnak – nincs szignifikáns edge" };
  }
  if (kellyQ < 0.005) {
    return { action: "WATCH", confidence: "LOW", rationale: "Van edge de a pozíció méret túl kicsi" };
  }
  const side = edge > 0 ? "YES" : "NO";
  const conf = ir > 0.3 ? "HIGH" : ir > 0.2 ? "MEDIUM" : "LOW";
  return {
    action:    `BUY ${side}`,
    confidence: conf,
    rationale: `IR=${ir.toFixed(3)} | p=${(p * 100).toFixed(1)}% | ¼-Kelly=${(kellyQ * 100).toFixed(1)}% bankroll`,
  };
}

// ─── MAIN ─────────────────────────────────────────────────────────────────────
export default async function handler(req: Request, _ctx: Context) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  const url  = new URL(req.url);
  const slug = url.searchParams.get("slug") || "";
  // Optional category param: when provided + `useRealizedIC` is ON in
  // trader-settings, the combiner blends per-category realized IC
  // (computed by auto-trader/shared/signal-calibration.mts from the
  // bot's closedTrades) into the static priors via Bayes-shrinkage.
  // Falling back to static priors when absent keeps the public API stable.
  const categoryParam = url.searchParams.get("category");
  const calibrationCategory =
    categoryParam === "crypto" || categoryParam === "hyperliquid"
      ? categoryParam
      : null;

  // Cache keyed by market + category (different IC blends per-category
  // would otherwise share a single cache entry and bleed across bots).
  const cKey = `combined:${slug || "auto"}:${calibrationCategory ?? "static"}`;
  let store: any = null;
  try {
    store = getStore("signal-combiner-v3");
    const cached = store ? await store.getWithMetadata(cKey) : null;
    if (cached?.metadata && Date.now() - ((cached.metadata as any).ts || 0) < CACHE_TTL) {
      return new Response(cached.data as string, { status: 200, headers: { ...CORS, "X-Cache": "HIT" } });
    }
  } catch {}

  try {
    // 1. Resolve target market
    const market = await resolveMarket(slug || undefined);
    if (!market) {
      return new Response(JSON.stringify({ ok: false, error: "Market not found" }), { status: 404, headers: CORS });
    }

    // 1.5. Load Tier 1 toggles from trader-settings (Blobs overrides).
    // Dynamic import to avoid circular module init; falls back to defaults
    // on any error so the combiner is never broken by a settings outage.
    const volOptions = await loadVolSignalOptions();

    // 1.6. Sprint 42A (2026-05-15): K-blind signal downweight knob +
    // market-kind classification. The combiner applies the downweight only
    // on threshold (BTC-above-K) markets; up-or-down / directional markets
    // are unaffected regardless of the setting.
    const kBlindDownweight = await loadKBlindDownweight();
    const kAnchorStrength  = await loadKAnchorStrength();
    const logOddsStrength  = await loadLogOddsStrength();
    const extremizeStrength = await loadExtremizeStrength();
    const marketKind: MarketKind = parseThresholdK(market.slug) !== null
      ? "threshold"
      : "directional";

    // 2. Parallel signal fetch — 8 signals + resolution-risk
    // Resolution-risk runs in parallel; never blocks the primary signals.
    const skipRisk    = url.searchParams.get("skip_risk") === "1";
    const riskMeta: MarketMeta = {
      question:         market.question,
      slug:             market.slug,
      rules:            market.rules,
      resolutionSource: market.resolutionSource,
      endDate:          market.endDate,
      category:         market.category,
      closed:           market.closed,
    };
    const riskTask: Promise<ResolutionRiskScore | null> = skipRisk
      ? Promise.resolve(null)
      : analyseResolutionRisk(riskMeta).catch(() => null);

    const marketCoin = coinOf(market);   // B51: price the market's own coin
    const [vol, flow, apex, cond, fund, mom, contr, pairs, oiDelta, risk] = await Promise.all([
      getVolSignal(market, volOptions),
      getOrderflowSignal(market),
      getApexSignal(market),
      getCondProbSignal(market),
      getFundingSignal(marketCoin),
      getMomentumSignal(market),
      getContrarianSignal(market),
      getPairsSpreadSignal(market),
      getOiDeltaSignal(market),   // B49 #5 — null unless oiDeltaEnabled=1 → dropped by combine()
      riskTask,
    ]);

    const raw_signals: Record<string, number | null> = {
      vol_divergence: vol.prob,
      orderflow:      flow.prob,
      apex_consensus: apex.prob,
      cond_prob:      cond.prob,
      funding_rate:   fund.prob,
      momentum:       mom.prob,
      contrarian:     contr.prob,
      pairs_spread:   pairs.prob,
      oi_delta:       oiDelta.prob,
    };

    // Optional realized-IC blend. Off by default — operator opts in via
    // Settings → Signal calibration → "Use realized IC (per-bot)". When ON
    // + category is recognised, load the latest calibration record from
    // Blobs (computed on cron tick by signal-calibration.mts) and shrink
    // toward the static priors with constant K (default 30).
    let effectiveICMap: Record<string, number> | undefined;
    let calibrationMeta: any = null;
    if (calibrationCategory) {
      try {
        const settings: any = await import("./trader-settings.mts");
        const ov = await settings.loadRuntimeOverrides();
        // Audit P1-6: `loadRuntimeOverrides` returns the RAW saved map with no
        // defaults merged, so the old `ov.useRealizedIC === 1` was
        // `undefined === 1` whenever the operator had not explicitly saved the
        // knob — which is the live state. A knob whose SCHEMA default is 1 and
        // whose help text has said "ON (default 2026-09-01, B34)" for over a
        // week had therefore never run once.
        const useRealized = settings.effectiveFlag(ov, "useRealizedIC");
        const k = typeof ov.calibrationShrinkageK === "number" ? ov.calibrationShrinkageK : 30;
        if (useRealized) {
          const cal: any = await import("@worker/pillars/shared/signal-calibration.mts");
          const record = await cal.loadCalibration(calibrationCategory);
          if (record) {
            effectiveICMap = cal.effectiveICs(SIGNAL_ICS, record, k);
            calibrationMeta = {
              category:    calibrationCategory,
              computedAt:  record.computedAt,
              sampleSize:  record.sampleSize,
              shrinkageK:  k,
              perSignal:   record.perSignal,
              effective:   effectiveICMap,
            };
          }
        }
      } catch { /* swallow — fall back to static priors */ }
    }

    const combo = combine(raw_signals, effectiveICMap, marketKind, kBlindDownweight, kAnchorStrength, logOddsStrength, extremizeStrength);
    const rec   = recommend(combo.combined, combo.ir, combo.kelly_q);
    const active = Object.values(raw_signals).filter(v => v !== null).length;

    // Resolution-risk adjustment (additive, never breaks legacy output)
    let adjusted: ReturnType<typeof applyResolutionAdjustment> | null = null;
    if (risk) {
      adjusted = applyResolutionAdjustment(combo.combined, market.yesPrice, risk);
      // If risk blocks the trade, downgrade recommendation — leave `rec` intact
      // so legacy consumers still see what the raw signals said.
      if (!adjusted.trade_recommended && rec.action?.startsWith("BUY")) {
        (rec as any).original_action = rec.action;
        rec.action = risk.category === "SKIP" ? "SKIP" : "WATCH";
        rec.rationale = `${adjusted.trade_blocked_reason} | was ${(rec as any).original_action}`;
      }
    }

    const payload = JSON.stringify({
      ok:                   true,
      fetched_at:           new Date().toISOString(),
      market: {
        question:  market.question,
        slug:      market.slug,
        url:       market.url,
        yes_price: market.yesPrice,
        no_price:  market.noPrice,
        volume_24h: market.volume24h,
        end_date:   market.endDate,
      },
      combined_probability: combo.combined,
      edge_pct:             parseFloat(((combo.combined - 0.5) * 100).toFixed(2)),
      signal_weights:       combo.weights,
      raw_signals,
      signal_details: {
        vol_divergence: vol.detail,
        orderflow:      flow.detail,
        apex_consensus: apex.detail,
        cond_prob:      cond.detail,
        funding_rate:   fund.detail,
        momentum:       mom.detail,
        contrarian:     contr.detail,
        pairs_spread:   pairs.detail,
      },
      fundamental_law: {
        avg_ic:      0.07,
        n_signals:   active,
        effective_n: parseFloat((active * 0.6).toFixed(1)),
        ir:          combo.ir,
        formula:     `IR = 0.070 × √${active} = ${combo.ir.toFixed(3)}`,
      },
      // Optional realized-IC calibration metadata (null when off or no record).
      // Lets the UI render "Calibrated vs Prior IC" + which K + sample size.
      calibration: calibrationMeta,
      kelly: {
        full:     parseFloat((combo.kelly_q * 4).toFixed(4)),
        quarter:  combo.kelly_q,
        cv_edge:  combo.cv_edge,
      },
      recommendation: rec,
      active_signals: active,
      // ─── Resolution-risk adjustment (additive) ───────────────────────────
      resolution_risk:      risk || null,
      adjusted_probability: adjusted?.adjusted_probability ?? null,
      adjusted_edge_pct:    adjusted?.adjusted_edge_pct ?? null,
      trade_recommended:    adjusted?.trade_recommended ?? null,
      trade_blocked_reason: adjusted?.trade_blocked_reason || null,
    });

    try { if (store) await store.set(cKey, payload, { metadata: { ts: Date.now() } }); } catch {}

    return new Response(payload, { status: 200, headers: { ...CORS, "X-Cache": "MISS" } });

  } catch (err: any) {
    return new Response(JSON.stringify({ ok: false, error: err.message }), {
      status: 502, headers: CORS,
    });
  }
}
