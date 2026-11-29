import fs from 'fs'; import v8 from 'v8';
import path from 'path'; import { fileURLToPath } from 'url';
// cache folder: $URBANOS_P16_CACHES, else $URBANOS_RUNS/p16-run, else ../urbanos-runs/p16-run next to the repo (harness-tools/README.md)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CACHES = process.env.URBANOS_P16_CACHES || path.join(process.env.URBANOS_RUNS || path.join(REPO, '..', 'urbanos-runs'), 'p16-run');
const MAIN=/^(trunk|primary|secondary|tertiary)$/; const T={};
for (const f of ['c1.cache','c4.cache','c7.cache']) for (const b of v8.deserialize(fs.readFileSync(path.join(CACHES, f)))) {
  const segRoads=new Set(b.area.segments.map(s=>s.roadId));
  for (const id of segRoads){const r=b.roads.get(id);const t=r?.osmProvenance?.originalTags??{};if(!MAIN.test(t.highway??''))continue;
   const k=`${t.highway} ow=${r.isOneWay} tag_oneway=${t.oneway??'-'} lanesTag=${t.lanes??'-'} lc=${r.laneCount}`;T[k]=(T[k]??0)+1;}
}
Object.entries(T).sort((a,b)=>b[1]-a[1]).slice(0,40).forEach(x=>console.log(x[1],x[0]));
const b=v8.deserialize(fs.readFileSync(path.join(CACHES, 'c1.cache')))[0]; const r=[...b.roads.values()].find(r=>r.osmProvenance?.originalTags?.highway==='tertiary'&&!r.osmProvenance.originalTags.lanes);
console.log(JSON.stringify({...r, geometry:undefined, points:undefined, sections:r.sections?.length}).slice(0,1500));
