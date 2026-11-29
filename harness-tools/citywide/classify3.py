#!/usr/bin/env python3
"""p19: second-level diagnosis of the p18 'not yet diagnosed' rows (classify.md U rows + N2) from the harness rows.
Classes (evidence only, bands untouched):
 Z  zero-flow floor: the same area at 23:00 has p10 < 1.25 x 8.8 km/h (junction delay on short approaches dominates)
 L  low-class loading: the slowest road class carrying >=15% of vkm is local/tertiary/residential at ratio < 0.5 while
    the area's main class (most vkm) runs at ratio >= 0.9 -> traffic loaded onto minor roads although the main road is free
 K  near-capacity main road: the main class ratio < 0.6 (v/c ~0.85-1.2 on the p14 curve) with < 10 % vkm above v/c 1.2
 T  threshold edge: misses the band by < 5 %
 ?  none of the above"""
import json, sys
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), '..')))
import harness_paths as HP  # noqa: E402  (URBANOS_RUNS / URBANOS_DATA / repo paths, see harness-tools/README.md)
rows = {(r['area'], r['hour']): r for r in map(json.loads, open(sys.argv[1] if len(sys.argv) > 1 else HP.runs('p18-run', 'mz.jsonl')))}
MINOR = {'tertiary', 'residential', 'living_street', 'service', 'unclassified', 'tertiary_link'}
out = []
for (a, h), r in sorted(rows.items()):
    f = r['bands']['failed']
    for b in f:
        if b not in ('D1', 'D2', 'M1', 'M2', 'N2'):
            continue
        if b in ('D1', 'D2') and r['overVkmShare'] >= 0.10:
            continue  # class C in classify.md
        if b in ('M1', 'M2') and r['overVkmShare'] >= 0.05:
            continue
        n = rows.get((a, 23)); np10 = n['speedKmhP10'] if n else None
        bc = {k: v for k, v in r['byClass'].items() if v['ratio'] is not None and v['vkm'] > 0}
        tot = sum(v['vkm'] for v in bc.values()) or 1
        main = max(bc, key=lambda k: bc[k]['vkm'])
        cls = []
        if b == 'D2' and np10 is not None and np10 < 1.25 * 8.8:
            cls.append('Z')
        slow = [k for k, v in bc.items() if v['vkm'] / tot >= 0.15 and k in MINOR and v['ratio'] < 0.5]
        if slow and bc[main]['ratio'] >= 0.9:
            cls.append('L')
        if bc[main]['ratio'] < 0.6:
            cls.append('K')
        if (b == 'D2' and r['speedKmhP10'] >= 0.95 * 8.8) or (b == 'D1' and r['speedRatioMedian'] >= 0.95 * 0.61) or (b == 'N2' and r['speedRatioP10'] >= 0.95 * 0.73):
            cls.append('T')
        thr = r['parts']['through'] / max(1, r['demandVph'])
        out.append((b, ''.join(cls) or '?', a, h, f"p10 {r['speedKmhP10']:.1f} km/h, med {r['speedRatioMedian']:.2f}, p10r {r['speedRatioP10']:.2f}, ovk {r['overVkmShare']:.3f}, through {thr:.0%}, main {main} {bc[main]['ratio']}, slow {[(k, bc[k]['ratio'], round(bc[k]['vkm']/tot,2)) for k in slow]}, night p10 {np10 and round(np10,1)}"
                    + (f", micro causes {[x.get('gridlockByCause') and {k:v for k,v in x['gridlockByCause'].items() if v} for x in r['micro']['runs']]}, held {r['micro'].get('heldUpstreamVph')}" if b in ('M1','M2') and r.get('micro') else '')))
import collections
c = collections.Counter((b, k) for b, k, *_ in out)
print('| Band | Class | n |\n|---|---|---|')
for (b, k), n in sorted(c.items()):
    print(f'| {b} | {k} | {n} |')
print('\n| Band | Class | Area | Hour | Evidence |\n|---|---|---|---|---|')
for o in out:
    print('| ' + ' | '.join(map(str, o)) + ' |')
