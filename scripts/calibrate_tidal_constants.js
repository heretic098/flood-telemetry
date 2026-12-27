#!/usr/bin/env node
/**
 * Phase 0 / Gate 1: 5-Year UNESCO IOC Hinkley & Ilfracombe Harmonic Calibration,
 * Phase-Offset / Neap-Damping Verification, Dunball Gate-Timing Re-Verification,
 * and < 3 KB Static Constants Artifact Generator (`data/tidal_constants.json`).
 *
 * Strictly offline calibration once `--fetch` populates `data/tidal_poc_cache/tidal_poc_ioc_5yr.json`.
 * Never modifies `src/js/contracts/`, UI files, or SQLite databases (`{ readonly: true }`).
 *
 * Modes:
 *   node scripts/calibrate_tidal_constants.js --fetch   # Resumable 5+ yr IOC fetch -> gitignored cache
 *   node scripts/calibrate_tidal_constants.js           # QC, POL-45 fit, benchmarks & write data/tidal_constants.json
 */

import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const ROOT_DIR = path.resolve(new URL('..', import.meta.url).pathname);
const DATA_ROOT_DIR = process.env.TIDAL_CALIB_DATA_DIR
  ? path.resolve(process.env.TIDAL_CALIB_DATA_DIR)
  : ROOT_DIR;
const EA_ARCHIVE_DB = path.resolve(DATA_ROOT_DIR, 'ea_somerset_archive.db');
const TELEMETRY_DB = path.resolve(DATA_ROOT_DIR, 'telemetry.db');
const IOC_5YR_CACHE = path.resolve(DATA_ROOT_DIR, 'data/tidal_poc_cache/tidal_poc_ioc_5yr.json');
const WEATHER_CACHE = path.resolve(DATA_ROOT_DIR, 'data/tidal_poc_cache/tidal_poc_offshore_weather.json');
const PREV_WEATHER_CACHE = path.resolve(DATA_ROOT_DIR, 'data/tidal_poc_cache/tidal_poc_previous_runs_weather.json');
const STORM_IOC_CACHE = path.resolve(DATA_ROOT_DIR, 'data/tidal_poc_cache/tidal_poc_ioc_storms.json');
const STORM_WX_CACHE = path.resolve(DATA_ROOT_DIR, 'data/tidal_poc_cache/tidal_poc_ioc_storm_weather.json');
const RAIN_5YR_CACHE = path.resolve(DATA_ROOT_DIR, 'data/tidal_poc_cache/tidal_poc_catchment_rainfall_5yr.json');
const OUT_CONSTANTS_PATH = path.resolve(ROOT_DIR, 'data/tidal_constants.json');

const FETCH_MODE = process.argv.includes('--fetch');

const DEG = Math.PI / 180;
const J2000_MS = Date.UTC(2000, 0, 1, 12, 0, 0);
const STEP_15M_MS = 15 * 60000;
const HOUR_MS = 3600000;
const DAY_MS = 86400000;

const HINK_CD_TO_ODN_M = -5.90;
const ILFA_CD_TO_ODN_M = -4.80;

// Canonical POL-45 Constituent Order (35 standard/seasonal + 10 Proudman shallow-water compounds)
// Fixed reference epoch: 2021-01-01T00:00:00Z
const EPOCH_T0_ISO = '2021-01-01T00:00:00Z';
const EPOCH_T0_MS = Date.parse(EPOCH_T0_ISO);

const POL_45_CONSTITUENTS = [
  { name: 'M2', speed: 28.9841042 },
  { name: 'S2', speed: 30.0 },
  { name: 'K1', speed: 15.0410686 },
  { name: 'O1', speed: 13.9430356 },
  { name: 'M4', speed: 57.9682084 },
  { name: 'MS4', speed: 58.9841042 },
  { name: 'N2', speed: 28.4397295 },
  { name: 'MU2', speed: 27.9682084 },
  { name: 'L2', speed: 29.5284789, nodalKey: 'L2_2MN2' },
  { name: 'NU2', speed: 28.5125831 },
  { name: 'LDA2', speed: 29.4556253 },
  { name: '2SM2', speed: 31.0158958 },
  { name: '2N2', speed: 27.8953548 },
  { name: 'Q1', speed: 13.3986609 },
  { name: 'MK3', speed: 44.0251729 },
  { name: 'MO3', speed: 42.9271398 },
  { name: 'MN4', speed: 57.4238337 },
  { name: 'S4', speed: 60.0 },
  { name: 'M6', speed: 86.9523127 },
  { name: '2MS6', speed: 87.9682084 },
  { name: '2MN6', speed: 86.407938 },
  { name: 'M8', speed: 115.9364169 },
  { name: 'K2', speed: 30.0821373 },
  { name: 'P1', speed: 14.9589314 },
  { name: 'J1', speed: 15.5854433 },
  { name: 'OO1', speed: 16.1391017 },
  { name: 'SN4', speed: 58.4397295 },
  { name: '2SM6', speed: 88.9841042 },
  { name: '3MS8', speed: 116.9523127 },
  { name: 'Mm', speed: 0.5443747 },
  { name: 'MSf', speed: 1.0158958 },
  { name: 'Mf', speed: 1.0980331 },
  { name: 'T2', speed: 29.9589333 },
  { name: 'Sa', speed: 0.0410686 },
  { name: 'Ssa', speed: 0.0821373 },
  { name: 'MSN2', speed: 30.5443747 },
  { name: 'SKM2', speed: 31.0980331 },
  { name: 'MNS2', speed: 27.4238337 },
  { name: 'MKS2', speed: 29.0662415 },
  { name: '3M2S2', speed: 26.9523126 },
  { name: 'MSK2', speed: 28.9019669 },
  { name: 'M3', speed: 43.4761563 },
  { name: 'OQ2', speed: 27.3416964 },
  { name: 'MNUS2', speed: 27.4966873 },
  { name: '3MS4', speed: 56.9523127 }
];

// ---------------------------------------------------------------------------
// 1. Astronomical Arguments & 18.6-Year Nodal Factors
// ---------------------------------------------------------------------------

function astroArgs(ms) {
  const d = (ms - J2000_MS) / DAY_MS;
  const T = d / 36525.0;
  const s = 218.3164477 + 481267.88123421 * T - 0.0015786 * T * T;
  const h = 280.4664567 + 36000.76982779 * T + 0.0003032 * T * T;
  const p = 83.3532465 + 4069.0137287 * T - 0.01032 * T * T;
  const N = 125.044555 - 1934.1362608 * T + 0.0020754 * T * T;
  return { s, h, p, N };
}

function computeNodalFactors(ms) {
  const { N } = astroArgs(ms);
  const Nrad = N * DEG;

  const fM2 = 1.0004 - 0.0373 * Math.cos(Nrad) + 0.0002 * Math.cos(2 * Nrad);
  const uM2 = -2.14 * Math.sin(Nrad);

  const fK2 =
    1.0241 +
    0.2863 * Math.cos(Nrad) +
    0.0083 * Math.cos(2 * Nrad) -
    0.0015 * Math.cos(3 * Nrad);
  const uK2 =
    -17.74 * Math.sin(Nrad) +
    0.68 * Math.sin(2 * Nrad) -
    0.04 * Math.sin(3 * Nrad);

  const fK1 =
    1.006 +
    0.115 * Math.cos(Nrad) -
    0.0088 * Math.cos(2 * Nrad) +
    0.0006 * Math.cos(3 * Nrad);
  const uK1 =
    -8.86 * Math.sin(Nrad) +
    0.68 * Math.sin(2 * Nrad) -
    0.07 * Math.sin(3 * Nrad);

  const fO1 =
    1.0089 +
    0.1871 * Math.cos(Nrad) -
    0.0147 * Math.cos(2 * Nrad) +
    0.0014 * Math.cos(3 * Nrad);
  const uO1 =
    10.8 * Math.sin(Nrad) -
    1.34 * Math.sin(2 * Nrad) +
    0.19 * Math.sin(3 * Nrad);

  const fJ1 =
    1.0129 +
    0.1676 * Math.cos(Nrad) -
    0.017 * Math.cos(2 * Nrad) +
    0.0016 * Math.cos(3 * Nrad);
  const uJ1 =
    -12.94 * Math.sin(Nrad) +
    1.34 * Math.sin(2 * Nrad) -
    0.19 * Math.sin(3 * Nrad);

  const fOO1 =
    1.1027 +
    0.6504 * Math.cos(Nrad) +
    0.0317 * Math.cos(2 * Nrad) -
    0.0014 * Math.cos(3 * Nrad);
  const uOO1 =
    -36.68 * Math.sin(Nrad) +
    4.02 * Math.sin(2 * Nrad) -
    0.57 * Math.sin(3 * Nrad);

  const fMm = 1.0 - 0.13 * Math.cos(Nrad);
  const fMf = 1.043 + 0.414 * Math.cos(Nrad);
  const uMf = -23.7 * Math.sin(Nrad) + 2.7 * Math.sin(2 * Nrad);

  const fM2_2 = fM2 * fM2;
  const fM2_3 = fM2_2 * fM2;
  const fM2_4 = fM2_2 * fM2_2;

  return {
    M2: { f: fM2, u: uM2 },
    S2: { f: 1.0, u: 0.0 },
    N2: { f: fM2, u: uM2 },
    K2: { f: fK2, u: uK2 },
    L2_2MN2: { f: fM2_3, u: uM2 },
    MU2: { f: fM2, u: uM2 },
    NU2: { f: fM2, u: uM2 },
    LDA2: { f: fM2, u: uM2 },
    '2N2': { f: fM2, u: uM2 },
    '2SM2': { f: fM2, u: -uM2 },
    T2: { f: 1.0, u: 0.0 },
    MSN2: { f: fM2_2, u: 0.0 },
    MNS2: { f: fM2_2, u: 2 * uM2 },
    SKM2: { f: fK2 * fM2, u: uK2 - uM2 },
    MKS2: { f: fM2 * fK2, u: uM2 + uK2 },
    MSK2: { f: fM2 * fK2, u: uM2 - uK2 },
    '3M2S2': { f: fM2_3, u: 3 * uM2 },
    MNUS2: { f: fM2_2, u: 2 * uM2 },
    OQ2: { f: fO1 * fO1, u: 2 * uO1 },
    K1: { f: fK1, u: uK1 },
    O1: { f: fO1, u: uO1 },
    P1: { f: 1.0, u: 0.0 },
    Q1: { f: fO1, u: uO1 },
    J1: { f: fJ1, u: uJ1 },
    OO1: { f: fOO1, u: uOO1 },
    MK3: { f: fM2 * fK1, u: uM2 + uK1 },
    MO3: { f: fM2 * fO1, u: uM2 + uO1 },
    M3: { f: Math.pow(fM2, 1.5), u: 1.5 * uM2 },
    M4: { f: fM2_2, u: 2 * uM2 },
    MS4: { f: fM2, u: uM2 },
    MN4: { f: fM2_2, u: 2 * uM2 },
    SN4: { f: fM2, u: uM2 },
    S4: { f: 1.0, u: 0.0 },
    '3MS4': { f: fM2_3, u: 3 * uM2 },
    M6: { f: fM2_3, u: 3 * uM2 },
    '2MS6': { f: fM2_2, u: 2 * uM2 },
    '2MN6': { f: fM2_3, u: 3 * uM2 },
    '2SM6': { f: fM2, u: uM2 },
    M8: { f: fM2_4, u: 4 * uM2 },
    '3MS8': { f: fM2_3, u: 3 * uM2 },
    Mm: { f: fMm, u: 0.0 },
    MSf: { f: fM2, u: -uM2 },
    Mf: { f: fMf, u: uMf },
    Sa: { f: 1.0, u: 0.0 },
    Ssa: { f: 1.0, u: 0.0 }
  };
}

// ---------------------------------------------------------------------------
// 2. Resumable UNESCO IOC 5-Year Fetch (--fetch)
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function fetchJsonWithRetry(url, label, retries = 4) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'somerset-flood-telemetry-calibration/2.9' }
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const txt = await res.text();
      if (!txt.trim()) return [];
      return JSON.parse(txt);
    } catch (err) {
      if (attempt === retries) {
        console.error(`[FETCH FAIL] ${label}: ${err.message}`);
        return null;
      }
      await sleep(750 * attempt);
    }
  }
  return null;
}

/**
 * Fetch IOC range adaptively in <= 10-day chunks (<= 960 rows at 15 min),
 * automatically subdividing if a chunk exceeds 1250 rows to prevent server-side row caps.
 */
async function fetchIocChunk(code, startMs, endMs) {
  const tStart = new Date(startMs).toISOString().slice(0, 19);
  const tStop = new Date(endMs).toISOString().slice(0, 19);
  const url =
    `https://www.ioc-sealevelmonitoring.org/service.php?query=data` +
    `&code=${encodeURIComponent(code)}&timestart=${tStart}&timestop=${tStop}`;
  const rows = await fetchJsonWithRetry(url, `IOC ${code} ${tStart}..${tStop}`);
  if (!Array.isArray(rows)) return null;
  if (rows.length >= 1250 && endMs - startMs > 2 * DAY_MS) {
    const midMs = Math.floor((startMs + endMs) / 2);
    const left = await fetchIocChunk(code, startMs, midMs);
    await sleep(120);
    const right = await fetchIocChunk(code, midMs + 1000, endMs);
    if (left === null || right === null) return null;
    return [...left, ...right];
  }
  return rows;
}

async function runFetch() {
  fs.mkdirSync(path.dirname(IOC_5YR_CACHE), { recursive: true });

  const startMs = Date.UTC(2020, 10, 16, 0, 0, 0); // 2020-11-16 (6.04 years -> full 5+ yrs even with gaps)
  const endMs = Date.UTC(2026, 11, 1, 23, 59, 59);   // 2026-12-01 inclusive

  let cache = {
    fetchedAt: null,
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
    stations: {
      hink: { completedChunks: {}, rowsByKey: {} },
      ilfa: { completedChunks: {}, rowsByKey: {} }
    }
  };
  if (fs.existsSync(IOC_5YR_CACHE)) {
    try {
      const existing = JSON.parse(fs.readFileSync(IOC_5YR_CACHE, 'utf8'));
      if (existing?.stations?.hink && existing?.stations?.ilfa) cache = existing;
    } catch {
      // ignore corrupt partial
    }
  }

  const chunkSpanMs = 10 * DAY_MS;
  for (const code of ['hink', 'ilfa']) {
    const st = cache.stations[code];
    let fetchedChunks = 0;
    let totalChunks = 0;
    for (let cStart = startMs; cStart <= endMs; cStart += chunkSpanMs) {
      totalChunks++;
      const cEnd = Math.min(endMs, cStart + chunkSpanMs - 1000);
      const key = new Date(cStart).toISOString().slice(0, 10);
      if (st.completedChunks[key] !== undefined) continue;

      const rows = await fetchIocChunk(code, cStart, cEnd);
      if (rows === null) {
        console.warn(`  [${code}] skipping failed chunk ${key} (will retry on resume)`);
        continue;
      }
      for (const r of rows) {
        if (!r || r.stime === undefined || r.slevel === undefined) continue;
        const rk = `${r.sensor || 'default'}|${r.stime}`;
        st.rowsByKey[rk] = [r.stime, Number(r.slevel), r.sensor || 'default'];
      }
      st.completedChunks[key] = rows.length;
      fetchedChunks++;
      if (fetchedChunks % 20 === 0) {
        cache.fetchedAt = new Date().toISOString();
        fs.writeFileSync(IOC_5YR_CACHE, JSON.stringify(cache));
        console.log(`  [${code}] progress: ${Object.keys(st.completedChunks).length}/${totalChunks} chunks (${Object.keys(st.rowsByKey).length} unique rows)`);
      }
      await sleep(100);
    }
    cache.fetchedAt = new Date().toISOString();
    fs.writeFileSync(IOC_5YR_CACHE, JSON.stringify(cache));
    console.log(`  [${code}] complete: ${Object.keys(st.completedChunks).length}/${totalChunks} chunks, ${Object.keys(st.rowsByKey).length} unique rows`);
  }
  console.log(`Saved 5+ yr IOC cache -> ${IOC_5YR_CACHE}`);
}

// ---------------------------------------------------------------------------
// 3. Linear Algebra & Harmonic / Ridge Helpers
// ---------------------------------------------------------------------------

function solveLinearSystem(A, b) {
  const n = A.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let maxRow = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[maxRow][col])) maxRow = r;
    }
    [M[col], M[maxRow]] = [M[maxRow], M[col]];
    const pivot = M[col][col];
    if (Math.abs(pivot) < 1e-12) continue;
    for (let j = col; j <= n; j++) M[col][j] /= pivot;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      if (factor === 0) continue;
      for (let j = col; j <= n; j++) M[r][j] -= factor * M[col][j];
    }
  }
  return M.map(row => row[n]);
}

function fitRidgeOLS(X, y, lambda = 1e-2) {
  const n = X.length;
  const k = X[0].length;
  const means = new Array(k).fill(0);
  const stds = new Array(k).fill(1);
  for (let j = 0; j < k; j++) {
    let s = 0;
    for (let i = 0; i < n; i++) s += X[i][j];
    means[j] = s / n;
    let v = 0;
    for (let i = 0; i < n; i++) {
      const d = X[i][j] - means[j];
      v += d * d;
    }
    stds[j] = Math.sqrt(v / n) || 1.0;
  }

  const p = k + 1;
  const XtX = Array.from({ length: p }, () => new Float64Array(p));
  const Xty = new Float64Array(p);
  const row = new Float64Array(p);
  row[0] = 1.0;

  for (let i = 0; i < n; i++) {
    for (let j = 0; j < k; j++) row[j + 1] = (X[i][j] - means[j]) / stds[j];
    const yi = y[i];
    for (let a = 0; a < p; a++) {
      Xty[a] += row[a] * yi;
      for (let b = a; b < p; b++) XtX[a][b] += row[a] * row[b];
    }
  }
  for (let a = 0; a < p; a++) {
    for (let b = 0; b < a; b++) XtX[a][b] = XtX[b][a];
    if (a >= 1) XtX[a][a] += lambda;
  }

  const betaStd = solveLinearSystem(
    XtX.map(r => Array.from(r)),
    Array.from(Xty)
  );

  const coefs = new Array(k).fill(0);
  let intercept = betaStd[0];
  for (let j = 0; j < k; j++) {
    coefs[j] = betaStd[j + 1] / stds[j];
    intercept -= coefs[j] * means[j];
  }
  return {
    intercept,
    coefs,
    predict(xRow) {
      let out = intercept;
      for (let j = 0; j < k; j++) out += coefs[j] * xRow[j];
      return out;
    }
  };
}

function fitHarmonics(series, t0Ms, constituents, { useNodal = true, ridge = 0.5 } = {}) {
  const m = constituents.length;
  const p = 1 + 2 * m;
  const XtX = Array.from({ length: p }, () => new Float64Array(p));
  const Xty = new Float64Array(p);
  const row = new Float64Array(p);
  row[0] = 1.0;

  const nodalDayCache = new Map();
  const getNodal = ms => {
    const dayKey = Math.floor(ms / DAY_MS);
    let nf = nodalDayCache.get(dayKey);
    if (!nf) {
      nf = computeNodalFactors((dayKey + 0.5) * DAY_MS);
      nodalDayCache.set(dayKey, nf);
    }
    return nf;
  };

  for (let idx = 0; idx < series.length; idx++) {
    const pt = series[idx];
    const tHr = (pt.ms - t0Ms) / HOUR_MS;
    const nf = useNodal ? getNodal(pt.ms) : null;
    for (let c = 0; c < m; c++) {
      const con = constituents[c];
      const nKey = con.nodalKey || con.name;
      const f = nf && nf[nKey] ? nf[nKey].f : 1.0;
      const uDeg = nf && nf[nKey] ? nf[nKey].u : 0.0;
      const rad = (con.speed * tHr + uDeg) * DEG;
      row[1 + 2 * c] = f * Math.cos(rad);
      row[2 + 2 * c] = f * Math.sin(rad);
    }
    const yi = pt.value;
    for (let a = 0; a < p; a++) {
      const ra = row[a];
      Xty[a] += ra * yi;
      const rowA = XtX[a];
      for (let b = a; b < p; b++) rowA[b] += ra * row[b];
    }
  }

  for (let a = 0; a < p; a++) {
    for (let b = 0; b < a; b++) XtX[a][b] = XtX[b][a];
    if (a >= 1) XtX[a][a] += ridge;
  }

  const beta = solveLinearSystem(
    XtX.map(r => Array.from(r)),
    Array.from(Xty)
  );

  const fitted = constituents.map((c, idx) => ({
    name: c.name,
    nodalKey: c.nodalKey || c.name,
    speed: c.speed,
    a: beta[1 + 2 * idx],
    b: beta[2 + 2 * idx],
    amplitude: Math.hypot(beta[1 + 2 * idx], beta[2 + 2 * idx])
  }));

  return buildPredictor(t0Ms, beta[0], fitted, useNodal);
}

function buildPredictor(t0Ms, z0, fitted, useNodal = true) {
  const m = fitted.length;
  const nodalDayCache = new Map();
  const getNodal = ms => {
    const dayKey = Math.floor(ms / DAY_MS);
    let nf = nodalDayCache.get(dayKey);
    if (!nf) {
      nf = computeNodalFactors((dayKey + 0.5) * DAY_MS);
      nodalDayCache.set(dayKey, nf);
    }
    return nf;
  };
  return {
    t0Ms,
    z0,
    constituents: fitted,
    predict(ms) {
      const tHr = (ms - t0Ms) / HOUR_MS;
      const nf = useNodal ? getNodal(ms) : null;
      let y = z0;
      for (let c = 0; c < m; c++) {
        const con = fitted[c];
        const f = nf && nf[con.nodalKey] ? nf[con.nodalKey].f : 1.0;
        const uDeg = nf && nf[con.nodalKey] ? nf[con.nodalKey].u : 0.0;
        const rad = (con.speed * tHr + uDeg) * DEG;
        y += f * (con.a * Math.cos(rad) + con.b * Math.sin(rad));
      }
      return y;
    }
  };
}

// ---------------------------------------------------------------------------
// 4. Series Loading, Strict QC & Datum Stability Checks
// ---------------------------------------------------------------------------

function toNearest15Min(ms) {
  return Math.round(ms / STEP_15M_MS) * STEP_15M_MS;
}
function fmtDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}
function fmtDateTime(ms) {
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
}
function parseIsoTimeMs(rawT) {
  if (typeof rawT === 'number') return rawT;
  if (typeof rawT !== 'string') return NaN;
  const s = rawT.trim().replace(' ', 'T');
  const iso = s.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(s) ? s : s.length === 16 ? `${s}:00Z` : `${s}Z`;
  return new Date(iso).getTime();
}

function loadMergedSqlite(dbs, measureIds, minVal, maxVal, datum = 0.0) {
  const byMs = new Map();
  for (const db of dbs) {
    if (!db) continue;
    for (const mid of measureIds) {
      const rows = db
        .prepare(
          `SELECT date_time, value FROM historical_telemetry
           WHERE measure_id = ? AND value IS NOT NULL AND value > ? AND value < ?
           ORDER BY date_time ASC`
        )
        .all(mid, minVal - datum, maxVal - datum);
      for (const r of rows) {
        const ms = toNearest15Min(new Date(r.date_time).getTime());
        byMs.set(ms, Number(r.value) + datum);
      }
    }
  }
  return [...byMs.entries()]
    .map(([ms, value]) => ({ ms, value }))
    .sort((a, b) => a.ms - b.ms);
}

function qcTidalSeries(series, label, { minDailyRange = 1.0, maxDailyMin = 2.5, stripShortFlatlines = true } = {}) {
  const badIdx = new Set();
  let flatBlocks = 0;
  if (stripShortFlatlines) {
    let i = 0;
    while (i < series.length) {
      let j = i + 1;
      let minV = series[i].value;
      let maxV = series[i].value;
      while (j < series.length && series[j].ms - series[j - 1].ms <= 30 * 60000) {
        const nMin = Math.min(minV, series[j].value);
        const nMax = Math.max(maxV, series[j].value);
        if (nMax - nMin <= 0.005) {
          minV = nMin;
          maxV = nMax;
          j++;
        } else {
          break;
        }
      }
      if (j - i >= 4) {
        flatBlocks++;
        for (let k = Math.max(0, i - 1); k <= Math.min(series.length - 1, j); k++) {
          badIdx.add(k);
        }
        i = j;
      } else {
        i++;
      }
    }
  }

  let stepFaults = 0;
  if (stripShortFlatlines) {
    for (let idx = 1; idx < series.length; idx++) {
      if (badIdx.has(idx)) continue;
      const prev = series[idx - 1];
      const cur = series[idx];
      if (cur.ms - prev.ms <= STEP_15M_MS && Math.abs(cur.value - prev.value) > 1.5) {
        stepFaults++;
        badIdx.add(idx);
        badIdx.add(idx - 1);
      }
    }
  }

  let spikeCount = 0;
  const despiked = [];
  for (let idx = 0; idx < series.length; idx++) {
    if (badIdx.has(idx)) continue;
    const cur = series[idx];
    if (idx > 0 && idx < series.length - 1) {
      const prev = series[idx - 1];
      const next = series[idx + 1];
      if (
        cur.ms - prev.ms <= 30 * 60000 &&
        next.ms - cur.ms <= 30 * 60000 &&
        Math.abs(prev.value - next.value) < 1.5 &&
        Math.abs(cur.value - prev.value) > 2.5 &&
        Math.abs(cur.value - next.value) > 2.5
      ) {
        spikeCount++;
        continue;
      }
    }
    despiked.push(cur);
  }

  const byDay = new Map();
  for (const pt of despiked) {
    const d = fmtDate(pt.ms);
    let stat = byDay.get(d);
    if (!stat) {
      stat = { min: pt.value, max: pt.value, count: 0 };
      byDay.set(d, stat);
    }
    if (pt.value < stat.min) stat.min = pt.value;
    if (pt.value > stat.max) stat.max = pt.value;
    stat.count++;
  }
  const badDays = new Set();
  for (const [d, s] of byDay) {
    if (s.count >= 12 && (s.max - s.min < minDailyRange || (maxDailyMin !== null && s.min > maxDailyMin))) {
      badDays.add(d);
    }
  }
  const clean = despiked.filter(pt => !badDays.has(fmtDate(pt.ms)));
  console.log(
    `[QC] ${label}: in=${series.length} -> out=${clean.length} (flatBlocks=${flatBlocks}, stepFaults=${stepFaults}, spikes=${spikeCount}, badDays=${badDays.size})`
  );
  return clean;
}

function prepareIocSeries(stationNode, preferredSensor, offsetM, label) {
  const bySensor = new Map();
  let offGridDropped = 0;
  let oobDropped = 0;

  for (const [stime, slevel, sensor] of Object.values(stationNode.rowsByKey)) {
    const ms = parseIsoTimeMs(stime);
    const val = Number(slevel);
    if (!Number.isFinite(ms) || !Number.isFinite(val)) continue;
    const snapped = toNearest15Min(ms);
    if (Math.abs(ms - snapped) > 2 * 60000) {
      offGridDropped++;
      continue;
    }
    const maod = val + offsetM;
    if (maod <= -8.0 || maod >= 7.5) {
      oobDropped++;
      continue;
    }
    let m = bySensor.get(sensor);
    if (!m) {
      m = new Map();
      bySensor.set(sensor, m);
    }
    m.set(snapped, maod);
  }

  console.log(
    `[IOC RAW] ${label}: sensors=${[...bySensor.entries()].map(([k, v]) => `${k}:${v.size}`).join(', ')} | offGridDropped=${offGridDropped} | oobDropped=${oobDropped}`
  );
  const chosen = bySensor.get(preferredSensor);
  if (!chosen) throw new Error(`Preferred sensor ${preferredSensor} missing for ${label}`);

  const raw = [...chosen.entries()]
    .map(([ms, value]) => ({ ms, value }))
    .sort((a, b) => a.ms - b.ms);
  const qc1 = qcTidalSeries(raw, `${label} pass1`, { minDailyRange: 1.0, maxDailyMin: 2.5 });

  // Pass 2: Residual-based extreme glitch screen (|obs - rough_POL45| > 2.5m)
  const rough = fitHarmonics(qc1, EPOCH_T0_MS, POL_45_CONSTITUENTS, { useNodal: true, ridge: 0.5 });
  const qc2 = [];
  let residualOutliers = 0;
  for (const pt of qc1) {
    if (Math.abs(pt.value - rough.predict(pt.ms)) > 2.5) {
      residualOutliers++;
      continue;
    }
    qc2.push(pt);
  }
  if (residualOutliers > 0) {
    console.log(`[QC pass2] ${label}: stripped ${residualOutliers} extreme >2.5m residual glitch point(s)`);
  }
  return qc2;
}

function findParabolicPeaks(series, minPeakVal = 2.0, minSepMs = 8 * HOUR_MS) {
  const peaks = [];
  const MAX_ADJ_GAP_MS = 30 * 60000;
  const DENSITY_HALF_WIN_MS = 60 * 60000;
  const MIN_WINDOW_SAMPLES = 5;

  for (let i = 2; i < series.length - 2; i++) {
    const v = series[i].value;
    if (v < minPeakVal) continue;
    if (
      v >= series[i - 1].value &&
      v >= series[i + 1].value &&
      v >= series[i - 2].value &&
      v >= series[i + 2].value
    ) {
      const prev = series[i - 1];
      const next = series[i + 1];
      const tCur = series[i].ms;
      if (tCur - prev.ms > MAX_ADJ_GAP_MS || next.ms - tCur > MAX_ADJ_GAP_MS) continue;

      let winCount = 1;
      for (let j = i - 1; j >= 0 && tCur - series[j].ms <= DENSITY_HALF_WIN_MS; j--) winCount++;
      for (let j = i + 1; j < series.length && series[j].ms - tCur <= DENSITY_HALF_WIN_MS; j++) winCount++;
      if (winCount < MIN_WINDOW_SAMPLES) continue;

      let trueMs = tCur;
      let trueValue = v;
      if (tCur - prev.ms === STEP_15M_MS && next.ms - tCur === STEP_15M_MS) {
        const y0 = prev.value;
        const y1 = v;
        const y2 = next.value;
        const denom = y0 - 2 * y1 + y2;
        if (denom < -1e-9) {
          const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom));
          trueMs = tCur + delta * STEP_15M_MS;
          trueValue = y1 - 0.25 * (y0 - y2) * delta;
        }
      }
      const cand = { ms: tCur, trueMs, rawValue: v, value: trueValue };
      const last = peaks[peaks.length - 1];
      if (!last || cand.trueMs - last.trueMs >= minSepMs) {
        peaks.push(cand);
      } else if (cand.value > last.value) {
        peaks[peaks.length - 1] = cand;
      }
    }
  }
  return peaks;
}

function findAstroHighWater(predictFn, approxMs) {
  const stepMs = 5 * 60000;
  let bestT = approxMs;
  let bestY = -Infinity;
  for (let dt = -90 * 60000; dt <= 90 * 60000; dt += stepMs) {
    const t = approxMs + dt;
    const y = predictFn(t);
    if (y > bestY) {
      bestY = y;
      bestT = t;
    }
  }
  const y0 = predictFn(bestT - stepMs);
  const y1 = bestY;
  const y2 = predictFn(bestT + stepMs);
  const denom = y0 - 2 * y1 + y2;
  if (denom < -1e-9) {
    const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom));
    return { ms: bestT + delta * stepMs, value: y1 - 0.25 * (y0 - y2) * delta };
  }
  return { ms: bestT, value: bestY };
}

function calcStats(errsCm) {
  if (!errsCm.length) return { n: 0, mae: NaN, rmse: NaN, p95: NaN, max: NaN, bias: NaN };
  const abs = errsCm.map(e => Math.abs(e)).sort((a, b) => a - b);
  const n = errsCm.length;
  return {
    n,
    mae: abs.reduce((s, v) => s + v, 0) / n,
    rmse: Math.sqrt(errsCm.reduce((s, v) => s + v * v, 0) / n),
    p95: abs[Math.min(n - 1, Math.floor(0.95 * (n - 1)))],
    max: abs[n - 1],
    bias: errsCm.reduce((s, v) => s + v, 0) / n
  };
}

function fmtStats(s, unit = 'cm') {
  if (!s || !s.n) return 'n=0';
  return `n=${s.n} | MAE=${s.mae.toFixed(1)} ${unit} | RMSE=${s.rmse.toFixed(1)} ${unit} | P95=${s.p95.toFixed(1)} ${unit} | Max=${s.max.toFixed(1)} ${unit} | Bias=${(s.bias >= 0 ? '+' : '') + s.bias.toFixed(1)} ${unit}`;
}

// ---------------------------------------------------------------------------
// 5. Weather & Dunball Helpers (Parity with spike_tidal_height_v2.js)
// ---------------------------------------------------------------------------

function normalizeHourlyPointSeries(node) {
  const map = new Map();
  if (!node) return map;
  const hourly = node?.hourly || (Array.isArray(node?.time) ? node : null);
  if (hourly && Array.isArray(hourly.time)) {
    const pArr = hourly.pressure_msl || hourly.mslp || [];
    const wsArr = hourly.wind_speed_10m || hourly.windSpeedKmh || [];
    const wdArr = hourly.wind_direction_10m || hourly.windDirDeg || [];
    for (let i = 0; i < hourly.time.length; i++) {
      const ms = parseIsoTimeMs(hourly.time[i]);
      if (!Number.isFinite(ms)) continue;
      map.set(Math.round(ms / HOUR_MS) * HOUR_MS, {
        mslp: Number(pArr[i]),
        windSpeedKmh: Number(wsArr[i]),
        windDirDeg: Number(wdArr[i])
      });
    }
    return map;
  }
  if (Array.isArray(node)) {
    for (const r of node) {
      const ms = parseIsoTimeMs(r.ms ?? r.dateTime ?? r.time);
      if (!Number.isFinite(ms)) continue;
      map.set(Math.round(ms / HOUR_MS) * HOUR_MS, {
        mslp: Number(r.mslp ?? r.pressure_msl),
        windSpeedKmh: Number(r.windSpeedKmh ?? r.wind_speed_10m),
        windDirDeg: Number(r.windDirDeg ?? r.wind_direction_10m)
      });
    }
  }
  return map;
}

function loadWeatherContainer(wxPath) {
  if (!fs.existsSync(wxPath)) return null;
  const raw = JSON.parse(fs.readFileSync(wxPath, 'utf8'));
  const pts = raw.points || raw;
  return {
    bayMap: normalizeHourlyPointSeries(pts.bridgwater_bay),
    outerMap: normalizeHourlyPointSeries(pts.outer_bristol_channel),
    celticMap: normalizeHourlyPointSeries(pts.celtic_sea)
  };
}

function interpHourly(map, ms) {
  if (!map || map.size === 0) return null;
  const h0 = Math.floor(ms / HOUR_MS) * HOUR_MS;
  const h1 = h0 + HOUR_MS;
  const w0 = map.get(h0);
  const w1 = map.get(h1);
  if (!w0 && !w1) return null;
  if (!w0) return w1;
  if (!w1) return w0;
  const f = (ms - h0) / HOUR_MS;
  const dDiff = ((w1.windDirDeg - w0.windDirDeg + 540) % 360) - 180;
  return {
    mslp: w0.mslp + f * (w1.mslp - w0.mslp),
    windSpeedKmh: w0.windSpeedKmh + f * (w1.windSpeedKmh - w0.windSpeedKmh),
    windDirDeg: (w0.windDirDeg + f * dDiff + 360) % 360
  };
}

function directionalWindStress(w, axisDeg) {
  if (!w || !Number.isFinite(w.windSpeedKmh) || !Number.isFinite(w.windDirDeg)) return null;
  const uMs = w.windSpeedKmh / 3.6;
  return Math.abs(uMs) * uMs * Math.cos((w.windDirDeg - axisDeg) * DEG);
}

function extractMetFeatures(weatherObj, ms) {
  if (!weatherObj) return null;
  const wBay0 = interpHourly(weatherObj.bayMap, ms);
  const wBay6 = interpHourly(weatherObj.bayMap, ms - 6 * HOUR_MS);
  const wCel6 = interpHourly(weatherObj.celticMap, ms - 6 * HOUR_MS);
  const wCel3 = interpHourly(weatherObj.celticMap, ms - 3 * HOUR_MS);
  const wOut3 = interpHourly(weatherObj.outerMap, ms - 3 * HOUR_MS);
  const wOut0 = interpHourly(weatherObj.outerMap, ms);
  const ws3 = directionalWindStress(wOut3, 255);
  const ws0 = directionalWindStress(wOut0, 255);
  if (
    wBay0 && wBay6 && wCel6 && wCel3 &&
    Number.isFinite(wBay0.mslp) && Number.isFinite(wBay6.mslp) &&
    Number.isFinite(wCel6.mslp) && Number.isFinite(wCel3.mslp) &&
    ws3 !== null && ws0 !== null
  ) {
    return [
      1013.25 - wBay0.mslp,
      1013.25 - wCel6.mslp,
      1013.25 - wCel3.mslp,
      (wBay0.mslp - wBay6.mslp) / 6.0,
      ws3,
      ws0
    ];
  }
  return null;
}

function interp15MinMap(map, ms) {
  const t0 = Math.floor(ms / STEP_15M_MS) * STEP_15M_MS;
  if (ms === t0) {
    const v = map.get(t0);
    return v !== undefined ? v : null;
  }
  const v0 = map.get(t0);
  const v1 = map.get(t0 + STEP_15M_MS);
  if (v0 === undefined || v1 === undefined) return null;
  return v0 + ((ms - t0) / STEP_15M_MS) * (v1 - v0);
}

function fitDirectionalDunballTransfer(dunball, hinkleyMap) {
  const fitLimb = isFlood => {
    let best = { lagMin: 15, model: null, rmse: Infinity, n: 0 };
    for (let lagMin = 0; lagMin <= 45; lagMin += 5) {
      const xs = [], ys = [];
      for (const pt of dunball) {
        if (pt.value < 1.5 || pt.value > 4.0) continue;
        const tLag = pt.ms - lagMin * 60000;
        const hVal = interp15MinMap(hinkleyMap, tLag);
        const hPrev = interp15MinMap(hinkleyMap, tLag - STEP_15M_MS);
        if (hVal === null || hPrev === null || (hVal >= hPrev) !== isFlood) continue;
        xs.push([hVal]);
        ys.push(pt.value);
      }
      if (xs.length < 30) continue;
      const model = fitRidgeOLS(xs, ys, 1e-4);
      let ss = 0;
      for (let i = 0; i < xs.length; i++) ss += (model.predict(xs[i]) - ys[i]) ** 2;
      const r = Math.sqrt(ss / xs.length);
      if (r < best.rmse) best = { lagMin, model, rmse: r, n: xs.length };
    }
    return best;
  };

  let bestHw = { lagMin: 10, model: null, rmse: Infinity, n: 0 };
  for (let lagMin = 0; lagMin <= 45; lagMin += 5) {
    const xs = [], ys = [];
    for (const pt of dunball) {
      if (pt.value <= 4.0) continue;
      const hVal = interp15MinMap(hinkleyMap, pt.ms - lagMin * 60000);
      if (hVal === null) continue;
      xs.push([hVal, hVal * hVal]);
      ys.push(pt.value);
    }
    if (xs.length < 30) continue;
    const model = fitRidgeOLS(xs, ys, 1e-4);
    let ss = 0;
    for (let i = 0; i < xs.length; i++) ss += (model.predict(xs[i]) - ys[i]) ** 2;
    const r = Math.sqrt(ss / xs.length);
    if (r < bestHw.rmse) bestHw = { lagMin, model, rmse: r, n: xs.length };
  }

  const floodFit = fitLimb(true);
  const ebbFit = fitLimb(false);
  return {
    floodFit,
    ebbFit,
    hwFit: bestHw,
    predictAt(ms, hAstroFn, hTotalFn) {
      const isRising = hAstroFn(ms) >= hAstroFn(ms - STEP_15M_MS);
      const limb = isRising ? floodFit : ebbFit;
      const dMid = limb.model.predict([hTotalFn(ms - limb.lagMin * 60000)]);
      const hHw = hTotalFn(ms - bestHw.lagMin * 60000);
      const dHw = bestHw.model.predict([hHw, hHw * hHw]);
      const wHw = Math.max(0, Math.min(1, (dMid - 3.5) / 1.0));
      return Math.max(0.5, (1 - wHw) * dMid + wHw * dHw);
    }
  };
}

function extractTideLockIntervals(seaSeries, getThreshold, deadband = 0.03) {
  const intervals = [];
  let locked = false, startMs = null, maxSea = -Infinity, maxSeaMs = null, closeThresh = null;
  let prev = null, prevThresh = null;
  for (const pt of seaSeries) {
    const thresh = getThreshold(pt.ms);
    if (thresh === null || thresh === undefined || !Number.isFinite(thresh)) {
      if (locked && prev && pt.ms - prev.ms > 60 * 60000) {
        locked = false; startMs = null; maxSea = -Infinity; maxSeaMs = null;
      }
      continue;
    }
    if (locked && prev && pt.ms - prev.ms > 60 * 60000) {
      locked = false; startMs = null; maxSea = -Infinity; maxSeaMs = null;
    }
    const canInterp = prev !== null && pt.ms - prev.ms > 0 && pt.ms - prev.ms <= 30 * 60000;
    if (!locked) {
      if (pt.value >= thresh && prev !== null && prevThresh !== null && prev.value < prevThresh) {
        locked = true;
        startMs = pt.ms;
        if (canInterp) {
          const d0 = prev.value - prevThresh;
          const d1 = pt.value - thresh;
          if (d1 - d0 > 1e-9) startMs = prev.ms + Math.max(0, Math.min(1, -d0 / (d1 - d0))) * (pt.ms - prev.ms);
        }
        maxSea = pt.value;
        maxSeaMs = pt.ms;
        closeThresh = thresh;
      }
    } else {
      if (pt.value > maxSea) { maxSea = pt.value; maxSeaMs = pt.ms; }
      const exitThresh = thresh - deadband;
      if (pt.value < exitThresh) {
        let endMs = pt.ms;
        if (canInterp && prev.value >= prevThresh - deadband) {
          const d0 = prev.value - (prevThresh - deadband);
          const d1 = pt.value - exitThresh;
          if (d0 - d1 > 1e-9) endMs = prev.ms + Math.max(0, Math.min(1, d0 / (d0 - d1))) * (pt.ms - prev.ms);
        }
        if (endMs > startMs) intervals.push({ startMs, endMs, durationMin: (endMs - startMs) / 60000, maxSea, maxSeaMs, closeThresh });
        locked = false;
      }
    }
    prev = pt;
    prevThresh = thresh;
  }
  return intervals;
}

// ---------------------------------------------------------------------------
// 6. Main Calibration, Verification & Artifact Generation
// ---------------------------------------------------------------------------

function runAnalysis() {
  if (!fs.existsSync(IOC_5YR_CACHE)) {
    console.error(`[ERROR] Missing 5-year IOC cache: ${IOC_5YR_CACHE}. Run with --fetch first.`);
    process.exit(1);
  }
  const iocCache = JSON.parse(fs.readFileSync(IOC_5YR_CACHE, 'utf8'));
  const eaDb = new Database(EA_ARCHIVE_DB, { readonly: true });
  const telDb = fs.existsSync(TELEMETRY_DB) ? new Database(TELEMETRY_DB, { readonly: true }) : null;

  // Load EA + telemetry.db series (readonly)
  const eaHink = qcTidalSeries(
    loadMergedSqlite([eaDb, telDb], ['52106-level-tidal_level-i-15_min-mAOD'], -8.0, 7.5),
    'EA 52106 Hinkley'
  );
  const eaIlfa = qcTidalSeries(
    loadMergedSqlite([eaDb, telDb], ['E72439-level-tidal_level-i-15_min-mAOD'], -8.0, 7.5),
    'EA E72439 Ilfracombe'
  );
  const eaDun = qcTidalSeries(
    loadMergedSqlite([eaDb, telDb], ['52163-level-tidal_level-i-15_min-mAOD'], -3.0, 7.35),
    'EA 52163 Dunball',
    { minDailyRange: 1.0, maxDailyMin: 2.5, stripShortFlatlines: false }
  );
  // 52124 can have elevated winter fluvial baseflow floors (>2.5m), so disable maxDailyMin filter
  const eaBrg = qcTidalSeries(
    loadMergedSqlite([eaDb, telDb], ['52124-level-tidal_level-i-15_min-mAOD'], -3.0, 8.5),
    'EA 52124 Bridgwater',
    { minDailyRange: 0.8, maxDailyMin: null, stripShortFlatlines: false }
  );
  const eaGaw = loadMergedSqlite([eaDb, telDb], ['52119-level-stage-i-15_min-mASD'], 9.0, 16.0, 10.0);
  const eaKsd = loadMergedSqlite(
    [eaDb, telDb],
    ['E9094-level-stage-i-15_min-mAOD', 'E9094-level-stage-i-15_min-m'],
    -2.0,
    6.0
  );
  eaDb.close();
  if (telDb) telDb.close();

  // Prepare multi-year IOC series with strict QC
  // Exclude pre-2022-05-18 IOC hink data: empirical period audit showed the pre-maintenance
  // pressure transducer (2020-11..2022-05-04) had +25cm MSL offset, -47cm M2 damping, and +20m lag.
  console.log('\n=== 1. MULTI-YEAR UNESCO IOC QC & DATUM STABILITY CHECK ===');
  const iocHinkAll = prepareIocSeries(iocCache.stations.hink, 'prs', HINK_CD_TO_ODN_M, 'IOC hink (prs)');
  const HINK_CALIBRATED_START_MS = Date.UTC(2022, 4, 18, 0, 0, 0);
  const iocHink = iocHinkAll.filter(p => p.ms >= HINK_CALIBRATED_START_MS);
  console.log(`[REGIME GATE] IOC hink kept >= 2022-05-18 (post-maintenance healthy sensor): ${iocHink.length} pts (excluded ${iocHinkAll.length - iocHink.length} pre-2022-05-18 damped pts)`);
  const iocIlfa = prepareIocSeries(iocCache.stations.ilfa, 'bub', ILFA_CD_TO_ODN_M, 'IOC ilfa (bub)');

  const verifyDatumOverlap = (iocSeries, eaSeries, name) => {
    const eaMap = new Map(eaSeries.map(p => [p.ms, p.value]));
    const diffs = [];
    for (const pt of iocSeries) {
      const ev = eaMap.get(pt.ms);
      if (ev !== undefined) diffs.push(ev - pt.value);
    }
    const maxAbsMm = diffs.length ? Math.max(...diffs.map(d => Math.abs(d))) * 1000 : NaN;
    const meanMm = diffs.length ? (diffs.reduce((s, d) => s + d, 0) / diffs.length) * 1000 : NaN;
    console.log(`[DATUM OVERLAP] ${name}: n=${diffs.length} overlapping 15m pts | meanDiff=${meanMm.toFixed(3)} mm | maxAbsDiff=${maxAbsMm.toFixed(3)} mm`);
  };
  verifyDatumOverlap(iocHink, eaHink, 'IOC hink (-5.90m) vs EA 52106');
  verifyDatumOverlap(iocIlfa, eaIlfa, 'IOC ilfa (-4.80m) vs EA E72439');

  // Yearly datum stability (annual mean & observation count)
  const checkYearly = (series, name) => {
    const byYear = new Map();
    for (const p of series) {
      const y = new Date(p.ms).getUTCFullYear();
      let a = byYear.get(y);
      if (!a) { a = { sum: 0, n: 0, min: Infinity, max: -Infinity }; byYear.set(y, a); }
      a.sum += p.value; a.n++;
      if (p.value < a.min) a.min = p.value;
      if (p.value > a.max) a.max = p.value;
    }
    console.log(`[YEARLY COVERAGE & MSL] ${name}:`);
    for (const [y, a] of [...byYear.entries()].sort((a, b) => a[0] - b[0])) {
      console.log(`  ${y}: n=${String(a.n).padStart(5)} (${((a.n / (365 * 96)) * 100).toFixed(1).padStart(5)}%) | MSL=${(a.sum / a.n).toFixed(3)} mAOD | range=[${a.min.toFixed(2)}, ${a.max.toFixed(2)}]`);
    }
  };
  checkYearly(iocHink, 'IOC hink');
  checkYearly(iocIlfa, 'IOC ilfa');

  // Fit 1-Year EA POL-45 vs 5+ Year IOC POL-45 (all at canonical EPOCH_T0_MS)
  console.log('\n=== 2. 5-YEAR IOC POL-45 FIT vs 1-YEAR EA POL-45 (NEAP DAMPING & PHASE CHECK) ===');
  const hink1YrModel = fitHarmonics(eaHink, EPOCH_T0_MS, POL_45_CONSTITUENTS, { useNodal: true, ridge: 0.5 });

  // Fit 5-yr IOC excluding only Nov 30 - Dec 1 2026 spot check (or compare ridge=0.5 vs 1e-4)
  const spotStartMs = Date.UTC(2026, 10, 30, 0, 0, 0);
  const hink5YrTrain = iocHink.filter(p => p.ms < spotStartMs);
  const ilfa5YrTrain = iocIlfa.filter(p => p.ms < spotStartMs);
  const hink5YrModel = fitHarmonics(hink5YrTrain, EPOCH_T0_MS, POL_45_CONSTITUENTS, { useNodal: true, ridge: 0.5 });
  const hink5YrLowRidge = fitHarmonics(hink5YrTrain, EPOCH_T0_MS, POL_45_CONSTITUENTS, { useNodal: true, ridge: 1e-4 });
  const ilfa5YrModel = fitHarmonics(ilfa5YrTrain, EPOCH_T0_MS, POL_45_CONSTITUENTS, { useNodal: true, ridge: 0.5 });

  console.log(`5-Yr Hinkley Train: ${fmtDate(hink5YrTrain[0].ms)}..${fmtDate(hink5YrTrain[hink5YrTrain.length - 1].ms)} (${hink5YrTrain.length} pts, span=${((hink5YrTrain[hink5YrTrain.length - 1].ms - hink5YrTrain[0].ms) / DAY_MS).toFixed(1)}d)`);
  console.log(`5-Yr Ilfracombe Train: ${fmtDate(ilfa5YrTrain[0].ms)}..${fmtDate(ilfa5YrTrain[ilfa5YrTrain.length - 1].ms)} (${ilfa5YrTrain.length} pts, span=${((ilfa5YrTrain[ilfa5YrTrain.length - 1].ms - ilfa5YrTrain[0].ms) / DAY_MS).toFixed(1)}d)`);
  console.log(`Seasonal/T2 Amplitudes (1-Yr EA vs 5-Yr IOC ridge=0.5 vs ridge=1e-4):`);
  for (const name of ['z0', 'M2', 'S2', 'N2', 'K2', 'T2', 'K1', 'P1', 'O1', 'Sa', 'Ssa', 'M4', 'MS4']) {
    if (name === 'z0') {
      console.log(`  z0 : 1yr=${hink1YrModel.z0.toFixed(4)}m | 5yr=${hink5YrModel.z0.toFixed(4)}m | 5yr(1e-4)=${hink5YrLowRidge.z0.toFixed(4)}m`);
      continue;
    }
    const c1 = hink1YrModel.constituents.find(c => c.name === name);
    const c5 = hink5YrModel.constituents.find(c => c.name === name);
    const c5L = hink5YrLowRidge.constituents.find(c => c.name === name);
    console.log(`  ${name.padEnd(4)}: 1yr=${(c1.amplitude * 100).toFixed(2)}cm | 5yr=${(c5.amplitude * 100).toFixed(2)}cm | 5yr(1e-4)=${(c5L.amplitude * 100).toFixed(2)}cm`);
  }

  // Evaluate 1-Yr POL-45 vs 5-Yr POL-45 across EA 52106 HW peaks (especially neap troughs!)
  const eaHinkPeaks = findParabolicPeaks(eaHink, 2.0, 8 * HOUR_MS);
  const evalAstroVsObs = (model, peaks, label) => {
    const allErr = [], neap4Err = [], neap35Err = [], springErr = [], dtMin = [];
    for (const pk of peaks) {
      const a = findAstroHighWater(ms => model.predict(ms), pk.trueMs);
      const errCm = (a.value - pk.value) * 100;
      allErr.push(errCm);
      dtMin.push((pk.trueMs - a.ms) / 60000);
      if (pk.value < 4.0) neap4Err.push(errCm);
      if (pk.value < 3.5) neap35Err.push(errCm);
      if (pk.value >= 5.5) springErr.push(errCm);
    }
    const dtMean = dtMin.reduce((s, v) => s + v, 0) / dtMin.length;
    console.log(`  ${label}:`);
    console.log(`    All HW    : ${fmtStats(calcStats(allErr))} | Obs-Astro dt mean=${dtMean.toFixed(2)}m`);
    console.log(`    Neap <4.0m: ${fmtStats(calcStats(neap4Err))}`);
    console.log(`    Neap <3.5m: ${fmtStats(calcStats(neap35Err))}`);
    console.log(`    Spr >=5.5m: ${fmtStats(calcStats(springErr))}`);
  };
  console.log('\nEA 52106 (378d, n=693 HW) Astronomical Comparison (Astro - Obs):');
  evalAstroVsObs(hink1YrModel, eaHinkPeaks, '1-Yr EA POL-45 (in-sample)');
  evalAstroVsObs(hink5YrModel, eaHinkPeaks, '5-Yr IOC POL-45 (ridge=0.5)');
  evalAstroVsObs(hink5YrLowRidge, eaHinkPeaks, '5-Yr IOC POL-45 (ridge=1e-4)');

  // Check worst 1-Yr calm equinoctial neaps + weather context (2026-03-14, 2026-03-15, 2026-04-13, 2025-11-29)
  const weatherForNeaps = loadWeatherContainer(WEATHER_CACHE);
  console.log('\nEquinoctial Neap Check (1-Yr POL-45 vs 5-Yr POL-45 + Weather):');
  for (const targetDate of ['2025-11-29', '2026-03-14', '2026-03-15', '2026-04-13', '2026-08-22']) {
    const pks = eaHinkPeaks.filter(p => fmtDate(p.trueMs) === targetDate);
    for (const pk of pks) {
      const a1 = findAstroHighWater(ms => hink1YrModel.predict(ms), pk.trueMs);
      const a5 = findAstroHighWater(ms => hink5YrModel.predict(ms), pk.trueMs);
      const wB = weatherForNeaps ? interpHourly(weatherForNeaps.bayMap, pk.trueMs) : null;
      const wStr = wB ? `mslp=${wB.mslp.toFixed(1)}hPa, w=${wB.windSpeedKmh.toFixed(0)}km/h@${wB.windDirDeg.toFixed(0)}°` : 'no-wx';
      console.log(
        `  ${fmtDateTime(pk.trueMs)}: Obs=${pk.value.toFixed(3)}m | 1yr=${a1.value.toFixed(3)}m (${((a1.value - pk.value) * 100).toFixed(1)}cm) | 5yr=${a5.value.toFixed(3)}m (${((a5.value - pk.value) * 100).toFixed(1)}cm) | ${wStr}`
      );
    }
  }

  // Spot check 30 Nov - 4 Dec 2026 neap trough!
  console.log('\n=== 3. SPOT CHECK: 30 NOV - 4 DEC 2026 NEAP TROUGH ===');
  const spotIoc = iocHink.filter(p => p.ms >= spotStartMs);
  const spotPeaks = findParabolicPeaks(spotIoc, 1.5, 8 * HOUR_MS);
  console.log(`Live IOC hink readings >= 2026-11-30: ${spotIoc.length} pts, ${spotPeaks.length} HW peaks`);
  for (const pk of spotPeaks) {
    const a1 = findAstroHighWater(ms => hink1YrModel.predict(ms), pk.trueMs);
    const a5 = findAstroHighWater(ms => hink5YrModel.predict(ms), pk.trueMs);
    console.log(
      `  OBS ${fmtDateTime(pk.trueMs)} = ${pk.value.toFixed(3)}m | 1yr=${a1.value.toFixed(3)}m (${((a1.value - pk.value) * 100).toFixed(1)}cm) | 5yr=${a5.value.toFixed(3)}m (${((a5.value - pk.value) * 100).toFixed(1)}cm)`
    );
  }
  // Also print astro HW comparison across Dec 1-4, 2026
  const dec4EndMs = Date.UTC(2026, 11, 4, 23, 59, 0);
  // Find astro peaks every ~12.42h
  console.log('Predicted Astro HW (1-Yr EA POL-45 vs 5-Yr IOC POL-45) across 30 Nov - 4 Dec 2026:');
  const seedPeak = spotPeaks[0]?.trueMs ?? Date.UTC(2026, 10, 30, 10, 30, 0);
  for (let k = 0; k <= 9; k++) {
    const approx = seedPeak + k * 12.4206 * HOUR_MS;
    if (approx > dec4EndMs) break;
    const a1 = findAstroHighWater(ms => hink1YrModel.predict(ms), approx);
    const a5 = findAstroHighWater(ms => hink5YrModel.predict(ms), approx);
    console.log(
      `  ${fmtDateTime(a5.ms)}: 1yr=${a1.value.toFixed(3)}m | 5yr=${a5.value.toFixed(3)}m | delta(5yr-1yr)=${((a5.value - a1.value) * 100 >= 0 ? '+' : '') + ((a5.value - a1.value) * 100).toFixed(1)}cm | dt(5yr-1yr)=${((a5.ms - a1.ms) / 60000).toFixed(1)}m`
    );
  }

  // Check Greenwich phases of 5-Yr POL-45 vs Published NTSLF
  const { s, h, p } = astroArgs(EPOCH_T0_MS);
  const utcH = (((EPOCH_T0_MS % DAY_MS) + DAY_MS) % DAY_MS) / HOUR_MS;
  const tau = 15 * utcH + h - s + 180;
  const V0 = { M2: 2 * tau, S2: 2 * tau + 2 * s - 2 * h, N2: 2 * tau - s + p, K1: tau + s - 90, O1: tau - s + 90 };
  const pub = { M2: { H: 3.91, g: 182.6 }, S2: { H: 1.40, g: 236.8 }, N2: { H: 0.72, g: 167.5 }, K1: { H: 0.08, g: 19.9 }, O1: { H: 0.07, g: 355.9 } };
  console.log('\n5-Yr IOC POL-45 Greenwich Phase Lags vs Published NTSLF:');
  for (const name of ['M2', 'S2', 'N2', 'K1', 'O1']) {
    const c = hink5YrModel.constituents.find(x => x.name === name);
    const c1 = hink1YrModel.constituents.find(x => x.name === name);
    const phi = Math.atan2(c.b, c.a) * (180 / Math.PI);
    const phi1 = Math.atan2(c1.b, c1.a) * (180 / Math.PI);
    const gFit = (((V0[name] + phi) % 360) + 360) % 360;
    const gFit1 = (((V0[name] + phi1) % 360) + 360) % 360;
    let dg = gFit - pub[name].g;
    if (dg > 180) dg -= 360;
    if (dg < -180) dg += 360;
    console.log(`  ${name}: H=${c.amplitude.toFixed(3)}m (pub ${pub[name].H.toFixed(2)}) | g5=${gFit.toFixed(2)}deg g1=${gFit1.toFixed(2)}deg (pub ${pub[name].g.toFixed(1)}) | dt=${((dg / c.speed) * 60).toFixed(2)}m`);
  }

  // -------------------------------------------------------------------------
  // 4. Model D, Dunball Gate-Timing & Ilfracombe Coastal Transfer Calibration
  // -------------------------------------------------------------------------
  console.log('\n=== 4. MODEL D, DUNBALL GATE-TIMING & ILFRACOMBE NOWCAST CALIBRATION ===');
  const weather = loadWeatherContainer(WEATHER_CACHE);
  const prevWeather = loadWeatherContainer(PREV_WEATHER_CACHE);

  // Build 5-yr POL-45 skew cycles on EA 52106 archive
  const hinkCycles = [];
  for (let i = 0; i < eaHinkPeaks.length; i++) {
    const pk = eaHinkPeaks[i];
    const astro5 = findAstroHighWater(ms => hink5YrModel.predict(ms), pk.trueMs);
    const skew = pk.value - astro5.value;
    const isOut = Math.abs(skew) > 1.5;
    let prevSkew = null;
    if (i > 0 && !hinkCycles[i - 1].isOut && pk.trueMs - hinkCycles[i - 1].pk.trueMs <= 15 * HOUR_MS) {
      prevSkew = hinkCycles[i - 1].skew;
    }
    const mf = extractMetFeatures(weather, pk.trueMs);
    const pmf = extractMetFeatures(prevWeather, pk.trueMs);
    hinkCycles.push({ pk, astro5, skew, isOut, prevSkew, mf, pmf });
  }

  // Fit Model D on full EA archive (using 5-yr POL-45 residuals!)
  const mdX = [], mdY = [];
  for (const c of hinkCycles) {
    if (!c.isOut && c.prevSkew !== null && c.mf) {
      mdX.push([c.prevSkew, ...c.mf]);
      mdY.push(c.skew);
    }
  }
  const modelDFull = fitRidgeOLS(mdX, mdY, 5.0);
  console.log(`Model D (5-Yr POL-45 skew, n=${mdX.length}): intercept=${modelDFull.intercept.toFixed(5)}, coefs=[${modelDFull.coefs.map(v => v.toFixed(5)).join(', ')}]`);

  // Check Model D & Ilfracombe skew attribution on 2025-11-29 / 2026-03-14..15 / 2026-04-13 / 2026-08-22
  const eaIlfaPeaksTmp = findParabolicPeaks(eaIlfa, 1.5, 8 * HOUR_MS);
  console.log('\nEquinoctial Neap Weather vs Surge Attribution (Obs Skew vs Model D & Ilfa Skew):');
  for (const c of hinkCycles) {
    const dStr = fmtDate(c.pk.trueMs);
    if (!['2025-11-29', '2026-03-14', '2026-03-15', '2026-04-13', '2026-08-22'].includes(dStr)) continue;
    const mdPred = c.prevSkew !== null && c.mf ? modelDFull.predict([c.prevSkew, ...c.mf]) : NaN;
    const iPk = eaIlfaPeaksTmp.find(ip => ip.trueMs >= c.pk.trueMs - 4 * HOUR_MS && ip.trueMs <= c.pk.trueMs + 15 * 60000);
    const iSkew = iPk ? iPk.value - findAstroHighWater(ms => ilfa5YrModel.predict(ms), iPk.trueMs).value : NaN;
    console.log(
      `  ${fmtDateTime(c.pk.trueMs)}: ObsSkew=${(c.skew * 100 >= 0 ? '+' : '') + (c.skew * 100).toFixed(1)}cm | ModelD=${Number.isFinite(mdPred) ? (mdPred * 100 >= 0 ? '+' : '') + (mdPred * 100).toFixed(1) + 'cm' : 'n/a'} | IlfaSkew=${Number.isFinite(iSkew) ? (iSkew * 100 >= 0 ? '+' : '') + (iSkew * 100).toFixed(1) + 'cm' : 'n/a'}`
    );
  }

  // Verify Model D Day-1 out-of-sample on Summer and Winter splits using 5-Yr POL-45 (fitted strictly prior to 2025-11-16 for out-of-sample purity too!)
  const hinkPreEaModel = fitHarmonics(iocHink.filter(p => p.ms < Date.UTC(2025, 10, 16)), EPOCH_T0_MS, POL_45_CONSTITUENTS, { useNodal: true, ridge: 0.5 });
  console.log('\nDunball (52163 >= E9094(t-12.5h)) Re-Verification with 5-Yr POL-45 + Model D (Day-1 Forecast):');
  const hMap = new Map(eaHink.map(p => [p.ms, p.value]));
  const ksdMap = new Map(eaKsd.map(p => [p.ms, p.value]));
  const obsLocksAll = extractTideLockIntervals(eaDun, ms => ksdMap.get(ms) ?? null, 0.03);

  const splits = [
    { key: 'sum', name: 'Summer/Autumn (>=2026-06-03)', train: ms => ms < Date.UTC(2026, 5, 3), test: ms => ms >= Date.UTC(2026, 5, 3) },
    { key: 'win', name: 'Winter Storm (2025-12-01..2026-02-28)', train: ms => ms >= Date.UTC(2026, 2, 3), test: ms => ms >= Date.UTC(2025, 11, 1) && ms < Date.UTC(2026, 2, 1) }
  ];
  const lockStatsBySplit = {};
  const stormTailDeltasMin = [];
  for (const sp of splits) {
    const splitTrX = [], splitTrY = [];
    const spCycles = [];
    for (let i = 0; i < eaHinkPeaks.length; i++) {
      const pk = eaHinkPeaks[i];
      const astro = findAstroHighWater(ms => hinkPreEaModel.predict(ms), pk.trueMs);
      const skew = pk.value - astro.value;
      const isOut = Math.abs(skew) > 1.5;
      let prevSkew = null;
      if (i > 0 && !spCycles[i - 1].isOut && pk.trueMs - spCycles[i - 1].pk.trueMs <= 15 * HOUR_MS) prevSkew = spCycles[i - 1].skew;
      const mf = extractMetFeatures(weather, pk.trueMs);
      const pmf = extractMetFeatures(prevWeather, pk.trueMs);
      spCycles.push({ pk, astro, skew, isOut, prevSkew, mf, pmf });
      if (sp.train(pk.trueMs) && !isOut && prevSkew !== null && mf) {
        splitTrX.push([prevSkew, ...mf]);
        splitTrY.push(skew);
      }
    }
    const modDSplit = fitRidgeOLS(splitTrX, splitTrY, 5.0);
    const dunTr = fitDirectionalDunballTransfer(eaDun.filter(p => sp.train(p.ms)), hMap);
    const testLocks = obsLocksAll.filter(iv => sp.test(iv.startMs));
    const cErr = [], oErr = [], dErr = [], cErrH = [], oErrH = [], dErrH = [];
    const cErrObsKsd = [], oErrObsKsd = [], dErrObsKsd = [];
    const pickClosestMatch = (pl, actMid) => {
      if (!pl.length) return null;
      let match = pl[0], bestMid = Math.abs((pl[0].startMs + pl[0].endMs) / 2 - actMid);
      for (const cand of pl) {
        const dMid = Math.abs((cand.startMs + cand.endMs) / 2 - actMid);
        if (dMid < bestMid) { bestMid = dMid; match = cand; }
      }
      return match;
    };
    for (const act of testLocks) {
      const cyc = spCycles.find(c => Math.abs(c.pk.trueMs - act.maxSeaMs) <= 4.5 * HOUR_MS);
      if (!cyc || cyc.isOut || cyc.prevSkew === null) continue;
      const mf = cyc.pmf || cyc.mf;
      if (!mf) continue;
      const skewD = modDSplit.predict([cyc.prevSkew, ...mf]);
      const startSnap = toNearest15Min(act.startMs);
      const frozen = ksdMap.get(startSnap - 3 * HOUR_MS) ?? ksdMap.get(startSnap);
      if (frozen === undefined) continue;
      const winPred = [];
      for (let t = toNearest15Min(act.startMs - 3 * HOUR_MS); t <= toNearest15Min(act.endMs + 3 * HOUR_MS); t += STEP_15M_MS) {
        winPred.push({ ms: t, value: dunTr.predictAt(t, ms => hinkPreEaModel.predict(ms), ms => hinkPreEaModel.predict(ms) + skewD) });
      }
      const actMid = (act.startMs + act.endMs) / 2;
      const pl = extractTideLockIntervals(winPred, ms => ksdMap.get(toNearest15Min(ms - 12.5 * HOUR_MS)) ?? frozen, 0.03);
      const match = pickClosestMatch(pl, actMid);
      if (match) {
        const ce = (match.startMs - act.startMs) / 60000;
        const oe = (match.endMs - act.endMs) / 60000;
        const de = match.durationMin - act.durationMin;
        cErr.push(ce); oErr.push(oe); dErr.push(de);
        if ((act.closeThresh !== null && act.closeThresh >= 3.0) || act.maxSea >= 4.5) {
          cErrH.push(ce); oErrH.push(oe); dErrH.push(de);
        }
      }
      const plObsKsd = extractTideLockIntervals(winPred, ms => ksdMap.get(ms) ?? null, 0.03);
      const matchObsKsd = pickClosestMatch(plObsKsd, actMid);
      if (matchObsKsd) {
        cErrObsKsd.push((matchObsKsd.startMs - act.startMs) / 60000);
        oErrObsKsd.push((matchObsKsd.endMs - act.endMs) / 60000);
        dErrObsKsd.push(matchObsKsd.durationMin - act.durationMin);
      }
      // Measure per-tide lock sensitivity when a +0.25m storm-tail underprediction occurs
      if (match && sp.key === 'win' && ((act.closeThresh !== null && act.closeThresh >= 3.0) || act.maxSea >= 4.5)) {
        const winPlus = winPred.map(p => ({ ms: p.ms, value: p.value + 0.25 }));
        const plPlus = extractTideLockIntervals(winPlus, ms => ksdMap.get(toNearest15Min(ms - 12.5 * HOUR_MS)) ?? frozen, 0.03);
        const mPlus = pickClosestMatch(plPlus, actMid);
        if (mPlus && mPlus.durationMin >= match.durationMin) {
          stormTailDeltasMin.push(mPlus.durationMin - match.durationMin);
        }
      }
    }
    const sc = calcStats(cErr), so = calcStats(oErr), sd = calcStats(dErr);
    lockStatsBySplit[sp.key] = { c: sc, o: so, d: sd };
    const fM = st => `${st.mae.toFixed(1)}/${st.p95.toFixed(1)}/${st.max.toFixed(0)} (${st.bias >= 0 ? '+' : ''}${st.bias.toFixed(1)})`;
    console.log(`  ${sp.name}:`);
    console.log(`    All vs E9094(t-12.5h) (n=${cErr.length}/${testLocks.length}): close=${fM(sc)} | open=${fM(so)} | dur=${fM(sd)}`);
    console.log(`    Flood-rel (n=${cErrH.length}): close=${fM(calcStats(cErrH))} | open=${fM(calcStats(oErrH))} | dur=${fM(calcStats(dErrH))}`);
    console.log(`    Pure stage vs E9094(t) (n=${cErrObsKsd.length}): close=${fM(calcStats(cErrObsKsd))} | open=${fM(calcStats(oErrObsKsd))} | dur=${fM(calcStats(dErrObsKsd))}`);
  }

  // Fit full-archive directional Dunball transfer and cascade models
  const dunTransferFull = fitDirectionalDunballTransfer(eaDun, hMap);
  const eaDunPeaks = findParabolicPeaks(eaDun, 2.5, 8 * HOUR_MS);
  const eaBrgPeaks = findParabolicPeaks(eaBrg, 2.5, 8 * HOUR_MS);
  const eaIlfaPeaks = findParabolicPeaks(eaIlfa, 1.5, 8 * HOUR_MS);
  const gawMap = new Map(eaGaw.map(p => [p.ms, p.value]));

  const findClosest = (list, tMs, minOff, maxOff) => {
    let best = null, bestA = Infinity;
    for (const p of list) {
      const dt = p.trueMs - tMs;
      if (dt < minOff || dt > maxOff) continue;
      if (Math.abs(dt) < bestA) { bestA = Math.abs(dt); best = p; }
    }
    return best;
  };
  const meanWin = (map, centerMs, off0, off1) => {
    let s = 0, n = 0;
    for (let t = toNearest15Min(centerMs + off0); t <= toNearest15Min(centerMs + off1); t += STEP_15M_MS) {
      const v = map.get(t);
      if (v !== undefined) { s += v; n++; }
    }
    return n ? s / n : null;
  };

  const ilfMatched = [];
  const leadDun = [], leadBrg = [];
  for (const c of hinkCycles) {
    if (c.isOut) continue;
    const iPk = findClosest(eaIlfaPeaks, c.pk.trueMs, -4 * HOUR_MS, 15 * 60000);
    const dPk = findClosest(eaDunPeaks, c.pk.trueMs, -15 * 60000, 150 * 60000);
    const bPk = findClosest(eaBrgPeaks, c.pk.trueMs, 0, 210 * 60000);
    if (!iPk) continue;
    const iAstro = findAstroHighWater(ms => ilfa5YrModel.predict(ms), iPk.trueMs);
    const iSkew = iPk.value - iAstro.value;
    if (Math.abs(iSkew) > 1.5) continue;

    let localWind = null;
    if (weather) {
      const wBay = interpHourly(weather.bayMap, iPk.trueMs);
      const wsA = directionalWindStress(wBay, 255);
      const wsC = directionalWindStress(wBay, 345);
      if (wsA !== null && wsC !== null) localWind = [wsA / 100.0, wsC / 100.0];
    }
    const gawPre2h = meanWin(gawMap, c.pk.trueMs, -4 * HOUR_MS, -2 * HOUR_MS);
    if (dPk) leadDun.push((dPk.trueMs - iPk.trueMs) / 60000);
    if (bPk) leadBrg.push((bPk.trueMs - iPk.trueMs) / 60000);
    ilfMatched.push({ c, iPk, iSkew, localWind, dPk, bPk, gawPre2h });
  }

  const median = arr => { const s = [...arr].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
  const medLeadDun = Math.round(median(leadDun));
  const medLeadBrg = Math.round(median(leadBrg));
  console.log(`\nIlfracombe Median Lead Time: -> Dunball (52163) = ${medLeadDun} min (n=${leadDun.length}) | -> Bridgwater (52124) = ${medLeadBrg} min (n=${leadBrg.length})`);

  // Fit Ilfracombe -> Hinkley (skew-only & skew+2Dwind)
  const ilfToHinkSkew = fitRidgeOLS(ilfMatched.map(m => [m.iSkew]), ilfMatched.map(m => m.c.skew), 1e-4);
  const ilfWindRows = ilfMatched.filter(m => m.localWind !== null);
  const ilfToHinkWind = fitRidgeOLS(
    ilfWindRows.map(m => [m.iSkew, m.localWind[0], m.localWind[1]]),
    ilfWindRows.map(m => m.c.skew),
    1.0
  );

  // Fit Direct Peak Quad E72439 -> 52163 and E72439 -> 52124 (for zero-wind fallback), plus 52106 -> 52163 and 52163 -> 52124 (+ Gaw Bridge 52119)
  const dunRows = ilfMatched.filter(m => m.dPk);
  const ilfToDunQuad = fitRidgeOLS(dunRows.map(m => [m.iPk.value, m.iPk.value * m.iPk.value]), dunRows.map(m => m.dPk.value), 1e-4);
  const hinkToDunQuad = fitRidgeOLS(dunRows.map(m => [m.c.pk.value, m.c.pk.value * m.c.pk.value]), dunRows.map(m => m.dPk.value), 1e-4);

  const brgRows = ilfMatched.filter(m => m.dPk && m.bPk);
  const ilfToBrgQuad = fitRidgeOLS(brgRows.map(m => [m.iPk.value, m.iPk.value * m.iPk.value]), brgRows.map(m => m.bPk.value), 1e-3);
  const dunToBrgSea = fitRidgeOLS(brgRows.map(m => [m.dPk.value, m.dPk.value * m.dPk.value]), brgRows.map(m => m.bPk.value), 1e-3);
  const brgGawRows = brgRows.filter(m => m.gawPre2h !== null);
  const dunToBrgSeaGaw = fitRidgeOLS(
    brgGawRows.map(m => [m.dPk.value, m.dPk.value * m.dPk.value, m.gawPre2h]),
    brgGawRows.map(m => m.bPk.value),
    1e-2
  );

  // Compute P95 uncertainty bands out-of-sample across Summer, Winter, and Extreme Tail (2023-2025 storms)
  const summerFilter = ms => ms >= Date.UTC(2026, 5, 3);
  const winterFilter = ms => ms >= Date.UTC(2025, 11, 1) && ms < Date.UTC(2026, 2, 1);
  const dunSumErr = [], dunWinErr = [], brgSumErr = [], brgWinErr = [];
  const brgGawHiSeaErr = [], brgGawHiIlfErr = [];

  for (const m of ilfMatched) {
    if (m.c.pk.value < 4.5) continue;
    const predH = m.localWind
      ? m.c.astro5.value + ilfToHinkWind.predict([m.iSkew, m.localWind[0], m.localWind[1]])
      : m.c.astro5.value + ilfToHinkSkew.predict([m.iSkew]);
    const predD = hinkToDunQuad.predict([predH, predH * predH]);
    if (m.dPk) {
      const eD = (predD - m.dPk.value) * 100;
      if (summerFilter(m.c.pk.trueMs)) dunSumErr.push(eD);
      if (winterFilter(m.c.pk.trueMs)) dunWinErr.push(eD);
    }
    if (m.bPk) {
      const predB = m.gawPre2h !== null
        ? dunToBrgSeaGaw.predict([predD, predD * predD, m.gawPre2h])
        : dunToBrgSea.predict([predD, predD * predD]);
      const eB = (predB - m.bPk.value) * 100;
      if (summerFilter(m.c.pk.trueMs)) brgSumErr.push(eB);
      if (winterFilter(m.c.pk.trueMs)) brgWinErr.push(eB);
      if (m.gawPre2h !== null && m.gawPre2h >= 12.0) {
        const predBSea = dunToBrgSea.predict([predD, predD * predD]);
        const predBIlf = ilfToBrgQuad.predict([m.iPk.value, m.iPk.value * m.iPk.value]);
        brgGawHiSeaErr.push((predBSea - m.bPk.value) * 100);
        brgGawHiIlfErr.push((predBIlf - m.bPk.value) * 100);
      }
    }
  }

  // Also verify 2023-2025 Extreme Surge Tail P95 using 5-Yr POL-45 (fitted strictly prior to 2023-10-01 for honest OOS!)
  let extHinkP95M = 0.17;
  if (fs.existsSync(STORM_IOC_CACHE) && fs.existsSync(STORM_WX_CACHE)) {
    const stormIoc = JSON.parse(fs.readFileSync(STORM_IOC_CACHE, 'utf8'));
    const stormWx = JSON.parse(fs.readFileSync(STORM_WX_CACHE, 'utf8'));
    const hPreStorm = fitHarmonics(iocHink.filter(p => p.ms < Date.UTC(2023, 9, 1)), EPOCH_T0_MS, POL_45_CONSTITUENTS, { useNodal: true, ridge: 0.5 });
    const iPreStorm = fitHarmonics(iocIlfa.filter(p => p.ms < Date.UTC(2023, 9, 1)), EPOCH_T0_MS, POL_45_CONSTITUENTS, { useNodal: true, ridge: 0.5 });

    const extErrs = [];
    for (const [id, st] of Object.entries(stormIoc.storms)) {
      if (!st.hink?.length) continue;
      const hS = qcTidalSeries(
        st.hink.filter(r => r.sensor === 'prs').map(r => ({ ms: toNearest15Min(parseIsoTimeMs(r.stime)), value: Number(r.slevel) + HINK_CD_TO_ODN_M })).filter(p => p.value > -8 && p.value < 8.5).sort((a, b) => a.ms - b.ms),
        `${id} hink`
      );
      const iS = qcTidalSeries(
        st.ilfa.filter(r => r.sensor === 'bub').map(r => ({ ms: toNearest15Min(parseIsoTimeMs(r.stime)), value: Number(r.slevel) + ILFA_CD_TO_ODN_M })).filter(p => p.value > -8 && p.value < 8.5).sort((a, b) => a.ms - b.ms),
        `${id} ilfa`
      );
      const hp = findParabolicPeaks(hS, 2.0, 8 * HOUR_MS);
      const ip = findParabolicPeaks(iS, 1.5, 8 * HOUR_MS);
      const wxN = stormWx.storms[id];
      const wx = wxN ? {
        bayMap: normalizeHourlyPointSeries(wxN.points.bridgwater_bay),
        outerMap: normalizeHourlyPointSeries(wxN.points.outer_bristol_channel),
        celticMap: normalizeHourlyPointSeries(wxN.points.celtic_sea)
      } : null;
      const ev0 = Date.parse(`${st.evalStart}T00:00:00Z`);
      const ev1 = Date.parse(`${st.evalEnd}T23:59:59Z`);
      for (const pk of hp) {
        if (pk.trueMs < ev0 || pk.trueMs > ev1) continue;
        const ast = findAstroHighWater(ms => hPreStorm.predict(ms), pk.trueMs);
        if (pk.value - ast.value < 0.5) continue; // extreme positive tail >= +50cm
        const cPk = findClosest(ip, pk.trueMs, -4 * HOUR_MS, 15 * 60000);
        if (!cPk || !wx) continue;
        const cAst = findAstroHighWater(ms => iPreStorm.predict(ms), cPk.trueMs);
        const cSkew = cPk.value - cAst.value;
        const wBay = interpHourly(wx.bayMap, cPk.trueMs);
        const wsA = directionalWindStress(wBay, 255);
        const wsC = directionalWindStress(wBay, 345);
        if (wsA === null || wsC === null) continue;
        const pH = ast.value + ilfToHinkWind.predict([cSkew, wsA / 100.0, wsC / 100.0]);
        extErrs.push((pH - pk.value) * 100);
      }
    }
    const sExt = calcStats(extErrs);
    console.log(`\nExtreme Surge Tail (>= +50cm, 2023-2025 OOS, pre-2023-10 harmonics): ${fmtStats(sExt)}`);
    if (Number.isFinite(sExt.p95)) extHinkP95M = sExt.p95 / 100;
  }

  const sDunSum = calcStats(dunSumErr);
  const sDunWin = calcStats(dunWinErr);
  const sBrgSum = calcStats(brgSumErr);
  const sBrgWin = calcStats(brgWinErr);
  const sBrgGawSea = calcStats(brgGawHiSeaErr);
  const sBrgGawIlf = calcStats(brgGawHiIlfErr);
  console.log(`Target Nowcast P95 (Tides>=4.5m):`);
  console.log(`  Dunball (52163) Summer: ${fmtStats(sDunSum)} | Winter: ${fmtStats(sDunWin)}`);
  console.log(`  Bridgwater (52124) Summer: ${fmtStats(sBrgSum)} | Winter: ${fmtStats(sBrgWin)}`);
  console.log(`  Bridgwater (52124) Gaw>=12.0m caveat: SeaOnly ${fmtStats(sBrgGawSea)} | IlfaQuad ${fmtStats(sBrgGawIlf)}`);

  // Empirical Storm-Tail Sensitivity (+0.25m underprediction over ~4 flood-window tides in 48h, conservative P75)
  const sortedTailMin = [...stormTailDeltasMin].sort((a, b) => a - b);
  const p75TailPerTideMin = sortedTailMin.length ? sortedTailMin[Math.floor(0.75 * sortedTailMin.length)] : 25;
  const medTailPerTideMin = stormTailDeltasMin.length ? median(stormTailDeltasMin) : 17;
  const stormTailExtraH = Number((Math.max(1.5, Math.round((p75TailPerTideMin * 4 / 60) * 2) / 2)).toFixed(1));
  console.log(`Storm-Tail (+0.25m winter surge perturbation, n=${stormTailDeltasMin.length}): median=${medTailPerTideMin.toFixed(1)}, p75=${p75TailPerTideMin.toFixed(1)} min/tide -> 48h extra_h=${stormTailExtraH}h (trigger >= +0.35m)`);

  // Multi-season 6-Yr Open-Meteo catchment rainfall threshold audit (if cache present)
  // Issue #110: 30 mm advisory heuristic (TIER_4_ADVISORY_HEURISTIC). Checked against 30 days of
  // Somerset observed 48h zone means vs EA Flood Alerts (Tone 23-27 mm: no alert; Isle, Parrett/Yeo 30-44 mm: alerts).
  const CANONICAL_RAIN_48H_MM = 30.0;
  // Issue #123: 16.4 h advisory spring-tide exit squeeze heuristic (TIER_4_ADVISORY_HEURISTIC).
  // Matches P80 of 365d (16.37 h) & 19yr nodal (16.41 h) POL45 sweep at elevated E9094 = 3.00 mAOD;
  // preserves Jan-Feb 2026 flood recall (Feb 01 16.43 h, 36.0%) & Dec 2025 (80.0%) while suppressing
  // sub-P80 mid-tide noise. Note: total_lock_48h varies inversely with low-water E9094.
  const CANONICAL_LOCK_48H_H = 16.4;
  if (fs.existsSync(RAIN_5YR_CACHE)) {
    const rCache = JSON.parse(fs.readFileSync(RAIN_5YR_CACHE, 'utf8'));
    const tArr = rCache.catchments.tone_upland.hourly.time;
    const pT = rCache.catchments.tone_upland.hourly.precipitation;
    const pP = rCache.catchments.parrett_upland.hourly.precipitation;
    const r48All = [], r48OctMar = [];
    let sT = 0, sP = 0;
    for (let i = 0; i < tArr.length; i++) {
      sT += pT[i] ?? 0; sP += pP[i] ?? 0;
      if (i >= 48) { sT -= pT[i - 48] ?? 0; sP -= pP[i - 48] ?? 0; }
      if (i >= 47 && i % 6 === 0) {
        const mx = Math.max(sT, sP);
        r48All.push(mx);
        const mo = Number(tArr[i].slice(5, 7));
        if (mo >= 10 || mo <= 3) r48OctMar.push(mx);
      }
    }
    const qPct = (a, q) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
    console.log(`6-Yr Open-Meteo 48h max(tone_upland, parrett_upland) [n=${r48All.length}]: ALL p90=${qPct(r48All, 0.9).toFixed(1)} p95=${qPct(r48All, 0.95).toFixed(1)}mm | OCT-MAR p95=${qPct(r48OctMar, 0.95).toFixed(1)}mm | Canonical=${CANONICAL_RAIN_48H_MM}mm`);
  }

  // -------------------------------------------------------------------------
  // 5. Write Compact < 3 KB Static Constants Artifact (`data/tidal_constants.json`)
  // -------------------------------------------------------------------------
  const r5 = v => Number(v.toFixed(5));
  const r4 = v => Number(v.toFixed(4));
  const r3 = v => Number(v.toFixed(3));
  const r2 = v => Number(v.toFixed(2));

  const packHarmonics = model => {
    const ab = [];
    for (const con of model.constituents) {
      ab.push(r4(con.a), r4(con.b));
    }
    return { z0: r4(model.z0), ab };
  };

  // Band half-widths rounded cleanly up to nearest cm (conservative empirical P95)
  const ceilCm = m => Number((Math.ceil(m * 100) / 100).toFixed(2));
  const dunSumHw = ceilCm(sDunSum.p95 / 100);
  const dunWinHw = ceilCm(sDunWin.p95 / 100);
  const brgSumHw = ceilCm(sBrgSum.p95 / 100);
  const brgWinHw = ceilCm(sBrgWin.p95 / 100);
  const extDunHw = ceilCm(Math.max(extHinkP95M * 1.05, dunSumHw, dunWinHw));
  const brgGawCaveatM = Number.isFinite(sBrgGawIlf.p95) ? sBrgGawIlf.p95 / 100 : 0.25;
  const brgSeaCaveatM = Number.isFinite(sBrgGawSea.p95) ? sBrgGawSea.p95 / 100 : 0.23;
  // Include all-peak E72439->52124 / Gaw>=12m upper bound (>=0.25m) so 52124 extreme/fluvial band is never understated
  const extBrgHw = ceilCm(Math.max(extHinkP95M * 1.15, brgGawCaveatM, brgSeaCaveatM, brgSumHw, brgWinHw, 0.25));
  const brgFluvialExtraM = r2(Math.max(0.05, extBrgHw - brgWinHw));

  const mkErrTriplet = (st, fn) => [fn(st.c), fn(st.o), fn(st.d)];
  const sumLockP95 = mkErrTriplet(lockStatsBySplit.sum, s => Math.ceil(s.p95));
  const winLockP95 = mkErrTriplet(lockStatsBySplit.win, s => Math.ceil(s.p95));
  // Ensure dur <= close + open + 1 per contract invariant
  if (sumLockP95[2] > sumLockP95[0] + sumLockP95[1]) sumLockP95[2] = sumLockP95[0] + sumLockP95[1];
  if (winLockP95[2] > winLockP95[0] + winLockP95[1]) winLockP95[2] = winLockP95[0] + winLockP95[1];

  const artifact = {
    v: '2.9.0-ioc5y-4',
    epoch: EPOCH_T0_ISO,
    meta: {
      src: 'EA/NTSLF/IOC hink,ilfa',
      lic: 'OGL v3.0',
      attribution: 'Contains Environment Agency data © Crown copyright and database right 2026, licensed under the Open Government Licence v3.0.',
      cd_odn_m: { '52106': HINK_CD_TO_ODN_M, E72439: ILFA_CD_TO_ODN_M },
      span_d: {
        hink: Math.round((hink5YrTrain[hink5YrTrain.length - 1].ms - hink5YrTrain[0].ms) / DAY_MS),
        ilfa: Math.round((ilfa5YrTrain[ilfa5YrTrain.length - 1].ms - ilfa5YrTrain[0].ms) / DAY_MS)
      }
    },
    order: POL_45_CONSTITUENTS.map(c => c.name),
    hink_pol45: packHarmonics(hink5YrModel),
    ilfa_pol45: packHarmonics(ilfa5YrModel),
    model_d: {
      i: r5(modelDFull.intercept),
      c: modelDFull.coefs.map(r5) // [prev_skew, ib_bay, ib_cel6, ib_cel3, dp_dt, ws_out_3h, ws_out_0h]
    },
    dun_tr: {
      fl: [dunTransferFull.floodFit.lagMin, r4(dunTransferFull.floodFit.model.intercept), r4(dunTransferFull.floodFit.model.coefs[0])],
      eb: [dunTransferFull.ebbFit.lagMin, r4(dunTransferFull.ebbFit.model.intercept), r4(dunTransferFull.ebbFit.model.coefs[0])],
      hw: [dunTransferFull.hwFit.lagMin, r4(dunTransferFull.hwFit.model.intercept), ...dunTransferFull.hwFit.model.coefs.map(r4)],
      lock_err_min: { sum: sumLockP95, win: winLockP95 },
      storm_tail: { surge_m: 0.35, extra_h: stormTailExtraH }
    },
    compound: {
      rain_48h_mm: CANONICAL_RAIN_48H_MM,
      threshold_tier: 'TIER_4_ADVISORY_HEURISTIC',
      advisory_only: true,
      provenance_note: 'Advisory community heuristic, not a statutory EA or Met Office threshold. Checked against 30 days of Somerset observed 48h catchment means vs EA Flood Alerts: Tone 23-27 mm raised no alert; Isle and Parrett/Yeo 30-44 mm raised EA Flood Alerts.',
      lock_48h_h: CANONICAL_LOCK_48H_H,
      lock_provenance_note: '16.4 h = P80 of 365d/19yr POL45 sweep at E9094=3.00 mAOD (Jan-Feb 2026 recall); inverse with low-water E9094.',
      ant_m: { E9094: 3.0, '52127': 5.8 },
      non_drain_m: 0.05
    },
    nowcast: {
      ilfa_hink_skew: [r4(ilfToHinkSkew.intercept), r4(ilfToHinkSkew.coefs[0])],
      ilfa_hink_wind: [r4(ilfToHinkWind.intercept), ...ilfToHinkWind.coefs.map(r4)], // [cSkew, wsAlong/100, wsCross/100]
      hink_dun_quad: [r4(hinkToDunQuad.intercept), ...hinkToDunQuad.coefs.map(r4)],
      ilfa_dun_quad: [r4(ilfToDunQuad.intercept), ...ilfToDunQuad.coefs.map(r4)],
      dun_brg_sea: [r4(dunToBrgSea.intercept), ...dunToBrgSea.coefs.map(r4)],
      dun_brg_gaw: [r4(dunToBrgSeaGaw.intercept), ...dunToBrgSeaGaw.coefs.map(r4)], // [dun, dun^2, gawPre2h_mAOD]
      ilfa_brg_quad: [r4(ilfToBrgQuad.intercept), ...ilfToBrgQuad.coefs.map(r4)],
      elevated: { station_id: '52163', metric: 'STAGE_MAOD', stage_m: 6.3, surge_m: 0.4 },
      targets: {
        '52163': {
          lead_min: medLeadDun,
          band_half_width_m: { P95_SUMMER_AUTUMN: dunSumHw, P95_WINTER: dunWinHw, P95_EXTREME_SURGE: extDunHw }
        },
        '52124': {
          lead_min: medLeadBrg,
          band_half_width_m: { P95_SUMMER_AUTUMN: brgSumHw, P95_WINTER: brgWinHw, P95_EXTREME_SURGE: extBrgHw },
          gaw_fluvial: { station_id: '52119', thresh_m: 12.0, extra_m: brgFluvialExtraM }
        }
      }
    },
    // Issue #110: Dunball coastal weather context (advisory only; never alters tide heights or lock minutes).
    coastal_weather_context: {
      onshore_min_deg: 200,
      onshore_max_deg: 290,
      hw_window_hours: 3,
      wind_speed_ms: 11,
      wind_gust_ms: 18,
      mslp_hpa: 1000,
      deep_mslp_hpa: 990,
      deep_wind_speed_ms: 8,
      threshold_tier: 'TIER_4_ADVISORY_HEURISTIC',
      advisory_only: true,
      provenance_note: 'Advisory community heuristic for onshore wind and low pressure near high water at Dunball. Not a storm surge model; never alters tide heights or lock minutes.'
    }
  };

  const jsonStr = JSON.stringify(artifact);
  const byteLen = Buffer.byteLength(jsonStr, 'utf8');
  console.log(`\n=== 5. STATIC CONSTANTS ARTIFACT SIZE CHECK ===`);
  console.log(`Path: ${OUT_CONSTANTS_PATH}`);
  console.log(`Size: ${byteLen} bytes (${(byteLen / 1024).toFixed(2)} KB) — limit < 4096 bytes`);
  if (byteLen >= 4096) {
    throw new Error(`Artifact exceeds 4 KB limit (${byteLen} bytes)!`);
  }
  if (jsonStr.includes('52118')) {
    throw new Error('Governance violation: 52118 must be strictly excluded from tidal_constants.json!');
  }

  fs.mkdirSync(path.dirname(OUT_CONSTANTS_PATH), { recursive: true });
  fs.writeFileSync(OUT_CONSTANTS_PATH, jsonStr + '\n', 'utf8');

  // Round-trip verification from written JSON artifact
  const parsed = JSON.parse(fs.readFileSync(OUT_CONSTANTS_PATH, 'utf8'));
  const t0Ms = Date.parse(parsed.epoch);
  const unpack = packed => {
    const cons = parsed.order.map((name, idx) => {
      const def = POL_45_CONSTITUENTS.find(c => c.name === name);
      return {
        name,
        nodalKey: def.nodalKey || name,
        speed: def.speed,
        a: packed.ab[2 * idx],
        b: packed.ab[2 * idx + 1]
      };
    });
    return buildPredictor(t0Ms, packed.z0, cons, true);
  };
  const rtHink = unpack(parsed.hink_pol45);
  const rtIlfa = unpack(parsed.ilfa_pol45);
  let maxErrHinkMm = 0, maxErrIlfaMm = 0;
  for (let d = 0; d < 180; d++) {
    const ms = Date.UTC(2026, 0, 1) + d * 6 * HOUR_MS;
    maxErrHinkMm = Math.max(maxErrHinkMm, Math.abs(rtHink.predict(ms) - hink5YrModel.predict(ms)) * 1000);
    maxErrIlfaMm = Math.max(maxErrIlfaMm, Math.abs(rtIlfa.predict(ms) - ilfa5YrModel.predict(ms)) * 1000);
  }
  console.log(`Wrote ${OUT_CONSTANTS_PATH} (${byteLen} bytes). Round-trip max diff over 180d: hink=${maxErrHinkMm.toFixed(3)} mm | ilfa=${maxErrIlfaMm.toFixed(3)} mm`);
}

if (FETCH_MODE) {
  runFetch().catch(err => {
    console.error('[FATAL]', err);
    process.exit(1);
  });
} else {
  runAnalysis();
}
