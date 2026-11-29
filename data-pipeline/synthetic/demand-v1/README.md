# Pune SYNTHETIC 4-step demand, v1 — label `synthetic` (demo only, not measured, not for decisions)

Built 2026-11-25 (IST) for UrbanOS p14 (branch `p14-demand`, docs/urbanos/DEMAND_P14.md). A land-use based 4-step
travel-demand model run on the synthetic land use in `../landuse-v1` (293,803 OSM buildings with residents and jobs
reconciled to the CMP-2024 zone totals). **Everything here is labelled `synthetic`** and kept apart from the official
(`urbanos-data/raw`, `derived`) and estimated (`urbanos-data/estimated`) data. Nothing in `backend/twincity.db` is touched.

Method and every assumption: `method.md`. Inputs and output hashes: `sources.json`. Build numbers: `report/build_report_v1.json`.

## Files (`out/`)

| file | what |
|---|---|
| `pune_synthetic_demand_v1.json` (1.09 MB, 0.69 MB gzipped) | the asset the app loads (`/api/synthetic-demand/pune_synthetic_demand_v1`): 299 zones, peak network time and distance between zones, the gravity OD in factored form `T_ij = a_i b_j t_ij^alpha exp(beta t_ij)` (exact; daily person trips per purpose, trucks for freight), productions / attractions, mode-split parameters, occupancy, PCU, hourly outbound / return shares per purpose, the main-road skeleton (17,303 nodes, 30,870 links) with zone connectors |
| `trip_ends.csv.gz` (291,678 rows) | building trip-end weights: lon, lat, zone index, residents, jobs, service jobs, seats, industrial jobs (`/api/synthetic-demand/{id}/trip-ends?bbox`) |
| `od_daily_{HBW,HBE,HBO,NHB}.csv.gz` | the full daily person-trip OD per purpose (cells >= 0.5 trips), for inspection |
| `parity_fixture.json` | sample cells and hourly city totals the app's TypeScript port must reproduce (`SyntheticDemandP14.test.ts`) |
| `impedance.npz` | cached zone-to-zone time / distance (rebuilt without `--reuse-impedance`) |

## City totals (2024 base, weekday)

| | value |
|---|---|
| zones | 299 (253 in-box CMP zone groups with buildings, 46 out-of-box CMP zones as external zones) |
| person trips / day (all modes) | HBW 9,274,628 · HBE 1,999,465 · HBO 770,878 · NHB 1,047,389 = 13.09 million |
| person trips by mode | walk 3.52 M · cycle 0.08 M · two-wheeler 4.69 M · auto 1.98 M · car 1.45 M · bus 1.17 M · metro 0.20 M |
| road vehicle trips / day | two-wheeler 3,099,226 · car 584,957 · auto 667,106 · bus 43,987 · truck/LCV 94,281 = 4.49 M |
| mean trip length | all modes 5.38 km (CMP-2024 5.38, the target) · motorised 7.11 km (CMP-2024 5.94 study area / 6.79 PMC; Metro DPR 2024 7.40) |
| vehicles 09:00–10:00 / 23:00–24:00 | 335,056 / 64,156 (7.5 % / 1.4 % of the day: the project's measured all-vehicle profile) |

Check against CMP-2024 Table 3-3 (internal daily trips by mode, 2024): two-wheeler 5.02 M, car 1.74 M, IPT 2.17 M, PT
1.46 M person trips; the model's 4.69 / 1.45 / 1.98 / 1.37 M are of the same order (not fitted to them).

## Reproduce (about 1 minute on 2 CPUs)

```
# from the repo root, with URBANOS_DATA set (see data-pipeline/README.md); outputs go to $URBANOS_DATA/synthetic/demand-v1
python3 data-pipeline/synthetic/demand-v1/scripts/build_demand.py          # numpy only; reads ../landuse-v1 and the OSM index
# tuning variants (calibration only): --beta-mult 0.8 --tag v1_b080 (the app re-balances in TypeScript instead)
```
Then copy nothing: the backend reads `out/` from `URBANOS_DATA_DIR/synthetic/demand-v1/out` (override:
`URBANOS_SYNTHETIC_DEMAND_DIR`). A fresh clone without this folder simply has no synthetic demand (the setting says so).

## Read before using

- It is a demo built on synthetic land use (82 % of building uses and 98.6 % of floor counts are rules) and on assumed
  shapes where no Pune source exists (purpose trip lengths, hourly purpose shapes, freight). It is **not** an OD survey.
- Zones are CMP-2024 zones placed at geocoded points (Voronoi cells), not TAZ polygons.
- The impedance is peak free-running time on main roads at assumed speeds, not a congested skim (no feedback loop).
- See method.md §8 for every known gap.
