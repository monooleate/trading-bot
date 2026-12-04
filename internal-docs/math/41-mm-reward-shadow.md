# 41 — Árnyék-árjegyzés a Polymarket likviditási jutalmára (B82)

> Kód: [`packages/core/src/mm-reward.mts`](../../packages/core/src/mm-reward.mts) · [`services/worker/src/recorders/mm-reward.mts`](../../services/worker/src/recorders/mm-reward.mts) · [`scripts/eval-mm-reward.ts`](../../scripts/eval-mm-reward.ts) · feladat és előregisztráció: [sprints B82](../roadmap/sprints.md)

## 1. A kérdés

A B73–B81 minden *jóslás*-alapú ága elbukott: a piaci ár hatékony, a maradék edge-et a spread és a díj viszi. A Polymarket viszont naponta **fizet** az álló, középárhoz közeli kétoldali megbízásokért ([liquidity rewards](https://docs.polymarket.com/market-makers/liquidity-rewards.md)). Ez szerkezeti bevétel, nem előrejelzés. Amit gondolkodással nem lehet eldönteni: a jutalom megmarad-e a kitöltések **adverse selection**-je és a készlet piaci kockázata után. Ezt méri a recorder, előre naplózva (a könyv múltja nem tölthető vissza).

A B77-től (math/40) különbözik: ott a maker egy crypto-*jóslást* vesz olcsóbban; itt nincs jóslás, csak idézés a középár körül.

## 2. A Polymarket jutalom-képlete (a docs szerint, 2026-12-04)

- Megbízás-pontszám: `S(v, s) = ((v − s) / v)²`, ahol `v` a piac `rewards_max_spread`-je (centben → árban /100), `s` a távolság a **méret-küszöbbel igazított** középártól.
- `Q_one` = vételi oldal pontszáma (YES bid + NO ask), `Q_two` = eladási oldal. A középár [0,10; 0,90] sávjában `Q_min = max(min(Q_one, Q_two), max(Q_one/c, Q_two/c))` — egyoldali idézés `1/c`-vel számít, `c = 3`; a sávon kívül `Q_min = min(Q_one, Q_two)` — kötelező a kétoldaliság.
- Percenkénti véletlen mintavétel, egy epoch = egy UTC nap; a maker része `Q_min / Σ Q_min`, szorozva a piac napi keretével (`rate_per_day`). Kifizetés éjfélkor UTC, $1 alatt nincs.
- Maker díj 0. Taker díj `C × feeRate × p × (1 − p)` (`feeRate` 0,01–0,05 kategóriánként).

## 3. A modell (minden paraméter előregisztrált)

- **Univerzum:** a top 20 jutalmas piac a napi keret szerint (`/rewards/markets/multi?order_by=rate_per_day&position=DESC`), 6 óránként frissítve, ≥ 48 óra a lejáratig.
- **Idézés:** YES-vétel `mid − d`, YES-eladás `mid + d`, `d = 0,5 v`, a tick-rácson a középártól EL kerekítve, sosem marketable. Méret `q = max(min_size, ⌈$100 / (bid + 1 − ask)⌉)`. Készlet-plafon `|pos| ≤ 2q`.
- **YES-ekvivalens könyvelés:** a NO-vétel `1 − a` áron ≡ YES-eladás `a` áron, így egy előjeles `pos` és egy `cash` írja le a készletet; érték = `cash + pos × mid`.
- **Jutalom:** tickenként (~3 perc) a *pihenő* idézésünk pontszáma az aktuális középárhoz mérve, a könyv többi része egyetlen versenytársként pontozva; jóváírás `rate × Q_mi / (Q_mi + Q_könyv) × min(Δt, 10 perc) / 1 nap`.
- **Kitöltés:** a `data-api.polymarket.com/v2/trades?condition=…` kötései YES-ekvivalensben; a bidünk kitöltődik egy **szigorúan alatta** történt kötésen (árprioritás: minket kötöttek volna előbb), vagy ha a tickkor a legjobb ask ≤ bid; az ask tükrözve. A kitöltés ára a mi árunk.
- **Kilépés:** az univerzumból kieső piac készlete taker áron zárul (szemközti legjobb ár + `0,05 × p × (1 − p)` díj); könyv nélküli (korán lezárult) piac a Gamma-feloldással (0/1) zárul.

### Miért konzervatív

| Tényező | Irány |
|---|---|
| A könyvet egy aggregált versenytársként pontozzuk: `Σ min(aᵢ, bᵢ) ≤ min(Σa, Σb)` | a versenytársak pontszáma felülbecsült → a mi részünk **alulbecsült** |
| Kitöltés csak az árunkon ÁT történt kötésre (az árszintünkön nem) | a jutalom-oldalon optimista lehet (kevesebb kitöltés = több álló méret), a kockázat-oldalon a megmaradó kitöltések épp a nagy, ellenünk menő mozgások → **adverse selection teljes súllyal** |
| Kilépés taker áron, a legmagasabb kategória-díjjal | a zárási költség **felülbecsült** |
| 10 percnél hosszabb rés nem kap jóváírást | kiesett mérés nem termel jutalmat |

**Nem fedett:** a mi megbízásaink nincsenek a könyvben, így a többi árjegyző reakciója és a sorbeli helyünk nem mérhető; 500-nál több kötés egy tick alatt egy piacon kimaradna; a Polymarket bármikor módosíthatja a jutalom-paramétereket.

## 4. Az eval és a döntés

[`eval-mm-reward.ts`](../../scripts/eval-mm-reward.ts): (piac, UTC nap) soronként jutalom, MTM-változás, kitöltések, lekötött tőke. A **független egység a piac**: piaconként az átlagos napi nettó hozam/$ (jutalom + MTM), majd átlag és 90% CI a piacok fölött; csak lezárt UTC napok számítanak.

- **PROMISING** = ≥ 14 nap ÉS ≥ 20 piac ÉS a CI alsó határa > 0 → jöhet a B82b (paper árjegyző pillér, default-OFF knob).
- Kevesebb adat → `INSUFFICIENT`; egyébként **FAIL** → az irány lezárva, paraméter-hangolás nincs (az új trial lenne).
- Élő árjegyzés B10-blokkolt.

Futtatás a boxon: `docker exec edgecalc-workers bun scripts/eval-mm-reward.ts [--json]`. A recorder kapcsolója: `RECORD_MM_REWARD=true` a box `.env`-ben (operátor).

## 5. Első élő minták (2026-12-04, lokálisan, memóriában)

- Felmérés a nyilvános API-ból: ≥ 7 478 jutalmas piac, ≥ $74 000/nap teljes keret (a lapozás 100 000 piacnál megállt); egy piac keretéből $285–1 000/nap.
- Egy pillanatkép-felső-becslés (a top-40-en a legjobb árhoz csatlakozva, $200/piac) ~$314/nap ~$8 200-on — ez **nem** a fenti konzervatív modell.
- A recorder két tickje 60 s közzel, a valódi API ellen: 20 piac, mind idézve, ~$3 300 lekötött tőke, a jutalom-ráta egy percre vetítve ~$49/nap, kitöltés nélkül. **Egyetlen perc, nem eredmény** — a döntés kizárólag a §4 szabálya szerint születik.
