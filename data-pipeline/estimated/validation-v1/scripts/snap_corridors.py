"""Snap draft journey-time corridors to the local OSM index (same data the app uses) and route them.
Output: corridors.json with snapped O/D (lat,lng), route length, way ids along the route, share on the named road."""
import sqlite3, json, math, heapq, re, sys
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), '..', '..', '..')))
import urbanos_paths as UP  # noqa: E402  (URBANOS_DATA + repo-relative paths, see data-pipeline/README.md)
DB=f'file:{UP.OSM_INDEX}?mode=ro'  # was a byte-identical copy of osm_index.db (cmp 2026-11-29)
HERE=UP.data('estimated', 'validation-v1')  # reads/writes HERE/scripts/corridors_*.json in the data folder
DRIVE={'motorway','trunk','primary','secondary','tertiary','unclassified','residential','motorway_link','trunk_link','primary_link','secondary_link','tertiary_link','living_street','road'}
PEN={'residential':2.5,'living_street':4,'unclassified':1.8,'road':2,'tertiary':1.2}
c=sqlite3.connect(DB,uri=True)
def dist(a,b):  # a,b = (lon,lat)
    return math.hypot((a[0]-b[0])*111320*math.cos(math.radians(a[1])),(a[1]-b[1])*111320)
out=[]
for cor in json.load(open(f'{HERE}/scripts/corridors_draft.json')):
    rx=re.compile(cor['re'],re.I)
    (olat,olon),(dlat,dlon)=cor['o'],cor['d']
    pad=0.015
    q=c.execute('select w.id,w.tags,w.geometry from ways w join ways_rtree r on r.id=w.id where r.max_lon>=? and r.min_lon<=? and r.max_lat>=? and r.min_lat<=?',
        (min(olon,dlon)-pad,max(olon,dlon)+pad,min(olat,dlat)-pad,max(olat,dlat)+pad)).fetchall()
    G={}; named=set(); wayinfo={}
    for wid,tags,geom in q:
        t=json.loads(tags); hw=t.get('highway','')
        if hw not in DRIVE: continue
        if t.get('access') in ('private','no') or t.get('motor_vehicle') in ('private','no'): continue
        nm=' '.join(str(t.get(k,'')) for k in ('name','name:en','ref','alt_name'))
        isn=bool(rx.search(nm))
        if isn: named.add(wid)
        wayinfo[wid]=(t.get('name') or t.get('ref') or '',hw)
        pts=[tuple(p) for p in json.loads(geom)]
        ow=t.get('oneway') in ('yes','1','true') or t.get('junction')=='roundabout' or hw in('motorway',)
        rev=t.get('oneway')=='-1'
        f=(0.6 if isn else 1.0)*PEN.get(hw,1.0)
        for a,b in zip(pts,pts[1:]):
            L=dist(a,b)
            if not rev: G.setdefault(a,[]).append((b,L,L*f,wid))
            if not ow or rev: G.setdefault(b,[]).append((a,L,L*f,wid))
    def snap(lat,lon,prefer):
        best=None
        for wid,tags,geom in q:
            if prefer and wid not in named: continue
            if wid not in wayinfo: continue
            for p in json.loads(geom):
                d=dist((lon,lat),p)
                if p and tuple(p) in G and (best is None or d<best[0]): best=(d,tuple(p),wid)
        return best
    so=snap(olat,olon,True) or snap(olat,olon,False); sd=snap(dlat,dlon,True) or snap(dlat,dlon,False)
    # Dijkstra
    pq=[(0,so[1])]; D={so[1]:0}; prev={}
    while pq:
        cst,u=heapq.heappop(pq)
        if u==sd[1]: break
        if cst>D.get(u,1e18): continue
        for v,L,w,wid in G.get(u,[]):
            nc=cst+w
            if nc<D.get(v,1e18): D[v]=nc; prev[v]=(u,L,wid); heapq.heappush(pq,(nc,v))
    if sd[1] not in prev:
        print('NO ROUTE',cor['id']); out.append({**cor,'error':'no route'}); continue
    u=sd[1]; L=0; Ln=0; ways=[]
    while u!=so[1]:
        p,l,wid=prev[u]; L+=l; Ln+=l if wid in named else 0
        if not ways or ways[-1]!=wid: ways.append(wid)
        u=p
    ways.reverse()
    names=[]
    for w in ways:
        n=wayinfo[w][0]
        if n and (not names or names[-1]!=n): names.append(n)
    rec={**cor,'o_snap':[so[1][1],so[1][0]],'d_snap':[sd[1][1],sd[1][0]],'snap_m':[round(so[0]),round(sd[0])],'route_m':round(L),'named_share':round(Ln/L,2),'way_ids':ways,'via':names[:8]}
    out.append(rec)
    print(f"{cor['id']:42s} {L/1000:5.2f} km named {Ln/L:4.0%} snap {so[0]:.0f}/{sd[0]:.0f} m  via {' > '.join(names[:5])}")
json.dump(out,open(f'{HERE}/scripts/corridors_snapped.json','w'),indent=1)
