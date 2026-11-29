#!/usr/bin/env python3
"""Second pass for zones the first pass missed: Photon with simplified names (landmark words removed)."""
import json, re, time, urllib.parse, urllib.request, csv, os
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), '..', '..', '..')))
import urbanos_paths as UP  # noqa: E402  (URBANOS_DATA + repo-relative paths, see data-pipeline/README.md)
ROOT = UP.data('estimated', 'traffic-v1'); CACHE = os.path.join(ROOT, 'cache', 'zone_geocode.json')
c = json.load(open(CACHE))
Z = {r['zone_no']: r for r in csv.DictReader(open(UP.data('raw', 'traffic-p10', 'csv', 'cmp2024_zone_population_employment_2024.csv')))}
def photon(s):
    url = 'https://photon.komoot.io/api/?' + urllib.parse.urlencode({'q': s, 'limit': 1, 'bbox': '73.30,18.15,74.60,19.05', 'lat': 18.52, 'lon': 73.86})
    req = urllib.request.Request(url, headers={'User-Agent': UP.GEOCODE_UA})
    with urllib.request.urlopen(req, timeout=20) as r: return json.load(r).get('features', [])
STOP = r'\b(School|Hospital|Temple|Company|Plant|Press|Prison|Pumping Station|Water Works|Stadium|Institute|Memorial|College|Udyan|Gaon|Park|Colony|Chaal|Late|Dr\.|General|High|Women\'s|Education|Infotech|Industrial|Hotmix|Plateau|Upper)\b'
t0 = time.time()
for z, v in sorted(c.items(), key=lambda x: int(x[0])):
    if v.get('lon') is not None or time.time() - t0 > 100: continue
    name = re.sub(r'\(.*?\)', '', Z[z]['zone_name']).strip()
    tries = [name + ', Pune', re.sub(r'\s+', ' ', re.sub(STOP, '', name)).strip(' -,') + ', Pune'] + [p.strip() + ', Pune' for p in re.split(r'[-,]', name) if len(p.strip()) > 3]
    for s in dict.fromkeys(tries):
        try: f = photon(s)
        except Exception as e: print('err', z, e); f = []
        time.sleep(0.6)
        if f:
            g = f[0]; c[z] = {'lon': g['geometry']['coordinates'][0], 'lat': g['geometry']['coordinates'][1], 'query': s, 'geocoder': 'photon-pass2', 'display': ', '.join(str(g['properties'].get(k, '')) for k in ('name', 'district', 'city')), 'type': g['properties'].get('osm_value')}; break
    json.dump(c, open(CACHE, 'w'), indent=0)
print('missing', sum(1 for v in c.values() if v.get('lon') is None))
