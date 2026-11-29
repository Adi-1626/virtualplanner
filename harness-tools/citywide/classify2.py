import json,collections,sys
src=sys.argv[1]
rs=[json.loads(l) for l in open(src) if '"bands"' in l]
night={r['area']:r for r in rs if r['hour']==23}
rows=[];C=collections.Counter()
for r in rs:
  for b in r['bands']['failed']:
    ov=r['overVkmShare']; p10r=r['speedRatioP10']; n=night.get(r['area'],{})
    if b in('M1','M2'):
      m=r['micro']; runs=m['runs']; cs=collections.Counter()
      for x in runs:
        for c,v in x['gridlockByCause'].items(): cs[c]+=v
      dw=[x['waiting1']-x['waiting0'] for x in runs]
      ev=f"corridor {m['corridorVph']} veh/h, held upstream {round(m.get('heldUpstreamVph') or 0)}, edge queue +{dw}, stuck now {[x['gridlockedNow'] for x in runs]}, causes {dict(+cs)}, area vkm>v/c1.2 {ov:.2f}, section max v/c {r['section'].get('maxVc')}"
      if ov>=0.10: k='C genuine over-capacity (area assignment loads >=10% of vkm above v/c 1.2)'
      elif r['hour']==23 or ov<0.05: k='A artefact candidate (no area-wide saturation)'
      else: k='U unresolved (5-10% vkm above v/c 1.2)'
    elif b in('D1','D2','N2'):
      ev=f"p10 {r['speedKmhP10']:.1f} km/h, p10 ratio {p10r:.2f}, median ratio {r['speedRatioMedian']:.2f}, vkm>v/c1.2 {ov:.2f}, night p10 {n.get('speedKmhP10',0):.1f} km/h"
      if b=='D2' and n.get('speedKmhP10',99)<8.8: k='A zero-flow floor (the same area at 23:00 is already below 8.8 km/h: junction delay on short minor approaches)'
      elif ov>=0.10: k='C genuine over-capacity (>=10% of vkm above v/c 1.2)'
      elif b=='N2': k='A night slowest decile (no over-capacity)'
      else: k='U slow without area-wide over-capacity'
    elif b=='R3':
      be=r['buildingEnds']; ev=f"share at a node within 100 m {be['share']:.3f}, no road within 100 m {be['noRoadShare']:.3f}"
      k='B data: no mapped street within ~95 m of some trip ends (OSM)' if be['noRoadShare']>=0.08 else 'A network extent: own street exists but outside the area network (fix A, pockets, opt-in)'
    else: k='?'; ev=''
    C[(b,k)]+=1; rows.append((b,k[0],r['area'],r['hour'],ev))
print(f'# p18 classification of every failing area-hour x band ({src})\n')
print('Classes: **C** genuine over-capacity (not forced; demand above capacity in the area assignment), **A** model artefact candidate, **B** data gap, **U** unresolved. Thresholds are the bands as written in citywideBands.ts; classes are evidence, not tuning.\n')
print('| Band | Class | Area-hours |\n|---|---|---|')
for (b,k),n in sorted(C.items()): print(f'| {b} | {k} | {n} |')
print('\n| Band | Class | Area | Hour | Evidence |\n|---|---|---|---|---|')
for b,k,a,h,ev in sorted(rows): print(f'| {b} | {k} | {a} | {h} | {ev} |')
