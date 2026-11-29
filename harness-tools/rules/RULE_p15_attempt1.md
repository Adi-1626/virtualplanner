# p15 Part A, attempt 1 (written 2026-11-25 before the screen ran)
Demand v3 (pune_synthetic_demand_v3): purpose split by jurisdiction (CMP-2024 Table 2-37) + beta fitted to the motorised
trip length by jurisdiction (CMP-2024 Table 2-38 motorised row). Candidates screened on CALIBRATION records only, 15 FW
iterations, p14 supply, same harness: V3 m0.8 and V3 m1.0 (other parameters = S10gb1k4). Incumbent: S10gb1k4 on v2,
screen J 5.493 (screen2.merged.jsonl). Rule: the lowest calibration loss J wins; if the incumbent wins, v3 is not adopted.
The winner (if v3) then runs 60 iterations on every record (hold-out evaluated once), then the official 15-site check.

Result (screen3.merged.jsonl): V3 m0.8 J 5.4908 < incumbent 5.4934 < V3 m1.0 5.6513 → V3 m0.8 chosen by the rule (the margin,
0.003, is within what 15 iterations resolve; the rule was fixed beforehand and is applied as written).
