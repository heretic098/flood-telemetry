#!/usr/bin/env node
/**
 * Resumable Environment Agency Multi-Day Tidal & KSD Telemetry Backfill (OGL v3.0)
 *
 * Default mode backfills Ilfracombe coastal tide gauge (`E72439-level-tidal_level-Mean-15_min-mAOD`).
 * With `--all-tidal`, backfills all 8 gauges required by the v2.9.0 Tidal Intelligence engine:
 *   E72439, 52106, E9094, E9531, 52163, 52124, 52127, 52118.
 *
 * Features:
 * - Resumable per-UTC-day gap scan (`> 30 min` interior gaps or missing tail/head) against `historical_telemetry`.
 * - Polite 150ms request pacing, `User-Agent: somerset-flood-telemetry/2.9`, exponential backoff on 429/5xx.
 * - Strict EA payload schema validation (`validateEAIngestPayload`).
 * - Coastal bounds filtering `[-8.0, 7.5]` mAOD for `E72439` and `52106` (drops OOB, never clamps).
 * - Flatline exclusion (`>= 12` consecutive zero-variance readings for tidal gauges, `>= 48` for inland)
 *   while retaining legitimate `<= 7`-reading low-water sill runs.
 * - Idempotent upsert into `historical_telemetry` and refresh of `telemetry` (`readings_json`, newest 2688 items).
 *
 * Usage:
 *   node scripts/backfill_ilfracombe.js
 *   node scripts/backfill_ilfracombe.js --all-tidal --days=90
 *   node scripts/backfill_ilfracombe.js --measure=E72439 --since=2026-11-01 --until=2026-11-30
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/js/db_migrations.js';
import {
  STATION_REGISTRY,
  COASTAL_GAUGE_BOUNDS,
  DEFAULT_MIN_FLATLINE_READINGS,
  TIDAL_MIN_FLATLINE_READINGS,
  isTidalStationOrMeasure,
  sanitizeStageValue,
  computeBatchStageRates
} from '../src/js/hydro_engine.js';
import { validateEAIngestPayload } from '../src/js/contracts/ea_telemetry_schema.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_DB_PATH = process.env.DB_PATH || path.resolve(__dirname, '../telemetry.db');

const DAY_MS = 86400000;
const STEP_15M_MS = 15 * 60000;
const GAP_THRESHOLD_MS = 30 * 60000;

export const DEFAULT_ILFRACOMBE_MEASURE = 'E72439-level-tidal_level-Mean-15_min-mAOD';
export const ALL_TIDAL_MEASURES = Object.freeze([
  'E72439-level-tidal_level-Mean-15_min-mAOD',
  '52106-level-tidal_level-i-15_min-mAOD',
  'E9094-level-stage-i-15_min-mAOD',
  'E9531-level-stage-i-15_min-mAOD',
  '52163-level-tidal_level-i-15_min-mAOD',
  '52124-level-tidal_level-i-15_min-mAOD',
  '52127-level-stage-i-15_min-mAOD',
  '52118-level-stage-i-15_min-mAOD'
]);

const KNOWN_MEASURE_BY_STATION = Object.freeze({
  E72439: 'E72439-level-tidal_level-Mean-15_min-mAOD',
  '52106': '52106-level-tidal_level-i-15_min-mAOD'
});

function sleep(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function resolveMeasureId(input) {
  const trimmed = String(input || '').trim();
  if (!trimmed) return null;
  if (KNOWN_MEASURE_BY_STATION[trimmed]) return KNOWN_MEASURE_BY_STATION[trimmed];
  if (STATION_REGISTRY[trimmed]?.measure_id) return STATION_REGISTRY[trimmed].measure_id;
  return trimmed;
}

export function parseBackfillArgs(argv) {
  const opts = {
    dbPath: process.env.DB_PATH || DEFAULT_DB_PATH,
    days: 90,
    since: null,
    until: null,
    measures: [],
    allTidal: false,
    dryRun: false,
    minCoverage: 90,
    delayMs: 150
  };

  for (const arg of argv) {
    if (arg.startsWith('--db=')) {
      opts.dbPath = arg.slice(5);
    } else if (arg.startsWith('--days=')) {
      const n = Number(arg.slice(7));
      if (Number.isFinite(n) && n >= 1) opts.days = Math.floor(n);
    } else if (arg.startsWith('--since=')) {
      opts.since = arg.slice(8).trim() || null;
    } else if (arg.startsWith('--until=')) {
      opts.until = arg.slice(8).trim() || null;
    } else if (arg.startsWith('--measure=')) {
      const parts = arg.slice(10).split(',').map((s) => s.trim()).filter(Boolean);
      opts.measures.push(...parts);
    } else if (arg === '--all-tidal') {
      opts.allTidal = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg.startsWith('--min-coverage=')) {
      const n = Number(arg.slice(15));
      if (Number.isFinite(n)) opts.minCoverage = Math.max(0, Math.min(100, n));
    } else if (arg.startsWith('--delay-ms=')) {
      const n = Number(arg.slice(11));
      if (Number.isFinite(n) && n >= 0) opts.delayMs = n;
    }
  }

  return opts;
}

export function resolveTargetMeasures(opts = {}) {
  if (Array.isArray(opts.measures) && opts.measures.length > 0) {
    const resolved = [];
    for (const raw of opts.measures) {
      const id = resolveMeasureId(raw);
      if (id && !resolved.includes(id)) resolved.push(id);
    }
    return resolved.length > 0 ? resolved : [DEFAULT_ILFRACOMBE_MEASURE];
  }
  if (opts.allTidal) {
    return [...ALL_TIDAL_MEASURES];
  }
  return [DEFAULT_ILFRACOMBE_MEASURE];
}

function parseUtcDayMs(dayStr) {
  if (typeof dayStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dayStr)) {
    throw new Error(`Invalid YYYY-MM-DD date: ${dayStr}`);
  }
  const ms = Date.parse(`${dayStr}T00:00:00Z`);
  if (!Number.isFinite(ms)) {
    throw new Error(`Unparseable date: ${dayStr}`);
  }
  return ms;
}

export function buildUtcDays({ days = 90, since = null, until = null, nowMs = Date.now() } = {}) {
  const todayUtcMs = Date.UTC(
    new Date(nowMs).getUTCFullYear(),
    new Date(nowMs).getUTCMonth(),
    new Date(nowMs).getUTCDate()
  );

  const untilMs = until ? parseUtcDayMs(until) : todayUtcMs;
  const clampedDays = Math.max(1, Math.floor(Number(days) || 90));
  const sinceMs = since ? parseUtcDayMs(since) : untilMs - (clampedDays - 1) * DAY_MS;

  if (sinceMs > untilMs) {
    throw new Error(`Invalid date window: since (${new Date(sinceMs).toISOString().slice(0, 10)}) > until (${new Date(untilMs).toISOString().slice(0, 10)})`);
  }

  const out = [];
  for (let ms = sinceMs; ms <= untilMs; ms += DAY_MS) {
    out.push(new Date(ms).toISOString().slice(0, 10));
  }
  return out;
}

/**
 * Scans `historical_telemetry` for `[daysList[0], daysList[last]]` and returns
 * the subset of UTC days (`YYYY-MM-DD`) that have missing data, missing tail,
 * or interior gaps `> 30 min`.
 */
export function findMissingOrGappedDays(dbInstance, measureId, daysList, nowMs = Date.now()) {
  if (!Array.isArray(daysList) || daysList.length === 0) return [];
  const sinceIso = `${daysList[0]}T00:00:00Z`;
  const untilEndIso = `${daysList[daysList.length - 1]}T23:59:59.999Z`;

  const rows = dbInstance.prepare(`
    SELECT date_time
    FROM historical_telemetry
    WHERE measure_id = ?
      AND date_time >= ?
      AND date_time <= ?
    ORDER BY date_time ASC
  `).all(measureId, sinceIso, untilEndIso);

  const byDay = new Map();
  const allTs = [];
  for (const r of rows) {
    const ms = Date.parse(r.date_time);
    if (!Number.isFinite(ms)) continue;
    allTs.push(ms);
    const dayStr = new Date(ms).toISOString().slice(0, 10);
    let arr = byDay.get(dayStr);
    if (!arr) {
      arr = [];
      byDay.set(dayStr, arr);
    }
    arr.push(ms);
  }

  const lastDayStr = daysList[daysList.length - 1];
  const daysToFetch = [];

  for (const dayStr of daysList) {
    const dayStartMs = Date.parse(`${dayStr}T00:00:00Z`);
    const dayEndMs = dayStartMs + DAY_MS;
    const pts = byDay.get(dayStr);

    if (!pts || pts.length === 0) {
      daysToFetch.push(dayStr);
      continue;
    }

    // Check head gap inside the day
    if (pts[0] - dayStartMs > GAP_THRESHOLD_MS) {
      daysToFetch.push(dayStr);
      continue;
    }

    // Check interior gaps > 30 min inside the day
    let hasInteriorGap = false;
    for (let i = 1; i < pts.length; i++) {
      if (pts[i] - pts[i - 1] > GAP_THRESHOLD_MS) {
        hasInteriorGap = true;
        break;
      }
    }
    if (hasInteriorGap) {
      daysToFetch.push(dayStr);
      continue;
    }

    // Check tail gap against day end (or nowMs for the trailing UTC day)
    const effectiveEndMs = dayStr === lastDayStr ? Math.min(nowMs, dayEndMs) : dayEndMs;
    if (effectiveEndMs - pts[pts.length - 1] > GAP_THRESHOLD_MS) {
      daysToFetch.push(dayStr);
    }
  }

  return daysToFetch;
}

/**
 * Excludes zero-variance flatline runs (`< 0.001 m` span over adjacent readings `<= 30 min` apart):
 * `>= 12` consecutive readings for macro-tidal gauges, `>= 48` for inland gauges.
 * Legitimate `<= 7`-reading low-water sill runs are retained.
 */
export function filterOutFlatlines(sortedAscReadings, isTidal) {
  const minRun = isTidal ? TIDAL_MIN_FLATLINE_READINGS : DEFAULT_MIN_FLATLINE_READINGS;
  const excludedIndices = new Set();
  let flatlineRuns = 0;
  let flatlineDropped = 0;

  let i = 0;
  while (i < sortedAscReadings.length) {
    let j = i + 1;
    let minV = sortedAscReadings[i].value;
    let maxV = sortedAscReadings[i].value;

    while (
      j < sortedAscReadings.length &&
      sortedAscReadings[j].ms - sortedAscReadings[j - 1].ms <= GAP_THRESHOLD_MS
    ) {
      const v = sortedAscReadings[j].value;
      const nMin = v < minV ? v : minV;
      const nMax = v > maxV ? v : maxV;
      if (nMax - nMin < 0.001) {
        minV = nMin;
        maxV = nMax;
        j++;
      } else {
        break;
      }
    }

    const runLen = j - i;
    if (runLen >= minRun) {
      flatlineRuns++;
      flatlineDropped += runLen;
      for (let k = i; k < j; k++) {
        excludedIndices.add(k);
      }
      i = j;
    } else {
      i++;
    }
  }

  const clean = [];
  for (let idx = 0; idx < sortedAscReadings.length; idx++) {
    if (!excludedIndices.has(idx)) {
      clean.push(sortedAscReadings[idx]);
    }
  }

  return { clean, flatlineRuns, flatlineDropped };
}

function isWithinStationBounds(measureId, value) {
  const stationId = measureId.split('-')[0];
  const coastalBounds = COASTAL_GAUGE_BOUNDS[stationId];
  if (coastalBounds) {
    return (
      typeof value === 'number' &&
      Number.isFinite(value) &&
      value >= coastalBounds.min &&
      value <= coastalBounds.max
    );
  }
  return sanitizeStageValue(value) !== null;
}

async function fetchDayWithBackoff(url, fetchFn, { maxRetries = 3, backoffMs = 500 } = {}) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetchFn(url, {
        headers: {
          'User-Agent': 'somerset-flood-telemetry/2.9',
          Accept: 'application/json'
        },
        signal: AbortSignal.timeout(15000)
      });
      if (res && (res.status === 429 || (res.status >= 500 && res.status < 600))) {
        if (attempt < maxRetries) {
          await sleep(backoffMs * (2 ** attempt));
          continue;
        }
      }
      return res;
    } catch (err) {
      if (attempt < maxRetries) {
        await sleep(backoffMs * (2 ** attempt));
        continue;
      }
      throw err;
    }
  }
  return null;
}

function countInteriorGaps(dbInstance, measureId, sinceIso, untilEndIso) {
  const rows = dbInstance.prepare(`
    SELECT date_time
    FROM historical_telemetry
    WHERE measure_id = ?
      AND date_time >= ?
      AND date_time <= ?
    ORDER BY date_time ASC
  `).all(measureId, sinceIso, untilEndIso);

  let gaps = 0;
  let prevMs = null;
  const timestamps = [];
  for (const r of rows) {
    const ms = Date.parse(r.date_time);
    if (!Number.isFinite(ms)) continue;
    timestamps.push(ms);
    if (prevMs !== null && ms - prevMs > GAP_THRESHOLD_MS) {
      gaps++;
    }
    prevMs = ms;
  }
  return { count: timestamps.length, interiorGapsRemaining: gaps };
}

/**
 * Executes the resumable backfill for one or more EA measures.
 *
 * @param {import('better-sqlite3').Database} dbInstance
 * @param {object} [options]
 * @returns {Promise<object>}
 */
export async function runBackfill(dbInstance, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const fetchFn = options.fetchFn || globalThis.fetch;
  const delayMs = options.delayMs ?? 150;
  const backoffMs = options.backoffMs ?? 500;
  const maxRetries = options.maxRetries ?? 3;
  const dryRun = Boolean(options.dryRun);
  const minCoverage = options.minCoverage ?? 90;
  const logger = options.logger ?? console;

  const targetMeasures = resolveTargetMeasures(options);
  const daysList = buildUtcDays({
    days: options.days ?? 90,
    since: options.since ?? null,
    until: options.until ?? null,
    nowMs
  });

  const sinceIso = `${daysList[0]}T00:00:00Z`;
  const untilEndIso = `${daysList[daysList.length - 1]}T23:59:59.999Z`;
  const winStartMs = Date.parse(sinceIso);
  const winEndMs = Math.min(nowMs, Date.parse(`${daysList[daysList.length - 1]}T23:45:00Z`));
  const expectedSlots = winEndMs >= winStartMs
    ? Math.max(1, Math.floor((winEndMs - winStartMs) / STEP_15M_MS) + 1)
    : daysList.length * 96;

  const upsertHistStmt = dbInstance.prepare(`
    INSERT INTO historical_telemetry (measure_id, date_time, value, delta_15m_m, rate_1h_m_per_hr, rate_3h_m_per_hr)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(measure_id, date_time) DO UPDATE SET
      value = excluded.value,
      delta_15m_m = COALESCE(excluded.delta_15m_m, historical_telemetry.delta_15m_m),
      rate_1h_m_per_hr = COALESCE(excluded.rate_1h_m_per_hr, historical_telemetry.rate_1h_m_per_hr),
      rate_3h_m_per_hr = COALESCE(excluded.rate_3h_m_per_hr, historical_telemetry.rate_3h_m_per_hr)
    WHERE historical_telemetry.value IS NOT excluded.value
  `);

  const selectNewestStmt = dbInstance.prepare(`
    SELECT date_time, value
    FROM historical_telemetry
    WHERE measure_id = ?
    ORDER BY date_time DESC
    LIMIT 2688
  `);

  const upsertTelemetryStmt = dbInstance.prepare(`
    INSERT OR REPLACE INTO telemetry (measure_id, readings_json, updated_at)
    VALUES (?, ?, datetime('now'))
  `);

  const hasTelemetryStmt = dbInstance.prepare(
    'SELECT 1 AS present FROM telemetry WHERE measure_id = ?'
  );

  const insertTx = dbInstance.transaction((measureId, enrichedItems) => {
    let inserted = 0;
    for (const item of enrichedItems) {
      const info = upsertHistStmt.run(
        measureId,
        item.dateTime,
        item.value,
        item.delta_15m_m ?? null,
        item.rate_1h_m_per_hr ?? null,
        item.rate_3h_m_per_hr ?? null
      );
      if (info.changes > 0) inserted++;
    }
    return inserted;
  });

  const perMeasure = [];
  let requestCounter = 0;

  for (const measureId of targetMeasures) {
    const daysToFetch = findMissingOrGappedDays(dbInstance, measureId, daysList, nowMs);
    const isTidal = isTidalStationOrMeasure(measureId);

    let fetched = 0;
    let oobDropped = 0;
    let failedDays = 0;
    const boundedByMs = new Map();

    if (!dryRun) {
      for (const dayStr of daysToFetch) {
        if (requestCounter > 0 && delayMs > 0) {
          await sleep(delayMs);
        }
        requestCounter++;

        const url =
          `https://environment.data.gov.uk/flood-monitoring/id/measures/${encodeURIComponent(measureId)}/readings` +
          `?startdate=${dayStr}&enddate=${dayStr}&_sorted&_limit=500`;

        try {
          const res = await fetchDayWithBackoff(url, fetchFn, { maxRetries, backoffMs });
          if (!res || !res.ok) {
            failedDays++;
            logger.warn?.(`[Backfill Warning] HTTP ${res ? res.status : 'unknown'} for ${measureId} (${dayStr})`);
            continue;
          }

          const data = await res.json();
          if (!data || typeof data !== 'object' || !Array.isArray(data.items)) {
            failedDays++;
            logger.warn?.(`[Backfill Warning] Invalid JSON envelope for ${measureId} (${dayStr})`);
            continue;
          }

          fetched += data.items.length;
          const validation = validateEAIngestPayload(data, measureId);
          oobDropped += validation.rejectedCount;

          if (!validation.valid && validation.cleanItems.length === 0 && data.items.length > 0) {
            continue;
          }

          for (const item of validation.cleanItems) {
            if (!isWithinStationBounds(measureId, item.value)) {
              oobDropped++;
              continue;
            }
            const ms = Date.parse(item.dateTime);
            if (!Number.isFinite(ms)) {
              oobDropped++;
              continue;
            }
            boundedByMs.set(ms, {
              ms,
              dateTime: item.dateTime,
              value: item.value
            });
          }
        } catch (err) {
          failedDays++;
          logger.warn?.(`[Backfill Warning] Fetch error for ${measureId} (${dayStr}): ${err.message}`);
        }
      }
    }

    const sortedCandidates = [...boundedByMs.values()].sort((a, b) => a.ms - b.ms);
    const { clean, flatlineRuns, flatlineDropped } = filterOutFlatlines(sortedCandidates, isTidal);

    let inserted = 0;
    if (!dryRun && clean.length > 0) {
      const enriched = computeBatchStageRates(
        clean.map((r) => ({ dateTime: r.dateTime, value: r.value }))
      );
      inserted = insertTx(measureId, enriched);
    }

    if (!dryRun && (inserted > 0 || !hasTelemetryStmt.get(measureId))) {
      const latestRows = selectNewestStmt.all(measureId);
      if (latestRows.length > 0) {
        const readingsJson = latestRows.map((r) => ({
          measure_id: measureId,
          dateTime: r.date_time,
          value: r.value
        }));
        upsertTelemetryStmt.run(measureId, JSON.stringify(readingsJson));
      }
    }

    const statsAfter = countInteriorGaps(dbInstance, measureId, sinceIso, untilEndIso);
    const coveragePct = Math.min(100, Number(((statsAfter.count / expectedSlots) * 100).toFixed(1)));

    perMeasure.push({
      measureId,
      daysPlanned: daysToFetch.length,
      daysFetched: dryRun ? 0 : daysToFetch.length - failedDays,
      failedDays,
      fetched,
      inserted,
      oobDropped,
      flatlineRuns,
      flatlineDropped,
      storedRows: statsAfter.count,
      expectedSlots,
      interiorGapsRemaining: statsAfter.interiorGapsRemaining,
      coveragePct
    });
  }

  const totals = perMeasure.reduce(
    (acc, m) => {
      acc.daysPlanned += m.daysPlanned;
      acc.daysFetched += m.daysFetched;
      acc.failedDays += m.failedDays;
      acc.fetched += m.fetched;
      acc.inserted += m.inserted;
      acc.oobDropped += m.oobDropped;
      acc.flatlineRuns += m.flatlineRuns;
      acc.flatlineDropped += m.flatlineDropped;
      acc.storedRows += m.storedRows;
      acc.expectedSlots += m.expectedSlots;
      acc.interiorGapsRemaining += m.interiorGapsRemaining;
      return acc;
    },
    {
      daysPlanned: 0,
      daysFetched: 0,
      failedDays: 0,
      fetched: 0,
      inserted: 0,
      oobDropped: 0,
      flatlineRuns: 0,
      flatlineDropped: 0,
      storedRows: 0,
      expectedSlots: 0,
      interiorGapsRemaining: 0
    }
  );

  const overallCoveragePct = totals.expectedSlots > 0
    ? Math.min(100, Number(((totals.storedRows / totals.expectedSlots) * 100).toFixed(1)))
    : 0;
  const minMeasureCoveragePct = perMeasure.length > 0
    ? Math.min(...perMeasure.map((m) => m.coveragePct))
    : 0;
  const passedCoverage = dryRun || (overallCoveragePct >= minCoverage && minMeasureCoveragePct >= minCoverage);

  return {
    dryRun,
    since: daysList[0],
    until: daysList[daysList.length - 1],
    days: daysList.length,
    minCoverage,
    coveragePct: overallCoveragePct,
    minMeasureCoveragePct,
    passedCoverage,
    perMeasure,
    ...totals
  };
}

function isCliExecution() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
}

if (isCliExecution()) {
  const opts = parseBackfillArgs(process.argv.slice(2));
  const db = new Database(opts.dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  runMigrations(db);

  const summary = await runBackfill(db, opts);
  db.close();

  console.log(
    `[Tidal Backfill] ${summary.since} .. ${summary.until} (${summary.days}d)` +
    `${summary.dryRun ? ' [DRY RUN]' : ''}`
  );
  for (const m of summary.perMeasure) {
    console.log(
      `  - ${m.measureId}: planned=${m.daysPlanned}d fetched=${m.fetched} inserted=${m.inserted} ` +
      `oobDropped=${m.oobDropped} flatlineRuns=${m.flatlineRuns} gaps=${m.interiorGapsRemaining} ` +
      `coverage=${m.coveragePct}%`
    );
  }
  console.log(
    `[Tidal Backfill Summary] fetched=${summary.fetched} inserted=${summary.inserted} ` +
    `oobDropped=${summary.oobDropped} flatlineRuns=${summary.flatlineRuns} ` +
    `interiorGapsRemaining=${summary.interiorGapsRemaining} coveragePct=${summary.coveragePct}% ` +
    `(minCoverage=${summary.minCoverage}%)`
  );

  if (!summary.passedCoverage) {
    process.exitCode = 1;
  }
}
