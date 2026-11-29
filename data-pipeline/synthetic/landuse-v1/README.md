# Pune SYNTHETIC land use and activity, v1 — label `synthetic` (demo only, not for decisions)

Built 2026-11-25 (IST) for the UrbanOS trip-demand demo. The user allowed synthetic data from assumptions and web sources
on 2026-11-25; real PMC data will replace it later. **Every row is labelled `synthetic` and has a `basis`.** Unknown values are
left blank, never 0. This folder is kept apart from the official data (`urbanos-data/raw`, `derived`) and the estimated data
(`urbanos-data/estimated`). Nothing in the app or in `backend/twincity.db` was changed.

Domain: lon 73.68–74.06, lat 18.40–18.72 (PMC, PCMC, the cantonments and the fringe, the same box as `estimated/traffic-v1`).
Base year: **2024** (CMP-2024 zone totals). Method and every assumption: `method.md`. Sources: `sources.json`.
Sanity report: `report/sanity_report.md` and `report/density_residents_jobs.png`.

## Files

| file | rows | what |
|---|---|---|
| `buildings.csv.gz` | 293,803 | every OSM building whose centroid is in the box: footprint, floors, height, use class, GFA, CMP zone, households, residents, jobs, education seats, retail GFA, flags, basis |
| `employers.csv` | 51 | major employment centres: location, employment capacity (web figure or synthetic), synthetic jobs in the footprint, shift timings, basis (49 in the box; Chakan and Ranjangaon MIDC listed as outside) |
| `zones_synthetic.csv` | 329 | every CMP-2024 zone; for the 272 zones with a point in the box: residents, households, resident workers, resident students, jobs (total and by sector), school / college seats, retail floor area, status |
| `trip_rates.json` | — | trip rates by purpose (HBW / HBE / HBO / NHB), per-capita rates, CMP trip-end model, mode shares (CMP 2024 and a 2026 metro adjustment), vehicle occupancy, PCU factors, trip lengths, hourly departure profiles by purpose; each item cited or marked assumed |
| `build_report.json` | — | counts, assumptions used, classification and floors basis counts, zone groups, anchors capped, totals vs Census 2011 |
| `sources.json` | — | every input (local path / URL) and what it was used for; sha256 of the outputs |
| `report/` | — | `sanity_report.md` (totals, totals vs Census 2011 / CMP, top 30 employers, diagnostics), `density_residents_jobs.png` |
| `cache/osm_landuse_pois.json.gz` | 9,068 polygons, 10,316 POIs | land-use / amenity polygons and activity POIs cut from the OSM extract (step 1) |
| `scripts/` | — | `extract_osm_landuse.py` (step 1, needs pyosmium), `build_synthetic_landuse.py` (step 2, standard library only), `make_sanity_report.py` (step 3, matplotlib) |

## City totals (272 in-box zones, 2024)

| | value |
|---|---|
| residents (= CMP-2024 zone population) | 9,070,224 |
| households | 2,632,789 |
| resident workers (CMP WFPR 2024) | 3,997,728 |
| resident students (assumed 22%) | 1,995,447 |
| jobs (= CMP-2024 zone employment) | 4,278,639 |
| school / college seats (floor-area rule) | 428,771 / 575,548 |
| retail floor area | 31.5 million m² |
| gross floor area of all OSM buildings (rule-based floors) | 336 million m² |

Against Census 2011 and the CMP-2024 projections (CMP Table 11): PMC zones 1–144 hold 41.6 lakh (CMP PMC 2024: 46.3 lakh;
the difference is the merged villages, which CMP numbers among the PMR zones); PCMC zones 147–208 hold 33.0 lakh (CMP 33.7);
cantonments 2.0 lakh (CMP 2.0); PMR fringe zones in the box 14.1 lakh. Census 2011: PMC 35.5 lakh (incl. villages merged later;
the old-limits ward table sums to 31.3 lakh), PCMC 17.3 lakh. Full table: `report/sanity_report.md`.

## Schema (main columns)

`buildings.csv.gz`: `osm_type, osm_id, lon, lat` (centroid) · `footprint_m2` · `building_tag`, `name` · `use_class`
(residential / office-IT / commercial-retail / industrial / education / health / hotel / mixed / other) and `use_class_basis`
(`osm-tag:…`, `osm-poi-inside:…`, `osm-landuse:<polygon id>…`, `assumed:…`) · `landuse_polygon` · `education_kind` (school/college) ·
`floors`, `floors_basis`, `height_m` · `gfa_m2` · `zone_no` (blank when the zone point is shared by several zones), `zone_group`,
`zone_dist_m` (distance to the zone point), `jurisdiction` · `households`, `residents`, `jobs` (blank = not allocated: zone point
outside the box) · `edu_seats`, `retail_gfa_m2` · `flags` (`residents_dense`: < 6 m² GFA per resident; `jobs_dense`: < 3 m² per
job) · `note` (anchored employer) · `label` · `basis`.

`zones_synthetic.csv`: `cmp_population_2024`, `cmp_employment_2024` (CMP exact) · `residents`, `jobs` (equal to CMP) ·
`*_allocated_to_buildings` (what the buildings carry) · `households`, `workers_resident`, `students_resident` · `jobs_it_office,
jobs_retail_commercial, jobs_industrial, jobs_education, jobs_health, jobs_hotel, jobs_mixed_other,
jobs_in_residential_class_buildings` (blank when no job-bearing building) · `school_seats, college_seats, retail_gfa_m2` ·
`status` · `label` · `basis`.

`employers.csv`: `employment_capacity` (blank = unknown) · `capacity_from_web` · `capacity_basis` · `anchor_requested_jobs`
(what the anchor tried to place) · `synthetic_jobs_in_footprint` (after zone reconciliation) · `osm_buildings_matched`,
`match_mode` (polygon / radius / none) · `shift_timings` (assumed by type) · `label`, `basis`.

## Reproduce (about 1 minute on 2 CPUs)

```
# from the repo root, with URBANOS_DATA set (see data-pipeline/README.md); outputs go to $URBANOS_DATA/synthetic/landuse-v1
pip install osmium matplotlib            # only steps 1 and 3 need them
python3 data-pipeline/synthetic/landuse-v1/scripts/extract_osm_landuse.py   # ~30 s
python3 data-pipeline/synthetic/landuse-v1/scripts/build_synthetic_landuse.py # ~20 s
python3 data-pipeline/synthetic/landuse-v1/scripts/make_sanity_report.py  # ~10 s
```

## Read before using

- **The buildings are only as complete as OSM.** 95% of the footprints are `building=yes` and 82% of use classes are an
  assumed default; floors are a rule for 98.6%. Areas OSM has not mapped carry no buildings (white cells on the map), and their
  zone's activity sits on whatever buildings are nearest that zone point.
- **Zone totals are exact; their placement is not.** CMP zones have no published boundaries: a building takes the nearest
  geocoded zone point (`estimated/traffic-v1/zones.csv`), so zone edges are Voronoi cells around estimated points. 17 groups of
  zones share one geocoded point and are allocated together.
- **Where web figures and CMP disagree, CMP wins.** Employer capacities from the web are placed first ("anchors") but never
  above 80% of the zone's CMP employment; at EON Kharadi (52,700 stated, zone 15,968), Magarpatta, the Hinjewadi phases and the
  PCMC MIDC zones the anchor was capped (`build_report.json: anchor_capped_by_zone_employment`).
- **About 64% of jobs sit on buildings classed residential, mixed or other** (untagged OSM buildings, which in Pune often have shops
  and workshops), so job locations are spread more than in reality; in job-heavy zones (Hinjawadi CT) ordinary buildings get
  several jobs each.
- Treat it as a demo input: it gives the demand model plausible land use everywhere, not a description of Pune.
