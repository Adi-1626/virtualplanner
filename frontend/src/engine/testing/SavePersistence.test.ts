/**
 * Phase A5 — Save reliability, rollback, lost-response reconciliation, batch atomicity,
 * scenario isolation, and Undo/Redo persistence consistency.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api')>();
  return {
    ...actual,
    apiGet: vi.fn(),
    apiPost: vi.fn(),
    apiPostBatch: vi.fn(),
    apiDelete: vi.fn(),
    apiDeleteBatch: vi.fn(),
  };
});
vi.mock('../../lib/errorToast', () => ({ showErrorToast: vi.fn() }));

import { ApiError, RequestTimeoutError, apiDelete, apiDeleteBatch, apiGet, apiPost, apiPostBatch } from '../../lib/api';
import { showErrorToast } from '../../lib/errorToast';
import { ObjectManager, type ScenarioChange } from '../objects/ObjectManager';
import { HistoryManager } from '../history/HistoryManager';
import { objectFromRow, objectToRow } from '../objects/objectRows';
import type { CityObject, RoadObject } from '../objects/types';

const T = '2026-12-02T00:00:00.000Z';
const road = (id: string, name = id, scenarioId = 'base', extra: Partial<RoadObject> = {}): RoadObject => ({
  id,
  type: 'road',
  name,
  layerId: 'roads',
  scenarioId,
  coordinates: [[73.85, 18.52, 0], [73.852, 18.52, 0]],
  roadClass: 'arterial',
  width: 14,
  laneCount: 4,
  laneWidth: 3.5,
  hasDivider: true,
  dividerWidth: 1,
  hasFootpath: true,
  footpathWidth: 2,
  speedLimit: 50,
  isOneWay: false,
  trafficCapacity: 4000,
  connectedJunctions: [],
  createdAt: T,
  updatedAt: T,
  ...extra,
} as RoadObject);

const serverErr = (status = 500, endpoint = '/api/objects') => new ApiError(status, endpoint, '{"detail":"db write failed"}', 'req-123');
const badReqErr = (status = 400, endpoint = '/api/objects') => new ApiError(status, endpoint, '{"detail":"invalid payload"}', 'req-400');

function setup(initial: CityObject[] = [], scenario = 'base') {
  const om = new ObjectManager();
  (om as unknown as { deletedOsm: Set<string> }).deletedOsm = new Set<string>();
  if (initial.length) om.addMultiple(initial, true);
  om.setActiveScenario(scenario);
  const history = new HistoryManager(om);
  return { om, history };
}

beforeEach(() => {
  vi.mocked(apiGet).mockReset().mockRejectedValue(new ApiError(404, '/api/objects', '{"detail":"not found"}', null));
  vi.mocked(apiPost).mockReset().mockResolvedValue(undefined as never);
  vi.mocked(apiPostBatch).mockReset().mockResolvedValue(undefined as never);
  vi.mocked(apiDelete).mockReset().mockResolvedValue(undefined);
  vi.mocked(apiDeleteBatch).mockReset().mockResolvedValue(undefined);
  vi.mocked(showErrorToast).mockReset();
});

afterEach(() => vi.clearAllMocks());

describe('A5 single and batch save failures + rollback', () => {
  it('failed creation removes phantom object, removes unpersisted History diff, settles false, and toasts', async () => {
    vi.mocked(apiPost).mockRejectedValueOnce(badReqErr(400));
    const { om, history } = setup();
    const r = road('r_new', 'New Road');

    history.recordAdd(r, 'Add New Road');
    om.add(r);
    expect(om.getById('r_new')).toBeDefined();

    await expect(om.whenSaveSettled('r_new')).resolves.toBe(false);
    expect(om.getById('r_new')).toBeUndefined();
    expect(history.canUndo()).toBe(false);
    expect(vi.mocked(showErrorToast)).toHaveBeenCalledWith(
      expect.any(ApiError),
      expect.objectContaining({ context: 'save', prefix: expect.stringMatching(/reverted/i) }),
    );
  });

  it('failed batch creation removes all phantom objects atomically and clears History diff', async () => {
    vi.mocked(apiPostBatch).mockRejectedValueOnce(badReqErr(422, '/api/objects/batch'));
    const { om, history } = setup();
    const a = road('r_a', 'Road A');
    const b = road('r_b', 'Road B');

    history.recordAdd([a, b], 'Add A+B');
    om.addMultiple([a, b]);
    expect(om.getAll()).toHaveLength(2);

    await expect(om.whenSaveSettled('r_a')).resolves.toBe(false);
    await expect(om.whenSaveSettled('r_b')).resolves.toBe(false);
    expect(om.getAll()).toHaveLength(0);
    expect(history.canUndo()).toBe(false);
  });

  it('failed update restores the last confirmed persisted state and clamps coalesced History diffs', async () => {
    const baseRoad = road('r_1', 'Original');
    const { om, history } = setup([baseRoad]);

    // Step 1: First edit succeeds (confirmed persisted state becomes "Persisted V1")
    const v1 = { ...om.getById('r_1')!, name: 'Persisted V1' };
    history.recordUpdate(om.getById('r_1')!, v1, 'Rename', 'r_1:name');
    om.update('r_1', { name: 'Persisted V1' });
    await expect(om.whenSaveSettled('r_1')).resolves.toBe(true);

    // Step 2: Second edit within coalesce window fails
    vi.mocked(apiPost).mockRejectedValueOnce(badReqErr(400));
    const v2 = { ...om.getById('r_1')!, name: 'Failed V2' };
    history.recordUpdate(om.getById('r_1')!, v2, 'Rename', 'r_1:name');
    om.update('r_1', { name: 'Failed V2' });

    await expect(om.whenSaveSettled('r_1')).resolves.toBe(false);
    // Restored to V1 (last confirmed persisted state), NOT Original
    expect(om.getById('r_1')?.name).toBe('Persisted V1');
    // Coalesced History entry still undoes V1 -> Original
    expect(history.canUndo()).toBe(true);
    history.undo();
    expect(om.getById('r_1')?.name).toBe('Original');
    await expect(history.whenLastReplaySettled()).resolves.toBe(true);
  });

  it('existing successful saves still pass cleanly and preserve confirmed state across simulated reload', async () => {
    const serverDb = new Map<string, ReturnType<typeof objectToRow>>();
    vi.mocked(apiPost).mockImplementation(async (_path, body: any) => {
      serverDb.set(body.id, body);
      return undefined as never;
    });
    const { om, history } = setup();
    const r = road('r_ok', 'Saved Road');
    history.recordAdd(r);
    om.add(r);
    await expect(om.whenSaveSettled('r_ok')).resolves.toBe(true);

    om.update('r_ok', { speedLimit: 60 });
    await expect(om.whenSaveSettled('r_ok')).resolves.toBe(true);

    const reloaded = new ObjectManager();
    reloaded.addMultiple([...serverDb.values()].map(row => objectFromRow(JSON.parse(JSON.stringify(row)))), true);
    expect(reloaded.getById('r_ok')?.name).toBe('Saved Road');
    expect((reloaded.getById('r_ok') as RoadObject)?.speedLimit).toBe(60);
  });
});

describe('A5 proposal Copy-on-Write overrides & tombstones', () => {
  it('failed proposal CoW override removes overlay entry, preserves baseline, and rolls back History', async () => {
    const baseOsm = road('osm_10', 'Base Main Rd', 'base', { osmProvenance: { osmId: 10, originalTags: { highway: 'primary' } } as never });
    const { om, history } = setup([baseOsm], 'prop_1');
    const current = om.getById('osm_10')!;

    vi.mocked(apiPost).mockRejectedValueOnce(badReqErr(400, '/api/scenarios/prop_1/changes'));
    const next = { ...current, speedLimit: 80 };
    history.recordUpdate(current, next, 'Raise speed');
    om.update('osm_10', { speedLimit: 80 });

    await expect(om.whenSaveSettled('osm_10')).resolves.toBe(false);
    expect(om.overlayOf('prop_1').has('osm_10')).toBe(false);
    expect((om.getById('osm_10') as RoadObject).speedLimit).toBe(50);
    expect((om.viewOf('base')[0] as RoadObject).speedLimit).toBe(50);
    expect(history.canUndo()).toBe(false);
  });

  it('failed edit on existing persisted proposal override restores previous override rather than dropping to base', async () => {
    const baseOsm = road('osm_11', 'Base Collector');
    const { om } = setup([baseOsm], 'prop_1');

    om.update('osm_11', { speedLimit: 70 });
    await expect(om.whenSaveSettled('osm_11')).resolves.toBe(true);
    expect((om.getById('osm_11') as RoadObject).speedLimit).toBe(70);

    vi.mocked(apiPost).mockRejectedValueOnce(badReqErr(400));
    om.update('osm_11', { speedLimit: 90 });
    await expect(om.whenSaveSettled('osm_11')).resolves.toBe(false);
    expect((om.getById('osm_11') as RoadObject).speedLimit).toBe(70);
    expect(om.overlayOf('prop_1').get('osm_11')).toBeTruthy();
  });

  it('failed proposal tombstone removes tombstone, restores base object in proposal, and settles false', async () => {
    const baseOsm = road('osm_12', 'Removable Rd');
    const { om, history } = setup([baseOsm], 'prop_1');
    const current = om.getById('osm_12')!;

    vi.mocked(apiPost).mockRejectedValueOnce(badReqErr(400, '/api/scenarios/prop_1/changes'));
    history.recordDelete(current);
    om.delete('osm_12');
    expect(om.getById('osm_12')).toBeUndefined();

    await expect(om.whenDeleteSettled('osm_12')).resolves.toBe(false);
    await expect(om.whenSaveSettled('osm_12')).resolves.toBe(false);
    expect(om.getById('osm_12')).toBeDefined();
    expect(om.overlayOf('prop_1').has('osm_12')).toBe(false);
    expect(history.canUndo()).toBe(false);
  });
});

describe('A5 rapid consecutive edits, out-of-order safety, and scenario switching', () => {
  it('coalesces rapid edits and never lets an older failed write overwrite a newer successful edit', async () => {
    const r0 = road('r_fast', 'V0');
    const { om } = setup([r0]);

    let rejectFirst!: (e: unknown) => void;
    vi.mocked(apiPost)
      .mockImplementationOnce(() => new Promise((_res, rej) => { rejectFirst = rej; }))
      .mockResolvedValueOnce(undefined as never);

    om.update('r_fast', { name: 'V1' }); // in-flight W1
    om.update('r_fast', { name: 'V2' }); // queued W2
    om.update('r_fast', { name: 'V3' }); // coalesced into W3

    // Reject W1 deterministically after W2/W3 are already queued
    rejectFirst(badReqErr(400));
    await expect(om.whenSaveSettled('r_fast')).resolves.toBe(true);

    expect(vi.mocked(apiPost)).toHaveBeenCalledTimes(2);
    expect(om.getById('r_fast')?.name).toBe('V3');
    expect((vi.mocked(apiPost).mock.calls[1][1] as any).name).toBe('V3');
  });

  it('switching scenarios during pending saves isolates rollback & History to the originating scenario', async () => {
    const baseOsm = road('osm_20', 'Shared Arterial');
    const { om, history } = setup([baseOsm], 'prop_A');
    const current = om.getById('osm_20')!;

    let rejectPropA!: (e: unknown) => void;
    vi.mocked(apiPost)
      .mockImplementationOnce(() => new Promise((_res, rej) => { rejectPropA = rej; }))
      .mockResolvedValueOnce(undefined as never);

    // Edit in Proposal A
    history.recordUpdate(current, { ...current, name: 'Prop A Name' }, 'Rename in A');
    om.update('osm_20', { name: 'Prop A Name' });

    // Switch active scenario to Proposal B before Proposal A settles!
    om.setActiveScenario('prop_B');
    history.scopeChanged();

    // Make a successful edit in Proposal B
    history.recordUpdate(current, { ...current, name: 'Prop B Name' }, 'Rename in B');
    om.update('osm_20', { name: 'Prop B Name' });
    await expect(om.whenSaveSettled('osm_20')).resolves.toBe(true);

    const onChangeSpy = vi.fn();
    om.onChange(onChangeSpy);

    // Now Proposal A fails!
    rejectPropA(badReqErr(400));
    await expect(om.whenAllSavesSettled()).resolves.toBe(false);

    // Proposal B must remain untouched and NOT receive spurious invalidation notifications
    expect(om.getById('osm_20')?.name).toBe('Prop B Name');
    expect(history.canUndo()).toBe(true);
    expect(onChangeSpy).not.toHaveBeenCalled();

    // Switching back to Proposal A shows rolled-back baseline & empty Undo stack
    om.setActiveScenario('prop_A');
    history.scopeChanged();
    expect(om.getById('osm_20')?.name).toBe('Shared Arterial');
    expect(history.canUndo()).toBe(false);
  });
});

describe('A5 Undo / Redo persistence failures', () => {
  it('failed undo delete restores object and moves diff back from redoStack to undoStack', async () => {
    const { om, history } = setup();
    const r = road('r_undo_del', 'Keep Me');
    history.recordAdd(r);
    om.add(r);
    await expect(om.whenSaveSettled('r_undo_del')).resolves.toBe(true);

    vi.mocked(apiDeleteBatch).mockRejectedValueOnce(badReqErr(500, '/api/objects/batch/delete'));
    history.undo();
    expect(om.getById('r_undo_del')).toBeUndefined();

    await expect(history.whenLastReplaySettled()).resolves.toBe(false);
    expect(om.getById('r_undo_del')).toBeDefined();
    expect(history.canUndo()).toBe(true);
    expect(history.canRedo()).toBe(false);
  });

  it('failed redo re-add keeps object removed and moves diff back from undoStack to redoStack', async () => {
    const { om, history } = setup();
    const r = road('r_redo_fail', 'Redo Fail');
    history.recordAdd(r);
    om.add(r);
    await expect(om.whenSaveSettled('r_redo_fail')).resolves.toBe(true);

    history.undo();
    await expect(history.whenLastReplaySettled()).resolves.toBe(true);
    expect(om.getById('r_redo_fail')).toBeUndefined();
    expect(history.canRedo()).toBe(true);

    vi.mocked(apiPostBatch).mockRejectedValueOnce(badReqErr(500, '/api/objects/batch'));
    history.redo();
    await expect(history.whenLastReplaySettled()).resolves.toBe(false);
    expect(om.getById('r_redo_fail')).toBeUndefined();
    expect(history.canUndo()).toBe(false);
    expect(history.canRedo()).toBe(true);
  });
});

describe('A5 partial multi-object save failures & mixed-endpoint compensation', () => {
  it('addMultipleAndSave keeps committed chunks and rolls back unpersisted chunks cleanly', async () => {
    const r1 = road('chunk_1');
    const r2 = road('chunk_2');
    const r3 = road('chunk_3');
    const r4 = road('chunk_4');
    const { om } = setup();

    vi.mocked(apiPostBatch)
      .mockResolvedValueOnce(undefined as never)
      .mockRejectedValueOnce(badReqErr(400, '/api/objects/batch'));

    await expect(om.addMultipleAndSave([r1, r2, r3, r4], 2)).rejects.toThrow();
    expect(om.getById('chunk_1')).toBeDefined();
    expect(om.getById('chunk_2')).toBeDefined();
    expect(om.getById('chunk_3')).toBeUndefined();
    expect(om.getById('chunk_4')).toBeUndefined();
    expect(vi.mocked(showErrorToast)).toHaveBeenCalled();
  });

  it('mixed batchSaves compensates committed CoW change when upsert fails, leaving zero partial state', async () => {
    const baseOsm = road('osm_split', 'Main');
    const { om, history } = setup([baseOsm], 'prop_mix');
    const current = om.getById('osm_split')!;
    const newRd = road('r_join__prop_mix', 'Connector', 'prop_mix');

    vi.mocked(apiPost).mockImplementation(async (path: string) => {
      if (path.includes('/changes')) return undefined as never; // CoW succeeds
      throw badReqErr(400, '/api/objects'); // New road fails!
    });

    om.batchSaves(() => {
      const modified = { ...current, speedLimit: 70 };
      om.update('osm_split', { speedLimit: 70 });
      om.add(newRd);
      history.pushDiff({
        type: 'batch',
        description: 'Split + Add',
        diffs: [
          { type: 'update', id: 'osm_split', before: current, after: modified },
          { type: 'add', objects: [newRd] },
        ],
      });
    });

    await expect(om.whenAllSavesSettled()).resolves.toBe(false);
    // Compensation sent revert for osm_split to backend
    expect(vi.mocked(apiPost).mock.calls.some(([p, b]) => p.includes('/changes') && Array.isArray(b) && b[0]?.op === 'revert')).toBe(true);
    // Local store & History completely restored
    expect(om.getById('r_join__prop_mix')).toBeUndefined();
    expect(om.overlayOf('prop_mix').has('osm_split')).toBe(false);
    expect(history.canUndo()).toBe(false);
  });

  it('mixed batchSaves reconciles honestly if compensation also fails', async () => {
    const baseOsm = road('osm_partial', 'Main');
    const { om } = setup([baseOsm], 'prop_p');
    const newRd = road('r_p__prop_p', 'New', 'prop_p');

    let changesCalls = 0;
    vi.mocked(apiPost).mockImplementation(async (path: string) => {
      if (path.includes('/changes')) {
        changesCalls++;
        if (changesCalls === 1) return undefined as never; // first write commits
        throw badReqErr(500, path); // compensation fails!
      }
      throw badReqErr(400, path); // upsert fails
    });

    om.batchSaves(() => {
      om.update('osm_partial', { speedLimit: 75 });
      om.add(newRd);
    });

    await expect(om.whenAllSavesSettled()).resolves.toBe(false);
    // Committed CoW change stayed confirmed while unpersisted road rolled back
    expect((om.getById('osm_partial') as RoadObject).speedLimit).toBe(75);
    expect(om.getById('r_p__prop_p')).toBeUndefined();
    expect(vi.mocked(showErrorToast)).toHaveBeenCalledWith(
      expect.any(ApiError),
      expect.objectContaining({ prefix: expect.stringMatching(/partially saved/i) }),
    );
  });
});

describe('A5 lost-response reconciliation against persisted backend state', () => {
  it('treats an ambiguous timeout on creation as confirmed if GET confirms row was persisted', async () => {
    const { om, history } = setup();
    const r = road('r_lost_add', 'Committed Road');

    let capturedPayload: unknown = null;
    vi.mocked(apiPost).mockImplementationOnce(async (_path, body) => {
      capturedPayload = body;
      throw new RequestTimeoutError();
    });
    vi.mocked(apiGet).mockImplementationOnce(async () => capturedPayload as never);

    history.recordAdd(r);
    om.add(r);

    await expect(om.whenSaveSettled('r_lost_add')).resolves.toBe(true);
    expect(om.getById('r_lost_add')?.name).toBe('Committed Road');
    expect(history.canUndo()).toBe(true);
    expect(vi.mocked(showErrorToast)).not.toHaveBeenCalled();
  });

  it('adopts server state on ambiguous network drop if GET shows update did not commit', async () => {
    const r0 = road('r_lost_upd', 'Server Name');
    const { om, history } = setup([r0]);
    const current = om.getById('r_lost_upd')!;

    vi.mocked(apiPost).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    vi.mocked(apiGet).mockResolvedValueOnce(objectToRow(current) as never);

    history.recordUpdate(current, { ...current, name: 'Client Attempt' }, 'Rename');
    om.update('r_lost_upd', { name: 'Client Attempt' });

    await expect(om.whenSaveSettled('r_lost_upd')).resolves.toBe(false);
    expect(om.getById('r_lost_upd')?.name).toBe('Server Name');
    expect(history.canUndo()).toBe(false);
    expect(vi.mocked(showErrorToast)).toHaveBeenCalled();
  });

  it('confirms proposal CoW change on lost response when /api/scenario-changes has committed change', async () => {
    const baseOsm = road('osm_30', 'Base Rd');
    const { om } = setup([baseOsm], 'prop_rec');

    let capturedChanges: ScenarioChange[] = [];
    vi.mocked(apiPost).mockImplementationOnce(async (_path, body: any) => {
      capturedChanges = (body as any[]).map((c) => ({
        scenarioId: 'prop_rec',
        objectId: c.objectId,
        op: c.op,
        object: c.object,
      }));
      throw serverErr(503, '/api/scenarios/prop_rec/changes');
    });
    vi.mocked(apiGet).mockImplementationOnce(async () => capturedChanges as never);

    om.update('osm_30', { speedLimit: 70 });

    await expect(om.whenSaveSettled('osm_30')).resolves.toBe(true);
    expect((om.getById('osm_30') as RoadObject).speedLimit).toBe(70);
    expect(vi.mocked(showErrorToast)).not.toHaveBeenCalled();
  });
});
