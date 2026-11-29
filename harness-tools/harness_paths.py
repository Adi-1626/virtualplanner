#!/usr/bin/env python3
"""Paths for the harness-tools Python scripts; the same variables and defaults as harness-tools/env.sh.

    REPO          repo root (this file lives in <repo>/harness-tools/); URBANOS_REPO overrides
    WT            checkout whose frontend/ the record generators write into (default: REPO)
    DATA          $URBANOS_DATA, default ../urbanos-data next to the repo (reuses data-pipeline/urbanos_paths.py)
    RUNS          $URBANOS_RUNS, default ../urbanos-runs next to the repo (layout p9-run/, p16-run/, p19-run/ ...)
    P16_CACHES    $URBANOS_P16_CACHES, default RUNS/p16-run
    VAL_DB        $URBANOS_VAL_DB, default RUNS/p9-run/db_dump.json

Run this file to print the resolved paths and whether each exists:
    URBANOS_RUNS=/path/to/urbanos-runs python3 harness-tools/harness_paths.py
"""
import os
import sys

HT = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.environ.get('URBANOS_REPO') or os.path.dirname(HT))
sys.path.insert(0, os.path.join(REPO, 'data-pipeline'))
import urbanos_paths as UP  # noqa: E402  (URBANOS_DATA, OSM_INDEX, HOURLY_PROFILE)

WT = os.path.abspath(os.environ.get('WT') or REPO)
DATA = UP.DATA
RUNS = os.path.abspath(os.environ.get('URBANOS_RUNS') or os.path.join(REPO, '..', 'urbanos-runs'))
P16_CACHES = os.path.abspath(os.environ.get('URBANOS_P16_CACHES') or os.path.join(RUNS, 'p16-run'))
VAL_DB = os.path.abspath(os.environ.get('URBANOS_VAL_DB') or os.path.join(RUNS, 'p9-run', 'db_dump.json'))
HOURLY_PROFILE = UP.HOURLY_PROFILE
OBSERVED_VALIDATION = os.path.join(REPO, 'backend', 'data', 'observed_validation', 'pune_network_validation_v1.json')


def data(*parts):
    return os.path.join(DATA, *parts)


def runs(*parts):
    return os.path.join(RUNS, *parts)


if __name__ == '__main__':
    for name, p in [('REPO', REPO), ('WT', WT), ('URBANOS_DATA', DATA), ('URBANOS_RUNS', RUNS), ('P16_CACHES', P16_CACHES),
                    ('VAL_DB', VAL_DB), ('HOURLY_PROFILE', HOURLY_PROFILE), ('OBSERVED_VALIDATION', OBSERVED_VALIDATION),
                    ('records.json', data('estimated', 'validation-v1', 'records.json'))]:
        print(f"{'ok     ' if os.path.exists(p) else 'MISSING'} {name:20s} {p}")
