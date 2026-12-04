#!/usr/bin/env node
/**
 * Offline Research Spike for Issue #77:
 * Empirical Upstream-to-Downstream River Wave & Peak Lag Analysis.
 *
 * Strictly read-only against archived SQLite telemetry (ea_somerset_archive.db,
 * telemetry.db, and optional --supplement-db for recent 28-day API captures).
 * Zero edits to src/, server.js, or production databases.
 *
 * Usage:
 *   node scripts/spike_wave_lag.js
 *   node scripts/spike_wave_lag.js --fetch-supplement=/tmp/recent_storm_supplement.db --json-out=/tmp/wave_lag_results.json
 *   node scripts/spike_wave_lag.js --supplement-db=/tmp/recent_storm_supplement.db --json-out=/tmp/wave_lag_results.json
 *
 * Governance Invariants:
 * - [RULE-CALC-01] / [RULE-SUB-01]: Purely empirical stage (mAOD), stage rise (m),
 *   rate-of-rise (m/hr), and crest travel time (hours). Zero cumecs or uncalibrated hydraulics.
 * - [RULE-HUM-01]: Evaluates true causal lead time AFTER peak confirmation delay (+1.0h),
 *   tested strictly out-of-sample against causal persistence and local-trend baselines.
 * - [RULE-SSOT-01]: Consumes STATION_REGISTRY, RAINGAUGE_REGISTRY, HYDRO_THRESHOLDS,
 *   COASTAL_GAUGE_BOUNDS, and RAINFALL_INTERVAL_BOUNDS_MM from src/js/hydro_engine.js.
 */

import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  STATION_REGISTRY,
  RAINGAUGE_REGISTRY,
  HYDRO_THRESHOLDS,
  COASTAL_GAUGE_BOUNDS,
  RAINFALL_INTERVAL_BOUNDS_MM,
} from '../src/js/hydro_engine.js';

const STEP_MS = 15 * 60 * 1000;
const HOUR_MS = 3600 * 1000;
const CONFIRM_DELAY_H = 1.0; // Causal delay (4 x 15m slots) required to confirm upstream crest turnaround
const CHRONO_SPLIT_ISO = '2026-02-10T00:00:00Z';
const CHRONO_SPLIT_MS = Date.parse(CHRONO_SPLIT_ISO);

const ARCHIVE_DB_PATH = new URL('../ea_somerset_archive.db', import.meta.url).pathname;
const TELEMETRY_DB_PATH = new URL('../telemetry.db', import.meta.url).pathname;

function parseArgs(argv) {
  const opts = { supplementDb: null, fetchSupplement: null, jsonOut: null };
  for (const arg of argv) {
    if (arg.startsWith('--supplement-db=')) opts.supplementDb = arg.slice(16);
    else if (arg.startsWith('--fetch-supplement=')) opts.fetchSupplement = arg.slice(19);
    else if (arg.startsWith('--json-out=')) opts.jsonOut = arg.slice(11);
  }
  return opts;
}

/**
 * Derive physical plausibility bounds (mAOD) from SSOT STATION_REGISTRY / HYDRO_THRESHOLDS /
 * COASTAL_GAUGE_BOUNDS to reject corrupted archive spikes (e.g. 244,514m at 52124).
 */
function buildPlausibleBounds() {
  const bounds = {
    [COASTAL_GAUGE_BOUNDS['52106'].id]: [COASTAL_GAUGE_BOUNDS['52106'].min, COASTAL_GAUGE_BOUNDS['52106'].max],
    // External EA -mAOD (datum 0) candidate station pending #90 onboarding:
    '52125': [3.0, 9.5],
  };
  for (const [id, st] of Object.entries(STATION_REGISTRY)) {
    const t = HYDRO_THRESHOLDS[id];
    const invert = Number.isFinite(st.baseline_invert_mAOD) ? st.baseline_invert_mAOD : (t?.GROUND_INVERT_MAOD ?? -2.0);
    const maxRec = Number.isFinite(t?.MAX_ON_RECORD_MAOD) ? t.MAX_ON_RECORD_MAOD : (st.alert_level_mAOD ?? invert + 5.0);
    const lo = (id === '52124' || id === '52163') ? -2.5 : Math.min(invert - 1.5, (t?.TYPICAL_LOW_MAOD ?? invert) - 1.0);
    const hi = Math.max(maxRec + 1.5, invert + 6.0);
    bounds[id] = [lo, hi];
  }
  return bounds;
}

const PLAUSIBLE_BOUNDS_MAOD = buildPlausibleBounds();

const PUMPED_OR_STORAGE_IDS = new Set(['52127', '52159', '52152', '52155']);
const MACRO_TIDAL_IDS = new Set(['52106', '52163', '52124']);

// Candidate reach pairs from Issue #77 + Milestone 10 (#90) cross-checks
const REACH_PAIRS = [
  // 1. River Parrett Spine & Tributaries
  { arm: 'Parrett', up: '52116', down: '52119', label: 'Chiselborough -> Gaw Bridge', minLagH: 1, maxLagH: 20, minRiseU: 0.25, minRiseD: 0.20 },
  { arm: 'Parrett', up: '52119', down: '52233', label: "Gaw Bridge -> Monk's Leaze Clyse", minLagH: 1, maxLagH: 28, minRiseU: 0.25, minRiseD: 0.15 },
  { arm: 'Parrett', up: '52116', down: '52233', label: "Chiselborough -> Monk's Leaze (2-hop)", minLagH: 4, maxLagH: 36, minRiseU: 0.25, minRiseD: 0.15 },
  { arm: 'Parrett', up: '52119', down: '52120', label: 'Gaw Bridge -> Huish Episcopi (Parrett/Yeo)', minLagH: -2, maxLagH: 28, minRiseU: 0.25, minRiseD: 0.20 },
  { arm: 'Parrett', up: '52120', down: '52233', label: "Huish Episcopi (Yeo) -> Monk's Leaze", minLagH: -4, maxLagH: 18, minRiseU: 0.20, minRiseD: 0.15 },
  { arm: 'Parrett', up: '52153', down: '52233', label: "Midelney (Isle) -> Monk's Leaze", minLagH: -4, maxLagH: 18, minRiseU: 0.20, minRiseD: 0.15 },
  { arm: 'Parrett', up: '52233', down: '52125', label: "Monk's Leaze -> West Sedgemoor (#90 river)", minLagH: -2, maxLagH: 18, minRiseU: 0.15, minRiseD: 0.15 },
  { arm: 'Parrett', up: '52233', down: '52158', label: "Monk's Leaze -> Baltmoor Wall (52158)", minLagH: 0, maxLagH: 36, minRiseU: 0.20, minRiseD: 0.08 },
  { arm: 'Parrett', up: '52119', down: '52158', label: 'Gaw Bridge -> Baltmoor Wall (52158)', minLagH: 0, maxLagH: 48, minRiseU: 0.30, minRiseD: 0.08 },
  { arm: 'Parrett', up: '52119', down: '52124', label: 'Gaw Bridge -> Bridgwater (Raw Tidal)', minLagH: 0, maxLagH: 36, minRiseU: 0.30, minRiseD: 0.20 },

  // 2. Sowy / KSD Relief Diversion Arm
  { arm: 'Sowy/KSD', up: '52119', down: '52234', label: "Gaw Bridge -> Monk's Leaze Down (pre-Aug29)", minLagH: 2, maxLagH: 36, minRiseU: 0.25, minRiseD: 0.15 },
  { arm: 'Sowy/KSD', up: '52233', down: '52157', label: "Monk's Leaze Up -> Beer Wall Up (Sowy)", minLagH: -2, maxLagH: 28, minRiseU: 0.20, minRiseD: 0.10 },
  { arm: 'Sowy/KSD', up: '52234', down: '52157', label: "Monk's Leaze Down -> Beer Wall Up", minLagH: -2, maxLagH: 28, minRiseU: 0.15, minRiseD: 0.10 },
  { arm: 'Sowy/KSD', up: '52157', down: 'E9531', label: 'Beer Wall Up -> Bradney (KSD)', minLagH: -2, maxLagH: 24, minRiseU: 0.12, minRiseD: 0.12 },
  { arm: 'Sowy/KSD', up: 'E9531', down: 'E9094', label: 'Bradney -> Dunball Inland KSD', minLagH: -2, maxLagH: 18, minRiseU: 0.12, minRiseD: 0.12 },

  // 3. River Tone Arm
  { arm: 'Tone', up: '52108', down: '52109', label: 'Greenham -> Bishops Hull', minLagH: 1, maxLagH: 16, minRiseU: 0.12, minRiseD: 0.15 },
  { arm: 'Tone', up: '52109', down: '52111', label: 'Bishops Hull -> Taunton Market', minLagH: -1, maxLagH: 8, minRiseU: 0.15, minRiseD: 0.10 },
  { arm: 'Tone', up: '52111', down: '52162', label: 'Taunton Market -> Bathpool Outfall', minLagH: -1, maxLagH: 8, minRiseU: 0.10, minRiseD: 0.15 },
  { arm: 'Tone', up: '52109', down: '52162', label: 'Bishops Hull -> Bathpool Outfall', minLagH: 0, maxLagH: 12, minRiseU: 0.15, minRiseD: 0.15 },
  { arm: 'Tone', up: '52162', down: '52118', label: 'Bathpool -> Hookbridge (Raw)', minLagH: 0, maxLagH: 24, minRiseU: 0.20, minRiseD: 0.20 },
  { arm: 'Tone', up: '52162', down: '52118_fluvial', label: 'Bathpool -> Hookbridge (Tide-Filtered)', minLagH: 0, maxLagH: 24, minRiseU: 0.20, minRiseD: 0.20 },
  { arm: 'Tone', up: '52109', down: '52118_fluvial', label: 'Bishops Hull -> Hookbridge (Tide-Filtered)', minLagH: 1, maxLagH: 26, minRiseU: 0.15, minRiseD: 0.20 },
  { arm: 'Tone', up: '52108', down: '52118_fluvial', label: 'Greenham -> Hookbridge (Full Tone Spine)', minLagH: 4, maxLagH: 36, minRiseU: 0.12, minRiseD: 0.20 },
  { arm: 'Tone', up: '52118_fluvial', down: '52127', label: 'Hookbridge -> Curry Moor Basin (Spillway)', minLagH: 0, maxLagH: 48, minRiseU: 0.30, minRiseD: 0.15 },
];

const RAIN_TO_GAUGE_PAIRS = [
  { arm: 'Tone Rain', rainIds: ['52100', '45168'], gaugeId: '52108', label: 'Brendon/Upper Tone Rain -> Greenham (52108)' },
  { arm: 'Tone Rain', rainIds: ['45232', '52101', '52100'], gaugeId: '52109', label: 'Blackdowns/Brendon Rain -> Bishops Hull (52109)' },
  { arm: 'Parrett Rain', rainIds: ['52148'], gaugeId: '52116', label: 'South Perrott Rain -> Chiselborough (52116)' },
  { arm: 'Parrett Rain', rainIds: ['52148'], gaugeId: '52119', label: 'South Perrott Rain -> Gaw Bridge (52119)' },
  { arm: 'Yeo Rain', rainIds: ['52103', '52149'], gaugeId: '52120', label: 'Sutton Bingham/Sherborne Rain -> Huish (52120)' },
  { arm: 'Isle Rain', rainIds: ['52129'], gaugeId: '52153', label: 'Chard Snowdon Rain -> Midelney (52153)' },
  { arm: 'KSD Rain', rainIds: ['52102', '52227'], gaugeId: 'E9531', label: 'Somerton/Gold Corner Rain -> Bradney (E9531)' },
];

function percentile(sortedArr, p) {
  if (!sortedArr.length) return null;
  const idx = (sortedArr.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedArr[lo];
  return sortedArr[lo] + (sortedArr[hi] - sortedArr[lo]) * (idx - lo);
}

function stats(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  return {
    n: s.length,
    min: s[0],
    p25: percentile(s, 0.25),
    median: percentile(s, 0.5),
    p75: percentile(s, 0.75),
    p95: percentile(s, 0.95),
    max: s[s.length - 1],
    mean,
    iqr: percentile(s, 0.75) - percentile(s, 0.25),
  };
}

function fmt(v, d = 2) {
  return v === null || v === undefined || !Number.isFinite(v) ? 'n/a' : v.toFixed(d);
}

/**
 * Load, datum-normalize, despike, and de-flatline all station series across DBs.
 */
function loadCleanStageSeries(supplementDbPath) {
  const measureToStation = new Map();
  for (const [id, st] of Object.entries(STATION_REGISTRY)) {
    const datum = Number.isFinite(st.datum_offset_mAOD) ? st.datum_offset_mAOD : 0;
    const ids = [st.measure_id, ...(st.alt_measure_ids || [])].filter(Boolean);
    for (const m of ids) {
      measureToStation.set(m, { stationId: id, datum });
    }
    // Also match prefix without trailing unit for archive CSV compatibility
    if (st.measure_id) {
      measureToStation.set(st.measure_id.replace(/-m(AOD|ASD)?$/, ''), { stationId: id, datum });
    }
  }
  const hinkleyMeasure = COASTAL_GAUGE_BOUNDS['52106'].measure_id;
  measureToStation.set(hinkleyMeasure, { stationId: '52106', datum: 0 });
  measureToStation.set(hinkleyMeasure.replace(/-m(AOD|ASD)?$/, ''), { stationId: '52106', datum: 0 });
  // External EA -mAOD (datum 0) candidate station pending #90 onboarding:
  measureToStation.set('52125-level-stage-i-15_min-mAOD', { stationId: '52125', datum: 0 });

  const rawSeries = new Map();
  for (const id of Object.keys(PLAUSIBLE_BOUNDS_MAOD)) {
    rawSeries.set(id, new Map());
  }

  if (supplementDbPath && !fs.existsSync(supplementDbPath)) {
    throw new Error(`--supplement-db path not found: ${supplementDbPath}`);
  }

  const dbPaths = [ARCHIVE_DB_PATH, TELEMETRY_DB_PATH];
  if (supplementDbPath) dbPaths.push(supplementDbPath);

  const loadedDbs = [];
  const hygieneStats = new Map();
  for (const id of rawSeries.keys()) {
    hygieneStats.set(id, { outOfBounds: 0, spikes: 0, flatlineSlots: 0, kept: 0 });
  }

  for (const dbPath of dbPaths) {
    if (!fs.existsSync(dbPath)) continue;
    const db = new Database(dbPath, { readonly: true });
    try {
      const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='historical_telemetry'").get();
      if (!hasTable) continue;
      loadedDbs.push(path.basename(dbPath));
      const rows = db.prepare('SELECT measure_id, date_time, value FROM historical_telemetry').all();
      for (const r of rows) {
        let info = measureToStation.get(r.measure_id);
        if (!info && typeof r.measure_id === 'string') {
          info = measureToStation.get(r.measure_id.replace(/-m(AOD|ASD)?$/, ''));
        }
        if (!info || !Number.isFinite(r.value)) continue;
        const ms = Date.parse(r.date_time);
        if (!Number.isFinite(ms)) continue;
        const slot = Math.round(ms / STEP_MS) * STEP_MS;
        const mAOD = r.value + info.datum;
        const [lo, hi] = PLAUSIBLE_BOUNDS_MAOD[info.stationId] || [-10, 90];
        if (mAOD < lo || mAOD > hi) {
          hygieneStats.get(info.stationId).outOfBounds++;
          continue;
        }
        rawSeries.get(info.stationId).set(slot, mAOD);
      }
    } finally {
      db.close();
    }
  }

  // Pass 2: Despike isolated 1-slot jumps & mask frozen sensor flatlines (>= 96 identical consecutive slots = 24h)
  const cleanSeries = new Map();
  for (const [id, map] of rawSeries) {
    const slots = Array.from(map.keys()).sort((a, b) => a - b);
    const maxStepJump = MACRO_TIDAL_IDS.has(id) ? 2.5 : 0.75;
    const despiked = new Map();

    for (let i = 0; i < slots.length; i++) {
      const t = slots[i];
      const v = map.get(t);
      const prev = map.get(t - STEP_MS);
      const next = map.get(t + STEP_MS);
      if (prev !== undefined && next !== undefined) {
        if (Math.abs(v - prev) > maxStepJump && Math.abs(v - next) > maxStepJump && Math.abs(next - prev) < 0.25) {
          hygieneStats.get(id).spikes++;
          continue;
        }
      }
      despiked.set(t, v);
    }

    // Flatline detector: mask runs of >= 96 consecutive bit-identical slots (24h of exact 0.0m variance, e.g. frozen 52234 = 6.729)
    // Preserves genuine summer drought baseflow where stream depth fluctuates +-1mm every few hours.
    const dSlots = Array.from(despiked.keys()).sort((a, b) => a - b);
    const flatMask = new Set();
    let runStart = 0;
    for (let i = 1; i <= dSlots.length; i++) {
      const contiguous = i < dSlots.length &&
        (dSlots[i] - dSlots[i - 1] === STEP_MS) &&
        despiked.get(dSlots[i]) === despiked.get(dSlots[runStart]);
      if (!contiguous) {
        const runLen = i - runStart;
        if (runLen >= 96) {
          for (let k = runStart; k < i; k++) flatMask.add(dSlots[k]);
        }
        runStart = i;
      }
    }

    const finalMap = new Map();
    for (const [t, v] of despiked) {
      if (flatMask.has(t)) {
        hygieneStats.get(id).flatlineSlots++;
      } else {
        finalMap.set(t, v);
        hygieneStats.get(id).kept++;
      }
    }
    cleanSeries.set(id, finalMap);
  }

  // Pass 3: Construct tide-filtered fluvial series for 52118 (Hookbridge):
  // Spring high waters >= 4.5m at Bridgwater (52124) push a tidal backwater bore up to Hookbridge peaking +0.5h..+2.75h
  // after Bridgwater HW and draining over ~6h when river stage < 6.10m AOD. Masking [t_HW - 0.25h, t_HW + 4h] when 52118 < 6.10m
  // prevents semidiurnal spring tides from masquerading as Tone fluvial crests or corrupting rising-limb XCorr.
  const hw52124 = findTidalHighWaters(cleanSeries.get('52124'));
  const m52118Fluv = new Map();
  for (const [t, v] of cleanSeries.get('52118')) {
    if (v < 6.10 && isNearTidalHW(t, hw52124, 0.25, 4.0)) continue;
    m52118Fluv.set(t, v);
  }
  cleanSeries.set('52118_fluvial', m52118Fluv);

  return { cleanSeries, hygieneStats, loadedDbs };
}

function loadRainfallSeries(supplementDbPath) {
  const measureToId = new Map();
  for (const [id, rg] of Object.entries(RAINGAUGE_REGISTRY)) {
    measureToId.set(rg.measure_id, id);
  }
  const series = new Map();
  for (const id of Object.keys(RAINGAUGE_REGISTRY)) series.set(id, new Map());

  const minRainMm = RAINFALL_INTERVAL_BOUNDS_MM.min_mm;
  const maxRainMm = Math.min(50, RAINFALL_INTERVAL_BOUNDS_MM.max_mm); // Cap single 15m tip spike at 50mm (< SSOT 100mm ceiling)
  const dbPaths = [TELEMETRY_DB_PATH];
  if (supplementDbPath && fs.existsSync(supplementDbPath)) dbPaths.push(supplementDbPath);

  for (const dbPath of dbPaths) {
    if (!fs.existsSync(dbPath)) continue;
    const db = new Database(dbPath, { readonly: true });
    try {
      const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='historical_rainfall'").get();
      if (!hasTable) continue;
      const rows = db.prepare('SELECT measure_id, date_time, rainfall_mm FROM historical_rainfall').all();
      for (const r of rows) {
        const id = measureToId.get(r.measure_id);
        if (!id || !Number.isFinite(r.rainfall_mm) || r.rainfall_mm < minRainMm || r.rainfall_mm > maxRainMm) continue;
        const ms = Date.parse(r.date_time);
        if (!Number.isFinite(ms)) continue;
        series.get(id).set(Math.round(ms / STEP_MS) * STEP_MS, r.rainfall_mm);
      }
    } finally {
      db.close();
    }
  }
  return series;
}

/**
 * Opt-in helper (--fetch-supplement=<dbPath>) to pull the last 14 days of 15-min EA API
 * telemetry into a separate scratch SQLite DB so any developer can reproduce the full storm window.
 */
async function fetchSupplementDb(outDbPath, days = 14) {
  const endDate = new Date().toISOString().slice(0, 10);
  const startDate = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  const measures = new Set([COASTAL_GAUGE_BOUNDS['52106'].measure_id, '52125-level-stage-i-15_min-mAOD']);
  for (const st of Object.values(STATION_REGISTRY)) {
    if (st.measure_id) measures.add(st.measure_id);
  }
  const db = new Database(outDbPath);
  try {
    db.pragma('journal_mode = WAL');
    db.exec(`
      CREATE TABLE IF NOT EXISTS historical_telemetry (
        measure_id TEXT NOT NULL,
        date_time TEXT NOT NULL,
        value REAL NOT NULL,
        PRIMARY KEY (measure_id, date_time)
      );
    `);
    const insert = db.prepare('INSERT OR REPLACE INTO historical_telemetry (measure_id, date_time, value) VALUES (?, ?, ?)');
    console.log(`Fetching EA Flood Monitoring API ${startDate}..${endDate} into ${outDbPath} (${measures.size} measures)...`);
    for (const mId of measures) {
      const url = `https://environment.data.gov.uk/flood-monitoring/id/measures/${encodeURIComponent(mId)}/readings?startdate=${startDate}&enddate=${endDate}&_limit=3000`;
      const res = await fetch(url);
      if (!res.ok) { console.warn(`  ${mId}: HTTP ${res.status}`); continue; }
      const data = await res.json();
      const items = data.items || [];
      db.transaction((rows) => {
        for (const r of rows) {
          if (typeof r.dateTime === 'string' && Number.isFinite(r.value)) insert.run(mId, r.dateTime, r.value);
        }
      })(items);
      console.log(`  ${mId}: ${items.length} readings`);
    }
  } finally {
    db.close();
  }
}

/**
 * 3-point parabolic sub-15-minute peak refinement around discrete peak slot t0.
 */
function refineParabolicPeak(slotMap, t0) {
  const ym1 = slotMap.get(t0 - STEP_MS);
  const y0 = slotMap.get(t0);
  const yp1 = slotMap.get(t0 + STEP_MS);
  if (ym1 === undefined || y0 === undefined || yp1 === undefined) {
    return { peakMs: t0, peakStage: y0 };
  }
  const denom = ym1 - 2 * y0 + yp1;
  if (denom >= -1e-9) {
    return { peakMs: t0, peakStage: y0 };
  }
  const deltaSlots = Math.max(-0.5, Math.min(0.5, 0.5 * (ym1 - yp1) / denom));
  const peakStage = y0 - 0.25 * (ym1 - yp1) * deltaSlots;
  return { peakMs: t0 + deltaSlots * STEP_MS, peakStage };
}

/**
 * Find tidal High Waters on 52124 (West Quay Bridgwater) to diagnose estuarine tidal contamination.
 */
function findTidalHighWaters(bridgwaterMap) {
  const slots = Array.from(bridgwaterMap.keys()).sort((a, b) => a - b);
  const hwSlots = [];
  for (const t of slots) {
    const v = bridgwaterMap.get(t);
    if (v < 4.5) continue;
    let isMax = true;
    for (let k = -12; k <= 12; k++) { // +-3h
      if (k === 0) continue;
      const nv = bridgwaterMap.get(t + k * STEP_MS);
      if (nv !== undefined && (nv > v || (nv === v && k < 0))) {
        isMax = false;
        break;
      }
    }
    if (isMax) hwSlots.push(t);
  }
  return hwSlots;
}

/**
 * Returns true if timestamp `ms` occurs within [-tolBeforeH, +tolAfterH] AFTER a Bridgwater tidal High Water `t_HW`
 * (i.e. `t_HW` lies in `[ms - tolAfterH, ms + tolBeforeH]`).
 */
function isNearTidalHW(ms, sortedHwSlots, tolBeforeH = 0.5, tolAfterH = 2.75) {
  const lo = ms - tolAfterH * HOUR_MS;
  const hi = ms + tolBeforeH * HOUR_MS;
  let l = 0, r = sortedHwSlots.length - 1;
  while (l <= r) {
    const m = (l + r) >> 1;
    if (sortedHwSlots[m] < lo) l = m + 1;
    else if (sortedHwSlots[m] > hi) r = m - 1;
    else return true;
  }
  return false;
}

/**
 * Detect distinct hydrograph crests on a station series with strict completeness checks.
 */
function detectCrests(slotMap, stationId, { minRiseM = 0.20, minSeparationH = 15, tidalHwSlots = null, bathpoolMap = null } = {}) {
  const slots = Array.from(slotMap.keys()).sort((a, b) => a - b);
  if (slots.length < 40) return [];

  // Use a 6h (25-slot) smoother for pumped drains/polders to suppress 60-90m pump sawtooths (#92),
  // and a 1.25h (5-slot) smoother for open fluvial channels.
  const smoothHalf = PUMPED_OR_STORAGE_IDS.has(stationId) ? 12 : 2;
  const smoothed = new Map();
  for (const t of slots) {
    let wSum = 0, vSum = 0, cnt = 0;
    for (let k = -smoothHalf; k <= smoothHalf; k++) {
      const v = slotMap.get(t + k * STEP_MS);
      if (v !== undefined) {
        const w = (smoothHalf + 1) - Math.abs(k);
        vSum += w * v;
        wSum += w;
        cnt++;
      }
    }
    if (cnt >= smoothHalf + 1) smoothed.set(t, vSum / wSum);
  }

  const localWinSlots = 20; // +-5h local peak window
  const candidates = [];

  for (const t of slots) {
    const sv = smoothed.get(t);
    if (sv === undefined) continue;

    // Require >= 90% slot completeness across [t - 12h, t + 6h] so gaps never fake peaks
    let present = 0;
    for (let k = -48; k <= 24; k++) {
      if (slotMap.has(t + k * STEP_MS)) present++;
    }
    if (present < Math.ceil(73 * 0.9)) continue;

    let isMax = true;
    for (let k = -localWinSlots; k <= localWinSlots; k++) {
      if (k === 0) continue;
      const nv = smoothed.get(t + k * STEP_MS);
      if (nv !== undefined && (nv > sv || (nv === sv && k < 0))) {
        isMax = false;
        break;
      }
    }
    if (!isMax) continue;

    // Pre-event baseline minimum in [t - 30h, t - 1h]
    let minBefore = Infinity;
    for (let k = -120; k <= -4; k++) {
      const bv = slotMap.get(t + k * STEP_MS);
      if (bv !== undefined && bv < minBefore) minBefore = bv;
    }
    if (!Number.isFinite(minBefore)) continue;

    // Snap to raw peak within +-1.25h (or +-3h for pumped polder)
    const snapHalf = PUMPED_OR_STORAGE_IDS.has(stationId) ? 12 : 5;
    let rawBestT = t;
    let rawBestV = slotMap.get(t);
    for (let k = -snapHalf; k <= snapHalf; k++) {
      const rv = slotMap.get(t + k * STEP_MS);
      if (rv !== undefined && rv > rawBestV) {
        rawBestV = rv;
        rawBestT = t + k * STEP_MS;
      }
    }

    // Require true turnaround after rawBestT: stage must drop by >= min(0.05m, 0.12 * rise) within +8h
    // (excludes monotonic plateaus / end-of-series truncations)
    const rise = rawBestV - minBefore;
    if (rise < minRiseM) continue;

    let minAfter = Infinity;
    for (let k = 1; k <= 32; k++) {
      const av = slotMap.get(rawBestT + k * STEP_MS);
      if (av !== undefined && av < minAfter) minAfter = av;
    }
    if (!Number.isFinite(minAfter) || (rawBestV - minAfter) < Math.min(0.05, 0.12 * rise)) continue;

    // Optional tidal filter for 52118_fluvial
    if (stationId === '52118_fluvial' && tidalHwSlots && rawBestV < 5.95) {
      if (isNearTidalHW(rawBestT, tidalHwSlots, 0.5, 2.75)) {
        // Check if Bathpool (52162) actually had a fluvial pulse in the preceding 16h
        let bpMin = Infinity, bpMax = -Infinity;
        if (bathpoolMap) {
          for (let k = -64; k <= 0; k++) {
            const bv = bathpoolMap.get(rawBestT + k * STEP_MS);
            if (bv !== undefined) {
              if (bv < bpMin) bpMin = bv;
              if (bv > bpMax) bpMax = bv;
            }
          }
        }
        if (!Number.isFinite(bpMax - bpMin) || (bpMax - bpMin) < 0.20) {
          continue; // Pure spring-tide backwater spike at Hookbridge
        }
      }
    }

    const refined = refineParabolicPeak(slotMap, rawBestT);
    candidates.push({
      slotMs: rawBestT,
      peakMs: refined.peakMs,
      peakIso: new Date(refined.peakMs).toISOString(),
      peakStage: refined.peakStage,
      baseStage: minBefore,
      riseM: refined.peakStage - minBefore,
    });
  }

  // Non-maximum suppression with trough-separation check:
  // Two peaks closer than minSeparationH are merged UNLESS a deep trough (>= 40% of smaller rise) separates them.
  candidates.sort((a, b) => b.peakStage - a.peakStage);
  const kept = [];
  const sepMs = minSeparationH * HOUR_MS;

  for (const c of candidates) {
    let conflict = false;
    for (const k of kept) {
      const dt = Math.abs(k.peakMs - c.peakMs);
      if (dt < 6 * HOUR_MS) {
        conflict = true;
        break;
      }
      if (dt < sepMs) {
        // Check if there is a genuine deep inter-storm recession between them
        const t1 = Math.min(k.slotMs, c.slotMs);
        const t2 = Math.max(k.slotMs, c.slotMs);
        let trough = Infinity;
        for (let t = t1 + STEP_MS; t < t2; t += STEP_MS) {
          const v = slotMap.get(t);
          if (v !== undefined && v < trough) trough = v;
        }
        const smallerPeak = Math.min(k.peakStage, c.peakStage);
        const minReqDrop = Math.max(0.12, 0.40 * Math.min(k.riseM, c.riseM));
        if (!Number.isFinite(trough) || (smallerPeak - trough) < minReqDrop) {
          conflict = true;
          break;
        }
      }
    }
    if (!conflict) kept.push(c);
  }

  kept.sort((a, b) => a.peakMs - b.peakMs);
  return kept;
}

/**
 * Match upstream crests to downstream crests without double-pulse hijacking:
 * If a SECOND upstream crest occurs at t_u2 < t_u1 + maxLagH, cap the search window
 * before the second downstream wave arrives (t_u2 + expectedMinLag), or pick the first
 * prominent downstream local peak before recession!
 */
function matchReachEvents(upCrests, upMap, downMap, pair, wetBaseThreshold, tidalHwSlots) {
  const downId = pair.down;
  const downSmoothHalf = PUMPED_OR_STORAGE_IDS.has(downId) ? 12 : 2;
  const matched = [];

  for (let idx = 0; idx < upCrests.length; idx++) {
    const uc = upCrests[idx];
    const nextUc = upCrests[idx + 1] || null;

    const searchStart = uc.slotMs + Math.round(pair.minLagH * 4) * STEP_MS;
    let searchEnd = uc.slotMs + Math.round(pair.maxLagH * 4) * STEP_MS;
    // Guard against matching Pulse 1 upstream to Pulse 2 downstream in back-to-back storms:
    if (nextUc && nextUc.slotMs < searchEnd) {
      // Allow downstream crest up to nextUc.slotMs + max(2h, minLagH + 2h), capped at searchEnd
      const capMs = nextUc.slotMs + Math.max(2, pair.minLagH + 3) * HOUR_MS;
      if (capMs < searchEnd && capMs > searchStart + 2 * HOUR_MS) {
        searchEnd = Math.round(capMs / STEP_MS) * STEP_MS;
      }
    }

    // Completeness check on downstream across [uc.slotMs - 6h, searchEnd]
    // Note: 52118_fluvial intentionally masks ~30% of slots during spring-tide bores <6.10m, so allow 60% there vs 90% standard.
    const totalExpected = Math.round((searchEnd - (uc.slotMs - 6 * HOUR_MS)) / STEP_MS) + 1;
    let present = 0;
    for (let t = uc.slotMs - 6 * HOUR_MS; t <= searchEnd; t += STEP_MS) {
      if (downMap.has(t)) present++;
    }
    const reqRatio = downId === '52118_fluvial' ? 0.60 : 0.90;
    if (present < Math.ceil(totalExpected * reqRatio)) continue;

    // Pre-event downstream baseline in [uc.slotMs - 12h, uc.slotMs + max(0, minLagH)]
    let dBase = Infinity;
    const baseEnd = uc.slotMs + Math.max(0, pair.minLagH) * HOUR_MS;
    for (let t = uc.slotMs - 12 * HOUR_MS; t <= baseEnd; t += STEP_MS) {
      const v = downMap.get(t);
      if (v !== undefined && v < dBase) dBase = v;
    }
    if (!Number.isFinite(dBase)) continue;

    // Find smoothed local maxima in [searchStart, searchEnd]
    const localPeaks = [];
    for (let t = searchStart; t <= searchEnd; t += STEP_MS) {
      if (downId === '52118_fluvial' && tidalHwSlots) {
        const rv = downMap.get(t);
        if (rv !== undefined && rv < 5.95 && isNearTidalHW(t, tidalHwSlots, 0.5, 2.75)) continue;
      }
      // Compute local smoothed value
      const smoothAt = (slot) => {
        let ws = 0, vs = 0, c = 0;
        for (let k = -downSmoothHalf; k <= downSmoothHalf; k++) {
          const val = downMap.get(slot + k * STEP_MS);
          if (val !== undefined) {
            const w = (downSmoothHalf + 1) - Math.abs(k);
            vs += w * val; ws += w; c++;
          }
        }
        return c >= downSmoothHalf + 1 ? vs / ws : undefined;
      };
      const sv = smoothAt(t);
      if (sv === undefined) continue;
      let isLocalMax = true;
      for (let k = -8; k <= 8; k++) { // +-2h local peak
        if (k === 0) continue;
        const nv = smoothAt(t + k * STEP_MS);
        if (nv !== undefined && (nv > sv || (nv === sv && k < 0))) {
          isLocalMax = false;
          break;
        }
      }
      if (!isLocalMax) continue;

      // Snap to raw peak within +-1h
      let rawT = t, rawV = downMap.get(t);
      if (rawV === undefined) continue;
      for (let k = -4; k <= 4; k++) {
        const rv = downMap.get(t + k * STEP_MS);
        if (rv !== undefined && rv > rawV) { rawV = rv; rawT = t + k * STEP_MS; }
      }
      if (rawV - dBase >= pair.minRiseD) {
        localPeaks.push({ rawT, rawV });
      }
    }

    if (!localPeaks.length) continue;
    // Pick highest local peak in the bounded search window
    localPeaks.sort((a, b) => b.rawV - a.rawV);
    const best = localPeaks[0];
    const refinedD = refineParabolicPeak(downMap, best.rawT);

    // Causal values at t_detect = uc.slotMs + CONFIRM_DELAY_H
    const tDetectSlot = uc.slotMs + Math.round(CONFIRM_DELAY_H * 4) * STEP_MS;
    const downAtDetect = downMap.get(tDetectSlot);
    const down2hBeforeDetect = downMap.get(tDetectSlot - 8 * STEP_MS);
    const downRateAtDetect = (downAtDetect !== undefined && down2hBeforeDetect !== undefined)
      ? (downAtDetect - down2hBeforeDetect) / 2.0
      : 0;

    const lagH = (refinedD.peakMs - uc.peakMs) / HOUR_MS;
    const actionableLeadH = lagH - CONFIRM_DELAY_H;
    const wetAntecedent = uc.baseStage >= wetBaseThreshold;
    const tidalContaminated = tidalHwSlots ? isNearTidalHW(refinedD.peakMs, tidalHwSlots, 0.5, 2.5) : false;

    matched.push({
      upPeakIso: uc.peakIso,
      upPeakMs: uc.peakMs,
      upBase: uc.baseStage,
      upPeak: uc.peakStage,
      upRise: uc.riseM,
      downPeakIso: new Date(refinedD.peakMs).toISOString(),
      downPeakMs: refinedD.peakMs,
      downBase: dBase,
      downPeak: refinedD.peakStage,
      downRise: refinedD.peakStage - dBase,
      downAtDetect,
      downRateAtDetect,
      upMapRef: upMap,
      upSlotMs: uc.slotMs,
      lagH,
      actionableLeadH,
      wetAntecedent,
      tidalContaminated,
    });
  }
  return matched;
}

/**
 * Compute rising-limb (positive 1h delta, or 6h delta for pumped polders) cross-correlation R(tau),
 * stratified by all-year, wet antecedent, and dry antecedent.
 */
function computeStratifiedXCorr(upId, upMap, downId, downMap, wetThreshold, maxLagH) {
  const upWin = PUMPED_OR_STORAGE_IDS.has(upId) ? 24 : 4;
  const downWin = PUMPED_OR_STORAGE_IDS.has(downId) ? 24 : 4;

  const upRiseAll = new Map();
  const upRiseWet = new Map();
  const upRiseDry = new Map();
  const downRise = new Map();

  for (const [t, v] of upMap) {
    const prev = upMap.get(t - upWin * STEP_MS);
    const base24 = upMap.get(t - 96 * STEP_MS);
    if (prev !== undefined) {
      const d = Math.max(0, v - prev);
      upRiseAll.set(t, d);
      if (base24 !== undefined) {
        if (base24 >= wetThreshold) upRiseWet.set(t, d);
        else upRiseDry.set(t, d);
      }
    }
  }
  for (const [t, v] of downMap) {
    const prev = downMap.get(t - downWin * STEP_MS);
    if (prev !== undefined) downRise.set(t, Math.max(0, v - prev));
  }

  const scan = (uMap) => {
    const uSlots = Array.from(uMap.keys());
    let bestLagH = null, bestR = -Infinity, bestN = 0;
    for (let s = -8; s <= Math.round(maxLagH * 4); s++) {
      const lagMs = s * STEP_MS;
      let n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
      for (let i = 0; i < uSlots.length; i++) {
        const t = uSlots[i];
        const y = downRise.get(t + lagMs);
        if (y === undefined) continue;
        const x = uMap.get(t);
        n++; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y;
      }
      if (n < 300) continue;
      const cov = sxy - (sx * sy) / n;
      const vx = sxx - (sx * sx) / n;
      const vy = syy - (sy * sy) / n;
      if (vx <= 1e-10 || vy <= 1e-10) continue;
      const r = cov / Math.sqrt(vx * vy);
      if (r > bestR) { bestR = r; bestLagH = s * 0.25; bestN = n; }
    }
    return { bestLagH, bestR, bestN };
  };

  return {
    all: scan(upRiseAll),
    wet: scan(upRiseWet),
    dry: scan(upRiseDry),
  };
}

function linearFit(xs, ys) {
  const n = xs.length;
  if (n < 3) return null;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (let i = 0; i < n; i++) {
    sx += xs[i]; sy += ys[i]; sxx += xs[i] * xs[i]; sxy += xs[i] * ys[i];
  }
  const denom = n * sxx - sx * sx;
  if (Math.abs(denom) < 1e-12) return null;
  const slope = (n * sxy - sx * sy) / denom;
  const intercept = (sy - slope * sx) / n;
  return { slope, intercept };
}

/**
 * Zero-intercept OLS through the origin: y = slope * x.
 * Ensures delta_x = 0 yields 0 adjustment (prevents winter intercept bias on calm summer tides).
 */
function linearFitZeroIntercept(xs, ys) {
  let sxx = 0, sxy = 0;
  for (let i = 0; i < xs.length; i++) {
    sxx += xs[i] * xs[i];
    sxy += xs[i] * ys[i];
  }
  if (sxx < 1e-12) return null;
  return { slope: sxy / sxx, intercept: 0 };
}

/**
 * Evaluate out-of-sample crest timing & height prediction at causal detection instant t_detect = t_up_peak + 1h.
 * Uses strict chronological split (Train < 2026-02-10, Test >= 2026-02-10) where train >= 4 & test >= 3;
 * otherwise falls back to chronological 60/40 split (labeled explicitly).
 * Computes wet/dry antecedent P65 threshold strictly on pre-split training data (zero future leakage).
 */
function evaluateOutOfSample(matched, upMap) {
  const valid = matched.filter(m => m.downAtDetect !== undefined);
  if (valid.length < 7) return null;

  let train = valid.filter(m => m.upPeakMs < CHRONO_SPLIT_MS);
  let test = valid.filter(m => m.upPeakMs >= CHRONO_SPLIT_MS);
  let splitMode = 'Date(2026-02-10)';

  if (train.length < 4 || test.length < 3) {
    const k = Math.max(4, Math.floor(valid.length * 0.6));
    train = valid.slice(0, k);
    test = valid.slice(k);
    splitMode = 'Chrono(60/40)';
  }
  if (train.length < 4 || test.length < 3) return null;

  // Train-only antecedent wetness threshold (P65 of upstream stage strictly prior to split cutoff)
  const splitCutoffMs = splitMode === 'Date(2026-02-10)' ? CHRONO_SPLIT_MS : test[0].upPeakMs;
  const trainBaseVals = [];
  for (const [t, v] of upMap) {
    if (t < splitCutoffMs) trainBaseVals.push(v);
  }
  trainBaseVals.sort((a, b) => a - b);
  const trainWetThr = trainBaseVals.length ? percentile(trainBaseVals, 0.65) : Infinity;
  const isWetTrainOnly = (ev) => ev.upBase >= trainWetThr;

  // Stratify lag median by Wet vs Dry if train has >= 3 in bucket, else overall train median
  const trainAllLag = stats(train.map(m => m.lagH)).median;
  const trainWetLags = train.filter(isWetTrainOnly).map(m => m.lagH);
  const trainDryLags = train.filter(m => !isWetTrainOnly(m)).map(m => m.lagH);
  const medLagWet = trainWetLags.length >= 3 ? stats(trainWetLags).median : trainAllLag;
  const medLagDry = trainDryLags.length >= 3 ? stats(trainDryLags).median : trainAllLag;

  // Fit Model A: Direct peak transfer h_D = a + b * h_U
  const fitPeak = linearFit(train.map(m => m.upPeak), train.map(m => m.downPeak));
  // Fit Model B: Causal Remaining-Wave Transfer at t_detect = t_up_peak + 1.0h:
  // Unarrived wave height still in transit = max(0, h_U(t_peak) - h_U(t_detect - medLag))
  const computeInTransitRise = (ev, lagEstH) => {
    const tDetect = ev.upSlotMs + Math.round(CONFIRM_DELAY_H * 4) * STEP_MS;
    const tDeparted = tDetect - Math.round(Math.max(0, lagEstH) * 4) * STEP_MS;
    let uDep = ev.upMapRef.get(tDeparted);
    if (uDep === undefined) {
      for (let k = -4; k <= 4; k++) {
        const v = ev.upMapRef.get(tDeparted + k * STEP_MS);
        if (v !== undefined) { uDep = v; break; }
      }
    }
    return uDep !== undefined ? Math.max(0, ev.upPeak - uDep) : ev.upRise;
  };

  const trainRemX = train.map(ev => computeInTransitRise(ev, isWetTrainOnly(ev) ? medLagWet : medLagDry));
  const trainRemY = train.map(ev => Math.max(0, ev.downPeak - ev.downAtDetect));
  const rawFitRemWave = linearFit(trainRemX, trainRemY);
  // Enforce physical monotonicity (beta >= 0): if spillway/headlock clamping yields a negative OLS slope,
  // clamp slope to 0 (mean positive remaining rise) and expose rawRemSlope as a regime-nonlinearity diagnostic.
  const trainRemMeanY = trainRemY.reduce((a, b) => a + b, 0) / trainRemY.length;
  const fitRemWave = rawFitRemWave && rawFitRemWave.slope >= 0
    ? rawFitRemWave
    : { slope: 0, intercept: trainRemMeanY };

  const lagErrorsUnstrat = [];
  const lagErrorsStrat = [];
  const errPersist = [];
  const errTrend = [];
  const errPeakModel = [];
  const errRemWaveModel = [];

  for (const ev of test) {
    const predLagStrat = isWetTrainOnly(ev) ? medLagWet : medLagDry;
    lagErrorsUnstrat.push(Math.abs(ev.lagH - trainAllLag));
    lagErrorsStrat.push(Math.abs(ev.lagH - predLagStrat));

    const remLeadH = Math.max(0, predLagStrat - CONFIRM_DELAY_H);
    const pPersist = ev.downAtDetect;
    const pTrend = ev.downAtDetect + 0.5 * Math.max(0, ev.downRateAtDetect) * remLeadH;
    const pPeak = fitPeak ? (fitPeak.intercept + fitPeak.slope * ev.upPeak) : pPersist;
    const inTransit = computeInTransitRise(ev, predLagStrat);
    const predRemAdd = fitRemWave ? Math.max(0, fitRemWave.intercept + fitRemWave.slope * inTransit) : 0;
    const pRemWave = ev.downAtDetect + (remLeadH > 0 ? predRemAdd : 0);

    errPersist.push(Math.abs(ev.downPeak - pPersist));
    errTrend.push(Math.abs(ev.downPeak - pTrend));
    errPeakModel.push(Math.abs(ev.downPeak - pPeak));
    errRemWaveModel.push(Math.abs(ev.downPeak - pRemWave));
  }

  const mae = arr => arr.reduce((a, b) => a + b, 0) / arr.length;
  const persistMae = mae(errPersist);
  const trendMae = mae(errTrend);
  const peakMae = mae(errPeakModel);
  const riseMae = mae(errRemWaveModel); // Causal RemWaveTransfer MAE (no test-set oracle selection)

  return {
    splitMode,
    nTrain: train.length,
    nTest: test.length,
    lagMaeUnstratH: mae(lagErrorsUnstrat),
    lagMaeStratH: mae(lagErrorsStrat),
    persistMaeM: persistMae,
    trendMaeM: trendMae,
    peakModelMaeM: peakMae,
    riseModelMaeM: riseMae,
    skillVsPersistPct: persistMae > 1e-6 ? ((persistMae - riseMae) / persistMae) * 100 : 0,
    skillVsTrendPct: trendMae > 1e-6 ? ((trendMae - riseMae) / trendMae) * 100 : 0,
    peakSlope: fitPeak?.slope ?? null,
    riseSlope: fitRemWave?.slope ?? null,
    rawRiseSlope: rawFitRemWave?.slope ?? null,
  };
}

/**
 * Failure Mode Diagnostics & Inland Drain Tide-Lock Cross-Check (#25).
 */
function runFailureModeDiagnostics(cleanSeries, tidalHwSlots) {
  const out = {};

  // A. Tidal contamination on 52124 (Bridgwater) and 52118 (Hookbridge raw)
  const raw52118Crests = detectCrests(cleanSeries.get('52118'), '52118', { minRiseM: 0.25, minSeparationH: 10 });
  const tidal52118 = raw52118Crests.filter(c => c.peakStage < 5.95 && isNearTidalHW(c.peakMs, tidalHwSlots, 0.5, 2.75));
  out.hookbridgeTidal = {
    rawCrestsTotal: raw52118Crests.length,
    springTideCrestsBelow595: tidal52118.length,
    pctTidalFalseCrests: raw52118Crests.length ? (100 * tidal52118.length / raw52118Crests.length) : 0,
  };

  // B. Hookbridge (52118) -> Curry Moor (52127) piecewise threshold nonlinearity (SSOT crest & alert levels)
  const hookCrestMaod = STATION_REGISTRY['52118'].crest_elevation_mAOD;
  const hookAlertMaod = STATION_REGISTRY['52118'].alert_level_mAOD;
  const m52118 = cleanSeries.get('52118');
  const m52127 = cleanSeries.get('52127');
  const belowPairs = [], abovePairs = [];
  for (const [t, hRiver] of m52118) {
    const mNow = m52127.get(t);
    const mNext6h = m52127.get(t + 24 * STEP_MS); // 6h moor change
    if (mNow === undefined || mNext6h === undefined) continue;
    const moorRateCmHr = ((mNext6h - mNow) / 6.0) * 100;
    if (hRiver >= hookCrestMaod) abovePairs.push({ hRiver, moorRateCmHr });
    else if (hRiver < hookAlertMaod) belowPairs.push({ hRiver, moorRateCmHr });
  }
  out.hookbridgeSpillwayRegime = {
    alertMaod: hookAlertMaod,
    crestMaod: hookCrestMaod,
    belowAlertSlots: belowPairs.length,
    belowAlertMeanMoorRateCmHr: belowPairs.length ? belowPairs.reduce((a, x) => a + x.moorRateCmHr, 0) / belowPairs.length : null,
    aboveCrestSlots: abovePairs.length,
    aboveCrestMeanMoorRateCmHr: abovePairs.length ? abovePairs.reduce((a, x) => a + x.moorRateCmHr, 0) / abovePairs.length : null,
    aboveCrestMaxMoorRateCmHr: abovePairs.length ? abovePairs.reduce((mx, x) => Math.max(mx, x.moorRateCmHr), -Infinity) : null,
  };

  // C. Monk's Leaze (52233) -> Beer Wall (52157) Sowy diversion regime (SSOT diversion_trigger_mAOD)
  const sowyTriggerMaod = STATION_REGISTRY['52233'].diversion_trigger_mAOD;
  const sowyClosedCeilingMaod = sowyTriggerMaod - 0.20; // 20cm deadband below clyse opening trigger
  const m52233 = cleanSeries.get('52233');
  const m52157 = cleanSeries.get('52157');
  const closedSowy = [], openSowy = [];
  for (const [t, hUp] of m52233) {
    const sNow = m52157.get(t);
    const sNext6h = m52157.get(t + 24 * STEP_MS);
    if (sNow === undefined || sNext6h === undefined) continue;
    const sowyRise6hM = sNext6h - sNow;
    if (hUp >= sowyTriggerMaod) openSowy.push({ head: hUp - sNow, sowyRise6hM });
    else if (hUp < sowyClosedCeilingMaod) closedSowy.push({ head: hUp - sNow, sowyRise6hM });
  }
  out.monksLeazeRegime = {
    closedCeilingMaod: sowyClosedCeilingMaod,
    triggerMaod: sowyTriggerMaod,
    belowClosedSlots: closedSowy.length,
    belowClosedP95Rise6hM: stats(closedSowy.map(x => x.sowyRise6hM))?.p95 ?? null,
    aboveTriggerSlots: openSowy.length,
    aboveTriggerP95Rise6hM: stats(openSowy.map(x => x.sowyRise6hM))?.p95 ?? null,
  };

  // D. Huish Episcopi (52120 Yeo -> 52152 Longload Drain) SSOT pump cut-off
  const huishCutoffMaod = HYDRO_THRESHOLDS['52120'].RIVER_CUTOFF_MAOD;
  const m52120 = cleanSeries.get('52120');
  const m52152 = cleanSeries.get('52152');
  let belowCutoffDrainMax = -Infinity, aboveCutoffDrainMax = -Infinity, aboveCutoffSlots = 0;
  for (const [t, hYeo] of m52120) {
    const hDrain = m52152.get(t);
    if (hDrain === undefined) continue;
    if (hYeo >= huishCutoffMaod) {
      aboveCutoffSlots++;
      if (hDrain > aboveCutoffDrainMax) aboveCutoffDrainMax = hDrain;
    } else if (hDrain > belowCutoffDrainMax) {
      belowCutoffDrainMax = hDrain;
    }
  }
  out.huishPumpCutoff = {
    cutoffMaod: huishCutoffMaod,
    aboveCutoffSlots,
    belowCutoffMaxDrainMaod: Number.isFinite(belowCutoffDrainMax) ? belowCutoffDrainMax : null,
    aboveCutoffMaxDrainMaod: Number.isFinite(aboveCutoffDrainMax) ? aboveCutoffDrainMax : null,
  };

  // E. Optional #25 Cross-Check: Inland KSD @ Dunball (E9094) rise during tide-lock windows (H_52163 >= H_E9094)
  // Does upstream Bradney (E9531) stage/rate beat the #25 H_E9094(t - 12.5h) prior-tidal-cycle baseline at t_open?
  const m52163 = cleanSeries.get('52163');
  const mE9094 = cleanSeries.get('E9094');
  const mE9531 = cleanSeries.get('E9531');
  const slots63 = Array.from(m52163.keys()).sort((a, b) => a - b);

  const locks = [];
  let inLock = false, lockStart = null;
  for (let i = 1; i < slots63.length; i++) {
    const t = slots63[i];
    if (t - slots63[i - 1] !== STEP_MS) { inLock = false; continue; }
    const hSea = m52163.get(t);
    const hKsd = mE9094.get(t);
    if (hKsd === undefined) { inLock = false; continue; }
    const locked = hSea >= hKsd;
    if (locked && !inLock) {
      inLock = true;
      lockStart = t;
    } else if (!locked && inLock) {
      inLock = false;
      const durH = (t - lockStart) / HOUR_MS;
      if (durH >= 2.0 && durH <= 8.5) {
        const hClose = mE9094.get(lockStart);
        const hOpen = hKsd;
        const hPrevCycle = mE9094.get(t - 50 * STEP_MS); // t - 12.5h (#25 baseline)
        const bradClose = mE9531.get(lockStart);
        const bradPrevCycle = mE9531.get(lockStart - 50 * STEP_MS);
        if (hClose !== undefined && hPrevCycle !== undefined && bradClose !== undefined && bradPrevCycle !== undefined) {
          locks.push({
            tCloseMs: lockStart,
            durH,
            hClose,
            hOpen,
            lockRiseM: hOpen - hClose,
            hPrevCycle,
            bradDelta12h: bradClose - bradPrevCycle,
            headBradToDunball: bradClose - hClose,
          });
        }
      }
    }
  }

  // Chronological split on winter/elevated tide locks where Bradney is active
  const trainLocks = locks.filter(l => l.tCloseMs < CHRONO_SPLIT_MS);
  const testLocks = locks.filter(l => l.tCloseMs >= CHRONO_SPLIT_MS);
  // Zero-intercept fit: (hOpen - hPrevCycle) = beta * bradDelta12h (zero bias when inflow is steady)
  const fitLock = linearFitZeroIntercept(
    trainLocks.map(l => l.bradDelta12h),
    trainLocks.map(l => l.hOpen - l.hPrevCycle)
  );
  const testRapid = testLocks.filter(l => Math.abs(l.bradDelta12h) >= 0.15);
  const evalSet = (arr) => {
    if (!arr.length || !fitLock) return null;
    let eFreeze = 0, ePrev12 = 0, eBrad = 0;
    for (const l of arr) {
      eFreeze += Math.abs(l.hOpen - l.hClose);
      ePrev12 += Math.abs(l.hOpen - l.hPrevCycle);
      const pred = l.hPrevCycle + fitLock.intercept + fitLock.slope * l.bradDelta12h;
      eBrad += Math.abs(l.hOpen - pred);
    }
    return {
      n: arr.length,
      freezeMaeCm: (eFreeze / arr.length) * 100,
      prevCycleMaeCm: (ePrev12 / arr.length) * 100,
      bradneyWaveMaeCm: (eBrad / arr.length) * 100,
    };
  };

  out.ksdTideLockCrossCheck = {
    totalLocks: locks.length,
    slopeOnBradney12hChange: fitLock?.slope ?? null,
    allTestLocks: evalSet(testLocks),
    rapidChangingInflowTestLocks: evalSet(testRapid),
  };

  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.fetchSupplement) {
    await fetchSupplementDb(opts.fetchSupplement);
    if (!opts.supplementDb) opts.supplementDb = opts.fetchSupplement;
  }

  const { cleanSeries, hygieneStats, loadedDbs } = loadCleanStageSeries(opts.supplementDb);
  if (!loadedDbs.length) {
    console.error('ERROR: No SQLite telemetry databases found (checked ea_somerset_archive.db, telemetry.db). Run with --fetch-supplement=<path> or populate telemetry.db.');
    process.exit(1);
  }
  const rainSeries = loadRainfallSeries(opts.supplementDb);
  const tidalHwSlots = findTidalHighWaters(cleanSeries.get('52124'));

  // Full-period P65 baseflow threshold for descriptive Wet/Dry stratification (Section 2 & 4);
  // Section 3 (evaluateOutOfSample) recomputes P65 strictly on pre-split training data.
  const wetThresholds = new Map();
  for (const [id, map] of cleanSeries) {
    const vals = Array.from(map.values()).sort((a, b) => a - b);
    wetThresholds.set(id, vals.length ? percentile(vals, 0.65) : 0);
  }

  console.log('====================================================================================================================');
  console.log('ISSUE #77 RESEARCH SPIKE: EMPIRICAL UPSTREAM-TO-DOWNSTREAM RIVER WAVE & PEAK LAG');
  console.log(`Loaded DBs (read-only): ${loadedDbs.join(' + ')}`);
  console.log('====================================================================================================================\n');

  console.log('1. DATA HYGIENE & COVERAGE AUDIT (Outliers, Spikes & Frozen-Sensor Flatlines Masked):');
  for (const [id, h] of hygieneStats) {
    const map = cleanSeries.get(id);
    if (!map || !map.size) continue;
    const slots = Array.from(map.keys()).sort((a, b) => a - b);
    const label = STATION_REGISTRY[id]?.name || `Extra Station ${id}`;
    if (h.outOfBounds > 0 || h.spikes > 0 || h.flatlineSlots > 0 || ['52108','52109','52116','52119','52233','52234','52158','52118','52125'].includes(id)) {
      console.log(
        `  ${id.padEnd(6)} ${label.slice(0, 38).padEnd(39)} kept=${String(h.kept).padStart(5)} ` +
        `(${new Date(slots[0]).toISOString().slice(0,10)}..${new Date(slots[slots.length-1]).toISOString().slice(0,10)}) ` +
        `drop:[bounds=${h.outOfBounds}, spikes=${h.spikes}, flatline=${h.flatlineSlots}] wetP65=${fmt(wetThresholds.get(id),2)}m`
      );
    }
  }

  // Detect crests per upstream station
  const crestsCache = new Map();
  const getCrestsFor = (id, minRiseM) => {
    const key = `${id}|${minRiseM}`;
    if (!crestsCache.has(key)) {
      crestsCache.set(key, detectCrests(cleanSeries.get(id), id, {
        minRiseM,
        minSeparationH: 15,
        tidalHwSlots,
        bathpoolMap: cleanSeries.get('52162'),
      }));
    }
    return crestsCache.get(key);
  };

  console.log('\n2. EMPIRICAL CREST-TO-CREST TRAVEL TIME & RISING-LIMB XCORR (Stratified by Antecedent Baseflow):');
  console.log(
    'Reach'.padEnd(46),
    'N',
    'MedLag',
    'P25-P75',
    'P95',
    'ActLead',
    '| WetMed(n)',
    'DryMed(n)',
    '| XCorrAll(r)',
    'Wet/DryXC'
  );
  console.log('-'.repeat(132));

  const resultsByReach = [];

  for (const pair of REACH_PAIRS) {
    const upMap = cleanSeries.get(pair.up);
    const downMap = cleanSeries.get(pair.down);
    if (!upMap?.size || !downMap?.size) continue;

    const upCrests = getCrestsFor(pair.up, pair.minRiseU);
    const wetThr = wetThresholds.get(pair.up);
    const matched = matchReachEvents(upCrests, upMap, downMap, pair, wetThr, tidalHwSlots);

    const sAll = stats(matched.map(m => m.lagH));
    const sWet = stats(matched.filter(m => m.wetAntecedent).map(m => m.lagH));
    const sDry = stats(matched.filter(m => !m.wetAntecedent).map(m => m.lagH));
    const xc = computeStratifiedXCorr(pair.up, upMap, pair.down, downMap, wetThr, pair.maxLagH);
    const oos = evaluateOutOfSample(matched, upMap);

    const actLeadStr = sAll ? `${fmt(sAll.median - CONFIRM_DELAY_H, 1)}h` : 'n/a';
    console.log(
      `${pair.arm}: ${pair.label}`.slice(0, 45).padEnd(46),
      String(matched.length).padStart(2),
      (sAll ? `${fmt(sAll.median, 2)}h` : 'n/a').padStart(7),
      (sAll ? `${fmt(sAll.p25, 1)}-${fmt(sAll.p75, 1)}h` : 'n/a').padStart(10),
      (sAll ? `${fmt(sAll.p95, 1)}h` : 'n/a').padStart(6),
      actLeadStr.padStart(7),
      '|',
      (sWet ? `${fmt(sWet.median, 2)}h(${sWet.n})` : 'n/a').padStart(10),
      (sDry ? `${fmt(sDry.median, 2)}h(${sDry.n})` : 'n/a').padStart(10),
      '|',
      `${fmt(xc.all.bestLagH, 1)}h(${fmt(xc.all.bestR, 2)})`.padStart(12),
      `${fmt(xc.wet.bestLagH, 1)}/${fmt(xc.dry.bestLagH, 1)}h`.padStart(10)
    );

    resultsByReach.push({ pair, upCrestsCount: upCrests.length, matched, sAll, sWet, sDry, xc, oos });
  }

  console.log('\n3. OUT-OF-SAMPLE CAUSAL FORECAST EVALUATION (Evaluated at t_detect = t_up_peak + 1.0h):');
  console.log(
    'Reach'.padEnd(44),
    'Split',
    'Tr/Te',
    'LagMAE',
    'StratMAE',
    '| PersistMAE',
    'TrendMAE',
    'PeakTrMAE',
    'RemWaveMAE',
    'SkillVsPers',
    'SkillVsTrnd'
  );
  console.log('-'.repeat(136));

  for (const r of resultsByReach) {
    const { pair, oos, matched } = r;
    if (!oos) {
      console.log(`${pair.arm}: ${pair.label}`.slice(0, 43).padEnd(44), `insufficient matched events (n=${matched.length})`);
      continue;
    }
    console.log(
      `${pair.arm}: ${pair.label}`.slice(0, 43).padEnd(44),
      oos.splitMode.padEnd(16),
      `${oos.nTrain}/${oos.nTest}`.padStart(6),
      `${fmt(oos.lagMaeUnstratH, 2)}h`.padStart(7),
      `${fmt(oos.lagMaeStratH, 2)}h`.padStart(8),
      '|',
      `${fmt(oos.persistMaeM * 100, 1)}cm`.padStart(10),
      `${fmt(oos.trendMaeM * 100, 1)}cm`.padStart(9),
      `${fmt(oos.peakModelMaeM * 100, 1)}cm`.padStart(10),
      `${fmt(oos.riseModelMaeM * 100, 1)}cm`.padStart(10),
      `${fmt(oos.skillVsPersistPct, 1)}%`.padStart(11),
      `${fmt(oos.skillVsTrendPct, 1)}%`.padStart(11)
    );
  }

  console.log('\n4. RECENT RAINSTORM WAVE-TRACKING WALKTHROUGH (2026-11-27 .. 2026-12-04):');
  const recentCutMs = Date.parse('2026-11-27T00:00:00Z');
  for (const r of resultsByReach) {
    const recent = r.matched.filter(m => m.upPeakMs >= recentCutMs);
    if (!recent.length) continue;
    console.log(`  [${r.pair.arm}] ${r.pair.label}:`);
    for (const ev of recent) {
      console.log(
        `    Up ${ev.upPeakIso.slice(5,16)} (${fmt(ev.upPeak,2)}mAOD, +${fmt(ev.upRise,2)}m, ${ev.wetAntecedent ? 'WET' : 'DRY'}) ` +
        `-> Down ${ev.downPeakIso.slice(5,16)} (${fmt(ev.downPeak,2)}mAOD, +${fmt(ev.downRise,2)}m) ` +
        `| crestLag=${fmt(ev.lagH,2)}h (actionable=${fmt(ev.actionableLeadH,2)}h)`
      );
    }
  }

  console.log('\n5. UPLAND TIPPING-BUCKET RAINFALL -> HEADWATER RIVER RISE LAG (2026-10-31 .. 2026-12-04):');
  for (const rp of RAIN_TO_GAUGE_PAIRS) {
    const gMap = cleanSeries.get(rp.gaugeId);
    if (!gMap?.size) continue;
    // Average 1h rainfall across zone gauges vs 1h positive stage rise
    const allSlots = new Set();
    for (const id of rp.rainIds) {
      for (const s of rainSeries.get(id)?.keys() || []) allSlots.add(s);
    }
    const rain1h = new Map();
    for (const t of allSlots) {
      let sum = 0, cnt = 0;
      for (const id of rp.rainIds) {
        let hSum = 0, hCnt = 0;
        for (let k = -3; k <= 0; k++) {
          const v = rainSeries.get(id)?.get(t + k * STEP_MS);
          if (v !== undefined) { hSum += v; hCnt++; }
        }
        if (hCnt === 4) { sum += hSum; cnt++; }
      }
      if (cnt > 0) rain1h.set(t, sum / cnt);
    }
    const gRise1h = new Map();
    for (const [t, v] of gMap) {
      const prev = gMap.get(t - 4 * STEP_MS);
      if (prev !== undefined) gRise1h.set(t, Math.max(0, v - prev));
    }
    let bestLag = null, bestR = -Infinity, bestN = 0;
    const rSlots = Array.from(rain1h.keys());
    for (let s = 2; s <= 96; s++) {
      const lagMs = s * STEP_MS;
      let n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
      for (const t of rSlots) {
        const y = gRise1h.get(t + lagMs);
        if (y === undefined) continue;
        const x = rain1h.get(t);
        n++; sx += x; sy += y; sxx += x*x; syy += y*y; sxy += x*y;
      }
      if (n < 300) continue;
      const cov = sxy - (sx*sy)/n, vx = sxx - (sx*sx)/n, vy = syy - (sy*sy)/n;
      if (vx <= 1e-10 || vy <= 1e-10) continue;
      const r = cov / Math.sqrt(vx * vy);
      if (r > bestR) { bestR = r; bestLag = s * 0.25; bestN = n; }
    }
    console.log(`  ${rp.label.padEnd(56)} peakCorrLag=${fmt(bestLag,2)}h  r=${fmt(bestR,3)}  n=${bestN}`);
  }

  console.log('\n6. FAILURE MODE & REGIME BREAKDOWN DIAGNOSTICS:');
  const diag = runFailureModeDiagnostics(cleanSeries, tidalHwSlots);
  console.log('  A) Estuarine Spring-Tide Contamination at Hookbridge (52118):', JSON.stringify(diag.hookbridgeTidal));
  console.log(`  B) Hookbridge Spillway Piecewise Threshold (${STATION_REGISTRY['52118'].crest_elevation_mAOD}m AOD -> 52127 Curry Moor):`, JSON.stringify(diag.hookbridgeSpillwayRegime));
  console.log(`  C) Monk's Leaze Clyse Sluice Trigger (${STATION_REGISTRY['52233'].diversion_trigger_mAOD}m AOD -> 52157 Beer Wall Sowy):`, JSON.stringify(diag.monksLeazeRegime));
  console.log(`  D) Huish Episcopi ${HYDRO_THRESHOLDS['52120'].RIVER_CUTOFF_MAOD}m AOD Pump Cut-Off (-> 52152 Longload Drain):`, JSON.stringify(diag.huishPumpCutoff));
  console.log('  E) #25 Cross-Check — Dunball KSD (E9094) Tide-Lock Rise vs Bradney (E9531):', JSON.stringify(diag.ksdTideLockCrossCheck));

  if (opts.jsonOut) {
    const summaryJson = {
      generatedAt: new Date().toISOString(),
      reaches: resultsByReach.map(r => ({
        arm: r.pair.arm,
        label: r.pair.label,
        up: r.pair.up,
        down: r.pair.down,
        upCrestsCount: r.upCrestsCount,
        matchedCount: r.matched.length,
        lagAll: r.sAll,
        lagWet: r.sWet,
        lagDry: r.sDry,
        xcorr: r.xc,
        oos: r.oos,
      })),
      diagnostics: diag,
    };
    fs.writeFileSync(opts.jsonOut, JSON.stringify(summaryJson, null, 2));
    console.log(`\nWrote JSON summary to ${opts.jsonOut}`);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
