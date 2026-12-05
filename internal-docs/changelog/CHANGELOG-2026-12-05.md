# CHANGELOG — 2026-12-05

## B85-2 — mindig-bent carry, out-of-sample (2. próba) → MARGINAL

**Miért:** a B85 diagnosztikában a mindig-bent változat (A 8,13%, B 9,20%) jobb volt az előregisztrált szabálynál, de ezt az A/B adaton már láttuk. A valódi teszt: két még nem nézett helyszín.

- Előregisztráció a futás előtt, külön commitban (`3d9eb91`): [sprints B85-2](../roadmap/sprints.md).
- Új szkript [`scripts/backtest-carry-oos.mts`](../../scripts/backtest-carry-oos.mts): Bybit `v5/market/funding/history` (8 órás) és Deribit `get_funding_rate_history` (`interest_1h`) + Binance spot napi gyertya; a B85 pure szimulációját (`rule: "always"`) futtatja.
- **Eredmény (első és egyetlen futás):** C Bybit 2020-11 → 2026-11: **6,55%**, CI [4,18%; 9,59%], legrosszabb év 1,62% → PROMISING · D Deribit 2020-01 → 2026-11: **3,80%**, CI [1,83%; 5,95%], legrosszabb év **−2,78% (2022)** → MARGINAL · **összesített MARGINAL**.
- Döntés: a mindig-bent nem kerül a paperbe; a B85b szabály marad. Diagnosztika: a B85 szabály C-n 6,21%, D-n 2,93%, legrosszabb éve ~0%. Részletek: [math/42 §6](../math/42-funding-carry-backtest.md).

## B85b — Telegram-értesítés slow-carry nyitáskor/záráskor

- Új [`alertSlowCarry`](../../services/worker/src/pillars/shared/telegram.mts) (🐢 open / 🏁 closed, PAPER/LIVE tag, ok, méret, tartás, funding, nettó), bekötve a [`funding-arb/index.mts`](../../services/worker/src/pillars/hyperliquid/funding-arb/index.mts) nyitó és záró ágába, csak `strategy: "slow-carry"` pozíciókra.
- **A boxon a `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` nincs beállítva** (élőben ellenőrizve) → amíg az operátor nem hoz létre botot, az értesítés no-op (a log megmarad).

## B84 follow-up — ismert adatkiesések registry-je

- Új pure modul [`packages/core/src/data-outages.mts`](../../packages/core/src/data-outages.mts) (+ teszt): `DATA_OUTAGES` (első bejegyzés: `B84-apex-v1-410`, crypto, `apex_consensus`, 2026-11-02 22:14 → 2026-12-04 19:26 UTC), `outagesAt(ts, category)`, `outageCoverage(records)`.
- A régi ledger-sorokat **nem írjuk át**; a jelölés a registry. Az [`edge-tracker`](../../services/api/src/routes/edge-tracker.mts) új `outageCoverage` mezőben jelenti, hány ledger-sor első megfigyelése esett egy ismert kiesésbe (mint a `firstObsCoverage`: jelez, nem dob el).
- A per-signal realizált IC-t a kiesés nem torzítja (a `computeRealizedICs` a `null` jelet kihagyja); a config-szintű összevetéseket (walk-forward, attribution) igen — ezért kell a jelzés.

## B20 — élő carry előfeltételei Magyarországról (felmérés, nem kód)

- Webes forrásokból ([sprints B20](../roadmap/sprints.md)): a magyar validációs rendszer 2026-08-07-től megszűnt (XXXVIII/2026., ellenőrizendő); a Binance nem MiCA-engedélyes, az EGT-derivatívák 2026-07-01 óta felfüggesztve (ellentmondó jelentésekkel) → a Binance futures-láb valószínűleg nem elérhető; a Hyperliquid elérhető, de szabályozási szürke zóna. Reális élő út: HL perp short + MiCA-engedélyes spot long, jogi vélemény után.

## Kapu

- `tsc` exit 0 · **66/66** teszt · build zöld.
