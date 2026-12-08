import type { StudyArea, DrivableObject } from './StudyAreaExplorer';
import { TrafficMicroSim, STEP_S, type MicroSimOptions } from './TrafficMicroSim';
import { snapDemandPlan, type DemandPlan } from './StudyDemand';
import { countChecks, sectionDirections, readCorridorRun, areaContext, combineAnalysis, type RoadAnalysisResult, type CountCheck, type CorridorRun } from './RoadAnalysis';
import type { RoadSection } from './roadSection';
import type { CountJunction } from '../calibration/observedCounts';
import type { SupplyParams } from './supplyParams';
import { assignTraffic, subareaDemand, SUBAREA_METER } from './staticAssignment';
import { summarizeEmissions, araiAreaEstimate, type EmissionAccumulator } from '../emissions/emissions';
import type { VehicleKind } from './TrafficMicroSim';
import type { SupplyModel } from './supplyConfig';
import type { BuildingPoint } from './indianSupply';

/**
 * One repeatable analysis of a selected road (docs/OVERHAUL.md §9):
 *
 *  1. the area's demand at the chosen hour is assigned to the whole study
 *     area by user equilibrium (staticAssignment.ts): every road's volume,
 *     v/c, the select-link analysis and the area's bottlenecks;
 *  2. the paths that cross the selected road's neighbourhood (the corridor,
 *     CORRIDOR_RANGE_M along the roads from it) become the corridor's demand,
 *     each trip entering where its path enters and taking the same links;
 *  3. the corridor is micro-simulated with several random seeds (warm-up,
 *     then a counted window), with delay attribution and queue tracing.
 *
 * Same inputs, same result. Plain data in and out: runs in a Web Worker
 * (analysis.worker.ts) or, without one (tests), on the calling thread in
 * slices.
 */
export interface AnalysisJob {
  area: StudyArea;
  /** The selected road's neighbourhood (same network, smaller range), simulated vehicle by vehicle. */
  corridor: StudyArea;
  roads: ReadonlyMap<string, DrivableObject>;
  options: Omit<MicroSimOptions, 'demandTrips' | 'linkCostFactors' | 'watchRoadIds' | 'watchSegmentKeys' | 'seed'> & { seed?: number };
  /** p13 tuned (estimated) supply set for the area assignment (supplyParams.ts); absent: the defaults. The micro-simulation's own speeds are not tuned. */
  supply?: SupplyParams | null;
  /** p14: the Indian urban supply model for the area assignment and the corridor's desired speeds (supplyConfig.ts); absent = 'p13'. */
  supplyModel?: SupplyModel;
  /** p14 synthetic demo model: local-road route-choice factor (staticAssignment AssignmentOptions.localCostFactor). */
  localCostFactor?: number;
  /** p16: IRC:93 volume-warranted signals (staticAssignment AssignmentOptions.signalWarrantScale); absent = off. */
  signalWarrantScale?: number;
  /** p14: OSM building centroids of the area for the side-friction inference (null: access points only). */
  buildings?: readonly BuildingPoint[] | null;
  plan: DemandPlan;
  section: RoadSection;
  hourFactor: number;
  seeds: readonly number[];
  warmupS: number;
  measureS: number;
  countJunctions?: readonly CountJunction[];
}

export interface AnalysisOutput {
  result: RoadAnalysisResult;
  counts: CountCheck[];
  /** The corridor's demand (veh/h at the run's hour), frozen, for the live view and comparisons. */
  corridorPlan: DemandPlan;
  /** Corridor supply used by the analysis micro-simulation, carried out so LiveTrafficCore matches it (F1). */
  supply?: {
    supplyModel: SupplyModel;
    desiredSpeedKmh?: Record<string, number>;
    signalPoints?: readonly (readonly [number, number])[];
  };
  /** Planned vehicles per hour given a route in the area, and those that cannot reach their destination. */
  routedVph: number;
  unroutedVph: number;
  timings: { assignmentMs: number; simulationMs: number };
  elapsedMs: number;
}

export const DEFAULT_SEEDS = [42, 7, 11] as const;
export const CORRIDOR_RANGE_M = 700;
export const DEFAULT_ANALYSIS = { warmupS: 300, measureS: 900, seeds: DEFAULT_SEEDS } as const;

/** The corridor's demand from an assignment: paths cut to the corridor, as a plan. */
export function corridorPlanOf(job: AnalysisJob, assignment: ReturnType<typeof assignTraffic>): DemandPlan {
  const inside = new Set(job.corridor.segments.map(s => s.key));
  const held = { vph: 0 };
  const trips = subareaDemand(assignment, inside, 1, { meter: SUBAREA_METER.enabled, held });
  const vph = trips.reduce((n, t) => n + t.vehiclesPerHour, 0);
  const heldNote = held.vph >= 1 ? ` A further ${Math.round(held.vph).toLocaleString()} veh/h are held in queues on roads before the neighbourhood that the assignment loads above their capacity (modelled), so they do not reach it within the hour.` : '';
  return { trips, provenance: { ...job.plan.provenance, vehiclesPerHour: vph, pairCount: trips.length,
    label: `Traffic the area assignment routes through the neighbourhood of the selected road (${Math.round(vph).toLocaleString()} veh/h at this hour), each vehicle entering where its route enters and taking the same roads.${heldNote} ${job.plan.provenance.label}` } };
}

export async function runAnalysisJob(job: AnalysisJob, onProgress?: (share: number) => void, yieldEveryMs = 25, cancelled?: () => boolean): Promise<AnalysisOutput> {
  // Never report progress before the caller holds the run (main-thread fallback runs synchronously up to the first await)
  await new Promise<void>(r => setTimeout(r, 0));
  if (cancelled?.()) throw new Error('cancelled');
  const t0 = Date.now();
  const segs = new Set(job.area.segments.map(s => s.key));
  const ds = job.supply?.demandScale ?? 1;
  const trips = snapDemandPlan(job.plan, job.area.network, 250, segs, { preferMainNetwork: true }).map(t => ({ ...t, vehiclesPerHour: t.vehiclesPerHour * job.hourFactor * ds }));
  const assignment = assignTraffic(job.area, job.roads, trips, { signalPoints: job.options.signalPoints, junctionEdits: job.options.junctionEdits, supply: job.supply ?? undefined,
    supplyModel: job.supplyModel, buildings: job.buildings, localCostFactor: job.localCostFactor, signalWarrantScale: job.signalWarrantScale });
  // p14: the corridor's vehicles take the same car free-flow speeds as their desired speeds
  const desiredSpeedKmh = assignment.supplyModel === 'p14' ? Object.fromEntries(assignment.links.filter(l => l.carFfsKmh).map(l => [l.id, l.carFfsKmh!])) : undefined;
  // p14: junctions the assignment takes as signalised with no mapped signal are signalised in the corridor too (with mapped
  // signals given; without them the micro-simulation estimates signals from the road classes itself)
  const simSignals = assignment.inferredSignalPoints?.length && job.options.signalPoints ? [...job.options.signalPoints, ...assignment.inferredSignalPoints] : job.options.signalPoints;
  const assignmentMs = Date.now() - t0;
  await new Promise<void>(r => setTimeout(r, 0));
  if (cancelled?.()) throw new Error('cancelled');
  onProgress?.(0.15);

  const dirs = sectionDirections(job.area, job.section, job.roads);
  const demandVph = job.plan.provenance.vehiclesPerHour * job.hourFactor * ds;
  const ctx = areaContext(assignment, job.area, job.roads, job.section, dirs, demandVph);
  const corridorPlan = corridorPlanOf(job, assignment);
  const corridorSegs = new Set(job.corridor.segments.map(s => s.key));
  const microTrips = snapDemandPlan(corridorPlan, job.corridor.network, 60, corridorSegs);

  const runSteps = Math.round((job.warmupS + job.measureS) / STEP_S);
  const total = runSteps * job.seeds.length;
  let done = 0, last = Date.now();
  const tick = async () => {
    done++;
    if (Date.now() - last > yieldEveryMs) {
      onProgress?.(0.15 + 0.85 * done / total);
      await new Promise<void>(r => setTimeout(r, 0));
      if (cancelled?.()) throw new Error('cancelled');
      last = Date.now();
    }
  };
  const runs: CorridorRun[] = [];
  const emissionRuns: { seed: number; acc: EmissionAccumulator }[] = [];
  let counts: CountCheck[] = [];
  const t1 = Date.now();
  for (const seed of job.seeds) {
    const sim = new TrafficMicroSim(job.corridor, job.roads, { ...job.options, signalPoints: simSignals, seed, watchSegmentKeys: job.section.segmentKeys, demandTrips: microTrips, ...(desiredSpeedKmh ? { desiredSpeedKmh, pcuSet: 'indo-hcm' as const } : {}) });
    sim.setHourFactor(1);
    const layouts = job.countJunctions?.length && seed === job.seeds[0] ? sim.setCountZones(job.countJunctions.map(j => ({ id: j.id, lng: j.location.lon, lat: j.location.lat, radiusM: j.location.matched?.kind === 'roundabout' ? 70 : 60 }))) : [];
    const warm = Math.round(job.warmupS / STEP_S);
    for (let i = 0; i < warm; i++) { sim.step(); await tick(); }
    sim.startAnalysis();
    for (let i = warm; i < runSteps; i++) { sim.step(); await tick(); }
    runs.push(readCorridorRun(sim, seed, job.corridor, job.roads, job.section, dirs, corridorPlan.provenance.vehiclesPerHour));
    const acc = sim.emissionAccumulator();
    if (acc) emissionRuns.push({ seed, acc });
    if (layouts.length) counts = countChecks(sim, layouts, job.countJunctions!);
  }
  const result = combineAnalysis(ctx, runs, dirs, job.section, { roads: new Set(job.corridor.segments.map(s => s.roadId)).size, demandVph: corridorPlan.provenance.vehiclesPerHour, rangeM: job.corridor.rangeMeters }, job.plan.provenance);
  result.emissions = summarizeEmissions(emissionRuns);
  result.areaEmissions = araiAreaEstimate(vkmByKind(assignment));
  onProgress?.(1);
  const routedVph = trips.reduce((n, t) => n + t.vehiclesPerHour, 0) - assignment.unroutedVeh;
  return {
    result,
    counts,
    corridorPlan,
    supply: {
      supplyModel: assignment.supplyModel,
      ...(desiredSpeedKmh ? { desiredSpeedKmh } : {}),
      ...(simSignals ? { signalPoints: simSignals } : {}),
    },
    routedVph,
    unroutedVph: assignment.unroutedVeh,
    timings: { assignmentMs, simulationMs: Date.now() - t1 },
    elapsedMs: Date.now() - t0,
  };
}

/** Vehicle-km per hour by class over the whole area assignment (stored path flows × path length × class share of each OD). */
export function vkmByKind(a: ReturnType<typeof assignTraffic>): Map<VehicleKind, number> {
  const out = new Map<VehicleKind, number>();
  const pathKm = a.paths.map(p => { let m = 0; for (const li of p) m += a.links[li].lengthM; return m / 1000; });
  a.odPaths.forEach((ps, oi) => {
    const od = a.ods[oi];
    let km = 0;
    for (const { pathId, share } of ps) km += share * pathKm[pathId];
    if (km <= 0 || od.veh <= 0) return;
    od.kinds.forEach((v, k) => out.set(k, (out.get(k) ?? 0) + v * km));
  });
  return out;
}
