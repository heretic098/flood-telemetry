/**
 * Somerset Catchment Wetness & Headwater Baseflow Contract (Spec §3B)
 *
 * Enforces:
 * - [RULE-SUB-01] / [RULE-PROV-01]: Purely observed 4-year EA Hydrology daily-min stage (mAOD)
 *   and empirical percentile ranks across 4 free-flowing Somerset feeders (52108, 52109, 52116, 52114),
 *   with OGL v3.0 attribution.
 * - [RULE-CALC-01]: Strict ban on volumetric discharge / runoff keys.
 * - [RULE-ENT-01]: Ambient environmental context (`is_civil_state_machine_entity: false`).
 * - [RULE-PAR-01] / [ARCH-RESI-01]: Summary projection parity across /api/status, /api/topology,
 *   and /api/rainfall, and strict nullability when reporting_feeders_count === 0.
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
  nullable,
  FORBIDDEN_CALC_KEYS,
  assertNoForbiddenKeys,
  validate
} from './schema_validator.js';

export const CATCHMENT_WETNESS_STATUSES = Object.freeze(['live', 'partial', 'stale', 'unavailable']);
export const CATCHMENT_WETNESS_BAND_CODES = Object.freeze(['DRY_LOW', 'TYPICAL', 'WET_WINTER', 'SATURATED']);
export const HEADWATER_FEEDER_IDS = Object.freeze(['52108', '52109', '52116', '52114']);
export const CATCHMENT_WETNESS_FORBIDDEN_KEYS = Object.freeze([
  ...FORBIDDEN_CALC_KEYS,
  'discharge',
  'm3_s',
  'runoff_m3'
]);

export const catchmentWetnessCalibrationSchema = object({
  min: number(),
  p10: number(),
  p25: number(),
  p50: number(),
  p65: number(),
  p75: number(),
  p85: number(),
  p90: number(),
  max: number(),
  sample_days: number({ min: 1, integer: true })
});

export const catchmentWetnessFeederSchema = object({
  station_id: enumValues(HEADWATER_FEEDER_IDS),
  name: string({ minLength: 1 }),
  short_label: string({ minLength: 1 }),
  catchment_zone: enumValues(['tone_upland', 'parrett_upland', 'isle_upland']),
  latest_min_mAOD: nullable(number({ min: -8, max: 100 })),
  latest_date: nullable(string({ pattern: /^\d{4}-\d{2}-\d{2}$/ })),
  latest_percentile: nullable(number({ min: 0, max: 100, integer: true })),
  band: nullable(enumValues(CATCHMENT_WETNESS_BAND_CODES)),
  is_stale: boolean(),
  calibration: catchmentWetnessCalibrationSchema
});

export const catchmentWetnessSeriesPointSchema = object({
  date: string({ pattern: /^\d{4}-\d{2}-\d{2}$/ }),
  median_percentile: nullable(number({ min: 0, max: 100, integer: true })),
  band: nullable(enumValues(CATCHMENT_WETNESS_BAND_CODES)),
  reporting_count: number({ min: 0, max: 4, integer: true }),
  basin_rain_mm: nullable(number({ min: 0 })),
  stations_mAOD: record(number({ min: -8, max: 100 }))
});

export const catchmentWetnessProvenanceSchema = object({
  authority: string({ minLength: 1 }),
  licence: string({ pattern: /Open Government Licence v3\.0|OGL v3\.0/ }),
  licence_url: string({ pattern: /^https:\/\// }),
  attribution: string({ pattern: /Crown copyright and database right \d{4}/ }),
  is_civil_state_machine_entity: boolean()
});

const summaryShape = {
  status: enumValues(CATCHMENT_WETNESS_STATUSES),
  updated_at: isoDate({ allowSqlite: true }),
  calibration_window: string({ minLength: 1 }),
  is_civil_state_machine_entity: boolean(),
  regime: nullable(enumValues(CATCHMENT_WETNESS_BAND_CODES)),
  regime_label: nullable(string({ minLength: 1 })),
  overview_pill_label: nullable(string({ minLength: 1 })),
  soak_summary: string({ minLength: 1 }),
  median_percentile: nullable(number({ min: 0, max: 100, integer: true })),
  wet_feeders_count: number({ min: 0, max: 4, integer: true }),
  reporting_feeders_count: number({ min: 0, max: 4, integer: true }),
  total_feeders_count: number({ min: 4, max: 4, integer: true }),
  feeders: array(catchmentWetnessFeederSchema, { minLength: 4, maxLength: 4 }),
  provenance: catchmentWetnessProvenanceSchema
};

export const catchmentWetnessSummarySchema = object(summaryShape, {
  disallowKeys: ['series_365d']
});

export const catchmentWetnessSchema = object({
  ...summaryShape,
  series_365d: array(catchmentWetnessSeriesPointSchema)
});

function expectedBandForPercentile(pct) {
  if (pct < 25) return 'DRY_LOW';
  if (pct < 65) return 'TYPICAL';
  if (pct < 85) return 'WET_WINTER';
  return 'SATURATED';
}

/**
 * Validates a `catchment_wetness` payload (full with `series_365d` or summary projection).
 *
 * @param {any} payload
 * @param {string} [path='catchment_wetness']
 * @param {object} [options]
 * @param {boolean} [options.requireSeries=false]
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateCatchmentWetness(payload, path = 'catchment_wetness', options = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { valid: false, errors: [`${path}: must be a non-null object`] };
  }

  const requireSeries = Boolean(options.requireSeries);
  const schema = requireSeries ? catchmentWetnessSchema : catchmentWetnessSummarySchema;
  const res = validate(schema, payload, path);
  const errors = [...res.errors];

  if (payload.is_civil_state_machine_entity !== false) {
    errors.push(`${path}.is_civil_state_machine_entity: must be false ([RULE-ENT-01])`);
  }
  if (payload.provenance && payload.provenance.is_civil_state_machine_entity !== false) {
    errors.push(`${path}.provenance.is_civil_state_machine_entity: must be false ([RULE-ENT-01])`);
  }

  if (payload.reporting_feeders_count === 0) {
    if (!['stale', 'unavailable'].includes(payload.status)) {
      errors.push(`${path}.status: reporting_feeders_count=0 requires status 'stale' or 'unavailable', got ${payload.status}`);
    }
    if (
      payload.regime !== null ||
      payload.regime_label !== null ||
      payload.overview_pill_label !== null ||
      payload.median_percentile !== null
    ) {
      errors.push(`${path}: reporting_feeders_count=0 requires null regime, regime_label, overview_pill_label, and median_percentile`);
    }
    if (payload.wet_feeders_count !== 0) {
      errors.push(`${path}.wet_feeders_count: must be 0 when reporting_feeders_count=0`);
    }
  } else if (typeof payload.reporting_feeders_count === 'number') {
    const expectedStatus = payload.reporting_feeders_count === payload.total_feeders_count ? 'live' : 'partial';
    if (payload.status !== expectedStatus) {
      errors.push(`${path}.status: reporting_feeders_count=${payload.reporting_feeders_count} expects '${expectedStatus}', got '${payload.status}'`);
    }
    if (typeof payload.median_percentile !== 'number' || payload.regime === null) {
      errors.push(`${path}: reporting_feeders_count > 0 requires numeric median_percentile and non-null regime`);
    } else {
      const expected = expectedBandForPercentile(payload.median_percentile);
      if (payload.regime !== expected) {
        errors.push(`${path}.regime: median_percentile=${payload.median_percentile} expects '${expected}', got '${payload.regime}'`);
      }
    }
  }

  if (Array.isArray(payload.feeders)) {
    const seenIds = new Set();
    let nonStaleCount = 0;
    for (let i = 0; i < payload.feeders.length; i++) {
      const f = payload.feeders[i];
      if (!f || typeof f !== 'object') continue;
      seenIds.add(f.station_id);
      if (!f.is_stale) {
        nonStaleCount++;
        if (
          typeof f.latest_min_mAOD !== 'number' ||
          typeof f.latest_date !== 'string' ||
          typeof f.latest_percentile !== 'number' ||
          f.band === null
        ) {
          errors.push(`${path}.feeders[${i}] (${f.station_id}): non-stale feeder must have non-null stage, date, percentile, and band`);
        } else {
          const expectedBand = expectedBandForPercentile(f.latest_percentile);
          if (f.band !== expectedBand) {
            errors.push(`${path}.feeders[${i}] (${f.station_id}): latest_percentile=${f.latest_percentile} expects band '${expectedBand}', got '${f.band}'`);
          }
        }
      }
    }
    for (const id of HEADWATER_FEEDER_IDS) {
      if (!seenIds.has(id)) {
        errors.push(`${path}.feeders: missing required headwater feeder '${id}'`);
      }
    }
    if (typeof payload.reporting_feeders_count === 'number' && nonStaleCount !== payload.reporting_feeders_count) {
      errors.push(`${path}.reporting_feeders_count: mismatch (${payload.reporting_feeders_count} vs ${nonStaleCount} non-stale feeders)`);
    }
  }

  if (requireSeries && Array.isArray(payload.series_365d)) {
    if (payload.status === 'unavailable' && payload.series_365d.length !== 0) {
      errors.push(`${path}.series_365d: status 'unavailable' requires empty series_365d`);
    }
    let prevDate = '';
    for (let i = 0; i < payload.series_365d.length; i++) {
      const pt = payload.series_365d[i];
      if (!pt || typeof pt !== 'object') continue;
      if (typeof pt.date === 'string') {
        if (prevDate && pt.date <= prevDate) {
          errors.push(`${path}.series_365d[${i}]: dates must be strictly ascending`);
          break;
        }
        prevDate = pt.date;
      }
      if (typeof pt.median_percentile === 'number' && pt.band !== expectedBandForPercentile(pt.median_percentile)) {
        errors.push(`${path}.series_365d[${i}]: median_percentile=${pt.median_percentile} mismatches band '${pt.band}'`);
      }
    }
  }

  errors.push(...assertNoForbiddenKeys(payload, CATCHMENT_WETNESS_FORBIDDEN_KEYS, path));

  return {
    valid: errors.length === 0,
    errors
  };
}
