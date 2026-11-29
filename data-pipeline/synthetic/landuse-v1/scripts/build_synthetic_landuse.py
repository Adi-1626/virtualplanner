#!/usr/bin/env python3
"""
UrbanOS / VirtualPlanner -- SYNTHETIC land use and activity for Pune, v1 (demo; not for decisions).

Allowed by the user on 2026-11-25: a city-wide synthetic land-use / activity dataset built from assumptions and web sources
for the trip-demand demo; real PMC data comes later. Every row is labelled `synthetic` and carries a `basis`.
Unknown stays unknown (blank), never 0.

Pure Python (standard library only). Run after step 1 (scripts/extract_osm_landuse.py), from any folder:
    python3 data-pipeline/synthetic/landuse-v1/scripts/build_synthetic_landuse.py
Inputs (read-only):
  <repo>/backend/data/osm/osm_index.db (or $OSM_INDEX)                    OSM buildings (Geofabrik western-zone, 2026-11-02)
  cache/osm_landuse_pois.json.gz                                          landuse polygons + POIs from the same extract
  $URBANOS_DATA/estimated/traffic-v1/zones.csv            CMP-2024 zones (population/employment 2024, points)
  $URBANOS_DATA/derived/census2011_pune_wards/2026-11-13/census2011_pune_wards.json   Census 2011 PMC wards
  <repo>/backend/data/diurnal/pune_hourly_profile_v1.json  project hourly vehicle profile
Outputs ($URBANOS_DATA/synthetic/landuse-v1): buildings.csv.gz, employers.csv, zones_synthetic.csv, trip_rates.json, build_report.json,
  sources.json (sha256 of outputs added).  The sanity report is scripts/make_sanity_report.py (needs matplotlib).
"""
from __future__ import annotations

import csv, gzip, hashlib, json, math, os, re, sqlite3, sys, time
from collections import defaultdict, Counter

HERE = os.path.dirname(os.path.abspath(__file__))
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), '..', '..', '..')))
import urbanos_paths as UP  # noqa: E402  (URBANOS_DATA + repo-relative paths, see data-pipeline/README.md)
ROOT = UP.data('synthetic', 'landuse-v1')
OSM_DB = UP.OSM_INDEX
LANDUSE = os.path.join(ROOT, 'cache', 'osm_landuse_pois.json.gz')
ZONES = UP.data('estimated', 'traffic-v1', 'zones.csv')
CENSUS = UP.data('derived', 'census2011_pune_wards', '2026-11-13', 'census2011_pune_wards.json')
PROFILE = UP.HOURLY_PROFILE
CMP_TXT = UP.data('raw', 'traffic-p10', 'pdf', 'cmp_pmr_update_2024_final.txt')
X0, Y0, X1, Y1 = 73.68, 18.40, 74.06, 18.72
LON0, LAT0 = 73.87, 18.56
KX = 111320.0 * math.cos(math.radians(LAT0)); KY = 110574.0
LABEL = 'synthetic'

# ------------------------------------------------------------------------------------------------ assumptions (all stated)
ASSUME = {
    'storey_height_m': 3.2,
    # residents prior: gross residential floor area per person before zone scaling (m2); ~3.4 persons in ~85 m2 gross
    'res_m2_per_person_prior': 25.0,
    'res_share_by_class': {'residential': 1.0, 'mixed': 0.6},
    # jobs prior: gross floor area per job by class (m2) before zone scaling; Indian office ~10 m2/seat gross,
    # retail ~25, industrial sheds ~50, schools/colleges staff ~40, hospitals ~30, hotels ~60, home-based/ground-floor ~250
    'm2_per_job_prior': {'office-IT': 10, 'commercial-retail': 25, 'industrial': 50, 'education': 40, 'health': 30,
                         'hotel': 60, 'mixed': 40, 'residential': 250, 'other': 200},
    'other_inactive_building_tags': ['shed', 'roof', 'garage', 'garages', 'carport', 'storage_tank', 'water_tower', 'service',
                                     'greenhouse', 'hut', 'gazebo', 'ruins', 'construction', 'transformer_tower', 'toilets',
                                     'farm_auxiliary', 'silo', 'tank', 'bunker', 'container', 'parking', 'grandstand'],
    'default_untagged': 'footprint < 1500 m2 -> residential; >= 1500 m2 -> mixed (assumed: Pune untagged small buildings are '
                        'mostly housing, often with ground-floor shops; large untagged ones are unknown use)',
    'education_m2_per_seat': {'school': 6.0, 'college': 10.0},  # GFA per student seat (assumed, typical Indian norms 4-10)
    'retail_share_of_mixed_gfa': 0.4,
    'student_share_of_residents': 0.22,  # residents enrolled in school/college (assumed; ~1/3 aged 5-24, ~2/3 enrolled)
    'hh_size': {'PMC': 3.43, 'Cantonment': 3.43, 'PCMC': 3.41, 'PMR': 3.58},  # CMP-2024 Table 2-29 / text (HHI 2024)
    'wfpr_2024': {'PMC': 0.43, 'Cantonment': 0.40, 'PCMC': 0.44, 'PMR': 0.48},  # CMP-2024 Table 2-68
    'implausible_m2_per_resident': 6.0, 'implausible_m2_per_job': 3.0,
    'anchor_max_jobs_density_m2': 5.0,
    'anchor_max_share_of_zone_employment': 0.8,  # anchors take at most 80% of a zone group's CMP employment (assumed)  # an anchored building takes at most 1 job per 5 m2 GFA (assumed)
    'employer_untagged_reclass_min_fp_m2': 800,  # untagged buildings >= this inside an IT park / MIDC radius take its class
}

IT_NAME = re.compile(r'\b(it|tech|infotech|info|cyber|software|sez|business|eon|world trade|wtc|commerzone|westend|qubix|'
                     r'quadron|cerebrum|panchshil|infocity|park|centre|center|tower|plaza|office)\b', re.I)


def lonlat_xy(lon, lat):
    return ((lon - LON0) * KX, (lat - LAT0) * KY)


def ring_area_m2(ring):
    a = 0.0
    pts = [lonlat_xy(*p) for p in ring]
    for i in range(len(pts) - 1):
        a += pts[i][0] * pts[i + 1][1] - pts[i + 1][0] * pts[i][1]
    return abs(a) / 2.0


def ring_centroid(ring):
    pts = ring[:-1] if ring[0] == ring[-1] else ring
    a = cx = cy = 0.0
    n = len(pts)
    for i in range(n):
        x0, y0 = pts[i]; x1, y1 = pts[(i + 1) % n]
        c = x0 * y1 - x1 * y0
        a += c; cx += (x0 + x1) * c; cy += (y0 + y1) * c
    if abs(a) < 1e-14:
        return (sum(p[0] for p in pts) / n, sum(p[1] for p in pts) / n)
    return (cx / (3 * a), cy / (3 * a))


def pip(x, y, ring):
    inside = False
    n = len(ring)
    j = n - 1
    for i in range(n):
        xi, yi = ring[i]; xj, yj = ring[j]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi + 1e-300) + xi:
            inside = not inside
        j = i
    return inside


class Grid:
    """Bucket index of bounding boxes on a lon/lat grid."""
    def __init__(self, cell):
        self.c = cell; self.b = defaultdict(list)

    def add(self, item, x0, y0, x1, y1):
        c = self.c
        for i in range(int(x0 // c), int(x1 // c) + 1):
            for j in range(int(y0 // c), int(y1 // c) + 1):
                self.b[(i, j)].append(item)

    def at(self, x, y):
        return self.b.get((int(x // self.c), int(y // self.c)), ())


def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


# ------------------------------------------------------------------------------------------------ zones
def jurisdiction(z):
    # by CMP zone number (zones are numbered by area): 1-144 PMC (2017 limits), 145/146/211 cantonments, 147-208 PCMC,
    # 209+ rest of PMR (includes the villages merged into PMC in 2017/2021). INFERRED from zone names; not stated in CMP.
    n = int(z['zone_no']); name = z['zone_name'].lower()
    if 'cant' in name:
        return 'Cantonment'
    if n <= 144:
        return 'PMC'
    if n <= 208:
        return 'PCMC'
    return 'PMR'


def load_zones():
    zones = []
    for r in csv.DictReader(open(ZONES)):
        z = dict(r)
        z['zone_no'] = int(z['zone_no']); z['pop'] = int(z['population_2024']); z['emp'] = int(z['employment_2024'])
        z['jur'] = jurisdiction(r)
        if z['lon']:
            z['lon'] = float(z['lon']); z['lat'] = float(z['lat'])
            z['in_box'] = X0 <= z['lon'] <= X1 and Y0 <= z['lat'] <= Y1
        else:
            z['lon'] = z['lat'] = None; z['in_box'] = False
        zones.append(z)
    return zones


# ------------------------------------------------------------------------------------------------ classification
BTAG = {
    'residential': {'apartments', 'residential', 'house', 'detached', 'terrace', 'bungalow', 'dormitory', 'semidetached_house',
                    'semi', 'flats', 'villa', 'static_caravan', 'farm', 'slum', 'cabin'},
    'commercial-retail': {'commercial', 'retail', 'supermarket', 'kiosk', 'shop', 'shops', 'mall', 'market'},
    'office-IT': {'office', 'offices'},
    'industrial': {'industrial', 'warehouse', 'factory', 'manufacture', 'workshop', 'depot'},
    'education': {'school', 'college', 'university', 'kindergarten'},
    'health': {'hospital', 'clinic'},
    'hotel': {'hotel', 'hostel', 'motel'},
    'other': {'train_station', 'transportation', 'temple', 'church', 'mosque', 'religious', 'public', 'civic', 'government',
              'sports_centre', 'stadium', 'sports_hall', 'hangar', 'fire_station', 'police', 'gurudwara', 'shrine', 'chapel',
              'cathedral', 'monastery', 'stable', 'barn', 'cowshed', 'military', 'barracks', 'bridge'},
}
BTAG_INV = {v: k for k, vs in BTAG.items() for v in vs}


def class_from_tags(t):
    """Activity tags on a building or a POI -> class, or None."""
    a = t.get('amenity'); s = t.get('shop'); o = t.get('office'); tour = t.get('tourism'); hc = t.get('healthcare')
    if a in ('school', 'college', 'university', 'kindergarten', 'training'):
        return 'education'
    if a in ('hospital', 'clinic', 'doctors', 'dentist') or hc:
        return 'health'
    if tour in ('hotel', 'motel', 'hostel', 'guest_house'):
        return 'hotel'
    if o:
        return 'office-IT'
    if s or a in ('restaurant', 'cafe', 'fast_food', 'bank', 'marketplace', 'pharmacy', 'bar', 'food_court', 'cinema', 'pub'):
        return 'commercial-retail'
    if t.get('craft') or t.get('industrial') or t.get('man_made') in ('works',):
        return 'industrial'
    return None


def class_from_area(t):
    """Containing land-use / amenity polygon -> (class, kind)."""
    a = t.get('amenity'); lu = t.get('landuse'); name = t.get('name', '') + ' ' + t.get('name:en', '')
    if a in ('school', 'college', 'university', 'kindergarten'):
        return 'education', ('school' if a in ('school', 'kindergarten') else 'college')
    if lu in ('education', 'college', 'school', 'university'):
        return 'education', 'college' if re.search(r'univ|college|institute|campus', name, re.I) else 'school'
    if a in ('hospital', 'clinic') or t.get('healthcare') in ('hospital', 'clinic'):
        return 'health', None
    if t.get('tourism') == 'hotel':
        return 'hotel', None
    if lu == 'commercial':
        return ('office-IT' if IT_NAME.search(name) else 'commercial-retail'), None
    if lu == 'retail' or t.get('shop') == 'mall' or a == 'marketplace':
        return 'commercial-retail', None
    if lu == 'industrial':
        return 'industrial', None
    if lu in ('residential', 'farmyard', 'farmland', 'village_green'):
        return 'residential', None
    if lu in ('military', 'railway', 'religious', 'cemetery', 'construction', 'quarry') or t.get('aeroway') == 'aerodrome':
        return 'other', None
    return None, None


def floors_rule(cls, fp):
    if cls == 'residential':
        return 1 if fp < 50 else 2 if fp < 120 else 3 if fp < 300 else 5 if fp < 700 else 7 if fp < 1500 else 11
    if cls == 'office-IT':
        return 3 if fp < 500 else 5 if fp < 2000 else 8
    if cls == 'commercial-retail':
        return 2 if fp < 200 else 3 if fp < 1000 else 4
    if cls == 'industrial':
        return 2 if fp < 500 else 1
    if cls == 'education':
        return 2 if fp < 500 else 4
    if cls == 'health':
        return 3 if fp < 500 else 6
    if cls == 'hotel':
        return 4 if fp < 500 else 8
    if cls == 'mixed':
        return 3 if fp < 300 else 5 if fp < 1000 else 8
    return 1


def parse_num(v):
    if v is None:
        return None
    m = re.match(r'\s*([0-9]+(?:\.[0-9]+)?)', str(v).replace(',', '.'))
    return float(m.group(1)) if m else None


# ------------------------------------------------------------------------------------------------ main build
def main():
    t0 = time.time()
    rep = {'started': time.strftime('%Y-%m-%d %H:%M:%S %Z'), 'assumptions': ASSUME}
    zones = load_zones()
    zone_by_no = {z['zone_no']: z for z in zones}
    located = [z for z in zones if z['lon'] is not None]

    # identical zone points -> one allocation group (geocoder returned the same place for several names)
    groups = defaultdict(list)
    for z in located:
        groups[(round(z['lon'], 5), round(z['lat'], 5))].append(z['zone_no'])
    gid_of = {}
    glist = []
    for k, members in groups.items():
        g = {'gid': len(glist), 'lon': k[0], 'lat': k[1], 'zones': sorted(members),
             'in_box': X0 <= k[0] <= X1 and Y0 <= k[1] <= Y1}
        g['pop'] = sum(zone_by_no[m]['pop'] for m in members); g['emp'] = sum(zone_by_no[m]['emp'] for m in members)
        glist.append(g)
        for m in members:
            gid_of[m] = g['gid']
    rep['zone_groups_shared_point'] = [g['zones'] for g in glist if len(g['zones']) > 1]
    zgrid = Grid(0.02)
    for g in glist:
        zgrid.add(g['gid'], g['lon'], g['lat'], g['lon'], g['lat'])

    def nearest_group(lon, lat):
        best = None; bd = 1e18
        r = 0
        while True:
            ci, cj = int(lon // 0.02), int(lat // 0.02)
            for i in range(ci - r, ci + r + 1):
                for j in range(cj - r, cj + r + 1):
                    if max(abs(i - ci), abs(j - cj)) != r:
                        continue
                    for gidx in zgrid.b.get((i, j), ()):
                        g = glist[gidx]
                        d = ((g['lon'] - lon) * KX) ** 2 + ((g['lat'] - lat) * KY) ** 2
                        if d < bd:
                            bd = d; best = gidx
            # any point further than r cells is at least r*0.02 deg away
            if best is not None and math.sqrt(bd) <= r * 0.02 * KX:
                return best, math.sqrt(bd)
            r += 1
            if r > 40:
                return best, math.sqrt(bd) if best is not None else None

    # land-use polygons and POIs
    lu = json.load(gzip.open(LANDUSE, 'rt'))
    polys = []
    pgrid = Grid(0.01)
    for p in lu['polygons']:
        cls, kind = class_from_area(p['tags'])
        if cls is None:
            continue
        area = sum(ring_area_m2(r) for r in p['rings'])
        xs = [q[0] for r in p['rings'] for q in r]; ys = [q[1] for r in p['rings'] for q in r]
        idx = len(polys)
        polys.append({'id': p['id'], 'tags': p['tags'], 'cls': cls, 'kind': kind, 'area': area, 'rings': p['rings'],
                      'bbox': (min(xs), min(ys), max(xs), max(ys))})
        pgrid.add(idx, min(xs), min(ys), max(xs), max(ys))
    rep['landuse_polygons_used'] = len(polys)
    rep['landuse_polygons_by_class'] = dict(Counter(p['cls'] for p in polys))

    # buildings
    db = sqlite3.connect(f'file:{OSM_DB}?mode=ro', uri=True)
    meta = dict(db.execute('select key, value from meta'))
    q = ("select i.element from infrastructure i join infrastructure_rtree r on r.id = i.key where i.category = 'buildings' "
         "and r.max_lon >= ? and r.min_lon <= ? and r.max_lat >= ? and r.min_lat <= ?")
    B = []
    bgrid = Grid(0.004)
    for (e,) in db.execute(q, (X0, X1, Y0, Y1)):
        d = json.loads(e)
        t = d['tags']
        if d['type'] == 'way':
            outers = [[(g['lon'], g['lat']) for g in d['geometry']]]; inners = []
        else:
            outers = [[(g['lon'], g['lat']) for g in m['geometry']] for m in d['members'] if m['role'] == 'outer']
            inners = [[(g['lon'], g['lat']) for g in m['geometry']] for m in d['members'] if m['role'] == 'inner']
        if not outers:
            continue
        fp = sum(ring_area_m2(r) for r in outers) - sum(ring_area_m2(r) for r in inners)
        big = max(outers, key=ring_area_m2)
        cx, cy = ring_centroid(big)
        if not pip(cx, cy, big):  # concave footprint: use a vertex mean that lies inside, else the first vertex
            cx, cy = big[0]
        if not (X0 <= cx <= X1 and Y0 <= cy <= Y1):
            continue
        xs = [p[0] for r in outers for p in r]; ys = [p[1] for r in outers for p in r]
        b = {'type': d['type'], 'id': d['id'], 'tags': t, 'lon': cx, 'lat': cy, 'fp': max(fp, 0.0), 'outers': outers,
             'pois': Counter()}
        bgrid.add(len(B), min(xs), min(ys), max(xs), max(ys))
        B.append(b)
    rep['osm_buildings_in_box'] = len(B)
    rep['osm_index_meta'] = meta

    # POIs -> containing building
    poi_in_building = 0
    for p in lu['pois']:
        cls = class_from_tags(p['tags'])
        if cls is None:
            continue
        for bi in bgrid.at(p['lon'], p['lat']):
            b = B[bi]
            if any(pip(p['lon'], p['lat'], r) for r in b['outers']):
                b['pois'][cls] += 1; poi_in_building += 1
                break
    rep['pois_matched_to_buildings'] = poi_in_building

    # classify, floors, GFA, zone
    cls_basis_count = Counter(); floors_basis_count = Counter()
    for b in B:
        t = b['tags']; bt = t.get('building', 'yes')
        cls = None; basis = None; edu_kind = None
        own = class_from_tags(t)
        if bt in ASSUME['other_inactive_building_tags']:
            cls, basis = 'other', f'osm-tag:building={bt} (no activity)'
            b['inactive'] = True
        elif own:
            cls, basis = own, 'osm-tag:' + ','.join(f'{k}={t[k]}' for k in ('amenity', 'shop', 'office', 'tourism', 'healthcare', 'craft') if k in t)
        elif bt in BTAG_INV:
            cls, basis = BTAG_INV[bt], f'osm-tag:building={bt}'
        if cls in (None, 'residential') and b['pois']:
            top = b['pois'].most_common(1)[0][0]
            if cls == 'residential' and top in ('commercial-retail', 'office-IT'):
                cls, basis = 'mixed', basis + f'+osm-poi:{top}'
            elif cls is None:
                cls, basis = top, f'osm-poi-inside:{top} (n={sum(b["pois"].values())})'
        # containing polygon (smallest) for class when still unknown, and for education kind / context
        best = None
        for pi in pgrid.at(b['lon'], b['lat']):
            p = polys[pi]
            bx = p['bbox']
            if not (bx[0] <= b['lon'] <= bx[2] and bx[1] <= b['lat'] <= bx[3]):
                continue
            if best is not None and p['area'] >= best['area']:
                continue
            if any(pip(b['lon'], b['lat'], r) for r in p['rings']):
                best = p
        b['area_poly'] = best['id'] if best else ''
        if cls is None and best is not None:
            cls = best['cls']
            nm = best['tags'].get('name', '')
            basis = f'osm-landuse:{best["id"]}:' + ','.join(f'{k}={best["tags"][k]}' for k in ('landuse', 'amenity', 'shop', 'aeroway', 'healthcare', 'tourism') if k in best['tags']) + (f' "{nm}"' if nm else '')
        if cls == 'education':
            if best is not None and best['cls'] == 'education':
                edu_kind = best['kind']
            else:
                a = t.get('amenity') or bt
                edu_kind = 'school' if a in ('school', 'kindergarten') else 'college'
        if cls is None:
            if b['fp'] < 1500:
                cls, basis = 'residential', 'assumed:untagged footprint<1500m2 -> residential'
            else:
                cls, basis = 'mixed', 'assumed:untagged footprint>=1500m2 -> mixed (use unknown)'
        b['cls'] = cls; b['cls_basis'] = basis; b['edu_kind'] = edu_kind
        cls_basis_count[basis.split(':')[0]] += 1
        # floors
        lv = parse_num(t.get('building:levels')); h = parse_num(t.get('height'))
        if lv and 0 < lv < 80:
            fl = max(1, int(round(lv))); fb = 'osm-tag:building:levels'
            ht = h if h and 0 < h < 300 else fl * ASSUME['storey_height_m']
        elif h and 0 < h < 300:
            fl = max(1, int(round(h / ASSUME['storey_height_m']))); fb = 'osm-tag:height'; ht = h
        else:
            fl = floors_rule(cls, b['fp']); fb = f'assumed:rule(class={cls},footprint)'; ht = fl * ASSUME['storey_height_m']
        b['floors'] = fl; b['floors_basis'] = fb; b['height'] = ht
        floors_basis_count[fb.split(':')[0]] += 1
        b['gfa'] = b['fp'] * fl
        g, dist = nearest_group(b['lon'], b['lat'])
        b['gid'] = g; b['zone_dist_m'] = dist
    rep['use_class_basis_counts'] = dict(cls_basis_count)
    rep['floors_basis_counts'] = dict(floors_basis_count)
    rep['use_class_counts'] = dict(Counter(b['cls'] for b in B))

    # employer footprints: match buildings (and reclassify large untagged ones inside IT parks / MIDCs)
    EMP = match_employers(B, lu)
    rep['employer_reclassified_buildings'] = sum(1 for b in B if b.get('emp_reclass'))
    rep['use_class_counts_after_employer_reclass'] = dict(Counter(b['cls'] for b in B))

    # priors
    mpj = ASSUME['m2_per_job_prior']
    for b in B:
        c = b['cls']
        b['res_prior'] = b['gfa'] * ASSUME['res_share_by_class'].get(c, 0.0) / ASSUME['res_m2_per_person_prior']
        b['job_prior'] = 0.0 if b.get('inactive') else b['gfa'] / mpj[c]

    # anchored jobs: an employer with a stated capacity puts it on its matched buildings (by GFA, capped at
    # GFA / max_density per building); the rest of the zone-group employment goes to the other buildings by prior
    anch = defaultdict(float)
    for e in EMP:
        if e['cap'] is None or not e['in_box'] or not e['bidx']:
            continue
        gtot = sum(B[i]['gfa'] for i in e['bidx'] if not B[i].get('anchored_by'))
        placed = 0.0
        for i in e['bidx']:
            b = B[i]
            if b.get('anchored_by') or gtot <= 0:
                continue
            a = min(e['cap'] * b['gfa'] / gtot, b['gfa'] / ASSUME['anchor_max_jobs_density_m2'])
            b['anchored_by'] = e['name']; b['anchor'] = a; placed += a
        e['anchored'] = placed
    gsum = defaultdict(lambda: [0.0, 0.0, 0.0])
    for b in B:
        s_ = gsum[b['gid']]; s_[0] += b['res_prior']
        if b.get('anchored_by'):
            s_[2] += b['anchor']
        else:
            s_[1] += b['job_prior']
    capped_groups = []
    for gi, s_ in gsum.items():
        g = glist[gi]
        if g['in_box'] and s_[2] > g['emp'] * ASSUME['anchor_max_share_of_zone_employment']:
            capped_groups.append({'zone_group': '+'.join(map(str, g['zones'])), 'anchored': round(s_[2]), 'cmp_employment': g['emp']})
    rep['anchor_capped_by_zone_employment'] = capped_groups
    for b in B:
        g = glist[b['gid']]; s_ = gsum[b['gid']]
        if not g['in_box']:
            b['res'] = b['jobs'] = None; b['note'] = 'nearest CMP zone point outside the study box: activity not allocated'
            continue
        b['note'] = ''
        b['res'] = g['pop'] * b['res_prior'] / s_[0] if s_[0] > 0 else None
        A = s_[2]; lim = g['emp'] * (ASSUME['anchor_max_share_of_zone_employment'] if s_[1] > 0 else 1.0)
        scaleA = min(1.0, lim / A) if A > 0 else 1.0
        rem = g['emp'] - A * scaleA
        if b.get('anchored_by'):
            b['jobs'] = b['anchor'] * scaleA + (rem * b['anchor'] / A if s_[1] <= 0 and A > 0 else 0.0)
            b['note'] = 'jobs anchored to ' + b['anchored_by'] + ('' if scaleA >= 1 else f' (scaled x{scaleA:.2f}: capped at 80% of zone employment)')
        else:
            b['jobs'] = rem * b['job_prior'] / s_[1] if s_[1] > 0 else (0.0 if A > 0 else None)
    # implausible density flags
    nflag = Counter()
    for b in B:
        f = []
        if b['res'] and b['gfa'] > 0 and b['gfa'] / b['res'] < ASSUME['implausible_m2_per_resident']:
            f.append('residents_dense'); nflag['residents_dense'] += 1
        if b['jobs'] and b['gfa'] > 0 and b['gfa'] / b['jobs'] < ASSUME['implausible_m2_per_job']:
            f.append('jobs_dense'); nflag['jobs_dense'] += 1
        b['flags'] = ';'.join(f)
    rep['implausible_density_flags'] = dict(nflag)

    # households, seats, retail, sector
    def hh_size(gid):
        z = zone_by_no[glist[gid]['zones'][0]]
        return ASSUME['hh_size'][z['jur']]
    for b in B:
        b['hh'] = b['res'] / hh_size(b['gid']) if b['res'] is not None else None
        if b['cls'] == 'education':
            b['seats'] = b['gfa'] / ASSUME['education_m2_per_seat'][b['edu_kind'] or 'school']
        else:
            b['seats'] = 0.0
        b['retail_gfa'] = b['gfa'] if b['cls'] == 'commercial-retail' else b['gfa'] * ASSUME['retail_share_of_mixed_gfa'] if b['cls'] == 'mixed' else 0.0

    # ---------------------------------------------------------------- write buildings.csv.gz
    out_b = os.path.join(ROOT, 'buildings.csv.gz')
    cols = ['osm_type', 'osm_id', 'lon', 'lat', 'footprint_m2', 'building_tag', 'name', 'use_class', 'use_class_basis',
            'landuse_polygon', 'education_kind', 'floors', 'floors_basis', 'height_m', 'gfa_m2', 'zone_no', 'zone_group',
            'zone_dist_m', 'jurisdiction', 'households', 'residents', 'jobs', 'edu_seats', 'retail_gfa_m2', 'flags', 'note',
            'label', 'basis']
    fmt = lambda v, n=1: '' if v is None else (f'{v:.{n}f}' if isinstance(v, float) else str(v))
    with gzip.open(out_b, 'wt', newline='') as f:
        w = csv.writer(f); w.writerow(cols)
        for b in B:
            g = glist[b['gid']]
            zno = g['zones'][0]
            basis = (f"use={b['cls_basis']}; floors={b['floors_basis']}; activity=" +
                     ('scaled to CMP-2024 zone group ' + '+'.join(map(str, g['zones'])) + ' (assumed:prior GFA rates)' if g['in_box'] else 'not allocated (zone outside box)'))
            w.writerow([b['type'], b['id'], f"{b['lon']:.6f}", f"{b['lat']:.6f}", f"{b['fp']:.1f}", b['tags'].get('building', ''),
                        b['tags'].get('name', ''), b['cls'], b['cls_basis'], b['area_poly'], b['edu_kind'] or '', b['floors'],
                        b['floors_basis'], f"{b['height']:.1f}", f"{b['gfa']:.1f}", zno if len(g['zones']) == 1 else '',
                        '+'.join(map(str, g['zones'])), f"{b['zone_dist_m']:.0f}", zone_by_no[zno]['jur'],
                        fmt(b['hh'], 2), fmt(b['res'], 2), fmt(b['jobs'], 2), f"{b['seats']:.1f}" if b['seats'] else '0',
                        f"{b['retail_gfa']:.1f}", b['flags'], b['note'], LABEL, basis])
    rep['buildings_rows'] = len(B)

    # ---------------------------------------------------------------- zones_synthetic.csv
    SECT = {'office-IT': 'jobs_it_office', 'commercial-retail': 'jobs_retail_commercial', 'industrial': 'jobs_industrial',
            'education': 'jobs_education', 'health': 'jobs_health', 'hotel': 'jobs_hotel', 'mixed': 'jobs_mixed_other',
            'residential': 'jobs_in_residential_class_buildings', 'other': 'jobs_mixed_other'}
    gagg = defaultdict(lambda: defaultdict(float))
    for b in B:
        a = gagg[b['gid']]
        a['n'] += 1; a['gfa'] += b['gfa']; a['fp'] += b['fp']
        if b['res'] is not None:
            a['res'] += b['res']; a['hh'] += b['hh']
        if b['jobs'] is not None:
            a['jobs'] += b['jobs']; a[SECT[b['cls']]] += b['jobs']
        a['seats_school' if b['edu_kind'] == 'school' else 'seats_college'] += b['seats']
        a['retail_gfa'] += b['retail_gfa']
    zrows = []
    sect_cols = ['jobs_it_office', 'jobs_retail_commercial', 'jobs_industrial', 'jobs_education', 'jobs_health', 'jobs_hotel',
                 'jobs_mixed_other', 'jobs_in_residential_class_buildings']
    for z in zones:
        row = {'zone_no': z['zone_no'], 'zone_name': z['zone_name'], 'jurisdiction': z['jur'], 'lon': z['lon'] or '',
               'lat': z['lat'] or '', 'in_study_box': z['in_box'], 'cmp_population_2024': z['pop'], 'cmp_employment_2024': z['emp']}
        if z['lon'] is None or not z['in_box']:
            row.update({'status': 'outside study box' if z['lon'] is not None else 'not located (outside domain)',
                        'label': LABEL, 'basis': 'not part of this dataset'})
            zrows.append(row); continue
        g = glist[gid_of[z['zone_no']]]; a = gagg.get(g['gid'], {})
        share_p = z['pop'] / g['pop'] if g['pop'] else 0.0
        share_e = z['emp'] / g['emp'] if g['emp'] else 0.0
        share_b = share_p if len(g['zones']) > 1 else 1.0
        nb = a.get('n', 0)
        row['zone_group'] = '+'.join(map(str, g['zones']))
        row['osm_buildings'] = int(nb) if len(g['zones']) == 1 else ''
        row['gfa_m2'] = round(a.get('gfa', 0) * share_b) if nb else ''
        res_alloc = a.get('res', 0) * share_p if nb else 0
        job_alloc = a.get('jobs', 0) * share_e if nb else 0
        row['residents'] = z['pop']
        row['residents_allocated_to_buildings'] = round(res_alloc)
        row['households'] = round(z['pop'] / ASSUME['hh_size'][z['jur']])
        row['workers_resident'] = round(z['pop'] * ASSUME['wfpr_2024'][z['jur']])
        row['students_resident'] = round(z['pop'] * ASSUME['student_share_of_residents'])
        row['jobs'] = z['emp']
        row['jobs_allocated_to_buildings'] = round(job_alloc)
        for c in sect_cols:
            # sector split from the building allocation; a zone with no job-bearing building has an unknown split
            row[c] = round(a.get(c, 0) * share_e) if (nb and a.get('jobs', 0) > 0) else ''
        row['school_seats'] = round(a.get('seats_school', 0) * share_b) if nb else ''
        row['college_seats'] = round(a.get('seats_college', 0) * share_b) if nb else ''
        row['retail_gfa_m2'] = round(a.get('retail_gfa', 0) * share_b) if nb else ''
        st = []
        if not nb:
            st.append('no OSM building nearest to this zone point: totals kept, nothing allocated to buildings')
        else:
            if z['pop'] and abs(res_alloc - z['pop']) > 0.5:
                st.append('residents not allocated (no residential floor area)')
            if z['emp'] and abs(job_alloc - z['emp']) > 0.5:
                st.append('jobs not allocated (no job-bearing floor area)')
        if len(g['zones']) > 1:
            st.append('shares its geocoded point with zones ' + row['zone_group'] + ': building quantities split by population/employment share')
        row['status'] = '; '.join(st) or 'ok'
        row['label'] = LABEL
        row['basis'] = ('residents, jobs: CMP-2024 Annex 2.1/2.2 (exact); households: / CMP-2024 HH size; workers: x CMP-2024 WFPR 2024; '
                        'students: assumed 22% of residents; sector split, seats, retail GFA: synthetic building allocation '
                        '(assumed rates, OSM buildings nearest to the zone point)')
        zrows.append(row)
    zcols = ['zone_no', 'zone_name', 'jurisdiction', 'lon', 'lat', 'in_study_box', 'zone_group', 'osm_buildings', 'gfa_m2',
             'cmp_population_2024', 'cmp_employment_2024', 'residents', 'residents_allocated_to_buildings', 'households',
             'workers_resident', 'students_resident', 'jobs', 'jobs_allocated_to_buildings'] + sect_cols + \
            ['school_seats', 'college_seats', 'retail_gfa_m2', 'status', 'label', 'basis']
    with open(os.path.join(ROOT, 'zones_synthetic.csv'), 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=zcols); w.writeheader()
        for r in zrows:
            w.writerow({k: r.get(k, '') for k in zcols})

    # ---------------------------------------------------------------- city totals vs Census 2011 / CMP
    inz = [r for r in zrows if r.get('in_study_box') is True]
    tot = lambda k: sum(r[k] for r in inz if isinstance(r.get(k), (int, float)))
    totals = {k: tot(k) for k in ['residents', 'residents_allocated_to_buildings', 'households', 'workers_resident',
                                    'students_resident', 'jobs', 'jobs_allocated_to_buildings'] + sect_cols +
              ['school_seats', 'college_seats', 'retail_gfa_m2', 'gfa_m2']}
    totals['zones_in_box'] = len(inz)
    by_j = defaultdict(lambda: [0, 0])
    for r in inz:
        by_j[r['jurisdiction']][0] += r['residents']; by_j[r['jurisdiction']][1] += r['jobs']
    census = json.load(open(CENSUS))
    census_pmc_2011 = sum(x['population'] for x in census['rows'])
    # CMP-2024 Table 11 / 2-66 (population) and Table 12 / 2-69 (employment): 2011 base (Census) and 2024, 2034
    cmp_t11 = {'PMC': (3553312, 4627888, 5425983), 'PCMC': (1727692, 3369795, 4848041), 'Cantonment': (199426, 199426, 219426)}
    comp = []
    for j, (p11, p24, p34) in cmp_t11.items():
        cagr = (p34 / p24) ** 0.1 - 1
        comp.append({'jurisdiction': j, 'census_2011': p11, 'cmp_2024_projection': p24,
                     'projected_2026_cmp_cagr_2024_34': round(p24 * (1 + cagr) ** 2),
                     'synthetic_2024_in_box_zones': by_j[j][0], 'synthetic_jobs_2024_in_box_zones': by_j[j][1]})
    comp.append({'jurisdiction': 'PMR fringe zones inside the box (incl. PMC merged villages)', 'census_2011': None,
                 'cmp_2024_projection': None, 'synthetic_2024_in_box_zones': by_j['PMR'][0],
                 'synthetic_jobs_2024_in_box_zones': by_j['PMR'][1]})
    rep['city_totals'] = totals
    rep['totals_vs_census'] = {'rows': comp, 'census_2011_pmc_old_limits_ward_table': census_pmc_2011,
                               'note': 'CMP-2024 Table 11 2011 column is Census 2011 (PMC incl. later-merged villages: 35,53,312; '
                                       'the PMC ward table in old limits sums to %d). Base year of this dataset = 2024 (CMP).' % census_pmc_2011}

    # ---------------------------------------------------------------- employers
    emp_rows = build_employers(B, EMP)
    rep['employers_rows'] = len(emp_rows)

    # ---------------------------------------------------------------- trip rates
    tr = build_trip_rates(totals, by_j)
    with open(os.path.join(ROOT, 'trip_rates.json'), 'w') as f:
        json.dump(tr, f, indent=1)

    rep['seconds'] = round(time.time() - t0, 1)
    with open(os.path.join(ROOT, 'build_report.json'), 'w') as f:
        json.dump(rep, f, indent=1, default=str)
    write_sources()
    print(json.dumps({'buildings': len(B), 'employers': len(emp_rows), 'zones_in_box': len(inz), 'totals': totals,
                      'seconds': rep['seconds']}, indent=1))


# ------------------------------------------------------------------------------------------------ employers
# capacity_stated: from the cited page (official/company first, else press); None -> rule below. Shifts: assumed by type.
SHIFT = {
    'it-park': 'general 09:30-18:30 (majority); some 06:00-15:00 / 14:00-23:00 / 21:00-06:00 support shifts (assumed)',
    'industrial': '3 shifts 07:00-15:00 / 15:00-23:00 / 23:00-07:00, general 09:00-17:30 for staff (assumed)',
    'hospital': '3 shifts 08:00-14:00 / 14:00-20:00 / 20:00-08:00; OPD 09:00-17:00 (assumed)',
    'education': 'classes 08:00-17:00 (colleges 08:00-14:00 / 10:00-17:00) (assumed)',
    'market': 'wholesale 04:00-14:00, retail 10:00-21:00 (assumed)',
    'retail-mall': '10:00/11:00-22:00 (staff 09:30-22:30) (assumed)',
    'transport-hub': '24 h; staff in 3 shifts (assumed)',
    'office-govt': '10:00-17:45 (assumed)',
}
E = [
    # name, type, osm polygon ids (for location and synthetic-floor-area check), fallback point, radius_m, capacity, basis/source
    ('Rajiv Gandhi Infotech Park Hinjewadi Phase 1', 'it-park', ['w1410067936'], (73.7370, 18.5890), 1200, 73920,
     'web-source:https://indianexpress.com/article/cities/pune/37-it-companies-left-hinjewadi-it-park-in-last-10-years-owing-to-poor-infrastructure-9364468 '
     '(MIDC official: RGIP manpower ~2,17,412, May 2024) x assumed phase split 34% (Ph1) / 40% (Ph2) / 26% (Ph3) by built-up share; HIA says >3,00,000 (https://hiapune.in/about-rgip.html)'),
    ('Rajiv Gandhi Infotech Park Hinjewadi Phase 2', 'it-park', [], (73.7160, 18.5930), 1300, 86965, 'same MIDC figure x 40% (assumed split)'),
    ('Rajiv Gandhi Infotech Park Hinjewadi Phase 3 (Maan)', 'it-park', ['w1041857746'], (73.6950, 18.5860), 1300, 56527, 'same MIDC figure x 26% (assumed split)'),
    ('EON Free Zone / EON IT Park, Kharadi', 'it-park', ['w206530452', 'w902195274'], None, 0, 52700,
     'web-source:https://www.eonfreezone.com/about-us (~6.2 million sq ft, Phase I+II) x assumed 1 job per 100 sq ft x 85% occupancy'),
    ('World Trade Center Pune, Kharadi', 'it-park', ['w632458568'], None, 0, None, 'assumed:synthetic jobs in OSM buildings inside the OSM polygon'),
    ('Magarpatta Cybercity, Hadapsar', 'it-park', [], (73.9290, 18.5160), 700, 34000,
     'web-source:https://irpr.network/india-city/pune/magarpatta-city (~4 million sq ft Cybercity offices; secondary site) x assumed 1 job/100 sq ft x 85%'),
    ('SP Infocity, Hadapsar (Phursungi)', 'it-park', ['w1412137517'], None, 0, None, 'assumed:synthetic jobs in OSM buildings inside the OSM polygon'),
    ('Baner-Balewadi offices (Amar Tech Parks, Panchshil IT Park, Pan Card Club Rd)', 'it-park', ['w1409818743', 'w1482807704', 'w276154594', 'w1409747577'], (73.7740, 18.5650), 1500, None,
     'assumed:synthetic office-IT jobs within 1.5 km of the point'),
    ('Yerawada-Viman Nagar offices (Commerzone, Business Bay, Panchshil Business Park, Weikfield, Gigaspace)', 'it-park', ['w257626683', 'w260316662', 'w218691425', 'w107670311', 'w107670309'], None, 0, None,
     'assumed:synthetic jobs in OSM buildings inside the OSM polygons'),
    ('Aundh offices (RMZ Westend, Pune IT Park Bhau Patil Rd)', 'it-park', ['w1410030059', 'w1410030910', 'w210344040', 'w1430991521'], None, 0, None,
     'assumed:synthetic jobs in OSM buildings inside the OSM polygons'),
    ('Kalyani Nagar offices (Cerebrum IT Park and Marigold area)', 'it-park', ['w169258216'], (73.9070, 18.5460), 800, None,
     'assumed:synthetic office-IT jobs within 0.8 km of the point'),
    ('Talawade IT Park / MIDC Talawade', 'industrial', [], (73.7800, 18.6880), 1500, None, 'assumed:synthetic jobs within 1.5 km (no published figure found)'),
    ('Bhosari MIDC (Pimpri-Chinchwad industrial area, T/J/S blocks)', 'industrial', ['w106620876', 'w502438538', 'w502438539', 'w502438540'], (73.8300, 18.6280), 2000, 165000,
     'web-source:https://indianexpress.com/article/cities/pune/pune-industrial-belt-extortion-hafta-takka-chakan-bhosari-midc-10856021/ '
     '(association: 3-4 lakh workers in Bhosari MIDC, press) -> lower bound 3,00,000 x assumed 55% Bhosari / 45% Pimpri-Chinchwad MIDC'),
    ('Pimpri-Chinchwad MIDC (D-II block, Chinchwad, Akurdi, Pimpri)', 'industrial', [], (73.8000, 18.6450), 2000, 135000,
     'same press figure x 45% (assumed split)'),
    ('Hadapsar Industrial Estate and Ramtekdi', 'industrial', ['w106496515', 'w292770490'], None, 0, None, 'assumed:synthetic jobs in OSM buildings inside the OSM polygons'),
    ('Gultekdi Industrial Estate', 'industrial', ['w263825712'], None, 0, None, 'assumed:synthetic jobs in OSM buildings inside the OSM polygon'),
    ('Chakan MIDC', 'industrial', [], (73.8500, 18.7600), 0, None, 'outside the study box (lat > 18.72); Federation of Chakan Industries claims >3,000 units (TOI 2024) - not used'),
    ('Ranjangaon MIDC', 'industrial', [], (74.2500, 18.7600), 0, None, 'outside the study box; not used'),
    ('Sassoon General Hospital', 'hospital', [], (73.8710, 18.5270), 300, 3240,
     'web-source:https://indianexpress.com/article/cities/pune/diagnosing-crisis-rti-gaps-class-iv-posts-vacant-doctor-positions-sassoon-hospital-10068279/ '
     '(1,296 beds; ~2,000 OPD/day) x assumed 2.5 staff per bed'),
    ('Deenanath Mangeshkar Hospital, Erandwane', 'hospital', ['w207872391'], None, 0, 2000, 'web-source:https://www.dmhospital.org/about-hospital (800 beds) x assumed 2.5 staff/bed'),
    ('KEM Hospital, Rasta Peth', 'hospital', ['w215075307'], None, 0, 1375, 'web-source:https://www.kemhospitalpune.org/about-kem (550+ beds) x assumed 2.5 staff/bed'),
    ('Ruby Hall Clinic, Sassoon Road', 'hospital', ['w53098668'], None, 0, 1800, 'web-source:https://rubyhall.com/about-us (600 beds; 300+ consultants, 1,500 paramedical staff stated)'),
    ('Jehangir Hospital, Sassoon Road', 'hospital', ['w331500153'], None, 0, 1800, 'web-source:https://www.jehangirhospital.com/about-us/ (350 beds; 300+ consultants, 1,500 staff stated)'),
    ('YCM Hospital, Pimpri (PCMC)', 'hospital', [], (73.8060, 18.6240), 250, 1875, 'web-source:https://www.ycmhpgi.org/dean-details.php (750 beds) x assumed 2.5 staff/bed'),
    ('Savitribai Phule Pune University (main campus)', 'education', ['w995138926'], None, 0, None, 'assumed:synthetic jobs inside the OSM campus polygon; students on campus unknown (SPPU 7 lakh students are mostly in affiliated colleges)'),
    ('COEP Technological University', 'education', ['r3718263', 'w1466675207', 'w279548180'], None, 0, None, 'assumed:synthetic jobs inside the OSM campus polygons'),
    ('PICT, Dhankawadi', 'education', [], (73.8510, 18.4575), 300, None, 'assumed:synthetic jobs within 0.3 km'),
    ('Sinhgad campuses, Vadgaon-Ambegaon (SCOE, NBN STIC and others)', 'education', [], (73.8350, 18.4660), 800, None,
     'assumed:synthetic jobs within 0.8 km; group total 7,000+ employees, 70,000+ students in 12 campuses (https://cms.sinhgad.edu/sinhgad-institutes/about.aspx)'),
    ('Sinhgad campus, Narhe (SITS, SIMCA)', 'education', ['w899404945'], (73.8180, 18.4553), 500, None, 'assumed:synthetic jobs within 0.5 km'),
    ('Sinhgad campus, Kondhwa (SAOE)', 'education', [], (73.8950, 18.4440), 500, None, 'assumed:synthetic jobs within 0.5 km'),
    ('RMD Sinhgad campus, Warje', 'education', ['w1410475654'], (73.7909, 18.4892), 500, None, 'assumed:synthetic jobs within 0.5 km'),
    ('Symbiosis International University, Lavale/Hill Base', 'education', ['w206486832', 'w235139833', 'w395909426'], None, 0, None,
     'assumed:synthetic jobs inside OSM campus polygons; Symbiosis had 62,000+ students in 2025-26 across all campuses (https://www.pib.gov.in/PressReleasePage.aspx?PRID=2339481)'),
    ('Symbiosis Senapati Bapat Road / Viman Nagar campuses', 'education', ['w331478728', 'w632494949'], None, 0, None, 'assumed:synthetic jobs inside OSM campus polygons'),
    ('Market Yard (Gultekdi APMC)', 'market', ['w213830185'], None, 0, None, 'assumed:synthetic jobs in OSM buildings inside the OSM polygon'),
    ('Laxmi Road retail', 'market', [], (73.8545, 18.5145), 400, None, 'assumed:synthetic commercial-retail + mixed jobs within 0.4 km'),
    ('Tulshibaug market', 'market', [], (73.8553, 18.5135), 200, None, 'assumed:synthetic commercial-retail + mixed jobs within 0.2 km'),
    ('Pune Junction railway station', 'transport-hub', ['w151720281'], None, 0, None,
     'staff unknown; daily footfall 1,71,696 (Apr-Jun 2025, Pune railway division via https://www.hindustantimes.com/cities/pune-news/pune-railway-station-sees-surge-in-footfall-101751741055772.html)'),
    ('Shivajinagar railway station', 'transport-hub', [], (73.8513, 18.5326), 0, None, 'staff and footfall unknown'),
    ('Khadki railway station', 'transport-hub', [], (73.8421, 18.5623), 0, None, 'staff and footfall unknown'),
    ('Pimpri railway station', 'transport-hub', [], (73.8025, 18.6230), 0, None, 'staff and footfall unknown'),
    ('Chinchwad railway station', 'transport-hub', [], (73.7917, 18.6404), 0, None, 'staff and footfall unknown'),
    ('Hadapsar railway station', 'transport-hub', [], (73.9278, 18.5270), 0, None, 'staff and footfall unknown'),
    ('Pune International Airport (Lohegaon)', 'transport-hub', [], (73.9197, 18.5793), 0, 11000,
     'web-source:https://en.wikipedia.org/wiki/Pune_Airport (AAI: 1,10,05,988 passengers FY2025-26 = ~30,150/day) x assumed 1,000 on-airport jobs per million annual passengers'),
    ('Phoenix Marketcity, Viman Nagar', 'retail-mall', [], (73.9170, 18.5620), 250, None, 'assumed:synthetic retail jobs within 0.25 km'),
    ('Amanora Town Centre, Hadapsar', 'retail-mall', ['w224711847'], None, 0, None, 'assumed:synthetic jobs inside the OSM polygon'),
    ('Seasons Mall, Magarpatta', 'retail-mall', ['w251469131'], None, 0, None, 'assumed:synthetic jobs inside the OSM polygon'),
    ('Kumar Pacific Mall, Swargate', 'retail-mall', ['w168423947'], None, 0, None, 'assumed:synthetic jobs inside the OSM polygon'),
    ('Pavillion Mall, Senapati Bapat Road', 'retail-mall', [], (73.8297, 18.5333), 200, None, 'assumed:synthetic retail jobs within 0.2 km'),
    ('Westend Mall, Aundh', 'retail-mall', [], (73.8075, 18.5615), 200, None, 'assumed:synthetic retail jobs within 0.2 km'),
    ('Elpro City Square, Chinchwad', 'retail-mall', [], (73.7900, 18.6290), 200, None, 'assumed:synthetic retail jobs within 0.2 km'),
    ('PMC main building and Shivajinagar civic/court offices', 'office-govt', ['w170934917'], (73.8550, 18.5250), 500, None, 'assumed:synthetic jobs within 0.5 km'),
]


ALLOWED = {'it-park': {'office-IT', 'mixed', 'commercial-retail'}, 'industrial': {'industrial', 'mixed', 'office-IT'},
           'hospital': {'health'}, 'education': {'education'}, 'market': {'commercial-retail', 'mixed'},
           'retail-mall': {'commercial-retail', 'mixed'}, 'transport-hub': {'other', 'commercial-retail', 'mixed', 'office-IT'},
           'office-govt': {'office-IT', 'commercial-retail', 'mixed', 'other'}}
RECLASS = {'it-park': 'office-IT', 'industrial': 'industrial'}


def match_employers(B, lu):
    poly_by_id = {p['id']: p for p in lu['polygons']}
    bgrid = Grid(0.01)
    for i, b in enumerate(B):
        bgrid.add(i, b['lon'], b['lat'], b['lon'], b['lat'])
    out = []
    for name, typ, pids, pt, radius, cap, basis in E:
        found = [poly_by_id[p] for p in pids if p in poly_by_id]
        if found:
            xs = [q[0] for p in found for r in p['rings'] for q in r]; ys = [q[1] for p in found for r in p['rings'] for q in r]
            lon, lat = (pt if pt else (sum(xs) / len(xs), sum(ys) / len(ys)))
            loc_basis = 'osm-polygon:' + ','.join(p['id'] for p in found) + (' (point assumed)' if pt else ' (centroid of vertices)')
        else:
            lon, lat = pt; loc_basis = 'assumed:approximate point'
        in_box = X0 <= lon <= X1 and Y0 <= lat <= Y1
        mode = 'polygon' if (found and not radius) else ('radius' if radius else 'none')
        bidx = []
        if in_box and mode == 'polygon':
            for p in found:
                xs = [q[0] for r in p['rings'] for q in r]; ys = [q[1] for r in p['rings'] for q in r]
                seen = set()
                for i in range(int(min(xs) // 0.01), int(max(xs) // 0.01) + 1):
                    for j in range(int(min(ys) // 0.01), int(max(ys) // 0.01) + 1):
                        for bi in bgrid.b.get((i, j), ()):
                            if bi in seen:
                                continue
                            seen.add(bi); b = B[bi]
                            if b.get('inactive') or not (min(xs) <= b['lon'] <= max(xs) and min(ys) <= b['lat'] <= max(ys)):
                                continue
                            if any(pip(b['lon'], b['lat'], r) for r in p['rings']):
                                bidx.append(bi)
        elif in_box and mode == 'radius':
            dl = radius / KX + 0.01
            for i in range(int((lon - dl) // 0.01), int((lon + dl) // 0.01) + 1):
                for j in range(int((lat - dl) // 0.01), int((lat + dl) // 0.01) + 1):
                    for bi in bgrid.b.get((i, j), ()):
                        b = B[bi]
                        if b.get('inactive') or math.hypot((b['lon'] - lon) * KX, (b['lat'] - lat) * KY) > radius:
                            continue
                        if b['cls'] in ALLOWED[typ]:
                            bidx.append(bi)
                        elif typ in RECLASS and b['cls_basis'].startswith('assumed:untagged') and b['fp'] >= ASSUME['employer_untagged_reclass_min_fp_m2']:
                            b['cls'] = RECLASS[typ]; b['emp_reclass'] = True
                            b['cls_basis'] = f'assumed:large untagged building within {radius} m of {name}'
                            b['floors'] = floors_rule(b['cls'], b['fp']) if b['floors_basis'].startswith('assumed') else b['floors']
                            b['gfa'] = b['fp'] * b['floors']; b['height'] = b['floors'] * ASSUME['storey_height_m'] if b['floors_basis'].startswith('assumed') else b['height']
                            bidx.append(bi)
        bidx = sorted(set(bidx))
        out.append({'name': name, 'type': typ, 'lon': lon, 'lat': lat, 'in_box': in_box, 'loc_basis': loc_basis, 'mode': mode,
                    'radius': radius, 'cap': cap, 'basis': basis, 'bidx': bidx, 'anchored': 0.0})
    return out


def build_employers(B, EMP):
    rows = []
    for e in EMP:
        nb = len(e['bidx'])
        sj = sum(B[i]['jobs'] or 0 for i in e['bidx']); sg = sum(B[i]['gfa'] for i in e['bidx'])
        cap = e['cap']
        if cap is not None:
            cap_out, cap_basis = cap, e['basis']
        elif nb and sj >= 1:
            cap_out, cap_basis = round(sj), e['basis']
        else:
            cap_out, cap_basis = '', e['basis'] + ' -> unknown (no OSM building matched)'
        rows.append({'name': e['name'], 'type': e['type'], 'lon': round(e['lon'], 5), 'lat': round(e['lat'], 5), 'in_study_box': e['in_box'],
                     'location_basis': e['loc_basis'], 'employment_capacity': cap_out,
                     'capacity_from_web': cap is not None, 'capacity_basis': cap_basis,
                     'anchor_requested_jobs': round(e['anchored']) if cap is not None and e['in_box'] else '',
                     'synthetic_jobs_in_footprint': round(sj) if nb else '', 'synthetic_gfa_m2_in_footprint': round(sg) if nb else '',
                     'osm_buildings_matched': nb, 'match_mode': e['mode'], 'check_radius_m': e['radius'] or '',
                     'shift_timings': SHIFT[e['type']], 'label': LABEL,
                     'basis': f"capacity={cap_basis}; location={e['loc_basis']}; shifts=assumed by type"})
    cols = list(rows[0].keys())
    with open(os.path.join(ROOT, 'employers.csv'), 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=cols); w.writeheader(); w.writerows(rows)
    return rows


# ------------------------------------------------------------------------------------------------ trip rates
def build_trip_rates(totals, by_j):
    prof = json.load(open(PROFILE))
    allv = [h['share'] for h in prof['weekday']['hours']]

    def norm(v):
        s = sum(v); return [round(x / s, 5) for x in v]

    def bump(centre, sd, h):
        return math.exp(-0.5 * ((h - centre) / sd) ** 2)
    # ASSUMED departure profiles (share of the purpose's daily trips by clock hour of departure, both directions);
    # shapes set so the person-trip mix peaks 09:00-10:00 and 18:00-20:00 like the project's vehicle profile and CMP-2024
    # (morning peak 09:30-10:30, peak-hour factor 9.6%).
    hbw = norm([0.005 + 0.50 * bump(9.0, 1.0, h) + 0.08 * bump(7.0, 0.8, h) + 0.45 * bump(18.8, 1.2, h) + 0.04 * bump(15.0, 1.0, h) + 0.04 * bump(22.5, 0.8, h) for h in range(24)])
    hbe = norm([0.002 + 0.45 * bump(7.8, 0.9, h) + 0.15 * bump(10.0, 1.0, h) + 0.25 * bump(13.5, 1.0, h) + 0.30 * bump(17.0, 1.2, h) for h in range(24)])
    hbo = norm([0.01 + 0.25 * bump(10.5, 1.5, h) + 0.20 * bump(13.0, 1.5, h) + 0.45 * bump(18.5, 1.6, h) + 0.15 * bump(20.5, 1.0, h) for h in range(24)])
    nhb = norm([0.005 + 0.35 * bump(12.5, 2.2, h) + 0.25 * bump(16.0, 1.5, h) + 0.1 * bump(10.5, 1.0, h) for h in range(24)])
    hbw_out = norm([0.002 + bump(9.0, 1.0, h) + 0.15 * bump(7.0, 0.8, h) + 0.08 * bump(21.5, 1.0, h) for h in range(24)])
    hbw_ret = norm([0.002 + bump(18.8, 1.2, h) + 0.08 * bump(15.0, 1.0, h) + 0.1 * bump(7.0, 1.0, h) for h in range(24)])

    pctr_pmc, pctr_pcmc, pctr_all = 1.30, 1.17, 1.32
    purpose = {'work_business': 0.770, 'education': 0.166, 'shopping': 0.041, 'social_religious_recreation': 0.008,
               'health': 0.002, 'tourism': 0.001, 'other': 0.012}
    nhb_share = 0.08
    hb = 1 - nhb_share
    res = totals['residents']; jobs = totals['jobs']; workers = totals['workers_resident']; stud = totals['students_resident']
    seats = totals['school_seats'] + totals['college_seats']
    pctr_box = (by_j['PCMC'][0] * pctr_pcmc + (res - by_j['PCMC'][0]) * pctr_pmc) / res
    daily = res * pctr_box
    P = {'HBW': daily * hb * purpose['work_business'], 'HBE': daily * hb * purpose['education'],
         'HBO': daily * hb * (1 - purpose['work_business'] - purpose['education']), 'NHB': daily * nhb_share}
    retail_jobs = totals['jobs_retail_commercial'] + totals['jobs_mixed_other'] + totals['jobs_in_residential_class_buildings']
    rates = {
        'label': LABEL,
        'base_year': 2024,
        'units': 'person trips per weekday (one-way trip ends), all modes incl. walk and cycle unless stated',
        'sources': {
            'CMP2024': 'Updation/Revision of CMP-2018 for Pune Metropolitan Region, Final Report (Oct 2024); local copy '
                       '$URBANOS_DATA/raw/traffic-p10/pdf/cmp_pmr_update_2024_final.pdf, read with pdftotext (.txt beside it)',
            'DPR2A2B': 'Pune Metro Phase-2 Part-1 DPR (Lines 2A/2B, UMTC surveys Nov-Dec 2021), local copy dpr_phase2_part1_line2A_2B_2024.txt',
            'PMCDP': 'PMC Development Plan traffic & transportation report (2011), local copy pmc_dp_traffic_transportation_report.txt',
            'IRC106': 'IRC:106-1990 Table 1, https://archive.org/stream/gov.in.irc.106.1990/irc.gov.in.106.1990_djvu.txt (opened 2026-11-25)',
            'MAHAMETRO': 'https://www.punemetrorail.org/Daily-Ridership-Bits (daily rides, Nov 2026)',
            'PROFILE': PROFILE,
        },
        'per_capita_trip_rate': {
            'PMC_all_modes': pctr_pmc, 'PCMC_all_modes': pctr_pcmc, 'rest_of_PMR_all_modes': 1.47, 'study_area_all_modes': pctr_all,
            'PMC_motorised': 0.95, 'PCMC_motorised': 0.87, 'study_area_motorised': 0.90,
            'source': 'CMP2024 Table 2-36 (household interview survey 2024, 1% sample); Table 2-29 gives PMC 1.30 / PCMC 1.17 incl. walk & cycle',
            'used_in_box_population_weighted': round(pctr_box, 4)},
        'purpose_split_observed': {**purpose, 'basis': 'CMP2024 Table 2-37, PMC column (PCMC: work 67.5%, education 21.0%, shopping 8.0%)'},
        'non_home_based_share': {'value': nhb_share, 'basis': 'assumed: CMP2024 reports no NHB share; 8% is a typical value for '
                                 'Indian city household surveys (assumption, no source opened)'},
        'purpose_mapping': {'HBW': 'work/business', 'HBE': 'education', 'HBO': 'shopping + social/religious/recreation + health + tourism + other',
                            'NHB': 'assumed 8% of all trips, taken pro rata from every purpose',
                            'note': 'return-to-home trips are assumed to carry the purpose of the outbound trip (CMP2024 does not say)'},
        'productions': {
            'HBW_per_resident': round(P['HBW'] / res, 4), 'HBE_per_resident': round(P['HBE'] / res, 4),
            'HBO_per_resident': round(P['HBO'] / res, 4), 'NHB_per_resident': round(P['NHB'] / res, 4),
            'HBW_per_resident_worker': round(P['HBW'] / workers, 4), 'HBE_per_resident_student': round(P['HBE'] / stud, 4),
            'basis': 'derived: in-box residents x population-weighted PCTR x (1 - NHB) x purpose share; per worker / per student '
                     'divide by synthetic workers (CMP WFPR) and students (assumed 22%)',
            'check': 'HBE per student is well below 2 (a round trip): the 2024 survey PCTR looks low for students or the 22% '
                     'student share is high; use per-resident rates for production'},
        'attractions_balanced_to_productions': {
            'HBW_per_job': round(P['HBW'] / jobs, 4),
            'HBE_per_education_seat': round(P['HBE'] / seats, 4) if seats else None,
            'HBO_per_retail_or_service_job': round(P['HBO'] * 0.7 / retail_jobs, 4) if retail_jobs else None,
            'HBO_per_resident': round(P['HBO'] * 0.3 / res, 4),
            'NHB_per_job': round(P['NHB'] / jobs, 4),
            'basis': 'derived: city totals of this synthetic dataset; HBO split assumed 70% to retail/service/mixed jobs, 30% to residents '
                     '(visits); seats are synthetic floor-area capacities, so HBE per seat only balances totals'},
        'cmp2024_trip_end_model_peak_hour': {
            'production_urban': '413.389 + 0.105 * Population (R2 0.71)', 'attraction_urban': '402.005 + 0.241 * Employment (R2 0.72)',
            'production_rural': '56.207 + 0.037 * Population + 4498.13 * SpecialZone', 'attraction_rural': '581.118 + 0.072 * Emp2024 + 407.6 * SpecialZone',
            'special_zones': 'Hinjawadi, Bhorivadi, Gandhi Nagar, Bavdhan',
            'source': 'CMP2024 Table 3-13; matrices were built for the morning peak hour (09:30-10:30), peak hour factor 9.6% (CMP2024 3.x); '
                      'units not stated in the table (assumed: peak-hour person trips per zone)'},
        'daily_trips_cmp2024': {'internal_internal_by_mode_vehicle_or_person': {'TW': 5023401, 'Car': 1736236, 'IPT': 2168147, 'PT': 1457161, 'total': 10384946},
                                 'daily_trips_excluding_external': 10789895, 'source': 'CMP2024 Table 3-3 and Table 3-18 (base year 2024, motorised)'},
        'mode_share': {
            'cmp2024_all_trips': {'PMC': {'walk': 0.2675, 'cycle': 0.0037, 'two_wheeler': 0.3511, 'auto_ipt': 0.1810, 'car': 0.1001, 'bus': 0.0847 + 0.0116, 'metro': 0.0004},
                                  'PCMC': {'walk': 0.2529, 'cycle': 0.0080, 'two_wheeler': 0.3734, 'auto_ipt': 0.1377, 'car': 0.1208, 'bus': 0.0942 + 0.0130, 'metro': 0.0},
                                  'study_area': {'walk': 0.3107, 'cycle': 0.0078, 'two_wheeler': 0.3604, 'auto_ipt': 0.1295, 'car': 0.1166, 'bus': 0.0702 + 0.0046, 'metro': 0.0002},
                                  'source': 'CMP2024 Table 2-55 (bus includes company/school bus; auto_ipt = IPT incl. taxi)'},
            'cmp2024_motorised_observed': {'two_wheeler': 0.49, 'car': 0.22, 'ipt_auto_taxi': 0.17, 'public_transport': 0.13, 'source': 'CMP2024 Table 3-17'},
            'adjusted_2026_all_trips_PMC_PCMC': None,
            'adjustment_basis': 'assumed: metro 2.2-2.4 lakh rides/day in Aug-Nov 2026 (MAHAMETRO daily rides; ITDP 2026 cites 2.2 lakh) '
                                'against ~1.3 crore daily person trips (in-box residents x PCTR) = ~1.8%; taken 50% from bus, 30% from auto, 20% from two-wheeler'},
        'vehicle_occupancy': {
            'peak_screenline_2021': {'two_wheeler': 1.51, 'car_private': 2.47, 'taxi': 2.77, 'auto_3seat': 2.97, 'auto_7seat': 3.44, 'city_bus': 25.99,
                                     'source': 'DPR2A2B Table 3-24 (UMTC 2021, screen lines, peak period)'},
            'outer_cordon_2021': {'two_wheeler': 1.87, 'car_private': 3.16, 'taxi': 3.12, 'auto_3seat': 2.07, 'city_bus': 26.79, 'source': 'DPR2A2B Table 3-18'},
            'whole_day_2008': {'two_wheeler': 1.56, 'auto': 2.32, 'car': 2.91, 'taxi': 3.24, 'pmc_pcmc_bus': 35.19, 'source': 'PMCDP Table 5.8'},
            'recommended_for_model': {'two_wheeler': 1.51, 'car': 2.47, 'auto': 2.97, 'bus': 26.0,
                                      'basis': 'assumed choice: the most recent urban (screen-line) values, DPR2A2B Table 3-24'}},
        'pcu_factors': {
            'IRC106_5pct': {'two_wheeler': 0.5, 'car': 1.0, 'auto': 1.2, 'lcv': 1.4, 'bus_truck': 2.2, 'tractor_trailer': 4.0, 'cycle': 0.4, 'cycle_rickshaw': 1.5},
            'IRC106_10pct_and_above': {'two_wheeler': 0.75, 'car': 1.0, 'auto': 2.0, 'lcv': 2.0, 'bus_truck': 3.7, 'tractor_trailer': 5.0, 'cycle': 0.5, 'cycle_rickshaw': 2.0},
            'pmc_dp_2011_adopted': {'car': 1.0, 'bus': 3.0, 'auto': 0.8, 'two_wheeler': 0.5, 'lcv_minibus': 2.5, 'truck': 3.0, 'truck_trailer': 3.5, 'source': 'PMCDP Table 5.3'},
            'recommended_for_model': {'two_wheeler': 0.75, 'car': 1.0, 'auto': 2.0, 'bus': 2.2, 'lcv': 1.4, 'hcv': 2.2, 'cycle': 0.5,
                                      'basis': 'IRC106 column by Pune shares (2W, car, auto >= 10%; bus, LCV, HCV ~5%; cycles <5% -> but 0.5 kept); '
                                               'same as the app set "IRC:106-1990 Table 1, column per class by the app default mix" (backend/traffic_data/seed.py) plus cycle'}},
        'trip_length_km_cmp2024': {'PMC': {'walk': 0.44, 'cycle': 1.48, 'two_wheeler': 6.35, 'auto': 5.40, 'car': 11.48, 'pmpml_bus': 7.04},
                                   'PCMC': {'walk': 0.33, 'cycle': 0.44, 'two_wheeler': 8.16, 'auto': 4.55, 'car': 9.56, 'pmpml_bus': 8.06},
                                   'source': 'CMP2024 Table 2-38'},
        'hourly_departure_profiles': {
            'basis': 'assumed shapes (no Pune source publishes departures by purpose); constrained to peak 09:00-10:00 and 18:00-20:00 as in the '
                     'project vehicle profile and CMP2024 (AM peak 09:30-10:30, peak-hour factor 9.6%)',
            'HBW': hbw, 'HBW_from_home': hbw_out, 'HBW_to_home': hbw_ret, 'HBE': hbe, 'HBO': hbo, 'NHB': nhb,
            'all_vehicles_project_profile': [round(x, 5) for x in allv],
        },
    }
    # adjusted 2026 mode shares (PMC and PCMC only)
    adj = {}
    metro = 0.018
    for k in ('PMC', 'PCMC'):
        m = dict(rates['mode_share']['cmp2024_all_trips'][k])
        add = metro - m['metro']
        m['bus'] -= 0.5 * add; m['auto_ipt'] -= 0.3 * add; m['two_wheeler'] -= 0.2 * add; m['metro'] = metro
        adj[k] = {kk: round(v, 4) for kk, v in m.items()}
    rates['mode_share']['adjusted_2026_all_trips_PMC_PCMC'] = adj
    # weighted person-trip profile vs vehicle profile (check only)
    w = {'HBW': P['HBW'], 'HBE': P['HBE'], 'HBO': P['HBO'], 'NHB': P['NHB']}
    mix = [sum(w[k] * rates['hourly_departure_profiles'][k][h] for k in w) / sum(w.values()) for h in range(24)]
    mx = sum(mix) / 24; ma = sum(allv) / 24
    cov = sum((a - mx) * (b - ma) for a, b in zip(mix, allv))
    corr = cov / math.sqrt(sum((a - mx) ** 2 for a in mix) * sum((b - ma) ** 2 for b in allv))
    rates['hourly_departure_profiles']['check_corr_person_mix_vs_vehicle_profile'] = round(corr, 3)
    rates['hourly_departure_profiles']['check_peak_hour_share_person_mix'] = round(max(mix), 4)
    rates['daily_person_trip_productions_in_box'] = {k: round(v) for k, v in P.items()}
    return rates


def write_sources():
    outs = ['buildings.csv.gz', 'employers.csv', 'zones_synthetic.csv', 'trip_rates.json', 'build_report.json']
    src = {
        'label': LABEL,
        'built': time.strftime('%Y-%m-%d %H:%M:%S %Z'),
        'inputs': [
            {'id': 'osm_index', 'path': OSM_DB, 'what': 'OSM buildings (Geofabrik western-zone 2026-11-02, © OpenStreetMap contributors, ODbL 1.0)', 'used_for': 'footprints, building tags, levels/height'},
            {'id': 'osm_pbf', 'path': UP.OSM_PBF, 'what': 'same extract', 'used_for': 'landuse polygons and POIs (cache/osm_landuse_pois.json.gz via scripts/extract_osm_landuse.py)'},
            {'id': 'cmp2024_zones', 'path': ZONES, 'what': 'CMP-2024 Annex 2.1/2.2 zone population and employment 2024, zone points geocoded in traffic-v1 (estimated)', 'used_for': 'zone totals (exact), building-to-zone assignment'},
            {'id': 'cmp2024_report', 'path': CMP_TXT, 'url': 'see $URBANOS_DATA/raw/traffic-p10/sources.json', 'used_for': 'HH size, WFPR, PCTR, purpose split, mode share, trip-end model, Census 2011 and 2024 totals (Tables 2-29, 2-36, 2-37, 2-38, 2-55, 2-68, 3-3, 3-13, 3-17, 3-18, 11, 12)'},
            {'id': 'dpr_2a2b', 'path': UP.data('raw', 'traffic-p10', 'pdf', 'dpr_phase2_part1_line2A_2B_2024.txt'), 'used_for': 'vehicle occupancy (Tables 3-18, 3-24)'},
            {'id': 'pmc_dp_traffic', 'path': UP.data('raw', 'traffic-p10', 'pdf', 'pmc_dp_traffic_transportation_report.txt'), 'used_for': 'occupancy 2008 (Table 5.8), PCU values (Table 5.3)'},
            {'id': 'census2011_pmc_wards', 'path': CENSUS, 'used_for': 'Census 2011 PMC (old limits) population check'},
            {'id': 'hourly_profile', 'path': PROFILE, 'used_for': 'vehicle hourly profile (check of the assumed purpose profiles)'},
            {'id': 'irc106', 'url': 'https://archive.org/stream/gov.in.irc.106.1990/irc.gov.in.106.1990_djvu.txt', 'used_for': 'PCU factors Table 1 (opened 2026-11-25)'},
        ],
        'web_sources': [
            {'url': 'https://indianexpress.com/article/cities/pune/37-it-companies-left-hinjewadi-it-park-in-last-10-years-owing-to-poor-infrastructure-9364468', 'used_for': 'RGIP Hinjewadi manpower ~2,17,412 (MIDC official quoted, May 2024)', 'kind': 'press quoting MIDC'},
            {'url': 'https://hiapune.in/about-rgip.html', 'used_for': 'RGIP >3,00,000 employees (industry association)', 'kind': 'association'},
            {'url': 'https://www.eonfreezone.com/about-us', 'used_for': 'EON Free Zone ~6.2 million sq ft, ~57 acres', 'kind': 'company'},
            {'url': 'https://irpr.network/india-city/pune/magarpatta-city', 'used_for': 'Magarpatta Cybercity ~4 million sq ft office', 'kind': 'secondary'},
            {'url': 'https://indianexpress.com/article/cities/pune/pune-industrial-belt-extortion-hafta-takka-chakan-bhosari-midc-10856021/', 'used_for': 'Bhosari MIDC 3-4 lakh workers (association, Aug 2026)', 'kind': 'press'},
            {'url': 'https://indianexpress.com/article/cities/pune/diagnosing-crisis-rti-gaps-class-iv-posts-vacant-doctor-positions-sassoon-hospital-10068279/', 'used_for': 'Sassoon 1,296 beds, ~2,000 OPD/day', 'kind': 'press (RTI)'},
            {'url': 'https://www.dmhospital.org/about-hospital', 'used_for': 'Deenanath Mangeshkar 800 beds', 'kind': 'hospital'},
            {'url': 'https://www.kemhospitalpune.org/about-kem', 'used_for': 'KEM 550+ beds', 'kind': 'hospital'},
            {'url': 'https://rubyhall.com/about-us', 'used_for': 'Ruby Hall 600 beds, 300+ consultants, 1,500 paramedical', 'kind': 'hospital'},
            {'url': 'https://www.jehangirhospital.com/about-us/', 'used_for': 'Jehangir 350 beds, 300+ consultants, 1,500 staff', 'kind': 'hospital'},
            {'url': 'https://www.ycmhpgi.org/dean-details.php', 'used_for': 'YCM 750 beds', 'kind': 'PCMC institution'},
            {'url': 'https://cms.sinhgad.edu/sinhgad-institutes/about.aspx', 'used_for': 'Sinhgad 12 campuses, 7,000+ employees, 70,000+ students', 'kind': 'institution'},
            {'url': 'https://www.pib.gov.in/PressReleasePage.aspx?PRID=2339481', 'used_for': 'Symbiosis 62,000+ students 2025-26 (all campuses)', 'kind': 'official (PIB)'},
            {'url': 'https://www.hindustantimes.com/cities/pune-news/pune-railway-station-sees-surge-in-footfall-101751741055772.html', 'used_for': 'Pune station footfall 1,71,696/day (railway division data)', 'kind': 'press quoting railways'},
            {'url': 'https://en.wikipedia.org/wiki/Pune_Airport', 'used_for': 'AAI passengers FY2025-26 1,10,05,988', 'kind': 'secondary citing AAI'},
            {'url': 'https://www.punemetrorail.org/Daily-Ridership-Bits', 'used_for': 'metro daily rides (Nov 2026, ~1.5-2.7 lakh)', 'kind': 'official (Maha-Metro)'},
            {'url': 'https://timesofindia.indiatimes.com/city/pune/rain-traffic-chaos-push-metro-daily-footfall-to-2-4-lakh-in-aug-highest-for-any-month-this-year-so-far/articleshow/133690847.cms', 'used_for': 'metro average 2.39 lakh/day Aug 2026', 'kind': 'press'},
        ],
        'outputs': {o: sha256(os.path.join(ROOT, o)) for o in outs if os.path.exists(os.path.join(ROOT, o))},
    }
    with open(os.path.join(ROOT, 'sources.json'), 'w') as f:
        json.dump(src, f, indent=1)


if __name__ == '__main__':
    sys.exit(main())
