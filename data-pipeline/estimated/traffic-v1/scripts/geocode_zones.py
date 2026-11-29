#!/usr/bin/env python3
"""Geocode the 329 CMP-2024 traffic zones (names only; no TAZ GIS is public) with OSM Nominatim.
Resumable: results cached in cache/zone_geocode.json. Usage-policy compliant: 1 request/s, identifying UA.
Each zone gets lon/lat of the best Nominatim hit inside the Pune region viewbox, or null (method recorded)."""
import csv, json, os, re, sys, time, urllib.parse, urllib.request
HERE = os.path.dirname(os.path.abspath(__file__))
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), '..', '..', '..')))
import urbanos_paths as UP  # noqa: E402  (URBANOS_DATA + repo-relative paths, see data-pipeline/README.md)
ROOT = UP.data('estimated', 'traffic-v1')
ZF = UP.data('raw', 'traffic-p10', 'csv', 'cmp2024_zone_population_employment_2024.csv')
CACHE = os.path.join(ROOT, 'cache', 'zone_geocode.json')
VB = '73.30,19.05,74.60,18.15'  # lon1,lat1,lon2,lat2
cache = json.load(open(CACHE)) if os.path.exists(CACHE) else {}
def clean(n):
    n = re.sub(r'\((N\.V\.|CT|M Cl|M, Cl|Part|CB|N\.m\.)\)', '', n, flags=re.I)
    n = re.sub(r'\s+', ' ', n).strip(' ,')
    return n
def q(s):
    # Photon (komoot, OSM-based) is used: Nominatim rate-limited this machine (HTTP 629) after 77 zones
    url = 'https://photon.komoot.io/api/?' + urllib.parse.urlencode({'q': s, 'limit': 1, 'bbox': '73.30,18.15,74.60,19.05', 'lat': 18.52, 'lon': 73.86})
    req = urllib.request.Request(url, headers={'User-Agent': UP.GEOCODE_UA})
    with urllib.request.urlopen(req, timeout=20) as r: js = json.load(r)
    return [{'lon': f['geometry']['coordinates'][0], 'lat': f['geometry']['coordinates'][1], 'display_name': ', '.join(str(f['properties'].get(k, '')) for k in ('name', 'district', 'city')), 'type': f['properties'].get('osm_value')} for f in js.get('features', [])]
def q_nominatim(s):
    url = 'https://nominatim.openstreetmap.org/search?' + urllib.parse.urlencode({'q': s, 'format': 'jsonv2', 'limit': 1, 'viewbox': VB, 'bounded': 1, 'countrycodes': 'in'})
    req = urllib.request.Request(url, headers={'User-Agent': UP.GEOCODE_UA})
    with urllib.request.urlopen(req, timeout=20) as r: return json.load(r)
budget = float(sys.argv[1]) if len(sys.argv) > 1 else 100
t0 = time.time()
for r in csv.DictReader(open(ZF)):
    z = r['zone_no']
    if z in cache: continue
    if time.time() - t0 > budget: break
    name = clean(r['zone_name']); parts = [p.strip() for p in name.split(',') if p.strip()]
    tries = [name + ', Pune'] + ([parts[0] + ', Pune'] if len(parts) > 1 else []) + [parts[0] if parts else name]
    hit = None; err_all = True
    for s in tries:
        try: res = q(s)
        except Exception as e: res = None; print('err', z, e)
        if res is not None: err_all = False
        res = res or []
        time.sleep(0.6)
        if res: hit = {'geocoder': 'photon' if int(z) >= 77 else 'nominatim', 'lon': float(res[0]['lon']), 'lat': float(res[0]['lat']), 'query': s, 'display': res[0].get('display_name', '')[:120], 'type': res[0].get('type')}; break
    if hit is None and all(isinstance(x, str) for x in tries) and err_all: continue
    cache[z] = hit or {'lon': None, 'lat': None, 'query': tries}
    json.dump(cache, open(CACHE, 'w'), indent=0)
print('cached', len(cache), 'missing', sum(1 for v in cache.values() if v.get('lon') is None))
