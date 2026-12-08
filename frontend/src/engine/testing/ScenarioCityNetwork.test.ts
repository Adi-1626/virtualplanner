import { describe, expect, it } from 'vitest';
import type { RoadObject } from '../objects/types';
import { StudyAreaExplorer, type DrivableObject } from '../simulation/StudyAreaExplorer';
import { decodeSyntheticDemand, syntheticAreaPlan, cityHourTotals, type SyntheticDemandDoc } from '../demand/syntheticDemand';
import { overlayScenario } from '../demand/scenarioSkeleton';
import { scenarioDelta } from '../simulation/scenarioDelta';
import { cordonOf } from '../simulation/AreaDemand';

/**
 * Scenario-aware city network (demand/scenarioSkeleton.ts; docs/urbanos/AUDIT_2026-11/SIM_SCENARIO_ASSIGNMENT.md §3).
 *
 * A river city: North Road (y 0) and South Road (y -800), crossed only by Old Bridges at x ±4000. Zone WN lies on North
 * Road at x -2500, zone ES on South Road at x +2500. The study area is North Road x -1000..1000; the proposal builds a
 * bridge from North Road x 0 straight across. On the asset's fixed skeleton the WN -> ES trip goes round by the west
 * bridge (8.8 km) and never touches the bridge; on the proposal's city network it takes the new bridge (5.8 km) and
 * crosses the study area from North Road to South Road. The zone OD is the same in both.
 */

const K = 111320 * Math.cos(18.5 * Math.PI / 180);
type P3 = [number, number, number];
const pt = (x: number, y = 0, z = 0): P3 => [73.8 + x / K, 18.5 + y / 111320, z];
const road = (id: string, pts: [number, number][], extra: Partial<RoadObject> = {}) =>
  ({ id, type: 'road', name: id, coordinates: pts.map(p => pt(...p)), roadClass: 'arterial', laneCount: 4, laneWidth: 3.5, speedLimit: 50, connectedJunctions: [], scenarioId: 'base', ...extra } as RoadObject);

const XS = [-4000, -2500, -1000, 0, 1000, 2500, 4000];
function baseRoads(): DrivableObject[] {
  const out: DrivableObject[] = [];
  for (let i = 0; i + 1 < XS.length; i++) {
    out.push(road(`n${i}`, [[XS[i], 0], [XS[i + 1], 0]], { name: 'North Road' }));
    out.push(road(`s${i}`, [[XS[i], -800], [XS[i + 1], -800]], { name: 'South Road' }));
  }
  // Side streets at the junctions so the roads go on beyond the study area
  for (const x of XS.slice(1, -1)) { out.push(road(`nc${x}`, [[x, 0], [x, 1500]], { roadClass: 'collector', name: `NC${x}` })); out.push(road(`sc${x}`, [[x, -800], [x, -2300]], { roadClass: 'collector', name: `SC${x}` })); }
  out.push(road('old_w', [[-4000, 0], [-4000, -800]], { name: 'Old Bridge West' }), road('old_e', [[4000, 0], [4000, -800]], { name: 'Old Bridge East' }));
  return out;
}
const NEW_BRIDGE = road('new_bridge', [[0, 0], [0, -800]], { name: 'New Bridge', scenarioId: 'prop' });

const b64 = (a: ArrayBufferView) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64');
const at = (h: number) => { const v = Array(24).fill(0); v[h] = 1; return v; };

/** The skeleton: the same two roads and the two old bridges (nodes 0..6 north, 7..13 south), 1 km = 120 s. */
function doc(): SyntheticDemandDoc {
  const from: number[] = [], to: number[] = [], tds: number[] = [];
  const link = (a: number, b: number, m: number) => { from.push(a, b); to.push(b, a); tds.push(m * 1.2, m * 1.2); };
  for (let i = 0; i + 1 < XS.length; i++) { link(i, i + 1, XS[i + 1] - XS[i]); link(7 + i, 8 + i, XS[i + 1] - XS[i]); }
  link(0, 7, 800); link(6, 13, 800);
  const xs = [...XS, ...XS], ys = [...XS.map(() => 0), ...XS.map(() => -800)];
  const n = 2;
  const zeros = new Float64Array(n), full = new Float64Array(n).fill(100);
  const P = ['HBW', 'HBE', 'HBO', 'NHB', 'FRT'] as const;
  const gravity = Object.fromEntries(P.map(p => [p, { alpha: 0, beta: 0, trips: 0, a: b64(p === 'HBW' ? full : zeros), b: b64(p === 'HBW' ? full : zeros) }]));
  const weight = { walk: 0, cycle: 0, two_wheeler: 1, auto: 0, car: 0, bus: 0, metro: 0 }, lenKm = { walk: 5, cycle: 5, two_wheeler: 5, auto: 5, car: 5, bus: 5, metro: 5 };
  const zone = (id: string, x: number, y: number) => ({ id, name: id, kind: 'internal' as const, lon: pt(x, y)[0], lat: pt(x, y)[1], juris: 'PMC', res: 1000, jobs: 1000, svc: 0, seats: 0, ind: 0 });
  return {
    schema: 'twincity.synthetic_demand/v1', id: 'river_test', label: 'synthetic', status: 'synthetic', labelText: 'synthetic test', built: '', baseYear: 2024,
    zones: [zone('WN', -2500, 200), zone('ES', 2500, -1000)],
    endWeights: { HBW: { P: { res: 1 }, A: { jobs: 1 } }, HBE: { P: { res: 1 }, A: { seats: 1 } }, HBO: { P: { res: 1 }, A: { svc: 1 } }, NHB: { P: { jobs: 1 }, A: { jobs: 1 } }, FRT: { P: { ind: 1 }, A: { ind: 1 } } },
    impedance: { n, timeS: b64(new Uint16Array([60, 900, 900, 60])), distDam: b64(new Uint16Array(4).fill(500)) },
    gravity: gravity as SyntheticDemandDoc['gravity'],
    productions: Object.fromEntries(P.map(p => [p, b64(p === 'HBW' ? new Float64Array(n).fill(20000) : zeros)])) as SyntheticDemandDoc['productions'],
    attractions: Object.fromEntries(P.map(p => [p, b64(p === 'HBW' ? new Float64Array(n).fill(20000) : zeros)])) as SyntheticDemandDoc['attractions'],
    modeSplit: { params: { PMC: { weight, lenKm }, PMR: { weight, lenKm } } },
    occupancy: { two_wheeler: 1, car: 1, auto: 1, bus: 1 }, pcu: { two_wheeler: 0.75 },
    hourly: Object.fromEntries(P.map(p => [p, { out: at(9), ret: at(18) }])) as SyntheticDemandDoc['hourly'],
    skeleton: {
      n: xs.length, lon: b64(Int32Array.from(xs, (x, i) => Math.round(pt(x, ys[i])[0] * 1e6))), lat: b64(Int32Array.from(xs, (x, i) => Math.round(pt(x, ys[i])[1] * 1e6))),
      from: b64(Uint16Array.from(from)), to: b64(Uint16Array.from(to)), timeDs: b64(Uint16Array.from(tds)), cls: b64(Uint8Array.from(from, () => 0)), classes: ['primary'],
      connectors: [[[1, 10]], [[12, 10]]],
    },
  };
}

const area = (roads: DrivableObject[]) => new StudyAreaExplorer().explore(roads, Math.random(), { seedRoadIds: ['n2', 'n3'], rangeMeters: 1000, direction: 'both' });
/** veh/h of the plan's through trips that enter on North Road and leave on South Road (they need a crossing inside the area). */
const crossing = (plan: ReturnType<typeof syntheticAreaPlan>) => (plan?.trips ?? []).filter(t => t.part === 'through' && Math.abs(t.from[1] - 18.5) * 111320 < 50 && Math.abs(t.to[1] - (18.5 - 800 / 111320)) * 111320 < 50)
  .reduce((n, t) => n + t.vehiclesPerHour, 0);

describe('scenario-aware city network (synthetic city routes on the proposal\'s roads)', () => {
  const city = decodeSyntheticDemand(doc());
  const base = baseRoads(), prop = [...base, NEW_BRIDGE];
  const delta = scenarioDelta(base, prop);

  it('the delta names the built road; no change gives the same city object and an empty key', () => {
    expect(delta.added.map(r => r.id)).toEqual(['new_bridge']);
    expect(delta.removed).toHaveLength(0);
    const none = scenarioDelta(base, base);
    expect(none.key).toBe('');
    expect(overlayScenario(city, none).city).toBe(city);
  });

  it('adds the bridge to the city network joined at both ends, and keeps the zone OD exactly', () => {
    const { city: c2, report } = overlayScenario(city, delta);
    expect(report.added).toHaveLength(1);
    expect(report.added[0].joins).toEqual(['node', 'node']);
    expect(c2.skeleton.from.length).toBe(city.skeleton.from.length + 2);
    expect(cityHourTotals(c2, 9, {}).veh).toBeCloseTo(cityHourTotals(city, 9, {}).veh, 9);
  });

  it('on the fixed skeleton no trip crosses the study area by the new bridge; on the proposal\'s city network the WN -> ES trip does', () => {
    const roads = new Map(prop.map(r => [r.id, r]));
    const a = area(prop);
    const fixed = syntheticAreaPlan(city, a, roads, [], { hour: 9 });
    const aware = syntheticAreaPlan(overlayScenario(city, delta).city, a, roads, [], { hour: 9 });
    expect(crossing(fixed)).toBe(0);
    expect(crossing(aware)).toBeGreaterThan(1000);
  });

  it('removing a road takes its links out of the city network', () => {
    const closed = scenarioDelta(base, base.filter(r => r.id !== 'old_w'));
    const { report } = overlayScenario(city, closed);
    expect(report.removedLinks).toBe(2);
  });

  it('a local street is not added to the city main-road network (reported as skipped)', () => {
    const local = { ...NEW_BRIDGE, id: 'lane', roadClass: 'local' } as RoadObject;
    const { report } = overlayScenario(city, scenarioDelta(base, [...base, local]));
    expect(report.added).toHaveLength(0);
    expect(report.skipped[0].reason).toMatch(/local/);
  });
});

describe('area estimate: a road the proposal builds gets no class-typical flow of its own at the study-area edge', () => {
  it('a new arterial leaving the area carries no edge flow; the same road as an existing one does', () => {
    const base = baseRoads();
    // A new arterial north from North Road x 500, crossing a local street at y 1500 and going on beyond the study area
    const spur = road('spur', [[500, 0], [500, 1500]], { name: 'New Spur', scenarioId: 'prop' });
    const spur2 = road('spur2', [[500, 1500], [500, 3000]], { name: 'New Spur', scenarioId: 'prop' });
    const lane = road('lane', [[0, 1500], [500, 1500], [1000, 1500]], { name: 'Lane', roadClass: 'local' });
    // split North Road at x 500 so the spur joins it
    const roads = base.filter(r => r.id !== 'n3').concat(road('n3a', [[0, 0], [500, 0]], { name: 'North Road' }), road('n3b', [[500, 0], [1000, 0]], { name: 'North Road' }), spur, spur2, lane);
    const a = new StudyAreaExplorer().explore(roads, Math.random(), { seedRoadIds: ['n2', 'n3a'], rangeMeters: 1000, direction: 'both' });
    const m = new Map(roads.map(r => [r.id, r]));
    const onSpur = (pts: ReturnType<typeof cordonOf>) => pts.filter(p => p.roadId === 'spur2').reduce((n, p) => n + p.inVph + p.outVph, 0);
    expect(onSpur(cordonOf(a, m))).toBeGreaterThan(0);
    expect(onSpur(cordonOf(a, m, undefined, undefined, new Set(['spur', 'spur2'])))).toBe(0);
  });
});
