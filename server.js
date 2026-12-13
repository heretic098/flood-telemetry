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
  RAINGAUGE_PROVENANCE
} from './src/js/hydro_engine.js';

import {
  validateEAIngestPayload,
  validateApiStatusPayload,
  validateApiTopologyPayload,
  validateApiHistoryPayload,
  validateApiRainfallPayload,
  validateTidalIntelligence,
  validateSoilGroundwaterContext
} from './src/js/contracts/index.js';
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

const PAGE_META_MAP = {
  'index.html': {
    title: 'Somerset Levels Flood &amp; Infrastructure Status',
    description: 'Real-time river levels, emergency highway passability, spillways, pumping stations &amp; lowland moors telemetry for the Somerset Levels.',
    ogTitle: 'Somerset Levels Flood &amp; Infrastructure Status',
    ogDescription: 'Real-time river levels, highway passability, spillways, pumping stations &amp; lowland moors telemetry for the Somerset Levels.'
  },
  'roads.html': {
    title: 'Somerset Levels Road Network &amp; Access Status | Flood Telemetry',
    description: 'Real-time highway passability, flood gate statuses, and road clearance estimates for monitored Somerset Levels road corridors.',
    ogTitle: 'Somerset Levels Road Network &amp; Access Status | Flood Telemetry',
    ogDescription: 'Real-time highway passability, flood gate statuses, and road clearance estimates for monitored Somerset Levels road corridors.'
  },
  'topology.html': {
    title: 'River Network Topology Map | Somerset Levels Flood Status',
    description: 'Interactive topological schematic of the River Tone, River Parrett, and connected lowland moor basins across Somerset.',
    ogTitle: 'River Network Topology Map | Somerset Levels Flood Status',
    ogDescription: 'Interactive topological schematic of the River Tone, River Parrett, and connected lowland moor basins across Somerset.'
  },
  'rainfall.html': {
    title: 'Somerset Levels Catchment Rainfall &amp; Raingauges | Flood Telemetry',
    description: 'Live 15-minute tipping-bucket raingauge telemetry across 14 UK Environment Agency stations covering Somerset Levels upland headwaters and lowland moors.',
    ogTitle: 'Somerset Levels Catchment Rainfall &amp; Raingauges | Flood Telemetry',
    ogDescription: 'Live 15-minute tipping-bucket raingauge telemetry across 14 UK Environment Agency stations covering Somerset Levels upland headwaters and lowland moors.'
  },
  'methodology.html': {
    title: 'Methodology & Telemetry Provenance | Somerset Levels Flood Status',
    description: 'Hydrological methodology, hydraulic calculations, physical benchmarks and open data provenance for the Somerset Levels flood telemetry dashboard.',
    ogTitle: 'Methodology &amp; Telemetry Provenance | Somerset Levels Flood Status',
    ogDescription: 'Hydrological methodology, hydraulic calculations, physical benchmarks and open data provenance for the Somerset Levels flood telemetry dashboard.'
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
    .replaceAll('{{OG_DESCRIPTION}}', meta.ogDescription);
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
    await Promise.all([
      ...MEASURE_IDS.map(id => syncMeasure(id, limit, guardedFetch, dbInstance)),
      ...rainfallMeasureIds.map(id => syncMeasure(id, rainfallLimit, guardedFetch, dbInstance))
    ]);

    // Process canonical telemetry events & correlate camera keyframes (Issue #23)
    try {
      const stored = getStoredTelemetry(dbInstance);
      const decisions = processTelemetryEvents(dbInstance, stored);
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

    // Process EA Flood Alerts & Warnings (Issue #39)
    try {
      await pollAndProcessEAWarnings(dbInstance, guardedFetch);
    } catch (warnErr) {
      console.warn('[EA Warning Manager Warning] Failed to sync warnings:', warnErr.message);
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
    pollAndProcessEAWarnings(db).catch(err => {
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

/**
 * Generates real-time, human- and LLM-parsable Markdown briefing [Issue #32]
 * Adheres strictly to [RULE-HUM-01], [RULE-CALC-01], and [RULE-ENT-01].
 *
 * @param {object} stored - Stored telemetry payload from getStoredTelemetry()
 * @param {Database} dbInstance - SQLite database instance
 * @returns {string} Plain-text Markdown briefing
 */
function renderSummaryMarkdown(stored = getStoredTelemetry(), dbInstance = db) {
  const safeStored = (stored && typeof stored === 'object') ? stored : (getStoredTelemetry() || {});
  const measures = safeStored.measures || {};
  const hookbridgeStage = extractStationStage(measures, '52118');
  const curryMoorStage = extractStationStage(measures, '52127');
  const baltmoorStage = extractStationStage(measures, '52158');
  const northMoorStage = extractStationStage(measures, '52159');
  const monksUpStage = extractStationStage(measures, '52233');
  const monksDownStage = extractStationStage(measures, '52234');
  const beerwallStage = extractStationStage(measures, '52157');
  const dunballInlandStage = extractStationStage(measures, 'E9094');
  const seaStage = extractStationStage(measures, '52163');

  const now = new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const dbSyncedAt = normalizeToIsoString(safeStored.db_synced_at);
  const latestEaReadingAt = normalizeToIsoString(safeStored.latest_ea_reading_at);

  const isTideLocked = seaStage >= dunballInlandStage;
  // Monk's Leaze Clyse: same evaluator + thresholds as Dashboard/Topology (diversion trigger 7.20m, not the 4.20m concrete sill).
  const monksDownReadings = measures['52234-level-downstage-i-15_min-mAOD'];
  let monksDownFlatlined = false;
  let monksDownStale = false;
  if (Array.isArray(monksDownReadings) && monksDownReadings.length > 0) {
    const monksDownFreshness = evaluateStationFreshness(monksDownReadings, { nowMs, stationId: '52234' });
    monksDownFlatlined = monksDownFreshness.isFlatlined;
    monksDownStale = (monksDownFreshness.isStale && !monksDownFreshness.isFlatlined) || monksDownFreshness.isOffline;
  }
  const beerwallReadings = measures['52157-level-stage-i-15_min-mAOD'];
  const beerwallRates = Array.isArray(beerwallReadings) && beerwallReadings.length > 0
    ? computeStageRates(beerwallReadings)
    : { rate_1h_m_per_hr: null };
  const sowyEval = evaluateSowyChannel(
    monksUpStage,
    monksDownStage,
    HYDRO_THRESHOLDS.MONKS_LEAZE.TRIGGER_MAOD,
    {
      sillM: HYDRO_THRESHOLDS.MONKS_LEAZE.SILL_MAOD,
      minDeltaH: HYDRO_THRESHOLDS.MONKS_LEAZE.MIN_DELTA_H,
      isDownstreamFlatlined: monksDownFlatlined,
      isDownstreamStale: monksDownStale,
      beerwallRate1h: beerwallRates.rate_1h_m_per_hr,
      beerwallStage
    }
  );

  const regime = getSeasonalRegime(now);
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

  // Evaluate spillways according to canonical tripartite statuses [RULE-ENT-01]
  const evalSpillwayStatus = (stage, crest) => {
    if (stage >= crest) return 'OVERTOPPING';
    if (stage >= (crest - 0.15)) return 'NEAR_CREST';
    return 'SECURE';
  };

  const hookbridgeCrest = HYDRO_THRESHOLDS.HOOKBRIDGE.CREST_MAOD;
  const baltmoorCrest = HYDRO_THRESHOLDS.BALTMOOR.CREST_MAOD;
  const beerwallCrest = HYDRO_THRESHOLDS.BEERWALL.CREST_MAOD;
  const athelneyCrest = ASSET_DEFINITIONS.cuts_road?.crown_elevation_mAOD || 7.35;

  const hookbridgeStatus = evalSpillwayStatus(hookbridgeStage, hookbridgeCrest);
  const baltmoorStatus = evalSpillwayStatus(baltmoorStage, baltmoorCrest);
  const beerwallStatus = evalSpillwayStatus(beerwallStage, beerwallCrest);
  const athelneyStatus = evalSpillwayStatus(curryMoorStage, athelneyCrest);

  const formatClearance = (crest, stage) => {
    if (typeof stage !== 'number' || !Number.isFinite(stage)) return 'N/A';
    const diff = crest - stage;
    return diff >= 0 ? `+${diff.toFixed(2)}m clearance` : `+${Math.abs(diff).toFixed(2)}m over crest`;
  };

  // Evaluate polders according to canonical tripartite statuses [RULE-ENT-01]
  const cmDef = ASSET_DEFINITIONS.curry_moor;
  const curryMoorDuty = regime.isSummer ? cmDef.duty_pump_summer_mAOD : cmDef.duty_pump_winter_mAOD;
  const curryMoorStatus = curryMoorStage >= cmDef.critical_mAOD ? 'CRITICAL'
    : (curryMoorStage >= cmDef.mobile_active_mAOD ? 'MOBILE_ACTIVE'
      : (curryMoorStage >= cmDef.mobile_ordered_mAOD ? 'MOBILE_ORDERED'
        : (curryMoorStage >= curryMoorDuty ? 'DUTY_PUMPING' : 'STANDBY')));

  const nmDef = ASSET_DEFINITIONS.northmoor;
  const northMoorDuty = regime.isSummer ? nmDef.duty_pump_summer_mAOD : nmDef.duty_pump_winter_mAOD;
  const northMoorStatus = northMoorStage >= nmDef.critical_mAOD ? 'CRITICAL'
    : (northMoorStage >= nmDef.mobile_active_mAOD ? 'MOBILE_ACTIVE'
      : (northMoorStage >= nmDef.mobile_ordered_mAOD ? 'MOBILE_ORDERED'
        : (northMoorStage >= northMoorDuty ? 'DUTY_PUMPING' : 'STANDBY')));

  const dunballStatus = isTideLocked ? 'TIDE_LOCKED' : 'DISCHARGING';
  const monksStatus = sowyEval.status;

  // Road Corridor Lines
  const roadRows = (roadNetwork.corridors_list || []).map(r => {
    const crown = (typeof r.crown_elevation_mAOD === 'number' && Number.isFinite(r.crown_elevation_mAOD))
      ? `${r.crown_elevation_mAOD.toFixed(2)} mAOD` : 'N/A';
    const stage = (typeof r.stage_mAOD === 'number' && Number.isFinite(r.stage_mAOD))
      ? `${r.stage_mAOD.toFixed(2)} mAOD` : 'N/A';
    return `| ${r.name} | **${r.status}** | ${stage} | ${crown} | ${r.clearance_text || 'N/A'} | ${r.momentum_text || 'Steady'} | ${r.driving_station_label || r.primary_station} |`;
  }).join('\n');

  const soilCtx = getSoilAndGroundwaterContext(dbInstance, { nowMs });
  const satCtx = getCatchmentSaturationSnapshot(dbInstance, { nowMs, measures: safeStored.measures });
  const satSummaryText = satCtx.is_cold_start
    ? `Partial Window (${satCtx.window_days_available}/30 valid days; regime suppressed — paired with upland baseflow)`
    : `${satCtx.regime} (${satCtx.api_30_mm.toFixed(1)} mm; ${satCtx.window_days_available}/30d observed${satCtx.is_normalized ? ', weight-normalized' : ''})`;
  const cosmosSummaryLines = (soilCtx.cosmos_uk?.sites || []).map(s => {
    const vwc = typeof s.latest_vwc_pct === 'number' ? `${s.latest_vwc_pct.toFixed(1)}% VWC` : 'VWC N/A';
    const pe = typeof s.latest_pe_mm_day === 'number' ? `${s.latest_pe_mm_day.toFixed(1)} mm/day PE` : 'PE N/A';
    const dt = s.latest_observed_date ? s.latest_observed_date.slice(0, 10) : 'Pending sync';
    return `- **${s.name} (${s.site_id}):** ${vwc}, ${pe} (${dt}; ${s.is_stale ? 'stale/cached' : 'observed'})`;
  }).join('\n');
  const boreholeSummaryLines = (soilCtx.dorset_boreholes?.stations || []).map(b => {
    const lvl = typeof b.level_mAOD === 'number' ? `${b.level_mAOD.toFixed(2)} mAOD` : 'N/A';
    return `- **${b.name} (${b.station_id}):** ${lvl} (${b.range_band})`;
  }).join('\n');

  return `# Somerset Levels & Moors Flood Telemetry — Live Situation Report

> Generated: ${nowIso} | DB Synced: ${dbSyncedAt} | Latest EA Reading: ${latestEaReadingAt}

> [!IMPORTANT]
> **Non-Reliance & Epistemic Humility Notice ([RULE-HUM-01]):**
> Highway passability, infrastructure operational statuses, 6h/1h linear rate trajectory runways (linear rate estimate, not a flood forecast), API_30 30-Day Weighted Rainfall (prior observed rainfall index only — does not measure soil moisture or evaporation; not a flood forecast or warning), and Met Office 1 km rain radar context are mathematical inferences or past-observation indices from third-party telemetry (Environment Agency OGL v3.0, UKCEH COSMOS-UK OGL v3.0, Met Office CC BY-SA 4.0). These metrics DO NOT constitute flood forecasts, official flood warnings, or visual on-the-ground confirmation; under UK law (*Hedley Byrne*), no duty of care is assumed. Local surface water ponding, road debris, police closures, or council gate actions may exist independently of sensor readings. Never drive through floodwater.

## Catchment Overview
- **Seasonal Penning Regime:** ${regime.label}
- **Road Network Status:** ${roadNetwork.summary_badge ? roadNetwork.summary_badge.label : 'Active'}
- **Tidal Lock Status:** **${dunballStatus}** (${isTideLocked ? 'Sea flap doors closed against Bristol Channel high tide' : 'Gravity outfall actively discharging into Parrett Estuary'})
- **Active Canonical Event Sessions:** ${activeEvents.length > 0 ? activeEvents.map(e => `${e.asset_id} (${e.to_state})`).join(', ') : 'None (All systems within nominal boundaries)'}

## Highway Corridor Passability (8 Monitored Corridors)
| Corridor | Status | Current Stage | Crown Elev | Clearance | Trend | Monitoring Station |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
${roadRows}

## Spillway Weirs & Relief Channels
| Spillway Asset | Status | Current Stage | Crest Elevation | Clearance | Primary Pathway |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Hookbridge Spillway | **${hookbridgeStatus}** | ${hookbridgeStage.toFixed(2)} mAOD | ${hookbridgeCrest.toFixed(2)} mAOD | ${formatClearance(hookbridgeCrest, hookbridgeStage)} | River Tone → Curry Moor Polder Basin |
| Athelney Spillway & Cuts Rd | **${athelneyStatus}** | ${curryMoorStage.toFixed(2)} mAOD | ${athelneyCrest.toFixed(2)} mAOD | ${formatClearance(athelneyCrest, curryMoorStage)} | Curry Moor → Cuts Road Carriageway |
| Baltmoor Wall Spillway | **${baltmoorStatus}** | ${baltmoorStage.toFixed(2)} mAOD | ${baltmoorCrest.toFixed(2)} mAOD | ${formatClearance(baltmoorCrest, baltmoorStage)} | River Parrett → Northmoor Polder Basin |
| Beer Wall Spillway | **${beerwallStatus}** | ${beerwallStage.toFixed(2)} mAOD | ${beerwallCrest.toFixed(2)} mAOD | ${formatClearance(beerwallCrest, beerwallStage)} | Sowy Relief Channel → King's Sedgemoor Drain |
| Monk's Leaze Clyse Sluice | **${monksStatus}** | Up: ${monksUpStage.toFixed(2)} mAOD / Down: ${monksDownStage.toFixed(2)} mAOD | Diversion Trigger: ${HYDRO_THRESHOLDS.MONKS_LEAZE.TRIGGER_MAOD.toFixed(2)} mAOD | Δh: ${(monksUpStage - monksDownStage).toFixed(2)}m | Parrett Relief Diversion into Sowy Channel |

## Lowland Storage Polder Basins
| Polder Basin | Operational State | Water Stage | Basin Floor | Critical Level | Operational Trigger Context |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Curry Moor Basin (52127) | **${curryMoorStatus}** | ${curryMoorStage.toFixed(2)} mAOD | 2.10 mAOD | 6.50 mAOD | Inferred from moor water stage relative to the EA Somerset Levels Trigger Point Plan. |
| Northmoor Basin (52159) | **${northMoorStatus}** | ${northMoorStage.toFixed(2)} mAOD | 1.80 mAOD | 5.60 mAOD | Inferred from moor water stage relative to the EA Somerset Levels Trigger Point Plan. |

## Estuarine Sea Outfall (Dunball Clyse)
- **Tidal Gate State:** **${dunballStatus}**
- **Parrett Estuary Stage (52163):** ${seaStage.toFixed(2)} mAOD
- **Inland King's Sedgemoor Drain Stage (E9094):** ${dunballInlandStage.toFixed(2)} mAOD
- **Hydrostatic Differential Head:** ${(dunballInlandStage - seaStage).toFixed(2)}m (${isTideLocked ? 'Sea stage higher than drain; gravity flapper closed to prevent estuarine backflow' : 'Inland stage higher than sea; gravity discharge active'})

## Soil Moisture & Regional Chalk Borehole Context (OGL v3.0)
- **30-Day Weighted Rainfall (API_30, k=0.90, Basin_4z):** ${satSummaryText} *(Prior observed rainfall index only — ignores soil moisture & evaporation; not a flood forecast or warning)*
- *UKCEH COSMOS-UK Attribution & Caveat:* Contains UKCEH COSMOS-UK data © UK Centre for Ecology and Hydrology (supported by NERC NE/R016429/1 (UK-SCAPE), OGL v3.0). Last 10 days unchecked / subject to routine UKCEH weekly quality control checks (TADHM Tadham Moor excluded: inactive).
- *EA Boreholes & Telemetry Attribution:* Contains Environment Agency data © Crown copyright and database right 2026 (OGL v3.0).
${cosmosSummaryLines}
${boreholeSummaryLines}

## Official Authorities & Emergency Information
- Travel Somerset Road Closures & Live Traffic: https://www.travelsomerset.co.uk
- UK Environment Agency Flood Warnings: https://check-for-flooding.service.gov.uk
- Environment Agency Floodline: 0345 988 1188 (24-hour service)
- Somerset Council Emergency Planning: https://www.somerset.gov.uk
- Platform Documentation: https://floodtelemetry.uk/llms.txt
- Full Machine Reference: https://floodtelemetry.uk/llms-full.txt
`;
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

  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  let pathname = urlObj.pathname;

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

  // API Route: Live Plain-Text / Markdown Briefing [Issue #32]
  if (pathname === '/api/summary.md' || pathname === '/status.txt') {
    const stored = getStoredTelemetry();
    const markdown = renderSummaryMarkdown(stored, db);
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
    const tidalIntelligence = getTidalIntelligenceMemoized({ nowMs, stored });
    const catchmentSaturation = getCatchmentSaturationSnapshot(db, { nowMs, measures: stored.measures });
    const trajectorySummary = computeAllStationTrajectories(stored.measures, { nowMs });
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

  // API Route: Canonical Telemetry Events Ledger (Phase 4) + Unified Chronological Timeline (Issue #91)
  if (pathname === '/api/events' || pathname === '/api/events/') {
    try {
      const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const statusParam = urlObj.searchParams.get('status')?.trim()?.toUpperCase() || null;
      const assetIdParam = urlObj.searchParams.get('asset_id')?.trim()?.toLowerCase() || null;
      const categoryParam = urlObj.searchParams.get('category')?.trim()?.toLowerCase() || 'all';
      const limitParam = urlObj.searchParams.get('limit');
      const parsedLimit = Math.min(100, Math.max(1, parseInt(limitParam, 10) || 25));

      const events = getTelemetryEvents(db, {
        status: statusParam,
        asset_id: assetIdParam,
        limit: limitParam
      });

      const nowMs = Date.now();
      const stored = getStoredTelemetry();
      const physicalTimelineItems = events.map(ev => ({
        ...ev,
        item_kind: 'telemetry_event',
        category: 'physical',
        timestamp: ev.start_time
      }));

      const includeSecondaryStreams = !assetIdParam && statusParam !== 'CLOSED';
      const eaTimelineItems = !assetIdParam
        ? buildEAWarningsTimelineEntries(db, { limit: parsedLimit })
            .filter(item => !statusParam || String(item.status || '').toUpperCase() === statusParam)
        : [];
      const precursorItems = includeSecondaryStreams
        ? evaluateHydrographPrecursors(stored?.measures || {}, { nowMs })
        : [];

      let timeline = [...physicalTimelineItems, ...eaTimelineItems, ...precursorItems];
      if (categoryParam === 'ea') {
        timeline = timeline.filter(item => item.category === 'ea');
      } else if (categoryParam === 'physical') {
        timeline = timeline.filter(item => item.category === 'physical' || item.category === 'precursor');
      }
      timeline.sort((a, b) => new Date(b.timestamp || 0).getTime() - new Date(a.timestamp || 0).getTime());
      timeline = timeline.slice(0, parsedLimit);

      const cacheHeader = (statusParam === 'CLOSED')
        ? 'public, max-age=300'
        : 'no-cache, no-store, must-revalidate';

      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': cacheHeader
      });
      res.end(JSON.stringify({
        status: 'ok',
        count: events.length,
        events,
        timeline_count: timeline.length,
        timeline
      }));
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
