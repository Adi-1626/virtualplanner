# Method and assumptions — pune_estimated_traffic_v1 (estimated, project-level, not for decisions)

Allowed by the user on 2026-11-24: "doesn't need to be accurate in number, a rough estimation will work for now; if we
launch we will get real data". Scope change 2026-11-24 18:10: the simulation must work anywhere in Pune, so the dataset is a
generic per-road estimation model; real counts are anchors and checks, not the goal.

## 1. Road network
- OSM ways from the project's local index (`virtualplanner/backend/data/osm/osm_index.db`, Geofabrik western-zone,
  2026-11-02), read-only. Drivable: motorway, trunk, primary, secondary, tertiary, their links, unclassified, road,
  residential, living_street, service (parking aisles and drive-throughs excluded; `area=yes` excluded).
- Domain: middle vertex in lon 73.68–74.06, lat 18.40–18.72 (PMC incl. merged villages, PCMC, cantonments, fringe).
  **ASSUMPTION**: no PCMC boundary polygon is in the project, so "PMC/PCMC" is this box; PMC membership is tagged from the
  2017 admin-ward polygons only.
- Lanes and one-way: exactly the app importer's rules (`EditingEngine.ts`), so the app and the table agree.

## 2. Activity density (land use)
- CMP-2024 Annexure 2.1/2.2: 329 zones, population 2024 (1,03,78,004) and employment 2024 (45,68,932).
- No TAZ boundaries are public, so each zone is a **point** from its name: OSM Nominatim (zones 1–76; then the service
  rate-limited this machine, HTTP 629) and Photon (komoot, OSM-based) for the rest, with a second pass that drops landmark
  words. 308 geocoded. Zones ≤ 208 (PMC/PCMC) placed > 22 km from the CBD were rejected as same-named villages elsewhere
  (zones 11, 74, 174, 189). 10 PMC/PCMC zones not located are **interpolated** between the nearest located lower- and
  higher-numbered zones (**INFERRED**: CMP zones are numbered by area, consecutive numbers are neighbours). 11 rural PMR
  zones not located are left out (outside the domain). Locations are estimates (`zones.csv: locate_method`).
- Activity = Σ (pop + emp) × Gaussian kernel (σ = 1.5 km, **ASSUMPTION**), per km², on a 0.005° grid (~0.53 km; 110 × 90
  cells). Reference A_REF = 24,434 /km² (median over primary/secondary ways west of 73.95); floor 500 /km².
- Zone → ward: each zone point is assigned to the 2017 PMC admin ward it falls in (`wards_from_zones.csv`): rough,
  estimated.

## 3. Daily volume model (motor vehicles, 2026 weekday)
For a cross-section with `lanes_x` lanes (one-way ways count double, i.e. a dual carriageway):

ln V = μ_group + b_lanes · ln(lanes_x / ref_lanes_group) + b_act · ln(A / A_REF) + b_dist · (d_CBD − 5 km) + b_river · river_bridge

A way's volume is V (two-way way) or V/2 (one-way way); `*_link` ways × 0.25 (**ASSUMPTION**). ref_lanes: trunk/primary 4,
others 2.

Priors (2026 daily at ref lanes; **ASSUMPTIONS**, order of magnitude from the Pune counts and Indian practice; replaced by
the fit where anchors exist): trunk 90,000; primary 60,000; secondary 35,000; tertiary 15,000; unclassified 6,000;
residential 1,500; living street 500; service 400. Slopes: b_lanes 0.6 ± 0.3, b_act 0.25 ± 0.2, b_dist −0.02 ± 0.03 /km,
b_river 0.3 ± 0.4. Fitted (Gauss-Newton on ln, priors as pseudo-observations, anchor ln-sd 0.35):

| parameter | fitted | as daily at ref lanes |
|---|---|---|
| μ_trunk | 11.488 | 97,700 |
| μ_primary | 11.680 | 118,400 |
| μ_secondary | 11.061 | 63,700 |
| μ_tertiary | 10.589 | 39,800 |
| b_lanes | 0.604 | |
| b_act | 0.005 | activity explains almost nothing beyond road type and lanes in these anchors |
| b_dist | −0.0084 /km | |
| b_river | 0.788 | river bridges carry ×2.2 a same-class road (they are chokepoints) |

Unclassified / residential / living street / service have no anchor: they keep the prior (×lanes, activity, distance).

## 4. Anchors and the split
Counts converted to 2026 weekday daily motor vehicles (`anchors.csv: basis` per row):
- DPR Metro Ph-2 2021 (UMTC videographic, Nov–Dec 2021): total minus NMT; 16-h (06–22) counts ÷ 0.918 (the project
  profile's 16-h share); × 1.045^5.
- CMP-2018 observed (16 h): × 0.98 motorised (**ASSUMPTION**, NMT not given per site), ÷ 0.918, × 1.045^8.
- Swargate–Katraj DPR 2022 peak hour (survey date not stated): median peak of 4 Satara Road mid-blocks ÷ 0.078 (profile
  peak share) × 1.045^4.
- CMP-2024 Table 2-45 totals are **not** used: 45/51 are CMP-2018 counts factored ×1.26–1.35, the other 8 are 8-h totals.
- Growth: 4.5%/yr all classes (user instruction "~4–5%/yr, state growth"; CMP-2024 factors imply 4–5%/yr). Note the 2021
  counts were taken in the post-Covid recovery; some are below their 2018 counts.
- Mapping to OSM: bridges by explicit way ids (names on the OSM ways); roads by name pattern within a radius
  (`match_method`). PMC Bhavan Bridge = Jayantrao Tilak Bridge is **INFERRED**. Prediction: sum over carriageways of the
  median way (bridges); median cross-section (named roads).
- **Split fixed before the fit**: p9 hold-out sites stay hold-out (Mhatre, Sambhaji, Yerwada, PMC Bhavan/Tilak); p9
  calibration sites stay calibration (Shivaji, Shinde, Sangam 1/2, Firodia/Sancheti, Rajaram, S.M. Joshi); the rest are
  hold-out when the first hex digit of sha1(id) is 0–4. Result: 31 calibration, 14 hold-out, 2 news checks.
- Calibration anchors scale their own ways to the count (`wayOverrides`, 160 ways); hold-out ways are never scaled.
- News figures (Sinhagad Road 1.5 lakh/day, TOI 2025; Bajirao Road 1 lakh/day, IE 2026) are checks only.

## 5. Hour, direction, class
- Hour: the project profile `pune_hourly_profile_v1` (Gunjan Chowk 2017 + Mendeley 2023 measured 08–19, TomTom 2025
  fill), weekday; peak share 7.8%, AM peak 09:00, PM peak 19:00 — consistent with Indian CMP peak shares (6–10%) and
  CCTV evidence of a 08:30–10:30 morning peak.
- Class shares (of all vehicles): primary/secondary = mean of 25 DPR-2021 urban screen-line/mid-block counts (2W 63.1%,
  car 20.5%, auto 11.3%, bus 1.4%, LCV 1.8%, HCV 0.6%, cycle 1.35%); trunk = mean of DPR-2021 highway/cordon counts (2W 42.9%,
  car 36.5%, auto 5.3%, bus 2.7%, LCV 5.6%, HCV 6.9%, cycle 0.2%). DPR "Goods + Others" split LCV/HCV 75/25 in the city, 45/55
  on trunk (**ASSUMPTION**). Tertiary/unclassified: arterial +3 pp 2W, −2 pp car, half bus and HCV (**ASSUMPTION**).
  Residential/living/service: 2W 70, car 16, auto 9, bus 0.2, LCV 2, HCV 0.3, cycle 2.5% (**ASSUMPTION**, no Pune count).
- Class hourly profiles: 2W/car/auto/cycle = base; bus ∝ base^0.5 from 05 to 22 (else ~0); LCV ∝ base^0.7; HCV in the city
  1.0 at 23–05, 0.7 at 06 and 22, 0.15 at 07–21 (Pune order of Feb 2025: >10-wheel vehicles barred 07–22 Mon–Sat; PCMC
  similar; residual daytime HCV 0.15 is an **ASSUMPTION**); HCV on trunk (NH48 bypass exempt) ∝ 0.6 + 0.4·base/max.
- Direction (two-way ways): inbound (toward the old city) share = 0.5 + |r| · δ(h), δ = +0.06 at 07–11, −0.06 at 17–21,
  0 otherwise; r = cosine between the way and the radial from the CBD, damped within 1 km of it. ±6 pp is within the
  52:48–56:44 splits reported by Indian CMPs (**ASSUMPTION** for the exact value and its CBD focus; employment centres such
  as Hinjewadi / Kharadi are not separate attractors).

## 6. Use in the app (study-area edge flows) — tried, NOT used
- The app port (`frontend/src/engine/simulation/EstimatedTraffic.ts`) computes any road's estimate from this model; the
  test checks it against fixtures written by this script.
- A study area's main-road edge flow = estimated directional flow at 09:00 (AM) / 19:00 (PM) × **areaEdgeScale 0.51**.
  The app's areas hold no land use in central Pune, so every edge vehicle is driven across the area; at the full estimate
  the 2 km validation areas carried 1.9× the calibration targets. 0.51 was fitted on the 6 app **calibration** crossings
  only (grid search on mean GEH, estimated-2026 basis); hold-out crossings were not used. Local streets keep no through
  traffic (as before).
- Result (docs/urbanos/TRAFFIC_ESTIMATED_P10.md §5 on branch p10-estimated): worse than the class-typical flows on the
  hold-out sites (counts: 0/8 vs 1/8 within GEH 5, mean GEH 36.9 vs 32.8, river screen line +51.5% vs −26.2%; estimated
  volumes: hold-out mean GEH 38.0 vs 38.7). So the app loads the dataset but does not use it for edge flows
  (`useEstimatedTraffic = false`).

## 7. Known limits
- Rough: hold-out median error ~27% on daily volume; single roads can be off by 2×.
- Zone points are geocoded names; no TAZ polygons; activity barely affects the fit (b_act ≈ 0).
- No network effect: parallel roads do not share a corridor; a new road gets the estimate of its type and place.
- Rivers in PCMC (Pavana, Indrayani) are not in the river file: PCMC bridges get no river term.
- Growth rate, NMT share of CMP-2018 counts, goods split, local-street volumes, HCV daytime residual, direction tilt and
  Bhide redistribution are assumptions.
- Weekday only (the app's weekend factor applies on top).
