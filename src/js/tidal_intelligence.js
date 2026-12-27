/**
 * Pure Tidal Intelligence Engine (v2.9.0 — Issues #78, #79, #93)
 *
 * Strictly pure: no fs, no SQLite, no fetch, no module-level mutable state.
 * Shared server-side builder producing `tidal_intelligence` once per cache tick
 * for both `/api/status` and `/api/topology` ([RULE-PAR-01]).
 *
 * Governance:
 * - [RULE-CALC-01] / [RULE-SUB-01]: stage (mAOD), clearance/delta (m), duration (min / h), cycle counts only.
 * - [RULE-ENT-01]: dunball_tide_lock.status strictly DISCHARGING | TIDE_LOCKED; compound watch is advisory_only: true.
 * - [RULE-SSOT-01] / [RULE-THRESH-01]: thresholds come from STATION_REGISTRY, COMPOUND_WATCH_CONSTANTS, or data/tidal_constants.json.
 * - Hookbridge (52118) is strictly forbidden anywhere inside coastal_nowcast.
 * - Lock budget stays POL45_ASTRONOMICAL_ONLY (pure UK OGL v3.0). Issue #110 adds Met Office DataHub Spot
 *   rainfall (compound 3rd factor) and an advisory Dunball coastal_weather_context; neither alters tide
 *   heights or lock minutes.
 */

import {
  STATION_REGISTRY,
  COASTAL_GAUGE_BOUNDS,
  COMPOUND_WATCH_CONSTANTS,
  DEFAULT_MIN_FLATLINE_READINGS,
  TIDAL_MIN_FLATLINE_READINGS,
  evaluateStationFreshness,
  sanitizeStageValue,
  getSeasonalRegime,
  isTidalStationOrMeasure
} from './hydro_engine.js';
import {
  TIDAL_INTELLIGENCE_SCHEMA_VERSION,
  EXCLUDED_STATION_IDS,
  RAINFALL_FORECAST_CATCHMENT_IDS
} from './contracts/api_tidal_intelligence_schema.js';

/** Issue #110: the 4 Met Office Spot forecast zones evaluated for heavy_catchment_rainfall_forecast. */
const RAINFALL_FORECAST_ZONE_IDS = RAINFALL_FORECAST_CATCHMENT_IDS;
/** Mirrors forecast_ingest STALE_RUN_AGE_HOURS (engine stays pure: no fs/SQLite imports). */
const STALE_FORECAST_RUN_AGE_H = 6;
/** Fallback only when data/tidal_constants.json is unavailable; canonical value lives in compound.rain_48h_mm. */
const DEFAULT_RAIN_48H_MM = 30;
/** Fallback only when data/tidal_constants.json is unavailable; canonical value lives in compound.lock_48h_h (#123). */
const DEFAULT_LOCK_48H_H = 16.4;

const DEG = Math.PI / 180;
const J2000_MS = Date.UTC(2000, 0, 1, 12, 0, 0);
const STEP_15M_MS = 15 * 60000;
const HOUR_MS = 3600000;
const DAY_MS = 86400000;
const M2_PERIOD_MS = 12.4206 * HOUR_MS;
const UTC_WEEKDAYS = Object.freeze([
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday'
]);

/** Canonical POL-45 constituent order matching `scripts/calibrate_tidal_constants.js`. */
export const POL_45_CONSTITUENTS = Object.freeze([
  Object.freeze({ name: 'M2', speed: 28.9841042 }),
  Object.freeze({ name: 'S2', speed: 30.0 }),
  Object.freeze({ name: 'K1', speed: 15.0410686 }),
  Object.freeze({ name: 'O1', speed: 13.9430356 }),
  Object.freeze({ name: 'M4', speed: 57.9682084 }),
  Object.freeze({ name: 'MS4', speed: 58.9841042 }),
  Object.freeze({ name: 'N2', speed: 28.4397295 }),
  Object.freeze({ name: 'MU2', speed: 27.9682084 }),
  Object.freeze({ name: 'L2', speed: 29.5284789, nodalKey: 'L2_2MN2' }),
  Object.freeze({ name: 'NU2', speed: 28.5125831 }),
  Object.freeze({ name: 'LDA2', speed: 29.4556253 }),
  Object.freeze({ name: '2SM2', speed: 31.0158958 }),
  Object.freeze({ name: '2N2', speed: 27.8953548 }),
  Object.freeze({ name: 'Q1', speed: 13.3986609 }),
  Object.freeze({ name: 'MK3', speed: 44.0251729 }),
  Object.freeze({ name: 'MO3', speed: 42.9271398 }),
  Object.freeze({ name: 'MN4', speed: 57.4238337 }),
  Object.freeze({ name: 'S4', speed: 60.0 }),
  Object.freeze({ name: 'M6', speed: 86.9523127 }),
  Object.freeze({ name: '2MS6', speed: 87.9682084 }),
  Object.freeze({ name: '2MN6', speed: 86.407938 }),
  Object.freeze({ name: 'M8', speed: 115.9364169 }),
  Object.freeze({ name: 'K2', speed: 30.0821373 }),
  Object.freeze({ name: 'P1', speed: 14.9589314 }),
  Object.freeze({ name: 'J1', speed: 15.5854433 }),
  Object.freeze({ name: 'OO1', speed: 16.1391017 }),
  Object.freeze({ name: 'SN4', speed: 58.4397295 }),
  Object.freeze({ name: '2SM6', speed: 88.9841042 }),
  Object.freeze({ name: '3MS8', speed: 116.9523127 }),
  Object.freeze({ name: 'Mm', speed: 0.5443747 }),
  Object.freeze({ name: 'MSf', speed: 1.0158958 }),
  Object.freeze({ name: 'Mf', speed: 1.0980331 }),
  Object.freeze({ name: 'T2', speed: 29.9589333 }),
  Object.freeze({ name: 'Sa', speed: 0.0410686 }),
  Object.freeze({ name: 'Ssa', speed: 0.0821373 }),
  Object.freeze({ name: 'MSN2', speed: 30.5443747 }),
  Object.freeze({ name: 'SKM2', speed: 31.0980331 }),
  Object.freeze({ name: 'MNS2', speed: 27.4238337 }),
  Object.freeze({ name: 'MKS2', speed: 29.0662415 }),
  Object.freeze({ name: '3M2S2', speed: 26.9523126 }),
  Object.freeze({ name: 'MSK2', speed: 28.9019669 }),
  Object.freeze({ name: 'M3', speed: 43.4761563 }),
  Object.freeze({ name: 'OQ2', speed: 27.3416964 }),
  Object.freeze({ name: 'MNUS2', speed: 27.4966873 }),
  Object.freeze({ name: '3MS4', speed: 56.9523127 })
]);

const POL_45_BY_NAME = new Map(POL_45_CONSTITUENTS.map((c) => [c.name, c]));

// ---------------------------------------------------------------------------
// Numeric & Time Helpers
// ---------------------------------------------------------------------------

function round(val, decimals = 3) {
  const factor = 10 ** decimals;
  return Math.round((val + Number.EPSILON) * factor) / factor;
}

function roundSec(ms) {
  return Math.round(ms / 1000) * 1000;
}

function iso(ms) {
  return new Date(roundSec(ms)).toISOString().replace('.000Z', 'Z');
}

function toNearest15Min(ms) {
  return Math.round(ms / STEP_15M_MS) * STEP_15M_MS;
}

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw !== 'string') return NaN;
  const trimmed = raw.trim();
  if (!trimmed) return NaN;
  return Date.parse(trimmed);
}

// ---------------------------------------------------------------------------
// 1. POL-45 Harmonic Predictor & 18.6-Year Nodal Factors
// ---------------------------------------------------------------------------

function computeNodalFactors(ms) {
  const d = (ms - J2000_MS) / DAY_MS;
  const T = d / 36525.0;
  const N = 125.044555 - 1934.1362608 * T + 0.0020754 * T * T;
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

/**
 * Creates a stateless-to-the-module POL-45 harmonic predictor for a packed station
 * entry in `data/tidal_constants.json` (e.g. `'hink_pol45'`, `'ilfa_pol45'`).
 * Daily nodal factors are cached locally inside each predictor instance.
 *
 * @param {object|null|undefined} constants
 * @param {'hink_pol45'|'ilfa_pol45'} stationKey
 * @returns {{ epochMs: number, z0: number, constituents: Array<object>, predict: (ms: number) => number } | null}
 */
export function createPol45Predictor(constants, stationKey) {
  const packed = constants?.[stationKey];
  if (!packed || typeof packed.z0 !== 'number' || !Number.isFinite(packed.z0) || !Array.isArray(packed.ab)) {
    return null;
  }
  const order = Array.isArray(constants.order) && constants.order.length > 0
    ? constants.order
    : POL_45_CONSTITUENTS.map((c) => c.name);
  if (packed.ab.length < order.length * 2) return null;

  const epochMs = constants.epoch ? Date.parse(constants.epoch) : Date.UTC(2021, 0, 1, 0, 0, 0);
  if (!Number.isFinite(epochMs)) return null;

  const fitted = [];
  for (let idx = 0; idx < order.length; idx++) {
    const name = order[idx];
    const def = POL_45_BY_NAME.get(name);
    if (!def) continue;
    const a = Number(packed.ab[2 * idx]);
    const b = Number(packed.ab[2 * idx + 1]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    fitted.push({
      name,
      nodalKey: def.nodalKey || name,
      speed: def.speed,
      a,
      b
    });
  }

  const m = fitted.length;
  const z0 = packed.z0;
  const nodalDayCache = new Map();
  const getNodal = (ms) => {
    const dayKey = Math.floor(ms / DAY_MS);
    let nf = nodalDayCache.get(dayKey);
    if (!nf) {
      nf = computeNodalFactors((dayKey + 0.5) * DAY_MS);
      nodalDayCache.set(dayKey, nf);
    }
    return nf;
  };

  return {
    epochMs,
    z0,
    constituents: fitted,
    predict(ms) {
      const tHr = (ms - epochMs) / HOUR_MS;
      const nf = getNodal(ms);
      let y = z0;
      for (let c = 0; c < m; c++) {
        const con = fitted[c];
        const nfEntry = nf[con.nodalKey];
        const f = nfEntry ? nfEntry.f : 1.0;
        const uDeg = nfEntry ? nfEntry.u : 0.0;
        const rad = (con.speed * tHr + uDeg) * DEG;
        y += f * (con.a * Math.cos(rad) + con.b * Math.sin(rad));
      }
      return y;
    }
  };
}

// ---------------------------------------------------------------------------
// 2. Series Normalization, Freshness & QC
// ---------------------------------------------------------------------------

function resolveSeriesEntry(series, stationId, registry) {
  if (!series || typeof series !== 'object') return { key: null, readings: [] };
  if (Array.isArray(series[stationId])) return { key: stationId, readings: series[stationId] };
  const reg = registry?.[stationId];
  if (reg?.measure_id && Array.isArray(series[reg.measure_id])) {
    return { key: reg.measure_id, readings: series[reg.measure_id] };
  }
  if (Array.isArray(reg?.alt_measure_ids)) {
    for (const alt of reg.alt_measure_ids) {
      if (Array.isArray(series[alt])) return { key: alt, readings: series[alt] };
    }
  }
  const prefix = `${stationId}-`;
  for (const k of Object.keys(series)) {
    if (k.startsWith(prefix) && Array.isArray(series[k])) {
      return { key: k, readings: series[k] };
    }
  }
  return { key: null, readings: [] };
}

function isStagePlausible(stationId, val) {
  const coastal = COASTAL_GAUGE_BOUNDS[stationId];
  if (coastal) {
    return typeof val === 'number' && Number.isFinite(val) && val >= coastal.min && val <= coastal.max;
  }
  return sanitizeStageValue(val) !== null;
}

function stripFlatlinesAndSpikes(asc, isTidal) {
  const minRun = isTidal ? TIDAL_MIN_FLATLINE_READINGS : DEFAULT_MIN_FLATLINE_READINGS;
  const flatlineIdx = new Set();
  const flatlineMs = new Set();

  let i = 0;
  while (i < asc.length) {
    let j = i + 1;
    let minV = asc[i].value;
    let maxV = asc[i].value;
    while (j < asc.length && asc[j].ms - asc[j - 1].ms <= 30 * 60000) {
      const nMin = asc[j].value < minV ? asc[j].value : minV;
      const nMax = asc[j].value > maxV ? asc[j].value : maxV;
      if (nMax - nMin < 0.001) {
        minV = nMin;
        maxV = nMax;
        j++;
      } else {
        break;
      }
    }
    if (j - i >= minRun) {
      for (let k = i; k < j; k++) {
        flatlineIdx.add(k);
        flatlineMs.add(asc[k].ms);
      }
      i = j;
    } else {
      i++;
    }
  }

  const clean = [];
  for (let idx = 0; idx < asc.length; idx++) {
    if (flatlineIdx.has(idx)) continue;
    const cur = asc[idx];
    if (idx > 0 && idx < asc.length - 1) {
      const prev = asc[idx - 1];
      const next = asc[idx + 1];
      if (
        cur.ms - prev.ms <= 30 * 60000 &&
        next.ms - cur.ms <= 30 * 60000 &&
        Math.abs(prev.value - next.value) < 1.5 &&
        Math.abs(cur.value - prev.value) > 2.5 &&
        Math.abs(cur.value - next.value) > 2.5
      ) {
        continue;
      }
    }
    clean.push(cur);
  }

  return { clean, flatlineMs };
}

function normalizeStationSeries(series, stationId, { nowMs, registry }) {
  const { key, readings } = resolveSeriesEntry(series, stationId, registry);
  const reg = registry?.[stationId];
  const datumOffset = (reg && typeof reg.datum_offset_mAOD === 'number' && Number.isFinite(reg.datum_offset_mAOD))
    ? reg.datum_offset_mAOD
    : 0;
  const maxAllowedMs = nowMs + 2 * 60000;
  const byMs = new Map();

  for (const item of readings) {
    if (!item || typeof item !== 'object') continue;
    const ms = parseTimestampMs(item.ms ?? item.dateTime ?? item.date_time ?? item.timestamp ?? item.date);
    if (!Number.isFinite(ms) || ms > maxAllowedMs) continue;
    const rawNum = typeof item.value === 'number' ? item.value : Number(item.value);
    if (!Number.isFinite(rawNum)) continue;
    if (sanitizeStageValue(rawNum) === null) continue;

    let value = rawNum;
    if (datumOffset > 0 && rawNum < datumOffset - 1.0) {
      value = rawNum + datumOffset;
    }
    if (!isStagePlausible(stationId, value)) continue;
    byMs.set(ms, value);
  }

  const asc = [...byMs.entries()]
    .map(([ms, value]) => ({ ms, value, dateTime: iso(ms) }))
    .sort((a, b) => a.ms - b.ms);

  const desc = [...asc].reverse();
  const isTidal = isTidalStationOrMeasure(stationId) || isTidalStationOrMeasure(key);
  const freshness = evaluateStationFreshness(desc, { nowMs, isTidal, stationId });

  let health = 'OK';
  if (desc.length === 0 || freshness.isOffline) health = 'MISSING';
  else if (freshness.isFlatlined) health = 'FLATLINE';
  else if (freshness.isStale) health = 'STALE';

  const { clean, flatlineMs } = stripFlatlinesAndSpikes(asc, isTidal);

  return {
    stationId,
    health,
    freshness,
    asc,
    desc,
    clean,
    flatlineMs
  };
}

// ---------------------------------------------------------------------------
// 3. Shared Tidal Geometry Helpers (Parity with calibrate_tidal_constants.js)
// ---------------------------------------------------------------------------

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

function findParabolicPeaks(series, minPeakVal, minSepMs, { requireConfirmedFall = false, predAboveVal = null, predFn = null } = {}) {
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
      if (requireConfirmedFall) {
        if (!(series[i + 1].value <= v && series[i + 2].value < v)) continue;
      }

      const prev = series[i - 1];
      const next = series[i + 1];
      const tCur = series[i].ms;
      if (tCur - prev.ms > MAX_ADJ_GAP_MS || next.ms - tCur > MAX_ADJ_GAP_MS) continue;
      if (predFn && predAboveVal !== null && predFn(tCur) <= predAboveVal) continue;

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

function extractTideLockIntervals(seaSeries, getThreshold, deadband = 0.03, { closeAtEnd = false } = {}) {
  const intervals = [];
  let locked = false;
  let startMs = null;
  let maxSea = -Infinity;
  let maxSeaMs = null;
  let closeThresh = null;
  let prev = null;
  let prevThresh = null;
  let lastValidMs = null;

  for (const pt of seaSeries) {
    if (lastValidMs !== null && pt.ms - lastValidMs > 60 * 60000) {
      if (locked) {
        locked = false;
        startMs = null;
        maxSea = -Infinity;
        maxSeaMs = null;
        closeThresh = null;
      }
      prev = null;
      prevThresh = null;
    }

    const thresh = getThreshold(pt.ms);
    if (thresh === null || thresh === undefined || !Number.isFinite(thresh)) {
      prev = null;
      prevThresh = null;
      continue;
    }
    const canInterp = prev !== null && pt.ms - prev.ms > 0 && pt.ms - prev.ms <= 30 * 60000;
    if (!locked) {
      if (pt.value >= thresh && prev !== null && prevThresh !== null && prev.value < prevThresh) {
        locked = true;
        startMs = pt.ms;
        if (canInterp) {
          const d0 = prev.value - prevThresh;
          const d1 = pt.value - thresh;
          if (d1 - d0 > 1e-9) {
            startMs = prev.ms + Math.max(0, Math.min(1, -d0 / (d1 - d0))) * (pt.ms - prev.ms);
          }
        }
        maxSea = pt.value;
        maxSeaMs = pt.ms;
        closeThresh = thresh;
      }
    } else {
      if (pt.value > maxSea) {
        maxSea = pt.value;
        maxSeaMs = pt.ms;
      }
      const exitThresh = thresh - deadband;
      if (pt.value < exitThresh) {
        let endMs = pt.ms;
        if (canInterp && prev.value >= prevThresh - deadband) {
          const d0 = prev.value - (prevThresh - deadband);
          const d1 = pt.value - exitThresh;
          if (d0 - d1 > 1e-9) {
            endMs = prev.ms + Math.max(0, Math.min(1, d0 / (d0 - d1))) * (pt.ms - prev.ms);
          }
        }
        if (endMs > startMs) {
          intervals.push({
            startMs,
            endMs,
            durationMin: (endMs - startMs) / 60000,
            maxSea,
            maxSeaMs,
            closeThresh,
            openAtEnd: false
          });
        }
        locked = false;
        startMs = null;
        maxSea = -Infinity;
        maxSeaMs = null;
        closeThresh = null;
      }
    }
    lastValidMs = pt.ms;
    prev = pt;
    prevThresh = thresh;
  }

  if (closeAtEnd && locked && prev && prev.ms > startMs) {
    intervals.push({
      startMs,
      endMs: prev.ms,
      durationMin: (prev.ms - startMs) / 60000,
      maxSea,
      maxSeaMs,
      closeThresh,
      openAtEnd: true
    });
  }

  return intervals;
}

function interpAscSeries(asc, targetMs, maxGapMs = 6 * HOUR_MS) {
  if (!asc || asc.length === 0) return null;
  if (targetMs <= asc[0].ms) {
    return asc[0].ms - targetMs <= maxGapMs ? asc[0].value : null;
  }
  const last = asc[asc.length - 1];
  if (targetMs >= last.ms) {
    return targetMs - last.ms <= maxGapMs ? last.value : null;
  }
  let lo = 0;
  let hi = asc.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (asc[mid].ms <= targetMs) lo = mid;
    else hi = mid;
  }
  const p0 = asc[lo];
  const p1 = asc[hi];
  if (p1.ms - p0.ms > maxGapMs) return null;
  if (p1.ms === p0.ms) return p0.value;
  return p0.value + ((targetMs - p0.ms) / (p1.ms - p0.ms)) * (p1.value - p0.value);
}

function nearestInWindow(asc, targetMs, winStartMs, winEndMs) {
  let best = null;
  let bestDist = Infinity;
  for (const pt of asc) {
    if (pt.ms < winStartMs || pt.ms > winEndMs) continue;
    const d = Math.abs(pt.ms - targetMs);
    if (d < bestDist) {
      bestDist = d;
      best = pt.value;
    }
  }
  return best;
}

function assertNoExcludedStationInNowcast(obj) {
  const scan = (node) => {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') {
      for (const id of EXCLUDED_STATION_IDS) {
        if (node.includes(id)) {
          throw new Error(`coastal_nowcast governance violation: excluded station ${id} found`);
        }
      }
      return;
    }
    if (typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const v of node) scan(v);
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      for (const id of EXCLUDED_STATION_IDS) {
        if (k.includes(id)) {
          throw new Error(`coastal_nowcast governance violation: excluded station key ${id} found`);
        }
      }
      scan(v);
    }
  };
  scan(obj);
}

// ---------------------------------------------------------------------------
// 4. Coastal Nowcast (#78)
// ---------------------------------------------------------------------------

/**
 * Builds the `coastal_nowcast` section (#78) from Ilfracombe (E72439) and
 * Hinkley Point (52106) telemetry plus optional Gaw Bridge (52119) fluvial context.
 * Returns `null` if required harmonic/nowcast constants are missing.
 */
export function buildCoastalNowcast({
  nowMs = Date.now(),
  series = {},
  constants = null,
  registry = STATION_REGISTRY
} = {}) {
  if (!constants?.ilfa_pol45 || !constants?.nowcast) {
    return null;
  }

  const ilfaPred = createPol45Predictor(constants, 'ilfa_pol45');
  if (!ilfaPred) return null;
  const hinkPred = createPol45Predictor(constants, 'hink_pol45');

  const hinkNorm = normalizeStationSeries(series, '52106', { nowMs, registry });
  const ilfaNorm = normalizeStationSeries(series, 'E72439', { nowMs, registry });

  const primaryHealth = hinkNorm.health;
  const failoverHealth = ilfaNorm.health;

  let primaryLastGoodAt = null;
  if (hinkNorm.clean.length > 0) {
    primaryLastGoodAt = iso(hinkNorm.clean[hinkNorm.clean.length - 1].ms);
  } else if (primaryHealth !== 'FLATLINE' && hinkNorm.desc.length > 0) {
    primaryLastGoodAt = hinkNorm.desc[0].dateTime;
  }

  let reference;
  if (primaryHealth === 'OK') {
    reference = {
      active_station_id: '52106',
      mode: 'PRIMARY',
      primary_station_id: '52106',
      failover_station_id: 'E72439',
      primary_health: primaryHealth,
      primary_last_good_at: primaryLastGoodAt,
      failover_health: failoverHealth,
      provenance_text: 'Hinkley Point (EA 52106) is the active coastal reference.'
    };
  } else if (failoverHealth === 'OK') {
    reference = {
      active_station_id: 'E72439',
      mode: 'FAILOVER',
      primary_station_id: '52106',
      failover_station_id: 'E72439',
      primary_health: primaryHealth,
      primary_last_good_at: primaryLastGoodAt,
      failover_health: failoverHealth,
      provenance_text: 'Hinkley Point (52106) is not updating; using Ilfracombe (E72439) backup coastal gauge.'
    };
  } else {
    reference = {
      active_station_id: '52106',
      mode: 'PRIMARY',
      primary_station_id: '52106',
      failover_station_id: 'E72439',
      primary_health: primaryHealth,
      primary_last_good_at: primaryLastGoodAt,
      failover_health: failoverHealth,
      provenance_text: 'Coastal reference gauges (52106 and E72439) are currently unavailable.'
    };
  }

  const ilfracombe = {
    station_id: 'E72439',
    health: failoverHealth,
    latest_stage_mAOD: ilfaNorm.desc.length > 0 ? round(ilfaNorm.desc[0].value, 3) : null,
    latest_at: ilfaNorm.desc.length > 0 ? ilfaNorm.desc[0].dateTime : null,
    observed_peak_mAOD: null,
    observed_peak_at: null
  };

  if (failoverHealth !== 'OK') {
    const out = {
      phase: 'UNAVAILABLE',
      generated_at: iso(nowMs),
      expires_at: iso(nowMs + 15 * 60000),
      elevated: false,
      elevated_reason: null,
      elevated_threshold: null,
      reference,
      ilfracombe,
      targets: [],
      constants_version: constants.v || null
    };
    assertNoExcludedStationInNowcast(out);
    return out;
  }

  // Scan last 6h of clean E72439 readings for confirmed parabolic high-water peaks
  const recentStart = nowMs - 6 * HOUR_MS;
  const recentIlfa = ilfaNorm.clean.filter((pt) => pt.ms >= recentStart && pt.ms <= nowMs);
  const candidatePeaks = findParabolicPeaks(recentIlfa, 1.5, 8 * HOUR_MS, {
    requireConfirmedFall: true,
    predAboveVal: constants.ilfa_pol45.z0,
    predFn: (t) => ilfaPred.predict(t)
  });

  let activePeak = null;
  let activeISkew = 0;
  for (let idx = candidatePeaks.length - 1; idx >= 0; idx--) {
    const pk = candidatePeaks[idx];
    if (nowMs - pk.trueMs > 90 * 60000) continue;
    const iAstro = findAstroHighWater((t) => ilfaPred.predict(t), pk.trueMs);
    const iSkew = pk.value - iAstro.value;
    if (Math.abs(iSkew) > 1.5) continue;
    activePeak = pk;
    activeISkew = iSkew;
    break;
  }

  if (activePeak) {
    const obsPeakMs = roundSec(activePeak.trueMs);
    ilfracombe.observed_peak_mAOD = round(activePeak.value, 3);
    ilfracombe.observed_peak_at = iso(obsPeakMs);

    const nc = constants.nowcast;
    let predDun;
    if (hinkPred && Array.isArray(nc.ilfa_hink_skew) && Array.isArray(nc.hink_dun_quad)) {
      const hAstro = findAstroHighWater((t) => hinkPred.predict(t), activePeak.trueMs + 42 * 60000);
      const [b0, b1] = nc.ilfa_hink_skew;
      const [c0, c1, c2] = nc.hink_dun_quad;
      const predHink = hAstro.value + (b0 + b1 * activeISkew);
      predDun = c0 + c1 * predHink + c2 * predHink * predHink;
    } else {
      const [q0, q1, q2] = nc.ilfa_dun_quad;
      predDun = q0 + q1 * activePeak.value + q2 * activePeak.value * activePeak.value;
    }

    // Optional Gaw Bridge (52119) fluvial context in [pk.trueMs - 4h, pk.trueMs - 2h]
    const gawNorm = normalizeStationSeries(series, '52119', { nowMs, registry });
    let gawPre2h = null;
    if (gawNorm.health !== 'MISSING' && gawNorm.health !== 'FLATLINE' && gawNorm.clean.length > 0) {
      const gawWinStart = activePeak.trueMs - 4 * HOUR_MS;
      const gawWinEnd = activePeak.trueMs - 2 * HOUR_MS;
      const gawPts = gawNorm.clean.filter((p) => p.ms >= gawWinStart && p.ms <= gawWinEnd);
      if (gawPts.length > 0) {
        gawPre2h = gawPts.reduce((acc, p) => acc + p.value, 0) / gawPts.length;
      }
    }

    const usedGawModel = gawPre2h !== null && Array.isArray(nc.dun_brg_gaw);
    let predBrg;
    if (usedGawModel) {
      const [g0, g1, g2, g3] = nc.dun_brg_gaw;
      predBrg = g0 + g1 * predDun + g2 * predDun * predDun + g3 * gawPre2h;
    } else {
      const [s0, s1, s2] = nc.dun_brg_sea;
      predBrg = s0 + s1 * predDun + s2 * predDun * predDun;
    }

    const isSummer = getSeasonalRegime(new Date(nowMs)).isSummer;
    const bandBasis = Math.abs(activeISkew) >= 0.50
      ? 'P95_EXTREME_SURGE'
      : (isSummer ? 'P95_SUMMER_AUTUMN' : 'P95_WINTER');

    const buildTarget = (stationId, defaultName, rawEst) => {
      const tCfg = nc.targets[stationId];
      const leadMin = tCfg.lead_min;
      const est = round(rawEst, 3);
      let halfWidth = tCfg.band_half_width_m[bandBasis];
      if (
        stationId === '52124' &&
        !usedGawModel &&
        gawPre2h !== null &&
        tCfg.gaw_fluvial &&
        gawPre2h >= tCfg.gaw_fluvial.thresh_m
      ) {
        halfWidth += tCfg.gaw_fluvial.extra_m;
      }
      halfWidth = round(halfWidth, 3);
      const alertLevel = registry?.[stationId]?.alert_level_mAOD;
      const clearance = typeof alertLevel === 'number' && Number.isFinite(alertLevel)
        ? round(est - alertLevel, 3)
        : null;

      return {
        station_id: stationId,
        name: defaultName,
        est_peak_mAOD: est,
        est_peak_at: iso(obsPeakMs + leadMin * 60000),
        lead_min: leadMin,
        band_low_mAOD: round(est - halfWidth, 3),
        band_high_mAOD: round(est + halfWidth, 3),
        band_half_width_m: halfWidth,
        band_basis: bandBasis,
        clearance_to_alert_m: clearance
      };
    };

    const dunTarget = buildTarget('52163', 'Dunball Sluice', predDun);
    const brgTarget = buildTarget('52124', 'West Quay Bridgwater', predBrg);
    const elevThresh = nc.elevated?.stage_m ?? 6.3;
    const elevated = dunTarget.est_peak_mAOD >= elevThresh;
    const elevatedThreshold = {
      station_id: nc.elevated?.station_id || '52163',
      metric: nc.elevated?.metric || 'STAGE_MAOD',
      observed_value: dunTarget.est_peak_mAOD,
      threshold_value: elevThresh,
      unit: 'mAOD',
      threshold_source: 'TIDAL_CONSTANTS'
    };

    const expiresAtMs = Math.max(nowMs + 60000, obsPeakMs + 90 * 60000);
    const out = {
      phase: 'PEAK_DETECTED',
      generated_at: iso(nowMs),
      expires_at: iso(expiresAtMs),
      elevated,
      elevated_reason: elevated
        ? `Dunball estimated sea peak reaches or exceeds ${elevThresh.toFixed(2)} m AOD`
        : null,
      elevated_threshold: elevatedThreshold,
      reference,
      ilfracombe,
      targets: [dunTarget, brgTarget],
      constants_version: constants.v || null
    };
    assertNoExcludedStationInNowcast(out);
    return out;
  }

  // No active peak in [nowMs - 90m, nowMs]: check if astro HW falls in [nowMs - 30m, nowMs + 180m]
  const awaitStart = nowMs - 30 * 60000;
  const awaitEnd = nowMs + 180 * 60000;
  let awaitingPeak = false;
  const step5m = 5 * 60000;
  for (let t = nowMs - 2 * HOUR_MS; t <= nowMs + 5 * HOUR_MS; t += step5m) {
    const y0 = ilfaPred.predict(t - step5m);
    const y1 = ilfaPred.predict(t);
    const y2 = ilfaPred.predict(t + step5m);
    if (y1 > constants.ilfa_pol45.z0 && y1 >= y0 && y1 >= y2) {
      const denom = y0 - 2 * y1 + y2;
      let hwMs = t;
      if (denom < -1e-9) {
        const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom));
        hwMs = t + delta * step5m;
      }
      if (hwMs >= awaitStart && hwMs <= awaitEnd) {
        awaitingPeak = true;
        break;
      }
    }
  }

  const out = {
    phase: awaitingPeak ? 'AWAITING_PEAK' : 'IDLE',
    generated_at: iso(nowMs),
    expires_at: iso(nowMs + 15 * 60000),
    elevated: false,
    elevated_reason: null,
    elevated_threshold: null,
    reference,
    ilfracombe,
    targets: [],
    constants_version: constants.v || null
  };
  assertNoExcludedStationInNowcast(out);
  return out;
}

// ---------------------------------------------------------------------------
// 5. Compound Overtopping Setup (2 Active Watch Factors + Deferred Rainfall)
// ---------------------------------------------------------------------------

/**
 * Returns true when a Met Office Spot forecast snapshot is fresh enough to evaluate
 * (present, not stale, model run <= STALE_FORECAST_RUN_AGE_H old).
 */
function isForecastRunFresh(forecast, nowMs) {
  if (!forecast || typeof forecast !== 'object') return false;
  if (forecast.stale === true || forecast.status === 'stale') return false;
  if (forecast.status !== 'live' && forecast.status !== 'ok' && forecast.status !== 'partial') return false;
  const runMs = parseTimestampMs(forecast.model_run_time);
  const hasRunAge = typeof forecast.run_age_hours === 'number' && Number.isFinite(forecast.run_age_hours);
  if (runMs === null && !hasRunAge) return false;
  if (runMs !== null && (nowMs - runMs) / HOUR_MS > STALE_FORECAST_RUN_AGE_H) return false;
  if (hasRunAge && forecast.run_age_hours > STALE_FORECAST_RUN_AGE_H) return false;
  return true;
}

/**
 * Issue #110: `heavy_catchment_rainfall_forecast` from the Met Office DataHub Spot snapshot.
 * observed_value = max of the 4 zone 48h spatial means; threshold from data/tidal_constants.json
 * (TIER_4_ADVISORY_HEURISTIC). Missing, stale, partial (< 44h) or non-live forecasts degrade to
 * `met: null` (never silently false).
 */
function evaluateRainfallForecastCondition({ nowMs, forecast, constants }) {
  const threshold = constants?.compound?.rain_48h_mm ?? DEFAULT_RAIN_48H_MM;
  const thresholdTier = constants?.compound?.threshold_tier ?? 'TIER_4_ADVISORY_HEURISTIC';
  const advisoryOnly = constants?.compound?.advisory_only ?? true;
  const cond = {
    id: 'heavy_catchment_rainfall_forecast',
    met: null,
    window_h: 48,
    observed_value: null,
    threshold_value: threshold,
    unit: 'mm',
    threshold_source: 'TIDAL_CONSTANTS',
    threshold_tier: thresholdTier,
    advisory_only: advisoryOnly,
    data_source: 'MET_OFFICE_DATAHUB_SPOT',
    evidence: []
  };

  if (!isForecastRunFresh(forecast, nowMs)) return cond;
  if (forecast.status !== 'live' && forecast.status !== 'ok') return cond;
  if (forecast.partial === true || forecast.partial_48h === true) return cond;
  if (typeof forecast.basin?.covered_hours_48h === 'number' && forecast.basin.covered_hours_48h < 44) return cond;

  const zones = forecast.zones && typeof forecast.zones === 'object' ? forecast.zones : null;
  if (!zones) return cond;

  const evidence = [];
  for (const zoneId of RAINFALL_FORECAST_ZONE_IDS) {
    const z = zones[zoneId];
    const mean = z?.next_48h_mm?.mean;
    const underCovered = typeof z?.covered_hours_48h === 'number' && z.covered_hours_48h < 44;
    if (!z || z.partial === true || z.partial_48h === true || underCovered || z.stale === true || typeof mean !== 'number' || !Number.isFinite(mean)) {
      return cond;
    }
    const val = round(mean, 1);
    evidence.push({ id: zoneId, value: val, unit: 'mm', reference_value: threshold, met: val >= threshold });
  }

  const observed = round(Math.max(...evidence.map((e) => e.value)), 1);
  cond.evidence = evidence;
  cond.observed_value = observed;
  cond.met = observed >= threshold;
  return cond;
}

const COMPASS_16 = Object.freeze([
  'N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
  'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'
]);

function compassLabel(deg) {
  if (typeof deg !== 'number' || !Number.isFinite(deg)) return null;
  const norm = ((deg % 360) + 360) % 360;
  return COMPASS_16[Math.round(norm / 22.5) % 16];
}

function finiteOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/**
 * Issue #110: Pure advisory Dunball coastal weather context.
 * Looks at Met Office Spot hourly rows for Dunball (52163) within +/- hw_window_hours of each
 * astronomical high water in the next 48h, and flags onshore wind + low pressure.
 * Never alters tide heights, lock windows or the POL45_ASTRONOMICAL_ONLY budget ([RULE-CALC-01]).
 *
 * @param {object} params
 * @param {number} params.nowMs
 * @param {object|null} params.forecast   getForecastSnapshot(db) payload
 * @param {object|null} params.constants  data/tidal_constants.json
 * @param {Function|null} params.hwPredictFn  astronomical Dunball curve (mAOD) used to find high waters
 * @param {number} [params.hwMinValue=1.5]  peaks at or below this level (e.g. the low-water floor) are ignored
 * @returns {object}
 */
export function buildCoastalWeatherContext({
  nowMs = Date.now(),
  forecast = null,
  constants = null,
  hwPredictFn = null,
  hwMinValue = 1.5
} = {}) {
  const cfg = constants?.coastal_weather_context || {};
  const onMin = cfg.onshore_min_deg ?? 200;
  const onMax = cfg.onshore_max_deg ?? 290;
  const winH = cfg.hw_window_hours ?? 3;
  const windThresh = cfg.wind_speed_ms ?? 11;
  const gustThresh = cfg.wind_gust_ms ?? 18;
  const mslpThresh = cfg.mslp_hpa ?? 1000;
  const deepMslp = cfg.deep_mslp_hpa ?? 990;
  const deepWind = cfg.deep_wind_speed_ms ?? 8;

  const ctx = {
    advisory_only: cfg.advisory_only ?? true,
    threshold_tier: cfg.threshold_tier ?? 'TIER_4_ADVISORY_HEURISTIC',
    data_source: 'MET_OFFICE_DATAHUB_SPOT',
    window_h: 48,
    hw_window_hours: winH,
    surge_weather_risk: null,
    min_mslp_hpa: null,
    peak_onshore_wind_ms: null,
    peak_onshore_gust_ms: null,
    peak_onshore_wind_dir_deg: null,
    wind_dir_label: null,
    coincident_hw_at: null,
    model_run_time: typeof forecast?.model_run_time === 'string' ? forecast.model_run_time : null,
    advisory_text: 'Dunball weather forecast unavailable or out of date. Tide times are astronomical only.'
  };

  if (!isForecastRunFresh(forecast, nowMs) || typeof hwPredictFn !== 'function') return ctx;
  const hourly = Array.isArray(forecast?.dunball_estuary?.hourly) ? forecast.dunball_estuary.hourly : [];
  if (hourly.length === 0) return ctx;

  const hwSearchPadMs = 15 * 60000;
  const hwMs = findAstroHighWaterPeaksInRange(
    hwPredictFn,
    nowMs - winH * HOUR_MS - hwSearchPadMs,
    nowMs + 48 * HOUR_MS + hwSearchPadMs,
    hwMinValue
  ).filter((t) => t >= nowMs - winH * HOUR_MS && t <= nowMs + 48 * HOUR_MS);
  if (hwMs.length === 0) return ctx;

  const winMs = winH * HOUR_MS;
  const rows = [];
  for (const r of hourly) {
    const tMs = parseTimestampMs(r?.target_time);
    if (tMs === null || tMs < nowMs - HOUR_MS || tMs > nowMs + 48 * HOUR_MS) continue;
    let nearestHw = null;
    for (const h of hwMs) {
      if (Math.abs(tMs - h) <= winMs && (nearestHw === null || Math.abs(tMs - h) < Math.abs(tMs - nearestHw))) {
        nearestHw = h;
      }
    }
    if (nearestHw === null) continue;
    rows.push({
      tMs,
      hwMs: nearestHw,
      mslp: finiteOrNull(r.mslp_hpa),
      wind: finiteOrNull(r.wind_speed_10m_ms),
      gust: finiteOrNull(r.wind_gust_10m_ms),
      dir: finiteOrNull(r.wind_dir_deg)
    });
  }
  if (rows.length === 0) return ctx;

  let minMslp = null;
  let peakRow = null;
  let peakGustRow = null;
  let peakGust = null;
  let riskRow = null;
  for (const row of rows) {
    if (row.mslp !== null && (minMslp === null || row.mslp < minMslp)) minMslp = row.mslp;
    const onshore = row.dir !== null && row.dir >= onMin && row.dir <= onMax;
    if (!onshore) continue;
    if (row.wind !== null && (peakRow === null || row.wind > peakRow.wind)) peakRow = row;
    if (row.gust !== null && (peakGust === null || row.gust > peakGust)) {
      peakGust = row.gust;
      peakGustRow = row;
    }
    const strong = (row.wind !== null && row.wind >= windThresh) || (row.gust !== null && row.gust >= gustThresh);
    const low = row.mslp !== null && row.mslp <= mslpThresh;
    const deep = row.mslp !== null && row.mslp <= deepMslp && row.wind !== null && row.wind >= deepWind;
    if ((strong && low) || deep) {
      if (riskRow === null || (row.mslp ?? Infinity) < (riskRow.mslp ?? Infinity)) riskRow = row;
    }
  }

  const risk = riskRow !== null;
  const dirSourceRow = peakRow || peakGustRow;
  const refRow = riskRow || dirSourceRow;
  ctx.surge_weather_risk = risk;
  ctx.min_mslp_hpa = minMslp !== null ? round(minMslp, 1) : null;
  ctx.peak_onshore_wind_ms = peakRow ? round(peakRow.wind, 1) : null;
  ctx.peak_onshore_gust_ms = peakGust !== null ? round(peakGust, 1) : null;
  ctx.peak_onshore_wind_dir_deg = dirSourceRow && dirSourceRow.dir !== null ? round(dirSourceRow.dir, 0) : null;
  ctx.wind_dir_label = compassLabel(ctx.peak_onshore_wind_dir_deg);
  ctx.coincident_hw_at = refRow ? iso(roundSec(refRow.hwMs)) : null;
  ctx.advisory_text = risk
    ? 'Onshore wind and low pressure are forecast near high water at Dunball. Tides could run higher than the astronomical prediction. Tide times shown are astronomical only. Advisory only, not an official warning.'
    : 'No strong onshore wind with low pressure forecast near high water at Dunball. Tide times shown are astronomical only.';
  return ctx;
}

/**
 * Evaluates the advisory 2-factor Watch + 3rd rainfall forecast condition (Issue #110).
 * Strictly requires `freshness === 'OK'` (isFresh: true) for antecedent gauges;
 * flatlined/stale/missing gauges yield `null` (honest-null rule).
 */
export function evaluateCompoundSetup({
  nowMs = Date.now(),
  series = {},
  budget = null,
  constants = null,
  registry = STATION_REGISTRY,
  forecast = null
} = {}) {
  const antStationOrder = ['E9094', '52127', '52118'];
  const evidence = [];

  for (const id of antStationOrder) {
    const cfg = COMPOUND_WATCH_CONSTANTS.ANTECEDENT_STATIONS[id];
    const refVal = cfg.threshold_mAOD;
    const norm = normalizeStationSeries(series, id, { nowMs, registry });
    if (norm.health === 'OK' && norm.desc.length > 0) {
      const val = round(norm.desc[0].value, 3);
      evidence.push({
        id,
        value: val,
        unit: 'mAOD',
        reference_value: refVal,
        met: val >= refVal
      });
    } else {
      evidence.push({
        id,
        value: null,
        unit: 'mAOD',
        reference_value: refVal,
        met: null
      });
    }
  }

  const antAnyNull = evidence.some((e) => e.met === null);
  const antElevCount = evidence.filter((e) => e.met === true).length;
  const antThresh = COMPOUND_WATCH_CONSTANTS.ANTECEDENT_MIN_ELEVATED_STATIONS;
  const antObs = antAnyNull ? null : antElevCount;
  const antMet = antAnyNull ? null : (antObs >= antThresh);

  const condAnt = {
    id: 'high_antecedent_storage',
    met: antMet,
    window_h: null,
    observed_value: antObs,
    threshold_value: antThresh,
    unit: 'stations',
    threshold_source: 'ENGINE_CONSTANT_PROPOSED',
    data_source: 'EA_TELEMETRY',
    evidence
  };

  const condRain = evaluateRainfallForecastCondition({ nowMs, forecast, constants });

  const lockThresh = constants?.compound?.lock_48h_h ?? DEFAULT_LOCK_48H_H;
  const lockObs = budget ? budget.total_lock_48h : null;
  const lockMet = lockObs !== null ? (lockObs >= lockThresh) : null;

  const condExit = {
    id: 'restricted_tidal_exit',
    met: lockMet,
    window_h: 48,
    observed_value: lockObs,
    threshold_value: lockThresh,
    unit: 'h',
    threshold_source: 'TIDAL_CONSTANTS',
    data_source: 'POL45_ASTRONOMICAL_ONLY',
    evidence: []
  };

  const conditions = [condAnt, condRain, condExit];
  const metCount = conditions.filter((c) => c.met === true).length;
  const dataComplete = conditions.every((c) => c.met !== null);
  const flag = metCount === 3;
  const watchActive = condAnt.met === true && condExit.met === true;

  return {
    flag,
    met_count: metCount,
    data_complete: dataComplete,
    advisory_only: true,
    watch_active: watchActive,
    conditions,
    provenance_text: 'Inferred from moor and tide stage; advisory only, not an official Environment Agency warning.'
  };
}

// ---------------------------------------------------------------------------
// 6. Dunball Tide Lock & 72h/48h Astronomical Closure Budget (#79)
// ---------------------------------------------------------------------------

function makeDunAstroFn(hinkPred, dunTr) {
  const { fl, eb, hw } = dunTr;
  return (t) => {
    const hNow = hinkPred.predict(t);
    const hPrev = hinkPred.predict(t - STEP_15M_MS);
    const isRising = hNow >= hPrev;
    const limb = isRising ? fl : eb;
    const dMid = limb[1] + limb[2] * hinkPred.predict(t - limb[0] * 60000);
    const hHw = hinkPred.predict(t - hw[0] * 60000);
    const dHw = hw[1] + hw[2] * hHw + hw[3] * hHw * hHw;
    const wHw = Math.max(0, Math.min(1, (dMid - 3.5) / 1.0));
    return Math.max(0.5, (1 - wHw) * dMid + wHw * dHw);
  };
}

function makeCausalKsdThresholdFn(e9094Norm, nowMs, fallbackKsd) {
  const asc = e9094Norm.clean.length > 0 ? e9094Norm.clean : e9094Norm.asc;
  const fallback24h = nearestInWindow(asc, nowMs, nowMs - 24 * HOUR_MS, nowMs) ?? fallbackKsd;
  const lastMs = asc.length > 0 ? asc[asc.length - 1].ms : nowMs;
  // Anchor periodic wrap on the latest fresh reading so a poll-to-now gap isn't held flat
  // before wrapping back M2_PERIOD_MS; crossfade the 45-min seam so non-periodic shifts
  // cannot create step cliffs that slice ebb shoulders into fake micro-reclosures.
  const anchorMs = (lastMs <= nowMs && nowMs - lastMs <= 6 * HOUR_MS) ? lastMs : nowMs;
  const SEAM_BLEND_MS = 45 * 60000;

  const valueAt = (targetMs) => {
    const v = interpAscSeries(asc, targetMs, 6 * HOUR_MS);
    if (v !== null) return v;
    return nearestInWindow(asc, targetMs, nowMs - 24 * HOUR_MS, nowMs) ?? fallback24h;
  };

  return (t) => {
    if (asc.length === 0) return fallbackKsd;
    if (t <= anchorMs + M2_PERIOD_MS) {
      return valueAt(t - M2_PERIOD_MS);
    }
    const pos = (t - anchorMs) % M2_PERIOD_MS;
    const raw = valueAt((anchorMs - M2_PERIOD_MS) + pos);
    if (pos < SEAM_BLEND_MS) {
      const seamVal = valueAt(anchorMs);
      const alpha = 0.5 * (1 - Math.cos(Math.PI * (pos / SEAM_BLEND_MS)));
      return seamVal * (1 - alpha) + raw * alpha;
    }
    return raw;
  };
}

/**
 * Builds the `dunball_tide_lock` section (#79): live door status, next closure window,
 * 72h/48h astronomical closure budget (`POL45_ASTRONOMICAL_ONLY`), and 2-factor Watch.
 */
export function buildDunballTideLock({
  nowMs = Date.now(),
  series = {},
  constants = null,
  registry = STATION_REGISTRY,
  coastalNowcast = null,
  forecast = null
} = {}) {
  const seaNorm = normalizeStationSeries(series, '52163', { nowMs, registry });
  const ksdNorm = normalizeStationSeries(series, 'E9094', { nowMs, registry });

  const fallbackSea = registry?.['52163']?.fallback_stage_mAOD ?? 0.84;
  const fallbackKsd = registry?.E9094?.fallback_stage_mAOD ?? 2.62;
  const latestSea = seaNorm.desc.length > 0 ? seaNorm.desc[0].value : fallbackSea;
  const latestKsd = ksdNorm.desc.length > 0 ? ksdNorm.desc[0].value : fallbackKsd;
  const status = latestSea >= latestKsd ? 'TIDE_LOCKED' : 'DISCHARGING';

  const hinkPred = createPol45Predictor(constants, 'hink_pol45');
  if (!hinkPred || !constants?.dun_tr) {
    const compoundSetup = evaluateCompoundSetup({ nowMs, series, budget: null, constants, registry, forecast });
    return {
      asset_type: 'tidal_gate',
      asset_id: 'dunball_outfall',
      status,
      generated_at: iso(nowMs),
      next_lock: null,
      budget: null,
      compound_overtopping_setup: compoundSetup,
      coastal_weather_context: buildCoastalWeatherContext({ nowMs, forecast, constants, hwPredictFn: null }),
      constants_version: constants?.v || null
    };
  }

  const dunAstroAt = makeDunAstroFn(hinkPred, constants.dun_tr);
  const getKsdThreshold = makeCausalKsdThresholdFn(ksdNorm, nowMs, fallbackKsd);

  const now15 = Math.floor(nowMs / STEP_15M_MS) * STEP_15M_MS;
  const gridStartMs = now15 - 10 * HOUR_MS;
  const gridEndMs = now15 + 78 * HOUR_MS;
  const dunCurve = [];
  for (let t = gridStartMs; t <= gridEndMs; t += STEP_15M_MS) {
    dunCurve.push({ ms: t, value: dunAstroAt(t) });
  }

  const rawIntervals = extractTideLockIntervals(dunCurve, getKsdThreshold, 0.03, { closeAtEnd: true });
  // Coalesce sub-45-min transient reopenings: in a 12.42h semidiurnal estuary, brief
  // sensor oscillations on the ebb shoulder belong to the same physical high-tide lock.
  const MERGE_UNLOCK_GAP_MS = 45 * 60000;
  const intervals = [];
  for (const iv of rawIntervals) {
    const prev = intervals[intervals.length - 1];
    if (prev && iv.startMs - prev.endMs < MERGE_UNLOCK_GAP_MS) {
      prev.endMs = iv.endMs;
      prev.durationMin = (prev.endMs - prev.startMs) / 60000;
      if (iv.maxSea > prev.maxSea) {
        prev.maxSea = iv.maxSea;
        prev.maxSeaMs = iv.maxSeaMs;
      }
      prev.openAtEnd = iv.openAtEnd;
    } else {
      intervals.push({ ...iv });
    }
  }
  const isSummer = getSeasonalRegime(new Date(nowMs)).isSummer;
  const errTriplet = constants.dun_tr.lock_err_min?.[isSummer ? 'sum' : 'win'] || [54, 63, 63];

  // Determine next_lock with strict status consistency
  let nextStartMs = null;
  let nextEndMs = null;
  let nextPeakMs = null;
  let inProgress = false;

  if (status === 'TIDE_LOCKED') {
    inProgress = true;
    const overlap = intervals.find((iv) => iv.startMs <= nowMs && iv.endMs > nowMs);
    const nearFuture = !overlap
      ? intervals.find((iv) => iv.startMs > nowMs && iv.startMs - nowMs <= 2 * HOUR_MS)
      : null;

    // Scan observed 52163 vs E9094 backwards over last 8h for true observed lock start
    let obsStartMs = null;
    const seaClean = seaNorm.clean.length > 0 ? seaNorm.clean : seaNorm.asc;
    const ksdClean = ksdNorm.clean.length > 0 ? ksdNorm.clean : ksdNorm.asc;
    const recentSea = seaClean.filter((p) => p.ms >= nowMs - 8 * HOUR_MS && p.ms <= nowMs);
    for (let idx = recentSea.length - 1; idx >= 1; idx--) {
      const p1 = recentSea[idx];
      const p0 = recentSea[idx - 1];
      const k1 = interpAscSeries(ksdClean, p1.ms, 2 * HOUR_MS) ?? latestKsd;
      const k0 = interpAscSeries(ksdClean, p0.ms, 2 * HOUR_MS) ?? latestKsd;
      if (p1.value >= k1 && p0.value < k0) {
        const d0 = p0.value - k0;
        const d1 = p1.value - k1;
        obsStartMs = d1 - d0 > 1e-9
          ? p0.ms + Math.max(0, Math.min(1, -d0 / (d1 - d0))) * (p1.ms - p0.ms)
          : p1.ms;
        break;
      }
    }

    if (overlap) {
      nextStartMs = overlap.startMs;
      nextEndMs = overlap.endMs;
      nextPeakMs = overlap.maxSeaMs;
    } else if (nearFuture) {
      nextStartMs = obsStartMs !== null && obsStartMs < nowMs
        ? obsStartMs
        : Math.min(nearFuture.startMs, nowMs - 60000);
      nextEndMs = Math.max(nearFuture.endMs, nowMs + 15 * 60000);
      nextPeakMs = nearFuture.maxSeaMs;
    } else {
      // Synthesize active observed lock window from observed crossing + surge-shifted ebb drop
      nextStartMs = obsStartMs !== null && obsStartMs < nowMs
        ? obsStartMs
        : (recentSea.length > 0 && recentSea[0].ms < nowMs ? recentSea[0].ms : nowMs - 15 * 60000);
      const excessOffset = Math.max(0, latestSea - dunAstroAt(nowMs));
      let synthEnd = nowMs + 30 * 60000;
      let peakVal = latestSea;
      let peakAt = nowMs;
      for (let t = now15 + STEP_15M_MS; t <= nowMs + 6 * HOUR_MS; t += STEP_15M_MS) {
        const estSea = dunAstroAt(t) + excessOffset;
        if (estSea > peakVal) {
          peakVal = estSea;
          peakAt = t;
        }
        const kThresh = getKsdThreshold(t);
        if (estSea < kThresh - 0.03 && t > nowMs) {
          synthEnd = t;
          break;
        }
        synthEnd = t;
      }
      nextEndMs = Math.max(synthEnd, nowMs + 15 * 60000);
      nextPeakMs = peakAt;
    }
    if (nextStartMs >= nowMs) {
      nextStartMs = nowMs - 60000;
    }
    if (nextEndMs <= nowMs) {
      nextEndMs = nowMs + 15 * 60000;
    }
  } else {
    inProgress = false;
    // If observed doors are still open on a rising tide whose astronomical lock start
    // has already passed (before astronomical high water), keep that imminent closure
    // as next_lock rather than skipping 12h ahead to the following high tide.
    const imminentRising = intervals.find(
      (iv) => iv.startMs <= nowMs && nowMs < iv.maxSeaMs && iv.endMs > nowMs + 15 * 60000
    );
    const nextFuture = imminentRising || intervals.find((iv) => iv.startMs > nowMs && iv.startMs < nowMs + 72 * HOUR_MS);
    if (nextFuture) {
      nextStartMs = nextFuture.startMs;
      nextEndMs = nextFuture.endMs;
      nextPeakMs = nextFuture.maxSeaMs;
    }
  }

  let nextLock = null;
  if (nextStartMs !== null && nextEndMs !== null) {
    const sMs = roundSec(nextStartMs);
    const eMs = roundSec(nextEndMs);
    const durMin = Math.max(1, Math.round((eMs - sMs) / 60000));

    let basis = 'ASTRONOMICAL_ONLY';
    if (coastalNowcast?.phase === 'PEAK_DETECTED') {
      const dunTarget = coastalNowcast.targets?.find((t) => t.station_id === '52163');
      if (dunTarget?.est_peak_at) {
        const estPeakMs = Date.parse(dunTarget.est_peak_at);
        const refLockPeakMs = nextPeakMs ?? (sMs + eMs) / 2;
        if (Number.isFinite(estPeakMs) && Math.abs(estPeakMs - refLockPeakMs) <= 3 * HOUR_MS) {
          basis = 'COASTAL_NOWCAST';
        }
      }
    }

    nextLock = {
      start_at: iso(sMs),
      end_at: iso(eMs),
      duration_min: durMin,
      start_uncertainty_min: errTriplet[0],
      end_uncertainty_min: errTriplet[1],
      duration_uncertainty_min: errTriplet[2],
      basis,
      in_progress: inProgress
    };
  }

  // 72h / 48h Budget (rolling 24h days[] slices, POL45_ASTRONOMICAL_ONLY)
  const winStart = nowMs;
  const winEnd = nowMs + 72 * HOUR_MS;
  const clippedAll = [];
  for (const iv of intervals) {
    const cs = Math.max(iv.startMs, winStart);
    const ce = Math.min(iv.endMs, winEnd);
    if (ce - cs >= 60000) {
      clippedAll.push({ startMs: cs, endMs: ce });
    }
  }
  const clippedTides = clippedAll.slice(0, 16);

  const tides = clippedTides.map((c, idx) => {
    const sMs = roundSec(c.startMs);
    const eMs = roundSec(c.endMs);
    const durMin = Math.max(1, Math.round((eMs - sMs) / 60000));
    return {
      tide_index: idx,
      start_at: iso(sMs),
      end_at: iso(eMs),
      duration_min: durMin,
      astronomical_min: durMin,
      weather_added_min: 0,
      uncertainty_min: errTriplet[2]
    };
  });

  const days = [];
  for (let dIdx = 0; dIdx < 3; dIdx++) {
    const sliceStart = winStart + dIdx * 24 * HOUR_MS;
    const sliceEnd = sliceStart + 24 * HOUR_MS;
    let sliceMs = 0;
    for (const c of clippedAll) {
      const os = Math.max(c.startMs, sliceStart);
      const oe = Math.min(c.endMs, sliceEnd);
      if (oe > os) sliceMs += (oe - os);
    }
    const dayH = round(sliceMs / HOUR_MS, 2);
    const dateStr = new Date(sliceStart).toISOString().slice(0, 10);
    const label = dIdx === 0
      ? 'Today'
      : (dIdx === 1 ? 'Tomorrow' : UTC_WEEKDAYS[new Date(sliceStart).getUTCDay()]);
    days.push({
      day_index: dIdx,
      date: dateStr,
      label,
      astronomical_lock_h: dayH,
      weather_added_lock_h: 0,
      total_lock_h: dayH,
      storm_range_low_h: null,
      storm_range_high_h: null
    });
  }

  const totalLock48h = round(days[0].total_lock_h + days[1].total_lock_h, 2);
  const totalLockH = round(days[0].total_lock_h + days[1].total_lock_h + days[2].total_lock_h, 2);
  const gravityDischargeH = round(Math.max(0, 72 - totalLockH), 2);

  // Tide range trend: compare Day 0 vs Day 2 astronomical Hinkley range (max - min)
  const astroRangeForSlice = (sliceStart) => {
    let minY = Infinity;
    let maxY = -Infinity;
    for (let t = sliceStart; t <= sliceStart + 24 * HOUR_MS; t += STEP_15M_MS) {
      const y = hinkPred.predict(t);
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    return maxY - minY;
  };
  const range0 = astroRangeForSlice(winStart);
  const range2 = astroRangeForSlice(winStart + 48 * HOUR_MS);
  const deltaRange = range2 - range0;
  let tideRangeTrend;
  if (deltaRange > 0.25) tideRangeTrend = 'BUILDING_TO_SPRINGS';
  else if (deltaRange < -0.25) tideRangeTrend = 'EASING_TO_NEAPS';
  else tideRangeTrend = ((range0 + range2) / 2 >= 9.0) ? 'AT_SPRINGS' : 'AT_NEAPS';

  // Storm-tail check: active healthy coastal reference gauge (52106 or E72439) HW skew in last 13h
  const ilfaPred = createPol45Predictor(constants, 'ilfa_pol45');
  const hinkNorm = normalizeStationSeries(series, '52106', { nowMs, registry });
  const ilfaNorm = normalizeStationSeries(series, 'E72439', { nowMs, registry });

  let observedTailSkew = null;
  const tailWindowStart = nowMs - 13 * HOUR_MS;
  if (hinkNorm.health === 'OK') {
    const pts = hinkNorm.clean.filter((p) => p.ms >= tailWindowStart && p.ms <= nowMs);
    const pks = findParabolicPeaks(pts, 2.0, 8 * HOUR_MS);
    for (let idx = pks.length - 1; idx >= 0; idx--) {
      const pk = pks[idx];
      const astro = findAstroHighWater((t) => hinkPred.predict(t), pk.trueMs);
      const skew = pk.value - astro.value;
      if (Math.abs(skew) <= 1.5) {
        observedTailSkew = skew;
        break;
      }
    }
  } else if (ilfaNorm.health === 'OK' && ilfaPred) {
    const pts = ilfaNorm.clean.filter((p) => p.ms >= tailWindowStart && p.ms <= nowMs);
    const pks = findParabolicPeaks(pts, 1.5, 8 * HOUR_MS);
    for (let idx = pks.length - 1; idx >= 0; idx--) {
      const pk = pks[idx];
      const astro = findAstroHighWater((t) => ilfaPred.predict(t), pk.trueMs);
      const skew = pk.value - astro.value;
      if (Math.abs(skew) <= 1.5) {
        observedTailSkew = skew;
        break;
      }
    }
  }

  const tailSurgeThresh = constants.dun_tr.storm_tail?.surge_m ?? 0.35;
  const tailExtraH = constants.dun_tr.storm_tail?.extra_h ?? 2.5;
  const roundedObservedSkew = observedTailSkew !== null ? round(observedTailSkew, 3) : null;
  let stormTail = {
    widened: false,
    extra_uncertainty_h: 0,
    observed_skew_m: roundedObservedSkew,
    reason: null
  };

  if (observedTailSkew !== null && observedTailSkew >= tailSurgeThresh && tailExtraH > 0) {
    for (const d of days) {
      d.storm_range_low_h = d.total_lock_h;
      d.storm_range_high_h = round(Math.min(24, d.total_lock_h + tailExtraH / 3), 2);
    }
    const anyWidened = days.some((d) => d.storm_range_high_h > d.total_lock_h);
    if (anyWidened) {
      stormTail = {
        widened: true,
        extra_uncertainty_h: tailExtraH,
        observed_skew_m: roundedObservedSkew,
        reason: 'Coastal surge tail >= 0.35 m observed; closures may run longer than astronomical prediction'
      };
    } else {
      for (const d of days) {
        d.storm_range_low_h = null;
        d.storm_range_high_h = null;
      }
    }
  }

  const budget = {
    window_h: 72,
    tides,
    days,
    astronomical_lock_h: totalLockH,
    weather_added_lock_h: 0,
    total_lock_h: totalLockH,
    total_lock_48h: totalLock48h,
    gravity_discharge_h: gravityDischargeH,
    tide_range_trend: tideRangeTrend,
    data_source: 'POL45_ASTRONOMICAL_ONLY',
    attribution: 'Estimated from astronomical tides alone (UK National Tide Gauge Network, EA / NTSLF / BODC, OGL v3.0).',
    storm_tail: stormTail
  };

  const compoundSetup = evaluateCompoundSetup({ nowMs, series, budget, constants, registry, forecast });
  const coastalWeatherContext = buildCoastalWeatherContext({ nowMs, forecast, constants, hwPredictFn: dunAstroAt });

  return {
    asset_type: 'tidal_gate',
    asset_id: 'dunball_outfall',
    status,
    generated_at: iso(nowMs),
    next_lock: nextLock,
    budget,
    compound_overtopping_setup: compoundSetup,
    coastal_weather_context: coastalWeatherContext,
    constants_version: constants.v || null
  };
}

// ---------------------------------------------------------------------------
// 7. KSD Tidal Ratchet (#79 / #93 Baseline Capture)
// ---------------------------------------------------------------------------

function findAstroHighWaterPeaksInRange(predictFn, startMs, endMs, z0) {
  const step5m = 5 * 60000;
  const hwPeaks = [];
  for (let t = startMs + step5m; t <= endMs - step5m; t += step5m) {
    const y0 = predictFn(t - step5m);
    const y1 = predictFn(t);
    const y2 = predictFn(t + step5m);
    if (y1 > z0 && y1 >= y0 && y1 >= y2) {
      const denom = y0 - 2 * y1 + y2;
      let trueMs = t;
      if (denom < -1e-9) {
        const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom));
        trueMs = t + delta * step5m;
      }
      const last = hwPeaks[hwPeaks.length - 1];
      if (!last || trueMs - last >= 8 * HOUR_MS) {
        hwPeaks.push(trueMs);
      }
    }
  }
  return hwPeaks;
}

function evaluateStationRatchetCycle(norm, wStart, wEnd, ebbStart, ebbEnd, lockStart, lockEnd) {
  const ptsInCycle = norm.asc.filter((p) => p.ms >= wStart && p.ms <= wEnd);

  // Check FLATLINE first (either >= 48 readings in cycle with < 0.001 span, or majority/run >= 12 belonging to a >= 48-reading flatline)
  if (ptsInCycle.length >= DEFAULT_MIN_FLATLINE_READINGS) {
    let minV = Infinity;
    let maxV = -Infinity;
    for (const p of ptsInCycle) {
      if (p.value < minV) minV = p.value;
      if (p.value > maxV) maxV = p.value;
    }
    if (maxV - minV < 0.001) {
      return {
        station_id: norm.stationId,
        ebb_floor_mAOD: null,
        ebb_floor_at: null,
        dh_ebb_m: null,
        lock_peak_mAOD: null,
        lock_peak_at: null,
        dh_peak_m: null,
        quality: 'FLATLINE'
      };
    }
  }

  let flatCount = 0;
  for (const p of ptsInCycle) {
    if (norm.flatlineMs.has(p.ms)) flatCount++;
  }
  if (ptsInCycle.length >= 4 && flatCount >= Math.max(12, Math.ceil(ptsInCycle.length * 0.5))) {
    return {
      station_id: norm.stationId,
      ebb_floor_mAOD: null,
      ebb_floor_at: null,
      dh_ebb_m: null,
      lock_peak_mAOD: null,
      lock_peak_at: null,
      dh_peak_m: null,
      quality: 'FLATLINE'
    };
  }

  // Check GAP (< 4 readings or > 90 min gap inside cycle window)
  let hasGap = ptsInCycle.length < 4;
  if (!hasGap) {
    if (ptsInCycle[0].ms - wStart > 90 * 60000 || wEnd - ptsInCycle[ptsInCycle.length - 1].ms > 90 * 60000) {
      hasGap = true;
    } else {
      for (let k = 1; k < ptsInCycle.length; k++) {
        if (ptsInCycle[k].ms - ptsInCycle[k - 1].ms > 90 * 60000) {
          hasGap = true;
          break;
        }
      }
    }
  }

  const ebbPts = norm.clean.filter((p) => p.ms >= ebbStart && p.ms <= ebbEnd);
  let lockPts = norm.clean.filter((p) => p.ms >= lockStart && p.ms <= lockEnd);
  if (!hasGap && lockPts.length === 0 && norm.clean.length > 0) {
    const mid = (lockStart + lockEnd) / 2;
    let nearest = null;
    let bestD = Infinity;
    for (const p of norm.clean) {
      const d = Math.abs(p.ms - mid);
      if (d <= 30 * 60000 && d < bestD) {
        bestD = d;
        nearest = p;
      }
    }
    if (nearest) lockPts = [nearest];
  }
  if (hasGap || ebbPts.length === 0 || lockPts.length === 0) {
    return {
      station_id: norm.stationId,
      ebb_floor_mAOD: null,
      ebb_floor_at: null,
      dh_ebb_m: null,
      lock_peak_mAOD: null,
      lock_peak_at: null,
      dh_peak_m: null,
      quality: 'GAP'
    };
  }

  let minPt = ebbPts[0];
  for (const p of ebbPts) {
    if (p.value < minPt.value) minPt = p;
  }
  let maxPt = lockPts[0];
  for (const p of lockPts) {
    if (p.value > maxPt.value) maxPt = p;
  }

  return {
    station_id: norm.stationId,
    ebb_floor_mAOD: round(minPt.value, 3),
    ebb_floor_at: iso(minPt.ms),
    dh_ebb_m: null,
    lock_peak_mAOD: round(maxPt.value, 3),
    lock_peak_at: iso(maxPt.ms),
    dh_peak_m: null,
    quality: 'OK'
  };
}

/**
 * Builds the `ksd_tidal_ratchet` section (#79 / #93) across the last ~105 h (up to 8 M2 cycles).
 */
export function buildKsdRatchet({
  nowMs = Date.now(),
  series = {},
  constants = null,
  registry = STATION_REGISTRY
} = {}) {
  const nonDrainingTol = constants?.compound?.non_drain_m ?? 0.05;
  const minCyclesReq = COMPOUND_WATCH_CONSTANTS.RATCHET_MIN_CYCLES_REQUIRED;
  const winStartMs = nowMs - 105 * HOUR_MS;

  const seaNorm = normalizeStationSeries(series, '52163', { nowMs, registry });
  const ksdNorm = normalizeStationSeries(series, 'E9094', { nowMs, registry });
  const bradNorm = normalizeStationSeries(series, 'E9531', { nowMs, registry });

  const seaInWin = seaNorm.clean.filter((p) => p.ms >= winStartMs && p.ms <= nowMs);
  const ksdInWin = ksdNorm.clean.filter((p) => p.ms >= winStartMs && p.ms <= nowMs);

  // Extract observed closed lock intervals (and detect any un-opened in-progress lock at nowMs)
  const rawObsLocks = extractTideLockIntervals(
    seaInWin,
    (t) => interpAscSeries(ksdInWin, t, 90 * 60000),
    0.03,
    { closeAtEnd: true }
  );
  const completedObsLocks = rawObsLocks.filter((iv) => !iv.openAtEnd && iv.durationMin <= 1440);
  const rawOpenLock = rawObsLocks.find((iv) => iv.openAtEnd) || null;
  const inProgressObsLock = (rawOpenLock && (nowMs - rawOpenLock.endMs <= 2 * HOUR_MS)) ? rawOpenLock : null;

  // Compute astronomical lock intervals & HW peaks for neap / missing-lock fallback + astro_lock_min
  const hinkPred = createPol45Predictor(constants, 'hink_pol45');
  let astroHwPeaks = [];
  let astroLocks = [];

  if (hinkPred && constants?.dun_tr) {
    const dunAstroAt = makeDunAstroFn(hinkPred, constants.dun_tr);
    const fallbackKsd = registry?.E9094?.fallback_stage_mAOD ?? 2.62;
    const dunGrid = [];
    const gStart = Math.floor(winStartMs / STEP_15M_MS) * STEP_15M_MS;
    for (let t = gStart; t <= nowMs; t += STEP_15M_MS) {
      dunGrid.push({ ms: t, value: dunAstroAt(t) });
    }
    astroLocks = extractTideLockIntervals(
      dunGrid,
      (t) => interpAscSeries(ksdInWin, t, 6 * HOUR_MS) ?? nearestInWindow(ksdInWin, t, winStartMs, nowMs) ?? fallbackKsd,
      0.03
    );
    astroHwPeaks = findAstroHighWaterPeaksInRange((t) => hinkPred.predict(t), winStartMs + HOUR_MS, nowMs - 2 * HOUR_MS, constants.hink_pol45.z0);
  } else {
    // Without constants, still allow cycle anchoring if observed locks exist; no synthetic astro anchors
    astroHwPeaks = [];
  }

  // Merge observed locks and neap/missing-lock synthetic anchors
  const cycleAnchors = [];
  const usedObs = new Set();

  for (const hwMs of astroHwPeaks) {
    // Skip HW that corresponds to an in-progress observed lock (no ebb yet)
    if (inProgressObsLock && Math.abs(inProgressObsLock.maxSeaMs - hwMs) <= 5 * HOUR_MS) {
      continue;
    }
    let matchedIdx = -1;
    let bestDist = Infinity;
    for (let i = 0; i < completedObsLocks.length; i++) {
      if (usedObs.has(i)) continue;
      const obs = completedObsLocks[i];
      const obsMid = obs.maxSeaMs ?? (obs.startMs + obs.endMs) / 2;
      const dist = Math.abs(obsMid - hwMs);
      if (dist <= 5 * HOUR_MS && dist < bestDist) {
        bestDist = dist;
        matchedIdx = i;
      }
    }

    const matchAstroLock = astroLocks.find((al) => {
      const aMid = al.maxSeaMs ?? (al.startMs + al.endMs) / 2;
      return Math.abs(aMid - hwMs) <= 5 * HOUR_MS;
    });
    const astroMin = (hinkPred && constants?.dun_tr)
      ? Math.round(matchAstroLock ? matchAstroLock.durationMin : 0)
      : null;

    if (matchedIdx !== -1) {
      usedObs.add(matchedIdx);
      const obs = completedObsLocks[matchedIdx];
      cycleAnchors.push({
        startMs: obs.startMs,
        lockOpenMs: obs.endMs,
        observedLockMin: Math.max(0, Math.round(obs.durationMin)),
        astronomicalLockMin: astroMin
      });
    } else {
      const anchorMs = hwMs - 2 * HOUR_MS;
      if (anchorMs >= winStartMs && anchorMs <= nowMs - 2 * HOUR_MS) {
        cycleAnchors.push({
          startMs: anchorMs,
          lockOpenMs: null,
          observedLockMin: null,
          astronomicalLockMin: astroMin
        });
      }
    }
  }

  // Include any remaining completed observed locks that didn't match an astro HW peak (e.g. constants === null)
  for (let i = 0; i < completedObsLocks.length; i++) {
    if (usedObs.has(i)) continue;
    const obs = completedObsLocks[i];
    cycleAnchors.push({
      startMs: obs.startMs,
      lockOpenMs: obs.endMs,
      observedLockMin: Math.max(0, Math.round(obs.durationMin)),
      astronomicalLockMin: null
    });
  }

  cycleAnchors.sort((a, b) => a.startMs - b.startMs);

  // Deduplicate anchors closer than 6h
  const dedupAnchors = [];
  for (const ca of cycleAnchors) {
    const prev = dedupAnchors[dedupAnchors.length - 1];
    if (!prev || ca.startMs - prev.startMs >= 6 * HOUR_MS) {
      dedupAnchors.push(ca);
    } else if (ca.lockOpenMs !== null && prev.lockOpenMs === null) {
      dedupAnchors[dedupAnchors.length - 1] = ca;
    }
  }

  const selected = dedupAnchors.slice(-8);
  const trailingBoundMs = inProgressObsLock ? inProgressObsLock.startMs : nowMs;

  const cycles = selected.map((ca, idx) => {
    const wStart = ca.startMs;
    const wEnd = idx + 1 < selected.length ? selected[idx + 1].startMs : trailingBoundMs;
    const ebbStart = ca.lockOpenMs ?? wStart;
    const ebbEnd = wEnd;
    const lockStart = wStart;
    const lockEnd = ca.lockOpenMs ?? wEnd;

    const stKsd = evaluateStationRatchetCycle(ksdNorm, wStart, wEnd, ebbStart, ebbEnd, lockStart, lockEnd);
    const stBrad = evaluateStationRatchetCycle(bradNorm, wStart, wEnd, ebbStart, ebbEnd, lockStart, lockEnd);

    const lockCloseSec = roundSec(ca.startMs);
    let lockOpenIso = null;
    let obsLockMin = ca.observedLockMin;
    if (ca.lockOpenMs !== null) {
      const lockOpenSec = Math.max(lockCloseSec + 60000, roundSec(ca.lockOpenMs));
      lockOpenIso = iso(lockOpenSec);
      obsLockMin = Math.round((lockOpenSec - lockCloseSec) / 60000);
    }

    const astroLockMin = ca.astronomicalLockMin;
    const excessMin = (obsLockMin !== null && astroLockMin !== null)
      ? Math.round(obsLockMin - astroLockMin)
      : null;

    return {
      cycle_index: idx,
      lock_close_at: iso(lockCloseSec),
      lock_open_at: lockOpenIso,
      observed_lock_min: obsLockMin,
      astronomical_lock_min: astroLockMin,
      lock_excess_min: excessMin,
      stations: [stKsd, stBrad]
    };
  });

  // Compute dh_ebb_m and dh_peak_m across consecutive cycles
  for (let i = 1; i < cycles.length; i++) {
    for (const id of ['E9094', 'E9531']) {
      const cur = cycles[i].stations.find((s) => s.station_id === id);
      const prev = cycles[i - 1].stations.find((s) => s.station_id === id);
      if (cur && prev) {
        if (cur.ebb_floor_mAOD !== null && prev.ebb_floor_mAOD !== null) {
          cur.dh_ebb_m = round(cur.ebb_floor_mAOD - prev.ebb_floor_mAOD, 3);
        }
        if (cur.lock_peak_mAOD !== null && prev.lock_peak_mAOD !== null) {
          cur.dh_peak_m = round(cur.lock_peak_mAOD - prev.lock_peak_mAOD, 3);
        }
      }
    }
  }

  const cyclesCaptured = cycles.filter((cy) => {
    const ksd = cy.stations.find((s) => s.station_id === 'E9094');
    return ksd && ksd.quality === 'OK' && ksd.ebb_floor_mAOD !== null;
  }).length;

  const baselineStatus = cyclesCaptured >= minCyclesReq
    ? 'CAPTURED'
    : (cyclesCaptured > 0 ? 'PENDING_BACKFILL' : 'UNAVAILABLE');

  const summary = ['E9094', 'E9531'].map((id) => {
    let run = 0;
    for (let i = cycles.length - 1; i >= 0; i--) {
      const st = cycles[i].stations.find((x) => x.station_id === id);
      if (st && st.dh_ebb_m !== null && st.dh_ebb_m >= -nonDrainingTol) {
        run++;
      } else {
        break;
      }
    }
    let risingRun = 0;
    for (let i = cycles.length - 1; i >= 0; i--) {
      const st = cycles[i].stations.find((x) => x.station_id === id);
      if (st && st.dh_ebb_m !== null && st.dh_ebb_m > nonDrainingTol) {
        risingRun++;
      } else {
        break;
      }
    }
    const latestSt = cycles.length > 0 ? cycles[cycles.length - 1].stations.find((x) => x.station_id === id) : null;
    const latestDh = latestSt ? latestSt.dh_ebb_m : null;

    let trend = 'INSUFFICIENT_DATA';
    if (baselineStatus === 'CAPTURED' && latestDh !== null) {
      if (risingRun >= 2) trend = 'RATCHETING_UP';
      else if (latestDh < -nonDrainingTol) trend = 'DRAINING';
      else trend = 'HOLDING';
    }

    return {
      station_id: id,
      consecutive_non_draining_cycles: run,
      latest_dh_ebb_m: latestDh,
      trend
    };
  });

  const tA = summary[0].trend;
  const tB = summary[1].trend;
  let consensusTrend = 'INSUFFICIENT_DATA';
  if (baselineStatus === 'CAPTURED') {
    if (tA === 'INSUFFICIENT_DATA' && tB === 'INSUFFICIENT_DATA') {
      consensusTrend = 'INSUFFICIENT_DATA';
    } else if (tA !== 'INSUFFICIENT_DATA' && tA === tB) {
      consensusTrend = tA;
    } else {
      consensusTrend = 'UNCLEAR';
    }
  }

  let consensusReason;
  if (consensusTrend === 'RATCHETING_UP') {
    consensusReason = 'Both E9094 and E9531 ebb floors rose above tolerance (> 5 cm) for 2+ consecutive tidal cycles.';
  } else if (consensusTrend === 'DRAINING') {
    consensusReason = 'Both E9094 and E9531 ebb floors dropped between recent tidal closures.';
  } else if (consensusTrend === 'HOLDING') {
    consensusReason = 'Both E9094 and E9531 ebb floors held steady between recent tidal closures.';
  } else if (consensusTrend === 'UNCLEAR') {
    consensusReason = 'Dunball (E9094) and Bradney (E9531) show differing or incomplete ebb-floor readings.';
  } else {
    consensusReason = `Collected ${cyclesCaptured} of ${minCyclesReq} tidal cycles needed to assess drain emptying.`;
  }

  return {
    generated_at: iso(nowMs),
    non_draining_tolerance_m: nonDrainingTol,
    baseline_capture: {
      status: baselineStatus,
      cycles_captured: cyclesCaptured,
      min_cycles_required: minCyclesReq,
      first_cycle_at: cycles.length > 0 ? cycles[0].lock_close_at : null
    },
    consensus_trend: consensusTrend,
    consensus_reason: consensusReason,
    cycles,
    summary,
    provenance_text: 'Ebb floors are the lowest EA stage readings between lock windows (Dunball E9094, checked against Bradney E9531).'
  };
}

// ---------------------------------------------------------------------------
// 8. Top-Level Builder
// ---------------------------------------------------------------------------

/**
 * Pure top-level builder for the shared `tidal_intelligence` API block.
 *
 * @param {object} [params]
 * @param {number} [params.nowMs=Date.now()]
 * @param {Record<string, Array>} [params.series={}]
 * @param {object|null} [params.constants=null]
 * @param {object} [params.registry=STATION_REGISTRY]
 * @param {object|null} [params.forecast=null]  Met Office DataHub Spot snapshot (getForecastSnapshot)
 * @returns {object}
 */
export function buildTidalIntelligence({
  nowMs = Date.now(),
  series = {},
  constants = null,
  registry = STATION_REGISTRY,
  forecast = null
} = {}) {
  const coastal_nowcast = buildCoastalNowcast({ nowMs, series, constants, registry });
  const dunball_tide_lock = buildDunballTideLock({ nowMs, series, constants, registry, coastalNowcast: coastal_nowcast, forecast });
  const ksd_tidal_ratchet = buildKsdRatchet({ nowMs, series, constants, registry });

  return {
    schema_version: TIDAL_INTELLIGENCE_SCHEMA_VERSION,
    generated_at: iso(nowMs),
    coastal_nowcast,
    dunball_tide_lock,
    ksd_tidal_ratchet
  };
}
