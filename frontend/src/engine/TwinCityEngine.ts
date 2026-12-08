import {
  Viewer,
  Entity,
  Cartesian2,
  Color,
  ScreenSpaceEventHandler,
  ScreenSpaceEventType,
  KeyboardEventModifier,
  Cartographic,
  Math as CesiumMath,
  defined,
  ClassificationType,
  LabelStyle,
  HorizontalOrigin,
  VerticalOrigin,
  PolylineDashMaterialProperty,
  EllipsoidTerrainProvider,
  createWorldTerrainAsync,
  sampleTerrainMostDetailed,
  type TerrainProvider,
  Cartesian3,
  PerspectiveFrustum
} from 'cesium';
import type { SnapResult } from './editing/SnapManager';
import type { EditingMode } from './editing/EditingEngine';
import { snapPreviewStale, snapPreviewWanted } from './editing/snapPreview';
import { pxToMetres } from './editing/drawConstraints';
import { TerrainHeightField, cellsFor, type GroundSampler } from './terrain/TerrainHeightField';
import { setGroundField, getGroundField, scenePoint } from './terrain/groundHeight';
import { undergroundView } from './underground/UndergroundView';
import { cesiumIonToken } from '../lib/cesiumToken';
import { isBrowserOnline } from '../lib/baseMap';
import { ObjectManager, classifyObjectChange } from './objects/ObjectManager';
import type { CityObject, RoadObject, ZoneObject, GatewayObject, BuildingObject } from './objects/types';
import { mapLegend, LEGEND_ORDER } from './rendering/mapLegend';
import { renderManagerInstance } from './rendering/RenderManager';
import { TrafficNetworkVisualizer } from './rendering/renderers/TrafficNetworkVisualizer';
import { JunctionEditorOverlay } from './rendering/renderers/JunctionEditorOverlay';
import { LODController } from './rendering/lod/LODController';
import { SelectionEngine } from './selection/SelectionEngine';
import { LayerManager, resolveLayerId } from './layers/LayerManager';
import { filterObjectsForScenario } from './scenarios/scenarioFilter';
import { ScenarioManager, BASE_SCENARIO_ID, type Scenario } from './scenarios/ScenarioManager';
import type { ScenarioChange } from './objects/ObjectManager';
import type { ScenarioVersion, ScenarioVersionList } from './scenarios/versions';
import { SimulationManager } from './simulation/SimulationManager';
import { SimulationMode, type SimulationContext } from './simulation/SimulationMode';
import type { TimePeriod } from './objects/demandTypes';
import { TrafficSignalSource } from './simulation/trafficSignals';
import { LocalOsmIndex } from './editing/LocalOsmIndex';
import { syncOsmMetroRefLayer, isOsmMetroRefId } from '../components/explore/osmMetroRefOverlay';
import { isSampleObject } from './objects/sampleObjects';
import { isDrivable, boundsOf, type StudyProblem } from './simulation/StudyAreaExplorer';
import { simulationRoads } from './streetDesign/network';
import { StreetElementPlaceholders } from './streetDesign/placeholders';
import { brushSpec, junctionMarkings, BRUSH_LABEL, type JunctionBrush, type MarkingItem, type MarkingsResult } from './streetDesign/junctionTool';
import { validateEdit } from './simulation/junctionControl';
import { estimatedJunctionControlLabel } from './simulation/junctionControlLabel';
import { SYNTHETIC_PARAMS } from './calibration/syntheticDemandDecision';
import { roadConnections, type RoadConnections } from './simulation/roadConnections';
import { isUserBuilt } from './objects/builtBy';
import { STUDY_AREA_ROADS_PREFIX } from './simulation/osmCoverage';

/** Study area outlines (saved and being drawn): amber reads on satellite imagery and is not water-blue. */
const STUDY_AREA_COLOR = Color.fromCssColorString('#fbbf24');

/** What the app is doing: looking at the city, changing it, or simulating traffic. */
export type AppMode = 'view' | 'build' | 'simulate';
import { findRoadEndGaps, type RoadEndGap } from './editing/roadGaps';
import type { NonDrivableRoad } from './editing/osmDrivability';
import { HistoryManager, deleteWithHistory } from './history/HistoryManager';
import { EditingEngine } from './editing/EditingEngine';
import { AlignmentEditSession, HANDLE_PREFIX } from './editing/AlignmentEditor';
import { commitGeometry } from './editing/geometryCommit';
import { AlignmentEditorView } from './editing/AlignmentEditorView';
import { objectFromRow } from './objects/objectRows';
import { runProgressivePerformanceTest, runRoadPerformanceTest } from './testing/PerformanceTester';
import { apiGet, apiPost } from '../lib/api';
import { directionOfArrowId } from './rendering/renderers/DirectionArrows';
import { RoadHighlight, type RoadHighlightKind } from './rendering/renderers/RoadHighlight';
import { JunctionHighlight, cutPath, ARM_DRAW_M } from './rendering/renderers/JunctionHighlight';
import { junctionAt, junctionOfRoad, applyJunctionEdit, removeJunctionEdit, junctionEditOf, junctionFrame, boundsCover, LOCAL_SIGNAL_MARGIN_M, type LocalJunctions } from './editing/junctionEdits';
import type { LogicalJunction } from './simulation/junctionGroups';
import type { JunctionEditSpec } from './simulation/junctionControl';
import { normalizeHeading, resolveStationHeading } from './objects/stationAlignment';

export class TwinCityEngine {
  public objects: ObjectManager;
  public selection: SelectionEngine;
  public layers: LayerManager;
  public scenarios: ScenarioManager;
  public simulations: SimulationManager;
  /** Simulation mode: study-area selection on a read-only road network. */
  public simMode: SimulationMode;
  public history: HistoryManager;
  public editing: EditingEngine;
  public trafficNetwork: any = null;
  public trafficDemandMatrix: any = null;
  private trafficVisualizer = new TrafficNetworkVisualizer();
  private junctionOverlay = new JunctionEditorOverlay();
  /** Placeholders for street elements and IRC:35 junction markings (the visuals work draws the real ones). */
  private streetPlaceholders = new StreetElementPlaceholders(() => this.viewer ?? null);
  /** IRC:35 markings of junctions whose control was set in this session, by junction id (data for the visuals). */
  private junctionMarkingsById = new Map<string, MarkingsResult>();
  private lastJunctionMarkingKey = '';

  private viewer: Viewer | null = null;
  private drawPreviewEntity: Entity | null = null;
  private drawMarkers: Entity[] = [];
  private snapReticleEntity: Entity | null = null;
  /** Tool the snap marker was drawn for (snapPreview.ts). */
  private snapPreviewMode: EditingMode | null = null;
  private gapPreviewEntity: Entity | null = null;
  private readonly roadHighlight = new RoadHighlight();
  private readonly junctionHighlight = new JunctionHighlight();
  /** The imported junction open in Build's junction editor (selection id `ljunction:<id>`), docs/OVERHAUL.md §23. */
  private openJunction: { junction: LogicalJunction; local: LocalJunctions } | null = null;
  private readonly junctionListeners = new Set<() => void>();
  private signalSource: TrafficSignalSource | null = null;
  private rubberbandEntity: Entity | null = null;
  /** Tangent-continuation guide while the first segment of a line is drawn from a road end. */
  private guideEntity: Entity | null = null;
  /** Modifier keys held (Cesium routes events by modifier and does not pass them on): Shift/Alt angle snap, Ctrl sharp corner. */
  private mods = { shift: false, alt: false, ctrl: false };
  private modsCleanup: (() => void) | null = null;
  private snapFrameHandle: number | null = null;
  private pendingSnapPoint: [number, number, number] | null = null;
  private areaEntities: Entity[] = [];
  private draggingPointIdx: number | null = null;
  private zoneEntities: Entity[] = [];
  private gatewayEntities: Entity[] = [];
  private editZoneMarkers: Entity[] = [];
  private draggingZonePointIdx: number | null = null;
  private isPlanningMode = false;
  private modeListeners = new Set<() => void>();
  /**
   * The city-wide traffic graph is built only once something needs it (the
   * network debug layer, the gateway tool, a few Build-mode details), not on
   * every start-up and edit. Simulate builds its own graph for the study area.
   */
  private cityNetworkWanted = false;
  private viewModeHintShown = false;

  private rebuildTimeout: any = null;
  private demandRebuildTimeout: any = null;
  private trafficWorker: Worker | null = null;
  private activeRequestId = 0;
  /**
   * One rebuild in the worker at a time. Every edit used to post a full rebuild of the city graph; the worker answers
   * them in order (about a minute each for the 18k-road city on a loaded laptop CPU) and all but the last are thrown
   * away, so after a few edits the graph trailed them by minutes. Edits made while one runs now coalesce into one
   * follow-up request.
   */
  private workerBusy = false;
  private workerPending: { network: boolean } | null = null;

  // Viewer-bound resources released by dispose()
  private interactionHandler: ScreenSpaceEventHandler | null = null;
  private lodController: LODController | null = null;
  private removeImageryListener: (() => void) | null = null;
  private fpsFrameHandle: number | null = null;
  private hasLoadedData = false;

  // Zone vertex drag: preview locally per frame, save once on release (item 31)
  private zoneDragBefore: CityObject | null = null;
  private zoneDragCoords: [number, number, number][] | null = null;
  private zoneDragFrameHandle: number | null = null;

  /** Shape editor after drawing (GEOMETRY_EDITOR_DESIGN.md §4.2): grips on the selected line object, one undo step per change. */
  public readonly alignmentEditor: AlignmentEditSession;
  private alignmentView: AlignmentEditorView | null = null;
  private alignmentDragFrame: number | null = null;

  constructor() {
    console.log('[STARTUP] BEGIN');
    this.objects = new ObjectManager();
    this.selection = new SelectionEngine();
    this.layers = new LayerManager();
    this.scenarios = new ScenarioManager();
    this.simulations = new SimulationManager();
    // Roads and signals from the backend's OpenStreetMap extract, shared by editing and simulation
    const localOsm = new LocalOsmIndex();
    this.simMode = new SimulationMode(
      // The sample objects of an empty project are not part of the city: Simulate leaves them out
      // Street elements (crossings, roundabouts, bus lanes) ride on copies of the roads they act on (streetDesign/network.ts)
      () => simulationRoads(this.objects.getAll(), this.scenarios.getActiveScenarioId()),
      // Study areas reaching past the imported map load the OSM roads there through the importer
      {
        load: (boxes, signal) => this.editing.loadOsmRoadsForStudyArea(boxes, signal),
      },
      // Real traffic signals from OpenStreetMap, kept on this device
      (this.signalSource = new TrafficSignalSource(localOsm)),
      () => this.getSimulationContext()
    );
    // The existing city's roads, so Simulate knows what a proposal builds or removes (scenarioDelta.ts)
    this.simMode.getBaseRoads = () => simulationRoads(this.objects.getAll(), BASE_SCENARIO_ID);
    // Each baseline and proposal run's frozen inputs are kept with the scenario state it ran on (POST /api/runs)
    this.simMode.runRecorder = async ({ scenarioId, inputs, results }) =>
      (await apiPost<{ id: string }>('/api/runs', { scenarioId, inputs, results }))?.id ?? null;
    // The object store shows the active scenario (baseline ⊕ its changes) and copies base edits on write into it
    this.objects.setScenarioSource(() => this.scenarios.getActiveScenarioId());
    this.history = new HistoryManager(this.objects);
    this.editing = new EditingEngine(this.objects, this.history, () => this.getTrafficNetwork(), localOsm);
    // Street design tools: the junction brush and the roundabout tool find the junction at the click
    this.editing.junctionBrushHandler = (at, brush) => { void this.brushJunctionAt(at, brush); };
    this.editing.junctionFinder = at => junctionAt(this.buildObjects(), at);
    this.alignmentEditor = new AlignmentEditSession({
      getObject: id => this.objects.getById(id),
      commit: (obj, alignment) => commitGeometry(obj, alignment, { objects: this.objects, history: this.history, editing: this.editing, scenarioId: this.scenarios.getActiveScenarioId() }),
      canEdit: () => !this.simMode.isActive() && !this.editing.isLocked(),
      snapEnd: (lon, lat, objId) => {
        const o = this.objects.getById(objId);
        if (!o || o.type === 'underground_alignment' || o.type === 'utility') return null;
        const snap = this.editing.findSnap([lon, lat, 0]);
        return snap && snap.type !== 'none' && snap.targetObjId !== objId ? [snap.point[0], snap.point[1]] : null;
      },
      toast: (m, k) => (window as any).showToast?.(m, k),
      autoCurve: () => this.editing.autoCurve,
    });
    this.alignmentEditor.onChange(() => this.alignmentView?.render(this.alignmentEditor.getSnapshot()));
    // Placing a gateway snaps it to the city-wide graph
    this.editing.onChange(() => {
      if (this.editing.getMode() === 'draw_gateway') this.requestTrafficNetwork();
    });

    (window as any).engineInstance = this;
    // Hover / tap on a gateway, zone or street element placeholder: what it is (MapSymbolTooltip, the map key)
    mapLegend.setResolver('city-objects', picked => {
      const e = (picked as { id?: { id?: unknown } } | undefined)?.id;
      const raw = typeof e === 'object' && e && typeof e.id === 'string' ? e.id.split('#')[0] : null;
      const o = raw ? this.objects.getById(raw) : undefined;
      if (!o) return null;
      if (o.type === 'gateway') return { title: `Gateway: ${o.name}`, text: `Where traffic enters or leaves the modelled area (flows are estimated).${o.connectedNodeId ? '' : ' Not connected to a road yet.'}` };
      if (o.type === 'zone') return { title: `Demand zone: ${o.name}`, text: 'Population and jobs here make the trips the model routes (estimated).' };
      if (o.type === 'street_element') return { title: o.name || 'Street element', text: 'A placeholder marker where this street element is drawn; the 3D models are simplified.' };
      return null;
    });
    this.scenarios.load();

    this.startTrafficWorker();

    this.objects.onChange((changedTypes: Set<string>) => {
      // Undo / redo / a panel edit of the object being reshaped: its grips follow
      this.alignmentEditor.refresh();
      const kind = classifyObjectChange(changedTypes);
      if (kind === 'view') {
        // Nothing changed (a workspace switch): redraw only. Treating it as "everything changed" rebuilt the city
        // traffic graph and cleared Simulate's comparison on every workspace switch (docs/urbanos/SIMULATE_AUDIT.md)
        renderManagerInstance.reconcile(this.getFilteredObjects());
        this.syncZonesAndGatewaysWithCesium();
        return;
      }
      if (kind === 'network') {
        this.queueTrafficRebuild();
        this.simMode.networkChanged();
      } else {
        this.queueTrafficDemandRebuildOnly();
        if (['building', 'zone', 'gateway', 'street_element'].some(type => changedTypes.has(type))) this.simMode.networkChanged();
      }
      renderManagerInstance.reconcile(this.getFilteredObjects());
      this.syncZonesAndGatewaysWithCesium();
      this.topUpTerrain();
    });
    this.layers.onChange(() => {
      if (this.layers.isVisible('traffic_network_debug')) this.requestTrafficNetwork();
      this.applyLayerOpacities();
      this.applyBaseLayers();
      void syncOsmMetroRefLayer(this.viewer, this.layers.isVisible('osm_metro_ref'));
      this.syncTrafficNetworkVisualization();
      renderManagerInstance.reconcile(this.getFilteredObjects());
      this.syncZonesAndGatewaysWithCesium();
    });
    this.scenarios.onChange(() => {
      // Undo and Redo follow the active scenario (each has its own history)
      this.history.scopeChanged();
      this.queueTrafficRebuild();
      this.selection.clearSelection();
      this.simMode.networkChanged();
      renderManagerInstance.reconcile(this.getFilteredObjects());
      this.syncZonesAndGatewaysWithCesium();
    });
    this.simulations.onChange(() => {
      renderManagerInstance.reconcile(this.getFilteredObjects());
      this.syncZonesAndGatewaysWithCesium();
    });
    this.selection.onChange(() => {
      const activeSel = this.selection.getSelection();
      // Selecting anything else closes the junction editor and its preview
      if (this.openJunction && activeSel[0] !== `ljunction:${this.openJunction.junction.id}`) {
        this.openJunction = null;
        this.junctionHighlight.clear();
        this.emitJunction();
      }
      renderManagerInstance.setSelection(activeSel[0] || null, true);
      this.syncAlignmentEditor();
      this.syncSavedAreasWithCesium();
      this.syncZonesAndGatewaysWithCesium();
    });
    this.editing.onChange(() => {
      this.syncAlignmentEditor();
      this.updateDrawPreview();
      // Typed length / radius, a removed point: the tentative curve follows without waiting for the mouse to move
      if (this.editing.isAlignableDrawing() && this.editing.getDrawingPoints().length > 0 && this.pendingSnapPoint) {
        this.updateSnapPreview(...this.pendingSnapPoint);
      }
      this.syncSavedAreasWithCesium();
      this.syncZonesAndGatewaysWithCesium();
      // A tool change (or a tool that does not snap) removes the previous tool's snap marker and label
      const mode = this.editing.getMode();
      if (snapPreviewStale(this.snapPreviewMode, mode)) {
        this.clearSnapPreview();
        this.editing.setActiveSnap(null);
      }
      this.snapPreviewMode = mode;
      this.publishDrawLegend();
    });


    // Bind global tester
    (window as any).runProgressivePerformanceTest = () => {
      runProgressivePerformanceTest(this);
    };
    (window as any).runRoadPerformanceTest = () => {
      runRoadPerformanceTest(this);
    };
  }

  private getFilteredObjects(): CityObject[] {
    const all = this.objects.getAll();
    const activeScenarioId = this.scenarios.getActiveScenarioId();

    // 1. Filter by scenario (Base + Active Scenario, handling overrides)
    const scenarioFiltered = filterObjectsForScenario(all, activeScenarioId);

    // 2. Filter by layer visibility (legacy ids resolve to their registry layer)
    const visibility = new Map(this.layers.getAll().map(l => [l.id, l.visible]));
    // Edits of imported junctions are settings, not objects on the map (docs/OVERHAUL.md §23)
    return scenarioFiltered.filter(obj => !(obj.type === 'junction' && obj.importedJunction) && (visibility.get(resolveLayerId(obj.layerId)) ?? true));
  }

  private getSimulationContext(): SimulationContext {
    const scenarioId = this.scenarios.getActiveScenarioId();
    const objects = filterObjectsForScenario(this.objects.getAll(), scenarioId).filter(o => !isSampleObject(o));
    const flows = (values: Record<string, number>) => Object.fromEntries(
      (['AM_Peak', 'PM_Peak', 'Midday', 'Night'] as TimePeriod[]).map(p => [p, Math.max(0, values?.[p] || 0)])
    ) as Record<TimePeriod, number>;
    return {
      scenarioId,
      junctions: objects.filter(o => o.type === 'junction'),
      buildings: objects.filter(o => o.type === 'building'),
      zones: objects.filter(o => o.type === 'zone').map(z => ({
        id: z.id, name: z.name, boundaryPolygon: z.coordinates,
        totalPopulation: z.totalPopulation || 0, totalEmployment: z.totalEmployment || 0,
        landUseMix: z.landUseMix, gateways: z.gateways || [],
        provenance: z.provenance || { source: 'estimated', confidence: 0, updatedAt: z.updatedAt },
      })),
      gateways: objects.filter(o => o.type === 'gateway').map(g => ({
        id: g.id, name: g.name, coordinates: g.coordinates[0], connectedNodeId: g.connectedNodeId,
        inboundFlows: flows(g.inboundFlows), outboundFlows: flows(g.outboundFlows), modeSplit: g.modeSplit,
        provenance: g.provenance || { source: 'estimated', confidence: 0, updatedAt: g.updatedAt },
      })),
    };
  }

  private startTrafficWorker() {
    if (this.trafficWorker) return;
    try {
      this.trafficWorker = new Worker(new URL('./simulation/traffic.worker.ts', import.meta.url), { type: 'module' });
      this.setupWorkerListener();
    } catch (err) {
      console.error('Failed to initialize traffic Web Worker:', err);
    }
  }

  /** Real-time FPS monitor exposed as window.twincity_fps. */
  private startFpsMonitor() {
    if (this.fpsFrameHandle !== null) return;
    let lastTime = performance.now();
    let frameCount = 0;
    const tick = () => {
      const now = performance.now();
      frameCount++;
      if (now - lastTime >= 1000) {
        (window as any).twincity_fps = Math.round((frameCount * 1000) / (now - lastTime));
        frameCount = 0;
        lastTime = now;
      }
      this.fpsFrameHandle = requestAnimationFrame(tick);
    };
    this.fpsFrameHandle = requestAnimationFrame(tick);
  }

  /**
   * Releases everything bound to the current Cesium viewer (item 30). Call it
   * before destroying the viewer. The engine's data stays in memory, so a later
   * setViewer() (e.g. React StrictMode's second mount) re-renders without
   * refetching or leaking a second set of primitives and camera listeners.
   */
  public dispose() {
    this.junctionOverlay.dispose();
    this.roadHighlight.dispose();
    this.junctionHighlight.dispose();
    if (this.simulations.isRunning('traffic')) this.simulations.stopSimulation('traffic');
    this.interactionHandler?.destroy();
    this.interactionHandler = null;
    this.lodController?.dispose();
    this.lodController = null;
    this.removeImageryListener?.();
    this.removeImageryListener = null;

    for (const handle of [this.fpsFrameHandle, this.snapFrameHandle, this.zoneDragFrameHandle]) {
      if (handle !== null) cancelAnimationFrame(handle);
    }
    this.fpsFrameHandle = this.snapFrameHandle = this.zoneDragFrameHandle = null;
    if (this.rebuildTimeout) clearTimeout(this.rebuildTimeout);
    if (this.demandRebuildTimeout) clearTimeout(this.demandRebuildTimeout);
    this.rebuildTimeout = this.demandRebuildTimeout = null;

    this.trafficWorker?.terminate();
    this.trafficWorker = null;

    this.trafficVisualizer.clear();
    this.simMode.dispose();
    this.alignmentView?.clear();
    this.alignmentView = null;
    if (this.alignmentDragFrame !== null) cancelAnimationFrame(this.alignmentDragFrame);
    this.alignmentDragFrame = null;
    renderManagerInstance.clear();

    this.modsCleanup?.();
    this.modsCleanup = null;
    if (this.viewer && !this.viewer.isDestroyed()) {
      [...this.drawMarkers, ...this.areaEntities, ...this.zoneEntities, ...this.gatewayEntities, ...this.editZoneMarkers]
        .forEach(e => this.viewer!.entities.remove(e));
      [this.drawPreviewEntity, this.snapReticleEntity, this.rubberbandEntity, this.gapPreviewEntity, this.guideEntity].forEach(e => e && this.viewer!.entities.remove(e));
    }
    this.gapPreviewEntity = null;
    this.drawMarkers = [];
    this.areaEntities = [];
    this.zoneEntities = [];
    this.gatewayEntities = [];
    this.editZoneMarkers = [];
    this.drawPreviewEntity = this.snapReticleEntity = this.rubberbandEntity = this.guideEntity = null;
    this.draggingPointIdx = this.draggingZonePointIdx = null;
    this.zoneDragBefore = this.zoneDragCoords = null;
    this.viewer = null;
  }

  public setViewer(viewer: Viewer) {
    if (this.viewer && this.viewer !== viewer) this.dispose();
    this.viewer = viewer;
    this.startTrafficWorker();
    this.startFpsMonitor();
    this.trafficVisualizer.setViewer(viewer);
    this.junctionOverlay.setViewer(viewer);
    this.roadHighlight.setViewer(viewer);
    this.junctionHighlight.setViewer(viewer);
    renderManagerInstance.initialize(viewer);
    this.simMode.setViewer(viewer);
    this.alignmentView = new AlignmentEditorView(viewer);

    // Listen for the first frame render
    viewer.scene.postRender.addEventListener(function onPostRender() {
      console.log('[STARTUP] First Cesium render');
      viewer.scene.postRender.removeEventListener(onPostRender);
    });

    this.lodController = new LODController(viewer);
    this.lodController.initCameraListeners();

    this.applyLayerOpacities();
    this.applyBaseLayers();
    void syncOsmMetroRefLayer(this.viewer, this.layers.isVisible('osm_metro_ref'));
    // The base-layer picker swaps imagery layers; keep them in sync with the Satellite layer
    this.removeImageryListener = viewer.imageryLayers.layerAdded.addEventListener(() => this.applyBaseLayers());

    this.setupInteraction();
    if (!this.hasLoadedData) {
      this.hasLoadedData = true;
      this.loadSampleData();
    } else {
      this.queueTrafficRebuild();
    }

    // Initial sync
    renderManagerInstance.reconcile(this.getFilteredObjects());
    this.syncSavedAreasWithCesium();
    this.syncZonesAndGatewaysWithCesium();
  }

  private applyLayerOpacities() {
    const opacities = new Map(this.layers.getAll().map(l => [l.id, l.opacity]));
    renderManagerInstance.setLayerOpacities(opacities, resolveLayerId);
  }

  private terrainEnabled = false;
  private terrainLoading = false;
  private terrainLoadingListeners = new Set<() => void>();

  public isTerrainLoading = (): boolean => this.terrainLoading;
  public onTerrainLoadingChange = (cb: () => void): (() => void) => {
    this.terrainLoadingListeners.add(cb);
    return () => { this.terrainLoadingListeners.delete(cb); };
  };
  private setTerrainLoading(v: boolean) {
    if (this.terrainLoading !== v) {
      this.terrainLoading = v;
      this.terrainLoadingListeners.forEach(cb => cb());
    }
  }

  /** Wires the Satellite and Terrain base layers to the Cesium viewer. */
  private applyBaseLayers() {
    if (!this.viewer) return;
    const viewer = this.viewer;

    const satellite = this.layers.get('satellite');
    if (satellite) {
      for (let i = 0; i < viewer.imageryLayers.length; i++) {
        const layer = viewer.imageryLayers.get(i);
        const tagged = layer as unknown as { __uosEnvOverlay?: boolean; __uosTerrainOverlay?: boolean; isBaseLayer?: () => boolean };
        if (tagged.__uosEnvOverlay || tagged.__uosTerrainOverlay || (typeof tagged.isBaseLayer === 'function' && !tagged.isBaseLayer())) continue;
        layer.show = satellite.visible;
        layer.alpha = satellite.opacity;
      }
    }

    const wantTerrain = this.layers.isVisible('terrain');
    if (wantTerrain === this.terrainEnabled) return;

    if (!wantTerrain) {
      this.terrainEnabled = false;
      this.setTerrainLoading(false);
      this.terrainProvider = null;
      viewer.terrainProvider = new EllipsoidTerrainProvider();
      this.setGround(null);
      return;
    }

    if (!isBrowserOnline()) {
      this.layers.setVisibility('terrain', false);
      (window as any).showToast?.('Offline: 3D satellite terrain is unavailable without an internet connection; city model stays on flat ground.', 'info');
      return;
    }

    if (!cesiumIonToken()) {
      this.layers.setVisibility('terrain', false);
      (window as any).showToast?.('Terrain needs a Cesium ion token: set VITE_CESIUM_ION_TOKEN in frontend/.env and restart.', 'error');
      return;
    }

    this.terrainEnabled = true;
    this.setTerrainLoading(true);
    createWorldTerrainAsync()
      .then(async provider => {
        if (!this.terrainEnabled || !this.viewer) { this.setTerrainLoading(false); return; }
        this.terrainProvider = provider;
        // Sample the ground under the model before showing the terrain, so nothing is drawn buried
        const field = new TerrainHeightField();
        await field.addCells(this.modelCells(), this.groundSampler(provider));
        if (!this.terrainEnabled || !this.viewer) { this.setTerrainLoading(false); return; }
        this.viewer.terrainProvider = provider;
        this.setGround(field);
        this.setTerrainLoading(false);
        (window as any).showToast?.(`Terrain on. Roads, buildings and bridges sit on the sampled ground (${field.cellCount} map cell${field.cellCount === 1 ? '' : 's'}).`, 'info');
      })
      .catch(err => {
        // Fallback: without ground heights the model would be buried under the terrain, so stay on the ellipsoid
        console.warn('[TwinCityEngine] Terrain load failed:', err);
        this.terrainEnabled = false;
        this.setTerrainLoading(false);
        this.terrainProvider = null;
        this.setGround(null);
        if (this.viewer) this.viewer.terrainProvider = new EllipsoidTerrainProvider();
        this.layers.setVisibility('terrain', false);
        (window as any).showToast?.('Could not load terrain heights from Cesium ion, so terrain stays off and the model stays on flat ground. Check the token and your connection.', 'error');
      });
  }

  private terrainProvider: TerrainProvider | null = null;
  private terrainTopUp: Promise<void> | null = null;

  /** Map cells (0.01°) holding any model geometry. */
  private modelCells(): Set<string> {
    const points: number[][] = [];
    for (const o of this.objects.getAll()) {
      const c = (o as { coordinates?: unknown }).coordinates;
      if (!Array.isArray(c) || !c.length) continue;
      if (typeof c[0] === 'number') points.push(c as number[]);
      else for (const p of c as number[][]) if (Array.isArray(p)) points.push(p);
    }
    return cellsFor(points);
  }

  /** Terrain heights from the provider, in batches so a big import does not stall one request. */
  private groundSampler(provider: TerrainProvider): GroundSampler {
    return async points => {
      const out: (number | undefined)[] = [];
      const BATCH = 5000;
      for (let i = 0; i < points.length; i += BATCH) {
        const carto = points.slice(i, i + BATCH).map(p => Cartographic.fromDegrees(p.lng, p.lat));
        const sampled = await sampleTerrainMostDetailed(provider, carto);
        for (const c of sampled) out.push(c.height);
      }
      return out;
    };
  }

  /** New ground: every mesh is regenerated on it. */
  private setGround(field: TerrainHeightField | null) {
    setGroundField(field);
    renderManagerInstance.clear();
    renderManagerInstance.reconcile(this.getFilteredObjects());
    this.syncZonesAndGatewaysWithCesium();
    this.simMode.networkChanged();
    this.viewer?.scene.requestRender();
  }

  /** Geometry imported while terrain is on: sample the cells it added, then redraw on them. */
  private topUpTerrain() {
    const provider = this.terrainProvider, field = getGroundField();
    if (!this.terrainEnabled || !provider || !field || this.terrainTopUp) return;
    const missing = [...this.modelCells()].filter(k => !field.has(k));
    if (!missing.length) return;
    this.terrainTopUp = field.addCells(missing, this.groundSampler(provider))
      .then(added => { if (added && getGroundField() === field) this.setGround(field); })
      .catch(err => console.warn('[TwinCityEngine] Terrain top-up failed; new geometry uses the median ground height:', err))
      .finally(() => { this.terrainTopUp = null; });
  }

  public getPrimitivesCount(): number {
    return this.viewer ? this.viewer.scene.primitives.length : 0;
  }

  /**
   * The ground point under a screen position, in model coordinates ([lng, lat, 0]: model heights never include the
   * ground, and every drawing tool draws on it). Without terrain the scene's ground is the ellipsoid, so the ray is
   * intersected with it exactly: globe.pick hits the rendered tile mesh instead, whose coarse tiles sit up to kilometres
   * below the ellipsoid (a road drawn from 3 km up was stored at -3075 m and never snapped), and which is not rendered
   * at all while the base imagery fails to load (every click then did nothing). With terrain on, the terrain mesh is
   * picked, falling back to the ellipsoid.
   */
  /** Camera metres per screen pixel at a ground point (for pixel snap tolerances). */
  private metresPerPixelAt(p: readonly number[]): number {
    if (!this.viewer) return 1;
    const cam = this.viewer.camera;
    const dist = Cartesian3.distance(cam.positionWC, scenePoint(p[0], p[1], p[2] || 0));
    const fovy = (cam.frustum as PerspectiveFrustum).fovy ?? 0;
    const h = this.viewer.scene.canvas.clientHeight || 800;
    if (!(fovy > 0) || !(dist > 0)) return Math.max(0.01, cam.positionCartographic.height / 1000);
    return (2 * dist * Math.tan(fovy / 2)) / h;
  }

  public pickGround(position: Cartesian2): [number, number, number] | null {
    if (!this.viewer) return null;
    const scene = this.viewer.scene;
    let cart: Cartesian3 | undefined;
    if (this.terrainEnabled) {
      const ray = this.viewer.camera.getPickRay(position);
      cart = ray ? scene.globe.pick(ray, scene) : undefined;
    }
    cart ??= this.viewer.camera.pickEllipsoid(position, scene.globe.ellipsoid);
    if (!cart) return null;
    const c = Cartographic.fromCartesian(cart);
    return [CesiumMath.toDegrees(c.longitude), CesiumMath.toDegrees(c.latitude), 0];
  }

  private setupInteraction() {
    if (!this.viewer) return;

    const handler = new ScreenSpaceEventHandler(this.viewer.scene.canvas);
    this.interactionHandler = handler;
    // Cesium calls the action registered for the modifier held (one of none / Shift / Ctrl / Alt) and does not pass the
    // keys on: each action below is registered for every modifier, and the keys are read from the DOM here.
    const MODS = [undefined, KeyboardEventModifier.SHIFT, KeyboardEventModifier.CTRL, KeyboardEventModifier.ALT];
    const on = (fn: (e: any) => void, type: ScreenSpaceEventType) => MODS.forEach(m => handler.setInputAction(fn, type, m));
    const readMods = (e: { shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean }) => {
      const next = { shift: e.shiftKey, alt: e.altKey, ctrl: e.ctrlKey || e.metaKey };
      if (next.shift === this.mods.shift && next.alt === this.mods.alt && next.ctrl === this.mods.ctrl) return;
      this.mods = next;
      this.editing.setAngleSnap(next.shift ? (next.alt ? 'relative' : 'absolute') : 'none');
      if (this.editing.isAlignableDrawing() && this.pendingSnapPoint) this.updateSnapPreview(...this.pendingSnapPoint);
    };
    const canvas = this.viewer.scene.canvas;
    canvas.addEventListener('pointermove', readMods, { capture: true });
    canvas.addEventListener('pointerdown', readMods, { capture: true });
    const onBlur = () => readMods({ shiftKey: false, altKey: false, ctrlKey: false, metaKey: false });
    window.addEventListener('keydown', readMods, { capture: true });
    window.addEventListener('keyup', readMods, { capture: true });
    window.addEventListener('blur', onBlur);
    // Esc during a shape drag puts the shape back (before the global shortcuts clear the selection)
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !this.alignmentEditor.isDragging()) return;
      this.alignmentEditor.cancelDrag();
      if (this.viewer) this.viewer.scene.screenSpaceCameraController.enableInputs = true;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener('keydown', onEsc, { capture: true });
    this.modsCleanup = () => {
      window.removeEventListener('keydown', onEsc, { capture: true });
      window.removeEventListener('keydown', readMods, { capture: true });
      window.removeEventListener('keyup', readMods, { capture: true });
      window.removeEventListener('blur', onBlur);
    };

    // 1. LEFT_DOWN: Click vertex marker to start drag shift
    const onLeftDown = (click: { position: Cartesian2 }) => {
      if (!this.viewer) return;
      const pickedObject = this.viewer.scene.pick(click.position);
      if (defined(pickedObject) && pickedObject.id && typeof pickedObject.id.id === 'string') {
        const idStr = pickedObject.id.id;
        // Shape editor grip (PI / midpoint / radius / end) of the selected line object
        if (idStr.startsWith(HANDLE_PREFIX) && this.alignmentEditor.pointerDown(idStr, this.pickGround(click.position))) {
          this.viewer.scene.screenSpaceCameraController.enableInputs = false;
          return;
        }
        if (idStr.startsWith('draw_point_') || idStr.startsWith('draw_pi_')) {
          this.draggingPointIdx = parseInt(idStr.split('_')[2]);
          this.viewer.scene.screenSpaceCameraController.enableRotate = false;
          return;
        }
        // A boundary edge's midpoint handle: dragging it adds a vertex there
        if (idStr.startsWith('draw_mid_')) {
          const i = parseInt(idStr.split('_')[2]);
          const pts = this.editing.getDrawingPoints();
          const a = pts[i], b = pts[(i + 1) % pts.length];
          if (a && b) {
            this.editing.insertDrawingPoint(i + 1, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, ((a[2] || 0) + (b[2] || 0)) / 2]);
            this.draggingPointIdx = i + 1;
            this.viewer.scene.screenSpaceCameraController.enableRotate = false;
          }
          return;
        }
        if (idStr.startsWith('edit_zone_point_')) {
          const parts = idStr.split('_');
          this.draggingZonePointIdx = parseInt(parts[parts.length - 1]);
          this.viewer.scene.screenSpaceCameraController.enableRotate = false;
          return;
        }
      }
    };
    on(onLeftDown, ScreenSpaceEventType.LEFT_DOWN);

    // 2. MOUSE_MOVE: Shifting the coordinates of the dragged marker OR updating magnetic snap & rubberband
    const onMouseMove = (movement: { endPosition: Cartesian2 }) => {
      if (!this.viewer) return;

      const ground = this.pickGround(movement.endPosition);
      if (!ground) return;
      const [lng, lat, alt] = ground;
      // Snap tolerances are in screen pixels: metres per pixel at the cursor, from the camera distance and field of view
      if (this.editing.getMode() !== 'select') this.editing.setMetresPerPixel(this.metresPerPixelAt(ground));

      if (this.alignmentEditor.isDragging()) {
        // Preview at most once per frame; nothing is written until release
        const shift = this.mods.shift;
        if (this.alignmentDragFrame === null) {
          this.alignmentDragFrame = requestAnimationFrame(() => {
            this.alignmentDragFrame = null;
            this.alignmentEditor.pointerMove(lng, lat, { shift });
          });
        }
        return;
      }

      if (this.draggingPointIdx !== null || this.draggingZonePointIdx !== null) {
        if (this.draggingPointIdx !== null) {
          const drawingPts = this.editing.getDrawingPoints();
          if (drawingPts[this.draggingPointIdx]) {
            drawingPts[this.draggingPointIdx] = [lng, lat, alt];
            this.editing.notify();
          }
        } else if (this.draggingZonePointIdx !== null) {
          const selectedId = this.selection.getSelection()[0];
          const selectedObj = selectedId ? this.objects.getById(selectedId) : null;
          if (selectedObj && selectedObj.type === 'zone') {
            this.zoneDragBefore ??= selectedObj;
            const newCoords = [...(this.zoneDragCoords ?? selectedObj.coordinates)] as [number, number, number][];
            newCoords[this.draggingZonePointIdx] = [lng, lat, alt];

            // If it's the start point, also update the end point to close the ring
            if (this.draggingZonePointIdx === 0) {
              newCoords[newCoords.length - 1] = [lng, lat, alt];
            } else if (this.draggingZonePointIdx === newCoords.length - 1) {
              newCoords[0] = [lng, lat, alt];
            }

            // Preview at most once per frame, without a backend write
            this.zoneDragCoords = newCoords;
            if (this.zoneDragFrameHandle === null) {
              this.zoneDragFrameHandle = requestAnimationFrame(() => {
                this.zoneDragFrameHandle = null;
                if (this.zoneDragCoords && this.zoneDragBefore) {
                  this.objects.update(this.zoneDragBefore.id, { coordinates: this.zoneDragCoords }, true);
                }
              });
            }
          }
        }
        return;
      }

      // Drawing mode: Magnetic Snapping & Rubberband Preview (at most once per frame)
      const editMode = this.editing.getMode();
      if (editMode !== 'select') {
        this.pendingSnapPoint = [lng, lat, alt];
        if (this.snapFrameHandle === null) {
          this.snapFrameHandle = requestAnimationFrame(() => {
            this.snapFrameHandle = null;
            const pt = this.pendingSnapPoint;
            if (pt && this.editing.getMode() !== 'select') this.updateSnapPreview(pt[0], pt[1], pt[2]);
          });
        }
      } else {
        this.clearSnapPreview();
      }
    };
    on(onMouseMove, ScreenSpaceEventType.MOUSE_MOVE);

    // 3. LEFT_UP: Release drag action
    on(() => {
      if (this.alignmentEditor.isDragging()) {
        if (this.alignmentDragFrame !== null) { cancelAnimationFrame(this.alignmentDragFrame); this.alignmentDragFrame = null; }
        this.alignmentEditor.pointerUp();
        if (this.viewer) this.viewer.scene.screenSpaceCameraController.enableInputs = true;
        return;
      }
      if (this.draggingPointIdx !== null || this.draggingZonePointIdx !== null) {
        this.draggingPointIdx = null;
        this.draggingZonePointIdx = null;
        this.commitZoneDrag();
        if (this.viewer) {
          this.viewer.scene.screenSpaceCameraController.enableRotate = true;
        }
      }
    }, ScreenSpaceEventType.LEFT_UP);

    // 4. LEFT_CLICK: Place point, select area/object, click vertex to delete
    const onLeftClick = (click: { position: Cartesian2 }) => {
      if (!this.viewer) return;

      if (this.simMode.isActive()) {
        // Shift+click: add or remove a road from the study area in Simulation mode
        this.handleSimulationClick(click.position, this.mods.shift);
        return;
      }

      const pickedObject = this.viewer.scene.pick(click.position);

      // Draw mode path
      const ground = this.pickGround(click.position);

      if (ground) {
        const [lng, lat, alt] = ground;

        const editMode = this.editing.getMode();
        const pickedId = defined(pickedObject) && typeof pickedObject.id?.id === 'string' ? pickedObject.id.id as string : '';
        // Clicking a boundary handle (to drag it) does not add a point on top of it
        if (editMode === 'import_osm' && (pickedId.startsWith('draw_point_') || pickedId.startsWith('draw_mid_'))) return;
        // A placed PI's handle (drag it to move, right-click to remove) does not add a point on top of it
        if (pickedId.startsWith('draw_pi_')) return;
        // A shape-editor grip is dragged, not clicked: it neither adds a point nor clears the selection
        if (pickedId.startsWith(HANDLE_PREFIX)) return;
        if (editMode !== 'select') {
          // Ctrl+click: a sharp corner (no curve) at this point
          this.editing.addDrawingPoint([lng, lat, alt], { sharp: this.mods.ctrl });
          if (this.editing.isSingleClickMode(editMode)) {
            try {
              this.editing.finalizeDrawing(this.scenarios.getActiveScenarioId());
              this.reportPlacement(editMode);
            } catch (err: any) {
              // Single-click tools have nothing to continue — reset for the next attempt
              this.editing.clearDrawing();
              (window as any).showToast?.(err.message || "Failed to place object.", "error");
            }
          }
          this.clearSnapPreview();
          return;
        }
      }

      // Selection mode path. A saved study area is a large polygon over the roads inside it: when it is on top, an
      // object under it wins (clicking a road inside an area used to select the area instead).
      let picked = pickedObject;
      const topId = defined(pickedObject) ? (pickedObject.id?.id ?? pickedObject.id) : undefined;
      // The read-only "Existing metro (OSM, reference)" lines run above the roads they follow: a click on one goes to
      // the city object under it, or clears the selection (review D3)
      const passThrough = typeof topId === 'string' && (this.editing.getSavedAreas().some(a => a.id === topId) || isOsmMetroRefId(topId));
      if (passThrough) {
        const under = this.viewer.scene.drillPick(click.position, 8).find((p: any) => {
          const id = p?.id?.id ?? p?.id;
          return typeof id === 'string' && id !== topId && !!this.objects.getById(id.startsWith('junction_edit_') ? id.slice('junction_edit_'.length) : id);
        });
        if (under) picked = under;
      }
      // Underground: secondary pieces of an underground object carry 'ug:<objectId>:<part>' ids, and the buried
      // network usually lies under buildings and roads. A click there selects the underground object (metro, tunnel,
      // utility) under the cursor, not the building on top; an existing record shows what it is.
      if (undergroundView.isActive()) {
        const resolve = (p: any): string | null => {
          const raw = p?.id?.id ?? p?.id;
          if (typeof raw !== 'string') return null;
          if (raw.startsWith('ug:')) return raw.slice(3, raw.lastIndexOf(':') > 2 ? raw.lastIndexOf(':') : undefined);
          return raw;
        };
        const UG = new Set(['metro_line', 'metro_station', 'utility', 'underground_alignment']);
        const hits = this.viewer.scene.drillPick(click.position, 12);
        const ug = hits.find((p: any) => { const id = resolve(p); const o = id ? this.objects.getById(id) : undefined; return !!o && UG.has(o.type); });
        if (ug) {
          this.selection.selectSingle(resolve(ug));
          return;
        }
        const rec = hits.find((p: any) => typeof (p?.id?.id ?? p?.id) === 'string' && String(p.id.id ?? p.id).startsWith('rec:'));
        if (rec) {
          this.selection.selectSingle(null);
          (window as any).showToast?.(`${rec.id.name || 'Existing record'} — existing record (not editable). Details: "Already recorded here" → List the records.`, 'info');
          return;
        }
      }
      if (defined(picked) && picked.id) {
        const pickedObject = picked;
        const rawId = pickedObject.id.id || pickedObject.id;
        const entityId0 = typeof rawId === 'string' && rawId.startsWith('junction_edit_') ? rawId.slice('junction_edit_'.length) : rawId;
        // A street element's extra placeholder parts ("se_x#2") select the element
        const entityId = typeof entityId0 === 'string' && entityId0.startsWith('se_') ? entityId0.split('#')[0] : entityId0;

        if (typeof entityId === 'string' && (entityId.startsWith('debug_node_') || entityId.startsWith('debug_edge_'))) {
          this.selection.selectSingle(entityId);
          return;
        }

        const obj = this.objects.getById(entityId);
        if (obj) {
          // View mode is about what the user built; the imported map is background
          if (!this.isPlanningMode && !isUserBuilt(obj) && !isSampleObject(obj)) {
            this.selection.selectSingle(null);
            if (!this.viewModeHintShown) {
              this.viewModeHintShown = true;
              (window as any).showToast?.('That is part of the imported map. View shows details of what you built; use Simulate to study traffic on any road.', 'info');
            }
            return;
          }
          this.selection.selectSingle(entityId);
          return;
        }
        const savedArea = this.isPlanningMode && this.editing.getSavedAreas().find(a => a.id === entityId);
        if (savedArea) {
          this.selection.selectSingle(entityId);
          return;
        }
      }

      // Clicked void - clear selection
      this.selection.selectSingle(null);
    };
    on(onLeftClick, ScreenSpaceEventType.LEFT_CLICK);

    // Double click to finalize drawing
    on(() => {
      const editMode = this.editing.getMode();
      // A study-area outline finishes on double-click too (the Study area panel then loads its data)
      if (editMode === 'import_osm') { this.editing.completeAreaDrawing(); return; }
      if (editMode !== 'select' && !this.editing.isSingleClickMode(editMode)) {
        try {
          this.editing.finalizeDrawing(this.scenarios.getActiveScenarioId());
          this.clearSnapPreview();
          this.reportUncertainCrossings();
        } catch (err: any) {
          (window as any).showToast?.(err.message || "Failed to finalize drawing.", "error");
        }
      }
    }, ScreenSpaceEventType.LEFT_DOUBLE_CLICK);

    // Right-click a placed vertex marker to remove it
    on((click: { position: Cartesian2 }) => {
      if (!this.viewer) return;
      const pickedObject = this.viewer.scene.pick(click.position);
      if (defined(pickedObject) && pickedObject.id && typeof pickedObject.id.id === 'string') {
        const idStr: string = pickedObject.id.id;
        if (idStr.startsWith('draw_point_') || idStr.startsWith('draw_pi_')) {
          this.editing.removeDrawingPoint(parseInt(idStr.split('_')[2]));
        } else if (idStr.startsWith(HANDLE_PREFIX)) {
          // Shape editor: delete / sharp corner / curve menu at the cursor
          const r = this.viewer.scene.canvas.getBoundingClientRect();
          this.alignmentEditor.openMenu(idStr, r.left + click.position.x, r.top + click.position.y);
        }
      }
    }, ScreenSpaceEventType.RIGHT_CLICK);
  }


  /**
   * Simulation-mode click: pick the road under the cursor, or the nearest one
   * around the clicked point (roads are thin when seen from high up).
   */
  private handleSimulationClick(position: Cartesian2, additive: boolean) {
    if (!this.viewer) return;
    if (!additive && this.simMode.getState().traffic.status !== 'idle') {
      const ray = this.viewer.camera.getPickRay(position);
      const at = this.viewer.scene.pickPositionSupported ? this.viewer.scene.pickPosition(position) : undefined;
      const ground = at ?? (ray ? this.viewer.scene.globe.pick(ray, this.viewer.scene) : undefined);
      if (ground) {
        const c = Cartographic.fromCartesian(ground);
        const tolerance = Math.min(10, Math.max(2, this.viewer.camera.positionCartographic.height * 0.004));
        const vehicle = this.simMode.pickVehicleAt(CesiumMath.toDegrees(c.longitude), CesiumMath.toDegrees(c.latitude), tolerance);
        if (vehicle) { this.simMode.selectVehicle(vehicle.id); return; }
      }
    }
    const picked = this.viewer.scene.pick(position);
    const pickedId = defined(picked) && picked.id ? (picked.id.id || picked.id) : null;
    // A direction arrow of the selected road: highlight that direction (and its row in the panel)
    const arrowDirection = directionOfArrowId(pickedId);
    if (arrowDirection !== null && !additive) { this.simMode.pinDirection(arrowDirection); return; }
    const pickedObj = typeof pickedId === 'string' ? this.objects.getById(pickedId) : undefined;
    let roadId = pickedObj && isDrivable(pickedObj) ? pickedObj.id : null;

    if (!roadId) {
      const ray = this.viewer.camera.getPickRay(position);
      const ground = ray ? this.viewer.scene.globe.pick(ray, this.viewer.scene) : undefined;
      if (ground) {
        const c = Cartographic.fromCartesian(ground);
        const height = this.viewer.camera.positionCartographic.height;
        // A clicked building or gateway snaps to the road serving it, further away than a near-miss click
        const tolerance = pickedObj ? 250 : Math.min(150, Math.max(15, height * 0.03));
        roadId = this.simMode.pickRoadAt(CesiumMath.toDegrees(c.longitude), CesiumMath.toDegrees(c.latitude), tolerance);
      }
    }

    if (roadId) {
      this.simMode.selectRoad(roadId, additive);
    } else if (!additive) {
      (window as any).showToast?.('No road there. Click a road, flyover or bridge to start a study area.', 'info');
    }
  }

  public isSimulationModeActive(): boolean {
    return this.simMode.isActive();
  }

  /** Enters Simulation mode. The road network is read-only until it is left. */
  public enterSimulationMode(): void {
    if (this.simMode.isActive()) return;
    this.clearSnapPreview();
    this.isPlanningMode = false;
    this.selection.clearSelection();
    this.editing.setLocked(true);
    this.history.setLocked(true);
    this.simMode.enter();
    this.syncZonesAndGatewaysWithCesium();
    this.emitMode();
  }

  public exitSimulationMode(): void {
    if (!this.simMode.isActive()) return;
    this.editing.setLocked(false);
    this.history.setLocked(false);
    this.simMode.exit();
    this.emitMode();
  }

  public getAppMode(): AppMode {
    return this.simMode.isActive() ? 'simulate' : this.isPlanningMode ? 'build' : 'view';
  }

  public setAppMode(mode: AppMode): void {
    if (mode === this.getAppMode()) return;
    this.roadHighlight.clear();
    this.closeImportedJunction();
    if (mode === 'simulate') {
      this.enterSimulationMode();
      return;
    }
    this.exitSimulationMode();
    this.setPlanningModeActive(mode === 'build');
  }

  /** For React's useSyncExternalStore. */
  public subscribeAppMode = (callback: () => void) => {
    this.modeListeners.add(callback);
    return () => {
      this.modeListeners.delete(callback);
    };
  };

  /** The shape editor follows a single selected line object in Build mode with the Select tool. */
  private syncAlignmentEditor() {
    const sel = this.selection.getSelection();
    const id = this.isPlanningMode && !this.simMode.isActive() && this.editing.getMode() === 'select' && sel.length === 1 ? sel[0] : null;
    if (id !== this.alignmentEditor.getObjectId()) this.alignmentEditor.setTarget(id);
  }

  private emitMode() {
    this.syncAlignmentEditor();
    this.modeListeners.forEach(cb => cb());
  }

  /** Switches to Simulate and studies this road. */
  public simulateRoad(roadId: string): void {
    this.enterSimulationMode();
    this.simMode.selectRoad(roadId, false);
  }

  /** What a road or flyover joins at its ends and along it, and what it passes over. */
  public getRoadConnections(roadId: string): RoadConnections | null {
    const road = this.objects.getById(roadId);
    if (!road || !isDrivable(road)) return null;
    return roadConnections(road, this.getScenarioObjects().filter(isDrivable));
  }

  /** Moves the camera to show an object. */
  public flyToObject(id: string): void {
    const obj = this.objects.getById(id);
    if (!obj || !this.viewer) return;
    const coords = (Array.isArray(obj.coordinates[0]) ? obj.coordinates : [obj.coordinates]) as number[][];
    this.simMode.flyToBounds(boundsOf(coords));
  }

  /** Moves the camera to show several objects together (e.g. every piece of a named road). */
  public flyToObjects(ids: readonly string[]): void {
    if (!this.viewer) return;
    const coords: number[][] = [];
    for (const id of ids) {
      const obj = this.objects.getById(id);
      if (!obj) continue;
      coords.push(...((Array.isArray(obj.coordinates[0]) ? obj.coordinates : [obj.coordinates]) as number[][]));
    }
    if (coords.length) this.simMode.flyToBounds(boundsOf(coords));
  }

  /** Objects in the active scenario, whatever their layer visibility. */
  private getScenarioObjects(): CityObject[] {
    return filterObjectsForScenario(this.objects.getAll(), this.scenarios.getActiveScenarioId());
  }

  /** Ends of this road that stop just short of another road in the active scenario. */
  public findRoadGaps(roadId: string): RoadEndGap[] {
    const road = this.objects.getById(roadId);
    return road ? findRoadEndGaps(road, this.getScenarioObjects()) : [];
  }

  /** Joins a road end across its gap (Build mode only; one undo step). */
  public connectRoadGap(gap: RoadEndGap): void {
    if (!this.isPlanningMode) throw new Error('Switch to Build mode to edit roads.');
    this.editing.connectRoadEnd(gap, this.getScenarioObjects());
    this.previewRoadGap(null);
  }

  /**
   * Removes imported OSM roads vehicles cannot use, matching the importer's
   * rules (Build mode only; one undo step).
   */
  public removeNonDrivableOsmRoads(): NonDrivableRoad[] {
    if (!this.isPlanningMode) throw new Error('Switch to Build mode to edit roads.');
    return this.editing.removeNonDrivableOsmRoads();
  }

  /** Shows, or with null hides, the link a Connect would add. */
  public previewRoadGap(gap: RoadEndGap | null): void {
    if (!this.viewer) return;
    if (this.gapPreviewEntity) {
      this.viewer.entities.remove(this.gapPreviewEntity);
      this.gapPreviewEntity = null;
    }
    mapLegend.set('road-gap', gap ? { title: 'Connect preview', order: LEGEND_ORDER.design, items: [{ id: 'gap', label: 'Link Connect would add', detail: 'from the road end to the join point', swatch: { kind: 'dash', color: '#34d399' } }] } : null);
    if (!gap) return;
    const lift = (p: [number, number, number]) => scenePoint(p[0], p[1], (p[2] || 0) + 1.5);
    this.gapPreviewEntity = this.viewer.entities.add({
      position: lift(gap.joinPoint),
      point: { pixelSize: 10, color: Color.fromCssColorString('#34d399'), outlineColor: Color.WHITE, outlineWidth: 2, disableDepthTestDistance: Number.POSITIVE_INFINITY },
      polyline: {
        positions: [lift(gap.endPoint), lift(gap.joinPoint)],
        width: 4,
        material: new PolylineDashMaterialProperty({ color: Color.fromCssColorString('#34d399'), dashLength: 10 }),
        depthFailMaterial: new PolylineDashMaterialProperty({ color: Color.fromCssColorString('#34d399').withAlpha(0.6), dashLength: 10 }),
      },
    });
  }

  /**
   * Highlights whole roads on the map (the ways a lane edit will change, or the
   * stretch that sets a direction's capacity); null or [] clears it. Only
   * clears when `kind` is given and another kind is on show.
   */
  public highlightRoads(roadIds: readonly string[] | null, kind: RoadHighlightKind = 'lane-scope'): void {
    if (!roadIds?.length) {
      const on = this.roadHighlight.shown();
      if (!on || on.kind === kind) this.roadHighlight.clear();
      return;
    }
    const roads = roadIds.map(id => this.objects.getById(id)).filter((o): o is NonNullable<typeof o> => !!o && 'coordinates' in o && Array.isArray((o as { coordinates?: unknown }).coordinates))
      .map(o => ({ id: o.id, coordinates: (o as { coordinates: [number, number, number][] }).coordinates }));
    this.roadHighlight.show(kind, roads);
  }

  /** The road highlight on show (road ids, kind, colour), or null. */
  public getRoadHighlight() {
    return this.roadHighlight.shown();
  }

  // ── Imported junctions as a whole (docs/OVERHAUL.md §23) ─────────────────

  public onJunctionChange(cb: () => void): () => void {
    this.junctionListeners.add(cb);
    return () => { this.junctionListeners.delete(cb); };
  }
  private emitJunction() { this.junctionListeners.forEach(cb => cb()); }

  /** Mapped signals for grouping: those the simulation loaded, else from the signal source near the point (null if unavailable in time). */
  private async signalsNear(at: readonly number[]): Promise<[number, number][] | undefined> {
    // The study area's signals cover only its own bounds: a junction near or past its edge took no
    // signal there, so it grouped as unsignalised, under another id, and opened as Priority (§26)
    const loaded = this.simMode.mappedSignalPoints(), b = this.simMode.getState().area?.bounds;
    if (loaded?.length && b && boundsCover(b, at, LOCAL_SIGNAL_MARGIN_M)) return loaded as [number, number][];
    if (!this.signalSource) return loaded?.length ? loaded as [number, number][] : undefined;
    const d = 0.004;
    try {
      const pts = await Promise.race([
        this.signalSource.signalsIn({ minLng: at[0] - d, maxLng: at[0] + d, minLat: at[1] - d, maxLat: at[1] + d }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000)),
      ]);
      return pts as [number, number][];
    } catch { return loaded?.length ? loaded as [number, number][] : undefined; }
  }

  private buildObjects() {
    return filterObjectsForScenario(this.objects.getAll(), this.scenarios.getActiveScenarioId()).filter(o => !isSampleObject(o));
  }

  /** The logical junction a road belongs to (a piece inside it, or a short piece next to it), for Build's "Select junction" offer. */
  public async importedJunctionOfRoad(roadId: string): Promise<LogicalJunction | null> {
    const road = this.objects.getById(roadId);
    if (!road || !isDrivable(road)) return null;
    const cs = road.coordinates;
    const hit = junctionOfRoad(this.buildObjects(), road, await this.signalsNear(cs[Math.floor(cs.length / 2)]));
    return hit?.junction ?? null;
  }

  /** Opens the junction at a point in Build's junction editor (whole junction selected, previewed, camera on it). Returns it, or null. */
  public async openImportedJunctionAt(at: readonly number[], fly = true): Promise<LogicalJunction | null> {
    const hit = junctionAt(this.buildObjects(), at, await this.signalsNear(at));
    if (!hit) return null;
    this.openJunction = hit;
    this.selection.selectSingle(`ljunction:${hit.junction.id}`);
    this.previewImportedJunction();
    if (fly) {
      // Frame everything the preview draws (members, internal pieces, arm stubs), not just the centre
      const d = this.junctionDrawPaths(hit);
      const f = junctionFrame([...hit.junction.nodeIds.map(id => hit.local.network.nodes.get(id)?.coordinates ?? []), ...[...d.approaches, ...d.exits, ...d.internal].flatMap(x => x.path)]);
      this.simMode.flyToSphere(f.centre, f.radiusM, f.rangeM);
    }
    this.emitJunction();
    return hit.junction;
  }

  /** Opens the junction a road belongs to. */
  public async openImportedJunctionOfRoad(roadId: string, fly = false): Promise<LogicalJunction | null> {
    const j = await this.importedJunctionOfRoad(roadId);
    return j ? this.openImportedJunctionAt(j.centre, fly) : null;
  }

  /** Junctions where a drawn road joins existing roads at its start/end, with the control the simulation will use. */
  public async junctionsAtRoadEnds(roadId: string): Promise<{ end: 'start' | 'end'; junction: LogicalJunction; controlLabel: string }[]> {
    const road = this.objects.getById(roadId);
    if (!road || !isDrivable(road) || road.coordinates.length < 2) return [];
    const objs = this.buildObjects();
    const roundabouts = objs.filter(o => o.type === 'street_element' && (o as any).kind === 'roundabout');
    const out: { end: 'start' | 'end'; junction: LogicalJunction; controlLabel: string }[] = [];
    const seen = new Set<string>();
    const endpoints: ['start' | 'end', readonly number[]][] = [
      ['start', road.coordinates[0]],
      ['end', road.coordinates[road.coordinates.length - 1]],
    ];
    for (const [end, pt] of endpoints) {
      const hit = junctionAt(objs, pt, await this.signalsNear(pt));
      if (!hit || seen.has(hit.junction.id)) continue;
      seen.add(hit.junction.id);
      const applied = this.getImportedJunctionEdit(hit.junction.id);
      const hasRoundabout = roundabouts.some(rb => {
        const c = rb.coordinates as unknown as readonly number[];
        if (!Array.isArray(c) || c.length < 2 || typeof c[0] !== 'number') return false;
        const kx = 111320 * Math.cos((hit.junction.centre[1] * Math.PI) / 180);
        return Math.hypot((c[0] - hit.junction.centre[0]) * kx, (c[1] - hit.junction.centre[1]) * 111320) <= 35;
      });
      const controlLabel = applied
        ? applied.control === 'signal'
          ? 'Signal (custom)'
          : applied.control === 'priority'
            ? 'Priority (custom)'
            : 'Uncontrolled (custom)'
        : hasRoundabout
          ? 'Roundabout'
          : hit.junction.signalised
            ? 'Mapped signal'
            // The rule the area assignment of the active supply model uses (junctionControlLabel.ts, review D2)
            : estimatedJunctionControlLabel(hit.junction, id => hit.local.roads.get(id), this.simMode.supplyModel,
              this.simMode.useSyntheticDemand && !!SYNTHETIC_PARAMS.signalWarrant);
      out.push({ end, junction: hit.junction, controlLabel });
    }
    return out;
  }

  public getOpenImportedJunction(): { junction: LogicalJunction; local: LocalJunctions } | null {
    return this.openJunction;
  }

  public closeImportedJunction() {
    if (!this.openJunction) return;
    this.openJunction = null;
    this.junctionHighlight.clear();
    if (this.selection.getSelection()[0]?.startsWith('ljunction:')) this.selection.clearSelection();
    this.emitJunction();
  }

  /** Shows every approach (arrow in), exit (arrow out) and internal piece of the open junction; `focus` arms drawn emphasised. */
  public previewImportedJunction(focusArmIds: readonly string[] = []) {
    const open = this.openJunction;
    if (!open) { this.junctionHighlight.clear(); return; }
    this.junctionHighlight.show({ junctionId: open.junction.id, ...this.junctionDrawPaths(open), focusArmIds });
  }

  /** What the junction preview draws: approach and exit stubs (ARM_DRAW_M) and the internal pieces. */
  private junctionDrawPaths(open: { junction: LogicalJunction; local: LocalJunctions }) {
    const { junction: j, local } = open;
    const path = (edgeId: string) => local.network.edges.get(edgeId)?.coordinates ?? [];
    return {
      approaches: j.approaches.flatMap(a => a.edgeIds.map(id => ({ id: a.id, path: cutPath(path(id), ARM_DRAW_M, true) }))),
      exits: j.exits.flatMap(a => a.edgeIds.map(id => ({ id: a.id, path: cutPath(path(id), ARM_DRAW_M, false) }))),
      internal: j.internalEdgeIds.map(id => ({ id, path: path(id) })),
    };
  }

  /** The junction preview on show (ids), for tests and the browser check. */
  public getJunctionHighlight() {
    return this.junctionHighlight.shown();
  }

  /** The edit in force for an imported junction in the active scenario, or null. */
  public getImportedJunctionEdit(junctionId: string): JunctionEditSpec | null {
    return junctionEditOf(this.objects, junctionId, this.scenarios.getActiveScenarioId())?.importedJunction ?? null;
  }

  /** Applies a whole-junction edit (one Undo step); the network changes, so Simulate re-runs. */
  public applyImportedJunctionEdit(spec: JunctionEditSpec) {
    const open = this.openJunction;
    const centre = open?.junction.id === spec.junctionId ? open.junction.centre : [0, 0];
    applyJunctionEdit(this.objects, this.history, spec, this.scenarios.getActiveScenarioId(), centre);
    this.emitJunction();
  }

  /**
   * Junction control brush (streetDesign/junctionTool.ts): sets the control of the imported junction at a point in one
   * click (one Undo step, the same edit as the junction editor) and keeps its IRC:35 markings as data.
   */
  public async brushJunctionAt(at: readonly number[], brush: JunctionBrush): Promise<boolean> {
    const hit = junctionAt(this.buildObjects(), at, await this.signalsNear(at));
    if (!hit) { (window as any).showToast?.('No junction where three or more roads meet within 40 m of the click.', 'error'); return false; }
    const spec = brushSpec(hit.junction, this.getImportedJunctionEdit(hit.junction.id), brush);
    const problems = validateEdit(spec);
    if (problems.length) { (window as any).showToast?.(problems.join(' '), 'error'); return false; }
    const edited = applyJunctionEdit(this.objects, this.history, spec, this.scenarios.getActiveScenarioId(), hit.junction.centre);
    this.junctionMarkingsById.set(hit.junction.id, junctionMarkings(hit.junction, hit.local.network, hit.local.roads, spec));
    this.emitJunction();
    this.syncZonesAndGatewaysWithCesium();
    const settled = await this.objects.whenSaveSettled(edited.id);
    if (!settled) return false;
    (window as any).showToast?.(`${hit.junction.label}: ${BRUSH_LABEL[brush]}. Simulate re-runs the analysis; Ctrl+Z to undo.`, 'info');
    return true;
  }

  /** The active alternative's objects (no samples), for the street design checks. */
  public streetDesignObjects(): CityObject[] {
    return this.buildObjects();
  }

  /** IRC:35 markings (stop / give-way lines, zebras, arrows) of a junction as the control in force sets them, or null when not computed. */
  public junctionMarkingsOf(junctionId: string): MarkingsResult | null {
    const open = this.openJunction;
    const spec = this.getImportedJunctionEdit(junctionId);
    if (open && open.junction.id === junctionId && spec) {
      const m = junctionMarkings(open.junction, open.local.network, open.local.roads, spec);
      this.junctionMarkingsById.set(junctionId, m);
      return m;
    }
    return this.junctionMarkingsById.get(junctionId) ?? null;
  }

  /** Every computed junction marking (data for the visuals work). */
  public allJunctionMarkings(): MarkingItem[] {
    return [...this.junctionMarkingsById.values()].flatMap(m => m.items);
  }

  /** Removes the active scenario's edit of a junction (back to OpenStreetMap; one Undo step). */
  public resetImportedJunctionEdit(junctionId: string): boolean {
    const done = removeJunctionEdit(this.objects, this.history, junctionId, this.scenarios.getActiveScenarioId());
    this.emitJunction();
    return done;
  }

  /** Leaves Simulate for Build with the problem's road selected and in view. */
  /** Leaves Simulate for Build with a road selected (or none) and the camera at `location`: "try an improvement". With `junction`, the whole junction at `location` opens in the junction editor. */
  public editInBuild(roadIds: readonly string[], location: [number, number, number] | null, o: { junction?: boolean } = {}): void {
    this.exitSimulationMode();
    this.setPlanningModeActive(true);
    this.focusInDesign(roadIds, location, o);
  }

  /**
   * In Design: the road selected (its properties open in the inspector) and in view, or, with `junction`, the whole
   * junction at `location` open in the junction editor. With no location the camera frames the road.
   */
  public focusInDesign(roadIds: readonly string[], location: [number, number, number] | null, o: { junction?: boolean } = {}): void {
    const roadId = roadIds.find(id => this.objects.getById(id));
    const frame = () => { if (location) this.simMode.flyTo(location); else if (roadId) this.simMode.flyToRoads(roadIds); };
    if (o.junction && location) {
      void this.openImportedJunctionAt(location, true).then(j => {
        if (j) return;
        if (roadId) this.selection.selectSingle(roadId);
        frame();
      });
      return;
    }
    if (roadId) this.selection.selectSingle(roadId);
    frame();
  }

  public editProblemInPlanMode(problem: StudyProblem): void {
    this.exitSimulationMode();
    this.setPlanningModeActive(true);
    const roadId = problem.roadIds.find(id => this.objects.getById(id));
    if (roadId) this.selection.selectSingle(roadId);
    this.simMode.flyTo(problem.location);
  }

  /** Saves a finished zone-vertex drag: one backend write and one Undo step. */
  private commitZoneDrag() {
    if (this.zoneDragFrameHandle !== null) {
      cancelAnimationFrame(this.zoneDragFrameHandle);
      this.zoneDragFrameHandle = null;
    }
    const before = this.zoneDragBefore;
    const coords = this.zoneDragCoords;
    this.zoneDragBefore = this.zoneDragCoords = null;
    if (!before || !coords || !this.objects.getById(before.id)) return;

    this.objects.update(before.id, { coordinates: coords });
    const after = this.objects.getById(before.id);
    if (after) this.history.recordUpdate(before, after, `Reshape ${before.name}`);
  }

  /** Finishes the in-progress multi-point drawing (used by the Enter shortcut). */
  public finishDrawing(): boolean {
    const mode = this.editing.getMode();
    if (mode === 'select' || mode === 'import_osm' || this.editing.isSingleClickMode(mode)) return false;
    try {
      this.editing.finalizeDrawing(this.scenarios.getActiveScenarioId());
      this.clearSnapPreview();
      this.reportUncertainCrossings();
      return true;
    } catch (err: any) {
      (window as any).showToast?.(err.message || "Failed to finalize drawing.", "error");
      return false;
    }
  }

  /** After a single-click placement: say where the object went (a station on a track, a gateway on a road node). */
  private reportPlacement(mode: string) {
    const toast = (window as any).showToast;
    if (!toast) return;
    if (mode === 'place_station') {
      const t = this.editing.lastStationTrack;
      toast(t ? `Station placed on ${t.name} (moved ${Math.round(t.movedM)} m onto the track).` : 'Station placed. No metro track within 100 m, so it stands alone facing north.', t ? 'success' : 'info');
    } else if (mode === 'draw_gateway') {
      const g = this.editing.lastGatewaySnap;
      if (g) toast(`Gateway placed on ${g.roadName ?? 'the road network'}${g.movedM >= 1 ? `, at the road node ${Math.round(g.movedM)} m from your click` : ''}. Simulate feeds its flows in there.`, 'success');
    }
  }

  /** After a drawing: crossings whose level is not known are kept apart until the user confirms them (Build panel). */
  private reportUncertainCrossings() {
    // A utility goes on its type's layer, which is hidden by default: show it, or the line just drawn would vanish
    const added = this.editing.lastAddedId ? this.objects.getById(this.editing.lastAddedId) : undefined;
    if (added?.type === 'utility' && !this.layers.isVisible(resolveLayerId(added.layerId))) {
      this.layers.setVisibility(resolveLayerId(added.layerId), true);
      (window as any).showToast?.(`Turned on the ${this.layers.get(resolveLayerId(added.layerId))?.name ?? 'utility'} layer so the new line shows.`, 'info');
    }
    this.editing.lastAddedId = null;
    const n = this.editing.lastUncertainCrossings;
    if (n > 0) {
      (window as any).showToast?.(`${n} crossing${n > 1 ? 's' : ''} of the new road could be a bridge, tunnel or ramp: kept separate until you check. Select the road and see "Crossings to check".`, 'info');
    }
  }

  /** Crossings of this road whose level the user has not confirmed. */
  public uncertainCrossings(roadId: string) {
    const o = this.objects.getById(roadId) as { levelCrossings?: import('./editing/levelCrossings').LevelCrossing[] } | undefined;
    return (o?.levelCrossings ?? []).map((f, index) => ({ ...f, index })).filter(f => f.decision === 'unconfirmed');
  }

  /** Confirm a junction at, or keep separate, an uncertain crossing (Build mode only; one undo step). */
  public resolveLevelCrossing(roadId: string, index: number, decision: 'junction' | 'separate'): void {
    if (!this.isPlanningMode) throw new Error('Switch to Build mode to edit roads.');
    this.editing.resolveLevelCrossing(roadId, index, decision);
  }

  /**
   * Creates a new proposal scenario. When `sourceId` is a proposal, its change set (its own objects, and its
   * changes and tombstones of base objects, keyed by the base ids) is copied by the backend; the baseline is
   * shared by every proposal. The new scenario becomes active.
   */
  public async createScenarioFrom(sourceId: string | null, input: { name: string; description?: string; year: number }): Promise<Scenario> {
    if (sourceId && sourceId !== BASE_SCENARIO_ID) {
      const { scenario, changes } = await this.scenarios.forkScenario(sourceId, input);
      this.objects.replaceScenarioState(scenario.id, changes);
      this.scenarios.setActiveScenario(scenario.id);
      return scenario;
    }
    const scenario = await this.scenarios.createScenario(input);
    this.scenarios.setActiveScenario(scenario.id);
    return scenario;
  }

  /** Deletes a proposal, its objects and its changes. Its Undo history goes too (other scenarios keep theirs). */
  public async deleteScenario(id: string): Promise<number> {
    await this.scenarios.deleteScenario(id);
    // The backend already removed these rows, so nothing is synced again
    const n = this.objects.dropScenario(id);
    this.history.clearScope(id);
    return n;
  }

  // ── Scenario versions (docs/SCENARIOS_AND_VERSIONING.md) ──────────────────

  /** Assumptions a version records with the change set: the simulation settings in force now. */
  public scenarioAssumptions(): Record<string, unknown> {
    return this.simMode.frozenAssumptions();
  }

  /** Saves the active proposal's change set as a new immutable version. */
  public async saveScenarioVersion(label: string, note = ''): Promise<ScenarioVersion> {
    const id = this.scenarios.getActiveScenarioId();
    if (id === BASE_SCENARIO_ID) throw new Error('Versions are kept for proposals; the baseline is what they change.');
    return apiPost<ScenarioVersion>(`/api/scenarios/${encodeURIComponent(id)}/versions`, { label, note, assumptions: this.scenarioAssumptions() });
  }

  public async listScenarioVersions(id = this.scenarios.getActiveScenarioId()): Promise<ScenarioVersionList | null> {
    if (id === BASE_SCENARIO_ID) return null;
    return apiGet<ScenarioVersionList>(`/api/scenarios/${encodeURIComponent(id)}/versions`);
  }

  /**
   * Restores a version: the backend saves unsaved work as a version first, makes the version's change set the
   * proposal's head and records the restore as a new version (history is never rewritten). The proposal's Undo
   * history is cleared, since it refers to the state before the restore.
   */
  public async restoreScenarioVersion(versionId: string): Promise<{ autoSaved: ScenarioVersion | null; version: ScenarioVersion }> {
    const res = await apiPost<{ autoSaved: ScenarioVersion | null; version: ScenarioVersion; changes: ScenarioChange[] }>(
      `/api/scenario-versions/${encodeURIComponent(versionId)}/restore`, { assumptions: this.scenarioAssumptions() });
    this.objects.replaceScenarioState(res.version.scenarioId, res.changes);
    this.history.clearScope(res.version.scenarioId);
    this.selection.clearSelection();
    return { autoSaved: res.autoSaved, version: res.version };
  }

  /** Rotates a metro station by `deltaDeg` (switching it to manual heading), recorded for Undo. */
  public rotateStation(id: string, deltaDeg: number): boolean {
    const obj = this.objects.getById(id);
    if (!obj || obj.type !== 'metro_station') return false;
    const current = resolveStationHeading(obj, this.objects.getAll()).heading;
    const updates = { heading: normalizeHeading(current + deltaDeg), alignToTrack: false };
    this.history.recordUpdate(obj, { ...obj, ...updates }, `Rotate ${obj.name}`, `${id}:heading`);
    this.objects.update(id, updates);
    return true;
  }

  /** Deletes an object and records it for Undo. Shared by the panel button and the Delete key. */
  public deleteObjectWithHistory(id: string, opts: { allowBase?: boolean } = {}): boolean {
    if (!deleteWithHistory(this.objects, this.history, id, opts)) return false;
    this.selection.clearSelection();
    return true;
  }

  public clearSnapPreview() {
    if (!this.viewer) return;
    this.junctionOverlay.clearPreview();
    if (this.snapReticleEntity) {
      this.viewer.entities.remove(this.snapReticleEntity);
      this.snapReticleEntity = null;
    }
    if (this.rubberbandEntity) {
      this.viewer.entities.remove(this.rubberbandEntity);
      this.rubberbandEntity = null;
    }
    if (this.guideEntity) {
      this.viewer.entities.remove(this.guideEntity);
      this.guideEntity = null;
    }
  }

  private updateSnapPreview(mouseLng: number, mouseLat: number, mouseAlt: number) {
    if (!this.viewer) return;
    const mode = this.editing.getMode();
    if (mode === 'select') {
      this.clearSnapPreview();
      return;
    }

    // The Study area outline never joins a road: no snap marker or label there
    const snap: SnapResult = snapPreviewWanted(mode) ? this.editing.findSnap([mouseLng, mouseLat, mouseAlt]) : { point: [mouseLng, mouseLat, mouseAlt], type: 'none' };
    this.editing.setActiveSnap(snap.type !== 'none' ? snap : null);

    let activePoint: [number, number, number] = snap.type !== 'none' ? snap.point : [mouseLng, mouseLat, mouseAlt];
    // Line tools: the point as it would be placed (angle snap, typed length / bearing, continuation guide)
    const lineTool = this.editing.isAlignableDrawing(mode);
    if (lineTool) activePoint = this.editing.resolveDrawCursor([mouseLng, mouseLat, mouseAlt], snap.type !== 'none' ? snap : null).point;
    this.updateGuidePreview(lineTool);

    if (mode === 'draw_junction') {
      this.junctionOverlay.preview(activePoint);
      return;
    }
    this.junctionOverlay.clearPreview();

    // 1. Update Snap Reticle Entity
    if (snap.type !== 'none') {
      const reticleColor = snap.type === 'endpoint'
        ? Color.LIME
        : snap.type === 'edge'
          ? Color.GOLD
          : Color.CYAN;

      const position = scenePoint(activePoint[0], activePoint[1], (activePoint[2] || 0) + 1.5);

      if (!this.snapReticleEntity) {
        this.snapReticleEntity = this.viewer.entities.add({
          position,
          point: {
            pixelSize: 14,
            color: reticleColor,
            outlineColor: Color.WHITE,
            outlineWidth: 2,
            disableDepthTestDistance: Number.POSITIVE_INFINITY
          },
          label: {
            text: snap.description || 'Snap',
            font: '12px Inter, system-ui, sans-serif',
            style: LabelStyle.FILL_AND_OUTLINE,
            fillColor: Color.WHITE,
            outlineColor: Color.BLACK,
            outlineWidth: 2,
            verticalOrigin: VerticalOrigin.BOTTOM,
            pixelOffset: new Cartesian2(0, -16),
            disableDepthTestDistance: Number.POSITIVE_INFINITY
          }
        });
      } else {
        this.snapReticleEntity.position = position as any;
        if (this.snapReticleEntity.point) {
          this.snapReticleEntity.point.color = reticleColor as any;
        }
        if (this.snapReticleEntity.label) {
          this.snapReticleEntity.label.text = (snap.description || 'Snap') as any;
        }
      }
    } else {
      if (this.snapReticleEntity) {
        this.viewer.entities.remove(this.snapReticleEntity);
        this.snapReticleEntity = null;
      }
    }

    // 2. Update Rubberband Entity if drawing points exist
    const drawingPts = this.editing.getDrawingPoints();
    if (drawingPts.length > 0 && (mode.startsWith('draw_') || mode === 'import_osm')) {
      const lastPt = drawingPts[drawingPts.length - 1];
      const p1 = scenePoint(lastPt[0], lastPt[1], lastPt[2] || 0);
      const p2 = scenePoint(activePoint[0], activePoint[1], activePoint[2] || 0);
      // Line tools: the tentative line with the cursor as the next PI, curves filleted (live curved preview)
      const tentative = lineTool ? this.editing.getDrawPreviewCoordinates(true) : null;
      const rubber = tentative && tentative.length >= 2 ? tentative.map(c => scenePoint(c[0], c[1], c[2] || 0)) : [p1, p2];

      if (!this.rubberbandEntity) {
        this.rubberbandEntity = this.viewer.entities.add({
          polyline: {
            positions: rubber,
            width: 3,
            material: new PolylineDashMaterialProperty({
              color: Color.YELLOW.withAlpha(0.9),
              dashLength: 12
            }),
            clampToGround: mode === 'draw_road' || mode === 'draw_utility' || mode === 'draw_underground'
          }
        });
      } else {
        if (this.rubberbandEntity.polyline) {
          this.rubberbandEntity.polyline.positions = rubber as any;
        }
      }
    } else {
      if (this.rubberbandEntity) {
        this.viewer.entities.remove(this.rubberbandEntity);
        this.rubberbandEntity = null;
      }
    }
  }

  /** The continuation guide (a dashed ray along the road end's bearing) while the first segment is drawn. */
  private updateGuidePreview(active: boolean) {
    if (!this.viewer) return;
    const guide = active && this.editing.getDrawingPoints().length === 1 ? this.editing.getGuide() : null;
    if (!guide) {
      if (this.guideEntity) { this.viewer.entities.remove(this.guideEntity); this.guideEntity = null; }
      return;
    }
    const lenM = pxToMetres(400, this.editing.getMetresPerPixel()) * 5;
    const r = (guide.bearingDeg * Math.PI) / 180;
    const o = guide.origin;
    const kx = 111320 * Math.cos((o[1] * Math.PI) / 180);
    const end: [number, number, number] = [o[0] + (Math.sin(r) * lenM) / kx, o[1] + (Math.cos(r) * lenM) / 110574, o[2] || 0];
    const positions = [scenePoint(o[0], o[1], o[2] || 0), scenePoint(end[0], end[1], end[2])];
    if (!this.guideEntity) {
      this.guideEntity = this.viewer.entities.add({
        polyline: { positions, width: 2, material: new PolylineDashMaterialProperty({ color: Color.CYAN.withAlpha(0.8), dashLength: 8 }), clampToGround: true },
      });
    } else if (this.guideEntity.polyline) {
      this.guideEntity.polyline.positions = positions as any;
    }
  }

  private updateDrawPreview() {
    if (!this.viewer) return;

    // Clear previous preview
    if (this.drawPreviewEntity) {
      this.viewer.entities.remove(this.drawPreviewEntity);
      this.drawPreviewEntity = null;
    }

    // Clear previous drawing vertex markers
    this.drawMarkers.forEach(m => this.viewer?.entities.remove(m));
    this.drawMarkers = [];

    const points = this.editing.getDrawingPoints();
    const mode = this.editing.getMode();
    if (points.length === 0 || mode === 'select') return;

    const cartesians = points.map(p => scenePoint(p[0], p[1], p[2]));

    // Render temporary markers for each drawing point to make editing clear
    if (mode === 'import_osm') {
      points.forEach((pt, idx) => {
        const marker = this.viewer!.entities.add({
          id: `draw_point_${idx}`,
          position: scenePoint(pt[0], pt[1], pt[2]),
          point: {
            pixelSize: 10,
            color: Color.RED,
            outlineWidth: 2,
            outlineColor: Color.WHITE,
            disableDepthTestDistance: Number.POSITIVE_INFINITY
          }
        });
        this.drawMarkers.push(marker);
      });
      // Midpoint handles on each boundary edge (the closing edge too, once it is a polygon): drag one to add a vertex
      const edges = points.length >= 3 ? points.length : points.length - 1;
      for (let i = 0; i < edges; i++) {
        const a = points[i], b = points[(i + 1) % points.length];
        const mid = this.viewer!.entities.add({
          id: `draw_mid_${i}`,
          position: scenePoint((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, ((a[2] || 0) + (b[2] || 0)) / 2),
          point: {
            pixelSize: 7,
            color: Color.WHITE.withAlpha(0.85),
            outlineWidth: 1,
            outlineColor: Color.RED,
            disableDepthTestDistance: Number.POSITIVE_INFINITY
          }
        });
        this.drawMarkers.push(mid);
      }
    }

    if (this.editing.isAlignableDrawing(mode)) {
      // PIs as small squares-ish handles (drag to move, right-click to remove); the line is the filleted, densified curve
      points.forEach((pt, idx) => {
        this.drawMarkers.push(this.viewer!.entities.add({
          id: `draw_pi_${idx}`,
          position: scenePoint(pt[0], pt[1], pt[2]),
          point: { pixelSize: 8, color: Color.YELLOW, outlineWidth: 1, outlineColor: Color.BLACK, disableDepthTestDistance: Number.POSITIVE_INFINITY },
        }));
      });
      const curved = this.editing.getDrawPreviewCoordinates(false);
      const line = curved && curved.length >= 2 ? curved.map(c => scenePoint(c[0], c[1], c[2] || 0)) : cartesians;
      if (line.length >= 2) {
        this.drawPreviewEntity = this.viewer.entities.add({
          polyline: { positions: line, width: 5, material: Color.YELLOW.withAlpha(0.7), clampToGround: true },
        });
      }
    } else if (mode === 'draw_road' || mode === 'draw_utility' || mode === 'draw_underground') {
      this.drawPreviewEntity = this.viewer.entities.add({
        polyline: {
          positions: cartesians,
          width: 5,
          material: Color.YELLOW.withAlpha(0.7),
          clampToGround: true
        }
      });
    } else if (mode === 'draw_building') {
      if (points.length < 3) {
        this.drawPreviewEntity = this.viewer.entities.add({
          polyline: {
            positions: cartesians,
            width: 3,
            material: Color.YELLOW.withAlpha(0.6),
            clampToGround: true
          }
        });
      } else {
        this.drawPreviewEntity = this.viewer.entities.add({
          polygon: {
            hierarchy: cartesians,
            material: Color.YELLOW.withAlpha(0.3),
            outline: true,
            outlineColor: Color.YELLOW,
            height: 0,
            extrudedHeight: 15
          }
        });
      }
    } else if (mode === 'import_osm') {
      // The outline being drawn: a thin line, closed once it is a polygon; no fill over the map
      this.drawPreviewEntity = this.viewer.entities.add({
        polyline: {
          positions: points.length >= 3 ? [...cartesians, cartesians[0]] : cartesians,
          width: 2,
          material: STUDY_AREA_COLOR,
          clampToGround: true
        }
      });
    } else if (mode === 'draw_junction') {
      this.drawPreviewEntity = this.viewer.entities.add({
        position: cartesians[0],
        point: {
          pixelSize: 15,
          color: Color.YELLOW,
          outlineWidth: 2,
          outlineColor: Color.BLACK
        }
      });
    } else if (mode === 'draw_zone') {
      if (points.length < 3) {
        this.drawPreviewEntity = this.viewer.entities.add({
          polyline: {
            positions: cartesians,
            width: 3,
            material: Color.fromCssColorString('#f43f5e').withAlpha(0.6),
            clampToGround: true
          }
        });
      } else {
        this.drawPreviewEntity = this.viewer.entities.add({
          polygon: {
            hierarchy: cartesians,
            material: Color.fromCssColorString('#f43f5e').withAlpha(0.03),
            outline: true,
            outlineColor: Color.fromCssColorString('#f43f5e'),
            height: 0
          }
        });
      }
    } else if (mode === 'draw_gateway') {
      this.drawPreviewEntity = this.viewer.entities.add({
        position: cartesians[0],
        point: {
          pixelSize: 15,
          color: Color.fromCssColorString('#eab308'),
          outlineWidth: 2,
          outlineColor: Color.BLACK
        }
      });
    }
  }

  private syncSavedAreasWithCesium() {
    if (!this.viewer) return;

    this.areaEntities.forEach(ent => this.viewer?.entities.remove(ent));
    this.areaEntities = [];

    // "Roads loaded for a study area" boxes are coverage bookkeeping, not study areas: never drawn. Hundreds of
    // overlapping copies, each filled blue at 12 %, used to stack into opaque blue blocks that looked like water.
    const areas = this.editing.getSavedAreas().filter(a => !a.id.startsWith(STUDY_AREA_ROADS_PREFIX));
    const selections = this.selection.getSelection();

    areas.forEach(area => {
      const isSelected = selections.includes(area.id);
      const pts = area.polygonCoordinates.map(c => scenePoint(c[0], c[1], c[2]));
      // Study areas are thin outlines (dashed until selected) with a transparent interior, so the map stays readable.
      // Only the selected one gets a barely visible tint (3 %), which also makes its interior clickable.
      const entity = this.viewer!.entities.add({
        id: area.id,
        name: area.name,
        ...(isSelected ? { polygon: { hierarchy: pts, material: STUDY_AREA_COLOR.withAlpha(0.03), outline: false } } : {}),
        polyline: {
          positions: [...pts, pts[0]],
          clampToGround: true,
          width: isSelected ? 3.0 : 2.0,
          material: isSelected ? STUDY_AREA_COLOR : new PolylineDashMaterialProperty({ color: STUDY_AREA_COLOR.withAlpha(0.9), dashLength: 14 })
        }
      });
      this.areaEntities.push(entity);
    });
  }

  public isPlanningModeActive(): boolean {
    return this.isPlanningMode;
  }

  public setPlanningModeActive(val: boolean): void {
    this.isPlanningMode = val;
    this.editing.setMode('select');
    this.selection.clearSelection();
    this.syncZonesAndGatewaysWithCesium();
    this.objects.notifyViewOnly();
    this.publishDrawLegend();
    this.emitMode();
  }

  /** Map key for demand zones and gateways while they are drawn (docs/urbanos/SIM_FLOW_P12.md §8). */
  private publishDemandLegend() {
    const zones = this.zoneEntities.length > 0, gws = this.gatewayEntities.length > 0;
    mapLegend.set('demand', zones || gws ? { title: 'Traffic demand inputs', order: LEGEND_ORDER.demand, items: [
      ...(zones ? [{ id: 'zone', label: 'Demand zone', detail: 'population and jobs that make trips (outline; cyan when selected)', swatch: { kind: 'outline' as const, color: '#f43f5e' } }] : []),
      ...(gws ? [{ id: 'gateway', label: 'Gateway', detail: 'where traffic enters or leaves the modelled area; "(not connected)" if it joins no road', swatch: { kind: 'dot' as const, color: '#eab308', color2: '#000000' } },
        { id: 'gw-link', label: 'Gateway link', detail: 'joins a gateway to its road node', swatch: { kind: 'line' as const, color: '#22d3ee' } }] : []),
    ], evidence: 'estimated' } : null);
  }

  /** Map key for the drawing aids of a Design tool while one is in use. */
  private publishDrawLegend() {
    const mode = this.editing?.getMode?.() ?? 'select';
    if (!this.isPlanningMode || mode === 'select') { mapLegend.set('design-draw', null); return; }
    mapLegend.set('design-draw', { title: 'While drawing', order: LEGEND_ORDER.design, items: [
      { id: 'snap-end', label: 'Snaps to a road end', swatch: { kind: 'ring', color: '#00ff00' } },
      { id: 'snap-edge', label: 'Snaps onto a road (makes a junction)', swatch: { kind: 'ring', color: '#ffd700' } },
      { id: 'snap-other', label: 'Snaps to a junction or node', swatch: { kind: 'ring', color: '#00ffff' } },
      { id: 'rubber', label: 'Line being drawn', detail: 'curves filleted as they will be built', swatch: { kind: 'dash', color: '#ffff00' } },
      { id: 'guide', label: 'Alignment guide', detail: 'keeps the bearing of the last straight', swatch: { kind: 'dash', color: '#00ffff' } },
    ], note: 'The snap marker\'s label says what it snaps to.' });
  }

  private syncZonesAndGatewaysWithCesium() {
    if (!this.viewer) return;

    // 1. Clear previous zone/gateway entities
    this.zoneEntities.forEach(ent => this.viewer?.entities.remove(ent));
    this.zoneEntities = [];

    this.gatewayEntities.forEach(ent => this.viewer?.entities.remove(ent));
    this.gatewayEntities = [];

    this.editZoneMarkers.forEach(m => this.viewer?.entities.remove(m));
    this.editZoneMarkers = [];

    const filtered = this.getFilteredObjects();
    const selections = this.selection.getSelection();
    const selectedId = selections[0];
    const selectedObj = selectedId ? this.objects.getById(selectedId) : null;
    this.junctionOverlay.sync(filtered, this.isPlanningMode && this.layers.isVisible('junctions'), selectedId);
    this.streetPlaceholders.sync(filtered, this.layers.isVisible('street_elements'), selectedId);
    {
      // IRC:35 junction markings are drawn by the renderer (painted meshes in Realistic, flat in Schematic).
      const markingItems = this.isPlanningMode ? [...this.junctionMarkingsById.values()].flatMap(m => m.items) : [];
      const markingsVisible = this.layers.isVisible('junctions');
      const markingKey = `${markingsVisible}|${JSON.stringify(markingItems)}`;
      if (markingKey !== this.lastJunctionMarkingKey) {
        this.lastJunctionMarkingKey = markingKey;
        renderManagerInstance.setJunctionMarkings(markingItems, markingsVisible);
      }
    }

    // 2. Render Zones if layer is visible
    if (this.layers.isVisible('demand_zones')) {
      const zoneOpacity = this.layers.getOpacity('demand_zones');
      const zones = filtered.filter(o => o.type === 'zone') as ZoneObject[];
      zones.forEach(zone => {
        const isSelected = selections.includes(zone.id);
        const pts = zone.coordinates.map(c => scenePoint(c[0], c[1], c[2] || 0.5));

        const entity = this.viewer!.entities.add({
          id: zone.id,
          name: zone.name,
          polygon: {
            hierarchy: pts,
            // Kept light so the map stays readable under it: a faint tint only, the outline carries the shape
            material: Color.fromCssColorString('#f43f5e').withAlpha((isSelected ? 0.06 : 0.02) * zoneOpacity),
            // Ground-clamped polygons cannot draw outlines (Cesium warns and drops them): the edge is a clamped polyline instead
            outline: false,
            classificationType: ClassificationType.BOTH
          },
          // Outline 1 m above the ground, densified every ~25 m so it follows terrain when that is on. A clamped
          // (ground) polyline was drawn here before; where the GPU path for ground polylines is unavailable (verified
          // in the headless test browser) it showed nothing and only the faint fill was left
          polyline: {
            positions: densifiedOutline(zone.coordinates, 25).map(c => scenePoint(c[0], c[1], 1.0)),
            width: isSelected ? 3.0 : 1.5,
            material: (isSelected ? Color.CYAN : Color.fromCssColorString('#f43f5e')).withAlpha(0.9 * zoneOpacity)
          },
          label: {
            text: zone.name,
            font: '12px Outfit, Inter, sans-serif',
            fillColor: Color.WHITE,
            outlineColor: Color.BLACK,
            outlineWidth: 3,
            style: LabelStyle.FILL_AND_OUTLINE,
            // Not ground-clamped: scenePoint already puts it on the ground. A clamped label far off-screen kept the
            // height sampled from a coarse root tile (~21 km below the ellipsoid) and, drawn without depth test,
            // showed up in the middle of other districts (e.g. 'Baner' over Swargate)
            horizontalOrigin: HorizontalOrigin.CENTER,
            verticalOrigin: VerticalOrigin.BOTTOM,
            disableDepthTestDistance: Number.POSITIVE_INFINITY
          },
          position: scenePoint(
            zone.coordinates.reduce((sum, c) => sum + c[0], 0) / zone.coordinates.length,
            zone.coordinates.reduce((sum, c) => sum + c[1], 0) / zone.coordinates.length,
            2.0
          )
        });
        this.zoneEntities.push(entity);
      });
    }

    // 3. Render Gateways if layer is visible
    if (this.layers.isVisible('gateways')) {
      const gatewayOpacity = this.layers.getOpacity('gateways');
      const gateways = filtered.filter(o => o.type === 'gateway') as GatewayObject[];
      gateways.forEach(gw => {
        const isSelected = selections.includes(gw.id);
        const coord = (gw.coordinates && gw.coordinates[0]) || [0, 0, 0];
        const pos = scenePoint(coord[0], coord[1], coord[2] || 1.0);

        const entity = this.viewer!.entities.add({
          id: gw.id,
          name: gw.name,
          position: pos,
          point: {
            pixelSize: isSelected ? 18 : 12,
            color: (isSelected ? Color.CYAN : Color.fromCssColorString('#eab308')).withAlpha(gatewayOpacity),
            outlineWidth: 3,
            outlineColor: Color.BLACK,
            disableDepthTestDistance: Number.POSITIVE_INFINITY
          },
          label: {
            text: gw.connectedNodeId ? gw.name : `${gw.name} (not connected)`,
            font: '12px Outfit, Inter, sans-serif',
            fillColor: Color.WHITE,
            outlineColor: Color.BLACK,
            outlineWidth: 3,
            style: LabelStyle.FILL_AND_OUTLINE,
            pixelOffset: new Cartesian2(0, -25),
            horizontalOrigin: HorizontalOrigin.CENTER,
            verticalOrigin: VerticalOrigin.BOTTOM,
            disableDepthTestDistance: Number.POSITIVE_INFINITY
          }
        });

        // Visual polyline connecting gateway to its connectedNodeId
        if (gw.connectedNodeId && this.trafficNetwork) {
          const node = this.trafficNetwork.nodes.get(gw.connectedNodeId);
          if (node) {
            const nodePos = scenePoint(node.coordinates[0], node.coordinates[1], node.coordinates[2] || 1.0);
            const lineEntity = this.viewer!.entities.add({
              polyline: {
                positions: [pos, nodePos],
                width: 3,
                material: new PolylineDashMaterialProperty({
                  color: Color.CYAN,
                  dashLength: 16
                })
              }
            });
            this.gatewayEntities.push(lineEntity);
          }
        }

        this.gatewayEntities.push(entity);
      });
    }
    this.publishDemandLegend();

    // 4. In Planning Mode, draw cyan vertex point markers if a zone is selected
    if (selectedObj && selectedObj.type === 'zone' && this.isPlanningMode) {
      selectedObj.coordinates.forEach((pt, idx) => {
        // Skip duplicate last point in closed loop to avoid double markers
        if (idx === selectedObj.coordinates.length - 1 && idx > 0) return;

        const marker = this.viewer!.entities.add({
          id: `edit_zone_point_${selectedObj.id}_${idx}`,
          position: scenePoint(pt[0], pt[1], pt[2] || 0.5),
          point: {
            pixelSize: 10,
            color: Color.CYAN,
            outlineWidth: 2,
            outlineColor: Color.BLACK,
            disableDepthTestDistance: Number.POSITIVE_INFINITY
          }
        });
        this.editZoneMarkers.push(marker);
      });
    }
  }

  private async loadSampleData() {
    try {
      console.log('[STARTUP] Object fetch START');
      const data = await apiGet<any[]>('/api/objects');
      console.log('[STARTUP] Object fetch END');

      if (data && data.length > 0) {
        console.log(`Loaded ${data.length} objects from FastAPI database.`);
        console.log('[STARTUP] ObjectManager load START');
        this.objects.clear();

        data.forEach((obj: any) => {
          const unpacked = objectFromRow(obj);
          if (unpacked.type === 'road') {
            this.objects.syncRoadProperties(unpacked as any);
          }
          (this.objects as any).objects.set(unpacked.id, unpacked);
        });

        this.objects.liftBridges();
        // Proposals' changes to base objects (modify / tombstone), kept apart from the baseline rows
        try {
          this.objects.loadChanges(await apiGet<ScenarioChange[]>('/api/scenario-changes'));
        } catch (e) {
          console.warn('[STARTUP] scenario changes not loaded:', e);
          (window as any).showToast?.('Could not load the proposals\' changes to existing roads from the backend.', 'error');
        }
        console.log('[STARTUP] ObjectManager load END');

        // No invented demand is seeded when the database has no buildings or zones: demand comes from
        // imported study areas and what the user draws (the old Hinjewadi seed was fictional).

        this.objects.notify();
        return;
      } else {
        console.log('FastAPI database is connected but empty. Seeding defaults...');
      }
    } catch (e) {
      console.warn('Backend database offline or unreachable. Running in local memory-only mode:', e);
    }


    const baseLng = 73.8567;
    const baseLat = 18.5204;

    this.objects.add({
      id: 'b1',
      type: 'building',
      name: 'TwinTowers Block A',
      layerId: 'buildings',
      scenarioId: 'base',
      coordinates: [
        [baseLng - 0.002, baseLat - 0.002, 0],
        [baseLng - 0.001, baseLat - 0.002, 0],
        [baseLng - 0.001, baseLat - 0.001, 0],
        [baseLng - 0.002, baseLat - 0.001, 0],
        [baseLng - 0.002, baseLat - 0.002, 0]
      ],
      usageType: 'residential',
      height: 45,
      floors: 15,
      population: 240,
      parkingSpaces: 80,
      waterDemand: 36000,
      electricityDemand: 1440,
      constructionYear: 2018,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    this.objects.add({
      id: 'b2',
      type: 'building',
      name: 'Cyber IT Park',
      layerId: 'buildings',
      scenarioId: 'base',
      coordinates: [
        [baseLng + 0.001, baseLat - 0.002, 0],
        [baseLng + 0.003, baseLat - 0.002, 0],
        [baseLng + 0.003, baseLat - 0.0005, 0],
        [baseLng + 0.001, baseLat - 0.0005, 0],
        [baseLng + 0.001, baseLat - 0.002, 0]
      ],
      usageType: 'commercial',
      height: 30,
      floors: 8,
      population: 800,
      parkingSpaces: 300,
      waterDemand: 48000,
      electricityDemand: 4800,
      constructionYear: 2021,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    this.objects.add({
      id: 'r1',
      type: 'road',
      name: 'Pune Central Boulevard',
      layerId: 'roads',
      scenarioId: 'base',
      coordinates: [
        [baseLng - 0.005, baseLat, 0],
        [baseLng + 0.005, baseLat, 0]
      ],
      roadClass: 'arterial',
      width: 19,
      laneCount: 4,
      laneWidth: 3.5,
      hasDivider: true,
      dividerWidth: 2.0,
      hasFootpath: true,
      footpathWidth: 1.5,
      speedLimit: 60,
      isOneWay: false,
      trafficCapacity: 2400,
      connectedJunctions: ['j1'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    this.objects.add({
      id: 'r2',
      type: 'road',
      name: 'Tech Corridor Lane',
      layerId: 'roads',
      scenarioId: 'base',
      coordinates: [
        [baseLng, baseLat, 0],
        [baseLng, baseLat - 0.003, 0]
      ],
      roadClass: 'local',
      width: 10,
      laneCount: 2,
      laneWidth: 3.5,
      hasDivider: false,
      dividerWidth: 0.0,
      hasFootpath: true,
      footpathWidth: 1.5,
      speedLimit: 40,
      isOneWay: false,
      trafficCapacity: 1000,
      connectedJunctions: ['j1'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    this.objects.add({
      id: 'j1',
      type: 'junction',
      name: 'Boulevard Intersection',
      layerId: 'junctions',
      scenarioId: 'base',
      coordinates: [baseLng, baseLat, 0],
      connectedRoads: ['r1', 'r2'],
      hasSignals: true,
      signalTiming: 120,
      hasPedestrianCrossing: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
  }

  public getTrafficNetwork() {
    return this.trafficNetwork;
  }

  /** Asks for the city-wide traffic graph; it is built in the background and kept up to date from then on. */
  public requestTrafficNetwork() {
    if (this.cityNetworkWanted) return;
    this.cityNetworkWanted = true;
    this.queueTrafficRebuild();
  }

  public getViewer(): any {
    return this.viewer;
  }

  private setupWorkerListener() {
    if (!this.trafficWorker) return;
    this.trafficWorker.onmessage = (e: MessageEvent) => {
      this.workerBusy = false;
      try {
        this.applyWorkerResult(e);
      } finally {
        // Edits made while it ran: one follow-up request with the current state (after this result is applied, so a
        // demand-only follow-up sends the fresh graph)
        const pending = this.workerPending;
        this.workerPending = null;
        if (pending) this.triggerWorkerRebuild(pending.network);
      }
    };
    this.trafficWorker.onerror = () => {
      this.workerBusy = false;
      const pending = this.workerPending;
      this.workerPending = null;
      if (pending) this.triggerWorkerRebuild(pending.network);
    };
  }

  private applyWorkerResult(e: MessageEvent) {
    const { requestId, status, result, error } = e.data;
    if (requestId !== this.activeRequestId) {
      // Discard stale results from previous requests
      return;
    }

    if (status === 'success') {
      if (result.network) {
        // Rehydrate network Maps
        this.trafficNetwork = {
          nodes: new Map(result.network.nodes),
          edges: new Map(result.network.edges)
        };
        this.syncTrafficNetworkVisualization();
      }

      if (result.matrix) {
        this.trafficDemandMatrix = result.matrix;
      }

      // Apply snaps quietly in memory to avoid onChange loops
      if (result.gatewaySnaps) {
        result.gatewaySnaps.forEach((snap: any) => {
          const gwObj = this.objects.getById(snap.id) as any;
          if (gwObj) {
            gwObj.connectedNodeId = snap.connectedNodeId;
          }
        });
        this.syncZonesAndGatewaysWithCesium();
      }

      if (result.buildingSnaps) {
        result.buildingSnaps.forEach((snap: any) => {
          const bObj = this.objects.getById(snap.id) as any;
          if (bObj) {
            bObj.nearestEdgeId = snap.nearestEdgeId;
            bObj.accessNodeId = snap.accessNodeId;
          }
        });
      }

      console.log('[TRAFFIC WORKER] Rebuild completed successfully.');
      if (result.diagnostics) {
        console.log(result.diagnostics);
      }
    } else {
      console.error('[TRAFFIC WORKER] Error in background calculation:', error);
    }
  }

  private triggerWorkerRebuild(rebuildNetwork: boolean) {
    if (!this.trafficWorker) {
      console.warn('Traffic Web Worker not available.');
      return;
    }

    if (this.workerBusy) {
      this.workerPending = { network: rebuildNetwork || !!this.workerPending?.network };
      return;
    }
    this.workerBusy = true;
    this.activeRequestId++;
    const requestId = this.activeRequestId;

    const roads = this.objects.getAll().filter(o => o.type === 'road' || o.type === 'flyover' || o.type === 'metro_flyover') as RoadObject[];
    const buildings = this.objects.getAll().filter(o => o.type === 'building') as BuildingObject[];
    const zones = this.objects.getAll().filter(o => o.type === 'zone') as ZoneObject[];
    const gateways = this.objects.getAll().filter(o => o.type === 'gateway') as GatewayObject[];

    const demandZones = zones.map(z => ({
      id: z.id,
      name: z.name,
      boundaryPolygon: z.coordinates,
      totalPopulation: z.totalPopulation || 0,
      totalEmployment: z.totalEmployment || 0,
      landUseMix: z.landUseMix || { residential: 50, commercial: 30, industrial: 10, educational: 10 },
      gateways: z.gateways || [],
      provenance: z.provenance || {
        source: 'estimated' as const,
        confidence: 0.7,
        updatedAt: new Date().toISOString()
      }
    }));

    const externalGateways = gateways.map(g => ({
      id: g.id,
      name: g.name,
      coordinates: (g.coordinates && g.coordinates[0]) || [0, 0, 0],
      connectedNodeId: g.connectedNodeId || '',
      inboundFlows: (g.inboundFlows as any) || { AM_Peak: 0, PM_Peak: 0, Midday: 0, Night: 0 },
      outboundFlows: (g.outboundFlows as any) || { AM_Peak: 0, PM_Peak: 0, Midday: 0, Night: 0 },
      modeSplit: g.modeSplit || { car: 0.25, twoWheeler: 0.35, bus: 0.2, metro: 0.1, walking: 0.08, other: 0.02 },
      provenance: g.provenance || {
        source: 'estimated' as const,
        confidence: 0.7,
        updatedAt: new Date().toISOString()
      }
    }));

    const scenarioId = this.scenarios.getActiveScenarioId();

    if (rebuildNetwork || !this.trafficNetwork) {
      console.log('[TRAFFIC WORKER] Posting full rebuild request', requestId);
      this.trafficWorker.postMessage({
        requestId,
        action: 'rebuild_network_and_demand',
        data: { roads, buildings, zones: demandZones, gateways: externalGateways, scenarioId }
      });
    } else {
      console.log('[TRAFFIC WORKER] Posting demand-only rebuild request', requestId);
      const serializedNetwork = {
        nodes: Array.from(this.trafficNetwork.nodes.entries()),
        edges: Array.from(this.trafficNetwork.edges.entries())
      };
      this.trafficWorker.postMessage({
        requestId,
        action: 'rebuild_demand_only',
        data: { network: serializedNetwork, roads, buildings, zones: demandZones, gateways: externalGateways, scenarioId }
      });
    }
  }

  /** Points drawn by the "Junction points" layer (0 when it is off or the network is still being built). */
  public junctionPointCount(): number {
    return this.trafficVisualizer.pointCount;
  }

  /** Whether the "Junction points" layer is on but its network is not built yet. */
  public junctionPointsPending(): boolean {
    return this.layers.isVisible('traffic_network_debug') && !this.trafficNetwork;
  }

  private syncTrafficNetworkVisualization() {
    const isVisible = this.layers.isVisible('traffic_network_debug');
    if (isVisible && this.trafficNetwork) {
      this.trafficVisualizer.render(this.trafficNetwork, roadId => !!(this.objects.getById(roadId) as RoadObject | undefined)?.osmProvenance?.roundabout);
    } else {
      this.trafficVisualizer.clear();
    }
  }

  private queueTrafficRebuild() {
    if (!this.cityNetworkWanted) return;
    if (this.demandRebuildTimeout) {
      clearTimeout(this.demandRebuildTimeout);
      this.demandRebuildTimeout = null;
    }
    if (this.rebuildTimeout) {
      clearTimeout(this.rebuildTimeout);
    }
    this.rebuildTimeout = setTimeout(() => {
      this.triggerWorkerRebuild(true);
      this.rebuildTimeout = null;
    }, 300);
  }

  private queueTrafficDemandRebuildOnly() {
    if (!this.cityNetworkWanted || this.rebuildTimeout) return;
    if (this.demandRebuildTimeout) {
      clearTimeout(this.demandRebuildTimeout);
    }
    this.demandRebuildTimeout = setTimeout(() => {
      this.triggerWorkerRebuild(false);
      this.demandRebuildTimeout = null;
    }, 300);
  }
}

export const engineInstance = new TwinCityEngine();

// Dev server only: the engine is a stateful singleton bound to one Cesium viewer. A hot update that re-ran this module
// (an edit to it or to anything it imports) would create a second, empty engine for the panels while the first one's
// meshes stayed on the map: "Road km 0 / Buildings 0 / Junctions 0" with roads still drawn, and edits going nowhere.
// Reload the page instead. Production builds have no import.meta.hot.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
export default engineInstance;


/** A closed polygon ring with extra points every `stepM` metres along each edge (lon/lat). */
function densifiedOutline(ring: readonly (readonly number[])[], stepM: number): [number, number][] {
  const out: [number, number][] = [];
  const n = ring.length;
  if (!n) return out;
  const closed = ring[0][0] === ring[n - 1][0] && ring[0][1] === ring[n - 1][1];
  const pts = closed ? ring.slice(0, -1) : ring;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    const m = Math.hypot((b[0] - a[0]) * 111320 * Math.cos(a[1] * Math.PI / 180), (b[1] - a[1]) * 110540);
    const k = Math.max(1, Math.ceil(m / stepM));
    for (let j = 0; j < k; j++) out.push([a[0] + (b[0] - a[0]) * j / k, a[1] + (b[1] - a[1]) * j / k]);
  }
  out.push([pts[0][0], pts[0][1]]);
  return out;
}
