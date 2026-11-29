#!/bin/bash
# mzg.sh [TAG] [CHUNKS] [ONLY]: the adopted defaults run (mzg env, identical to p19-run/chain6.sh and merge-run/mzg.sh): p16 caches,
# demand v2, meter on, pockets off, entry give-way (fix E) and room-any-lane (fix G) on. Reference result: 51/164
# (p19-run/mzg.jsonl; compare with citywide/adopt.py and citywide/ident.py). TAG default mzg.
cd "$(dirname "$0")"
EXTRA="P18_METER=1 P18_POCKETS=0 P18_POCKETS_CORRIDOR=0 P18_ENTRYGW=1 P19_ROOMANY=1" ./all_run.sh ${1:-mzg} "${@:2}"
