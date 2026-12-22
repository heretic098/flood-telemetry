/**
 * Stage 1 Integration Tests: Migration v18, Met Office Pollers & API Routes (Issues #81 & #82)
 *
 * Hermetic ([RULE-TEST-02]): runs against an isolated temp SQLite database & camera buffer.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import Database from 'better-sqlite3';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'met-office-stage1-'));
process.env.DB_PATH = path.join(tmpDir, 'stage1_telemetry.db');
process.env.CAMERA_BUFFER_DIR = path.join(tmpDir, 'camera_buffer');
delete process.env.MET_OFFICE_NSWWS_API_KEY;
delete process.env.MET_OFFICE_SPOT_API_KEY;

const { server, db, pollerRegistry } = await import('../server.js');
const { runMigrations, MIGRATIONS } = await import('../src/js/db_migrations.js');
const {
  validateWeatherWarningsPayload,
  validateForecastPayload
} = await import('../src/js/contracts/index.js');
const {
  loadForecastPoints,
  ingestForecastRows,
  normalizeUtcHourIso
} = await import('../src/js/api/forecast_ingest.js');

let testServer = null;
let port = 0;

function httpGetJson(urlPath) {
  return new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}${urlPath}`, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(body);
        } catch (err) {
          reject(new Error(`Invalid JSON from ${urlPath}: ${err.message} (body: ${body.slice(0, 200)})`));
          return;
        }
        resolve({ statusCode: res.statusCode, headers: res.headers, json });
      });
    }).on('error', reject);
  });
}

test.before(async () => {
  testServer = http.createServer((req, res) => server.emit('request', req, res));
  await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
  port = testServer.address().port;
});

test.after(async () => {
  if (testServer) {
    await new Promise((resolve) => testServer.close(resolve));
  }
  if (db && db.open) {
    db.close();
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Migration v18 provisions weather_warnings and rainfall_forecasts cleanly and idempotently', () => {
  const cleanDb = new Database(':memory:');
  try {
    const finalVersion = runMigrations(cleanDb);
    assert.equal(finalVersion, 18);
    assert.equal(cleanDb.pragma('user_version', { simple: true }), 18);

    const tables = cleanDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => r.name);
    assert.ok(tables.includes('weather_warnings'), 'weather_warnings table must exist');
    assert.ok(tables.includes('rainfall_forecasts'), 'rainfall_forecasts table must exist');

    const wwCols = cleanDb.prepare('PRAGMA table_info(weather_warnings)').all().map((c) => c.name);
    assert.ok(wwCols.includes('catchment_id'));
    assert.ok(wwCols.includes('warning_id'));
    assert.ok(wwCols.includes('temporal_status'));

    const wwIndexes = cleanDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'weather_warnings'")
      .all()
      .map((r) => r.name);
    for (const idx of [
      'idx_weather_warnings_status_valid',
      'idx_weather_warnings_valid_from',
      'idx_weather_warnings_severity'
    ]) {
      assert.ok(wwIndexes.includes(idx), `Missing weather_warnings index ${idx}`);
    }

    const rfIndexes = cleanDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'rainfall_forecasts'")
      .all()
      .map((r) => r.name);
    for (const idx of [
      'idx_rainfall_forecasts_zone_run_target',
      'idx_rainfall_forecasts_model_run_time'
    ]) {
      assert.ok(rfIndexes.includes(idx), `Missing rainfall_forecasts index ${idx}`);
    }

    // Re-running migration v18 up() directly must be idempotent
    assert.doesNotThrow(() => {
      MIGRATIONS.find((m) => m.version === 18).up(cleanDb);
    });
  } finally {
    cleanDb.close();
  }
});

test('GET /api/health exposes met_office_nswws and met_office_spot pollers cleanly', async () => {
  const health = pollerRegistry.getHealthSnapshot();
  assert.ok(health.met_office_nswws, 'pollerRegistry must register met_office_nswws');
  assert.equal(health.met_office_nswws.interval_ms, 10 * 60 * 1000);
  assert.ok(health.met_office_spot, 'pollerRegistry must register met_office_spot');
  assert.equal(health.met_office_spot.interval_ms, 3 * 60 * 60 * 1000);

  const res = await httpGetJson('/api/health');
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.status, 'ok');
  assert.ok(res.json.pollers?.met_office_nswws, '/api/health must include pollers.met_office_nswws');
  assert.ok(res.json.pollers?.met_office_spot, '/api/health must include pollers.met_office_spot');
});

test('Empty DB degrades gracefully (200 OK, valid contracts) for /api/warnings/weather and /api/forecast', async () => {
  const wwRes = await httpGetJson('/api/warnings/weather');
  assert.equal(wwRes.statusCode, 200);
  assert.equal(wwRes.headers['cache-control'], 'public, max-age=60');
  const wwCheck = validateWeatherWarningsPayload(wwRes.json);
  assert.equal(wwCheck.valid, true, `Empty /api/warnings/weather failed contract: ${wwCheck.errors.join('; ')}`);
  assert.equal(wwRes.json.status, 'ok');
  assert.equal(wwRes.json.is_civil_state_machine_entity, false);
  assert.equal(wwRes.json.counts.total_current, 0);
  assert.deepEqual(wwRes.json.warnings, []);
  assert.match(wwRes.json.provenance.attribution, /Powered by Met Office data/);

  const fcRes = await httpGetJson('/api/forecast');
  assert.equal(fcRes.statusCode, 200);
  assert.equal(fcRes.headers['cache-control'], 'public, max-age=300');
  const fcCheck = validateForecastPayload(fcRes.json);
  assert.equal(fcCheck.valid, true, `Empty /api/forecast failed contract: ${fcCheck.errors.join('; ')}`);
  assert.equal(fcRes.json.status, 'unavailable');
  assert.equal(fcRes.json.point_count, 0);
  assert.equal(fcRes.json.basin, null);
  assert.equal(fcRes.json.zones, null);
  assert.equal(fcRes.json.dunball_estuary, null);
  assert.match(fcRes.json.provenance.attribution, /Powered by Met Office data/);
});

test('Seeded /api/warnings/weather and /api/forecast return valid payloads and /api/warnings does not collide', async () => {
  const nowHourMs = Math.floor(Date.now() / 3600000) * 3600000;
  const runIso = normalizeUtcHourIso(nowHourMs);
  const validFromIso = normalizeUtcHourIso(nowHourMs - 2 * 3600000);
  const validToIso = normalizeUtcHourIso(nowHourMs + 10 * 3600000);

  // Seed 1 Met Office weather warning
  db.prepare(`
    INSERT INTO weather_warnings (
      catchment_id, warning_id, warning_level, normalized_severity,
      hazards_json, raw_weather_type, is_dual_hazard, warning_status, temporal_status,
      headline, summary, affected_regions_json, affected_zones_json, zone_coverage_json,
      max_zone_coverage_pct, basin_overlap_km2, valid_from, valid_to, issued_at,
      public_url, last_seen_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'somerset',
    'nswws-test-001',
    'AMBER',
    2,
    JSON.stringify(['Rain', 'Wind']),
    'Rain and Wind',
    1,
    'ACTIVE',
    'ACTIVE_NOW',
    'Amber warning of rain and wind affecting Somerset',
    'Heavy rain and strong gusts expected across the Somerset Levels.',
    JSON.stringify(['South West England']),
    JSON.stringify(['tone_upland', 'moors_lowland']),
    JSON.stringify({
      tone_upland: { zone_id: 'tone_upland', label: 'River Tone Upland', catchment_id: 'somerset', overlap_cells: 180, total_cells: 400, overlap_km2: 180, coverage_pct: 45.0 },
      parrett_upland: { zone_id: 'parrett_upland', label: 'River Parrett & Yeo Upland', catchment_id: 'somerset', overlap_cells: 48, total_cells: 400, overlap_km2: 48, coverage_pct: 12.0 },
      isle_upland: { zone_id: 'isle_upland', label: 'River Isle Upland', catchment_id: 'somerset', overlap_cells: 0, total_cells: 300, overlap_km2: 0, coverage_pct: 0 },
      moors_lowland: { zone_id: 'moors_lowland', label: 'Lowland Moors & Sowy/KSD', catchment_id: 'somerset', overlap_cells: 402, total_cells: 670, overlap_km2: 402, coverage_pct: 60.0 }
    }),
    60.0,
    630.0,
    validFromIso,
    validToIso,
    validFromIso,
    'https://weather.metoffice.gov.uk/warnings-and-advice/uk-warnings',
    runIso
  );

  // Seed 1 distinct EA Flood Warning to prove /api/warnings does NOT collide with /api/warnings/weather
  db.prepare(`
    INSERT INTO ea_warning_events (
      warning_id, target_area_notation, area_name, severity_level, severity_label,
      time_raised, narrative, trigger_snapshot_json, associated_roads_json, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'ea-test-001',
    '112WAFSM1',
    'River Tone at Taunton',
    3,
    'Flood Alert',
    validFromIso,
    'EA flood alert for testing route separation.',
    JSON.stringify({}),
    JSON.stringify([]),
    'ACTIVE'
  );

  // Seed 16-point 48h forecast run
  const { points } = loadForecastPoints();
  assert.equal(points.length, 16);
  const rows = [];
  for (const pt of points) {
    for (let h = 0; h < 48; h++) {
      rows.push({
        point_id: pt.point_id,
        model_run_time: runIso,
        target_time: normalizeUtcHourIso(nowHourMs + h * 3600000),
        catchment_id: pt.catchment_id,
        zone_id: pt.zone_id,
        lead_hours: h,
        precip_mm: pt.zone_id === 'tone_upland' ? 1.5 : 0.5,
        precip_rate_mm_hr: pt.zone_id === 'tone_upland' ? 1.5 : 0.5,
        precip_prob_pct: 70,
        snow_mm: 0,
        screen_temp_c: 7.5,
        mslp_hpa: 1004.2,
        wind_speed_10m_ms: pt.point_id === '52163' ? 11.4 : 6.2,
        wind_dir_deg: 245,
        wind_gust_10m_ms: pt.point_id === '52163' ? 17.8 : 10.1,
        weather_code: 12,
        fetched_at: runIso
      });
    }
  }
  const ingestRes = ingestForecastRows(db, rows);
  assert.equal(ingestRes.inserted, 16 * 48);

  // Verify /api/warnings/weather
  const wwRes = await httpGetJson('/api/warnings/weather');
  assert.equal(wwRes.statusCode, 200);
  const wwCheck = validateWeatherWarningsPayload(wwRes.json);
  assert.equal(wwCheck.valid, true, `Seeded /api/warnings/weather failed contract: ${wwCheck.errors.join('; ')}`);
  assert.equal(wwRes.json.counts.active_now, 1);
  assert.equal(wwRes.json.counts.dual_hazard, 1);
  assert.equal(wwRes.json.counts.highest_level, 'AMBER');
  assert.equal(wwRes.json.warnings[0].warning_id, 'nswws-test-001');
  assert.equal(wwRes.json.warnings[0].catchment_id, 'somerset');
  assert.equal(wwRes.json.warnings[0].temporal_status, 'ACTIVE_NOW');

  // Verify /api/warnings still returns EA warnings without collision
  const eaRes = await httpGetJson('/api/warnings');
  assert.equal(eaRes.statusCode, 200);
  assert.equal(eaRes.json.status, 'ok');
  assert.equal(eaRes.json.count, 1);
  assert.equal(eaRes.json.warnings[0].target_area_notation, '112WAFSM1');
  assert.equal(eaRes.json.warnings[0].warning_id, 'ea-test-001');

  // Verify /api/forecast
  const fcRes = await httpGetJson('/api/forecast');
  assert.equal(fcRes.statusCode, 200);
  const fcCheck = validateForecastPayload(fcRes.json);
  assert.equal(fcCheck.valid, true, `Seeded /api/forecast failed contract: ${fcCheck.errors.join('; ')}`);
  assert.equal(fcRes.json.status, 'live');
  assert.equal(fcRes.json.point_count, 16);
  assert.ok(fcRes.json.basin, 'basin summary must be populated');
  assert.ok(fcRes.json.zones?.tone_upland, 'tone_upland summary must be populated');
  assert.ok(fcRes.json.dunball_estuary, 'dunball_estuary block must be populated');
  assert.equal(fcRes.json.dunball_estuary.point_id, '52163');
  assert.equal(fcRes.json.dunball_estuary.hourly.length, 48);
});
