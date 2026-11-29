# p16 selection rule (written 2026-11-26 ~01:25 IST, before any candidate screen ran)

Incumbent: the recorded demo model (S10gb1k4: beta x0.8, capacity x1.3, saturation x1.3, local factor 1.5, gateway
loading 1) on the code with the p16 bug fixes that are not tunable (same-road carriageway transitions without junction
control). Called "S10gb1k4+fix".

Each candidate is screened on:
 (a) J = the p13 project-check loss on the CALIBRATION records only (P14Validation.test.ts P14_MODE=screen, 15 Frank-Wolfe
     iterations, p13 cached areas, p14 supply, demand v2) — hold-out never evaluated in screening;
 (b) H = the city-wide harness pass count on the STATIC bands (R1-R3, N1-N3, D1-D3; 41 areas x 4 hours, 60 iterations),
     micro-simulation bands are run only for the incumbent and the chosen candidate.

Choice: among candidates with J <= J(S10gb1k4+fix) + 0.04 (what 15 iterations resolve: DEMAND_P14.md §5, the four best
sets within 0.04), the highest H; ties by lower J. If no candidate beats the incumbent's H, the incumbent stays.

After the choice: 60 iterations on every record (hold-out evaluated once), the official 15-site check, the full harness
with micro-simulation. Default rule unchanged (decideSyntheticDefault: hold-out passes AND official not worse than the
area estimate 2/15, river -26.5 %). Bands and thresholds are never moved.

Stop rule: if two honest attempts do not move H or the hold-out, stop and report.

## Scope amendment (written 2026-11-26 22:50 IST, BEFORE reading any calscr/calscr2 J value or any hK* harness result)
Reason: the sandbox is suspended/restarted roughly hourly when no agent is active; every background queue since
~05:00 IST died (resume1..13.sh, no chunk completed). Screening all six candidates (K4/K5 calibration + five more
static harness screens, ~4 h) cannot fit next to the 60-iteration run, the official check and the final harness.
Reduced candidate set: K0 (incumbent, S10gb1k4+fix) vs K1 (IRC:93 volume-warranted signals) only. K1 is chosen as the
best-motivated single option because the dominant baseline band failure is D2/D1 (signal delay; 28/41 areas fail D2 at
09:00, base.summary.md) and K1 is the component every other candidate shares. K2-K5 are dropped unscreened (not
"rejected"). The rule itself is unchanged and applied mechanically by choose.py to {K0, K1}: eligible if J <= J(K0)+0.04,
highest H, ties lower J; K1 must beat K0's H strictly, otherwise the incumbent stays.
