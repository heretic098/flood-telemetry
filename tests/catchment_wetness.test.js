/**
 * Hermetic Integration & Unit Suite for Somerset Catchment Wetness & Runoff Readiness
 *
 * Covers:
 * - SSOT calibration tables, dynamic datum offsets, piecewise-linear percentiles,
 *   and even-k Math.round() median before band classification.
 * - Migration v24 (`historical_headwater_baseflow`) & strict upsert precedence guard.
 * - Cold-start empty DB (`status: 'unavailable'`, null fields — never 0 or DRY_LOW).
 * - Cold-start (<300 rows -> 370d) vs steady-state (45d) EA Hydrology CSV ingestion,
 *   quality/future/physical-bounds filtering, and mocked fetchFn.
 * - Live 15-min overlay across primary + alt_measure_ids, glitch-dropout filtering (>0.30m),
 *   calendar-UTC MIN (>=24 readings), and trailing-24h live min (<6h fresh).
 * - Partial reporting (1..3 feeders), all-4-stale (>24h), dynamic UTC year attribution.
 * - Cross-endpoint summary parity (/api/rainfall, /api/status, /api/topology, /api/summary.md).
 * - UKCEH COSMOS-UK 370d expansion, calibration_4yr nullable contract, and borehole 7d trend summary.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolated DB & camera buffer ([RULE-TEST-02]) BEFORE importing server.js
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catchment-wetness-test-'));
process.env.DB_PATH = path.join(tmpDir, 'telemetry.db');
process.env.CAMERA_BUFFER_DIR = path.join(tmpDir, 'camera_buffer');

const { server, db } = await import('../server.js');
const {
  STATION_REGISTRY,
  HEADWATER_FEEDER_ORDER,
  HEADWATER_WETNESS_CALIBRATION,
  COSMOS_WETNESS_CALIBRATION,
  CATCHMENT_WETNESS_BANDS,
  computeHeadwaterPercentile,
  computeCosmosVwcPercentile,
  computeRoundedMedianPercentile,
  classifyCatchmentWetnessBand
} = await import('../src/js/hydro_engine.js');
const {
  HEADWATER_COLD_START_LOOKBACK_DAYS,
  HEADWATER_STEADY_LOOKBACK_DAYS,
  buildHeadwaterHydrologyUrl,
  parseHeadwaterHydrologyCsv,
  upsertHeadwaterBaseflowRows,
  filterGlitchDropouts,
  pollHeadwaterBaseflow,
  computeCatchmentWetness
} = await import('../src/js/api/headwater_baseflow_ingest.js');
const {
  DEFAULT_COSMOS_LOOKBACK_DAYS,
  pollCosmosSoilMoisture,
  getSoilAndGroundwaterContext
} = await import('../src/js/cosmos_borehole_manager.js');
const {
  validateCatchmentWetness,
  validateSoilGroundwaterContext,
  validateApiRainfallPayload,
  validateApiStatusPayload,
  validateApiTopologyPayload,
  assertNoForbiddenKeys,
  FORBIDDEN_CALC_KEYS
} = await import('../src/js/contracts/index.js');

let appPort;
let appBaseUrl;

function httpGet(reqPath) {
  return new Promise((resolve, reject) => {
    http.get(`${appBaseUrl}${reqPath}`, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    }).on('error', reject);
  });
}

function clearWetnessTables() {
  db.prepare('DELETE FROM historical_headwater_baseflow').run();
  db.prepare('DELETE FROM historical_telemetry').run();
  db.prepare('DELETE FROM historical_rainfall').run();
  db.prepare('DELETE FROM cosmos_soil_moisture').run();
  db.prepare('DELETE FROM groundwater_boreholes').run();
  db.prepare('DELETE FROM external_context_sync').run();
  db.prepare('DELETE FROM telemetry').run();
}

test.before(async () => {
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      appPort = server.address().port;
      appBaseUrl = `http://127.0.0.1:${appPort}`;
      resolve();
    });
  });
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  try { db.close(); } catch { /* already closed */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('SSOT Calibration: dynamic datum offsets, piecewise-linear percentiles, even-k Math.round() median & band copy', () => {
  assert.deepEqual(HEADWATER_FEEDER_ORDER, ['52108', '52109', '52116', '52114']);
  for (const id of HEADWATER_FEEDER_ORDER) {
    assert.equal(
      HEADWATER_WETNESS_CALIBRATION[id].datum_offset_mAOD,
      STATION_REGISTRY[id].datum_offset_mAOD,
      `Datum offset for ${id} must match STATION_REGISTRY`
    );
  }

  // Exact knot checks
  assert.equal(computeHeadwaterPercentile(75.80, '52108'), 0);
  assert.equal(computeHeadwaterPercentile(75.50, '52108'), 0);
  assert.equal(computeHeadwaterPercentile(76.00, '52108'), 65);
  assert.equal(computeHeadwaterPercentile(76.98, '52108'), 100);
  assert.equal(computeHeadwaterPercentile(77.50, '52108'), 100);
  assert.equal(computeHeadwaterPercentile(null, '52108'), null);

  // Even-k median rounds with Math.round() BEFORE band classification
  assert.equal(computeRoundedMedianPercentile([64, 65]), 65);
  assert.equal(classifyCatchmentWetnessBand(computeRoundedMedianPercentile([64, 65])).code, 'WET_WINTER');
  assert.equal(computeRoundedMedianPercentile([24, 25]), 25);
  assert.equal(classifyCatchmentWetnessBand(computeRoundedMedianPercentile([24, 25])).code, 'TYPICAL');
  assert.equal(computeRoundedMedianPercentile([84, 85]), 85);
  assert.equal(classifyCatchmentWetnessBand(computeRoundedMedianPercentile([84, 85])).code, 'SATURATED');
  assert.equal(computeRoundedMedianPercentile([10, 20, 30, 80]), 25);
  assert.equal(computeRoundedMedianPercentile([]), null);

  // Softened DRY_LOW and SATURATED copy
  assert.match(CATCHMENT_WETNESS_BANDS.DRY_LOW.soak_summary, /low summer-level baseflow/i);
  assert.match(CATCHMENT_WETNESS_BANDS.SATURATED.soak_summary, /near winter highs/i);
  assert.equal(COSMOS_WETNESS_CALIBRATION.NWYKE.p50_pct, 44.7);
  assert.equal(computeCosmosVwcPercentile(44.7, 'NWYKE'), 50);
  assert.equal(computeCosmosVwcPercentile(38.5, 'SYDLG'), 50);
});

test('Cold-start empty DB: returns status=unavailable with null regime/median (never 0 or DRY_LOW)', () => {
  clearWetnessTables();
  const now = new Date('2026-12-29T12:00:00Z');
  const res = computeCatchmentWetness(db, { includeSeries: true, now });

  assert.equal(res.status, 'unavailable');
  assert.equal(res.is_civil_state_machine_entity, false);
  assert.equal(res.regime, null);
  assert.equal(res.regime_label, null);
  assert.equal(res.overview_pill_label, null);
  assert.equal(res.median_percentile, null);
  assert.equal(res.wet_feeders_count, 0);
  assert.equal(res.reporting_feeders_count, 0);
  assert.equal(res.total_feeders_count, 4);
  assert.deepEqual(res.series_365d, []);
  for (const feeder of res.feeders) {
    assert.equal(feeder.is_stale, true);
    assert.equal(feeder.latest_min_mAOD, null);
    assert.equal(feeder.latest_date, null);
    assert.equal(feeder.latest_percentile, null);
    assert.equal(feeder.band, null);
  }

  const check = validateCatchmentWetness(res, 'catchment_wetness', { requireSeries: true });
  assert.deepEqual(check.errors, []);
});

test('CSV Parser, Physical Bounds, Origin Lock, Cold-Start 370d vs Steady 45d & Upsert Precedence Guard', async () => {
  clearWetnessTables();
  const nowMs = Date.parse('2026-12-29T12:00:00Z');

  // Verify HTTPS origin lock on URL builder
  const url = buildHeadwaterHydrologyUrl('52108', { nowMs, lookbackDays: 370 });
  assert.ok(url.startsWith('https://environment.data.gov.uk/hydrology/id/measures/02c30d3b-'));
  assert.throws(() => buildHeadwaterHydrologyUrl('99999', { nowMs }), /Unsupported/);

  // CSV parsing rejects Missing, Suspect, future (> now + 2d), and out-of-bounds post-offset stages
  const csv = [
    'measure,dateTime,date,value,completeness,quality,qcode',
    'm1,2026-12-27T00:00:00,2026-12-27,0.310,Complete,Good,G',
    'm1,2026-12-28T00:00:00,2026-12-28,0.280,Complete,Missing,M',
    'm1,2026-12-28T00:00:00,2026-12-26,0.290,Complete,Suspect,S',
    'm1,2027-01-05T00:00:00,2027-01-05,0.300,Complete,Good,G', // > now + 2d
    'm1,2026-12-25T00:00:00,2026-12-25,-5.000,Complete,Good,G', // below invert - 0.10
    'm1,2026-12-24T00:00:00,2026-12-24,10.000,Complete,Good,G', // above MAX_ON_RECORD + 2.0
    'm1,2026-12-28T00:00:00,2026-12-28,0.320,Complete,Unchecked,U'
  ].join('\n');

  const parsed = parseHeadwaterHydrologyCsv(csv, '52108', nowMs);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.rejectedCount, 5);
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.rows[0].min_stage_mAOD, 76.00); // 0.310 + 75.69
  assert.equal(parsed.rows[1].min_stage_mAOD, 76.01); // 0.320 + 75.69

  // Strict upsert precedence guard: ea_hydrology_qualified overwrites ea_15m_live, NOT vice versa
  upsertHeadwaterBaseflowRows(db, [{
    station_id: '52108',
    obs_date: '2026-12-27',
    min_stage_mAOD: 75.95,
    raw_value: 0.26,
    source: 'ea_15m_live',
    quality: 'Provisional'
  }]);
  upsertHeadwaterBaseflowRows(db, [{
    station_id: '52108',
    obs_date: '2026-12-27',
    min_stage_mAOD: 76.02,
    raw_value: 0.33,
    source: 'ea_hydrology_qualified',
    quality: 'Good'
  }]);
  let row = db.prepare(
    "SELECT min_stage_mAOD, source FROM historical_headwater_baseflow WHERE station_id = '52108' AND obs_date = '2026-12-27'"
  ).get();
  assert.equal(row.source, 'ea_hydrology_qualified');
  assert.equal(row.min_stage_mAOD, 76.02);

  // Attempt ea_15m_live overwrite on same date -> MUST NOT overwrite
  upsertHeadwaterBaseflowRows(db, [{
    station_id: '52108',
    obs_date: '2026-12-27',
    min_stage_mAOD: 75.88,
    raw_value: 0.19,
    source: 'ea_15m_live',
    quality: 'Provisional'
  }]);
  row = db.prepare(
    "SELECT min_stage_mAOD, source FROM historical_headwater_baseflow WHERE station_id = '52108' AND obs_date = '2026-12-27'"
  ).get();
  assert.equal(row.source, 'ea_hydrology_qualified');
  assert.equal(row.min_stage_mAOD, 76.02);

  // Cold-start (<300 rows) triggers 370d fetch; >=300 rows triggers 45d fetch
  clearWetnessTables();
  const requestedUrls = [];
  const mockFetch = async (targetUrl, init) => {
    requestedUrls.push({ targetUrl, init });
    assert.equal(init.redirect, 'error');
    const is52108 = targetUrl.includes('02c30d3b-');
    const val = is52108 ? '0.320' : '0.200';
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => `date,value,quality\n2026-12-28,${val},Good\n`
    };
  };

  const coldRes = await pollHeadwaterBaseflow(db, { fetchFn: mockFetch, nowMs });
  assert.equal(coldRes.ok, true);
  assert.equal(coldRes.stations['52108'].lookbackDays, HEADWATER_COLD_START_LOOKBACK_DAYS);
  const expected370Since = new Date(nowMs - 370 * 86_400_000).toISOString().slice(0, 10);
  assert.ok(requestedUrls[0].targetUrl.includes(`mineq-date=${expected370Since}`));

  // Seed 305 rows for 52108 and verify steady-state 45d lookback for 52108 while others stay 370d
  const seedStmt = db.prepare(`
    INSERT OR REPLACE INTO historical_headwater_baseflow (station_id, obs_date, min_stage_mAOD, raw_value, source, quality)
    VALUES (?, ?, ?, ?, 'ea_hydrology_qualified', 'Good')
  `);
  db.transaction(() => {
    for (let i = 0; i < 305; i++) {
      const d = new Date(nowMs - i * 86_400_000).toISOString().slice(0, 10);
      seedStmt.run('52108', d, 75.95, 0.26);
    }
  })();

  requestedUrls.length = 0;
  const steadyRes = await pollHeadwaterBaseflow(db, { fetchFn: mockFetch, nowMs });
  assert.equal(steadyRes.stations['52108'].lookbackDays, HEADWATER_STEADY_LOOKBACK_DAYS);
  assert.equal(steadyRes.stations['52109'].lookbackDays, HEADWATER_COLD_START_LOOKBACK_DAYS);
});

test('Live 15m Overlay: alt_measure_ids, glitch-dropout filtering (>0.30m), trailing-24h midnight bias elimination & qualified precedence', () => {
  clearWetnessTables();

  // Right after UTC midnight (00:30Z on 2026-12-30):
  // Yesterday afternoon had lower baseflow (0.25 -> 75.94), while 00:00Z & 00:15Z today are receding (0.45 -> 76.14).
  // Trailing 24h min must pick 75.94 (not biased upward to 76.14), and ignore a single -0.45m glitch dropout!
  const now = new Date('2026-12-30T00:30:00Z');
  const nowMs = now.getTime();
  const insert15m = db.prepare(`
    INSERT INTO historical_telemetry (measure_id, date_time, value)
    VALUES (?, ?, ?)
  `);

  // Also test alt_measure_ids on 52116 (`52116-level-stage-i-15_min-mASD` instead of `-m`)
  db.transaction(() => {
    // 30 valid readings in trailing 24h for 52108 (primary measure_id) + 1 isolated glitch dropout at index 10
    for (let i = 0; i < 30; i++) {
      const ts = new Date(nowMs - (30 - i) * 15 * 60_000).toISOString();
      let rawVal = i >= 28 ? 0.45 : 0.31; // 76.14 after midnight vs 76.00 earlier in trailing 24h
      if (i === 5) rawVal = 0.25; // legitimate lower value 75.94 (adjacent 0.31 -> delta 0.06 <= 0.30, NOT a glitch!)
      if (i === 15) rawVal = -0.05; // isolated glitch dropout: 0.31 - (-0.05) = 0.36m > 0.30m below both neighbors -> MUST BE FILTERED!
      insert15m.run(STATION_REGISTRY['52108'].measure_id, ts, rawVal);
    }

    // Completed past date 2026-12-28 for 52116 using alt_measure_id (`-mASD`), 26 readings
    const alt52116 = STATION_REGISTRY['52116'].alt_measure_ids[0];
    for (let i = 0; i < 26; i++) {
      const ts = new Date(Date.parse('2026-12-28T06:00:00Z') + i * 15 * 60_000).toISOString();
      insert15m.run(alt52116, ts, 0.15); // 20.85 mAOD (P65)
    }
    // Trailing 24h for 52116 on alt_measure_id (26 readings)
    for (let i = 0; i < 26; i++) {
      const ts = new Date(nowMs - (26 - i) * 15 * 60_000).toISOString();
      insert15m.run(alt52116, ts, 0.15); // 20.85 mAOD (P65)
    }

    // Seed qualified row for 52108 on 2026-12-28 AND 15m live for 2026-12-28 -> qualified must win in series_365d
    for (let i = 0; i < 26; i++) {
      const ts = new Date(Date.parse('2026-12-28T06:00:00Z') + i * 15 * 60_000).toISOString();
      insert15m.run(STATION_REGISTRY['52108'].measure_id, ts, 0.22); // 75.91
    }
  })();

  upsertHeadwaterBaseflowRows(db, [{
    station_id: '52108',
    obs_date: '2026-12-28',
    min_stage_mAOD: 76.00,
    raw_value: 0.31,
    source: 'ea_hydrology_qualified',
    quality: 'Good'
  }]);

  // Verify standalone filterGlitchDropouts helper
  const filtered = filterGlitchDropouts([
    { ms: 0, stageMaod: 76.00 },
    { ms: 900_000, stageMaod: 75.65 }, // 0.35m below both neighbors -> dropped
    { ms: 1_800_000, stageMaod: 76.00 }
  ]);
  assert.equal(filtered.length, 2);

  // Only 2 feeders reporting (`52108` & `52116`) -> status === 'partial'
  const res = computeCatchmentWetness(db, { includeSeries: true, now });
  assert.equal(res.status, 'partial');
  assert.equal(res.reporting_feeders_count, 2);
  assert.match(res.soak_summary, /Partial coverage \(2\/4 Somerset feeders reporting: Upper Tone, Upper Parrett\)/);

  const f52108 = res.feeders.find(f => f.station_id === '52108');
  assert.equal(f52108.is_stale, false);
  assert.equal(f52108.latest_min_mAOD, 75.94, 'Trailing 24h min must ignore 75.64 glitch dropout and avoid 76.14 midnight bias');
  assert.equal(f52108.latest_date, '2026-12-30');

  const f52116 = res.feeders.find(f => f.station_id === '52116');
  assert.equal(f52116.is_stale, false);
  assert.equal(f52116.latest_min_mAOD, 20.85, 'Must read alt_measure_ids (-mASD) for 52116');
  assert.equal(f52116.latest_percentile, 65);
  assert.equal(f52116.band, 'WET_WINTER');

  // On 2026-12-28 in series_365d, qualified 76.00 beats live 75.91 for 52108
  const dec28 = res.series_365d.find(p => p.date === '2026-12-28');
  assert.ok(dec28);
  assert.equal(dec28.stations_mAOD['52108'], 76.00);
  assert.equal(dec28.stations_mAOD['52116'], 20.85);
});

test('All-4-stale (>24h / <24 trailing readings) returns status=stale with null regime/median & dynamic UTC year', () => {
  clearWetnessTables();
  // Seed qualified rows 5 days ago (outside 2-day fresh window) in 2027
  const now = new Date('2027-02-15T12:00:00Z');
  upsertHeadwaterBaseflowRows(db, [
    { station_id: '52108', obs_date: '2027-02-10', min_stage_mAOD: 76.00, raw_value: 0.31, source: 'ea_hydrology_qualified', quality: 'Good' },
    { station_id: '52109', obs_date: '2027-02-10', min_stage_mAOD: 16.97, raw_value: 0.39, source: 'ea_hydrology_qualified', quality: 'Good' },
    { station_id: '52116', obs_date: '2027-02-10', min_stage_mAOD: 20.85, raw_value: 0.15, source: 'ea_hydrology_qualified', quality: 'Good' },
    { station_id: '52114', obs_date: '2027-02-10', min_stage_mAOD: 14.91, raw_value: 0.18, source: 'ea_hydrology_qualified', quality: 'Good' }
  ]);

  // Add <24 readings in trailing 24h for 52108 -> still stale!
  const insert15m = db.prepare('INSERT INTO historical_telemetry (measure_id, date_time, value) VALUES (?, ?, ?)');
  for (let i = 0; i < 10; i++) {
    const ts = new Date(now.getTime() - (i + 1) * 15 * 60_000).toISOString();
    insert15m.run(STATION_REGISTRY['52108'].measure_id, ts, 0.31);
  }

  const res = computeCatchmentWetness(db, { includeSeries: true, now });
  assert.equal(res.status, 'stale');
  assert.equal(res.reporting_feeders_count, 0);
  assert.equal(res.wet_feeders_count, 0);
  assert.equal(res.median_percentile, null);
  assert.equal(res.regime, null);
  assert.equal(res.regime_label, null);
  assert.equal(res.overview_pill_label, null);
  assert.match(res.provenance.attribution, /database right 2027/);
  for (const f of res.feeders) {
    assert.equal(f.is_stale, true);
  }
  assert.deepEqual(validateCatchmentWetness(res, 'catchment_wetness', { requireSeries: true }).errors, []);
});

test('HTTP Endpoints & Cross-Endpoint Summary Parity (/api/rainfall, /api/status, /api/topology, /api/summary.md)', async () => {
  clearWetnessTables();
  const nowMs = Date.now();
  const todayStr = new Date(nowMs).toISOString().slice(0, 10);
  const yesterdayStr = new Date(nowMs - 86_400_000).toISOString().slice(0, 10);

  // Seed qualified rows for yesterday across all 4 feeders (live status via <=2 UTC day qualified rows)
  upsertHeadwaterBaseflowRows(db, [
    { station_id: '52108', obs_date: yesterdayStr, min_stage_mAOD: 76.00, raw_value: 0.31, source: 'ea_hydrology_qualified', quality: 'Good' },
    { station_id: '52109', obs_date: yesterdayStr, min_stage_mAOD: 16.97, raw_value: 0.39, source: 'ea_hydrology_qualified', quality: 'Good' },
    { station_id: '52116', obs_date: yesterdayStr, min_stage_mAOD: 20.85, raw_value: 0.15, source: 'ea_hydrology_qualified', quality: 'Good' },
    { station_id: '52114', obs_date: yesterdayStr, min_stage_mAOD: 14.91, raw_value: 0.18, source: 'ea_hydrology_qualified', quality: 'Good' }
  ]);

  // Seed 48 valid rainfall slots yesterday across 1 representative gauge per zone to test basin_rain_mm join
  const insertRain = db.prepare('INSERT INTO historical_rainfall (measure_id, date_time, rainfall_mm) VALUES (?, ?, ?)');
  const zoneMeasures = [
    '52100-rainfall-tipping_bucket_raingauge-t-15_min-mm', // tone_upland
    '52148-rainfall-tipping_bucket_raingauge-t-15_min-mm', // parrett_upland
    '52129-rainfall-tipping_bucket_raingauge-t-15_min-mm', // isle_upland
    '52147-rainfall-tipping_bucket_raingauge-t-15_min-mm'  // moors_lowland
  ];
  db.transaction(() => {
    for (const mId of zoneMeasures) {
      for (let i = 0; i < 48; i++) {
        const dt = `${yesterdayStr}T${String(Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}:00Z`;
        insertRain.run(mId, dt, i === 0 ? 4.0 : 0.0);
      }
    }
    // Seed 1 telemetry row so /api/status does not attempt live EA fetch
    db.prepare(`
      INSERT OR REPLACE INTO telemetry (measure_id, readings_json, updated_at)
      VALUES (?, ?, datetime('now'))
    `).run('52127-level-stage-i-15_min-mAOD', JSON.stringify([{ dateTime: new Date(nowMs).toISOString(), value: 4.4 }]));
  })();

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
  try {
    const [rainRes, statusRes, topoRes, brueRes, mdRes] = await Promise.all([
      httpGet('/api/rainfall'),
      httpGet('/api/status'),
      httpGet('/api/topology'),
      httpGet('/api/status?catchment=brue_sheppey'),
      httpGet('/api/summary.md')
    ]);

    assert.equal(rainRes.status, 200);
    assert.equal(statusRes.status, 200);
    assert.equal(topoRes.status, 200);
    assert.equal(brueRes.status, 200);
    assert.equal(mdRes.status, 200);

    const rainJson = JSON.parse(rainRes.body);
    const statusJson = JSON.parse(statusRes.body);
    const topoJson = JSON.parse(topoRes.body);
    const brueJson = JSON.parse(brueRes.body);

    assert.deepEqual(validateApiRainfallPayload(rainJson).errors, []);
    assert.deepEqual(validateApiStatusPayload(statusJson).errors, []);
    assert.deepEqual(validateApiTopologyPayload(topoJson).errors, []);
    assert.deepEqual(validateApiStatusPayload(brueJson).errors, []);

    assert.equal(rainJson.catchment_wetness.status, 'live');
    assert.equal(rainJson.catchment_wetness.median_percentile, 65);
    assert.equal(rainJson.catchment_wetness.regime, 'WET_WINTER');
    assert.ok(Array.isArray(rainJson.catchment_wetness.series_365d));
    const yPt = rainJson.catchment_wetness.series_365d.find(p => p.date === yesterdayStr);
    assert.ok(yPt);
    assert.equal(yPt.basin_rain_mm, 4.0);

    // Summary projection parity across /api/rainfall, /api/status & /api/topology
    assert.equal(statusJson.catchment_wetness.series_365d, undefined);
    assert.equal(topoJson.catchment_wetness.series_365d, undefined);

    const summaryKeys = [
      'status', 'calibration_window', 'is_civil_state_machine_entity',
      'regime', 'regime_label', 'overview_pill_label', 'soak_summary',
      'median_percentile', 'wet_feeders_count', 'reporting_feeders_count',
      'total_feeders_count', 'feeders'
    ];
    for (const k of summaryKeys) {
      assert.deepEqual(statusJson.catchment_wetness[k], rainJson.catchment_wetness[k], `status parity mismatch on ${k}`);
      assert.deepEqual(topoJson.catchment_wetness[k], rainJson.catchment_wetness[k], `topology parity mismatch on ${k}`);
    }
    assert.equal(
      statusJson.catchment_wetness.provenance.attribution,
      rainJson.catchment_wetness.provenance.attribution
    );
    assert.equal(brueJson.catchment_wetness, null, 'Non-Somerset catchment must set catchment_wetness to null');

    // /api/summary.md assertions
    assert.ok(mdRes.body.includes('Catchment Wetness (4-Year Headwater Baseflow, EA Archive):'));
    assert.ok(mdRes.body.includes('Wet Winter Ground — Fast Runoff (65th %ile across 4/4 Somerset feeders'));
    assert.ok(mdRes.body.includes('Hedley Byrne'));
    assert.ok(mdRes.body.includes('OGL v3.0'));
    assert.equal(/cumec|m3\/s|m³\/s|megalitre/i.test(mdRes.body), false);
    assert.equal(assertNoForbiddenKeys(rainJson, FORBIDDEN_CALC_KEYS).length, 0);
    assert.ok(todayStr); // keep referenced
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('UKCEH COSMOS-UK 370d lookback, calibration_4yr populated & nullable contract, and borehole 7d trend summary', async () => {
  clearWetnessTables();
  assert.equal(DEFAULT_COSMOS_LOOKBACK_DAYS, 370);

  // Empty DB -> calibration_4yr has null live fields (never 0 or DRY_LOW)
  const emptyCtx = getSoilAndGroundwaterContext(db, { nowMs: Date.now() });
  assert.deepEqual(validateSoilGroundwaterContext(emptyCtx).errors, []);
  for (const site of emptyCtx.cosmos_uk.sites) {
    assert.ok(site.calibration_4yr);
    assert.equal(site.calibration_4yr.latest_percentile, null);
    assert.equal(site.calibration_4yr.band_code, null);
    assert.equal(site.calibration_4yr.drying_label, null);
  }
  assert.equal(emptyCtx.dorset_boreholes.trend_summary_7d.reporting_count, 0);

  // Seed 10 rows (<300) and verify pollCosmosSoilMoisture triggers 370d lookback
  const requestedCosmosUrls = [];
  const mockCosmosFetch = async (url) => {
    requestedCosmosUrls.push(url);
    return { ok: false, status: 503 };
  };
  await pollCosmosSoilMoisture(db, { fetchFn: mockCosmosFetch, nowMs: Date.parse('2026-12-29T12:00:00Z') });
  assert.ok(
    requestedCosmosUrls.some(u => u.includes('2025-12-24T12:00:00Z/2026-12-29T12:00:00Z')),
    'Cold-start COSMOS poll must request 370d lookback'
  );

  // Seed COSMOS rows + Dorset boreholes with 7d deltas
  const nowMs = Date.parse('2026-12-29T12:00:00Z');
  const insertCosmos = db.prepare(`
    INSERT INTO cosmos_soil_moisture (site_id, observed_date, cosmos_vwc_pct, pe_mm, precip_mm, is_unchecked_qc_window)
    VALUES (?, ?, ?, ?, ?, 1)
  `);
  insertCosmos.run('NWYKE', '2026-12-28T00:00:00Z', 51.2, 0.4, 1.2); // P75 -> WET_WINTER
  insertCosmos.run('SYDLG', '2026-12-28T00:00:00Z', 38.5, 1.6, 0.0); // P50 -> TYPICAL

  const insertBh = db.prepare(`
    INSERT INTO groundwater_boreholes (station_id, measure_id, date_time, level_mAOD)
    VALUES (?, ?, ?, ?)
  `);
  insertBh.run('44239', '44239-level-groundwater-i-15_min-mAOD', '2026-12-29T11:45:00Z', 106.50);
  insertBh.run('44239', '44239-level-groundwater-i-15_min-mAOD', '2026-12-22T11:45:00Z', 106.10); // rising
  insertBh.run('44240', '44240-level-groundwater-i-15_min-mAOD', '2026-12-29T11:45:00Z', 127.00);
  insertBh.run('44240', '44240-level-groundwater-i-15_min-mAOD', '2026-12-22T11:45:00Z', 127.20); // falling

  const popCtx = getSoilAndGroundwaterContext(db, { nowMs });
  assert.deepEqual(validateSoilGroundwaterContext(popCtx).errors, []);
  const nwyke = popCtx.cosmos_uk.sites.find(s => s.site_id === 'NWYKE');
  const sydlg = popCtx.cosmos_uk.sites.find(s => s.site_id === 'SYDLG');
  assert.equal(nwyke.calibration_4yr.latest_percentile, 75);
  assert.equal(nwyke.calibration_4yr.band_code, 'WET_WINTER');
  assert.match(nwyke.calibration_4yr.drying_label, /Minimal drying/);
  assert.equal(sydlg.calibration_4yr.latest_percentile, 50);
  assert.equal(sydlg.calibration_4yr.band_code, 'TYPICAL');
  assert.match(sydlg.calibration_4yr.drying_label, /Moderate drying/);

  assert.equal(popCtx.dorset_boreholes.trend_summary_7d.rising_count, 1);
  assert.equal(popCtx.dorset_boreholes.trend_summary_7d.falling_count, 1);
  assert.equal(popCtx.dorset_boreholes.trend_summary_7d.summary_text, '1 rising, 1 falling over 7 days');
});
