# env.sh — sourced by every harness-tools shell script (never run on its own). One place for every path.
# Each variable can be set before calling a script; unset ones get the defaults below. See harness-tools/README.md.
#
#   REPO                 repo root: git rev-parse from this folder (URBANOS_REPO overrides)
#   WT                   checkout whose frontend/ and backend/ are run and tested (default: REPO)
#   URBANOS_DATA         data folder (raw/ derived/ estimated/ synthetic/), default ../urbanos-data next to the repo
#   URBANOS_RUNS         run outputs and run-time inputs, default ../urbanos-runs next to the repo. Its layout is the
#                        original one: p9-run/, p13-run/, p16-run/, p17-run/, p18-run/, p19-run/, p20-run/, merge-run/ ...
#   URBANOS_LOCK         lock file serialising heavy steps (flock), default $URBANOS_RUNS/heavy.lock
#   URBANOS_P16_CACHES   city-wide area caches c1..c9.cache (citywide/build.sh), default $URBANOS_RUNS/p16-run
#   URBANOS_P13_CACHES   p13 record-area caches v1_c*.cache (validation/build_chunks_p13.sh), default $URBANOS_RUNS/p13-run
#   URBANOS_DB_COPY      COPY of the project database the harness backend runs on (never backend/twincity.db),
#                        default $URBANOS_RUNS/p16-run/db/twincity.db
#   URBANOS_VAL_DB       JSON dump of that database's city objects (ops/dump_db.py), default $URBANOS_RUNS/p9-run/db_dump.json
#   URBANOS_VAL_RUNS     the 15 official-site run definitions, default harness-tools/validation/runs_before.json
#   OSM_INDEX            OSM index the backend reads, default backend/data/osm/osm_index.db (same as data-pipeline/)
#   URBANOS_PYDEPS       optional extra PYTHONPATH for the backend / pytest (a pip --target folder), default empty

HT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="${URBANOS_REPO:-$(git -C "$HT" rev-parse --show-toplevel 2>/dev/null || (cd "$HT/.." && pwd))}"
_UP="$(cd "$REPO/.." && pwd)"
: "${WT:=$REPO}"
: "${URBANOS_DATA:=$_UP/urbanos-data}"
: "${URBANOS_RUNS:=$_UP/urbanos-runs}"
: "${URBANOS_LOCK:=$URBANOS_RUNS/heavy.lock}"
: "${URBANOS_P16_CACHES:=$URBANOS_RUNS/p16-run}"
: "${URBANOS_P13_CACHES:=$URBANOS_RUNS/p13-run}"
: "${URBANOS_DB_COPY:=$URBANOS_RUNS/p16-run/db/twincity.db}"
: "${URBANOS_VAL_DB:=$URBANOS_RUNS/p9-run/db_dump.json}"
: "${URBANOS_VAL_RUNS:=$HT/validation/runs_before.json}"
: "${OSM_INDEX:=$REPO/backend/data/osm/osm_index.db}"
: "${URBANOS_PYDEPS:=}"
export HT REPO WT URBANOS_DATA URBANOS_RUNS URBANOS_LOCK URBANOS_P16_CACHES URBANOS_P13_CACHES URBANOS_DB_COPY \
  URBANOS_VAL_DB URBANOS_VAL_RUNS OSM_INDEX URBANOS_PYDEPS
mkdir -p "$(dirname "$URBANOS_LOCK")" 2>/dev/null || true
unset _UP
