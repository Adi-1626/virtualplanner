import type { DrivableObject } from './StudyAreaExplorer';
import { contentKey } from './StudyDemand';

/**
 * What a proposal changes in the drivable network, against the existing city (base scenario): roads it builds, roads it
 * removes (closures, deletions) and roads it edits (same id, other geometry, lanes, direction or speed). Read by the
 * scenario-aware city network (demand/scenarioSkeleton.ts) and by the area demand, so that a new road neither creates
 * demand of its own at the study-area edge nor is invisible to the city routes that decide which trips cross the area.
 */
export interface ScenarioDelta {
  added: DrivableObject[];
  removed: DrivableObject[];
  /** Same id in both, changed in a way that matters to routing: [before, after]. */
  changed: [DrivableObject, DrivableObject][];
  /** Content key of the delta ('' when the proposal changes no road). */
  key: string;
}

const EMPTY: ScenarioDelta = { added: [], removed: [], changed: [], key: '' };

/** The routing-relevant signature of a road: geometry, lanes, direction, speed, class. */
function signature(r: DrivableObject): string {
  const x = r as DrivableObject & { laneCount?: number; isOneWay?: boolean; speedLimit?: number; roadClass?: string; lanesForward?: number; lanesBackward?: number };
  return JSON.stringify([r.coordinates.map(c => [Math.round(c[0] * 1e6), Math.round(c[1] * 1e6), Math.round((c[2] ?? 0) * 10)]), x.laneCount ?? null, x.lanesForward ?? null, x.lanesBackward ?? null, x.isOneWay ?? null, x.speedLimit ?? null, x.roadClass ?? null]);
}

export function scenarioDelta(base: readonly DrivableObject[], current: readonly DrivableObject[]): ScenarioDelta {
  const b = new Map(base.map(r => [r.id, r]));
  const c = new Map(current.map(r => [r.id, r]));
  const added: DrivableObject[] = [], removed: DrivableObject[] = [], changed: [DrivableObject, DrivableObject][] = [];
  for (const [id, r] of c) {
    const o = b.get(id);
    if (!o) added.push(r);
    else if (o !== r && signature(o) !== signature(r)) changed.push([o, r]);
  }
  for (const [id, r] of b) if (!c.has(id)) removed.push(r);
  if (!added.length && !removed.length && !changed.length) return EMPTY;
  const key = contentKey({ a: added.map(r => [r.id, signature(r)]), r: removed.map(r => r.id), c: changed.map(([, r]) => [r.id, signature(r)]) });
  return { added, removed, changed, key };
}

/** Ids of roads the proposal built (not in the existing city). */
export const newRoadIds = (d: ScenarioDelta): Set<string> => new Set(d.added.map(r => r.id));
