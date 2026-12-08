import type { CityObject, RoadObject, RoadSectionProfile, CarriagewayProfile, RoadsideProfile } from './types';
import { objectFromRow, objectToRow, type ObjectRow } from './objectRows';
import { applyFlyoverElevationProfile } from './flyoverHelper';
import { bridgeGeometry } from './bridgeElevation';
import { remapRoadSections, repairRoadSections } from './roadSections';
import { cacheGetMany, cachePutMany } from '../storage/localCache';
import { BASE_SCENARIO_ID } from '../scenarios/ScenarioManager';
import { apiGet, apiPost, apiDelete, apiPostBatch, apiDeleteBatch, ApiError } from '../../lib/api';
import { showErrorToast } from '../../lib/errorToast';

/** One entry of a proposal's change set as the backend returns it (docs/SCENARIOS_AND_VERSIONING.md). */
export interface ScenarioChange {
  objectId: string;
  op: 'add' | 'modify' | 'delete';
  scenarioId?: string;
  seq?: number;
  object?: { id: string; type: string; name: string; layerId: string; scenarioId?: string; coordinates: any; properties: Record<string, any> };
}
/** A write to a proposal's change set: its version of a base object, a tombstone, or back to the baseline's. */
export interface ChangeWrite { objectId: string; op: 'modify' | 'delete' | 'revert'; object?: ReturnType<ObjectManager['schemaOf']> }

/** Fired when one or more unpersisted writes fail and roll back to their confirmed persisted state. */
export interface SaveReconciliationEvent {
  scenarioId: string;
  isHistoryReplay?: boolean;
  reverted: { id: string; confirmed: CityObject | null }[];
  revertedChanges: { id: string; confirmed: CityObject | null | undefined; resolvedView: CityObject | undefined }[];
}

type QueueItem =
  | { kind: 'single'; coalescable: boolean; running?: boolean; send: () => Promise<boolean>; done: Promise<boolean>; resolve: (ok: boolean) => void }
  | { kind: 'barrier'; running?: boolean; done: Promise<boolean> };

interface BatchUpsertItem { id: string; target: CityObject; prevConfirmed: CityObject | null; targetScenarioId: string; viaAddMultiple: boolean }
interface BatchDeleteItem {
  id: string;
  existing: CityObject;
  prevConfirmed: CityObject | null;
  targetScenarioId: string;
  allowBase: boolean;
  recordOsmDeletion: boolean;
  viaDeleteMultiple: boolean;
}
interface BatchChangeItem {
  scenarioId: string;
  id: string;
  write: ChangeWrite;
  prevConfirmed: CityObject | null | undefined;
}
interface BatchCollector {
  upserts: Map<string, BatchUpsertItem>;
  deletes: Map<string, BatchDeleteItem>;
  changes: Map<string, BatchChangeItem>;
  isHistoryReplay?: boolean;
}

function cloneVal<T>(v: T): T {
  return v == null ? v : structuredClone(v);
}

function stableNormalize(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(stableNormalize);
  const rec = v as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(rec).sort()) {
    out[k] = stableNormalize(rec[k]);
  }
  return out;
}

function stableSchemaKey(row: Omit<Pick<ObjectRow, 'id' | 'type' | 'name' | 'layerId' | 'coordinates' | 'properties'>, never> & { scenarioId?: string }): string {
  const { createdAt: _c, updatedAt: _u, ...restProps } = (row.properties ?? {}) as Record<string, unknown>;
  void _c; void _u;
  return JSON.stringify(stableNormalize({
    id: row.id,
    type: row.type,
    name: row.name,
    layerId: row.layerId,
    scenarioId: row.scenarioId ?? BASE_SCENARIO_ID,
    coordinates: row.coordinates,
    properties: restProps,
  }));
}

function httpStatusOf(err: unknown): number | null {
  if (err instanceof ApiError) return err.status;
  if (typeof err === 'object' && err !== null && typeof (err as { status?: unknown }).status === 'number') {
    return (err as { status: number }).status;
  }
  return null;
}

/** Content of an object for comparing with the baseline's (its edit times and owning scenario left out). */
function contentKey(o: CityObject): string {
  return JSON.stringify(o, function (this: any, k, v) {
    if ((k === 'updatedAt' || k === 'scenarioId') && this && typeof this === 'object' && 'type' in this) return undefined;
    if (v && typeof v === 'object' && !Array.isArray(v)) return Object.fromEntries(Object.keys(v).sort().map(x => [x, v[x]]));
    return v;
  });
}
const ownerOf = (o: CityObject) => o.scenarioId ?? BASE_SCENARIO_ID;
import { BridgeFeasibilityEngine, isAsBuiltFlyover } from '../simulation/BridgeFeasibilityEngine';
import { alignmentDesignSpeed } from '../geometry/alignment/defaults';

/** Objects per save request, and requests in flight at once, when saving many objects. */
const SAVE_CHUNK = 1000;
const SAVES_AT_ONCE = 3;

/**
 * The city's objects, and the scenarios layered on them (docs/SCENARIOS_AND_VERSIONING.md).
 *
 * `objects` holds the baseline ('base') and every proposal's own objects (its adds), keyed by id, as stored in
 * city_objects. `overlays` holds each proposal's changes to baseline objects, keyed by the base id: its version
 * of the object (modify) or null (delete, a tombstone). The baseline rows are never changed while a proposal is
 * active: an edit of a base object there is copied on write into the proposal's overlay.
 *
 * getAll()/getById() show the active scenario's materialised view: baseline ⊕ the active proposal's changes.
 */
/** The changed-types marker of a notification that changed no object (ObjectManager.notifyViewOnly). */
export const VIEW_ONLY_CHANGE = '__view_only__';

/**
 * What an object-store notification means for the engine: 'view' (nothing changed: redraw only), 'network' (roads,
 * junctions or flyovers, or an unspecified change: rebuild the traffic graph and re-map Simulate's area) or 'other'
 * (buildings, zones, demand objects...). A workspace switch notified with no types and so read as 'network': it
 * rebuilt the city graph and cleared Simulate's comparison every time (docs/urbanos/SIMULATE_AUDIT.md).
 */
export function classifyObjectChange(changedTypes: ReadonlySet<string>): 'view' | 'network' | 'other' {
  if (changedTypes.size === 1 && changedTypes.has(VIEW_ONLY_CHANGE)) return 'view';
  if (changedTypes.size === 0 || ['road', 'junction', 'flyover', 'metro_flyover'].some(t => changedTypes.has(t))) return 'network';
  return 'other';
}

/** Write-queue key of a proposal's change to a base object (separate from the object's own /objects writes). */
const changeKey = (scenarioId: string, id: string) => `change:${scenarioId}:${id}`;

export class ObjectManager {
  private objects: Map<string, CityObject> = new Map();
  private overlays: Map<string, Map<string, CityObject | null>> = new Map();
  private scenarioSource: () => string = () => BASE_SCENARIO_ID;
  private onChangeListener: ((changedTypes: Set<string>) => void)[] = [];
  /**
   * OpenStreetMap roads the user deleted, kept on this device so that filling
   * in missing OSM roads never brings them back.
   */
  private deletedOsm: Set<string> | null = null;
  private deletedOsmLoad: Promise<Set<string>> | null = null;

  constructor() {}

  /** Where the active scenario comes from (the engine's ScenarioManager); tests set one with setActiveScenario. */
  public setScenarioSource(source: () => string) { this.scenarioSource = source; }
  public setActiveScenario(id: string) { this.scenarioSource = () => id; this.notify(); }
  public getActiveScenarioId(): string { return this.scenarioSource() || BASE_SCENARIO_ID; }

  public schemaOf(obj: CityObject) { return this.mapToSchema(obj); }

  private mapToSchema(obj: CityObject) {
    return objectToRow(obj);
  }

  private queue = new Map<string, QueueItem[]>();
  private opSeqs = new Map<string, number>();
  private confirmedSeqs = new Map<string, number>();
  private confirmedObjects = new Map<string, CityObject | null>();
  private confirmedChanges = new Map<string, CityObject | null | undefined>();
  private saveOutcomes = new Map<string, Promise<boolean>>();
  private deleteOutcomes = new Map<string, Promise<boolean>>();
  private lastSaveResults = new Map<string, boolean>();
  private lastDeleteResults = new Map<string, boolean>();
  private saveRollbackListeners: ((event: SaveReconciliationEvent) => void)[] = [];
  private batchDepth = 0;
  private activeBatch: BatchCollector | null = null;
  private batchReplayDepth = 0;
  private lastBatchSettlementPromise: Promise<boolean> | null = null;

  public onSaveRollback(listener: (event: SaveReconciliationEvent) => void): () => void {
    this.saveRollbackListeners.push(listener);
    return () => {
      this.saveRollbackListeners = this.saveRollbackListeners.filter(l => l !== listener);
    };
  }

  private emitSaveRollback(event: SaveReconciliationEvent) {
    for (const listener of this.saveRollbackListeners) listener(event);
  }

  private bumpSeq(key: string): number {
    const next = (this.opSeqs.get(key) ?? 0) + 1;
    this.opSeqs.set(key, next);
    return next;
  }

  private isLatestSeq(key: string, seq: number): boolean {
    return (this.opSeqs.get(key) ?? 0) === seq;
  }

  private advanceConfirmedObject(id: string, seq: number, value: CityObject | null) {
    if (seq >= (this.confirmedSeqs.get(id) ?? 0)) {
      this.confirmedSeqs.set(id, seq);
      this.confirmedObjects.set(id, cloneVal(value));
    }
  }

  private advanceConfirmedChange(scenarioId: string, id: string, seq: number, value: CityObject | null | undefined) {
    const k = changeKey(scenarioId, id);
    if (seq >= (this.confirmedSeqs.get(k) ?? 0)) {
      this.confirmedSeqs.set(k, seq);
      this.confirmedChanges.set(k, cloneVal(value));
    }
  }

  private snapshotConfirmedObject(id: string): CityObject | null {
    if (this.confirmedObjects.has(id)) return cloneVal(this.confirmedObjects.get(id)!);
    const existing = this.objects.get(id);
    if (existing) {
      const snap = cloneVal(existing);
      this.confirmedObjects.set(id, snap);
      return cloneVal(snap);
    }
    this.confirmedObjects.set(id, null);
    return null;
  }

  private snapshotConfirmedChange(scenarioId: string, id: string): CityObject | null | undefined {
    const k = changeKey(scenarioId, id);
    if (this.confirmedChanges.has(k)) return cloneVal(this.confirmedChanges.get(k));
    const cur = this.overlays.get(scenarioId)?.get(id);
    const snap = cur === undefined || cur === null ? cur : cloneVal(cur);
    this.confirmedChanges.set(k, snap);
    return cloneVal(snap);
  }

  private recordOutcome(map: Map<string, Promise<boolean>>, resultMap: Map<string, boolean>, key: string, promise: Promise<boolean>) {
    resultMap.delete(key);
    map.set(key, promise);
    void promise.then((ok) => {
      if (map.get(key) === promise) {
        map.delete(key);
        resultMap.set(key, ok);
      }
    });
  }

  private drainQueue(key: string) {
    const list = this.queue.get(key);
    if (!list || list.length === 0) {
      this.queue.delete(key);
      return;
    }
    const head = list[0];
    if (head.running) return;
    head.running = true;
    const step = head.kind === 'single'
      ? head.send().then(head.resolve, () => head.resolve(false))
      : head.done.catch(() => false);
    void step.finally(() => {
      const q = this.queue.get(key);
      if (q && q[0] === head) q.shift();
      if (!q || q.length === 0) this.queue.delete(key);
      else this.drainQueue(key);
    });
  }

  private queueSingleWrite(key: string, coalescable: boolean, send: () => Promise<boolean>): Promise<boolean> {
    let list = this.queue.get(key);
    if (!list) {
      list = [];
      this.queue.set(key, list);
    }
    const tail = list[list.length - 1];
    if (tail && !tail.running && tail.kind === 'single' && tail.coalescable && coalescable) {
      tail.send = send;
      return tail.done;
    }
    let resolve!: (ok: boolean) => void;
    const done = new Promise<boolean>((res) => { resolve = res; });
    list.push({ kind: 'single', coalescable, send, done, resolve });
    this.drainQueue(key);
    return done;
  }

  private queueGroupWrite(keys: string[], send: () => Promise<boolean>): Promise<boolean> {
    const unique = [...new Set(keys)];
    if (unique.length === 0) return Promise.resolve(true);
    const priors = unique.flatMap((k) => {
      const q = this.queue.get(k);
      return q && q.length ? [q[q.length - 1].done] : [];
    });
    // Start synchronously up to the first await when no prior write is pending on these keys
    const barrierDone = priors.length ? Promise.allSettled(priors).then(() => send()) : send();
    for (const k of unique) {
      let list = this.queue.get(k);
      if (!list) {
        list = [];
        this.queue.set(k, list);
      }
      list.push({ kind: 'barrier', done: barrierDone });
      this.drainQueue(k);
    }
    return barrierDone;
  }

  /** Whether a save or delete of this object is in flight or waiting (tests). */
  public hasPendingWrite(id: string) {
    if (this.queue.has(id)) return true;
    const suffix = `:${id}`;
    for (const k of this.queue.keys()) {
      if (k.startsWith('change:') && k.endsWith(suffix)) return true;
    }
    return false;
  }

  public async syncPost(obj: CityObject) {
    const payload = this.mapToSchema(obj);
    await apiPost('/api/objects', payload);
  }

  /** Writes changes of a proposal to base objects (POST /api/scenarios/{id}/changes). Base rows are not written. */
  public async syncChanges(scenarioId: string, changes: ChangeWrite[]) {
    if (changes.length === 0) return;
    await apiPost(`/api/scenarios/${encodeURIComponent(scenarioId)}/changes`, changes);
  }

  private isNotFoundError(err: unknown): boolean {
    return (err instanceof ApiError && err.status === 404) || (typeof err === 'object' && err !== null && (err as { status?: number }).status === 404);
  }

  private shouldReconcileError(err: unknown): boolean {
    const status = httpStatusOf(err);
    if (status === null) return true; // network drop, connection reset, or RequestTimeoutError
    return status === 408 || status === 502 || status === 503 || status === 504;
  }

  /**
   * Resolves to true once the latest delete of `id` is saved (or the server no longer had it), false when the server
   * refused or the request failed — the object is then back on the map, so the UI must not say "deleted".
   */
  public whenDeleteSettled(id: string): Promise<boolean> {
    const pending = this.deleteOutcomes.get(id);
    if (pending) return pending;
    if (this.lastDeleteResults.has(id)) return Promise.resolve(this.lastDeleteResults.get(id)!);
    return Promise.resolve(true);
  }

  /**
   * Resolves to true once the latest save (create, update, or proposal change) of `id` persisted on the backend,
   * or false if the write failed and was rolled back/reconciled.
   */
  public whenSaveSettled(id: string): Promise<boolean> {
    const direct = this.saveOutcomes.get(id);
    const active = this.getActiveScenarioId();
    const activeKey = changeKey(active, id);
    const change = active !== BASE_SCENARIO_ID ? this.saveOutcomes.get(activeKey) : undefined;
    if (direct && change) return Promise.all([direct, change]).then(([a, b]) => a && b);
    if (direct) return direct;
    if (change) return change;
    for (const [k, p] of this.saveOutcomes.entries()) {
      if (k.endsWith(`:${id}`)) return p;
    }
    const lastDirect = this.lastSaveResults.get(id);
    const lastChange = active !== BASE_SCENARIO_ID ? this.lastSaveResults.get(activeKey) : undefined;
    if (lastDirect !== undefined && lastChange !== undefined) return Promise.resolve(lastDirect && lastChange);
    if (lastDirect !== undefined) return Promise.resolve(lastDirect);
    if (lastChange !== undefined) return Promise.resolve(lastChange);
    return Promise.resolve(true);
  }

  /** Resolves to true if every currently pending save and delete succeeds, or false if any fails. */
  public async whenAllSavesSettled(): Promise<boolean> {
    for (;;) {
      const pending = [...this.saveOutcomes.values(), ...this.deleteOutcomes.values()];
      if (pending.length === 0) return true;
      const results = await Promise.all(pending);
      if (results.some(ok => !ok)) return false;
      if (this.saveOutcomes.size === 0 && this.deleteOutcomes.size === 0) return true;
    }
  }

  /** Groups all synchronous ObjectManager mutations inside `fn` into atomic backend batch requests. */
  public batchSaves<T>(fn: () => T): T {
    return this.runBatch(fn, false);
  }

  /** Internal helper used by HistoryManager to batch Undo/Redo mutations and await persistence settlement. */
  public batchSavesWithSettlement<T>(fn: () => T): { result: T; settled: Promise<boolean> } {
    this.batchReplayDepth++;
    try {
      const result = this.runBatch(fn, true);
      const settled = this.lastBatchSettlementPromise ?? Promise.resolve(true);
      this.lastBatchSettlementPromise = null;
      return { result, settled };
    } finally {
      this.batchReplayDepth--;
    }
  }

  private runBatch<T>(fn: () => T, isHistoryReplay: boolean): T {
    const isOuter = this.batchDepth === 0;
    if (isOuter) {
      this.activeBatch = { upserts: new Map(), deletes: new Map(), changes: new Map(), isHistoryReplay };
      this.lastBatchSettlementPromise = Promise.resolve(true);
    } else if (isHistoryReplay && this.activeBatch) {
      this.activeBatch.isHistoryReplay = true;
    }
    this.batchDepth++;
    let completed = false;
    try {
      const res = fn();
      completed = true;
      return res;
    } finally {
      this.batchDepth--;
      if (isOuter) {
        const collector = this.activeBatch!;
        this.activeBatch = null;
        if (completed) {
          this.lastBatchSettlementPromise = this.flushBatch(collector);
        }
      }
    }
  }

  public async syncDelete(id: string, allowBase = false) {
    const query = allowBase ? '?allow_base=true' : '';
    await apiDelete(`/api/objects/${encodeURIComponent(id)}${query}`);
  }

  public async syncDeleteMultiple(ids: string[], allowBase = false) {
    await apiDeleteBatch('/api/objects', ids, { allowBase });
  }

  public async syncPostMultiple(objs: CityObject[]) {
    const payload = objs.map(o => this.mapToSchema(o));
    await apiPostBatch('/api/objects/batch', payload);
  }

  private unpackStoredRow(row: ObjectRow): CityObject {
    const existing = this.objects.get(row.id) ?? this.confirmedObjects.get(row.id);
    const props = (row.properties ?? {}) as Record<string, unknown>;
    const obj = objectFromRow(row);
    if (!props.createdAt && existing?.createdAt) (obj as CityObject).createdAt = existing.createdAt;
    if (obj.type === 'road') this.syncRoadProperties(obj as RoadObject);
    return obj;
  }

  private async reconcileStoredObjects(
    targets: { id: string; target: CityObject | null; op: 'upsert' | 'delete' }[],
  ): Promise<Map<string, { confirmed: boolean; serverState: CityObject | null }> | null> {
    if (targets.length === 0) return new Map();
    const byId = new Map<string, ObjectRow>();
    try {
      if (targets.length === 1) {
        try {
          const row = await apiGet<ObjectRow>(`/api/objects/${encodeURIComponent(targets[0].id)}`, { timeoutMs: 4000 });
          if (row && typeof row === 'object' && row.id === targets[0].id) byId.set(row.id, row);
        } catch (err) {
          if (!this.isNotFoundError(err)) return null;
        }
      } else {
        for (let i = 0; i < targets.length; i += 200) {
          const slice = targets.slice(i, i + 200);
          const rows = await apiGet<ObjectRow[]>(
            `/api/objects?ids=${encodeURIComponent(slice.map(t => t.id).join(','))}`,
            { timeoutMs: 4000 },
          );
          if (!Array.isArray(rows)) return null;
          for (const r of rows) {
            if (r && typeof r === 'object' && typeof r.id === 'string') byId.set(r.id, r);
          }
        }
      }
    } catch {
      return null;
    }

    const out = new Map<string, { confirmed: boolean; serverState: CityObject | null }>();
    for (const t of targets) {
      const row = byId.get(t.id);
      if (t.op === 'delete') {
        out.set(t.id, { confirmed: !row, serverState: row ? this.unpackStoredRow(row) : null });
      } else {
        const matched = !!row && !!t.target && stableSchemaKey(row) === stableSchemaKey(this.mapToSchema(t.target));
        out.set(t.id, { confirmed: matched, serverState: row ? this.unpackStoredRow(row) : null });
      }
    }
    return out;
  }

  private async reconcileScenarioChanges(
    scenarioId: string,
    targets: { id: string; write: ChangeWrite }[],
  ): Promise<Map<string, { confirmed: boolean; serverState: CityObject | null | undefined }> | null> {
    if (targets.length === 0) return new Map();
    let rows: ScenarioChange[];
    try {
      rows = await apiGet<ScenarioChange[]>(`/api/scenario-changes?scenario_id=${encodeURIComponent(scenarioId)}`, { timeoutMs: 4000 });
      if (!Array.isArray(rows)) return null;
    } catch {
      return null;
    }

    const byId = new Map<string, ScenarioChange>();
    for (const c of rows) {
      if (c && typeof c.objectId === 'string') byId.set(c.objectId, c);
    }

    const out = new Map<string, { confirmed: boolean; serverState: CityObject | null | undefined }>();
    for (const t of targets) {
      const sc = byId.get(t.id);
      let confirmed = false;
      if (t.write.op === 'revert') confirmed = !sc;
      else if (t.write.op === 'delete') confirmed = sc?.op === 'delete';
      else if (t.write.op === 'modify') {
        confirmed = sc?.op === 'modify' && !!sc.object && !!t.write.object
          && stableSchemaKey(sc.object) === stableSchemaKey(t.write.object);
      }
      const serverState: CityObject | null | undefined = !sc
        ? undefined
        : sc.op === 'delete'
          ? null
          : sc.object
            ? this.unpack(sc.object, scenarioId)
            : undefined;
      out.set(t.id, { confirmed, serverState });
    }
    return out;
  }

  /** Ids of OpenStreetMap roads the user deleted. */
  public deletedOsmIds(): Promise<Set<string>> {
    if (this.deletedOsm) return Promise.resolve(this.deletedOsm);
    this.deletedOsmLoad ??= cacheGetMany<string[]>('osm-deleted', ['ids']).then(([ids]) => {
      // Deletions made before the list finished loading are kept too
      this.deletedOsm = new Set([...(ids ?? []), ...(this.deletedOsm ?? [])]);
      return this.deletedOsm;
    });
    return this.deletedOsmLoad;
  }

  private noteOsmDeletions(ids: string[], deleted: boolean) {
    const osm = ids.filter(id => id.startsWith('osm_'));
    if (osm.length === 0) return;
    this.deletedOsm ??= new Set();
    for (const id of osm) {
      if (deleted) this.deletedOsm.add(id);
      else this.deletedOsm.delete(id);
    }
    void cachePutMany('osm-deleted', [['ids', [...this.deletedOsm]]]);
  }

  /**
   * Adds objects (all at once: one update for the map and the network) and
   * waits until the backend has saved them, in chunks, a few at a time.
   * Rejects if any chunk was not saved and rolls back/reconciles any unpersisted
   * objects so local memory never retains phantom infrastructure.
   */
  public async addMultipleAndSave(objs: CityObject[], chunk = SAVE_CHUNK): Promise<void> {
    if (objs.length === 0) return;
    const preConfirmed = new Map<string, CityObject | null>();
    const seqs = new Map<string, number>();
    const prepared = objs.map(obj => this.prepareAddObject(obj));
    for (const fresh of prepared) {
      preConfirmed.set(fresh.id, this.snapshotConfirmedObject(fresh.id));
      seqs.set(fresh.id, this.bumpSeq(fresh.id));
      this.objects.set(fresh.id, fresh);
    }
    if (this.deletedOsm && prepared.some(o => this.deletedOsm!.has(o.id))) {
      this.noteOsmDeletions(prepared.map(o => o.id), false);
    }
    if (prepared.some(o => o.type === 'road' && o.osmProvenance)) this.liftBridges();
    this.notify(new Set(prepared.map(o => o.type)));

    const saved = prepared.map(o => this.objects.get(o.id)!).filter(Boolean);
    const chunks: CityObject[][] = [];
    for (let i = 0; i < saved.length; i += chunk) chunks.push(saved.slice(i, i + chunk));

    let nextChunk = 0;
    const failedChunks: CityObject[][] = [];
    let firstError: unknown = null;
    const worker = async () => {
      while (nextChunk < chunks.length) {
        const batch = chunks[nextChunk++];
        const keys = batch.map(o => o.id);
        const ok = await this.queueGroupWrite(keys, async () => {
          try {
            await this.syncPostMultiple(batch);
            for (const o of batch) this.advanceConfirmedObject(o.id, seqs.get(o.id)!, o);
            return true;
          } catch (err) {
            if (firstError === null) firstError = err;
            failedChunks.push(batch);
            return false;
          }
        });
        void ok;
      }
    };
    await Promise.all(Array.from({ length: Math.min(SAVES_AT_ONCE, chunks.length) }, worker));

    if (firstError !== null) {
      const failedItems = failedChunks.flat();
      let reconciled: Map<string, { confirmed: boolean; serverState: CityObject | null }> | null = null;
      if (this.shouldReconcileError(firstError)) {
        reconciled = await this.reconcileStoredObjects(failedItems.map(o => ({ id: o.id, target: o, op: 'upsert' as const })));
      }
      const reverted: { id: string; confirmed: CityObject | null }[] = [];
      const types = new Set<string>();
      for (const o of failedItems) {
        const seq = seqs.get(o.id)!;
        const rec = reconciled?.get(o.id);
        if (rec?.confirmed) {
          this.advanceConfirmedObject(o.id, seq, o);
          continue;
        }
        if (!this.isLatestSeq(o.id, seq)) continue;
        const restore = rec ? rec.serverState : preConfirmed.get(o.id) ?? null;
        this.confirmedSeqs.set(o.id, seq);
        this.confirmedObjects.set(o.id, cloneVal(restore));
        if (restore === null) this.objects.delete(o.id);
        else this.objects.set(o.id, cloneVal(restore));
        types.add(o.type);
        reverted.push({ id: o.id, confirmed: cloneVal(restore) });
      }
      if (reverted.length > 0) {
        if (failedItems.some(o => o.type === 'road' && o.osmProvenance)) this.liftBridges();
        this.notify(types);
        const sid = ownerOf(failedItems[0]);
        this.emitSaveRollback({ scenarioId: sid, reverted, revertedChanges: [] });
        showErrorToast(firstError, { context: 'save', prefix: 'Some objects could not be saved and were reverted:' });
        throw firstError;
      }
    }
  }

  public onChange(callback: (changedTypes: Set<string>) => void) {
    this.onChangeListener.push(callback);
    return () => {
      this.onChangeListener = this.onChangeListener.filter(cb => cb !== callback);
    };
  }

  /**
   * Listeners re-read what they show, but no object changed (e.g. the app switched workspace). The engine then
   * redraws without rebuilding the traffic graph or telling Simulate the network changed (docs/urbanos/SIMULATE_AUDIT.md).
   */
  public notifyViewOnly() {
    this.notify(new Set([VIEW_ONLY_CHANGE]));
  }

  public notify(changedTypes?: Set<string>) {
    const types = changedTypes || new Set<string>();
    this.onChangeListener.forEach(cb => cb(types));
  }

  /**
   * Raises imported OSM bridges and flyovers to deck height (in memory; see
   * bridgeElevation). Changed roads are stored as new objects, as with any
   * update, so the renderer redraws them.
   */
  public liftBridges() {
    bridgeGeometry(this.objects.values()).forEach(({ coordinates, originalIndices }, road) => {
      const sections = remapRoadSections(repairRoadSections(road), road.coordinates, coordinates, originalIndices);
      this.objects.set(road.id, { ...road, coordinates, sections });
    });
  }

  /** OSM way ids held as roads, whole or as pieces cut at a study-area boundary. */
  public osmWayIdsPresent(): Set<number> {
    const ids = new Set<number>();
    for (const o of this.objects.values()) if (o.type === 'road' && o.osmProvenance) ids.add(Number(o.osmProvenance.osmId));
    return ids;
  }

  /** The active scenario's objects: the baseline with the active proposal's changes applied, and its own objects. */
  public getAll(): CityObject[] {
    return this.viewOf(this.getActiveScenarioId());
  }

  /** What a scenario shows (baseline ⊕ its change set), whichever scenario is active. */
  public viewOf(scenarioId: string): CityObject[] {
    const out: CityObject[] = [];
    if (scenarioId === BASE_SCENARIO_ID) {
      for (const o of this.objects.values()) if (ownerOf(o) === BASE_SCENARIO_ID) out.push(o);
      return out;
    }
    const overlay = this.overlays.get(scenarioId);
    for (const o of this.objects.values()) {
      const owner = ownerOf(o);
      if (owner === scenarioId) out.push(o);
      else if (owner === BASE_SCENARIO_ID) {
        const ov = overlay?.get(o.id);
        if (ov === undefined) out.push(o);
        else if (ov !== null) out.push(ov);
      }
    }
    return out;
  }

  /** Every stored object of every scenario (the baseline, and each proposal's own objects), without overlays. */
  public getAllStored(): CityObject[] {
    return Array.from(this.objects.values());
  }

  /** The object with this id as the active scenario shows it (undefined when it is another proposal's or deleted here). */
  public getById(id: string): CityObject | undefined {
    const o = this.objects.get(id);
    if (!o) return undefined;
    const active = this.getActiveScenarioId(), owner = ownerOf(o);
    if (active === BASE_SCENARIO_ID) return owner === BASE_SCENARIO_ID ? o : undefined;
    if (owner === active) return o;
    if (owner !== BASE_SCENARIO_ID) return undefined;
    const ov = this.overlays.get(active)?.get(id);
    return ov === undefined ? o : ov ?? undefined;
  }

  public getByScenario(scenarioId: string): CityObject[] {
    return this.getAllStored().filter(obj => obj.scenarioId === scenarioId);
  }

  /** The proposal's changes to baseline objects: id → its version, or null for a tombstone. */
  public overlayOf(scenarioId: string): ReadonlyMap<string, CityObject | null> {
    return this.overlays.get(scenarioId) ?? new Map();
  }

  /** Whether a change to this id in the active scenario is a change to a baseline object inside a proposal. */
  private copyOnWrite(id: string): string | null {
    const active = this.getActiveScenarioId();
    if (active === BASE_SCENARIO_ID) return null;
    const o = this.objects.get(id);
    return o && ownerOf(o) === BASE_SCENARIO_ID ? active : null;
  }

  private overlayFor(scenarioId: string) {
    let m = this.overlays.get(scenarioId);
    if (!m) this.overlays.set(scenarioId, (m = new Map()));
    return m;
  }

  /**
   * The proposal's version of a base object. An object with the baseline's content (Undo back to it, or an edit
   * undone by hand) drops the change, so the proposal shows the baseline object itself again.
   */
  private putOverride(scenarioId: string, obj: CityObject, skipSync: boolean, coalescable = false): CityObject {
    const base = this.objects.get(obj.id)!;
    const prevConfirmed = this.snapshotConfirmedChange(scenarioId, obj.id);
    const overlay = this.overlayFor(scenarioId);
    let shown: CityObject;
    let write: ChangeWrite;
    let overlayVal: CityObject | undefined;
    if (contentKey(obj) === contentKey(base)) {
      overlay.delete(obj.id);
      overlayVal = undefined;
      shown = base;
      write = { objectId: obj.id, op: 'revert' };
    } else {
      shown = { ...obj, scenarioId } as CityObject;
      overlay.set(obj.id, shown);
      overlayVal = shown;
      write = { objectId: obj.id, op: 'modify', object: this.mapToSchema(shown) };
    }
    if (skipSync) {
      const seq = this.bumpSeq(changeKey(scenarioId, obj.id));
      this.advanceConfirmedChange(scenarioId, obj.id, seq, overlayVal);
      return shown;
    }
    if (this.activeBatch) {
      const k = changeKey(scenarioId, obj.id);
      const existing = this.activeBatch.changes.get(k);
      this.activeBatch.changes.set(k, {
        scenarioId,
        id: obj.id,
        write,
        prevConfirmed: existing ? existing.prevConfirmed : prevConfirmed,
      });
      return shown;
    }
    const seq = this.bumpSeq(changeKey(scenarioId, obj.id));
    const settled = this.executeWritePlan({
      scenarioId,
      upserts: [],
      deletes: [],
      changes: [{ scenarioId, id: obj.id, write, prevConfirmed, seq }],
      coalescable,
    });
    this.recordOutcome(this.saveOutcomes, this.lastSaveResults, obj.id, settled);
    this.recordOutcome(this.saveOutcomes, this.lastSaveResults, changeKey(scenarioId, obj.id), settled);
    return shown;
  }

  private putTombstones(scenarioId: string, ids: string[], skipSync: boolean) {
    if (ids.length === 0) return;
    const overlay = this.overlayFor(scenarioId);
    const prevById = new Map<string, CityObject | null | undefined>();
    for (const id of ids) {
      prevById.set(id, this.snapshotConfirmedChange(scenarioId, id));
      overlay.set(id, null);
    }
    if (skipSync) {
      for (const id of ids) {
        const seq = this.bumpSeq(changeKey(scenarioId, id));
        this.advanceConfirmedChange(scenarioId, id, seq, null);
      }
      return;
    }
    if (this.activeBatch) {
      for (const id of ids) {
        const k = changeKey(scenarioId, id);
        const existing = this.activeBatch.changes.get(k);
        this.activeBatch.changes.set(k, {
          scenarioId,
          id,
          write: { objectId: id, op: 'delete' },
          prevConfirmed: existing ? existing.prevConfirmed : prevById.get(id),
        });
      }
      return;
    }
    const changes = ids.map(id => ({
      scenarioId,
      id,
      write: { objectId: id, op: 'delete' as const },
      prevConfirmed: prevById.get(id),
      seq: this.bumpSeq(changeKey(scenarioId, id)),
    }));
    const settled = this.executeWritePlan({
      scenarioId,
      upserts: [],
      deletes: [],
      changes,
    });
    for (const id of ids) {
      this.recordOutcome(this.deleteOutcomes, this.lastDeleteResults, id, settled);
      this.recordOutcome(this.saveOutcomes, this.lastSaveResults, id, settled);
      this.recordOutcome(this.saveOutcomes, this.lastSaveResults, changeKey(scenarioId, id), settled);
    }
  }

  /** Puts in the changes of proposals loaded from the backend (GET /api/scenario-changes); nothing is saved. */
  public loadChanges(changes: readonly ScenarioChange[]) {
    for (const c of changes) {
      const sid = c.scenarioId;
      if (!sid || sid === BASE_SCENARIO_ID) continue;
      if (c.op === 'delete') {
        this.overlayFor(sid).set(c.objectId, null);
        this.confirmedChanges.set(changeKey(sid, c.objectId), null);
      } else if (c.op === 'modify' && c.object) {
        const unpacked = this.unpack(c.object, sid);
        this.overlayFor(sid).set(c.objectId, unpacked);
        this.confirmedChanges.set(changeKey(sid, c.objectId), cloneVal(unpacked));
      }
    }
  }

  /** A stored row (id, type, name, layerId, coordinates, properties) as an object of `scenarioId`. */
  public unpack(row: NonNullable<ScenarioChange['object']>, scenarioId: string): CityObject {
    const now = new Date().toISOString();
    const o = { createdAt: now, updatedAt: now, ...row.properties, id: row.id, type: row.type, name: row.name, layerId: row.layerId, scenarioId, coordinates: row.coordinates } as CityObject;
    if (o.type === 'road') this.syncRoadProperties(o as RoadObject);
    return o;
  }

  /**
   * Makes a proposal's state exactly `changes` (after a restore or a duplicate made by the backend): its own
   * objects and its overlay are replaced; the baseline is untouched. Nothing is saved (the backend already has it).
   */
  public replaceScenarioState(scenarioId: string, changes: readonly ScenarioChange[]) {
    if (scenarioId === BASE_SCENARIO_ID) throw new Error('The baseline has no change set');
    const types = new Set<string>();
    for (const o of [...this.objects.values()]) {
      if (o.scenarioId === scenarioId) {
        this.objects.delete(o.id);
        this.confirmedObjects.set(o.id, null);
        types.add(o.type);
      }
    }
    for (const o of this.overlays.get(scenarioId)?.values() ?? []) if (o) types.add(o.type);
    this.overlays.delete(scenarioId);
    const prefix = `change:${scenarioId}:`;
    for (const k of [...this.confirmedChanges.keys()]) if (k.startsWith(prefix)) this.confirmedChanges.delete(k);
    for (const c of changes) {
      if (c.op === 'add' && c.object) {
        const o = this.unpack(c.object, scenarioId);
        this.objects.set(o.id, o);
        this.confirmedObjects.set(o.id, cloneVal(o));
        types.add(o.type);
      } else if (c.op === 'modify' && c.object) {
        const o = this.unpack(c.object, scenarioId);
        this.overlayFor(scenarioId).set(o.id, o);
        this.confirmedChanges.set(changeKey(scenarioId, o.id), cloneVal(o));
        types.add(o.type);
      } else if (c.op === 'delete') {
        this.overlayFor(scenarioId).set(c.objectId, null);
        this.confirmedChanges.set(changeKey(scenarioId, c.objectId), null);
        const b = this.objects.get(c.objectId);
        if (b) types.add(b.type);
      }
    }
    this.notify(types.size ? types : undefined);
  }

  /** Forgets a deleted proposal's objects and changes (the backend already removed them). */
  public dropScenario(scenarioId: string): number {
    const own = this.getAllStored().filter(o => o.scenarioId === scenarioId);
    const n = own.length + (this.overlays.get(scenarioId)?.size ?? 0);
    this.overlays.delete(scenarioId);
    const prefix = `change:${scenarioId}:`;
    for (const k of [...this.confirmedChanges.keys()]) if (k.startsWith(prefix)) this.confirmedChanges.delete(k);
    if (own.length) this.deleteMultiple(own, true);
    else this.notify();
    return n;
  }

  public syncRoadProperties(road: RoadObject) {
    road.sections = repairRoadSections(road);
    if (road.sections.length === 0) {
      road.sections = this.synthesizeDefaultSections(road);
    }
    if (!road.sourceCoordinates) {
      road.sourceCoordinates = road.coordinates.map(point => [...point] as [number, number, number]);
    }
    
    const sec = road.sections[0];
    const carriagewayA = sec.carriagewayA;
    const carriagewayB = sec.carriagewayB;
    
    // Derive top-level fields
    road.laneCount = carriagewayA.lanes + (carriagewayB?.lanes || 0);
    road.isOneWay = !carriagewayB || carriagewayB.lanes === 0;
    
    const totalLanesWidth = (carriagewayA.lanes * carriagewayA.laneWidth) + (carriagewayB ? carriagewayB.lanes * carriagewayB.laneWidth : 0);
    const medianWidth = sec.hasMedian ? sec.medianWidth : 0;
    const leftFootpath = carriagewayA.leftRoadside.footpathWidth || 0;
    const rightFootpath = carriagewayB ? (carriagewayB.rightRoadside.footpathWidth || 0) : (carriagewayA.rightRoadside.footpathWidth || 0);
    
    road.width = totalLanesWidth + medianWidth + leftFootpath + rightFootpath;
    road.dividerWidth = medianWidth;
    road.hasDivider = sec.hasMedian;
    road.hasFootpath = leftFootpath > 0 || rightFootpath > 0;
    road.footpathWidth = Math.max(leftFootpath, rightFootpath);
    // A drawn flyover's ramps take a share of the surface road's capacity (BridgeFeasibilityEngine): kept through every
    // later edit and reload of the road, not reset by them (docs/OVERHAUL.md §27)
    const cut = road.flyoverImpact?.capacityReductionPercent ?? 0;
    road.trafficCapacity = cut > 0 ? Math.round(road.laneCount * 1000 * (1 - cut / 100)) : road.laneCount * 1000;
  }

  public synthesizeDefaultSections(road: RoadObject): RoadSectionProfile[] {
    const laneWidth = road.laneWidth || 3.5;
    const laneCount = road.laneCount || 2;
    const dividerWidth = road.dividerWidth || 0;
    const hasDivider = road.hasDivider || (dividerWidth > 0);
    const hasFootpath = road.hasFootpath || false;
    const footpathWidth = road.footpathWidth || 1.5;

    // Divide lanes among A and B
    let lanesA = laneCount;
    let lanesB = 0;
    
    if (!road.isOneWay) {
      lanesA = Math.ceil(laneCount / 2);
      lanesB = Math.floor(laneCount / 2);
      if (lanesB === 0 && laneCount > 1) {
        lanesB = 1;
        lanesA = laneCount - 1;
      }
    }

    const leftRoadside: RoadsideProfile = {
      footpathWidth: hasFootpath ? footpathWidth : 0,
      cycleTrackWidth: 0,
      vergeWidth: 0,
      parkingWidth: 0,
      drainageWidth: 0
    };

    const rightRoadside: RoadsideProfile = {
      footpathWidth: (hasFootpath && !hasDivider && lanesB > 0) || (hasFootpath && hasDivider) ? footpathWidth : 0,
      cycleTrackWidth: 0,
      vergeWidth: 0,
      parkingWidth: 0,
      drainageWidth: 0
    };

    const carriagewayA: CarriagewayProfile = {
      direction: road.isOneWay ? 'forward' : 'both',
      lanes: lanesA,
      laneWidth,
      leftRoadside: leftRoadside,
      rightRoadside: { footpathWidth: 0, cycleTrackWidth: 0, vergeWidth: 0, parkingWidth: 0, drainageWidth: 0 }
    };

    let carriagewayB: CarriagewayProfile | undefined = undefined;
    if (lanesB > 0) {
      carriagewayB = {
        direction: 'backward',
        lanes: lanesB,
        laneWidth,
        leftRoadside: { footpathWidth: 0, cycleTrackWidth: 0, vergeWidth: 0, parkingWidth: 0, drainageWidth: 0 },
        rightRoadside: rightRoadside
      };
    } else if (!hasDivider && !road.isOneWay) {
      // If undivided two-way, left and right roadsides apply to carriagewayA
      carriagewayA.rightRoadside = rightRoadside;
    } else if (road.isOneWay) {
      // One-way: left and right roadsides apply to carriagewayA
      carriagewayA.rightRoadside = rightRoadside;
    }

    const defaultSection: RoadSectionProfile = {
      startNodeIndex: 0,
      endNodeIndex: Math.max(0, road.coordinates.length - 1),
      totalRowWidth: road.width || (laneCount * laneWidth + dividerWidth + (hasFootpath ? footpathWidth * 2 : 0)),
      wideningPossible: true,
      hasMedian: hasDivider,
      medianWidth: dividerWidth,
      carriagewayA,
      carriagewayB,
      reservedSpaces: [],
      provenance: {
        originalSource: 'OSM',
        originalConfidence: 'estimated',
        geometryModified: false,
        profileModified: false,
        lastModifiedBy: 'importer',
        verificationStatus: 'unverified'
      }
    };

    return [defaultSection];
  }

  /**
   * Bridge feasibility checks of a flyover (on its ground-level path, before its elevation profile) against the
   * surface roads, and the capacity reduction each impacted surface road takes (ramp merge): the flyover with its
   * `feasibilityResult` and `surfaceRoadIds`, and for each impacted road the fields to update. Nothing is changed.
   * An as-built flyover (isAsBuiltFlyover) gets an information-only screen and no road updates, unless `edited` (a
   * geometry edit makes it a design, screened like a new one).
   */
  public flyoverFeasibility(obj: CityObject, opts: { edited?: boolean } = {}): { flyover: Partial<CityObject>; roadUpdates: { id: string; updates: Partial<RoadObject> }[] } {
    const flyover = { ...obj } as any;
    if (!flyover.groundCoordinates) applyFlyoverElevationProfile(flyover);
    const groundCoords: [number, number, number][] = flyover.groundCoordinates && flyover.groundCoordinates.length > 1
      ? flyover.groundCoordinates
      : flyover.coordinates;
    const surfaceRoads = Array.from(this.objects.values()).filter(o => o.type === 'road') as RoadObject[];
    const asBuilt = !opts.edited && isAsBuiltFlyover(obj as any);
    // Elevated metro in the model (OSM imports carry the model's default level: OSM does not map viaduct height)
    const metroLines = Array.from(this.objects.values()).filter(o => o.type === 'metro_line').map(o => {
      const m = o as any;
      const osm = m.osmId !== undefined || String(m.id).startsWith('osm_');
      const zs = (m.coordinates as [number, number, number][]).map(c => c[2] || 0);
      return { id: m.id, name: m.name || 'Metro line', coordinates: m.coordinates, level: Math.max(m.elevation || 0, ...zs),
        levelSource: osm ? 'osm_assumed' as const : 'drawn' as const, deckWidthM: osm ? undefined : m.deckWidth };
    });
    const feasibility = new BridgeFeasibilityEngine().run(groundCoords, flyover.elevation ?? 6.0, flyover.laneCount ?? 4, surfaceRoads, { asBuilt, roadClass: flyover.roadClass, designSpeedKmh: (flyover.alignment ? alignmentDesignSpeed(flyover as any) : null) ?? flyover.speedLimit ?? null, metroLines, deckWidthM: flyover.width });
    const roadUpdates: { id: string; updates: Partial<RoadObject> }[] = [];
    for (const impact of feasibility.surfaceRoadImpacts) {
      if (!this.objects.has(impact.roadId)) continue;
      roadUpdates.push({ id: impact.roadId, updates: {
        trafficCapacity: impact.reducedCapacity,
        flyoverImpact: {
          flyoverId: obj.id,
          flyoverName: obj.name,
          capacityReductionPercent: impact.capacityReductionPercent,
          originalCapacity: impact.originalCapacity,
          reason: impact.reason
        },
      } });
    }
    return { flyover: { feasibilityResult: feasibility, surfaceRoadIds: roadUpdates.map(u => u.id) } as any, roadUpdates };
  }

  private prepareAddObject(obj: CityObject): CityObject {
    const fresh = {
      ...obj,
      createdAt: obj.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as CityObject;

    if (fresh.type === 'road') {
      this.syncRoadProperties(fresh as RoadObject);
    } else if (fresh.type === 'flyover' || fresh.type === 'metro_flyover') {
      applyFlyoverElevationProfile(fresh);
      // The checks are worked out once, when the flyover is drawn (flyoverFeasibility); the capacity it takes from the
      // surface roads is applied by the drawing as part of the same Undo step (EditingEngine.finalizeDrawing), not here:
      // changed here, outside the history, Undo left those roads reduced (docs/OVERHAUL.md §27)
      if (!(fresh as any).feasibilityResult) Object.assign(fresh, this.flyoverFeasibility(fresh).flyover);
    }
    return fresh;
  }

  public add(obj: CityObject, skipSync = false) {
    const cow = this.copyOnWrite(obj.id);
    const fresh = this.prepareAddObject(obj);

    if (cow) {
      // Putting a base object back in a proposal (Undo of a delete there), or the proposal's version of it
      this.putOverride(cow, fresh, skipSync);
      this.notify(new Set([fresh.type]));
      return;
    }

    const prevConfirmed = this.snapshotConfirmedObject(obj.id);
    this.objects.set(obj.id, fresh);
    if (this.deletedOsm?.has(obj.id)) this.noteOsmDeletions([obj.id], false);
    this.notify(new Set([fresh.type]));

    if (skipSync) {
      const seq = this.bumpSeq(obj.id);
      this.advanceConfirmedObject(obj.id, seq, fresh);
      return;
    }
    const targetScenarioId = ownerOf(fresh);
    if (this.activeBatch) {
      this.activeBatch.deletes.delete(obj.id);
      const existing = this.activeBatch.upserts.get(obj.id);
      this.activeBatch.upserts.set(obj.id, {
        id: obj.id,
        target: cloneVal(fresh),
        prevConfirmed: existing ? existing.prevConfirmed : prevConfirmed,
        targetScenarioId,
        viaAddMultiple: existing?.viaAddMultiple ?? false,
      });
      return;
    }
    const seq = this.bumpSeq(obj.id);
    const settled = this.executeWritePlan({
      scenarioId: targetScenarioId,
      upserts: [{ id: obj.id, target: cloneVal(fresh), prevConfirmed, seq }],
      deletes: [],
      changes: [],
    });
    this.recordOutcome(this.saveOutcomes, this.lastSaveResults, obj.id, settled);
  }

  public addMultiple(objs: CityObject[], skipSync = false) {
    if (objs.length === 0) return;
    if (!skipSync && !this.activeBatch && objs.some(o => this.copyOnWrite(o.id))) {
      // Coordinate mixed proposal CoW overrides + stored adds in one batch plan
      this.batchSaves(() => this.addMultiple(objs, false));
      return;
    }
    const freshObjs = objs.map(obj => {
      const fresh = {
        ...obj,
        createdAt: obj.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as CityObject;

      if (fresh.type === 'road') {
        this.syncRoadProperties(fresh as RoadObject);
      } else if (fresh.type === 'flyover' || fresh.type === 'metro_flyover') {
        applyFlyoverElevationProfile(fresh);
      }
      return fresh;
    });

    const stored: { fresh: CityObject; prevConfirmed: CityObject | null }[] = [];
    for (const obj of freshObjs) {
      const cow = this.copyOnWrite(obj.id);
      if (cow) {
        this.putOverride(cow, obj, skipSync);
      } else {
        const prevConfirmed = this.snapshotConfirmedObject(obj.id);
        stored.push({ fresh: obj, prevConfirmed });
      }
    }

    for (const { fresh } of stored) this.objects.set(fresh.id, fresh);
    if (this.deletedOsm && stored.some(({ fresh }) => this.deletedOsm!.has(fresh.id))) {
      this.noteOsmDeletions(stored.map(({ fresh }) => fresh.id), false);
    }
    // New OSM bridges get their deck heights, and their approaches may be among these roads
    if (stored.some(({ fresh }) => fresh.type === 'road' && fresh.osmProvenance)) this.liftBridges();

    this.notify(new Set(freshObjs.map(o => o.type)));

    if (stored.length === 0) return;
    if (skipSync) {
      for (const { fresh } of stored) {
        const current = this.objects.get(fresh.id) ?? fresh;
        const seq = this.bumpSeq(fresh.id);
        this.advanceConfirmedObject(fresh.id, seq, current);
      }
      return;
    }

    if (this.activeBatch) {
      for (const { fresh, prevConfirmed } of stored) {
        const current = this.objects.get(fresh.id) ?? fresh;
        this.activeBatch.deletes.delete(fresh.id);
        const existing = this.activeBatch.upserts.get(fresh.id);
        this.activeBatch.upserts.set(fresh.id, {
          id: fresh.id,
          target: cloneVal(current),
          prevConfirmed: existing ? existing.prevConfirmed : prevConfirmed,
          targetScenarioId: ownerOf(current),
          viaAddMultiple: true,
        });
      }
      return;
    }

    const upserts = stored.map(({ fresh, prevConfirmed }) => {
      const current = this.objects.get(fresh.id) ?? fresh;
      return { id: fresh.id, target: cloneVal(current), prevConfirmed, seq: this.bumpSeq(fresh.id) };
    });
    const scenarioId = ownerOf(upserts[0].target);
    const settled = this.executeWritePlan({
      scenarioId,
      upserts,
      deletes: [],
      changes: [],
      useBatchUpsert: true,
    });
    for (const u of upserts) this.recordOutcome(this.saveOutcomes, this.lastSaveResults, u.id, settled);
  }

  /**
   * Changes an object. `replace` (Undo and Redo) puts back `updates` as the whole object: fields the other version
   * did not have go too (merged, a field an edit added, such as a flyover's impact on a road, stayed after Undo).
   */
  public update(id: string, updates: Partial<CityObject>, skipSync = false, replace = false) {
    const cow = this.copyOnWrite(id);
    const existing = cow ? this.getById(id) : this.objects.get(id);
    if (!existing) return;

    let updated = {
      ...(replace ? {} : existing),
      ...updates,
      updatedAt: new Date().toISOString(),
    } as CityObject;

    if (updated.type === 'road') {
      // Explicit sections (undo/redo and section-aware editors) already refer
      // to the supplied geometry. Otherwise carry profiles through the edit.
      if (existing.type === 'road' && updates.coordinates && !Object.hasOwn(updates, 'sections')) {
        updated.sections = remapRoadSections(existing.sections ?? [], existing.coordinates, updated.coordinates);
      }
      this.syncRoadProperties(updated as RoadObject);
    } else if (updated.type === 'flyover' || updated.type === 'metro_flyover') {
      applyFlyoverElevationProfile(updated);
    }

    if (cow) {
      // A base object edited in a proposal: copied on write into the proposal, the baseline row stays as it is
      this.putOverride(cow, updated, skipSync, true);
      this.notify(new Set([updated.type]));
      return;
    }

    const prevConfirmed = this.snapshotConfirmedObject(id);
    this.objects.set(id, updated);
    this.notify(new Set([updated.type]));

    if (skipSync) {
      const seq = this.bumpSeq(id);
      this.advanceConfirmedObject(id, seq, updated);
      return;
    }
    const targetScenarioId = ownerOf(updated);
    if (this.activeBatch) {
      this.activeBatch.deletes.delete(id);
      const prevEntry = this.activeBatch.upserts.get(id);
      this.activeBatch.upserts.set(id, {
        id,
        target: cloneVal(updated),
        prevConfirmed: prevEntry ? prevEntry.prevConfirmed : prevConfirmed,
        targetScenarioId,
        viaAddMultiple: prevEntry?.viaAddMultiple ?? false,
      });
      return;
    }
    const seq = this.bumpSeq(id);
    const settled = this.executeWritePlan({
      scenarioId: targetScenarioId,
      upserts: [{ id, target: cloneVal(updated), prevConfirmed, seq }],
      deletes: [],
      changes: [],
      coalescable: true,
    });
    this.recordOutcome(this.saveOutcomes, this.lastSaveResults, id, settled);
  }

  public delete(id: string, skipSync = false, opts: { allowBase?: boolean } = {}) {
    const cow = this.copyOnWrite(id);
    if (cow) {
      // A base object deleted in a proposal: a tombstone there; the baseline and the device's OSM deletion list keep it
      const shown = this.getById(id);
      if (!shown) return;
      this.putTombstones(cow, [id], skipSync);
      this.notify(new Set([shown.type]));
      return;
    }
    const existing = this.objects.get(id);
    if (existing) {
      const prevConfirmed = this.snapshotConfirmedObject(id);
      this.objects.delete(id);
      if (existing.scenarioId === BASE_SCENARIO_ID) this.noteOsmDeletions([id], true);
      if (existing.type === 'road' && existing.osmProvenance) this.liftBridges();
      this.notify(new Set([existing.type]));
      if (skipSync) {
        const seq = this.bumpSeq(id);
        this.advanceConfirmedObject(id, seq, null);
        return;
      }
      const allowBase = opts.allowBase === true;
      const targetScenarioId = ownerOf(existing);
      if (this.activeBatch) {
        this.activeBatch.upserts.delete(id);
        const prevDel = this.activeBatch.deletes.get(id);
        this.activeBatch.deletes.set(id, {
          id,
          existing: cloneVal(existing),
          prevConfirmed: prevDel ? prevDel.prevConfirmed : prevConfirmed,
          targetScenarioId,
          allowBase: allowBase || (prevDel?.allowBase ?? false),
          recordOsmDeletion: existing.scenarioId === BASE_SCENARIO_ID,
          viaDeleteMultiple: prevDel?.viaDeleteMultiple ?? false,
        });
        return;
      }
      const seq = this.bumpSeq(id);
      const settled = this.executeWritePlan({
        scenarioId: targetScenarioId,
        upserts: [],
        deletes: [{ id, existing: cloneVal(existing), prevConfirmed, seq, allowBase, recordOsmDeletion: existing.scenarioId === BASE_SCENARIO_ID, useBatchDelete: false }],
        changes: [],
      });
      this.recordOutcome(this.deleteOutcomes, this.lastDeleteResults, id, settled);
      this.recordOutcome(this.saveOutcomes, this.lastSaveResults, id, settled);
    }
  }

  /**
   * Removes objects. `recordOsmDeletion` (default) remembers removed OSM roads as deleted by the user, so later
   * loads do not bring them back; undoing an import, or replacing pieces of a way with the whole way, is not a
   * deletion by the user and passes false (docs/OVERHAUL.md §19).
   */
  public deleteMultiple(objs: CityObject[], skipSync = false, recordOsmDeletion = true, opts: { allowBase?: boolean } = {}) {
    if (objs.length === 0) return;
    const active = this.getActiveScenarioId();
    if (active !== BASE_SCENARIO_ID) {
      // Base objects are never removed from the store inside a proposal: the visible ones get tombstones there
      const baseOwned = objs.filter(o => this.copyOnWrite(o.id));
      if (baseOwned.length) {
        const run = () => {
          const tomb = baseOwned.filter(o => this.getById(o.id));
          if (tomb.length) this.putTombstones(active, tomb.map(o => o.id), skipSync);
          const ids = new Set(baseOwned.map(o => o.id));
          const rest = objs.filter(o => !ids.has(o.id));
          if (rest.length) this.deleteMultiple(rest, skipSync, recordOsmDeletion, opts);
          else if (tomb.length) this.notify(new Set(tomb.map(o => o.type)));
        };
        if (!skipSync && !this.activeBatch) this.batchSaves(run);
        else run();
        return;
      }
    }

    const removed: { existing: CityObject; prevConfirmed: CityObject | null }[] = [];
    objs.forEach(obj => {
      const existing = this.objects.get(obj.id);
      if (existing) {
        const prevConfirmed = this.snapshotConfirmedObject(obj.id);
        this.objects.delete(obj.id);
        removed.push({ existing, prevConfirmed });
      }
    });

    if (removed.length > 0) {
      if (recordOsmDeletion) this.noteOsmDeletions(removed.filter(({ existing }) => existing.scenarioId === BASE_SCENARIO_ID).map(({ existing }) => existing.id), true);
      // Heights round what went are worked out again, as when roads are added: an approach to a deleted deck goes
      // back down, and the whole way that replaced a clipped piece gets the heights it has without the piece
      // (worked out with both present, they differed from a direct import's by up to 1 m: docs/OVERHAUL.md §21)
      if (removed.some(({ existing }) => existing.type === 'road' && existing.osmProvenance)) this.liftBridges();
      this.notify(new Set(removed.map(({ existing }) => existing.type)));
      if (skipSync) {
        for (const { existing } of removed) {
          const seq = this.bumpSeq(existing.id);
          this.advanceConfirmedObject(existing.id, seq, null);
        }
        return;
      }
      const allowBase = opts.allowBase === true;
      if (this.activeBatch) {
        for (const { existing, prevConfirmed } of removed) {
          this.activeBatch.upserts.delete(existing.id);
          const prevDel = this.activeBatch.deletes.get(existing.id);
          this.activeBatch.deletes.set(existing.id, {
            id: existing.id,
            existing: cloneVal(existing),
            prevConfirmed: prevDel ? prevDel.prevConfirmed : prevConfirmed,
            targetScenarioId: ownerOf(existing),
            allowBase: allowBase || (prevDel?.allowBase ?? false),
            recordOsmDeletion: recordOsmDeletion && existing.scenarioId === BASE_SCENARIO_ID,
            viaDeleteMultiple: true,
          });
        }
        return;
      }
      const deletes = removed.map(({ existing, prevConfirmed }) => ({
        id: existing.id,
        existing: cloneVal(existing),
        prevConfirmed,
        seq: this.bumpSeq(existing.id),
        allowBase,
        recordOsmDeletion: recordOsmDeletion && existing.scenarioId === BASE_SCENARIO_ID,
        useBatchDelete: true,
      }));
      const settled = this.executeWritePlan({
        scenarioId: ownerOf(removed[0].existing),
        upserts: [],
        deletes,
        changes: [],
      });
      for (const d of deletes) {
        this.recordOutcome(this.deleteOutcomes, this.lastDeleteResults, d.id, settled);
        this.recordOutcome(this.saveOutcomes, this.lastSaveResults, d.id, settled);
      }
    }
  }

  private flushBatch(collector: BatchCollector): Promise<boolean> {
    const upserts = [...collector.upserts.values()].map(u => ({
      id: u.id,
      target: u.target,
      prevConfirmed: u.prevConfirmed,
      seq: this.bumpSeq(u.id),
    }));
    const deletes = [...collector.deletes.values()].map(d => ({
      id: d.id,
      existing: d.existing,
      prevConfirmed: d.prevConfirmed,
      seq: this.bumpSeq(d.id),
      allowBase: d.allowBase,
      recordOsmDeletion: d.recordOsmDeletion,
      useBatchDelete: d.viaDeleteMultiple || collector.deletes.size > 1,
    }));
    const changes = [...collector.changes.values()].map(c => ({
      scenarioId: c.scenarioId,
      id: c.id,
      write: c.write,
      prevConfirmed: c.prevConfirmed,
      seq: this.bumpSeq(changeKey(c.scenarioId, c.id)),
    }));
    if (upserts.length === 0 && deletes.length === 0 && changes.length === 0) {
      return Promise.resolve(true);
    }

    const scenarioId =
      changes[0]?.scenarioId ??
      collector.upserts.values().next().value?.targetScenarioId ??
      collector.deletes.values().next().value?.targetScenarioId ??
      this.getActiveScenarioId();

    const viaAddMultiple = [...collector.upserts.values()].some(u => u.viaAddMultiple);
    const settled = this.executeWritePlan({
      scenarioId,
      upserts,
      deletes,
      changes,
      useBatchUpsert: viaAddMultiple || upserts.length > 1,
      isHistoryReplay: collector.isHistoryReplay,
    });
    for (const u of upserts) this.recordOutcome(this.saveOutcomes, this.lastSaveResults, u.id, settled);
    for (const d of deletes) {
      this.recordOutcome(this.deleteOutcomes, this.lastDeleteResults, d.id, settled);
      this.recordOutcome(this.saveOutcomes, this.lastSaveResults, d.id, settled);
    }
    for (const c of changes) {
      this.recordOutcome(this.saveOutcomes, this.lastSaveResults, c.id, settled);
      this.recordOutcome(this.saveOutcomes, this.lastSaveResults, changeKey(c.scenarioId, c.id), settled);
      if (c.write.op === 'delete') this.recordOutcome(this.deleteOutcomes, this.lastDeleteResults, c.id, settled);
    }
    return settled;
  }

  private executeWritePlan(plan: {
    scenarioId: string;
    upserts: { id: string; target: CityObject; prevConfirmed: CityObject | null; seq: number }[];
    deletes: { id: string; existing: CityObject; prevConfirmed: CityObject | null; seq: number; allowBase: boolean; recordOsmDeletion: boolean; useBatchDelete: boolean }[];
    changes: { scenarioId: string; id: string; write: ChangeWrite; prevConfirmed: CityObject | null | undefined; seq: number }[];
    useBatchUpsert?: boolean;
    coalescable?: boolean;
    isHistoryReplay?: boolean;
  }): Promise<boolean> {
    const allKeys = [
      ...plan.upserts.map(u => u.id),
      ...plan.deletes.map(d => d.id),
      ...plan.changes.map(c => changeKey(c.scenarioId, c.id)),
    ];

    const run = async (): Promise<boolean> => {
      const committedUpserts: typeof plan.upserts = [];
      const committedDeletes: typeof plan.deletes = [];
      const committedChanges: typeof plan.changes = [];
      const failedUpserts: typeof plan.upserts = [];
      const failedDeletes: typeof plan.deletes = [];
      const failedChanges: typeof plan.changes = [];
      const failedChangeScenarios = new Set<string>();

      const byScenario = new Map<string, typeof plan.changes>();
      for (const c of plan.changes) {
        const list = byScenario.get(c.scenarioId) ?? [];
        list.push(c);
        byScenario.set(c.scenarioId, list);
      }

      const tasks: Promise<{ kind: 'upserts' | 'deletes' | 'changes'; sid?: string; ok: boolean; err?: unknown }>[] = [];

      if (plan.upserts.length > 0) {
        const payloadObjs = plan.upserts.map(u => this.objects.get(u.id) ?? u.target);
        const p = (!plan.useBatchUpsert && payloadObjs.length === 1)
          ? this.syncPost(payloadObjs[0])
          : this.syncPostMultiple(payloadObjs);
        tasks.push(p.then(() => ({ kind: 'upserts' as const, ok: true }), (e) => ({ kind: 'upserts' as const, ok: false, err: e })));
      }

      for (const [sid, list] of byScenario.entries()) {
        const p = this.syncChanges(sid, list.map(c => c.write));
        tasks.push(p.then(() => ({ kind: 'changes' as const, sid, ok: true }), (e) => ({ kind: 'changes' as const, sid, ok: false, err: e })));
      }

      if (plan.deletes.length > 0) {
        const allowBase = plan.deletes.some(d => d.allowBase);
        const p = (!plan.deletes[0].useBatchDelete && plan.deletes.length === 1)
          ? this.syncDelete(plan.deletes[0].id, allowBase)
          : this.syncDeleteMultiple(plan.deletes.map(d => d.id), allowBase);
        tasks.push(p.then(
          () => ({ kind: 'deletes' as const, ok: true }),
          (e) => this.isNotFoundError(e) ? ({ kind: 'deletes' as const, ok: true }) : ({ kind: 'deletes' as const, ok: false, err: e }),
        ));
      }

      const outcomes = await Promise.all(tasks);
      let firstErr: unknown = null;
      let storedErr: unknown = null;
      const changeErrs = new Map<string, unknown>();

      for (const o of outcomes) {
        if (o.ok) {
          if (o.kind === 'upserts') committedUpserts.push(...plan.upserts);
          else if (o.kind === 'deletes') committedDeletes.push(...plan.deletes);
          else if (o.kind === 'changes' && o.sid) committedChanges.push(...(byScenario.get(o.sid) ?? []));
        } else {
          if (firstErr === null) firstErr = o.err;
          if (o.kind === 'upserts') { failedUpserts.push(...plan.upserts); storedErr ??= o.err; }
          else if (o.kind === 'deletes') { failedDeletes.push(...plan.deletes); storedErr ??= o.err; }
          else if (o.kind === 'changes' && o.sid) {
            failedChanges.push(...(byScenario.get(o.sid) ?? []));
            failedChangeScenarios.add(o.sid);
            changeErrs.set(o.sid, o.err);
          }
        }
      }

      for (const u of committedUpserts) this.advanceConfirmedObject(u.id, u.seq, u.target);
      for (const d of committedDeletes) this.advanceConfirmedObject(d.id, d.seq, null);
      for (const c of committedChanges) {
        const val = c.write.op === 'revert'
          ? undefined
          : c.write.op === 'delete'
            ? null
            : this.overlays.get(c.scenarioId)?.get(c.id);
        this.advanceConfirmedChange(c.scenarioId, c.id, c.seq, val);
      }

      if (failedUpserts.length === 0 && failedDeletes.length === 0 && failedChanges.length === 0) {
        return true;
      }

      const err = firstErr;
      // Filter to latest-sequence items so superseded queued edits are never rolled back
      const activeUpserts = failedUpserts.filter(u => this.isLatestSeq(u.id, u.seq));
      const activeDeletes = failedDeletes.filter(d => this.isLatestSeq(d.id, d.seq));
      const activeChanges = failedChanges.filter(c => this.isLatestSeq(changeKey(c.scenarioId, c.id), c.seq));

      if (activeUpserts.length === 0 && activeDeletes.length === 0 && activeChanges.length === 0) {
        console.warn('[ObjectManager] Superseded write failed — newer edit queued:', err);
        return false;
      }

      // If the response may have been lost after server commit, reconcile against persisted backend state first
      let storedReconcile: Map<string, { confirmed: boolean; serverState: CityObject | null }> | null = null;
      const changesReconcile = new Map<string, Map<string, { confirmed: boolean; serverState: CityObject | null | undefined }>>();
      if ((activeUpserts.length > 0 || activeDeletes.length > 0) && this.shouldReconcileError(storedErr)) {
        const recTargets = [
          ...activeUpserts.map(u => ({ id: u.id, target: u.target, op: 'upsert' as const })),
          ...activeDeletes.map(d => ({ id: d.id, target: null, op: 'delete' as const })),
        ];
        storedReconcile = await this.reconcileStoredObjects(recTargets);
      }
      for (const sid of failedChangeScenarios) {
        const sErr = changeErrs.get(sid);
        if (!this.shouldReconcileError(sErr)) continue;
        const failedList = activeChanges.filter(c => c.scenarioId === sid);
        if (failedList.length === 0) continue;
        const rec = await this.reconcileScenarioChanges(sid, failedList.map(c => ({ id: c.id, write: c.write })));
        if (rec) changesReconcile.set(sid, rec);
      }

      const rollBackUpserts: { id: string; target: CityObject | null; seq: number; prevType: string; hadOsm?: boolean }[] = [];
      const rollBackDeletes: { id: string; target: CityObject | null; existing: CityObject; seq: number; recordOsmDeletion: boolean }[] = [];
      const rollBackChanges: { scenarioId: string; id: string; target: CityObject | null | undefined; seq: number; prevType?: string }[] = [];

      for (const u of activeUpserts) {
        const rec = storedReconcile?.get(u.id);
        if (rec?.confirmed) {
          this.advanceConfirmedObject(u.id, u.seq, u.target);
        } else {
          const target = rec ? rec.serverState : u.prevConfirmed;
          rollBackUpserts.push({ id: u.id, target: cloneVal(target), seq: u.seq, prevType: u.target.type, hadOsm: u.target.type === 'road' && !!u.target.osmProvenance });
        }
      }

      for (const d of activeDeletes) {
        const rec = storedReconcile?.get(d.id);
        if (rec?.confirmed) {
          this.advanceConfirmedObject(d.id, d.seq, null);
        } else {
          const target = rec ? rec.serverState : (d.prevConfirmed ?? d.existing);
          rollBackDeletes.push({ id: d.id, target: cloneVal(target), existing: d.existing, seq: d.seq, recordOsmDeletion: d.recordOsmDeletion });
        }
      }

      for (const c of activeChanges) {
        const rec = changesReconcile.get(c.scenarioId)?.get(c.id);
        if (rec?.confirmed) {
          const val = c.write.op === 'revert'
            ? undefined
            : c.write.op === 'delete'
              ? null
              : this.overlays.get(c.scenarioId)?.get(c.id);
          this.advanceConfirmedChange(c.scenarioId, c.id, c.seq, val);
        } else {
          const target = rec ? rec.serverState : c.prevConfirmed;
          const prevType = c.write.object?.type ?? this.objects.get(c.id)?.type;
          rollBackChanges.push({ scenarioId: c.scenarioId, id: c.id, target: cloneVal(target), seq: c.seq, prevType });
        }
      }

      // All active failures were reconciled as already committed on the server!
      if (rollBackUpserts.length === 0 && rollBackDeletes.length === 0 && rollBackChanges.length === 0) {
        return true;
      }

      // Attempt compensating server rollback if earlier sub-steps in a mixed multi-object batch committed
      let partialUncompensated = false;
      const compUpserts = committedUpserts.filter(u => this.isLatestSeq(u.id, u.seq));
      const compChanges = committedChanges.filter(c => this.isLatestSeq(changeKey(c.scenarioId, c.id), c.seq));
      if (compUpserts.length > 0 || compChanges.length > 0) {
        let compensated = true;
        try {
          if (compChanges.length > 0) {
            const grouped = new Map<string, ChangeWrite[]>();
            for (const c of compChanges) {
              const ops = grouped.get(c.scenarioId) ?? [];
              if (c.prevConfirmed === undefined) ops.push({ objectId: c.id, op: 'revert' });
              else if (c.prevConfirmed === null) ops.push({ objectId: c.id, op: 'delete' });
              else ops.push({ objectId: c.id, op: 'modify', object: this.mapToSchema(c.prevConfirmed) });
              grouped.set(c.scenarioId, ops);
            }
            for (const [sid, ops] of grouped.entries()) await this.syncChanges(sid, ops);
          }
          if (compUpserts.length > 0) {
            const toDelete = compUpserts.filter(u => u.prevConfirmed === null).map(u => u.id);
            const toRestore = compUpserts.filter(u => u.prevConfirmed !== null).map(u => u.prevConfirmed!);
            if (toDelete.length > 0) await this.syncDeleteMultiple(toDelete, true);
            if (toRestore.length > 0) await this.syncPostMultiple(toRestore);
          }
        } catch {
          compensated = false;
        }
        if (compensated) {
          for (const u of compUpserts) {
            rollBackUpserts.push({ id: u.id, target: cloneVal(u.prevConfirmed), seq: u.seq, prevType: u.target.type, hadOsm: u.target.type === 'road' && !!u.target.osmProvenance });
          }
          for (const c of compChanges) {
            const prevType = c.write.object?.type ?? this.objects.get(c.id)?.type;
            rollBackChanges.push({ scenarioId: c.scenarioId, id: c.id, target: cloneVal(c.prevConfirmed), seq: c.seq, prevType });
          }
        } else {
          partialUncompensated = true;
        }
      }

      // Execute local rollback strictly against captured target state & scenarioId
      const reverted: { id: string; confirmed: CityObject | null }[] = [];
      const revertedChanges: { id: string; confirmed: CityObject | null | undefined; resolvedView: CityObject | undefined }[] = [];
      const notifyTypes = new Set<string>();
      let lift = false;

      for (const u of rollBackUpserts) {
        if (!this.isLatestSeq(u.id, u.seq)) continue;
        this.confirmedSeqs.set(u.id, u.seq);
        this.confirmedObjects.set(u.id, cloneVal(u.target));
        if (u.target === null) {
          this.objects.delete(u.id);
        } else {
          this.objects.set(u.id, cloneVal(u.target));
        }
        notifyTypes.add(u.prevType);
        if (u.hadOsm || (u.target?.type === 'road' && !!u.target.osmProvenance)) lift = true;
        reverted.push({ id: u.id, confirmed: cloneVal(u.target) });
      }

      const restoredOsmDeleteIds: string[] = [];
      for (const d of rollBackDeletes) {
        if (!this.isLatestSeq(d.id, d.seq)) continue;
        const restored = d.target ?? d.existing;
        this.confirmedSeqs.set(d.id, d.seq);
        this.confirmedObjects.set(d.id, cloneVal(restored));
        if (restored === null) {
          this.objects.delete(d.id);
        } else {
          this.objects.set(d.id, cloneVal(restored));
          if (d.recordOsmDeletion && restored.scenarioId === BASE_SCENARIO_ID) restoredOsmDeleteIds.push(d.id);
        }
        notifyTypes.add(d.existing.type);
        if (d.existing.type === 'road' && d.existing.osmProvenance) lift = true;
        reverted.push({ id: d.id, confirmed: cloneVal(restored) });
      }
      if (restoredOsmDeleteIds.length > 0) this.noteOsmDeletions(restoredOsmDeleteIds, false);

      for (const c of rollBackChanges) {
        const k = changeKey(c.scenarioId, c.id);
        if (!this.isLatestSeq(k, c.seq)) continue;
        this.confirmedSeqs.set(k, c.seq);
        this.confirmedChanges.set(k, cloneVal(c.target));
        const overlay = this.overlayFor(c.scenarioId);
        if (c.target === undefined) overlay.delete(c.id);
        else overlay.set(c.id, cloneVal(c.target));
        if (c.prevType) notifyTypes.add(c.prevType);
        const resolvedView = c.target === undefined ? this.objects.get(c.id) : c.target ?? undefined;
        revertedChanges.push({ id: c.id, confirmed: cloneVal(c.target), resolvedView: cloneVal(resolvedView) });
      }

      if (lift) this.liftBridges();

      // Only notify UI/simulation listeners if the rollback affects the currently active scenario
      const activeScenario = this.getActiveScenarioId();
      const affectsActive =
        plan.scenarioId === BASE_SCENARIO_ID ||
        plan.scenarioId === activeScenario ||
        rollBackChanges.some(c => c.scenarioId === activeScenario || c.scenarioId === BASE_SCENARIO_ID) ||
        rollBackUpserts.some(u => (u.target ? ownerOf(u.target) : plan.scenarioId) === activeScenario) ||
        rollBackDeletes.some(d => ownerOf(d.existing) === activeScenario);
      if (affectsActive && notifyTypes.size > 0) {
        this.notify(notifyTypes);
      }

      if (reverted.length > 0 || revertedChanges.length > 0) {
        this.emitSaveRollback({
          scenarioId: plan.scenarioId,
          isHistoryReplay: plan.isHistoryReplay,
          reverted,
          revertedChanges,
        });
      }

      console.warn('[ObjectManager] Save failed — rolled back / reconciled unpersisted changes:', err);
      const prefix = partialUncompensated
        ? 'Operation partially saved — unpersisted changes were reverted:'
        : 'Unsaved change reverted —';
      showErrorToast(err, { context: 'save', prefix });
      return false;
    };

    if (plan.coalescable && plan.upserts.length === 1 && plan.deletes.length === 0 && plan.changes.length === 0) {
      return this.queueSingleWrite(plan.upserts[0].id, true, run);
    }
    if (plan.coalescable && plan.changes.length === 1 && plan.upserts.length === 0 && plan.deletes.length === 0) {
      return this.queueSingleWrite(changeKey(plan.changes[0].scenarioId, plan.changes[0].id), true, run);
    }
    return this.queueGroupWrite(allKeys, run);
  }

  public clear() {
    this.objects.clear();
    this.overlays.clear();
    this.confirmedObjects.clear();
    this.confirmedChanges.clear();
    this.lastSaveResults.clear();
    this.lastDeleteResults.clear();
    this.notify(new Set(['road', 'building', 'junction', 'flyover', 'utility', 'metro_line', 'metro_station', 'zone', 'gateway', 'metro_flyover']));
  }

  public loadFromGeoJSON(geojson: any, scenarioId: string) {
    // Basic import utility for GeoJSON
    if (!geojson || geojson.type !== 'FeatureCollection') return;
    
    geojson.features.forEach((feature: any) => {
      const props = feature.properties || {};
      const type = props.type || 'building';
      const id = feature.id || props.id || Math.random().toString(36).substr(2, 9);
      
      let coordinates: any;
      if (feature.geometry.type === 'Point') {
        coordinates = feature.geometry.coordinates; // [lng, lat, alt]
      } else if (feature.geometry.type === 'LineString') {
        coordinates = feature.geometry.coordinates; // [[lng, lat, alt], ...]
      } else if (feature.geometry.type === 'Polygon') {
        coordinates = feature.geometry.coordinates[0]; // Ring [[lng, lat, alt], ...]
      }

      const baseObj = {
        id,
        type,
        name: props.name || `${type.charAt(0).toUpperCase() + type.slice(1)} #${id.slice(0, 4)}`,
        layerId: props.layerId || `${type}s`,
        scenarioId,
        coordinates,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      if (type === 'road') {
        this.add({
          ...baseObj,
          type: 'road',
          roadClass: props.roadClass || 'local',
          width: props.width || 8,
          laneCount: props.laneCount || 2,
          laneWidth: props.laneWidth || 3.5,
          hasDivider: props.hasDivider ?? false,
          dividerWidth: props.dividerWidth || 2.0,
          hasFootpath: props.hasFootpath ?? true,
          footpathWidth: props.footpathWidth || 1.5,
          speedLimit: props.speedLimit || 50,
          isOneWay: props.isOneWay ?? false,
          trafficCapacity: props.trafficCapacity || 1200,
          connectedJunctions: props.connectedJunctions || [],
        });
      } else if (type === 'building') {
        const usageType = props.usageType || 'residential';
        const floors = props.floors || 4;
        const population = props.population || 40;
        this.add({
          ...baseObj,
          type: 'building',
          usageType,
          height: props.height || 15,
          floors,
          population,
          parkingSpaces: props.parkingSpaces || 10,
          waterDemand: props.waterDemand || 6000,
          electricityDemand: props.electricityDemand || 240,
          constructionYear: props.constructionYear || 2020,
          
          // Planning properties
          category: props.category || (usageType === 'commercial' ? 'commercial' : 'residential'),
          state: props.state || 'existing',
          source: props.source || 'municipal',
          residents: props.residents ?? (usageType === 'residential' ? population : 0),
          employees: props.employees ?? (usageType === 'commercial' ? Math.round(population * 0.8) : 0),
          parkingCapacity: props.parkingCapacity ?? (props.parkingSpaces || 10)
        });
      } else if (type === 'junction') {
        this.add({
          ...baseObj,
          type: 'junction',
          coordinates: coordinates as [number, number, number],
          connectedRoads: props.connectedRoads || [],
          hasSignals: props.hasSignals ?? true,
          signalTiming: props.signalTiming || 90,
          hasPedestrianCrossing: props.hasPedestrianCrossing ?? true,
        });
      } else if (type === 'flyover') {
        this.add({
          ...baseObj,
          type: 'flyover',
          roadClass: props.roadClass || 'arterial',
          width: props.width || 19,
          laneCount: props.laneCount || 4,
          laneWidth: props.laneWidth || 3.5,
          hasDivider: props.hasDivider ?? true,
          dividerWidth: props.dividerWidth || 2.0,
          hasFootpath: props.hasFootpath ?? true,
          footpathWidth: props.footpathWidth || 1.5,
          speedLimit: props.speedLimit || 80,
          isOneWay: props.isOneWay ?? false,
          elevation: props.elevation || 6.0,
          pierSpacing: props.pierSpacing || 30.0,
        });
      } else if (type === 'utility') {
        this.add({
          ...baseObj,
          type: 'utility',
          utilityType: props.utilityType || 'water',
          depth: props.depth || 1.5,
          capacity: props.capacity || 100,
        });
      }
    });
  }
}
