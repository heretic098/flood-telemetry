/**
 * /api/history Response Contract & Peak/Trough-Preserving Downsampling (Issues #118, #119)
 *
 * Validates historical lookback ranges, temporal bounds, downsampling metadata, and measure
 * series. Hosts the deterministic min/max bucket-envelope downsampler so server routes and
 * unit tests share one implementation ([RULE-SSOT-01]).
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
  optional,
  validate,
  assertNoForbiddenKeys
} from './schema_validator.js';
import { FORBIDDEN_CALC_KEYS } from './api_status_schema.js';
import { downsampleReadingsMinMax } from '../time_window.js';
export { downsampleReadingsMinMax };

export const VALID_HISTORY_RANGES = Object.freeze(['24h', '7d', '30d', '90d', 'custom']);
export const VALID_HISTORY_DAYS = Object.freeze([1, 7, 30, 90]);
export const VALID_HISTORY_RESAMPLES = Object.freeze(['raw', '15m', '1h', '3h', '6h', '24h']);

/**
 * Downsample presets mapped to bucket duration (ms) and canonical resolution label.
 */
export const DOWNSAMPLE_BUCKET_SPECS = Object.freeze({
  raw: Object.freeze({ key: 'raw', bucketMs: 0, resolution: '15m', downsampled: false }),
  '15m': Object.freeze({ key: '15m', bucketMs: 0, resolution: '15m', downsampled: false }),
  '1h': Object.freeze({ key: '1h', bucketMs: 60 * 60 * 1000, resolution: '1h', downsampled: true }),
  '3h': Object.freeze({ key: '3h', bucketMs: 3 * 60 * 60 * 1000, resolution: '3h', downsampled: true }),
  '6h': Object.freeze({ key: '6h', bucketMs: 6 * 60 * 60 * 1000, resolution: '6h', downsampled: true }),
  '24h': Object.freeze({ key: '24h', bucketMs: 24 * 60 * 60 * 1000, resolution: '24h', downsampled: true }),
  '1d': Object.freeze({ key: '1d', bucketMs: 24 * 60 * 60 * 1000, resolution: '24h', downsampled: true }),
  auto: Object.freeze({ key: 'auto', bucketMs: null, resolution: null, downsampled: null })
});

/**
 * Default threshold beyond which an unfiltered multi-station JSON query auto-enables
 * peak/trough-preserving bucketing (`?downsample=raw` or `15m` still forces raw 15-min rows,
 * and CSV exports never downsample). Custom windows (`?from=&to=`) keep full 15-min rows up
 * to 14 days and enable peak/trough-preserving bucketing for 15d–90d.
 */
export const DEFAULT_AUTO_DOWNSAMPLE_DAYS_THRESHOLD = 7;
export const AUTO_DOWNSAMPLE_CUSTOM_DAYS_THRESHOLD = 14;
export const DEFAULT_AUTO_DOWNSAMPLE_BUCKET = '1h';

/**
 * Resolves the effective downsampling mode for an `/api/history` JSON request.
 *
 * @param {string|null|undefined} rawDownsample Query value for `?downsample=`.
 * @param {object} [options]
 * @param {number} [options.days=30] Window span in days.
 * @param {boolean} [options.isScoped=false] True when narrowed to explicit station(s) or measure(s).
 * @param {boolean} [options.isCsv=false] True for CSV export (never downsampled [#113]).
 * @param {boolean} [options.isCustom=false] True for explicit `?from=&to=` custom windows (#116).
 * @returns {{ bucketMs: number, resolution: string, downsampled: boolean, strategy: 'raw'|'minmax_envelope' }}
 */
export function resolveHistoryDownsampleSpec(rawDownsample, options = {}) {
  const isCsv = Boolean(options.isCsv);
  if (isCsv) {
    return { bucketMs: 0, resolution: '15m', downsampled: false, strategy: 'raw' };
  }

  const normalized = typeof rawDownsample === 'string' ? rawDownsample.trim().toLowerCase() : '';
  if (normalized && normalized !== 'auto') {
    const spec = DOWNSAMPLE_BUCKET_SPECS[normalized];
    if (spec && spec.bucketMs > 0) {
      return {
        bucketMs: spec.bucketMs,
        resolution: spec.resolution,
        downsampled: true,
        strategy: 'minmax_envelope'
      };
    }
    if (spec && spec.bucketMs === 0) {
      return { bucketMs: 0, resolution: '15m', downsampled: false, strategy: 'raw' };
    }
  }

  const days = Number.isFinite(options.days) ? options.days : 30;
  const isScoped = Boolean(options.isScoped);
  const isCustom = Boolean(options.isCustom);

  if (isCustom) {
    if (normalized !== 'auto' && days <= AUTO_DOWNSAMPLE_CUSTOM_DAYS_THRESHOLD) {
      return { bucketMs: 0, resolution: '15m', downsampled: false, strategy: 'raw' };
    }
    if (days > AUTO_DOWNSAMPLE_CUSTOM_DAYS_THRESHOLD || normalized === 'auto') {
      const bucketKey = days > 30 ? '3h' : DEFAULT_AUTO_DOWNSAMPLE_BUCKET;
      const spec = DOWNSAMPLE_BUCKET_SPECS[bucketKey];
      return {
        bucketMs: spec.bucketMs,
        resolution: spec.resolution,
        downsampled: true,
        strategy: 'minmax_envelope'
      };
    }
    return { bucketMs: 0, resolution: '15m', downsampled: false, strategy: 'raw' };
  }

  if (!isScoped && (normalized === 'auto' || days > DEFAULT_AUTO_DOWNSAMPLE_DAYS_THRESHOLD)) {
    const bucketKey = days > 30 ? '3h' : DEFAULT_AUTO_DOWNSAMPLE_BUCKET;
    const autoSpec = DOWNSAMPLE_BUCKET_SPECS[bucketKey];
    return {
      bucketMs: autoSpec.bucketMs,
      resolution: autoSpec.resolution,
      downsampled: true,
      strategy: 'minmax_envelope'
    };
  }

  return { bucketMs: 0, resolution: '15m', downsampled: false, strategy: 'raw' };
}

export const historicalReadingSchema = object({
  dateTime: isoDate({ allowSqlite: true }),
  value: nullable(number())
});

export const archiveBoundsSchema = object({
  earliest: nullable(isoDate({ allowSqlite: true })),
  latest: nullable(isoDate({ allowSqlite: true }))
});

export const apiHistorySchema = object({
  status: string({ pattern: /^ok$/ }),
  range: enumValues(VALID_HISTORY_RANGES),
  days: number({ min: 0, max: 90 }),
  since: isoDate({ allowSqlite: true }),
  until: optional(isoDate({ allowSqlite: true })),
  from: optional(isoDate({ allowSqlite: true })),
  to: optional(isoDate({ allowSqlite: true })),
  archive_bounds: optional(archiveBoundsSchema),
  total_records: number({ min: 0, integer: true }),
  resolution: optional(enumValues(VALID_HISTORY_RESAMPLES)),
  downsampled: optional(boolean()),
  measures: record(array(historicalReadingSchema))
});

/**
 * Validates an /api/history payload
 *
 * @param {any} payload
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateApiHistoryPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return { valid: false, errors: ['/api/history payload must be a non-null object'] };
  }

  const res = validate(apiHistorySchema, payload, 'api_history');
  const errors = [...res.errors];

  // Deep recursive ban on volumetric discharge keys [RULE-CALC-01]
  const forbiddenErrors = assertNoForbiddenKeys(payload, FORBIDDEN_CALC_KEYS, 'api_history');
  errors.push(...forbiddenErrors);

  return {
    valid: errors.length === 0,
    errors
  };
}
