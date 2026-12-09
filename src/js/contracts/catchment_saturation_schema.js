/**
 * Catchment Saturation (API_30 "Catchment Sponge") Contract (Issue #95)
 *
 * Enforces:
 * - [RULE-SUB-01] / [RULE-PROV-01]: Purely observed 24h UTC EA TBR rain (k=0.90),
 *   equal-weighted across 4 Somerset zones (Basin_4z), OGL v3.0 attribution.
 * - [RULE-THRESH-01]: Tier 3 Heuristic (<25 DRY, 25..<50 MOIST, 50..<70 SATURATED, >=70 WATERLOGGED),
 *   with <7 valid days suppressed as COLD_START paired with 52108/52116 baseflow.
 * - [RULE-CALC-01]: Strict ban on volumetric discharge / runoff keys.
 * - [RULE-PAR-01]: Shared contract across /api/status, /api/topology, and /api/rainfall.
 */

import {
  string,
  number,
  boolean,
  enumValues,
  array,
  object,
  nullable,
  FORBIDDEN_CALC_KEYS,
  assertNoForbiddenKeys,
  validate
} from './schema_validator.js';

export const API30_REGIME_CODES = Object.freeze(['DRY', 'MOIST', 'SATURATED', 'WATERLOGGED']);
export const API30_COVERAGE_STATES = Object.freeze(['COLD_START', 'PARTIAL', 'FULL']);
export const API30_FORBIDDEN_KEYS = Object.freeze([
  ...FORBIDDEN_CALC_KEYS,
  'discharge',
  'm3_s',
  'runoff_m3'
]);

const ZONE_IDS = ['tone_upland', 'parrett_upland', 'isle_upland', 'moors_lowland'];

export const catchmentSaturationZoneSchema = object({
  id: enumValues(ZONE_IDS),
  label: string({ minLength: 1 }),
  api_30_mm: nullable(number({ min: 0 })),
  api_30_raw_mm: nullable(number({ min: 0 })),
  regime: nullable(enumValues(API30_REGIME_CODES)),
  regime_label: string({ minLength: 1 }),
  observed_days: number({ min: 0, max: 30, integer: true }),
  weight_coverage_pct: number({ min: 0, max: 100 }),
  coverage_state: enumValues(API30_COVERAGE_STATES),
  is_cold_start: boolean(),
  is_normalized: boolean()
});

export const uplandBaseflowStationSchema = object({
  station_id: enumValues(['52108', '52116']),
  name: string({ minLength: 1 }),
  stage_mAOD: nullable(number({ min: -5, max: 250 })),
  baseline_mAOD: number({ min: 0, max: 250 }),
  delta_above_baseline_m: nullable(number()),
  is_elevated: nullable(boolean())
});

export const api30DailyPointSchema = object({
  date: string({ pattern: /^\d{4}-\d{2}-\d{2}$/ }),
  basin_rain_mm: nullable(number({ min: 0 })),
  api_30_mm: nullable(number({ min: 0 })),
  regime: nullable(enumValues(API30_REGIME_CODES)),
  is_cold_start: boolean()
});

export const catchmentSaturationSchema = object({
  model: string({ pattern: /^API_30$/ }),
  decay_k: number({ min: 0.85, max: 0.92 }),
  aggregation: string({ pattern: /^Basin_4z$/ }),
  tier_classification: string({ pattern: /^TIER_3_HEURISTIC$/ }),
  api_30_mm: nullable(number({ min: 0 })),
  api_30_raw_mm: nullable(number({ min: 0 })),
  regime: nullable(enumValues(API30_REGIME_CODES)),
  regime_label: string({ minLength: 1 }),
  regime_description: string({ minLength: 1 }),
  window_days_target: number({ min: 30, max: 30, integer: true }),
  window_days_available: number({ min: 0, max: 30, integer: true }),
  valid_days_mean: number({ min: 0, max: 30, integer: true }),
  min_slots_per_valid_day: number({ min: 48, max: 48, integer: true }),
  weight_coverage_pct: number({ min: 0, max: 100 }),
  coverage_state: enumValues(API30_COVERAGE_STATES),
  is_cold_start: boolean(),
  is_normalized: boolean(),
  zones_reporting: number({ min: 0, max: 4, integer: true }),
  zones: object({
    tone_upland: catchmentSaturationZoneSchema,
    parrett_upland: catchmentSaturationZoneSchema,
    isle_upland: catchmentSaturationZoneSchema,
    moors_lowland: catchmentSaturationZoneSchema
  }),
  daily_series: array(api30DailyPointSchema),
  upland_baseflow_context: object({
    upper_tone_52108: uplandBaseflowStationSchema,
    upper_parrett_52116: uplandBaseflowStationSchema
  }),
  provenance: object({
    tier: string({ pattern: /^TIER_3_HEURISTIC$/ }),
    licence: string({ pattern: /Open Government Licence v3\.0|OGL v3\.0/ }),
    methodology: string({ minLength: 1 }),
    is_civil_state_machine_entity: boolean()
  })
});

function expectedRegimeForApi30(mm) {
  if (mm < 25.0) return 'DRY';
  if (mm < 50.0) return 'MOIST';
  if (mm < 70.0) return 'SATURATED';
  return 'WATERLOGGED';
}

/**
 * Validates a `catchment_saturation` payload block for schema conformance,
 * cold-start regime suppression, threshold parity, and [RULE-CALC-01] compliance.
 *
 * @param {any} payload
 * @param {string} [path='catchment_saturation']
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateCatchmentSaturation(payload, path = 'catchment_saturation') {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { valid: false, errors: [`${path}: must be a non-null object`] };
  }

  const res = validate(catchmentSaturationSchema, payload, path);
  const errors = [...res.errors];

  if (payload.decay_k !== 0.90) {
    errors.push(`${path}.decay_k: expected 0.90, received ${payload.decay_k}`);
  }

  if (payload.is_cold_start) {
    if (payload.coverage_state !== 'COLD_START') {
      errors.push(`${path}: is_cold_start=true requires coverage_state === 'COLD_START'`);
    }
    if (payload.regime !== null || payload.api_30_mm !== null) {
      errors.push(`${path}: COLD_START must suppress regime and api_30_mm (expected null)`);
    }
    if (typeof payload.window_days_available === 'number' && payload.window_days_available >= 7) {
      errors.push(`${path}: COLD_START requires window_days_available < 7`);
    }
  } else {
    if (payload.regime === null || typeof payload.api_30_mm !== 'number') {
      errors.push(`${path}: non-cold-start must define numeric api_30_mm and non-null regime`);
    } else {
      const expected = expectedRegimeForApi30(payload.api_30_mm);
      if (payload.regime !== expected) {
        errors.push(`${path}: api_30_mm=${payload.api_30_mm} expects regime=${expected}, got ${payload.regime}`);
      }
    }
  }

  if (payload.zones && typeof payload.zones === 'object') {
    for (const zId of ZONE_IDS) {
      const z = payload.zones[zId];
      if (!z || typeof z !== 'object') continue;
      if (z.observed_days < 7) {
        if (!z.is_cold_start || z.coverage_state !== 'COLD_START' || z.regime !== null || z.api_30_mm !== null) {
          errors.push(`${path}.zones.${zId}: observed_days < 7 must be COLD_START with null regime and api_30_mm`);
        }
      } else {
        if (z.is_cold_start || z.regime === null || typeof z.api_30_mm !== 'number') {
          errors.push(`${path}.zones.${zId}: observed_days >= 7 must define numeric api_30_mm and regime`);
        } else {
          const zExp = expectedRegimeForApi30(z.api_30_mm);
          if (z.regime !== zExp) {
            errors.push(`${path}.zones.${zId}: api_30_mm=${z.api_30_mm} expects regime=${zExp}, got ${z.regime}`);
          }
          if (z.observed_days < 21 && (!z.is_normalized || z.coverage_state !== 'PARTIAL')) {
            errors.push(`${path}.zones.${zId}: 7..20 observed_days must set is_normalized=true and coverage_state='PARTIAL'`);
          }
          if (z.observed_days >= 21 && (z.is_normalized || z.coverage_state !== 'FULL')) {
            errors.push(`${path}.zones.${zId}: >=21 observed_days must use raw API_30 (is_normalized=false, coverage_state='FULL')`);
          }
        }
      }
    }
  }

  if (Array.isArray(payload.daily_series)) {
    if (payload.daily_series.length !== 30) {
      errors.push(`${path}.daily_series: expected 30 daily points, received ${payload.daily_series.length}`);
    }
    payload.daily_series.forEach((pt, idx) => {
      if (!pt || typeof pt !== 'object') return;
      if (pt.is_cold_start) {
        if (pt.api_30_mm !== null || pt.regime !== null) {
          errors.push(`${path}.daily_series[${idx}]: is_cold_start=true requires null api_30_mm and regime`);
        }
      } else if (typeof pt.api_30_mm !== 'number' || pt.regime === null) {
        errors.push(`${path}.daily_series[${idx}]: non-cold-start requires numeric api_30_mm and non-null regime`);
      } else {
        const ptExp = expectedRegimeForApi30(pt.api_30_mm);
        if (pt.regime !== ptExp) {
          errors.push(`${path}.daily_series[${idx}]: api_30_mm=${pt.api_30_mm} expects regime=${ptExp}, got ${pt.regime}`);
        }
      }
    });
  }

  if (payload.provenance && payload.provenance.is_civil_state_machine_entity !== false) {
    errors.push(`${path}.provenance.is_civil_state_machine_entity: must be false ([RULE-ENT-01])`);
  }

  errors.push(...assertNoForbiddenKeys(payload, API30_FORBIDDEN_KEYS, path));

  return {
    valid: errors.length === 0,
    errors
  };
}
