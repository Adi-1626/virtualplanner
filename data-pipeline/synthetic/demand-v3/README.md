# Pune SYNTHETIC demand, folder demand-v3, asset `pune_synthetic_demand_v4` — label `synthetic` (demo only, not measured)

Built 2026-11-28 (IST) for UrbanOS p19 (branch `p19-demand`, docs/urbanos/P19_DEMAND.md). Everything here is labelled
`synthetic` and kept apart from official (`urbanos-data/raw`, `derived`) and estimated (`urbanos-data/estimated`) data.
The asset id is `_v4` because `pune_synthetic_demand_v3` already exists in `../demand-v1/out` (p15 attempt 1, not chosen).

## What changed against demand v2 (`../demand-v1/out/pune_synthetic_demand_v2.json`)

One thing only: **congested-time feedback from assignment to distribution** (standard four-step practice: NCHRP Report
716, TRB 2012, ch. 4/6 "feedback"; FHWA Travel Model Validation and Reasonableness Checking Manual, 2nd ed. 2010;
convergence by averaging successive skims, Boyce, Zhang & Lupa 1994 TRR 1443). v2's gravity used free-running times on
the main-road skeleton at assumed peak speeds; v4's gravity uses the skim of a capacity-restrained 09:00 assignment
(MSA, 8 iterations; Indo-HCM 2017 Table 5.4 capacities and the Indo-HCM Table 5.7 curve normalised at v/c 0.75, exactly
the app's `congestedSkeletonTimes(…, 'p14')`), averaged over 3 feedback rounds (last skim change 1.3 %).

Unchanged (rebuilt by the same v2 code, parity checked: the round-0 build `pune_synthetic_demand_v4_fb0.json` equals v2
except id / build time): land use, trip ends, trip rates, purpose split, mode shares, occupancy, hourly profiles, cordon
traffic, and the CMP-2024 trip-length targets (the gravity beta is refitted on the congested skim to the SAME targets,
so trip totals and mean trip lengths are those of v2; only which zone pairs exchange trips changes).

Why not cut trip rates / occupancy / mode shares / peak-hour factor: checked against CMP-2024 in p15 (DEMO_P15.md §1.6):
the demand is at or below CMP-2024 on every total (motorised trips −9 %, 09:00 vehicles −24 % against CMP's peak hour).
The "+59 %" against the official counts is against 2008 counts (CMP 2008); against the estimated 2026 targets it is +23 %,
concentrated on two river crossings. A global cut would contradict the source.

## Files (`out/`)
- `pune_synthetic_demand_v4.json` — the asset (same schema as v2; `impedance.feedback` records method and history)
- `pune_synthetic_demand_v4_fb0/1/2.json` — intermediate rounds (fb0 = v2 rebuilt), kept for audit
- `skim_fb{1,2,3}.npz` — averaged congested skims (T s, D m); `impedance_v2.npz` the free-running skim
- `od_pcu_h9.npz`, `network.pkl` — the last 09:00 PCU OD and skeleton used by feedback.py
- `trip_ends.csv.gz` — symlink to demand-v1 (unchanged)
- `../report/feedback_report.json` — per-round history

## Reproduce (~9 min, 2 CPUs)
```
# from the repo root, with URBANOS_DATA set and numpy installed (see data-pipeline/README.md)
python3 data-pipeline/synthetic/demand-v3/scripts/feedback.py --rounds 3 --iters 8
```
ASSUMED: the 09:00 hour is the loading hour of the single skim the asset carries; 8 MSA iterations; 3 rounds.
