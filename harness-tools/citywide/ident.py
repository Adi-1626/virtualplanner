#!/usr/bin/env python3
"""ident.py NEW REF: per-row identity check (bands + every numeric field) of NEW vs REF on shared (area,hour)."""
import json,sys
def L(p):
  d={}
  for l in open(p):
    try: r=json.loads(l)
    except: continue
    if 'bands' in r: d[(r['area'],r['hour'])]=r
  return d
N=L(sys.argv[1]); R=L(sys.argv[2])
def flat(o,pre=''):
  out={}
  if isinstance(o,dict):
    for k,v in o.items(): out.update(flat(v,pre+k+'.'))
  elif isinstance(o,list):
    for i,v in enumerate(o): out.update(flat(v,pre+str(i)+'.'))
  else: out[pre]=o
  return out
same=diff=0; ex=[]
for k in N:
  if k not in R: continue
  a=flat(N[k]); b=flat(R[k])
  ign=lambda f: any(t in f for t in ('Ms.','ms.','time','Time','dur','elapsed','at.','wall'))
  d=[f for f in set(a)|set(b) if not ign(f) and a.get(f)!=b.get(f)]
  if d: diff+=1; ex.append((k,sorted(d)[:6]))
  else: same+=1
print('identical rows',same,'differing rows',diff)
for e in ex[:10]: print(e)
