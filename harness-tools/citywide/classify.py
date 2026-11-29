import json,sys,collections
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), '..')))
import harness_paths as HP  # noqa: E402  (URBANOS_RUNS / URBANOS_DATA / repo paths, see harness-tools/README.md)
src=sys.argv[1] if len(sys.argv)>1 else HP.runs('p17-run','final.jsonl')
d={}
for l in open(src):
  r=json.loads(l)
  if 'bands' in r: d[(r['area'],r['hour'])]=r
night={a:r for (a,h),r in d.items() if h==23}
out=[]
for (a,h),r in sorted(d.items()):
  for b in r['bands']['failed']:
    be=r.get('buildingEnds',{}); bn=r.get('buildingEndsNearest',{})
    n=night.get(a,{})
    m=r.get('micro') or {}; runs=m.get('runs',[])
    ev=''
    if b=='R3':
      ev=f"used {be.get('share',0):.2f} nearest {bn.get('share',0):.2f} noRoad {be.get('noRoadShare',0):.2f}"
      if be.get('noRoadShare',0)>=0.08: k='b: OSM lacks lanes to buildings (no road within 100 m)'
      elif bn.get('share',0)>=0.9: k='a: trips load at a node other than the nearest (route/merge)'
      else: k='a/b: building beyond 100 m of any node though road exists (access-node rule limits)'
    elif b in('D1','D2'):
      zp=n.get('speedKmhP10',0)
      ev=f"p10 {r['speedKmhP10']:.1f} km/h ratioP10 {r['speedRatioP10']:.2f} med {r['speedRatioMedian']:.2f} night p10 {zp:.1f} over{r['overVkmShare']:.2f} D3len {r['overLenShare']:.3f} thru {r['parts']['through']/max(1,r['demandVph']):.2f}"
      if b=='D2' and zp<8.8: k='a/b: zero-flow floor (night p10 already < 8.8)'
      elif r['overVkmShare']>=0.10 or r['speedRatioP10']<0.3: k='c?: over-capacity (v/c>1.2 vkm); demand +20-58% vs counts'
      else: k='a: slow without over-capacity'
    elif b in('M1','M2','M3'):
      g=[x.get('gridlockedNow',0) for x in runs]; w=[(x.get('waiting1',0)-x.get('waiting0',0)) for x in runs]
      causes=collections.Counter()
      for x in runs:
        for c,v in (x.get('gridlockByCause') or {}).items(): causes[c]+=v
      ev=f"corrVph {m.get('corridorVph',0)} gridNow {g} dWait {w} causes {dict((c,v) for c,v in causes.items() if v)} secMaxVc {r.get('section',{}).get('maxVc')}"
      sec=r.get('section',{}).get('maxVc') or 0
      if b=='M2' and sec>=1.0: k='c?: corridor edge over capacity (section v/c>=1)'
      elif b=='M2': k='a: edge queue grows below section capacity (entry/loading)'
      elif causes.get('blockedExit',0)>0 and sec>=1: k='c?: spillback from saturated exit'
      else: k='a: micro gridlock without saturation'
    elif b=='N2':
      ev=f"p10ratio {r['speedRatioP10']:.2f} p10 {r['speedKmhP10']:.1f} over {r['overVkmShare']:.2f}"; k='a?: night slowest decile'
    else: k='?'
    out.append((b,k,a,h,ev))
c=collections.Counter((b,k) for b,k,*_ in out)
print('# p18 classification of failing area-hour x band (source: %s)\n'%src)
print('| Band | Class | n |\n|---|---|---|')
for (b,k),n in sorted(c.items()): print(f'| {b} | {k} | {n} |')
print('\n| Band | Area | Hour | Class | Evidence |\n|---|---|---|---|---|')
for b,k,a,h,ev in sorted(out): print(f'| {b} | {a} | {h} | {k[:4]} | {ev} |')
