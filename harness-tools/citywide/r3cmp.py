#!/usr/bin/env python3
"""r3cmp.py SET.jsonl... : pass counts with R3 under both measures.
pre-registered R3 (8d141c8): building end -> its NEAREST ground node within 100 m (harness field buildingEnds in base.jsonl;
buildingEndsNearest from dc32690 on). Changed measure (4670f6d): node the trip ACTUALLY loads at (buildingEnds from 4670f6d on).
Optional --only=KEYSFILE-set restriction: --common restricts every set to rows present in all sets."""
import json,sys
def load(p):
    d={}
    for l in open(p):
        try: r=json.loads(l)
        except: continue
        if 'area' in r and 'hour' in r: d[(r['area'],r['hour'])]=r
    return d
args=[a for a in sys.argv[1:] if not a.startswith('--')]
common='--common' in sys.argv
sets={a:load(a) for a in args}
keys=None
if common:
    keys=set.intersection(*[set(s) for s in sets.values()])
def r3(be):
    if not be or be.get('share') is None or not be.get('vph'): return None
    return be['share']>=0.9
for name,s in sets.items():
    base='base' in name.split('/')[-1]
    ks=sorted(keys if keys is not None else s)
    out={'rows':len(ks),'pass_recorded':0,'pass_prereg':0,'pass_used':0,'R3fail_prereg':0,'R3fail_used':0,'prereg_logged':0,'used_logged':0}
    for k in ks:
        r=s[k]; f=set(r['bands']['failed']); other=f-{'R3'}
        out['pass_recorded']+=bool(r['bands']['pass'])
        if base: nearest=r.get('buildingEnds'); used=r.get('buildingEnds')  # baseline loads at the nearest node: both measures coincide
        else: nearest=r.get('buildingEndsNearest'); used=r.get('buildingEnds')
        a=r3(nearest); b=r3(used)
        if nearest is not None: out['prereg_logged']+=1
        if used is not None: out['used_logged']+=1
        if a is False: out['R3fail_prereg']+=1
        if b is False: out['R3fail_used']+=1
        ok=r['ok'] and not other
        out['pass_prereg']+= bool(ok and a is not False) if nearest is not None else 0
        out['pass_used']+= bool(ok and b is not False)
    print(name, json.dumps(out))
