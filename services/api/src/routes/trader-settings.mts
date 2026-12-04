// netlify/functions/trader-settings.mts
//
// Auth-protected runtime override store for the auto-trader engine.
// GET  → returns the current effective config (env defaults merged with
//        any saved overrides) plus the per-field allowed range.
// POST → validates, clamps, and persists overrides into Netlify Blobs.
//
// Why a runtime store rather than env vars:
//   - Tuning during paper testing without redeploys
//   - One source of truth shared by every cron tick of the trader
// Why auth-protected:
//   - These knobs change real money behaviour. Only the JWT-authed owner
//     can change them. Anonymous reads via GET return *defaults only*
//     (never expose currently-active live overrides without auth).

import type { Context } from "@netlify/functions";
import { getStore } from "@netlify/blobs";
import { checkAuth } from "./_auth-guard.ts";
import { CORS, getTraderConfig, getBtcExitConfig } from "@worker/pillars/shared/config.mts";
import { effectiveTrialCount } from "@core/trial-cluster.mts";
import { configFingerprint } from "@core/config-fingerprint.mts";

const STORE_NAME = "trader-settings";
const KEY = "runtime-overrides-v1";

// ─── Schema: each editable field has a default range and a hard min/max ─

type Category = "crypto" | "weather" | "hyperliquid" | "funding-arb" | "sports" | "common";

interface FieldSpec {
  default: number;
  min: number;
  max: number;
  label: string;
  step: number;
  unit: string;
  category: Category;
  group: string;            // sub-section title inside the per-category page
  help?: string;            // one-sentence explanation rendered as tooltip + inline hint
}

const SCHEMA: Record<string, FieldSpec> = {
  edgeThreshold:        { default: 0.15,    min: 0.02,    max: 0.30,    label: "Edge threshold (net)",       step: 0.005, unit: "frac",  category: "crypto", group: "Risk & sizing", help: "Csak akkor lép be az auto-trader, ha a kombinált predikció és piaci ár közti |edge| (a 3.6% roundtrip fee után) ≥ ez az érték. Magasabb = kevesebb, de jobb minőségű trade." },
  maxKellyFraction:     { default: 0.08,    min: 0.01,    max: 0.25,    label: "Max Kelly fraction",         step: 0.005, unit: "frac",  category: "crypto", group: "Risk & sizing", help: "Egy trade max ekkora bankroll-aránya. A binary piacokon a master-plan 8% hard cap-et javasol; magasabbra állítani csak akkor érdemes ha az IC-d > 0.10." },
  cooldownSeconds:      { default: 300,     min: 30,      max: 3600,    label: "Cooldown per market",        step: 30,    unit: "sec",   category: "crypto", group: "Risk & sizing", help: "Ugyanazon a piacon (slug) hány másodpercet kell várni két entry között. Megakadályozza a re-entry spam-et ha gyors a cron." },
  sessionLossLimit:     { default: 20,      min: 5,       max: 1000,    label: "Session loss limit",         step: 5,     unit: "USD",   category: "crypto", group: "Risk & sizing", help: "Ha a session összesített VESZTESÉG-e (csak a vesztes trade-ek abszolút USD-je) eléri ezt → automatikus stop. Reset-tel indítható újra." },
  btcTpTarget:          { default: 0.75,    min: 0.55,    max: 0.95,    label: "BTC short-market TP",        step: 0.01,  unit: "price", category: "crypto", group: "BTC short-market exit", help: "Take-profit ár: ha a pozíció oldali ár eléri ezt, lezárjuk. 0.75 = 75¢ — a master-plan 5m piacokon átlag $19 helyett $52 veszteséget ment meg." },
  btcSlTarget:          { default: 0.35,    min: 0.05,    max: 0.45,    label: "BTC short-market SL",        step: 0.01,  unit: "price", category: "crypto", group: "BTC short-market exit", help: "Stop-loss ár: ha a pozíció oldali ár ez alá esik, lezárjuk. Élesben szigorúan SL nélkül NE menj — a 5m piacok gyorsan $0-ra eshetnek." },
  btcEntryWindowStartMs:{ default: 60000,   min: 0,       max: 600000,  label: "Entry window start",         step: 5000,  unit: "ms",    category: "crypto", group: "BTC short-market exit", help: "A market megnyitása után mennyi ms-tól léphetünk be. <60s = retail zaj és pánik, ne lépj be." },
  btcEntryWindowEndMs:  { default: 180000,  min: 30000,   max: 900000,  label: "Entry window end",           step: 5000,  unit: "ms",    category: "crypto", group: "BTC short-market exit", help: "Meddig léphetünk be a megnyitás után. >180s a 5m piacon = nem lesz idő exitálni TP/SL hit nélkül." },
  btcHoldToEndCutoffMs: { default: 60000,   min: 10000,   max: 300000,  label: "Hold-to-end cutoff",         step: 5000,  unit: "ms",    category: "crypto", group: "BTC short-market exit", help: "Ha kevesebb mint ennyi ms van resolution-ig, NE zárjuk a pozíciót — hagyjuk lejárni (a Polymarket settles-en pörög le)." },
  obImbalanceUpRatio:   { default: 1.80,    min: 1.10,    max: 5.00,    label: "OB imbalance UP threshold",  step: 0.05,  unit: "ratio", category: "crypto", group: "OB imbalance", help: "Binance top-10 bid/ask depth ratio. Felette → UP irány konfirmált. Magasabb = szigorúbb konvergencia, kevesebb trade." },
  obImbalanceDownRatio: { default: 0.55,    min: 0.20,    max: 0.95,    label: "OB imbalance DOWN threshold",step: 0.05,  unit: "ratio", category: "crypto", group: "OB imbalance", help: "Bid/ask ratio alsó küszöb. Alatta → DOWN irány konfirmált. 0.55 = kb. inverze az UP threshold-nak (1/1.8)." },
  // Paper-resolver knobs (paperFallbackAfterMs, paperBrownianSigma)
  // were retired in simVersion 3 — paper closes only on real Polymarket
  // resolution, no simulator. Old Blobs overrides are silently ignored
  // by `loadRuntimeOverrides()` since the keys are no longer in SCHEMA.
  btcMinPriceBand:      { default: 0.10,    min: 0.02,    max: 0.30,    label: "Min YES price (deep-OTM cut)", step: 0.01, unit: "frac", category: "crypto", group: "Market finder", help: "Az olyan piacokat skippeljük, ahol a YES ár 0.10 alatt vagy 0.90 felett van — ezeken a depth alig 1-2 share, nem realisztikus paper-ben filltetni. A 141 paper trade $0.01 entry probléma fő javítása." },
  cryptoScanWindow:     { default: 5,       min: 1,       max: 12,      label: "Scan window (markets / tick)", step: 1, unit: "count", category: "crypto", group: "Market finder", help: "Hány crypto piacot néz a bot tickenként. A slotok COIN-DIVERZIFIKÁLTAK (B57): a 24h-volumen rangsorol, de minden jelen lévő coin kap egy fenntartott slotot — enélkül a BTC vinné mindet (2026-09-09 mérés: 171 élő piacból a BTC birtokolta a top ötöt, az ETH legjobbja a #6, a SOL a top 12-ben sem volt, így a B51 multi-coin scan 26 óra alatt 1 ethereum és 0 solana sort adott). ⚠ KÖLTSÉG: minden slot egy TELJES signal-combiner futás ~8 külső fetch-csel, tehát ez a bot fő külső-API tárcsája — 3-ról 5-re emelés ~+67% hívás. Csökkentsd, ha rate-limitbe futsz." },
  // ─── Decision-engine gate knobs (2026-05-11 audit fixes) ─────────
  // The legacy $1 minimum position size silently padded sub-Kelly sizes
  // up to $1 — a 13× over-sizing for 0.03% Kelly fractions on a $250
  // paper bankroll. Now an explicit gate. Set this low enough that a
  // legitimate ¼-Kelly entry on the paper bankroll clears it, but high
  // enough to reject combiner-noise-level convictions.
  minPositionSizeUSDC:  { default: 0.50,    min: 0.10,    max: 50,      label: "Min position size",            step: 0.05, unit: "USD",  category: "crypto", group: "Risk & sizing", help: "Minimum abszolút USD méret. Ha a ¼-Kelly × bankroll ez alá esik, a bot SKIP-pel (nem padding-eli fel $1-re). Default $0.50 = 0.2% $250 paper bankrollon — a 8% Kelly cap-en belül." },
  // Combiner convergence threshold. Mirrors the signal-combiner's own
  // recommend() WAIT gate so the engine doesn't trade on noise-level
  // combiner outputs (the 8 raw signals all default to 0.5 when absent;
  // their weighted average converges to 0.5 without real input).
  combinerConfidenceMin:{ default: 0.05,    min: 0.01,    max: 0.20,    label: "Combiner confidence min",      step: 0.005, unit: "frac", category: "crypto", group: "Risk & sizing", help: "Minimum |finalProb − 0.5| amitől a combiner outputot 'signal'-nek és nem zajnak vesszük. Megegyezik a signal-combiner saját recommend() WAIT-küszöbével (5%)." },
  // Sprint 42A (2026-05-15): K-blind signal downweight on threshold (BTC-above-K)
  // markets. 1.0 = no change (default); 0.5 halves momentum/contrarian/funding/pairs
  // IC weight on `bitcoin-above-Nk-on-...` markets so the K-aware signals (vol_div,
  // orderflow, apex, cond_prob) get proportionally more pull. Does NOT affect
  // up-or-down or other directional markets — zero regression risk on existing
  // bot trade types. See `sprints.md` "Hatás-elemzés" for impact math.
  combinerKBlindDownweight:{ default: 1.0,  min: 0,       max: 1,       label: "K-blind signal downweight (threshold markets)", step: 0.05, unit: "frac", category: "crypto", group: "Signal toggles", help: "BTC-above-K threshold piacokon a 4 K-blind signal (momentum, contrarian, funding_rate, pairs_spread) IC-súlya × ez a szorzó. Default 1.0 = nincs változás. 0.5 = felére csökkenti a K-blind hozzájárulást → vol_divergence + per-market jelek dominálnak. Csak threshold piacokon hat, up-or-down + general piacokon nincs változás." },
  // B21 (2026-06-04): K-anchoring threshold (BTC-above-K) piacokon. A 06-04-i
  // diagnózis igazolta, hogy a K-blind downweight önmagában NEM elég — az
  // IC-súlyozott átlag még 0.5-downweight mellett is 0.5 felé floorolja a
  // combinedet (vol_div 0.001 de combined 0.461 above-70k-n). Az anchoring
  // log-odds térben a vol_divergence-t veszi alapnak, a többi 7 jel csak
  // korlátozott (±1.5 logit) tiltet ad → a combined a vol_div-et követi.
  // 1.0 = teljes horgony (default), 0 = legacy átlag. Csak threshold piacon
  // hat + csak ha a vol_div jelen van (σ-glitch guard null-ja kikapcsolja).
  combinerKAnchorStrength:{ default: 1.0,   min: 0,       max: 1,       label: "K-anchor strength (threshold markets)", step: 0.05, unit: "frac", category: "crypto", group: "Signal toggles", help: "BTC-above-K threshold piacokon a combined valószínűséget a K-aware vol_divergence-hez horgonyozza (log-odds alap), a többi 7 jel csak korlátozottan igazít rajta. 1.0 = teljes horgony (a vol_div BS-digital fair-value-ját követi), 0 = régi súlyozott átlag. Megoldja a 'lapos ~0.46 minden strike-ra' bug-ot. Csak threshold piacon hat, up-or-down + general piacokon nincs változás." },
  combinerLogOddsStrength:{ default: 0,     min: 0,       max: 1,       label: "Log-odds pool strength (directional markets)", step: 0.05, unit: "frac", category: "crypto", group: "Signal toggles", help: "Directional (up-or-down / general) piacokon a lineáris (számtani átlag) pool helyett log-odds térben átlagol: sigmoid(Σ wₖ·logit(pₖ)). A lineáris pool bizonyíthatóan alul-magabiztos (a 0.5 felé húz független jeleknél); a log-odds pool decizívebb, de bounded (átlag, nem összeg → nem túl-számolja a redundáns jeleket). 0 = OFF (tiszta lineáris, változatlan). Threshold piacon nincs hatása (ott a K-anchor pool-ol). Csak a #1 proper-scoring harness pozitív gain-je után kapcsold be." },
  combinerExtremizeStrength:{ default: 0,   min: 0,       max: 1,       label: "Extremizing strength (disagreement-gated)", step: 0.05, unit: "frac", category: "crypto", group: "Signal toggles", help: "A poololt valószínűség alul-magabiztos; az extremizing élesíti: sigmoid(a·logit(p)), a>1 (Satopää/GJP, a≈1.7 optimum). DE a vak a túl-extremizálná a részben redundáns 8 jelet → a-t a jel-log-odds SZÓRÁSÁRA (disagreement) skálázzuk: a = 1 + strength·0.7·disagreement. 0 = OFF (a=1, változatlan). 1 = aMax 1.7 teljes szórásnál, ~1 egyetértésnél (nincs túl-extremizálás). A #3 log-odds pool élesítő párja; a végső combined-re minden piac-típuson. Csak a #1 gain után." },
  // ─── Resolution-window cap (B38 #3) ── a beta-cap MELLÉ: az azonos lejárati
  // ablakba eső crypto pozíciók (pl. 3 BTC-strike ugyanarra a napra) egy
  // korrelált fogadás. Default OFF → bit-azonos.
  cryptoWindowCapEnabled: { default: 0,    min: 0,    max: 1,   label: "Resolution-window cap (B38)", step: 1,    unit: "bool", category: "crypto", group: "Risk & sizing", help: "ON: egy új crypto belépőt skippel, ha az új piac lejárata körüli ±ablakban lejáró crypto pozíciók (minden coin, bruttó costBasis) + az új tét túllépné a crypto bankroll `fraction`-jét. Az azonos napra lejáró strike-ok (BTC 80k/82k/84k okt. 21-én) egyetlen korrelált fogadás, amit a crypto+HL beta-cap nem lát. OFF (default): nincs ablak-cap (a beta-cap és a per-trade 8% marad)." },
  cryptoWindowCapFraction:{ default: 0.12, min: 0.02, max: 1.0, label: "Window cap fraction",        step: 0.01, unit: "frac", category: "crypto", group: "Risk & sizing", help: "A crypto bankroll hányada, amennyi egy lejárati ablakban egyszerre lekötve lehet. 0.12 = kb. egy teljes 8%-os tét + egy részleges. Csak akkor hat, ha a cap ON." },
  cryptoWindowCapHours:   { default: 12,   min: 1,    max: 72,  label: "Window half-width (hours)",  step: 1,    unit: "h",    category: "crypto", group: "Risk & sizing", help: "Az új piac endDate-je körüli ±órák: az ebbe eső lejáratú pozíciók számítanak egy ablaknak. 12 = egy napi print. Csak akkor hat, ha a cap ON." },
  cryptoMaxOpenPositions:{ default: 5,     min: 1,       max: 20,      label: "Max open positions",           step: 1,     unit: "n",    category: "crypto", group: "Risk & sizing", help: "Egyszerre max ennyi nyitott crypto paper pozíció. Védi a bankroll-t a túlexpozíciótól ha sok piac van egyszerre nyitva. 5 default = $250 paper-en bőven elég." },
  cryptoMinActiveSignals:{ default: 2,      min: 1,       max: 8,       label: "Min active signals",           step: 1,     unit: "n",    category: "crypto", group: "Signal toggles", help: "Minimum hány signal-nak kell konvergálnia (8-ból). 2 = laza, 4 = óvatos, 6 = csak magas-konfidencia trade-ek." },
  // ─── Crypto sanity gates (2026-05-12 §k) ─────────────────────────
  // Model-error védelem: a kombinátor saját zaja (egy signal source 0.5-re
  // defaultolva) képes 40%+ "edge"-et hallucinálni. Két különálló gate:
  //   1. Hard cap a gross edge-en (bárhol fölötte = vétó)
  //   2. Conditional cap: WATCH-rekommendáció + nagy edge = vétó.
  cryptoMaxEdgeCap:            { default: 0.40, min: 0.10, max: 0.95, label: "Sanity cap (max gross edge)",   step: 0.01,  unit: "frac", category: "crypto", group: "Sanity gates", help: "Ha a gross edge meghaladja ezt, vétó — szinte mindig model-error (signal source default, drift, feed crash). Ugyanaz a logika mint a weather bot 40% cap-jénél." },
  cryptoWatchExtremeEdgeThreshold: { default: 0.20, min: 0.05, max: 0.50, label: "WATCH + extreme edge cap",  step: 0.01,  unit: "frac", category: "crypto", group: "Sanity gates", help: "Ha a combiner WATCH-ot ajánl ÉS a gross edge > ez, vétó. WATCH = low IR (alacsony combiner bizalom); ekkor a nagy edge ~mindig hallucináció. Lazább preset-en növelhető (0.30), Strict-en csökkenthető (0.15)." },
  // ─── Live-readiness gates (apply to every trader) ──────────────
  // The cron loop refuses to honor PAPER_MODE=false until a session has
  // accumulated enough validated paper data. Every trader (crypto,
  // weather, hyperliquid, funding-arb) reads these knobs from the same
  // store, so a single tuning surface drives the live-go decision.
  liveReadyMinTrades:      { default: 30,   min: 10,   max: 300,  label: "Min closed trades",         step: 5,    unit: "n",     category: "common", group: "Live readiness", help: "Minimum lezárt paper trade-ek száma, amik kellenek a live aktiváláshoz. 30 = statisztikailag értelmes, 100+ = magas konfidencia." },
  liveReadyMinWinRate:     { default: 0.50, min: 0.30, max: 0.80, label: "Min win rate",              step: 0.01, unit: "frac",  category: "common", group: "Live readiness", help: "Minimum win-ráta a paper történetben. 0.50 = positive expectancy minimum (a fees miatt valójában >0.52 kell hogy a stratégia valós profitot termeljen)." },
  liveReadyMinIC:          { default: 0.05, min: 0.01, max: 0.30, label: "Min top-signal |IC|",       step: 0.01, unit: "frac",  category: "common", group: "Live readiness", help: "A legmagasabb |IC| signal Pearson-korrelációja a tényleges win/loss kimenetelekkel. 0.05 = értelmes prediktív erő, 0.10+ = erős. Csak crypto + weather-re alkalmazható (funding-arb rate-driven)." },
  liveReadyMaxCalibDev:    { default: 0.07, min: 0.01, max: 0.30, label: "Max calibration deviation", step: 0.01, unit: "frac",  category: "common", group: "Live readiness", help: "A predicted-prob és tényleges-win-rate átlagos eltérése bucket-enként. <0.07 = a model jól kalibrált. Csak crypto + weather-re." },
  liveReadyMinSharpe:      { default: 0.5,  min: 0,    max: 5.0,  label: "Min Sharpe ratio",          step: 0.05, unit: "ratio", category: "common", group: "Live readiness", help: "Per-trade kockázat-igazított hozam minimum. 0.5 = elfogadható, 1.0+ = jó, 2.0+ = kiváló (általában gyanús kis mintán)." },
  liveReadyMaxDrawdownPct: { default: 25,   min: 5,    max: 80,   label: "Max drawdown %",            step: 1,    unit: "pct",   category: "common", group: "Live readiness", help: "Maximum megengedett drawdown a kezdő bankrollhoz képest. >25% = a stratégia túl volatilis a live-hoz, csökkenteni kell a Kelly fraction-t vagy szigorítani a signal filtereket." },
  // Master override: amikor BE van kapcsolva, a 7-gate readiness ellenőrzés
  // mind a 4 bot-on bypass-olva van — ha PAPER_MODE=false, a bot LIVE-ra
  // megy AKKOR IS, ha bukik bármelyik gate. Reverzibilis: kikapcsolva
  // azonnal visszaáll a normál readiness-vezérlés. Session-enként egyszer
  // Telegram alarm fut hogy ne felejtsd kikapcsolva (audit log).
  // ⚠️ Csak akkor használd, ha a paper-validáció kell hogy "elég jó" de
  // a gate túl szigorúan blokkolja, vagy ha tudatosan kockáztatod a
  // live-flippelést egy kis sample-en (pl. új bot bemelegítés).
  liveReadyOverrideEnabled: { default: 0,    min: 0,    max: 1,    label: "Override readiness gate",   step: 1,    unit: "bool",  category: "common", group: "Live readiness", help: "MASTER KAPCSOLÓ: ha ON, a readiness 7-gate-je bypass-olva van, és a PAPER_MODE=false-szel beállított live-állás közvetlenül érvénybe lép. Telegram alarm fut session-enként 1× hogy ne maradjon véletlenül bekapcsolva. Csak tudatos kockázatra használd." },
  // ─── Robust-Sharpe readiness gates (model-discovery-expansion §4.B / B49 #3) ──
  // Alapból inertek (0) → a PSR/MinTRL csak megjelenik (advisory); bekapcsolva
  // elvi paper→live kaput adnak a fix „N trade" helyett. Lásd math/20-robust-sharpe.md.
  liveReadyMinPsr:   { default: 0, min: 0, max: 0.99, label: "Min Probabilistic Sharpe", step: 0.01, unit: "frac", category: "common", group: "Live readiness", help: "PSR-kapu: P(valódi Sharpe felett 0) legalább ennyi legyen a live-hoz. 0 = kikapcsolva (csak advisory megjelenítés). 0.95 = 95%-os konfidencia hogy az edge valós (a fat-tail/kis-minta torzítást korrigálva) — bünteti a kevés fat-win-en ülő Sharpe-ot." },
  liveReadyUseMinTrl:{ default: 0, min: 0, max: 1,    label: "Enforce MinTRL gate",       step: 1,    unit: "bool", category: "common", group: "Live readiness", help: "Ha ON: a live-hoz a lezárt trade-ek száma legalább MinTRL (a Sharpe 95%-os szignifikanciájához szükséges minimális track-record hossz) — az önkényes fix 30-trade helyett elvi küszöb. Fat-tailu longshot-botnal ez tobb szaz trade lehet; tiszta edge-nel kevesebb. OFF = advisory." },
  // ─── Depth-aware fill model (model-discovery-expansion §4.A / B49 #1) ──
  // Measure-first, default OFF: OFF = a legacy `sizeUSDC / price` teljes fill
  // (bit-azonos). ON = a paper-motor lejárja a valós CLOB ask-könyvet és a
  // látható mélység egy hányadára capeli a fillt (part-fill + VWAP entry),
  // kiirtva a vékony/longshot piacok +157%-típusú hamis paper-PnL-jét. Crypto
  // + weather + sports (mind a placeBuyOrder-en át).
  fillModelEnabled:     { default: 0,   min: 0,   max: 1,   label: "Depth-aware fill model",   step: 1,    unit: "bool", category: "common", group: "Execution (paper fill)", help: "ON: a paper belépő a valós CLOB ask-könyvet lépegeti és a látható mélység hányadára capeli a fillt (VWAP entry + részleges fill). OFF (default): a régi teljes-méretű fill a kijelzett áron. Mérés-first: kapcsold ON-ra, hasonlítsd az Edge Tracker proper-score-jait, majd élesítsd." },
  fillParticipationCap: { default: 0.20, min: 0.02, max: 1.0, label: "Fill participation cap",  step: 0.02, unit: "frac", category: "common", group: "Execution (paper fill)", help: "A látható ask-mélység hányada, amit szintenként elvihetünk (vékony-könyv / adverse-selection realizmus). 0.20 = a kijelzett méret 20%-a. Csak akkor hat, ha a fill-modell ON." },
  // ─── Portfolio crypto-beta exposure cap (model-discovery-expansion §4.C / B49 #2) ──
  // A crypto + HL directional bot EGYÜTTES lekötött tőkéjét (crypto costBasis +
  // HL margin) capeli a kombinált bankroll hányadára. F-arb (delta-neutrális) +
  // weather kizárva. Megakadályozza, hogy 6 „független" 8%-os tét egyetlen nagy
  // korrelált BTC-pozícióvá álljon össze (barbell-kockázat). Default OFF.
  betaCapEnabled:  { default: 0,   min: 0,    max: 1,   label: "Crypto-beta exposure cap", step: 1,    unit: "bool", category: "common", group: "Portfolio risk", help: "ON: a crypto + HL directional botok EGYÜTTES lekötött crypto-tőkéje nem lépheti túl a kombinált bankroll `fraction`-jét — a bot skippel egy új belépőt, ami átlépné. Megvédi a portfóliót attól, hogy egy BTC-mozgás egyszerre üsse a crypto longokat ÉS a HL longokat. OFF (default): nincs aggregát cap (a per-bot 8% marad)." },
  betaCapFraction: { default: 0.25, min: 0.05, max: 1.0, label: "Crypto-beta cap fraction (crypto+HL)",  step: 0.01, unit: "frac", category: "common", group: "Portfolio risk", help: "A kombinált (crypto + HL) bankroll hányada, amennyi crypto-directional tőke egyszerre lekötve lehet. 0.25 = 25%. A discovery ~15-20%-ot javasol; 0.25 óvatosan generózus. Csak akkor hat, ha a cap ON." },
  directionalHalt: { default: 0,   min: 0,    max: 1,   label: "Directional halt (measure-only)",  step: 1,    unit: "bool", category: "common", group: "Portfolio risk", help: "ON (B74): a bot NEM nyit új directional pozíciót — se crypto up-or-down, se HL perp —, de a ledgerbe tovább logolja a predikciókat (a mérés folytatódik, torzítatlan). A tiszta ledger 2026-09-14-én ezeket a piac ára ALATT árazta (crypto up-or-down −44% n=72, HL −59% n=31, a CI a 0-t nem tartalmazza). A crypto THRESHOLD (above-K) piacokat NEM érinti — az az egyetlen crypto ág, aminek van támogatása. OFF (default): nincs változás." },
  // ─── Risk overlays (model-discovery-expansion §4.C / B49 #8) ──
  riskVolTargetEnabled: { default: 0,    min: 0,    max: 1,   label: "Vol-target sizing (crypto only)",       step: 1,    unit: "bool", category: "common", group: "Portfolio risk", help: "ON: a ¼-Kelly méretet a (cél-vol / realizált-vol) aránnyal skálázza (clamp) — csökkenti a méretet, ha a bot realizált hozam-volatilitása felpörög, visszaállítja, ha nyugodt. Robusztus tail-kontroll. OFF (default): nincs skálázás." },
  riskVolTarget:        { default: 0.10, min: 0.02, max: 0.5, label: "Target per-trade vol",     step: 0.01, unit: "frac", category: "common", group: "Portfolio risk", help: "A cél per-trade hozam-volatilitás (szórás). A realizált vol az utolsó 30 lezárt trade pnl%-ából. Csak akkor hat, ha a vol-target ON." },
  riskDdKillEnabled:    { default: 0,    min: 0,    max: 1,   label: "Drawdown kill-switch (crypto only)",    step: 1,    unit: "bool", category: "common", group: "Portfolio risk", help: "ON: leállítja az ÚJ belépőket, amint a peak-to-current equity drawdown eléri a limitet (a nyitott pozíciókat nem érinti). Elvi peak-equity stop a bruttó-veszteség odométer helyett (vö. B33). OFF (default): nincs DD-stop (a meglévő sessionLossLimit marad). ⚠ **HATÓKÖR (audit P2-11): csak a CRYPTO runnerbe van bekötve**, a `common` kategória ellenére — a weather (élőben −31,9% drawdown mellett is kereskedik), a HL, az F-Arb és a sports NEM védett. ⚠ **Paper módban `paperNeverStop`=1 mellett csak NAPLÓZ, nem blokkol**: a `peak` monoton a bankrollStart-tól, tehát a limit átlépése után csak nyerő trade vinné vissza alá — amit maga a kapu tilt. Egyirányú ajtó, permanens leállás. LIVE-ban változatlanul kemény stop." },
  riskMaxDdFraction:    { default: 0.25, min: 0.05, max: 0.8, label: "Max drawdown fraction",    step: 0.01, unit: "frac", category: "common", group: "Portfolio risk", help: "A megengedett maximális peak-to-current drawdown (a csúcs-equity hányada). 0.25 = 25%. Felette a kill-switch (ha ON) blokkolja az új belépőket." },
  // ─── OI-Δ × price signal (model-discovery-expansion §4.D / B49 #5) ──
  // Új, korrelálatlan signal: a nyílt kamat (open interest) változása × az ármozgás
  // (leverage-flow kvadráns). Default OFF (anti-overfit: a combiner nem nő live-ban
  // mérés előtt) → a signal null-t ad, a combiner elejti, a 8-signal output bit-azonos.
  oiDeltaEnabled: { default: 0, min: 0, max: 1, label: "OI-Δ signal (open interest × price)", step: 1, unit: "bool", category: "common", group: "Signal toggles", help: "ON: a combiner 9. signalként beveszi az OI-Δ × ár leverage-flow kvadránst (ár↑+OI↑=friss longok/trend, ár↑+OI↓=short-cover/gyenge, stb.). Korrelálatlan az orderflow-val (pozíció-életciklus vs passzív könyv), natívan multi-coin (BTC/ETH/SOL…). Binance OI+kline feed. OFF (default): a régi 8-signal output változatlan. Mérés-first: kapcsold ON, hasonlítsd az Edge Tracker realized-IC-jét, majd döntsd el." },
  // ─── Paper "never stop" safety valve (2026-09-01) ───────────────
  // PAPER módban felülírja az AUTOMATIKUS loss-alapú leállásokat (session
  // loss limit, HL consecutive-loss pause, calibration noise), és minden
  // cron-tick elején self-healeli az így leállt sessiont — a paper bot
  // reset/resume nélkül tovább gyűjt adatot. A MANUÁLIS ("Manual stop")
  // leállítást SOHA nem törli — kézzel bármelyik botot le tudod állítani.
  // ⚠️ Csak paper módban hat: LIVE-ban teljesen figyelmen kívül marad, a
  // valós-pénzes stopok mindig tüzelnek. Hatás: crypto + HL + sports (ezek
  // állnak le automatikusan); weather + F-Arb amúgy sem áll le auto-módon.
  paperNeverStop:           { default: 1,    min: 0,    max: 1,    label: "Never auto-stop (paper mode)", step: 1,  unit: "bool",  category: "common", group: "Safety valve (paper)", help: "ON (default): paper módban a botok SOHA nem állnak le automatikusan (session loss limit / consecutive-loss pause / calibration noise), és egy már auto-leállt session a következő cron-tick-en magától újraindul (a gross-loss odométer nullázódik, a history megmarad). A MANUÁLIS stop érvényben marad. LIVE módban a kapcsoló hatástalan — a valós stopok mindig tüzelnek. OFF = a normál auto-stop viselkedés (loss-limitnél leáll)." },
  // ─── Weather trader knobs ──────────────────────────────────────
  weatherEdgeThreshold:   { default: 0.12, min: 0.02, max: 0.40, label: "Edge threshold (net)",          step: 0.005, unit: "frac", category: "weather", group: "Risk & sizing", help: "A weather predikció és a Polymarket-ár közti |edge| minimum, amitől entry-zünk. Alacsonyabb mint a crypto-é mert a hőmérséklet predikció pontosabb." },
  weatherConfidenceMin:   { default: 0.65, min: 0.30, max: 0.95, label: "Min model confidence",          step: 0.01,  unit: "frac", category: "weather", group: "Risk & sizing", help: "A 31-tagú GFS ensemble vagy a single-run forecast confidence-e (mennyire egységes a tagok jóslata). Alatta skippeljük a piacot." },
  weatherExitBeforeMin:   { default: 45,   min: 10,   max: 240,  label: "Exit-before window",            step: 5,     unit: "min",  category: "weather", group: "Risk & sizing", help: "Hány perccel a market lezárása előtt nem indítunk új pozíciót (slippage és exit nehezedik a végén)." },
  weatherMaxPositionUSD:  { default: 25,   min: 5,    max: 500,  label: "Max position size",             step: 5,     unit: "USD",  category: "weather", group: "Risk & sizing", help: "Egy weather trade max USD értéke. Konzervatív ($25 default) mert a weather edge sokszor nagyobb mint a binary 8% Kelly cap engedne." },
  weatherMaxEdgeCap:      { default: 0.40, min: 0.10, max: 0.95, label: "Max-edge sanity cap",           step: 0.01,  unit: "frac", category: "weather", group: "Risk & sizing", help: "Ha az edge számítás >40%-ot ad, akkor valószínűleg számolási hiba (pl. rossz station temp). Cap-elem hogy ne tegyünk irreális pozíciót." },
  weatherForecastDays:    { default: 0,    min: 0,    max: 7,    label: "forecast_days (0 = auto)",      step: 1,     unit: "days", category: "weather", group: "Forecast pipeline", help: "Mennyi napra előre kérjük le a forecast-ot. 0 = auto (a piac endDate alapján számolva). Manual override csak teszteléshez." },
  weatherApplyCityOffset: { default: 0,    min: 0,    max: 1,    label: "Apply city_offset to forecast", step: 1,     unit: "bool", category: "weather", group: "Forecast pipeline", help: "Bekapcsolva: a tényleges station vs. lakossági centroid közti hőmérséklet-eltolás (pl. KLGA → NYC) alkalmazza. Nemzetközi piacokon is fontos." },
  weatherUseEnsemble:     { default: 1,    min: 0,    max: 1,    label: "Use 31-member GFS ensemble",    step: 1,     unit: "bool", category: "weather", group: "Forecast pipeline", help: "Default ON (2026-05-11): 31 GFS ensemble tag → P(YES) = (hány tag jósol >= threshold) / 31, empirikus σ. Kikapcsolva csak a control run + hardcoded σ=1.0/1.5. Az ensemble adatok elérhetők az Open-Meteo ensemble API-n." },
  weatherCronEnabled:     { default: 1,    min: 0,    max: 1,    label: "Enable scheduled cron runs",    step: 1,     unit: "bool", category: "weather", group: "Scheduling", help: "A weather trader a auto-trader-multi-cron fan-out-ban 3 percenként fut és nyithat új paper pozíciókat. Default ON (2026-05-14 óta) — paper mode-ban biztonságos, math validálva a session 35 audit-on. Csak akkor kapcsold OFF-ba ha tudatosan szüneteltetni akarod a botot (a többi 3 bot mind ALWAYS ON, ez a kapcsoló az egyetlen kategorizált pause-mechanizmus weather-en). Megj. (2026-05-29): a régi különálló */5 weather-cron a legacy schedule() wrapper miatt sosem regisztrálódott — most a */3 multi-cron hajtja." },
  weatherMarketDisagreeMaxC: { default: 2.0, min: 0.5, max: 5.0, label: "Max market disagreement",       step: 0.1,   unit: "°C",   category: "weather", group: "Risk & sizing", help: "Skip a trade-et ha a bot predikciója >ennyi °C-kal eltér a piac modális (legmagasabban árazott) bucketjétől. Lényeg: a >2°C disagreement gyakran model hiba (rossz station, stale forecast), nem alfa. 2.0 = ~3.6°F = általában 1-2 bucket spread." },
  weatherMaxOpenPositions:   { default: 5,    min: 1,   max: 20,  label: "Max open positions",            step: 1,     unit: "n",    category: "weather", group: "Risk & sizing", help: "Egyszerre max ennyi nyitott weather pozíció. 5 default = a 8-10 város × 5-7 nap × 8 bucket-ből bőven elég jó konvergens fogadásra." },
  // ─── Weather adverse-selection fix (B22/B23, 2026-06-06) ───────────────
  // A 2026-06-04 (n=25) + 2026-06-06 (n=11) flip-auditok kimutatták: a
  // bucket-matcher a max-|edge| (= max market-disagreement) bucketet választja,
  // de a next-day temp piac jól kalibrált → a max-eltérés tipikusan modell-hiba,
  // nem alfa. Két lever: B22 (vak flip, kísérleti) + B23 (szelekciós-torzítás
  // shrink, a gyökérok-fix). A doc szerint B23 a preferált; B22 csak gyors hedge.
  weatherSelectionShrink:    { default: 0.5,  min: 0,   max: 2.0, label: "Selection-bias shrink (B23)",   step: 0.1,   unit: "ratio", category: "weather", group: "Risk & sizing", help: "GYÖKÉROK-FIX (B23): a matchBucket a legnagyobb |edge|-ű bucketet választja N közül → optimizer's curse (a kiválasztott edge felfelé torzít). Ez a knob a √(2·ln N)·σ_edge szelekciós-zaj-becslést vonja le a gross edge-ből (×ez a szorzó), mielőtt a net-edge gate dönt. 0 = OFF (régi viselkedés). 1.0 = teljes egy-szigmás szelekciós korrekció (a Bonferroni-idioma weather-megfelelője). 0.5 = félerős (AKTÍV default 2026-06-07 óta). Hatás: a vak max-disagreement contrarian trade-ek kiesnek, a valódi nagy-edge-ek maradnak." },
  weatherInvertDirection:    { default: 0,    min: 0,   max: 1,   label: "⚠️ EXPERIMENTAL: invert (fade)", step: 1,     unit: "bool", category: "weather", group: "Risk & sizing", help: "KÍSÉRLETI (B22): ha ON, a bot MINDIG a modell ellenkező oldalára fogad (YES↔NO flip). A 2026-06-04 (+$87/25tr) + 2026-06-06 (+$32/11tr) flip-auditok alapján a weather-modell in-sample anti-edge volt (a bucket-matcher adverse selection-je miatt). Band-aid: ha a B23 shrink jól sikerül, EZT kapcsold KI (különben a jó tippeket fade-elné). Ne futtasd élesen B23-mal egyszerre validáció nélkül. Default OFF." },
  weatherMinPrice:           { default: 0.05, min: 0,   max: 0.5, label: "Min bet-side price (longshot floor)", step: 0.005, unit: "frac", category: "weather", group: "Risk & sizing", help: "LONGSHOT FLOOR (B28): a megfogadott oldal (YES vagy NO) Polymarket-árának minimuma. 0 = OFF (régi viselkedés). 0.05 = sub-5¢ mély-OTM tail-bucketek kihagyása. A 2026-06-15 audit kimutatta, hogy a +$392 paper-profit ~98%-át két 4.6¢-os Hong Kong tail-bucket (29°C) hajtotta — ezek paper-ben tökéletesen töltődnek, de élesben a vékony order book miatt nem fillelhetők méretben → a paper PnL felfelé torzul. Szimmetrikus: a longshot-YES-t és az upset-NO-t is kapja. A sports `sportsMinPrice` floor (B24) weather-megfelelője." },
  // Weather Kelly de-risk multiplier (B35, 2026-09-01). A weather bot iránya
  // JÓ (forecast_edge realized IC +0.317, n=59), de a payoffRatio 0.44 (kis
  // nyerő, nagy vesztő) → a méretezés a baj: a ¼-Kelly × confidence a
  // legmagabiztosabb (és rosszul kalibrált) tétre rakja a legtöbbet. Ez a
  // szorzó UNIFORMAN skálázza a végső Kelly-frakciót → csökkenti a lefelé
  // kockázatot (a vérzést), amíg az edge több trade-en validálódik. NEM
  // állítja a payoff-arányt — kockázat-csökkentő, nem alfa-fix. 1.0 = régi
  // viselkedés; 0.5 = fele méret (AKTÍV default 2026-09-01). Párosítsd az
  // alacsony maxPositionUSD-vel a downside cappeléséhez.
  weatherKellyScale:         { default: 0.5,  min: 0.1, max: 1.0, label: "Kelly de-risk scale (B35)", step: 0.05, unit: "ratio", category: "weather", group: "Risk & sizing", help: "A weather végső ¼-Kelly frakcióját szorzó de-risk faktor. A weather irány jó (forecast_edge IC +0.317), de a payoff 0.44 (kis nyerő / nagy vesztő) miatt a méretezés vérzik. 1.0 = régi méret; 0.5 = fele méret (default) → korlátozza a downside-t amíg az edge több trade-en validálódik. Kockázat-csökkentő, nem alfa-fix." },
  weatherSigmaInflation:     { default: 1.0,  min: 1.0, max: 4.0, label: "Forecast σ inflation (P0-1)", step: 0.25, unit: "×",     category: "weather", group: "Risk & sizing", help: "A bucket-matcher-nek átadott előrejelzési σ szorzója. A GEFS ensemble szórása csak a SAJÁT perturbációit méri, a strukturális modellhibát nem látja: az EMOS-store FORWARD felén (élő METAR obs vs. a ténylegesen használt GEFS-átlag, n=35) mean(err²/σ²) = 10.04, ahol az 1.0 lenne a kalibrált — vagyis a σ ~1.8× (medián, outlier-robusztus) … ~3.2× (átlag) túl kicsi. Következmény nem rossz IRÁNY, hanem téves MAGABIZTOSSÁG: σ=0.5 mellett egy μ-től 1.55 °C-ra lévő bucket ~1.6%-ot kap, és a bot erre a kvázi-bizonyosságra méretez ¼-Kelly-t. A mért plató **2.25** az ÉLŐ úton (ahol `weatherUseEmos=1`; nyers ensemble-on 2.0–2.5) — `selectPlateau`-val választva, nem csúcs-illesztéssel. Az EMOS a var-ratio-t 10.04 → 5.96-ra viszi, a maradék ~6× túl-magabiztosságot ez a szorzó tünteti el (λ=2.25 → var-ratio 1.18). ⚠ KÁR-CSÖKKENTÉS, NEM EDGE: monoton transzformáció, tehát a corr(predikció, kimenet) = −0.316 (n=28) előjelét NEM javítja — csak abbahagyatja a botal, hogy erre fogadjon. A 28 valós belépőn szimulálva: Brier 0.3513 → 0.2969, realizált PnL −$11.82 → −$2.96 (de a Brier így is 0.25 FÖLÖTT marad, tehát nyereségessé nem teszi). 1.0 = KI (bit-azonos, default)." },
  weatherHalt:               { default: 0,    min: 0,   max: 1,   label: "Weather halt (measure-only, B79)", step: 1, unit: "bool", category: "weather", group: "Forecast pipeline", help: "ON (B79): a weather bot NEM nyit új pozíciót, de minden tickben előrejelez, a ledgerbe logol és a multi-model felvétel is fut (a mérés torzítatlanul folytatódik); a nyitott pozíciók elszámolása változatlan. Indok (B76, 2026-09-28): a teljes bucket-eloszlás a piaci ár ellen, 200 mintán — Brier-skill T+1 −28%, T+0 reggel −33%, T+0 délután −300%, és a ½ modell + ½ piac keverék is rosszabb a piacnál: a modell nem ad információt az árhoz. OFF (default): nincs változás." },
  makerShadowRecord:         { default: 1,    min: 0,   max: 1,   label: "Maker shadow recorder (B77)", step: 1, unit: "bool", category: "common", group: "Measurement", help: "ON (default, B77): minden crypto döntésnél, ami CSAK az áron bukik (Net edge / Kelly-minimum), a bot feljegyez egy létrát (5/10/15% célzott edge) HIPOTETIKUS álló limit-megbízásból, minden ticken megnézi a könyvet (kitöltés = a legjobb ask ≤ a limit; a kitöltés ára a LIMIT, sosem a jobb ask), és a piac feloldásakor Gamma-eredménnyel elszámolja — a ki nem töltöttekét is (az adverse selection összevetéséhez). **Nulla trading-hatás**: nem nyit pozíciót, nem változtat döntést. Azért default-ON, mert nem visszatölthető: hogy egy álló megbízás kitöltődött volna-e, a következő percek könyvétől függ. Olvasó: `scripts/eval-maker-shadow.ts`. A tényleges maker-végrehajtás (B77b) csak pozitív bizonyíték után jön." },
  weatherMultiSigmaInflation: { default: 1.0, min: 1.0, max: 4.0, label: "Multi-model σ inflation (B69)", step: 0.25, unit: "×",     category: "weather", group: "Risk & sizing", help: "Ugyanaz a σ-szorzó, mint a `weatherSigmaInflation`, de CSAK akkor hat, amikor a multi-model keverék hajtja a μ/σ-t (`weatherUseMultiModel`=1 ÉS a keverék-lekérés sikerült). A két forrás külön kalibrált, ezért külön szorzó kell: a forward logon (224 állomás-nap, 2026-09-28) a GEFS + állomás-EMOS 1,2–1,4-nél, a keverék + saját EMOS 1,0-nál a legjobb (gördülő out-of-sample: +8,1% CRPS a GEFS-út ellen). Ha a keverék-lekérés elbukik, a bot a GEFS-útra esik vissza, és ott a `weatherSigmaInflation` hat." },
  weatherEmosSeedWeight:     { default: 1.0,  min: 0.01, max: 1.0, label: "EMOS seed residual weight (P0-2)", step: 0.01, unit: "w", category: "weather", group: "Risk & sizing", help: "A SEEDELT (historikus backfill) EMOS-residualok súlya az illesztésben. 1.0 = KI (bit-azonos a mai fittel). Indok: minden élő állomás ~181 seedelt (ERA5 obs + inter-modell szórás) és 0-5 forward (METAR obs + GEFS σ) residualon illeszkedik — KÉT KÜLÖNBÖZŐ ELOSZLÁS: a seed bias −0,03 °C, a forwardé +0,50 °C. A seedelt átlag-korrekció ezért NEM transzferál, viszont ~40:1 arányban leszavazza az élő adatot. Leave-one-out mérve a 35 forward residualon (a kihagyott pontot az illesztés NEM látja): súly 1.0 → CRPS 1,0767 · log-score 3,5778; súly 0.1 → 0,9681 · 3,1933; súly 0.03 → 0,8623 · 2,9527. ⚠ PÁRBAN ÁLL a `weatherSigmaInflation`-nel: a jobban illesztett EMOS KEVESEBB utólagos σ-tágítást kíván (seed 1.0 → λ 2,25–2,5; seed 0.1 → λ 1,75–2,25; seed 0.03 → λ 1,5–2,0). Ne hangold az egyiket a másik újramérése nélkül. **Ajánlott pár: seed 0.1 + λ 2.0.** ⚠ 0.03-nál az effektív mintaméret ~10-re esik állomásonként — a mért nyereség valós, de nagy szórású; a 0.1 a konzervatív beállítás." },
  weatherShrinkSizing:       { default: 0,    min: 0,   max: 1,   label: "Apply selection shrink to sizing (P2-12)", step: 0.25, unit: "frac", category: "weather", group: "Risk & sizing", help: "0 = KI (default, bit-azonos). A `weatherSelectionShrink` optimizer-curse büntetése ma CSAK a trade/nem-trade kaput mozgatja — a Kelly utána a NYERS valószínűségre méretez. Ez belsőleg inkonzisztens: ha elhisszük, hogy a nyertes bucket edge-e felfelé torzított (mert N közül a maximumként választottuk), akkor nem szabad a teljes torzított konvikciót megtenni rá. Egy épp hogy átcsúszó trade ma teljes mérettel megy. 1 = a teljes büntetést levonjuk a fogadott oldal valószínűségéből is. ⚠ Ne keverd: az operátor gyakran a `weatherSelectionShrink`-től várja a méret-csökkentést — az viszont csak a GYAKORISÁGOT állítja; a méret-knob a `weatherKellyScale`." },
  // B49 #6: EMOS/NGR per-station kalibráció. A residual-log MINDIG fut (adatgyűjtés);
  // ez a knob csak azt kapcsolja, hogy a fittelt (μ,σ) alkalmazódik-e a bucket-matcher előtt.
  weatherUseEmos:            { default: 0,    min: 0,   max: 1,   label: "EMOS calibration (B49 #6)", step: 1, unit: "bool", category: "weather", group: "Risk & sizing", help: "ON: a fittelt per-állomás EMOS/NGR kalibráció (μ=a+b·ensMean, σ²=c+d·ensVar) alkalmazódik a bucket-matcher előtt — a σ-infláció javítja a dokumentált ensemble-underdispersion-t (jó irány, rossz sizing). Csak akkor hat, ha az állomásnak van ≥20 feloldott residualja. OFF (default): a nyers ensemble (μ,σ) megy tovább, de a residual-log fut a kalibrációhoz. Mérés-first: a CRPS-javulást az állomás-fit rawCrps→calibratedCrps mutatja." },
  weatherMultiModelRecord:   { default: 1,    min: 0,   max: 1,   label: "Multi-model log-forward (B52 #1)", step: 1, unit: "bool", category: "weather", group: "Forecast pipeline", help: "ON (default): minden ~3 órában állomás+dátumonként lekéri a 4 független ensemble-rendszert (NCEP GEFS 31 + ECMWF IFS-ENS 51 + ECMWF AIFS-ENS 51 + Google WeatherNext 2 64 = 197 tag, EGYETLEN kérésben, kulcs nélkül) és eltárolja, mit mondott mindegyik — a bot által ténylegesen használt GEFS-only μ/σ mellé. Az obs a METAR-ból jön (az EMOS-reconcile már lekérte, nincs extra hívás). **Nulla trading-hatás** — semmi nem olvassa vissza a trade-útra. Azért default-ON, mert a összehasonlítás NEM visszatölthető: az Open-Meteo historical API a WeatherNext 2-t csak ~2026-09-04-től adja, az AIFS-ENS-nek nincs archívuma. OFF: nem gyűlik adat, a flip-döntés (weatherUseMultiModel) bizonyíték nélkül marad." },
  weatherUseMultiModel:      { default: 0,    min: 0,   max: 1,   label: "Multi-model ensemble (μ,σ) — B52", step: 1, unit: "bool", category: "weather", group: "Forecast pipeline", help: "OFF (default): a bucket-matcher μ/σ-ja a mai 31-tagú GEFS-ből jön — bit-azonos a korábbi viselkedéssel. ON: a 4-rendszeres, MODELLENKÉNT egyenlő súlyú keverék hajtja a μ-t és a σ-t (σ² = modellen belüli variancia átlaga + a modell-átlagok varianciája). Mért indok (2026-09-08, a bot állomásain, T+0/T+1): a GEFS-only σ 2-3×-osan alulbecsli a bizonytalanságot Ázsiában/USA-ban (Tokyo T+0: σ 0.49 → 1.58, μ 32.3 → 29.3), Európában viszont szűkebb — nem tágítás, hanem helyesebb σ. **Várható mellékhatás:** a nagyobb σ lejjebb viszi a confidence-t (1 − σ/4), így a weatherConfidenceMin kapu több piacot blokkol — ez szándékos. CSAK a weatherMultiModelRecord által gyűjtött head-to-head pozitív eredménye után kapcsold be." },
  // ─── Tier 1 (32. session) belső konstansok expose-olva ──────────────
  // A Black-Scholes vol_divergence + collinearity matrix + Bonferroni IC
  // threshold számára. Default = a Tier 1 hardcoded értékei, vagyis a
  // beállítások felülírása nélkül a viselkedés változatlan.
  bonferroniAlpha:           { default: 0.05, min: 0.01, max: 0.20, label: "Bonferroni familywise α",       step: 0.005, unit: "frac", category: "common", group: "IC threshold (Bonferroni)", help: "A Calibration Health küszöbök familywise hibarátája. Per-signal α = familywise / signal_count. Magasabb = enyhébb live-readiness gate (több livr-szignál átmegy)." },
  bonferroniGoodMultiplier:  { default: 2.0,  min: 1.0,  max: 4.0,  label: "Bonferroni 'good' multiplier",  step: 0.1,   unit: "ratio", category: "common", group: "IC threshold (Bonferroni)", help: "A 'good' küszöb = z × SE × multiplier. Default 2.0 = két SE. Magasabb = szigorúbb 'good' status. A 'weak' küszöb mindig 1×, a 'noise' < 1×." },
  collinearityHighThreshold: { default: 0.7,  min: 0.5,  max: 0.95, label: "Collinearity high-pair |ρ|",    step: 0.05,  unit: "ratio", category: "common", group: "Signal collinearity", help: "Az Edge Tracker collinearity-mátrix highPairs listájába azok a párok kerülnek, ahol |ρ| > ez. Csak observability, NEM gate. Magasabb = csak az extrém kollineáris párok kerülnek figyelmeztetésbe." },
  // ─── Signal IC calibration (Fázis 2) ───────────────────────────
  // A signal-combiner statikus SIGNAL_ICS priorokkal indul (orderflow 0.09,
  // vol_div 0.06, ...). Ezek tapasztalati prior-ok akadémiai irodalomból,
  // NEM mért értékek a botra. A realized-IC feedback bekapcsolva: minden
  // cron-tick záráskor a closedTrades-ből újraszámoljuk a per-signal IC-t,
  // és Bayes-shrinkage-zel keverjük be a prior-okat:
  //   effective_ic[s] = n_s/(n_s+k) × realized + k/(n_s+k) × prior
  // Magas k = lassan reagál a realized adatokra (konzervatív), alacsony k =
  // gyorsan a realized-re ugrik (kis sample-en zaj-szenzitív).
  useRealizedIC:             { default: 1,    min: 0,    max: 1,    label: "Use realized IC (per-bot)",     step: 1,     unit: "bool", category: "common", group: "Signal calibration", help: "ON (default 2026-09-01, B34): a closedTrades-ből számolt realized IC keveredik be Bayes-shrinkage-zel — a bot a saját track-record-jához kalibrálja a jelek súlyát (a tartósan rossz jelek, pl. crypto `orderflow` −0.11 vagy HL `vol_divergence` −0.32, automatikusan negatív súlyt kapnak → a hozzájárulásuk invertálódik). A B30 combiner-clamp teszi ezt biztonságossá (a vegyes-előjelű súly [0,1]-ben marad). OFF = statikus akadémiai priorok (orderflow 0.09, vol_div 0.06, stb.). ⚠️ Csak a crypto és HL botra van hatása; a többinél a kapcsoló látszik de nem aktív. A hatás fokozatos: n/(n+K) súllyal olvad a realizált a priorba (lásd Shrinkage K). Ha korábban explicit 0-ra állítottad az override-ot, a Settings-ben kell 1-re váltani (a default-változás nem írja felül a mentett override-ot)." },
  calibrationShrinkageK:     { default: 30,   min: 5,    max: 100,  label: "Shrinkage K (prior weight)",    step: 5,     unit: "n",    category: "common", group: "Signal calibration", help: "Bayes-shrinkage konstans. Magasabb K = a prior lassabban olvad fel (n=30 trade-nél 50/50, n=200-nál ~87/13 a realized javára). Alacsonyabb K = gyorsabb realized-átállás, de zaj-szenzitív. 30 az 50-trade küszöbnél értelmes kezdő (50/50-nél nagyjából egyensúlyi)." },
  // Time-decay half-life for realized IC computation. 0 = uniform weighting
  // (uses ALL trades equally — current pre-2026-05-14 behavior). >0 enables
  // exponential decay where weight halves every N trades, so recent trades
  // count more. Protects against regime-shift drift (e.g. a strategy that
  // was alpha in low-vol becomes noise in high-vol; uniform IC would lag).
  icHalfLifeTrades:          { default: 0,    min: 0,    max: 500,  label: "IC half-life (recency decay)", step: 5,     unit: "n",    category: "common", group: "Signal calibration", help: "Hány trade alatt csökken a régi trade-ek súlya felére az IC-számításnál. 0 = uniform (minden trade egyformán számít). 50 = recent half-life ~ 50 trade (~3-7 nap a jelenlegi tempónál). 200 = lassú decay. Kevesebb mint 20 = túl agresszív, IC zaj-szenzitív lesz." },
  volSignalEnabled:          { default: 1,    min: 0,    max: 1,    label: "Black-Scholes vol_divergence ON", step: 1,   unit: "bool", category: "crypto", group: "Signal toggles", help: "Default ON (Tier 1 redesign): N(d₂) digital pricing aktív 5m/15m BTC piacokon. Kikapcsolva → getVolSignal mindig null-t ad, a 8-jelzéses combiner 7 jelre megy. Csak akkor kapcsold ki, ha a paper-validáció után az IC noise marad." },
  volStrikeFetchEnabled:     { default: 1,    min: 0,    max: 1,    label: "Strike-price fetch (Binance kline)", step: 1, unit: "bool", category: "crypto", group: "Signal toggles", help: "Default ON: a piac openedAt-jére fetcheli a BTC árat (Binance 1m kline) hogy K = S₀. Kikapcsolva → K = S fallback (ATM), fairYes ≈ 0.5 minden piacon → semleges signal. Latency-trade-off: 1 extra Binance call signal-onként." },
  useHarRv:                  { default: 0,    min: 0,    max: 1,    label: "HAR-RV vol engine (σ forrás)", step: 1, unit: "bool", category: "crypto", group: "Signal toggles", help: "Default OFF (#5). A vol_divergence σ-ja: OFF = 20-perces minutely realized-vol (zajos, jelenlegi); ON = HAR-RV napi Rogers–Satchell realized-variance blend (nap/hét/hónap átlag, perzisztencia-tudatos, sokkal stabilabb) → jobb BS-digital horgony a threshold piacokra. Fetch-hiba esetén automatikusan visszaesik a legacy σ-ra (zéró regresszió). Csak a #1 proper-scoring harness threshold-Brier javulása után kapcsold be." },
  useFirstPassage:           { default: 0,    min: 0,    max: 1,    label: "First-passage (touch) árazás", step: 1, unit: "bool", category: "crypto", group: "Signal toggles", help: "Default OFF (#6). A „reach/hit K by date\" (touch) piacok annak valószínűségét árazzák, hogy az ár VALAHA eléri K-t T előtt — ez szigorúan magasabb, mint a terminal N(d₂) (a reflexiós elv szerint ~2×). ON = ilyen piacokon one-touch first-passage formula a N(d₂) helyett. Csak valódi strike-nál (slug-threshold/fetched) + touch-ige (hit/reach/touch/ever) esetén tüzel → a jelenlegi up-or-down / above-on (terminal) piac-mixre nincs hatása. Zéró regresszió OFF-nál." },
  useDeribitIV:              { default: 0,    min: 0,    max: 1,    label: "Deribit piac-implikált árazás (BL)", step: 1, unit: "bool", category: "crypto", group: "Signal toggles", help: "Default OFF (#7). Terminal threshold piacon (valódi strike) a saját N(d₂) helyett a Deribit BTC opciós lánc mosolyából (~85% BTC-opció OI) olvasott Breeden–Litzenberger piac-implikált P(S_T>K)-t használja — forward-looking, a valódi IV-szintet + skew-t tükrözi (jobb risk-neutral becslés, mint a realized-vol σ). A risk-neutral→fizikai gap-et a #2 kalibráció korrigálja. Deribit fetch-hiba esetén automatikus fallback a modell σ-ra (zéró regresszió). 5-perces cache. Csak a #1 harness gain után." },
  // ─── Hyperliquid Perp knobs ─────────────────────────────────────
  hlEdgeThresholdPaper:      { default: 0.12, min: 0.02,  max: 0.40,     label: "Edge threshold (paper)",       step: 0.005, unit: "frac",  category: "hyperliquid", group: "Risk & sizing", help: "Minimum |signal.edge| amitől paper módban entry-zünk HL perp-be. A live küszöb külön állítható; alacsonyabb paper = több paper trade IC-validáláshoz." },
  hlEdgeThresholdLive:       { default: 0.18, min: 0.05,  max: 0.50,     label: "Edge threshold (live)",        step: 0.005, unit: "frac",  category: "hyperliquid", group: "Risk & sizing", help: "Live módban szigorúbb küszöb (default 18%) — csak akkor lépünk be valós tőkével ha a signal egyértelmű." },
  hlMaxLeverage:             { default: 3,    min: 1,     max: 10,       label: "Max leverage",                 step: 0.5,   unit: "ratio", category: "hyperliquid", group: "Risk & sizing", help: "Maximum tőkeáttétel. Default 3× a konzervatív perp standard; >5× csak akkor ha az IC-d kimutathatóan >0.10 + a session Sharpe >1.0." },
  hlVolGateRvPct:            { default: 120,  min: 50,    max: 300,      label: "Volatility gate (RV %)",       step: 5,     unit: "pct",   category: "hyperliquid", group: "Risk & sizing", help: "Skip a trade-et ha a realized volatility (annualized) ennél magasabb. Védi a botot a flash-crash + funding-spike eseményektől." },
  hlConsecutiveLossLimit:    { default: 3,    min: 1,     max: 10,       label: "Consecutive loss limit",       step: 1,     unit: "n",     category: "hyperliquid", group: "Risk & sizing", help: "Ennyi egymás utáni loss után a session a `Consecutive loss pause`-ben megadott időre szünetel. Anti-revenge guard." },
  hlConsecutiveLossPauseHours: { default: 1, min: 0.0833, max: 24,      label: "Consecutive loss pause",       step: 0.25,  unit: "h",     category: "hyperliquid", group: "Risk & sizing", help: "Hány órára szünetel a session miután a `Consecutive loss limit` triggerelt. Default 1h; 0.0833h ≈ 5 perc (csak kontrollált tesztre); 24h = teljes nap pause. A pop-up alertből inline `Cancel pause` gomb is törölheti." },
  hlSessionLossLimit:        { default: 50,   min: 10,    max: 500,      label: "Session loss limit",           step: 5,     unit: "USD",   category: "hyperliquid", group: "Risk & sizing", help: "A session összesített vesztesége nem érheti el ezt — auto-stop. Reset-tel indítható újra." },
  hlCooldownSeconds:         { default: 300,  min: 60,    max: 3600,     label: "Per-coin cooldown",            step: 30,    unit: "sec",   category: "hyperliquid", group: "Risk & sizing", help: "Ugyanazon a coin-on (BTC/ETH/SOL) mennyi mp kell két entry között." },
  hlMaxOpenPositions:        { default: 3,    min: 1,     max: 10,       label: "Max open positions",           step: 1,     unit: "n",     category: "hyperliquid", group: "Risk & sizing", help: "Egyszerre max ennyi nyitott HL perp. >3 = nehéz kézzel monitorolni." },
  hlMinActiveSignals:        { default: 3,    min: 1,     max: 8,        label: "Min active signals",           step: 1,     unit: "n",     category: "hyperliquid", group: "Risk & sizing", help: "Minimum hány signal-nak kell konvergálnia (8-ból). HL drágább mint Polymarket → szigorúbb default (3) mint a crypto bot (2)." },
  // HL Perp sanity gates — ugyanaz a logika mint a crypto bot-nál. HL
  // signal.edge = |finalProb − 0.5| × 2 (directional conviction).
  hlMaxEdgeCap:                { default: 0.40, min: 0.10, max: 0.95, label: "Sanity cap (max gross edge)",   step: 0.01,  unit: "frac", category: "hyperliquid", group: "Sanity gates", help: "HL signal.edge plafonja. Edge 0.40 = a combiner 70% biztos a directional view-ban. Felette ~mindig model-error." },
  hlWatchExtremeEdgeThreshold: { default: 0.20, min: 0.05, max: 0.50, label: "WATCH + extreme edge cap",      step: 0.01,  unit: "frac", category: "hyperliquid", group: "Sanity gates", help: "Ha a combiner WATCH-ot ajánl + edge > ez, vétó. Azonos logika a crypto bot-éval." },
  // ─── Funding Arb knobs ──────────────────────────────────────────
  frMinSpreadHourly:         { default: 0.00002, min: 0.00001, max: 0.005, label: "Min spread (hourly)",        step: 0.00001, unit: "frac", category: "funding-arb", group: "Risk & sizing", help: "Minimum HL/Binance funding rate különbség óránként amitől entry-zünk. 0.00002 = 0.002%/h ≈ 17.5%/yr. A 0.29% roundtrip fee + 14d hold valódi break-even ~7.5%/yr; a reális cross-venue spread 3.6–31%/yr. (A régi 0.0001 = ~88%/yr soha nem teljesült → 0 trade.)" },
  frMinOpenInterestUSD:      { default: 5000000, min: 1000000, max: 100000000, label: "Min open interest",       step: 500000,  unit: "USD",  category: "funding-arb", group: "Risk & sizing", help: "Minimum HL OI a coin-on ($M-ban). Védi a botot a vékony piacoktól ahol a slippage felemészti a spread-et." },
  frMaxHoldDays:             { default: 14,   min: 1,     max: 60,       label: "Max hold (days)",              step: 1,     unit: "days",  category: "funding-arb", group: "Risk & sizing", help: "Ennyi nap után zárjuk a pozíciót függetlenül a spread-től. Védi a botot a stale-positionoktól (pl. funding regime váltás után)." },
  frMaxCapitalPct:           { default: 0.40, min: 0.05,  max: 0.80,     label: "Max capital allocated",        step: 0.05,  unit: "frac",  category: "funding-arb", group: "Risk & sizing", help: "A bankroll maximum hány %-a lehet egyszerre arb pozíciókban. 40% default = még marad room a HL perp + crypto bot számára." },
  frMaxOpenPositions:        { default: 3,    min: 1,     max: 10,       label: "Max open positions",           step: 1,     unit: "n",     category: "funding-arb", group: "Risk & sizing", help: "Egyszerre max ennyi nyitott arb pozíció. >3 = kézzel nehéz monitorolni, és a kapcsolt HL bankroll túl gyorsan felemésztődik." },
  // F-Arb sanity gate — feed-glitch detector. A funding rate-ek a valóságban
  // max ~0.1%/h-ra mennek fel; 0.5%/h fölött ~mindig NaN / stale cache /
  // decimal-place error a feed-en.
  frMaxSpreadHourly:         { default: 0.0005, min: 0.0002, max: 0.05,  label: "Spread sanity cap (max h)",    step: 0.0001, unit: "frac", category: "funding-arb", group: "Sanity gates", help: "Funding spread hard plafonja. 0.0005 = 0.05%/h ≈ 438%/yr — ~14× a legszélesebb reális spread (SOL ~31%/yr) felett, de elkapja a feed-glitch osztályt (pl. 2026-06-04: BTC 0.337%/h = 2952%/yr glitch). A régi 0.5%/h túl laza volt, átengedte." },
  frPaperSlippage:           { default: 0.004,  min: 0,      max: 0.02,  label: "Paper slippage (roundtrip)",   step: 0.0005, unit: "frac", category: "funding-arb", group: "Risk & sizing", help: "B26 (2026-06-07): a paper-mode ár-leg slippage (roundtrip, a notional %-a), amit a close leszámol — ÉS amit a break-even gate is használ (a kettő mindig egyezik, különben a bot olyan trade-et nyit, amit nem tud profitábilisan zárni → ez volt a 06-06 fee-negatív bug). Default 0.004 = 0.4% (reális IOC-fill liquid BTC/ETH/SOL-on). A régi 0.016 = 1.6% az IOC limit-band worst-case volt (minden order a legrosszabb marry-áron) → strukturálisan veszteséges. Live módban 0 (a fills-be már be van árazva). Emeld, ha pesszimistább slippage-et akarsz; csökkentsd, ha a piacod likvidebb." },
  // B85b: a historikus backtest (math/42) PROMISING szabálya a paper F-Arb-ban.
  frSlowCarry:               { default: 0,    min: 0,     max: 1,        label: "Lassú carry (B85b)",           step: 1,     unit: "bool",  category: "funding-arb", group: "Risk & sizing", help: "ON (B85b): az ÚJ F-Arb pozíciók a B85 backtest szabályával nyílnak — csak BTC/ETH, csak forward (HL-short + Binance-spot-long), belépés ha a 7 napos HL funding × 2 ≥ 2 × 0,40% kör (~21%/év), legalább 14 nap tartás, utána zárás csak negatív 3 napos összegnél (nincs időkorlát). A lassú pozíciók a kapcsoló későbbi állásától függetlenül a lassú szabállyal zárnak. OFF (default): a régi spread-szabály." },
  // ─── Sports knobs ───────────────────────────────────────────────
  sportsEdgeThreshold:       { default: 0.10, min: 0.02,  max: 0.40,     label: "Edge threshold (net)",         step: 0.005, unit: "frac",  category: "sports", group: "Risk & sizing", help: "Pinnacle-derived true probability és Polymarket-ár közti minimum edge fee után." },
  sportsMaxPositionUSD:      { default: 20,   min: 2,     max: 200,      label: "Max position size",            step: 1,     unit: "USD",   category: "sports", group: "Risk & sizing", help: "Egy sports trade max USD értéke." },
  sportsMaxOpenPositions:    { default: 3,    min: 1,     max: 15,       label: "Max open positions",           step: 1,     unit: "n",     category: "sports", group: "Risk & sizing", help: "Egyszerre max ennyi nyitott sports pozíció. Default 3 — a hosszú-lejáratú piacok különben hetekig blokkolják a slot-okat." },
  sportsSessionLossLimit:    { default: 30,   min: 5,     max: 500,      label: "Session loss limit",           step: 5,     unit: "USD",   category: "sports", group: "Risk & sizing", help: "Ha a session összesített VESZTESÉG-e (csak a vesztes trade-ek abszolút USD-je) eléri ezt → automatikus stop. Reset-tel indítható újra. A 'Session loss limit hit' alert ezt a küszöböt érte el. CSAK akkor hat, ha a 'Session loss limit ENABLED' be van kapcsolva." },
  sportsSessionLossLimitEnabled: { default: 0, min: 0,    max: 1,        label: "Session loss limit enabled",   step: 1,     unit: "bool",  category: "sports", group: "Risk & sizing", help: "0 = a session loss limit KI van kapcsolva (paper default — korlátlan kísérletezés), 1 = bekapcsolva (a fenti USD-küszöbnél auto-stop). Paper módban alapból 0; live-ban a bot env-defaultja bekapcsolja. A botot a limit kikapcsolása automatikusan újraindítja, ha korábban a limit állította le." },
  sportsCronEnabled:         { default: 1,    min: 0,   max: 1,   label: "Sports cron enabled", step: 1, unit: "bool", category: "sports", group: "Risk & sizing", help: "1 = a sports bot fut a 3 perces worker-tickben (mai viselkedés). 0 = a cron-tick kihagyja; a manuális Scan és a többi action változatlanul működik. **Miért kell (audit P2-9):** eddig a bot leállításának EGYETLEN módja a `session.stopped` flag volt — azt viszont a reset, a simVersion-bump és egy átmeneti olvasási hiba is eltörli. Pontosan ez történt: a 2026-07-23-i operátor-döntés (a sports maradjon leállítva, amíg nincs Pinnacle odds-feed — B37) a Phase-4 tiszta indulással **csendben elveszett**, és a bot 2026-09-09 06:01-kor újra pozíciókat nyitott. A cron-knob **tartós** operátor-szándék: reset és séma-bump nem törli. ⚠ Emlékeztető: a sports fair-value-ja bizonyítottan (n=161, 0 eltérés) `0.5 + 0.55·(ár − 0.5)`, azaz annak az árnak determinisztikus transzformációja, ami ellen fogad → nulla forecasting-információ, amíg a B37 odds-feed nincs bekötve." },
  sportsMinHoursToEnd:       { default: 2,    min: 0,     max: 72,       label: "Min hours to end-date",        step: 1,     unit: "h",     category: "sports", group: "Market filter", help: "Csak olyan piacokat fogad el, ahol legalább ennyi óra van a settlement-ig. Védi a botot az utolsó-pillanat liquidity-drop-tól." },
  sportsMaxHoursToEnd:       { default: 72,   min: 6,     max: 8760,     label: "Max hours to end-date",        step: 6,     unit: "h",     category: "sports", group: "Market filter", help: "Csak olyan piacokat fogad el, ahol nem több mint ennyi óra van a settlement-ig. Default 72h (3 nap) = a 3 open slot 3 napon belül felszabadul. Növeld ha hosszabb-lejáratú edge-eket akarsz (pl. season-long futures), csökkentsd ha csak match-day moneyline kell." },
  // Longshot floor (2026-06-06): a 2026-06-06 sports-audit (n=15, 7% WR,
  // −$32.29) kimutatta, hogy a bot extrém longshotokra fogad (bet-side ár
  // 0.016–0.135), ahol a modell 25%-ot jósol de a realizált ~7% (≈ piaci ár).
  // A flip sem segít (−$9.55), mert a 3.6-4% roundtrip fee a tiny-payoff
  // oldalon felemészti a nyereséget. A floor a sub-küszöb lottószelvényeket
  // szűri (mindkét oldal: longshot-YES ÉS upset-NO).
  sportsMinPrice:            { default: 0.05, min: 0,     max: 0.5,      label: "Min bet-side price (longshot floor)", step: 0.005, unit: "frac", category: "sports", group: "Risk & sizing", help: "A megfogadott oldal (YES vagy NO) Polymarket-árának minimuma. 0 = OFF (régi viselkedés). 0.05 = sub-5¢ longshotok kihagyása (AKTÍV default 2026-06-07 óta; a 2026-06-06 audit 15 trade-jéből 10-et szűrt volna). 0.10 = csak ≥10¢-os oldal. A piaci ár ≈ a piac-implied valószínűség a megfogadott oldalra; alacsony ár = lottószelvény, ahol a fee dominál és a variancia magas. Szimmetrikus: a longshot-YES-t és az upset-NO-t is kapja." },
  sportsUsePinnacle:         { default: 0,    min: 0,     max: 1,        label: "Pinnacle de-vig fair-value (B37)", step: 1, unit: "bool", category: "sports", group: "Signal toggles", help: "Default OFF (#9). A jelenlegi „fair value\" FABRIKÁLT (a Polymarket-árat 0.5 felé húzza → körkörös, nincs edge-forrás → ~10% WR). ON = a de-viggelt Pinnacle sharp closing odds a fair value (a legélesebb könyv = a de-facto piaci igazság; a vig eltávolítva multiplicative/power módszerrel). Csak azon a piacon hat, ahol az odds-feed feltöltötte a `pinnacleFairYes`-t → odds-feed nélkül nincs hatás (shrink-fallback, zéró regresszió). Az odds-feed (ODDS_API_KEY + event-matching) külön data-task → sprints.md B41." },
};

// ─── Preset definitions ───────────────────────────────────────────────
//
// Per-bot preset bundles. Each preset is a partial map of field → value,
// applied via POST in the same body shape as a manual save. The Loose
// preset is meant for the early calibration phase where the operator
// wants more paper trades to land in the IC sample; Strict is for the
// post-live-go state where we only trade convergent signals.
//
// Descriptions are surfaced verbatim on the UI button tooltips so the
// operator can decide without leaving the page.

export interface PresetDefinition {
  label: string;          // short button label (e.g. "Lazább")
  description: string;    // tooltip / under-button hint
  values: Record<string, number>;
}

export interface CategoryPresets {
  loose:  PresetDefinition;
  normal: PresetDefinition;
  strict: PresetDefinition;
}

export const PRESETS: Record<string, CategoryPresets> = {
  crypto: {
    loose: {
      label: "Lazább",
      description: "Több paper trade az IC kalibrációhoz. A 2026-05-12 stagnáció oka: combiner confidence gate (5%) blokkolt mindent — itt 2%-ra lazítunk. Kisebb edge-küszöb + alacsonyabb min position size + alacsonyabb min OI. Sanity cap-ek enyhébbek (50% / 30%). Csak paper módra ajánlott.",
      values: {
        edgeThreshold:         0.08,
        combinerConfidenceMin: 0.02,
        combinerKAnchorStrength: 1.0,
        minPositionSizeUSDC:   0.20,
        maxKellyFraction:      0.05,
        sessionLossLimit:      30,
        cooldownSeconds:       180,
        cryptoMaxOpenPositions: 8,
        cryptoMinActiveSignals: 2,
        cryptoMaxEdgeCap:               0.50,
        cryptoWatchExtremeEdgeThreshold: 0.30,
        bonferroniAlpha:       0.10,  // enyhébb live-gate
      },
    },
    normal: {
      label: "Normál",
      description: "Az audit-validált default értékek (2026-05-11 12-gates → 2026-05-12 14-gates rendszer). Combiner confidence 5%, edge 15%, ¼-Kelly + 8% cap. Sanity cap 40%, WATCH+20%. Ezzel mentünk a friss simV3 paper validációba.",
      values: {
        edgeThreshold:         0.15,
        combinerConfidenceMin: 0.05,
        combinerKAnchorStrength: 1.0,
        minPositionSizeUSDC:   0.50,
        maxKellyFraction:      0.08,
        sessionLossLimit:      20,
        cooldownSeconds:       300,
        cryptoMaxOpenPositions: 5,
        cryptoMinActiveSignals: 3,
        cryptoMaxEdgeCap:               0.40,
        cryptoWatchExtremeEdgeThreshold: 0.20,
        bonferroniAlpha:       0.05,
      },
    },
    strict: {
      label: "Szigorú",
      description: "Csak a magas-konvergencia trade-ek. Edge ≥25%, combiner confidence ≥10%, min pozíció $2, Kelly cap 5%, sanity cap 30%, WATCH+15% — kemény filter. Live-readiness elérése után ajánlott.",
      values: {
        edgeThreshold:         0.25,
        combinerConfidenceMin: 0.10,
        combinerKAnchorStrength: 1.0,
        minPositionSizeUSDC:   2.00,
        maxKellyFraction:      0.05,
        sessionLossLimit:      15,
        cooldownSeconds:       600,
        cryptoMaxOpenPositions: 3,
        cryptoMinActiveSignals: 5,
        cryptoMaxEdgeCap:               0.30,
        cryptoWatchExtremeEdgeThreshold: 0.15,
        bonferroniAlpha:       0.02,  // szigorúbb live-gate
      },
    },
  },
  weather: {
    loose: {
      label: "Lazább",
      description: "Több paper trade: edge 6%, confidence 50%, market-disagreement 3°C tolerancia. Sanity cap 60%. Új city-k indításához vagy a calibrációs sample bővítéséhez ajánlott.",
      values: {
        weatherEdgeThreshold:    0.06,
        weatherConfidenceMin:    0.50,
        weatherMarketDisagreeMaxC: 3.0,
        weatherMaxEdgeCap:       0.60,
        weatherExitBeforeMin:    30,
        weatherMaxPositionUSD:   15,
        weatherMaxOpenPositions: 8,
        weatherSelectionShrink:  0,     // OFF — több paper trade a kalibrációhoz
        weatherMinPrice:         0.03,  // csak a sub-3¢ extrém tail-bucketeket szűri (B28)
      },
    },
    normal: {
      label: "Normál",
      description: "Edge 12%, confidence 65%, disagreement 2°C, sanity cap 40%. A 2026-05-11 audit-validált default — ezzel mentünk élesbe a 31-tagú GFS ensemble-lel.",
      values: {
        weatherEdgeThreshold:    0.12,
        weatherConfidenceMin:    0.65,
        weatherMarketDisagreeMaxC: 2.0,
        weatherMaxEdgeCap:       0.40,
        weatherExitBeforeMin:    45,
        weatherMaxPositionUSD:   25,
        weatherMaxOpenPositions: 5,
        weatherSelectionShrink:  0.5,   // félerős szelekciós-torzítás korrekció (B23)
        weatherMinPrice:         0.05,  // sub-5¢ mély-OTM tail-bucket floor (B28)
      },
    },
    strict: {
      label: "Szigorú",
      description: "Edge ≥20%, confidence ≥80%, disagreement ≤1.5°C, sanity cap 30%. Csak a magas-konvergencia trade-ek (extrém hideg/meleg piacok ahol az ensemble σ < 1°C).",
      values: {
        weatherEdgeThreshold:    0.20,
        weatherConfidenceMin:    0.80,
        weatherMarketDisagreeMaxC: 1.5,
        weatherMaxEdgeCap:       0.30,
        weatherExitBeforeMin:    60,
        weatherMaxPositionUSD:   40,
        weatherMaxOpenPositions: 3,
        weatherSelectionShrink:  1.0,   // teljes egy-szigmás szelekciós korrekció (B23)
        weatherMinPrice:         0.08,  // szigorúbb tail-floor — csak ≥8¢ bucketek (B28)
      },
    },
  },
  hyperliquid: {
    loose: {
      label: "Lazább",
      description: "Paper edge 8%, max leverage 5×, vol gate 150% — több paper sample az IC-méréshez. Sanity cap 50%, WATCH+30%. Csak paper módra; a live edge továbbra is 12%-on marad.",
      values: {
        hlEdgeThresholdPaper:   0.08,
        hlEdgeThresholdLive:    0.12,
        hlMaxLeverage:          5,
        hlVolGateRvPct:         150,
        hlConsecutiveLossLimit: 5,
        hlConsecutiveLossPauseHours: 0.5,
        hlSessionLossLimit:     75,
        hlCooldownSeconds:      180,
        hlMinActiveSignals:     2,
        hlMaxEdgeCap:               0.50,
        hlWatchExtremeEdgeThreshold: 0.30,
      },
    },
    normal: {
      label: "Normál",
      description: "Paper 12%, live 18%, leverage 3×, vol gate 120%. Sanity cap 40%, WATCH+20% (2026-05-12). A 2026-05-10 audit default — TP/SL clamp + paper-vol gate parity.",
      values: {
        hlEdgeThresholdPaper:   0.12,
        hlEdgeThresholdLive:    0.18,
        hlMaxLeverage:          3,
        hlVolGateRvPct:         120,
        hlConsecutiveLossLimit: 3,
        hlConsecutiveLossPauseHours: 1,
        hlSessionLossLimit:     50,
        hlCooldownSeconds:      300,
        hlMinActiveSignals:     3,
        hlMaxEdgeCap:               0.40,
        hlWatchExtremeEdgeThreshold: 0.20,
      },
    },
    strict: {
      label: "Szigorú",
      description: "Paper 18%, live 25%, leverage 2×, vol gate 90%. Sanity cap 30%, WATCH+15%. Csak a magas-konvergencia perp trade-ek — live-readiness elérése után ajánlott.",
      values: {
        hlEdgeThresholdPaper:   0.18,
        hlEdgeThresholdLive:    0.25,
        hlMaxLeverage:          2,
        hlVolGateRvPct:         90,
        hlConsecutiveLossLimit: 2,
        hlConsecutiveLossPauseHours: 2,
        hlSessionLossLimit:     30,
        hlCooldownSeconds:      600,
        hlMinActiveSignals:     5,
        hlMaxEdgeCap:               0.30,
        hlWatchExtremeEdgeThreshold: 0.15,
      },
    },
  },
  "funding-arb": {
    loose: {
      label: "Lazább",
      description: "Spread ≥0.001%/h (~8.8%/yr), OI floor $2M, max 60 nap hold. Sanity cap 0.1%/h. Több arb sample a paper IC-hez. Vékonyabb piacokon is enged. (2026-06-04 recalibrálva a reális 3.6–31%/yr spreadekhez.)",
      values: {
        frMinSpreadHourly:     0.00001,  // 0.001%/h ≈ 8.8%/yr (schema min)
        frMinOpenInterestUSD:  2000000,
        frMaxHoldDays:         60,
        frMaxCapitalPct:       0.50,
        frMaxOpenPositions:    5,
        frMaxSpreadHourly:     0.001,    // 0.1%/h sanity (loose)
      },
    },
    normal: {
      label: "Normál",
      description: "Spread ≥0.002%/h (~17.5%/yr), OI floor $5M, 14 nap hold. Sanity cap 0.05%/h feed-glitch védelem. (2026-06-04 recalibrálva: a régi ~88%/yr küszöb strukturálisan 0 trade-et adott.)",
      values: {
        frMinSpreadHourly:     0.00002,  // 0.002%/h ≈ 17.5%/yr
        frMinOpenInterestUSD:  5000000,
        frMaxHoldDays:         14,
        frMaxCapitalPct:       0.40,
        frMaxOpenPositions:    3,
        frMaxSpreadHourly:     0.0005,   // 0.05%/h ≈ 438%/yr
      },
    },
    strict: {
      label: "Szigorú",
      description: "Spread ≥0.005%/h (~44%/yr), OI floor $20M, 7 nap hold. Sanity cap 0.03%/h (szigorúbb glitch detector). Csak az erős-spread eseményeket fogjuk (post-listing pump, leveraged-token squeeze).",
      values: {
        frMinSpreadHourly:     0.00005,  // 0.005%/h ≈ 44%/yr
        frMinOpenInterestUSD:  20000000,
        frMaxHoldDays:         7,
        frMaxCapitalPct:       0.25,
        frMaxOpenPositions:    2,
        frMaxSpreadHourly:     0.0003,   // 0.03%/h ≈ 263%/yr
      },
    },
  },
  sports: {
    loose: {
      label: "Lazább",
      description: "Edge ≥5%, max pozíció $10, max 5 nap a settlement-ig, 5 open slot, session loss limit KI. Több paper trade a Pinnacle-edge validáláshoz.",
      values: {
        sportsEdgeThreshold:    0.05,
        sportsMaxPositionUSD:   10,
        sportsMaxOpenPositions: 5,
        sportsMinHoursToEnd:    2,
        sportsMaxHoursToEnd:    120,  // 5 days
        sportsSessionLossLimit: 50,
        sportsSessionLossLimitEnabled: 0,   // OFF — unbounded paper experimentation
        sportsMinPrice:         0.03,  // csak a sub-3¢ extrém lottószelvényeket szűri
      },
    },
    normal: {
      label: "Normál",
      description: "Edge ≥10%, max pozíció $20, max 3 nap a settlement-ig, 3 open slot, session loss limit KI (paper). Match-day moneyline-fókusz — gyors slot-forgás.",
      values: {
        sportsEdgeThreshold:    0.10,
        sportsMaxPositionUSD:   20,
        sportsMaxOpenPositions: 3,
        sportsMinHoursToEnd:    2,
        sportsMaxHoursToEnd:    72,   // 3 days
        sportsSessionLossLimit: 30,
        sportsSessionLossLimitEnabled: 0,   // OFF in paper (default)
        sportsMinPrice:         0.05,  // sub-5¢ longshot floor (audit: 10/15 trade szűrve)
      },
    },
    strict: {
      label: "Szigorú",
      description: "Edge ≥18%, max pozíció $30, max 24 ó a settlement-ig, 2 open slot, session loss limit $20 BE. Csak a same-day chalk fade-ek (NFL playoff longshot, NBA chalk lemmings).",
      values: {
        sportsEdgeThreshold:    0.18,
        sportsMaxPositionUSD:   30,
        sportsMaxOpenPositions: 2,
        sportsMinHoursToEnd:    2,
        sportsMaxHoursToEnd:    24,   // 1 day
        sportsSessionLossLimit: 20,
        sportsSessionLossLimitEnabled: 1,   // ON — strict preset enforces the stop
        sportsMinPrice:         0.08,  // csak ≥8¢ oldal — a chalk-fade fókusz
      },
    },
  },
};

type Overrides = Partial<Record<keyof typeof SCHEMA, number>>;

// ─── Validate + clamp incoming POST body ──────────────────────────────

function validate(body: unknown): { ok: true; overrides: Overrides } | { ok: false; reason: string } {
  if (!body || typeof body !== "object") return { ok: false, reason: "body must be a JSON object" };
  const out: Overrides = {};
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (!(k in SCHEMA)) continue; // ignore unknown keys silently
    const spec = SCHEMA[k];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      return { ok: false, reason: `${k}: must be a finite number` };
    }
    const clamped = Math.max(spec.min, Math.min(spec.max, v));
    out[k as keyof typeof SCHEMA] = clamped;
  }
  return { ok: true, overrides: out };
}

// ─── Public helpers used by other functions ───────────────────────────

/**
 * The effective value of a knob: the saved override if there is one, otherwise
 * the SCHEMA default.
 *
 * Audit P1-6 (2026-09-09). `loadRuntimeOverrides()` returns the RAW saved map
 * with no defaults merged, and several call sites tested it with a strict
 * `ov.someKnob === 1`. When no override was saved that is `undefined === 1`,
 * i.e. false — so a knob documented as "default 1, ON" was silently OFF.
 * Measured live: `useRealizedIC` (SCHEMA default 1, documented ON since B34 on
 * 2026-09-01) was not among the 15 saved overrides, so the realized-IC blend had
 * never once run in production despite the changelog saying it had.
 *
 * Use this rather than reading the raw map whenever a knob has a non-zero
 * default. Pure apart from the SCHEMA lookup.
 */
export function effectiveKnob(ov: Overrides | null | undefined, key: string): number | undefined {
  const raw = (ov as any)?.[key];
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  const spec = SCHEMA[key];
  return spec && typeof spec.default === "number" ? spec.default : undefined;
}

/** Boolean form of `effectiveKnob` — a knob is ON when its effective value ≥ 0.5. */
export function effectiveFlag(ov: Overrides | null | undefined, key: string): boolean {
  const v = effectiveKnob(ov, key);
  return typeof v === "number" && v >= 0.5;
}

export async function loadRuntimeOverrides(): Promise<Overrides> {
  try {
    const store = getStore(STORE_NAME);
    const raw = await store.get(KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw as string);
    return parsed?.overrides ?? {};
  } catch {
    return {};
  }
}

// ─── Trials log (B49 #3 — honest trial count for the Deflated Sharpe) ────────
// Every knob change is a "trial" against the one growing forward track record.
// The DSR deflates a Sharpe by how many configs you evaluated, so we count them
// here. This is a system-wide count (knobs are cross-bot); an approximate N is
// the correct correction — see math/20-robust-sharpe.md.
const TRIALS_STORE = "trader-trials";
const TRIALS_KEY = "log-v1";
const TRIALS_CAP = 1000;

export async function appendTrial(changedKeys: string[]): Promise<void> {
  if (!changedKeys.length) return;
  try {
    const store = getStore(TRIALS_STORE);
    const raw = await store.get(TRIALS_KEY);
    const log: Array<{ ts: string; keys: string[] }> = raw ? JSON.parse(raw as string) : [];
    log.push({ ts: new Date().toISOString(), keys: changedKeys });
    await store.set(TRIALS_KEY, JSON.stringify(log.slice(-TRIALS_CAP)));
  } catch { /* non-fatal */ }
}

async function loadTrialLog(): Promise<Array<{ ts: string; keys: string[] }>> {
  try {
    const store = getStore(TRIALS_STORE);
    const raw = await store.get(TRIALS_KEY);
    if (!raw) return [];
    const log = JSON.parse(raw as string);
    return Array.isArray(log) ? log : [];
  } catch {
    return [];
  }
}

export async function countTrials(): Promise<number> {
  return (await loadTrialLog()).length;
}

/**
 * B50 #3: effective trial count for the DSR. Clusters near-duplicate knob tweaks
 * (same knob-set) so a Sharpe is deflated by the trials the config search
 * ACTUALLY explored, not the raw log length. Returns both so callers/UI can show
 * the correction. `effective ≤ literal`.
 */
export async function effectiveTrials(threshold = 0.5): Promise<{ literal: number; effective: number }> {
  const log = await loadTrialLog();
  const literal = log.length;
  const effective = literal === 0 ? 0 : effectiveTrialCount(log, threshold);
  return { literal, effective };
}

/**
 * B50 #4: a stable fingerprint of the currently-active config (saved overrides),
 * for stamping each prediction-ledger record so forecast quality can be A/B'd by
 * config. Best-effort — "default" on any failure. Runners call this once per tick.
 */
export async function currentConfigFingerprint(): Promise<string> {
  try {
    return configFingerprint((await loadRuntimeOverrides()) ?? {});
  } catch {
    return "default";
  }
}

// ─── HTTP handler ─────────────────────────────────────────────────────

export default async function handler(req: Request, _ctx: Context) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  // GET: return defaults + (if authed) saved overrides
  if (req.method === "GET") {
    const auth = await checkAuth(req);
    const rawOverrides = auth.ok ? await loadRuntimeOverrides() : {};
    const env = getTraderConfig();
    const btc = getBtcExitConfig();
    // Build the effective view dynamically: every key in SCHEMA falls back to
    // its env default (where one exists) or the schema default. This avoids
    // the "added a knob and forgot to expose it" footgun and makes adding new
    // weather/crypto/etc. fields a one-line change in SCHEMA.
    const envByKey: Record<string, number | undefined> = {
      edgeThreshold:         env.edgeThreshold,
      maxKellyFraction:      env.maxKellyFraction,
      cooldownSeconds:       env.cooldownSeconds,
      sessionLossLimit:      env.sessionLossLimit,
      btcTpTarget:           btc.tpTarget,
      btcSlTarget:           btc.slTarget,
      btcEntryWindowStartMs: btc.entryWindowStartMs,
      btcEntryWindowEndMs:   btc.entryWindowEndMs,
      btcHoldToEndCutoffMs:  btc.holdToEndCutoffMs,
    };
    // Filter rawOverrides → only keys whose value actually DIFFERS from the
    // effective default. The "Lazább/Normál/Szigorú" preset bundles save
    // every field they touch into Blobs, even when the preset value equals
    // the schema/env default. Those entries are technically overrides but
    // semantically no-ops, and surfacing them as "override" on the UI
    // misleads the operator. Float-tolerant equality so 0.40 vs 0.4000000001
    // doesn't flag noise.
    const eqNum = (a: number, b: number) => Math.abs(a - b) < 1e-9;
    const overrides: Record<string, number> = {};
    for (const [k, v] of Object.entries(rawOverrides)) {
      if (typeof v !== "number") continue;
      const def = envByKey[k] ?? (SCHEMA as any)[k]?.default;
      if (typeof def !== "number" || !eqNum(v, def)) {
        overrides[k] = v;
      }
    }
    const effective: Record<string, number> = {};
    for (const [k, spec] of Object.entries(SCHEMA)) {
      effective[k] = (rawOverrides as any)[k] ?? envByKey[k] ?? spec.default;
    }
    return new Response(
      JSON.stringify({ ok: true, schema: SCHEMA, effective, overrides, presets: PRESETS, authed: auth.ok }),
      { status: 200, headers: CORS },
    );
  }

  // POST / DELETE: require auth
  const auth = await checkAuth(req);
  if (!auth.ok) return auth.error;

  if (req.method === "DELETE") {
    try {
      const store = getStore(STORE_NAME);
      await store.delete(KEY);
    } catch {}
    return new Response(JSON.stringify({ ok: true, reset: true }), { status: 200, headers: CORS });
  }

  if (req.method === "POST") {
    let body: unknown;
    try { body = await req.json(); }
    catch { return new Response(JSON.stringify({ ok: false, reason: "bad_json" }), { status: 400, headers: CORS }); }
    const v = validate(body);
    if (!v.ok) return new Response(JSON.stringify({ ok: false, reason: v.reason }), { status: 400, headers: CORS });

    const existing = await loadRuntimeOverrides();
    const merged = { ...existing, ...v.overrides };
    // Prune entries that match the effective default — keeps the Blobs
    // store free of no-op overrides (typical after a preset apply that
    // happens to set some fields to their schema/env default). Mirrors
    // the GET-time filter so the round-trip is idempotent.
    const env = getTraderConfig();
    const btc = getBtcExitConfig();
    const envByKey: Record<string, number | undefined> = {
      edgeThreshold:         env.edgeThreshold,
      maxKellyFraction:      env.maxKellyFraction,
      cooldownSeconds:       env.cooldownSeconds,
      sessionLossLimit:      env.sessionLossLimit,
      btcTpTarget:           btc.tpTarget,
      btcSlTarget:           btc.slTarget,
      btcEntryWindowStartMs: btc.entryWindowStartMs,
      btcEntryWindowEndMs:   btc.entryWindowEndMs,
      btcHoldToEndCutoffMs:  btc.holdToEndCutoffMs,
    };
    const eqNum = (a: number, b: number) => Math.abs(a - b) < 1e-9;
    const pruned: Record<string, number> = {};
    for (const [k, val] of Object.entries(merged)) {
      if (typeof val !== "number") continue;
      const def = envByKey[k] ?? (SCHEMA as any)[k]?.default;
      if (typeof def !== "number" || !eqNum(val, def)) {
        pruned[k] = val;
      }
    }
    try {
      const store = getStore(STORE_NAME);
      await store.set(
        KEY,
        JSON.stringify({ overrides: pruned, savedAt: new Date().toISOString() }),
      );
    } catch (err: any) {
      return new Response(JSON.stringify({ ok: false, reason: `blobs_error: ${err.message}` }), {
        status: 500, headers: CORS,
      });
    }
    // B49 #3: log the knobs that actually changed as a "trial" for the DSR's
    // honest trial count. Compare the new PRUNED set against the old pruned set
    // (both have defaults removed) so that re-submitting default values — e.g.
    // re-applying a preset that sets several knobs to their defaults — does NOT
    // inflate the trial count (audit P3). A knob reverted to its default (now
    // absent from `pruned`) is still a real config change.
    const changedKeys = new Set<string>();
    for (const k of Object.keys(pruned)) {
      const before = (existing as any)[k];
      if (typeof before !== "number" || !eqNum(before, pruned[k] as number)) changedKeys.add(k);
    }
    for (const k of Object.keys(existing)) {
      if (!(k in pruned)) changedKeys.add(k);
    }
    await appendTrial([...changedKeys]);
    return new Response(JSON.stringify({ ok: true, overrides: pruned }), { status: 200, headers: CORS });
  }

  return new Response(JSON.stringify({ ok: false, reason: "method_not_allowed" }), {
    status: 405, headers: CORS,
  });
}
