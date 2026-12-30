/**
 * Somerset Flood Telemetry Server — Thin Entrypoint (Issue #118)
 *
 * Wires SQLite WAL initialization, background poller registry, route modules,
 * static file serving with partial injection, and graceful WAL shutdown.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

import {
  DEFAULT_BOREHOLE_POLL_INTERVAL_MS,
  syncCosmosAndBoreholes,
  getSoilAndGroundwaterContext,
  isCosmosBoreholeSyncActive
} from './src/js/cosmos_borehole_manager.js';
import { CameraBufferWorker } from './src/js/api/camera_buffer.js';
import { TigrisArchiveStore } from './src/js/api/tigris_archive.js';
import { runMigrations } from './src/js/db_migrations.js';
import { rehydrateActiveSessions, processTelemetryEvents } from './src/js/event_manager.js';
import {
  pollAndProcessEAWarnings,
  getActiveEAWarningStatesMap,
  isWarningSyncActive
} from './src/js/ea_warning_manager.js';
import {
  getRainfallMeasureIds,
  ingestRainfallBatch,
  syncRainfallMeasure,
  getRainfallTelemetrySnapshot
} from './src/js/api/rainfall_ingest.js';
import { pollLatestMetOfficeRadar } from './src/js/api/radar_ingest.js';
import {
  pollMetOfficeWeatherWarnings,
  isWeatherWarningSyncActive
} from './src/js/api/weather_warnings_ingest.js';
import {
  pollMetOfficeForecasts,
  isForecastSyncActive
} from './src/js/api/forecast_ingest.js';
import {
  syncSowyFlowTelemetry,
  getSowyCorroborationSnapshot,
  isHydrologyFlowSyncActive,
  SOWY_FLOW_POLL_INTERVAL_MS
} from './src/js/api/hydrology_flow_ingest.js';
import {
  syncHeadwaterBaseflow,
  computeCatchmentWetness,
  isHeadwaterBaseflowSyncActive
} from './src/js/api/headwater_baseflow_ingest.js';

import {
  createHtmlRenderer,
  resolveCanonicalRedirect
} from './src/server/html_renderer.js';
import {
  createTelemetryService,
  EA_FETCH_TIMEOUT_MS,
  EA_BULK_FETCH_TIMEOUT_MS,
  resolveEaFetchTimeoutMs,
  shouldTriggerBackfill
} from './src/server/telemetry_service.js';
import { renderSummaryMarkdownWithDeps } from './src/server/unified_timeline_service.js';
import { createPollerRegistry } from './src/server/poller_registry.js';
import { createRateLimiter, setSecurityHeaders, sendJson } from './src/server/routes/http_utils.js';
import { createTelemetryRouteHandler } from './src/server/routes/telemetry_routes.js';
import { createEventsRouteHandler } from './src/server/routes/events_routes.js';
import { createMediaRouteHandler } from './src/server/routes/media_routes.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'src');
const PARTIALS_DIR = path.join(PUBLIC_DIR, 'partials');
const SERVER_DIR = path.join(PUBLIC_DIR, 'server');
// TEST_DB_PATH (ephemeral test fixture, [RULE-TEST-02]) takes precedence over DB_PATH.
const DB_PATH = process.env.TEST_DB_PATH || process.env.DB_PATH || path.join(__dirname, 'telemetry.db');
const APP_VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf-8')).version || '1.0.0';
const ASSET_VERSION = encodeURIComponent(APP_VERSION);
const TIDAL_CONSTANTS_PATH = path.join(__dirname, 'data', 'tidal_constants.json');

const MIME_TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8'
};

// Server-side HTML partial renderer & import map
const htmlRenderer = createHtmlRenderer({
  publicDir: PUBLIC_DIR,
  partialsDir: PARTIALS_DIR,
  assetVersion: ASSET_VERSION
});
const {
  loadPartials,
  renderNav,
  getFooterPartial,
  renderHtmlWithPartials
} = htmlRenderer;

// Ensure target directory exists and initialize SQLite database in WAL mode
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('busy_timeout = 5000');

runMigrations(db);
rehydrateActiveSessions(db);

// Camera ring buffer & Tigris archive store
const cameraBufferDir = process.env.CAMERA_BUFFER_DIR || path.join(path.dirname(DB_PATH), 'camera_buffer');
const cameraBufferWorker = new CameraBufferWorker({ baseDir: cameraBufferDir });
export const tigrisArchiveStore = new TigrisArchiveStore();

// Telemetry ingestion, storage & memoized analytics service
const telemetryService = createTelemetryService({
  db,
  publicDir: PUBLIC_DIR,
  tidalConstantsPath: TIDAL_CONSTANTS_PATH,
  cameraBufferWorker,
  tigrisArchiveStore
});

const {
  catchmentsDir: CATCHMENTS_DIR,
  getStoredTelemetry,
  computeStationFlatlineHours,
  resetFlatlineHoursCache,
  getTidalIntelligenceMemoized,
  resetTidalIntelligenceCache,
  getWaveLagMemoized,
  resetWaveLagCache,
  syncBackfillTelemetry,
  syncMeasure,
  syncAllTelemetry,
  isTelemetrySyncRunning,
  resetIncompleteSyncCooldown,
  getTopologyNetworkConfig,
  getAvailableCatchments
} = telemetryService;

function renderSummaryMarkdown(stored = getStoredTelemetry(), dbInstance = db, options = {}) {
  const safeStored = (stored && typeof stored === 'object') ? stored : (getStoredTelemetry() || {});
  return renderSummaryMarkdownWithDeps(safeStored, dbInstance, options);
}

// Background Poller Registry (uniform cadence, single-flight locking, fault isolation & shutdown draining)
const pollerRegistry = createPollerRegistry({ db });

pollerRegistry.register({
  id: 'ea_telemetry',
  intervalMs: 15 * 60 * 1000,
  runOnStart: true,
  trackExternalSync: true,
  logPrefix: '[EA Telemetry Poller]',
  run: () => syncAllTelemetry()
});

pollerRegistry.register({
  id: 'ea_warnings',
  intervalMs: 10 * 60 * 1000,
  runOnStart: false,
  trackExternalSync: true,
  logPrefix: '[EA Warning Poller]',
  run: async () => {
    const result = await pollAndProcessEAWarnings(db);
    if (result && (result.processed > 0 || result.cleared > 0)) {
      try {
        const stored = getStoredTelemetry(db);
        const eaWarningStates = getActiveEAWarningStatesMap(db);
        processTelemetryEvents(db, stored, { eaWarnings: eaWarningStates });
      } catch (evtErr) {
        console.warn('[Event Manager Warning] Failed to re-evaluate road events after EA warning update:', evtErr.message);
      }
    }
    return result;
  }
});

// Fault-isolated Met Office 1 km composite radar ingestion worker (CC BY-SA 4.0, 15-min UTC cadence)
pollerRegistry.register({
  id: 'met_office_radar',
  intervalMs: 15 * 60 * 1000,
  runOnStart: true,
  trackExternalSync: true,
  logPrefix: '[Radar Poller]',
  run: () => pollLatestMetOfficeRadar(db)
});

// Fault-isolated non-blocking daily UKCEH COSMOS-UK & EA Dorset borehole context sync (Issue #96)
// (Writes its own per-source keys `cosmos_uk` & `dorset_boreholes` into `external_context_sync`)
pollerRegistry.register({
  id: 'cosmos_boreholes',
  intervalMs: DEFAULT_BOREHOLE_POLL_INTERVAL_MS,
  runOnStart: true,
  deferInitial: true,
  trackExternalSync: false,
  logPrefix: '[COSMOS/Borehole Sync]',
  run: () => syncCosmosAndBoreholes(db)
});

// Fault-isolated Met Office NSWWS weather warnings poller (Issue #81, 10-min cadence)
pollerRegistry.register({
  id: 'met_office_nswws',
  intervalMs: 10 * 60 * 1000,
  runOnStart: true,
  deferInitial: true,
  trackExternalSync: true,
  logPrefix: '[NSWWS Poller]',
  run: () => pollMetOfficeWeatherWarnings(db)
});

// Fault-isolated Met Office Site-Specific Global Spot 16-point 48h forecast poller (Issue #82, 3-hour cadence)
pollerRegistry.register({
  id: 'met_office_spot',
  intervalMs: 3 * 60 * 60 * 1000,
  runOnStart: true,
  deferInitial: true,
  trackExternalSync: true,
  logPrefix: '[Spot Forecast Poller]',
  run: () => pollMetOfficeForecasts(db, { shouldAbort: () => isShuttingDown })
});

// Fault-isolated EA Hydrology API Sowy River flow poller (Issue #129, 15-min cadence, Aller Drove Bridge 520618)
pollerRegistry.register({
  id: 'ea_hydrology_sowy',
  intervalMs: SOWY_FLOW_POLL_INTERVAL_MS,
  runOnStart: true,
  deferInitial: true,
  trackExternalSync: true,
  logPrefix: '[EA Hydrology 520618]',
  run: () => syncSowyFlowTelemetry(db)
});

// Fault-isolated daily EA Hydrology headwater baseflow sync (52108, 52109, 52116, 52114)
pollerRegistry.register({
  id: 'ea_headwater_baseflow',
  intervalMs: 24 * 60 * 60 * 1000,
  runOnStart: true,
  deferInitial: true,
  trackExternalSync: true,
  logPrefix: '[EA Headwater Baseflow]',
  run: () => syncHeadwaterBaseflow(db)
});

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  cameraBufferWorker.start();
  pollerRegistry.startAll();

  if (shouldTriggerBackfill()) {
    console.log('[SQLite Ingest] BACKFILL_TELEMETRY flag active. Triggering non-blocking background worker...');
    setImmediate(() => {
      syncBackfillTelemetry().catch(err => {
        console.error('[Backfill Worker Exception]', err);
      });
    });
  }
}

// HTTP Server, Rate Limiter & Focused Route Handlers
let isShuttingDown = false;
const rateLimiter = createRateLimiter();
const frameRateLimiter = createRateLimiter({ maxReqs: 300 });

const handleMediaRoutes = createMediaRouteHandler({
  db,
  cameraBufferWorker,
  tigrisArchiveStore,
  isShuttingDown: () => isShuttingDown,
  getPollerHealth: () => pollerRegistry.getHealthSnapshot()
});

const handleEventsRoutes = createEventsRouteHandler({
  db,
  getStoredTelemetry,
  renderSummaryMarkdown
});

const handleTelemetryRoutes = createTelemetryRouteHandler({
  db,
  publicDir: PUBLIC_DIR,
  telemetryService
});

const server = http.createServer(async (req, res) => {
  setSecurityHeaders(res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { status: 'error', message: 'Method Not Allowed. Only GET and HEAD requests are permitted.' });
    return;
  }

  const rawReqUrl = typeof req.url === 'string' ? req.url : '';
  if (!rawReqUrl.startsWith('/') || rawReqUrl.includes('\\')) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(req.method === 'HEAD' ? undefined : '400 Bad Request');
    return;
  }

  const sanitizedReqUrl = '/' + rawReqUrl.replace(/^[/\\]+/, '');
  let urlObj;
  try {
    urlObj = new URL(sanitizedReqUrl, 'http://localhost');
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(req.method === 'HEAD' ? undefined : '400 Bad Request');
    return;
  }
  let pathname = urlObj.pathname;

  const redirectLocation = resolveCanonicalRedirect(req, urlObj);
  if (redirectLocation) {
    res.writeHead(301, {
      'Location': redirectLocation,
      'Cache-Control': 'public, max-age=3600',
      'Vary': 'Host',
      'Content-Type': 'text/plain; charset=utf-8'
    });
    res.end(req.method === 'HEAD' ? undefined : `Moved Permanently. Redirecting to ${redirectLocation}`);
    return;
  }

  const isImmutableCameraFrame = /^\/api\/cameras\/[^/]+\/frame$/.test(pathname);
  if (isImmutableCameraFrame) {
    if (!frameRateLimiter.checkRateLimit(req, res)) return;
  } else if ((pathname.startsWith('/api/') || pathname === '/status.txt') && !rateLimiter.checkRateLimit(req, res)) {
    return;
  }

  const availableCatchments = getAvailableCatchments();
  const knownCatchmentIds = availableCatchments.map(c => c.id.toLowerCase());

  for (const cId of knownCatchmentIds) {
    if (pathname.toLowerCase() === `/${cId}` || pathname.toLowerCase() === `/${cId}/`) {
      pathname = '/index.html';
      break;
    } else if (pathname.toLowerCase().startsWith(`/${cId}/`)) {
      pathname = pathname.substring(cId.length + 1);
      break;
    }
  }

  const routeCtx = { req, res, pathname, urlObj, availableCatchments };
  if (await handleEventsRoutes(routeCtx)) return;
  if (await handleMediaRoutes(routeCtx)) return;
  if (await handleTelemetryRoutes(routeCtx)) return;

  if (pathname.startsWith('/api/')) {
    sendJson(res, 404, { status: 'error', message: `API route '${pathname}' not found` });
    return;
  }

  // Static Asset & HTML Partial Serving
  const reqFile = pathname === '/' ? 'index.html' : pathname;
  let safePath = (pathname === '/js/config/hydro_config.json')
    ? path.resolve(path.join(CATCHMENTS_DIR, 'somerset.json'))
    : path.resolve(path.join(PUBLIC_DIR, reqFile));

  const isInsidePublic = safePath === PUBLIC_DIR || safePath.startsWith(PUBLIC_DIR + path.sep);
  const lowerSafePath = safePath.toLowerCase();
  const lowerPartialsDir = PARTIALS_DIR.toLowerCase();
  const lowerServerDir = SERVER_DIR.toLowerCase();
  const isBlockedInternal = lowerSafePath === lowerPartialsDir
    || lowerSafePath.startsWith(lowerPartialsDir + path.sep)
    || lowerSafePath === lowerServerDir
    || lowerSafePath.startsWith(lowerServerDir + path.sep);

  if (!isInsidePublic || isBlockedInternal) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('403 Forbidden');
    return;
  }

  if (!fs.existsSync(safePath) && !path.extname(safePath)) {
    safePath = path.resolve(path.join(PUBLIC_DIR, 'index.html'));
  }

  const ext = path.extname(safePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const isConfigJson = ext === '.json' && pathname.startsWith('/js/config/');
  const cacheControl = (ext === '.html')
    ? 'public, max-age=300'
    : ((ext === '.js' || ext === '.css' || isConfigJson) ? 'no-cache, must-revalidate' : 'public, max-age=86400');

  fs.readFile(safePath, (err, content) => {
    if (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('404 Not Found');
      } else {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('500 Internal Server Error');
      }
      return;
    }

    const body = ext === '.html'
      ? Buffer.from(renderHtmlWithPartials(content.toString('utf-8'), path.basename(safePath)), 'utf-8')
      : content;
    const etag = `"${crypto.createHash('sha1').update(body).digest('hex').slice(0, 16)}"`;
    const rawIfNoneMatch = req.headers['if-none-match'];
    const ifNoneMatch = Array.isArray(rawIfNoneMatch) ? rawIfNoneMatch.join(',') : rawIfNoneMatch;

    if (typeof ifNoneMatch === 'string' && ifNoneMatch.trim().length > 0) {
      // RFC 9110 §13.1.2 weak comparison: accept `*` or strip weak prefix `W/` from entity-tags
      const normalizedEtag = etag.replace(/^W\//, '');
      const matches = ifNoneMatch
        .split(',')
        .map(s => s.trim())
        .some(token => token === '*' || token.replace(/^W\//, '') === normalizedEtag);
      if (matches) {
        res.writeHead(304, {
          'Cache-Control': cacheControl,
          'ETag': etag
        });
        res.end();
        return;
      }
    }

    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': cacheControl,
      'ETag': etag
    });
    res.end(body);
  });
});

/**
 * Executes a zero-downtime, graceful shutdown with passive WAL checkpointing for Litestream.
 * Drains in-flight async telemetry, warning, radar, and borehole pollers before closing SQLite.
 *
 * @param {string} signal - The triggering OS signal (e.g. 'SIGTERM', 'SIGINT')
 */
export async function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[Lifecycle] Received ${signal}. Initiating graceful shutdown...`);

  // Stop background camera buffer worker & poller timers immediately
  if (cameraBufferWorker) {
    console.log('[Lifecycle] Stopping CameraBufferWorker...');
    cameraBufferWorker.stop();
  }
  pollerRegistry.stopAll();
  rateLimiter.stop();

  // Stop accepting incoming HTTP traffic and wait up to 500ms for in-flight requests to complete
  await new Promise((resolve) => {
    const timeout = setTimeout(resolve, 500);
    server.close(() => {
      clearTimeout(timeout);
      console.log('[Lifecycle] HTTP server stopped accepting connections.');
      resolve();
    });
  });

  // Drain pending async poller & sync tasks (up to 2500ms, including radar, NSWWS & forecast polling) [COND-SEC-04]
  await pollerRegistry.drain(2500, [
    { id: 'ea_telemetry', isActive: () => isTelemetrySyncRunning() },
    { id: 'ea_warnings', isActive: () => isWarningSyncActive() },
    { id: 'cosmos_boreholes', isActive: () => isCosmosBoreholeSyncActive() },
    { id: 'met_office_nswws', isActive: () => isWeatherWarningSyncActive() },
    { id: 'met_office_spot', isActive: () => isForecastSyncActive() },
    { id: 'ea_hydrology_sowy', isActive: () => isHydrologyFlowSyncActive() },
    { id: 'ea_headwater_baseflow', isActive: () => isHeadwaterBaseflowSyncActive() }
  ]);

  // Checkpoint WAL and close SQLite handle cleanly
  try {
    if (db && db.open) {
      console.log('[Lifecycle] Checkpointing SQLite WAL (PASSIVE)...');
      db.pragma('wal_checkpoint(PASSIVE)');
      db.close();
      console.log('[Lifecycle] Database closed cleanly.');
    }
  } catch (err) {
    console.error('[Lifecycle Error] Error during SQLite shutdown checkpoint:', err.message);
  }

  process.exit(0);
}

if (isMainModule) {
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));

  server.listen(PORT, () => {
    console.log('===================================================');
    console.log('Flood Telemetry Dashboard Server (SQLite Embedded WAL)');
    console.log(`Running locally at: http://localhost:${PORT}`);
    console.log('===================================================');
  });
}

export {
  server,
  pollerRegistry,
  cameraBufferWorker,
  renderHtmlWithPartials,
  loadPartials,
  renderNav,
  getFooterPartial,
  renderSummaryMarkdown,
  MIME_TYPES,
  db,
  EA_FETCH_TIMEOUT_MS,
  EA_BULK_FETCH_TIMEOUT_MS,
  resolveEaFetchTimeoutMs,
  shouldTriggerBackfill,
  getTopologyNetworkConfig,
  getAvailableCatchments,
  computeStationFlatlineHours,
  resetFlatlineHoursCache,
  getTidalIntelligenceMemoized,
  resetTidalIntelligenceCache,
  getWaveLagMemoized,
  resetWaveLagCache,
  syncBackfillTelemetry,
  syncMeasure,
  syncAllTelemetry,
  resetIncompleteSyncCooldown,
  syncRainfallMeasure,
  ingestRainfallBatch,
  getRainfallMeasureIds,
  getRainfallTelemetrySnapshot,
  syncCosmosAndBoreholes,
  getSoilAndGroundwaterContext,
  syncSowyFlowTelemetry,
  getSowyCorroborationSnapshot,
  syncHeadwaterBaseflow,
  computeCatchmentWetness
};
