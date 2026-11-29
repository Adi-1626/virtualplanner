#!/bin/bash
# gates.sh — resumable gates for $WT (default: this repo) under the heavy lock (pattern p16-e2e/gates3.sh); logs $D/gate-NAME.log,
# D = ${OUT:-$URBANOS_RUNS/merge-run}/gates. tsc, oxlint, vite build, vitest in chunks of 20 test files (--maxWorkers=1), pytest.
# Ported from merge-run/gates.sh (same steps).
. "$(dirname "$0")/../env.sh"
D=${OUT:-$URBANOS_RUNS/merge-run}/gates; F=$WT/frontend; mkdir -p $D
run() { G=$1; shift; L=$D/gate-$G.log; grep -q "^EXIT 0" $L 2>/dev/null && return; echo "START $(date +%T)" > $L; flock "$URBANOS_LOCK" bash -c "$*" >> $L 2>&1; echo "EXIT $? $(date +%T)" >> $L; }
run tsc "cd $F && node node_modules/typescript/bin/tsc -p tsconfig.app.json --noEmit"
run oxlint "cd $F && node_modules/.bin/oxlint"
run build "cd $F && NODE_OPTIONS=--max-old-space-size=2560 node node_modules/vite/bin/vite.js build --outDir $D/dist --emptyOutDir"
cd $F; ls src/engine/testing/*.test.ts | sort > $D/testfiles.txt
[ -f $D/tchunk.00 ] || split -l 20 -d $D/testfiles.txt $D/tchunk.
for C in $D/tchunk.*; do N=${C##*.}
  run vitest$N "cd $F && NODE_OPTIONS=--max-old-space-size=4096 VITE_CONFIG_NATIVE_IGNORE_WARNING=true node node_modules/vitest/vitest.mjs run --maxWorkers=1 $(tr '\n' ' ' < $C)"
done
run pytest "cd $WT/backend && ${URBANOS_PYDEPS:+PYTHONPATH=$URBANOS_PYDEPS} python3 -m pytest -q -p no:cacheprovider"
echo done > $D/gates.done
