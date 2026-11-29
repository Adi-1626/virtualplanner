#!/usr/bin/env python3
"""adopt.py NEW [REF...]: pass and band totals; adoption vs REF (default final, mz): total up and no band worse."""
import json,sys,collections
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), '..')))
import harness_paths as HP  # noqa: E402  (URBANOS_RUNS / URBANOS_DATA / repo paths, see harness-tools/README.md)
def L(p):
  d={}
  for l in open(p):
    try: r=json.loads(l)
    except: continue
    if 'bands' in r: d[(r['area'],r['hour'])]=r
  return d
def tot(d):
  c=collections.Counter(b for r in d.values() for b in r['bands']['failed'])
  return sum(r['bands']['pass'] for r in d.values()), c, len(d)
new=sys.argv[1]; refs=sys.argv[2:] or [HP.runs('p17-run','final.jsonl'),HP.runs('p18-run','mz.jsonl')]
N=L(new); pn,cn,ln=tot(N)
print(f'{new}: {pn}/{ln}', dict(sorted(cn.items())))
for r in refs:
  R=L(r); R={k:v for k,v in R.items() if k in N}
  pr,cr,lr=tot(R)
  worse=[b for b in set(cn)|set(cr) if cn[b]>cr[b]]
  print(f'  vs {r.split("/")[-1]} (same {lr} rows): {pr} -> {pn}', dict(sorted(cr.items())), 'WORSE:',worse, 'ADOPT' if pn>pr and not worse else 'no')
  fl=[k for k in N if N[k]['bands']['pass']!=R[k]['bands']['pass']]
  print('   flips:', sorted((k[0],k[1],'+' if N[k]['bands']['pass'] else '-') for k in fl))
