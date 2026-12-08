#!/usr/bin/env python3
"""Write frontend/src/engine/calibration/projectValidationRecord.ts from recorded p13 runs.

usage:
  gen_record.py RUN_ID EVAL_JSONL DEFAULT_NAME OFFICIAL_DEFAULT_SCORE_JSON [TUNED_NAME OFFICIAL_TUNED_SCORE_JSON] [--patch RESCORE_JSONL] [--out OUT_TS]
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os as _os
import sys as _sys
from pathlib import Path

_sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), '..')))
import harness_paths as HP  # noqa: E402  (URBANOS_RUNS / URBANOS_DATA / repo paths, see harness-tools/README.md)

J = lambda x: json.dumps(x, separators=(',', ':'))


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes().replace(b'\r\n', b'\n')).hexdigest()


def _load_evals(evf: Path) -> dict[str, dict]:
    evals: dict[str, dict] = {}
    with evf.open('r', encoding='utf-8') as fh:
        for line in fh:
            if not line.strip():
                continue
            d = json.loads(line)
            if 'eval' in d:
                evals[d['eval']] = d
    return evals


def _load_patch_map(rescore_path: Path) -> dict[str, dict[str, float]]:
    if not rescore_path.exists():
        raise FileNotFoundError(f"Missing rescore patch JSONL: {rescore_path}")
    out: dict[str, dict[str, float]] = {}
    with rescore_path.open('r', encoding='utf-8') as fh:
        for line in fh:
            if not line.strip():
                continue
            d = json.loads(line)
            if 'eval' in d:
                out[d['eval']] = {o['id']: float(round(o['model'], 0)) for o in d['obs']}
    return out


def _build_obs(raw_obs: list[dict], overrides: dict[str, float] | None = None) -> tuple[list[dict], list[str]]:
    seen_ids = {o['id'] for o in raw_obs}
    applied: list[str] = []
    if overrides:
        missing = sorted(oid for oid in overrides if oid not in seen_ids)
        if missing:
            raise ValueError(f"Rescore patch ids not found in eval obs: {missing}")
    out = []
    for o in raw_obs:
        r = {k: o[k] for k in ('id', 'record', 'kind', 'split', 'roadClass', 'area', 'hour', 'observed')}
        model = overrides[o['id']] if overrides and o['id'] in overrides else o['model']
        if overrides and o['id'] in overrides:
            applied.append(o['id'])
        r['model'] = None if model is None else round(model, 2 if o['kind'] == 'jt' else 0)
        if o['kind'] == 'jt' and model is not None:
            r['routeKm'] = round(o['routeKm'], 2)
            r['googleKm'] = o['googleKm']
        if 'range' in o and isinstance(o['range'], list) and len(o['range']) == 2:
            r['range'] = o['range']
        if o.get('note'):
            r['note'] = o['note']
        out.append(r)
    return out, applied


def _official(path: Path) -> dict:
    d = json.loads(path.read_text(encoding='utf-8'))['official']
    return {
        'gehAll': d['all']['geh_lt5'],
        'gehHoldout': d['holdout']['geh_lt5'],
        'n': d['all']['n'],
        'nHoldout': d['holdout']['n'],
        'riverPct': round(d['river']['pct'], 4),
    }


def build_record_source(
    *,
    run_id: str,
    eval_jsonl: Path,
    default_name: str,
    official_default: Path,
    tuned_name: str | None = None,
    official_tuned: Path | None = None,
    patch_jsonl: Path | None = None,
) -> str:
    evals = _load_evals(eval_jsonl)
    if default_name not in evals:
        raise KeyError(f"Default eval set {default_name!r} not in {eval_jsonl}")
    patches = _load_patch_map(patch_jsonl) if patch_jsonl else {}
    def_patch = patches.get(default_name) or patches.get('default')
    if patch_jsonl and not def_patch:
        raise ValueError(f"Rescore patch {patch_jsonl} has no entry for {default_name!r} or 'default'")

    default_obs, applied_def = _build_obs(evals[default_name]['obs'], def_patch)

    tuned_expr = 'null'
    applied_tuned: list[str] = []
    if tuned_name:
        if tuned_name not in evals:
            raise KeyError(f"Tuned eval set {tuned_name!r} not in {eval_jsonl}")
        if official_tuned is None:
            raise ValueError("official_tuned score JSON is required when tuned_name is given")
        tun_patch = patches.get(tuned_name) or patches.get('tuned_s1')
        if patch_jsonl and not tun_patch:
            raise ValueError(f"Rescore patch {patch_jsonl} has no entry for {tuned_name!r} or 'tuned_s1'")
        tuned_obs, applied_tuned = _build_obs(evals[tuned_name]['obs'], tun_patch)
        tuned_expr = '{ name: %s, params: %s, obs: %s as ProjectObs[], official: %s }' % (
            J(tuned_name),
            J(evals[tuned_name]['params']),
            J(tuned_obs),
            J(_official(official_tuned)),
        )

    gen_hash = _sha256(Path(__file__).resolve())
    patch_note = ''
    if patch_jsonl:
        patch_hash = _sha256(patch_jsonl)
        ids_note = ', '.join(sorted(set(applied_def) | set(applied_tuned)))
        patch_note = (
            f"// Record fix 2026-11-25 (rescore patch sha256={patch_hash[:12]}): {ids_note} re-run on fixed records\n"
            "// (integrated inside harness-tools/validation/gen_record.py --patch; all other values as run).\n"
        )

    return (
        f"// GENERATED by harness-tools/validation/gen_record.py (sha256={gen_hash[:12]}) from the recorded p13 runs (run {run_id}); do not edit by hand.\n"
        "// Re-generate only from a re-run (docs/urbanos/VALIDATION_P13.md §8). Values: model output per record and the estimated / third-party\n"
        "// observations it is scored against (urbanos-data/estimated/validation-v1); official-count check numbers from the 15-site harness.\n"
        f"{patch_note}"
        "import type { ProjectObs } from './projectCheck';\n"
        "import type { SupplyParams } from '../simulation/supplyParams';\n"
        "import type { OfficialCheckNumbers } from './tunedSupply';\n"
        "export const P13_RECORD: { runId: string; defaultObs: ProjectObs[]; officialDefault: OfficialCheckNumbers | null; tuned: { name: string; params: SupplyParams; obs: ProjectObs[]; official: OfficialCheckNumbers | null } | null } = {\n"
        f"  runId: {J(run_id)},\n"
        f"  defaultObs: {J(default_obs)} as ProjectObs[],\n"
        f"  officialDefault: {J(_official(official_default))},\n"
        f"  tuned: {tuned_expr},\n"
        "};\n"
    )


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description='Generate projectValidationRecord.ts from p13 eval outputs.')
    ap.add_argument('positional', nargs='+', help='RUN_ID EVAL_JSONL DEFAULT_NAME OFFICIAL_DEFAULT [TUNED_NAME OFFICIAL_TUNED]')
    ap.add_argument('--patch', type=Path, help='Optional p13rescore.jsonl overriding cnt_sl_21 / cnt_sl_23 without dropping fixes')
    ap.add_argument('--out', type=Path, default=Path(HP.WT) / 'frontend' / 'src' / 'engine' / 'calibration' / 'projectValidationRecord.ts')
    args = ap.parse_args(argv)
    if len(args.positional) not in (4, 6):
        ap.error('Expected 4 or 6 positional arguments')
    run_id, evf, dname, offd = args.positional[:4]
    tname, offt = (args.positional[4], Path(args.positional[5])) if len(args.positional) == 6 else (None, None)
    src = build_record_source(
        run_id=run_id,
        eval_jsonl=Path(evf),
        default_name=dname,
        official_default=Path(offd),
        tuned_name=tname,
        official_tuned=offt,
        patch_jsonl=args.patch,
    )
    args.out.write_text(src, encoding='utf-8', newline='\n')
    print('written', len(src), 'bytes ->', args.out)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
