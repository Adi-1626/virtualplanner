/**
 * Read-only reference layer "Existing metro (OSM, reference)" drawn directly from the local OpenStreetMap index
 * (/api/osm/metro). Visually distinct from editable metro_line / metro_station objects in ObjectManager:
 * entity ids use `osm-metro-ref:...` so selection, deletion, and proposal copy never touch them.
 */
import {
  Cartesian3, Color, CustomDataSource, PolylineDashMaterialProperty, type Viewer,
} from 'cesium';
import { LocalOsmIndex } from '../../engine/editing/LocalOsmIndex';

export interface OsmMetroRefLine {
  id: string;
  name: string;
  coordinates: [number, number, number][];
  tunnel: boolean;
  underConstruction: boolean;
}

export interface OsmMetroRefStation {
  id: string;
  name: string;
  coordinate: [number, number, number];
}

export interface OsmMetroRefData {
  lines: OsmMetroRefLine[];
  stations: OsmMetroRefStation[];
}

const LINE_COLOR = Color.fromCssColorString('#22d3ee').withAlpha(0.85);
const CONSTRUCTION_COLOR = Color.fromCssColorString('#38bdf8').withAlpha(0.7);
const STATION_COLOR = Color.fromCssColorString('#22d3ee');
const STATION_OUTLINE = Color.fromCssColorString('#0f172a');

function elevationForTags(tags: Record<string, string | undefined>): { z: number; tunnel: boolean } {
  const layer = Number.parseInt(String(tags.layer ?? '0').split(';')[0], 10);
  const tunnel = tags.tunnel === 'yes' || (Number.isFinite(layer) && layer < 0);
  if (tunnel) return { z: 0.8, tunnel: true };
  if (tags.bridge === 'yes' || (Number.isFinite(layer) && layer > 0)) return { z: 12, tunnel: false };
  return { z: 1.5, tunnel: false };
}

/** Parse Overpass-shaped OSM metro elements into reference lines and stations. */
export function parseOsmMetroRef(elements: readonly any[]): OsmMetroRefData {
  const lines: OsmMetroRefLine[] = [];
  const stations: OsmMetroRefStation[] = [];
  const seen = new Set<string>();

  for (const el of elements) {
    const key = `${el.type}_${el.id}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const tags: Record<string, string | undefined> = el.tags || {};
    const isStation = tags.railway === 'station' || tags.public_transport === 'station';

    if (isStation) {
      let lon: number | null = null;
      let lat: number | null = null;
      if (el.type === 'node' && Number.isFinite(el.lon) && Number.isFinite(el.lat)) {
        lon = el.lon;
        lat = el.lat;
      } else if (el.type === 'way' && Array.isArray(el.geometry) && el.geometry.length > 0) {
        const pts = el.geometry.filter((p: any) => Number.isFinite(p?.lon) && Number.isFinite(p?.lat));
        if (pts.length > 0) {
          lon = pts.reduce((s: number, p: any) => s + p.lon, 0) / pts.length;
          lat = pts.reduce((s: number, p: any) => s + p.lat, 0) / pts.length;
        }
      }
      if (lon === null || lat === null) continue;
      const { z } = elevationForTags(tags);
      stations.push({
        id: key,
        name: tags.name || `Metro station (${el.id})`,
        coordinate: [lon, lat, z + 1],
      });
      continue;
    }

    if (el.type !== 'way' || !Array.isArray(el.geometry) || el.geometry.length < 2) continue;
    const isSubway = tags.railway === 'subway';
    const isConstructionSubway = tags.railway === 'construction' && tags.construction === 'subway';
    if (!isSubway && !isConstructionSubway) continue;

    const pts = el.geometry.filter((p: any) => Number.isFinite(p?.lon) && Number.isFinite(p?.lat));
    if (pts.length < 2) continue;
    const { z, tunnel } = elevationForTags(tags);
    lines.push({
      id: key,
      name: tags.name || tags.ref || 'Metro line (OpenStreetMap)',
      coordinates: pts.map((p: any) => [p.lon, p.lat, z] as [number, number, number]),
      tunnel,
      underConstruction: isConstructionSubway,
    });
  }

  return { lines, stations };
}

let activeSource: CustomDataSource | null = null;
let loadedViewer: Viewer | null = null;
let loadedOnce = false;
let loadingPromise: Promise<void> | null = null;
/** The visibility last asked for: a layer switched off while the index was still loading stays off once it arrives. */
let wantVisible = true;

/** True for an entity of this reference layer (picking passes through it to the city object under it). */
export const isOsmMetroRefId = (id: unknown): boolean => typeof id === 'string' && id.startsWith('osm-metro-ref:');

/** Sync the read-only OSM metro reference layer to the Cesium viewer. */
export async function syncOsmMetroRefLayer(
  viewer: Viewer | null,
  visible: boolean,
  client: LocalOsmIndex = new LocalOsmIndex(),
): Promise<void> {
  if (!viewer || viewer.isDestroyed()) return;

  if (loadedViewer !== viewer) {
    activeSource = null;
    loadedOnce = false;
    loadingPromise = null;
    loadedViewer = viewer;
  }
  wantVisible = visible;

  if (!visible) {
    if (activeSource) {
      activeSource.show = false;
      viewer.scene.requestRender();
    }
    return;
  }

  if (activeSource) {
    activeSource.show = true;
    viewer.scene.requestRender();
    return;
  }

  if (loadedOnce || loadingPromise) return loadingPromise ?? undefined;

  loadingPromise = (async () => {
    try {
      const status = await client.getStatus();
      if (!status.available || !status.bbox || !status.capabilities?.includes('metro')) return;
      const [minLng, minLat, maxLng, maxLat] = status.bbox;
      const elements = await client.infrastructure('metro', [{ minLng, minLat, maxLng, maxLat }]);
      if (viewer.isDestroyed()) return;
      const data = parseOsmMetroRef(elements);
      const ds = new CustomDataSource('osm-metro-ref');
      ds.show = wantVisible;
      ds.entities.suspendEvents();
      for (const line of data.lines) {
        const positions = Cartesian3.fromDegreesArrayHeights(line.coordinates.flat());
        const baseColor = line.underConstruction ? CONSTRUCTION_COLOR : LINE_COLOR;
        const material = line.tunnel || line.underConstruction
          ? new PolylineDashMaterialProperty({ color: baseColor, dashLength: 14 })
          : baseColor;
        ds.entities.add({
          id: `osm-metro-ref:line:${line.id}`,
          name: line.name,
          polyline: { positions, width: 3, material },
        });
      }
      for (const st of data.stations) {
        ds.entities.add({
          id: `osm-metro-ref:station:${st.id}`,
          name: st.name,
          position: Cartesian3.fromDegrees(st.coordinate[0], st.coordinate[1], st.coordinate[2]),
          point: {
            pixelSize: 8,
            color: STATION_COLOR,
            outlineColor: STATION_OUTLINE,
            outlineWidth: 1.5,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
        });
      }
      ds.entities.resumeEvents();
      await viewer.dataSources.add(ds);
      activeSource = ds;
      loadedOnce = true;
      viewer.scene.requestRender();
    } catch {
      // Reference layer is best-effort when offline or index is absent.
    } finally {
      loadingPromise = null;
    }
  })();

  return loadingPromise;
}
