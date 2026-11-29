#!/bin/bash
# dump.sh TAG CHUNK ONLY HOURS : run the city-wide harness for ONLY areas / HOURS with the pockets caches (CDIR, default $O/pk)
# + EXTRA switches, writing micro-simulation dumps (v8) to $O/dump, O = ${OUT:-$URBANOS_RUNS/p18-run}. Ported from p18-run/dump.sh.
. "$(dirname "$0")/../env.sh"
O=${OUT:-$URBANOS_RUNS/p18-run}; mkdir -p $O; cd "$WT/frontend"
flock "$URBANOS_LOCK" env P16=1 P16_MODE=eval P16_MICRO=1 P17_ACCESS=buildings $EXTRA P16_ONLY=$3 P16_HOURS=$4 P16_MICRO_DUMP=$O/dump P16_CACHE_READ=${CDIR:-$O/pk}/$2.cache \
  P16_ASSET=$URBANOS_DATA/synthetic/demand-v1/out/pune_synthetic_demand_v2.json P16_ENDS=$URBANOS_DATA/synthetic/demand-v1/out/trip_ends.csv.gz \
  P16_OUT=$O/$1.jsonl NODE_OPTIONS=--max-old-space-size=6144 VITE_CONFIG_NATIVE_IGNORE_WARNING=true node node_modules/vitest/vitest.mjs run src/engine/testing/P16Citywide.test.ts --pool=forks --maxWorkers=1 > $O/$1.log 2>&1
echo "done $?" >> $O/$1.log
