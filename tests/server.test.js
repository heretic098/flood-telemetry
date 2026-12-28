import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockEaService } from './helpers/mock_ea_service.js';

// Hermetic clean-room fixture ([RULE-TEST-02]): the server opens a throwaway SQLite file (never the
// developer's telemetry.db), and every outbound EA call is redirected to a loopback mock.
// These must be set before server.js is imported because it opens its DB at module load.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'server-test-'));
process.env.TEST_DB_PATH = path.join(tmpDir, 'telemetry.db');
process.env.CAMERA_BUFFER_DIR = path.join(tmpDir, 'camera_buffer');

const eaMock = await startMockEaService();
const realFetch = globalThis.fetch;
globalThis.fetch = eaMock.fetch;

const { server, db, tigrisArchiveStore, syncAllTelemetry } = await import('../server.js');
const {
  validateApiStatusPayload,
  validateApiTopologyPayload,
  validateApiHistoryPayload
} = await import('../src/js/contracts/index.js');
tigrisArchiveStore.fallbackDir = path.join(tmpDir, 'archive');

let testPort;
let baseUrl;

test.before(async () => {
  // Seed deterministic fixtures from the mock EA feed so contract tests run against populated data.
  await syncAllTelemetry(null, eaMock.fetch);
  await new Promise((resolve) => {
    server.listen(0, () => {
      testPort = server.address().port;
      baseUrl = `http://localhost:${testPort}`;
      resolve();
    });
  });
});

test.after(async () => {
  await new Promise((resolve) => {
    server.close(resolve);
  });
  globalThis.fetch = realFetch;
  await eaMock.close();
  try { db.close(); } catch { /* already closed */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Hermetic fixture: server runs on the ephemeral TEST_DB_PATH database, not a developer database', () => {
  assert.equal(path.resolve(db.name), path.resolve(process.env.TEST_DB_PATH));
  assert.ok(path.resolve(db.name).startsWith(path.resolve(os.tmpdir())));
  const seeded = db.prepare('SELECT COUNT(*) AS n FROM telemetry').get().n;
  assert.ok(seeded > 0, 'fixture must have been seeded from the mock EA service');
  assert.ok(eaMock.requests.length > 0, 'seeding must go through the mock, never the real EA API');
});

function httpGet(path, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get(`${baseUrl}${path}`, { headers }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    }).on('error', reject);
  });
}

test('GET /api/catchments returns 200 and available catchments list', async () => {
  const res = await httpGet('/api/catchments');
  assert.equal(res.status, 200);
  assert.ok(res.headers['content-type'].includes('application/json'));
  const json = JSON.parse(res.body);
  assert.equal(json.status, 'ok');
  assert.ok(Array.isArray(json.catchments));
  assert.ok(json.catchments.some(c => c.id === 'somerset'));
});

test('GET /api/catchments/somerset returns 200 and Somerset configuration JSON', async () => {
  const res = await httpGet('/api/catchments/somerset');
  assert.equal(res.status, 200);
  assert.ok(res.headers['content-type'].includes('application/json'));
  const json = JSON.parse(res.body);
  assert.equal(json.id, 'somerset');
  assert.ok(json.moors);
});

test('GET /api/catchments/nonexistent returns 404', async () => {
  const res = await httpGet('/api/catchments/nonexistent');
  assert.equal(res.status, 404);
  const json = JSON.parse(res.body);
  assert.equal(json.status, 'error');
});

test('GET / returns 200 and serves index.html', async () => {
  const res = await httpGet('/');
  assert.equal(res.status, 200);
  assert.ok(res.headers['content-type'].includes('text/html'));
  assert.ok(res.body.includes('Somerset Levels Flood Status'));
});

test('GET /somerset and /somerset/ return 200 and serve index.html', async () => {
  const res1 = await httpGet('/somerset');
  assert.equal(res1.status, 200);
  assert.ok(res1.headers['content-type'].includes('text/html'));

  const res2 = await httpGet('/somerset/');
  assert.equal(res2.status, 200);
  assert.ok(res2.headers['content-type'].includes('text/html'));
});

test('GET /somerset/css/base.css serves static CSS asset correctly', async () => {
  const res = await httpGet('/somerset/css/base.css');
  assert.equal(res.status, 200);
  assert.ok(res.headers['content-type'].includes('text/css'));
});

test('GET /somerset/js/app.js serves static JS asset correctly', async () => {
  const res = await httpGet('/somerset/js/app.js');
  assert.equal(res.status, 200);
  assert.ok(res.headers['content-type'].includes('text/javascript'));
});

test('GET /topology.html serves static topology HTML asset correctly', async () => {
  const res = await httpGet('/topology.html');
  assert.equal(res.status, 200);
  assert.ok(res.headers['content-type'].includes('text/html'));
  assert.ok(res.body.includes('River Network Topology Map'));
  assert.ok(res.body.includes('aria-current="page"'));
});

test('GET /js/topology.js serves static topology JS script correctly', async () => {
  const res = await httpGet('/js/topology.js');
  assert.equal(res.status, 200);
  assert.ok(res.headers['content-type'].includes('text/javascript'));
});

test('GET /js/sparkline.js serves static sparkline JS module correctly', async () => {
  const res = await httpGet('/js/sparkline.js');
  assert.equal(res.status, 200);
  assert.ok(res.headers['content-type'].includes('text/javascript'));
  assert.ok(res.body.includes('computeSparklineBounds'));
});

test('GET /somerset/js/sparkline.js serves static sparkline JS module under catchment route correctly', async () => {
  const res = await httpGet('/somerset/js/sparkline.js');
  assert.equal(res.status, 200);
  assert.ok(res.headers['content-type'].includes('text/javascript'));
  assert.ok(res.body.includes('computeSparklineBounds'));
});

test('GET /api/events returns 200 and structured events payload', async () => {
  const res = await httpGet('/api/events');
  assert.equal(res.status, 200);
  assert.ok(res.headers['content-type'].includes('application/json'));
  assert.ok(res.headers['cache-control'].includes('no-cache'));
  const json = JSON.parse(res.body);
  assert.equal(json.status, 'ok');
  assert.equal(typeof json.count, 'number');
  assert.ok(Array.isArray(json.events));
});

test('GET /api/events?status=ACTIVE returns no-cache headers', async () => {
  const res = await httpGet('/api/events?status=ACTIVE');
  assert.equal(res.status, 200);
  assert.ok(res.headers['cache-control'].includes('no-cache'));
  const json = JSON.parse(res.body);
  assert.equal(json.status, 'ok');
  assert.ok(Array.isArray(json.events));
  for (const ev of json.events) {
    assert.equal(ev.status, 'ACTIVE');
  }
});

test('GET /api/events?status=CLOSED returns public, max-age=300 cache header', async () => {
  const res = await httpGet('/api/events?status=CLOSED');
  assert.equal(res.status, 200);
  assert.ok(res.headers['cache-control'].includes('public'));
  assert.ok(res.headers['cache-control'].includes('max-age=300'));
  const json = JSON.parse(res.body);
  assert.equal(json.status, 'ok');
  assert.ok(Array.isArray(json.events));
  for (const ev of json.events) {
    assert.equal(ev.status, 'CLOSED');
  }
});

test('GET /api/events?asset_id=hookbridge filters events by asset_id', async () => {
  const res = await httpGet('/api/events?asset_id=hookbridge');
  assert.equal(res.status, 200);
  const json = JSON.parse(res.body);
  assert.equal(json.status, 'ok');
  assert.ok(Array.isArray(json.events));
  for (const ev of json.events) {
    assert.equal(ev.asset_id, 'hookbridge');
  }
});

test('GET /api/status includes active_events list and omits legacy cards dictionary', async () => {
  const res = await httpGet('/api/status');
  assert.equal(res.status, 200);
  const json = JSON.parse(res.body);
  assert.equal(json.status, 'ok');
  assert.ok(Array.isArray(json.active_events));
  assert.equal(json.cards, undefined, 'Legacy redundant cards dictionary must be omitted from /api/status');
  assert.ok(json.rainfall_summary && typeof json.rainfall_summary === 'object', 'rainfall_summary must be present in /api/status');
  assert.equal(typeof json.rainfall_summary.basin_24h_mean_mm, 'number');
  assert.equal(typeof json.rainfall_summary.upland_peak_24h_mm, 'number');
  assert.ok(['DRY', 'LIGHT', 'MODERATE', 'HEAVY', 'TORRENTIAL'].includes(json.rainfall_summary.rate_category));
});

test('GET /api/rainfall returns 200 and OGL v3.0 catchment & station rainfall payload', async () => {
  const res = await httpGet('/api/rainfall');
  assert.equal(res.status, 200);
  assert.ok(res.headers['content-type'].includes('application/json'));
  const json = JSON.parse(res.body);
  assert.equal(json.status, 'ok');
  assert.ok(json.catchments && json.catchments.tone_upland && json.catchments.moors_lowland);
  assert.ok(Array.isArray(json.stations) && json.stations.length === 19);
  assert.match(json.provenance.licence, /Open Government Licence v3\.0/);
});

test('GET /api/status includes evaluated roads and road_corridors for all 8 corridors', async () => {
  const res = await httpGet('/api/status');
  assert.equal(res.status, 200);
  const json = JSON.parse(res.body);
  assert.equal(json.status, 'ok');
  assert.ok(json.roads, 'roads object must be present in /api/status');
  assert.ok(Array.isArray(json.road_corridors), 'road_corridors array must be present');
  assert.equal(json.road_corridors.length, 8, 'must evaluate all 8 monitored highway corridors');
  assert.ok(json.roads.summary_badge, 'roads.summary_badge must be present');
  assert.equal(typeof json.roads.counts.all, 'number');
  assert.equal(typeof json.roads.counts.impassable, 'number');
  assert.equal(typeof json.roads.counts.encroaching, 'number');
  assert.equal(typeof json.roads.counts.passable, 'number');

  const expectedIds = [
    'cuts_road',
    'muchelney_access',
    'a361_burrowbridge',
    'new_road_curry',
    'bicknells_bridge_access',
    'moorland_new_cut_road',
    'stan_moor_road',
    'beer_wall_a372'
  ];

  for (const id of expectedIds) {
    const corridor = json.road_corridors.find(c => c.asset_id === id);
    assert.ok(corridor, `Corridor ${id} must be present in road_corridors`);
    assert.ok(['PASSABLE', 'ENCROACHING', 'IMPASSABLE'].includes(corridor.status), `Status of ${id} must be canonical`);
    assert.equal(corridor.asset_type, 'road');
    assert.ok(corridor.name, `${id} must have a name`);
    assert.ok(corridor.driving_station_label, `${id} must have driving_station_label`);
  }

  // Cuts Road & Muchelney webcams
  const cutsRoad = json.road_corridors.find(c => c.asset_id === 'cuts_road');
  assert.equal(cutsRoad.cam_url, 'https://thecfh.org/parretttonewsom.php#athelneyspillway');
  const muchelney = json.road_corridors.find(c => c.asset_id === 'muchelney_access');
  assert.equal(muchelney.cam_url, 'https://thecfh.org/parretttonewsom.php#huish');
});

test('Server Partials: Injects nav and footer with correct active tabs across all HTML views', async () => {
  const pages = [
    { path: '/', activeLabel: '📊 Overview', activeHref: 'index.html' },
    { path: '/index.html', activeLabel: '📊 Overview', activeHref: 'index.html' },
    { path: '/roads.html', activeLabel: '🚗 Roads &amp; Access', activeHref: 'roads.html' },
    { path: '/topology.html', activeLabel: '🗺️ River Topology', activeHref: 'topology.html' },
    { path: '/rainfall.html', activeLabel: '🌧️ Rainfall', activeHref: 'rainfall.html' },
    { path: '/methodology.html', activeLabel: '📖 Methodology', activeHref: 'methodology.html' }
  ];

  for (const page of pages) {
    const res = await httpGet(page.path);
    assert.equal(res.status, 200, `${page.path} must return 200`);
    assert.ok(res.headers['content-type'].includes('text/html'), `${page.path} must be text/html`);

    // Verify partial injection replaced placeholders
    assert.ok(!res.body.includes('<!-- INCLUDE: head -->'), `${page.path} must have head placeholder injected`);
    assert.ok(!res.body.includes('<!-- INCLUDE: nav -->'), `${page.path} must have nav placeholder injected`);
    assert.ok(!res.body.includes('<!-- INCLUDE: footer -->'), `${page.path} must have footer placeholder injected`);

    // Verify nav structure
    assert.ok(res.body.includes('aria-label="Main Navigation"'), `${page.path} must have main navigation`);
    assert.ok(res.body.includes('class="nav-btn nav-link nav-btn-kofi"'), `${page.path} must have Ko-fi link in nav`);
    assert.ok(res.body.includes('https://ko-fi.com/heretic098'), `${page.path} must link to Ko-fi`);

    // Verify active link highlighting
    const activePattern = new RegExp(`href="${page.activeHref}"[^>]*class="[^"]*active[^"]*"[^>]*aria-current="page"`);
    assert.match(res.body, activePattern, `${page.path} must mark ${page.activeHref} active with aria-current="page"`);

    // Verify footer structure
    assert.ok(res.body.includes('class="app-disclaimer-footer"'), `${page.path} must contain footer partial`);
    assert.ok(res.body.includes('class="kofi-support-banner"'), `${page.path} must contain kofi banner in footer`);
    assert.ok(res.body.includes('Public Safety &amp; Non-Reliance Notice'), `${page.path} must include non-reliance notice`);
    assert.ok(res.body.includes('Open Government Licence v3.0'), `${page.path} must include OGL v3.0 attribution`);
  }
});

test('Server Partials: Direct access to /partials/ files returns 403 Forbidden', async () => {
  const forbiddenPaths = [
    '/partials/head.html',
    '/partials/nav.html',
    '/partials/footer.html',
    '/partials/'
  ];

  for (const p of forbiddenPaths) {
    const res = await httpGet(p);
    assert.equal(res.status, 403, `${p} must return 403 Forbidden`);
  }
});

test('Security Headers: Content-Security-Policy permits connect-src to self and EA API', async () => {
  const res = await httpGet('/index.html');
  const csp = res.headers['content-security-policy'];
  assert.ok(csp, 'Response must include Content-Security-Policy header');
  assert.ok(csp.includes("connect-src 'self' https://environment.data.gov.uk"), 'CSP must allow connect-src to self and environment.data.gov.uk');
  assert.ok(csp.includes("img-src 'self' data: https://environment.data.gov.uk"), 'CSP must allow img-src to self, data:, and environment.data.gov.uk');
});

test('GET /api/events/:eventId/frames/:cameraId/:filename enforces cameraId allowlist, returns 404 for missing frame, and streams 200 JPEG for archived frame', async () => {
  const badCamRes = await httpGet('/api/events/1/frames/unrecognized_cam/2026-11-10T12-00-00.000Z.jpg');
  assert.equal(badCamRes.status, 400);

  const missingFrameRes = await httpGet('/api/events/999999/frames/hookbridge_crest/2026-11-10T12-00-00.000Z.jpg');
  assert.equal(missingFrameRes.status, 404);

  // Seed synthetic JPEG frame and verify HTTP 200 binary response & immutable cache headers
  const syntheticJpeg = Buffer.alloc(128, 0x90);
  syntheticJpeg[0] = 0xFF;
  syntheticJpeg[1] = 0xD8;
  syntheticJpeg[2] = 0xFF;
  syntheticJpeg[126] = 0xFF;
  syntheticJpeg[127] = 0xD9;

  await tigrisArchiveStore.uploadFrame(777, 'hookbridge_crest', '2026-11-10T12-00-00.000Z.jpg', syntheticJpeg);

  const validRes = await new Promise((resolve, reject) => {
    http.get(`${baseUrl}/api/events/777/frames/hookbridge_crest/2026-11-10T12-00-00.000Z.jpg`, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        buffer: Buffer.concat(chunks)
      }));
    }).on('error', reject);
  });

  assert.equal(validRes.status, 200);
  assert.equal(validRes.headers['content-type'], 'image/jpeg');
  assert.equal(validRes.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(validRes.buffer.length, syntheticJpeg.length);
  assert.equal(Buffer.compare(validRes.buffer, syntheticJpeg), 0);
});

test('Static Asset ETag: returns strong ETag, 304 on strong/weak W/ and * If-None-Match, and 200 on mismatch', async () => {
  const initialRes = await httpGet('/css/base.css');
  assert.equal(initialRes.status, 200);
  const etag = initialRes.headers.etag;
  assert.ok(etag && /^"[0-9a-f]{16}"$/.test(etag), `expected quoted 16-hex ETag, got ${etag}`);
  assert.ok(initialRes.body.length > 0);

  // Strong match -> 304
  const strongMatchRes = await httpGet('/css/base.css', { 'If-None-Match': etag });
  assert.equal(strongMatchRes.status, 304);
  assert.equal(strongMatchRes.headers.etag, etag);
  assert.equal(strongMatchRes.body, '');

  // RFC 9110 §13.1.2 weak W/ match (proxy-weakened ETag inside comma-separated header) -> 304
  const weakMatchRes = await httpGet('/css/base.css', { 'If-None-Match': `"stale-tag", W/${etag}` });
  assert.equal(weakMatchRes.status, 304);
  assert.equal(weakMatchRes.headers.etag, etag);
  assert.equal(weakMatchRes.body, '');

  // Wildcard * -> 304
  const wildcardRes = await httpGet('/css/base.css', { 'If-None-Match': '*' });
  assert.equal(wildcardRes.status, 304);
  assert.equal(wildcardRes.headers.etag, etag);
  assert.equal(wildcardRes.body, '');

  // Mismatch -> 200 with full body
  const mismatchRes = await httpGet('/css/base.css', { 'If-None-Match': 'W/"0000000000000000"' });
  assert.equal(mismatchRes.status, 200);
  assert.equal(mismatchRes.headers.etag, etag);
  assert.equal(mismatchRes.body, initialRes.body);
});

test('Static HTML injects versioned asset tags and ES module importmap matching package.json version', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
  const ver = encodeURIComponent(pkg.version);

  const pageCssMap = { '/': 'css/dashboard.css', '/topology.html': 'css/topology.css' };
  for (const route of ['/', '/topology.html']) {
    const res = await httpGet(route);
    assert.equal(res.status, 200);
    assert.ok(res.body.includes(`href="css/base.css?v=${ver}"`), `${route} must version css/base.css`);
    assert.ok(res.body.includes(`href="${pageCssMap[route]}?v=${ver}"`), `${route} must version ${pageCssMap[route]}`);
    assert.ok(res.body.includes(`<script type="importmap">`), `${route} must inject ES module importmap`);
    const match = res.body.match(/<script type="importmap">([\s\S]*?)<\/script>/);
    assert.ok(match, `${route} importmap JSON must be parseable`);
    const importMap = JSON.parse(match[1]);
    assert.equal(importMap.imports['/js/hydro_engine.js'], `/js/hydro_engine.js?v=${ver}`);
    assert.equal(importMap.imports['/somerset/js/hydro_engine.js'], `/somerset/js/hydro_engine.js?v=${ver}`);
    assert.ok(
      res.body.indexOf('<script type="importmap">') < res.body.indexOf('<script type="module"'),
      `${route} importmap must appear before any module script`
    );
  }
});

test('Contracts: live /api/status, /api/topology and /api/history responses satisfy their schemas', async () => {
  const bodies = {};
  for (const route of ['/api/status', '/api/topology', '/api/history?range=24h']) {
    const res = await httpGet(route);
    assert.equal(res.status, 200, `${route} must return 200`);
    assert.ok(res.headers['content-type'].includes('application/json'), `${route} must be JSON`);
    bodies[route] = JSON.parse(res.body);
  }

  const status = validateApiStatusPayload(bodies['/api/status']);
  assert.deepEqual(status.errors, [], '/api/status violates its contract');
  assert.equal(status.valid, true);

  const topology = validateApiTopologyPayload(bodies['/api/topology']);
  assert.deepEqual(topology.errors, [], '/api/topology violates its contract');
  assert.equal(topology.valid, true);

  const history = validateApiHistoryPayload(bodies['/api/history?range=24h']);
  assert.deepEqual(history.errors, [], '/api/history violates its contract');
  assert.equal(history.valid, true);
  assert.ok(history.valid && bodies['/api/history?range=24h'].total_records > 0, 'seeded history must be non-empty');
});

test('Contracts: schema validators reject a violating payload (guards against vacuous passes)', () => {
  assert.equal(validateApiStatusPayload({ status: 'ok', discharge_m3s: 12 }).valid, false);
  assert.equal(validateApiTopologyPayload({}).valid, false);
  assert.equal(validateApiHistoryPayload({ status: 'ok', measures: 'nope' }).valid, false);
});

test('Legal footer [AMEND-LEGAL-04]: every key page carries OGL v3.0 Crown copyright, Travel Somerset and Apache-2.0 notices', async () => {
  const pages = ['/', '/topology.html', '/roads.html', '/methodology.html'];
  for (const page of pages) {
    const res = await httpGet(page);
    assert.equal(res.status, 200, `${page} must return 200`);
    const body = res.body;
    assert.match(body, /Contains Environment Agency data (&copy;|©) Crown copyright and database right/, `${page} must carry the EA Crown copyright notice`);
    assert.ok(body.includes('Open Government Licence v3.0'), `${page} must name Open Government Licence v3.0`);
    assert.ok(body.includes('https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/'), `${page} must link the OGL v3.0 text`);
    assert.ok(body.includes('https://www.travelsomerset.co.uk'), `${page} must link Travel Somerset for official road closures`);
    assert.match(body, /Apache[- ]2\.0/, `${page} must identify the Apache-2.0 source licence`);
  }
});

test('Issue #116 /api/history: supports 90d, ?from=&to= custom windows, dynamic archive_bounds, peak/trough bucketing, and 400 validation', async () => {
  const m52118 = '52118-level-stage-i-15_min-mAOD';
  const m52158 = '52158-level-stage-i-15_min-mAOD';
  const insert = db.prepare('INSERT OR REPLACE INTO historical_telemetry (measure_id, date_time, value) VALUES (?, ?, ?)');

  // Seed historical data ~55 days ago (inside 90d, outside 30d) with a sharp peak/trough and a null gap
  const oldBaseMs = Date.now() - 55 * 24 * 3600 * 1000;
  const oldIso = (offsetMin) => new Date(oldBaseMs + offsetMin * 60000).toISOString();
  insert.run(m52118, oldIso(0), 6.20);
  insert.run(m52118, oldIso(15), 7.58); // sharp flood peak
  insert.run(m52118, oldIso(30), 5.92); // sharp trough
  insert.run(m52118, oldIso(45), null); // sensor gap
  insert.run(m52158, oldIso(15), 7.75);

  // 1. 90d preset returns the 55-day-old readings and dynamic archive_bounds
  const res90 = await httpGet('/api/history?range=90d&station_id=52118');
  assert.equal(res90.status, 200);
  const body90 = JSON.parse(res90.body);
  assert.equal(validateApiHistoryPayload(body90).valid, true);
  assert.equal(body90.range, '90d');
  assert.equal(body90.days, 90);
  assert.ok(body90.archive_bounds && body90.archive_bounds.earliest && body90.archive_bounds.latest);
  const vals90 = body90.measures[m52118].map(r => r.value);
  assert.ok(vals90.includes(7.58), '90d lookback must include 55-day-old peak');

  const dbBounds = db.prepare('SELECT MIN(date_time) AS earliest, MAX(date_time) AS latest FROM historical_telemetry').get();
  assert.equal(body90.archive_bounds.earliest, dbBounds.earliest);
  assert.equal(body90.archive_bounds.latest, dbBounds.latest);

  // 2. Custom window <= 14d returns full 15m points (downsampled: false)
  const from10d = new Date(oldBaseMs - 60000).toISOString();
  const to10d = new Date(oldBaseMs + 5 * 24 * 3600 * 1000).toISOString();
  const resCustomShort = await httpGet(`/api/history?from=${encodeURIComponent(from10d)}&to=${encodeURIComponent(to10d)}&station_id=52118`);
  assert.equal(resCustomShort.status, 200);
  const bodyShort = JSON.parse(resCustomShort.body);
  assert.equal(validateApiHistoryPayload(bodyShort).valid, true);
  assert.equal(bodyShort.range, 'custom');
  assert.equal(bodyShort.downsampled, false);
  assert.equal(bodyShort.resolution, '15m');
  assert.equal(bodyShort.measures[m52118].length, 4);
  assert.ok(bodyShort.measures[m52118].some(r => r.value === null), 'null gap preserved in custom history');

  // 3. Custom window 15d–90d applies peak/trough-preserving downsampling while CSV stays raw 15m
  const to25d = new Date(oldBaseMs + 25 * 24 * 3600 * 1000).toISOString();
  const resCustomLong = await httpGet(`/api/history?from=${encodeURIComponent(from10d)}&to=${encodeURIComponent(to25d)}&station_id=52118`);
  assert.equal(resCustomLong.status, 200);
  const bodyLong = JSON.parse(resCustomLong.body);
  assert.equal(validateApiHistoryPayload(bodyLong).valid, true);
  assert.equal(bodyLong.downsampled, true);
  const longVals = bodyLong.measures[m52118].map(r => r.value);
  assert.ok(longVals.includes(7.58) && longVals.includes(5.92), 'min/max envelope preserves exact peak & trough');

  const resCsvCustom = await httpGet(`/api/history?format=csv&from=${encodeURIComponent(from10d)}&to=${encodeURIComponent(to25d)}&station_id=52118`);
  assert.equal(resCsvCustom.status, 200);
  assert.ok(resCsvCustom.headers['content-type'].includes('text/csv'));
  const csvRows = resCsvCustom.body.trim().split(/\r?\n/).filter(l => l && !l.startsWith('#') && !l.startsWith('timestamp_utc'));
  assert.equal(csvRows.length, 4, 'CSV export preserves all 4 raw 15m rows');

  // 4. AMEND-S2 strict station_id allowlist (no SQL wildcard LIKE injection)
  const resWildcard = await httpGet('/api/history?range=90d&station_id=%25');
  assert.equal(resWildcard.status, 200);
  const bodyWildcard = JSON.parse(resWildcard.body);
  assert.equal(bodyWildcard.total_records, 0, 'SQL % wildcard must not match arbitrary stations');

  // 5. AMEND-S2 HTTP 400 validation (never silently falls back to 30d)
  const invalidQueries = [
    '/api/history?from=not-a-date&to=2026-11-01T00:00:00Z',
    '/api/history?from=2026-11-01T00:00:00Z',
    '/api/history?from=2026-11-10T00:00:00Z&to=2026-11-10T00:00:00Z',
    '/api/history?from=2026-11-12T00:00:00Z&to=2026-11-10T00:00:00Z',
    '/api/history?from=2026-01-01T00:00:00Z&to=2026-05-01T00:00:00Z'
  ];
  for (const badRoute of invalidQueries) {
    const badRes = await httpGet(badRoute);
    assert.equal(badRes.status, 400, `${badRoute} must return HTTP 400`);
    const errJson = JSON.parse(badRes.body);
    assert.equal(errJson.status, 'error');
  }
});
