import { describe, expect, it, vi } from 'vitest';

// File-local Cesium stand-ins: the shared setup mock's CustomDataSource is not constructible
vi.mock('cesium', () => {
  const colour = { withAlpha: () => colour };
  class CustomDataSource {
    show = true;
    entities = { suspendEvents() {}, resumeEvents() {}, add() {} };
    name: string;
    constructor(name: string) { this.name = name; }
  }
  return {
    Cartesian3: { fromDegreesArrayHeights: (a: number[]) => a, fromDegrees: (...a: number[]) => a },
    Color: { fromCssColorString: () => colour },
    PolylineDashMaterialProperty: class {},
    CustomDataSource,
  };
});

import { syncOsmMetroRefLayer, isOsmMetroRefId } from '../../components/explore/osmMetroRefOverlay';

/**
 * Review D3 (docs/urbanos/AUDIT_2026-11/AGY_CLAUDE_INTEGRATION_REVIEW.md): the "Existing metro (OSM, reference)" layer
 * switched off while the OSM index answer was still on its way was added visible (ds.show = true) and stayed on with its
 * row unticked; and a click on one of its lines did not pass through to the road under it.
 */
describe('D3: metro reference layer visibility follows the last toggle', () => {
  it('a layer turned off during loading is added hidden', async () => {
    let release!: (v: unknown[]) => void;
    const added: { show: boolean }[] = [];
    const viewer = { isDestroyed: () => false, scene: { requestRender() {} }, dataSources: { add: async (ds: { show: boolean }) => { added.push(ds); return ds; } } };
    const client = {
      getStatus: async () => ({ available: true, bbox: [73.8, 18.4, 73.9, 18.6], capabilities: ['metro'] }),
      infrastructure: () => new Promise<unknown[]>(r => { release = r; }),
    };
    const loading = syncOsmMetroRefLayer(viewer as any, true, client as any);
    await new Promise(r => setTimeout(r, 0));
    void syncOsmMetroRefLayer(viewer as any, false, client as any);
    release([{ type: 'way', id: 1, geometry: [{ lon: 73.85, lat: 18.52 }, { lon: 73.86, lat: 18.53 }], tags: { railway: 'subway', name: 'Aqua Line' } }]);
    await loading;
    expect(added).toHaveLength(1);
    expect(added[0].show).toBe(false);
  });

  it('reference-layer entity ids are recognised for click pass-through', () => {
    expect(isOsmMetroRefId('osm-metro-ref:line:way_1')).toBe(true);
    expect(isOsmMetroRefId('osm-metro-ref:station:node_5')).toBe(true);
    expect(isOsmMetroRefId('road_1')).toBe(false);
    expect(isOsmMetroRefId(undefined)).toBe(false);
  });
});
