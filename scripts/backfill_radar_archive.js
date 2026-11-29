#!/usr/bin/env node
/**
 * Resumable UK Met Office 1 km Radar Archive Backfill (CC BY-SA 4.0)
 *
 * Streams historical 15-minute ODIM_H5 v2.2 composites directly from anonymous
 * AWS Open Data (`s3://met-office-radar-obs-data/`), slices Somerset's 43x70
 * OSGB36 bounding box in memory (never writing raw `.h5` files to disk), and
 * persists catchment summaries into `historical_radar_catchment` plus the latest
 * 48h of compact 1 km grid replay frames into `historical_radar_frames`.
 *
 * Usage:
 *   node scripts/backfill_radar_archive.js --days=30
 *   node scripts/backfill_radar_archive.js --days=1 --concurrency=8
 *   DB_PATH=/data/telemetry.db node scripts/backfill_radar_archive.js --days=30
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/js/db_migrations.js';
import { extractSomersetOdimH5Slice } from '../src/js/api/odim_h5_reader.js';
import {
  loadRadarCatchmentGridMap,
  buildMetOfficeRadarUrl,
  aggregateSomersetSliceToCatchments,
  ingestRadarFrame,
  pruneOldRadarFrames,
  DEFAULT_RADAR_FRAME_RETENTION_HOURS
} from '../src/js/api/radar_ingest.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_DB_PATH = process.env.DB_PATH || path.resolve(__dirname, '../telemetry.db');
const MAX_H5_BYTES = 10 * 1024 * 1024;

export function parseRadarBackfillArgs(argv) {
  const opts = {
    dbPath: DEFAULT_DB_PATH,
    days: 30,
    concurrency: 6,
    timeoutMs: 15000,
    force: false
  };
  for (const arg of argv) {
    if (arg.startsWith('--db=')) opts.dbPath = arg.slice(5);
    else if (arg.startsWith('--days=')) opts.days = Math.max(1, Math.min(90, Number(arg.slice(7)) || 30));
    else if (arg.startsWith('--concurrency=')) opts.concurrency = Math.max(1, Math.min(12, Number(arg.slice(14)) || 6));
    else if (arg.startsWith('--timeout-ms=')) opts.timeoutMs = Math.max(2000, Number(arg.slice(13)) || 15000);
    else if (arg === '--force') opts.force = true;
  }
  return opts;
}

/**
 * Generates chronologically ascending 15-minute UTC ISO timestamps from
 * `nowMs - days` up to `nowMs - 15m` (accounting for AWS upload lag).
 *
 * @param {number} nowMs
 * @param {number} days
 * @returns {string[]}
 */
export function buildRadarSlotList(nowMs, days) {
  const endFlooredMs = Math.floor(nowMs / 900000) * 900000 - 900000;
  const startFlooredMs = endFlooredMs - Math.floor(days * 96 - 1) * 900000;
  const slots = [];
  for (let ms = startFlooredMs; ms <= endFlooredMs; ms += 900000) {
    slots.push(new Date(ms).toISOString());
  }
  return slots;
}

/**
 * Executes resumable radar backfill into `dbInstance`.
 *
 * @param {import('better-sqlite3').Database} dbInstance
 * @param {object} [options]
 * @returns {Promise<{ totalSlots: number, skipped: number, ingested: number, failed: number }>}
 */
export async function runRadarBackfill(dbInstance, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const days = options.days ?? 30;
  const concurrency = options.concurrency ?? 6;
  const timeoutMs = options.timeoutMs ?? 15000;
  const force = Boolean(options.force);
  const fetchFn = options.fetchFn || globalThis.fetch;
  const gridMap = options.gridMap || loadRadarCatchmentGridMap();
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

  const allSlots = buildRadarSlotList(nowMs, days);
  const frameRetentionCutoffMs = nowMs - DEFAULT_RADAR_FRAME_RETENTION_HOURS * 3600000;

  // Query already-present timestamps once for fast O(1) resume skipping
  const existingSet = new Set();
  if (!force) {
    const existingRows = dbInstance.prepare(
      'SELECT DISTINCT observed_at FROM historical_radar_catchment WHERE observed_at >= ?'
    ).all(allSlots[0]);
    for (const r of existingRows) existingSet.add(r.observed_at);
  }

  const pendingSlots = allSlots.filter((ts) => !existingSet.has(ts));
  const skipped = allSlots.length - pendingSlots.length;
  let ingested = 0;
  let failed = 0;
  let processed = 0;
  let cursor = 0;

  const insertCatchmentOnly = dbInstance.prepare(`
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

  const persistCatchmentsOnly = dbInstance.transaction((catchments) => {
    let count = 0;
    for (const row of Object.values(catchments)) {
      if (insertCatchmentOnly.run(row).changes > 0) count++;
    }
    return count;
  });

  async function worker() {
    while (cursor < pendingSlots.length) {
      const slotIso = pendingSlots[cursor++];
      const url = buildMetOfficeRadarUrl(slotIso);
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
          if (Number.isFinite(contentLen) && contentLen > MAX_H5_BYTES) {
            failed++;
            continue;
          }
          arrBuf = await res.arrayBuffer();
        } finally {
          if (timer) clearTimeout(timer);
        }

        if (!arrBuf || arrBuf.byteLength === 0 || arrBuf.byteLength > MAX_H5_BYTES) {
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
        const slotMs = Date.parse(slotIso);
        if (slotMs >= frameRetentionCutoffMs) {
          // Within latest 48h: store both catchment summaries AND 1 km replay frame
          ingestRadarFrame(dbInstance, aggregated);
        } else {
          // Older than 48h: store lightweight catchment summaries only
          persistCatchmentsOnly(aggregated.catchments);
        }
        ingested++;
      } catch {
        failed++;
      } finally {
        processed++;
        if (onProgress && (processed % 48 === 0 || processed === pendingSlots.length)) {
          onProgress({ processed, pending: pendingSlots.length, ingested, failed, skipped });
        }
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, pendingSlots.length)) }, () => worker());
  await Promise.all(workers);

  pruneOldRadarFrames(dbInstance, nowMs);

  return {
    totalSlots: allSlots.length,
    skipped,
    ingested,
    failed
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const opts = parseRadarBackfillArgs(process.argv.slice(2));
  console.log(`[Radar Backfill] Target DB: ${opts.dbPath} | Window: ${opts.days}d | Concurrency: ${opts.concurrency}`);
  const db = new Database(opts.dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  runMigrations(db);

  const startedAt = Date.now();
  const result = await runRadarBackfill(db, {
    ...opts,
    onProgress: ({ processed, pending, ingested, failed }) => {
      const pct = pending > 0 ? Math.round((processed / pending) * 100) : 100;
      console.log(`[Radar Backfill] ${pct}% (${processed}/${pending}) — ingested: ${ingested}, failed/missing: ${failed}`);
    }
  });
  db.close();

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(
    `[Radar Backfill] Complete in ${elapsedSec}s — total slots: ${result.totalSlots}, ` +
    `skipped (already present): ${result.skipped}, ingested: ${result.ingested}, missing/failed: ${result.failed}`
  );
}
