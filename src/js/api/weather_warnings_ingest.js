/**
 * Met Office NSWWS Weather Warnings Ingestion, Pure-JS Spatial Overlap & Snapshot Module (Issue #81)
 *
 * Strictly segregated from EA OGL v3.0 flood warnings, Met Office CC BY-SA 4.0 radar,
 * and civil `telemetry_events` state machines ([RULE-PROV-01], [RULE-ENT-01], [RULE-CALC-01]).
 * Zero external npm dependencies ([RULE-DEP-01]).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  appendCausalChangelogStep,
  buildContextSnapshot,
  hasCausalChangelogTables,
  toUtcIso,
  upsertEpisodeState
} from '../causal_episodes.js';
import { validateWeatherWarningsPayload } from '../contracts/api_weather_warnings_schema.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_GRID_MAP_PATH = path.resolve(__dirname, '../../../data/radar_catchment_grid_map.json');

export const MET_OFFICE_NSWWS_FEED_URL = 'https://data.hub.api.metoffice.gov.uk/nswws/v1.1/objects/feed';
export const MET_OFFICE_NSWWS_ALLOWED_HOST = 'data.hub.api.metoffice.gov.uk';
export const MET_OFFICE_PUBLIC_HOSTS = Object.freeze([
  'weather.metoffice.gov.uk',
  'www.metoffice.gov.uk'
]);
export const MAX_NSWWS_RESPONSE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_NSWWS_TIMEOUT_MS = 10000;
export const MAX_ATOM_ENTRIES = 500;

export const OVERLAP_MIN_ZONE_COVERAGE_PCT = 5.0;
export const OVERLAP_MIN_BASIN_KM2 = 15.0;

export const SOMERSET_OVERLAP_ZONES = Object.freeze([
  Object.freeze({ zone_id: 'tone_upland', label: 'River Tone Upland', catchment_id: 'somerset' }),
  Object.freeze({ zone_id: 'parrett_upland', label: 'River Parrett & Yeo Upland', catchment_id: 'somerset' }),
  Object.freeze({ zone_id: 'isle_upland', label: 'River Isle Upland', catchment_id: 'somerset' }),
  Object.freeze({ zone_id: 'moors_lowland', label: 'Lowland Moors & Sowy/KSD', catchment_id: 'somerset' })
]);

export const HYDROLOGICAL_HAZARDS = Object.freeze([
  'Rain',
  'Thunderstorms',
  'Wind',
  'Snow',
  'Ice'
]);

export const NSWWS_PROVENANCE = Object.freeze({
  authority: 'UK Met Office Weather DataHub (NSWWS Warnings API v1)',
  source_url: MET_OFFICE_NSWWS_FEED_URL,
  licence: 'Met Office Weather DataHub Terms',
  attribution: 'Powered by Met Office data',
  is_civil_state_machine_entity: false,
  overlap_method: 'OSGB36 (EPSG:27700) to WGS84 (EPSG:4326) Helmert transform over 1,770 Somerset 1 km basin cells',
  min_zone_coverage_pct: OVERLAP_MIN_ZONE_COVERAGE_PCT,
  min_basin_overlap_km2: OVERLAP_MIN_BASIN_KM2
});

export const WEATHER_WARNINGS_DDL = `
CREATE TABLE IF NOT EXISTS weather_warnings (
  catchment_id TEXT NOT NULL DEFAULT 'somerset',
  warning_id TEXT NOT NULL,
  feed_entry_id TEXT,
  feed_updated_at TEXT,
  content_hash TEXT,
  warning_level TEXT NOT NULL CHECK(warning_level IN ('YELLOW', 'AMBER', 'RED')),
  normalized_severity INTEGER NOT NULL CHECK(normalized_severity BETWEEN 1 AND 3),
  hazards_json TEXT NOT NULL DEFAULT '[]',
  raw_weather_type TEXT,
  is_dual_hazard INTEGER NOT NULL DEFAULT 0 CHECK(is_dual_hazard IN (0, 1)),
  warning_status TEXT NOT NULL CHECK(warning_status IN ('ACTIVE', 'CANCELLED', 'EXPIRED', 'CLEARED')),
  temporal_status TEXT NOT NULL DEFAULT 'ACTIVE_NOW' CHECK(temporal_status IN ('ACTIVE_NOW', 'UPCOMING', 'EXPIRED', 'CANCELLED')),
  headline TEXT NOT NULL,
  summary TEXT,
  impact TEXT,
  likelihood TEXT,
  affected_regions_json TEXT NOT NULL DEFAULT '[]',
  affected_zones_json TEXT NOT NULL DEFAULT '[]',
  zone_coverage_json TEXT NOT NULL DEFAULT '{}',
  max_zone_coverage_pct REAL NOT NULL DEFAULT 0,
  basin_overlap_km2 REAL NOT NULL DEFAULT 0,
  valid_from TEXT NOT NULL,
  valid_to TEXT NOT NULL,
  issued_at TEXT,
  public_url TEXT,
  geojson_url TEXT,
  geometry_json TEXT,
  last_seen_at TEXT NOT NULL,
  cleared_at TEXT,
  ingested_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (catchment_id, warning_id)
);

CREATE INDEX IF NOT EXISTS idx_weather_warnings_status_valid
  ON weather_warnings(catchment_id, warning_status, valid_to DESC);

CREATE INDEX IF NOT EXISTS idx_weather_warnings_valid_from
  ON weather_warnings(valid_from ASC);

CREATE INDEX IF NOT EXISTS idx_weather_warnings_severity
  ON weather_warnings(normalized_severity DESC, valid_from ASC);
`.trim();

export const WEATHER_WARNING_REVISIONS_DDL = `
CREATE TABLE IF NOT EXISTS weather_warning_revisions (
  catchment_id TEXT NOT NULL,
  warning_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  transition_type TEXT NOT NULL,
  warning_level TEXT NOT NULL,
  valid_from TEXT,
  valid_to TEXT,
  headline TEXT,
  description TEXT,
  what_to_expect_json TEXT,
  impact_level TEXT,
  likelihood_level TEXT,
  max_zone_coverage_pct REAL,
  basin_overlap_km2 REAL,
  PRIMARY KEY (catchment_id, warning_id, content_hash)
);

CREATE INDEX IF NOT EXISTS idx_weather_warning_revisions_warning
  ON weather_warning_revisions(catchment_id, warning_id, observed_at ASC);
`.trim();

// Module-level conditional HTTP + entry cache (reset via resetWeatherWarningsPollerState)
const feedValidatorsCache = new Map();
const entryMetaCache = new Map();
let isWeatherWarningSyncRunning = false;
let cachedSomersetGridCells = null;

/**
 * Resets in-memory poller caches and concurrency guard (for hermetic tests).
 */
export function resetWeatherWarningsPollerState() {
  feedValidatorsCache.clear();
  entryMetaCache.clear();
  isWeatherWarningSyncRunning = false;
}

/**
 * Returns whether the NSWWS warnings sync is currently running.
 */
export function isWeatherWarningSyncActive() {
  return isWeatherWarningSyncRunning;
}

/**
 * Raw-text sanitizer: strips ASCII control chars and trims to maxLength.
 * Never HTML-escapes in storage; renderers escape at output time.
 *
 * @param {any} raw
 * @param {number} [maxLength=2048]
 * @returns {string}
 */
export function sanitizeText(raw, maxLength = 2048) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .trim()
    .slice(0, maxLength);
}

/**
 * Enforces strict HTTPS SSRF allowlist on Met Office DataHub API URLs.
 *
 * @param {string} urlStr
 * @returns {URL}
 */
export function validateMetOfficeApiUrl(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr.trim()) {
    throw new Error('SSRF Blocked: Missing Met Office API URL');
  }
  const parsed = new URL(urlStr.trim());
  if (parsed.protocol !== 'https:' || parsed.hostname !== MET_OFFICE_NSWWS_ALLOWED_HOST) {
    throw new Error(`SSRF Blocked: Unapproved protocol '${parsed.protocol}' or host '${parsed.hostname}'`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('SSRF Blocked: Embedded credentials in URL are prohibited');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new Error(`SSRF Blocked: Non-standard port '${parsed.port}' is prohibited`);
  }
  if (!/^\/(?:warnings|nswws|v1)\//i.test(parsed.pathname)) {
    throw new Error(`SSRF Blocked: Unapproved API path '${parsed.pathname}'`);
  }
  return parsed;
}

function scrubSecret(message, secret) {
  const text = String(message ?? '');
  if (!secret || typeof secret !== 'string' || secret.length < 4) return text;
  return text.split(secret).join('[REDACTED]');
}

/**
 * Validates public-facing Met Office warning URLs. Returns sanitized href or null.
 *
 * @param {any} urlStr
 * @returns {string|null}
 */
export function validatePublicMetOfficeUrl(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr.trim()) return null;
  try {
    const parsed = new URL(urlStr.trim());
    if (parsed.protocol !== 'https:') return null;
    if (!MET_OFFICE_PUBLIC_HOSTS.includes(parsed.hostname)) return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.port && parsed.port !== '443') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Converts OSGB36 British National Grid (EPSG:27700) easting/northing in metres
 * to WGS84 (EPSG:4326) decimal degrees via Airy 1830 Transverse Mercator inversion
 * and 7-parameter Helmert transformation.
 *
 * @param {number} easting
 * @param {number} northing
 * @returns {{ lat: number, lon: number }}
 */
export function osgb36ToWgs84(easting, northing) {
  if (!Number.isFinite(easting) || !Number.isFinite(northing)) {
    throw new TypeError('osgb36ToWgs84 requires finite easting and northing values');
  }

  // Airy 1830 ellipsoid + National Grid constants
  const aAiry = 6377563.396;
  const bAiry = 6356256.909;
  const F0 = 0.9996012717;
  const phi0 = (49 * Math.PI) / 180;
  const lam0 = (-2 * Math.PI) / 180;
  const N0 = -100000;
  const E0 = 400000;
  const e2Airy = 1 - (bAiry * bAiry) / (aAiry * aAiry);
  const n = (aAiry - bAiry) / (aAiry + bAiry);
  const n2 = n * n;
  const n3 = n2 * n;

  // Iteratively recover OSGB36 latitude phi from northing
  let phi = phi0;
  let M = 0;
  for (let i = 0; i < 20; i++) {
    phi = (northing - N0 - M) / (aAiry * F0) + phi;
    const Ma = (1 + n + (5 / 4) * n2 + (5 / 4) * n3) * (phi - phi0);
    const Mb = (3 * n + 3 * n2 + (21 / 8) * n3) * Math.sin(phi - phi0) * Math.cos(phi + phi0);
    const Mc = ((15 / 8) * n2 + (15 / 8) * n3) * Math.sin(2 * (phi - phi0)) * Math.cos(2 * (phi + phi0));
    const Md = (35 / 24) * n3 * Math.sin(3 * (phi - phi0)) * Math.cos(3 * (phi + phi0));
    M = bAiry * F0 * (Ma - Mb + Mc - Md);
    if (Math.abs(northing - N0 - M) < 1e-5) break;
  }

  const sinPhi = Math.sin(phi);
  const cosPhi = Math.cos(phi);
  const tanPhi = Math.tan(phi);
  const sin2Phi = sinPhi * sinPhi;
  const tan2Phi = tanPhi * tanPhi;
  const tan4Phi = tan2Phi * tan2Phi;
  const tan6Phi = tan4Phi * tan2Phi;
  const secPhi = 1 / cosPhi;

  const nu = (aAiry * F0) / Math.sqrt(1 - e2Airy * sin2Phi);
  const rho = (aAiry * F0 * (1 - e2Airy)) / Math.pow(1 - e2Airy * sin2Phi, 1.5);
  const eta2 = nu / rho - 1;

  const dE = easting - E0;
  const VII = tanPhi / (2 * rho * nu);
  const VIII = (tanPhi / (24 * rho * Math.pow(nu, 3))) * (5 + 3 * tan2Phi + eta2 - 9 * tan2Phi * eta2);
  const IX = (tanPhi / (720 * rho * Math.pow(nu, 5))) * (61 + 90 * tan2Phi + 45 * tan4Phi);
  const X = secPhi / nu;
  const XI = (secPhi / (6 * Math.pow(nu, 3))) * (nu / rho + 2 * tan2Phi);
  const XII = (secPhi / (120 * Math.pow(nu, 5))) * (5 + 28 * tan2Phi + 24 * tan4Phi);
  const XIIA = (secPhi / (5040 * Math.pow(nu, 7))) * (61 + 662 * tan2Phi + 1320 * tan4Phi + 720 * tan6Phi);

  const dE2 = dE * dE;
  const dE3 = dE2 * dE;
  const dE4 = dE3 * dE;
  const dE5 = dE4 * dE;
  const dE6 = dE5 * dE;
  const dE7 = dE6 * dE;

  const latOsgb = phi - VII * dE2 + VIII * dE4 - IX * dE6;
  const lonOsgb = lam0 + X * dE - XI * dE3 + XII * dE5 - XIIA * dE7;

  // OSGB36 geodetic -> geocentric Cartesian (H = 0)
  const sinLatO = Math.sin(latOsgb);
  const cosLatO = Math.cos(latOsgb);
  const nuO = aAiry / Math.sqrt(1 - e2Airy * sinLatO * sinLatO);
  const x1 = nuO * cosLatO * Math.cos(lonOsgb);
  const y1 = nuO * cosLatO * Math.sin(lonOsgb);
  const z1 = (1 - e2Airy) * nuO * sinLatO;

  // 7-parameter Helmert transform (OSGB36 -> WGS84)
  const tx = 446.448;
  const ty = -125.157;
  const tz = 542.060;
  const s = -20.4894e-6;
  const rx = (0.1502 / 3600) * (Math.PI / 180);
  const ry = (0.2470 / 3600) * (Math.PI / 180);
  const rz = (0.8421 / 3600) * (Math.PI / 180);

  const x2 = tx + (1 + s) * x1 - rz * y1 + ry * z1;
  const y2 = ty + rz * x1 + (1 + s) * y1 - rx * z1;
  const z2 = tz - ry * x1 + rx * y1 + (1 + s) * z1;

  // Geocentric Cartesian -> WGS84 geodetic
  const aWgs = 6378137.0;
  const bWgs = 6356752.3141;
  const e2Wgs = 1 - (bWgs * bWgs) / (aWgs * aWgs);
  const p = Math.sqrt(x2 * x2 + y2 * y2);

  let latWgs = Math.atan2(z2, p * (1 - e2Wgs));
  for (let i = 0; i < 20; i++) {
    const sinL = Math.sin(latWgs);
    const nuW = aWgs / Math.sqrt(1 - e2Wgs * sinL * sinL);
    const nextLat = Math.atan2(z2 + e2Wgs * nuW * sinL, p);
    if (Math.abs(nextLat - latWgs) < 1e-12) {
      latWgs = nextLat;
      break;
    }
    latWgs = nextLat;
  }
  const lonWgs = Math.atan2(y2, x2);

  return {
    lat: (latWgs * 180) / Math.PI,
    lon: (lonWgs * 180) / Math.PI
  };
}

/**
 * Loads and caches WGS84 cell centroids for all 1,770 active 1 km Somerset cells.
 *
 * @param {string} [gridMapPath]
 * @returns {{ bbox: object, total_cells: number, zones: Record<string, object>, cells: Array<{ zone_id: string, row: number, col: number, easting: number, northing: number, lat: number, lon: number }> }}
 */
export function loadSomersetGridCellsWgs84(gridMapPath = DEFAULT_GRID_MAP_PATH) {
  if (gridMapPath === DEFAULT_GRID_MAP_PATH && cachedSomersetGridCells) {
    return cachedSomersetGridCells;
  }

  const raw = JSON.parse(fs.readFileSync(gridMapPath, 'utf8'));
  const bbox = raw.bbox;
  const cellSize = bbox.cell_size_m;
  const zones = {};
  const cells = [];

  for (const cfg of SOMERSET_OVERLAP_ZONES) {
    const zoneData = raw.zones?.[cfg.zone_id];
    const zoneCells = Array.isArray(zoneData?.cells) ? zoneData.cells : [];
    zones[cfg.zone_id] = {
      zone_id: cfg.zone_id,
      label: zoneData?.label || cfg.label,
      catchment_id: cfg.catchment_id,
      total_cells: zoneCells.length,
      area_km2: zoneCells.length * (cellSize / 1000) * (cellSize / 1000)
    };
    for (const [r, c] of zoneCells) {
      const easting = bbox.min_easting_m + (c + 0.5) * cellSize;
      const northing = bbox.max_northing_m - (r + 0.5) * cellSize;
      const { lat, lon } = osgb36ToWgs84(easting, northing);
      cells.push({ zone_id: cfg.zone_id, row: r, col: c, easting, northing, lat, lon });
    }
  }

  const result = {
    bbox,
    cell_area_km2: (cellSize / 1000) * (cellSize / 1000),
    total_cells: cells.length,
    zones,
    cells
  };

  if (gridMapPath === DEFAULT_GRID_MAP_PATH) {
    cachedSomersetGridCells = result;
  }
  return result;
}

function computeRingBbox(ring) {
  let minLon = Infinity;
  let minLat = Infinity;
  let maxLon = -Infinity;
  let maxLat = -Infinity;
  for (let i = 0; i < ring.length; i++) {
    const pt = ring[i];
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const lon = pt[0];
    const lat = pt[1];
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  if (!Number.isFinite(minLon)) return null;
  return [minLon, minLat, maxLon, maxLat];
}

function pointInRing(lon, lat, ring, bbox) {
  if (!bbox || lon < bbox[0] || lon > bbox[2] || lat < bbox[1] || lat > bbox[3]) {
    return false;
  }
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const pi = ring[i];
    const pj = ring[j];
    if (!Array.isArray(pi) || !Array.isArray(pj) || pi.length < 2 || pj.length < 2) continue;
    const xi = pi[0];
    const yi = pi[1];
    const xj = pj[0];
    const yj = pj[1];
    if (!Number.isFinite(xi) || !Number.isFinite(yi) || !Number.isFinite(xj) || !Number.isFinite(yj)) {
      continue;
    }
    const intersects = ((yi > lat) !== (yj > lat))
      && (lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi);
    if (intersects) inside = !inside;
  }
  return inside;
}

function sanitizeRingVertices(ring) {
  if (!Array.isArray(ring)) return [];
  const clean = [];
  for (let i = 0; i < ring.length; i++) {
    const pt = ring[i];
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const lon = pt[0];
    const lat = pt[1];
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    clean.push([lon, lat]);
  }
  return clean;
}

function normalizePolygons(geoJson) {
  const polygons = [];
  const pushGeometry = (geom) => {
    if (!geom || typeof geom !== 'object') return;
    if (geom.type === 'Polygon' && Array.isArray(geom.coordinates) && geom.coordinates.length > 0) {
      polygons.push(geom.coordinates);
    } else if (geom.type === 'MultiPolygon' && Array.isArray(geom.coordinates)) {
      for (const poly of geom.coordinates) {
        if (Array.isArray(poly) && poly.length > 0) polygons.push(poly);
      }
    } else if (geom.type === 'GeometryCollection' && Array.isArray(geom.geometries)) {
      for (const g of geom.geometries) pushGeometry(g);
    }
  };

  if (!geoJson || typeof geoJson !== 'object') return [];
  if (geoJson.type === 'Feature') {
    pushGeometry(geoJson.geometry);
  } else if (geoJson.type === 'FeatureCollection' && Array.isArray(geoJson.features)) {
    for (const f of geoJson.features) {
      if (f && f.geometry) pushGeometry(f.geometry);
    }
  } else {
    pushGeometry(geoJson);
  }

  return polygons
    .map((rings) => {
      const outer = sanitizeRingVertices(rings[0]);
      if (outer.length < 3) return null;
      const outerBbox = computeRingBbox(outer);
      if (!outerBbox) return null;
      const holes = [];
      for (let h = 1; h < rings.length; h++) {
        const hole = sanitizeRingVertices(rings[h]);
        if (hole.length < 3) continue;
        const holeBbox = computeRingBbox(hole);
        if (holeBbox) holes.push({ ring: hole, bbox: holeBbox });
      }
      return { outer, outerBbox, holes };
    })
    .filter(Boolean);
}

/**
 * Pure-JS point-in-GeoJSON test supporting Polygon/MultiPolygon with interior holes
 * and bounding-box pre-filtering.
 *
 * @param {number} lon
 * @param {number} lat
 * @param {object} geoJson
 * @returns {boolean}
 */
export function pointInGeoJson(lon, lat, geoJson) {
  const prepared = Array.isArray(geoJson) ? geoJson : normalizePolygons(geoJson);
  for (let i = 0; i < prepared.length; i++) {
    const poly = prepared[i];
    if (!pointInRing(lon, lat, poly.outer, poly.outerBbox)) continue;
    let inHole = false;
    for (let h = 0; h < poly.holes.length; h++) {
      const hole = poly.holes[h];
      if (pointInRing(lon, lat, hole.ring, hole.bbox)) {
        inHole = true;
        break;
      }
    }
    if (!inHole) return true;
  }
  return false;
}

/**
 * Computes Somerset 4-zone coverage percentages and total basin overlap area (km²)
 * for a GeoJSON Polygon/MultiPolygon/Feature/FeatureCollection.
 * Applies the edge-clip gate: `max_zone_coverage_pct >= 5.0 || basin_overlap_km2 >= 15.0`.
 *
 * @param {object} geoJson
 * @param {object} [gridCellsData]
 * @returns {object}
 */
export function computeSomersetOverlap(geoJson, gridCellsData = null) {
  const grid = gridCellsData || loadSomersetGridCellsWgs84();
  const preparedPolys = normalizePolygons(geoJson);

  // Combined bounding box across all polygons for fast basin pre-filter
  let minLon = Infinity;
  let minLat = Infinity;
  let maxLon = -Infinity;
  let maxLat = -Infinity;
  for (const poly of preparedPolys) {
    if (poly.outerBbox[0] < minLon) minLon = poly.outerBbox[0];
    if (poly.outerBbox[1] < minLat) minLat = poly.outerBbox[1];
    if (poly.outerBbox[2] > maxLon) maxLon = poly.outerBbox[2];
    if (poly.outerBbox[3] > maxLat) maxLat = poly.outerBbox[3];
  }

  const counts = {};
  for (const cfg of SOMERSET_OVERLAP_ZONES) counts[cfg.zone_id] = 0;

  let totalOverlapCells = 0;
  if (preparedPolys.length > 0 && Number.isFinite(minLon)) {
    for (let i = 0; i < grid.cells.length; i++) {
      const cell = grid.cells[i];
      if (cell.lon < minLon || cell.lon > maxLon || cell.lat < minLat || cell.lat > maxLat) {
        continue;
      }
      if (pointInGeoJson(cell.lon, cell.lat, preparedPolys)) {
        counts[cell.zone_id]++;
        totalOverlapCells++;
      }
    }
  }

  const zoneCoverage = {};
  const affectedZones = [];
  let maxZoneCoveragePct = 0;
  for (const cfg of SOMERSET_OVERLAP_ZONES) {
    const zoneMeta = grid.zones[cfg.zone_id];
    const totalCells = zoneMeta?.total_cells || 1;
    const overlapCells = counts[cfg.zone_id];
    const overlapKm2 = Number((overlapCells * grid.cell_area_km2).toFixed(1));
    const coveragePct = Number(((overlapCells / totalCells) * 100).toFixed(1));
    zoneCoverage[cfg.zone_id] = {
      zone_id: cfg.zone_id,
      label: zoneMeta?.label || cfg.label,
      catchment_id: cfg.catchment_id,
      overlap_cells: overlapCells,
      total_cells: totalCells,
      overlap_km2: overlapKm2,
      coverage_pct: coveragePct
    };
    if (overlapCells > 0) affectedZones.push(cfg.zone_id);
    if (coveragePct > maxZoneCoveragePct) maxZoneCoveragePct = coveragePct;
  }

  const basinOverlapKm2 = Number((totalOverlapCells * grid.cell_area_km2).toFixed(1));
  const isSomersetRelevant = (
    maxZoneCoveragePct >= OVERLAP_MIN_ZONE_COVERAGE_PCT ||
    basinOverlapKm2 >= OVERLAP_MIN_BASIN_KM2
  );

  return {
    catchment_id: 'somerset',
    zone_coverage: zoneCoverage,
    affected_zones: affectedZones,
    max_zone_coverage_pct: maxZoneCoveragePct,
    basin_overlap_km2: basinOverlapKm2,
    is_somerset_relevant: isSomersetRelevant
  };
}

const MAX_XML_ATTR_LEN = 8192;
const MAX_XML_TAG_TEXT_LEN = 16384;

function decodeXmlEntities(str) {
  if (typeof str !== 'string') return '';
  const bounded = str.length > MAX_XML_TAG_TEXT_LEN ? str.slice(0, MAX_XML_TAG_TEXT_LEN) : str;
  const cdataStart = bounded.indexOf('<![CDATA[');
  const unwrapped = cdataStart === -1
    ? bounded
    : bounded.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<!\[CDATA\[[\s\S]*$/, '');
  return unwrapped
    .replace(/&#x([0-9a-fA-F]{1,6});/g, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d{1,7});/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractXmlTagText(block, tagName) {
  const openRe = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${tagName}(?=\\s|>)[^>]{0,2048}>`, 'i');
  const openMatch = openRe.exec(block);
  if (!openMatch) return null;
  const start = openMatch.index + openMatch[0].length;
  const closeRe = new RegExp(`</(?:[a-zA-Z0-9_-]+:)?${tagName}\\s*>`, 'gi');
  closeRe.lastIndex = start;
  const closeMatch = closeRe.exec(block);
  if (!closeMatch) return null;
  const end = Math.min(closeMatch.index, start + MAX_XML_TAG_TEXT_LEN);
  return decodeXmlEntities(block.slice(start, end)).trim();
}

function extractXmlAttrs(tagStr) {
  const attrs = {};
  if (typeof tagStr !== 'string' || !tagStr) return attrs;
  const bounded = tagStr.length > MAX_XML_ATTR_LEN ? tagStr.slice(0, MAX_XML_ATTR_LEN) : tagStr;
  // Anchored with negative lookbehind to eliminate O(N^2) backtracking on malformed tags without '='
  const attrRe = /(?<![\w:.-])([a-zA-Z_][\w:.-]{0,127})\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = attrRe.exec(bounded)) !== null) {
    attrs[m[1].toLowerCase()] = decodeXmlEntities(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

function resolveAtomHref(rawHref, baseUrl) {
  if (typeof rawHref !== 'string' || !rawHref.trim()) return null;
  const trimmed = rawHref.trim();
  try {
    return baseUrl ? new URL(trimmed, baseUrl).href : new URL(trimmed).href;
  } catch {
    return trimmed;
  }
}

function extractXmlLinks(block, baseUrl = null) {
  const links = [];
  const linkRe = /<(?:[a-zA-Z0-9_-]+:)?link(?=\s|\/?>)([^>]{0,8192}?)\/?>/gi;
  let m;
  while ((m = linkRe.exec(block)) !== null) {
    const attrs = extractXmlAttrs(m[1] || '');
    if (attrs.href) {
      links.push({
        href: resolveAtomHref(attrs.href, baseUrl) || attrs.href,
        rel: attrs.rel || '',
        type: attrs.type || ''
      });
    }
  }
  return links;
}

/**
 * Extracts the feed-level `<link rel="related" type="application/vnd.geo+json">`
 * pointing to the authoritative 7-day active `issued` GeoJSON snapshot, if present.
 *
 * @param {string} xmlText
 * @param {string} [baseUrl]
 * @returns {string|null}
 */
export function extractFeedRelatedGeoJsonUrl(xmlText, baseUrl = MET_OFFICE_NSWWS_FEED_URL) {
  if (typeof xmlText !== 'string' || !xmlText.trim()) return null;
  const firstEntryIdx = xmlText.search(/<(?:[a-zA-Z0-9_-]+:)?entry(?=\s|>)/i);
  const header = firstEntryIdx === -1 ? xmlText : xmlText.slice(0, firstEntryIdx);
  const links = extractXmlLinks(header, baseUrl);
  const related = links.filter((l) => l.rel.toLowerCase() === 'related');
  const preferred = related.find((l) => /geo\+json|json/i.test(l.type))
    || related.find((l) => /\/objects\/issued\//i.test(l.href))
    || related.find((l) => {
      try {
        return new URL(l.href).hostname === MET_OFFICE_NSWWS_ALLOWED_HOST;
      } catch {
        return false;
      }
    })
    || null;
  return preferred ? preferred.href : null;
}

/**
 * Parses a Met Office NSWWS Atom XML feed into normalized entry records.
 * Uses pure-JS index scanning (zero XXE exposure, linear-time attr parsing, bounded entry count).
 *
 * @param {string} xmlText
 * @param {string} [baseUrl]
 * @returns {Array<{ id: string, updated: string|null, title: string, summary: string, geojson_url: string|null, public_url: string|null, links: Array<object> }>}
 */
export function parseAtomFeed(xmlText, baseUrl = MET_OFFICE_NSWWS_FEED_URL) {
  if (typeof xmlText !== 'string' || !xmlText.trim()) return [];
  const entries = [];
  const entryOpenRe = /<(?:[a-zA-Z0-9_-]+:)?entry(?=\s|>)[^>]{0,2048}>/gi;
  const entryCloseRe = /<\/(?:[a-zA-Z0-9_-]+:)?entry\s*>/gi;

  let match;
  while ((match = entryOpenRe.exec(xmlText)) !== null && entries.length < MAX_ATOM_ENTRIES) {
    const bodyStart = match.index + match[0].length;
    entryCloseRe.lastIndex = bodyStart;
    const closeMatch = entryCloseRe.exec(xmlText);
    if (!closeMatch) break;
    const body = xmlText.slice(bodyStart, closeMatch.index);
    entryOpenRe.lastIndex = closeMatch.index + closeMatch[0].length;

    const id = sanitizeText(extractXmlTagText(body, 'id') || '', 256);
    const updated = toUtcIso(extractXmlTagText(body, 'updated') || extractXmlTagText(body, 'published'));
    const title = sanitizeText(extractXmlTagText(body, 'title') || '', 512);
    const summary = sanitizeText(extractXmlTagText(body, 'summary') || extractXmlTagText(body, 'content') || '', 2048);
    const links = extractXmlLinks(body, baseUrl);

    const geoLink = links.find((l) => /geo\+json|json/i.test(l.type))
      || links.find((l) => l.rel === 'enclosure')
      || links.find((l) => {
        try {
          return new URL(l.href).hostname === MET_OFFICE_NSWWS_ALLOWED_HOST;
        } catch {
          return false;
        }
      })
      || null;

    const publicLink = links.find((l) => validatePublicMetOfficeUrl(l.href) !== null) || null;

    if (!id && !geoLink) continue;
    entries.push({
      id: id || geoLink.href,
      updated,
      title,
      summary,
      geojson_url: geoLink ? geoLink.href : null,
      public_url: publicLink ? validatePublicMetOfficeUrl(publicLink.href) : null,
      links
    });
  }

  return entries;
}

/**
 * Splits and normalizes upstream hazard strings/arrays into canonical hydrological hazards.
 * Explicitly preserves dual-hazard warnings (e.g. "Rain and Wind" -> ['Rain', 'Wind']).
 * Returns empty array for non-hydrological-only warnings (e.g. Fog, Heat).
 *
 * @param {string|Array<string>|null|undefined} rawWeatherType
 * @returns {{ hazards: string[], is_dual_hazard: boolean, raw_weather_type: string|null, is_hydrologically_relevant: boolean }}
 */
export function parseHydrologicalHazards(rawWeatherType) {
  let rawText = null;
  let tokens = [];

  if (Array.isArray(rawWeatherType)) {
    const cleaned = rawWeatherType.map((v) => sanitizeText(String(v || ''), 128)).filter(Boolean);
    rawText = cleaned.length > 0 ? cleaned.join(' and ') : null;
    for (const item of cleaned) {
      tokens.push(...item.split(/\s*(?:,|\/|&|\band\b|\+)\s*/i));
    }
  } else if (typeof rawWeatherType === 'string' && rawWeatherType.trim()) {
    rawText = sanitizeText(rawWeatherType, 256);
    tokens = rawText.split(/\s*(?:,|\/|&|\band\b|\+)\s*/i);
  }

  const seen = new Set();
  const hazards = [];

  for (const rawToken of tokens) {
    const t = rawToken.trim().toLowerCase();
    if (!t) continue;
    let canonical = null;
    if (/\bthunderstorms?\b|\blightning\b|\bthunder\b/.test(t)) canonical = 'Thunderstorms';
    else if (/\brain\b|\brainfall\b/.test(t)) canonical = 'Rain';
    else if (/\bwinds?\b|\bgales?\b/.test(t)) canonical = 'Wind';
    else if (/\bsnow\b|\bsnowfall\b|\bblizzard\b/.test(t)) canonical = 'Snow';
    else if (/\bice\b|\bicy\b|\bfreezing rain\b|\bfrost\b/.test(t)) canonical = 'Ice';

    if (canonical && !seen.has(canonical)) {
      seen.add(canonical);
      hazards.push(canonical);
    }
  }

  return {
    hazards,
    is_dual_hazard: hazards.length >= 2,
    raw_weather_type: rawText,
    is_hydrologically_relevant: hazards.length > 0
  };
}

/**
 * Normalizes warning severity level (`YELLOW`, `AMBER`, `RED`) and numeric rank (`1..3`).
 *
 * @param {any} rawLevel
 * @param {string} [fallbackHeadline='']
 * @returns {{ warning_level: 'YELLOW'|'AMBER'|'RED', normalized_severity: 1|2|3 }|null}
 */
export function normalizeWarningLevel(rawLevel, fallbackHeadline = '') {
  const probe = `${rawLevel ?? ''} ${fallbackHeadline ?? ''}`.trim().toUpperCase();
  if (/\bRED\b/.test(probe)) return { warning_level: 'RED', normalized_severity: 3 };
  if (/\bAMBER\b/.test(probe)) return { warning_level: 'AMBER', normalized_severity: 2 };
  if (/\bYELLOW\b/.test(probe)) return { warning_level: 'YELLOW', normalized_severity: 1 };
  return null;
}

/**
 * Evaluates dynamic temporal classification against `nowMs`.
 *
 * @param {{ warning_status?: string, valid_from?: string, valid_to?: string }} warning
 * @param {number} [nowMs=Date.now()]
 * @returns {{ temporal_status: 'ACTIVE_NOW'|'UPCOMING'|'EXPIRED'|'CANCELLED', starts_in_hours: number|null, ends_in_hours: number|null }}
 */
export function computeTemporalStatus(warning, nowMs = Date.now()) {
  if (!warning) {
    return { temporal_status: 'EXPIRED', starts_in_hours: null, ends_in_hours: null };
  }
  const rawStatus = String(warning.warning_status || '').toUpperCase();
  if (rawStatus === 'CANCELLED' || rawStatus === 'CANCELED') {
    return { temporal_status: 'CANCELLED', starts_in_hours: null, ends_in_hours: null };
  }
  const fromMs = Date.parse(toUtcIso(warning.valid_from) || '');
  const toMs = Date.parse(toUtcIso(warning.valid_to) || '');
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || nowMs >= toMs) {
    return { temporal_status: 'EXPIRED', starts_in_hours: null, ends_in_hours: 0 };
  }
  if (nowMs < fromMs) {
    return {
      temporal_status: 'UPCOMING',
      starts_in_hours: Number(((fromMs - nowMs) / 3600000).toFixed(1)),
      ends_in_hours: Number(((toMs - nowMs) / 3600000).toFixed(1))
    };
  }
  return {
    temporal_status: 'ACTIVE_NOW',
    starts_in_hours: 0,
    ends_in_hours: Number(((toMs - nowMs) / 3600000).toFixed(1))
  };
}

function extractGeoJsonFeatures(geoJson) {
  if (!geoJson || typeof geoJson !== 'object') return [];
  if (geoJson.type === 'FeatureCollection' && Array.isArray(geoJson.features)) {
    return geoJson.features.filter((f) => f && typeof f === 'object');
  }
  if (geoJson.type === 'Feature') {
    return [geoJson];
  }
  if (geoJson.type === 'Polygon' || geoJson.type === 'MultiPolygon' || geoJson.type === 'GeometryCollection') {
    return [{ type: 'Feature', properties: {}, geometry: geoJson }];
  }
  return [];
}

function normalizeSummaryField(val) {
  if (Array.isArray(val)) {
    return val.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean).join(' ');
  }
  return typeof val === 'string' ? val : '';
}

function extractRegionName(raw) {
  if (typeof raw === 'string') return sanitizeText(raw, 128);
  if (raw && typeof raw === 'object') {
    return sanitizeText(
      String(raw.regionName ?? raw.name ?? raw.region ?? raw.subRegionName ?? ''),
      128
    );
  }
  return '';
}

function extractWarningProperties(feature, entry) {
  const props = (feature?.properties && typeof feature.properties === 'object')
    ? feature.properties
    : {};

  const rawId = props.warningId || props.warning_id || props.id || props.identifier || entry?.id || '';
  const warningId = sanitizeText(String(rawId).replace(/^urn:uuid:/i, ''), 128);
  const headline = sanitizeText(
    props.warningHeadline || props.headline || props.title || entry?.title || '',
    512
  );
  const rawWeatherType = props.weatherType
    ?? props.weather_type
    ?? props.weatherTypes
    ?? props.warningType
    ?? props.warning_type
    ?? props.phenomenon
    ?? props.hazard
    ?? props.event
    ?? headline;
  const hazardInfo = parseHydrologicalHazards(rawWeatherType);
  const levelInfo = normalizeWarningLevel(
    props.warningLevel ?? props.warning_level ?? props.level ?? props.awarenessLevel ?? props.severity,
    headline
  );

  const rawStatus = String(props.warningStatus || props.status || 'ACTIVE').trim().toUpperCase();
  const warningStatus = (rawStatus === 'CANCELLED' || rawStatus === 'CANCELED')
    ? 'CANCELLED'
    : (rawStatus === 'EXPIRED' ? 'EXPIRED' : 'ACTIVE');

  const validFrom = toUtcIso(props.validFromDate || props.valid_from || props.validFrom || props.onset || props.startTime);
  const validTo = toUtcIso(props.validToDate || props.valid_to || props.validTo || props.expires || props.endTime);
  const issuedAt = toUtcIso(props.issuedDate || props.issued_at || props.issuedAt || props.sent || entry?.updated);

  const rawRegions = props.affectedRegions || props.affectedAreas || props.regions || [];
  const regionList = [];
  const seenRegions = new Set();
  for (const r of (Array.isArray(rawRegions) ? rawRegions : [rawRegions])) {
    const name = extractRegionName(r);
    if (name && !seenRegions.has(name)) {
      seenRegions.add(name);
      regionList.push(name);
      if (regionList.length >= 32) break;
    }
  }

  const rawDescription = normalizeSummaryField(props.warningFurtherDetails)
    || normalizeSummaryField(props.description)
    || normalizeSummaryField(props.summary)
    || normalizeSummaryField(entry?.summary);

  const rawWhatToExpect = props.whatToExpect ?? props.what_to_expect ?? null;
  const whatToExpect = [];
  if (Array.isArray(rawWhatToExpect)) {
    for (const item of rawWhatToExpect) {
      const clean = sanitizeText(typeof item === 'string' ? item : String(item ?? ''), 512);
      if (clean) {
        whatToExpect.push(clean);
        if (whatToExpect.length >= 24) break;
      }
    }
  } else if (typeof rawWhatToExpect === 'string') {
    const clean = sanitizeText(rawWhatToExpect, 512);
    if (clean) whatToExpect.push(clean);
  }

  const rawSummary = normalizeSummaryField(props.warningFurtherDetails)
    || normalizeSummaryField(props.whatToExpect)
    || normalizeSummaryField(props.description)
    || normalizeSummaryField(props.summary)
    || normalizeSummaryField(entry?.summary);

  const publicUrl = validatePublicMetOfficeUrl(
    props.warningUrl || props.webUrl || props.publicUrl || props.url || entry?.public_url
  );

  const sanitizedSummary = sanitizeText(rawSummary, 2048) || null;
  const sanitizedDescription = sanitizeText(rawDescription, 2048) || sanitizedSummary;

  return {
    warning_id: warningId,
    warning_level: levelInfo?.warning_level || null,
    normalized_severity: levelInfo?.normalized_severity || null,
    ...hazardInfo,
    warning_status: warningStatus,
    headline: headline || (hazardInfo.hazards.length ? `${levelInfo?.warning_level || ''} ${hazardInfo.hazards.join(' and ')} warning`.trim() : ''),
    summary: sanitizedSummary,
    description: sanitizedDescription,
    what_to_expect: whatToExpect,
    impact: sanitizeText(String(props.warningImpact ?? props.impact ?? props.impactLevel ?? ''), 128) || null,
    likelihood: sanitizeText(String(props.warningLikelihood ?? props.likelihood ?? props.likelihoodLevel ?? ''), 128) || null,
    affected_regions: regionList,
    valid_from: validFrom,
    valid_to: validTo,
    issued_at: issuedAt,
    public_url: publicUrl
  };
}

function extractGeometryJson(geoJson) {
  if (!geoJson || typeof geoJson !== 'object') return null;
  if (geoJson.type === 'Feature') return geoJson.geometry || null;
  if (geoJson.type === 'FeatureCollection' && Array.isArray(geoJson.features)) {
    const geoms = geoJson.features.map((f) => f?.geometry).filter(Boolean);
    if (geoms.length === 1) return geoms[0];
    return { type: 'GeometryCollection', geometries: geoms };
  }
  if (geoJson.type === 'Polygon' || geoJson.type === 'MultiPolygon' || geoJson.type === 'GeometryCollection') {
    return geoJson;
  }
  return null;
}

function computeContentHash(record) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({
      warning_level: record.warning_level,
      hazards: record.hazards,
      warning_status: record.warning_status,
      headline: record.headline,
      summary: record.summary,
      description: record.description ?? null,
      what_to_expect: Array.isArray(record.what_to_expect) ? record.what_to_expect : [],
      impact: record.impact,
      likelihood: record.likelihood,
      valid_from: record.valid_from,
      valid_to: record.valid_to,
      max_zone_coverage_pct: record.max_zone_coverage_pct,
      basin_overlap_km2: record.basin_overlap_km2
    }))
    .digest('hex')
    .slice(0, 16);
}

async function readResponseWithCap(res, maxBytes = MAX_NSWWS_RESPONSE_BYTES) {
  const contentLenRaw = typeof res.headers?.get === 'function' ? res.headers.get('content-length') : null;
  const contentLen = contentLenRaw !== null ? Number(contentLenRaw) : NaN;
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    throw new Error(`NSWWS response exceeded ${maxBytes} byte cap (content-length=${contentLen})`);
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.byteLength;
        if (total > maxBytes) {
          if (typeof reader.cancel === 'function') await reader.cancel().catch(() => {});
          throw new Error(`NSWWS response exceeded ${maxBytes} byte cap`);
        }
        chunks.push(buf);
      }
    } finally {
      if (typeof reader.releaseLock === 'function') reader.releaseLock();
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  if (typeof res.arrayBuffer === 'function') {
    const arr = await res.arrayBuffer();
    if (arr.byteLength > maxBytes) {
      throw new Error(`NSWWS response exceeded ${maxBytes} byte cap (bytes=${arr.byteLength})`);
    }
    return Buffer.from(arr).toString('utf8');
  }

  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error(`NSWWS response exceeded ${maxBytes} byte cap`);
  }
  return text;
}

function buildWarningSummaryText(transition, warning, prevLevel = null) {
  const levelLabel = warning.warning_level.charAt(0) + warning.warning_level.slice(1).toLowerCase();
  const hazardText = warning.hazards.join(' and ');
  const overlapText = `${warning.max_zone_coverage_pct.toFixed(1)}% max zone, ${warning.basin_overlap_km2.toFixed(0)} km² Somerset overlap`;
  const attr = '(Powered by Met Office data)';
  if (transition === 'RAISED') {
    return `Met Office ${levelLabel} ${hazardText} warning issued (${overlapText}) ${attr}`;
  }
  if (transition === 'ESCALATE') {
    const prevLabel = prevLevel ? prevLevel.charAt(0) + prevLevel.slice(1).toLowerCase() : 'lower';
    return `Met Office ${hazardText} warning escalated from ${prevLabel} to ${levelLabel} (${overlapText}) ${attr}`;
  }
  if (transition === 'CLEARED') {
    return `Met Office ${levelLabel} ${hazardText} warning cleared (${warning.warning_status.toLowerCase()}) ${attr}`;
  }
  return `Met Office ${levelLabel} ${hazardText} warning updated (${overlapText}) ${attr}`;
}

function emitCausalWarningStep(db, { transitionType, warning, prevRow, occurredIso, startedIso, isActive }) {
  const episodeKey = `met_office_warning:${warning.warning_id}`;
  const instanceKey = `${episodeKey}:${startedIso}`;
  const fromState = prevRow ? prevRow.warning_level : null;
  const toState = transitionType === 'CLEARED' ? warning.warning_status : warning.warning_level;
  const normSev = transitionType === 'CLEARED' ? 1 : warning.normalized_severity;

  appendCausalChangelogStep(db, {
    occurred_at: occurredIso,
    started_at: startedIso,
    catchment_id: 'somerset',
    station_id: null,
    asset_id: warning.warning_id,
    event_class: 'context',
    normalized_severity: normSev,
    transition_type: transitionType,
    episode_key: episodeKey,
    episode_instance_key: instanceKey,
    from_state: fromState,
    to_state: toState,
    summary_text: buildWarningSummaryText(transitionType, warning, prevRow?.warning_level || null),
    context_snapshot: buildContextSnapshot({
      db,
      occurred_at: occurredIso,
      catchment_id: 'somerset'
    })
  });

  upsertEpisodeState(db, {
    episode_key: episodeKey,
    active_instance_key: instanceKey,
    event_class: 'context',
    catchment_id: 'somerset',
    station_id: null,
    asset_id: warning.warning_id,
    is_active: isActive ? 1 : 0,
    current_state: toState,
    normalized_severity: normSev,
    started_at: startedIso,
    last_transition_at: occurredIso,
    last_cleared_at: isActive ? null : occurredIso,
    metadata: {
      hazards: warning.hazards,
      is_dual_hazard: warning.is_dual_hazard,
      max_zone_coverage_pct: warning.max_zone_coverage_pct,
      basin_overlap_km2: warning.basin_overlap_km2
    }
  });
}

function parseJsonSafe(raw, fallback) {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function expireLocalWarnings(db, { catchmentId, nowMs, nowIso, hasChangelog }) {
  const activeRows = db.prepare(
    "SELECT * FROM weather_warnings WHERE catchment_id = ? AND warning_status = 'ACTIVE'"
  ).all(catchmentId);
  if (activeRows.length === 0) return 0;

  const closeStmt = db.prepare(`
    UPDATE weather_warnings
    SET warning_status = 'EXPIRED', temporal_status = 'EXPIRED', cleared_at = ?, updated_at = ?
    WHERE catchment_id = ? AND warning_id = ?
  `);

  let closed = 0;
  db.transaction(() => {
    for (const prev of activeRows) {
      const temporal = computeTemporalStatus(prev, nowMs);
      if (temporal.temporal_status !== 'EXPIRED') continue;
      closeStmt.run(nowIso, nowIso, catchmentId, prev.warning_id);
      closed++;
      if (hasChangelog) {
        emitCausalWarningStep(db, {
          transitionType: 'CLEARED',
          warning: {
            warning_id: prev.warning_id,
            warning_level: prev.warning_level,
            normalized_severity: prev.normalized_severity,
            hazards: parseJsonSafe(prev.hazards_json, []),
            is_dual_hazard: Boolean(prev.is_dual_hazard),
            warning_status: 'EXPIRED',
            max_zone_coverage_pct: prev.max_zone_coverage_pct,
            basin_overlap_km2: prev.basin_overlap_km2
          },
          prevRow: prev,
          occurredIso: nowIso,
          startedIso: toUtcIso(prev.valid_from) || nowIso,
          isActive: false
        });
      }
    }
  })();
  return closed;
}

function warningRecordTimestampMs(rec) {
  const iso = rec?.issued_at || rec?.feed_updated_at || '';
  const ms = Date.parse(toUtcIso(iso) || iso);
  return Number.isFinite(ms) ? ms : 0;
}

function shouldReplaceWarningRecord(existing, candidate) {
  if (!existing) return true;
  const existingMs = warningRecordTimestampMs(existing);
  const candidateMs = warningRecordTimestampMs(candidate);
  if (candidateMs !== existingMs) return candidateMs > existingMs;
  if (candidate.warning_status !== existing.warning_status) {
    return candidate.warning_status === 'CANCELLED' || candidate.warning_status === 'EXPIRED';
  }
  return false;
}

function evaluateGeoJsonFeature(feature, entry, sourceGeoJsonUrl, gridCells) {
  const props = extractWarningProperties(feature, entry);
  if (!props.warning_id || !props.warning_level || !props.valid_from || !props.valid_to) {
    return { accepted: false, record: null };
  }
  if (!props.is_hydrologically_relevant) {
    return { accepted: false, record: null };
  }
  const overlap = computeSomersetOverlap(feature, gridCells);
  if (!overlap.is_somerset_relevant) {
    return { accepted: false, record: null };
  }
  const geom = extractGeometryJson(feature);
  const record = {
    ...props,
    feed_entry_id: entry?.id || null,
    feed_updated_at: entry?.updated || null,
    geojson_url: sourceGeoJsonUrl,
    geometry_json: geom ? JSON.stringify(geom) : null,
    zone_coverage: overlap.zone_coverage,
    affected_zones: overlap.affected_zones,
    max_zone_coverage_pct: overlap.max_zone_coverage_pct,
    basin_overlap_km2: overlap.basin_overlap_km2
  };
  record.content_hash = computeContentHash(record);
  return { accepted: true, record };
}

/**
 * Fault-isolated Met Office NSWWS Weather Warnings poller.
 * Degrades cleanly when `MET_OFFICE_NSWWS_API_KEY` is absent.
 * Never throws; returns a structured summary.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {object} [options]
 * @returns {Promise<{ ok: boolean, skipped?: boolean, reason?: string, error?: string, not_modified?: boolean, fetched_objects?: number, cached_skips?: number, ingested?: number, ignored?: number, cleared?: number, errors?: string[] }>}
 */
export async function pollMetOfficeWeatherWarnings(db, options = {}) {
  const apiKey = typeof options.apiKey === 'string'
    ? options.apiKey.trim()
    : (process.env.MET_OFFICE_NSWWS_API_KEY || '').trim();

  if (!apiKey) {
    return { ok: true, skipped: true, reason: 'missing_api_key' };
  }
  if (!db || db.open === false || typeof db.prepare !== 'function') {
    return { ok: false, skipped: true, reason: 'db_closed', error: 'NSWWS poller skipped: database connection is closed' };
  }
  if (isWeatherWarningSyncRunning) {
    return { ok: true, skipped: true, reason: 'sync_in_progress' };
  }
  isWeatherWarningSyncRunning = true;

  const catchmentId = 'somerset';
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const nowIso = toUtcIso(nowMs);
  const fetchFn = options.fetchFn || globalThis.fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_NSWWS_TIMEOUT_MS;
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : MAX_NSWWS_RESPONSE_BYTES;
  const feedUrl = options.feedUrl || (process.env.MET_OFFICE_NSWWS_FEED_URL || '').trim() || MET_OFFICE_NSWWS_FEED_URL;
  const errors = [];
  let fetchedObjects = 0;
  let cachedSkips = 0;
  let ingested = 0;
  let ignored = 0;
  let cleared = 0;

  try {
    validateMetOfficeApiUrl(feedUrl);
    const gridCells = options.gridCells || loadSomersetGridCellsWgs84();
    const validators = feedValidatorsCache.get(feedUrl) || {};

    const feedHeaders = {
      'Accept': 'application/atom+xml, application/xml;q=0.9, */*;q=0.1',
      'apikey': apiKey
    };
    if (validators.etag) feedHeaders['If-None-Match'] = validators.etag;
    if (validators.lastModified) feedHeaders['If-Modified-Since'] = validators.lastModified;

    const feedRes = await fetchFn(feedUrl, {
      headers: feedHeaders,
      redirect: 'error',
      signal: globalThis.AbortSignal?.timeout ? globalThis.AbortSignal.timeout(timeoutMs) : undefined
    });

    if (feedRes.status === 304) {
      if (db.open !== false) {
        const hasChangelogOn304 = hasCausalChangelogTables(db);
        cleared = expireLocalWarnings(db, { catchmentId, nowMs, nowIso, hasChangelog: hasChangelogOn304 });
      }
      return {
        ok: true,
        not_modified: true,
        fetched_objects: 0,
        cached_skips: 0,
        ingested: 0,
        ignored: 0,
        cleared,
        errors
      };
    }

    if (!feedRes.ok) {
      const errText = scrubSecret(`NSWWS feed HTTP ${feedRes.status}`, apiKey);
      return { ok: false, reason: `http_${feedRes.status}`, error: errText, errors: [errText] };
    }

    const nextEtag = typeof feedRes.headers?.get === 'function' ? feedRes.headers.get('etag') : null;
    const nextLastMod = typeof feedRes.headers?.get === 'function' ? feedRes.headers.get('last-modified') : null;
    if (nextEtag || nextLastMod) {
      feedValidatorsCache.set(feedUrl, {
        etag: nextEtag || validators.etag || null,
        lastModified: nextLastMod || validators.lastModified || null
      });
    }

    const xmlText = await readResponseWithCap(feedRes, maxBytes);
    const issuedSnapshotUrl = extractFeedRelatedGeoJsonUrl(xmlText, feedUrl);
    const entries = parseAtomFeed(xmlText, feedUrl);

    if (db.open === false) {
      return { ok: false, skipped: true, reason: 'db_closed', error: 'NSWWS poller aborted: database closed' };
    }

    db.exec(WEATHER_WARNING_REVISIONS_DDL);
    const existingRows = db.prepare('SELECT * FROM weather_warnings WHERE catchment_id = ?').all(catchmentId);
    const existingById = new Map(existingRows.map((r) => [r.warning_id, r]));
    const existingByEntryId = new Map();
    for (const r of existingRows) {
      if (!r.feed_entry_id) continue;
      if (!existingByEntryId.has(r.feed_entry_id)) existingByEntryId.set(r.feed_entry_id, []);
      existingByEntryId.get(r.feed_entry_id).push(r);
    }

    const issuedWarningIds = new Set();
    const entrySeenWarningIds = new Set();
    const upsertById = new Map();
    let issuedSnapshotSucceeded = false;

    // 1. Authoritative feed-level `issued` GeoJSON snapshot (7-day active warnings)
    if (issuedSnapshotUrl) {
      try {
        validateMetOfficeApiUrl(issuedSnapshotUrl);
        const snapRes = await fetchFn(issuedSnapshotUrl, {
          headers: {
            'Accept': 'application/geo+json, application/json;q=0.9',
            'apikey': apiKey
          },
          redirect: 'error',
          signal: globalThis.AbortSignal?.timeout ? globalThis.AbortSignal.timeout(timeoutMs) : undefined
        });
        if (!snapRes.ok) {
          errors.push(scrubSecret(`Issued snapshot HTTP ${snapRes.status}`, apiKey));
        } else {
          const snapText = await readResponseWithCap(snapRes, maxBytes);
          fetchedObjects++;
          const snapGeoJson = JSON.parse(snapText);
          const isValidFc = Boolean(
            snapGeoJson &&
            snapGeoJson.type === 'FeatureCollection' &&
            Array.isArray(snapGeoJson.features)
          );
          if (!isValidFc) {
            errors.push(scrubSecret('Issued snapshot: expected GeoJSON FeatureCollection', apiKey));
          } else {
            issuedSnapshotSucceeded = true;
            const features = snapGeoJson.features.filter((f) => f && typeof f === 'object');
            for (const feature of features) {
              const evaluated = evaluateGeoJsonFeature(feature, null, issuedSnapshotUrl, gridCells);
              if (!evaluated.accepted) {
                ignored++;
                continue;
              }
              const wid = evaluated.record.warning_id;
              issuedWarningIds.add(wid);
              if (shouldReplaceWarningRecord(upsertById.get(wid), evaluated.record)) {
                upsertById.set(wid, evaluated.record);
              }
            }
          }
        }
      } catch (snapErr) {
        errors.push(scrubSecret(`Issued snapshot: ${snapErr.message}`, apiKey));
      }
    }

    // 2. Entry-level `updated` GeoJSON objects (24h rolling deltas & cancellations, newest-first)
    for (const entry of entries) {
      if (issuedSnapshotUrl && entry.geojson_url === issuedSnapshotUrl) {
        cachedSkips++;
        continue;
      }

      const cached = entryMetaCache.get(entry.id);
      const dbEntryRows = existingByEntryId.get(entry.id) || [];
      const unchangedCache = Boolean(
        entry.updated &&
        cached &&
        cached.updated === entry.updated
      );
      const unchangedDb = Boolean(
        entry.updated &&
        dbEntryRows.length > 0 &&
        dbEntryRows.every((r) => r.feed_updated_at === entry.updated)
      );

      if (unchangedCache || unchangedDb) {
        cachedSkips++;
        if (Array.isArray(cached?.warningIds)) {
          for (const wid of cached.warningIds) entrySeenWarningIds.add(wid);
        } else if (cached?.warningId) {
          entrySeenWarningIds.add(cached.warningId);
        } else {
          for (const r of dbEntryRows) entrySeenWarningIds.add(r.warning_id);
        }
        continue;
      }

      if (!entry.geojson_url) {
        ignored++;
        continue;
      }

      try {
        validateMetOfficeApiUrl(entry.geojson_url);
      } catch (ssrfErr) {
        errors.push(scrubSecret(`Entry ${entry.id}: ${ssrfErr.message}`, apiKey));
        continue;
      }

      try {
        const objRes = await fetchFn(entry.geojson_url, {
          headers: {
            'Accept': 'application/geo+json, application/json;q=0.9',
            'apikey': apiKey
          },
          redirect: 'error',
          signal: globalThis.AbortSignal?.timeout ? globalThis.AbortSignal.timeout(timeoutMs) : undefined
        });
        if (!objRes.ok) {
          errors.push(scrubSecret(`Entry ${entry.id}: GeoJSON HTTP ${objRes.status}`, apiKey));
          continue;
        }
        const objText = await readResponseWithCap(objRes, maxBytes);
        fetchedObjects++;
        const geoJson = JSON.parse(objText);
        const features = extractGeoJsonFeatures(geoJson);
        const acceptedIds = [];

        for (const feature of features) {
          const evaluated = evaluateGeoJsonFeature(feature, entry, entry.geojson_url, gridCells);
          if (!evaluated.accepted) {
            ignored++;
            continue;
          }
          const rec = evaluated.record;
          const wid = rec.warning_id;
          acceptedIds.push(wid);
          entrySeenWarningIds.add(wid);

          // When an authoritative `issued` snapshot succeeded, do not resurrect
          // a warning absent from `issued` as ACTIVE via a 24h rolling entry.
          if (
            issuedSnapshotSucceeded &&
            !issuedWarningIds.has(wid) &&
            rec.warning_status !== 'CANCELLED' &&
            rec.warning_status !== 'EXPIRED'
          ) {
            continue;
          }

          if (shouldReplaceWarningRecord(upsertById.get(wid), rec)) {
            upsertById.set(wid, rec);
          }
        }

        entryMetaCache.set(entry.id, {
          updated: entry.updated,
          decision: acceptedIds.length > 0 ? 'accepted' : 'ignored',
          warningIds: acceptedIds,
          warningId: acceptedIds[0] || null
        });
      } catch (objErr) {
        errors.push(scrubSecret(`Entry ${entry.id}: ${objErr.message}`, apiKey));
      }
    }

    if (db.open === false) {
      return { ok: false, skipped: true, reason: 'db_closed', error: 'NSWWS poller aborted: database closed' };
    }

    const upserts = Array.from(upsertById.values());
    const hasChangelog = hasCausalChangelogTables(db);

    db.transaction(() => {
      const upsertStmt = db.prepare(`
        INSERT INTO weather_warnings (
          catchment_id, warning_id, feed_entry_id, feed_updated_at, content_hash,
          warning_level, normalized_severity, hazards_json, raw_weather_type, is_dual_hazard,
          warning_status, temporal_status, headline, summary, impact, likelihood,
          affected_regions_json, affected_zones_json, zone_coverage_json,
          max_zone_coverage_pct, basin_overlap_km2,
          valid_from, valid_to, issued_at, public_url, geojson_url, geometry_json,
          last_seen_at, cleared_at, updated_at
        ) VALUES (
          @catchment_id, @warning_id, @feed_entry_id, @feed_updated_at, @content_hash,
          @warning_level, @normalized_severity, @hazards_json, @raw_weather_type, @is_dual_hazard,
          @warning_status, @temporal_status, @headline, @summary, @impact, @likelihood,
          @affected_regions_json, @affected_zones_json, @zone_coverage_json,
          @max_zone_coverage_pct, @basin_overlap_km2,
          @valid_from, @valid_to, @issued_at, @public_url, @geojson_url, @geometry_json,
          @last_seen_at, @cleared_at, @updated_at
        )
        ON CONFLICT(catchment_id, warning_id) DO UPDATE SET
          feed_entry_id = excluded.feed_entry_id,
          feed_updated_at = excluded.feed_updated_at,
          content_hash = excluded.content_hash,
          warning_level = excluded.warning_level,
          normalized_severity = excluded.normalized_severity,
          hazards_json = excluded.hazards_json,
          raw_weather_type = excluded.raw_weather_type,
          is_dual_hazard = excluded.is_dual_hazard,
          warning_status = excluded.warning_status,
          temporal_status = excluded.temporal_status,
          headline = excluded.headline,
          summary = excluded.summary,
          impact = excluded.impact,
          likelihood = excluded.likelihood,
          affected_regions_json = excluded.affected_regions_json,
          affected_zones_json = excluded.affected_zones_json,
          zone_coverage_json = excluded.zone_coverage_json,
          max_zone_coverage_pct = excluded.max_zone_coverage_pct,
          basin_overlap_km2 = excluded.basin_overlap_km2,
          valid_from = excluded.valid_from,
          valid_to = excluded.valid_to,
          issued_at = excluded.issued_at,
          public_url = excluded.public_url,
          geojson_url = excluded.geojson_url,
          geometry_json = excluded.geometry_json,
          last_seen_at = excluded.last_seen_at,
          cleared_at = excluded.cleared_at,
          updated_at = excluded.updated_at
      `);

      const touchLastSeenStmt = db.prepare(
        'UPDATE weather_warnings SET last_seen_at = ?, temporal_status = ? WHERE catchment_id = ? AND warning_id = ?'
      );

      const insertRevisionStmt = db.prepare(`
        INSERT OR IGNORE INTO weather_warning_revisions (
          catchment_id, warning_id, content_hash, observed_at, transition_type,
          warning_level, valid_from, valid_to, headline, description,
          what_to_expect_json, impact_level, likelihood_level,
          max_zone_coverage_pct, basin_overlap_km2
        ) VALUES (
          @catchment_id, @warning_id, @content_hash, @observed_at, @transition_type,
          @warning_level, @valid_from, @valid_to, @headline, @description,
          @what_to_expect_json, @impact_level, @likelihood_level,
          @max_zone_coverage_pct, @basin_overlap_km2
        )
      `);

      const authoritativeSeenIds = issuedSnapshotUrl ? issuedWarningIds : entrySeenWarningIds;

      // Touch unchanged cached warnings that are still present in the authoritative feed
      for (const id of authoritativeSeenIds) {
        if (!upsertById.has(id) && existingById.has(id)) {
          const prevRow = existingById.get(id);
          const refreshedTemporal = computeTemporalStatus(prevRow, nowMs);
          touchLastSeenStmt.run(nowIso, refreshedTemporal.temporal_status, catchmentId, id);
        }
      }

      for (const rec of upserts) {
        const prev = existingById.get(rec.warning_id) || null;
        if (prev && !shouldReplaceWarningRecord(prev, rec)) {
          const prevMs = warningRecordTimestampMs(prev);
          const recMs = warningRecordTimestampMs(rec);
          if (prevMs > 0 && recMs > 0 && recMs < prevMs) {
            continue;
          }
        }
        const temporal = computeTemporalStatus(rec, nowMs);
        const effectiveStatus = (rec.warning_status === 'CANCELLED')
          ? 'CANCELLED'
          : (temporal.temporal_status === 'EXPIRED' ? 'EXPIRED' : 'ACTIVE');
        const clearedAt = effectiveStatus === 'ACTIVE'
          ? null
          : (prev?.cleared_at || nowIso);

        upsertStmt.run({
          catchment_id: catchmentId,
          warning_id: rec.warning_id,
          feed_entry_id: rec.feed_entry_id,
          feed_updated_at: rec.feed_updated_at,
          content_hash: rec.content_hash,
          warning_level: rec.warning_level,
          normalized_severity: rec.normalized_severity,
          hazards_json: JSON.stringify(rec.hazards),
          raw_weather_type: rec.raw_weather_type,
          is_dual_hazard: rec.is_dual_hazard ? 1 : 0,
          warning_status: effectiveStatus,
          temporal_status: temporal.temporal_status,
          headline: rec.headline,
          summary: rec.summary,
          impact: rec.impact,
          likelihood: rec.likelihood,
          affected_regions_json: JSON.stringify(rec.affected_regions),
          affected_zones_json: JSON.stringify(rec.affected_zones),
          zone_coverage_json: JSON.stringify(rec.zone_coverage),
          max_zone_coverage_pct: rec.max_zone_coverage_pct,
          basin_overlap_km2: rec.basin_overlap_km2,
          valid_from: rec.valid_from,
          valid_to: rec.valid_to,
          issued_at: rec.issued_at,
          public_url: rec.public_url,
          geojson_url: rec.geojson_url,
          geometry_json: rec.geometry_json,
          last_seen_at: nowIso,
          cleared_at: clearedAt,
          updated_at: nowIso
        });
        ingested++;

        let transitionType = null;
        if (!prev) {
          if (effectiveStatus === 'ACTIVE') {
            transitionType = 'RAISED';
          }
        } else if (prev.warning_status === 'ACTIVE' && effectiveStatus !== 'ACTIVE') {
          transitionType = 'CLEARED';
          cleared++;
        } else if (prev.warning_status !== 'ACTIVE' && effectiveStatus === 'ACTIVE') {
          transitionType = 'RAISED';
        } else if (effectiveStatus === 'ACTIVE') {
          if (rec.normalized_severity > prev.normalized_severity) {
            transitionType = 'ESCALATE';
          } else if (rec.content_hash !== prev.content_hash) {
            transitionType = 'UPDATED';
          }
        }

        if (transitionType === 'RAISED' || transitionType === 'ESCALATE' || transitionType === 'UPDATED') {
          insertRevisionStmt.run({
            catchment_id: catchmentId,
            warning_id: rec.warning_id,
            content_hash: rec.content_hash,
            observed_at: nowIso,
            transition_type: transitionType,
            warning_level: rec.warning_level,
            valid_from: rec.valid_from || null,
            valid_to: rec.valid_to || null,
            headline: rec.headline || null,
            description: rec.description ?? rec.summary ?? null,
            what_to_expect_json: JSON.stringify(Array.isArray(rec.what_to_expect) ? rec.what_to_expect : []),
            impact_level: rec.impact || null,
            likelihood_level: rec.likelihood || null,
            max_zone_coverage_pct: rec.max_zone_coverage_pct ?? null,
            basin_overlap_km2: rec.basin_overlap_km2 ?? null
          });
        }

        if (hasChangelog && transitionType) {
          const occurredIso = toUtcIso(rec.issued_at || rec.feed_updated_at || nowMs) || nowIso;
          const startedIso = transitionType === 'RAISED' && prev && prev.warning_status !== 'ACTIVE'
            ? (toUtcIso(rec.valid_from) || occurredIso)
            : (toUtcIso(prev?.valid_from || rec.valid_from) || occurredIso);
          const warningForStep = { ...rec, warning_status: effectiveStatus };

          emitCausalWarningStep(db, {
            transitionType,
            warning: warningForStep,
            prevRow: transitionType === 'RAISED' && !prev ? null : prev,
            occurredIso,
            startedIso,
            isActive: transitionType !== 'CLEARED'
          });
        }
      }

      // Close active warnings that expired or disappeared from the authoritative snapshot.
      // When a feed-level `issued` snapshot URL is present, ONLY absence from a successful
      // `FeatureCollection` `issued` snapshot (including empty `features: []`) may clear
      // warnings — never the rolling 24h `<entry>` list.
      const allowAbsenceClear = issuedSnapshotUrl
        ? issuedSnapshotSucceeded
        : entries.length > 0;
      const closeStmt = db.prepare(`
        UPDATE weather_warnings
        SET warning_status = ?, temporal_status = ?, cleared_at = ?, updated_at = ?
        WHERE catchment_id = ? AND warning_id = ?
      `);

      for (const prev of existingRows) {
        if (prev.warning_status !== 'ACTIVE') continue;
        if (upsertById.has(prev.warning_id)) continue;

        const temporal = computeTemporalStatus(prev, nowMs);
        const expired = temporal.temporal_status === 'EXPIRED';
        const absent = allowAbsenceClear && !authoritativeSeenIds.has(prev.warning_id);
        if (!expired && !absent) continue;

        const nextStatus = expired ? 'EXPIRED' : 'CLEARED';
        const nextTemporal = expired ? 'EXPIRED' : temporal.temporal_status;
        closeStmt.run(nextStatus, nextTemporal, nowIso, nowIso, catchmentId, prev.warning_id);
        cleared++;

        if (hasChangelog) {
          emitCausalWarningStep(db, {
            transitionType: 'CLEARED',
            warning: {
              warning_id: prev.warning_id,
              warning_level: prev.warning_level,
              normalized_severity: prev.normalized_severity,
              hazards: parseJsonSafe(prev.hazards_json, []),
              is_dual_hazard: Boolean(prev.is_dual_hazard),
              warning_status: nextStatus,
              max_zone_coverage_pct: prev.max_zone_coverage_pct,
              basin_overlap_km2: prev.basin_overlap_km2
            },
            prevRow: prev,
            occurredIso: nowIso,
            startedIso: toUtcIso(prev.valid_from) || nowIso,
            isActive: false
          });
        }
      }
    })();

    return {
      ok: true,
      not_modified: false,
      fetched_objects: fetchedObjects,
      cached_skips: cachedSkips,
      ingested,
      ignored,
      cleared,
      errors
    };
  } catch (err) {
    const safeErr = scrubSecret(err?.message || String(err), apiKey);
    return {
      ok: false,
      reason: 'poll_error',
      error: safeErr,
      fetched_objects: fetchedObjects,
      cached_skips: cachedSkips,
      ingested,
      ignored,
      cleared,
      errors: [...errors, safeErr]
    };
  } finally {
    isWeatherWarningSyncRunning = false;
  }
}

/**
 * Returns the validated `/api/warnings/weather` snapshot payload.
 * Evaluates `temporal_status` dynamically at query time (`nowMs`).
 *
 * @param {import('better-sqlite3').Database|null|undefined} db
 * @param {object} [options]
 * @param {number} [options.nowMs]
 * @param {boolean} [options.includeExpired=false]
 * @param {boolean} [options.includeCancelled=false]
 * @param {boolean} [options.includeCleared=false]
 * @returns {object}
 */
export function getWeatherWarningsSnapshot(db, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const includeExpired = Boolean(options.includeExpired);
  const includeCancelled = Boolean(options.includeCancelled);
  const includeCleared = Boolean(options.includeCleared);

  const emptyPayload = {
    status: 'ok',
    generated_at: new Date(nowMs).toISOString(),
    is_civil_state_machine_entity: false,
    counts: {
      active_now: 0,
      upcoming: 0,
      total_current: 0,
      dual_hazard: 0,
      highest_level: null,
      highest_severity: 0
    },
    warnings: [],
    provenance: { ...NSWWS_PROVENANCE }
  };

  if (!db || typeof db.prepare !== 'function') return emptyPayload;

  const hasTable = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'weather_warnings'"
  ).get();
  if (!hasTable) return emptyPayload;

  const rows = db.prepare(`
    SELECT * FROM weather_warnings
    WHERE catchment_id = 'somerset'
    ORDER BY normalized_severity DESC, valid_from ASC
  `).all();

  const items = [];
  let activeNowCount = 0;
  let upcomingCount = 0;
  let dualHazardCount = 0;
  let highestSeverity = 0;
  let highestLevel = null;

  for (const r of rows) {
    const temporal = computeTemporalStatus(r, nowMs);
    const isCurrent = temporal.temporal_status === 'ACTIVE_NOW' || temporal.temporal_status === 'UPCOMING';

    if (r.warning_status === 'CLEARED' && !includeCleared) continue;
    if (temporal.temporal_status === 'CANCELLED' && !includeCancelled) continue;
    if (temporal.temporal_status === 'EXPIRED' && !includeExpired) continue;

    const hazards = parseJsonSafe(r.hazards_json, []);
    const item = {
      catchment_id: r.catchment_id || 'somerset',
      warning_id: r.warning_id,
      warning_level: r.warning_level,
      normalized_severity: r.normalized_severity,
      hazards,
      raw_weather_type: r.raw_weather_type || null,
      is_dual_hazard: Boolean(r.is_dual_hazard),
      warning_status: r.warning_status,
      temporal_status: temporal.temporal_status,
      starts_in_hours: temporal.starts_in_hours,
      ends_in_hours: temporal.ends_in_hours,
      headline: r.headline,
      summary: r.summary || null,
      impact: r.impact || null,
      likelihood: r.likelihood || null,
      affected_regions: parseJsonSafe(r.affected_regions_json, []),
      affected_zones: parseJsonSafe(r.affected_zones_json, []),
      zone_coverage: parseJsonSafe(r.zone_coverage_json, {}),
      max_zone_coverage_pct: Number(r.max_zone_coverage_pct) || 0,
      basin_overlap_km2: Number(r.basin_overlap_km2) || 0,
      valid_from: toUtcIso(r.valid_from) || r.valid_from,
      valid_to: toUtcIso(r.valid_to) || r.valid_to,
      issued_at: r.issued_at ? (toUtcIso(r.issued_at) || r.issued_at) : null,
      public_url: validatePublicMetOfficeUrl(r.public_url),
      last_seen_at: toUtcIso(r.last_seen_at) || r.last_seen_at,
      cleared_at: r.cleared_at ? (toUtcIso(r.cleared_at) || r.cleared_at) : null
    };

    if (isCurrent && r.warning_status === 'ACTIVE') {
      if (temporal.temporal_status === 'ACTIVE_NOW') activeNowCount++;
      else upcomingCount++;
      if (item.is_dual_hazard) dualHazardCount++;
      if (item.normalized_severity > highestSeverity) {
        highestSeverity = item.normalized_severity;
        highestLevel = item.warning_level;
      }
    }

    items.push(item);
  }

  // Sort: highest severity first, ACTIVE_NOW before UPCOMING, then earliest valid_from
  const temporalRank = { ACTIVE_NOW: 0, UPCOMING: 1, EXPIRED: 2, CANCELLED: 3 };
  items.sort((a, b) => {
    if (b.normalized_severity !== a.normalized_severity) {
      return b.normalized_severity - a.normalized_severity;
    }
    const ta = temporalRank[a.temporal_status] ?? 9;
    const tb = temporalRank[b.temporal_status] ?? 9;
    if (ta !== tb) return ta - tb;
    return Date.parse(a.valid_from) - Date.parse(b.valid_from);
  });

  const payload = {
    status: 'ok',
    generated_at: new Date(nowMs).toISOString(),
    is_civil_state_machine_entity: false,
    counts: {
      active_now: activeNowCount,
      upcoming: upcomingCount,
      total_current: activeNowCount + upcomingCount,
      dual_hazard: dualHazardCount,
      highest_level: highestLevel,
      highest_severity: highestSeverity
    },
    warnings: items,
    provenance: { ...NSWWS_PROVENANCE }
  };

  const validation = validateWeatherWarningsPayload(payload);
  if (!validation.valid) {
    throw new Error(`Invalid weather warnings snapshot payload: ${validation.errors.join('; ')}`);
  }
  return payload;
}
