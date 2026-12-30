/**
 * UKCEH COSMOS-UK Soil Moisture & EA Live Dorset Chalk Borehole Context Manager (Issue #96)
 *
 * Fault-isolated, non-blocking daily ingestion & SQLite caching for:
 * 1. UKCEH COSMOS-UK 1D daily telemetry (`NWYKE` North Wyke, `SYDLG` Sydling) via
 *    `https://cosmos-api.ceh.ac.uk/collections/1D/locations/<ID>?...&f=csv` (zipped CSV, OGL v3.0).
 *    - `TADHM` (Tadham Moor) is confirmed inactive/empty and strictly excluded.
 *    - Mandatory caveat preserved: "Last 10 days unchecked / subject to routine UKCEH QC."
 * 2. Environment Agency Flood Monitoring API live Dorset chalk boreholes
 *    (`44239` Kingston Russell, `44240` Delcombe Wood, `44237` Dickley Down, `44236` Doles Ash; OGL v3.0).
 *    - Somerset-proper archive-only boreholes are excluded.
 *
 * Invariants:
 * - [RULE-HUM-01] / [RULE-PROV-01] / [RULE-SUB-01]: Purely observed daily VWC (%), PE (mm/day),
 *   precip (mm), and groundwater head (mAOD). Zero synthetic extrapolation or uncalibrated forecasts.
 * - [RULE-CALC-01]: Strict ban on volumetric runoff or discharge rates (cumecs, m3/s).
 * - [RULE-ENT-01]: Ambient environmental context only (`is_civil_state_machine_entity: false`).
 * - [RULE-DEP-01]: Uses built-in `node:zlib` & `node:buffer` for ZIP extraction (zero npm dependencies).
 */

import zlib from 'node:zlib';
import { Buffer } from 'node:buffer';
import {
  COSMOS_WETNESS_CALIBRATION,
  computeCosmosVwcPercentile,
  classifyCatchmentWetnessBand,
  formatCosmosDryingLabel
} from './hydro/catchment_wetness_calibration.js';

export const COSMOS_API_ORIGIN = 'https://cosmos-api.ceh.ac.uk';
export const EA_API_ORIGIN = 'https://environment.data.gov.uk';

export const DEFAULT_COSMOS_LOOKBACK_DAYS = 370;
export const COSMOS_COLD_START_MIN_ROWS = 300;
export const COSMOS_STEADY_LOOKBACK_DAYS = 45;
export const DEFAULT_COSMOS_POLL_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_BOREHOLE_POLL_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
export const COSMOS_QC_UNCHECKED_DAYS = 10;
export const COSMOS_STALE_AFTER_DAYS = 4;
export const BOREHOLE_STALE_AFTER_HOURS = 12;

export const MAX_ZIP_BYTES = 2 * 1024 * 1024;
export const MAX_CSV_BYTES = 2 * 1024 * 1024;

export const EXCLUDED_COSMOS_SITES = Object.freeze(['TADHM']);

export const COSMOS_UK_STATIONS = Object.freeze({
  NWYKE: Object.freeze({
    site_id: 'NWYKE',
    name: 'North Wyke',
    region: 'Devon (Culm Grassland / Clay Proxy)',
    hydro_role: 'Impermeable clay grassland proxy for Somerset lowland clay response',
    soil_type: 'Mineral soil (clay grassland)',
    altitude_mASL: 181,
    lat: 50.773479,
    long: -3.905963,
    parameters: Object.freeze(['cosmos_vwc', 'pe', 'precip'])
  }),
  SYDLG: Object.freeze({
    site_id: 'SYDLG',
    name: 'Sydling',
    region: 'Dorset Chalk Downs (Headwater Hills)',
    hydro_role: 'Upland headwater soil moisture & PE above the Parrett and Yeo catchments',
    soil_type: 'Mineral soil (chalk downland)',
    altitude_mASL: 249,
    lat: 50.828373,
    long: -2.527891,
    parameters: Object.freeze(['cosmos_vwc', 'pe', 'precip'])
  })
});

export const COSMOS_UK_PROVENANCE = Object.freeze({
  authority: 'UK Centre for Ecology & Hydrology (UKCEH) — COSMOS-UK',
  source_url: 'https://cosmos.ceh.ac.uk/',
  api_url: 'https://cosmos-api.ceh.ac.uk/',
  licence: 'Open Government Licence v3.0 (OGL v3.0)',
  licence_url: 'https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/',
  attribution: 'COSMOS-UK data owned by UK Centre for Ecology and Hydrology, licensed under OGL v3.0. COSMOS-UK is supported by the Natural Environment Research Council award number NE/R016429/1 as part of the UK-SCAPE programme delivering National Capability.',
  qc_caveat: 'Data is updated once per day and is available up to the end of yesterday (23:59 UTC). Last 10 days unchecked / subject to routine UKCEH weekly quality control checks.',
  excluded_sites: EXCLUDED_COSMOS_SITES,
  excluded_note: 'TADHM (Tadham Moor) is confirmed inactive/empty and excluded from live telemetry.',
  sensor_classification: 'ambient_environmental_sensor',
  is_civil_state_machine_entity: false
});

/**
 * Live EA Flood Monitoring API Dorset/Wessex Chalk Boreholes.
 * Note: EA `-mAOD` groundwater measures emit water elevation directly in mAOD
 * (e.g. `stageScale.datum` on 44239 is the surface benchmark, NOT an additive offset).
 */
export const DORSET_BOREHOLE_STATIONS = Object.freeze({
  '44239': Object.freeze({
    station_id: '44239',
    name: 'Kingston Russell',
    catchment: 'Frome, Piddle, Poole Harbour and Purbeck',
    aquifer: 'Wessex / Dorset Chalk',
    measure_id: '44239-level-groundwater-i-15_min-mAOD',
    lat: 50.715805,
    long: -2.5855,
    typical_range_low_mAOD: 103.665,
    typical_range_high_mAOD: 113.0,
    min_on_record_mAOD: 101.873,
    max_on_record_mAOD: 121.733
  }),
  '44240': Object.freeze({
    station_id: '44240',
    name: 'Delcombe Wood',
    catchment: 'Frome, Piddle, Poole Harbour and Purbeck',
    aquifer: 'Wessex / Dorset Chalk',
    measure_id: '44240-level-groundwater-i-15_min-mAOD',
    lat: 50.838682,
    long: -2.286813,
    typical_range_low_mAOD: 124.937,
    typical_range_high_mAOD: 130.0,
    min_on_record_mAOD: 124.518,
    max_on_record_mAOD: 144.312
  }),
  '44237': Object.freeze({
    station_id: '44237',
    name: 'Dickley Down',
    catchment: 'Frome, Piddle, Poole Harbour and Purbeck',
    aquifer: 'Wessex / Dorset Chalk',
    measure_id: '44237-level-groundwater-i-15_min-mAOD',
    lat: 50.800191,
    long: -2.502719,
    typical_range_low_mAOD: 152.325,
    typical_range_high_mAOD: 162.0,
    min_on_record_mAOD: 151.77,
    max_on_record_mAOD: 172.585
  }),
  '44236': Object.freeze({
    station_id: '44236',
    name: 'Doles Ash',
    catchment: 'Frome, Piddle, Poole Harbour and Purbeck',
    aquifer: 'Wessex / Dorset Chalk',
    measure_id: '44236-level-groundwater-i-15_min-mAOD',
    lat: 50.806765,
    long: -2.400522,
    typical_range_low_mAOD: 113.794,
    typical_range_high_mAOD: 118.5,
    min_on_record_mAOD: 113.42,
    max_on_record_mAOD: 125.989
  })
});

export const BOREHOLE_PROVENANCE = Object.freeze({
  authority: 'UK Environment Agency — Groundwater Level Telemetry',
  licence: 'Open Government Licence v3.0 (OGL v3.0)',
  licence_url: 'https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/',
  attribution: 'Contains Environment Agency data © Crown copyright and database right 2026, licensed under the Open Government Licence v3.0 (OGL v3.0).',
  physical_note: 'Regional Dorset/Wessex chalk boreholes providing winter aquifer baseflow context. Somerset-proper EA Hydrology boreholes (Lime Kiln Way, Over Compton, Smeatharpe) are archive-only and lack live telemetry.',
  sensor_classification: 'ambient_environmental_sensor',
  is_civil_state_machine_entity: false
});

let isSyncActive = false;

/**
 * Returns true while a COSMOS-UK / Borehole background sync is running (for graceful shutdown drain).
 */
export function isCosmosBoreholeSyncActive() {
  return isSyncActive;
}

/**
 * Formats a Date/timestamp as `%Y-%m-%dT%H:%M:%SZ` as required by the UKCEH COSMOS-UK EDR API.
 *
 * @param {number|Date|string} ts
 * @returns {string}
 */
export function formatCosmosDatetime(ts) {
  const d = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`Invalid timestamp for COSMOS-UK query: ${ts}`);
  }
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Builds the canonical UKCEH COSMOS-UK 1D CSV endpoint URL for an active site (`NWYKE` or `SYDLG`).
 * Rejects excluded/unknown sites (`TADHM`) and enforces HTTPS SSRF origin lock.
 *
 * @param {string} siteId
 * @param {object} [options]
 * @param {number} [options.nowMs]
 * @param {number} [options.lookbackDays=35]
 * @returns {string}
 */
export function buildCosmosQueryUrl(siteId, options = {}) {
  const cleanId = typeof siteId === 'string' ? siteId.trim().toUpperCase() : '';
  if (!cleanId || EXCLUDED_COSMOS_SITES.includes(cleanId) || !Object.prototype.hasOwnProperty.call(COSMOS_UK_STATIONS, cleanId)) {
    throw new Error(`Unsupported or excluded COSMOS-UK site: "${siteId}"`);
  }
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const lookbackDays = Number.isFinite(options.lookbackDays) && options.lookbackDays >= 1
    ? Math.floor(options.lookbackDays)
    : DEFAULT_COSMOS_LOOKBACK_DAYS;
  const startStr = formatCosmosDatetime(nowMs - lookbackDays * 86_400_000);
  const endStr = formatCosmosDatetime(nowMs);
  return `${COSMOS_API_ORIGIN}/collections/1D/locations/${cleanId}?datetime=${startStr}/${endStr}&parameter-name=cosmos_vwc,pe,precip&f=csv`;
}

/**
 * Extracts the first `.csv` entry from a PKZIP buffer using Node's built-in `zlib`.
 * Handles both standard local file header sizes and Central Directory fallback (bit 3 data descriptor).
 * Enforces strict decompression bomb limits (`MAX_ZIP_BYTES`, `MAX_CSV_BYTES`).
 *
 * @param {Buffer|Uint8Array} rawBuffer
 * @returns {{ filename: string, csvText: string }|null}
 */
export function extractFirstCsvFromZipBuffer(rawBuffer) {
  const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer || []);
  if (buf.length < 30 || buf.length > MAX_ZIP_BYTES) {
    return null;
  }

  // Locate End of Central Directory (PK\x05\x06) first if available, else read local header
  const localSig = buf.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  if (localSig !== 0) {
    return null;
  }

  const flags = buf.readUInt16LE(localSig + 6);
  const compMethod = buf.readUInt16LE(localSig + 8);
  let compSize = buf.readUInt32LE(localSig + 18);
  let uncompSize = buf.readUInt32LE(localSig + 22);
  const nameLen = buf.readUInt16LE(localSig + 26);
  const extraLen = buf.readUInt16LE(localSig + 28);
  const nameStart = localSig + 30;
  const dataStart = nameStart + nameLen + extraLen;

  if (dataStart > buf.length) {
    return null;
  }

  const filename = buf.subarray(nameStart, nameStart + nameLen).toString('utf8');
  if (!filename.toLowerCase().endsWith('.csv')) {
    return null;
  }

  // Bit 3 (0x0008): sizes may be zero in local header and stored in Central Directory (PK\x01\x02)
  if ((flags & 0x0008) !== 0 || compSize === 0) {
    const cdOffset = findCentralDirectoryOffset(buf, filename);
    if (cdOffset !== null) {
      compSize = buf.readUInt32LE(cdOffset + 20);
      uncompSize = buf.readUInt32LE(cdOffset + 24);
    }
  }

  if (uncompSize > MAX_CSV_BYTES) {
    return null;
  }

  if (compSize === 0 || dataStart + compSize > buf.length) {
    return null;
  }

  const compressed = buf.subarray(dataStart, dataStart + compSize);
  try {
    let outBuf;
    if (compMethod === 0) {
      if (compressed.length > MAX_CSV_BYTES) return null;
      outBuf = compressed;
    } else if (compMethod === 8) {
      outBuf = zlib.inflateRawSync(compressed, { maxOutputLength: MAX_CSV_BYTES });
    } else {
      return null;
    }
    return {
      filename,
      csvText: outBuf.toString('utf8')
    };
  } catch {
    return null;
  }
}

function findCentralDirectoryOffset(buf, targetFilename) {
  const eocdSig = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
  const minPos = Math.max(0, buf.length - 65_557);
  let eocdPos = -1;
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.subarray(i, i + 4).equals(eocdSig)) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0 || eocdPos + 22 > buf.length) return null;

  const cdStart = buf.readUInt32LE(eocdPos + 16);
  const totalEntries = buf.readUInt16LE(eocdPos + 10);
  let cursor = cdStart;

  for (let i = 0; i < totalEntries && cursor + 46 <= eocdPos; i++) {
    if (buf.readUInt32LE(cursor) !== 0x02014b50) break;
    const fnLen = buf.readUInt16LE(cursor + 28);
    const exLen = buf.readUInt16LE(cursor + 30);
    const cmLen = buf.readUInt16LE(cursor + 32);
    const fnEnd = cursor + 46 + fnLen;
    if (fnEnd > eocdPos) break;
    const entryName = buf.subarray(cursor + 46, fnEnd).toString('utf8');
    if (entryName === targetFilename) {
      return cursor;
    }
    cursor = fnEnd + exLen + cmLen;
  }
  return null;
}

function sanitizeCosmosMetric(rawCell, minVal, maxVal) {
  if (rawCell === undefined || rawCell === null) return { value: null, invalid: false };
  const trimmed = String(rawCell).trim();
  if (trimmed === '' || trimmed.toLowerCase() === 'na' || trimmed.toLowerCase() === 'null') {
    return { value: null, invalid: false };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < minVal || num > maxVal) {
    return { value: null, invalid: true };
  }
  return { value: Number(num.toFixed(2)), invalid: false };
}

/**
 * Parses a UKCEH COSMOS-UK 1D CSV string and validates site identity, header schema,
 * ISO timestamps, and physical bounds (`cosmos_vwc` in [0, 100]%, `pe` in [-5, 50] mm, `precip` in [0, 500] mm).
 *
 * @param {string} csvText
 * @param {string} expectedSiteId
 * @param {number} [nowMs=Date.now()]
 * @returns {{ valid: boolean, siteId: string|null, generatedAt: string|null, rows: Array<object>, rejectedCount: number, error?: string }}
 */
export function parseCosmosDailyCsv(csvText, expectedSiteId, nowMs = Date.now()) {
  if (typeof csvText !== 'string' || csvText.trim().length === 0) {
    return { valid: false, siteId: null, generatedAt: null, rows: [], rejectedCount: 0, error: 'Empty CSV body' };
  }

  const lines = csvText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').filter(l => l.trim().length > 0);
  if (lines.length < 5) {
    return { valid: false, siteId: null, generatedAt: null, rows: [], rejectedCount: 0, error: 'Truncated COSMOS-UK CSV' };
  }

  let siteId = null;
  let generatedAt = null;
  let parameterIds = null;
  let dataStartIdx = -1;

  for (let i = 0; i < lines.length; i++) {
    const parts = lines[i].split(',').map(s => s.trim());
    const key = parts[0];
    if (key === 'site-id') {
      siteId = (parts[1] || '').toUpperCase();
    } else if (key === 'timestamp') {
      generatedAt = parts[1] || null;
    } else if (key === 'parameter-id') {
      parameterIds = parts.slice(1);
    } else if (key === 'parameter-units') {
      if (Array.isArray(parameterIds)) {
        dataStartIdx = i + 1;
        break;
      }
    } else if (/^\d{4}-\d{2}-\d{2}/.test(key)) {
      dataStartIdx = i;
      break;
    }
  }

  if (!siteId || EXCLUDED_COSMOS_SITES.includes(siteId)) {
    return { valid: false, siteId, generatedAt, rows: [], rejectedCount: 0, error: `Excluded or missing site-id: ${siteId}` };
  }
  if (expectedSiteId && siteId !== expectedSiteId.toUpperCase()) {
    return { valid: false, siteId, generatedAt, rows: [], rejectedCount: 0, error: `Site mismatch: expected ${expectedSiteId}, got ${siteId}` };
  }
  if (!Array.isArray(parameterIds) || parameterIds.length === 0 || dataStartIdx < 0) {
    return { valid: false, siteId, generatedAt, rows: [], rejectedCount: 0, error: 'Missing parameter-id header' };
  }

  const vwcIdx = parameterIds.indexOf('cosmos_vwc');
  const peIdx = parameterIds.indexOf('pe');
  const precipIdx = parameterIds.indexOf('precip');
  if (vwcIdx < 0 && peIdx < 0 && precipIdx < 0) {
    return { valid: false, siteId, generatedAt, rows: [], rejectedCount: 0, error: 'Missing expected COSMOS parameters' };
  }

  const rows = [];
  let rejectedCount = 0;
  const qcCutoffMs = nowMs - COSMOS_QC_UNCHECKED_DAYS * 86_400_000;

  for (let i = dataStartIdx; i < lines.length; i++) {
    const cols = lines[i].split(',');
    const rawDate = (cols[0] || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}Z?)?$/.test(rawDate)) {
      rejectedCount++;
      continue;
    }
    const isoDate = rawDate.length === 10 ? `${rawDate}T00:00:00Z` : (rawDate.endsWith('Z') ? rawDate : `${rawDate}Z`);
    const parsedMs = Date.parse(isoDate);
    if (!Number.isFinite(parsedMs) || parsedMs > nowMs + 2 * 86_400_000) {
      rejectedCount++;
      continue;
    }

    const vwcRes = vwcIdx >= 0 ? sanitizeCosmosMetric(cols[vwcIdx + 1], 0, 100) : { value: null, invalid: false };
    const peRes = peIdx >= 0 ? sanitizeCosmosMetric(cols[peIdx + 1], -5, 50) : { value: null, invalid: false };
    const precipRes = precipIdx >= 0 ? sanitizeCosmosMetric(cols[precipIdx + 1], 0, 500) : { value: null, invalid: false };

    if (vwcRes.invalid || peRes.invalid || precipRes.invalid) {
      rejectedCount++;
    }

    if (vwcRes.value === null && peRes.value === null && precipRes.value === null) {
      continue;
    }

    rows.push({
      site_id: siteId,
      observed_date: isoDate,
      cosmos_vwc_pct: vwcRes.value,
      pe_mm: peRes.value,
      precip_mm: precipRes.value,
      is_unchecked_qc_window: parsedMs >= qcCutoffMs ? 1 : 0
    });
  }

  return {
    valid: true,
    siteId,
    generatedAt,
    rows,
    rejectedCount
  };
}

/**
 * Sanitizes groundwater borehole elevation in mAOD.
 * Note: Dorset chalk boreholes lie between ~101 and ~173 mAOD, so bounds are [0, 250] mAOD.
 *
 * @param {any} rawVal
 * @returns {number|null}
 */
export function sanitizeBoreholeLevel(rawVal) {
  if (rawVal === null || rawVal === undefined || rawVal === '') return null;
  const num = typeof rawVal === 'number' ? rawVal : Number(rawVal);
  if (!Number.isFinite(num) || num < 0 || num > 250) return null;
  return Number(num.toFixed(3));
}

function recordSyncStatus(dbInstance, sourceKey, status, nowIso, errorMessage = null) {
  if (!dbInstance || typeof dbInstance.prepare !== 'function') return;
  dbInstance.prepare(`
    INSERT INTO external_context_sync (source_key, last_attempt_at, last_success_at, last_status, last_error)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(source_key) DO UPDATE SET
      last_attempt_at = excluded.last_attempt_at,
      last_success_at = CASE WHEN excluded.last_status = 'ok' THEN excluded.last_success_at ELSE external_context_sync.last_success_at END,
      last_status = excluded.last_status,
      last_error = excluded.last_error
  `).run(
    sourceKey,
    nowIso,
    status === 'ok' ? nowIso : null,
    status,
    errorMessage ? String(errorMessage).slice(0, 500) : null
  );
}

/**
 * Polls UKCEH COSMOS-UK `NWYKE` and `SYDLG` zipped CSV endpoints and persists daily rows in SQLite.
 * On upstream failure (429/503/timeout/malformed ZIP/CSV), existing cached rows remain intact.
 *
 * @param {import('better-sqlite3').Database} dbInstance
 * @param {object} [options]
 * @param {typeof globalThis.fetch} [options.fetchFn=globalThis.fetch]
 * @param {number} [options.nowMs=Date.now()]
 * @param {number} [options.lookbackDays=35]
 * @param {number} [options.timeoutMs=15000]
 * @returns {Promise<{ ok: boolean, sites: Record<string, object> }>}
 */
export async function pollCosmosSoilMoisture(dbInstance, options = {}) {
  const fetchFn = options.fetchFn || globalThis.fetch;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_FETCH_TIMEOUT_MS;

  const siteResults = {};
  let anySuccess = false;
  const errors = [];

  const upsertStmt = dbInstance.prepare(`
    INSERT INTO cosmos_soil_moisture (
      site_id, observed_date, cosmos_vwc_pct, pe_mm, precip_mm, is_unchecked_qc_window, ingested_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(site_id, observed_date) DO UPDATE SET
      cosmos_vwc_pct = COALESCE(excluded.cosmos_vwc_pct, cosmos_soil_moisture.cosmos_vwc_pct),
      pe_mm = COALESCE(excluded.pe_mm, cosmos_soil_moisture.pe_mm),
      precip_mm = COALESCE(excluded.precip_mm, cosmos_soil_moisture.precip_mm),
      is_unchecked_qc_window = excluded.is_unchecked_qc_window,
      ingested_at = excluded.ingested_at
  `);

  const persistRows = dbInstance.transaction((rows) => {
    let written = 0;
    for (const r of rows) {
      const info = upsertStmt.run(
        r.site_id,
        r.observed_date,
        r.cosmos_vwc_pct,
        r.pe_mm,
        r.precip_mm,
        r.is_unchecked_qc_window,
        nowIso
      );
      if (info.changes > 0) written++;
    }
    return written;
  });

  for (const siteId of Object.keys(COSMOS_UK_STATIONS)) {
    let effectiveLookbackDays = options.lookbackDays;
    if (!Number.isFinite(effectiveLookbackDays)) {
      let cachedCount = 0;
      try {
        const cntRow = dbInstance.prepare(
          'SELECT COUNT(*) AS cnt FROM cosmos_soil_moisture WHERE site_id = ?'
        ).get(siteId);
        cachedCount = Number(cntRow?.cnt) || 0;
      } catch {
        cachedCount = 0;
      }
      effectiveLookbackDays = cachedCount < COSMOS_COLD_START_MIN_ROWS
        ? DEFAULT_COSMOS_LOOKBACK_DAYS
        : COSMOS_STEADY_LOOKBACK_DAYS;
    }
    const url = buildCosmosQueryUrl(siteId, { nowMs, lookbackDays: effectiveLookbackDays });
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== 'https:' || parsedUrl.hostname !== 'cosmos-api.ceh.ac.uk') {
      throw new Error(`SSRF Blocked: Unapproved COSMOS-UK target ${parsedUrl.origin}`);
    }

    try {
      const signal = globalThis.AbortSignal?.timeout ? globalThis.AbortSignal.timeout(timeoutMs) : undefined;
      const res = await fetchFn(url, {
        headers: { 'Accept': 'application/zip, text/csv' },
        redirect: 'error',
        signal
      });
      if (!res || !res.ok) {
        const msg = `HTTP ${res ? res.status : 'unknown'} for COSMOS-UK ${siteId}`;
        console.warn(`[COSMOS-UK Ingest Warning] ${msg}`);
        errors.push(msg);
        siteResults[siteId] = { ok: false, inserted: 0, error: msg };
        continue;
      }

      const rawContentLen = res.headers?.get ? Number(res.headers.get('content-length')) : NaN;
      if (Number.isFinite(rawContentLen) && rawContentLen > MAX_ZIP_BYTES) {
        const msg = `COSMOS-UK ${siteId} ZIP content-length (${rawContentLen}) exceeds ${MAX_ZIP_BYTES} bytes`;
        console.warn(`[COSMOS-UK Ingest Warning] ${msg}`);
        errors.push(msg);
        siteResults[siteId] = { ok: false, inserted: 0, error: msg };
        continue;
      }

      const arrBuf = await res.arrayBuffer();
      const extracted = extractFirstCsvFromZipBuffer(Buffer.from(arrBuf));
      if (!extracted) {
        const msg = `Invalid or corrupt ZIP payload for COSMOS-UK ${siteId}`;
        console.warn(`[COSMOS-UK Ingest Warning] ${msg}`);
        errors.push(msg);
        siteResults[siteId] = { ok: false, inserted: 0, error: msg };
        continue;
      }

      const parsed = parseCosmosDailyCsv(extracted.csvText, siteId, nowMs);
      if (!parsed.valid) {
        const msg = `Malformed CSV for COSMOS-UK ${siteId}: ${parsed.error}`;
        console.warn(`[COSMOS-UK Ingest Warning] ${msg}`);
        errors.push(msg);
        siteResults[siteId] = { ok: false, inserted: 0, error: msg };
        continue;
      }

      const written = persistRows(parsed.rows);
      anySuccess = true;
      siteResults[siteId] = {
        ok: true,
        rows_parsed: parsed.rows.length,
        written,
        rejected: parsed.rejectedCount
      };
    } catch (err) {
      const msg = `${siteId}: ${err?.message || 'fetch failed'}`;
      console.warn(`[COSMOS-UK Ingest Warning] ${msg}`);
      errors.push(msg);
      siteResults[siteId] = { ok: false, inserted: 0, error: msg };
    }
  }

  recordSyncStatus(
    dbInstance,
    'cosmos_uk',
    anySuccess ? 'ok' : 'error',
    nowIso,
    errors.length > 0 ? errors.join('; ') : null
  );

  return { ok: anySuccess, sites: siteResults };
}

/**
 * Polls live EA Flood Monitoring API readings for the 4 Dorset/Wessex chalk boreholes
 * (`44239`, `44240`, `44237`, `44236`) and persists valid readings in SQLite.
 *
 * @param {import('better-sqlite3').Database} dbInstance
 * @param {object} [options]
 * @param {typeof globalThis.fetch} [options.fetchFn=globalThis.fetch]
 * @param {number} [options.nowMs=Date.now()]
 * @param {number} [options.limit=720]
 * @param {number} [options.timeoutMs=15000]
 * @returns {Promise<{ ok: boolean, stations: Record<string, object> }>}
 */
export async function pollDorsetBoreholes(dbInstance, options = {}) {
  const fetchFn = options.fetchFn || globalThis.fetch;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? Math.min(1000, Math.floor(options.limit)) : 720;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_FETCH_TIMEOUT_MS;

  const stationResults = {};
  let anySuccess = false;
  const errors = [];

  const insertStmt = dbInstance.prepare(`
    INSERT INTO groundwater_boreholes (station_id, measure_id, date_time, level_mAOD, ingested_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(station_id, date_time) DO UPDATE SET
      level_mAOD = excluded.level_mAOD,
      ingested_at = excluded.ingested_at
  `);

  const persistReadings = dbInstance.transaction((rows) => {
    let written = 0;
    for (const r of rows) {
      const info = insertStmt.run(r.station_id, r.measure_id, r.date_time, r.level_mAOD, nowIso);
      if (info.changes > 0) written++;
    }
    return written;
  });

  for (const station of Object.values(DORSET_BOREHOLE_STATIONS)) {
    const url = `${EA_API_ORIGIN}/flood-monitoring/id/measures/${station.measure_id}/readings?_sorted&_limit=${limit}`;
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== 'https:' || parsedUrl.hostname !== 'environment.data.gov.uk') {
      throw new Error(`SSRF Blocked: Unapproved borehole target ${parsedUrl.origin}`);
    }

    try {
      const signal = globalThis.AbortSignal?.timeout ? globalThis.AbortSignal.timeout(timeoutMs) : undefined;
      const res = await fetchFn(url, {
        headers: { 'Accept': 'application/json' },
        redirect: 'error',
        signal
      });
      if (!res || !res.ok) {
        const msg = `HTTP ${res ? res.status : 'unknown'} for borehole ${station.station_id}`;
        console.warn(`[Dorset Borehole Warning] ${msg}`);
        errors.push(msg);
        stationResults[station.station_id] = { ok: false, written: 0, error: msg };
        continue;
      }

      const payload = await res.json();
      if (!payload || !Array.isArray(payload.items)) {
        const msg = `Malformed JSON envelope for borehole ${station.station_id}`;
        console.warn(`[Dorset Borehole Warning] ${msg}`);
        errors.push(msg);
        stationResults[station.station_id] = { ok: false, written: 0, error: msg };
        continue;
      }

      const cleanRows = [];
      let rejected = 0;
      for (const item of payload.items) {
        if (!item || typeof item !== 'object') {
          rejected++;
          continue;
        }
        const dt = typeof item.dateTime === 'string' ? item.dateTime.trim() : '';
        const dtMs = dt ? Date.parse(dt) : NaN;
        const level = sanitizeBoreholeLevel(item.value);
        if (!Number.isFinite(dtMs) || dtMs > nowMs + 15 * 60_000 || level === null) {
          rejected++;
          continue;
        }
        cleanRows.push({
          station_id: station.station_id,
          measure_id: station.measure_id,
          date_time: new Date(dtMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
          level_mAOD: level
        });
      }

      const written = persistReadings(cleanRows);
      anySuccess = true;
      stationResults[station.station_id] = {
        ok: true,
        items_valid: cleanRows.length,
        written,
        rejected
      };
    } catch (err) {
      const msg = `${station.station_id}: ${err?.message || 'fetch failed'}`;
      console.warn(`[Dorset Borehole Warning] ${msg}`);
      errors.push(msg);
      stationResults[station.station_id] = { ok: false, written: 0, error: msg };
    }
  }

  recordSyncStatus(
    dbInstance,
    'ea_dorset_boreholes',
    anySuccess ? 'ok' : 'error',
    nowIso,
    errors.length > 0 ? errors.join('; ') : null
  );

  return { ok: anySuccess, stations: stationResults };
}

function shouldRunDailySync(dbInstance, sourceKey, minIntervalMs, nowMs) {
  try {
    const row = dbInstance.prepare(
      'SELECT last_success_at, last_attempt_at FROM external_context_sync WHERE source_key = ?'
    ).get(sourceKey);
    if (!row) return true;
    const refTs = row.last_success_at || row.last_attempt_at;
    if (!refTs) return true;
    const refMs = Date.parse(refTs);
    if (!Number.isFinite(refMs)) return true;
    return (nowMs - refMs) >= minIntervalMs;
  } catch {
    return true;
  }
}

/**
 * Fault-isolated non-blocking sync coordinator for COSMOS-UK and Dorset chalk boreholes.
 * Enforces single-flight guard and respects daily cooldown unless `force: true`.
 *
 * @param {import('better-sqlite3').Database} dbInstance
 * @param {object} [options]
 * @returns {Promise<{ skipped: boolean, cosmos?: object, boreholes?: object }>}
 */
export async function syncCosmosAndBoreholes(dbInstance, options = {}) {
  if (isSyncActive) {
    return { skipped: true };
  }
  isSyncActive = true;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const force = Boolean(options.force);

  try {
    const runCosmos = force || shouldRunDailySync(
      dbInstance,
      'cosmos_uk',
      options.cosmosIntervalMs ?? DEFAULT_COSMOS_POLL_INTERVAL_MS,
      nowMs
    );
    const runBoreholes = force || shouldRunDailySync(
      dbInstance,
      'ea_dorset_boreholes',
      options.boreholeIntervalMs ?? DEFAULT_BOREHOLE_POLL_INTERVAL_MS,
      nowMs
    );

    const [cosmosOutcome, boreholeOutcome] = await Promise.allSettled([
      runCosmos ? pollCosmosSoilMoisture(dbInstance, options) : Promise.resolve({ skipped: true }),
      runBoreholes ? pollDorsetBoreholes(dbInstance, options) : Promise.resolve({ skipped: true })
    ]);

    return {
      skipped: false,
      cosmos: cosmosOutcome.status === 'fulfilled'
        ? cosmosOutcome.value
        : { ok: false, error: cosmosOutcome.reason?.message || 'COSMOS sync rejected' },
      boreholes: boreholeOutcome.status === 'fulfilled'
        ? boreholeOutcome.value
        : { ok: false, error: boreholeOutcome.reason?.message || 'Borehole sync rejected' }
    };
  } finally {
    isSyncActive = false;
  }
}

function classifyBoreholeBand(level, stationMeta) {
  if (typeof level !== 'number' || !Number.isFinite(level)) return 'UNAVAILABLE';
  if (level >= stationMeta.typical_range_high_mAOD) return 'ABOVE_TYPICAL';
  if (level <= stationMeta.typical_range_low_mAOD) return 'BELOW_TYPICAL';
  return 'WITHIN_TYPICAL';
}

function meanOfFinite(values) {
  const nums = values.filter(v => typeof v === 'number' && Number.isFinite(v));
  if (nums.length === 0) return null;
  const sum = nums.reduce((acc, n) => acc + n, 0);
  return Number((sum / nums.length).toFixed(2));
}

/**
 * Builds the read-only soil moisture, potential evaporation, and Dorset chalk borehole
 * context block from SQLite for `/api/status`, `/api/rainfall`, and downstream `API_30` calibration.
 * Null-safe when SQLite tables are empty or stale ([RULE-HUM-01], [RULE-PROV-01], [RULE-CALC-01]).
 *
 * @param {import('better-sqlite3').Database|null|undefined} dbInstance
 * @param {object} [options]
 * @param {number} [options.nowMs=Date.now()]
 * @returns {object}
 */
export function getSoilAndGroundwaterContext(dbInstance, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const updatedAt = new Date(nowMs).toISOString();

  const cosmosSites = [];
  const boreholes = [];
  let syncRows = [];

  const hasDb = Boolean(dbInstance && typeof dbInstance.prepare === 'function');
  if (hasDb) {
    try {
      syncRows = dbInstance.prepare('SELECT source_key, last_attempt_at, last_success_at, last_status, last_error FROM external_context_sync').all();
    } catch {
      syncRows = [];
    }
  }
  const syncMap = new Map(syncRows.map(r => [r.source_key, r]));

  for (const siteMeta of Object.values(COSMOS_UK_STATIONS)) {
    let recentRows = [];
    if (hasDb) {
      try {
        recentRows = dbInstance.prepare(`
          SELECT observed_date, cosmos_vwc_pct, pe_mm, precip_mm, is_unchecked_qc_window
          FROM cosmos_soil_moisture
          WHERE site_id = ?
          ORDER BY observed_date DESC
          LIMIT 365
        `).all(siteMeta.site_id);
      } catch {
        recentRows = [];
      }
    }

    const latestVwcRow = recentRows.find(r => typeof r.cosmos_vwc_pct === 'number' && Number.isFinite(r.cosmos_vwc_pct)) || null;
    const latestPeRow = recentRows.find(r => typeof r.pe_mm === 'number' && Number.isFinite(r.pe_mm)) || null;
    const latestAnyRow = recentRows[0] || null;

    const latestObsDate = latestVwcRow?.observed_date || latestAnyRow?.observed_date || null;
    const latestObsMs = latestObsDate ? Date.parse(latestObsDate) : NaN;
    const ageDays = Number.isFinite(latestObsMs)
      ? Math.max(0, Math.floor((nowMs - latestObsMs) / 86_400_000))
      : null;
    const isStale = ageDays === null || ageDays > COSMOS_STALE_AFTER_DAYS;

    const pe7d = meanOfFinite(recentRows.slice(0, 7).map(r => r.pe_mm));
    const vwc7d = meanOfFinite(recentRows.slice(0, 7).map(r => r.cosmos_vwc_pct));

    const calMeta = COSMOS_WETNESS_CALIBRATION[siteMeta.site_id];
    const latestPercentile = latestVwcRow
      ? computeCosmosVwcPercentile(latestVwcRow.cosmos_vwc_pct, siteMeta.site_id)
      : null;
    const bandMeta = latestPercentile !== null
      ? classifyCatchmentWetnessBand(latestPercentile)
      : null;
    const dryingLabel = latestPeRow
      ? formatCosmosDryingLabel(latestPeRow.pe_mm)
      : null;

    cosmosSites.push({
      site_id: siteMeta.site_id,
      name: siteMeta.name,
      region: siteMeta.region,
      hydro_role: siteMeta.hydro_role,
      altitude_mASL: siteMeta.altitude_mASL,
      lat: siteMeta.lat,
      long: siteMeta.long,
      latest_observed_date: latestObsDate,
      latest_vwc_pct: latestVwcRow ? latestVwcRow.cosmos_vwc_pct : null,
      latest_vwc_date: latestVwcRow ? latestVwcRow.observed_date : null,
      latest_pe_mm_day: latestPeRow ? latestPeRow.pe_mm : null,
      latest_pe_date: latestPeRow ? latestPeRow.observed_date : null,
      latest_precip_mm: latestAnyRow && typeof latestAnyRow.precip_mm === 'number' ? latestAnyRow.precip_mm : null,
      mean_vwc_7d_pct: vwc7d,
      mean_pe_7d_mm_day: pe7d,
      is_unchecked_qc_window: latestAnyRow ? Boolean(latestAnyRow.is_unchecked_qc_window) : true,
      age_days: ageDays,
      is_stale: isStale,
      history_days_cached: recentRows.length,
      calibration_4yr: calMeta
        ? {
            min_pct: calMeta.min_pct,
            p25_pct: calMeta.p25_pct,
            p50_pct: calMeta.p50_pct,
            p75_pct: calMeta.p75_pct,
            p90_pct: calMeta.p90_pct,
            max_pct: calMeta.max_pct,
            latest_percentile: latestPercentile,
            band_code: bandMeta ? bandMeta.code : null,
            drying_label: dryingLabel
          }
        : null,
      series_daily: recentRows.slice(0, 365).reverse().map(r => ({
        date: r.observed_date,
        cosmos_vwc_pct: r.cosmos_vwc_pct ?? null,
        pe_mm: r.pe_mm ?? null,
        precip_mm: r.precip_mm ?? null,
        is_unchecked_qc_window: Boolean(r.is_unchecked_qc_window)
      }))
    });
  }

  for (const stMeta of Object.values(DORSET_BOREHOLE_STATIONS)) {
    let rows = [];
    if (hasDb) {
      try {
        rows = dbInstance.prepare(`
          SELECT date_time, level_mAOD
          FROM groundwater_boreholes
          WHERE station_id = ?
          ORDER BY date_time DESC
          LIMIT 800
        `).all(stMeta.station_id);
      } catch {
        rows = [];
      }
    }

    const latest = rows[0] || null;
    const latestMs = latest ? Date.parse(latest.date_time) : NaN;
    const ageMinutes = Number.isFinite(latestMs)
      ? Math.max(0, Math.round((nowMs - latestMs) / 60_000))
      : null;
    const isStale = ageMinutes === null || ageMinutes > BOREHOLE_STALE_AFTER_HOURS * 60;

    let delta24hM = null;
    let delta7dM = null;
    if (latest && Number.isFinite(latestMs)) {
      const target24hMs = latestMs - 24 * 3600_000;
      const prior24h = rows.find(r => {
        const ms = Date.parse(r.date_time);
        return Number.isFinite(ms) && ms <= target24hMs + 30 * 60_000 && ms >= target24hMs - 3 * 3600_000;
      });
      if (prior24h) {
        delta24hM = Number((latest.level_mAOD - prior24h.level_mAOD).toFixed(3));
      }

      const target7dMs = latestMs - 7 * 86_400_000;
      const prior7d = rows.find(r => {
        const ms = Date.parse(r.date_time);
        return Number.isFinite(ms) && ms <= target7dMs + 6 * 3600_000 && ms >= target7dMs - 12 * 3600_000;
      });
      if (prior7d) {
        delta7dM = Number((latest.level_mAOD - prior7d.level_mAOD).toFixed(3));
      }
    }

    boreholes.push({
      station_id: stMeta.station_id,
      name: stMeta.name,
      aquifer: stMeta.aquifer,
      measure_id: stMeta.measure_id,
      lat: stMeta.lat,
      long: stMeta.long,
      latest_timestamp: latest ? latest.date_time : null,
      level_mAOD: latest ? latest.level_mAOD : null,
      delta_24h_m: delta24hM,
      delta_7d_m: delta7dM,
      typical_range_low_mAOD: stMeta.typical_range_low_mAOD,
      typical_range_high_mAOD: stMeta.typical_range_high_mAOD,
      range_band: classifyBoreholeBand(latest ? latest.level_mAOD : null, stMeta),
      age_minutes: ageMinutes,
      is_stale: isStale
    });
  }

  const activeCosmosCount = cosmosSites.filter(s => !s.is_stale && s.latest_vwc_pct !== null).length;
  const activeBoreholeCount = boreholes.filter(b => !b.is_stale && b.level_mAOD !== null).length;

  const meanPe7d = meanOfFinite(cosmosSites.map(s => s.mean_pe_7d_mm_day));
  const meanVwcLatest = meanOfFinite(cosmosSites.map(s => s.latest_vwc_pct));

  const cosmosSync = syncMap.get('cosmos_uk');
  const boreholeSync = syncMap.get('ea_dorset_boreholes');

  const risingCount = boreholes.filter(b => !b.is_stale && typeof b.delta_7d_m === 'number' && b.delta_7d_m > 0.01).length;
  const fallingCount = boreholes.filter(b => !b.is_stale && typeof b.delta_7d_m === 'number' && b.delta_7d_m < -0.01).length;
  const steadyCount = boreholes.filter(b => !b.is_stale && typeof b.delta_7d_m === 'number' && Math.abs(b.delta_7d_m) <= 0.01).length;
  const reporting7dCount = risingCount + fallingCount + steadyCount;
  const trendParts = [];
  if (risingCount > 0) trendParts.push(`${risingCount} rising`);
  if (fallingCount > 0) trendParts.push(`${fallingCount} falling`);
  if (steadyCount > 0) trendParts.push(`${steadyCount} steady`);
  const trendSummaryText = reporting7dCount > 0
    ? `${trendParts.join(', ')} over 7 days`
    : '7-day borehole trend awaiting data';

  return {
    status: (activeCosmosCount > 0 || activeBoreholeCount > 0) ? 'live' : 'unavailable',
    updated_at: updatedAt,
    cosmos_uk: {
      status: activeCosmosCount > 0 ? 'live' : (cosmosSites.some(s => s.history_days_cached > 0) ? 'stale' : 'unavailable'),
      provenance: COSMOS_UK_PROVENANCE,
      last_sync_at: cosmosSync?.last_success_at || null,
      last_sync_status: cosmosSync?.last_status || 'pending',
      sites: cosmosSites
    },
    dorset_boreholes: {
      status: activeBoreholeCount > 0 ? 'live' : (boreholes.some(b => b.level_mAOD !== null) ? 'stale' : 'unavailable'),
      provenance: BOREHOLE_PROVENANCE,
      last_sync_at: boreholeSync?.last_success_at || null,
      last_sync_status: boreholeSync?.last_status || 'pending',
      trend_summary_7d: {
        rising_count: risingCount,
        falling_count: fallingCount,
        steady_count: steadyCount,
        reporting_count: reporting7dCount,
        summary_text: trendSummaryText
      },
      stations: boreholes
    },
    evaporation_context: {
      mean_pe_7d_mm_day: meanPe7d,
      mean_vwc_latest_pct: meanVwcLatest,
      high_evap_drying_signal: typeof meanPe7d === 'number' && meanPe7d >= 1.5,
      note: 'Observed UKCEH COSMOS-UK potential evaporation (PE, mm/day) and volumetric water content (%) for validating API_30 decay during warm/windy spells. Last 10 days unchecked / subject to routine UKCEH weekly quality control checks.'
    }
  };
}
