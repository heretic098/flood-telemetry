import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';

import {
  evaluateSpillway,
  evaluateHuishEpiscopi,
  evaluateMidelney,
  aggregateGlobalStatus,
  getSeasonalRegime,
  sanitizeStageValue,
  HYDRO_THRESHOLDS,
  STATION_REGISTRY,
  ASSET_DEFINITIONS,
  CANONICAL_CATCHMENT_IDS,
  EA_FLOOD_AREA_CATALOG,
  PATCH_PROFILES,
  RAINFALL_CATCHMENT_ZONES,
  RAINGAUGE_REGISTRY,
  WAVE_LAG_SPINES,
  DEFAULT_TOPOLOGY_NODES,
  TOPOLOGY_NETWORK_CONFIG,
  evaluateTopologyNetwork,
  extractStationStage,
  evaluateRoadNetwork,
  evaluateSowyChannel,
  evaluateStationFreshness,
  computeStageRates,
  computeBatchStageRates,
  computeAllStationTrajectories,
  evaluateHydrographPrecursors,
  evaluateWaveLag,
  resolveStationCatchmentId,
  resolveTargetAreaCatchmentIds,
  RAINGAUGE_PROVENANCE,
  DEFAULT_TELEMETRY_OPS_STALE_MINUTES
} from './src/js/hydro_engine.js';

import {
  validateEAIngestPayload,
  validateApiStatusPayload,
  validateApiTopologyPayload,
  validateApiHistoryPayload,
  validateApiRainfallPayload,
  validateTidalIntelligence,
  validateSoilGroundwaterContext,
  validateApiEventsPayload,
  validateApiEventsTrailPayload,
  FROZEN_TRAIL_CAVEAT
} from './src/js/contracts/index.js';
import {
  evaluateCausalEpisodes,
  hasCausalChangelogTables,
  mapEASeverityToNormalized,
  toUtcIso
} from './src/js/causal_episodes.js';
import {
  buildMarkdownSummary,
  formatPatchUpdateText
} from './src/js/update_formatter.js';
import { formatTimeSpan } from './src/js/modules/dom_utils.js';
import { buildTidalIntelligence } from './src/js/tidal_intelligence.js';
import {
  DEFAULT_BOREHOLE_POLL_INTERVAL_MS,
  syncCosmosAndBoreholes,
  getSoilAndGroundwaterContext,
  isCosmosBoreholeSyncActive
} from './src/js/cosmos_borehole_manager.js';

import { CameraBufferWorker } from './src/js/api/camera_buffer.js';
import { STAFF_GAUGE_CAMERA_MAP } from './src/js/staff_gauge_cameras.js';
import { TigrisArchiveStore, validateArchiveCoordinates } from './src/js/api/tigris_archive.js';
import {
  correlateEventDecisions,
  backfillPendingEventSequences
} from './src/js/event_camera_correlator.js';

import { runMigrations } from './src/js/db_migrations.js';
import { rehydrateActiveSessions, processTelemetryEvents } from './src/js/event_manager.js';
import { getTelemetryEvents, getActiveTelemetryEvents } from './src/js/event_ledger.js';
import {
  pollAndProcessEAWarnings,
  getEAWarnings,
  getEAWarningsSummary,
  getActiveEAWarningStatesMap,
  buildEAWarningsTimelineEntries,
  isWarningSyncActive
} from './src/js/ea_warning_manager.js';
import { validateApiWarningsPayload } from './src/js/contracts/ea_warnings_schema.js';
import { validateStaffGaugeCameraPayload } from './src/js/contracts/staff_gauge_camera_schema.js';
import {
  DEFAULT_RAINGAUGE_SYNC_LIMIT,
  getRainfallMeasureIds,
  isRainfallMeasureId,
  ingestRainfallBatch,
  fetchAndIngestRainfallMeasure,
  syncRainfallMeasure,
  getRainfallTelemetrySnapshot,
  getCatchmentSaturationSnapshot
} from './src/js/api/rainfall_ingest.js';
import {
  pollLatestMetOfficeRadar,
  getRadarTelemetrySnapshot
} from './src/js/api/radar_ingest.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'src');
const PARTIALS_DIR = path.join(PUBLIC_DIR, 'partials');
// TEST_DB_PATH (ephemeral test fixture, [RULE-TEST-02]) takes precedence over DB_PATH.
const DB_PATH = process.env.TEST_DB_PATH || process.env.DB_PATH || path.join(__dirname, 'telemetry.db');
const APP_VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf-8')).version || '1.0.0';
const ASSET_VERSION = encodeURIComponent(APP_VERSION);

const TIDAL_CONSTANTS_PATH = path.join(__dirname, 'data', 'tidal_constants.json');
let TIDAL_CONSTANTS = null;
try {
  if (fs.existsSync(TIDAL_CONSTANTS_PATH)) {
    TIDAL_CONSTANTS = JSON.parse(fs.readFileSync(TIDAL_CONSTANTS_PATH, 'utf8'));
  }
} catch (err) {
  console.warn('[Tidal Constants Warning] Could not load data/tidal_constants.json:', err.message);
  TIDAL_CONSTANTS = null;
}

function collectRelativeJsFiles(dir, prefix = '') {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...collectRelativeJsFiles(path.join(dir, entry.name), rel));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      results.push(rel);
    }
  }
  return results;
}

const CLIENT_JS_FILES = collectRelativeJsFiles(path.join(PUBLIC_DIR, 'js')).sort();
const IMPORT_MAP_TAG = `<script type="importmap">${JSON.stringify({
  imports: Object.fromEntries(
    CLIENT_JS_FILES.flatMap(rel => [
      [`/js/${rel}`, `/js/${rel}?v=${ASSET_VERSION}`],
      [`/somerset/js/${rel}`, `/somerset/js/${rel}?v=${ASSET_VERSION}`]
    ])
  )
})}</script>`;

// In-memory cache for server-side HTML partials
const partialsCache = new Map();

/**
 * Normalizes SQLite or heterogeneous timestamps to strict ISO-8601 strings [WP 1.3]
 * @param {string|Date|number|null} val
 * @returns {string}
 */
function normalizeToIsoString(val) {
  if (!val) return new Date().toISOString();
  if (typeof val === 'string') {
    if (val.includes('T') && (val.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(val))) {
      return val;
    }
    const parseStr = !val.includes('T') ? val.replace(' ', 'T') + 'Z' : val;
    const date = new Date(parseStr);
    if (!isNaN(date.getTime())) {
      return date.toISOString();
    }
    const fallback = new Date(val);
    if (!isNaN(fallback.getTime())) {
      return fallback.toISOString();
    }
  } else if (val instanceof Date) {
    return val.toISOString();
  } else if (typeof val === 'number') {
    return new Date(val).toISOString();
  }
  return new Date().toISOString();
}

function loadPartials() {
  partialsCache.clear();
  if (fs.existsSync(PARTIALS_DIR)) {
    const files = fs.readdirSync(PARTIALS_DIR);
    for (const file of files) {
      if (file.endsWith('.html')) {
        const key = path.basename(file, '.html');
        partialsCache.set(key, fs.readFileSync(path.join(PARTIALS_DIR, file), 'utf8'));
      }
    }
  }
}

function renderNav(targetPage = 'index.html') {
  let navTemplate = partialsCache.get('nav');
  if (!navTemplate) {
    const navPath = path.join(PARTIALS_DIR, 'nav.html');
    if (fs.existsSync(navPath)) {
      navTemplate = fs.readFileSync(navPath, 'utf8');
      partialsCache.set('nav', navTemplate);
    } else {
      return '';
    }
  }

  const baseName = path.basename(targetPage);
  const isIndex = baseName === 'index.html' || baseName === '' || baseName === '/';
  const isRoads = baseName === 'roads.html';
  const isTopology = baseName === 'topology.html';
  const isRainfall = baseName === 'rainfall.html';
  const isMethodology = baseName === 'methodology.html';

  return navTemplate
    .replace('{{NAV_INDEX_ACTIVE}}', isIndex ? ' active' : '')
    .replace('{{NAV_INDEX_CURRENT}}', isIndex ? ' aria-current="page"' : '')
    .replace('{{NAV_ROADS_ACTIVE}}', isRoads ? ' active' : '')
    .replace('{{NAV_ROADS_CURRENT}}', isRoads ? ' aria-current="page"' : '')
    .replace('{{NAV_TOPOLOGY_ACTIVE}}', isTopology ? ' active' : '')
    .replace('{{NAV_TOPOLOGY_CURRENT}}', isTopology ? ' aria-current="page"' : '')
    .replace('{{NAV_RAINFALL_ACTIVE}}', isRainfall ? ' active' : '')
    .replace('{{NAV_RAINFALL_CURRENT}}', isRainfall ? ' aria-current="page"' : '')
    .replace('{{NAV_METHODOLOGY_ACTIVE}}', isMethodology ? ' active' : '')
    .replace('{{NAV_METHODOLOGY_CURRENT}}', isMethodology ? ' aria-current="page"' : '');
}

function getFooterPartial() {
  let footer = partialsCache.get('footer');
  if (!footer) {
    const footerPath = path.join(PARTIALS_DIR, 'footer.html');
    if (fs.existsSync(footerPath)) {
      footer = fs.readFileSync(footerPath, 'utf8');
      partialsCache.set('footer', footer);
    } else {
      return '';
    }
  }
  return footer;
}

const CANONICAL_ORIGIN = 'https://floodtelemetry.uk';
const CANONICAL_APEX_HOST = 'floodtelemetry.uk';
const WWW_REDIRECT_HOST = 'www.floodtelemetry.uk';
const EXTENSIONLESS_PAGE_REDIRECTS = Object.freeze({
  '/index': '/',
  '/index/': '/',
  '/roads': '/roads.html',
  '/roads/': '/roads.html',
  '/topology': '/topology.html',
  '/topology/': '/topology.html',
  '/rainfall': '/rainfall.html',
  '/rainfall/': '/rainfall.html',
  '/methodology': '/methodology.html',
  '/methodology/': '/methodology.html'
});

function resolveCanonicalRedirect(req, urlObj) {
  const rawHost = String(req.headers.host || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const requestHostname = rawHost.replace(/:\d+$/, '').replace(/\.+$/, '');
  const isWwwHost = requestHostname === WWW_REDIRECT_HOST;

  // Normalize leading slashes/backslashes so authority-relative paths (e.g. //evil.com) never leave origin
  const safePath = '/' + String(urlObj.pathname || '/').replace(/^[/\\]+/, '');
  const mappedPath = Object.hasOwn(EXTENSIONLESS_PAGE_REDIRECTS, safePath.toLowerCase())
    ? EXTENSIONLESS_PAGE_REDIRECTS[safePath.toLowerCase()]
    : null;

  if (!isWwwHost && !mappedPath) {
    return null;
  }

  const targetPath = mappedPath || safePath;
  const search = urlObj.search || '';
  if (isWwwHost || requestHostname === CANONICAL_APEX_HOST) {
    return `${CANONICAL_ORIGIN}${targetPath}${search}`;
  }
  return `${targetPath}${search}`;
}

const PAGE_META_MAP = {
  'index.html': {
    title: 'Somerset Levels Flood &amp; Infrastructure Status',
    description: 'Real-time river levels, emergency highway passability, spillways, pumping stations &amp; lowland moors telemetry for the Somerset Levels.',
    ogTitle: 'Somerset Levels Flood &amp; Infrastructure Status',
    ogDescription: 'Real-time river levels, highway passability, spillways, pumping stations &amp; lowland moors telemetry for the Somerset Levels.',
    canonicalUrl: `${CANONICAL_ORIGIN}/`
  },
  'roads.html': {
    title: 'Somerset Levels Road Network &amp; Access Status | Flood Telemetry',
    description: 'Real-time highway passability, flood gate statuses, and road clearance estimates for monitored Somerset Levels road corridors.',
    ogTitle: 'Somerset Levels Road Network &amp; Access Status | Flood Telemetry',
    ogDescription: 'Real-time highway passability, flood gate statuses, and road clearance estimates for monitored Somerset Levels road corridors.',
    canonicalUrl: `${CANONICAL_ORIGIN}/roads.html`
  },
  'topology.html': {
    title: 'River Network Topology Map | Somerset Levels Flood Status',
    description: 'Interactive topological schematic of the River Tone, River Parrett, and connected lowland moor basins across Somerset.',
    ogTitle: 'River Network Topology Map | Somerset Levels Flood Status',
    ogDescription: 'Interactive topological schematic of the River Tone, River Parrett, and connected lowland moor basins across Somerset.',
    canonicalUrl: `${CANONICAL_ORIGIN}/topology.html`
  },
  'rainfall.html': {
    title: 'Somerset Levels Catchment Rainfall &amp; Raingauges | Flood Telemetry',
    description: 'Live 15-minute tipping-bucket raingauge telemetry across 14 UK Environment Agency stations covering Somerset Levels upland headwaters and lowland moors.',
    ogTitle: 'Somerset Levels Catchment Rainfall &amp; Raingauges | Flood Telemetry',
    ogDescription: 'Live 15-minute tipping-bucket raingauge telemetry across 14 UK Environment Agency stations covering Somerset Levels upland headwaters and lowland moors.',
    canonicalUrl: `${CANONICAL_ORIGIN}/rainfall.html`
  },
  'methodology.html': {
    title: 'Methodology & Telemetry Provenance | Somerset Levels Flood Status',
    description: 'Hydrological methodology, hydraulic calculations, physical benchmarks and open data provenance for the Somerset Levels flood telemetry dashboard.',
    ogTitle: 'Methodology &amp; Telemetry Provenance | Somerset Levels Flood Status',
    ogDescription: 'Hydrological methodology, hydraulic calculations, physical benchmarks and open data provenance for the Somerset Levels flood telemetry dashboard.',
    canonicalUrl: `${CANONICAL_ORIGIN}/methodology.html`
  }
};

function renderHead(targetPage = 'index.html') {
  let headTemplate = partialsCache.get('head');
  if (!headTemplate) {
    const headPath = path.join(PARTIALS_DIR, 'head.html');
    if (fs.existsSync(headPath)) {
      headTemplate = fs.readFileSync(headPath, 'utf8');
      partialsCache.set('head', headTemplate);
    } else {
      return '';
    }
  }
  const baseName = path.basename(targetPage);
  const key = (baseName === '' || baseName === '/') ? 'index.html' : baseName;
  const meta = PAGE_META_MAP[key] || PAGE_META_MAP['index.html'];
  return headTemplate
    .replaceAll('{{PAGE_TITLE}}', meta.title)
    .replaceAll('{{PAGE_DESCRIPTION}}', meta.description)
    .replaceAll('{{OG_TITLE}}', meta.ogTitle)
    .replaceAll('{{OG_DESCRIPTION}}', meta.ogDescription)
    .replaceAll('{{CANONICAL_URL}}', meta.canonicalUrl);
}

function renderHtmlWithPartials(htmlContent, targetPage = 'index.html') {
  let rendered = htmlContent;
  if (/<!--\s*INCLUDE:\s*head\s*-->/.test(rendered)) {
    rendered = rendered.replace(/<!--\s*INCLUDE:\s*head\s*-->/g, `${renderHead(targetPage)}\n  ${IMPORT_MAP_TAG}`);
  }
  if (/<!--\s*INCLUDE:\s*nav\s*-->/.test(rendered)) {
    rendered = rendered.replace(/<!--\s*INCLUDE:\s*nav\s*-->/g, renderNav(targetPage));
  }
  if (/<!--\s*INCLUDE:\s*footer\s*-->/.test(rendered)) {
    rendered = rendered.replace(/<!--\s*INCLUDE:\s*footer\s*-->/g, getFooterPartial());
  }
  // Stamp local JS/CSS script and stylesheet tags with APP_VERSION to prevent CDN module skew across deploys.
  rendered = rendered.replace(
    /(<(?:script|link)\b[^>]*?\b(?:src|href)=["'])((?:\/)?(?:js|css)\/[^"?]+\.(?:js|css))(?:\?v=[^"']*)?(["'])/g,
    `$1$2?v=${ASSET_VERSION}$3`
  );
  return rendered;
}

// Pre-load partials into memory
loadPartials();

// Ensure target directory exists for SQLite database
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

// Initialize SQLite database in WAL mode
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('busy_timeout = 5000');

// Ensure database tables exist via versioned migrations
runMigrations(db);

// Rehydrate active telemetry event sessions on server boot
rehydrateActiveSessions(db);

const MEASURE_IDS = [
  '52108-level-stage-i-15_min-mASD',
  '52109-level-stage-i-15_min-mASD',
  '52111-level-stage-i-15_min-mASD',
  '52162-level-stage-i-15_min-mAOD',
  '52118-level-stage-i-15_min-mAOD',
  '52127-level-stage-i-15_min-mAOD',
  '52116-level-stage-i-15_min-m',
  '52119-level-stage-i-15_min-mASD',
  '52233-level-stage-i-15_min-mAOD',
  '52234-level-downstage-i-15_min-mAOD',
  '52158-level-stage-i-15_min-mAOD',
  '52159-level-stage-i-15_min-mAOD',
  '52124-level-tidal_level-i-15_min-mAOD',
  '52163-level-tidal_level-i-15_min-mAOD',
  '52157-level-stage-i-15_min-mAOD',
  'E9531-level-stage-i-15_min-mAOD',
  'E9094-level-stage-i-15_min-mAOD',
  '52120-level-stage-i-15_min-mASD',
  '52152-level-stage-i-15_min-mASD',
  '52153-level-stage-i-15_min-mASD',
  // Upstream Yeo, Cam, Wriggle & Isle feeder gauges (Issue #90)
  '52121-level-stage-i-15_min-mASD',
  '52117-level-stage-i-15_min-mASD',
  '52112-level-stage-i-15_min-mASD',
  // NOTE: Weston Bampfylde (52113) active measure uses `-m` (not `-mASD`, which stopped 2026-07-01)
  '52113-level-stage-i-15_min-m',
  '52130-level-stage-i-15_min-mASD',
  '52115-level-stage-i-15_min-mASD',
  '52114-level-stage-i-15_min-mASD',
  // West Sedgemoor PS, River Parrett river-side gauge (Issue #90)
  '52125-level-stage-i-15_min-mAOD',
  // West Sedgemoor PS, West Sedgemoor Drain (Issue #54 / #69): promoted to STATION_REGISTRY
  // for drain sump monitoring & west_sedgemoor_ps staff-gauge camera mapping (polder pump triggers remain null).
  '52155-level-sump_level-i-15_min-mAOD',
  // Hinkley Point Tide Gauge (Issue #25). Ingest only for now: coastal tide gauge measure
  // polled/backfilled into historical_telemetry, not yet a STATION_REGISTRY / topology station.
  '52106-level-tidal_level-i-15_min-mAOD',
  // Ilfracombe Tide Gauge (v2.9.0, Issue #78): coastal nowcast & Hinkley failover reference (ingest-only).
  // Live EA Flood Monitoring API publishes Ilfracombe as Mean 15-min mAOD (`-Mean-15_min-mAOD`), not `-i-`.
  'E72439-level-tidal_level-Mean-15_min-mAOD'
];

const TIDAL_INTELLIGENCE_MEASURES = Object.freeze([
  '52163-level-tidal_level-i-15_min-mAOD',
  'E9094-level-stage-i-15_min-mAOD',
  'E9531-level-stage-i-15_min-mAOD',
  '52106-level-tidal_level-i-15_min-mAOD',
  'E72439-level-tidal_level-Mean-15_min-mAOD',
  '52127-level-stage-i-15_min-mAOD',
  '52118-level-stage-i-15_min-mAOD',
  '52119-level-stage-i-15_min-mASD'
]);

const TIDAL_INTELLIGENCE_TTL_MS = 60_000;
let tidalIntelligenceCache = null;

export function resetTidalIntelligenceCache() {
  tidalIntelligenceCache = null;
}

export function getTidalIntelligenceMemoized({
  nowMs = Date.now(),
  stored = null,
  dbInstance = db,
  constants = TIDAL_CONSTANTS
} = {}) {
  const safeStored = stored && typeof stored === 'object' ? stored : getStoredTelemetry();
  const storedMeasures = safeStored.measures || {};
  const sinceIso = new Date(nowMs - 110 * 3600000).toISOString();
  const placeholders = TIDAL_INTELLIGENCE_MEASURES.map(() => '?').join(', ');

  let rows = [];
  try {
    rows = dbInstance.prepare(`
      SELECT measure_id, date_time, value
      FROM historical_telemetry
      WHERE measure_id IN (${placeholders})
        AND date_time >= ?
      ORDER BY date_time ASC
    `).all(...TIDAL_INTELLIGENCE_MEASURES, sinceIso);
  } catch (err) {
    console.warn('[Tidal Intelligence Warning] Could not query historical_telemetry:', err.message);
    rows = [];
  }

  const byMeasure = new Map();
  for (const mId of TIDAL_INTELLIGENCE_MEASURES) {
    byMeasure.set(mId, new Map());
  }

  for (const r of rows) {
    const map = byMeasure.get(r.measure_id);
    if (!map) continue;
    const ms = Date.parse(r.date_time);
    const val = typeof r.value === 'number' ? r.value : Number(r.value);
    if (Number.isFinite(ms) && Number.isFinite(val)) {
      map.set(ms, { dateTime: r.date_time, value: val });
    }
  }

  for (const mId of TIDAL_INTELLIGENCE_MEASURES) {
    const map = byMeasure.get(mId);
    const candidates = [storedMeasures[mId]];
    if (mId === '52119-level-stage-i-15_min-mASD' && Array.isArray(STATION_REGISTRY['52119']?.alt_measure_ids)) {
      for (const alt of STATION_REGISTRY['52119'].alt_measure_ids) {
        candidates.push(storedMeasures[alt]);
      }
    }
    for (const liveArr of candidates) {
      if (!Array.isArray(liveArr)) continue;
      for (const item of liveArr) {
        if (!item || typeof item !== 'object') continue;
        const dt = item.dateTime || item.date_time || item.date;
        const ms = dt ? Date.parse(dt) : NaN;
        const val = typeof item.value === 'number' ? item.value : Number(item.value);
        if (Number.isFinite(ms) && Number.isFinite(val)) {
          map.set(ms, { dateTime: dt, value: val });
        }
      }
    }
  }

  const keyParts = [constants ? (constants.v || 'custom') : 'null'];
  const series = {};
  for (const mId of TIDAL_INTELLIGENCE_MEASURES) {
    const map = byMeasure.get(mId);
    const entries = [...map.entries()].sort((a, b) => a[0] - b[0]);
    const latestDt = entries.length > 0 ? entries[entries.length - 1][1].dateTime : 'none';
    keyParts.push(`${mId}:${latestDt}:${entries.length}`);
    series[mId] = entries.map(([, pt]) => pt);
  }

  const key = keyParts.join('|');
  if (
    tidalIntelligenceCache &&
    tidalIntelligenceCache.key === key &&
    nowMs >= tidalIntelligenceCache.nowMs &&
    nowMs < tidalIntelligenceCache.expiresAtMs
  ) {
    return tidalIntelligenceCache.block;
  }

  try {
    const block = buildTidalIntelligence({
      nowMs,
      series,
      constants,
      registry: STATION_REGISTRY
    });
    const validation = validateTidalIntelligence(block);
    if (!validation.valid) {
      console.error('[Contract Violation] tidal_intelligence:', validation.errors.slice(0, 2).join('; '));
      tidalIntelligenceCache = { key, nowMs, expiresAtMs: nowMs + TIDAL_INTELLIGENCE_TTL_MS, block: null };
      return null;
    }
    tidalIntelligenceCache = { key, nowMs, expiresAtMs: nowMs + TIDAL_INTELLIGENCE_TTL_MS, block };
    return block;
  } catch (err) {
    console.error('[Tidal Intelligence Error] Failed to build tidal_intelligence:', err.message);
    tidalIntelligenceCache = { key, nowMs, expiresAtMs: nowMs + TIDAL_INTELLIGENCE_TTL_MS, block: null };
    return null;
  }
}

const WAVE_LAG_STATION_IDS = Object.freeze([
  '52108', '52109', '52162', '52118', '52116', '52119', '52233', '52120', '52153'
]);
const WAVE_LAG_TTL_MS = 60_000;
let waveLagCache = null;

export function resetWaveLagCache() {
  waveLagCache = null;
}

function getWaveLagMeasureIds() {
  const ids = [];
  const seen = new Set();
  for (const stationId of WAVE_LAG_STATION_IDS) {
    const reg = STATION_REGISTRY[stationId];
    if (!reg) continue;
    const candidates = [reg.measure_id, ...(Array.isArray(reg.alt_measure_ids) ? reg.alt_measure_ids : [])];
    for (const mId of candidates) {
      if (mId && !seen.has(mId)) {
        seen.add(mId);
        ids.push(mId);
      }
    }
  }
  return ids;
}

/**
 * Builds and memoizes Issue #94 Observational Upstream Wave-Lag state across both
 * /api/status and /api/topology for strict parity ([RULE-PAR-01]), merging trailing
 * 76h historical_telemetry rows with live stored.measures for 72h Second-Wave lookback.
 */
export function getWaveLagMemoized({
  nowMs = Date.now(),
  stored = null,
  dbInstance = db,
  tidalIntelligence = null,
  catchmentSaturation = null,
  trajectories = null
} = {}) {
  const safeStored = stored && typeof stored === 'object' ? stored : getStoredTelemetry();
  const storedMeasures = safeStored.measures || {};
  const measureIds = getWaveLagMeasureIds();
  const sinceIso = new Date(nowMs - 76 * 3600000).toISOString();

  let rows = [];
  if (measureIds.length > 0) {
    const placeholders = measureIds.map(() => '?').join(', ');
    try {
      rows = dbInstance.prepare(`
        SELECT measure_id, date_time, value
        FROM historical_telemetry
        WHERE measure_id IN (${placeholders})
          AND date_time >= ?
        ORDER BY date_time ASC
      `).all(...measureIds, sinceIso);
    } catch (err) {
      console.warn('[Wave-Lag Warning] Could not query historical_telemetry:', err.message);
      rows = [];
    }
  }

  const byMeasure = new Map();
  for (const mId of measureIds) {
    byMeasure.set(mId, new Map());
  }

  for (const r of rows) {
    const map = byMeasure.get(r.measure_id);
    if (!map) continue;
    const ms = Date.parse(r.date_time);
    const val = typeof r.value === 'number' ? r.value : Number(r.value);
    if (Number.isFinite(ms) && Number.isFinite(val)) {
      map.set(ms, { dateTime: r.date_time, value: val });
    }
  }

  for (const mId of measureIds) {
    const map = byMeasure.get(mId);
    const liveArr = storedMeasures[mId];
    if (!Array.isArray(liveArr)) continue;
    for (const item of liveArr) {
      if (!item || typeof item !== 'object') continue;
      const dt = item.dateTime || item.date_time || item.date;
      const ms = dt ? Date.parse(dt) : NaN;
      const val = typeof item.value === 'number' ? item.value : Number(item.value);
      if (Number.isFinite(ms) && Number.isFinite(val)) {
        map.set(ms, { dateTime: dt, value: val });
      }
    }
  }

  const api30Part = catchmentSaturation && Number.isFinite(Number(catchmentSaturation.api_30_mm))
    ? Number(catchmentSaturation.api_30_mm).toFixed(2)
    : 'null';
  const tidalPart = tidalIntelligence?.generated_at || 'none';
  const keyParts = [`api30:${api30Part}`, `tidal:${tidalPart}`];
  const waveLagMeasures = {};
  for (const mId of measureIds) {
    const entries = [...byMeasure.get(mId).entries()].sort((a, b) => a[0] - b[0]);
    const latestDt = entries.length > 0 ? entries[entries.length - 1][1].dateTime : 'none';
    keyParts.push(`${mId}:${latestDt}:${entries.length}`);
    waveLagMeasures[mId] = entries.map(([, pt]) => pt);
  }

  const key = keyParts.join('|');
  if (
    waveLagCache &&
    waveLagCache.key === key &&
    nowMs >= waveLagCache.nowMs &&
    nowMs < waveLagCache.expiresAtMs
  ) {
    return waveLagCache.block;
  }

  const previousReliefState = waveLagCache
    ? (waveLagCache.key === key ? waveLagCache.prevReliefUsed : waveLagCache.block?.relief_on_the_way || null)
    : null;

  try {
    const block = evaluateWaveLag(waveLagMeasures, {
      nowMs,
      catchmentSaturation,
      tidalIntelligence,
      trajectories,
      previousReliefState
    });
    waveLagCache = {
      key,
      nowMs,
      expiresAtMs: nowMs + WAVE_LAG_TTL_MS,
      prevReliefUsed: previousReliefState,
      block
    };
    return block;
  } catch (err) {
    console.error('[Wave-Lag Error] Failed to evaluate wave_lag:', err.message);
    waveLagCache = {
      key,
      nowMs,
      expiresAtMs: nowMs + WAVE_LAG_TTL_MS,
      prevReliefUsed: previousReliefState,
      block: null
    };
    return null;
  }
}

/**
 * Environment variable trigger helper
 */
export function shouldTriggerBackfill(envVar = process.env.BACKFILL_TELEMETRY || process.env.TRIGGER_BACKFILL) {
  if (!envVar) return false;
  const val = envVar.trim().toLowerCase();
  return val === 'true' || val === '1' || val === 'yes';
}

/**
 * Asynchronous background telemetry backfill worker
 */
export async function syncBackfillTelemetry(dbInstance = db, measures = null, fetchFn = globalThis.fetch, sinceDate = null) {
  if (!sinceDate) {
    const d = new Date(Date.now() - 28 * 24 * 60 * 60 * 1000);
    sinceDate = d.toISOString();
  }

  const targetMeasures = Array.isArray(measures)
    ? measures
    : [...MEASURE_IDS, ...getRainfallMeasureIds()];

  console.log(`[Backfill Worker] Starting 28-day telemetry backfill for ${targetMeasures.length} measures (since ${sinceDate})...`);

  const stmt = dbInstance.prepare(`
    INSERT INTO historical_telemetry (measure_id, date_time, value, delta_15m_m, rate_1h_m_per_hr, rate_3h_m_per_hr)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(measure_id, date_time) DO UPDATE SET
      delta_15m_m = COALESCE(historical_telemetry.delta_15m_m, excluded.delta_15m_m),
      rate_1h_m_per_hr = COALESCE(historical_telemetry.rate_1h_m_per_hr, excluded.rate_1h_m_per_hr),
      rate_3h_m_per_hr = COALESCE(historical_telemetry.rate_3h_m_per_hr, excluded.rate_3h_m_per_hr)
  `);

  const transaction = dbInstance.transaction((readings) => {
    let count = 0;
    for (const r of readings) {
      const cleanVal = sanitizeStageValue(r.value);
      const info = stmt.run(
        r.measure_id,
        r.dateTime,
        cleanVal,
        r.delta_15m_m ?? null,
        r.rate_1h_m_per_hr ?? null,
        r.rate_3h_m_per_hr ?? null
      );
      if (info.changes > 0) count++;
    }
    return count;
  });

  let totalInserted = 0;

  for (const id of targetMeasures) {
    const url = `https://environment.data.gov.uk/flood-monitoring/id/measures/${id}/readings?since=${sinceDate}&_sorted&_limit=10000`;
    try {
      if (isRainfallMeasureId(id)) {
        const rainfallRes = await fetchAndIngestRainfallMeasure(
          dbInstance,
          id,
          url,
          fetchFn,
          '[Backfill Worker Rainfall]'
        );
        totalInserted += rainfallRes.inserted;
        await new Promise(r => setTimeout(r, 100));
        continue;
      }

      const res = await fetchFn(url);
      if (!res.ok) {
        console.warn(`[Backfill Worker Warning] HTTP ${res.status} for measure ${id}`);
        continue;
      }

      const data = await res.json();
      const validation = validateEAIngestPayload(data, id);
      if (!validation.valid) {
        console.warn(`[Backfill Worker Contract Warning] Schema validation failed for ${id}:`, validation.errors.slice(0, 2).join('; '));
        continue;
      }

      if (validation.rejectedCount > 0) {
        console.warn(`[Backfill Worker Sanitizer] Dropped ${validation.rejectedCount} invalid reading(s) for ${id}:`, validation.warnings.slice(0, 2).join('; '));
      }

      if (validation.cleanItems.length > 0) {
        const enrichedItems = computeBatchStageRates(validation.cleanItems);
        const items = enrichedItems.map(item => ({
          measure_id: id,
          dateTime: item.dateTime,
          value: item.value,
          delta_15m_m: item.delta_15m_m ?? null,
          rate_1h_m_per_hr: item.rate_1h_m_per_hr ?? null,
          rate_3h_m_per_hr: item.rate_3h_m_per_hr ?? null
        }));

        const inserted = transaction(items);
        totalInserted += inserted;

        if (items.length > 0) {
          const telemetryStmt = dbInstance.prepare("INSERT OR REPLACE INTO telemetry (measure_id, readings_json, updated_at) VALUES (?, ?, datetime('now'))");
          telemetryStmt.run(id, JSON.stringify(items.slice(0, 2688)));
        }
      }
    } catch (err) {
      console.warn(`[Backfill Worker Error] Partial backfill failure for ${id}:`, err.message);
    }
    await new Promise(r => setTimeout(r, 100));
  }

  console.log(`[Backfill Worker] Telemetry backfill complete. Total new records inserted: ${totalInserted}`);
  return totalInserted;
}

/** Upper bound for any single upstream EA request, so a hung socket can never wedge the sync loop. */
export const EA_FETCH_TIMEOUT_MS = 10_000;
/** Larger allowance for bulk backfill pulls (e.g. 2,688 readings per measure). */
export const EA_BULK_FETCH_TIMEOUT_MS = 30_000;
const EA_BULK_LIMIT_THRESHOLD = DEFAULT_RAINGAUGE_SYNC_LIMIT; // largest routine live pull (192); above that is a bulk backfill

/** Picks the per-request timeout: explicit override, else 30s for bulk limits, else 10s. */
export function resolveEaFetchTimeoutMs(limit, explicitTimeoutMs) {
  if (Number.isFinite(explicitTimeoutMs) && explicitTimeoutMs > 0) return explicitTimeoutMs;
  return limit > EA_BULK_LIMIT_THRESHOLD ? EA_BULK_FETCH_TIMEOUT_MS : EA_FETCH_TIMEOUT_MS;
}

/**
 * Wraps a fetch implementation so every outbound EA request carries an AbortSignal timeout
 * (combined with any caller-supplied signal, whichever fires first). Aborts also cover stalled response bodies.
 */
function withEaTimeout(fetchFn, timeoutMs = EA_FETCH_TIMEOUT_MS) {
  return (url, init = {}) => fetchFn(url, {
    ...init,
    signal: init.signal ? globalThis.AbortSignal.any([init.signal, globalThis.AbortSignal.timeout(timeoutMs)]) : globalThis.AbortSignal.timeout(timeoutMs)
  });
}

export async function syncMeasure(measureId, limit = 96, fetchFn = globalThis.fetch, dbInstance = db) {
  if (isRainfallMeasureId(measureId)) {
    return syncRainfallMeasure(measureId, limit, fetchFn, dbInstance);
  }

  const url = `https://environment.data.gov.uk/flood-monitoring/id/measures/${measureId}/readings?_sorted&_limit=${limit}`;
  try {
    const res = await fetchFn(url);
    if (!res || res.ok === false) {
      console.warn(`[SQLite Ingest Warning] HTTP ${res ? res.status : 'unknown'} for ${measureId}`);
      return null;
    }
    const data = await res.json();
    const validation = validateEAIngestPayload(data, measureId);
    if (!validation.valid) {
      console.warn(`[SQLite Ingest Contract Warning] Invalid payload for ${measureId}:`, validation.errors.slice(0, 2).join('; '));
      return null;
    }

    if (validation.rejectedCount > 0) {
      console.warn(`[SQLite Ingest Sanitizer] Dropped ${validation.rejectedCount} invalid reading(s) for ${measureId}:`, validation.warnings.slice(0, 2).join('; '));
    }

    if (validation.cleanItems.length > 0) {
      const stmt = dbInstance.prepare("INSERT OR REPLACE INTO telemetry (measure_id, readings_json, updated_at) VALUES (?, ?, datetime('now'))");
      stmt.run(measureId, JSON.stringify(validation.cleanItems));

      const enrichedItems = computeBatchStageRates(validation.cleanItems);
      const histStmt = dbInstance.prepare(`
        INSERT INTO historical_telemetry (measure_id, date_time, value, delta_15m_m, rate_1h_m_per_hr, rate_3h_m_per_hr)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(measure_id, date_time) DO UPDATE SET
          delta_15m_m = COALESCE(historical_telemetry.delta_15m_m, excluded.delta_15m_m),
          rate_1h_m_per_hr = COALESCE(historical_telemetry.rate_1h_m_per_hr, excluded.rate_1h_m_per_hr),
          rate_3h_m_per_hr = COALESCE(historical_telemetry.rate_3h_m_per_hr, excluded.rate_3h_m_per_hr)
      `);
      const histTx = dbInstance.transaction((items) => {
        for (const item of items) {
          const cleanVal = sanitizeStageValue(item.value);
          histStmt.run(
            measureId,
            item.dateTime,
            cleanVal,
            item.delta_15m_m ?? null,
            item.rate_1h_m_per_hr ?? null,
            item.rate_3h_m_per_hr ?? null
          );
        }
      });
      histTx(enrichedItems);

      return validation.cleanItems;
    }
  } catch (err) {
    console.warn(`[SQLite Ingest Warning] Failed to sync ${measureId}:`, err.message);
  }
  return null;
}

let isSyncRunning = false;
let consecutiveFullPollFailures = 0;
const INCOMPLETE_SYNC_COOLDOWN_MS = 5 * 60 * 1000;
let lastIncompleteSyncAttemptMs = 0;

export function resetIncompleteSyncCooldown() {
  lastIncompleteSyncAttemptMs = 0;
}

export async function syncAllTelemetry(overrideLimit = null, fetchFn = globalThis.fetch, dbInstance = db, options = {}) {
  if (isSyncRunning) {
    console.log('[SQLite Ingest] Sync already in progress, skipping concurrent run.');
    return;
  }
  isSyncRunning = true;
  try {
    const isBackfill = shouldTriggerBackfill();
    const limit = overrideLimit || (isBackfill ? 2688 : 96);
    const rainfallMeasureIds = getRainfallMeasureIds();
    const rainfallLimit = overrideLimit || (isBackfill ? 2688 : DEFAULT_RAINGAUGE_SYNC_LIMIT);
    const guardedFetch = withEaTimeout(fetchFn, resolveEaFetchTimeoutMs(Math.max(limit, rainfallLimit), options.timeoutMs));
    const stageResults = await Promise.all([
      ...MEASURE_IDS.map(id => syncMeasure(id, limit, guardedFetch, dbInstance)),
      ...rainfallMeasureIds.map(id => syncMeasure(id, rainfallLimit, guardedFetch, dbInstance))
    ]);

    const stageSuccessCount = stageResults.slice(0, MEASURE_IDS.length).filter(Boolean).length;
    if (stageSuccessCount === 0 && MEASURE_IDS.length > 0) {
      consecutiveFullPollFailures += 1;
    } else {
      consecutiveFullPollFailures = 0;
    }

    // Process EA Flood Alerts & Warnings first (Issue #39) so road passability
    // event transitions immediately reflect freshly raised or cleared EA Flood Warnings.
    try {
      await pollAndProcessEAWarnings(dbInstance, guardedFetch);
    } catch (warnErr) {
      console.warn('[EA Warning Manager Warning] Failed to sync warnings:', warnErr.message);
    }

    // Process canonical telemetry events & correlate camera keyframes (Issue #23)
    const stored = getStoredTelemetry(dbInstance);
    try {
      const eaWarningStates = getActiveEAWarningStatesMap(dbInstance);
      const decisions = processTelemetryEvents(dbInstance, stored, { eaWarnings: eaWarningStates });
      if (cameraBufferWorker) {
        await correlateEventDecisions(dbInstance, decisions, {
          bufferWorker: cameraBufferWorker,
          archiveStore: tigrisArchiveStore
        });
        await backfillPendingEventSequences(dbInstance, {
          bufferWorker: cameraBufferWorker,
          archiveStore: tigrisArchiveStore
        });
      }
    } catch (evtErr) {
      console.warn('[Event Manager Warning] Failed to process telemetry events:', evtErr.message);
    }

    // Evaluate debounced causal episodes & append-only changelog ledger (Milestone 13 — #100)
    try {
      const nowMs = Date.now();
      const tidalIntelligence = getTidalIntelligenceMemoized({ nowMs, stored });
      const catchmentSaturation = getCatchmentSaturationSnapshot(dbInstance, { nowMs, measures: stored.measures });
      const trajectorySummary = computeAllStationTrajectories(stored.measures, { nowMs });
      const waveLag = getWaveLagMemoized({
        nowMs,
        stored,
        dbInstance,
        tidalIntelligence,
        catchmentSaturation,
        trajectories: trajectorySummary.stations
      });
      const precursors = evaluateHydrographPrecursors(stored.measures, { nowMs });
      const soilContext = getSoilAndGroundwaterContext(dbInstance, { nowMs });
      const latestEaMs = stored.latest_ea_reading_at ? Date.parse(stored.latest_ea_reading_at) : NaN;
      const latestReadingAgeMinutes = Number.isFinite(latestEaMs)
        ? Math.max(0, (nowMs - latestEaMs) / 60000)
        : null;

      evaluateCausalEpisodes(dbInstance, {
        nowMs,
        measures: stored.measures,
        precursors,
        waveLag,
        tidalIntelligence,
        catchmentSaturation,
        soilContext,
        opsHealth: {
          consecutiveFullPollFailures,
          latestReadingAgeMinutes
        }
      });
    } catch (epErr) {
      console.warn('[Causal Episodes Warning] Failed to evaluate causal episodes:', epErr.message);
    }
  } finally {
    isSyncRunning = false;
  }
}

function getStoredTelemetry(dbInstance = db) {
  const rows = dbInstance.prepare('SELECT measure_id, readings_json, updated_at FROM telemetry').all();
  const measures = {};
  const measures_summary = {};
  let latestDbUpdate = null;
  let latestEaReadingAt = null;

  for (const r of rows) {
    try {
      const readings = JSON.parse(r.readings_json);
      measures[r.measure_id] = readings;
      if (!latestDbUpdate || r.updated_at > latestDbUpdate) {
        latestDbUpdate = r.updated_at;
      }
      if (readings && readings.length > 0 && readings[0].dateTime) {
        const itemTime = readings[0].dateTime;
        measures_summary[r.measure_id] = itemTime;
        if (!latestEaReadingAt || new Date(itemTime) > new Date(latestEaReadingAt)) {
          latestEaReadingAt = itemTime;
        }
      }
    } catch (e) {
      console.warn("JSON parse error for measure:", r.measure_id);
    }
  }
  return { 
    measures, 
    db_synced_at: latestDbUpdate,
    latest_ea_reading_at: latestEaReadingAt,
    measures_summary
  };
}

/**
 * Computes multi-day consecutive flatline duration (hours) from `historical_telemetry`
 * for any station whose 24h reading buffer is static (variance < 0.002m), so callers
 * evaluating 24h slices can distinguish short-term quiet ponding (<= 72h) from
 * multi-day/multi-month frozen sensors (e.g. 52234 stuck for 115+ days) [Issue #126].
 */
function computeStationFlatlineHours(measures, dbInstance = db) {
  const flatlineHoursByStation = {};
  if (!measures || typeof measures !== 'object' || !dbInstance) return flatlineHoursByStation;

  let lastDiffStmt;
  let earliestStmt;
  try {
    lastDiffStmt = dbInstance.prepare(
      'SELECT date_time FROM historical_telemetry WHERE measure_id = ? AND value IS NOT NULL AND ABS(value - ?) >= 0.002 ORDER BY date_time DESC LIMIT 1'
    );
    earliestStmt = dbInstance.prepare(
      'SELECT MIN(date_time) AS earliest_time FROM historical_telemetry WHERE measure_id = ? AND value IS NOT NULL'
    );
  } catch (_) {
    return flatlineHoursByStation;
  }

  for (const [stationId, reg] of Object.entries(STATION_REGISTRY)) {
    const measureId = reg?.measure_id;
    if (!measureId) continue;
    const readings = measures[measureId];
    if (!Array.isArray(readings) || readings.length < 48) continue;

    const latest = readings[0];
    const latestVal = (latest && latest.value !== null && latest.value !== undefined && latest.value !== '' && Number.isFinite(Number(latest.value)))
      ? Number(latest.value)
      : null;
    const latestTs = latest && (latest.dateTime || latest.date_time || latest.timestamp);
    if (latestVal === null || !latestTs) continue;
    const latestMs = new Date(latestTs).getTime();
    if (!Number.isFinite(latestMs)) continue;

    // Only hit historical_telemetry when the entire recent buffer (>= 48 readings) is flatlined
    let allFlat = true;
    for (let i = 1; i < readings.length; i++) {
      const rv = readings[i]?.value;
      const v = (rv !== null && rv !== undefined && rv !== '' && Number.isFinite(Number(rv)))
        ? Number(rv)
        : null;
      if (v === null || Math.abs(v - latestVal) >= 0.002) {
        allFlat = false;
        break;
      }
    }
    if (!allFlat) continue;

    try {
      const lastDiff = lastDiffStmt.get(measureId, latestVal);
      const anchorTs = lastDiff?.date_time || earliestStmt.get(measureId)?.earliest_time || null;
      if (!anchorTs) continue;
      const anchorMs = new Date(anchorTs).getTime();
      if (!Number.isFinite(anchorMs) || latestMs <= anchorMs) continue;
      const hours = Number(((latestMs - anchorMs) / (1000 * 60 * 60)).toFixed(1));
      if (hours > 24) {
        flatlineHoursByStation[stationId] = hours;
      }
    } catch (_) {
      // Ignore transient DB query errors; evaluateStationFreshness falls back to 24h buffer
    }
  }
  return flatlineHoursByStation;
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

const cameraBufferDir = process.env.CAMERA_BUFFER_DIR || path.join(path.dirname(DB_PATH), 'camera_buffer');
const cameraBufferWorker = new CameraBufferWorker({
  baseDir: cameraBufferDir
});
export const tigrisArchiveStore = new TigrisArchiveStore();

if (isMainModule) {
  cameraBufferWorker.start();

  syncAllTelemetry();
  const syncTimer = setInterval(syncAllTelemetry, 15 * 60 * 1000); // 15-minute sync loop
  if (syncTimer && syncTimer.unref) syncTimer.unref();

  const warningSyncTimer = setInterval(() => {
    pollAndProcessEAWarnings(db).then((result) => {
      if (result && (result.processed > 0 || result.cleared > 0)) {
        try {
          const stored = getStoredTelemetry(db);
          const eaWarningStates = getActiveEAWarningStatesMap(db);
          processTelemetryEvents(db, stored, { eaWarnings: eaWarningStates });
        } catch (evtErr) {
          console.warn('[Event Manager Warning] Failed to re-evaluate road events after EA warning update:', evtErr.message);
        }
      }
    }).catch(err => {
      console.warn('[EA Warning Poller Warning]', err.message);
    });
  }, 10 * 60 * 1000); // 10-minute warning sync loop
  if (warningSyncTimer && warningSyncTimer.unref) warningSyncTimer.unref();

  // Fault-isolated Met Office 1 km composite radar ingestion worker (CC BY-SA 4.0, 15-min UTC cadence)
  pollLatestMetOfficeRadar(db).catch(err => {
    console.warn('[Radar Poller Warning]', err.message);
  });
  const radarSyncTimer = setInterval(() => {
    pollLatestMetOfficeRadar(db).catch(err => {
      console.warn('[Radar Poller Warning]', err.message);
    });
  }, 15 * 60 * 1000);
  if (radarSyncTimer && radarSyncTimer.unref) radarSyncTimer.unref();

  // Fault-isolated non-blocking daily UKCEH COSMOS-UK & EA Dorset borehole context sync (Issue #96)
  setImmediate(() => {
    syncCosmosAndBoreholes(db).catch(err => {
      console.warn('[COSMOS/Borehole Sync Warning]', err.message);
    });
  });
  const cosmosBoreholeTimer = setInterval(() => {
    syncCosmosAndBoreholes(db).catch(err => {
      console.warn('[COSMOS/Borehole Sync Warning]', err.message);
    });
  }, DEFAULT_BOREHOLE_POLL_INTERVAL_MS);
  if (cosmosBoreholeTimer && cosmosBoreholeTimer.unref) cosmosBoreholeTimer.unref();

  if (shouldTriggerBackfill()) {
    console.log('[SQLite Ingest] BACKFILL_TELEMETRY flag active. Triggering non-blocking background worker...');
    setImmediate(() => {
      syncBackfillTelemetry().catch(err => {
        console.error('[Backfill Worker Exception]', err);
      });
    });
  }
}

const CATCHMENTS_DIR = path.join(PUBLIC_DIR, 'js', 'config', 'catchments');
const TOPOLOGY_NETWORK_PATH = path.join(PUBLIC_DIR, 'js', 'config', 'topology_network.json');

export function getTopologyNetworkConfig() {
  try {
    if (fs.existsSync(TOPOLOGY_NETWORK_PATH)) {
      return JSON.parse(fs.readFileSync(TOPOLOGY_NETWORK_PATH, 'utf8'));
    }
  } catch (err) {
    console.warn('[Server Warning] Could not read topology_network.json, using default config:', err.message);
  }
  return TOPOLOGY_NETWORK_CONFIG;
}

const topologyNetworkConfig = getTopologyNetworkConfig();

export function getAvailableCatchments() {
  try {
    const indexPath = path.join(PUBLIC_DIR, 'js', 'config', 'catchments.json');
    if (fs.existsSync(indexPath)) {
      const data = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      if (data && Array.isArray(data.catchments)) {
        return data.catchments;
      }
    }
  } catch (err) {
    console.warn('[Server Warning] Could not read catchments.json:', err.message);
  }
  return [
    { id: 'somerset', name: 'Somerset Levels & Moors', region: 'South West', path: '/somerset', configFile: 'somerset.json' }
  ];
}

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

// Simple In-Memory Rate Limiting (SEC-04)
const requestCounts = new Map();

// Periodically purge stale IP records every 5 minutes to prevent memory leaks
setInterval(() => {
  const now = Date.now();
  const windowMs = 60 * 1000;
  for (const [ip, record] of requestCounts.entries()) {
    if (now - record.startTime > windowMs) {
      requestCounts.delete(ip);
    }
  }
}, 5 * 60 * 1000).unref();

function checkRateLimit(req, res) {
  const ip = req.socket.remoteAddress || '127.0.0.1';
  const now = Date.now();
  const windowMs = 60 * 1000;
  const maxReqs = 60;

  let record = requestCounts.get(ip);
  if (!record || now - record.startTime > windowMs) {
    if (requestCounts.size > 10000) {
      requestCounts.clear(); // Emergency safeguard against unbounded memory ballooning
    }
    record = { startTime: now, count: 1 };
    requestCounts.set(ip, record);
  } else {
    record.count++;
  }

  if (record.count > maxReqs) {
    res.writeHead(429, {
      'Content-Type': 'application/json',
      'Retry-After': '60'
    });
    res.end(JSON.stringify({ status: "error", message: "Rate limit exceeded. Maximum 60 requests per minute." }));
    return false;
  }
  return true;
}

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self' https://environment.data.gov.uk; img-src 'self' data: https://environment.data.gov.uk; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline';");
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-goog-api-key');
}

const CATCHMENT_TO_RAIN_ZONES = Object.freeze({
  tone: Object.freeze(['tone_upland', 'moors_lowland']),
  parrett: Object.freeze(['parrett_upland', 'moors_lowland']),
  yeo_isle: Object.freeze(['parrett_upland', 'isle_upland']),
  sowy_ksd: Object.freeze(['moors_lowland', 'parrett_upland']),
  estuary: Object.freeze(['moors_lowland'])
});

const CANONICAL_EVENT_CLASS_SET = new Set([
  'context',
  'precursor',
  'asset_state',
  'ea_warning',
  'ops_health'
]);

const STRUCTURAL_UPSTREAM_LINKS = Object.freeze({
  '52127': Object.freeze(['52118']),
  '52159': Object.freeze(['52158']),
  '52163': Object.freeze(['E9094', '52124']),
  '52152': Object.freeze(['52120']),
  '52234': Object.freeze(['52233']),
  E9094: Object.freeze(['E9531', '52157']),
  E9531: Object.freeze(['52157']),
  '52157': Object.freeze(['52234', '52233']),
  '52124': Object.freeze(['52159', '52158', '52127', '52118', '52233', '52153', '52120'])
});

const DUNBALL_LEADING_STATION_SET = new Set(['52163', 'E9094', 'E9531', '52157', '52159', '52127']);

function resolveCanonicalAssetType(assetId, fallbackType = null) {
  if (assetId && Object.hasOwn(ASSET_DEFINITIONS, assetId)) {
    return ASSET_DEFINITIONS[assetId].asset_type || fallbackType || null;
  }
  return fallbackType || null;
}

function buildWindowedEventsPayload(dbInstance, stored, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const rawWindow = String(options.window || 'all').trim().toLowerCase();
  const windowKey = (rawWindow === '24h' || rawWindow === '7d' || rawWindow === 'all') ? rawWindow : 'all';
  const windowStartMs = windowKey === '24h'
    ? nowMs - 24 * 3600000
    : (windowKey === '7d' ? nowMs - 7 * 24 * 3600000 : null);
  const windowStartIso = windowStartMs !== null ? new Date(windowStartMs).toISOString() : null;
  const windowEndIso = new Date(nowMs).toISOString();

  const rawPatch = options.patch ? String(options.patch).trim() : null;
  const patchId = (rawPatch && rawPatch !== 'all' && Object.hasOwn(PATCH_PROFILES, rawPatch)) ? rawPatch : null;
  const patchProfile = patchId ? PATCH_PROFILES[patchId] : null;

  const rawCatchment = options.catchment ? String(options.catchment).trim().toLowerCase() : null;
  const catchmentParam = (!patchProfile && rawCatchment && CANONICAL_CATCHMENT_IDS.includes(rawCatchment))
    ? rawCatchment
    : null;

  const rawEventClass = options.event_class ? String(options.event_class).trim().toLowerCase() : '';
  const parsedClasses = rawEventClass
    ? rawEventClass.split(',').map(s => s.trim()).filter(s => CANONICAL_EVENT_CLASS_SET.has(s))
    : [];
  const eventClassSet = parsedClasses.length > 0 ? new Set(parsedClasses) : null;

  const minSeverity = options.min_severity !== undefined && options.min_severity !== null && options.min_severity !== ''
    ? Math.min(4, Math.max(1, parseInt(options.min_severity, 10) || 1))
    : 1;

  const statusParam = options.status ? String(options.status).trim().toUpperCase() : null;
  const assetIdParam = options.asset_id ? String(options.asset_id).trim().toLowerCase() : null;
  const categoryParam = options.category ? String(options.category).trim().toLowerCase() : 'all';
  const parsedLimit = Math.min(100, Math.max(1, parseInt(options.limit, 10) || 25));

  const matchesScope = (item) => {
    if (!item) return false;
    if (patchProfile) {
      const aId = item.asset_id || item.target_area_notation || null;
      const stId = item.station_id || null;
      const epKey = item.episode_key || '';
      const inAssets = Boolean(aId && patchProfile.asset_ids.includes(aId));
      const inStations = Boolean(stId && patchProfile.station_ids.includes(stId));
      const inEa = item.event_class === 'ea_warning' && Boolean(aId && patchProfile.ea_target_areas.includes(aId));
      const inBurst = patchProfile.driving_rainfall_zones.some(
        z => epKey === `burst:${z}` || epKey === `context:api30:${z}`
      );
      if (!inAssets && !inStations && !inEa && !inBurst) return false;
    } else if (catchmentParam) {
      if (item.event_class === 'ea_warning') {
        const notation = item.asset_id || item.target_area_notation;
        if (!notation || !resolveTargetAreaCatchmentIds(notation).includes(catchmentParam)) return false;
      } else if (item.catchment_id !== catchmentParam) {
        return false;
      }
    }
    if (assetIdParam && String(item.asset_id || '').toLowerCase() !== assetIdParam) {
      return false;
    }
    if (eventClassSet && !eventClassSet.has(item.event_class)) {
      return false;
    }
    if (typeof item.normalized_severity === 'number' && item.normalized_severity < minSeverity) {
      return false;
    }
    if (categoryParam === 'ea' && item.event_class !== 'ea_warning') {
      return false;
    }
    if (categoryParam === 'physical' && item.event_class !== 'asset_state' && item.event_class !== 'precursor') {
      return false;
    }
    return true;
  };

  let allTelemetryEvents = [];
  let eaWarningsAll = [];
  let changedRows = [];
  let activeEpisodeRows = [];
  let closedEpisodeRows = [];
  const episodeMaxSevMap = new Map();
  const latestTransitionByInstance = new Map();
  const steppedUpInstances = new Set();
  let opsHealthDegraded = false;

  const hasChangelog = Boolean(dbInstance && hasCausalChangelogTables(dbInstance));

  if (dbInstance && typeof dbInstance.prepare === 'function') {
    try {
      allTelemetryEvents = getTelemetryEvents(dbInstance, {
        status: statusParam,
        asset_id: assetIdParam,
        limit: 200,
        nowMs
      }) || [];
    } catch {
      allTelemetryEvents = [];
    }

    try {
      eaWarningsAll = (!assetIdParam)
        ? (getEAWarnings(dbInstance, { status: statusParam || 'ALL', limit: 100 }) || [])
        : [];
    } catch {
      eaWarningsAll = [];
    }

    if (hasChangelog) {
      try {
        const opsRow = dbInstance.prepare(
          "SELECT is_active FROM causal_episode_state WHERE episode_key = 'ops:ea_ingest'"
        ).get();
        opsHealthDegraded = Boolean(opsRow && opsRow.is_active === 1);

        changedRows = windowStartIso
          ? dbInstance.prepare(`
              SELECT * FROM causal_changelog_events
              WHERE occurred_at >= ? AND occurred_at <= ?
              ORDER BY occurred_at DESC
            `).all(windowStartIso, windowEndIso)
          : dbInstance.prepare(`
              SELECT * FROM causal_changelog_events
              ORDER BY occurred_at DESC
              LIMIT 200
            `).all();

        for (const r of changedRows) {
          const prev = latestTransitionByInstance.get(r.episode_instance_key);
          if (!prev || r.occurred_at > prev.occurred_at) {
            latestTransitionByInstance.set(r.episode_instance_key, r);
          }
          if (r.transition_type === 'ESCALATE' || r.transition_type === 'CREST' || r.transition_type === 'EPISODE_PEAK') {
            steppedUpInstances.add(r.episode_instance_key);
          }
        }

        activeEpisodeRows = dbInstance.prepare(`
          SELECT * FROM causal_episode_state
          WHERE is_active = 1 AND event_class IN ('precursor', 'context', 'ops_health')
          ORDER BY last_transition_at DESC
        `).all();

        closedEpisodeRows = windowStartIso
          ? dbInstance.prepare(`
              SELECT * FROM causal_changelog_events
              WHERE event_class IN ('precursor', 'context', 'ops_health')
                AND (
                  transition_type = 'EPISODE_END'
                  OR (transition_type = 'HEALTH_CHANGE' AND to_state = 'HEALTHY')
                )
                AND occurred_at >= ? AND occurred_at <= ?
              ORDER BY occurred_at DESC
            `).all(windowStartIso, windowEndIso)
          : dbInstance.prepare(`
              SELECT * FROM causal_changelog_events
              WHERE event_class IN ('precursor', 'context', 'ops_health')
                AND (
                  transition_type = 'EPISODE_END'
                  OR (transition_type = 'HEALTH_CHANGE' AND to_state = 'HEALTHY')
                )
              ORDER BY occurred_at DESC
              LIMIT 200
            `).all();

        if (closedEpisodeRows.length > 0) {
          const instKeys = Array.from(new Set(closedEpisodeRows.map(r => r.episode_instance_key)));
          const placeholders = instKeys.map(() => '?').join(',');
          const sevRows = dbInstance.prepare(`
            SELECT episode_instance_key, MAX(normalized_severity) AS peak_sev
            FROM causal_changelog_events
            WHERE episode_instance_key IN (${placeholders})
            GROUP BY episode_instance_key
          `).all(...instKeys);
          for (const sr of sevRows) {
            episodeMaxSevMap.set(sr.episode_instance_key, Number(sr.peak_sev) || 1);
          }
        }
      } catch {
        changedRows = [];
        activeEpisodeRows = [];
        closedEpisodeRows = [];
      }
    }
  }

  const normalizedEvents = allTelemetryEvents.map(ev => {
    const def = ASSET_DEFINITIONS[ev.asset_id] || null;
    const catchmentId = ev.catchment_id || def?.catchment_id || resolveStationCatchmentId(ev.asset_id) || 'somerset';
    return {
      ...ev,
      catchment_id: catchmentId,
      asset_type: resolveCanonicalAssetType(ev.asset_id, ev.asset_type)
    };
  });

  const scopedLegacyEvents = normalizedEvents
    .filter(ev => {
      if (!patchProfile && !catchmentParam) return true;
      const stId = ASSET_DEFINITIONS[ev.asset_id]?.primary_station
        || ASSET_DEFINITIONS[ev.asset_id]?.station_id
        || ASSET_DEFINITIONS[ev.asset_id]?.upstream_station
        || ASSET_DEFINITIONS[ev.asset_id]?.sea_station
        || null;
      if (patchProfile) {
        return patchProfile.asset_ids.includes(ev.asset_id) || (stId && patchProfile.station_ids.includes(stId));
      }
      return ev.catchment_id === catchmentParam;
    })
    .slice(0, parsedLimit);

  const stillActiveCarryover = [];
  const openedInWindow = [];
  const closedInWindow = [];
  const seenPartitionKeys = new Set();

  const pushPartitioned = (item) => {
    if (!item || !item.partition_key || seenPartitionKeys.has(item.partition_key)) return;
    if (!matchesScope(item)) return;
    seenPartitionKeys.add(item.partition_key);
    if (item.status === 'CLOSED') {
      closedInWindow.push(item);
      return;
    }
    const startedMs = Date.parse(item.started_at);
    if (windowStartMs !== null && Number.isFinite(startedMs) && startedMs < windowStartMs) {
      stillActiveCarryover.push(item);
    } else {
      openedInWindow.push(item);
    }
  };

  // 1. Canonical telemetry_events -> partition
  for (const ev of normalizedEvents) {
    const def = ASSET_DEFINITIONS[ev.asset_id] || null;
    const stationId = def?.primary_station || def?.station_id || def?.upstream_station || def?.sea_station || null;
    const startedAt = toUtcIso(ev.start_time) || ev.start_time;
    const endedAt = ev.status === 'CLOSED' ? (toUtcIso(ev.end_time) || ev.end_time || startedAt) : null;
    if (ev.status === 'CLOSED' && windowStartMs !== null) {
      const endMs = Date.parse(endedAt || '');
      if (!Number.isFinite(endMs) || endMs < windowStartMs || endMs > nowMs) continue;
    }
    const instanceKey = `asset:${ev.asset_id}:${ev.id}`;
    const latestStep = latestTransitionByInstance.get(instanceKey) || null;
    const occurredAt = ev.status === 'CLOSED'
      ? endedAt
      : (latestStep ? toUtcIso(latestStep.occurred_at) : startedAt);

    pushPartitioned({
      partition_key: instanceKey,
      event_class: 'asset_state',
      catchment_id: ev.catchment_id,
      asset_id: ev.asset_id,
      station_id: stationId,
      asset_type: ev.asset_type,
      normalized_severity: Math.min(4, Math.max(1, Number(ev.severity_tier) || 1)),
      status: ev.status,
      current_state: latestStep?.to_state || ev.to_state,
      to_state: latestStep?.to_state || ev.to_state,
      started_at: startedAt,
      occurred_at: occurredAt || startedAt,
      ended_at: endedAt,
      duration_seconds: ev.duration_seconds ?? null,
      duration_formatted: ev.duration_formatted ?? null,
      summary_text: latestStep?.summary_text || ev.narrative || `${def?.name || ev.asset_id} -> ${ev.to_state}`,
      episode_key: `asset:${ev.asset_id}`,
      episode_instance_key: instanceKey,
      transition_type: latestStep?.transition_type || (ev.status === 'CLOSED' ? 'CLOSE' : 'OPEN'),
      stepped_up_in_window: ev.status === 'ACTIVE' && steppedUpInstances.has(instanceKey),
      is_relative_datum: Boolean(ev.is_relative_datum),
      stage_mAOD: ev.peak_stage_mAOD ?? ev.trigger_stage_mAOD ?? null,
      stage_local_m: ev.peak_stage_local_m ?? ev.trigger_stage_local_m ?? null,
      stage_unit: ev.stage_unit ?? null
    });
  }

  // 2. EA warning events -> partition
  for (const w of eaWarningsAll) {
    const startedAt = toUtcIso(w.time_raised) || w.time_raised;
    const endedAt = w.status === 'CLOSED' ? (toUtcIso(w.time_cleared) || w.time_cleared || startedAt) : null;
    if (w.status === 'CLOSED' && windowStartMs !== null) {
      const endMs = Date.parse(endedAt || '');
      if (!Number.isFinite(endMs) || endMs < windowStartMs || endMs > nowMs) continue;
    }
    const instanceKey = `ea:${w.target_area_notation}:${w.id}`;
    const latestStep = latestTransitionByInstance.get(instanceKey) || null;
    const catchmentId = resolveTargetAreaCatchmentIds(w.target_area_notation)[0] || 'somerset';
    const stationId = EA_FLOOD_AREA_CATALOG[w.target_area_notation]?.primary_gauges?.[0] || null;
    const occurredAt = w.status === 'CLOSED'
      ? endedAt
      : (latestStep ? toUtcIso(latestStep.occurred_at) : (toUtcIso(w.time_severity_changed || w.time_message_changed || w.time_raised) || startedAt));

    pushPartitioned({
      partition_key: instanceKey,
      event_class: 'ea_warning',
      catchment_id: catchmentId,
      asset_id: w.target_area_notation,
      station_id: stationId,
      asset_type: null,
      normalized_severity: mapEASeverityToNormalized(w.severity_level),
      status: w.status,
      current_state: w.severity_label,
      to_state: w.severity_label,
      started_at: startedAt,
      occurred_at: occurredAt || startedAt,
      ended_at: endedAt,
      duration_seconds: w.duration_seconds ?? null,
      duration_formatted: w.duration_formatted && w.duration_formatted !== '—' ? w.duration_formatted : null,
      summary_text: latestStep?.summary_text || `EA ${w.severity_label} — ${w.area_name} [${w.target_area_notation}]`,
      episode_key: `ea:${w.target_area_notation}`,
      episode_instance_key: instanceKey,
      transition_type: latestStep?.transition_type || (w.status === 'CLOSED' ? 'CLEARED' : 'RAISED'),
      stepped_up_in_window: w.status === 'ACTIVE' && steppedUpInstances.has(instanceKey),
      target_area_notation: w.target_area_notation,
      area_name: w.area_name,
      severity_level: w.severity_level,
      severity_label: w.severity_label,
      is_monitored_catchment: w.is_monitored_catchment,
      monitoring_note: w.monitoring_note
    });
  }

  // 3. Causal episode state (active precursors, bursts, wavelag, context, ops_health)
  const activeEpisodeKeys = new Set();
  const activeInstanceKeys = new Set();
  for (const ep of activeEpisodeRows) {
    const startedAt = toUtcIso(ep.started_at || ep.last_transition_at);
    const occurredAt = toUtcIso(ep.last_transition_at || ep.started_at);
    if (!startedAt) continue;
    const instanceKey = ep.active_instance_key || `${ep.episode_key}:${startedAt}`;
    activeEpisodeKeys.add(ep.episode_key);
    activeInstanceKeys.add(instanceKey);
    const latestStep = latestTransitionByInstance.get(instanceKey) || null;
    if (statusParam === 'CLOSED') continue;

    const durSec = Math.max(0, Math.floor((nowMs - Date.parse(startedAt)) / 1000));
    const fallbackSummary = (() => {
      if (ep.episode_key?.startsWith('context:cosmos:')) {
        const siteCode = ep.asset_id || ep.station_id || 'COSMOS-UK';
        const stateHuman = ep.current_state === 'WET_SOIL' ? 'Wet Soil' : (ep.current_state || 'Active');
        return `Soil moisture at ${siteCode}: ${stateHuman} (UKCEH COSMOS-UK, OGL v3.0; last 10 days unchecked)`;
      }
      return `${ep.asset_id || ep.station_id || ep.catchment_id || 'Telemetry'} — ${ep.current_state || 'ACTIVE'}`;
    })();
    pushPartitioned({
      partition_key: instanceKey,
      event_class: ep.event_class,
      catchment_id: ep.catchment_id || 'somerset',
      asset_id: ep.asset_id ?? null,
      station_id: ep.station_id ?? null,
      asset_type: resolveCanonicalAssetType(ep.asset_id, null),
      normalized_severity: Math.min(4, Math.max(1, Number(ep.normalized_severity) || 1)),
      status: 'ACTIVE',
      current_state: ep.current_state ?? null,
      to_state: ep.current_state ?? null,
      started_at: startedAt,
      occurred_at: occurredAt || startedAt,
      ended_at: null,
      duration_seconds: durSec,
      duration_formatted: formatTimeSpan(durSec),
      summary_text: latestStep?.summary_text || fallbackSummary,
      episode_key: ep.episode_key,
      episode_instance_key: instanceKey,
      transition_type: latestStep?.transition_type || 'EPISODE_START',
      stepped_up_in_window: steppedUpInstances.has(instanceKey)
    });
  }

  // 4. Closed causal episodes inside window
  if (statusParam !== 'ACTIVE') {
    for (const row of closedEpisodeRows) {
      if (activeInstanceKeys.has(row.episode_instance_key)) continue;
      const startedAt = toUtcIso(row.started_at || row.occurred_at);
      const endedAt = toUtcIso(row.occurred_at);
      if (!startedAt || !endedAt) continue;
      const durSec = Math.max(0, Math.floor((Date.parse(endedAt) - Date.parse(startedAt)) / 1000));
      const peakSev = episodeMaxSevMap.get(row.episode_instance_key) ?? row.normalized_severity ?? 1;

      pushPartitioned({
        partition_key: row.episode_instance_key,
        event_class: row.event_class,
        catchment_id: row.catchment_id || 'somerset',
        asset_id: row.asset_id ?? null,
        station_id: row.station_id ?? null,
        asset_type: resolveCanonicalAssetType(row.asset_id, null),
        normalized_severity: Math.min(4, Math.max(1, Number(peakSev) || 1)),
        status: 'CLOSED',
        current_state: row.to_state ?? null,
        to_state: row.to_state ?? null,
        started_at: startedAt,
        occurred_at: endedAt,
        ended_at: endedAt,
        duration_seconds: durSec,
        duration_formatted: formatTimeSpan(durSec),
        summary_text: row.summary_text,
        episode_key: row.episode_key,
        episode_instance_key: row.episode_instance_key,
        transition_type: row.transition_type,
        stepped_up_in_window: false
      });
    }
  }

  // 5. Fallback live hydrograph precursors not yet persisted into causal_episode_state
  const livePrecursors = statusParam !== 'CLOSED'
    ? evaluateHydrographPrecursors(stored?.measures || {}, { nowMs })
    : [];
  for (const p of livePrecursors) {
    const epKey = `precursor:${p.station_id}`;
    if (activeEpisodeKeys.has(epKey)) continue;
    const startedAt = toUtcIso(p.timestamp) || windowEndIso;
    const catchmentId = resolveStationCatchmentId(p.station_id) || 'somerset';
    pushPartitioned({
      partition_key: `${epKey}:${startedAt}`,
      event_class: 'precursor',
      catchment_id: catchmentId,
      asset_id: p.station_id,
      station_id: p.station_id,
      asset_type: resolveCanonicalAssetType(p.station_id, null),
      normalized_severity: 2,
      status: 'ACTIVE',
      current_state: p.trigger_mode || 'RAPID_PRE_ALERT_SURGE',
      to_state: p.trigger_mode || 'RAPID_PRE_ALERT_SURGE',
      started_at: startedAt,
      occurred_at: startedAt,
      ended_at: null,
      duration_seconds: 0,
      duration_formatted: '0h 0m',
      summary_text: `${p.station_name || p.station_id} (${p.station_id}) pre-alert surge: ${Number(p.stage_mAOD).toFixed(2)} mAOD`,
      episode_key: epKey,
      episode_instance_key: `${epKey}:${startedAt}`,
      transition_type: 'EPISODE_START',
      stepped_up_in_window: false
    });
  }

  // Canonical chronological sorting (NEVER sort by SQLite id or created_at)
  const sortDescBy = (fieldA, fieldB) => (a, b) => {
    const tb = Date.parse(b[fieldA] || b[fieldB] || '') || 0;
    const ta = Date.parse(a[fieldA] || a[fieldB] || '') || 0;
    return tb - ta;
  };
  stillActiveCarryover.sort(sortDescBy('occurred_at', 'started_at'));
  openedInWindow.sort(sortDescBy('started_at', 'occurred_at'));
  closedInWindow.sort(sortDescBy('ended_at', 'occurred_at'));

  const changedInWindow = changedRows
    .map(r => ({
      id: r.id,
      occurred_at: toUtcIso(r.occurred_at) || r.occurred_at,
      started_at: toUtcIso(r.started_at) || r.occurred_at,
      catchment_id: r.catchment_id,
      station_id: r.station_id ?? null,
      asset_id: r.asset_id ?? null,
      asset_type: resolveCanonicalAssetType(r.asset_id, null),
      event_class: r.event_class,
      normalized_severity: Number(r.normalized_severity) || 1,
      transition_type: r.transition_type,
      episode_key: r.episode_key,
      episode_instance_key: r.episode_instance_key,
      from_state: r.from_state ?? null,
      to_state: r.to_state ?? null,
      summary_text: r.summary_text
    }))
    .filter(matchesScope)
    .sort(sortDescBy('occurred_at', 'started_at'));

  // Backwards-compatible unified timeline
  const physicalTimelineItems = scopedLegacyEvents.map(ev => ({
    ...ev,
    item_kind: 'telemetry_event',
    category: 'physical',
    timestamp: ev.start_time
  }));
  const includeSecondaryStreams = !assetIdParam && statusParam !== 'CLOSED';
  const eaTimelineItems = (!assetIdParam && dbInstance)
    ? (() => {
        try {
          return buildEAWarningsTimelineEntries(dbInstance, { limit: parsedLimit })
            .filter(item => !statusParam || String(item.status || '').toUpperCase() === statusParam)
            .filter(item => {
              if (patchProfile) return patchProfile.ea_target_areas.includes(item.target_area_notation);
              if (catchmentParam) return resolveTargetAreaCatchmentIds(item.target_area_notation).includes(catchmentParam);
              return true;
            });
        } catch {
          return [];
        }
      })()
    : [];
  const precursorTimelineItems = includeSecondaryStreams
    ? livePrecursors.filter(p => {
        if (patchProfile) return patchProfile.station_ids.includes(p.station_id);
        if (catchmentParam) return resolveStationCatchmentId(p.station_id) === catchmentParam;
        return true;
      })
    : [];

  let timeline = [...physicalTimelineItems, ...eaTimelineItems, ...precursorTimelineItems];
  if (categoryParam === 'ea') {
    timeline = timeline.filter(item => item.category === 'ea');
  } else if (categoryParam === 'physical') {
    timeline = timeline.filter(item => item.category === 'physical' || item.category === 'precursor');
  }
  timeline.sort((a, b) => new Date(b.timestamp || 0).getTime() - new Date(a.timestamp || 0).getTime());
  timeline = timeline.slice(0, parsedLimit);

  // Scoped rainfall summary & telemetry staleness for window_summary
  let rainfallSnapshot = null;
  if (dbInstance && typeof dbInstance.prepare === 'function') {
    try {
      rainfallSnapshot = getRainfallTelemetrySnapshot(dbInstance, { nowMs, measures: stored?.measures || {} });
    } catch {
      rainfallSnapshot = null;
    }
  }
  const scopedZones = patchProfile
    ? patchProfile.driving_rainfall_zones
    : (catchmentParam ? (CATCHMENT_TO_RAIN_ZONES[catchmentParam] || Object.keys(RAINFALL_CATCHMENT_ZONES)) : Object.keys(RAINFALL_CATCHMENT_ZONES));
  const scopedGaugeIds = patchProfile
    ? new Set(patchProfile.raingauge_ids)
    : new Set(
        Object.values(RAINGAUGE_REGISTRY)
          .filter(g => scopedZones.includes(g.catchment))
          .map(g => g.id)
      );
  const totalGaugeCount = scopedGaugeIds.size;
  const validGaugeCount = Array.isArray(rainfallSnapshot?.stations)
    ? rainfallSnapshot.stations.filter(s => scopedGaugeIds.has(s.id) && s.is_stale === false).length
    : 0;

  let peakRainMm = null;
  let peakRainZone = null;
  if (validGaugeCount > 0 && rainfallSnapshot?.catchments) {
    let bestMm = -1;
    for (const z of scopedZones) {
      const c = rainfallSnapshot.catchments[z];
      if (c && c.active_station_count > 0 && typeof c.mean_24h_mm === 'number' && c.mean_24h_mm > bestMm) {
        bestMm = c.mean_24h_mm;
        peakRainMm = Number(c.mean_24h_mm.toFixed(1));
        peakRainZone = z;
      }
    }
  }

  const latestEaMs = stored?.latest_ea_reading_at ? Date.parse(stored.latest_ea_reading_at) : NaN;
  const isTelemetryStale = Boolean(
    opsHealthDegraded ||
    (Number.isFinite(latestEaMs) && (nowMs - latestEaMs) > DEFAULT_TELEMETRY_OPS_STALE_MINUTES * 60000)
  );

  const activeItems = [...stillActiveCarryover, ...openedInWindow];
  const windowSummary = {
    window: windowKey,
    window_start: windowStartIso,
    window_end: windowEndIso,
    still_active_count: stillActiveCarryover.length,
    opened_count: openedInWindow.length,
    closed_count: closedInWindow.length,
    total_events_count: stillActiveCarryover.length + openedInWindow.length + closedInWindow.length,
    active_assets_count: activeItems.filter(i => i.event_class === 'asset_state').length,
    active_ea_warnings_count: activeItems.filter(i => i.event_class === 'ea_warning').length,
    precursor_count: activeItems.filter(i => i.event_class === 'precursor').length,
    rain_burst_count: activeItems.filter(i => i.episode_key && i.episode_key.startsWith('burst:')).length,
    changed_count: changedInWindow.length,
    carryover_count: stillActiveCarryover.length,
    peak_24h_catchment_rain_mm: validGaugeCount === 0 ? null : peakRainMm,
    peak_24h_catchment_zone: validGaugeCount === 0 ? null : peakRainZone,
    valid_gauge_count: validGaugeCount,
    total_gauge_count: totalGaugeCount,
    is_telemetry_stale: isTelemetryStale
  };

  return {
    status: 'ok',
    count: scopedLegacyEvents.length,
    events: scopedLegacyEvents,
    timeline_count: timeline.length,
    timeline,
    still_active_carryover: stillActiveCarryover,
    opened_in_window: openedInWindow,
    closed_in_window: closedInWindow,
    changed_in_window: changedInWindow,
    window_summary: windowSummary,
    _meta: {
      patchId,
      catchmentParam,
      rainfallSnapshot
    }
  };
}

function buildRootCauseTrailPayload(dbInstance, options = {}) {
  const rawHours = parseInt(options.hours, 10);
  const hours = Number.isFinite(rawHours) ? Math.min(72, Math.max(24, rawHours)) : 72;
  const rawAt = options.at ? String(options.at).trim() : null;
  const parsedAt = rawAt ? Date.parse(rawAt) : NaN;
  const referenceMs = Number.isFinite(parsedAt) ? parsedAt : Date.now();
  const referenceAt = new Date(referenceMs).toISOString();
  const sinceIso = new Date(referenceMs - hours * 3600000).toISOString();

  const area = options.area ? String(options.area).trim() : null;
  const stationOrAssetId = options.station_id ? String(options.station_id).trim() : null;
  const rawCatchment = options.catchment ? String(options.catchment).trim().toLowerCase() : null;
  const catchmentParam = (rawCatchment && CANONICAL_CATCHMENT_IDS.includes(rawCatchment)) ? rawCatchment : null;

  // Unmonitored target area guard (112WAFTESR — Brue & Sheppey)
  if (area && Object.hasOwn(EA_FLOOD_AREA_CATALOG, area)) {
    const areaDef = EA_FLOOD_AREA_CATALOG[area];
    if (areaDef.is_monitored_catchment === false || (Array.isArray(areaDef.primary_gauges) && areaDef.primary_gauges.length === 0)) {
      return {
        status: 'ok',
        hours,
        reference_at: referenceAt,
        catchment_ids: [],
        is_monitored_catchment: false,
        note: 'River Brue & Sheppey gauges not yet tracked on this dashboard.',
        steps: [],
        caveat: FROZEN_TRAIL_CAVEAT
      };
    }
  }

  const isCoastalArea = area === '112WATSOM3';
  const isCoastalBrookArea = area === '112WAFBCR';
  const stationSet = new Set();
  const assetSet = new Set();
  const resolvedCatchments = new Set();

  if (area && Object.hasOwn(EA_FLOOD_AREA_CATALOG, area)) {
    const areaDef = EA_FLOOD_AREA_CATALOG[area];
    assetSet.add(area);
    for (const g of areaDef.primary_gauges || []) stationSet.add(g);
    for (const r of areaDef.associated_roads || []) assetSet.add(r);
    for (const c of resolveTargetAreaCatchmentIds(area)) resolvedCatchments.add(c);
  }

  if (stationOrAssetId) {
    if (Object.hasOwn(ASSET_DEFINITIONS, stationOrAssetId)) {
      const def = ASSET_DEFINITIONS[stationOrAssetId];
      assetSet.add(stationOrAssetId);
      if (def.catchment_id) resolvedCatchments.add(def.catchment_id);
      if (def.primary_station) stationSet.add(def.primary_station);
      if (def.secondary_station) stationSet.add(def.secondary_station);
      if (def.upstream_station) stationSet.add(def.upstream_station);
      if (def.sea_station) stationSet.add(def.sea_station);
      if (def.station_id) stationSet.add(def.station_id);
    } else {
      stationSet.add(stationOrAssetId);
      const c = resolveStationCatchmentId(stationOrAssetId);
      if (c) resolvedCatchments.add(c);
    }
  }

  if (catchmentParam) {
    resolvedCatchments.add(catchmentParam);
  }

  // Strict primary_gauges-first backward transitive graph (skip for coastal/brook areas)
  if (!isCoastalArea && !isCoastalBrookArea && stationSet.size > 0) {
    const upstreamAdj = new Map();
    for (const pair of Object.values(WAVE_LAG_SPINES.pairs || {})) {
      if (!pair || !pair.downstream_id) continue;
      if (!upstreamAdj.has(pair.downstream_id)) upstreamAdj.set(pair.downstream_id, new Set());
      if (pair.upstream_id) upstreamAdj.get(pair.downstream_id).add(pair.upstream_id);
      if (pair.feeder_id) upstreamAdj.get(pair.downstream_id).add(pair.feeder_id);
    }
    for (const [downId, ups] of Object.entries(STRUCTURAL_UPSTREAM_LINKS)) {
      if (!upstreamAdj.has(downId)) upstreamAdj.set(downId, new Set());
      for (const u of ups) upstreamAdj.get(downId).add(u);
    }

    const queue = Array.from(stationSet);
    while (queue.length > 0) {
      const curr = queue.shift();
      const ups = upstreamAdj.get(curr);
      if (!ups) continue;
      for (const u of ups) {
        if (!stationSet.has(u)) {
          stationSet.add(u);
          queue.push(u);
        }
      }
    }
  }

  // Resolve assets belonging to stationSet (unless coastal/brook where we keep strictly coastal outfall)
  for (const def of Object.values(ASSET_DEFINITIONS)) {
    if (isCoastalArea || isCoastalBrookArea) {
      if (def.asset_id === 'dunball_outfall' || def.asset_id === '52124') {
        assetSet.add(def.asset_id);
      }
      continue;
    }
    const refs = [def.primary_station, def.secondary_station, def.upstream_station, def.sea_station, def.station_id];
    if (refs.some(r => r && stationSet.has(r))) {
      assetSet.add(def.asset_id);
    }
  }

  // Resolve allowed rainfall bursts and Dunball/KSD leading keys
  const allowedEpisodeKeys = new Set();
  if (isCoastalArea) {
    allowedEpisodeKeys.add('precursor:coastal_storm_tail:estuary');
    allowedEpisodeKeys.add('context:coastal_skew:estuary');
    allowedEpisodeKeys.add('wavelag:tide_lock_collision:estuary');
  } else if (isCoastalBrookArea) {
    allowedEpisodeKeys.add('precursor:coastal_storm_tail:estuary');
    allowedEpisodeKeys.add('context:coastal_skew:estuary');
    allowedEpisodeKeys.add('wavelag:tide_lock_collision:estuary');
    allowedEpisodeKeys.add('burst:moors_lowland');
  } else {
    for (const stId of stationSet) {
      const def = ASSET_DEFINITIONS[stId];
      if (def?.driving_rainfall_zones) {
        for (const z of def.driving_rainfall_zones) allowedEpisodeKeys.add(`burst:${z}`);
      } else {
        const stCatch = resolveStationCatchmentId(stId);
        const zones = stCatch ? CATCHMENT_TO_RAIN_ZONES[stCatch] : null;
        if (zones) {
          for (const z of zones) allowedEpisodeKeys.add(`burst:${z}`);
        }
      }
    }
    for (const aId of assetSet) {
      const def = ASSET_DEFINITIONS[aId];
      if (def?.driving_rainfall_zones) {
        for (const z of def.driving_rainfall_zones) allowedEpisodeKeys.add(`burst:${z}`);
      }
    }
    if (Array.from(stationSet).some(s => DUNBALL_LEADING_STATION_SET.has(s))) {
      allowedEpisodeKeys.add('precursor:coastal_storm_tail:estuary');
      allowedEpisodeKeys.add('context:coastal_skew:estuary');
      allowedEpisodeKeys.add('wavelag:tide_lock_collision:estuary');
      allowedEpisodeKeys.add('precursor:ksd_ratchet:sowy_ksd');
    }
    for (const pair of Object.values(WAVE_LAG_SPINES.pairs || {})) {
      if (stationSet.has(pair.upstream_id) || stationSet.has(pair.downstream_id) || (pair.feeder_id && stationSet.has(pair.feeder_id))) {
        allowedEpisodeKeys.add(`wavelag:${pair.id}`);
      }
    }
  }

  let rawRows = [];
  if (dbInstance && hasCausalChangelogTables(dbInstance)) {
    try {
      rawRows = dbInstance.prepare(`
        SELECT * FROM causal_changelog_events
        WHERE (started_at >= ? OR occurred_at >= ?)
          AND occurred_at <= ?
        ORDER BY started_at ASC, occurred_at ASC
      `).all(sinceIso, sinceIso, referenceAt);
    } catch {
      rawRows = [];
    }
  }

  const useEntityGraphFilter = Boolean(area || stationOrAssetId);
  const filteredRows = rawRows.filter(r => {
    if (useEntityGraphFilter) {
      if (r.event_class === 'context' && r.episode_key !== 'context:coastal_skew:estuary') return false;
      if (r.station_id && stationSet.has(r.station_id)) return true;
      if (r.asset_id && assetSet.has(r.asset_id)) return true;
      if (r.episode_key && allowedEpisodeKeys.has(r.episode_key)) return true;
      return false;
    }
    if (catchmentParam) {
      if (r.event_class === 'context' && r.episode_key !== 'context:coastal_skew:estuary') return false;
      return r.catchment_id === catchmentParam;
    }
    return r.event_class !== 'context' || r.episode_key === 'context:coastal_skew:estuary';
  });

  // Group precursor episodes (1 step per episode_instance_key ordered by started_at / spine.peak_at)
  const precursorGroups = new Map();
  const milestoneSteps = [];

  for (const r of filteredRows) {
    const occurredIso = toUtcIso(r.occurred_at) || r.occurred_at;
    const startedIso = toUtcIso(r.started_at || r.occurred_at) || occurredIso;

    if (r.event_class === 'precursor' || r.episode_key === 'context:coastal_skew:estuary') {
      const existing = precursorGroups.get(r.episode_instance_key);
      const sev = Number(r.normalized_severity) || 1;
      if (!existing) {
        precursorGroups.set(r.episode_instance_key, {
          episode_instance_key: r.episode_instance_key,
          episode_key: r.episode_key,
          event_class: r.event_class,
          transition_type: r.transition_type,
          normalized_severity: sev,
          catchment_id: r.catchment_id,
          station_id: r.station_id ?? null,
          asset_id: r.asset_id ?? null,
          occurred_at: occurredIso,
          started_at: startedIso,
          sort_key: startedIso,
          to_state: r.to_state ?? null,
          summary_text: r.summary_text
        });
      } else {
        if (sev >= existing.normalized_severity) {
          existing.normalized_severity = sev;
        }
        if (r.transition_type === 'EPISODE_PEAK') {
          existing.summary_text = r.summary_text;
          existing.to_state = r.to_state ?? existing.to_state;
          existing.occurred_at = occurredIso;
        } else if (r.transition_type === 'EPISODE_END' && existing.transition_type !== 'EPISODE_PEAK') {
          existing.to_state = r.to_state ?? existing.to_state;
        }
        if (startedIso < existing.started_at) {
          existing.started_at = startedIso;
          existing.sort_key = startedIso;
        }
      }
      continue;
    }

    if (
      (r.event_class === 'asset_state' || r.event_class === 'ea_warning') &&
      (r.transition_type === 'OPEN' || r.transition_type === 'ESCALATE' || r.transition_type === 'CREST' || r.transition_type === 'RAISED') &&
      occurredIso >= sinceIso &&
      occurredIso <= referenceAt
    ) {
      milestoneSteps.push({
        episode_instance_key: r.episode_instance_key,
        episode_key: r.episode_key,
        event_class: r.event_class,
        transition_type: r.transition_type,
        normalized_severity: Number(r.normalized_severity) || 1,
        catchment_id: r.catchment_id,
        station_id: r.station_id ?? null,
        asset_id: r.asset_id ?? null,
        occurred_at: occurredIso,
        started_at: startedIso,
        sort_key: occurredIso,
        to_state: r.to_state ?? null,
        summary_text: r.summary_text
      });
    }
  }

  const combined = [...precursorGroups.values(), ...milestoneSteps];
  combined.sort((a, b) => {
    const ka = Date.parse(a.sort_key) || 0;
    const kb = Date.parse(b.sort_key) || 0;
    if (ka !== kb) return ka - kb;
    return (Date.parse(a.occurred_at) || 0) - (Date.parse(b.occurred_at) || 0);
  });

  const steps = combined.slice(0, 12);
  if (resolvedCatchments.size === 0) {
    for (const s of steps) {
      if (s.catchment_id) resolvedCatchments.add(s.catchment_id);
    }
  }

  return {
    status: 'ok',
    hours,
    reference_at: referenceAt,
    catchment_ids: Array.from(resolvedCatchments),
    is_monitored_catchment: true,
    steps,
    caveat: FROZEN_TRAIL_CAVEAT
  };
}

/**
 * Generates real-time, human- and LLM-parsable Markdown briefing [Issue #32]
 * Adheres strictly to [RULE-HUM-01], [RULE-CALC-01], and [RULE-ENT-01].
 *
 * @param {object} stored - Stored telemetry payload from getStoredTelemetry()
 * @param {Database} dbInstance - SQLite database instance
 * @param {object} [options] - Optional { window, patch, catchment }
 * @returns {string} Plain-text Markdown briefing
 */
function renderSummaryMarkdown(stored = getStoredTelemetry(), dbInstance = db, options = {}) {
  const safeStored = (stored && typeof stored === 'object') ? stored : (getStoredTelemetry() || {});
  const measures = safeStored.measures || {};
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const windowKey = options.window === '7d' ? '7d' : '24h';

  let activeEvents = [];
  if (dbInstance) {
    try {
      activeEvents = getActiveTelemetryEvents(dbInstance, nowMs) || [];
    } catch (dbErr) {
      console.warn('[Server Warning] getActiveTelemetryEvents failed in renderSummaryMarkdown:', dbErr.message);
      activeEvents = [];
    }
  }
  const eaWarningStates = dbInstance ? getActiveEAWarningStatesMap(dbInstance) : {};
  const roadNetwork = evaluateRoadNetwork(measures, activeEvents, { nowMs, eaWarnings: eaWarningStates });

  let soilCtx = { cosmos_uk: { sites: [] }, dorset_boreholes: { stations: [] } };
  let satCtx = { is_cold_start: true, window_days_available: 0, api_30_mm: 0 };
  if (dbInstance) {
    try {
      soilCtx = getSoilAndGroundwaterContext(dbInstance, { nowMs });
    } catch { /* fallback empty */ }
    try {
      satCtx = getCatchmentSaturationSnapshot(dbInstance, { nowMs, measures });
    } catch { /* fallback empty */ }
  }

  const eventsView = buildWindowedEventsPayload(dbInstance, safeStored, {
    nowMs,
    window: windowKey,
    patch: options.patch ?? options.patchId ?? null,
    catchment: options.catchment ?? options.catchmentId ?? null,
    min_severity: 2
  });

  return buildMarkdownSummary({
    nowMs,
    generatedAt: nowMs,
    dbSyncedAt: normalizeToIsoString(safeStored.db_synced_at),
    latestEaReadingAt: normalizeToIsoString(safeStored.latest_ea_reading_at),
    window: windowKey,
    patchId: options.patch ?? options.patchId ?? null,
    catchmentId: options.catchment ?? options.catchmentId ?? null,
    measures,
    activeEvents,
    eaWarningStates,
    roadNetwork,
    soilContext: soilCtx,
    catchmentSaturation: satCtx,
    stillActiveCarryover: eventsView.still_active_carryover,
    openedInWindow: eventsView.opened_in_window,
    closedInWindow: eventsView.closed_in_window,
    changedInWindow: eventsView.changed_in_window,
    isTelemetryStale: eventsView.window_summary.is_telemetry_stale
  });
}

const server = http.createServer(async (req, res) => {
  setSecurityHeaders(res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: "error", message: "Method Not Allowed. Only GET and HEAD requests are permitted." }));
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
    if (req.method === 'HEAD') {
      res.end();
    } else {
      res.end(`Moved Permanently. Redirecting to ${redirectLocation}`);
    }
    return;
  }

  if ((pathname.startsWith('/api/') || pathname === '/status.txt') && !checkRateLimit(req, res)) {
    return;
  }

  const availableCatchments = getAvailableCatchments();
  const knownCatchmentIds = availableCatchments.map(c => c.id.toLowerCase());

  let activeCatchmentPrefix = null;
  for (const cId of knownCatchmentIds) {
    if (pathname.toLowerCase() === `/${cId}` || pathname.toLowerCase() === `/${cId}/`) {
      activeCatchmentPrefix = cId;
      pathname = '/index.html';
      break;
    } else if (pathname.toLowerCase().startsWith(`/${cId}/`)) {
      activeCatchmentPrefix = cId;
      pathname = pathname.substring(cId.length + 1);
      break;
    }
  }

  // API Route: Live Plain-Text / Markdown Briefing & WhatsApp/SMS Patch Update [Issue #32, #85, #101]
  if (pathname === '/api/summary.md' || pathname === '/status.txt') {
    const stored = getStoredTelemetry();
    const windowParam = urlObj.searchParams.get('window')?.trim()?.toLowerCase() === '7d' ? '7d' : '24h';
    const rawPatch = urlObj.searchParams.get('patch')?.trim() || null;
    const patchId = (rawPatch && rawPatch !== 'all' && Object.hasOwn(PATCH_PROFILES, rawPatch)) ? rawPatch : null;
    const rawCatchment = urlObj.searchParams.get('catchment')?.trim()?.toLowerCase() || null;
    const catchmentId = (!patchId && rawCatchment && CANONICAL_CATCHMENT_IDS.includes(rawCatchment)) ? rawCatchment : null;
    const formatParam = urlObj.searchParams.get('format')?.trim()?.toLowerCase() || 'md';

    if (formatParam === 'update') {
      const nowMs = Date.now();
      const eventsView = buildWindowedEventsPayload(db, stored, {
        nowMs,
        window: windowParam,
        patch: patchId,
        catchment: catchmentId,
        min_severity: 2
      });
      const eaWarnings = getEAWarnings(db, { status: 'ACTIVE', limit: 100 });
      const activeEvents = getActiveTelemetryEvents(db, nowMs);
      const eaWarningStates = getActiveEAWarningStatesMap(db);
      const roadNetwork = evaluateRoadNetwork(stored?.measures || {}, activeEvents, { nowMs, eaWarnings: eaWarningStates });
      const updateText = formatPatchUpdateText({
        nowMs,
        generatedAt: nowMs,
        latestEaReadingAt: normalizeToIsoString(stored?.latest_ea_reading_at),
        isTelemetryStale: eventsView.window_summary.is_telemetry_stale,
        window: windowParam,
        patchId,
        catchmentId,
        measures: stored?.measures || {},
        eaWarnings,
        roads: roadNetwork.corridors_list || [],
        changedInWindow: eventsView.changed_in_window,
        openedInWindow: eventsView.opened_in_window,
        closedInWindow: eventsView.closed_in_window,
        stillActiveCarryover: eventsView.still_active_carryover,
        rainfall: eventsView._meta.rainfallSnapshot
      });
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=60, s-maxage=60, stale-while-revalidate=120'
      });
      res.end(updateText);
      return;
    }

    const markdown = renderSummaryMarkdown(stored, db, {
      window: windowParam,
      patch: patchId,
      catchment: catchmentId
    });
    res.writeHead(200, {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=60, s-maxage=60, stale-while-revalidate=120'
    });
    res.end(markdown);
    return;
  }

  // API Route: Health Check (<10ms) - Validates synchronous SQLite liveness
  if (pathname === '/api/health') {
    let dbHealthy = false;
    let journalMode = 'unknown';

    try {
      if (db && db.open && !isShuttingDown) {
        const row = db.prepare('SELECT 1 as alive').get();
        dbHealthy = row && row.alive === 1;
        journalMode = db.pragma('journal_mode', { simple: true });
      }
    } catch (e) {
      dbHealthy = false;
    }

    const statusCode = dbHealthy ? 200 : 503;
    res.writeHead(statusCode, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store, no-cache, must-revalidate'
    });
    res.end(JSON.stringify({
      status: dbHealthy ? "ok" : "degraded",
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
      database: {
        connected: dbHealthy,
        journal_mode: journalMode
      },
      replication: {
        provider: Boolean(process.env.AWS_ACCESS_KEY_ID && process.env.BUCKET_NAME) ? "litestream_tigris" : "local_standalone"
      }
    }));
    return;
  }

  // API Route: Topology schematic payload
  if (pathname === '/api/topology' || pathname === '/api/topology/') {
    const stored = getStoredTelemetry();
    const nowMs = Date.now();
    const topologyPayload = evaluateTopologyNetwork(stored.measures, topologyNetworkConfig, { nowMs });
    const stationFlatlineHours = computeStationFlatlineHours(stored.measures, db);
    const tidalIntelligence = getTidalIntelligenceMemoized({ nowMs, stored });
    const catchmentSaturation = getCatchmentSaturationSnapshot(db, { nowMs, measures: stored.measures });
    const trajectorySummary = computeAllStationTrajectories(stored.measures, { nowMs });
    topologyPayload.station_flatline_hours = stationFlatlineHours;
    topologyPayload.tidal_intelligence = tidalIntelligence;
    topologyPayload.catchment_saturation = catchmentSaturation;
    topologyPayload.wave_lag = getWaveLagMemoized({
      nowMs,
      stored,
      tidalIntelligence,
      catchmentSaturation,
      trajectories: trajectorySummary.stations
    });

    const topologyValidation = validateApiTopologyPayload(topologyPayload);
    if (!topologyValidation.valid) {
      console.error('[Contract Violation] /api/topology:', topologyValidation.errors);
      if (topologyValidation.errors.some(e => e.includes('strictly prohibited'))) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'error', message: 'Domain contract violation: prohibited keys' }));
        return;
      }
    }

    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=300'
    });
    res.end(JSON.stringify(topologyPayload));
    return;
  }

  // API Route: Catchment & Station Rainfall Telemetry (Issue #65)
  if (pathname === '/api/rainfall' || pathname === '/api/rainfall/') {
    try {
      const nowMs = Date.now();
      const stored = getStoredTelemetry();
      const requestedPeriod = urlObj.searchParams.get('period');
      const snapshot = getRainfallTelemetrySnapshot(db, { nowMs, period: requestedPeriod, measures: stored.measures });
      const radarSnapshot = getRadarTelemetrySnapshot(db, { nowMs, period: snapshot.period });

      const rainfallPayload = {
        status: 'ok',
        source: 'sqlite',
        period: snapshot.period,
        bucket_minutes: snapshot.bucket_minutes,
        bucket_label: snapshot.bucket_label,
        archive_coverage_hours: snapshot.archive_coverage_hours,
        is_partial_archive: snapshot.is_partial_archive,
        earliest_rainfall_reading_at: snapshot.earliest_rainfall_reading_at,
        updated_at: snapshot.updated_at,
        latest_rainfall_reading_at: snapshot.latest_rainfall_reading_at,
        provenance: RAINGAUGE_PROVENANCE,
        rainfall_summary: snapshot.rainfall_summary,
        catchment_saturation: snapshot.catchment_saturation,
        catchments: snapshot.catchments,
        stations: snapshot.stations,
        gauge_history_30d: snapshot.gauge_history_30d,
        gauge_history_90d_weekly: snapshot.gauge_history_90d_weekly,
        gauge_period_totals: snapshot.gauge_period_totals,
        radar: radarSnapshot,
        soil_groundwater_context: getSoilAndGroundwaterContext(db, { nowMs }),
        forecast: null
      };

      const rainfallValidation = validateApiRainfallPayload(rainfallPayload);
      if (!rainfallValidation.valid) {
        console.error('[Contract Violation] /api/rainfall:', rainfallValidation.errors);
        if (rainfallValidation.errors.some(e => e.includes('strictly prohibited') || e.includes('[RULE-CALC-01]'))) {
          res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ status: 'error', message: 'Domain contract violation: prohibited keys' }));
          return;
        }
      }

      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=60, s-maxage=60, stale-while-revalidate=120'
      });
      res.end(JSON.stringify(rainfallPayload));
    } catch (err) {
      console.error('[API Rainfall Error]', err);
      res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ status: 'error', message: 'Failed to retrieve rainfall telemetry' }));
    }
    return;
  }


  // API Route: UKCEH COSMOS-UK Soil Moisture & EA Dorset Chalk Boreholes Context (Issue #96)
  if (pathname === '/api/soil-groundwater' || pathname === '/api/soil-groundwater/') {
    try {
      const nowMs = Date.now();
      const contextPayload = getSoilAndGroundwaterContext(db, { nowMs });
      const validation = validateSoilGroundwaterContext(contextPayload);
      if (!validation.valid) {
        console.error('[Contract Violation] /api/soil-groundwater:', validation.errors);
        if (validation.errors.some(e => e.includes('strictly prohibited'))) {
          res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ status: 'error', message: 'Domain contract violation: prohibited keys' }));
          return;
        }
      }
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=300, s-maxage=300, stale-while-revalidate=600'
      });
      res.end(JSON.stringify(contextPayload));
    } catch (err) {
      console.error('[API Soil-Groundwater Error]', err);
      res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ status: 'error', message: 'Failed to retrieve soil and groundwater context' }));
    }
    return;
  }

  // API Route: List catchments
  if (pathname === '/api/catchments' || pathname === '/api/catchments/') {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache'
    });
    res.end(JSON.stringify({ status: "ok", catchments: availableCatchments }));
    return;
  }

  // API Route: Return specific catchment config
  if (pathname.startsWith('/api/catchments/')) {
    const rawId = pathname.substring('/api/catchments/'.length).split('/')[0];
    const catchmentId = rawId.toLowerCase();

    const configFile = path.join(CATCHMENTS_DIR, `${catchmentId}.json`);
    let configData = null;

    if (fs.existsSync(configFile)) {
      try {
        configData = fs.readFileSync(configFile, 'utf8');
      } catch (err) {
        console.error(`[API Error] Failed to read config for ${catchmentId}:`, err);
      }
    } else if (catchmentId === 'somerset') {
      const fallbackFile = path.join(PUBLIC_DIR, 'js', 'config', 'hydro_config.json');
      if (fs.existsSync(fallbackFile)) {
        try {
          configData = fs.readFileSync(fallbackFile, 'utf8');
        } catch (err) {
          console.error(`[API Error] Failed to read fallback hydro_config.json:`, err);
        }
      }
    }

    if (configData) {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache'
      });
      res.end(configData);
    } else {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: "error", message: `Catchment config '${catchmentId}' not found` }));
    }
    return;
  }

  // API Route: Historical telemetry
  if (pathname.startsWith('/api/history')) {
    try {
      const rawRange = urlObj.searchParams.get('range') || '30d';
      const validRanges = { '24h': 1, '7d': 7, '30d': 30 };
      const range = validRanges[rawRange] ? rawRange : '30d';
      const days = validRanges[range];

      const sinceTime = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

      const rows = db.prepare(`
        SELECT measure_id, date_time, value 
        FROM historical_telemetry 
        WHERE date_time >= ? 
        ORDER BY date_time DESC
      `).all(sinceTime);

      const measures = {};
      for (const r of rows) {
        if (!measures[r.measure_id]) {
          measures[r.measure_id] = [];
        }
        measures[r.measure_id].push({ dateTime: r.date_time, value: r.value });
      }

      const historyPayload = {
        status: "ok",
        range,
        days,
        since: sinceTime,
        total_records: rows.length,
        measures
      };

      const historyValidation = validateApiHistoryPayload(historyPayload);
      if (!historyValidation.valid) {
        console.error('[Contract Violation] /api/history:', historyValidation.errors);
        if (historyValidation.errors.some(e => e.includes('strictly prohibited'))) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'error', message: 'Domain contract violation: prohibited keys' }));
          return;
        }
      }

      res.writeHead(200, { 
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=300, s-maxage=300'
      });
      res.end(JSON.stringify(historyPayload));
    } catch (err) {
      console.error("[API History Error]", err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: "error", message: "Failed to retrieve historical telemetry" }));
    }
    return;
  }

  // API Route: Latest staff-gauge board camera frame (Issue #54).
  // Serves only cameras listed in STAFF_GAUGE_CAMERA_MAP, from our own ring buffer (no hotlinking).
  const staffGaugeMatch = pathname.match(/^\/api\/staff-gauge-cameras\/([a-z0-9_]+)\/latest(\.jpg)?$/);
  if (staffGaugeMatch) {
    const cameraId = staffGaugeMatch[1];
    const wantsImage = Boolean(staffGaugeMatch[2]);
    const STAFF_GAUGE_MAX_FRAME_AGE_MS = 3 * 60 * 60 * 1000;
    const notFound = (message) => {
      res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ status: 'error', message }));
    };
    if (!Object.prototype.hasOwnProperty.call(STAFF_GAUGE_CAMERA_MAP, cameraId) || !cameraBufferWorker) {
      notFound('Unknown staff gauge camera');
      return;
    }
    try {
      const frame = cameraBufferWorker.getFrameNearestTo(cameraId, new Date().toISOString(), STAFF_GAUGE_MAX_FRAME_AGE_MS);
      if (!frame) {
        if (wantsImage) {
          notFound('No recent frame available for this camera');
        } else {
          // Expected state (camera offline / dark): 200 so browsers do not log a console error.
          const unavailablePayload = { status: 'unavailable', camera_id: cameraId };
          const unavailableValidation = validateStaffGaugeCameraPayload(unavailablePayload);
          if (!unavailableValidation.valid) {
            console.warn('[Contract Warning] /api/staff-gauge-cameras:', unavailableValidation.errors.join('; '));
          }
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
          res.end(JSON.stringify(unavailablePayload));
        }
        return;
      }
      if (wantsImage) {
        const buf = fs.readFileSync(frame.filePath);
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Content-Length': buf.length,
          'Cache-Control': 'no-cache'
        });
        res.end(buf);
        return;
      }
      const mapping = STAFF_GAUGE_CAMERA_MAP[cameraId];
      const okPayload = {
        status: 'ok',
        camera_id: cameraId,
        station_id: mapping.station_id,
        captured_at: frame.timestamp,
        age_minutes: Math.max(0, Math.round((Date.now() - new Date(frame.timestamp).getTime()) / 60000)),
        image_url: `/api/staff-gauge-cameras/${cameraId}/latest.jpg`
      };
      const okValidation = validateStaffGaugeCameraPayload(okPayload);
      if (!okValidation.valid) {
        console.warn('[Contract Warning] /api/staff-gauge-cameras:', okValidation.errors.join('; '));
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
      res.end(JSON.stringify(okPayload));
    } catch (err) {
      console.error('[API Staff Gauge Camera Error]', err.message);
      res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ status: 'error', message: 'Failed to retrieve camera frame' }));
    }
    return;
  }

  // API Route: Archived Event Camera Frame Proxy (Issue #23) [RULE-SEC-02]
  const frameMatch = pathname.match(/^\/api\/events\/(\d+)\/frames\/([a-z0-9_]+)\/([a-zA-Z0-9._-]+\.jpg)$/);
  if (frameMatch) {
    try {
      const eventId = parseInt(frameMatch[1], 10);
      const cameraId = frameMatch[2];
      const filename = frameMatch[3];
      validateArchiveCoordinates(eventId, cameraId, filename);

      const frameBuf = await tigrisArchiveStore.fetchFrame(eventId, cameraId, filename);
      if (!frameBuf) {
        res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ status: 'error', message: 'Archived event frame not found' }));
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': frameBuf.length,
        'Cache-Control': 'public, max-age=31536000, immutable'
      });
      res.end(frameBuf);
    } catch (err) {
      const isValidationErr = err.message && (err.message.includes('Security Violation') || err.message.includes('Invalid archive'));
      res.writeHead(isValidationErr ? 400 : 500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ status: 'error', message: isValidationErr ? 'Invalid frame coordinates' : 'Failed to retrieve archived frame' }));
    }
    return;
  }

  // API Route: Root-Cause Upstream Context Trail (Milestone 13 — #101)
  if (pathname === '/api/events/trail' || pathname === '/api/events/trail/') {
    try {
      const trailPayload = buildRootCauseTrailPayload(db, {
        catchment: urlObj.searchParams.get('catchment'),
        station_id: urlObj.searchParams.get('station_id'),
        area: urlObj.searchParams.get('area'),
        hours: urlObj.searchParams.get('hours'),
        at: urlObj.searchParams.get('at')
      });
      const validation = validateApiEventsTrailPayload(trailPayload);
      if (!validation.valid) {
        console.error('[Contract Violation] /api/events/trail:', validation.errors);
        if (validation.errors.some(e => e.includes('strictly prohibited') || e.includes('[RULE-CALC-01]'))) {
          res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ status: 'error', message: 'Domain contract violation: prohibited keys' }));
          return;
        }
      }
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache, no-store, must-revalidate'
      });
      res.end(JSON.stringify(trailPayload));
    } catch (err) {
      console.error('[API Events Trail Error]', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'error', message: 'Failed to retrieve root-cause trail' }));
    }
    return;
  }

  // API Route: Canonical Telemetry Events Ledger (Phase 4) + Windowed Causal Changelog (Milestone 13 — #101)
  if (pathname === '/api/events' || pathname === '/api/events/') {
    try {
      const statusParam = urlObj.searchParams.get('status')?.trim()?.toUpperCase() || null;
      const stored = getStoredTelemetry();
      const built = buildWindowedEventsPayload(db, stored, {
        nowMs: Date.now(),
        window: urlObj.searchParams.get('window'),
        patch: urlObj.searchParams.get('patch'),
        catchment: urlObj.searchParams.get('catchment'),
        event_class: urlObj.searchParams.get('event_class'),
        min_severity: urlObj.searchParams.get('min_severity'),
        status: statusParam,
        asset_id: urlObj.searchParams.get('asset_id'),
        category: urlObj.searchParams.get('category'),
        limit: urlObj.searchParams.get('limit')
      });

      const { _meta, ...payload } = built;
      const validation = validateApiEventsPayload(payload);
      if (!validation.valid) {
        console.error('[Contract Violation] /api/events:', validation.errors);
        if (validation.errors.some(e => e.includes('strictly prohibited') || e.includes('[RULE-CALC-01]'))) {
          res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ status: 'error', message: 'Domain contract violation: prohibited keys' }));
          return;
        }
      }

      const cacheHeader = (statusParam === 'CLOSED')
        ? 'public, max-age=300'
        : 'no-cache, no-store, must-revalidate';

      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': cacheHeader
      });
      res.end(JSON.stringify(payload));
    } catch (err) {
      console.error('[API Events Error]', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'error', message: 'Failed to retrieve telemetry events' }));
    }
    return;
  }

  // API Route: Environment Agency Flood Alerts & Warnings (Issue #39)
  if (pathname === '/api/warnings' || pathname === '/api/warnings/') {
    try {
      const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const statusParam = urlObj.searchParams.get('status')?.trim()?.toUpperCase() || 'ACTIVE';
      const areaParam = urlObj.searchParams.get('area')?.trim() || null;
      const rawLimit = parseInt(urlObj.searchParams.get('limit'), 10);
      const limit = Math.min(100, Math.max(1, isNaN(rawLimit) ? 20 : rawLimit));

      const validStatuses = ['ACTIVE', 'CLOSED', 'ALL'];
      const status = validStatuses.includes(statusParam) ? statusParam : 'ACTIVE';

      const warnings = getEAWarnings(db, { status, area: areaParam, limit });

      // Link active road status to each warning's associated_roads
      const stored = getStoredTelemetry();
      const nowMs = Date.now();
      const activeEvents = getActiveTelemetryEvents(db, nowMs);
      const eaWarningStates = getActiveEAWarningStatesMap(db);
      const roadNetwork = evaluateRoadNetwork(stored.measures, activeEvents, { nowMs, eaWarnings: eaWarningStates });

      const enrichedWarnings = warnings.map(w => {
        const associated = Array.isArray(w.associated_roads) ? w.associated_roads : [];
        const correlatedRoads = associated.map(roadKey => {
          const corridor = roadNetwork?.corridors?.[roadKey];
          if (!corridor) return null;
          return {
            asset_id: corridor.asset_id,
            name: corridor.name,
            current_status: corridor.status,
            crown_elevation_mAOD: corridor.crown_elevation_mAOD,
            clearance_m: corridor.clearance_m
          };
        }).filter(Boolean);

        return {
          ...w,
          correlated_roads: correlatedRoads
        };
      });

      const payload = {
        status: 'ok',
        count: enrichedWarnings.length,
        warnings: enrichedWarnings
      };

      const validation = validateApiWarningsPayload(payload);
      if (!validation.valid) {
        console.warn('[Contract Warning] /api/warnings:', validation.errors.join('; '));
      }

      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=60, s-maxage=60, stale-while-revalidate=120'
      });
      res.end(JSON.stringify(payload));
    } catch (err) {
      console.error('[API Warnings Error]', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'error', message: 'Failed to retrieve flood warnings' }));
    }
    return;
  }

  // API Route: Status with all 7 UI/UX Status Tokens & Weir Math
  if (pathname.startsWith('/api/status')) {
    let stored = getStoredTelemetry();
    const storedMeasureCount = Object.keys(stored.measures).length;

    if (storedMeasureCount === 0 || req.url.includes('refresh=true')) {
      await syncAllTelemetry();
      stored = getStoredTelemetry();
    } else if (storedMeasureCount < MEASURE_IDS.length) {
      const nowSyncMs = Date.now();
      if (nowSyncMs - lastIncompleteSyncAttemptMs >= INCOMPLETE_SYNC_COOLDOWN_MS) {
        lastIncompleteSyncAttemptMs = nowSyncMs;
        syncAllTelemetry().catch((err) => {
          console.warn('[SQLite Ingest Warning] Background incomplete-measure sync failed:', err.message);
        });
      }
    }

    const nowMs = Date.now();
    const tidalIntelligence = getTidalIntelligenceMemoized({ nowMs, stored });

    const measures = stored.measures;
    const hookbridgeStage = extractStationStage(measures, '52118');
    const curryMoorStage = extractStationStage(measures, '52127');
    const baltmoorStage = extractStationStage(measures, '52158');
    const northMoorStage = extractStationStage(measures, '52159');
    const monksUpStage = extractStationStage(measures, '52233');
    const huishStage = extractStationStage(measures, '52120');
    const midelneyStage = extractStationStage(measures, '52153');
    const dunballInlandStage = extractStationStage(measures, 'E9094');
    const seaStage = extractStationStage(measures, '52163');
    const isTideLocked = tidalIntelligence?.dunball_tide_lock
      ? (tidalIntelligence.dunball_tide_lock.status === 'TIDE_LOCKED')
      : (seaStage >= dunballInlandStage);
    const regime = getSeasonalRegime(new Date(nowMs));

    const hookbridgeOverspill = { ...evaluateSpillway(hookbridgeStage, curryMoorStage, HYDRO_THRESHOLDS.HOOKBRIDGE.CREST_MAOD), name: "Curry Moor System" };
    const athelneyOverspill = { ...evaluateSpillway(curryMoorStage, northMoorStage, ASSET_DEFINITIONS.cuts_road.crown_elevation_mAOD), name: "Athelney Spillway & Cuts Road" };
    const baltmoorOverspill = { ...evaluateSpillway(baltmoorStage, northMoorStage, HYDRO_THRESHOLDS.BALTMOOR.CREST_MAOD), name: "Northmoor & Saltmoor" };
    const huishEval = evaluateHuishEpiscopi(huishStage, regime.isSummer);
    const midelneyEval = evaluateMidelney(midelneyStage, monksUpStage);
    const confluenceEval = { name: "Langport Confluence", severity: Math.min(huishEval.severity, midelneyEval.severity) };

    const eaWarningsSummary = getEAWarningsSummary(db);
    const globalStat = aggregateGlobalStatus(
      [hookbridgeOverspill, athelneyOverspill, baltmoorOverspill, confluenceEval],
      isTideLocked,
      eaWarningsSummary
    );

    // Source active sessions directly from canonical telemetry_events ledger [RULE-ENT-01]
    const activeEvents = getActiveTelemetryEvents(db, nowMs);

    // Evaluate highway passability across 8 Somerset Levels corridors [Issue #12, Issue #39]
    const eaWarningStates = getActiveEAWarningStatesMap(db);
    const roadNetwork = evaluateRoadNetwork(measures, activeEvents, { nowMs, eaWarnings: eaWarningStates });
    const rainfallSnapshot = getRainfallTelemetrySnapshot(db, { nowMs, measures: stored.measures });
    const trajectorySummary = computeAllStationTrajectories(measures, { nowMs });

    const statusPayload = {
      status: "ok",
      source: "sqlite",
      system_timestamps: {
        client_poll_at: new Date(nowMs).toISOString(),
        db_synced_at: normalizeToIsoString(stored.db_synced_at),
        latest_ea_reading_at: normalizeToIsoString(stored.latest_ea_reading_at)
      },
      global_status: {
        counter_pill: globalStat.counterPill,
        banner_text: globalStat.bannerText,
        top_severity: globalStat.topSeverity,
        is_tide_locked: isTideLocked
      },
      active_events: activeEvents,
      ea_warnings: eaWarningsSummary,
      rainfall_summary: rainfallSnapshot.rainfall_summary,
      catchment_saturation: rainfallSnapshot.catchment_saturation,
      soil_groundwater_context: getSoilAndGroundwaterContext(db, { nowMs }),
      tidal_intelligence: tidalIntelligence,
      trajectories: trajectorySummary.stations,
      huish_cutoff_margin: trajectorySummary.huish_cutoff_margin,
      monks_clyse_headroom: trajectorySummary.monks_clyse_headroom,
      wave_lag: getWaveLagMemoized({
        nowMs,
        stored,
        tidalIntelligence,
        catchmentSaturation: rainfallSnapshot.catchment_saturation,
        trajectories: trajectorySummary.stations
      }),
      roads: roadNetwork,
      road_corridors: roadNetwork.corridors_list,
      station_flatline_hours: computeStationFlatlineHours(stored.measures, db),
      measures_summary: stored.measures_summary,
      measures: stored.measures
    };

    const statusValidation = validateApiStatusPayload(statusPayload);
    if (!statusValidation.valid) {
      console.error('[Contract Violation] /api/status:', statusValidation.errors);
      if (statusValidation.errors.some(e => e.includes('strictly prohibited'))) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'error', message: 'Domain contract violation: prohibited keys' }));
        return;
      }
    }

    res.writeHead(200, { 
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=60, s-maxage=60, stale-while-revalidate=120'
    });
    res.end(JSON.stringify(statusPayload));
    return;
  }

  if (pathname.startsWith('/api/')) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: "error", message: `API route '${pathname}' not found` }));
    return;
  }

  let reqFile = pathname === '/' ? 'index.html' : pathname;
  let safePath = (pathname === '/js/config/hydro_config.json')
    ? path.resolve(path.join(CATCHMENTS_DIR, 'somerset.json'))
    : path.resolve(path.join(PUBLIC_DIR, reqFile));

  if (!safePath.startsWith(PUBLIC_DIR) || safePath.startsWith(PARTIALS_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('403 Forbidden');
    return;
  }

  if (!fs.existsSync(safePath) && !path.extname(safePath)) {
    safePath = path.resolve(path.join(PUBLIC_DIR, 'index.html'));
  }

  const ext = path.extname(safePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const cacheControl = (ext === '.html') ? 'public, max-age=300' : ((ext === '.js' || ext === '.css') ? 'no-cache, must-revalidate' : 'public, max-age=86400');

  fs.readFile(safePath, (err, content) => {
    if (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('404 Not Found');
      } else {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('500 Internal Server Error');
      }
    } else {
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
    }
  });
});

let isShuttingDown = false;

/**
 * Executes a zero-downtime, graceful shutdown with passive WAL checkpointing for Litestream.
 * Drains in-flight async telemetry ingestion before closing the database handle.
 * 
 * @param {string} signal - The triggering OS signal (e.g. 'SIGTERM', 'SIGINT')
 */
export async function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[Lifecycle] Received ${signal}. Initiating graceful shutdown...`);

  // Stop background camera buffer worker
  if (cameraBufferWorker) {
    console.log('[Lifecycle] Stopping CameraBufferWorker...');
    cameraBufferWorker.stop();
  }

  // Stop accepting incoming HTTP traffic and wait up to 500ms for in-flight requests to complete
  await new Promise((resolve) => {
    const timeout = setTimeout(resolve, 500);
    server.close(() => {
      clearTimeout(timeout);
      console.log('[Lifecycle] HTTP server stopped accepting connections.');
      resolve();
    });
  });

  // Drain pending async sync tasks (up to 2500ms) [COND-SEC-04]
  const drainStart = Date.now();
  while ((isSyncRunning || isWarningSyncActive() || isCosmosBoreholeSyncActive()) && Date.now() - drainStart < 2500) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }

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
    console.log(`===================================================`);
    console.log(`Flood Telemetry Dashboard Server (SQLite Embedded WAL)`);
    console.log(`Running locally at: http://localhost:${PORT}`);
    console.log(`===================================================`);
  });
}

export {
  server,
  cameraBufferWorker,
  renderHtmlWithPartials,
  loadPartials,
  renderNav,
  getFooterPartial,
  renderSummaryMarkdown,
  MIME_TYPES,
  db,
  syncRainfallMeasure,
  ingestRainfallBatch,
  getRainfallMeasureIds,
  getRainfallTelemetrySnapshot,
  syncCosmosAndBoreholes,
  getSoilAndGroundwaterContext
};
