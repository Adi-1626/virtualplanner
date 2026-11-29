#!/usr/bin/env python3
"""p17tables.py BASE NEW [NEW2] : markdown tables, pass by stratum x hour (base -> new) and band failures by hour (base -> new)."""
import json,sys,collections
S=['arterial','subarterial','collector','local','bridge','flyover','oldcity','itpark','midc','fringe']; H=[9,14,19,23]
def L(p):
  d={}
  for l in open(p):
    try: r=json.loads(l)
    except: continue
    if 'bands' in r: d[(r['area'],r['hour'])]=r
  return d
sets=[L(p) for p in sys.argv[1:]]
def cell(d,s,h):
  rs=[r for r in d.values() if (s is None or r['stratum']==s) and (h is None or r['hour']==h)]
  return f"{sum(r['bands']['pass'] for r in rs)}/{len(rs)}"
print('| Stratum | '+' | '.join(f'{h:02d}:00' for h in H)+' | All |'); print('|---'*6+'|')
for s in S+[None]:
  print(f"| {s or '**all**'} | "+' | '.join(' → '.join(cell(d,s,h) for d in sets) for h in H+[None])+' |')
print()
bands=sorted({b for d in sets for r in d.values() for b in r['bands']['failed']})
print('| Band | '+' | '.join(f'{h:02d}:00' for h in H)+' | Total |'); print('|---'*6+'|')
for b in bands:
  f=lambda d,h: sum(b in r['bands']['failed'] for r in d.values() if h is None or r['hour']==h)
  print(f'| {b} | '+' | '.join(' → '.join(str(f(d,h)) for d in sets) for h in H+[None])+' |')
