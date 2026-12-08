import type { VehicleKind } from './TrafficMicroSim';

/**
 * Real Pune / PCMC travel rates used to turn building and zone activity into
 * peak-hour VEHICLE trips (the micro-simulation moves vehicles, not people).
 *
 * Before these were applied, the study demand used 2.0 daily trips per
 * resident, put 35-40% of a day's trips into a single peak hour, and counted
 * every bus passenger as a vehicle: about 20x the real peak-hour vehicle flow,
 * which gridlocked the Wakad area.
 *
 * Sources
 *  - CMP 2018: Updation/Revision of Comprehensive Mobility Plan for Pune
 *    Metropolitan Region, Final Report (2018), Exec. Summary Table 6 (per capita
 *    trip rates) and Table 7 (mode-wise distribution of motorised trips), and
 *    p. E-5 (inner-cordon peak-hour share 6.1-9.5%, average 7.8%).
 *    https://www.punemetrorail.org/download/Updation%20of%20CMP%20for%20PMR.pdf
 *  - CMP 2008: Comprehensive Mobility Plan for Pune City (PMC, 2008), Table 4.7 /
 *    Figure 4.5, average occupancy by vehicle type at the outer cordon.
 *    https://data.opencity.in/dataset/pune-comprehensive-mobility-plan
 *  - PMPML: about 1.06 million passengers on about 20,000 bus trips a day
 *    (Pune CMP 2024, reported by Down To Earth, 30 Jun 2025).
 *    https://www.downtoearth.org.in/air/how-india-moves-punes-roads-buckle-under-an-explosion-of-two-wheeler-traffic
 */
export const PUNE_TRIP_RATES = {
  /** Motorised trips per person per day, PCMC (CMP 2018 Table 6). Wakad/Hinjewadi lie in PCMC/PMR. */
  motorisedTripsPerResident: 0.87,
  /** All-mode trips per person per day, PCMC (CMP 2018 Table 6). */
  allTripsPerResident: 1.17,
  /** Share of a day's traffic in the peak hour: CMP 2018 inner-cordon average, also the profile's weekday peak (backend/data/diurnal). */
  peakHourShare: 0.078,
  /** Motorised mode shares, PCMC (CMP 2018 Table 7); company/school bus counted with bus. */
  motorisedSplit: { two_wheeler: 0.5052, auto: 0.1863, car: 0.1634, bus: 0.1275 + 0.0176 } as Partial<Record<VehicleKind, number>>,
  /** Persons per vehicle (CMP 2008 outer-cordon averages: car 2.9, two-wheeler 1.6, auto 3.8; bus: 1.06M passengers / 20,000 trips). */
  occupancy: { two_wheeler: 1.6, auto: 3.8, car: 2.9, bus: 53 } as Partial<Record<VehicleKind, number>>,
} as const;

/** Vehicles per motorised person-trip under the PCMC split and occupancies (~0.42). */
export function vehiclesPerMotorisedTrip(): number {
  let v = 0;
  for (const [k, share] of Object.entries(PUNE_TRIP_RATES.motorisedSplit)) v += (share ?? 0) / (PUNE_TRIP_RATES.occupancy[k as VehicleKind] ?? 1);
  return v;
}

/**
 * Peak-hour vehicle trips by class for `motorisedTrips` motorised person-trips
 * in the peak hour, under the PCMC split and occupancies.
 */
export function vehicleTripsByClass(motorisedTrips: number): [VehicleKind, number][] {
  return Object.entries(PUNE_TRIP_RATES.motorisedSplit).map(([k, share]) =>
    [k as VehicleKind, motorisedTrips * (share ?? 0) / (PUNE_TRIP_RATES.occupancy[k as VehicleKind] ?? 1)]);
}

/** Evidence label for cross-model demand parameters (M-20). */
export type ParameterEvidenceLabel = 'published' | 'derived' | 'assumed';

export interface SourcedParameterSet<T> {
  readonly id: string;
  readonly label: ParameterEvidenceLabel;
  readonly source: string;
  readonly values: T;
  readonly note?: string;
}

export type OccupancySetId = 'cmp2008' | 'dpr2021Screenline' | 'pmcDp2008WholeDay';

/**
 * Single sourced registry of Pune vehicle occupancies (persons/vehicle) across the
 * project-estimate model (cmp2008 default) and the city-wide synthetic model (dpr2021Screenline,
 * stored in landuse-v1/trip_rates.json as `vehicle_occupancy.recommended_for_model`).
 */
export const SOURCED_OCCUPANCY_SETS: Readonly<Record<OccupancySetId, SourcedParameterSet<Partial<Record<VehicleKind, number>>>>> = {
  cmp2008: {
    id: 'cmp2008',
    label: 'published',
    source: 'Pune CMP 2008 / StudyDemand default (PUNE_TRIP_RATES.occupancy)',
    values: PUNE_TRIP_RATES.occupancy,
  },
  dpr2021Screenline: {
    id: 'dpr2021Screenline',
    label: 'published',
    source: 'Pune Metro Phase-2 Part-1 DPR 2024 Table 3-24 (UMTC 2021 screen-line surveys; landuse-v1/trip_rates.json recommended_for_model)',
    values: { two_wheeler: 1.51, auto: 2.97, car: 2.47, bus: 26.0 },
  },
  pmcDp2008WholeDay: {
    id: 'pmcDp2008WholeDay',
    label: 'published',
    source: 'PMC Development Plan Traffic & Transportation Report 2011 Table 5.8 (whole-day 2008 survey)',
    values: { two_wheeler: 1.56, auto: 2.32, car: 2.91, bus: 35.19 },
  },
};

export type PeakShareId = 'cmp2018MotorisedPeak' | 'diurnalProfile09' | 'cmp2024Phf';

/**
 * Sourced peak-hour shares of daily traffic documented in M-20:
 * - cmp2018MotorisedPeak (0.078): StudyDemand default (`PUNE_TRIP_RATES.peakHourShare`)
 * - diurnalProfile09 (0.07463): `pune_hourly_profile_v1.json` weekday 09:00 share
 * - cmp2024Phf (0.096): CMP-2024 Table 3-13 AM peak-hour factor (09:30-10:30)
 */
export const SOURCED_PEAK_SHARES: Readonly<Record<PeakShareId, SourcedParameterSet<number>>> = {
  cmp2018MotorisedPeak: {
    id: 'cmp2018MotorisedPeak',
    label: 'published',
    source: 'Pune CMP 2018 Table 6 / p. E-5 (PUNE_TRIP_RATES.peakHourShare)',
    values: PUNE_TRIP_RATES.peakHourShare,
  },
  diurnalProfile09: {
    id: 'diurnalProfile09',
    label: 'derived',
    source: 'backend/data/diurnal/pune_hourly_profile_v1.json weekday hour 09:00 (Gunjan Chowk 2017)',
    values: 0.07463,
  },
  cmp2024Phf: {
    id: 'cmp2024Phf',
    label: 'published',
    source: 'CMP-2024 PMR Table 3-13 (09:30-10:30 morning peak-hour factor)',
    values: 0.096,
  },
};

export type TripRateSetId = 'cmp2018ProjectEstimate' | 'cmp2024Synthetic';

/** Sourced per-capita daily trip rates across project-estimate (CMP 2018) and synthetic (CMP 2024). */
export const TRIP_RATE_SETS: Readonly<Record<TripRateSetId, SourcedParameterSet<{ allModesPerResident: number; motorisedPerResident: number }>>> = {
  cmp2018ProjectEstimate: {
    id: 'cmp2018ProjectEstimate',
    label: 'published',
    source: 'Pune CMP 2018 PCMC baseline (PUNE_TRIP_RATES)',
    values: {
      allModesPerResident: PUNE_TRIP_RATES.allTripsPerResident,
      motorisedPerResident: PUNE_TRIP_RATES.motorisedTripsPerResident,
    },
  },
  cmp2024Synthetic: {
    id: 'cmp2024Synthetic',
    label: 'published',
    source: 'CMP-2024 PMR Table 2-36 / Table 2-29 (landuse-v1/trip_rates.json study_area / PCMC / PMC)',
    values: {
      allModesPerResident: 1.32,
      motorisedPerResident: 0.9,
    },
    note: 'PCMC matches 1.17 all-modes / 0.87 motorised; PMC is 1.30 / 0.95; study_area is 1.32 / 0.90.',
  },
};

/** Compute vehicles per motorised person trip for any occupancy set in `SOURCED_OCCUPANCY_SETS`. */
export function vehiclesPerMotorisedTripFor(
  occupancySet: OccupancySetId = 'cmp2008',
  motorisedSplit: Partial<Record<VehicleKind, number>> = PUNE_TRIP_RATES.motorisedSplit,
): number {
  const occ = SOURCED_OCCUPANCY_SETS[occupancySet].values;
  let v = 0;
  for (const [k, share] of Object.entries(motorisedSplit)) {
    v += (share ?? 0) / (occ[k as VehicleKind] ?? 1);
  }
  return v;
}
