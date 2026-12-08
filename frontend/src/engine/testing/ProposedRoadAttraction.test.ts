import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { ObjectManager } from '../objects/ObjectManager';
import { HistoryManager } from '../history/HistoryManager';
import { EditingEngine } from '../editing/EditingEngine';
import type { CityObject, RoadObject } from '../objects/types';
import { filterObjectsForScenario } from '../scenarios/scenarioFilter';
import { isDrivable, type DrivableObject } from '../simulation/StudyAreaExplorer';
import { SimulationMode } from '../simulation/SimulationMode';

/**
 * Baseline-versus-proposal experiments for a proposed road (docs/urbanos/AUDIT_2026-11/SIM_SCENARIO_ASSIGNMENT.md §2).
 *
 * Controlled networks, driven through the engine calls the UI makes (Design draw -> Simulate select road -> Save
 * baseline -> Compare), default demand model (area estimate: cordon flows by road class, no buildings), one seed:
 *  - corridor: a 2 km two-lane main road (one lane each way) between six-lane approaches, overloaded by its through
 *    traffic, and a proposed four-lane bypass 400 m north joining it at both ends of the bottleneck. Controls: the same
 *    bypass 40 m short of the main road (not joined); a 6 km detour joined at both ends, at full and at 25 % demand.
 *  - river: two arterials 800 m apart across a river whose only crossings are 3.5 km away (outside the study area),
 *    and a proposed bridge between them in the middle of the studied road. Today's (frozen) area demand has no trip
 *    that needs the bridge, because the trips that would use it enter the city network outside the area: the
 *    architectural gap (no scenario-aware city-level assignment feeding the area cut).
 *
 * With URBANOS_EVIDENCE_DIR set, the measured figures are written there as bypass_experiment.json.
 */

const LAT0 = 18.53;
const kx = 111320 * Math.cos(LAT0 * Math.PI / 180);
type P3 = [number, number, number];
const pt = (x: number, y: number, z = 0): P3 => [73.85 + x / kx, LAT0 + y / 111320, z];
const T = 'Mon 2026-11-09 5:30 AM IST (UTC+05:30)';
const line = (x0: number, x1: number, y: number, step = 250): P3[] => { const out: P3[] = []; for (let x = x0; x <= x1; x += step) out.push(pt(x, y)); return out; };
const vline = (x: number, y0: number, y1: number, step = 250): P3[] => { const out: P3[] = []; for (let y = y0; y <= y1; y += step) out.push(pt(x, y)); return out; };
const road = (id: string, coords: P3[], extra: Partial<RoadObject> = {}): RoadObject => ({
  id, type: 'road', name: id, layerId: 'roads', scenarioId: 'base', coordinates: coords, roadClass: 'arterial', width: 7, laneCount: 2, laneWidth: 3.5,
  hasDivider: false, dividerWidth: 0, hasFootpath: false, footpathWidth: 0, speedLimit: 50, isOneWay: false, trafficCapacity: 2000, connectedJunctions: [],
  createdAt: T, updatedAt: T, ...extra,
} as RoadObject);

const MAIN6 = { name: 'Main Road', laneCount: 6, width: 21, hasDivider: true, dividerWidth: 2, speedLimit: 50 } as const;
const ART4 = { laneCount: 4, width: 14, hasDivider: true, dividerWidth: 2, speedLimit: 50 } as const;
const COLL = { roadClass: 'collector', speedLimit: 40 } as const;
/**
 * Main road x -4000..4000 at y 0: six-lane divided approaches (|x| > 1000) and a two-lane bottleneck between.
 * North–south collectors at x ±2000 and ±3000 cross it, and a ring road closes the outer network (no dead ends), so the
 * study area's edge is crossed by roads that go on beyond it, as in a real city (a road that dead-ends inside the range
 * puts its whole length in the area and gives no edge crossing, hence no through traffic).
 */
const corridorCity = (): CityObject[] => [
  road('main_w2', line(-4000, -3000, 0, 500), MAIN6), road('main_w1', line(-3000, -2000, 0, 500), MAIN6), road('main_w', line(-2000, -1000, 0, 500), MAIN6),
  road('main_c', line(-1000, 1000, 0, 250), { name: 'Main Road', laneCount: 2, width: 7, speedLimit: 50 }),
  road('main_e', line(1000, 2000, 0, 500), MAIN6), road('main_e1', line(2000, 3000, 0, 500), MAIN6), road('main_e2', line(3000, 4000, 0, 500), MAIN6),
  road('ns_w2', vline(-3000, -3000, 3000, 500), { name: 'Far West Collector', ...COLL }),
  road('ns_w', vline(-2000, -3000, 3000, 500), { name: 'West Collector', ...COLL }),
  road('ns_e', vline(2000, -3000, 3000, 500), { name: 'East Collector', ...COLL }),
  road('ns_e2', vline(3000, -3000, 3000, 500), { name: 'Far East Collector', ...COLL }),
  road('ring_n', line(-4000, 4000, 3000, 500), { name: 'Ring Road', ...COLL }),
  road('ring_s', line(-4000, 4000, -3000, 500), { name: 'Ring Road', ...COLL }),
  road('ring_w', vline(-4000, -3000, 3000, 500), { name: 'Ring Road', ...COLL }),
  road('ring_e', vline(4000, -3000, 3000, 500), { name: 'Ring Road', ...COLL }),
];

/**
 * River between y -800 and y 0. North Road (y 0) and South Road (y -800), four-lane arterials x -4000..4000, cut into
 * pieces at collectors every 1000 m (x ±500, ±1500, ±2500) that run away from the river to an outer ring. The only
 * crossings are Old Bridges at x ±3500. The studied road is North Road x -500..500.
 */
const riverCity = (): CityObject[] => {
  const xs = [-4000, -2500, -1500, -500, 500, 1500, 2500, 4000];
  const out: CityObject[] = [];
  for (let i = 0; i + 1 < xs.length; i++) {
    out.push(road(i === 3 ? 'north_c' : `north_${i}`, line(xs[i], xs[i + 1], 0, xs[i + 1] - xs[i] <= 1000 ? 250 : 500), { name: 'North Road', ...ART4 }));
    out.push(road(`south_${i}`, line(xs[i], xs[i + 1], -800, xs[i + 1] - xs[i] <= 1000 ? 250 : 500), { name: 'South Road', ...ART4 }));
  }
  for (const x of [-2500, -1500, -500, 500, 1500, 2500]) {
    out.push(road(`nc_${x}`, vline(x, 0, 2500, 500), { name: `North Collector ${x}`, ...COLL }));
    out.push(road(`sc_${x}`, vline(x, -3300, -800, 500), { name: `South Collector ${x}`, ...COLL }));
  }
  out.push(road('ring_n', line(-4000, 4000, 2500, 500), { name: 'Ring Road', ...COLL }), road('ring_s', line(-4000, 4000, -3300, 500), { name: 'Ring Road', ...COLL }));
  out.push(road('ring_wn', vline(-4000, 0, 2500, 500), { name: 'Ring Road', ...COLL }), road('ring_ws', vline(-4000, -3300, -800, 500), { name: 'Ring Road', ...COLL }));
  out.push(road('ring_en', vline(4000, 0, 2500, 500), { name: 'Ring Road', ...COLL }), road('ring_es', vline(4000, -3300, -800, 500), { name: 'Ring Road', ...COLL }));
  out.push(road('old_bridge_w', vline(-3500, -800, 0, 400), { name: 'Old Bridge West', ...ART4 }), road('old_bridge_e', vline(3500, -800, 0, 400), { name: 'Old Bridge East', ...ART4 }));
  // the bridges meet the river roads at x ±3500: give those roads a vertex there
  for (const o of out) if (o.type === 'road' && (o.id === 'north_0' || o.id === 'south_0' || o.id === 'north_6' || o.id === 'south_6')) {
    const r = o as RoadObject, y = r.id.startsWith('north') ? 0 : -800;
    r.coordinates = (r.id.endsWith('_0') ? line(-4000, -2500, y, 500) : line(2500, 4000, y, 500));
  }
  return out;
};

const P = 'prop_bypass';
type Variant = 'bypass' | 'disconnected' | 'detour' | 'river_bridge';
interface Case { city: () => CityObject[]; seed: string; rangeM: number; studied: string; draw: P3[]; scale?: number }
const CASES: Record<string, Case> = {
  // joins the main road exactly at both ends of the bottleneck (x ±1000)
  bypass: { city: corridorCity, seed: 'main_c', rangeM: 1500, studied: 'main_c', draw: [pt(-1000, 0), pt(-1000, 400), pt(1000, 400), pt(1000, 0)] },
  // the same line ending 40 m short of the main road at both ends (outside the 6 m join tolerance)
  disconnected: { city: corridorCity, seed: 'main_c', rangeM: 1500, studied: 'main_c', draw: [pt(-1000, 40), pt(-1000, 400), pt(1000, 400), pt(1000, 40)] },
  // joins at both ends but goes 2.5 km north first (about 6 km against 2 km)
  detour: { city: corridorCity, seed: 'main_c', rangeM: 1500, studied: 'main_c', draw: [pt(-1000, 0), pt(-1000, 2500), pt(1000, 2500), pt(1000, 0)] },
  detour_25pct: { city: corridorCity, seed: 'main_c', rangeM: 1500, studied: 'main_c', draw: [pt(-1000, 0), pt(-1000, 2500), pt(1000, 2500), pt(1000, 0)], scale: 0.25 },
  // a new bridge from the middle of the studied North Road straight across to South Road
  river_bridge: { city: riverCity, seed: 'north_c', rangeM: 1000, studied: 'north_c', draw: [pt(0, 0), pt(0, -800)] },
};

function setup(city: () => CityObject[]) {
  vi.spyOn(EditingEngine.prototype, 'fetchSavedAreas').mockResolvedValue();
  const om = new ObjectManager();
  for (const k of Object.getOwnPropertyNames(ObjectManager.prototype).filter(n => /^sync(Post|Delete|Changes)/.test(n))) {
    if (typeof (om as any)[k] === 'function') vi.spyOn(om as any, k).mockResolvedValue(undefined);
  }
  (om as any).deletedOsm = new Set<string>();
  om.addMultiple(city(), true);
  const history = new HistoryManager(om);
  const editing = new EditingEngine(om, history, undefined, {} as any);
  return { om, history, editing };
}
afterEach(() => vi.restoreAllMocks());

/** veh/h on a road: the busiest of its links in each direction, summed over the two directions. */
function roadVph(link: Map<string, number>, roadId: string): number {
  const fwd: number[] = [], bwd: number[] = [];
  for (const [id, v] of link) if (id.startsWith(`${roadId}_`) || id === roadId) (id.endsWith('_bwd') ? bwd : fwd).push(v);
  return Math.round((fwd.length ? Math.max(...fwd) : 0) + (bwd.length ? Math.max(...bwd) : 0));
}
const roadIdsOf = (om: ObjectManager, sid: string, before: Set<string>) => om.viewOf(sid).filter(o => !before.has(o.id) && isDrivable(o as CityObject)).map(o => o.id);
const r0 = (v: number) => Math.round(v);

async function experiment(name: string) {
  const c = CASES[name];
  const { om, editing } = setup(c.city);
  om.setActiveScenario(P);
  const sid = P;
  const mode = new SimulationMode(() => filterObjectsForScenario(om.viewOf(sid), sid).filter(isDrivable) as DrivableObject[], null, null, () => ({ buildings: [] }),
    () => Promise.reject(new Error('no counts')), null, null);
  mode.analysisSeeds = [42];
  mode.enter();
  mode.setRange(c.rangeM);
  mode.selectRoad(c.seed, false);
  if (c.scale) mode.setDemandSettings({ hypotheticalScale: c.scale });
  const base = await mode.captureBaseline(600);
  expect(base, mode.getState().comparison.staleReason ?? 'baseline').toBeTruthy();
  const plan = (mode as any).baselinePlan;
  const baseArea = mode.getState().area!;
  const before = new Set(om.viewOf(sid).map(o => o.id));

  // Draw the proposed road in the proposal the way Design does (arterial: 4 lanes divided, 60 km/h)
  editing.roadClass = 'arterial' as any;
  editing.setMode('draw_road' as any);
  for (const p of c.draw) editing.addDrawingPoint(p);
  editing.finalizeDrawing(P);
  editing.setMode('select' as any);
  const newIds = roadIdsOf(om, sid, before);
  expect(newIds.length).toBeGreaterThan(0);
  mode.networkChanged();
  await new Promise(r => setTimeout(r, 400));
  const area = mode.getState().area!;
  const problems = area.problems.filter(p => p.roadIds.some(id => newIds.includes(id))).map(p => `${p.kind}: ${p.title}`);
  const current = await mode.runComparison();
  const sc = mode.getState().comparison;
  expect(current, sc.staleReason ?? 'comparison').toBeTruthy();
  const b = sc.baseline!.analysis.result, a = current!.analysis.result;
  const res = sc.result!;
  // The proposal analysed on its own (not frozen): the area estimate recompiled on the proposal's area and network
  const livePlan = mode.studyPlan();
  await mode.runAnalysis();
  const live = mode.getState().analysis.output?.result;
  const areaGrowthNote = mode.getState().analysis.areaGrowthNote;
  const pick = (ds: { label: string; before: number | null; after: number | null; unit: string }[]) => ds.map(d => ({ label: d.label, before: d.before === null ? null : Math.round(d.before * 10) / 10, after: d.after === null ? null : Math.round(d.after * 10) / 10, unit: d.unit }));
  const per = (x: { perSeed: { completedTrips: number; meanTravelTimeS: number | null; servedShare: number }[] }) => ({ completedTrips: x.perSeed.map(s => s.completedTrips), meanTravelTimeS: x.perSeed.map(s => s.meanTravelTimeS === null ? null : r0(s.meanTravelTimeS)), servedShare: x.perSeed.map(s => Math.round(s.servedShare * 1000) / 1000) });
  const out = {
    case: name,
    hypotheticalScale: c.scale ?? 1,
    frozenDemand: { trips: plan.trips.length, vph: r0(plan.provenance.vehiclesPerHour), cordonPoints: plan.provenance.components?.cordonPoints, throughVph: r0(plan.provenance.components?.through ?? 0) },
    studyArea: { baseSegments: baseArea.segments.length, proposalSegments: area.segments.length, baseBoundary: baseArea.boundary.length, proposalBoundary: area.boundary.length },
    newRoadIds: newIds,
    newRoadInStudyArea: newIds.some(id => area.segments.some(s => s.roadId === id)),
    newRoadProblems: problems,
    frozenComparison: {
      assignment: {
        studiedRoadVph: { before: roadVph(b.areaLinkVph, c.studied), after: roadVph(a.areaLinkVph, c.studied) },
        newRoadVph: Math.max(0, ...newIds.map(id => roadVph(a.areaLinkVph, id))),
        relativeGap: { before: b.assignment.relativeGap, after: a.assignment.relativeGap },
        unroutedVph: { before: r0(b.assignment.unroutedVph), after: r0(a.assignment.unroutedVph) },
        totalVehHours: { before: r0(b.assignment.totalVehHours), after: r0(a.assignment.totalVehHours) },
        overCapacityLinks: { before: b.assignment.overCapacityLinks, after: a.assignment.overCapacityLinks },
      },
      corridorMicroSim: { newRoadVph: Math.max(0, ...newIds.map(id => roadVph(a.linkVph, id))), before: per(b), after: per(a) },
      kind: res.kind, verdict: res.verdict, inputsMatched: res.inputs?.matched,
      section: pick(res.section), network: pick(res.network), area: pick(res.area),
      newRoads: res.newRoads?.map(r => ({ name: r.roadName, after: r0(r.after), vcAfter: Math.round(r.vcAfter * 100) / 100 })),
      newBottlenecks: res.newBottlenecks.length,
      caveats: res.caveats,
    },
    proposalAnalysedAlone: {
      demandVph: livePlan ? r0(livePlan.provenance.vehiclesPerHour) : null,
      cordonPoints: livePlan?.provenance.components?.cordonPoints ?? null,
      newRoadVph: live ? Math.max(0, ...newIds.map(id => roadVph(live.areaLinkVph, id))) : null,
      studiedRoadVph: live ? roadVph(live.areaLinkVph, c.studied) : null,
      areaGrowthNote,
    },
  };
  mode.dispose();
  return out;
}

const evidence: Record<string, unknown> = {};
afterAll(() => {
  const dir = process.env.URBANOS_EVIDENCE_DIR;
  if (dir) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'bypass_experiment.json'), JSON.stringify(evidence, null, 2)); }
});

describe('Proposed road attraction (frozen demand, default area-estimate model)', () => {
  it('corridor: a joined bypass takes a share of the through traffic and the overloaded main road carries less', async () => {
    const r = await experiment('bypass');
    evidence.bypass = r;
    const f = r.frozenComparison;
    expect(r.newRoadInStudyArea).toBe(true);
    expect(f.kind).toBe('infrastructure');
    expect(f.inputsMatched).toBe(true);
    expect(f.assignment.newRoadVph).toBeGreaterThan(500);
    expect(f.assignment.studiedRoadVph.after).toBeLessThan(0.75 * f.assignment.studiedRoadVph.before);
    expect(f.assignment.unroutedVph.after).toBe(0);
    expect(f.caveats.some(x => x.includes('beyond the existing city'))).toBe(false);
  }, 240000);

  it('corridor control: the bypass 40 m short of the main road carries nothing and changes nothing', async () => {
    const r = await experiment('disconnected');
    evidence.disconnected = r;
    expect(r.frozenComparison.assignment.newRoadVph).toBe(0);
    expect(r.frozenComparison.assignment.studiedRoadVph.after).toBe(r.frozenComparison.assignment.studiedRoadVph.before);
  }, 240000);

  it('corridor control: a 6 km detour is used only while the main road is loaded far beyond capacity', async () => {
    const full = await experiment('detour');
    const quarter = await experiment('detour_25pct');
    evidence.detour = full;
    evidence.detour_25pct = quarter;
    // Overloaded (v/c > 2 on the bottleneck): BPR equilibrium sends traffic round even a 3x longer route
    expect(full.frozenComparison.assignment.newRoadVph).toBeGreaterThan(0);
    // At a quarter of that demand the bottleneck is under capacity: the detour stays (nearly) empty, correctly
    expect(quarter.frozenComparison.assignment.newRoadVph).toBeLessThan(0.05 * quarter.frozenComparison.assignment.studiedRoadVph.before + 1);
  }, 480000);

  it('river: a new bridge in the studied area gets no traffic under frozen area demand (the trips that would use it enter the city network outside the area)', async () => {
    const r = await experiment('river_bridge');
    evidence.river_bridge = r;
    expect(r.newRoadInStudyArea).toBe(true);
    // ARCHITECTURAL GAP (documented, not a pass criterion for the model): no trip of the frozen area demand needs the bridge
    expect(r.frozenComparison.assignment.newRoadVph).toBe(0);
    // A3: comparison caveat appears when the study area grows beyond the baseline boundary
    expect(r.frozenComparison.caveats.some(x => x.includes('beyond the existing city'))).toBe(true);
    // Analysed alone, the proposal's area takes in South Road and class-typical edge flows there: demand that was not in the baseline
    expect(r.proposalAnalysedAlone.demandVph).toBeGreaterThan(r.frozenDemand.vph);
  }, 240000);
});
