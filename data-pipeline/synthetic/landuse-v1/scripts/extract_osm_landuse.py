#!/usr/bin/env python3
"""
UrbanOS synthetic land use v1 -- step 1: extract land-use polygons and activity POIs from the project's OSM extract.

Reads (read-only) the same Geofabrik western-zone extract the app's OSM index is built from
  <repo>/backend/data/osm/western-zone-latest.osm.pbf (or $OSM_PBF)   (2026-11-02 02:51 IST)
and writes $URBANOS_DATA/synthetic/landuse-v1/cache/osm_landuse_pois.json.gz:
  polygons: areas (ways + multipolygon relations) tagged landuse / amenity / office / shop / tourism / aeroway /
            leisure / healthcare / railway=station / military, outer rings only (holes ignored), overlapping the box
  pois:     tagged nodes (amenity / office / shop / tourism / healthcare / craft / railway=station) inside the box
Needs pyosmium (`pip install osmium`), like the app's own `python -m osm.build_index`. ~2-4 min on 2 CPUs.
Run: python3 data-pipeline/synthetic/landuse-v1/scripts/extract_osm_landuse.py
"""
import gzip, json, os, sys, time
import osmium

HERE = os.path.dirname(os.path.abspath(__file__))
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), '..', '..', '..')))
import urbanos_paths as UP  # noqa: E402  (URBANOS_DATA + repo-relative paths, see data-pipeline/README.md)
ROOT = UP.data('synthetic', 'landuse-v1')
PBF = UP.OSM_PBF
OUT = os.path.join(ROOT, 'cache', 'osm_landuse_pois.json.gz')
X0, Y0, X1, Y1 = 73.68, 18.40, 74.06, 18.72
KEYS = ('landuse', 'amenity', 'office', 'shop', 'tourism', 'aeroway', 'leisure', 'healthcare', 'railway', 'military', 'craft', 'man_made', 'industrial', 'power')
KEEP_TAGS = KEYS + ('name', 'name:en', 'operator', 'building', 'beds', 'capacity', 'student:count', 'isced:level', 'station', 'public_transport')


def main():
    t0 = time.time()
    polys, pois = [], []
    proc = (osmium.FileProcessor(PBF).with_locations()
            .with_areas(osmium.filter.KeyFilter(*KEYS))
            .with_filter(osmium.filter.KeyFilter(*KEYS)))
    for o in proc:
        if o.is_node():
            if not o.location.valid():
                continue
            lon, lat = o.location.lon, o.location.lat
            if not (X0 <= lon <= X1 and Y0 <= lat <= Y1):
                continue
            t = {k: v for k, v in o.tags if k in KEEP_TAGS}
            if any(k in t for k in ('amenity', 'office', 'shop', 'tourism', 'healthcare', 'craft')) or t.get('railway') == 'station':
                pois.append({'id': o.id, 'lon': round(lon, 6), 'lat': round(lat, 6), 'tags': t})
        elif o.is_area():
            t = {k: v for k, v in o.tags if k in KEEP_TAGS}
            if 'building' in t and not any(k in t for k in ('landuse', 'amenity', 'aeroway', 'military')):
                continue  # buildings themselves come from osm_index.db
            rings = []
            ok = True
            for outer in o.outer_rings():
                c = [(round(n.lon, 6), round(n.lat, 6)) for n in outer if n.location.valid()]
                if len(c) < 4 or len(c) != len(outer):
                    ok = False; break
                rings.append(c)
            if not ok or not rings:
                continue
            xs = [p[0] for r in rings for p in r]; ys = [p[1] for r in rings for p in r]
            if max(xs) < X0 or min(xs) > X1 or max(ys) < Y0 or min(ys) > Y1:
                continue
            polys.append({'id': ('w' if o.from_way() else 'r') + str(o.orig_id()), 'tags': t, 'rings': rings})
    with gzip.open(OUT, 'wt') as f:
        json.dump({'pbf': os.path.basename(PBF), 'pbf_mtime': os.path.getmtime(PBF), 'bbox': [X0, Y0, X1, Y1],
                   'polygons': polys, 'pois': pois}, f)
    print(json.dumps({'polygons': len(polys), 'pois': len(pois), 'seconds': round(time.time() - t0, 1)}))


if __name__ == '__main__':
    sys.exit(main())
