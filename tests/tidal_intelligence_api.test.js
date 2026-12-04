import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

// Hermetic isolated DB & camera buffer ([RULE-TEST-02]). Must be set before importing server.js.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidal-intel-api-'));
process.env.DB_PATH = path.join(tmpDir, 'telemetry.db');
process.env.CAMERA_BUFFER_DIR = path.join(tmpDir, 'camera_buffer');

const {
  server,
  db,
  getTidalIntelligenceMemoized,
  resetTidalIntelligenceCache,
  resetIncompleteSyncCooldown
} = await import('../server.js');
const {
  validateApiStatusPayload,
  validateApiTopologyPayload,
  assertTidalIntelligenceParity
} = await import('../src/js/contracts/index.js');
const { createPol45Predictor } = await import('../src/js/tidal_intelligence.js');

const CONSTANTS = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), 'data', 'tidal_constants.json'), 'utf8')
);

const STEP_15M_MS = 15 * 60000;
const HOUR_MS = 3600000;

const originalFetch = globalThis.fetch;
let testPort;
let baseUrl;

function httpGet(reqPath) {
  return new Promise((resolve, reject) => {
    http.get(`${baseUrl}${reqPath}`, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    }).on('error', reject);
  });
}

function isoZ(ms) {
  return new Date(Math.round(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
}

function seedSeries(measureId, ascItems) {
  const histStmt = db.prepare(`
    INSERT INTO historical_telemetry (measure_id, date_time, value)
    VALUES (?, ?, ?)
    ON CONFLICT(measure_id, date_time) DO UPDATE SET value = excluded.value
  `);
  const tx = db.transaction((items) => {
    for (const it of items) {
      histStmt.run(measureId, it.dateTime, it.value);
    }
  });
  tx(ascItems);

  const descItems = [...ascItems].reverse().slice(0, 2688).map((it) => ({
    measure_id: measureId,
    dateTime: it.dateTime,
    value: it.value
  }));
  db.prepare(`
    INSERT OR REPLACE INTO telemetry (measure_id, readings_json, updated_at)
    VALUES (?, ?, datetime('now'))
  `).run(measureId, JSON.stringify(descItems));
}

function findRecentHighWaterMs(pred, nowMs) {
  const step5m = 5 * 60000;
  for (let t = nowMs - 45 * 60000; t >= nowMs - 14 * HOUR_MS; t -= step5m) {
    const y0 = pred.predict(t - step5m);
    const y1 = pred.predict(t);
    const y2 = pred.predict(t + step5m);
    if (y1 > 1.5 && y1 >= y0 && y1 >= y2) {
      return Math.round(t / STEP_15M_MS) * STEP_15M_MS;
    }
  }
  return Math.round((nowMs - 45 * 60000) / STEP_15M_MS) * STEP_15M_MS;
}

function seedMultiDayTidalWindow(nowMs) {
  const hinkPred = createPol45Predictor(CONSTANTS, 'hink_pol45');
  const ilfaPred = createPol45Predictor(CONSTANTS, 'ilfa_pol45');

  const startMs = Math.floor((nowMs - 105 * HOUR_MS) / STEP_15M_MS) * STEP_15M_MS;
  const endMs = Math.floor(nowMs / STEP_15M_MS) * STEP_15M_MS;

  const hink = [];
  const ilfa = [];
  const dunSea = [];
  const ksd = [];
  const brad = [];
  const curry = [];
  const hook = [];
  const gaw = [];

  for (let t = startMs; t <= endMs; t += STEP_15M_MS) {
    const dt = isoZ(t);
    const hVal = Number(hinkPred.predict(t).toFixed(3));
    const iVal = Number(ilfaPred.predict(t).toFixed(3));
    // Realistic Dunball tidal sea curve crossing KSD (~2.8-3.0 mAOD) on high waters
    const dVal = Number(Math.max(0.5, 1.0 + 0.85 * Math.max(-1, hVal)).toFixed(3));
    const hoursElapsed = (t - startMs) / HOUR_MS;
    const kVal = Number((2.2 + 0.008 * hoursElapsed + 0.15 * Math.sin(hoursElapsed * 0.5)).toFixed(3));
    const bVal = Number((kVal + 0.12).toFixed(3));

    hink.push({ dateTime: dt, value: hVal });
    ilfa.push({ dateTime: dt, value: iVal });
    dunSea.push({ dateTime: dt, value: dVal });
    ksd.push({ dateTime: dt, value: kVal });
    brad.push({ dateTime: dt, value: bVal });
    curry.push({ dateTime: dt, value: 4.55 });
    hook.push({ dateTime: dt, value: 5.10 });
    gaw.push({ dateTime: dt, value: 0.65 }); // +10.0m datum => 10.65 mAOD
  }

  // Ensure a clean confirmed Ilfracombe peak within last 75 min if astro HW was earlier
  const hwMs = findRecentHighWaterMs(ilfaPred, nowMs);
  if (endMs - hwMs > 75 * 60000) {
    const synthPeakMs = endMs - 45 * 60000;
    for (const pt of ilfa) {
      const ms = Date.parse(pt.dateTime);
      const diffSteps = Math.round((ms - synthPeakMs) / STEP_15M_MS);
      if (Math.abs(diffSteps) <= 3) {
        pt.value = Number((4.65 - 0.18 * diffSteps * diffSteps).toFixed(3));
      }
    }
  }

  seedSeries('52106-level-tidal_level-i-15_min-mAOD', hink);
  seedSeries('E72439-level-tidal_level-Mean-15_min-mAOD', ilfa);
  seedSeries('52163-level-tidal_level-i-15_min-mAOD', dunSea);
  seedSeries('E9094-level-stage-i-15_min-mAOD', ksd);
  seedSeries('E9531-level-stage-i-15_min-mAOD', brad);
  seedSeries('52127-level-stage-i-15_min-mAOD', curry);
  seedSeries('52118-level-stage-i-15_min-mAOD', hook);
  seedSeries('52119-level-stage-i-15_min-mASD', gaw);
}

test.before(async () => {
  // Stub globalThis.fetch so /api/status never makes outbound EA HTTP calls ([RULE-TEST-02])
  globalThis.fetch = async () => ({
    ok: false,
    status: 503,
    json: async () => ({})
  });

  await new Promise((resolve) => {
    server.listen(0, () => {
      testPort = server.address().port;
      baseUrl = `http://localhost:${testPort}`;
      resolve();
    });
  });
});

test.after(async () => {
  globalThis.fetch = originalFetch;
  await new Promise((resolve) => {
    server.close(resolve);
  });
  try { db.close(); } catch { /* already closed */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('1. Seeded DB without E72439 degrades cleanly on /api/status and /api/topology with full parity', async () => {
  db.prepare('DELETE FROM historical_telemetry').run();
  db.prepare('DELETE FROM telemetry').run();
  resetTidalIntelligenceCache();

  const nowMs = Date.now();
  const dt = isoZ(Math.floor(nowMs / STEP_15M_MS) * STEP_15M_MS);
  seedSeries('52163-level-tidal_level-i-15_min-mAOD', [{ dateTime: dt, value: 1.25 }]);
  seedSeries('E9094-level-stage-i-15_min-mAOD', [{ dateTime: dt, value: 2.65 }]);

  const statusRes = await httpGet('/api/status');
  const topRes = await httpGet('/api/topology');
  assert.equal(statusRes.status, 200);
  assert.equal(topRes.status, 200);

  const statusPayload = JSON.parse(statusRes.body);
  const topPayload = JSON.parse(topRes.body);

  assert.equal(validateApiStatusPayload(statusPayload).valid, true);
  assert.equal(validateApiTopologyPayload(topPayload).valid, true);
  assert.equal(statusPayload.tidal_intelligence.coastal_nowcast.phase, 'UNAVAILABLE');
  assert.equal(statusPayload.tidal_intelligence.coastal_nowcast.ilfracombe.health, 'MISSING');

  const parity = assertTidalIntelligenceParity(statusPayload, topPayload);
  assert.equal(parity.valid, true, parity.errors.join('; '));
  assert.deepEqual(statusPayload.tidal_intelligence, topPayload.tidal_intelligence);
});

test('2. Full multi-day telemetry returns deep-equal tidal_intelligence across /api/status & /api/topology and captures KSD ratchet', async () => {
  db.prepare('DELETE FROM historical_telemetry').run();
  db.prepare('DELETE FROM telemetry').run();
  resetTidalIntelligenceCache();

  const nowMs = Date.now();
  seedMultiDayTidalWindow(nowMs);

  const statusRes = await httpGet('/api/status');
  const topRes = await httpGet('/api/topology');
  assert.equal(statusRes.status, 200);
  assert.equal(topRes.status, 200);

  const statusPayload = JSON.parse(statusRes.body);
  const topPayload = JSON.parse(topRes.body);

  const statusVal = validateApiStatusPayload(statusPayload);
  assert.equal(statusVal.valid, true, statusVal.errors.join('; '));
  const topVal = validateApiTopologyPayload(topPayload);
  assert.equal(topVal.valid, true, topVal.errors.join('; '));

  const parity = assertTidalIntelligenceParity(statusPayload, topPayload);
  assert.equal(parity.valid, true, parity.errors.join('; '));
  assert.deepEqual(statusPayload.tidal_intelligence, topPayload.tidal_intelligence);

  const ti = statusPayload.tidal_intelligence;
  assert.equal(ti.schema_version, '2.9.0');
  assert.equal(ti.dunball_tide_lock.budget.data_source, 'POL45_ASTRONOMICAL_ONLY');
  assert.equal(ti.ksd_tidal_ratchet.baseline_capture.status, 'CAPTURED');
  assert.ok(ti.ksd_tidal_ratchet.baseline_capture.cycles_captured >= 3);
  assert.equal(
    statusPayload.global_status.is_tide_locked,
    ti.dunball_tide_lock.status === 'TIDE_LOCKED'
  );
});

test('3. 4mm .toFixed(2) rounding cannot diverge global_status.is_tide_locked from dunball_tide_lock.status ([RULE-PAR-01])', async () => {
  db.prepare('DELETE FROM historical_telemetry').run();
  db.prepare('DELETE FROM telemetry').run();
  resetTidalIntelligenceCache();

  const nowMs = Date.now();
  const dt = isoZ(Math.floor(nowMs / STEP_15M_MS) * STEP_15M_MS);

  // 2.601 and 2.604 both round to 2.60 via .toFixed(2), which used to make extractStationStage(52163) >= extractStationStage(E9094) TRUE
  // even though raw 2.601 < 2.604 is DISCHARGING!
  seedSeries('52163-level-tidal_level-i-15_min-mAOD', [{ dateTime: dt, value: 2.601 }]);
  seedSeries('E9094-level-stage-i-15_min-mAOD', [{ dateTime: dt, value: 2.604 }]);

  const statusPayload1 = JSON.parse((await httpGet('/api/status')).body);
  const topPayload1 = JSON.parse((await httpGet('/api/topology')).body);
  assert.equal(statusPayload1.tidal_intelligence.dunball_tide_lock.status, 'DISCHARGING');
  assert.equal(statusPayload1.global_status.is_tide_locked, false);
  assert.equal(assertTidalIntelligenceParity(statusPayload1, topPayload1).valid, true);

  // Flip raw values slightly: 2.604 >= 2.602 -> TIDE_LOCKED
  const dtNext = isoZ(Math.floor(nowMs / STEP_15M_MS) * STEP_15M_MS + 1000);
  seedSeries('52163-level-tidal_level-i-15_min-mAOD', [{ dateTime: dtNext, value: 2.604 }]);
  seedSeries('E9094-level-stage-i-15_min-mAOD', [{ dateTime: dtNext, value: 2.602 }]);

  const statusPayload2 = JSON.parse((await httpGet('/api/status')).body);
  const topPayload2 = JSON.parse((await httpGet('/api/topology')).body);
  assert.equal(statusPayload2.tidal_intelligence.dunball_tide_lock.status, 'TIDE_LOCKED');
  assert.equal(statusPayload2.global_status.is_tide_locked, true);
  assert.equal(assertTidalIntelligenceParity(statusPayload2, topPayload2).valid, true);
});

test('4. Memoization returns identical reference within 60s and busts immediately on new ingestion', async () => {
  db.prepare('DELETE FROM historical_telemetry').run();
  db.prepare('DELETE FROM telemetry').run();
  resetTidalIntelligenceCache();

  const nowMs = Date.UTC(2026, 11, 2, 12, 0, 0);
  const dt1 = isoZ(nowMs - 15 * 60000);
  seedSeries('52163-level-tidal_level-i-15_min-mAOD', [{ dateTime: dt1, value: 1.50 }]);
  seedSeries('E9094-level-stage-i-15_min-mAOD', [{ dateTime: dt1, value: 2.80 }]);

  const first = getTidalIntelligenceMemoized({ nowMs });
  const second = getTidalIntelligenceMemoized({ nowMs: nowMs + 10_000 });
  assert.strictEqual(first, second, 'memoized call within 60s with identical latest timestamps must return identical object');

  // New ingestion busts cache immediately even within 60s
  const dt2 = isoZ(nowMs);
  seedSeries('52163-level-tidal_level-i-15_min-mAOD', [
    { dateTime: dt1, value: 1.50 },
    { dateTime: dt2, value: 3.10 }
  ]);
  const third = getTidalIntelligenceMemoized({ nowMs: nowMs + 15_000 });
  assert.notStrictEqual(third, first, 'cache must bust immediately when a newer reading is ingested');
  assert.equal(third.dunball_tide_lock.status, 'TIDE_LOCKED');
});

test('5. Graceful degradation when constants are null or corrupt (never throws, stays contract-safe)', () => {
  resetTidalIntelligenceCache();
  const nowMs = Date.UTC(2026, 11, 2, 12, 0, 0);

  const nullConsts = getTidalIntelligenceMemoized({ nowMs, constants: null });
  assert.ok(nullConsts && typeof nullConsts === 'object');
  assert.equal(nullConsts.coastal_nowcast, null);
  assert.equal(nullConsts.dunball_tide_lock.next_lock, null);
  assert.equal(nullConsts.dunball_tide_lock.budget, null);

  resetTidalIntelligenceCache();
  const corruptConsts = getTidalIntelligenceMemoized({
    nowMs,
    constants: { v: 'bad', ilfa_pol45: { z0: 0, ab: [1] }, nowcast: { bad: true } }
  });
  // Either degrades gracefully to null or valid degraded object without throwing
  assert.ok(corruptConsts === null || typeof corruptConsts === 'object');
});

test('6. /api/status returns 200 promptly without blocking when 22/23 measures are seeded (E72439 missing) and fetch stalls 2s', async () => {
  db.prepare('DELETE FROM historical_telemetry').run();
  db.prepare('DELETE FROM telemetry').run();
  resetTidalIntelligenceCache();
  resetIncompleteSyncCooldown();

  const nowMs = Date.now();
  const dt = isoZ(Math.floor(nowMs / STEP_15M_MS) * STEP_15M_MS);
  const seeded22MeasureIds = [
    '52108-level-stage-i-15_min-mASD',
    '52109-level-stage-i-15_min-mASD',
    '52111-level-stage-i-15_min-mASD',
    '52162-level-stage-i-15_min-mAOD',
    '52118-level-stage-i-15_min-mAOD',
    '52127-level-stage-i-15_min-mAOD',
    '52116-level-stage-i-15_min-m',
    '52119-level-stage-i-15_min-mASD',
    '52233-level-stage-i-15_min-mAOD',
    '52234-level-downstage-i-15_min-mAOD',
    '52158-level-stage-i-15_min-mAOD',
    '52159-level-stage-i-15_min-mAOD',
    '52124-level-tidal_level-i-15_min-mAOD',
    '52163-level-tidal_level-i-15_min-mAOD',
    '52157-level-stage-i-15_min-mAOD',
    'E9531-level-stage-i-15_min-mAOD',
    'E9094-level-stage-i-15_min-mAOD',
    '52120-level-stage-i-15_min-mASD',
    '52152-level-stage-i-15_min-mASD',
    '52153-level-stage-i-15_min-mASD',
    '52155-level-sump_level-i-15_min-mAOD',
    '52106-level-tidal_level-i-15_min-mAOD'
  ];
  for (const mId of seeded22MeasureIds) {
    seedSeries(mId, [{ dateTime: dt, value: 1.50 }]);
  }

  const prevFetch = globalThis.fetch;
  let fetchCallCount = 0;
  const pendingResolvers = [];
  globalThis.fetch = () => {
    fetchCallCount++;
    return new Promise((resolve) => {
      const failResp = { ok: false, status: 503, json: async () => ({}) };
      const timer = setTimeout(() => resolve(failResp), 2000);
      pendingResolvers.push(() => {
        clearTimeout(timer);
        resolve(failResp);
      });
    });
  };

  try {
    const startMs = Date.now();
    const statusRes = await httpGet('/api/status');
    const elapsedMs = Date.now() - startMs;

    assert.equal(statusRes.status, 200);
    assert.ok(elapsedMs < 500, `Expected non-blocking /api/status (<500ms), took ${elapsedMs}ms`);
    assert.ok(fetchCallCount > 0, 'Expected background syncAllTelemetry() to be triggered');

    const payload = JSON.parse(statusRes.body);
    assert.equal(validateApiStatusPayload(payload).valid, true);
    assert.equal(payload.tidal_intelligence.coastal_nowcast.ilfracombe.health, 'MISSING');
  } finally {
    globalThis.fetch = prevFetch;
    while (pendingResolvers.length > 0) {
      pendingResolvers.shift()();
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
});
