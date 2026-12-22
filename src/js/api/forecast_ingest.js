/**
 * Met Office Weather DataHub Site-Specific Global Spot Forecast Ingestion (Issue #82)
 *
 * Polls 16 Somerset point forecasts (14 EA rain-gauge co-located + Dunball 52163
 * estuary wind/pressure context + Midelney 52153 valley gap-fill) into immutable
 * vintage rows in `rainfall_forecasts`. Segregated from EA OGL v3.0 gauges and
 * civil flood state machines ([RULE-PROV-01], [RULE-ENT-01], [RULE-CALC-01]).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_FORECAST_POINTS_PATH = path.resolve(__dirname, '../config/forecast_points.json');

export const MET_OFFICE_SPOT_HOST = 'data.hub.api.metoffice.gov.uk';
export const MET_OFFICE_SPOT_BASE_URL = `https://${MET_OFFICE_SPOT_HOST}/sitespecific/v0/point/hourly`;
export const FREEZING_RISK_TEMP_C = 1.0;
export const DEFAULT_QUOTA_CACHE_HOURS = 2.5;
export const DEFAULT_PACE_MS = 250;
export const DEFAULT_TIMEOUT_MS = 15000;
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB safety cap
export const STALE_RUN_AGE_HOURS = 6;
export const FORECAST_RETENTION_DAYS = 30;
export const REVISION_TREND_MIN_HOURS = 3;
export const REVISION_TREND_MAX_HOURS = 12;
export const REVISION_TREND_THRESHOLD_MM = 1.5;

export const CANONICAL_FORECAST_ZONE_IDS = Object.freeze([
  'tone_upland',
  'parrett_upland',
  'isle_upland',
  'moors_lowland'
]);

export const FORECAST_PROVENANCE = Object.freeze({
  authority: 'UK Met Office Weather DataHub — Site-Specific Global Spot (Hourly)',
  source_url: 'https://datahub.metoffice.gov.uk/',
  licence: 'Met Office Weather DataHub Terms (Attribution Required)',
  attribution: 'Powered by Met Office data',
  model_name: 'Met Office Global Spot (hourly point blend)',
  spatial_resolution: 'Point-specific (~2 km UK post-processed blend)',
  cadence_hours: 1,
  is_civil_state_machine_entity: false,
  timestamp_convention:
    'All target_time and model_run_time values are normalized to ISO-8601 UTC (YYYY-MM-DDTHH:MM:00Z). Hourly totalPrecipAmount values represent the 1-hour accumulation associated with each Met Office target_time slot.',
  uncertainty_caveats: Object.freeze([
    'Forecast rainfall totals are numerical weather model guidance, not measured river levels or flood warnings.',
    'Orographic enhancement over the Brendon, Blackdown, Quantock, and Dorset Hills can cause actual upland rainfall to exceed point-forecast means.',
    'Localised convective downpours can fall between the 16 point locations and differ sharply from zonal min/mean/max summaries.',
    'Cold-weather snow lying on upland gauges (<= 1.0 °C) can delay tipping-bucket gauge readings until thaw.'
  ])
});

/**
 * Idempotent SQLite DDL for immutable Met Office Global Spot forecast vintages.
 * Wire into `db_migrations.js` as migration v18.
 */
export const RAINFALL_FORECASTS_DDL = `
CREATE TABLE IF NOT EXISTS rainfall_forecasts (
  point_id TEXT NOT NULL,
  model_run_time TEXT NOT NULL,
  target_time TEXT NOT NULL,
  catchment_id TEXT NOT NULL,
  zone_id TEXT NOT NULL,
  lead_hours INTEGER NOT NULL,
  precip_mm REAL,
  precip_rate_mm_hr REAL,
  precip_prob_pct REAL,
  snow_mm REAL,
  screen_temp_c REAL,
  mslp_hpa REAL,
  wind_speed_10m_ms REAL,
  wind_dir_deg REAL,
  wind_gust_10m_ms REAL,
  weather_code INTEGER,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (point_id, model_run_time, target_time)
);
CREATE INDEX IF NOT EXISTS idx_rainfall_forecasts_zone_run_target
  ON rainfall_forecasts (zone_id, model_run_time, target_time);
CREATE INDEX IF NOT EXISTS idx_rainfall_forecasts_model_run_time
  ON rainfall_forecasts (model_run_time);
`.trim();

let cachedPointsConfig = null;
let isForecastSyncRunning = false;

/**
 * Returns whether the Met Office Spot forecast sync is currently running.
 */
export function isForecastSyncActive() {
  return isForecastSyncRunning;
}

/**
 * Loads and caches the 16-point Somerset forecast registry (`forecast_points.json`).
 *
 * @param {string} [pointsPath]
 * @returns {{ schema_version: string, catchment_id: string, point_count: number, points: Array<object> }}
 */
export function loadForecastPoints(pointsPath = DEFAULT_FORECAST_POINTS_PATH) {
  if (pointsPath === DEFAULT_FORECAST_POINTS_PATH && cachedPointsConfig) {
    return cachedPointsConfig;
  }
  const raw = fs.readFileSync(pointsPath, 'utf8');
  const parsed = JSON.parse(raw);
  if (pointsPath === DEFAULT_FORECAST_POINTS_PATH) {
    cachedPointsConfig = parsed;
  }
  return parsed;
}

/**
 * Normalizes a timestamp string/Date/ms to strict ISO-8601 UTC `YYYY-MM-DDTHH:MM:00Z`.
 *
 * @param {string|number|Date|null|undefined} value
 * @returns {string|null}
 */
export function normalizeUtcHourIso(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = value instanceof Date
    ? value.getTime()
    : (typeof value === 'number' ? value : Date.parse(String(value)));
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const yyyy = String(d.getUTCFullYear()).padStart(4, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}T${hh}:${min}:00Z`;
}

/**
 * Validates that a URL targets strictly HTTPS `data.hub.api.metoffice.gov.uk` (SSRF allowlist).
 *
 * @param {string} urlString
 * @returns {URL}
 */
export function assertAllowedSpotUrl(urlString) {
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new Error(`Invalid Met Office Spot URL: ${urlString}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Disallowed protocol for Met Office Spot URL: ${parsed.protocol}`);
  }
  if (parsed.hostname !== MET_OFFICE_SPOT_HOST) {
    throw new Error(`Disallowed hostname for Met Office Spot URL: ${parsed.hostname}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Userinfo credentials are not permitted in Met Office Spot URL');
  }
  if (parsed.port !== '') {
    throw new Error(`Disallowed non-default port for Met Office Spot URL: ${parsed.port}`);
  }
  return parsed;
}

/**
 * Builds the DataHub hourly Global Spot URL for a lat/lon point.
 *
 * @param {number} lat
 * @param {number} lon
 * @returns {string}
 */
export function buildSpotForecastUrl(lat, lon) {
  if (typeof lat !== 'number' || !Number.isFinite(lat) || typeof lon !== 'number' || !Number.isFinite(lon)) {
    throw new Error(`Invalid forecast coordinates: lat=${lat}, lon=${lon}`);
  }
  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    excludeParameterMetadata: 'true',
    includeLocationName: 'true'
  });
  const url = `${MET_OFFICE_SPOT_BASE_URL}?${params.toString()}`;
  assertAllowedSpotUrl(url);
  return url;
}

function clampFinite(value, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < min || value > max) return null;
  return value;
}

function sanitizeMslpHpa(rawValue) {
  if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) return null;
  const hpa = rawValue > 2000 ? rawValue / 100 : rawValue;
  if (hpa < 850 || hpa > 1100) return null;
  return Number(hpa.toFixed(1));
}

function sanitizeIntNonNegative(rawValue) {
  if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) return null;
  const rounded = Math.round(rawValue);
  return rounded >= 0 ? rounded : null;
}

function round1(val) {
  return val === null || !Number.isFinite(val) ? null : Number(val.toFixed(1));
}

function round2(val) {
  return val === null || !Number.isFinite(val) ? null : Number(val.toFixed(2));
}

/**
 * Parses a Met Office Site-Specific Global Spot GeoJSON document into DB rows.
 *
 * @param {object} geojson
 * @param {{ point_id: string, catchment_id: string, zone_id: string }} pointMeta
 * @param {string} fetchedAtIso
 * @returns {Array<object>}
 */
export function parseSpotGeoJson(geojson, pointMeta, fetchedAtIso) {
  const props = geojson?.features?.[0]?.properties;
  if (!props || !Array.isArray(props.timeSeries)) {
    throw new Error(`Invalid Met Office Global Spot GeoJSON for point ${pointMeta?.point_id}`);
  }
  const modelRunTime = normalizeUtcHourIso(props.modelRunDate);
  if (!modelRunTime) {
    throw new Error(`Missing or invalid modelRunDate for point ${pointMeta?.point_id}`);
  }
  const normalizedFetchedAt = normalizeUtcHourIso(fetchedAtIso) || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const modelRunMs = Date.parse(modelRunTime);

  const rows = [];
  for (const step of props.timeSeries) {
    if (!step || typeof step !== 'object') continue;
    const targetTime = normalizeUtcHourIso(step.time);
    if (!targetTime) continue;
    const targetMs = Date.parse(targetTime);
    const leadHours = Math.round((targetMs - modelRunMs) / 3600000);
    if (!Number.isFinite(leadHours) || leadHours < 0) continue;

    rows.push({
      point_id: pointMeta.point_id,
      model_run_time: modelRunTime,
      target_time: targetTime,
      catchment_id: pointMeta.catchment_id,
      zone_id: pointMeta.zone_id,
      lead_hours: leadHours,
      precip_mm: clampFinite(step.totalPrecipAmount, 0, 500),
      precip_rate_mm_hr: clampFinite(step.precipitationRate, 0, 500),
      precip_prob_pct: clampFinite(step.probOfPrecipitation, 0, 100),
      snow_mm: clampFinite(step.totalSnowAmount, 0, 500),
      screen_temp_c: clampFinite(step.screenTemperature, -60, 60),
      mslp_hpa: sanitizeMslpHpa(step.mslp),
      wind_speed_10m_ms: clampFinite(step.windSpeed10m, 0, 120),
      wind_dir_deg: clampFinite(step.windDirectionFrom10m, 0, 360),
      wind_gust_10m_ms: clampFinite(step.windGustSpeed10m, 0, 150),
      weather_code: sanitizeIntNonNegative(step.significantWeatherCode),
      fetched_at: normalizedFetchedAt
    });
  }
  return rows;
}

/**
 * Persists parsed forecast rows immutably (`INSERT OR IGNORE`) — older vintages are never overwritten.
 *
 * @param {import('better-sqlite3').Database} dbInstance
 * @param {Array<object>} rows
 * @returns {{ attempted: number, inserted: number }}
 */
export function ingestForecastRows(dbInstance, rows) {
  if (!dbInstance || dbInstance.open === false || !Array.isArray(rows) || rows.length === 0) {
    return { attempted: 0, inserted: 0 };
  }
  const insertStmt = dbInstance.prepare(`
    INSERT OR IGNORE INTO rainfall_forecasts (
      point_id, model_run_time, target_time, catchment_id, zone_id, lead_hours,
      precip_mm, precip_rate_mm_hr, precip_prob_pct, snow_mm, screen_temp_c,
      mslp_hpa, wind_speed_10m_ms, wind_dir_deg, wind_gust_10m_ms, weather_code,
      fetched_at
    ) VALUES (
      @point_id, @model_run_time, @target_time, @catchment_id, @zone_id, @lead_hours,
      @precip_mm, @precip_rate_mm_hr, @precip_prob_pct, @snow_mm, @screen_temp_c,
      @mslp_hpa, @wind_speed_10m_ms, @wind_dir_deg, @wind_gust_10m_ms, @weather_code,
      @fetched_at
    )
  `);
  // Advance fetched_at on unchanged runs so restarts do not re-burn quota,
  // while keeping every meteorological forecast column strictly immutable.
  const touchFetchedStmt = dbInstance.prepare(`
    UPDATE rainfall_forecasts
    SET fetched_at = @fetched_at
    WHERE point_id = @point_id
      AND model_run_time = @model_run_time
      AND target_time = @target_time
      AND fetched_at < @fetched_at
  `);

  return dbInstance.transaction((batch) => {
    let inserted = 0;
    for (const row of batch) {
      const info = insertStmt.run(row);
      if (info.changes > 0) {
        inserted++;
      } else if (row.fetched_at) {
        touchFetchedStmt.run({
          point_id: row.point_id,
          model_run_time: row.model_run_time,
          target_time: row.target_time,
          fetched_at: row.fetched_at
        });
      }
    }
    return { attempted: batch.length, inserted };
  })(rows);
}

function hasForecastsTable(dbInstance) {
  if (!dbInstance || dbInstance.open === false || typeof dbInstance.prepare !== 'function') return false;
  return Boolean(
    dbInstance.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='rainfall_forecasts'"
    ).get()
  );
}

/**
 * Startup quota guard: returns `fresh: true` when a fetch completed within `cacheHours`
 * AND all expected points have rows for the latest `model_run_time`.
 *
 * @param {import('better-sqlite3').Database} dbInstance
 * @param {object} [options]
 * @param {number} [options.nowMs]
 * @param {number} [options.cacheHours=2.5]
 * @param {number} [options.expectedPointCount=16]
 * @returns {{ fresh: boolean, max_fetched_at: string|null, latest_model_run_time: string|null, point_count: number, age_hours: number|null }}
 */
export function checkStartupQuotaGuard(dbInstance, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const cacheHours = options.cacheHours ?? DEFAULT_QUOTA_CACHE_HOURS;
  const expectedPointCount = options.expectedPointCount ?? 16;

  if (!hasForecastsTable(dbInstance)) {
    return { fresh: false, max_fetched_at: null, latest_model_run_time: null, point_count: 0, age_hours: null };
  }

  const meta = dbInstance.prepare(
    'SELECT MAX(fetched_at) AS max_fetched_at, MAX(model_run_time) AS latest_run FROM rainfall_forecasts'
  ).get();
  if (!meta || !meta.max_fetched_at || !meta.latest_run) {
    return { fresh: false, max_fetched_at: null, latest_model_run_time: null, point_count: 0, age_hours: null };
  }

  const ptRow = dbInstance.prepare(
    'SELECT COUNT(DISTINCT point_id) AS cnt FROM rainfall_forecasts WHERE model_run_time = ?'
  ).get(meta.latest_run);
  const pointCount = ptRow?.cnt ?? 0;
  const fetchedMs = Date.parse(meta.max_fetched_at);
  const ageHours = Number.isFinite(fetchedMs) ? (nowMs - fetchedMs) / 3600000 : null;
  const fresh = ageHours !== null && ageHours >= 0 && ageHours < cacheHours && pointCount >= expectedPointCount;

  return {
    fresh,
    max_fetched_at: meta.max_fetched_at,
    latest_model_run_time: meta.latest_run,
    point_count: pointCount,
    age_hours: ageHours === null ? null : round2(ageHours)
  };
}

/**
 * Deletes rows older than `retentionDays` whose UTC `model_run_time` hour is not `00` or `12`.
 *
 * @param {import('better-sqlite3').Database} dbInstance
 * @param {number} [nowMs=Date.now()]
 * @param {number} [retentionDays=30]
 * @returns {number}
 */
export function pruneOldForecastVintages(
  dbInstance,
  nowMs = Date.now(),
  retentionDays = FORECAST_RETENTION_DAYS
) {
  if (!hasForecastsTable(dbInstance)) return 0;
  const cutoffIso = normalizeUtcHourIso(nowMs - retentionDays * 86400000);
  if (!cutoffIso) return 0;
  const info = dbInstance.prepare(`
    DELETE FROM rainfall_forecasts
    WHERE model_run_time < ?
      AND substr(model_run_time, 12, 2) NOT IN ('00', '12')
  `).run(cutoffIso);
  return info.changes;
}

async function readResponseTextWithCap(res, maxBytes) {
  const contentLen = typeof res.headers?.get === 'function'
    ? Number(res.headers.get('content-length'))
    : NaN;
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    throw new Error(`Response exceeded ${maxBytes} byte cap (content-length: ${contentLen})`);
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Response exceeded ${maxBytes} byte cap`);
        }
        chunks.push(buf);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error(`Response exceeded ${maxBytes} byte cap`);
  }
  return text;
}

function sleepMs(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function scrubForecastSecret(message, secret) {
  const text = String(message ?? '');
  if (!secret || typeof secret !== 'string' || secret.length < 4) return text;
  return text.split(secret).join('[REDACTED]');
}

/**
 * Fault-isolated Met Office DataHub 16-point poller with quota guard, pacing,
 * SSRF allowlist, 2 MiB cap, and HTTP 429 circuit breaker.
 *
 * @param {import('better-sqlite3').Database} dbInstance
 * @param {object} [options]
 * @param {string} [options.apiKey]
 * @param {boolean} [options.force=false]
 * @param {number} [options.nowMs]
 * @param {number} [options.paceMs=250]
 * @param {number} [options.timeoutMs=15000]
 * @param {number} [options.cacheHours=2.5]
 * @param {Array<object>} [options.points]
 * @param {typeof globalThis.fetch} [options.fetchFn]
 * @param {() => boolean} [options.shouldAbort]
 * @returns {Promise<object>}
 */
export async function pollMetOfficeForecasts(dbInstance, options = {}) {
  const apiKey = options.apiKey ?? process.env.MET_OFFICE_SPOT_API_KEY;
  if (!apiKey || typeof apiKey !== 'string' || !apiKey.trim()) {
    return {
      ok: true,
      skipped: true,
      reason: 'missing_api_key',
      rate_limited: false,
      fetched: 0,
      inserted: 0,
      failed: 0,
      pruned: 0
    };
  }
  const cleanKey = apiKey.trim();
  if (!dbInstance || dbInstance.open === false) {
    return {
      ok: false,
      skipped: true,
      reason: 'db_closed',
      error: 'Met Office Spot poller skipped: database connection is closed',
      rate_limited: false,
      fetched: 0,
      inserted: 0,
      failed: 0,
      pruned: 0
    };
  }
  if (isForecastSyncRunning) {
    return {
      ok: true,
      skipped: true,
      reason: 'sync_in_progress',
      rate_limited: false,
      fetched: 0,
      inserted: 0,
      failed: 0,
      pruned: 0
    };
  }
  isForecastSyncRunning = true;

  try {
    const nowMs = options.nowMs ?? Date.now();
    const fetchedAtIso = normalizeUtcHourIso(nowMs) ?? new Date(nowMs).toISOString();
    const points = Array.isArray(options.points) ? options.points : loadForecastPoints().points;
    const fetchFn = options.fetchFn ?? globalThis.fetch;
    const paceMs = options.paceMs ?? DEFAULT_PACE_MS;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const force = options.force === true;
    const shouldAbort = typeof options.shouldAbort === 'function' ? options.shouldAbort : () => false;

    if (!force) {
      const guard = checkStartupQuotaGuard(dbInstance, {
        nowMs,
        cacheHours: options.cacheHours ?? DEFAULT_QUOTA_CACHE_HOURS,
        expectedPointCount: points.length
      });
      if (guard.fresh) {
        return {
          ok: true,
          skipped: true,
          reason: 'fresh_cache',
          rate_limited: false,
          fetched: 0,
          inserted: 0,
          failed: 0,
          pruned: 0,
          quota_guard: guard
        };
      }
    }

    let fetched = 0;
    let inserted = 0;
    let failed = 0;
    let latestRunTime = null;
    let lastError = null;
    let aborted = false;

    for (let i = 0; i < points.length; i++) {
      if (dbInstance.open === false || shouldAbort()) {
        aborted = true;
        break;
      }
      const pt = points[i];
      if (i > 0 && paceMs > 0) {
        await sleepMs(paceMs);
        if (dbInstance.open === false || shouldAbort()) {
          aborted = true;
          break;
        }
      }

      let url;
      try {
        url = buildSpotForecastUrl(pt.lat, pt.lon);
        assertAllowedSpotUrl(url);
      } catch (urlErr) {
        failed++;
        lastError = scrubForecastSecret(urlErr?.message || 'Invalid forecast URL', cleanKey);
        continue;
      }

      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
      try {
        const fetchOpts = {
          method: 'GET',
          redirect: 'error',
          headers: {
            apikey: cleanKey,
            Accept: 'application/json'
          }
        };
        if (controller) fetchOpts.signal = controller.signal;

        const res = await fetchFn(url, fetchOpts);
        if (!res) {
          failed++;
          lastError = `Met Office Spot empty response for ${pt.point_id}`;
          continue;
        }

        if (res.status === 429) {
          return {
            ok: false,
            skipped: false,
            rate_limited: true,
            reason: 'rate_limited',
            error: 'Met Office Spot HTTP 429 rate_limited',
            status: 429,
            fetched,
            inserted,
            failed: failed + 1,
            aborted_points: points.length - i,
            pruned: 0,
            fetched_at: fetchedAtIso,
            model_run_time: latestRunTime
          };
        }

        if (!res.ok) {
          failed++;
          lastError = `Met Office Spot HTTP ${res.status} for ${pt.point_id}`;
          continue;
        }

        const rawText = await readResponseTextWithCap(res, MAX_RESPONSE_BYTES);
        if (dbInstance.open === false || shouldAbort()) {
          aborted = true;
          break;
        }
        const geojson = JSON.parse(rawText);
        const rows = parseSpotGeoJson(geojson, pt, fetchedAtIso);
        if (rows.length > 0 && (!latestRunTime || rows[0].model_run_time > latestRunTime)) {
          latestRunTime = rows[0].model_run_time;
        }
        const resInfo = ingestForecastRows(dbInstance, rows);
        fetched++;
        inserted += resInfo.inserted;
      } catch (err) {
        failed++;
        lastError = scrubForecastSecret(err?.message || `Fetch error for ${pt.point_id}`, cleanKey);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    const pruned = (dbInstance.open !== false && !aborted)
      ? pruneOldForecastVintages(dbInstance, nowMs)
      : 0;
    return {
      ok: aborted ? true : failed === 0,
      skipped: aborted,
      aborted,
      reason: aborted ? 'shutdown_aborted' : (failed > 0 ? 'partial_failure' : undefined),
      error: failed > 0 ? (lastError || `Met Office Spot failed for ${failed} point(s)`) : undefined,
      rate_limited: false,
      fetched,
      inserted,
      failed,
      pruned,
      fetched_at: fetchedAtIso,
      model_run_time: latestRunTime
    };
  } finally {
    isForecastSyncRunning = false;
  }
}

function summarizeTriplet(values) {
  const finite = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (finite.length === 0) return { mean: null, min: null, max: null };
  let sum = 0;
  let min = finite[0];
  let max = finite[0];
  for (const v of finite) {
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return {
    mean: round1(sum / finite.length),
    min: round1(min),
    max: round1(max)
  };
}

function findPriorModelRunTime(dbInstance, latestRunTime) {
  const latestMs = Date.parse(latestRunTime);
  if (!Number.isFinite(latestMs)) return null;
  const minIso = normalizeUtcHourIso(latestMs - REVISION_TREND_MAX_HOURS * 3600000);
  const maxIso = normalizeUtcHourIso(latestMs - REVISION_TREND_MIN_HOURS * 3600000);
  const candidates = dbInstance.prepare(`
    SELECT DISTINCT model_run_time
    FROM rainfall_forecasts
    WHERE model_run_time >= ? AND model_run_time <= ?
    ORDER BY model_run_time DESC
  `).all(minIso, maxIso);

  if (!candidates || candidates.length === 0) return null;
  const idealMs = latestMs - 6 * 3600000;
  let best = candidates[0].model_run_time;
  let bestDiff = Math.abs(Date.parse(best) - idealMs);
  for (let i = 1; i < candidates.length; i++) {
    const rt = candidates[i].model_run_time;
    const diff = Math.abs(Date.parse(rt) - idealMs);
    if (diff < bestDiff) {
      best = rt;
      bestDiff = diff;
    }
  }
  return best;
}

function computeRevisionTrend(latestRows, priorRows, priorRunTime, anchorHourMs) {
  if (!priorRunTime || !priorRows || priorRows.length === 0) {
    return {
      trend: 'unavailable',
      delta_mm: null,
      prior_model_run_time: priorRunTime || null,
      overlap_hours: 0
    };
  }

  const end48Ms = anchorHourMs + 48 * 3600000;
  const priorMap = new Map();
  for (const r of priorRows) {
    const tMs = Date.parse(r.target_time);
    if (!Number.isFinite(tMs) || tMs < anchorHourMs || tMs >= end48Ms) continue;
    if (typeof r.precip_mm === 'number' && Number.isFinite(r.precip_mm)) {
      priorMap.set(`${r.point_id}|${r.target_time}`, r.precip_mm);
    }
  }

  const latestByPoint = new Map();
  const priorByPoint = new Map();
  const overlapHourSet = new Set();

  for (const r of latestRows) {
    const tMs = Date.parse(r.target_time);
    if (!Number.isFinite(tMs) || tMs < anchorHourMs || tMs >= end48Ms) continue;
    if (typeof r.precip_mm !== 'number' || !Number.isFinite(r.precip_mm)) continue;
    const key = `${r.point_id}|${r.target_time}`;
    if (!priorMap.has(key)) continue;

    overlapHourSet.add(r.target_time);
    latestByPoint.set(r.point_id, (latestByPoint.get(r.point_id) ?? 0) + r.precip_mm);
    priorByPoint.set(r.point_id, (priorByPoint.get(r.point_id) ?? 0) + priorMap.get(key));
  }

  const pointIds = Array.from(latestByPoint.keys());
  if (pointIds.length === 0 || overlapHourSet.size === 0) {
    return {
      trend: 'unavailable',
      delta_mm: null,
      prior_model_run_time: priorRunTime,
      overlap_hours: 0
    };
  }

  let latestSum = 0;
  let priorSum = 0;
  for (const pid of pointIds) {
    latestSum += latestByPoint.get(pid);
    priorSum += priorByPoint.get(pid);
  }
  const deltaMm = round1((latestSum - priorSum) / pointIds.length);
  let trend = 'steady';
  if (deltaMm >= REVISION_TREND_THRESHOLD_MM) trend = 'revised_up';
  else if (deltaMm <= -REVISION_TREND_THRESHOLD_MM) trend = 'revised_down';

  return {
    trend,
    delta_mm: deltaMm,
    prior_model_run_time: priorRunTime,
    overlap_hours: overlapHourSet.size
  };
}

function summarizeZoneRows(zoneId, latestRows, priorRows, priorRunTime, anchorHourMs, stale) {
  const hourMs = 3600000;
  const end6 = anchorHourMs + 6 * hourMs;
  const end24 = anchorHourMs + 24 * hourMs;
  const end48 = anchorHourMs + 48 * hourMs;

  const pointIds = new Set();
  const h0_6ByPt = new Map();
  const h6_24ByPt = new Map();
  const h24_48ByPt = new Map();
  const n24ByPt = new Map();
  const n48ByPt = new Map();
  const snowByPt = new Map();
  const freezingSet = new Set();
  const covered6 = new Set();
  const covered24 = new Set();
  const covered48 = new Set();
  const hourlyMap = new Map();

  let peakRate = null;
  let maxProb = null;
  let minTemp = null;

  for (const r of latestRows) {
    pointIds.add(r.point_id);
    const tMs = Date.parse(r.target_time);
    if (!Number.isFinite(tMs) || tMs < anchorHourMs || tMs >= end48) continue;

    covered48.add(r.target_time);
    if (tMs < end24) covered24.add(r.target_time);
    if (tMs < end6) covered6.add(r.target_time);

    if (typeof r.precip_mm === 'number' && Number.isFinite(r.precip_mm)) {
      if (tMs < end6) {
        h0_6ByPt.set(r.point_id, (h0_6ByPt.get(r.point_id) ?? 0) + r.precip_mm);
      } else if (tMs < end24) {
        h6_24ByPt.set(r.point_id, (h6_24ByPt.get(r.point_id) ?? 0) + r.precip_mm);
      } else {
        h24_48ByPt.set(r.point_id, (h24_48ByPt.get(r.point_id) ?? 0) + r.precip_mm);
      }
      if (tMs < end24) {
        n24ByPt.set(r.point_id, (n24ByPt.get(r.point_id) ?? 0) + r.precip_mm);
      }
      n48ByPt.set(r.point_id, (n48ByPt.get(r.point_id) ?? 0) + r.precip_mm);
    }

    if (typeof r.precip_rate_mm_hr === 'number' && Number.isFinite(r.precip_rate_mm_hr)) {
      if (peakRate === null || r.precip_rate_mm_hr > peakRate) peakRate = r.precip_rate_mm_hr;
    }
    if (typeof r.precip_prob_pct === 'number' && Number.isFinite(r.precip_prob_pct)) {
      if (maxProb === null || r.precip_prob_pct > maxProb) maxProb = r.precip_prob_pct;
    }
    if (typeof r.snow_mm === 'number' && Number.isFinite(r.snow_mm)) {
      snowByPt.set(r.point_id, (snowByPt.get(r.point_id) ?? 0) + r.snow_mm);
      if (r.snow_mm > 0) freezingSet.add(r.point_id);
    }
    if (typeof r.screen_temp_c === 'number' && Number.isFinite(r.screen_temp_c)) {
      if (minTemp === null || r.screen_temp_c < minTemp) minTemp = r.screen_temp_c;
      if (r.screen_temp_c <= FREEZING_RISK_TEMP_C) freezingSet.add(r.point_id);
    }

    let bucket = hourlyMap.get(r.target_time);
    if (!bucket) {
      bucket = {
        timestamp: r.target_time,
        precips: [],
        rates: [],
        maxProb: null,
        pointCount: 0
      };
      hourlyMap.set(r.target_time, bucket);
    }
    bucket.pointCount++;
    if (typeof r.precip_mm === 'number' && Number.isFinite(r.precip_mm)) bucket.precips.push(r.precip_mm);
    if (typeof r.precip_rate_mm_hr === 'number' && Number.isFinite(r.precip_rate_mm_hr)) bucket.rates.push(r.precip_rate_mm_hr);
    if (typeof r.precip_prob_pct === 'number' && Number.isFinite(r.precip_prob_pct)) {
      if (bucket.maxProb === null || r.precip_prob_pct > bucket.maxProb) bucket.maxProb = r.precip_prob_pct;
    }
  }

  const h0_6 = summarizeTriplet(Array.from(h0_6ByPt.values()));
  const h6_24 = summarizeTriplet(Array.from(h6_24ByPt.values()));
  const h24_48 = summarizeTriplet(Array.from(h24_48ByPt.values()));
  const next24 = summarizeTriplet(Array.from(n24ByPt.values()));
  const next48 = summarizeTriplet(Array.from(n48ByPt.values()));

  const snowTotals = Array.from(snowByPt.values());
  const maxSnow = snowTotals.length > 0 ? round1(Math.max(...snowTotals)) : null;

  const covered6Count = covered6.size;
  const covered24Count = covered24.size;
  const covered48Count = covered48.size;
  const partial24h = covered24Count < 22;
  const partial48h = covered48Count < 44;

  const hourlySeries = Array.from(hourlyMap.values())
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
    .map((b) => {
      const pCount = b.precips.length;
      const rCount = b.rates.length;
      return {
        timestamp: b.timestamp,
        mean_mm: pCount > 0 ? round2(b.precips.reduce((acc, v) => acc + v, 0) / pCount) : null,
        min_mm: pCount > 0 ? round2(Math.min(...b.precips)) : null,
        max_mm: pCount > 0 ? round2(Math.max(...b.precips)) : null,
        mean_rate_mm_hr: rCount > 0 ? round2(b.rates.reduce((acc, v) => acc + v, 0) / rCount) : null,
        max_prob_pct: b.maxProb !== null ? round1(b.maxProb) : null,
        point_count: b.pointCount
      };
    });

  return {
    zone_id: zoneId,
    point_count: pointIds.size,
    next_6h_mm: h0_6,
    next_24h_mm: next24,
    next_48h_mm: next48,
    h0_6_mm: h0_6,
    h6_24_mm: h6_24,
    h24_48_mm: h24_48,
    peak_rate_mm_hr: round2(peakRate),
    max_precip_prob_pct: round1(maxProb),
    max_snow_mm: maxSnow,
    min_temp_c: round1(minTemp),
    freezing_risk_points: Array.from(freezingSet).sort(),
    covered_hours_6h: covered6Count,
    covered_hours_24h: covered24Count,
    covered_hours_48h: covered48Count,
    partial_24h: partial24h,
    partial_48h: partial48h,
    partial: partial24h || partial48h,
    stale,
    revision: computeRevisionTrend(latestRows, priorRows, priorRunTime, anchorHourMs),
    hourly_series: hourlySeries
  };
}

function buildDunballEstuaryBlock(latestRows, pointsMeta, anchorHourMs) {
  const end48 = anchorHourMs + 48 * 3600000;
  const meta = pointsMeta.find((p) => p.point_id === '52163') || {
    point_id: '52163',
    name: 'Dunball Tidal Outfall (Parrett Estuary)',
    zone_id: 'moors_lowland',
    role: 'estuary_surge_context'
  };

  const hourly = [];
  let minMslp = null;
  let maxWind = null;
  let maxGust = null;

  for (const r of latestRows) {
    if (r.point_id !== '52163') continue;
    const tMs = Date.parse(r.target_time);
    if (!Number.isFinite(tMs) || tMs < anchorHourMs || tMs >= end48) continue;

    if (typeof r.mslp_hpa === 'number' && Number.isFinite(r.mslp_hpa)) {
      if (minMslp === null || r.mslp_hpa < minMslp) minMslp = r.mslp_hpa;
    }
    if (typeof r.wind_speed_10m_ms === 'number' && Number.isFinite(r.wind_speed_10m_ms)) {
      if (maxWind === null || r.wind_speed_10m_ms > maxWind) maxWind = r.wind_speed_10m_ms;
    }
    if (typeof r.wind_gust_10m_ms === 'number' && Number.isFinite(r.wind_gust_10m_ms)) {
      if (maxGust === null || r.wind_gust_10m_ms > maxGust) maxGust = r.wind_gust_10m_ms;
    }

    hourly.push({
      target_time: r.target_time,
      mslp_hpa: round1(r.mslp_hpa),
      wind_speed_10m_ms: round1(r.wind_speed_10m_ms),
      wind_dir_deg: round1(r.wind_dir_deg),
      wind_gust_10m_ms: round1(r.wind_gust_10m_ms),
      weather_code: r.weather_code ?? null
    });
  }

  if (hourly.length === 0) return null;
  hourly.sort((a, b) => a.target_time.localeCompare(b.target_time));

  return {
    point_id: '52163',
    name: meta.name,
    zone_id: meta.zone_id,
    role: meta.role,
    min_mslp_hpa: round1(minMslp),
    max_wind_speed_ms: round1(maxWind),
    max_wind_gust_ms: round1(maxGust),
    hourly
  };
}

/**
 * Computes the segregated `/api/forecast` snapshot from `rainfall_forecasts`.
 * Returns `null` when the table is missing or empty.
 *
 * @param {import('better-sqlite3').Database|null|undefined} dbInstance
 * @param {object} [options]
 * @param {number} [options.nowMs]
 * @param {Array<object>} [options.points]
 * @returns {object|null}
 */
export function getForecastSnapshot(dbInstance, options = {}) {
  if (!hasForecastsTable(dbInstance)) return null;

  const nowMs = options.nowMs ?? Date.now();
  const pointsMeta = Array.isArray(options.points) ? options.points : loadForecastPoints().points;
  const expectedPointCount = pointsMeta.length || 16;

  // Prefer the latest complete run (within STALE_RUN_AGE_HOURS) so a mid-batch 429 or
  // rolling modelRunDate transition never blanks out healthy zones or Dunball 52163.
  const recentRuns = dbInstance.prepare(`
    SELECT model_run_time, COUNT(DISTINCT point_id) AS cnt
    FROM rainfall_forecasts
    GROUP BY model_run_time
    ORDER BY model_run_time DESC
    LIMIT 8
  `).all();
  if (!recentRuns || recentRuns.length === 0) return null;

  const latestAny = recentRuns[0];
  let selectedRun = latestAny;
  if (latestAny.cnt < expectedPointCount) {
    const freshComplete = recentRuns.find((r) => {
      if (r.cnt < expectedPointCount) return false;
      const ms = Date.parse(r.model_run_time);
      return Number.isFinite(ms) && ((nowMs - ms) / 3600000) <= STALE_RUN_AGE_HOURS;
    });
    if (freshComplete) selectedRun = freshComplete;
  }

  const latestRunTime = selectedRun.model_run_time;
  const latestRunMs = Date.parse(latestRunTime);
  const runAgeHours = Number.isFinite(latestRunMs)
    ? Math.max(0, round1((nowMs - latestRunMs) / 3600000))
    : null;
  const stale = runAgeHours === null || runAgeHours > STALE_RUN_AGE_HOURS;

  const fetchedRow = dbInstance.prepare(
    'SELECT MAX(fetched_at) AS fetched_at FROM rainfall_forecasts WHERE model_run_time = ?'
  ).get(latestRunTime);
  const fetchedAt = fetchedRow?.fetched_at || null;

  const anchorHourMs = Math.floor(nowMs / 3600000) * 3600000;
  const latestRows = dbInstance.prepare(`
    SELECT point_id, model_run_time, target_time, catchment_id, zone_id, lead_hours,
           precip_mm, precip_rate_mm_hr, precip_prob_pct, snow_mm, screen_temp_c,
           mslp_hpa, wind_speed_10m_ms, wind_dir_deg, wind_gust_10m_ms, weather_code
    FROM rainfall_forecasts
    WHERE model_run_time = ?
    ORDER BY target_time ASC, point_id ASC
  `).all(latestRunTime);

  const priorRunTime = findPriorModelRunTime(dbInstance, latestRunTime);
  const priorRows = priorRunTime
    ? dbInstance.prepare(`
        SELECT point_id, target_time, zone_id, precip_mm
        FROM rainfall_forecasts
        WHERE model_run_time = ?
      `).all(priorRunTime)
    : [];

  const zones = {};
  for (const zoneId of CANONICAL_FORECAST_ZONE_IDS) {
    const zLatest = latestRows.filter((r) => r.zone_id === zoneId);
    const zPrior = priorRows.filter((r) => r.zone_id === zoneId);
    zones[zoneId] = summarizeZoneRows(zoneId, zLatest, zPrior, priorRunTime, anchorHourMs, stale);
  }

  const basin = summarizeZoneRows('basin', latestRows, priorRows, priorRunTime, anchorHourMs, stale);
  const dunballEstuary = buildDunballEstuaryBlock(latestRows, pointsMeta, anchorHourMs);

  const status = stale ? 'stale' : (basin.partial ? 'partial' : 'live');
  return {
    status,
    catchment_id: 'somerset',
    provenance: FORECAST_PROVENANCE,
    generated_at: new Date(nowMs).toISOString(),
    model_run_time: latestRunTime,
    fetched_at: fetchedAt,
    prior_model_run_time: priorRunTime,
    run_age_hours: runAgeHours,
    stale,
    partial: basin.partial,
    partial_24h: basin.partial_24h,
    partial_48h: basin.partial_48h,
    freezing_risk_temp_c: FREEZING_RISK_TEMP_C,
    point_count: basin.point_count,
    points: pointsMeta,
    basin,
    zones,
    dunball_estuary: dunballEstuary
  };
}
