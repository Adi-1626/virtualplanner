import React from 'react';
import { AlertCircle, CheckCircle2, Info, Wrench } from 'lucide-react';
import { isAccessRestricted } from '../../engine/simulation/accessRestriction';
import { joinsExplanation, type SectionJoins } from '../../engine/simulation/RoadAnalysis';
import { roadConnections, type RoadConnections } from '../../engine/simulation/roadConnections';
import type { SimulationModeState } from '../../engine/simulation/SimulationMode';
import type { DrivableObject, StudyArea } from '../../engine/simulation/StudyAreaExplorer';

export type DiagnosticCertainty = 'confirmed' | 'possible';

export type DiagnosticFixAction =
  | 'open_design'
  | 'rerun_analysis'
  | 'rerun_comparison'
  | 'select_road'
  | 'enable_city_rerouting';

export interface EmptyRoadFinding {
  step: number;
  certainty: DiagnosticCertainty;
  message: string;
  fixLabel?: string;
  fixAction?: DiagnosticFixAction;
}

export interface EmptyRoadDiagnosticInput {
  roadId: string;
  road?: DrivableObject;
  allRoads: readonly DrivableObject[];
  analysisOutput?: SimulationModeState['analysis']['output'];
  analysisOutdated: boolean;
  comparisonStaleReason?: string | null;
  area?: StudyArea | null;
  corridor?: { segments: readonly { roadId: string }[] } | null;
  joins?: SectionJoins | null;
  addedRoadIds: ReadonlySet<string>;
  baselineAreaRoadIds?: ReadonlySet<string> | null;
  connections?: RoadConnections | null;
}

/**
 * Ordered diagnostic explaining why a selected road receives < 50 veh/h in Simulate.
 * Distinguishes confirmed structural/state causes from possible behavioural explanations.
 */
export function diagnoseEmptyRoad(input: EmptyRoadDiagnosticInput): EmptyRoadFinding {
  const {
    roadId,
    road,
    allRoads,
    analysisOutdated,
    comparisonStaleReason,
    area,
    corridor,
    joins,
    addedRoadIds,
    baselineAreaRoadIds,
  } = input;

  // (1) Road not in the active scenario
  if (!road) {
    return {
      step: 1,
      certainty: 'confirmed',
      message: 'This road is not in the active scenario (it may be built in another proposal or only in base).',
      fixLabel: 'Open Design',
      fixAction: 'open_design',
    };
  }

  // (2) Analysis or comparison outdated
  if (analysisOutdated || comparisonStaleReason) {
    return {
      step: 2,
      certainty: 'confirmed',
      message: comparisonStaleReason
        ? `Comparison is outdated: ${comparisonStaleReason}`
        : 'The analysis is outdated after a recent edit.',
      fixLabel: comparisonStaleReason ? 'Re-run comparison' : 'Re-run analysis',
      fixAction: comparisonStaleReason ? 'rerun_comparison' : 'rerun_analysis',
    };
  }

  // (3) Not in the study area / outside the 700 m corridor
  const inArea = !area || area.segments.some(s => s.roadId === roadId);
  if (!inArea) {
    return {
      step: 3,
      certainty: 'confirmed',
      message: 'This road is not in the current study area.',
      fixLabel: 'Select road to study',
      fixAction: 'select_road',
    };
  }
  const inCorridor = !corridor || corridor.segments.some(s => s.roadId === roadId);
  if (!inCorridor) {
    return {
      step: 3,
      certainty: 'confirmed',
      message: 'This road is outside the 700 m simulated corridor (area assignment only).',
      fixLabel: 'Focus on this road',
      fixAction: 'select_road',
    };
  }

  const conn = input.connections ?? roadConnections(road, allRoads);

  // (4) Not connected
  const problem = area?.problems.find(
    p => p.roadIds.includes(roadId) && (p.kind === 'isolated' || p.kind === 'near_miss' || p.kind === 'open_end'),
  );
  const noGraphJoins = conn.start.length === 0 && conn.end.length === 0 && conn.along.length === 0;
  const noSectionJoins = joins && joins.ends.every(e => e.roads.length === 0) && joins.mid.every(m => m.roads.length === 0);
  if (problem || noGraphJoins || noSectionJoins) {
    const why = joinsExplanation(joins ?? undefined);
    return {
      step: 4,
      certainty: 'confirmed',
      message: problem
        ? `Not connected: ${problem.title}`
        : `Not connected to the road network${why ? ` (${why})` : ''}.`,
      fixLabel: 'Connect in Design',
      fixAction: 'open_design',
    };
  }

  // (5) One-way against the flow / access restricted
  if (isAccessRestricted(road)) {
    return {
      step: 5,
      certainty: 'confirmed',
      message: 'Access is restricted: only trips starting or ending on this road can use it, not through traffic.',
      fixLabel: 'Edit access in Design',
      fixAction: 'open_design',
    };
  }
  if (road.isOneWay) {
    return {
      step: 5,
      certainty: 'possible',
      message: 'This road is one-way; traffic travelling in the opposite direction cannot use it.',
      fixLabel: 'Check direction in Design',
      fixAction: 'open_design',
    };
  }

  // (6) Deck > 3 m above grade with no ramp
  const maxZ = Math.max(0, ...(road.coordinates ?? []).map(c => Number(c[2] ?? 0)));
  const hasEndJoin = conn.start.length > 0 || conn.end.length > 0;
  if (maxZ > 3 && !hasEndJoin && (conn.over.length > 0 || conn.under.length > 0 || conn.along.length === 0)) {
    return {
      step: 6,
      certainty: 'confirmed',
      message: `Deck is ${Math.round(maxZ)} m above grade with no ramp connecting its ends to surface roads.`,
      fixLabel: 'Add ramp in Design',
      fixAction: 'open_design',
    };
  }

  // (7) Local class (no through traffic by design)
  if (road.roadClass === 'local') {
    return {
      step: 7,
      certainty: 'possible',
      message: 'Local road class: carries no through-traffic cordon demand by design.',
      fixLabel: 'Edit road class in Design',
      fixAction: 'open_design',
    };
  }

  // (8) New road whose users travel outside this study area today
  if (addedRoadIds.has(roadId) && baselineAreaRoadIds) {
    const joinedIds = [...conn.start, ...conn.end, ...conn.along];
    const touchesOutsideBaseline = joinedIds.some(id => !baselineAreaRoadIds.has(id));
    if (touchesOutsideBaseline) {
      return {
        step: 8,
        certainty: 'confirmed',
        message: 'Its users travel outside this study area today: the frozen area demand has no trip that needs it.',
        fixLabel: 'Try city re-routing (synthetic)',
        fixAction: 'enable_city_rerouting',
      };
    }
  }

  // (9) Otherwise: no trip is faster on it at this demand
  return {
    step: 9,
    certainty: 'possible',
    message: 'No trip is faster on it at this demand (correct result).',
  };
}

export interface EmptyRoadDiagnosticProps {
  sim: SimulationModeState;
  roadId: string;
  road?: DrivableObject;
  allRoads: readonly DrivableObject[];
  volumeVph: number;
  addedRoadIds: ReadonlySet<string>;
  baselineAreaRoadIds?: ReadonlySet<string> | null;
  onFix?: (action: DiagnosticFixAction, roadId: string) => void;
}

export const EmptyRoadDiagnostic: React.FC<EmptyRoadDiagnosticProps> = ({
  sim,
  roadId,
  road,
  allRoads,
  volumeVph,
  addedRoadIds,
  baselineAreaRoadIds,
  onFix,
}) => {
  if (volumeVph >= 50) return null;
  const out = sim.analysis.output;
  const finding = diagnoseEmptyRoad({
    roadId,
    road,
    allRoads,
    analysisOutput: out,
    analysisOutdated: !!sim.analysis.outdated,
    comparisonStaleReason: sim.comparison.staleReason,
    area: sim.area,
    corridor: sim.corridor,
    joins: null,
    addedRoadIds,
    baselineAreaRoadIds,
  });

  const isConfirmed = finding.certainty === 'confirmed';
  const Icon = finding.step === 9 ? CheckCircle2 : isConfirmed ? AlertCircle : Info;

  return (
    <div
      className={`rounded-xl border px-3 py-2 text-xs space-y-1 ${
        isConfirmed
          ? 'border-amber-400/35 bg-amber-500/10 text-amber-100'
          : 'border-white/10 bg-white/[0.03] text-slate-300'
      }`}
      data-testid="empty-road-diagnostic"
      data-step={finding.step}
      data-certainty={finding.certainty}
    >
      <div className="flex items-start gap-2">
        <Icon size={14} className={`mt-0.5 shrink-0 ${isConfirmed ? 'text-amber-300' : 'text-cyan-300'}`} aria-hidden />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="font-semibold text-white">Why is this road empty?</span>
            <span
              className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                isConfirmed ? 'bg-amber-400/20 text-amber-200' : 'bg-slate-700/80 text-slate-300'
              }`}
            >
              {isConfirmed ? 'Confirmed cause' : 'Possible explanation'}
            </span>
          </div>
          <p className="leading-snug">{finding.message}</p>
          {finding.fixLabel && finding.fixAction && onFix && (
            <button
              type="button"
              onClick={() => onFix(finding.fixAction!, roadId)}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-cyan-300 hover:text-white underline cursor-pointer"
              data-testid="empty-road-fix"
            >
              <Wrench size={11} aria-hidden />
              {finding.fixLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
