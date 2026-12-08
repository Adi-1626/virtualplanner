import type { DrivableObject } from './StudyAreaExplorer';
import type { LogicalJunction } from './junctionGroups';
import type { SupplyModel } from './supplyConfig';
import { P14 } from './supplyConfig';
import { ircCategory } from './roadParameters';
import { roadGroupKey } from './indianSupply';

/**
 * The control the area assignment gives a junction that has no edit, no roundabout and no mapped signal, as a label for
 * the Design panel "New connection junction control" (AGY A6). Mirrors the simulation's own rules, read only:
 *  - p13 supply (default model): signals only where mapped (staticAssignment signalNear); everything else is priority.
 *  - p14 supply (synthetic model): indianSupply.inferredSignalPoints: 3+ arms and at least two DIFFERENT roads (by
 *    name / ref, roadGroupKey) of IRC category <= P14.inferSignals.maxCategory (arterial / sub-arterial), not ramps;
 *    and, when the recorded synthetic model uses them, IRC:93 volume-warranted signals decided by the hour's flows.
 * The earlier label counted road ids of class arterial / highway (two pieces of one road counted twice) and ignored the
 * supply model, so it showed "Estimated signal" at junctions the default model runs as priority
 * (AGY_CLAUDE_INTEGRATION_REVIEW.md D2).
 */
export function estimatedJunctionControlLabel(
  junction: Pick<LogicalJunction, 'approaches' | 'exits'>,
  roadOf: (id: string) => DrivableObject | undefined,
  supplyModel: SupplyModel,
  volumeWarrants = false,
): string {
  if (supplyModel !== 'p14') return 'Priority (estimated; no mapped signal)';
  const arms = new Set([...junction.approaches, ...junction.exits].map(a => `${[...a.roadIds].sort().join('|')}@${Math.round(a.bearingDeg / 30) % 12}`));
  const { maxCategory } = P14.inferSignals.value;
  const groups = new Set<string>();
  for (const a of [...junction.approaches, ...junction.exits]) {
    for (const id of a.roadIds) {
      const r = roadOf(id);
      const hw = r?.type === 'road' ? r.osmProvenance?.originalTags?.highway ?? '' : '';
      if (/_link$/.test(hw) || ircCategory(r) > maxCategory) continue;
      groups.add(roadGroupKey(r, id));
    }
  }
  if (arms.size >= 3 && groups.size >= 2) return 'Estimated signal (two main roads meet)';
  return volumeWarrants ? 'Priority (estimated; a signal if the hour\'s volumes meet the IRC:93 warrant)' : 'Priority (estimated)';
}
