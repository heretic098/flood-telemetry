/**
 * EA Hydrology API Sowy River Flow Ingestion (Issue #129)
 *
 * Ingests direct Environment Agency gauged 15-minute flow readings at
 * Aller Drove Bridge (WISKI ID 520618, Sowy River, ~3.8 km downstream of
 * Monk's Leaze Clyse) under Open Government Licence v3.0.
 *
 * Strictly observational EA sensor telemetry — never calculates or speculates
 * volumetric discharge from river stage ([RULE-CALC-01], [RULE-SUB-01]).
 * Used solely to corroborate active Sowy diversion when intake gauge 52234 is
 * flatlined/degraded.
 *
 * Gate 1 empirical backtest (Aug–Sep & Nov–Dec 2026):
 *   - Closed-gate baseline (~3,500 readings): -1.08 .. +1.03 m³/s (p95 = 0.41 m³/s)
 *   - Active diversions: 5.0 .. 20.33 m³/s
 *   - Hysteresis thresholds: enter >= 2.0 m³/s for >= 2 consecutive 15m readings;
 *     clear < 1.0 m³/s.
 */

export const SOWY_FLOW_STATION_ID = '520618';
export const SOWY_FLOW_STATION_NAME = 'Aller Drove Bridge (Sowy River)';
export const SOWY_FLOW_STATION_GUID = 'bda687ce-f308-4f70-b53f-c172c70b0e89';
export const SOWY_FLOW_MEASURE_ID = `${SOWY_FLOW_STATION_GUID}-flow-i-900-m3s-qualified`;
export const SOWY_FLOW_BASE_URL = `https://environment.data.gov.uk/hydrology/id/measures/${SOWY_FLOW_MEASURE_ID}/readings`;

export const SOWY_FLOW_CORROBORATION_THRESHOLD = 2.0;
export const SOWY_FLOW_CLEAR_THRESHOLD = 1.0;
export const SOWY_FLOW_MIN_CONSECUTIVE = 2;
export const SOWY_FLOW_STALE_MS = 6 * 60 * 60 * 1000;
export const SOWY_FLOW_POLL_INTERVAL_MS = 15 * 60 * 1000;
export const DEFAULT_HYDROLOGY_FETCH_TIMEOUT_MS = 15000;

export const HYDROLOGY_FLOW_PROVENANCE = Object.freeze({
  source: 'Environment Agency Hydrology API (Direct Gauged Sensor)',
  licence: 'Open Government Licence v3.0 (OGL v3.0)',
  station_id: SOWY_FLOW_STATION_ID,
  station_name: SOWY_FLOW_STATION_NAME,
  distance_downstream_km: 3.8,
  approximate_lag_minutes: 50,
  measure_id: SOWY_FLOW_MEASURE_ID
});

export const HYDROLOGY_FLOW_READINGS_DDL = `
  CREATE TABLE IF NOT EXISTS hydrology_flow_readings (
    measure_id TEXT NOT NULL,
    station_id TEXT NOT NULL,
    date_time TEXT NOT NULL,
    value REAL NOT NULL,
    quality TEXT,
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (measure_id, date_time)
  );
  CREATE INDEX IF NOT EXISTS idx_hydrology_flow_station_time
    ON hydrology_flow_readings (station_id, date_time DESC);
`;

let activeSyncInFlight = false;

export function isHydrologyFlowSyncActive() {
  return activeSyncInFlight;
}

/**
 * Normalizes an EA Hydrology dateTime string (which may omit trailing 'Z') to UTC ISO-8601.
 *
 * @param {string} raw
 * @returns {string|null}
 */
export function normalizeHydrologyDateTime(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed) ? trimmed : `${trimmed}Z`;
  const ms = Date.parse(withTz);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

/**
 * Fetches instantaneous 15-min flow readings from EA Hydrology API.
 * Note: EA Hydrology API rejects `_sorted` with HTTP 400; use `mineq-date` / `maxeq-date`.
 *
 * @param {object} [options]
 * @param {string} [options.sinceDate] - YYYY-MM-DD (defaults to 2 days ago UTC)
 * @param {string} [options.maxDate] - optional YYYY-MM-DD upper bound
 * @param {number} [options.limit=400]
 * @param {number} [options.timeoutMs=15000]
 * @param {Function} [options.fetchImpl=globalThis.fetch]
 * @returns {Promise<Array<{ measure_id: string, station_id: string, date_time: string, value: number, quality: string|null }>>}
 */
export async function fetchHydrologyFlowReadings(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch implementation unavailable');
  }

  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const defaultSince = new Date(nowMs - 2 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const sinceDate = options.sinceDate || defaultSince;
  const limit = Number.isFinite(options.limit) ? Math.max(1, Math.min(5000, Math.floor(options.limit))) : 400;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_HYDROLOGY_FETCH_TIMEOUT_MS;

  const params = new URLSearchParams();
  params.set('mineq-date', sinceDate);
  if (options.maxDate) params.set('maxeq-date', options.maxDate);
  params.set('_limit', String(limit));

  const url = `${SOWY_FLOW_BASE_URL}?${params.toString()}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchImpl(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' }
    });
    if (!res.ok) {
      throw new Error(`EA Hydrology API HTTP ${res.status} for ${SOWY_FLOW_STATION_ID}`);
    }
    const payload = await res.json();
    const items = Array.isArray(payload?.items) ? payload.items : [];
    const normalized = [];

    for (const item of items) {
      const value = Number(item?.value);
      const dateTime = normalizeHydrologyDateTime(item?.dateTime);
      if (!Number.isFinite(value) || !dateTime) continue;
      // Sanity clamp against corrupt sensor outliers (-20 .. 200 m3/s on a ~20 m3/s channel)
      if (value < -20 || value > 200) continue;
      const quality = typeof item?.quality === 'string' ? item.quality.trim() : null;
      normalized.push({
        measure_id: SOWY_FLOW_MEASURE_ID,
        station_id: SOWY_FLOW_STATION_ID,
        date_time: dateTime,
        value: Number(value.toFixed(3)),
        quality
      });
    }

    return normalized;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Upserts normalized EA Hydrology flow readings into SQLite in an atomic transaction.
 *
 * @param {object} db
 * @param {Array<object>} readings
 * @param {string} [fetchedAtIso=new Date().toISOString()]
 * @returns {number} Number of rows upserted
 */
export function upsertHydrologyFlowReadings(db, readings, fetchedAtIso = new Date().toISOString()) {
  if (!db || !db.open || !Array.isArray(readings) || readings.length === 0) {
    return 0;
  }
  const stmt = db.prepare(`
    INSERT INTO hydrology_flow_readings (measure_id, station_id, date_time, value, quality, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(measure_id, date_time) DO UPDATE SET
      value = excluded.value,
      quality = excluded.quality,
      fetched_at = excluded.fetched_at
  `);

  const runTx = db.transaction((rows) => {
    let count = 0;
    for (const r of rows) {
      stmt.run(r.measure_id, r.station_id, r.date_time, r.value, r.quality ?? null, fetchedAtIso);
      count++;
    }
    return count;
  });

  return runTx(readings);
}

/**
 * Polls latest EA Hydrology 520618 readings and persists them to SQLite.
 *
 * @param {object} db
 * @param {object} [options]
 * @returns {Promise<{ ok: boolean, fetched: number, upserted: number, skipped?: boolean, error?: string }>}
 */
export async function syncSowyFlowTelemetry(db, options = {}) {
  if (activeSyncInFlight) {
    return { ok: true, fetched: 0, upserted: 0, skipped: true };
  }
  if (!db || !db.open) {
    return { ok: false, fetched: 0, upserted: 0, error: 'Database not open' };
  }

  activeSyncInFlight = true;
  try {
    const readings = await fetchHydrologyFlowReadings(options);
    const upserted = upsertHydrologyFlowReadings(db, readings, new Date().toISOString());
    return { ok: true, fetched: readings.length, upserted };
  } catch (err) {
    return { ok: false, fetched: 0, upserted: 0, error: err?.message || String(err) };
  } finally {
    activeSyncInFlight = false;
  }
}

/**
 * Evaluates Sowy River diversion corroboration from stored 520618 readings.
 * Pure hysteresis logic:
 *   - Enters corroboration when >= 2 consecutive latest readings are >= 2.0 m³/s.
 *   - Remains corroborating if the latest reading is >= 1.0 m³/s and a prior recent reading
 *     in the last 24h met the >= 2.0 m³/s sustained entry condition without dropping < 1.0 m³/s since.
 *   - Never corroborates when data is stale (> 6h old) or absent.
 *
 * Strictly avoids FORBIDDEN_CALC_KEYS (`cumecs`, `discharge_m3s`, `m3s`, `flow_rate`, etc.).
 *
 * @param {object} db
 * @param {object} [options]
 * @param {number} [options.nowMs=Date.now()]
 * @returns {object|null}
 */
export function getSowyCorroborationSnapshot(db, options = {}) {
  if (!db || !db.open) return null;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : SOWY_FLOW_STALE_MS;

  let rows = [];
  try {
    rows = db.prepare(`
      SELECT date_time, value, quality
      FROM hydrology_flow_readings
      WHERE station_id = ?
      ORDER BY date_time DESC
      LIMIT 96
    `).all(SOWY_FLOW_STATION_ID);
  } catch {
    return null;
  }

  if (!rows || rows.length === 0) {
    return {
      station_id: SOWY_FLOW_STATION_ID,
      station_name: SOWY_FLOW_STATION_NAME,
      measure_id: SOWY_FLOW_MEASURE_ID,
      source: HYDROLOGY_FLOW_PROVENANCE.source,
      licence: HYDROLOGY_FLOW_PROVENANCE.licence,
      distance_downstream_km: HYDROLOGY_FLOW_PROVENANCE.distance_downstream_km,
      quality: null,
      ea_gauged_value: null,
      unit: 'm³/s',
      date_time: null,
      age_hours: null,
      is_fresh: false,
      is_corroborating_diversion: false,
      threshold_value: SOWY_FLOW_CORROBORATION_THRESHOLD,
      clear_threshold_value: SOWY_FLOW_CLEAR_THRESHOLD,
      consecutive_above_count: 0,
      recent_readings: []
    };
  }

  const latest = rows[0];
  const latestMs = Date.parse(latest.date_time);
  const ageMs = Number.isFinite(latestMs) ? Math.max(0, nowMs - latestMs) : Infinity;
  const ageHours = Number.isFinite(ageMs) ? Number((ageMs / 3600000).toFixed(2)) : null;
  const isFresh = Number.isFinite(ageMs) && ageMs <= staleMs;

  let consecutiveAbove = 0;
  for (const r of rows) {
    if (Number(r.value) >= SOWY_FLOW_CORROBORATION_THRESHOLD) {
      consecutiveAbove++;
    } else {
      break;
    }
  }

  // Hysteresis check: walk chronologically from oldest -> newest in the 24h window
  let hysteresisActive = false;
  let runAbove = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const val = Number(rows[i].value);
    if (val >= SOWY_FLOW_CORROBORATION_THRESHOLD) {
      runAbove++;
      if (runAbove >= SOWY_FLOW_MIN_CONSECUTIVE) {
        hysteresisActive = true;
      }
    } else if (val < SOWY_FLOW_CLEAR_THRESHOLD) {
      runAbove = 0;
      hysteresisActive = false;
    } else {
      // Between 1.0 and 2.0 m3/s: preserve prior state, reset runAbove
      runAbove = 0;
    }
  }

  const isCorroborating = isFresh && hysteresisActive;
  const recentReadings = rows.slice(0, 8).map(r => ({
    date_time: r.date_time,
    ea_gauged_value: Number(Number(r.value).toFixed(3)),
    quality: r.quality || null
  }));

  return {
    station_id: SOWY_FLOW_STATION_ID,
    station_name: SOWY_FLOW_STATION_NAME,
    measure_id: SOWY_FLOW_MEASURE_ID,
    source: HYDROLOGY_FLOW_PROVENANCE.source,
    licence: HYDROLOGY_FLOW_PROVENANCE.licence,
    distance_downstream_km: HYDROLOGY_FLOW_PROVENANCE.distance_downstream_km,
    quality: latest.quality || 'Unchecked',
    ea_gauged_value: Number(Number(latest.value).toFixed(3)),
    unit: 'm³/s',
    date_time: latest.date_time,
    age_hours: ageHours,
    is_fresh: isFresh,
    is_corroborating_diversion: isCorroborating,
    threshold_value: SOWY_FLOW_CORROBORATION_THRESHOLD,
    clear_threshold_value: SOWY_FLOW_CLEAR_THRESHOLD,
    consecutive_above_count: consecutiveAbove,
    recent_readings: recentReadings
  };
}
