/**
 * Poller Registry, Shutdown Draining & Server Module Boundary Tests (Issue #118)
 *
 * Hermetic ([RULE-TEST-02]): uses isolated temporary DB & camera buffer.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import Database from 'better-sqlite3';

import { createPollerRegistry } from '../src/server/poller_registry.js';
import { runMigrations } from '../src/js/db_migrations.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poller-registry-'));
process.env.DB_PATH = path.join(tmpDir, 'server_telemetry.db');
process.env.CAMERA_BUFFER_DIR = path.join(tmpDir, 'camera_buffer');

const { server, db, pollerRegistry } = await import('../server.js');

test.after(() => {
  if (db && db.open) {
    db.close();
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('createPollerRegistry: enforces single-flight locking per poller', async () => {
  let activeCount = 0;
  let maxConcurrent = 0;
  let releaseFirst;
  const firstRunDone = new Promise(resolve => { releaseFirst = resolve; });

  const registry = createPollerRegistry({ logger: { warn() {}, error() {} } });
  registry.register({
    id: 'test_single_flight',
    intervalMs: 60_000,
    run: async () => {
      activeCount += 1;
      maxConcurrent = Math.max(maxConcurrent, activeCount);
      await firstRunDone;
      activeCount -= 1;
      return 'done';
    }
  });

  const p1 = registry.trigger('test_single_flight');
  assert.equal(registry.isActive('test_single_flight'), true);
  assert.equal(registry.isAnyActive(), true);

  // Overlapping trigger must be skipped without entering run()
  const p2 = await registry.trigger('test_single_flight');
  assert.deepEqual(p2, { skipped: true });
  assert.equal(maxConcurrent, 1);

  releaseFirst();
  const r1 = await p1;
  assert.equal(r1.ok, true);
  assert.equal(r1.result, 'done');
  assert.equal(registry.isActive('test_single_flight'), false);
  assert.equal(registry.getHealthSnapshot().test_single_flight.run_count, 1);
});

test('createPollerRegistry: isolates faults and persists external_context_sync health', async () => {
  const testDb = new Database(path.join(tmpDir, 'poller_health.db'));
  runMigrations(testDb);

  const warnings = [];
  let shouldFail = true;

  const registry = createPollerRegistry({
    db: testDb,
    logger: { warn: (...args) => warnings.push(args.join(' ')) }
  });

  registry.register({
    id: 'met_office_test',
    intervalMs: 60_000,
    trackExternalSync: true,
    run: async () => {
      if (shouldFail) throw new Error('Simulated upstream 503');
      return { ingested: 3 };
    }
  });

  const failRes = await registry.trigger('met_office_test');
  assert.equal(failRes.ok, false);
  assert.equal(warnings.length, 1);

  const errRow = testDb.prepare('SELECT * FROM external_context_sync WHERE source_key = ?').get('met_office_test');
  assert.equal(errRow.last_status, 'error');
  assert.equal(errRow.last_success_at, null);
  assert.match(errRow.last_error, /Simulated upstream 503/);

  // Subsequent recovery writes last_success_at and clears last_error
  shouldFail = false;
  const okRes = await registry.trigger('met_office_test');
  assert.equal(okRes.ok, true);

  const okRow = testDb.prepare('SELECT * FROM external_context_sync WHERE source_key = ?').get('met_office_test');
  assert.equal(okRow.last_status, 'ok');
  assert.ok(okRow.last_success_at, 'must record last_success_at on ok');
  assert.equal(okRow.last_error, null);

  // Subsequent error preserves prior last_success_at
  shouldFail = true;
  await registry.trigger('met_office_test');
  const errRow2 = testDb.prepare('SELECT * FROM external_context_sync WHERE source_key = ?').get('met_office_test');
  assert.equal(errRow2.last_status, 'error');
  assert.equal(errRow2.last_success_at, okRow.last_success_at);

  testDb.close();
});

test('createPollerRegistry: drain() waits for in-flight radar poller and extraActiveChecks', async () => {
  let radarDone = false;
  let externalActive = true;

  const registry = createPollerRegistry({ logger: { warn() {}, error() {} } });
  registry.register({
    id: 'met_office_radar',
    intervalMs: 60_000,
    run: async () => {
      await new Promise(resolve => setTimeout(resolve, 60));
      radarDone = true;
    }
  });

  const inFlight = registry.trigger('met_office_radar');
  setTimeout(() => { externalActive = false; }, 90);

  const drainResult = await registry.drain(1000, [
    { id: 'external_sync', isActive: () => externalActive }
  ]);
  await inFlight;

  assert.equal(radarDone, true);
  assert.equal(drainResult.drained, true);
  assert.deepEqual(drainResult.remaining, []);
});

test('createPollerRegistry: drain() bounds wait by timeoutMs when a poller stalls', async () => {
  let releaseStalled;
  const stalled = new Promise(resolve => { releaseStalled = resolve; });

  const registry = createPollerRegistry({ logger: { warn() {}, error() {} } });
  registry.register({
    id: 'stalled_poller',
    intervalMs: 60_000,
    run: () => stalled
  });

  const runPromise = registry.trigger('stalled_poller');
  const start = Date.now();
  const drainResult = await registry.drain(60);
  const elapsed = Date.now() - start;

  assert.equal(drainResult.drained, false);
  assert.deepEqual(drainResult.remaining, ['stalled_poller']);
  assert.ok(elapsed >= 45 && elapsed < 500, `Expected bounded drain timeout, got ${elapsed}ms`);

  releaseStalled();
  await runPromise;
});

test('createPollerRegistry: synchronous throws in run() release single-flight lock cleanly', async () => {
  let calls = 0;
  const registry = createPollerRegistry({ logger: { warn() {}, error() {} } });
  registry.register({
    id: 'sync_throw',
    intervalMs: 60_000,
    run: () => {
      calls += 1;
      if (calls === 1) throw new Error('Synchronous boom');
      return 'recovered';
    }
  });

  const r1 = await registry.trigger('sync_throw');
  assert.equal(r1.ok, false);
  assert.equal(registry.isActive('sync_throw'), false, 'lock must clear after synchronous throw');
  assert.equal(registry.isAnyActive(), false);

  const r2 = await registry.trigger('sync_throw');
  assert.equal(r2.ok, true);
  assert.equal(r2.result, 'recovered');
  assert.equal(calls, 2);

  const drainRes = await registry.drain(200);
  assert.equal(drainRes.drained, true);
  assert.deepEqual(drainRes.remaining, []);
});

test('createPollerRegistry: treats resolved { ok: false } result as error and preserves prior last_success_at', async () => {
  const testDb = new Database(path.join(tmpDir, 'poller_ok_false.db'));
  runMigrations(testDb);

  const registry = createPollerRegistry({
    db: testDb,
    logger: { warn() {}, error() {} }
  });

  let radarHealthy = true;
  registry.register({
    id: 'radar_soft_fail',
    intervalMs: 60_000,
    trackExternalSync: true,
    run: async () => (radarHealthy ? { ok: true, ingested: 1 } : { ok: false, ingested: 0, failed: 1 })
  });

  const okRes = await registry.trigger('radar_soft_fail');
  assert.equal(okRes.ok, true);
  const okRow = testDb.prepare('SELECT * FROM external_context_sync WHERE source_key = ?').get('radar_soft_fail');
  assert.equal(okRow.last_status, 'ok');
  assert.ok(okRow.last_success_at);

  radarHealthy = false;
  const softFailRes = await registry.trigger('radar_soft_fail');
  assert.equal(softFailRes.ok, false);
  const failRow = testDb.prepare('SELECT * FROM external_context_sync WHERE source_key = ?').get('radar_soft_fail');
  assert.equal(failRow.last_status, 'error');
  assert.equal(failRow.last_success_at, okRow.last_success_at, 'must preserve prior last_success_at on { ok: false }');
  assert.equal(registry.getHealthSnapshot().radar_soft_fail.error_count, 1);

  testDb.close();
});

test('server.js registers all 4 core pollers (including met_office_radar) and blocks HTTP access to src/server/', async () => {
  const health = pollerRegistry.getHealthSnapshot();
  assert.ok(health.ea_telemetry, 'must register ea_telemetry poller');
  assert.ok(health.ea_warnings, 'must register ea_warnings poller');
  assert.ok(health.met_office_radar, 'must register met_office_radar poller for graceful shutdown draining');
  assert.ok(health.cosmos_boreholes, 'must register cosmos_boreholes poller');

  const testServer = http.createServer((req, res) => server.emit('request', req, res));
  await new Promise(resolve => testServer.listen(0, resolve));
  const port = testServer.address().port;

  try {
    const getStatus = (urlPath) => new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}${urlPath}`, res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      }).on('error', reject);
    });

    assert.equal(await getStatus('/server/poller_registry.js'), 403, 'src/server/ must return 403 Forbidden over HTTP');
    assert.equal(await getStatus('/Server/poller_registry.js'), 403, 'case-variant /Server/ must return 403 Forbidden over HTTP');
    assert.equal(await getStatus('/somerset/server/poller_registry.js'), 403, 'catchment-prefixed /somerset/server/ must return 403 Forbidden over HTTP');
    assert.equal(await getStatus('/js/../server/poller_registry.js'), 403, 'path-normalized /js/../server/ must return 403 Forbidden over HTTP');
    assert.equal(await getStatus('/server/routes/telemetry_routes.js'), 403, 'src/server/routes/ must return 403 Forbidden over HTTP');
    assert.equal(await getStatus('/partials/nav.html'), 403, 'src/partials/ must still return 403 Forbidden over HTTP');
    assert.equal(await getStatus('/js/time_window.js'), 200, 'shared src/js/time_window.js must be served to browsers');
  } finally {
    await new Promise(resolve => testServer.close(resolve));
  }
});
