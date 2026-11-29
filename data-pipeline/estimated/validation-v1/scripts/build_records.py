"""Build the p13 project-check records (journey times + published counts), with the 50/50 stratified split (seed 13).
Outputs: counts.csv (traceable count records), records.json (what the harness reads), split.json."""
import csv, json, random, sqlite3, math
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), '..', '..', '..')))
import urbanos_paths as UP  # noqa: E402  (URBANOS_DATA + repo-relative paths, see data-pipeline/README.md)
HERE=UP.data('estimated', 'validation-v1')
RAW=UP.data('raw', 'traffic-p10')
OFFICIAL_OVERLAP={'SL_15':'cmp08_mhatre','SL_16':'cmp08_sambhaji','SL_17':'cmp08_shinde','SL_18':'cmp08_shivaji','SL_19':'cmp08_rajaram','SL_08':'cmp08_sancheti_rob (same rail crossing)'}
GROWTH=1.045; YEARS=5
# Divided / twin carriageways (record fix 2026-11-25, CHANGELOG.md): the DPR count is the site total of every carriageway.
# SL_21 Mundhwa (Magarpatta) river bridge is four one-way bridge carriageways (two each way); p10's anchor matched only
# 116839303 (one northbound carriageway), so the record compared a two-way total with one direction. SL_23 is Harris Bridge
# + New Harris Bridge, two parallel divided bridges: the model count adds the bridges (one cross-section per direction on
# each), instead of taking the busier of the two in each direction. CARRIAGEWAYS lists the physically separate roads.
EXTRA_WAYS={'SL_21':[756417284,568009405,756417279]}
CARRIAGEWAYS={'SL_21':[[116839303,568009405],[756417284,756417279]],
              'SL_23':[[210757924,815894884,125858140],[1271725041,812626924,812614247,812635519]]}
osm=sqlite3.connect(f'file:{UP.OSM_INDEX}?mode=ro',uri=True)  # was a byte-identical copy of osm_index.db (cmp 2026-11-29)
def bbox(ways,pad_m=250):
    xs=[];ys=[]
    for w in ways:
        r=osm.execute('select geometry from ways where id=?',(w,)).fetchone()
        if r:
            for x,y in json.loads(r[0]): xs.append(x); ys.append(y)
    if not xs: return None
    dy=pad_m/111320; dx=dy/math.cos(math.radians(sum(ys)/len(ys)))
    return {'minLng':min(xs)-dx,'minLat':min(ys)-dy,'maxLng':max(xs)+dx,'maxLat':max(ys)+dy}
def hw(w):
    r=osm.execute('select tags from ways where id=?',(w,)).fetchone(); return json.loads(r[0]).get('highway','') if r else ''
def model_hour(ph):  # '0945-1045' -> hour holding most of the interval
    a=ph.replace(':','').split('-')[0].strip().zfill(4); h,m=int(a[:2]),int(a[2:]); return h+1 if m>=30 else h
dpr={r['site_id']:r for r in csv.DictReader(open(f'{RAW}/csv/dpr2021_counts_screenline_cordon_midblock_tmc.csv'))}
anchors=list(csv.DictReader(open(UP.data('estimated', 'traffic-v1', 'anchors.csv'))))
counts=[]
for a in anchors:
    aid=a['anchor_id']; pre=aid.split('_')[0]
    if not (pre.startswith('SL') or pre.startswith('MB') or pre.startswith('OC')) or '_26' in aid: continue  # Yerwada 1+2 combined (two peak hours): skipped
    sid=f'{pre[:2]}_{pre[2:]}'
    d=dpr.get(sid)
    if not d or a['source_year']!='2021': continue
    tot=float(d['total_vehicles_16or24h']); nmt=float(d['c_NMT'] or 0); pv=float(d['peak_vehicles'])
    motor=pv*(1-nmt/tot) if tot else pv
    ways=[int(w) for w in a['osm_ways'].split()]+EXTRA_WAYS.get(sid,[])
    counts.append(dict(record_id='cnt_'+sid.lower(),site_id=sid,site_name=d['site_name'],count_type=d['type'],kind=a['kind'],osm_ways=' '.join(map(str,ways)),
        osm_highway=hw(ways[0]),survey_year=2021,peak_hour=d['peak_hour'],model_hour=model_hour(d['peak_hour']),peak_vehicles_counted=int(pv),nmt_share=round(nmt/tot,4) if tot else 0,
        peak_motor_vehicles_2021=round(motor),growth_to_2026=round(GROWTH**YEARS,3),target_motor_vehicles_2026=round(motor*GROWTH**YEARS),
        both_directions='yes (site total)',overlaps_official_site=OFFICIAL_OVERLAP.get(sid,''),
        source='Maha-Metro Pune Metro Phase-2 DPR Part 1 (2024), UMTC primary surveys, videographic, typical working day, Nov-Dec 2021',
        url='https://www.punemetrorail.org/download/DPR01.pdf',pdf_page=d['peak_pdf_page'],accessed='2026-11-23 (PDF retrieved, read with pdftotext); compiled 2026-11-25',
        method='peak-hour vehicles x (1 - NMT share of the survey total) = motor vehicles; x 1.045^5 to 2026 (growth assumption carried from the p10 estimated dataset); OSM ways matched in p10 (anchors.csv)',
        label='published-study count (Maha-Metro DPR survey 2021), factored to 2026: estimated; not part of the app official count set',
        date_gap_flag='count 2021 vs model 2026: 5 years, factored (assumption)',
        carriageways=';'.join(' '.join(map(str,g)) for g in CARRIAGEWAYS.get(sid,[])),
        record_fix='2026-11-25: other carriageways added (CHANGELOG.md)' if sid in EXTRA_WAYS else '2026-11-25: twin bridges added per bridge (CHANGELOG.md)' if sid in CARRIAGEWAYS else ''))
# Kureshi 2026 / NICMAR 2025 west-Pune junction counts are NOT used: they set the default edge flow per lane (AreaDemand.ts)
with open(f'{HERE}/counts.csv','w',newline='') as f:
    w=csv.DictWriter(f,fieldnames=list(counts[0].keys())); w.writeheader(); w.writerows(counts)
jts={}
for r in csv.DictReader(open(f'{HERE}/journey_times.csv')): jts.setdefault(r['corridor_id'],[]).append(r)
C={c['id']:c for c in json.load(open(f'{HERE}/scripts/corridors_snapped.json'))}
# ---- split: 50/50 stratified, seed 13 ----
rng=random.Random(13)
def split(items,stratum,area):
    out={}; groups={}
    for it in items: groups.setdefault(stratum(it),[]).append(it)
    flip=0
    for k in sorted(groups):
        g=groups[k][:]; rng.shuffle(g); g.sort(key=area)
        for i,it in enumerate(g): out[it]= 'calibration' if (i+flip)%2==0 else 'holdout'
        flip+=len(g)%2  # keep the totals balanced across strata
    return out
clsgrp=lambda h: 'trunk' if h.startswith(('trunk','motorway')) else 'primary' if h.startswith('primary') else 'secondary_or_lower'
jsplit=split(list(jts),lambda i:clsgrp(C[i]['cls']),lambda i:C[i]['area'])
CB={c['record_id']:c for c in counts}
csplit=split(list(CB),lambda i:clsgrp(CB[i]['osm_highway']),lambda i:CB[i]['kind'])
records=[]
for cid,rows in jts.items():
    c=C[cid]
    records.append({'id':cid,'kind':'jt','split':jsplit[cid],'roadClass':clsgrp(c['cls']),'area':c['area'],'seedRoadIds':[f'osm_{w}' for w in c['way_ids']],'loadBox':bbox(c['way_ids']),'range':2000,
      'hours':[int(r['hour']) for r in rows],'jt':{'o':c['o_snap'],'d':c['d_snap'],'googleKm':{r['hour']:float(r['route_km_google']) for r in rows},
      'targetMin':{r['hour']:float(r['point_min']) for r in rows},'rangeMin':{r['hour']:[float(r['typical_low_min']),float(r['typical_high_min'])] for r in rows}}})
for c in counts:
    ways=[int(w) for w in c['osm_ways'].split()]
    records.append({'id':c['record_id'],'kind':'count','split':csplit[c['record_id']],'roadClass':clsgrp(c['osm_highway']),'area':c['kind'],'seedRoadIds':[f'osm_{w}' for w in ways],'loadBox':bbox(ways),'range':2000,
      'hours':[c['model_hour']],'count':{'ways':ways,'target':c['target_motor_vehicles_2026'],'target2021':c['peak_motor_vehicles_2021'],'hour':c['model_hour'],'overlapsOfficial':c['overlaps_official_site'],**({'carriageways':[[int(w) for w in g.split()] for g in c['carriageways'].split(';')]} if c['carriageways'] else {})}})
json.dump(records,open(f'{HERE}/records.json','w'),indent=1)
json.dump({'seed':13,'method':'50/50 within strata (journey times: OSM class group of the corridor; counts: OSM class group of the counted way), seeded shuffle then ordered by area (journey times: city sector; counts: river / rail / arterial / cordon), alternating; both periods of a corridor stay together; decided 2026-11-25 before any tuning run',
  'journey_times':jsplit,'counts':csplit},open(f'{HERE}/split.json','w'),indent=1)
from collections import Counter
print(len(counts),'counts', Counter((r['kind'],r['split']) for r in records))
print(Counter((r['kind'],r['roadClass'],r['split']) for r in records))
