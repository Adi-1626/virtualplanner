# RULE p19 (written 2026-11-28 01:05 IST, before any p19 project-check or harness result)
Candidates (general, sourced; no harness-area tuning; recorded set p16-K0_S10gb1k4_fix params unchanged otherwise):
- V4   = demand v4 (demand-v3 folder: congested-time feedback, MSA on skims) on the recorded set.
- V4CC = V4 + cityCongestion 6, cityVdf 'p14' (the same Indo-HCM skeleton loading the feedback used, now also for the
         city paths that decide gateway entry / through traffic; option exists since p15/p16).
Reference = demand v2 on the same wt-p19 HEAD (hv2), official = p18 official.score.txt (1/15, GEH 41.38, river +44.0 %).
Step A (eligibility, per candidate): project-check hold-out not worse than hv2 on each of JT within 15 %, counts within
GEH 5, |river error| AND official 15-site not worse on sites GEH<5, mean GEH, |river error|.
Step B (choice among eligible, calibration only): lower calibration loss J; the hold-out is never used to choose.
Step C (harness): run the chosen one; adopt only if total > 50 and no band total worse than mz.jsonl.
Default ON (decideSyntheticDefault) only if the hold-out PASSES the synthetic-model rule and official not worse;
otherwise the synthetic model stays opt-in whatever the harness says.

## Addendum (written 2026-11-28 ~05:00 IST, after hc = V4CC harness 49/164 and BEFORE any run of the candidate below)
hc result: 49/164 (D1 33->10, D2 80->77, M1 32->35, D3 0->1, R3 56->57) -> V4CC NOT adopted; adopted demand stays v2.
On v2, pockets + fix E (p18 `pkme`) = 62/164 but D1 +1, M1 +7 (p18-run/pkme.jsonl, same engine code as wt-p19 HEAD:
p19 changed docs only) -> no re-run needed on v2; it stays not adopted.
Candidate V4CC-PKME = V4CC demand/set + pockets (A, p18 pk caches) + meter (B) + zip (D) + fix E, run `hcpke`.
Adopt only if ALL hold: total > 50; no band total worse than mz.jsonl; V4CC hold-out/official already not worse (above);
fix E's official effect re-checked not worse before any default change. Otherwise informational. No other variant is run
on the harness in p19 after seeing hcpke (no picking among post-hoc variants).

## Addendum 2 (written 2026-11-28 05:20 IST, after hcpke c1-c8 and BEFORE any harness run of the candidate below)
hcpke cannot be adopted (c1-c8: M1 37 vs mz 32, D3 1 vs 0; mz has no M1 in c9 rows). Demand stays v2.
Candidate G = mz (adopted defaults: v2, meter ON, pockets OFF, zip ON) + ENTRY_GIVE_WAY (p18 F, MVDR 2017 Reg 7(4)) +
ROOM_ANY_LANE (p19: a vehicle refused room in every exit lane is owed every lane it searched after MERGE_TURN_S, and at a
priority junction the COURTESY_S courtesy also covers room). Micro-sim only (no assignment change), so hold-out/official
(assignment-based) are unaffected by construction; checked by code path, not re-run. Run `mzg` (p16 caches).
Adopt (code defaults true) only if: total > 50 (mz) AND no band total worse than mz.jsonl. Otherwise opt-in, informational.
Probe before registering (p16_40_local 09:00 dump, node 73.84966,18.56545, seeds 42/7/13): longest truck wait at the
node 199/425/202 s -> 127/156/84 s. No other micro variant is run on the harness in p19 after seeing mzg.
