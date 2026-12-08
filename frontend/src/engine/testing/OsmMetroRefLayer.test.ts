import { describe, expect, it } from 'vitest';
import { LayerManager } from '../layers/LayerManager';
import { ObjectManager } from '../objects/ObjectManager';
import { TREE_GROUPS } from '../../components/explore/exploreModel';
import { parseOsmMetroRef } from '../../components/explore/osmMetroRefOverlay';

describe('A1: Existing metro (OSM, reference) layer', () => {
  it('is registered on by default in LayerManager and grouped under Transport', () => {
    const lm = new LayerManager();
    const layer = lm.get('osm_metro_ref');
    expect(layer).toBeDefined();
    expect(layer?.name).toBe('Existing metro (OSM, reference)');
    expect(layer?.visible).toBe(true);
    expect(layer?.supportsOpacity).toBe(false);

    const transport = TREE_GROUPS.find(g => g.id === 'transport');
    expect(transport?.layers).toContain('osm_metro_ref');
  });

  it('parses OSM metro stations and tracks without adding objects to ObjectManager', () => {
    const om = new ObjectManager();
    const initialCount = om.getAll().length;

    const elements = [
      { type: 'node', id: 101, lon: 73.856, lat: 18.52, tags: { railway: 'station', name: 'Civil Court' } },
      { type: 'way', id: 201, geometry: [{ lon: 73.85, lat: 18.52 }, { lon: 73.86, lat: 18.53 }], tags: { railway: 'subway', name: 'Aqua Line', bridge: 'yes', layer: '1' } },
      { type: 'way', id: 202, geometry: [{ lon: 73.85, lat: 18.51 }, { lon: 73.855, lat: 18.52 }], tags: { railway: 'subway', name: 'Purple Line', tunnel: 'yes', layer: '-2' } },
      { type: 'way', id: 203, geometry: [{ lon: 73.84, lat: 18.50 }, { lon: 73.85, lat: 18.51 }], tags: { railway: 'construction', construction: 'subway', name: 'Line 3' } },
      { type: 'way', id: 204, geometry: [{ lon: 73.84, lat: 18.50 }, { lon: 73.85, lat: 18.51 }], tags: { highway: 'primary' } },
    ];

    const parsed = parseOsmMetroRef(elements);
    expect(parsed.stations).toHaveLength(1);
    expect(parsed.stations[0].name).toBe('Civil Court');
    expect(parsed.lines).toHaveLength(3);
    expect(parsed.lines.find(l => l.id === 'way_201')?.tunnel).toBe(false);
    expect(parsed.lines.find(l => l.id === 'way_202')?.tunnel).toBe(true);
    expect(parsed.lines.find(l => l.id === 'way_203')?.underConstruction).toBe(true);

    expect(om.getAll().length).toBe(initialCount);
  });
});
