import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/js/db_migrations.js';
import { extractSomersetOdimH5Slice } from '../src/js/api/odim_h5_reader.js';
import {
  loadRadarCatchmentGridMap,
  buildMetOfficeRadarUrl,
  aggregateSomersetSliceToCatchments,
  ingestRadarFrame,
  pruneOldRadarFrames,
  pollLatestMetOfficeRadar,
  getRadarTelemetrySnapshot
} from '../src/js/api/radar_ingest.js';
import { assertNoForbiddenKeys, FORBIDDEN_CALC_KEYS } from '../src/js/contracts/schema_validator.js';

/**
 * Constructs a minimal synthetic HDF5 v0 buffer containing a v1 chunk B-tree
 * (`TREE`, nodeType=1, nodeLevel=0) with DEFLATE-compressed float32 chunks 18 & 19
 * (zero real Met Office CC BY-SA 4.0 bytes).
 */
function buildSyntheticOdimH5Buffer(gridMap, valueFn) {
  const { chunk_rows: chunkRows, chunk_cols: chunkCols } = gridMap.met_office_grid;
  const chunk18Row = 18 * chunkRows; // 1350
  const chunk19Row = 19 * chunkRows; // 1425

  function makeCompressedChunk(baseGlobalRow) {
    const raw = Buffer.alloc(chunkRows * chunkCols * 4);
    for (let r = 0; r < chunkRows; r++) {
      for (let c = 0; c < chunkCols; c++) {
        const val = valueFn(baseGlobalRow + r, c);
        raw.writeFloatLE(val, (r * chunkCols + c) * 4);
      }
    }
    return zlib.deflateSync(raw);
  }

  const c18 = makeCompressedChunk(chunk18Row);
  const c19 = makeCompressedChunk(chunk19Row);

  // Superblock (64 bytes, version 0, offsetSize = 8)
  const sb = Buffer.alloc(64);
  Buffer.from([0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]).copy(sb, 0);
  sb.writeUInt8(0, 8); // superblock version 0
  sb.writeUInt8(8, 13); // offsetSize = 8

  // TREE leaf node: 8 + 16 header + 2 * (32 + 8) entries + 32 final key = 136 bytes
  const treeOffset = 64;
  const treeBuf = Buffer.alloc(136);
  treeBuf.write('TREE', 0, 'ascii');
  treeBuf.writeUInt8(1, 4); // raw chunk B-tree
  treeBuf.writeUInt8(0, 5); // leaf level
  treeBuf.writeUInt16LE(2, 6); // 2 chunk entries
  // left/right siblings = undefined (0xffffffffffffffff)
  treeBuf.fill(0xff, 8, 24);

  const c18Addr = treeOffset + treeBuf.length;
  const c19Addr = c18Addr + c18.length;

  // Entry 0: chunk 18
  let cur = 24;
  treeBuf.writeUInt32LE(c18.length, cur);
  treeBuf.writeUInt32LE(0, cur + 4); // filterMask = 0 (DEFLATE applied)
  treeBuf.writeBigUInt64LE(BigInt(chunk18Row), cur + 8);
  treeBuf.writeBigUInt64LE(0n, cur + 16);
  treeBuf.writeBigUInt64LE(0n, cur + 24);
  treeBuf.writeBigUInt64LE(BigInt(c18Addr), cur + 32);
  cur += 40;

  // Entry 1: chunk 19
  treeBuf.writeUInt32LE(c19.length, cur);
  treeBuf.writeUInt32LE(0, cur + 4);
  treeBuf.writeBigUInt64LE(BigInt(chunk19Row), cur + 8);
  treeBuf.writeBigUInt64LE(0n, cur + 16);
  treeBuf.writeBigUInt64LE(0n, cur + 24);
  treeBuf.writeBigUInt64LE(BigInt(c19Addr), cur + 32);

  return Buffer.concat([sb, treeBuf, c18, c19]);
}

test('Issue #73: extractSomersetOdimH5Slice decodes synthetic ODIM_H5 chunks 18-19 and fails safely on garbage', () => {
  const gridMap = loadRadarCatchmentGridMap();
  const h5 = buildSyntheticOdimH5Buffer(gridMap, (globalRow, globalCol) => {
    if (globalRow === gridMap.bbox.global_row_start + 16 && globalCol === gridMap.bbox.global_col_start + 8) {
      return 6.4; // Maundown cell
    }
    return 1.25;
  });

  const slice = extractSomersetOdimH5Slice(h5, gridMap.bbox, gridMap.met_office_grid);
  assert.ok(slice instanceof Float32Array);
  assert.equal(slice.length, gridMap.bbox.rows * gridMap.bbox.cols);
  assert.ok(Math.abs(slice[16 * gridMap.bbox.cols + 8] - 6.4) < 0.001);
  assert.ok(Math.abs(slice[0] - 1.25) < 0.001);

  // Fail-safe on invalid/truncated buffers
  assert.equal(extractSomersetOdimH5Slice(Buffer.from('not-hdf5'), gridMap.bbox), null);
  assert.equal(extractSomersetOdimH5Slice(Buffer.alloc(12), gridMap.bbox), null);

  // Fail-safe against oversized DEFLATE decompression bomb (> expectedChunkBytes)
  const bombPayload = zlib.deflateSync(Buffer.alloc(gridMap.met_office_grid.chunk_rows * gridMap.met_office_grid.chunk_cols * 4 + 65536));
  const sb = Buffer.alloc(64);
  Buffer.from([0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]).copy(sb, 0);
  sb.writeUInt8(0, 8);
  sb.writeUInt8(8, 13);
  const treeBuf = Buffer.alloc(136);
  treeBuf.write('TREE', 0, 'ascii');
  treeBuf.writeUInt8(1, 4);
  treeBuf.writeUInt8(0, 5);
  treeBuf.writeUInt16LE(1, 6);
  treeBuf.fill(0xff, 8, 24);
  treeBuf.writeUInt32LE(bombPayload.length, 24);
  treeBuf.writeUInt32LE(0, 28);
  treeBuf.writeBigUInt64LE(BigInt(18 * gridMap.met_office_grid.chunk_rows), 32);
  treeBuf.writeBigUInt64LE(0n, 40);
  treeBuf.writeBigUInt64LE(0n, 48);
  treeBuf.writeBigUInt64LE(BigInt(64 + treeBuf.length), 56);
  const bombH5 = Buffer.concat([sb, treeBuf, bombPayload]);
  assert.equal(extractSomersetOdimH5Slice(bombH5, gridMap.bbox, gridMap.met_office_grid), null);
});

test('Issue #73: buildMetOfficeRadarUrl formats 15-min UTC S3 key cleanly', () => {
  const url = buildMetOfficeRadarUrl('2026-11-28T14:22:10Z');
  assert.equal(
    url,
    'https://met-office-radar-obs-data.s3.eu-west-2.amazonaws.com/radar/2026/11/28/202611281415_ODIM_ng_radar_rainrate_composite_1km_UK.h5'
  );
});

test('Issue #73: pollLatestMetOfficeRadar ingests idempotently, isolates failures, and prunes old frames', async () => {
  const db = new Database(':memory:');
  runMigrations(db);
  const gridMap = loadRadarCatchmentGridMap();

  const syntheticH5 = buildSyntheticOdimH5Buffer(gridMap, (globalRow, globalCol) => {
    const localCol = globalCol - gridMap.bbox.global_col_start;
    // Heavy rain in west (tone_upland), dry in east (parrett_upland)
    return localCol < 25 ? 6.5 : 0.0;
  });

  const nowMs = Date.parse('2026-11-28T14:35:00.000Z');
  let fetchCalls = 0;
  const mockFetch = async () => {
    fetchCalls++;
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => syntheticH5.buffer.slice(
        syntheticH5.byteOffset,
        syntheticH5.byteOffset + syntheticH5.byteLength
      )
    };
  };

  const first = await pollLatestMetOfficeRadar(db, { nowMs, lookbackSlots: 2, fetchFn: mockFetch, gridMap });
  assert.equal(first.ok, true);
  assert.equal(first.ingested, 2);
  assert.equal(first.skipped, 0);
  assert.equal(fetchCalls, 2);

  // Second poll with same nowMs must skip already-ingested frames (0 network calls)
  const second = await pollLatestMetOfficeRadar(db, { nowMs, lookbackSlots: 2, fetchFn: mockFetch, gridMap });
  assert.equal(second.ok, true);
  assert.equal(second.ingested, 0);
  assert.equal(second.skipped, 2);
  assert.equal(fetchCalls, 2);

  // Fault isolation: network failure never throws
  const failingFetch = async () => { throw new Error('Simulated S3 outage'); };
  const third = await pollLatestMetOfficeRadar(db, {
    nowMs: nowMs + 30 * 60000,
    lookbackSlots: 1,
    fetchFn: failingFetch,
    gridMap
  });
  assert.equal(third.ok, true);
  assert.equal(third.failed, 1);

  // Verify snapshot & zero forbidden [RULE-CALC-01] keys
  const snap = getRadarTelemetrySnapshot(db, { nowMs, period: '24h', gridMap });
  assert.ok(snap);
  assert.equal(snap.status, 'live');
  assert.equal(snap.is_stale, false);
  assert.equal(snap.forecast, null);
  assert.ok(snap.provenance.licence.includes('CC BY-SA 4.0'));
  assert.equal(snap.latest_frame.grid_tiers.length, gridMap.active_cell_count);
  assert.equal(snap.catchments.tone_upland.wet_pct > 50, true);
  assert.equal(snap.catchments.parrett_upland.wet_pct, 0);
  assert.equal(snap.history_30d.tone_upland.length, 30);
  assert.equal(snap.history_90d_weekly.tone_upland.length, 13);

  const forbidden = assertNoForbiddenKeys(snap, FORBIDDEN_CALC_KEYS, 'radar');
  assert.deepEqual(forbidden, []);

  // Verify pruning removes frames older than retention window
  const pruned = pruneOldRadarFrames(db, nowMs + 72 * 3600000, 48);
  assert.equal(pruned, 2);
  db.close();
});

test('Issue #73: getRadarTelemetrySnapshot returns null on empty DB and marks stale >45 min', () => {
  const db = new Database(':memory:');
  runMigrations(db);
  const gridMap = loadRadarCatchmentGridMap();

  assert.equal(getRadarTelemetrySnapshot(db, { nowMs: Date.now(), gridMap }), null);

  const slice = new Float32Array(gridMap.bbox.rows * gridMap.bbox.cols).fill(2.5);
  const frame = aggregateSomersetSliceToCatchments(slice, gridMap, '2026-11-28T10:00:00.000Z');
  ingestRadarFrame(db, frame);

  const staleSnap = getRadarTelemetrySnapshot(db, {
    nowMs: Date.parse('2026-11-28T11:30:00.000Z'),
    gridMap
  });
  assert.ok(staleSnap);
  assert.equal(staleSnap.is_stale, true);
  assert.equal(staleSnap.status, 'stale');
  assert.equal(staleSnap.age_minutes, 90);
  db.close();
});
