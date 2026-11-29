#!/usr/bin/env python3
"""Apply the validation-v1 2026-11-25 record fix to the recorded p13 run (projectValidationRecord.ts): the two changed count
records' model values are replaced by the re-run on the fixed records (p13rescore.jsonl: same cached areas, same params,
60 FW its, harness on branch p14 with the p13 supply model); every other value is the original run. Never typed by hand."""
import json, re
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), '..')))
import harness_paths as HP  # noqa: E402  (URBANOS_RUNS / URBANOS_DATA / repo paths, see harness-tools/README.md)
P = _os.path.join(HP.WT, 'frontend', 'src', 'engine', 'calibration', 'projectValidationRecord.ts')
new = {}
for l in open(_os.environ.get('RESCORE') or HP.runs('p14-final', 'p13rescore.jsonl')):  # output of validation/p13rescore.sh
    d = json.loads(l)
    if 'eval' in d: new[d['eval']] = {o['id']: round(o['model'], 0) for o in d['obs']}
src = open(P).read()
head, rest = src.split('  defaultObs: ', 1)
dpart, tpart = rest.split('  tuned: ', 1)
def patch(part, vals):
    for oid, m in vals.items():
        pat = re.compile(r'(\{"id":"%s"[^}]*"model":)([-\d.]+)' % re.escape(oid))
        part, n = pat.subn(lambda x: x.group(1) + json.dumps(float(m)), part)
        assert n == 1, (oid, n)
    return part
dpart = patch(dpart, new['default']); tpart = patch(tpart, new['tuned_s1'])
note = "// Record fix 2026-11-25 (urbanos-data/estimated/validation-v1/CHANGELOG.md): cnt_sl_21 and cnt_sl_23 re-run on the fixed records\n// (harness-tools/validation/p13_record_patch.py from p13rescore.jsonl; same areas, parameters and iterations); all other values as run.\n"
if 'Record fix 2026-11-25' not in head: head = head.replace('import type { ProjectObs }', note + 'import type { ProjectObs }', 1)
open(P, 'w').write(head + '  defaultObs: ' + dpart + '  tuned: ' + tpart)
print('patched', new)
