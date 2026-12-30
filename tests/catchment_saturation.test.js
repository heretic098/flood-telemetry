import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

// Hermetic isolated DB & camera buffer ([RULE-TEST-02]). Must be set before importing server.js.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catchment-saturation-'));
process.env.DB_PATH = path.join(tmpDir, 'telemetry.db');
process.env.CAMERA_BUFFER_DIR = path.join(tmpDir, 'camera_buffer');

const { server, db, ingestRainfallBatch } = await import('../server.js');
const {
  API30_CONFIG,
  API30_REGIMES,
  RAINGAUGE_REGISTRY,
  STATION_REGISTRY,
  classifyApi30Regime,
  computeCatchmentSaturation
} = await import('../src/js/hydro_engine.js');
const {
  validateApiRainfallPayload,
  validateApiStatusPayload,
  validateApiTopologyPayload,
  validateCatchmentSaturation
} = await import('../src/js/contracts/index.js');
const { renderCatchmentRainfallOverview } = await import('../src/js/rainfall.js');
const { renderSpatialRadarSections, resetRadarGridStateForTests } = await import('../src/js/radar_grid.js');
const { updateBasinRainHeaderBadge, updateRainfallSummaryBanner } = await import('../src/js/app.js');

const originalFetch = globalThis.fetch;
let testPort;
let baseUrl;

function httpGet(reqPath) {
  return new Promise((resolve, reject) => {
    http.get(`${baseUrl}${reqPath}`, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    }).on('error', reject);
  });
}

function setupMinimalDom() {
  const byId = new Map();
  class MockEl {
    constructor(tag = 'div', id = '') {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.className = '';
      this.textContent = '';
      this.innerHTML = '';
      this.title = '';
      this.style = {};
      this.attributes = {};
      if (id) byId.set(id, this);
    }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return this.attributes[k] ?? null; }
    removeAttribute(k) { delete this.attributes[k]; }
  }
  globalThis.document = {
    readyState: 'complete',
    getElementById: (id) => byId.get(id) || null,
    querySelectorAll: () => [],
    addEventListener: () => {}
  };
  return { MockEl };
}

function makeZoneDailyRow(measureId, dayUtc, dayMm, slotCount = 96) {
  return { measure_id: measureId, day_utc: dayUtc, day_mm: dayMm, slot_count: slotCount };
}

function makeAllStationRowsForDay(dayUtc, mmByZone, slotCount = 96) {
  const rows = [];
  for (const st of Object.values(RAINGAUGE_REGISTRY)) {
    const mm = typeof mmByZone === 'number' ? mmByZone : (mmByZone[st.catchment] ?? 0);
    rows.push(makeZoneDailyRow(st.measure_id, dayUtc, mm, slotCount));
  }
  return rows;
}

test.before(async () => {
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

test('API_30 SSOT config & 4-tier regime boundaries (<25 DRY, 25..<50 MOIST, 50..<70 SATURATED, >=70 WATERLOGGED)', () => {
  assert.equal(API30_CONFIG.decay_k, 0.90);
  assert.equal(API30_CONFIG.window_days, 30);
  assert.equal(API30_CONFIG.min_valid_slots_per_day, 48);
  assert.equal(API30_CONFIG.cold_start_min_days, 7);
  assert.equal(API30_CONFIG.full_window_min_days, 21);
  assert.equal(API30_CONFIG.upland_baseflow_benchmarks['52108'].baseline_mAOD, STATION_REGISTRY['52108'].fallback_stage_mAOD);
  assert.equal(API30_CONFIG.upland_baseflow_benchmarks['52116'].baseline_mAOD, STATION_REGISTRY['52116'].fallback_stage_mAOD);

  assert.equal(classifyApi30Regime(null).code, null);
  assert.equal(classifyApi30Regime(undefined).code, null);
  assert.equal(classifyApi30Regime(-0.1).code, null);
  assert.equal(classifyApi30Regime(0).code, 'DRY');
  assert.equal(classifyApi30Regime(24.9).code, 'DRY');
  assert.equal(classifyApi30Regime(25.0).code, 'MOIST');
  assert.equal(classifyApi30Regime(49.9).code, 'MOIST');
  assert.equal(classifyApi30Regime(50.0).code, 'SATURATED');
  assert.equal(classifyApi30Regime(69.9).code, 'SATURATED');
  assert.equal(classifyApi30Regime(70.0).code, 'WATERLOGGED');
  assert.equal(classifyApi30Regime(93.1).code, 'WATERLOGGED');
  assert.equal(API30_REGIMES.DRY.color_hex, '#334155');
  assert.equal(API30_REGIMES.MOIST.color_hex, '#6366f1');
  assert.equal(API30_REGIMES.SATURATED.color_hex, '#f0abfc');
  assert.equal(API30_REGIMES.WATERLOGGED.color_hex, '#fdf4ff');
  assert.equal(API30_REGIMES.WATERLOGGED.text_color_hex, '#3b0764');
});

test('API_30 uses equal 4-zone mean (Basin_4z) rather than unweighted 14-gauge average', () => {
  const nowMs = Date.parse('2026-12-06T18:00:00Z');
  const rows = [];
  for (let d = 0; d < 30; d++) {
    const dayUtc = new Date(Date.UTC(2026, 11, 6 - d)).toISOString().slice(0, 10);
    // isle_upland has only 1 gauge (52129); give it 10mm/day (~95.8 mm API_30) and 0mm elsewhere
    rows.push(...makeAllStationRowsForDay(dayUtc, {
      tone_upland: 0,
      parrett_upland: 0,
      isle_upland: 10.0,
      moors_lowland: 0
    }, 96));
  }

  const sat = computeCatchmentSaturation(rows, { nowMs });
  assert.equal(sat.zones.isle_upland.api_30_mm, 95.8);
  assert.equal(sat.zones.isle_upland.regime, 'WATERLOGGED');
  assert.equal(sat.zones.tone_upland.api_30_mm, 0);
  // Equal 4-zone mean: (0 + 0 + 95.8 + 0) / 4 = 23.95 -> 23.9 mm (DRY), NOT 95.8 / 14 = 6.8 mm
  assert.equal(sat.api_30_mm, 23.9);
  assert.equal(sat.regime, 'DRY');
  assert.equal(sat.daily_series.length, 30);
  assert.equal(validateCatchmentSaturation(sat).valid, true);
});

test('API_30 gap & cold-start guardrails: counts valid days (>=48 slots), suppresses <7d with 52108/52116, normalizes 7..20d, uses raw >=21d', () => {
  const nowMs = Date.parse('2026-12-06T18:00:00Z');
  const dayStr = (d) => new Date(Date.UTC(2026, 11, 6) - d * 86400000).toISOString().slice(0, 10);

  // Case 1: 30-day calendar span with 24 gap/incomplete days (<48 slots) and only 6 valid days -> COLD_START
  const coldRows = [];
  for (let d = 0; d < 6; d++) {
    coldRows.push(...makeAllStationRowsForDay(dayStr(d), 2.0, 48));
  }
  // Incomplete day (47 slots, 50mm spike) must be ignored
  coldRows.push(...makeAllStationRowsForDay(dayStr(29), 50.0, 47));

  const coldSat = computeCatchmentSaturation(coldRows, {
    nowMs,
    measures: {
      [STATION_REGISTRY['52108'].measure_id]: 0.69, // +75.69 = 76.38m (+0.24m vs 76.14)
      [STATION_REGISTRY['52116'].measure_id]: 0.45  // +20.70 = 21.15m (+0.40m vs 20.75)
    }
  });
  assert.equal(coldSat.is_cold_start, true);
  assert.equal(coldSat.coverage_state, 'COLD_START');
  assert.equal(coldSat.window_days_available, 6);
  assert.equal(coldSat.regime, null);
  assert.equal(coldSat.api_30_mm, null);
  assert.equal(coldSat.upland_baseflow_context.upper_tone_52108.stage_mAOD, 76.38);
  assert.equal(coldSat.upland_baseflow_context.upper_tone_52108.delta_above_baseline_m, 0.24);
  assert.equal(coldSat.upland_baseflow_context.upper_parrett_52116.stage_mAOD, 21.15);
  assert.equal(coldSat.upland_baseflow_context.upper_parrett_52116.is_elevated, true);
  assert.equal(validateCatchmentSaturation(coldSat).valid, true);

  // Case 2: 14 valid days (7..20) -> weight-normalized + flagged PARTIAL
  const partialRows = [];
  for (let d = 0; d < 14; d++) {
    partialRows.push(...makeAllStationRowsForDay(dayStr(d), 4.1103, 96));
  }
  const partialSat = computeCatchmentSaturation(partialRows, { nowMs });
  assert.equal(partialSat.is_cold_start, false);
  assert.equal(partialSat.is_normalized, true);
  assert.equal(partialSat.coverage_state, 'PARTIAL');
  assert.equal(partialSat.window_days_available, 14);
  assert.equal(partialSat.api_30_raw_mm, 31.7);
  assert.equal(partialSat.api_30_mm, 39.4);
  assert.equal(partialSat.regime, 'MOIST');
  assert.equal(validateCatchmentSaturation(partialSat).valid, true);

  // Case 3: 21 valid days -> raw API_30 (not normalized)
  const full21Rows = [];
  for (let d = 0; d < 21; d++) {
    full21Rows.push(...makeAllStationRowsForDay(dayStr(d), 6.0, 96));
  }
  const full21Sat = computeCatchmentSaturation(full21Rows, { nowMs });
  assert.equal(full21Sat.is_cold_start, false);
  assert.equal(full21Sat.is_normalized, false);
  assert.equal(full21Sat.coverage_state, 'FULL');
  assert.equal(full21Sat.window_days_available, 21);
  assert.equal(full21Sat.api_30_mm, full21Sat.api_30_raw_mm);
  assert.equal(full21Sat.regime, 'SATURATED');
  assert.equal(validateCatchmentSaturation(full21Sat).valid, true);
});

test('API_30 anchors at yesterdayUtc prior to 12:00 UTC when today has <48 slots', () => {
  const earlyNowMs = Date.parse('2026-12-06T03:00:00Z');
  const rows = [];
  for (let d = 0; d < 30; d++) {
    const dayUtc = new Date(Date.UTC(2026, 11, 5 - d)).toISOString().slice(0, 10);
    rows.push(...makeAllStationRowsForDay(dayUtc, 3.0, 96));
  }
  const sat = computeCatchmentSaturation(rows, { nowMs: earlyNowMs });
  assert.equal(sat.window_days_available, 30);
  assert.equal(sat.coverage_state, 'FULL');
  assert.equal(sat.regime, 'MOIST');
});

test('Live SQLite + /api/rainfall, /api/status, /api/topology [RULE-PAR-01] parity & /api/summary.md', async () => {
  db.prepare('DELETE FROM historical_rainfall').run();
  db.prepare('DELETE FROM cosmos_soil_moisture').run();

  const nowMs = Date.now();
  const nowDate = new Date(nowMs);
  const todayUtcMs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate());
  const anchorMs = (nowMs - todayUtcMs) >= 12 * 3600 * 1000 ? todayUtcMs : todayUtcMs - 86400000;

  // Seed 59 valid days (1-day DB gap at d=6, mirroring 2026-11-30 gap) with 48 slots/day
  // so that all 30 days in daily_series have full 30-day API_30 lookback.
  const batchesByMeasure = new Map();
  for (const st of Object.values(RAINGAUGE_REGISTRY)) {
    batchesByMeasure.set(st.measure_id, []);
  }

  for (let d = 0; d < 60; d++) {
    if (d === 6) continue; // simulated 1-day gap
    const dayStartMs = anchorMs - d * 86400000;
    for (let slot = 0; slot < 48; slot++) {
      const slotMs = dayStartMs + slot * 15 * 60 * 1000;
      if (slotMs > nowMs - 60000) continue;
      // 7.2 mm/day across 48 slots = 0.15 mm/slot -> API_30 ~64 mm (SATURATED)
      for (const st of Object.values(RAINGAUGE_REGISTRY)) {
        batchesByMeasure.get(st.measure_id).push({
          dateTime: new Date(slotMs).toISOString(),
          rainfall_mm: 0.15
        });
      }
    }
  }
  for (const [measureId, items] of batchesByMeasure.entries()) {
    ingestRainfallBatch(db, measureId, items);
  }

  const [rainRes, statusRes, topRes, summaryRes] = await Promise.all([
    httpGet('/api/rainfall'),
    httpGet('/api/status'),
    httpGet('/api/topology'),
    httpGet('/api/summary.md')
  ]);

  assert.equal(rainRes.status, 200);
  assert.equal(statusRes.status, 200);
  assert.equal(topRes.status, 200);
  assert.equal(summaryRes.status, 200);

  const rainJson = JSON.parse(rainRes.body);
  const statusJson = JSON.parse(statusRes.body);
  const topJson = JSON.parse(topRes.body);

  assert.deepEqual(validateApiRainfallPayload(rainJson).errors, []);
  assert.deepEqual(validateApiStatusPayload(statusJson).errors, []);
  assert.deepEqual(validateApiTopologyPayload(topJson).errors, []);

  assert.ok(rainJson.catchment_saturation);
  assert.equal(rainJson.catchment_saturation.regime, 'SATURATED');
  assert.ok(rainJson.catchment_saturation.api_30_mm >= 50.0 && rainJson.catchment_saturation.api_30_mm < 70.0);
  assert.equal(rainJson.catchment_saturation.window_days_available, 29);
  assert.equal(rainJson.catchment_saturation.daily_series.length, 30);
  assert.equal(
    rainJson.catchment_saturation.daily_series.map(p => p.date).join(','),
    rainJson.gauge_history_30d.tone_upland.map(p => p.date).join(','),
    'daily_series dates must align 1:1 with gauge_history_30d'
  );
  assert.ok(rainJson.catchment_saturation.daily_series.slice(0, 29).every(p => p.is_cold_start === false && typeof p.api_30_mm === 'number'));

  // [RULE-PAR-01]: Exact parity across all 3 endpoints
  assert.deepEqual(statusJson.catchment_saturation, rainJson.catchment_saturation);
  assert.deepEqual(topJson.catchment_saturation, rainJson.catchment_saturation);

  // Summary markdown mentions 30-Day Weighted Rainfall
  assert.match(summaryRes.body, /30-Day Weighted Rainfall \(API_30, k=0\.90, Basin_4z\):.*SATURATED/);
});

test('UI rendering: Overview banner link, de-scattered #card-rainfall, and unified Section 3 (4-tier meter, curve, COSMOS-UK & Dorset boreholes)', () => {
  resetRadarGridStateForTests();
  const { MockEl } = setupMinimalDom();
  const rainPill = new MockEl('a', 'basin-rain-pill');
  const summaryBanner = new MockEl('div', 'rainfall-summary-banner');
  const summaryText = new MockEl('span', 'rainfall-banner-text');

  // Seed 60 days at 6.5 mm/day -> ~62.2 mm (SATURATED), plus test WATERLOGGED (>=70 mm)
  const nowMs = Date.parse('2026-12-06T18:00:00Z');
  const rows = [];
  for (let d = 0; d < 60; d++) {
    const dayUtc = new Date(Date.UTC(2026, 11, 6 - d)).toISOString().slice(0, 10);
    rows.push(...makeAllStationRowsForDay(dayUtc, 6.5, 96));
  }
  const saturated = computeCatchmentSaturation(rows, { nowMs });

  const dates30d = saturated.daily_series.map(p => p.date);
  const makeZoneHist = (mm) => dates30d.map(date => ({ date, mean_mm: mm, soak_tier: 1, reporting_gauges: 1 }));

  const payload = {
    rainfall_summary: {
      basin_1h_mean_mm: 2.4,
      basin_6h_mean_mm: 8.1,
      basin_24h_mean_mm: 21.0,
      basin_48h_mean_mm: 32.5,
      upland_peak_station: 'Maundown (Clatworthy / Brendon Hills)',
      upland_peak_24h_mm: 28.0,
      upland_peak_1h_mm: 3.1,
      rate_category: 'MODERATE'
    },
    catchment_saturation: saturated,
    gauge_history_30d: {
      tone_upland: makeZoneHist(6.5),
      parrett_upland: makeZoneHist(6.5),
      isle_upland: makeZoneHist(6.5),
      moors_lowland: makeZoneHist(6.5)
    },
    gauge_period_totals: {
      tone_upland: { mean_7d_mm: 45.5, mean_30d_mm: 195.0, mean_90d_mm: 390.0, wet_days_30d: 30, wet_days_90d: 60 },
      parrett_upland: { mean_7d_mm: 45.5, mean_30d_mm: 195.0, mean_90d_mm: 390.0, wet_days_30d: 30, wet_days_90d: 60 },
      isle_upland: { mean_7d_mm: 45.5, mean_30d_mm: 195.0, mean_90d_mm: 390.0, wet_days_30d: 30, wet_days_90d: 60 },
      moors_lowland: { mean_7d_mm: 45.5, mean_30d_mm: 195.0, mean_90d_mm: 390.0, wet_days_30d: 30, wet_days_90d: 60 }
    },
    catchments: {
      tone_upland: { short_label: 'Blackdowns', river: 'River Tone', station_count: 6, active_station_count: 6, mean_1h_mm: 2.5, mean_6h_mm: 8.5, mean_24h_mm: 22, mean_48h_mm: 34, peak_station: 'Maundown', peak_24h_mm: 28, all_stale: false },
      parrett_upland: { short_label: 'Dorset Hills', river: 'River Parrett & Yeo', station_count: 3, active_station_count: 3, mean_1h_mm: 2.1, mean_6h_mm: 7.5, mean_24h_mm: 20, mean_48h_mm: 31, peak_station: 'South Perrott', peak_24h_mm: 24, all_stale: false },
      isle_upland: { short_label: 'Isle Headwaters', river: 'River Isle', station_count: 1, active_station_count: 1, mean_1h_mm: 2.2, mean_6h_mm: 7.8, mean_24h_mm: 21, mean_48h_mm: 32, peak_station: 'Chard Snowdon Hill', peak_24h_mm: 21, all_stale: false },
      moors_lowland: { short_label: 'Lowland Moors & KSD', river: 'Curry Moor & Northmoor', station_count: 4, active_station_count: 4, mean_1h_mm: 1.9, mean_6h_mm: 6.8, mean_24h_mm: 18, mean_48h_mm: 28, peak_station: 'West Sedgemoor', peak_24h_mm: 20, all_stale: false }
    },
    stations: [],
    soil_groundwater_context: {
      cosmos_uk: {
        sites: [
          { site_id: 'NWYKE', name: 'North Wyke', latest_vwc_pct: 45.3, latest_vwc_date: '2026-12-04', latest_pe_mm_day: 0.3, is_stale: false },
          { site_id: 'SYDLG', name: 'Sydling', latest_vwc_pct: 41.7, latest_vwc_date: '2026-12-04', latest_pe_mm_day: 0.4, is_stale: false },
          { site_id: 'TADHM', name: 'Tadham Moor', latest_vwc_pct: 99.9, latest_vwc_date: '2020-01-01', latest_pe_mm_day: 0.0, is_stale: true }
        ]
      },
      dorset_boreholes: {
        stations: [
          { station_id: '44239', name: 'Kingston Russell', level_mAOD: 110.25, delta_24h_m: 0.14, delta_7d_m: 0.62, typical_range_low_mAOD: 103.665, typical_range_high_mAOD: 113.0, range_band: 'WITHIN_TYPICAL', is_stale: false },
          { station_id: '44240', name: 'Delcombe Wood', level_mAOD: 131.10, delta_24h_m: 0.25, delta_7d_m: 1.15, typical_range_low_mAOD: 124.937, typical_range_high_mAOD: 130.0, range_band: 'ABOVE_TYPICAL', is_stale: false },
          { station_id: '44237', name: 'Dickley Down', level_mAOD: 155.80, delta_24h_m: -0.05, delta_7d_m: 0.10, typical_range_low_mAOD: 152.325, typical_range_high_mAOD: 162.0, range_band: 'WITHIN_TYPICAL', is_stale: false },
          { station_id: '44236', name: 'Doles Ash', level_mAOD: 113.50, delta_24h_m: 0.00, delta_7d_m: -0.08, typical_range_low_mAOD: 113.794, typical_range_high_mAOD: 118.5, range_band: 'BELOW_TYPICAL', is_stale: false }
        ]
      }
    }
  };

  // 1. Overview pill falls back to API_30 when catchment_wetness is absent/stale/unavailable
  updateBasinRainHeaderBadge(payload);
  updateRainfallSummaryBanner(payload);

  assert.match(rainPill.title, /30-Day Weighted Rainfall \(API₃₀\): Heavy Recent Rain/);
  assert.match(summaryText.innerHTML, /href="\/rainfall\.html#rainfall-history-section"/);
  assert.match(summaryText.innerHTML, /class="sponge-inline-pill sponge-saturated"/);
  assert.match(summaryText.innerHTML, /Recent rain: Heavy/);
  assert.ok(!/Sponge|API₃₀|Ground:/.test(summaryText.innerHTML.replace(/title="[^"]*"/g, '')), 'Visible Overview banner pill must not contain Sponge, API₃₀, or Ground jargon');
  assert.ok(summaryBanner.className.includes('precip-moderate'));

  // Check DRY, MOIST, and WATERLOGGED plain-English API_30 fallback banner pills too
  updateRainfallSummaryBanner({ ...payload, catchment_saturation: { ...saturated, api_30_mm: 12.0, regime: 'DRY' } });
  assert.match(summaryText.innerHTML, /Recent rain: Light/);

  updateRainfallSummaryBanner({ ...payload, catchment_saturation: { ...saturated, api_30_mm: 35.0, regime: 'MOIST' } });
  assert.match(summaryText.innerHTML, /Recent rain: Moderate/);

  updateRainfallSummaryBanner({ ...payload, catchment_saturation: { ...saturated, api_30_mm: 78.4, regime: 'WATERLOGGED' } });
  assert.match(summaryText.innerHTML, /class="sponge-inline-pill sponge-waterlogged"/);
  assert.match(summaryText.innerHTML, /Recent rain: Sustained wet/);

  // Stale/unavailable catchment_wetness must also fall back to Recent rain: ...
  updateRainfallSummaryBanner({
    ...payload,
    catchment_wetness: { status: 'stale', regime: 'DRY_LOW', reporting_feeders_count: 0, total_feeders_count: 4 }
  });
  assert.match(summaryText.innerHTML, /Recent rain: Heavy/);
  assert.match(summaryText.innerHTML, /href="\/rainfall\.html#rainfall-history-section"/);

  // Live catchment_wetness takes precedence over API_30 on Overview pill
  const cwLiveSample = {
    status: 'live',
    updated_at: '2026-12-29T23:00:00.000Z',
    calibration_window: '2023–2026 (4-year EA Hydrology daily baseflow)',
    is_civil_state_machine_entity: false,
    regime: 'WET_WINTER',
    regime_label: 'Wet Winter Ground — Fast Runoff',
    overview_pill_label: 'Catchment: Wet baseflow',
    soak_summary: 'Local feeder rivers are still draining high between storms — limited room left in hillside soils, so heavy rain will run off quickly.',
    median_percentile: 65,
    wet_feeders_count: 2,
    reporting_feeders_count: 4,
    total_feeders_count: 4,
    feeders: [
      {
        station_id: '52108',
        name: 'Upper Tone (Greenham)',
        short_label: 'Upper Tone',
        catchment_zone: 'tone_upland',
        latest_min_mAOD: 76.01,
        latest_date: '2026-12-29',
        latest_percentile: 67,
        band: 'WET_WINTER',
        is_stale: false,
        calibration: { min: 75.80, p10: 75.83, p25: 75.86, p50: 75.93, p65: 76.00, p75: 76.04, p85: 76.11, p90: 76.16, max: 76.98, sample_days: 1160 }
      },
      {
        station_id: '52109',
        name: 'Mid Tone (Bishops Hull)',
        short_label: 'Mid Tone',
        catchment_zone: 'tone_upland',
        latest_min_mAOD: 16.86,
        latest_date: '2026-12-29',
        latest_percentile: 44,
        band: 'TYPICAL',
        is_stale: false,
        calibration: { min: 16.64, p10: 16.74, p25: 16.79, p50: 16.89, p65: 16.97, p75: 17.03, p85: 17.12, p90: 17.16, max: 17.99, sample_days: 1127 }
      },
      {
        station_id: '52116',
        name: 'Upper Parrett (Chiselborough)',
        short_label: 'Upper Parrett',
        catchment_zone: 'parrett_upland',
        latest_min_mAOD: 20.85,
        latest_date: '2026-12-29',
        latest_percentile: 66,
        band: 'WET_WINTER',
        is_stale: false,
        calibration: { min: 20.74, p10: 20.75, p25: 20.77, p50: 20.81, p65: 20.85, p75: 20.88, p85: 21.01, p90: 21.26, max: 22.76, sample_days: 1196 }
      },
      {
        station_id: '52114',
        name: 'River Isle (Ashford Mill)',
        short_label: 'River Isle',
        catchment_zone: 'isle_upland',
        latest_min_mAOD: 14.90,
        latest_date: '2026-12-29',
        latest_percentile: 60,
        band: 'TYPICAL',
        is_stale: false,
        calibration: { min: 14.81, p10: 14.82, p25: 14.83, p50: 14.88, p65: 14.91, p75: 14.96, p85: 15.02, p90: 15.07, max: 15.66, sample_days: 1139 }
      }
    ],
    series_365d: dates30d.map((d, idx) => ({
      date: d,
      median_percentile: 40 + (idx % 30),
      band: (40 + (idx % 30)) >= 65 ? 'WET_WINTER' : 'TYPICAL',
      reporting_count: 4,
      basin_rain_mm: 2.5,
      stations_mAOD: {
        '52108': 75.90 + (idx % 10) * 0.015,
        '52109': 16.82 + (idx % 10) * 0.02,
        '52116': 20.80 + (idx % 10) * 0.01,
        '52114': 14.86 + (idx % 10) * 0.01
      }
    }))
  };

  for (const [regime, expectedText, expectedCls] of [
    ['DRY_LOW', '☀️ Catchment: Dry baseflow', 'sponge-dry'],
    ['TYPICAL', '🌱 Catchment: Typical baseflow', 'sponge-moist'],
    ['WET_WINTER', '💧 Catchment: Wet baseflow', 'sponge-saturated'],
    ['SATURATED', '🌊 Catchment: Saturated baseflow', 'sponge-waterlogged']
  ]) {
    updateRainfallSummaryBanner({
      ...payload,
      catchment_wetness: { ...cwLiveSample, regime }
    });
    assert.match(summaryText.innerHTML, /href="\/rainfall\.html#catchment-wetness-section"/);
    assert.ok(summaryText.innerHTML.includes(`class="sponge-inline-pill ${expectedCls}"`));
    assert.ok(summaryText.innerHTML.includes(expectedText));
    assert.ok(summaryText.innerHTML.includes('aria-label="Ambient catchment wetness context — not an official flood warning"'));
    assert.ok(summaryText.innerHTML.includes('title="Ambient catchment wetness context — not an official flood warning"'));
  }

  // De-scattered #card-rainfall assertions
  const cardHtml = renderCatchmentRainfallOverview(payload);
  assert.ok(!cardHtml.includes('id="rainfall-kpi-sponge"'), '#card-rainfall must remove #rainfall-kpi-sponge');
  assert.ok(!cardHtml.includes('id="rainfall-cosmos-strip"'), '#card-rainfall must remove #rainfall-cosmos-strip');
  assert.ok(!/(Ground:|30d Rain:) (Dry|Wetting up|Saturated|Waterlogged|Light|Moderate|Heavy|Sustained Wet|Partial)/.test(cardHtml), '#card-rainfall zone rows must remove duplicate load badges');
  assert.match(cardHtml, /href="#catchment-wetness-section"/, '.rainfall-lag-callout must link up to #catchment-wetness-section');
  assert.match(cardHtml, /<span class="rz-key">24h<\/span>\s*<strong>22\.0 mm<\/strong>/);

  // Unified Section 3 (#rainfall-history-section) + new #catchment-wetness-section assertions
  const tiles = [];
  const curveCols = [];
  const readoutBar = { textContent: '' };
  const makeClassList = () => ({
    set: new Set(),
    add(cls) { this.set.add(cls); },
    remove(cls) { this.set.delete(cls); },
    toggle(cls, force) {
      if (force) this.set.add(cls);
      else this.set.delete(cls);
    },
    contains(cls) { return this.set.has(cls); }
  });
  const historyMatrixMock = {
    querySelectorAll: (sel) => (sel === '.soak-tile' ? tiles : (sel === '.history-api30-col' ? curveCols : []))
  };
  const radarRoot = new MockEl('section', 'radar-spatial-root');
  radarRoot.querySelectorAll = () => [];
  radarRoot.querySelector = (sel) => {
    if (sel === '#history-readout-bar') return readoutBar;
    if (sel === '#history-soak-matrix') return historyMatrixMock;
    return null;
  };

  const payloadWithWetness = {
    ...payload,
    catchment_wetness: cwLiveSample,
    soil_groundwater_context: {
      cosmos_uk: {
        sites: [
          {
            site_id: 'NWYKE',
            name: 'North Wyke',
            latest_vwc_pct: 45.3,
            latest_vwc_date: '2026-12-04',
            latest_pe_mm_day: 0.3,
            is_stale: false,
            calibration_4yr: {
              min_pct: 17.4, p25_pct: 35.5, p50_pct: 44.7, p75_pct: 51.2, p90_pct: 55.2, max_pct: 65.9,
              latest_percentile: 58, band_code: 'TYPICAL', drying_label: 'Slow winter drying'
            },
            series_daily: dates30d.map((d, i) => ({ date: d, cosmos_vwc_pct: 43 + (i % 4) }))
          },
          {
            site_id: 'SYDLG',
            name: 'Sydling',
            latest_vwc_pct: 41.7,
            latest_vwc_date: '2026-12-04',
            latest_pe_mm_day: 0.4,
            is_stale: false,
            calibration_4yr: {
              min_pct: 10.3, p25_pct: 30.8, p50_pct: 38.5, p75_pct: 43.1, p90_pct: 46.5, max_pct: 59.7,
              latest_percentile: 54, band_code: 'TYPICAL', drying_label: 'Slow winter drying'
            },
            series_daily: dates30d.map((d, i) => ({ date: d, cosmos_vwc_pct: 39 + (i % 4) }))
          },
          { site_id: 'TADHM', name: 'Tadham Moor', latest_vwc_pct: 99.9, latest_vwc_date: '2020-01-01', latest_pe_mm_day: 0.0, is_stale: true }
        ]
      },
      dorset_boreholes: payload.soil_groundwater_context.dorset_boreholes
    }
  };

  renderSpatialRadarSections(payloadWithWetness, 'all', null);
  const s3Html = radarRoot.innerHTML;

  // Ordering & retired element checks
  const cwIdx = s3Html.indexOf('id="catchment-wetness-section"');
  const histIdx = s3Html.indexOf('id="rainfall-history-section"');
  assert.ok(cwIdx > 0 && histIdx > cwIdx, '#catchment-wetness-section must render immediately above #rainfall-history-section');
  assert.ok(!s3Html.includes('id="history-ground-wetness-hero"'), 'Duplicate #history-ground-wetness-hero must be removed');
  assert.ok(!s3Html.includes('id="history-ground-observations"'), 'Bottom #history-ground-observations dump must be removed');

  // Clarified #rainfall-history-section heading + preserved 30d calendar & API_30 curve
  assert.match(s3Html, /30-Day Rainfall Calendar &amp; Recent Rain Load/);
  assert.equal((s3Html.match(/30d Rain: Heavy · 62\.2 mm/g) || []).length, 4, 'All 4 catchment rows in #history-soak-matrix must show weighted rain pill');
  assert.match(s3Html, /class="history-api30-svg"/);
  assert.match(s3Html, /stroke="#6366f1"/);
  assert.match(s3Html, /stroke="#f0abfc"/);
  assert.match(s3Html, /stroke="#fdf4ff"/);
  assert.equal((s3Html.match(/class="history-api30-col"/g) || []).length, 30, 'Must render 30 aligned daily curve columns');

  // New #catchment-wetness-section assertions (02A)
  const cwHtml = s3Html.slice(cwIdx, histIdx);
  assert.match(cwHtml, /Somerset Catchment Wetness &amp; Runoff Readiness/);
  assert.match(cwHtml, /Measured from how high Somerset’s 4 upland rivers run between storms \(2023–2026 EA archive • OGL v3\.0\)/);
  assert.match(cwHtml, /65th %ile/);
  assert.match(cwHtml, /4\/4 Somerset feeders · 30-day weighted rain: 62\.2 mm/);
  assert.ok(!cwHtml.includes('API₃₀'), 'Primary catchment wetness card must not display raw API₃₀ abbreviation');
  assert.match(cwHtml, /2 of 4 local feeders ≥ 65th %ile \(Upper Tone &amp; Upper Parrett\)/);
  assert.match(cwHtml, /0–25th Dry/);
  assert.match(cwHtml, /25–64th Typical/);
  assert.match(cwHtml, /65–84th Wet Winter/);
  assert.match(cwHtml, /85th\+ Saturated/);
  assert.ok(!cwHtml.includes('Upper Typical'), 'Feeder position cards must use canonical 4 bands only');
  assert.match(cwHtml, /data-cw-span="30d"/);
  assert.match(cwHtml, /data-cw-span="90d"/);
  assert.match(cwHtml, /data-cw-span="1y"/);
  assert.match(cwHtml, /data-cw-feeder="all"/);
  assert.match(cwHtml, /data-cw-feeder="52108"/);
  assert.match(cwHtml, /rgba\(15, 23, 42, 0\.92\)/);
  assert.match(cwHtml, /id="cw-sparkline-readout"/);
  assert.match(cwHtml, /aria-live="polite"/);

  // Collapsed-by-default regional drawer (UKCEH + dynamic Dorset borehole summary)
  assert.match(cwHtml, /<details id="regional-ground-drawer" class="cw-regional-drawer">/);
  assert.match(cwHtml, /Nearby Regional Soil &amp; Chalk Reference \(Outside Somerset — Devon &amp; Dorset\)/);
  assert.match(cwHtml, /Devon Clay Proxy — North Wyke/);
  assert.match(cwHtml, /Dorset Chalk Proxy — Sydling/);
  assert.match(cwHtml, /45\.3% moisture • Slow winter drying \(0\.3 mm\/day\)/);
  assert.match(cwHtml, /Last 10 days unchecked \/ subject to routine UKCEH weekly QC • UKCEH COSMOS-UK \(NERC NE\/R016429\/1, UK-SCAPE, OGL v3\.0; Tadham Moor inactive\/excluded\)/);
  assert.ok(!cwHtml.includes('99.9%'), 'Excluded TADHM readings must never render in UI');
  assert.match(cwHtml, /2 within typical, 1 above typical, 1 below typical \(3 rising, 1 falling over 7 days\)\./);
  assert.match(cwHtml, /Kingston Russell/);
  assert.match(cwHtml, /Delcombe Wood/);
  assert.match(cwHtml, /Dickley Down/);
  assert.match(cwHtml, /Doles Ash/);

  // Persistent primary footer with dynamic UTC year
  const expectedYear = String(new Date().getUTCFullYear());
  assert.ok(cwHtml.includes(`Ambient context only — not an official flood warning • Contains Environment Agency data &copy; Crown copyright and database right ${expectedYear} (OGL v3.0). Recent days not yet QA-published use provisional live 15-min EA stage data.`));

  assert.ok(!/(cumecs|m3\/s|megalitres|runoff volume)/i.test(s3Html));
  assert.ok(!/\[RULE-[A-Z0-9-]+\]/.test(s3Html));

  // Verify lockstep hover/tap interaction between heatmap tiles and daily curve columns
  const tileListeners = {};
  const colListeners = {};
  const tileDay15 = {
    dataset: { dayIdx: '15', zone: 'tone_upland', track: 'EA Gauges', date: '21 Nov', val: '6.5 mm' },
    classList: makeClassList(),
    addEventListener: (ev, fn) => { tileListeners[ev] = fn; }
  };
  const colDay15 = {
    dataset: { dayIdx: '15', date: '21 Nov', rain: '6.5 mm', api30: 'Heavy (62.2 mm)' },
    classList: makeClassList(),
    addEventListener: (ev, fn) => { colListeners[ev] = fn; }
  };
  tiles.push(tileDay15);
  curveCols.push(colDay15);
  renderSpatialRadarSections(payloadWithWetness, 'all', null);
  assert.equal(typeof tileListeners.mouseenter, 'function');
  assert.equal(typeof colListeners.click, 'function');
  tileListeners.mouseenter();
  assert.equal(tileDay15.classList.contains('is-day-active'), true);
  assert.equal(colDay15.classList.contains('is-day-active'), true);
  assert.match(readoutBar.textContent, /21 Nov.*EA Gauges: 6\.5 mm.*Weighted Rain: Heavy \(62\.2 mm\)/);

  // Cold-start API_30 fallback & degraded #catchment-wetness-section check (02C)
  const coldPayload = {
    ...payload,
    catchment_saturation: computeCatchmentSaturation([], {
      nowMs,
      measures: {
        [STATION_REGISTRY['52108'].measure_id]: 0.50, // 76.19m
        [STATION_REGISTRY['52116'].measure_id]: 0.15  // 20.85m
      }
    }),
    catchment_wetness: { status: 'unavailable', reporting_feeders_count: 0, total_feeders_count: 4, median_percentile: null, regime: null }
  };
  updateRainfallSummaryBanner(coldPayload);
  assert.match(summaryText.innerHTML, /Recent rain: Partial \(0\/30d\)/);
  tiles.length = 0;
  curveCols.length = 0;
  renderSpatialRadarSections(coldPayload, 'all', null);
  const degCwHtml = radarRoot.innerHTML.slice(0, radarRoot.innerHTML.indexOf('id="rainfall-history-section"'));
  assert.match(degCwHtml, /HEADWATER ARCHIVE SYNCING — FALLBACK ACTIVE/);
  assert.match(degCwHtml, /30-day recent rain: Partial \(0\/30d observed\)/);
  assert.ok(!/0th %ile|Dry Ground/i.test(degCwHtml), 'Degraded card must never show false Dry or 0%');
  assert.ok(degCwHtml.includes(`Ambient context only — not an official flood warning • Contains Environment Agency data &copy; Crown copyright and database right ${expectedYear} (OGL v3.0).`));
  resetRadarGridStateForTests();
});

test('Catchment Wetness UI interactions: single-river drill-down (02B), span/drawer persistence, keyboard scrub & stale fallback (02C)', () => {
  resetRadarGridStateForTests();
  const { MockEl } = setupMinimalDom();
  const spanListeners = new Map();
  const feederListeners = new Map();
  const cardListeners = new Map();
  const drawerListeners = {};
  const wrapperListeners = {};
  const crosshairMock = { attrs: {}, style: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  const dotMock = { attrs: {}, style: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  const haloMock = { attrs: {}, style: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  const tooltipMock = { textContent: '', style: {} };
  const cwReadoutMock = { textContent: '', dataset: { defaultText: 'default readout' } };
  let capturedScrubPoints = '[]';
  let capturedUnit = '%ile';

  const makeMockList = () => ({
    set: new Set(),
    add(c) { this.set.add(c); },
    remove(c) { this.set.delete(c); },
    contains(c) { return this.set.has(c); }
  });
  const wrapperMock = {
    clientWidth: 600,
    classList: makeMockList(),
    addEventListener: (ev, fn) => { wrapperListeners[ev] = fn; },
    querySelector: (sel) => {
      if (sel === '.cw-sparkline-svg') {
        return {
          dataset: { scrubPoints: capturedScrubPoints, unit: capturedUnit, feederName: 'Mid Tone' },
          querySelector: (s) => {
            if (s === '.sparkline-crosshair') return crosshairMock;
            if (s === '.sparkline-dot-highlight') return dotMock;
            if (s === '.sparkline-dot-halo') return haloMock;
            return null;
          }
        };
      }
      if (sel === '.cw-sparkline-tooltip') return tooltipMock;
      return null;
    }
  };
  const drawerMock = {
    open: false,
    addEventListener: (ev, fn) => { drawerListeners[ev] = fn; }
  };

  const makeBtns = (map, attrKey, vals) => vals.map((v) => {
    const ls = {};
    const btn = { dataset: { [attrKey]: v }, addEventListener: (ev, fn) => { ls[ev] = fn; } };
    map.set(v, ls);
    return btn;
  });

  const cwSectionMock = {
    querySelectorAll: (sel) => {
      if (sel === '[data-cw-span]') return makeBtns(spanListeners, 'cwSpan', ['30d', '90d', '1y']);
      if (sel === '[data-cw-feeder]') return makeBtns(feederListeners, 'cwFeeder', ['all', '52108', '52109', '52116', '52114']);
      if (sel === '[data-cw-feeder-card]') return makeBtns(cardListeners, 'cwFeederCard', ['52108', '52109', '52116', '52114']);
      return [];
    },
    querySelector: (sel) => {
      if (sel === '#regional-ground-drawer') return drawerMock;
      if (sel === '.cw-sparkline-wrapper') return wrapperMock;
      if (sel === '#cw-sparkline-readout') return cwReadoutMock;
      return null;
    }
  };

  const radarRoot = new MockEl('section', 'radar-spatial-root');
  radarRoot.querySelectorAll = () => [];
  radarRoot.querySelector = (sel) => (sel === '#catchment-wetness-section' ? cwSectionMock : null);

  const dates = Array.from({ length: 35 }, (_, i) => new Date(Date.UTC(2026, 10, 25 + i)).toISOString().slice(0, 10));
  const payload = {
    rainfall_summary: {},
    catchment_saturation: { api_30_mm: 27.9, window_days_available: 30, is_cold_start: false, zones: {} },
    gauge_history_30d: { tone_upland: [], parrett_upland: [], isle_upland: [], moors_lowland: [] },
    gauge_period_totals: {},
    catchments: {},
    stations: [],
    catchment_wetness: {
      status: 'live',
      updated_at: '2026-12-29T23:00:00.000Z',
      regime: 'WET_WINTER',
      soak_summary: 'Local feeder rivers are still draining high between storms.',
      median_percentile: 65,
      wet_feeders_count: 2,
      reporting_feeders_count: 4,
      total_feeders_count: 4,
      feeders: [
        { station_id: '52108', name: 'Upper Tone (Greenham)', short_label: 'Upper Tone', latest_min_mAOD: 76.01, latest_percentile: 67, band: 'WET_WINTER', is_stale: false, calibration: { min: 75.80, p25: 75.86, p65: 76.00, p85: 76.11, max: 76.98 } },
        { station_id: '52109', name: 'Mid Tone (Bishops Hull)', short_label: 'Mid Tone', latest_min_mAOD: 16.86, latest_percentile: 44, band: 'TYPICAL', is_stale: false, calibration: { min: 16.64, p25: 16.79, p65: 16.97, p85: 17.12, max: 17.99 } },
        { station_id: '52116', name: 'Upper Parrett (Chiselborough)', short_label: 'Upper Parrett', latest_min_mAOD: 20.85, latest_percentile: 66, band: 'WET_WINTER', is_stale: false, calibration: { min: 20.74, p25: 20.77, p65: 20.85, p85: 21.01, max: 22.76 } },
        { station_id: '52114', name: 'River Isle (Ashford Mill)', short_label: 'River Isle', latest_min_mAOD: 14.90, latest_percentile: 60, band: 'TYPICAL', is_stale: false, calibration: { min: 14.81, p25: 14.83, p65: 14.91, p85: 15.02, max: 15.66 } }
      ],
      series_365d: dates.map((d, i) => ({
        date: d,
        median_percentile: 50 + (i % 15),
        band: 'TYPICAL',
        reporting_count: 4,
        basin_rain_mm: 1.8,
        stations_mAOD: { '52108': 75.95, '52109': 16.80 + (i % 8) * 0.02, '52116': 20.82, '52114': 14.88 }
      }))
    },
    soil_groundwater_context: { cosmos_uk: { sites: [] }, dorset_boreholes: { stations: [] } }
  };

  renderSpatialRadarSections(payload, 'all', null);
  assert.match(radarRoot.innerHTML, /65th %ile/);

  // Toggle span -> 30d, open regional drawer, and select Mid Tone (52109) via feeder card
  spanListeners.get('30d').click();
  drawerMock.open = true;
  drawerListeners.toggle();
  cardListeners.get('52109').click();

  // Single-river drill-down (02B) keeps percentile as big hero number + mAOD typical range underneath
  assert.match(radarRoot.innerHTML, /44th %ile/);
  assert.match(radarRoot.innerHTML, /Mid Tone · 16\.86 mAOD \(4-yr typical: 16\.79–16\.97 mAOD\)/);
  assert.match(radarRoot.innerHTML, /data-cw-span="30d" aria-pressed="true"/);
  assert.match(radarRoot.innerHTML, /<details id="regional-ground-drawer" class="cw-regional-drawer" open>/);

  // 60s re-render preserves span, selected feeder, and drawer open state
  renderSpatialRadarSections(payload, 'all', null);
  assert.match(radarRoot.innerHTML, /44th %ile/);
  assert.match(radarRoot.innerHTML, /data-cw-span="30d" aria-pressed="true"/);
  assert.match(radarRoot.innerHTML, /<details id="regional-ground-drawer" class="cw-regional-drawer" open>/);

  // Extract serialized scrub points & verify keyboard ArrowLeft/ArrowRight/Escape scrubbing
  const ptsMatch = radarRoot.innerHTML.match(/data-scrub-points="([^"]+)"/);
  assert.ok(ptsMatch);
  capturedScrubPoints = ptsMatch[1].replace(/&quot;/g, '"');
  capturedUnit = 'mAOD';
  renderSpatialRadarSections(payload, 'all', null);

  wrapperListeners.keydown({ key: 'Home', preventDefault() {} });
  assert.equal(wrapperMock.classList.contains('crosshair-active'), true);
  assert.match(cwReadoutMock.textContent, /Mid Tone: 16\.90 mAOD/);
  wrapperListeners.keydown({ key: 'ArrowRight', preventDefault() {} });
  assert.match(cwReadoutMock.textContent, /Mid Tone: 16\.92 mAOD/);
  wrapperListeners.keydown({ key: 'Escape', preventDefault() {} });
  assert.equal(wrapperMock.classList.contains('crosshair-active'), false);

  // Stale catchment_wetness state renders degraded fallback without false Dry/0%
  renderSpatialRadarSections({
    ...payload,
    catchment_wetness: { ...payload.catchment_wetness, status: 'stale', reporting_feeders_count: 0, median_percentile: null, regime: null }
  }, 'all', null);
  assert.match(radarRoot.innerHTML, /HEADWATER BASEFLOW STALE — FALLBACK ACTIVE/);
  assert.match(radarRoot.innerHTML, /30-day recent rain: 27\.9 mm · Moderate/);
  assert.ok(!/0th %ile/.test(radarRoot.innerHTML));

  resetRadarGridStateForTests();
});
