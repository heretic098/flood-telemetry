/**
 * Somerset Headwater Baseflow Daily Archive & Live 15-Min Overlay Ingestion (OGL v3.0)
 *
 * Ingests EA Hydrology daily-minimum river stage (`level-min-86400-m-qualified`)
 * for the 4 free-flowing Somerset headwater feeders (`52108`, `52109`, `52116`, `52114`)
 * into `historical_headwater_baseflow`, overlays recent days from live 15-min
 * `historical_telemetry` (with pre-MIN glitch-dropout filtering and trailing-24h live
 * baseflow), and evaluates the empirical 4-year Catchment Wetness index (`catchment_wetness`).
 *
 * Invariants:
 * - [RULE-SSOT-01]: Reads station metadata, measure IDs, datum offsets, and physical bounds
 *   from `HEADWATER_WETNESS_CALIBRATION`, `STATION_REGISTRY`, and `STATION_MAX_ON_RECORD`.
 * - [RULE-CALC-01]: Strictly stage (mAOD) and empirical percentiles (0..100). Zero cumecs.
 * - [RULE-ENT-01]: Ambient catchment context only (`is_civil_state_machine_entity: false`).
 * - [ARCH-RESI-01]: Nullable degraded/unavailable outputs; never coerces null to 0 or DRY_LOW.
 */

import { Buffer } from 'node:buffer';
import {
  STATION_REGISTRY,
  STATION_MAX_ON_RECORD,
  HYDRO_THRESHOLDS,
  sanitizeStageValue
} from '../hydro/registry.js';
import { RAINGAUGE_REGISTRY } from '../hydro/rainfall_math.js';
import {
  CATCHMENT_WETNESS_CALIBRATION_WINDOW,
  HEADWATER_FEEDER_ORDER,
  HEADWATER_WETNESS_CALIBRATION,
  computeHeadwaterPercentile,
  computeRoundedMedianPercentile,
  classifyCatchmentWetnessBand
} from '../hydro/catchment_wetness_calibration.js';
import { recordExternalContextSync } from '../../server/poller_registry.js';

export const EA_HYDROLOGY_ORIGIN = 'https://environment.data.gov.uk';
export const HEADWATER_COLD_START_MIN_ROWS = 300;
export const HEADWATER_COLD_START_LOOKBACK_DAYS = 370;
export const HEADWATER_STEADY_LOOKBACK_DAYS = 45;
export const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
export const MAX_CSV_BYTES = 2 * 1024 * 1024;
export const GLITCH_DROPOUT_DELTA_M = 0.30;
export const GLITCH_ADJACENT_MAX_GAP_MS = 30 * 60_000;
export const MIN_VALID_READINGS_PER_DAY = 24;
export const LIVE_TRAILING_FRESH_MAX_AGE_MS = 6 * 3600_000;
export const STALE_MAX_AGE_MS = 24 * 3600_000;
export const QUALIFIED_FRESH_MAX_DAYS = 2;
export const FUTURE_DATE_TOLERANCE_MS = 2 * 86_400_000;

const SOMERSET_RAINGAUGE_ZONES = Object.freeze([
  'tone_upland',
  'parrett_upland',
  'isle_upland',
  'moors_lowland'
]);

let activeSyncInFlight = false;

export function isHeadwaterBaseflowSyncActive() {
  return activeSyncInFlight;
}

function resolveNowMs(nowInput) {
  if (nowInput instanceof Date) {
    const ms = nowInput.getTime();
    return Number.isFinite(ms) ? ms : Date.now();
  }
  if (typeof nowInput === 'number' && Number.isFinite(nowInput)) {
    return nowInput;
  }
  if (typeof nowInput === 'string') {
    const ms = Date.parse(nowInput);
    if (Number.isFinite(ms)) return ms;
  }
  return Date.now();
}

function parseSqliteOrIsoMs(rawTs) {
  if (typeof rawTs !== 'string') return NaN;
  const trimmed = rawTs.trim();
  if (!trimmed) return NaN;
  const normalized = (!trimmed.includes('T') && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(trimmed))
    ? `${trimmed.replace(' ', 'T')}Z`
    : trimmed;
  return Date.parse(normalized);
}

/**
 * Checks post-offset stage (mAOD) against `sanitizeStageValue()` and station-specific
 * physical bounds (`baseline_invert_mAOD - 0.10` .. `MAX_ON_RECORD_MAOD + 2.0`).
 */
export function isWithinHeadwaterPhysicalBounds(stationId, stageMaod) {
  const clean = sanitizeStageValue(stageMaod);
  if (clean === null) return false;
  const reg = STATION_REGISTRY[stationId];
  if (!reg) return false;
  const minBound = (typeof reg.baseline_invert_mAOD === 'number' && Number.isFinite(reg.baseline_invert_mAOD))
    ? reg.baseline_invert_mAOD - 0.10
    : -8.0;
  const maxOnRecord = STATION_MAX_ON_RECORD[stationId]?.mAOD
    ?? HYDRO_THRESHOLDS[stationId]?.MAX_ON_RECORD_MAOD;
  const maxBound = (typeof maxOnRecord === 'number' && Number.isFinite(maxOnRecord))
    ? maxOnRecord + 2.0
    : 100.0;
  return clean >= minBound && clean <= maxBound;
}

/**
 * Builds the HTTPS-locked EA Hydrology daily-minimum CSV query URL for a headwater feeder.
 */
export function buildHeadwaterHydrologyUrl(stationId, options = {}) {
  const feeder = HEADWATER_WETNESS_CALIBRATION[String(stationId)];
  if (!feeder) {
    throw new Error(`Unsupported headwater feeder station: "${stationId}"`);
  }
  const nowMs = resolveNowMs(options.nowMs ?? options.now);
  const lookbackDays = Number.isFinite(options.lookbackDays) && options.lookbackDays >= 1
    ? Math.floor(options.lookbackDays)
    : HEADWATER_STEADY_LOOKBACK_DAYS;
  const limit = Number.isFinite(options.limit) && options.limit >= 1
    ? Math.min(5000, Math.floor(options.limit))
    : 1000;
  const sinceDate = new Date(nowMs - lookbackDays * 86_400_000).toISOString().slice(0, 10);
  const url = `${EA_HYDROLOGY_ORIGIN}/hydrology/id/measures/${feeder.hydrology_measure_id}/readings.csv?mineq-date=${sinceDate}&_limit=${limit}`;
  assertApprovedOrigin(url);
  return url;
}

function assertApprovedOrigin(rawUrl) {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'environment.data.gov.uk') {
    throw new Error(`SSRF Blocked: Unapproved headwater baseflow target ${parsed.origin}`);
  }
}

function splitCsvLine(line) {
  const cells = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

/**
 * Parses an EA Hydrology daily-minimum CSV response, rejecting `Missing`/`Suspect`
 * quality rows, future dates (`> now + 2d`), and post-offset values outside physical bounds.
 *
 * @param {string} csvText
 * @param {string} stationId
 * @param {number} [nowMs=Date.now()]
 * @returns {{ valid: boolean, rows: Array<object>, rejectedCount: number, error?: string }}
 */
export function parseHeadwaterHydrologyCsv(csvText, stationId, nowMs = Date.now()) {
  const feeder = HEADWATER_WETNESS_CALIBRATION[String(stationId)];
  if (!feeder) {
    return { valid: false, rows: [], rejectedCount: 0, error: `Unknown feeder ${stationId}` };
  }
  if (typeof csvText !== 'string' || csvText.trim().length === 0) {
    return { valid: false, rows: [], rejectedCount: 0, error: 'Empty CSV payload' };
  }

  const lines = csvText
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .filter(l => l.trim().length > 0);
  if (lines.length < 1) {
    return { valid: false, rows: [], rejectedCount: 0, error: 'Missing CSV header' };
  }

  const headers = splitCsvLine(lines[0]).map(h => h.toLowerCase());
  const dateIdx = headers.indexOf('date');
  const dateTimeIdx = headers.indexOf('datetime');
  const valueIdx = headers.indexOf('value');
  const qualityIdx = headers.indexOf('quality');

  if (valueIdx < 0 || (dateIdx < 0 && dateTimeIdx < 0)) {
    return { valid: false, rows: [], rejectedCount: 0, error: 'Missing required date/value CSV columns' };
  }

  const maxFutureMs = nowMs + FUTURE_DATE_TOLERANCE_MS;
  const byDate = new Map();
  let rejectedCount = 0;

  for (let i = 1; i < lines.length; i++) {
    const cols = splitCsvLine(lines[i]);
    const qualityRaw = qualityIdx >= 0 ? (cols[qualityIdx] || '').trim() : '';
    const qualityLower = qualityRaw.toLowerCase();
    if (qualityLower === 'missing' || qualityLower === 'suspect') {
      rejectedCount++;
      continue;
    }

    const rawDateCell = dateIdx >= 0 && cols[dateIdx] ? cols[dateIdx] : (dateTimeIdx >= 0 ? cols[dateTimeIdx] : '');
    const dateMatch = typeof rawDateCell === 'string' ? rawDateCell.match(/^(\d{4}-\d{2}-\d{2})/) : null;
    if (!dateMatch) {
      rejectedCount++;
      continue;
    }
    const obsDate = dateMatch[1];
    const obsMs = Date.parse(`${obsDate}T00:00:00Z`);
    if (!Number.isFinite(obsMs) || obsMs > maxFutureMs) {
      rejectedCount++;
      continue;
    }

    const rawValStr = cols[valueIdx] ?? '';
    if (rawValStr === '') {
      rejectedCount++;
      continue;
    }
    const rawValue = Number(rawValStr);
    if (!Number.isFinite(rawValue)) {
      rejectedCount++;
      continue;
    }

    const minStageMaod = Number((rawValue + feeder.datum_offset_mAOD).toFixed(3));
    if (!isWithinHeadwaterPhysicalBounds(feeder.station_id, minStageMaod)) {
      rejectedCount++;
      continue;
    }

    byDate.set(obsDate, {
      station_id: feeder.station_id,
      obs_date: obsDate,
      min_stage_mAOD: minStageMaod,
      raw_value: Number(rawValue.toFixed(4)),
      source: 'ea_hydrology_qualified',
      quality: qualityRaw || null
    });
  }

  return {
    valid: true,
    rows: Array.from(byDate.values()),
    rejectedCount
  };
}

/**
 * Persists daily baseflow rows into `historical_headwater_baseflow` while enforcing the
 * strict upsert precedence guard:
 * - `ea_hydrology_qualified` always overwrites `ea_15m_live`
 * - `ea_15m_live` NEVER overwrites `ea_hydrology_qualified`
 *
 * @param {import('better-sqlite3').Database} dbInstance
 * @param {Array<object>} rows
 * @param {string} [ingestedAtIso=new Date().toISOString()]
 * @returns {number} Number of rows written
 */
export function upsertHeadwaterBaseflowRows(dbInstance, rows, ingestedAtIso = new Date().toISOString()) {
  if (!dbInstance || !dbInstance.open || !Array.isArray(rows) || rows.length === 0) {
    return 0;
  }

  const stmt = dbInstance.prepare(`
    INSERT INTO historical_headwater_baseflow (
      station_id, obs_date, min_stage_mAOD, raw_value, source, quality, ingested_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(station_id, obs_date) DO UPDATE SET
      min_stage_mAOD = excluded.min_stage_mAOD,
      raw_value = excluded.raw_value,
      source = excluded.source,
      quality = excluded.quality,
      ingested_at = excluded.ingested_at
    WHERE excluded.source = 'ea_hydrology_qualified'
       OR historical_headwater_baseflow.source != 'ea_hydrology_qualified'
  `);

  const runTx = dbInstance.transaction((batch) => {
    let written = 0;
    for (const r of batch) {
      const info = stmt.run(
        r.station_id,
        r.obs_date,
        r.min_stage_mAOD,
        r.raw_value,
        r.source,
        r.quality ?? null,
        ingestedAtIso
      );
      if (info.changes > 0) written++;
    }
    return written;
  });

  return runTx(rows);
}

/**
 * Filters isolated single-slot downward telemetry dropouts (> 0.30m below both
 * adjacent 15-min readings) from a chronologically ascending series.
 *
 * @param {Array<{ ms: number, stageMaod: number }>} sortedPoints
 * @returns {Array<object>}
 */
export function filterGlitchDropouts(sortedPoints) {
  if (!Array.isArray(sortedPoints) || sortedPoints.length < 3) {
    return Array.isArray(sortedPoints) ? sortedPoints.slice() : [];
  }
  const kept = [];
  for (let i = 0; i < sortedPoints.length; i++) {
    const curr = sortedPoints[i];
    if (i > 0 && i < sortedPoints.length - 1) {
      const prev = sortedPoints[i - 1];
      const next = sortedPoints[i + 1];
      const gapPrev = curr.ms - prev.ms;
      const gapNext = next.ms - curr.ms;
      if (
        gapPrev > 0 && gapPrev <= GLITCH_ADJACENT_MAX_GAP_MS &&
        gapNext > 0 && gapNext <= GLITCH_ADJACENT_MAX_GAP_MS &&
        (prev.stageMaod - curr.stageMaod) > GLITCH_DROPOUT_DELTA_M &&
        (next.stageMaod - curr.stageMaod) > GLITCH_DROPOUT_DELTA_M
      ) {
        continue;
      }
    }
    kept.push(curr);
  }
  return kept;
}

function getFeederMeasureIds(stationId) {
  const reg = STATION_REGISTRY[stationId];
  if (!reg) return [];
  const ids = [reg.measure_id, ...(Array.isArray(reg.alt_measure_ids) ? reg.alt_measure_ids : [])].filter(Boolean);
  return Array.from(new Set(ids));
}

function loadCleaned15mPointsByStation(dbInstance, stationId, sinceDateStr, nowMs) {
  const reg = STATION_REGISTRY[stationId];
  const feeder = HEADWATER_WETNESS_CALIBRATION[stationId];
  if (!dbInstance || typeof dbInstance.prepare !== 'function' || !reg || !feeder) {
    return [];
  }

  const measureIds = getFeederMeasureIds(stationId);
  if (measureIds.length === 0) return [];

  const placeholders = measureIds.map(() => '?').join(', ');
  let rawRows = [];
  try {
    rawRows = dbInstance.prepare(`
      SELECT measure_id, date_time, value
      FROM historical_telemetry
      WHERE measure_id IN (${placeholders})
        AND date_time >= ?
      ORDER BY date_time ASC
    `).all(...measureIds, sinceDateStr);
  } catch {
    return [];
  }

  const upperBoundMs = nowMs + 120_000;
  const byTimestamp = new Map();

  for (const r of rawRows) {
    const ms = parseSqliteOrIsoMs(r.date_time);
    if (!Number.isFinite(ms) || ms > upperBoundMs) continue;
    const rawVal = Number(r.value);
    if (!Number.isFinite(rawVal)) continue;
    const stageMaod = Number((rawVal + feeder.datum_offset_mAOD).toFixed(3));
    if (!isWithinHeadwaterPhysicalBounds(stationId, stageMaod)) continue;

    const existing = byTimestamp.get(ms);
    if (!existing || (r.measure_id === reg.measure_id && existing.measure_id !== reg.measure_id)) {
      byTimestamp.set(ms, {
        ms,
        measure_id: r.measure_id,
        rawValue: Number(rawVal.toFixed(4)),
        stageMaod,
        obsDate: new Date(ms).toISOString().slice(0, 10)
      });
    }
  }

  const sorted = Array.from(byTimestamp.values()).sort((a, b) => a.ms - b.ms);
  return filterGlitchDropouts(sorted);
}

/**
 * Computes completed past UTC day minimums (`>= 24` valid readings) from `historical_telemetry`
 * across all 4 headwater feeders and persists them as `ea_15m_live` without ever overwriting
 * existing `ea_hydrology_qualified` rows.
 */
export function persistLiveCompletedDaysOverlay(dbInstance, options = {}) {
  if (!dbInstance || !dbInstance.open) return 0;
  const nowMs = resolveNowMs(options.nowMs ?? options.now);
  const lookbackDays = Number.isFinite(options.lookbackDays) ? Math.max(2, Math.floor(options.lookbackDays)) : 14;
  const todayUtcStr = new Date(nowMs).toISOString().slice(0, 10);
  const sinceDateStr = new Date(nowMs - lookbackDays * 86_400_000).toISOString().slice(0, 10);

  const candidateRows = [];
  for (const stationId of HEADWATER_FEEDER_ORDER) {
    const pts = loadCleaned15mPointsByStation(dbInstance, stationId, sinceDateStr, nowMs);
    const byDay = new Map();
    for (const pt of pts) {
      if (pt.obsDate >= todayUtcStr) continue;
      let arr = byDay.get(pt.obsDate);
      if (!arr) {
        arr = [];
        byDay.set(pt.obsDate, arr);
      }
      arr.push(pt);
    }
    for (const [obsDate, dayPts] of byDay.entries()) {
      if (dayPts.length < MIN_VALID_READINGS_PER_DAY) continue;
      let minPt = dayPts[0];
      for (let i = 1; i < dayPts.length; i++) {
        if (dayPts[i].stageMaod < minPt.stageMaod) minPt = dayPts[i];
      }
      candidateRows.push({
        station_id: stationId,
        obs_date: obsDate,
        min_stage_mAOD: minPt.stageMaod,
        raw_value: minPt.rawValue,
        source: 'ea_15m_live',
        quality: 'Provisional'
      });
    }
  }

  return upsertHeadwaterBaseflowRows(dbInstance, candidateRows, new Date(nowMs).toISOString());
}

/**
 * Polls EA Hydrology daily-minimum CSVs (`level-min-86400-m-qualified`) for all 4 headwater
 * feeders (`52108`, `52109`, `52116`, `52114`), automatically triggering a 370-day backfill on
 * cold start (`< 300` rows cached for any feeder) or a 45-day steady-state poll.
 *
 * @param {import('better-sqlite3').Database} dbInstance
 * @param {object} [options]
 * @returns {Promise<{ ok: boolean, stations: Record<string, object>, overlay_written: number }>}
 */
export async function pollHeadwaterBaseflow(dbInstance, options = {}) {
  const fetchFn = options.fetchFn || globalThis.fetch;
  const nowMs = resolveNowMs(options.nowMs ?? options.now);
  const nowIso = new Date(nowMs).toISOString();
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_FETCH_TIMEOUT_MS;

  const stationResults = {};
  let anySuccess = false;
  const errors = [];

  for (const stationId of HEADWATER_FEEDER_ORDER) {
    let cachedCount = 0;
    try {
      const cntRow = dbInstance.prepare(
        'SELECT COUNT(*) AS cnt FROM historical_headwater_baseflow WHERE station_id = ?'
      ).get(stationId);
      cachedCount = Number(cntRow?.cnt) || 0;
    } catch {
      cachedCount = 0;
    }

    const lookbackDays = Number.isFinite(options.lookbackDays)
      ? Math.floor(options.lookbackDays)
      : (cachedCount < HEADWATER_COLD_START_MIN_ROWS ? HEADWATER_COLD_START_LOOKBACK_DAYS : HEADWATER_STEADY_LOOKBACK_DAYS);

    const url = buildHeadwaterHydrologyUrl(stationId, {
      nowMs,
      lookbackDays,
      limit: options.limit
    });
    assertApprovedOrigin(url);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetchFn(url, {
        headers: { Accept: 'text/csv' },
        redirect: 'error',
        signal: controller.signal
      });

      if (!res || !res.ok) {
        const msg = `HTTP ${res ? res.status : 'unknown'} for headwater feeder ${stationId}`;
        console.warn(`[Headwater Baseflow Warning] ${msg}`);
        errors.push(msg);
        stationResults[stationId] = { ok: false, lookbackDays, written: 0, error: msg };
        continue;
      }

      const rawContentLen = res.headers?.get ? Number(res.headers.get('content-length')) : NaN;
      if (Number.isFinite(rawContentLen) && rawContentLen > MAX_CSV_BYTES) {
        const msg = `Headwater CSV ${stationId} content-length (${rawContentLen}) exceeds ${MAX_CSV_BYTES} bytes`;
        console.warn(`[Headwater Baseflow Warning] ${msg}`);
        errors.push(msg);
        stationResults[stationId] = { ok: false, lookbackDays, written: 0, error: msg };
        continue;
      }

      const csvText = typeof res.text === 'function'
        ? await res.text()
        : Buffer.from(await res.arrayBuffer()).toString('utf8');
      if (Buffer.byteLength(csvText, 'utf8') > MAX_CSV_BYTES) {
        const msg = `Headwater CSV ${stationId} payload exceeds ${MAX_CSV_BYTES} bytes`;
        console.warn(`[Headwater Baseflow Warning] ${msg}`);
        errors.push(msg);
        stationResults[stationId] = { ok: false, lookbackDays, written: 0, error: msg };
        continue;
      }

      const parsed = parseHeadwaterHydrologyCsv(csvText, stationId, nowMs);
      if (!parsed.valid) {
        const msg = `Malformed CSV for headwater feeder ${stationId}: ${parsed.error}`;
        console.warn(`[Headwater Baseflow Warning] ${msg}`);
        errors.push(msg);
        stationResults[stationId] = { ok: false, lookbackDays, written: 0, error: msg };
        continue;
      }

      const written = upsertHeadwaterBaseflowRows(dbInstance, parsed.rows, nowIso);
      anySuccess = true;
      stationResults[stationId] = {
        ok: true,
        lookbackDays,
        rows_parsed: parsed.rows.length,
        written,
        rejected: parsed.rejectedCount
      };
    } catch (err) {
      const msg = `${stationId}: ${err?.message || 'fetch failed'}`;
      console.warn(`[Headwater Baseflow Warning] ${msg}`);
      errors.push(msg);
      stationResults[stationId] = { ok: false, lookbackDays, written: 0, error: msg };
    } finally {
      clearTimeout(timer);
    }
  }

  let overlayWritten = 0;
  try {
    overlayWritten = persistLiveCompletedDaysOverlay(dbInstance, { nowMs, lookbackDays: 14 });
  } catch {
    overlayWritten = 0;
  }

  recordExternalContextSync(
    dbInstance,
    'ea_headwater_baseflow',
    anySuccess ? 'ok' : 'error',
    errors.length > 0 ? errors.join('; ') : null,
    nowIso
  );

  return {
    ok: anySuccess,
    stations: stationResults,
    overlay_written: overlayWritten
  };
}

/**
 * Fault-isolated single-flight coordinator for daily EA Hydrology headwater baseflow sync.
 */
export async function syncHeadwaterBaseflow(dbInstance, options = {}) {
  if (activeSyncInFlight) {
    return { skipped: true };
  }
  if (!dbInstance || !dbInstance.open) {
    return { ok: false, error: 'Database not open' };
  }

  activeSyncInFlight = true;
  try {
    return await pollHeadwaterBaseflow(dbInstance, options);
  } finally {
    activeSyncInFlight = false;
  }
}

function loadDailyBasinRainMap(dbInstance, sinceDateStr, nowMs) {
  const rainByDate = new Map();
  if (!dbInstance || typeof dbInstance.prepare !== 'function') return rainByDate;

  const measureToZone = new Map();
  for (const st of Object.values(RAINGAUGE_REGISTRY)) {
    if (st && typeof st.measure_id === 'string' && SOMERSET_RAINGAUGE_ZONES.includes(st.catchment)) {
      measureToZone.set(st.measure_id, st.catchment);
    }
  }
  if (measureToZone.size === 0) return rainByDate;

  const upperBoundIso = new Date(nowMs + 120_000).toISOString();
  let rows = [];
  try {
    rows = dbInstance.prepare(`
      SELECT measure_id,
             substr(date_time, 1, 10) AS day_utc,
             COUNT(DISTINCT substr(date_time, 1, 16)) AS slot_count,
             SUM(rainfall_mm) AS day_mm
      FROM historical_rainfall
      WHERE substr(date_time, 1, 10) >= ?
        AND date_time <= ?
        AND rainfall_mm >= 0
        AND rainfall_mm <= 100
      GROUP BY measure_id, substr(date_time, 1, 10)
    `).all(sinceDateStr, upperBoundIso);
  } catch {
    return rainByDate;
  }

  const dayZoneTotals = new Map();
  for (const r of rows) {
    const zone = measureToZone.get(r.measure_id);
    if (!zone) continue;
    if (Number(r.slot_count) < 48) continue;
    const dayMm = Number(r.day_mm);
    if (!Number.isFinite(dayMm) || dayMm < 0) continue;

    let zMap = dayZoneTotals.get(r.day_utc);
    if (!zMap) {
      zMap = new Map();
      dayZoneTotals.set(r.day_utc, zMap);
    }
    let arr = zMap.get(zone);
    if (!arr) {
      arr = [];
      zMap.set(zone, arr);
    }
    arr.push(dayMm);
  }

  for (const [dayUtc, zMap] of dayZoneTotals.entries()) {
    const zoneMeans = [];
    for (const z of SOMERSET_RAINGAUGE_ZONES) {
      const vals = zMap.get(z);
      if (vals && vals.length > 0) {
        zoneMeans.push(vals.reduce((acc, v) => acc + v, 0) / vals.length);
      }
    }
    if (zoneMeans.length > 0) {
      const basinMean = zoneMeans.reduce((acc, v) => acc + v, 0) / zoneMeans.length;
      rainByDate.set(dayUtc, Number(basinMean.toFixed(1)));
    }
  }

  return rainByDate;
}

/**
 * Evaluates the 4-year empirical Somerset Catchment Wetness index from cached
 * `historical_headwater_baseflow` and live 15-min `historical_telemetry` overlay.
 *
 * @param {import('better-sqlite3').Database|null|undefined} dbInstance
 * @param {object} [options]
 * @param {boolean} [options.includeSeries=true]
 * @param {Date|number|string} [options.now=new Date()]
 * @returns {object}
 */
export function computeCatchmentWetness(dbInstance, options = {}) {
  const includeSeries = options.includeSeries !== undefined ? Boolean(options.includeSeries) : true;
  const nowMs = resolveNowMs(options.nowMs ?? options.now);
  const nowDate = new Date(nowMs);
  const updatedAtIso = nowDate.toISOString();
  const currentUtcYear = nowDate.getUTCFullYear();
  const todayUtcMs = Date.UTC(currentUtcYear, nowDate.getUTCMonth(), nowDate.getUTCDate());
  const todayUtcStr = new Date(todayUtcMs).toISOString().slice(0, 10);
  const since365dMs = todayUtcMs - 364 * 86_400_000;
  const since365dStr = new Date(since365dMs).toISOString().slice(0, 10);
  const since370dStr = new Date(todayUtcMs - 369 * 86_400_000).toISOString().slice(0, 10);

  const hasDb = Boolean(dbInstance && typeof dbInstance.prepare === 'function');
  const dbRowsByStation = new Map();
  const latestDbRowByStation = new Map();
  const latestQualRowByStation = new Map();

  for (const stId of HEADWATER_FEEDER_ORDER) {
    dbRowsByStation.set(stId, new Map());
    latestDbRowByStation.set(stId, null);
    latestQualRowByStation.set(stId, null);
  }

  if (hasDb) {
    try {
      const allBaseflowRows = dbInstance.prepare(`
        SELECT station_id, obs_date, min_stage_mAOD, raw_value, source, quality
        FROM historical_headwater_baseflow
        WHERE obs_date <= ?
        ORDER BY obs_date ASC
      `).all(todayUtcStr);

      for (const r of allBaseflowRows) {
        if (!dbRowsByStation.has(r.station_id)) continue;
        if (!isWithinHeadwaterPhysicalBounds(r.station_id, r.min_stage_mAOD)) continue;
        dbRowsByStation.get(r.station_id).set(r.obs_date, r);
        latestDbRowByStation.set(r.station_id, r);
        if (r.source === 'ea_hydrology_qualified') {
          latestQualRowByStation.set(r.station_id, r);
        }
      }
    } catch {
      // Missing table or closed DB falls back cleanly to unavailable
    }
  }

  const feeders = [];
  const stationSeriesMaps = new Map();
  let anyCachedHistory = false;

  for (const stationId of HEADWATER_FEEDER_ORDER) {
    const feederMeta = HEADWATER_WETNESS_CALIBRATION[stationId];
    const dbDateMap = dbRowsByStation.get(stationId);
    const cleanedPts = hasDb
      ? loadCleaned15mPointsByStation(dbInstance, stationId, since370dStr, nowMs)
      : [];

    // Group cleaned 15-min telemetry by UTC day & build trailing-24h slice
    const ptsByDay = new Map();
    const trailingStartMs = nowMs - STALE_MAX_AGE_MS;
    const trailingPts = [];
    let latest15mPt = null;

    for (const pt of cleanedPts) {
      if (pt.ms <= nowMs) {
        latest15mPt = pt;
        if (pt.ms >= trailingStartMs) {
          trailingPts.push(pt);
        }
      }
      let arr = ptsByDay.get(pt.obsDate);
      if (!arr) {
        arr = [];
        ptsByDay.set(pt.obsDate, arr);
      }
      arr.push(pt);
    }

    // Build daily map for series_365d (ea_hydrology_qualified strictly wins over ea_15m_live)
    const seriesByDate = new Map();
    for (const [obsDate, row] of dbDateMap.entries()) {
      if (obsDate >= since365dStr && obsDate <= todayUtcStr) {
        seriesByDate.set(obsDate, { stageMaod: row.min_stage_mAOD, source: row.source });
      }
    }

    let latestCompleted15mDay = null;
    for (const [obsDate, dayPts] of ptsByDay.entries()) {
      if (obsDate >= todayUtcStr) continue;
      if (dayPts.length < MIN_VALID_READINGS_PER_DAY) continue;
      let minStage = dayPts[0].stageMaod;
      for (let i = 1; i < dayPts.length; i++) {
        if (dayPts[i].stageMaod < minStage) minStage = dayPts[i].stageMaod;
      }
      latestCompleted15mDay = { obs_date: obsDate, min_stage_mAOD: minStage };

      const existing = seriesByDate.get(obsDate);
      if ((!existing || existing.source !== 'ea_hydrology_qualified') && obsDate >= since365dStr) {
        seriesByDate.set(obsDate, { stageMaod: minStage, source: 'ea_15m_live' });
      }
    }

    let trailingMinStage = null;
    if (trailingPts.length > 0) {
      trailingMinStage = trailingPts[0].stageMaod;
      for (let i = 1; i < trailingPts.length; i++) {
        if (trailingPts[i].stageMaod < trailingMinStage) {
          trailingMinStage = trailingPts[i].stageMaod;
        }
      }
    }

    const hasFreshTrailing24h = Boolean(
      trailingPts.length >= MIN_VALID_READINGS_PER_DAY &&
      latest15mPt &&
      (nowMs - latest15mPt.ms) < LIVE_TRAILING_FRESH_MAX_AGE_MS
    );

    const latestQual = latestQualRowByStation.get(stationId);
    const qualAgeDays = latestQual
      ? Math.round((todayUtcMs - Date.parse(`${latestQual.obs_date}T00:00:00Z`)) / 86_400_000)
      : Infinity;
    const hasFreshQualified = Boolean(latestQual && qualAgeDays >= 0 && qualAgeDays <= QUALIFIED_FRESH_MAX_DAYS);

    const hasWithin24hTrailing = Boolean(
      trailingPts.length >= MIN_VALID_READINGS_PER_DAY &&
      latest15mPt &&
      (nowMs - latest15mPt.ms) <= STALE_MAX_AGE_MS
    );

    // Today's point in series_365d uses trailing 24h min when fresh (<6h) to prevent midnight bias
    if (hasFreshTrailing24h && trailingMinStage !== null) {
      const existingToday = seriesByDate.get(todayUtcStr);
      if (!existingToday || existingToday.source !== 'ea_hydrology_qualified') {
        seriesByDate.set(todayUtcStr, { stageMaod: trailingMinStage, source: 'ea_15m_live' });
      }
    }

    let isStale = false;
    let latestMinMaod = null;
    let latestDate = null;

    if (hasFreshTrailing24h && trailingMinStage !== null) {
      isStale = false;
      latestMinMaod = trailingMinStage;
      latestDate = todayUtcStr;
    } else if (hasFreshQualified) {
      isStale = false;
      latestMinMaod = latestQual.min_stage_mAOD;
      latestDate = latestQual.obs_date;
    } else if (hasWithin24hTrailing && trailingMinStage !== null) {
      isStale = false;
      latestMinMaod = trailingMinStage;
      latestDate = new Date(latest15mPt.ms).toISOString().slice(0, 10);
    } else {
      isStale = true;
      const latestDb = latestDbRowByStation.get(stationId);
      if (latestDb && (!latestCompleted15mDay || latestDb.obs_date >= latestCompleted15mDay.obs_date)) {
        latestMinMaod = latestDb.min_stage_mAOD;
        latestDate = latestDb.obs_date;
      } else if (latestCompleted15mDay) {
        latestMinMaod = latestCompleted15mDay.min_stage_mAOD;
        latestDate = latestCompleted15mDay.obs_date;
      }
    }

    if (latestMinMaod !== null || dbDateMap.size > 0 || seriesByDate.size > 0) {
      anyCachedHistory = true;
    }

    const latestPercentile = latestMinMaod !== null
      ? computeHeadwaterPercentile(latestMinMaod, stationId)
      : null;
    const bandMeta = latestPercentile !== null
      ? classifyCatchmentWetnessBand(latestPercentile)
      : null;

    feeders.push({
      station_id: feederMeta.station_id,
      name: feederMeta.name,
      short_label: feederMeta.short_label,
      catchment_zone: feederMeta.catchment_zone,
      latest_min_mAOD: latestMinMaod !== null ? Number(latestMinMaod.toFixed(3)) : null,
      latest_date: latestDate,
      latest_percentile: latestPercentile,
      band: bandMeta ? bandMeta.code : null,
      is_stale: isStale,
      calibration: feederMeta.calibration
    });

    stationSeriesMaps.set(stationId, seriesByDate);
  }

  const reportingFeeders = feeders.filter(
    f => !f.is_stale && typeof f.latest_percentile === 'number' && Number.isFinite(f.latest_percentile)
  );
  const reportingCount = reportingFeeders.length;
  const totalCount = HEADWATER_FEEDER_ORDER.length;

  let status;
  if (reportingCount === totalCount) {
    status = 'live';
  } else if (reportingCount > 0) {
    status = 'partial';
  } else if (anyCachedHistory) {
    status = 'stale';
  } else {
    status = 'unavailable';
  }

  const medianPercentile = reportingCount > 0
    ? computeRoundedMedianPercentile(reportingFeeders.map(f => f.latest_percentile))
    : null;
  const aggregateBand = medianPercentile !== null
    ? classifyCatchmentWetnessBand(medianPercentile)
    : null;
  const wetFeedersCount = reportingFeeders.filter(f => f.latest_percentile >= 65).length;

  let soakSummary;
  if (status === 'live' && aggregateBand) {
    soakSummary = aggregateBand.soak_summary;
  } else if (status === 'partial' && aggregateBand) {
    const reportingLabels = reportingFeeders.map(f => f.short_label).join(', ');
    soakSummary = `Partial coverage (${reportingCount}/${totalCount} Somerset feeders reporting: ${reportingLabels}). ${aggregateBand.soak_summary}`;
  } else if (status === 'stale') {
    soakSummary = 'All 4 Somerset headwater baseflow feeds are currently stale (>24h old) — catchment wetness percentile is withheld until fresh telemetry resumes.';
  } else {
    soakSummary = 'Somerset headwater baseflow archive is awaiting initial sync — catchment wetness percentile is unavailable.';
  }

  const result = {
    status,
    updated_at: updatedAtIso,
    calibration_window: CATCHMENT_WETNESS_CALIBRATION_WINDOW,
    is_civil_state_machine_entity: false,
    regime: aggregateBand ? aggregateBand.code : null,
    regime_label: aggregateBand ? aggregateBand.regime_label : null,
    overview_pill_label: aggregateBand ? aggregateBand.overview_pill_label : null,
    soak_summary: soakSummary,
    median_percentile: medianPercentile,
    wet_feeders_count: wetFeedersCount,
    reporting_feeders_count: reportingCount,
    total_feeders_count: totalCount,
    feeders,
    provenance: {
      authority: 'UK Environment Agency (Hydrology Daily Archive & Live 15-min Stage)',
      licence: 'Open Government Licence v3.0 (OGL v3.0)',
      licence_url: 'https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/',
      attribution: `Contains Environment Agency data © Crown copyright and database right ${currentUtcYear} (OGL v3.0). Recent days not yet QA-published use provisional live 15-min EA stage data.`,
      is_civil_state_machine_entity: false
    }
  };

  if (includeSeries) {
    const allDatesSet = new Set();
    for (const sMap of stationSeriesMaps.values()) {
      for (const d of sMap.keys()) allDatesSet.add(d);
    }
    const sortedDates = Array.from(allDatesSet).sort();
    const rainMap = (hasDb && sortedDates.length > 0)
      ? loadDailyBasinRainMap(dbInstance, sortedDates[0], nowMs)
      : new Map();

    result.series_365d = sortedDates.map((obsDate) => {
      const stationsMaod = {};
      const dayPercentiles = [];
      for (const stId of HEADWATER_FEEDER_ORDER) {
        const entry = stationSeriesMaps.get(stId)?.get(obsDate);
        if (entry && typeof entry.stageMaod === 'number' && Number.isFinite(entry.stageMaod)) {
          stationsMaod[stId] = Number(entry.stageMaod.toFixed(3));
          const pct = computeHeadwaterPercentile(entry.stageMaod, stId);
          if (pct !== null) dayPercentiles.push(pct);
        }
      }
      const dayMedian = computeRoundedMedianPercentile(dayPercentiles);
      const dayBand = classifyCatchmentWetnessBand(dayMedian);
      return {
        date: obsDate,
        median_percentile: dayMedian,
        band: dayBand ? dayBand.code : null,
        reporting_count: dayPercentiles.length,
        basin_rain_mm: rainMap.has(obsDate) ? rainMap.get(obsDate) : null,
        stations_mAOD: stationsMaod
      };
    });
  }

  return result;
}
