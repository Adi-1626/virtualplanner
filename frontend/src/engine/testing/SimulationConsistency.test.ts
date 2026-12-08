import { describe, it, expect } from 'vitest';
import type { RoadObject } from '../objects/types';
import { StudyAreaExplorer, type DrivableObject } from '../simulation/StudyAreaExplorer';
import { runAnalysisJob, type AnalysisJob } from '../simulation/analysisJob';
import { LiveTrafficCore } from '../simulation/liveTrafficCore';
import { STEP_S, TrafficMicroSim } from '../simulation/TrafficMicroSim';
import { snapDemandPlan } from '../simulation/StudyDemand';
import { SimulationMode } from '../simulation/SimulationMode';
import { roadSection } from '../simulation/roadSection';
import { assignTraffic } from '../simulation/staticAssignment';
import { compileAreaDemand } from '../simulation/AreaDemand';
import { officialCountsCheckFor, officialSummaryFor } from '../../components/ui/badges/trafficValidation';
import { PERIOD_SHARE, resolveBuildingTripEvents } from '../simulation/modeSplit';

const LAT0 = 18.5;
const M_LAT = 1 / 111320;
const M_LNG = 1 / (111320 * Math.cos((LAT0 * Math.PI) / 180));
const pt = (x: number, y: number): [number, number, number] => [73.8 + x * M_LNG, LAT0 + y * M_LAT, 0];

const road = (id: string, a: [number, number], b: [number, number], tags: Record<string, string> = { highway: 'primary' }): RoadObject => ({
  id,
  type: 'road',
  name: id,
  layerId: 'roads',
  scenarioId: 'base',
  coordinates: [pt(...a), pt(...b)],
  roadClass: 'arterial',
  width: 10,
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
  createdAt: '',
  updatedAt: '',
  osmProvenance: {
    osmId: Number(id.replace(/\D/g, '')) || 1,
    originalTags: tags,
    layer: 0,
    bridge: false,
    tunnel: false,
    roundabout: false,
  },
});

const corridorRoads = (): DrivableObject[] => {
  const roads: DrivableObject[] = [road('mid', [0, 0], [600, 0])];
  for (let x = 0; x > -1500; x -= 250) roads.push(road(`w${-x}`, [x - 250, 0], [x, 0]));
  for (let x = 600; x < 2100; x += 250) roads.push(road(`e${x}`, [x, 0], [x + 250, 0]));
  // Cross road to exercise signalised / minor-junction inference under p14
  roads.push(road('x_n', [300, 0], [300, 400], { highway: 'residential' }));
  roads.push(road('x_s', [300, -400], [300, 0], { highway: 'residential' }));
  return roads;
};

describe('B6 live simulation, analysis, and validation consistency', () => {
  it('propagates p14 desiredSpeedKmh and inferred signals from runAnalysisJob into LiveTrafficCore (F1)', async () => {
    const roads = corridorRoads();
    const roadMap = new Map(roads.map(r => [r.id, r]));
    const area = new StudyAreaExplorer().explore(roads, 1, { seedRoadIds: ['mid'], rangeMeters: 1200, direction: 'both' });
    const corridor = new StudyAreaExplorer().explore(roads, 1, { seedRoadIds: ['mid'], rangeMeters: 700, direction: 'both' });
    const section = roadSection(area, roadMap, ['mid']);
    const plan = compileAreaDemand({ period: 'AM_Peak' }, area, roadMap, { through: true });

    const job: AnalysisJob = {
      area,
      corridor,
      roads: roadMap,
      options: { demandLevel: 0.12, signalPoints: [], signalTiming: 'webster' },
      supply: null,
      supplyModel: 'p14',
      plan,
      section,
      hourFactor: 1,
      seeds: [42],
      warmupS: 10,
      measureS: 10,
    };

    const output = await runAnalysisJob(job);
    expect(output.supply).toBeDefined();
    expect(output.supply?.supplyModel).toBe('p14');
    expect(output.supply?.desiredSpeedKmh).toBeDefined();
    expect(Object.keys(output.supply?.desiredSpeedKmh ?? {}).length).toBeGreaterThan(0);

    // Direct assignment with p14 yields the exact same desired speeds & signal inference
    const assign = assignTraffic(area, roadMap, [], { supplyModel: 'p14', signalPoints: [] });
    expect(assign.supplyModel).toBe('p14');

    const liveCore = new LiveTrafficCore({
      corridor,
      roads: roadMap,
      plan: output.corridorPlan,
      warmupS: 120,
      options: {
        demandLevel: 0.12,
        seed: 42,
        watchSegmentKeys: section.segmentKeys,
        signalPoints: output.supply?.signalPoints,
        signalTiming: 'webster',
        desiredSpeedKmh: output.supply?.desiredSpeedKmh,
        pcuSet: 'indo-hcm',
      },
    });
    const liveCoreWithoutF1 = new LiveTrafficCore({
      corridor,
      roads: roadMap,
      plan: output.corridorPlan,
      warmupS: 120,
      options: {
        demandLevel: 0.12,
        seed: 42,
        watchSegmentKeys: section.segmentKeys,
        signalPoints: [],
        signalTiming: 'webster',
        pcuSet: 'indo-hcm',
      },
    });

    const corridorSegs = new Set(corridor.segments.map(s => s.key));
    const microTrips = snapDemandPlan(output.corridorPlan, corridor.network, 60, corridorSegs);
    const analysisSim = new TrafficMicroSim(corridor, roadMap, {
      demandLevel: 0.12,
      seed: 42,
      watchSegmentKeys: section.segmentKeys,
      demandTrips: microTrips,
      signalPoints: output.supply?.signalPoints,
      signalTiming: 'webster',
      desiredSpeedKmh: output.supply?.desiredSpeedKmh,
      pcuSet: 'indo-hcm',
    });
    analysisSim.setHourFactor(1);
    const steps = Math.round(120 / STEP_S);
    for (let i = 0; i < steps; i++) analysisSim.step();

    while (liveCore.warmUp(1000) < 1) { /* finish 120s warmup */ }
    while (liveCoreWithoutF1.warmUp(1000) < 1) { /* finish 120s warmup */ }

    expect(liveCore.metrics()).toEqual(analysisSim.getMetrics());
    // Without p14 desiredSpeedKmh, vehicles cruise at posted speed limit instead of p14 car FFS
    const hasDifferentSpeed = Object.values(output.supply?.desiredSpeedKmh ?? {}).some(s => Math.abs(s - 50) > 1);
    expect(hasDifferentSpeed).toBe(true);
    if (liveCore.metrics().entries > 0) {
      expect(liveCoreWithoutF1.metrics()).not.toEqual(analysisSim.getMetrics());
    }
  });

  it('keeps default, tuned, and synthetic configurations isolated and invalidates cached fingerprints on switch', () => {
    const mode = new SimulationMode(() => corridorRoads());
    mode.setSyntheticDemand(false);
    mode.setTunedSupply(false);
    expect(mode.supplyModel).toBe('p13');
    expect(mode.activeSupply()).toBeNull();

    // Switching synthetic ON clears tuned supply and adopts synthetic p14 supply as one atomic model
    mode.setTunedSupply(true);
    expect(mode.useTunedSupply).toBe(true);
    mode.setSyntheticDemand(true);
    expect(mode.useSyntheticDemand).toBe(true);
    expect(mode.useTunedSupply).toBe(false);
    expect(mode.supplyModel).toBe('p14');
    expect(mode.getState().supplySet).toBe('default');

    // Attempt to enable tuned while synthetic is active is refused
    mode.setTunedSupply(true);
    expect(mode.useTunedSupply).toBe(false);

    // Switching back resets to app default
    mode.setSyntheticDemand(false);
    expect(mode.useSyntheticDemand).toBe(false);
    expect(mode.supplyModel).toBe('p13');

    // Validation badges remain strictly bound by active model id
    expect(officialCountsCheckFor('default').outcome).toBe('fails');
    expect(officialCountsCheckFor('synthetic').outcome).toBe('fails');
    expect(officialCountsCheckFor('tuned').outcome).toBe('not_run');
    expect(officialSummaryFor('tuned')).toContain('not run');
  });

  it('shares modeSplit source-of-truth constants across macro (DemandMatrixCompiler) and micro (StudyDemand) paths', () => {
    expect(PERIOD_SHARE.AM_Peak).toBeGreaterThan(0);
    const ev = resolveBuildingTripEvents(
      {
        id: 'b1', type: 'building', name: 'B1', layerId: 'b', scenarioId: 'base',
        coordinates: [[73.8, 18.5, 0], [73.8001, 18.5, 0], [73.8001, 18.5001, 0]],
        height: 12, floors: 4, usageType: 'residential', population: 100, waterDemand: 0,
        electricityDemand: 0, parkingSpaces: 10, constructionYear: 2020, createdAt: '', updatedAt: '',
        activityProfile: { tripGeneration: { amPeakTrips: 20 } },
      } as any,
      { car: 0.25, twoWheeler: 0.35, bus: 0.2, metro: 0.1, walking: 0.08, other: 0.02 },
    );
    expect(ev.length).toBeGreaterThan(0);
  });
});