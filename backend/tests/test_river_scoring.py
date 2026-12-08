"""Regression tests for consistent Sambhaji Bridge two-wheeler exclusion in river screen-line scoring."""

import json
import sys
from pathlib import Path

VAL_DIR = Path(__file__).resolve().parents[2] / "harness-tools" / "validation"
sys.path.insert(0, str(VAL_DIR))
import score as val_score  # noqa: E402


def test_river_screenline_applies_sambhaji_two_wheeler_adjustment_once(tmp_path):
    # Use the 9 river crossing volumes (with Sambhaji unadjusted raw model volume 4179 -> 4179 * 0.48 = 2006)
    raw_river_models = {
        "shivaji_18": 2444,
        "mhatre_18": 5013,
        "shinde_18": 1631,
        "tilak_10": 1799,
        "smjoshi_11": 2080,
        "sambhaji_11": 4179,
        "rajaram_10": 7304,
        "sangam_19": 10907,
        "yerwada_18": 18890,
        "wadia_11": 3084,
        "rangehill_16": 2795,
        "sancheti_19": 5720,
        "nagar_09": 5804,
        "nagar_14": 4084,
        "nagar_19": 5804,
    }
    jsonl = tmp_path / "run.area.jsonl"
    with jsonl.open("w", encoding="utf-8") as f:
        for site, vol in raw_river_models.items():
            row = {
                "id": f"x_{site}_r2000",
                "sweep": [{"ways": {"w1": vol}, "components": {"calibratedCordonPoints": 1, "cordonPoints": 1}}],
            }
            f.write(json.dumps(row) + "\n")

    res = val_score.score(str(jsonl))
    samb = next(s for s in res["sites"] if s["id"] == "cmp08_sambhaji")
    assert samb["model"] == round(4179 * (1 - val_score.TW)) == 2006
    # River total must include Sambhaji's 2006 (not 4179 and not double-adjusted 2006*0.48)
    assert res["river"]["model"] == 52074
    assert res["river"]["count"] == 73824
    assert round(res["river"]["pct"] * 100, 1) == -29.5
