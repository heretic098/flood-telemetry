/**
 * Hermetic Test Suite: Met Office NSWWS Weather Warnings Ingestion (Issue #81)
 *
 * Covers [RULE-TEST-02], [RULE-SEC-02], [RULE-PROV-01], [RULE-CALC-01], [RULE-ENT-01]:
 * - Airy 1830 OSGB36 -> WGS84 Helmert accuracy against all 14 RAINGAUGE_REGISTRY stations
 * - Somerset 1,770-cell 4-zone grid caching
 * - Dual-hazard & non-hydrological hazard filtering
 * - GeoJSON Polygon, MultiPolygon, and interior hole exclusion
 * - Edge-clip gate (<5% & <15 km² rejected vs >=5% or >=15 km² accepted)
 * - Dynamic temporal classification (ACTIVE_NOW, UPCOMING, EXPIRED, CANCELLED)
 * - Missing API key graceful skip
 * - Conditional HTTP 304 Not Modified & UUID/updated cache skip (in-memory & DB)
 * - Strict HTTPS SSRF rejection on hostile feed/GeoJSON URLs & public URL stripping
 * - 5 MiB body size cap enforcement
 * - Segregated WEATHER_WARNINGS_DDL + causal_changelog_events lifecycle (RAISED/UPDATED/ESCALATE/CLEARED)
 * - Zero-trust empty-feed dropout guard & telemetry_events isolation
 * - Contract schema validation & Met Office attribution purity
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { RAINGAUGE_REGISTRY } from '../src/js/hydro_engine.js';
import { runMigrations } from '../src/js/db_migrations.js';
import {
  WEATHER_WARNINGS_DDL,
  MET_OFFICE_NSWWS_FEED_URL,
  osgb36ToWgs84,
  loadSomersetGridCellsWgs84,
  pointInGeoJson,
  computeSomersetOverlap,
  parseAtomFeed,
  parseHydrologicalHazards,
  computeTemporalStatus,
  sanitizeText,
  validateMetOfficeApiUrl,
  validatePublicMetOfficeUrl,
  pollMetOfficeWeatherWarnings,
  getWeatherWarningsSnapshot,
  resetWeatherWarningsPollerState
} from '../src/js/api/weather_warnings_ingest.js';
import { validateWeatherWarningsPayload } from '../src/js/contracts/api_weather_warnings_schema.js';

function createTempDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nswws-test-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const db = new Database(dbPath);
  runMigrations(db);
  db.exec(WEATHER_WARNINGS_DDL);
  const cleanup = () => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };
  return { db, cleanup };
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function boxPolygon(minLon, minLat, maxLon, maxLat) {
  return {
    type: 'Polygon',
    coordinates: [[
      [minLon, minLat],
      [maxLon, minLat],
      [maxLon, maxLat],
      [minLon, maxLat],
      [minLon, minLat]
    ]]
  };
}

function makeAtomFeed(entries) {
  const items = entries.map((e) => `
    <entry>
      <id>${e.id}</id>
      <updated>${e.updated}</updated>
      <title>${e.title || 'Weather Warning'}</title>
      <summary>${e.summary || ''}</summary>
      ${e.geojsonUrl ? `<link rel="enclosure" type="application/geo+json" href="${e.geojsonUrl}" />` : ''}
      ${e.publicUrl ? `<link rel="alternate" type="text/html" href="${e.publicUrl}" />` : ''}
    </entry>
  `).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
    <feed xmlns="http://www.w3.org/2005/Atom">
      <title>Met Office NSWWS Warnings</title>
      ${items}
    </feed>`;
}

function makeWarningFeature(opts = {}) {
  return {
    type: 'Feature',
    geometry: opts.geometry || boxPolygon(-3.35, 50.90, -2.65, 51.20),
    properties: {
      warningId: opts.warningId || 'warn-001',
      warningLevel: opts.warningLevel || 'YELLOW',
      weatherType: opts.weatherType || 'Rain',
      warningStatus: opts.warningStatus || 'ACTIVE',
      warningHeadline: opts.headline || 'Yellow warning of rain for South West England',
      warningFurtherDetails: opts.summary || 'Persistent heavy rain may cause surface water flooding.',
      warningImpact: opts.impact || 'Medium',
      warningLikelihood: opts.likelihood || 'Low',
      affectedRegions: opts.regions || ['South West England'],
      validFromDate: opts.validFrom || '2026-12-22T20:00:00Z',
      validToDate: opts.validTo || '2026-12-23T08:00:00Z',
      issuedDate: opts.issuedAt || '2026-12-22T18:00:00Z',
      warningUrl: opts.publicUrl !== undefined
        ? opts.publicUrl
        : 'https://weather.metoffice.gov.uk/warnings-and-advice/uk-warnings#?id=warn-001'
    }
  };
}

function mockResponse(body, init = {}) {
  const status = init.status ?? 200;
  const headersMap = new Map();
  if (init.headers) {
    for (const [k, v] of Object.entries(init.headers)) {
      headersMap.set(k.toLowerCase(), String(v));
    }
  }
  const buf = typeof body === 'string'
    ? Buffer.from(body, 'utf8')
    : (Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body), 'utf8'));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => headersMap.get(String(name).toLowerCase()) ?? null
    },
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
    async text() {
      return buf.toString('utf8');
    }
  };
}

test('OSGB36 -> WGS84 Helmert transform matches all 14 RAINGAUGE_REGISTRY stations within 25 m', () => {
  const stations = Object.values(RAINGAUGE_REGISTRY);
  assert.equal(stations.length, 14);
  for (const st of stations) {
    const { easting, northing, lat, long } = st.coordinates;
    const conv = osgb36ToWgs84(easting, northing);
    const errMeters = haversineMeters(lat, long, conv.lat, conv.lon);
    assert.ok(
      errMeters < 25,
      `Station ${st.id} conversion error ${errMeters.toFixed(1)} m exceeds 25 m threshold`
    );
  }
});

test('loadSomersetGridCellsWgs84 caches all 1,770 cells across 4 somerset-tagged zones', () => {
  const grid = loadSomersetGridCellsWgs84();
  assert.equal(grid.total_cells, 1770);
  assert.equal(grid.zones.tone_upland.total_cells, 612);
  assert.equal(grid.zones.parrett_upland.total_cells, 384);
  assert.equal(grid.zones.isle_upland.total_cells, 230);
  assert.equal(grid.zones.moors_lowland.total_cells, 544);
  for (const z of Object.values(grid.zones)) {
    assert.equal(z.catchment_id, 'somerset');
  }
});

test('parseHydrologicalHazards handles dual hazards, aliases, and ignores non-hydrological warnings', () => {
  assert.deepEqual(parseHydrologicalHazards('Rain and Wind'), {
    hazards: ['Rain', 'Wind'],
    is_dual_hazard: true,
    raw_weather_type: 'Rain and Wind',
    is_hydrologically_relevant: true
  });
  assert.deepEqual(parseHydrologicalHazards('Snow and Ice'), {
    hazards: ['Snow', 'Ice'],
    is_dual_hazard: true,
    raw_weather_type: 'Snow and Ice',
    is_hydrologically_relevant: true
  });
  const triple = parseHydrologicalHazards('Rain, Lightning and Wind');
  assert.deepEqual(triple.hazards, ['Rain', 'Thunderstorms', 'Wind']);
  assert.equal(triple.is_dual_hazard, true);
  assert.equal(triple.is_hydrologically_relevant, true);

  const mixedFog = parseHydrologicalHazards('Rain and Fog');
  assert.deepEqual(mixedFog.hazards, ['Rain']);
  assert.equal(mixedFog.is_dual_hazard, false);

  const fogOnly = parseHydrologicalHazards('Fog');
  assert.equal(fogOnly.is_hydrologically_relevant, false);
  assert.deepEqual(fogOnly.hazards, []);

  const heatOnly = parseHydrologicalHazards('Extreme Heat');
  assert.equal(heatOnly.is_hydrologically_relevant, false);
});

test('pointInGeoJson and computeSomersetOverlap exclude interior holes and support MultiPolygon', () => {
  const grid = loadSomersetGridCellsWgs84();
  const fullToneBox = boxPolygon(-3.45, 50.85, -3.05, 51.15);
  const fullOverlap = computeSomersetOverlap(fullToneBox, grid);

  // Punch a hole directly over central Tone upland
  const holeRing = [
    [-3.30, 50.95],
    [-3.15, 50.95],
    [-3.15, 51.05],
    [-3.30, 51.05],
    [-3.30, 50.95]
  ];
  const donut = {
    type: 'Polygon',
    coordinates: [fullToneBox.coordinates[0], holeRing]
  };
  assert.equal(pointInGeoJson(-3.22, 51.00, donut), false);
  assert.equal(pointInGeoJson(-3.40, 51.00, donut), true);

  const donutOverlap = computeSomersetOverlap(donut, grid);
  assert.ok(
    donutOverlap.zone_coverage.tone_upland.overlap_cells < fullOverlap.zone_coverage.tone_upland.overlap_cells,
    'Interior hole must exclude interior Somerset cells'
  );
  assert.ok(
    donutOverlap.basin_overlap_km2 < fullOverlap.basin_overlap_km2,
    'Interior hole must reduce total basin_overlap_km2'
  );

  // MultiPolygon combining west and east disjoint boxes
  const multi = {
    type: 'MultiPolygon',
    coordinates: [
      boxPolygon(-3.42, 51.00, -3.28, 51.08).coordinates,
      boxPolygon(-2.72, 50.88, -2.55, 50.96).coordinates
    ]
  };
  const multiOverlap = computeSomersetOverlap(multi, grid);
  assert.ok(multiOverlap.affected_zones.includes('tone_upland'));
  assert.ok(multiOverlap.affected_zones.includes('parrett_upland'));
  assert.equal(multiOverlap.is_somerset_relevant, true);
});

test('Edge-clip gate rejects trivial graze (<5% & <15 km²) and accepts >=5% or >=15 km²', () => {
  const grid = loadSomersetGridCellsWgs84();

  // Tiny graze in SW corner of Tone (~1–4 cells)
  const graze = computeSomersetOverlap(boxPolygon(-3.455, 50.955, -3.41, 50.985), grid);
  assert.ok(graze.basin_overlap_km2 > 0 && graze.basin_overlap_km2 < 15);
  assert.ok(graze.max_zone_coverage_pct < 5.0);
  assert.equal(graze.is_somerset_relevant, false);

  // Pick a cell box in isle_upland (230 cells) covering ~12 cells => 12 km² (<15) but 5.2% (>=5%)
  const isleCells = grid.cells
    .filter((c) => c.zone_id === 'isle_upland')
    .sort((a, b) => (a.lon - b.lon) || (a.lat - b.lat))
    .slice(0, 12);
  const pad = 0.004;
  const pctOnlyMulti = {
    type: 'MultiPolygon',
    coordinates: isleCells.map((c) => boxPolygon(c.lon - pad, c.lat - pad, c.lon + pad, c.lat + pad).coordinates)
  };
  const pctOnly = computeSomersetOverlap(pctOnlyMulti, grid);
  assert.equal(pctOnly.basin_overlap_km2, 12);
  assert.ok(pctOnly.max_zone_coverage_pct >= 5.0);
  assert.equal(pctOnly.is_somerset_relevant, true);

  // Pick 16 cells in tone_upland (612 cells) => 16 km² (>=15) but 2.6% (<5%)
  const toneCells = grid.cells
    .filter((c) => c.zone_id === 'tone_upland')
    .slice(0, 16);
  const kmOnlyMulti = {
    type: 'MultiPolygon',
    coordinates: toneCells.map((c) => boxPolygon(c.lon - pad, c.lat - pad, c.lon + pad, c.lat + pad).coordinates)
  };
  const kmOnly = computeSomersetOverlap(kmOnlyMulti, grid);
  assert.equal(kmOnly.basin_overlap_km2, 16);
  assert.ok(kmOnly.max_zone_coverage_pct < 5.0);
  assert.equal(kmOnly.is_somerset_relevant, true);
});

test('computeTemporalStatus classifies ACTIVE_NOW, UPCOMING, EXPIRED, and CANCELLED', () => {
  const nowMs = Date.parse('2026-12-22T22:00:00Z');
  const active = computeTemporalStatus({
    warning_status: 'ACTIVE',
    valid_from: '2026-12-22T20:00:00Z',
    valid_to: '2026-12-23T06:00:00Z'
  }, nowMs);
  assert.equal(active.temporal_status, 'ACTIVE_NOW');
  assert.equal(active.starts_in_hours, 0);
  assert.equal(active.ends_in_hours, 8);

  const upcoming = computeTemporalStatus({
    warning_status: 'ACTIVE',
    valid_from: '2026-12-23T00:30:00Z',
    valid_to: '2026-12-23T12:00:00Z'
  }, nowMs);
  assert.equal(upcoming.temporal_status, 'UPCOMING');
  assert.equal(upcoming.starts_in_hours, 2.5);
  assert.equal(upcoming.ends_in_hours, 14);

  const expired = computeTemporalStatus({
    warning_status: 'ACTIVE',
    valid_from: '2026-12-22T10:00:00Z',
    valid_to: '2026-12-22T22:00:00Z'
  }, nowMs);
  assert.equal(expired.temporal_status, 'EXPIRED');

  const cancelled = computeTemporalStatus({
    warning_status: 'CANCELLED',
    valid_from: '2026-12-22T20:00:00Z',
    valid_to: '2026-12-23T06:00:00Z'
  }, nowMs);
  assert.equal(cancelled.temporal_status, 'CANCELLED');
});

test('pollMetOfficeWeatherWarnings degrades cleanly when API key is missing', async () => {
  resetWeatherWarningsPollerState();
  const prevKey = process.env.MET_OFFICE_NSWWS_API_KEY;
  delete process.env.MET_OFFICE_NSWWS_API_KEY;
  const { db, cleanup } = createTempDb();
  try {
    let called = false;
    const res = await pollMetOfficeWeatherWarnings(db, {
      fetchFn: async () => {
        called = true;
        throw new Error('Should not fetch without API key');
      }
    });
    assert.deepEqual(res, { ok: true, skipped: true, reason: 'missing_api_key' });
    assert.equal(called, false);
  } finally {
    if (prevKey !== undefined) process.env.MET_OFFICE_NSWWS_API_KEY = prevKey;
    cleanup();
  }
});

test('SSRF & public URL validation and sanitizeText raw-text contract', () => {
  assert.doesNotThrow(() => validateMetOfficeApiUrl(MET_OFFICE_NSWWS_FEED_URL));
  assert.throws(() => validateMetOfficeApiUrl('http://data.hub.api.metoffice.gov.uk/warnings/v1/objects/feed'));
  assert.throws(() => validateMetOfficeApiUrl('https://evil.example.com/feed'));
  assert.throws(() => validateMetOfficeApiUrl('https://user:pass@data.hub.api.metoffice.gov.uk/feed'));
  assert.throws(() => validateMetOfficeApiUrl('https://data.hub.api.metoffice.gov.uk:8443/feed'));

  assert.equal(
    validatePublicMetOfficeUrl('https://weather.metoffice.gov.uk/warnings-and-advice/uk-warnings'),
    'https://weather.metoffice.gov.uk/warnings-and-advice/uk-warnings'
  );
  assert.equal(
    validatePublicMetOfficeUrl('https://www.metoffice.gov.uk/weather/warnings-and-advice'),
    'https://www.metoffice.gov.uk/weather/warnings-and-advice'
  );
  assert.equal(validatePublicMetOfficeUrl('https://evil.example.com/warning'), null);
  assert.equal(validatePublicMetOfficeUrl('javascript:alert(1)'), null);

  assert.equal(sanitizeText('  Heavy rain & <wind>\x00\x07 tomorrow  '), 'Heavy rain & <wind> tomorrow');
  assert.equal(sanitizeText('a'.repeat(50), 10).length, 10);
});

test('parseAtomFeed decodes entities, ignores DTD/XXE, and extracts geojson + public links', () => {
  const xml = `<?xml version="1.0"?>
    <!DOCTYPE feed [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>
    <atom:feed xmlns:atom="http://www.w3.org/2005/Atom">
      <atom:entry>
        <atom:id>urn:uuid:11111111-2222-3333-4444-555555555555</atom:id>
        <atom:updated>2026-12-22T18:00:00Z</atom:updated>
        <atom:title><![CDATA[Amber Rain & Wind Warning]]></atom:title>
        <atom:summary>Winds &gt; 60 mph &amp; heavy rain</atom:summary>
        <atom:link rel="enclosure" type="application/geo+json" href="https://data.hub.api.metoffice.gov.uk/warnings/v1/objects/11111111.geojson" />
        <atom:link rel="alternate" type="text/html" href="https://weather.metoffice.gov.uk/warnings-and-advice/uk-warnings#?id=1111" />
      </atom:entry>
    </atom:feed>`;
  const entries = parseAtomFeed(xml);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].title, 'Amber Rain & Wind Warning');
  assert.equal(entries[0].summary, 'Winds > 60 mph & heavy rain');
  assert.equal(
    entries[0].geojson_url,
    'https://data.hub.api.metoffice.gov.uk/warnings/v1/objects/11111111.geojson'
  );
  assert.equal(
    entries[0].public_url,
    'https://weather.metoffice.gov.uk/warnings-and-advice/uk-warnings#?id=1111'
  );
});

test('Full poll cycle: 304 Not Modified, UUID cache skip, SSRF block, size cap, Fog skip, and empty-feed guard', async () => {
  resetWeatherWarningsPollerState();
  const { db, cleanup } = createTempDb();
  const nowMs = Date.parse('2026-12-22T22:00:00Z');
  const feedHeadersSeen = [];
  const objFetches = [];

  const warnUrl = 'https://data.hub.api.metoffice.gov.uk/warnings/v1/objects/warn-rain-wind.geojson';
  const fogUrl = 'https://data.hub.api.metoffice.gov.uk/warnings/v1/objects/warn-fog.geojson';
  const hostileUrl = 'https://attacker.invalid/steal.geojson';
  const bigUrl = 'https://data.hub.api.metoffice.gov.uk/warnings/v1/objects/warn-huge.geojson';

  const feedXml = makeAtomFeed([
    {
      id: 'entry-rain-wind',
      updated: '2026-12-22T18:00:00Z',
      title: 'Yellow Rain and Wind Warning',
      geojsonUrl: warnUrl
    },
    {
      id: 'entry-fog',
      updated: '2026-12-22T18:00:00Z',
      title: 'Yellow Fog Warning',
      geojsonUrl: fogUrl
    },
    {
      id: 'entry-hostile',
      updated: '2026-12-22T18:00:00Z',
      title: 'Hostile',
      geojsonUrl: hostileUrl
    },
    {
      id: 'entry-huge',
      updated: '2026-12-22T18:00:00Z',
      title: 'Oversized',
      geojsonUrl: bigUrl
    }
  ]);

  let mode = 'initial';
  const mockFetch = async (url, init = {}) => {
    assert.equal(init.headers['apikey'], 'test-secret-key');
    assert.equal(init.redirect, 'error');
    if (url === MET_OFFICE_NSWWS_FEED_URL) {
      feedHeadersSeen.push(init.headers);
      if (mode === '304') return mockResponse('', { status: 304 });
      if (mode === 'empty') return mockResponse(makeAtomFeed([]));
      return mockResponse(feedXml, {
        headers: {
          etag: '"etag-v1"',
          'last-modified': 'Tue, 22 Dec 2026 18:00:00 GMT'
        }
      });
    }
    objFetches.push(url);
    if (url === warnUrl) {
      return mockResponse(makeWarningFeature({
        warningId: 'warn-rain-wind',
        warningLevel: 'YELLOW',
        weatherType: 'Rain and Wind',
        validFrom: '2026-12-22T20:00:00Z',
        validTo: '2026-12-23T08:00:00Z',
        publicUrl: 'https://evil.example.com/phish'
      }));
    }
    if (url === fogUrl) {
      return mockResponse(makeWarningFeature({
        warningId: 'warn-fog',
        warningLevel: 'YELLOW',
        weatherType: 'Fog'
      }));
    }
    if (url === bigUrl) {
      return mockResponse('x'.repeat(1024), {
        headers: { 'content-length': String(6 * 1024 * 1024) }
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  try {
    // Poll 1: initial ingest
    const r1 = await pollMetOfficeWeatherWarnings(db, { apiKey: 'test-secret-key', nowMs, fetchFn: mockFetch });
    assert.equal(r1.ok, true);
    assert.equal(r1.ingested, 1);
    assert.equal(r1.ignored, 1); // Fog ignored
    assert.ok(r1.errors.some((e) => e.includes('SSRF Blocked')));
    assert.ok(r1.errors.some((e) => e.includes('byte cap')));
    assert.ok(!objFetches.includes(hostileUrl), 'Hostile SSRF URL must never be fetched');

    // Poll 2: 304 Not Modified with conditional headers sent
    mode = '304';
    const r2 = await pollMetOfficeWeatherWarnings(db, { apiKey: 'test-secret-key', nowMs, fetchFn: mockFetch });
    assert.equal(r2.not_modified, true);
    assert.equal(feedHeadersSeen[1]['If-None-Match'], '"etag-v1"');
    assert.equal(feedHeadersSeen[1]['If-Modified-Since'], 'Tue, 22 Dec 2026 18:00:00 GMT');

    // Poll 3: 200 with unchanged updated timestamps skips GeoJSON fetches (both in-memory and after reset via DB)
    mode = 'initial';
    objFetches.length = 0;
    const r3 = await pollMetOfficeWeatherWarnings(db, { apiKey: 'test-secret-key', nowMs, fetchFn: mockFetch });
    assert.equal(r3.fetched_objects, 0);
    assert.ok(r3.cached_skips >= 2);
    assert.equal(objFetches.filter((u) => u === warnUrl).length, 0);

    resetWeatherWarningsPollerState();
    objFetches.length = 0;
    const r3b = await pollMetOfficeWeatherWarnings(db, { apiKey: 'test-secret-key', nowMs, fetchFn: mockFetch });
    assert.equal(objFetches.filter((u) => u === warnUrl).length, 0, 'DB feed_updated_at must skip unchanged warning');
    assert.ok(r3b.cached_skips >= 1);

    // Poll 4: Empty feed zero-trust dropout guard preserves active warning
    mode = 'empty';
    const r4 = await pollMetOfficeWeatherWarnings(db, { apiKey: 'test-secret-key', nowMs, fetchFn: mockFetch });
    assert.equal(r4.cleared, 0);
    const snap = getWeatherWarningsSnapshot(db, { nowMs });
    assert.equal(snap.warnings.length, 1);
    assert.equal(snap.warnings[0].catchment_id, 'somerset');
    assert.equal(snap.warnings[0].warning_id, 'warn-rain-wind');
    assert.equal(snap.warnings[0].public_url, null); // hostile public_url stripped
    assert.equal(snap.warnings[0].is_dual_hazard, true);
    assert.deepEqual(snap.warnings[0].hazards, ['Rain', 'Wind']);
    assert.equal(snap.warnings[0].temporal_status, 'ACTIVE_NOW');

    const storedRow = db.prepare(
      'SELECT catchment_id, temporal_status FROM weather_warnings WHERE catchment_id = ? AND warning_id = ?'
    ).get('somerset', 'warn-rain-wind');
    assert.equal(storedRow.catchment_id, 'somerset');
    assert.equal(storedRow.temporal_status, 'ACTIVE_NOW');

    // Dynamic query-time temporal re-evaluation: before valid_from -> UPCOMING, after valid_to -> EXPIRED
    const beforeSnap = getWeatherWarningsSnapshot(db, { nowMs: Date.parse('2026-12-22T18:00:00Z') });
    assert.equal(beforeSnap.counts.upcoming, 1);
    assert.equal(beforeSnap.warnings[0].temporal_status, 'UPCOMING');
    assert.equal(beforeSnap.warnings[0].starts_in_hours, 2);

    const afterSnap = getWeatherWarningsSnapshot(db, { nowMs: Date.parse('2026-12-23T09:00:00Z') });
    assert.equal(afterSnap.warnings.length, 0);
    assert.equal(afterSnap.counts.total_current, 0);
  } finally {
    cleanup();
  }
});

test('Lifecycle emits causal_changelog_events (RAISED/UPDATED/ESCALATE/CLEARED) and never touches telemetry_events', async () => {
  resetWeatherWarningsPollerState();
  const { db, cleanup } = createTempDb();
  const warnUrl = 'https://data.hub.api.metoffice.gov.uk/warnings/v1/objects/w-life.geojson';

  let currentUpdated = '2026-12-22T18:00:00Z';
  let currentFeature = makeWarningFeature({
    warningId: 'w-life',
    warningLevel: 'YELLOW',
    weatherType: 'Rain',
    validFrom: '2026-12-22T20:00:00Z',
    validTo: '2026-12-23T08:00:00Z',
    issuedAt: '2026-12-22T18:00:00Z'
  });

  const fetchFn = async (url) => {
    if (url === MET_OFFICE_NSWWS_FEED_URL) {
      return mockResponse(makeAtomFeed([{
        id: 'entry-w-life',
        updated: currentUpdated,
        title: 'Warning',
        geojsonUrl: warnUrl
      }]));
    }
    return mockResponse(currentFeature);
  };

  try {
    // 1. RAISED (Yellow -> severity 1)
    await pollMetOfficeWeatherWarnings(db, { apiKey: 'k', nowMs: Date.parse('2026-12-22T21:00:00Z'), fetchFn });

    // 2. UPDATED (narrative change, still Yellow)
    currentUpdated = '2026-12-22T19:00:00Z';
    currentFeature = makeWarningFeature({
      warningId: 'w-life',
      warningLevel: 'YELLOW',
      weatherType: 'Rain and Wind',
      summary: 'Updated heavier band expected across Tone Valley.',
      validFrom: '2026-12-22T20:00:00Z',
      validTo: '2026-12-23T10:00:00Z',
      issuedAt: '2026-12-22T19:00:00Z'
    });
    await pollMetOfficeWeatherWarnings(db, { apiKey: 'k', nowMs: Date.parse('2026-12-22T21:15:00Z'), fetchFn });

    // 3. ESCALATE (Yellow -> Amber -> severity 2)
    currentUpdated = '2026-12-22T20:00:00Z';
    currentFeature = makeWarningFeature({
      warningId: 'w-life',
      warningLevel: 'AMBER',
      weatherType: 'Rain and Wind',
      validFrom: '2026-12-22T20:00:00Z',
      validTo: '2026-12-23T10:00:00Z',
      issuedAt: '2026-12-22T20:00:00Z'
    });
    await pollMetOfficeWeatherWarnings(db, { apiKey: 'k', nowMs: Date.parse('2026-12-22T21:30:00Z'), fetchFn });

    // 4. CLEARED (cancelled)
    currentUpdated = '2026-12-22T22:00:00Z';
    currentFeature = makeWarningFeature({
      warningId: 'w-life',
      warningLevel: 'AMBER',
      weatherType: 'Rain and Wind',
      warningStatus: 'CANCELLED',
      validFrom: '2026-12-22T20:00:00Z',
      validTo: '2026-12-23T10:00:00Z',
      issuedAt: '2026-12-22T22:00:00Z'
    });
    await pollMetOfficeWeatherWarnings(db, { apiKey: 'k', nowMs: Date.parse('2026-12-22T22:00:00Z'), fetchFn });

    const steps = db.prepare(
      'SELECT transition_type, event_class, catchment_id, episode_key, normalized_severity, to_state FROM causal_changelog_events ORDER BY occurred_at ASC'
    ).all();

    assert.deepEqual(steps.map((s) => s.transition_type), ['RAISED', 'UPDATED', 'ESCALATE', 'CLEARED']);
    assert.deepEqual(steps.map((s) => s.normalized_severity), [1, 1, 2, 1]);
    for (const step of steps) {
      assert.equal(step.event_class, 'context');
      assert.equal(step.catchment_id, 'somerset');
      assert.equal(step.episode_key, 'met_office_warning:w-life');
    }

    const cancelledSnap = getWeatherWarningsSnapshot(db, {
      nowMs: Date.parse('2026-12-22T22:05:00Z'),
      includeCancelled: true
    });
    assert.equal(cancelledSnap.warnings[0].temporal_status, 'CANCELLED');

    const storedCancelled = db.prepare(
      'SELECT catchment_id, warning_status, temporal_status FROM weather_warnings WHERE catchment_id = ? AND warning_id = ?'
    ).get('somerset', 'w-life');
    assert.equal(storedCancelled.catchment_id, 'somerset');
    assert.equal(storedCancelled.warning_status, 'CANCELLED');
    assert.equal(storedCancelled.temporal_status, 'CANCELLED');

    const telemetryEventsCount = db.prepare('SELECT COUNT(*) AS c FROM telemetry_events').get().c;
    assert.equal(telemetryEventsCount, 0, 'Must never write Met Office warnings into telemetry_events');
  } finally {
    cleanup();
  }
});

test('validateWeatherWarningsPayload enforces attribution, non-civil flag, and [RULE-CALC-01] ban', () => {
  const { db, cleanup } = createTempDb();
  try {
    const validSnap = getWeatherWarningsSnapshot(db, { nowMs: Date.parse('2026-12-22T22:00:00Z') });
    assert.equal(validateWeatherWarningsPayload(validSnap).valid, true);
    assert.equal(validSnap.provenance.attribution, 'Powered by Met Office data');
    assert.equal(validSnap.is_civil_state_machine_entity, false);

    // Reject CC BY-SA or OGL v3.0
    const badLicence = structuredClone(validSnap);
    badLicence.provenance.licence = 'CC BY-SA 4.0';
    assert.equal(validateWeatherWarningsPayload(badLicence).valid, false);

    const badOgl = structuredClone(validSnap);
    badOgl.provenance.attribution = 'Powered by Met Office data under OGL v3.0';
    assert.equal(validateWeatherWarningsPayload(badOgl).valid, false);

    // Reject missing Powered by Met Office data
    const missingAttr = structuredClone(validSnap);
    missingAttr.provenance.attribution = 'Met Office';
    assert.equal(validateWeatherWarningsPayload(missingAttr).valid, false);

    // Reject civil state machine flag = true
    const badCivil = structuredClone(validSnap);
    badCivil.is_civil_state_machine_entity = true;
    assert.equal(validateWeatherWarningsPayload(badCivil).valid, false);

    // Reject forbidden volumetric keys [RULE-CALC-01]
    const withCumecs = structuredClone(validSnap);
    withCumecs.counts.cumecs = 42;
    assert.equal(validateWeatherWarningsPayload(withCumecs).valid, false);
  } finally {
    cleanup();
  }
});

test('weather_warning_revisions append-only wording archive captures RAISED -> UPDATED -> ESCALATE without duplicating unchanged polls (v19)', async () => {
  resetWeatherWarningsPollerState();
  const { db, cleanup } = createTempDb();
  const warnUrl = 'https://data.hub.api.metoffice.gov.uk/warnings/v1/objects/w-rev.geojson';

  let currentUpdated = '2026-12-22T18:00:00Z';
  let currentFeature = makeWarningFeature({
    warningId: 'w-rev',
    warningLevel: 'YELLOW',
    weatherType: 'Rain',
    headline: 'Yellow warning of rain for Somerset Levels',
    summary: 'Initial band of heavy rain expected overnight (20-30 mm).',
    impact: 'Medium',
    likelihood: 'Low',
    validFrom: '2026-12-22T20:00:00Z',
    validTo: '2026-12-23T08:00:00Z',
    issuedAt: '2026-12-22T18:00:00Z'
  });
  currentFeature.properties.whatToExpect = ['Spray and flooding on roads probably making journey times longer'];

  const fetchFn = async (url) => {
    if (url === MET_OFFICE_NSWWS_FEED_URL) {
      return mockResponse(makeAtomFeed([{
        id: 'entry-w-rev',
        updated: currentUpdated,
        title: 'Warning',
        geojsonUrl: warnUrl
      }]));
    }
    return mockResponse(currentFeature);
  };

  try {
    // 1. Poll 1: RAISED
    await pollMetOfficeWeatherWarnings(db, {
      apiKey: 'k',
      nowMs: Date.parse('2026-12-22T18:05:00Z'),
      fetchFn
    });

    // 2. Poll 2: Unchanged poll (cached entry skip) -> must NOT duplicate
    await pollMetOfficeWeatherWarnings(db, {
      apiKey: 'k',
      nowMs: Date.parse('2026-12-22T18:10:00Z'),
      fetchFn
    });

    // 3. Poll 3: Unchanged GeoJSON content with bumped feed entry updated timestamp -> must NOT duplicate
    currentUpdated = '2026-12-22T18:15:00Z';
    await pollMetOfficeWeatherWarnings(db, {
      apiKey: 'k',
      nowMs: Date.parse('2026-12-22T18:16:00Z'),
      fetchFn
    });

    let revs = db.prepare(
      'SELECT * FROM weather_warning_revisions WHERE catchment_id = ? AND warning_id = ? ORDER BY observed_at ASC'
    ).all('somerset', 'w-rev');
    assert.equal(revs.length, 1, 'Unchanged polls must never duplicate weather_warning_revisions rows');
    assert.equal(revs[0].transition_type, 'RAISED');
    assert.equal(revs[0].warning_level, 'YELLOW');
    assert.equal(revs[0].headline, 'Yellow warning of rain for Somerset Levels');
    assert.equal(revs[0].description, 'Initial band of heavy rain expected overnight (20-30 mm).');
    assert.deepEqual(JSON.parse(revs[0].what_to_expect_json), [
      'Spray and flooding on roads probably making journey times longer'
    ]);
    assert.equal(revs[0].impact_level, 'Medium');
    assert.equal(revs[0].likelihood_level, 'Low');

    // 4. Poll 4: UPDATED wording + whatToExpect bullets (still YELLOW)
    currentUpdated = '2026-12-22T19:00:00Z';
    currentFeature = makeWarningFeature({
      warningId: 'w-rev',
      warningLevel: 'YELLOW',
      weatherType: 'Rain',
      headline: 'Yellow warning of rain for Somerset Levels (extended)',
      summary: 'Updated: 30-45 mm expected across Blackdown Hills and River Isle.',
      impact: 'Medium',
      likelihood: 'Medium',
      validFrom: '2026-12-22T20:00:00Z',
      validTo: '2026-12-23T11:00:00Z',
      issuedAt: '2026-12-22T19:00:00Z'
    });
    currentFeature.properties.whatToExpect = [
      'Spray and flooding on roads probably making journey times longer',
      'Flooding of a few homes and businesses is likely'
    ];
    await pollMetOfficeWeatherWarnings(db, {
      apiKey: 'k',
      nowMs: Date.parse('2026-12-22T19:05:00Z'),
      fetchFn
    });

    // 5. Poll 5: ESCALATE (YELLOW -> AMBER)
    currentUpdated = '2026-12-22T20:00:00Z';
    currentFeature = makeWarningFeature({
      warningId: 'w-rev',
      warningLevel: 'AMBER',
      weatherType: 'Rain',
      headline: 'Amber warning of heavy rain across Somerset',
      summary: 'Fast-responding rivers and widespread surface water flooding expected (50-70 mm on hills).',
      impact: 'High',
      likelihood: 'Medium',
      validFrom: '2026-12-22T20:00:00Z',
      validTo: '2026-12-23T11:00:00Z',
      issuedAt: '2026-12-22T20:00:00Z'
    });
    currentFeature.properties.whatToExpect = [
      'Fast flowing or deep floodwater is likely, causing danger to life',
      'Homes and businesses are likely to be flooded, causing damage to some buildings'
    ];
    await pollMetOfficeWeatherWarnings(db, {
      apiKey: 'k',
      nowMs: Date.parse('2026-12-22T20:05:00Z'),
      fetchFn
    });

    // 6. Poll 6: Repeat unchanged AMBER poll -> must remain 3 rows
    currentUpdated = '2026-12-22T20:10:00Z';
    await pollMetOfficeWeatherWarnings(db, {
      apiKey: 'k',
      nowMs: Date.parse('2026-12-22T20:12:00Z'),
      fetchFn
    });

    // 7. Poll 7: CANCELLED -> weather_warnings updates to CANCELLED, archive retains all 3 historical wording revisions
    currentUpdated = '2026-12-22T22:00:00Z';
    currentFeature = makeWarningFeature({
      warningId: 'w-rev',
      warningLevel: 'AMBER',
      weatherType: 'Rain',
      warningStatus: 'CANCELLED',
      headline: 'Amber warning of heavy rain across Somerset',
      summary: 'Fast-responding rivers and widespread surface water flooding expected (50-70 mm on hills).',
      impact: 'High',
      likelihood: 'Medium',
      validFrom: '2026-12-22T20:00:00Z',
      validTo: '2026-12-23T11:00:00Z',
      issuedAt: '2026-12-22T22:00:00Z'
    });
    await pollMetOfficeWeatherWarnings(db, {
      apiKey: 'k',
      nowMs: Date.parse('2026-12-22T22:05:00Z'),
      fetchFn
    });

    revs = db.prepare(
      'SELECT * FROM weather_warning_revisions WHERE catchment_id = ? AND warning_id = ? ORDER BY observed_at ASC'
    ).all('somerset', 'w-rev');

    assert.equal(revs.length, 3);
    assert.deepEqual(revs.map((r) => r.transition_type), ['RAISED', 'UPDATED', 'ESCALATE']);
    assert.deepEqual(revs.map((r) => r.warning_level), ['YELLOW', 'YELLOW', 'AMBER']);
    assert.equal(new Set(revs.map((r) => r.content_hash)).size, 3);
    assert.equal(revs[1].description, 'Updated: 30-45 mm expected across Blackdown Hills and River Isle.');
    assert.equal(JSON.parse(revs[1].what_to_expect_json).length, 2);
    assert.equal(revs[2].headline, 'Amber warning of heavy rain across Somerset');
    assert.equal(revs[2].impact_level, 'High');
    assert.equal(revs[2].valid_to, '2026-12-23T11:00:00.000Z');
    assert.ok(revs[2].max_zone_coverage_pct > 5.0);
    assert.ok(revs[2].basin_overlap_km2 > 15);
  } finally {
    cleanup();
  }
});
