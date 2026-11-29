# validation-v1 record check (copied 2026-11-29 from the p14-final run folder; see ../../CHANGELOG.md). Read-only.
import sqlite3,json,csv,math
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), '..', '..', '..', '..')))
import urbanos_paths as UP  # noqa: E402  (URBANOS_DATA + repo-relative paths, see data-pipeline/README.md)
osm=sqlite3.connect(f'file:{UP.OSM_INDEX}?mode=ro',uri=True)
def geo(w):
    r=osm.execute('select tags,geometry from ways where id=?',(w,)).fetchone(); return (json.loads(r[0]),json.loads(r[1])) if r else ({},[])
def xy(p,lat0): return (p[0]*111320*math.cos(math.radians(lat0)),p[1]*111320)
for r in csv.DictReader(open(UP.data('estimated', 'validation-v1', 'counts.csv'))):
    ws=[int(w) for w in r['osm_ways'].split()]
    W=[(w,)+geo(w) for w in ws]; W=[x for x in W if x[2]]
    lat0=W[0][2][0][1]
    # road axis = first->last over all points
    pts=[xy(p,lat0) for _,_,g in W for p in g]
    (x0,y0),(x1,y1)=pts[0],pts[-1]
    # principal axis
    mx=sum(p[0] for p in pts)/len(pts); my=sum(p[1] for p in pts)/len(pts)
    sxx=sum((p[0]-mx)**2 for p in pts); syy=sum((p[1]-my)**2 for p in pts); sxy=sum((p[0]-mx)*(p[1]-my) for p in pts)
    th=0.5*math.atan2(2*sxy,sxx-syy); ux,uy=math.cos(th),math.sin(th)
    info=[]
    for w,t,g in W:
        P=[xy(p,lat0) for p in g]
        s=[(p[0]-mx)*ux+(p[1]-my)*uy for p in P]; n=[-(p[0]-mx)*uy+(p[1]-my)*ux for p in P]
        d=1 if s[-1]>s[0] else -1
        o=t.get('oneway','no'); dd='both' if o not in('yes','-1') else (d if o=='yes' else -d)
        info.append((w,dd,min(s),max(s),sum(n)/len(n)))
    flag=[]
    for i in range(len(info)):
        for j in range(i+1,len(info)):
            a,b=info[i],info[j]
            if a[1]==b[1] and a[1]!='both':
                ov=min(a[3],b[3])-max(a[2],b[2])
                if ov>30 and abs(a[4]-b[4])>6: flag.append((a[0],b[0],round(ov),round(abs(a[4]-b[4]))))
    if flag: print(r['record_id'],r['site_name'],'PARALLEL same-direction pairs (overlap m, offset m):',flag)
