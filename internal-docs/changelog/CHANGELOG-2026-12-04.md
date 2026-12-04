# CHANGELOG — 2026-12-04

## B82 — likviditási-jutalom árnyék-árjegyzés (recorder, előregisztrálva)

**Miért:** user-kérdés (2026-12-04): miből élnek a nyerő kereskedők, és mi a legközelebbi irány a megélhetéshez, különösen maker és forex. A B73–B81 minden jóslás-alapú ága elbukott; a Polymarket likviditási jutalma szerkezeti bevétel, nem előrejelzés → előbb mérés.

### Élő felmérés (read-only, nyilvános API)

- `clob.polymarket.com/rewards/markets/multi`: ≥ 7 478 jutalmas piac, ≥ $74 000/nap teljes keret (a lapozás 100 000 piacnál megállt); egy piac keretéből $285–1 000/nap (pl. Fed-kamat, izraeli PM, TIME Person of the Year, GPU-bérleti ár piacok).
- Pillanatkép-felső-becslés a top-40-en ($200/piac, a legjobb árhoz csatlakozva): ~$314/nap ~$8 200-on. Ez fill- és adverse-selection-mentes felső korlát, nem eredmény.
- Forex a Polymarketen: EUR/USD, USD/JPY, GBP/USD napi fel/le és „eléri-e 2026-ban" piacok forgalma $0–300/nap, jutalmuk ~$0/nap; arany/DXY ~$1/nap/piac. → B83 csak javaslat (first-passage fair value), kis kapacitás.

### Kód

- Új pure modul [`packages/core/src/mm-reward.mts`](../../packages/core/src/mm-reward.mts): a docs pontszám-képlete (`S=((v−s)/v)²`, `Q_one`/`Q_two`, `c=3`, kétoldaliság a [0,10; 0,90] sávon kívül), igazított középár, idézés (`mid ± 0,5v`, a középártól el kerekítve, nem marketable, készlet-plafon 2q), jutalom-jóváírás (≤ 10 perc/rés), konzervatív kitöltés (csak az árunkon ÁT), YES-ekvivalens MTM, taker-áras kilépés, Gamma-feloldás, előregisztrált verdikt (`summarizeMm`).
- Új recorder [`services/worker/src/recorders/mm-reward.mts`](../../services/worker/src/recorders/mm-reward.mts), bekötve a [`recorders/index.mts`](../../services/worker/src/recorders/index.mts)-be `RECORD_MM_REWARD` mögé (default OFF). A kötéseket a data-api **v2**-ből olvassa.
- Új eval [`scripts/eval-mm-reward.ts`](../../scripts/eval-mm-reward.ts).
- Tesztek: [`mm-reward.test.mts`](../../packages/core/src/mm-reward.test.mts) (képlet, egyoldali szabály, idézés, kitöltés pozitív + negatív kontrollal, tick-lépés, kilépés/feloldás, verdikt pozitív/negatív kontrollal és adatküszöbbel) · [`recorders/mm-reward.test.mts`](../../services/worker/src/recorders/mm-reward.test.mts) (univerzum-választás, kötés-dedupe, stubolt endpointokon a teljes kör, hálózati hiba nem dob).
- Kapu: `tsc` exit 0 · **62/62** teszt · build zöld.
- Lokális füstteszt a valódi API ellen (memóriában, DB nélkül): 20 piac, mind idézve, ~$3 300 lekötött tőke; egy perc alatt jóváírt jutalom ~$49/nap-ra vetítve, kitöltés nélkül — egyetlen perc, nem eredmény.

### Doksi

- Előregisztráció + B83 javaslat + B84: [`sprints.md`](../roadmap/sprints.md) · algoritmus: [`math/41-mm-reward-shadow.md`](../math/41-mm-reward-shadow.md) (+ `internal-docs/README.md` index) · env: [`env-vars.md`](../current-state/env-vars.md) `RECORD_MM_REWARD` · CLAUDE.md nyitott tételek.

### Felfedezés: a data-api v1 megszűnt (→ B84)

- `data-api.polymarket.com/{trades,positions,value,activity,holders}` → 410 Gone. Érintett: `signal-combiner.mts` (`/trades`), `orderflow-analysis.mts`, `polymarket-redeem.mts`, `apex-wallets.mts`, `apex_wallet_profiler.py`, `polymarket_trade.py`. Mióta, és mit kapott a crypto combiner helyette, élőben még nem ellenőrzött.

### B84 — data-api v1 → v2 (kód kész)

- Új pure adapter [`packages/core/src/polymarket-data-v2.mts`](../../packages/core/src/polymarket-data-v2.mts) + [teszt](../../packages/core/src/polymarket-data-v2.test.mts) (envelope, `data: null`, v1-hibatest negatív kontroll, aliasok).
- Átírva: `signal-combiner.mts` (csupasz v2 feed), `orderflow-analysis.mts` (`/v2/tokens` → `condition` → token-szűrés), `polymarket-redeem.mts` (`status=REDEEMABLE`), `apex-wallets.mts` (`dataGet` kibontva, `sortBy` el), `apex_wallet_profiler.py` (`/v2`, `time_period`, `v2_rows`), `polymarket_trade.py` (`/v2/value`).
- Kapu: `tsc` exit 0 · **63/63** teszt · build zöld. Élő füstteszt a v2 ellen mind a hat útvonalon adatot ad.
- Kiesés-ablak (élőben, `signal-combiner-v3`): utolsó nem-null apex 2026-11-02 22:14 UTC, újra 2026-12-04 19:26 UTC (deploy után) → ~32 nap, 1 121 kiértékelés apex nélkül; a combiner újranormált, hamis jel nem volt.

### Élő állapot

A B82 + B84 a user jóváhagyásával (2026-12-04) a `main`-re ment (`1502abd`) → CI ✅ + Deploy ✅. Utána, szintén user-jóváhagyással: a box `.env`-be `RECORD_MM_REWARD=true` (mentés `/opt/edgecalc-backups/.env.bak-2026-12-04-b82`), `docker compose up -d --no-deps --force-recreate workers`; az első tick 20 piacot vett fel (`universeAt` 2026-12-04 20:04 UTC). Knob-írás nincs.

## B85 — lassú funding-carry F-Arb: historikus backtest (előregisztrálva) → PROMISING

- **Miért:** user-kérdés (funding-rate stratégia, matekmegoldasok.hu kalkulátor). Az F-Arb paper 29 pozíción +$0,25 funding, $200 → $192,98: átlag ~19 óra tartás mellett a ~0,29%-os kör megeszi a carry-t.
- **Előregisztráció** a futtatás előtt külön commitban (`sprints.md` B85): BTC+ETH, ≥ 14 nap tartás, belépés ha a várt carry ≥ 2 × kör, kilépés 3 napos negatív összegnél, 0,40% kör, 1,5 N tőke, PROMISING = ≥ 4%/év ÉS CI alsó > 0 ÉS legrosszabb év ≥ −2%, mindkét helyszínen.
- **Kód:** pure [`carry-backtest.mts`](../../packages/core/src/carry-backtest.mts) + [teszt](../../packages/core/src/carry-backtest.test.mts) (pozitív/negatív kontroll, előretekintés-tilalom, újrasúlyozás/likvidáció, verdikt-kontrollok) · [`scripts/backtest-funding-carry.mts`](../../scripts/backtest-funding-carry.mts) (Binance `fapi/v1/fundingRate`, spot `klines 1d`, HL `fundingHistory`; cache `.cache/funding-carry/`, git-ignored).
- **Eredmény:** A (Binance 2020-01 → 2026-11) 5,68%/év, CI [2,90%; 8,94%] · B (HL 2023-06 → 2026-11) 6,41%/év, CI [3,47%; 9,68%] · **PROMISING**. Diagnosztika: napi körforgás −77%/év; mindig bent 8,1% / 9,2%; 2025–26 ~0–4%/év. Részletek: [math/42](../math/42-funding-carry-backtest.md).
- **Kapu:** `tsc` exit 0 · **64/64** teszt · build zöld. Élő állapot nem változott (csak kutatási kód és doksi).

## B85b — lassú carry a paper F-Arb-ban (knob `frSlowCarry`, default OFF)

- Pure szabály [`@core/slow-carry.mts`](../../packages/core/src/slow-carry.mts) (a B85 `PREREG`-ből: csak BTC/ETH forward, 7 napos HL funding × 2 ≥ 0,80%, ≥ 14 nap tartás, kilépés negatív 3 napos összegnél, adat-kiesésnél tart) + [teszt](../../packages/core/src/slow-carry.test.mts) (pozitív/negatív kontroll, hiányos előzmény, előretekintés-tilalom, minimum-tartás).
- HL `fundingHistory` lekérés: [`slow-carry-data.mts`](../../services/worker/src/pillars/hyperliquid/funding-arb/slow-carry-data.mts) (soha nem dob). Bekötés az F-Arb tickbe: 1. és 3. kapu, életképesség, `ArbPosition.strategy = "slow-carry"`, saját kilépés (a knob későbbi állásától függetlenül). Új knob a `trader-settings.mts` SCHEMA-ban + env `FR_SLOW_CARRY`.
- Kapu: `tsc` exit 0 · **65/65** teszt · build zöld. Lokális paper-tick memóriában: BTC 14 napra várt 0,22%, ETH 0,33% < 0,80% → most nem nyit; SOL/XRP/AVAX szabály szerint kizárva.
- **Élesítés (user-jóváhagyással):** push `400aee9` → CI ✅ Deploy ✅; utána `frSlowCarry = 1` a `trader-settings` / `runtime-overrides-v1`-ben (20 → 21 override, a többi változatlan, `appendTrial` naplózva). A CLAUDE.md drift-referencia frissítve.
