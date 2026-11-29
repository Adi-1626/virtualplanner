#!/usr/bin/env python3
"""Sanity report for the synthetic land-use v1 dataset: density maps (PNG), totals, top 30 employers.
Needs matplotlib (pip install matplotlib); reads only this folder's outputs. Run after build_synthetic_landuse.py."""
import csv, gzip, json, math, os
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
from matplotlib.colors import LogNorm

import os as _os, sys as _sys
_sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), '..', '..', '..')))
import urbanos_paths as UP  # noqa: E402  (URBANOS_DATA + repo-relative paths, see data-pipeline/README.md)
ROOT = UP.data('synthetic', 'landuse-v1')
OUT = os.path.join(ROOT, 'report')
os.makedirs(OUT, exist_ok=True)
X0, Y0, X1, Y1 = 73.68, 18.40, 74.06, 18.72
C = 0.005
nx, ny = int(round((X1 - X0) / C)), int(round((Y1 - Y0) / C))
cell_km2 = (C * 111.32 * math.cos(math.radians(18.56))) * (C * 110.574)
R = [[0.0] * nx for _ in range(ny)]; J = [[0.0] * nx for _ in range(ny)]
with gzip.open(os.path.join(ROOT, 'buildings.csv.gz'), 'rt') as f:
    for r in csv.DictReader(f):
        i = int((float(r['lon']) - X0) / C); j = int((float(r['lat']) - Y0) / C)
        if 0 <= i < nx and 0 <= j < ny:
            if r['residents']:
                R[j][i] += float(r['residents'])
            if r['jobs']:
                J[j][i] += float(r['jobs'])
import numpy as np
Ra = np.array(R) / cell_km2; Ja = np.array(J) / cell_km2
Ra[Ra <= 0] = np.nan; Ja[Ja <= 0] = np.nan
emp = list(csv.DictReader(open(os.path.join(ROOT, 'employers.csv'))))
fig, axs = plt.subplots(1, 2, figsize=(16, 7.2), dpi=110)
for ax, A, title, cmap in ((axs[0], Ra, 'Residents per km² (synthetic, 2024)', 'viridis'), (axs[1], Ja, 'Jobs per km² (synthetic, 2024)', 'magma')):
    im = ax.imshow(A, origin='lower', extent=(X0, X1, Y0, Y1), cmap=cmap, norm=LogNorm(vmin=100, vmax=np.nanmax(A)), aspect=1 / math.cos(math.radians(18.56)))
    ax.set_title(title); ax.set_xlabel('longitude'); ax.set_ylabel('latitude')
    fig.colorbar(im, ax=ax, shrink=0.8, label='per km² (500 m cells, log scale)')
for e in emp:
    if e['in_study_box'] == 'True' and e['employment_capacity']:
        axs[1].plot(float(e['lon']), float(e['lat']), 'c^', ms=4)
fig.suptitle('Pune synthetic land use v1 — SYNTHETIC (assumptions + web sources), reconciled to CMP-2024 zone totals; not for decisions', fontsize=10)
fig.tight_layout()
fig.savefig(os.path.join(OUT, 'density_residents_jobs.png'))

rep = json.load(open(os.path.join(ROOT, 'build_report.json')))
tr = json.load(open(os.path.join(ROOT, 'trip_rates.json')))
t = rep['city_totals']
L = ['# Sanity report — Pune synthetic land use v1', '', '**Label: synthetic** (demo data; not for decisions). Base year 2024 (CMP-2024 zone totals).', '',
     '![density](density_residents_jobs.png)', '', '## City totals (272 CMP zones whose point lies in the study box)', '', '| quantity | value |', '|---|---|']
for k, v in t.items():
    L.append(f'| {k} | {v:,.0f} |' if isinstance(v, (int, float)) else f'| {k} | {v} |')
L += ['', '## Totals vs Census 2011 and CMP-2024 projections', '',
      '| jurisdiction | Census 2011 | CMP 2024 projection | 2026 (CMP 2024-34 CAGR) | synthetic 2024, in-box zones | synthetic jobs 2024 |', '|---|---|---|---|---|---|']
fmt = lambda v: '' if v is None else f'{v:,.0f}'
for r in rep['totals_vs_census']['rows']:
    L.append(f"| {r['jurisdiction']} | {fmt(r['census_2011'])} | {fmt(r['cmp_2024_projection'])} | {fmt(r.get('projected_2026_cmp_cagr_2024_34'))} | {fmt(r['synthetic_2024_in_box_zones'])} | {fmt(r['synthetic_jobs_2024_in_box_zones'])} |")
L += ['', rep['totals_vs_census']['note'], '',
      '## Daily person-trip productions in the box (derived, all modes)', '']
for k, v in tr['daily_person_trip_productions_in_box'].items():
    L.append(f'- {k}: {v:,.0f}')
L += ['', '## Top 30 employers by employment capacity', '', '| # | name | type | capacity | from web | synthetic jobs in footprint (after zone reconciliation) | basis |', '|---|---|---|---|---|---|---|']
ranked = sorted([e for e in emp if e['employment_capacity']], key=lambda e: -float(e['employment_capacity']))[:30]
for n, e in enumerate(ranked, 1):
    L.append(f"| {n} | {e['name']} | {e['type']} | {float(e['employment_capacity']):,.0f} | {e['capacity_from_web']} | {e['synthetic_jobs_in_footprint']} | {e['capacity_basis'][:160]} |")
L += ['', '## Build diagnostics', '', f"- OSM buildings in box: {rep['osm_buildings_in_box']:,}",
      f"- use class basis: {rep['use_class_basis_counts']}", f"- floors basis: {rep['floors_basis_counts']}",
      f"- use classes after employer reclass: {rep['use_class_counts_after_employer_reclass']}",
      f"- implausible-density flags: {rep['implausible_density_flags']}",
      f"- zone groups where employer anchors exceed 80% of CMP zone employment (capped): {len(rep['anchor_capped_by_zone_employment'])}",
      f"- zone groups sharing one geocoded point: {rep['zone_groups_shared_point']}"]
open(os.path.join(OUT, 'sanity_report.md'), 'w').write('\n'.join(L) + '\n')
print('ok', os.path.join(OUT, 'density_residents_jobs.png'))
