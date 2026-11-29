"""dump_db.py [DB] [OUT]: city objects of a COPY of the project database -> the JSON the harnesses read (VAL24_DB / P13_DB / P16_DB).
Defaults: DB = $URBANOS_RUNS/p9-run/db/twincity.db (read-only), OUT = $URBANOS_VAL_DB. Never point DB at backend/twincity.db's live copy while the app runs."""
import sqlite3,json,sys
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.abspath(_os.path.join(_os.path.dirname(__file__), '..')))
import harness_paths as HP  # noqa: E402  (URBANOS_RUNS / URBANOS_DATA / repo paths, see harness-tools/README.md)
DB=sys.argv[1] if len(sys.argv)>1 else HP.runs('p9-run','db','twincity.db'); OUT=sys.argv[2] if len(sys.argv)>2 else HP.VAL_DB
c=sqlite3.connect(f'file:{DB}?mode=ro',uri=True)
out=[]
for id_,t,n,l,s,g,p,ca,ua in c.execute("select * from city_objects"):
    o={'id':id_,'type':t,'name':n,'layerId':l,'scenarioId':s,'coordinates':json.loads(g)}
    o.update(json.loads(p or '{}'))
    out.append(o)
json.dump({'objects':out},open(OUT,'w'))
print(len(out))
