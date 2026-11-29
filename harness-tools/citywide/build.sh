#!/bin/bash
# build.sh: build the city-wide area caches: one vitest process per chunk of 5 areas (citywide/chunks.txt, 41 areas in 9
# chunks; memory released between chunks), heavy lock per chunk, into $URBANOS_P16_CACHES/cN.cache. Resumable (existing caches
# skipped). Needs the backend on ${PORT:-8418} (ops/backend.sh 8418). Areas: $WT/frontend/src/engine/testing/citywideAreas.json.
# Ported from p16-run/build.sh.
. "$(dirname "$0")/../env.sh"
OUT=$URBANOS_P16_CACHES; mkdir -p $OUT
cd "$WT/frontend"
i=0
while read ids; do
  i=$((i+1))
  [ -f $OUT/c$i.cache ] && continue
  flock "$URBANOS_LOCK" env P16=1 P16_MODE=build P16_API=http://127.0.0.1:${PORT:-8418} P16_DB="$URBANOS_VAL_DB" \
    P16_AREAS=$WT/frontend/src/engine/testing/citywideAreas.json P16_ONLY=$ids P16_CACHE=$OUT/c$i.cache P16_OUT=$OUT/build.jsonl \
    NODE_OPTIONS=--max-old-space-size=6144 VITE_CONFIG_NATIVE_IGNORE_WARNING=true \
    node node_modules/vitest/vitest.mjs run src/engine/testing/P16Citywide.test.ts --pool=forks --maxWorkers=1 > $OUT/build_c$i.log 2>&1
  echo "done $?" >> $OUT/build_c$i.log
done < "$HT/citywide/chunks.txt"
echo done > $OUT/build.done
