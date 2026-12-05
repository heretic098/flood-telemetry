/**
 * UK Met Office 1 km Composite Rain Radar Ingestion & Zonal Snapshot Worker (Issues #73 & #74)
 *
 * Strictly segregated from Environment Agency OGL v3.0 rain gauges (`[RULE-PROV-01]`)
 * and civil flood asset state machines (`[RULE-ENT-01]`).
 *
 * Source: Anonymous AWS Open Data bucket `s3://met-office-radar-obs-data/` (eu-west-2)
 * Licence: Creative Commons Attribution-ShareAlike 4.0 International (CC BY-SA 4.0)
 * Format: ODIM_H5 v2.2 float32 (2175x1725, chunked 75x1725, DEFLATE), 15-min UTC cadence.
 * Processed and quality-controlled by the Met Office before publication; no further corrections applied.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as hydroEngine from '../hydro_engine.js';
import { extractSomersetOdimH5Slice } from './odim_h5_reader.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_GRID_MAP_PATH = path.resolve(__dirname, '../../../data/radar_catchment_grid_map.json');

export const MET_OFFICE_S3_BASE_URL = 'https://met-office-radar-obs-data.s3.eu-west-2.amazonaws.com';
export const DEFAULT_RADAR_STALE_MINUTES = 45;
export const DEFAULT_RADAR_FRAME_RETENTION_HOURS = 168;
export const CANONICAL_ZONE_IDS = Object.freeze([
  'tone_upland',
  'parrett_upland',
  'isle_upland',
  'moors_lowland'
]);

/**
 * Segregated CC BY-SA 4.0 Provenance Metadata for Met Office 1 km Radar ([RULE-PROV-01]).
 */
export const RADAR_PROVENANCE = Object.freeze({
  authority: 'UK Met Office 1 km Composite Rain Radar via Registry of Open Data on AWS (s3://met-office-radar-obs-data/)',
  source_url: 'https://registry.opendata.aws/met-office-uk-radar-observations/',
  licence: 'Creative Commons Attribution-ShareAlike 4.0 International (CC BY-SA 4.0)',
  licence_url: 'https://creativecommons.org/licenses/by-sa/4.0/',
  attribution: 'Contains Met Office data © British Crown copyright 2026, the Met Office, made available via the Registry of Open Data on AWS, licensed under CC BY-SA 4.0. Adapted: clipped to Somerset and classified into intensity tiers.',
  adapted_output_licence: 'The adapted radar outputs in this block (catchment coverage %, intensity tiers, 1 km tier grids) are licensed under CC BY-SA 4.0 (https://creativecommons.org/licenses/by-sa/4.0/).',
  adaptation_notice:
    'Adapted from Met Office 1 km OSGB36 (EPSG:27700) composite rain-rate rasters by slicing the Somerset basin bounding box and aggregating 1 km pixels into catchment coverage percentages and intensity-tier counts. Strictly segregated from Environment Agency OGL v3.0 tipping-bucket gauges.',
  sensor_type: 'c_band_doppler_radar_composite',
  sensor_classification: 'remote_sensing_spatial_estimate',
  is_civil_state_machine_entity: false,
  spatial_resolution_km: 1.0,
  projection: 'EPSG:27700 (OSGB36 National Grid)',
  cadence_minutes: 15,
  typical_lag_minutes: 10,
  unit: 'mm/hr',
  physical_caveats: Object.freeze([
    'Radar estimates rain rate aloft (~1 km grid) and is processed and quality-controlled by the Met Office before publication; we apply no further corrections.',
    'Individual 1 km pixels can differ from ground rain gauges due to wind drift, evaporation, beam elevation, or sleet/snow bright-banding.'
  ])
});

let cachedGridMap = null;

/**
 * Loads and caches the static OGL v3.0 Somerset 1 km catchment grid map (`data/radar_catchment_grid_map.json`).
 *
 * @param {string} [gridMapPath]
 * @returns {object}
 */
export function loadRadarCatchmentGridMap(gridMapPath = DEFAULT_GRID_MAP_PATH) {
  if (gridMapPath === DEFAULT_GRID_MAP_PATH && cachedGridMap) {
    return cachedGridMap;
  }
  const raw = fs.readFileSync(gridMapPath, 'utf8');
  const parsed = JSON.parse(raw);
  if (gridMapPath === DEFAULT_GRID_MAP_PATH) {
    cachedGridMap = parsed;
  }
  return parsed;
}

/**
 * Builds the public HTTPS URL for a Met Office 15-minute ODIM_H5 v2.2 radar composite file.
 *
 * @param {Date|string|number} utcTimestamp
 * @returns {string}
 */
export function buildMetOfficeRadarUrl(utcTimestamp) {
  const d = utcTimestamp instanceof Date ? utcTimestamp : new Date(utcTimestamp);
  const yyyy = String(d.getUTCFullYear());
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const min = String(Math.floor(d.getUTCMinutes() / 15) * 15).padStart(2, '0');
  return `${MET_OFFICE_S3_BASE_URL}/radar/${yyyy}/${mm}/${dd}/${yyyy}${mm}${dd}${hh}${min}_ODIM_ng_radar_rainrate_composite_1km_UK.h5`;
}

/**
 * Floors a UTC timestamp (ms) to the nearest 15-minute boundary ISO string.
 *
 * @param {number} epochMs
 * @returns {string}
 */
export function floorTo15MinIso(epochMs) {
  const floored = Math.floor(epochMs / 900000) * 900000;
  return new Date(floored).toISOString();
}

/**
 * Classifies a radar rain rate (mm/hr) into a 0..4 intensity tier index, or null for nodata (< 0 or NaN).
 * Matches the UK-frontal calibrated thresholds in `RAINFALL_INTENSITY_TIERS`:
 *   0: Dry (< 0.1), 1: Light (0.1–2), 2: Steady (2–5), 3: Heavy (5–10), 4: Intense (10+)
 *
 * @param {number} rateMmHr
 * @returns {0|1|2|3|4|null}
 */
export function classifyRadarRateTierIndex(rateMmHr) {
  if (typeof rateMmHr !== 'number' || !Number.isFinite(rateMmHr) || rateMmHr < 0) {
    return null;
  }
  if (rateMmHr < 0.1) return 0;
  if (rateMmHr < 2.0) return 1;
  if (rateMmHr < 5.0) return 2;
  if (rateMmHr < 10.0) return 3;
  return 4;
}

/**
 * Classifies catchment wet coverage percentage into plain-English descriptors.
 *
 * @param {number} wetPct
 * @returns {{ code: string, label: string, wet_pct: number }}
 */
export function classifyRadarCoverage(wetPct) {
  const cleanPct = (typeof wetPct === 'number' && Number.isFinite(wetPct) && wetPct > 0)
    ? Math.min(100, Number(wetPct.toFixed(1)))
    : 0.0;
  if (cleanPct === 0) return { code: 'DRY', label: 'Dry', wet_pct: 0.0 };
  if (cleanPct < 25.0) return { code: 'ISOLATED', label: 'Isolated', wet_pct: cleanPct };
  if (cleanPct < 60.0) return { code: 'PATCHY', label: 'Patchy', wet_pct: cleanPct };
  if (cleanPct < 85.0) return { code: 'WIDESPREAD', label: 'Widespread', wet_pct: cleanPct };
  return { code: 'CATCHMENT_WIDE', label: 'Catchment-wide', wet_pct: cleanPct };
}

/**
 * Evaluates 60-minute spatial coverage trend (Expanding / Clearing / Persisting / Steady Dry).
 *
 * @param {number} currentWetPct
 * @param {number|null} prior60mWetPct
 * @param {number} [currentMeanRate=0]
 * @param {number} [prior60mMeanRate=0]
 * @returns {{ code: string, arrow: string, label: string, delta_wet_pct_60m: number|null }}
 */
export function evaluateRadarTrend60m(currentWetPct, prior60mWetPct, currentMeanRate = 0, prior60mMeanRate = 0) {
  if (typeof prior60mWetPct !== 'number' || !Number.isFinite(prior60mWetPct)) {
    return {
      code: 'PERSISTING',
      arrow: '→',
      label: currentWetPct === 0 ? 'Dry' : 'Steady',
      delta_wet_pct_60m: null
    };
  }
  const deltaPct = Number((currentWetPct - prior60mWetPct).toFixed(1));
  const deltaRate = Number((currentMeanRate - prior60mMeanRate).toFixed(2));
  if (deltaPct >= 10.0 || (currentWetPct >= 50 && deltaRate >= 0.75)) {
    return { code: 'EXPANDING', arrow: '↗', label: 'Expanding', delta_wet_pct_60m: deltaPct };
  }
  if (deltaPct <= -10.0 || (currentWetPct < 5 && prior60mWetPct >= 10) || deltaRate <= -0.75) {
    return { code: 'CLEARING', arrow: '↘', label: 'Clearing', delta_wet_pct_60m: deltaPct };
  }
  return {
    code: 'PERSISTING',
    arrow: '→',
    label: currentWetPct === 0 ? 'Dry' : 'Persisting',
    delta_wet_pct_60m: deltaPct
  };
}

/**
 * Classifies daily rainfall soak accumulation (mm/day) into 0..4 tiers for the 30-day heatmap.
 *
 * @param {number} dailyMm
 * @returns {0|1|2|3|4}
 */
export function classifyDailySoakTier(dailyMm) {
  if (typeof dailyMm !== 'number' || !Number.isFinite(dailyMm) || dailyMm < 1.0) return 0;
  if (dailyMm < 10.0) return 1;
  if (dailyMm < 25.0) return 2;
  if (dailyMm < 50.0) return 3;
  return 4;
}

/**
 * Classifies weekly rainfall soak accumulation (mm/week) into 0..4 tiers for the 90-day view.
 *
 * @param {number} weeklyMm
 * @returns {0|1|2|3|4}
 */
export function classifyWeeklySoakTier(weeklyMm) {
  if (typeof weeklyMm !== 'number' || !Number.isFinite(weeklyMm) || weeklyMm < 5.0) return 0;
  if (weeklyMm < 25.0) return 1;
  if (weeklyMm < 50.0) return 2;
  if (weeklyMm < 100.0) return 3;
  return 4;
}

/**
 * Aggregates a 43x70 Somerset `Float32Array` radar rain-rate slice into:
 * - 4 canonical catchment zonal rows (`historical_radar_catchment`)
 * - Compact quantized 1 km grid string (`grid_tiers`) for active cells
 * - Overhead 1 km radar rate (`mm/hr`) for each of the 14 EA tipping-bucket gauges
 *
 * @param {Float32Array} sliceFloat32
 * @param {object} gridMap
 * @param {string} observedAtIso
 * @returns {{ observed_at: string, catchments: Record<string, object>, grid_tiers: string, gauge_rates: Record<string, number|null> }}
 */
export function aggregateSomersetSliceToCatchments(sliceFloat32, gridMap, observedAtIso) {
  const { rows, cols } = gridMap.bbox;
  if (!sliceFloat32 || sliceFloat32.length !== rows * cols) {
    throw new Error(`Invalid Somerset radar slice length: expected ${rows * cols}`);
  }

  const catchments = {};
  for (const zoneId of CANONICAL_ZONE_IDS) {
    const zone = gridMap.zones[zoneId];
    let validCells = 0;
    let wetCells = 0;
    let dryCells = 0;
    let lightCells = 0;
    let moderateCells = 0;
    let heavyCells = 0;
    let torrentialCells = 0;
    let rateSum = 0;
    let peakRate = 0;

    for (const [r, c] of zone.cells) {
      const rate = sliceFloat32[r * cols + c];
      const tier = classifyRadarRateTierIndex(rate);
      if (tier === null) continue;
      validCells++;
      // Plausibility clamp for radar anomalies (max 250 mm/hr)
      const clampedRate = Math.min(250.0, Math.max(0.0, rate));
      rateSum += clampedRate;
      if (clampedRate > peakRate) peakRate = clampedRate;

      if (tier === 0) {
        dryCells++;
      } else {
        wetCells++;
        if (tier === 1) lightCells++;
        else if (tier === 2) moderateCells++;
        else if (tier === 3) heavyCells++;
        else torrentialCells++;
      }
    }

    const totalCells = zone.cells.length;
    const wetPct = validCells > 0 ? Number(((wetCells / validCells) * 100).toFixed(1)) : 0.0;
    const meanRate = validCells > 0 ? Number((rateSum / validCells).toFixed(2)) : 0.0;

    catchments[zoneId] = {
      catchment_id: zoneId,
      observed_at: observedAtIso,
      valid_cells: validCells,
      total_cells: totalCells,
      wet_cells: wetCells,
      wet_pct: wetPct,
      dry_cells: dryCells,
      light_cells: lightCells,
      moderate_cells: moderateCells,
      heavy_cells: heavyCells,
      torrential_cells: torrentialCells,
      mean_rate_mm_hr: meanRate,
      peak_rate_mm_hr: Number(peakRate.toFixed(2))
    };
  }

  // Build compact quantized grid string in row-major order over active mask cells
  const mask = gridMap.zone_mask;
  const tierChars = [];
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] === '0') continue;
    const tier = classifyRadarRateTierIndex(sliceFloat32[i]);
    tierChars.push(tier === null ? '.' : String(tier));
  }

  // Extract overhead 1 km radar rate for each of the 14 EA rain gauges
  const gaugeRates = {};
  for (const st of gridMap.station_verification) {
    const rate = sliceFloat32[st.row * cols + st.col];
    const tier = classifyRadarRateTierIndex(rate);
    gaugeRates[st.station_id] = tier === null
      ? null
      : Number(Math.min(250.0, Math.max(0.0, rate)).toFixed(2));
  }

  return {
    observed_at: observedAtIso,
    catchments,
    grid_tiers: tierChars.join(''),
    gauge_rates: gaugeRates
  };
}

/**
 * Idempotently persists an aggregated radar frame into `historical_radar_catchment`
 * and `historical_radar_frames`.
 *
 * @param {import('better-sqlite3').Database} dbInstance
 * @param {{ observed_at: string, catchments: Record<string, object>, grid_tiers: string, gauge_rates: Record<string, number|null> }} frame
 * @returns {{ catchmentRowsInserted: number, frameInserted: boolean }}
 */
export function ingestRadarFrame(dbInstance, frame) {
  if (!dbInstance || !frame || !frame.observed_at) {
    return { catchmentRowsInserted: 0, frameInserted: false };
  }

  const insertCatchment = dbInstance.prepare(`
    INSERT OR IGNORE INTO historical_radar_catchment (
      catchment_id, observed_at, valid_cells, total_cells, wet_cells, wet_pct,
      dry_cells, light_cells, moderate_cells, heavy_cells, torrential_cells,
      mean_rate_mm_hr, peak_rate_mm_hr
    ) VALUES (
      @catchment_id, @observed_at, @valid_cells, @total_cells, @wet_cells, @wet_pct,
      @dry_cells, @light_cells, @moderate_cells, @heavy_cells, @torrential_cells,
      @mean_rate_mm_hr, @peak_rate_mm_hr
    )
  `);

  const insertFrame = dbInstance.prepare(`
    INSERT OR IGNORE INTO historical_radar_frames (
      observed_at, grid_tiers, gauge_rates_json
    ) VALUES (?, ?, ?)
  `);

  return dbInstance.transaction(() => {
    let catchmentRowsInserted = 0;
    for (const zoneId of CANONICAL_ZONE_IDS) {
      const row = frame.catchments[zoneId];
      if (!row) continue;
      const info = insertCatchment.run(row);
      if (info.changes > 0) catchmentRowsInserted++;
    }
    const frameInfo = insertFrame.run(
      frame.observed_at,
      frame.grid_tiers,
      JSON.stringify(frame.gauge_rates || {})
    );
    return { catchmentRowsInserted, frameInserted: frameInfo.changes > 0 };
  })();
}

/**
 * Prunes compact 1 km grid replay frames older than `retentionHours` (default 48h)
 * while retaining long-term catchment summaries in `historical_radar_catchment`.
 *
 * @param {import('better-sqlite3').Database} dbInstance
 * @param {number} [nowMs=Date.now()]
 * @param {number} [retentionHours=48]
 * @returns {number}
 */
export function pruneOldRadarFrames(
  dbInstance,
  nowMs = Date.now(),
  retentionHours = DEFAULT_RADAR_FRAME_RETENTION_HOURS
) {
  if (!dbInstance) return 0;
  const cutoffIso = new Date(nowMs - retentionHours * 3600000).toISOString();
  const info = dbInstance.prepare(`
    DELETE FROM historical_radar_frames WHERE observed_at < ?
  `).run(cutoffIso);
  return info.changes;
}

/**
 * Fault-isolated Met Office 1 km radar S3 poller.
 * Checks recent 15-minute UTC slots (skipping already-ingested frames), downloads
 * missing ODIM_H5 files, slices Somerset chunks, and persists zonal + frame data.
 * Never throws; returns a structured summary so river/gauge loops stay unaffected.
 *
 * @param {import('better-sqlite3').Database} dbInstance
 * @param {object} [options]
 * @param {number} [options.nowMs]
 * @param {number} [options.lookbackSlots=4]
 * @param {typeof globalThis.fetch} [options.fetchFn]
 * @param {object} [options.gridMap]
 * @param {number} [options.timeoutMs=15000]
 * @returns {Promise<{ ok: boolean, ingested: number, skipped: number, failed: number }>}
 */
export async function pollLatestMetOfficeRadar(dbInstance, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const lookbackSlots = options.lookbackSlots ?? 4;
  const fetchFn = options.fetchFn || globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 15000;

  let ingested = 0;
  let skipped = 0;
  let failed = 0;

  try {
    const gridMap = options.gridMap || loadRadarCatchmentGridMap();
    const existsStmt = dbInstance.prepare(
      'SELECT 1 FROM historical_radar_frames WHERE observed_at = ?'
    );

    // Start from -15 min (accounting for 6-10 min Met Office AWS upload lag)
    const baseFlooredMs = Math.floor(nowMs / 900000) * 900000;
    const candidateSlots = [];
    for (let i = 1; i <= lookbackSlots; i++) {
      candidateSlots.push(new Date(baseFlooredMs - i * 900000).toISOString());
    }
    // Ingest oldest-first so replay frames are chronologically ordered
    candidateSlots.reverse();

    for (const slotIso of candidateSlots) {
      if (existsStmt.get(slotIso)) {
        skipped++;
        continue;
      }

      const url = buildMetOfficeRadarUrl(slotIso);
      const maxH5Bytes = 10 * 1024 * 1024; // 10 MiB safety cap (real Met Office UK 1 km .h5 is ~1-3 MiB)
      try {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
        let arrBuf;
        try {
          const res = await fetchFn(url, controller ? { signal: controller.signal } : undefined);
          if (!res || !res.ok) {
            failed++;
            continue;
          }
          const contentLen = typeof res.headers?.get === 'function'
            ? Number(res.headers.get('content-length'))
            : NaN;
          if (Number.isFinite(contentLen) && contentLen > maxH5Bytes) {
            failed++;
            continue;
          }
          arrBuf = await res.arrayBuffer();
        } finally {
          if (timer) clearTimeout(timer);
        }

        if (!arrBuf || arrBuf.byteLength === 0 || arrBuf.byteLength > maxH5Bytes) {
          failed++;
          continue;
        }

        const slice = extractSomersetOdimH5Slice(
          Buffer.from(arrBuf),
          gridMap.bbox,
          gridMap.met_office_grid
        );
        if (!slice) {
          failed++;
          continue;
        }

        const aggregated = aggregateSomersetSliceToCatchments(slice, gridMap, slotIso);
        const result = ingestRadarFrame(dbInstance, aggregated);
        if (result.frameInserted || result.catchmentRowsInserted > 0) {
          ingested++;
        }
      } catch {
        failed++;
      }
    }

    pruneOldRadarFrames(dbInstance, nowMs);
    return { ok: true, ingested, skipped, failed };
  } catch {
    return { ok: false, ingested, skipped, failed: failed + 1 };
  }
}

/**
 * Builds the segregated `radar` payload block for `GET /api/rainfall` (Issue #74).
 * Returns `null` when no radar observations exist in SQLite yet (graceful offline fallback).
 *
 * @param {import('better-sqlite3').Database|null|undefined} dbInstance
 * @param {object} [options]
 * @param {number} [options.nowMs]
 * @param {string} [options.period='24h']
 * @param {number} [options.maxStaleMinutes=45]
 * @param {object} [options.gridMap]
 * @returns {object|null}
 */
export function getRadarTelemetrySnapshot(dbInstance, options = {}) {
  if (!dbInstance || typeof dbInstance.prepare !== 'function') return null;

  const nowMs = options.nowMs ?? Date.now();
  const maxStaleMinutes = options.maxStaleMinutes ?? DEFAULT_RADAR_STALE_MINUTES;
  const period = hydroEngine.normalizeRainfallPeriod(options.period);
  const periodCfg = hydroEngine.RAINFALL_PERIOD_CONFIG[period] || hydroEngine.RAINFALL_PERIOD_CONFIG['24h'];

  // Verify radar tables exist cleanly
  const hasTable = dbInstance.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='historical_radar_catchment'"
  ).get();
  if (!hasTable) return null;

  const latestRow = dbInstance.prepare(
    'SELECT MAX(observed_at) AS latest_ts, MIN(observed_at) AS earliest_ts FROM historical_radar_catchment'
  ).get();
  if (!latestRow || !latestRow.latest_ts) return null;

  const gridMap = options.gridMap || loadRadarCatchmentGridMap();
  const latestObservedAt = latestRow.latest_ts;
  const latestMs = Date.parse(latestObservedAt);
  const ageMinutes = Number.isFinite(latestMs)
    ? Math.max(0, Math.round((nowMs - latestMs) / 60000))
    : null;
  const isStale = ageMinutes === null || ageMinutes > maxStaleMinutes;

  // Latest frame rows per catchment
  const latestCatchmentRows = dbInstance.prepare(`
    SELECT * FROM historical_radar_catchment WHERE observed_at = ?
  `).all(latestObservedAt);
  const latestByZone = Object.fromEntries(latestCatchmentRows.map((r) => [r.catchment_id, r]));

  // ~60 min prior frame for 60m trend comparison
  const priorTargetStart = new Date(latestMs - 75 * 60000).toISOString();
  const priorTargetEnd = new Date(latestMs - 45 * 60000).toISOString();
  const priorRowMeta = dbInstance.prepare(`
    SELECT observed_at FROM historical_radar_catchment
    WHERE observed_at >= ? AND observed_at <= ?
    ORDER BY observed_at ASC LIMIT 1
  `).get(priorTargetStart, priorTargetEnd);
  const priorByZone = {};
  if (priorRowMeta && priorRowMeta.observed_at) {
    const priorRows = dbInstance.prepare(
      'SELECT * FROM historical_radar_catchment WHERE observed_at = ?'
    ).all(priorRowMeta.observed_at);
    for (const r of priorRows) priorByZone[r.catchment_id] = r;
  }

  // Period-bucketed time-series rows for Section 2 ("Rainfall Over Time")
  const lookbackHours = Math.max(periodCfg.window_hours, 24);
  const seriesSinceIso = new Date(nowMs - lookbackHours * 3600000).toISOString();
  const periodRows = dbInstance.prepare(`
    SELECT catchment_id, observed_at, wet_pct, mean_rate_mm_hr, peak_rate_mm_hr,
           dry_cells, light_cells, moderate_cells, heavy_cells, torrential_cells, valid_cells
    FROM historical_radar_catchment
    WHERE observed_at >= ?
    ORDER BY observed_at ASC
  `).all(seriesSinceIso);

  // 90-day daily aggregation for 7d/30d KPIs + 30d daily tiles + 90d weekly tiles
  const since90dIso = new Date(nowMs - 91 * 86400000).toISOString();
  const dailyAggRows = dbInstance.prepare(`
    SELECT
      catchment_id,
      substr(observed_at, 1, 10) AS day_utc,
      COUNT(*) AS frames,
      SUM(CASE WHEN wet_pct >= 10.0 THEN 0.25 ELSE 0.0 END) AS wet_hours,
      SUM(CASE WHEN wet_pct >= 50.0 THEN 0.25 ELSE 0.0 END) AS widespread_hours,
      SUM(mean_rate_mm_hr * 0.25) AS est_mm,
      MAX(peak_rate_mm_hr) AS peak_rate_mm_hr
    FROM historical_radar_catchment
    WHERE observed_at >= ?
    GROUP BY catchment_id, substr(observed_at, 1, 10)
    ORDER BY day_utc ASC
  `).all(since90dIso);

  const dailyByZoneAndDay = {};
  for (const zoneId of CANONICAL_ZONE_IDS) dailyByZoneAndDay[zoneId] = {};
  for (const r of dailyAggRows) {
    if (dailyByZoneAndDay[r.catchment_id]) {
      dailyByZoneAndDay[r.catchment_id][r.day_utc] = r;
    }
  }

  // Bucketed series helper (matches periodCfg.bucket_minutes: 15m for 24h, 60m for 72h, 180m for 7d)
  const bucketMs = Math.max(15, periodCfg.bucket_minutes) * 60000;
  const seriesByZone = {};
  for (const zoneId of CANONICAL_ZONE_IDS) seriesByZone[zoneId] = new Map();

  for (const r of periodRows) {
    const ms = Date.parse(r.observed_at);
    if (!Number.isFinite(ms)) continue;
    const bStart = Math.floor(ms / bucketMs) * bucketMs;
    const zoneMap = seriesByZone[r.catchment_id];
    if (!zoneMap) continue;
    let bucket = zoneMap.get(bStart);
    if (!bucket) {
      bucket = {
        timestamp: new Date(bStart).toISOString(),
        frames: 0,
        wet_pct_sum: 0,
        mean_rate_sum: 0,
        peak_rate_max: 0,
        tier_sums: [0, 0, 0, 0, 0],
        valid_sum: 0
      };
      zoneMap.set(bStart, bucket);
    }
    bucket.frames++;
    bucket.wet_pct_sum += r.wet_pct;
    bucket.mean_rate_sum += r.mean_rate_mm_hr;
    if (r.peak_rate_mm_hr > bucket.peak_rate_max) bucket.peak_rate_max = r.peak_rate_mm_hr;
    bucket.tier_sums[0] += r.dry_cells;
    bucket.tier_sums[1] += r.light_cells;
    bucket.tier_sums[2] += r.moderate_cells;
    bucket.tier_sums[3] += r.heavy_cells;
    bucket.tier_sums[4] += r.torrential_cells;
    bucket.valid_sum += r.valid_cells;
  }

  // Build 30-day date array (UTC) and 13-week array (90d view)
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
    weeks90d.push({
      week_start: days[0],
      week_end: days[6],
      days
    });
  }

  // Assemble per-catchment objects + basin totals
  const catchments = {};
  const history30d = {};
  const history90dWeekly = {};
  let basinValidCells = 0;
  let basinWetCells = 0;
  let basinPriorValidCells = 0;
  let basinPriorWetCells = 0;
  let basinPriorRateWeightedSum = 0;
  let basinPeakRate = 0;
  let basinRateWeightedSum = 0;
  const basinTiers = { dry: 0, light: 0, moderate: 0, heavy: 0, torrential: 0 };

  for (const zoneId of CANONICAL_ZONE_IDS) {
    const latest = latestByZone[zoneId];
    const prior = priorByZone[zoneId];
    const wetPct = latest ? latest.wet_pct : 0;
    const meanRate = latest ? latest.mean_rate_mm_hr : 0;
    const peakRate = latest ? latest.peak_rate_mm_hr : 0;
    const coverage = classifyRadarCoverage(wetPct);
    const trend60m = evaluateRadarTrend60m(
      wetPct,
      prior ? prior.wet_pct : null,
      meanRate,
      prior ? prior.mean_rate_mm_hr : 0
    );

    if (latest) {
      basinValidCells += latest.valid_cells;
      basinWetCells += latest.wet_cells;
      basinRateWeightedSum += latest.mean_rate_mm_hr * latest.valid_cells;
      if (latest.peak_rate_mm_hr > basinPeakRate) basinPeakRate = latest.peak_rate_mm_hr;
      basinTiers.dry += latest.dry_cells;
      basinTiers.light += latest.light_cells;
      basinTiers.moderate += latest.moderate_cells;
      basinTiers.heavy += latest.heavy_cells;
      basinTiers.torrential += latest.torrential_cells;
    }
    if (prior) {
      basinPriorValidCells += prior.valid_cells;
      basinPriorWetCells += prior.wet_cells;
      basinPriorRateWeightedSum += prior.mean_rate_mm_hr * prior.valid_cells;
    }

    // 30d & 7d metrics
    let estMm7d = 0;
    let estMm30d = 0;
    let wetHours7d = 0;
    let wetDays30d = 0;
    const zoneDays = dailyByZoneAndDay[zoneId];

    history30d[zoneId] = dates30d.map((day) => {
      const rec = zoneDays[day];
      const estMm = rec ? Number(rec.est_mm.toFixed(1)) : null;
      const wetHours = rec ? Number(rec.wet_hours.toFixed(1)) : 0;
      if (estMm !== null) {
        estMm30d += estMm;
        if (estMm >= 1.0) wetDays30d++;
        if (dates7dSet.has(day)) {
          estMm7d += estMm;
          wetHours7d += wetHours;
        }
      }
      return {
        date: day,
        est_mm: estMm,
        soak_tier: estMm === null ? null : classifyDailySoakTier(estMm),
        wet_hours: wetHours
      };
    });

    history90dWeekly[zoneId] = weeks90d.map((wk) => {
      let wkMm = 0;
      let hasAny = false;
      let wkWetDays = 0;
      for (const day of wk.days) {
        const rec = zoneDays[day];
        if (rec) {
          hasAny = true;
          wkMm += rec.est_mm;
          if (rec.est_mm >= 1.0) wkWetDays++;
        }
      }
      const roundedMm = hasAny ? Number(wkMm.toFixed(1)) : null;
      return {
        week_start: wk.week_start,
        week_end: wk.week_end,
        est_mm: roundedMm,
        soak_tier: roundedMm === null ? null : classifyWeeklySoakTier(roundedMm),
        wet_days: wkWetDays
      };
    });

    // Period series points
    const seriesPoints = Array.from(seriesByZone[zoneId].values()).map((b) => {
      const avgWet = Number((b.wet_pct_sum / b.frames).toFixed(1));
      const avgRate = Number((b.mean_rate_sum / b.frames).toFixed(2));
      const dominantTier = classifyRadarRateTierIndex(avgRate) ?? 0;
      const valid = Math.max(1, b.valid_sum);
      return {
        timestamp: b.timestamp,
        wet_pct: avgWet,
        mean_rate_mm_hr: avgRate,
        peak_rate_mm_hr: Number(b.peak_rate_max.toFixed(2)),
        dominant_tier: dominantTier,
        tier_pcts: [
          Number(((b.tier_sums[0] / valid) * 100).toFixed(1)),
          Number(((b.tier_sums[1] / valid) * 100).toFixed(1)),
          Number(((b.tier_sums[2] / valid) * 100).toFixed(1)),
          Number(((b.tier_sums[3] / valid) * 100).toFixed(1)),
          Number(((b.tier_sums[4] / valid) * 100).toFixed(1))
        ]
      };
    });

    const tierTotal = latest ? Math.max(1, latest.valid_cells) : 1;
    catchments[zoneId] = {
      id: zoneId,
      wet_pct: wetPct,
      coverage_code: coverage.code,
      coverage_label: coverage.label,
      trend_60m: trend60m,
      mean_rate_mm_hr: meanRate,
      peak_rate_mm_hr: peakRate,
      dominant_tier: classifyRadarRateTierIndex(peakRate > 0 ? Math.max(meanRate, peakRate * 0.5) : 0) ?? 0,
      tiers: latest ? {
        dry: latest.dry_cells,
        light: latest.light_cells,
        moderate: latest.moderate_cells,
        heavy: latest.heavy_cells,
        torrential: latest.torrential_cells
      } : { dry: 0, light: 0, moderate: 0, heavy: 0, torrential: 0 },
      tier_pcts: latest ? {
        dry: Number(((latest.dry_cells / tierTotal) * 100).toFixed(1)),
        light: Number(((latest.light_cells / tierTotal) * 100).toFixed(1)),
        moderate: Number(((latest.moderate_cells / tierTotal) * 100).toFixed(1)),
        heavy: Number(((latest.heavy_cells / tierTotal) * 100).toFixed(1)),
        torrential: Number(((latest.torrential_cells / tierTotal) * 100).toFixed(1))
      } : { dry: 100, light: 0, moderate: 0, heavy: 0, torrential: 0 },
      est_mm_7d: Number(estMm7d.toFixed(1)),
      est_mm_30d: Number(estMm30d.toFixed(1)),
      wet_hours_7d: Number(wetHours7d.toFixed(1)),
      wet_days_30d: wetDays30d,
      series: seriesPoints
    };
  }

  // Compact 1 km grid replay frames:
  // - replay_frames_24h: last 24h at native 15-min cadence (up to 96 frames) for backwards compatibility & 3h replay
  // - replay_frames: period-aware frames up to 7d (168h), downsampled to 1 representative frame per bucket when bucket_minutes > 15
  const replayWindowHours = Math.min(Math.max(24, periodCfg.window_hours || 24), 168);
  const sinceReplayIso = new Date(nowMs - replayWindowHours * 3600000).toISOString();
  const since24hMs = nowMs - 24 * 3600000;
  const rawFrameRows = dbInstance.prepare(`
    SELECT observed_at, grid_tiers, gauge_rates_json
    FROM historical_radar_frames
    WHERE observed_at >= ?
    ORDER BY observed_at ASC
    LIMIT 700
  `).all(sinceReplayIso);

  const parseFrameRow = (fr) => {
    let gaugeRates = {};
    try {
      gaugeRates = JSON.parse(fr.gauge_rates_json);
    } catch {
      gaugeRates = {};
    }
    return {
      observed_at: fr.observed_at,
      grid_tiers: fr.grid_tiers,
      gauge_rates: gaugeRates
    };
  };

  const countWetCellsInGridTiers = (gridTiers) => {
    if (typeof gridTiers !== 'string') return 0;
    let wet = 0;
    for (let i = 0; i < gridTiers.length; i++) {
      const ch = gridTiers[i];
      if (ch === '1' || ch === '2' || ch === '3' || ch === '4') wet++;
    }
    return wet;
  };

  const replayFrames24h = rawFrameRows
    .filter((fr) => Date.parse(fr.observed_at) >= since24hMs)
    .slice(-96)
    .map(parseFrameRow);

  let replayFrames = replayFrames24h;
  if (periodCfg.bucket_minutes > 15 && rawFrameRows.length > 0) {
    const frameBucketMs = periodCfg.bucket_minutes * 60000;
    const byBucket = new Map();
    for (const fr of rawFrameRows) {
      const ms = Date.parse(fr.observed_at);
      if (!Number.isFinite(ms)) continue;
      const bStart = Math.floor(ms / frameBucketMs) * frameBucketMs;
      const wetCount = countWetCellsInGridTiers(fr.grid_tiers);
      const existing = byBucket.get(bStart);
      if (!existing || wetCount > existing.wetCount) {
        byBucket.set(bStart, { fr, wetCount });
      }
    }
    replayFrames = Array.from(byBucket.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, entry]) => parseFrameRow(entry.fr));
  }

  const latestFrame = replayFrames24h.length > 0
    ? replayFrames24h[replayFrames24h.length - 1]
    : (replayFrames.length > 0 ? replayFrames[replayFrames.length - 1] : null);
  const basinWetPct = basinValidCells > 0
    ? Number(((basinWetCells / basinValidCells) * 100).toFixed(1))
    : 0.0;
  const basinMeanRate = basinValidCells > 0
    ? Number((basinRateWeightedSum / basinValidCells).toFixed(2))
    : 0.0;
  const basinPriorWetPct = basinPriorValidCells > 0
    ? Number(((basinPriorWetCells / basinPriorValidCells) * 100).toFixed(1))
    : null;
  const basinPriorMeanRate = basinPriorValidCells > 0
    ? Number((basinPriorRateWeightedSum / basinPriorValidCells).toFixed(2))
    : 0;
  const basinCoverage = classifyRadarCoverage(basinWetPct);
  const basinTrend60m = evaluateRadarTrend60m(
    basinWetPct,
    basinPriorWetPct,
    basinMeanRate,
    basinPriorMeanRate
  );

  return {
    status: isStale ? 'stale' : 'live',
    provenance: RADAR_PROVENANCE,
    latest_observed_at: latestObservedAt,
    earliest_observed_at: latestRow.earliest_ts,
    age_minutes: ageMinutes,
    is_stale: isStale,
    basin_summary: {
      wet_pct: basinWetPct,
      coverage_code: basinCoverage.code,
      coverage_label: basinCoverage.label,
      mean_rate_mm_hr: basinMeanRate,
      peak_rate_mm_hr: Number(basinPeakRate.toFixed(2)),
      trend_60m: basinTrend60m,
      tiers: basinTiers
    },
    grid_meta: {
      rows: gridMap.bbox.rows,
      cols: gridMap.bbox.cols,
      active_cell_count: gridMap.active_cell_count,
      zone_mask: gridMap.zone_mask,
      zone_mask_legend: gridMap.zone_mask_legend,
      landmarks: gridMap.landmarks,
      gauge_cells: gridMap.station_verification.map((s) => ({
        station_id: s.station_id,
        ea_label: s.ea_label,
        catchment: s.catchment,
        row: s.row,
        col: s.col
      }))
    },
    latest_frame: latestFrame,
    replay_frames_24h: replayFrames24h,
    replay_frames: replayFrames,
    catchments,
    history_30d: history30d,
    history_90d_weekly: history90dWeekly,
    // Reserved seam for future Met Office nowcast/forecast integration (not implemented yet)
    forecast: null
  };
}
