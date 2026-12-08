# Pre-registered Batch 5 Rule: B13 (Demand Bugs) & B16 (Assignment Reproducibility)

Pre-registered before any candidate model-behaviour edits, flags, or evaluation runs for Batch 5 (findings `M-15`, `M-16`, `M-24`, `M-20`, `M-11` from `docs/urbanos/AUDIT_2026-11/MODEL_VALIDATION.md` and `IMPROVEMENT_BACKLOG.md`).

All candidate fixes in this rule MUST remain **feature-flagged OFF by default** in production/app and harness code until validated in a dedicated post-Batch-5 run and explicitly approved. Default runtime behaviour, thresholds, parameters, and sealed hold-out sets MUST NOT change.

---

## 1. Hypotheses and Candidate Changes (all default OFF)

### H1 — `B13 / M-15`: Activity Profile period-share vs per-hour inflation
- **Root cause (`modeSplit.ts`, `StudyDemand.ts`):**
  - Default `landUseVehicles()` produces hourly motorised person trips (`0.87 * 0.078 = 0.06786` per resident/day -> `0.02876` veh/h/res with PCMC occupancy/split).
  - Buildings with an `activityProfile` containing `tripGeneration` overrides call `resolveBuildingTripEvents()`, which uses `RESIDENT_DAILY_TRIP_RATE = 2.0` (all-mode) and multiplies `daily * PERIOD_SHARE[period]` (`AM_Peak: 0.35`, `PM_Peak: 0.40`, `Midday: 0.15`, `Night: 0.10`), which represent **multi-hour period totals** (`4h`, `5h`, `5h`, `10h`), and `StudyDemand.activityEndpoints()` passes `event.trips` into `vehiclesFromSplit()` as **veh/h**.
  - Result: **`10.31x` (AM) / `11.79x` (PM) person-trip** and **`7.64x` (AM) / `8.73x` (PM) vehicle-trip** inflation for residents relative to the default path (even explicit `dailyTrips` inflates by `4x` AM / `5x` PM over uniform hourly period average or `4.49x` / `5.13x` over `0.078`).
  - `DemandMatrixCompiler.ts` intentionally reports 4-period totals (`AM Peak`, `PM Peak`, `Midday`, `Night`) and is kept unchanged. City-scale synthetic demand (`syntheticDemand.ts`) reads prebuilt hourly city JSON and is unaffected.
- **Candidate flag:** `activityHourlyFix?: boolean` (default `false` in `activityEndpoints`, `compileStudyDemand`, `compileAreaDemand`, `resolveBuildingTripEvents`).
  - When `true`:
    1. Define `PERIOD_HOURS = { AM_Peak: 4, PM_Peak: 5, Midday: 5, Night: 10 }` (`sum = 24`, matching `PERIOD_SHARE` summing to `1.00`).
    2. Keep explicit `amPeakTrips` / `pmPeakTrips` (> 0) as per-hour values (UI label/contract documented).
    3. Convert period-total trips (from `daily * PERIOD_SHARE[period]`) to hourly rates via `/ PERIOD_HOURS[period]` (conserving `AM*4 + PM*5 + Midday*5 + Night*10 === daily`).
    4. When `dailyTrips` is unset on a fixed profile, align derived daily residential all-mode rate with CMP 2018 `PUNE_TRIP_RATES.allTripsPerResident` (`1.17`, vs legacy `2.0`).
- **Expected outcomes (pre-registered):**
  - Default (`false`): preserves baseline behaviour unchanged (`7.64x` AM / `8.73x` PM veh/h on Activity Profile residents).
  - Enabled (`true`): satisfies exact daily trip conservation across all 4 periods (`AM*4 + PM*5 + Midday*5 + Night*10 = daily` within `1e-9`) and agrees in generated veh/h with the default `landUseVehicles()` path for matching resident/employee counts within **15%**.

### H2 — `B13 / M-16`: ODME geometric direction grouping
- **Root cause (`odmeAssignment.ts:94-96`):**
  - `constraintsToCounts()` partitions `lc.linkIds` using `.endsWith('_fwd')` and `.endsWith('_bwd')`.
  - On divided dual-carriageway roads mapped in OSM as two one-way ways, both opposite carriageways share the `_fwd` suffix. `[fwd, bwd]` collapses both directions into one group, and `modelledAt()` takes `max` rather than summing opposite directions, half-counting section flow and inflating ODME matrix demand toward ~2x.
- **Candidate flag:** `groupByBearing?: boolean` with optional `roads` / coordinate bearing lookup in `constraintsToCounts` / `estimateAreaDemand` (default `false`).
  - When `true` (and link geometry/roads are provided): reuse `wayBearing` + `sectionDirections` from `calibration/projectCheck.ts` (matching `P13Validation.test.ts` and `projectCheck.ts`) to group links into physical opposite directions (`along`, `against`).
- **Expected outcomes (pre-registered):**
  - Default (`false`): identical groups and ODME estimates to baseline.
  - Enabled (`true`): on a divided dual-carriageway road (two opposite one-way ways both carrying `_fwd` links), groups into 2 opposite-direction groups; `modelledAt()` equals sum of both carriageway flows rather than `max`, preventing artificial ~2x ODME demand scaling.

### H3 — `B13 / M-24`: Through OD sub-threshold cell conservation
- **Root cause (`AreaDemand.ts:530`):**
  - Furness-balanced through cells with `0 < m[i][j] < 0.5` veh/h are discarded via `if (v < 0.5) continue;` without reporting or conservation.
- **Candidate flag:** `redistributeSmallThroughCells?: boolean` (default `false`) in `AreaDemandOptions` / `compileAreaDemand`, plus optional diagnostic tracking of dropped through flow (`droppedThroughVph?: number`).
  - When `true`: accumulate sub-threshold positive cell flow (`0 < v < 0.5`) and proportionally redistribute across retained cells (`v >= 0.5`, if present; or retain directly if all positive cells are `< 0.5`) so total `through` trips match the balanced Furness matrix total.
- **Expected outcomes (pre-registered):**
  - Default (`false`): identical trips and totals to baseline.
  - Enabled (`true`): `sum(trips where part === 'through')` equals the Furness balanced matrix total within **0.1%**.

### H4 — `B13 / M-20`: Unified sourced parameter registry
- **Root cause (`tripRates.ts` vs `syntheticDemand.ts` / `landuse-v1/trip_rates.json`):**
  - Project-estimate path uses `CMP 2008` occupancy (`1.6 / 2.9 / 3.8 / 53`) and `CMP 2018` peak share (`0.078`), while city synthetic demand (`demand-v2/v4`) uses `Metro DPR 2A/2B Table 3-24` occupancy (`1.51 / 2.47 / 2.97 / 26.0`), `pune_hourly_profile_v1` (`0.07463` at 09:00), and CMP-2024 PHF (`0.096`).
- **Candidate addition (non-breaking registry in `tripRates.ts`):**
  - Export typed sourced tables (`SOURCED_OCCUPANCY_SETS`, `SOURCED_PEAK_SHARES`) with explicit source citations and evidence labels (`published` / `derived` / `assumed`), leaving `PUNE_TRIP_RATES` numeric defaults and synthetic JSON consumption unchanged by default.

### H5 — `B16 / M-11`: Deterministic assignment termination and convergence reporting
- **Root cause (`staticAssignment.ts:788-806`, `inspect_diagnostics.py`):**
  - `assignOnce()` aborts at `Date.now() - t0 > maxMs` (default `maxMs = 20_000`). On slower hardware or larger networks (`x_shivaji_18_r2000`: 3,642 segments), CPU timing determines iteration count and final gap (`p18` vs `repro-official`: `gap 0.0262 vs 0.0227`, `ways 9287 vs 9330`), diverging both run-to-run and vs harness (`maxMs: 1e9`).
  - Additionally, TAG M3.1 Table 4 metrics (`%GAP < 0.1%` and 4 consecutive iterations within convergence/stability band) are not attached to `AssignmentResult`.
  - Secondary input-nondeterminism note (`p18-run` vs `repro-official` 11 `areaSegments`/`cordonPoints` diffs): progressive OSM road/DB cache mutation across sequential area loads also alters network bounds between runs (isolated from solver `maxMs` randomness).
- **Candidate flag:** `deterministicTermination?: boolean` (default `false`) in `AssignmentOptions`.
  - Always expose non-breaking additive diagnostics on `AssignmentResult` (`wallClockExceeded?: boolean`, `tagConvergence?: { gapPct: number; gapWithinLimit: boolean; consecutiveStableIterations: number; stableWithinLimit: boolean }`).
  - When `deterministicTermination: true`: do not break the Frank-Wolfe loop on `Date.now() - t0 > maxMs` (still record `wallClockExceeded = true` advisory telemetry if `elapsedMs > maxMs`), guaranteeing that identical inputs yield bit-identical `volVeh`, `volPcu`, `iterations`, and `relativeGap` regardless of `maxMs` (`1` vs `1e9`).
- **Expected outcomes (pre-registered):**
  - Default (`false`): preserves exact 20,000 ms live guard and existing `wall_clock_cutoff` behaviour (`AssignmentDiagnostics.test.ts`).
  - Enabled (`true`): identical inputs with `maxMs: 1` vs `maxMs: 1e9` yield bit-identical `volVeh`, `iterations`, and `relativeGap`.

---

## 2. Adoption Rule (unchanged standing criteria)

Candidate flags MAY ONLY become defaults in a future phase after:
1. Dedicated full validation runs (never executed unprompted during Batch 5) on:
   - City-wide sweep (`runs/p19-run/mzg.jsonl` reference: **51/164**, bands `D1: 33, D2: 80, D3: 0, M1: 20, M2: 37, N2: 4, R3: 56`).
   - Official 15-site check and `validation-v1` hold-out set (note `P13`/`P14` already pass `maxMs: 1e9`, so H5 primarily unifies app/live `NetworkValidation` with deterministic convergence).
2. Standing gate (`RULE_p16.md` / `RULE_p20.md`):
   - City-wide total passes strictly **> reference** (51/164), AND
   - Every failure band count `<= reference` (zero band regressions), AND
   - Official 15-site and hold-out checks not worse.
3. No threshold, tolerance, or sealed hold-out split modified.

---

## 3. Immediate Batch 5 Verification Scope (no heavy runs)

Before user approval, verify only via deterministic unit/regression suites and full lightweight repo gates:
- Unit/regression Vitest tests reproducing each bug under default (`false`) and verifying each fix under opt-in (`true`).
- Full `tsc`, `oxlint`, `vite build`, full `vitest` test suite (excluding opt-in heavy harnesses), and full `pytest` suite.
- Byte-identical SHA-256 verification of all protected DBs, `holdout_sealed/SHA256SUMS`, `data/UrbanOS data 2026-11-29/`, and clean `project/virtualplanner` `main`.
