#!/bin/bash
# quick.sh [vitest args...]: run selected vitest files in $WT/frontend under the heavy lock, one worker. Ported from merge-run/quick.sh.
. "$(dirname "$0")/../env.sh"
cd "$WT/frontend"
flock "$URBANOS_LOCK" env NODE_OPTIONS=--max-old-space-size=4096 VITE_CONFIG_NATIVE_IGNORE_WARNING=true node node_modules/vitest/vitest.mjs run --maxWorkers=1 "$@"
echo "EXIT $?"
