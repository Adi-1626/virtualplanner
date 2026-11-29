# validation-v1 changelog (estimated project-check records, p13)

## 2026-11-25: divided / twin carriageway record fix (data correctness, not tuning)

Found during p14: the DPR 2021 screen-line counts are **site totals over every carriageway** (`both_directions = yes (site
total)`), but two count records did not give the model every carriageway of the site.

- **cnt_sl_21 Magarpatta (Mundhwa) River Bridge** (calibration): the p10 anchor matched only OSM way 116839303, one northbound
  one-way carriageway. In OSM the crossing is four one-way bridge carriageways: northbound 116839303 and 756417284,
  southbound 568009405 and 756417279 (OSM index of 2026-11-02, `western-zone-latest.osm.pbf`). The record compared a
  two-way total (10,963 motor vehicles/h at 09:00) with one direction of one bridge. Fixed: the three other ways added,
  grouped into two carriageway pairs (`count.carriageways`).
- **cnt_sl_23 Harris Bridge + New Harris Bridge** (hold-out): the ways were all matched, but the two bridges are separate
  divided roads side by side; the project check took the busiest way per direction across both bridges (one cross-section
  per direction), i.e. one bridge. Fixed: `count.carriageways` lists the two bridges; the modelled count is the sum over
  the carriageway groups of the per-direction cross-section count (`sectionCountGrouped`, projectCheck.ts).

How it was found / checked for every count record (scripts now in `data-pipeline/estimated/validation-v1/scripts/checks/`): `dircheck.py` flags records whose
ways cover only one direction of travel (only cnt_sl_21) and lists nearby same-class opposite one-way ways; `parcheck.py`
flags same-direction ways that overlap along the road at a lateral offset > 6 m (twin carriageways). Flags left unchanged:
cnt_sl_08 HK Firodia (37 m of overlap with a ramp), cnt_mb_03 Spine Road (service-road / slip pieces of one corridor; not
a twin road), cnt_oc_08 NDA Road (pieces 2.2 km apart, sequential, not parallel).

Targets, split (seed 13), criteria and every other record are unchanged; build_records.py reproduces the file (EXTRA_WAYS,
CARRIAGEWAYS). Previous files were kept in the p14-final run folder on the dev sandbox (`vv1_backup/`, not in git). Applied equally to every model scored after
this date (the p13 baseline is re-scored with the same records).
