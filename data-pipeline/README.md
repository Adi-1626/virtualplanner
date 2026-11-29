# data-pipeline: the scripts that build UrbanOS's traffic, estimated and synthetic data

This folder holds the **code** that builds the files under `urbanos-data/`. The **data** (inputs and outputs) is not in
git; it is in the Google Drive folder **"UrbanOS data 2026-11-29"**. Method, sources, labels and validation rules for
each dataset: [`docs/urbanos/DATA_SOURCING_AND_SYNTHETIC_DATA.md`](../docs/urbanos/DATA_SOURCING_AND_SYNTHETIC_DATA.md).

Copied into git on 2026-11-29 from `urbanos-data/*/scripts/`. The only code changes are the paths (see "Paths" below);
everything else is as it was when the datasets were built.

## Layout (mirrors `urbanos-data/`)

| Folder | Scripts | Builds (under `$URBANOS_DATA/…`) | Label |
|---|---|---|---|
| `raw/traffic-p10/` | `parse_cmp2024.py`, `parse_dpr2021.py`, `parse_sk2022.py`, `pg.py` (page grep helper: `pg.py FILE.txt REGEX`) | `raw/traffic-p10/csv/*.csv` from the pdftotext copies in `raw/traffic-p10/pdf/` | official |
| `estimated/traffic-v1/` | `geocode_zones.py`, `geocode_zones_pass2.py`, `build_estimated_traffic.py` | `estimated/traffic-v1/` (segments, hourly, zones, `.model.json`, report) | estimated |
| `estimated/validation-v1/` | `snap_corridors.py`, `build_journey_times.py`, `build_records.py`; `checks/dircheck.py`, `checks/parcheck.py` (read-only record checks, see its CHANGELOG) | `estimated/validation-v1/` (`corridors_snapped.json`, `journey_times.csv`, `counts.csv`, `records.json`, `split.json`) | estimated |
| `synthetic/landuse-v1/` | `extract_osm_landuse.py`, `build_synthetic_landuse.py`, `make_sanity_report.py` | `synthetic/landuse-v1/` (buildings, zones, employers, trip rates, report) | synthetic |
| `synthetic/demand-v1/` | `build_demand.py` | `synthetic/demand-v1/out/pune_synthetic_demand_v{1,2,3}.json` (+ parity fixtures, reports) | synthetic |
| `synthetic/demand-v3/` | `build_demand.py` (v2 code + `--impedance-in`, `--dump-od-hour`), `feedback.py` | `synthetic/demand-v3/out/pune_synthetic_demand_v4.json` | synthetic |

Each folder also has a reference copy of the dataset's `README.md`, `method.md`, `sources.json` (and `CHANGELOG.md`,
`RTI_and_data_requests.md` where they exist), plus `validation-v1/scripts/corridors_draft.json` (the hand-written
corridor list). In these copies the old sandbox path prefixes were rewritten to `$URBANOS_DATA/` and `<repo>/`. The
scripts read and write the files **in the data folder**, not these copies; `landuse-v1/sources.json` is rewritten by
its build.

Not here, because they are already in git elsewhere: the official GIS pipelines (`backend/datasets/pipelines/*.py`,
DEVELOPER_HANDBOOK §2.5), the OSM index build (`backend/osm/build_index.py`), study-area cut and gateway balancing
(`frontend/src/engine/demand/syntheticDemand.ts`).

## Setup

1. Download the Google Drive folder **"UrbanOS data 2026-11-29"**. It has one zip per dataset in `raw/` and
   `derived/`, plus `other/estimated.zip` and `other/synthetic.zip`. Every zip stores paths from the data root
   (`raw/traffic-p10/…`, `estimated/traffic-v1/…`), so unzip **all** of them into one folder next to the repo:
   ```
   mkdir ../urbanos-data && cd ../urbanos-data
   for z in /path/to/download/{raw,derived,other}/*.zip; do unzip -q -o "$z"; done
   ```
   You get `urbanos-data/{raw,derived,estimated,synthetic}/`. Only `raw/traffic-p10`, `derived/pmc_admin_wards_2017`,
   `derived/pmc_rivers`, `derived/census2011_pune_wards`, `estimated/` and `synthetic/` are needed by these scripts.
2. Point the scripts at it (skip this if it is at `../urbanos-data`, the default):
   ```
   export URBANOS_DATA=/abs/path/to/urbanos-data
   ```
   The backend uses its own variable `URBANOS_DATA_DIR` for the same folder; set both to the same path.
3. OSM: the traffic-v1, validation-v1, landuse-v1 and demand scripts read `backend/data/osm/osm_index.db` (and step 1
   of landuse-v1 reads `western-zone-latest.osm.pbf`). These are gitignored; build them from `backend/` with
   `python -m osm.build_index`, or point at existing copies with `OSM_INDEX=…` / `OSM_PBF=…`. Every existing output
   was built on the 2026-11-02 Geofabrik extract; a newer extract gives different numbers.
4. Python 3.10+ and:
   ```
   pip install numpy            # synthetic/demand-v1, demand-v3, landuse-v1 make_sanity_report.py
   pip install osmium           # synthetic/landuse-v1 extract_osm_landuse.py only
   pip install matplotlib       # synthetic/landuse-v1 make_sanity_report.py only
   ```
   Everything else is the standard library. `pdftotext` (poppler) and `tesseract` are needed only to recreate the
   `.txt` copies of the PDFs in `raw/traffic-p10/pdf/`.
5. Check the paths resolve:
   ```
   python3 data-pipeline/urbanos_paths.py
   ```

## Paths

All paths come from [`urbanos_paths.py`](urbanos_paths.py):

| Name | Default | Override |
|---|---|---|
| data root | `<repo>/../urbanos-data` | `URBANOS_DATA` |
| OSM index | `<repo>/backend/data/osm/osm_index.db` | `OSM_INDEX` |
| OSM extract | `<repo>/backend/data/osm/western-zone-latest.osm.pbf` | `OSM_PBF` |
| hourly profile | `<repo>/backend/data/diurnal/pune_hourly_profile_v1.json` (in git) | — |
| geocoder User-Agent | `UrbanOS-VirtualPlanner/0.1 (+https://github.com/Adi-1626/virtualplanner)` | `URBANOS_GEOCODE_UA` (put your contact in it; Nominatim's policy asks for one) |

Scripts can be run from any folder. Scripts that used paths relative to their dataset folder (`parse_*.py`,
`build_journey_times.py`) now change into `$URBANOS_DATA/<tier>/<dataset>` first.

## Run order (from the repo root)

Rebuilding overwrites the files in `$URBANOS_DATA`. Back them up first if you want to compare.

```
# 1. official traffic tables (needs raw/traffic-p10/pdf/*.txt)
python3 data-pipeline/raw/traffic-p10/scripts/parse_cmp2024.py
python3 data-pipeline/raw/traffic-p10/scripts/parse_dpr2021.py
python3 data-pipeline/raw/traffic-p10/scripts/parse_sk2022.py

# 2. estimated traffic-v1 (geocoding is cached in estimated/traffic-v1/cache/zone_geocode.json; only re-run it to refresh)
python3 data-pipeline/estimated/traffic-v1/scripts/geocode_zones.py [BUDGET]     # network, 1 request/s
python3 data-pipeline/estimated/traffic-v1/scripts/geocode_zones_pass2.py        # network
python3 data-pipeline/estimated/traffic-v1/scripts/build_estimated_traffic.py    # ~25 s
#    then copy estimated/traffic-v1/pune_estimated_traffic_v1.model.json to backend/data/estimated_traffic/pune_estimated_traffic_v1.json if it changed

# 3. estimated validation-v1 (the Google typical times are browser reads from 2026-11-25 and cannot be regenerated)
python3 data-pipeline/estimated/validation-v1/scripts/snap_corridors.py
python3 data-pipeline/estimated/validation-v1/scripts/build_journey_times.py
python3 data-pipeline/estimated/validation-v1/scripts/build_records.py

# 4. synthetic land use v1
python3 data-pipeline/synthetic/landuse-v1/scripts/extract_osm_landuse.py        # ~30 s, pyosmium
python3 data-pipeline/synthetic/landuse-v1/scripts/build_synthetic_landuse.py    # ~20 s
python3 data-pipeline/synthetic/landuse-v1/scripts/make_sanity_report.py         # ~10 s, matplotlib

# 5. synthetic demand (v2 is the app's default asset)
python3 data-pipeline/synthetic/demand-v1/scripts/build_demand.py --v2 --tag v2  # ~1-4 min, numpy
#    also: (no flag) --tag v1; --v3 --tag v3 (not chosen); --beta-mult X; --reuse-impedance

# 6. optional: demand v4 with congested-time feedback (not adopted as default)
python3 data-pipeline/synthetic/demand-v3/scripts/feedback.py --rounds 3 --iters 8   # ~9 min on 2 CPUs
```

The backend serves the synthetic asset from `$URBANOS_DATA_DIR/synthetic/demand-v1/out/` (override
`URBANOS_SYNTHETIC_DEMAND_DIR`). After any rebuild, re-run the parity tests (`SyntheticDemandP14.test.ts`, the
EstimatedTraffic fixture test) and the project and official checks before changing a default
(DATA_SOURCING_AND_SYNTHETIC_DATA.md §6).
