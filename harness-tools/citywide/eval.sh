#!/bin/bash
# eval.sh TAG [extra env...] — p16 city-wide harness evaluation (static bands; add P16_MICRO=1 for micro-simulation bands), one
# vitest process per cache chunk ($URBANOS_P16_CACHES/c*.cache), heavy lock per chunk. Output ${OUT:-$URBANOS_RUNS/p16-run}/TAG.jsonl.
# Ported from p16-run/eval.sh (there the caches and output shared one folder; with the defaults they still do).
. "$(dirname "$0")/../env.sh"
T=$1; shift; OUT=${OUT:-$URBANOS_RUNS/p16-run}; mkdir -p $OUT
cd "$WT/frontend"
CL=${CACHES:-$(ls $URBANOS_P16_CACHES | grep -E '^c[0-9]+\.cache$' | sort -V)}
rm -f $OUT/$T.done
for C in $CL; do
  B=${C%.cache}
  flock "$URBANOS_LOCK" env P16=1 P16_MODE=eval P16_CACHE_READ=$URBANOS_P16_CACHES/$C \
    P16_ASSET=${P16_ASSET:-$URBANOS_DATA/synthetic/demand-v1/out/pune_synthetic_demand_v2.json} P16_ENDS=$URBANOS_DATA/synthetic/demand-v1/out/trip_ends.csv.gz \
    P16_OUT=$OUT/$T.jsonl "$@" NODE_OPTIONS=--max-old-space-size=6144 VITE_CONFIG_NATIVE_IGNORE_WARNING=true \
    node node_modules/vitest/vitest.mjs run src/engine/testing/P16Citywide.test.ts --pool=forks --maxWorkers=1 > $OUT/$T.$B.log 2>&1
  echo "done $?" >> $OUT/$T.$B.log
done
echo done > $OUT/$T.done
