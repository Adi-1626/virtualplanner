import type { SyntheticCity } from './syntheticDemand';
import type { ScenarioDelta } from '../simulation/scenarioDelta';
import type { DrivableObject } from '../simulation/StudyAreaExplorer';
import { centrelineLength } from '../objects/centreline';

/**
 * Scenario-aware city network (docs/urbanos/AUDIT_2026-11/SIM_SCENARIO_ASSIGNMENT.md §3).
 *
 * The synthetic city model routes every zone pair on a FIXED main-road skeleton from its asset (17,303 nodes, 30,870
 * directed links, OSM trunk..tertiary). Which trips cross a study area, and where they enter and leave it, comes from
 * those city paths (syntheticDemand.areaPaths). A proposal's road was therefore invisible at city scale: a new bridge
 * could only carry trips that already crossed the study area on today's roads (ProposedRoadAttraction.test.ts, river
 * case: 0 veh/h under frozen demand).
 *
 * This overlays the proposal's road changes on the skeleton, so the city paths (free-flow and the congested MSA
 * iterations) are recomputed on the proposal's network while the zone OD stays exactly the same:
 *  - a road the proposal builds, of collector class or above (local streets are not part of the skeleton), becomes a
 *    link in each direction it can be driven, joined where its ends meet the skeleton (a node within JOIN_M, else a
 *    point on a link within JOIN_M, which splits the link), else by an access link to the nearest skeleton node within
 *    ACCESS_M at ACCESS_KMH (the local streets between, ASSUMED); its time is its length at the skeleton's own median
 *    running speed for that class (capped at the road's speed limit), so it is neither faster nor slower than the
 *    skeleton's comparable roads;
 *  - a road the proposal removes takes away the skeleton links lying along it (both ends and the middle within
 *    REMOVE_M of its centreline);
 *  - a road the proposal reshapes is removed and added again.
 * Lane edits do not change the skeleton (its capacities are by class, skeletonCapacityPcu); intermediate at-grade
 * crossings of a new road are not joined (only its ends). Both are stage-1 limits, listed in the report.
 *
 * OFF by default (SCENARIO_CITY_NETWORK.enabled): it changes the synthetic demand of a proposal (never of the existing
 * city), and the synthetic model itself is opt-in and not validated as a predictor (DEMAND_P14.md).
 */
export const SCENARIO_CITY_NETWORK = {
  enabled: false,
  /** A new road's end this close to a skeleton node or link joins it (m): the skeleton is a simplified centreline. */
  joinM: 40,
  /** Beyond joinM, an end within this distance of a skeleton node reaches it over local streets (m, ASSUMED). */
  accessM: 400,
  /** Speed on those local streets (km/h, ASSUMED). */
  accessKmh: 20,
  /** A skeleton link lies along a removed road when its ends and middle are this close to the road's centreline (m). */
  removeM: 25,
};

/** Sets the experimental scenario-aware city network flag at runtime (never persisted). */
export function setScenarioCityNetworkEnabled(on: boolean): void {
  SCENARIO_CITY_NETWORK.enabled = on;
}

/** Skeleton (OSM) class a drawn road of an app class corresponds to; null: not part of the skeleton. */
const SKELETON_CLASS: Record<string, string | null> = { highway: 'trunk', arterial: 'primary', collector: 'tertiary', local: null };

export interface OverlayReport {
  added: { roadId: string; name: string; skeletonClass: string; lengthM: number; minutes: number; joins: ('node' | 'link' | 'access' | 'none')[] }[];
  skipped: { roadId: string; name: string; reason: string }[];
  removedLinks: number;
  limits: string[];
}

const M = 111320;
const dist = (a: readonly number[], b: readonly number[]) => Math.hypot((a[0] - b[0]) * M * Math.cos(((a[1] + b[1]) / 2) * Math.PI / 180), (a[1] - b[1]) * M);
/** Distance (m) from p to segment ab, and the share t along it. */
function toSegment(p: readonly number[], a: readonly number[], b: readonly number[]): { d: number; t: number } {
  const k = Math.cos(p[1] * Math.PI / 180) * M;
  const ax = (a[0] - p[0]) * k, ay = (a[1] - p[1]) * M, bx = (b[0] - p[0]) * k, by = (b[1] - p[1]) * M;
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  const t = l2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0;
  return { d: Math.hypot(ax + t * dx, ay + t * dy), t };
}
const toPolyline = (p: readonly number[], line: readonly (readonly number[])[]) => {
  let d = Infinity;
  for (let i = 0; i + 1 < line.length; i++) d = Math.min(d, toSegment(p, line[i], line[i + 1]).d);
  return line.length === 1 ? dist(p, line[0]) : d;
};

function csr(n: number, key: ArrayLike<number>): { start: Int32Array; edge: Int32Array } {
  const start = new Int32Array(n + 1);
  for (let e = 0; e < key.length; e++) start[key[e] + 1]++;
  for (let i = 0; i < n; i++) start[i + 1] += start[i];
  const fill = start.slice(0, n), edge = new Int32Array(key.length);
  for (let e = 0; e < key.length; e++) edge[fill[key[e]]++] = e;
  return { start, edge };
}

/** Median running speed (m/s) of the skeleton's links of each class. */
const speedCache = new WeakMap<SyntheticCity, Map<string, number>>();
function classSpeeds(city: SyntheticCity): Map<string, number> {
  let m = speedCache.get(city);
  if (m) return m;
  const sk = city.skeleton, by = new Map<string, number[]>();
  for (let e = 0; e < sk.from.length; e++) {
    const t = sk.time[e];
    if (!(t > 0)) continue;
    const u = sk.from[e], v = sk.to[e], d = dist([sk.lon[u], sk.lat[u]], [sk.lon[v], sk.lat[v]]);
    if (d < 50) continue;
    const c = sk.classes[sk.cls[e]] ?? 'tertiary';
    (by.get(c) ?? by.set(c, []).get(c)!).push(d / t);
  }
  m = new Map([...by].map(([c, xs]) => { xs.sort((a, b) => a - b); return [c, xs[Math.floor(xs.length / 2)]]; }));
  speedCache.set(city, m);
  return m;
}

const overlayCache = new WeakMap<SyntheticCity, Map<string, { city: SyntheticCity; report: OverlayReport }>>();

/** The city model with the proposal's road changes on its skeleton (the same object when the delta is empty). */
export function overlayScenario(city: SyntheticCity, delta: ScenarioDelta): { city: SyntheticCity; report: OverlayReport } {
  const limits = ['Lane edits do not change the city network (its capacities are by road class).', 'A new road joins the city network at its ends only (not where it crosses other roads part-way).'];
  if (!delta.key) return { city, report: { added: [], skipped: [], removedLinks: 0, limits } };
  let memo = overlayCache.get(city);
  if (!memo) { memo = new Map(); overlayCache.set(city, memo); }
  const hit = memo.get(delta.key);
  if (hit) return hit;

  const sk = city.skeleton, cfg = SCENARIO_CITY_NETWORK;
  const lon = [...sk.lon], lat = [...sk.lat];
  const from: number[] = [...sk.from], to: number[] = [...sk.to], time: number[] = [...sk.time], cls: number[] = [...sk.cls];
  const classes = [...sk.classes];
  const alive: boolean[] = from.map(() => true);
  const report: OverlayReport = { added: [], skipped: [], removedLinks: 0, limits };
  const classIndex = (c: string) => { let i = classes.indexOf(c); if (i < 0) { classes.push(c); i = classes.length - 1; } return i; };
  const pointOf = (i: number) => [lon[i], lat[i]];

  // 1. Removed and reshaped roads take away the skeleton links along them
  const gone = [...delta.removed, ...delta.changed.map(([before]) => before)];
  for (const r of gone) {
    const line = r.coordinates;
    if (line.length < 2) continue;
    for (let e = 0; e < from.length; e++) {
      if (!alive[e]) continue;
      const a = pointOf(from[e]), b = pointOf(to[e]);
      if (toPolyline(a, line) > cfg.removeM || toPolyline(b, line) > cfg.removeM) continue;
      if (toPolyline([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], line) > cfg.removeM) continue;
      alive[e] = false; report.removedLinks++;
    }
  }

  // 2. Added and reshaped roads become links, joined at their ends
  const speeds = classSpeeds(city);
  const join = (p: readonly number[]): { node: number; extraS: number; how: 'node' | 'link' | 'access' | 'none' } => {
    let bn = -1, bd = Infinity;
    for (let i = 0; i < lon.length; i++) { const d = dist(p, pointOf(i)); if (d < bd) { bd = d; bn = i; } }
    if (bn >= 0 && bd <= cfg.joinM) return { node: bn, extraS: 0, how: 'node' };
    // a point part-way along a link: split it (and its reverse) there
    let be = -1, bt = 0, bld = Infinity;
    for (let e = 0; e < from.length; e++) {
      if (!alive[e]) continue;
      const s = toSegment(p, pointOf(from[e]), pointOf(to[e]));
      if (s.d < bld) { bld = s.d; be = e; bt = s.t; }
    }
    if (be >= 0 && bld <= cfg.joinM && bt > 0 && bt < 1) {
      const u = from[be], v = to[be], a = pointOf(u), b = pointOf(v);
      const w = lon.length;
      lon.push(a[0] + (b[0] - a[0]) * bt); lat.push(a[1] + (b[1] - a[1]) * bt);
      const split = (e: number, share: number) => {
        alive[e] = false;
        const x = from[e], y = to[e];
        from.push(x, w); to.push(w, y); time.push(time[e] * share, time[e] * (1 - share)); cls.push(cls[e], cls[e]); alive.push(true, true);
      };
      split(be, bt);
      for (let e = 0; e < from.length; e++) if (alive[e] && from[e] === v && to[e] === u) { split(e, 1 - bt); break; }
      return { node: w, extraS: 0, how: 'link' };
    }
    if (bn >= 0 && bd <= cfg.accessM) {
      const w = lon.length;
      lon.push(p[0]); lat.push(p[1]);
      const t = bd / (cfg.accessKmh / 3.6);
      const c = classIndex('access');
      from.push(w, bn); to.push(bn, w); time.push(t, t); cls.push(c, c); alive.push(true, true);
      return { node: w, extraS: 0, how: 'access' };
    }
    const w = lon.length;
    lon.push(p[0]); lat.push(p[1]);
    return { node: w, extraS: 0, how: 'none' };
  };
  const built = [...delta.added, ...delta.changed.map(([, after]) => after)];
  for (const r of built) {
    const x = r as DrivableObject & { roadClass?: string; speedLimit?: number; isOneWay?: boolean; name?: string };
    const skc = SKELETON_CLASS[x.roadClass ?? 'arterial'];
    if (skc === null || skc === undefined) { report.skipped.push({ roadId: r.id, name: x.name ?? r.id, reason: `${x.roadClass ?? 'unknown'} class: not part of the city main-road network` }); continue; }
    const line = r.coordinates;
    if (line.length < 2) { report.skipped.push({ roadId: r.id, name: x.name ?? r.id, reason: 'no length' }); continue; }
    const lengthM = centrelineLength(line);
    const v = Math.min(speeds.get(skc) ?? speeds.get('primary') ?? 8, (x.speedLimit ?? 50) / 3.6);
    const t = lengthM / v;
    const a = join(line[0]), b = join(line[line.length - 1]);
    const c = classIndex(skc);
    from.push(a.node); to.push(b.node); time.push(t); cls.push(c); alive.push(true);
    if (!x.isOneWay) { from.push(b.node); to.push(a.node); time.push(t); cls.push(c); alive.push(true); }
    report.added.push({ roadId: r.id, name: x.name ?? r.id, skeletonClass: skc, lengthM: Math.round(lengthM), minutes: Math.round(t / 6) / 10, joins: [a.how, b.how] });
  }

  const keep = from.map((_, e) => e).filter(e => alive[e]);
  const n = lon.length;
  if (n > 65535) throw new Error('scenario city network: too many nodes for the skeleton format');
  const F = Uint16Array.from(keep, e => from[e]), Tt = Uint16Array.from(keep, e => to[e]);
  const out = csr(n, F), inn = csr(n, Tt);
  const skeleton = { ...sk, n, lon: Float64Array.from(lon), lat: Float64Array.from(lat), from: F, to: Tt, time: Float64Array.from(keep, e => time[e]), cls: Uint8Array.from(keep, e => cls[e]), classes,
    outStart: out.start, outEdge: out.edge, inStart: inn.start, inEdge: inn.edge };
  const result = { city: { ...city, skeleton }, report };
  memo.set(delta.key, result);
  return result;
}
