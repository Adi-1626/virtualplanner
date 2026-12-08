import type { CityObject, RoadObject } from '../objects/types';
import type { ObjectManager, SaveReconciliationEvent } from '../objects/ObjectManager';
import { addedVerticesOf, pruneStaleAddedVertices } from '../editing/addedVertices';

export type HistoryDiff =
  | {
      type: 'add';
      description?: string;
      objects: CityObject[];
    }
  | {
      type: 'update';
      description?: string;
      id: string;
      before: CityObject;
      after: CityObject;
      /**
       * Heights the app works out itself on every load (bridge decks and their approaches, ObjectManager.liftBridges):
       * kept in memory only, never sent to the backend, which holds the stored points they are worked out from.
       */
      local?: boolean;
    }
  | {
      type: 'delete';
      description?: string;
      objects: CityObject[];
    }
  | {
      type: 'snapshot';
      description?: string;
      before: CityObject[];
      after: CityObject[];
    }
  | {
      // Several diffs that form one user action (e.g. drawing a road that also
      // splits an existing road to create a T-junction). Undone/redone atomically.
      type: 'batch';
      description?: string;
      diffs: HistoryDiff[];
    };

/** Consecutive updates to the same object+field within this window merge into one undo step. */
const COALESCE_WINDOW_MS = 1000;

// Legacy interface preserved for backwards compatibility
export interface HistoryState {
  objectsSnapshot: CityObject[];
}

export class HistoryManager {
  /**
   * Undo and Redo per scenario (docs/SCENARIOS_AND_VERSIONING.md): a diff recorded in a proposal is undone only in
   * that proposal, never against the baseline or another proposal after switching. The scope is the object
   * manager's active scenario ('base' without one).
   */
  private stacks = new Map<string, { undo: HistoryDiff[]; redo: HistoryDiff[] }>();
  private scope(): { undo: HistoryDiff[]; redo: HistoryDiff[] } {
    const id = (this.objectManager as any)?.getActiveScenarioId?.() ?? 'base';
    let s = this.stacks.get(id);
    if (!s) this.stacks.set(id, (s = { undo: [], redo: [] }));
    if (id !== this.lastScope) { this.lastScope = id; this.lastCoalesceKey = null; }
    return s;
  }
  private lastScope = 'base';
  private get undoStack(): HistoryDiff[] { return this.scope().undo; }
  private set undoStack(v: HistoryDiff[]) { this.scope().undo = v; }
  private get redoStack(): HistoryDiff[] { return this.scope().redo; }
  private set redoStack(v: HistoryDiff[]) { this.scope().redo = v; }
  private maxDepth: number = 100;
  private onChangeListeners: (() => void)[] = [];
  private objectManager: ObjectManager | null = null;
  private unsubSaveRollback: (() => void) | null = null;
  private lastReplaySettled: Promise<boolean> = Promise.resolve(true);
  private lastSnapshot: CityObject[] | null = null;
  private lastCoalesceKey: string | null = null;
  private lastCoalesceAt = 0;

  constructor(objectManager?: ObjectManager) {
    if (objectManager) {
      this.setObjectManager(objectManager);
    }
  }

  public setObjectManager(objectManager: ObjectManager) {
    this.unsubSaveRollback?.();
    this.objectManager = objectManager;
    this.unsubSaveRollback = typeof (objectManager as Partial<ObjectManager>).onSaveRollback === 'function'
      ? objectManager.onSaveRollback((event) => this.reconcileFailedSave(event))
      : null;
  }

  /** Resolves once the latest undo/redo's backend persistence has settled (tests / UI checks). */
  public whenLastReplaySettled(): Promise<boolean> {
    return this.lastReplaySettled;
  }

  public onChange(callback: () => void) {
    this.onChangeListeners.push(callback);
    return () => {
      this.onChangeListeners = this.onChangeListeners.filter(cb => cb !== callback);
    };
  }

  private notify() {
    this.onChangeListeners.forEach(cb => cb());
  }

  private locked = false;

  /** While locked (Simulation mode) undo and redo do nothing, so the road network cannot change. */
  public setLocked(locked: boolean) {
    if (this.locked === locked) return;
    this.locked = locked;
    this.notify();
  }

  private clone<T>(val: T): T {
    return JSON.parse(JSON.stringify(val));
  }

  /** Pushes an already-cloned diff, clearing redo and enforcing max depth. */
  private push(diff: HistoryDiff, coalesceKey: string | null = null) {
    this.redoStack = [];
    this.undoStack.push(diff);
    if (this.undoStack.length > this.maxDepth) {
      this.undoStack.shift();
    }
    this.lastCoalesceKey = coalesceKey;
    this.lastCoalesceAt = Date.now();
    this.notify();
  }

  /**
   * Records newly added object(s) in history.
   */
  public recordAdd(objects: CityObject | CityObject[], description?: string) {
    const list = Array.isArray(objects) ? objects : [objects];
    if (list.length === 0) return;
    this.push({
      type: 'add',
      objects: this.clone(list),
      description: description || `Add ${list.length} object(s)`
    });
  }

  /**
   * Records an updated object in history with before/after state.
   * Pass a `coalesceKey` (e.g. `${id}:name`) for rapid repeated edits such as
   * typing, so that one Undo reverts the whole edit rather than one keystroke.
   */
  public recordUpdate(before: CityObject, after: CityObject, description?: string, coalesceKey?: string) {
    const top = this.undoStack[this.undoStack.length - 1];
    if (
      coalesceKey &&
      top?.type === 'update' &&
      top.id === before.id &&
      this.lastCoalesceKey === coalesceKey &&
      Date.now() - this.lastCoalesceAt < COALESCE_WINDOW_MS
    ) {
      top.after = this.clone(after);
      this.redoStack = [];
      this.lastCoalesceAt = Date.now();
      this.notify();
      return;
    }

    this.push({
      type: 'update',
      id: before.id,
      before: this.clone(before),
      after: this.clone(after),
      description: description || `Update ${before.name || before.id}`
    }, coalesceKey ?? null);
  }

  /**
   * Records several objects changed by one user action (a metro deck raised, and the stations on it following) as
   * one Undo step. With a `coalesceKey`, repeated calls within the coalesce window (a slider being dragged) merge into
   * the same step: each object keeps its first `before` and takes the latest `after`.
   */
  public recordUpdates(changes: { before: CityObject; after: CityObject }[], description?: string, coalesceKey?: string) {
    if (changes.length === 0) return;
    if (changes.length === 1) { this.recordUpdate(changes[0].before, changes[0].after, description, coalesceKey); return; }
    const top = this.undoStack[this.undoStack.length - 1];
    const fresh = !!coalesceKey && this.lastCoalesceKey === coalesceKey && Date.now() - this.lastCoalesceAt < COALESCE_WINDOW_MS;
    if (fresh && (top?.type === 'update' || (top?.type === 'batch' && top.diffs.every(d => d.type === 'update')))) {
      const diffs: HistoryDiff[] = top.type === 'batch' ? top.diffs : [top];
      for (const c of changes) {
        const d = diffs.find(x => x.type === 'update' && x.id === c.before.id);
        if (d && d.type === 'update') d.after = this.clone(c.after);
        else diffs.push({ type: 'update', id: c.before.id, before: this.clone(c.before), after: this.clone(c.after) });
      }
      if (top.type === 'update') this.undoStack[this.undoStack.length - 1] = { type: 'batch', description: description || top.description, diffs };
      this.redoStack = [];
      this.lastCoalesceAt = Date.now();
      this.notify();
      return;
    }
    this.push({
      type: 'batch',
      description: description || `Update ${changes.length} objects`,
      diffs: changes.map(c => ({ type: 'update', id: c.before.id, before: this.clone(c.before), after: this.clone(c.after) }) as HistoryDiff)
    }, coalesceKey ?? null);
  }

  /**
   * Records deleted object(s) in history.
   */
  public recordDelete(objects: CityObject | CityObject[], description?: string) {
    const list = Array.isArray(objects) ? objects : [objects];
    if (list.length === 0) return;
    this.push({
      type: 'delete',
      objects: this.clone(list),
      description: description || `Delete ${list.length} object(s)`
    });
  }

  /**
   * Pushes a custom structural diff onto the undo stack.
   */
  public pushDiff(diff: HistoryDiff) {
    if (diff.type === 'batch' && diff.diffs.length === 0) return;
    this.push(this.clone(diff));
  }

  /**
   * Backwards-compatible snapshot push.
   */
  public pushState(objects: CityObject[], description?: string) {
    const current = this.clone(objects);
    this.push({
      type: 'snapshot',
      before: this.lastSnapshot ?? [],
      after: current,
      description: description || (this.lastSnapshot ? 'State snapshot' : 'Initial state')
    });
    this.lastSnapshot = current;
  }

  // ── Applying diffs ──────────────────────────────────────────────────────────

  private applyToManager(diff: HistoryDiff, direction: 'undo' | 'redo') {
    const om = this.objectManager!;
    const undo = direction === 'undo';
    switch (diff.type) {
      // Objects put back are copies, so the store never shares arrays with the history (a later change in place
      // would alter what the next Undo or Redo puts back)
      case 'add':
        // Undoing an add (an import, a new road) puts things back as they were: not a deletion to remember.
        // Undo and Redo replay a change the user already made (and confirmed, for a delete), so they carry the
        // confirmation the backend asks for before removing imported base-city infrastructure (router.py)
        if (undo) om.deleteMultiple(diff.objects, false, false, { allowBase: true });
        else om.addMultiple(this.clone(diff.objects));
        break;
      case 'update':
        // The whole object as it was, not merged into the current one (docs/OVERHAUL.md §27)
        om.update(diff.id, this.clone(undo ? diff.before : diff.after), !!diff.local, true);
        break;
      case 'delete':
        if (undo) om.addMultiple(this.clone(diff.objects));
        else om.deleteMultiple(diff.objects, false, true, { allowBase: true });
        break;
      case 'snapshot':
        om.clear();
        (undo ? diff.before : diff.after).forEach(o => om.add(o));
        break;
      case 'batch': {
        // Undo in reverse order so dependent changes unwind correctly
        const ordered = undo ? [...diff.diffs].reverse() : diff.diffs;
        ordered.forEach(d => this.applyToManager(d, direction));
        break;
      }
    }
  }

  private applyToArray(result: CityObject[], diff: HistoryDiff, direction: 'undo' | 'redo'): CityObject[] {
    const undo = direction === 'undo';
    switch (diff.type) {
      case 'add':
      case 'delete': {
        const removing = (diff.type === 'add') === undo;
        if (removing) {
          const removeIds = new Set(diff.objects.map(o => o.id));
          return result.filter(o => !removeIds.has(o.id));
        }
        return [...result, ...diff.objects];
      }
      case 'update': {
        const target = undo ? diff.before : diff.after;
        return result.map(o => (o.id === diff.id ? target : o));
      }
      case 'snapshot':
        return [...(undo ? diff.before : diff.after)];
      case 'batch': {
        const ordered = undo ? [...diff.diffs].reverse() : diff.diffs;
        return ordered.reduce((acc, d) => this.applyToArray(acc, d, direction), result);
      }
    }
  }

  /**
   * Undoes the last operation.
   * If ObjectManager is bound, mutates it directly and returns updated objects.
   * If currentObjects array is passed, returns the computed result array.
   */
  public undo(currentObjects?: CityObject[]): CityObject[] | null {
    if (this.locked || this.undoStack.length === 0) return null;

    const diff = this.undoStack.pop()!;
    this.redoStack.push(diff);
    this.lastCoalesceKey = null;

    if (this.objectManager) {
      const scopeId = (this.objectManager as any)?.getActiveScenarioId?.() ?? 'base';
      const { settled } = typeof (this.objectManager as Partial<ObjectManager>).batchSavesWithSettlement === 'function'
        ? this.objectManager.batchSavesWithSettlement(() => this.applyToManager(diff, 'undo'))
        : { settled: (this.applyToManager(diff, 'undo'), Promise.resolve(true)) };
      this.lastReplaySettled = settled;
      void settled.then((ok) => {
        if (!ok) this.rollbackFailedReplay(scopeId, diff, 'undo');
      });
      this.notify();
      return this.objectManager.getAll();
    }

    const result = this.applyToArray(currentObjects ? [...currentObjects] : [], diff, 'undo');
    this.notify();
    return result;
  }

  /**
   * Redoes the last undone operation.
   * If ObjectManager is bound, mutates it directly and returns updated objects.
   * If currentObjects array is passed, returns the computed result array.
   */
  public redo(currentObjects?: CityObject[]): CityObject[] | null {
    if (this.locked || this.redoStack.length === 0) return null;

    const diff = this.redoStack.pop()!;
    this.undoStack.push(diff);
    this.lastCoalesceKey = null;

    if (this.objectManager) {
      const scopeId = (this.objectManager as any)?.getActiveScenarioId?.() ?? 'base';
      const { settled } = typeof (this.objectManager as Partial<ObjectManager>).batchSavesWithSettlement === 'function'
        ? this.objectManager.batchSavesWithSettlement(() => this.applyToManager(diff, 'redo'))
        : { settled: (this.applyToManager(diff, 'redo'), Promise.resolve(true)) };
      this.lastReplaySettled = settled;
      void settled.then((ok) => {
        if (!ok) this.rollbackFailedReplay(scopeId, diff, 'redo');
      });
      this.notify();
      return this.objectManager.getAll();
    }

    const result = this.applyToArray(currentObjects ? [...currentObjects] : [], diff, 'redo');
    this.notify();
    return result;
  }

  private rollbackFailedReplay(scopeId: string, diff: HistoryDiff, direction: 'undo' | 'redo') {
    const stack = this.stacks.get(scopeId);
    if (!stack) return;
    if (direction === 'undo') {
      if (stack.redo.at(-1) === diff) {
        stack.redo.pop();
        stack.undo.push(diff);
        if (scopeId === this.lastScope) this.lastCoalesceKey = null;
        this.notify();
      }
    } else if (stack.undo.at(-1) === diff) {
      stack.undo.pop();
      stack.redo.push(diff);
      if (scopeId === this.lastScope) this.lastCoalesceKey = null;
      this.notify();
    }
  }

  private reconcileFailedSave(event: SaveReconciliationEvent) {
    if (event.isHistoryReplay) return;
    const stack = this.stacks.get(event.scenarioId);
    if (!stack || stack.undo.length === 0) return;

    const revertedMap = new Map(event.reverted.map(r => [r.id, r.confirmed]));
    const revertedChangesMap = new Map(event.revertedChanges.map(r => [r.id, r.resolvedView]));
    const handledStored = new Set<string>();
    const handledChanges = new Set<string>();

    let changed = false;
    const nextUndo: HistoryDiff[] = [];
    for (let i = stack.undo.length - 1; i >= 0; i--) {
      const reconciled = this.reconcileDiff(stack.undo[i], revertedMap, revertedChangesMap, handledStored, handledChanges);
      if (reconciled !== stack.undo[i]) changed = true;
      if (reconciled !== null) nextUndo.push(reconciled);
    }
    if (!changed) return;
    stack.undo = nextUndo.reverse();
    if (event.scenarioId === this.lastScope) this.lastCoalesceKey = null;
    this.notify();
  }

  private reconcileDiff(
    diff: HistoryDiff,
    revertedMap: ReadonlyMap<string, CityObject | null>,
    revertedChangesMap: ReadonlyMap<string, CityObject | undefined>,
    handledStored: Set<string>,
    handledChanges: Set<string>,
  ): HistoryDiff | null {
    switch (diff.type) {
      case 'add': {
        let touched = false;
        const kept = diff.objects.filter((o) => {
          if (!handledStored.has(o.id) && revertedMap.has(o.id)) {
            handledStored.add(o.id);
            touched = true;
            return revertedMap.get(o.id) !== null;
          }
          if (!handledChanges.has(o.id) && revertedChangesMap.has(o.id)) {
            handledChanges.add(o.id);
            touched = true;
            return revertedChangesMap.get(o.id) !== undefined;
          }
          return true;
        });
        if (!touched) return diff;
        return kept.length > 0 ? { ...diff, objects: kept } : null;
      }
      case 'delete': {
        let touched = false;
        const kept = diff.objects.filter((o) => {
          if (!handledStored.has(o.id) && revertedMap.has(o.id)) {
            handledStored.add(o.id);
            touched = true;
            return revertedMap.get(o.id) === null;
          }
          if (!handledChanges.has(o.id) && revertedChangesMap.has(o.id)) {
            handledChanges.add(o.id);
            touched = true;
            return revertedChangesMap.get(o.id) === undefined;
          }
          return true;
        });
        if (!touched) return diff;
        return kept.length > 0 ? { ...diff, objects: kept } : null;
      }
      case 'update': {
        if (diff.local) return diff;
        if (!handledStored.has(diff.id) && revertedMap.has(diff.id)) {
          handledStored.add(diff.id);
          const confirmed = revertedMap.get(diff.id);
          if (!confirmed || sameObjectContent(diff.before, confirmed)) return null;
          return { ...diff, after: this.clone(confirmed) };
        }
        if (!handledChanges.has(diff.id) && revertedChangesMap.has(diff.id)) {
          handledChanges.add(diff.id);
          const resolved = revertedChangesMap.get(diff.id);
          if (!resolved || sameObjectContent(diff.before, resolved)) return null;
          return { ...diff, after: this.clone(resolved) };
        }
        return diff;
      }
      case 'batch': {
        let subChanged = false;
        const rev: HistoryDiff[] = [];
        for (let i = diff.diffs.length - 1; i >= 0; i--) {
          const r = this.reconcileDiff(diff.diffs[i], revertedMap, revertedChangesMap, handledStored, handledChanges);
          if (r !== diff.diffs[i]) subChanged = true;
          if (r !== null) rev.push(r);
        }
        if (!subChanged) return diff;
        const nextDiffs = rev.reverse();
        return nextDiffs.length > 0 ? { ...diff, diffs: nextDiffs } : null;
      }
      case 'snapshot':
        return diff;
    }
  }

  public canUndo(): boolean {
    return !this.locked && this.undoStack.length > 0;
  }

  public canRedo(): boolean {
    return !this.locked && this.redoStack.length > 0;
  }

  public getUndoStackCount(): number {
    return this.undoStack.length;
  }

  public getRedoStackCount(): number {
    return this.redoStack.length;
  }

  /** Forgets one scenario's Undo and Redo (it was deleted, or restored to a saved version). */
  public clearScope(scenarioId: string) {
    this.stacks.delete(scenarioId);
    this.lastCoalesceKey = null;
    this.notify();
  }

  /** Tells listeners the active scenario changed (Undo and Redo now act on its own history). */
  public scopeChanged() {
    this.lastCoalesceKey = null;
    this.notify();
  }

  public clear() {
    this.stacks.clear();
    this.lastSnapshot = null;
    this.lastCoalesceKey = null;
    this.notify();
  }
}

/**
 * Deletes an object and records it for Undo: the Build panel's Delete button and the Delete key
 * (TwinCityEngine.deleteObjectWithHistory), here so the whole-network edit tests run the same code.
 *
 * In the same Undo step:
 * - a drawn flyover gives back the capacity its ramps took from the surface roads;
 * - a drawn road / flyover takes back the vertices its crossings and end junctions put into OTHER roads
 *   (`addedNetworkVertices`, editing/addedVertices.ts), under the same safety rules as a reshape: only a vertex we added,
 *   still exactly there, not an end, not a section boundary, and not used by anything else in the scenario.
 */
export function deleteWithHistory(objects: ObjectManager, history: HistoryManager, id: string, opts: { allowBase?: boolean } = {}): CityObject | null {
  return objects.batchSaves(() => {
    const obj = objects.getById(id);
    if (!obj) return null;
    const beforeAll = new Map(objects.getAll().map(o => [o.id, o]));
    const diffs: HistoryDiff[] = [];
    // A drawn flyover gives back the capacity its ramps took from the surface roads
    const impacted = (obj.type === 'flyover' || obj.type === 'metro_flyover')
      ? objects.getAll().filter((o): o is RoadObject => o.type === 'road' && o.flyoverImpact?.flyoverId === id) : [];
    for (const before of impacted) {
      const { flyoverImpact: _gone, ...after } = before;
      void _gone;
      objects.update(before.id, after as CityObject, false, true);
      diffs.push({ type: 'update', id: before.id, before, after: objects.getById(before.id)!, description: `Ramp merge removed from ${before.name || before.id}` });
    }
    // The vertices it put into other roads: a deleted line passes through none of them any more
    const recorded = addedVerticesOf(obj);
    if (recorded.length) {
      const pruned = pruneStaleAddedVertices(id, recorded, [], { objects, scenarioId: objects.getActiveScenarioId() });
      diffs.push(...pruned.diffs);
    }
    for (const d of diffs) if (d.type === 'update') beforeAll.set(d.id, objects.getById(d.id)!);
    objects.delete(id, false, opts);
    const heights = heightDiffs(objects, beforeAll, id);
    if (diffs.length || heights.length) history.pushDiff({ type: 'batch', description: `Delete ${obj.name || obj.type}`, diffs: [...diffs, { type: 'delete', objects: [obj] }, ...heights] });
    else history.recordDelete(obj, `Delete ${obj.name || obj.type}`);
    return obj;
  });
}

function sameObjectContent(a: CityObject, b: CityObject): boolean {
  const strip = (o: CityObject) => JSON.stringify(o, function (this: any, k, v) {
    if ((k === 'updatedAt' || k === 'createdAt' || k === 'scenarioId') && this && typeof this === 'object' && 'type' in this) return undefined;
    if (v && typeof v === 'object' && !Array.isArray(v)) return Object.fromEntries(Object.keys(v).sort().map(x => [x, v[x]]));
    return v;
  });
  return strip(a) === strip(b);
}

function heightDiffs(objects: ObjectManager, before: ReadonlyMap<string, CityObject>, deletedId: string): HistoryDiff[] {
  const out: HistoryDiff[] = [];
  for (const o of objects.getAll()) {
    const b = before.get(o.id);
    if (!b || b === o || o.id === deletedId) continue;
    out.push({ type: 'update', id: o.id, before: b, after: o, local: true, description: `Heights of ${o.name || o.id} worked out again` });
  }
  return out;
}
