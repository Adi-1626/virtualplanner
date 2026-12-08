import { describe, expect, it, vi } from 'vitest';
vi.unmock('cesium');
import { GeometryPipeline } from 'cesium';
import { ProceduralGeometryGenerator } from '../rendering/geometry/ProceduralGeometryGenerator';
import { creaseNormals } from '../rendering/geometry/creaseNormals';
import { CesiumAdapter, sanitizeUnitNormals } from '../rendering/adapters/CesiumAdapter';
import type { BuildingObject } from '../objects/types';

function expectAllUnitNormals(normals: ArrayLike<number>): void {
  expect(normals.length).toBeGreaterThan(0);
  expect(normals.length % 3).toBe(0);
  for (let i = 0; i < normals.length; i += 3) {
    const nx = normals[i];
    const ny = normals[i + 1];
    const nz = normals[i + 2];
    expect(Number.isFinite(nx) && Number.isFinite(ny) && Number.isFinite(nz)).toBe(true);
    const len = Math.hypot(nx, ny, nz);
    expect(Math.abs(len - 1)).toBeLessThan(1e-5);
  }
}

describe('Cesium normal sanitization & closed building footprints', () => {
  it('strips closed/duplicate footprint vertices on buildings so creaseNormals emits no zero normals', () => {
    const gen = new ProceduralGeometryGenerator();
    const b: BuildingObject = {
      id: 'b_closed_ring',
      type: 'building',
      name: 'Closed Ring Building',
      height: 15,
      floors: 4,
      usageType: 'commercial',
      coordinates: [
        [73.8560, 18.5200],
        [73.8565, 18.5200],
        [73.8565, 18.5205],
        [73.8565, 18.5205], // consecutive duplicate
        [73.8560, 18.5205],
        [73.8560, 18.5200], // GeoJSON closing duplicate
      ],
    };

    const meshes = gen.generateMeshData(b);
    expect(meshes.length).toBe(3); // far, medium, close
    // Far LOD footprint should have 4 unique vertices (not 6) -> 2 triangles
    expect(meshes[0].positions.length / 3).toBe(4);
    expect(meshes[0].indices.length / 3).toBe(2);

    for (const mesh of meshes) {
      const creased = creaseNormals(mesh.positions, mesh.indices);
      expectAllUnitNormals(creased.normals);
    }
  });

  it('returns empty mesh list instead of degenerate geometry for <3 distinct building points', () => {
    const gen = new ProceduralGeometryGenerator();
    const degenerate: BuildingObject = {
      id: 'b_degenerate',
      type: 'building',
      name: 'Degenerate',
      height: 10,
      floors: 3,
      usageType: 'residential',
      coordinates: [
        [73.85, 18.52],
        [73.8501, 18.52],
        [73.85, 18.52],
      ],
    };
    expect(gen.generateMeshData(degenerate)).toEqual([]);
  });

  it('creaseNormals never emits [0, 0, 0] or NaN normals even when triangles are degenerate', () => {
    // Triangle 0 is valid; Triangle 1 is zero-area (duplicate vertex 3 == 0);
    // Triangle 2 is an isolated degenerate triangle (vertices 4, 5, 6 collapsed).
    const positions = new Float64Array([
      0, 0, 0,
      10, 0, 0,
      0, 10, 0,
      0, 0, 0, // duplicate of 0
      5, 5, 5,
      5, 5, 5,
      5, 5, 5,
    ]);
    const indices = new Uint32Array([
      0, 1, 2,
      0, 2, 3,
      4, 5, 6,
    ]);
    const creased = creaseNormals(positions, indices);
    expectAllUnitNormals(creased.normals);
  });

  it('sanitizeUnitNormals normalizes arbitrary vectors and replaces zero/non-finite vectors', () => {
    const sanitized = sanitizeUnitNormals([
      0, 0, 0,
      3, 4, 0,
      Number.NaN, 1, 0,
    ]);
    expectAllUnitNormals(sanitized);
    expect(sanitized[0]).toBe(0);
    expect(sanitized[1]).toBe(0);
    expect(sanitized[2]).toBe(1);
    expect(sanitized[3]).toBeCloseTo(0.6, 5);
    expect(sanitized[4]).toBeCloseTo(0.8, 5);
    expect(sanitized[5]).toBeCloseTo(0, 5);
  });

  it('CesiumAdapter.buildGeometry sanitizes unnormalized normals, passes real compressVertices, and rejects non-finite positions', () => {
    const geom = CesiumAdapter.buildGeometry({
      positions: new Float64Array([0, 0, 0, 10, 0, 0, 0, 10, 0]),
      indices: new Uint32Array([0, 1, 2]),
      normals: new Float32Array([0, 0, 0, 2, 0, 0, 0, 0, -5]),
      material: { type: 'solid', color: '#64748b' },
      layerId: 'building',
    });
    const normalAttr = (geom.attributes as { normal?: { values: ArrayLike<number> } }).normal;
    expect(normalAttr).toBeDefined();
    expectAllUnitNormals(normalAttr!.values);
    expect(() => GeometryPipeline.compressVertices(geom)).not.toThrow();

    expect(() =>
      CesiumAdapter.buildGeometry({
        positions: new Float64Array([0, 0, Number.NaN, 10, 0, 0, 0, 10, 0]),
        indices: new Uint32Array([0, 1, 2]),
        material: { type: 'solid', color: '#64748b' },
        layerId: 'building',
      }),
    ).toThrow(/Non-finite/);
  });
});
