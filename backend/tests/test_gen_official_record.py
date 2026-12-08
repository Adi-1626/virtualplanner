"""Regression tests for harness-tools/validation/gen_official_record.py (B4)."""

import json
import sys
from pathlib import Path

import pytest

VAL_DIR = Path(__file__).resolve().parents[2] / "harness-tools" / "validation"
sys.path.insert(0, str(VAL_DIR))
import gen_official_record as gen  # noqa: E402


def _make_score_json(tmp_path: Path, name: str = "score.json", *, river_model_override: int | None = None, geh_override: int | None = None, drop_site: bool = False) -> Path:
    sites_data = [
        ("cmp08_shivaji", "calibration", 18, 7245, 2444),
        ("cmp08_mhatre", "holdout", 18, 9753, 5013),
        ("cmp08_shinde", "calibration", 18, 4636, 1631),
        ("cmp08_tilak", "holdout", 10, 2070, 1799),
        ("cmp08_smjoshi", "calibration", 11, 4036, 2080),
        ("cmp08_sambhaji", "holdout", 11, 4251, 2006),
        ("cmp08_rajaram", "calibration", 10, 7050, 7304),
        ("cmp08_sangam", "calibration", 19, 15640, 10907),
        ("cmp08_yerwada_ambedkar", "holdout", 18, 19143, 18890),
        ("cmp08_wadia_rob", "calibration", 11, 4454, 3084),
        ("cmp08_rangehill_rub", "holdout", 16, 1611, 2795),
        ("cmp08_sancheti_rob", "calibration", 19, 6255, 5720),
        ("gunjan17_09", "holdout", 9, 10034, 5804),
        ("gunjan17_14", "holdout", 14, 6581, 4084),
        ("gunjan17_19", "holdout", 19, 9460, 5804),
    ]
    if drop_site:
        sites_data = sites_data[:-1]

    import math
    sites = []
    for sid, role, hr, cnt, mod in sites_data:
        g = math.sqrt(2 * (mod - cnt) ** 2 / max(1, mod + cnt))
        sites.append({"id": sid, "name": sid, "role": role, "hour": hr, "count": cnt, "model": mod, "geh": g, "flow_ok": False})

    cal = [s for s in sites if s["role"] == "calibration"]
    hold = [s for s in sites if s["role"] == "holdout"]
    riv = [s for s in sites if s["id"] in gen.RIVER_IDS]
    riv_m = sum(s["model"] for s in riv) if river_model_override is None else river_model_override
    riv_c = sum(s["count"] for s in riv)

    payload = {
        "official": {
            "sites": sites,
            "all": {"n": len(sites), "geh_lt5": sum(1 for s in sites if s["geh"] < 5) if geh_override is None else geh_override, "flow_ok": 3, "mean_geh": 32.2},
            "calibration": {"n": len(cal), "geh_lt5": sum(1 for s in cal if s["geh"] < 5)},
            "holdout": {"n": len(hold), "geh_lt5": sum(1 for s in hold if s["geh"] < 5)},
            "river": {"model": riv_m, "count": riv_c, "pct": riv_m / riv_c - 1, "n": len(riv)},
            "river_holdout": {"model": 27708, "count": 35217, "pct": -0.213, "n": 4},
        },
        "estimated": {"sites": [], "river": {"n": 9, "model": 54248, "target": 88942, "pct": -0.39}},
    }
    p = tmp_path / name
    p.write_text(json.dumps(payload), encoding="utf-8")
    return p


def test_deterministic_generation_and_overwrite_protection(tmp_path):
    p = _make_score_json(tmp_path)
    bundle1 = gen.build_bundle(default_score=p, default_run="r1", synthetic_score=None, synthetic_run=None, code_revision="7e6d8b1")
    bundle2 = gen.build_bundle(default_score=p, default_run="r1", synthetic_score=None, synthetic_run=None, code_revision="7e6d8b1")
    assert gen.render_ts(bundle1) == gen.render_ts(bundle2)

    out_ts = tmp_path / "rec.ts"
    out_json = tmp_path / "rec.json"
    gen.write_records(bundle1, out_ts=out_ts, out_json=out_json, overwrite=False)
    assert out_ts.exists() and out_json.exists()

    # Refuses accidental overwrite without --overwrite
    with pytest.raises(gen.ValidationRecordError, match="already exists"):
        gen.write_records(bundle1, out_ts=out_ts, out_json=out_json, overwrite=False)

    # Refuses writing inside historical run directories
    hist_dir = tmp_path / "p18-run"
    hist_dir.mkdir()
    with pytest.raises(gen.ValidationRecordError, match="historical run directory"):
        gen.write_records(bundle1, out_ts=hist_dir / "rec.ts", out_json=None, overwrite=True)


def test_rejects_missing_corrupt_and_basis_mismatched_inputs(tmp_path):
    with pytest.raises(gen.ValidationRecordError, match="Missing score JSON"):
        gen.build_bundle(default_score=tmp_path / "missing.json", default_run="r", synthetic_score=None, synthetic_run=None, code_revision="abc")

    bad_sites = _make_score_json(tmp_path, "drop.json", drop_site=True)
    with pytest.raises(gen.ValidationRecordError, match="Expected 15 official sites"):
        gen.build_bundle(default_score=bad_sites, default_run="r", synthetic_score=None, synthetic_run=None, code_revision="abc")

    bad_geh = _make_score_json(tmp_path, "geh.json", geh_override=9)
    with pytest.raises(gen.ValidationRecordError, match="Inconsistent geh_lt5"):
        gen.build_bundle(default_score=bad_geh, default_run="r", synthetic_score=None, synthetic_run=None, code_revision="abc")

    bad_river = _make_score_json(tmp_path, "river.json", river_model_override=54247)
    with pytest.raises(gen.ValidationRecordError, match="River screen-line basis mismatch"):
        gen.build_bundle(default_score=bad_river, default_run="r", synthetic_score=None, synthetic_run=None, code_revision="abc")


def test_provenance_fingerprints_and_tier_location(tmp_path):
    p = _make_score_json(tmp_path)
    bundle = gen.build_bundle(default_score=p, default_run="r1", synthetic_score=None, synthetic_run=None, code_revision="7e6d8b1")
    assert bundle["dataClass"] == "model_output"
    assert bundle["simulationRevision"] == "7e6d8b1"
    assert bundle["codeRevision"] == "7e6d8b1"
    assert len(bundle["generatorSha256"]) == 64
    assert "score.py" in bundle["scoringFingerprints"]
    assert not (Path(__file__).resolve().parents[1] / "data" / "observed_validation" / "official_validation_record.json").exists()


def test_p13_gen_record_preserves_rescore_patch(tmp_path):
    import gen_record as gen_p13

    eval_path = tmp_path / "eval.jsonl"
    eval_path.write_text(
        json.dumps({
            "eval": "default",
            "params": {"demandScale": 1.0},
            "obs": [
                {"id": "jt01@9", "record": "jt01", "kind": "jt", "split": "holdout", "roadClass": "trunk", "area": "south", "hour": 9, "observed": 16, "model": 10.02, "routeKm": 4.74, "googleKm": 4.8, "range": [12, 20]},
                {"id": "cnt_sl_21@9", "record": "cnt_sl_21", "kind": "count", "split": "calibration", "roadClass": "trunk", "area": "river", "hour": 9, "observed": 10963, "model": 9999.0},
                {"id": "cnt_sl_23@19", "record": "cnt_sl_23", "kind": "count", "split": "holdout", "roadClass": "trunk", "area": "river", "hour": 19, "observed": 14948, "model": 8888.0},
            ],
        }) + "\n",
        encoding="utf-8",
    )
    score_path = _make_score_json(tmp_path, "off.json")
    patch_path = tmp_path / "p13rescore.jsonl"
    patch_path.write_text(
        json.dumps({
            "eval": "default",
            "obs": [
                {"id": "cnt_sl_21@9", "model": 10788.0},
                {"id": "cnt_sl_23@19", "model": 7084.0},
            ],
        }) + "\n",
        encoding="utf-8",
    )
    ts = gen_p13.build_record_source(
        run_id="p13-test",
        eval_jsonl=eval_path,
        default_name="default",
        official_default=score_path,
        patch_jsonl=patch_path,
    )
    assert "Record fix 2026-11-25" in ts
    assert '"model":10788.0' in ts and '"model":7084.0' in ts
    assert '"range":[12,20]' in ts
