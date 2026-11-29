# validation-v1 record check (copied 2026-11-29 from the p14-final run folder; see ../../CHANGELOG.md). Read-only.
import sqlite3,json,csv,math
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), '..', '..', '..', '..')))
import urbanos_paths as UP  # noqa: E402  (URBANOS_DATA + repo-relative paths, see data-pipeline/README.md)
osm=sqlite3.connect(f'file:{UP.OSM_INDEX}?mode=ro',uri=True)
def geo(w):
    r=osm.execute('select tags,geometry from ways where id=?',(w,)).fetchone(); return (json.loads(r[0]),json.loads(r[1])) if r else ({},[])
def brg(g):
    (x0,y0),(x1,y1)=g[0],g[-1]; return math.degrees(math.atan2((x1-x0)*math.cos(math.radians(y0)),y1-y0))%360
def dirs(t,g):
    if not g: return []
    b=brg(g); o=t.get('oneway','no')
    if t.get('junction')=='roundabout': return ['rb']
    if o=='yes': return [b]
    if o=='-1': return [(b+180)%360]
    return [b,(b+180)%360]
def opp(a,b): d=abs((a-b+180)%360-180); return d>120
allw=None
def near_ways(g,pad=80):
    global allw
    if allw is None:
        allw=[]
        for i,t,gg in osm.execute('select id,tags,geometry from ways'):
            t=json.loads(t)
            if 'highway' not in t: continue
            gg=json.loads(gg); xs=[p[0] for p in gg]; ys=[p[1] for p in gg]
            allw.append((i,t,gg,min(xs),max(xs),min(ys),max(ys)))
    xs=[p[0] for p in g]; ys=[p[1] for p in g]; d=pad/111320
    return [w for w in allw if w[3]<=max(xs)+d and w[4]>=min(xs)-d and w[5]<=max(ys)+d and w[6]>=min(ys)-d]
def mind(g1,g2):
    return min(math.hypot((a[0]-b[0])*111320*math.cos(math.radians(a[1])),(a[1]-b[1])*111320) for a in g1 for b in g2)
for r in csv.DictReader(open(UP.data('estimated', 'validation-v1', 'counts.csv'))):
    ws=[int(w) for w in r['osm_ways'].split()]
    B=[];G={}
    for w in ws:
        t,g=geo(w); G[w]=(t,g); B+=[x for x in dirs(t,g) if x!='rb']
    both=any(opp(a,b) for a in B for b in B)
    if both: continue
    # candidates: same road class, oneway, opposite bearing, within 60 m of a counted way
    cands=set()
    for w in ws:
        t,g=G[w]
        for (i,tt,gg,*_) in near_ways(g):
            if i in ws or tt.get('highway')!=t.get('highway'): continue
            if not any(opp(a,b) for a in dirs(tt,gg) if a!='rb' for b in B): continue
            dd=mind(g,gg)
            if dd<60: cands.add((i,tt.get('name',''),tt.get('oneway','no'),round(dd)))
    print(r['record_id'],r['site_name'],'ONE DIRECTION ONLY; candidates:',sorted(cands,key=lambda c:c[3])[:8])
