import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { assignTraffic } from '../simulation/staticAssignment';
import { StudyAreaExplorer } from '../simulation/StudyAreaExplorer';
import { snapDemandPlan, type DemandPlan } from '../simulation/StudyDemand';
import type { RoadClassification, RoadObject } from '../objects/types';

const fx = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/sangamwadi.json'), 'utf8')) as {
  roads: RoadObject[];
};

const M_LAT = 1 / 111320;
const M_LNG = 1 / (111320 * Math.cos((18.53 * Math.PI) / 180));
const pt = (x: number, y: number): [number, number, number] => [73.85 + x * M_LNG, 18.53 + y * M_LAT, 0];
const mkRoad = (id: string, pts: [number, number][], lanes = 1): RoadObject =>
  ({
    id,
    type: 'road',
    name: id,
    layerId: 'roads',
    scenarioId: 'base',
    coordinates: pts.map(p => pt(...p)),
    roadClass: 'local' as RoadClassification,
    width: lanes * 3.5,
    laneCount: lanes,
    laneWidth: 3.5,
    hasDivider: false,
    dividerWidth: 0,
    hasFootpath: false,
    footpathWidth: 0,
    speedLimit: 30,
    isOneWay: false,
    trafficCapacity: lanes * 500,
    connectedJunctions: [],
    createdAt: '',
    updatedAt: '',
  }) as RoadObject;

describe('B5 assignment diagnostics', () => {
  it('records iterations, gap, elapsedMs, maxMs, and terminationReason on sangamwadi fixture', () => {
    const roads = new Map(fx.roads.map(r => [r.id, r]));
    const area = new StudyAreaExplorer().explore(fx.roads, 1, {
      seedRoadIds: [fx.roads[0].id],
      rangeMeters: 600,
      direction: 'both',
    });
    const edges = [...area.network.edges.values()];
    const fromPos = area.network.nodes.get(edges[0].fromNodeId)!.coordinates;
    const toPos = area.network.nodes.get(edges[Math.min(5, edges.length - 1)].toNodeId)!.coordinates;
    const plan: DemandPlan = {
      trips: [{ from: fromPos, to: toPos, vehiclesPerHour: 120, kind: 'car' }],
      provenance: { source: 'synthetic', label: 'diag', period: 'AM_Peak', vehiclesPerHour: 120, pairCount: 1 },
    };
    const trips = snapDemandPlan(plan, area.network, 250, new Set(area.segments.map(s => s.key)), {
      preferMainNetwork: true,
    });
    expect(trips.length).toBeGreaterThanOrEqual(1);

    const converged = assignTraffic(area, roads, trips);
    expect(converged.maxMs).toBe(20_000);
    expect(converged.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(converged.iterations).toBeGreaterThanOrEqual(1);
    expect(['converged', 'max_iterations', 'small_step']).toContain(converged.terminationReason);
  });

  it('reports wall_clock_cutoff and max_iterations distinctly on a congested two-route network', () => {
    // Two parallel routes between (0,0) and (1000,0) with unequal lengths so heavy demand flips routes on iter 1
    const loopRoads = [
      mkRoad('r_fast', [[0, 0], [500, 100], [1000, 0]], 1),
      mkRoad('r_alt', [[0, 0], [500, 300], [1000, 0]], 1),
    ];
    const roadMap = new Map(loopRoads.map(r => [r.id, r]));
    const area = new StudyAreaExplorer().explore(loopRoads, 1, {
      seedRoadIds: ['r_fast'],
      rangeMeters: 2000,
      direction: 'both',
    });
    const plan: DemandPlan = {
      trips: [{ from: pt(0, 0), to: pt(1000, 0), vehiclesPerHour: 5000, kind: 'car' }],
      provenance: { source: 'synthetic', label: 'diag', period: 'AM_Peak', vehiclesPerHour: 5000, pairCount: 1 },
    };
    const trips = snapDemandPlan(plan, area.network, 250, new Set(area.segments.map(s => s.key)), {
      preferMainNetwork: true,
    });

    const cutoff = assignTraffic(area, roadMap, trips, { maxIterations: 30, targetGap: 1e-12, maxMs: -1 });
    expect(cutoff.terminationReason).toBe('wall_clock_cutoff');
    expect(cutoff.iterations).toBe(1);
    expect(cutoff.maxMs).toBe(-1);

    const maxIter = assignTraffic(area, roadMap, trips, { maxIterations: 1, targetGap: 1e-12, maxMs: 20_000 });
    expect(maxIter.terminationReason).toBe('max_iterations');
    expect(maxIter.iterations).toBe(1);
  });
});
