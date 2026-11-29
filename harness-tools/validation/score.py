#!/usr/bin/env python3
"""Score x_<site>_r2000 assignment-only runs (NetworkValidation harness JSONL) against the §24 counts.
usage: score.py area.jsonl [--basis published|motorised] [--json out.json]"""
import json, math, sys, statistics as st
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), '..')))
import harness_paths as HP  # noqa: E402  (URBANOS_RUNS / URBANOS_DATA / repo paths, see harness-tools/README.md)
OBS = json.load(open(HP.OBSERVED_VALIDATION))  # repo copy, byte-identical to the wt-p9-calibration file used originally
PROF = json.load(open(HP.HOURLY_PROFILE))  # repo copy, byte-identical
share = {h['hour']: h['share'] for h in PROF['weekday']['hours']}
SITE = {'cmp08_shivaji': 'shivaji_18', 'cmp08_mhatre': 'mhatre_18', 'cmp08_shinde': 'shinde_18', 'cmp08_tilak': 'tilak_10', 'cmp08_smjoshi': 'smjoshi_11', 'cmp08_sambhaji': 'sambhaji_11', 'cmp08_rajaram': 'rajaram_10', 'cmp08_sangam': 'sangam_19', 'cmp08_yerwada_ambedkar': 'yerwada_18', 'cmp08_wadia_rob': 'wadia_11', 'cmp08_rangehill_rub': 'rangehill_16', 'cmp08_sancheti_rob': 'sancheti_19', 'gunjan17_09': 'nagar_09', 'gunjan17_14': 'nagar_14', 'gunjan17_19': 'nagar_19'}
RIVER = ['cmp08_shivaji', 'cmp08_mhatre', 'cmp08_shinde', 'cmp08_tilak', 'cmp08_smjoshi', 'cmp08_sambhaji', 'cmp08_rajaram', 'cmp08_sangam', 'cmp08_yerwada_ambedkar']
TW = 0.52  # two-wheeler share of edge/through traffic (VEHICLE_TYPES, Gunjan 2017 mix): central areas are 100% through
geh = lambda m, c: math.sqrt(2 * (m - c) ** 2 / max(1, m + c))
def flow_ok(m, c):
    return abs(m - c) <= (100 if c < 700 else 0.15 * c if c <= 2700 else 400)
def score(path, basis='motorised'):
    rows = {}
    for l in open(path):
        r = json.loads(l); rows[r['id']] = r
    out = []
    for o in OBS['counts']:
        if o['id'] not in SITE: continue
        r = rows.get('x_' + SITE[o['id']] + '_r2000')
        w = r['sweep'][0]['ways'] if r else {}
        m = sum(v for k, v in w.items() if v is not None and not k.startswith('gunjan_e'))
        if basis == 'published':
            c = o['veh']
        else:
            # motor vehicles, each part moved to the run's hour with the hourly profile (Yerwada 18 h + Ambedkar 19 h)
            parts = o.get('parts') or [{'hour': o['hour'], 'veh_motorised': o['veh_motorised']}]
            c = sum(p['veh_motorised'] * share[o['hour']] / share[p['hour']] for p in parts)
            if o.get('class_filter') == 'no_two_wheeler': m = m * (1 - TW)
        out.append({'id': o['id'], 'name': o['name'], 'role': o['role'], 'hour': o['hour'], 'count': round(c), 'model': round(m), 'geh': geh(m, c), 'flow_ok': flow_ok(m, c),
                    'calibratedCordon': (r['sweep'][0]['components'] or {}).get('calibratedCordonPoints') if r else None, 'cordon': (r['sweep'][0]['components'] or {}).get('cordonPoints') if r else None})
    def agg(sel):
        if not sel: return None
        g = [x['geh'] for x in sel]
        return {'n': len(sel), 'geh_lt5': sum(x < 5 for x in g), 'geh_lt10': sum(x < 10 for x in g), 'flow_ok': sum(x['flow_ok'] for x in sel), 'mean_geh': st.mean(g), 'median_geh': st.median(g),
                'bias': sum(x['model'] for x in sel) / sum(x['count'] for x in sel) - 1}
    river = [x for x in out if x['id'] in RIVER]
    rm, rc = sum(x['model'] if x['id'] != 'cmp08_sambhaji' or basis == 'published' else x['model'] / (1 - TW) for x in river), sum(x['count'] for x in river)
    # screen line in motor vehicles: Sambhaji's model total (2W included: in reality they cross elsewhere) against its count
    rh = [x for x in river if x['role'] == 'holdout']
    hm = sum(x['model'] if x['id'] != 'cmp08_sambhaji' or basis == 'published' else x['model'] / (1 - TW) for x in rh); hc = sum(x['count'] for x in rh)
    return {'sites': out, 'all': agg(out), 'calibration': agg([x for x in out if x['role'] == 'calibration']), 'holdout': agg([x for x in out if x['role'] == 'holdout']),
            'river': {'model': round(rm), 'count': round(rc), 'pct': rm / rc - 1, 'n': len(river)}, 'river_holdout': {'model': round(hm), 'count': round(hc), 'pct': hm / hc - 1, 'n': len(rh)}}
if __name__ == '__main__':
    basis = 'published' if '--basis' in sys.argv and sys.argv[sys.argv.index('--basis') + 1] == 'published' else 'motorised'
    s = score(sys.argv[1], basis)
    for x in s['sites']: print(f"{x['id']:24} {x['role']:11} {x['hour']:2} count={x['count']:6} model={x['model']:6} GEH={x['geh']:5.1f} {'ok' if x['flow_ok'] else '  '} cal-cordon={x['calibratedCordon']}/{x['cordon']}")
    for k in ('all', 'calibration', 'holdout'): print(k, {a: (round(b, 3) if isinstance(b, float) else b) for a, b in s[k].items()})
    print('river', s['river'], 'river_holdout', s['river_holdout'])
    if '--json' in sys.argv: json.dump(s, open(sys.argv[sys.argv.index('--json') + 1], 'w'), indent=1)
