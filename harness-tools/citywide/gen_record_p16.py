#!/usr/bin/env python3
"""gen_record.py RUN_ID EVAL_JSONL SET_NAME DATASET_ID [OFFICIAL_SCORE_JSON]
-> $WT (default: this repo) frontend/src/engine/calibration/syntheticDemandRecord.ts (never typed by hand). p15 record (demand + supply + gateway loading / city congestion)."""
import json, sys
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), '..')))
import harness_paths as HP  # noqa: E402  (URBANOS_RUNS / URBANOS_DATA / repo paths, see harness-tools/README.md)
run, f, name, dataset = sys.argv[1:5]
off = None
if len(sys.argv) > 5:
    d = json.load(open(sys.argv[5]))["official"]
    off = {"gehAll": d["all"]["geh_lt5"], "gehHoldout": d["holdout"]["geh_lt5"], "n": d["all"]["n"], "nHoldout": d["holdout"]["n"], "riverPct": round(d["river"]["pct"], 4)}
ev = None
for l in open(f):
    d = json.loads(l)
    if d.get("eval") == name: ev = d
assert ev, name
keep = ("id", "record", "kind", "split", "roadClass", "area", "hour", "observed", "model", "routeKm", "googleKm")
obs = [{k: (round(v, 2) if isinstance(v, float) else v) for k, v in o.items() if k in keep} for o in ev["obs"]]
s = ev["set"]
params = {"scale": s["scale"], "betaMult": s["betaMult"], "supplyModel": "p14"}
sup = {k: s[k] for k in ("capacityFactor", "signalSatFactor") if k in s and s[k] != 1}
if sup: params["supply"] = sup
if s.get("localCostFactor") and s["localCostFactor"] != 1: params["localCostFactor"] = s["localCostFactor"]
for k in ("gatewayBalance", "cityCongestion", "cityVdf", "gatewayMeter", "signalWarrant"):
    if s.get(k): params[k] = s[k]
if s.get("gatewayBalance") and "gatewayReachM" in s: params["gatewayReachM"] = s["gatewayReachM"]
out = _os.path.join(HP.WT, "frontend", "src", "engine", "calibration", "syntheticDemandRecord.ts")
src = open(out).read()
head = src.split("export const P14_SYNTHETIC_RECORD")[0].replace("p15-run/gen_record.py from the recorded p15 runs (docs/urbanos/DEMO_P15.md)", "p16-run/gen_record_p16.py from the recorded p16 runs (docs/urbanos/CITYWIDE_P16.md)").replace("p14-demand-run/gen_record.py from the recorded p14 runs (docs/urbanos/DEMAND_P14.md)", "p16-run/gen_record_p16.py from the recorded p16 runs (docs/urbanos/CITYWIDE_P16.md)")
off_s = json.dumps(off) if off else "null"
body = f"export const P14_SYNTHETIC_RECORD: SyntheticDemandRecord | null = {{\n  runId: {json.dumps(run)},\n  datasetId: {json.dumps(dataset)},\n  params: {json.dumps(params)},\n  obs: {json.dumps(obs)} as ProjectObs[],\n  official: {off_s},\n}};\n"
open(out, "w").write(head + body)
print("written", out, params, len(obs), off)
