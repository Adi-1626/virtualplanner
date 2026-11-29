#!/usr/bin/env python3
"""One place for every path the UrbanOS data-pipeline scripts use.

- Data (inputs and outputs, never in git): $URBANOS_DATA, default ../urbanos-data next to the repo root.
  The layout under it is raw/ derived/ estimated/ synthetic/, the same as the Google Drive folder
  'UrbanOS data 2026-11-29' once unzipped.
- Repo files: relative to the repo root (this file lives in <repo>/data-pipeline/).
  OSM index / extract: <repo>/backend/data/osm/ (gitignored; built by `python -m osm.build_index` from backend/),
  overridable with $OSM_INDEX / $OSM_PBF.

Run this file to print the resolved paths and whether each exists:
    URBANOS_DATA=/path/to/urbanos-data python3 data-pipeline/urbanos_paths.py
"""
import os

PIPELINE_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(PIPELINE_DIR)
DATA = os.path.abspath(os.environ.get('URBANOS_DATA') or os.path.join(REPO_ROOT, '..', 'urbanos-data'))

OSM_DIR = os.path.join(REPO_ROOT, 'backend', 'data', 'osm')
OSM_INDEX = os.environ.get('OSM_INDEX') or os.path.join(OSM_DIR, 'osm_index.db')
OSM_PBF = os.environ.get('OSM_PBF') or os.path.join(OSM_DIR, 'western-zone-latest.osm.pbf')
HOURLY_PROFILE = os.path.join(REPO_ROOT, 'backend', 'data', 'diurnal', 'pune_hourly_profile_v1.json')

# Identifying User-Agent for the Nominatim / Photon geocoders (their usage policies ask for one with a contact).
GEOCODE_UA = os.environ.get('URBANOS_GEOCODE_UA',
                            'UrbanOS-VirtualPlanner/0.1 (+https://github.com/Adi-1626/virtualplanner)')


def data(*parts):
    """Absolute path under $URBANOS_DATA."""
    return os.path.join(DATA, *parts)


if __name__ == '__main__':
    checks = [('URBANOS_DATA', DATA), ('raw/traffic-p10', data('raw', 'traffic-p10')),
              ('estimated/traffic-v1', data('estimated', 'traffic-v1')),
              ('estimated/validation-v1', data('estimated', 'validation-v1')),
              ('synthetic/landuse-v1', data('synthetic', 'landuse-v1')),
              ('synthetic/demand-v1', data('synthetic', 'demand-v1')),
              ('synthetic/demand-v3', data('synthetic', 'demand-v3')),
              ('OSM_INDEX', OSM_INDEX), ('OSM_PBF', OSM_PBF), ('HOURLY_PROFILE', HOURLY_PROFILE)]
    for name, p in checks:
        print(f"{'ok     ' if os.path.exists(p) else 'MISSING'} {name:24s} {p}")
