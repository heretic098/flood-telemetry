/**
 * Hydrological Registry, Station Datums, Provenance, Thresholds, Assets & Area Profiles
 * Single Source of Truth ([RULE-SSOT-01])
 */

export { escapeHTML, escapeAttr, formatHeadDelta } from "../modules/dom_utils.js";
import { STAGE_PLAUSIBILITY_MIN_M, STAGE_PLAUSIBILITY_MAX_M } from "../contracts/ea_telemetry_schema.js";
export { STAGE_PLAUSIBILITY_MIN_M, STAGE_PLAUSIBILITY_MAX_M };
import areaProfilesJson from "../config/area_profiles.json" with { type: "json" };

export function getSeasonalRegime(date = new Date()) {
  const month = date.getMonth(); // 0-indexed: 0 = Jan, 3 = Apr, 9 = Oct, 11 = Dec
  const day = date.getDate();

  let isSummer = false;
  if (month > 3 && month < 9) {
    // May, June, July, August, September
    isSummer = true;
  } else if (month === 3 && day >= 15) {
    // April 15 – April 30
    isSummer = true;
  } else if (month === 9 && day <= 15) {
    // October 1 – October 15
    isSummer = true;
  }

  return {
    isSummer,
    name: isSummer ? "Summer Penning Regime" : "Winter Flood Regime",
    icon: isSummer ? "☀️" : "❄️",
    label: isSummer ? "☀️ SUMMER PENNING REGIME (Apr 15 - Oct 15)" : "❄️ WINTER FLOOD REGIME (Oct 16 - Apr 14)"
  };
}


/**
 * Canonical survey-date crest history by station/asset ID ([RULE-THRESH-01]).
 * Mirrors `crest_history` in `src/js/config/catchments/somerset.json` so isomorphic callers
 * (`getActiveCrestHeight(stationId, timestampIso)`) work identically in Node and browser.
 */
export const SPILLWAY_CREST_HISTORY = Object.freeze({
  '52118': Object.freeze([
    Object.freeze({ valid_from: '1970-01-01T00:00:00Z', valid_to: '2021-09-30T23:59:59Z', crest_mAOD: 7.45, notes: 'Pre-SRA Upgrade Baseline' }),
    Object.freeze({ valid_from: '2021-10-01T00:00:00Z', valid_to: null, crest_mAOD: 7.45, notes: 'EA Survey Baseline (Post-Phase 1 Works)' })
  ]),
  '52158': Object.freeze([
    Object.freeze({ valid_from: '1970-01-01T00:00:00Z', valid_to: '2014-04-30T23:59:59Z', crest_mAOD: 7.70, notes: 'Pre-2014 Flood Wall Profile' }),
    Object.freeze({ valid_from: '2014-05-01T00:00:00Z', valid_to: null, crest_mAOD: 7.80, notes: 'Post-2014 EA Raising & Parrett Levee Strengthening' })
  ]),
  '52157': Object.freeze([
    Object.freeze({ valid_from: '1970-01-01T00:00:00Z', valid_to: '2022-08-31T23:59:59Z', crest_mAOD: 7.30, notes: 'Pre-SRA Capacity Scheme' }),
    Object.freeze({ valid_from: '2022-09-01T00:00:00Z', valid_to: null, crest_mAOD: 7.30, notes: 'SRA / EA Greylake Relief Channel Upgrade' })
  ]),
  athelney_spillway: Object.freeze([
    Object.freeze({ valid_from: '1970-01-01T00:00:00Z', valid_to: null, crest_mAOD: 7.35, notes: 'Standard Hydraulic Profile' })
  ])
});

/**
 * Resolves the effective spillway crest height (mAOD) for a given date/timestamp.
 * Accepts either a spillway config object (containing `crest_history`) or a canonical
 * station/asset ID string (`'52118'`, `'52158'`, `'52157'`, `'athelney_spillway'`, etc.).
 * Falls back to `baseline_crest_mAOD`, registry `crest_elevation_mAOD`, or `fallbackCrest`.
 */
export function getActiveCrestHeight(spillwayConfigOrId, timestamp = new Date(), fallbackCrest = 7.45) {
  if (!spillwayConfigOrId) return fallbackCrest;

  let spillwayConfig = spillwayConfigOrId;
  let resolvedFallback = fallbackCrest;
  if (typeof spillwayConfigOrId === 'string') {
    const key = spillwayConfigOrId.trim();
    const assetAlias = {
      hookbridge: '52118',
      baltmoor_wall: '52158',
      beer_wall: '52157'
    };
    const canonicalKey = assetAlias[key] || key;
    const history = SPILLWAY_CREST_HISTORY[canonicalKey] || SPILLWAY_CREST_HISTORY[key] || null;
    const reg = STATION_REGISTRY[canonicalKey] || STATION_REGISTRY[key] || null;
    const assetDef = ASSET_DEFINITIONS?.[key] || null;
    resolvedFallback = reg?.crest_elevation_mAOD ?? assetDef?.crest_elevation_mAOD ?? fallbackCrest;
    if (!history) {
      return resolvedFallback;
    }
    spillwayConfig = {
      baseline_crest_mAOD: resolvedFallback,
      crest_history: history
    };
  }

  const timeMs = new Date(timestamp).getTime();
  if (isNaN(timeMs)) return spillwayConfig.baseline_crest_mAOD || resolvedFallback;

  if (Array.isArray(spillwayConfig.crest_history) && spillwayConfig.crest_history.length > 0) {
    const match = spillwayConfig.crest_history.find(entry => {
      const fromMs = new Date(entry.valid_from).getTime();
      if (isNaN(fromMs)) return false;

      let toMs = Infinity;
      if (entry.valid_to) {
        const parsedTo = new Date(entry.valid_to).getTime();
        toMs = isNaN(parsedTo) ? Infinity : parsedTo;
      }

      return timeMs >= fromMs && timeMs <= toMs;
    });

    if (match && typeof match.crest_mAOD === 'number' && !isNaN(match.crest_mAOD)) {
      return match.crest_mAOD;
    }
  }

  return spillwayConfig.baseline_crest_mAOD || resolvedFallback;
}

/**
 * Detects the active catchment ID from a location object, URL string, or pathname.
 * Precedence:
 * 1. Query parameter ?catchment=<id>
 * 2. URL path /<id> (e.g. /somerset or /fens)
 * 3. Default fallback: 'somerset'
 */
export function getActiveCatchmentId(inputLocation) {
  let searchStr = '';
  let pathStr = '';

  if (typeof inputLocation === 'string') {
    try {
      const parsed = new URL(inputLocation, 'http://localhost');
      searchStr = parsed.search;
      pathStr = parsed.pathname;
    } catch {
      pathStr = inputLocation;
    }
  } else if (inputLocation && typeof inputLocation === 'object') {
    searchStr = inputLocation.search || '';
    pathStr = inputLocation.pathname || '';
  } else if (typeof window !== 'undefined' && window.location) {
    searchStr = window.location.search;
    pathStr = window.location.pathname;
  }

  if (searchStr) {
    const params = new URLSearchParams(searchStr);
    const paramCatchment = params.get('catchment');
    if (paramCatchment && paramCatchment.trim()) {
      return paramCatchment.trim().toLowerCase();
    }
  }

  if (pathStr) {
    const segments = pathStr.split('/').filter(Boolean);
    if (segments.length > 0) {
      const first = segments[0].toLowerCase();
      const nonCatchments = ['api', 'css', 'js', 'index.html', 'methodology.html'];
      if (!nonCatchments.includes(first) && !first.endsWith('.html')) {
        return first;
      }
    }
  }

  return 'somerset';
}

/**
 * Canonical sub-catchment enum for Milestone 13 (#85 / #100).
 * Used by ASSET_DEFINITIONS, telemetry_events, causal_changelog_events, and PATCH_PROFILES.
 */
export const CANONICAL_CATCHMENT_IDS = Object.freeze([
  'tone',
  'parrett',
  'yeo_isle',
  'sowy_ksd',
  'estuary',
  'brue_sheppey',
  'axe_cheddar'
]);

/**
 * Dynamically loads catchment configuration by ID via API endpoint with file fallback.
 */
export async function loadCatchmentConfig(catchmentId = 'somerset', fetchFn = globalThis.fetch) {
  const activeId = catchmentId || 'somerset';

  if (!fetchFn) return null;

  try {
    const res = await fetchFn(`/api/catchments/${activeId}`);
    if (res && res.ok) {
      return await res.json();
    }
  } catch (err) {
    // API endpoint unavailable, try direct static config file
  }

  try {
    const res = await fetchFn(`/js/config/catchments/${activeId}.json`);
    if (res && res.ok) {
      return await res.json();
    }
  } catch (err) {
    // Direct file unavailable
  }

  try {
    const res = await fetchFn('/js/config/hydro_config.json');
    if (res && res.ok) {
      return await res.json();
    }
  } catch (err) {
    // Fallback unavailable
  }

  return null;
}

/**
 * 4-Tier Provenance Classification Taxonomy
 * Strictly separates surveyed physical geometry, official agency plans,
 * EA statistical envelopes, and platform-derived heuristics.
 */
export const PROVENANCE_TIERS = {
  TIER_1_SURVEYED: { tier: 1, code: 'SURVEYED', label: 'Surveyed', icon: '📐', description: 'Fixed physical civil geometry from official EA/SRA asset surveys' },
  TIER_2_AGENCY_PLAN: { tier: 2, code: 'AGENCY_PLAN', label: 'Agency Plan', icon: '📋', description: 'Statutory EA / Somerset Council Trigger Point Plan threshold' },
  TIER_3_EA_TYPICAL: { tier: 3, code: 'EA_TYPICAL', label: 'EA Typical', icon: '📊', description: 'Calibrated from official EA stageScale.typicalRangeHigh historical envelope' },
  TIER_4_DERIVED: { tier: 4, code: 'DERIVED', label: 'Derived', icon: '⚙️', description: 'Platform-derived operational heuristic or safety buffer' }
};

/**
 * Canonical 29-Station Hydrological Network Registry
 * Authoritative single source of truth for all network assets, geodetic datums,
 * structural taxonomy classes, alert thresholds, and calm baseflow fallbacks.
 */
export const STATION_REGISTRY = {
  '52108': {
    id: '52108',
    name: 'Greenham (Upper Tone)',
    river: 'River Tone',
    catchment: 'tone',
    driving_rainfall_zones: Object.freeze(['tone_upland']),
    node_type: 'gauge',
    measure_id: '52108-level-stage-i-15_min-mASD',
    alt_measure_ids: ['52108-level-stage-i-15_min-m'],
    datum_offset_mAOD: 75.69,
    baseline_invert_mAOD: 75.72,
    alert_level_mAOD: 76.99,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 76.14,
    downstream_node_id: '52109',
    has_sparkline: true,
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+75.69m ODN)' },
      invert: { tier: 1, label: 'Surveyed Bed Invert', authority: 'EA Tone Channel Bed Survey' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh (1.30m stage)' }
    }
  },
  '52109': {
    id: '52109',
    name: 'Bishops Hull (Mid Tone)',
    river: 'River Tone',
    catchment: 'tone',
    driving_rainfall_zones: Object.freeze(['tone_upland']),
    node_type: 'gauge',
    measure_id: '52109-level-stage-i-15_min-mASD',
    alt_measure_ids: ['52109-level-stage-i-15_min-m'],
    datum_offset_mAOD: 16.58,
    baseline_invert_mAOD: 16.60,
    alert_level_mAOD: 17.48,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 16.93,
    downstream_node_id: '52111',
    has_sparkline: true,
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+16.58m ODN)' },
      invert: { tier: 1, label: 'Surveyed Bed Invert', authority: 'EA Tone Channel Bed Survey' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh (0.90m stage)' }
    }
  },
  '52111': {
    id: '52111',
    name: 'Taunton Market',
    river: 'River Tone',
    catchment: 'tone',
    driving_rainfall_zones: Object.freeze(['tone_upland']),
    node_type: 'gauge',
    measure_id: '52111-level-stage-i-15_min-mASD',
    alt_measure_ids: ['52111-level-stage-i-15_min-m'],
    datum_offset_mAOD: 12.47,
    baseline_invert_mAOD: 12.67,
    alert_level_mAOD: 14.24,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 13.12,
    downstream_node_id: '52162',
    has_sparkline: true,
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+12.47m ODN)' },
      invert: { tier: 1, label: 'Surveyed Bed Invert', authority: 'EA Tone Channel Bed Survey' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh (1.77m stage)' }
    }
  },
  '52162': {
    id: '52162',
    name: 'Bathpool Outfall',
    river: 'River Tone',
    catchment: 'tone',
    driving_rainfall_zones: Object.freeze(['tone_upland']),
    node_type: 'gauge',
    measure_id: '52162-level-stage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: 7.50,
    ground_elevation_mAOD: 7.50,
    alert_level_mAOD: 9.50,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 7.54,
    downstream_node_id: '52118',
    has_sparkline: true,
    provenance: {
      datum: { tier: 1, label: 'Direct mAOD Sensor', authority: 'EA Telemetry Stream (0.00m offset)' },
      invert: { tier: 1, label: 'Surveyed Bed Invert', authority: 'EA Channel Bed Survey' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA Typical High Flood Stage' }
    }
  },
  '52118': {
    id: '52118',
    name: 'Hookbridge Spillway / Currymoor PS',
    river: 'River Tone',
    catchment: 'tone',
    driving_rainfall_zones: Object.freeze(['tone_upland', 'moors_lowland']),
    node_type: 'spillway',
    measure_id: '52118-level-stage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: 3.30,
    alert_level_mAOD: 7.15,
    crest_elevation_mAOD: 7.45,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 4.50,
    downstream_node_id: '52158',
    diverts_to_node_id: '52127',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3073',
    provenance: {
      crest: { tier: 1, label: 'Surveyed Concrete Crest', authority: 'EA Asset Survey / SRA 2014 Benchmark (7.45m ODN)' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh' },
      invert: { tier: 1, label: 'Surveyed Bed Invert', authority: 'EA Tone Channel Bed Invert' },
      near_crest: { tier: 4, label: 'Platform 15cm Buffer', authority: 'Platform Heuristic (15cm Pre-Warning)' }
    }
  },
  '52127': {
    id: '52127',
    name: 'Curry Moor Basin',
    river: 'Curry Moor Basin',
    catchment: 'tone',
    driving_rainfall_zones: Object.freeze(['tone_upland', 'moors_lowland']),
    node_type: 'polder_basin',
    measure_id: '52127-level-stage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: 2.10,
    ground_elevation_mAOD: 2.10,
    alert_level_mAOD: 6.50,
    crest_elevation_mAOD: 7.45,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 4.47,
    downstream_node_id: 'currymoor_ps',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3064',
    provenance: {
      crest: { tier: 1, label: 'Hookbridge Inflow Crest', authority: 'EA Surveyed Broad-Crested Weir (7.45m ODN)' },
      alert: { tier: 3, label: 'EA Typical High Stage', authority: 'EA stageScale High Envelope' },
      ground: { tier: 1, label: 'Surveyed Basin Floor', authority: 'EA Moor Topography Survey (2.10m ODN)' },
      operational: { tier: 2, label: 'EA Trigger Point Plan', authority: 'EA Somerset Levels Trigger Point Plan (Currymoor PS 5.80m/6.10m)' }
    }
  },
  '52116': {
    id: '52116',
    name: 'Chiselborough (Upper Parrett)',
    river: 'River Parrett',
    catchment: 'parrett',
    driving_rainfall_zones: Object.freeze(['parrett_upland']),
    node_type: 'gauge',
    measure_id: '52116-level-stage-i-15_min-m',
    alt_measure_ids: ['52116-level-stage-i-15_min-mASD'],
    datum_offset_mAOD: 20.70,
    baseline_invert_mAOD: 20.70,
    alert_level_mAOD: 22.50,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 20.75,
    downstream_node_id: '52119',
    has_sparkline: true,
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+20.70m ODN)' },
      invert: { tier: 1, label: 'Surveyed Bed Invert', authority: 'EA Parrett Channel Bed Survey' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh (1.80m stage)' }
    }
  },
  '52119': {
    id: '52119',
    name: 'Gaw Bridge (Mid Parrett)',
    river: 'River Parrett',
    catchment: 'parrett',
    driving_rainfall_zones: Object.freeze(['parrett_upland']),
    node_type: 'gauge',
    measure_id: '52119-level-stage-i-15_min-mASD',
    alt_measure_ids: ['52119-level-stage-i-15_min-m'],
    datum_offset_mAOD: 10.00,
    baseline_invert_mAOD: 10.16,
    alert_level_mAOD: 12.80,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 10.42,
    downstream_node_id: '52233',
    has_sparkline: true,
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+10.00m ODN)' },
      invert: { tier: 1, label: 'Surveyed Bed Invert', authority: 'EA Parrett Channel Bed Survey' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh (2.80m stage)' }
    }
  },
  '52120': {
    id: '52120',
    name: 'Huish Episcopi PS (River Yeo)',
    river: 'River Yeo',
    catchment: 'tributaries',
    driving_rainfall_zones: Object.freeze(['parrett_upland']),
    node_type: 'gauge',
    measure_id: '52120-level-stage-i-15_min-mASD',
    alt_measure_ids: ['52120-level-stage-i-15_min-m'],
    datum_offset_mAOD: 5.000,
    baseline_invert_mAOD: 5.80,
    alert_level_mAOD: 8.48,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 6.68,
    downstream_node_id: '52233',
    upstream_tributaries: ['52121', '52130', '52117', '52113', '52112'],
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3071',
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+5.00m ODN)' },
      invert: { tier: 1, label: 'Surveyed Bed Invert', authority: 'EA River Yeo Bed Survey' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh (3.48m stage)' },
      operational: { tier: 2, label: 'EA Operating Rules', authority: 'EA Huish Episcopi PS Receiving River Cut-off Interlock at 8.20m AOD' }
    }
  },
  '52153': {
    id: '52153',
    name: 'Midelney (River Isle)',
    river: 'River Isle',
    catchment: 'tributaries',
    driving_rainfall_zones: Object.freeze(['isle_upland']),
    node_type: 'gauge',
    measure_id: '52153-level-stage-i-15_min-mASD',
    alt_measure_ids: ['52153-level-stage-i-15_min-m'],
    datum_offset_mAOD: 5.185,
    baseline_invert_mAOD: 5.50,
    alert_level_mAOD: 8.20,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 6.63,
    downstream_node_id: '52233',
    upstream_tributaries: ['52115', '52114'],
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3380',
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+5.185m ODN)' },
      invert: { tier: 1, label: 'Surveyed Bed Invert', authority: 'EA River Isle Bed Survey' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh (3.01m stage)' },
      operational: { tier: 2, label: 'FSA Operating Strategy', authority: 'West Moor FSA Duty Pumping (6.70m) & Reverse Headlock (8.20m)' }
    }
  },
  '52233': {
    id: '52233',
    name: "Monk's Leaze Clyse (Upstream)",
    river: 'River Parrett',
    catchment: 'parrett',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'isle_upland']),
    node_type: 'clyse_gate',
    measure_id: '52233-level-stage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: 4.20,
    sill_elevation_mAOD: 4.20,
    headwall_elevation_mAOD: 6.70,
    diversion_trigger_mAOD: 7.20,
    alert_level_mAOD: 7.90,
    crest_elevation_mAOD: undefined,
    fallback_stage_mAOD: 6.73,
    downstream_node_id: '52125',
    diverts_to_node_id: '52234',
    has_sparkline: true,
    ea_link: 'https://environment.data.gov.uk/flood-monitoring/id/stations/52233.html',
    provenance: {
      sill: { tier: 1, label: 'Surveyed Clyse Sill', authority: 'EA Surveyed Intake Sill of Sowy Relief Channel (4.20m ODN; Headwall 6.70m ODN)' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh' },
      operational: { tier: 2, label: 'EA Operating Protocol', authority: 'EA Sowy Protocol: Clyse diversion trigger 7.20m AOD; Allermoor Spillway assumed to spill at about the same Parrett stage as Beasley\'s Spillway (7.50m AOD proxy; Allermoor\'s own crest level is not published), curtailing upstream tributary pumping (Huish Episcopi, Midelney & Long Load)' }
    }
  },
  '52158': {
    id: '52158',
    name: 'Baltmoor Wall (Burrowbridge Confluence)',
    river: 'Saltmoor Main Drain',
    catchment: 'parrett',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'tone_upland', 'moors_lowland']),
    node_type: 'spillway',
    measure_id: '52158-level-stage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: 3.50,
    typical_range_low_mAOD: 3.55,
    typical_range_high_mAOD: 3.97,
    quiet_water_min_mAOD: 3.30,
    quiet_water_max_mAOD: 4.30,
    alert_level_mAOD: 7.50,
    crest_elevation_mAOD: 7.80,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 3.78,
    downstream_node_id: '52124',
    diverts_to_node_id: '52159',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3400',
    provenance: {
      crest: { tier: 1, label: 'Surveyed Levee Defence', authority: 'EA Surveyed Armoured Clay Embankment (7.80m ODN)' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale typical envelope' },
      invert: { tier: 1, label: 'Surveyed Bed Invert', authority: 'EA Parrett Channel Invert at Burrowbridge' },
      near_crest: { tier: 4, label: 'Platform 15cm Buffer', authority: 'Platform Heuristic (15cm Pre-Warning)' }
    }
  },
  '52159': {
    id: '52159',
    name: 'Northmoor Basin',
    river: 'Northmoor Basin',
    catchment: 'parrett',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'tone_upland', 'moors_lowland']),
    node_type: 'polder_basin',
    measure_id: '52159-level-stage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: 1.80,
    ground_elevation_mAOD: 1.80,
    alert_level_mAOD: 3.80,
    crest_elevation_mAOD: 7.80,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 3.17,
    downstream_node_id: 'saltmoor_ps',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3415',
    provenance: {
      crest: { tier: 1, label: 'Baltmoor Levee Defence', authority: 'EA Surveyed Armoured Clay Embankment (7.80m ODN)' },
      alert: { tier: 3, label: 'EA High Storage Threshold', authority: 'EA High Storage Warning' },
      ground: { tier: 1, label: 'Surveyed Basin Floor', authority: 'EA Moor Topography Survey (1.80m ODN)' },
      operational: { tier: 2, label: 'EA Trigger Point Plan', authority: 'EA Somerset Levels Trigger Point Plan (Northmoor/Saltmoor PS 4.80m/5.20m)' }
    }
  },
  '52124': {
    id: '52124',
    name: 'West Quay Bridgwater',
    river: 'River Parrett',
    catchment: 'parrett',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'tone_upland', 'moors_lowland']),
    node_type: 'gauge',
    measure_id: '52124-level-tidal_level-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: 0.50,
    alert_level_mAOD: 6.10,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 3.10,
    downstream_node_id: '52163',
    has_sparkline: true,
    provenance: {
      datum: { tier: 1, label: 'Direct mAOD Sensor', authority: 'EA Telemetry Stream (0.00m offset)' },
      invert: { tier: 1, label: 'Estuarine Bed Invert', authority: 'EA Tidal Parrett Bed Survey' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh (High Tide Alert)' }
    }
  },
  '52163': {
    id: '52163',
    name: 'Dunball Tidal Outfall',
    river: 'Parrett Estuary',
    catchment: 'parrett',
    driving_rainfall_zones: Object.freeze(['moors_lowland', 'parrett_upland', 'tone_upland']),
    node_type: 'tidal_outfall',
    measure_id: '52163-level-tidal_level-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: -1.50,
    alert_level_mAOD: 6.50,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 0.84,
    downstream_node_id: 'sea_outfall',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/9129',
    provenance: {
      datum: { tier: 1, label: 'Direct mAOD Sensor', authority: 'EA Telemetry Stream (0.00m offset)' },
      invert: { tier: 1, label: 'Outfall Apron Invert', authority: 'EA Surveyed Sea Outfall Invert (-1.50m ODN)' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA Storm Surge Alert Level' },
      operational: { tier: 4, label: 'Hydrostatic Balance', authority: 'Platform Differential Head Check (Sea vs Inland KSD)' }
    }
  },
  '52234': {
    id: '52234',
    name: "Monk's Leaze Clyse (Downstream Sowy)",
    river: 'Sowy Relief Channel',
    catchment: 'sowy_ksd',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'isle_upland', 'moors_lowland']),
    node_type: 'gauge',
    measure_id: '52234-level-downstage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: 4.20,
    typical_range_low_mAOD: 6.01,
    typical_range_high_mAOD: 7.41,
    expected_quiet_ponding_min_mAOD: 5.50,
    expected_quiet_ponding_max_mAOD: 7.41,
    expected_quiet_ponding_max_hours: 72,
    alert_level_mAOD: 7.60,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 6.72,
    downstream_node_id: '52157',
    has_sparkline: true,
    ea_link: 'https://environment.data.gov.uk/flood-monitoring/id/stations/52234.html',
    provenance: {
      datum: { tier: 1, label: 'Direct mAOD Sensor', authority: 'EA Telemetry Stream (0.00m offset)' },
      invert: { tier: 1, label: 'Channel Bed Invert', authority: 'EA Sowy Tailwater Survey' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh' }
    }
  },
  '52157': {
    id: '52157',
    name: 'Beerwall Upstream (Greylake)',
    river: 'Sowy Relief Channel',
    catchment: 'sowy_ksd',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'moors_lowland']),
    node_type: 'spillway',
    measure_id: '52157-level-stage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: 2.30,
    alert_level_mAOD: 4.20,
    ksd_conveyance_mAOD: 6.00,
    crest_elevation_mAOD: 7.30,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 3.92,
    downstream_node_id: 'E9531',
    has_sparkline: true,
    provenance: {
      crest: { tier: 1, label: 'Surveyed Culvert Crest', authority: 'EA/SRA Surveyed Concrete Weir Crest at Beer Wall Box Culverts (7.30m ODN)' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale typical envelope (4.20m in-channel alert)' },
      invert: { tier: 1, label: 'Channel Bed Invert', authority: 'EA Sowy Channel Bed Survey' },
      operational: { tier: 2, label: 'SRA Sowy/KSD Scheme', authority: 'Sowy Spur & Lang Acre tilting weirs active ≥6.00m AOD; 4-bay A372 box culverts relief threshold at 7.30m AOD (Beazeley Spillway grassed embankment crest unsurveyed — ⚠️ Pending EA Asset Survey)' }
    }
  },
  'E9531': {
    id: 'E9531',
    name: "Bradney (King's Sedgemoor Drain)",
    river: "King's Sedgemoor Drain",
    catchment: 'sowy_ksd',
    driving_rainfall_zones: Object.freeze(['moors_lowland', 'parrett_upland']),
    node_type: 'gauge',
    measure_id: 'E9531-level-stage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: 1.00,
    alert_level_mAOD: 3.50,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 3.20,
    downstream_node_id: 'E9094',
    has_sparkline: true,
    ea_link: 'https://environment.data.gov.uk/flood-monitoring/id/stations/E9531.html',
    provenance: {
      datum: { tier: 1, label: 'Direct mAOD Sensor', authority: 'EA Telemetry Stream (0.00m offset)' },
      invert: { tier: 1, label: 'Drain Bed Invert', authority: 'EA KSD Bed Survey' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh' }
    }
  },
  'E9094': {
    id: 'E9094',
    name: 'Dunball Inland KSD Outfall',
    river: "King's Sedgemoor Drain",
    catchment: 'sowy_ksd',
    driving_rainfall_zones: Object.freeze(['moors_lowland', 'parrett_upland']),
    node_type: 'gauge',
    measure_id: 'E9094-level-stage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: 0.50,
    alert_level_mAOD: 3.50,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 2.62,
    downstream_node_id: '52163',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/9499',
    provenance: {
      datum: { tier: 1, label: 'Direct mAOD Sensor', authority: 'EA Telemetry Stream (0.00m offset)' },
      invert: { tier: 1, label: 'Inland Apron Invert', authority: 'EA KSD Outfall Apron Survey' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh' }
    }
  },
  '52152': {
    id: '52152',
    name: 'Huish Episcopi PS (Longload Main Drain)',
    river: 'Longload Main Drain',
    catchment: 'tributaries',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'moors_lowland']),
    node_type: 'gauge',
    measure_id: '52152-level-stage-i-15_min-mASD',
    datum_offset_mAOD: 5.000,
    baseline_invert_mAOD: 5.81,
    typical_low_mAOD: 5.94,
    alert_level_mAOD: 6.90,
    max_on_record_mAOD: 8.88,
    fallback_stage_mAOD: 6.28,
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3379',
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Flood Monitoring stageScale.datum / datumOffset (+5.00m ODN)' },
      alert: { tier: 2, label: 'Statutory Trigger Plan', authority: 'GOV.UK Station 3379 alertThreshold (6.90m AOD) & EA Warning 112WAFYPM (Langport–Muchelney 7.30m AOD)' }
    }
  },
  '52155': {
    id: '52155',
    name: 'West Sedgemoor PS (Drain Sump)',
    river: 'West Sedgemoor Drain',
    catchment: 'parrett',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'moors_lowland']),
    node_type: 'gauge',
    measure_id: '52155-level-sump_level-i-15_min-mAOD',
    datum_offset_mAOD: 0.000,
    baseline_invert_mAOD: 3.60,
    typical_low_mAOD: 4.06,
    alert_level_mAOD: 5.17,
    max_on_record_mAOD: 6.675,
    fallback_stage_mAOD: 4.64,
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3066',
    provenance: {
      datum: { tier: 1, label: 'Direct mAOD Sensor', authority: 'EA Flood Monitoring Direct Ordnance Datum Measure (station 52155)' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh / GOV.UK Station 3066 (5.17m AOD; low-lying land flooding possible)' }
    }
  },
  '52121': {
    id: '52121',
    name: 'Sherborne Lake (River Yeo)',
    river: 'River Yeo',
    catchment: 'tributaries',
    driving_rainfall_zones: Object.freeze(['parrett_upland']),
    node_type: 'gauge',
    measure_id: '52121-level-stage-i-15_min-mASD',
    datum_offset_mAOD: 59.20,
    baseline_invert_mAOD: 59.20,
    typical_low_mAOD: 59.22,
    alert_level_mAOD: 59.50,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 59.31,
    downstream_node_id: '52117',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3070',
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+59.20m ODN)' },
      invert: { tier: 1, label: 'Surveyed Stage Zero', authority: 'EA stageScale.minOnRecord (0.00m stage / 59.20m ODN)' },
      alert: { tier: 2, label: 'Statutory Trigger Plan', authority: 'GOV.UK Station 3070 alertThreshold (0.30m stage / 59.50m AOD)' }
    }
  },
  '52117': {
    id: '52117',
    name: 'Pen Mill (Yeovil, River Yeo)',
    river: 'River Yeo',
    catchment: 'tributaries',
    driving_rainfall_zones: Object.freeze(['parrett_upland']),
    node_type: 'gauge',
    measure_id: '52117-level-stage-i-15_min-mASD',
    datum_offset_mAOD: null,
    is_relative_datum: true,
    stage_unit: 'mASD',
    baseline_invert_mAOD: null,
    alert_level_mAOD: null,
    alert_level_local_m: 3.10,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: null,
    fallback_stage_local_m: 0.27,
    downstream_node_id: '52112',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3074',
    provenance: {
      datum: { tier: 3, label: 'Local Zero Only (Unsurveyed)', authority: 'EA stageScale.datum = 0 (relative mASD only; mAOD Newlyn datum unpublished)' },
      alert: { tier: 2, label: 'EA Local Alert Threshold', authority: 'GOV.UK Station 3074 alertThreshold / typHigh (3.10 mASD local stage)' }
    }
  },
  '52112': {
    id: '52112',
    name: 'Ilchester (River Yeo)',
    river: 'River Yeo',
    catchment: 'tributaries',
    driving_rainfall_zones: Object.freeze(['parrett_upland']),
    node_type: 'gauge',
    measure_id: '52112-level-stage-i-15_min-mASD',
    datum_offset_mAOD: 9.30,
    baseline_invert_mAOD: 9.30,
    typical_low_mAOD: 9.36,
    alert_level_mAOD: 12.30,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 9.57,
    downstream_node_id: '52120',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3079',
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+9.30m ODN)' },
      invert: { tier: 1, label: 'Surveyed Stage Zero', authority: 'EA stageScale.minOnRecord (0.00m stage / 9.30m ODN)' },
      alert: { tier: 2, label: 'Statutory Trigger Plan', authority: 'GOV.UK Station 3079 alertThreshold (3.00m stage / 12.30m AOD)' }
    }
  },
  '52113': {
    id: '52113',
    name: 'Weston Bampfylde (River Cam)',
    river: 'River Cam',
    catchment: 'tributaries',
    driving_rainfall_zones: Object.freeze(['parrett_upland']),
    node_type: 'gauge',
    measure_id: '52113-level-stage-i-15_min-m',
    datum_offset_mAOD: null,
    is_relative_datum: true,
    stage_unit: 'm',
    baseline_invert_mAOD: null,
    alert_level_mAOD: null,
    alert_level_local_m: 0.60,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: null,
    fallback_stage_local_m: 0.08,
    downstream_node_id: '52112',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3078',
    provenance: {
      datum: { tier: 3, label: 'Local Zero Only (Unsurveyed)', authority: 'EA stageScale.datum = 0 (relative m via -m measure only; mAOD Newlyn datum unpublished)' },
      alert: { tier: 2, label: 'EA Local Alert Threshold', authority: 'GOV.UK Station 3078 alertThreshold / typHigh (0.60 m local stage)' }
    }
  },
  '52130': {
    id: '52130',
    name: 'Chetnole (River Wriggle)',
    river: 'River Wriggle',
    catchment: 'tributaries',
    driving_rainfall_zones: Object.freeze(['parrett_upland']),
    node_type: 'gauge',
    measure_id: '52130-level-stage-i-15_min-mASD',
    datum_offset_mAOD: 62.95,
    baseline_invert_mAOD: 62.95,
    typical_low_mAOD: 62.99,
    alert_level_mAOD: 64.05,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 63.13,
    downstream_node_id: '52117',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3063',
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+62.95m ODN)' },
      invert: { tier: 1, label: 'Surveyed Stage Zero', authority: 'EA stageScale.minOnRecord (0.00m stage / 62.95m ODN)' },
      alert: { tier: 2, label: 'Statutory Trigger Plan', authority: 'GOV.UK Station 3063 alertThreshold / typHigh (1.10m stage / 64.05m AOD)' }
    }
  },
  '52115': {
    id: '52115',
    name: 'Donyatt (River Isle)',
    river: 'River Isle',
    catchment: 'tributaries',
    driving_rainfall_zones: Object.freeze(['isle_upland']),
    node_type: 'gauge',
    measure_id: '52115-level-stage-i-15_min-mASD',
    datum_offset_mAOD: 35.00,
    baseline_invert_mAOD: 35.00,
    typical_low_mAOD: 35.12,
    alert_level_mAOD: 36.40,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 35.33,
    downstream_node_id: '52114',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3076',
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+35.00m ODN)' },
      invert: { tier: 1, label: 'Surveyed Stage Zero', authority: 'EA stageScale.minOnRecord (0.00m stage / 35.00m ODN)' },
      alert: { tier: 2, label: 'Statutory Trigger Plan', authority: 'GOV.UK Station 3076 alertThreshold (1.40m stage / 36.40m AOD)' }
    }
  },
  '52114': {
    id: '52114',
    name: 'Ashford Mill (River Isle)',
    river: 'River Isle',
    catchment: 'tributaries',
    driving_rainfall_zones: Object.freeze(['isle_upland']),
    node_type: 'gauge',
    measure_id: '52114-level-stage-i-15_min-mASD',
    datum_offset_mAOD: 14.73,
    baseline_invert_mAOD: 14.76,
    typical_low_mAOD: 14.81,
    alert_level_mAOD: 16.23,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 14.93,
    downstream_node_id: '52153',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3077',
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+14.73m ODN)' },
      invert: { tier: 1, label: 'Surveyed Stage Zero', authority: 'EA stageScale.minOnRecord (0.03m stage / 14.76m ODN)' },
      alert: { tier: 2, label: 'Statutory Trigger Plan', authority: 'GOV.UK Station 3077 alertThreshold (1.50m stage / 16.23m AOD)' }
    }
  },
  '52125': {
    id: '52125',
    name: 'West Sedgemoor PS (River Parrett)',
    river: 'River Parrett',
    catchment: 'parrett',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'moors_lowland']),
    node_type: 'gauge',
    measure_id: '52125-level-stage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: null,
    typical_low_mAOD: 4.55,
    alert_level_mAOD: 7.61,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 5.85,
    downstream_node_id: '52158',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3397',
    provenance: {
      datum: { tier: 1, label: 'Direct mAOD Sensor', authority: 'EA Telemetry Stream (0.00m offset, station 52125)' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh / GOV.UK Station 3397 pc5 (7.61m AOD)' }
    }
  },

  // --- River Brue, River Sheppey & North Drain / Huntspill (Wave 3 Issue #87, 112WAFTESR) ---
  '52208': {
    id: '52208',
    name: 'Bruton Dam (River Brue)',
    river: 'River Brue',
    catchment: 'brue_sheppey',
    driving_rainfall_zones: Object.freeze(['brue_sheppey']),
    node_type: 'gauge',
    measure_id: '52208-level-stage-i-15_min-mASD',
    datum_offset_mAOD: 63.286,
    baseline_invert_mAOD: 63.292,
    typical_low_mAOD: 63.525,
    alert_level_mAOD: 67.00,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 64.64,
    downstream_node_id: '52211',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3056',
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+63.286m ODN, RLOI 3056)' },
      invert: { tier: 1, label: 'Surveyed Stage Zero', authority: 'EA stageScale.minOnRecord (63.292m AOD)' },
      alert: { tier: 2, label: 'EA Typical High / Alert', authority: 'EA stageScale.typicalRangeHigh / GOV.UK Station 3056 (67.00m AOD)' }
    }
  },
  '52211': {
    id: '52211',
    name: 'Bruton Surgery (River Brue)',
    river: 'River Brue',
    catchment: 'brue_sheppey',
    driving_rainfall_zones: Object.freeze(['brue_sheppey']),
    node_type: 'gauge',
    measure_id: '52211-level-stage-i-15_min-mASD',
    datum_offset_mAOD: 57.000,
    baseline_invert_mAOD: 57.200,
    typical_low_mAOD: 57.190,
    alert_level_mAOD: 57.67,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 57.53,
    downstream_node_id: '52207',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3055',
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+57.000m ODN, RLOI 3055)' },
      invert: { tier: 1, label: 'Surveyed Stage Zero', authority: 'EA stageScale.minOnRecord (57.200m AOD)' },
      alert: { tier: 2, label: 'Statutory Trigger Plan', authority: 'GOV.UK Station 3055 low-lying land / typHigh (0.67m stage / 57.67m AOD)' }
    }
  },
  '52207': {
    id: '52207',
    name: 'Lovington (River Brue)',
    river: 'River Brue',
    catchment: 'brue_sheppey',
    driving_rainfall_zones: Object.freeze(['brue_sheppey']),
    node_type: 'gauge',
    measure_id: '52207-level-stage-i-15_min-mASD',
    datum_offset_mAOD: 19.680,
    baseline_invert_mAOD: 19.710,
    typical_low_mAOD: 19.754,
    alert_level_mAOD: 21.84,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 20.40,
    downstream_node_id: '52206',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3057',
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+19.680m ODN, RLOI 3057)' },
      invert: { tier: 1, label: 'Surveyed Stage Zero', authority: 'EA stageScale.minOnRecord (19.710m AOD)' },
      alert: { tier: 2, label: 'Statutory Trigger Plan', authority: 'GOV.UK Station 3057 low-lying land / typHigh (2.16m stage / 21.84m AOD)' }
    }
  },
  '52206': {
    id: '52206',
    name: 'Clyse Hole (Glastonbury, River Brue)',
    river: 'River Brue',
    catchment: 'brue_sheppey',
    driving_rainfall_zones: Object.freeze(['brue_sheppey']),
    node_type: 'gauge',
    measure_id: '52206-level-stage-i-15_min-mASD',
    datum_offset_mAOD: 7.710,
    baseline_invert_mAOD: 7.710,
    typical_low_mAOD: 7.852,
    alert_level_mAOD: 8.71,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 8.23,
    downstream_node_id: null,
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3058',
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+7.710m ODN, RLOI 3058)' },
      invert: { tier: 1, label: 'Surveyed Stage Zero', authority: 'EA stageScale.minOnRecord (7.710m AOD)' },
      alert: { tier: 2, label: 'Statutory Trigger Plan', authority: 'GOV.UK Station 3058 low-lying land flood alert threshold (1.00m stage / 8.71m AOD)' }
    }
  },
  '52226': {
    id: '52226',
    name: 'Shepton Mallet Garston St (River Sheppey)',
    river: 'River Sheppey',
    catchment: 'brue_sheppey',
    driving_rainfall_zones: Object.freeze(['brue_sheppey']),
    node_type: 'gauge',
    measure_id: '52226-level-4-i-15_min-mASD',
    datum_offset_mAOD: 124.338,
    baseline_invert_mAOD: 124.338,
    typical_low_mAOD: 124.338,
    alert_level_mAOD: 124.74,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 124.37,
    downstream_node_id: 'E4660',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/9601',
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+124.338m ODN, RLOI 9601)' },
      invert: { tier: 1, label: 'Surveyed Stage Zero', authority: 'EA stageScale.minOnRecord (124.338m AOD)' },
      alert: { tier: 2, label: 'Statutory Trigger Plan', authority: 'GOV.UK Station 9601 low-lying land threshold (0.40m stage / 124.74m AOD)' }
    }
  },
  E4660: {
    id: 'E4660',
    name: 'Shepton Mallet Lower Lane (River Sheppey)',
    river: 'River Sheppey',
    catchment: 'brue_sheppey',
    driving_rainfall_zones: Object.freeze(['brue_sheppey']),
    node_type: 'gauge',
    measure_id: 'E4660-level-1-i-15_min-mASD',
    datum_offset_mAOD: 120.388,
    baseline_invert_mAOD: 120.391,
    typical_low_mAOD: 120.408,
    alert_level_mAOD: 120.89,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 120.52,
    downstream_node_id: '52212',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/9600',
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+120.388m ODN, RLOI 9600)' },
      invert: { tier: 1, label: 'Surveyed Stage Zero', authority: 'EA stageScale.minOnRecord (120.391m AOD)' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh (0.50m stage / 120.89m AOD)' }
    }
  },
  '52212': {
    id: '52212',
    name: 'Fenny Castle (River Sheppey)',
    river: 'River Sheppey',
    catchment: 'brue_sheppey',
    driving_rainfall_zones: Object.freeze(['brue_sheppey']),
    node_type: 'gauge',
    measure_id: '52212-level-stage-i-15_min-mASD',
    datum_offset_mAOD: null,
    is_relative_datum: true,
    stage_unit: 'mASD',
    baseline_invert_mAOD: null,
    alert_level_mAOD: null,
    alert_level_local_m: 0.47,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: null,
    fallback_stage_local_m: 0.37,
    downstream_node_id: null,
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3054',
    provenance: {
      datum: { tier: 3, label: 'Local Zero Only (Unsurveyed)', authority: 'EA stageScale.datum = 0 (relative mASD only; mAOD Newlyn datum unpublished, RLOI 3054)' },
      alert: { tier: 3, label: 'EA Local Alert Threshold', authority: 'EA stageScale.typicalRangeHigh (0.468m / 0.47 mASD local stage)' }
    }
  },
  '52213': {
    id: '52213',
    name: 'North Drain (Burtle)',
    river: 'North Drain',
    catchment: 'brue_sheppey',
    driving_rainfall_zones: Object.freeze(['brue_sheppey']),
    node_type: 'gauge',
    measure_id: '52213-level-stage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: 1.250,
    typical_low_mAOD: 1.586,
    alert_level_mAOD: 2.04,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 1.67,
    downstream_node_id: 'E10525',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3053',
    provenance: {
      datum: { tier: 1, label: 'Direct mAOD Sensor', authority: 'EA Telemetry Stream (datumAOD, 0.00m offset, RLOI 3053)' },
      invert: { tier: 1, label: 'Surveyed Stage Zero', authority: 'EA stageScale.minOnRecord (1.250m AOD)' },
      alert: { tier: 2, label: 'Statutory Trigger Plan', authority: 'GOV.UK Station 3053 low-lying land / typHigh (2.04m AOD)' }
    }
  },
  E10525: {
    id: 'E10525',
    name: 'Gold Corner Downstream (North Drain)',
    river: 'North Drain / Brue',
    catchment: 'brue_sheppey',
    driving_rainfall_zones: Object.freeze(['brue_sheppey']),
    node_type: 'gauge',
    measure_id: 'E10525-level-downstage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: null,
    alert_level_mAOD: null,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 1.35,
    downstream_node_id: null,
    has_sparkline: true,
    provenance: {
      datum: { tier: 1, label: 'Direct mAOD Sensor', authority: 'EA Telemetry Stream (datumAOD, 0.00m offset, station E10525)' },
      alert: { tier: 4, label: 'Pending EA Stage Threshold', authority: 'No EA stageScale or published trigger threshold (observation-only drain monitor)' }
    }
  },
  E10565: {
    id: 'E10565',
    name: 'Gold Corner Stage (North Drain)',
    river: 'North Drain / Brue',
    catchment: 'brue_sheppey',
    driving_rainfall_zones: Object.freeze(['brue_sheppey']),
    node_type: 'gauge',
    measure_id: 'E10565-level-stage-i-15_min-m',
    datum_offset_mAOD: null,
    is_relative_datum: true,
    stage_unit: 'm',
    baseline_invert_mAOD: null,
    alert_level_mAOD: null,
    alert_level_local_m: null,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: null,
    fallback_stage_local_m: 2.94,
    downstream_node_id: null,
    has_sparkline: true,
    provenance: {
      datum: { tier: 3, label: 'Local Zero Only (Unsurveyed)', authority: 'EA Telemetry Stream (unitName m without datumAOD; mAOD Newlyn datum unpublished)' },
      alert: { tier: 4, label: 'Pending EA Stage Threshold', authority: 'No EA stageScale or published trigger threshold (observation-only local stage)' }
    }
  },
  E9092: {
    id: 'E9092',
    name: 'Huntspill Sluice (River Huntspill)',
    river: 'River Huntspill',
    catchment: 'brue_sheppey',
    driving_rainfall_zones: Object.freeze(['brue_sheppey']),
    node_type: 'gauge',
    measure_id: 'E9092-level-1-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: null,
    alert_level_mAOD: null,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 2.79,
    downstream_node_id: null,
    has_sparkline: true,
    provenance: {
      datum: { tier: 1, label: 'Direct mAOD Sensor', authority: 'EA Telemetry Stream (datumAOD, 0.00m offset, WISKI 521196_FW)' },
      alert: { tier: 4, label: 'Pending EA Stage Threshold', authority: 'No EA stageScale or published IDB/EA sluice threshold (observation-only outfall penning monitor)' }
    }
  },

  // --- Somerset River Axe & Cheddar Yeo (Wave 4 Issue #88, 112WAFTNSA / 112FWTBRE03 / 112FWTUPH01-02) ---
  '52205': {
    id: '52205',
    name: 'Wookey (River Axe)',
    river: 'River Axe',
    catchment: 'axe_cheddar',
    driving_rainfall_zones: Object.freeze(['axe_cheddar']),
    node_type: 'gauge',
    measure_id: '52205-level-stage-i-15_min-mASD',
    datum_offset_mAOD: 27.916,
    baseline_invert_mAOD: 28.016,
    typical_low_mAOD: 28.335,
    alert_level_mAOD: 28.68,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 28.60,
    downstream_node_id: '51130',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3059',
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+27.916m ODN, RLOI 3059)' },
      invert: { tier: 1, label: 'Surveyed Stage Zero', authority: 'EA stageScale.minOnRecord (28.016m AOD)' },
      alert: { tier: 2, label: 'EA Typical High / Alert', authority: 'EA stageScale.typicalRangeHigh / GOV.UK Station 3059 (28.68m AOD)' }
    }
  },
  '52229': {
    id: '52229',
    name: 'Cheddar Gorge (Cheddar Yeo)',
    river: 'Cheddar Yeo',
    catchment: 'axe_cheddar',
    driving_rainfall_zones: Object.freeze(['axe_cheddar']),
    node_type: 'gauge',
    measure_id: '52229-level-1-i-15_min-mASD',
    datum_offset_mAOD: null,
    is_relative_datum: true,
    stage_unit: 'mASD',
    baseline_invert_mAOD: null,
    alert_level_mAOD: null,
    alert_level_local_m: 0.36,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: null,
    fallback_stage_local_m: 0.26,
    downstream_node_id: '51130',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3410',
    provenance: {
      datum: { tier: 3, label: 'Local Zero Only (Unsurveyed)', authority: 'EA stageScale.datum = 0 (relative mASD only; mAOD Newlyn datum unpublished, RLOI 3410)' },
      alert: { tier: 2, label: 'EA Local Alert Threshold', authority: 'EA stageScale.typicalRangeHigh / GOV.UK Station 3410 low-lying land (0.36 mASD local stage)' }
    }
  },
  '51130': {
    id: '51130',
    name: 'Uphill Rhyne Terrace (River Axe Outfall)',
    river: 'River Axe / Uphill Great Rhyne',
    catchment: 'axe_cheddar',
    driving_rainfall_zones: Object.freeze(['axe_cheddar']),
    node_type: 'gauge',
    measure_id: '51130-level-stage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: null,
    alert_level_mAOD: null,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 3.29,
    downstream_node_id: null,
    has_sparkline: true,
    provenance: {
      datum: { tier: 1, label: 'Direct mAOD Sensor', authority: 'EA Telemetry Stream (datumAOD, 0.00m offset, WISKI 521205, North Somerset coastal boundary)' },
      alert: { tier: 4, label: 'Pending EA Stage Threshold', authority: 'No EA stageScale or published threshold (observation-only coastal Axe boundary gauge; no gate-aperture inference)' }
    }
  }
};

/**
 * Verified EA Flood Monitoring `stageScale.maxOnRecord` peaks & timestamps (Issue #112, OGL v3.0).
 * Converted to mAOD using surveyed `datum_offset_mAOD`, or kept as `max_on_record_local_m` for
 * relative-datum stations (`52113`, `52117`). Stations without published EA `stageScale` (`52233`, `52234`)
 * remain `null` ([RULE-THRESH-01]).
 */
export const STATION_MAX_ON_RECORD = Object.freeze({
  '52108': Object.freeze({ mAOD: 77.885, local_m: 2.195, dateTime: '2000-12-07T20:00:00Z' }),
  '52109': Object.freeze({ mAOD: 19.172, local_m: 2.592, dateTime: '2000-10-30T08:59:00Z' }),
  '52111': Object.freeze({ mAOD: 14.306, local_m: 1.836, dateTime: '2012-11-21T14:15:00Z' }),
  '52112': Object.freeze({ mAOD: 13.291, local_m: 3.991, dateTime: '2000-10-30T19:15:00Z' }),
  '52113': Object.freeze({ mAOD: null, local_m: 2.860, dateTime: '2023-05-09T18:45:00Z' }),
  '52114': Object.freeze({ mAOD: 16.932, local_m: 2.202, dateTime: '2008-12-13T09:30:00Z' }),
  '52115': Object.freeze({ mAOD: 37.632, local_m: 2.632, dateTime: '2000-12-31T23:00:00Z' }),
  '52116': Object.freeze({ mAOD: 23.625, local_m: 2.925, dateTime: '1979-05-30T14:30:00Z' }),
  '52117': Object.freeze({ mAOD: null, local_m: 4.565, dateTime: '1979-12-28T05:00:00Z' }),
  '52118': Object.freeze({ mAOD: 8.099, local_m: 8.099, dateTime: '2008-03-10T09:45:00Z' }),
  '52119': Object.freeze({ mAOD: 13.843, local_m: 3.843, dateTime: '1999-09-13T11:15:00Z' }),
  '52120': Object.freeze({ mAOD: 9.920, local_m: 4.920, dateTime: '2008-10-21T16:00:00Z' }),
  '52121': Object.freeze({ mAOD: 59.588, local_m: 0.388, dateTime: '2012-07-08T02:30:00Z' }),
  '52124': Object.freeze({ mAOD: 8.085, local_m: 8.085, dateTime: '2014-01-03T08:00:00Z' }),
  '52125': Object.freeze({ mAOD: 7.947, local_m: 7.947, dateTime: '2024-10-19T20:30:00Z' }),
  '52127': Object.freeze({ mAOD: 8.049, local_m: 8.049, dateTime: '2014-02-06T01:00:00Z' }),
  '52130': Object.freeze({ mAOD: 65.292, local_m: 2.342, dateTime: '2012-07-07T10:15:00Z' }),
  '52152': Object.freeze({ mAOD: 8.876, local_m: 3.876, dateTime: '2014-01-07T08:00:00Z' }),
  '52153': Object.freeze({ mAOD: 9.115, local_m: 3.930, dateTime: '2001-01-01T11:30:00Z' }),
  '52155': Object.freeze({ mAOD: 6.675, local_m: 6.675, dateTime: '2014-02-15T00:30:00Z' }),
  '52157': Object.freeze({ mAOD: 5.065, local_m: 5.065, dateTime: '2014-01-07T07:00:00Z' }),
  '52158': Object.freeze({ mAOD: 6.103, local_m: 6.103, dateTime: '2014-02-16T06:50:00Z' }),
  '52159': Object.freeze({ mAOD: 5.889, local_m: 5.889, dateTime: '2009-08-14T11:15:00Z' }),
  '52162': Object.freeze({ mAOD: 11.028, local_m: 11.028, dateTime: '2023-12-04T22:15:00Z' }),
  '52163': Object.freeze({ mAOD: 7.094, local_m: 7.094, dateTime: '2019-02-21T00:00:00Z' }),
  '52233': null,
  '52234': null,
  'E9531': Object.freeze({ mAOD: 4.438, local_m: 4.438, dateTime: '2014-01-09T00:00:00Z' }),
  'E9094': Object.freeze({ mAOD: 4.071, local_m: 4.071, dateTime: '2012-11-29T06:15:00Z' }),
  '52208': Object.freeze({ mAOD: 73.986, local_m: 10.700, dateTime: '2007-10-18T00:00:00Z' }),
  '52211': Object.freeze({ mAOD: 59.692, local_m: 2.692, dateTime: '2012-07-07T00:00:00Z' }),
  '52207': Object.freeze({ mAOD: 24.131, local_m: 4.451, dateTime: '1979-05-30T00:00:00Z' }),
  '52206': Object.freeze({ mAOD: 8.907, local_m: 1.197, dateTime: '2004-01-12T00:00:00Z' }),
  '52226': Object.freeze({ mAOD: 125.940, local_m: 1.602, dateTime: '2024-01-04T00:00:00Z' }),
  E4660: Object.freeze({ mAOD: 122.290, local_m: 1.902, dateTime: '2024-01-04T00:00:00Z' }),
  '52212': Object.freeze({ mAOD: null, local_m: 1.171, dateTime: null }),
  '52213': Object.freeze({ mAOD: 3.090, local_m: 3.090, dateTime: '2000-11-15T00:00:00Z' }),
  E10525: null,
  E10565: null,
  E9092: null,
  '52205': Object.freeze({ mAOD: 29.317, local_m: 1.401, dateTime: '2020-10-04T00:00:00Z' }),
  '52229': Object.freeze({ mAOD: null, local_m: 0.642, dateTime: '2020-10-05T00:00:00Z' }),
  '51130': null
});

// Attach verified max_on_record_* fields onto STATION_REGISTRY entries [RULE-SSOT-01, Issue #112]
for (const [stId, regEntry] of Object.entries(STATION_REGISTRY)) {
  const rec = STATION_MAX_ON_RECORD[stId] || null;
  regEntry.max_on_record_mAOD = rec ? rec.mAOD : null;
  regEntry.max_on_record_local_m = rec ? rec.local_m : null;
  regEntry.max_on_record_at = rec ? rec.dateTime : null;
}

/**
 * Ingest-only upstream/reach reference gauges (not rendered as separate Overview cards or Topology SVG nodes).
 * Used for cross-gauge sensor integrity bracketing (#128) and detail drawer cross-checks (#129).
 */
export const REFERENCE_GAUGES = Object.freeze({
  '52230': Object.freeze({
    id: '52230',
    name: 'Langport Great Bow',
    river: 'River Parrett',
    measure_id: '52230-level-stage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    reference_for_station: '52233',
    distance_upstream_km: 1.0,
    ea_link: 'https://environment.data.gov.uk/flood-monitoring/id/stations/52230.html'
  })
});

const STEP_RESET_EXCLUDED_STATIONS = new Set([
  '52124', '52163', '52106', 'E72439', 'E73039', // tidal
  '52155', // West Sedgemoor pump sump
  '52234'  // Monk's Leaze downstream gate apron (legitimate gate-lift jumps)
]);

const STEP_RESET_NEIGHBOURS = Object.freeze({
  '52233': ['52230', '52125', '52120'],
  '52125': ['52233', '52158'],
  '52120': ['52230', '52233', '52153'],
  '52153': ['52120', '52233'],
  '52119': ['52116', '52230'],
  '52118': ['52162', '52127'],
  '52162': ['52111', '52118'],
  '52108': ['52109'],
  '52109': ['52108', '52111'],
  '52114': ['52115', '52153'],
  '52115': ['52114'],
  '52112': ['52120'],
  // River Brue, River Sheppey & North Drain (strictly isolated north of Polden Hills)
  '52208': ['52211'],
  '52211': ['52208', '52207'],
  '52207': ['52211', '52206'],
  '52206': ['52207'],
  '52226': ['E4660'],
  E4660: ['52226'],
  '52213': ['E10525'],
  E10525: ['52213'],
  // Somerset River Axe & Cheddar Yeo (strictly isolated)
  '52205': ['51130'],
  '51130': ['52205']
});

/**
 * Evaluates cross-gauge hydraulic slope drift (`SENSOR_SLOPE_ANOMALY`) and abrupt
 * recalibration/servicing step discontinuities (`SENSOR_STEP_RESET`) without altering
 * raw EA telemetry ([RULE-PROV-01], Issue #128).
 *
 * @param {object} measures - Map of measure_id -> readings array (newest-first)
 * @param {object} [options]
 * @param {number} [options.nowMs=Date.now()]
 * @param {object} [options.registry=STATION_REGISTRY]
 * @returns {{ anomalies: Record<string, object>, upstream_references: Record<string, object> }}
 */
export function evaluateSensorIntegrity(measures = {}, options = {}) {
  const safeMeasures = (measures && typeof measures === 'object') ? measures : {};
  const registry = options.registry || STATION_REGISTRY;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const anomalies = {};
  const upstream_references = {};

  const getCalibratedSeries = (stationId) => {
    const reg = registry[stationId] || REFERENCE_GAUGES[stationId];
    if (!reg || reg.datum_offset_mAOD === null) return [];
    const rawArr = safeMeasures[reg.measure_id]
      || (Array.isArray(reg.alt_measure_ids) ? reg.alt_measure_ids.map(k => safeMeasures[k]).find(Array.isArray) : null)
      || safeMeasures[stationId]
      || [];
    if (!Array.isArray(rawArr)) return [];
    const offset = Number(reg.datum_offset_mAOD) || 0;
    const out = [];
    for (const item of rawArr) {
      if (!item || typeof item !== 'object') continue;
      const val = sanitizeStageValue(item.value);
      const dtStr = item.dateTime || item.date;
      const ms = dtStr ? Date.parse(dtStr) : NaN;
      if (val === null || !Number.isFinite(ms)) continue;
      out.push({ ms, dateTime: new Date(ms).toISOString(), mAOD: Number((val + offset).toFixed(3)) });
    }
    out.sort((a, b) => b.ms - a.ms); // newest first
    return out;
  };

  const toTimeMap = (series) => {
    const m = new Map();
    for (const pt of series) {
      if (!m.has(pt.ms)) m.set(pt.ms, pt.mAOD);
    }
    return m;
  };

  // Extract 52230 (Langport Great Bow) upstream reference snapshot
  const s30 = getCalibratedSeries('52230');
  const s33 = getCalibratedSeries('52233');
  const s25 = getCalibratedSeries('52125');
  const s20 = getCalibratedSeries('52120');
  const s53 = getCalibratedSeries('52153');

  if (s30.length > 0) {
    const latest30 = s30[0];
    const latest33 = s33.length > 0 ? s33[0] : null;
    const ageHours = Number((Math.max(0, nowMs - latest30.ms) / 3600000).toFixed(2));
    const isFresh = ageHours <= 6;
    const diffVs33 = (latest33 && Math.abs(latest33.ms - latest30.ms) <= 30 * 60 * 1000)
      ? Number((latest33.mAOD - latest30.mAOD).toFixed(3))
      : null;
    upstream_references['52230'] = {
      station_id: '52230',
      name: REFERENCE_GAUGES['52230'].name,
      river: REFERENCE_GAUGES['52230'].river,
      reference_for_station: '52233',
      distance_upstream_km: 1.0,
      stage_mAOD: latest30.mAOD,
      date_time: latest30.dateTime,
      age_hours: ageHours,
      is_fresh: isFresh,
      diff_52233_minus_52230_m: diffVs33
    };
  }

  // 1. Cross-Gauge Hydraulic Slope Anomaly for 52233 (Monk's Leaze Upstream)
  if (s33.length >= 2) {
    const map30 = toTimeMap(s30);
    const map20 = toTimeMap(s20);
    const map53 = toTimeMap(s53);
    const map25 = toTimeMap(s25);

    // Primary tight bracket: 52233 vs 52230 (1 km upstream on main Parrett; threshold > +0.20m sustained >= 2)
    let consec30 = 0;
    let latestDiff30 = null;
    let latest30Val = null;
    for (const pt of s33.slice(0, 6)) {
      const v30 = map30.get(pt.ms);
      if (v30 === undefined) continue;
      const diff = Number((pt.mAOD - v30).toFixed(3));
      if (latestDiff30 === null) { latestDiff30 = diff; latest30Val = v30; }
      if (diff > 0.20) {
        consec30++;
      } else {
        break;
      }
    }

    if (consec30 >= 2 && latestDiff30 !== null) {
      anomalies['52233'] = {
        station_id: '52233',
        type: 'SENSOR_SLOPE_ANOMALY',
        severity: 'advisory',
        pill_text: '⚠️ GAUGE READING MAY BE OFF',
        headline: "Monk's Leaze gauge may be reading high",
        message: `This gauge reads ${s33[0].mAOD.toFixed(2)} m — ${latestDiff30.toFixed(2)} m higher than the river at Langport Great Bow (${latest30Val.toFixed(2)} m) 1 km upstream, which shouldn't happen. Trend forecasts are paused.`,
        observed_mAOD: s33[0].mAOD,
        reference_station_id: '52230',
        reference_station_name: 'Langport Great Bow',
        reference_mAOD: latest30Val,
        discrepancy_m: latestDiff30,
        consecutive_readings: consec30,
        detected_at: s33[0].dateTime
      };
    } else if (s30.length === 0) {
      // Secondary fallback when 52230 is unavailable: 52233 vs max(52120, 52153) > +0.25m OR 52233 - 52125 > 1.00m
      let consecTrib = 0;
      let latestDiffTrib = null;
      let latestTribVal = null;
      let refTribId = '52120';
      for (const pt of s33.slice(0, 6)) {
        const v20 = map20.get(pt.ms);
        const v53 = map53.get(pt.ms);
        if (v20 === undefined && v53 === undefined) continue;
        const upMax = (v20 !== undefined && v53 !== undefined) ? Math.max(v20, v53) : (v20 ?? v53);
        const diff = Number((pt.mAOD - upMax).toFixed(3));
        if (latestDiffTrib === null) {
          latestDiffTrib = diff;
          latestTribVal = upMax;
          refTribId = (v20 !== undefined && (v53 === undefined || v20 >= v53)) ? '52120' : '52153';
        }
        if (diff > 0.25) consecTrib++;
        else break;
      }

      if (consecTrib >= 2 && latestDiffTrib !== null) {
        const refName = refTribId === '52120' ? 'Huish Episcopi (River Yeo)' : 'Midelney (River Isle)';
        anomalies['52233'] = {
          station_id: '52233',
          type: 'SENSOR_SLOPE_ANOMALY',
          severity: 'advisory',
          pill_text: '⚠️ GAUGE READING MAY BE OFF',
          headline: "Monk's Leaze gauge may be reading high",
          message: `This gauge reads ${s33[0].mAOD.toFixed(2)} m — ${latestDiffTrib.toFixed(2)} m higher than upstream ${refName} (${latestTribVal.toFixed(2)} m), which shouldn't happen. Trend forecasts are paused.`,
          observed_mAOD: s33[0].mAOD,
          reference_station_id: refTribId,
          reference_station_name: refName,
          reference_mAOD: latestTribVal,
          discrepancy_m: latestDiffTrib,
          consecutive_readings: consecTrib,
          detected_at: s33[0].dateTime
        };
      } else {
        let consecDown = 0;
        let latestDiffDown = null;
        let latest25Val = null;
        for (const pt of s33.slice(0, 6)) {
          const v25 = map25.get(pt.ms);
          if (v25 === undefined) continue;
          const diff = Number((pt.mAOD - v25).toFixed(3));
          if (latestDiffDown === null) { latestDiffDown = diff; latest25Val = v25; }
          if (diff > 1.00) consecDown++;
          else break;
        }
        if (consecDown >= 2 && latestDiffDown !== null) {
          anomalies['52233'] = {
            station_id: '52233',
            type: 'SENSOR_SLOPE_ANOMALY',
            severity: 'advisory',
            pill_text: '⚠️ GAUGE READING MAY BE OFF',
            headline: "Monk's Leaze gauge may be reading high",
            message: `This gauge reads ${s33[0].mAOD.toFixed(2)} m — ${latestDiffDown.toFixed(2)} m above West Sedgemoor (${latest25Val.toFixed(2)} m) ~2 km downstream. Trend forecasts are paused.`,
            observed_mAOD: s33[0].mAOD,
            reference_station_id: '52125',
            reference_station_name: 'West Sedgemoor PS (River Parrett)',
            reference_mAOD: latest25Val,
            discrepancy_m: latestDiffDown,
            consecutive_readings: consecDown,
            detected_at: s33[0].dateTime
          };
        }
      }
    }
  }

  // 2. Abrupt Step / Likely Maintenance Recalibration Discontinuity (SENSOR_STEP_RESET)
  // Checks exact 15-min steps |Δ15m| >= 0.40m within last 6h while available neighbours moved < 0.05m
  const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
  for (const stationId of Object.keys(registry)) {
    if (STEP_RESET_EXCLUDED_STATIONS.has(stationId) || anomalies[stationId]) continue;
    const series = getCalibratedSeries(stationId);
    if (series.length < 2) continue;
    const refTimeMs = series[0].ms;
    const cutoffMs = Math.max(nowMs - SIX_HOURS_MS, refTimeMs - SIX_HOURS_MS);

    const neighbourIds = STEP_RESET_NEIGHBOURS[stationId] || [];
    const neighbourMaps = neighbourIds.map(nid => toTimeMap(getCalibratedSeries(nid)));

    for (let i = 0; i < series.length - 1; i++) {
      const cur = series[i];
      const prev = series[i + 1];
      if (cur.ms < cutoffMs) break;
      if (cur.ms - prev.ms !== 15 * 60 * 1000) continue; // exact 15-min step only
      const delta = Number((cur.mAOD - prev.mAOD).toFixed(3));
      if (Math.abs(delta) < 0.40) continue;

      // Confirm at least one neighbour (if available at both timestamps) did NOT move >= 0.05m
      let neighbourConfirmedSteady = neighbourMaps.length === 0;
      let anyNeighbourMatched = false;
      for (const nMap of neighbourMaps) {
        const nCur = nMap.get(cur.ms);
        const nPrev = nMap.get(prev.ms);
        if (nCur !== undefined && nPrev !== undefined) {
          anyNeighbourMatched = true;
          if (Math.abs(nCur - nPrev) < 0.05) {
            neighbourConfirmedSteady = true;
          } else {
            neighbourConfirmedSteady = false;
            break;
          }
        }
      }
      if (!anyNeighbourMatched) neighbourConfirmedSteady = true;

      if (neighbourConfirmedSteady) {
        const stName = registry[stationId]?.name || stationId;
        const jumpAbs = Math.abs(delta).toFixed(2);
        anomalies[stationId] = {
          station_id: stationId,
          type: 'SENSOR_STEP_RESET',
          severity: 'advisory',
          pill_text: '⚠️ GAUGE READING MAY BE OFF',
          headline: 'SUDDEN GAUGE JUMP (LIKELY MAINTENANCE)',
          message: `${stName} jumped ${jumpAbs} m in 15 mins while nearby gauges barely moved — likely EA gauge servicing. Trend forecasts are paused.`,
          observed_mAOD: cur.mAOD,
          step_delta_m: delta,
          detected_at: cur.dateTime
        };
        break;
      }
    }
  }

  return { anomalies, upstream_references };
}

/**
 * Resolves the structured threshold provenance record for a given station and threshold type.
 * @param {string} stationId - EA station ID
 * @param {string} thresholdKey - 'crest' | 'alert' | 'datum' | 'invert' | 'ground' | 'operational' | 'near_crest'
 * @returns {object|null} Structured provenance descriptor or null
 */
export function getThresholdProvenance(stationId, thresholdKey = 'alert') {
  const station = STATION_REGISTRY[stationId];
  if (!station || !station.provenance) return null;
  return station.provenance[thresholdKey] || null;
}

/**
 * Extracts and calculates water elevation in mAOD for a given station.
 * Applies surveyed datum offsets, plausibility sanitization, and fallback values.
 * Returns null for relative-datum stations where datum_offset_mAOD is null [RULE-THRESH-01].
 */
export function extractStationStage(measures, stationId, options = {}) {
  const allowNull = Boolean(options?.allowNull);
  const station = STATION_REGISTRY[stationId];
  if (!station || station.datum_offset_mAOD === null) {
    return null;
  }

  if (measures && typeof measures === 'object') {
    let measureEntry = measures[station.measure_id];
    
    if (!measureEntry && Array.isArray(station.alt_measure_ids)) {
      for (const altId of station.alt_measure_ids) {
        if (measures[altId]) {
          measureEntry = measures[altId];
          break;
        }
      }
    }

    if (measureEntry !== undefined && measureEntry !== null) {
      let rawVal = null;
      if (typeof measureEntry === 'number' && Number.isFinite(measureEntry)) {
        rawVal = measureEntry;
      } else if (Array.isArray(measureEntry) && measureEntry.length > 0) {
        const item = measureEntry[0];
        if (typeof item === 'number' && Number.isFinite(item)) {
          rawVal = item;
        } else if (item && typeof item.value === 'number' && Number.isFinite(item.value)) {
          rawVal = item.value;
        }
      } else if (typeof measureEntry.value === 'number' && Number.isFinite(measureEntry.value)) {
        rawVal = measureEntry.value;
      }

      if (rawVal !== null) {
        const stageAOD = Number((rawVal + (station.datum_offset_mAOD || 0)).toFixed(2));
        const sanitized = sanitizeStageValue(stageAOD);
        if (sanitized !== null) {
          return sanitized;
        }
      }
    }
  }

  return allowNull ? null : station.fallback_stage_mAOD;
}

/**
 * Extracts raw local stage (mASD / m) for uncalibrated relative-datum stations
 * where datum_offset_mAOD is null [RULE-THRESH-01].
 */
export function extractStationLocalStage(measures, stationId, options = {}) {
  const allowNull = Boolean(options?.allowNull);
  const station = STATION_REGISTRY[stationId];
  if (!station) {
    return null;
  }
  if (measures && typeof measures === 'object') {
    let measureEntry = measures[station.measure_id];
    if (!measureEntry && Array.isArray(station.alt_measure_ids)) {
      for (const altId of station.alt_measure_ids) {
        if (measures[altId]) {
          measureEntry = measures[altId];
          break;
        }
      }
    }
    if (measureEntry !== undefined && measureEntry !== null) {
      let rawVal = null;
      if (typeof measureEntry === 'number' && Number.isFinite(measureEntry)) {
        rawVal = measureEntry;
      } else if (Array.isArray(measureEntry) && measureEntry.length > 0) {
        const item = measureEntry[0];
        if (typeof item === 'number' && Number.isFinite(item)) {
          rawVal = item;
        } else if (item && typeof item.value === 'number' && Number.isFinite(item.value)) {
          rawVal = item.value;
        }
      } else if (typeof measureEntry.value === 'number' && Number.isFinite(measureEntry.value)) {
        rawVal = measureEntry.value;
      }
      if (rawVal !== null) {
        const clean = sanitizeStageValue(Number(rawVal.toFixed(2)));
        if (clean !== null) {
          return clean;
        }
      }
    }
  }
  return allowNull ? null : (station.fallback_stage_local_m ?? null);
}

/**
 * Safely extracts the latest stage reading or returns the surveyed fallback baseline.
 * Guards against empty arrays, null, undefined, non-finite values, and malformed items.
 *
 * @param {Array|object|null|undefined} readings - Telemetry reading(s)
 * @param {number} fallbackValue - Surveyed fallback baseline in mAOD or mASD
 * @returns {number}
 */
export function getValidStageOrFallback(readings, fallbackValue) {
  if (Array.isArray(readings) && readings.length > 0) {
    const item = readings[0];
    const val = (typeof item === 'object' && item !== null) ? item.value : item;
    const clean = sanitizeStageValue(val);
    if (clean !== null) {
      return clean;
    }
  } else if (readings && typeof readings === 'object') {
    const clean = sanitizeStageValue(readings.value);
    if (clean !== null) {
      return clean;
    }
  }
  return fallbackValue;
}

export const DEFAULT_MIN_FLATLINE_READINGS = 48; // 12h @ 15-min intervals (inland river/moor gauges)
export const TIDAL_MIN_FLATLINE_READINGS = 12;   // 3h @ 15-min intervals (macro-tidal gauges; 0 false positives across 369d archive where max normal low-tide sill run is 7 readings / 1.75h)

/**
 * Determines whether a station ID or EA measure ID corresponds to a macro-tidal gauge
 * (e.g., Hinkley Point 52106, Dunball Sea 52163, Bridgwater Tidal 52124).
 *
 * @param {string|null|undefined} stationOrMeasureId
 * @returns {boolean}
 */
export function isTidalStationOrMeasure(stationOrMeasureId) {
  if (typeof stationOrMeasureId !== 'string') return false;
  const trimmed = stationOrMeasureId.trim();
  if (!trimmed) return false;
  if (trimmed.includes('-tidal_level-')) return true;
  if (trimmed === '52106') return true; // Hinkley Point coastal tide gauge (ingest-only)
  if (trimmed === 'E72439') return true; // Ilfracombe coastal tide gauge (ingest-only)
  const regEntry = (typeof STATION_REGISTRY === 'object' && STATION_REGISTRY !== null)
    ? STATION_REGISTRY[trimmed]
    : null;
  if (regEntry) {
    if (regEntry.node_type === 'tidal_outfall') return true;
    if (typeof regEntry.measure_id === 'string' && regEntry.measure_id.includes('-tidal_level-')) return true;
  }
  return false;
}

export const DEFAULT_STATION_STALE_HOURS = 3.0;
export const DEFAULT_TIDAL_STALE_HOURS = 2.0;
export const DEFAULT_TELEMETRY_OPS_STALE_MINUTES = 240;

/**
 * Evaluates the freshness of station telemetry readings against latency and flatline thresholds.
 * Detects both latency staleness (>3h inland / >2h macro-tidal age) and zero-variance frozen sensor failure
 * (>=12h static for inland gauges, >=3h static for macro-tidal gauges).
 * Prevents "zombie gauges" from silently presenting stale readings as fresh/nominal.
 *
 * @param {Array|null|undefined} readings - Array of reading items sorted descending by time (latest first)
 * @param {object} [options]
 * @param {number} [options.maxAgeHours] - Age in hours after which data is classified as STALE (defaults to 3.0h inland / 2.0h tidal)
 * @param {number} [options.nowMs=Date.now()] - Current epoch timestamp
 * @param {string} [options.fallbackLabel='Fallback Baseline'] - Label when no readings are available
 * @param {boolean} [options.isTidal] - Explicitly enable macro-tidal flatline & latency threshold (2h stale / 3h flatline)
 * @param {string} [options.stationId] - Optional station ID to auto-detect tidal threshold from STATION_REGISTRY
 * @param {string} [options.measureId] - Optional EA measure ID to auto-detect tidal threshold
 * @param {number} [options.minFlatlineReadings] - Minimum consecutive latest readings to evaluate flatline (default 48 inland / 12 tidal)
 * @param {number} [options.flatlineThresholdM=0.001] - Max variance span to qualify as zero-variance flatline (<1mm)
 * @returns {object} { isFresh: boolean, isStale: boolean, isOffline: boolean, isFlatlined: boolean, flatlineHours: number|null, ageHours: number|null, ageMinutes: number|null, latestTimestamp: string|null, badgeText: string|null, badgeClass: string }
 */
export function evaluateStationFreshness(readings, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const fallbackLabel = options.fallbackLabel || 'Fallback Baseline';
  const latestMetaId = (Array.isArray(readings) && readings.length > 0 && typeof readings[0] === 'object' && readings[0] !== null)
    ? (readings[0].measure_id || readings[0].measure || null)
    : null;
  const isTidal = options.isTidal === true
    || (options.isTidal !== false && (
      isTidalStationOrMeasure(options.stationId)
      || isTidalStationOrMeasure(options.measureId)
      || isTidalStationOrMeasure(latestMetaId)
    ));
  const maxAgeHours = options.maxAgeHours ?? (isTidal ? DEFAULT_TIDAL_STALE_HOURS : DEFAULT_STATION_STALE_HOURS);
  const minFlatlineReadings = options.minFlatlineReadings
    ?? (isTidal ? TIDAL_MIN_FLATLINE_READINGS : DEFAULT_MIN_FLATLINE_READINGS);
  const flatlineThresholdM = options.flatlineThresholdM ?? 0.001;

  if (!readings || !Array.isArray(readings) || readings.length === 0) {
    return {
      isFresh: false,
      isStale: true,
      isOffline: true,
      isFlatlined: false,
      flatlineHours: null,
      ageHours: null,
      ageMinutes: null,
      latestTimestamp: null,
      badgeText: `⚠️ SENSOR OFFLINE (${fallbackLabel})`,
      badgeClass: 'badge-offline'
    };
  }

  const latest = readings[0];
  const dateStr = (typeof latest === 'object' && latest !== null) ? (latest.dateTime || latest.date) : null;
  const rawVal = (typeof latest === 'object' && latest !== null) ? latest.value : latest;

  if (!dateStr || rawVal === null || rawVal === undefined || !Number.isFinite(Number(rawVal))) {
    return {
      isFresh: false,
      isStale: true,
      isOffline: true,
      isFlatlined: false,
      flatlineHours: null,
      ageHours: null,
      ageMinutes: null,
      latestTimestamp: null,
      badgeText: `⚠️ SENSOR OFFLINE (${fallbackLabel})`,
      badgeClass: 'badge-offline'
    };
  }

  const readingMs = new Date(dateStr).getTime();
  if (isNaN(readingMs)) {
    return {
      isFresh: false,
      isStale: true,
      isOffline: true,
      isFlatlined: false,
      flatlineHours: null,
      ageHours: null,
      ageMinutes: null,
      latestTimestamp: null,
      badgeText: `⚠️ SENSOR OFFLINE (${fallbackLabel})`,
      badgeClass: 'badge-offline'
    };
  }

  const ageMs = Math.max(0, nowMs - readingMs);
  const ageMinutes = Math.floor(ageMs / 60000);
  const ageHours = Number((ageMs / (1000 * 60 * 60)).toFixed(1));

  // Extract all valid numeric readings for variance analysis
  const validValues = [];
  for (const r of readings) {
    const v = (typeof r === 'object' && r !== null) ? r.value : r;
    if (v !== null && v !== undefined && Number.isFinite(Number(v))) {
      validValues.push(Number(v));
    }
  }

  // Zero-Variance Sensor Flatline Detection (evaluated over latest consecutive run)
  if (validValues.length >= minFlatlineReadings) {
    let minVal = validValues[0];
    let maxVal = validValues[0];
    let flatlineRunCount = 1;
    for (let i = 1; i < validValues.length; i++) {
      const v = validValues[i];
      const nextMin = v < minVal ? v : minVal;
      const nextMax = v > maxVal ? v : maxVal;
      if ((nextMax - nextMin) < flatlineThresholdM) {
        minVal = nextMin;
        maxVal = nextMax;
        flatlineRunCount++;
      } else {
        break;
      }
    }

    if (flatlineRunCount >= minFlatlineReadings) {
      const countHours = Number((flatlineRunCount * 0.25).toFixed(1));
      let spanHours = 0;
      const tailReading = readings[flatlineRunCount - 1];
      const tailDateStr = tailReading && (tailReading.dateTime || tailReading.date_time || tailReading.timestamp);
      if (tailDateStr) {
        const tailMs = new Date(tailDateStr).getTime();
        if (Number.isFinite(tailMs) && readingMs >= tailMs) {
          spanHours = Number(((readingMs - tailMs) / (1000 * 60 * 60)).toFixed(1));
        }
      }
      const extendedHours = Number.isFinite(Number(options.extendedFlatlineHours)) && Number(options.extendedFlatlineHours) > 0
        ? Number(options.extendedFlatlineHours)
        : 0;
      const observedFlatlineHours = Math.max(countHours, spanHours, extendedHours);

      const is24h = flatlineRunCount >= 96;
      const is12h = flatlineRunCount >= 48;
      let flatlineHours;
      let flatlineLabel;
      if (observedFlatlineHours > 24) {
        flatlineHours = observedFlatlineHours >= 48
          ? Math.round(observedFlatlineHours)
          : Number(observedFlatlineHours.toFixed(1));
        flatlineLabel = observedFlatlineHours >= 72
          ? `${Math.floor(observedFlatlineHours / 24)}d+`
          : `${Math.floor(observedFlatlineHours)}h+`;
      } else {
        flatlineHours = is24h
          ? 24
          : (is12h ? 12 : countHours);
        flatlineLabel = is24h
          ? '24h+'
          : (is12h ? '12h+' : `${Number.isInteger(flatlineHours) ? flatlineHours : flatlineHours.toFixed(1)}h+`);
      }

      const resolvedStationId = options.stationId
        ? String(options.stationId)
        : (latestMetaId ? String(latestMetaId).split('-')[0] : null);
      const stationMeta = resolvedStationId ? STATION_REGISTRY?.[resolvedStationId] : null;
      const latestVal = validValues[0];
      const isAgeFresh = ageHours <= maxAgeHours;

      // Penned drainage gauges (e.g. 52158 Saltmoor Main Drain) normally sit within a tight
      // quiet-water band when telemetry is actively updating every 15 minutes. Do not mark
      // fresh in-range penned water as a broken flood sensor; still catch mid-flood freezes
      // or genuinely stale feeds.
      if (
        isAgeFresh &&
        stationMeta?.quiet_water_max_mAOD != null &&
        latestVal <= stationMeta.quiet_water_max_mAOD &&
        latestVal >= (stationMeta.quiet_water_min_mAOD ?? -Infinity)
      ) {
        return {
          isFresh: true,
          isStale: false,
          isOffline: false,
          isFlatlined: false,
          isSteadyQuietWater: true,
          isExpectedQuietPonding: false,
          steadyHours: flatlineHours,
          flatlineHours: null,
          ageHours,
          ageMinutes,
          latestTimestamp: dateStr,
          badgeText: null,
          badgeClass: 'badge-fresh'
        };
      }

      // Ponded downstream stilling wells (e.g. 52234 Sowy intake while clyse is shut)
      // still pause differential-head & rate inferences [RULE-PROV-01], but flag
      // `isExpectedQuietPonding` only for short-term ponding (<= 72h). Multi-day freezes
      // (> 72h, e.g. 115d stuck gauge) must never assert "gate closed" [Issue #126].
      const maxExpectedPondingHours = stationMeta?.expected_quiet_ponding_max_hours ?? 72;
      const isExpectedQuietPonding = Boolean(
        isAgeFresh &&
        stationMeta?.expected_quiet_ponding_max_mAOD != null &&
        latestVal <= stationMeta.expected_quiet_ponding_max_mAOD &&
        latestVal >= (stationMeta.expected_quiet_ponding_min_mAOD ?? -Infinity) &&
        observedFlatlineHours <= maxExpectedPondingHours
      );

      return {
        isFresh: false,
        isStale: true,
        isOffline: false,
        isFlatlined: true,
        isSteadyQuietWater: false,
        isExpectedQuietPonding,
        flatlineHours,
        ageHours,
        ageMinutes,
        latestTimestamp: dateStr,
        badgeText: isExpectedQuietPonding
          ? `💧 STATIC PONDED WATER (${flatlineLabel} — gate closed)`
          : `⚠️ SENSOR FLATLINED (Static reading for ${flatlineLabel})`,
        badgeClass: 'badge-flatlined'
      };
    }
  }

  if (ageHours > maxAgeHours) {
    return {
      isFresh: false,
      isStale: true,
      isOffline: false,
      isFlatlined: false,
      flatlineHours: null,
      ageHours,
      ageMinutes,
      latestTimestamp: dateStr,
      badgeText: `⚠️ SENSOR OFFLINE (Showing ${ageHours.toFixed(1)}h old reading)`,
      badgeClass: 'badge-stale'
    };
  }

  return {
    isFresh: true,
    isStale: false,
    isOffline: false,
    isFlatlined: false,
    flatlineHours: null,
    ageHours,
    ageMinutes,
    latestTimestamp: dateStr,
    badgeText: null,
    badgeClass: 'badge-fresh'
  };
}

/**
 * Surveyed relative gauge vertical datum transformations (+mAOD)
 */
export const GAUGE_DATUMS = {
  '52108': 75.69,
  '52109': 16.58,
  '52111': 12.47,
  '52112': 9.30,
  '52114': 14.73,
  '52115': 35.00,
  '52116': 20.70,
  '52119': 10.00,
  '52120': 5.000,
  '52121': 59.20,
  '52130': 62.95,
  '52152': 5.000,
  '52153': 5.185,
  '52206': 7.710,
  '52207': 19.680,
  '52208': 63.286,
  '52211': 57.000,
  '52226': 124.338,
  E4660: 120.388,
  '52205': 27.916
};

/**
 * Channel bed invert and moor basin ground elevations (+mAOD)
 */
export const STATION_BASELINES = {
  '52162': 7.50,
  '52118': 3.30,
  '52127': 2.10,
  '52158': 3.50,
  '52159': 1.80,
  '52233': 4.20,
  '52234': 4.20,
  // Nov–Dec 2026 27d observed low used as UI progress-bar floor while baseline_invert_mAOD remains null (excludes 2001 0.0m sentinel)
  '52125': 4.72,
  '52157': 2.30,
  'E9531': 1.00,
  'E9094': 0.50,
  '52124': 0.50,
  '52163': -1.50,
  '52120': 5.80,
  '52153': 5.50,
  '52213': 1.25,
  E10525: 0.50,
  E9092: 1.50
};

/**
 * Single Authoritative Hydrological Threshold Registry (mAOD)
 */
export const HYDRO_THRESHOLDS = {
  // Canonical 29-station threshold records
  '52108': { ALERT_MAOD: 76.99, DATUM_MAOD: 75.69, BASELINE_MAOD: 75.72, TYPICAL_LOW_MAOD: 75.84, MAX_ON_RECORD_MAOD: 77.89 },
  '52109': { ALERT_MAOD: 17.48, DATUM_MAOD: 16.58, BASELINE_MAOD: 16.60, TYPICAL_LOW_MAOD: 16.67, MAX_ON_RECORD_MAOD: 19.17 },
  '52111': { ALERT_MAOD: 14.24, DATUM_MAOD: 12.47, BASELINE_MAOD: 12.67, TYPICAL_LOW_MAOD: 13.29, MAX_ON_RECORD_MAOD: 14.31 },
  '52162': { ALERT_MAOD: 9.50, DATUM_MAOD: 0.00, BASELINE_MAOD: 7.50, TYPICAL_LOW_MAOD: 8.50, MAX_ON_RECORD_MAOD: 11.03 },
  '52118': { CREST_MAOD: 7.45, ALERT_MAOD: 7.15, DATUM_MAOD: 0.00, BASELINE_MAOD: 3.30, TYPICAL_LOW_MAOD: 4.71, MAX_ON_RECORD_MAOD: 8.10 },
  '52127': { CREST_MAOD: 7.45, ATHELNEY_CREST_MAOD: 7.35, ALERT_MAOD: 6.50, GROUND_MAOD: 2.10, DATUM_MAOD: 0.00, BASELINE_MAOD: 2.10, TYPICAL_LOW_MAOD: 3.92, MAX_ON_RECORD_MAOD: 8.05 },
  '52116': { ALERT_MAOD: 22.50, DATUM_MAOD: 20.70, BASELINE_MAOD: 20.70, TYPICAL_LOW_MAOD: 20.75, MAX_ON_RECORD_MAOD: 23.63 },
  '52119': { ALERT_MAOD: 12.80, DATUM_MAOD: 10.00, BASELINE_MAOD: 10.16, TYPICAL_LOW_MAOD: 10.23, MAX_ON_RECORD_MAOD: 13.84 },
  '52120': {
    DATUM_MAOD: 5.000,
    GROUND_INVERT_MAOD: 5.80,
    BASELINE_MAOD: 5.80,
    LEAD_PUMP_WINTER: null,
    DUTY_PUMP_WINTER: null,
    LEAD_PUMP_SUMMER: null,
    DUTY_PUMP_SUMMER: null,
    RIVER_CUTOFF_MAOD: 8.20,
    ALERT_MAOD: 8.48,
    EMBANKMENT_CREST_MAOD: 8.80,
    TYPICAL_LOW_MAOD: 6.44,
    MAX_ON_RECORD_MAOD: 9.92
  },
  '52153': {
    DATUM_MAOD: 5.185,
    GROUND_INVERT_MAOD: 5.50,
    BASELINE_MAOD: 5.50,
    LEAD_PUMP: 6.40,
    DUTY_PUMP: 6.70,
    HEADLOCK_OVERFLOW_MAOD: 8.20,
    ALERT_MAOD: 8.20,
    TYPICAL_LOW_MAOD: 6.10,
    MAX_ON_RECORD_MAOD: 9.12
  },
  '52233': {
    SILL_MAOD: 4.20,
    HEADWALL_MAOD: 6.70,
    TRIGGER_MAOD: 7.20,
    MIN_DELTA_H: 0.05,
    UPSTREAM_ALERT_MAOD: 7.90,
    DOWNSTREAM_ALERT_MAOD: 7.60,
    ALERT_MAOD: 7.90,
    DATUM_MAOD: 0.00,
    BASELINE_MAOD: 4.20,
    TYPICAL_LOW_MAOD: 6.01,
    MAX_ON_RECORD_MAOD: 8.50
  },
  '52158': { CREST_MAOD: 7.80, ALERT_MAOD: 7.50, DATUM_MAOD: 0.00, BASELINE_MAOD: 3.50, TYPICAL_LOW_MAOD: 3.55, MAX_ON_RECORD_MAOD: 7.80 },
  '52159': { CREST_MAOD: 7.80, ALERT_MAOD: 3.80, GROUND_MAOD: 1.80, DATUM_MAOD: 0.00, BASELINE_MAOD: 1.80, TYPICAL_LOW_MAOD: 2.50, MAX_ON_RECORD_MAOD: 5.89 },
  '52124': { ALERT_MAOD: 6.10, DATUM_MAOD: 0.00, BASELINE_MAOD: 0.50, TYPICAL_LOW_MAOD: 1.20, MAX_ON_RECORD_MAOD: 8.09 },
  '52163': { ESTUARY_ALERT_MAOD: 6.50, ALERT_MAOD: 6.50, DATUM_MAOD: 0.00, BASELINE_MAOD: -1.50, TYPICAL_LOW_MAOD: -1.50, MAX_ON_RECORD_MAOD: 7.09 },
  '52234': { ALERT_MAOD: 7.60, DATUM_MAOD: 0.00, BASELINE_MAOD: 4.20, TYPICAL_LOW_MAOD: 6.01, MAX_ON_RECORD_MAOD: 7.90 },
  '52157': { CREST_MAOD: 7.30, PRE_SPILL_MAOD: 7.15, KSD_CONVEYANCE_MAOD: 6.00, A372_CROWN_MAOD: 8.00, ALERT_MAOD: 4.20, DATUM_MAOD: 0.00, BASELINE_MAOD: 2.30, TYPICAL_LOW_MAOD: 2.33, MAX_ON_RECORD_MAOD: 5.07 },
  'E9531': { ALERT_MAOD: 3.50, DATUM_MAOD: 0.00, BASELINE_MAOD: 1.00, TYPICAL_LOW_MAOD: 1.00, MAX_ON_RECORD_MAOD: 4.44 },
  'E9094': { INLAND_ALERT_MAOD: 3.50, ALERT_MAOD: 3.50, DATUM_MAOD: 0.00, BASELINE_MAOD: 0.50, TYPICAL_LOW_MAOD: 1.00, MAX_ON_RECORD_MAOD: 4.07 },
  '52152': { DATUM_MAOD: 5.000, BASELINE_MAOD: 5.81, TYPICAL_LOW_MAOD: 5.94, ALERT_MAOD: 6.90, TYPICAL_HIGH_MAOD: 7.06, LANGPORT_MUCHELNEY_ROAD_MAOD: 7.30, LONGLOAD_ROAD_MAOD: 7.86, THORNEY_ROAD_MAOD: 7.93, PROPERTY_WARNING_MAOD: 8.35, DRAYTON_LAW_LANE_MAOD: 8.80, MAX_ON_RECORD_MAOD: 8.88 },
  '52155': { DATUM_MAOD: 0.000, BASELINE_MAOD: 3.60, TYPICAL_LOW_MAOD: 4.06, ALERT_MAOD: 5.17, MAX_ON_RECORD_MAOD: 6.675 },
  '52121': { ALERT_MAOD: 59.50, DATUM_MAOD: 59.20, BASELINE_MAOD: 59.20, TYPICAL_LOW_MAOD: 59.22, TYPICAL_HIGH_MAOD: 59.40, MAX_ON_RECORD_MAOD: 59.588 },
  '52117': { ALERT_MAOD: null, ALERT_LOCAL_M: 3.10, DATUM_MAOD: null, BASELINE_LOCAL_M: 0.00, TYPICAL_LOW_LOCAL_M: 0.116, TYPICAL_HIGH_LOCAL_M: 3.100, MAX_ON_RECORD_LOCAL_M: 4.565 },
  '52112': { ALERT_MAOD: 12.30, DATUM_MAOD: 9.30, BASELINE_MAOD: 9.30, TYPICAL_LOW_MAOD: 9.356, TYPICAL_HIGH_MAOD: 12.20, MAX_ON_RECORD_MAOD: 13.291 },
  '52113': { ALERT_MAOD: null, ALERT_LOCAL_M: 0.60, DATUM_MAOD: null, BASELINE_LOCAL_M: 0.00, TYPICAL_LOW_LOCAL_M: 0.026, TYPICAL_HIGH_LOCAL_M: 0.600, MAX_ON_RECORD_LOCAL_M: 2.860 },
  '52130': { ALERT_MAOD: 64.05, DATUM_MAOD: 62.95, BASELINE_MAOD: 62.95, TYPICAL_LOW_MAOD: 62.989, TYPICAL_HIGH_MAOD: 64.05, MAX_ON_RECORD_MAOD: 65.292 },
  '52115': { ALERT_MAOD: 36.40, DATUM_MAOD: 35.00, BASELINE_MAOD: 35.00, TYPICAL_LOW_MAOD: 35.124, TYPICAL_HIGH_MAOD: 36.20, MAX_ON_RECORD_MAOD: 37.632 },
  '52114': { ALERT_MAOD: 16.23, DATUM_MAOD: 14.73, BASELINE_MAOD: 14.76, TYPICAL_LOW_MAOD: 14.805, TYPICAL_HIGH_MAOD: 16.03, MAX_ON_RECORD_MAOD: 16.932 },
  '52125': { ALERT_MAOD: 7.61, DATUM_MAOD: 0.00, BASELINE_MAOD: 4.72, TYPICAL_LOW_MAOD: 4.554, TYPICAL_HIGH_MAOD: 7.613, MAX_ON_RECORD_MAOD: 7.947 },
  '52208': { ALERT_MAOD: 67.00, DATUM_MAOD: 63.286, BASELINE_MAOD: 63.292, TYPICAL_LOW_MAOD: 63.525, TYPICAL_HIGH_MAOD: 67.000, MAX_ON_RECORD_MAOD: 73.986 },
  '52211': { ALERT_MAOD: 57.67, DATUM_MAOD: 57.000, BASELINE_MAOD: 57.200, TYPICAL_LOW_MAOD: 57.190, TYPICAL_HIGH_MAOD: 57.673, MAX_ON_RECORD_MAOD: 59.692 },
  '52207': { ALERT_MAOD: 21.84, DATUM_MAOD: 19.680, BASELINE_MAOD: 19.710, TYPICAL_LOW_MAOD: 19.754, TYPICAL_HIGH_MAOD: 21.840, MAX_ON_RECORD_MAOD: 24.131 },
  '52206': { ALERT_MAOD: 8.71, DATUM_MAOD: 7.710, BASELINE_MAOD: 7.710, TYPICAL_LOW_MAOD: 7.852, TYPICAL_HIGH_MAOD: 8.510, MAX_ON_RECORD_MAOD: 8.907 },
  '52226': { ALERT_MAOD: 124.74, DATUM_MAOD: 124.338, BASELINE_MAOD: 124.338, TYPICAL_LOW_MAOD: 124.338, TYPICAL_HIGH_MAOD: 124.738, MAX_ON_RECORD_MAOD: 125.940 },
  E4660: { ALERT_MAOD: 120.89, DATUM_MAOD: 120.388, BASELINE_MAOD: 120.391, TYPICAL_LOW_MAOD: 120.408, TYPICAL_HIGH_MAOD: 120.888, MAX_ON_RECORD_MAOD: 122.290 },
  '52212': { ALERT_MAOD: null, ALERT_LOCAL_M: 0.47, DATUM_MAOD: null, BASELINE_LOCAL_M: 0.06, TYPICAL_LOW_LOCAL_M: 0.085, TYPICAL_HIGH_LOCAL_M: 0.468, MAX_ON_RECORD_LOCAL_M: 1.171 },
  '52213': { ALERT_MAOD: 2.04, DATUM_MAOD: 0.00, BASELINE_MAOD: 1.250, TYPICAL_LOW_MAOD: 1.586, TYPICAL_HIGH_MAOD: 2.042, MAX_ON_RECORD_MAOD: 3.090 },
  E10525: { ALERT_MAOD: null, DATUM_MAOD: 0.00, BASELINE_MAOD: 0.50 },
  E10565: { ALERT_MAOD: null, ALERT_LOCAL_M: null, DATUM_MAOD: null },
  E9092: { ALERT_MAOD: null, DATUM_MAOD: 0.00, BASELINE_MAOD: 1.50 },
  '52205': { ALERT_MAOD: 28.68, DATUM_MAOD: 27.916, BASELINE_MAOD: 28.016, TYPICAL_LOW_MAOD: 28.335, TYPICAL_HIGH_MAOD: 28.681, MAX_ON_RECORD_MAOD: 29.317 },
  '52229': { ALERT_MAOD: null, ALERT_LOCAL_M: 0.36, DATUM_MAOD: null, BASELINE_LOCAL_M: 0.014, TYPICAL_LOW_LOCAL_M: 0.078, TYPICAL_HIGH_LOCAL_M: 0.360, MAX_ON_RECORD_LOCAL_M: 0.642 },
  '51130': { ALERT_MAOD: null, DATUM_MAOD: 0.00 },

  // Named aliases for backward compatibility
  HOOKBRIDGE: {
    CREST_MAOD: 7.45,
    ALERT_MAOD: 7.15
  },
  BALTMOOR: {
    CREST_MAOD: 7.80,
    ALERT_MAOD: 7.50
  },
  MONKS_LEAZE: {
    SILL_MAOD: 4.20,
    HEADWALL_MAOD: 6.70,
    TRIGGER_MAOD: 7.20,
    MIN_DELTA_H: 0.05,
    UPSTREAM_ALERT_MAOD: 7.90,
    DOWNSTREAM_ALERT_MAOD: 7.60
  },
  BEERWALL: {
    CREST_MAOD: 7.30,
    PRE_SPILL_MAOD: 7.15,
    KSD_CONVEYANCE_MAOD: 6.00,
    A372_CROWN_MAOD: 8.00,
    ALERT_MAOD: 4.20
  },
  CURRY_MOOR: {
    GROUND_MAOD: 2.10,
    LEAD_PUMP_WINTER: 4.00,
    DUTY_PUMP_WINTER: 4.55,
    LEAD_PUMP_SUMMER: 4.60,
    DUTY_PUMP_SUMMER: 4.80,
    MOBILE_ORDERED_MAOD: 5.80,
    MOBILE_ACTIVE_MAOD: 6.10,
    CRITICAL_MAOD: 6.50,
    CRITICAL_SPILL_MAOD: 7.35,
    ALERT_MAOD: 6.50,
    CREST_MAOD: 7.45,
    ATHELNEY_CREST_MAOD: 7.35
  },
  ATHELNEY: {
    CREST_MAOD: 7.35
  },
  NORTHMOOR: {
    GROUND_MAOD: 1.80,
    LEAD_PUMP_WINTER: 3.40,
    DUTY_PUMP_WINTER: 3.70,
    LEAD_PUMP_SUMMER: 4.00,
    DUTY_PUMP_SUMMER: 4.20,
    MOBILE_ORDERED_MAOD: 4.80,
    MOBILE_ACTIVE_MAOD: 5.20,
    CRITICAL_MAOD: 5.60,
    CRITICAL_SPILL_MAOD: 7.80,
    ALERT_MAOD: 3.80,
    CREST_MAOD: 7.80
  },
  DUNBALL: {
    ESTUARY_ALERT_MAOD: 6.50,
    INLAND_ALERT_MAOD: 3.50
  },
  HUISH_EPISCOPI: {
    DATUM_MAOD: 5.000,
    GROUND_INVERT_MAOD: 5.80,
    LEAD_PUMP_WINTER: null,
    DUTY_PUMP_WINTER: null,
    LEAD_PUMP_SUMMER: null,
    DUTY_PUMP_SUMMER: null,
    RIVER_CUTOFF_MAOD: 8.20,
    ALERT_MAOD: 8.48,
    EMBANKMENT_CREST_MAOD: 8.80
  },
  MIDELNEY: {
    DATUM_MAOD: 5.185,
    GROUND_INVERT_MAOD: 5.50,
    LEAD_PUMP: 6.40,
    DUTY_PUMP: 6.70,
    HEADLOCK_OVERFLOW_MAOD: 8.20,
    ALERT_MAOD: 8.20
  },
  STANMOOR: {
    GROUND_MAOD: 2.10,
    LEAD_PUMP_WINTER: 4.10,
    DUTY_PUMP_WINTER: 4.55,
    LEAD_PUMP_SUMMER: 4.70,
    DUTY_PUMP_SUMMER: 4.90,
    MOBILE_ORDERED_MAOD: 5.80,
    MOBILE_ACTIVE_MAOD: 6.10,
    CRITICAL_MAOD: 7.35,
    CRITICAL_SPILL_MAOD: 7.35
  },
  WET_MOOR: {
    GROUND_MAOD: 5.80,
    LEAD_PUMP_WINTER: null,
    DUTY_PUMP_WINTER: null,
    LEAD_PUMP_SUMMER: null,
    DUTY_PUMP_SUMMER: null,
    RIVER_CUTOFF_MAOD: 8.20,
    MOBILE_ORDERED_MAOD: null,
    MOBILE_ACTIVE_MAOD: null,
    CRITICAL_MAOD: null,
    CRITICAL_SPILL_MAOD: null
  },
  WEST_SEDGEMOOR: {
    GROUND_MAOD: 3.60,
    LEAD_PUMP_WINTER: null,
    DUTY_PUMP_WINTER: null,
    LEAD_PUMP_SUMMER: null,
    DUTY_PUMP_SUMMER: null,
    MOBILE_ORDERED_MAOD: null,
    MOBILE_ACTIVE_MAOD: null,
    CRITICAL_MAOD: null,
    CRITICAL_SPILL_MAOD: null
  },
  WESTONZOYLAND: {
    GROUND_MAOD: 1.80,
    LEAD_PUMP_WINTER: null,
    DUTY_PUMP_WINTER: null,
    LEAD_PUMP_SUMMER: null,
    DUTY_PUMP_SUMMER: null,
    MOBILE_ORDERED_MAOD: null,
    MOBILE_ACTIVE_MAOD: null,
    CRITICAL_MAOD: null,
    CRITICAL_SPILL_MAOD: null
  }
};

/**
 * Pre-Overtopping 30cm Warning Alert Thresholds (mAOD)
 */
export const PRE_OVERTOPPING_THRESHOLDS = {
  HOOKBRIDGE_ALERT_MAOD: HYDRO_THRESHOLDS.HOOKBRIDGE.ALERT_MAOD, // 30cm below 7.45m crest
  BALTMOOR_ALERT_MAOD: HYDRO_THRESHOLDS.BALTMOOR.ALERT_MAOD     // 30cm below 7.80m crest
};

/**
 * Canonical Seasonal Pumping Station Regimes & Operational Thresholds (mAOD) [RULE-SSOT-01]
 * Source: Environment Agency Somerset Levels & Moors Trigger Point Plan (OGL v3.0)
 */
export const CANONICAL_PUMP_THRESHOLDS = Object.freeze({
  currymoor_ps: Object.freeze({
    summer: Object.freeze({
      lead: HYDRO_THRESHOLDS.CURRY_MOOR.LEAD_PUMP_SUMMER,
      duty: HYDRO_THRESHOLDS.CURRY_MOOR.DUTY_PUMP_SUMMER,
      mobile_order: HYDRO_THRESHOLDS.CURRY_MOOR.MOBILE_ORDERED_MAOD,
      mobile_active: HYDRO_THRESHOLDS.CURRY_MOOR.MOBILE_ACTIVE_MAOD,
      critical_spill: HYDRO_THRESHOLDS.CURRY_MOOR.CRITICAL_SPILL_MAOD
    }),
    winter: Object.freeze({
      lead: HYDRO_THRESHOLDS.CURRY_MOOR.LEAD_PUMP_WINTER,
      duty: HYDRO_THRESHOLDS.CURRY_MOOR.DUTY_PUMP_WINTER,
      mobile_order: HYDRO_THRESHOLDS.CURRY_MOOR.MOBILE_ORDERED_MAOD,
      mobile_active: HYDRO_THRESHOLDS.CURRY_MOOR.MOBILE_ACTIVE_MAOD,
      critical_spill: HYDRO_THRESHOLDS.CURRY_MOOR.CRITICAL_SPILL_MAOD
    })
  }),
  stanmoor_ps: Object.freeze({
    summer: Object.freeze({
      lead: HYDRO_THRESHOLDS.STANMOOR.LEAD_PUMP_SUMMER,
      duty: HYDRO_THRESHOLDS.STANMOOR.DUTY_PUMP_SUMMER,
      mobile_order: HYDRO_THRESHOLDS.STANMOOR.MOBILE_ORDERED_MAOD,
      mobile_active: HYDRO_THRESHOLDS.STANMOOR.MOBILE_ACTIVE_MAOD,
      critical_spill: HYDRO_THRESHOLDS.STANMOOR.CRITICAL_SPILL_MAOD
    }),
    winter: Object.freeze({
      lead: HYDRO_THRESHOLDS.STANMOOR.LEAD_PUMP_WINTER,
      duty: HYDRO_THRESHOLDS.STANMOOR.DUTY_PUMP_WINTER,
      mobile_order: HYDRO_THRESHOLDS.STANMOOR.MOBILE_ORDERED_MAOD,
      mobile_active: HYDRO_THRESHOLDS.STANMOOR.MOBILE_ACTIVE_MAOD,
      critical_spill: HYDRO_THRESHOLDS.STANMOOR.CRITICAL_SPILL_MAOD
    })
  }),
  saltmoor_ps: Object.freeze({
    summer: Object.freeze({
      lead: HYDRO_THRESHOLDS.NORTHMOOR.LEAD_PUMP_SUMMER,
      duty: HYDRO_THRESHOLDS.NORTHMOOR.DUTY_PUMP_SUMMER,
      mobile_order: HYDRO_THRESHOLDS.NORTHMOOR.MOBILE_ORDERED_MAOD,
      mobile_active: HYDRO_THRESHOLDS.NORTHMOOR.MOBILE_ACTIVE_MAOD,
      critical_spill: HYDRO_THRESHOLDS.NORTHMOOR.CRITICAL_SPILL_MAOD
    }),
    winter: Object.freeze({
      lead: HYDRO_THRESHOLDS.NORTHMOOR.LEAD_PUMP_WINTER,
      duty: HYDRO_THRESHOLDS.NORTHMOOR.DUTY_PUMP_WINTER,
      mobile_order: HYDRO_THRESHOLDS.NORTHMOOR.MOBILE_ORDERED_MAOD,
      mobile_active: HYDRO_THRESHOLDS.NORTHMOOR.MOBILE_ACTIVE_MAOD,
      critical_spill: HYDRO_THRESHOLDS.NORTHMOOR.CRITICAL_SPILL_MAOD
    })
  }),
  northmoor_ps: Object.freeze({
    summer: Object.freeze({ lead: 4.10, duty: 4.30, mobile_order: 4.80, mobile_active: 5.20, critical_spill: 7.80 }),
    winter: Object.freeze({ lead: 3.50, duty: 3.80, mobile_order: 4.80, mobile_active: 5.20, critical_spill: 7.80 })
  }),
  dunball_mobile_ps: Object.freeze({
    summer: Object.freeze({ lead: 3.10, duty: 3.30, mobile_order: 3.50, mobile_active: 3.70, critical_spill: 4.10 }),
    winter: Object.freeze({ lead: 2.80, duty: 3.10, mobile_order: 3.30, mobile_active: 3.50, critical_spill: 3.80 })
  })
});

/**
 * Canonical Physical Hysteresis Deadbands (m) [RULE-SSOT-01]
 * Directional deadbands (delta) preventing high-frequency sensor noise flapping.
 */
export const HYDRO_DEADBANDS = {
  weir_crest: 0.03,    // 3cm weir crest overtopping exit
  pre_spill: 0.05,     // 5cm approaching buffer exit
  polder_pump: 0.05,   // 5cm pumping station deactivation
  road_crown: 0.03,    // 3cm road inundation clearance exit
  road_caution: 0.05,  // 5cm road caution margin exit
  inter_moor: 0.03,    // 3cm Cuts Road cascade cessation
  clyse_head: 0.05,    // 5cm dual-gauge differential head (exceeds 2-sigma combined sensor noise)
  reverse_lock: 0.10,  // 10cm reverse head deadband preventing baseflow flapping
  tidal_flap: 0.05,    // 5cm sea flap cracking head differential
  river_gauge: 0.05    // 5cm in-channel typical-high clearance
};

/**
 * Sanitizes and validates stage values against plausibility bounds (-8.0m to 100.0m AOD / ASD) (SEC-06).
 * Accommodates Bristol Channel spring low tides (e.g., Hinkley Point down to ~-6.3m AOD)
 * and upper Tone catchment gauges (e.g., Greenham ~76m AOD) while rejecting EA fault sentinels (-99, 244514).
 */
export function sanitizeStageValue(val) {
  if (val === null || val === undefined || typeof val !== 'number' || !Number.isFinite(val)) {
    return null;
  }
  if (val < STAGE_PLAUSIBILITY_MIN_M || val > STAGE_PLAUSIBILITY_MAX_M) {
    return null; // Out of bounds telemetry outlier
  }
  return val;
}

/**
 * Canonical Environment Agency Flood Alert & Warning Areas Catalog [RULE-SSOT-01]
 * Authoritative Single Source of Truth for Somerset Catchment Target Areas
 * Source: UK Environment Agency Flood Monitoring Service (Open Government Licence v3.0)
 */
export const EA_FLOOD_AREA_CATALOG = Object.freeze({
  // ==========================================
  // Broad Flood Alert Areas (Severity Level 3)
  // ==========================================
  '112WAFTPM': Object.freeze({
    notation: '112WAFTPM',
    type: 'FLOOD_ALERT_AREA',
    name: 'Lower Tone and Parrett Moors',
    description: 'Lower Tone and Parrett Moors including Curry Moor, Hay Moor, North Moor, Salt Moor, Stan Moor and West Moor.',
    catchment: 'tone_parrett',
    primary_gauges: Object.freeze(['52118', '52127', '52158', '52159']),
    associated_roads: Object.freeze(['cuts_road', 'new_road_curry', 'stan_moor_road', 'moorland_new_cut_road'])
  }),
  '112WAFYPM': Object.freeze({
    notation: '112WAFYPM',
    type: 'FLOOD_ALERT_AREA',
    name: 'River Yeo and River Parrett Moors around Muchelney and Thorney',
    description: 'River Yeo and River Parrett Moors including Muchelney, Thorney and surrounding agricultural lowlands.',
    catchment: 'yeo_parrett',
    primary_gauges: Object.freeze(['52120', '52153', '52119']),
    associated_roads: Object.freeze(['muchelney_access', 'bicknells_bridge_access'])
  }),
  '112WAFYPL': Object.freeze({
    notation: '112WAFYPL',
    type: 'FLOOD_ALERT_AREA',
    name: 'River Yeo and Parrett, The Levels',
    description: "River Yeo, River Parrett, King's Sedgemoor Drain, and River Sowy across the Somerset Levels and Moors.",
    catchment: 'levels_general',
    primary_gauges: Object.freeze(['52127', '52159', '52233', '52125', '52157', 'E9531']),
    associated_roads: Object.freeze(['cuts_road', 'new_road_curry', 'beer_wall_a372'])
  }),
  '112WAFYPY': Object.freeze({
    notation: '112WAFYPY',
    type: 'FLOOD_ALERT_AREA',
    name: 'River Yeo and Parrett, Yeovilton to Huish Episcopi',
    description: 'River Yeo and River Parrett valley corridor from Yeovilton downstream to Huish Episcopi.',
    catchment: 'yeo',
    primary_gauges: Object.freeze(['52112', '52120']),
    associated_roads: Object.freeze(['muchelney_access'])
  }),
  '112WAFYPU': Object.freeze({
    notation: '112WAFYPU',
    type: 'FLOOD_ALERT_AREA',
    name: 'River Yeo and Parrett, Upper Reaches',
    description: 'Upper reaches of the River Yeo, River Parrett, and River Cary feeding into the Somerset Levels.',
    catchment: 'yeo_parrett',
    primary_gauges: Object.freeze(['52116', '52119', '52120']),
    associated_roads: Object.freeze([])
  }),
  '112WAFTSSR': Object.freeze({
    notation: '112WAFTSSR',
    type: 'FLOOD_ALERT_AREA',
    name: 'South Somerset Rivers, Upper Reaches',
    description: 'Upper River Parrett and River Isle including Chiselborough, Isle Brewers, Fivehead, and Ilford Bridges.',
    catchment: 'parrett_isle',
    primary_gauges: Object.freeze(['52116', '52119', '52115', '52114', '52153']),
    associated_roads: Object.freeze([])
  }),
  '112WAFTSES': Object.freeze({
    notation: '112WAFTSES',
    type: 'FLOOD_ALERT_AREA',
    name: 'South East Somerset Rivers, Upper Reaches',
    description: 'Upper River Yeo, River Cam, River Wriggle, Barwick Stream, and West Coker Stream feeding into Huish Episcopi.',
    catchment: 'yeo',
    primary_gauges: Object.freeze(['52121', '52130', '52117', '52113', '52112', '52120']),
    associated_roads: Object.freeze([])
  }),
  '112WAFRTC': Object.freeze({
    notation: '112WAFRTC',
    type: 'FLOOD_ALERT_AREA',
    name: 'River Tone catchment',
    description: 'River Tone, Hillfarrance Brook, and Halsewater Stream through Taunton downstream toward Hookbridge.',
    catchment: 'tone',
    primary_gauges: Object.freeze(['52111', '52162', '52118']),
    associated_roads: Object.freeze([])
  }),
  '112WAFTESR': Object.freeze({
    notation: '112WAFTESR',
    type: 'FLOOD_ALERT_AREA',
    name: 'East Somerset Rivers (River Brue & River Sheppey)',
    description: 'River Brue, River Sheppey, North Drain, and South Drain (Glastonbury, Meare, Westhay, Bruton) north of the Polden Hills.',
    catchment: 'brue_sheppey',
    is_monitored_catchment: true,
    monitoring_status: 'MONITORED',
    monitoring_note: null,
    primary_gauges: Object.freeze(['52208', '52211', '52207', '52206', '52226', 'E4660', '52212', '52213']),
    associated_roads: Object.freeze(['b3151_glastonbury_meare', 'a39_street_glastonbury'])
  }),
  '112WAFYPB': Object.freeze({
    notation: '112WAFYPB',
    type: 'FLOOD_ALERT_AREA',
    name: 'River Yeo and Parrett, Bridgwater to the Coast',
    description: "Lower River Parrett and King's Sedgemoor Drain from Bridgwater to Dunball and the Bristol Channel coast.",
    catchment: 'parrett_estuary',
    primary_gauges: Object.freeze(['52124', '52163', 'E9094']),
    associated_roads: Object.freeze([])
  }),
  '112WAFBCR': Object.freeze({
    notation: '112WAFBCR',
    type: 'FLOOD_ALERT_AREA',
    name: 'Bridgwater, Cannington and Combwich rivers',
    description: 'Huntworth Business Park Rhyne, Stockmoor Rhyne, Hamp Brook, Durleigh Brook, Cannington Brook, and Combwich Brook.',
    catchment: 'parrett_estuary',
    primary_gauges: Object.freeze(['52124', '52163']),
    associated_roads: Object.freeze([])
  }),
  '112WATSOM3': Object.freeze({
    notation: '112WATSOM3',
    type: 'FLOOD_ALERT_AREA',
    name: 'Somerset coast at Minehead, Bridgwater, Burnham-on-Sea and Uphill to Kingston Seymour',
    description: 'Bristol Channel coastal flood alert covering Bridgwater Bay, Dunball, and the Parrett Estuary coast.',
    catchment: 'parrett_estuary',
    primary_gauges: Object.freeze(['52163', '52124']),
    associated_roads: Object.freeze([])
  }),

  // ============================================
  // Specific Flood Warning Areas (Severity 2 / 1)
  // ============================================
  '112FWFCUR10A': Object.freeze({
    notation: '112FWFCUR10A',
    type: 'FLOOD_WARNING_AREA',
    name: 'Curry Moor and Hay Moor',
    description: 'Curry Moor and Hay Moor including Cuts Road and New Road.',
    catchment: 'tone',
    primary_gauges: Object.freeze(['52118', '52127']),
    associated_roads: Object.freeze(['cuts_road', 'new_road_curry'])
  }),
  '112FWFEAS10A': Object.freeze({
    notation: '112FWFEAS10A',
    type: 'FLOOD_WARNING_AREA',
    name: 'A361 East Lyng to Burrowbridge',
    description: 'A361 regional corridor between East Lyng and Burrowbridge.',
    catchment: 'tone_parrett',
    primary_gauges: Object.freeze(['52158', '52127']),
    associated_roads: Object.freeze(['a361_burrowbridge'])
  }),
  '112FWFSAL10A': Object.freeze({
    notation: '112FWFSAL10A',
    type: 'FLOOD_WARNING_AREA',
    name: 'Salt Moor and North Moor',
    description: 'Salt Moor and North Moor including Moorland and Fordgate.',
    catchment: 'parrett',
    primary_gauges: Object.freeze(['52158', '52159']),
    associated_roads: Object.freeze(['moorland_new_cut_road'])
  }),
  '112FWFSTA10A': Object.freeze({
    notation: '112FWFSTA10A',
    type: 'FLOOD_WARNING_AREA',
    name: 'Stan Moor (Athelney and Curload)',
    description: 'Stan Moor including Stan Moor Road near Curload and Athelney.',
    catchment: 'tone',
    primary_gauges: Object.freeze(['52118', '52127']),
    associated_roads: Object.freeze(['stan_moor_road'])
  }),
  '112FWFMTM10A': Object.freeze({
    notation: '112FWFMTM10A',
    type: 'FLOOD_WARNING_AREA',
    name: 'Muchelney, Thorney and surrounding properties',
    description: 'Properties and roads in Muchelney and Thorney.',
    catchment: 'yeo_parrett',
    primary_gauges: Object.freeze(['52120', '52119']),
    associated_roads: Object.freeze(['muchelney_access', 'bicknells_bridge_access'])
  }),
  '112FWTBRI03': Object.freeze({
    notation: '112FWTBRI03',
    type: 'FLOOD_WARNING_AREA',
    name: 'Tidal Parrett at Burrowbridge, Stathe and Moorland',
    description: 'Tidal River Parrett downstream from Oath Lock through Burrowbridge to Moorland.',
    catchment: 'parrett',
    primary_gauges: Object.freeze(['52125', '52158', '52124']),
    associated_roads: Object.freeze(['a361_burrowbridge'])
  }),
  '112FWTCOM02': Object.freeze({
    notation: '112FWTCOM02',
    type: 'FLOOD_WARNING_AREA',
    name: 'Dunball Reach and Combwich on Parrett Estuary',
    description: 'Tidal flood warning zone around Dunball Sluice and Combwich wharf.',
    catchment: 'parrett_estuary',
    primary_gauges: Object.freeze(['52163', 'E9094']),
    associated_roads: Object.freeze([])
  }),
  '112FWFPAR20A': Object.freeze({
    notation: '112FWFPAR20A',
    type: 'FLOOD_WARNING_AREA',
    name: 'Upper River Parrett from South Petherton to Langport',
    description: "Upper River Parrett corridor upstream of Monk's Leaze Clyse.",
    catchment: 'parrett',
    primary_gauges: Object.freeze(['52116', '52119']),
    associated_roads: Object.freeze([])
  }),
  '112FWFPAR30A': Object.freeze({
    notation: '112FWFPAR30A',
    type: 'FLOOD_WARNING_AREA',
    name: 'River Parrett at Langport and Westover Trading Estate',
    description: 'Langport town bridge and Westover commercial area.',
    catchment: 'parrett',
    primary_gauges: Object.freeze(['52119', '52233']),
    associated_roads: Object.freeze([])
  }),
  '112FWFTON30A': Object.freeze({
    notation: '112FWFTON30A',
    type: 'FLOOD_WARNING_AREA',
    name: 'River Tone from Taunton to Ham (Bathpool, Ham)',
    description: 'River Tone downstream of Taunton including Bathpool outfall.',
    catchment: 'tone',
    primary_gauges: Object.freeze(['52111', '52162', '52118']),
    associated_roads: Object.freeze([])
  }),
  '112FWFBRU10A': Object.freeze({
    notation: '112FWFBRU10A',
    type: 'FLOOD_WARNING_AREA',
    name: 'River Brue from Bruton Dam to Lovington',
    description: 'River Brue corridor from Bruton Dam downstream through Bruton Surgery to Lovington.',
    catchment: 'brue_sheppey',
    primary_gauges: Object.freeze(['52208', '52211', '52207']),
    associated_roads: Object.freeze([])
  }),
  '112FWFBRU20A': Object.freeze({
    notation: '112FWFBRU20A',
    type: 'FLOOD_WARNING_AREA',
    name: 'River Brue at Bruton Town',
    description: 'River Brue urban flood warning area at Bruton Town.',
    catchment: 'brue_sheppey',
    primary_gauges: Object.freeze(['52208', '52211']),
    associated_roads: Object.freeze([])
  }),
  '112FWFBRU30A': Object.freeze({
    notation: '112FWFBRU30A',
    type: 'FLOOD_WARNING_AREA',
    name: 'River Brue from Lovington to Highbridge (low-lying incl. B3151 Glastonbury–Meare)',
    description: 'Low-lying River Brue properties and roads from Lovington to Highbridge including B3151 Glastonbury–Meare, Westhay Bridge, and Tadham Moor.',
    catchment: 'brue_sheppey',
    primary_gauges: Object.freeze(['52207', '52206', '52213']),
    associated_roads: Object.freeze(['b3151_glastonbury_meare'])
  }),
  '112FWFBRU30B': Object.freeze({
    notation: '112FWFBRU30B',
    type: 'FLOOD_WARNING_AREA',
    name: 'River Brue from Lovington to Highbridge (incl. A39 Street–Glastonbury)',
    description: 'River Brue properties and corridors from Lovington to Highbridge including A39 Street–Glastonbury, Baltonsborough, and Lydfords.',
    catchment: 'brue_sheppey',
    primary_gauges: Object.freeze(['52207', '52206']),
    associated_roads: Object.freeze(['a39_street_glastonbury'])
  }),
  '112FWFSHE10A': Object.freeze({
    notation: '112FWFSHE10A',
    type: 'FLOOD_WARNING_AREA',
    name: 'River Sheppey from Shepton Mallet to Lower Godney',
    description: 'River Sheppey corridor from Shepton Mallet downstream through Croscombe, Wells, and Fenny Castle to Lower Godney.',
    catchment: 'brue_sheppey',
    primary_gauges: Object.freeze(['52226', 'E4660', '52212']),
    associated_roads: Object.freeze([])
  }),
  '112FWTBUR03': Object.freeze({
    notation: '112FWTBUR03',
    type: 'FLOOD_WARNING_AREA',
    name: 'Somerset coast at Burnham-on-Sea, Huntspill, Highbridge and Mark',
    description: 'Coastal and tidal outfall flood warning area at Burnham-on-Sea, Huntspill Sluice, Highbridge, and Mark.',
    catchment: 'brue_sheppey',
    primary_gauges: Object.freeze(['E9092', 'E10525']),
    associated_roads: Object.freeze([])
  }),
  '112WAFTNSA': Object.freeze({
    notation: '112WAFTNSA',
    type: 'FLOOD_ALERT_AREA',
    name: 'North Somerset area',
    description: 'North Somerset Flood Alert Area covering Somerset River Axe and Cheddar Yeo, alongside Congresbury Yeo and River Banwell.',
    catchment: 'axe_cheddar',
    is_monitored_catchment: true,
    monitoring_status: 'PARTIAL_CATCHMENT',
    monitoring_note: 'EA area 112WAFTNSA also covers excluded Congresbury Yeo & River Banwell; mid/lower Axe Valley has no live 15-min EA gauges.',
    primary_gauges: Object.freeze(['52205', '52229', '51130']),
    associated_roads: Object.freeze([])
  }),
  '112FWTBRE03': Object.freeze({
    notation: '112FWTBRE03',
    type: 'FLOOD_WARNING_AREA',
    name: 'Somerset coast at Brean and Lympsham',
    description: 'Coastal and River Axe estuary tidal flood warning area including Brean, Lympsham, Bleadon, Loxton, Wick, and Edingworth.',
    catchment: 'axe_cheddar',
    primary_gauges: Object.freeze(['51130']),
    associated_roads: Object.freeze([])
  }),
  '112FWTUPH01': Object.freeze({
    notation: '112FWTUPH01',
    type: 'FLOOD_WARNING_AREA',
    name: 'Somerset coast at Uphill, River Axe outfall (Zone 1)',
    description: 'Coastal and River Axe outfall flood warning area at Uphill.',
    catchment: 'axe_cheddar',
    primary_gauges: Object.freeze(['51130']),
    associated_roads: Object.freeze([])
  }),
  '112FWTUPH02': Object.freeze({
    notation: '112FWTUPH02',
    type: 'FLOOD_WARNING_AREA',
    name: 'Somerset coast at Uphill, Great Rhyne & Axe mouth (Zone 2)',
    description: 'Coastal and Uphill Great Rhyne flood warning area at Uphill.',
    catchment: 'axe_cheddar',
    primary_gauges: Object.freeze(['51130']),
    associated_roads: Object.freeze([])
  })
});

/**
 * Canonical Network Asset Definitions [RULE-ENT-01] [RULE-TAX-06]
 * Structured canonical definitions covering all 6 physical asset classes.
 */
const GAUGE_ASSET_CATCHMENT_META = Object.freeze({
  '52108': Object.freeze({ catchment_id: 'tone', driving_rainfall_zones: Object.freeze(['tone_upland']) }),
  '52109': Object.freeze({ catchment_id: 'tone', driving_rainfall_zones: Object.freeze(['tone_upland']) }),
  '52111': Object.freeze({ catchment_id: 'tone', driving_rainfall_zones: Object.freeze(['tone_upland']) }),
  '52162': Object.freeze({ catchment_id: 'tone', driving_rainfall_zones: Object.freeze(['tone_upland']) }),
  '52116': Object.freeze({ catchment_id: 'parrett', driving_rainfall_zones: Object.freeze(['parrett_upland']) }),
  '52119': Object.freeze({ catchment_id: 'parrett', driving_rainfall_zones: Object.freeze(['parrett_upland']) }),
  '52125': Object.freeze({ catchment_id: 'parrett', driving_rainfall_zones: Object.freeze(['parrett_upland', 'moors_lowland']) }),
  '52120': Object.freeze({ catchment_id: 'yeo_isle', driving_rainfall_zones: Object.freeze(['parrett_upland']) }),
  '52121': Object.freeze({ catchment_id: 'yeo_isle', driving_rainfall_zones: Object.freeze(['parrett_upland']) }),
  '52117': Object.freeze({ catchment_id: 'yeo_isle', driving_rainfall_zones: Object.freeze(['parrett_upland']) }),
  '52112': Object.freeze({ catchment_id: 'yeo_isle', driving_rainfall_zones: Object.freeze(['parrett_upland']) }),
  '52113': Object.freeze({ catchment_id: 'yeo_isle', driving_rainfall_zones: Object.freeze(['parrett_upland']) }),
  '52130': Object.freeze({ catchment_id: 'yeo_isle', driving_rainfall_zones: Object.freeze(['parrett_upland']) }),
  '52153': Object.freeze({ catchment_id: 'yeo_isle', driving_rainfall_zones: Object.freeze(['isle_upland']) }),
  '52115': Object.freeze({ catchment_id: 'yeo_isle', driving_rainfall_zones: Object.freeze(['isle_upland']) }),
  '52114': Object.freeze({ catchment_id: 'yeo_isle', driving_rainfall_zones: Object.freeze(['isle_upland']) }),
  '52124': Object.freeze({ catchment_id: 'estuary', driving_rainfall_zones: Object.freeze(['parrett_upland', 'tone_upland', 'moors_lowland']) }),
  'E9531': Object.freeze({ catchment_id: 'sowy_ksd', driving_rainfall_zones: Object.freeze(['moors_lowland', 'parrett_upland']) }),
  '52152': Object.freeze({ catchment_id: 'yeo_isle', driving_rainfall_zones: Object.freeze(['parrett_upland', 'moors_lowland']) }),
  '52155': Object.freeze({ catchment_id: 'parrett', driving_rainfall_zones: Object.freeze(['parrett_upland', 'moors_lowland']) }),
  '52234': Object.freeze({ catchment_id: 'sowy_ksd', driving_rainfall_zones: Object.freeze(['parrett_upland', 'isle_upland', 'moors_lowland']) }),
  E9094: Object.freeze({ catchment_id: 'sowy_ksd', driving_rainfall_zones: Object.freeze(['moors_lowland', 'parrett_upland']) }),
  '52208': Object.freeze({ catchment_id: 'brue_sheppey', driving_rainfall_zones: Object.freeze(['brue_sheppey']) }),
  '52211': Object.freeze({ catchment_id: 'brue_sheppey', driving_rainfall_zones: Object.freeze(['brue_sheppey']) }),
  '52207': Object.freeze({ catchment_id: 'brue_sheppey', driving_rainfall_zones: Object.freeze(['brue_sheppey']) }),
  '52206': Object.freeze({ catchment_id: 'brue_sheppey', driving_rainfall_zones: Object.freeze(['brue_sheppey']) }),
  '52226': Object.freeze({ catchment_id: 'brue_sheppey', driving_rainfall_zones: Object.freeze(['brue_sheppey']) }),
  E4660: Object.freeze({ catchment_id: 'brue_sheppey', driving_rainfall_zones: Object.freeze(['brue_sheppey']) }),
  '52212': Object.freeze({ catchment_id: 'brue_sheppey', driving_rainfall_zones: Object.freeze(['brue_sheppey']) }),
  '52213': Object.freeze({ catchment_id: 'brue_sheppey', driving_rainfall_zones: Object.freeze(['brue_sheppey']) }),
  E10525: Object.freeze({ catchment_id: 'brue_sheppey', driving_rainfall_zones: Object.freeze(['brue_sheppey']) }),
  E10565: Object.freeze({ catchment_id: 'brue_sheppey', driving_rainfall_zones: Object.freeze(['brue_sheppey']) }),
  E9092: Object.freeze({ catchment_id: 'brue_sheppey', driving_rainfall_zones: Object.freeze(['brue_sheppey']) }),
  '52205': Object.freeze({ catchment_id: 'axe_cheddar', driving_rainfall_zones: Object.freeze(['axe_cheddar']) }),
  '52229': Object.freeze({ catchment_id: 'axe_cheddar', driving_rainfall_zones: Object.freeze(['axe_cheddar']) }),
  '51130': Object.freeze({ catchment_id: 'axe_cheddar', driving_rainfall_zones: Object.freeze(['axe_cheddar']) })
});

export const ASSET_DEFINITIONS = Object.freeze({
  // --- 1. ROADS ---
  cuts_road: Object.freeze({
    asset_type: 'road',
    asset_id: 'cuts_road',
    name: 'Cuts Road / Cutts Road (East Lyng ↔ Athelney)',
    aliases: Object.freeze(['Cutts Road']),
    catchment_id: 'tone',
    driving_rainfall_zones: Object.freeze(['tone_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: '52127',
    crown_elevation_mAOD: 7.35,
    caution_elevation_mAOD: 7.00,
    deadband_crown: HYDRO_DEADBANDS.road_crown,
    deadband_caution: HYDRO_DEADBANDS.road_caution,
    corridor_type: 'Polder Overflow Crossing',
    driving_station_label: 'Curry Moor Basin (52127)',
    ea_warning_target_area: '112FWFCUR10A',
    ea_target_area_name: 'Curry Moor and Hay Moor',
    survey_tier: 'TIER_1_SURVEYED',
    survey_label: '📐 SURVEYED CIVIL GEOMETRY',
    survey_tooltip: 'Concrete spillway relief crest surveyed at 7.35m AOD.',
    camera_id: 'athelney_cuts_rd',
    cam_url: 'https://thecfh.org/parretttonewsom.php#athelneyspillway',
    cam_label: 'Check Live Camera (Carriageway & Spillway) ↗',
    station_url: 'https://check-for-flooding.service.gov.uk/station/3064'
  }),
  muchelney_access: Object.freeze({
    asset_type: 'road',
    asset_id: 'muchelney_access',
    name: 'Muchelney Spine Road (Langport / Huish Episcopi ↔ Muchelney)',
    catchment_id: 'yeo_isle',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'isle_upland']),
    tidal_boundary_station: '52163',
    primary_station: '52152',
    // [RULE-THRESH-01] EA Flood Warning 112WAFYPM ties road flooding around Muchelney
    // (Langport–Muchelney >7.30m, Long Load >7.86m, Thorney >7.93m, Drayton Law Lane >8.80m AOD)
    // to Longload Main Drain at Huish Episcopi PS (EA 52152, RLOI 3379, datum +5.00m ODN,
    // typicalRange 5.94m–7.06m AOD, GOV.UK alertThreshold 6.90m AOD), verified against Jan–Feb 2026
    // Storm Chandra closures (52152 rose to 7.99–8.63m AOD while Law Lane 8.80m stayed open).
    crown_elevation_mAOD: 7.30,
    caution_elevation_mAOD: 6.90,
    deadband_crown: HYDRO_DEADBANDS.road_crown,
    deadband_caution: HYDRO_DEADBANDS.road_caution,
    corridor_type: 'Community Lifeline Spine',
    driving_station_label: 'Longload Main Drain @ Huish PS (52152)',
    ea_warning_target_area: '112FWFMTM10A',
    ea_target_area_name: 'Muchelney, Thorney and surrounding properties',
    survey_tier: 'TIER_2_TRIGGER_PLAN',
    survey_label: '⚠️ TRIGGER PROTOCOL (PENDING SURVEY)',
    survey_tooltip: 'EA Flood Warning 112WAFYPM sets Langport–Muchelney flooding at 7.30m AOD on Longload Main Drain (52152, RLOI 3379); 6.90m caution matches GOV.UK Station 3379 Alert level. Other 52152 approaches: Long Load 7.86m, Thorney 7.93m, raised Drayton Law Lane 8.80m.',
    camera_id: 'huish_episcopi',
    cam_url: 'https://thecfh.org/parretttonewsom.php#huish',
    cam_label: 'Check Live Camera (Huish PS Intake) ↗',
    station_url: 'https://check-for-flooding.service.gov.uk/station/3379'
  }),
  beer_wall_a372: Object.freeze({
    asset_type: 'road',
    asset_id: 'beer_wall_a372',
    name: 'A372 at Beer Wall / Greylake (Aller ↔ Othery)',
    catchment_id: 'sowy_ksd',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: '52157',
    crown_elevation_mAOD: 8.00, // ⚠️ PENDING AS-BUILT HIGHWAYS SURVEY (>8.00m AOD)
    caution_elevation_mAOD: 7.30, // Culvert relief activation threshold into 4 box culverts
    deadband_crown: HYDRO_DEADBANDS.road_crown,
    deadband_caution: HYDRO_DEADBANDS.road_caution,
    corridor_type: 'Engineered Culvert Crossing',
    driving_station_label: 'River Sowy @ Beerwall (52157)',
    ea_warning_target_area: '112WAFYPL',
    ea_target_area_name: "River Yeo and Parrett, The Levels (incl. River Sowy & KSD)",
    survey_tier: 'TIER_1_WEIR_PENDING_SURVEY_CROWN',
    survey_label: '⚠️ PENDING AS-BUILT SURVEY',
    survey_tooltip: 'Weir surveyed 7.30m; Carriageway Crown Pending As-Built Survey (>8.00m AOD).',
    station_url: 'https://check-for-flooding.service.gov.uk/station/3067'
  }),
  new_road_curry: Object.freeze({
    asset_type: 'road',
    asset_id: 'new_road_curry',
    name: 'New Road (West Lyng ↔ North Curry)',
    catchment_id: 'tone',
    driving_rainfall_zones: Object.freeze(['tone_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: '52127',
    crown_elevation_mAOD: 7.10, // ⚠️ PENDING TOPOGRAPHIC SURVEY (Council gate closure stage)
    caution_elevation_mAOD: 6.20,
    deadband_crown: HYDRO_DEADBANDS.road_crown,
    deadband_caution: HYDRO_DEADBANDS.road_caution,
    corridor_type: 'Moor Basin Highway',
    driving_station_label: 'Curry Moor Basin (52127)',
    ea_warning_target_area: '112FWFCUR10A',
    ea_target_area_name: 'Curry Moor and Hay Moor',
    survey_tier: 'TIER_2_TRIGGER_PLAN',
    survey_label: '⚠️ TRIGGER PROTOCOL (PENDING SURVEY)',
    survey_tooltip: 'Correlated to EA Moor stage and Somerset Council emergency gate closure triggers. Topographic road survey pending.',
    station_url: 'https://check-for-flooding.service.gov.uk/station/3064'
  }),
  a361_burrowbridge: Object.freeze({
    asset_type: 'road',
    asset_id: 'a361_burrowbridge',
    name: 'A361 Corridor (East Lyng ↔ Burrowbridge)',
    catchment_id: 'parrett',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'tone_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: '52158', // Baltmoor Wall / River Parrett at Burrowbridge
    secondary_station: '52127', // Curry Moor cascade
    crown_elevation_mAOD: 7.80, // ⚠️ PENDING AS-BUILT HIGHWAYS SURVEY (Baltmoor levee overtopping)
    caution_elevation_mAOD: 7.35, // Athelney cascade
    deadband_crown: HYDRO_DEADBANDS.road_crown,
    deadband_caution: HYDRO_DEADBANDS.road_caution,
    corridor_type: 'Strategic Regional Arterial',
    driving_station_label: 'Baltmoor (52158) & Curry Moor (52127)',
    ea_warning_target_area: '112FWFEAS10A',
    ea_target_area_name: 'A361 East Lyng to Burrowbridge',
    survey_tier: 'TIER_2_TRIGGER_PLAN',
    survey_label: '⚠️ TRIGGER PROTOCOL (PENDING SURVEY)',
    survey_tooltip: 'Correlated to Baltmoor levee and Curry Moor cascade triggers. As-built highways survey pending.',
    station_url: 'https://check-for-flooding.service.gov.uk/station/3400'
  }),
  bicknells_bridge_access: Object.freeze({
    asset_type: 'road',
    asset_id: 'bicknells_bridge_access',
    name: "Bicknell's Bridge & Huish Level (Langport ↔ Muchelney)",
    catchment_id: 'yeo_isle',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'isle_upland']),
    tidal_boundary_station: '52163',
    primary_station: '52120',
    crown_elevation_mAOD: null,
    caution_elevation_mAOD: null,
    deadband_crown: HYDRO_DEADBANDS.road_crown,
    deadband_caution: HYDRO_DEADBANDS.road_caution,
    corridor_type: 'Lowland Rural Connector',
    driving_station_label: 'River Yeo @ Huish (52120)',
    ea_warning_target_area: '112FWFMTM10A',
    ea_target_area_name: 'Muchelney, Thorney and surrounding properties',
    survey_tier: 'UNSURVEYED',
    survey_label: '⚠️ Pending Topographic Survey',
    survey_tooltip: '⚠️ Pending Topographic Survey: Approach road elevations at Bicknell\'s Bridge are not published in primary engineering surveys; unverified empirical thresholds (7.00m/7.30m AOD) sat inside normal River Yeo winter flow (52120 typicalRange 6.44m–8.48m AOD). River-stage triggers are disabled; road caution is driven by official EA Flood Warning 112FWFMTM10A.',
    station_url: 'https://check-for-flooding.service.gov.uk/station/3071'
  }),
  moorland_new_cut_road: Object.freeze({
    asset_type: 'road',
    asset_id: 'moorland_new_cut_road',
    name: 'New Cut & Moorland Access (Northmoor Polder)',
    catchment_id: 'parrett',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'tone_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: '52159',
    crown_elevation_mAOD: 4.80, // ⚠️ PENDING TOPOGRAPHIC SURVEY (Deep storage retention)
    caution_elevation_mAOD: 3.80, // Basin alert stage
    deadband_crown: HYDRO_DEADBANDS.road_crown,
    deadband_caution: HYDRO_DEADBANDS.road_caution,
    corridor_type: 'Internal Polder Network',
    driving_station_label: 'Northmoor Basin (52159)',
    ea_warning_target_area: '112FWFSAL10A',
    ea_target_area_name: 'Salt Moor & North Moor',
    survey_tier: 'TIER_2_TRIGGER_PLAN',
    survey_label: '⚠️ TRIGGER PROTOCOL (PENDING SURVEY)',
    survey_tooltip: 'Internal polder road approaches pending topographic survey.',
    station_url: 'https://check-for-flooding.service.gov.uk/station/3415'
  }),
  stan_moor_road: Object.freeze({
    asset_type: 'road',
    asset_id: 'stan_moor_road',
    name: 'Stan Moor Road (Curload ↔ Athelney)',
    catchment_id: 'tone',
    driving_rainfall_zones: Object.freeze(['tone_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: '52118', // Hookbridge / River Tone (context gauge)
    secondary_station: '52127', // Curry Moor
    crown_elevation_mAOD: null,
    caution_elevation_mAOD: null,
    deadband_crown: HYDRO_DEADBANDS.road_crown,
    deadband_caution: HYDRO_DEADBANDS.road_caution,
    corridor_type: 'River Embankment Bank',
    driving_station_label: 'Hookbridge (52118) & Curry Moor (52127)',
    ea_warning_target_area: '112FWFSTA10A',
    ea_target_area_name: 'Stan Moor (Athelney & Curload)',
    survey_tier: 'UNSURVEYED',
    survey_label: '⚠️ Pending Topographic Survey',
    survey_tooltip: '⚠️ Pending Topographic Survey: Stan Moor Road sits inside the Stan Moor polder behind the River Tone floodbank; unverified Tone river-stage thresholds (7.15m/7.30m AOD) sat inside normal winter flow on 52118 (EA typicalRangeHigh 7.297m AOD). River-stage triggers are disabled; road caution is driven by official EA Flood Warning 112FWFSTA10A.',
    station_url: 'https://check-for-flooding.service.gov.uk/station/3073'
  }),
  b3151_glastonbury_meare: Object.freeze({
    asset_type: 'road',
    asset_id: 'b3151_glastonbury_meare',
    name: 'B3151 (Glastonbury ↔ Meare)',
    catchment_id: 'brue_sheppey',
    driving_rainfall_zones: Object.freeze(['brue_sheppey']),
    tidal_boundary_station: null,
    primary_station: '52206',
    crown_elevation_mAOD: null,
    caution_elevation_mAOD: null,
    deadband_crown: HYDRO_DEADBANDS.road_crown,
    deadband_caution: HYDRO_DEADBANDS.road_caution,
    corridor_type: 'Brue Valley Highway',
    driving_station_label: 'River Brue @ Clyse Hole (52206)',
    ea_warning_target_area: '112FWFBRU30A',
    ea_target_area_name: 'River Brue from Lovington to Highbridge (incl. B3151 Glastonbury–Meare)',
    survey_tier: 'UNSURVEYED',
    survey_label: '⚠️ Pending Topographic Survey',
    survey_tooltip: '⚠️ Pending Topographic Survey: No surveyed mAOD road crown elevation is published in primary public EA/Highways records for B3151 (Glastonbury–Meare). River-stage triggers are disabled; road caution is driven strictly by official EA Flood Warning 112FWFBRU30A.',
    station_url: 'https://check-for-flooding.service.gov.uk/station/3058'
  }),
  a39_street_glastonbury: Object.freeze({
    asset_type: 'road',
    asset_id: 'a39_street_glastonbury',
    name: 'A39 (Street ↔ Glastonbury)',
    catchment_id: 'brue_sheppey',
    driving_rainfall_zones: Object.freeze(['brue_sheppey']),
    tidal_boundary_station: null,
    primary_station: '52206',
    crown_elevation_mAOD: null,
    caution_elevation_mAOD: null,
    deadband_crown: HYDRO_DEADBANDS.road_crown,
    deadband_caution: HYDRO_DEADBANDS.road_caution,
    corridor_type: 'Regional Arterial Corridor',
    driving_station_label: 'River Brue @ Clyse Hole (52206)',
    ea_warning_target_area: '112FWFBRU30B',
    ea_target_area_name: 'River Brue from Lovington to Highbridge (incl. A39 Street–Glastonbury)',
    survey_tier: 'UNSURVEYED',
    survey_label: '⚠️ Pending Topographic Survey',
    survey_tooltip: '⚠️ Pending Topographic Survey: No surveyed mAOD road crown elevation is published in primary public EA/Highways records for A39 (Street–Glastonbury). River-stage triggers are disabled; road caution is driven strictly by official EA Flood Warning 112FWFBRU30B.',
    station_url: 'https://check-for-flooding.service.gov.uk/station/3058'
  }),

  // --- 2. SPILLWAYS ---
  hookbridge: Object.freeze({
    asset_type: 'spillway',
    asset_id: 'hookbridge',
    name: 'Hookbridge Spillway',
    catchment_id: 'tone',
    driving_rainfall_zones: Object.freeze(['tone_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: '52118',
    crest_elevation_mAOD: 7.45,
    pre_spill_elevation_mAOD: 7.30,
    spring_backwater_mAOD: 5.50,
    compound_fluvial_warning_mAOD: 6.40,
    deadband_crest: HYDRO_DEADBANDS.weir_crest,
    deadband_pre_spill: HYDRO_DEADBANDS.pre_spill
  }),
  baltmoor_wall: Object.freeze({
    asset_type: 'spillway',
    asset_id: 'baltmoor_wall',
    name: 'Baltmoor Wall Spillway',
    catchment_id: 'parrett',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'tone_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: '52158',
    crest_elevation_mAOD: 7.80,
    pre_spill_elevation_mAOD: 7.65,
    deadband_crest: HYDRO_DEADBANDS.weir_crest,
    deadband_pre_spill: HYDRO_DEADBANDS.pre_spill
  }),
  beer_wall: Object.freeze({
    asset_type: 'spillway',
    asset_id: 'beer_wall',
    name: 'Beer Wall Spillway & Box Culverts',
    catchment_id: 'sowy_ksd',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: '52157',
    crest_elevation_mAOD: 7.30,
    pre_spill_elevation_mAOD: 7.15,
    ksd_conveyance_mAOD: 6.00,
    in_channel_alert_mAOD: 4.20,
    deadband_crest: HYDRO_DEADBANDS.weir_crest,
    deadband_pre_spill: HYDRO_DEADBANDS.pre_spill
  }),
  allermoor_spillway: Object.freeze({
    asset_type: 'spillway',
    asset_id: 'allermoor_spillway',
    name: 'Allermoor Spillway',
    catchment_id: 'parrett',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'isle_upland']),
    tidal_boundary_station: '52163',
    primary_station: '52233',
    crest_elevation_mAOD: null,
    pre_spill_elevation_mAOD: null,
    proxy_trigger_mAOD: 7.50,
    curtails_tributary_pumps: true,
    driving_station_label: "River Parrett @ Monk's Leaze (52233)",
    ea_warning_target_area: '112WAFYPL',
    ea_target_area_name: 'River Yeo and Parrett, The Levels (incl. River Sowy & KSD)',
    survey_tier: 'UNSURVEYED',
    survey_label: '⚠️ Pending EA Asset Survey (Beasley\'s ~7.50m AOD Proxy)',
    survey_tooltip: '⚠️ Pending EA Asset Survey: Allermoor\'s own crest level is not published in primary public records. EA Somerset Levels guidance notes it operates at approximately the same Parrett stage as Beasley\'s Spillway (~7.50m AOD proxy), closing Monk\'s Leaze Clyse and curtailing upstream tributary pumps. Automated OVERTOPPING event triggers are disabled.',
    deadband_crest: HYDRO_DEADBANDS.weir_crest,
    deadband_pre_spill: HYDRO_DEADBANDS.pre_spill,
    station_url: 'https://environment.data.gov.uk/flood-monitoring/id/stations/52233.html'
  }),

  // --- 3. POLDERS ---
  curry_moor: Object.freeze({
    asset_type: 'polder',
    asset_id: 'curry_moor',
    name: 'Curry Moor Polder Basin',
    catchment_id: 'tone',
    driving_rainfall_zones: Object.freeze(['tone_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: '52127',
    floor_elevation_mAOD: HYDRO_THRESHOLDS.CURRY_MOOR.GROUND_MAOD,
    lead_pump_winter_mAOD: CANONICAL_PUMP_THRESHOLDS.currymoor_ps.winter.lead,
    lead_pump_summer_mAOD: CANONICAL_PUMP_THRESHOLDS.currymoor_ps.summer.lead,
    duty_pump_winter_mAOD: CANONICAL_PUMP_THRESHOLDS.currymoor_ps.winter.duty,
    duty_pump_summer_mAOD: CANONICAL_PUMP_THRESHOLDS.currymoor_ps.summer.duty,
    mobile_ordered_mAOD: CANONICAL_PUMP_THRESHOLDS.currymoor_ps.winter.mobile_order,
    mobile_active_mAOD: CANONICAL_PUMP_THRESHOLDS.currymoor_ps.winter.mobile_active,
    critical_mAOD: HYDRO_THRESHOLDS.CURRY_MOOR.CRITICAL_MAOD,
    sump_ceiling_mAOD: 4.52,
    rapid_inrush_threshold_mh: 0.10,
    deadband_pump: 0.10
  }),
  northmoor: Object.freeze({
    asset_type: 'polder',
    asset_id: 'northmoor',
    name: 'Northmoor Polder Basin',
    catchment_id: 'parrett',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'tone_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: '52159',
    floor_elevation_mAOD: HYDRO_THRESHOLDS.NORTHMOOR.GROUND_MAOD,
    lead_pump_winter_mAOD: CANONICAL_PUMP_THRESHOLDS.saltmoor_ps.winter.lead,
    lead_pump_summer_mAOD: CANONICAL_PUMP_THRESHOLDS.saltmoor_ps.summer.lead,
    duty_pump_winter_mAOD: CANONICAL_PUMP_THRESHOLDS.saltmoor_ps.winter.duty,
    duty_pump_summer_mAOD: CANONICAL_PUMP_THRESHOLDS.saltmoor_ps.summer.duty,
    mobile_ordered_mAOD: CANONICAL_PUMP_THRESHOLDS.saltmoor_ps.winter.mobile_order,
    mobile_active_mAOD: CANONICAL_PUMP_THRESHOLDS.saltmoor_ps.winter.mobile_active,
    critical_mAOD: HYDRO_THRESHOLDS.NORTHMOOR.CRITICAL_MAOD,
    sump_ceiling_mAOD: 3.35,
    rapid_inrush_threshold_mh: 0.10,
    deadband_pump: HYDRO_DEADBANDS.polder_pump
  }),
  wet_moor: Object.freeze({
    asset_type: 'polder',
    asset_id: 'wet_moor',
    name: 'Wet Moor Polder Basin (Huish Episcopi / Muchelney)',
    catchment_id: 'yeo_isle',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'isle_upland']),
    tidal_boundary_station: '52163',
    primary_station: null,
    secondary_station: null,
    receiving_river_station: '52120',
    secondary_river_station: '52153',
    floor_elevation_mAOD: HYDRO_THRESHOLDS.WET_MOOR.GROUND_MAOD,
    lead_pump_winter_mAOD: HYDRO_THRESHOLDS.WET_MOOR.LEAD_PUMP_WINTER,
    lead_pump_summer_mAOD: HYDRO_THRESHOLDS.WET_MOOR.LEAD_PUMP_SUMMER,
    duty_pump_winter_mAOD: HYDRO_THRESHOLDS.WET_MOOR.DUTY_PUMP_WINTER,
    duty_pump_summer_mAOD: HYDRO_THRESHOLDS.WET_MOOR.DUTY_PUMP_SUMMER,
    river_cutoff_mAOD: HYDRO_THRESHOLDS.WET_MOOR.RIVER_CUTOFF_MAOD,
    mobile_ordered_mAOD: null,
    mobile_active_mAOD: null,
    critical_mAOD: null,
    rapid_inrush_threshold_mh: null,
    survey_tier: 'UNSURVEYED',
    survey_label: '⚠️ Pending EA Asset Survey (Decoupled from River Yeo 52120)',
    survey_tooltip: 'Wet Moor internal rhyne/sump stage is not broadcast by an in-polder EA sensor; station 52120 measures the receiving River Yeo channel (typicalRange 6.44m–8.48m AOD, bankfull pump cut-off 8.20m AOD). Automated polder duty-pumping event triggers are disabled until dedicated internal moor thresholds are verified.',
    deadband_pump: HYDRO_DEADBANDS.polder_pump
  }),
  west_sedgemoor: Object.freeze({
    asset_type: 'polder',
    asset_id: 'west_sedgemoor',
    name: 'West Sedgemoor Polder Basin (SSSI Wet Grassland)',
    catchment_id: 'parrett',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: null,
    secondary_station: null,
    sump_measure_id: '52155-level-sump_level-i-15_min-mAOD',
    sump_station_id: '52155',
    receiving_river_station: '52233',
    floor_elevation_mAOD: HYDRO_THRESHOLDS.WEST_SEDGEMOOR.GROUND_MAOD,
    lead_pump_winter_mAOD: null,
    lead_pump_summer_mAOD: null,
    duty_pump_winter_mAOD: null,
    duty_pump_summer_mAOD: null,
    mobile_ordered_mAOD: null,
    mobile_active_mAOD: null,
    critical_mAOD: null,
    rapid_inrush_threshold_mh: null,
    survey_tier: 'UNSURVEYED',
    survey_label: '⚠️ Pending EA Asset Survey (Sump 52155)',
    survey_tooltip: 'West Sedgemoor PS drain sump (EA 52155, RLOI 3066) and intake camera board are monitored, but polder pump trigger elevations remain pending EA Trigger Point Plan verification and decoupled from River Parrett (52233).',
    deadband_pump: HYDRO_DEADBANDS.polder_pump
  }),
  stanmoor: Object.freeze({
    asset_type: 'polder',
    asset_id: 'stanmoor',
    name: 'Stanmoor Polder Basin (Curry Moor Flank)',
    catchment_id: 'tone',
    driving_rainfall_zones: Object.freeze(['tone_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: '52127',
    secondary_station: '52118',
    floor_elevation_mAOD: HYDRO_THRESHOLDS.STANMOOR.GROUND_MAOD,
    lead_pump_winter_mAOD: CANONICAL_PUMP_THRESHOLDS.stanmoor_ps.winter.lead,
    lead_pump_summer_mAOD: CANONICAL_PUMP_THRESHOLDS.stanmoor_ps.summer.lead,
    duty_pump_winter_mAOD: CANONICAL_PUMP_THRESHOLDS.stanmoor_ps.winter.duty,
    duty_pump_summer_mAOD: CANONICAL_PUMP_THRESHOLDS.stanmoor_ps.summer.duty,
    mobile_ordered_mAOD: CANONICAL_PUMP_THRESHOLDS.stanmoor_ps.winter.mobile_order,
    mobile_active_mAOD: CANONICAL_PUMP_THRESHOLDS.stanmoor_ps.winter.mobile_active,
    critical_mAOD: HYDRO_THRESHOLDS.STANMOOR.CRITICAL_MAOD,
    rapid_inrush_threshold_mh: null,
    survey_tier: 'TIER_2_TRIGGER_PLAN',
    survey_label: '📋 EA Trigger Point Plan (Curry Moor & Stanmoor Chapter)',
    authority: 'EA Somerset Levels & Moors Trigger Point Plan (Curry Moor & Stanmoor Operational Chapter, Station 52127)',
    deadband_pump: HYDRO_DEADBANDS.polder_pump
  }),
  westonzoyland: Object.freeze({
    asset_type: 'polder',
    asset_id: 'westonzoyland',
    name: 'Westonzoyland Polder Basin (Engine Rhyne)',
    catchment_id: 'parrett',
    driving_rainfall_zones: Object.freeze(['moors_lowland', 'parrett_upland']),
    tidal_boundary_station: '52163',
    primary_station: null,
    secondary_station: null,
    nearest_context_station: '52159',
    floor_elevation_mAOD: HYDRO_THRESHOLDS.WESTONZOYLAND.GROUND_MAOD,
    lead_pump_winter_mAOD: null,
    lead_pump_summer_mAOD: null,
    duty_pump_winter_mAOD: null,
    duty_pump_summer_mAOD: null,
    mobile_ordered_mAOD: null,
    mobile_active_mAOD: null,
    critical_mAOD: null,
    rapid_inrush_threshold_mh: null,
    survey_tier: 'UNSURVEYED',
    survey_label: '⚠️ Pending EA Asset Survey (Engine Rhyne Thresholds Unpublished)',
    survey_tooltip: 'Westonzoyland PS (Engine Rhyne) has no dedicated EA telemetry sensor or published EA Trigger Point Plan thresholds in primary records; Northmoor (52159) is location context only.',
    deadband_pump: HYDRO_DEADBANDS.polder_pump
  }),

  // --- 4. TIDAL GATES ---
  dunball_outfall: Object.freeze({
    asset_type: 'tidal_gate',
    asset_id: 'dunball_outfall',
    name: 'Dunball Sea Outfall Clyse',
    catchment_id: 'estuary',
    driving_rainfall_zones: Object.freeze(['moors_lowland', 'parrett_upland', 'tone_upland']),
    tidal_boundary_station: '52163',
    sea_station: '52163',
    inland_station: 'E9094',
    extended_tide_lock_seconds: 14 * 3600,
    elevated_inland_mAOD: 2.65,
    inland_watch_winter_mAOD: CANONICAL_PUMP_THRESHOLDS.dunball_mobile_ps.winter.lead,
    inland_watch_summer_mAOD: CANONICAL_PUMP_THRESHOLDS.dunball_mobile_ps.summer.lead,
    estuary_alert_mAOD: HYDRO_THRESHOLDS.DUNBALL.ESTUARY_ALERT_MAOD,
    deadband_flap: HYDRO_DEADBANDS.tidal_flap
  }),

  // --- 5. SLUICES ---
  monks_leaze_clyse: Object.freeze({
    asset_type: 'sluice',
    asset_id: 'monks_leaze_clyse',
    name: "Monk's Leaze Clyse Intake",
    catchment_id: 'parrett',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'isle_upland']),
    tidal_boundary_station: '52163',
    upstream_station: '52233',
    downstream_station: '52234',
    verification_station: '52157',
    sill_elevation_mAOD: 4.20,
    headwall_elevation_mAOD: 6.70,
    trigger_elevation_mAOD: 7.20,
    sowy_capacity_mAOD: 7.60,
    min_delta_h: 0.05,
    deadband_clyse: HYDRO_DEADBANDS.clyse_head,
    reverse_lock_deadband: HYDRO_DEADBANDS.reverse_lock
  }),

  // --- 6. GAUGES ---
  ...Object.fromEntries(
    ['52108', '52109', '52111', '52116', '52119', '52120', '52153', '52162', '52124', 'E9531', '52121', '52117', '52112', '52113', '52130', '52115', '52114', '52125', '52152', '52155', '52234', 'E9094', '52208', '52211', '52207', '52206', '52226', 'E4660', '52212', '52213', 'E10525', 'E10565', 'E9092', '52205', '52229', '51130'].map(id => {
      const reg = STATION_REGISTRY[id];
      const isRel = reg?.datum_offset_mAOD === null || Boolean(reg?.is_relative_datum);
      const catchmentMeta = GAUGE_ASSET_CATCHMENT_META[id];
      return [
        id,
        Object.freeze({
          asset_type: 'gauge',
          asset_id: id,
          name: reg?.name || id,
          station_id: id,
          catchment_id: catchmentMeta.catchment_id,
          driving_rainfall_zones: catchmentMeta.driving_rainfall_zones,
          tidal_boundary_station: (catchmentMeta.catchment_id === 'brue_sheppey' || catchmentMeta.catchment_id === 'axe_cheddar') ? null : '52163',
          alert_elevation_mAOD: isRel ? null : (reg?.alert_level_mAOD ?? reg?.thresholds?.alert?.value ?? null),
          ...(isRel ? { alert_elevation_local_m: reg?.alert_level_local_m ?? null, stage_unit: reg?.stage_unit || 'm', is_relative_datum: true } : {}),
          deadband_alert: HYDRO_DEADBANDS.river_gauge
        })
      ];
    })
  )
});

/**
 * Resolves the canonical sub-catchment ID for any EA station or asset ID (#85).
 *
 * @param {string} stationOrAssetId
 * @returns {string|null}
 */
export function resolveStationCatchmentId(stationOrAssetId) {
  if (typeof stationOrAssetId !== 'string' || !stationOrAssetId.trim()) return null;
  const id = stationOrAssetId.trim();
  if (Object.prototype.hasOwnProperty.call(ASSET_DEFINITIONS, id) && ASSET_DEFINITIONS[id]?.catchment_id) {
    return ASSET_DEFINITIONS[id].catchment_id;
  }
  if (id === '52124' || id === '52163' || id === '52106' || id === 'E72439') return 'estuary';
  if (id === '52234' || id === 'E9094' || id === '52157') return 'sowy_ksd';
  if (id === '52152') return 'yeo_isle';
  if (id === '52155' || id === '52233' || id === '52158' || id === '52159') return 'parrett';
  if (id === '52118' || id === '52127') return 'tone';

  const reg = STATION_REGISTRY[id];
  if (!reg) return null;
  if (reg.catchment === 'tributaries') return 'yeo_isle';
  return CANONICAL_CATCHMENT_IDS.includes(reg.catchment) ? reg.catchment : null;
}

/**
 * Resolves canonical sub-catchment IDs for an EA Flood Area notation or legacy catchment tag (#85).
 *
 * @param {string} notationOrCatchment
 * @returns {string[]}
 */
export function resolveTargetAreaCatchmentIds(notationOrCatchment) {
  if (typeof notationOrCatchment !== 'string' || !notationOrCatchment.trim()) return [];
  const raw = notationOrCatchment.trim();
  const entry = Object.prototype.hasOwnProperty.call(EA_FLOOD_AREA_CATALOG, raw)
    ? EA_FLOOD_AREA_CATALOG[raw]
    : null;
  const cat = String(entry?.catchment || raw).toLowerCase();
  switch (cat) {
    case 'tone': return ['tone'];
    case 'parrett': return ['parrett'];
    case 'yeo':
    case 'yeo_isle': return ['yeo_isle'];
    case 'sowy_ksd': return ['sowy_ksd'];
    case 'estuary': return ['estuary'];
    case 'parrett_isle':
    case 'yeo_parrett': return ['yeo_isle', 'parrett'];
    case 'tone_parrett': return ['tone', 'parrett'];
    case 'parrett_estuary': return ['estuary', 'parrett'];
    case 'levels_general': return ['parrett', 'sowy_ksd', 'yeo_isle', 'tone'];
    case 'brue_sheppey': return ['brue_sheppey'];
    case 'axe_cheddar': return ['axe_cheddar'];
    default: return CANONICAL_CATCHMENT_IDS.includes(cat) ? [cat] : [];
  }
}

/**
 * Frozen "My Patch" community corridor profiles (#85) backed by area_profiles.json [RULE-SSOT-01].
 */
export const PATCH_PROFILES = Object.freeze(
  Object.fromEntries(
    Object.entries(areaProfilesJson).map(([key, profile]) => [key, Object.freeze({ ...profile })])
  )
);

/**
 * Derives topology area focus mappings from unified area_profiles.json / PATCH_PROFILES [RULE-SSOT-01].
 * Preserves legacy ?area= and data-area keys, primaryNodeId, catchment filter, and focus station lists.
 */
export function buildAreaMappings(profiles = PATCH_PROFILES) {
  const mappings = {};
  for (const [profileId, profile] of Object.entries(profiles || {})) {
    const focus = profile?.topology_focus;
    if (!focus || !focus.area_id) continue;
    mappings[focus.area_id] = {
      name: focus.name,
      primaryNodeId: focus.primaryNodeId,
      catchment: focus.catchment,
      stations: Array.isArray(focus.stations) ? [...focus.stations] : [],
      patchId: profile.id || profileId
    };
  }
  return mappings;
}

/**
 * Plausible coastal tide gauge elevation bounds (mAOD) for Hinkley Point (52106)
 * and Ilfracombe (E72439) [v2.9.0].
 */
export const COASTAL_GAUGE_BOUNDS = Object.freeze({
  '52106': Object.freeze({
    id: '52106',
    name: 'Hinkley Point Tide Gauge',
    measure_id: '52106-level-tidal_level-i-15_min-mAOD',
    min: -8.0,
    max: 7.5
  }),
  E72439: Object.freeze({
    id: 'E72439',
    name: 'Ilfracombe Tide Gauge',
    measure_id: 'E72439-level-tidal_level-Mean-15_min-mAOD',
    min: -8.0,
    max: 7.5
  })
});

/**
 * Single Source of Truth constants for the v2.9.0 2-factor Compound Watch & KSD Ratchet
 * ([RULE-SSOT-01], [RULE-THRESH-01]). References ASSET_DEFINITIONS and STATION_REGISTRY directly.
 */
export const COMPOUND_WATCH_CONSTANTS = Object.freeze({
  ANTECEDENT_MIN_ELEVATED_STATIONS: 2, // >= 2 of 3 gauges elevated (ENGINE_CONSTANT_PROPOSED)
  ANTECEDENT_STATIONS: Object.freeze({
    E9094: Object.freeze({ threshold_mAOD: 3.00, source: 'TIDAL_CONSTANTS' }), // data/tidal_constants.json compound.ant_m.E9094; fallback 2.62, alert 3.50
    '52127': Object.freeze({ threshold_mAOD: ASSET_DEFINITIONS.curry_moor.mobile_ordered_mAOD, source: 'STATION_REGISTRY' }), // Tier 2 EA Trigger Plan (5.80m); fallback 4.47
    '52118': Object.freeze({ threshold_mAOD: STATION_REGISTRY['52118'].alert_level_mAOD, source: 'STATION_REGISTRY' }) // Tier 3 EA stageScale.typicalRangeHigh (7.15m); fallback 4.50, crest 7.45
  }),
  RATCHET_MIN_CYCLES_REQUIRED: 3
});

/**
 * Resolves raw reading array for a station from a measures map using STATION_REGISTRY [RULE-SSOT-01].
 */
export function getStationReadingsFromMeasures(measures, stationId, registry = STATION_REGISTRY) {
  if (!measures || typeof measures !== 'object' || !stationId) return [];
  const reg = registry?.[stationId];
  if (reg?.measure_id && Array.isArray(measures[reg.measure_id])) {
    return measures[reg.measure_id];
  }
  if (Array.isArray(reg?.alt_measure_ids)) {
    for (const altId of reg.alt_measure_ids) {
      if (Array.isArray(measures[altId])) return measures[altId];
    }
  }
  if (Array.isArray(measures[stationId])) {
    return measures[stationId];
  }
  return [];
}

/**
 * Returns true when an EA warning state represents an official Flood Warning
 * or Severe Flood Warning (Severity 1 or 2), accepting both live DB strings
 * ('RED_WARNING') and legacy shorthand ('WARNING').
 * Broad agricultural Flood Alerts ('AMBER_ALERT' / 'ALERT', Severity 3) return false.
 */
export function isEAFloodWarningState(state) {
  return state === "RED_WARNING" || state === "WARNING";
}

/**
 * Resolves monitoring coverage metadata for an EA Flood Area notation [RULE-HUM-01].
 * Clearly identifies areas like 112WAFTESR (East Somerset Rivers) whose local gauges
 * are not tracked by this Parrett & Tone dashboard.
 *
 * @param {string} notation
 * @returns {{ is_monitored_catchment: boolean, monitoring_status: string, monitoring_note: string|null }}
 */
export function getEAFloodAreaMonitoringMeta(notation) {
  const entry = notation ? EA_FLOOD_AREA_CATALOG[notation] : null;
  if (!entry) {
    return {
      is_monitored_catchment: true,
      monitoring_status: 'MONITORED',
      monitoring_note: null
    };
  }
  const hasNoPrimaryGauges = Array.isArray(entry.primary_gauges) && entry.primary_gauges.length === 0;
  if (entry.is_monitored_catchment === false || hasNoPrimaryGauges) {
    return {
      is_monitored_catchment: false,
      monitoring_status: entry.monitoring_status || 'UNMONITORED_CATCHMENT',
      monitoring_note: entry.monitoring_note || 'Local river gauges for this EA target area are not yet tracked on this dashboard'
    };
  }
  return {
    is_monitored_catchment: true,
    monitoring_status: entry.monitoring_status || 'MONITORED',
    monitoring_note: entry.monitoring_note || null
  };
}
