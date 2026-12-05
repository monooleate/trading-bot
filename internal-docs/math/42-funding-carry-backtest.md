# 42 — Lassú funding-carry: historikus backtest (B85)

> Kód: [`packages/core/src/carry-backtest.mts`](../../packages/core/src/carry-backtest.mts) · [`scripts/backtest-funding-carry.mts`](../../scripts/backtest-funding-carry.mts) · feladat és előregisztráció: [sprints B85](../roadmap/sprints.md)

## 1. A kérdés

Az F-Arb paper (2026-09-03 → 11-22) 29 zárt pozíción **+$0,25** fundingot gyűjtött, miközben a bankroll **$200 → $192,98**: átlag ~19 óra tartás mellett a körös díj (~0,29%) megeszi a carry-t. Ez a díjszerkezet következménye, nem balszerencse: BTC ~11%/év fundingnál a díj ~10 nap tartás alatt térül meg. A kérdés, hogy egy **lassú**, csak BTC/ETH carry nyer-e. A funding-előzmény nyilvános, ezért ez forward-log nélkül, historikusan eldönthető.

## 2. A modell (előregisztrált, `PREREG`)

- **Pozíció:** N spot long + N perp short; a short láb eseményenként `+ráta × N`-t kap (negatív rátánál fizet). Tőke eszközönként **1,5 N** (2× perp-fedezet), akkor is, ha nincs pozíció; az álló tőke hozama 0.
- **Időzítés (nincs előretekintés):** napi döntés a 00:00 UTC határon (D); a jel a `t ≤ D` eseményeket olvassa, a nap pozíciója a `(D, D+1 nap]` eseményeit kapja.
- **Belépés:** trailing 7 napos összeg × 2 (= várt carry a 14 napos minimum tartásra) ≥ 2 × 0,40% → a gyakorlatban **~21%/év feletti trailing funding**.
- **Kilépés:** ≥ 14 nap után, ha a trailing 3 napos összeg < 0.
- **Költség:** 0,20%/oldal (spot taker + perp taker + bázis/csúszás) → 0,40% kör. Újrasúlyozás +25%-os záróárnál (0,20% × N), likvidáció +45%-os napi csúcsnál (−0,375 N).
- **Verdikt:** havi portfólió-hozamok (BTC+ETH egyenlő súly); évesített = havi átlag × 12; 90% CI körkörös blokk-bootstrappal (3 hónap, 10 000, seed 42). PROMISING = ≥ 4%/év ÉS CI alsó > 0 ÉS a legrosszabb év ≥ −2%, mindkét helyszínen.

## 3. Eredmény (2026-12-04, első és egyetlen futás)

| Helyszín | Ablak | Évesített nettó | 90% CI | Legrosszabb év | Piacon | Verdikt |
|---|---|---|---|---|---|---|
| A — Binance perp + spot | 2020-01 → 2026-11 | **5,68%** | [2,90%; 8,94%] | 0,00% (2026) | 30–36% | PROMISING |
| B — Hyperliquid perp + Binance spot | 2023-06 → 2026-11 | **6,41%** | [3,47%; 9,68%] | 0,10% (2026) | 38–55% | PROMISING |

**B85 összesített: PROMISING.** Likvidáció 0, újrasúlyozás A-n 7/18 (BTC/ETH), B-n 5/4.

Évenként:
- **A:** 2020: 11,3% · 2021: 20,5% · 2022: 0,0% · 2023: 0,9% · 2024: 6,1% · 2025: 0,5% · 2026: 0,0%.
- **B:** 2023: 6,2% · 2024: 12,1% · 2025: 4,1% · 2026: 0,1%.

### Diagnosztika (nem kapu)

| Változat | A évesített | B évesített |
|---|---|---|
| Maker-költség (0,10%/oldal) | 6,80% | 8,05% |
| Mindig bent (nincs szűrő) | **8,13%** | **9,20%** |
| „Bot-szerű" (1 napos tartás) | **−77,2%** | **−76,6%** |

## 4. Értelmezés — amit a verdikt nem mond

1. **A mechanizmus megerősítve:** az 1 napos körforgás ~−77%/év, vagyis a mostani F-Arb vesztesége szerkezeti. A lassú tartás a díjat ~10–20× ritkábban fizeti.
2. **A szűrő túl szigorú:** a mindig-bent változat mindkét helyszínen többet hoz, mint az előregisztrált szabály (8–9% vs 5,7–6,4%), és egyik évben sem volt negatív. A ~21%/év feletti belépési küszöb a legtöbb carry-napot kihagyja. Ezt **nem hangoljuk utólag**: egy „mindig bent" vagy alacsonyabb küszöbű szabály új próba (B85-2), a próbaszám már 1 → 2.
3. **Rezsimfüggés:** a hozam nagy része bikapiaci évekből jön (2020–21, 2024). 2025–26-ban a szabály ~0–4%/év, ami a pénzpiaci küszöb közelében van.
4. **Nem modellezett:** tőzsde- és partnerkockázat (FTX-típusú esemény), USDT-kockázat, kivonási és átutalási idő, az álló tőke hozama (a valóságban nem 0), adó. A bázis csak átlagos csúszásként szerepel.

## 5. Következő lépés

**B85b (kód kész 2026-12-04, `frSlowCarry` knob, default OFF):** a paper F-Arb átállítása a lassú szabályra egy default-OFF knob mögött (csak BTC/ETH, ≥ 14 nap tartás, a reverse/altcoin ág ki), hogy a valódi végrehajtás (töredékes kitöltés, csúszás) is mérhető legyen. Az élő út továbbra is B20-függő (Binance futures-jogosultság, operátor-döntés).

## 6. B85-2 — mindig-bent, out-of-sample (2026-12-05, 2. próba)

A §4/2 pontban látott „mindig bent" előnyt az A/B adaton már ismertük, ezért ott nem lehetett tesztelni. A B85-2 ugyanazt a szabályt (a `PREREG` költségeivel, `rule: "always"`) két **még nem nézett** helyszínen futtatta, előregisztrálva ([sprints B85-2](../roadmap/sprints.md)); kód: [`scripts/backtest-carry-oos.mts`](../../scripts/backtest-carry-oos.mts).

| Helyszín | Ablak | Évesített nettó | 90% CI | Legrosszabb év | Verdikt |
|---|---|---|---|---|---|
| C — Bybit USDT-perp + spot | 2020-11 → 2026-11 | **6,55%** | [4,18%; 9,59%] | 1,62% (2026) | PROMISING |
| D — Deribit perpetual + spot | 2020-01 → 2026-11 | **3,80%** | [1,83%; 5,95%] | **−2,78% (2022)** | MARGINAL |

**B85-2 összesített: MARGINAL** → a mindig-bent nem kerül a paperbe, a B85b szabály marad.

- A Deribit funding tartósan alacsonyabb (BTC ~48% kumulált 7 év alatt vs Bybit ~78% 6 év alatt); ott a 2022-es medvepiac negatív évet ad mindig-bent tartással.
- A B85 küszöbös szabály diagnosztikaként C-n 6,21%, D-n 2,93%, a legrosszabb éve ~0% mindkettőn: kevesebbet hoz, de a rossz évet kiszűri. Ez a B85b-t támogatja.
- Bybit ETH: 1 likvidáció (2021-es csúcs, −0,375 N). A 2×-es perp-fedezet ritkán, de megbukik egy +45%-os napi csúcson.

