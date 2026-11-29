# Data sourcing and synthetic data: how data is searched, collected, estimated and synthesised

Written 2026-11-29 (IST) for Claude Code and any developer taking over. Docs only: nothing here changes code or data.

Every statement below comes from a repo doc, a script, or a manifest/README in `urbanos-data/`. The source is named in
brackets. Where nothing in the files confirms a point, it says **UNVERIFIED**. Numbers are copied from the files and were
not re-run for this doc.

Read with: [DEVELOPER_HANDBOOK.md](DEVELOPER_HANDBOOK.md) §2–3 (every app dataset, the official-only updater),
[DATA_CATALOGUE.md](DATA_CATALOGUE.md), [MISSING_DATA_AND_COLLECTION_PLAN.md](MISSING_DATA_AND_COLLECTION_PLAN.md),
[TRAFFIC_ESTIMATED_P10.md](TRAFFIC_ESTIMATED_P10.md), [VALIDATION_P13.md](VALIDATION_P13.md),
[DEMAND_P14.md](DEMAND_P14.md), [SUPPLY_P14.md](SUPPLY_P14.md), [DEMO_P15.md](DEMO_P15.md),
[CITYWIDE_P16.md](CITYWIDE_P16.md), [P19_DEMAND.md](P19_DEMAND.md), [P20_COMBO.md](P20_COMBO.md).

## Contents
1. [The three data tiers and the labelling rules](#1-the-three-data-tiers-and-the-labelling-rules)
2. [Source policy](#2-source-policy)
3. [How sources are searched and fetched in practice](#3-how-sources-are-searched-and-fetched-in-practice)
4. [Estimated traffic: traffic-v1 and validation-v1](#4-estimated-traffic-traffic-v1-and-validation-v1)
5. [Synthetic pipeline, step by step](#5-synthetic-pipeline-step-by-step)
6. [Validation gates and adoption rules](#6-validation-gates-and-adoption-rules)
7. [Where the data lives, regenerating from scratch, known gaps](#7-where-the-data-lives-regenerating-from-scratch-known-gaps)

---

## 1. The three data tiers and the labelling rules

### 1.1 The tiers

| Tier | Folder (outside git) | What it is | Allowed by | Label carried |
|---|---|---|---|---|
| **Official / measured** | `urbanos-data/raw/`, `urbanos-data/derived/`, curated JSON in git under `backend/data/{observed_counts,observed_screenlines,observed_validation,diurnal,network_corrections}/`, project facts `docs/urbanos/pune_project_facts.json` | Published files from publishers, kept as downloaded (raw) or processed with a recorded pipeline (derived) | the default | registry `data_class` `observed` / `inferred` / `estimated` / `derived` per dataset (`backend/datasets/vocab.py`) |
| **Estimated** | `urbanos-data/estimated/` (`traffic-v1`, `validation-v1`) | Rough, project-level figures built from real counts plus stated assumptions, or third-party estimates (Google typical times, TomTom) | user, 2026-11-24 (traffic-v1: "doesn't need to be accurate in number, a rough estimation will work for now; if we launch we will get real data") and 2026-11-25 (validation-v1: college project, OK without PMC counts) [traffic-v1/method.md; validation-v1/sources.json `allowed_by_user`] | `estimated` (traffic-v1 rows: `label = estimated`; model file label `estimated (project-level, not for decisions)`); validation-v1: `estimated (third-party)` or `published-study count … factored to 2026: estimated` |
| **Synthetic** | `urbanos-data/synthetic/` (`landuse-v1`, `demand-v1`, `demand-v3`) | Demo data generated from assumptions, published totals and web figures; not a description of Pune | user, 2026-11-25 (synthetic data from assumptions and web sources allowed for the demo; real PMC data to replace it later) [landuse-v1/README.md] | `synthetic` on every row / asset; the backend refuses an asset whose `label` and `status` are not `synthetic` (`backend/synthetic/demand.py` `validate`) |

### 1.2 Labelling rules

- **Value kinds.** Every value says what kind it is. Project rule words: *measured / modelled / inferred / assumed*
  [HANDOVER_CLAUDE_CODE.md §3]. In code the UI groups *measured / modelled / inferred* (Environment) and badges
  *measured / estimated / hypothetical / unknown* (`frontend/src/engine/objects/certainty.ts`); the registry stores
  `observed`, `inferred`, `estimated`, `derived`, `synthetic` [DEVELOPER_HANDBOOK §1].
- **Inside data folders** the method files use three markers: `ASSUMED` (a rule chosen with no source behind it),
  `INFERRED` (a reading of a source that the source does not state), and a cited source for everything else
  [landuse-v1/method.md header; demand-v1/method.md header; traffic-v1/method.md uses `ASSUMPTION` / `INFERRED`].
- **Never mix tiers.** Nothing in `estimated/` or `synthetic/` is written into `raw/`, `derived/`, `backend/data/observed_*`
  or `backend/twincity.db` [traffic-v1/README.md; landuse-v1/README.md; demand-v1/README.md; `backend/synthetic/demand.py`
  docstring]. The official-count check and the project check (estimated data) are separate results, shown separately
  [VALIDATION_P13 §5].
- **Synthetic is never called measured**, and the project check is never called "validated" [VALIDATION_P13 §5;
  HANDOVER §3]. Screening is never called "safety", "feasibility" or "compliance" [HANDOVER §3].
- **Unknown stays unknown, never 0.** Data folders leave unknowns blank (e.g. `employers.csv` `employment_capacity` blank =
  unknown) [landuse-v1/README.md]; app-side examples (sewer depth, DEM nodata) in DEVELOPER_HANDBOOK §1.
- **Demo-mode wording** (user decision 2026-11-25 19:58 IST) [DEMO_P15 §3.1–3.4; HANDOVER §3]:
  - In demo mode (the city-wide land-use model is active) the main screens show **no** chip, no "synthetic" / "Not
    validated" badges, and no "About these numbers" panel.
  - The disclosure lives in two places only: the **Data catalogue** (one neutral line per dataset: "Project model
    (synthetic): built from CMP-2024, OpenStreetMap and published standards; modelled, not measured.", datasets
    `synthetic_landuse_v1` and `synthetic_city_demand_v2`, data class `synthetic`, suitability `visualisation`,
    seeded in `backend/datasets/seed.py`) and the **docs**.
  - Nothing anywhere shows a "validated" or pass state the record does not support.
  - Outside demo mode (the app default) the amber "Traffic model fails validation" chip and notes stay.

## 2. Source policy

| Rule | Where it is written / enforced |
|---|---|
| **Official / certified domains only** for project facts: any host under `gov.in` or `nic.in`, plus `punemetrorail.org`, `mahametro.org` (Maha-Metro), `sansad.in` (Parliament), `msrdc.in` (MSRDC). Project memory also lists PMC, CPHEEO/MoHUA and IRC as acceptable official publishers | `backend/updater/official.py` (code, not config), mirrored in `frontend/src/lib/officialSources.ts`, test `backend/tests/test_updater.py` [DEVELOPER_HANDBOOK §3.1; DATA_FRESHNESS_SERVICE §6, §11.1] |
| **Never news.** News sites, blogs, aggregators and contractors' releases never count, however many outlets agree | DATA_FRESHNESS_SERVICE §6, §11; PUNE_PROJECT_FACTS.md "How to read this". News values are kept only in PUNE_PROJECT_FACTS.md "Not in the dataset: unofficial reports" |
| **Scope of the official-only rule.** It binds the project-facts dataset (`pune_infra_project_facts`), not every GIS dataset. Many GIS inputs are international or community data (Copernicus, ESA, Google, Microsoft, OSM, DataMeet), recorded with their licence | DEVELOPER_HANDBOOK §2.2 (last bullet) |
| **Exceptions for the estimated and synthetic tiers.** Those tiers do use some press and web pages, as checks or anchors, always labelled. traffic-v1 cites newspaper figures (Sinhagad Rd, Bajirao Rd) as **checks only, not fitted**, and press reports for the HCV hourly ban. landuse-v1 uses company, association and press pages for employer sizes, capped under the CMP-2024 zone totals ("CMP wins"). validation-v1 refuses news as a counts source | traffic-v1/sources.json; landuse-v1/sources.json `web_sources` (17 entries); landuse-v1/method.md §5; validation-v1/sources.json `not_used` |
| **Third-party copies of standards = "unconfirmed".** The IRC texts were read from law.resource.org / archive.org copies, not bought from IRC. landuse-v1 cites IRC:106-1990 from `archive.org/stream/gov.in.irc.106.1990`. Official copies are optional for the user to buy | project skill notes; landuse-v1/sources.json `irc106`; HANDOVER §7 item 7 |
| **Unknown stays unknown, never 0** | §1.2 |
| **Read PDFs by code only**: `pdftotext`, OCR (`pdftoppm` + `tesseract`) only when there is no text layer. Never visually or in a browser | user rule 2026-11-21; HANDOVER §3. In practice the traffic-p10 PDFs were read with pdftotext, the scanned Pune Traffic Police notes with `tesseract mar+eng`, and the `.txt` extractions sit beside each PDF [raw/traffic-p10/README.md] |
| **Licences respected.** Restricted data (OpenCity/PMC mirror, IMD, AutoDCR, Bhuvan) stays internal | DEVELOPER_HANDBOOK §1; DATA_CATALOGUE §5 |
| **Politeness when fetching**: robots.txt honoured, at least 2 s per host (the robots Crawl-delay wins, e.g. NWDP 10 s), no CAPTCHA or Cloudflare bypass | DATA_FRESHNESS_SERVICE §6; DEVELOPER_HANDBOOK §2.5; MISSING_DATA §6 |

## 3. How sources are searched and fetched in practice

### 3.1 The paper trail

- Raw originals go to `urbanos-data/raw/<source_id>/<YYYY-MM-DD>/` with a `manifest.json`. Each file entry has the URL,
  retrieval time (IST), sha256, size and HTTP headers. Licence and classification are recorded where known.
- Processed outputs go to `urbanos-data/derived/<dataset_id>/<version>/` with a `processing.json`. It records the
  pipeline module, git commit, inputs with sha256, parameters, outputs and validation [DEVELOPER_HANDBOOK §2.1].
- Pipelines: `backend/datasets/pipelines/*.py` (run as `python -m datasets.pipelines.<name>` from `backend/`).
  `python -m datasets.importer` registers everything. `python -m datasets.provenance_check` verifies the hashes.
  `python -m datasets.update_monitor` checks upstream metadata only [DEVELOPER_HANDBOOK §2.5].
- The estimated and synthetic folders use their own `sources.json` + `README.md` + `method.md` instead of manifests.

### 3.2 Raw sources in `urbanos-data/raw/` (all retrieved 2026-11-13 IST except traffic-p10)

Licence and classification are copied from each `manifest.json`. "—" = the manifest records none. The licence column of
the handbook (§2.3) and DATA_CATALOGUE §5 hold the fuller treatment.

| Source folder | Publisher | Example URL in manifest | Licence (manifest) | Classification (manifest) | Files |
|---|---|---|---|---|---|
| `copernicus_dem_glo30` | ESA / Copernicus (DLR, Airbus DS); AWS mirror | `copernicus-dem-30m.s3.amazonaws.com/…N18_00_E073_00_DEM.tif` | Copernicus DEM GLO-30 free licence (attribution required) | observed (DSM) | 2 |
| `nasadem_pc` | NASA SRTM via Microsoft Planetary Computer | `nasademeuwest.blob.core.windows.net/nasadem-cog/v001/NASADEM_HGT_n18e073.tif` (windowed extract) | UNKNOWN (PC STAC "proprietary"; LP DAAC no restrictions) | observed (SRTM, Feb 2000) | 2 |
| `esa_worldcover_2021_v200` | ESA WorldCover / VITO | `esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/…N18E072_Map.tif` | CC-BY 4.0 | derived (classifier on S1/S2 2021) | 1 |
| `sentinel2_l2a_earthsearch` | ESA Copernicus via Element 84 Earth Search | `earth-search.aws.element84.com/v1/collections/sentinel-2-l2a/items/…` | Copernicus Sentinel legal notice | observed (L2A reflectance; windowed extracts) | 12 |
| `jrc_gsw` | EC JRC / Google | `s3.waw4-1.cloudferro.com/…/global-surface-water/…` | Copernicus Programme, free, no restriction | derived (Landsat 1984–2024) | 5 |
| `soilgrids_250m_v2` | ISRIC | `maps.isric.org/mapserv?…WCS…` | CC BY 4.0 | estimated (Quantile Random Forest) | 32 |
| `chirps_v2_climateserv` | Climate Hazards Center UCSB via SERVIR ClimateSERV | `climateserv.servirglobal.net/api/getDataFromRequest/…` | Public domain (CC0) | estimated (satellite IR + stations) | 2 |
| `google_open_buildings_v3` | Google Research | `storage.googleapis.com/open-buildings-data/v3/polygons_s2_level_4_gzip/3bd_buildings.csv.gz` (Pune rows only kept) | CC BY 4.0 or ODbL v1.0 | derived (ML, May 2023) | 3 |
| `ms_global_ml_buildings` | Microsoft (Bing Maps) | `bfppub.z5.web.core.windows.net/2026-08-13/global-buildings.geojsonl/RegionName=India/…` | CDLA Permissive 2.0 | derived (ML 2014–2024) | 5 |
| `datameet_municipal_wards` | DataMeet (community) | `raw.githubusercontent.com/datameet/Municipal_Spatial_Data/master/…` | CC BY-SA 2.5 India | inferred (traced from PMC PDF maps; PCMC scraped) | 2 |
| `imd_gridded_rainfall_025` | IMD Pune (Pai et al. 2014) | POST `https://imdpune.gov.in/cmpg/Griddata/rainfall.php` `rain=<YEAR>` | — (handbook: UNKNOWN, citation only; internal) | — | 26 |
| `nwdp_india_wris` | National Water Data Portal (NWIC, MoJS); CGWB, GSDA, IMD | `nwdp.nwic.gov.in/dataset/…/download/ground_water_level_manual_quarterly_maharashtra_1970_2025.csv` | — (handbook: UNKNOWN, CKAN "Other (Open)") | — | 4 |
| `nwdp_meta` | NWDP CKAN API | `nwdp.nwic.gov.in/api/3/action/package_show?…` | — | — (update-monitor baseline) | 4 |
| `cpcb_caaqms_station_list` | CPCB CCR | `app.cpcbccr.com/ccr_docs/caaqms_list_All_India.pdf` | — | — | 1 |
| `opencity_pune` | OpenCity (Oorvani Foundation) mirror of PMC data | `data.opencity.in/dataset/…/download/…kml` | — (handbook: conflicting; internal only) | — | 96 |
| `pmc_opendata_portal_catalogue` | PMC open data portal | `opendataapi.pmc.gov.in/datasets?page=0&size=300` | — | — | 1 |
| `pmc_autodcr_geoserver_probe` | PMC AutoDCR GeoServer | `iwmsgis.pmc.gov.in/geoserver/AutoDCR/ows?…GetCapabilities` | — (no licence published; capabilities only) | — | 26 |
| `bhuvan_ogc_capabilities` | NRSC/ISRO Bhuvan | `bhuvan-ras2.nrsc.gov.in/cgi-bin/LULC250K.exe?…GetCapabilities` | — | — | 5 |
| `bhuvan_wms_samples` | NRSC/ISRO Bhuvan | `bhuvan-vec2.nrsc.gov.in/bhuvan/wms?…GetMap…` | — (PNGs deleted for ToS, handbook §2.4) | — | 10 |
| **`traffic-p10`** (retrieved 2026-11-23 IST) | Maha-Metro (punemetrorail.org), PMC, Pune Smart City, Pune Traffic Police | see §3.4 | per file in `sources.json` ("No licence stated; published on official site for public information" for the Maha-Metro PDFs) | official | PDFs + CSVs |

OSM is not under `raw/`: the Geofabrik western-zone extract (2026-11-02 02:51 IST, ODbL) and its indexes live in
`backend/data/osm/` of the original checkout (`/workspace/work/virtualplanner/backend/data/osm/`) [DEVELOPER_HANDBOOK §2.1].

### 3.3 Derived datasets in `urbanos-data/derived/`

40 dataset folders [DEVELOPER_HANDBOOK §2.1; folder listing 2026-11-29], each with `processing.json`:
- elevation: `elevation_copdem30` v1/v2/v3 (v3 active)
- land cover and imagery: `landcover_worldcover2021` v1, `sentinel2_indices` v1, `surface_water_jrc_gsw` v1
- soil and rainfall: `soil_soilgrids250` v1, `rainfall_chirps_boxavg` v1, `imd_rainfall_025_pune`, `imd_district_rainfall_pune`
- water and air: `nwdp_groundwater_pune`, `cpcb_caaqms_pune`
- census: `census2011_pune_wards`
- buildings: `buildings_comparison` v1
- PMC municipal layers (all `2026-11-13`, from `opencity_pune`):
  - boundaries: `pmc_admin_wards_2017`, `pmc_electoral_wards_{2012,2017,2022,2025}`, `pmc_prabhag_boundary`, `pmc_zones`, `pmc_revenue_map`
  - water and drainage: `pmc_nallas`, `pmc_rivers`, `pmc_sewage_pipelines` (+ `_fgb` v1), `pmc_stormwater_drains`, `pmc_swd_chambers`, `pmc_swd_utility_chambers`, `pmc_stps`, `water_bodies_census_pune_2023`
  - roads and transport: `pmc_road_centerline`, `pmpml_bus_stops`, `pmpml_bus_depots`
  - facilities: `pmc_fire_stations`, `pmc_public_toilets`, `pmc_parks_gardens`, `pune_libraries`, `pmc_crematoriums`
  - trees: `pmc_tree_census_2019` (+ `_index` v1)
- index: `infra_index` v1

The pipeline command, endpoint and app feature for each are in DEVELOPER_HANDBOOK §2.3 (not repeated here).

### 3.4 Official traffic data (`raw/traffic-p10/`, the input to every traffic tier)

Retrieved 2026-11-23 IST, official sources only, PDFs read with pdftotext, police notes by OCR. Parsers:
`scripts/parse_cmp2024.py`, `parse_dpr2021.py`, `parse_sk2022.py`, `pg.py` (run from the folder). Source records with
URL, publisher, document date, sha256 and terms are in `sources.json` [raw/traffic-p10/README.md].

| Document (local `pdf/`) | URL | Date | Used for |
|---|---|---|---|
| CMP update for PMR (`cmp_pmr_update_2024_final.pdf`, 541 pp) | `https://www.punemetrorail.org/download/Updation%20of%20CMP%20for%20PMR.pdf` | Oct 2024 | 329-zone population/employment 2024 (Annex 2.1/2.2); trip rates, purpose, trip length, mode share, outer cordon, peak hour |
| Metro Phase-2 DPR Part 1 Lines 2A/2B (`dpr_phase2_part1_line2A_2B_2024.pdf`, 850 pp) | `https://www.punemetrorail.org/download/DPR01.pdf` | 2024 (UMTC surveys Nov–Dec 2021) | observed screen-line / cordon / mid-block / junction counts; occupancy |
| DPR Line 4 / 4A, PCMC–Nigdi DPR 2021, Swargate–Katraj DPR 2022, Phase-1 DPR, PMC DP traffic report (2011), Pune Smart City ATMS deck (Feb 2024) | see `sources.json` | as listed | anchors, gravity α (PMC DP 2011 §7.5), occupancy/PCU checks |
| `pmc_opendata/` (items 275, 288, 312, 426, 431, 432) | PMC open data portal | — | 431 holds 156 signal points, **no counts** |
| `punepolice/` press notes (OCR) | Pune Traffic Police | 17–18/11/2026 | Bhide bridge closure, Z-Bridge two-wheeler only |

CSV outputs (`csv/`): `ALL_counts_long.csv`, `dpr2021_counts_screenline_cordon_midblock_tmc.csv`,
`cmp2018_observed_counts_via_swargate_katraj_dpr.csv`, `cmp2024_screenline_63_sites.csv` (mostly CMP-2018 counts
factored ×1.26–1.35; `basis_inferred`), `cmp2024_inner_cordon_18_sites.csv`, `cmp2024_midblock_18_sites.csv`,
`cmp2024_screenline_cordon_validation_by_class.csv`, `cmp2024_zone_population_employment_2024.csv` (sums equal the
published 1,03,78,004 / 45,68,932), `swargate_katraj_dpr2022_corridor_peak_hour_counts.csv`.

**Not found as public / official:**
- hourly class counts at any Pune site from 2018 on
- ATMS detector volumes
- Traffic Police counts
- the CMP-2018 report on pmc.gov.in / pmrda.gov.in (only third-party copies exist)
- TAZ and census-ward boundary GIS

Draft RTI requests: `raw/traffic-p10/RTI_and_data_requests.md` [README].

The official 15-site check in the app uses curated JSON in git: CMP 2008 river screen line (an OpenCity mirror of the
PMC CMP 2008) and Gunjan Chowk 2017 [DEVELOPER_HANDBOOK §2.3 "Traffic inputs"; VALIDATION_P13 §1].

### 3.5 Gated sources (accounts or keys, none created)

From MISSING_DATA_AND_COLLECTION_PLAN.md §6 (no account was created, no key requested; each is a user decision):

| Account / key | Unlocks | Status |
|---|---|---|
| Bhuvan (NRSC) login | NOEDA downloads, e.g. CartoDEM 1″ (10 tiles/day per help page, EXCERPT) | not registered |
| GSI Bhukosh / NGDR login | 1:50K geology ("To download data Login required"); site timed out from the sandbox | not registered; geology UNKNOWN |
| data.gov.in API key | OGD India API | not requested |
| Copernicus Data Space account | Sentinel-1/2, DEM (AWS / Earth Search mirrors used instead) | not registered |
| Copernicus CDS API key | ERA5 | not requested |
| OpenAQ API key, JAXA (AW3D30), NASA Earthdata (NASADEM via LP DAAC), Google Earth Engine (Dynamic World) | as named | not registered / requested |

Browser-only, no account but a person must do it:
- PMC portal items behind a CAPTCHA
- CPCB CCR downloads (CAPTCHA)
- OpenCity layers behind a Cloudflare challenge (the code does not bypass it; manual download, then
  `python -m datasets.pipelines.opencity_pune ingest --staging <folder>`)

[MISSING_DATA §6; DEVELOPER_HANDBOOK §2.5]

### 3.6 How a search was run (what the files show)

The files record outcomes, not search transcripts:
- `sources.json` entries carry a URL, publisher, date and "contains".
- The "Not found as public / official" list (§3.4) records negative results.
- Third-party estimates were read in a browser and the verbatim session notes kept:
  `estimated/validation-v1/raw/gmaps-jt-b{1..5}_findings.md`, `gmaps-jt-fix_findings.md`. One session (b4) is
  **REJECTED**: it read the wrong hours.
- Project facts were checked by script against the fetched page text [PUNE_PROJECT_FACTS.md].
- The exact search queries used are **not recorded** (UNVERIFIED how each source was first found).

---

## 4. Estimated traffic: traffic-v1 and validation-v1

### 4.1 `estimated/traffic-v1`: city-wide per-road estimate (p10, built 2026-11-24)

| | |
|---|---|
| Build | `cd urbanos-data/estimated/traffic-v1 && python3 scripts/build_estimated_traffic.py` (pure Python, ~25 s). Zone points first: `scripts/geocode_zones.py`, then `geocode_zones_pass2.py` (cache `cache/zone_geocode.json`) |
| Inputs | OSM local index (2026-11-02); CMP-2024 329 zones (pop + emp 2024); counts: DPR 2021, CMP-2018 observed, Swargate–Katraj DPR 2022 peak hour; project hourly profile `pune_hourly_profile_v1`; PMC wards/rivers; Nominatim + Photon geocoding (308 of 329 zones located, 10 interpolated, 11 left out) |
| Model | ln V = μ_group + b_lanes·ln(lanes/ref) + b_act·ln(A/A_REF) + b_dist·(d_CBD − 5 km) + b_river·river_bridge. Priors by road group (ASSUMPTIONS), Gauss-Newton fit on anchors. Fitted: b_lanes 0.604, b_act 0.005, b_dist −0.0084/km, b_river 0.788 |
| Anchors | 47 counts converted to 2026 weekday daily motor vehicles (16 h ÷ 0.918; growth 4.5 %/yr, user instruction). CMP-2024 Table 2-45 totals **not** used (factored/8-h) |
| Split | fixed before the fit: 31 calibration, 14 hold-out (p9 sites kept on their side; the rest by the first hex digit of sha1(id)), 2 news checks (not fitted) |
| Outputs | `segments.csv` (93,421 OSM ways), `hourly_major_roads.csv.gz` (844,368 rows), `sites_hourly.csv`, `anchors.csv`, `zones.csv`, `wards_from_zones.csv`, `profiles.csv`, `pune_estimated_traffic_v1.model.json`, `build_report.json`, `sources.json` |
| Quality | hold-out fitted: median abs error 26.7 %, 7/14 within 25 %, 2/14 peak GEH < 5. Expect ±25–50 % on any one road |
| In the app | `backend/data/estimated_traffic/pune_estimated_traffic_v1.json` **is in git** (sha256 identical to the folder's `.model.json`, checked 2026-11-29); served by `backend/observed/estimated_traffic.py` (refuses a file whose status is not `estimated`); ported in `frontend/src/engine/simulation/EstimatedTraffic.ts`. **Not used for edge flows** (`useEstimatedTraffic = false`): worse on the hold-out [TRAFFIC_ESTIMATED_P10 §5; traffic-v1/method.md §6] |

Assumptions to know [traffic-v1/method.md §7]:
- growth rate
- NMT share of the CMP-2018 counts
- goods split
- local-street volumes (no Pune count)
- HCV daytime residual
- ±6 pp direction tilt
- Bhide closure redistribution

### 4.2 `estimated/validation-v1`: the project check's records (p13, compiled 2026-11-25)

| Set | Records | Source | Label |
|---|---|---|---|
| Journey times | 28 corridors × 2 periods (Tue 2026-12-01 09:00 and 23:00 IST "Depart at") = 56 | Google Maps directions, driving, first (recommended) route card, "typically X–Y min"; point value = midpoint; O/D snapped to the app's OSM index | estimated (third-party, not a measurement, not official) |
| Counts | 32 peak-hour site counts (16 screen-line, 10 mid-block, 6 outer-cordon), both directions | Maha-Metro Phase-2 DPR Part 1, UMTC videographic surveys Nov–Dec 2021 (`raw/traffic-p10/csv/dpr2021_…csv`); motor vehicles = peak × (1 − NMT share); × 1.045⁵ = 1.246 to 2026 | published-study count, factored to 2026: estimated |
| City cross-check | 1 | TomTom Traffic Index 2025 Pune (`tomtom_city.json`): 16.8 km/h Tue 09:00, 26.5 km/h 23:00 | estimated (third-party), not in pass/fail |

- **Split:** `split.json`, **seed 13**, 50/50 within strata (OSM class group), ordered by area, alternating; both periods
  of a corridor stay together. Decided 2026-11-25 **before any tuning run**. Calibration 14 corridors + 16 counts;
  hold-out 14 corridors + 16 counts. The harness passes only `split === 'calibration'` to tuning; ODME refuses a
  hold-out id [VALIDATION_P13 §2].
- **Scripts** (`scripts/`): `corridors_draft.json` → `snap_corridors.py` → `corridors_snapped.json`;
  `build_journey_times.py` → `journey_times.csv`; `build_records.py` → `counts.csv`, `records.json` (what the P13
  harness reads), `split.json`.
- **Record fix 2026-11-25** (`CHANGELOG.md`): `cnt_sl_21` Magarpatta/Mundhwa bridge gained its three missing
  carriageways; `cnt_sl_23` Harris bridges are scored as two carriageway groups. This is data correctness, applied to
  every model scored afterwards. Previous files: `/workspace/work/p14-final/vv1_backup/`.
- **Not used:**
  - Kureshi 2026 / NICMAR 2025 junction counts: they set default edge flows, so they are not independent
  - Gunjan 2017 / CMP 2008: the official check's own sites
  - DPR 2021 junction totals: no node matching
  - Swargate–Katraj 2022 mid-blocks: locations too vague
  - news [sources.json `not_used`]
- **Independence caveat:** six count sites share crossings with the official check (Mhatre, Lakdi/Sambhaji, Shinde,
  Shivaji, Rajaram, Firodia/Sancheti) [VALIDATION_P13 §1].

---

## 5. Synthetic pipeline, step by step

The scripts are in git under [`data-pipeline/`](../../data-pipeline/README.md) since 2026-11-29 (paths from `URBANOS_DATA`; run from the repo root as `python3 data-pipeline/<tier>/<dataset>/scripts/<script>.py`). The commands quoted below are the form they were originally run in, from the dataset folder on the dev machine, with heavy steps under `flock /workspace/work/heavy.lock`. Run order:

```
raw/traffic-p10 (CMP-2024, DPRs, PMC DP 2011)        OSM index + pbf (2026-11-02)
            │                                             │
            ▼                                             │
estimated/traffic-v1/zones.csv (geocoded CMP zones) ──────┤
            ▼                                             ▼
synthetic/landuse-v1   (buildings → residents/jobs reconciled to CMP-2024 zone totals)
            ▼
synthetic/demand-v1    build_demand.py  → v1 (default), v2 (--v2, the app's DEFAULT), v3 (--v3, not chosen)
            ▼
synthetic/demand-v3    feedback.py + build_demand.py --impedance-in → asset pune_synthetic_demand_v4 (+ V4CC set; not adopted)
            ▼
app: backend/synthetic/demand.py serves it; frontend/src/engine/demand/syntheticDemand.ts cuts it per study area
     (+ gateway balancing, recorded params in syntheticDemandRecord.ts)
```

### 5.1 Land use v1 (`synthetic/landuse-v1`, built 2026-11-25, base year 2024)

```
cd /workspace/work/urbanos-data/synthetic/landuse-v1
pip install osmium matplotlib            # only steps 1 and 3 need them
flock /workspace/work/heavy.lock python3 scripts/extract_osm_landuse.py     # step 1, ~30 s (pyosmium)
flock /workspace/work/heavy.lock python3 scripts/build_synthetic_landuse.py # step 2, ~20 s (stdlib only)
flock /workspace/work/heavy.lock python3 scripts/make_sanity_report.py      # step 3, ~10 s (matplotlib)
```

| | |
|---|---|
| Inputs | 293,803 OSM buildings in the box lon 73.68–74.06, lat 18.40–18.72; OSM land-use polygons and POIs (step 1, `cache/osm_landuse_pois.json.gz`); CMP-2024 Annex 2.1/2.2 zone totals placed at the traffic-v1 geocoded points; CMP-2024 tables (HH size 2-29, WFPR 2-68, PCTR 2-36, purpose 2-37, trip length 2-38, modes 2-55/3-17, trip-end model 3-13); Metro DPR occupancy; PMC DP 2011; IRC:106-1990 (archive.org copy, unconfirmed); Census 2011 PMC wards; 17 web pages for employers |
| Rules | use class by tags → POIs → containing polygon → **ASSUMED default** (< 1,500 m² residential, else mixed; 82 % of buildings end here); floors from OSM levels/height else an **ASSUMED** rule by class and footprint (98.6 %); GFA = footprint × floors; residents prior GFA/25 m²; jobs prior GFA/m² per job by class (ASSUMED); employer anchors ≤ 80 % of zone employment; **zone totals reconciled exactly to CMP-2024** |
| All parameters | `ASSUME` dict at the top of `build_synthetic_landuse.py`, copied into `build_report.json` |
| Outputs | `buildings.csv.gz` (293,803 rows), `employers.csv` (51), `zones_synthetic.csv` (329), `trip_rates.json`, `build_report.json`, `sources.json` (sha256 of outputs), `report/sanity_report.md`, `report/density_residents_jobs.png` |
| Totals (272 in-box zones) | residents 9,070,224; jobs 4,278,639 (both = CMP-2024) |

### 5.2 Demand v1 → v2 (`synthetic/demand-v1/scripts/build_demand.py`, numpy only)

```
cd /workspace/work/urbanos-data/synthetic/demand-v1
flock /workspace/work/heavy.lock python3 scripts/build_demand.py                    # v1  (tag v1)
flock /workspace/work/heavy.lock python3 scripts/build_demand.py --v2 --tag v2      # v2  (the app's default asset)
flock /workspace/work/heavy.lock python3 scripts/build_demand.py --v3 --tag v3      # v3  (p15 attempt 1, not chosen)
# other flags: --beta-mult X (tuning variants), --reuse-impedance (reads out/impedance.npz)
```
(The `--v2 --tag v2` form is in DEMAND_P14 §3. The `--v3 --tag v3` line is read from the `argparse` help text and the
`build_v3.log` / `build_report_v3.json` files; the exact command used for v3 is **UNVERIFIED**.)

| Step | Method | Parameters | Source |
|---|---|---|---|
| Zones | 253 internal (272 in-box CMP zones, 17 shared-point groups merged) + 46 external | — | CMP-2024 via landuse-v1 |
| 1. Generation | productions/resident = PCTR × (1 − NHB) × purpose share; attractions HBW jobs, HBE seats, HBO 0.7 retail/service jobs + 0.3 residents, NHB jobs; freight P = A ∝ 0.8 industrial + 0.2 all jobs | PCTR PMC 1.30, PCMC 1.17, PMR 1.47; work 77.0 %, edu 16.6 %, other 6.4 %; NHB 8 % ASSUMED; trucks 2.1 % of motor trips | CMP-2024 Tables 2-36, 2-37; Gunjan Chowk counts (Thakur et al. 2017) |
| Impedance | peak running time on the OSM main-road skeleton (17,303 nodes, 30,870 links), 3 connectors/zone at 15 km/h × 1.3; intrazonal = ½ nearest zone | trunk 28, primary 22, secondary 20, tertiary 18 km/h (ASSUMED, near Google 18.0 km/h and CMP 25 km/h) | OSM; CMP-2024 Table 3-18; VALIDATION_P13 |
| 2. Distribution | gravity F(t) = t^α exp(βt), doubly constrained (HBE production-constrained), β by bisection to a target mean length | α = −1.07986; v1 targets from 5.38 km overall with ASSUMED purpose ratios | PMC DP traffic report 2011 §7.5; CMP-2024 Table 2-38 |
| 3. Mode split | P(m\|d) ∝ w_m·Erlang-2(d; L_m), IPF to jurisdiction shares; vehicles = persons / occupancy; PCU | occupancy 2W 1.51, car 2.47, auto 2.97, bus 26; PCU 0.75/1.0/2.0/2.2/2.2 | CMP-2024 2-38, 2-55 (+2026 metro adj.); Metro DPR 2A/2B Table 3-24; IRC:106-1990 |
| 4. Time of day | outbound/return profiles per purpose (ASSUMED shapes), IPF-fitted so each hour's vehicles equal the measured all-vehicle profile (7.5 % at 09:00) | — | `pune_hourly_profile_v1` (Mendeley 2023 CCTV) |
| **v2 changes** | (a) β per purpose **and** production jurisdiction to CMP-2024 all-mode means (PMC 5.84, PCMC 6.14 km); (b) outer-cordon traffic: 12 CMP-2024 stations, 514,827 veh/day, EI/IE + EE pairs | cordon mix and EE shares from CMP Tables 3-3, 3-4, 3-7; station locations, EE pairing, deterrence exp(−0.02t) ASSUMED | DEMAND_P14 §3.1–3.2 |
| v3 (not chosen) | v2 + purpose split by jurisdiction + β to motorised trip length | — | DEMO_P15 §1.7 |

Outputs (`out/`):
- the assets `pune_synthetic_demand_v{1,2,3}.json` (~1.1 MB each; schema `twincity.synthetic_demand/v1`; zones,
  impedance, factored gravity `T_ij = a_i b_j t^α e^{βt}`, mode/hourly parameters, skeleton)
- `trip_ends.csv.gz` (291,678 building rows)
- `od_daily_{HBW,HBE,HBO,NHB}.csv.gz` (v1 only)
- `parity_fixture*.json` (the TypeScript port must reproduce these; `SyntheticDemandP14.test.ts`)
- `impedance*.npz`, `build_v*.log`
- reports in `report/build_report_v{1,2,3}.json`

City totals:
- v1: 13.09 M person trips/day, 4.49 M road vehicle trips [demand-v1/README]
- v2: 4.49 M internal + 0.46 M cordon road vehicle trips; 369,766 vehicles at 09:00–10:00 [DEMAND_P14 §3.2]
- Checked against CMP-2024: every total is at or below CMP (motorised trips −9 %, 09:00 vehicles −24 %) [DEMO_P15 §1.6; P19_DEMAND §1]

Serving:
- `backend/synthetic/demand.py` reads `<URBANOS_DATA_DIR>/synthetic/demand-v1/out/` (override `URBANOS_SYNTHETIC_DEMAND_DIR`)
- endpoints `/api/synthetic-demand/<id>` and `/api/synthetic-demand/<id>/trip-ends?bbox`
- the frontend default is `DEFAULT_SYNTHETIC_DEMAND = 'pune_synthetic_demand_v2'` (`frontend/src/engine/demand/syntheticDemand.ts`)
- a fresh clone without the folder simply has no synthetic demand [demand-v1/README]

### 5.3 Study-area cut and gateway balancing (frontend, p14–p15)

- `syntheticAreaPlan` cuts the city model to a study area at the clock hour [DEMAND_P14 §1]:
  - building trip ends inside the area (the heaviest building per 250 m cell carries the cell)
  - boundary roads where each zone's city path enters or leaves the area
  - through traffic where a zone pair's city path runs ≥ 600 m inside the area
- **Gateway balancing** (`balanceGateways`, commit 3807617):
  - per side, a boundary road loaded above `gatewayBalance` × capacity (lanes × Indo-HCM lane capacity) hands the
    excess to other boundary roads that reach the trip's other end; totals kept, nothing dropped
  - `GATEWAY_SPREAD_K = 4` caps the spread (this fixed an OOM)
  - `gatewayReachM` defaults to 3,000 m; 0 = every reachable boundary road
  [DEMO_P15 §1.3]
- **Recorded demo parameters** (`frontend/src/engine/calibration/syntheticDemandRecord.ts`, set S10gb1k4): scale 1.0,
  β × 0.8, supply model p14 with capacity × 1.3 and saturation flow × 1.3, local-road route factor 1.5,
  `gatewayBalance` 1 [CITYWIDE_P16 §1]. Later adopted city-wide harness defaults (sub-area meter, zip merge, fix G) are
  micro-simulation / harness switches, see P18_PASS, P19_DEMAND §6, P20_COMBO.

### 5.4 Demand-v3 folder, asset `pune_synthetic_demand_v4` (p19, built 2026-11-27)

The asset is called `_v4` because `pune_synthetic_demand_v3` already exists in `demand-v1/out` [demand-v3/README].

```
cd /workspace/work/urbanos-data/synthetic/demand-v3
flock /workspace/work/heavy.lock env PYTHONPATH=/workspace/work/p14-run/pydeps \
  python3 scripts/feedback.py --rounds 3 --iters 8          # ~9 min on 2 CPUs; --tag defaults to v4
```

| | |
|---|---|
| What changed vs v2 | one thing only: **congested-time feedback** from assignment to distribution. Steps: a capacity-restrained 09:00 assignment (MSA, 8 iterations) on the skeleton, with Indo-HCM 2017 Table 5.4 capacities, the Table 5.7 curve normalised at v/c 0.75 and Table 5.2 mid-block PCU (the same as the app's `congestedSkeletonTimes(…, 'p14')`). Its skim is averaged over 3 rounds (skim change 3.7 % → 1.3 %). β is refitted on the congested skim to the **same** CMP-2024 trip-length targets |
| Unchanged | land use, trip ends (`trip_ends.csv.gz` is a symlink to demand-v1), rates, purpose split, mode shares, occupancy, hourly profiles, cordon traffic. Round 0 (`_fb0`) equals v2 except id / build time (parity) |
| Scripts | `scripts/build_demand.py` (a copy of the v2 code plus `--impedance-in` and `--dump-od-hour`), `scripts/feedback.py` (`--rounds`, `--iters`, `--tag`) |
| Sources | NCHRP Report 716 (TRB 2012) ch. 4/6; FHWA Travel Model Validation and Reasonableness Checking Manual 2nd ed. (2010); Boyce, Zhang & Lupa 1994 (TRR 1443); Indo-HCM 2017 Tables 5.2/5.4/5.7 [demand-v3/sources.json] |
| ASSUMED | 09:00 as the single loading hour, 8 MSA iterations, 3 rounds |
| Outputs (`out/`) | `pune_synthetic_demand_v4.json` (`impedance.feedback` records method and history); intermediate `_v4_fb0/1/2.json`; `skim_fb{1,2,3}.npz` (averaged congested skims, T s / D m); `impedance_v2.npz` (free-running); `od_pcu_h9.npz`, `network.pkl`; `parity_fixture_v4*.json`; `build_v4*.log`; `report/build_report_v4*.json`, `report/feedback_report.json` |
| **V4CC** | demand v4 **plus** the app parameters `cityCongestion 6, cityVdf 'p14'`: the city-level paths that decide gateway entry and through traffic use the same Indo-HCM skeleton loading [P19_DEMAND §3] |
| How the harness loaded it | the backend was started with `URBANOS_SYNTHETIC_DEMAND_DIR=/workspace/work/urbanos-data/synthetic/demand-v3/out` (`p19-run/backend.sh`, `SYNDIR`), and `p19-run/cal.sh hv4 …/demand-v3/out/pune_synthetic_demand_v4.json` |
| Status | **not adopted** (§6.4). The app default stays v2 |

---

## 6. Validation gates and adoption rules

### 6.1 The two checks (never merged)

| Check | Data | Criteria | Code |
|---|---|---|---|
| **Official 15-site count check** | 15 CMP 2008 / Gunjan 2017 sites (calibration 7, hold-out 8) + river screen line, curated JSON in git | UK DfT **TAG M3.1**: GEH < 5 at ≥ 85 % of sites; screen line within 5 % | `frontend/src/components/ui/badges/trafficValidation.ts`; harness `NetworkValidation.test.ts` via `run_val.sh`, scored by `score_p10.py` |
| **Project check (estimated data)** | validation-v1: 28 corridors × 2 hours Google typical times, 32 DPR 2021 counts factored to 2026; **verdict on the hold-out only** | journey times within 15 % or 1 min on ≥ 85 % of routes; counts GEH < 5 at ≥ 85 %; river crossings' total within 5 %; R² reported (TAG M3.1 numbers) | `frontend/src/engine/calibration/projectCheck.ts`; `projectValidation.ts`; record `projectValidationRecord.ts` generated by `gen_record.py`, never typed by hand |

[VALIDATION_P13 §3, §5]

### 6.2 Hold-out discipline

- The split (seed 13) was fixed before tuning, and tuning objectives see calibration records only.
- The hold-out is evaluated **once, after the choice** [VALIDATION_P13 §2; DEMO_P15 header].
- Diagnostics run on calibration records only (`P14_MODE=diag`) [DEMAND_P14 §2].
- ODME (Spiess) results must pass the TAG M3.1 **Table 5** matrix-change checks. None did, so ODME matrices are used
  nowhere [VALIDATION_P13 §4.5].

### 6.3 Default-ON rules (computed from the record, never set by hand)

- **Tuned supply parameters** (`decideTunedDefault`, `tunedSupply.ts`): on by default only if they pass the project
  check on the hold-out **and** do not make the official check worse (no fewer sites within GEH 5 overall or on the
  hold-out, no larger river error). Result: off [VALIDATION_P13 §5].
- **Synthetic model** (`decideSyntheticDefault`, `syntheticDemandDecision.ts`): on by default only if the project check
  passes on its hold-out **and** the official check is not worse than the area estimate (2/15, river −26.5 %). Result:
  **OFF**. It stays the opt-in demo mode [DEMAND_P14 §8; DEMO_P15 §2; CITYWIDE_P16 §8.7; HANDOVER §3].
- **Estimated flows** (`useEstimatedTraffic`): off; worse on the hold-out [TRAFFIC_ESTIMATED_P10 §5].

### 6.4 Pre-registered RULE files (written before the runs they judge)

| Rule file (run dirs on the dev machine, not in git) | Judged | Outcome |
|---|---|---|
| `/workspace/work/p15-run/RULE_attempt1.md`, `RULE_attempt2.md` | demand v3; congestion-aware city paths | v3 hold-out fails, not chosen; attempt 2 not adopted [DEMO_P15 §1.7] |
| `/workspace/work/p16-run/RULE_p16.md` | K0–K5 (J within 0.04 of the incumbent, then highest harness H; choice computed by `choose.py`) | K0 kept [CITYWIDE_P16 §6, §8.1] |
| `/workspace/work/p19-run/RULE_p19.md` | v4 and V4CC (Step A: hold-out not worse on each criterion and official not worse) | v4 not eligible (hold-out counts 2/16 → 1/16); V4CC eligible but harness 49/164 < 50, not adopted [P19_DEMAND §3, §4] |
| `/workspace/work/p20-run/RULE_p20.md` (verbatim copy in P20_COMBO §1) | C1, C2 (+V4CC), GH; adopt only if total > 51 **and** no band worse than mzg | none adopted; defaults stay 51/164 [P20_COMBO] |

City-wide plausibility bands (R1–R3, N1–N3, D1–D3, M1–M3, each labelled sourced / derived / assumed) were written before
tuning in `frontend/src/engine/testing/citywide/citywideBands.ts` and are never changed after seeing results
[CITYWIDE_P16 §3; HANDOVER §3].

### 6.5 Where things stand (latest recorded)

| Model | Project check hold-out (JT / counts / river) | Official 15-site (GEH < 5 / river) | Default |
|---|---|---|---|
| Area estimate, p13 roads (app default) | 3/28, 1/16, −49.2 % | 2/15, −26.5 % | on |
| Synthetic v2, adopted city-wide set | 7/28, 2/16, +24.9 % | 1/15, +44.0 % | off (demo mode opt-in) |
| V4CC (recorded, not adopted) | 8/28, 3/16, +5.2 % | 2/15, +16.4 % | off |

[VALIDATION_P13 §5; P19_DEMAND §3, §8; HANDOVER §5]. Every row fails TAG M3.1.

---

## 7. Where the data lives, regenerating from scratch, known gaps

### 7.1 Where it lives (data is not in git; the build scripts are, in `data-pipeline/`)

| What | Location | Size / note |
|---|---|---|
| All tiers | `/workspace/work/urbanos-data/` on the Hark dev sandbox (`URBANOS_DATA_DIR`) | raw 3.2 GB, derived 2.9 GB, estimated 22 MB, synthetic 33 MB (`du`, 2026-11-29) |
| OSM pbf + indexes | `/workspace/work/virtualplanner/backend/data/osm/` | pbf 222 MB, `osm_index.db` 175 MB, `feasibility_layers.db` 7.9 MB [DEVELOPER_HANDBOOK §2.1] |
| In git | curated traffic JSON (`backend/data/observed_*`, `diurnal`, `network_corrections`), `backend/data/estimated_traffic/pune_estimated_traffic_v1.json`, `docs/urbanos/pune_project_facts.json`, the city-wide area set `citywideAreas.json` | — |
| Build scripts, **in git** | [`data-pipeline/`](../../data-pipeline/README.md), mirroring `urbanos-data/` (`raw/traffic-p10`, `estimated/{traffic-v1,validation-v1}`, `synthetic/{landuse-v1,demand-v1,demand-v3}`), with reference copies of each dataset's README / method / sources and one path config `data-pipeline/urbanos_paths.py` (`URBANOS_DATA`, default `../urbanos-data` next to the repo; `OSM_INDEX`, `OSM_PBF`) | added 2026-11-29; the originals under `urbanos-data/*/scripts/` are left as they were |
| Handover zip `UrbanOS-final-2026-11-27.zip` (+ `UrbanOS-snapshot-2026-11-27.zip`), `/workspace/work/` | source, git bundle, `urbanos-data/estimated/{traffic-v1,validation-v1}`, `urbanos-data/synthetic/{landuse-v1,demand-v1}` | excludes `raw/`, `derived/` and **`synthetic/demand-v3`** (built 2026-11-27 19:27, after the zip was made at 13:43; checked by `unzip -l`) |
| Older full data zips, `/workspace/work/export/` | `urbanos-data-raw.zip` (970 MB), `urbanos-data-derived.zip` (1.16 GB), 2026-11-14 | Predate `raw/traffic-p10` (2026-11-23), so they do not hold it. Present on 2026-11-29 (DEVELOPER_HANDBOOK §2.1 corrected) |
| Google Drive, folder **"UrbanOS data 2026-11-29"** (user's Drive) | one zip per dataset folder: `raw/*.zip`, `derived/*.zip`, `other/estimated.zip`, `other/synthetic.zip` (incl. `demand-v3`); paths inside start at the data root | uploaded 2026-11-29; setup in `data-pipeline/README.md` (unzip all into `../urbanos-data`) |

### 7.2 Regenerate from scratch (order matters)

Steps 3–5 have exact commands in [`data-pipeline/README.md`](../../data-pipeline/README.md) (setup, Python deps, run order).

1. **OSM**: from `backend/`, run `python -m osm.build_index` (downloads Geofabrik western-zone, needs `osmium`), then
   `python -m feasibility.build_layers`. A new extract will differ from the 2026-11-02 one that every estimated and
   synthetic output was built on.
2. **Official GIS** (`raw/` + `derived/`): the pipeline commands in DEVELOPER_HANDBOOK §2.5:
   - elevation, buildings, landcover, soil, surface_water, sentinel2, chirps, imd_rainfall, nwdp_groundwater
   - OpenCity: manual browser download, then `opencity_pune ingest/derive`, `opencity_trees`, `tree_index`, `cpcb_air_quality`
   - then `infra_index`, `subsurface_index`, `python -m datasets.importer`
3. **Official traffic** (`raw/traffic-p10/`):
   - re-download the PDFs from the URLs in `sources.json`
   - `pdftotext` each (OCR for the police notes)
   - run `data-pipeline/raw/traffic-p10/scripts/parse_cmp2024.py`, `parse_dpr2021.py`, `parse_sk2022.py` (they change into `$URBANOS_DATA/raw/traffic-p10` themselves)
   - check that the sha256 of each PDF matches `sources.json`
4. **Estimated**:
   - traffic-v1: `geocode_zones.py`, `geocode_zones_pass2.py` (the Nominatim/Photon answers can change; the cached
     `cache/zone_geocode.json` makes it reproducible), then `build_estimated_traffic.py`; copy the `.model.json` to
     `backend/data/estimated_traffic/` if it changed
   - validation-v1: `snap_corridors.py` → `build_journey_times.py` → `build_records.py`. The Google times themselves
     **cannot be regenerated** by script: they are browser reads from 2026-11-25, kept in `raw/` and `journey_times.csv`
5. **Synthetic**: landuse-v1 (§5.1) → demand-v1 `--v2 --tag v2` (§5.2) → demand-v3 `feedback.py` (§5.4, optional).
6. **Checks**: the parity tests (`SyntheticDemandP14.test.ts`, the EstimatedTraffic fixture test) must reproduce the new
   outputs; re-run the project and official checks before changing any default (§6).

### 7.3 Known gaps

- **Hard-coded paths: fixed 2026-11-29.** The scripts had absolute `/workspace/work/…` paths (e.g. 15 in
  `build_synthetic_landuse.py`, 9 in `build_estimated_traffic.py`) and read the hourly profile from a worktree. The
  copies in `data-pipeline/` take every path from `urbanos_paths.py` (`URBANOS_DATA`, repo-relative `backend/data/…`);
  `grep -rn /workspace data-pipeline` gives 0 hits. validation-v1 used a byte-identical copy of `osm_index.db`
  (`cmp`, 2026-11-29); it now reads `OSM_INDEX`. The originals inside `urbanos-data/*/scripts/` still have the old
  paths; use the `data-pipeline/` copies.
- **Scripts are version-controlled since 2026-11-29** (`data-pipeline/`). The run-folder helpers that score and gate
  models (`score_p10.py`, `gen_record.py`, `choose.py`, `p16-run`/`p19-run` shell scripts) are still outside git.
- **No Pune OD matrix, no TAZ polygons, no hourly class counts after 2018, no ATMS volumes.** Zones are geocoded
  points; 82 % of building uses and 98.6 % of floors are rules [landuse-v1/README; demand-v1/method.md §8;
  raw/traffic-p10/README].
- **Assumed shapes** with no Pune source:
  - purpose trip lengths and departure times
  - NHB share, freight generation, student share
  - cordon station locations and EE pairing
  - growth rate 4.5 %/yr
- **CMP internal inconsistencies** kept, not reconciled (PCTR × population ≈ 1.3 crore vs 1.08 crore daily trips)
  [landuse-v1/method.md §8].
- **Third-party estimates**: Google times are Google's own estimates with wide ranges; counts are 2021 factored to
  2026; small samples (14 + 14 corridors, 16 + 16 sites) [VALIDATION_P13 §7].
- **Licences**: OpenCity/PMC, IMD, AutoDCR, Bhuvan stay internal; NASADEM's licence is UNKNOWN.
- **Gated data** not obtained (§3.5): CartoDEM, GSI geology, data.gov.in API, Copernicus Data Space, ERA5.
- **What would fix it**:
  - measured classified counts at cordon and screen lines (PMC / Traffic Police ATCS)
  - an OD survey
  - signal timing plans
  - carriageway widths
  - licensed link speeds
  
  RTI drafts are in `raw/traffic-p10/RTI_and_data_requests.md` and need the user's address / ₹10 fee
  [VALIDATION_P13 §7; HANDOVER §7].
