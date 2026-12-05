# Environment Variables — Részletes referencia

> **Utolsó frissítés:** 2026-05-11
> **Verzió:** v1
> **Hely:** Netlify Site Settings → Environment variables (production) /
> `.env` fájl lokális `netlify dev`-hez.

Ez a doksi minden Netlify Function által olvasott `process.env.*` változót
részletez. A projektben **61 env-változó** van használatban, kategorizálva
az alábbiak szerint.

---

## Tartalomjegyzék

1. [Tervezési elvek](#tervezési-elvek)
2. [Kritikus auth + secret változók](#1-kritikus-auth--secret)
3. [Polymarket integráció](#2-polymarket-integráció)
4. [Hyperliquid integráció](#3-hyperliquid-integráció)
5. [Binance API (spot + futures)](#4-binance-api-spot--futures)
6. [Bybit API](#5-bybit-api)
7. [Anthropic (Claude API)](#6-anthropic-claude-api)
8. [Telegram alerts](#7-telegram-alerts)
9. [Supabase (opcionális logger)](#8-supabase-opcionális-logger)
10. [Globális mód-flagek](#9-globális-mód-flagek)
11. [Crypto bot tunable-ok](#10-crypto-bot-tunable-ok-11-db)
12. [Hyperliquid Perp bot tunable-ok](#11-hyperliquid-perp-bot-tunable-ok-13-db)
13. [Funding-Arb bot tunable-ok](#12-funding-arb-bot-tunable-ok-9-db)
14. [Weather bot tunable-ok](#13-weather-bot-tunable-ok-9-db)
15. [Minimum env-szettek](#minimum-env-szettek)
16. [Settings tab vs env var prioritás](#settings-tab-vs-env-var-prioritás)

---

## Tervezési elvek

1. **Env = baseline default.** A `trader-settings.mts` Blobs runtime
   override store felülírhatja az env defaultokat redeploy nélkül. A bot
   `getEffectiveCryptoConfig()` / `getEffectiveWeatherConfig()` /
   `getEffectiveHlConfig()` async wrapper-ek mergelik a két forrást.
2. **Secrets soha ne legyenek committed.** Minden API key, private key,
   password hash, Telegram token Netlify env változóban él. Lokális
   fejlesztéshez `.env` fájl, ami gitignore-ban van.
3. **Paper-mode default biztonságos.** A `PAPER_MODE` és `HL_PAPER_MODE`
   default `true` (ill. csak `PAPER_MODE=false` írott string oldja fel
   a paper-flag-et). Soha nem futtatunk live tőkével hacsak nem
   expliciten engedélyezed.
4. **Live trading előfeltétele:** `live-readiness` gate (per bot:
   trade count ≥ 30, IC ≥ 5%, Sharpe ≥ 0.5, drawdown &lt; 25%, session
   active). Az env-flag csak ENGEDÉLYEZI a live mode-ot, a gate-ek
   védik a tőkét.

---

## 1. Kritikus auth + secret

A Settings tab és minden authentikált endpoint ezekkel működik.

### `JWT_SECRET` 🔴 KÖTELEZŐ

- **Mire való:** A `/login` endpoint által generált JWT cookie aláírására,
  és minden védett endpoint (Settings, Bybit/Binance/Polymarket trade,
  trader-settings) bejövő kérésének authentikálására.
- **Hol használt:** `netlify/functions/auth.mts:33`, `_auth-guard.ts:22`
- **Formátum:** legalább 32 karakteres random string. Generálható:
  ```bash
  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  ```
- **Default:** nincs — ha hiányzik, az auth endpoint 500-as hibát ad.
- **Kockázat:** kompromittálódás esetén mindenki tudna védett
  endpointokra hívni. Rotáláskor minden user kijelentkezik.

### `AUTH_PASSWORD_HASH` 🔴 KÖTELEZŐ

- **Mire való:** Az admin jelszó SHA-256 hash-e. A `/login` endpoint
  ezzel hasonlítja össze a beküldött jelszót.
- **Hol használt:** `netlify/functions/auth.mts:79`
- **Generálás:**
  ```bash
  node -e "console.log(require('crypto').createHash('sha256').update('jelszo').digest('hex'))"
  ```
- **Default:** nincs — a `/login` 500-as hibát ad ha hiányzik.

---

## 2. Polymarket integráció

A crypto + weather bot Polymarket-en kereskedik. **Csak live mode-hoz
kellenek** — paper mode nem érinti őket.

### `POLY_PRIVATE_KEY` 🔴 LIVE-ONLY

- **Mire való:** A Polygon hálózati EOA / proxy wallet privát kulcsa,
  amivel a CLOB order-eket aláírja a bot.
- **Hol használt:** `netlify/functions/auto-trader/shared/config.mts:93`
- **Formátum:** `0x` prefixxel + 64 hex karakter.
- **Default:** üres string — paper mode-ban nem szükséges, **live
  mode-ban dob: `"POLY_PRIVATE_KEY required for live trading"`**.
- **Biztonság:** ez van a USDC fölött. **NIKAKKOR ne commit-old.**
- **Tipikus érték:** kis testnet wallet, vagy egy dedikált trading
  wallet kis bankrollal (max $200).

### `POLY_FUNDER_ADDRESS` 🟠 LIVE-RECOMMENDED

- **Mire való:** A funder address ahonnan a USDC jön (Polygon proxy
  wallet, ami a Polymarket account-hoz tartozik). Live trade
  building-hez kell, hogy a CLOB tudja, melyik wallet biztosítja a
  fedezetet.
- **Hol használt:** `netlify/functions/auto-trader/shared/config.mts:99`
- **Formátum:** `0x...` Polygon cím (40 hex).
- **Default:** üres string.

### `POLY_SIGNATURE_TYPE` 🟡 OPCIONÁLIS

- **Mire való:** Polymarket order signature type — `1` EOA, `2`
  MagicLink/proxy.
- **Hol használt:** `netlify/functions/auto-trader/shared/config.mts:100`
- **Default:** `1` (EOA — a leggyakoribb).

---

## 3. Hyperliquid integráció

A HL Perp directional bot + a Funding-Arb bot HL leg-je.

### `HL_PRIVATE_KEY` 🔴 LIVE-ONLY

- **Mire való:** Hyperliquid Arbitrum L2 wallet privát kulcs.
- **Hol használt:** `netlify/functions/auto-trader/hyperliquid/hl-client.mts:240`
- **Formátum:** `0x` + 64 hex (32 byte).
- **Default:** nincs. A `@nktkas/hyperliquid` SDK adapter cache-eli a
  hibát: `"HL_PRIVATE_KEY env var not set"` vagy `"HL_PRIVATE_KEY must
  be 0x-prefixed 32-byte hex"`.
- **Biztonság:** HL margin account fölött. Külön wallet ajánlott a
  Polymarket-től.

---

## 4. Binance API (spot + futures)

A Binance USDT-M futures fundinghoz, BTC kline-okhoz (vol-divergence,
signal-combiner), és a Funding-Arb hedge leg-hez kell.

### `BINANCE_API_KEY` 🟠 SEMI-LIVE

- **Mire való:** Binance API kulcs read-only adatokhoz + Funding-Arb
  hedge leg spot orderhez.
- **Hol használt:** `netlify/functions/binance-trade.mts:37`,
  `netlify/functions/auto-trader/hyperliquid/funding-arb/hedge-manager.mts:135`
- **Default:** nincs — paper mode-ban (Bybit/Binance trade endpoint)
  hibát dob: `"BINANCE_API_KEY required"`.
- **Biztonság:** ha csak Binance-ről BTC kline-ot húzol (vol-divergence
  function), key NEM szükséges (a `/api/v3/klines` public endpoint).
  Csak live trading-hez kell.

### `BINANCE_API_SECRET` 🟠 SEMI-LIVE

- **Pár:** a `BINANCE_API_KEY`-hez tartozó HMAC SHA256 secret.
- **Hol használt:** ugyanott + Funding-Arb hedge-manager HMAC-aláíráshoz.

### `BINANCE_TESTNET` 🟡 OPCIONÁLIS

- **Mire való:** Ha `"true"` → Binance testnet endpointokat használ.
- **Hol használt:** `netlify/functions/binance-trade.mts:23`
- **Default:** ha hiányzik vagy nem `"true"` → mainnet.
- **Ajánlott:** **élesedés előtt mindig `true`-n** (CLAUDE.md instrukció).

---

## 5. Bybit API

A `/trade/bybit/` manual trader + a signal-combiner funding signal-ja.

### `BYBIT_API_KEY` 🟠 SEMI-LIVE

- **Mire való:** Bybit V5 unified API kulcs.
- **Hol használt:** `netlify/functions/bybit-trade.mts:40`
- **Default:** nincs — manual Bybit trader-en hibát dob.
- **Megjegyzés:** A signal-combiner `getFundingSignal()` Bybit `/v5/market/tickers`
  PUBLIC endpointot hív, nem kell auth — csak a manual order placement-hez.

### `BYBIT_API_SECRET` 🟠 SEMI-LIVE

- **Pár:** a `BYBIT_API_KEY`-hez tartozó HMAC secret.

### `BYBIT_TESTNET` 🟡 OPCIONÁLIS

- **Mire való:** Testnet váltás (api-testnet.bybit.com).
- **Default:** ha nem `"true"` → mainnet.
- **Ajánlott:** **élesedés előtt mindig `true`**.

---

## 6. Anthropic (Claude API)

### `ANTHROPIC_API_KEY` 🟠 OPCIONÁLIS DE AJÁNLOTT

- **Mire való:** Két helyen használjuk:
  1. **LLM Dependency detector** (`llm-dependency.mts`) — az Arb Matrix
     Tab B-jén futtatott pár-elemzés (Claude Sonnet generálja a JSON
     dependency-választ).
  2. **Resolution risk score** (`_resolution-risk.ts`) — a Signal
     Combiner UMA dispute/ambiguity kockázat-becslése. Csak akkor
     hívja Claude-ot, ha az `ANTHROPIC_API_KEY` jelen van; egyébként
     heurisztikus baseline-t használ.
- **Hol használt:** `llm-dependency.mts:31`, `_resolution-risk.ts:246,431`
- **Default:** üres — a két feature visszaesik egyszerűbb fallback-re,
  de a bot összességében működik.
- **Formátum:** `sk-ant-...`
- **Költség:** Sonnet 4.6/4.7 hívásonként ~$0.003-0.01. Combiner 3-perces
  cache-szel napi ~480 hívás max → ~$2-5/nap.

### `ANTHROPIC_MODEL` 🟢 OPCIONÁLIS (default van)

- **Mire való:** Felülírja a Claude-hívásokban használt modell-azonosítót.
  Azért lett bevezetve, hogy egy jövőbeli modell-kivezetés **csak
  konfig-váltás** legyen, ne kódmódosítás (a `claude-sonnet-4-20250514`
  2026-06-15-i retirementje mind a 3 hívóhelyet elnémította — 55. session).
- **Hol használt:** `llm-dependency.mts`, `_resolution-risk.ts`,
  `apex_wallet_profiler.py` (mindhárom `process.env`/`os.environ` olvasással).
- **Default:** `claude-sonnet-4-6` (aktív; a retired Sonnet 4 hivatalos pótlása).
- **Formátum:** érvényes aktív Anthropic model-id, pl. `claude-sonnet-4-6`,
  `claude-haiku-4-5-20251001` (olcsóbb), `claude-opus-4-8`.

---

## 7. Telegram alerts

### `TELEGRAM_BOT_TOKEN` 🟡 OPCIONÁLIS

- **Mire való:** Telegram bot token az alarmokhoz (calibration warning,
  live mode start, session stop, B85b slow-carry nyitás/zárás, stb.).
- **Box-állapot (2026-12-05):** NINCS beállítva → minden alert no-op.
- **Hol használt:** `netlify/functions/auto-trader/shared/config.mts:108`
- **Default:** üres → alarmok némán droppolódnak (log marad).
- **Generálás:** @BotFather → /newbot → token.

### `TELEGRAM_CHAT_ID` 🟡 OPCIONÁLIS

- **Pár:** a chat ID ahova az alertek mennek (saját private chat, vagy
  csoport).
- **Hol használt:** `netlify/functions/auto-trader/shared/config.mts:109`
- **Generálás:** @userinfobot küldés → chat ID.

---

## 8. Supabase (opcionális logger)

A `signal-combiner` "Log Trade" gomb által hívott `trade-logger`
endpoint. Ha nincs konfigurálva, a trade-ek csak a Netlify Blobs
edge-tracker storage-ba kerülnek.

### `SUPABASE_URL` 🟡 OPCIONÁLIS

- **Mire való:** Supabase project URL — trade history hosszú-távú
  perzisztálásához.
- **Hol használt:** `netlify/functions/trade-logger.mts:40`
- **Default:** üres → trade-logger 200-at ad de nem ír sehova
  (`hasSupabase = false`).

### `SUPABASE_ANON_KEY` 🟡 OPCIONÁLIS

- **Pár:** Supabase anon JWT kulcs (a public schema-hoz INSERT permission-nel).

---

## 9. Globális mód-flagek

### `PAPER_MODE` 🟠 KRITIKUS

- **Mire való:** A **crypto bot** mode-jának kontrollja. Ha NEM
  `"false"` → paper mode (default). Csak `PAPER_MODE=false` engedi át
  live mode-ba.
- **Hol használt:** több helyen — `auto-trader/shared/config.mts:27`,
  `auto-trader/weather/decision-engine.mts:59`, `env-status.mts:95,96`
- **Megjegyzés:** ez egyszerre a **crypto** és **weather** bot live-flagje.
  A Hyperliquid bot saját külön `HL_PAPER_MODE`-ot használ.

### `HL_PAPER_MODE` 🟠 KRITIKUS

- **Mire való:** Hyperliquid bot + Funding-Arb bot mode-flag-je. Külön
  van választva a Polymarket bot-tól, mert nem akarjuk hogy egyetlen
  switch egyszerre élesítse mind a kettőt.
- **Hol használt:** `auto-trader/hyperliquid/config.mts:40`,
  `auto-trader/hyperliquid/funding-arb/config.mts:6`
- **Default:** ha NEM `"false"` → paper. **`live-readiness` gate** kell
  hozzá HL-en is.

### `URL` 🟡 OPCIONÁLIS (Netlify auto-set)

- **Mire való:** A Netlify environment automatikusan beállítja a deploy
  URL-t (pl. `https://mj-trading.netlify.app`). A bot ezt használja a
  function-to-function hívásokhoz (signal-aggregator → signal-combiner).
- **Hol használt:** `auto-trader/shared/config.mts:10`
- **Default:** `http://localhost:8888` (`netlify dev` mód).
- **Manuálisan állítani nem kell** — Netlify build-time injection.

### `FILL_MODEL_ENABLED` 🟢 OPCIONÁLIS (default OFF) — B49 #1

- **Mire való:** Depth-aware paper fill-modell master-kapcsolója (crypto +
  weather + sports). Ha `"true"` → a paper belépő a valós CLOB ask-könyvet
  lépegeti és a látható mélység hányadára capeli a fillt (VWAP entry + részleges
  fill), kiirtva a vékony/longshot piacok +157%-típusú hamis paper-PnL-jét.
- **Hol használt:** `packages/core/src/fill-model.mts` (matek); bekötve
  `services/worker/src/pillars/{crypto/execution.mts, weather/index.mts, sports/index.mts}`.
- **Default:** OFF (measure-first). A `common` Settings-knob `fillModelEnabled`
  (0/1) Blobs-override-olja. Lásd [`math/18-fill-model.md`](../math/18-fill-model.md).

### `FILL_PARTICIPATION_CAP` 🟢 OPCIONÁLIS (default 0.20)

- **Mire való:** A látható ask-mélység hányada, amit szintenként elvihetünk
  (vékony-könyv / adverse-selection realizmus). Csak akkor hat, ha a fill-modell ON.
- **Default:** `0.20`. Settings-knob: `fillParticipationCap`.

### `SETTLEMENT_FEE_PCT_FILL_MODEL` 🟢 OPCIONÁLIS (default 0.015)

- **Mire való:** A settlement-fee, amit a paper-resolver felszámol, **amikor a
  fill-modell ON** — exit-only (~1,5%), mert a belépő slippage már a VWAP-ban
  explicit (a dupla-számolás elkerülése). OFF-nál a legacy `roundtripFeePct`
  (0,036) marad.
- **Hol használt:** `services/worker/src/pillars/crypto/paper-resolver.mts`
  (`getTraderConfig().settlementFeePctFillModel`).
- **Default:** `0.015`. Finomítás méréssel → B49 follow-up.

### `BETA_CAP_ENABLED` 🟢 OPCIONÁLIS (default OFF) — B49 #2

- **Mire való:** A crypto-beta exposure cap master-kapcsolója. Ha `"true"` → a
  crypto + HL directional botok EGYÜTTES lekötött crypto-tőkéje (crypto
  costBasis + HL margin) nem lépheti túl a kombinált bankroll `BETA_CAP_FRACTION`
  hányadát; a bot skippel egy új belépőt, ami átlépné. F-arb (delta-neutrális) +
  weather kizárva. Megvédi a portfóliót a barbell/korrelált-BTC kockázattól.
- **Hol használt:** `packages/core/src/portfolio-exposure.mts` (matek);
  `services/worker/src/pillars/{index.mts, hyperliquid/index.mts}`.
- **Default:** OFF (measure-first). Common Settings-knob `betaCapEnabled` (0/1)
  override-olja. Lásd [`math/19-portfolio-exposure-cap.md`](../math/19-portfolio-exposure-cap.md).

### `BETA_CAP_FRACTION` 🟢 OPCIONÁLIS (default 0.25)

- **Mire való:** A kombinált (crypto + HL) bankroll hányada, amennyi crypto-
  directional tőke egyszerre lekötve lehet. Csak akkor hat, ha a cap ON.
- **Default:** `0.25` (a discovery ~15-20%-ot javasol; 0,25 óvatosan generózus).
  Settings-knob: `betaCapFraction`.

### `CRYPTO_WINDOW_CAP_ENABLED` 🟢 OPCIONÁLIS (default OFF) — B38 #3

- **Mire való:** `"true"` → a crypto runner skippel egy belépőt, ha az új piac
  endDate-je körüli ±ablakban lejáró crypto pozíciók + az új tét túllépné a
  crypto bankroll hányadát (azonos napi strike-ok = egy korrelált fogadás).
- **Hol használt:** `packages/core/src/portfolio-exposure.mts` (`checkResolutionWindowCap`);
  `services/worker/src/pillars/index.mts`.
- **Default:** OFF. Settings-knob `cryptoWindowCapEnabled` (0/1) override-olja.
  Lásd [`math/19-portfolio-exposure-cap.md`](../math/19-portfolio-exposure-cap.md) §4b.

### `CRYPTO_WINDOW_CAP_FRACTION` 🟢 OPCIONÁLIS (default 0.12)

- A crypto bankroll hányada egy lejárati ablakban. Settings-knob: `cryptoWindowCapFraction`.

### `CRYPTO_WINDOW_CAP_HOURS` 🟢 OPCIONÁLIS (default 12)

- Az ablak fél-szélessége órában (±H az új piac endDate-je körül). Settings-knob: `cryptoWindowCapHours`.

---

### `RECORD_OI` 🟢 OPCIONÁLIS (default OFF) — B50 #2

- **Mire való:** log-forward recorder — bekapcsolja a Binance open-interest
  snapshotolást (BTC/ETH/SOL) a worker-tickben. A Binance API csak ~30 napot
  őriz → a #5 OI-Δ signal historikus kalibrációjához a forward-log kell.
  **Minden nem-logolt nap véglegesen elveszett tréning-adat.**
- **Default:** OFF. `"true"`/`"1"` → ON. Mérés-only, 0 trading-hatás (best-effort
  külső fetch + írás a `market-recorder` KV-store-ba).

### `RECORDER_OI_COINS` / `RECORDER_OI_INTERVAL_SEC` / `RECORDER_OI_CAP` 🟢 OPCIONÁLIS

- **Default:** `BTC,ETH,SOL` / `900` (15 perc, coarser mint a tick → a cap több
  napot fed) / `5000` snapshot/coin (~52 nap 15-perces mintán → veri a 30-napos
  API-retenciót).

### `RECORD_CLOB_BOOK` 🟢 OPCIONÁLIS (default OFF) — B50 #2

- **Mire való:** log-forward recorder — a nyitott crypto+weather pozíciók
  Polymarket `/book` mélységét snapshotolja minden tickben. A Polymarketnek
  **nincs historikus book-endpointja** → a #1 depth-aware fill-modell + Kyle-λ/
  VPIN egyetlen forrása a forward-log.
- **Default:** OFF. `"true"`/`"1"` → ON. Mérés-only, 0 trading-hatás.

### `RECORD_MM_REWARD` 🟢 OPCIONÁLIS (default OFF) — B82

- **Mire való:** az árnyék-árjegyző recorder ([`recorders/mm-reward.mts`](../../services/worker/src/recorders/mm-reward.mts), [math/41](../math/41-mm-reward-shadow.md)): a top-20 likviditási-jutalmas Polymarket-piacon tickenként méri, mit keresne (jutalom) és veszítene (kitöltés, készlet) egy kétoldali idéző. A könyv múltja nem tölthető vissza → forward-log.
- **Default:** OFF. `"true"`/`"1"` → ON. Mérés-only, 0 trading-hatás; store: `mm-reward-shadow` (`blob_kv`). Tickenként ≤ 40 nyilvános lekérés (könyv + kötések, 5-ös párhuzamossággal) + 6 óránként egy jutalom-lista.
- **Box-állapot:** **ON 2026-12-04 ~20:04 UTC óta** (operátor-jóváhagyással; `.env` mentés: `/opt/edgecalc-backups/.env.bak-2026-12-04-b82` (a deploy-mappán kívül, mert az rsync `--delete` törölné)). Verdikt legkorábban 2026-12-18 után: `docker exec edgecalc-workers bun scripts/eval-mm-reward.ts`.

### `RECORDER_BOOK_CAP` 🟢 OPCIONÁLIS (default 5000)

- **Mire való:** a `clob-book` rolling-stream cap (összes token együtt). ~10
  nyitott piac × tickenként → ~500 tick ≈ 25h gördülő könyv-history.

---

### `CRYPTO_SCAN_WINDOW` 🟢 OPCIONÁLIS (default 5) — B57

- **Mire való:** hány crypto piacot néz a runner tickenként. A slotok
  **coin-diverzifikáltak**: a 24h-volumen rangsorol, de minden jelen lévő coin
  kap egy fenntartott slotot ([`@core/scan-slots.mts`](../../packages/core/src/scan-slots.mts))
  — enélkül a BTC vinné mindet (2026-09-09: 171 élő piacból a BTC birtokolta a
  top ötöt, az ETH legjobbja #6, a SOL a top 12-ben sem volt).
- **⚠ Költség:** minden slot egy **teljes signal-combiner futás ~8 külső
  fetch-csel** → ez a bot fő külső-API tárcsája. 3 → 5 ≈ **+67% hívás**.
- **Settings-knob:** `cryptoScanWindow` (1–12) — deploy nélkül állítható, ha
  rate-limitbe futsz.

---

### `MAKER_SHADOW_RECORD` 🟢 OPCIONÁLIS (default **ON**) — B77

- **Mire való:** a crypto threshold döntéseknél, amelyek **csak árra buknak** (Net edge / Kelly-minimum, vagy a B75 könyv-VWAP kapu), a bot HIPOTETIKUS álló vételi limit-megbízások létráját naplózza, ticken ként megnézi a könyvet (kitöltés = legjobb ask ≤ limit, a LIMITEN), és a piac feloldásakor a Gamma-eredménnyel elszámolja — a ki nem töltötteket is (az adverse selection összevetéséhez). **Nulla trading-hatás.**
- **Azért default BE:** nem visszatölthető (hogy egy álló megbízás kitöltődött volna-e, a következő percek könyvétől függ), mint a többi recorder. `false`/`0` kikapcsolja.
- **Settings-knob:** `makerShadowRecord` (0/1, `common`). Olvasó: `scripts/eval-maker-shadow.ts`. Doksi: [math/40](../math/40-maker-shadow.md).
- **Finomhangolás (env, opcionális):** `MAKER_SHADOW_LADDER` (`0.05,0.10,0.15` — a cél-edge létra), `MAKER_SHADOW_TTL_MIN` (`120` — a megbízás élettartama; a piac vége −10 perc a plafon), `MAKER_SHADOW_NOTIONAL_USDC` (`10` — a hipotetikus méret; a hozam/$ méretfüggetlen).

### `WEATHER_HALT` 🟢 OPCIONÁLIS (default OFF) — B79

- **Mire való:** ON esetén a weather bot **nem nyit új pozíciót**, de minden tickben
  előrejelez, a predikciókat **tovább logolja a ledgerbe**, és a multi-model
  felvétel és az EMOS-naplózás is fut. A nyitott pozíciók elszámolása (reconciler)
  változatlan.
- **Indok (B76, 2026-09-28):** a teljes bucket-eloszlás a piaci ár-vektor ellen,
  200 mintán: Brier-skill T+1 **−28%**, T+0 reggel **−33%**, T+0 délután **−300%**,
  és a ½ modell + ½ piac keverék is rosszabb a piacnál.
- **Settings-knob:** `weatherHalt` (0/1, `weather`) — deploy nélkül állítható.
  Az env csak fallback; az override felülírja.

### `DIRECTIONAL_HALT` 🟢 OPCIONÁLIS (default OFF) — B74

- **Mire való:** ON esetén a bot **nem nyit új directional pozíciót** — se crypto
  up-or-down, se HL perp —, de a predikciókat **tovább logolja a ledgerbe** (a
  mérés torzítatlanul folytatódik). A tiszta ledger (B67-provenancia, 2026-09-14)
  ezeket a piac ára ALATT árazta OOS: crypto up-or-down **−44%** (n=72), HL
  **−59%** (n=31), a bootstrap-CI egyikben sem tartalmazza a 0-t.
- **NEM érinti** a crypto **threshold** (above-K) piacokat — az az egyetlen crypto
  ág, aminek van némi támogatása (+8%, n=23, még nem szignifikáns).
- **Settings-knob:** `directionalHalt` (0/1, `common`) — deploy nélkül állítható.
  Az env csak fallback; az override felülírja.

---

## 10. Crypto bot tunable-ok (12 db)

A crypto bot kereskedési paraméterei. Mind override-olható a Settings
tab-ról redeploy nélkül.

| Env var | Default | Mit kontrollál |
|---------|---------|----------------|
| `EDGE_THRESHOLD_CRYPTO` | `0.15` | Min net edge (15%) a trade engedélyezéséhez. |
| `MAX_KELLY_FRACTION` | `0.08` | ¼-Kelly utáni hard cap a bankroll 8%-án. |
| `COOLDOWN_SECONDS` | `300` | Anti-revenge cooldown coin-onként loss után. |
| `SESSION_LOSS_LIMIT` | `20` | $20 session loss → auto-stop. |
| `BTC_TP_TARGET` | `0.75` | Take-profit ár-cél (YES @ 0.75). |
| `BTC_SL_TARGET` | `0.35` | Stop-loss ár-cél (YES @ 0.35). |
| `BTC_ENTRY_WINDOW_START_MS` | `60000` | Trade entry tilos market open utáni 60s alatt. |
| `BTC_ENTRY_WINDOW_END_MS` | `180000` | Trade entry tilos market open után 180s-nél. |
| `BTC_HOLD_TO_END_CUTOFF_MS` | `60000` | &lt; 60s before end → hold-to-end (ne korai exit). |
| `BTC_MIN_PRICE_BAND` | `0.10` | Min YES ár 10% (kizárja a deep-OTM $0.01 fill artefaktokat). |
| `POLYMARKET_CRYPTO_TAG_ID` | `21` | Polymarket Gamma tag ID a crypto market-finderhez. |
| `CRYPTO_COINS` | `BTC,ETH,SOL` | **B51** — vesszős coin-allowlist a crypto market-finderhez (multi-coin scan). Szűkítsd `BTC`-re a pre-B51 BTC-only viselkedéshez. Csak a `@core/coin.mts` által ismert base-ek hatnak (BTC/ETH/SOL/XRP/DOGE/AVAX/BNB). |

**Forrásfájlok:** `netlify/functions/auto-trader/shared/config.mts:27-47`,
`auto-trader/crypto/btc-market-finder.mts:93,98`

---

## 11. Hyperliquid Perp bot tunable-ok (13 db)

| Env var | Default | Mit kontrollál |
|---------|---------|----------------|
| `HL_MAX_LEVERAGE` | `3` | Max leverage (HL max 50x, mi 3x-ra clamp-elünk). |
| `HL_MAX_PCT_BANKROLL` | `0.15` | Egy pozíció max a bankroll 15%-án. |
| `HL_EDGE_THRESHOLD_PAPER` | `0.12` | Paper mode min edge. |
| `HL_EDGE_THRESHOLD_LIVE` | `0.18` | Live mode min edge (szigorúbb!). |
| `HL_SESSION_LOSS_LIMIT` | `50` | $50 session loss → auto-stop. |
| `HL_COOLDOWN_SECONDS` | `300` | Per-coin cooldown loss után. |
| `HL_MAX_OPEN_POSITIONS` | `3` | Egyszerre max 3 nyitott perp pozíció. |
| `HL_CONSEC_LOSS_PAUSE_HOURS` | `1` | Konzekutív loss limit után 1h pause. |
| `HL_CONSEC_LOSS_LIMIT` | `3` | 3 konzekutív loss → pause. |
| `HL_VOL_GATE_RV_PCT` | `120` | Realized vol > 120%/yr → ne trade-eljünk (volatilis nap). |
| `HL_ROUNDTRIP_FEE_PCT` | `0.0007` | HL roundtrip fee 0.07% (0.035% × 2). |
| `HL_TP_PCT_MAX` | `0.02` | TP price target max 2% távolság. |
| `HL_SL_PCT_MAX` | `0.01` | SL price target max 1% távolság. |

**Forrásfájl:** `netlify/functions/auto-trader/hyperliquid/config.mts:40-53`

---

## 12. Funding-Arb bot tunable-ok (9 db)

Delta-neutral funding rate arbitrage HL perp + Binance spot között.

| Env var | Default | Mit kontrollál |
|---------|---------|----------------|
| `FR_MIN_SPREAD_HOURLY` | `0.0001` | Min hourly funding spread 0.01%/h (= 0.876%/yr) az opportunity-hez. |
| `FR_MIN_OPEN_INTEREST` | `5000000` | Min HL open interest $5M (likviditás). |
| `FR_MAX_ARB_POSITIONS` | `3` | Egyszerre max 3 arb pozíció. |
| `FR_MAX_CAPITAL_PCT` | `0.40` | Az összes arb max a (HL) bankroll 40%-án. |
| `FR_MIN_POSITION_USDC` | `50` | $50 alatti pozíció skip. |
| `FR_MAX_HOLD_DAYS` | `14` | Max hold 14 nap (safety net). |
| `FR_SLOW_CARRY` | `false` | B85b: a lassú BTC/ETH forward carry szabály az új pozíciókra (a runtime knob `frSlowCarry` felülírja). Részletek: [math/42](../math/42-funding-carry-backtest.md). |
| `FR_MIN_SPREAD_TO_CLOSE` | `0.00005` | Ha spread &lt; 0.005%/h → close (spread decay). |
| `FR_FEE_ROUNDTRIP_HL` | `0.0009` | HL roundtrip fee 0.09% (0.045% × 2). |
| `FR_FEE_ROUNDTRIP_BINANCE` | `0.002` | Binance spot roundtrip 0.2% (0.1% × 2). |

**Forrásfájl:** `netlify/functions/auto-trader/hyperliquid/funding-arb/config.mts:6-15`

---

## 13. Weather bot tunable-ok (13 db)

A weather bot Open-Meteo + ECMWF + GFS + NOAA ensemble forecast →
Polymarket negRisk weather buckets.

| Env var | Default | Mit kontrollál |
|---------|---------|----------------|
| `WEATHER_EDGE_THRESHOLD` | `0.12` | Min net edge 12% (gross − fees) trade engedélyezéséhez. |
| `WEATHER_CONFIDENCE_MIN` | `0.65` | Bucket-match confidence min 65%. |
| `WEATHER_EXIT_BEFORE_MIN` | `45` | Ha &lt; 45 perc van settlement-ig → ne trade-eljünk. |
| `WEATHER_MAX_POSITION_USD` | `25` | Max $25 / pozíció. |
| `WEATHER_MAX_EDGE_CAP` | `0.40` | Gross edge cap 40% — efölött "likely model error", no-trade. |
| `WEATHER_FORECAST_DAYS` | `0` | Open-Meteo forecast napok (0 = today only). |
| `WEATHER_APPLY_CITY_OFFSET` | `false` | Ha `"true"` → city offset applied (legacy bug compatibility). Default: OFF. |
| `WEATHER_CRON_ENABLED` | `false` | `"true"` → weather bot cron */5 min aktív. |
| `USE_ENSEMBLE` | `false` | `"true"` → 31-tagú GEFS ensemble (a σ-forrás). A kódban a default valójában **ON** (`=== "false"` kapcsolja csak ki). |
| `WEATHER_MULTIMODEL_RECORD` | `true` | **B52 #1** — log-forward recorder. `"false"` kapcsolja ki. ~3 óránként (állomás+dátum) lekéri a 4 független ensemble-rendszert és eltárolja a per-modell μ/σ-t a bot által használt GEFS-only μ/σ mellé. **Nulla trading-hatás.** Azért default-ON, mert az összehasonlítás NEM visszatölthető (WeatherNext 2 historikus archívum csak ~2026-09-04-től, AIFS-ENS-nek nincs). |
| `WEATHER_ENSEMBLE_MODELS` | 6 globális + 2 európai regionális (a lista: [`@core/multi-model-ensemble.mts`](../../packages/core/src/multi-model-ensemble.mts)) | A multi-model fetch modell-listája (vesszővel). **Egyetlen** Open-Meteo kérés: Európában 8 rendszer / 296 tag, máshol 6 / 236 (~42 KB, ~0,2 s) → 0 extra HTTP-hívás. A regionális modelleket (`icon_eu`, `icon_d2`) az API a domainjükön kívül **némán elhagyja**, ezért egy lista minden állomásra jó. |
| `WEATHER_MULTIMODEL_INTERVAL_MIN` | `180` | A recorder cadence percben, (állomás, céldátum) párra. A rendszerek 6–12 óránként frissülnek → 3 óra semmit nem veszít, és laposan tartja az Open-Meteo hívás-budgetet. |
| `WEATHER_USE_MULTIMODEL` | `false` | **B52** — `"true"` → a 4-rendszeres, modellenként egyenlő súlyú keverék hajtja a μ-t ÉS a σ-t a bucket-matcher előtt. Default OFF = a mai GEFS-only viselkedés **bit-azonos**. Csak a recorder head-to-head pozitív eredménye után (`scripts/eval-multimodel.ts`). ⚠ Bekapcsolva **kevesebb** trade lesz: a szélesebb σ lejjebb viszi a confidence-t (1 − σ/4), így a `WEATHER_CONFIDENCE_MIN` kapu több piacot blokkol — ez szándékos. |
| `WEATHER_SIGMA_INFLATION` | `1.0` | **P0-1** (rendszer-audit 2026-09-09) — a bucket-matchernek átadott előrejelzési σ szorzója, EMOS UTÁN alkalmazva. `1.0` = KI, **bit-azonos**. Indok: az EMOS-store forward felén (élő METAR obs vs. a ténylegesen használt GEFS-átlag, n=35) `mean(err²/σ²)` = **10,04**, ahol 1,0 a kalibrált → a σ ~1,8× (medián) … ~3,2× (átlag) túl kicsi. A mért plató **2,0** (`selectPlateau`, log-score + CRPS + valós PnL). ⚠ **Kár-csökkentés, nem edge** — monoton transzformáció, a `corr(predikció, kimenet)` = −0,316 előjelét nem javítja. Részletek: [`math/38`](../math/38-weather-dispersion.md). |
| `WEATHER_MULTI_SIGMA_INFLATION` | `1.0` | **B69** (2026-09-28) — a σ-szorzó a multi-model útra (`WEATHER_USE_MULTIMODEL` / `weatherUseMultiModel`), EMOS UTÁN. Csak akkor hat, ha a keverék ténylegesen hajtotta a μ/σ-t; a GEFS-fallbackon a `WEATHER_SIGMA_INFLATION` marad. Mért: keverék + saját EMOS → 1,0; GEFS + állomás-EMOS → 1,25. Settings-knob: `weatherMultiSigmaInflation`. |
| `WEATHER_EMOS_SEED_WEIGHT` | `1.0` | **P0-2** (rendszer-audit 2026-09-09) — a SEEDELT EMOS-residualok súlya az illesztésben. `1.0` = KI, **bit-azonos**. Minden állomás ~181 seedelt (ERA5 obs + inter-modell szórás) és 0–5 forward (METAR + GEFS σ) residualon illeszkedik — két különböző eloszlás (seed bias −0,03 °C vs forward **+0,50 °C**), a seed ~40:1-ben leszavazza az élőt. Leave-one-out mérve: súly 1,0 → CRPS 1,0767; **0,1 → 0,9681**; 0,03 → 0,8623. ⚠ **Párban áll a `WEATHER_SIGMA_INFLATION`-nel** (jobb fit → kevesebb λ kell): seed 0,1 → λ 1,75–2,25. Ajánlott pár: **seed 0.1 + λ 2.0**. Részletek: [`math/23 §6`](../math/23-emos.md). |
| `WEATHER_SHRINK_SIZING` | `0` | **P2-12** — a `selectionShrink` optimizer-curse büntetését a **Kelly-valószínűségre** is alkalmazza, nem csak a trade/nem-trade kapura. `0` = KI (bit-azonos). Eddig egy épp hogy átcsúszó trade **teljes** konvikcióval ment — belsőleg inkonzisztens. ⚠ A `weatherSelectionShrink` a **gyakoriságot** állítja, a méret-knob a `weatherKellyScale`. |
| `CRYPTO_SCAN_WINDOW` | `5` | **B57** — hány crypto piac kerül egy scan-ablakba (coin-diverzifikált slotok, `@core/scan-slots.mts`). Minden slot egy TELJES combiner-futás ~8 külső fetch-csel, tehát ez a bot fő külső-API tárcsája. Settings-knob: `cryptoScanWindow`. |

**Forrásfájlok:** [`weather/decision-engine.mts`](../../services/worker/src/pillars/weather/decision-engine.mts),
[`weather/ensemble-forecast.mts`](../../services/worker/src/pillars/weather/ensemble-forecast.mts),
[`weather/multi-model-store.mts`](../../services/worker/src/pillars/weather/multi-model-store.mts)

---

## Minimum env-szettek

### A. Csak elemzés (no trading)

Ha csak a `/tools/` dashboardot akarod használni (Scanner, EV, Vol
Harvest, Apex Wallets, Cond Prob, Signals, Arb Matrix):

```bash
JWT_SECRET=<32+ char random>
AUTH_PASSWORD_HASH=<sha256 hash of your password>
# Opcionálisan:
ANTHROPIC_API_KEY=sk-ant-...  # llm-dependency + resolution-risk
```

### B. Paper trading (default ajánlott)

Az auto-trader bot-okhoz paper mode-ban:

```bash
JWT_SECRET=...
AUTH_PASSWORD_HASH=...
PAPER_MODE=true          # implicit default
HL_PAPER_MODE=true       # implicit default
# Opcionálisan a paper alarmokhoz:
TELEGRAM_BOT_TOKEN=...
TELEGRAM_CHAT_ID=...
ANTHROPIC_API_KEY=...    # signal-combiner resolution-risk feature
```

### C. Live Polymarket (csak gate-ek átengedése után!)

```bash
JWT_SECRET=...
AUTH_PASSWORD_HASH=...
PAPER_MODE=false
POLY_PRIVATE_KEY=0x...64hex
POLY_FUNDER_ADDRESS=0x...
POLY_SIGNATURE_TYPE=1
TELEGRAM_BOT_TOKEN=...
TELEGRAM_CHAT_ID=...
ANTHROPIC_API_KEY=...
```

### D. Live Hyperliquid + Funding-Arb

```bash
# C-ből minden, plusz:
HL_PAPER_MODE=false
HL_PRIVATE_KEY=0x...64hex
BINANCE_API_KEY=...        # funding-arb hedge leg
BINANCE_API_SECRET=...
BINANCE_TESTNET=false      # vagy true élesedés előtt
```

### E. Bybit / Binance manual trader

```bash
BYBIT_API_KEY=...
BYBIT_API_SECRET=...
BYBIT_TESTNET=true         # ajánlott élesedés előtt
BINANCE_API_KEY=...
BINANCE_API_SECRET=...
BINANCE_TESTNET=true
```

---

## Settings tab vs env var prioritás

A `trader-settings.mts` endpoint Netlify Blobs-ban tárolt override-okat
ad. A prioritás:

```
1. Settings tab Blobs override (legmagasabb prioritás)
2. process.env.* érték
3. Beégett default (kódban)
```

Az `auto-trader/shared/config.mts` `getEffectiveCryptoConfig()` async
wrapper mergeli a kettőt. Példa:

```typescript
// User setting (Blobs): EDGE_THRESHOLD_CRYPTO = 0.20
// Env: EDGE_THRESHOLD_CRYPTO=0.18
// Code default: 0.15
// → Effective: 0.20 (Blobs wins)
```

**Tunable env-változók a Settings tab-ról is állíthatóak** (és ez az
ajánlott módja — redeploy nem kell). A Settings tab által nem
elérhető változók (secret-ek, API key-ek, mode flagek) csak env-ből.

A Settings tab által konfigurálható env-ek (a `trader-settings.mts`
SCHEMA-ban):

- Crypto: `EDGE_THRESHOLD_CRYPTO`, `MAX_KELLY_FRACTION`, `COOLDOWN_SECONDS`,
  `SESSION_LOSS_LIMIT`, BTC_*, `BTC_MIN_PRICE_BAND`
- HL: `HL_MAX_LEVERAGE`, `HL_MAX_PCT_BANKROLL`, `HL_EDGE_THRESHOLD_*`,
  `HL_SESSION_LOSS_LIMIT`, `HL_COOLDOWN_SECONDS`, `HL_MAX_OPEN_POSITIONS`,
  `HL_CONSEC_LOSS_*`, `HL_VOL_GATE_RV_PCT`, `HL_TP_PCT_MAX`, `HL_SL_PCT_MAX`
- FR-arb: minden `FR_*`
- Weather: minden `WEATHER_*` + `USE_ENSEMBLE`
- Live readiness gate-ek (NEM env, csak Blobs): `liveReadyMinTrades`,
  `liveReadyMinWinRate`, `liveReadyMinIC`, `liveReadyMinSharpe`,
  `liveReadyMaxDrawdownPct`

**Secret / kritikus változók — CSAK env-ből (NEM Settings):**

- `JWT_SECRET`, `AUTH_PASSWORD_HASH`
- Minden `*_PRIVATE_KEY`, `*_API_KEY`, `*_API_SECRET`
- `PAPER_MODE`, `HL_PAPER_MODE` (biztonság miatt redeploy kell live váltáshoz)
- `TELEGRAM_*`, `SUPABASE_*`, `ANTHROPIC_API_KEY`

---

## Biztonsági szempontok

1. **Secret rotáció:** ha a `JWT_SECRET`, bármely `*_PRIVATE_KEY`, vagy
   API key kompromittálódik (commit, screenshot, log leak), **azonnal**:
   - Generálj újat
   - Frissítsd Netlify-on (Site Settings → Environment variables)
   - Trigger redeploy (env változás nem auto-deploy)
   - Polymarket / HL wallet kompromittálódásakor: kicseréld a wallet-et,
     ne csak a private key-t (a Polygon / Arbitrum címek nem visszahúzhatók)

2. **Paper-to-live váltás:** mindig 2-fázisos:
   - 1. fázis: `live-readiness` gate átengedi (30+ trade IC ≥ 5%, …)
   - 2. fázis: env-en `PAPER_MODE=false` (csak akkor!) + Netlify redeploy

3. **Testnet előbb:** `BINANCE_TESTNET=true`, `BYBIT_TESTNET=true`,
   `HL_PRIVATE_KEY=<testnet wallet>` egy hetes próbaüzem után váltani
   mainnet-re.

4. **CI / GitHub Actions:** ha CI használ env-eket, **soha** ne logold
   ki őket (még error-ban se). Netlify build environment automatikusan
   maszkolja a `*_SECRET`, `*_KEY`, `*_TOKEN` mintázatú változókat a
   build log-ban.

---

## Hova nyúlj legközelebb

- **Új tunable env hozzáadása:** 1) Add a megfelelő `config.mts`-hez a
  `process.env.X || "default"` mintát, 2) ha runtime-állítható kell
  legyen, vedd fel a `trader-settings.mts` SCHEMA-jába, 3) frissítsd
  ezt a doksit (`internal-docs/current-state/env-vars.md`).
- **Új API integráció:** kövesd a Bybit / Binance mintát: `*_API_KEY`,
  `*_API_SECRET`, `*_TESTNET` triót. A trade endpointban első dolog
  legyen az env-hiány error.
- **Lokális dev:** `.env` fájl a projekt root-jában, `netlify dev`
  automatikusan beolvassa. Ne commit-old. (`.gitignore`-ban van.)
