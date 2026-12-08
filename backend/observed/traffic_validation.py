"""
Recorded traffic-model validation results (TAG M3.1) loaded from generated JSON.

Reads backend/data/validation_records/official_validation_record.json (generated
model outputs produced by harness-tools/validation/gen_official_record.py from
scored official validation outputs; kept outside observed_* data tiers).
Never hand-maintained duplicate arrays. The criteria are TAG's and are never loosened.
"""

from __future__ import annotations

import json
import math
from pathlib import Path

GEH_LIMIT = 5
GEH_SHARE = 0.85
SCREENLINE_LIMIT = 0.05

RECORD_PATH = Path(__file__).resolve().parent.parent / "data" / "validation_records" / "official_validation_record.json"
RECORD_BUNDLE = json.loads(RECORD_PATH.read_text(encoding="utf-8"))
_DEFAULT_RECORD = RECORD_BUNDLE.get("default") or {}

# (id, role, count, model): motor vehicles per hour, both directions, at the counted hour
COUNT_RESULTS = [
    (s["id"], s["role"], int(s["count"]), int(s["model"]))
    for s in _DEFAULT_RECORD.get("sites", [])
]
RIVER_SCREENLINE = {
    "crossings": int(_DEFAULT_RECORD["river"]["crossings"]),
    "model": int(_DEFAULT_RECORD["river"]["model"]),
    "count": int(_DEFAULT_RECORD["river"]["count"]),
} if _DEFAULT_RECORD.get("river") else {"crossings": 0, "model": 0, "count": 0}

# Speed tests (docs/ENGINEERING_VALIDATION.md §5.0, code c916854, outdated): 4/21, 27/120, 2/9 within 15%, all below 85%
SPEEDS_FAIL = True
EDGE_FLOW_BASIS = (
    "class-typical edge flows; edge flows calibrated to estimated data (pune_estimated_traffic_v1) tried, not used: "
    "worse on hold-out; area demand from estimated zone land use matched to estimated volumes (p11) tried, not used: "
    "worse on the hold-out river screen line"
)


def get_official_record(model_id: str = "default") -> dict | None:
    """Return the generated official validation record for 'default', 'synthetic', or 'tuned' (None if unavailable)."""
    return RECORD_BUNDLE.get(model_id)


def geh(m: float, c: float) -> float:
    return math.sqrt(2 * (m - c) ** 2 / max(1.0, m + c))


def within(role: str | None = None) -> tuple[int, int]:
    rows = [r for r in COUNT_RESULTS if role is None or r[1] == role]
    return sum(geh(r[3], r[2]) < GEH_LIMIT for r in rows), len(rows)


def river_error() -> float:
    if not RIVER_SCREENLINE["count"]:
        return float("nan")
    return RIVER_SCREENLINE["model"] / RIVER_SCREENLINE["count"] - 1


def fails() -> bool:
    w, n = within()
    if n == 0:
        return True
    err = river_error()
    return w / n <= GEH_SHARE or (not math.isfinite(err)) or abs(err) > SCREENLINE_LIMIT or SPEEDS_FAIL


def summary() -> str:
    w, n = within()
    wc, nc = within("calibration")
    wh, nh = within("holdout")
    e = river_error()
    verdict = "FAILS validation" if fails() else "meets the recorded criteria"
    return (
        f"Model {verdict} (TAG M3.1: {w} of {n} counts within GEH 5, calibration {wc}/{nc}, hold-out {wh}/{nh}; "
        f"river screen line {'−' if e < 0 else '+'}{abs(e) * 100:.1f}%; {EDGE_FLOW_BASIS}). Compare options, not forecasts."
    )
