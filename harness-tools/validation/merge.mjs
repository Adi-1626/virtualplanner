// merge.mjs OUT.jsonl NAME in1.jsonl in2.jsonl ... -> one eval line (obs concatenated in record order) + score
import fs from 'fs';
import path from 'path'; import { fileURLToPath, pathToFileURL } from 'url';
// run with: node --experimental-strip-types harness-tools/validation/merge.mjs ...
// scorer = the repo's projectCheck.ts (p19-run/pc.ts was a byte-identical copy); records from $URBANOS_DATA (default ../urbanos-data)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DATA = process.env.URBANOS_DATA || path.join(REPO, '..', 'urbanos-data');
const { scoreProjectCheck } = await import(pathToFileURL(path.join(REPO, 'frontend', 'src', 'engine', 'calibration', 'projectCheck.ts')).href);
const [out, name, ...ins] = process.argv.slice(2);
let set = null, iters = null, ms = 0; const obs = [], demand = {}; const seen = new Set();
for (const f of ins) for (const l of fs.readFileSync(f, 'utf8').split('\n')) {
  if (!l.trim()) continue; const d = JSON.parse(l);
  const nm = d.eval ?? d.screen?.name; if (nm !== name) continue;
  set = d.set ?? d.screen; iters = d.iters ?? iters; ms += d.ms; Object.assign(demand, d.demand ?? {});
  for (const o of d.obs) { if (seen.has(o.id)) throw new Error('dup ' + o.id); seen.add(o.id); obs.push(o); }
}
const recs = JSON.parse(fs.readFileSync(path.join(DATA, 'estimated', 'validation-v1', 'records.json'), 'utf8')).map(r => r.id);
obs.sort((a, b) => recs.indexOf(a.record) - recs.indexOf(b.record) || a.hour - b.hour);
const score = scoreProjectCheck(obs);
fs.appendFileSync(out, JSON.stringify({ eval: name, J: score.loss, set, iters, ms, obs, demand, score, merged: ins.length }) + '\n');
const g = s => `jt ${s.jt.ok}/${s.jt.n} counts ${s.counts.gehOk}/${s.counts.n} river ${(100 * s.river.pct).toFixed(1)}%`;
console.log(name, 'n', obs.length, '| cal', g(score.calibration), '| hold', g(score.holdout), '| pass', score.pass, 'loss', score.loss?.toFixed(3));
