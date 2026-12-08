import { describe, it, expect } from 'vitest';
import type { RoadClassification, RoadObject } from '../objects/types';
import { assignTraffic } from '../simulation/staticAssignment';
import { StudyAreaExplorer } from '../simulation/StudyAreaExplorer';
import { snapDemandPlan, type DemandPlan } from '../simulation/StudyDemand';

const LAT0 = 18.53;
const M_LAT = 1 / 111320;
const M_LNG = 1 / (111320 * Math.cos((LAT0 * Math.PI) / 180));
const pt = (x: number, y: number): [number, number, number] => [73.85 + x * M_LNG, LAT0 + y * M_LAT, 0];

const mkRoad = (
  id: string,
  pts: [number, number][],
  lanes = 1,
  cls: RoadClassification = 'collector',
  highway = 'tertiary',
): RoadObject =>
  ({
    id,
    type: 'road',
    name: id,
    layerId: 'roads',
    scenarioId: 'base',
    coordinates: pts.map(p => pt(...p)),
    roadClass: cls,
    width: lanes * 3.5,
    laneCount: lanes,
    laneWidth: 3.5,
    hasDivider: false,
    dividerWidth: 0,
    hasFootpath: false,
    footpathWidth: 0,
    speedLimit: 40,
    isOneWay: false,
    trafficCapacity: lanes * 1000,
    connectedJunctions: [],
    createdAt: '',
    updatedAt: '',
    osmProvenance: {
      osmId: Number(id.replace(/\D/g, '')) || 1,
      originalTags: { highway },
      layer: 0,
      bridge: false,
      tunnel: false,
      roundabout: false,
    },
  }) as RoadObject;

describe('B16 / M-11 assignment determinism and TAG Table 4 convergence diagnostics', () => {
  it('gives bit-identical flows for maxMs=-1 vs maxMs=1e9 when deterministicTermination is enabled, while preserving default wall_clock_cutoff', () => {
    // Congested multi-route diamond so Frank-Wolfe takes multiple iterations to settle below targetGap 1e-12
    const roads = [
      mkRoad('in_w', [[-400, 0], [0, 0]], 2, 'arterial', 'primary'),
      mkRoad('r_direct', [[0, 0], [1000, 0]], 1, 'collector', 'secondary'),
      mkRoad('r_north', [[0, 0], [500, 220], [1000, 0]], 1, 'collector', 'tertiary'),
      mkRoad('r_south', [[0, 0], [500, -280], [1000, 0]], 1, 'collector', 'tertiary'),
      mkRoad('out_e', [[1000, 0], [1400, 0]], 2, 'arterial', 'primary'),
    ];
    const roadMap = new Map(roads.map(r => [r.id, r]));
    const area = new StudyAreaExplorer().explore(roads, 1, {
      seedRoadIds: ['r_direct'],
      rangeMeters: 2000,
      direction: 'both',
    });
    const plan: DemandPlan = {
      trips: [{ from: pt(-400, 0), to: pt(1400, 0), vehiclesPerHour: 3200, kind: 'car' }],
      provenance: { source: 'synthetic', label: 'b16-loop', period: 'AM_Peak', vehiclesPerHour: 3200, pairCount: 1 },
    };
    const trips = snapDemandPlan(plan, area.network, 250, new Set(area.segments.map(s => s.key)), {
      preferMainNetwork: true,
    });

    // Default (deterministicTermination: false): tight wall-clock cap aborts at iteration 1 and diverges from maxMs=1e9
    const defaultCutoff = assignTraffic(area, roadMap, trips, { maxIterations: 40, targetGap: 1e-12, maxMs: -1 });
    const defaultFull = assignTraffic(area, roadMap, trips, { maxIterations: 40, targetGap: 1e-12, maxMs: 1e9 });
    expect(defaultCutoff.terminationReason).toBe('wall_clock_cutoff');
    expect(defaultCutoff.wallClockExceeded).toBe(true);
    expect(defaultCutoff.iterations).toBe(1);
    expect(defaultFull.iterations).toBeGreaterThan(1);
    expect(Array.from(defaultCutoff.volVeh)).not.toEqual(Array.from(defaultFull.volVeh));

    // Opt-in deterministicTermination: true ignores maxMs timeout while still recording wallClockExceeded
    const detFastBudget = assignTraffic(area, roadMap, trips, {
      maxIterations: 40,
      targetGap: 1e-12,
      maxMs: -1,
      deterministicTermination: true,
    });
    const detLargeBudget = assignTraffic(area, roadMap, trips, {
      maxIterations: 40,
      targetGap: 1e-12,
      maxMs: 1e9,
      deterministicTermination: true,
    });

    expect(detFastBudget.wallClockExceeded).toBe(true);
    expect(detLargeBudget.wallClockExceeded).toBe(false);
    expect(detFastBudget.terminationReason).not.toBe('wall_clock_cutoff');
    expect(detFastBudget.terminationReason).toBe(detLargeBudget.terminationReason);
    expect(detFastBudget.iterations).toBe(detLargeBudget.iterations);
    expect(detFastBudget.relativeGap).toBe(detLargeBudget.relativeGap);
    expect(detFastBudget.gapHistory).toEqual(detLargeBudget.gapHistory);
    expect(Array.from(detFastBudget.volVeh)).toEqual(Array.from(detLargeBudget.volVeh));
    expect(Array.from(detFastBudget.volPcu)).toEqual(Array.from(detLargeBudget.volPcu));
  });

  it('records TAG M3.1 Table 4 convergence flags and runs deterministically on an unsignalised priority junction (p14)', () => {
    const roads = [
      mkRoad('maj_w', [[-600, 0], [0, 0]], 2, 'arterial', 'primary'),
      mkRoad('maj_e', [[0, 0], [600, 0]], 2, 'arterial', 'primary'),
      mkRoad('min_s', [[0, -500], [0, 0]], 1, 'local', 'residential'),
    ];
    const roadMap = new Map(roads.map(r => [r.id, r]));
    const area = new StudyAreaExplorer().explore(roads, 1, {
      seedRoadIds: ['maj_w'],
      rangeMeters: 1200,
      direction: 'both',
    });
    const plan: DemandPlan = {
      trips: [
        { from: pt(-600, 0), to: pt(600, 0), vehiclesPerHour: 1400, kind: 'car' },
        { from: pt(0, -500), to: pt(600, 0), vehiclesPerHour: 220, kind: 'two_wheeler' },
      ],
      provenance: { source: 'synthetic', label: 'b16-unsig', period: 'AM_Peak', vehiclesPerHour: 1620, pairCount: 2 },
    };
    const trips = snapDemandPlan(plan, area.network, 250, new Set(area.segments.map(s => s.key)));

    const resA = assignTraffic(area, roadMap, trips, {
      supplyModel: 'p14',
      signalPoints: [],
      maxIterations: 40,
      targetGap: 1e-3,
      maxMs: -1,
      deterministicTermination: true,
    });
    const resB = assignTraffic(area, roadMap, trips, {
      supplyModel: 'p14',
      signalPoints: [],
      maxIterations: 40,
      targetGap: 1e-3,
      maxMs: 1e9,
      deterministicTermination: true,
    });

    expect(Array.from(resA.volVeh)).toEqual(Array.from(resB.volVeh));
    expect(resA.tagConvergence).toBeDefined();
    expect(resA.targetGap).toBe(1e-3);
    expect(resA.tagConvergence!.gapPct).toBeCloseTo(resA.relativeGap * 100, 12);
    expect(resA.tagConvergence!.gapWithinLimit).toBe(resA.relativeGap < 0.001);
    expect(resA.tagConvergence!.consecutiveStableIterations).toBeGreaterThanOrEqual(0);
    expect(resA.junctionDelayS).toBeDefined();
  });
});
