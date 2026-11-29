// supplyscan.mjs: per area, main roads (trunk/primary/secondary + links) in the area segments: share with OSM lanes tag,
// laneCount used, oneway, maxspeed/width tags. Evidence for p19 supply-error check (read-only on p16 caches).
import fs from 'fs'; import v8 from 'v8';
import path from 'path'; import { fileURLToPath } from 'url';
// cache folder: $URBANOS_P16_CACHES, else $URBANOS_RUNS/p16-run, else ../urbanos-runs/p16-run next to the repo (harness-tools/README.md)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CACHES = process.env.URBANOS_P16_CACHES || path.join(process.env.URBANOS_RUNS || path.join(REPO, '..', 'urbanos-runs'), 'p16-run');
const MAIN=/^(trunk|primary|secondary|tertiary)(_link)?$/; const out={};
for (const f of fs.readdirSync(CACHES).filter(x=>/^c\d\.cache$/.test(x))) {
  for (const b of v8.deserialize(fs.readFileSync(path.join(CACHES, f)))) {
    const segRoads=new Set(b.area.segments.map(s=>s.roadId)); const st={};
    for (const id of segRoads) { const r=b.roads.get(id); const t=r?.osmProvenance?.originalTags??{}; const h=t.highway; if(!h||!MAIN.test(h)) continue;
      const k=h.replace('_link',''); const s=st[k]??={n:0,lanesTag:0,laneCnt:{},oneway:0,maxspeed:0,width:0,lanesTagVals:{}};
      s.n++; if(t.lanes){s.lanesTag++; s.lanesTagVals[t.lanes]=(s.lanesTagVals[t.lanes]??0)+1;} s.laneCnt[(r.isOneWay?'1w':'2w')+r.laneCount]=(s.laneCnt[(r.isOneWay?'1w':'2w')+r.laneCount]??0)+1;
      if(r.isOneWay)s.oneway++; if(t.maxspeed)s.maxspeed++; if(t.width||t.est_width)s.width++; }
    out[b.rec.id]=st; }
}
fs.writeFileSync('supplyscan.json',JSON.stringify(out,null,1));
const tot={}; for (const st of Object.values(out)) for (const [k,s] of Object.entries(st)) { const T=tot[k]??={n:0,lanesTag:0,laneCnt:{},maxspeed:0,width:0}; T.n+=s.n;T.lanesTag+=s.lanesTag;T.maxspeed+=s.maxspeed;T.width+=s.width; for(const [c,v] of Object.entries(s.laneCnt))T.laneCnt[c]=(T.laneCnt[c]??0)+v; }
console.log(JSON.stringify(tot,null,0));
