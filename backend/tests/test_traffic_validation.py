"""The recorded validation verdict: computed from generated records, never loosened, and identical across backend and frontend."""
import json
import os
import re
from pathlib import Path

from observed import traffic_validation as tv

FE_DIR = Path(__file__).resolve().parents[2] / "frontend" / "src"
TS_BADGE = FE_DIR / "components" / "ui" / "badges" / "trafficValidation.ts"
TS_RECORD = FE_DIR / "engine" / "calibration" / "officialValidationRecord.ts"


def _load_ts_bundle() -> dict:
    src = TS_RECORD.read_text(encoding="utf-8")
    m = re.search(r"export const OFFICIAL_VALIDATION_RECORDS: OfficialValidationBundle = (\{.*\});\s*$", src, re.S)
    assert m is not None, "Missing OFFICIAL_VALIDATION_RECORDS export in generated TS record"
    return json.loads(m.group(1))


def test_summary_is_computed_and_still_fails():
    assert (tv.GEH_LIMIT, tv.GEH_SHARE, tv.SCREENLINE_LIMIT) == (5, 0.85, 0.05)
    assert tv.within() == (2, 15) and tv.within("calibration") == (1, 7) and tv.within("holdout") == (1, 8)
    s = tv.summary()
    assert s.startswith("Model FAILS validation") and "2 of 15" in s and "hold-out 1/8" in s and "−29.5%" in s
    assert "estimated data" in s and "not used" in s


def test_backend_and_frontend_hold_the_same_generated_records():
    badge_src = TS_BADGE.read_text(encoding="utf-8")
    assert "OFFICIAL_VALIDATION_RECORDS" in badge_src
    ts_bundle = _load_ts_bundle()
    assert ts_bundle == tv.RECORD_BUNDLE

    default_rec = ts_bundle["default"]
    assert [(s["id"], s["role"], s["count"], s["model"]) for s in default_rec["sites"]] == tv.COUNT_RESULTS
    assert (
        default_rec["river"]["crossings"],
        default_rec["river"]["model"],
        default_rec["river"]["count"],
    ) == (tv.RIVER_SCREENLINE["crossings"], tv.RIVER_SCREENLINE["model"], tv.RIVER_SCREENLINE["count"])

    # Must stay outside observed_* tiers and declare itself as generated model output
    assert "observed_" not in str(tv.RECORD_PATH.parent)
    assert tv.RECORD_BUNDLE.get("dataClass") == "model_output"
    assert tv.RECORD_BUNDLE.get("simulationRevision") == tv.RECORD_BUNDLE.get("codeRevision")
    assert tv.RECORD_BUNDLE.get("generatorSha256")
    assert "score.py" in tv.RECORD_BUNDLE.get("scoringFingerprints", {})

    # Synthetic and tuned records remain strictly separated from default
    syn_rec = tv.get_official_record("synthetic")
    assert syn_rec is not None and syn_rec["summary"]["gehAll"] == 1 and syn_rec["verdict"] == "fails_validation"
    assert tv.get_official_record("tuned") is None
