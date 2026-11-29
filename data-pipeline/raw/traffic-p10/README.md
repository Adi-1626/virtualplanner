# traffic-p10 — official data for traffic calibration (TRAFFIC_CALIBRATION_P9 §7)

Retrieved on 2026-11-23 (IST). Official sources only. PDFs were read with pdftotext; the scanned police notes were read by OCR (tesseract mar+eng). Full provenance, hashes and terms are in `sources.json`. Parsers are in `scripts/` (run them from this folder: `python3 scripts/parse_cmp2024.py` etc.).

## CSV outputs (`csv/`)
| file | what | year/basis | checks |
|---|---|---|---|
| `ALL_counts_long.csv` | Every count below in long form: site, direction, date, hour, class, count, unit, pdf_page, source_url | mixed | — |
| `dpr2021_counts_screenline_cordon_midblock_tmc.csv` | **Observed counts, Nov–Dec 2021** (UMTC, videographic). 30 screen-line sites (16 h, 06–22) and 19 outer-cordon (24 h), each by class (2W/4W/3W/Bus/Goods/NMT/Others) with peak hour. 13 mid-blocks (16 h). 27 intersections (16 h total entering, by class, with peak hour). Also the CMP-2018 count at each SL/OC site | 2021 observed | SL total matches the published 23,22,333; class sums match totals |
| `cmp2018_observed_counts_via_swargate_katraj_dpr.csv` | **CMP-2018 observed counts**: 59 screen-line sites (16 h), 18 cordon (24 h), 15 mid-block (16 h); vehicles + PCU | c. 2017–18 observed | NS/EW/cordon totals match the published totals; the printed mid-block total is wrong in the source |
| `cmp2024_screenline_63_sites.csv` | CMP update (Oct 2024) Table 2-45: 63 screen-line sites (all PMC river bridges incl. Sambhaji, Z-Bridge, Bhide, Dengale, Shivaji, Sangam 1/2, Yerwada 1/2, plus ROB/RUB/LC), with totals, peak hour and peak PCU | base year 2024 (**mostly synthesized**, see `basis_inferred`) | 63/63 rows |
| `cmp2024_inner_cordon_18_sites.csv`, `cmp2024_midblock_18_sites.csv` | Tables 2-43 / 2-46 | base 2024 | 18/18 rows each |
| `cmp2024_screenline_cordon_validation_by_class.csv` | Tables 3-4/3-5/3-7/3-8: observed vs modelled PCU by direction (N→S, S→N, E→W, W→E) and class, summed over the screen line or cordon | 2024 model | — |
| `cmp2024_zone_population_employment_2024.csv` | **329 traffic zones: population and employment in 2024** (Annex 2.1/2.2; zones 1–~100 are central PMC) | 2024 estimate | sums equal the published totals 1,03,78,004 / 45,68,932 exactly |
| `swargate_katraj_dpr2022_corridor_peak_hour_counts.csv` | AM/PM peak-hour vehicles and PCU at 15 mid-blocks on the Swargate–Katraj corridor | DPR Dec 2022 (survey date not stated) | 15/15 |

**Important — `basis_inferred` (my inference, not stated in the report):**
- At 45 of the 51 sites that match CMP-2018, the 2024 Table 2-45 figure is 1.26–1.35 times the CMP-2018 observed count. These figures are factored, not re-counted.
- The 8-hour sites (Sambhaji, Shivaji, Rajiv Gandhi, Western Bypass after Warje, Sangam 2, Yerwada 1/2, Kaspate Wasti, Nashik Phata) do not follow that ratio and have peak shares of 14–17%. They look like 2024 re-counts of 8 hours, so their totals are 8-hour totals, not daily.

**No source publishes hourly profiles per site.** Only 16 h or 24 h totals, class splits and one peak hour are published.

## Other downloads
- `pmc_opendata/`: PMC open data portal.
  - 431 "Traffic Details" holds only 156 traffic-signal points, no counts.
  - 275 is the Census 2011 ward table, with ward office and name.
  - 288 is a raster map of the 76 wards, not georeferenced.
  - 312 gives one point per prabhag, no polygons.
  - 426 is road length by prabhag (2017); 432 is PMPML data for 2007–11.
- `punepolice/`: Traffic Branch press notes (OCR text included).
  - 17/11/2026: Bhide bridge is closed from 17/11/2026 23:00 until further orders. **The note calls Z-Bridge two-wheeler only** ("झेड ब्रिज (दुचाकी) … केवळ दुचाकी वाहनांनी").
  - 18/11/2026: Katraj Dairy chowk changes, and the Prayeja City underpass diversion.
- `pdf/`: CMP update 2024, DPR Phase-2 Part 1 (2021 surveys), DPR Line 4/4A, Swargate–Katraj DPR, PCMC–Nigdi DPR, PMC DP traffic report (2011), Pune Smart City ATMS deck (Feb 2024).

## Not found as public / official
- Hourly counts by class at any Pune site, from 2018 onward.
- Pune Smart City ATMS detector volumes.
- Pune Traffic Police counts.
- The CMP-2018 report and annexures on pmc.gov.in or pmrda.gov.in (only third-party copies exist).
- TAZ and census-ward boundary GIS.
- The current Sambhaji bridge standing order (only news reports of a provisional October 2019 order).

Draft requests for all of these are in `RTI_and_data_requests.md`.
