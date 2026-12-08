import { afterEach, describe, expect, it, vi } from 'vitest';
import { ObjectManager } from '../objects/ObjectManager';
import { HistoryManager } from '../history/HistoryManager';
import { EditingEngine } from '../editing/EditingEngine';
import type { CityObject, RoadObject } from '../objects/types';
import { filterObjectsForScenario } from '../scenarios/scenarioFilter';
import { isDrivable } from '../simulation/StudyAreaExplorer';
import { junctionAt, applyJunctionEdit, junctionEditOf } from '../editing/junctionEdits';
import { defaultEdit } from '../simulation/junctionControl';

const LAT0 = 18.53;
const kx = 111320 * Math.cos((LAT0 * Math.PI) / 180);
type P3 = [number, number, number];
const pt = (x: number, y: number, z = 0): P3 => [73.85 + x / kx, LAT0 + y / 111320, z];
const T = 'Mon 2026-11-09 5:30 AM IST (UTC+05:30)';

const road = (id: string, coords: P3[], extra: Partial<RoadObject> = {}): RoadObject => ({
  id,
  type: 'road',
  name: id,
  layerId: 'roads',
  scenarioId: 'base',
  coordinates: coords,
  roadClass: 'arterial',
  width: 7,
  laneCount: 2,
  laneWidth: 3.5,
  hasDivider: false,
  dividerWidth: 0,
  hasFootpath: false,
  footpathWidth: 0,
  speedLimit: 50,
  isOneWay: false,
  trafficCapacity: 2000,
  connectedJunctions: [],
  createdAt: T,
  updatedAt: T,
  ...extra,
} as RoadObject);

afterEach(() => vi.restoreAllMocks());

describe('A6: Junction control of a new connection', () => {
  it('finds junctions at both joins of a drawn bypass and allows setting priority control', () => {
    vi.spyOn(EditingEngine.prototype, 'fetchSavedAreas').mockResolvedValue();
    const om = new ObjectManager();
    for (const k of Object.getOwnPropertyNames(ObjectManager.prototype).filter(n => /^sync(Post|Delete|Changes)/.test(n))) {
      if (typeof (om as any)[k] === 'function') vi.spyOn(om as any, k).mockResolvedValue(undefined);
    }
    (om as any).deletedOsm = new Set<string>();
    om.addMultiple([
      road('main_w', [pt(-2000, 0), pt(-1000, 0)], { name: 'Main Road', laneCount: 6 }),
      road('main_c', [pt(-1000, 0), pt(0, 0), pt(1000, 0)], { name: 'Main Road', laneCount: 2 }),
      road('main_e', [pt(1000, 0), pt(2000, 0)], { name: 'Main Road', laneCount: 6 }),
    ], true);

    const history = new HistoryManager(om);
    const editing = new EditingEngine(om, history, undefined, {} as any);
    const prop = 'prop_bypass';
    om.setActiveScenario(prop);

    const before = new Set(om.viewOf(prop).map(o => o.id));
    editing.roadClass = 'arterial' as any;
    editing.setMode('draw_road' as any);
    for (const p of [pt(-1000, 0), pt(-1000, 400), pt(1000, 400), pt(1000, 0)]) editing.addDrawingPoint(p);
    editing.finalizeDrawing(prop);
    editing.setMode('select' as any);

    const bypass = om.viewOf(prop).find(o => !before.has(o.id) && isDrivable(o as CityObject)) as RoadObject;
    expect(bypass).toBeDefined();

    const visible = filterObjectsForScenario(om.viewOf(prop), prop);
    const startHit = junctionAt(visible, bypass.coordinates[0]);
    const endHit = junctionAt(visible, bypass.coordinates[bypass.coordinates.length - 1]);
    expect(startHit).not.toBeNull();
    expect(endHit).not.toBeNull();
    expect(startHit!.junction.id).not.toBe(endHit!.junction.id);
    expect(startHit!.junction.approaches.length).toBeGreaterThanOrEqual(2);
    expect(endHit!.junction.approaches.length).toBeGreaterThanOrEqual(2);

    const startSpec = { ...defaultEdit(startHit!.junction), control: 'priority' as const, asRun: false };
    const endSpec = { ...defaultEdit(endHit!.junction), control: 'priority' as const, asRun: false };
    applyJunctionEdit(om, history, startSpec, prop, startHit!.junction.centre);
    applyJunctionEdit(om, history, endSpec, prop, endHit!.junction.centre);

    expect(junctionEditOf(om, startHit!.junction.id, prop)?.importedJunction?.control).toBe('priority');
    expect(junctionEditOf(om, endHit!.junction.id, prop)?.importedJunction?.control).toBe('priority');
  });
});
