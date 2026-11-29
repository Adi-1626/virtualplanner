# harness-tools — scripts that run, score and gate the model

The validation and city-wide harnesses themselves are tests in the repo (`frontend/src/engine/testing/NetworkValidation.test.ts`,
`P13Validation.test.ts`, `P14Validation.test.ts`, `P16Citywide.test.ts`, opt-in by env). The scripts here drive them in
memory-safe chunks, score the JSONL they write, apply the pre-registered adoption rules and run the gates. Until 2026-11-29
they lived only in the dev sandbox's run folders (`p9-run`, `p10-run`, `p13-run`, `p14-final`, `p16-run` ... `p20-run`,
`merge-run`, `vp-sev-e2e`); they are ported here with every hard-coded path replaced by the variables below. Behaviour is
otherwise the same (checked: see *Verification*). Data and run outputs are never in git.

## Layout

| Folder | Script | What it does | Ported from |
|---|---|---|---|
| `.` | `env.sh` | Sourced by every shell script: resolves all paths (table below). | new |
| `.` | `harness_paths.py` | The same for Python; `python3 harness-tools/harness_paths.py` prints every path and whether it exists. | new |
| `ops/` | `backend.sh [PORT]` | Starts the backend from `$WT/backend` on the DB **copy** `$URBANOS_DB_COPY` (refuses `backend/twincity.db`), detached. `SYNDIR=` overrides the synthetic demand folder. | p19-run/backend.sh |
| `ops/` | `killport.sh PORT` | Kills a uvicorn / http.server started on PORT (used by `backend.sh`). | vp-sev-e2e/killport.sh |
| `ops/` | `gates.sh` | Resumable gates: tsc, oxlint, vite build, vitest in chunks of 20 files (`--maxWorkers=1`), pytest. Logs `$OUT/gates/gate-*.log`. | merge-run/gates.sh |
| `ops/` | `quick.sh FILES...` | A few vitest files under the heavy lock. | merge-run/quick.sh |
| `ops/` | `dump_db.py [DB] [OUT]` | City objects of a DB copy → the JSON the harnesses read (`$URBANOS_VAL_DB`). | p9-run/dump.py |
| `validation/` | `run_val.sh TAG [SUPPLY]` | Official 15-site check (NetworkValidation) + scoring. `EST=1` = estimated traffic (p10). Backend on `PORT` (8413). | p13-run/run_val.sh (+ p10 EST switch) |
| `validation/` | `official.sh [TAG]` | Official 15-site check with the synthetic demand: starts the backend on 8424, runs, scores. `SYNDIR=` for demand v4. | p18-run/official.sh, p19-run/officialv4.sh |
| `validation/` | `score.py RUN.area.jsonl` | Scores a 15-site run against the official counts (GEH, flow, river screen line). | p9-run/score.py |
| `validation/` | `score_p10.py RUN.area.jsonl [--json OUT]` | Both bases: (A) official counts (`score.py`), (B) estimated 2026 targets (`traffic-v1/anchors.csv`). | p10-run/score_p10.py |
| `validation/` | `run_p13.sh TAG MODE` | p13 project-check harness (estimated journey times + counts, `records.json`). | p13-run/run_p13.sh |
| `validation/` | `build_chunks_p13.sh` | Builds the p13 record-area caches `v1_cN.cache` from `chunks_p13.txt`. | p13-run/build_chunks.sh |
| `validation/` | `show_p13.py RUN.jsonl [EVAL] [-v]` | Prints a p13 eval (calibration / hold-out JT, counts, river). | p13-run/show.py |
| `validation/` | `gen_record.py ...` | Writes `frontend/src/engine/calibration/projectValidationRecord.ts` from recorded p13 runs (never by hand). | p13-run/gen_record.py |
| `validation/` | `p13rescore.sh`, `p13_record_patch.py` | Re-run of the two records changed by the 2026-11-25 record fix and the patch of the p13 record. | p14-final/ |
| `validation/` | `cal.sh TAG MODE [env]` | P14Validation project check per p13 cache chunk (screens, 60-iteration evals). | p16-run/cal.sh |
| `validation/` | `merge.mjs OUT NAME IN...` | Merges the per-chunk lines of one eval into one line and scores it with the repo's `projectCheck.ts`. Run with `node --experimental-strip-types`. | p19-run/merge.mjs (pc.ts = projectCheck.ts) |
| `validation/` | `pscore.py MERGED...` | Project-check summary (J, calibration / hold-out JT, counts, river). | p19-run/pscore.py |
| `validation/` | `runs_before.json`, `chunks_p13.txt`, `p13_sets.json` | Config: the 15 official-site run definitions, the p13 record chunks, the p13 default / tuned_s1 sets. | p9-run, p13-run, p14-final |
| `citywide/` | `build.sh` | Builds the 41 city-wide area caches `c1..c9.cache` (5 areas per chunk, `chunks.txt`). Backend on 8418. | p16-run/build.sh |
| `citywide/` | `all_run.sh TAG [CHUNKS] [ONLY]` | Full city-wide harness, 41 areas × 09/14/19/23 h = 164 area-hours, access nodes + micro-simulation, resumable per chunk. | merge-run/all_run.sh (= p19/p20) |
| `citywide/` | `mzg.sh [TAG]` | `all_run.sh` with the adopted defaults (meter, pockets off, fix E entry give-way, fix G room-any-lane). | merge-run/mzg.sh, p19-run/chain6.sh |
| `citywide/` | `eval.sh TAG [env]` | p16 harness, static bands by default (add `P16_MICRO=1`). | p16-run/eval.sh |
| `citywide/` | `dump.sh TAG CHUNK ONLY HOURS` | Harness on a few areas / hours writing micro-simulation dumps. | p18-run/dump.sh |
| `citywide/` | `adopt.py NEW [REF...]` | Pass / band totals and the adoption test vs references (default `p17-run/final.jsonl`, `p18-run/mz.jsonl`). | merge-run/adopt.py |
| `citywide/` | `ident.py NEW REF` | Row-by-row identity of two runs (every non-timing field). | merge-run/ident.py |
| `citywide/` | `newfail.py NEW [REF]` | Per band, rows newly failing / fixed vs REF (default `p19-run/mzg.jsonl`). | p20-run/newfail.py |
| `citywide/` | `p17tables.py BASE NEW...` | Markdown tables: pass by stratum × hour, band failures by hour. | p17-run/p17tables.py |
| `citywide/` | `r3cmp.py SETS... [--common]` | Pass counts with R3 under the pre-registered and the changed measure. | p16-run/r3cmp.py |
| `citywide/` | `choose.py` | Applies RULE_p16 mechanically (run inside the run folder) → `choice.json`, `sets_final.json`. | p16-run/choose.py |
| `citywide/` | `gen_record_p16.py ...` | Writes `frontend/src/engine/calibration/syntheticDemandRecord.ts` from recorded runs. | p16-run/gen_record_p16.py |
| `citywide/` | `classify.py`, `classify2.py`, `classify3.py` | Evidence classes for every failing area-hour × band (p18 first and second level, p19 undiagnosed rows). | p18-run/, p19-run/ |
| `citywide/` | `supplyscan.mjs`, `owscan.mjs`, `lanecheck.mjs` | Read-only scans of the area caches (OSM lanes / one-way tags vs the model's lane counts). | p19-run/ |
| `rules/` | `RULE_p15_attempt1.md`, `RULE_p15_attempt2.md`, `RULE_p16.md`, `RULE_p19.md`, `RULE_p20.md` | The pre-registered selection / adoption rules, verbatim (written before the runs they judge). | p15-run, p16-run, p19-run, p20-run |

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `URBANOS_DATA` | `../urbanos-data` next to the repo | Data folder (raw/ derived/ estimated/ synthetic/), the same as for `data-pipeline/` (see its README for the Google Drive copy). |
| `URBANOS_RUNS` | `../urbanos-runs` next to the repo | Run outputs and run-time inputs, in the original layout: `p9-run/`, `p13-run/`, `p16-run/`, `p17-run/`, `p18-run/`, `p19-run/`, `p20-run/`, `merge-run/`. Point it at the old sandbox's work folder and every script reads and writes the same files as before. |
| `OUT` | per script (the run folder it came from, under `URBANOS_RUNS`) | Output folder of one script run. Set it for new runs so reference outputs are not overwritten. |
| `URBANOS_LOCK` | `$URBANOS_RUNS/heavy.lock` | Lock file for `flock`: one heavy step at a time (the sandbox had 2 CPUs / 8 GB). On a bigger machine give parallel jobs different lock files. |
| `URBANOS_P16_CACHES` | `$URBANOS_RUNS/p16-run` | City-wide area caches `c1..c9.cache` (built by `citywide/build.sh`). |
| `URBANOS_P13_CACHES` | `$URBANOS_RUNS/p13-run` | p13 record-area caches `v1_c*.cache`. |
| `URBANOS_DB_COPY` | `$URBANOS_RUNS/p16-run/db/twincity.db` | Copy of the project database the harness backend uses. Never `backend/twincity.db` (`ops/backend.sh` refuses it). |
| `URBANOS_VAL_DB` | `$URBANOS_RUNS/p9-run/db_dump.json` | JSON dump of the city objects (`ops/dump_db.py`), read by every harness as `*_DB`. |
| `URBANOS_VAL_RUNS` | `harness-tools/validation/runs_before.json` | The 15 official-site run definitions. |
| `OSM_INDEX` | `backend/data/osm/osm_index.db` | OSM index for the backend (build with `python -m osm.build_index` in `backend/`). |
| `URBANOS_PYDEPS` | empty | Optional extra `PYTHONPATH` (a `pip install --target` folder) for the backend and pytest. |
| `WT` | the repo root | Checkout whose `frontend/` and `backend/` are run, tested and (by the record generators) written to. Set it to test another worktree. |
| `PORT` | per script (8413 p13, 8418 p16 build / cal, 8424 official) | Backend port. |
| `EXTRA`, `ASSET`, `SET`, `ACC`, `CACHE_DIR`, `SYNDIR`, `EST`, `RECORDS`, `CACHES` | unset | Harness switches, as before (see each script's header). |

## Reproduce the 41-area, 164 area-hour run and score it

Prerequisites: `frontend/` with `npm install`, backend Python deps, `$URBANOS_DATA` with
`synthetic/demand-v1/out/pune_synthetic_demand_v2.json` and `trip_ends.csv.gz`, and the OSM index.

```bash
export URBANOS_DATA=~/urbanos-data URBANOS_RUNS=~/urbanos-runs
mkdir -p $URBANOS_RUNS/p16-run/db $URBANOS_RUNS/p9-run/db
cp backend/twincity.db $URBANOS_RUNS/p16-run/db/twincity.db         # a COPY; the harness never touches backend/twincity.db
cp backend/twincity.db $URBANOS_RUNS/p9-run/db/twincity.db
python3 harness-tools/ops/dump_db.py                                  # -> $URBANOS_RUNS/p9-run/db_dump.json
URBANOS_DB_COPY=$URBANOS_RUNS/p16-run/db/twincity.db harness-tools/ops/backend.sh 8418; sleep 15
harness-tools/citywide/build.sh                                       # 9 chunks -> p16-run/c1..c9.cache (once)
harness-tools/ops/killport.sh 8418
OUT=$URBANOS_RUNS/my-run harness-tools/citywide/mzg.sh                # 164 rows -> my-run/mzg.jsonl (~30 min on 2 CPUs; resumable)
python3 harness-tools/citywide/adopt.py $URBANOS_RUNS/my-run/mzg.jsonl # expect 51/164 (D1 33, D2 80, M1 20, M2 37, N2 4, R3 56)
python3 harness-tools/citywide/ident.py $URBANOS_RUNS/my-run/mzg.jsonl $URBANOS_RUNS/p19-run/mzg.jsonl   # if you have the reference
python3 harness-tools/citywide/p17tables.py $URBANOS_RUNS/p18-run/mz.jsonl $URBANOS_RUNS/my-run/mzg.jsonl
python3 harness-tools/citywide/classify2.py $URBANOS_RUNS/my-run/mzg.jsonl > cls.md
```

Official 15-site check of the same code: `OUT=$URBANOS_RUNS/my-run harness-tools/validation/official.sh` →
`official.score.txt` (adopted defaults: 1/15 GEH < 5, river +44.0 %; compare with `p18-run/official.score.txt`).
Gates: `OUT=$URBANOS_RUNS/my-run harness-tools/ops/gates.sh` (expect tsc 0, oxlint 0 errors, build ok, vitest and pytest all pass).

Note: the reference run files (`p17-run/final.jsonl`, `p18-run/mz.jsonl`, `p19-run/mzg.jsonl`, the area caches, `db_dump.json`)
are outputs, not in git. Without them `adopt.py` needs the references as arguments; with a fresh cache build the pass
count should be reproduced, but only the old caches were verified to give 51/164 row-for-row.

## Adoption rule (how a change becomes a default)

1. Write the rule before running: a `RULE_*.md` in the run folder with the reference run, the candidates, the bands and
   the stop rule (copies in `rules/`; the phase docs quote them verbatim). Bands and thresholds
   (`frontend/src/engine/testing/citywide/citywideBands.ts`) are never moved.
2. Run the candidate on all 164 area-hours (`all_run.sh` with its switches in `EXTRA`).
3. `adopt.py NEW REF`: adopted only if the total pass count goes **up** and **no band** has more failing area-hours than the
   reference (it prints `ADOPT` or `no`, the bands that got worse, and the rows that flipped). From p20 on the reference is
   `p19-run/mzg.jsonl` (51/164).
4. Where the rule says so (demand or anything the official check sees): the project hold-out and the official 15-site check
   must not get worse (`official.sh` + `score_p10.py`; RULE_p19 Step A).
5. Gates pass on the HEAD that changes the default (`ops/gates.sh`). Generated records (`gen_record*.py`) are only ever
   written from recorded runs.

## Verification (2026-11-29, with `URBANOS_RUNS` pointed at the old sandbox run folders; read-only)

- `py_compile` on every `.py`, `bash -n` on every `.sh`, `node --check` on every `.mjs`: all pass; no absolute sandbox paths.
- `adopt.py p19-run/mzg.jsonl` → **51/164** (D1 33, D2 80, M1 20, M2 37, N2 4, R3 56), `ADOPT` vs p17 final (48);
  `ident.py merge-run/mzg.jsonl p19-run/mzg.jsonl` → 164 identical rows, 0 differing.
- `score_p10.py p18-run/official.area.jsonl` → text and JSON byte-identical to `p18-run/official.score.txt/.json`.
- `classify2.py` / `classify3.py` on `p19-run/mzg.jsonl` → identical to `p20-run/cls_mzg.md` / `cls3_mzg.md`;
  `classify3.py` (default input) identical to `p19-run/classify3.md`; `r3cmp.py` identical to `p16-run/r3cmp.txt`;
  `choose.py` → identical `choice.json`; `merge.mjs` re-merge of `fin60.v1_c*.jsonl` identical to `fin60.merged.jsonl`
  (apart from summed timings).
- No harness or simulation was run for this port.

## Not ported (one-off or superseded)

Per-phase chains and resume queues (`chain*.sh`, `resume*.sh`, `queue*.sh`, `pipeline*.sh`), one-off diagnostics
(`diag*.sh`, `fixchk*.sh`, `m1diag.sh`, `r3diag*.sh`, `jq*.sh`, `probe.sh`), the p13 SPSA tuning pipeline (`pipeline3.sh`,
the commands are in VALIDATION_P13 §8), older copies of the same scripts in earlier run folders (`p17-run/all_run.sh`,
`p19-run/all_run.sh` ... differ only in folders), and the browser e2e drivers (`p1x-e2e/`). They remain in the sandbox
run folders and in the docs that cite them.
