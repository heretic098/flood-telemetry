/**
 * Telemetry Storage, EA Ingestion & Memoized Analytics Service (Issue #118)
 *
 * Extracted from `server.js` to isolate:
 *   - EA stage & rainfall ingestion (`syncMeasure`, `syncAllTelemetry`, `syncBackfillTelemetry`)
 *   - SQLite `telemetry` snapshot reading (`getStoredTelemetry`)
 *   - Memoized `tidal_intelligence`, `wave_lag`, and `station_flatline_hours` evaluators
 *   - Catchment & topology JSON config loaders
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  sanitizeStageValue,
  STATION_REGISTRY,
  TOPOLOGY_NETWORK_CONFIG,
  computeBatchStageRates,
  computeAllStationTrajectories,
  evaluateHydrographPrecursors,
  evaluateWaveLag
} from '../js/hydro_engine.js';
import {
  validateEAIngestPayload,
  validateTidalIntelligence
} from '../js/contracts/index.js';
import { evaluateCausalEpisodes } from '../js/causal_episodes.js';
import { buildTidalIntelligence } from '../js/tidal_intelligence.js';
import { getSoilAndGroundwaterContext } from '../js/cosmos_borehole_manager.js';
import {
  correlateEventDecisions,
  backfillPendingEventSequences
} from '../js/event_camera_correlator.js';
import { processTelemetryEvents } from '../js/event_manager.js';
import {
  pollAndProcessEAWarnings,
  getActiveEAWarningStatesMap
} from '../js/ea_warning_manager.js';
import {
  DEFAULT_RAINGAUGE_SYNC_LIMIT,
  getRainfallMeasureIds,
  isRainfallMeasureId,
  fetchAndIngestRainfallMeasure,
  syncRainfallMeasure,
  getCatchmentSaturationSnapshot
} from '../js/api/rainfall_ingest.js';
import { getForecastSnapshot } from '../js/api/forecast_ingest.js';

export const MEASURE_IDS = [
  '52108-level-stage-i-15_min-mASD',
  '52109-level-stage-i-15_min-mASD',
  '52111-level-stage-i-15_min-mASD',
  '52162-level-stage-i-15_min-mAOD',
  '52118-level-stage-i-15_min-mAOD',
  '52127-level-stage-i-15_min-mAOD',
  '52116-level-stage-i-15_min-m',
  '52119-level-stage-i-15_min-mASD',
  '52233-level-stage-i-15_min-mAOD',
  '52234-level-downstage-i-15_min-mAOD',
  '52158-level-stage-i-15_min-mAOD',
  '52159-level-stage-i-15_min-mAOD',
  '52124-level-tidal_level-i-15_min-mAOD',
  '52163-level-tidal_level-i-15_min-mAOD',
  '52157-level-stage-i-15_min-mAOD',
  'E9531-level-stage-i-15_min-mAOD',
  'E9094-level-stage-i-15_min-mAOD',
  '52120-level-stage-i-15_min-mASD',
  '52152-level-stage-i-15_min-mASD',
  '52153-level-stage-i-15_min-mASD',
  // Upstream Yeo, Cam, Wriggle & Isle feeder gauges (Issue #90)
  '52121-level-stage-i-15_min-mASD',
  '52117-level-stage-i-15_min-mASD',
  '52112-level-stage-i-15_min-mASD',
  // NOTE: Weston Bampfylde (52113) active measure uses `-m` (not `-mASD`, which stopped 2026-07-01)
  '52113-level-stage-i-15_min-m',
  '52130-level-stage-i-15_min-mASD',
  '52115-level-stage-i-15_min-mASD',
  '52114-level-stage-i-15_min-mASD',
  // West Sedgemoor PS, River Parrett river-side gauge (Issue #90)
  '52125-level-stage-i-15_min-mAOD',
  // West Sedgemoor PS, West Sedgemoor Drain (Issue #54 / #69): promoted to STATION_REGISTRY
  // for drain sump monitoring & west_sedgemoor_ps staff-gauge camera mapping (polder pump triggers remain null).
  '52155-level-sump_level-i-15_min-mAOD',
  // Hinkley Point Tide Gauge (Issue #25). Ingest only for now: coastal tide gauge measure
  // polled/backfilled into historical_telemetry, not yet a STATION_REGISTRY / topology station.
  '52106-level-tidal_level-i-15_min-mAOD',
  // Ilfracombe Tide Gauge (v2.9.0, Issue #78): coastal nowcast & Hinkley failover reference (ingest-only).
  // Live EA Flood Monitoring API publishes Ilfracombe as Mean 15-min mAOD (`-Mean-15_min-mAOD`), not `-i-`.
  'E72439-level-tidal_level-Mean-15_min-mAOD',
  // Langport Great Bow (v2.12.4, Issue #129 / #128): main River Parrett 1 km upstream of Monk's Leaze (52233).
  // Ingest-only upstream reference gauge for cross-gauge uphill-drift detection and drawer cross-check.
  '52230-level-stage-i-15_min-mAOD',
  // River Brue, River Sheppey & North Drain / Huntspill (Wave 3 Issue #87, 112WAFTESR)
  '52208-level-stage-i-15_min-mASD',
  '52211-level-stage-i-15_min-mASD',
  '52207-level-stage-i-15_min-mASD',
  '52206-level-stage-i-15_min-mASD',
  '52226-level-4-i-15_min-mASD',
  'E4660-level-1-i-15_min-mASD',
  '52212-level-stage-i-15_min-mASD',
  '52213-level-stage-i-15_min-mAOD',
  'E10525-level-downstage-i-15_min-mAOD',
  'E10565-level-stage-i-15_min-m',
  'E9092-level-1-i-15_min-mAOD',
  // Somerset River Axe & Cheddar Yeo (Wave 4 Issue #88, 112WAFTNSA / 112FWTBRE03 / 112FWTUPH01-02)
  '52205-level-stage-i-15_min-mASD',
  '52229-level-1-i-15_min-mASD',
  '51130-level-stage-i-15_min-mAOD'
];

export const TIDAL_INTELLIGENCE_MEASURES = Object.freeze([
  '52163-level-tidal_level-i-15_min-mAOD',
  'E9094-level-stage-i-15_min-mAOD',
  'E9531-level-stage-i-15_min-mAOD',
  '52106-level-tidal_level-i-15_min-mAOD',
  'E72439-level-tidal_level-Mean-15_min-mAOD',
  '52127-level-stage-i-15_min-mAOD',
  '52118-level-stage-i-15_min-mAOD',
  '52119-level-stage-i-15_min-mASD'
]);

const WAVE_LAG_STATION_IDS = Object.freeze([
  '52108', '52109', '52162', '52118', '52116', '52119', '52233', '52120', '52153'
]);

const TIDAL_INTELLIGENCE_TTL_MS = 60_000;
const WAVE_LAG_TTL_MS = 60_000;
const FLATLINE_HOURS_TTL_MS = 60_000;
const INCOMPLETE_SYNC_COOLDOWN_MS = 5 * 60 * 1000;

/** Upper bound for any single upstream EA request, so a hung socket can never wedge the sync loop. */
export const EA_FETCH_TIMEOUT_MS = 10_000;
/** Larger allowance for bulk backfill pulls (e.g. 2,688 readings per measure). */
export const EA_BULK_FETCH_TIMEOUT_MS = 30_000;
const EA_BULK_LIMIT_THRESHOLD = DEFAULT_RAINGAUGE_SYNC_LIMIT; // largest routine live pull (192); above that is a bulk backfill

/** Picks the per-request timeout: explicit override, else 30s for bulk limits, else 10s. */
export function resolveEaFetchTimeoutMs(limit, explicitTimeoutMs) {
  if (Number.isFinite(explicitTimeoutMs) && explicitTimeoutMs > 0) return explicitTimeoutMs;
  return limit > EA_BULK_LIMIT_THRESHOLD ? EA_BULK_FETCH_TIMEOUT_MS : EA_FETCH_TIMEOUT_MS;
}

/**
 * Wraps a fetch implementation so every outbound EA request carries an AbortSignal timeout
 * (combined with any caller-supplied signal, whichever fires first). Aborts also cover stalled response bodies.
 */
function withEaTimeout(fetchFn, timeoutMs = EA_FETCH_TIMEOUT_MS) {
  return (url, init = {}) => fetchFn(url, {
    ...init,
    signal: init.signal
      ? globalThis.AbortSignal.any([init.signal, globalThis.AbortSignal.timeout(timeoutMs)])
      : globalThis.AbortSignal.timeout(timeoutMs)
  });
}

/**
 * Normalizes SQLite or heterogeneous timestamps to strict ISO-8601 strings [WP 1.3]
 * @param {string|Date|number|null} val
 * @returns {string}
 */
export function normalizeToIsoString(val) {
  if (!val) return new Date().toISOString();
  if (typeof val === 'string') {
    if (val.includes('T') && (val.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(val))) {
      return val;
    }
    const parseStr = !val.includes('T') ? val.replace(' ', 'T') + 'Z' : val;
    const date = new Date(parseStr);
    if (!isNaN(date.getTime())) {
      return date.toISOString();
    }
    const fallback = new Date(val);
    if (!isNaN(fallback.getTime())) {
      return fallback.toISOString();
    }
  } else if (val instanceof Date) {
    return val.toISOString();
  } else if (typeof val === 'number') {
    return new Date(val).toISOString();
  }
  return new Date().toISOString();
}

/**
 * Environment variable trigger helper
 */
export function shouldTriggerBackfill(envVar = process.env.BACKFILL_TELEMETRY || process.env.TRIGGER_BACKFILL) {
  if (!envVar) return false;
  const val = envVar.trim().toLowerCase();
  return val === 'true' || val === '1' || val === 'yes';
}

function getWaveLagMeasureIds() {
  const ids = [];
  const seen = new Set();
  for (const stationId of WAVE_LAG_STATION_IDS) {
    const reg = STATION_REGISTRY[stationId];
    if (!reg) continue;
    const candidates = [reg.measure_id, ...(Array.isArray(reg.alt_measure_ids) ? reg.alt_measure_ids : [])];
    for (const mId of candidates) {
      if (mId && !seen.has(mId)) {
        seen.add(mId);
        ids.push(mId);
      }
    }
  }
  return ids;
}

/**
 * Creates the server telemetry service bound to the SQLite handle, static config paths,
 * and camera workers.
 *
 * @param {object} deps
 * @param {object} deps.db
 * @param {string} deps.publicDir
 * @param {string} deps.tidalConstantsPath
 * @param {object|null} deps.cameraBufferWorker
 * @param {object} deps.tigrisArchiveStore
 */
export function createTelemetryService({
  db,
  publicDir,
  tidalConstantsPath,
  cameraBufferWorker,
  tigrisArchiveStore
}) {
  const catchmentsDir = path.join(publicDir, 'js', 'config', 'catchments');
  const topologyNetworkPath = path.join(publicDir, 'js', 'config', 'topology_network.json');

  let tidalConstants = null;
  try {
    if (fs.existsSync(tidalConstantsPath)) {
      tidalConstants = JSON.parse(fs.readFileSync(tidalConstantsPath, 'utf-8'));
    }
  } catch (err) {
    console.warn('[Tidal Constants Warning] Could not load data/tidal_constants.json:', err.message);
    tidalConstants = null;
  }

  let tidalIntelligenceCache = null;
  let waveLagCache = null;
  let flatlineHoursCache = new WeakMap();
  let isSyncRunning = false;
  let consecutiveFullPollFailures = 0;
  let lastIncompleteSyncAttemptMs = 0;

  function resetTidalIntelligenceCache() {
    tidalIntelligenceCache = null;
  }

  function resetWaveLagCache() {
    waveLagCache = null;
  }

  function resetFlatlineHoursCache() {
    flatlineHoursCache = new WeakMap();
  }

  function resetIncompleteSyncCooldown() {
    lastIncompleteSyncAttemptMs = 0;
  }

  function isTelemetrySyncRunning() {
    return isSyncRunning;
  }

  function getStoredTelemetry(dbInstance = db) {
    const rows = dbInstance.prepare('SELECT measure_id, readings_json, updated_at FROM telemetry').all();
    const measures = {};
    const measures_summary = {};
    let latestDbUpdate = null;
    let latestEaReadingAt = null;

    for (const r of rows) {
      try {
        const readings = JSON.parse(r.readings_json);
        measures[r.measure_id] = readings;
        if (!latestDbUpdate || r.updated_at > latestDbUpdate) {
          latestDbUpdate = r.updated_at;
        }
        if (readings && readings.length > 0 && readings[0].dateTime) {
          const itemTime = readings[0].dateTime;
          measures_summary[r.measure_id] = itemTime;
          if (!latestEaReadingAt || new Date(itemTime) > new Date(latestEaReadingAt)) {
            latestEaReadingAt = itemTime;
          }
        }
      } catch {
        console.warn('JSON parse error for measure:', r.measure_id);
      }
    }
    return {
      measures,
      db_synced_at: latestDbUpdate,
      latest_ea_reading_at: latestEaReadingAt,
      measures_summary
    };
  }

  /**
   * Computes and memoizes multi-day consecutive flatline duration (hours) from `historical_telemetry`
   * for any station whose 24h reading buffer is static (variance < 0.002m), so callers
   * evaluating 24h slices can distinguish short-term quiet ponding (<= 72h) from
   * multi-day/multi-month frozen sensors (e.g. 52234 stuck for 115+ days) [Issue #126].
   *
   * Memoized per `dbInstance` by `(dbSyncedAt, flatCandidatesSignature)` with a 60s TTL
   * matching `getTidalIntelligenceMemoized` / `getWaveLagMemoized` [Issue #118].
   */
  function computeStationFlatlineHours(measures, dbInstance = db, options = {}) {
    const flatlineHoursByStation = {};
    if (!measures || typeof measures !== 'object' || !dbInstance) return flatlineHoursByStation;

    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const dbSyncedAt = options.dbSyncedAt || '';

    const flatCandidates = [];
    for (const [stationId, reg] of Object.entries(STATION_REGISTRY)) {
      const measureId = reg?.measure_id;
      if (!measureId) continue;
      const readings = measures[measureId];
      if (!Array.isArray(readings) || readings.length < 48) continue;

      const latest = readings[0];
      const latestVal = (latest && latest.value !== null && latest.value !== undefined && latest.value !== '' && Number.isFinite(Number(latest.value)))
        ? Number(latest.value)
        : null;
      const latestTs = latest && (latest.dateTime || latest.date_time || latest.timestamp);
      if (latestVal === null || !latestTs) continue;
      const latestMs = new Date(latestTs).getTime();
      if (!Number.isFinite(latestMs)) continue;

      // Only hit historical_telemetry when the entire recent buffer (>= 48 readings) is flatlined
      let allFlat = true;
      for (let i = 1; i < readings.length; i++) {
        const rv = readings[i]?.value;
        const v = (rv !== null && rv !== undefined && rv !== '' && Number.isFinite(Number(rv)))
          ? Number(rv)
          : null;
        if (v === null || Math.abs(v - latestVal) >= 0.002) {
          allFlat = false;
          break;
        }
      }
      if (allFlat) {
        flatCandidates.push({ stationId, measureId, latestVal, latestTs, latestMs, len: readings.length });
      }
    }

    if (flatCandidates.length === 0) {
      return flatlineHoursByStation;
    }

    const cacheKey = `${dbSyncedAt}|${flatCandidates.map(c => `${c.stationId}:${c.latestTs}:${c.latestVal}:${c.len}`).join(',')}`;
    const cached = flatlineHoursCache.get(dbInstance);
    if (
      cached &&
      cached.key === cacheKey &&
      nowMs >= cached.nowMs &&
      nowMs < cached.expiresAtMs
    ) {
      return { ...cached.result };
    }

    let lastDiffStmt;
    let earliestStmt;
    try {
      lastDiffStmt = dbInstance.prepare(
        'SELECT date_time FROM historical_telemetry WHERE measure_id = ? AND value IS NOT NULL AND ABS(value - ?) >= 0.002 ORDER BY date_time DESC LIMIT 1'
      );
      earliestStmt = dbInstance.prepare(
        'SELECT MIN(date_time) AS earliest_time FROM historical_telemetry WHERE measure_id = ? AND value IS NOT NULL'
      );
    } catch {
      return flatlineHoursByStation;
    }

    for (const c of flatCandidates) {
      try {
        const lastDiff = lastDiffStmt.get(c.measureId, c.latestVal);
        const anchorTs = lastDiff?.date_time || earliestStmt.get(c.measureId)?.earliest_time || null;
        if (!anchorTs) continue;
        const anchorMs = new Date(anchorTs).getTime();
        if (!Number.isFinite(anchorMs) || c.latestMs <= anchorMs) continue;
        const hours = Number(((c.latestMs - anchorMs) / (1000 * 60 * 60)).toFixed(1));
        if (hours > 24) {
          flatlineHoursByStation[c.stationId] = hours;
        }
      } catch {
        // Ignore transient DB query errors; evaluateStationFreshness falls back to 24h buffer
      }
    }

    flatlineHoursCache.set(dbInstance, {
      key: cacheKey,
      nowMs,
      expiresAtMs: nowMs + FLATLINE_HOURS_TTL_MS,
      result: { ...flatlineHoursByStation }
    });

    return flatlineHoursByStation;
  }

  function getTidalIntelligenceMemoized({
    nowMs = Date.now(),
    stored = null,
    dbInstance = db,
    constants = tidalConstants,
    forecast = undefined
  } = {}) {
    const safeStored = stored && typeof stored === 'object' ? stored : getStoredTelemetry();
    const storedMeasures = safeStored.measures || {};
    const forecastSnap = forecast !== undefined
      ? forecast
      : (() => {
          if (!dbInstance) return null;
          try {
            return getForecastSnapshot(dbInstance, { nowMs });
          } catch {
            return null;
          }
        })();
    const sinceIso = new Date(nowMs - 110 * 3600000).toISOString();
    const placeholders = TIDAL_INTELLIGENCE_MEASURES.map(() => '?').join(', ');

    let rows = [];
    try {
      rows = dbInstance.prepare(`
        SELECT measure_id, date_time, value
        FROM historical_telemetry
        WHERE measure_id IN (${placeholders})
          AND date_time >= ?
        ORDER BY date_time ASC
      `).all(...TIDAL_INTELLIGENCE_MEASURES, sinceIso);
    } catch (err) {
      console.warn('[Tidal Intelligence Warning] Could not query historical_telemetry:', err.message);
      rows = [];
    }

    const byMeasure = new Map();
    for (const mId of TIDAL_INTELLIGENCE_MEASURES) {
      byMeasure.set(mId, new Map());
    }

    for (const r of rows) {
      const map = byMeasure.get(r.measure_id);
      if (!map) continue;
      const ms = Date.parse(r.date_time);
      const val = typeof r.value === 'number' ? r.value : Number(r.value);
      if (Number.isFinite(ms) && Number.isFinite(val)) {
        map.set(ms, { dateTime: r.date_time, value: val });
      }
    }

    for (const mId of TIDAL_INTELLIGENCE_MEASURES) {
      const map = byMeasure.get(mId);
      const candidates = [storedMeasures[mId]];
      if (mId === '52119-level-stage-i-15_min-mASD' && Array.isArray(STATION_REGISTRY['52119']?.alt_measure_ids)) {
        for (const alt of STATION_REGISTRY['52119'].alt_measure_ids) {
          candidates.push(storedMeasures[alt]);
        }
      }
      for (const liveArr of candidates) {
        if (!Array.isArray(liveArr)) continue;
        for (const item of liveArr) {
          if (!item || typeof item !== 'object') continue;
          const dt = item.dateTime || item.date_time || item.date;
          const ms = dt ? Date.parse(dt) : NaN;
          const val = typeof item.value === 'number' ? item.value : Number(item.value);
          if (Number.isFinite(ms) && Number.isFinite(val)) {
            map.set(ms, { dateTime: dt, value: val });
          }
        }
      }
    }

    const keyParts = [constants ? (constants.v || 'custom') : 'null'];
    const series = {};
    for (const mId of TIDAL_INTELLIGENCE_MEASURES) {
      const map = byMeasure.get(mId);
      const entries = [...map.entries()].sort((a, b) => a[0] - b[0]);
      const latestDt = entries.length > 0 ? entries[entries.length - 1][1].dateTime : 'none';
      keyParts.push(`${mId}:${latestDt}:${entries.length}`);
      series[mId] = entries.map(([, pt]) => pt);
    }

    if (forecastSnap && typeof forecastSnap === 'object') {
      const fz = forecastSnap.zones || {};
      const zSig = [
        fz.tone_upland?.next_48h_mm?.mean ?? 'n',
        fz.parrett_upland?.next_48h_mm?.mean ?? 'n',
        fz.isle_upland?.next_48h_mm?.mean ?? 'n',
        fz.moors_lowland?.next_48h_mm?.mean ?? 'n'
      ].join(',');
      const fd = forecastSnap.dunball_estuary;
      const dSig = fd
        ? `${fd.hourly?.length ?? 0}:${fd.min_mslp_hpa ?? 'n'}:${fd.max_wind_speed_ms ?? 'n'}:${fd.max_wind_gust_ms ?? 'n'}`
        : 'null';
      keyParts.push(
        `forecast:${forecastSnap.model_run_time || 'none'}:${forecastSnap.status || 'none'}:${Boolean(forecastSnap.stale)}:${Boolean(forecastSnap.partial)}:${Boolean(forecastSnap.partial_48h)}:${forecastSnap.fetched_at || 'none'}:${zSig}:${dSig}`
      );
    } else {
      keyParts.push('forecast:null');
    }

    const key = keyParts.join('|');
    if (
      tidalIntelligenceCache &&
      tidalIntelligenceCache.key === key &&
      nowMs >= tidalIntelligenceCache.nowMs &&
      nowMs < tidalIntelligenceCache.expiresAtMs
    ) {
      return tidalIntelligenceCache.block;
    }

    try {
      const block = buildTidalIntelligence({
        nowMs,
        series,
        constants,
        registry: STATION_REGISTRY,
        forecast: forecastSnap
      });
      const validation = validateTidalIntelligence(block);
      if (!validation.valid) {
        console.error('[Contract Violation] tidal_intelligence:', validation.errors.slice(0, 2).join('; '));
        tidalIntelligenceCache = { key, nowMs, expiresAtMs: nowMs + TIDAL_INTELLIGENCE_TTL_MS, block: null };
        return null;
      }
      tidalIntelligenceCache = { key, nowMs, expiresAtMs: nowMs + TIDAL_INTELLIGENCE_TTL_MS, block };
      return block;
    } catch (err) {
      console.error('[Tidal Intelligence Error] Failed to build tidal_intelligence:', err.message);
      tidalIntelligenceCache = { key, nowMs, expiresAtMs: nowMs + TIDAL_INTELLIGENCE_TTL_MS, block: null };
      return null;
    }
  }

  /**
   * Builds and memoizes Issue #94 Observational Upstream Wave-Lag state across both
   * /api/status and /api/topology for strict parity ([RULE-PAR-01]), merging trailing
   * 76h historical_telemetry rows with live stored.measures for 72h Second-Wave lookback.
   */
  function getWaveLagMemoized({
    nowMs = Date.now(),
    stored = null,
    dbInstance = db,
    tidalIntelligence = null,
    catchmentSaturation = null,
    trajectories = null
  } = {}) {
    const safeStored = stored && typeof stored === 'object' ? stored : getStoredTelemetry();
    const storedMeasures = safeStored.measures || {};
    const measureIds = getWaveLagMeasureIds();
    const sinceIso = new Date(nowMs - 76 * 3600000).toISOString();

    let rows = [];
    if (measureIds.length > 0) {
      const placeholders = measureIds.map(() => '?').join(', ');
      try {
        rows = dbInstance.prepare(`
          SELECT measure_id, date_time, value
          FROM historical_telemetry
          WHERE measure_id IN (${placeholders})
            AND date_time >= ?
          ORDER BY date_time ASC
        `).all(...measureIds, sinceIso);
      } catch (err) {
        console.warn('[Wave-Lag Warning] Could not query historical_telemetry:', err.message);
        rows = [];
      }
    }

    const byMeasure = new Map();
    for (const mId of measureIds) {
      byMeasure.set(mId, new Map());
    }

    for (const r of rows) {
      const map = byMeasure.get(r.measure_id);
      if (!map) continue;
      const ms = Date.parse(r.date_time);
      const val = typeof r.value === 'number' ? r.value : Number(r.value);
      if (Number.isFinite(ms) && Number.isFinite(val)) {
        map.set(ms, { dateTime: r.date_time, value: val });
      }
    }

    for (const mId of measureIds) {
      const map = byMeasure.get(mId);
      const liveArr = storedMeasures[mId];
      if (!Array.isArray(liveArr)) continue;
      for (const item of liveArr) {
        if (!item || typeof item !== 'object') continue;
        const dt = item.dateTime || item.date_time || item.date;
        const ms = dt ? Date.parse(dt) : NaN;
        const val = typeof item.value === 'number' ? item.value : Number(item.value);
        if (Number.isFinite(ms) && Number.isFinite(val)) {
          map.set(ms, { dateTime: dt, value: val });
        }
      }
    }

    const api30Part = catchmentSaturation && Number.isFinite(Number(catchmentSaturation.api_30_mm))
      ? Number(catchmentSaturation.api_30_mm).toFixed(2)
      : 'null';
    const tidalPart = tidalIntelligence?.generated_at || 'none';
    const keyParts = [`api30:${api30Part}`, `tidal:${tidalPart}`];
    const waveLagMeasures = {};
    for (const mId of measureIds) {
      const entries = [...byMeasure.get(mId).entries()].sort((a, b) => a[0] - b[0]);
      const latestDt = entries.length > 0 ? entries[entries.length - 1][1].dateTime : 'none';
      keyParts.push(`${mId}:${latestDt}:${entries.length}`);
      waveLagMeasures[mId] = entries.map(([, pt]) => pt);
    }

    const key = keyParts.join('|');
    if (
      waveLagCache &&
      waveLagCache.key === key &&
      nowMs >= waveLagCache.nowMs &&
      nowMs < waveLagCache.expiresAtMs
    ) {
      return waveLagCache.block;
    }

    const previousReliefState = waveLagCache
      ? (waveLagCache.key === key ? waveLagCache.prevReliefUsed : waveLagCache.block?.relief_on_the_way || null)
      : null;

    try {
      const block = evaluateWaveLag(waveLagMeasures, {
        nowMs,
        catchmentSaturation,
        tidalIntelligence,
        trajectories,
        previousReliefState
      });
      waveLagCache = {
        key,
        nowMs,
        expiresAtMs: nowMs + WAVE_LAG_TTL_MS,
        prevReliefUsed: previousReliefState,
        block
      };
      return block;
    } catch (err) {
      console.error('[Wave-Lag Error] Failed to evaluate wave_lag:', err.message);
      waveLagCache = {
        key,
        nowMs,
        expiresAtMs: nowMs + WAVE_LAG_TTL_MS,
        prevReliefUsed: previousReliefState,
        block: null
      };
      return null;
    }
  }

  /**
   * Asynchronous background telemetry backfill worker
   */
  async function syncBackfillTelemetry(dbInstance = db, measures = null, fetchFn = globalThis.fetch, sinceDate = null) {
    if (!sinceDate) {
      const d = new Date(Date.now() - 28 * 24 * 60 * 60 * 1000);
      sinceDate = d.toISOString();
    }

    const targetMeasures = Array.isArray(measures)
      ? measures
      : [...MEASURE_IDS, ...getRainfallMeasureIds()];

    console.log(`[Backfill Worker] Starting 28-day telemetry backfill for ${targetMeasures.length} measures (since ${sinceDate})...`);

    const stmt = dbInstance.prepare(`
      INSERT INTO historical_telemetry (measure_id, date_time, value, delta_15m_m, rate_1h_m_per_hr, rate_3h_m_per_hr)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(measure_id, date_time) DO UPDATE SET
        delta_15m_m = COALESCE(historical_telemetry.delta_15m_m, excluded.delta_15m_m),
        rate_1h_m_per_hr = COALESCE(historical_telemetry.rate_1h_m_per_hr, excluded.rate_1h_m_per_hr),
        rate_3h_m_per_hr = COALESCE(historical_telemetry.rate_3h_m_per_hr, excluded.rate_3h_m_per_hr)
    `);

    const transaction = dbInstance.transaction((readings) => {
      let count = 0;
      for (const r of readings) {
        const cleanVal = sanitizeStageValue(r.value);
        const info = stmt.run(
          r.measure_id,
          r.dateTime,
          cleanVal,
          r.delta_15m_m ?? null,
          r.rate_1h_m_per_hr ?? null,
          r.rate_3h_m_per_hr ?? null
        );
        if (info.changes > 0) count++;
      }
      return count;
    });

    let totalInserted = 0;

    for (const id of targetMeasures) {
      const url = `https://environment.data.gov.uk/flood-monitoring/id/measures/${id}/readings?since=${sinceDate}&_sorted&_limit=10000`;
      try {
        if (isRainfallMeasureId(id)) {
          const rainfallRes = await fetchAndIngestRainfallMeasure(
            dbInstance,
            id,
            url,
            fetchFn,
            '[Backfill Worker Rainfall]'
          );
          totalInserted += rainfallRes.inserted;
          await new Promise(r => setTimeout(r, 100));
          continue;
        }

        const res = await fetchFn(url);
        if (!res.ok) {
          console.warn(`[Backfill Worker Warning] HTTP ${res.status} for measure ${id}`);
          continue;
        }

        const data = await res.json();
        const validation = validateEAIngestPayload(data, id);
        if (!validation.valid) {
          console.warn(`[Backfill Worker Contract Warning] Schema validation failed for ${id}:`, validation.errors.slice(0, 2).join('; '));
          continue;
        }

        if (validation.rejectedCount > 0) {
          console.warn(`[Backfill Worker Sanitizer] Dropped ${validation.rejectedCount} invalid reading(s) for ${id}:`, validation.warnings.slice(0, 2).join('; '));
        }

        if (validation.cleanItems.length > 0) {
          const enrichedItems = computeBatchStageRates(validation.cleanItems);
          const items = enrichedItems.map(item => ({
            measure_id: id,
            dateTime: item.dateTime,
            value: item.value,
            delta_15m_m: item.delta_15m_m ?? null,
            rate_1h_m_per_hr: item.rate_1h_m_per_hr ?? null,
            rate_3h_m_per_hr: item.rate_3h_m_per_hr ?? null
          }));

          const inserted = transaction(items);
          totalInserted += inserted;

          if (items.length > 0) {
            const telemetryStmt = dbInstance.prepare("INSERT OR REPLACE INTO telemetry (measure_id, readings_json, updated_at) VALUES (?, ?, datetime('now'))");
            telemetryStmt.run(id, JSON.stringify(items.slice(0, 2688)));
          }
        }
      } catch (err) {
        console.warn(`[Backfill Worker Error] Partial backfill failure for ${id}:`, err.message);
      }
      await new Promise(r => setTimeout(r, 100));
    }

    console.log(`[Backfill Worker] Telemetry backfill complete. Total new records inserted: ${totalInserted}`);
    return totalInserted;
  }

  async function syncMeasure(measureId, limit = 96, fetchFn = globalThis.fetch, dbInstance = db) {
    if (isRainfallMeasureId(measureId)) {
      return syncRainfallMeasure(measureId, limit, fetchFn, dbInstance);
    }

    const url = `https://environment.data.gov.uk/flood-monitoring/id/measures/${measureId}/readings?_sorted&_limit=${limit}`;
    try {
      const res = await fetchFn(url);
      if (!res || res.ok === false) {
        console.warn(`[SQLite Ingest Warning] HTTP ${res ? res.status : 'unknown'} for ${measureId}`);
        return null;
      }
      const data = await res.json();
      const validation = validateEAIngestPayload(data, measureId);
      if (!validation.valid) {
        console.warn(`[SQLite Ingest Contract Warning] Invalid payload for ${measureId}:`, validation.errors.slice(0, 2).join('; '));
        return null;
      }

      if (validation.rejectedCount > 0) {
        console.warn(`[SQLite Ingest Sanitizer] Dropped ${validation.rejectedCount} invalid reading(s) for ${measureId}:`, validation.warnings.slice(0, 2).join('; '));
      }

      if (validation.cleanItems.length > 0) {
        const stmt = dbInstance.prepare("INSERT OR REPLACE INTO telemetry (measure_id, readings_json, updated_at) VALUES (?, ?, datetime('now'))");
        stmt.run(measureId, JSON.stringify(validation.cleanItems));

        const enrichedItems = computeBatchStageRates(validation.cleanItems);
        const histStmt = dbInstance.prepare(`
          INSERT INTO historical_telemetry (measure_id, date_time, value, delta_15m_m, rate_1h_m_per_hr, rate_3h_m_per_hr)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(measure_id, date_time) DO UPDATE SET
            delta_15m_m = COALESCE(historical_telemetry.delta_15m_m, excluded.delta_15m_m),
            rate_1h_m_per_hr = COALESCE(historical_telemetry.rate_1h_m_per_hr, excluded.rate_1h_m_per_hr),
            rate_3h_m_per_hr = COALESCE(historical_telemetry.rate_3h_m_per_hr, excluded.rate_3h_m_per_hr)
        `);
        const histTx = dbInstance.transaction((items) => {
          for (const item of items) {
            const cleanVal = sanitizeStageValue(item.value);
            histStmt.run(
              measureId,
              item.dateTime,
              cleanVal,
              item.delta_15m_m ?? null,
              item.rate_1h_m_per_hr ?? null,
              item.rate_3h_m_per_hr ?? null
            );
          }
        });
        histTx(enrichedItems);

        return validation.cleanItems;
      }
    } catch (err) {
      console.warn(`[SQLite Ingest Warning] Failed to sync ${measureId}:`, err.message);
    }
    return null;
  }

  async function syncAllTelemetry(overrideLimit = null, fetchFn = globalThis.fetch, dbInstance = db, options = {}) {
    if (isSyncRunning) {
      console.log('[SQLite Ingest] Sync already in progress, skipping concurrent run.');
      return;
    }
    isSyncRunning = true;
    try {
      const isBackfill = shouldTriggerBackfill();
      const limit = overrideLimit || (isBackfill ? 2688 : 96);
      const rainfallMeasureIds = getRainfallMeasureIds();
      const rainfallLimit = overrideLimit || (isBackfill ? 2688 : DEFAULT_RAINGAUGE_SYNC_LIMIT);
      const guardedFetch = withEaTimeout(fetchFn, resolveEaFetchTimeoutMs(Math.max(limit, rainfallLimit), options.timeoutMs));
      const stageResults = await Promise.all([
        ...MEASURE_IDS.map(id => syncMeasure(id, limit, guardedFetch, dbInstance)),
        ...rainfallMeasureIds.map(id => syncMeasure(id, rainfallLimit, guardedFetch, dbInstance))
      ]);

      const stageSuccessCount = stageResults.slice(0, MEASURE_IDS.length).filter(Boolean).length;
      if (stageSuccessCount === 0 && MEASURE_IDS.length > 0) {
        consecutiveFullPollFailures += 1;
      } else {
        consecutiveFullPollFailures = 0;
      }

      // Process EA Flood Alerts & Warnings first (Issue #39) so road passability
      // event transitions immediately reflect freshly raised or cleared EA Flood Warnings.
      try {
        await pollAndProcessEAWarnings(dbInstance, guardedFetch);
      } catch (warnErr) {
        console.warn('[EA Warning Manager Warning] Failed to sync warnings:', warnErr.message);
      }

      // Process canonical telemetry events & correlate camera keyframes (Issue #23)
      const stored = getStoredTelemetry(dbInstance);
      try {
        const eaWarningStates = getActiveEAWarningStatesMap(dbInstance);
        const decisions = processTelemetryEvents(dbInstance, stored, { eaWarnings: eaWarningStates });
        if (cameraBufferWorker) {
          await correlateEventDecisions(dbInstance, decisions, {
            bufferWorker: cameraBufferWorker,
            archiveStore: tigrisArchiveStore
          });
          await backfillPendingEventSequences(dbInstance, {
            bufferWorker: cameraBufferWorker,
            archiveStore: tigrisArchiveStore
          });
        }
      } catch (evtErr) {
        console.warn('[Event Manager Warning] Failed to process telemetry events:', evtErr.message);
      }

      // Evaluate debounced causal episodes & append-only changelog ledger (Milestone 13 — #100)
      try {
        const nowMs = Date.now();
        const tidalIntelligence = getTidalIntelligenceMemoized({ nowMs, stored });
        const catchmentSaturation = getCatchmentSaturationSnapshot(dbInstance, { nowMs, measures: stored.measures });
        const trajectorySummary = computeAllStationTrajectories(stored.measures, { nowMs });
        const waveLag = getWaveLagMemoized({
          nowMs,
          stored,
          dbInstance,
          tidalIntelligence,
          catchmentSaturation,
          trajectories: trajectorySummary.stations
        });
        const precursors = evaluateHydrographPrecursors(stored.measures, { nowMs });
        const soilContext = getSoilAndGroundwaterContext(dbInstance, { nowMs });
        const latestEaMs = stored.latest_ea_reading_at ? Date.parse(stored.latest_ea_reading_at) : NaN;
        const latestReadingAgeMinutes = Number.isFinite(latestEaMs)
          ? Math.max(0, (nowMs - latestEaMs) / 60000)
          : null;

        evaluateCausalEpisodes(dbInstance, {
          nowMs,
          measures: stored.measures,
          precursors,
          waveLag,
          tidalIntelligence,
          catchmentSaturation,
          soilContext,
          opsHealth: {
            consecutiveFullPollFailures,
            latestReadingAgeMinutes
          }
        });
      } catch (epErr) {
        console.warn('[Causal Episodes Warning] Failed to evaluate causal episodes:', epErr.message);
      }
    } finally {
      isSyncRunning = false;
    }
  }

  function maybeTriggerIncompleteSync(storedMeasureCount) {
    if (storedMeasureCount >= MEASURE_IDS.length) return false;
    const nowSyncMs = Date.now();
    if (nowSyncMs - lastIncompleteSyncAttemptMs >= INCOMPLETE_SYNC_COOLDOWN_MS) {
      lastIncompleteSyncAttemptMs = nowSyncMs;
      syncAllTelemetry().catch((err) => {
        console.warn('[SQLite Ingest Warning] Background incomplete-measure sync failed:', err.message);
      });
      return true;
    }
    return false;
  }

  function getTopologyNetworkConfig() {
    try {
      if (fs.existsSync(topologyNetworkPath)) {
        return JSON.parse(fs.readFileSync(topologyNetworkPath, 'utf8'));
      }
    } catch (err) {
      console.warn('[Server Warning] Could not read topology_network.json, using default config:', err.message);
    }
    return TOPOLOGY_NETWORK_CONFIG;
  }

  function getAvailableCatchments() {
    try {
      const indexPath = path.join(publicDir, 'js', 'config', 'catchments.json');
      if (fs.existsSync(indexPath)) {
        const data = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
        if (data && Array.isArray(data.catchments)) {
          return data.catchments;
        }
      }
    } catch (err) {
      console.warn('[Server Warning] Could not read catchments.json:', err.message);
    }
    return [
      { id: 'somerset', name: 'Somerset Levels & Moors', region: 'South West', path: '/somerset', configFile: 'somerset.json' }
    ];
  }

  function getCatchmentConfig(catchmentId = 'somerset') {
    const cleanId = String(catchmentId || 'somerset').toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'somerset';
    const candidatePath = path.resolve(path.join(catchmentsDir, `${cleanId}.json`));
    if (candidatePath.startsWith(catchmentsDir + path.sep) && fs.existsSync(candidatePath)) {
      try {
        return JSON.parse(fs.readFileSync(candidatePath, 'utf8'));
      } catch (err) {
        console.warn(`[Server Warning] Could not parse catchment config ${cleanId}.json:`, err.message);
      }
    }
    const fallbackPath = path.resolve(path.join(catchmentsDir, 'somerset.json'));
    if (fs.existsSync(fallbackPath)) {
      try {
        return JSON.parse(fs.readFileSync(fallbackPath, 'utf8'));
      } catch (err) {
        console.warn('[Server Warning] Could not parse fallback somerset.json:', err.message);
      }
    }
    return null;
  }

  return {
    catchmentsDir,
    topologyNetworkConfig: getTopologyNetworkConfig(),
    getCatchmentConfig,
    getStoredTelemetry,
    computeStationFlatlineHours,
    resetFlatlineHoursCache,
    getTidalIntelligenceMemoized,
    resetTidalIntelligenceCache,
    getWaveLagMemoized,
    resetWaveLagCache,
    syncBackfillTelemetry,
    syncMeasure,
    syncAllTelemetry,
    isTelemetrySyncRunning,
    resetIncompleteSyncCooldown,
    maybeTriggerIncompleteSync,
    getTopologyNetworkConfig,
    getAvailableCatchments
  };
}
