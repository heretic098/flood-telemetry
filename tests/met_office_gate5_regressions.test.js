/**
 * Gate 5 Regression Tests for Stage 1 (Issues #81 & #82, Board #11/#12)
 *
 * Covers BLOCKER-1..5 and OBS-1..3:
 * - Multi-feature FeatureCollection isolation (no cross-feature fusion)
 * - Feed-level rel="related" issued snapshot + relative href + MET_OFFICE_NSWWS_FEED_URL
 * - affectedAreas objects ({ regionName }), whatToExpect string[], warningType
 * - Linear-time extractXmlAttrs on 20 KB malformed <link ...> (zero ReDoS)
 * - Split-run/partial model_run_time fallback, fetched_at refresh with immutable met cols,
 *   shouldAbort shutdown guard, and 48h upper bound in computeRevisionTrend
 * - /api/events CLEARED warnings in closed_in_window, human carryover summary + attribution,
 *   and 304 Not Modified local valid_to <= nowMs expiry sweep
 * - OBS-1 licence purity regex, OBS-2 sanitized poller error string, OBS-3 path prefix & finite ring
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import Database from 'better-sqlite3';

import { runMigrations } from '../src/js/db_migrations.js';
import {
  extractFeedRelatedGeoJsonUrl,
  parseAtomFeed,
  pollMetOfficeWeatherWarnings,
  getWeatherWarningsSnapshot,
  resetWeatherWarningsPollerState,
  validateMetOfficeApiUrl,
  pointInGeoJson
} from '../src/js/api/weather_warnings_ingest.js';
import {
  loadForecastPoints,
  ingestForecastRows,
  pollMetOfficeForecasts,
  getForecastSnapshot,
  normalizeUtcHourIso
} from '../src/js/api/forecast_ingest.js';
import { validateForecastPayload } from '../src/js/contracts/index.js';

function createCleanDb() {
  const db = new Database(':memory:');
  runMigrations(db);
  return db;
}

const SOMERSET_POLY = {
  type: 'Polygon',
  coordinates: [[
    [-3.45, 50.90],
    [-2.60, 50.90],
    [-2.60, 51.25],
    [-3.45, 51.25],
    [-3.45, 50.90]
  ]]
};

const SCOTLAND_POLY = {
  type: 'Polygon',
  coordinates: [[
    [-5.0, 56.0],
    [-3.0, 56.0],
    [-3.0, 57.5],
    [-5.0, 57.5],
    [-5.0, 56.0]
  ]]
};

function mockResponse(body, { status = 200, headers = {} } = {}) {
  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => map.get(String(k).toLowerCase()) ?? null },
    text: async () => text,
    arrayBuffer: async () => Buffer.from(text, 'utf8')
  };
}

test('BLOCKER-1 & BLOCKER-2: multi-feature FeatureCollection isolates Somerset metadata, honors feed-level issued snapshot, relative href, affectedAreas objects, whatToExpect[], and warningType', async () => {
  resetWeatherWarningsPollerState();
  const db = createCleanDb();
  const prevOverride = process.env.MET_OFFICE_NSWWS_FEED_URL;
  process.env.MET_OFFICE_NSWWS_FEED_URL = 'https://data.hub.api.metoffice.gov.uk/nswws/v1.1/objects/feed';
  const nowMs = Date.parse('2026-12-22T12:00:00Z');

  try {
    const atomXml = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <link rel="related" type="application/vnd.geo+json" href="/nswws/v1.1/objects/issued/snap-001/" />
        <entry>
          <id>urn:uuid:entry-unrelated-001</id>
          <updated>2026-12-22T11:30:00Z</updated>
          <title>Unrelated UK entry</title>
          <link rel="alternate" type="application/vnd.geo+json" href="/nswws/v1.1/objects/updated/upd-001/" />
        </entry>
      </feed>`;

    assert.equal(
      extractFeedRelatedGeoJsonUrl(atomXml, process.env.MET_OFFICE_NSWWS_FEED_URL),
      'https://data.hub.api.metoffice.gov.uk/nswws/v1.1/objects/issued/snap-001/'
    );
    const parsedEntries = parseAtomFeed(atomXml, process.env.MET_OFFICE_NSWWS_FEED_URL);
    assert.equal(
      parsedEntries[0].geojson_url,
      'https://data.hub.api.metoffice.gov.uk/nswws/v1.1/objects/updated/upd-001/'
    );

    const issuedFc = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {
            warningId: 'scotland-red-wind',
            warningLevel: 'RED',
            warningType: 'Wind',
            warningHeadline: 'Red warning of wind in Scotland',
            validFromDate: '2026-12-22T06:00:00Z',
            validToDate: '2026-12-23T06:00:00Z',
            affectedAreas: [{ regionName: 'Highlands & Eilean Siar', regionCode: 'HE' }]
          },
          geometry: SCOTLAND_POLY
        },
        {
          type: 'Feature',
          properties: {
            warningId: 'somerset-yellow-rain',
            warningLevel: 'YELLOW',
            warningType: 'Rain',
            warningHeadline: 'Yellow warning of rain across Somerset',
            whatToExpect: ['Spray and flooding on roads.', 'Bus and train delays likely.'],
            validFromDate: '2026-12-22T08:00:00Z',
            validToDate: '2026-12-23T08:00:00Z',
            affectedAreas: [
              { regionName: 'South West England', regionCode: 'SW' },
              { regionName: 'South West England', regionCode: 'SW' }
            ]
          },
          geometry: SOMERSET_POLY
        }
      ]
    };

    const unrelatedEntryFc = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {
            warningId: 'entry-scotland-only',
            warningLevel: 'YELLOW',
            warningType: 'Snow',
            validFromDate: '2026-12-22T09:00:00Z',
            validToDate: '2026-12-23T09:00:00Z'
          },
          geometry: SCOTLAND_POLY
        }
      ]
    };

    const calledUrls = [];
    const res = await pollMetOfficeWeatherWarnings(db, {
      apiKey: 'test-secret-key',
      nowMs,
      fetchFn: async (url) => {
        calledUrls.push(url);
        if (url === 'https://data.hub.api.metoffice.gov.uk/nswws/v1.1/objects/feed') {
          return mockResponse(atomXml, { headers: { etag: '"v1"' } });
        }
        if (url === 'https://data.hub.api.metoffice.gov.uk/nswws/v1.1/objects/issued/snap-001/') {
          return mockResponse(issuedFc);
        }
        if (url === 'https://data.hub.api.metoffice.gov.uk/nswws/v1.1/objects/updated/upd-001/') {
          return mockResponse(unrelatedEntryFc);
        }
        return mockResponse('', { status: 404 });
      }
    });

    assert.equal(res.ok, true);
    assert.ok(calledUrls.includes('https://data.hub.api.metoffice.gov.uk/nswws/v1.1/objects/feed'));
    assert.ok(calledUrls.includes('https://data.hub.api.metoffice.gov.uk/nswws/v1.1/objects/issued/snap-001/'));

    const snap = getWeatherWarningsSnapshot(db, { nowMs });
    assert.equal(snap.warnings.length, 1, 'Only Somerset feature may be ingested; Scotland RED Wind must NOT fuse');
    const w = snap.warnings[0];
    assert.equal(w.warning_id, 'somerset-yellow-rain');
    assert.equal(w.warning_level, 'YELLOW');
    assert.deepEqual(w.hazards, ['Rain']);
    assert.deepEqual(w.affected_regions, ['South West England']);
    assert.equal(w.summary, 'Spray and flooding on roads. Bus and train delays likely.');

    // If a subsequent poll gets a failing issued snapshot, a rolling 24h entry MUST NOT absence-clear Somerset's warning!
    const resFailSnap = await pollMetOfficeWeatherWarnings(db, {
      apiKey: 'test-secret-key',
      nowMs: nowMs + 600000,
      fetchFn: async (url) => {
        if (url === 'https://data.hub.api.metoffice.gov.uk/nswws/v1.1/objects/feed') {
          return mockResponse(atomXml);
        }
        if (url === 'https://data.hub.api.metoffice.gov.uk/nswws/v1.1/objects/issued/snap-001/') {
          return mockResponse('upstream error', { status: 503 });
        }
        return mockResponse(unrelatedEntryFc);
      }
    });
    assert.equal(resFailSnap.ok, true);
    assert.equal(getWeatherWarningsSnapshot(db, { nowMs: nowMs + 600000 }).warnings.length, 1, 'Failed issued snapshot must not falsely clear active Somerset warning');
  } finally {
    if (prevOverride === undefined) delete process.env.MET_OFFICE_NSWWS_FEED_URL;
    else process.env.MET_OFFICE_NSWWS_FEED_URL = prevOverride;
    db.close();
  }
});

test('BLOCKER-3: malformed 20 KB Atom <link> parses in linear time (zero ReDoS)', () => {
  const maliciousXml = `<feed><link ${'a'.repeat(20000)}></feed>`;
  const start = Date.now();
  const entries = parseAtomFeed(maliciousXml);
  const elapsedMs = Date.now() - start;
  assert.deepEqual(entries, []);
  assert.ok(elapsedMs < 50, `Expected linear-time XML scan (<50ms), took ${elapsedMs}ms`);
});

test('BLOCKER-4: split-run fallback avoids blanking zones/Dunball, fetched_at advances with immutable met columns, shouldAbort stops cleanly, and revision trend caps at 48h', async () => {
  const db = createCleanDb();
  const { points } = loadForecastPoints();
  const completeRunMs = Date.parse('2026-12-22T06:00:00Z');
  const priorRunMs = Date.parse('2026-12-22T00:00:00Z');
  const partialNewRunMs = Date.parse('2026-12-22T09:00:00Z');
  const nowMs = Date.parse('2026-12-22T10:00:00Z');

  try {
    const makeRows = (runMs, precipFn, fetchedIso, pts = points, hours = 52) => {
      const out = [];
      for (const pt of pts) {
        for (let h = 0; h < hours; h++) {
          out.push({
            point_id: pt.point_id,
            model_run_time: normalizeUtcHourIso(runMs),
            target_time: normalizeUtcHourIso(runMs + h * 3600000),
            catchment_id: pt.catchment_id,
            zone_id: pt.zone_id,
            lead_hours: h,
            precip_mm: precipFn(h, pt),
            precip_rate_mm_hr: precipFn(h, pt),
            precip_prob_pct: 50,
            snow_mm: 0,
            screen_temp_c: 8,
            mslp_hpa: 1005,
            wind_speed_10m_ms: pt.point_id === '52163' ? 9.5 : 5,
            wind_dir_deg: 240,
            wind_gust_10m_ms: 14,
            weather_code: 12,
            fetched_at: fetchedIso
          });
        }
      }
      return out;
    };

    // Seed prior 00Z complete run (with huge spike past 48h from 10Z anchor that MUST NOT affect revision trend!)
    ingestForecastRows(db, makeRows(priorRunMs, (h) => (h >= 60 ? 100 : 1.0), '2026-12-22T00:10:00Z', points, 64));
    // Seed 06Z complete 16-point run
    ingestForecastRows(db, makeRows(completeRunMs, () => 1.0, '2026-12-22T06:10:00Z', points, 56));
    // Refresh same 06Z run with later fetched_at and different precip_mm: fetched_at advances, precip_mm stays immutable!
    const dupRes = ingestForecastRows(db, makeRows(completeRunMs, () => 9.9, '2026-12-22T09:10:00Z', [points[0]], 1));
    assert.equal(dupRes.inserted, 0);
    const refreshed = db.prepare(
      'SELECT precip_mm, fetched_at FROM rainfall_forecasts WHERE point_id = ? AND model_run_time = ? ORDER BY target_time ASC LIMIT 1'
    ).get(points[0].point_id, normalizeUtcHourIso(completeRunMs));
    assert.equal(refreshed.precip_mm, 1.0, 'Meteorological columns must stay immutable');
    assert.equal(refreshed.fetched_at, '2026-12-22T09:10:00Z', 'fetched_at must advance on duplicate unchanged run');

    // Seed partial newer 09Z run (only 2 points, e.g. mid-batch 429)
    ingestForecastRows(db, makeRows(partialNewRunMs, () => 2.0, '2026-12-22T09:15:00Z', points.slice(0, 2), 48));

    const snap = getForecastSnapshot(db, { nowMs });
    assert.equal(snap.model_run_time, normalizeUtcHourIso(completeRunMs), 'Must prefer fresh complete 06Z run over partial 09Z run');
    assert.equal(snap.point_count, 16);
    assert.ok(snap.dunball_estuary, 'Dunball estuary block must remain populated');
    assert.equal(snap.basin.revision.trend, 'steady', 'Spike beyond 48h window must be excluded from revision trend');

    // Verify shouldAbort stops loop immediately without calling fetchFn
    let fetchCalls = 0;
    const abortRes = await pollMetOfficeForecasts(db, {
      apiKey: 'spot-secret-key',
      force: true,
      paceMs: 0,
      shouldAbort: () => true,
      fetchFn: async () => { fetchCalls++; return mockResponse({}); }
    });
    assert.equal(abortRes.ok, true);
    assert.equal(abortRes.aborted, true);
    assert.equal(fetchCalls, 0);

    // OBS-2: sanitized error on 429 rate limit
    const rlRes = await pollMetOfficeForecasts(db, {
      apiKey: 'super-secret-spot-key',
      force: true,
      paceMs: 0,
      fetchFn: async () => mockResponse('too many requests', { status: 429 })
    });
    assert.equal(rlRes.ok, false);
    assert.match(rlRes.error, /429/);
    assert.ok(!rlRes.error.includes('super-secret-spot-key'));
  } finally {
    db.close();
  }
});

test('BLOCKER-5: 304 Not Modified expires overdue warnings, /api/events surfaces CLEARED in closed_in_window & human carryover summary with Met Office attribution', async () => {
  resetWeatherWarningsPollerState();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate5-events-'));
  const prevDbPath = process.env.DB_PATH;
  const prevBufDir = process.env.CAMERA_BUFFER_DIR;
  process.env.DB_PATH = path.join(tmpDir, 'events.db');
  process.env.CAMERA_BUFFER_DIR = path.join(tmpDir, 'buf');

  const serverMod = await import(`../server.js?gate5=${Date.now()}`);
  const testDb = serverMod.db;
  const testServer = http.createServer((req, res) => serverMod.server.emit('request', req, res));
  await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
  const port = testServer.address().port;

  const getJson = (urlPath) => new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}${urlPath}`, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ statusCode: res.statusCode, json: JSON.parse(body) }));
    }).on('error', reject);
  });

  try {
    const nowMs = Date.now();
    const issuedIso = normalizeUtcHourIso(nowMs - 48 * 3600000);
    const futureValidTo = normalizeUtcHourIso(nowMs + 24 * 3600000);
    const soonValidTo = normalizeUtcHourIso(nowMs + 1 * 3600000);

    // 1. Seed active warning directly via poll (one long-running carryover, one soon expiring)
    const atomXml = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <link rel="related" type="application/vnd.geo+json" href="https://data.hub.api.metoffice.gov.uk/warnings/v1/objects/issued/snap/" />
      </feed>`;
    const fc = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {
            warningId: 'raw-uuid-carryover-9999',
            warningLevel: 'AMBER',
            warningType: 'Rain and Wind',
            validFromDate: issuedIso,
            validToDate: futureValidTo,
            issuedDate: issuedIso
          },
          geometry: SOMERSET_POLY
        },
        {
          type: 'Feature',
          properties: {
            warningId: 'raw-uuid-expire-8888',
            warningLevel: 'YELLOW',
            warningType: 'Rain',
            validFromDate: issuedIso,
            validToDate: soonValidTo,
            issuedDate: issuedIso
          },
          geometry: SOMERSET_POLY
        }
      ]
    };

    await pollMetOfficeWeatherWarnings(testDb, {
      apiKey: 'test-key',
      nowMs,
      feedUrl: 'https://data.hub.api.metoffice.gov.uk/warnings/v1/objects/feed',
      fetchFn: async (url) => url.endsWith('/feed')
        ? mockResponse(atomXml, { headers: { etag: '"e1"' } })
        : mockResponse(fc)
    });

    // Check carryover in /api/events?window=24h -> must NOT emit raw UUID and MUST include Powered by Met Office data
    const carryRes = await getJson('/api/events?window=24h&event_class=context&min_severity=1');
    assert.equal(carryRes.statusCode, 200);
    const carryRow = carryRes.json.still_active_carryover.find((r) => r.episode_key === 'met_office_warning:raw-uuid-carryover-9999');
    assert.ok(carryRow, 'Active long-running warning must appear in still_active_carryover');
    assert.ok(!carryRow.summary_text.includes('raw-uuid-carryover-9999'), 'Carryover summary must not leak raw UUID');
    assert.match(carryRow.summary_text, /Powered by Met Office data/);

    // Advance clock past soonValidTo and simulate HTTP 304 Not Modified
    const afterExpireMs = Date.parse(soonValidTo) + 60000;
    const res304 = await pollMetOfficeWeatherWarnings(testDb, {
      apiKey: 'test-key',
      nowMs: afterExpireMs,
      feedUrl: 'https://data.hub.api.metoffice.gov.uk/warnings/v1/objects/feed',
      fetchFn: async () => mockResponse('', { status: 304 })
    });
    assert.equal(res304.ok, true);
    assert.equal(res304.not_modified, true);
    assert.equal(res304.cleared, 1, '304 Not Modified must still run local valid_to <= nowMs expiry sweep');

    const expiredDbRow = testDb.prepare(
      "SELECT warning_status FROM weather_warnings WHERE warning_id = 'raw-uuid-expire-8888'"
    ).get();
    assert.equal(expiredDbRow.warning_status, 'EXPIRED');

    // Verify CLEARED warning appears in /api/events closed_in_window
    const allEventsRes = await getJson('/api/events?window=all&event_class=context&min_severity=1');
    assert.equal(allEventsRes.statusCode, 200);
    const closedRow = allEventsRes.json.closed_in_window.find((r) => r.episode_key === 'met_office_warning:raw-uuid-expire-8888');
    assert.ok(closedRow, 'CLEARED Met Office warning must appear in closed_in_window');
    assert.equal(closedRow.transition_type, 'CLEARED');
    assert.match(closedRow.summary_text, /Powered by Met Office data/);
  } finally {
    await new Promise((resolve) => testServer.close(resolve));
    if (testDb && testDb.open) testDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (prevDbPath === undefined) delete process.env.DB_PATH;
    else process.env.DB_PATH = prevDbPath;
    if (prevBufDir === undefined) delete process.env.CAMERA_BUFFER_DIR;
    else process.env.CAMERA_BUFFER_DIR = prevBufDir;
  }
});

test('OBS-1 & OBS-3: forecast licence purity regex, API path allowlist, and non-finite GeoJSON ring pre-filter', () => {
  const badLicence = validateForecastPayload({
    status: 'unavailable',
    catchment_id: 'somerset',
    provenance: {
      authority: 'UK Met Office',
      source_url: 'https://datahub.metoffice.gov.uk/',
      licence: 'CC BY-SA 4.0',
      attribution: 'Powered by Met Office data',
      model_name: 'Global Spot',
      spatial_resolution: '~2 km',
      cadence_hours: 1,
      is_civil_state_machine_entity: false,
      timestamp_convention: 'UTC',
      uncertainty_caveats: ['Orographic enhancement possible.']
    },
    generated_at: '2026-12-22T12:00:00Z',
    model_run_time: null,
    fetched_at: null,
    prior_model_run_time: null,
    run_age_hours: null,
    stale: false,
    partial: false,
    partial_24h: false,
    partial_48h: false,
    freezing_risk_temp_c: 1.0,
    point_count: 0,
    basin: null,
    zones: null,
    dunball_estuary: null
  });
  assert.equal(badLicence.valid, false);
  assert.ok(badLicence.errors.some((e) => /CC BY-SA|DataHub Terms/i.test(e)));

  assert.throws(() => validateMetOfficeApiUrl('https://data.hub.api.metoffice.gov.uk/admin/secrets'), /Unapproved API path/);
  assert.doesNotThrow(() => validateMetOfficeApiUrl('https://data.hub.api.metoffice.gov.uk/nswws/v1.1/objects/feed'));

  const dirtyPoly = {
    type: 'Polygon',
    coordinates: [[
      [-3.4, 50.9],
      [NaN, 50.9],
      [-2.6, 50.9],
      [-2.6, 51.2],
      [-3.4, 51.2],
      [-3.4, 50.9]
    ]]
  };
  assert.equal(pointInGeoJson(-3.0, 51.05, dirtyPoly), true);
});

test('BLOCKER-1 newest-first Atom entries + empty issued FeatureCollection preserve AMBER/CANCELLED and never resurrect older YELLOW/ISSUED', async () => {
  resetWeatherWarningsPollerState();
  const db = createCleanDb();
  const nowMs = Date.parse('2026-12-22T12:00:00Z');

  try {
    const atomXml = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <link rel="related" type="application/vnd.geo+json" href="https://data.hub.api.metoffice.gov.uk/warnings/v1/objects/issued/snap-empty/" />
        <entry>
          <id>urn:uuid:w1-cancel-1100</id>
          <updated>2026-12-22T11:00:00Z</updated>
          <title>Amber Rain cancelled</title>
          <link rel="alternate" type="application/vnd.geo+json" href="https://data.hub.api.metoffice.gov.uk/warnings/v1/objects/updated/w1-1100/" />
        </entry>
        <entry>
          <id>urn:uuid:w1-issue-1000</id>
          <updated>2026-12-22T10:00:00Z</updated>
          <title>Yellow Rain issued</title>
          <link rel="alternate" type="application/vnd.geo+json" href="https://data.hub.api.metoffice.gov.uk/warnings/v1/objects/updated/w1-1000/" />
        </entry>
      </feed>`;

    const emptyIssuedFc = { type: 'FeatureCollection', features: [] };
    const cancel1100Fc = {
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        properties: {
          warningId: 'w1-newest-first',
          warningLevel: 'AMBER',
          warningType: 'Rain',
          warningStatus: 'CANCELLED',
          validFromDate: '2026-12-22T09:00:00Z',
          validToDate: '2026-12-23T09:00:00Z',
          issuedDate: '2026-12-22T11:00:00Z'
        },
        geometry: SOMERSET_POLY
      }]
    };
    const issue1000Fc = {
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        properties: {
          warningId: 'w1-newest-first',
          warningLevel: 'YELLOW',
          warningType: 'Rain',
          warningStatus: 'ACTIVE',
          validFromDate: '2026-12-22T09:00:00Z',
          validToDate: '2026-12-23T09:00:00Z',
          issuedDate: '2026-12-22T10:00:00Z'
        },
        geometry: SOMERSET_POLY
      }]
    };

    const res = await pollMetOfficeWeatherWarnings(db, {
      apiKey: 'test-key',
      nowMs,
      feedUrl: 'https://data.hub.api.metoffice.gov.uk/warnings/v1/objects/feed',
      fetchFn: async (url) => {
        if (url.endsWith('/feed')) return mockResponse(atomXml);
        if (url.endsWith('/snap-empty/')) return mockResponse(emptyIssuedFc);
        if (url.endsWith('/w1-1100/')) return mockResponse(cancel1100Fc);
        if (url.endsWith('/w1-1000/')) return mockResponse(issue1000Fc);
        return mockResponse('', { status: 404 });
      }
    });
    assert.equal(res.ok, true);

    const stored = db.prepare(
      "SELECT warning_level, warning_status, temporal_status FROM weather_warnings WHERE warning_id = 'w1-newest-first'"
    ).get();
    assert.equal(stored.warning_level, 'AMBER', 'Newer 11:00Z AMBER must not be overwritten by older 10:00Z YELLOW');
    assert.equal(stored.warning_status, 'CANCELLED', 'CANCELLED state must not be resurrected as ACTIVE');
    assert.equal(stored.temporal_status, 'CANCELLED');

    const activeSnap = getWeatherWarningsSnapshot(db, { nowMs });
    assert.equal(activeSnap.counts.total_current, 0);
    assert.equal(activeSnap.warnings.length, 0);

    // Also verify a valid empty issued FeatureCollection absence-clears a previously ACTIVE warning
    db.prepare(`
      INSERT INTO weather_warnings (
        catchment_id, warning_id, warning_level, normalized_severity, hazards_json, is_dual_hazard,
        warning_status, temporal_status, headline, affected_regions_json, affected_zones_json,
        zone_coverage_json, max_zone_coverage_pct, basin_overlap_km2, valid_from, valid_to, issued_at, last_seen_at
      ) VALUES ('somerset', 'w2-was-active', 'YELLOW', 1, '["Rain"]', 0, 'ACTIVE', 'ACTIVE_NOW',
        'Old active', '[]', '[]', '{}', 20, 100, '2026-12-22T09:00:00Z', '2026-12-23T09:00:00Z', '2026-12-22T09:00:00Z', '2026-12-22T10:00:00Z')
    `).run();

    const clearRes = await pollMetOfficeWeatherWarnings(db, {
      apiKey: 'test-key',
      nowMs: nowMs + 600000,
      feedUrl: 'https://data.hub.api.metoffice.gov.uk/warnings/v1/objects/feed',
      fetchFn: async (url) => {
        if (url.endsWith('/feed')) return mockResponse(atomXml);
        if (url.endsWith('/snap-empty/')) return mockResponse(emptyIssuedFc);
        return mockResponse('', { status: 404 });
      }
    });
    assert.equal(clearRes.ok, true);
    const w2 = db.prepare("SELECT warning_status FROM weather_warnings WHERE warning_id = 'w2-was-active'").get();
    assert.equal(w2.warning_status, 'CLEARED', 'Empty valid issued FeatureCollection must absence-clear previously active warnings');
  } finally {
    db.close();
  }
});
