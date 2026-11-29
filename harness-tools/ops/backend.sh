#!/bin/bash
# backend.sh [PORT]: start the app backend from $WT/backend on a COPY of the project DB ($URBANOS_DB_COPY, never
# backend/twincity.db), detached (setsid). PORT default 8424 (p17-p20; p13 used 8413, p16 8418). SYNDIR=dir overrides the
# synthetic demand folder (e.g. $URBANOS_DATA/synthetic/demand-v3/out for demand v4). Log: $LOG, default $URBANOS_RUNS/backend-PORT.log.
# Ported from p19-run/backend.sh (same env and command; port, DB and log now configurable).
. "$(dirname "$0")/../env.sh"
P=${1:-${PORT:-8424}}; LOG=${LOG:-$URBANOS_RUNS/backend-$P.log}
case "$(realpath -m "$URBANOS_DB_COPY")" in "$(realpath -m "$WT/backend/twincity.db")"|"$(realpath -m "$REPO/backend/twincity.db")")
  echo "refusing: URBANOS_DB_COPY points at backend/twincity.db; use a copy" >&2; exit 2;; esac
[ -f "$URBANOS_DB_COPY" ] || { echo "missing DB copy $URBANOS_DB_COPY (cp backend/twincity.db there first)" >&2; exit 2; }
mkdir -p "$(dirname "$LOG")"
"$HT/ops/killport.sh" $P >/dev/null 2>&1
cd "$WT/backend"
env ${SYNDIR:+URBANOS_SYNTHETIC_DEMAND_DIR=$SYNDIR} URBANOS_DATA_DIR="$URBANOS_DATA" ${URBANOS_PYDEPS:+PYTHONPATH=$URBANOS_PYDEPS} TWINCITY_OSM_INDEX="$OSM_INDEX" DATABASE_URL="sqlite:///$URBANOS_DB_COPY" setsid -f python3 -m uvicorn main:app --host 127.0.0.1 --port $P > "$LOG" 2>&1 < /dev/null
