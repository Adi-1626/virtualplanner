#!/bin/bash
# run_p13.sh TAG MODE [extra env via environment] — p13 project-check harness (P13Validation.test.ts) on $WT, serialised on the
# heavy lock, detached by the caller. Backend on ${PORT:-8413}. RECORDS defaults to $URBANOS_DATA/estimated/validation-v1/records.json.
# Output ${OUT:-$URBANOS_RUNS/p13-run}/TAG.jsonl / TAG.log. Ported from p13-run/run_p13.sh.
. "$(dirname "$0")/../env.sh"
T=$1; M=$2; OUT=${OUT:-$URBANOS_RUNS/p13-run}; mkdir -p $OUT
cd "$WT/frontend"
flock "$URBANOS_LOCK" env P13=1 P13_MODE=$M P13_API=http://127.0.0.1:${PORT:-8413} P13_DB="$URBANOS_VAL_DB" P13_RECORDS=${RECORDS:-$URBANOS_DATA/estimated/validation-v1/records.json} P13_OUT=$OUT/$T.jsonl NODE_OPTIONS=--max-old-space-size=3584 node node_modules/vitest/vitest.mjs run src/engine/testing/P13Validation.test.ts --pool=threads --maxWorkers=1 > $OUT/$T.log 2>&1
echo "done $?" >> $OUT/$T.log
