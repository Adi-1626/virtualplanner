import { describe, expect, it, vi } from 'vitest';
vi.unmock('cesium');
import { Cartesian3, Cartographic } from 'cesium';
import { ProceduralGeometryGenerator } from '../rendering/geometry/ProceduralGeometryGenerator';
import { objectFromRow, type ObjectRow } from '../objects/objectRows';

/** Rendered carriageway centre at each source vertex, as an offset in metres from the source coordinate (east, north). */
function centreOffsets(row: ObjectRow): { dE: number; dN: number; n: number }[] {
  const gen = new ProceduralGeometryGenerator();
  const meshes = gen.generateMeshData(objectFromRow(row)).filter(m => m.layerId === 'asphalt');
  const coords = row.coordinates as number[][];
  const out: { dE: number; dN: number; n: number }[] = [];
  // Pair carriageway A (left edge) with B (right edge) when the road is two-way, else one carriageway's own edges
  const edgeAt = (m: typeof meshes[number], i: number, side: 0 | 1) => new Cartesian3(m.positions[i * 6 + side * 3], m.positions[i * 6 + side * 3 + 1], m.positions[i * 6 + side * 3 + 2]);
  const first = meshes[0], last = meshes[meshes.length - 1];
  if (!first || first.positions.length / 6 !== coords.length) return out;
  for (let i = 0; i < coords.length; i++) {
    const l = edgeAt(first, i, 0), r = edgeAt(last, i, 1);
    const mid = Cartesian3.midpoint(l, r, new Cartesian3());
    const c = Cartographic.fromCartesian(mid);
    const lat0 = coords[i][1] * Math.PI / 180;
    const dE = (c.longitude * 180 / Math.PI - coords[i][0]) * 111319.49 * Math.cos(lat0);
    const dN = (c.latitude * 180 / Math.PI - coords[i][1]) * 110574;
    out.push({ dE, dN, n: meshes.length });
  }
  return out;
}

describe('road mesh centreline fidelity (no terrain)', () => {
  it('the rendered carriageway is centred on the source centreline (undivided and divided, one-way and two-way)', () => {
    const base = { type: 'road', name: 'R', layerId: 'roads', scenarioId: 'base' };
    const coords = [[73.8500, 18.5200, 0], [73.8510, 18.5203, 0], [73.8520, 18.5201, 0], [73.8522, 18.5215, 0]];
    for (const props of [
      { laneCount: 2, laneWidth: 3.5, isOneWay: false },
      { laneCount: 2, laneWidth: 3.5, isOneWay: true },
      { laneCount: 6, laneWidth: 3.5, hasDivider: true, dividerWidth: 2, isOneWay: false },
      { laneCount: 4, laneWidth: 3.25, hasFootpath: true, isOneWay: false },
      { laneCount: 3, laneWidth: 3.25, isOneWay: true },
    ]) {
      const offs = centreOffsets({ ...base, id: 'syn', coordinates: coords, properties: { roadClass: 'arterial', ...props } });
      expect(offs.length).toBe(coords.length);
      for (const o of offs) expect(Math.hypot(o.dE, o.dN)).toBeLessThan(0.05);
    }
  });
});
