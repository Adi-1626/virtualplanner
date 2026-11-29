#!/bin/bash
# run_val.sh TAG [SUPPLY_JSON] — the official 15-site check (NetworkValidation harness, p9/p10/p11/p13) on $WT, optionally with a
# tuned supply set, then scored with score_p10.py (official counts + estimated 2026 targets). Needs a backend on $PORT
# (default 8413, ops/backend.sh 8413). EST=1 adds VAL24_ESTIMATED=1 (p10 estimated traffic). Output ${OUT:-$URBANOS_RUNS/p13-run}/TAG.*
# Ported from p13-run/run_val.sh (+ the EST switch of p10-run/run_val.sh).
. "$(dirname "$0")/../env.sh"
T=$1; S=$2; OUT=${OUT:-$URBANOS_RUNS/p13-run}; mkdir -p $OUT
cd "$WT/frontend"
flock "$URBANOS_LOCK" env ${EST:+VAL24_ESTIMATED=1} ${S:+VAL24_SUPPLY=$S} VAL24=1 VAL24_API=http://127.0.0.1:${PORT:-8413} VAL24_DB="$URBANOS_VAL_DB" VAL24_RUNS="$URBANOS_VAL_RUNS" VAL24_OUT=$OUT/$T.area.jsonl NODE_OPTIONS=--max-old-space-size=3072 node node_modules/vitest/vitest.mjs run src/engine/testing/NetworkValidation.test.ts --pool=threads --maxWorkers=1 > $OUT/$T.area.log 2>&1
echo "done $?" >> $OUT/$T.area.log
python3 "$HT/validation/score_p10.py" $OUT/$T.area.jsonl --json $OUT/$T.score.json > $OUT/$T.score.txt 2>&1
