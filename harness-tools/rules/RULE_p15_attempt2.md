# p15 Part A, attempt 2 (written before its screen ran)
Congestion-aware city paths (cityCongestion = 4 MSA iterations on the main-road skeleton, commit 3807617): the zone-pair
paths that decide which boundary road a trip enters an area by, and whether it passes through, are taken from a
capacity-restrained city-wide loading instead of the one free-flow shortest path. On demand v3 with the attempt-1 set
(V3 m0.8 gb1). Screened on CALIBRATION records only (15 iterations). Rule: it replaces the attempt-1 choice only if its
calibration loss J is lower than V3S10gb1k4 m0.8 (5.4908); then 60 iterations on every record (hold-out evaluated once).
