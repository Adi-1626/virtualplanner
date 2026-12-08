import React, { useEffect, useRef, useState } from 'react';
import { cesiumIonToken } from '../lib/cesiumToken';
import {
  baseMapNotice,
  groundColorFor,
  isBrowserOnline,
  watchTileHealth,
  installBaseMapFallback,
  normalizeProviderName,
  onBaseMapState,
  readBaseMapPref,
  selectPreferredIonModel,
  sortIonModels,
  writeBaseMapPref,
  OSM_ATTRIBUTION,
  OSM_MAX_LEVEL,
  OSM_TILE_URL,
} from '../lib/baseMap';
import { getVisualStyle, onVisualStyleChange } from '../engine/rendering/visualStyle';
import {
  Viewer,
  Ion,
  type ProviderViewModel,
  Cartesian3,
  Math as CesiumMath,
  ScreenSpaceEventType,
  Color,
  OpenStreetMapImageryProvider,
  ProviderViewModel as ProviderViewModelCtor,
  buildModuleUrl
} from 'cesium';
import * as CesiumNs from 'cesium';
import { engineInstance } from '../engine/TwinCityEngine';
import type { EditingMode } from '../engine/editing/EditingEngine';

export const Viewport3D: React.FC = () => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [imageryError, setImageryError] = useState<string | null>(null);

  useEffect(() => {
    if (!containerRef.current) return;

    // Set Cesium Ion default token if available in env, otherwise blank
    const ionToken = cesiumIonToken();
    if (ionToken) {
      Ion.defaultAccessToken = ionToken;
    }

    // Base map: Cesium ion satellite when a token is configured, else (or when ion fails) OpenStreetMap standard tiles,
    // else plain ground (lib/baseMap.ts). The picker gets the ion models only with a token (without one they can only
    // 401), and Cesium's own OSM model is replaced by ours (max zoom 19 and the attribution the OSM tile policy asks for).
    // The default model is selected explicitly: otherwise the widget first creates a default world-imagery layer that
    // the picker immediately replaces (a second, wasted request whose failure nobody could listen to).
    // (createDefaultImageryProviderViewModels is exported at runtime by Cesium but missing from its type declarations)
    const allModels = (CesiumNs as unknown as { createDefaultImageryProviderViewModels: () => ProviderViewModel[] }).createDefaultImageryProviderViewModels();
    // Tile failures do not reach the layer's errorEvent: each source's tiles are watched too, so a source whose provider
    // starts fine but whose tiles never load (seen in headless Chromium: every Bing tile 404) also falls back.
    let onTilesUnreachable: (source: 'ion' | 'osm', err: unknown) => void = () => {};
    const ionModels = ionToken ? sortIonModels(allModels.filter(m => m.category === 'Cesium ion').map(m => new ProviderViewModelCtor({
      name: m.name, iconUrl: m.iconUrl, tooltip: m.tooltip, category: m.category,
      creationFunction: () => watchTileHealth((m.creationCommand as unknown as () => unknown)(), err => onTilesUnreachable('ion', err)) as never,
    }))) : [];
    const osmModel = new ProviderViewModelCtor({
      name: 'OpenStreetMap',
      iconUrl: buildModuleUrl('Widgets/Images/ImageryProviders/openStreetMap.png'),
      tooltip: 'OpenStreetMap standard map (© OpenStreetMap contributors). Used when satellite imagery is unavailable.',
      category: 'Other',
      creationFunction: () => watchTileHealth(
        new OpenStreetMapImageryProvider({ url: OSM_TILE_URL, maximumLevel: OSM_MAX_LEVEL, credit: OSM_ATTRIBUTION }),
        err => onTilesUnreachable('osm', err)),
    });
    const otherModels = allModels.filter(m => m.category !== 'Cesium ion' && !/^Open.?Street.?Map$/.test(m.name.replace(/\u00ad/g, '')));
    const imageryModels = [...ionModels, osmModel, ...otherModels];

    const online = isBrowserOnline();
    const savedPref = readBaseMapPref();
    const savedModel = savedPref
      ? imageryModels.find(m => normalizeProviderName(m.name) === savedPref)
      : undefined;
    const defaultModel = selectPreferredIonModel(ionModels) ?? osmModel;
    // Initialize Cesium Viewer with clean, clutter-free options
    const viewer = new Viewer(containerRef.current, {
      imageryProviderViewModels: imageryModels,
      selectedImageryProviderViewModel: online ? (savedModel ?? defaultModel) : undefined,
      animation: false, // Custom scenario timelines
      timeline: false,  // Custom simulation slider
      geocoder: false,
      homeButton: true,
      sceneModePicker: true,
      navigationHelpButton: false,
      infoBox: false, // Custom context properties panel
      selectionIndicator: false,
      baseLayerPicker: true, // Allow user to toggle between satellite and street base maps
      fullscreenButton: true,
      terrainProvider: undefined // Default ellipsoid or generic terrain
    });

    // Ground under the imagery: neutral per visual style, never Cesium's default navy (reads as a bright blue sheet)
    const globe = viewer.scene.globe;
    const applyGround = () => { globe.baseColor = Color.fromCssColorString(groundColorFor(getVisualStyle())); viewer.scene.requestRender(); };
    applyGround();
    const stopStyle = onVisualStyleChange(applyGround);

    // Fallback chain, switched once per failure; failed requests are told once in words, not dumped to the console
    const fallback = installBaseMapFallback({
      layers: viewer.imageryLayers, picker: viewer.baseLayerPicker.viewModel, ionModels, osmModel, hasIonToken: !!ionToken, globe, online,
      notify: msg => (window as any).showToast?.(msg, 'error'),
    });
    onTilesUnreachable = (source, err) => fallback.tilesUnreachable(source, err);
    // (knockout is exported at runtime by Cesium but missing from its type declarations)
    const ko = (CesiumNs as unknown as { knockout: { getObservable: (o: object, p: string) => { subscribe: (f: (v: unknown) => void) => { dispose: () => void } } } }).knockout;
    const pickerSub = ko.getObservable(viewer.baseLayerPicker.viewModel, 'selectedImagery').subscribe((m: unknown) => {
      // Only the user's own pick is remembered: an automatic fallback (ion failed -> OpenStreetMap, offline -> none)
      // must not overwrite it, or Google Maps Satellite would never be tried again on the next start
      const userPick = fallback.pickerChanged(m);
      const name = (m as { name?: string } | undefined)?.name;
      if (userPick && name) writeBaseMapPref(normalizeProviderName(name));
    });
    const terrainSub = ko.getObservable(viewer.baseLayerPicker.viewModel, 'selectedTerrain').subscribe((t: unknown) => {
      const name = (t as { name?: string } | undefined)?.name ?? '';
      const wantTerrain = !/ellipsoid/i.test(name);
      if (engineInstance.layers.isVisible('terrain') !== wantTerrain) {
        engineInstance.layers.setVisibility('terrain', wantTerrain);
      }
    });
    const stopNotice = onBaseMapState(s => setImageryError(baseMapNotice(s)));

    // Disable default double-click camera tracking/zoom
    viewer.screenSpaceEventHandler.removeInputAction(ScreenSpaceEventType.LEFT_DOUBLE_CLICK);

    // Configure lighting and camera
    viewer.scene.globe.enableLighting = true;
    viewer.scene.screenSpaceCameraController.enableCollisionDetection = true;

    // Set initial camera view centered on Pune (73.8567, 18.5204) at 1500m altitude
    const initialPosition = Cartesian3.fromDegrees(73.8567, 18.5204, 1500);
    viewer.camera.setView({
      destination: initialPosition,
      orientation: {
        heading: CesiumMath.toRadians(0),
        pitch: CesiumMath.toRadians(-45),
        roll: 0.0
      }
    });

    // Register Cesium viewer inside our master TwinCityEngine
    engineInstance.setViewer(viewer);

    // Cleanup: release engine resources bound to this viewer before destroying it
    return () => {
      stopStyle();
      stopNotice();
      pickerSub.dispose();
      terrainSub.dispose();
      fallback.dispose();
      engineInstance.dispose();
      viewer.destroy();
    };
  }, []);

  return (
    <div className="relative w-full h-full">
      {/* Target element for Cesium container */}
      <div ref={containerRef} className="w-full h-full absolute inset-0" />

      {/* Roads, buildings, metro and signals come from OpenStreetMap (ODbL): attribution is required on the map.
          The imagery's own attribution (Google / Bing logos and data providers) is Cesium's credit bar, bottom left. */}
      <div className="absolute right-1 bottom-0.5 z-10 flex items-center gap-1.5">
        <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer" data-testid="osm-attribution"
          className="rounded px-1.5 py-px text-[10px] leading-tight no-underline"
          style={{ background: 'rgba(15,20,28,0.6)', color: 'var(--text-2, #a9b3c1)' }}>© OpenStreetMap contributors</a>
      </div>

      {imageryError && (
        <div role="status" data-testid="base-imagery-notice"
          className="uos-imagery-notice rounded px-2 py-1 text-[11px] leading-snug pointer-events-none"
          style={{ background: 'rgba(15,20,28,0.85)', color: 'var(--text-2, #a9b3c1)', border: '1px solid var(--border, #2a3340)' }}>
          {imageryError}
        </div>
      )}

      {/* Overlay to show current drawing tool tips */}
      <DrawingHUD />
    </div>
  );
};

/** One short line per tool: what to click and how to finish. */
const HUD_TEXT: Record<Exclude<EditingMode, 'select'>, (n: number) => string> = {
  draw_road: n => `Road: click points on the map, double-click or Enter to finish (${n} placed)`,
  draw_flyover: n => `Flyover: click points along the route, double-click or Enter to finish (${n} placed)`,
  draw_metro: n => `Metro line: click points along the route, double-click or Enter to finish (${n} placed)`,
  draw_metro_flyover: n => `Double-deck: click points along the route, double-click or Enter to finish (${n} placed)`,
  draw_building: n => `Building: click 3 or more corners, double-click or Enter to finish (${n} placed)`,
  draw_underground: n => `Tunnel: click plan points, double-click or Enter to finish (${n} placed). Set depths in Underground`,
  draw_utility: n => `Utility: click points along the line, double-click or Enter to finish (${n} placed)`,
  draw_zone: n => `Demand zone: click 3 or more corners, double-click or Enter to finish (${n} placed)`,
  draw_junction: () => 'Junction: click where two or more roads meet',
  place_station: () => 'Station: click on or near a metro line',
  draw_gateway: () => 'Gateway: click on or near a road where traffic enters the area',
  brush_junction_control: () => 'Junction control: click a junction to apply the chosen control (signal, stop, give way or uncontrolled)',
  place_crossing: () => 'Crossing: click on a road where people cross',
  place_bus_stop: () => 'Bus stop: click on the side of the road where the stop goes',
  place_roundabout: () => 'Roundabout: click on a junction where three or more roads meet',
  draw_path: n => `Path: click points along the route, double-click or Enter to finish (${n} placed)`,
  // Study area: the outline's data loads as soon as it is finished (no "Map Selected Area" step any more)
  import_osm: n => engineInstance.editing.getAreaShape() === 'rectangle'
    ? (n > 0 ? 'Study area: click the opposite corner' : 'Study area: click one corner, then the opposite corner. Its data loads automatically')
    : (n > 0 ? `Study area: ${n} corner${n === 1 ? '' : 's'}. Double-click to finish (3 or more); drag a corner to move it` : 'Study area: click the corners, double-click to finish. Its data loads automatically'),
};

const DrawingHUD: React.FC = () => {
  const [mode, setMode] = React.useState(engineInstance.editing.getMode());
  const [pointsCount, setPointsCount] = React.useState(0);

  useEffect(() => {
    const unsub = engineInstance.editing.onChange(() => {
      setMode(engineInstance.editing.getMode());
      setPointsCount(engineInstance.editing.getDrawingPoints().length);
    });
    return unsub;
  }, []);

  if (mode === 'select') return null;

  const multiPoint = !engineInstance.editing.isSingleClickMode(mode);
  // "Finish" completes the line or outline being drawn (it used to discard it); with nothing drawn it leaves the tool
  const canFinish = multiPoint && mode !== 'import_osm' && pointsCount > 0;
  const onDone = () => {
    if (canFinish && !engineInstance.finishDrawing()) return; // too few points: keep drawing (the toast says why)
    engineInstance.editing.cancelDrawing();
  };

  return (
    <div data-testid="drawing-hud" className="absolute bottom-4 left-1/2 -translate-x-1/2 px-4 py-2.5 rounded-2xl bg-slate-950/90 backdrop-blur-xl border border-indigo-400/30 shadow-2xl flex items-center gap-3 text-sm z-999 animate-fade-in pointer-events-auto max-w-[min(42rem,calc(100vw-48rem))]">
      <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse shrink-0" />
      <div className="flex flex-col">
        <span className="text-slate-100">{HUD_TEXT[mode](pointsCount)}</span>
        <span className="text-xs text-slate-400">
          {multiPoint && pointsCount > 0 ? 'Right-click a point to remove it · ' : ''}Tool stays active · Esc cancels
        </span>
      </div>
      <button
        type="button"
        data-testid="drawing-hud-done"
        onClick={onDone}
        title={canFinish ? 'Finish this drawing and leave the tool' : 'Leave the tool'}
        className="px-3 py-1 rounded-lg bg-white/[0.07] text-slate-100 hover:bg-white/[0.12] border border-white/10 text-sm font-semibold transition cursor-pointer shrink-0"
      >
        {canFinish ? 'Finish' : 'Done'}
      </button>
    </div>
  );
};
