# Pune city-wide ESTIMATED traffic, v1 — `estimated (project-level, not for decisions)`

Built 2026-11-24 by `scripts/build_estimated_traffic.py` (pure Python, ~25 s; run from this folder). **Every value here is an
estimate.** Real counts are used only as anchors (calibration split) and checks (hold-out split, news). This dataset is kept
apart from the official / measured datasets in `urbanos-data/raw/traffic-p10/` and `backend/data/observed_*`; nothing here is
written into them. How it was made, and every assumption: `method.md`. Sources: `sources.json`.

Coverage: every drivable OSM way (motorway … service, links included; parking aisles excluded) whose middle point lies in
lon 73.68–74.06, lat 18.40–18.72, i.e. PMC including the merged villages, PCMC, the cantonments and the fringe:
**93,421 ways** (trunk 1,383 · primary 2,148 · secondary 1,462 · tertiary 3,154 · unclassified 556 · residential 52,167 ·
living street 1,236 · service 31,313). Base year 2026, typical weekday.

## Files

| file | rows | what |
|---|---|---|
| `segments.csv` | 93,421 | one row per OSM way: inputs, daily volume, directional split, 09:00 / 19:00 peaks, class shares, status, basis |
| `hourly_major_roads.csv.gz` | 844,368 | hour (00–23) × direction × class for every trunk / primary / secondary way (links excluded) |
| `sites_hourly.csv` | 16,128 | the same long form for the named sites: 17 PMC river crossings (CMP-2024 Table 2-45 #35–51) + Z-Bridge, 11 rail crossings, main arterials (Katraj Chowk, Satara Rd, Sinhagad Rd, JM Rd, University Rd, Nagar Rd, SB Rd, Tilak Rd, Karve/Paud via segments, …) |
| `anchors.csv` | 47 | the real counts used: raw value, conversion to 2026 daily, OSM ways matched, split, prior vs fitted model, error and peak-hour GEH |
| `zones.csv` | 329 | CMP-2024 zones: population and employment 2024, point (geocoded / interpolated), PMC admin ward 2017 |
| `wards_from_zones.csv` | 17 | rough zone → ward aggregation (15 PMC admin wards 2017, PCMC + rest, PMR outside) |
| `profiles.csv` | 24 | hourly shares: all-vehicle base, bus, LCV, HCV (city / trunk), and the inbound-share tilt |
| `pune_estimated_traffic_v1.model.json` | — | the compact model the app uses (parameters, 0.005° activity grid, shares, per-way anchors, rules); same numbers as `segments.csv` (fixtures checked by the app's test) |
| `build_report.json` | — | row counts, fitted parameters, fit summary, matched sites |
| `sources.json` | — | every source with URL / local path and what it was used for; sha256 of each output |
| `cache/zone_geocode.json` | 329 | geocoder answers for the zone names |
| `scripts/` | — | `geocode_zones.py`, `geocode_zones_pass2.py` (zone points), `build_estimated_traffic.py` (everything else) |

## Schema

`segments.csv`

| column | meaning |
|---|---|
| `osm_way_id`, `name`, `highway` | OSM way (index of 2026-11-02) |
| `group` | model road group (motorway → trunk; `*_link` → parent) |
| `app_road_class` | the app's class (highway / arterial / collector / local) |
| `lanes_total`, `oneway` | lanes and one-way exactly as the app's OSM importer derives them |
| `length_m`, `mid_lon`, `mid_lat` | geometry (middle vertex) |
| `pmc_admin_ward_2017` | PMC admin ward containing the middle point (blank outside PMC's 2017 wards) |
| `nearest_zone_no` | nearest CMP-2024 zone point (zones ≤ 208) |
| `activity_per_km2` | population + employment 2024 per km², Gaussian kernel σ 1.5 km over zone points (grid cell value) |
| `dist_cbd_km` | distance to the old city (Shaniwar Wada, 73.8567, 18.5196) |
| `river_bridge` | OSM bridge with a point inside a PMC river polygon |
| `status` | `open`, `two-wheelers only (…)`, `closed from 2026-11-17 23:00 IST (…)` |
| `daily_motor_2026` | weekday motor vehicles per day (one-way way: its one direction; two-way: both) |
| `daily_all_incl_cycle_2026` | the same plus cycles |
| `daily_fwd`, `daily_bwd` | all vehicles by direction (fwd = OSM node order) |
| `am_peak_0900_fwd/bwd`, `pm_peak_1900_fwd/bwd` | motor vehicles in 09:00–10:00 and 19:00–20:00 by direction |
| `share_2W … share_cycle` | class shares of all vehicles (2W, car, auto, bus, LCV, HCV, cycle) |
| `basis` | `model`, `anchored to <anchor> (calibration count)`, `closed`, rule text; Bhide redistribution noted |
| `label` | always `estimated` |

Long files (`hourly_major_roads.csv.gz`, `sites_hourly.csv`): `osm_way_id, hour, direction (fwd/bwd), class, vehicles`
(vehicles in that clock hour; one-way ways have only their travel direction). Totals over hours × directions × classes equal
`daily_all_incl_cycle_2026` (the class profiles are each normalised to 1).

## Rules in force (2026-11-24)

- **Baba Bhide Bridge** (way 53759174): 0 from 2026-11-17 23:00 IST (Pune Traffic Police note, 17/11/2026). Its estimated
  pre-closure volume is moved (ASSUMPTION): half its two-wheelers to Z-Bridge, the rest to Sambhaji (60%) and Shinde (40%).
- **Z-Bridge** (Kakasaheb Gadgil, way 53759030): two-wheelers only; anchored on the CMP-2018 count (18,942 / 16 h) grown to
  2026, plus the Bhide two-wheelers: 78,675 motor vehicles/day, 97% 2W, 3% cycles.

## Quality (rough)

Daily volume against counts (2026-converted), log-linear fit with priors:

| split | n | median abs error | within 25% | peak-hour GEH < 5 | mean peak GEH |
|---|---|---|---|---|---|
| calibration, prior (before fit) | 31 | 43.1% | 7 | 2 | 48.8 |
| calibration, fitted | 31 | 25.2% | 15 | 4 | 27.0 |
| **hold-out, prior** | 14 | 56.0% | 2 | 1 | 60.4 |
| **hold-out, fitted** | 14 | **26.7%** | 7 | 2 | 31.6 |
| news checks, fitted | 2 | 3.4% | 2 | 1 | 3.5 |

Roads at a calibration count are scaled to it (`basis = anchored…`); hold-out roads never are, so the hold-out stays
independent. Expect ±25–50% on any one road; local streets and service roads have no Pune count at all (priors only).

In the app (branch p10-estimated) the dataset is loaded and served, but NOT used for study-area edge flows: it did worse on
the hold-out sites (docs/urbanos/TRAFFIC_ESTIMATED_P10.md §5).
