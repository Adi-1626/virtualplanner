#!/usr/bin/env python3
"""p19 demand-v3 (label `synthetic`): congested-time feedback from assignment to trip distribution.

Standard four-step practice: the distribution step must see the congested travel times the assignment produces, not the
free-running times (NCHRP Report 716 "Travel Demand Forecasting: Parameters and Techniques", TRB 2012, ch. 4 and 6,
"feedback loop"; FHWA Travel Model Validation and Reasonableness Checking Manual, 2nd ed. 2010, §5/§9 feedback
convergence; Boyce, Zhang & Lupa 1994 TRR 1443 / Boyce & Xiong 2004: averaging the successive skims (MSA) converges).

One round:
  1. build_demand.py --v2 --dump-od-hour 9 [--impedance-in skim_k.npz]  -> the 09:00 road OD (Indo-HCM mid-block PCU)
  2. MSA traffic assignment of that OD on the build's main-road skeleton (ITERS all-or-nothing loadings, 1/k averaging),
     link capacity and speed-flow curve exactly as the app's city-wide skeleton loading (syntheticDemand.ts
     skeletonCapacityPcu: Indo-HCM 2017 Table 5.4; cityVdf 'p14': the fitted Indo-HCM Table 5.7 curve normalised so the
     skeleton's peak running time holds at v/c 0.75)
  3. zone-to-zone skim on the loaded link times (same connector and intrazonal rules as the free-running skim)
  4. skim_{k+1} = skim_k + (skim_new - skim_k) / (k+1)   (method of successive averages on the skim)
The gravity is then refitted on the averaged skim to the SAME CMP-2024 trip-length targets (build_demand.py v2 rules):
totals, trip ends, mode shares and trip lengths are unchanged; only which zone pairs trade trips changes (fewer through
congested crossings).

ASSUMED (no Pune source): the 09:00 hour is the loading hour of the one skim the asset carries (HBW is 71 % of trips and
the morning is its outbound peak); 8 assignment iterations; 3 feedback rounds.
"""
import argparse, heapq, json, math, os, pickle, subprocess, sys, time
import numpy as np

SCRIPTS = os.path.dirname(os.path.abspath(__file__))
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), '..', '..', '..')))
import urbanos_paths as UP  # noqa: E402  (URBANOS_DATA + repo-relative paths, see data-pipeline/README.md)
HERE = UP.data("synthetic", "demand-v3")
OUT = os.path.join(HERE, "out")
BUILD = os.path.join(SCRIPTS, "build_demand.py")
sys.path.insert(0, SCRIPTS)
import build_demand as bd  # noqa: E402

LANE = {"undivided2": 1200, "divided4": 1350, "divided6": 1400}   # Indo-HCM 2017 Table 5.4 (supplyConfig.laneCapacityPcu)
VDF = {"alpha": 2.70, "beta": 6.54, "s0": 0.81}                   # supplyConfig.vdf (fitted to Indo-HCM Table 5.7)


def cap_pcu(cls):
    if cls.endswith("_link"):
        return LANE["undivided2"]
    if cls in ("motorway", "trunk"):
        return 3 * LANE["divided6"]
    if cls == "primary":
        return 2 * LANE["divided4"]
    if cls == "secondary":
        return 1.5 * LANE["divided4"]
    return LANE["undivided2"]


def p14(x):
    a, b, s0 = VDF["alpha"], VDF["beta"], VDF["s0"]
    x = max(0.0, x)
    return (1 + a * x ** b) / s0 if x <= 1 else (1 + a + a * b * (x - 1)) / s0


REF = p14(0.75)


def aon(n, adj, conn, od, t):
    """All-or-nothing loading of od (Z x Z PCU/h) with link times t; adj[u] = [(v, e)]. Returns link flows."""
    Z = od.shape[0]
    flow = np.zeros(len(t))
    arrive = {}
    for zj, cs in enumerate(conn):
        for node, ts, _ in cs:
            arrive.setdefault(node, []).append((zj, ts))
    for o in range(Z):
        row = od[o]
        if row.sum() <= 0:
            continue
        dist = [math.inf] * n; pred = [-1] * n; order = []
        h = []
        for node, ts, _ in conn[o]:
            if ts < dist[node]:
                dist[node] = ts; heapq.heappush(h, (ts, node))
        while h:
            du, u = heapq.heappop(h)
            if du > dist[u]:
                continue
            order.append(u)
            for v, e in adj[u]:
                nd = du + t[e]
                if nd < dist[v]:
                    dist[v] = nd; pred[v] = e; heapq.heappush(h, (nd, v))
        # each destination at its best connector node
        best = {}
        for node, lst in arrive.items():
            if dist[node] == math.inf:
                continue
            for zj, ts in lst:
                c = dist[node] + ts
                if zj not in best or c < best[zj][0]:
                    best[zj] = (c, node)
        load = {}
        for zj, (c, node) in best.items():
            if zj != o and row[zj] > 0:
                load[node] = load.get(node, 0.0) + row[zj]
        if not load:
            continue
        # push node loads back along the tree, farthest first
        for u in reversed(order):
            l = load.get(u)
            if not l:
                continue
            e = pred[u]
            if e < 0:
                continue
            flow[e] += l
            fu = EDGE_FROM[e]
            load[fu] = load.get(fu, 0.0) + l
    return flow


def assign(net, od, iters):
    global EDGE_FROM
    coords, edges, conn = net["coords"], net["edges"], net["conn"]
    n = len(coords)
    t0 = np.array([e[2] for e in edges], dtype=float)
    cap = np.array([cap_pcu(e[4]) for e in edges], dtype=float)
    EDGE_FROM = [e[0] for e in edges]
    adj = [[] for _ in range(n)]
    for k, e in enumerate(edges):
        adj[e[0]].append((e[1], k))
    x = np.zeros(len(edges)); t = t0.copy()
    for k in range(1, iters + 1):
        y = aon(n, adj, conn, od, t)
        x += (y - x) / k
        t = t0 * np.array([p14(v) for v in x / cap]) / REF
        vc = x / cap
        bd.log(f"  MSA {k}/{iters}: vkm-weighted v/c>1.2 share {float((x * np.array([e[3] for e in edges]))[vc > 1.2].sum() / max(1e-9, (x * np.array([e[3] for e in edges])).sum())):.3f}")
    return x, t, cap


def skim(net, t):
    edges = [(u, v, float(t[k]), l, c, w) for k, (u, v, _, l, c, w) in enumerate(net["edges"])]
    zones = net["zones"]
    T, D = bd.all_zone_times(zones, net["coords"], edges, net["conn"])
    return T, D


def run_build(tag, extra):
    cmd = [sys.executable, BUILD, "--v2", "--tag", tag, "--dump-od-hour", "9"] + extra
    bd.log("build:", " ".join(cmd))
    r = subprocess.run(cmd, capture_output=True, text=True)
    open(os.path.join(OUT, f"build_{tag}.log"), "w").write(r.stdout + r.stderr)
    if r.returncode:
        print(r.stdout[-3000:], r.stderr[-3000:]); raise SystemExit("build failed")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--rounds", type=int, default=3)
    ap.add_argument("--iters", type=int, default=8)
    ap.add_argument("--tag", default="v4")
    a = ap.parse_args()
    t_start = time.time()
    hist = []
    run_build(f"{a.tag}_fb0", [])
    T = D = None
    for r in range(1, a.rounds + 1):
        net = pickle.load(open(os.path.join(OUT, "network.pkl"), "rb"))
        od = np.load(os.path.join(OUT, "od_pcu_h9.npz"))["od"]
        bd.log(f"round {r}: 09:00 OD {od.sum():,.0f} PCU")
        x, t, cap = assign(net, od, a.iters)
        Tn, Dn = skim(net, t)
        Tn = np.where(np.isinf(Tn), 4 * 3600, Tn); Dn = np.where(np.isinf(Dn), 100000, Dn)
        chg = None
        if T is None:
            f0 = np.load(os.path.join(OUT, "impedance_v2.npz")); T0 = f0["T"]
            T, D = Tn, Dn
        else:
            chg = float(np.abs(Tn - T).sum() / T.sum())
            T = T + (Tn - T) / (r); D = D + (Dn - D) / (r)
        L = np.array([e[3] for e in net["edges"]])
        vc = x / cap
        rec = {"round": r, "od_pcu_09": round(float(od.sum())), "vkm_share_vc_gt_1_2": round(float((x * L)[vc > 1.2].sum() / (x * L).sum()), 4),
               "mean_time_ratio_vs_free": round(float(np.mean(T[T0 < 3600 * 4] / np.maximum(1, T0[T0 < 3600 * 4]))), 4)}
        if chg is not None:
            rec["skim_rel_change_new_vs_avg"] = round(chg, 4)
        hist.append(rec); bd.log("feedback", rec)
        np.savez_compressed(os.path.join(OUT, f"skim_fb{r}.npz"), T=T, D=D)
        last = r == a.rounds
        note = json.dumps({"method": "congested-time feedback, MSA on skims (NCHRP 716 2012; FHWA validation manual 2010; Boyce et al. 1994)",
                           "loadingHour": 9, "assignmentIterations": a.iters, "rounds": r, "vdf": "Indo-HCM Table 5.7 fit, normalised at v/c 0.75 (as cityVdf p14)",
                           "history": hist, "label": "synthetic"})
        run_build(a.tag if last else f"{a.tag}_fb{r}", ["--impedance-in", os.path.join(OUT, f"skim_fb{r}.npz"), "--feedback-note", note])
    json.dump({"history": hist, "seconds": round(time.time() - t_start)}, open(os.path.join(HERE, "report", "feedback_report.json"), "w"), indent=1)
    bd.log("feedback done", round(time.time() - t_start), "s")


if __name__ == "__main__":
    main()
