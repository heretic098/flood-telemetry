/**
 * Observational Upstream Wave-Lag, Archive Context, Convergence, Tide-Lock Collision
 * & Relief on the Way Contract (Issue #94)
 *
 * Shared between /api/status and /api/topology ([RULE-PAR-01]).
 * Strictly enforces:
 * - [RULE-HUM-01] / [RULE-CALC-01]: ZERO predicted downstream peak heights in mAOD
 *   and ZERO volumetric discharge / cumecs. Observational timing & historical base-rates only.
 * - Causal turnaround >= 1.0h confirmation deduction (`peak_age_hours >= 1.0`).
 * - Station 52125 marked UNSURVEYED_LAG; excluded pairs/stations absent from transits.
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

export const WAVE_LAG_FORBIDDEN_KEYS = Object.freeze([
  ...FORBIDDEN_CALC_KEYS,
  'cumec',
  'discharge',
  'm3_s',
  'runoff_m3',
  'predicted_peak_maod',
  'predicted_stage_maod',
  'forecast_peak_maod',
  'downstream_predicted_maod'
]);

export const WAVE_LAG_ALLOWED_SPINE_IDS = Object.freeze([
  '52108->52109',
  '52162->52118',
  '52116->52119',
  '52119->52233',
  '52119->52120'
]);

export const archiveContextSchema = object({
  pair_id: string({ minLength: 1 }),
  total_n: number({ min: 1, integer: true }),
  band_label: string({ minLength: 1 }),
  primary_numerator: number({ min: 0, integer: true }),
  primary_denominator: number({ min: 1, integer: true }),
  primary_pct: number({ min: 0, max: 100 }),
  primary_target: string({ minLength: 1 }),
  secondary_numerator: nullable(number({ min: 0, integer: true })),
  secondary_denominator: nullable(number({ min: 1, integer: true })),
  secondary_pct: nullable(number({ min: 0, max: 100 })),
  secondary_target: nullable(string({ minLength: 1 })),
  summary_text: string({ minLength: 1 })
});

export const waveLagWindowSchema = object({
  p25_h: number({ min: 0, max: 48 }),
  median_h: nullable(number({ min: 0, max: 48 })),
  p75_h: number({ min: 0, max: 48 }),
  n: number({ min: 1, integer: true }),
  small_sample: boolean(),
  sample_note: nullable(string({ minLength: 1 })),
  dry_fallback_used: boolean(),
  storage_widening_note: nullable(string({ minLength: 1 }))
});

export const waveLagSpineSchema = object({
  pair_id: enumValues(WAVE_LAG_ALLOWED_SPINE_IDS),
  upstream_id: string({ minLength: 1 }),
  upstream_name: string({ minLength: 1 }),
  downstream_id: string({ minLength: 1 }),
  downstream_name: string({ minLength: 1 }),
  spine_group: enumValues(['tone', 'parrett']),
  catchment: string({ minLength: 1 }),
  label: string({ minLength: 1 }),
  regime_mode: enumValues(['WET', 'DRY']),
  regime_basis: enumValues(['P65_BASEFLOW', 'P65_UNAVAILABLE_DEFAULT']),
  ground_label: string({ minLength: 1 }),
  lag_window: nullable(waveLagWindowSchema),
  upstream_stage_mAOD: nullable(number()),
  downstream_stage_mAOD: nullable(number()),
  upstream_rise_24h_m: nullable(number()),
  falling_rate_cm_per_hr: nullable(number()),
  upstream_stale: optional(boolean()),
  bore_gate_suppressed: boolean(),
  bore_gate_reason: nullable(string({ minLength: 1 })),
  crest_detected: boolean(),
  in_transit: boolean(),
  peak_mAOD: nullable(number()),
  peak_at: nullable(isoDate({ allowSqlite: true })),
  peak_age_hours: nullable(number({ min: 1.0 })),
  confirmation_lag_hours: nullable(number({ min: 1.0 })),
  arrival_window_start_at: nullable(isoDate({ allowSqlite: true })),
  arrival_window_end_at: nullable(isoDate({ allowSqlite: true })),
  eta_hours_low: nullable(number({ min: 0 })),
  eta_hours_high: nullable(number({ min: 0 })),
  archive_context: nullable(archiveContextSchema),
  summary_text: nullable(string({ minLength: 1 }))
});

export const waveLagSchema = object({
  schema_version: string({ pattern: /^1\.0\.0$/ }),
  generated_at: isoDate({ allowSqlite: true }),
  regime_selector: object({
    mode: enumValues(['WET', 'DRY']),
    basis: enumValues(['P65_BASEFLOW', 'P65_UNAVAILABLE_DEFAULT']),
    api_30_mm: nullable(number({ min: 0 })),
    api_30_regime: nullable(enumValues(['DRY', 'MOIST', 'SATURATED', 'WATERLOGGED'])),
    ground_label: string({ minLength: 1 }),
    is_cold_start: boolean()
  }),
  spines: record(waveLagSpineSchema),
  active_transits: array(waveLagSpineSchema),
  langport_convergence: object({
    active: boolean(),
    arm_count: number({ min: 0, max: 3, integer: true }),
    code: enumValues(['NONE', '2-ARM_CONVERGENCE', '3-ARM_CONVERGENCE']),
    label: nullable(string({ minLength: 1 })),
    qualifying_arms: array(enumValues(['52119', '52120', '52153'])),
    rolling_window_hours: number({ min: 1, max: 12 })
  }),
  second_wave: object({
    active: boolean(),
    label: nullable(string({ minLength: 1 })),
    reloading_gauges: array(object({
      station_id: enumValues(['52108', '52109', '52162', '52116']),
      name: string({ minLength: 1 }),
      spine_group: enumValues(['tone', 'parrett']),
      stage_mAOD: number(),
      rise_6h_m: number({ min: 0 })
    })),
    by_spine: object({
      tone: boolean(),
      parrett: boolean()
    })
  }),
  tide_lock_collision: object({
    status: enumValues(['COLLISION', 'OPEN_EBB', 'NONE']),
    label: nullable(string({ minLength: 1 })),
    collisions: array(object({
      pair_id: enumValues(WAVE_LAG_ALLOWED_SPINE_IDS),
      arrival_window_start_at: isoDate({ allowSqlite: true }),
      arrival_window_end_at: isoDate({ allowSqlite: true }),
      tide_start_at: isoDate({ allowSqlite: true }),
      tide_end_at: isoDate({ allowSqlite: true }),
      storm_tail_widened: boolean(),
      storm_tail_extra_h: number({ min: 0 })
    })),
    storm_tail_widened: boolean(),
    storm_tail_extra_h: number({ min: 0 }),
    detail: nullable(string({ minLength: 1 }))
  }),
  relief_on_the_way: object({
    active: boolean(),
    scope: enumValues(['NONE', 'TONE_ONLY', 'PARRETT_ONLY', 'BOTH']),
    label: nullable(string({ minLength: 1 })),
    by_spine: object({
      tone: object({
        active: boolean(),
        trunk_elevated: boolean(),
        local_rate_6h_cm_hr: nullable(number()),
        reason: string({ minLength: 1 })
      }),
      parrett: object({
        active: boolean(),
        trunk_elevated: boolean(),
        local_rate_6h_cm_hr: nullable(number()),
        reason: string({ minLength: 1 })
      })
    })
  }),
  unsurveyed_stations: object({
    '52125': object({
      station_id: string({ pattern: /^52125$/ }),
      status: string({ pattern: /^UNSURVEYED_LAG$/ }),
      archive_rows: number({ min: 0, max: 0, integer: true })
    })
  }),
  excluded_stations: array(string({ minLength: 1 })),
  excluded_pairs: array(string({ minLength: 1 })),
  provenance: object({
    tier: string({ minLength: 1 }),
    methodology: string({ minLength: 1 }),
    is_civil_state_machine_entity: boolean()
  })
});

export const waveLagFieldSchema = optional(nullable(waveLagSchema));

/**
 * Validates wave_lag payload conformance, causal peak age (>= 1.0h),
 * 52125 exclusion, and [RULE-CALC-01] / [RULE-HUM-01] invariants.
 *
 * @param {any} payload
 * @param {string} [path='wave_lag']
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateWaveLagPayload(payload, path = 'wave_lag') {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { valid: false, errors: [`${path}: must be a non-null object`] };
  }

  const res = validate(waveLagSchema, payload, path);
  const errors = [...res.errors];

  if (payload.provenance && payload.provenance.is_civil_state_machine_entity !== false) {
    errors.push(`${path}.provenance.is_civil_state_machine_entity: must be false ([RULE-ENT-01])`);
  }

  if (payload.spines && typeof payload.spines === 'object') {
    for (const [k, sp] of Object.entries(payload.spines)) {
      if (!WAVE_LAG_ALLOWED_SPINE_IDS.includes(k)) {
        errors.push(`${path}.spines["${k}"]: excluded or unvalidated spine pair`);
      }
      if (sp && sp.crest_detected && (typeof sp.peak_age_hours !== 'number' || sp.peak_age_hours < 1.0)) {
        errors.push(`${path}.spines["${k}"].peak_age_hours: causal turnaround requires >= 1.0h confirmation deduction`);
      }
      if (sp && sp.bore_gate_suppressed && sp.in_transit) {
        errors.push(`${path}.spines["${k}"]: bore-gate suppressed crest must not be marked in_transit`);
      }
    }
  }

  if (payload.langport_convergence) {
    const lc = payload.langport_convergence;
    if (lc.active && lc.arm_count < 2) {
      errors.push(`${path}.langport_convergence: active convergence requires >= 2 qualifying arms`);
    }
    if (lc.arm_count === 2 && lc.label && lc.label.includes('3-ARM')) {
      errors.push(`${path}.langport_convergence.label: 2 qualifying arms must not label 3-ARM`);
    }
  }

  errors.push(...assertNoForbiddenKeys(payload, WAVE_LAG_FORBIDDEN_KEYS, path));

  return {
    valid: errors.length === 0,
    errors
  };
}
