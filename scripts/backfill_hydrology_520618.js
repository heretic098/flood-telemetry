#!/usr/bin/env node
/**
 * Resumable Backfill Script for EA Hydrology 520618 (Aller Drove Bridge, Sowy River)
 *
 * Usage:
 *   node scripts/backfill_hydrology_520618.js [--days=30] [--db=telemetry.db]
 */

import path from 'node:path';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/js/db_migrations.js';
import {
  fetchHydrologyFlowReadings,
  upsertHydrologyFlowReadings,
  SOWY_FLOW_STATION_ID
} from '../src/js/api/hydrology_flow_ingest.js';

const args = process.argv.slice(2);
const daysArg = args.find(a => a.startsWith('--days='));
const dbArg = args.find(a => a.startsWith('--db='));

const days = daysArg ? Math.max(1, Math.min(90, parseInt(daysArg.split('=')[1], 10) || 30)) : 30;
const dbPath = dbArg ? dbArg.split('=')[1] : (process.env.DB_PATH || path.resolve(process.cwd(), 'telemetry.db'));

const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
runMigrations(db);

const sinceDate = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString().slice(0, 10);
console.log(`[Backfill 520618] Fetching ${days}d of EA Hydrology readings since ${sinceDate} into ${dbPath}...`);

const readings = await fetchHydrologyFlowReadings({ sinceDate, limit: 5000, timeoutMs: 30000 });
const upserted = upsertHydrologyFlowReadings(db, readings);

console.log(`[Backfill 520618] Done: fetched=${readings.length}, upserted=${upserted} for station ${SOWY_FLOW_STATION_ID}.`);
db.close();
