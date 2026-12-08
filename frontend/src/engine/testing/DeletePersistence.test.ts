/**
 * Delete / undo / redo against the backend's protection of original city infrastructure (router.py
 * _is_original_infrastructure), and the roundabout tool's one-per-junction rule. Regression for: a roundabout built in
 * the base city was deleted, came back after a refresh, and could not be deleted again (DELETE answered 409 while the
 * panel said "Object deleted").
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api')>();
  return { ...actual, apiDelete: vi.fn(), apiDeleteBatch: vi.fn(), apiPost: vi.fn(), apiPostBatch: vi.fn() };
});
vi.mock('../../lib/errorToast', () => ({ showErrorToast: vi.fn() }));

import { ApiError, apiDelete, apiDeleteBatch, apiPost, apiPostBatch } from '../../lib/api';
import { ObjectManager } from '../objects/ObjectManager';
import { HistoryManager, deleteWithHistory } from '../history/HistoryManager';
import { placeStreetElement, DEFAULT_STREET_SETTINGS } from '../streetDesign/placement';
import type { CityObject, RoadObject, StreetElementObject } from '../objects/types';

const T = '2026-11-30T00:00:00.000Z';
const roundabout = (id: string, nodeKeys = ['73.86,18.53']): StreetElementObject => ({
  id, type: 'street_element', kind: 'roundabout', name: `Roundabout ${id}`, layerId: 'street_elements', scenarioId: 'base',
  createdAt: T, updatedAt: T, coordinates: [[73.86, 18.53, 0]],
  roundabout: { category: 'urban_single', icdM: 32, islandM: 12, circulatoryM: 10, armRoadIds: ['osm_1', 'osm_2'], armCount: 3, nodeKeys } as never,
} as StreetElementObject);
const osmRoad = (id: string): RoadObject => ({
  id, type: 'road', name: id, layerId: 'roads', scenarioId: 'base', coordinates: [[73.85, 18.52, 0], [73.851, 18.521, 0]],
  roadClass: 'local', width: 7, laneCount: 2, laneWidth: 3.5, hasDivider: false, dividerWidth: 0, hasFootpath: false,
  footpathWidth: 0, speedLimit: 30, isOneWay: false, trafficCapacity: 2000, connectedJunctions: [], createdAt: T, updatedAt: T,
  osmProvenance: { osmId: 1, originalTags: { highway: 'residential' } } as never,
} as RoadObject);

const conflict = () => new ApiError(409, '/api/objects/x', '{"detail":"protected"}', null);
const notFound = () => new ApiError(404, '/api/objects/x', '{"detail":"Object not found"}', null);

function freshManager(objs: CityObject[]) {
  const om = new ObjectManager();
  (om as unknown as { deletedOsm: Set<string> }).deletedOsm = new Set<string>();
  om.addMultiple(objs, true);
  return om;
}

beforeEach(() => {
  vi.mocked(apiDelete).mockReset().mockResolvedValue(undefined);
  vi.mocked(apiDeleteBatch).mockReset().mockResolvedValue(undefined);
  vi.mocked(apiPost).mockReset().mockResolvedValue(undefined as never);
  vi.mocked(apiPostBatch).mockReset().mockResolvedValue(undefined as never);
});
afterEach(() => vi.clearAllMocks());

describe('object delete is only reported once the backend has it', () => {
  it('a confirmed delete of original infrastructure carries allow_base=true and settles true', async () => {
    const om = freshManager([osmRoad('osm_9')]);
    om.delete('osm_9', false, { allowBase: true });
    expect(om.getById('osm_9')).toBeUndefined();
    await expect(om.whenDeleteSettled('osm_9')).resolves.toBe(true);
    expect(vi.mocked(apiDelete).mock.calls[0][0]).toBe('/api/objects/osm_9?allow_base=true');
  });

  it('a delete the server refuses is rolled back on the map and never reported as deleted', async () => {
    vi.mocked(apiDelete).mockRejectedValueOnce(conflict());
    const om = freshManager([osmRoad('osm_9')]);
    om.delete('osm_9');
    expect(om.getById('osm_9')).toBeUndefined();
    await expect(om.whenDeleteSettled('osm_9')).resolves.toBe(false);
    expect(om.getById('osm_9')).toBeDefined();
    expect(vi.mocked(apiDelete).mock.calls[0][0]).toBe('/api/objects/osm_9');
  });

  it('404 (already gone on the server) counts as deleted', async () => {
    vi.mocked(apiDelete).mockRejectedValueOnce(notFound());
    const om = freshManager([roundabout('se_a')]);
    om.delete('se_a');
    await expect(om.whenDeleteSettled('se_a')).resolves.toBe(true);
    expect(om.getById('se_a')).toBeUndefined();
  });

  it('a refused batch delete restores every object', async () => {
    vi.mocked(apiDeleteBatch).mockRejectedValueOnce(conflict());
    const om = freshManager([osmRoad('osm_1'), osmRoad('osm_2')]);
    om.deleteMultiple([om.getById('osm_1')!, om.getById('osm_2')!]);
    expect(om.getAll()).toHaveLength(0);
    await vi.waitFor(() => expect(om.getAll()).toHaveLength(2));
  });
});

describe('undo / redo replay confirmed changes', () => {
  it('redo of a confirmed delete of original infrastructure sends the confirmation again; undo puts it back', async () => {
    const om = freshManager([osmRoad('osm_5')]);
    const history = new HistoryManager(om);
    expect(deleteWithHistory(om, history, 'osm_5', { allowBase: true })).not.toBeNull();
    await om.whenDeleteSettled('osm_5');
    history.undo();
    expect(om.getById('osm_5')).toBeDefined();
    await om.whenSaveSettled('osm_5');
    history.redo();
    expect(om.getById('osm_5')).toBeUndefined();
    await om.whenDeleteSettled('osm_5');
    const batchCalls = vi.mocked(apiDeleteBatch).mock.calls;
    expect(batchCalls.at(-1)![1]).toEqual(['osm_5']);
    expect(batchCalls.at(-1)![2]).toMatchObject({ allowBase: true });
  });

  it('undo of a created roundabout deletes it on the server too', async () => {
    const om = freshManager([]);
    const history = new HistoryManager(om);
    const rb = roundabout('se_new');
    history.recordAdd(rb, 'Add roundabout');
    om.add(rb);
    history.undo();
    expect(om.getById('se_new')).toBeUndefined();
    // Sent once the creation's own save has settled, so a late save cannot bring it back
    await vi.waitFor(() => expect(vi.mocked(apiDeleteBatch).mock.calls.at(-1)?.[1]).toEqual(['se_new']));
  });
});

describe('roundabout tool: one per junction', () => {
  const junction = { junction: { centre: [73.86, 18.53], nodeKeys: ['73.86,18.53'], approaches: [{ roadIds: ['osm_1'] }, { roadIds: ['osm_2'] }, { roadIds: ['osm_3'] }], exits: [], label: 'Test Rd' } };
  const meta = { id: 'abc', name: 'New roundabout', scenarioId: 'base', createdAt: T };
  it('places a roundabout on a free junction', () => {
    const el = placeStreetElement('place_roundabout', [[73.86, 18.53, 0]], DEFAULT_STREET_SETTINGS,
      { objects: [], junctionAt: () => junction as never }, meta);
    expect(el.kind).toBe('roundabout');
  });
  it('refuses a second one on the same junction (clicking again used to stack copies)', () => {
    expect(() => placeStreetElement('place_roundabout', [[73.86, 18.53, 0]], DEFAULT_STREET_SETTINGS,
      { objects: [roundabout('se_old')], junctionAt: () => junction as never }, meta)).toThrow(/already has a roundabout/);
  });
});
