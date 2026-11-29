#!/usr/bin/env python3
"""choose.py -> choice.json: applies RULE_p16.md mechanically. J from calscr.merged.jsonl (calibration loss, 15 iters),
H = static harness pass count from hK*.jsonl (41 areas x 4 hours). Candidates: J <= J(K0)+0.04; highest H; ties lower J.
If no candidate beats the incumbent's H, the incumbent (K0) stays."""
import json, glob
sets = json.load(open('sets_screen.json')) + json.load(open('sets_screen2.json'))
# scope amendment (RULE_p16.md, 2026-11-26 22:50 IST): candidates reduced to K0 and K1
sets = [s for s in sets if s['name'].split('_')[0] in ('K0', 'K1')]
J = {}
for l in open('calscr.merged.jsonl'):
    d = json.loads(l); J[d['eval']] = d['J']
H, Hrows = {}, {}
for s in sets:
    k = s['name'].split('_')[0]  # K0..K5
    f = f'h{k}.jsonl'
    rows = [json.loads(l) for l in open(f) if l.strip()] if glob.glob(f) else []
    rows = list({(r['area'], r['hour']): r for r in rows if 'area' in r}.values())  # last row per area x hour (re-runs)
    Hrows[s['name']] = len(rows)
    H[s['name']] = sum(1 for r in rows if r.get('bands', {}).get('pass'))
inc = sets[0]['name']
tab = [{'name': s['name'], 'J': J.get(s['name']), 'H': H[s['name']], 'rows': Hrows[s['name']]} for s in sets]
ok = [t for t in tab if t['J'] is not None and J.get(inc) is not None and t['J'] <= J[inc] + 0.04 and t['rows'] == 164]
best = sorted(ok, key=lambda t: (-t['H'], t['J']))[0] if ok else None
chosen = best['name'] if best and best['H'] > H[inc] else inc
out = {'table': tab, 'incumbent': inc, 'eligible': [t['name'] for t in ok], 'chosen': chosen, 'set': next(s for s in sets if s['name'] == chosen)}
json.dump(out, open('choice.json', 'w'), indent=1)
json.dump([dict(out['set'], name='p16-' + chosen)], open('sets_final.json', 'w'))
print(json.dumps(out, indent=1))
