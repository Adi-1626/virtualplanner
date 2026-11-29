#!/usr/bin/env python3
"""pscore.py MERGED... : project-check summary (calibration loss J, calibration / hold-out JT, counts, river)."""
import json, sys, math
def jcal(obs, split='calibration'):
    MISS = math.log(10); geh = lambda m, o: math.sqrt(2 * (m - o) ** 2 / max(1e-9, m + o))
    js = [o for o in obs if o['split'] == split and o['kind'] == 'jt']; cs = [o for o in obs if o['split'] == split and o['kind'] == 'count']
    lj = [MISS if not o['model'] or o['model'] <= 0 else math.log(1 + (math.log(o['model'] / o['observed']) / 0.15) ** 2) for o in js]
    lc = [MISS if o['model'] is None else math.log(1 + (geh(o['model'], o['observed']) / 5) ** 2) for o in cs]
    return sum(lj) / len(lj) + sum(lc) / len(lc)
for f in sys.argv[1:]:
    for l in open(f):
        d = json.loads(l); s = d['score']
        def g(k):
            x = s[k]; return f"JT {x['jt']['ok']}/{x['jt']['n']} (09:{x['jt']['byHour']['9']['ok']} 23:{x['jt']['byHour']['23']['ok']}), counts {x['counts']['gehOk']}/{x['counts']['n']} meanGEH {x['counts']['meanGeh']:.1f} bias {x['counts']['bias']:+.3f}, river {x['river']['pct']:+.1%}"
        print(f"{f.split('/')[-1]} {d['eval']} J={d['J']:.4f} Jcal={jcal(d['obs']):.4f} Jhold={jcal(d['obs'],'holdout'):.4f} loss={s['loss']:.3f} pass={s['pass']}\n  cal: {g('calibration')}\n  hold: {g('holdout')}")
