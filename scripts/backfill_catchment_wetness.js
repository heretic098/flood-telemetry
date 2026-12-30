#!/usr/bin/env node
/**
 * Resumable Backfill CLI for Somerset Catchment Wetness & Regional Soil Context
 *
 * Backfills:
 * 1. 370 days of EA Hydrology daily-minimum headwater baseflow (`level-min-86400-m-qualified`)
 *    for the 4 Somerset feeders (`52108`, `52109`, `52116`, `52114`) + live 15-min overlay.
 * 2. 370 days of UKCEH COSMOS-UK daily soil moisture & PE (`NWYKE`, `SYDLG`; `TADHM` excluded).
 *
 * Usage:
 *   node scripts/backfill_catchment_wetness.js
 *   node scripts/backfill_catchment_wetness.js --days=370 --db=telemetry.db
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/js/db_migrations.js';
import {
  pollHeadwaterBaseflow,
  HEADWATER_COLD_START_LOOKBACK_DAYS
} from '../src/js/api/headwater_baseflow_ingest.js';
import {
  pollCosmosSoilMoisture,
  DEFAULT_COSMOS_LOOKBACK_DAYS
} from '../src/js/cosmos_borehole_manager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_DB_PATH = process.env.DB_PATH || path.resolve(__dirname, '../telemetry.db');

export function parseCatchmentWetnessBackfillArgs(argv) {
  const opts = {
    dbPath: DEFAULT_DB_PATH,
    days: HEADWATER_COLD_START_LOOKBACK_DAYS
  };
  for (const arg of argv) {
    if (arg.startsWith('--db=')) {
      opts.dbPath = arg.slice(5);
    } else if (arg.startsWith('--days=')) {
      const parsed = Number(arg.slice(7));
      if (Number.isFinite(parsed) && parsed >= 1) {
        opts.days = Math.min(1500, Math.floor(parsed));
      }
    }
  }
  return opts;
}

/**
 * Executes the resumable headwater baseflow + UKCEH COSMOS-UK backfill against `dbInstance`.
 */
export async function runCatchmentWetnessBackfill(dbInstance, options = {}) {
  const days = Number.isFinite(options.days) ? Math.floor(options.days) : HEADWATER_COLD_START_LOOKBACK_DAYS;
  const cosmosDays = Number.isFinite(options.cosmosDays) ? Math.floor(options.cosmosDays) : Math.max(days, DEFAULT_COSMOS_LOOKBACK_DAYS);
  const fetchFn = options.fetchFn || globalThis.fetch;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();

  const [headwater, cosmos] = await Promise.all([
    pollHeadwaterBaseflow(dbInstance, {
      fetchFn,
      nowMs,
      lookbackDays: days,
      limit: Math.max(1000, days + 30)
    }),
    pollCosmosSoilMoisture(dbInstance, {
      fetchFn,
      nowMs,
      lookbackDays: cosmosDays
    })
  ]);

  return { headwater, cosmos };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const opts = parseCatchmentWetnessBackfillArgs(process.argv.slice(2));
  console.log(`[Catchment Wetness Backfill] Target DB: ${opts.dbPath} | Window: ${opts.days}d`);
  const db = new Database(opts.dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  runMigrations(db);

  const startedAt = Date.now();
  try {
    const result = await runCatchmentWetnessBackfill(db, opts);
    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    console.log(
      `[Catchment Wetness Backfill] Complete in ${elapsedSec}s — headwater_ok=${result.headwater.ok} ` +
      `(overlay_written=${result.headwater.overlay_written}), cosmos_ok=${result.cosmos.ok}`
    );
    if (!result.headwater.ok && !result.cosmos.ok) {
      process.exitCode = 1;
    }
  } finally {
    db.close();
  }
}
