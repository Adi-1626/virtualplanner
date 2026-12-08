import React, { useEffect, useState } from 'react';
import { DrawnDimensionsSection } from './design/DrawnDimensionsSection';
import { SourceBadge } from './ui/SourceBadge';
import { Trash2, ArrowLeft } from 'lucide-react';
import { engineInstance } from '../engine/TwinCityEngine';
import { ConfirmDialog } from './ui/ConfirmDialog';
import { RoadGapPanel } from './RoadGapPanel';
import { LevelCrossingPanel } from './LevelCrossingPanel';
import { AlignmentPanel } from './design/AlignmentPanel';
import { CrossSectionPanel } from './design/CrossSectionPanel';
import { BusPriorityPanel, MetroCorridorPanel, StreetElementInspector } from './design/StreetDesignPanels';
import { FeasibilityPanel } from './FeasibilityPanel';
import { isProposalObject } from '../engine/feasibility/proposal';
import { isUserBuilt, TYPE_LABELS } from '../engine/objects/builtBy';
import { rebalanceSplit } from '../engine/simulation/modeSplit';
import { AlignmentInspector, GatewayEditor, MetroLineEditor, MetroStationEditor, UtilityEditor, ZoneEditor } from './design/TransitUndergroundEditors';
import { utilityLayerId } from '../engine/layers/LayerManager';

const BUILDING_SPLIT_KEYS = ['car', 'twoWheeler', 'bus', 'metro', 'walk', 'other'] as const;
type BuildingSplitKey = typeof BUILDING_SPLIT_KEYS[number];
import { findNearestTrack, normalizeHeading, resolveStationHeading } from '../engine/objects/stationAlignment';
import type { UndergroundAlignmentObject, UtilityType, StreetElementObject } from '../engine/objects/types';
import type { CityObject, RoadObject, BuildingObject, JunctionObject, UtilityObject, FlyoverObject, MetroLineObject, MetroStationObject, BuildingCategory, BuildingState, ZoneObject, GatewayObject } from '../engine/objects/types';
import { getFlyoverConnectionStatus, rampJoins } from '../engine/objects/flyoverHelper';
import { commitRoadFieldEdit, flyoverFieldUpdates } from '../engine/editing/roadEdits';
import { LaneScopeControl } from './LaneScopeControl';
import { JunctionOffer, ConnectionJunctionControls } from './JunctionPanel';
import { getLaneEditScope, laneEditApplied } from './laneScopeStore';

/** Build mode: edit the selected object. */
export const PropertiesPanel: React.FC = () => {
  const [selectedObj, setSelectedObj] = useState<CityObject | null>(null);
  const [isEditingBuilding, setIsEditingBuilding] = useState(false);
  const [draftBuilding, setDraftBuilding] = useState<BuildingObject | null>(null);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [showFeasibility, setShowFeasibility] = useState(false);



  // Track state changes in selection & objects
  useEffect(() => {
    const updateSelection = (selectedIds: string[]) => {
      setIsEditingBuilding(false);
      setDraftBuilding(null);
      if (selectedIds.length > 0) {
        const id = selectedIds[0];
        if (id.startsWith('debug_node_') || id.startsWith('debug_edge_')) {
          const net = engineInstance.getTrafficNetwork();
          if (id.startsWith('debug_node_')) {
            const nodeId = id.replace('debug_node_', '');
            const node = net?.nodes.get(nodeId);
            if (node) {
              setSelectedObj({
                id,
                type: 'debug_node' as any,
                name: `Traffic Node: ${nodeId}`,
                layerId: 'simulations',
                scenarioId: 'base',
                coordinates: [node.coordinates],
                properties: node
              } as any);
              return;
            }
          } else {
            const edgeId = id.replace('debug_edge_', '');
            const edge = net?.edges.get(edgeId);
            if (edge) {
              setSelectedObj({
                id,
                type: 'debug_edge' as any,
                name: `Traffic Edge: ${edgeId}`,
                layerId: 'simulations',
                scenarioId: 'base',
                coordinates: edge.coordinates,
                properties: edge
              } as any);
              return;
            }
          }
        }

        const obj = engineInstance.objects.getById(id);
        setSelectedObj(obj ? { ...obj } : null);
      } else {
        setSelectedObj(null);
      }
    };

    const refreshSelected = () => {
      // Refresh the selected object details if it was updated (or clear if an unsaved add rolled back)
      const activeSelection = engineInstance.selection.getSelection();
      if (activeSelection.length > 0 && !activeSelection[0].startsWith('debug_')) {
        const current = engineInstance.objects.getById(activeSelection[0]);
        if (current) {
          setSelectedObj({ ...current });
        } else {
          setSelectedObj(null);
          engineInstance.selection.clearSelection();
        }
      }
    };

    const unsubSelection = engineInstance.selection.onChange(updateSelection);
    const unsubObjects = engineInstance.objects.onChange(refreshSelected);

    // Initial update
    updateSelection(engineInstance.selection.getSelection());

    return () => {
      unsubSelection();
      unsubObjects();
    };
  }, []);

  const handleUpdateField = (field: string, value: any) => {
    if (!selectedObj) return;

    // Build the updates object
    const updates: Partial<CityObject> = {};
    if (field === 'superstructure' && (selectedObj.type === 'metro_line' || selectedObj.type === 'metro_flyover')) {
      // Drawn viaduct type (rendering only)
      (updates as Partial<MetroLineObject>).superstructure = value === 'u_girder' ? 'u_girder' : 'box_girder';
    } else if (selectedObj.type === 'building') {
      const b = selectedObj as BuildingObject;
      const bUpdates = updates as Partial<BuildingObject>;
      if (field === 'height') {
        bUpdates.height = Number(value);
        bUpdates.floors = Math.max(1, Math.round(Number(value) / 3));
      } else if (field === 'floors') {
        bUpdates.floors = Math.max(1, Number(value));
        bUpdates.height = Number(value) * 3;
      } else if (field === 'population') {
        const f = Number(value);
        bUpdates.floors = f;
        bUpdates.height = f * 3;
      }

      // Re-estimate population and demands based on zoning & floor sizes
      const floors = bUpdates.floors !== undefined ? bUpdates.floors : b.floors;
      const usage = bUpdates.usageType !== undefined ? bUpdates.usageType : b.usageType;

      let popFactor = 10;
      let waterFactor = 150;
      let elecFactor = 6;

      if (usage === 'commercial') {
        popFactor = 25;
        waterFactor = 60;
        elecFactor = 15;
      } else if (usage === 'industrial') {
        popFactor = 15;
        waterFactor = 300;
        elecFactor = 40;
      } else if (usage === 'educational') {
        popFactor = 20;
        waterFactor = 45;
        elecFactor = 8;
      }

      bUpdates.population = floors * popFactor;
      bUpdates.waterDemand = bUpdates.population * waterFactor;
      bUpdates.electricityDemand = bUpdates.population * elecFactor;
      bUpdates.parkingSpaces = Math.max(1, Math.round(floors * (usage === 'commercial' ? 8 : 2)));
    } else if (selectedObj.type === 'road') {
      // Applied below (commitRoadFieldEdit)
    } else if (selectedObj.type === 'flyover' || selectedObj.type === 'metro_flyover') {
      Object.assign(updates, flyoverFieldUpdates(selectedObj, field, value));
    } else if (selectedObj.type === 'metro_line') {
      const mUpdates = updates as Partial<MetroLineObject>;
      if (field === 'trackCount' || field === 'trackGauge' || field === 'deckWidth' || field === 'elevation' || field === 'pierSpacing') {
        (mUpdates as any)[field] = Number(value);
      } else if (field === 'name') {
        mUpdates.name = value;
      }
    } else if (selectedObj.type === 'metro_station') {
      const sUpdates = updates as Partial<MetroStationObject>;
      if (field === 'length' || field === 'width' || field === 'height' || field === 'elevation' || field === 'capacity') {
        (sUpdates as any)[field] = Number(value);
      } else if (field === 'heading') {
        // Turning the station by hand takes it off automatic track alignment
        sUpdates.heading = normalizeHeading(Number(value));
        sUpdates.alignToTrack = false;
      } else if (field === 'alignToTrack') {
        sUpdates.alignToTrack = Boolean(value);
        // Remember the current orientation so switching back to manual doesn't jump
        const resolved = resolveStationHeading(selectedObj as MetroStationObject, engineInstance.objects.getAll());
        sUpdates.heading = resolved.heading;
      } else if (field === 'name' || field === 'stationName') {
        (sUpdates as any)[field] = value;
      } else if (field === 'snapToTrack') {
        // Put the station on the nearest track within 100 m: on its centreline, at its deck height, along it
        const track = findNearestTrack((selectedObj as MetroStationObject).coordinates, engineInstance.objects.getAll());
        if (!track) return;
        sUpdates.coordinates = [track.point[0], track.point[1], 0];
        sUpdates.elevation = track.deckElevation;
        sUpdates.heading = track.bearing;
        sUpdates.alignToTrack = true;
      }
    } else if (selectedObj.type === 'junction') {
      const jUpdates = updates as Partial<JunctionObject>;
      if (field === 'signalTiming') {
        jUpdates.signalTiming = Math.max(20, Math.min(300, Number(value) || 90));
      } else if (field === 'hasSignals') {
        jUpdates.hasSignals = Boolean(value);
      } else if (field === 'hasPedestrianCrossing') {
        jUpdates.hasPedestrianCrossing = Boolean(value);
      } else if (field === 'name') {
        jUpdates.name = value;
      }
    } else if (selectedObj.type === 'utility') {
      const uUpdates = updates as Partial<UtilityObject>;
      if (field === 'depth') {
        const v = Number(value);
        if (!Number.isFinite(v) || v <= 0) return;
        uUpdates.depth = v;
      } else if (field === 'diameterMm') {
        // blank or non-positive = unknown (null), never 0
        const v = Number(value);
        uUpdates.diameterMm = value === '' || value === null || !Number.isFinite(v) || v <= 0 ? null : v;
      } else if (field === 'depthCertainty') {
        uUpdates.depthCertainty = value as Certainty;
        uUpdates.valueCertainty = { ...((selectedObj as UtilityObject).valueCertainty ?? {}), depth: value as Certainty };
      } else if (field === 'utilityType') {
        // The type picks the layer it is drawn on (Layers panel: water, electric, sewage, gas, fibre)
        uUpdates.utilityType = value as UtilityType;
        uUpdates.layerId = utilityLayerId(value as UtilityType);
        // Utility layers start hidden: show the new one, or the line vanishes as its type changes
        if (!engineInstance.layers.isVisible(uUpdates.layerId)) engineInstance.layers.setVisibility(uUpdates.layerId, true);
      } else if (field === 'name') {
        uUpdates.name = value;
      }
    } else if (selectedObj.type === 'zone') {
      const zUpdates = updates as Partial<ZoneObject>;
      if (field === 'name') {
        zUpdates.name = value;
      } else if (field === 'totalPopulation' || field === 'totalEmployment') {
        (zUpdates as any)[field] = Number(value);
      } else if (field === 'provenance') {
        zUpdates.provenance = value;
      }
    } else if (selectedObj.type === 'gateway') {
      const gwUpdates = updates as Partial<GatewayObject>;
      if (field === 'name' || field === 'connectedNodeId') {
        (gwUpdates as any)[field] = value;
      } else if (field === 'inboundFlows' || field === 'outboundFlows' || field === 'modeSplit' || field === 'provenance') {
        (gwUpdates as any)[field] = value;
      }
    }

    // A road edit (engine/editing/roadEdits.ts commitRoadFieldEdit): a lane change covers the scope chosen under the lane
    // controls, by default the whole carriageway (the other OSM pieces of the same road running the same way), or the
    // selected way only (LaneScopeControl.tsx)
    if (selectedObj.type === 'road') {
      const isLanes = field === 'lanesForward' || field === 'lanesBackward';
      const scope = getLaneEditScope(selectedObj.id);
      const targetId = selectedObj.id;
      const targetName = selectedObj.name;
      const done = commitRoadFieldEdit(engineInstance.objects, engineInstance.history, selectedObj as RoadObject, field, value, scope, engineInstance.simMode.roadView);
      setSelectedObj(done.selected);
      if (isLanes) {
        laneEditApplied();
        if (done.ids.length > 1 || scope === 'segment') {
          void engineInstance.objects.whenSaveSettled(targetId).then((saved) => {
            if (!saved) return;
            if (done.ids.length > 1) (window as any).showToast?.(`Lanes changed on ${done.ids.length} pieces of ${targetName || 'this road'} running this way.`, 'info');
            else if (scope === 'segment') (window as any).showToast?.('Lanes changed on the selected segment only.', 'info');
          });
        }
      }
      return;
    }

    // Apply & trigger updates
    const merged = { ...selectedObj, ...updates } as CityObject;
    // Stations sitting on a metro line (or a double-deck's metro deck) stay at its deck height when it changes: the
    // same Undo step as the height change itself
    const followers: { before: CityObject; after: CityObject }[] = [];
    if ((selectedObj.type === 'metro_line' && field === 'elevation') || (selectedObj.type === 'metro_flyover' && field === 'metroElevation')) {
      for (const st of engineInstance.objects.getAll()) {
        if (st.type !== 'metro_station') continue;
        const near = findNearestTrack(st.coordinates, [merged]);
        if (!near || near.distanceMeters > 1 || st.elevation === near.deckElevation) continue;
        followers.push({ before: st, after: { ...st, elevation: near.deckElevation } });
      }
    }
    // Coalesce per object+field so typing or dragging a slider is one Undo step
    engineInstance.history.recordUpdates([{ before: selectedObj, after: merged }, ...followers], `Update ${selectedObj.name || selectedObj.id} ${field}`, `${selectedObj.id}:${field}`);
    setSelectedObj(merged);
    engineInstance.objects.batchSaves(() => {
      engineInstance.objects.update(selectedObj.id, updates);
      for (const f of followers) engineInstance.objects.update(f.after.id, { elevation: (f.after as MetroStationObject).elevation });
    });
  };

  const handleDelete = () => {
    if (!selectedObj) return;
    setShowDeleteConfirm(true);
  };

  const handleConfirmDelete = async () => {
    if (!selectedObj) return;
    const targetId = selectedObj.id;
    const deleted = engineInstance.deleteObjectWithHistory(targetId, { allowBase: true });
    setSelectedObj(null);
    setShowDeleteConfirm(false);
    if (!deleted) return;
    const synced = await engineInstance.objects.whenDeleteSettled(targetId);
    if (synced) (window as any).showToast?.('Object deleted', 'info');
  };

  if (showFeasibility && isProposalObject(selectedObj)) {
    return <FeasibilityPanel obj={selectedObj} onBack={() => setShowFeasibility(false)} />;
  }

  return (
    <div className="w-[22rem] max-h-full rounded-2xl flex flex-col pointer-events-auto bg-slate-950/90 backdrop-blur-xl border border-white/10 shadow-2xl shadow-black/40 overflow-hidden animate-fade-in">
      <div className="px-4 pt-3.5 pb-3 border-b border-white/10 flex items-center gap-2">
        <button
          onClick={() => engineInstance.selection.clearSelection()}
          className="-ml-1 inline-flex items-center gap-1.5 px-1.5 py-1 rounded-lg text-sm text-slate-300 hover:text-white hover:bg-white/5 cursor-pointer transition"
        >
          <ArrowLeft size={16} /> Back
        </button>
        <span className="flex-1 min-w-0 text-sm text-slate-400 text-right break-words">
          {selectedObj ? `Editing ${(TYPE_LABELS as Record<string, string>)[selectedObj.type]?.toLowerCase() ?? 'object'}` : ''}
        </span>
        {selectedObj && engineInstance.objects.getById(selectedObj.id) && (
          <button
            onClick={handleDelete}
            title="Delete"
            aria-label="Delete"
            className="p-1.5 rounded-lg text-rose-300 hover:text-rose-200 hover:bg-rose-500/10 cursor-pointer transition"
          >
            <Trash2 size={16} />
          </button>
        )}
      </div>

      {/* Content */}
      <div className="flex-1 overflow-y-auto p-4 space-y-4">
        {selectedObj ? (
          <div className="space-y-4">
            {/* Identity Group */}
            <div className="bg-slate-900/30 rounded-xl p-3 border border-white/5 space-y-2">
              <div className="flex justify-between items-center text-xs text-indigo-400 uppercase font-mono">
                <span><span className="normal-case font-sans">{(TYPE_LABELS as Record<string, string>)[selectedObj.type] ?? selectedObj.type.replace(/_/g, ' ')}</span> · ID {selectedObj.id.slice(0, 8)}</span>
                <span className="bg-indigo-950/80 px-2 py-0.5 rounded text-xs border border-indigo-500/20">
                  {selectedObj.scenarioId === 'base' ? 'BASE STATE' : 'PROPOSED STATE'}
                </span>
              </div>
              <input
                type="text"
                value={isEditingBuilding && draftBuilding ? draftBuilding.name : selectedObj.name}
                disabled={selectedObj.type === 'building' && !isEditingBuilding}
                onChange={(e) => {
                  if (selectedObj.type === 'building') {
                    if (draftBuilding) setDraftBuilding({ ...draftBuilding, name: e.target.value });
                  } else {
                    handleUpdateField('name', e.target.value);
                  }
                }}
                className="w-full bg-slate-900/80 border border-slate-700/50 rounded-lg p-2 text-sm text-slate-100 font-medium focus:outline-none focus:border-indigo-500 disabled:opacity-80"
              />
            </div>

            {/* Building Specifics */}
            {selectedObj.type === 'building' && (
              isEditingBuilding && draftBuilding ? (
                <BuildingEditorDraft
                  draft={draftBuilding}
                  onUpdateDraft={(updated) => setDraftBuilding({ ...draftBuilding, ...updated })}
                  onSave={() => {
                    const finalObject = {
                      ...draftBuilding,
                      isManuallyEdited: true,
                      source: draftBuilding.source === 'OSM' ? 'OSM' : draftBuilding.source || 'manual',
                      updatedAt: new Date().toISOString()
                    } as BuildingObject;

                    engineInstance.history.recordUpdate(selectedObj, finalObject, `Edit building ${finalObject.name || finalObject.id}`);
                    engineInstance.objects.update(selectedObj.id, finalObject);
                    setSelectedObj(finalObject);
                    setIsEditingBuilding(false);
                    setDraftBuilding(null);
                  }}
                  onCancel={() => {
                    setIsEditingBuilding(false);
                    setDraftBuilding(null);
                  }}
                />
              ) : (
                <BuildingInspector
                  b={selectedObj as BuildingObject}
                  onEdit={() => {
                    setDraftBuilding(JSON.parse(JSON.stringify(selectedObj)));
                    setIsEditingBuilding(true);
                  }}
                />
              )
            )}

            {isProposalObject(selectedObj) && (
              <button
                onClick={() => setShowFeasibility(true)}
                className="w-full inline-flex items-center justify-between gap-2 rounded-xl border border-orange-400/25 bg-orange-500/10 px-3 py-2 text-sm font-semibold text-orange-100 hover:bg-orange-500/15 cursor-pointer transition"
              >
                Feasibility &amp; investigations <span aria-hidden>→</span>
              </button>
            )}
            {selectedObj.type === 'road' && (selectedObj as RoadObject).osmProvenance && <JunctionOffer road={selectedObj as RoadObject} />}
            {selectedObj.type === 'road' && !(selectedObj as RoadObject).osmProvenance && <ConnectionJunctionControls road={selectedObj as RoadObject} />}
            {(selectedObj.type === 'road' || selectedObj.type === 'flyover' || selectedObj.type === 'metro_flyover') && (
              <RoadEditor r={selectedObj as any} onUpdate={handleUpdateField} isFlyover={selectedObj.type === 'flyover' || selectedObj.type === 'metro_flyover'} />
            )}
            {selectedObj.type === 'road' && <CrossSectionPanel road={selectedObj as RoadObject} />}
            {selectedObj.type === 'road' && <BusPriorityPanel key={selectedObj.id} road={selectedObj as RoadObject} />}
            {selectedObj.type === 'road' && <RoadGapPanel road={selectedObj as RoadObject} />}
            {(selectedObj.type === 'road' || selectedObj.type === 'flyover' || selectedObj.type === 'metro_flyover') && <LevelCrossingPanel roadId={selectedObj.id} />}
            {/* Shape (PIs + radii) of line objects: roads, flyovers, metro, tunnels, utilities — renders nothing for other types */}
            <AlignmentPanel objectId={selectedObj.id} />

            {/* Flyover Feasibility Report */}
            {(selectedObj.type === 'flyover' || selectedObj.type === 'metro_flyover') && (selectedObj as any).feasibilityResult && (
              <FlyoverFeasibilityReport result={(selectedObj as any).feasibilityResult} />
            )}

            {/* Road: Flyover Impact Notice */}
            {selectedObj.type === 'road' && (selectedObj as any).flyoverImpact && (
              <FlyoverImpactNotice impact={(selectedObj as any).flyoverImpact} />
            )}

            {/* Metro Line Specifics */}
            {selectedObj.type === 'metro_line' && (
              <MetroLineEditor m={selectedObj as MetroLineObject} onUpdate={handleUpdateField} />
            )}

            {(selectedObj.type === 'metro_line' || selectedObj.type === 'metro_flyover') && <MetroCorridorPanel obj={selectedObj} />}

            {selectedObj.type === 'street_element' && <StreetElementInspector el={selectedObj as StreetElementObject} />}

            {/* Structures: viaduct type and dimensions drawn without a source */}
            {(selectedObj.type === 'metro_line' || selectedObj.type === 'metro_flyover' || selectedObj.type === 'flyover') && (
              <DrawnDimensionsSection obj={selectedObj} onUpdate={handleUpdateField} />
            )}

            {/* Metro Station Specifics */}
            {selectedObj.type === 'metro_station' && (
              <MetroStationEditor s={selectedObj as MetroStationObject} onUpdate={handleUpdateField} />
            )}

            {/* Junction Specifics */}
            {selectedObj.type === 'junction' && (
              <JunctionEditor j={selectedObj as JunctionObject} onUpdate={handleUpdateField} />
            )}

            {/* Utility Specifics */}
            {selectedObj.type === 'utility' && (
              <UtilityEditor u={selectedObj as UtilityObject} onUpdate={handleUpdateField} />
            )}

            {/* Zone Specifics */}
            {selectedObj.type === 'zone' && (
              <ZoneEditor z={selectedObj as ZoneObject} onUpdate={handleUpdateField} />
            )}

            {selectedObj.type === 'underground_alignment' && (
              <AlignmentInspector a={selectedObj as UndergroundAlignmentObject} />
            )}

            {/* Gateway Specifics */}
            {selectedObj.type === 'gateway' && (
              <GatewayEditor g={selectedObj as GatewayObject} onUpdate={handleUpdateField} />
            )}

            {/* Traffic Node Debug Specifics */}
            {selectedObj.type === ('debug_node' as any) && (
              <div className="space-y-4">
                <div className="text-xs font-bold text-slate-500 uppercase tracking-widest font-mono">
                  Traffic Node Details
                </div>
                <div className="bg-slate-900/30 border border-white/5 rounded-xl p-3 space-y-2">
                  <div className="flex justify-between text-xs">
                    <span className="text-slate-400">Node ID:</span>
                    <span className="text-slate-100 font-mono select-all">{(selectedObj as any).properties.id}</span>
                  </div>
                  <div className="flex justify-between text-xs">
                    <span className="text-slate-400">Coordinates:</span>
                    <span className="text-slate-100 font-mono">
                      {(selectedObj as any).properties.coordinates[0].toFixed(5)}, {(selectedObj as any).properties.coordinates[1].toFixed(5)}
                    </span>
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="text-xs font-bold text-slate-500 uppercase tracking-widest font-mono">
                    Incoming Segments ({ (selectedObj as any).properties.incomingSegments.length })
                  </div>
                  <div className="max-h-24 overflow-y-auto space-y-1 pr-1">
                    {(selectedObj as any).properties.incomingSegments.map((id: string) => (
                      <div key={id} className="bg-slate-900/25 border border-white/5 rounded-lg px-2.5 py-1.5 text-xs text-indigo-300 font-mono">
                        {id}
                      </div>
                    ))}
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="text-xs font-bold text-slate-500 uppercase tracking-widest font-mono">
                    Outgoing Segments ({ (selectedObj as any).properties.outgoingSegments.length })
                  </div>
                  <div className="max-h-24 overflow-y-auto space-y-1 pr-1">
                    {(selectedObj as any).properties.outgoingSegments.map((id: string) => (
                      <div key={id} className="bg-slate-900/25 border border-white/5 rounded-lg px-2.5 py-1.5 text-xs text-emerald-300 font-mono">
                        {id}
                      </div>
                    ))}
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="text-xs font-bold text-slate-500 uppercase tracking-widest font-mono">
                    Allowed Turn Movements ({ (selectedObj as any).properties.allowedMovements.length })
                  </div>
                  <div className="max-h-36 overflow-y-auto space-y-1.5 pr-1">
                    {(selectedObj as any).properties.allowedMovements.map((move: any, idx: number) => (
                      <div key={idx} className="bg-slate-900/40 border border-white/5 rounded-xl p-2.5 flex flex-col gap-1 text-xs">
                        <div className="flex justify-between">
                          <span className="text-slate-400 font-mono">{move.fromSegmentId.split('_seg_')[1] || move.fromSegmentId} &rarr; {move.toSegmentId.split('_seg_')[1] || move.toSegmentId}</span>
                          <span className="font-semibold text-slate-200 capitalize font-mono text-indigo-400">{move.direction}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* Traffic Edge Debug Specifics */}
            {selectedObj.type === ('debug_edge' as any) && (
              <div className="space-y-4">
                <div className="text-xs font-bold text-slate-500 uppercase tracking-widest font-mono">
                  Traffic Edge Details
                </div>
                <div className="bg-slate-900/30 border border-white/5 rounded-xl p-3.5 space-y-2.5 text-xs">
                  <div className="flex justify-between">
                    <span className="text-slate-400">Edge Segment ID:</span>
                    <span className="text-slate-100 font-mono select-all">{(selectedObj as any).properties.id}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Parent Road ID:</span>
                    <span className="text-slate-100 font-mono">{(selectedObj as any).properties.roadId}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Origin Node:</span>
                    <span className="text-slate-300 font-mono">{(selectedObj as any).properties.fromNodeId}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Destination Node:</span>
                    <span className="text-slate-300 font-mono">{(selectedObj as any).properties.toNodeId}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Length:</span>
                    <span className="text-slate-100">{(selectedObj as any).properties.length.toFixed(1)} meters</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Lanes:</span>
                    <span className="text-slate-100 font-mono">{(selectedObj as any).properties.lanes}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Direction:</span>
                    <span className="text-slate-100 capitalize">{(selectedObj as any).properties.direction}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Speed Limit:</span>
                    <span className="text-slate-100">{(selectedObj as any).properties.speedLimit} km/h</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Hourly Capacity:</span>
                    <span className="text-slate-100">{(selectedObj as any).properties.capacity} vehicles/hr</span>
                  </div>
                </div>
              </div>
            )}
          </div>
        ) : null}
      </div>

      <ConfirmDialog
        isOpen={showDeleteConfirm}
        title="Delete"
        message={selectedObj?.scenarioId === 'base' && !isUserBuilt(selectedObj)
          ? `Delete "${selectedObj?.name || selectedObj?.type || 'this object'}" from Current City (Base)? This removes existing city data from the base scenario. You can undo this with Ctrl+Z.`
          : `Delete "${selectedObj?.name || selectedObj?.type || 'this object'}"? You can undo this with Ctrl+Z.`}
        confirmText="Delete"
        cancelText="Cancel"
        isDestructive={true}
        onConfirm={() => { void handleConfirmDelete(); }}
        onCancel={() => setShowDeleteConfirm(false)}
      />
    </div>
  );
};

/* --- Component Editor panels for building, road, junction, utility --- */

const getBuildingCenter = (coords: [number, number, number][]): [number, number, number] => {
  if (!coords || coords.length === 0) return [73.8567, 18.5204, 0];
  let sumLon = 0;
  let sumLat = 0;
  let sumAlt = 0;
  coords.forEach(c => {
    sumLon += c[0];
    sumLat += c[1];
    sumAlt += c[2] || 0;
  });
  return [sumLon / coords.length, sumLat / coords.length, sumAlt / coords.length];
};

const BuildingInspector: React.FC<{
  b: BuildingObject;
  onEdit: () => void;
}> = ({ b, onEdit }) => {
  const [showTags, setShowTags] = useState(false);
  const originalTags = b.originalOsmTags || {};
  const tagsCount = Object.keys(originalTags).length;

  return (
    <div className="space-y-4">
      {/* Action Header */}
      <div className="flex justify-between items-center bg-slate-950/20 p-2 rounded-lg border border-white/5">
        <span className="text-xs text-indigo-400 font-semibold uppercase tracking-wider">Building Info Panel</span>
        <button
          onClick={onEdit}
          className="px-2.5 py-1 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded cursor-pointer transition flex items-center gap-1 shadow-md shadow-indigo-950/40"
        >
          Edit Building
        </button>
      </div>

      {/* Basic Metrics Grid */}
      <div className="grid grid-cols-2 gap-2 text-xs">
        <div className="bg-slate-900/40 p-2.5 rounded-lg border border-white/5 flex flex-col">
          <span className="text-xs text-slate-400 font-medium uppercase">Category</span>
          <span className="text-slate-100 font-bold capitalize mt-0.5">{b.category || b.usageType || 'Other'}</span>
        </div>
        <div className="bg-slate-900/40 p-2.5 rounded-lg border border-white/5 flex flex-col">
          <span className="text-xs text-slate-400 font-medium uppercase">State</span>
          <span className="text-slate-100 font-bold capitalize mt-0.5">{(b.state || (b.osmId ? 'existing' : 'unknown')).replace(/_/g, ' ')}</span>
        </div>
        <div className="bg-slate-900/40 p-2.5 rounded-lg border border-white/5 flex flex-col">
          <span className="text-xs text-slate-400 font-medium uppercase flex items-center gap-1.5">Floors / Height {b.valueCertainty?.floors && <CertaintyBadge certainty={b.valueCertainty.floors} />}</span>
          <span className="text-slate-100 font-bold mt-0.5">{b.floors} floors ({b.height}m)</span>
        </div>
        <div className="bg-slate-900/40 p-2.5 rounded-lg border border-white/5 flex flex-col">
          <span className="text-xs text-slate-400 font-medium uppercase">Parking Capacity</span>
          <span className="text-slate-100 font-bold mt-0.5">{b.parkingCapacity ?? b.parkingSpaces ?? 0} cars</span>
        </div>
      </div>

      {/* Capacities */}
      <div className="bg-slate-900/30 rounded-xl p-3 border border-white/5 space-y-2">
        <span className="text-xs text-indigo-400 uppercase font-mono flex items-center justify-between">Planning Capacities {b.valueCertainty?.population === 'hypothetical' ? <SourceBadge source="hypothetical" /> : <SourceBadge source="estimated" />}</span>
        <div className="text-xs space-y-1.5">
          {(b.category === 'residential' || !b.category) && (
            <div className="flex justify-between border-b border-white/5 pb-1">
              <span className="text-slate-400">Residents:</span>
              <span className="text-slate-200 font-bold">{b.residents ?? b.population}</span>
            </div>
          )}
          {(b.category !== 'residential') && (
            <div className="flex justify-between border-b border-white/5 pb-1">
              <span className="text-slate-400">Employees:</span>
              <span className="text-slate-200 font-bold">{b.employees ?? 0}</span>
            </div>
          )}
          {(b.category === 'school' || b.category === 'college') && (
            <div className="flex justify-between border-b border-white/5 pb-1">
              <span className="text-slate-400">Students:</span>
              <span className="text-slate-200 font-bold">{b.students ?? 0}</span>
            </div>
          )}
          {(b.category === 'hospital') && (
            <div className="flex justify-between border-b border-white/5 pb-1">
              <span className="text-slate-400">Patients:</span>
              <span className="text-slate-200 font-bold">{b.patients ?? 0}</span>
            </div>
          )}
          <div className="flex justify-between">
            <span className="text-slate-400">Visitors/Day:</span>
            <span className="text-slate-200 font-bold">{b.visitorsPerDay ?? 'Unknown'}</span>
          </div>
          {b.nearestEdgeId && (
            <div className="flex justify-between border-t border-white/5 pt-1.5 mt-1.5">
              <span className="text-slate-400 font-semibold">Snapped Edge:</span>
              <span className="text-indigo-400 font-mono font-bold select-all">{b.nearestEdgeId}</span>
            </div>
          )}
          {b.accessNodeId && (
            <div className="flex justify-between">
              <span className="text-slate-400 font-semibold">Access Node:</span>
              <span className="text-indigo-400 font-mono font-bold select-all">{b.accessNodeId}</span>
            </div>
          )}
        </div>
      </div>

      {/* Entrances */}
      <div className="bg-slate-900/30 rounded-xl p-3 border border-white/5 space-y-2">
        <span className="text-xs text-indigo-400 uppercase font-mono block">Building Access Points</span>
        <div className="text-sm space-y-1.5 font-mono text-right">
          <div className="flex justify-between items-center">
            <span className="text-slate-400 font-sans text-xs">Main:</span>
            <span className="text-slate-200">
              {b.accessPoints?.mainEntrance ? `[${b.accessPoints.mainEntrance[0].toFixed(5)}, ${b.accessPoints.mainEntrance[1].toFixed(5)}]` : 'Not Set'}
            </span>
          </div>
          <div className="flex justify-between items-center">
            <span className="text-slate-400 font-sans text-xs">Vehicle:</span>
            <span className="text-slate-200">
              {b.accessPoints?.vehicleEntrance ? `[${b.accessPoints.vehicleEntrance[0].toFixed(5)}, ${b.accessPoints.vehicleEntrance[1].toFixed(5)}]` : 'Not Set'}
            </span>
          </div>
          <div className="flex justify-between items-center">
            <span className="text-slate-400 font-sans text-xs">Service:</span>
            <span className="text-slate-200">
              {b.accessPoints?.serviceEntrance ? `[${b.accessPoints.serviceEntrance[0].toFixed(5)}, ${b.accessPoints.serviceEntrance[1].toFixed(5)}]` : 'Not Set'}
            </span>
          </div>
        </div>
      </div>

      {/* Activity Profile */}
      <div className="bg-slate-900/30 rounded-xl p-3 border border-white/5 space-y-2">
        <span className="text-xs text-indigo-400 uppercase font-mono block">Traffic Activity Profile</span>
        {b.activityProfile ? (
          <div className="text-xs space-y-2.5">
            <div className="grid grid-cols-2 gap-2 border-b border-white/5 pb-1.5">
              <div>
                <span className="text-slate-400 block text-xs uppercase font-semibold">Peak Arrival</span>
                <span className="text-slate-200 font-semibold">{b.activityProfile.peakArrivalStart || 'N/A'} - {b.activityProfile.peakArrivalEnd || 'N/A'}</span>
              </div>
              <div>
                <span className="text-slate-400 block text-xs uppercase font-semibold">Peak Departure</span>
                <span className="text-slate-200 font-semibold">{b.activityProfile.peakDepartureStart || 'N/A'} - {b.activityProfile.peakDepartureEnd || 'N/A'}</span>
              </div>
            </div>
            {b.activityProfile.modeSplit && (
              <div>
                <span className="text-slate-400 block text-xs uppercase font-semibold mb-1">Mode Split (%)</span>
                <div className="grid grid-cols-3 gap-1 text-xs">
                  <div className="bg-slate-950/40 p-1 rounded text-center">
                    <span className="text-slate-400 block text-xs">Car</span>
                    <span className="text-indigo-400 font-bold">{b.activityProfile.modeSplit.car || 0}%</span>
                  </div>
                  <div className="bg-slate-950/40 p-1 rounded text-center">
                    <span className="text-slate-400 block text-xs">2-W</span>
                    <span className="text-indigo-400 font-bold">{b.activityProfile.modeSplit.twoWheeler || 0}%</span>
                  </div>
                  <div className="bg-slate-950/40 p-1 rounded text-center">
                    <span className="text-slate-400 block text-xs">Bus</span>
                    <span className="text-indigo-400 font-bold">{b.activityProfile.modeSplit.bus || 0}%</span>
                  </div>
                  <div className="bg-slate-950/40 p-1 rounded text-center">
                    <span className="text-slate-400 block text-xs">Metro</span>
                    <span className="text-indigo-400 font-bold">{b.activityProfile.modeSplit.metro || 0}%</span>
                  </div>
                  <div className="bg-slate-950/40 p-1 rounded text-center">
                    <span className="text-slate-400 block text-xs">Walk</span>
                    <span className="text-indigo-400 font-bold">{b.activityProfile.modeSplit.walk || 0}%</span>
                  </div>
                  <div className="bg-slate-950/40 p-1 rounded text-center">
                    <span className="text-slate-400 block text-xs">Other</span>
                    <span className="text-indigo-400 font-bold">{b.activityProfile.modeSplit.other || 0}%</span>
                  </div>
                </div>
              </div>
            )}

            {/* Generated Peak Trips */}
            <div className="border-t border-white/5 pt-2 space-y-1">
              <span className="text-slate-400 block text-xs uppercase font-semibold mb-1">Estimated Peak Trip Generation</span>
              <div className="grid grid-cols-2 gap-1 text-xs font-mono">
                <div className="bg-slate-950/20 px-2 py-1 rounded flex justify-between">
                  <span className="text-slate-400">AM Peak:</span>
                  <span className="text-indigo-300 font-bold">
                    {(() => {
                      const isRes = b.category === 'residential' || b.usageType === 'residential';
                      const pop = isRes ? (b.residents ?? b.population ?? 0) : 0;
                      const emp = isRes ? 0 : (b.employees ?? 0);
                      const daily = isRes ? pop * 2.2 : emp * 1.5;
                      return Math.round(daily * 0.35);
                    })()} trips
                  </span>
                </div>
                <div className="bg-slate-950/20 px-2 py-1 rounded flex justify-between">
                  <span className="text-slate-400">PM Peak:</span>
                  <span className="text-indigo-300 font-bold">
                    {(() => {
                      const isRes = b.category === 'residential' || b.usageType === 'residential';
                      const pop = isRes ? (b.residents ?? b.population ?? 0) : 0;
                      const emp = isRes ? 0 : (b.employees ?? 0);
                      const daily = isRes ? pop * 2.2 : emp * 1.5;
                      return Math.round(daily * 0.30);
                    })()} trips
                  </span>
                </div>
                <div className="bg-slate-950/20 px-2 py-1 rounded flex justify-between">
                  <span className="text-slate-400">Midday:</span>
                  <span className="text-indigo-300 font-bold">
                    {(() => {
                      const isRes = b.category === 'residential' || b.usageType === 'residential';
                      const pop = isRes ? (b.residents ?? b.population ?? 0) : 0;
                      const emp = isRes ? 0 : (b.employees ?? 0);
                      const daily = isRes ? pop * 2.2 : emp * 1.5;
                      return Math.round(daily * 0.15);
                    })()} trips
                  </span>
                </div>
                <div className="bg-slate-950/20 px-2 py-1 rounded flex justify-between">
                  <span className="text-slate-400">Night:</span>
                  <span className="text-indigo-300 font-bold">
                    {(() => {
                      const isRes = b.category === 'residential' || b.usageType === 'residential';
                      const pop = isRes ? (b.residents ?? b.population ?? 0) : 0;
                      const emp = isRes ? 0 : (b.employees ?? 0);
                      const daily = isRes ? pop * 2.2 : emp * 1.5;
                      return Math.round(daily * 0.05);
                    })()} trips
                  </span>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <span className="text-xs text-slate-500 italic block">No custom activity profile set.</span>
        )}
      </div>

      {/* Notes */}
      {b.notes && (
        <div className="bg-slate-900/30 rounded-xl p-3 border border-white/5">
          <span className="text-xs text-indigo-400 uppercase font-mono block mb-0.5">Notes</span>
          <p className="text-xs text-slate-300 whitespace-pre-wrap">{b.notes}</p>
        </div>
      )}

      {/* Provenance Metadata */}
      <div className="bg-slate-900/30 rounded-xl p-3 border border-white/5 space-y-2">
        <div className="flex justify-between items-center">
          <span className="text-xs text-indigo-400 uppercase font-mono">Provenance Data</span>
          <span className="text-xs bg-slate-800 px-2 py-0.5 rounded text-slate-300 font-semibold border border-white/5 uppercase">
            {b.isManuallyEdited ? 'Manually Edited' : 'Original Data'}
          </span>
        </div>
        <div className="text-xs space-y-1.5">
          <div className="flex justify-between">
            <span className="text-slate-400">Data Source:</span>
            <span className="text-slate-200 capitalize font-medium">{b.source === 'manual' ? 'Drawn by hand' : b.source || (b.osmId ? 'OSM' : 'Unknown')}</span>
          </div>
          {b.osmId && (
            <div className="flex justify-between">
              <span className="text-slate-400">OSM ID:</span>
              <a
                href={`https://www.openstreetmap.org/way/${b.osmId}`}
                target="_blank"
                rel="noreferrer"
                className="text-indigo-400 hover:underline font-mono"
              >
                {b.osmId}
              </a>
            </div>
          )}
        </div>

        {/* Expandable Tags */}
        {tagsCount > 0 && (
          <div className="mt-2 pt-2 border-t border-white/5">
            <button
              onClick={() => setShowTags(!showTags)}
              className="text-xs text-indigo-400 hover:text-indigo-300 font-semibold uppercase flex items-center gap-1 cursor-pointer"
            >
              {showTags ? 'Hide Original Tags' : `Show Original Tags (${tagsCount})`}
            </button>
            {showTags && (
              <div className="mt-2 bg-slate-950/60 p-2 rounded border border-white/5 font-mono text-xs text-slate-300 overflow-x-auto max-h-40 overflow-y-auto space-y-1">
                {Object.entries(originalTags).map(([k, v]) => (
                  <div key={k} className="flex gap-2">
                    <span className="text-indigo-400">{k}:</span>
                    <span className="text-slate-200">"{v}"</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

const BuildingEditorDraft: React.FC<{
  draft: BuildingObject;
  onUpdateDraft: (updated: Partial<BuildingObject>) => void;
  onSave: () => void;
  onCancel: () => void;
}> = ({ draft, onUpdateDraft, onSave, onCancel }) => {

  const handleCoordinateChange = (
    type: 'mainEntrance' | 'vehicleEntrance' | 'serviceEntrance',
    coordIndex: number,
    val: string
  ) => {
    const num = parseFloat(val);
    const currentPoints = draft.accessPoints || {};
    const currentCoord = currentPoints[type] || [0, 0, 0];
    const newCoord = [...currentCoord] as [number, number, number];
    newCoord[coordIndex] = isNaN(num) ? 0 : num;

    onUpdateDraft({
      accessPoints: {
        ...currentPoints,
        [type]: newCoord
      }
    });
  };

  const handleSetToCenter = (type: 'mainEntrance' | 'vehicleEntrance' | 'serviceEntrance') => {
    const center = getBuildingCenter(draft.coordinates);
    onUpdateDraft({
      accessPoints: {
        ...(draft.accessPoints || {}),
        [type]: center
      }
    });
  };

  const handleClearEntrance = (type: 'mainEntrance' | 'vehicleEntrance' | 'serviceEntrance') => {
    const currentPoints = { ...(draft.accessPoints || {}) };
    delete currentPoints[type];
    onUpdateDraft({ accessPoints: currentPoints });
  };

  const handleModeSplitChange = (mode: BuildingSplitKey, val: string) => {
    const currentProfile = draft.activityProfile || {};
    // Shares are a distribution: changing one rescales the rest so the total stays 100%
    const modeSplit = rebalanceSplit(currentProfile.modeSplit || {}, BUILDING_SPLIT_KEYS, mode, parseInt(val) || 0);
    onUpdateDraft({ activityProfile: { ...currentProfile, modeSplit } });
  };

  const handleClearModeSplit = () => {
    const { modeSplit: _removed, ...rest } = draft.activityProfile || {};
    onUpdateDraft({ activityProfile: rest });
  };

  const handleTripGenChange = (field: string, val: string) => {
    const num = parseInt(val) || 0;
    const currentProfile = draft.activityProfile || {};
    const currentGen = currentProfile.tripGeneration || {};
    onUpdateDraft({
      activityProfile: {
        ...currentProfile,
        tripGeneration: {
          ...currentGen,
          [field]: num
        }
      }
    });
  };

  return (
    <div className="space-y-4 text-xs">
      <div className="flex items-center justify-between border-b border-white/5 pb-2 bg-slate-950/20 p-2 rounded-lg">
        <span className="text-xs text-indigo-400 font-bold uppercase">Editing Mode</span>
        <div className="flex gap-1.5">
          <button
            onClick={onCancel}
            className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold rounded cursor-pointer transition text-xs"
          >
            Cancel
          </button>
          <button
            onClick={onSave}
            className="px-2.5 py-1 bg-green-600 hover:bg-green-500 text-white font-semibold rounded cursor-pointer transition text-xs"
          >
            Save
          </button>
        </div>
      </div>

      {/* Category & State */}
      <div className="grid grid-cols-2 gap-2">
        <div className="flex flex-col gap-1">
          <label className="text-xs text-slate-400 uppercase font-semibold">Category</label>
          <select
            value={draft.category || 'other'}
            onChange={(e) => onUpdateDraft({ category: e.target.value as BuildingCategory })}
            className="bg-slate-900 border border-slate-700/50 rounded-lg p-2 text-slate-200 focus:outline-none"
          >
            <option value="residential">Residential</option>
            <option value="office">Office</option>
            <option value="IT">IT Block</option>
            <option value="commercial">Commercial</option>
            <option value="retail">Retail</option>
            <option value="industrial">Industrial</option>
            <option value="hospital">Hospital</option>
            <option value="school">School</option>
            <option value="college">College / Univ</option>
            <option value="hotel">Hotel</option>
            <option value="government">Government</option>
            <option value="mixed_use">Mixed Use</option>
            <option value="other">Other</option>
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <label className="text-xs text-slate-400 uppercase font-semibold">State</label>
          <select
            value={draft.state || 'existing'}
            onChange={(e) => onUpdateDraft({ state: e.target.value as BuildingState })}
            className="bg-slate-900 border border-slate-700/50 rounded-lg p-2 text-slate-200 focus:outline-none"
          >
            <option value="existing">Existing</option>
            <option value="under_construction">Under Construction</option>
            <option value="proposed">Proposed</option>
          </select>
        </div>
      </div>

      {/* Height / Floors */}
      <div className="grid grid-cols-2 gap-2 bg-slate-950/40 p-2.5 rounded-lg border border-white/5">
        <div className="flex flex-col gap-1">
          <label className="text-xs text-slate-400 uppercase font-semibold flex items-center gap-1.5">Floors {draft.valueCertainty?.floors && <CertaintyBadge certainty={draft.valueCertainty.floors} />}</label>
          <input
            type="number"
            value={draft.floors}
            onChange={(e) => {
              const f = Math.max(1, parseInt(e.target.value) || 1);
              onUpdateDraft({ floors: f, height: f * 3 });
            }}
            className="bg-slate-900 border border-slate-700/50 rounded-lg p-1.5 text-slate-200 focus:outline-none"
          />
        </div>
        <div className="flex flex-col gap-1">
          <label className="text-xs text-slate-400 uppercase font-semibold">Height (m)</label>
          <input
            type="number"
            value={draft.height}
            onChange={(e) => {
              const h = Math.max(1.0, parseFloat(e.target.value) || 3.0);
              onUpdateDraft({ height: h, floors: Math.max(1, Math.round(h / 3.0)) });
            }}
            className="bg-slate-900 border border-slate-700/50 rounded-lg p-1.5 text-slate-200 focus:outline-none"
          />
        </div>
      </div>

      {/* Specific Capacities */}
      <div className="bg-slate-900/30 rounded-xl p-3 border border-white/5 space-y-3.5">
        <span className="text-xs text-indigo-400 uppercase font-mono block">Capacity Settings</span>

        {draft.category === 'residential' && (
          <div className="flex flex-col gap-1">
            <label className="text-xs text-slate-400 uppercase font-semibold">Residents</label>
            <input
              type="number"
              value={draft.residents ?? draft.population}
              onChange={(e) => onUpdateDraft({ residents: parseInt(e.target.value) || 0 })}
              className="bg-slate-900 border border-slate-700/50 rounded-lg p-2 text-slate-200 focus:outline-none"
            />
          </div>
        )}

        {draft.category !== 'residential' && (
          <div className="flex flex-col gap-1">
            <label className="text-xs text-slate-400 uppercase font-semibold">Employees</label>
            <input
              type="number"
              value={draft.employees ?? 0}
              onChange={(e) => onUpdateDraft({ employees: parseInt(e.target.value) || 0 })}
              className="bg-slate-900 border border-slate-700/50 rounded-lg p-2 text-slate-200 focus:outline-none"
            />
          </div>
        )}

        {(draft.category === 'school' || draft.category === 'college') && (
          <div className="flex flex-col gap-1">
            <label className="text-xs text-slate-400 uppercase font-semibold">Students</label>
            <input
              type="number"
              value={draft.students ?? 0}
              onChange={(e) => onUpdateDraft({ students: parseInt(e.target.value) || 0 })}
              className="bg-slate-900 border border-slate-700/50 rounded-lg p-2 text-slate-200 focus:outline-none"
            />
          </div>
        )}

        {draft.category === 'hospital' && (
          <div className="flex flex-col gap-1">
            <label className="text-xs text-slate-400 uppercase font-semibold">Patients</label>
            <input
              type="number"
              value={draft.patients ?? 0}
              onChange={(e) => onUpdateDraft({ patients: parseInt(e.target.value) || 0 })}
              className="bg-slate-900 border border-slate-700/50 rounded-lg p-2 text-slate-200 focus:outline-none"
            />
          </div>
        )}

        <div className="grid grid-cols-2 gap-2">
          <div className="flex flex-col gap-1">
            <label className="text-xs text-slate-400 uppercase font-semibold">Visitors / Day</label>
            <input
              type="number"
              value={draft.visitorsPerDay ?? 10}
              onChange={(e) => onUpdateDraft({ visitorsPerDay: parseInt(e.target.value) || 0 })}
              className="bg-slate-900 border border-slate-700/50 rounded-lg p-2 text-slate-200 focus:outline-none"
            />
          </div>
          <div className="flex flex-col gap-1">
            <label className="text-xs text-slate-400 uppercase font-semibold">Parking Cap (cars)</label>
            <input
              type="number"
              value={draft.parkingCapacity ?? draft.parkingSpaces}
              onChange={(e) => onUpdateDraft({ parkingCapacity: parseInt(e.target.value) || 0 })}
              className="bg-slate-900 border border-slate-700/50 rounded-lg p-2 text-slate-200 focus:outline-none"
            />
          </div>
        </div>
      </div>

      {/* Connection / Entrances */}
      <div className="bg-slate-900/30 rounded-xl p-3 border border-white/5 space-y-3">
        <span className="text-xs text-indigo-400 uppercase font-mono block font-semibold">Access Coordinates (Lng/Lat)</span>

        {(['mainEntrance', 'vehicleEntrance', 'serviceEntrance'] as const).map(type => {
          const coord = draft.accessPoints?.[type] || [0, 0, 0];
          const hasCoord = !!draft.accessPoints?.[type];
          return (
            <div key={type} className="space-y-1 border-b border-white/5 pb-2 last:border-b-0 last:pb-0">
              <div className="flex justify-between items-center text-xs text-slate-400 font-semibold uppercase">
                <span>{type.replace('Entrance', ' Entrance')}</span>
                <div className="flex gap-1.5 text-xs">
                  <button
                    onClick={() => handleSetToCenter(type)}
                    className="text-indigo-400 hover:text-indigo-300 font-medium cursor-pointer"
                  >
                    Use Center
                  </button>
                  {hasCoord && (
                    <button
                      onClick={() => handleClearEntrance(type)}
                      className="text-red-400 hover:text-red-300 font-medium cursor-pointer"
                    >
                      Clear
                    </button>
                  )}
                </div>
              </div>
              <div className="grid grid-cols-2 gap-1.5 font-mono">
                <input
                  type="number"
                  step="0.00001"
                  placeholder="Longitude"
                  value={hasCoord ? coord[0] : ''}
                  onChange={(e) => handleCoordinateChange(type, 0, e.target.value)}
                  className="bg-slate-950 border border-slate-800 rounded p-1 text-sm text-slate-200 focus:outline-none"
                />
                <input
                  type="number"
                  step="0.00001"
                  placeholder="Latitude"
                  value={hasCoord ? coord[1] : ''}
                  onChange={(e) => handleCoordinateChange(type, 1, e.target.value)}
                  className="bg-slate-950 border border-slate-800 rounded p-1 text-sm text-slate-200 focus:outline-none"
                />
              </div>
            </div>
          );
        })}
      </div>

      {/* Activity Profile */}
      <div className="bg-slate-900/30 rounded-xl p-3 border border-white/5 space-y-3">
        <span className="text-xs text-indigo-400 uppercase font-mono block">Peak Traffic Hours (HH:MM)</span>
        <div className="grid grid-cols-2 gap-2">
          <div className="flex flex-col gap-0.5">
            <label className="text-xs text-slate-400 uppercase">Arrival Start</label>
            <input
              type="text"
              placeholder="e.g. 08:30"
              value={draft.activityProfile?.peakArrivalStart || ''}
              onChange={(e) => onUpdateDraft({
                activityProfile: {
                  ...(draft.activityProfile || {}),
                  peakArrivalStart: e.target.value
                }
              })}
              className="bg-slate-900 border border-slate-700/50 rounded-lg p-1.5 text-slate-200 focus:outline-none"
            />
          </div>
          <div className="flex flex-col gap-0.5">
            <label className="text-xs text-slate-400 uppercase">Arrival End</label>
            <input
              type="text"
              placeholder="e.g. 09:30"
              value={draft.activityProfile?.peakArrivalEnd || ''}
              onChange={(e) => onUpdateDraft({
                activityProfile: {
                  ...(draft.activityProfile || {}),
                  peakArrivalEnd: e.target.value
                }
              })}
              className="bg-slate-900 border border-slate-700/50 rounded-lg p-1.5 text-slate-200 focus:outline-none"
            />
          </div>
          <div className="flex flex-col gap-0.5">
            <label className="text-xs text-slate-400 uppercase">Departure Start</label>
            <input
              type="text"
              placeholder="e.g. 17:30"
              value={draft.activityProfile?.peakDepartureStart || ''}
              onChange={(e) => onUpdateDraft({
                activityProfile: {
                  ...(draft.activityProfile || {}),
                  peakDepartureStart: e.target.value
                }
              })}
              className="bg-slate-900 border border-slate-700/50 rounded-lg p-1.5 text-slate-200 focus:outline-none"
            />
          </div>
          <div className="flex flex-col gap-0.5">
            <label className="text-xs text-slate-400 uppercase">Departure End</label>
            <input
              type="text"
              placeholder="e.g. 18:30"
              value={draft.activityProfile?.peakDepartureEnd || ''}
              onChange={(e) => onUpdateDraft({
                activityProfile: {
                  ...(draft.activityProfile || {}),
                  peakDepartureEnd: e.target.value
                }
              })}
              className="bg-slate-900 border border-slate-700/50 rounded-lg p-1.5 text-slate-200 focus:outline-none"
            />
          </div>
        </div>

        {/* Mode Split */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <label className="text-xs text-slate-400 uppercase font-semibold">Mode Split (%)</label>
            {draft.activityProfile?.modeSplit ? (
              <button onClick={handleClearModeSplit} className="text-xs text-slate-400 hover:text-slate-200 underline cursor-pointer">
                Use model default
              </button>
            ) : (
              <span className="text-xs text-slate-500">Model default (25/35/20/10/8/2)</span>
            )}
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            {BUILDING_SPLIT_KEYS.map(mode => (
              <div key={mode} className="flex items-center gap-1.5 bg-slate-950/40 p-1 rounded">
                <span className="text-xs text-slate-400 capitalize w-7">{mode === 'twoWheeler' ? '2W' : mode}</span>
                <input
                  type="number"
                  min="0"
                  max="100"
                  value={draft.activityProfile?.modeSplit?.[mode] ?? 0}
                  onChange={(e) => handleModeSplitChange(mode, e.target.value)}
                  className="bg-transparent text-right font-mono text-xs text-indigo-400 w-8 focus:outline-none"
                />
              </div>
            ))}
          </div>
        </div>

        {/* Trip Generation */}
        <div className="space-y-1.5 border-t border-white/5 pt-2.5">
          <label className="text-xs text-slate-400 uppercase font-semibold">Trip Generation (Daily 24h / Peak trips/h)</label>
          <div className="grid grid-cols-3 gap-1.5">
            <div className="flex flex-col bg-slate-950/40 p-1.5 rounded" title="Total 24-hour person trips (trips/day)">
              <span className="text-xs text-slate-400 block text-center">Daily (24h)</span>
              <input
                type="number"
                value={draft.activityProfile?.tripGeneration?.dailyTrips ?? 0}
                onChange={(e) => handleTripGenChange('dailyTrips', e.target.value)}
                className="bg-transparent text-center font-mono text-xs text-slate-200 focus:outline-none w-full mt-0.5"
              />
            </div>
            <div className="flex flex-col bg-slate-950/40 p-1.5 rounded" title="AM peak-hour trips per hour (trips/h)">
              <span className="text-xs text-slate-400 block text-center">AM Peak (/h)</span>
              <input
                type="number"
                value={draft.activityProfile?.tripGeneration?.amPeakTrips ?? 0}
                onChange={(e) => handleTripGenChange('amPeakTrips', e.target.value)}
                className="bg-transparent text-center font-mono text-xs text-slate-200 focus:outline-none w-full mt-0.5"
              />
            </div>
            <div className="flex flex-col bg-slate-950/40 p-1.5 rounded" title="PM peak-hour trips per hour (trips/h)">
              <span className="text-xs text-slate-400 block text-center">PM Peak (/h)</span>
              <input
                type="number"
                value={draft.activityProfile?.tripGeneration?.pmPeakTrips ?? 0}
                onChange={(e) => handleTripGenChange('pmPeakTrips', e.target.value)}
                className="bg-transparent text-center font-mono text-xs text-slate-200 focus:outline-none w-full mt-0.5"
              />
            </div>
          </div>
        </div>
      </div>

      {/* Notes */}
      <div className="flex flex-col gap-1">
        <label className="text-xs text-slate-400 uppercase font-semibold">Planner Notes</label>
        <textarea
          value={draft.notes || ''}
          onChange={(e) => onUpdateDraft({ notes: e.target.value })}
          rows={3}
          placeholder="Enter notes about building plans..."
          className="bg-slate-900 border border-slate-700/50 rounded-lg p-2 text-slate-200 focus:outline-none resize-none"
        />
      </div>
    </div>
  );
};



/** The lane controls of a road, with the lane edit scope and its preview; a flyover's are shown as they are. */
const LaneEditGroup: React.FC<{ r: RoadObject | FlyoverObject; children: React.ReactNode }> = ({ r, children }) =>
  r.type === 'road' ? <LaneScopeControl key={r.id} road={r as RoadObject}>{children}</LaneScopeControl> : <>{children}</>;

const RoadEditor: React.FC<{ r: RoadObject | FlyoverObject; onUpdate: (field: string, val: any) => void; isFlyover?: boolean }> = ({ r, onUpdate, isFlyover }) => {
  // The ramp connection check reads the city-wide graph
  useEffect(() => {
    if (isFlyover) engineInstance.requestTrafficNetwork();
  }, [isFlyover]);
  const [tick, setTick] = useState(0);
  // The city-wide graph is built in the background: until it is there the connection is "being checked", not "disconnected"
  // (p11 user test: a freshly drawn, joined flyover read "disconnected … redraw the ends" for its first seconds)
  const [, setNetTick] = useState(0);
  const networkReady = !!engineInstance.getTrafficNetwork();
  useEffect(() => {
    if (!isFlyover || networkReady) return;
    const t = setInterval(() => { if (engineInstance.getTrafficNetwork()) setNetTick(n => n + 1); }, 700);
    return () => clearInterval(t);
  }, [isFlyover, networkReady]);

  useEffect(() => {
    // If the traffic simulation is actively running, update stats every 500ms
    if (!engineInstance.simulations.isRunning('traffic')) return;
    const interval = setInterval(() => {
      setTick(t => t + 1);
    }, 500);
    return () => clearInterval(interval);
  }, [tick]);

  const firstSection = r.type === 'road' ? (r as RoadObject).sections && (r as RoadObject).sections![0] : undefined;
  const fwdLanes = firstSection ? firstSection.carriagewayA.lanes : Math.ceil(r.laneCount / (r.isOneWay ? 1 : 2));
  const bwdLanes = firstSection && firstSection.carriagewayB ? firstSection.carriagewayB.lanes : (r.isOneWay ? 0 : Math.floor(r.laneCount / 2));

  const network = engineInstance.getTrafficNetwork();
  const conn = getFlyoverConnectionStatus(r, network);
  const joins = rampJoins(r.id, conn, network, id => { const o = engineInstance.objects.getById(id) as { name?: string } | undefined; return o?.name || 'an unnamed road'; });

  const capacity = (r as any).trafficCapacity || (r.laneCount * 1000);
  const activeVehicles = engineInstance.simulations.getActiveVehicleCount(r.id);
  const vcRatio = engineInstance.simulations.getRoadCongestion(r.id, r as any);
  const currentSpeed = engineInstance.simulations.getRoadSpeed(r.id, r as any);

  // Without a running traffic simulation the counters are 0 by default, not a result: say so instead of "Free Flow" (p5-qa)
  const simLive = engineInstance.simulations.isRunning('traffic');
  let congestionState = simLive ? 'Free Flow' : 'Not simulated';
  if (simLive && vcRatio > 0.8) congestionState = 'Severe';
  else if (simLive && vcRatio > 0.4) congestionState = 'Heavy';
  else if (simLive && vcRatio > 0.1) congestionState = 'Moderate';

  return (
    <div className="space-y-3.5">
      {/* Category Dropdown */}
      <div className="flex flex-col gap-1">
        <label className="text-xs text-slate-400 uppercase font-semibold">Road Classification</label>
        <select
          value={r.roadClass}
          onChange={(e) => onUpdate('roadClass', e.target.value)}
          className="bg-slate-900 border border-slate-700/50 rounded-lg p-2 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
        >
          <option value="highway">Highway</option>
          <option value="arterial">Arterial</option>
          <option value="collector">Collector</option>
          <option value="local">Local</option>
        </select>
      </div>

      {/* Total Lanes Indicator */}
      <div className="flex justify-between items-center bg-slate-950/20 p-2 rounded border border-white/5">
        <span className="text-sm text-slate-400 uppercase font-semibold">Total Lanes</span>
        <span className="text-xs font-mono font-bold text-slate-200 bg-indigo-500/20 px-2 py-0.5 rounded border border-indigo-500/30">{r.laneCount}</span>
      </div>

      {/* Forward and backward lanes, with the scope of a lane change (roads only) */}
      <LaneEditGroup r={r}>
      {/* Forward Lanes */}
      <div className="flex flex-col gap-1" data-lane-field="lanesForward">
        <label className="text-xs text-slate-400 uppercase font-semibold">
          {r.isOneWay ? "Lanes" : "Lanes (Forward)"}
        </label>
        <select
          value={fwdLanes}
          onChange={(e) => onUpdate('lanesForward', Number(e.target.value))}
          className="bg-slate-900 border border-slate-700/50 rounded-lg p-2 text-xs text-slate-200 focus:outline-none"
        >
          <option value={1}>1 Lane</option>
          <option value={2}>2 Lanes</option>
          <option value={3}>3 Lanes</option>
          <option value={4}>4 Lanes</option>
          <option value={5}>5 Lanes</option>
          <option value={6}>6 Lanes</option>
          <option value={8}>8 Lanes</option>
        </select>
      </div>

      {/* Backward Lanes */}
      {!r.isOneWay && (
        <div className="flex flex-col gap-1" data-lane-field="lanesBackward">
          <label className="text-xs text-slate-400 uppercase font-semibold">Lanes (Backward)</label>
          <select
            value={bwdLanes}
            onChange={(e) => onUpdate('lanesBackward', Number(e.target.value))}
            className="bg-slate-900 border border-slate-700/50 rounded-lg p-2 text-xs text-slate-200 focus:outline-none"
          >
            <option value={1}>1 Lane</option>
            <option value={2}>2 Lanes</option>
            <option value={3}>3 Lanes</option>
            <option value={4}>4 Lanes</option>
            <option value={5}>5 Lanes</option>
            <option value={6}>6 Lanes</option>
            <option value={8}>8 Lanes</option>
          </select>
        </div>
      )}
      </LaneEditGroup>

      {/* Lane Width */}
      <div className="flex flex-col gap-1">
        <div className="flex justify-between items-center">
          <label className="text-xs text-slate-400 uppercase font-semibold">Lane Width (m)</label>
          <span className="text-xs text-indigo-400 font-mono">{r.laneWidth || 3.5}m</span>
        </div>
        <input
          type="range"
          min={2.5}
          max={4.5}
          step={0.1}
          value={r.laneWidth || 3.5}
          onChange={(e) => onUpdate('laneWidth', Number(e.target.value))}
          className="w-full accent-indigo-500 h-1 bg-slate-800 rounded-lg appearance-none cursor-pointer"
        />
      </div>

      {/* Divider Width */}
      {r.hasDivider && (
        <div className="flex flex-col gap-1">
          <div className="flex justify-between items-center">
            <label className="text-xs text-slate-400 uppercase font-semibold">Divider Width (m)</label>
            <span className="text-xs text-indigo-400 font-mono">{r.dividerWidth || 2.0}m</span>
          </div>
          <input
            type="range"
            min={0.5}
            max={5.0}
            step={0.1}
            value={r.dividerWidth || 2.0}
            onChange={(e) => onUpdate('dividerWidth', Number(e.target.value))}
            className="w-full accent-indigo-500 h-1 bg-slate-800 rounded-lg appearance-none cursor-pointer"
          />
        </div>
      )}

      {/* Footpath Width */}
      {r.hasFootpath && (
        <div className="flex flex-col gap-1">
          <div className="flex justify-between items-center">
            <label className="text-xs text-slate-400 uppercase font-semibold">Footpath Width (m)</label>
            <span className="text-xs text-indigo-400 font-mono">{r.footpathWidth || 1.5}m</span>
          </div>
          <input
            type="range"
            min={0.5}
            max={3.0}
            step={0.1}
            value={r.footpathWidth || 1.5}
            onChange={(e) => onUpdate('footpathWidth', Number(e.target.value))}
            className="w-full accent-indigo-500 h-1 bg-slate-800 rounded-lg appearance-none cursor-pointer"
          />
        </div>
      )}

      {/* Flyover Specific Controls */}
      {isFlyover && (
        <>
          {/* Deck Elevation */}
          <div className="flex flex-col gap-1">
            <div className="flex justify-between items-center">
              <label className="text-xs text-slate-400 uppercase font-semibold">Deck Elevation (m)</label>
              <span className="text-xs text-indigo-400 font-mono">{(r as any).elevation || 6}m</span>
            </div>
            <input
              type="range"
              min={3.0}
              max={18.0}
              step={0.5}
              value={(r as any).elevation || 6}
              onChange={(e) => onUpdate('elevation', Number(e.target.value))}
              className="w-full accent-indigo-500 h-1 bg-slate-800 rounded-lg appearance-none cursor-pointer"
            />
          </div>

          {/* Pier Spacing */}
          <div className="flex flex-col gap-1">
            <div className="flex justify-between items-center">
              <label className="text-xs text-slate-400 uppercase font-semibold">Column Spacing (m)</label>
              <span className="text-xs text-indigo-400 font-mono">{(r as any).pierSpacing || 30}m</span>
            </div>
            <input
              type="range"
              min={15.0}
              max={60.0}
              step={5.0}
              value={(r as any).pierSpacing || 30}
              onChange={(e) => onUpdate('pierSpacing', Number(e.target.value))}
              className="w-full accent-indigo-500 h-1 bg-slate-800 rounded-lg appearance-none cursor-pointer"
            />
          </div>

          {/* Metro Elevation for Double Decker */}
          {(r as any).type === 'metro_flyover' && (
            <div className="flex flex-col gap-1 mt-2">
              <div className="flex justify-between items-center">
                <label className="text-xs text-slate-400 uppercase font-semibold">Metro Elevation (m)</label>
                <span className="text-xs text-indigo-400 font-mono">{(r as any).metroElevation || 12}m</span>
              </div>
              <input
                type="range"
                min={8.0}
                max={25.0}
                step={0.5}
                value={(r as any).metroElevation || 12}
                onChange={(e) => onUpdate('metroElevation', Number(e.target.value))}
                className="w-full accent-indigo-500 h-1 bg-slate-800 rounded-lg appearance-none cursor-pointer"
              />
            </div>
          )}
        </>
      )}

      {/* Speed limit */}
      <div className="flex flex-col gap-1">
        <label className="text-xs text-slate-400 uppercase font-semibold">Speed Limit (km/h)</label>
        <input
          type="number"
          value={r.speedLimit}
          onChange={(e) => onUpdate('speedLimit', Number(e.target.value))}
          className="bg-slate-900 border border-slate-700/50 rounded-lg p-2 text-xs text-slate-200 focus:outline-none"
        />
      </div>

      {/* Toggle options */}
      <div className="bg-slate-950/40 p-3 rounded-lg border border-white/5 space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-sm text-slate-400">One Way Road</span>
          <input
            type="checkbox"
            checked={r.isOneWay}
            onChange={(e) => onUpdate('isOneWay', e.target.checked)}
            className="rounded border-slate-800 text-indigo-600 focus:ring-indigo-500 h-3.5 w-3.5 cursor-pointer"
          />
        </div>
        <div className="flex items-center justify-between">
          <span className="text-sm text-slate-400">Central Divider</span>
          <input
            type="checkbox"
            checked={r.hasDivider}
            onChange={(e) => onUpdate('hasDivider', e.target.checked)}
            className="rounded border-slate-800 text-indigo-600 focus:ring-indigo-500 h-3.5 w-3.5 cursor-pointer"
          />
        </div>
        <div className="flex items-center justify-between">
          <span className="text-sm text-slate-400">Pedestrian Footpath</span>
          <input
            type="checkbox"
            checked={r.hasFootpath}
            onChange={(e) => onUpdate('hasFootpath', e.target.checked)}
            className="rounded border-slate-800 text-indigo-600 focus:ring-indigo-500 h-3.5 w-3.5 cursor-pointer"
          />
        </div>
      </div>

      {/* Diagnostics Dashboard for Flyovers */}
      {isFlyover && (
        <div className="bg-slate-950/50 p-3 rounded-lg border border-white/5 space-y-2.5 mt-3">
          <div className="text-sm text-slate-400 uppercase font-semibold border-b border-white/5 pb-1.5 flex justify-between items-center">
            <span>Diagnostics & Simulation</span>
            <span className="text-xs text-indigo-400 font-mono">{simLive ? 'Live simulation' : 'No simulation running'}</span>
          </div>

          {/* Connection Status */}
          <div className="flex flex-col gap-1">
            <span className="text-xs text-slate-400 uppercase font-semibold">Connectivity</span>
            {!network ? (
              <span className="text-xs text-slate-400 flex items-center gap-1" data-testid="flyover-connection-checking">Checking how the ramps join the road network…</span>
            ) : conn.connected ? (
              <span className="text-xs text-emerald-400 font-medium flex items-center gap-1">
                ● Traffic connection: Connected
              </span>
            ) : (
              <span className="text-xs text-rose-400 font-medium flex flex-col gap-0.5">
                <span>▲ Flyover is disconnected from the traffic network.</span>
                <span className="text-xs text-slate-500">
                  {!conn.startConnected && !conn.endConnected
                    ? "Neither ramp end is joined to a road in the traffic network (a road nearby is not joined unless the ramp ends on it). Redraw the ends onto existing roads."
                    : !conn.startConnected
                    ? "The start ramp is not joined to a road in the traffic network."
                    : "The end ramp is not joined to a road in the traffic network."}
                </span>
              </span>
            )}
            {network && (joins.start.length > 0 || joins.end.length > 0) && (
              <span className="text-xs text-slate-400" data-testid="flyover-ramp-joins">
                Start ramp joins {joins.start.length ? joins.start.join(', ') : 'no road'} · end ramp joins {joins.end.length ? joins.end.join(', ') : 'no road'}. Check these are the roads the flyover is meant to carry.
              </span>
            )}
          </div>

          <div className="grid grid-cols-2 gap-2 text-sm">
            <div>
              <span className="text-slate-500">Deck Elevation:</span>
              <span className="text-slate-200 font-semibold block mt-0.5">{(r as any).elevation || 6}m</span>
            </div>
            <div>
              <span className="text-slate-500">Column Spacing:</span>
              <span className="text-slate-200 font-semibold block mt-0.5">{(r as any).pierSpacing || 30}m</span>
            </div>
            <div>
              <span className="text-slate-500">Lanes (Fwd / Bwd):</span>
              <span className="text-slate-200 font-semibold block mt-0.5">{fwdLanes} / {bwdLanes}</span>
            </div>
            <div>
              <span className="text-slate-500">Speed Limit:</span>
              <span className="text-slate-200 font-semibold block mt-0.5">{r.speedLimit} km/h</span>
            </div>
            <div>
              <span className="text-slate-500">Capacity:</span>
              <span className="text-slate-200 font-semibold block mt-0.5">{capacity} veh/h</span>
            </div>
            <div>
              <span className="text-slate-500">Active Vehicles:</span>
              <span className="text-indigo-400 font-bold block mt-0.5 font-mono">{simLive ? activeVehicles : '—'}</span>
            </div>
            <div>
              <span className="text-slate-500">V/C Ratio:</span>
              <span className={`${vcRatio > 0.8 ? 'text-red-400' : vcRatio > 0.4 ? 'text-orange-400' : vcRatio > 0.1 ? 'text-yellow-400' : 'text-emerald-400'} font-semibold block mt-0.5 font-mono`}>
                {simLive ? vcRatio.toFixed(2) : '—'}
              </span>
            </div>
            <div>
              <span className="text-slate-500">Avg Speed:</span>
              <span className="text-slate-200 font-semibold block mt-0.5">{simLive ? `${currentSpeed} km/h` : '—'}</span>
            </div>
          </div>

          <div className="flex flex-col gap-1 border-t border-white/5 pt-2">
            <span className="text-xs text-slate-400 uppercase font-semibold">Congestion State</span>
            <span className={`text-xs font-semibold px-2 py-0.5 rounded-md border w-fit ${
              congestionState === 'Not simulated'
                ? 'bg-slate-500/10 text-slate-400 border-slate-500/20'
                : congestionState === 'Severe'
                ? 'bg-red-500/10 text-red-400 border-red-500/20'
                : congestionState === 'Heavy'
                ? 'bg-orange-500/10 text-orange-400 border-orange-500/20'
                : congestionState === 'Moderate'
                ? 'bg-yellow-500/10 text-yellow-400 border-yellow-500/20'
                : 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
            }`}>
              {congestionState}
            </span>
          </div>

          <div className="text-xs text-slate-500 space-y-1 font-mono border-t border-white/5 pt-2">
            <div className="truncate">Start Node: {conn.startNodeId || "None"}</div>
            <div className="truncate">End Node: {conn.endNodeId || "None"}</div>
          </div>
        </div>
      )}
    </div>
  );
};

const JunctionEditor: React.FC<{ j: JunctionObject; onUpdate: (field: string, val: any) => void }> = ({ j, onUpdate }) => {
  return (
    <div className="space-y-3.5">
      <div className="flex items-center justify-between text-sm text-slate-400 bg-slate-950/40 p-3 rounded-lg border border-white/5">
        <span>Coordinate center:</span>
        <span className="font-mono text-indigo-300">[{j.coordinates[0].toFixed(4)}, {j.coordinates[1].toFixed(4)}]</span>
      </div>

      <div className="bg-slate-950/40 p-3 rounded-lg border border-white/5 space-y-3">
        <div className="flex items-center justify-between">
          <span className="text-sm text-slate-400">Traffic Signal Lights</span>
          <input
            type="checkbox"
            aria-label="Traffic signal lights"
            checked={j.hasSignals}
            onChange={(e) => onUpdate('hasSignals', e.target.checked)}
            className="rounded border-slate-800 text-indigo-600 focus:ring-indigo-500 h-3.5 w-3.5 cursor-pointer"
          />
        </div>
        <div className="flex items-center justify-between">
          <span className="text-sm text-slate-400">Crosswalks</span>
          <input
            type="checkbox"
            aria-label="Pedestrian crosswalks"
            checked={j.hasPedestrianCrossing}
            onChange={(e) => onUpdate('hasPedestrianCrossing', e.target.checked)}
            className="rounded border-slate-800 text-indigo-600 focus:ring-indigo-500 h-3.5 w-3.5 cursor-pointer"
          />
        </div>
      </div>

      {j.hasSignals && (
        <div className="flex flex-col gap-1">
          <label htmlFor="junction-cycle" className="text-xs text-slate-400 uppercase font-semibold">Full signal cycle (seconds)</label>
          <input
            id="junction-cycle"
            type="number"
            min={20}
            max={300}
            value={j.signalTiming}
            onChange={(e) => onUpdate('signalTiming', Number(e.target.value))}
            className="bg-slate-900 border border-slate-700/50 rounded-lg p-2 text-xs text-slate-200 focus:outline-none"
          />
          <p className="text-xs text-slate-500">Applied to this junction in Simulate. Green time is split between the crossing approaches.</p>
        </div>
      )}
    </div>
  );
};

/* ─── Bridge Feasibility Report Panel ───────────────────────────────────────── */

import type { FeasibilityResult, FeasibilityCheck } from '../engine/simulation/BridgeFeasibilityEngine';
import { BRIDGE_SCREEN_NOT_CHECKED, BRIDGE_SCREEN_SCOPE } from '../engine/simulation/BridgeFeasibilityEngine';
import { CertaintyBadge } from './ui/badges/CertaintyBadge';
import type { Certainty } from './ui/badges/honesty';

const statusIcon = (status: FeasibilityCheck['status']) => {
  if (status === 'pass') return '✅';
  if (status === 'warn') return '⚠️';
  if (status === 'unknown') return '❔';
  if (status === 'info') return 'ℹ️';
  return '❌';
};

const statusColor = (status: FeasibilityCheck['status']) => {
  if (status === 'pass') return 'text-emerald-400';
  if (status === 'warn') return 'text-amber-400';
  if (status === 'unknown' || status === 'info') return 'text-slate-400';
  return 'text-red-400';
};

const FlyoverFeasibilityReport: React.FC<{ result: FeasibilityResult }> = ({ result }) => {
  const [expanded, setExpanded] = React.useState(true);

  // A desk screen on mapped geometry: with no failed check it can only say "no blocker found", never "feasible".
  const failed = result.checks.filter(c => c.status === 'fail').length;
  const open = result.checks.filter(c => c.status === 'warn' || c.status === 'unknown').length;
  const overallColor = failed === 0 ? 'border-slate-500/30 bg-slate-900/40' : 'border-red-500/30 bg-red-950/20';
  const metroConflict = result.checks.some(c => c.id === 'metro_clearance' && c.status === 'warn' && /Potential conflict/.test(c.message));
  const overallLabel = result.asBuilt ? 'As-built · information only'
    : failed > 0
    ? `❌ ${failed} blocker${failed > 1 ? 's' : ''}`
    : metroConflict ? `Potential metro conflict · ${open} to check`
    : open > 0 ? `No blocker · ${open} to check` : 'No blocker found';
  const overallTextColor = failed === 0 ? (open > 0 ? 'text-amber-300' : 'text-slate-200') : 'text-red-400';
  const notChecked = result.notChecked ?? BRIDGE_SCREEN_NOT_CHECKED;

  return (
    <div className="space-y-2">
      <button
        onClick={() => setExpanded(e => !e)}
        className={`w-full rounded-xl p-3 border text-left cursor-pointer transition-all ${overallColor}`}
      >
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-bold text-slate-400 uppercase tracking-widest font-mono flex items-center gap-1.5">
            🏗️ Flyover desk check
          </span>
          <span className={`text-xs font-bold ${overallTextColor}`}>{overallLabel}</span>
        </div>
        <div className="mt-1 flex gap-3 text-[11px] text-slate-500">
          <span>Length: {result.totalFlyoverLength}m</span>
          <span title="Each ramp at the grade limit, with its vertical curves">Ramp needed: {result.rampLengthRequired}m each end</span>
          <span title="Ramp length the 3D model draws at each end, and its steepest grade">
            Modelled: {result.rampLengthAvailable.start}m{result.rampProfile ? ` · ${(result.rampProfile.modelledMaxGrade * 100).toFixed(1)} %` : ''}
          </span>
        </div>
        <div className="mt-1 text-[10px] text-slate-500" data-testid="flyover-check-scope">{result.scope ?? BRIDGE_SCREEN_SCOPE}</div>
      </button>

      {expanded && (
        <div className="space-y-1.5 pl-1">
          {/* Individual Checks */}
          {result.checks.map(check => (
            <div
              key={check.id}
              className="bg-slate-900/40 border border-white/5 rounded-lg p-2.5 text-xs space-y-0.5"
            >
              <div className="flex items-center justify-between">
                <span className="font-semibold text-slate-300 flex items-center gap-1.5">
                  <span>{statusIcon(check.status)}</span>
                  <span>{check.name}</span>
                </span>
                <span className={`text-[11px] font-bold font-mono ${statusColor(check.status)}`}>
                  {check.display ?? (check.actual == null ? '—' : `${check.actual} / ${check.required} ${check.unit}`)}
                </span>
              </div>
              <p className="text-[11px] text-slate-500 leading-relaxed">{check.message}</p>
              {check.basis && <p className="text-[10px] text-slate-600 leading-relaxed">Based on: {check.basis}</p>}
            </div>
          ))}

          <details className="bg-slate-900/40 border border-white/5 rounded-lg p-2.5 text-xs" data-testid="flyover-check-not-checked">
            <summary className="cursor-pointer font-semibold text-slate-400">Not checked ({notChecked.length})</summary>
            <ul className="mt-1 list-disc pl-4 text-[11px] text-slate-500 space-y-0.5">
              {notChecked.map(n => <li key={n}>{n}</li>)}
            </ul>
          </details>

          {/* Surface Road Impacts */}
          {result.surfaceRoadImpacts.length > 0 && (
            <div className="border-t border-white/5 pt-2 space-y-1.5">
              <div className="text-[9px] font-bold text-slate-500 uppercase tracking-widest font-mono">
                Surface Road Impact
              </div>
              {result.surfaceRoadImpacts.map(impact => (
                <div
                  key={impact.roadId}
                  className="bg-amber-950/20 border border-amber-500/20 rounded-lg p-2 text-[11px] space-y-0.5"
                >
                  <div className="flex justify-between items-center">
                    <span className="font-semibold text-amber-300 truncate max-w-[140px]">{impact.roadName}</span>
                    <span className="font-bold text-amber-400">−{impact.capacityReductionPercent}% capacity</span>
                  </div>
                  <div className="text-slate-500">
                    {impact.originalCapacity} → {impact.reducedCapacity} veh/hr
                  </div>
                  <div className="text-slate-500 leading-relaxed">{impact.reason}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

/* ─── Road: Flyover Impact Notice ────────────────────────────────────────────── */

const FlyoverImpactNotice: React.FC<{ impact: NonNullable<import('../engine/objects/types').RoadObject['flyoverImpact']> }> = ({ impact }) => (
  <div className="bg-amber-950/20 border border-amber-500/20 rounded-xl p-3 space-y-1.5 text-xs">
    <div className="font-semibold text-amber-300 flex items-center gap-1.5">
      ⚠️ Capacity Reduced by Flyover
    </div>
    <div className="text-slate-400">
      <span className="font-semibold text-slate-300">{impact.flyoverName}</span> ramp merge/weave zone reduced
      this road's capacity by <span className="font-bold text-amber-400">{impact.capacityReductionPercent}%</span>.
    </div>
    <div className="text-slate-500 text-[11px]">
      Original: {impact.originalCapacity} veh/hr → Current: {Math.round(impact.originalCapacity * (1 - impact.capacityReductionPercent / 100))} veh/hr
    </div>
    <div className="text-slate-500 text-[11px] leading-relaxed">{impact.reason}</div>
  </div>
);


