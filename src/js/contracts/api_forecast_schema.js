/**
 * /api/forecast Response Contract & Met Office Global Spot Schema (Issue #82)
 *
 * Enforces [RULE-CALC-01] (no cumecs/discharge/predicted stage), [RULE-PROV-01]
 * ("Powered by Met Office data" attribution, segregated from EA OGL v3.0 gauges),
 * and [RULE-HUM-01] (explicit model uncertainty caveats).
 */

import {
  string,
  number,
  boolean,
  isoDate,
  enumValues,
  array,
  object,
  optional,
  nullable,
  FORBIDDEN_CALC_KEYS,
  assertNoForbiddenKeys,
  validate
} from './schema_validator.js';

export const FORECAST_ZONE_IDS = Object.freeze([
  'tone_upland',
  'parrett_upland',
  'isle_upland',
  'moors_lowland'
]);

export const FORECAST_ROLES = Object.freeze([
  'ea_raingauge_colocated',
  'estuary_surge_context',
  'valley_gap_fill'
]);

export const FORECAST_TRENDS = Object.freeze([
  'steady',
  'revised_up',
  'revised_down',
  'unavailable'
]);

export const FORECAST_STATUSES = Object.freeze([
  'live',
  'partial',
  'stale',
  'unavailable'
]);

export const FORECAST_FORBIDDEN_KEYS = Object.freeze([
  ...FORBIDDEN_CALC_KEYS,
  'discharge',
  'm3_s',
  'runoff_m3',
  'predicted_stage',
  'predicted_stage_maod',
  'forecast_stage',
  'forecast_stage_maod',
  'predicted_level',
  'forecast_level',
  'water_level_forecast',
  'river_level_forecast',
  'overtopping_forecast'
]);

export const forecastProvenanceSchema = object({
  authority: string({ minLength: 1 }),
  source_url: string({ pattern: /^https:\/\// }),
  licence: string({ pattern: /Met Office Weather DataHub Terms/ }),
  attribution: string({ pattern: /Powered by Met Office data/ }),
  model_name: string({ minLength: 1 }),
  spatial_resolution: string({ minLength: 1 }),
  cadence_hours: number({ min: 1 }),
  is_civil_state_machine_entity: boolean(),
  timestamp_convention: string({ minLength: 1 }),
  uncertainty_caveats: array(string({ minLength: 1 }), { minLength: 1 })
});

export const forecastPointSchema = object({
  point_id: string({ minLength: 1 }),
  name: string({ minLength: 1 }),
  catchment_id: string({ minLength: 1 }),
  zone_id: enumValues(FORECAST_ZONE_IDS),
  lat: number({ min: 49, max: 61 }),
  lon: number({ min: -10, max: 3 }),
  ea_raingauge_id: nullable(string({ minLength: 1 })),
  ea_river_station_id: nullable(string({ minLength: 1 })),
  role: enumValues(FORECAST_ROLES)
});

export const forecastHourlyPointSchema = object({
  timestamp: isoDate(),
  mean_mm: nullable(number({ min: 0 })),
  min_mm: nullable(number({ min: 0 })),
  max_mm: nullable(number({ min: 0 })),
  mean_rate_mm_hr: nullable(number({ min: 0 })),
  max_prob_pct: nullable(number({ min: 0, max: 100 })),
  point_count: number({ min: 0, integer: true })
});

export const forecastAccumulationTripletSchema = object({
  mean: nullable(number({ min: 0 })),
  min: nullable(number({ min: 0 })),
  max: nullable(number({ min: 0 }))
});

export const forecastRevisionTrendSchema = object({
  trend: enumValues(FORECAST_TRENDS),
  delta_mm: nullable(number()),
  prior_model_run_time: nullable(isoDate()),
  overlap_hours: number({ min: 0, integer: true })
});

export const forecastZoneSummarySchema = object({
  zone_id: string({ minLength: 1 }),
  point_count: number({ min: 0, integer: true }),
  next_6h_mm: forecastAccumulationTripletSchema,
  next_24h_mm: forecastAccumulationTripletSchema,
  next_48h_mm: forecastAccumulationTripletSchema,
  h0_6_mm: forecastAccumulationTripletSchema,
  h6_24_mm: forecastAccumulationTripletSchema,
  h24_48_mm: forecastAccumulationTripletSchema,
  peak_rate_mm_hr: nullable(number({ min: 0 })),
  max_precip_prob_pct: nullable(number({ min: 0, max: 100 })),
  max_snow_mm: nullable(number({ min: 0 })),
  min_temp_c: nullable(number({ min: -60, max: 60 })),
  freezing_risk_points: array(string({ minLength: 1 })),
  covered_hours_6h: number({ min: 0, max: 6, integer: true }),
  covered_hours_24h: number({ min: 0, max: 24, integer: true }),
  covered_hours_48h: number({ min: 0, max: 48, integer: true }),
  partial_24h: boolean(),
  partial_48h: boolean(),
  partial: boolean(),
  stale: boolean(),
  revision: forecastRevisionTrendSchema,
  hourly_series: array(forecastHourlyPointSchema)
});

export const dunballHourlyPointSchema = object({
  target_time: isoDate(),
  mslp_hpa: nullable(number({ min: 850, max: 1100 })),
  wind_speed_10m_ms: nullable(number({ min: 0, max: 120 })),
  wind_dir_deg: nullable(number({ min: 0, max: 360 })),
  wind_gust_10m_ms: nullable(number({ min: 0, max: 150 })),
  weather_code: nullable(number({ min: 0, integer: true }))
});

export const dunballEstuarySchema = object({
  point_id: string({ pattern: /^52163$/ }),
  name: string({ minLength: 1 }),
  zone_id: enumValues(FORECAST_ZONE_IDS),
  role: enumValues(FORECAST_ROLES),
  min_mslp_hpa: nullable(number({ min: 850, max: 1100 })),
  max_wind_speed_ms: nullable(number({ min: 0, max: 120 })),
  max_wind_gust_ms: nullable(number({ min: 0, max: 150 })),
  hourly: array(dunballHourlyPointSchema)
});

export const apiForecastPayloadSchema = object({
  status: enumValues(FORECAST_STATUSES),
  catchment_id: string({ minLength: 1 }),
  provenance: forecastProvenanceSchema,
  generated_at: isoDate(),
  model_run_time: nullable(isoDate()),
  fetched_at: nullable(isoDate()),
  prior_model_run_time: nullable(isoDate()),
  run_age_hours: nullable(number({ min: 0 })),
  stale: boolean(),
  partial: boolean(),
  partial_24h: boolean(),
  partial_48h: boolean(),
  freezing_risk_temp_c: number(),
  point_count: number({ min: 0, integer: true }),
  points: optional(array(forecastPointSchema)),
  basin: nullable(forecastZoneSummarySchema),
  zones: nullable(object({
    tone_upland: forecastZoneSummarySchema,
    parrett_upland: forecastZoneSummarySchema,
    isle_upland: forecastZoneSummarySchema,
    moors_lowland: forecastZoneSummarySchema
  })),
  dunball_estuary: nullable(dunballEstuarySchema)
});

/**
 * Validates an `/api/forecast` payload against schema and domain invariants.
 *
 * @param {object} payload
 * @returns {{ valid: boolean, errors: string[], data?: object }}
 */
export function validateForecastPayload(payload) {
  const res = validate(apiForecastPayloadSchema, payload);
  const errors = [...res.errors];

  const forbiddenErrors = assertNoForbiddenKeys(payload, FORECAST_FORBIDDEN_KEYS);
  if (forbiddenErrors.length > 0) {
    errors.push(...forbiddenErrors);
  }

  if (payload && typeof payload === 'object' && payload.provenance) {
    if (payload.provenance.is_civil_state_machine_entity !== false) {
      errors.push('provenance.is_civil_state_machine_entity: must be strictly false ([RULE-ENT-01])');
    }
    if (/CC\s*BY-SA|OGL\s*v3|Open Government Licence/i.test(`${payload.provenance.licence || ''} ${payload.provenance.attribution || ''}`)) {
      errors.push('provenance: Met Office Global Spot forecast must not be tagged CC BY-SA or OGL v3.0 ([RULE-PROV-01])');
    }
    const caveats = Array.isArray(payload.provenance.uncertainty_caveats)
      ? payload.provenance.uncertainty_caveats.join(' ').toLowerCase()
      : '';
    if (!caveats.includes('orographic') && !caveats.includes('convective')) {
      errors.push('provenance.uncertainty_caveats: must mention orographic or convective rainfall uncertainty ([RULE-HUM-01])');
    }
  }

  const valid = errors.length === 0;
  return {
    valid,
    errors,
    data: valid ? payload : undefined
  };
}
