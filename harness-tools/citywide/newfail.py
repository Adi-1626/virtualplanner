#!/usr/bin/env python3
"""newfail.py NEW [REF=mzg]: per band, rows newly failing / newly fixed vs REF (same rows)."""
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
N=L(sys.argv[1]); R=L(sys.argv[2] if len(sys.argv)>2 else HP.runs('p19-run','mzg.jsonl'))
for b in ['R1','R2','R3','D1','D2','D3','M1','M2','M3','N1','N2']:
  nw=[k for k in N if k in R and b in N[k]['bands']['failed'] and b not in R[k]['bands']['failed']]
  fx=[k for k in N if k in R and b not in N[k]['bands']['failed'] and b in R[k]['bands']['failed']]
  if nw or fx: print(b,'new',len(nw),sorted(nw),'| fixed',len(fx))
