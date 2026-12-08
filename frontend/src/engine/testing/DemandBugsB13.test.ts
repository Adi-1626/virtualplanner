import { describe, it, expect } from 'vitest';
import type { BuildingObject, RoadObject } from '../objects/types';
import type { ModeSplit, TimePeriod } from '../objects/demandTypes';
import type { LinkCountConstraint } from '../data/odmeConstraints';
import { StudyAreaExplorer } from '../simulation/StudyAreaExplorer';
import {
  PERIOD_HOURS,
  PERIOD_SHARE,
  resolveBuildingTripEvents,
} from '../simulation/modeSplit';
import {
  activityEndpoints,
  compileStudyDemand,
  type SimulationContext,
} from '../simulation/StudyDemand';
import { compileAreaDemand, type CalibratedEdgeFlows } from '../simulation/AreaDemand';
import {
  PUNE_TRIP_RATES,
  SOURCED_OCCUPANCY_SETS,
  SOURCED_PEAK_SHARES,
  TRIP_RATE_SETS,
  vehiclesPerMotorisedTrip,
  vehiclesPerMotorisedTripFor,
} from '../simulation/tripRates';
import {
  areaOdProblem,
  constraintsToCounts,
  estimateAreaDemand,
} from '../demand/odmeAssignment';
import { modelledAt } from '../demand/odme';
import type { DemandPlan } from '../simulation/StudyDemand';
import { snapDemandPlan } from '../simulation/StudyDemand';

const LAT0 = 18.52;
const M_LAT = 1 / 111320;
const M_LNG = 1 / (111320 * Math.cos((LAT0 * Math.PI) / 180));
const pt = (x: number, y: number): [number, number, number] => [73.85 + x * M_LNG, LAT0 + y * M_LAT, 0];

const DEFAULT_SPLIT: ModeSplit = {
  car: 0.25,
  twoWheeler: 0.35,
  bus: 0.2,
  metro: 0.1,
  walking: 0.08,
  other: 0.02,
};

const mkBuilding = (over: Partial<BuildingObject>): BuildingObject =>
  ({
    id: 'b_test',
    type: 'building',
    name: 'Test Building',
    layerId: 'buildings',
    scenarioId: 'base',
    coordinates: [
      pt(-20, -20),
      pt(20, -20),
      pt(20, 20),
      pt(-20, 20),
      pt(-20, -20),
    ],
    usageType: 'residential',
    height: 15,
    floors: 5,
    population: 100,
    parkingSpaces: 10,
    waterDemand: 10000,
    electricityDemand: 500,
    constructionYear: 2020,
    createdAt: '',
    updatedAt: '',
    ...over,
  }) as BuildingObject;

const mkRoad = (
  id: string,
  pts: [number, number][],
  opts: { isOneWay?: boolean; roadClass?: RoadObject['roadClass']; lanes?: number } = {},
): RoadObject =>
  ({
    id,
    type: 'road',
    name: id,
    layerId: 'roads',
    scenarioId: 'base',
    coordinates: pts.map(p => pt(...p)),
    roadClass: opts.roadClass ?? 'collector',
    width: (opts.lanes ?? 1) * 3.5,
    laneCount: opts.lanes ?? 1,
    laneWidth: 3.5,
    hasDivider: false,
    dividerWidth: 0,
    hasFootpath: false,
    footpathWidth: 0,
    speedLimit: 40,
    isOneWay: opts.isOneWay ?? false,
    trafficCapacity: (opts.lanes ?? 1) * 1000,
    connectedJunctions: [],
    createdAt: '',
    updatedAt: '',
  }) as RoadObject;

describe('B13 demand fixes (all default OFF, opt-in behind flags)', () => {
  describe('M-15: Activity Profile period share vs per-hour inflation', () => {
    it('reproduces 7.6x AM / 8.7x PM vehicle inflation when activityHourlyFix is default OFF', () => {
      const baseRes = mkBuilding({ id: 'b_default', residents: 100, employees: 0 });
      const profiledRes = mkBuilding({
        id: 'b_profiled',
        residents: 100,
        employees: 0,
        activityProfile: {
          peakDepartureStart: '08:00',
          peakArrivalStart: '18:00',
        },
      });

      const defaultAm = activityEndpoints({ period: 'AM_Peak', buildings: [baseRes] }).origins[0].flow;
      const defaultPm = activityEndpoints({ period: 'PM_Peak', buildings: [baseRes] }).destinations[0].flow;
      const expectedDefault = 100 * PUNE_TRIP_RATES.motorisedTripsPerResident * PUNE_TRIP_RATES.peakHourShare * vehiclesPerMotorisedTrip();
      expect(defaultAm).toBeCloseTo(expectedDefault, 6);
      expect(defaultPm).toBeCloseTo(expectedDefault, 6);

      // Default OFF still feeds 4-hour AM (0.35 * 200 = 70) / 5-hour PM (0.40 * 200 = 80) directly as veh/h
      const inflatedAm = activityEndpoints({ period: 'AM_Peak', buildings: [profiledRes] }).origins[0].flow;
      const inflatedPm = activityEndpoints({ period: 'PM_Peak', buildings: [profiledRes] }).destinations[0].flow;
      expect(inflatedAm / defaultAm).toBeGreaterThan(7.5);
      expect(inflatedAm / defaultAm).toBeLessThan(7.8);
      expect(inflatedPm / defaultPm).toBeGreaterThan(8.6);
      expect(inflatedPm / defaultPm).toBeLessThan(8.9);
    });

    it('conserves daily trips across 24h and aligns with default rates within 15% when activityHourlyFix is true', () => {
      const bRes = mkBuilding({
        id: 'b_res_prof',
        residents: 100,
        employees: 0,
        activityProfile: { peakDepartureStart: '08:00', peakArrivalStart: '18:00' },
      });
      const bResDaily = mkBuilding({
        id: 'b_res_daily',
        residents: 100,
        employees: 0,
        activityProfile: {
          peakDepartureStart: '08:00',
          peakArrivalStart: '18:00',
          tripGeneration: { dailyTrips: 117 },
        },
      });
      const bEmp = mkBuilding({
        id: 'b_emp_prof',
        residents: 0,
        employees: 100,
        activityProfile: { peakArrivalStart: '09:00', peakDepartureStart: '18:00' },
      });
      const bVenue = mkBuilding({
        id: 'b_venue',
        residents: 0,
        employees: 500,
        activityProfile: {
          peakArrivalStart: '17:00',
          peakDepartureStart: '22:00',
          tripGeneration: { pmPeakTrips: 1200, dailyTrips: 3000 },
        },
      });

      // 1. Daily conservation: 4*AM + 5*PM + 5*Midday + 10*Night == dailyTrips across 24h
      const periods: TimePeriod[] = ['AM_Peak', 'PM_Peak', 'Midday', 'Night'];
      const dailyTotal = periods.reduce((sum, p) => {
        const bDay = mkBuilding({
          id: `b_${p}`,
          residents: 0,
          employees: 0,
          activityProfile: {
            peakDepartureStart: p === 'AM_Peak' ? '08:00' : p === 'PM_Peak' ? '18:00' : p === 'Midday' ? '13:00' : '22:00',
            tripGeneration: { dailyTrips: 1000 },
          },
        });
        const ev = resolveBuildingTripEvents(bDay, DEFAULT_SPLIT, { hourlyFix: true });
        return sum + ev[0].trips * PERIOD_HOURS[p];
      }, 0);
      expect(dailyTotal).toBeCloseTo(1000, 9);
      expect(PERIOD_SHARE.AM_Peak + PERIOD_SHARE.PM_Peak + PERIOD_SHARE.Midday + PERIOD_SHARE.Night).toBeCloseTo(1, 10);
      expect(PERIOD_HOURS.AM_Peak + PERIOD_HOURS.PM_Peak + PERIOD_HOURS.Midday + PERIOD_HOURS.Night).toBe(24);

      // 2. Explicit amPeakTrips / pmPeakTrips stay per-hour as entered; Night uses period / hours
      const venueFixed = resolveBuildingTripEvents(bVenue, DEFAULT_SPLIT, { hourlyFix: true });
      expect(venueFixed.find(e => e.role === 'destination')!.trips).toBe(1200);
      expect(venueFixed.find(e => e.role === 'origin')!.trips).toBeCloseTo((3000 * 0.1) / PERIOD_HOURS.Night, 9);

      // 3. Same building/daily trips via Activity Profile vs default landUseVehicles agrees within 15%
      const baseResFlow = activityEndpoints({ period: 'AM_Peak', buildings: [mkBuilding({ id: 'b0', residents: 100, employees: 0 })] }).origins[0].flow;
      const fixedResFlowAm = activityEndpoints({ period: 'AM_Peak', buildings: [bRes] }, undefined, { activityHourlyFix: true }).origins[0].flow;
      const fixedResDailyAm = activityEndpoints({ period: 'AM_Peak', buildings: [bResDaily] }, undefined, { activityHourlyFix: true }).origins[0].flow;
      const fixedResFlowPm = activityEndpoints({ period: 'PM_Peak', buildings: [bRes] }, undefined, { activityHourlyFix: true }).destinations[0].flow;

      expect(Math.abs(fixedResFlowAm - baseResFlow) / baseResFlow).toBeLessThan(0.15);
      expect(Math.abs(fixedResDailyAm - baseResFlow) / baseResFlow).toBeLessThan(0.15);
      expect(Math.abs(fixedResFlowPm - baseResFlow) / baseResFlow).toBeLessThan(0.15);

      const baseEmpFlow = activityEndpoints({ period: 'AM_Peak', buildings: [mkBuilding({ id: 'e0', residents: 0, employees: 100 })] }).destinations[0].flow;
      const fixedEmpFlowAm = activityEndpoints({ period: 'AM_Peak', buildings: [bEmp] }, undefined, { activityHourlyFix: true }).destinations[0].flow;
      expect(Math.abs(fixedEmpFlowAm - baseEmpFlow) / baseEmpFlow).toBeLessThan(0.15);

      // 4. compileStudyDemand threads activityHourlyFix cleanly
      const ctx: SimulationContext = {
        period: 'AM_Peak',
        buildings: [bRes, bEmp],
      };
      const defaultPlan = compileStudyDemand(ctx)!;
      const fixedPlan = compileStudyDemand(ctx, undefined, { activityHourlyFix: true })!;
      expect(fixedPlan.provenance.vehiclesPerHour).toBeLessThan(defaultPlan.provenance.vehiclesPerHour / 4);
    });
  });

  describe('M-16: ODME geometric direction grouping on divided carriageways', () => {
    it('stops doubling divided one-way carriageway counts when groupByBearing is enabled', () => {
      // Divided two-way corridor: two parallel opposite one-way ways (`eb` eastbound, `wb` westbound),
      // both mapped in travel direction so both link IDs end in `_fwd`!
      const roads = [
        mkRoad('feed_w', [[-500, 0], [0, 0]], { roadClass: 'arterial', lanes: 2 }),
        mkRoad('r_eb', [[0, 0], [500, 0]], { isOneWay: true, roadClass: 'arterial', lanes: 2 }),
        mkRoad('r_wb', [[500, 0], [0, 0]], { isOneWay: true, roadClass: 'arterial', lanes: 2 }),
        mkRoad('feed_e', [[500, 0], [1000, 0]], { roadClass: 'arterial', lanes: 2 }),
      ];
      const roadMap = new Map(roads.map(r => [r.id, r]));
      const area = new StudyAreaExplorer().explore(roads, 1, { seedRoadIds: ['r_eb'], rangeMeters: 1500, direction: 'both' });
      const segs = new Set(area.segments.map(s => s.key));
      const priorPlan: DemandPlan = {
        trips: [
          { from: pt(-500, 0), to: pt(1000, 0), vehiclesPerHour: 600, kind: 'car' },
          { from: pt(1000, 0), to: pt(-500, 0), vehiclesPerHour: 600, kind: 'car' },
        ],
        provenance: { source: 'synthetic', label: 'divided', period: 'AM_Peak', vehiclesPerHour: 1200, pairCount: 2 },
      };
      const trips = snapDemandPlan(priorPlan, area.network, 250, segs);
      const ebId = area.segments.find(s => s.roadId === 'r_eb')!.key + '_fwd';
      const wbId = area.segments.find(s => s.roadId === 'r_wb')!.key + '_fwd';
      const problem = areaOdProblem(area, roadMap, trips, { maxIterations: 30, maxMs: 1e9 });
      expect(problem.linkIndex.has(ebId)).toBe(true);
      expect(problem.linkIndex.has(wbId)).toBe(true);

      const constraint: LinkCountConstraint = {
        type: 'link',
        id: 'divided_section',
        linkIds: [ebId, wbId],
        direction: 'both',
        observed: 1200,
        unit: 'veh/h',
        hour: 9,
        dayType: 'weekday',
        datasetId: 'cal',
        kind: 'measured',
        weight: 1,
      };

      // Default OFF: suffix grouping merges both `_fwd` carriageways into 1 group, reading max(600,600) = 600 instead of 1200!
      const defaultCounts = constraintsToCounts([constraint], problem.linkIndex).counts;
      expect(defaultCounts[0].groups).toHaveLength(1);
      const priorLoad = problem.assign(problem.prior);
      expect(modelledAt(defaultCounts[0], priorLoad.linkFlow).value).toBeCloseTo(600, 3);
      const inflatedOdme = estimateAreaDemand({
        area,
        roads: roadMap,
        plan: priorPlan,
        trips,
        constraints: [constraint],
        heldOutDatasetIds: [],
        hour: 9,
        hourFactor: 1,
        options: { cellFactorBounds: [0.25, 4] },
      });
      const inflatedTotal = inflatedOdme.estimate.matrix.reduce((s, v) => s + v, 0);
      expect(inflatedTotal).toBeCloseTo(1800, 3);
      expect(Math.max(...inflatedOdme.estimate.factors)).toBeCloseTo(2, 3);

      // Opt-in groupByBearing: physical bearings split the opposite `_fwd` carriageways into 2 groups -> exact 1200 veh/h
      const fixedCounts = constraintsToCounts([constraint], problem.linkIndex, {
        groupByBearing: true,
        roads: roadMap,
      }).counts;
      expect(fixedCounts[0].groups).toHaveLength(2);
      expect(modelledAt(fixedCounts[0], priorLoad.linkFlow).value).toBeCloseTo(1200, 3);
      const exactOdme = estimateAreaDemand({
        area,
        roads: roadMap,
        plan: priorPlan,
        trips,
        constraints: [constraint],
        heldOutDatasetIds: [],
        hour: 9,
        hourFactor: 1,
        groupByBearing: true,
        options: { cellFactorBounds: [0.25, 4] },
      });
      const exactTotal = exactOdme.estimate.matrix.reduce((s, v) => s + v, 0);
      expect(exactTotal).toBeCloseTo(1200, 3);
    });
  });

  describe('M-24: Through OD sub-threshold cell conservation', () => {
    it('tracks dropped sub-0.5 veh/h through cells by default and conserves balanced total within 0.1% when enabled', () => {
      // Multi-spoke cordon wheel around origin hub (0,0):
      // seed stub [-50,0]->[0,0] puts (0,0) at distance 0; inner ring ends at 300 m (<= 600);
      // mid ring goes 300->620 m (> 600 so outer segments at 620->1400 m stay outside `area.segments`
      // while 620 < range+BUILD_MARGIN_M (630) ensures they are compiled as external cordon roads!).
      const roads: RoadObject[] = [
        mkRoad('core_stub', [[-50, 0], [0, 0]], { roadClass: 'arterial', lanes: 2 }),
      ];
      for (let k = 0; k < 12; k++) {
        const ang = (2 * Math.PI * k) / 12;
        const r1x = Math.round(300 * Math.cos(ang));
        const r1y = Math.round(300 * Math.sin(ang));
        const r2x = Math.round(620 * Math.cos(ang));
        const r2y = Math.round(620 * Math.sin(ang));
        const r3x = Math.round(1400 * Math.cos(ang));
        const r3y = Math.round(1400 * Math.sin(ang));
        const isMain = k === 0 || k === 6;
        const roadClass = isMain ? 'arterial' : 'collector';
        const lanes = isMain ? 2 : 1;
        roads.push(mkRoad(`spoke_a_${k}`, [[0, 0], [r1x, r1y]], { roadClass, lanes }));
        roads.push(mkRoad(`spoke_b_${k}`, [[r1x, r1y], [r2x, r2y]], { roadClass, lanes }));
        roads.push(mkRoad(`spoke_c_${k}`, [[r2x, r2y], [r3x, r3y]], { roadClass, lanes }));
      }
      const roadMap = new Map(roads.map(r => [r.id, r]));
      const area = new StudyAreaExplorer().explore(roads, 1, {
        seedRoadIds: ['core_stub'],
        rangeMeters: 600,
        direction: 'both',
      });

      // Calibrate minor boundary links to 2 veh/h each -> after Furness across 11 destinations,
      // minor-to-minor and minor-to-major cells drop well below 0.5 veh/h!
      const calLinks: Record<string, number> = {};
      const included = new Set(area.segments.map(s => s.key));
      for (const b of area.boundary) {
        const node = area.network.nodes.get(b.nodeId);
        if (!node) continue;
        for (const id of [...node.incomingSegments, ...node.outgoingSegments]) {
          const e = area.network.edges.get(id);
          if (!e || included.has(id.replace(/_(fwd|bwd)$/, ''))) continue;
          if (e.roadId.startsWith('spoke_c_') && !e.roadId.endsWith('_0') && !e.roadId.endsWith('_6')) calLinks[id] = 2;
        }
      }
      const calibratedEdgeFlows: CalibratedEdgeFlows = {
        id: 'm24_low_cordon',
        bounds: { minLng: 73.7, maxLng: 74.0, minLat: 18.4, maxLat: 18.7 },
        periods: { AM_Peak: { refHour: 9, links: calLinks, calibrationSites: ['m24'] } },
      };

      const basePlan = compileAreaDemand({ period: 'AM_Peak' }, area, roadMap, {
        through: true,
        calibratedEdgeFlows,
      })!;
      const conservedPlan = compileAreaDemand({ period: 'AM_Peak' }, area, roadMap, {
        through: true,
        calibratedEdgeFlows,
        redistributeSmallThroughCells: true,
      })!;

      const dropped = basePlan.provenance.components?.droppedThroughVph ?? 0;
      expect(dropped).toBeGreaterThan(0);

      const baseThroughTrips = basePlan.trips
        .filter(t => t.part === 'through')
        .reduce((s, t) => s + t.vehiclesPerHour, 0);
      const conservedThroughTrips = conservedPlan.trips
        .filter(t => t.part === 'through')
        .reduce((s, t) => s + t.vehiclesPerHour, 0);

      const expectedBalancedThrough = baseThroughTrips + dropped;
      expect(conservedPlan.provenance.components?.droppedThroughVph).toBe(0);
      expect(conservedPlan.provenance.components?.through).toBeCloseTo(expectedBalancedThrough, 6);
      expect(Math.abs(conservedThroughTrips - expectedBalancedThrough) / expectedBalancedThrough).toBeLessThan(0.001);
    });
  });

  describe('M-20: Unified sourced parameter registry', () => {
    it('preserves default CMP 2008/2018 values while registering sourced synthetic & profile constants', () => {
      expect(SOURCED_OCCUPANCY_SETS.cmp2008.values).toEqual(PUNE_TRIP_RATES.occupancy);
      expect(vehiclesPerMotorisedTripFor('cmp2008')).toBeCloseTo(vehiclesPerMotorisedTrip(), 12);
      expect(SOURCED_OCCUPANCY_SETS.dpr2021Screenline.values).toEqual({
        two_wheeler: 1.51,
        auto: 2.97,
        car: 2.47,
        bus: 26.0,
      });
      expect(SOURCED_PEAK_SHARES.cmp2018MotorisedPeak.values).toBe(0.078);
      expect(SOURCED_PEAK_SHARES.diurnalProfile09.values).toBeCloseTo(0.07463, 5);
      expect(SOURCED_PEAK_SHARES.cmp2024Phf.values).toBe(0.096);
      expect(TRIP_RATE_SETS.cmp2018ProjectEstimate.values.motorisedPerResident).toBe(0.87);
      expect(TRIP_RATE_SETS.cmp2024Synthetic.values.motorisedPerResident).toBe(0.9);
      for (const s of [
        ...Object.values(SOURCED_OCCUPANCY_SETS),
        ...Object.values(SOURCED_PEAK_SHARES),
        ...Object.values(TRIP_RATE_SETS),
      ]) {
        expect(s.source.length).toBeGreaterThan(5);
        expect(['published', 'derived', 'assumed']).toContain(s.label);
      }
    });
  });
});
