/**
 * /api/topology Response Contract & Structural Taxonomy Enforcer
 * 
 * Enforces:
 * - 5 Canonical Structural Classes: ['spillway', 'gauge', 'clyse_gate', 'polder_basin', 'tidal_outfall']
 * - Structural crest elevation constraints (crest_mAOD only present for spillways and polders; null for gauges).
 * - [RULE-CALC-01] Volumetric discharge ban.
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
  assertNoForbiddenKeys,
  validate
} from './schema_validator.js';

import { FORBIDDEN_CALC_KEYS } from './api_status_schema.js';
import {
  STAGE_PLAUSIBILITY_MIN_M,
  STAGE_PLAUSIBILITY_MAX_M
} from './ea_telemetry_schema.js';
import {
  tidalIntelligenceFieldSchema,
  validateTidalIntelligence
} from './api_tidal_intelligence_schema.js';
import {
  catchmentSaturationSchema,
  validateCatchmentSaturation
} from './catchment_saturation_schema.js';
import {
  catchmentWetnessSummarySchema,
  validateCatchmentWetness
} from './catchment_wetness_schema.js';
import {
  stationTrajectorySchema,
  trajectoriesMapSchema,
  huishCutoffMarginSchema,
  monksClyseHeadroomSchema,
  validateTrajectoryInvariants
} from './api_trajectory_schema.js';
import {
  waveLagFieldSchema,
  validateWaveLagPayload
} from './api_wave_lag_schema.js';

export const CANONICAL_STRUCTURAL_CLASSES = Object.freeze([
  'spillway',
  'gauge',
  'clyse_gate',
  'polder_basin',
  'tidal_outfall'
]);

/**
 * Topology Chain Reach Schema
 */
export const topologyChainSchema = object({
  id: string({ minLength: 1 }),
  name: string({ minLength: 1 }),
  direction: string({ minLength: 1 }),
  nodes: array(string({ minLength: 1 }), { minLength: 1 })
});

/**
 * Topology Node Schema
 */
export const topologyNodeSchema = object({
  id: string({ minLength: 1 }),
  name: string({ minLength: 1 }),
  river: string({ minLength: 1 }),
  node_type: enumValues(CANONICAL_STRUCTURAL_CLASSES),
  stage_mAOD: nullable(number({ min: STAGE_PLAUSIBILITY_MIN_M, max: STAGE_PLAUSIBILITY_MAX_M })),
  stage_local: optional(nullable(number({ min: STAGE_PLAUSIBILITY_MIN_M, max: STAGE_PLAUSIBILITY_MAX_M }))),
  unit: optional(nullable(string({ minLength: 1 }))),
  datum_offset_mAOD: optional(nullable(number())),
  is_relative_datum: optional(boolean()),
  alert_level_mAOD: optional(nullable(number())),
  alert_level_local: optional(nullable(number())),
  alert_mAOD: optional(nullable(number())),
  baseline_mAOD: optional(nullable(number())),
  crest_elevation_mAOD: optional(nullable(number())),
  crest_mAOD: optional(nullable(number())),
  sill_elevation_mAOD: optional(nullable(number())),
  ground_elevation_mAOD: optional(nullable(number())),
  max_on_record_mAOD: optional(nullable(number())),
  max_on_record_local_m: optional(nullable(number())),
  max_on_record_at: optional(nullable(isoDate({ allowSqlite: true }))),
  sensor_anomaly: optional(nullable(object({
    station_id: string({ minLength: 1 }),
    type: enumValues(['SENSOR_SLOPE_ANOMALY', 'SENSOR_STEP_RESET']),
    pill_text: string({ minLength: 1 }),
    headline: string({ minLength: 1 }),
    message: string({ minLength: 1 })
  }))),
  status: optional(string({ minLength: 1 })),
  status_code: optional(string({ minLength: 1 })),
  badge_class: optional(string({ minLength: 1 })),
  badge_label: optional(string({ minLength: 1 })),
  narrative: optional(string({ minLength: 1 })),
  has_live_telemetry: optional(boolean()),
  has_sparkline: optional(boolean()),
  trajectory: optional(stationTrajectorySchema),
  sparkline: optional(array(object({
    dateTime: isoDate({ allowSqlite: true }),
    stage_mAOD: number()
  })))
});

/**
 * /api/topology Payload Schema
 */
export const apiTopologySchema = object({
  status: string({ pattern: /^ok$/ }),
  mode: optional(enumValues(['live', 'replay'])),
  catchment_id: string({ minLength: 1 }),
  updated_at: isoDate({ allowSqlite: true }),
  chains: array(topologyChainSchema, { minLength: 1 }),
  tidal_intelligence: optional(nullable(tidalIntelligenceFieldSchema)),
  catchment_saturation: optional(nullable(catchmentSaturationSchema)),
  catchment_wetness: optional(nullable(catchmentWetnessSummarySchema)),
  trajectories: optional(trajectoriesMapSchema),
  huish_cutoff_margin: optional(huishCutoffMarginSchema),
  monks_clyse_headroom: optional(monksClyseHeadroomSchema),
  sowy_corroboration: optional(nullable(object({
    station_id: string({ minLength: 1 }),
    station_name: string({ minLength: 1 }),
    ea_gauged_value: nullable(number()),
    unit: string({ minLength: 1 }),
    is_fresh: boolean(),
    is_corroborating_diversion: boolean()
  }))),
  sensor_integrity: optional(nullable(object({
    anomalies: record(object({
      station_id: string({ minLength: 1 }),
      type: enumValues(['SENSOR_SLOPE_ANOMALY', 'SENSOR_STEP_RESET']),
      pill_text: string({ minLength: 1 }),
      headline: string({ minLength: 1 }),
      message: string({ minLength: 1 })
    })),
    upstream_references: optional(record(object({
      station_id: string({ minLength: 1 }),
      name: string({ minLength: 1 }),
      stage_mAOD: number(),
      is_fresh: boolean()
    })))
  }))),
  wave_lag: optional(nullable(waveLagFieldSchema)),
  station_flatline_hours: optional(record(number({ min: 0 })))
});

/**
 * Validates /api/topology payload
 * 
 * @param {any} payload
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateApiTopologyPayload(payload, options = {}) {
  if (!payload || typeof payload !== 'object') {
    return { valid: false, errors: ['/api/topology payload must be a non-null object'] };
  }

  const isReplayMode = payload.mode === 'replay' || options?.mode === 'replay' || Boolean(options?.allowNullStages);
  const res = validate(apiTopologySchema, payload, 'api_topology');
  const errors = [...res.errors];

  if (!payload.catchment_id || payload.catchment_id === 'somerset') {
    if (payload.tidal_intelligence === null) {
      errors.push('api_topology.tidal_intelligence: must not be null for somerset catchment');
    }
    if (payload.wave_lag === null) {
      errors.push('api_topology.wave_lag: must not be null for somerset catchment');
    }
  }

  // If payload contains nodes array, validate each node and check structural taxonomy invariants
  if (Array.isArray(payload.nodes)) {
    for (let i = 0; i < payload.nodes.length; i++) {
      const node = payload.nodes[i];
      const nodeRes = validate(topologyNodeSchema, node, `api_topology.nodes[${i}]`);
      if (!nodeRes.valid) {
        errors.push(...nodeRes.errors);
      }

      const allowNodeNull = isReplayMode && node.status === 'NO_DATA';
      if (node.datum_offset_mAOD === null || node.is_relative_datum === true) {
        if (node.stage_mAOD !== null) {
          errors.push(`api_topology.nodes[${i}] (${node.id}): relative-datum node must set stage_mAOD to null`);
        }
        if (allowNodeNull) {
          if (node.stage_local !== null && (typeof node.stage_local !== 'number' || Number.isNaN(node.stage_local))) {
            errors.push(`api_topology.nodes[${i}] (${node.id}): replay relative-datum NO_DATA node must define null or numerical stage_local`);
          }
        } else if (typeof node.stage_local !== 'number' || Number.isNaN(node.stage_local)) {
          errors.push(`api_topology.nodes[${i}] (${node.id}): relative-datum node must define numerical stage_local`);
        }
      } else if (allowNodeNull) {
        if (node.stage_mAOD !== null && (typeof node.stage_mAOD !== 'number' || Number.isNaN(node.stage_mAOD))) {
          errors.push(`api_topology.nodes[${i}] (${node.id}): replay NO_DATA node must define null or numerical stage_mAOD`);
        }
      } else if (typeof node.stage_mAOD !== 'number' || Number.isNaN(node.stage_mAOD)) {
        errors.push(`api_topology.nodes[${i}] (${node.id}): calibrated node must define numerical stage_mAOD`);
      }

      // Gauge Invariant [HYDRO-06]: pure gauges have no fixed overflow crest
      if (node.node_type === 'gauge') {
        if (node.crest_elevation_mAOD !== null && node.crest_elevation_mAOD !== undefined) {
          errors.push(`api_topology.nodes[${i}] (${node.id}): node_type "gauge" must have null or undefined crest_elevation_mAOD`);
        }
        if (node.crest_mAOD !== null && node.crest_mAOD !== undefined) {
          errors.push(`api_topology.nodes[${i}] (${node.id}): node_type "gauge" must have null or undefined crest_mAOD`);
        }
        const st = node.status || node.status_code;
        if (['OVERTOPPING', 'SUBMERGED', 'REVERSE_SPILL'].includes(st)) {
          errors.push(`api_topology.nodes[${i}] (${node.id}): node_type "gauge" cannot have overtopping status "${st}"`);
        }
      }

      // Spillway Invariant [HYDRO-07]: must define numerical crest_elevation_mAOD
      if (node.node_type === 'spillway') {
        const crest = (node.crest_elevation_mAOD !== undefined && node.crest_elevation_mAOD !== null)
          ? node.crest_elevation_mAOD
          : node.crest_mAOD;
        if (typeof crest !== 'number' || Number.isNaN(crest) || crest <= 0) {
          errors.push(`api_topology.nodes[${i}] (${node.id}): node_type "spillway" must define a positive numerical crest_elevation_mAOD`);
        }
      }

      // Clyse Gate Invariant [HYDRO-08]: must define numerical sill_elevation_mAOD
      if (node.node_type === 'clyse_gate') {
        if (typeof node.sill_elevation_mAOD !== 'number' || Number.isNaN(node.sill_elevation_mAOD) || node.sill_elevation_mAOD <= 0) {
          errors.push(`api_topology.nodes[${i}] (${node.id}): node_type "clyse_gate" must define a positive numerical sill_elevation_mAOD`);
        }
      }
    }
  }

  if (payload.tidal_intelligence !== undefined && payload.tidal_intelligence !== null) {
    errors.push(...validateTidalIntelligence(payload.tidal_intelligence, 'api_topology.tidal_intelligence').errors);
  }

  if (payload.catchment_saturation !== undefined && payload.catchment_saturation !== null) {
    errors.push(...validateCatchmentSaturation(payload.catchment_saturation, 'api_topology.catchment_saturation').errors);
  }

  if (payload.catchment_wetness !== undefined && payload.catchment_wetness !== null) {
    errors.push(...validateCatchmentWetness(payload.catchment_wetness, 'api_topology.catchment_wetness', { requireSeries: false }).errors);
  }

  if (payload.trajectories !== undefined && payload.trajectories !== null) {
    errors.push(...validateTrajectoryInvariants(payload.trajectories, 'api_topology.trajectories'));
  }

  if (payload.wave_lag !== undefined && payload.wave_lag !== null) {
    errors.push(...validateWaveLagPayload(payload.wave_lag, 'api_topology.wave_lag').errors);
  }

  // Enforce [RULE-CALC-01]
  const forbiddenErrors = assertNoForbiddenKeys(payload, FORBIDDEN_CALC_KEYS, 'api_topology');
  errors.push(...forbiddenErrors);

  return {
    valid: errors.length === 0,
    errors
  };
}
