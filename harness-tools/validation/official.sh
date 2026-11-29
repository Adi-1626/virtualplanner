#!/bin/bash
# official.sh [TAG]: official 15-site check with the synthetic demand (VAL24_SYNTHETIC=1) on $WT HEAD: starts the backend on
# port 8424 (ops/backend.sh, DB COPY $URBANOS_DB_COPY), runs NetworkValidation, scores with score_p10.py.
# Output ${OUT:-$URBANOS_RUNS/p18-run}/TAG.area.jsonl / TAG.score.txt / TAG.score.json (TAG default official).
# SYNDIR=$URBANOS_DATA/synthetic/demand-v3/out runs it with demand v4 (as p19-run/officialv4.sh; the record's datasetId must
# then name pune_synthetic_demand_v4 in $WT), and the backend is restarted without SYNDIR afterwards, as there.
# Ported from p18-run/official.sh and p19-run/officialv4.sh (same commands; compare with p18-run/official.score.txt).
. "$(dirname "$0")/../env.sh"
T=${1:-official}; O=${OUT:-$URBANOS_RUNS/p18-run}; mkdir -p $O
LOG=$O/backend.log "$HT/ops/backend.sh" 8424 || exit 1
sleep 15
cd "$WT/frontend"
flock "$URBANOS_LOCK" env VAL24_SYNTHETIC=1 VAL24=1 VAL24_API=http://127.0.0.1:8424 VAL24_DB="$URBANOS_VAL_DB" VAL24_RUNS="$URBANOS_VAL_RUNS" VAL24_OUT=$O/$T.area.jsonl NODE_OPTIONS=--max-old-space-size=6144 VITE_CONFIG_NATIVE_IGNORE_WARNING=true node node_modules/vitest/vitest.mjs run src/engine/testing/NetworkValidation.test.ts --pool=forks --maxWorkers=1 > $O/$T.area.log 2>&1
echo "done $?" >> $O/$T.area.log
cd $O; python3 "$HT/validation/score_p10.py" $T.area.jsonl --json $T.score.json > $T.score.txt 2>&1
[ -n "$SYNDIR" ] && SYNDIR= LOG=$O/backend.log "$HT/ops/backend.sh" 8424
echo done > $T.done
