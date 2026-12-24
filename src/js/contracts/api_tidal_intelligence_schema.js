/**
 * Tidal Intelligence Contract (v2.9.0, Issues #78 & #79).
 *
 * One shared block, `tidal_intelligence`, embedded IDENTICALLY (deep-equal) in
 * both `/api/status` and `/api/topology` ([RULE-PAR-01]). A single server-side builder
 * (Gate 4: `src/js/tidal_intelligence.js`) produces it once per request/cache tick and both
 * endpoints attach the same object. Clients only render it; they never recompute it.
 *
 * Sections (wire names are snake_case to match existing API conventions):
 *   coastal_nowcast   (#78)  Ilfracombe E72439 peak detection -> ~50-60 min Dunball/Bridgwater peak estimate.
 *   dunball_tide_lock (#79)  Next lock window, 48-72h lock-hours budget (+ per-day bars), 2-active-factor Watch (+ Met Office Spot rainfall, #110),
 *                            and advisory coastal_weather_context (#110; never alters tide heights or lock minutes).
 *   ksd_tidal_ratchet (#79/#93) Per-M2-cycle E9094 / E9531 ebb-floor and lock-peak deltas + cross-station consensus.
 *
 * Governance enforced here:
 * - [RULE-CALC-01] / [RULE-SUB-01]: values are stage (mAOD), clearance/delta (m) and timing (min / h) ONLY.
 *   No discharge, volume, velocity, gate aperture or pump state. Deep forbidden-key scan applies.
 * - [RULE-ENT-01]: no new telemetry_events types or statuses. `dunball_tide_lock.status` reuses the
 *   canonical `tidal_gate` states (DISCHARGING | TIDE_LOCKED). The compound flag/watch is ADVISORY ONLY
 *   (`advisory_only: true`) and MUST NOT drive OVERTOPPING / IMPASSABLE / any event row.
 * - [RULE-THRESH-01]: no numeric structural threshold lives in this contract. Margins/thresholds shown
 *   in payloads come from STATION_REGISTRY ([RULE-SSOT-01]) or the versioned static constants file
 *   (`data/tidal_constants.json`, owned by Gate 1 hydrology) and are echoed with their units for audit.
 * - Hookbridge (52118) tidal PEAK forecasts are banned: nothing in `coastal_nowcast` may reference 52118
 *   (deep scan). Reading Hookbridge's OBSERVED river stage as antecedent-storage evidence inside
 *   `compound_overtopping_setup` is allowed (issue #79).
 * - [RULE-PROV-01]: every section carries provenance; estimates always carry an uncertainty band;
 *   v2.9.0 operates strictly in POL45_ASTRONOMICAL_ONLY mode (100% UK OGL v3.0, Open-Meteo excluded;
 *   rainfall forecasts deferred to Met Office DataHub). If legacy Open-Meteo mode is tested, CC BY 4.0 attribution is enforced.
 */

import {
  string,
  number,
  boolean,
  isoDate,
  enumValues,
  array,
  object,
  optional,
  nullable,
  FORBIDDEN_CALC_KEYS,
  assertNoForbiddenKeys,
  validate
} from './schema_validator.js';

export const TIDAL_INTELLIGENCE_SCHEMA_VERSION = '2.9.0';

/** Additional discharge/volume words banned inside this block on top of the global list. */
export const TIDAL_INTELLIGENCE_FORBIDDEN_KEYS = Object.freeze([
  ...FORBIDDEN_CALC_KEYS,
  'discharge',
  'discharge_m3_s',
  'm3_s',
  'runoff_m3',
  'volume',
  'volume_m3',
  'velocity',
  'velocity_ms',
  'gate_opening',
  'gate_aperture',
  'pump_status',
  'cumec',
  // Issue #110: coastal_weather_context is advisory only; synthetic surge heights / weather lock minutes are banned.
  'surge_m',
  'surge_height',
  'surge_height_m',
  'predicted_surge_m',
  'storm_surge_m',
  'forecast_surge_m',
  'surge_lock_min',
  'weather_lock_min'
]);

// ---------------------------------------------------------------------------
// Station vocabularies
// ---------------------------------------------------------------------------
export const COASTAL_REFERENCE_PRIMARY_ID = '52106'; // Hinkley Point (EA tidal_level)
export const COASTAL_NOWCAST_GAUGE_ID = 'E72439';    // Ilfracombe (EA tidal_level)
export const COASTAL_REFERENCE_IDS = Object.freeze([COASTAL_REFERENCE_PRIMARY_ID, COASTAL_NOWCAST_GAUGE_ID]);
export const NOWCAST_TARGET_IDS = Object.freeze(['52163', '52124']); // Dunball, West Quay Bridgwater
export const EXCLUDED_STATION_IDS = Object.freeze(['52118']);        // Hookbridge: no tidal peak forecast (coastal_nowcast scope only)
export const ANTECEDENT_STATION_IDS = Object.freeze(['E9094', '52127', '52118']); // KSD, Curry Moor, Hookbridge (observed stage only)
/** Issue #110: Met Office DataHub Spot forecast zones (max of 4 zone 48h spatial means). */
export const RAINFALL_FORECAST_CATCHMENT_IDS = Object.freeze(['tone_upland', 'parrett_upland', 'isle_upland', 'moors_lowland']);
export const ADVISORY_THRESHOLD_TIERS = Object.freeze(['TIER_4_ADVISORY_HEURISTIC']);
export const KSD_STATION_IDS = Object.freeze(['E9094', 'E9531']);    // Dunball Inland KSD, Bradney KSD
export const DUNBALL_ASSET = Object.freeze({ asset_type: 'tidal_gate', asset_id: 'dunball_outfall' });
export const TIDE_LOCK_STATES = Object.freeze(['DISCHARGING', 'TIDE_LOCKED']); // canonical tidal_gate states
/** Issue #79 compound setup (+24h -> +72h): 3 canonical conditions (rainfall forecast deferred to Met Office DataHub in v2.9.0). */
export const COMPOUND_CONDITION_IDS = Object.freeze([
  'high_antecedent_storage',          // E9094, 52127 (Curry Moor) and 52118 (Hookbridge, observed stage) already elevated
  'heavy_catchment_rainfall_forecast', // Issue #110: max of 4 zone 48h Met Office Spot spatial means (mm), TIER_4_ADVISORY_HEURISTIC
  'restricted_tidal_exit'             // 48h Dunball lock-hours budget showing consecutive spring/surge squeeze
]);

/** ISO-8601 UTC timestamp ('Z' mandatory). */
const utcDate = () => {
  const inner = isoDate();
  return {
    type: 'utcDate',
    validate(val, path = '') {
      const r = inner.validate(val, path);
      if (!r.valid) return r;
      if (!/Z$/.test(val)) return { valid: false, errors: [`${path || 'value'}: timestamp must be UTC ('Z' suffix), received ${JSON.stringify(val)}`] };
      return r;
    }
  };
};

const mAOD = () => number({ min: -10, max: 15 });   // sanity bounds only; not a threshold
const metres = () => number({ min: -10, max: 10 });  // signed delta / clearance
const minutes = () => number({ min: 0, max: 24 * 60 });
const signedMinutes = () => number({ min: -24 * 60, max: 24 * 60 });
const hours = () => number({ min: 0, max: 72 });

const stationHealth = enumValues(['OK', 'FLATLINE', 'STALE', 'MISSING']);

// ---------------------------------------------------------------------------
// 1. coastal_nowcast (#78)
// ---------------------------------------------------------------------------
export const NOWCAST_PHASES = Object.freeze(['UNAVAILABLE', 'AWAITING_PEAK', 'PEAK_DETECTED', 'IDLE']);

export const coastalReferenceSchema = object({
  active_station_id: enumValues(COASTAL_REFERENCE_IDS),
  mode: enumValues(['PRIMARY', 'FAILOVER']),
  primary_station_id: enumValues([COASTAL_REFERENCE_PRIMARY_ID]),
  failover_station_id: enumValues([COASTAL_NOWCAST_GAUGE_ID]),
  primary_health: stationHealth,
  primary_last_good_at: nullable(utcDate()),
  failover_health: stationHealth,
  /** Plain-English provenance line shown in the Degraded-state badge. */
  provenance_text: string({ minLength: 1, maxLength: 240 })
});

export const nowcastTargetSchema = object({
  station_id: enumValues(NOWCAST_TARGET_IDS),
  name: string({ minLength: 1 }),
  est_peak_mAOD: mAOD(),
  est_peak_at: utcDate(),
  /** Minutes from the observed Ilfracombe peak to the estimated arrival here (from data/tidal_constants.json). */
  lead_min: number({ min: 0, max: 180 }),
  band_low_mAOD: mAOD(),
  band_high_mAOD: mAOD(),
  /** Half-width (m) of the band, echoed from data/tidal_constants.json (never hard-coded in UI). */
  band_half_width_m: number({ min: 0, max: 2 }),
  band_basis: enumValues(['P95_SUMMER_AUTUMN', 'P95_WINTER', 'P95_EXTREME_SURGE']),
  /** est_peak_mAOD - registry alert level (m). Negative = below alert. null if no registry alert level. */
  clearance_to_alert_m: nullable(metres())
});

export const nowcastElevatedThresholdSchema = object({
  station_id: enumValues(['52163', '52124', 'E72439']),
  metric: enumValues(['CLEARANCE_TO_ALERT_M', 'STAGE_MAOD']),
  observed_value: nullable(number()),
  threshold_value: number(),
  unit: enumValues(['m', 'mAOD']),
  threshold_source: enumValues(['STATION_REGISTRY', 'TIDAL_CONSTANTS'])
});

export const coastalNowcastSchema = object({
  phase: enumValues(NOWCAST_PHASES),
  generated_at: utcDate(),
  /** Estimates are stale after this instant; UI must degrade, not extrapolate. */
  expires_at: utcDate(),
  /** Explicit gate for Strip T2: true only when phase === PEAK_DETECTED AND elevated_threshold is met. */
  elevated: boolean(),
  elevated_reason: nullable(string({ minLength: 1, maxLength: 200 })),
  elevated_threshold: nullable(nowcastElevatedThresholdSchema),
  reference: coastalReferenceSchema,
  ilfracombe: object({
    station_id: enumValues([COASTAL_NOWCAST_GAUGE_ID]),
    health: stationHealth,
    latest_stage_mAOD: nullable(mAOD()),
    latest_at: nullable(utcDate()),
    observed_peak_mAOD: nullable(mAOD()),
    observed_peak_at: nullable(utcDate())
  }),
  targets: array(nowcastTargetSchema, { maxLength: 2 }),
  constants_version: nullable(string({ minLength: 1 }))
});

// ---------------------------------------------------------------------------
// 2. dunball_tide_lock (#79)
// ---------------------------------------------------------------------------
export const lockWindowSchema = object({
  start_at: utcDate(),
  end_at: utcDate(),
  duration_min: minutes(),
  /** ± minutes echoed from data/tidal_constants.json (seasonal empirical P95/MAE bands). */
  start_uncertainty_min: number({ min: 0, max: 180 }),
  end_uncertainty_min: number({ min: 0, max: 180 }),
  duration_uncertainty_min: number({ min: 0, max: 240 }),
  basis: enumValues(['COASTAL_NOWCAST', 'WEATHER_FORECAST_12H', 'ASTRONOMICAL_ONLY']),
  in_progress: boolean()
});

export const lockBudgetTideSchema = object({
  tide_index: number({ min: 0, max: 15, integer: true }),
  start_at: utcDate(),
  end_at: utcDate(),
  duration_min: minutes(),
  astronomical_min: minutes(),
  /** observed/forecast minus astronomical; may be negative (low pressure/offshore wind shortens a lock). */
  weather_added_min: signedMinutes(),
  uncertainty_min: number({ min: 0, max: 360 })
});

export const lockBudgetDaySchema = object({
  day_index: number({ min: 0, max: 2, integer: true }),
  date: string({ pattern: /^\d{4}-\d{2}-\d{2}$/ }),
  label: string({ minLength: 1, maxLength: 32 }),
  astronomical_lock_h: hours(),
  weather_added_lock_h: number({ min: -24, max: 24 }),
  total_lock_h: hours(),
  storm_range_low_h: nullable(hours()),
  storm_range_high_h: nullable(hours())
});

export const lockBudgetSchema = object({
  window_h: enumValues([48, 72]),
  tides: array(lockBudgetTideSchema, { minLength: 0, maxLength: 16 }),
  /** Server-computed daily bars (Today / Tomorrow / Day 3) so clients never re-aggregate tides[]. */
  days: array(lockBudgetDaySchema, { minLength: 2, maxLength: 3 }),
  astronomical_lock_h: hours(),
  weather_added_lock_h: number({ min: -24, max: 24 }),
  total_lock_h: hours(),
  /** Explicit 48h lock-hours sum (always populated regardless of window_h so restricted_tidal_exit cross-checks cleanly). */
  total_lock_48h: hours(),
  gravity_discharge_h: hours(),
  tide_range_trend: nullable(enumValues(['BUILDING_TO_SPRINGS', 'AT_SPRINGS', 'EASING_TO_NEAPS', 'AT_NEAPS'])),
  data_source: enumValues(['POL45_PLUS_OPEN_METEO', 'POL45_ASTRONOMICAL_ONLY']),
  /** Adjacent license provenance string (pure UK OGL v3.0 in v2.9.0; CC BY 4.0 required if Open-Meteo used). */
  attribution: string({ minLength: 1, maxLength: 300 }),
  storm_tail: object({
    widened: boolean(),
    /** Extra ± hours added to the budget when a storm surge tail is in the forecast. */
    extra_uncertainty_h: number({ min: 0, max: 24 }),
    /** Observed high-water skew surge (m) from coastal gauges, nullable when unavailable. */
    observed_skew_m: optional(nullable(number({ min: -5, max: 5 }))),
    reason: nullable(string({ minLength: 1, maxLength: 200 }))
  })
});

/** One piece of evidence behind a condition (a station stage or a 48h catchment forecast total). */
export const compoundEvidenceSchema = object({
  /** Station id (E9094 | 52127 | 52118) or catchment id (tone_upland | parrett_upland). */
  id: string({ minLength: 1 }),
  value: nullable(number()),
  unit: enumValues(['mAOD', 'mm', 'h', 'cycles']),
  /** Per-item threshold in the same unit (alert/trigger from STATION_REGISTRY, or constant). null if unsurveyed. */
  reference_value: nullable(number()),
  met: nullable(boolean())
});

export const compoundConditionSchema = object({
  id: enumValues(COMPOUND_CONDITION_IDS),
  /** null = inputs missing or incomplete (never silently false). */
  met: nullable(boolean()),
  /** Horizon in hours: null for antecedent observed stage; strictly 48 for rainfall forecast and restricted_tidal_exit. */
  window_h: nullable(enumValues([48])),
  /** Headline number: stations elevated (count) | max 48h catchment forecast (mm) | 48h lock hours (h). */
  observed_value: nullable(number()),
  threshold_value: number(),
  unit: enumValues(['stations', 'mm', 'h']),
  /** Source of the threshold. */
  threshold_source: enumValues(['STATION_REGISTRY', 'TIDAL_CONSTANTS', 'ENGINE_CONSTANT_PROPOSED']),
  /** Where the underlying data comes from (MET_OFFICE_DATAHUB_SPOT for Issue #110 rainfall; DEFERRED kept for legacy payloads). */
  data_source: enumValues(['EA_TELEMETRY', 'POL45_ASTRONOMICAL_ONLY', 'MET_OFFICE_DATAHUB_SPOT', 'DEFERRED_MET_OFFICE_DATAHUB', 'OPEN_METEO', 'POL45_PLUS_OPEN_METEO']),
  /** Issue #110: advisory heuristic tier for non-statutory thresholds. */
  threshold_tier: optional(enumValues(ADVISORY_THRESHOLD_TIERS)),
  advisory_only: optional(boolean()),
  evidence: array(compoundEvidenceSchema, { maxLength: 6 })
});

export const compoundSetupSchema = object({
  /** true iff all 3 conditions are met === true. */
  flag: boolean(),
  met_count: number({ min: 0, max: 3, integer: true }),
  data_complete: boolean(),
  /** Always true: this flag never writes a telemetry_event nor changes any asset status. */
  advisory_only: boolean(),
  /** v2.9.0 2-factor Watch: true iff high_antecedent_storage.met === true && restricted_tidal_exit.met === true. */
  watch_active: optional(boolean()),
  conditions: array(compoundConditionSchema, { minLength: 3, maxLength: 3 }),
  /** Fixed provenance copy per [RULE-SUB-01] inferred-state qualification. */
  provenance_text: string({ minLength: 1, maxLength: 240 })
});

/**
 * Issue #110: advisory Dunball coastal weather context (Met Office Spot 52163 rows within
 * +/- hw_window_hours of astronomical high water). Pure context: never alters tide heights,
 * lock windows or the POL45_ASTRONOMICAL_ONLY budget. No synthetic surge heights.
 */
export const coastalWeatherContextSchema = object({
  advisory_only: boolean(),
  threshold_tier: enumValues(ADVISORY_THRESHOLD_TIERS),
  data_source: enumValues(['MET_OFFICE_DATAHUB_SPOT']),
  window_h: optional(enumValues([48])),
  hw_window_hours: optional(number({ min: 0, max: 6 })),
  /** null = Dunball forecast missing/stale (never silently false). */
  surge_weather_risk: nullable(boolean()),
  min_mslp_hpa: nullable(number({ min: 900, max: 1100 })),
  peak_onshore_wind_ms: nullable(number({ min: 0, max: 80 })),
  peak_onshore_gust_ms: nullable(number({ min: 0, max: 100 })),
  peak_onshore_wind_dir_deg: nullable(number({ min: 0, max: 360 })),
  wind_dir_label: optional(nullable(string({ minLength: 1, maxLength: 4 }))),
  coincident_hw_at: nullable(utcDate()),
  model_run_time: optional(nullable(string({ minLength: 1 }))),
  advisory_text: string({ minLength: 1, maxLength: 300 })
});

export const dunballTideLockSchema = object({
  asset_type: enumValues([DUNBALL_ASSET.asset_type]),
  asset_id: enumValues([DUNBALL_ASSET.asset_id]),
  status: enumValues(TIDE_LOCK_STATES),
  generated_at: utcDate(),
  next_lock: nullable(lockWindowSchema),
  budget: nullable(lockBudgetSchema),
  compound_overtopping_setup: compoundSetupSchema,
  coastal_weather_context: optional(nullable(coastalWeatherContextSchema)),
  constants_version: nullable(string({ minLength: 1 }))
});

// ---------------------------------------------------------------------------
// 3. ksd_tidal_ratchet (#79 / #93 baseline)
// ---------------------------------------------------------------------------
export const RATCHET_TRENDS = Object.freeze(['DRAINING', 'HOLDING', 'RATCHETING_UP', 'INSUFFICIENT_DATA']);
export const RATCHET_CONSENSUS_STATES = Object.freeze([
  'DRAINING',
  'HOLDING',
  'RATCHETING_UP',
  'UNCLEAR',
  'INSUFFICIENT_DATA'
]);

export const ratchetStationCycleSchema = object({
  station_id: enumValues(KSD_STATION_IDS),
  /** Lowest stage between this cycle's lock-open and the next lock-close. null when GAP or FLATLINE. */
  ebb_floor_mAOD: nullable(mAOD()),
  ebb_floor_at: nullable(utcDate()),
  /** ebb_floor(this) - ebb_floor(previous cycle), metres. Negative = draining. null if either missing. */
  dh_ebb_m: nullable(metres()),
  /** Highest stage during the lock window. null when GAP or FLATLINE. */
  lock_peak_mAOD: nullable(mAOD()),
  lock_peak_at: nullable(utcDate()),
  /** lock_peak(this) - lock_peak(previous cycle), metres. */
  dh_peak_m: nullable(metres()),
  quality: enumValues(['OK', 'GAP', 'FLATLINE'])
});

export const ratchetCycleSchema = object({
  cycle_index: number({ min: 0, max: 31, integer: true }),
  lock_close_at: utcDate(),
  lock_open_at: nullable(utcDate()),
  observed_lock_min: nullable(minutes()),
  astronomical_lock_min: nullable(minutes()),
  /** observed - astronomical (min); weather/fluvial excess. null if either missing. */
  lock_excess_min: nullable(signedMinutes()),
  stations: array(ratchetStationCycleSchema, { minLength: 1, maxLength: 2 })
});

export const ratchetSummarySchema = object({
  station_id: enumValues(KSD_STATION_IDS),
  /** Trailing run of cycles with dh_ebb_m >= -non_draining_tolerance_m. null dh breaks the run. */
  consecutive_non_draining_cycles: number({ min: 0, max: 32, integer: true }),
  latest_dh_ebb_m: nullable(metres()),
  trend: enumValues(RATCHET_TRENDS)
});

export const ksdTidalRatchetSchema = object({
  generated_at: utcDate(),
  /** Echoed engine/constants tolerance (m): dh_ebb above -tolerance counts as 'not draining'. */
  non_draining_tolerance_m: number({ min: 0, max: 0.5 }),
  /** #93 baseline capture: cycles accumulated so far vs required before trends are shown. */
  baseline_capture: object({
    status: enumValues(['CAPTURED', 'PENDING_BACKFILL', 'UNAVAILABLE']),
    cycles_captured: number({ min: 0, max: 1000, integer: true }),
    min_cycles_required: number({ min: 1, max: 100, integer: true }),
    first_cycle_at: nullable(utcDate())
  }),
  /** Cross-station (E9094 / E9531) consensus state driving the UI indicator (including UNCLEAR). */
  consensus_trend: enumValues(RATCHET_CONSENSUS_STATES),
  consensus_reason: nullable(string({ minLength: 1, maxLength: 200 })),
  /** Oldest -> newest, at most 8 M2 cycles (~100 h). */
  cycles: array(ratchetCycleSchema, { maxLength: 8 }),
  summary: array(ratchetSummarySchema, { maxLength: 2 }),
  provenance_text: string({ minLength: 1, maxLength: 240 })
});

// ---------------------------------------------------------------------------
// Envelope
// ---------------------------------------------------------------------------
export const tidalIntelligenceSchema = object({
  schema_version: enumValues([TIDAL_INTELLIGENCE_SCHEMA_VERSION]),
  generated_at: utcDate(),
  coastal_nowcast: nullable(coastalNowcastSchema),
  dunball_tide_lock: nullable(dunballTideLockSchema),
  ksd_tidal_ratchet: nullable(ksdTidalRatchetSchema)
});

/** Optional/nullable field to be embedded as `tidal_intelligence` in /api/status and /api/topology. */
export const tidalIntelligenceFieldSchema = optional(tidalIntelligenceSchema);

const ms = (iso) => Date.parse(iso);

function deepScanForExcludedStations(node, path, errors) {
  if (node === null || node === undefined) return;
  if (typeof node === 'string') {
    for (const id of EXCLUDED_STATION_IDS) {
      if (node.includes(id)) errors.push(`${path}: references excluded station ${id} (no Hookbridge tidal peak forecasts, #78)`);
    }
    return;
  }
  if (typeof node !== 'object') return;
  if (Array.isArray(node)) {
    node.forEach((v, i) => deepScanForExcludedStations(v, `${path}[${i}]`, errors));
    return;
  }
  for (const [k, v] of Object.entries(node)) {
    for (const id of EXCLUDED_STATION_IDS) {
      if (k.includes(id)) errors.push(`${path}.${k}: key references excluded station ${id}`);
    }
    deepScanForExcludedStations(v, `${path}.${k}`, errors);
  }
}

function checkNowcast(n, p, errors) {
  const ref = n.reference;
  if (ref.mode === 'PRIMARY' && ref.active_station_id !== COASTAL_REFERENCE_PRIMARY_ID) {
    errors.push(`${p}.reference: mode PRIMARY requires active_station_id ${COASTAL_REFERENCE_PRIMARY_ID}`);
  }
  if (ref.mode === 'FAILOVER') {
    if (ref.active_station_id !== COASTAL_NOWCAST_GAUGE_ID) errors.push(`${p}.reference: mode FAILOVER requires active_station_id ${COASTAL_NOWCAST_GAUGE_ID}`);
    if (ref.primary_health === 'OK') errors.push(`${p}.reference: FAILOVER requires primary_health != OK`);
    if (ref.failover_health !== 'OK') errors.push(`${p}.reference: FAILOVER requires failover_health OK`);
  }
  if (ms(n.expires_at) <= ms(n.generated_at)) errors.push(`${p}.expires_at: must be after generated_at`);

  const hasTargets = n.targets.length > 0;
  if (n.phase === 'PEAK_DETECTED') {
    if (!hasTargets) errors.push(`${p}.targets: PEAK_DETECTED requires at least one target`);
    if (n.ilfracombe.observed_peak_mAOD === null || n.ilfracombe.observed_peak_at === null) {
      errors.push(`${p}.ilfracombe: PEAK_DETECTED requires observed_peak_mAOD and observed_peak_at`);
    }
  } else if (hasTargets) {
    errors.push(`${p}.targets: must be empty unless phase is PEAK_DETECTED (got phase ${n.phase})`);
  }
  if (n.phase === 'UNAVAILABLE' && n.ilfracombe.health === 'OK') {
    errors.push(`${p}.phase: UNAVAILABLE requires ilfracombe.health != OK`);
  }

  // Strip T2 elevated gate consistency
  if (n.elevated) {
    if (n.phase !== 'PEAK_DETECTED') errors.push(`${p}.elevated: requires phase PEAK_DETECTED`);
    if (!n.elevated_reason) errors.push(`${p}.elevated_reason: required when elevated is true`);
    if (!n.elevated_threshold || n.elevated_threshold.observed_value === null) {
      errors.push(`${p}.elevated_threshold: required with non-null observed_value when elevated is true`);
    }
  }
  if (n.phase === 'PEAK_DETECTED' && n.elevated_threshold && n.elevated_threshold.observed_value !== null) {
    const expect = n.elevated_threshold.observed_value >= n.elevated_threshold.threshold_value;
    if (n.elevated !== expect) {
      errors.push(`${p}.elevated (${n.elevated}) must equal elevated_threshold (observed ${n.elevated_threshold.observed_value} >= ${n.elevated_threshold.threshold_value})`);
    }
  }

  const seen = new Set();
  n.targets.forEach((t, i) => {
    const tp = `${p}.targets[${i}]`;
    if (seen.has(t.station_id)) errors.push(`${tp}: duplicate station_id ${t.station_id}`);
    seen.add(t.station_id);
    if (!(t.band_low_mAOD <= t.est_peak_mAOD && t.est_peak_mAOD <= t.band_high_mAOD)) {
      errors.push(`${tp}: expected band_low <= est_peak <= band_high`);
    }
    if (n.ilfracombe.observed_peak_at) {
      const diffMin = (ms(t.est_peak_at) - ms(n.ilfracombe.observed_peak_at)) / 60000;
      if (diffMin < 0) {
        errors.push(`${tp}: est_peak_at precedes the observed Ilfracombe peak (tide propagates up-channel)`);
      } else if (Math.abs(diffMin - t.lead_min) > 1) {
        errors.push(`${tp}.lead_min (${t.lead_min}) must equal est_peak_at - ilfracombe.observed_peak_at (${diffMin.toFixed(1)} min) within 1 min`);
      }
    }
  });
}

function checkBudget(b, p, errors) {
  const sumDur = b.tides.reduce((a, t) => a + t.duration_min, 0) / 60;
  const sumAst = b.tides.reduce((a, t) => a + t.astronomical_min, 0) / 60;
  if (Math.abs(sumDur - b.total_lock_h) > 0.1) errors.push(`${p}.total_lock_h must equal sum(tides.duration_min)/60 within 0.1 h`);
  if (Math.abs(sumAst - b.astronomical_lock_h) > 0.1) errors.push(`${p}.astronomical_lock_h must equal sum(tides.astronomical_min)/60 within 0.1 h`);
  if (Math.abs(b.total_lock_h - b.astronomical_lock_h - b.weather_added_lock_h) > 0.1) errors.push(`${p}: total_lock_h must equal astronomical_lock_h + weather_added_lock_h within 0.1 h`);
  if (Math.abs(b.total_lock_h + b.gravity_discharge_h - b.window_h) > 0.5) errors.push(`${p}: total_lock_h + gravity_discharge_h must equal window_h within 0.5 h`);

  if (b.window_h === 48 && Math.abs(b.total_lock_48h - b.total_lock_h) > 0.1) {
    errors.push(`${p}.total_lock_48h (${b.total_lock_48h}) must equal total_lock_h (${b.total_lock_h}) when window_h is 48`);
  }
  if (b.window_h === 72 && b.total_lock_48h > b.total_lock_h + 0.1) {
    errors.push(`${p}.total_lock_48h (${b.total_lock_48h}) cannot exceed 72h total_lock_h (${b.total_lock_h})`);
  }

  let dayTotal = 0;
  let dayAstro = 0;
  let anyWidenedRange = false;
  b.days.forEach((d, i) => {
    const dp = `${p}.days[${i}]`;
    if (d.day_index !== i) errors.push(`${dp}.day_index must equal array position ${i}`);
    if (d.total_lock_h > 24.1) errors.push(`${dp}.total_lock_h (${d.total_lock_h}) cannot exceed 24 h`);
    if (Math.abs(d.total_lock_h - d.astronomical_lock_h - d.weather_added_lock_h) > 0.1) {
      errors.push(`${dp}: total_lock_h must equal astronomical_lock_h + weather_added_lock_h within 0.1 h`);
    }
    const lowNull = d.storm_range_low_h === null;
    const highNull = d.storm_range_high_h === null;
    if (lowNull !== highNull) {
      errors.push(`${dp}: storm_range_low_h and storm_range_high_h must both be present or both null`);
    } else if (!lowNull) {
      if (!(d.storm_range_low_h <= d.total_lock_h + 0.05 && d.total_lock_h <= d.storm_range_high_h + 0.05)) {
        errors.push(`${dp}: expected storm_range_low_h <= total_lock_h <= storm_range_high_h`);
      }
      if (d.storm_range_high_h > d.total_lock_h) anyWidenedRange = true;
    }
    dayTotal += d.total_lock_h;
    dayAstro += d.astronomical_lock_h;
  });
  if (Math.abs(dayTotal - b.total_lock_h) > 0.2) errors.push(`${p}.days: sum(total_lock_h) (${dayTotal.toFixed(2)}) must equal budget.total_lock_h (${b.total_lock_h})`);
  if (Math.abs(dayAstro - b.astronomical_lock_h) > 0.2) errors.push(`${p}.days: sum(astronomical_lock_h) (${dayAstro.toFixed(2)}) must equal budget.astronomical_lock_h (${b.astronomical_lock_h})`);

  if (b.data_source === 'POL45_PLUS_OPEN_METEO') {
    if (!/open-meteo/i.test(b.attribution) || !/CC BY 4\.0/i.test(b.attribution)) {
      errors.push(`${p}.attribution: must cite Open-Meteo and CC BY 4.0 when data_source is POL45_PLUS_OPEN_METEO`);
    }
  } else {
    if (Math.abs(b.weather_added_lock_h) > 0.05) {
      errors.push(`${p}.weather_added_lock_h: must be 0 when data_source is POL45_ASTRONOMICAL_ONLY`);
    }
    b.tides.forEach((t, i) => {
      if (Math.abs(t.weather_added_min) > 1) {
        errors.push(`${p}.tides[${i}].weather_added_min: must be 0 when data_source is POL45_ASTRONOMICAL_ONLY`);
      }
    });
    b.days.forEach((d, i) => {
      if (Math.abs(d.weather_added_lock_h) > 0.05) {
        errors.push(`${p}.days[${i}].weather_added_lock_h: must be 0 when data_source is POL45_ASTRONOMICAL_ONLY`);
      }
    });
    if (/open-meteo/i.test(b.attribution)) {
      errors.push(`${p}.attribution: must not reference Open-Meteo when data_source is POL45_ASTRONOMICAL_ONLY`);
    }
    if (!/OGL\s*v?3\.0/i.test(b.attribution)) {
      errors.push(`${p}.attribution: must retain UK OGL v3.0 attribution when data_source is POL45_ASTRONOMICAL_ONLY`);
    }
  }

  if (b.storm_tail.widened) {
    if (b.storm_tail.extra_uncertainty_h <= 0) errors.push(`${p}.storm_tail: widened requires extra_uncertainty_h > 0`);
    if (!b.storm_tail.reason) errors.push(`${p}.storm_tail: widened requires a reason`);
    if (!anyWidenedRange) errors.push(`${p}.days: widened storm_tail requires at least one day with storm_range_high_h > total_lock_h`);
  }
}

function checkLock(l, p, errors) {
  if (l.next_lock) {
    const nl = l.next_lock;
    const dur = (ms(nl.end_at) - ms(nl.start_at)) / 60000;
    if (dur <= 0) errors.push(`${p}.next_lock: end_at must be after start_at`);
    else if (Math.abs(dur - nl.duration_min) > 1) errors.push(`${p}.next_lock.duration_min (${nl.duration_min}) must equal end_at - start_at (${dur.toFixed(1)} min) within 1 min`);
    if (nl.duration_uncertainty_min > nl.start_uncertainty_min + nl.end_uncertainty_min + 1) {
      errors.push(`${p}.next_lock.duration_uncertainty_min (${nl.duration_uncertainty_min}) cannot exceed start + end uncertainty`);
    }
    if (l.status === 'TIDE_LOCKED' && !nl.in_progress) {
      errors.push(`${p}.next_lock: status TIDE_LOCKED requires next_lock.in_progress true (or next_lock null if unknown)`);
    }
    if (l.status === 'DISCHARGING' && nl.in_progress) {
      errors.push(`${p}.next_lock: in_progress contradicts status DISCHARGING`);
    }
  }
  if (l.budget) checkBudget(l.budget, `${p}.budget`, errors);

  const c = l.compound_overtopping_setup;
  if (c.advisory_only !== true) errors.push(`${p}.compound_overtopping_setup.advisory_only must be true (no event emission in v2.9.0)`);
  const ids = new Set(c.conditions.map((x) => x.id));
  if (ids.size !== 3 || !COMPOUND_CONDITION_IDS.every((id) => ids.has(id))) {
    errors.push(`${p}.compound_overtopping_setup.conditions: must contain exactly ${COMPOUND_CONDITION_IDS.join(', ')}`);
  }
  for (const cond of c.conditions) {
    const cp = `${p}.compound_overtopping_setup.conditions[${cond.id}]`;
    const evIds = cond.evidence.map((e) => e.id);
    if (cond.id === 'high_antecedent_storage') {
      if (cond.unit !== 'stations') errors.push(`${cp}.unit must be stations`);
      if (cond.window_h !== null) errors.push(`${cp}.window_h must be null for observed antecedent storage`);
      if (cond.data_source !== 'EA_TELEMETRY') errors.push(`${cp}.data_source must be EA_TELEMETRY`);
      for (const id of evIds) if (!ANTECEDENT_STATION_IDS.includes(id)) errors.push(`${cp}.evidence: unexpected id ${id} (allowed ${ANTECEDENT_STATION_IDS.join(', ')})`);
      if (cond.evidence.some((e) => e.unit !== 'mAOD')) errors.push(`${cp}.evidence: units must be mAOD (observed stage only)`);
      if (cond.observed_value !== null && cond.evidence.every((e) => e.met !== null)) {
        const n = cond.evidence.filter((e) => e.met === true).length;
        if (cond.observed_value !== n) errors.push(`${cp}.observed_value (${cond.observed_value}) must equal number of elevated stations (${n})`);
      }
    } else if (cond.id === 'heavy_catchment_rainfall_forecast') {
      if (cond.unit !== 'mm') errors.push(`${cp}.unit must be mm`);
      if (cond.window_h !== 48) errors.push(`${cp}.window_h must be 48 (single canonical 48h scalar rule)`);
      if (!['DEFERRED_MET_OFFICE_DATAHUB', 'MET_OFFICE_DATAHUB_SPOT', 'OPEN_METEO'].includes(cond.data_source)) {
        errors.push(`${cp}.data_source must be MET_OFFICE_DATAHUB_SPOT, DEFERRED_MET_OFFICE_DATAHUB or OPEN_METEO`);
      }
      if (cond.data_source === 'DEFERRED_MET_OFFICE_DATAHUB') {
        if (cond.met !== null) errors.push(`${cp}.met must be null when data_source is DEFERRED_MET_OFFICE_DATAHUB`);
        if (cond.observed_value !== null) errors.push(`${cp}.observed_value must be null when data_source is DEFERRED_MET_OFFICE_DATAHUB`);
      }
      if (cond.data_source === 'MET_OFFICE_DATAHUB_SPOT') {
        if (cond.advisory_only !== true) errors.push(`${cp}.advisory_only must be true for MET_OFFICE_DATAHUB_SPOT rainfall`);
        if (cond.threshold_tier !== 'TIER_4_ADVISORY_HEURISTIC') errors.push(`${cp}.threshold_tier must be TIER_4_ADVISORY_HEURISTIC`);
        if (cond.met !== null) {
          const seen = new Set(evIds);
          if (seen.size !== RAINFALL_FORECAST_CATCHMENT_IDS.length || !RAINFALL_FORECAST_CATCHMENT_IDS.every((id) => seen.has(id))) {
            errors.push(`${cp}.evidence: non-null met requires all 4 zones (${RAINFALL_FORECAST_CATCHMENT_IDS.join(', ')})`);
          }
        }
      }
      for (const id of evIds) if (!RAINFALL_FORECAST_CATCHMENT_IDS.includes(id)) errors.push(`${cp}.evidence: unexpected id ${id} (allowed ${RAINFALL_FORECAST_CATCHMENT_IDS.join(', ')})`);
      if (cond.evidence.some((e) => e.unit !== 'mm')) errors.push(`${cp}.evidence: units must be mm`);
      const vals = cond.evidence.map((e) => e.value).filter((v) => v !== null);
      if ((cond.data_source === 'OPEN_METEO' || cond.data_source === 'MET_OFFICE_DATAHUB_SPOT') && cond.observed_value !== null && vals.length > 0 && Math.abs(cond.observed_value - Math.max(...vals)) > 0.1) {
        errors.push(`${cp}.observed_value (${cond.observed_value}) must equal max 48h catchment forecast (${Math.max(...vals)})`);
      }
    } else if (cond.id === 'restricted_tidal_exit') {
      if (cond.unit !== 'h') errors.push(`${cp}.unit must be h`);
      if (cond.window_h !== 48) errors.push(`${cp}.window_h must be 48`);
      if (cond.data_source !== 'POL45_ASTRONOMICAL_ONLY' && cond.data_source !== 'POL45_PLUS_OPEN_METEO') {
        errors.push(`${cp}.data_source must be POL45_ASTRONOMICAL_ONLY or POL45_PLUS_OPEN_METEO`);
      }
      if (l.budget && cond.data_source !== l.budget.data_source) {
        errors.push(`${cp}.data_source (${cond.data_source}) must match budget.data_source (${l.budget.data_source})`);
      }
      if (cond.observed_value !== null && l.budget && Math.abs(cond.observed_value - l.budget.total_lock_48h) > 0.1) {
        errors.push(`${cp}.observed_value (${cond.observed_value}) must equal budget.total_lock_48h (${l.budget.total_lock_48h})`);
      }
    }
    if (cond.evidence.some((e) => e.met === null) && cond.met !== null) {
      errors.push(`${cp}.met must be null when any evidence item has met === null`);
    }
    if (cond.met !== null && cond.observed_value === null) errors.push(`${cp}: met requires observed_value`);
    if (cond.met !== null && cond.observed_value !== null && cond.met !== (cond.observed_value >= cond.threshold_value)) {
      errors.push(`${cp}.met must equal (observed_value >= threshold_value)`);
    }
  }
  const metTrue = c.conditions.filter((x) => x.met === true).length;
  const anyNull = c.conditions.some((x) => x.met === null);
  if (c.met_count !== metTrue) errors.push(`${p}.compound_overtopping_setup.met_count (${c.met_count}) must equal number of conditions with met === true (${metTrue})`);
  if (c.data_complete === anyNull) errors.push(`${p}.compound_overtopping_setup.data_complete must be ${!anyNull}`);
  if (c.flag !== (metTrue === 3)) errors.push(`${p}.compound_overtopping_setup.flag must be true iff all 3 conditions are met`);
  if (c.watch_active !== undefined && c.watch_active !== null) {
    const ant = c.conditions.find((x) => x.id === 'high_antecedent_storage');
    const exit = c.conditions.find((x) => x.id === 'restricted_tidal_exit');
    const expectWatch = ant?.met === true && exit?.met === true;
    if (c.watch_active !== expectWatch) {
      errors.push(`${p}.compound_overtopping_setup.watch_active (${c.watch_active}) must equal (high_antecedent_storage.met === true && restricted_tidal_exit.met === true)`);
    }
  }

  const cw = l.coastal_weather_context;
  if (cw) {
    const wp = `${p}.coastal_weather_context`;
    if (cw.advisory_only !== true) errors.push(`${wp}.advisory_only must be true`);
    if (cw.surge_weather_risk === true) {
      if (cw.coincident_hw_at === null) errors.push(`${wp}: surge_weather_risk true requires coincident_hw_at`);
      if (cw.min_mslp_hpa === null) errors.push(`${wp}: surge_weather_risk true requires min_mslp_hpa`);
      if (cw.peak_onshore_wind_ms === null && cw.peak_onshore_gust_ms === null) {
        errors.push(`${wp}: surge_weather_risk true requires an onshore wind or gust value`);
      }
    }
    if (cw.surge_weather_risk === null && (cw.min_mslp_hpa !== null || cw.peak_onshore_wind_ms !== null || cw.coincident_hw_at !== null)) {
      errors.push(`${wp}: surge_weather_risk null (forecast unavailable) requires null weather values`);
    }
    // Advisory context never alters the astronomical lock budget ([RULE-CALC-01]).
    if (l.budget && l.budget.data_source === 'POL45_ASTRONOMICAL_ONLY' && Math.abs(l.budget.weather_added_lock_h) > 0.05) {
      errors.push(`${wp}: coastal weather context must not add weather lock hours to a POL45_ASTRONOMICAL_ONLY budget`);
    }
  }
}

function checkRatchet(r, p, errors) {
  const tol = r.non_draining_tolerance_m;
  r.cycles.forEach((cy, i) => {
    const cp = `${p}.cycles[${i}]`;
    if (cy.cycle_index !== i) errors.push(`${cp}.cycle_index must equal array position ${i} (oldest -> newest)`);
    if (cy.lock_open_at && ms(cy.lock_open_at) <= ms(cy.lock_close_at)) errors.push(`${cp}: lock_open_at must be after lock_close_at`);
    if (cy.observed_lock_min !== null && cy.astronomical_lock_min !== null) {
      if (cy.lock_excess_min === null || Math.abs(cy.lock_excess_min - (cy.observed_lock_min - cy.astronomical_lock_min)) > 1) {
        errors.push(`${cp}.lock_excess_min must equal observed_lock_min - astronomical_lock_min`);
      }
    } else if (cy.lock_excess_min !== null) {
      errors.push(`${cp}.lock_excess_min must be null when observed or astronomical lock minutes are missing`);
    }
    cy.stations.forEach((s, j) => {
      const sp = `${cp}.stations[${j}]`;
      if (s.quality === 'GAP' || s.quality === 'FLATLINE') {
        if (s.ebb_floor_mAOD !== null) errors.push(`${sp}: quality ${s.quality} requires null ebb_floor_mAOD`);
        if (s.lock_peak_mAOD !== null) errors.push(`${sp}: quality ${s.quality} requires null lock_peak_mAOD`);
      }
      const prev = i > 0 ? r.cycles[i - 1].stations.find((x) => x.station_id === s.station_id) : null;
      const expectEbb = prev && prev.ebb_floor_mAOD !== null && s.ebb_floor_mAOD !== null ? s.ebb_floor_mAOD - prev.ebb_floor_mAOD : null;
      if (expectEbb === null ? s.dh_ebb_m !== null : (s.dh_ebb_m === null || Math.abs(s.dh_ebb_m - expectEbb) > 0.006)) {
        errors.push(`${sp}.dh_ebb_m must equal ebb_floor - previous cycle ebb_floor (${expectEbb === null ? 'null' : expectEbb.toFixed(3)})`);
      }
      const expectPk = prev && prev.lock_peak_mAOD !== null && s.lock_peak_mAOD !== null ? s.lock_peak_mAOD - prev.lock_peak_mAOD : null;
      if (expectPk === null ? s.dh_peak_m !== null : (s.dh_peak_m === null || Math.abs(s.dh_peak_m - expectPk) > 0.006)) {
        errors.push(`${sp}.dh_peak_m must equal lock_peak - previous cycle lock_peak (${expectPk === null ? 'null' : expectPk.toFixed(3)})`);
      }
    });
  });

  const byId = new Map();
  for (const s of r.summary) {
    byId.set(s.station_id, s.trend);
    let run = 0;
    for (let i = r.cycles.length - 1; i >= 0; i--) {
      const st = r.cycles[i].stations.find((x) => x.station_id === s.station_id);
      if (st && st.dh_ebb_m !== null && st.dh_ebb_m >= -tol) run++;
      else break;
    }
    let risingRun = 0;
    for (let i = r.cycles.length - 1; i >= 0; i--) {
      const st = r.cycles[i].stations.find((x) => x.station_id === s.station_id);
      if (st && st.dh_ebb_m !== null && st.dh_ebb_m > tol) risingRun++;
      else break;
    }
    if (s.consecutive_non_draining_cycles !== run) {
      errors.push(`${p}.summary[${s.station_id}].consecutive_non_draining_cycles (${s.consecutive_non_draining_cycles}) must equal recomputed trailing run (${run})`);
    }
    if (s.trend === 'RATCHETING_UP' && risingRun < 2) {
      errors.push(`${p}.summary[${s.station_id}]: RATCHETING_UP requires >= 2 consecutive rising cycles (dh_ebb_m > non_draining_tolerance_m)`);
    }
  }
  if (r.baseline_capture.status !== 'CAPTURED' && r.summary.some((s) => s.trend !== 'INSUFFICIENT_DATA')) {
    errors.push(`${p}.summary: trend must be INSUFFICIENT_DATA until baseline_capture.status is CAPTURED`);
  }

  let expectedConsensus = 'INSUFFICIENT_DATA';
  if (r.baseline_capture.status === 'CAPTURED') {
    const tA = byId.get('E9094') ?? 'INSUFFICIENT_DATA';
    const tB = byId.get('E9531') ?? 'INSUFFICIENT_DATA';
    if (tA === 'INSUFFICIENT_DATA' && tB === 'INSUFFICIENT_DATA') {
      expectedConsensus = 'INSUFFICIENT_DATA';
    } else if (tA !== 'INSUFFICIENT_DATA' && tA === tB) {
      expectedConsensus = tA;
    } else {
      expectedConsensus = 'UNCLEAR';
    }
  }
  if (r.consensus_trend !== expectedConsensus) {
    errors.push(`${p}.consensus_trend (${r.consensus_trend}) must equal cross-station consensus (${expectedConsensus})`);
  }
}

/**
 * Validates a `tidal_intelligence` block (schema + cross-field invariants + governance scans).
 * @param {any} block
 * @param {string} [path]
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateTidalIntelligence(block, path = 'tidal_intelligence') {
  if (!block || typeof block !== 'object') {
    return { valid: false, errors: [`${path}: must be a non-null object`] };
  }
  const res = validate(tidalIntelligenceSchema, block, path);
  const errors = [...res.errors];
  if (res.valid) {
    if (block.coastal_nowcast) checkNowcast(block.coastal_nowcast, `${path}.coastal_nowcast`, errors);
    if (block.dunball_tide_lock) checkLock(block.dunball_tide_lock, `${path}.dunball_tide_lock`, errors);
    if (block.ksd_tidal_ratchet) checkRatchet(block.ksd_tidal_ratchet, `${path}.ksd_tidal_ratchet`, errors);
  }
  errors.push(...assertNoForbiddenKeys(block, TIDAL_INTELLIGENCE_FORBIDDEN_KEYS, path));
  // Hookbridge tidal peak forecasts are out of scope: scan coastal_nowcast only.
  if (block.coastal_nowcast) deepScanForExcludedStations(block.coastal_nowcast, `${path}.coastal_nowcast`, errors);
  return { valid: errors.length === 0, errors };
}

/**
 * [RULE-PAR-01] Parity + cross-field check between the two endpoint payloads.
 * Both must carry deep-equal `tidal_intelligence`, and /api/status
 * `global_status.is_tide_locked` must agree with `dunball_tide_lock.status`.
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function assertTidalIntelligenceParity(statusPayload, topologyPayload) {
  const errors = [];
  const a = statusPayload?.tidal_intelligence ?? null;
  const b = topologyPayload?.tidal_intelligence ?? null;
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    errors.push('tidal_intelligence differs between /api/status and /api/topology (RULE-PAR-01)');
  }
  const lock = a?.dunball_tide_lock;
  if (lock && typeof statusPayload?.global_status?.is_tide_locked === 'boolean') {
    if ((lock.status === 'TIDE_LOCKED') !== statusPayload.global_status.is_tide_locked) {
      errors.push('global_status.is_tide_locked disagrees with tidal_intelligence.dunball_tide_lock.status');
    }
  }
  return { valid: errors.length === 0, errors };
}
