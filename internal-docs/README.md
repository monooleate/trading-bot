# EdgeCalc Auto-Trader — Internal Docs

> Quantitative Polymarket + Hyperliquid auto-trading system built on EdgeCalc signal infrastructure.

---

## Hogyan navigálj ebben a mappában

| Mappa | Mit tartalmaz | Mikor olvasd |
|-------|---------------|--------------|
| **`current-state/`** | Élő rendszer snapshot — mi van most | Új session elején: "mi működik, mi a deploy state, milyen env-ek kellenek" |
| **`math/`** | Signal math + bot implementation reference | Algoritmus-szintű kérdéseknél: "hogy számol a Kyle λ", "mi a 8-gates HL-en" |
| **`roadmap/`** | Jövőbeli rendszer + action plan | "Mit építsünk legközelebb", "Hetzner-migráció lépései" |
| **`playbooks/`** | Runbookok ismétlődő feladatokhoz | "User kérte a trade history auditot, mit nézzek?" — Claude Code procedure-ök |
| **`changelog/`** | Session-by-session history | "Mit változtattam tegnap" |
| **`archive/`** | Elkészült promptok + historikus tanulságok | Ritkán; csak ha egy régi döntés indokát keresed |

A **CLAUDE.md** a repo gyökerében az **AKTUÁLIS ÁLLAPOT** szekcióval — minden sessionben kötelezően frissítjük. Az itt található doksik a részletek.

---

## current-state/ — Élő rendszer

| Fájl | Topic |
|------|-------|
| `current-state/architecture.md` | **Full current-state snapshot** (kódbázis, mappa, 11 tab, 16 function) |
| `current-state/trading-status.md` | **Mit tudsz most szerver nélkül vs mit Hetznerrel** (olvasd, ha kereskedni akarsz) |
| `current-state/settings-reference.md` | Minden Settings tab paraméter referenciája (4 bot × 5-11 knob) |
| `current-state/env-vars.md` | **61 env-változó** kategorizálva 13 csoportba, minimum env-szettek 5 deploy szcenárióhoz |
| `current-state/auto-claim.md` | Polymarket auto-claim (intent + lokális redeem flow) |
| `current-state/deploy.md` | Netlify deploy workflow + lokális paper-mode teszt |

---

## math/ — Signal math + bot implementation reference

| Fájl | Téma | Math / impl |
|------|------|-------------|
| `math/02-ev-kelly.md` | EV + Kelly criterion | f* = (pb-q)/b |
| `math/06-orderflow.md` | Order flow analysis | Kyle λ, VPIN, Hawkes |
| `math/07-vol-harvest.md` | Volatility divergence | IV vs RV spread |
| `math/08-apex-wallets.md` | Smart money tracking | Payout ratio, bot detect |
| `math/09-cond-prob.md` | Conditional probability | Marginal polytope violations |
| `math/10-signal-combiner.md` | Signal combination | Grinold-Kahn IR = IC × √N |
| `math/11-arb-matrix.md` | Arbitrage detection | VWAP scanner, LLM dependency |
| `math/12-realtime-websocket.md` | WebSocket architecture | Phase 3 — math leírva, deploy planned |
| `math/13-crypto-bot.md` | **Crypto auto-trader implementation** | 16 gate (incl. monotonicity + outcome-overlap), Kelly sizing, paper-vs-live invariants, runtime walkthrough |
| `math/14-hl-directional.md` | **HL directional perp bot** | 15 gate (incl. directional-consistency), ¼-Kelly + 3x lev cap, TP/SL clamps, paper funding accrual |
| `math/15-funding-arb.md` | **Funding-rate arb bot** | 8 gate (incl. coin-capacity), atomic 2-leg open, mark-to-market accrual, asymmetric close slippage |
| `math/16-weather-bot.md` | **Weather bot** (ensemble forecast + bucket matching) | 8 gate (incl. outcome-sum monotonicity), Gauss PDF allokáció, METAR settlement, bug audit |
| `math/17-recommendations-engine.md` | **Coach-mode recommendations** | per-bot Apply-able javaslatok closed-trade history-ból |
| `math/18-fill-model.md` | **Depth-aware fill model** (paper execution realizmus) | CLOB ask-book walk + participáció-cap + partial fill + √-law fallback; a longshot paper-PnL over-report fixe (B49 #1) |
| `math/19-portfolio-exposure-cap.md` | **Crypto-beta exposure cap** (portfólió-réteg) | crypto + HL együttes lekötött tőke cap a kombinált bankroll hányadára; a barbell/korrelált-BTC kockázat fixe (B49 #2) |
| `math/20-robust-sharpe.md` | **Robust Sharpe: PSR / MinTRL / DSR** (validációs réteg) | fat-tail/kis-minta-tudatos szignifikancia + elvi paper→live kapu + honest-trial deflation (B49 #3) |
| `math/21-walk-forward.md` | **Walk-forward scoring a ledgeren** (model vs market, OOS) | idő-rendezett blokkok, Brier skill vs piaci ár, konzisztencia; a B11 Hetzner-mentes verziója (B49 #4) |
| `math/22-oi-delta.md` | **OI-Δ × price signal** (leverage-flow, 9. combiner-signal) | open-interest-változás × ármozgás kvadráns; korrelálatlan az orderflow-val, multi-coin, default-OFF (B49 #5) |
| `math/23-emos.md` | **EMOS/NGR ensemble kalibráció** (weather underdispersion-fix) | CRPS-fit per-állomás N(μ,σ); METAR-alapú unbiased residual-log + refit; a jó-irány/rossz-sizing gyökér-fix (B49 #6) |
| `math/24-sports-devig.md` | **Sports de-vig (Shin)** — fabrikált fair-value leváltása | multiplicative/power/**Shin** de-vig; a Shin a legjobb FLB-kalibráció; a live odds-feed a maradó adat-task (B49 #7 = B37) |
| `math/25-risk-overlay.md` | **Risk overlays: vol-target + drawdown kill-switch** | a ¼-Kelly tetején: méret-skálázás cél/realizált vol szerint + peak-equity DD-stop; default-OFF (B49 #8) |
| `math/26-enb.md` | **Effective Number of Bets** (diverzifikáció-monitor) | per-bot hozam-korreláció → sajátérték-entrópia ENB; hány független tét valójában a 6 bot; mérés-only (B49 #9) |
| `math/27-promotion-gate.md` | **Promotion gate** (proper-score promóciós kapu) | a proper-score/walk-forward/DSR mérést egy előre-regisztrált PROMOTE/HOLD/INSUFFICIENT verdikté; proper-score hard, Sharpe/DSR advisory; mérés-only (B50 #1) |
| `math/28-market-recorder.md` | **Log-forward market-data recorderek** | a nem-visszatölthető adat (Binance OI 30-nap, PM book-mélység) forward-logolása a #5/#1 kalibrációjához; default-OFF env-gated, mérés-only (B50 #2) |
| `math/29-effective-trials.md` | **Effektív-trial DSR** (klaszterezett trial-szám) | a közel-duplikátum knob-tweakeket knob-halmaz-átfedésen klaszterezi → N_eff ≤ literál N a DSR-deflációhoz; ONC-proxy per-trial-hozam nélkül (B50 #3) |
| `math/30-config-attribution.md` | **Per-trade config-címkézés + A/B** | minden ledger-rekord az aktív config-fingerprintjével stampelve → per-config Brier-skill A/B a forecaston; feloldja a valódi ONC/σ_SR-t; mérés-only, nincs migráció (B50 #4) |
| `math/31-emos-seed.md` | **Offline EMOS seed** (weather historikus kalibráció) | Open-Meteo multi-modell past-forecast × ERA5 → historikus `(ensMean,ensStd,obs)` a weather-emos store-ba → a kalibrátor fittelt az 1. naptól; manuális `scripts/seed-emos.ts` (B50 #5, weather-ág) |
| `math/32-offline-calibration-sports-crypto.md` | **Offline kalibráció-validáció** (sports de-vig + crypto HAR) | football-data.co.uk Pinnacle-close → Shin/power/multiplicative Brier-score; Binance-klina → HAR Corsi-fit OOS vs equal/RW; validáció-only, `scripts/eval-devig.ts` + `fit-har.ts` (B50 #5) |
| `math/33-thompson-bandit.md` | **Diszkontált Thompson-bandit** (config-választó + felejtési faktor) | a ledger configjai közt prob-best-rangsor (Beta-poszterior, reward=beat-market, recency-diszkont); a bandit javasol; mérés-only (B50 #6 + #8) |
| `math/34-regularization-budget.md` | **Regularizáció-budget** (holt-knob audit + plateau) | audit: 0 holt knob, de 96 dimenzió túl sok → knob-osztályozás (guardrail/tunable/fix) + `selectPlateau`/`ensembleWeights` fegyelem-eszköz (B50 #7) |
| `math/35-ledger-coverage.md` | **Prediction-ledger lefedettség** (sports-ledger + deferred infra) | sports-ledger bekötve (bináris piac); a normalizált-tábla migráció deferred (blob_kv MÁR Postgres → B12), HL/F-arb not-applicable (perp/delta-neutral) (B50 #9) |
| `math/36-multi-coin.md` | **Crypto multi-coin scan** (BTC/ETH/SOL) | `@core/coin.mts` SSOT (coin-detektor + strike-parser: BTC „k" ×1000 / ETH literál); finder allowlist + a 7 BTC-hardcode-olt combiner-fetch coin-aware; default-BTC fallback → 0 BTC-regresszió (B51) |
| `math/37-multi-model-ensemble.md` | **Weather multi-model ensemble** (GEFS-only → +IFS-ENS/AIFS-ENS/WeatherNext 2) | 197 tag EGY Open-Meteo kérésben; modellenként egyenlő súlyú keverék (σ² = belső + modellek közötti); log-forward recorder default-ON (nem backfillelhető), a trading-flip default-OFF a CRPS-head-to-head-ig (B52 #1) |
| `math/40-maker-shadow.md` | **Shadow maker orders (B77) + bucket-kulcsos ledger (B78)** | Hipotetikus álló vételek létrája (5/10/15% cél-edge) a csak árra bukó crypto threshold döntéseknél; kitöltés = ask ≤ limit a LIMITEN (fill-arány alsó korlát); minden megbízás a valódi feloldással elszámolva → adverse selection mérhető; a független egység a piac. A weather ledger-sor (esemény, bucket)-kulcsú, mert a bot szkennelésenként más bucketet pontoz |
| `math/41-mm-reward-shadow.md` | **Árnyék-árjegyzés a likviditási jutalomra (B82)** | Top-20 jutalmas Polymarket-piacon kétoldali idézés `mid ± 0,5v`-n, a docs pontszám-képletével (`S=((v−s)/v)²`, `c=3`) mért részesedés, konzervatív kitöltés (csak az árunkon ÁT), YES-ekvivalens készlet MTM; előregisztrált verdikt (≥14 nap, ≥20 piac, CI alsó > 0). Mérés-only, `RECORD_MM_REWARD`. |
| `math/42-funding-carry-backtest.md` | **Lassú funding-carry historikus backtest (B85)** | BTC/ETH spot long + perp short, ≥ 14 nap tartás, 0,40% kör, 1,5 N tőke, előregisztrált verdikt a Binance 2020– és a HL 2023– előzményen: PROMISING (5,7% / 6,4%/év); a mindig-bent diagnosztika 8–9%, a napi körforgás −77%/év |
| `math/39-executable-edge.md` | **Végrehajtható edge (könyv-VWAP) + tőkegörbe-alapú vol-target (B75)** | Az edge a szándékolt méretre szimulált ask-könyv VWAP-on, `P(oldal) − VWAP − kilépési díj ≥ küszöb` és ≥ 5 részvény; a vol-target a tőke per-trade hozamán (a bináris `pnlPct` a 0,25-ös padlóra szorította → 68/68 elutasítás); `NO_FILL_WATCHDOG` |
| `math/38-weather-dispersion.md` | **Weather σ-diszperzió korrekció (P0-1)** | A GEFS-szórás csak a saját perturbációit méri → a forward-residualokon `mean(err²/σ²)` = 10,04 (1,0 lenne kalibrált). Utólagos σ-szorzó EMOS után, `selectPlateau`-val választott λ = 2,0, default OFF. **Kár-csökkentés, nem edge**: monoton, tehát a −0,316-os korrelációt nem fordítja meg. |
| `math/151-Trading-Strategies.pdf` | Academic reference (Kakushadze) | 151 strategies anthology |

---

## roadmap/ — Hova tart a projekt

**SSOT-mátrix és új-ötlet-routing**: lásd [`roadmap/README.md`](./roadmap/README.md).
A 6 fájl mindegyikéhez SSOT-fejléc tartozik, ami megmondja **mit találsz
ott és mit NEM**, hogy duplikáció ne keletkezzen.

| Fájl | SSOT scope (egy téma → egy hely) |
|------|----------------------------------|
| `roadmap/README.md` | SSOT-mátrix · új-ötlet-routing · session-zárás dokumentáció-checklist |
| `roadmap/master-plan.md` | **Implementáció-státusz SSOT** (P1.x → P4.x + plan-on kívüli, ✅/⚠️/❌/📋 jelölőkkel) |
| `roadmap/new-strategies.md` | **Stratégia-katalógus SSOT** (#1-#37 ötlet részletes spec + Score) |
| `roadmap/hetzner-migration.md` | **VPS action plan SSOT** (EdgeCalc-specifikus 7-fázis) |
| `roadmap/hetzner-infrastructure.md` | **VPS fizikai layout SSOT** (OS, port, deploy, monitoring) |
| `roadmap/migration-strangler-fig.md` | **Komponens-mapping SSOT** (Netlify Function → VPS process táblázat, absztrakt 9-fázis) |
| `roadmap/risk-coordinator-considerations.md` | **Pilléres-vs-koordinátor trade-off SSOT** (no-build referencia) |

---

## playbooks/ — Runbookok ismétlődő feladatokhoz

Stabil procedure-ök Claude Code (vagy operator) számára — minden playbook **read-only** alapból, csak explicit user-kérésre indítja a leírt akciókat. Egyetlen érvényes karbantartási szabály: új bug-pattern / új audit-endpoint felmerülése esetén az érintett playbook frissül.

| Fájl | Mikor használd | Cél |
|------|-----------------|-----|
| `playbooks/trade-history-audit.md` | User kéri a closed trade-ek + open positions ellenőrzését (pl. "validate", "audit", "PnL valós?") | 5-step audit: Gamma resolution cross-check, paper-fee PnL reproduction, bankroll-rekonciliáció, cross-position konzisztencia, statisztikai sanity. Pattern-detection-tár, modifikációs javaslatok, anti-pattern lista. |
| `playbooks/system-audit.md` | Szisztematikus rendszer-audit: MINDEN bot + megosztott infra + live-state drift (nem diff-review, nem per-bot trade-history) | 9 párhuzamos read-only sáv (5 bot + jel-infra + mérési réteg + execution/state + live-state drift). **Adat-first metódus**: a 2026-09-03-i kód-audit „0 P0/P1"-et mondott, miközben a B53 élt — a kód konzisztens volt, csak a mező nem azt jelentette, amit a fogyasztója hitt róla. 1. fázis read-only → egyetlen prioritált P0-P3 lista (mérés + kód-hely + hatókör + ellen-hipotézis) → jóváhagyás → fix-fázis. |
| `playbooks/edgecalc-ops.md` | A live Hetzner Docker-stack üzemeltetése (status, logok, deploy-update, kill-switch, bot-control, monitoring, backup-TODO) | Az `analytics` co-host operatív runbookja (2026-09-02 deploy). Hol mi van, health-check parancsok, umami-izoláció szabály. |

---

## changelog/ — Session-by-session history

| Fájl | Scope |
|------|-------|
| `changelog/CHANGELOG.md` | Régi főeredmény-changelog (~v0.4 előtti) |
| `changelog/CHANGELOG-2026-04-21.md` | Resolution-risk → HL → funding-arb → weather sprint |
| `changelog/CHANGELOG-2026-05-08.md` | Master-plan A.1–A.6, runtime settings UI, Hetzner migration plan |
| `changelog/CHANGELOG-2026-05-09.md` | Weather bot 6 bugfix + Settings tab + crypto paper sim v2 + UI unification + HL split |
| `changelog/CHANGELOG-2026-05-10.md` | Sim v3 (real Polymarket only), audit fixek, HL+F-Arb finding closeolva, gate UI uniform |
| `changelog/CHANGELOG-2026-05-11.md` | Crypto Reconcile + Gamma diagnostic, env-vars doksi, "Unknown error" timeout fix |

---

## archive/ — Elkészült promptok + historikus tanulságok

| Fájl | Indok |
|------|-------|
| `archive/prompts/autotrader-prompt.md` | Eredeti Sprint 1 design prompt (Crypto Execution Core) — implementálva |
| `archive/prompts/hyperliquid-prompt.md` | HL execution sprint design prompt — implementálva |
| `archive/prompts/funding-arb-patch.md` | Funding-rate arb patch prompt — implementálva |
| `archive/prompts/resolution-risk-prompt.md` | Resolution risk scorer design prompt — implementálva |
| `archive/prompts/weather-patch-prompt.md` | Weather bug fix prompt — implementálva |
| `archive/paper-pnl-v2-bug.md` | 2026-05-09 paper PnL fake szám analízis — fixelve sim v3-mal |
| `archive/grabit-vps-setup.md` | Másik projekt VPS setup tanulságai (referencia a Hetzner setup-hoz) |
| `archive/matekmegoldasok-content-roadmap.md` | Másik projekt cikk-roadmap, nem trading bot |

---

## Quick start a kódhoz

A teljes kódbázis-snapshot a [`current-state/architecture.md`](./current-state/architecture.md)-ben.
A jelenleg élő funkcionalitás (mit tudsz tradelni szerver nélkül) a
[`current-state/trading-status.md`](./current-state/trading-status.md)-ben.

A repo gyökerében a **CLAUDE.md** kötelező olvasmány minden session elején — az
**AKTUÁLIS ÁLLAPOT** szekció a legfrissebb élő statusszal.
