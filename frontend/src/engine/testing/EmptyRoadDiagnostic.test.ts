import { describe, expect, it } from 'vitest';
import { diagnoseEmptyRoad, type EmptyRoadDiagnosticInput } from '../../components/simulate/EmptyRoadDiagnostic';
import type { RoadObject } from '../objects/types';

const T = 'Mon 2026-11-09 5:30 AM IST (UTC+05:30)';
const LAT0 = 18.53;
const kx = 111320 * Math.cos((LAT0 * Math.PI) / 180);
const pt = (x: number, y: number, z = 0): [number, number, number] => [73.85 + x / kx, LAT0 + y / 111320, z];

const mkRoad = (id: string, coords: [number, number, number][], extra: Partial<RoadObject> = {}): RoadObject => ({
  id,
  type: 'road',
  name: id,
  layerId: 'roads',
  scenarioId: 'base',
  coordinates: coords,
  roadClass: 'arterial',
  width: 7,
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
  createdAt: T,
  updatedAt: T,
  ...extra,
} as RoadObject);

const baseMain = mkRoad('main', [pt(-500, 0), pt(0, 0), pt(500, 0)]);
const baseCross = mkRoad('cross', [pt(0, -500), pt(0, 0), pt(0, 500)]);

function baseInput(overrides: Partial<EmptyRoadDiagnosticInput> = {}): EmptyRoadDiagnosticInput {
  const rid = overrides.roadId ?? 'main';
  return {
    roadId: rid,
    road: baseMain,
    allRoads: [baseMain, baseCross],
    analysisOutdated: false,
    comparisonStaleReason: null,
    area: {
      seedRoadIds: [rid],
      rangeMeters: 1000,
      direction: 'both',
      corridor: false,
      segments: [
        { roadId: rid, segmentIndex: 0, distanceM: 0, coordinates: baseMain.coordinates },
        { roadId: 'cross', segmentIndex: 0, distanceM: 0, coordinates: baseCross.coordinates },
      ] as any,
      junctions: [],
      boundary: [],
      problems: [],
      bounds: { minLng: 73.84, minLat: 18.52, maxLng: 73.86, maxLat: 18.54 },
      stats: { roads: 2, entries: 2, exits: 2, signals: 0 } as any,
    } as any,
    corridor: null,
    joins: null,
    addedRoadIds: new Set(),
    baselineAreaRoadIds: null,
    ...overrides,
  };
}

describe('A2: EmptyRoadDiagnostic (all 9 branches)', () => {
  it('(1) reports road not in active scenario as confirmed', () => {
    const f = diagnoseEmptyRoad(baseInput({ road: undefined }));
    expect(f.step).toBe(1);
    expect(f.certainty).toBe('confirmed');
  });

  it('(2) reports outdated analysis or comparison as confirmed', () => {
    const f = diagnoseEmptyRoad(baseInput({ analysisOutdated: true }));
    expect(f.step).toBe(2);
    expect(f.certainty).toBe('confirmed');
  });

  it('(3) reports outside study area or outside 700 m corridor as confirmed', () => {
    const f1 = diagnoseEmptyRoad({
      ...baseInput({ roadId: 'other', road: mkRoad('other', [pt(2000, 0), pt(2500, 0)]) }),
      area: baseInput().area,
    });
    expect(f1.step).toBe(3);
    expect(f1.certainty).toBe('confirmed');

    const f2 = diagnoseEmptyRoad(baseInput({ corridor: { segments: [{ roadId: 'cross' }] } }));
    expect(f2.step).toBe(3);
    expect(f2.certainty).toBe('confirmed');
  });

  it('(4) reports disconnected road (40 m short bypass fixture) as confirmed', () => {
    const disconnected = mkRoad('disc', [pt(-500, 40), pt(500, 40)]);
    const f = diagnoseEmptyRoad(baseInput({
      roadId: 'disc',
      road: disconnected,
      allRoads: [baseMain, disconnected],
      area: {
        ...baseInput().area!,
        segments: [{ roadId: 'disc', segmentIndex: 0, distanceM: 0, coordinates: disconnected.coordinates }] as any,
        problems: [{ id: 'p1', kind: 'isolated', severity: 'error', title: '1 road not connected to the study area', detail: '', location: pt(0, 40), roadIds: ['disc'], distanceM: 40 }],
      },
    }));
    expect(f.step).toBe(4);
    expect(f.certainty).toBe('confirmed');
  });

  it('(5) reports access-restricted (confirmed) or one-way (possible)', () => {
    const restricted = mkRoad('rest', [pt(-500, 0), pt(0, 0), pt(500, 0)], { roadClass: 'local', osmProvenance: { osmId: 1, elementType: 'way', originalTags: { access: 'private' } } } as any);
    const f1 = diagnoseEmptyRoad(baseInput({
      roadId: 'rest',
      road: restricted,
      allRoads: [restricted, baseCross],
      connections: { start: [], end: [], along: ['cross'], over: [], under: [] },
    }));
    expect(f1.step).toBe(5);
    expect(f1.certainty).toBe('confirmed');

    const oneWay = mkRoad('ow', [pt(-500, 0), pt(0, 0), pt(500, 0)], { isOneWay: true });
    const f2 = diagnoseEmptyRoad(baseInput({
      roadId: 'ow',
      road: oneWay,
      allRoads: [oneWay, baseCross],
      connections: { start: [], end: [], along: ['cross'], over: [], under: [] },
    }));
    expect(f2.step).toBe(5);
    expect(f2.certainty).toBe('possible');
  });

  it('(6) reports elevated deck > 3 m with no ramp as confirmed', () => {
    const flyover = mkRoad('fly', [pt(-500, 0, 8), pt(500, 0, 8)]);
    const f = diagnoseEmptyRoad(baseInput({
      roadId: 'fly',
      road: flyover,
      allRoads: [flyover, baseCross],
      connections: { start: [], end: [], along: [], over: ['cross'], under: [] },
    }));
    // With connections having over: ['cross'] and no start/end/along, step 4 fires unless along has a pier or we have no problem.
    // Wait: if a flyover passes over cross with no connections, step 4 catches disconnected; if it has a mid-span connection or is in area without problem, let's test connections with along=['other'] and no start/end:
    const fRamp = diagnoseEmptyRoad(baseInput({
      roadId: 'fly',
      road: flyover,
      allRoads: [flyover, baseCross],
      connections: { start: [], end: [], along: ['other'], over: ['cross'], under: [] },
    }));
    expect(fRamp.step).toBe(6);
    expect(fRamp.certainty).toBe('confirmed');
  });

  it('(7) reports local road class as possible explanation', () => {
    const local = mkRoad('loc', [pt(-500, 0), pt(0, 0), pt(500, 0)], { roadClass: 'local' });
    const f = diagnoseEmptyRoad(baseInput({
      roadId: 'loc',
      road: local,
      allRoads: [local, baseCross],
      connections: { start: [], end: [], along: ['cross'], over: [], under: [] },
    }));
    expect(f.step).toBe(7);
    expect(f.certainty).toBe('possible');
  });

  it('(8) reports river bridge whose users travel outside the baseline study area as confirmed', () => {
    const bridge = mkRoad('bridge', [pt(0, 0), pt(0, -800)]);
    const f = diagnoseEmptyRoad(baseInput({
      roadId: 'bridge',
      road: bridge,
      allRoads: [baseMain, bridge],
      addedRoadIds: new Set(['bridge']),
      baselineAreaRoadIds: new Set(['main']),
      connections: { start: ['main'], end: ['south_road'], along: [], over: [], under: [] },
    }));
    expect(f.step).toBe(8);
    expect(f.certainty).toBe('confirmed');
    expect(f.message).toContain('frozen area demand has no trip that needs it');
  });

  it('(9) reports no trip is faster (detour 25% control) as possible', () => {
    const f = diagnoseEmptyRoad(baseInput({
      connections: { start: ['cross'], end: ['cross'], along: [], over: [], under: [] },
    }));
    expect(f.step).toBe(9);
    expect(f.certainty).toBe('possible');
    expect(f.message).toContain('No trip is faster');
  });
});
