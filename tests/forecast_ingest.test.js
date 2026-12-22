import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import * as hydroEngine from '../src/js/hydro_engine.js';
import {
  MET_OFFICE_SPOT_BASE_URL,
  FREEZING_RISK_TEMP_C,
  RAINFALL_FORECASTS_DDL,
  CANONICAL_FORECAST_ZONE_IDS,
  FORECAST_PROVENANCE,
  loadForecastPoints,
  normalizeUtcHourIso,
  assertAllowedSpotUrl,
  buildSpotForecastUrl,
  parseSpotGeoJson,
  ingestForecastRows,
  checkStartupQuotaGuard,
  pruneOldForecastVintages,
  pollMetOfficeForecasts,
  getForecastSnapshot
} from '../src/js/api/forecast_ingest.js';
import {
  validateForecastPayload
} from '../src/js/contracts/api_forecast_schema.js';

const HOUR_MS = 3600000;
const DAY_MS = 86400000;

function createTempDb() {
  const db = new Database(':memory:');
  db.exec(RAINFALL_FORECASTS_DDL);
  return db;
}

function makeGeoJson(modelRunIso, hoursCount, overrideFn = () => ({})) {
  const startMs = Date.parse(modelRunIso);
  const timeSeries = [];
  for (let h = 0; h < hoursCount; h++) {
    const tIso = new Date(startMs + h * HOUR_MS).toISOString().replace(/\.\d{3}Z$/, 'Z');
    timeSeries.push({
      time: tIso,
      totalPrecipAmount: 0.5,
      precipitationRate: 0.5,
      probOfPrecipitation: 40,
      totalSnowAmount: 0,
      screenTemperature: 8.5,
      mslp: 101320,
      windSpeed10m: 6.2,
      windDirectionFrom10m: 225,
      windGustSpeed10m: 10.4,
      significantWeatherCode: 7,
      ...overrideFn(h, tIso)
    });
  }
  return {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: {
          modelRunDate: modelRunIso,
          timeSeries
        }
      }
    ]
  };
}

function seedAllPointsForRun(db, points, modelRunIso, fetchedAtIso, hoursCount, overridePointFn = () => ({})) {
  let total = 0;
  for (const pt of points) {
    const gj = makeGeoJson(modelRunIso, hoursCount, (h, tIso) => overridePointFn(pt, h, tIso));
    const rows = parseSpotGeoJson(gj, pt, fetchedAtIso);
    total += ingestForecastRows(db, rows).inserted;
  }
  return total;
}

test('16-point registry matches required zones, roles, and RAINGAUGE_REGISTRY coordinates', () => {
  const cfg = loadForecastPoints();
  assert.equal(cfg.catchment_id, 'somerset');
  assert.equal(cfg.point_count, 16);
  assert.equal(cfg.points.length, 16);

  const ids = new Set(cfg.points.map((p) => p.point_id));
  assert.equal(ids.size, 16, 'All point_id values must be unique');

  const expectedZones = {
    tone_upland: ['52100', '45168', '52101', '45232', '51126', 'E14620'],
    moors_lowland: ['52147', '52105', '52227', '52102', '52163'],
    parrett_upland: ['52148', '52103', '52149'],
    isle_upland: ['52129', '52153']
  };

  for (const [zoneId, expectedIds] of Object.entries(expectedZones)) {
    const actualIds = cfg.points.filter((p) => p.zone_id === zoneId).map((p) => p.point_id).sort();
    assert.deepEqual(actualIds, [...expectedIds].sort(), `Zone ${zoneId} point list mismatch`);
  }

  for (const pt of cfg.points) {
    assert.equal(pt.catchment_id, 'somerset');
    if (pt.point_id === '52163') {
      assert.equal(pt.role, 'estuary_surge_context');
      assert.equal(pt.ea_raingauge_id, null);
      assert.equal(pt.ea_river_station_id, '52163');
      assert.equal(pt.lat, 51.162253);
      assert.equal(pt.lon, -2.989562);
    } else if (pt.point_id === '52153') {
      assert.equal(pt.role, 'valley_gap_fill');
      assert.equal(pt.ea_raingauge_id, null);
      assert.equal(pt.ea_river_station_id, '52153');
      assert.equal(pt.lat, 51.008129);
      assert.equal(pt.lon, -2.832096);
    } else {
      assert.equal(pt.role, 'ea_raingauge_colocated');
      assert.equal(pt.ea_raingauge_id, pt.point_id);
      const rg = hydroEngine.RAINGAUGE_REGISTRY[pt.point_id];
      assert.ok(rg, `Missing RAINGAUGE_REGISTRY entry for ${pt.point_id}`);
      assert.equal(pt.lat, rg.lat, `Latitude mismatch for ${pt.point_id}`);
      assert.equal(pt.lon, rg.long, `Longitude mismatch for ${pt.point_id}`);
      assert.equal(pt.zone_id, rg.catchment, `Zone mismatch for ${pt.point_id}`);
    }
  }
});

test('SSRF allowlist strictly enforces HTTPS data.hub.api.metoffice.gov.uk', () => {
  const validUrl = buildSpotForecastUrl(51.162253, -2.989562);
  assert.ok(validUrl.startsWith(`${MET_OFFICE_SPOT_BASE_URL}?`));
  assert.ok(validUrl.includes('excludeParameterMetadata=true'));
  assert.ok(validUrl.includes('includeLocationName=true'));
  assert.equal(assertAllowedSpotUrl(validUrl).hostname, 'data.hub.api.metoffice.gov.uk');

  assert.throws(() => assertAllowedSpotUrl('http://data.hub.api.metoffice.gov.uk/sitespecific/v0/point/hourly'));
  assert.throws(() => assertAllowedSpotUrl('https://evil.example.com/sitespecific/v0/point/hourly'));
  assert.throws(() => assertAllowedSpotUrl('https://data.hub.api.metoffice.gov.uk.evil.com/sitespecific/v0/point/hourly'));
  assert.throws(() => assertAllowedSpotUrl('https://user:pass@data.hub.api.metoffice.gov.uk/sitespecific/v0/point/hourly'));
  assert.throws(() => assertAllowedSpotUrl('https://data.hub.api.metoffice.gov.uk:8443/sitespecific/v0/point/hourly'));
  assert.throws(() => buildSpotForecastUrl(NaN, -2.9));
});

test('DDL is idempotent and multi-vintage storage is strictly immutable (INSERT OR IGNORE)', () => {
  const db = createTempDb();
  try {
    // Re-running DDL must be a clean no-op
    db.exec(RAINFALL_FORECASTS_DDL);
    assert.equal(getForecastSnapshot(db), null);

    const pt = loadForecastPoints().points[0];
    const run1 = '2026-12-22T06:00:00Z';
    const run2 = '2026-12-22T12:00:00Z';

    const rows1a = parseSpotGeoJson(makeGeoJson(run1, 4, () => ({ totalPrecipAmount: 2.0 })), pt, '2026-12-22T06:15:00Z');
    const rows1b = parseSpotGeoJson(makeGeoJson(run1, 4, () => ({ totalPrecipAmount: 9.9 })), pt, '2026-12-22T06:30:00Z');
    const rows2 = parseSpotGeoJson(makeGeoJson(run2, 4, () => ({ totalPrecipAmount: 3.5 })), pt, '2026-12-22T12:15:00Z');

    assert.equal(ingestForecastRows(db, rows1a).inserted, 4);
    assert.equal(ingestForecastRows(db, rows1b).inserted, 0, 'Duplicate vintage rows must be ignored');
    assert.equal(ingestForecastRows(db, rows2).inserted, 4, 'New vintage must coexist with old vintage');

    const storedRun1 = db.prepare(
      'SELECT precip_mm FROM rainfall_forecasts WHERE point_id = ? AND model_run_time = ? ORDER BY target_time ASC LIMIT 1'
    ).get(pt.point_id, run1);
    assert.equal(storedRun1.precip_mm, 2.0, 'Original vintage value must remain untouched');

    const storedRun2 = db.prepare(
      'SELECT precip_mm FROM rainfall_forecasts WHERE point_id = ? AND model_run_time = ? ORDER BY target_time ASC LIMIT 1'
    ).get(pt.point_id, run2);
    assert.equal(storedRun2.precip_mm, 3.5);
  } finally {
    db.close();
  }
});

test('parseSpotGeoJson converts Pa->hPa defensively, normalizes UTC, and rejects negative lead_hours', () => {
  const pt = loadForecastPoints().points.find((p) => p.point_id === '52163');
  assert.equal(normalizeUtcHourIso('2026-12-22T12:00:00.000Z'), '2026-12-22T12:00:00Z');
  assert.equal(normalizeUtcHourIso('2026-12-22T13:00+01:00'), '2026-12-22T12:00:00Z');

  const gj = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: {
          modelRunDate: '2026-12-22T12:00:00.000Z',
          timeSeries: [
            { time: '2026-12-22T11:00:00Z', totalPrecipAmount: 1.0, mslp: 100000 }, // lead -1 -> skipped
            { time: '2026-12-22T12:00:00Z', totalPrecipAmount: 1.2, mslp: 98250, windSpeed10m: 14.5, windDirectionFrom10m: 240, windGustSpeed10m: 22.1, significantWeatherCode: 15 },
            { time: '2026-12-22T13:00:00Z', totalPrecipAmount: -5, mslp: 1005.4, windSpeed10m: 12.0, windDirectionFrom10m: 250, windGustSpeed10m: 18.0, significantWeatherCode: 12 }
          ]
        }
      }
    ]
  };
  const rows = parseSpotGeoJson(gj, pt, '2026-12-22T12:10:00Z');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].lead_hours, 0);
  assert.equal(rows[0].mslp_hpa, 982.5, 'Pa value > 2000 must convert to hPa');
  assert.equal(rows[1].mslp_hpa, 1005.4, 'hPa value <= 2000 must stay hPa');
  assert.equal(rows[1].precip_mm, null, 'Negative precip must be nulled by plausibility clamp');
});

test('getForecastSnapshot computes zone mean/min/max, stepped horizons, freeze/snow, Dunball co-drivers, and passes contract', () => {
  const db = createTempDb();
  try {
    const { points } = loadForecastPoints();
    const runIso = '2026-12-22T12:00:00Z';
    const nowMs = Date.parse('2026-12-22T12:30:00Z');

    assert.equal(FREEZING_RISK_TEMP_C, 1.0);

    seedAllPointsForRun(db, points, runIso, '2026-12-22T12:15:00Z', 48, (pt, h) => {
      // Distinct per-hour profile to verify stepped horizons:
      // [0,6): 1.0 mm/h (6h=6mm)
      // [6,24): 0.5 mm/h (18h=9mm -> 24h=15mm)
      // [24,48): 0.25 mm/h (24h=6mm -> 48h=21mm)
      let baseMm = h < 6 ? 1.0 : (h < 24 ? 0.5 : 0.25);
      // Make Maundown (52100) wetter and freezing with snow
      if (pt.point_id === '52100') {
        baseMm *= 2;
        return {
          totalPrecipAmount: baseMm,
          precipitationRate: baseMm,
          probOfPrecipitation: 90,
          totalSnowAmount: h === 3 ? 1.5 : 0,
          screenTemperature: h === 3 ? 0.5 : 4.0
        };
      }
      // Make Hockworthy (45168) trigger snow-only risk even above 1.0C
      if (pt.point_id === '45168' && h === 10) {
        return {
          totalPrecipAmount: baseMm,
          precipitationRate: baseMm,
          totalSnowAmount: 0.4,
          screenTemperature: 2.0
        };
      }
      // Dunball 52163 storm low & strong gusts (mslp in Pa)
      if (pt.point_id === '52163') {
        return {
          totalPrecipAmount: baseMm,
          precipitationRate: baseMm,
          mslp: h === 12 ? 97420 : 100200,
          windSpeed10m: h === 12 ? 18.4 : 8.0,
          windDirectionFrom10m: 235,
          windGustSpeed10m: h === 12 ? 28.6 : 12.0,
          significantWeatherCode: 15
        };
      }
      return {
        totalPrecipAmount: baseMm,
        precipitationRate: baseMm,
        probOfPrecipitation: 50,
        screenTemperature: 6.5
      };
    });

    const snap = getForecastSnapshot(db, { nowMs });
    assert.ok(snap);
    assert.equal(snap.status, 'live');
    assert.equal(snap.stale, false);
    assert.equal(snap.partial, false);
    assert.equal(snap.point_count, 16);
    assert.equal(snap.provenance.attribution, 'Powered by Met Office data');
    assert.equal(snap.provenance.is_civil_state_machine_entity, false);

    // tone_upland has 6 points: 5 at base (6/9/6 -> 15/21) and 1 (52100) at 2x (12/18/12 -> 30/42)
    const tone = snap.zones.tone_upland;
    assert.equal(tone.point_count, 6);
    assert.deepEqual(tone.h0_6_mm, { mean: 7.0, min: 6.0, max: 12.0 });
    assert.deepEqual(tone.h6_24_mm, { mean: 10.5, min: 9.0, max: 18.0 });
    assert.deepEqual(tone.h24_48_mm, { mean: 7.0, min: 6.0, max: 12.0 });
    assert.deepEqual(tone.next_6h_mm, tone.h0_6_mm);
    assert.deepEqual(tone.next_24h_mm, { mean: 17.5, min: 15.0, max: 30.0 });
    assert.deepEqual(tone.next_48h_mm, { mean: 24.5, min: 21.0, max: 42.0 });
    assert.equal(tone.peak_rate_mm_hr, 2.0);
    assert.equal(tone.max_precip_prob_pct, 90);
    assert.equal(tone.max_snow_mm, 1.5);
    assert.equal(tone.min_temp_c, 0.5);
    assert.deepEqual(tone.freezing_risk_points, ['45168', '52100']);
    assert.equal(tone.covered_hours_6h, 6);
    assert.equal(tone.covered_hours_24h, 24);
    assert.equal(tone.covered_hours_48h, 48);
    assert.equal(tone.partial_24h, false);
    assert.equal(tone.partial_48h, false);
    assert.equal(tone.hourly_series.length, 48);
    assert.equal(tone.revision.trend, 'unavailable');

    for (const zId of CANONICAL_FORECAST_ZONE_IDS) {
      assert.ok(snap.zones[zId], `Missing zone ${zId}`);
    }

    // Dunball 52163 co-drivers
    assert.ok(snap.dunball_estuary);
    assert.equal(snap.dunball_estuary.point_id, '52163');
    assert.equal(snap.dunball_estuary.min_mslp_hpa, 974.2);
    assert.equal(snap.dunball_estuary.max_wind_speed_ms, 18.4);
    assert.equal(snap.dunball_estuary.max_wind_gust_ms, 28.6);
    assert.equal(snap.dunball_estuary.hourly.length, 48);

    // Contract validation must pass
    const validation = validateForecastPayload(snap);
    assert.equal(validation.valid, true, validation.errors.join('\n'));
  } finally {
    db.close();
  }
});

test('shrinking-horizon guard flags partial_48h, partial_24h, and stale accurately', () => {
  const db = createTempDb();
  try {
    const { points } = loadForecastPoints();
    const runIso = '2026-12-22T00:00:00Z';
    seedAllPointsForRun(db, points, runIso, '2026-12-22T00:10:00Z', 48);

    // +8h old -> stale (>6h), 40h remaining (<44 => partial_48h, >=22 => !partial_24h)
    const snap8h = getForecastSnapshot(db, { nowMs: Date.parse('2026-12-22T08:00:00Z') });
    assert.equal(snap8h.stale, true);
    assert.equal(snap8h.status, 'stale');
    assert.equal(snap8h.basin.covered_hours_48h, 40);
    assert.equal(snap8h.basin.partial_48h, true);
    assert.equal(snap8h.basin.partial_24h, false);
    assert.equal(snap8h.partial, true);

    // +30h old -> 18h remaining (<22 => partial_24h AND partial_48h)
    const snap30h = getForecastSnapshot(db, { nowMs: Date.parse('2026-12-23T06:00:00Z') });
    assert.equal(snap30h.stale, true);
    assert.equal(snap30h.basin.covered_hours_24h, 18);
    assert.equal(snap30h.basin.partial_24h, true);
    assert.equal(snap30h.basin.partial_48h, true);
    assert.equal(snap30h.partial, true);

    // Short fresh run (30h coverage, only 1h old -> !stale, partial_48h => status 'partial')
    const dbShort = createTempDb();
    try {
      seedAllPointsForRun(dbShort, points, '2026-12-22T12:00:00Z', '2026-12-22T12:10:00Z', 30);
      const snapShort = getForecastSnapshot(dbShort, { nowMs: Date.parse('2026-12-22T13:00:00Z') });
      assert.equal(snapShort.stale, false);
      assert.equal(snapShort.partial_48h, true);
      assert.equal(snapShort.status, 'partial');
    } finally {
      dbShort.close();
    }
  } finally {
    db.close();
  }
});

test('run-to-run revision trend classifies revised_up, revised_down, and steady', () => {
  const { points } = loadForecastPoints();
  const priorRun = '2026-12-22T06:00:00Z';
  const latestRun = '2026-12-22T12:00:00Z';
  const nowMs = Date.parse('2026-12-22T12:15:00Z');

  for (const [latestMm, expectedTrend, checkSign] of [
    [1.0, 'revised_up', (d) => d > 0],
    [0.1, 'revised_down', (d) => d < 0],
    [0.52, 'steady', (d) => Math.abs(d) < 1.5]
  ]) {
    const db = createTempDb();
    try {
      seedAllPointsForRun(db, points, priorRun, '2026-12-22T06:10:00Z', 48, () => ({ totalPrecipAmount: 0.5 }));
      seedAllPointsForRun(db, points, latestRun, '2026-12-22T12:10:00Z', 48, () => ({ totalPrecipAmount: latestMm }));
      const snap = getForecastSnapshot(db, { nowMs });
      assert.equal(snap.prior_model_run_time, priorRun);
      assert.equal(snap.basin.revision.trend, expectedTrend);
      assert.equal(snap.basin.revision.overlap_hours, 42);
      assert.ok(checkSign(snap.basin.revision.delta_mm), `Unexpected delta_mm=${snap.basin.revision.delta_mm} for ${expectedTrend}`);
    } finally {
      db.close();
    }
  }
});

test('pruneOldForecastVintages retains 00Z/12Z runs older than 30d and deletes intermediate hours', () => {
  const db = createTempDb();
  try {
    const pt = loadForecastPoints().points[0];
    const nowMs = Date.parse('2026-12-22T12:00:00Z');
    const old00 = new Date(nowMs - 35 * DAY_MS - 12 * HOUR_MS).toISOString().replace(/\.\d{3}Z$/, 'Z'); // 00Z
    const old06 = new Date(nowMs - 35 * DAY_MS - 6 * HOUR_MS).toISOString().replace(/\.\d{3}Z$/, 'Z');  // 06Z
    const old12 = new Date(nowMs - 35 * DAY_MS).toISOString().replace(/\.\d{3}Z$/, 'Z');                  // 12Z
    const old18 = new Date(nowMs - 35 * DAY_MS + 6 * HOUR_MS).toISOString().replace(/\.\d{3}Z$/, 'Z');  // 18Z
    const recent06 = new Date(nowMs - 5 * DAY_MS - 6 * HOUR_MS).toISOString().replace(/\.\d{3}Z$/, 'Z');

    for (const r of [old00, old06, old12, old18, recent06]) {
      ingestForecastRows(db, parseSpotGeoJson(makeGeoJson(r, 2), pt, r));
    }
    const deleted = pruneOldForecastVintages(db, nowMs, 30);
    assert.equal(deleted, 4, 'Should delete 2 rows each from old 06Z and 18Z runs');

    const remaining = db.prepare('SELECT DISTINCT model_run_time FROM rainfall_forecasts ORDER BY model_run_time ASC').all().map((x) => x.model_run_time);
    assert.deepEqual(remaining, [old00, old12, recent06]);
  } finally {
    db.close();
  }
});

test('pollMetOfficeForecasts handles missing key, startup quota guard, force, and 429 circuit breaker', async () => {
  const db = createTempDb();
  try {
    const { points } = loadForecastPoints();
    const nowMs = Date.parse('2026-12-22T12:10:00Z');
    const runIso = '2026-12-22T12:00:00Z';

    // 1. Missing API key degrades cleanly without calling fetch
    let fetchCalls = 0;
    const noKeyRes = await pollMetOfficeForecasts(db, {
      apiKey: '',
      nowMs,
      paceMs: 0,
      fetchFn: async () => { fetchCalls++; throw new Error('Should not fetch'); }
    });
    assert.equal(noKeyRes.ok, true);
    assert.equal(noKeyRes.skipped, true);
    assert.equal(noKeyRes.reason, 'missing_api_key');
    assert.equal(fetchCalls, 0);

    // 2. Full 16-point successful poll
    const seenHeaders = [];
    const okRes = await pollMetOfficeForecasts(db, {
      apiKey: 'test-key-123',
      nowMs,
      paceMs: 0,
      fetchFn: async (url, opts) => {
        fetchCalls++;
        seenHeaders.push({ url, apikey: opts.headers.apikey, accept: opts.headers.Accept, redirect: opts.redirect });
        return new Response(JSON.stringify(makeGeoJson(runIso, 48)), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.fetched, 16);
    assert.equal(okRes.inserted, 16 * 48);
    assert.equal(fetchCalls, 16);
    assert.equal(seenHeaders[0].apikey, 'test-key-123');
    assert.equal(seenHeaders[0].accept, 'application/json');
    assert.equal(seenHeaders[0].redirect, 'error');

    // 3. Startup quota guard skips within 2.5h
    const guard = checkStartupQuotaGuard(db, { nowMs: nowMs + HOUR_MS, expectedPointCount: points.length });
    assert.equal(guard.fresh, true);
    const cachedRes = await pollMetOfficeForecasts(db, {
      apiKey: 'test-key-123',
      nowMs: nowMs + HOUR_MS,
      paceMs: 0,
      fetchFn: async () => { fetchCalls++; throw new Error('Quota guard must block fetch'); }
    });
    assert.equal(cachedRes.ok, true);
    assert.equal(cachedRes.skipped, true);
    assert.equal(cachedRes.reason, 'fresh_cache');
    assert.equal(fetchCalls, 16);

    // 4. force: true bypasses quota guard; HTTP 429 aborts remaining points immediately
    let calls429 = 0;
    const rlRes = await pollMetOfficeForecasts(db, {
      apiKey: 'test-key-123',
      nowMs: nowMs + HOUR_MS,
      force: true,
      paceMs: 0,
      fetchFn: async () => {
        calls429++;
        if (calls429 === 3) {
          return new Response('Rate limited', { status: 429 });
        }
        return new Response(JSON.stringify(makeGeoJson(runIso, 48)), { status: 200 });
      }
    });
    assert.equal(rlRes.ok, false);
    assert.equal(rlRes.rate_limited, true);
    assert.equal(rlRes.status, 429);
    assert.equal(calls429, 3, 'Circuit breaker must stop immediately on HTTP 429');
    assert.equal(rlRes.aborted_points, 14);
  } finally {
    db.close();
  }
});

test('pollMetOfficeForecasts rejects oversized (>2 MiB) response bodies', async () => {
  const db = createTempDb();
  try {
    const pt = loadForecastPoints().points[0];
    const huge = 'x'.repeat(2 * 1024 * 1024 + 10);
    const res = await pollMetOfficeForecasts(db, {
      apiKey: 'test-key-123',
      points: [pt],
      paceMs: 0,
      fetchFn: async () => new Response(huge, { status: 200 })
    });
    assert.equal(res.ok, false);
    assert.equal(res.failed, 1);
    assert.equal(res.fetched, 0);
  } finally {
    db.close();
  }
});

test('validateForecastPayload rejects forbidden keys, missing attribution, civil entity misuse, and missing caveats', () => {
  const db = createTempDb();
  try {
    const { points } = loadForecastPoints();
    seedAllPointsForRun(db, points, '2026-12-22T12:00:00Z', '2026-12-22T12:05:00Z', 48);
    const base = getForecastSnapshot(db, { nowMs: Date.parse('2026-12-22T12:10:00Z') });

    assert.equal(validateForecastPayload(base).valid, true);

    const withCumecs = structuredClone(base);
    withCumecs.basin.cumecs = 12.3;
    assert.equal(validateForecastPayload(withCumecs).valid, false);

    const withPredictedStage = structuredClone(base);
    withPredictedStage.zones.tone_upland.predicted_stage_maod = 7.5;
    assert.equal(validateForecastPayload(withPredictedStage).valid, false);

    const badAttr = structuredClone(base);
    badAttr.provenance = { ...FORECAST_PROVENANCE, attribution: 'Some weather feed' };
    assert.equal(validateForecastPayload(badAttr).valid, false);

    const badEntity = structuredClone(base);
    badEntity.provenance = { ...FORECAST_PROVENANCE, is_civil_state_machine_entity: true };
    assert.equal(validateForecastPayload(badEntity).valid, false);

    const badCaveat = structuredClone(base);
    badCaveat.provenance = { ...FORECAST_PROVENANCE, uncertainty_caveats: ['Weather may change.'] };
    assert.equal(validateForecastPayload(badCaveat).valid, false);
  } finally {
    db.close();
  }
});
