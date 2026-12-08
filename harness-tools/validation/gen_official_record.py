#!/usr/bin/env python3
"""Generate official validation records (TS + backend JSON) from score_p10.py --json outputs.

Produces deterministic, traceable records with schema/basis/GEH consistency validation and
refuses to overwrite existing records unless --overwrite is passed (or historical run paths).

Usage:
    python3 harness-tools/validation/gen_official_record.py \
        --default path/to/val_default.score.v2.json --default-run repro-20261130-official-default \
        --synthetic path/to/official.score.v2.json --synthetic-run repro-20261130-official \
        --revision 7e6d8b1 --overwrite
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

HT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HT))
import harness_paths as HP  # noqa: E402

TW = 0.52
GEH_LIMIT = 5.0
GEH_SHARE = 0.85
FLOW_SHARE = 0.85
SCREENLINE_LIMIT = 0.05
RIVER_IDS = frozenset({
    "cmp08_shivaji",
    "cmp08_mhatre",
    "cmp08_shinde",
    "cmp08_tilak",
    "cmp08_smjoshi",
    "cmp08_sambhaji",
    "cmp08_rajaram",
    "cmp08_sangam",
    "cmp08_yerwada_ambedkar",
})
HISTORICAL_RUN_DIRS = frozenset({
    "p9-run", "p10-run", "p11-run", "p12-run", "p13-run", "p14-final",
    "p15-run", "p16-run", "p17-run", "p18-run", "p19-run", "p20-run", "merge-run",
})
MEASUREMENT_BASIS = (
    "CMP 2008 river screen line (motorised share) and Gunjan Chowk 2017; "
    "Sambhaji Bridge model excludes two-wheelers (1 - TW, TW=0.52) to match its non-two-wheeler count."
)


class ValidationRecordError(ValueError):
    """Raised when input score JSON fails schema, model-config, or river-basis consistency checks."""


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _detect_git_revision(repo_dir: Path) -> str:
    try:
        out = subprocess.check_output(
            ["git", "-C", str(repo_dir), "rev-parse", "--short", "HEAD"],
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip()
        return out or "unknown"
    except Exception:
        return "unknown"


def _refuse_historical_target(target: Path) -> None:
    parts = set(target.resolve().parts)
    hit = parts & HISTORICAL_RUN_DIRS
    if hit:
        raise ValidationRecordError(f"Refusing to write inside historical run directory {sorted(hit)}: {target}")


def validate_and_build_entry(
    score_path: Path,
    *,
    model_id: str,
    model_label: str,
    model_config: dict,
    source_run: str,
    code_revision: str,
    expected_geh_lt5: int | None = None,
) -> dict:
    """Validate score_p10.py JSON schema, GEH totals, and Sambhaji river-basis consistency."""
    if not score_path.exists():
        raise ValidationRecordError(f"Missing score JSON file: {score_path}")

    raw = json.loads(score_path.read_text(encoding="utf-8"))
    if "official" not in raw or "estimated" not in raw:
        raise ValidationRecordError(f"Score JSON missing 'official' or 'estimated' top-level keys: {score_path}")

    off = raw["official"]
    est = raw["estimated"]
    for key in ("sites", "all", "calibration", "holdout", "river", "river_holdout"):
        if key not in off:
            raise ValidationRecordError(f"Score JSON official.{key} missing in {score_path}")

    sites = off["sites"]
    if len(sites) != 15:
        raise ValidationRecordError(f"Expected 15 official sites, got {len(sites)} in {score_path}")

    cal_sites = [s for s in sites if s.get("role") == "calibration"]
    hold_sites = [s for s in sites if s.get("role") == "holdout"]
    if len(cal_sites) != 7 or len(hold_sites) != 8:
        raise ValidationRecordError(
            f"Expected 7 calibration and 8 holdout sites, got {len(cal_sites)}/{len(hold_sites)} in {score_path}"
        )

    # Verify GEH < 5 tally matches site-level values
    calc_geh_lt5 = sum(1 for s in sites if float(s["geh"]) < GEH_LIMIT)
    if calc_geh_lt5 != off["all"]["geh_lt5"]:
        raise ValidationRecordError(
            f"Inconsistent geh_lt5 in {score_path}: sites give {calc_geh_lt5}, summary has {off['all']['geh_lt5']}"
        )
    if expected_geh_lt5 is not None and calc_geh_lt5 != expected_geh_lt5:
        raise ValidationRecordError(
            f"Unexpected geh_lt5 for {model_id}: got {calc_geh_lt5}, expected {expected_geh_lt5}"
        )

    # Verify river screen-line consistency: Sambhaji must NOT have /(1-TW) undone in river total
    river_sites = [s for s in sites if s["id"] in RIVER_IDS]
    if len(river_sites) != 9:
        raise ValidationRecordError(f"Expected 9 river crossings, got {len(river_sites)} in {score_path}")

    river_model_sum = sum(int(s["model"]) for s in river_sites)
    river_count_sum = sum(int(s["count"]) for s in river_sites)
    if river_model_sum != int(off["river"]["model"]) or river_count_sum != int(off["river"]["count"]):
        raise ValidationRecordError(
            f"River screen-line basis mismatch in {score_path}: sum of 9 river sites is "
            f"{river_model_sum}/{river_count_sum}, but official.river has {off['river']['model']}/{off['river']['count']}. "
            "Re-score with corrected harness-tools/validation/score.py (consistent Sambhaji 1-TW basis)."
        )

    river_pct = river_model_sum / river_count_sum - 1.0
    n_all = len(sites)
    passes_official = (
        (off["all"]["geh_lt5"] / n_all > GEH_SHARE)
        and (off["all"]["flow_ok"] / n_all > FLOW_SHARE)
        and (abs(river_pct) <= SCREENLINE_LIMIT)
    )

    est_sites = est.get("sites", [])
    est_river = est.get("river", {"n": 0, "model": 0, "target": 0, "pct": 0.0})

    return {
        "modelId": model_id,
        "modelLabel": model_label,
        "modelConfig": model_config,
        "sourceRun": source_run,
        "codeRevision": code_revision,
        "inputSha256": _sha256_file(score_path),
        "measurementBasis": MEASUREMENT_BASIS,
        "available": True,
        "stale": False,
        "verdict": "meets_criteria" if passes_official else "fails_validation",
        "sites": [
            {
                "id": s["id"],
                "name": s["name"],
                "role": s["role"],
                "hour": int(s["hour"]),
                "count": int(s["count"]),
                "model": int(s["model"]),
            }
            for s in sites
        ],
        "river": {
            "crossings": len(river_sites),
            "model": river_model_sum,
            "count": river_count_sum,
            "pct": round(river_pct, 6),
        },
        "summary": {
            "n": n_all,
            "gehAll": int(off["all"]["geh_lt5"]),
            "gehCalibration": int(off["calibration"]["geh_lt5"]),
            "nCalibration": int(off["calibration"]["n"]),
            "gehHoldout": int(off["holdout"]["geh_lt5"]),
            "nHoldout": int(off["holdout"]["n"]),
            "flowOk": int(off["all"]["flow_ok"]),
            "meanGeh": round(float(off["all"]["mean_geh"]), 3),
            "riverPct": round(river_pct, 6),
        },
        "estimatedSites": [
            {
                "id": s["id"],
                "role": s["role"],
                "hour": int(s["hour"]),
                "target": int(s["target"]),
                "model": int(s["model"]),
            }
            for s in est_sites
        ],
        "estimatedRiver": {
            "crossings": int(est_river["n"]),
            "model": int(est_river["model"]),
            "target": int(est_river["target"]),
        },
    }


def _sha256_text_lf(path: Path) -> str:
    return hashlib.sha256(path.read_bytes().replace(b"\r\n", b"\n")).hexdigest()


def _scoring_fingerprints() -> dict[str, str]:
    here = Path(__file__).resolve().parent
    fps: dict[str, str] = {}
    for name in ("score.py", "score_p10.py"):
        p = here / name
        if p.exists():
            fps[name] = _sha256_text_lf(p)
    return fps


def build_bundle(
    *,
    default_score: Path | None,
    default_run: str | None,
    synthetic_score: Path | None,
    synthetic_run: str | None,
    code_revision: str,
) -> dict:
    if not default_score and not synthetic_score:
        raise ValidationRecordError("At least one of --default or --synthetic must be provided")

    bundle: dict = {
        "schema": "twincity.official_validation_record/v1",
        "dataClass": "model_output",
        "codeRevision": code_revision,
        "simulationRevision": code_revision,
        "generatorSha256": _sha256_text_lf(Path(__file__).resolve()),
        "scoringFingerprints": _scoring_fingerprints(),
        "measurementBasis": MEASUREMENT_BASIS,
        "default": None,
        "synthetic": None,
        "tuned": None,
    }
    if default_score:
        bundle["default"] = validate_and_build_entry(
            default_score,
            model_id="default",
            model_label="Area estimate (class-typical flows, synthetic OFF)",
            model_config={"demandModel": "area_estimate", "supplyModel": "p13", "syntheticDemand": False},
            source_run=default_run or default_score.parent.name,
            code_revision=code_revision,
        )
    if synthetic_score:
        bundle["synthetic"] = validate_and_build_entry(
            synthetic_score,
            model_id="synthetic",
            model_label="Synthetic demo model (pune_synthetic_demand_v2, p14 supply)",
            model_config={
                "demandModel": "synthetic",
                "datasetId": "pune_synthetic_demand_v2",
                "supplyModel": "p14",
                "syntheticDemand": True,
            },
            source_run=synthetic_run or synthetic_score.parent.name,
            code_revision=code_revision,
        )
    return bundle


def render_ts(bundle: dict) -> str:
    payload = json.dumps(bundle, indent=2, ensure_ascii=False)
    return (
        "// GENERATED by harness-tools/validation/gen_official_record.py from saved score_p10.py outputs; do not edit by hand.\n"
        "// Re-generate only from a scored official validation run; never modifies historical artifacts.\n"
        "export interface OfficialSiteRecord {\n"
        "  id: string;\n"
        "  name: string;\n"
        "  role: 'calibration' | 'holdout';\n"
        "  hour: number;\n"
        "  count: number;\n"
        "  model: number;\n"
        "}\n\n"
        "export interface OfficialEstimatedSiteRecord {\n"
        "  id: string;\n"
        "  role: 'calibration' | 'holdout';\n"
        "  hour: number;\n"
        "  target: number;\n"
        "  model: number;\n"
        "}\n\n"
        "export interface OfficialModelValidationRecord {\n"
        "  modelId: 'default' | 'synthetic' | 'tuned';\n"
        "  modelLabel: string;\n"
        "  modelConfig: {\n"
        "    demandModel: 'area_estimate' | 'synthetic';\n"
        "    datasetId?: string;\n"
        "    supplyModel: 'p13' | 'p14';\n"
        "    syntheticDemand: boolean;\n"
        "  };\n"
        "  sourceRun: string;\n"
        "  codeRevision: string;\n"
        "  inputSha256: string;\n"
        "  measurementBasis: string;\n"
        "  available: boolean;\n"
        "  stale: boolean;\n"
        "  verdict: 'fails_validation' | 'meets_criteria';\n"
        "  sites: OfficialSiteRecord[];\n"
        "  river: { crossings: number; model: number; count: number; pct: number };\n"
        "  summary: {\n"
        "    n: number; gehAll: number; gehCalibration: number; nCalibration: number;\n"
        "    gehHoldout: number; nHoldout: number; flowOk: number; meanGeh: number; riverPct: number;\n"
        "  };\n"
        "  estimatedSites: OfficialEstimatedSiteRecord[];\n"
        "  estimatedRiver: { crossings: number; model: number; target: number };\n"
        "}\n\n"
        "export interface OfficialValidationBundle {\n"
        "  schema: string;\n"
        "  dataClass: 'model_output';\n"
        "  codeRevision: string;\n"
        "  simulationRevision: string;\n"
        "  generatorSha256: string;\n"
        "  scoringFingerprints: Record<string, string>;\n"
        "  measurementBasis: string;\n"
        "  default: OfficialModelValidationRecord | null;\n"
        "  synthetic: OfficialModelValidationRecord | null;\n"
        "  tuned: OfficialModelValidationRecord | null;\n"
        "}\n\n"
        f"export const OFFICIAL_VALIDATION_RECORDS: OfficialValidationBundle = {payload};\n"
    )


def write_records(
    bundle: dict,
    *,
    out_ts: Path | None,
    out_json: Path | None,
    overwrite: bool = False,
) -> None:
    targets = [p for p in (out_ts, out_json) if p is not None]
    for t in targets:
        _refuse_historical_target(t)
        if t.exists() and not overwrite:
            raise ValidationRecordError(f"Output already exists (pass --overwrite to replace): {t}")
    if out_ts is not None:
        out_ts.parent.mkdir(parents=True, exist_ok=True)
        out_ts.write_text(render_ts(bundle), encoding="utf-8", newline="\n")
    if out_json is not None:
        out_json.parent.mkdir(parents=True, exist_ok=True)
        out_json.write_text(json.dumps(bundle, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Generate official validation records from score_p10.py JSON outputs.")
    ap.add_argument("--default", type=Path, help="App-default score_p10.py JSON file")
    ap.add_argument("--default-run", help="Run id label for app-default score")
    ap.add_argument("--synthetic", type=Path, help="Synthetic score_p10.py JSON file")
    ap.add_argument("--synthetic-run", help="Run id label for synthetic score")
    ap.add_argument("--revision", help="Git code revision (defaults to WT HEAD)")
    ap.add_argument(
        "--out-ts",
        type=Path,
        default=Path(HP.WT) / "frontend" / "src" / "engine" / "calibration" / "officialValidationRecord.ts",
    )
    ap.add_argument(
        "--out-json",
        type=Path,
        default=Path(HP.WT) / "backend" / "data" / "validation_records" / "official_validation_record.json",
    )
    ap.add_argument("--overwrite", action="store_true", help="Allow replacing existing non-historical record files")
    ap.add_argument("--check", action="store_true", help="Validate inputs without writing output files")
    args = ap.parse_args(argv)

    rev = args.revision or _detect_git_revision(Path(HP.WT))
    bundle = build_bundle(
        default_score=args.default,
        default_run=args.default_run,
        synthetic_score=args.synthetic,
        synthetic_run=args.synthetic_run,
        code_revision=rev,
    )
    if args.check:
        print("check OK", rev)
        return 0
    write_records(bundle, out_ts=args.out_ts, out_json=args.out_json, overwrite=args.overwrite)
    print("written", args.out_ts, args.out_json)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
