#!/usr/bin/env python3
"""Score a 15-site run on two bases: (A) official counts as in p9 (score.py, unchanged); (B) the ESTIMATED 2026 targets of the
same crossings (anchors.csv: count-derived 2026 daily x the project hourly share at the run's hour; motor vehicles, both directions).
usage: score_p10.py run.jsonl [--json out.json]"""
import csv, json, math, sys, statistics as st
import os; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import score as p9  # validation/score.py (was p9-run/score.py)
import harness_paths as HP  # noqa: E402  (score.py put harness-tools/ on sys.path)
PROF = json.load(open(HP.HOURLY_PROFILE))
share = [h['share'] for h in PROF['weekday']['hours']]
ANCH = {r['anchor_id']: r for r in csv.DictReader(open(HP.data('estimated', 'traffic-v1', 'anchors.csv')))}
MAP = {'cmp08_shivaji': ['SL18_shivaji'], 'cmp08_shinde': ['SL17_shinde'], 'cmp08_smjoshi': ['C18_smjoshi'], 'cmp08_rajaram': ['SL19_rajaram'],
       'cmp08_sangam': ['C18_sangam1', 'C18_sangam2'], 'cmp08_sancheti_rob': ['SL08_firodia'], 'cmp08_mhatre': ['SL15_mhatre'], 'cmp08_tilak': ['C18_pmcbhavan'],
       'cmp08_sambhaji': ['SL16_sambhaji'], 'cmp08_yerwada_ambedkar': ['SL25_26_yerwada']}
RIVER = ['cmp08_shivaji', 'cmp08_mhatre', 'cmp08_shinde', 'cmp08_tilak', 'cmp08_smjoshi', 'cmp08_sambhaji', 'cmp08_rajaram', 'cmp08_sangam', 'cmp08_yerwada_ambedkar']
geh = lambda m, c: math.sqrt(2 * (m - c) ** 2 / max(1, m + c))
def est_basis(path):
    rows = {json.loads(l)['id']: json.loads(l) for l in open(path)}
    out = []
    for o in p9.OBS['counts']:
        if o['id'] not in MAP: continue
        r = rows.get('x_' + p9.SITE[o['id']] + '_r2000'); w = r['sweep'][0]['ways'] if r else {}
        m = sum(v for k, v in w.items() if v is not None and not k.startswith('gunjan_e'))
        roles = {ANCH[a]['split'] for a in MAP[o['id']]}
        c = sum(float(ANCH[a]['target_daily_2026']) for a in MAP[o['id']]) * share[o['hour']]
        out.append({'id': o['id'], 'role': roles.pop() if len(roles) == 1 else 'mixed', 'hour': o['hour'], 'target': round(c), 'model': round(m), 'geh': geh(m, c), 'flow_ok': p9.flow_ok(m, c)})
    def agg(sel):
        if not sel: return None
        g = [x['geh'] for x in sel]
        return {'n': len(sel), 'geh_lt5': sum(x < 5 for x in g), 'flow_ok': sum(x['flow_ok'] for x in sel), 'mean_geh': round(st.mean(g), 1), 'median_geh': round(st.median(g), 1),
                'bias': round(sum(x['model'] for x in sel) / sum(x['target'] for x in sel) - 1, 3)}
    river = [x for x in out if x['id'] in RIVER]
    rm, rc = sum(x['model'] for x in river), sum(x['target'] for x in river)
    rh = [x for x in river if x['role'] == 'holdout']
    return {'sites': out, 'all': agg(out), 'calibration': agg([x for x in out if x['role'] == 'calibration']), 'holdout': agg([x for x in out if x['role'] == 'holdout']),
            'river': {'n': len(river), 'model': rm, 'target': round(rc), 'pct': round(rm / rc - 1, 3)},
            'river_holdout': {'n': len(rh), 'model': sum(x['model'] for x in rh), 'target': round(sum(x['target'] for x in rh)), 'pct': round(sum(x['model'] for x in rh) / sum(x['target'] for x in rh) - 1, 3)}}
if __name__ == '__main__':
    A = p9.score(sys.argv[1]); B = est_basis(sys.argv[1])
    print('== (A) official counts (p9 basis)')
    for x in A['sites']: print(f"  {x['id']:24} {x['role']:11} h{x['hour']:2} count={x['count']:6} model={x['model']:6} GEH={x['geh']:5.1f}")
    for k in ('all', 'calibration', 'holdout'): print(' ', k, {a: (round(b, 3) if isinstance(b, float) else b) for a, b in A[k].items()})
    print('  river', A['river'], 'river_holdout', A['river_holdout'])
    print('== (B) estimated 2026 targets')
    for x in B['sites']: print(f"  {x['id']:24} {x['role']:11} h{x['hour']:2} target={x['target']:6} model={x['model']:6} GEH={x['geh']:5.1f}")
    for k in ('all', 'calibration', 'holdout'): print(' ', k, B[k])
    print('  river', B['river'], 'river_holdout', B['river_holdout'])
    if '--json' in sys.argv: json.dump({'official': A, 'estimated': B}, open(sys.argv[sys.argv.index('--json') + 1], 'w'), indent=1)
