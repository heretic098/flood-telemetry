/**
 * Environment Agency 15-Minute Rainfall Batch Ingest Helpers (OGL v3.0)
 *
 * Handles intermittent outstation burst dumps (24–48+ readings per wake cycle)
 * with idempotent INSERT OR IGNORE persistence into `historical_rainfall`,
 * strict separation from `telemetry_events` ([RULE-ENT-01]), and per-item
 * plausibility sanitization ([0.0, 100.0] mm per 15-min interval).
 */

import * as hydroEngine from '../hydro_engine.js';
import {
  filterCleanRainfallItems,
  sanitizeRainfallValue
} from '../contracts/ea_telemetry_schema.js';

export const DEFAULT_RAINGAUGE_SYNC_LIMIT = 192;

/**
 * Extracts all configured EA rainfall measure IDs from the hydro_engine SSOT
 * (`RAINGAUGE_REGISTRY`) without hardcoding station constants ([RULE-SSOT-01]).
 *
 * @param {Record<string, object>|Array<object>|null|undefined} [registry]
 * @returns {string[]}
 */
export function getRainfallMeasureIds(registry) {
  const sourceRegistry = arguments.length === 0 ? hydroEngine.RAINGAUGE_REGISTRY : registry;
  if (!sourceRegistry || typeof sourceRegistry !== 'object') return [];
  const entries = Array.isArray(sourceRegistry) ? sourceRegistry : Object.values(sourceRegistry);
  const ids = new Set();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const measureId = entry.measure_id || entry.measureId;
    if (typeof measureId === 'string' && measureId.trim().length > 0) {
      ids.add(measureId.trim());
    }
  }
  return Array.from(ids);
}

/**
 * Determines whether a measure ID represents an EA rainfall measure.
 *
 * @param {string} measureId
 * @param {Record<string, object>|Array<object>|null|undefined} [registry]
 * @returns {boolean}
 */
export function isRainfallMeasureId(measureId, registry = hydroEngine.RAINGAUGE_REGISTRY) {
  if (typeof measureId !== 'string' || measureId.trim().length === 0) return false;
  if (measureId.includes('-rainfall-')) return true;
  return getRainfallMeasureIds(registry).includes(measureId);
}

/**
 * Idempotently persists a batch of sanitized rainfall readings into `historical_rainfall`.
 * Safe against duplicate timestamps, overlapping burst dumps, and out-of-order arrivals.
 *
 * @param {import('better-sqlite3').Database} dbInstance
 * @param {string} measureId
 * @param {Array<{ measure_id?: string, dateTime: string, rainfall_mm?: number, value?: number }>} items
 * @returns {{ attempted: number, inserted: number, skipped: number }}
 */
export function ingestRainfallBatch(dbInstance, measureId, items) {
  if (!dbInstance || !Array.isArray(items) || items.length === 0) {
    return { attempted: 0, inserted: 0, skipped: 0 };
  }

  const stmt = dbInstance.prepare(`
    INSERT OR IGNORE INTO historical_rainfall (measure_id, date_time, rainfall_mm)
    VALUES (?, ?, ?)
  `);

  const fallbackMeasureId = typeof measureId === 'string' ? measureId.trim() : '';

  const runBatch = dbInstance.transaction((batch) => {
    let inserted = 0;
    let skipped = 0;
    for (const item of batch) {
      if (!item || typeof item.dateTime !== 'string') {
        skipped++;
        continue;
      }
      const cleanDateTime = item.dateTime.trim();
      if (cleanDateTime.length === 0 || !Number.isFinite(Date.parse(cleanDateTime))) {
        skipped++;
        continue;
      }
      const rawVal = item.rainfall_mm !== undefined ? item.rainfall_mm : item.value;
      const cleanMm = sanitizeRainfallValue(rawVal);
      if (cleanMm === null) {
        skipped++;
        continue;
      }
      const targetMeasureId = (typeof item.measure_id === 'string' && item.measure_id.trim().length > 0)
        ? item.measure_id.trim()
        : fallbackMeasureId;
      if (targetMeasureId.length === 0) {
        skipped++;
        continue;
      }
      const info = stmt.run(targetMeasureId, cleanDateTime, cleanMm);
      if (info.changes > 0) inserted++;
    }
    return { attempted: batch.length, inserted, skipped };
  });

  return runBatch(items);
}

/**
 * Fetches an EA rainfall measure endpoint, validates envelope & per-item plausibility,
 * and persists valid readings via `ingestRainfallBatch`.
 *
 * @param {import('better-sqlite3').Database} dbInstance
 * @param {string} measureId
 * @param {string} url
 * @param {typeof globalThis.fetch} [fetchFn]
 * @param {string} [logPrefix]
 * @returns {Promise<{ ok: boolean, cleanItems: Array<object>, inserted: number, rejectedCount: number }>}
 */
export async function fetchAndIngestRainfallMeasure(
  dbInstance,
  measureId,
  url,
  fetchFn = globalThis.fetch,
  logPrefix = '[Rainfall Ingest]'
) {
  try {
    const res = await fetchFn(url);
    if (!res || !res.ok) {
      console.warn(`${logPrefix} HTTP ${res ? res.status : 'unknown'} for rainfall measure ${measureId}`);
      return { ok: false, cleanItems: [], inserted: 0, rejectedCount: 0 };
    }

    const data = await res.json();
    const filtered = filterCleanRainfallItems(data, measureId);
    if (!filtered.validEnvelope) {
      console.warn(`${logPrefix} Invalid payload for ${measureId}:`, filtered.errors.slice(0, 2).join('; '));
      return { ok: false, cleanItems: [], inserted: 0, rejectedCount: 0 };
    }

    if (filtered.rejectedCount > 0) {
      console.warn(
        `${logPrefix} Filtered ${filtered.rejectedCount} invalid reading(s) for ${measureId}:`,
        filtered.errors.slice(0, 2).join('; ')
      );
    }

    const { inserted } = ingestRainfallBatch(dbInstance, measureId, filtered.cleanItems);
    return {
      ok: true,
      cleanItems: filtered.cleanItems,
      inserted,
      rejectedCount: filtered.rejectedCount
    };
  } catch (err) {
    console.warn(`${logPrefix} Failed to ingest rainfall measure ${measureId}:`, err.message);
    return { ok: false, cleanItems: [], inserted: 0, rejectedCount: 0 };
  }
}

/**
 * Polls recent EA 15-minute rainfall readings for a single rainfall measure.
 *
 * @param {string} measureId
 * @param {number} [limit=192]
 * @param {typeof globalThis.fetch} [fetchFn]
 * @param {import('better-sqlite3').Database} dbInstance
 * @returns {Promise<Array<{ measure_id: string, dateTime: string, rainfall_mm: number }>|null>}
 */
export async function syncRainfallMeasure(
  measureId,
  limit = DEFAULT_RAINGAUGE_SYNC_LIMIT,
  fetchFn = globalThis.fetch,
  dbInstance
) {
  const url = `https://environment.data.gov.uk/flood-monitoring/id/measures/${measureId}/readings?_sorted&_limit=${limit}`;
  const result = await fetchAndIngestRainfallMeasure(dbInstance, measureId, url, fetchFn, '[Rainfall Ingest]');
  return result.ok ? result.cleanItems : null;
}

/**
 * Reads recent 15-minute rainfall readings from `historical_rainfall` for all configured
 * stations in `RAINGAUGE_REGISTRY` and aggregates rolling accumulators, catchment means,
 * quantized 24h hyetograph series, and basin-wide summary metrics ([RULE-SSOT-01], [RULE-CALC-01]).
 *
 * Null-safe when `historical_rainfall` is empty or contains stale/future-drifted rows.
 *
 * @param {import('better-sqlite3').Database|null|undefined} dbInstance
 * @param {object} [options]
 * @param {number|string|Date} [options.nowMs]
 * @param {number|string|Date} [options.referenceTime]
 * @param {Record<string, object>} [options.registry]
 * @param {number} [options.maxStaleMinutes]
 * @param {number} [options.futureDriftToleranceMs=120000]
 * @param {number|null} [options.ambientTempC]
 * @returns {{ catchments: Record<string, object>, stations: Array<object>, stations_by_id: Record<string, object>, rainfall_summary: object, latest_rainfall_reading_at: string|null, updated_at: string }}
 */
export function getRainfallTelemetrySnapshot(dbInstance, options = {}) {
  const period = hydroEngine.normalizeRainfallPeriod(options.period);
  const periodCfg = hydroEngine.RAINFALL_PERIOD_CONFIG[period];
  const rawRef = options.nowMs ?? options.referenceTime ?? Date.now();
  const parsedRef = typeof rawRef === 'number' ? rawRef : Date.parse(String(rawRef));
  const nowMs = (Number.isFinite(parsedRef) && !Number.isNaN(parsedRef)) ? parsedRef : Date.now();
  const futureDriftMs = options.futureDriftToleranceMs ?? 120 * 1000;
  const upperBoundMs = nowMs + futureDriftMs;
  const lookbackMs = periodCfg.lookback_hours * 3600 * 1000;
  const sinceIso = new Date(nowMs - lookbackMs).toISOString();

  const registry = options.registry || hydroEngine.RAINGAUGE_REGISTRY;
  const readingsByMeasure = {};
  let earliestRainfallReadingAt = null;

  if (dbInstance && typeof dbInstance.prepare === 'function') {
    const earliestRow = dbInstance.prepare(`
      SELECT MIN(date_time) AS earliest_ts
      FROM historical_rainfall
    `).get();
    if (earliestRow && typeof earliestRow.earliest_ts === 'string') {
      earliestRainfallReadingAt = earliestRow.earliest_ts;
    }

    const recentStmt = dbInstance.prepare(`
      SELECT date_time, rainfall_mm
      FROM historical_rainfall
      WHERE measure_id = ? AND date_time >= ?
      ORDER BY date_time ASC
    `);
    const latestFallbackStmt = dbInstance.prepare(`
      SELECT date_time, rainfall_mm
      FROM historical_rainfall
      WHERE measure_id = ? AND date_time < ?
      ORDER BY date_time DESC
      LIMIT 5
    `);

    for (const stationDef of Object.values(registry)) {
      if (!stationDef || typeof stationDef.measure_id !== 'string') continue;
      const measureId = stationDef.measure_id;
      const recentRows = recentStmt.all(measureId, sinceIso);
      const hasEligibleRecent = recentRows.some((r) => {
        const ms = Date.parse(r.date_time);
        return Number.isFinite(ms) && ms <= upperBoundMs;
      });

      if (hasEligibleRecent) {
        readingsByMeasure[measureId] = recentRows;
      } else {
        const fallbackRows = latestFallbackStmt.all(measureId, sinceIso);
        const eligibleFallback = fallbackRows.find((r) => {
          const ms = Date.parse(r.date_time);
          return Number.isFinite(ms) && ms <= upperBoundMs;
        });
        readingsByMeasure[measureId] = eligibleFallback
          ? [...recentRows, eligibleFallback]
          : recentRows;
      }
    }
  }

  const aggregated = hydroEngine.aggregateCatchmentRainfall(readingsByMeasure, {
    ...options,
    period,
    registry,
    nowMs
  });

  let latestTimestampMs = -Infinity;
  let latestRainfallReadingAt = null;
  for (const st of aggregated.stations) {
    if (typeof st.latest_timestamp === 'string') {
      const ms = Date.parse(st.latest_timestamp);
      if (Number.isFinite(ms) && ms > latestTimestampMs) {
        latestTimestampMs = ms;
        latestRainfallReadingAt = st.latest_timestamp;
      }
    }
  }

  const earliestMs = earliestRainfallReadingAt ? Date.parse(earliestRainfallReadingAt) : NaN;
  const archiveCoverageHours = Number.isFinite(earliestMs)
    ? Number(Math.max(0, (nowMs - earliestMs) / 3600000).toFixed(1))
    : 0.0;
  const isPartialArchive = archiveCoverageHours < (periodCfg.window_hours * 0.9);

  // Build 30-day daily & 90-day weekly catchment mean history from EA gauges (`historical_rainfall`)
  const gaugeHistory = buildGaugeSoakHistory(dbInstance, registry, nowMs, upperBoundMs);
  const catchmentSaturation = getCatchmentSaturationSnapshot(dbInstance, {
    nowMs,
    registry,
    measures: options.measures,
    futureDriftToleranceMs: futureDriftMs
  });

  return {
    ...aggregated,
    period,
    bucket_minutes: periodCfg.bucket_minutes,
    bucket_label: periodCfg.bucket_label,
    archive_coverage_hours: archiveCoverageHours,
    is_partial_archive: isPartialArchive,
    earliest_rainfall_reading_at: earliestRainfallReadingAt,
    latest_rainfall_reading_at: latestRainfallReadingAt,
    catchment_saturation: catchmentSaturation,
    gauge_history_30d: gaugeHistory.daily30d,
    gauge_history_90d_weekly: gaugeHistory.weekly90d,
    gauge_period_totals: gaugeHistory.totalsByZone,
    updated_at: new Date(nowMs).toISOString()
  };
}

/**
 * Queries 30-day observed UTC daily totals and 15-min slot completeness (>= 48/96 slots)
 * from `historical_rainfall` and evaluates API_30 Catchment Saturation (Basin_4z, k=0.90)
 * paired with live upland baseflow context (52108 & 52116).
 *
 * @param {import('better-sqlite3').Database|null|undefined} dbInstance
 * @param {object} [options]
 * @returns {object}
 */
export function getCatchmentSaturationSnapshot(dbInstance, options = {}) {
  const registry = options.registry || hydroEngine.RAINGAUGE_REGISTRY;
  const rawRef = options.nowMs ?? options.referenceTime ?? Date.now();
  const parsedRef = typeof rawRef === 'number' ? rawRef : Date.parse(String(rawRef));
  const nowMs = (Number.isFinite(parsedRef) && !Number.isNaN(parsedRef)) ? parsedRef : Date.now();
  const futureDriftMs = options.futureDriftToleranceMs ?? 120 * 1000;
  const upperBoundIso = new Date(nowMs + futureDriftMs).toISOString();

  const nowDate = new Date(nowMs);
  const todayUtcMs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate());
  // Fetch 60d lookback so every point in the 30-day rolling daily_series has full 30-day API_30 history
  const since60dDate = new Date(todayUtcMs - 59 * 86400000).toISOString().slice(0, 10);

  let stationDailyRows = [];
  if (dbInstance && typeof dbInstance.prepare === 'function') {
    try {
      stationDailyRows = dbInstance.prepare(`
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
      `).all(since60dDate, upperBoundIso);
    } catch {
      stationDailyRows = [];
    }
  }

  return hydroEngine.computeCatchmentSaturation(stationDailyRows, {
    nowMs,
    registry,
    measures: options.measures
  });
}

function getDisplayOrderRank(stationId) {
  const order = hydroEngine.RAINGAUGE_STATION_DISPLAY_ORDER || [];
  const idx = order.indexOf(stationId);
  return idx >= 0 ? idx : Number.MAX_SAFE_INTEGER;
}

function classifyBurstTier(peak1hMm) {
  if (peak1hMm === null || peak1hMm === undefined) return null;
  if (peak1hMm >= 10.0) return 'TORRENTIAL';
  if (peak1hMm >= 5.0) return 'HEAVY';
  return 'NONE';
}

function computeStationDaySlidingPeak1h(readings) {
  if (!Array.isArray(readings) || readings.length === 0) {
    return { daySum: 0, peak1h: 0, peak1hAt: null };
  }
  const sorted = readings.slice().sort((a, b) => a.ms - b.ms);
  let daySum = 0;
  let windowSum = 0;
  let left = 0;
  let bestPeak1h = -Infinity;
  let bestWindowEndIso = null;

  for (let right = 0; right < sorted.length; right++) {
    const pt = sorted[right];
    daySum += pt.mm;
    windowSum += pt.mm;
    while (left <= right && (pt.ms - sorted[left].ms) >= 3600000) {
      windowSum -= sorted[left].mm;
      left++;
    }
    if (windowSum > bestPeak1h) {
      bestPeak1h = windowSum;
      bestWindowEndIso = pt.iso;
    }
  }

  return {
    daySum,
    peak1h: bestPeak1h >= 0 ? bestPeak1h : 0,
    peak1hAt: bestWindowEndIso
  };
}

export function buildGaugeSoakHistory(dbInstance, registry = hydroEngine.RAINGAUGE_REGISTRY, nowMs = Date.now(), upperBoundMs = nowMs + 120 * 1000) {
  const zoneIds = ['tone_upland', 'parrett_upland', 'isle_upland', 'moors_lowland'];
  const todayUtcMs = Date.UTC(
    new Date(nowMs).getUTCFullYear(),
    new Date(nowMs).getUTCMonth(),
    new Date(nowMs).getUTCDate()
  );

  const dates30d = [];
  for (let i = 29; i >= 0; i--) {
    dates30d.push(new Date(todayUtcMs - i * 86400000).toISOString().slice(0, 10));
  }
  const dates7dSet = new Set(dates30d.slice(-7));

  const weeks90d = [];
  for (let w = 12; w >= 0; w--) {
    const endMs = todayUtcMs - w * 7 * 86400000;
    const startMs = endMs - 6 * 86400000;
    const days = [];
    for (let d = 0; d < 7; d++) {
      days.push(new Date(startMs + d * 86400000).toISOString().slice(0, 10));
    }
    weeks90d.push({ week_start: days[0], week_end: days[6], days });
  }

  const oldestWeekStartMs = todayUtcMs - (12 * 7 + 6) * 86400000;
  const querySinceMs = Math.min(oldestWeekStartMs, todayUtcMs - 91 * 86400000);
  const querySinceIso = new Date(querySinceMs - 86400000).toISOString();
  const upperBoundIso = new Date(upperBoundMs).toISOString();

  const measureToStation = new Map();
  const totalGaugesByZone = { tone_upland: 0, parrett_upland: 0, isle_upland: 0, moors_lowland: 0 };
  for (const st of Object.values(registry || {})) {
    if (st && typeof st.measure_id === 'string' && typeof st.catchment === 'string') {
      measureToStation.set(st.measure_id, st);
      if (Object.prototype.hasOwnProperty.call(totalGaugesByZone, st.catchment)) {
        totalGaugesByZone[st.catchment]++;
      }
    }
  }

  // zone -> day_utc -> Map<stationId, Array<{ ms, iso, mm, st }>>
  const zoneDayStationReadings = {};
  for (const z of zoneIds) zoneDayStationReadings[z] = new Map();

  if (dbInstance && typeof dbInstance.prepare === 'function') {
    const rows = dbInstance.prepare(`
      SELECT measure_id, date_time, rainfall_mm
      FROM historical_rainfall
      WHERE date_time >= ?
        AND date_time <= ?
        AND rainfall_mm >= 0
        AND rainfall_mm <= 100
      ORDER BY date_time ASC
    `).all(querySinceIso, upperBoundIso);

    for (const r of rows) {
      const st = measureToStation.get(r.measure_id);
      if (!st || !zoneDayStationReadings[st.catchment]) continue;
      const ms = Date.parse(r.date_time);
      if (!Number.isFinite(ms) || ms > upperBoundMs || ms < querySinceMs) continue;
      const mm = Number(r.rainfall_mm);
      if (!Number.isFinite(mm) || mm < 0 || mm > 100) continue;
      const iso = new Date(ms).toISOString();
      const dayUtc = iso.slice(0, 10);

      let dayMap = zoneDayStationReadings[st.catchment].get(dayUtc);
      if (!dayMap) {
        dayMap = new Map();
        zoneDayStationReadings[st.catchment].set(dayUtc, dayMap);
      }
      let arr = dayMap.get(st.id);
      if (!arr) {
        arr = [];
        dayMap.set(st.id, arr);
      }
      arr.push({ ms, iso, mm, st });
    }
  }

  const dailyStatsByZoneDay = {};
  for (const z of zoneIds) {
    dailyStatsByZoneDay[z] = new Map();
    for (const [dayUtc, stationMap] of zoneDayStationReadings[z].entries()) {
      const stationSummaries = [];
      for (const [stationId, readings] of stationMap.entries()) {
        if (!readings || readings.length === 0) continue;
        const st = readings[0].st;
        const { daySum, peak1h, peak1hAt } = computeStationDaySlidingPeak1h(readings);
        stationSummaries.push({
          stationId,
          st,
          label: st.ea_label || st.name || stationId,
          daySum,
          peak1h,
          peak1hAt,
          rank: getDisplayOrderRank(stationId)
        });
      }
      if (stationSummaries.length === 0) continue;

      const meanRaw = stationSummaries.reduce((acc, s) => acc + s.daySum, 0) / stationSummaries.length;

      // Max single-station day total (tie-break: higher peak1h, then display order)
      const bestMax = stationSummaries.slice().sort((a, b) => {
        if (b.daySum !== a.daySum) return b.daySum - a.daySum;
        if (b.peak1h !== a.peak1h) return b.peak1h - a.peak1h;
        return a.rank - b.rank;
      })[0];

      // Max sliding 60-min peak (tie-break: higher daySum, then display order)
      const bestPeak = stationSummaries.slice().sort((a, b) => {
        if (b.peak1h !== a.peak1h) return b.peak1h - a.peak1h;
        if (b.daySum !== a.daySum) return b.daySum - a.daySum;
        return a.rank - b.rank;
      })[0];

      const roundedMean = Number(meanRaw.toFixed(1));
      const roundedPeak1h = Number(bestPeak.peak1h.toFixed(1));
      const roundedMaxGauge = Number(bestMax.daySum.toFixed(1));

      dailyStatsByZoneDay[z].set(dayUtc, {
        reporting_gauges: stationSummaries.length,
        meanRaw,
        mean_mm: roundedMean,
        soak_tier: hydroEngine.classifyDailySoakTier(roundedMean),
        peak_1h_mm: roundedPeak1h,
        peak_1h_station_id: bestPeak.stationId,
        peak_1h_station: bestPeak.label,
        peak_1h_at: bestPeak.peak1hAt,
        max_gauge_mm: roundedMaxGauge,
        max_gauge_station_id: bestMax.stationId,
        max_gauge_station: bestMax.label,
        has_heavy_burst: roundedPeak1h >= 5.0,
        burst_tier: classifyBurstTier(roundedPeak1h),
        stationSummaries
      });
    }
  }

  const daily30d = {};
  const weekly90d = {};
  const totalsByZone = {};

  for (const z of zoneIds) {
    const totalGauges = totalGaugesByZone[z] || 0;
    let total7d = 0;
    let total30d = 0;
    let total90d = 0;
    let wetDays30d = 0;
    let wetDays90d = 0;
    let has7d = false;
    let has30d = false;
    let has90d = false;

    daily30d[z] = dates30d.map((day) => {
      const stats = dailyStatsByZoneDay[z].get(day);
      if (!stats) {
        return {
          date: day,
          mean_mm: null,
          soak_tier: null,
          reporting_gauges: 0,
          total_gauges: totalGauges,
          peak_1h_mm: null,
          peak_1h_station_id: null,
          peak_1h_station: null,
          peak_1h_at: null,
          max_gauge_mm: null,
          max_gauge_station_id: null,
          max_gauge_station: null,
          has_heavy_burst: false,
          burst_tier: null
        };
      }
      has30d = true;
      total30d += stats.mean_mm;
      if (stats.mean_mm >= 1.0) wetDays30d++;
      if (dates7dSet.has(day)) {
        has7d = true;
        total7d += stats.mean_mm;
      }
      return {
        date: day,
        mean_mm: stats.mean_mm,
        soak_tier: stats.soak_tier,
        reporting_gauges: stats.reporting_gauges,
        total_gauges: totalGauges,
        peak_1h_mm: stats.peak_1h_mm,
        peak_1h_station_id: stats.peak_1h_station_id,
        peak_1h_station: stats.peak_1h_station,
        peak_1h_at: stats.peak_1h_at,
        max_gauge_mm: stats.max_gauge_mm,
        max_gauge_station_id: stats.max_gauge_station_id,
        max_gauge_station: stats.max_gauge_station,
        has_heavy_burst: stats.has_heavy_burst,
        burst_tier: stats.burst_tier
      };
    });

    weekly90d[z] = weeks90d.map((wk) => {
      let sum = 0;
      let hasAny = false;
      let wkWetDays = 0;
      const wkStationAgg = new Map();
      let wkBestPeak = null;

      for (const day of wk.days) {
        const stats = dailyStatsByZoneDay[z].get(day);
        if (!stats) continue;
        hasAny = true;
        sum += stats.meanRaw;
        if (stats.meanRaw >= 1.0) {
          wkWetDays++;
          wetDays90d++;
        }
        if (
          !wkBestPeak ||
          stats.peak_1h_mm > wkBestPeak.peak_1h_mm ||
          (stats.peak_1h_mm === wkBestPeak.peak_1h_mm && stats.max_gauge_mm > wkBestPeak.max_gauge_mm) ||
          (stats.peak_1h_mm === wkBestPeak.peak_1h_mm && stats.max_gauge_mm === wkBestPeak.max_gauge_mm &&
            getDisplayOrderRank(stats.peak_1h_station_id) < getDisplayOrderRank(wkBestPeak.peak_1h_station_id))
        ) {
          wkBestPeak = stats;
        }
        for (const s of stats.stationSummaries) {
          let agg = wkStationAgg.get(s.stationId);
          if (!agg) {
            agg = {
              stationId: s.stationId,
              label: s.label,
              weekSum: 0,
              maxPeak1h: 0,
              rank: s.rank
            };
            wkStationAgg.set(s.stationId, agg);
          }
          agg.weekSum += s.daySum;
          if (s.peak1h > agg.maxPeak1h) agg.maxPeak1h = s.peak1h;
        }
      }

      if (!hasAny) {
        return {
          week_start: wk.week_start,
          week_end: wk.week_end,
          mean_mm: null,
          soak_tier: null,
          wet_days: 0,
          reporting_gauges: 0,
          total_gauges: totalGauges,
          peak_1h_mm: null,
          peak_1h_station_id: null,
          peak_1h_station: null,
          peak_1h_at: null,
          max_gauge_mm: null,
          max_gauge_station_id: null,
          max_gauge_station: null,
          has_heavy_burst: false,
          burst_tier: null
        };
      }

      has90d = true;
      total90d += sum;
      const rounded = Number(sum.toFixed(1));
      const bestWkMax = Array.from(wkStationAgg.values()).sort((a, b) => {
        if (b.weekSum !== a.weekSum) return b.weekSum - a.weekSum;
        if (b.maxPeak1h !== a.maxPeak1h) return b.maxPeak1h - a.maxPeak1h;
        return a.rank - b.rank;
      })[0];

      const wkPeak1hMm = wkBestPeak ? wkBestPeak.peak_1h_mm : null;
      return {
        week_start: wk.week_start,
        week_end: wk.week_end,
        mean_mm: rounded,
        soak_tier: hydroEngine.classifyWeeklySoakTier(rounded),
        wet_days: wkWetDays,
        reporting_gauges: wkStationAgg.size,
        total_gauges: totalGauges,
        peak_1h_mm: wkPeak1hMm,
        peak_1h_station_id: wkBestPeak ? wkBestPeak.peak_1h_station_id : null,
        peak_1h_station: wkBestPeak ? wkBestPeak.peak_1h_station : null,
        peak_1h_at: wkBestPeak ? wkBestPeak.peak_1h_at : null,
        max_gauge_mm: bestWkMax ? Number(bestWkMax.weekSum.toFixed(1)) : null,
        max_gauge_station_id: bestWkMax ? bestWkMax.stationId : null,
        max_gauge_station: bestWkMax ? bestWkMax.label : null,
        has_heavy_burst: wkPeak1hMm !== null && wkPeak1hMm >= 5.0,
        burst_tier: classifyBurstTier(wkPeak1hMm)
      };
    });

    totalsByZone[z] = {
      mean_7d_mm: has7d ? Number(total7d.toFixed(1)) : 0,
      mean_30d_mm: has30d ? Number(total30d.toFixed(1)) : 0,
      mean_90d_mm: has90d ? Number(total90d.toFixed(1)) : 0,
      wet_days_30d: wetDays30d,
      wet_days_90d: wetDays90d,
      total_gauges: totalGauges
    };
  }

  return { daily30d, weekly90d, totalsByZone };
}
