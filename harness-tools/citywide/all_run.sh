#!/bin/bash
# all_run.sh TAG [CHUNKS] [ONLY]: full city-wide harness (41 areas x 09/14/19/23 h = 164 area-hours) on $WT with access nodes
# (P17_ACCESS=buildings) and micro-simulation (P16_MICRO=1). EXTRA = switches (citywide/mzg.sh sets the adopted defaults),
# ASSET = demand asset, SET = P16_SET json, CACHE_DIR = caches (default $URBANOS_P16_CACHES). Resumable per chunk (a chunk whose
# log ends "done 0" is skipped); heavy lock per chunk. Output ${OUT:-$URBANOS_RUNS/merge-run}/TAG.jsonl (+ TAG.cN.jsonl/.log, TAG.done).
# Ported from merge-run/all_run.sh (identical to p19-run/p20-run all_run.sh apart from the folders).
. "$(dirname "$0")/../env.sh"
O=${OUT:-$URBANOS_RUNS/merge-run}; T=${1:-all}; ONLY=$3; mkdir -p $O
cd "$WT/frontend"
for c in ${2:-c1 c2 c3 c4 c5 c6 c7 c8 c9}; do
  grep -q "^done 0" $O/$T.$c.log 2>/dev/null && continue
  rm -f $O/$T.$c.jsonl
  flock "$URBANOS_LOCK" env P16=1 P16_MODE=eval P16_MICRO=1 P17_ACCESS=${ACC:-buildings} $EXTRA ${ONLY:+P16_ONLY=$ONLY} P16_CACHE_READ=${CACHE_DIR:-$URBANOS_P16_CACHES}/$c.cache \
    P16_ASSET=${ASSET:-$URBANOS_DATA/synthetic/demand-v1/out/pune_synthetic_demand_v2.json} ${SET:+P16_SET=$SET} P16_ENDS=$URBANOS_DATA/synthetic/demand-v1/out/trip_ends.csv.gz \
    P16_OUT=$O/$T.$c.jsonl NODE_OPTIONS=--max-old-space-size=6144 VITE_CONFIG_NATIVE_IGNORE_WARNING=true \
    node node_modules/vitest/vitest.mjs run src/engine/testing/P16Citywide.test.ts --pool=forks --maxWorkers=1 > $O/$T.$c.log 2>&1
  echo "done $?" >> $O/$T.$c.log
done
cat $(ls $O/$T.c[0-9].jsonl | sort -V) > $O/$T.jsonl
echo done > $O/$T.done
