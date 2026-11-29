#!/usr/bin/env python3
"""
UrbanOS / VirtualPlanner — ESTIMATED city-wide traffic, v1 (project-level, not for decisions).

Builds, for every drivable OSM way in the PMC/PCMC domain, an estimated 2026 weekday volume by hour (00-23) x
direction (forward / backward along the OSM way) x class (2W, car, auto, bus, LCV, HCV, cycle), from:
  road type (OSM highway) + lanes + activity density (CMP-2024 zone population + employment, kernel-smoothed)
  + distance to the old-city CBD + a river-bridge term,
with the few parameters fitted (log-linear least squares with priors) to real Pune counts used as ANCHORS
(calibration split) and checked on held-out counts (hold-out split). Every value is labelled `estimated`.

Pure Python (no numpy). Run:  python3 scripts/build_estimated_traffic.py
Inputs (read-only):
  <repo>/backend/data/osm/osm_index.db (or $OSM_INDEX)                    OSM ways (Geofabrik western-zone, 2026-11-02)
  $URBANOS_DATA/raw/traffic-p10/csv/*.csv                 official counts (DPR 2021, CMP 2018/2024, SK DPR 2022)
  $URBANOS_DATA/raw/traffic-p10/csv/cmp2024_zone_population_employment_2024.csv
  cache/zone_geocode.json                                                 zone points (scripts/geocode_zones*.py)
  $URBANOS_DATA/derived/pmc_admin_wards_2017, pmc_rivers   ward and river polygons
  <repo>/backend/data/diurnal/pune_hourly_profile_v1.json  project hourly profile
Outputs: see README.md (all in this folder).
"""
from __future__ import annotations

import csv, gzip, hashlib, json, math, os, re, sqlite3, statistics as st, sys

HERE = os.path.dirname(os.path.abspath(__file__))
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), '..', '..', '..')))
import urbanos_paths as UP  # noqa: E402  (URBANOS_DATA + repo-relative paths, see data-pipeline/README.md)
ROOT = UP.data('estimated', 'traffic-v1')
RAW = UP.data('raw', 'traffic-p10', 'csv')
DER = UP.data('derived')
OSM_DB = UP.OSM_INDEX
PROFILE = UP.HOURLY_PROFILE
OUT = ROOT
VERSION = 'pune_estimated_traffic_v1'
LABEL = 'estimated (project-level, not for decisions)'
BASE_YEAR = 2026
GROWTH = 0.045            # per year, all classes (user instruction: ~4-5%/yr; CMP-2024 Table 2-24 factors imply 4-5%/yr)
CBD = (73.8567, 18.5196)  # Shaniwar Wada / old city
DOMAIN = (73.68, 74.06, 18.40, 18.72)   # lon min, lon max, lat min, lat max: PMC (incl. merged villages) + PCMC + fringe
KM_LAT = 111.32
KM_LON = 111.32 * math.cos(math.radians(18.55))
CLASSES = ['2W', 'car', 'auto', 'bus', 'LCV', 'HCV', 'cycle']
BHIDE_CLOSED_FROM = '2026-11-17T23:00:00+05:30'

def km(a, b):
    return math.hypot((a[0] - b[0]) * KM_LON, (a[1] - b[1]) * KM_LAT)

# ---------------------------------------------------------------- hourly profile (project file)
PROF = json.load(open(PROFILE))
BASE = [h['share'] for h in PROF['weekday']['hours']]
SHARE16 = sum(BASE[6:22])          # share of the day in 06:00-22:00 (16-h counts)
GROW = lambda year: (1 + GROWTH) ** (BASE_YEAR - year)

# ---------------------------------------------------------------- road groups, lanes (same rules as the app importer)
GROUP = {'motorway': 'trunk', 'trunk': 'trunk', 'primary': 'primary', 'secondary': 'secondary', 'tertiary': 'tertiary',
         'unclassified': 'unclassified', 'road': 'unclassified', 'residential': 'residential', 'living_street': 'living_street', 'service': 'service'}
DRIVABLE = set(GROUP) | {k + '_link' for k in ('motorway', 'trunk', 'primary', 'secondary', 'tertiary')}
APP_CLASS = {'trunk': 'highway', 'primary': 'arterial', 'secondary': 'arterial', 'tertiary': 'collector', 'unclassified': 'local',
             'residential': 'local', 'living_street': 'local', 'service': 'local'}
# Prior daily two-way motor vehicles (2026) for a cross-section with REF_LANES lanes at reference activity and 5 km from the
# CBD. ASSUMPTIONS (order of magnitude from the Pune counts below and Indian practice); the fit replaces the ones with anchors.
PRIOR_DAILY = {'trunk': 90000, 'primary': 60000, 'secondary': 35000, 'tertiary': 15000, 'unclassified': 6000,
               'residential': 1500, 'living_street': 500, 'service': 400}
REF_LANES = {'trunk': 4, 'primary': 4, 'secondary': 2, 'tertiary': 2, 'unclassified': 2, 'residential': 2, 'living_street': 2, 'service': 2}
LINK_FACTOR = 0.25   # a *_link ramp carries this share of its parent class's estimate (assumption)
FITTED_GROUPS = ['trunk', 'primary', 'secondary', 'tertiary']
# Share of a road's estimated flow that a study area takes as EDGE (through) traffic. The app's study areas hold no land
# use in central Pune, so every edge vehicle is driven across the area; at the full estimate the app's 2 km areas carried
# 1.9x the calibration targets (run est1). Fitted on the app's 6 CALIBRATION crossings only (grid search on mean GEH at
# the counted hour, estimated-2026 basis): 0.51. Hold-out crossings were not used. docs/urbanos/TRAFFIC_ESTIMATED_P10.md §4.
AREA_EDGE_SCALE = 0.51

def app_lanes(T: dict) -> tuple[int, bool]:
    """Total lanes and one-way, exactly as the app's OSM importer (EditingEngine.ts) derives laneCount / isOneWay."""
    hw = T.get('highway', '')
    one = T.get('oneway') in ('yes', '1', '-1') or hw in ('motorway', 'motorway_link') or (T.get('junction') in ('roundabout', 'circular') and T.get('oneway') != 'no')
    def num(k):
        try: return int(str(T.get(k)).split(';')[0])
        except Exception: return None
        
    tl, tf, tb = num('lanes'), num('lanes:forward'), num('lanes:backward')
    if one:
        a = tf if tf is not None else tl if tl is not None else 3 if hw in ('motorway', 'trunk') else 1 if hw.endswith('_link') or hw == 'service' else 2
        return max(1, a), True
    if tf is not None and tb is not None: a, b = tf, tb
    elif tf is not None: a, b = tf, (max(1, tl - tf) if tl is not None else tf)
    elif tb is not None: b, a = tb, (max(1, tl - tb) if tl is not None else tb)
    elif tl is not None: a, b = (1, 1) if tl == 1 else (math.ceil(tl / 2), tl // 2)
    elif hw in ('motorway', 'trunk'): a, b = 2, 2
    else: a, b = 1, 1
    return max(1, a + b), False

# ---------------------------------------------------------------- polygons
def pip(pt, ring):
    x, y = pt; inside = False; n = len(ring)
    for i in range(n):
        x1, y1 = ring[i][:2]; x2, y2 = ring[(i + 1) % n][:2]
        if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / (y2 - y1 + 1e-15) + x1: inside = not inside
    return inside
def load_polys(path, namekey):
    out = []
    for f in json.load(open(path))['features']:
        g = f['geometry']; polys = [g['coordinates']] if g['type'] == 'Polygon' else g['coordinates']
        for p in polys:
            ring = p[0]; xs = [c[0] for c in ring]; ys = [c[1] for c in ring]
            out.append({'name': f['properties'].get(namekey) or '', 'ring': ring, 'bb': (min(xs), max(xs), min(ys), max(ys))})
    return out
def which(pt, polys):
    for p in polys:
        b = p['bb']
        if b[0] <= pt[0] <= b[1] and b[2] <= pt[1] <= b[3] and pip(pt, p['ring']): return p['name']
    return None
WARDS = load_polys(f'{DER}/pmc_admin_wards_2017/2026-11-13/pmc_admin_wards_2017.geojson', 'name')
RIVERS = load_polys(f'{DER}/pmc_rivers/2026-11-13/pmc_rivers.geojson', 'REMARK')

# ---------------------------------------------------------------- zones: population + employment 2024 -> points
def zones():
    geo = json.load(open(os.path.join(ROOT, 'cache', 'zone_geocode.json')))
    rows = list(csv.DictReader(open(f'{RAW}/cmp2024_zone_population_employment_2024.csv')))
    pts = {}
    for r in rows:
        z = int(r['zone_no']); g = geo.get(str(z)) or {}
        ok = g.get('lon') is not None
        # PMC/PCMC zones (1-208) geocoded more than 22 km from the CBD hit a same-named village elsewhere: rejected
        if ok and z <= 208 and km((g['lon'], g['lat']), CBD) > 22: ok = False
        pts[z] = {'zone_no': z, 'zone_name': r['zone_name'], 'population_2024': int(r['population_2024'] or 0), 'employment_2024': int(r['employment_2024'] or 0),
                  'lon': g['lon'] if ok else None, 'lat': g['lat'] if ok else None,
                  'locate_method': (f"geocoded ({g.get('geocoder', 'nominatim')}: {g.get('query')})" if ok else None)}
    # Zones are numbered by area (CMP practice; consecutive numbers are neighbours, INFERRED from the names): a PMC/PCMC zone
    # that could not be located takes the mean point of the nearest located lower- and higher-numbered zones
    located = sorted(z for z, p in pts.items() if p['lon'] is not None)
    for z, p in pts.items():
        if p['lon'] is not None: continue
        if z > 208: p['locate_method'] = 'not located (rural PMR zone outside the domain): left out of the density'; continue
        lo = max([x for x in located if x < z and x <= 208], default=None); hi = min([x for x in located if x > z and x <= 208], default=None)
        nb = [pts[x] for x in (lo, hi) if x is not None]
        p['lon'] = sum(n['lon'] for n in nb) / len(nb); p['lat'] = sum(n['lat'] for n in nb) / len(nb)
        p['locate_method'] = f'interpolated between zones {lo} and {hi} (not geocoded; estimated)'
    for p in pts.values():
        p['pmc_admin_ward_2017'] = which((p['lon'], p['lat']), WARDS) if p['lon'] is not None else None
        p['dist_cbd_km'] = round(km((p['lon'], p['lat']), CBD), 2) if p['lon'] is not None else None
    return pts
ZONES = zones()

# ---------------------------------------------------------------- activity grid: (pop + emp) per km^2, Gaussian kernel
GRID = {'minLon': 73.60, 'minLat': 18.35, 'step': 0.005, 'nx': 110, 'ny': 90, 'sigmaKm': 1.5}
def build_grid():
    zs = [p for p in ZONES.values() if p['lon'] is not None]
    s2 = GRID['sigmaKm'] ** 2; norm = 1 / (2 * math.pi * s2)
    vals = []
    for j in range(GRID['ny']):
        lat = GRID['minLat'] + (j + 0.5) * GRID['step']
        for i in range(GRID['nx']):
            lon = GRID['minLon'] + (i + 0.5) * GRID['step']
            a = 0.0
            for z in zs:
                dx = (z['lon'] - lon) * KM_LON; dy = (z['lat'] - lat) * KM_LAT; d2 = dx * dx + dy * dy
                if d2 < 36 * s2: a += (z['population_2024'] + z['employment_2024']) * norm * math.exp(-d2 / (2 * s2))
            vals.append(int(round(a)))
    GRID['values'] = vals
    return GRID
def activity(lon, lat):
    i = int((lon - GRID['minLon']) / GRID['step']); j = int((lat - GRID['minLat']) / GRID['step'])
    if 0 <= i < GRID['nx'] and 0 <= j < GRID['ny']: return GRID['values'][j * GRID['nx'] + i]
    return 0

# ---------------------------------------------------------------- ways
def load_ways():
    c = sqlite3.connect(f'file:{OSM_DB}?mode=ro', uri=True)
    out = []
    q = ("select w.id, w.tags, w.geometry from ways w join ways_rtree r on r.id = w.id "
         "where r.max_lon > ? and r.min_lon < ? and r.max_lat > ? and r.min_lat < ?")
    for wid, t, g in c.execute(q, (DOMAIN[0], DOMAIN[1], DOMAIN[2], DOMAIN[3])):
        T = json.loads(t); hw = T.get('highway')
        if hw not in DRIVABLE or T.get('area') == 'yes': continue
        if hw == 'service' and T.get('service') in ('parking_aisle', 'drive-through'): continue
        G = [p[:2] for p in json.loads(g)]
        if len(G) < 2: continue
        mid = G[len(G) // 2] if len(G) % 2 else [(G[len(G) // 2 - 1][0] + G[len(G) // 2][0]) / 2, (G[len(G) // 2 - 1][1] + G[len(G) // 2][1]) / 2]
        if not (DOMAIN[0] <= mid[0] <= DOMAIN[1] and DOMAIN[2] <= mid[1] <= DOMAIN[3]): continue
        lanes, one = app_lanes(T)
        L = sum(km(G[k], G[k + 1]) for k in range(len(G) - 1)) * 1000
        link = hw.endswith('_link'); grp = GROUP[hw[:-5] if link else hw]
        # a river bridge: an OSM bridge with its midpoint or any vertex inside a PMC river polygon (PCMC rivers are not in the file)
        river = bool(T.get('bridge')) and (which(mid, RIVERS) is not None or any(which(p, RIVERS) for p in G))
        out.append({'id': wid, 'name': T.get('name') or '', 'ref': T.get('ref') or '', 'highway': hw, 'group': grp, 'link': link, 'lanes': lanes, 'oneway': one,
                    'oneway_reverse': T.get('oneway') == '-1', 'bridge': bool(T.get('bridge')), 'river_bridge': bool(river), 'access': T.get('access') or '',
                    'geom': G, 'mid': mid, 'length_m': L, 'first': G[0], 'last': G[-1]})
    return out

def features(w):
    """x = [group one-hot..., ln(lanes_xsec / ref), ln(activity / A_REF), dist_cbd_km - 5, river_bridge]"""
    lanes_x = w['lanes'] * (2 if w['oneway'] else 1)
    a = max(activity(*w['mid']), 500)
    return {'group': w['group'], 'ln_lanes': math.log(lanes_x / REF_LANES[w['group']]), 'ln_act': math.log(a / A_REF),
            'dist': km(w['mid'], CBD) - 5.0, 'river': 1.0 if w['river_bridge'] else 0.0}

PARAM_NAMES = ['mu_' + g for g in FITTED_GROUPS] + ['b_lanes', 'b_act', 'b_dist', 'b_river']
PRIOR = {**{'mu_' + g: math.log(PRIOR_DAILY[g]) for g in FITTED_GROUPS}, 'b_lanes': 0.6, 'b_act': 0.25, 'b_dist': -0.02, 'b_river': 0.3}
PRIOR_SD = {**{'mu_' + g: 0.7 for g in FITTED_GROUPS}, 'b_lanes': 0.3, 'b_act': 0.2, 'b_dist': 0.03, 'b_river': 0.4}

def ln_xsec(f, th):
    mu = th.get('mu_' + f['group'], math.log(PRIOR_DAILY[f['group']]))
    return mu + th['b_lanes'] * f['ln_lanes'] + th['b_act'] * f['ln_act'] + th['b_dist'] * f['dist'] + th['b_river'] * f['river']

def way_daily(w, th):
    """Daily motor vehicles 2026 on this way (one-way: its one direction; two-way: both)."""
    v = math.exp(ln_xsec(features(w), th))
    if w['link']: v *= LINK_FACTOR
    return v * (0.5 if w['oneway'] else 1.0)

# ---------------------------------------------------------------- anchors (real counts) -> 2026 daily motor vehicles
def anchors_def():
    dpr = {r['site_id']: r for r in csv.DictReader(open(f'{RAW}/dpr2021_counts_screenline_cordon_midblock_tmc.csv'))}
    c18 = {}
    for r in csv.DictReader(open(f'{RAW}/cmp2018_observed_counts_via_swargate_katraj_dpr.csv')):
        m = re.search(r'\((SL ?\d+|L\d+)\)', r['site']); c18[r['site']] = r
    def c18v(sub):
        for k, r in c18.items():
            if sub.lower() in k.lower(): return int(r['vehicles']), k
        raise KeyError(sub)
    A = []
    def dpr16(sid):
        r = dpr[sid]; tot = int(r['total_vehicles_16or24h']); nmt = int(r['c_NMT'] or 0); hrs = int(r['survey_hours'])
        motor = tot - nmt
        daily = motor / SHARE16 if hrs == 16 else motor
        return {'raw': tot, 'raw_unit': f'vehicles, {hrs} h (06-22)' if hrs == 16 else 'vehicles, 24 h', 'year': 2021,
                'daily_2026': daily * GROW(2021), 'basis': f'DPR Metro Ph-2 (UMTC, Nov-Dec 2021) {sid}: {tot} veh/{hrs} h, minus NMT {nmt}' + (f', / {SHARE16:.3f} (16-h share of the day, project profile)' if hrs == 16 else '') + f', x {GROW(2021):.3f} (4.5%/yr to 2026)',
                'class_counts': {k: int(r[f'c_{k}'] or 0) for k in ('2W', '4W', '3W', 'Bus', 'Goods', 'NMT', 'Others')}}
    def cmp18(sub, nmt_share=0.02):
        v, k = c18v(sub); motor = v * (1 - nmt_share)
        return {'raw': v, 'raw_unit': 'vehicles, 16 h (06-22)', 'year': 2018, 'daily_2026': motor / SHARE16 * GROW(2018),
                'basis': f'CMP 2018 observed (via Swargate-Katraj DPR 2022 Table 31/32) "{k}": {v} veh/16 h, x {1 - nmt_share:.2f} motorised (assumed), / {SHARE16:.3f}, x {GROW(2018):.3f}'}
    sk = list(csv.DictReader(open(f'{RAW}/swargate_katraj_dpr2022_corridor_peak_hour_counts.csv')))
    def skpeak(sites):
        vals = []
        for s in sites:
            v = [int(r['count']) for r in sk if r['site_id'] == s and r['unit'] == 'Vehicles']
            vals.append(max(v))
        pk = st.median(vals); daily = pk / max(BASE)
        return {'raw': pk, 'raw_unit': 'vehicles in the peak hour (median of mid-blocks ' + ', '.join(sites) + ')', 'year': 2022,
                'daily_2026': daily * GROW(2022), 'basis': f'Swargate-Katraj DPR 2022 peak-hour TVC (survey date not stated): median peak {pk} veh/h / {max(BASE):.4f} (project profile peak share) x {GROW(2022):.3f}'}
    W = lambda *ids: {'parts': [[i] for i in ids]}            # each id its own carriageway: sum
    P = lambda *parts: {'parts': [list(p) for p in parts]}    # parts summed, ways in a part: median
    R = lambda pat, lon, lat, r, hw=None: {'road': {'pattern': pat, 'near': [lon, lat], 'radius_km': r, 'highway': hw}}
    # --- river crossings (PMC screen line); ids from the OSM index (names on the ways)
    A += [
        dict(id='SL15_mhatre', name='Mhatre Bridge (Raveendra Mhatre Bridge)', kind='river', **dpr16('SL_15'), **P((206412007, 61717182, 211087139, 211087117))),
        dict(id='SL16_sambhaji', name='Sambhaji Bridge (Lakdi Pul)', kind='river', **dpr16('SL_16'), **P((207872405, 53088328))),
        dict(id='SL17_shinde', name='Maharshi Vitthal Ramji Shinde Bridge', kind='river', **dpr16('SL_17'), **P((216506273, 23028078))),
        dict(id='SL18_shivaji', name='Shivaji Bridge (Nava Pul)', kind='river', **dpr16('SL_18'), **W(22841323)),
        dict(id='SL19_rajaram', name='Chhatrapati Rajaram Maharaj Bridge', kind='river', **dpr16('SL_19'), **P((227095238, 61717166))),
        dict(id='SL21_mundhwa', name='Mundhwa (Magarpatta) river bridge', kind='river', **dpr16('SL_21'), **W(116839303)),
        dict(id='SL22_agakhan', name='HH Aga Khan Bridge', kind='river', **dpr16('SL_22'), **P((25955611, 127048454))),
        dict(id='SL23_harris', name='Harris Bridge + New Harris Bridge', kind='river', **dpr16('SL_23'), **P((210757924, 815894884, 125858140), (1271725041, 812626924, 812614247, 812635519))),
        dict(id='SL29_rajivgandhi', name='Rajiv Gandhi Bridge (Aundh-Ravet BRTS)', kind='river', **dpr16('SL_29'), **P((42557240, 232745957))),
        dict(id='C18_smjoshi', name='S. M. Joshi Bridge', kind='river', **cmp18('SM Joshi Bridge'), **W(23016237)),
        dict(id='C18_chavan', name='Chavan Bridge (Shivaram Mhatre Road)', kind='river', **cmp18('Chavan Bridge'), **P((23016238, 1308739833))),
        dict(id='C18_bhide', name='Baba Bhide Bridge (count before the 2026-11-17 closure)', kind='river', **cmp18('Baba Bhide'), **W(53759174)),
        dict(id='C18_pmcbhavan', name='PMC Bhavan Bridge (= Jayantrao Tilak Bridge, mapping inferred)', kind='river', **cmp18('PMC Bhavan'), **P((53759316, 238567511))),
        dict(id='C18_dengale', name='Dengale Bridge', kind='river', **cmp18('Dengale'), **W(216506270)),
        dict(id='C18_sangam1', name='Sangam Bridge 1 (old Sangam Bridge)', kind='river', **cmp18('Sangam Bridge 1'), **W(23028035)),
        dict(id='C18_sangam2', name='Sangam Bridge 2 (New Sangam Bridge)', kind='river', **cmp18('Sangam Bridge 2'), **P((206994688, 206994689, 23028040))),
    ]
    yer = dpr16('SL_25'); yer2 = dpr16('SL_26')
    A.append(dict(id='SL25_26_yerwada', name='Yerwada Bridges 1 + 2 (Babasaheb Ambedkar + Tarkeswar)', kind='river', raw=yer['raw'] + yer2['raw'], raw_unit=yer['raw_unit'], year=2021,
                  daily_2026=yer['daily_2026'] + yer2['daily_2026'], basis=yer['basis'] + ' + SL_26 likewise', **W(207164102, 207164104, 126349346)))
    # --- rail crossings
    A += [
        dict(id='SL08_firodia', name='H. K. Firodia Bridge / Sancheti ROB', kind='rail', **dpr16('SL_08'), **W(229970355, 661187165, 380347398)),
        dict(id='SL10_ghorpadi', name='Ghorpadi Road level crossing', kind='rail', **dpr16('SL_10'), **R(r'^Ghorpadi Road$', 73.893, 18.525, 0.4)),
        dict(id='SL11_btkawade', name='B. T. Kawade Road ROB', kind='rail', **dpr16('SL_11'), **R(r'Kawade', 73.907, 18.515, 0.6)),
        dict(id='SL12_solapur', name='Solapur Road ROB (Kirloskar)', kind='rail', **dpr16('SL_12'), **R(r'^Solapur Road$', 73.879, 18.507, 0.5)),
        dict(id='SL20_koregaonpark', name='Koregaon Park Road ROB (North Main Road)', kind='rail', **dpr16('SL_20'), **R(r'^North Main Road$', 73.886, 18.539, 0.35)),
        dict(id='SL05_bhaupatil', name='Bhau Patil Road', kind='rail', **dpr16('SL_05'), **R(r'Bhau Patil', 73.832, 18.570, 0.5)),
        dict(id='SL07_kbjoshi', name='K. B. Joshi Path', kind='rail', **dpr16('SL_07'), **R(r'K\. B\. Joshi', 73.848, 18.535, 0.6)),
        dict(id='C18_bundgarden', name='Bund Garden Road ROB', kind='rail', **cmp18('Bund Garden Road'), **R(r'^Bund Garden Road$', 73.8796, 18.5347, 0.35)),
    ]
    # --- arterial mid-blocks and cordon roads
    A += [
        dict(id='SL14_westernbypass', name='Western Bypass (NH48) at Warje', kind='arterial', **dpr16('SL_14'), **R(r'Katraj - Dehu Road Bypass', 73.800, 18.4845, 0.4)),
        dict(id='MB01_pashan', name='Pashan Road', kind='arterial', **dpr16('MB_01'), **R(r'^Pashan', 73.800, 18.537, 1.2)),
        dict(id='MB05_sbroad', name='Senapati Bapat Road', kind='arterial', **dpr16('MB_05'), **R(r'Senapati Bapat', 73.830, 18.530, 1.0)),
        dict(id='MB06_tilakroad', name='Lokmanya Tilak Road', kind='arterial', **dpr16('MB_06'), **R(r'Lokmanya Tilak Marg', 73.848, 18.509, 0.8)),
        dict(id='MB03_spine', name='Spine Road (PCMC)', kind='arterial', **dpr16('MB_03'), **R(r'^Spine Road$', 73.812, 18.663, 1.2)),
        dict(id='MB07_nashik', name='Pune-Nashik Road (PCMC)', kind='arterial', **dpr16('MB_07'), **R(r'Pune Nashik Road', 73.840, 18.620, 2.0)),
        dict(id='MB09_aundhravet', name='Aundh-Ravet BRTS Road', kind='arterial', **dpr16('MB_09'), **R(r'Aundh Ravet', 73.795, 18.585, 1.0)),
        dict(id='MB10_nigdibhosari', name='Nigdi-Bhosari Road', kind='arterial', **dpr16('MB_10'), **R(r'Nigdi Bhosari Road', 73.822, 18.642, 1.0)),
        dict(id='MB11_wakadbhosari', name='Wakad-Bhosari BRTS Road', kind='arterial', **dpr16('MB_11'), **R(r'Wakad - Bhosari BRTS', 73.796, 18.597, 1.2)),
        dict(id='MB12_mpbypass', name='Mumbai-Pune Bypass (NH48) at Wakad', kind='arterial', **dpr16('MB_12'), **R(r'Mumbai - Satara Highway', 73.756, 18.595, 1.5)),
        dict(id='C18_kumthekar', name='R. B. Kumthekar Road', kind='arterial', **cmp18('Kumthekar'), **R(r'Kumthekar', 73.849, 18.513, 0.7)),
        dict(id='C18_baner', name='Baner Road', kind='arterial', **cmp18('Baner Road'), **R(r'Gopal Hari Deshmukh Marg', 73.800, 18.555, 1.5)),
        dict(id='C18_kondhwa', name='Kondhwa Main Road', kind='arterial', **cmp18('Kondhwa Road'), **R(r'Kondhwa Main Road', 73.889, 18.470, 1.0)),
        dict(id='SK22_satara', name='Pune-Satara Road, Swargate-Katraj', kind='arterial', **skpeak(['MB 1', 'MB 8', 'MB 9', 'MB 10']), **R(r'^Satara Road$', 73.857, 18.475, 2.5)),
        dict(id='OC13_katrajsatara', name='Katraj-Satara Road (outer cordon)', kind='arterial', **dpr16('OC_13'), **R(r'NH60|Satara', 73.857, 18.430, 1.5, 'trunk')),
        dict(id='OC03_nagarwagholi', name='Nagar Road at Wagholi (outer cordon)', kind='arterial', **dpr16('OC_03'), **R(r'Nagar', 73.985, 18.580, 2.0, 'trunk')),
        dict(id='OC05_saswad', name='Saswad Road (outer cordon)', kind='arterial', **dpr16('OC_05'), **R(r'Saswad', 73.950, 18.470, 2.0)),
        dict(id='OC14_sus', name='Sus Road (outer cordon)', kind='arterial', **dpr16('OC_14'), **R(r'Sus', 73.760, 18.550, 1.5)),
        dict(id='OC08_nda', name='NDA Road (outer cordon)', kind='arterial', **dpr16('OC_08'), **R(r'NDA|Khadakwasla|Shivane', 73.780, 18.460, 2.0)),
        dict(id='OC09_mulshi', name='Paud / Mulshi Road near Bhugaon (outer cordon)', kind='arterial', **dpr16('OC_09'), **R(r'Paud|Mulshi|Pirangut', 73.745, 18.505, 2.0)),
    ]
    # --- news figures: CHECKS ONLY (never fitted, never anchored)
    checks = [
        dict(id='NEWS_sinhagad', name='Sinhagad Road (corridor, "over 1.5 lakh vehicles daily")', kind='check', raw=150000, raw_unit='vehicles/day (newspaper, corridor)', year=2025,
             daily_2026=150000 * GROW(2025), basis='Times of India, 2025-05-03 ("An estimated over 1.5 lakh vehicles travel on Sinhagad Road daily")', url='https://timesofindia.indiatimes.com/city/pune/one-wing-of-sinhagad-road-flyover-opened-to-traffic-on-may-1-eases-travel-time-for-many/articleshow/120833464.cms',
             **R(r'^Sinhagad Road', 73.820, 18.475, 2.0)),
        dict(id='NEWS_bajirao', name='Bajirao Road (+ Shivaji Road pair, "over 1 lakh vehicles every day")', kind='check', raw=100000, raw_unit='vehicles/day (newspaper, legislator quote)', year=2026,
             daily_2026=100000, basis='Indian Express, 2026-11-05 (MLA quote: "Over 1 lakh vehicles pass through the road every day")', url='https://indianexpress.com/article/cities/pune/pune-municipal-corporation-underground-road-tunnel-shaniwarwada-saras-baug-pune-traffic-10952387/',
             **R(r'^Bajirao Road$', 73.8538, 18.510, 0.6)),
    ]
    return A, checks

# Fixed split, decided before the fit. Sites of the p9 hold-out stay held out; p9 calibration sites stay in calibration;
# the rest: hold-out when the first hex digit of sha1(id) is 0-4 (about 31%).
P9_HOLDOUT = {'SL15_mhatre', 'SL16_sambhaji', 'SL25_26_yerwada', 'C18_pmcbhavan'}
P9_CALIB = {'SL18_shivaji', 'SL17_shinde', 'C18_sangam1', 'C18_sangam2', 'SL08_firodia', 'SL19_rajaram', 'C18_smjoshi'}
def split_of(aid):
    if aid in P9_HOLDOUT: return 'holdout'
    if aid in P9_CALIB: return 'calibration'
    return 'holdout' if hashlib.sha1(aid.encode()).hexdigest()[0] in '01234' else 'calibration'

def match_anchor(a, byid, ways):
    if 'parts' in a:
        parts = [[byid[i] for i in p if i in byid] for p in a['parts']]
        return [p for p in parts if p], 'osm ids'
    r = a['road']; rx = re.compile(r['pattern'], re.I)
    sel = [w for w in ways if w['group'] in ('trunk', 'primary', 'secondary', 'tertiary') and not w['link'] and (rx.search(w['name']) or rx.search(w.get('ref', '')))
           and km(w['mid'], r['near']) <= r['radius_km'] and (r.get('highway') is None or w['group'] == r['highway'])]
    return ([sel] if sel else []), f"name /{r['pattern']}/ within {r['radius_km']} km of {r['near']}"

def predict_anchor(a, th):
    """Two-way daily on the counted cross-section: sum over carriageways (parts) of the median way in each part; a named-road
    anchor (one part, many ways) compares with the median cross-section equivalent (one-way ways x 2)."""
    if 'parts' in a:
        return sum(st.median(way_daily(w, th) for w in p) for p in a['matched'])
    return st.median(way_daily(w, th) * (2 if w['oneway'] else 1) for w in a['matched'][0])

# ---------------------------------------------------------------- fit: Gauss-Newton on ln, priors as pseudo-observations
def solve(Am, b):
    n = len(b); M = [row[:] + [b[i]] for i, row in enumerate(Am)]
    for c in range(n):
        p = max(range(c, n), key=lambda r: abs(M[r][c])); M[c], M[p] = M[p], M[c]
        for r in range(n):
            if r != c and M[c][c]:
                f = M[r][c] / M[c][c]; M[r] = [x - f * y for x, y in zip(M[r], M[c])]
    return [M[i][n] / M[i][i] for i in range(n)]

def fit(cal):
    th = dict(PRIOR)
    for it in range(25):
        rows, ys, ws = [], [], []
        for a in cal:
            base = predict_anchor(a, th); r0 = math.log(a['daily_2026']) - math.log(base)
            g = []
            for k in PARAM_NAMES:  # numeric gradient of ln(prediction)
                t2 = dict(th); t2[k] += 1e-4; g.append((math.log(predict_anchor(a, t2)) - math.log(base)) / 1e-4)
            rows.append(g); ys.append(r0); ws.append(a.get('weight', 1.0))
        for j, k in enumerate(PARAM_NAMES):
            g = [0.0] * len(PARAM_NAMES); g[j] = 1.0
            rows.append(g); ys.append(PRIOR[k] - th[k]); ws.append((0.35 / PRIOR_SD[k]) ** 2)  # 0.35: assumed ln-sd of an anchor
        n = len(PARAM_NAMES)
        AtA = [[sum(ws[r] * rows[r][i] * rows[r][j] for r in range(len(rows))) for j in range(n)] for i in range(n)]
        Atb = [sum(ws[r] * rows[r][i] * ys[r] for r in range(len(rows))) for i in range(n)]
        d = solve(AtA, Atb)
        for k, v in zip(PARAM_NAMES, d): th[k] += v
        if max(abs(v) for v in d) < 1e-5: break
    return th

# ---------------------------------------------------------------- class mix and hourly / directional shapes
def class_shares():
    dpr = list(csv.DictReader(open(f'{RAW}/dpr2021_counts_screenline_cordon_midblock_tmc.csv')))
    def mean_mix(rows):
        acc = {k: 0.0 for k in ('2W', '4W', '3W', 'Bus', 'Goods', 'NMT', 'Others')}
        for r in rows:
            tot = sum(float(r[f'c_{k}'] or 0) for k in acc)
            for k in acc: acc[k] += float(r[f'c_{k}'] or 0) / tot / len(rows)
        return acc
    urban = [r for r in dpr if r['site_id'].startswith(('SL_', 'MB_')) and r['site_id'] not in ('SL_01', 'SL_02', 'SL_14', 'MB_12') and r['c_2W']]
    edge = [r for r in dpr if r['site_id'] in ('SL_14', 'MB_12', 'OC_13', 'OC_03', 'OC_04', 'OC_11', 'OC_01') and r['c_2W']]
    u, e = mean_mix(urban), mean_mix(edge)
    def to7(m, lcv_of_goods):
        g = m['Goods'] + m['Others']
        return {'2W': m['2W'], 'car': m['4W'], 'auto': m['3W'], 'bus': m['Bus'], 'LCV': g * lcv_of_goods, 'HCV': g * (1 - lcv_of_goods), 'cycle': m['NMT']}
    arterial = to7(u, 0.75); trunk = to7(e, 0.45)
    collector = dict(arterial); collector['2W'] += 0.03; collector['car'] -= 0.02; collector['bus'] *= 0.5; collector['HCV'] *= 0.5
    local = {'2W': 0.70, 'car': 0.16, 'auto': 0.09, 'bus': 0.002, 'LCV': 0.02, 'HCV': 0.003, 'cycle': 0.025}
    def norm(d): s = sum(d.values()); return {k: round(v / s, 4) for k, v in d.items()}
    return {'trunk': norm(trunk), 'primary': norm(arterial), 'secondary': norm(arterial), 'tertiary': norm(collector),
            'unclassified': norm(collector), 'residential': norm(local), 'living_street': norm(local), 'service': norm(local),
            '_basis': {'arterial': f'mean class shares of {len(urban)} DPR-2021 urban screen-line / mid-block counts (PMC+PCMC)',
                       'trunk': f'mean of {len(edge)} DPR-2021 highway / cordon counts (Western Bypass, Mumbai-Pune Bypass, cordon points)',
                       'goods': 'DPR "Goods"+"Others" split LCV/HCV 75/25 in the city (heavy vehicles banned 07-22 Mon-Sat) and 45/55 on highways: ASSUMPTION',
                       'collector': 'arterial mix +3 pp 2W, -2 pp car, half the bus and HCV share: ASSUMPTION',
                       'local': 'ASSUMPTION (no Pune count on residential streets found)'}}

def class_profiles():
    base = BASE; mx = max(base)
    def norm(v): s = sum(v); return [x / s for x in v]
    bus = norm([max(0.002, b) ** 0.5 if 5 <= h <= 22 else 0.002 for h, b in enumerate(base)])
    lcv = norm([b ** 0.7 for b in base])
    # Pune city (Feb 2025 order): multi-axle / >10-wheel vehicles barred 07:00-22:00 Mon-Sat, 6-10 wheel goods only 00-06 on
    # designated routes; PCMC: 08-11/12 and 16/17-22. Residual daytime HCV (exempt / essential / violations): ASSUMPTION 0.15 of night rate
    hcv_city = norm([1.0 if (h >= 23 or h <= 5) else 0.7 if h in (6, 22) else 0.15 for h in range(24)])
    hcv_trunk = norm([0.6 + 0.4 * b / mx for b in base])    # NH48 bypass is exempt from the city ban
    return {'2W': base, 'car': base, 'auto': base, 'cycle': base, 'bus': bus, 'LCV': lcv, 'HCV_city': hcv_city, 'HCV_trunk': hcv_trunk}

DIR_DELTA = [0.0] * 24
for h in (7, 8, 9, 10, 11): DIR_DELTA[h] = 0.06      # inbound (toward the CBD) share = 0.5 + radiality x delta
for h in (17, 18, 19, 20, 21): DIR_DELTA[h] = -0.06
def radiality(w):
    """cos(angle) between the way's forward direction and the outward radial from the CBD, damped within 1 km of it."""
    a, b = w['first'], w['last']
    if w['oneway_reverse']: a, b = b, a
    dx, dy = (b[0] - a[0]) * KM_LON, (b[1] - a[1]) * KM_LAT; L = math.hypot(dx, dy)
    rx, ry = (w['mid'][0] - CBD[0]) * KM_LON, (w['mid'][1] - CBD[1]) * KM_LAT; R = math.hypot(rx, ry)
    if L < 1e-6 or R < 1e-6: return 0.0
    return (dx * rx + dy * ry) / (L * R) * min(1.0, R / 1.0)
def fwd_share(w, h):
    """Share of the two-way hourly volume travelling forward (OSM order) on a two-way way."""
    r = radiality(w)                # r > 0: forward is outbound
    inbound = 0.5 + abs(r) * DIR_DELTA[h]
    return (1 - inbound) if r > 0 else inbound if r < 0 else 0.5

# ---------------------------------------------------------------- main
def main():
    global A_REF
    build_grid()
    ways = load_ways(); byid = {w['id']: w for w in ways}
    acts = sorted(max(activity(*w['mid']), 500) for w in ways if w['group'] in ('primary', 'secondary') and w['mid'][0] < 73.95)
    A_REF = acts[len(acts) // 2]
    anchors, checks = anchors_def()
    for a in anchors + checks:
        a['matched'], a['match_method'] = match_anchor(a, byid, ways)
        a['split'] = 'check' if a['kind'] == 'check' else split_of(a['id'])
    unmatched = [a['id'] for a in anchors + checks if not a['matched']]
    anchors = [a for a in anchors if a['matched']]; checks = [a for a in checks if a['matched']]
    cal = [a for a in anchors if a['split'] == 'calibration']; hold = [a for a in anchors if a['split'] == 'holdout']
    th = fit(cal)

    # per-anchor results, prior vs fitted
    def res(a, t):
        p = predict_anchor(a, t); o = a['daily_2026']
        pk_o, pk_p = o * max(BASE), p * max(BASE)
        return p, p / o - 1, math.sqrt(2 * (pk_p - pk_o) ** 2 / (pk_p + pk_o))
    arows = []
    for a in anchors + checks:
        p0, e0, g0 = res(a, PRIOR); p1, e1, g1 = res(a, th)
        arows.append({'anchor_id': a['id'], 'name': a['name'], 'kind': a['kind'], 'split': a['split'], 'source_year': a['year'], 'raw_value': a['raw'], 'raw_unit': a['raw_unit'],
                      'target_daily_2026': round(a['daily_2026']), 'prior_model_daily': round(p0), 'fitted_model_daily': round(p1),
                      'prior_pct_err': round(100 * e0, 1), 'fitted_pct_err': round(100 * e1, 1), 'prior_peak_geh': round(g0, 1), 'fitted_peak_geh': round(g1, 1),
                      'osm_ways': ' '.join(str(w['id']) for p in a['matched'] for w in p), 'match_method': a['match_method'], 'basis': a['basis'], 'label': 'estimated' if a['kind'] == 'check' else 'measured (count) converted to 2026 daily: estimated'})
    def summary(sel, key_err, key_geh):
        if not sel: return None
        e = [abs(r[key_err]) for r in sel]; g = [r[key_geh] for r in sel]
        return {'n': len(sel), 'median_abs_pct_err': round(st.median(e), 1), 'within_25pct': sum(x <= 25 for x in e), 'peak_geh_lt5': sum(x < 5 for x in g),
                'peak_geh_lt10': sum(x < 10 for x in g), 'mean_peak_geh': round(st.mean(g), 1)}
    fitrep = {s: {'prior': summary([r for r in arows if r['split'] == s], 'prior_pct_err', 'prior_peak_geh'),
                  'fitted': summary([r for r in arows if r['split'] == s], 'fitted_pct_err', 'fitted_peak_geh')} for s in ('calibration', 'holdout', 'check')}

    # anchoring: the ways of CALIBRATION anchors are scaled to their count (target / fitted prediction); hold-out ways never
    anchor_factor = {}
    for a in cal:
        f = a['daily_2026'] / predict_anchor(a, th)
        for p in a['matched']:
            for w in p: anchor_factor[w['id']] = (round(f, 4), a['id'])

    shares = class_shares(); prof = class_profiles()
    # rules in force 2026-11-24: Z-Bridge two-wheelers only; Baba Bhide Bridge closed from 2026-11-17 23:00 IST
    ZB, BH = [53759030], [53759174]
    c18 = {r['site']: int(r['vehicles']) for r in csv.DictReader(open(f'{RAW}/cmp2018_observed_counts_via_swargate_katraj_dpr.csv'))}
    z_daily = c18['Kakasaheb Gadgil Bridge(Z Bridge) (SL23)'] * 0.98 / SHARE16 * GROW(2018)
    bh_way = byid.get(53759174); bh_daily = way_daily(bh_way, th) * anchor_factor.get(53759174, (1, ''))[0] if bh_way else 0
    bh_2w = bh_daily * shares['tertiary']['2W'] / (1 - shares['tertiary']['cycle'])
    REDIST = {53759030: 0.5 * bh_2w,                                        # Z-Bridge: half of Bhide's two-wheelers
              207872405: 0.5 * bh_2w * 0.5 + 0.6 * (bh_daily - bh_2w) * 0.5, 53088328: 0.5 * bh_2w * 0.5 + 0.6 * (bh_daily - bh_2w) * 0.5,   # Sambhaji (2 ways)
              216506273: 0.4 * (bh_daily - bh_2w) * 0.5, 23028078: 0.4 * (bh_daily - bh_2w) * 0.5}                                        # Shinde (2 ways)

    # ---- per-way table
    seg_path = os.path.join(OUT, 'segments.csv'); cols = ['osm_way_id', 'name', 'highway', 'group', 'app_road_class', 'lanes_total', 'oneway', 'length_m', 'mid_lon', 'mid_lat',
        'pmc_admin_ward_2017', 'nearest_zone_no', 'activity_per_km2', 'dist_cbd_km', 'river_bridge', 'status', 'daily_motor_2026', 'daily_all_incl_cycle_2026',
        'daily_fwd', 'daily_bwd', 'am_peak_0900_fwd', 'am_peak_0900_bwd', 'pm_peak_1900_fwd', 'pm_peak_1900_bwd',
        'share_2W', 'share_car', 'share_auto', 'share_bus', 'share_LCV', 'share_HCV', 'share_cycle', 'basis', 'label']
    zl = [z for z in ZONES.values() if z['lon'] is not None and z['zone_no'] <= 208]
    zcache = {}
    def nearest_zone(p):
        k = (round(p[0], 3), round(p[1], 3))
        if k not in zcache: zcache[k] = min(zl, key=lambda z: (z['lon'] - p[0]) ** 2 + (z['lat'] - p[1]) ** 2)['zone_no']
        return zcache[k]
    tot_rows = 0; major = []; per_way = {}
    with open(seg_path, 'w', newline='') as f:
        wr = csv.writer(f); wr.writerow(cols)
        for w in ways:
            sh = dict(shares[w['group']]); status = 'open'
            v = way_daily(w, th); basis = 'model'
            if w['id'] in anchor_factor: v *= anchor_factor[w['id']][0]; basis = f"anchored to {anchor_factor[w['id']][1]} (calibration count)"
            if w['id'] in ZB:
                v = z_daily; basis = 'anchored to CMP-2018 Z-Bridge count (two-wheelers only)'
                sh = {k: 0.0 for k in CLASSES}; sh['2W'] = 0.97; sh['cycle'] = 0.03; status = 'two-wheelers only (Pune Traffic Police note 17/11/2026)'
            if w['id'] in BH:
                v = 0.0; status = f'closed from {BHIDE_CLOSED_FROM} (Pune Traffic Police note 17/11/2026)'; basis = 'closed'
            if w['id'] in REDIST:
                v += REDIST[w['id']]; basis += f"; + {round(REDIST[w['id']])} veh/day moved from Baba Bhide Bridge (closed), ASSUMPTION"
            motor = v; cyc = sh['cycle']; allv = motor / (1 - cyc) if cyc < 1 else motor
            if w['oneway']:
                fwd = allv if not w['oneway_reverse'] else 0.0; bwd = allv - fwd
                fs = [1.0 if not w['oneway_reverse'] else 0.0] * 24
            else:
                fs = [fwd_share(w, h) for h in range(24)]
                fwd = sum(allv * BASE[h] * fs[h] for h in range(24)); bwd = allv - fwd
            mot = lambda h, d: motor * BASE[h] * (fs[h] if d == 'f' else 1 - fs[h])
            zn = nearest_zone(w['mid'])
            row = [w['id'], w['name'], w['highway'], w['group'], APP_CLASS[w['group']], w['lanes'], int(w['oneway']), round(w['length_m'], 1), round(w['mid'][0], 6), round(w['mid'][1], 6),
                   which(w['mid'], WARDS) or '', zn, activity(*w['mid']), round(km(w['mid'], CBD), 2), int(w['river_bridge']), status, round(motor), round(allv), round(fwd), round(bwd),
                   round(mot(9, 'f')), round(mot(9, 'b')), round(mot(19, 'f')), round(mot(19, 'b'))] + [sh[k] for k in CLASSES] + [basis, 'estimated']
            wr.writerow(row); tot_rows += 1
            per_way[w['id']] = (w, allv, fs, sh, status, motor)
            if w['group'] in ('trunk', 'primary', 'secondary') and not w['link']: major.append(w['id'])

    # ---- hourly x direction x class expansion
    def expand(wid):
        w, allv, fs, sh, status, _ = per_way[wid]
        hcvp = prof['HCV_trunk'] if w['group'] == 'trunk' else prof['HCV_city']
        out = []
        for h in range(24):
            for d in ('fwd', 'bwd'):
                if w['oneway'] and ((d == 'bwd') != w['oneway_reverse']): continue
                for k in CLASSES:
                    p = hcvp if k == 'HCV' else prof[k]
                    dsh = (fs[h] if d == 'fwd' else 1 - fs[h]) if not w['oneway'] else 1.0
                    out.append((wid, h, d, k, round(allv * sh[k] * p[h] * dsh, 1)))
        return out
    hcols = ['osm_way_id', 'hour', 'direction', 'class', 'vehicles']
    nmaj = 0
    with gzip.open(os.path.join(OUT, 'hourly_major_roads.csv.gz'), 'wt', newline='') as f:
        wr = csv.writer(f); wr.writerow(hcols)
        for wid in major:
            for r in expand(wid): wr.writerow(r); nmaj += 1

    # named sites: 17 PMC river crossings, rail crossings, main arterials (long form, uncompressed)
    SITES = [(a['id'], a['name'], a['kind']) for a in anchors_def()[0] + anchors_def()[1]]
    extra = [('X_zbridge', 'Kakasaheb Gadgil Bridge (Z-Bridge), two-wheelers only', 'river', {'parts': [[53759030]]}),
             ('X_wadia', 'Wadia College ROB (flyover)', 'rail', {'parts': [[215804384], [53013523]]}),
             ('X_rangehill', 'Range Hills Road railway underpass', 'rail', {'parts': [[817465659]]}),
             ('X_mundhwarob', 'Mundhwa Road railway flyover', 'rail', {'parts': [[116841849, 116841840]]}),
             ('X_katrajchowk', 'Katraj Chowk (Katraj flyover + Satara Road)', 'arterial', {'road': {'pattern': r'Katraj Flyover|^Satara Road$', 'near': [73.861, 18.4485], 'radius_km': 0.4, 'highway': None}}),
             ('X_fcroad', 'Fergusson College Road', 'arterial', {'road': {'pattern': r'Fergusson|F\.? ?C\.? Road|Fergusson College', 'near': [73.840, 18.522], 'radius_km': 1.0, 'highway': None}}),
             ('X_jmroad', 'Jangli Maharaj Road', 'arterial', {'road': {'pattern': r'Jangli Maharaj', 'near': [73.845, 18.520], 'radius_km': 0.8, 'highway': None}}),
             ('X_universityroad', 'University Road (Ganeshkhind Road)', 'arterial', {'road': {'pattern': r'Ganeshkhind', 'near': [73.830, 18.540], 'radius_km': 1.2, 'highway': None}}),
             ('X_nagarroad', 'Nagar Road (Yerwada-Kharadi)', 'arterial', {'road': {'pattern': r'^Nagar Road$', 'near': [73.900, 18.553], 'radius_km': 1.5, 'highway': None}}),
             ('X_sinhagadroad', 'Sinhagad Road', 'arterial', {'road': {'pattern': r'^Sinhagad Road', 'near': [73.820, 18.475], 'radius_km': 2.0, 'highway': None}}),
             ('X_karveroad', 'Karve Road', 'arterial', {'road': {'pattern': r'^Karve Road$', 'near': [73.822, 18.504], 'radius_km': 1.0, 'highway': None}}),
             ('X_paudroad', 'Paud Road', 'arterial', {'road': {'pattern': r'^Paud Road$', 'near': [73.803, 18.507], 'radius_km': 1.0, 'highway': None}})]
    site_rows = []; site_list = []
    for sid, name, kind, m in extra:
        a = dict(m); a['matched'], a['match_method'] = match_anchor(a, byid, ways)
        if a['matched']: SITES.append((sid, name, kind)); anchors.append({**a, 'id': sid, 'name': name, 'kind': kind, 'split': 'site'})
    amap = {a['id']: a for a in anchors + checks}
    for sid, name, kind in SITES:
        a = amap.get(sid)
        if not a: continue
        wids = [w['id'] for p in a['matched'] for w in p]
        if 'road' in a:  # a named road: report its most representative way (median volume)
            wids = [sorted(wids, key=lambda i: per_way[i][1])[len(wids) // 2]]
        site_list.append({'site_id': sid, 'name': name, 'kind': kind, 'osm_ways': wids, 'match': a['match_method'], 'status': '; '.join(sorted({per_way[i][4] for i in wids}))})
        for wid in wids:
            for r in expand(wid): site_rows.append((sid, name, kind) + r)
    with open(os.path.join(OUT, 'sites_hourly.csv'), 'w', newline='') as f:
        wr = csv.writer(f); wr.writerow(['site_id', 'site_name', 'kind'] + hcols); wr.writerows(site_rows)

    with open(os.path.join(OUT, 'anchors.csv'), 'w', newline='') as f:
        wr = csv.DictWriter(f, fieldnames=list(arows[0].keys())); wr.writeheader(); wr.writerows(arows)
    with open(os.path.join(OUT, 'zones.csv'), 'w', newline='') as f:
        zc = ['zone_no', 'zone_name', 'population_2024', 'employment_2024', 'lon', 'lat', 'locate_method', 'pmc_admin_ward_2017', 'dist_cbd_km']
        wr = csv.DictWriter(f, fieldnames=zc + ['label']); wr.writeheader()
        for z in sorted(ZONES.values(), key=lambda z: z['zone_no']): wr.writerow({**{k: z.get(k) for k in zc}, 'label': 'population/employment: CMP-2024 estimate; location and ward: estimated'})
    # ward table (rough zone -> ward aggregation)
    wards = {}
    for z in ZONES.values():
        k = z['pmc_admin_ward_2017'] or ('outside PMC 2017 wards (PCMC / cantonment / merged villages)' if z['zone_no'] <= 208 else 'PMR outside the domain')
        e = wards.setdefault(k, {'ward': k, 'zones': 0, 'population_2024': 0, 'employment_2024': 0}); e['zones'] += 1; e['population_2024'] += z['population_2024']; e['employment_2024'] += z['employment_2024']
    with open(os.path.join(OUT, 'wards_from_zones.csv'), 'w', newline='') as f:
        wr = csv.DictWriter(f, fieldnames=['ward', 'zones', 'population_2024', 'employment_2024', 'label']); wr.writeheader()
        for e in sorted(wards.values(), key=lambda e: e['ward']): wr.writerow({**e, 'label': 'estimated (zone points assigned to the ward polygon they fall in)'})
    with open(os.path.join(OUT, 'profiles.csv'), 'w', newline='') as f:
        wr = csv.writer(f); wr.writerow(['hour', 'all_base'] + [k for k in prof if k != '2W' and k != 'car' and k != 'auto' and k != 'cycle'] + ['inbound_share_delta'])
        for h in range(24): wr.writerow([h, round(BASE[h], 5)] + [round(prof[k][h], 5) for k in prof if k not in ('2W', 'car', 'auto', 'cycle')] + [DIR_DELTA[h]])

    # ---- compact model for the app (same numbers as segments.csv)
    river_ids = sorted(w['id'] for w in ways if w['river_bridge'])
    model = {
        'schema': 'twincity.estimated_traffic/v1', 'id': VERSION, 'status': 'estimated', 'label': LABEL, 'baseYear': BASE_YEAR, 'created': '2026-11-24',
        'description': 'City-wide ESTIMATED weekday traffic for Pune (PMC + PCMC): daily volume per road from road type, lanes, activity density '
                       '(CMP-2024 zone population + employment) and distance to the old city, fitted to real counts used as anchors. Rough, project-level; '
                       'not measured and not for decisions. Real counts replace it when available.',
        'cbd': list(CBD), 'kmPerDeg': {'lon': KM_LON, 'lat': KM_LAT},
        'params': {k: round(v, 5) for k, v in th.items()}, 'prior': PRIOR, 'priorDaily': PRIOR_DAILY, 'refLanes': REF_LANES, 'activityRef': A_REF, 'activityFloor': 500,
        'groupOfHighway': GROUP, 'linkFactor': LINK_FACTOR, 'areaEdgeScale': AREA_EDGE_SCALE,
        'hourShare': [round(x, 6) for x in BASE], 'inboundDelta': DIR_DELTA, 'radialityDampKm': 1.0,
        'classShares': {k: v for k, v in shares.items() if not k.startswith('_')}, 'classProfiles': {k: [round(x, 6) for x in v] for k, v in prof.items()},
        'grid': GRID, 'riverBridgeWays': river_ids,
        'wayOverrides': {str(k): {'factor': v[0], 'anchor': v[1]} for k, v in sorted(anchor_factor.items())},
        'rules': [{'osmWays': ZB, 'kind': 'two_wheeler_only', 'dailyMotor': round(z_daily + REDIST.get(53759030, 0)), 'from': None, 'source': 'Pune Traffic Police press note 17/11/2026 (Z-Bridge two-wheelers only)'},
                  {'osmWays': BH, 'kind': 'closed', 'from': BHIDE_CLOSED_FROM, 'source': 'Pune Traffic Police press note 17/11/2026 (Baba Bhide Bridge closed until further orders)'},
                  {'osmWays': [k for k in REDIST if k != 53759030], 'kind': 'add_daily', 'addDaily': {str(k): round(v) for k, v in REDIST.items() if k != 53759030}, 'source': 'ASSUMPTION: Bhide traffic moved to Sambhaji and Shinde bridges'}],
        # p11: zone points (population + employment 2024) so a study area's own trips can start and end inside it (AreaDemand.ts)
        'zones': {'columns': ['lon', 'lat', 'population_2024', 'employment_2024'], 'sigmaKm': GRID['sigmaKm'],
                  'source': 'CMP-2024 Annexure 2.1/2.2 zone population and employment; zone points geocoded from names (estimated, zones.csv)',
                  'rows': [[round(z['lon'], 6), round(z['lat'], 6), z['population_2024'], z['employment_2024']] for _, z in sorted(ZONES.items()) if z['lon'] is not None]},
        'fit': fitrep, 'split': {'calibration': [a['id'] for a in cal], 'holdout': [a['id'] for a in hold]},
        'checks': [],
    }
    # fixtures: the app's port must reproduce these (frontend test)
    for wid in [22841323, 23016237, 216506273, 207164102, 1564001769, 106481476, 22841216] + [w['id'] for w in ways if w['group'] == 'residential'][:2] + [w['id'] for w in ways if w['group'] == 'tertiary' and w['oneway']][:1]:
        if wid in per_way:
            w = per_way[wid][0]
            model['checks'].append({'osmWay': wid, 'highway': w['highway'], 'lanes': w['lanes'], 'oneway': w['oneway'], 'mid': [round(w['mid'][0], 7), round(w['mid'][1], 7)],
                                    'first': w['first'], 'last': w['last'], 'bridge': w['bridge'],
                                    'dailyMotor': round(per_way[wid][5], 1), 'am0900Fwd': round(per_way[wid][5] * BASE[9] * per_way[wid][2][9], 2),
                                    'pm1900Fwd': round(per_way[wid][5] * BASE[19] * per_way[wid][2][19], 2)})
    json.dump(model, open(os.path.join(OUT, f'{VERSION}.model.json'), 'w'), separators=(',', ':'))
    json.dump({'rows': {'segments.csv': tot_rows, 'hourly_major_roads.csv.gz': nmaj, 'sites_hourly.csv': len(site_rows), 'anchors.csv': len(arows), 'zones.csv': len(ZONES), 'wards_from_zones.csv': len(wards)},
               'params': model['params'], 'activity_ref': A_REF, 'fit': fitrep, 'unmatched_anchors': unmatched, 'sites': site_list,
               'groups': {g: sum(1 for w in ways if w['group'] == g) for g in PRIOR_DAILY}, 'share16': SHARE16},
              open(os.path.join(OUT, 'build_report.json'), 'w'), indent=1)
    print(json.dumps({'rows': tot_rows, 'major_rows': nmaj, 'sites': len(site_list), 'params': model['params'], 'fit': fitrep, 'unmatched': unmatched}, indent=1))

A_REF = 1.0
if __name__ == '__main__':
    main()
