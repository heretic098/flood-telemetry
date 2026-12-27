/**
 * Stage Rate-of-Change, OLS Slope, Sawtooth Waveform & Bounded Runway Trajectory Engine
 */

import {
  STATION_REGISTRY,
  ASSET_DEFINITIONS,
  HYDRO_THRESHOLDS,
  CANONICAL_PUMP_THRESHOLDS,
  getSeasonalRegime,
  extractStationStage,
  extractStationLocalStage,
  getStationReadingsFromMeasures,
  evaluateSensorIntegrity,
  evaluateStationFreshness
} from "./registry.js";

/**
 * Strict physical search windows and guardrails for rate-of-change calculations [RULE-SUB-01, RULE-HUM-01]
 * - 15m window: [10m, 25m] lookback, min 5m elapsed
 * - 1h window:  [45m, 75m] lookback, min 30m elapsed
 * - 3h window:  [150m, 210m] lookback, min 120m elapsed
 */
export const RATE_TOLERANCE_WINDOWS = Object.freeze({
  window_15m: Object.freeze({
    targetMs: 15 * 60 * 1000,
    minMs: 10 * 60 * 1000,
    maxMs: 25 * 60 * 1000,
    minElapsedMs: 5 * 60 * 1000
  }),
  window_1h: Object.freeze({
    targetMs: 60 * 60 * 1000,
    minMs: 45 * 60 * 1000,
    maxMs: 75 * 60 * 1000,
    minElapsedMs: 30 * 60 * 1000
  }),
  window_3h: Object.freeze({
    targetMs: 180 * 60 * 1000,
    minMs: 150 * 60 * 1000,
    maxMs: 210 * 60 * 1000,
    minElapsedMs: 120 * 60 * 1000
  })
});

/**
 * Extracts numeric value and millisecond timestamp from a reading object or primitive.
 * @param {any} item
 * @returns {{ value: number, dateTime: string|null, ms: number|null }|null}
 */
export function extractReadingMeta(item) {
  if (item === null || item === undefined) return null;
  const rawVal = (typeof item === 'object' && item !== null) ? item.value : item;
  if (rawVal === null || rawVal === undefined || isNaN(rawVal)) return null;
  const numVal = Number(rawVal);
  if (!Number.isFinite(numVal)) return null;

  const dt = (typeof item === 'object' && item?.dateTime) ? item.dateTime : null;
  let ms = null;
  if (dt) {
    const parsed = typeof dt === 'number' ? dt : Date.parse(dt);
    if (!isNaN(parsed)) ms = parsed;
  }

  return {
    value: numVal,
    dateTime: dt,
    ms
  };
}

function findBestWindowRef(valid, startIdx, endIdx, targetMs, win) {
  let best = null;
  let minDiff = Infinity;
  for (let k = startIdx; k < endIdx; k++) {
    const elapsedMs = targetMs - valid[k].meta.ms;
    if (elapsedMs < win.minMs) break; // valid is sorted ascending; elapsedMs decreases monotonically
    if (elapsedMs <= win.maxMs) {
      const diff = Math.abs(elapsedMs - win.targetMs);
      if (diff < minDiff) {
        minDiff = diff;
        best = { ref: valid[k].meta, elapsedMs };
      }
    }
  }
  return best;
}

function buildWindowRates(targetVal, best15, best1h, best3h) {
  const { window_15m, window_1h, window_3h } = RATE_TOLERANCE_WINDOWS;
  let delta_15m_m = null;
  let rate_15m_m_per_hr = null;
  if (best15 && best15.elapsedMs >= window_15m.minElapsedMs) {
    delta_15m_m = Number((targetVal - best15.ref.value).toFixed(3));
    rate_15m_m_per_hr = Number((delta_15m_m / (best15.elapsedMs / 3600000)).toFixed(3));
  }
  const rate_1h_m_per_hr = (best1h && best1h.elapsedMs >= window_1h.minElapsedMs)
    ? Number(((targetVal - best1h.ref.value) / (best1h.elapsedMs / 3600000)).toFixed(3))
    : null;
  const rate_3h_m_per_hr = (best3h && best3h.elapsedMs >= window_3h.minElapsedMs)
    ? Number(((targetVal - best3h.ref.value) / (best3h.elapsedMs / 3600000)).toFixed(3))
    : null;
  return { delta_15m_m, rate_15m_m_per_hr, rate_1h_m_per_hr, rate_3h_m_per_hr };
}

/**
 * Computes exact gap-safe stage rates for a single target reading relative to historical readings.
 * Returns null for any scale where no valid reference reading exists within the physical tolerance window [RULE-SUB-01].
 * 
 * @param {Array} readings - Array of readings (defaults to index 0 as target)
 * @param {number} [targetIndex=0] - Index of reading to compute rates for
 * @returns {{ delta_15m_m: number|null, rate_15m_m_per_hr: number|null, rate_1h_m_per_hr: number|null, rate_3h_m_per_hr: number|null }}
 */
export function computeStageRates(readings, targetIndex = 0) {
  if (!Array.isArray(readings) || readings.length === 0 || targetIndex < 0 || targetIndex >= readings.length) {
    return { delta_15m_m: null, rate_15m_m_per_hr: null, rate_1h_m_per_hr: null, rate_3h_m_per_hr: null };
  }

  const target = extractReadingMeta(readings[targetIndex]);
  if (!target || target.ms === null) {
    return { delta_15m_m: null, rate_15m_m_per_hr: null, rate_1h_m_per_hr: null, rate_3h_m_per_hr: null };
  }

  const { window_15m, window_1h, window_3h } = RATE_TOLERANCE_WINDOWS;
  let best15 = null;
  let minDiff15 = Infinity;
  let best1h = null;
  let minDiff1h = Infinity;
  let best3h = null;
  let minDiff3h = Infinity;

  for (let i = 0; i < readings.length; i++) {
    if (i === targetIndex) continue;
    const ref = extractReadingMeta(readings[i]);
    if (!ref || ref.ms === null) continue;

    // Strictly backward in time
    const elapsedMs = target.ms - ref.ms;
    if (elapsedMs <= 0) continue;

    if (elapsedMs >= window_15m.minMs && elapsedMs <= window_15m.maxMs) {
      const diff = Math.abs(elapsedMs - window_15m.targetMs);
      if (diff < minDiff15) {
        minDiff15 = diff;
        best15 = { ref, elapsedMs };
      }
    }
    if (elapsedMs >= window_1h.minMs && elapsedMs <= window_1h.maxMs) {
      const diff = Math.abs(elapsedMs - window_1h.targetMs);
      if (diff < minDiff1h) {
        minDiff1h = diff;
        best1h = { ref, elapsedMs };
      }
    }
    if (elapsedMs >= window_3h.minMs && elapsedMs <= window_3h.maxMs) {
      const diff = Math.abs(elapsedMs - window_3h.targetMs);
      if (diff < minDiff3h) {
        minDiff3h = diff;
        best3h = { ref, elapsedMs };
      }
    }
  }

  return buildWindowRates(target.value, best15, best1h, best3h);
}

/**
 * Computes stage rates across a batch of readings in strictly O(N) linear time using monotonic pointers.
 * Suitable for high-volume backfills (up to 10,000 readings) without blocking the Node.js event loop.
 * 
 * @param {Array} readings - Array of reading items
 * @returns {Array<object>} Array of items decorated with rate fields
 */
export function computeBatchStageRates(readings) {
  if (!Array.isArray(readings) || readings.length === 0) {
    return [];
  }

  const len = readings.length;
  const items = new Array(len);
  const valid = [];
  for (let i = 0; i < len; i++) {
    const r = readings[i];
    const meta = extractReadingMeta(r);
    const entry = { original: r, originalIndex: i, meta };
    items[i] = entry;
    if (meta && meta.ms !== null) valid.push(entry);
  }

  valid.sort((a, b) => a.meta.ms - b.meta.ms);

  const { window_15m, window_1h, window_3h } = RATE_TOLERANCE_WINDOWS;
  let p15 = 0;
  let p1h = 0;
  let p3h = 0;
  const emptyRates = { delta_15m_m: null, rate_15m_m_per_hr: null, rate_1h_m_per_hr: null, rate_3h_m_per_hr: null };
  const ratesByIndex = new Array(len).fill(emptyRates);

  for (let i = 0; i < valid.length; i++) {
    const target = valid[i].meta;
    while (p15 < i && (target.ms - valid[p15].meta.ms) > window_15m.maxMs) p15++;
    while (p1h < i && (target.ms - valid[p1h].meta.ms) > window_1h.maxMs) p1h++;
    while (p3h < i && (target.ms - valid[p3h].meta.ms) > window_3h.maxMs) p3h++;

    const best15 = findBestWindowRef(valid, p15, i, target.ms, window_15m);
    const best1h = findBestWindowRef(valid, p1h, i, target.ms, window_1h);
    const best3h = findBestWindowRef(valid, p3h, i, target.ms, window_3h);
    ratesByIndex[valid[i].originalIndex] = buildWindowRates(target.value, best15, best1h, best3h);
  }

  const out = new Array(len);
  for (let i = 0; i < len; i++) {
    const orig = items[i].original;
    const rates = ratesByIndex[i];
    out[i] = (typeof orig === 'object' && orig !== null)
      ? { ...orig, ...rates }
      : { value: orig, ...rates };
  }
  return out;
}

/**
 * Calculates rate of change in stage over 3 hours (dh/dt in m/h)
 * Preserved for backward compatibility, delegates to computeStageRates.
 * 
 * @param {Array} readings 
 * @returns {number} rate in m/h rounded to 3 decimal places
 */
export function computeRateOfChange3h(readings) {
  const rates = computeStageRates(readings, 0);
  return rates.rate_3h_m_per_hr ?? 0;
}

/**
 * Stations governed by pumped drain/moor sawtooth cycles (6h OLS cycle-matched trajectory).
 * Open fluvial gauges use 1h / 3h windows.
 */
export const PUMPED_TRAJECTORY_STATION_IDS = Object.freeze(['52127', '52159', '52152', '52155']);

const PUMPED_TRAJECTORY_SET = new Set(PUMPED_TRAJECTORY_STATION_IDS);

export const TRAJECTORY_ENGINE_CONSTANTS = Object.freeze({
  PUMPED_WINDOW_HOURS: 6,
  PUMPED_MIN_READINGS: 12,
  PUMPED_MIN_SPAN_HOURS: 4.5,
  PUMPED_RATE_RISE_DEADBAND_CM_HR: 0.5,
  PUMPED_RATE_FALL_DEADBAND_CM_HR: -0.2,
  PUMPED_INFLECTION_ACCEL_CM_HR: 0.5,
  PUMPED_INFLECTION_DECEL_CM_HR: -0.5,
  PUMPED_FALL_INFLECTION_CM_HR: 0.3,
  SAWTOOTH_LOOKBACK_HOURS: 12,
  SAWTOOTH_DRAWDOWN_STEP_M: -0.02,
  SAWTOOTH_MAX_GAP_MIN: 45,
  SAWTOOTH_MAX_SPAN_M: 0.16,
  SAWTOOTH_MAX_ABS_NET_M: 0.06,
  SAWTOOTH_MIN_NET_BREAKOUT_M: 0.08,
  ROUTINE_BAND_OFFSET_M: 0.25,
  PERSISTENCE_SLOTS: 4,
  FLUVIAL_RATE_DEADBAND_CM_HR: 1.0,
  FLUVIAL_INFLECTION_DEADBAND_CM_HR: 1.0,
  RUNWAY_MAX_HOURS: 12,
  RUNWAY_DECEL_MAX_CLEARANCE_M: 0.60,
  CLYSE_HEADROOM_WARN_M: 0.30,
  CLYSE_HEADROOM_SHRINK_CM_HR: -1.0
});

/**
 * Empirical Jan–Feb 2026 observed stage drawdown speed bands (ea_somerset_archive.db + telemetry.db).
 * Strictly historical observed stage recession rates (cm/h) — zero cumecs or unmeasured pump telemetry [RULE-CALC-01].
 */
export const OBSERVED_DRAWDOWN_BANDS = Object.freeze({
  '52127': Object.freeze([
    Object.freeze({ minStageM: 6.50, maxStageM: null, label: 'High Storage (>6.50m)', p25CmHr: -0.55, medianCmHr: -0.45, p75CmHr: -0.32, fastestCmHr: -1.30 }),
    Object.freeze({ minStageM: 5.80, maxStageM: 6.50, label: 'Mobile Pump Band (5.80–6.50m)', p25CmHr: -0.82, medianCmHr: -0.61, p75CmHr: -0.52, fastestCmHr: -0.97 }),
    Object.freeze({ minStageM: 4.60, maxStageM: 5.80, label: 'Fixed Duty Band (4.60–5.80m)', p25CmHr: -1.20, medianCmHr: -0.85, p75CmHr: -0.55, fastestCmHr: -4.88 })
  ]),
  '52159': Object.freeze([
    Object.freeze({ minStageM: 3.80, maxStageM: null, label: 'High Storage (>3.80m)', p25CmHr: -0.44, medianCmHr: -0.33, p75CmHr: -0.26, fastestCmHr: -1.06 }),
    Object.freeze({ minStageM: 3.40, maxStageM: 3.80, label: 'Fixed Duty Band (3.40–3.80m)', p25CmHr: -0.86, medianCmHr: -0.42, p75CmHr: -0.35, fastestCmHr: -2.17 })
  ]),
  '52155': Object.freeze([
    Object.freeze({ minStageM: 5.17, maxStageM: null, label: 'High Sump (>5.17m)', p25CmHr: -0.47, medianCmHr: -0.33, p75CmHr: -0.26, fastestCmHr: -12.88 }),
    Object.freeze({ minStageM: 4.80, maxStageM: 5.17, label: 'Lower Sump Recession (4.80–5.17m)', p25CmHr: -0.57, medianCmHr: -0.43, p75CmHr: -0.29, fastestCmHr: -4.56 })
  ]),
  '52152': Object.freeze([
    Object.freeze({ minStageM: 6.00, maxStageM: null, label: 'Drain Recession (>=6.00m)', p25CmHr: -0.37, medianCmHr: -0.30, p75CmHr: -0.25, fastestCmHr: -11.14 })
  ])
});

/**
 * Returns ascending sorted surveyed / EA Trigger-Plan thresholds for bounded runway estimation [RULE-THRESH-01].
 */
export function getStationRunwayTargets(stationId, registry = STATION_REGISTRY) {
  const reg = registry?.[stationId];
  if (!reg) return [];
  if (reg.is_relative_datum === true || reg.datum_offset_mAOD === null) {
    return typeof reg.alert_level_local_m === 'number' && Number.isFinite(reg.alert_level_local_m)
      ? [{ threshold: reg.alert_level_local_m, label: 'Local Alert', isLocal: true }]
      : [];
  }

  const targets = [];
  if (stationId === '52127') {
    targets.push(
      { threshold: CANONICAL_PUMP_THRESHOLDS.currymoor_ps.winter.mobile_order, label: 'Mobile Pumps Ordered' },
      { threshold: CANONICAL_PUMP_THRESHOLDS.currymoor_ps.winter.mobile_active, label: 'Mobile Pumps Active' },
      { threshold: HYDRO_THRESHOLDS['52127'].ALERT_MAOD, label: 'Critical Storage' },
      { threshold: ASSET_DEFINITIONS.cuts_road.crown_elevation_mAOD, label: 'Athelney crest' }
    );
  } else if (stationId === '52159') {
    targets.push(
      { threshold: HYDRO_THRESHOLDS['52159'].ALERT_MAOD, label: 'High Storage Alert' },
      { threshold: CANONICAL_PUMP_THRESHOLDS.saltmoor_ps.winter.mobile_order, label: 'Mobile Pumps Ordered' },
      { threshold: CANONICAL_PUMP_THRESHOLDS.saltmoor_ps.winter.mobile_active, label: 'Mobile Pumps Active' },
      { threshold: HYDRO_THRESHOLDS.NORTHMOOR.CRITICAL_MAOD, label: 'Critical Storage' }
    );
  } else if (stationId === '52152') {
    targets.push(
      { threshold: ASSET_DEFINITIONS.muchelney_access.caution_elevation_mAOD, label: 'Muchelney Caution' },
      { threshold: ASSET_DEFINITIONS.muchelney_access.crown_elevation_mAOD, label: 'Muchelney Road' },
      { threshold: HYDRO_THRESHOLDS['52152'].LONGLOAD_ROAD_MAOD, label: 'Long Load Road' }
    );
  } else if (stationId === '52120') {
    targets.push(
      { threshold: HYDRO_THRESHOLDS.HUISH_EPISCOPI.RIVER_CUTOFF_MAOD, label: 'pump cut-off' },
      { threshold: HYDRO_THRESHOLDS.HUISH_EPISCOPI.ALERT_MAOD, label: 'typical high range' }
    );
  } else if (stationId === '52118') {
    targets.push(
      { threshold: reg.alert_level_mAOD, label: 'typical high range' },
      { threshold: reg.crest_elevation_mAOD, label: 'Hookbridge crest' }
    );
  } else if (stationId === '52158') {
    targets.push(
      { threshold: reg.alert_level_mAOD, label: 'typical high range' },
      { threshold: reg.crest_elevation_mAOD, label: 'Baltmoor Wall crest' }
    );
  } else if (stationId === '52233') {
    targets.push(
      { threshold: HYDRO_THRESHOLDS.MONKS_LEAZE.TRIGGER_MAOD, label: 'Sowy diversion trigger' },
      { threshold: reg.alert_level_mAOD, label: 'typical high range' }
    );
  } else if (stationId === '52157') {
    targets.push(
      { threshold: reg.alert_level_mAOD, label: 'High channel flow' },
      { threshold: reg.ksd_conveyance_mAOD, label: 'Tilting weirs' },
      { threshold: reg.crest_elevation_mAOD, label: 'Beer Wall crest' }
    );
  } else {
    if (typeof reg.alert_level_mAOD === 'number' && Number.isFinite(reg.alert_level_mAOD)) {
      targets.push({ threshold: reg.alert_level_mAOD, label: 'typical high range' });
    }
    if (reg.node_type === 'spillway' && typeof reg.crest_elevation_mAOD === 'number' && Number.isFinite(reg.crest_elevation_mAOD)) {
      targets.push({ threshold: reg.crest_elevation_mAOD, label: 'Spillway crest' });
    }
  }

  return targets
    .filter(t => typeof t.threshold === 'number' && Number.isFinite(t.threshold))
    .sort((a, b) => a.threshold - b.threshold);
}

/**
 * Ordinary least-squares (OLS) slope in cm/h over a time-sorted ascending array of `{ ms, val }`.
 * Requires >= 12 readings spanning >= 4.5h to reject 60–90 min pump-sawtooth aliasing.
 */
export function computeOlsSlopeCmPerHr(points, options = {}) {
  const minReadings = options.minReadings ?? TRAJECTORY_ENGINE_CONSTANTS.PUMPED_MIN_READINGS;
  const minSpanMs = (options.minSpanHours ?? TRAJECTORY_ENGINE_CONSTANTS.PUMPED_MIN_SPAN_HOURS) * 3600000;
  if (!Array.isArray(points) || points.length < minReadings) return null;
  const t0 = points[0].ms;
  const tLast = points[points.length - 1].ms;
  if ((tLast - t0) < minSpanMs) return null;

  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumXY = 0;
  for (let i = 0; i < points.length; i++) {
    const x = (points[i].ms - t0) / 3600000;
    const y = points[i].val;
    sumX += x;
    sumY += y;
    sumXX += x * x;
    sumXY += x * y;
  }
  const n = points.length;
  const denom = n * sumXX - sumX * sumX;
  if (!(denom > 0)) return null;
  const slopeMPerHr = (n * sumXY - sumX * sumY) / denom;
  return Number((slopeMPerHr * 100).toFixed(2));
}

/**
 * Evaluates trailing 12h pump-sawtooth waveform characteristics (`hasDrawdownStep`, `span12h`, `net12h`, `isSawtooth`).
 */
export function evaluateSawtoothWaveform(points12h) {
  if (!Array.isArray(points12h) || points12h.length < 2) {
    return { hasDrawdownStep: false, span12h: 0, net12h: 0, isSawtooth: false };
  }
  const maxGapMs = TRAJECTORY_ENGINE_CONSTANTS.SAWTOOTH_MAX_GAP_MIN * 60000;
  let hasDrawdownStep = false;
  let minV = points12h[0].val;
  let maxV = points12h[0].val;
  for (let i = 1; i < points12h.length; i++) {
    const v = points12h[i].val;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
    if ((points12h[i].ms - points12h[i - 1].ms) <= maxGapMs) {
      if ((v - points12h[i - 1].val) <= TRAJECTORY_ENGINE_CONSTANTS.SAWTOOTH_DRAWDOWN_STEP_M) {
        hasDrawdownStep = true;
      }
    }
  }
  const span12h = Number((maxV - minV).toFixed(3));
  const net12h = Number((points12h[points12h.length - 1].val - points12h[0].val).toFixed(3));
  const isSawtooth = hasDrawdownStep && (
    span12h <= TRAJECTORY_ENGINE_CONSTANTS.SAWTOOTH_MAX_SPAN_M ||
    Math.abs(net12h) <= TRAJECTORY_ENGINE_CONSTANTS.SAWTOOTH_MAX_ABS_NET_M
  );
  return { hasDrawdownStep, span12h, net12h, isSawtooth };
}

/**
 * Matches an active falling stage rate (`<= -0.2 cm/h`) against empirical Jan–Feb 2026 observed drawdown bands.
 */
export function lookupObservedDrawdownBand(stationId, stageMAOD, rateCmPerHr) {
  if (rateCmPerHr === null || rateCmPerHr === undefined || rateCmPerHr > TRAJECTORY_ENGINE_CONSTANTS.PUMPED_RATE_FALL_DEADBAND_CM_HR) {
    return null;
  }
  if (typeof stageMAOD !== 'number' || !Number.isFinite(stageMAOD)) return null;
  const bands = OBSERVED_DRAWDOWN_BANDS[stationId];
  if (!Array.isArray(bands)) return null;

  const matched = bands.find(b =>
    stageMAOD >= b.minStageM && (b.maxStageM === null || stageMAOD < b.maxStageM)
  );
  if (!matched) return null;

  return {
    label: matched.label,
    median_cm_per_hr: matched.medianCmHr,
    p25_cm_per_hr: matched.p25CmHr,
    p75_cm_per_hr: matched.p75CmHr,
    fastest_cm_per_hr: matched.fastestCmHr,
    comparison_note: `Observed Jan–Feb 2026 ${matched.label} median: ${matched.medianCmHr.toFixed(2)} cm/h (typical ${matched.p75CmHr.toFixed(2)} to ${matched.p25CmHr.toFixed(2)} cm/h, fastest ${matched.fastestCmHr.toFixed(2)} cm/h)`
  };
}

/**
 * Computes bounded linear margin runway (<36h only), explicitly framed as a rate estimate [RULE-HUM-01].
 */
export function computeBoundedRunway(stationId, currentStage, rateCmPerHr, options = {}) {
  if (options.suppressed) return null;
  const minRiseRate = options.minRiseRateCmHr ?? TRAJECTORY_ENGINE_CONSTANTS.PUMPED_RATE_RISE_DEADBAND_CM_HR;
  if (typeof currentStage !== 'number' || !Number.isFinite(currentStage)) return null;
  if (typeof rateCmPerHr !== 'number' || !Number.isFinite(rateCmPerHr) || rateCmPerHr < minRiseRate) return null;

  const targets = getStationRunwayTargets(stationId, options.registry || STATION_REGISTRY);
  const nextTarget = targets.find(t => t.threshold > currentStage);
  if (!nextTarget) return null;

  const clearanceM = nextTarget.threshold - currentStage;
  const rateMPerHr = rateCmPerHr / 100;
  if (!(rateMPerHr > 0)) return null;

  const runwayHours = clearanceM / rateMPerHr;
  if (!(runwayHours > 0) || runwayHours >= TRAJECTORY_ENGINE_CONSTANTS.RUNWAY_MAX_HOURS) {
    return null;
  }

  const roundedHours = Number(runwayHours.toFixed(1));
  const hourStr = runwayHours < 1 ? '<1h' : `~${Math.round(runwayHours)}h`;
  return {
    hours: roundedHours,
    target_mAOD: nextTarget.isLocal ? null : nextTarget.threshold,
    ...(nextTarget.isLocal ? { target_local_m: nextTarget.threshold } : {}),
    target_label: nextTarget.label,
    clearance_m: Number(clearanceM.toFixed(2)),
    is_rate_estimate: true,
    label: `⏱️ ${hourStr} to ${nextTarget.label} (${nextTarget.threshold.toFixed(2)}m) at current rise rate`
  };
}

function formatSignedCmHr(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '0.0';
  const rounded = Number(val.toFixed(1));
  const sign = rounded > 0 ? '+' : '';
  return `${sign}${rounded.toFixed(1)}`;
}

/**
 * Computes cycle-matched trajectory metrics (rate, inflection, sawtooth suppression, bounded runway,
 * and empirical drawdown speed bands) for pumped drains/basins (`6h OLS`) and open fluvial gauges (`1h / 3h`).
 * Strictly suppresses all derived metrics whenever `isFlatlined || isStale || isOffline`.
 */
export function computeTrajectoryMetrics(readings, options = {}) {
  const stationId = options.stationId || null;
  const registry = options.registry || STATION_REGISTRY;
  const reg = stationId ? registry?.[stationId] : null;
  const isPumped = Boolean(options.isPumped ?? (stationId && PUMPED_TRAJECTORY_SET.has(stationId)));
  const isRel = Boolean(reg?.is_relative_datum === true || reg?.datum_offset_mAOD === null);
  const datumOffset = (options.readingsAreMAOD === true || isRel)
    ? 0
    : (typeof options.datumOffset === 'number' ? options.datumOffset : (reg?.datum_offset_mAOD ?? 0));

  const windowHours = isPumped ? TRAJECTORY_ENGINE_CONSTANTS.PUMPED_WINDOW_HOURS : 1;
  const inflectionWindowHours = isPumped ? TRAJECTORY_ENGINE_CONSTANTS.PUMPED_WINDOW_HOURS : 3;

  const nowMs = options.nowMs ?? Date.now();
  const freshness = options.freshness || evaluateStationFreshness(readings, { nowMs, stationId });

  const sortedAsc = [];
  if (Array.isArray(readings)) {
    for (let i = 0; i < readings.length; i++) {
      const meta = extractReadingMeta(readings[i]);
      if (meta && meta.ms !== null) {
        sortedAsc.push({ ms: meta.ms, val: meta.value + datumOffset });
      }
    }
    sortedAsc.sort((a, b) => a.ms - b.ms);
  }

  const latestValFromSeries = sortedAsc.length > 0 ? sortedAsc[sortedAsc.length - 1].val : null;
  const currentStageMAOD = isRel
    ? null
    : (typeof options.stageMAOD === 'number' && Number.isFinite(options.stageMAOD)
      ? options.stageMAOD
      : (latestValFromSeries !== null ? Number(latestValFromSeries.toFixed(3)) : null));
  const currentStageLocalM = isRel
    ? (typeof options.stageLocalM === 'number' && Number.isFinite(options.stageLocalM)
      ? options.stageLocalM
      : (latestValFromSeries !== null ? Number(latestValFromSeries.toFixed(3)) : null))
    : null;
  const currentCompareStage = isRel ? currentStageLocalM : currentStageMAOD;

  if (freshness.isFlatlined || freshness.isStale || freshness.isOffline) {
    const suppressionReason = freshness.isFlatlined ? 'FLATLINED' : (freshness.isOffline ? 'OFFLINE' : 'STALE');
    const staticText = currentStageMAOD !== null ? `${currentStageMAOD.toFixed(2)}m` : '--';
    const flatHoursText = freshness.flatlineHours ? `>${freshness.flatlineHours}h` : '>12h';
    return {
      station_id: stationId,
      window_hours: windowHours,
      inflection_window_hours: inflectionWindowHours,
      is_pumped_basin: isPumped,
      suppressed: true,
      suppression_reason: suppressionReason,
      freshness_status: suppressionReason,
      flatline_hours: freshness.flatlineHours ?? null,
      static_stage_mAOD: currentStageMAOD,
      regime: 'SUPPRESSED',
      label: freshness.isFlatlined
        ? `❄️ SENSOR FROZEN (Static ${staticText} • ${flatHoursText})`
        : (freshness.isOffline ? '⚠️ SENSOR OFFLINE' : `🕒 TELEMETRY STALE (${freshness.ageHours ?? '--'}h)`),
      short_label: freshness.isFlatlined ? 'SENSOR FROZEN' : (freshness.isOffline ? 'SENSOR OFFLINE' : 'TELEMETRY STALE'),
      detail: freshness.isFlatlined
        ? 'Rate & runway paused while reading is frozen'
        : 'Rate & runway paused while sensor reading is stale or offline',
      rate_m_per_hr: null,
      rate_cm_per_hr: null,
      prior_rate_cm_per_hr: null,
      inflection_cm_per_hr: null,
      is_sawtooth_cycling: false,
      sawtooth_lost: false,
      net_12h_m: null,
      span_12h_m: null,
      runway: null,
      observed_drawdown_band: null,
      badge_tone: 'slate'
    };
  }

  let rateCmPerHr = null;
  let priorRateCmPerHr = null;
  let inflectionCmPerHr = null;
  let isSawtooth = false;
  let sawtoothLost = false;
  let net12hM = null;
  let span12hM = null;
  let regime = 'STEADY';
  let label = '→ 0.0 cm/h • Steady';
  let shortLabel = 'Steady';
  let detail = 'Within deadband';
  let badgeTone = 'slate';

  if (isPumped) {
    const evalSlotAt = (endIdx) => {
      const tMs = sortedAsc[endIdx].ms;
      const wNow = [];
      const wPrior = [];
      const w12 = [];
      for (let k = endIdx; k >= 0; k--) {
        const dt = tMs - sortedAsc[k].ms;
        if (dt > 12 * 3600000) break;
        w12.push(sortedAsc[k]);
        if (dt <= 6 * 3600000) wNow.push(sortedAsc[k]);
        if (dt >= 6 * 3600000 && dt <= 12 * 3600000) wPrior.push(sortedAsc[k]);
      }
      wNow.reverse();
      wPrior.reverse();
      w12.reverse();
      const r6 = computeOlsSlopeCmPerHr(wNow);
      const r6Prior = computeOlsSlopeCmPerHr(wPrior);
      const acc = (r6 !== null && r6Prior !== null) ? Number((r6 - r6Prior).toFixed(2)) : null;
      const wf = evaluateSawtoothWaveform(w12);
      const slotStage = sortedAsc[endIdx].val;
      const fallbackM = typeof options.fallbackStageMAOD === 'number'
        ? options.fallbackStageMAOD
        : (typeof reg?.fallback_stage_mAOD === 'number' ? reg.fallback_stage_mAOD : null);
      const isPureWaveformStation = stationId === '52152';
      const isAboveRoutineBand = isPureWaveformStation || fallbackM === null
        ? true
        : (slotStage > fallbackM + TRAJECTORY_ENGINE_CONSTANTS.ROUTINE_BAND_OFFSET_M);
      const isAccelCandidate = (
        r6 !== null &&
        acc !== null &&
        r6 >= TRAJECTORY_ENGINE_CONSTANTS.PUMPED_RATE_RISE_DEADBAND_CM_HR &&
        acc >= TRAJECTORY_ENGINE_CONSTANTS.PUMPED_INFLECTION_ACCEL_CM_HR &&
        !wf.isSawtooth &&
        wf.net12h >= TRAJECTORY_ENGINE_CONSTANTS.SAWTOOTH_MIN_NET_BREAKOUT_M &&
        isAboveRoutineBand
      );
      return { r6, r6Prior, acc, wf, isAboveRoutineBand, isPureWaveformStation, isAccelCandidate };
    };

    if (sortedAsc.length > 0) {
      const latestIdx = sortedAsc.length - 1;
      const latestEval = evalSlotAt(latestIdx);
      rateCmPerHr = latestEval.r6;
      priorRateCmPerHr = latestEval.r6Prior;
      inflectionCmPerHr = latestEval.acc;
      isSawtooth = latestEval.wf.isSawtooth;
      net12hM = latestEval.wf.net12h;
      span12hM = latestEval.wf.span12h;

      const requiredPersist = Math.max(1, options.persistenceSlots ?? TRAJECTORY_ENGINE_CONSTANTS.PERSISTENCE_SLOTS);
      let accelPersisted = latestEval.isAccelCandidate;
      if (accelPersisted && requiredPersist > 1) {
        if (latestIdx + 1 < requiredPersist) {
          accelPersisted = false;
        } else {
          for (let offset = 1; offset < requiredPersist; offset++) {
            if (!evalSlotAt(latestIdx - offset).isAccelCandidate) {
              accelPersisted = false;
              break;
            }
          }
        }
      }

      if (rateCmPerHr !== null) {
        const rateStr = formatSignedCmHr(rateCmPerHr);
        const riseDeadband = TRAJECTORY_ENGINE_CONSTANTS.PUMPED_RATE_RISE_DEADBAND_CM_HR;
        const fallDeadband = TRAJECTORY_ENGINE_CONSTANTS.PUMPED_RATE_FALL_DEADBAND_CM_HR;
        const decelGate = latestEval.isPureWaveformStation
          ? (!isSawtooth && net12hM >= TRAJECTORY_ENGINE_CONSTANTS.SAWTOOTH_MIN_NET_BREAKOUT_M)
          : (!isSawtooth && latestEval.isAboveRoutineBand);

        if (accelPersisted) {
          regime = 'RISING_ACCELERATING';
          sawtoothLost = !latestEval.wf.hasDrawdownStep;
          shortLabel = 'Climbing faster';
          label = `↗ ${rateStr} cm/h • Climbing faster`;
          detail = `6h rolling rate (${formatSignedCmHr(inflectionCmPerHr)} cm/h vs prior 6h)${sawtoothLost ? ' • Normal pump cycling lost' : ''}`;
          badgeTone = 'amber';
        } else if (
          rateCmPerHr >= riseDeadband &&
          inflectionCmPerHr !== null &&
          inflectionCmPerHr <= TRAJECTORY_ENGINE_CONSTANTS.PUMPED_INFLECTION_DECEL_CM_HR &&
          decelGate
        ) {
          regime = 'RISING_DECELERATING';
          sawtoothLost = !latestEval.wf.hasDrawdownStep;
          shortLabel = 'Still rising, climb slowing';
          label = `↗ ${rateStr} cm/h • Still rising, climb slowing`;
          detail = `6h rolling rate (${formatSignedCmHr(inflectionCmPerHr)} cm/h vs prior 6h)`;
          badgeTone = 'amber_slate';
        } else if (rateCmPerHr >= riseDeadband && !isSawtooth && (latestEval.isPureWaveformStation ? net12hM >= TRAJECTORY_ENGINE_CONSTANTS.SAWTOOTH_MIN_NET_BREAKOUT_M : latestEval.isAboveRoutineBand)) {
          regime = 'RISING_STEADY';
          sawtoothLost = !latestEval.wf.hasDrawdownStep;
          shortLabel = 'Rising';
          label = `↗ ${rateStr} cm/h • Rising`;
          detail = `6h rolling rate${inflectionCmPerHr !== null ? ` (${formatSignedCmHr(inflectionCmPerHr)} cm/h vs prior 6h)` : ''}`;
          badgeTone = 'amber_slate';
        } else if (!isSawtooth && rateCmPerHr <= fallDeadband) {
          if (inflectionCmPerHr !== null && inflectionCmPerHr <= -TRAJECTORY_ENGINE_CONSTANTS.PUMPED_FALL_INFLECTION_CM_HR) {
            regime = 'FALLING_ACCELERATING';
            shortLabel = 'Draining briskly';
            label = `↘ ${rateStr} cm/h • Draining briskly`;
            detail = `6h rolling rate (${formatSignedCmHr(inflectionCmPerHr)} cm/h vs prior 6h)`;
            badgeTone = 'emerald';
          } else if (inflectionCmPerHr !== null && inflectionCmPerHr >= TRAJECTORY_ENGINE_CONSTANTS.PUMPED_FALL_INFLECTION_CM_HR) {
            regime = 'FALLING_STALLING';
            shortLabel = 'Drawdown flattening';
            label = `↘ ${rateStr} cm/h • Drawdown flattening`;
            detail = `6h rolling rate (${formatSignedCmHr(inflectionCmPerHr)} cm/h vs prior 6h)`;
            badgeTone = 'sky';
          } else {
            regime = 'FALLING_STALLING';
            shortLabel = 'Draining steadily';
            label = `↘ ${rateStr} cm/h • Draining steadily`;
            detail = `6h rolling rate`;
            badgeTone = 'sky';
          }
        } else {
          regime = 'STEADY';
          shortLabel = isSawtooth ? 'Normal pump cycling' : 'Steady';
          label = `→ ${rateStr} cm/h (6h avg) • ${shortLabel}`;
          detail = isSawtooth
            ? 'Normal pump on/off cycling (smoothed over 6h)'
            : 'Level steady within 6h cycle-matched deadband';
          badgeTone = 'slate';
        }
      } else {
        label = '→ -- cm/h (6h avg) • Insufficient 6h data';
        shortLabel = 'Insufficient 6h data';
        detail = 'Requires >=12 readings across >=4.5h for cycle-matched 6h rate';
      }
    }
  } else {
    const descReadings = [...sortedAsc].reverse().map(p => ({ dateTime: p.ms, value: p.val }));
    const rates = computeStageRates(descReadings, 0);
    rateCmPerHr = rates.rate_1h_m_per_hr !== null ? Number((rates.rate_1h_m_per_hr * 100).toFixed(2)) : null;
    priorRateCmPerHr = rates.rate_3h_m_per_hr !== null ? Number((rates.rate_3h_m_per_hr * 100).toFixed(2)) : null;
    inflectionCmPerHr = (rateCmPerHr !== null && priorRateCmPerHr !== null)
      ? Number((rateCmPerHr - priorRateCmPerHr).toFixed(2))
      : null;

    if (rateCmPerHr !== null) {
      const rateStr = formatSignedCmHr(rateCmPerHr);
      const rDb = TRAJECTORY_ENGINE_CONSTANTS.FLUVIAL_RATE_DEADBAND_CM_HR;
      const iDb = TRAJECTORY_ENGINE_CONSTANTS.FLUVIAL_INFLECTION_DEADBAND_CM_HR;
      if (rateCmPerHr >= rDb) {
        if (inflectionCmPerHr !== null && inflectionCmPerHr >= iDb) {
          regime = 'RISING_ACCELERATING';
          shortLabel = 'Climbing faster';
          label = `↗ ${rateStr} cm/h • Climbing faster`;
          const isBeerWallBelowWeirs = stationId === '52157'
            && currentStageMAOD !== null
            && currentStageMAOD < (reg?.ksd_conveyance_mAOD ?? HYDRO_THRESHOLDS.BEERWALL.KSD_CONVEYANCE_MAOD);
          badgeTone = isBeerWallBelowWeirs ? 'amber_slate' : 'amber';
        } else if (inflectionCmPerHr !== null && inflectionCmPerHr <= -iDb) {
          regime = 'RISING_DECELERATING';
          shortLabel = 'Still rising, climb slowing';
          label = `↗ ${rateStr} cm/h • Still rising, climb slowing`;
          badgeTone = 'amber_slate';
        } else {
          regime = 'RISING_STEADY';
          shortLabel = 'Rising';
          label = `↗ ${rateStr} cm/h • Rising`;
          badgeTone = 'amber_slate';
        }
        detail = inflectionCmPerHr !== null ? `1h rate (${formatSignedCmHr(inflectionCmPerHr)} cm/h vs 3h)` : '1h rate';
      } else if (rateCmPerHr <= -rDb) {
        if (inflectionCmPerHr !== null && inflectionCmPerHr <= -iDb) {
          regime = 'FALLING_ACCELERATING';
          shortLabel = 'Draining briskly';
          label = `↘ ${rateStr} cm/h • Draining briskly`;
          badgeTone = 'emerald';
        } else if (inflectionCmPerHr !== null && inflectionCmPerHr >= iDb) {
          regime = 'FALLING_STALLING';
          shortLabel = 'Drawdown flattening';
          label = `↘ ${rateStr} cm/h • Drawdown flattening`;
          badgeTone = 'sky';
        } else {
          regime = 'FALLING_STALLING';
          shortLabel = 'Draining steadily';
          label = `↘ ${rateStr} cm/h • Draining steadily`;
          badgeTone = 'sky';
        }
        detail = inflectionCmPerHr !== null ? `1h rate (${formatSignedCmHr(inflectionCmPerHr)} cm/h vs 3h)` : '1h rate';
      } else {
        regime = 'STEADY';
        if (freshness.isSteadyQuietWater) {
          shortLabel = 'Steady penned water';
          label = `→ ${rateStr} cm/h • Steady penned water`;
          detail = 'Quiet penned drain within typical EA range';
        } else {
          shortLabel = 'Steady';
          label = `→ ${rateStr} cm/h (1h) • Steady`;
          detail = 'Within ±1.0 cm/h fluvial deadband';
        }
        badgeTone = 'slate';
      }
    } else {
      label = '→ -- cm/h (1h) • Insufficient data';
      shortLabel = 'Insufficient data';
      detail = 'Requires valid 1h lookback reading';
    }
  }

  const minRiseRate = isPumped
    ? TRAJECTORY_ENGINE_CONSTANTS.PUMPED_RATE_RISE_DEADBAND_CM_HR
    : TRAJECTORY_ENGINE_CONSTANTS.FLUVIAL_RATE_DEADBAND_CM_HR;
  const allowRunway = !isSawtooth && (
    regime === 'RISING_ACCELERATING' ||
    regime === 'RISING_DECELERATING' ||
    regime === 'RISING_STEADY'
  );
  let runway = allowRunway
    ? computeBoundedRunway(stationId, currentCompareStage, rateCmPerHr, {
        suppressed: false,
        minRiseRateCmHr: minRiseRate,
        registry
      })
    : null;
  if (
    !isPumped &&
    regime === 'RISING_DECELERATING' &&
    runway &&
    typeof runway.clearance_m === 'number' &&
    runway.clearance_m > TRAJECTORY_ENGINE_CONSTANTS.RUNWAY_DECEL_MAX_CLEARANCE_M
  ) {
    runway = null;
  }
  const observedDrawdownBand = (!isSawtooth && !isRel)
    ? lookupObservedDrawdownBand(stationId, currentStageMAOD, rateCmPerHr)
    : null;

  return {
    station_id: stationId,
    window_hours: windowHours,
    inflection_window_hours: inflectionWindowHours,
    is_pumped_basin: isPumped,
    suppressed: false,
    suppression_reason: null,
    freshness_status: 'FRESH',
    flatline_hours: null,
    static_stage_mAOD: null,
    regime,
    label,
    short_label: shortLabel,
    detail,
    rate_m_per_hr: rateCmPerHr !== null ? Number((rateCmPerHr / 100).toFixed(4)) : null,
    rate_cm_per_hr: rateCmPerHr,
    prior_rate_cm_per_hr: priorRateCmPerHr,
    inflection_cm_per_hr: inflectionCmPerHr,
    is_sawtooth_cycling: isSawtooth,
    sawtooth_lost: sawtoothLost,
    net_12h_m: net12hM,
    span_12h_m: span12hM,
    runway,
    observed_drawdown_band: observedDrawdownBand,
    badge_tone: badgeTone
  };
}

/**
 * Evaluates Huish Episcopi PS (52120 River Yeo) headroom to the 8.20 mAOD receiving-river pump cut-off
 * and its closing rate, ahead of Longload Main Drain (52152) spikes.
 */
export function evaluateHuishCutoffMargin(measuresOrReadings, options = {}) {
  const registry = options.registry || STATION_REGISTRY;
  const readings = Array.isArray(measuresOrReadings)
    ? measuresOrReadings
    : getStationReadingsFromMeasures(measuresOrReadings, '52120', registry);
  const cutoffM = HYDRO_THRESHOLDS.HUISH_EPISCOPI.RIVER_CUTOFF_MAOD;
  const nowMs = options.nowMs ?? Date.now();
  const traj = computeTrajectoryMetrics(readings, {
    stationId: '52120',
    nowMs,
    registry,
    readingsAreMAOD: options.readingsAreMAOD
  });

  const huishAnomaly = options.sensorIntegrity?.anomalies?.['52120'] || null;
  if (traj.suppressed || huishAnomaly) {
    return {
      station_id: '52120',
      cutoff_mAOD: cutoffM,
      stage_mAOD: huishAnomaly ? huishAnomaly.observed_mAOD : traj.static_stage_mAOD,
      headroom_m: null,
      is_cutoff: false,
      suppressed: true,
      suppression_reason: huishAnomaly ? 'SENSOR_ANOMALY' : traj.suppression_reason,
      closing_rate_cm_per_hr: null,
      runway_hours: null,
      status_label: huishAnomaly ? 'Trend forecasts paused (gauge reading check)' : traj.label,
      provenance_note: 'EA Huish Episcopi PS 8.20 mAOD receiving-river pump cut-off correlation (River Yeo 52120 -> Longload Drain 52152)'
    };
  }

  const reg = registry?.['52120'];
  const stageM = typeof options.stageMAOD === 'number' && Number.isFinite(options.stageMAOD)
    ? options.stageMAOD
    : extractStationStage(
        Array.isArray(measuresOrReadings) ? { [reg?.measure_id || '52120']: measuresOrReadings } : measuresOrReadings,
        '52120'
      );
  const headroomM = typeof stageM === 'number' && Number.isFinite(stageM)
    ? Number((cutoffM - stageM).toFixed(2))
    : null;
  const isCutoff = headroomM !== null ? headroomM <= 0 : false;
  const rateCmHr = traj.rate_cm_per_hr;
  const runwayHours = (!isCutoff && traj.runway && traj.runway.target_mAOD === cutoffM)
    ? traj.runway.hours
    : null;

  let statusLabel = '8.20m Cut-off Margin Unavailable';
  if (headroomM !== null) {
    const headroomStr = isCutoff
      ? `${Math.abs(headroomM).toFixed(2)}m above 8.20m cut-off`
      : `+${headroomM.toFixed(2)}m headroom`;
    let rateCue = 'Steady';
    if (typeof rateCmHr === 'number') {
      if (rateCmHr >= TRAJECTORY_ENGINE_CONSTANTS.FLUVIAL_RATE_DEADBAND_CM_HR) {
        rateCue = isCutoff ? `Rising +${rateCmHr.toFixed(1)} cm/h` : `Closing +${rateCmHr.toFixed(1)} cm/h`;
      } else if (rateCmHr <= -TRAJECTORY_ENGINE_CONSTANTS.FLUVIAL_RATE_DEADBAND_CM_HR) {
        rateCue = `Receding ${rateCmHr.toFixed(1)} cm/h`;
      }
    }
    const runwayCue = runwayHours !== null ? ` • ~${runwayHours < 1 ? '<1' : Math.round(runwayHours)}h to cut-off` : '';
    statusLabel = `${headroomStr} • ${rateCue}${runwayCue}`;
  }

  return {
    station_id: '52120',
    cutoff_mAOD: cutoffM,
    stage_mAOD: stageM,
    headroom_m: headroomM,
    is_cutoff: isCutoff,
    suppressed: false,
    suppression_reason: null,
    closing_rate_cm_per_hr: rateCmHr,
    runway_hours: runwayHours,
    status_label: statusLabel,
    provenance_note: 'EA Huish Episcopi PS 8.20 mAOD receiving-river pump cut-off correlation (River Yeo 52120 -> Longload Drain 52152)'
  };
}

/**
 * Evaluates Monk's Leaze Clyse differential head (52233 - 52234) and closing rate.
 * Strictly suppresses delta-h shrinkage alerts whenever 52234 (or 52233) is flatlined, stale, or offline.
 */
export function evaluateMonksClyseHeadroom(measures, options = {}) {
  const registry = options.registry || STATION_REGISTRY;
  const nowMs = options.nowMs ?? Date.now();
  const upReadings = getStationReadingsFromMeasures(measures, '52233', registry);
  const downReadings = getStationReadingsFromMeasures(measures, '52234', registry);

  const upTraj = computeTrajectoryMetrics(upReadings, { stationId: '52233', nowMs, registry });
  const downTraj = computeTrajectoryMetrics(downReadings, { stationId: '52234', nowMs, registry });
  const minDeltaH = HYDRO_THRESHOLDS.MONKS_LEAZE.MIN_DELTA_H;

  const upAnomaly = options.sensorIntegrity?.anomalies?.['52233'] || null;
  if (upTraj.suppressed || downTraj.suppressed || upAnomaly) {
    const reason = upAnomaly
      ? '52233_SENSOR_ANOMALY'
      : (downTraj.suppressed
        ? `52234_${downTraj.suppression_reason}`
        : `52233_${upTraj.suppression_reason}`);
    return {
      upstream_station_id: '52233',
      downstream_station_id: '52234',
      suppressed: true,
      suppression_reason: reason,
      delta_h_m: null,
      delta_h_rate_cm_per_hr: null,
      min_delta_h_m: minDeltaH,
      shrinkage_warning: false,
      status_label: upAnomaly
        ? 'Head differential paused (52233 gauge reading check)'
        : (downTraj.suppressed
          ? `Head differential paused (52234 ${downTraj.short_label.toLowerCase()})`
          : `Head differential paused (52233 ${upTraj.short_label.toLowerCase()})`)
    };
  }

  const upStage = extractStationStage(measures, '52233');
  const downStage = extractStationStage(measures, '52234');
  const deltaH = (typeof upStage === 'number' && typeof downStage === 'number')
    ? Number((upStage - downStage).toFixed(2))
    : null;
  const deltaHRate = (upTraj.rate_cm_per_hr !== null && downTraj.rate_cm_per_hr !== null)
    ? Number((upTraj.rate_cm_per_hr - downTraj.rate_cm_per_hr).toFixed(2))
    : null;
  const shrinkageWarning = (
    deltaH !== null &&
    deltaH > 0 &&
    deltaH <= TRAJECTORY_ENGINE_CONSTANTS.CLYSE_HEADROOM_WARN_M &&
    deltaHRate !== null &&
    deltaHRate <= TRAJECTORY_ENGINE_CONSTANTS.CLYSE_HEADROOM_SHRINK_CM_HR
  );

  let statusLabel = 'Head differential unavailable';
  if (deltaH !== null) {
    const deltaStr = `${deltaH >= 0 ? '+' : ''}${deltaH.toFixed(2)}m Δh`;
    const rateCue = deltaHRate !== null
      ? (deltaHRate <= TRAJECTORY_ENGINE_CONSTANTS.CLYSE_HEADROOM_SHRINK_CM_HR
        ? `Shrinking ${deltaHRate.toFixed(1)} cm/h`
        : (deltaHRate >= 1.0 ? `Widening +${deltaHRate.toFixed(1)} cm/h` : 'Steady'))
      : 'Steady';
    statusLabel = `${deltaStr} • ${rateCue}`;
  }

  return {
    upstream_station_id: '52233',
    downstream_station_id: '52234',
    suppressed: false,
    suppression_reason: null,
    delta_h_m: deltaH,
    delta_h_rate_cm_per_hr: deltaHRate,
    min_delta_h_m: minDeltaH,
    shrinkage_warning: shrinkageWarning,
    status_label: statusLabel
  };
}

/**
 * Computes trajectory metrics across all registered stations plus cut-off/headroom summaries [RULE-PAR-01].
 */
export function computeAllStationTrajectories(measures = {}, options = {}) {
  const registry = options.registry || STATION_REGISTRY;
  const nowMs = options.nowMs ?? Date.now();
  const sensorIntegrity = options.sensorIntegrity || evaluateSensorIntegrity(measures, { nowMs, registry });
  const stations = {};
  const stationIds = Object.keys(registry).sort();
  for (const stationId of stationIds) {
    const reg = registry[stationId];
    const isRel = reg?.datum_offset_mAOD === null || Boolean(reg?.is_relative_datum);
    const readings = getStationReadingsFromMeasures(measures, stationId, registry);
    const stageMAOD = isRel ? null : extractStationStage(measures, stationId);
    const stageLocalM = isRel ? extractStationLocalStage(measures, stationId) : null;
    let traj = computeTrajectoryMetrics(readings, {
      stationId,
      nowMs,
      stageMAOD,
      stageLocalM,
      registry
    });
    if (sensorIntegrity?.anomalies?.[stationId] && traj) {
      traj = {
        ...traj,
        suppressed: true,
        suppression_reason: 'SENSOR_ANOMALY',
        regime: 'SUPPRESSED',
        label: 'Trend forecasts paused (gauge reading check)',
        short_label: 'Trend forecasts paused',
        detail: sensorIntegrity.anomalies[stationId].message || 'Trend forecasts paused while gauge reading is checked.',
        rate_m_per_hr: null,
        rate_cm_per_hr: null,
        prior_rate_cm_per_hr: null,
        inflection_cm_per_hr: null,
        runway: null
      };
    }
    stations[stationId] = traj;
  }
  return {
    stations,
    huish_cutoff_margin: evaluateHuishCutoffMargin(measures, { nowMs, registry, sensorIntegrity }),
    monks_clyse_headroom: evaluateMonksClyseHeadroom(measures, { nowMs, registry, sensorIntegrity })
  };
}

