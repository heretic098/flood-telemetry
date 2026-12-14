import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { startMockEaService } from './helpers/mock_ea_service.js';
import { runMigrations } from '../src/js/db_migrations.js';

// Hermetic ([RULE-TEST-02]): server.js opens its module-level DB on import, so point it at a throwaway
// location first. Every scenario below then ingests into its own fresh in-memory database.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ingest-resilience-'));
process.env.TEST_DB_PATH = path.join(tmpDir, 'telemetry.db');
process.env.CAMERA_BUFFER_DIR = path.join(tmpDir, 'camera_buffer');
delete process.env.BACKFILL_TELEMETRY;
delete process.env.TRIGGER_BACKFILL;

const { syncAllTelemetry, db: moduleDb } = await import('../server.js');

const SYNC_TIMEOUT_MS = 250; // short per-request abort so hung-upstream scenarios stay fast
const MAX_SYNC_WALL_MS = 5000;

const ea = await startMockEaService();

const unhandled = [];
const onUnhandled = (reason) => unhandled.push(reason);
process.on('unhandledRejection', onUnhandled);

function freshDb() {
  const d = new Database(':memory:');
  runMigrations(d);
  return d;
}

function snapshot(d) {
  return {
    telemetry: d.prepare('SELECT * FROM telemetry ORDER BY measure_id').all(),
    historical: d.prepare('SELECT * FROM historical_telemetry ORDER BY measure_id, date_time').all(),
    rainfall: d.prepare('SELECT * FROM historical_rainfall ORDER BY measure_id, date_time').all()
  };
}

function assertIntegrity(d) {
  assert.equal(d.pragma('integrity_check', { simple: true }), 'ok', 'SQLite integrity_check must pass');
}

const HEALTHY_SYNC_TIMEOUT_MS = 2000;

/** Runs one full sync against the mock; fails the test if it rejects or wedges. */
async function runSync(d, timeoutMs = SYNC_TIMEOUT_MS) {
  const started = Date.now();
  await assert.doesNotReject(() => syncAllTelemetry(null, ea.fetch, d, { timeoutMs }));
  const elapsed = Date.now() - started;
  assert.ok(elapsed < MAX_SYNC_WALL_MS, `sync took ${elapsed}ms; a hung upstream must not stall ingestion`);
}

/** Seeds a DB with a healthy sync so failures have real rows to (not) corrupt. */
async function seededDb() {
  ea.reset();
  const d = freshDb();
  await runSync(d, HEALTHY_SYNC_TIMEOUT_MS);
  const snap = snapshot(d);
  assert.ok(snap.telemetry.length > 0, 'baseline sync must persist telemetry');
  assert.ok(snap.historical.length > 0, 'baseline sync must persist historical telemetry');
  return d;
}

let warnings;
test.beforeEach(() => {
  warnings = [];
  test.mock.method(console, 'warn', (...args) => { warnings.push(args.join(' ')); });
  test.mock.method(console, 'log', () => {});
  ea.reset();
});
test.afterEach(() => {
  test.mock.restoreAll();
});

test.after(async () => {
  process.off('unhandledRejection', onUnhandled);
  await ea.close();
  try { moduleDb.close(); } catch { /* already closed */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('baseline: healthy EA feed is ingested into telemetry and historical_telemetry', async () => {
  const d = freshDb();
  await runSync(d, HEALTHY_SYNC_TIMEOUT_MS);
  const snap = snapshot(d);
  assert.ok(snap.telemetry.length >= 15, `expected stage measures stored, got ${snap.telemetry.length}`);
  for (const row of snap.telemetry) {
    const readings = JSON.parse(row.readings_json);
    assert.ok(Array.isArray(readings) && readings.length === 4, `${row.measure_id} must store all 4 valid readings`);
  }
  assert.ok(snap.rainfall.length > 0, 'rainfall measures must reach historical_rainfall');
  assertIntegrity(d);
  d.close();
});

const OUTAGE_SCENARIOS = [
  'http_429',
  'http_502',
  'http_503',
  'socket_hangup',
  'timeout',
  'stalled_body',
  'truncated_json',
  'malformed_json',
  'missing_items'
];

for (const scenario of OUTAGE_SCENARIOS) {
  test(`${scenario}: sync resolves, cache is untouched, and ingestion recovers afterwards`, async () => {
    const d = await seededDb();
    const before = snapshot(d);

    ea.reset();
    ea.setScenario(scenario);
    await runSync(d);

    assert.deepEqual(snapshot(d), before, `${scenario} must not alter or corrupt cached telemetry`);
    assertIntegrity(d);
    assert.ok(warnings.length > 0, `${scenario} must be surfaced as a logged warning, not swallowed silently`);
    assert.ok(ea.requests.length > 0, 'the failing upstream must actually have been contacted');

    // Recovery: the in-progress lock was released and the next healthy poll succeeds.
    ea.reset();
    await runSync(d, HEALTHY_SYNC_TIMEOUT_MS);
    assert.ok(ea.requests.length > 0, 'a follow-up sync must run (isSyncRunning must have been released)');
    assert.ok(snapshot(d).telemetry.length >= before.telemetry.length, 'healthy poll after outage must repopulate telemetry');
    d.close();
  });
}

for (const scenario of ['http_429', 'http_503']) {
  test(`${scenario}: one request per measure per sync (no retry storm against a struggling upstream)`, async () => {
    const d = freshDb();
    ea.setScenario(scenario);
    await runSync(d);
    const counts = new Map();
    for (const r of ea.requests) counts.set(r.path, (counts.get(r.path) || 0) + 1);
    assert.ok(counts.size > 0);
    for (const [p, n] of counts) assert.equal(n, 1, `${p} was requested ${n} times in a single sync`);
    assert.equal(snapshot(d).telemetry.length, 0);
    d.close();
  });
}

for (const scenario of ['empty_items', 'missing_fields', 'out_of_bounds']) {
  test(`${scenario}: never overwrites good cached readings and stores nothing unusable`, async () => {
    const d = await seededDb();
    const before = snapshot(d);

    ea.reset();
    ea.setScenario(scenario);
    await runSync(d);
    assert.deepEqual(snapshot(d), before, `${scenario} payloads must be dropped, leaving prior readings intact`);
    assertIntegrity(d);
    d.close();
  });

  test(`${scenario}: on an empty database nothing is persisted`, async () => {
    const d = freshDb();
    ea.setScenario(scenario);
    await runSync(d);
    const snap = snapshot(d);
    assert.equal(snap.telemetry.length, 0);
    assert.equal(snap.historical.length, 0);
    assert.equal(snap.rainfall.length, 0);
    d.close();
  });
}

test('mixed_valid_invalid: only in-range, parseable readings survive; corrupt siblings are quarantined', async () => {
  const d = freshDb();
  ea.setScenario('mixed_valid_invalid');
  await runSync(d);
  const snap = snapshot(d);

  assert.ok(snap.telemetry.length > 0, 'valid siblings must still be stored');
  for (const row of snap.telemetry) {
    const readings = JSON.parse(row.readings_json);
    assert.equal(readings.length, 2, `${row.measure_id}: exactly the 2 valid readings must be kept`);
    for (const r of readings) {
      assert.ok(Number.isFinite(r.value) && r.value >= -8 && r.value <= 100, `${row.measure_id}: out-of-bounds value ${r.value} leaked`);
      assert.ok(Number.isFinite(Date.parse(r.dateTime)), `${row.measure_id}: unparseable dateTime leaked`);
    }
  }
  for (const row of snap.historical) {
    assert.ok(Number.isFinite(row.value) && row.value >= -8 && row.value <= 100, `historical value ${row.value} out of bounds`);
    assert.ok(Number.isFinite(Date.parse(row.date_time)));
  }
  for (const row of snap.rainfall) {
    assert.ok(Number.isFinite(row.rainfall_mm) && row.rainfall_mm >= 0, `rainfall ${row.rainfall_mm} invalid`);
  }
  assert.ok(warnings.some(w => /Sanitizer|Dropped|Filtered/i.test(w)), 'dropped readings must be logged');
  assertIntegrity(d);
  d.close();
});

test('one failing measure does not block the other measures in the same sync', async () => {
  const d = freshDb();
  ea.setScenario('http_503', /\/52118-level-stage/);
  await runSync(d);
  const ids = snapshot(d).telemetry.map(r => r.measure_id);
  assert.ok(ids.length >= 15, `healthy measures must still be ingested, got ${ids.length}`);
  assert.ok(!ids.some(id => id.startsWith('52118-')), 'the failing measure must not be stored');
  d.close();
});

test('a hung upstream releases the sync lock so overlapping runs are skipped, then later runs proceed', async () => {
  const d = freshDb();
  ea.setScenario('timeout');
  const first = syncAllTelemetry(null, ea.fetch, d, { timeoutMs: SYNC_TIMEOUT_MS });

  await new Promise(r => setTimeout(r, 50));
  const requestsMidFlight = ea.requests.length;
  assert.ok(requestsMidFlight > 0);
  await assert.doesNotReject(syncAllTelemetry(null, ea.fetch, d, { timeoutMs: SYNC_TIMEOUT_MS }));
  assert.equal(ea.requests.length, requestsMidFlight, 'overlapping sync must be skipped, not duplicate upstream requests');

  await assert.doesNotReject(first);

  ea.reset();
  await runSync(d, HEALTHY_SYNC_TIMEOUT_MS);
  assert.ok(ea.requests.length > 0, 'sync after a timed-out run must proceed');
  assert.ok(snapshot(d).telemetry.length > 0);
  d.close();
});

test('no unhandled promise rejections escaped any adverse scenario', () => {
  assert.deepEqual(unhandled, []);
});

test('EA fetch timeout tiers: 10s live, 30s bulk backfill, explicit override wins', async () => {
  const { resolveEaFetchTimeoutMs, EA_FETCH_TIMEOUT_MS, EA_BULK_FETCH_TIMEOUT_MS } = await import('../server.js');
  assert.equal(EA_FETCH_TIMEOUT_MS, 10_000);
  assert.equal(EA_BULK_FETCH_TIMEOUT_MS, 30_000);
  assert.equal(resolveEaFetchTimeoutMs(96), 10_000, 'routine stage poll');
  assert.equal(resolveEaFetchTimeoutMs(192), 10_000, 'routine rainfall poll');
  assert.equal(resolveEaFetchTimeoutMs(2688), 30_000, 'bulk backfill pull');
  assert.equal(resolveEaFetchTimeoutMs(2688, 250), 250, 'explicit timeoutMs overrides tiering');
  assert.equal(resolveEaFetchTimeoutMs(96, 0), 10_000, 'non-positive override is ignored');
});

test('bulk-limit sync still aborts a hung upstream when an explicit timeoutMs is given', async () => {
  const d = freshDb();
  ea.setScenario('timeout');
  const started = Date.now();
  await assert.doesNotReject(syncAllTelemetry(2688, ea.fetch, d, { timeoutMs: SYNC_TIMEOUT_MS }));
  assert.ok(Date.now() - started < MAX_SYNC_WALL_MS);
  assert.equal(snapshot(d).telemetry.length, 0);
  d.close();
});
