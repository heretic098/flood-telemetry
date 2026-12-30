/**
 * Soil Moisture (UKCEH COSMOS-UK) & Dorset Chalk Borehole Context Contract (Issue #96)
 *
 * Enforces:
 * - [RULE-PROV-01]: OGL v3.0 attribution, UKCEH "Last 10 days unchecked" caveat,
 *   and explicit exclusion of inactive `TADHM`.
 * - [RULE-ENT-01]: Ambient environmental sensors (`is_civil_state_machine_entity: false`).
 * - [RULE-CALC-01]: Strict ban on volumetric discharge / runoff speculation.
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

export const COSMOS_ACTIVE_SITE_IDS = Object.freeze(['NWYKE', 'SYDLG']);
export const DORSET_BOREHOLE_IDS = Object.freeze(['44239', '44240', '44237', '44236']);

export const cosmosDailyPointSchema = object({
  date: isoDate({ allowSqlite: true }),
  cosmos_vwc_pct: nullable(number({ min: 0, max: 100 })),
  pe_mm: nullable(number({ min: -5, max: 50 })),
  precip_mm: nullable(number({ min: 0, max: 500 })),
  is_unchecked_qc_window: boolean()
});

export const cosmosCalibration4yrSchema = object({
  min_pct: number({ min: 0, max: 100 }),
  p25_pct: number({ min: 0, max: 100 }),
  p50_pct: number({ min: 0, max: 100 }),
  p75_pct: number({ min: 0, max: 100 }),
  p90_pct: number({ min: 0, max: 100 }),
  max_pct: number({ min: 0, max: 100 }),
  latest_percentile: nullable(number({ min: 0, max: 100, integer: true })),
  band_code: nullable(enumValues(['DRY_LOW', 'TYPICAL', 'WET_WINTER', 'SATURATED'])),
  drying_label: nullable(string({ minLength: 1 }))
});

export const cosmosSiteSchema = object({
  site_id: enumValues(COSMOS_ACTIVE_SITE_IDS),
  name: string({ minLength: 1 }),
  region: string({ minLength: 1 }),
  hydro_role: string({ minLength: 1 }),
  altitude_mASL: number(),
  lat: number({ min: -90, max: 90 }),
  long: number({ min: -180, max: 180 }),
  latest_observed_date: nullable(isoDate({ allowSqlite: true })),
  latest_vwc_pct: nullable(number({ min: 0, max: 100 })),
  latest_vwc_date: nullable(isoDate({ allowSqlite: true })),
  latest_pe_mm_day: nullable(number({ min: -5, max: 50 })),
  latest_pe_date: nullable(isoDate({ allowSqlite: true })),
  latest_precip_mm: nullable(number({ min: 0, max: 500 })),
  mean_vwc_7d_pct: nullable(number({ min: 0, max: 100 })),
  mean_pe_7d_mm_day: nullable(number({ min: -5, max: 50 })),
  is_unchecked_qc_window: boolean(),
  age_days: nullable(number({ min: 0, integer: true })),
  is_stale: boolean(),
  history_days_cached: number({ min: 0, integer: true }),
  calibration_4yr: optional(nullable(cosmosCalibration4yrSchema)),
  series_daily: array(cosmosDailyPointSchema)
});

export const cosmosProvenanceSchema = object({
  authority: string({ minLength: 1 }),
  source_url: string({ pattern: /^https:\/\// }),
  api_url: string({ pattern: /^https:\/\// }),
  licence: string({ pattern: /Open Government Licence v3\.0|OGL v3\.0/ }),
  licence_url: string({ pattern: /^https:\/\// }),
  attribution: string({ pattern: /OGL v3\.0|Open Government Licence v3\.0/ }),
  qc_caveat: string({ pattern: /Last 10 days unchecked/i }),
  excluded_sites: array(string({ minLength: 1 })),
  excluded_note: string({ minLength: 1 }),
  sensor_classification: string({ pattern: /^ambient_environmental_sensor$/ }),
  is_civil_state_machine_entity: boolean()
});

export const boreholeStationSchema = object({
  station_id: enumValues(DORSET_BOREHOLE_IDS),
  name: string({ minLength: 1 }),
  aquifer: string({ minLength: 1 }),
  measure_id: string({ minLength: 1 }),
  lat: number({ min: -90, max: 90 }),
  long: number({ min: -180, max: 180 }),
  latest_timestamp: nullable(isoDate({ allowSqlite: true })),
  level_mAOD: nullable(number({ min: 0, max: 250 })),
  delta_24h_m: nullable(number()),
  delta_7d_m: optional(nullable(number())),
  typical_range_low_mAOD: number(),
  typical_range_high_mAOD: number(),
  range_band: enumValues(['BELOW_TYPICAL', 'WITHIN_TYPICAL', 'ABOVE_TYPICAL', 'UNAVAILABLE']),
  age_minutes: nullable(number({ min: 0, integer: true })),
  is_stale: boolean()
});

export const boreholeProvenanceSchema = object({
  authority: string({ minLength: 1 }),
  licence: string({ pattern: /Open Government Licence v3\.0|OGL v3\.0/ }),
  licence_url: string({ pattern: /^https:\/\// }),
  attribution: string({ pattern: /Crown copyright/ }),
  physical_note: string({ minLength: 1 }),
  sensor_classification: string({ pattern: /^ambient_environmental_sensor$/ }),
  is_civil_state_machine_entity: boolean()
});

export const soilGroundwaterContextSchema = object({
  status: enumValues(['live', 'stale', 'unavailable']),
  updated_at: isoDate({ allowSqlite: true }),
  cosmos_uk: object({
    status: enumValues(['live', 'stale', 'unavailable']),
    provenance: cosmosProvenanceSchema,
    last_sync_at: nullable(isoDate({ allowSqlite: true })),
    last_sync_status: string({ minLength: 1 }),
    sites: array(cosmosSiteSchema)
  }),
  dorset_boreholes: object({
    status: enumValues(['live', 'stale', 'unavailable']),
    provenance: boreholeProvenanceSchema,
    last_sync_at: nullable(isoDate({ allowSqlite: true })),
    last_sync_status: string({ minLength: 1 }),
    trend_summary_7d: optional(object({
      rising_count: number({ min: 0, integer: true }),
      falling_count: number({ min: 0, integer: true }),
      steady_count: number({ min: 0, integer: true }),
      reporting_count: number({ min: 0, integer: true }),
      summary_text: string({ minLength: 1 })
    })),
    stations: array(boreholeStationSchema)
  }),
  evaporation_context: optional(object({
    mean_pe_7d_mm_day: nullable(number({ min: -5, max: 50 })),
    mean_vwc_latest_pct: nullable(number({ min: 0, max: 100 })),
    high_evap_drying_signal: boolean(),
    note: string({ minLength: 1 })
  }))
});

/**
 * Validates the `soil_groundwater_context` block and enforces [RULE-PROV-01] / [RULE-CALC-01].
 *
 * @param {any} payload
 * @param {string} [path='soil_groundwater_context']
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateSoilGroundwaterContext(payload, path = 'soil_groundwater_context') {
  if (!payload || typeof payload !== 'object') {
    return { valid: false, errors: [`${path}: must be a non-null object`] };
  }

  const res = validate(soilGroundwaterContextSchema, payload, path);
  const errors = [...res.errors];

  const cosmosProv = payload.cosmos_uk?.provenance;
  if (cosmosProv) {
    if (cosmosProv.is_civil_state_machine_entity !== false) {
      errors.push(`${path}.cosmos_uk.provenance.is_civil_state_machine_entity must be false`);
    }
    if (!Array.isArray(cosmosProv.excluded_sites) || !cosmosProv.excluded_sites.includes('TADHM')) {
      errors.push(`${path}.cosmos_uk.provenance.excluded_sites must explicitly exclude TADHM`);
    }
  }

  if (payload.dorset_boreholes?.provenance?.is_civil_state_machine_entity !== false) {
    errors.push(`${path}.dorset_boreholes.provenance.is_civil_state_machine_entity must be false`);
  }

  if (Array.isArray(payload.cosmos_uk?.sites)) {
    for (let i = 0; i < payload.cosmos_uk.sites.length; i++) {
      const site = payload.cosmos_uk.sites[i];
      if (!site || !site.calibration_4yr) continue;
      if (site.latest_vwc_pct === null && (site.calibration_4yr.latest_percentile !== null || site.calibration_4yr.band_code !== null)) {
        errors.push(`${path}.cosmos_uk.sites[${i}].calibration_4yr: latest_percentile and band_code must be null when latest_vwc_pct is null`);
      }
      if (site.latest_pe_mm_day === null && site.calibration_4yr.drying_label !== null) {
        errors.push(`${path}.cosmos_uk.sites[${i}].calibration_4yr.drying_label: must be null when latest_pe_mm_day is null`);
      }
    }
  }

  const forbiddenErrors = assertNoForbiddenKeys(payload, FORBIDDEN_CALC_KEYS, path);
  errors.push(...forbiddenErrors);

  return {
    valid: errors.length === 0,
    errors
  };
}
