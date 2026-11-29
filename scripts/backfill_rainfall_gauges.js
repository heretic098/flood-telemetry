#!/usr/bin/env node
/**
 * Resumable Environment Agency 14-Gauge Rainfall Archive Backfill (OGL v3.0)
 *
 * Fetches historical 15-minute tipping-bucket raingauge readings for all 14
 * Somerset stations in `RAINGAUGE_REGISTRY` from the EA Flood Monitoring API
 * in clean 10-day chunks, sanitizes via `filterCleanRainfallItems`, and writes
 * idempotently into `historical_rainfall` (`INSERT OR IGNORE`).
 *
 * Usage:
 *   node scripts/backfill_rainfall_gauges.js --days=30
 *   DB_PATH=/data/telemetry.db node scripts/backfill_rainfall_gauges.js --days=30
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/js/db_migrations.js';
import {
  getRainfallMeasureIds,
  fetchAndIngestRainfallMeasure
} from '../src/js/api/rainfall_ingest.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_DB_PATH = process.env.DB_PATH || path.resolve(__dirname, '../telemetry.db');

export function parseGaugeBackfillArgs(argv) {
  const opts = {
    dbPath: DEFAULT_DB_PATH,
    days: 30,
    chunkDays: 10
  };
  for (const arg of argv) {
    if (arg.startsWith('--db=')) opts.dbPath = arg.slice(5);
    else if (arg.startsWith('--days=')) opts.days = Math.max(1, Math.min(90, Number(arg.slice(7)) || 30));
    else if (arg.startsWith('--chunk-days=')) opts.chunkDays = Math.max(1, Math.min(28, Number(arg.slice(13)) || 10));
  }
  return opts;
}

/**
 * Builds chronological `[startDate, endDate]` ISO date chunks covering `days` back from `nowMs`.
 *
 * @param {number} nowMs
 * @param {number} days
 * @param {number} [chunkDays=10]
 * @returns {Array<{ startdate: string, enddate: string }>}
 */
export function buildDateChunks(nowMs, days, chunkDays = 10) {
  const todayUtcMs = Date.UTC(
    new Date(nowMs).getUTCFullYear(),
    new Date(nowMs).getUTCMonth(),
    new Date(nowMs).getUTCDate()
  );
  const startUtcMs = todayUtcMs - (days - 1) * 86400000;
  const chunks = [];
  for (let ms = startUtcMs; ms <= todayUtcMs; ms += chunkDays * 86400000) {
    const endMs = Math.min(todayUtcMs, ms + (chunkDays - 1) * 86400000);
    chunks.push({
      startdate: new Date(ms).toISOString().slice(0, 10),
      enddate: new Date(endMs).toISOString().slice(0, 10)
    });
  }
  return chunks;
}

/**
 * Backfills all configured EA rainfall measures into `historical_rainfall`.
 *
 * @param {import('better-sqlite3').Database} dbInstance
 * @param {object} [options]
 * @returns {Promise<{ measures: number, chunks: number, inserted: number, failed: number }>}
 */
export async function runGaugeBackfill(dbInstance, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const days = options.days ?? 30;
  const chunkDays = options.chunkDays ?? 10;
  const fetchFn = options.fetchFn || globalThis.fetch;
  const measureIds = options.measureIds || getRainfallMeasureIds();
  const chunks = buildDateChunks(nowMs, days, chunkDays);

  let inserted = 0;
  let failed = 0;

  for (const measureId of measureIds) {
    for (const chunk of chunks) {
      const url =
        `https://environment.data.gov.uk/flood-monitoring/id/measures/${encodeURIComponent(measureId)}/readings` +
        `?startdate=${chunk.startdate}&enddate=${chunk.enddate}&_sorted&_limit=3000`;
      const res = await fetchAndIngestRainfallMeasure(
        dbInstance,
        measureId,
        url,
        fetchFn,
        '[Gauge Backfill]'
      );
      if (res.ok) inserted += res.inserted;
      else failed++;
    }
  }

  return {
    measures: measureIds.length,
    chunks: chunks.length,
    inserted,
    failed
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const opts = parseGaugeBackfillArgs(process.argv.slice(2));
  console.log(`[Gauge Backfill] Target DB: ${opts.dbPath} | Window: ${opts.days}d (${opts.chunkDays}d chunks)`);
  const db = new Database(opts.dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  runMigrations(db);

  const startedAt = Date.now();
  const result = await runGaugeBackfill(db, opts);
  db.close();

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(
    `[Gauge Backfill] Complete in ${elapsedSec}s — ${result.measures} gauges × ${result.chunks} chunks, ` +
    `inserted: ${result.inserted} new readings, failed chunks: ${result.failed}`
  );
}
