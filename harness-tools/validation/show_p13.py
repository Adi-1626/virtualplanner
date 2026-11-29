import json,sys
f=sys.argv[1]; name=sys.argv[2] if len(sys.argv)>2 else None
for l in open(f):
  d=json.loads(l)
  if 'eval' not in d or (name and d['eval']!=name): continue
  print('==',d['eval'],d['params'])
  for g in ['calibration','holdout']:
    s=d['score'][g]; c=s['counts'];j=s['jt'];r=s['river']
    print(f"{g:11s} counts {c['gehOk']}/{c['n']} meanGEH {c['meanGeh']:.1f} R2 {c['r2'] if c['r2'] is None else round(c['r2'],2)} bias {c['bias'] if c['bias'] is None else round(c['bias'],3)} | JT {j['ok']}/{j['n']} med {j['medianRelErr']:+.3f} mean {j['meanRelErr']:+.3f} byHour {j['byHour']} | river n{r['n']} {r['model']}/{r['observed']} {r['pct'] if r['pct'] is None else round(100*r['pct'],1)}%")
  print('pass',d['score']['pass'],d['score']['checks'])
  if '-v' in sys.argv:
    for o in d['obs']:
      if o['kind']=='count': print(f"  {o['split'][:3]} {o['id']:16s} {o['area']:10s} obs {o['observed']:6.0f} mod {o['model']:7.0f} ratio {o['model']/o['observed']:.2f}")
