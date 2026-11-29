import fs from 'fs'; import v8 from 'v8';
import path from 'path'; import { fileURLToPath } from 'url';
// cache folder: $URBANOS_P16_CACHES, else $URBANOS_RUNS/p16-run, else ../urbanos-runs/p16-run next to the repo (harness-tools/README.md)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CACHES = process.env.URBANOS_P16_CACHES || path.join(process.env.URBANOS_RUNS || path.join(REPO, '..', 'urbanos-runs'), 'p16-run');
let n=0,mis=0; const ex={};
for (const f of fs.readdirSync(CACHES).filter(x=>/^c\d\.cache$/.test(x))) for (const b of v8.deserialize(fs.readFileSync(path.join(CACHES, f)))) {
 for (const id of new Set(b.area.segments.map(s=>s.roadId))) { const r=b.roads.get(id); const t=r?.osmProvenance?.originalTags??{}; if(!/^(trunk|primary|secondary|tertiary)(_link)?$/.test(t.highway??'')||!t.lanes) continue;
  n++; if (parseInt(t.lanes)!==r.laneCount) { mis++; const k=`${t.highway} ow=${t.oneway} lanes=${t.lanes} fw=${t['lanes:forward']} lc=${r.laneCount} isOW=${r.isOneWay}`; ex[k]=(ex[k]??0)+1; } } }
console.log(n, mis, JSON.stringify(Object.entries(ex).sort((a,b)=>b[1]-a[1]).slice(0,8)));
