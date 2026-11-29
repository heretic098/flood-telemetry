import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/js/db_migrations.js';
import { loadRadarCatchmentGridMap } from '../src/js/api/radar_ingest.js';
import {
  parseRadarBackfillArgs,
  buildRadarSlotList,
  runRadarBackfill
} from '../scripts/backfill_radar_archive.js';
import {
  parseGaugeBackfillArgs,
  buildDateChunks,
  runGaugeBackfill
} from '../scripts/backfill_rainfall_gauges.js';

function makeSyntheticH5(gridMap, fillVal = 1.5) {
  const { chunk_rows: chunkRows, chunk_cols: chunkCols } = gridMap.met_office_grid;
  const makeChunk = () => {
    const raw = Buffer.alloc(chunkRows * chunkCols * 4);
    for (let i = 0; i < chunkRows * chunkCols; i++) raw.writeFloatLE(fillVal, i * 4);
    return zlib.deflateSync(raw);
  };
  const c18 = makeChunk();
  const c19 = makeChunk();
  const sb = Buffer.alloc(64);
  Buffer.from([0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]).copy(sb, 0);
  sb.writeUInt8(0, 8);
  sb.writeUInt8(8, 13);
  const tree = Buffer.alloc(136);
  tree.write('TREE', 0, 'ascii');
  tree.writeUInt8(1, 4);
  tree.writeUInt8(0, 5);
  tree.writeUInt16LE(2, 6);
  tree.fill(0xff, 8, 24);
  const a18 = 64 + tree.length;
  const a19 = a18 + c18.length;
  tree.writeUInt32LE(c18.length, 24);
  tree.writeUInt32LE(0, 28);
  tree.writeBigUInt64LE(BigInt(18 * chunkRows), 32);
  tree.writeBigUInt64LE(BigInt(a18), 56);
  tree.writeUInt32LE(c19.length, 64);
  tree.writeUInt32LE(0, 68);
  tree.writeBigUInt64LE(BigInt(19 * chunkRows), 72);
  tree.writeBigUInt64LE(BigInt(a19), 96);
  return Buffer.concat([sb, tree, c18, c19]);
}

test('Radar Backfill: builds exact 15-min UTC slot lists and resumes idempotently without re-fetching', async () => {
  const opts = parseRadarBackfillArgs(['--days=30', '--concurrency=4']);
  assert.equal(opts.days, 30);
  assert.equal(opts.concurrency, 4);

  const nowMs = Date.parse('2026-11-29T10:15:00.000Z');
  const slots1d = buildRadarSlotList(nowMs, 1);
  assert.equal(slots1d.length, 96);
  assert.equal(slots1d[slots1d.length - 1], '2026-11-29T10:00:00.000Z');

  const db = new Database(':memory:');
  runMigrations(db);
  const gridMap = loadRadarCatchmentGridMap();
  const h5 = makeSyntheticH5(gridMap, 2.4);

  let calls = 0;
  const mockFetch = async () => {
    calls++;
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => h5.buffer.slice(h5.byteOffset, h5.byteOffset + h5.byteLength)
    };
  };

  // Backfill 0.05 days (~4 slots)
  const first = await runRadarBackfill(db, { nowMs, days: 0.05, concurrency: 2, fetchFn: mockFetch, gridMap });
  assert.equal(first.ingested, first.totalSlots);
  assert.equal(first.skipped, 0);
  assert.equal(calls, first.totalSlots);

  // Second run must resume and skip 100% of already-ingested slots
  const second = await runRadarBackfill(db, { nowMs, days: 0.05, concurrency: 2, fetchFn: mockFetch, gridMap });
  assert.equal(second.ingested, 0);
  assert.equal(second.skipped, first.totalSlots);
  assert.equal(calls, first.totalSlots);
  db.close();
});

test('EA Gauge Backfill: chunks date ranges and persists readings idempotently', async () => {
  const opts = parseGaugeBackfillArgs(['--days=30', '--chunk-days=10']);
  assert.equal(opts.days, 30);
  assert.equal(opts.chunkDays, 10);

  const nowMs = Date.parse('2026-11-29T10:00:00.000Z');
  const chunks = buildDateChunks(nowMs, 30, 10);
  assert.equal(chunks.length, 3);
  assert.equal(chunks[chunks.length - 1].enddate, '2026-11-29');

  const db = new Database(':memory:');
  runMigrations(db);

  const mockFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      items: [
        { dateTime: '2026-11-28T12:00:00Z', value: 0.6 },
        { dateTime: '2026-11-28T12:15:00Z', value: 1.2 }
      ]
    })
  });

  const r1 = await runGaugeBackfill(db, {
    nowMs,
    days: 10,
    chunkDays: 10,
    measureIds: ['52100-rainfall-tipping_bucket_raingauge-t-15_min-mm'],
    fetchFn: mockFetch
  });
  assert.equal(r1.inserted, 2);
  assert.equal(r1.failed, 0);

  // Idempotent re-run inserts 0 duplicates
  const r2 = await runGaugeBackfill(db, {
    nowMs,
    days: 10,
    chunkDays: 10,
    measureIds: ['52100-rainfall-tipping_bucket_raingauge-t-15_min-mm'],
    fetchFn: mockFetch
  });
  assert.equal(r2.inserted, 0);
  db.close();
});
