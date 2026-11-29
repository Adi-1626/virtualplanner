# Method — Pune synthetic land use v1 (label `synthetic`)

Each step names its source. "ASSUMED" marks a rule chosen for the demo with no source behind it; "INFERRED" marks a reading
of a source that the source does not state. All numbers in the rules live in `ASSUME` at the top of
`scripts/build_synthetic_landuse.py` and are copied into `build_report.json`.

## 1. Inputs

- **Buildings**: the app's OSM index (`virtualplanner/backend/data/osm/osm_index.db`, Geofabrik western-zone extract of
  2026-11-02 02:51 IST, © OpenStreetMap contributors, ODbL). Ways and multipolygon relations tagged `building`; a building is kept
  when its centroid is in the box (293,803). Relations: outer minus inner rings.
- **Land use and POIs** (step 1, `extract_osm_landuse.py`, pyosmium, from the same `.pbf`): areas tagged landuse / amenity /
  office / shop / tourism / aeroway / leisure / healthcare / military (outer rings only; holes ignored, ASSUMED harmless for
  point-in-polygon of building centroids) and tagged nodes (amenity / office / shop / tourism / healthcare / craft /
  railway=station). 9,068 polygons (3,448 used for classes), 10,316 POIs (5,284 fall inside a building).
- **Zones**: CMP-2024 Annex 2.1/2.2 population and employment 2024 for 329 zones, with the points geocoded from zone names in
  `estimated/traffic-v1` (estimated; 308 geocoded, 10 interpolated, 11 not located).
- **CMP-2024 report** (local PDF, read with pdftotext only): HH size (Table 2-29 and text), WFPR 2024 (Table 2-68), PCTR
  (2-36), purpose split (2-37), trip length (2-38), mode share (2-55, 3-17), trip-end model (3-13), daily trips (3-3, 3-18),
  population 2011/2024/2034 (Table 11 / 2-66), employment (Table 12 / 2-69).
- Other: Metro DPR Phase-2 (occupancy), PMC DP traffic report 2011 (occupancy, PCU), IRC:106-1990 Table 1 (PCU), Census 2011
  PMC ward table (OpenCity), the project hourly vehicle profile, and web pages for employers (`sources.json`).

## 2. Building use class (first rule that applies)

1. `building` = shed / roof / garage / storage_tank / construction / … → `other`, no activity (no residents, no jobs).
2. Activity tags on the building (amenity / shop / office / tourism / healthcare / craft) → education, health, hotel, office-IT,
   commercial-retail or industrial.
3. `building` value: apartments / house / residential / … → residential; commercial / retail → commercial-retail; office →
   office-IT; industrial / warehouse → industrial; school / college / university → education; hospital → health; hotel →
   hotel; temple / train_station / public / … → other.
4. POIs inside the footprint: the most common POI class; a residential building with shop or office POIs → `mixed`.
5. Smallest containing polygon: amenity school / college / university or landuse education → education (school or college by
   tag / name); hospital → health; landuse commercial → office-IT if the name looks like an office park (IT, tech, business,
   park, tower, EON, WTC, …), else commercial-retail; retail / mall / marketplace → commercial-retail; industrial → industrial;
   residential / farmland / farmyard → residential; military / railway / religious / aerodrome / construction → other.
6. **ASSUMED default**: footprint < 1,500 m² → residential; ≥ 1,500 m² → mixed. 82% of buildings end here.
7. Employer footprints (section 5): an untagged default building ≥ 800 m² within the radius of an IT park or MIDC takes that
   class (427 buildings; ASSUMED).

Result: residential 275,942 · industrial 4,679 · commercial-retail 3,602 · other 3,342 · education 2,263 · mixed 2,123 ·
health 915 · office-IT 691 · hotel 246.

## 3. Floors, height, floor area

- `building:levels` (rounded) if present, else `height` / 3.2 m, else the **ASSUMED rule** by class and footprint:
  residential 1 (< 50 m²), 2 (< 120), 3 (< 300), 5 (< 700), 7 (< 1,500), 11 (larger: housing-society towers); office-IT 3 / 5 / 8
  (< 500 / < 2,000 / larger); commercial-retail 2 / 3 / 4 (< 200 / < 1,000 / larger); industrial 2 (< 500) else 1; education 2 / 4
  (< 500 / larger); health 3 / 6; hotel 4 / 8; mixed 3 / 5 / 8 (< 300 / < 1,000 / larger); other 1. No zone-density adjustment.
- Height = floors × 3.2 m unless OSM `height` is given (ASSUMED storey height).
- Gross floor area (GFA) = footprint × floors (ASSUMED full-footprint floors). Only 4,092 buildings have an OSM level or height.

## 4. Residents and jobs: prior, then reconciled to CMP-2024

- **Building → zone**: nearest CMP zone point (Voronoi). Zones whose points coincide (geocoder returned one place for several
  names) form a group (17 groups) and are allocated together, then split by each zone's share of population / employment.
  A building whose nearest zone point is outside the box (560 buildings) gets blank residents and jobs.
- **Residents prior** = GFA × residential share (residential 1.0, mixed 0.6, others 0) / 25 m² per person (ASSUMED).
- **Jobs prior** = GFA / m² per job (ASSUMED): office-IT 10, commercial-retail 25, industrial 50, education 40, health 30,
  hotel 60, mixed 40, residential 250 (home-based work, ground-floor shops, domestic work), other 200; inactive buildings 0.
- **Anchors**: an employer with a web capacity (section 5) puts it on its matched buildings first, by GFA, at most 1 job per 5 m²
  per building (ASSUMED) and at most 80% of the zone group's CMP employment (ASSUMED; 11 zone groups were capped).
- **Reconciliation**: in each in-box zone group, residents = CMP population × building prior / group prior sum; jobs = (CMP
  employment − anchored jobs) × building prior / group prior sum of the non-anchored buildings. Zone totals therefore equal
  CMP exactly (in-box: 9,070,224 residents, 4,278,639 jobs; 100% allocated to buildings).
- Households = residents / CMP HH size 2024 (PMC and cantonments 3.43, PCMC 3.41, rest of PMR 3.58 = study-area average).
- Flags: `residents_dense` when GFA per resident < 6 m² (7,648 buildings), `jobs_dense` when < 3 m² per job (225). These come
  from zones where CMP puts many people on few mapped buildings; they are left as computed, not trimmed.

**Jurisdiction (INFERRED from zone names and the CMP totals)**: zones 1–144 PMC (2017 limits), 145 / 146 / 211 cantonments,
147–208 PCMC, 209+ rest of PMR (this includes villages merged into PMC in 2017/2021, which is why the in-box PMC zones hold
41.6 lakh against CMP's 46.3 lakh).

## 5. Employers (`employers.csv`)

51 centres in the categories asked for. Location: OSM polygon(s) by id where one exists, else an approximate point (ASSUMED).
Capacity, in this order:

1. A figure from an official / company page, else press quoting an official or an association (`capacity_from_web = True`):
   - RGIP Hinjewadi: MIDC official 2,17,412 (May 2024, via Indian Express), split ASSUMED 34 / 40 / 26% for Phases 1 / 2 / 3.
     The Hinjawadi Industries Association says > 3,00,000.
   - EON Free Zone: 6.2 million sq ft (company) × ASSUMED 1 job / 100 sq ft × 85% occupancy = 52,700.
   - Magarpatta Cybercity: ~4 million sq ft (secondary site) × the same rule = 34,000.
   - Bhosari and Pimpri-Chinchwad MIDC: 3–4 lakh workers (association, press 2026) → 3,00,000 split ASSUMED 55 / 45%.
   - Hospitals: beds from each hospital's site (Sassoon 1,296 via RTI press; DMH 800; KEM 550; YCM 750) × ASSUMED 2.5 staff per
     bed; Ruby Hall and Jehangir: stated staff (≈1,800 each).
   - Airport: AAI 1,10,05,988 passengers FY2025-26 × ASSUMED 1,000 on-airport jobs per million annual passengers = 11,000.
2. Otherwise the synthetic jobs (after zone reconciliation) in the OSM buildings inside the polygon, or within a radius
   restricted to matching classes (IT park → office-IT / mixed / commercial-retail; MIDC → industrial / mixed / office-IT;
   hospital → health; education → education; market and mall → commercial-retail / mixed).
3. Blank when nothing matched (railway stations other than Pune Jn, Kumar Pacific Mall, Elpro City Square, Sinhgad Kondhwa).

Shift timings are ASSUMED by type (IT general 09:30–18:30 plus support shifts; industry three 8-hour shifts; hospitals three
shifts; colleges 08:00–17:00; wholesale market 04:00–14:00; malls 10:00–22:00). Chakan (lat ≈ 18.76) and Ranjangaon are outside
the box and only listed.

`synthetic_jobs_in_footprint` is the check: where it is far below the web figure (EON 12,774 vs 52,700; Magarpatta 6,178 vs
34,000) the CMP zone employment of the zone the park falls in is smaller than the web figure, and CMP wins.

## 6. Zone attributes (`zones_synthetic.csv`)

- residents, jobs: CMP-2024 exact; resident workers = residents × CMP WFPR 2024 (PMC 43%, PCMC 44%, cantonments 40%, rest 48%);
  resident students = residents × 22% (ASSUMED: about a third of the population is aged 5–24 and about two-thirds of them are
  enrolled; no source opened).
- Jobs by sector: the sum of building jobs by use class (office-IT → IT/office, commercial-retail → retail, …; mixed and other →
  `jobs_mixed_other`; residential → `jobs_in_residential_class_buildings`). Blank when the zone has no job-bearing building.
- School / college seats: education GFA / 6 m² (school) or 10 m² (college) per seat (ASSUMED). In-box seats 1.00 million vs 2.00
  million resident students: seats are a floor-area capacity, not enrolment.
- Retail floor area: commercial-retail GFA + 40% of mixed GFA (ASSUMED).

## 7. Trip rates (`trip_rates.json`)

- Per-capita trip rate (all modes incl. walk and cycle): PMC 1.30, PCMC 1.17, rest of PMR 1.47 (CMP Table 2-36, household survey
  2024); in-box population-weighted 1.253.
- Purpose split: CMP Table 2-37 PMC column (work 77.0%, education 16.6%, shopping 4.1%, social 0.8%, health 0.2%, tourism 0.1%,
  other 1.2%). NHB share: ASSUMED 8% (CMP gives none). Return trips ASSUMED to carry the outbound purpose. HBO = all but work and
  education.
- Productions per resident: HBW 0.887, HBE 0.191, HBO 0.074, NHB 0.100 (= 1.253 trips/resident). Per resident worker HBW 2.01;
  per resident student HBE 0.87 (below 2: the survey PCTR or the 22% student share is off; use per-resident rates).
- Attractions balanced to productions over the in-box totals: HBW 1.88 per job; HBE 1.73 per seat; HBO 0.145 per
  retail / service / mixed job (70%) + 0.022 per resident (30%, ASSUMED split); NHB 0.212 per job.
- The CMP-2024 trip-end model is reproduced as published (peak hour; urban P = 413.389 + 0.105·Pop, A = 402.005 + 0.241·Emp).
- Mode shares: CMP Table 2-55 for PMC / PCMC / study area (two-wheeler, car, auto/IPT, bus incl. company bus, metro, walk, cycle),
  observed motorised shares (Table 3-17), and a 2026 adjustment with metro at 1.8% (Maha-Metro daily rides 2.2–2.4 lakh in
  Aug–Nov 2026 against ~1.3 crore person trips; ASSUMED to come 50% from bus, 30% from auto, 20% from two-wheeler).
- Occupancy: Metro DPR 2021 screen-line peak values (2W 1.51, car 2.47, auto 2.97, bus 25.99; recommended) plus the cordon and the
  2008 whole-day values.
- PCU: IRC:106-1990 Table 1 both columns (checked in the archive.org text, 2026-11-25), the PMC DP 2011 adopted set, and a
  recommended set equal to the app's "column per class by default mix" plus cycle 0.5.
- Hourly departure profiles by purpose (HBW, HBW from home / to home, HBE, HBO, NHB): **ASSUMED shapes** (no Pune source gives
  them), set so that the person-trip mix peaks 09:00–10:00 and 18:00–20:00. Check: correlation with the project's all-vehicle
  hourly profile 0.85; peak-hour share of the mix 13.8% (CMP reports a 9.6% peak-hour factor for traffic, so the AM peak in the
  assumed profiles is sharper than CMP's).

## 8. Known gaps (unknown stays unknown)

- No TAZ boundaries; zone points are geocoded estimates (some clearly wrong: five zones share one point near Lohegaon).
- OSM coverage is uneven: 16.8% of residents and 6.8% of jobs sit on buildings flagged dense (`residents_dense` / `jobs_dense`), which shows where.
- No source for: building-level floors (98.6% by rule), use of untagged buildings (82% by default), purpose-wise departure
  times, NHB share, student share, staff at stations, malls and most colleges, office floor areas other than EON and Magarpatta.
- CMP numbers disagree with each other (PCTR × population ≈ 1.3 crore trips vs 1.08 crore daily trips in Table 3-18; purpose
  split looks like motorised trips) — both are kept and cited, nothing reconciled.
- Web employer figures are often association or press claims (Hinjewadi 2.2–5 lakh, Bhosari 3–7 lakh). They are used only
  as anchors under the CMP zone totals.
