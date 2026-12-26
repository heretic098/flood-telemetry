/**
 * Trajectory, Bounded Runway, Cut-Off Margin & Flatline Suppression Schema Contract
 *
 * Shared between /api/status and /api/topology [RULE-PAR-01].
 * Strictly enforces stage/rate/duration/status only — zero volumetric keys [RULE-CALC-01].
 */

import {
  string,
  number,
  boolean,
  enumValues,
  object,
  record,
  optional,
  nullable,
  assertNoForbiddenKeys
} from './schema_validator.js';

export const TRAJECTORY_REGIMES = Object.freeze([
  'RISING_ACCELERATING',
  'RISING_DECELERATING',
  'RISING_STEADY',
  'FALLING_ACCELERATING',
  'FALLING_STALLING',
  'STEADY',
  'SUPPRESSED'
]);

export const TRAJECTORY_BADGE_TONES = Object.freeze([
  'amber',
  'amber_slate',
  'emerald',
  'sky',
  'slate'
]);

export const boundedRunwaySchema = object({
  hours: number({ min: 0, max: 36 }),
  target_mAOD: optional(nullable(number())),
  target_local_m: optional(nullable(number())),
  target_label: string({ minLength: 1 }),
  clearance_m: number({ min: 0 }),
  is_rate_estimate: boolean(),
  label: string({ minLength: 1 })
});

export const observedDrawdownBandSchema = object({
  label: string({ minLength: 1 }),
  median_cm_per_hr: number({ max: 0 }),
  p25_cm_per_hr: number({ max: 0 }),
  p75_cm_per_hr: number({ max: 0 }),
  fastest_cm_per_hr: number({ max: 0 }),
  comparison_note: string({ minLength: 1 })
});

export const stationTrajectorySchema = object({
  station_id: nullable(string({ minLength: 1 })),
  window_hours: number({ min: 1, max: 6 }),
  inflection_window_hours: number({ min: 1, max: 6 }),
  is_pumped_basin: boolean(),
  suppressed: boolean(),
  suppression_reason: nullable(enumValues(['FLATLINED', 'STALE', 'OFFLINE', 'SENSOR_ANOMALY'])),
  freshness_status: enumValues(['FRESH', 'FLATLINED', 'STALE', 'OFFLINE']),
  flatline_hours: nullable(number({ min: 0 })),
  static_stage_mAOD: nullable(number()),
  regime: enumValues(TRAJECTORY_REGIMES),
  label: string({ minLength: 1 }),
  short_label: string({ minLength: 1 }),
  detail: string({ minLength: 1 }),
  rate_m_per_hr: nullable(number()),
  rate_cm_per_hr: nullable(number()),
  prior_rate_cm_per_hr: nullable(number()),
  inflection_cm_per_hr: nullable(number()),
  is_sawtooth_cycling: boolean(),
  sawtooth_lost: boolean(),
  net_12h_m: nullable(number()),
  span_12h_m: nullable(number()),
  runway: nullable(boundedRunwaySchema),
  observed_drawdown_band: nullable(observedDrawdownBandSchema),
  badge_tone: enumValues(TRAJECTORY_BADGE_TONES)
});

export const huishCutoffMarginSchema = object({
  station_id: string({ minLength: 1 }),
  cutoff_mAOD: number(),
  stage_mAOD: nullable(number()),
  headroom_m: nullable(number()),
  is_cutoff: boolean(),
  suppressed: boolean(),
  suppression_reason: nullable(enumValues(['FLATLINED', 'STALE', 'OFFLINE', 'SENSOR_ANOMALY'])),
  closing_rate_cm_per_hr: nullable(number()),
  runway_hours: nullable(number({ min: 0, max: 36 })),
  status_label: string({ minLength: 1 }),
  provenance_note: string({ minLength: 1 })
});

export const monksClyseHeadroomSchema = object({
  upstream_station_id: string({ minLength: 1 }),
  downstream_station_id: string({ minLength: 1 }),
  suppressed: boolean(),
  suppression_reason: nullable(string({ minLength: 1 })),
  delta_h_m: nullable(number()),
  delta_h_rate_cm_per_hr: nullable(number()),
  min_delta_h_m: number(),
  shrinkage_warning: boolean(),
  status_label: string({ minLength: 1 })
});

export const trajectoriesMapSchema = record(stationTrajectorySchema);

/**
 * Validates trajectory suppression and runway bounds invariants.
 */
export function validateTrajectoryInvariants(trajectoriesMap, pathPrefix = 'trajectories') {
  const errors = [];
  if (!trajectoriesMap || typeof trajectoriesMap !== 'object') return errors;

  const forbidden = assertNoForbiddenKeys(trajectoriesMap, [
    'cumecs', 'discharge_m3s', 'm3s', 'flow_rate', 'volumetric_flow', 'megalitres_per_day'
  ], pathPrefix);
  errors.push(...forbidden);

  for (const [stationId, traj] of Object.entries(trajectoriesMap)) {
    if (!traj || typeof traj !== 'object') continue;
    const p = `${pathPrefix}["${stationId}"]`;
    if (traj.suppressed) {
      if (traj.rate_m_per_hr !== null || traj.rate_cm_per_hr !== null || traj.inflection_cm_per_hr !== null) {
        errors.push(`${p}: suppressed trajectory must null rate_m_per_hr, rate_cm_per_hr, and inflection_cm_per_hr`);
      }
      if (traj.runway !== null) {
        errors.push(`${p}: suppressed trajectory must null runway`);
      }
    }
    if (traj.runway && traj.runway.hours >= 36) {
      errors.push(`${p}.runway.hours: bounded runway must be strictly < 36h (got ${traj.runway.hours})`);
    }
  }
  return errors;
}
