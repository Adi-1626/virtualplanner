#!/usr/bin/env python3
"""
Pune SYNTHETIC 4-step demand, v1 (label `synthetic`; demo only, never measured, never mixed with official/estimated data).

Input : ../landuse-v1 (buildings.csv.gz, zones_synthetic.csv, trip_rates.json) and the app's OSM index (main roads only).
Output: out/pune_synthetic_demand_v1.json  the compact asset the app loads (zones, impedance, factored gravity OD,
                                           mode-split / hourly / occupancy / PCU parameters, the main-road skeleton)
        out/trip_ends.csv.gz               building-level trip-end weights (the app cuts a study area's trip ends from it)
        out/od_daily_<purpose>.csv.gz      the full daily person-trip OD per purpose (inspection; the asset holds it exactly
                                           in factored form T_ij = a_i * b_j * F(t_ij))
        report/build_report.json, report/report.md

Standard library + numpy. Method and every assumption: ../method.md. Run (about 2-4 min on 2 CPUs):
    python3 data-pipeline/synthetic/demand-v3/scripts/build_demand.py [--beta-mult 1.0] [--tag v1]
"""
from __future__ import annotations

import argparse
import base64
import csv
import gzip
import hashlib
import heapq
import io
import json
import math
import os
import sqlite3
import sys
import time
from collections import defaultdict

import numpy as np

import os as _os, sys as _sys
_sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), '..', '..', '..')))
import urbanos_paths as UP  # noqa: E402  (URBANOS_DATA + repo-relative paths, see data-pipeline/README.md)
HERE = UP.data("synthetic", "demand-v3")
LANDUSE = os.path.join(os.path.dirname(HERE), "landuse-v1")
OSM_INDEX = UP.OSM_INDEX  # $OSM_INDEX overrides, as before
OUT = os.path.join(HERE, "out")
REPORT = os.path.join(HERE, "report")

# p19: Indo-HCM 2017 Table 5.2 mid-block PCU (the app's supplyConfig.pcuMidblock; the IRC:106 set in P["pcu"] stays for reported totals)
PCU_MIDBLOCK = {"two_wheeler": 0.22, "car": 1.0, "auto": 0.90, "bus": 4.60, "truck": 3.90}

# ── Parameters (each with its source; ASSUMED = chosen for the demo, no source) ────────────────────────────────────────
P = {
    # Per-capita trip rate, all modes (CMP-2024 Table 2-36 / 2-29, household survey 2024), by jurisdiction
    "pctr": {"PMC": 1.30, "Cantonment": 1.30, "PCMC": 1.17, "PMR": 1.47},
    # Purpose split (CMP-2024 Table 2-37, PMC column), NHB 8% ASSUMED (trip_rates.json)
    "purpose_share": {"HBW": 0.77, "HBE": 0.166, "HBO": 0.064},
    "nhb_share": 0.08,
    # HBO attraction: 70% on retail/service jobs, 30% on residents (ASSUMED, trip_rates.json)
    "hbo_attr_split": {"svc": 0.7, "res": 0.3},
    # Gravity deterrence F(t) = t^alpha * exp(beta * t), t = network time in minutes. Gamma form and alpha from the
    # calibrated Pune gravity model of the PMC DP traffic report 2011 (section 7.5: a = -1.07986 for the two-wheeler-owning
    # group, the largest group; car -2.09557, no vehicle -0.897392); beta fitted here per purpose to the target mean length.
    "alpha": -1.07986,
    # Constraint per purpose: doubly (productions and attractions both hold) except education, production-constrained:
    # the synthetic school / college seats are floor-area capacities, not enrolment (landuse-v1 README), and holding them
    # forced 5.4 km school trips at any beta (ASSUMED choice, stated in method.md)
    "constraint": {"HBE": "production"},
    # Target mean trip length (km, all modes incl. walk): CMP-2024 Table 2-38 "Average trip length (motorised & non-
    # motorised)", overall study area 5.38 km. CMP gives no trip length by purpose (checked: CMP-2024 Tables 2-37/2-38/3-17/
    # 3-18, Metro DPR Phase-2 Table 3-53, PCMC-Nigdi DPR Table 46); the purpose ratios below are ASSUMED (work trips longest,
    # education shortest) and normalised so the trip-weighted mean is 5.38 km.
    "target_mean_km_all": 5.38,
    "purpose_length_ratio": {"HBW": 1.25, "HBE": 0.60, "HBO": 0.75, "NHB": 0.90},
    # Freight (LCV + truck): share of motor vehicle trips 2.1% = the app's vehicle mix (Gunjan Chowk classified counts,
    # Thakur et al. 2017, TrafficMicroSim VEHICLE_TYPES truck 0.021); P = A = industrial jobs + 0.2 x other jobs (ASSUMED);
    # mean length 10 km (ASSUMED); hourly profile = the project's all-vehicle profile (ASSUMED).
    "freight_vehicle_share": 0.021,
    "freight_mean_km": 10.0,
    "freight_other_job_weight": 0.2,
    # Peak network speeds for the impedance (km/h, ASSUMED): set so the corridor mean is near the 09:00 journey speeds
    # (Google 18.0 km/h on 28 corridors, TomTom 16.8 km/h city, VALIDATION_P13.md) and CMP-2024's 25 km/h average network
    # speed (Table 3-18) on the faster roads. Local access 15 km/h with a 1.3 detour factor (ASSUMED).
    "speed_kmh": {"motorway": 45, "trunk": 28, "primary": 22, "secondary": 20, "tertiary": 18,
                  "motorway_link": 30, "trunk_link": 20, "primary_link": 18, "secondary_link": 16, "tertiary_link": 15},
    "access_kmh": 15.0, "access_detour": 1.3, "connectors_per_zone": 3,
    # Skeleton simplification: junctions kept, plus a shape point at least every 400 m (for where a path crosses an area)
    "skeleton_keep_m": 400.0,
    # Mode split: P(mode | distance) proportional to share_m * f_m(d), f_m an Erlang-2 trip-length density with the mean of
    # CMP-2024 Table 2-38 for the mode and jurisdiction (the Erlang-2 shape is the one AreaDemand.ts already assumes);
    # share_m adjusted (IPF) so each jurisdiction's totals equal its target shares.
    "mode_len_km": {
        "PMC": {"walk": 0.44, "cycle": 1.48, "two_wheeler": 6.35, "auto": 5.40, "car": 11.48, "bus": 7.04, "metro": 8.0},
        "PCMC": {"walk": 0.33, "cycle": 0.44, "two_wheeler": 8.16, "auto": 4.55, "car": 9.56, "bus": 8.06, "metro": 8.0},
        "PMR": {"walk": 0.30, "cycle": 1.05, "two_wheeler": 8.10, "auto": 4.09, "car": 5.10, "bus": 6.10, "metro": 8.0},
    },
    # Occupancy (persons per vehicle): Metro DPR 2A/2B Table 3-24, screen lines, peak (trip_rates.json recommended set)
    "occupancy": {"two_wheeler": 1.51, "car": 2.47, "auto": 2.97, "bus": 26.0},
    # PCU: IRC:106-1990 Table 1 (trip_rates.json recommended set = the app's VEHICLE_TYPES pcu)
    "pcu": {"two_wheeler": 0.75, "car": 1.0, "auto": 2.0, "bus": 2.2, "truck": 2.2},
    # HBE / HBO outbound vs return by hour: logistic split around a midday turning point (ASSUMED; no Pune source)
    "return_logistic_width_h": 1.5,
    # ── v2 (p14 structural fixes, docs/urbanos/DEMAND_P14.md §4) ──
    # Mean trip length (all modes) BY PRODUCTION JURISDICTION: CMP-2024 Table 2-38 "Average Trip Length (Motorised & Non-
    # motorized)" PMC 5.84, PCMC 6.14, Rest of PMR 4.85 km (Cantonments take the PMC value, ASSUMED). v1 fitted one 5.38 km
    # mean over every zone, external zones included, which left trips produced in PMC at 3.85 km and in PCMC at 3.59 km.
    "target_mean_km_juris": {"PMC": 5.84, "Cantonment": 5.84, "PCMC": 6.14, "PMR": 4.85},
    # ── v3 (p15 demand check against CMP-2024, docs/urbanos/DEMO_P15.md §1) ──
    # (a) Purpose split BY JURISDICTION, CMP-2024 Table 2-37 (household survey 2024): PMC work 77.0 / education 16.6 /
    # other 6.4 %; PCMC 67.5 / 21.0 / 11.5 %; rest of PMR 51.3 / 26.3 / 22.4 % ("other" = shopping + social + health +
    # tourism + other). Cantonments take the PMC column (ASSUMED). v1/v2 applied the PMC column to every zone.
    "purpose_share_juris": {"PMC": {"HBW": 0.770, "HBE": 0.166, "HBO": 0.064}, "Cantonment": {"HBW": 0.770, "HBE": 0.166, "HBO": 0.064},
                            "PCMC": {"HBW": 0.675, "HBE": 0.210, "HBO": 0.115}, "PMR": {"HBW": 0.513, "HBE": 0.263, "HBO": 0.224}},
    # (b) Mean MOTORISED trip length by production jurisdiction, CMP-2024 Table 2-38 "Average Trip Length (Motorized)":
    # PMC 6.79, PCMC 7.36, rest of PMR 5.78 km (Cantonments: PMC, ASSUMED). The table's all-mode row (5.84 / 6.14) is not
    # consistent with its own motorised and non-motorised rows and the Table 2-55 shares (PMC: 0.729 x 6.79 + 0.271 x 1.08 =
    # 5.24 km, not 5.84), and the model's walk trips cannot be shorter than its zones allow (≈ 1 km vs 0.44); fitting the
    # all-mode row therefore made motorised trips 11 % (PMC) and 8 % (PCMC) longer than published. v3 fits beta so the
    # motorised mean (the trips on the roads) meets the motorised row: the all-mode targets are rescaled in an outer loop.
    "target_motorised_km_juris": {"PMC": 6.79, "Cantonment": 6.79, "PCMC": 7.36, "PMR": 5.78},
    # Outer cordon (beyond PMR): CMP-2024 Table 2-44, 12 outer cordon stations, 24 h classified counts, daily vehicles both
    # directions. Locations approximate (ASSUMED, from the names); a station outside the skeleton box attaches to the
    # nearest skeleton node of the listed classes (the highway where it leaves the box).
    "cordon": [
        ("Khed Shivapur Toll Plaza, Satara Road (NH-48)", 73.8536, 18.3129, 138868, ("trunk", "motorway")),
        ("Saswad - Jejuri Road / Indraprastha Road Jn", 74.0310, 18.3440, 60361, ("trunk", "primary", "secondary")),
        ("Solapur Highway - Patas Toll Plaza (NH-65)", 74.4600, 18.4450, 64635, ("trunk",)),
        ("Nagar Road - Shirur (NH-753F)", 74.3700, 18.8300, 98083, ("trunk", "primary")),
        ("Nashik Highway - Peth (NH-60)", 73.9000, 18.9600, 73618, ("trunk", "primary")),
        # the expressway's one-way carriageways are cut at the box edge and drop out of the skeleton's strongly connected
        # component: its traffic joins the skeleton where the expressway ends at Kiwale / Dehu Road (ASSUMED location)
        ("Mumbai-Pune Expressway - Lonavala Toll Plaza", 73.7280, 18.6630, 10968, ("motorway_link", "trunk", "trunk_link")),
        ("Mumbai-Pune Highway, Lonavala (old NH-48)", 73.4100, 18.7500, 32317, ("trunk", "primary")),
        ("Vile - Bhagad MIDC, Mulshi Road", 73.3800, 18.4700, 6251, ("trunk", "primary", "secondary", "tertiary")),
        ("Nirvi - Nhavare Road", 74.3000, 18.7200, 5525, ("primary", "secondary", "tertiary")),
        ("Kedgaon - Supa Road", 74.3300, 18.4300, 15157, ("primary", "secondary", "tertiary")),
        ("Uruli Kanchan - Jejuri Road", 74.1300, 18.4000, 6330, ("primary", "secondary", "tertiary")),
        ("Velhe Budruk Village Road", 73.6400, 18.3000, 2714, ("primary", "secondary", "tertiary")),
    ],
    # Vehicle mix of the outer-cordon traffic: CMP-2024 Table 3-7 (private) and Table 3-4 (commercial) observed peak-hour
    # PCUs at the outer cordon, both directions (2W 9,489, car 11,550, IPT 2,195, truck 1,466, MAV 1,084, LCV 3,234 PCU),
    # converted to vehicles with IRC:106-1990 PCUs (2W 0.75, car 1, auto 2, truck/MAV 2.2, LCV 1.4; ASSUMED: CMP does not
    # print its PCU set). Buses are not in those tables (left out, stated).
    "cordon_pcu_obs": {"two_wheeler": 9489, "car": 11550, "auto": 2195, "truck": 1466 + 1084, "lcv": 3234},
    "cordon_pcu_factor": {"two_wheeler": 0.75, "car": 1.0, "auto": 2.0, "truck": 2.2, "lcv": 1.4},
    # Share of the cordon-crossing trips that are external-external (through), by kind: CMP-2024 Table 3-3 (2024 base, daily
    # trips): TW EE 12,154 of 84,878 (IE+EI+EE); car 10,782 of 168,380; IPT 3,329 of 18,135. Trucks: not published,
    # ASSUMED equal to the passenger-vehicle average.
    "cordon_ee_share": {"two_wheeler": 12154 / (32195 + 40529 + 12154), "car": 10782 / (69766 + 87832 + 10782), "auto": 3329 / (11740 + 3066 + 3329)},
    # External-internal ends: attraction 50 % residents, 50 % jobs (ASSUMED); deterrence exp(beta t) with the freight beta
    # magnitude, alpha 0 (ASSUMED: long-distance trips, weak decay inside the city)
    "cordon_attr": {"res": 0.5, "jobs": 0.5}, "cordon_beta": -0.02,
    # Through pairs: stations at least 90 degrees apart seen from the city centre (Swargate area, ASSUMED) exchange through
    # traffic in proportion to the product of their volumes (Fratar-style seed, ASSUMED)
    "cordon_centre": (73.8567, 18.5018), "cordon_min_angle_deg": 90.0,
}
MODES = ["walk", "cycle", "two_wheeler", "auto", "car", "bus", "metro"]
ROAD_KINDS = ["two_wheeler", "car", "auto", "bus"]
PURPOSES = ["HBW", "HBE", "HBO", "NHB"]
V3 = False  # set by --v3 (purpose split and motorised trip length by jurisdiction)
M_PER_DEG = 111320.0


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def dist_m(lon1, lat1, lon2, lat2):
    kx = M_PER_DEG * math.cos(math.radians((lat1 + lat2) / 2))
    return math.hypot((lon1 - lon2) * kx, (lat1 - lat2) * M_PER_DEG)


def b64(arr: np.ndarray) -> str:
    return base64.b64encode(np.ascontiguousarray(arr).tobytes()).decode("ascii")


# ── 1. Land use → zones and trip ends ───────────────────────────────────────────────────────────────────────────────────
def load_landuse():
    tr = json.load(open(os.path.join(LANDUSE, "trip_rates.json")))
    zrows = list(csv.DictReader(open(os.path.join(LANDUSE, "zones_synthetic.csv"))))
    zone_juris = {r["zone_no"]: r["jurisdiction"] for r in zrows}
    svc_classes = {"commercial-retail", "mixed", "other", "residential"}  # = jobs_retail_commercial + mixed_other + in residential (trip_rates HBO basis)
    blds = []
    with gzip.open(os.path.join(LANDUSE, "buildings.csv.gz"), "rt") as f:
        for r in csv.DictReader(f):
            if not r["zone_group"] or r["residents"] == "" and r["jobs"] == "":
                continue
            res = float(r["residents"] or 0); jobs = float(r["jobs"] or 0); seats = float(r["edu_seats"] or 0)
            if res <= 0 and jobs <= 0 and seats <= 0:
                continue
            uc = r["use_class"]
            blds.append({
                "lon": float(r["lon"]), "lat": float(r["lat"]), "group": r["zone_group"],
                "juris": r["jurisdiction"] or zone_juris.get(r["zone_no"], "PMR"),
                "res": res, "jobs": jobs, "seats": seats,
                "svc": jobs if uc in svc_classes else 0.0,
                "ind": jobs if uc == "industrial" else 0.0,
            })
    return tr, zrows, blds


def build_zones(zrows, blds):
    """Model zones: the in-box CMP zone groups (zones that share one geocoded point are one model zone) + the out-of-box
    CMP zones as external zones (zone-level trip ends at the CMP point, no buildings)."""
    groups = defaultdict(lambda: {"res": 0.0, "jobs": 0.0, "svc": 0.0, "seats": 0.0, "ind": 0.0, "wx": 0.0, "wy": 0.0, "w": 0.0, "juris": defaultdict(float)})
    for b in blds:
        g = groups[b["group"]]
        for k in ("res", "jobs", "svc", "seats", "ind"):
            g[k] += b[k]
        w = b["res"] + b["jobs"] + 1e-9
        g["wx"] += b["lon"] * w; g["wy"] += b["lat"] * w; g["w"] += w
        g["juris"][b["juris"]] += b["res"] + b["jobs"]
    names = {r["zone_no"]: r["zone_name"] for r in zrows}
    zones = []
    for gid in sorted(groups, key=lambda s: [int(x) for x in s.split("+")]):
        g = groups[gid]
        juris = max(g["juris"].items(), key=lambda kv: kv[1])[0] if g["juris"] else "PMR"
        zones.append({"id": gid, "name": " / ".join(names.get(z, z) for z in gid.split("+")), "kind": "internal",
                      "lon": g["wx"] / g["w"], "lat": g["wy"] / g["w"], "juris": juris,
                      "res": g["res"], "jobs": g["jobs"], "svc": g["svc"], "seats": g["seats"], "ind": g["ind"]})
    # External zones (out-of-box CMP zones; residents/jobs = CMP 2024 exact; svc / ind / seats by in-box ratios, ASSUMED)
    tot = {k: sum(z[k] for z in zones) for k in ("res", "jobs", "svc", "seats", "ind")}
    for r in zrows:
        if r["in_study_box"] == "True" or not r["lon"]:
            continue
        pop = float(r["cmp_population_2024"] or 0); emp = float(r["cmp_employment_2024"] or 0)
        if pop <= 0 and emp <= 0:
            continue
        zones.append({"id": f"x{r['zone_no']}", "name": r["zone_name"], "kind": "external", "lon": float(r["lon"]), "lat": float(r["lat"]),
                      "juris": "PMR" if r["jurisdiction"] not in ("PMC", "PCMC", "Cantonment") else r["jurisdiction"],
                      "res": pop, "jobs": emp, "svc": emp * tot["svc"] / tot["jobs"], "seats": pop * tot["seats"] / tot["res"], "ind": emp * tot["ind"] / tot["jobs"]})
    return zones


def trip_ends(zones):
    """Daily person-trip productions / attractions by purpose (all modes), balanced per purpose."""
    n = len(zones)
    Pm = {p: np.zeros(n) for p in PURPOSES}; Am = {p: np.zeros(n) for p in PURPOSES}
    for i, z in enumerate(zones):
        rate = P["pctr"].get(z["juris"], P["pctr"]["PMR"])
        hb = rate * (1 - P["nhb_share"])
        for p in ("HBW", "HBE", "HBO"):
            share = P["purpose_share_juris"][z["juris"]] if V3 else P["purpose_share"]
            Pm[p][i] = z["res"] * hb * share[p]
        Pm["NHB"][i] = z["res"] * rate * P["nhb_share"]  # NHB total; placed on jobs below
    # Attractions (relative weights; balanced to the production totals)
    Am["HBW"] = np.array([z["jobs"] for z in zones])
    Am["HBE"] = np.array([z["seats"] for z in zones])
    svc = np.array([z["svc"] for z in zones]); res = np.array([z["res"] for z in zones])
    Am["HBO"] = P["hbo_attr_split"]["svc"] * svc / svc.sum() + P["hbo_attr_split"]["res"] * res / res.sum()
    jobs = np.array([z["jobs"] for z in zones])
    nhb_total = Pm["NHB"].sum()
    Pm["NHB"] = nhb_total * jobs / jobs.sum()
    Am["NHB"] = Pm["NHB"].copy()
    for p in PURPOSES:
        Am[p] = Am[p] * Pm[p].sum() / Am[p].sum()
    return Pm, Am


# ── 2. Main-road skeleton and impedance ─────────────────────────────────────────────────────────────────────────────────
def build_skeleton():
    keep = set(P["speed_kmh"])
    con = sqlite3.connect(f"file:{OSM_INDEX}?mode=ro", uri=True)
    ways = []
    count = defaultdict(int)
    for wid, tags, geom in con.execute("select id, tags, geometry from ways"):
        t = json.loads(tags)
        hw = t.get("highway")
        if hw not in keep:
            continue
        g = [(round(x, 7), round(y, 7)) for x, y in json.loads(geom)]
        if len(g) < 2:
            continue
        ow = t.get("oneway", "")
        if ow in ("yes", "true", "1") or t.get("junction") == "roundabout" or hw in ("motorway", "motorway_link") and ow != "no":
            dirs = "f"
        elif ow == "-1":
            dirs = "b"
        else:
            dirs = "fb"
        ways.append((wid, hw, dirs, g))
        for k, pt in enumerate(g):
            count[pt] += 2 if k in (0, len(g) - 1) else 1
    # Keep: way ends, shared vertices (junctions), and a shape point every >= keep_m along a way
    node_id = {}
    coords = []

    def nid(pt):
        if pt not in node_id:
            node_id[pt] = len(coords); coords.append(pt)
        return node_id[pt]
    edges = []  # (u, v, time_s, length_m, class, way)
    for wid, hw, dirs, g in ways:
        sp = P["speed_kmh"][hw] / 3.6
        seg_len = 0.0; start = g[0]
        for k in range(1, len(g)):
            seg_len += dist_m(g[k - 1][0], g[k - 1][1], g[k][0], g[k][1])
            last = k == len(g) - 1
            if last or count[g[k]] >= 2 or seg_len >= P["skeleton_keep_m"]:
                u, v = nid(start), nid(g[k])
                if u != v:
                    if "f" in dirs:
                        edges.append((u, v, seg_len / sp, seg_len, hw, wid))
                    if "b" in dirs:
                        edges.append((v, u, seg_len / sp, seg_len, hw, wid))
                start = g[k]; seg_len = 0.0
    log(f"skeleton raw: {len(coords)} nodes, {len(edges)} directed edges from {len(ways)} ways")
    # Largest strongly connected component (iterative Tarjan)
    n = len(coords)
    adj = [[] for _ in range(n)]
    for e in edges:
        adj[e[0]].append(e[1])
    index = [-1] * n; low = [0] * n; onst = [False] * n; comp = [-1] * n
    st = []; idx = 0; nc = 0
    for root in range(n):
        if index[root] >= 0:
            continue
        work = [(root, 0)]; index[root] = low[root] = idx; idx += 1; st.append(root); onst[root] = True
        while work:
            v, i = work[-1]
            if i < len(adj[v]):
                work[-1] = (v, i + 1); w = adj[v][i]
                if index[w] < 0:
                    index[w] = low[w] = idx; idx += 1; st.append(w); onst[w] = True; work.append((w, 0))
                elif onst[w]:
                    low[v] = min(low[v], index[w])
                continue
            work.pop()
            if work:
                low[work[-1][0]] = min(low[work[-1][0]], low[v])
            if low[v] == index[v]:
                while True:
                    w = st.pop(); onst[w] = False; comp[w] = nc
                    if w == v:
                        break
                nc += 1
    sizes = defaultdict(int)
    for c in comp:
        sizes[c] += 1
    big = max(sizes, key=sizes.get)
    remap = {}
    new_coords = []
    for i in range(n):
        if comp[i] == big:
            remap[i] = len(new_coords); new_coords.append(coords[i])
    new_edges = [(remap[u], remap[v], t, l, c, w) for u, v, t, l, c, w in edges if u in remap and v in remap]
    log(f"skeleton SCC: {len(new_coords)} nodes, {len(new_edges)} edges")
    return new_coords, new_edges


def connectors(zones, coords):
    xs = np.array([c[0] for c in coords]); ys = np.array([c[1] for c in coords])
    out = []
    k = P["connectors_per_zone"]
    for z in zones:
        kx = M_PER_DEG * math.cos(math.radians(z["lat"]))
        d = np.hypot((xs - z["lon"]) * kx, (ys - z["lat"]) * M_PER_DEG)
        best = np.argsort(d)[:k]
        out.append([(int(j), float(d[j]) * P["access_detour"] / (P["access_kmh"] / 3.6), float(d[j]) * P["access_detour"]) for j in best])
    return out


def all_zone_times(zones, coords, edges, conn):
    n = len(coords)
    adj = [[] for _ in range(n)]
    for u, v, t, l, _, _ in edges:
        adj[u].append((v, t, l))
    # Zones reached at their connector nodes (arrive by the connector's own access time)
    arrive = defaultdict(list)
    for zi, cs in enumerate(conn):
        for node, ts, lm in cs:
            arrive[node].append((zi, ts, lm))
    Z = len(zones)
    T = np.full((Z, Z), np.inf); D = np.full((Z, Z), np.inf)
    for zi in range(Z):
        dist = [math.inf] * n; dl = [0.0] * n
        h = []
        for node, ts, lm in conn[zi]:
            if ts < dist[node]:
                dist[node] = ts; dl[node] = lm; heapq.heappush(h, (ts, node))
        while h:
            du, u = heapq.heappop(h)
            if du > dist[u]:
                continue
            for v, t, l in adj[u]:
                nd = du + t
                if nd < dist[v]:
                    dist[v] = nd; dl[v] = dl[u] + l; heapq.heappush(h, (nd, v))
        for node, lst in arrive.items():
            if dist[node] == math.inf:
                continue
            for zj, ts, lm in lst:
                if dist[node] + ts < T[zi, zj]:
                    T[zi, zj] = dist[node] + ts; D[zi, zj] = dl[node] + lm
        if zi % 50 == 0:
            log(f"  impedance from zone {zi}/{Z}")
    # Intrazonal: half the time / distance to the nearest other zone (ASSUMED, a common rule)
    for i in range(Z):
        T[i, i] = np.inf; D[i, i] = np.inf
        j = int(np.argmin(T[i]))
        T[i, i] = 0.5 * T[i, j]; D[i, i] = 0.5 * D[i, j]
    return T, D


# ── 3. Distribution (doubly constrained gravity) ────────────────────────────────────────────────────────────────────────
def furness(Pv, Av, F, iters=2000, tol=1e-9):
    a = np.ones(len(Pv)); b = np.ones(len(Av))
    for _ in range(iters):
        a = 1.0 / np.maximum(1e-30, F @ (b * Av))
        b_new = 1.0 / np.maximum(1e-30, (a * Pv) @ F)
        if np.max(np.abs(b_new - b) / np.maximum(1e-30, b)) < tol and np.max(np.abs(a * Pv * (F @ (b_new * Av)) - Pv) / np.maximum(1.0, Pv)) < 1e-6:
            b = b_new; break
        b = b_new
    # T_ij = (a_i P_i) (b_j A_j) F_ij
    return a * Pv, b * Av


def deterrence(Tmin, alpha, beta):
    t = np.maximum(Tmin, 0.5)
    return np.power(t, alpha) * np.exp(beta * t)


def singly(Pv, Av, F):
    """Production-constrained: T_ij = P_i A_j F_ij / sum_k A_k F_ik (attractions are weights only)."""
    return Pv / np.maximum(1e-30, F @ Av), Av.copy()


def fit_beta(Pv, Av, Tmin, Dkm, alpha, target_km, constraint="doubly"):
    lo, hi = -0.5, 0.08
    best = None
    bal = furness if constraint == "doubly" else singly
    for _ in range(40):
        beta = 0.5 * (lo + hi)
        F = deterrence(Tmin, alpha, beta)
        ra, rb = bal(Pv, Av, F)
        Tm = np.outer(ra, rb) * F
        mean = float((Tm * Dkm).sum() / Tm.sum())
        best = (beta, ra, rb, mean)
        if mean < target_km:
            lo = beta
        else:
            hi = beta
        if abs(mean - target_km) < 0.005:
            break
    return best


def deterrence_rows(Tmin, alpha, beta_rows):
    """F_ij = t^alpha exp(beta_i t): beta by production zone (v2, segmented by jurisdiction)."""
    t = np.maximum(Tmin, 0.5)
    return np.power(t, alpha) * np.exp(beta_rows[:, None] * t)


def fit_beta_groups(Pv, Av, Tmin, Dkm, alpha, group_of, targets, constraint="doubly", rounds=4, lo_bound=-1.0):
    """v2: one beta per production group (jurisdiction), fitted so each group's mean trip length (production rows) meets
    its target; coordinate bisection, the balancing re-done at every step. Returns (beta per zone, a, b, means per group)."""
    groups = sorted(set(group_of))
    gidx = {g: np.array([i for i, x in enumerate(group_of) if x == g]) for g in groups}
    beta = {g: lo_bound for g in groups}
    bal = furness if constraint == "doubly" else singly

    def run(bd):
        br = np.array([bd[x] for x in group_of])
        F = deterrence_rows(Tmin, alpha, br)
        ra, rb = bal(Pv, Av, F)
        Tm = np.outer(ra, rb) * F
        means = {g: float((Tm[ix] * Dkm[ix]).sum() / max(1e-12, Tm[ix].sum())) for g, ix in gidx.items()}
        return br, ra, rb, means
    for _ in range(rounds):
        for g in groups:
            lo, hi = lo_bound, 0.0
            if run({**beta, g: lo_bound})[3][g] >= targets[g]:
                beta[g] = lo_bound  # the target is shorter than v1's beta gives (coarse fringe zones): kept at v1 (reported)
                continue
            for _ in range(22):
                beta[g] = 0.5 * (lo + hi)
                means = run(beta)[3]
                if means[g] < targets[g]:
                    lo = beta[g]
                else:
                    hi = beta[g]
            if hi >= 0.0 and run({**beta, g: 0.0})[3][g] < targets[g]:
                beta[g] = 0.0  # cannot reach the target with a decaying deterrence: capped (reported)
    br, ra, rb, means = run(beta)
    return br, ra, rb, means, dict(beta)


# ── 4. Mode split ──────────────────────────────────────────────────────────────────────────────────────────────────────
def erlang2(d, L):
    d = np.maximum(d, 0.05)
    return (4 * d / (L * L)) * np.exp(-2 * d / L)


def mode_targets(tr):
    adj = tr["mode_share"]["adjusted_2026_all_trips_PMC_PCMC"]
    sa = tr["mode_share"]["cmp2024_all_trips"]["study_area"]
    ren = lambda d: {("auto" if k == "auto_ipt" else k): v for k, v in d.items()}
    return {"PMC": ren(adj["PMC"]), "Cantonment": ren(adj["PMC"]), "PCMC": ren(adj["PCMC"]), "PMR": ren(sa)}


def len_juris(j):
    return "PMC" if j in ("PMC", "Cantonment") else j


def fit_mode_split(zones, Tsum, Dkm, targets):
    """share multipliers per jurisdiction so that sum over OD of P(m|d) T equals the target shares."""
    juris = [z["juris"] for z in zones]
    params = {}
    for J in sorted(set(juris)):
        rows = [i for i, j in enumerate(juris) if j == J]
        if not rows:
            continue
        L = P["mode_len_km"][len_juris(J)]
        tgt = targets[J]
        s = {m: max(1e-6, tgt[m]) for m in MODES}
        Tj = Tsum[rows]; Dj = Dkm[rows]
        dens = {m: erlang2(Dj, L[m]) for m in MODES}
        for _ in range(60):
            denom = sum(s[m] * dens[m] for m in MODES)
            got = {m: float((Tj * s[m] * dens[m] / denom).sum() / Tj.sum()) for m in MODES}
            for m in MODES:
                s[m] *= (tgt[m] / max(1e-12, got[m])) ** 0.8
        denom = sum(s[m] * dens[m] for m in MODES)
        got = {m: float((Tj * s[m] * dens[m] / denom).sum() / Tj.sum()) for m in MODES}
        mlen = {m: float((Tj * s[m] * dens[m] / denom * Dj).sum() / max(1e-9, (Tj * s[m] * dens[m] / denom).sum())) for m in MODES}
        params[J] = {"weight": s, "len_km": L, "target": tgt, "got": got, "model_len_km": mlen, "cmp_len_km": L}
    return params


def mode_probs(zones, Dkm, params):
    juris = [z["juris"] for z in zones]
    probs = {m: np.zeros_like(Dkm) for m in MODES}
    for J, pr in params.items():
        rows = np.array([i for i, j in enumerate(juris) if j == J])
        Dj = Dkm[rows]
        dens = {m: pr["weight"][m] * erlang2(Dj, pr["len_km"][m]) for m in MODES}
        denom = sum(dens.values())
        for m in MODES:
            probs[m][rows] = dens[m] / denom
    return probs


# ── 5. Time of day ─────────────────────────────────────────────────────────────────────────────────────────────────────
def split_profile(prof):
    """Outbound (from home) and return (to home) hourly profiles for a purpose with one published shape: logistic split
    around a turning point m chosen so half of the day's departures are outbound (ASSUMED)."""
    prof = np.array(prof, dtype=float); prof = prof / prof.sum()
    h = np.arange(24) + 0.5
    w_ = P["return_logistic_width_h"]
    lo, hi = 0.0, 24.0
    for _ in range(60):
        m = 0.5 * (lo + hi)
        w = 1 / (1 + np.exp((h - m) / w_))
        if (prof * w).sum() < 0.5:
            lo = m
        else:
            hi = m
    out = prof * w; ret = prof * (1 - w)
    return (out / out.sum()).tolist(), (ret / ret.sum()).tolist(), m


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--beta-mult", type=float, default=1.0, help="multiplies each purpose's fitted beta (tuning variants)")
    ap.add_argument("--tag", default="v1")
    ap.add_argument("--reuse-impedance", action="store_true", help="read out/impedance.npz instead of recomputing")
    ap.add_argument("--v2", action="store_true", help="p14 structural fixes: beta by production jurisdiction (CMP-2024 Table 2-38) + outer-cordon external traffic (CMP-2024 Tables 2-44, 3-3, 3-4, 3-7)")
    ap.add_argument("--v3", action="store_true", help="p15: v2 + purpose split by jurisdiction (CMP-2024 Table 2-37) + beta fitted to the motorised trip length by jurisdiction (CMP-2024 Table 2-38)")
    ap.add_argument("--impedance-in", default=None, help="p19: read zone-to-zone T (s), D (m) from this npz (congested skim of feedback.py) instead of the free-running skim")
    ap.add_argument("--dump-od-hour", type=int, default=None, help="p19: write out/od_pcu_h{H}.npz, the hour's road OD in Indo-HCM mid-block PCU (for feedback.py)")
    ap.add_argument("--feedback-note", default=None, help="p19: JSON text recorded in the asset as impedance.feedback")
    args = ap.parse_args()
    global V3
    if args.v3:
        V3 = True; args.v2 = True
    os.makedirs(OUT, exist_ok=True); os.makedirs(REPORT, exist_ok=True)
    t0 = time.time()
    tr, zrows, blds = load_landuse()
    log(f"buildings with activity: {len(blds)}")
    zones = build_zones(zrows, blds)
    Z = len(zones)
    log(f"zones: {Z} ({sum(z['kind'] == 'internal' for z in zones)} internal, {sum(z['kind'] == 'external' for z in zones)} external)")
    coords, edges = build_skeleton()
    stations = []
    if args.v2:
        # Outer-cordon stations (CMP-2024 Table 2-44) as zones of their own, after every land-use zone (building zone
        # indices in trip_ends.csv.gz stay valid)
        for name, lon, lat, veh, cls in P["cordon"]:
            stations.append(len(zones))
            zones.append({"id": f"c{len(stations):02d}", "name": name, "kind": "cordon", "lon": lon, "lat": lat, "juris": "PMR",
                          "res": 0.0, "jobs": 0.0, "svc": 0.0, "seats": 0.0, "ind": 0.0, "cordonVeh": veh, "cordonCls": cls})
        Z = len(zones)
    conn = connectors(zones, coords)
    if args.v2:
        node_cls = defaultdict(set)
        for u, v, t, l, c, w in edges:
            node_cls[u].add(c); node_cls[v].add(c)
        xs = np.array([c[0] for c in coords]); ys = np.array([c[1] for c in coords])
        for zi in stations:
            z = zones[zi]
            ok = np.array([bool(node_cls[i] & set(z["cordonCls"])) for i in range(len(coords))])
            kx = M_PER_DEG * math.cos(math.radians(z["lat"]))
            d = np.hypot((xs - z["lon"]) * kx, (ys - z["lat"]) * M_PER_DEG)
            d[~ok] = np.inf
            j = int(np.argmin(d))
            # one connector to the highway where it leaves the box (or at the station), at 45 km/h (ASSUMED; with alpha 0 a
            # station's own connector time cancels out of its production-constrained distribution)
            conn[zi] = [(j, float(d[j]) / (45 / 3.6), float(d[j]))]
            z["attach"] = {"node": j, "lon": coords[j][0], "lat": coords[j][1], "km": round(float(d[j]) / 1000, 2), "classes": sorted(node_cls[j])}
            log(f"cordon {z['id']} {z['name'][:40]}: attached {z['attach']}")
    imp_file = os.path.join(OUT, "impedance_v2.npz" if args.v2 else "impedance.npz")
    if args.impedance_in:
        f = np.load(args.impedance_in); T, D = f["T"].astype(float), f["D"].astype(float)
        log(f"p19: impedance from {args.impedance_in}")
    elif args.reuse_impedance and os.path.exists(imp_file):
        f = np.load(imp_file); T, D = f["T"], f["D"]
    else:
        T, D = all_zone_times(zones, coords, edges, conn)
        np.savez_compressed(imp_file, T=T, D=D)
    unreach = int(np.isinf(T).sum())
    if unreach:
        log(f"WARNING {unreach} unreachable zone pairs: set to 4 h")
        T[np.isinf(T)] = 4 * 3600; D[np.isinf(D)] = 100000
    T = np.minimum(np.round(T), 65535); D = np.minimum(np.round(D / 10), 65535) * 10  # as stored in the asset
    Tmin = T / 60.0; Dkm = D / 1000.0
    Pm, Am = trip_ends(zones)

    # Distribution
    ratio = P["purpose_length_ratio"]
    totals = {p: float(Pm[p].sum()) for p in PURPOSES}
    wmean = sum(totals[p] * ratio[p] for p in PURPOSES) / sum(totals.values())
    targets_km = {p: P["target_mean_km_all"] * ratio[p] / wmean for p in PURPOSES}
    juris_target = dict(P["target_mean_km_juris"])
    v3_log = []
    for outer in range(4 if V3 else 1):
        gravity = {}
        od = {}
        juris_of = [z["juris"] for z in zones]
        for p in PURPOSES:
            con = P["constraint"].get(p, "doubly")
            if args.v2:
                # Beta by production jurisdiction: each jurisdiction's trip-weighted mean over purposes = its CMP-2024 Table
                # 2-38 all-mode length, the purpose ratios as v1
                tg = {}
                for J in set(juris_of):
                    rows = [i for i, x in enumerate(juris_of) if x == J]
                    tot_J = {q: float(Pm[q][rows].sum()) for q in PURPOSES}
                    wm = sum(tot_J[q] * ratio[q] for q in PURPOSES) / max(1e-9, sum(tot_J.values()))
                    tg[J] = juris_target[J] * ratio[p] / wm
                # never steeper than v1 (one beta for all zones, 5.38 km overall): the rest-of-PMR target (4.85 km) cannot be met
                # with coarse fringe zones whose intrazonal trips are already long
                beta_v1 = fit_beta(Pm[p], Am[p], Tmin, Dkm, P["alpha"], targets_km[p], con)[0]
                br, ra, rb, means, bJ = fit_beta_groups(Pm[p], Am[p], Tmin, Dkm, P["alpha"], juris_of, tg, con, lo_bound=beta_v1)
                if args.beta_mult != 1.0:
                    br = br * args.beta_mult
                    ra, rb = (furness if con == "doubly" else singly)(Pm[p], Am[p], deterrence_rows(Tmin, P["alpha"], br))
                F = deterrence_rows(Tmin, P["alpha"], br)
                Tm = np.outer(ra, rb) * F
                od[p] = Tm
                beta = float((Tm.sum(1) * br).sum() / Tm.sum())
                mean = float((Tm * Dkm).sum() / Tm.sum())
                gravity[p] = {"constraint": con, "alpha": P["alpha"], "beta": beta, "betaZ": br, "betaByJuris": bJ, "targetByJuris": tg, "meanByJuris": means,
                              "target_mean_km": float(sum(tg[juris_of[i]] * Pm[p][i] for i in range(Z)) / Pm[p].sum()), "model_mean_km": mean,
                              "model_mean_min": float((Tm * Tmin).sum() / Tm.sum()), "intrazonal_share": float(np.trace(Tm) / Tm.sum()),
                              "trips": float(Tm.sum()), "row_err": float(np.max(np.abs(Tm.sum(1) - Pm[p]))), "col_err": float(np.max(np.abs(Tm.sum(0) - Am[p])))}
                log(f"gravity {p} (v2): beta by jurisdiction {bJ} mean by jurisdiction {means} (targets {tg}) intrazonal {gravity[p]['intrazonal_share']:.1%}")
                gravity[p]["a"] = ra; gravity[p]["b"] = rb
                continue
            beta, ra, rb, mean = fit_beta(Pm[p], Am[p], Tmin, Dkm, P["alpha"], targets_km[p], con)
            if args.beta_mult != 1.0:
                beta *= args.beta_mult
                F = deterrence(Tmin, P["alpha"], beta)
                ra, rb = (furness if con == "doubly" else singly)(Pm[p], Am[p], F)
                mean = float((np.outer(ra, rb) * F * Dkm).sum() / (np.outer(ra, rb) * F).sum())
            F = deterrence(Tmin, P["alpha"], beta)
            Tm = np.outer(ra, rb) * F
            od[p] = Tm
            gravity[p] = {"constraint": con, "alpha": P["alpha"], "beta": beta, "target_mean_km": targets_km[p], "model_mean_km": mean,
                          "model_mean_min": float((Tm * Tmin).sum() / Tm.sum()), "intrazonal_share": float(np.trace(Tm) / Tm.sum()),
                          "trips": float(Tm.sum()), "row_err": float(np.max(np.abs(Tm.sum(1) - Pm[p]))), "col_err": float(np.max(np.abs(Tm.sum(0) - Am[p])))}
            log(f"gravity {p}: beta {beta:.5f} mean {mean:.2f} km (target {targets_km[p]:.2f}) trips {Tm.sum():,.0f} intrazonal {gravity[p]['intrazonal_share']:.1%}")
            gravity[p]["a"] = ra; gravity[p]["b"] = rb

        # Mode split (one set of parameters for all purposes, by production-zone jurisdiction)
        targets = mode_targets(tr)
        Tsum = sum(od[p] for p in PURPOSES)
        mparams = fit_mode_split(zones, Tsum, Dkm, targets)
        probs = mode_probs(zones, Dkm, mparams)
        if V3:
            # Motorised mean trip length by production jurisdiction vs CMP-2024 Table 2-38 (motorised): rescale the all-mode
            # targets and refit (the rest of PMR stays on its v1 floor, as in v2)
            Tsum_ = sum(od[q] for q in PURPOSES)
            mot = ("two_wheeler", "auto", "car", "bus", "metro")
            rec = {}
            for J in sorted(set(juris_of)):
                rows = [i for i, x in enumerate(juris_of) if x == J and zones[i]["kind"] == "internal"]
                if not rows:
                    continue
                w = sum(Tsum_[rows] * probs[m][rows] for m in mot)
                mm = float((w * Dkm[rows]).sum() / max(1e-9, w.sum()))
                tgt = P["target_motorised_km_juris"][J]
                rec[J] = {"all_mode_target": round(juris_target[J], 3), "motorised_model": round(mm, 3), "motorised_cmp": tgt}
                juris_target[J] *= tgt / mm
            v3_log.append(rec)
            log(f"v3 outer {outer}: {rec}")
    veh = {k: 0.0 for k in ROAD_KINDS}
    person_by_mode = {m: 0.0 for m in MODES}
    for m in MODES:
        person_by_mode[m] = float((Tsum * probs[m]).sum())
    for k in ROAD_KINDS:
        veh[k] = person_by_mode[k] / P["occupancy"][k]
    motor_veh = sum(veh.values())
    motor_person = sum(person_by_mode[m] for m in ("two_wheeler", "auto", "car", "bus", "metro"))
    motor_len = float(sum((Tsum * probs[m] * Dkm).sum() for m in ("two_wheeler", "auto", "car", "bus", "metro")) / motor_person)
    all_len = float((Tsum * Dkm).sum() / Tsum.sum())

    # Freight: P = A = industrial jobs + w x other jobs; trips such that trucks are freight_vehicle_share of motor vehicles
    jobs = np.array([z["jobs"] for z in zones]); ind = np.array([z["ind"] for z in zones])
    fw = (1 - P["freight_other_job_weight"]) * ind + P["freight_other_job_weight"] * jobs
    frt_total = motor_veh * P["freight_vehicle_share"] / (1 - P["freight_vehicle_share"])
    Pf = frt_total * fw / fw.sum()
    beta_f, raf, rbf, mean_f = fit_beta(Pf, Pf.copy(), Tmin, Dkm, P["alpha"], P["freight_mean_km"])
    if args.beta_mult != 1.0:
        beta_f *= args.beta_mult
        raf, rbf = furness(Pf, Pf.copy(), deterrence(Tmin, P["alpha"], beta_f))
    Tf = np.outer(raf, rbf) * deterrence(Tmin, P["alpha"], beta_f)
    gravity["FRT"] = {"constraint": "doubly", "alpha": P["alpha"], "beta": beta_f, "target_mean_km": P["freight_mean_km"], "model_mean_km": float((Tf * Dkm).sum() / Tf.sum()),
                      "trips": float(Tf.sum()), "a": raf, "b": rbf, "intrazonal_share": float(np.trace(Tf) / Tf.sum())}
    log(f"freight: {Tf.sum():,.0f} vehicle trips/day, beta {beta_f:.5f}, mean {gravity['FRT']['model_mean_km']:.2f} km")

    # Time of day
    prof = tr["hourly_departure_profiles"]
    hourly = {
        "HBW": {"out": prof["HBW_from_home"], "ret": prof["HBW_to_home"], "basis": "trip_rates.json HBW_from_home / HBW_to_home (ASSUMED shapes)"},
        "NHB": {"out": prof["NHB"], "ret": prof["NHB"], "basis": "trip_rates.json NHB, no direction (half each way)"},
        "FRT": {"out": prof["all_vehicles_project_profile"], "ret": prof["all_vehicles_project_profile"], "basis": "project all-vehicle profile (ASSUMED for freight)"},
    }
    for p in ("HBE", "HBO"):
        o, r, m = split_profile(prof[p])
        hourly[p] = {"out": o, "ret": r, "basis": f"trip_rates.json {p} split outbound/return by a logistic around {m:.2f} h (ASSUMED)"}

    # Fit the assumed purpose shapes to the project's all-vehicle hourly profile (compiled from the Mendeley 2023 CCTV counts,
    # backend/data/diurnal/pune_hourly_profile_v1.json, as copied into trip_rates.json): IPF on hour x (purpose, direction),
    # hour totals = the vehicle profile, each purpose-direction keeps its own total (its daily trips). The seed's directional
    # shape (homes -> jobs in the morning, back in the evening) is kept where the profile allows. Without this the assumed
    # shapes put 14% of the day's vehicles in 09:00-10:00 (the measured profile: 7.5%; CMP-2024 peak-hour factor 9.6%).
    def daily_veh(p):
        if p == "FRT":
            return float(Tf.sum())
        return float(sum((od[p] * probs[k] / P["occupancy"][k]).sum() for k in ROAD_KINDS))
    cols = [(p, side) for p in PURPOSES + ["FRT"] for side in ("out", "ret")]
    colw = np.array([0.5 * daily_veh(p) for p, _ in cols])
    target = np.array(prof["all_vehicles_project_profile"], dtype=float); target = target / target.sum() * colw.sum()
    seed_shapes = {c: np.array(hourly[c[0]][c[1]], dtype=float) for c in cols}
    M = np.stack([seed_shapes[c] / seed_shapes[c].sum() * colw[k] for k, c in enumerate(cols)], axis=1)  # 24 x C
    M = np.maximum(M, 1e-9 * colw.max())
    for _ in range(500):
        M *= (target / M.sum(1))[:, None]
        M *= (colw / M.sum(0))[None, :]
    ipf_err = float(np.max(np.abs(M.sum(1) - target) / target))
    log(f"hourly IPF to the vehicle profile: max hour error {ipf_err:.2e}")
    for k, (p, side) in enumerate(cols):
        hourly[p][side] = (M[:, k] / M[:, k].sum()).tolist()
        hourly[p]["basis"] = hourly[p]["basis"].split(";")[0] + "; fitted (IPF) to the project all-vehicle hourly profile (pune_hourly_profile_v1, Mendeley 2023 CCTV)"

    # v2: outer-cordon traffic (vehicle trips): external-internal (EXT, production-constrained from the stations) and
    # external-external through traffic (THR, fixed station-pair matrix)
    ext = None
    if args.v2:
        pf = P["cordon_pcu_factor"]; obs = P["cordon_pcu_obs"]
        vk = {"two_wheeler": obs["two_wheeler"] / pf["two_wheeler"], "car": obs["car"] / pf["car"], "auto": obs["auto"] / pf["auto"],
              "truck": obs["truck"] / pf["truck"] + obs["lcv"] / pf["lcv"]}
        sh = {k: v / sum(vk.values()) for k, v in vk.items()}
        e = dict(P["cordon_ee_share"])
        e["truck"] = sum(sh[k] * e[k] for k in ("two_wheeler", "car", "auto")) / sum(sh[k] for k in ("two_wheeler", "car", "auto"))
        f_ei = sum(sh[k] * (1 - e[k]) / (1 + e[k]) for k in sh)        # EI/IE trips per crossing
        f_ee_end = sum(sh[k] * 2 * e[k] / (1 + e[k]) for k in sh)      # EE trip ends per crossing
        kind_ext = {k: sh[k] * (1 - e[k]) / (1 + e[k]) / f_ei for k in sh}
        kind_thr = {k: sh[k] * 2 * e[k] / (1 + e[k]) / f_ee_end for k in sh}
        Cs = np.zeros(Z)
        for zi in stations:
            Cs[zi] = zones[zi]["cordonVeh"]
        Pe = Cs * f_ei
        res_v = np.array([z["res"] for z in zones]); jobs_v = np.array([z["jobs"] for z in zones])
        Ae = P["cordon_attr"]["res"] * res_v / res_v.sum() + P["cordon_attr"]["jobs"] * jobs_v / jobs_v.sum()
        Fe = np.exp(P["cordon_beta"] * np.maximum(Tmin, 0.5))
        ae = Pe / np.maximum(1e-30, Fe @ Ae)
        Te = np.outer(ae, Ae) * Fe
        # Through pairs
        cx, cy = P["cordon_centre"]
        ang = {zi: math.atan2(zones[zi]["lat"] - cy, (zones[zi]["lon"] - cx) * math.cos(math.radians(cy))) for zi in stations}
        Es = Cs * f_ee_end
        M = np.zeros((Z, Z))
        for s1 in stations:
            for s2 in stations:
                da = abs((ang[s1] - ang[s2] + math.pi) % (2 * math.pi) - math.pi)
                if s1 != s2 and math.degrees(da) >= P["cordon_min_angle_deg"]:
                    M[s1, s2] = Es[s1] * Es[s2]
        fac = np.ones(Z)
        for _ in range(200):
            rs = (M * fac[None, :]).sum(1) * fac
            upd = np.where(rs > 0, np.sqrt(Es / np.maximum(1e-30, rs)), 1.0)
            fac *= upd
        Mb = M * fac[:, None] * fac[None, :]
        thr = [[int(s1), int(s2), round(float(Mb[s1, s2]) / 2, 2)] for s1 in stations for s2 in stations if Mb[s1, s2] > 0.5]
        crossings_model = Te.sum(1) + Mb.sum(1)
        prof_all = np.array(prof["all_vehicles_project_profile"], dtype=float); prof_all = prof_all / prof_all.sum()
        hourly["EXT"] = {"out": prof_all.tolist(), "ret": prof_all.tolist(), "basis": "project all-vehicle profile (CMP-2024 outer cordon peak hour 7.06 %, Table 2-44; ASSUMED same shape)"}
        hourly["THR"] = {"out": prof_all.tolist(), "ret": prof_all.tolist(), "basis": "project all-vehicle profile (ASSUMED)"}
        ext = {"Te": Te, "ae": ae, "Ae": Ae, "Pe": Pe, "thr": thr, "kind_ext": kind_ext, "kind_thr": kind_thr, "share": sh, "ee": e,
               "ei_trips": float(Te.sum()), "ee_trips": float(Mb.sum() / 2), "crossings": float(Cs.sum()), "crossings_model": float(crossings_model.sum()),
               "stations": [{"zone": zi, "id": zones[zi]["id"], "name": zones[zi]["name"], "veh": zones[zi]["cordonVeh"], "attach": zones[zi]["attach"],
                             "model_crossings": round(float(crossings_model[zi]))} for zi in stations]}
        log(f"cordon: {Cs.sum():,.0f} crossings/day -> EI/IE {Te.sum():,.0f} + EE {Mb.sum() / 2:,.0f} vehicle trips (model crossings {crossings_model.sum():,.0f}); mix {sh}; EE share {e}")

    # Hourly vehicle totals (check)
    def kind_daily(p):
        if p == "FRT":
            return {"truck": Tf}
        Tm = od[p]
        return {k: Tm * probs[k] / P["occupancy"][k] for k in ROAD_KINDS}
    hour_tot = np.zeros(24); hour_pcu = np.zeros(24)
    for p in PURPOSES + ["FRT"]:
        kd = kind_daily(p)
        tot = sum(float(v.sum()) for v in kd.values()); pcu = sum(float(v.sum()) * P["pcu"][k] for k, v in kd.items())
        for h in range(24):
            f = 0.5 * hourly[p]["out"][h] + 0.5 * hourly[p]["ret"][h]
            hour_tot[h] += tot * f; hour_pcu[h] += pcu * f
    if ext:
        tot_x = ext["ei_trips"] + ext["ee_trips"]
        pcu_x = ext["ei_trips"] * sum(ext["kind_ext"][k] * P["pcu"][k] for k in ext["kind_ext"]) + ext["ee_trips"] * sum(ext["kind_thr"][k] * P["pcu"][k] for k in ext["kind_thr"])
        for h in range(24):
            hour_tot[h] += tot_x * hourly["EXT"]["out"][h]; hour_pcu[h] += pcu_x * hourly["EXT"]["out"][h]

    if args.dump_od_hour is not None:
        # p19: the hour's road vehicle OD in Indo-HCM 2017 Table 5.2 mid-block PCU (the app's link loading unit), by direction
        H = args.dump_od_hour
        pm = PCU_MIDBLOCK
        Mh = np.zeros((Z, Z))
        for p in PURPOSES + ["FRT"]:
            for k, v in kind_daily(p).items():
                Mh += pm[k] * (0.5 * hourly[p]["out"][H] * v + 0.5 * hourly[p]["ret"][H] * v.T)
        if ext:
            pe = sum(ext["kind_ext"][k] * pm[k] for k in ext["kind_ext"]); pt = sum(ext["kind_thr"][k] * pm[k] for k in ext["kind_thr"])
            Mh += pe * 0.5 * hourly["EXT"]["out"][H] * (ext["Te"] + ext["Te"].T)
            for s1, s2, v in ext["thr"]:
                Mh[s1, s2] += pt * hourly["THR"]["out"][H] * v
        np.fill_diagonal(Mh, 0.0)
        np.savez_compressed(os.path.join(OUT, f"od_pcu_h{H}.npz"), od=Mh)
        log(f"p19: hour {H} road OD {Mh.sum():,.0f} PCU (interzonal) -> od_pcu_h{H}.npz")
        import pickle
        pickle.dump({"coords": coords, "edges": edges, "conn": conn, "zones": [{"lon": z["lon"], "lat": z["lat"], "kind": z["kind"]} for z in zones]}, open(os.path.join(OUT, "network.pkl"), "wb"))
    svc_all = sum(z["svc"] for z in zones); res_all = sum(z["res"] for z in zones)
    # ── Asset ─────────────────────────────────────────────────────────────────────────────────────────────────────────
    xs = np.array([c[0] for c in coords]); ys = np.array([c[1] for c in coords])
    assert len(coords) < 65536
    e_u = np.array([e[0] for e in edges], dtype=np.uint16); e_v = np.array([e[1] for e in edges], dtype=np.uint16)
    e_t = np.array([min(65535, round(e[2] * 10)) for e in edges], dtype=np.uint16)  # deciseconds
    cls_ix = {c: i for i, c in enumerate(P["speed_kmh"])}
    e_c = np.array([cls_ix[e[4]] for e in edges], dtype=np.uint8)
    asset = {
        "schema": "twincity.synthetic_demand/v1",
        "id": f"pune_synthetic_demand_{args.tag}",
        "label": "synthetic",
        "status": "synthetic",
        "labelText": "synthetic demand (land-use 4-step model on synthetic land use; demo only, not measured, not for decisions)",
        "built": time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime()),
        "baseYear": 2024,
        "landuse": "urbanos-data/synthetic/landuse-v1",
        "zones": [{"id": z["id"], "name": z["name"][:80], "kind": z["kind"], "lon": round(z["lon"], 6), "lat": round(z["lat"], 6), "juris": z["juris"],
                   "res": round(z["res"], 1), "jobs": round(z["jobs"], 1), "svc": round(z["svc"], 1), "seats": round(z["seats"], 1), "ind": round(z["ind"], 1)} for z in zones],
        # End weights: which building quantity carries each purpose's trip ends (the app's study-area cut uses the same)
        "endWeights": {"HBW": {"P": {"res": 1}, "A": {"jobs": 1}}, "HBE": {"P": {"res": 1}, "A": {"seats": 1}},
                       "HBO": {"P": {"res": 1}, "A": {"svc": P["hbo_attr_split"]["svc"] * 1e6 / float(svc_all), "res": P["hbo_attr_split"]["res"] * 1e6 / float(res_all)}},
                       "NHB": {"P": {"jobs": 1}, "A": {"jobs": 1}},
                       "FRT": {"P": {"ind": 1 - P["freight_other_job_weight"], "jobs": P["freight_other_job_weight"]}, "A": {"ind": 1 - P["freight_other_job_weight"], "jobs": P["freight_other_job_weight"]}}}
                      | ({"EXT": {"P": {}, "A": {"res": P["cordon_attr"]["res"] * 1e6 / float(res_all), "jobs": P["cordon_attr"]["jobs"] * 1e6 / float(sum(z["jobs"] for z in zones))}},
                          "THR": {"P": {}, "A": {}}} if ext else {}),
        "impedance": {"n": Z, "timeS": b64(np.minimum(np.round(T), 65535).astype(np.uint16)), "distDam": b64(np.minimum(np.round(D / 10), 65535).astype(np.uint16)),
                      "basis": "peak network time (s) and distance (decametres) on the main-road skeleton + zone connectors; intrazonal = half to the nearest zone"
                               + ("; p19 demand-v3: CONGESTED skim from the feedback loop (scripts/feedback.py), see impedance.feedback" if args.impedance_in else "")}
                     | ({"feedback": json.loads(args.feedback_note)} if args.feedback_note else {}),
        "gravity": {p: {"constraint": g["constraint"], "alpha": g["alpha"], "beta": g["beta"], "targetMeanKm": round(g["target_mean_km"], 3), "modelMeanKm": round(g["model_mean_km"], 3),
                        "trips": round(g["trips"], 1), "a": b64(np.asarray(g["a"], dtype=np.float64)), "b": b64(np.asarray(g["b"], dtype=np.float64))}
                    | ({"betaZ": b64(np.asarray(g["betaZ"], dtype=np.float64)), "betaByJuris": g["betaByJuris"]} if "betaZ" in g else {})
                    for p, g in gravity.items()}
                   | ({"EXT": {"constraint": "production", "alpha": 0.0, "beta": P["cordon_beta"], "trips": round(ext["ei_trips"], 1), "vehicleTrips": True,
                               "a": b64(np.asarray(ext["ae"], dtype=np.float64)), "b": b64(np.asarray(ext["Ae"], dtype=np.float64))}} if ext else {}),
        "gravityForm": "T_ij = a_i * b_j * t_ij^alpha * exp(beta * t_ij), t in minutes (min 0.5), daily person trips production->attraction (FRT: truck vehicle trips)",
        "productions": {p: b64(Pm[p].astype(np.float64)) for p in PURPOSES} | {"FRT": b64(Pf.astype(np.float64))} | ({"EXT": b64(ext["Pe"].astype(np.float64))} if ext else {}),
        "attractions": {p: b64(Am[p].astype(np.float64)) for p in PURPOSES} | {"FRT": b64(Pf.astype(np.float64))} | ({"EXT": b64(ext["Ae"].astype(np.float64))} if ext else {}),
        **({"fixedDaily": {"THR": ext["thr"]}, "kindShares": {"EXT": ext["kind_ext"], "THR": ext["kind_thr"]},
            "cordon": {"basis": "CMP-2024 Table 2-44 (outer cordon daily vehicles), Table 3-3 (EE share), Tables 3-4/3-7 (vehicle mix); locations approximate (ASSUMED)",
                       "stations": ext["stations"], "crossingsPerDay": ext["crossings"], "eiTrips": round(ext["ei_trips"]), "eeTrips": round(ext["ee_trips"])}} if ext else {}),
        "modeSplit": {"form": "P(m|d) = w_m f_m(d) / sum_k w_k f_k(d), f_m Erlang-2 density with mean len_m (km), by production-zone jurisdiction",
                      "params": {J: {"weight": v["weight"], "lenKm": v["len_km"]} for J, v in mparams.items()}},
        "occupancy": P["occupancy"], "pcu": P["pcu"], "kinds": ROAD_KINDS + ["truck"],
        "hourly": {p: {"out": [round(x, 6) for x in v["out"]], "ret": [round(x, 6) for x in v["ret"]], "basis": v["basis"]} for p, v in hourly.items()},
        "skeleton": {"n": len(coords), "lon": b64(np.round(xs * 1e6).astype(np.int32)), "lat": b64(np.round(ys * 1e6).astype(np.int32)),
                     "from": b64(e_u), "to": b64(e_v), "timeDs": b64(e_t), "cls": b64(e_c), "classes": list(P["speed_kmh"]),
                     "connectors": [[[c[0], round(c[1], 1)] for c in cs] for cs in conn]},
        "checks": {"dailyVehicleTripsByKind": {k: round(v) for k, v in veh.items()} | {"truck": round(float(Tf.sum()))} | ({"cordonEI": round(ext["ei_trips"]), "cordonEE": round(ext["ee_trips"])} if ext else {}),
                   "hourlyVehicleTrips": [round(x) for x in hour_tot], "hourlyPcu": [round(x) for x in hour_pcu]},
        "sources": "urbanos-data/synthetic/demand-v3/sources.json (inputs as demand-v1/sources.json + the p19 feedback loop)",
    }
    fn = os.path.join(OUT, f"pune_synthetic_demand_{args.tag}.json")
    with open(fn, "w") as f:
        json.dump(asset, f, separators=(",", ":"))
    log(f"asset {fn}: {os.path.getsize(fn) / 1e6:.2f} MB")

    if ext:
        # Parity fixture of v2 for the app's TypeScript port (zone-segmented beta, cordon traffic)
        rng = np.random.default_rng(14)
        cells = []
        for _ in range(40):
            i, j = int(rng.integers(Z)), int(rng.integers(Z))
            cells.append({"i": i, "j": j, **{p: float(od[p][i, j]) for p in PURPOSES}, "FRT": float(Tf[i, j]), "EXT": float(ext["Te"][i, j])})
        for zi in stations[:3]:
            j = int(np.argmax(ext["Te"][zi]))
            cells.append({"i": zi, "j": j, **{p: 0.0 for p in PURPOSES}, "FRT": float(Tf[zi, j]), "EXT": float(ext["Te"][zi, j])})
        json.dump({"cells": cells, "hourlyVehicleTrips": hour_tot.tolist(), "hourlyPcu": hour_pcu.tolist()}, open(os.path.join(OUT, f"parity_fixture_{args.tag}.json"), "w"))
    # Building trip ends (only when the base tag is built)
    zix = {z["id"]: i for i, z in enumerate(zones)}
    if args.tag == "v1":
        with gzip.open(os.path.join(OUT, "trip_ends.csv.gz"), "wt", newline="") as f:
            w = csv.writer(f)
            w.writerow(["lon", "lat", "zone", "res", "jobs", "svc", "seats", "ind"])
            for b in blds:
                w.writerow([f"{b['lon']:.6f}", f"{b['lat']:.6f}", zix[b["group"]], round(b["res"], 2), round(b["jobs"], 2), round(b["svc"], 2), round(b["seats"], 2), round(b["ind"], 2)])
        for p in PURPOSES:
            with gzip.open(os.path.join(OUT, f"od_daily_{p}.csv.gz"), "wt", newline="") as f:
                w = csv.writer(f); w.writerow(["from_zone", "to_zone", "person_trips"])
                Tm = od[p]
                for i in range(Z):
                    for j in range(Z):
                        if Tm[i, j] >= 0.5:
                            w.writerow([zones[i]["id"], zones[j]["id"], round(float(Tm[i, j]), 1)])
        # Fixture for the app's parity test: a few cells and hour totals the TypeScript port must reproduce
        rng = np.random.default_rng(13)
        cells = []
        for _ in range(40):
            i, j = int(rng.integers(Z)), int(rng.integers(Z))
            cells.append({"i": i, "j": j, **{p: float(od[p][i, j]) for p in PURPOSES}, "FRT": float(Tf[i, j]),
                          "probs": {m: float(probs[m][i, j]) for m in MODES}})
        json.dump({"cells": cells, "hourlyVehicleTrips": hour_tot.tolist(), "hourlyPcu": hour_pcu.tolist()}, open(os.path.join(OUT, "parity_fixture.json"), "w"))

    rep = {
        "tag": args.tag, "beta_mult": args.beta_mult, "seconds": round(time.time() - t0, 1),
        "zones": {"total": Z, "internal": sum(z["kind"] == "internal" for z in zones), "external": sum(z["kind"] == "external" for z in zones)},
        "skeleton": {"nodes": len(coords), "edges": len(edges)},
        "trip_ends_daily_person": {p: round(totals[p]) for p in PURPOSES},
        "gravity": {p: {k: v for k, v in g.items() if k not in ("a", "b", "betaZ")} for p, g in gravity.items()},
        "cordon": ({k: v for k, v in ext.items() if k not in ("Te", "ae", "Ae", "Pe", "thr")} | {"thr_pairs": len(ext["thr"])}) if ext else None,
        "mode_split": {J: {"target": v["target"], "model": v["got"], "model_len_km": v["model_len_km"], "cmp_len_km": v["cmp_len_km"]} for J, v in mparams.items()},
        "person_trips_by_mode": person_by_mode,
        "daily_vehicle_trips": {k: round(v) for k, v in veh.items()} | {"truck": round(float(Tf.sum()))},
        "v3_length_fit": v3_log if V3 else None, "purpose_share_juris": P["purpose_share_juris"] if V3 else None,
        "mean_trip_km": {"all_modes": all_len, "motorised": motor_len, "cmp2024_all_modes_study_area": 5.38, "cmp2024_motorised_study_area": 5.94, "cmp2024_motorised_PMC": 6.79},
        "hourly_vehicle_trips": [round(x) for x in hour_tot], "hourly_pcu": [round(x) for x in hour_pcu],
        "peak_hour_share": float(hour_tot.max() / hour_tot.sum()), "peak_hour": int(hour_tot.argmax()),
        "unreachable_pairs": unreach,
        "asset_bytes": os.path.getsize(fn),
    }
    json.dump(rep, open(os.path.join(REPORT, f"build_report_{args.tag}.json"), "w"), indent=1, default=float)
    log("done", round(time.time() - t0), "s")


if __name__ == "__main__":
    sys.exit(main())
