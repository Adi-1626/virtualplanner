#!/bin/bash
# cal.sh TAG MODE [extra env...] — p14/p15/p16 project-check harness (P14Validation.test.ts), memory-safe: one vitest process
# per p13 cache file (P14_CACHE_READ = that file only), forks pool, 6 GB heap, one worker; outputs TAG.<cache>.jsonl / .log in
# ${OUT:-$URBANOS_RUNS/p16-run}, then TAG.done. Heavy lock per chunk. CACHES env: space-separated cache basenames (default all
# v1_c*.cache in $URBANOS_P13_CACHES). Records filtered by P14_ONLY as usual. Backend on ${PORT:-8418}.
# Merge the chunks with validation/merge.mjs. Ported from p16-run/cal.sh.
. "$(dirname "$0")/../env.sh"
T=$1; M=$2; shift 2; OUT=${OUT:-$URBANOS_RUNS/p16-run}; mkdir -p $OUT
cd "$WT/frontend"
CL=${CACHES:-$(ls $URBANOS_P13_CACHES/ | grep -E '^v1_c.*\.cache$' | sort -V)}
rm -f $OUT/$T.done
for C in $CL; do
  B=${C%.cache}
  flock "$URBANOS_LOCK" env P14=1 P14_MODE=$M P14_API=http://127.0.0.1:${PORT:-8418} P14_RECORDS=$URBANOS_DATA/estimated/validation-v1/records.json \
    P14_CACHE_READ=$URBANOS_P13_CACHES/$C \
    P14_ASSET=${P14_ASSET:-$URBANOS_DATA/synthetic/demand-v1/out/pune_synthetic_demand_v2.json} P14_ENDS=$URBANOS_DATA/synthetic/demand-v1/out/trip_ends.csv.gz \
    P14_OUT=$OUT/$T.$B.jsonl "$@" NODE_OPTIONS=--max-old-space-size=6144 VITE_CONFIG_NATIVE_IGNORE_WARNING=true \
    node node_modules/vitest/vitest.mjs run src/engine/testing/P14Validation.test.ts --pool=forks --maxWorkers=1 > $OUT/$T.$B.log 2>&1
  echo "done $?" >> $OUT/$T.$B.log
done
echo done > $OUT/$T.done
