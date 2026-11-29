#!/bin/bash
# Re-score the p13 baseline (default + tuned_s1, 60 FW its, the p13 recorded run's settings: validation/p13_sets.json) on the two
# records changed by the validation-v1 2026-11-25 record fix; same cached areas ($URBANOS_P13_CACHES); harness from $WT
# (originally branch p14, which reproduces base2 with the p13 model). Backend on ${PORT:-8415}.
# Output ${OUT:-$URBANOS_RUNS/p14-final}/p13rescore.jsonl, then validation/p13_record_patch.py. Ported from p14-final/p13rescore.sh.
. "$(dirname "$0")/../env.sh"
O=${OUT:-$URBANOS_RUNS/p14-final}; mkdir -p $O
cd "$WT/frontend"
export P13_CACHE_READ=$(ls $URBANOS_P13_CACHES/v1_c*.cache | sort -V | paste -sd,)
flock "$URBANOS_LOCK" env P13=1 P13_MODE=eval P13_API=http://127.0.0.1:${PORT:-8415} P13_DB="$URBANOS_VAL_DB" P13_RECORDS=$URBANOS_DATA/estimated/validation-v1/records.json \
  P13_OUT=$O/p13rescore.jsonl P13_ONLY=cnt_sl_21,cnt_sl_23 P13_ITERS=60 P13_PARAMS=$HT/validation/p13_sets.json \
  NODE_OPTIONS=--max-old-space-size=3584 node node_modules/vitest/vitest.mjs run src/engine/testing/P13Validation.test.ts --pool=threads --maxWorkers=1 > $O/p13rescore.log 2>&1
echo "done $?" >> $O/p13rescore.log
