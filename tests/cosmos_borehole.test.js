/**
 * Hermetic Integration & Resilience Suite for Issue #96:
 * UKCEH COSMOS-UK (NWYKE/SYDLG) & Live EA Dorset Chalk Boreholes (44239, 44240, 44237, 44236).
 *
 * Uses a real loopback HTTP server emulating genuine zipped CSVs and EA JSON payloads,
 * plus adverse modes (HTTP 429/503, timeouts, socket hangups, corrupt ZIPs, malformed CSVs,
 * TADHM exclusion, and stale cache preservation) with zero outbound network calls ([RULE-TEST-02]).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Hermetic isolated DB & camera buffer ([RULE-TEST-02]) before importing server.js
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosmos-borehole-test-'));
process.env.DB_PATH = path.join(tmpDir, 'telemetry.db');
process.env.CAMERA_BUFFER_DIR = path.join(tmpDir, 'camera_buffer');

const { server, db } = await import('../server.js');
const {
  COSMOS_UK_STATIONS,
  EXCLUDED_COSMOS_SITES,
  DORSET_BOREHOLE_STATIONS,
  buildCosmosQueryUrl,
  extractFirstCsvFromZipBuffer,
  parseCosmosDailyCsv,
  sanitizeBoreholeLevel,
  MAX_CSV_BYTES,
  pollCosmosSoilMoisture,
  pollDorsetBoreholes,
  syncCosmosAndBoreholes,
  getSoilAndGroundwaterContext
} = await import('../src/js/cosmos_borehole_manager.js');
const {
  validateSoilGroundwaterContext,
  validateApiStatusPayload,
  validateApiRainfallPayload,
  assertNoForbiddenKeys,
  FORBIDDEN_CALC_KEYS
} = await import('../src/js/contracts/index.js');

/**
 * Builds a valid single-entry PKZIP buffer using Node's built-in `zlib.deflateRawSync`.
 * Supports optional `useDataDescriptor: true` (bit 3, sizes stored in Central Directory).
 */
function buildSingleCsvZip(filename, csvText, options = {}) {
  const useDataDescriptor = Boolean(options.useDataDescriptor);
  const nameBuf = Buffer.from(filename, 'utf8');
  const rawBuf = Buffer.from(csvText, 'utf8');
  const compressed = zlib.deflateRawSync(rawBuf);

  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4); // version needed
  localHeader.writeUInt16LE(useDataDescriptor ? 0x0008 : 0x0000, 6);
  localHeader.writeUInt16LE(8, 8); // DEFLATE
  localHeader.writeUInt32LE(0, 14); // crc32 omitted for synthetic test
  localHeader.writeUInt32LE(useDataDescriptor ? 0 : compressed.length, 18);
  localHeader.writeUInt32LE(useDataDescriptor ? 0 : rawBuf.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28);
  nameBuf.copy(localHeader, 30);

  const cdOffset = localHeader.length + compressed.length;
  const cdHeader = Buffer.alloc(46 + nameBuf.length);
  cdHeader.writeUInt32LE(0x02014b50, 0);
  cdHeader.writeUInt16LE(20, 4);
  cdHeader.writeUInt16LE(20, 6);
  cdHeader.writeUInt16LE(useDataDescriptor ? 0x0008 : 0x0000, 8);
  cdHeader.writeUInt16LE(8, 10);
  cdHeader.writeUInt32LE(compressed.length, 20);
  cdHeader.writeUInt32LE(rawBuf.length, 24);
  cdHeader.writeUInt16LE(nameBuf.length, 28);
  cdHeader.writeUInt32LE(0, 42); // local header offset
  nameBuf.copy(cdHeader, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdHeader.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([localHeader, compressed, cdHeader, eocd]);
}

function buildSampleCosmosCsv(siteId, siteName, datesAndRows) {
  const header = [
    'timestamp,2026-12-06T12:00:00Z',
    `site-id,${siteId}`,
    `site-name,${siteName}`,
    'date-installed,2014-10-16T09:00:00Z',
    'date-decommissioned,N/A',
    'parameter-id,cosmos_vwc,pe,precip',
    'parameter-name,COSMOS Volumetric Water Content,Potential Evaporation,Precipitation (Pluvio)',
    'parameter-units,%,mm,mm'
  ];
  return [...header, ...datesAndRows].join('\n');
}

async function startLoopbackContextMock() {
  let scenario = 'ok';
  const requests = [];
  const sockets = new Set();
  const pending = new Set();

  const mockServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    requests.push(reqUrl.pathname + reqUrl.search);

    if (scenario === 'http_429') {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' });
      res.end(JSON.stringify({ code: 429, message: 'Too Many Requests' }));
      return;
    }
    if (scenario === 'http_503') {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('Service Unavailable');
      return;
    }
    if (scenario === 'timeout') {
      pending.add(res);
      res.on('close', () => pending.delete(res));
      return;
    }
    if (scenario === 'socket_hangup') {
      req.socket.destroy();
      return;
    }
    if (scenario === 'corrupt_zip') {
      res.writeHead(200, { 'Content-Type': 'application/zip' });
      res.end(Buffer.from('<html>Bad Gateway</html>'));
      return;
    }
    if (scenario === 'malformed_csv') {
      const zip = buildSingleCsvZip('COSMOS_UK_NWYKE.csv', 'timestamp,2026-12-06T00:00:00Z\nsite-id,TADHM\nbad-row');
      res.writeHead(200, { 'Content-Type': 'application/zip' });
      res.end(zip);
      return;
    }

    // Healthy responses (relative to fixed test clock or current UTC date so tests never drift)
    if (reqUrl.pathname.startsWith('/collections/1D/locations/')) {
      const siteId = reqUrl.pathname.split('/').pop();
      const baseMs = Date.now();
      const dayIso = (daysAgo) => new Date(baseMs - daysAgo * 86_400_000).toISOString().slice(0, 10) + 'T00:00:00Z';
      const csv = siteId === 'NWYKE'
        ? buildSampleCosmosCsv('NWYKE', 'North Wyke', [
            `${dayIso(3)},46.4,0.3,0.1`,
            `${dayIso(2)},45.3,0.6,0.0`,
            `${dayIso(1)},,0.3,0.0`
          ])
        : buildSampleCosmosCsv('SYDLG', 'Sydling', [
            `${dayIso(3)},39.5,0.2,0.0`,
            `${dayIso(2)},41.7,0.1,0.0`,
            `${dayIso(1)},,0.3,0.0`
          ]);
      const zip = buildSingleCsvZip(`COSMOS_UK_${siteId}_1D.csv`, csv, {
        useDataDescriptor: siteId === 'SYDLG'
      });
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': zip.length });
      res.end(zip);
      return;
    }

    if (reqUrl.pathname.startsWith('/flood-monitoring/id/measures/')) {
      const match = reqUrl.pathname.match(/\/measures\/(\d+)-level-groundwater/);
      const stId = match ? match[1] : '44239';
      const levels = {
        '44239': [106.340, 106.210],
        '44240': [126.949, 126.820],
        '44237': [153.321, 153.150],
        '44236': [113.645, 113.590]
      };
      const [latestV, prev24hV] = levels[stId] || [106.0, 105.9];
      const nowIso = new Date(Date.now() - 15 * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      const prev24hIso = new Date(Date.now() - 24 * 3600_000 - 15 * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        items: [
          { dateTime: nowIso, value: latestV },
          { dateTime: prev24hIso, value: prev24hV }
        ]
      }));
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  mockServer.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const { port } = mockServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const fetch = (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input.url;
    const rewritten = rawUrl
      .replace('https://cosmos-api.ceh.ac.uk', baseUrl)
      .replace('https://environment.data.gov.uk', baseUrl);
    return globalThis.fetch(rewritten, init);
  };

  return {
    fetch,
    requests,
    setScenario: (next) => { scenario = next; },
    close: async () => {
      for (const r of pending) r.destroy();
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => mockServer.close(resolve));
    }
  };
}

let appPort;
let appBaseUrl;
let mockUpstream;

function httpGet(reqPath) {
  return new Promise((resolve, reject) => {
    http.get(`${appBaseUrl}${reqPath}`, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    }).on('error', reject);
  });
}

test.before(async () => {
  mockUpstream = await startLoopbackContextMock();
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      appPort = server.address().port;
      appBaseUrl = `http://127.0.0.1:${appPort}`;
      resolve();
    });
  });
});

test.after(async () => {
  await mockUpstream.close();
  await new Promise((resolve) => server.close(resolve));
  try { db.close(); } catch { /* already closed */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('COSMOS-UK URL & Site Allowlist: enforces NWYKE/SYDLG and rejects excluded TADHM', () => {
  assert.deepEqual(Object.keys(COSMOS_UK_STATIONS).sort(), ['NWYKE', 'SYDLG']);
  assert.ok(EXCLUDED_COSMOS_SITES.includes('TADHM'));
  assert.deepEqual(Object.keys(DORSET_BOREHOLE_STATIONS).sort(), ['44236', '44237', '44239', '44240']);

  const fixedNow = Date.parse('2026-12-06T12:00:00Z');
  const url = buildCosmosQueryUrl('NWYKE', { nowMs: fixedNow, lookbackDays: 10 });
  assert.equal(
    url,
    'https://cosmos-api.ceh.ac.uk/collections/1D/locations/NWYKE?datetime=2026-11-26T12:00:00Z/2026-12-06T12:00:00Z&parameter-name=cosmos_vwc,pe,precip&f=csv'
  );

  assert.throws(() => buildCosmosQueryUrl('TADHM', { nowMs: fixedNow }), /excluded/i);
  assert.throws(() => buildCosmosQueryUrl('UNKNOWN', { nowMs: fixedNow }), /Unsupported/i);
});

test('ZIP & CSV Parser: extracts standard & bit-3 data-descriptor ZIPs, preserves null cells, and rejects malformed/bomb payloads', () => {
  const sampleCsv = buildSampleCosmosCsv('NWYKE', 'North Wyke', [
    '2026-12-04T00:00:00Z,45.3,0.6,0.0',
    '2026-12-05T00:00:00Z,,0.3,0.0',
    '2026-12-05T00:00:00Z,105.0,0.3,0.0' // out-of-bounds VWC > 100%
  ]);

  const stdZip = buildSingleCsvZip('COSMOS_UK_NWYKE.csv', sampleCsv, { useDataDescriptor: false });
  const ddZip = buildSingleCsvZip('COSMOS_UK_NWYKE.csv', sampleCsv, { useDataDescriptor: true });

  const ex1 = extractFirstCsvFromZipBuffer(stdZip);
  const ex2 = extractFirstCsvFromZipBuffer(ddZip);
  assert.ok(ex1 && ex1.csvText.includes('site-id,NWYKE'));
  assert.ok(ex2 && ex2.csvText.includes('site-id,NWYKE'));

  // Reject garbage / non-CSV / truncated buffers
  assert.equal(extractFirstCsvFromZipBuffer(Buffer.from('not a zip')), null);
  assert.equal(extractFirstCsvFromZipBuffer(buildSingleCsvZip('evil.exe', 'abc')), null);
  assert.equal(extractFirstCsvFromZipBuffer(stdZip.subarray(0, 20)), null);

  const parsed = parseCosmosDailyCsv(ex1.csvText, 'NWYKE', Date.parse('2026-12-06T12:00:00Z'));
  assert.equal(parsed.valid, true);
  assert.equal(parsed.rows.length, 3);
  assert.equal(parsed.rows[0].cosmos_vwc_pct, 45.3);
  assert.equal(parsed.rows[1].cosmos_vwc_pct, null, 'Empty VWC cell must stay null, never 0');
  assert.equal(parsed.rows[1].pe_mm, 0.3);
  assert.equal(parsed.rows[2].cosmos_vwc_pct, null, 'Out-of-bounds VWC (>100%) must be quarantined');
  assert.equal(parsed.rejectedCount, 1);

  // Reject TADHM or mismatched site
  const tadhmCsv = buildSampleCosmosCsv('TADHM', 'Tadham Moor', ['2026-12-04T00:00:00Z,,,']);
  assert.equal(parseCosmosDailyCsv(tadhmCsv, 'NWYKE').valid, false);
  assert.equal(parseCosmosDailyCsv('malformed', 'NWYKE').valid, false);

  // Reordered parameter-id columns are parsed dynamically by name
  const reorderedCsv = [
    'timestamp,2026-12-06T12:00:00Z',
    'site-id,SYDLG',
    'site-name,Sydling',
    'parameter-id,precip,pe,cosmos_vwc',
    'parameter-units,mm,mm,%',
    '2026-12-04T00:00:00Z,12.4,0.2,44.1'
  ].join('\n');
  const reorderedParsed = parseCosmosDailyCsv(reorderedCsv, 'SYDLG', Date.parse('2026-12-06T12:00:00Z'));
  assert.equal(reorderedParsed.valid, true);
  assert.equal(reorderedParsed.rows[0].precip_mm, 12.4);
  assert.equal(reorderedParsed.rows[0].pe_mm, 0.2);
  assert.equal(reorderedParsed.rows[0].cosmos_vwc_pct, 44.1);

  // Reject ZIP claiming uncompressed size above MAX_CSV_BYTES (decompression bomb guard)
  const bombZip = Buffer.from(stdZip);
  bombZip.writeUInt32LE(MAX_CSV_BYTES + 1024, 22);
  assert.equal(extractFirstCsvFromZipBuffer(bombZip), null);
});

test('Borehole Sanitizer: accepts Dorset chalk elevations >100 mAOD and rejects out-of-bounds spikes', () => {
  assert.equal(sanitizeBoreholeLevel(106.34), 106.34);
  assert.equal(sanitizeBoreholeLevel(153.321), 153.321);
  assert.equal(sanitizeBoreholeLevel(-1), null);
  assert.equal(sanitizeBoreholeLevel(251), null);
  assert.equal(sanitizeBoreholeLevel('NaN'), null);
  assert.equal(sanitizeBoreholeLevel(null), null);
});

test('Resilient Ingestion & Stale Fallback: healthy sync populates SQLite, and 429/503/timeout/hangup/corrupt ZIP preserve cached rows', async () => {
  db.prepare('DELETE FROM cosmos_soil_moisture').run();
  db.prepare('DELETE FROM groundwater_boreholes').run();
  db.prepare('DELETE FROM external_context_sync').run();

  const fixedNow = Date.now();
  mockUpstream.setScenario('ok');

  const firstRun = await syncCosmosAndBoreholes(db, {
    fetchFn: mockUpstream.fetch,
    nowMs: fixedNow,
    force: true
  });
  assert.equal(firstRun.skipped, false);
  assert.equal(firstRun.cosmos.ok, true);
  assert.equal(firstRun.boreholes.ok, true);

  const ctxHealthy = getSoilAndGroundwaterContext(db, { nowMs: fixedNow });
  const contractHealthy = validateSoilGroundwaterContext(ctxHealthy);
  assert.equal(contractHealthy.valid, true, `Errors: ${contractHealthy.errors.join('; ')}`);
  assert.equal(ctxHealthy.status, 'live');
  assert.equal(ctxHealthy.cosmos_uk.sites.length, 2);
  assert.equal(ctxHealthy.dorset_boreholes.stations.length, 4);

  const nwyke = ctxHealthy.cosmos_uk.sites.find(s => s.site_id === 'NWYKE');
  const sydlg = ctxHealthy.cosmos_uk.sites.find(s => s.site_id === 'SYDLG');
  assert.equal(nwyke.latest_vwc_pct, 45.3);
  assert.equal(nwyke.latest_pe_mm_day, 0.3);
  assert.equal(nwyke.is_stale, false);
  assert.equal(sydlg.latest_vwc_pct, 41.7);
  assert.equal(ctxHealthy.cosmos_uk.provenance.qc_caveat.includes('Last 10 days unchecked'), true);
  assert.ok(ctxHealthy.cosmos_uk.provenance.excluded_sites.includes('TADHM'));

  const kr = ctxHealthy.dorset_boreholes.stations.find(b => b.station_id === '44239');
  assert.equal(kr.level_mAOD, 106.34);
  assert.equal(kr.delta_24h_m, 0.13);
  assert.equal(kr.delta_7d_m, null);
  assert.equal(kr.range_band, 'WITHIN_TYPICAL');
  assert.ok(
    mockUpstream.requests.some(r => r.includes('44237-level-groundwater-i-15_min-mAOD/readings') && r.includes('_limit=720')),
    'pollDorsetBoreholes must request _limit=720 by default for cold-start 24h & 7d deltas'
  );

  // Seed a 7-day-old borehole row and verify delta_7d_m computation
  const sevenDaysAgoIso = new Date(fixedNow - 7 * 86_400_000 - 15 * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  db.prepare(`
    INSERT OR REPLACE INTO groundwater_boreholes (station_id, measure_id, date_time, level_mAOD)
    VALUES (?, ?, ?, ?)
  `).run('44239', '44239-level-groundwater-i-15_min-mAOD', sevenDaysAgoIso, 105.94);
  const ctxWith7d = getSoilAndGroundwaterContext(db, { nowMs: fixedNow });
  assert.equal(ctxWith7d.dorset_boreholes.stations.find(b => b.station_id === '44239').delta_7d_m, 0.4);

  // Cooldown check: non-forced call 1 hour later must skip redundant upstream polling
  const reqCountBeforeCooldown = mockUpstream.requests.length;
  const skippedRun = await syncCosmosAndBoreholes(db, {
    fetchFn: mockUpstream.fetch,
    nowMs: fixedNow + 3600_000
  });
  assert.equal(skippedRun.cosmos.skipped, true);
  assert.equal(skippedRun.boreholes.skipped, true);
  assert.equal(mockUpstream.requests.length, reqCountBeforeCooldown);

  // Adverse modes must never wipe or corrupt existing cached SQLite rows
  for (const badScenario of ['http_429', 'http_503', 'timeout', 'socket_hangup', 'corrupt_zip', 'malformed_csv']) {
    mockUpstream.setScenario(badScenario);
    const cRes = await pollCosmosSoilMoisture(db, {
      fetchFn: mockUpstream.fetch,
      nowMs: fixedNow + 1000,
      timeoutMs: 80
    });
    const bRes = await pollDorsetBoreholes(db, {
      fetchFn: mockUpstream.fetch,
      nowMs: fixedNow + 1000,
      timeoutMs: 80
    });
    assert.equal(cRes.ok, false, `COSMOS should report ok=false under ${badScenario}`);
    assert.equal(bRes.ok, false, `Boreholes should report ok=false under ${badScenario}`);

    const afterCtx = getSoilAndGroundwaterContext(db, { nowMs: fixedNow + 20 * 86_400_000 });
    assert.equal(validateSoilGroundwaterContext(afterCtx).valid, true);
    assert.equal(afterCtx.cosmos_uk.status, 'stale', `Must surface stale status rather than losing cache on ${badScenario}`);
    assert.equal(afterCtx.cosmos_uk.sites.find(s => s.site_id === 'NWYKE').latest_vwc_pct, 45.3);
    assert.equal(afterCtx.dorset_boreholes.stations.find(b => b.station_id === '44239').level_mAOD, 106.34);
  }
});

test('HTTP Endpoints & Contracts: /api/soil-groundwater, /api/rainfall, /api/status & /api/summary.md serve valid OGL v3.0 context with zero cumecs', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 503,
    json: async () => ({})
  });
  try {
    // Ensure seeded data from healthy mock
    mockUpstream.setScenario('ok');
    await syncCosmosAndBoreholes(db, {
      fetchFn: mockUpstream.fetch,
      nowMs: Date.now(),
      force: true
    });

    // Seed 1 telemetry row so /api/status does not trigger blocking sync
    db.prepare(`
      INSERT OR REPLACE INTO telemetry (measure_id, readings_json, updated_at)
      VALUES (?, ?, datetime('now'))
    `).run('52127-level-stage-i-15_min-mAOD', JSON.stringify([{ dateTime: new Date().toISOString(), value: 4.4 }]));

    const sgRes = await httpGet('/api/soil-groundwater');
    assert.equal(sgRes.status, 200);
    const sgJson = JSON.parse(sgRes.body);
    assert.deepEqual(validateSoilGroundwaterContext(sgJson).errors, []);
    assert.equal(assertNoForbiddenKeys(sgJson, FORBIDDEN_CALC_KEYS).length, 0);

    const rainRes = await httpGet('/api/rainfall');
    assert.equal(rainRes.status, 200);
    const rainJson = JSON.parse(rainRes.body);
    assert.deepEqual(validateApiRainfallPayload(rainJson).errors, []);
    assert.ok(rainJson.soil_groundwater_context);

    const statusRes = await httpGet('/api/status');
    assert.equal(statusRes.status, 200);
    const statusJson = JSON.parse(statusRes.body);
    assert.deepEqual(validateApiStatusPayload(statusJson).errors, []);
    assert.ok(statusJson.soil_groundwater_context);

    const mdRes = await httpGet('/api/summary.md');
    assert.equal(mdRes.status, 200);
    assert.ok(mdRes.body.includes('Last 10 days unchecked'), 'summary.md must include UKCEH QC caveat');
    assert.ok(mdRes.body.includes('NWYKE'), 'summary.md must include NWYKE');
    assert.ok(mdRes.body.includes('SYDLG'), 'summary.md must include SYDLG');
    assert.ok(mdRes.body.includes('44239'), 'summary.md must include Dorset borehole 44239');
    assert.equal(/cumec|m3\/s|m³\/s|megalitre/i.test(mdRes.body), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
