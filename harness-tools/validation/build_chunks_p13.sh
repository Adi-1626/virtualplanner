#!/bin/bash
# build_chunks_p13.sh: build every chunk's record areas (one process per chunk of validation/chunks_p13.txt, so memory is
# released) into $URBANOS_P13_CACHES/v1_cN.cache. Resumable (existing caches are skipped). Ported from p13-run/build_chunks.sh.
. "$(dirname "$0")/../env.sh"
mkdir -p "$URBANOS_P13_CACHES"; cd "$URBANOS_P13_CACHES"
i=0
while read ids; do
  i=$((i+1))
  [ -f v1_c$i.cache ] && continue
  P13_ONLY=$ids P13_CACHE=$URBANOS_P13_CACHES/v1_c$i.cache P13_MODE=build "$HT/validation/run_p13.sh" build_c$i eval_none
done < "$HT/validation/chunks_p13.txt"
echo all-built > build_chunks.done
