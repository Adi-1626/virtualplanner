import { describe, expect, it } from 'vitest';
import { junctionLayout } from '../objects/junctionLayout';
import { ProceduralGeometryGenerator } from '../rendering/geometry/ProceduralGeometryGenerator';
import { objectFromRow, type ObjectRow } from '../objects/objectRows';
import type { JunctionObject, RoadObject } from '../objects/types';

// Raw /api/objects rows carry laneCount etc. under `properties`; passed without objectFromRow() the fields are missing.
const pt = (x: number, y: number, z?: number): number[] => {
  const p = [73.8 + x / (111320 * Math.cos(18.5 * Math.PI / 180)), 18.5 + y / 111320];
  return z === undefined ? p : [...p, z];
};
const asRoad = (o: object) => o as unknown as RoadObject;
const finiteMesh = (positions: ArrayLike<number>) => Array.from(positions).every(Number.isFinite);

describe('junctionLayout survives incomplete road data (j1 / jx_ec608f31__base NaN meshes)', () => {
  const full = [
    asRoad({ id: 'ew', type: 'road', coordinates: [pt(-60, 0, 0), pt(0, 0, 0), pt(60, 0, 0)], laneCount: 2, laneWidth: 3.5 }),
    asRoad({ id: 'ns', type: 'road', coordinates: [pt(0, -60, 0), pt(0, 0, 0), pt(0, 60, 0)], laneCount: 2, laneWidth: 3.5 }),
  ];

  it('treats missing laneCount / laneWidth as 2 x 3.5 m instead of producing NaN widths', () => {
    const bare = full.map(r => asRoad({ id: r.id, type: 'road', coordinates: r.coordinates }));
    const layout = junctionLayout(pt(0, 0, 0) as [number, number, number], bare);
    expect(layout.valid).toBe(true);
    for (const a of layout.arms) { expect(Number.isFinite(a.width)).toBe(true); expect(a.width).toBeCloseTo(7, 5); expect(Number.isFinite(a.reach)).toBe(true); }
    expect(layout.boundary.every(p => p.every(Number.isFinite))).toBe(true);
  });

  it('accepts 2D road coordinates and a 2D centre (no height) without NaN', () => {
    const flat = full.map(r => asRoad({ ...r, coordinates: (r.coordinates as number[][]).map(c => c.slice(0, 2)) }));
    const layout = junctionLayout(pt(0, 0) as [number, number, number], flat);
    expect(layout.valid).toBe(true);
    expect(Number.isFinite(layout.elevation)).toBe(true);
    expect(layout.boundary.every(p => p.every(Number.isFinite))).toBe(true);
  });

  it('returns an invalid, empty layout for a non-finite or malformed centre', () => {
    for (const c of [[NaN, 18.5, 0], [73.8, Infinity, 0], [undefined, undefined, undefined], null, []]) {
      const l = junctionLayout(c as unknown as [number, number, number], full);
      expect(l.valid).toBe(false);
      expect(l.arms).toEqual([]);
      expect(l.boundary).toEqual([]);
    }
  });

  it('ignores roads with missing / short / non-finite coordinates', () => {
    const junk = [
      asRoad({ id: 'none', type: 'road' }),
      asRoad({ id: 'one', type: 'road', coordinates: [pt(0, 0, 0)] }),
      asRoad({ id: 'nan', type: 'road', coordinates: [[NaN, 18.5, 0], [73.8, NaN, 0], [73.8001, 18.5, 0]] }),
    ];
    const l = junctionLayout(pt(0, 0, 0) as [number, number, number], [...junk, ...full]);
    expect(l.valid).toBe(true);
    expect(l.roadIds).toEqual(['ew', 'ns']);
  });

  it('a committed junction built from a raw row (via objectFromRow) renders a finite mesh; with bad roads it renders nothing, never NaN', () => {
    const gen = new ProceduralGeometryGenerator();
    const row: ObjectRow = { id: 'j1', type: 'junction', name: 'J', layerId: 'junctions', scenarioId: 'base', coordinates: pt(0, 0, 0), properties: { connectedRoads: ['ew', 'ns'], hasSignals: true, hasPedestrianCrossing: true } };
    const j = objectFromRow(row) as JunctionObject;
    const rawRoads = full.map(r => objectFromRow({ id: r.id, type: 'road', name: r.id, layerId: 'roads', scenarioId: 'base', coordinates: r.coordinates, properties: {} }));
    const scene = new Map<string, any>([['j1', j], ...rawRoads.map(r => [r.id, r] as const)]);
    const meshes = gen.generateMeshData(j, scene);
    for (const m of meshes) expect(finiteMesh(m.positions)).toBe(true);

    const badCentre = { ...j, coordinates: [NaN, NaN, 0] } as unknown as JunctionObject;
    expect(gen.generateMeshData(badCentre, scene)).toEqual([]);
  });
});
