import { afterEach, describe, expect, it, vi } from 'vitest';
import { ObjectManager } from '../objects/ObjectManager';
import { HistoryManager } from '../history/HistoryManager';
import { EditingEngine } from '../editing/EditingEngine';
import type { CityObject, RoadObject } from '../objects/types';
import { filterObjectsForScenario } from '../scenarios/scenarioFilter';
import { isDrivable, StudyAreaExplorer, type DrivableObject } from '../simulation/StudyAreaExplorer';
import { SimulationMode } from '../simulation/SimulationMode';
import { junctionAt } from '../editing/junctionEdits';
import { estimatedJunctionControlLabel } from '../simulation/junctionControlLabel';
import { inferredSignalPoints } from '../simulation/indianSupply';

/**
 * Regression tests for the defects found in the AGY + Claude integration review
 * (docs/urbanos/AUDIT_2026-11/AGY_CLAUDE_INTEGRATION_REVIEW.md §2).
 *
 * D1: a proposal analysed on its own (no baseline) with getBaseRoads set (as TwinCityEngine sets it). The A3 area-growth
 * note explored the existing city's roads with the shared StudyAreaExplorer: a studied road that the proposal builds is
 * not in the existing city, so the explore threw and the finished analysis was turned into an error; and the shared
 * explorer's road index was replaced by the base roads under revision 0.
 */

const LAT0 = 18.53;
const kx = 111320 * Math.cos(LAT0 * Math.PI / 180);
type P3 = [number, number, number];
const pt = (x: number, y: number, z = 0): P3 => [73.85 + x / kx, LAT0 + y / 111320, z];
const T = 'Mon 2026-11-09 5:30 AM IST (UTC+05:30)';
const line = (x0: number, x1: number, y: number, step = 250): P3[] => { const out: P3[] = []; for (let x = x0; x <= x1; x += step) out.push(pt(x, y)); return out; };
const vline = (x: number, y0: number, y1: number, step = 250): P3[] => { const out: P3[] = []; for (let y = y0; y <= y1; y += step) out.push(pt(x, y)); return out; };
const road = (id: string, coords: P3[], extra: Partial<RoadObject> = {}): RoadObject => ({
  id, type: 'road', name: id, layerId: 'roads', scenarioId: 'base', coordinates: coords, roadClass: 'arterial', width: 14, laneCount: 4, laneWidth: 3.5,
  hasDivider: true, dividerWidth: 2, hasFootpath: false, footpathWidth: 0, speedLimit: 50, isOneWay: false, trafficCapacity: 2000, connectedJunctions: [],
  createdAt: T, updatedAt: T, ...extra,
} as RoadObject);
const COLL = { roadClass: 'collector', laneCount: 2, width: 7, hasDivider: false, dividerWidth: 0, speedLimit: 40 } as const;

/** North Road (y 0) and South Road (y -800), joined only far out (x ±2000); collectors go away from the river. */
const riverCity = (): CityObject[] => [
  road('north_w', line(-2000, -500, 0, 500), { name: 'North Road' }), road('north_c', line(-500, 500, 0), { name: 'North Road' }), road('north_e', line(500, 2000, 0, 500), { name: 'North Road' }),
  road('south_w', line(-2000, -500, -800, 500), { name: 'South Road' }), road('south_c', line(-500, 500, -800), { name: 'South Road' }), road('south_e', line(500, 2000, -800, 500), { name: 'South Road' }),
  road('nc_w', vline(-500, 0, 1500, 500), { name: 'NC West', ...COLL }), road('nc_e', vline(500, 0, 1500, 500), { name: 'NC East', ...COLL }),
  road('sc_w', vline(-500, -2300, -800, 500), { name: 'SC West', ...COLL }), road('sc_e', vline(500, -2300, -800, 500), { name: 'SC East', ...COLL }),
  road('old_w', vline(-2000, -800, 0, 400), { name: 'Old Bridge West' }), road('old_e', vline(2000, -800, 0, 400), { name: 'Old Bridge East' }),
];

const P = 'prop_bridge';
function setup() {
  vi.spyOn(EditingEngine.prototype, 'fetchSavedAreas').mockResolvedValue();
  const om = new ObjectManager();
  for (const k of Object.getOwnPropertyNames(ObjectManager.prototype).filter(n => /^sync(Post|Delete|Changes)/.test(n))) {
    if (typeof (om as any)[k] === 'function') vi.spyOn(om as any, k).mockResolvedValue(undefined);
  }
  (om as any).deletedOsm = new Set<string>();
  om.addMultiple(riverCity(), true);
  const editing = new EditingEngine(om, new HistoryManager(om), undefined, {} as any);
  om.setActiveScenario(P);
  const roadsOf = (sid: string) => filterObjectsForScenario(om.viewOf(sid), sid).filter(isDrivable) as DrivableObject[];
  const mode = new SimulationMode(() => roadsOf(P), null, null, () => ({ buildings: [] }), () => Promise.reject(new Error('no counts')), null, null);
  mode.getBaseRoads = () => roadsOf('base');
  mode.analysisSeeds = [42];
  const before = new Set(om.viewOf(P).map(o => o.id));
  // A new bridge from the middle of North Road straight across, drawn the way Design does
  editing.roadClass = 'arterial' as any;
  editing.setMode('draw_road' as any);
  for (const p of [pt(0, 0), pt(0, -800)]) editing.addDrawingPoint(p);
  editing.finalizeDrawing(P);
  editing.setMode('select' as any);
  const newIds = om.viewOf(P).filter(o => !before.has(o.id) && isDrivable(o as CityObject)).map(o => o.id);
  return { mode, newIds };
}
afterEach(() => vi.restoreAllMocks());

describe('D1: a proposal analysed alone keeps its analysis and the shared study-area cache', () => {
  it('studying the road the proposal builds (no baseline) gives a ready analysis with a "new in this proposal" note', async () => {
    const { mode, newIds } = setup();
    const bridge = newIds[0];
    expect(bridge).toBeTruthy();
    mode.enter();
    mode.networkChanged(); // the Design edit notifies the simulation, as in the app (revision > 0)
    mode.setRange(600);
    mode.selectRoad(bridge, false);
    await mode.runAnalysis();
    const a = mode.getState().analysis;
    expect(a.error).toBeNull();
    expect(a.status).toBe('ready');
    expect(a.areaGrowthNote ?? '').toMatch(/new in this proposal/);
    // The active scenario's area still has the new road in it after the note was computed (the shared cache was not swapped for the base roads)
    expect(mode.getState().area!.segments.some(s => s.roadId === bridge)).toBe(true);
    mode.dispose();
  }, 120000);

  it('studying an existing road whose area the new bridge grows: ready analysis with the area-growth note', async () => {
    const { mode } = setup();
    mode.enter();
    mode.networkChanged(); // the Design edit notifies the simulation, as in the app (revision > 0)
    mode.setRange(600);
    mode.selectRoad('north_c', false);
    await mode.runAnalysis();
    const a = mode.getState().analysis;
    expect(a.error).toBeNull();
    expect(a.status).toBe('ready');
    expect(a.areaGrowthNote ?? '').toMatch(/study area grew/);
    mode.dispose();
  }, 120000);
});

/**
 * D2: the A6 "Simulation uses: ..." label of a new connection's junction. It counted road ids of class arterial/highway
 * (two pieces of one road counted twice) and ignored the supply model, so a collector joining the middle of a main road
 * read "Estimated signal" although neither supply model signalises it. The label now follows the area assignment's rule;
 * checked here against indianSupply.inferredSignalPoints (the p14 rule itself) on the same junctions.
 */

describe('D2: the junction control label of a new connection follows the simulation', () => {
  // Main Road in two pieces meeting at x 0; a side road joins there from the north (a T junction)
  const main = [road('main_w', line(-1000, 0, 0), { name: 'Main Road' }), road('main_e', line(0, 1000, 0), { name: 'Main Road' })];
  const cases = {
    collector: road('side', vline(0, 0, 800), { name: 'Side Street', ...COLL }),
    arterial: road('side', vline(0, 0, 800), { name: 'New Link Road' }),
  };
  for (const [kind, side] of Object.entries(cases)) {
    it(`${kind} joining the middle of Main Road: the label agrees with inferredSignalPoints (p14) and is priority under p13`, () => {
      const roads: DrivableObject[] = [...main, side];
      const hit = junctionAt(roads as unknown as CityObject[], pt(0, 0))!;
      expect(hit).not.toBeNull();
      const roadOf = (id: string) => hit.local.roads.get(id) as DrivableObject | undefined;
      const area = new StudyAreaExplorer().explore(roads, 1, { seedRoadIds: ['main_w', 'main_e', 'side'], rangeMeters: 1500, direction: 'both' });
      const inferred = inferredSignalPoints(area, new Map(roads.map(r => [r.id, r])), undefined)
        .some(([lng, lat]) => Math.hypot((lng - pt(0, 0)[0]) * kx, (lat - pt(0, 0)[1]) * 111320) < 15);
      expect(inferred).toBe(kind === 'arterial');
      expect(estimatedJunctionControlLabel(hit.junction, roadOf, 'p14').startsWith('Estimated signal')).toBe(inferred);
      // The default model's assignment signalises mapped signals only
      expect(estimatedJunctionControlLabel(hit.junction, roadOf, 'p13')).toMatch(/^Priority/);
    });
  }
});

