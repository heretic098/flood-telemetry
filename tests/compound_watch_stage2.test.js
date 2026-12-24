/**
 * Hermetic Clean-Room Test Suite: Issue #110 Stage 2
 * Compound Watch (3rd Rainfall Factor) & Dunball Estuary Surge Weather Context
 *
 * Covers [RULE-TEST-02], [RULE-CALC-01], [RULE-THRESH-01], [RULE-SSOT-01], [RULE-PAR-01], [RULE-HUM-01]:
 * 1. data/tidal_constants.json SSOT audit (rain_48h_mm = 30, coastal_weather_context heuristics, TIER_4_ADVISORY_HEURISTIC)
 * 2. 3-of-3 Compound Watch (>= 30 mm across max of all 4 zones -> flag: true, data_complete: true)
 * 3. Sub-threshold 27 mm < 30 mm (met: false, data_complete: true, watch_active preserved)
 * 4. Honest-null degradation on missing, stale (> 6h), partial (< 44h / partial_48h), or non-live forecasts
 * 5. Dunball coastal_weather_context: onshore W/SW + <= 1000 hPa (true), offshore Easterly (false),
 *    deep low (<= 990 hPa + >= 8 m/s onshore -> true), low-water-only gale outside +/- 3h HW (false),
 *    stale/missing Dunball rows (null), and 100% POL45_ASTRONOMICAL_ONLY budget immutability
 * 6. UI hook parity with formatDunballWeatherNote() & frozen contract forbidden-key rejections
 * 7. End-to-end clean-room HTTP /api/status <-> /api/topology deep-equal parity via SQLite rainfall_forecasts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

// Hermetic isolated DB & camera buffer ([RULE-TEST-02]). Must be set before importing server.js.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compound-stage2-'));
process.env.DB_PATH = path.join(tmpDir, 'telemetry.db');
process.env.CAMERA_BUFFER_DIR = path.join(tmpDir, 'camera_buffer');

const {
  server,
  db,
  getTidalIntelligenceMemoized,
  resetTidalIntelligenceCache
} = await import('../server.js');
const {
  evaluateCompoundSetup,
  buildCoastalWeatherContext,
  buildDunballTideLock,
  buildTidalIntelligence,
  createPol45Predictor
} = await import('../src/js/tidal_intelligence.js');
const {
  RAINFALL_FORECAST_CATCHMENT_IDS,
  validateTidalIntelligence,
  validateApiStatusPayload,
  validateApiTopologyPayload,
  assertTidalIntelligenceParity
} = await import('../src/js/contracts/index.js');
const {
  loadForecastPoints,
  getForecastSnapshot
} = await import('../src/js/api/forecast_ingest.js');
const {
  formatDunballWeatherNote
} = await import('../src/js/modules/met_office_ui.js');

const CONSTANTS = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), 'data', 'tidal_constants.json'), 'utf8')
);

const STEP_15M_MS = 15 * 60000;
const HOUR_MS = 3600000;

const originalFetch = globalThis.fetch;
let baseUrl = '';

function isoZ(ms) {
  return new Date(Math.round(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
}

function httpGet(reqPath) {
  return new Promise((resolve, reject) => {
    http.get(`${baseUrl}${reqPath}`, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    }).on('error', reject);
  });
}

function makeVaryingSeries(nowMs, baseVal, hoursBack = 16) {
  const out = [];
  const endMs = Math.floor(nowMs / STEP_15M_MS) * STEP_15M_MS;
  for (let t = endMs - hoursBack * HOUR_MS; t <= endMs; t += STEP_15M_MS) {
    const wiggle = ((t / STEP_15M_MS) % 2 === 0) ? 0.01 : 0;
    out.push({ dateTime: isoZ(t), value: Number((baseVal + wiggle).toFixed(3)) });
  }
  return out;
}

function makeZoneSummary(zoneId, mean48h, overrides = {}) {
  return {
    zone_id: zoneId,
    point_count: 3,
    next_24h_mm: { mean: Number((mean48h / 2).toFixed(1)), min: Number((mean48h / 2).toFixed(1)), max: Number((mean48h / 2).toFixed(1)) },
    next_48h_mm: { mean: mean48h, min: mean48h, max: mean48h },
    covered_hours_24h: 24,
    covered_hours_48h: 48,
    partial_24h: false,
    partial_48h: false,
    partial: false,
    stale: false,
    ...overrides
  };
}

function makeMockForecast(nowMs, zoneMeans = {}, overrides = {}) {
  const runTime = isoZ(nowMs - 2 * HOUR_MS);
  const means = {
    tone_upland: zoneMeans.tone_upland ?? 12.0,
    parrett_upland: zoneMeans.parrett_upland ?? 14.0,
    isle_upland: zoneMeans.isle_upland ?? 11.0,
    moors_lowland: zoneMeans.moors_lowland ?? 9.5
  };
  return {
    status: 'live',
    catchment_id: 'somerset',
    model_run_time: runTime,
    fetched_at: isoZ(nowMs - 30 * 60000),
    run_age_hours: 2.0,
    stale: false,
    partial: false,
    partial_24h: false,
    partial_48h: false,
    basin: { covered_hours_48h: 48, partial: false, partial_48h: false },
    zones: {
      tone_upland: makeZoneSummary('tone_upland', means.tone_upland),
      parrett_upland: makeZoneSummary('parrett_upland', means.parrett_upland),
      isle_upland: makeZoneSummary('isle_upland', means.isle_upland),
      moors_lowland: makeZoneSummary('moors_lowland', means.moors_lowland)
    },
    dunball_estuary: null,
    ...overrides
  };
}

function findSpringWindowNowMs() {
  const hinkPred = createPol45Predictor(CONSTANTS, 'hink_pol45');
  const step = 30 * 60000;
  let bestT = Date.parse('2026-03-20T06:00:00Z');
  let bestY = -Infinity;
  for (let t = Date.parse('2026-03-19T00:00:00Z'); t <= Date.parse('2026-03-22T00:00:00Z'); t += step) {
    const y = hinkPred.predict(t);
    if (y > bestY) {
      bestY = y;
      bestT = t;
    }
  }
  return Math.floor(bestT / HOUR_MS) * HOUR_MS;
}

function seedTelemetryMeasure(measureId, ascItems) {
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

function seedForecastRunInDb({
  nowMs,
  modelRunTime,
  zoneTotals48h,
  hoursCount = 48,
  dunballWeatherFn
}) {
  const points = loadForecastPoints().points;
  const anchorHourMs = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  const fetchedAt = isoZ(nowMs - 10 * 60000);
  const insertStmt = db.prepare(`
    INSERT OR REPLACE INTO rainfall_forecasts (
      point_id, model_run_time, target_time, fetched_at, catchment_id, zone_id, lead_hours,
      precip_mm, precip_rate_mm_hr, precip_prob_pct, snow_mm, screen_temp_c,
      mslp_hpa, wind_speed_10m_ms, wind_dir_deg, wind_gust_10m_ms, weather_code
    ) VALUES (?, ?, ?, ?, 'somerset', ?, ?, ?, ?, ?, 0, 9.5, ?, ?, ?, ?, 12)
  `);

  const tx = db.transaction(() => {
    for (const pt of points) {
      const total48 = zoneTotals48h[pt.zone_id] ?? 10.0;
      const perHour = Number((total48 / hoursCount).toFixed(4));
      for (let h = 0; h < hoursCount; h++) {
        const targetMs = anchorHourMs + h * HOUR_MS;
        const targetIso = new Date(targetMs).toISOString();
        const wx = pt.point_id === '52163' && typeof dunballWeatherFn === 'function'
          ? dunballWeatherFn(targetMs, h)
          : { mslp_hpa: 1014.0, wind_speed_10m_ms: 5.0, wind_dir_deg: 240, wind_gust_10m_ms: 8.0 };
        insertStmt.run(
          pt.point_id,
          modelRunTime,
          targetIso,
          fetchedAt,
          pt.zone_id,
          h,
          perHour,
          perHour,
          70,
          wx.mslp_hpa,
          wx.wind_speed_10m_ms,
          wx.wind_dir_deg,
          wx.wind_gust_10m_ms
        );
      }
    }
  });
  tx();
}

test.before(async () => {
  globalThis.fetch = async () => ({
    ok: false,
    status: 503,
    json: async () => ({})
  });

  await new Promise((resolve) => {
    server.listen(0, () => {
      baseUrl = `http://localhost:${server.address().port}`;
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

test('1. data/tidal_constants.json defines 30 mm TIER_4_ADVISORY_HEURISTIC rainfall & Dunball coastal_weather_context constants ([RULE-SSOT-01], [RULE-THRESH-01])', () => {
  assert.equal(CONSTANTS.compound.rain_48h_mm, 30);
  assert.equal(CONSTANTS.compound.threshold_tier, 'TIER_4_ADVISORY_HEURISTIC');
  assert.equal(CONSTANTS.compound.advisory_only, true);
  assert.equal(typeof CONSTANTS.compound.provenance_note, 'string');
  assert.ok(CONSTANTS.compound.provenance_note.length >= 20);

  const cw = CONSTANTS.coastal_weather_context;
  assert.ok(cw && typeof cw === 'object');
  assert.equal(cw.onshore_min_deg, 200);
  assert.equal(cw.onshore_max_deg, 290);
  assert.equal(cw.hw_window_hours, 3);
  assert.equal(cw.wind_speed_ms, 11);
  assert.equal(cw.wind_gust_ms, 18);
  assert.equal(cw.mslp_hpa, 1000);
  assert.equal(cw.deep_mslp_hpa, 990);
  assert.equal(cw.deep_wind_speed_ms, 8);
  assert.equal(cw.threshold_tier, 'TIER_4_ADVISORY_HEURISTIC');
  assert.equal(cw.advisory_only, true);

  assert.deepEqual(RAINFALL_FORECAST_CATCHMENT_IDS, [
    'tone_upland',
    'parrett_upland',
    'isle_upland',
    'moors_lowland'
  ]);
});

test('2. evaluateCompoundSetup: 3-of-3 Compound Watch (>= 30 mm across max of 4 zones) vs 27 mm sub-threshold vs stale/partial (< 44h) honest-null fallback', () => {
  const nowMs = Date.parse('2026-12-22T12:00:00Z');
  const elevatedSeries = {
    E9094: makeVaryingSeries(nowMs, 3.25),
    '52127': makeVaryingSeries(nowMs, 5.95),
    '52118': makeVaryingSeries(nowMs, 7.22)
  };
  const springBudget = { total_lock_48h: 16.4 };

  // Case A: All 3 factors met — isle_upland (34.6 mm) wins max across all 4 zones -> flag: true, data_complete: true
  const forecast3of3 = makeMockForecast(nowMs, {
    tone_upland: 24.2,
    parrett_upland: 29.8,
    isle_upland: 34.6,
    moors_lowland: 18.5
  });
  const res3of3 = evaluateCompoundSetup({
    nowMs,
    series: elevatedSeries,
    budget: springBudget,
    constants: CONSTANTS,
    forecast: forecast3of3
  });
  assert.equal(res3of3.flag, true);
  assert.equal(res3of3.met_count, 3);
  assert.equal(res3of3.data_complete, true);
  assert.equal(res3of3.watch_active, true);
  assert.equal(res3of3.advisory_only, true);

  const rain3of3 = res3of3.conditions.find((c) => c.id === 'heavy_catchment_rainfall_forecast');
  assert.equal(rain3of3.met, true);
  assert.equal(rain3of3.observed_value, 34.6);
  assert.equal(rain3of3.threshold_value, 30);
  assert.equal(rain3of3.data_source, 'MET_OFFICE_DATAHUB_SPOT');
  assert.equal(rain3of3.threshold_tier, 'TIER_4_ADVISORY_HEURISTIC');
  assert.equal(rain3of3.advisory_only, true);
  assert.equal(rain3of3.evidence.length, 4);
  assert.deepEqual(
    rain3of3.evidence.map((e) => ({ id: e.id, value: e.value, met: e.met })),
    [
      { id: 'tone_upland', value: 24.2, met: false },
      { id: 'parrett_upland', value: 29.8, met: false },
      { id: 'isle_upland', value: 34.6, met: true },
      { id: 'moors_lowland', value: 18.5, met: false }
    ]
  );

  // Boundary check: exact 30.0 mm on moors_lowland -> met: true
  const resExact30 = evaluateCompoundSetup({
    nowMs,
    series: elevatedSeries,
    budget: springBudget,
    constants: CONSTANTS,
    forecast: makeMockForecast(nowMs, {
      tone_upland: 19.0,
      parrett_upland: 21.0,
      isle_upland: 25.0,
      moors_lowland: 30.0
    })
  });
  assert.equal(resExact30.flag, true);
  assert.equal(resExact30.conditions[1].met, true);
  assert.equal(resExact30.conditions[1].observed_value, 30);

  // Case B: 27 mm < 30 mm (Tone sub-alert empirical check) -> met: false, data_complete: true, watch_active: true, flag: false
  const res27mm = evaluateCompoundSetup({
    nowMs,
    series: elevatedSeries,
    budget: springBudget,
    constants: CONSTANTS,
    forecast: makeMockForecast(nowMs, {
      tone_upland: 27.0,
      parrett_upland: 22.4,
      isle_upland: 21.0,
      moors_lowland: 16.2
    })
  });
  assert.equal(res27mm.flag, false);
  assert.equal(res27mm.met_count, 2);
  assert.equal(res27mm.data_complete, true);
  assert.equal(res27mm.watch_active, true);
  assert.equal(res27mm.conditions[1].met, false);
  assert.equal(res27mm.conditions[1].observed_value, 27);

  // Case C: Stale forecast (> 6h model run age) -> met: null, observed_value: null, data_complete: false (never silently false)
  const staleForecast = makeMockForecast(
    nowMs,
    { tone_upland: 42.0, parrett_upland: 38.0, isle_upland: 36.0, moors_lowland: 31.0 },
    { model_run_time: isoZ(nowMs - 7.5 * HOUR_MS), run_age_hours: 7.5, stale: true, status: 'stale' }
  );
  const resStale = evaluateCompoundSetup({
    nowMs,
    series: elevatedSeries,
    budget: springBudget,
    constants: CONSTANTS,
    forecast: staleForecast
  });
  assert.equal(resStale.flag, false);
  assert.equal(resStale.data_complete, false);
  assert.equal(resStale.watch_active, true);
  assert.equal(resStale.conditions[1].met, null);
  assert.equal(resStale.conditions[1].observed_value, null);
  assert.deepEqual(resStale.conditions[1].evidence, []);

  // Also test stale by model_run_time elapsed > 6h even if caller snapshot had stale: false
  const agedOutForecast = makeMockForecast(
    nowMs,
    { tone_upland: 40.0, parrett_upland: 40.0, isle_upland: 40.0, moors_lowland: 40.0 },
    { model_run_time: isoZ(nowMs - 6.5 * HOUR_MS), run_age_hours: 5.5 }
  );
  const resAgedOut = evaluateCompoundSetup({
    nowMs,
    series: elevatedSeries,
    budget: springBudget,
    constants: CONSTANTS,
    forecast: agedOutForecast
  });
  assert.equal(resAgedOut.conditions[1].met, null);
  assert.equal(resAgedOut.data_complete, false);

  // Case D: Partial 48h horizon (< 44h covered / partial_48h: true) -> met: null, data_complete: false
  const partialForecast = makeMockForecast(
    nowMs,
    { tone_upland: 35.0, parrett_upland: 35.0, isle_upland: 35.0, moors_lowland: 35.0 },
    { status: 'partial', partial: true, partial_48h: true }
  );
  const resPartial = evaluateCompoundSetup({
    nowMs,
    series: elevatedSeries,
    budget: springBudget,
    constants: CONSTANTS,
    forecast: partialForecast
  });
  assert.equal(resPartial.conditions[1].met, null);
  assert.equal(resPartial.conditions[1].observed_value, null);
  assert.equal(resPartial.data_complete, false);

  // Single zone under-covered (< 44h) even if top-level says live -> degrades to met: null
  const zoneUnderCovered = makeMockForecast(nowMs, {
    tone_upland: 35.0,
    parrett_upland: 35.0,
    isle_upland: 35.0,
    moors_lowland: 35.0
  });
  zoneUnderCovered.zones.isle_upland.covered_hours_48h = 38;
  const resZoneUnder = evaluateCompoundSetup({
    nowMs,
    series: elevatedSeries,
    budget: springBudget,
    constants: CONSTANTS,
    forecast: zoneUnderCovered
  });
  assert.equal(resZoneUnder.conditions[1].met, null);
  assert.equal(resZoneUnder.data_complete, false);
});

test('3. Dunball coastal_weather_context: onshore W/SW low-pressure, gust trigger, deep low (<= 990 hPa + >= 8 m/s), offshore Easterly rejection, low-water exclusion, and astronomical budget immutability ([RULE-CALC-01])', () => {
  const nowMs = findSpringWindowNowMs();
  const baseSeries = {
    E9094: makeVaryingSeries(nowMs, 3.25),
    '52127': makeVaryingSeries(nowMs, 5.95),
    '52118': makeVaryingSeries(nowMs, 7.20),
    '52163': [{ dateTime: isoZ(nowMs), value: 4.80 }]
  };

  // Baseline lock without any weather forecast
  const baselineTi = buildTidalIntelligence({
    nowMs,
    series: baseSeries,
    constants: CONSTANTS,
    forecast: null
  });
  assert.equal(validateTidalIntelligence(baselineTi).valid, true);
  assert.equal(baselineTi.dunball_tide_lock.coastal_weather_context.surge_weather_risk, null);
  assert.equal(formatDunballWeatherNote(baselineTi), '');

  const buildHourlyRows = (rowBuilder) => {
    const hourly = [];
    for (let h = 0; h < 48; h++) {
      const tMs = nowMs + h * HOUR_MS;
      hourly.push({
        target_time: isoZ(tMs),
        ...rowBuilder(tMs, h)
      });
    }
    return hourly;
  };

  // Case A: Onshore WSW (245 deg), wind 12.5 m/s, gust 19.0 m/s, pressure 996 hPa -> surge_weather_risk: true
  const onshoreForecast = makeMockForecast(
    nowMs,
    { tone_upland: 33.5, parrett_upland: 31.2, isle_upland: 28.0, moors_lowland: 22.0 },
    {
      dunball_estuary: {
        point_id: '52163',
        hourly: buildHourlyRows(() => ({
          mslp_hpa: 996.0,
          wind_speed_10m_ms: 12.5,
          wind_dir_deg: 245,
          wind_gust_10m_ms: 19.0
        }))
      }
    }
  );
  const onshoreTi = buildTidalIntelligence({
    nowMs,
    series: baseSeries,
    constants: CONSTANTS,
    forecast: onshoreForecast
  });
  const vOnshore = validateTidalIntelligence(onshoreTi);
  assert.equal(vOnshore.valid, true, vOnshore.errors.join('; '));

  const cwOnshore = onshoreTi.dunball_tide_lock.coastal_weather_context;
  assert.equal(cwOnshore.advisory_only, true);
  assert.equal(cwOnshore.threshold_tier, 'TIER_4_ADVISORY_HEURISTIC');
  assert.equal(cwOnshore.data_source, 'MET_OFFICE_DATAHUB_SPOT');
  assert.equal(cwOnshore.surge_weather_risk, true);
  assert.equal(cwOnshore.min_mslp_hpa, 996);
  assert.equal(cwOnshore.peak_onshore_wind_ms, 12.5);
  assert.equal(cwOnshore.peak_onshore_gust_ms, 19);
  assert.equal(cwOnshore.peak_onshore_wind_dir_deg, 245);
  assert.equal(cwOnshore.wind_dir_label, 'WSW');
  assert.ok(typeof cwOnshore.coincident_hw_at === 'string' && cwOnshore.coincident_hw_at.endsWith('Z'));

  // Verify 100% UI hook match in formatDunballWeatherNote (12.5 m/s -> 28 mph WSW, 996 hPa)
  const uiNote = formatDunballWeatherNote(onshoreTi);
  assert.equal(
    uiNote,
    'Weather note: Onshore wind (28 mph WSW) and low pressure (996 hPa) forecast near high water — tide times above are astronomical only.'
  );

  // [RULE-CALC-01] Budget & next_lock MUST remain 100% POL45_ASTRONOMICAL_ONLY (zero synthetic surge or lock minutes added)
  assert.equal(onshoreTi.dunball_tide_lock.budget.data_source, 'POL45_ASTRONOMICAL_ONLY');
  assert.equal(onshoreTi.dunball_tide_lock.budget.weather_added_lock_h, 0);
  assert.deepEqual(onshoreTi.dunball_tide_lock.budget, baselineTi.dunball_tide_lock.budget);
  assert.deepEqual(onshoreTi.dunball_tide_lock.next_lock, baselineTi.dunball_tide_lock.next_lock);

  // Case B: Offshore Easterly wind (90 deg, 16 m/s, gust 24 m/s, 984 hPa) -> surge_weather_risk: false
  const offshoreForecast = makeMockForecast(nowMs, {}, {
    dunball_estuary: {
      point_id: '52163',
      hourly: buildHourlyRows(() => ({
        mslp_hpa: 984.0,
        wind_speed_10m_ms: 16.0,
        wind_dir_deg: 90,
        wind_gust_10m_ms: 24.0
      }))
    }
  });
  const offshoreTi = buildTidalIntelligence({
    nowMs,
    series: baseSeries,
    constants: CONSTANTS,
    forecast: offshoreForecast
  });
  assert.equal(validateTidalIntelligence(offshoreTi).valid, true);
  assert.equal(offshoreTi.dunball_tide_lock.coastal_weather_context.surge_weather_risk, false);
  assert.equal(offshoreTi.dunball_tide_lock.coastal_weather_context.min_mslp_hpa, 984);
  assert.equal(offshoreTi.dunball_tide_lock.coastal_weather_context.peak_onshore_wind_ms, null);
  assert.equal(formatDunballWeatherNote(offshoreTi), '');

  // Case C: Deep low (988 hPa <= 990 hPa) + moderate onshore wind (8.5 m/s >= 8 m/s, < 11 m/s, gust 13 m/s < 18 m/s) -> true
  const deepLowForecast = makeMockForecast(nowMs, {}, {
    dunball_estuary: {
      point_id: '52163',
      hourly: buildHourlyRows(() => ({
        mslp_hpa: 988.0,
        wind_speed_10m_ms: 8.5,
        wind_dir_deg: 260,
        wind_gust_10m_ms: 13.0
      }))
    }
  });
  const deepLowTi = buildTidalIntelligence({
    nowMs,
    series: baseSeries,
    constants: CONSTANTS,
    forecast: deepLowForecast
  });
  assert.equal(validateTidalIntelligence(deepLowTi).valid, true);
  assert.equal(deepLowTi.dunball_tide_lock.coastal_weather_context.surge_weather_risk, true);
  assert.equal(deepLowTi.dunball_tide_lock.coastal_weather_context.wind_dir_label, 'W');

  // Case D: Gust-triggered onshore threshold (wind 9.5 m/s < 11, gust 18.5 m/s >= 18, mslp 999 hPa <= 1000) -> true
  const gustForecast = makeMockForecast(nowMs, {}, {
    dunball_estuary: {
      point_id: '52163',
      hourly: buildHourlyRows(() => ({
        mslp_hpa: 999.0,
        wind_speed_10m_ms: 9.5,
        wind_dir_deg: 225,
        wind_gust_10m_ms: 18.5
      }))
    }
  });
  const gustTi = buildTidalIntelligence({
    nowMs,
    series: baseSeries,
    constants: CONSTANTS,
    forecast: gustForecast
  });
  assert.equal(gustTi.dunball_tide_lock.coastal_weather_context.surge_weather_risk, true);
  assert.equal(gustTi.dunball_tide_lock.coastal_weather_context.wind_dir_label, 'SW');

  // Case E: Strong onshore gale ONLY at low water (outside +/- 3h of every HW) -> surge_weather_risk: false
  const fixedHwMs = nowMs + 12 * HOUR_MS;
  const syntheticHwFn = (t) => 3.5 * Math.cos((2 * Math.PI * (t - fixedHwMs)) / (12.42 * HOUR_MS)) + 3.5;
  const lowWaterOnlyCtx = buildCoastalWeatherContext({
    nowMs,
    constants: CONSTANTS,
    hwPredictFn: syntheticHwFn,
    forecast: makeMockForecast(nowMs, {}, {
      dunball_estuary: {
        point_id: '52163',
        hourly: [
          // Near HW (offset 0h): calm high pressure
          { target_time: isoZ(fixedHwMs), mslp_hpa: 1018, wind_speed_10m_ms: 4, wind_dir_deg: 250, wind_gust_10m_ms: 6 },
          // Near low water (+6h from HW, outside +/-3h of both fixedHwMs and fixedHwMs+12.42h): gale + 985 hPa
          { target_time: isoZ(fixedHwMs + 6 * HOUR_MS), mslp_hpa: 985, wind_speed_10m_ms: 18, wind_dir_deg: 250, wind_gust_10m_ms: 27 }
        ]
      }
    })
  });
  assert.equal(lowWaterOnlyCtx.surge_weather_risk, false);

  // Case F: Missing constants fallback still attaches null-safe coastal_weather_context
  const noConstLock = buildDunballTideLock({ nowMs, series: baseSeries, constants: null, forecast: onshoreForecast });
  assert.equal(noConstLock.coastal_weather_context.surge_weather_risk, null);
});

test('4. Frozen contract schema rejects synthetic surge heights and volumetric/discharge keys ([RULE-CALC-01])', () => {
  const nowMs = findSpringWindowNowMs();
  const validTi = buildTidalIntelligence({
    nowMs,
    constants: CONSTANTS,
    series: {
      E9094: makeVaryingSeries(nowMs, 3.25),
      '52127': makeVaryingSeries(nowMs, 5.95),
      '52118': makeVaryingSeries(nowMs, 7.20),
      '52163': [{ dateTime: isoZ(nowMs), value: 4.80 }]
    },
    forecast: makeMockForecast(nowMs, {
      tone_upland: 32,
      parrett_upland: 28,
      isle_upland: 35,
      moors_lowland: 20
    })
  });
  assert.equal(validateTidalIntelligence(validTi).valid, true);

  for (const bannedKey of ['surge_m', 'surge_height_m', 'predicted_surge_m', 'cumecs', 'discharge_m3_s']) {
    const poisoned = structuredClone(validTi);
    poisoned.dunball_tide_lock.coastal_weather_context[bannedKey] = 0.45;
    const res = validateTidalIntelligence(poisoned);
    assert.equal(res.valid, false, `Expected validateTidalIntelligence to reject forbidden key ${bannedKey}`);
    assert.ok(res.errors.some((e) => e.includes(bannedKey)));
  }
});

test('5. Clean-room HTTP /api/status <-> /api/topology parity & memoization cache busting with SQLite rainfall_forecasts ([RULE-PAR-01], [RULE-TEST-02])', async () => {
  db.prepare('DELETE FROM historical_telemetry').run();
  db.prepare('DELETE FROM telemetry').run();
  db.prepare('DELETE FROM rainfall_forecasts').run();
  resetTidalIntelligenceCache();

  const nowMs = Date.now();
  const hinkPred = createPol45Predictor(CONSTANTS, 'hink_pol45');
  const ilfaPred = createPol45Predictor(CONSTANTS, 'ilfa_pol45');

  // Seed 36h of fresh telemetry with elevated antecedent moor/KSD/Hookbridge storage and low KSD threshold so 48h lock >= 15h
  const startMs = Math.floor((nowMs - 36 * HOUR_MS) / STEP_15M_MS) * STEP_15M_MS;
  const endMs = Math.floor(nowMs / STEP_15M_MS) * STEP_15M_MS;
  const hink = [];
  const ilfa = [];
  const dunSea = [];
  const ksd = [];
  const curry = [];
  const hook = [];

  for (let t = startMs; t <= endMs; t += STEP_15M_MS) {
    const dt = isoZ(t);
    const hVal = Number(hinkPred.predict(t).toFixed(3));
    const iVal = Number(ilfaPred.predict(t).toFixed(3));
    const dVal = Number(Math.max(0.5, 1.0 + 0.85 * Math.max(-1, hVal)).toFixed(3));
    const wiggle = ((t / STEP_15M_MS) % 2 === 0) ? 0.01 : 0;

    hink.push({ dateTime: dt, value: hVal });
    ilfa.push({ dateTime: dt, value: iVal });
    dunSea.push({ dateTime: dt, value: dVal });
    // Prior-cycle KSD ~1.25 mAOD rising to 3.15 mAOD at latest reading so both 48h lock >= 15h AND E9094 >= 3.00 mAOD
    const isRecent = t >= endMs - 2 * HOUR_MS;
    ksd.push({ dateTime: dt, value: Number(((isRecent ? 3.15 : 1.25) + wiggle).toFixed(3)) });
    curry.push({ dateTime: dt, value: Number((5.92 + wiggle).toFixed(3)) });
    hook.push({ dateTime: dt, value: Number((7.22 + wiggle).toFixed(3)) });
  }

  seedTelemetryMeasure('52106-level-tidal_level-i-15_min-mAOD', hink);
  seedTelemetryMeasure('E72439-level-tidal_level-Mean-15_min-mAOD', ilfa);
  seedTelemetryMeasure('52163-level-tidal_level-i-15_min-mAOD', dunSea);
  seedTelemetryMeasure('E9094-level-stage-i-15_min-mAOD', ksd);
  seedTelemetryMeasure('52127-level-stage-i-15_min-mAOD', curry);
  seedTelemetryMeasure('52118-level-stage-i-15_min-mAOD', hook);

  // Seed 48h Met Office Spot run in SQLite: River Isle 36.0 mm (>= 30 mm) + Dunball WSW gale 13.0 m/s @ 994 hPa
  const run1 = isoZ(Math.floor((nowMs - HOUR_MS) / HOUR_MS) * HOUR_MS);
  seedForecastRunInDb({
    nowMs,
    modelRunTime: run1,
    zoneTotals48h: {
      tone_upland: 24.0,
      parrett_upland: 31.2,
      isle_upland: 36.0,
      moors_lowland: 19.2
    },
    hoursCount: 48,
    dunballWeatherFn: () => ({
      mslp_hpa: 994.0,
      wind_speed_10m_ms: 13.0,
      wind_dir_deg: 250,
      wind_gust_10m_ms: 20.5
    })
  });

  const snap = getForecastSnapshot(db, { nowMs });
  assert.equal(snap.status, 'live');
  assert.equal(snap.partial_48h, false);

  const [statusRes, topRes] = await Promise.all([
    httpGet('/api/status'),
    httpGet('/api/topology')
  ]);
  assert.equal(statusRes.status, 200);
  assert.equal(topRes.status, 200);

  const statusPayload = JSON.parse(statusRes.body);
  const topPayload = JSON.parse(topRes.body);

  const vStatus = validateApiStatusPayload(statusPayload);
  const vTop = validateApiTopologyPayload(topPayload);
  assert.equal(vStatus.valid, true, vStatus.errors.join('; '));
  assert.equal(vTop.valid, true, vTop.errors.join('; '));

  const parity = assertTidalIntelligenceParity(statusPayload, topPayload);
  assert.equal(parity.valid, true, parity.errors.join('; '));
  assert.deepEqual(statusPayload.tidal_intelligence, topPayload.tidal_intelligence);

  const lock = statusPayload.tidal_intelligence.dunball_tide_lock;
  assert.equal(lock.compound_overtopping_setup.flag, true);
  assert.equal(lock.compound_overtopping_setup.data_complete, true);
  assert.equal(lock.compound_overtopping_setup.watch_active, true);
  assert.equal(lock.compound_overtopping_setup.conditions[1].data_source, 'MET_OFFICE_DATAHUB_SPOT');
  assert.equal(lock.compound_overtopping_setup.conditions[1].observed_value, 36);
  assert.equal(lock.compound_overtopping_setup.conditions[1].met, true);
  assert.equal(lock.coastal_weather_context.surge_weather_risk, true);
  assert.equal(lock.coastal_weather_context.min_mslp_hpa, 994);
  assert.equal(lock.budget.weather_added_lock_h, 0);

  // Ingesting a newer forecast model run (drier: 21.6 mm max + offshore Easterly wind) busts memoization cache immediately
  const cachedBefore = getTidalIntelligenceMemoized({ nowMs });
  const run2 = isoZ(Math.floor(nowMs / HOUR_MS) * HOUR_MS);
  seedForecastRunInDb({
    nowMs: nowMs + 5000,
    modelRunTime: run2,
    zoneTotals48h: {
      tone_upland: 21.6,
      parrett_upland: 18.0,
      isle_upland: 16.8,
      moors_lowland: 14.4
    },
    hoursCount: 48,
    dunballWeatherFn: () => ({
      mslp_hpa: 1018.0,
      wind_speed_10m_ms: 7.0,
      wind_dir_deg: 85,
      wind_gust_10m_ms: 11.0
    })
  });

  const afterNewRun = getTidalIntelligenceMemoized({ nowMs: nowMs + 5000 });
  assert.notStrictEqual(afterNewRun, cachedBefore, 'New forecast model_run_time must bust memoization cache within 60s TTL');
  assert.equal(afterNewRun.dunball_tide_lock.compound_overtopping_setup.conditions[1].met, false);
  assert.equal(afterNewRun.dunball_tide_lock.compound_overtopping_setup.conditions[1].observed_value, 21.6);
  assert.equal(afterNewRun.dunball_tide_lock.compound_overtopping_setup.flag, false);
  assert.equal(afterNewRun.dunball_tide_lock.coastal_weather_context.surge_weather_risk, false);
});
