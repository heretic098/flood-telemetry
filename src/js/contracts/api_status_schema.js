/**
 * /api/status Response Contract & Domain Invariant Enforcer
 * 
 * Enforces:
 * - [RULE-ENT-01]: Canonical Tripartite Entity Invariant (<asset_type, asset_id, status>)
 *   on active events.
 *   - .status: Lifecycle state strictly in ['ACTIVE', 'CLOSED'].
 *   - .to_state: Evaluated entity state strictly matching the 19 closed canonical dictionary states.
 * - [RULE-CALC-01]: Strict ban on volumetric discharge speculation (no cumecs, discharge_m3s, etc.).
 */

import {
  string,
  number,
  boolean,
  isoDate,
  enumValues,
  array,
  object,
  record,
  optional,
  nullable,
  FORBIDDEN_CALC_KEYS,
  assertNoForbiddenKeys,
  validate
} from './schema_validator.js';

import {
  rainfallSummarySchema,
  RAINFALL_FORBIDDEN_CALC_KEYS,
  validateRainfallSummaryInvariants
} from './api_rainfall_schema.js';

import {
  tidalIntelligenceFieldSchema,
  validateTidalIntelligence
} from './api_tidal_intelligence_schema.js';
import {
  soilGroundwaterContextSchema,
  validateSoilGroundwaterContext
} from './cosmos_borehole_schema.js';
import {
  catchmentSaturationSchema,
  validateCatchmentSaturation
} from './catchment_saturation_schema.js';
import {
  catchmentWetnessSummarySchema,
  validateCatchmentWetness
} from './catchment_wetness_schema.js';
import {
  trajectoriesMapSchema,
  huishCutoffMarginSchema,
  monksClyseHeadroomSchema,
  validateTrajectoryInvariants
} from './api_trajectory_schema.js';
import {
  waveLagFieldSchema,
  validateWaveLagPayload
} from './api_wave_lag_schema.js';

import { CANONICAL_ASSET_TYPES, CANONICAL_STATES } from '../db_migrations.js';

export { FORBIDDEN_CALC_KEYS };

/**
 * Camera Evidence Keyframe Schema
 * Supports optional daylight and night-vision classification (`is_daylight`, `is_night_vision`).
 */
export const cameraKeyframeSchema = object({
  phase: optional(nullable(string())),
  timestamp: optional(nullable(string())),
  target_timestamp: optional(nullable(string())),
  delta_ms: optional(nullable(number())),
  filename: optional(nullable(string())),
  image_url: optional(nullable(string())),
  image_hash: optional(nullable(string())),
  size_bytes: optional(nullable(number())),
  is_daylight: optional(nullable(boolean())),
  is_night_vision: optional(nullable(boolean())),
  solar_elevation_deg: optional(nullable(number())),
  luminance: optional(nullable(number())),
  fallback_mode: optional(nullable(string()))
});

/**
 * Canonical Tripartite Active Event Schema [RULE-ENT-01]
 */
export const activeEventSchema = object({
  asset_type: enumValues(CANONICAL_ASSET_TYPES),
  asset_id: string({ minLength: 1 }),
  status: enumValues(['ACTIVE', 'CLOSED']),
  to_state: enumValues(CANONICAL_STATES),
  severity_tier: number({ min: 1, max: 4, integer: true }),
  start_time: isoDate({ allowSqlite: true }),
  duration_seconds: number({ min: 0 }),
  from_state: optional(nullable(enumValues(CANONICAL_STATES))),
  end_time: optional(nullable(isoDate({ allowSqlite: true }))),
  trigger_stage_mAOD: optional(nullable(number())),
  peak_stage_mAOD: optional(nullable(number())),
  trigger_stage_local_m: optional(nullable(number())),
  peak_stage_local_m: optional(nullable(number())),
  stage_unit: optional(nullable(string())),
  is_relative_datum: optional(nullable(boolean())),
  peak_time: optional(nullable(isoDate({ allowSqlite: true }))),
  trigger_rate_15m_m_per_hr: optional(nullable(number())),
  trigger_rate_1h_m_per_hr: optional(nullable(number())),
  trigger_rate_3h_m_per_hr: optional(nullable(number())),
  max_rate_1h_m_per_hr: optional(nullable(number())),
  narrative: optional(nullable(string())),
  camera_id: optional(nullable(string())),
  camera_snapshot_id: optional(nullable(number({ integer: true }))),
  camera_evidence: optional(nullable(object({
    snapshot_id: optional(nullable(number({ integer: true }))),
    camera_id: optional(nullable(string())),
    camera_name: optional(nullable(string())),
    camera_description: optional(nullable(string())),
    camera_look_for: optional(nullable(string())),
    image_url: optional(nullable(string())),
    image_hash: optional(nullable(string())),
    fetched_at: optional(nullable(isoDate({ allowSqlite: true }))),
    trigger_reason: optional(nullable(string())),
    fallback_mode: optional(nullable(string())),
    keyframes: optional(nullable(object({
      start: optional(nullable(cameraKeyframeSchema)),
      peak: optional(nullable(cameraKeyframeSchema)),
      end: optional(nullable(cameraKeyframeSchema))
    }))),
    sequence_frames: optional(array(object({
      timestamp: optional(nullable(string())),
      filename: optional(nullable(string())),
      image_url: optional(nullable(string())),
      size_bytes: optional(nullable(number())),
      is_daylight: optional(nullable(boolean())),
      is_night_vision: optional(nullable(boolean()))
    })))
  }))),
  regime_signature: optional(nullable(object({
    anomaly_type: optional(string()),
    confidence: optional(string()),
    rate_1h_mh: optional(number()),
    rate_3h_mh: optional(number()),
    duration_hours: optional(number())
  })))
});

/**
 * Road Network Counts Schema
 */
export const roadCountsSchema = object({
  all: number({ min: 0, integer: true }),
  impassable: number({ min: 0, integer: true }),
  encroaching: number({ min: 0, integer: true }),
  passable: number({ min: 0, integer: true })
});

/**
 * Road Network Summary Schema
 */
export const roadSummarySchema = object({
  total: optional(number({ min: 0, integer: true })),
  all: optional(number({ min: 0, integer: true })),
  passable: number({ min: 0, integer: true }),
  encroaching: number({ min: 0, integer: true }),
  impassable: number({ min: 0, integer: true })
});

/**
 * EA Warnings Summary Schema
 */
export const eaWarningsSummarySchema = object({
  active_count: number({ min: 0, integer: true }),
  has_severe_warning: boolean(),
  has_flood_warning: boolean(),
  has_flood_alert: boolean(),
  target_areas_active: array(string({ minLength: 1 }))
});

/**
 * /api/status Payload Schema
 */
export const apiStatusSchema = object({
  status: string({ pattern: /^ok$/ }),
  catchment_id: optional(string({ minLength: 1 })),
  system_timestamps: object({
    client_poll_at: isoDate({ allowSqlite: true }),
    db_synced_at: isoDate({ allowSqlite: true }),
    latest_ea_reading_at: isoDate({ allowSqlite: true })
  }),
  global_status: object({
    counter_pill: string({ minLength: 1 }),
    banner_text: string({ minLength: 1 }),
    top_severity: number({ min: 1, max: 5, integer: true }),
    is_tide_locked: boolean()
  }),
  ea_warnings: optional(eaWarningsSummarySchema),
  rainfall_summary: optional(rainfallSummarySchema),
  catchment_saturation: optional(nullable(catchmentSaturationSchema)),
  catchment_wetness: optional(nullable(catchmentWetnessSummarySchema)),
  soil_groundwater_context: optional(nullable(soilGroundwaterContextSchema)),
  tidal_intelligence: optional(nullable(tidalIntelligenceFieldSchema)),
  trajectories: optional(trajectoriesMapSchema),
  huish_cutoff_margin: optional(huishCutoffMarginSchema),
  monks_clyse_headroom: optional(monksClyseHeadroomSchema),
  sowy_corroboration: optional(nullable(object({
    station_id: string({ minLength: 1 }),
    station_name: string({ minLength: 1 }),
    measure_id: string({ minLength: 1 }),
    source: string({ minLength: 1 }),
    licence: optional(string({ minLength: 1 })),
    distance_downstream_km: optional(number({ min: 0 })),
    quality: nullable(string()),
    ea_gauged_value: nullable(number()),
    unit: string({ minLength: 1 }),
    date_time: nullable(isoDate({ allowSqlite: true })),
    age_hours: nullable(number({ min: 0 })),
    is_fresh: boolean(),
    is_corroborating_diversion: boolean(),
    threshold_value: number({ min: 0 }),
    clear_threshold_value: optional(number({ min: 0 })),
    consecutive_above_count: number({ min: 0, integer: true })
  }))),
  sensor_integrity: optional(nullable(object({
    anomalies: record(object({
      station_id: string({ minLength: 1 }),
      type: enumValues(['SENSOR_SLOPE_ANOMALY', 'SENSOR_STEP_RESET']),
      severity: string({ minLength: 1 }),
      pill_text: string({ minLength: 1 }),
      headline: string({ minLength: 1 }),
      message: string({ minLength: 1 }),
      observed_mAOD: number(),
      detected_at: isoDate({ allowSqlite: true })
    })),
    upstream_references: optional(record(object({
      station_id: string({ minLength: 1 }),
      name: string({ minLength: 1 }),
      stage_mAOD: number(),
      date_time: isoDate({ allowSqlite: true }),
      is_fresh: boolean()
    })))
  }))),
  station_records: optional(record(nullable(object({
    mAOD: nullable(number()),
    local_m: nullable(number()),
    dateTime: nullable(isoDate({ allowSqlite: true }))
  })))),
  wave_lag: optional(nullable(waveLagFieldSchema)),
  station_flatline_hours: optional(record(number({ min: 0 }))),
  active_events: array(activeEventSchema),
  roads: object({
    counts: optional(roadCountsSchema),
    summary: optional(roadSummarySchema),
    corridors_list: array(object({
      asset_id: string({ minLength: 1 }),
      name: string({ minLength: 1 }),
      status: enumValues(['PASSABLE', 'ENCROACHING', 'IMPASSABLE']),
      stage_mAOD: nullable(number())
    }))
  })
});

/**
 * Validates an /api/status response payload for schema compliance
 * and deep [RULE-CALC-01] compliance.
 * 
 * @param {any} payload
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateApiStatusPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return { valid: false, errors: ['/api/status payload must be a non-null object'] };
  }

  // 1. Validate structured schema
  const res = validate(apiStatusSchema, payload, 'api_status');
  const errors = [...res.errors];

  if (payload.catchment_id === 'somerset') {
    if (payload.tidal_intelligence === undefined || payload.tidal_intelligence === null) {
      errors.push('api_status.tidal_intelligence: required non-null for somerset catchment');
    }
    if (payload.wave_lag === undefined || payload.wave_lag === null) {
      errors.push('api_status.wave_lag: required non-null for somerset catchment');
    }
  } else if (!payload.catchment_id) {
    if (payload.tidal_intelligence === null) {
      errors.push('api_status.tidal_intelligence: must not be null for default somerset catchment');
    }
    if (payload.wave_lag === null) {
      errors.push('api_status.wave_lag: must not be null for default somerset catchment');
    }
  }

  if (payload.roads && !payload.roads.counts && !payload.roads.summary) {
    errors.push('api_status.roads: expected either "counts" or "summary" object');
  }

  // 2. Enforce deep recursive ban on volumetric discharge keys [RULE-CALC-01]
  const forbiddenErrors = assertNoForbiddenKeys(payload, FORBIDDEN_CALC_KEYS, 'api_status');
  errors.push(...forbiddenErrors);

  if (payload.rainfall_summary !== undefined && payload.rainfall_summary !== null) {
    errors.push(...validateRainfallSummaryInvariants(payload.rainfall_summary, 'api_status.rainfall_summary'));
    const rainfallForbidden = assertNoForbiddenKeys(
      payload.rainfall_summary,
      RAINFALL_FORBIDDEN_CALC_KEYS,
      'api_status.rainfall_summary'
    );
    for (const err of rainfallForbidden) {
      if (!errors.includes(err)) errors.push(err);
    }
  }

  if (payload.tidal_intelligence !== undefined && payload.tidal_intelligence !== null) {
    errors.push(...validateTidalIntelligence(payload.tidal_intelligence, 'api_status.tidal_intelligence').errors);
  }

  if (payload.catchment_saturation !== undefined && payload.catchment_saturation !== null) {
    errors.push(...validateCatchmentSaturation(payload.catchment_saturation, 'api_status.catchment_saturation').errors);
  }

  if (payload.catchment_wetness !== undefined && payload.catchment_wetness !== null) {
    errors.push(...validateCatchmentWetness(payload.catchment_wetness, 'api_status.catchment_wetness', { requireSeries: false }).errors);
  }

  if (payload.soil_groundwater_context !== undefined && payload.soil_groundwater_context !== null) {
    errors.push(...validateSoilGroundwaterContext(payload.soil_groundwater_context, 'api_status.soil_groundwater_context').errors);
  }

  if (payload.trajectories !== undefined && payload.trajectories !== null) {
    errors.push(...validateTrajectoryInvariants(payload.trajectories, 'api_status.trajectories'));
  }

  if (payload.wave_lag !== undefined && payload.wave_lag !== null) {
    errors.push(...validateWaveLagPayload(payload.wave_lag, 'api_status.wave_lag').errors);
  }

  return {
    valid: errors.length === 0,
    errors
  };
}
