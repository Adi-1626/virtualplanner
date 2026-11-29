# Method — Pune synthetic 4-step demand v1 (label `synthetic`)

"ASSUMED" marks a rule chosen for the demo with no source behind it. Every number lives in `P` at the top of
`scripts/build_demand.py`; results are in `report/build_report_v1.json`.

## 1. Zones and trip ends (trip generation)

- **Model zones**: the 272 in-box CMP-2024 zones as grouped by `landuse-v1` (17 groups of zones share one geocoded point and
  are one model zone) = 253 internal zones, plus the 46 out-of-box CMP zones with population or employment as external zones
  (11 of the 57 have neither). Internal zone centroid = activity-weighted (residents + jobs) mean of its buildings; external
  zones sit at their CMP point.
- **Productions per resident** (daily person trips, all modes): per-capita trip rate by jurisdiction (CMP-2024 Table 2-36:
  PMC and cantonments 1.30, PCMC 1.17, rest of PMR 1.47) × (1 − NHB 8 %, ASSUMED, trip_rates.json) × purpose share (CMP-2024
  Table 2-37 PMC column: work 77.0 %, education 16.6 %, other 6.4 %). Return trips carry the outbound purpose (ASSUMED).
- **Attraction weights**: HBW jobs; HBE school + college seats; HBO 70 % retail/service jobs (commercial-retail, mixed,
  other and residential-class buildings) + 30 % residents (ASSUMED, trip_rates.json); NHB productions = attractions ∝ jobs,
  total = 8 % of all trips.
- Building level: the same weights per building (`trip_ends.csv.gz`), so a study area's share of a zone's trip ends is the
  sum over its buildings.
- **Freight** (LCV + truck, vehicle trips): P = A ∝ 0.8 × industrial jobs + 0.2 × all jobs (ASSUMED); total such that
  trucks are 2.1 % of motor vehicle trips (the app's vehicle mix, Gunjan Chowk classified counts, Thakur et al. 2017).

## 2. Impedance

- Main-road skeleton from the app's OSM index (motorway, trunk, primary, secondary, tertiary and their links; oneway, -1,
  roundabouts and motorways one-way), junctions kept plus a shape point at least every 400 m; largest strongly connected
  component (17,303 nodes, 30,870 links).
- Peak running speeds (ASSUMED): motorway 45, trunk 28, primary 22, secondary 20, tertiary 18 km/h, links 15–30 km/h; set
  near the 09:00 corridor speeds (Google 18.0 km/h on 28 corridors, TomTom 16.8 km/h, VALIDATION_P13.md) and CMP-2024's
  25 km/h average network speed (Table 3-18). No congestion feedback (a free-running skim).
- Zone connectors: the 3 nearest skeleton nodes, 1.3 × straight distance at 15 km/h (ASSUMED). Intrazonal time and distance
  = half of those to the nearest other zone (ASSUMED, a common rule). All 299² pairs are reachable.

## 3. Distribution

- Gravity with gamma deterrence `F(t) = t^α exp(β t)`, t = time in minutes (min 0.5): the form and α = −1.07986 of the
  calibrated Pune gravity model in the PMC DP traffic & transportation report 2011, §7.5 (two-wheeler-owning group, the
  largest; car −2.09557, no vehicle −0.897392).
- Doubly constrained (Furness to 1e-9) for HBW, HBO, NHB and freight; **education production-constrained**: the synthetic
  seats are floor-area capacities, not enrolment (landuse-v1 README), and holding them forced a 5.4 km mean school trip at
  any β (ASSUMED choice).
- **β per purpose fitted by bisection to a target mean trip length.** CMP-2024 publishes trip length by mode (Table 2-38) and
  overall (all modes 5.38 km, study area; motorised 5.94), not by purpose (checked: CMP-2024 Tables 2-37/2-38/3-17/3-18,
  Metro DPR 2024 Table 3-53, PCMC–Nigdi DPR Table 46). Purpose ratios ASSUMED HBW 1.25, HBE 0.60, HBO 0.75, NHB 0.90,
  normalised so the trip-weighted mean is 5.38 km → targets HBW 6.15, HBE 2.95, HBO 3.69, NHB 4.43 km; freight 10 km
  (ASSUMED). Fitted β: HBW −0.1301, HBE −0.2485, HBO −0.4706, NHB −0.0837, freight −0.0200 (per minute).
- Result: intrazonal shares HBW 31 %, HBE 42 %, HBO 57 %, NHB 39 %.

## 4. Mode split, occupancy, PCU

- P(mode | trip length d, jurisdiction of the production zone) ∝ w_m · f_m(d), f_m an Erlang-2 trip-length density with the
  CMP-2024 Table 2-38 mean length of the mode in that jurisdiction (the Erlang-2 shape is the one AreaDemand.ts already
  assumes). w_m fitted (IPF) so each jurisdiction's totals equal its target shares: CMP-2024 Table 2-55 with the 2026 metro
  adjustment of trip_rates.json (PMC, cantonments, PCMC) and the CMP study-area shares (rest of PMR). Walk, cycle and metro
  are not road vehicles.
- Vehicles = person trips / occupancy (Metro DPR 2A/2B Table 3-24, screen lines, peak: two-wheeler 1.51, car 2.47, auto 2.97,
  bus 26). Auto empty legs and bus routes are not modelled (bus = passenger trips / occupancy).
- PCU (IRC:106-1990 Table 1, the app's set): two-wheeler 0.75, car 1.0, auto 2.0, bus 2.2, truck 2.2.
- Check: modelled mean lengths by mode are shorter than CMP's in PMC/PCMC (two-wheeler 4.6–4.8 vs 6.35–8.16 km) and longer
  in the fringe; the overall motorised mean is 7.11 km (CMP 5.94–6.79, DPR 7.40).

## 5. Time of day (directional)

- Each purpose has an outbound (production → attraction, e.g. home → work) and a return profile. HBW: trip_rates.json
  `HBW_from_home` / `HBW_to_home`; HBE and HBO: the one published-shape profile split by a logistic around the turning point
  where half the day's departures are outbound (ASSUMED); NHB and freight: the same profile both ways.
- These ASSUMED shapes put 14 % of the day's vehicles in 09:00–10:00, against 7.5 % in the project's all-vehicle hourly
  profile (pune_hourly_profile_v1, compiled from the Mendeley 2023 CCTV counts) and CMP-2024's 9.6 % peak-hour factor. So
  the shapes are **fitted by IPF** (hour × purpose-direction): every hour's vehicle total equals the measured profile, every
  purpose-direction keeps its daily trips, and the seed's directional pattern (homes → jobs in the morning, back in the
  evening) is kept as far as the profile allows. Night hours then carry mostly work-purpose trips (the profile's night
  traffic has to be someone's).
- Hourly OD = daily OD × 0.5 × outbound share (P→A) and × 0.5 × return share (A→P), per purpose and vehicle kind. All 24 hours.

## 6. The asset and the app

The asset holds the OD exactly in factored form (a_i, b_j per purpose + the time matrix), so the browser rebuilds any cell;
the TypeScript port (`frontend/src/engine/demand/syntheticDemand.ts`) reproduces the build's hourly city totals to 1e-4
(hourly shares are stored to 6 decimals). Study-area cut: docs/urbanos/DEMAND_P14.md.

## 7. Calibration hooks

Two demand parameters may be tuned, on the CALIBRATION records of the p13 project check only: an overall scale on the area
trips and a multiplier on every β (the app re-balances the gravity in TypeScript, `rebalance`). Results: DEMAND_P14.md.

## 8. Known gaps (unknown stays unknown)

- Built on synthetic land use; zone points are geocoded estimates; no TAZ polygons.
- No source for: purpose trip lengths, purpose departure times, NHB share, freight generation and length; Pune has no
  published OD matrix that could check the distribution.
- The impedance has no congestion feedback; peak spreading is imposed through the measured vehicle profile, not modelled.
- Through traffic of national highways that neither starts nor ends in a CMP zone (external–external) is not included.
- Auto-rickshaw empty running, bus routes, school buses and company buses are not modelled as vehicles of their own.
