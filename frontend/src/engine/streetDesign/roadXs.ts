/** What a road's stored profile says about its street, for the street design tools (at a chainage when multi-section, else the first section). */
import type { CityObject, RoadObject, RoadSectionProfile } from '../objects/types';
import { distM, projectOnLine, type LngLat } from './geom';

export interface RoadXs {
  lanesFwd: number;
  lanesBwd: number;
  laneW: number;
  hasMedian: boolean;
  medianM: number;
  /** Carriageway(s) plus median, kerb to kerb (m). */
  carriagewayM: number;
  /** Width of one direction's carriageway (m). */
  halfCarriagewayM: number;
  footpathLeftM: number;
  footpathRightM: number;
  /** Furniture / verge strip, cycle track, parking each side (m). */
  vergeLeftM: number;
  vergeRightM: number;
  parkingLeftM: number;
  parkingRightM: number;
  /** Total of the drawn strips (m) — not the available right-of-way. */
  drawnWidthM: number;
  oneWay: boolean;
}

/** The section profile covering `chainageM` along `r.coordinates`, or the first section when single-section / omitted. */
export function sectionAtChainage(r: RoadObject, chainageM?: number): RoadSectionProfile | undefined {
  const sections = r.sections;
  if (!sections?.length) return undefined;
  if (chainageM == null || !Number.isFinite(chainageM) || sections.length === 1 || r.coordinates.length < 2) return sections[0];
  let ch = 0;
  let seg = Math.max(0, r.coordinates.length - 2);
  for (let i = 0; i < r.coordinates.length - 1; i++) {
    const segLen = distM(r.coordinates[i], r.coordinates[i + 1]);
    if (chainageM <= ch + segLen + 1e-6) { seg = i; break; }
    ch += segLen;
  }
  return sections.find(s => seg >= s.startNodeIndex && seg < s.endNodeIndex)
    ?? sections.find(s => seg + 1 >= s.startNodeIndex && seg + 1 <= s.endNodeIndex)
    ?? sections[0];
}

export function roadXs(r: RoadObject, chainageM?: number): RoadXs {
  const sec = sectionAtChainage(r, chainageM);
  const laneW = (sec?.carriagewayA?.laneWidth ?? r.laneWidth ?? 3.5) || 3.5;
  const total = Math.max(1, r.laneCount || 2);
  const oneWay = !!r.isOneWay;
  const lanesFwd = sec?.carriagewayA ? sec.carriagewayA.lanes : Math.max(1, Math.ceil(total / (oneWay ? 1 : 2)));
  const lanesBwd = sec?.carriagewayB && sec.carriagewayB.lanes > 0 ? sec.carriagewayB.lanes : oneWay ? 0 : Math.max(1, Math.floor(total / 2));
  const rawMedianM = sec ? (sec.hasMedian ? sec.medianWidth ?? 0 : 0) : r.hasDivider ? r.dividerWidth ?? 0 : 0;
  // A central divider exists physically only when flagged, > 0 wide, and separating opposing lanes (two-way carriagewayB)
  const hasMedian = !oneWay && lanesBwd > 0 && (sec ? !!sec.hasMedian : !!r.hasDivider) && Number.isFinite(rawMedianM) && rawMedianM > 0;
  const medianM = hasMedian ? rawMedianM : 0;
  const L = sec?.carriagewayA?.leftRoadside, R = (sec?.carriagewayB ?? sec?.carriagewayA)?.rightRoadside;
  const fpL = L ? L.footpathWidth : r.hasFootpath ? r.footpathWidth ?? 0 : 0;
  const fpR = R ? R.footpathWidth : r.hasFootpath ? r.footpathWidth ?? 0 : 0;
  const carriagewayM = (lanesFwd + lanesBwd) * laneW + medianM;
  const side = (s?: typeof L) => (s ? s.vergeWidth + s.cycleTrackWidth : 0);
  const vL = side(L), vR = side(R), pL = L?.parkingWidth ?? 0, pR = R?.parkingWidth ?? 0;
  return { lanesFwd, lanesBwd, laneW, hasMedian, medianM, carriagewayM, halfCarriagewayM: Math.max(lanesFwd, lanesBwd) * laneW, footpathLeftM: fpL, footpathRightM: fpR,
    vergeLeftM: vL, vergeRightM: vR, parkingLeftM: pL, parkingRightM: pR, drawnWidthM: carriagewayM + fpL + fpR + vL + vR + pL + pR, oneWay };
}

/** The nearest drawable road (type road, at grade) to a point within `maxM`, with the projection. */
export function nearestRoad(objects: readonly CityObject[], at: LngLat, maxM = 30): { road: RoadObject; chainageM: number; offsetM: number; distanceM: number; dir: [number, number] } | null {
  let best: { road: RoadObject; chainageM: number; offsetM: number; distanceM: number; dir: [number, number] } | null = null;
  for (const o of objects) {
    if (o.type !== 'road' || o.coordinates.length < 2) continue;
    // A road on a bridge / flyover level is not where a crossing or a bus stop goes
    if (o.osmProvenance && (o.osmProvenance.bridge || o.osmProvenance.tunnel)) continue;
    const p = projectOnLine(o.coordinates, at);
    if (p && p.distanceM <= maxM && (!best || p.distanceM < best.distanceM)) best = { road: o, chainageM: p.chainageM, offsetM: p.offsetM, distanceM: p.distanceM, dir: p.dir };
  }
  return best;
}
