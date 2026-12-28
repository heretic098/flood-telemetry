/**
 * Pure & Deterministic Debounced Causal Episode Engine (Milestone 13 — #100)
 *
 * Evaluates 11 physical precursor, wave-lag, rain-burst, tidal-ratchet, storm-tail,
 * catchment-context, and telemetry-ops episodes backed by `causal_episode_state`
 * and appends immutable transitions into `causal_changelog_events` via `INSERT OR IGNORE`.
 *
 * Governing Invariants:
 * - [RULE-ENT-01]: Strictly separated from civil `telemetry_events` 19-state ledger.
 * - [RULE-CALC-01]: Zero volumetric discharge / cumecs.
 * - [RULE-SUB-01] / [RULE-HUM-01]: Deterministic observed transitions with `toUtcIso()`
 *   normalization, relative-datum hygiene, and `NULL != 0.0 mm` rainfall integrity.
 * - [RULE-SSOT-01]: Consumes `STATION_REGISTRY`, `ASSET_DEFINITIONS`, `RAINGAUGE_REGISTRY`,
 *   `WAVE_LAG_P65_BASELINES`, and `resolveStationCatchmentId` from `hydro_engine.js`.
 */

import {
  ASSET_DEFINITIONS,
  DEFAULT_RAINGAUGE_STALE_MINUTES,
  DEFAULT_STATION_STALE_HOURS,
  DEFAULT_TELEMETRY_OPS_STALE_MINUTES,
  RAINFALL_CATCHMENT_ZONES,
  RAINGAUGE_REGISTRY,
  STATION_REGISTRY,
  WAVE_LAG_P65_BASELINES,
  classifyApi30Regime,
  detectCausalTurnaround,
  getStationReadingsFromMeasures,
  resolveStationCatchmentId,
  sanitizeStageValue,
  sanitizeWaveLagSeries
} from './hydro_engine.js';

export const CANONICAL_CHANGELOG_CATCHMENTS = Object.freeze([
  'tone',
  'parrett',
  'yeo_isle',
  'sowy_ksd',
  'estuary',
  'somerset',
  'brue_sheppey',
  'axe_cheddar'
]);

export const CANONICAL_EVENT_CLASSES = Object.freeze([
  'context',
  'precursor',
  'asset_state',
  'ea_warning',
  'ops_health'
]);

export const CANONICAL_TRANSITION_TYPES = Object.freeze([
  'OPEN', 'ESCALATE', 'CREST', 'DEESCALATE', 'CLOSE',
  'RAISED', 'UPDATED', 'CLEARED',
  'EPISODE_START', 'EPISODE_PEAK', 'EPISODE_END',
  'REGIME_SHIFT', 'HEALTH_CHANGE'
]);

const RAIN_ZONE_TO_CATCHMENT = Object.freeze({
  tone_upland: 'tone',
  parrett_upland: 'parrett',
  isle_upland: 'yeo_isle',
  moors_lowland: 'sowy_ksd',
  brue_sheppey: 'brue_sheppey',
  axe_cheddar: 'axe_cheddar'
});

const RAIN_ZONE_BURST_LABELS = Object.freeze({
  tone_upland: 'Tone & Blackdowns',
  parrett_upland: 'Parrett & Yeo',
  isle_upland: 'River Isle',
  moors_lowland: 'Lowland Moors & Sowy/KSD',
  brue_sheppey: 'River Brue & Sheppey',
  axe_cheddar: 'Somerset River Axe & Cheddar Yeo'
});

const VALID_CATCHMENT_SET = new Set(CANONICAL_CHANGELOG_CATCHMENTS);

/**
 * Normalizes any timestamp (ISO with Z/+00:00/+01:00, SQLite space-separated UTC, Date, epoch ms)
 * into canonical UTC ISO-8601 (`YYYY-MM-DDTHH:mm:ss.sssZ`) so SQLite TEXT sorting is strictly
 * chronological. Returns `null` on invalid timestamps.
 *
 * @param {string|number|Date|null|undefined} ts
 * @returns {string|null}
 */
export function toUtcIso(ts) {
  if (ts === null || ts === undefined || ts === '') return null;
  let dateObj;
  if (ts instanceof Date) {
    dateObj = ts;
  } else if (typeof ts === 'number') {
    if (!Number.isFinite(ts)) return null;
    dateObj = new Date(ts);
  } else if (typeof ts === 'string') {
    const trimmed = ts.trim();
    if (!trimmed) return null;
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)) {
      dateObj = new Date(`${trimmed.replace(' ', 'T')}Z`);
    } else {
      dateObj = new Date(trimmed);
    }
  } else {
    return null;
  }
  const ms = dateObj.getTime();
  return Number.isFinite(ms) ? dateObj.toISOString() : null;
}

/**
 * Maps EA Flood Warning severityLevel (`1..4`) to unified `normalized_severity` (`1..4`).
 *
 * @param {number} severityLevel
 * @returns {1|2|3|4}
 */
export function mapEASeverityToNormalized(severityLevel) {
  switch (Number(severityLevel)) {
    case 1: return 4; // Severe Flood Warning
    case 2: return 3; // Flood Warning
    case 3: return 2; // Flood Alert
    case 4: return 1; // Warning Removed / Cleared
    default: return 2;
  }
}

export function normalizeChangelogCatchmentId(rawCatchmentId) {
  if (typeof rawCatchmentId === 'string' && VALID_CATCHMENT_SET.has(rawCatchmentId)) {
    return rawCatchmentId;
  }
  return 'somerset';
}

export function hasCausalChangelogTables(db) {
  if (!db || typeof db.prepare !== 'function') return false;
  try {
    const row = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'causal_changelog_events'"
    ).get();
    return Boolean(row);
  } catch {
    return false;
  }
}

function safeParseJson(raw, fallback = {}) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function getZoneGaugeStats(zoneId) {
  let total = 0;
  const measureIds = [];
  for (const st of Object.values(RAINGAUGE_REGISTRY)) {
    if (st && st.catchment === zoneId) {
      total++;
      measureIds.push(st.measure_id);
    }
  }
  return { total, measureIds };
}

function queryHistoricalRainfallWindow(db, zoneIds, occurredAtMs) {
  const zones = Array.isArray(zoneIds) && zoneIds.length > 0 ? zoneIds : [];
  if (zones.length === 0) {
    return {
      rainfall_zone: null,
      rain_6h_mm: null,
      rain_24h_mm: null,
      rain_72h_mm: null,
      valid_gauge_count: 0,
      total_gauge_count: 0
    };
  }

  const primaryZone = zones[0];
  const { total, measureIds } = getZoneGaugeStats(primaryZone);
  if (!db || typeof db.prepare !== 'function' || measureIds.length === 0 || !Number.isFinite(occurredAtMs)) {
    return {
      rainfall_zone: primaryZone,
      rain_6h_mm: null,
      rain_24h_mm: null,
      rain_72h_mm: null,
      valid_gauge_count: 0,
      total_gauge_count: total
    };
  }

  const hasRainTable = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='historical_rainfall'"
  ).get();
  if (!hasRainTable) {
    return {
      rainfall_zone: primaryZone,
      rain_6h_mm: null,
      rain_24h_mm: null,
      rain_72h_mm: null,
      valid_gauge_count: 0,
      total_gauge_count: total
    };
  }

  const since72hIso = new Date(occurredAtMs - 73 * 3600000).toISOString();
  const upperIso = new Date(occurredAtMs + 60000).toISOString();
  const placeholders = measureIds.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT measure_id, date_time, rainfall_mm
    FROM historical_rainfall
    WHERE measure_id IN (${placeholders})
      AND date_time >= ?
      AND date_time <= ?
      AND rainfall_mm >= 0
      AND rainfall_mm <= 100
  `).all(...measureIds, since72hIso, upperIso);

  const byMeasure = new Map();
  for (const r of rows) {
    const ms = Date.parse(toUtcIso(r.date_time) || '');
    if (!Number.isFinite(ms) || ms > occurredAtMs || ms < occurredAtMs - 72 * 3600000) continue;
    const mm = Number(r.rainfall_mm);
    if (!Number.isFinite(mm) || mm < 0 || mm > 100) continue;
    let agg = byMeasure.get(r.measure_id);
    if (!agg) {
      agg = { r6: 0, r24: 0, r72: 0 };
      byMeasure.set(r.measure_id, agg);
    }
    agg.r72 += mm;
    if (ms >= occurredAtMs - 24 * 3600000) agg.r24 += mm;
    if (ms >= occurredAtMs - 6 * 3600000) agg.r6 += mm;
  }

  const validCount = byMeasure.size;
  if (validCount === 0) {
    return {
      rainfall_zone: primaryZone,
      rain_6h_mm: null,
      rain_24h_mm: null,
      rain_72h_mm: null,
      valid_gauge_count: 0,
      total_gauge_count: total
    };
  }

  let s6 = 0;
  let s24 = 0;
  let s72 = 0;
  for (const agg of byMeasure.values()) {
    s6 += agg.r6;
    s24 += agg.r24;
    s72 += agg.r72;
  }

  return {
    rainfall_zone: primaryZone,
    rain_6h_mm: Number((s6 / validCount).toFixed(1)),
    rain_24h_mm: Number((s24 / validCount).toFixed(1)),
    rain_72h_mm: Number((s72 / validCount).toFixed(1)),
    valid_gauge_count: validCount,
    total_gauge_count: total
  };
}

function queryLatestStationTelemetryAt(db, stationId, occurredAtMs) {
  if (!db || typeof db.prepare !== 'function' || !stationId || !Number.isFinite(occurredAtMs)) {
    return null;
  }
  const reg = STATION_REGISTRY[stationId];
  if (!reg) return null;
  const hasHistTable = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='historical_telemetry'"
  ).get();
  if (!hasHistTable) return null;

  const upperIso = new Date(occurredAtMs + 60000).toISOString();
  const sinceIso = new Date(occurredAtMs - 12 * 3600000).toISOString();
  const rows = db.prepare(`
    SELECT date_time, value, rate_1h_m_per_hr, rate_3h_m_per_hr
    FROM historical_telemetry
    WHERE measure_id = ? AND date_time >= ? AND date_time <= ?
    ORDER BY date_time DESC
    LIMIT 16
  `).all(reg.measure_id, sinceIso, upperIso);

  for (const r of rows) {
    const ms = Date.parse(toUtcIso(r.date_time) || '');
    if (!Number.isFinite(ms) || ms > occurredAtMs) continue;
    const rawVal = sanitizeStageValue(r.value);
    if (rawVal === null) continue;
    const isRel = reg.datum_offset_mAOD === null || Boolean(reg.is_relative_datum);
    const offset = !isRel ? (reg.datum_offset_mAOD || 0) : 0;
    return {
      stage_mAOD: isRel ? null : Number((rawVal + offset).toFixed(3)),
      stage_local_m: isRel ? Number(rawVal.toFixed(3)) : null,
      stage_unit: isRel ? (reg.stage_unit || 'm') : 'mAOD',
      rate_1h_mh: typeof r.rate_1h_m_per_hr === 'number' && Number.isFinite(r.rate_1h_m_per_hr)
        ? Number(r.rate_1h_m_per_hr.toFixed(3))
        : null,
      rate_3h_mh: typeof r.rate_3h_m_per_hr === 'number' && Number.isFinite(r.rate_3h_m_per_hr)
        ? Number(r.rate_3h_m_per_hr.toFixed(3))
        : null
    };
  }
  return null;
}

/**
 * Builds deterministic `context_snapshot_json` object at `t <= occurred_at` (§3.5).
 * Enforces relative-datum hygiene (`52117`, `52113` -> `stage_mAOD: null`) and
 * `NULL != 0.0 mm` rainfall invariant (`valid_gauge_count === 0` -> `null`).
 *
 * @param {object} [inputs]
 * @returns {object}
 */
export function buildContextSnapshot(inputs = {}) {
  const db = inputs.db || null;
  const capturedAt = toUtcIso(inputs.captured_at ?? inputs.occurred_at ?? inputs.timestamp) || new Date().toISOString();
  const capturedMs = Date.parse(capturedAt);
  const stationId = inputs.station_id || null;
  const assetId = inputs.asset_id || null;
  const assetDef = assetId && ASSET_DEFINITIONS[assetId] ? ASSET_DEFINITIONS[assetId] : null;
  const resolvedStationId = stationId
    || assetDef?.primary_station
    || assetDef?.sea_station
    || assetDef?.upstream_station
    || assetDef?.station_id
    || null;
  const stationReg = resolvedStationId ? STATION_REGISTRY[resolvedStationId] : null;
  const isRel = Boolean(
    inputs.is_relative_datum
    || stationReg?.is_relative_datum
    || (stationReg && stationReg.datum_offset_mAOD === null)
  );

  const catchmentId = normalizeChangelogCatchmentId(
    inputs.catchment_id
    || assetDef?.catchment_id
    || (resolvedStationId ? resolveStationCatchmentId(resolvedStationId) : null)
  );

  let stageMaod = inputs.stage_mAOD ?? null;
  let stageLocal = inputs.stage_local_m ?? null;
  let stageUnit = inputs.stage_unit ?? (isRel ? (stationReg?.stage_unit || 'm') : 'mAOD');
  let rate1h = inputs.rate_1h_mh ?? null;
  let rate3h = inputs.rate_3h_mh ?? null;

  if (stageMaod === null && stageLocal === null && resolvedStationId && db) {
    const hist = queryLatestStationTelemetryAt(db, resolvedStationId, capturedMs);
    if (hist) {
      stageMaod = hist.stage_mAOD;
      stageLocal = hist.stage_local_m;
      stageUnit = hist.stage_unit;
      if (rate1h === null) rate1h = hist.rate_1h_mh;
      if (rate3h === null) rate3h = hist.rate_3h_mh;
    }
  }

  // Strict relative-datum hygiene: never populate stage_mAOD on relative gauges (52117, 52113)
  if (isRel) {
    if (stageLocal === null && typeof stageMaod === 'number') {
      stageLocal = stageMaod;
    }
    stageMaod = null;
    stageUnit = stationReg?.stage_unit || stageUnit || 'm';
  }

  const defaultZones = inputs.rainfall_zone
    ? [inputs.rainfall_zone]
    : (assetDef?.driving_rainfall_zones || []);
  const rainStats = (inputs.valid_gauge_count !== undefined && inputs.total_gauge_count !== undefined)
    ? {
        rainfall_zone: inputs.rainfall_zone || defaultZones[0] || null,
        rain_6h_mm: inputs.valid_gauge_count === 0 ? null : (inputs.rain_6h_mm ?? null),
        rain_24h_mm: inputs.valid_gauge_count === 0 ? null : (inputs.rain_24h_mm ?? null),
        rain_72h_mm: inputs.valid_gauge_count === 0 ? null : (inputs.rain_72h_mm ?? null),
        valid_gauge_count: Number(inputs.valid_gauge_count) || 0,
        total_gauge_count: Number(inputs.total_gauge_count) || 0
      }
    : queryHistoricalRainfallWindow(db, defaultZones, capturedMs);

  let dunballSea = inputs.dunball_sea_mAOD ?? null;
  let ksdInland = inputs.ksd_inland_mAOD ?? null;
  if (dunballSea === null && db) {
    dunballSea = queryLatestStationTelemetryAt(db, '52163', capturedMs)?.stage_mAOD ?? null;
  }
  if (ksdInland === null && db) {
    ksdInland = queryLatestStationTelemetryAt(db, 'E9094', capturedMs)?.stage_mAOD ?? null;
  }

  const dunballTideLock = typeof inputs.dunball_tide_lock === 'boolean'
    ? inputs.dunball_tide_lock
    : (typeof dunballSea === 'number' && typeof ksdInland === 'number' ? dunballSea >= ksdInland : null);

  return {
    captured_at: capturedAt,
    catchment_id: catchmentId,
    stage_mAOD: typeof stageMaod === 'number' && Number.isFinite(stageMaod) ? Number(stageMaod.toFixed(3)) : null,
    stage_local_m: typeof stageLocal === 'number' && Number.isFinite(stageLocal) ? Number(stageLocal.toFixed(3)) : null,
    stage_unit: stageUnit || 'mAOD',
    rate_1h_mh: typeof rate1h === 'number' && Number.isFinite(rate1h) ? Number(rate1h.toFixed(3)) : null,
    rate_3h_mh: typeof rate3h === 'number' && Number.isFinite(rate3h) ? Number(rate3h.toFixed(3)) : null,
    rainfall_zone: rainStats.rainfall_zone,
    rain_6h_mm: rainStats.valid_gauge_count === 0 ? null : rainStats.rain_6h_mm,
    rain_24h_mm: rainStats.valid_gauge_count === 0 ? null : rainStats.rain_24h_mm,
    rain_72h_mm: rainStats.valid_gauge_count === 0 ? null : rainStats.rain_72h_mm,
    valid_gauge_count: rainStats.valid_gauge_count,
    total_gauge_count: rainStats.total_gauge_count,
    api_30_mm: typeof inputs.api_30_mm === 'number' && Number.isFinite(inputs.api_30_mm) ? Number(inputs.api_30_mm.toFixed(1)) : null,
    api_30_regime: inputs.api_30_regime ?? null,
    borehole_band: inputs.borehole_band ?? null,
    dunball_tide_lock: dunballTideLock,
    dunball_sea_mAOD: typeof dunballSea === 'number' && Number.isFinite(dunballSea) ? Number(dunballSea.toFixed(3)) : null,
    ksd_inland_mAOD: typeof ksdInland === 'number' && Number.isFinite(ksdInland) ? Number(ksdInland.toFixed(3)) : null
  };
}

/**
 * Idempotently appends a single immutable transition row into `causal_changelog_events`.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {object} step
 * @returns {{ inserted: boolean }}
 */
export function appendCausalChangelogStep(db, step) {
  if (!db || typeof db.prepare !== 'function' || !step) {
    return { inserted: false };
  }
  const occurredAt = toUtcIso(step.occurred_at);
  const startedAt = toUtcIso(step.started_at || step.occurred_at);
  if (!occurredAt || !startedAt) {
    return { inserted: false };
  }

  const catchmentId = normalizeChangelogCatchmentId(step.catchment_id);
  const sev = Math.min(4, Math.max(1, Math.round(Number(step.normalized_severity) || 1)));
  const snapshotJson = typeof step.context_snapshot_json === 'string'
    ? step.context_snapshot_json
    : JSON.stringify(step.context_snapshot || buildContextSnapshot({
        db,
        occurred_at: occurredAt,
        catchment_id: catchmentId,
        station_id: step.station_id,
        asset_id: step.asset_id
      }));

  const info = db.prepare(`
    INSERT OR IGNORE INTO causal_changelog_events (
      occurred_at, catchment_id, station_id, asset_id, event_class,
      normalized_severity, transition_type, episode_key, episode_instance_key,
      started_at, from_state, to_state, summary_text, context_snapshot_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    occurredAt,
    catchmentId,
    step.station_id ?? null,
    step.asset_id ?? null,
    step.event_class,
    sev,
    step.transition_type,
    step.episode_key,
    step.episode_instance_key,
    startedAt,
    step.from_state ?? null,
    step.to_state ?? null,
    String(step.summary_text || `${step.episode_key} -> ${step.to_state || step.transition_type}`),
    snapshotJson
  );

  return { inserted: info.changes > 0 };
}

export function getEpisodeState(db, episodeKey) {
  if (!db || !episodeKey) return null;
  const row = db.prepare('SELECT * FROM causal_episode_state WHERE episode_key = ?').get(episodeKey);
  if (!row) return null;
  return {
    ...row,
    metadata: safeParseJson(row.metadata_json, {})
  };
}

export function upsertEpisodeState(db, state) {
  if (!db || !state || !state.episode_key) return;
  const metadataJson = typeof state.metadata_json === 'string'
    ? state.metadata_json
    : JSON.stringify(state.metadata || {});
  db.prepare(`
    INSERT INTO causal_episode_state (
      episode_key, active_instance_key, event_class, catchment_id, station_id, asset_id,
      is_active, current_state, normalized_severity, started_at, last_transition_at,
      last_peak_at, last_cleared_at, peak_value, consec_start_count, consec_clear_count, metadata_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(episode_key) DO UPDATE SET
      active_instance_key = excluded.active_instance_key,
      event_class = excluded.event_class,
      catchment_id = excluded.catchment_id,
      station_id = excluded.station_id,
      asset_id = excluded.asset_id,
      is_active = excluded.is_active,
      current_state = excluded.current_state,
      normalized_severity = excluded.normalized_severity,
      started_at = excluded.started_at,
      last_transition_at = excluded.last_transition_at,
      last_peak_at = excluded.last_peak_at,
      last_cleared_at = excluded.last_cleared_at,
      peak_value = excluded.peak_value,
      consec_start_count = excluded.consec_start_count,
      consec_clear_count = excluded.consec_clear_count,
      metadata_json = excluded.metadata_json
  `).run(
    state.episode_key,
    state.active_instance_key ?? null,
    state.event_class,
    normalizeChangelogCatchmentId(state.catchment_id),
    state.station_id ?? null,
    state.asset_id ?? null,
    state.is_active ? 1 : 0,
    state.current_state ?? null,
    Math.min(4, Math.max(1, Math.round(Number(state.normalized_severity) || 1))),
    state.started_at ?? null,
    toUtcIso(state.last_transition_at) || new Date().toISOString(),
    state.last_peak_at ? toUtcIso(state.last_peak_at) : null,
    state.last_cleared_at ? toUtcIso(state.last_cleared_at) : null,
    typeof state.peak_value === 'number' && Number.isFinite(state.peak_value) ? state.peak_value : null,
    Math.max(0, Math.round(Number(state.consec_start_count) || 0)),
    Math.max(0, Math.round(Number(state.consec_clear_count) || 0)),
    metadataJson
  );
}

function getLatestStationMetrics(measures, stationId, nowMs) {
  const reg = STATION_REGISTRY[stationId];
  if (!reg) return { stale: true, stage: null, rate1h: null, marginFrac: null, alert: null };
  const raw = getStationReadingsFromMeasures(measures || {}, stationId);
  if (!Array.isArray(raw) || raw.length === 0) {
    return { stale: true, stage: null, rate1h: null, marginFrac: null, alert: reg.alert_level_mAOD ?? null };
  }
  const san = sanitizeWaveLagSeries(raw, stationId, { nowMs });
  if (san.cleanAsc.length === 0) {
    return { stale: true, stage: null, rate1h: null, marginFrac: null, alert: reg.alert_level_mAOD ?? null };
  }
  const latest = san.cleanAsc[san.cleanAsc.length - 1];
  const latestStage = latest?.value ?? latest?.stage;
  if (typeof latestStage !== 'number' || !Number.isFinite(latestStage)) {
    return { stale: true, stage: null, rate1h: null, marginFrac: null, alert: reg.alert_level_mAOD ?? null };
  }
  const ageHours = (nowMs - latest.ms) / 3600000;
  const stale = ageHours > 6.0;
  const alert = reg.alert_level_mAOD ?? null;
  const base = reg.fallback_stage_mAOD ?? reg.typical_low_mAOD ?? reg.baseline_invert_mAOD ?? null;
  const span = (typeof alert === 'number' && typeof base === 'number') ? alert - base : null;
  const marginFrac = (span && span > 0.1) ? (latestStage - base) / span : null;

  let rate1h = null;
  for (let i = san.cleanAsc.length - 2; i >= 0; i--) {
    const dtH = (latest.ms - san.cleanAsc[i].ms) / 3600000;
    if (dtH >= 0.5 && dtH <= 1.5) {
      const prevStage = san.cleanAsc[i]?.value ?? san.cleanAsc[i]?.stage;
      if (typeof prevStage === 'number' && Number.isFinite(prevStage)) {
        rate1h = (latestStage - prevStage) / dtH;
      }
      break;
    }
  }

  return { stale, stage: latestStage, rate1h, marginFrac, alert, latestIso: latest.dateTime ?? latest.iso };
}

/**
 * 1. Hydrograph Surge Precursor (`precursor:<station_id>`, sev 2).
 */
export function evaluatePrecursorEpisodes(db, inputs = {}) {
  const nowMs = Number.isFinite(inputs.nowMs) ? inputs.nowMs : Date.now();
  const nowIso = toUtcIso(nowMs);
  const precursors = Array.isArray(inputs.precursors) ? inputs.precursors : [];
  const measures = inputs.measures || {};
  const sharedContext = inputs.sharedContext || {};
  const emitted = [];

  const precursorByStation = new Map();
  for (const p of precursors) {
    if (p && p.station_id) precursorByStation.set(String(p.station_id), p);
  }

  const activeRows = db.prepare(
    "SELECT * FROM causal_episode_state WHERE event_class = 'precursor' AND episode_key LIKE 'precursor:%' AND episode_key NOT LIKE 'precursor:ksd_%' AND episode_key NOT LIKE 'precursor:coastal_%' AND is_active = 1"
  ).all();

  const stationIdsToCheck = new Set(precursorByStation.keys());
  for (const row of activeRows) {
    if (row.station_id) stationIdsToCheck.add(row.station_id);
  }

  for (const stationId of stationIdsToCheck) {
    const episodeKey = `precursor:${stationId}`;
    const state = getEpisodeState(db, episodeKey);
    const p = precursorByStation.get(stationId) || null;
    const catchmentId = resolveStationCatchmentId(stationId) || 'somerset';

    if (p) {
      const occurredAt = toUtcIso(p.timestamp) || nowIso;
      if (!state || !state.is_active) {
        if (state?.last_cleared_at) {
          const clearedMs = Date.parse(state.last_cleared_at);
          if (Number.isFinite(clearedMs) && (nowMs - clearedMs) < 60 * 60000) {
            continue;
          }
        }
        const startedAt = occurredAt;
        const instanceKey = `${episodeKey}:${startedAt}`;
        const step = {
          occurred_at: startedAt,
          started_at: startedAt,
          catchment_id: catchmentId,
          station_id: stationId,
          asset_id: stationId,
          event_class: 'precursor',
          normalized_severity: 2,
          transition_type: 'EPISODE_START',
          episode_key: episodeKey,
          episode_instance_key: instanceKey,
          from_state: null,
          to_state: p.trigger_mode || 'RAPID_PRE_ALERT_SURGE',
          summary_text: `${p.station_name || stationId} (${stationId}) pre-alert surge: ${Number(p.stage_mAOD).toFixed(2)} mAOD (${Number(p.headroom_to_alert_m).toFixed(2)} m below alert)`,
          context_snapshot: buildContextSnapshot({
            ...sharedContext,
            db,
            occurred_at: startedAt,
            catchment_id: catchmentId,
            station_id: stationId,
            stage_mAOD: p.stage_mAOD,
            rate_1h_mh: p.rate_1h_mh,
            rate_3h_mh: p.rate_3h_mh
          })
        };
        if (appendCausalChangelogStep(db, step).inserted) emitted.push(step);
        upsertEpisodeState(db, {
          episode_key: episodeKey,
          active_instance_key: instanceKey,
          event_class: 'precursor',
          catchment_id: catchmentId,
          station_id: stationId,
          asset_id: stationId,
          is_active: 1,
          current_state: step.to_state,
          normalized_severity: 2,
          started_at: startedAt,
          last_transition_at: startedAt,
          last_peak_at: startedAt,
          last_cleared_at: state?.last_cleared_at || null,
          peak_value: p.stage_mAOD,
          consec_start_count: 1,
          consec_clear_count: 0,
          metadata: {
            last_logged_peak: p.stage_mAOD,
            last_logged_rate: p.rate_3h_mh,
            trigger_mode: step.to_state
          }
        });
      } else {
        const meta = state.metadata || {};
        const lastPeakAtMs = Date.parse(state.last_peak_at || state.started_at || '');
        const cooldownOk = !Number.isFinite(lastPeakAtMs) || (Date.parse(occurredAt) - lastPeakAtMs) >= 60 * 60000;
        const stageStepUp = typeof meta.last_logged_peak === 'number' && p.stage_mAOD >= meta.last_logged_peak + 0.10;
        const rateStepUp = typeof p.rate_3h_mh === 'number' && typeof meta.last_logged_rate === 'number'
          && p.rate_3h_mh >= meta.last_logged_rate + 0.03;
        const modeUpgraded = p.trigger_mode === 'HIGH_PRE_ALERT_MARGIN' && meta.trigger_mode !== 'HIGH_PRE_ALERT_MARGIN';

        if (cooldownOk && (stageStepUp || rateStepUp || modeUpgraded)) {
          const step = {
            occurred_at: occurredAt,
            started_at: state.started_at,
            catchment_id: catchmentId,
            station_id: stationId,
            asset_id: stationId,
            event_class: 'precursor',
            normalized_severity: 2,
            transition_type: 'EPISODE_PEAK',
            episode_key: episodeKey,
            episode_instance_key: state.active_instance_key,
            from_state: state.current_state,
            to_state: p.trigger_mode || state.current_state,
            summary_text: `${p.station_name || stationId} (${stationId}) surge intensified: ${Number(p.stage_mAOD).toFixed(2)} mAOD (${Number(p.headroom_to_alert_m).toFixed(2)} m below alert)`,
            context_snapshot: buildContextSnapshot({
              ...sharedContext,
              db,
              occurred_at: occurredAt,
              catchment_id: catchmentId,
              station_id: stationId,
              stage_mAOD: p.stage_mAOD,
              rate_1h_mh: p.rate_1h_mh,
              rate_3h_mh: p.rate_3h_mh
            })
          };
          if (appendCausalChangelogStep(db, step).inserted) emitted.push(step);
          upsertEpisodeState(db, {
            ...state,
            current_state: step.to_state,
            last_transition_at: occurredAt,
            last_peak_at: occurredAt,
            peak_value: Math.max(state.peak_value ?? p.stage_mAOD, p.stage_mAOD),
            consec_clear_count: 0,
            metadata: {
              last_logged_peak: Math.max(meta.last_logged_peak ?? p.stage_mAOD, p.stage_mAOD),
              last_logged_rate: p.rate_3h_mh ?? meta.last_logged_rate ?? null,
              trigger_mode: step.to_state
            }
          });
        } else if (state.consec_clear_count > 0) {
          upsertEpisodeState(db, {
            ...state,
            last_transition_at: occurredAt,
            consec_clear_count: 0
          });
        }
      }
    } else if (state && state.is_active) {
      const metrics = getLatestStationMetrics(measures, stationId, nowMs);
      const isAlertCrossed = Number.isFinite(metrics.stage) && Number.isFinite(metrics.alert) && metrics.stage >= metrics.alert;
      const isSubsided = Number.isFinite(metrics.marginFrac) && (
        metrics.marginFrac < 0.30 || (Number.isFinite(metrics.rate1h) && metrics.rate1h <= 0)
      );
      const shouldIncrementClear = metrics.stale || isAlertCrossed || isSubsided || Object.keys(measures).length === 0;

      if (shouldIncrementClear) {
        const nextClearCount = (state.consec_clear_count || 0) + 1;
        if (nextClearCount >= 2) {
          const endState = metrics.stale
            ? 'STALE_EXPIRED'
            : (isAlertCrossed ? 'ALERT_REACHED' : 'SUBSIDED');
          const reg = STATION_REGISTRY[stationId];
          const step = {
            occurred_at: nowIso,
            started_at: state.started_at,
            catchment_id: catchmentId,
            station_id: stationId,
            asset_id: stationId,
            event_class: 'precursor',
            normalized_severity: 1,
            transition_type: 'EPISODE_END',
            episode_key: episodeKey,
            episode_instance_key: state.active_instance_key,
            from_state: state.current_state,
            to_state: endState,
            summary_text: endState === 'STALE_EXPIRED'
              ? `${reg?.name || stationId} (${stationId}) precursor expired (gauge telemetry stale/offline >6h)`
              : `${reg?.name || stationId} (${stationId}) precursor ended (${endState.toLowerCase().replace('_', ' ')})`,
            context_snapshot: buildContextSnapshot({
              ...sharedContext,
              db,
              occurred_at: nowIso,
              catchment_id: catchmentId,
              station_id: stationId,
              stage_mAOD: metrics.stage,
              rate_1h_mh: metrics.rate1h
            })
          };
          if (appendCausalChangelogStep(db, step).inserted) emitted.push(step);
          upsertEpisodeState(db, {
            ...state,
            is_active: 0,
            current_state: endState,
            normalized_severity: 1,
            last_transition_at: nowIso,
            last_cleared_at: nowIso,
            consec_clear_count: 0
          });
        } else {
          upsertEpisodeState(db, {
            ...state,
            last_transition_at: nowIso,
            consec_clear_count: nextClearCount
          });
        }
      }
    }
  }

  return emitted;
}

/**
 * 2. Wave-Lag Transit & Crest Arrival (`wavelag:<pair_id>`, sev 2).
 * Records `started_at = spine.peak_at` so trail ordering reflects actual upstream crest time.
 */
export function evaluateWaveLagEpisodes(db, inputs = {}) {
  const nowMs = Number.isFinite(inputs.nowMs) ? inputs.nowMs : Date.now();
  const nowIso = toUtcIso(nowMs);
  const waveLag = inputs.waveLag || null;
  const measures = inputs.measures || {};
  const sharedContext = inputs.sharedContext || {};
  const emitted = [];

  const spines = waveLag?.spines || {};
  const activeRows = db.prepare(
    "SELECT * FROM causal_episode_state WHERE event_class = 'precursor' AND episode_key LIKE 'wavelag:%' AND episode_key != 'wavelag:tide_lock_collision:estuary' AND is_active = 1"
  ).all();

  const pairIds = new Set(Object.keys(spines));
  for (const row of activeRows) {
    pairIds.add(row.episode_key.slice('wavelag:'.length));
  }

  for (const pairId of pairIds) {
    const episodeKey = `wavelag:${pairId}`;
    const state = getEpisodeState(db, episodeKey);
    const spine = spines[pairId] || null;

    if (spine && spine.crest_detected === true && spine.in_transit === true && spine.peak_at) {
      const peakIso = toUtcIso(spine.peak_at);
      const peakMs = peakIso ? Date.parse(peakIso) : NaN;
      if (!Number.isFinite(peakMs)) continue;

      const meta = state?.metadata || {};
      const lastLoggedPeakMs = typeof meta.last_peak_at_ms === 'number' ? meta.last_peak_at_ms : null;
      const isDistinctPeak = lastLoggedPeakMs === null || (peakMs - lastLoggedPeakMs) >= 6 * 3600000;
      const catchmentId = resolveStationCatchmentId(spine.upstream_id) || 'somerset';

      if ((!state || !state.is_active) && isDistinctPeak) {
        const instanceKey = `${episodeKey}:${peakIso}`;
        const upShort = (spine.upstream_name || spine.upstream_id).split('(')[0].trim();
        const downShort = (spine.downstream_name || spine.downstream_id).split('(')[0].trim();
        const lagStr = spine.lag_window
          ? `${Number(spine.lag_window.p25_h).toFixed(1)}–${Number(spine.lag_window.p75_h).toFixed(1)}h`
          : 'transit window';

        const step = {
          occurred_at: peakIso,
          started_at: peakIso,
          catchment_id: catchmentId,
          station_id: spine.upstream_id,
          asset_id: spine.downstream_id,
          event_class: 'precursor',
          normalized_severity: 2,
          transition_type: 'EPISODE_START',
          episode_key: episodeKey,
          episode_instance_key: instanceKey,
          from_state: null,
          to_state: 'IN_TRANSIT',
          summary_text: `${upShort} (${spine.upstream_id}) peaked at ${Number(spine.peak_mAOD).toFixed(2)} mAOD; wave in transit to ${downShort} (${spine.downstream_id}) (${lagStr})`,
          context_snapshot: buildContextSnapshot({
            ...sharedContext,
            db,
            occurred_at: peakIso,
            catchment_id: catchmentId,
            station_id: spine.upstream_id,
            stage_mAOD: spine.peak_mAOD
          })
        };
        if (appendCausalChangelogStep(db, step).inserted) emitted.push(step);
        upsertEpisodeState(db, {
          episode_key: episodeKey,
          active_instance_key: instanceKey,
          event_class: 'precursor',
          catchment_id: catchmentId,
          station_id: spine.upstream_id,
          asset_id: spine.downstream_id,
          is_active: 1,
          current_state: 'IN_TRANSIT',
          normalized_severity: 2,
          started_at: peakIso,
          last_transition_at: peakIso,
          last_peak_at: peakIso,
          last_cleared_at: state?.last_cleared_at || null,
          peak_value: spine.peak_mAOD,
          consec_start_count: 1,
          consec_clear_count: 0,
          metadata: {
            last_peak_at_ms: peakMs,
            arrival_window_start_at: spine.arrival_window_start_at || null,
            arrival_window_end_at: spine.arrival_window_end_at || null
          }
        });
        continue;
      }
    }

    if (state && state.is_active) {
      const meta = state.metadata || {};
      const downId = spine?.downstream_id || state.asset_id;
      const arrStartMs = Date.parse(spine?.arrival_window_start_at || meta.arrival_window_start_at || '');
      const arrEndMs = Date.parse(spine?.arrival_window_end_at || meta.arrival_window_end_at || '');

      let downTurnaround = null;
      if (downId && measures && Object.keys(measures).length > 0) {
        const downRaw = getStationReadingsFromMeasures(measures, downId);
        if (downRaw.length > 0) {
          const san = sanitizeWaveLagSeries(downRaw, downId, { nowMs });
          downTurnaround = detectCausalTurnaround(san.cleanAsc, downId, { nowMs });
        }
      }

      const crestArrived = Boolean(
        downTurnaround && Number.isFinite(arrStartMs) && downTurnaround.peak_ms >= (arrStartMs - 3600000)
      );
      const windowElapsed = Number.isFinite(arrEndMs) && nowMs > (arrEndMs + 2 * 3600000);

      if (crestArrived || windowElapsed) {
        const endState = crestArrived ? 'CREST_ARRIVED' : 'WINDOW_ELAPSED';
        const occurredAt = crestArrived ? (toUtcIso(downTurnaround.peak_at) || nowIso) : nowIso;
        const step = {
          occurred_at: occurredAt,
          started_at: state.started_at,
          catchment_id: state.catchment_id,
          station_id: state.station_id,
          asset_id: downId,
          event_class: 'precursor',
          normalized_severity: 1,
          transition_type: 'EPISODE_END',
          episode_key: episodeKey,
          episode_instance_key: state.active_instance_key,
          from_state: state.current_state,
          to_state: endState,
          summary_text: crestArrived
            ? `Downstream crest turnaround observed at ${downId} (${downTurnaround.peak_mAOD.toFixed(2)} mAOD)`
            : `Wave-lag transit window elapsed for ${pairId}`,
          context_snapshot: buildContextSnapshot({
            ...sharedContext,
            db,
            occurred_at: occurredAt,
            catchment_id: state.catchment_id,
            station_id: downId,
            stage_mAOD: crestArrived ? downTurnaround.peak_mAOD : null
          })
        };
        if (appendCausalChangelogStep(db, step).inserted) emitted.push(step);
        upsertEpisodeState(db, {
          ...state,
          is_active: 0,
          current_state: endState,
          normalized_severity: 1,
          last_transition_at: occurredAt,
          last_cleared_at: occurredAt,
          consec_clear_count: 0
        });
      }
    }
  }

  return emitted;
}

/**
 * 3. Tide-Lock Collision (`wavelag:tide_lock_collision:estuary`, sev 3).
 * Strictly checks `status === 'COLLISION'`, NEVER `.active`.
 */
export function evaluateTideLockCollisionEpisode(db, inputs = {}) {
  const nowIso = toUtcIso(inputs.nowMs ?? Date.now());
  const collision = inputs.waveLag?.tide_lock_collision || null;
  if (!collision) return [];

  const episodeKey = 'wavelag:tide_lock_collision:estuary';
  const state = getEpisodeState(db, episodeKey);
  const sharedContext = inputs.sharedContext || {};
  const isCollision = collision.status === 'COLLISION';
  const emitted = [];

  if (isCollision) {
    if (!state || !state.is_active) {
      const instanceKey = `${episodeKey}:${nowIso}`;
      const step = {
        occurred_at: nowIso,
        started_at: nowIso,
        catchment_id: 'estuary',
        station_id: '52163',
        asset_id: 'dunball_outfall',
        event_class: 'precursor',
        normalized_severity: 3,
        transition_type: 'EPISODE_START',
        episode_key: episodeKey,
        episode_instance_key: instanceKey,
        from_state: state?.current_state || null,
        to_state: 'COLLISION',
        summary_text: collision.summary_text || 'Upstream fluvial wave arrival window overlaps Dunball tide-lock',
        context_snapshot: buildContextSnapshot({
          ...sharedContext,
          db,
          occurred_at: nowIso,
          catchment_id: 'estuary',
          station_id: '52163',
          asset_id: 'dunball_outfall',
          dunball_tide_lock: true
        })
      };
      if (appendCausalChangelogStep(db, step).inserted) emitted.push(step);
      upsertEpisodeState(db, {
        episode_key: episodeKey,
        active_instance_key: instanceKey,
        event_class: 'precursor',
        catchment_id: 'estuary',
        station_id: '52163',
        asset_id: 'dunball_outfall',
        is_active: 1,
        current_state: 'COLLISION',
        normalized_severity: 3,
        started_at: nowIso,
        last_transition_at: nowIso,
        last_peak_at: nowIso,
        last_cleared_at: state?.last_cleared_at || null,
        consec_start_count: 1,
        consec_clear_count: 0
      });
    } else if (state.consec_clear_count > 0) {
      upsertEpisodeState(db, { ...state, last_transition_at: nowIso, consec_clear_count: 0 });
    }
  } else if (state && state.is_active) {
    const nextClear = (state.consec_clear_count || 0) + 1;
    const endStatus = collision.status || 'NONE';
    if (nextClear >= 2) {
      const step = {
        occurred_at: nowIso,
        started_at: state.started_at,
        catchment_id: 'estuary',
        station_id: '52163',
        asset_id: 'dunball_outfall',
        event_class: 'precursor',
        normalized_severity: 1,
        transition_type: 'EPISODE_END',
        episode_key: episodeKey,
        episode_instance_key: state.active_instance_key,
        from_state: 'COLLISION',
        to_state: endStatus,
        summary_text: `Tide-lock collision cleared (${endStatus}) at Dunball Outfall`,
        context_snapshot: buildContextSnapshot({
          ...sharedContext,
          db,
          occurred_at: nowIso,
          catchment_id: 'estuary',
          station_id: '52163',
          asset_id: 'dunball_outfall'
        })
      };
      if (appendCausalChangelogStep(db, step).inserted) emitted.push(step);
      upsertEpisodeState(db, {
        ...state,
        is_active: 0,
        current_state: endStatus,
        normalized_severity: 1,
        last_transition_at: nowIso,
        last_cleared_at: nowIso,
        consec_clear_count: 0
      });
    } else {
      upsertEpisodeState(db, { ...state, last_transition_at: nowIso, consec_clear_count: nextClear });
    }
  }

  return emitted;
}

function computeZoneSliding1hBurst(db, zoneId, nowMs) {
  const { total, measureIds } = getZoneGaugeStats(zoneId);
  if (!db || measureIds.length === 0) {
    return { validGaugeCount: 0, totalGaugeCount: total, peak1hMm: null, peakStationId: null, peakStationLabel: null, peakAtIso: null };
  }

  const hasRainTable = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='historical_rainfall'"
  ).get();
  if (!hasRainTable) {
    return { validGaugeCount: 0, totalGaugeCount: total, peak1hMm: null, peakStationId: null, peakStationLabel: null, peakAtIso: null };
  }

  const rainStaleMs = DEFAULT_RAINGAUGE_STALE_MINUTES * 60000;
  const rainQueryLookbackMs = (DEFAULT_RAINGAUGE_STALE_MINUTES + 60) * 60000;
  const sinceIso = new Date(nowMs - rainQueryLookbackMs).toISOString();
  const upperIso = new Date(nowMs + 120000).toISOString();
  const placeholders = measureIds.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT measure_id, date_time, rainfall_mm
    FROM historical_rainfall
    WHERE measure_id IN (${placeholders})
      AND date_time >= ?
      AND date_time <= ?
      AND rainfall_mm >= 0
      AND rainfall_mm <= 100
    ORDER BY date_time ASC
  `).all(...measureIds, sinceIso, upperIso);

  const byStation = new Map();
  const measureToStation = new Map();
  for (const st of Object.values(RAINGAUGE_REGISTRY)) {
    if (st.catchment === zoneId) measureToStation.set(st.measure_id, st);
  }

  for (const r of rows) {
    const st = measureToStation.get(r.measure_id);
    if (!st) continue;
    const iso = toUtcIso(r.date_time);
    const ms = iso ? Date.parse(iso) : NaN;
    if (!Number.isFinite(ms) || ms > nowMs || ms < nowMs - rainQueryLookbackMs) continue;
    const mm = Number(r.rainfall_mm);
    if (!Number.isFinite(mm) || mm < 0 || mm > 100) continue;
    let arr = byStation.get(st.id);
    if (!arr) {
      arr = [];
      byStation.set(st.id, arr);
    }
    arr.push({ ms, iso, mm, st });
  }

  let validGaugeCount = 0;
  let bestPeak = -1;
  let bestStation = null;
  let bestPeakAtIso = null;

  for (const readings of byStation.values()) {
    readings.sort((a, b) => a.ms - b.ms);
    const latest = readings[readings.length - 1];
    // Must have fresh reading within DEFAULT_RAINGAUGE_STALE_MINUTES to be considered reporting
    if ((nowMs - latest.ms) > rainStaleMs) continue;
    validGaugeCount++;

    // Sliding 60-min sum ending at latest reading (t >= latest.ms - 60m exclusive)
    let winSum = 0;
    for (const pt of readings) {
      if (latest.ms - pt.ms < 3600000) {
        winSum += pt.mm;
      }
    }
    if (winSum > bestPeak) {
      bestPeak = winSum;
      bestStation = latest.st;
      bestPeakAtIso = latest.iso;
    }
  }

  if (validGaugeCount === 0) {
    return { validGaugeCount: 0, totalGaugeCount: total, peak1hMm: null, peakStationId: null, peakStationLabel: null, peakAtIso: null };
  }

  return {
    validGaugeCount,
    totalGaugeCount: total,
    peak1hMm: Number(bestPeak.toFixed(1)),
    peakStationId: bestStation?.id || null,
    peakStationLabel: bestStation?.ea_label || bestStation?.name || null,
    peakAtIso: bestPeakAtIso
  };
}

/**
 * 4. Headwater / Lowland Rain Burst (`burst:<zone_id>`, sev 2–3).
 */
export function evaluateRainBurstEpisodes(db, inputs = {}) {
  const nowMs = Number.isFinite(inputs.nowMs) ? inputs.nowMs : Date.now();
  const nowIso = toUtcIso(nowMs);
  const sharedContext = inputs.sharedContext || {};
  const overrideZones = inputs.zoneBursts || null;
  const emitted = [];

  for (const zoneId of Object.keys(RAINFALL_CATCHMENT_ZONES)) {
    const episodeKey = `burst:${zoneId}`;
    const catchmentId = RAIN_ZONE_TO_CATCHMENT[zoneId] || 'somerset';
    const zoneLabel = RAIN_ZONE_BURST_LABELS[zoneId] || zoneId;
    const state = getEpisodeState(db, episodeKey);
    const obs = overrideZones?.[zoneId] || computeZoneSliding1hBurst(db, zoneId, nowMs);

    if (obs.validGaugeCount === 0 || obs.peak1hMm === null) {
      if (state && state.is_active) {
        const nextClear = (state.consec_clear_count || 0) + 1;
        if (nextClear >= 2) {
          const step = {
            occurred_at: nowIso,
            started_at: state.started_at,
            catchment_id: catchmentId,
            station_id: state.station_id,
            asset_id: zoneId,
            event_class: 'precursor',
            normalized_severity: 1,
            transition_type: 'EPISODE_END',
            episode_key: episodeKey,
            episode_instance_key: state.active_instance_key,
            from_state: state.current_state,
            to_state: 'STALE_EXPIRED',
            summary_text: `${zoneLabel} rain burst expired (0/${obs.totalGaugeCount} gauges reporting)`,
            context_snapshot: buildContextSnapshot({
              ...sharedContext,
              db,
              occurred_at: nowIso,
              catchment_id: catchmentId,
              rainfall_zone: zoneId,
              valid_gauge_count: 0,
              total_gauge_count: obs.totalGaugeCount
            })
          };
          if (appendCausalChangelogStep(db, step).inserted) emitted.push(step);
          upsertEpisodeState(db, {
            ...state,
            is_active: 0,
            current_state: 'STALE_EXPIRED',
            normalized_severity: 1,
            last_transition_at: nowIso,
            last_cleared_at: nowIso,
            consec_clear_count: 0
          });
        } else {
          upsertEpisodeState(db, { ...state, last_transition_at: nowIso, consec_clear_count: nextClear });
        }
      }
      continue;
    }

    const peak1h = obs.peak1hMm;
    const tierState = peak1h >= 10.0 ? 'TORRENTIAL' : (peak1h >= 5.0 ? 'HEAVY' : 'BELOW_BURST');
    const sev = tierState === 'TORRENTIAL' ? 3 : 2;

    if (!state || !state.is_active) {
      if (peak1h >= 5.0) {
        const startedAt = toUtcIso(obs.peakAtIso) || nowIso;
        const instanceKey = `${episodeKey}:${startedAt}`;
        const step = {
          occurred_at: startedAt,
          started_at: startedAt,
          catchment_id: catchmentId,
          station_id: obs.peakStationId,
          asset_id: zoneId,
          event_class: 'precursor',
          normalized_severity: sev,
          transition_type: 'EPISODE_START',
          episode_key: episodeKey,
          episode_instance_key: instanceKey,
          from_state: null,
          to_state: tierState,
          summary_text: `${zoneLabel} rain burst: peak 1h ${peak1h.toFixed(1)} mm/h at ${obs.peakStationLabel || obs.peakStationId || zoneId} (${tierState})`,
          context_snapshot: buildContextSnapshot({
            ...sharedContext,
            db,
            occurred_at: startedAt,
            catchment_id: catchmentId,
            rainfall_zone: zoneId,
            valid_gauge_count: obs.validGaugeCount,
            total_gauge_count: obs.totalGaugeCount
          })
        };
        if (appendCausalChangelogStep(db, step).inserted) emitted.push(step);
        upsertEpisodeState(db, {
          episode_key: episodeKey,
          active_instance_key: instanceKey,
          event_class: 'precursor',
          catchment_id: catchmentId,
          station_id: obs.peakStationId,
          asset_id: zoneId,
          is_active: 1,
          current_state: tierState,
          normalized_severity: sev,
          started_at: startedAt,
          last_transition_at: startedAt,
          last_peak_at: startedAt,
          last_cleared_at: state?.last_cleared_at || null,
          peak_value: peak1h,
          consec_start_count: 1,
          consec_clear_count: 0,
          metadata: { last_logged_peak: peak1h }
        });
      }
    } else if (peak1h < 3.0) {
      const nextClear = (state.consec_clear_count || 0) + 1;
      if (nextClear >= 2) {
        const step = {
          occurred_at: nowIso,
          started_at: state.started_at,
          catchment_id: catchmentId,
          station_id: obs.peakStationId || state.station_id,
          asset_id: zoneId,
          event_class: 'precursor',
          normalized_severity: 1,
          transition_type: 'EPISODE_END',
          episode_key: episodeKey,
          episode_instance_key: state.active_instance_key,
          from_state: state.current_state,
          to_state: 'SUBSIDED',
          summary_text: `${zoneLabel} rain burst subsided (<3.0 mm/h across ${obs.validGaugeCount}/${obs.totalGaugeCount} gauges)`,
          context_snapshot: buildContextSnapshot({
            ...sharedContext,
            db,
            occurred_at: nowIso,
            catchment_id: catchmentId,
            rainfall_zone: zoneId,
            valid_gauge_count: obs.validGaugeCount,
            total_gauge_count: obs.totalGaugeCount
          })
        };
        if (appendCausalChangelogStep(db, step).inserted) emitted.push(step);
        upsertEpisodeState(db, {
          ...state,
          is_active: 0,
          current_state: 'SUBSIDED',
          normalized_severity: 1,
          last_transition_at: nowIso,
          last_cleared_at: nowIso,
          consec_clear_count: 0
        });
      } else {
        upsertEpisodeState(db, { ...state, last_transition_at: nowIso, consec_clear_count: nextClear });
      }
    } else {
      const meta = state.metadata || {};
      const occurredAt = toUtcIso(obs.peakAtIso) || nowIso;
      const lastPeakMs = Date.parse(state.last_peak_at || state.started_at || '');
      const cooldownOk = !Number.isFinite(lastPeakMs) || (Date.parse(occurredAt) - lastPeakMs) >= 60 * 60000;
      const upgraded = tierState === 'TORRENTIAL' && state.current_state === 'HEAVY';
      const jumped = typeof meta.last_logged_peak === 'number' && peak1h >= meta.last_logged_peak + 3.0;

      if (cooldownOk && (upgraded || jumped)) {
        const step = {
          occurred_at: occurredAt,
          started_at: state.started_at,
          catchment_id: catchmentId,
          station_id: obs.peakStationId,
          asset_id: zoneId,
          event_class: 'precursor',
          normalized_severity: sev,
          transition_type: 'EPISODE_PEAK',
          episode_key: episodeKey,
          episode_instance_key: state.active_instance_key,
          from_state: state.current_state,
          to_state: tierState === 'BELOW_BURST' ? state.current_state : tierState,
          summary_text: `${zoneLabel} rain burst intensified: peak 1h ${peak1h.toFixed(1)} mm/h at ${obs.peakStationLabel || obs.peakStationId}`,
          context_snapshot: buildContextSnapshot({
            ...sharedContext,
            db,
            occurred_at: occurredAt,
            catchment_id: catchmentId,
            rainfall_zone: zoneId,
            valid_gauge_count: obs.validGaugeCount,
            total_gauge_count: obs.totalGaugeCount
          })
        };
        if (appendCausalChangelogStep(db, step).inserted) emitted.push(step);
        upsertEpisodeState(db, {
          ...state,
          station_id: obs.peakStationId,
          current_state: step.to_state,
          normalized_severity: Math.max(state.normalized_severity, sev),
          last_transition_at: occurredAt,
          last_peak_at: occurredAt,
          peak_value: Math.max(state.peak_value ?? peak1h, peak1h),
          consec_clear_count: 0,
          metadata: { last_logged_peak: Math.max(meta.last_logged_peak ?? peak1h, peak1h) }
        });
      } else if (state.consec_clear_count > 0) {
        upsertEpisodeState(db, { ...state, last_transition_at: nowIso, consec_clear_count: 0 });
      }
    }
  }

  return emitted;
}

/**
 * 5. KSD Tidal Ratchet (`precursor:ksd_ratchet:sowy_ksd`, sev 3).
 */
export function evaluateKsdRatchetEpisode(db, inputs = {}) {
  const nowMs = Number.isFinite(inputs.nowMs) ? inputs.nowMs : Date.now();
  const nowIso = toUtcIso(nowMs);
  const ratchet = inputs.tidalIntelligence?.ksd_tidal_ratchet || inputs.ksd_tidal_ratchet || null;
  if (!ratchet) return [];

  const episodeKey = 'precursor:ksd_ratchet:sowy_ksd';
  const state = getEpisodeState(db, episodeKey);
  const sharedContext = inputs.sharedContext || {};
  const captured = ratchet.baseline_capture?.status === 'CAPTURED';
  const trend = ratchet.consensus_trend;
  const emitted = [];

  if (captured && trend === 'RATCHETING_UP') {
    if (!state || !state.is_active) {
      const instanceKey = `${episodeKey}:${nowIso}`;
      const step = {
        occurred_at: nowIso,
        started_at: nowIso,
        catchment_id: 'sowy_ksd',
        station_id: 'E9094',
        asset_id: 'E9531',
        event_class: 'precursor',
        normalized_severity: 3,
        transition_type: 'EPISODE_START',
        episode_key: episodeKey,
        episode_instance_key: instanceKey,
        from_state: state?.current_state || null,
        to_state: 'RATCHETING_UP',
        summary_text: "King's Sedgemoor Drain tidal ratchet rising across M2 cycles (RATCHETING_UP)",
        context_snapshot: buildContextSnapshot({
          ...sharedContext,
          db,
          occurred_at: nowIso,
          catchment_id: 'sowy_ksd',
          station_id: 'E9094'
        })
      };
      if (appendCausalChangelogStep(db, step).inserted) emitted.push(step);
      upsertEpisodeState(db, {
        episode_key: episodeKey,
        active_instance_key: instanceKey,
        event_class: 'precursor',
        catchment_id: 'sowy_ksd',
        station_id: 'E9094',
        asset_id: 'E9531',
        is_active: 1,
        current_state: 'RATCHETING_UP',
        normalized_severity: 3,
        started_at: nowIso,
        last_transition_at: nowIso,
        last_peak_at: nowIso,
        last_cleared_at: state?.last_cleared_at || null,
        consec_start_count: 1,
        consec_clear_count: 0,
        metadata: { insufficient_since_ms: null }
      });
    } else if (state.metadata?.insufficient_since_ms) {
      upsertEpisodeState(db, {
        ...state,
        last_transition_at: nowIso,
        metadata: { ...state.metadata, insufficient_since_ms: null }
      });
    }
  } else if (state && state.is_active) {
    if (trend === 'DRAINING' || trend === 'HOLDING') {
      const step = {
        occurred_at: nowIso,
        started_at: state.started_at,
        catchment_id: 'sowy_ksd',
        station_id: 'E9094',
        asset_id: 'E9531',
        event_class: 'precursor',
        normalized_severity: 1,
        transition_type: 'EPISODE_END',
        episode_key: episodeKey,
        episode_instance_key: state.active_instance_key,
        from_state: 'RATCHETING_UP',
        to_state: trend,
        summary_text: `King's Sedgemoor Drain tidal ratchet ended (${trend})`,
        context_snapshot: buildContextSnapshot({
          ...sharedContext,
          db,
          occurred_at: nowIso,
          catchment_id: 'sowy_ksd',
          station_id: 'E9094'
        })
      };
      if (appendCausalChangelogStep(db, step).inserted) emitted.push(step);
      upsertEpisodeState(db, {
        ...state,
        is_active: 0,
        current_state: trend,
        normalized_severity: 1,
        last_transition_at: nowIso,
        last_cleared_at: nowIso,
        consec_clear_count: 0,
        metadata: { insufficient_since_ms: null }
      });
    } else if (trend === 'INSUFFICIENT_DATA') {
      const sinceMs = state.metadata?.insufficient_since_ms ?? nowMs;
      if ((nowMs - sinceMs) > 26 * 3600000) {
        const step = {
          occurred_at: nowIso,
          started_at: state.started_at,
          catchment_id: 'sowy_ksd',
          station_id: 'E9094',
          asset_id: 'E9531',
          event_class: 'precursor',
          normalized_severity: 1,
          transition_type: 'EPISODE_END',
          episode_key: episodeKey,
          episode_instance_key: state.active_instance_key,
          from_state: 'RATCHETING_UP',
          to_state: 'INSUFFICIENT_DATA',
          summary_text: "King's Sedgemoor Drain tidal ratchet closed (INSUFFICIENT_DATA > 26h)",
          context_snapshot: buildContextSnapshot({
            ...sharedContext,
            db,
            occurred_at: nowIso,
            catchment_id: 'sowy_ksd',
            station_id: 'E9094'
          })
        };
        if (appendCausalChangelogStep(db, step).inserted) emitted.push(step);
        upsertEpisodeState(db, {
          ...state,
          is_active: 0,
          current_state: 'INSUFFICIENT_DATA',
          normalized_severity: 1,
          last_transition_at: nowIso,
          last_cleared_at: nowIso,
          metadata: { insufficient_since_ms: null }
        });
      } else if (state.metadata?.insufficient_since_ms == null) {
        upsertEpisodeState(db, {
          ...state,
          last_transition_at: nowIso,
          metadata: { ...state.metadata, insufficient_since_ms: sinceMs }
        });
      }
    }
    // On 'UNCLEAR', hold state without flipping
  }

  return emitted;
}

/**
 * 6 & 7. Coastal Storm-Tail Skew (`precursor:coastal_storm_tail:estuary`, sev 2, >= +0.35m)
 *        and Modest Coastal HW Skew (`context:coastal_skew:estuary`, sev 1, +0.30..+0.34m).
 */
export function evaluateCoastalSkewEpisodes(db, inputs = {}) {
  const nowIso = toUtcIso(inputs.nowMs ?? Date.now());
  const stormTail = inputs.tidalIntelligence?.dunball_tide_lock?.budget?.storm_tail || null;
  const skewM = typeof inputs.observedSkewM === 'number'
    ? inputs.observedSkewM
    : (typeof stormTail?.observed_skew_m === 'number' ? stormTail.observed_skew_m : null);
  if (skewM === null || !Number.isFinite(skewM)) return [];

  const sharedContext = inputs.sharedContext || {};
  const emitted = [];

  const stormKey = 'precursor:coastal_storm_tail:estuary';
  const modestKey = 'context:coastal_skew:estuary';
  const stormState = getEpisodeState(db, stormKey);
  const modestState = getEpisodeState(db, modestKey);

  // 6. Storm-tail precursor >= +0.35m
  if (skewM >= 0.35) {
    if (!stormState || !stormState.is_active) {
      const instanceKey = `${stormKey}:${nowIso}`;
      const step = {
        occurred_at: nowIso,
        started_at: nowIso,
        catchment_id: 'estuary',
        station_id: '52163',
        asset_id: 'dunball_outfall',
        event_class: 'precursor',
        normalized_severity: 2,
        transition_type: 'EPISODE_START',
        episode_key: stormKey,
        episode_instance_key: instanceKey,
        from_state: stormState?.current_state || null,
        to_state: 'STORM_TAIL_SURGE',
        summary_text: `Coastal storm surge (+${skewM.toFixed(2)} m HW skew) widening Dunball tide-lock window (+2.5h)`,
        context_snapshot: buildContextSnapshot({
          ...sharedContext,
          db,
          occurred_at: nowIso,
          catchment_id: 'estuary',
          station_id: '52163',
          asset_id: 'dunball_outfall'
        })
      };
      if (appendCausalChangelogStep(db, step).inserted) emitted.push(step);
      upsertEpisodeState(db, {
        episode_key: stormKey,
        active_instance_key: instanceKey,
        event_class: 'precursor',
        catchment_id: 'estuary',
        station_id: '52163',
        asset_id: 'dunball_outfall',
        is_active: 1,
        current_state: 'STORM_TAIL_SURGE',
        normalized_severity: 2,
        started_at: nowIso,
        last_transition_at: nowIso,
        last_peak_at: nowIso,
        peak_value: skewM,
        consec_start_count: 1,
        consec_clear_count: 0
      });
    } else if (stormState.consec_clear_count > 0) {
      upsertEpisodeState(db, { ...stormState, last_transition_at: nowIso, consec_clear_count: 0 });
    }

    // Suppress modest coastal skew if active
    if (modestState && modestState.is_active) {
      const supStep = {
        occurred_at: nowIso,
        started_at: modestState.started_at,
        catchment_id: 'estuary',
        station_id: '52163',
        asset_id: 'dunball_outfall',
        event_class: 'context',
        normalized_severity: 1,
        transition_type: 'EPISODE_END',
        episode_key: modestKey,
        episode_instance_key: modestState.active_instance_key,
        from_state: modestState.current_state,
        to_state: 'ESCALATED_TO_STORM_TAIL',
        summary_text: `Modest coastal skew superseded by storm-tail surge (+${skewM.toFixed(2)} m)`,
        context_snapshot: buildContextSnapshot({
          ...sharedContext,
          db,
          occurred_at: nowIso,
          catchment_id: 'estuary',
          station_id: '52163',
          asset_id: 'dunball_outfall'
        })
      };
      if (appendCausalChangelogStep(db, supStep).inserted) emitted.push(supStep);
      upsertEpisodeState(db, {
        ...modestState,
        is_active: 0,
        current_state: 'ESCALATED_TO_STORM_TAIL',
        normalized_severity: 1,
        last_transition_at: nowIso,
        last_cleared_at: nowIso,
        consec_start_count: 0,
        consec_clear_count: 0
      });
    }
    return emitted;
  }

  // Close storm-tail precursor if < +0.20m for 2 consecutive cycles
  let stormRemainsActive = Boolean(stormState && stormState.is_active);
  if (stormState && stormState.is_active && skewM < 0.20) {
    const nextClear = (stormState.consec_clear_count || 0) + 1;
    if (nextClear >= 2) {
      const endStep = {
        occurred_at: nowIso,
        started_at: stormState.started_at,
        catchment_id: 'estuary',
        station_id: '52163',
        asset_id: 'dunball_outfall',
        event_class: 'precursor',
        normalized_severity: 1,
        transition_type: 'EPISODE_END',
        episode_key: stormKey,
        episode_instance_key: stormState.active_instance_key,
        from_state: 'STORM_TAIL_SURGE',
        to_state: 'NORMAL',
        summary_text: `Coastal storm-tail skew subsided (+${skewM.toFixed(2)} m < +0.20 m)`,
        context_snapshot: buildContextSnapshot({
          ...sharedContext,
          db,
          occurred_at: nowIso,
          catchment_id: 'estuary',
          station_id: '52163',
          asset_id: 'dunball_outfall'
        })
      };
      if (appendCausalChangelogStep(db, endStep).inserted) emitted.push(endStep);
      upsertEpisodeState(db, {
        ...stormState,
        is_active: 0,
        current_state: 'NORMAL',
        normalized_severity: 1,
        last_transition_at: nowIso,
        last_cleared_at: nowIso,
        consec_clear_count: 0
      });
      stormRemainsActive = false;
    } else {
      upsertEpisodeState(db, { ...stormState, last_transition_at: nowIso, consec_clear_count: nextClear });
    }
  } else if (stormState && stormState.is_active && skewM >= 0.20 && stormState.consec_clear_count > 0) {
    upsertEpisodeState(db, { ...stormState, last_transition_at: nowIso, consec_clear_count: 0 });
  }

  // 7. Modest coastal skew (+0.30..+0.34m sustained 2 cycles, only when storm-tail not active)
  if (!stormRemainsActive) {
    if (skewM >= 0.30 && skewM < 0.35) {
      if (!modestState || !modestState.is_active) {
        const nextStart = (modestState?.consec_start_count || 0) + 1;
        if (nextStart >= 2) {
          const instanceKey = `${modestKey}:${nowIso}`;
          const step = {
            occurred_at: nowIso,
            started_at: nowIso,
            catchment_id: 'estuary',
            station_id: '52163',
            asset_id: 'dunball_outfall',
            event_class: 'context',
            normalized_severity: 1,
            transition_type: 'REGIME_SHIFT',
            episode_key: modestKey,
            episode_instance_key: instanceKey,
            from_state: modestState?.current_state || 'NORMAL',
            to_state: 'MODEST_HW_SKEW',
            summary_text: `Modest coastal HW skew (+${skewM.toFixed(2)} m observed; below +0.35 m storm-tail threshold)`,
            context_snapshot: buildContextSnapshot({
              ...sharedContext,
              db,
              occurred_at: nowIso,
              catchment_id: 'estuary',
              station_id: '52163',
              asset_id: 'dunball_outfall'
            })
          };
          if (appendCausalChangelogStep(db, step).inserted) emitted.push(step);
          upsertEpisodeState(db, {
            episode_key: modestKey,
            active_instance_key: instanceKey,
            event_class: 'context',
            catchment_id: 'estuary',
            station_id: '52163',
            asset_id: 'dunball_outfall',
            is_active: 1,
            current_state: 'MODEST_HW_SKEW',
            normalized_severity: 1,
            started_at: nowIso,
            last_transition_at: nowIso,
            peak_value: skewM,
            consec_start_count: 0,
            consec_clear_count: 0
          });
        } else {
          upsertEpisodeState(db, {
            episode_key: modestKey,
            active_instance_key: modestState?.active_instance_key || null,
            event_class: 'context',
            catchment_id: 'estuary',
            station_id: '52163',
            asset_id: 'dunball_outfall',
            is_active: 0,
            current_state: modestState?.current_state || 'NORMAL',
            normalized_severity: 1,
            last_transition_at: nowIso,
            consec_start_count: nextStart,
            consec_clear_count: 0
          });
        }
      } else if (modestState.consec_clear_count > 0) {
        upsertEpisodeState(db, { ...modestState, last_transition_at: nowIso, consec_clear_count: 0 });
      }
    } else if (modestState && modestState.is_active && skewM < 0.15) {
      const nextClear = (modestState.consec_clear_count || 0) + 1;
      if (nextClear >= 2) {
        const endStep = {
          occurred_at: nowIso,
          started_at: modestState.started_at,
          catchment_id: 'estuary',
          station_id: '52163',
          asset_id: 'dunball_outfall',
          event_class: 'context',
          normalized_severity: 1,
          transition_type: 'EPISODE_END',
          episode_key: modestKey,
          episode_instance_key: modestState.active_instance_key,
          from_state: 'MODEST_HW_SKEW',
          to_state: 'NORMAL',
          summary_text: `Modest coastal HW skew subsided (+${skewM.toFixed(2)} m < +0.15 m)`,
          context_snapshot: buildContextSnapshot({
            ...sharedContext,
            db,
            occurred_at: nowIso,
            catchment_id: 'estuary',
            station_id: '52163',
            asset_id: 'dunball_outfall'
          })
        };
        if (appendCausalChangelogStep(db, endStep).inserted) emitted.push(endStep);
        upsertEpisodeState(db, {
          ...modestState,
          is_active: 0,
          current_state: 'NORMAL',
          normalized_severity: 1,
          last_transition_at: nowIso,
          last_cleared_at: nowIso,
          consec_start_count: 0,
          consec_clear_count: 0
        });
      } else {
        upsertEpisodeState(db, { ...modestState, last_transition_at: nowIso, consec_clear_count: nextClear });
      }
    } else if (modestState && modestState.is_active && skewM >= 0.15 && modestState.consec_clear_count > 0) {
      upsertEpisodeState(db, { ...modestState, last_transition_at: nowIso, consec_clear_count: 0 });
    } else if (modestState && !modestState.is_active && modestState.consec_start_count > 0) {
      upsertEpisodeState(db, { ...modestState, last_transition_at: nowIso, consec_start_count: 0 });
    }
  }

  return emitted;
}

const API30_ORDER = ['DRY', 'MOIST', 'SATURATED', 'WATERLOGGED'];
const API30_UP_THRESHOLDS = { MOIST: 26.0, SATURATED: 51.0, WATERLOGGED: 71.0 };
const API30_DOWN_THRESHOLDS = { MOIST: 24.0, SATURATED: 49.0, WATERLOGGED: 69.0 };

function resolveApi30HysteresisRegime(prevCode, api30Mm) {
  let idx = Math.max(0, API30_ORDER.indexOf(prevCode));
  while (idx < API30_ORDER.length - 1) {
    const nextCode = API30_ORDER[idx + 1];
    if (api30Mm >= API30_UP_THRESHOLDS[nextCode]) idx++;
    else break;
  }
  while (idx > 0) {
    const currCode = API30_ORDER[idx];
    if (api30Mm < API30_DOWN_THRESHOLDS[currCode]) idx--;
    else break;
  }
  return API30_ORDER[idx];
}

/**
 * 8. API_30 Regime Shift (`context:api30:<zone_or_somerset>`, sev 1).
 */
export function evaluateApi30RegimeEpisodes(db, inputs = {}) {
  const nowIso = toUtcIso(inputs.nowMs ?? Date.now());
  const sat = inputs.catchmentSaturation || null;
  if (!sat) return [];

  const sharedContext = inputs.sharedContext || {};
  const targets = [
    { key: 'somerset', catchmentId: 'somerset', node: sat, label: 'Somerset Basin' }
  ];
  for (const [zoneId, zoneObj] of Object.entries(sat.zones || {})) {
    targets.push({
      key: zoneId,
      catchmentId: RAIN_ZONE_TO_CATCHMENT[zoneId] || 'somerset',
      node: zoneObj,
      label: RAIN_ZONE_BURST_LABELS[zoneId] || zoneId
    });
  }

  const emitted = [];
  for (const t of targets) {
    if (!t.node || t.node.is_cold_start !== false || typeof t.node.api_30_mm !== 'number' || !Number.isFinite(t.node.api_30_mm)) {
      continue;
    }
    const episodeKey = `context:api30:${t.key}`;
    const state = getEpisodeState(db, episodeKey);
    const mm = t.node.api_30_mm;

    if (!state) {
      const initialCode = resolveApi30HysteresisRegime('DRY', mm);
      const instanceKey = initialCode !== 'DRY' ? `${episodeKey}:${nowIso}` : null;
      if (initialCode !== 'DRY') {
        const step = {
          occurred_at: nowIso,
          started_at: nowIso,
          catchment_id: t.catchmentId,
          station_id: null,
          asset_id: t.key,
          event_class: 'context',
          normalized_severity: 1,
          transition_type: 'REGIME_SHIFT',
          episode_key: episodeKey,
          episode_instance_key: instanceKey,
          from_state: 'DRY',
          to_state: initialCode,
          summary_text: `${t.label} 30-day weighted rainfall shifted to ${classifyApi30Regime(mm).label} (${mm.toFixed(1)} mm)`,
          context_snapshot: buildContextSnapshot({
            ...sharedContext,
            db,
            occurred_at: nowIso,
            catchment_id: t.catchmentId,
            rainfall_zone: t.key === 'somerset' ? null : t.key,
            api_30_mm: mm,
            api_30_regime: initialCode
          })
        };
        if (appendCausalChangelogStep(db, step).inserted) emitted.push(step);
      }
      upsertEpisodeState(db, {
        episode_key: episodeKey,
        active_instance_key: instanceKey,
        event_class: 'context',
        catchment_id: t.catchmentId,
        asset_id: t.key,
        is_active: initialCode !== 'DRY' ? 1 : 0,
        current_state: initialCode,
        normalized_severity: 1,
        started_at: initialCode !== 'DRY' ? nowIso : null,
        last_transition_at: nowIso
      });
      continue;
    }

    const prevCode = state.current_state || 'DRY';
    const nextCode = resolveApi30HysteresisRegime(prevCode, mm);
    if (nextCode !== prevCode) {
      const instanceKey = `${episodeKey}:${nowIso}`;
      const step = {
        occurred_at: nowIso,
        started_at: nowIso,
        catchment_id: t.catchmentId,
        station_id: null,
        asset_id: t.key,
        event_class: 'context',
        normalized_severity: 1,
        transition_type: 'REGIME_SHIFT',
        episode_key: episodeKey,
        episode_instance_key: instanceKey,
        from_state: prevCode,
        to_state: nextCode,
        summary_text: `${t.label} 30-day weighted rainfall shifted ${prevCode} → ${nextCode} (${mm.toFixed(1)} mm)`,
        context_snapshot: buildContextSnapshot({
          ...sharedContext,
          db,
          occurred_at: nowIso,
          catchment_id: t.catchmentId,
          rainfall_zone: t.key === 'somerset' ? null : t.key,
          api_30_mm: mm,
          api_30_regime: nextCode
        })
      };
      if (appendCausalChangelogStep(db, step).inserted) emitted.push(step);
      upsertEpisodeState(db, {
        ...state,
        active_instance_key: nextCode !== 'DRY' ? instanceKey : state.active_instance_key,
        is_active: nextCode !== 'DRY' ? 1 : 0,
        current_state: nextCode,
        started_at: nextCode !== 'DRY' ? nowIso : state.started_at,
        last_transition_at: nowIso,
        last_cleared_at: nextCode === 'DRY' ? nowIso : state.last_cleared_at
      });
    }
  }

  return emitted;
}

/**
 * 9. Upland P65 Baseflow Switch (`context:p65_baseflow:<station_id>`, sev 1).
 * Requires 4 consecutive 15-min readings >= P65 + 0.05m (or < P65 - 0.05m).
 */
export function evaluateP65BaseflowEpisodes(db, inputs = {}) {
  const nowMs = Number.isFinite(inputs.nowMs) ? inputs.nowMs : Date.now();
  const nowIso = toUtcIso(nowMs);
  const measures = inputs.measures || {};
  const sharedContext = inputs.sharedContext || {};
  const emitted = [];

  for (const [stationId, p65] of Object.entries(WAVE_LAG_P65_BASELINES)) {
    const raw = getStationReadingsFromMeasures(measures, stationId);
    if (!Array.isArray(raw) || raw.length < 4) continue;
    const san = sanitizeWaveLagSeries(raw, stationId, { nowMs });
    if (san.cleanAsc.length < 4) continue;

    const tail4 = san.cleanAsc.slice(-4);
    // Must be recent (latest <= DEFAULT_STATION_STALE_HOURS) and continuous (steps <= 45 min)
    if ((nowMs - tail4[3].ms) > DEFAULT_STATION_STALE_HOURS * 3600000) continue;
    let continuous = true;
    for (let i = 1; i < 4; i++) {
      const dtMin = (tail4[i].ms - tail4[i - 1].ms) / 60000;
      if (dtMin <= 0 || dtMin > 45) {
        continuous = false;
        break;
      }
    }
    if (!continuous) continue;

    const valOf = (pt) => pt?.value ?? pt?.stage;
    const allAbove = tail4.every((pt) => Number.isFinite(valOf(pt)) && valOf(pt) >= p65 + 0.05);
    const allBelow = tail4.every((pt) => Number.isFinite(valOf(pt)) && valOf(pt) < p65 - 0.05);
    if (!allAbove && !allBelow) continue;

    const targetState = allAbove ? 'ABOVE_P65' : 'BELOW_P65';
    const episodeKey = `context:p65_baseflow:${stationId}`;
    const catchmentId = resolveStationCatchmentId(stationId) || 'somerset';
    const state = getEpisodeState(db, episodeKey);
    const latestStage = valOf(tail4[3]);

    if (!state) {
      if (targetState === 'ABOVE_P65') {
        const instanceKey = `${episodeKey}:${nowIso}`;
        const step = {
          occurred_at: nowIso,
          started_at: nowIso,
          catchment_id: catchmentId,
          station_id: stationId,
          asset_id: stationId,
          event_class: 'context',
          normalized_severity: 1,
          transition_type: 'REGIME_SHIFT',
          episode_key: episodeKey,
          episode_instance_key: instanceKey,
          from_state: 'BELOW_P65',
          to_state: 'ABOVE_P65',
          summary_text: `${STATION_REGISTRY[stationId]?.name || stationId} (${stationId}) sustained above P65 baseflow (${latestStage.toFixed(2)} mAOD vs ${p65.toFixed(2)} m P65)`,
          context_snapshot: buildContextSnapshot({
            ...sharedContext,
            db,
            occurred_at: nowIso,
            catchment_id: catchmentId,
            station_id: stationId,
            stage_mAOD: latestStage
          })
        };
        if (appendCausalChangelogStep(db, step).inserted) emitted.push(step);
        upsertEpisodeState(db, {
          episode_key: episodeKey,
          active_instance_key: instanceKey,
          event_class: 'context',
          catchment_id: catchmentId,
          station_id: stationId,
          asset_id: stationId,
          is_active: 1,
          current_state: 'ABOVE_P65',
          normalized_severity: 1,
          started_at: nowIso,
          last_transition_at: nowIso
        });
      } else {
        upsertEpisodeState(db, {
          episode_key: episodeKey,
          active_instance_key: null,
          event_class: 'context',
          catchment_id: catchmentId,
          station_id: stationId,
          asset_id: stationId,
          is_active: 0,
          current_state: 'BELOW_P65',
          normalized_severity: 1,
          last_transition_at: nowIso
        });
      }
      continue;
    }

    if (state.current_state !== targetState) {
      const instanceKey = `${episodeKey}:${nowIso}`;
      const step = {
        occurred_at: nowIso,
        started_at: nowIso,
        catchment_id: catchmentId,
        station_id: stationId,
        asset_id: stationId,
        event_class: 'context',
        normalized_severity: 1,
        transition_type: 'REGIME_SHIFT',
        episode_key: episodeKey,
        episode_instance_key: instanceKey,
        from_state: state.current_state,
        to_state: targetState,
        summary_text: `${STATION_REGISTRY[stationId]?.name || stationId} (${stationId}) baseflow shifted ${state.current_state} → ${targetState} (${latestStage.toFixed(2)} mAOD vs ${p65.toFixed(2)} m P65)`,
        context_snapshot: buildContextSnapshot({
          ...sharedContext,
          db,
          occurred_at: nowIso,
          catchment_id: catchmentId,
          station_id: stationId,
          stage_mAOD: latestStage
        })
      };
      if (appendCausalChangelogStep(db, step).inserted) emitted.push(step);
      upsertEpisodeState(db, {
        ...state,
        active_instance_key: targetState === 'ABOVE_P65' ? instanceKey : state.active_instance_key,
        is_active: targetState === 'ABOVE_P65' ? 1 : 0,
        current_state: targetState,
        started_at: targetState === 'ABOVE_P65' ? nowIso : state.started_at,
        last_transition_at: nowIso,
        last_cleared_at: targetState === 'BELOW_P65' ? nowIso : state.last_cleared_at
      });
    }
  }

  return emitted;
}

function resolveBoreholeHysteresisBand(prevBand, level, low, high) {
  if (typeof level !== 'number' || !Number.isFinite(level)) return prevBand;
  let band = prevBand || (level < low ? 'BELOW_TYPICAL' : (level > high ? 'ABOVE_TYPICAL' : 'WITHIN_TYPICAL'));
  if (band === 'BELOW_TYPICAL') {
    if (level > high + 0.05) band = 'ABOVE_TYPICAL';
    else if (level >= low + 0.05) band = 'WITHIN_TYPICAL';
  } else if (band === 'WITHIN_TYPICAL') {
    if (level < low - 0.05) band = 'BELOW_TYPICAL';
    else if (level > high + 0.05) band = 'ABOVE_TYPICAL';
  } else if (band === 'ABOVE_TYPICAL') {
    if (level < low - 0.05) band = 'BELOW_TYPICAL';
    else if (level <= high - 0.05) band = 'WITHIN_TYPICAL';
  }
  return band;
}

function resolveCosmosHysteresisBand(prevBand, vwc) {
  if (typeof vwc !== 'number' || !Number.isFinite(vwc)) return prevBand;
  let band = prevBand || (vwc < 35.0 ? 'DRY_SOIL' : (vwc < 45.0 ? 'MOIST_SOIL' : 'WET_SOIL'));
  if (band === 'DRY_SOIL') {
    if (vwc >= 46.5) band = 'WET_SOIL';
    else if (vwc >= 36.5) band = 'MOIST_SOIL';
  } else if (band === 'MOIST_SOIL') {
    if (vwc < 33.5) band = 'DRY_SOIL';
    else if (vwc >= 46.5) band = 'WET_SOIL';
  } else if (band === 'WET_SOIL') {
    if (vwc < 33.5) band = 'DRY_SOIL';
    else if (vwc < 43.5) band = 'MOIST_SOIL';
  }
  return band;
}

/**
 * 10. Borehole & COSMOS-UK Band Shift (`context:borehole:<id>`, `context:cosmos:<site_id>`, sev 1).
 */
export function evaluateBoreholeAndCosmosEpisodes(db, inputs = {}) {
  const nowIso = toUtcIso(inputs.nowMs ?? Date.now());
  const soil = inputs.soilContext || null;
  if (!soil) return [];

  const sharedContext = inputs.sharedContext || {};
  const emitted = [];

  // Boreholes: ±0.05m hysteresis sustained 2 cycles
  for (const b of soil.dorset_boreholes?.stations || []) {
    if (!b || !b.station_id || b.level_mAOD === null || b.is_stale || b.range_band === 'UNAVAILABLE') {
      continue;
    }
    const low = b.typical_range_low_mAOD;
    const high = b.typical_range_high_mAOD;
    if (typeof low !== 'number' || typeof high !== 'number') continue;

    const episodeKey = `context:borehole:${b.station_id}`;
    const state = getEpisodeState(db, episodeKey);
    const initialBand = b.level_mAOD < low ? 'BELOW_TYPICAL' : (b.level_mAOD > high ? 'ABOVE_TYPICAL' : 'WITHIN_TYPICAL');

    if (!state) {
      upsertEpisodeState(db, {
        episode_key: episodeKey,
        active_instance_key: null,
        event_class: 'context',
        catchment_id: 'somerset',
        station_id: b.station_id,
        asset_id: b.station_id,
        is_active: initialBand === 'ABOVE_TYPICAL' ? 1 : 0,
        current_state: initialBand,
        normalized_severity: 1,
        last_transition_at: nowIso,
        metadata: { pending_band: null }
      });
      continue;
    }

    const nextBand = resolveBoreholeHysteresisBand(state.current_state, b.level_mAOD, low, high);
    if (nextBand !== state.current_state) {
      const pendingBand = state.metadata?.pending_band;
      const nextCount = pendingBand === nextBand ? (state.consec_start_count || 0) + 1 : 1;
      if (nextCount >= 2) {
        const instanceKey = `${episodeKey}:${nowIso}`;
        const step = {
          occurred_at: nowIso,
          started_at: nowIso,
          catchment_id: 'somerset',
          station_id: b.station_id,
          asset_id: b.station_id,
          event_class: 'context',
          normalized_severity: 1,
          transition_type: 'REGIME_SHIFT',
          episode_key: episodeKey,
          episode_instance_key: instanceKey,
          from_state: state.current_state,
          to_state: nextBand,
          summary_text: `Chalk borehole ${b.name || b.station_id} shifted ${state.current_state} → ${nextBand} (${b.level_mAOD.toFixed(2)} mAOD)`,
          context_snapshot: buildContextSnapshot({
            ...sharedContext,
            db,
            occurred_at: nowIso,
            catchment_id: 'somerset',
            borehole_band: nextBand
          })
        };
        if (appendCausalChangelogStep(db, step).inserted) emitted.push(step);
        upsertEpisodeState(db, {
          ...state,
          active_instance_key: instanceKey,
          is_active: nextBand === 'ABOVE_TYPICAL' ? 1 : 0,
          current_state: nextBand,
          started_at: nowIso,
          last_transition_at: nowIso,
          consec_start_count: 0,
          metadata: { pending_band: null }
        });
      } else {
        upsertEpisodeState(db, {
          ...state,
          last_transition_at: nowIso,
          consec_start_count: nextCount,
          metadata: { pending_band: nextBand }
        });
      }
    } else if (state.consec_start_count > 0 || state.metadata?.pending_band) {
      upsertEpisodeState(db, {
        ...state,
        last_transition_at: nowIso,
        consec_start_count: 0,
        metadata: { pending_band: null }
      });
    }
  }

  // COSMOS-UK sites: ±1.5% VWC hysteresis around 35% / 45%
  for (const s of soil.cosmos_uk?.sites || []) {
    if (!s || !s.site_id || s.latest_vwc_pct === null || s.is_stale) {
      continue;
    }
    const episodeKey = `context:cosmos:${s.site_id}`;
    const state = getEpisodeState(db, episodeKey);
    const vwc = Number(s.latest_vwc_pct);
    if (!Number.isFinite(vwc)) continue;

    if (!state) {
      const initialBand = resolveCosmosHysteresisBand(null, vwc);
      upsertEpisodeState(db, {
        episode_key: episodeKey,
        active_instance_key: null,
        event_class: 'context',
        catchment_id: 'somerset',
        station_id: s.site_id,
        asset_id: s.site_id,
        is_active: initialBand === 'WET_SOIL' ? 1 : 0,
        current_state: initialBand,
        normalized_severity: 1,
        last_transition_at: nowIso
      });
      continue;
    }

    const nextBand = resolveCosmosHysteresisBand(state.current_state, vwc);
    if (nextBand !== state.current_state) {
      const instanceKey = `${episodeKey}:${nowIso}`;
      const step = {
        occurred_at: nowIso,
        started_at: nowIso,
        catchment_id: 'somerset',
        station_id: s.site_id,
        asset_id: s.site_id,
        event_class: 'context',
        normalized_severity: 1,
        transition_type: 'REGIME_SHIFT',
        episode_key: episodeKey,
        episode_instance_key: instanceKey,
        from_state: state.current_state,
        to_state: nextBand,
        summary_text: `Soil moisture at ${s.name || s.site_id} shifted ${state.current_state} → ${nextBand} (${vwc.toFixed(1)}% VWC) (UKCEH COSMOS-UK, OGL v3.0; last 10 days unchecked)`,
        context_snapshot: buildContextSnapshot({
          ...sharedContext,
          db,
          occurred_at: nowIso,
          catchment_id: 'somerset'
        })
      };
      if (appendCausalChangelogStep(db, step).inserted) emitted.push(step);
      upsertEpisodeState(db, {
        ...state,
        active_instance_key: instanceKey,
        is_active: nextBand === 'WET_SOIL' ? 1 : 0,
        current_state: nextBand,
        started_at: nowIso,
        last_transition_at: nowIso
      });
    }
  }

  return emitted;
}

/**
 * 11. Telemetry Ops Health (`ops:ea_ingest`, sev 2 degraded / sev 1 healthy).
 */
export function evaluateOpsHealthEpisode(db, inputs = {}) {
  const nowIso = toUtcIso(inputs.nowMs ?? Date.now());
  const ops = inputs.opsHealth || null;
  if (!ops) return [];

  const episodeKey = 'ops:ea_ingest';
  const state = getEpisodeState(db, episodeKey);
  const sharedContext = inputs.sharedContext || {};
  const consecFail = Number(ops.consecutiveFullPollFailures) || 0;
  const ageMin = typeof ops.latestReadingAgeMinutes === 'number' && Number.isFinite(ops.latestReadingAgeMinutes)
    ? ops.latestReadingAgeMinutes
    : null;
  const isDegraded = consecFail >= 2 || (ageMin !== null && ageMin > DEFAULT_TELEMETRY_OPS_STALE_MINUTES);
  const emitted = [];

  if (isDegraded) {
    if (!state || !state.is_active) {
      const instanceKey = `${episodeKey}:${nowIso}`;
      const reason = consecFail >= 2
        ? `${consecFail} consecutive EA poll failures`
        : `latest EA reading ${Math.round(ageMin)} min old (>${DEFAULT_TELEMETRY_OPS_STALE_MINUTES} min)`;
      const step = {
        occurred_at: nowIso,
        started_at: nowIso,
        catchment_id: 'somerset',
        station_id: null,
        asset_id: 'ea_ingest',
        event_class: 'ops_health',
        normalized_severity: 2,
        transition_type: 'HEALTH_CHANGE',
        episode_key: episodeKey,
        episode_instance_key: instanceKey,
        from_state: state?.current_state || 'HEALTHY',
        to_state: 'DEGRADED',
        summary_text: `EA telemetry ingest degraded: ${reason}`,
        context_snapshot: buildContextSnapshot({
          ...sharedContext,
          db,
          occurred_at: nowIso,
          catchment_id: 'somerset'
        })
      };
      if (appendCausalChangelogStep(db, step).inserted) emitted.push(step);
      upsertEpisodeState(db, {
        episode_key: episodeKey,
        active_instance_key: instanceKey,
        event_class: 'ops_health',
        catchment_id: 'somerset',
        asset_id: 'ea_ingest',
        is_active: 1,
        current_state: 'DEGRADED',
        normalized_severity: 2,
        started_at: nowIso,
        last_transition_at: nowIso
      });
    }
  } else if (state && state.is_active) {
    const step = {
      occurred_at: nowIso,
      started_at: state.started_at || nowIso,
      catchment_id: 'somerset',
      station_id: null,
      asset_id: 'ea_ingest',
      event_class: 'ops_health',
      normalized_severity: 1,
      transition_type: 'HEALTH_CHANGE',
      episode_key: episodeKey,
      episode_instance_key: state.active_instance_key || `${episodeKey}:${nowIso}`,
      from_state: 'DEGRADED',
      to_state: 'HEALTHY',
      summary_text: 'EA telemetry ingest recovered to fresh live polling',
      context_snapshot: buildContextSnapshot({
        ...sharedContext,
        db,
        occurred_at: nowIso,
        catchment_id: 'somerset'
      })
    };
    if (appendCausalChangelogStep(db, step).inserted) emitted.push(step);
    upsertEpisodeState(db, {
      ...state,
      is_active: 0,
      current_state: 'HEALTHY',
      normalized_severity: 1,
      last_transition_at: nowIso,
      last_cleared_at: nowIso
    });
  }

  return emitted;
}

/**
 * Runs all debounced causal episode evaluators atomically inside a single SQLite transaction.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {object} [inputs]
 * @returns {{ emitted: Array<object>, count: number }}
 */
export function evaluateCausalEpisodes(db, inputs = {}) {
  if (!db || !hasCausalChangelogTables(db)) {
    return { emitted: [], count: 0 };
  }

  const emitted = db.transaction(() => {
    const out = [];
    out.push(...evaluatePrecursorEpisodes(db, inputs));
    out.push(...evaluateWaveLagEpisodes(db, inputs));
    out.push(...evaluateTideLockCollisionEpisode(db, inputs));
    out.push(...evaluateRainBurstEpisodes(db, inputs));
    out.push(...evaluateKsdRatchetEpisode(db, inputs));
    out.push(...evaluateCoastalSkewEpisodes(db, inputs));
    out.push(...evaluateApi30RegimeEpisodes(db, inputs));
    out.push(...evaluateP65BaseflowEpisodes(db, inputs));
    out.push(...evaluateBoreholeAndCosmosEpisodes(db, inputs));
    out.push(...evaluateOpsHealthEpisode(db, inputs));
    return out;
  })();

  return { emitted, count: emitted.length };
}
