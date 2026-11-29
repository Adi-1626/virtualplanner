# UrbanOS (VirtualPlanner) — Handover for Claude Code

Written 2026-11-27 by Hark, updated 2026-11-29 (p12-flow merged; only main on GitHub). Read this first, then `docs/urbanos/START_HERE.md` and `DEVELOPER_HANDBOOK.md`.

## 1. What the project is
UrbanOS is a Cesium 3D digital twin of Pune (React/TypeScript frontend, FastAPI + SQLite backend, OSM import, in-browser IDM micro-simulation). It is a decision-support tool for city planners (PMC, PCMC, Maha-Metro, PMRDA): Select area → Understand → Explore improvements → Simulate → Compare → Decide. It is not a game. Cities: Skylines 2 only inspires tool ergonomics; every default comes from a real standard (IRC, CPHEEO, Pune USDG). Correctness and honesty come before visuals.

## 2. Repository
- Origin: https://github.com/Adi-1626/virtualplanner (owner Aditya). Upstream `sumedhpatil2005` — do not touch.
- **Only `main` remains on GitHub (user's instruction, 2026-11-29: everything on main, no extra branches).** main = p20-combo line (adopted defaults, harness 51/164) + p12-flow (merged 2026-11-29; p11-sim's last commit c8f311a is the same change as be2740b inside p12-flow). Every other remote branch was deleted on 2026-11-29.
- Backup of all 69 old branches (heads as they were before deletion): `/workspace/work/UrbanOS-all-branches-2026-11-29.bundle` in the old sandbox. Restore one: `git fetch UrbanOS-all-branches-2026-11-29.bundle 'refs/remotes/origin/p13-validation:refs/heads/p13-validation'` (the bundle stores the 69 heads as `refs/remotes/origin/<name>`; list them with `git bundle list-heads UrbanOS-all-branches-2026-11-29.bundle`).
- New work: branch locally, push finished work to `main` only.
- Restore offline: `git clone UrbanOS-git-history.bundle urbanos` (bundle is in the zip the user holds).

### Branch lineage (newest last; historical — these branch names now live only in the bundle above, their commits are in main's history except the dropped experiments)
| Branch | Head | What |
|---|---|---|
| next-phase / origin main (before p17) | c83ccd9 | p5–p7: cross-sections, design tools, realistic visuals |
| p8-basemap | 4f7849e | ion → OSM → neutral ground fallback |
| p9-calibration | 34ead66 | calibration framework |
| p10-estimated | 312e731 | estimated city-wide traffic dataset (OFF by default) |
| p11-sim | c8f311a | simulate user-test fixes (in main via p12-flow; c8f311a = be2740b) |
| p12-flow | ede84db | Simulate→Improve→Design→re-test→Compare flow, map key, validation checks as rows — MERGED into main 2026-11-29 (amber rows inside "About these numbers", hidden in demo mode; project check is the second ValidationCheck entry; stopLine hint does not change assignment; merge rule: main's p13–p20 lines kept verbatim, p12 only adds; harness re-run on the merge 51/164, all 164 rows identical to p19 mzg, run dir /workspace/work/merge-run) |
| p13-validation | fd4b984 | project validation vs estimated data (fails hold-out) |
| p14 | dccebe9 | synthetic land use + demand v2 ("Synthetic demo model", OFF) |
| p15-demo | 434e209 | demo mode, gateway balancing, logging, no-red-errors sweep |
| p16-citywide | 4f85c3e | 41-area city-wide harness + fixes (fix3 30/164) |
| p17-access / p17-junction / p17-oldcity | 0568d10 / d756529 / b962fdd | the four weak-spot fixes |
| p17-all | 852936b | integration of p17 work (main on 2026-11-27) |
| p18-pass (in main's history) | see git log | harness 50/164 adopted (meter + zip merge); opt-in switches: pockets (POCKET_STREETS), gap delay (P14.priorityGapDelay), unsigned-local gap delay (P14.unsignedLocalGap, MVDR 2017 Reg 7/9); pockets + unsigned-local = 62/164 but D1 +1 / M1 +7 vs adopted, so not adopted; docs/urbanos/P18_PASS.md, run dir /workspace/work/p18-run (STATUS_p18.md, mz.jsonl, pkme.jsonl, classify.md). Branch p18-entry: dropped experiment F (entry give-way, no effect) |
| p19-demand (in main's history) | see git log | demand v4 (congested-time feedback) + V4CC: eligible on hold-out/official but harness 49/164 (hc) and 66/164 with pockets+E (hcpke), M1/D3 worse, not adopted; fix G adopted (ROOM_ANY_LANE + ENTRY_GIVE_WAY default on, harness mzg 51/164, M1 32 -> 20); docs/urbanos/P19_DEMAND.md, run dir /workspace/work/p19-run (STATUS_p19.md, RULE_p19.md, hc/hcpke/mzg.jsonl). Pockets + meter + E on top of G was then run in p20 (C1, not adopted) |
| p20-combo (became main 2026-11-29, 926d1c1) | see git log | pre-registered combos on fix G (RULE_p20 + addenda 1-3, verbatim in docs/urbanos/P20_COMBO.md): C1 pockets+E 64/164 (D1 34, M1 31) dropped; C2 +V4CC 66/164 (M1 27, D3 1) dropped; GH = adopted + fix H 51/164 (M1 19, total not > 51) dropped; C2H/C1+H not run by construction (their blocking band is assignment-side, H is micro-only). Fix H = `NODE_TURNS` (turn-taking for room at nodes without a junction control), opt-in. Defaults unchanged: adopted = mzg 51/164. Run dir /workspace/work/p20-run (STATUS_p20.md, RULE_p20.md, c1/c2/gh.jsonl, cls_mzg.md). Branch p20-fixh = fix H alone (merged into p20-combo) |
| p16-m1 | e8b4a25 | rejected experiment (JOIN_JUNCTION_M 24 broke 4 tests) |

Other old branches (ug-*, underground-*, geom-*, dr-*, p4–p7 parts) are already merged into c83ccd9.

## 3. Hard rules (from the user)
- Never fake a pass, loosen a threshold, or change a band after seeing results. Bands live in `frontend/src/engine/testing/citywideBands.ts` (fixed in 8d141c8).
- Data: official/certified sources only (gov.in, nic.in, Maha-Metro, PMC, CPHEEO/MoHUA, IRC). Never news. Unknown stays unknown, never 0. Estimated and synthetic data are allowed but must be labelled `estimated` / `synthetic`, kept separate from official data, never called measured.
- Labels: measured / modelled / inferred / assumed. Never call screening "safety", "feasibility" or "compliance".
- Synthetic model default ON only if hold-out passes AND official 15-site check is not worse than the area estimate (2/15, river −26.5%). Currently OFF.
- Demo mode: no synthetic wording on main screens; one neutral line under Data sources.
- UI errors: no red error styling. Short user-facing message + reference ID with Copy. Red only for traffic conditions/results.
- Simulation quality is top priority; it must work anywhere in Pune (any road, bridge, lane).
- Read PDFs by code only (pdftotext; OCR only for scans).
- Never modify `backend/twincity.db` — use copies. No case-only filename differences (Windows).
- Push to main only with the user's approval.

## 4. How to run and test
- Backend: `cd backend && uvicorn main:app --port 8000` (see README / `Add run commands` commit). Frontend: `cd frontend && npm install && npm run dev`.
- Gates: `npx tsc -p tsconfig.app.json`, `npx oxlint`, `npx vite build`, `vitest --maxWorkers=1` in chunks (NODE_OPTIONS=--max-old-space-size=4096), `pytest` in backend.
- City-wide harness: `frontend/src/engine/testing/P16Citywide.test.ts` with env `P16=1 P16_MODE=eval P16_MICRO=1 P17_ACCESS=buildings`, demand asset `urbanos-data/synthetic/demand-v1/out/pune_synthetic_demand_v2.json`, trip ends `trip_ends.csv.gz`. Script: `p17-run/all_run.sh TAG` (9 chunks, resumable, ~30 min on 2 CPUs). Tables: `p17tables.py fix3.jsonl X.jsonl`. R3 comparison: `p16-run/r3cmp.py`.
- Official 15-site check: backend on a DB copy, compare with `p16-run/head.score.txt`.
- **All run / score / gate scripts are in git under [`harness-tools/`](../../harness-tools/README.md)** since 2026-11-29 (paths from `URBANOS_DATA`, `URBANOS_RUNS` (default `../urbanos-runs`, original run-folder layout), `URBANOS_LOCK` instead of `flock heavy.lock`). The `p16-run/...`, `p17-run/...` script names quoted in this file and the phase docs map to `harness-tools/{validation,citywide,ops}/` (table in its README); e.g. `p17-run/all_run.sh` → `harness-tools/citywide/all_run.sh`, adopted run `harness-tools/citywide/mzg.sh`, adoption test `harness-tools/citywide/adopt.py`, gates `harness-tools/ops/gates.sh`.

## 5. Results so far (honest)
City-wide harness, 41 areas × 4 hours (09/14/19/23) = 164 area-hours:
- Baseline 36/164; fix3 (p16 HEAD) 30/164 (37 on pre-registered R3); p17-all final defaults 48/164 with every band total ≤ fix3 (D1 33, D2 80, D3 0, M1 47, M2 66, N2 4, R3 56 vs fix3 36/82/0/70/67/4/89).
- Fringe areas 4/16 → 12/16 (access nodes); M1 peak gridlock at 09:00 24 → 15.
- Official 15-site: 1/15 GEH<5, river +44.1% → synthetic default stays OFF. Hold-out FAIL (JT 7/28, counts 2/16).
- Gates on a40e052: tsc 0, oxlint 0 errors/19 warnings, vite build OK, vitest 1,431 passed/17 skipped, pytest 490 passed.
- Details: `docs/urbanos/P17_FIXES.md`, `CITYWIDE_P16.md`, `OLDCITY_P17.md`.

### p17 adopted defaults (a40e052)
Access nodes ON; micro-sim courtesy 60 s for starved minor approaches at priority junctions, entry queue per road, lane pre-sorting (150 m); one signal per junction; decel-accel delay term (≤5 s); closed-access roads (military etc.) are local-only. Webster signal timing in assignment OFF (kept as `signalTiming: 'webster'` option) because it worsened D1/D3.

### p20 outcome and honest ceiling (2026-11-28)
Adopted defaults stay `mzg` = **51/164** (D1 33, D2 80, D3 0, M1 20, M2 37, N2 4, R3 56): demand v2, sub-area meter, zip merge, fix G. No p20 candidate met the pre-registered rule (total > 51 and no band worse). Official 15-site 1/15 (GEH 41.4, river +44.0 %), hold-out JT 7/28 / counts 2/16: synthetic model stays OFF. What blocks the remaining 113 failing area-hours (P20_COMBO.md §6):
- **Real over-capacity in the model** (>= 10 % vkm above v/c 1.2): D1 31, D2 27, M1 10, M2 16 (+ partial 5-10 %: M1 3, M2 7). The synthetic demand runs above the official counts (bias +58.5 %), so part of this may be demand error; it needs measured counts, not a model trick.
- **Main roads near capacity** (v/c 0.85-1.2): D2 32. Lanes follow OSM, capacity Indo-HCM x 1.3; needs counts/speeds/lane-width survey.
- **Zero-flow floor / zero-flow-ratio conflict**: D2 21 (area already < 8.8 km/h at 23:00 from junction delay on short minor approaches); D1 2 (p16_22_fringe trunk) and N2 4 (night): D1/N2 are ratios to the model's own free-flow speed, so faster free-flow modelling (e.g. fix E) lowers the ratio; this is why fix E costs D1.
- **R3**: 52 network extent (pocket streets, opt-in, fix 36 but cost M1/D1), 4 OSM data gaps (no mapped street within ~95 m).
- **Residual stuck-vehicle / edge-queue cases without area-wide saturation**: M1 7 (diagnosed: full short exits / spillback, priority stream filling the exit, p16_11 23:00 signal-box residual; one removed by opt-in fix H), M2 14 (corridor bottleneck, held flow stated).
Next honest steps: measured counts/speeds on the D2/D1 roads (RTI/PMC), then re-run; any further candidate (e.g. pockets + H with a D1-neutral access fix) must be pre-registered with a diagnosis before its run.

## 6. Unfinished work — exact next steps
1. Confirmation run of final defaults: `cd /workspace/work/p17-run && ./all_run.sh final` then `python3 p17tables.py ../p16-run/fix3.jsonl all_nowb.jsonl final.jsonl`; fill §5b of P17_FIXES.md; re-check adoption rule (total ≥ 30, no band worse than fix3). DONE 2026-11-27 19:12 IST: 48/164, all bands ≤ fix3 (P17_FIXES §5b).
2. DONE: origin main fast-forwarded to p17-all 852936b (2026-11-27).
3. Remaining weak spots: peak D2 over-capacity at minor give-way approaches (real v/c>1); Sangam Bridge p16_05 downstream signal box saturated (flow-ratio sum 1.73–2.19) — needs signal plan/capacity, not a model trick; IT park p16_13 still 7 gridlocked vehicles at 09:00; MIDC M2 queues; R3 access in old city.
4. Replays at p16_06/15/16 were done with 30 s courtesy; re-run with 60 s.
5. DONE 2026-11-29: p11-sim / p12-flow merged into main; p12/p13 banners joined (project check as ValidationCheck entry).
6. Visual backlog: p10 visual bugs (`urbanos/shots/p10/shots.md`), 18 tour findings (`shots/tour/shots.md`): crossings, bus stops, FOB/subway, roundabouts, underground-on-surface, https tiles, terrain label.
7. Logging gaps: `NO_ROADS_IN_AREA`, `AREA_TOO_LARGE` lack routes; CORS doesn't expose `Content-Disposition`/`X-Findings`.

## 7. Open decisions for the user
1. Show the demo-mode switch on the site? Catalogue synthetic wording?
2. Courtesy rule: minor roads may force entry after 60 s (departs from "main roads never yield"; sourced: Dutta & Ahmed 2017 doi 10.1007/s40534-017-0151-9; TRR 2020 doi 10.1177/0361198120925258).
3. DONE 2026-11-29: p11-sim / p12-flow merged into main.
4. Ever enable estimated flows (`useEstimatedTraffic`, OFF)?
5. Confirm defaults: IRC:86-2018 speeds, 2.0 m footpath, superelevation 4%/7%, flyover grades 4%/3.3%, 50 m cut-and-cover, CPHEEO 3.0/0.5 m, Realistic/box-girder/Medium tier, CC0 textures.
6. Which Pune corridor to prove end to end; RTI drafts need address/email/phone/₹10 fee.
7. Optional official IRC copies; gated data logins (Bhuvan, GSI, data.gov.in, Copernicus); real Cesium ion token.

## 8. Data and environment notes
- **How every dataset was sourced, estimated or synthesised** (tiers, labels, source policy, exact build commands, adoption rules, regeneration order, gaps): `docs/urbanos/DATA_SOURCING_AND_SYNTHETIC_DATA.md`. Note: `synthetic/demand-v3` (asset `pune_synthetic_demand_v4`, built 2026-11-27 19:27) is not in the 2026-11-27 zip, and the build scripts live only in `urbanos-data/`, not in git.
- `urbanos-data/estimated/` (traffic-v1, validation-v1) and `urbanos-data/synthetic/` (landuse-v1, demand-v1) are in the zip. `raw/` (3.2 GB) and `derived/` (2.9 GB) are NOT — re-create with the import scripts in DEVELOPER_HANDBOOK.md.
- Sandbox had 2 CPUs / 8 GB: one heavy job at a time (`flock heavy.lock`). On a PC you can run chunks in parallel.
- Run dirs in the old sandbox (not in zip): p16-run, p17-run (jsonl results), urbanos/shots/p10–p17. Their scripts (not their outputs) are in `harness-tools/`.
