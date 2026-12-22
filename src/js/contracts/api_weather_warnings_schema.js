/**
 * Met Office NSWWS Weather Warnings Contract Schema [RULE-PROV-01] [RULE-CALC-01] [RULE-ENT-01]
 *
 * Validates `/api/warnings/weather` response payloads while keeping Met Office Weather DataHub
 * warnings strictly segregated from EA OGL v3.0 alerts, radar CC BY-SA 4.0 data, and civil
 * `telemetry_events` state machines.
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

export const WEATHER_WARNING_LEVELS = Object.freeze(['YELLOW', 'AMBER', 'RED']);

export const WEATHER_WARNING_HAZARDS = Object.freeze([
  'Rain',
  'Thunderstorms',
  'Wind',
  'Snow',
  'Ice'
]);

export const WEATHER_WARNING_STATUSES = Object.freeze([
  'ACTIVE',
  'CANCELLED',
  'EXPIRED',
  'CLEARED'
]);

export const WEATHER_WARNING_TEMPORAL_STATUSES = Object.freeze([
  'ACTIVE_NOW',
  'UPCOMING',
  'EXPIRED',
  'CANCELLED'
]);

export const WEATHER_WARNING_ZONE_IDS = Object.freeze([
  'tone_upland',
  'parrett_upland',
  'isle_upland',
  'moors_lowland'
]);

export const WEATHER_WARNING_FORBIDDEN_KEYS = Object.freeze([
  ...FORBIDDEN_CALC_KEYS,
  'discharge',
  'm3_s',
  'runoff_m3'
]);

export const weatherWarningZoneCoverageSchema = object({
  zone_id: enumValues(WEATHER_WARNING_ZONE_IDS),
  label: string({ minLength: 1 }),
  catchment_id: string({ pattern: /^somerset$/ }),
  overlap_cells: number({ min: 0, integer: true }),
  total_cells: number({ min: 1, integer: true }),
  overlap_km2: number({ min: 0 }),
  coverage_pct: number({ min: 0, max: 100 })
});

export const weatherWarningItemSchema = object({
  catchment_id: string({ pattern: /^somerset$/ }),
  warning_id: string({ minLength: 1 }),
  warning_level: enumValues(WEATHER_WARNING_LEVELS),
  normalized_severity: number({ min: 1, max: 3, integer: true }),
  hazards: array(enumValues(WEATHER_WARNING_HAZARDS), { minLength: 1 }),
  raw_weather_type: optional(nullable(string())),
  is_dual_hazard: boolean(),
  warning_status: enumValues(WEATHER_WARNING_STATUSES),
  temporal_status: enumValues(WEATHER_WARNING_TEMPORAL_STATUSES),
  starts_in_hours: nullable(number({ min: 0 })),
  ends_in_hours: nullable(number({ min: 0 })),
  headline: string({ minLength: 1 }),
  summary: optional(nullable(string())),
  impact: optional(nullable(string())),
  likelihood: optional(nullable(string())),
  affected_regions: array(string()),
  affected_zones: array(enumValues(WEATHER_WARNING_ZONE_IDS)),
  zone_coverage: record(weatherWarningZoneCoverageSchema),
  max_zone_coverage_pct: number({ min: 0, max: 100 }),
  basin_overlap_km2: number({ min: 0 }),
  valid_from: isoDate({ allowSqlite: true }),
  valid_to: isoDate({ allowSqlite: true }),
  issued_at: optional(nullable(isoDate({ allowSqlite: true }))),
  public_url: optional(nullable(string({ pattern: /^https:\/\/(?:weather|www)\.metoffice\.gov\.uk\// }))),
  last_seen_at: isoDate({ allowSqlite: true }),
  cleared_at: optional(nullable(isoDate({ allowSqlite: true })))
});

export const weatherWarningsProvenanceSchema = object({
  authority: string({ minLength: 1 }),
  source_url: string({ pattern: /^https:\/\/data\.hub\.api\.metoffice\.gov\.uk\// }),
  licence: string({ pattern: /Met Office Weather DataHub Terms/ }),
  attribution: string({ pattern: /Powered by Met Office data/ }),
  is_civil_state_machine_entity: boolean(),
  overlap_method: string({ minLength: 1 }),
  min_zone_coverage_pct: number({ min: 0, max: 100 }),
  min_basin_overlap_km2: number({ min: 0 })
});

export const apiWeatherWarningsResponseSchema = object({
  status: string({ pattern: /^ok$/ }),
  generated_at: isoDate({ allowSqlite: true }),
  is_civil_state_machine_entity: boolean(),
  counts: object({
    active_now: number({ min: 0, integer: true }),
    upcoming: number({ min: 0, integer: true }),
    total_current: number({ min: 0, integer: true }),
    dual_hazard: number({ min: 0, integer: true }),
    highest_level: nullable(enumValues(WEATHER_WARNING_LEVELS)),
    highest_severity: number({ min: 0, max: 3, integer: true })
  }),
  warnings: array(weatherWarningItemSchema),
  provenance: weatherWarningsProvenanceSchema
});

/**
 * Validates `/api/warnings/weather` response payload and enforces [RULE-CALC-01],
 * [RULE-ENT-01], and Met Office DataHub attribution rules.
 *
 * @param {any} payload
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateWeatherWarningsPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return { valid: false, errors: ['api_weather_warnings: payload must be a non-null object'] };
  }

  const res = validate(apiWeatherWarningsResponseSchema, payload, 'api_weather_warnings');
  const errors = [...res.errors];

  if (payload.is_civil_state_machine_entity !== false) {
    errors.push('api_weather_warnings.is_civil_state_machine_entity: must be strictly false ([RULE-ENT-01])');
  }
  if (payload.provenance && payload.provenance.is_civil_state_machine_entity !== false) {
    errors.push('api_weather_warnings.provenance.is_civil_state_machine_entity: must be strictly false ([RULE-ENT-01])');
  }

  // Enforce Met Office DataHub licence purity (not CC BY-SA, not OGL v3.0)
  const licenceText = `${payload.provenance?.licence || ''} ${payload.provenance?.attribution || ''}`;
  if (/CC\s*BY-SA|OGL\s*v3|Open Government Licence/i.test(licenceText)) {
    errors.push('api_weather_warnings.provenance: must use Met Office Weather DataHub Terms, not CC BY-SA or OGL v3.0');
  }

  // Cross-field consistency checks
  if (Array.isArray(payload.warnings)) {
    for (let i = 0; i < payload.warnings.length; i++) {
      const w = payload.warnings[i];
      if (!w || typeof w !== 'object') continue;
      const p = `api_weather_warnings.warnings[${i}]`;
      const expectedDual = Array.isArray(w.hazards) && w.hazards.length >= 2;
      if (w.is_dual_hazard !== expectedDual) {
        errors.push(`${p}.is_dual_hazard: expected ${expectedDual} for ${w.hazards?.length || 0} hazards`);
      }
      const fromMs = Date.parse(w.valid_from);
      const toMs = Date.parse(w.valid_to);
      if (Number.isFinite(fromMs) && Number.isFinite(toMs) && toMs < fromMs) {
        errors.push(`${p}: valid_to (${w.valid_to}) precedes valid_from (${w.valid_from})`);
      }
    }
  }

  const forbiddenErrors = assertNoForbiddenKeys(payload, WEATHER_WARNING_FORBIDDEN_KEYS, 'api_weather_warnings');
  errors.push(...forbiddenErrors);

  return {
    valid: errors.length === 0,
    errors
  };
}
