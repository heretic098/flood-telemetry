/**
 * Observational Upstream Wave-Lag, Archive Threat Bands, Convergence & Tide-Lock Collision
 */

import {
  STATION_REGISTRY,
  HYDRO_THRESHOLDS,
  sanitizeStageValue,
  getStationReadingsFromMeasures
} from "./registry.js";
import {
  extractReadingMeta,
  computeStageRates,
  computeOlsSlopeCmPerHr
} from "./trajectories.js";

// ============================================================================
// ISSUE #94: OBSERVATIONAL UPSTREAM WAVE-LAG, ARCHIVE CONTEXT, CONVERGENCE,
// SECOND WAVE, DUNBALL TIDE-LOCK COLLISION & RELIEF ON THE WAY
// ============================================================================

/**
 * Local 65th-percentile (P65) hydrological baselines (mAOD) used as:
 * - Cold-start Wet/Dry selector fallback when #95 API_30 is in cold start
 * - Base threshold offsets for Langport Multi-Arm Convergence (+0.25m),
 *   Second-Wave reloading (+0.10m), and Relief baseflow settling (+0.08m).
 * Single Source of Truth ([RULE-SSOT-01]).
 */
export const WAVE_LAG_P65_BASELINES = Object.freeze({
  '52108': 75.98,
  '52109': 16.94,
  '52162': 7.69,
  '52116': 20.84,
  '52119': 10.52,
  '52120': 7.04,
  '52153': 6.79
});

export const P65_BASELINES = WAVE_LAG_P65_BASELINES;

/**
 * Validated fluvial wave-lag spines, mandatory bore gates, and explicit exclusions.
 * Excludes 52109->52111->52162 (Taunton hydraulic jump), standalone 52153->52233,
 * estuarine 52124, 52158, frozen 52234, and marks 52125 UNSURVEYED_LAG (n=0 archive rows).
 */
export const WAVE_LAG_SPINES = Object.freeze({
  pairs: Object.freeze({
    '52108->52109': Object.freeze({
      id: '52108->52109',
      upstream_id: '52108',
      downstream_id: '52109',
      spine_group: 'tone',
      catchment: 'tone',
      label: 'Greenham → Bishops Hull',
      archive_band_key: '52108->52109',
      bore_gate: null
    }),
    '52162->52118': Object.freeze({
      id: '52162->52118',
      upstream_id: '52162',
      downstream_id: '52118',
      feeder_id: '52109',
      spine_group: 'tone',
      catchment: 'tone',
      label: 'Bathpool (52162) / Bishops Hull (52109) → Hookbridge',
      archive_band_key: '52162->52118',
      bore_gate: Object.freeze({
        suppress_downstream_below_mAOD: 6.10,
        required_upstream_rise_m: 0.20,
        weir_plateau_min_mAOD: 7.15,
        weir_plateau_max_mAOD: 7.45,
        disclosure: 'Curry Moor weir (7.15–7.45m AOD) storage widens and delays wet crest arrival.'
      })
    }),
    '52116->52119': Object.freeze({
      id: '52116->52119',
      upstream_id: '52116',
      downstream_id: '52119',
      spine_group: 'parrett',
      catchment: 'parrett',
      label: 'Chiselborough → Gaw Bridge',
      archive_band_key: '52116->52119',
      bore_gate: null
    }),
    '52119->52233': Object.freeze({
      id: '52119->52233',
      upstream_id: '52119',
      downstream_id: '52233',
      spine_group: 'parrett',
      catchment: 'parrett',
      label: "Gaw Bridge → Monk's Leaze",
      archive_band_key: '52119->52120/52233',
      bore_gate: null
    }),
    '52119->52120': Object.freeze({
      id: '52119->52120',
      upstream_id: '52119',
      downstream_id: '52120',
      spine_group: 'parrett',
      catchment: 'tributaries',
      label: 'Gaw Bridge → Huish Episcopi (Yeo)',
      archive_band_key: '52119->52120/52233',
      bore_gate: null
    })
  }),
  excluded_pairs: Object.freeze([
    '52109->52111',
    '52111->52162',
    '52109->52111->52162',
    '52153->52233'
  ]),
  excluded_stations: Object.freeze(['52111', '52124', '52158', '52234']),
  unsurveyed_stations: Object.freeze({
    '52125': Object.freeze({
      station_id: '52125',
      status: 'UNSURVEYED_LAG',
      archive_rows: 0,
      note: 'West Sedgemoor PS river-side (52125) has n=0 historical storm rows; omitted from archive lag and threat bands.'
    })
  })
});

/**
 * Calibrated 384-day crest-to-crest P25–P75 travel windows (hours) by Wet/Dry regime.
 * Purely observational timing windows — zero downstream peak height forecasts ([RULE-HUM-01]).
 */
export const LAG_TABLE = Object.freeze({
  '52108->52109': Object.freeze({
    wet: Object.freeze({ p25_h: 3.56, median_h: 5.25, p75_h: 7.38, n: 14, small_sample: false, sample_note: null }),
    dry: Object.freeze({ p25_h: 1.06, median_h: 1.25, p75_h: 6.23, n: 7, small_sample: false, sample_note: null }),
    combined: Object.freeze({ p25_h: 3.00, p75_h: 7.50, n: 21 }),
    storage_widening_note: null
  }),
  '52162->52118': Object.freeze({
    wet: Object.freeze({ p25_h: 8.38, median_h: 16.00, p75_h: 18.38, n: 15, small_sample: false, sample_note: null }),
    dry: Object.freeze({ p25_h: 6.69, median_h: 7.25, p75_h: 10.62, n: 4, small_sample: false, sample_note: null }),
    combined: Object.freeze({ p25_h: 7.38, p75_h: 18.38, n: 19 }),
    storage_widening_note: 'Curry Moor weir (7.15–7.45m AOD) storage widens and delays wet crest arrival.'
  }),
  '52116->52119': Object.freeze({
    wet: Object.freeze({ p25_h: 5.12, median_h: 7.25, p75_h: 10.00, n: 23, small_sample: false, sample_note: null }),
    dry: Object.freeze({ p25_h: 5.38, median_h: 5.75, p75_h: 6.25, n: 3, small_sample: false, sample_note: null }),
    combined: Object.freeze({ p25_h: 5.06, p75_h: 9.44, n: 26 }),
    storage_widening_note: null
  }),
  '52119->52233': Object.freeze({
    wet: Object.freeze({
      p25_h: 8.00,
      median_h: 9.75,
      p75_h: 13.00,
      min_h: 4.25,
      max_h: 14.50,
      n: 5,
      small_sample: true,
      sample_note: 'n=5 small sample (archive starts 2026-07-29)'
    }),
    dry: null,
    combined: Object.freeze({ p25_h: 8.00, median_h: 9.75, p75_h: 13.00, n: 5, small_sample: true }),
    storage_widening_note: null
  }),
  '52119->52120': Object.freeze({
    wet: Object.freeze({ p25_h: 4.00, median_h: 6.62, p75_h: 7.56, n: 16, small_sample: false, sample_note: null }),
    dry: Object.freeze({ p25_h: 6.38, median_h: 8.25, p75_h: 10.38, n: 7, small_sample: false, sample_note: null }),
    combined: Object.freeze({ p25_h: 4.12, p75_h: 8.50, n: 23 }),
    storage_widening_note: null
  })
});

/**
 * Empirical Archive Threat Bands (384-day N/M historical base-rates only).
 * Strictly historical context ([RULE-THRESH-01], [RULE-HUM-01]); never statutory triggers or mAOD forecasts.
 * Station 52125 (n=0) is intentionally omitted.
 */
export const ARCHIVE_THREAT_BANDS = Object.freeze({
  '52162->52118': Object.freeze({
    pair_id: '52162->52118',
    upstream_id: '52162',
    downstream_id: '52118',
    total_n: 42,
    bands: Object.freeze([
      Object.freeze({
        min_inclusive: null,
        max_exclusive: 8.70,
        label: '<8.70 mAOD',
        primary_numerator: 5,
        primary_denominator: 19,
        primary_pct: 26,
        primary_target: '52118 >= 7.15m',
        secondary_numerator: 0,
        secondary_denominator: 19,
        secondary_pct: 0,
        secondary_target: '52118 >= 7.45m',
        summary_text: 'Past Bathpool crests below 8.70m preceded Hookbridge reaching 7.15m in 5 of 19 surges (26%; 0 of 19 reached 7.45m).'
      }),
      Object.freeze({
        min_inclusive: 8.70,
        max_exclusive: 9.00,
        label: '8.70–9.00 mAOD',
        primary_numerator: 2,
        primary_denominator: 3,
        primary_pct: 67,
        primary_target: '52118 >= 7.15m',
        secondary_numerator: 0,
        secondary_denominator: 3,
        secondary_pct: 0,
        secondary_target: '52118 >= 7.45m',
        summary_text: 'Past Bathpool crests (8.70–9.00m) preceded Hookbridge reaching 7.15m in 2 of 3 surges (67%; 0 of 3 reached 7.45m).'
      }),
      Object.freeze({
        min_inclusive: 9.00,
        max_exclusive: 9.30,
        label: '9.00–9.30 mAOD',
        primary_numerator: 4,
        primary_denominator: 4,
        primary_pct: 100,
        primary_target: '52118 >= 7.15m',
        secondary_numerator: 2,
        secondary_denominator: 4,
        secondary_pct: 50,
        secondary_target: '52118 >= 7.45m',
        summary_text: 'Past Bathpool crests (9.00–9.30m) preceded Hookbridge reaching 7.15m in 4 of 4 surges (100%; 2 of 4 reached 7.45m).'
      }),
      Object.freeze({
        min_inclusive: 9.30,
        max_exclusive: null,
        label: '>=9.30 mAOD',
        primary_numerator: 16,
        primary_denominator: 16,
        primary_pct: 100,
        primary_target: '52118 >= 7.15m',
        secondary_numerator: 15,
        secondary_denominator: 16,
        secondary_pct: 94,
        secondary_target: '52118 >= 7.45m',
        summary_text: 'Past Bathpool crests of 9.30m or higher preceded Hookbridge reaching 7.15m in 16 of 16 surges (100%; 15 of 16 reached 7.45m).'
      })
    ])
  }),
  '52119->52120/52233': Object.freeze({
    pair_id: '52119->52120/52233',
    upstream_id: '52119',
    downstream_id: '52120/52233',
    total_n: 38,
    bands: Object.freeze([
      Object.freeze({
        min_inclusive: null,
        max_exclusive: 11.75,
        label: '<11.75 mAOD',
        primary_numerator: 4,
        primary_denominator: 17,
        primary_pct: 24,
        primary_target: '52120 >= 8.20m',
        secondary_numerator: 1,
        secondary_denominator: 17,
        secondary_pct: 6,
        secondary_target: '52120 >= 8.48m',
        monks_note: '52233: 0/8 >= 7.90m',
        monks_summary_text: "Past Gaw Bridge crests below 11.75m coincided with Monk's Leaze reaching 7.90m in 0 of 8 surges (0%; Huish Episcopi reached 8.20m in 4 of 17).",
        summary_text: 'Past Gaw Bridge crests below 11.75m coincided with Huish Episcopi reaching 8.20m in 4 of 17 surges (24%; 1 of 17 reached 8.48m).'
      }),
      Object.freeze({
        min_inclusive: 11.75,
        max_exclusive: 12.10,
        label: '11.75–12.10 mAOD',
        primary_numerator: 7,
        primary_denominator: 8,
        primary_pct: 88,
        primary_target: '52120 >= 8.20m',
        secondary_numerator: 4,
        secondary_denominator: 8,
        secondary_pct: 50,
        secondary_target: '52120 >= 8.48m',
        monks_note: '52233: 1/1 >= 7.90m',
        monks_summary_text: "Past Gaw Bridge crests (11.75–12.10m) coincided with Monk's Leaze reaching 7.90m in 1 of 1 surge (Huish Episcopi reached 8.20m in 7 of 8).",
        summary_text: 'Past Gaw Bridge crests (11.75–12.10m) coincided with Huish Episcopi reaching 8.20m in 7 of 8 surges (88%; 4 of 8 reached 8.48m).'
      }),
      Object.freeze({
        min_inclusive: 12.10,
        max_exclusive: 12.50,
        label: '12.10–12.50 mAOD',
        primary_numerator: 4,
        primary_denominator: 4,
        primary_pct: 100,
        primary_target: '52120 >= 8.20m',
        secondary_numerator: 4,
        secondary_denominator: 4,
        secondary_pct: 100,
        secondary_target: '52120 >= 8.48m',
        monks_summary_text: "Past Gaw Bridge crests (12.10–12.50m) coincided with Huish Episcopi reaching 8.20m and 8.48m in 4 of 4 surges (100%; Monk's Leaze archive sample limited).",
        summary_text: 'Past Gaw Bridge crests (12.10–12.50m) coincided with Huish Episcopi reaching 8.20m and 8.48m in 4 of 4 surges (100%).'
      }),
      Object.freeze({
        min_inclusive: 12.50,
        max_exclusive: null,
        label: '>=12.50 mAOD',
        primary_numerator: 9,
        primary_denominator: 9,
        primary_pct: 100,
        primary_target: '52120 >= 8.20m',
        secondary_numerator: 9,
        secondary_denominator: 9,
        secondary_pct: 100,
        secondary_target: '52120 >= 8.48m',
        monks_summary_text: "Past Gaw Bridge crests of 12.50m or higher coincided with Huish Episcopi reaching 8.20m and 8.48m in 9 of 9 surges (100%; Monk's Leaze archive sample limited).",
        summary_text: 'Past Gaw Bridge crests of 12.50m or higher coincided with Huish Episcopi reaching 8.20m and 8.48m in 9 of 9 surges (100%).'
      })
    ])
  }),
  '52116->52119': Object.freeze({
    pair_id: '52116->52119',
    upstream_id: '52116',
    downstream_id: '52119',
    total_n: 39,
    bands: Object.freeze([
      Object.freeze({
        min_inclusive: null,
        max_exclusive: 21.50,
        label: '<21.50 mAOD',
        primary_numerator: 0,
        primary_denominator: 7,
        primary_pct: 0,
        primary_target: '52119 >= 12.00m',
        summary_text: 'Past Chiselborough crests below 21.50m preceded Gaw Bridge reaching 12.00m in 0 of 7 surges (0%).'
      }),
      Object.freeze({
        min_inclusive: 21.50,
        max_exclusive: 22.00,
        label: '21.50–22.00 mAOD',
        primary_numerator: 0,
        primary_denominator: 4,
        primary_pct: 0,
        primary_target: '52119 >= 12.00m',
        summary_text: 'Past Chiselborough crests (21.50–22.00m) preceded Gaw Bridge reaching 12.00m in 0 of 4 surges (0%).'
      }),
      Object.freeze({
        min_inclusive: 22.00,
        max_exclusive: 22.50,
        label: '22.00–22.50 mAOD',
        primary_numerator: 4,
        primary_denominator: 13,
        primary_pct: 31,
        primary_target: '52119 >= 12.00m',
        secondary_numerator: 0,
        secondary_denominator: 13,
        secondary_pct: 0,
        secondary_target: '52119 >= 12.50m',
        summary_text: 'Past Chiselborough crests (22.00–22.50m) preceded Gaw Bridge reaching 12.00m in 4 of 13 surges (31%; 0 of 13 reached 12.50m).'
      }),
      Object.freeze({
        min_inclusive: 22.50,
        max_exclusive: null,
        label: '>=22.50 mAOD',
        primary_numerator: 15,
        primary_denominator: 15,
        primary_pct: 100,
        primary_target: '52119 >= 12.00m',
        secondary_numerator: 9,
        secondary_denominator: 15,
        secondary_pct: 60,
        secondary_target: '52119 >= 12.50m',
        summary_text: 'Past Chiselborough crests of 22.50m or higher preceded Gaw Bridge reaching 12.00m in 15 of 15 surges (100%; 9 of 15 reached 12.50m).'
      })
    ])
  }),
  '52108->52109': Object.freeze({
    pair_id: '52108->52109',
    upstream_id: '52108',
    downstream_id: '52109',
    total_n: 26,
    bands: Object.freeze([
      Object.freeze({
        min_inclusive: null,
        max_exclusive: 76.40,
        label: '<76.40 mAOD',
        primary_numerator: 2,
        primary_denominator: 13,
        primary_pct: 15,
        primary_target: '52109 >= 17.48m',
        summary_text: 'Past Greenham crests below 76.40m preceded Bishops Hull reaching 17.48m in 2 of 13 surges (15%).'
      }),
      Object.freeze({
        min_inclusive: 76.40,
        max_exclusive: 76.70,
        label: '76.40–76.70 mAOD',
        primary_numerator: 8,
        primary_denominator: 8,
        primary_pct: 100,
        primary_target: '52109 >= 17.48m',
        summary_text: 'Past Greenham crests (76.40–76.70m) preceded Bishops Hull reaching 17.48m in 8 of 8 surges (100%).'
      }),
      Object.freeze({
        min_inclusive: 76.70,
        max_exclusive: null,
        label: '>=76.70 mAOD',
        primary_numerator: 5,
        primary_denominator: 5,
        primary_pct: 100,
        primary_target: '52109 >= 17.48m',
        summary_text: 'Past Greenham crests of 76.70m or higher preceded Bishops Hull reaching 17.48m in 5 of 5 surges (100%).'
      })
    ])
  })
});

export const WAVE_LAG_CONSTANTS = Object.freeze({
  ANTIGLITCH_GAUGES: Object.freeze(['52153', '52120']),
  ANTIGLITCH_SPIKE_DELTA_M: 0.75,
  ANTIGLITCH_ADJ_JUMP_M: 0.75,
  ANTIGLITCH_DROPOUT_OFFSET_M: 0.50,
  ANTIGLITCH_SUPPRESS_HOURS: 12.0,
  TURNAROUND_MIN_AGE_HOURS: 1.0,
  TURNAROUND_GAUGE_RULES: Object.freeze({
    '52108': Object.freeze({ min_rise_24h_m: 0.15, min_drop_m: 0.05, min_consec_slots: 4 }),
    '52109': Object.freeze({ min_rise_24h_m: 0.25, min_drop_m: 0.04, min_consec_slots: 4 }),
    '52162': Object.freeze({ min_rise_24h_m: 0.20, min_drop_m: 0.04, min_consec_slots: 8 }),
    '52116': Object.freeze({ min_rise_24h_m: 0.25, min_drop_m: 0.04, min_consec_slots: 4 }),
    '52119': Object.freeze({ min_rise_24h_m: 0.25, min_drop_m: 0.04, min_consec_slots: 4 })
  }),
  BATHPOOL_BORE_GATE: Object.freeze({
    suppress_downstream_below_mAOD: 6.10,
    required_upstream_rise_m: 0.20,
    weir_plateau_min_mAOD: 7.15,
    weir_plateau_max_mAOD: 7.45
  }),
  API30_WET_THRESHOLD_MM: 25.0,
  CONVERGENCE: Object.freeze({
    arms: Object.freeze(['52119', '52120', '52153']),
    target_station_id: '52233',
    min_arms: 2,
    min_consec_slots: 4,
    min_rate_3h_m_hr: 0.03,
    min_rate_1h_m_hr: 0.0,
    window_hours: 4.0,
    p65_offset_m: 0.25
  }),
  SECOND_WAVE: Object.freeze({
    upper_gauges: Object.freeze(['52108', '52109', '52162', '52116']),
    post_turnaround_hours: 72.0,
    turnaround_min_drop_m: 0.04,
    turnaround_min_consec: 6,
    min_consec_slots: 4,
    min_rate_3h_m_hr: 0.05,
    min_rate_1h_m_hr: 0.0,
    min_rise_6h_m: 0.15,
    p65_offset_m: 0.10,
    trunk_thresholds_mAOD: Object.freeze({
      '52118': 6.00,
      '52120': 7.40,
      '52233': 7.20
    })
  }),
  RELIEF: Object.freeze({
    tone_feeders: Object.freeze(['52108', '52109', '52162']),
    parrett_feeders: Object.freeze(['52116', '52119']),
    min_recede_consec: 8,
    max_tick_noise_m: 0.01,
    noise_max_rate_1h_m_hr: 0.005,
    min_drop_m: 0.04,
    max_rate_1h_m_hr: 0.0,
    baseflow_offset_m: 0.08,
    reload_rate_1h_m_hr: 0.02,
    reload_rate_3h_m_hr: 0.025,
    exit_rate_3h_m_hr: 0.02,
    trunk_thresholds_mAOD: Object.freeze({
      '52118': 6.40,
      '52120': 7.60,
      '52233': 7.20
    })
  })
});

/**
 * Looks up the empirical 384-day archive threat band for a validated spine pair and upstream crest stage.
 * Returns historical N/M counts only; returns null for unsurveyed stations (e.g. 52125).
 *
 * @param {string} pairKey
 * @param {number|null|undefined} peakStageMAOD
 * @returns {object|null}
 */
export function lookupArchiveThreatBand(pairKey, peakStageMAOD, targetStationId = null) {
  if (typeof peakStageMAOD !== 'number' || !Number.isFinite(peakStageMAOD)) return null;
  const spec = ARCHIVE_THREAT_BANDS[pairKey];
  if (!spec || !Array.isArray(spec.bands)) return null;

  const matched = spec.bands.find((b) => {
    const minOk = b.min_inclusive === null || peakStageMAOD >= b.min_inclusive;
    const maxOk = b.max_exclusive === null || peakStageMAOD < b.max_exclusive;
    return minOk && maxOk;
  });
  if (!matched) return null;

  const summaryText = (String(targetStationId || '') === '52233' && matched.monks_summary_text)
    ? matched.monks_summary_text
    : matched.summary_text;

  return {
    pair_id: spec.pair_id,
    total_n: spec.total_n,
    band_label: matched.label,
    primary_numerator: matched.primary_numerator,
    primary_denominator: matched.primary_denominator,
    primary_pct: matched.primary_pct,
    primary_target: matched.primary_target,
    secondary_numerator: matched.secondary_numerator ?? null,
    secondary_denominator: matched.secondary_denominator ?? null,
    secondary_pct: matched.secondary_pct ?? null,
    secondary_target: matched.secondary_target ?? null,
    summary_text: summaryText
  };
}

/**
 * Normalizes a station's readings to chronological mAOD points and applies the Issue #94
 * anti-glitch pre-filter (drops isolated |delta15m| > 0.75m spikes and suppresses readings
 * within 12.0h of sub-invert dropouts < fallback - 0.50m or > 0.75m adjacent step jumps
 * on 52153 and 52120).
 *
 * @param {Array<object|number>} readings
 * @param {string} stationId
 * @param {object} [options]
 * @returns {{ cleanAsc: Array<{ ms: number, value: number, dateTime: string }>, cleanDesc: Array<{ ms: number, value: number, dateTime: string }>, rawAsc: Array<{ ms: number, value: number, dateTime: string }>, droppedSpikeCount: number, suppressedCount: number, hasRecentGlitch: boolean }}
 */
export function sanitizeWaveLagSeries(readings, stationId, options = {}) {
  const registry = options.registry || STATION_REGISTRY;
  const reg = registry?.[stationId] || null;
  const nowMs = options.nowMs ?? Date.now();
  const maxAllowedMs = nowMs + 2 * 60000;
  const isRel = Boolean(reg?.is_relative_datum === true || reg?.datum_offset_mAOD === null);
  const datumOffset = (options.readingsAreMAOD === true || isRel)
    ? 0
    : (typeof options.datumOffset === 'number' ? options.datumOffset : (reg?.datum_offset_mAOD ?? 0));

  const byMs = new Map();
  if (Array.isArray(readings)) {
    for (let i = 0; i < readings.length; i++) {
      const meta = extractReadingMeta(readings[i]);
      if (!meta || meta.ms === null || meta.ms > maxAllowedMs) continue;
      const valMAOD = Number((meta.value + datumOffset).toFixed(4));
      const cleanVal = sanitizeStageValue(valMAOD);
      if (cleanVal === null) continue;
      byMs.set(meta.ms, {
        ms: meta.ms,
        value: cleanVal,
        dateTime: new Date(meta.ms).toISOString()
      });
    }
  }

  const rawAsc = Array.from(byMs.values()).sort((a, b) => a.ms - b.ms);
  if (rawAsc.length === 0) {
    return {
      cleanAsc: [],
      cleanDesc: [],
      rawAsc: [],
      droppedSpikeCount: 0,
      suppressedCount: 0,
      hasRecentGlitch: false
    };
  }

  const isAntiGlitchGauge = WAVE_LAG_CONSTANTS.ANTIGLITCH_GAUGES.includes(stationId);
  const fallback = reg?.fallback_stage_mAOD;
  const dropoutFloor = (isAntiGlitchGauge && typeof fallback === 'number' && Number.isFinite(fallback))
    ? Number((fallback - WAVE_LAG_CONSTANTS.ANTIGLITCH_DROPOUT_OFFSET_M).toFixed(3))
    : null;
  const suppressMs = WAVE_LAG_CONSTANTS.ANTIGLITCH_SUPPRESS_HOURS * 3600000;
  const suppressWindows = [];

  if (dropoutFloor !== null) {
    for (let i = 0; i < rawAsc.length; i++) {
      if (rawAsc[i].value < dropoutFloor) {
        suppressWindows.push([rawAsc[i].ms, rawAsc[i].ms + suppressMs]);
      }
    }
  }

  // Drop isolated |delta15m| > 0.75m spikes
  const noSpikes = [];
  let droppedSpikeCount = 0;
  for (let i = 0; i < rawAsc.length; i++) {
    if (i > 0 && i < rawAsc.length - 1) {
      const prev = rawAsc[i - 1];
      const cur = rawAsc[i];
      const next = rawAsc[i + 1];
      const adjGapOk = (cur.ms - prev.ms <= 30 * 60000) && (next.ms - cur.ms <= 30 * 60000);
      if (
        adjGapOk &&
        Math.abs(cur.value - prev.value) > WAVE_LAG_CONSTANTS.ANTIGLITCH_SPIKE_DELTA_M &&
        Math.abs(cur.value - next.value) > WAVE_LAG_CONSTANTS.ANTIGLITCH_SPIKE_DELTA_M &&
        Math.abs(next.value - prev.value) <= WAVE_LAG_CONSTANTS.ANTIGLITCH_SPIKE_DELTA_M
      ) {
        droppedSpikeCount++;
        continue;
      }
    }
    noSpikes.push(rawAsc[i]);
  }

  // Suppress 12.0h after any remaining > 0.75m adjacent step jump on 52153 / 52120
  if (isAntiGlitchGauge) {
    for (let i = 1; i < noSpikes.length; i++) {
      const prev = noSpikes[i - 1];
      const cur = noSpikes[i];
      if ((cur.ms - prev.ms <= 30 * 60000) && Math.abs(cur.value - prev.value) > WAVE_LAG_CONSTANTS.ANTIGLITCH_ADJ_JUMP_M) {
        suppressWindows.push([cur.ms, cur.ms + suppressMs]);
      }
    }
  }

  let suppressedCount = 0;
  const cleanAsc = [];
  for (let i = 0; i < noSpikes.length; i++) {
    const pt = noSpikes[i];
    const inSuppress = suppressWindows.some(([start, end]) => pt.ms >= start && pt.ms <= end);
    if (inSuppress) {
      suppressedCount++;
      continue;
    }
    cleanAsc.push(pt);
  }

  const latestRawMs = rawAsc[rawAsc.length - 1].ms;
  const hasRecentGlitch = suppressWindows.some(([start, end]) => latestRawMs >= start && latestRawMs <= end);

  return {
    cleanAsc,
    cleanDesc: [...cleanAsc].reverse(),
    rawAsc,
    droppedSpikeCount,
    suppressedCount,
    hasRecentGlitch
  };
}

function getLatestCleanStageAndRise24h(cleanAsc, nowMs) {
  if (!Array.isArray(cleanAsc) || cleanAsc.length === 0) {
    return { latestStage: null, latestMs: null, min24h: null, rise24h: null };
  }
  const latest = cleanAsc[cleanAsc.length - 1];
  const refMs = Math.min(nowMs, latest.ms);
  const cutoff24h = refMs - 24 * 3600000;
  let min24h = Infinity;
  for (let i = cleanAsc.length - 1; i >= 0; i--) {
    if (cleanAsc[i].ms < cutoff24h) break;
    if (cleanAsc[i].value < min24h) min24h = cleanAsc[i].value;
  }
  if (!Number.isFinite(min24h)) min24h = latest.value;
  return {
    latestStage: Number(latest.value.toFixed(2)),
    latestMs: latest.ms,
    min24h: Number(min24h.toFixed(2)),
    rise24h: Number((latest.value - min24h).toFixed(3))
  };
}

/**
 * Causally detects a confirmed crest turnaround on a clean ascending series with zero future peeking.
 * Always enforces >= 1.0h confirmation deduction before reporting peak age.
 *
 * @param {Array<{ ms: number, value: number }>} cleanAsc
 * @param {string} stationId
 * @param {object} [options]
 * @returns {object|null}
 */
export function detectCausalTurnaround(cleanAsc, stationId, options = {}) {
  if (!Array.isArray(cleanAsc) || cleanAsc.length < 5) return null;
  const rule = WAVE_LAG_CONSTANTS.TURNAROUND_GAUGE_RULES[stationId] || {
    min_rise_24h_m: 0.25,
    min_drop_m: 0.04,
    min_consec_slots: 4
  };
  const minRise24h = options.minRise24h ?? rule.min_rise_24h_m;
  const minDrop = options.minDrop ?? rule.min_drop_m;
  const minConsec = options.minConsec ?? rule.min_consec_slots;
  const nowMs = options.nowMs ?? cleanAsc[cleanAsc.length - 1].ms;

  let candPeak = cleanAsc[0];
  let consecNonRising = 0;
  let latestConfirmed = null;
  let troughSinceConfirm = Infinity;
  let awaitingNewWave = false;

  for (let i = 1; i < cleanAsc.length; i++) {
    const prev = cleanAsc[i - 1];
    const cur = cleanAsc[i];
    const gapMs = cur.ms - prev.ms;

    if (gapMs > 3 * 3600000) {
      candPeak = cur;
      consecNonRising = 0;
      awaitingNewWave = false;
      troughSinceConfirm = cur.value;
      continue;
    }

    if (awaitingNewWave) {
      if (cur.value < troughSinceConfirm) troughSinceConfirm = cur.value;
      if (cur.value > latestConfirmed.peak_raw) {
        // New wave has climbed past the prior confirmed peak — clear stale crest until it peaks
        latestConfirmed = null;
        awaitingNewWave = false;
        candPeak = cur;
        consecNonRising = 0;
        continue;
      } else if ((cur.value - troughSinceConfirm) >= minRise24h) {
        awaitingNewWave = false;
        candPeak = cur;
        consecNonRising = 0;
        continue;
      } else {
        continue;
      }
    }

    if (latestConfirmed && cur.value > latestConfirmed.peak_raw) {
      latestConfirmed = null;
    }

    if (cur.value > candPeak.value) {
      candPeak = cur;
      consecNonRising = 0;
      continue;
    }

    if (cur.value <= prev.value + 0.005) {
      consecNonRising++;
    } else {
      consecNonRising = 0;
      continue;
    }

    const drop = candPeak.value - cur.value;
    const elapsedMs = cur.ms - candPeak.ms;
    if (drop >= minDrop && consecNonRising >= minConsec && elapsedMs >= 60 * 60000) {
      const prior24Start = candPeak.ms - 24 * 3600000;
      let minPrior24 = candPeak.value;
      for (let j = i; j >= 0; j--) {
        if (cleanAsc[j].ms < prior24Start) break;
        if (cleanAsc[j].ms <= candPeak.ms && cleanAsc[j].value < minPrior24) {
          minPrior24 = cleanAsc[j].value;
        }
      }
      const rise24h = candPeak.value - minPrior24;
      if (rise24h >= minRise24h) {
        latestConfirmed = {
          station_id: stationId,
          peak_raw: candPeak.value,
          peak_mAOD: Number(candPeak.value.toFixed(2)),
          peak_ms: candPeak.ms,
          peak_at: new Date(candPeak.ms).toISOString(),
          confirmed_ms: cur.ms,
          confirmed_at: new Date(cur.ms).toISOString(),
          confirmation_lag_hours: Number((elapsedMs / 3600000).toFixed(2)),
          rise_24h_m: Number(rise24h.toFixed(2)),
          drop_m: Number(drop.toFixed(2)),
          consec_slots: consecNonRising,
          min_prior_24h_mAOD: Number(minPrior24.toFixed(2))
        };
        troughSinceConfirm = cur.value;
        awaitingNewWave = true;
      }
    }
  }

  if (!latestConfirmed) return null;

  const latestMs = cleanAsc[cleanAsc.length - 1].ms;
  const staleThresholdMs = (options.staleHours ?? 6.0) * 3600000;
  const isStale = (nowMs - latestMs) > staleThresholdMs;
  const refMs = isStale
    ? nowMs
    : Math.max(latestConfirmed.confirmed_ms, Math.min(nowMs, latestMs));
  const peakAgeHours = Math.max(
    WAVE_LAG_CONSTANTS.TURNAROUND_MIN_AGE_HOURS,
    Number(((refMs - latestConfirmed.peak_ms) / 3600000).toFixed(1))
  );

  return {
    station_id: latestConfirmed.station_id,
    peak_mAOD: latestConfirmed.peak_mAOD,
    peak_ms: latestConfirmed.peak_ms,
    peak_at: latestConfirmed.peak_at,
    confirmed_ms: latestConfirmed.confirmed_ms,
    confirmed_at: latestConfirmed.confirmed_at,
    confirmation_lag_hours: latestConfirmed.confirmation_lag_hours,
    peak_age_hours: peakAgeHours,
    stale: isStale,
    rise_24h_m: latestConfirmed.rise_24h_m,
    drop_m: latestConfirmed.drop_m,
    consec_slots: latestConfirmed.consec_slots,
    min_prior_24h_mAOD: latestConfirmed.min_prior_24h_mAOD
  };
}

/**
 * Selects WET (high channel baseflow) vs DRY (low channel baseflow) travel-time regime
 * directly from observed upstream river stage/pre-rise trough vs each station's 384-day P65
 * threshold — matching the empirical stratification in docs/empirical_wave_lag_spike.md
 * rather than relying on rainfall-only API_30 decay.
 */
export function selectWaveLagRegime(catchmentSaturation, upstreamStageOrTrough, upstreamId) {
  const p65 = WAVE_LAG_P65_BASELINES[upstreamId] ?? null;
  const hasApi30 = Boolean(
    catchmentSaturation &&
    catchmentSaturation.is_cold_start === false &&
    typeof catchmentSaturation.api_30_mm === 'number' &&
    Number.isFinite(catchmentSaturation.api_30_mm)
  );
  const api30Mm = hasApi30 ? catchmentSaturation.api_30_mm : null;
  const api30Regime = hasApi30 ? (catchmentSaturation.regime || null) : null;

  if (typeof upstreamStageOrTrough === 'number' && Number.isFinite(upstreamStageOrTrough) && p65 !== null) {
    const isAboveP65 = upstreamStageOrTrough >= p65;
    return {
      mode: isAboveP65 ? 'WET' : 'DRY',
      basis: 'P65_BASEFLOW',
      api_30_mm: api30Mm,
      api_30_regime: api30Regime,
      ground_label: isAboveP65 ? 'Baseflow: High (≥ P65)' : 'Baseflow: Low (< P65)',
      is_cold_start: false
    };
  }

  return {
    mode: 'DRY',
    basis: 'P65_UNAVAILABLE_DEFAULT',
    api_30_mm: api30Mm,
    api_30_regime: api30Regime,
    ground_label: 'Baseflow: Unknown',
    is_cold_start: true
  };
}

function countTrailingConsecRising(cleanAsc, endIdx) {
  if (!Array.isArray(cleanAsc) || endIdx <= 0) return 0;
  let totalSlots = 0;
  let strictlyRising = 0;
  for (let i = endIdx; i > 0; i--) {
    const cur = cleanAsc[i];
    const prev = cleanAsc[i - 1];
    if ((cur.ms - prev.ms) > 45 * 60000) break;
    if (cur.value >= prev.value - 0.002) {
      totalSlots++;
      if (cur.value > prev.value) {
        strictlyRising++;
      }
    } else {
      break;
    }
  }
  if (totalSlots === 0 || cleanAsc[endIdx].value <= cleanAsc[Math.max(0, endIdx - totalSlots)].value) {
    return 0;
  }
  return strictlyRising;
}

function countTrailingConsecReceding(cleanAsc, endIdx, maxNoiseM = 0.01) {
  if (!Array.isArray(cleanAsc) || endIdx <= 0) return 0;
  let consec = 0;
  for (let i = endIdx; i > 0; i--) {
    const cur = cleanAsc[i];
    const prev = cleanAsc[i - 1];
    if ((cur.ms - prev.ms) > 45 * 60000) break;
    if (cur.value <= prev.value + maxNoiseM) {
      consec++;
    } else {
      break;
    }
  }
  return consec;
}

function evaluateRatesAtIndex(cleanAsc, idx) {
  if (!Array.isArray(cleanAsc) || idx < 0 || idx >= cleanAsc.length) {
    return { rate_1h_m_per_hr: null, rate_3h_m_per_hr: null };
  }
  const descSlice = cleanAsc.slice(0, idx + 1).reverse();
  return computeStageRates(descSlice, 0);
}

/**
 * Evaluates Langport Multi-Arm Convergence (52119 + 52120 + 52153 -> 52233)
 * over clean glitch-filtered series within a rolling 4.0h window.
 */
export function evaluateLangportConvergence(sanitizedByStation, nowMs = Date.now()) {
  const cfg = WAVE_LAG_CONSTANTS.CONVERGENCE;
  const winStartMs = nowMs - cfg.window_hours * 3600000;
  const qualifyingArms = [];
  const armDetails = {};

  for (const armId of cfg.arms) {
    const p65 = WAVE_LAG_P65_BASELINES[armId];
    const minStage = Number((p65 + cfg.p65_offset_m).toFixed(2));
    const sObj = sanitizedByStation?.[armId];
    const cleanAsc = sObj?.cleanAsc || [];
    const latest = cleanAsc.length > 0 ? cleanAsc[cleanAsc.length - 1] : null;

    let qualified = false;
    let bestRate3h = null;
    let bestRate1h = null;
    let bestConsec = 0;
    let qualifiedAt = null;

    if (latest && latest.value >= minStage && (nowMs - latest.ms) <= 6 * 3600000) {
      for (let i = cleanAsc.length - 1; i >= 0; i--) {
        if (cleanAsc[i].ms < winStartMs) break;
        if (cleanAsc[i].value < minStage) continue;
        const consec = countTrailingConsecRising(cleanAsc, i);
        if (consec < cfg.min_consec_slots) continue;
        const rates = evaluateRatesAtIndex(cleanAsc, i);
        if (
          rates.rate_3h_m_per_hr !== null &&
          rates.rate_3h_m_per_hr >= cfg.min_rate_3h_m_hr &&
          rates.rate_1h_m_per_hr !== null &&
          rates.rate_1h_m_per_hr > cfg.min_rate_1h_m_hr
        ) {
          qualified = true;
          bestRate3h = rates.rate_3h_m_per_hr;
          bestRate1h = rates.rate_1h_m_per_hr;
          bestConsec = consec;
          qualifiedAt = cleanAsc[i].dateTime;
          break;
        }
      }
    }

    if (qualified) {
      qualifyingArms.push(armId);
    }

    armDetails[armId] = {
      station_id: armId,
      name: STATION_REGISTRY[armId]?.name || armId,
      qualified,
      latest_stage_mAOD: latest ? Number(latest.value.toFixed(2)) : null,
      threshold_mAOD: minStage,
      consec_rising_slots: bestConsec,
      rate_1h_m_per_hr: bestRate1h,
      rate_3h_m_per_hr: bestRate3h,
      qualified_at: qualifiedAt,
      suppressed_glitch_count: sObj?.suppressedCount ?? 0
    };
  }

  const armCount = qualifyingArms.length;
  const active = armCount >= cfg.min_arms;
  const code = armCount >= 3 ? '3-ARM_CONVERGENCE' : (armCount === 2 ? '2-ARM_CONVERGENCE' : 'NONE');
  const armNames = qualifyingArms.map((id) => {
    if (id === '52119') return 'Parrett (52119)';
    if (id === '52120') return 'Yeo (52120)';
    if (id === '52153') return 'Isle (52153)';
    return id;
  });
  const highStageArms = qualifyingArms.filter((id) => {
    const det = armDetails[id];
    const reg = STATION_REGISTRY[id];
    if (!det || typeof det.latest_stage_mAOD !== 'number' || !reg) return false;
    const upper = id === '52120'
      ? HYDRO_THRESHOLDS.HUISH_EPISCOPI.RIVER_CUTOFF_MAOD
      : reg.alert_level_mAOD;
    const base = reg.fallback_stage_mAOD ?? reg.typical_low_mAOD ?? WAVE_LAG_P65_BASELINES[id];
    if (typeof upper !== 'number' || typeof base !== 'number' || (upper - base) <= 0.1) return false;
    return ((det.latest_stage_mAOD - base) / (upper - base)) >= 0.70;
  });
  const highStage = highStageArms.length > 0;
  const label = active
    ? `🔀 ${armCount}-Arm ${highStage ? 'Convergence' : 'Confluence'} Watch (${armNames.join(' + ')} rising)`
    : null;

  return {
    active,
    high_stage: highStage,
    arm_count: armCount,
    code,
    label,
    qualifying_arms: qualifyingArms,
    arm_details: armDetails,
    rolling_window_hours: cfg.window_hours
  };
}

/**
 * Evaluates Second Wave / Reloading on upper gauges (52108, 52109, 52162, 52116)
 * within 72h post-turnaround while downstream trunk remains elevated.
 */
export function evaluateSecondWaveReloading(sanitizedByStation, nowMs = Date.now()) {
  const cfg = WAVE_LAG_CONSTANTS.SECOND_WAVE;
  const latestOf = (id) => {
    const arr = sanitizedByStation?.[id]?.cleanAsc || [];
    return arr.length > 0 ? arr[arr.length - 1].value : null;
  };
  const stage52118 = latestOf('52118');
  const stage52120 = latestOf('52120');
  const stage52233 = latestOf('52233');

  const toneTrunkElevated = stage52118 !== null && stage52118 >= cfg.trunk_thresholds_mAOD['52118'];
  const parrettTrunkElevated = (stage52120 !== null && stage52120 >= cfg.trunk_thresholds_mAOD['52120']) ||
    (stage52233 !== null && stage52233 >= cfg.trunk_thresholds_mAOD['52233']);
  const anyTrunkElevated = toneTrunkElevated || parrettTrunkElevated;

  const reloadingGauges = [];
  const byGauge = {};

  for (const id of cfg.upper_gauges) {
    const sObj = sanitizedByStation?.[id];
    const cleanAsc = sObj?.cleanAsc || [];
    const p65 = WAVE_LAG_P65_BASELINES[id];
    const minStage = Number((p65 + cfg.p65_offset_m).toFixed(2));
    const spineGroup = id === '52116' ? 'parrett' : 'tone';

    let reloading = false;
    let turnaround = null;
    let rise6h = 0;
    let rate1h = null;
    let rate3h = null;
    let consecRising = 0;
    const latest = cleanAsc.length > 0 ? cleanAsc[cleanAsc.length - 1] : null;

    if (anyTrunkElevated && cleanAsc.length >= 10 && latest && latest.value >= minStage) {
      turnaround = detectCausalTurnaround(cleanAsc, id, {
        nowMs,
        minDrop: cfg.turnaround_min_drop_m,
        minConsec: cfg.turnaround_min_consec
      });

      if (turnaround && (nowMs - turnaround.confirmed_ms) <= cfg.post_turnaround_hours * 3600000 && latest.ms > turnaround.confirmed_ms) {
        const endIdx = cleanAsc.length - 1;
        consecRising = countTrailingConsecRising(cleanAsc, endIdx);
        const rates = evaluateRatesAtIndex(cleanAsc, endIdx);
        rate1h = rates.rate_1h_m_per_hr;
        rate3h = rates.rate_3h_m_per_hr;

        const sixHoursAgo = Math.max(turnaround.peak_ms, latest.ms - 6 * 3600000);
        let min6h = latest.value;
        for (let i = endIdx; i >= 0; i--) {
          if (cleanAsc[i].ms < sixHoursAgo) break;
          if (cleanAsc[i].value < min6h) min6h = cleanAsc[i].value;
        }
        rise6h = Number((latest.value - min6h).toFixed(3));

        if (
          consecRising >= cfg.min_consec_slots &&
          rate3h !== null && rate3h >= cfg.min_rate_3h_m_hr &&
          rate1h !== null && rate1h > cfg.min_rate_1h_m_hr &&
          rise6h >= cfg.min_rise_6h_m
        ) {
          reloading = true;
          reloadingGauges.push({
            station_id: id,
            name: STATION_REGISTRY[id]?.name || id,
            spine_group: spineGroup,
            stage_mAOD: Number(latest.value.toFixed(2)),
            rise_6h_m: rise6h,
            rate_1h_m_per_hr: rate1h,
            rate_3h_m_per_hr: rate3h,
            prior_peak_mAOD: turnaround.peak_mAOD,
            prior_peak_at: turnaround.peak_at
          });
        }
      }
    }

    byGauge[id] = {
      station_id: id,
      spine_group: spineGroup,
      reloading,
      stage_mAOD: latest ? Number(latest.value.toFixed(2)) : null,
      rise_6h_m: rise6h,
      rate_1h_m_per_hr: rate1h,
      rate_3h_m_per_hr: rate3h,
      consec_rising_slots: consecRising
    };
  }

  const toneReloading = reloadingGauges.some(g => g.spine_group === 'tone');
  const parrettReloading = reloadingGauges.some(g => g.spine_group === 'parrett');

  return {
    active: reloadingGauges.length > 0,
    label: reloadingGauges.length > 0
      ? `🔄 SECOND WAVE RELOADING (${reloadingGauges.map(g => `${g.name.split(' ')[0]} +${g.rise_6h_m.toFixed(2)}m`).join(', ')})`
      : null,
    reloading_gauges: reloadingGauges,
    by_spine: {
      tone: toneReloading,
      parrett: parrettReloading
    },
    by_gauge: byGauge
  };
}

/**
 * Cross-checks active transit arrival windows [t_peak + P25, t_peak + P75] against
 * Issue #25 `dunball_tide_lock.tides` (including +2.5h storm_tail.widened uncertainty).
 */
export function evaluateTideLockCollision(activeTransits, tidalIntelligence, nowMs = Date.now()) {
  const lock = tidalIntelligence?.dunball_tide_lock || null;
  const budget = lock?.budget || null;
  const rawTides = Array.isArray(budget?.tides) ? budget.tides.map(t => ({ ...t })) : [];
  const nextLockStartMs = lock?.next_lock?.start_at ? Date.parse(lock.next_lock.start_at) : NaN;
  const nextLockEndMs = lock?.next_lock?.end_at ? Date.parse(lock.next_lock.end_at) : NaN;
  // Align budget.tides with lock.next_lock so collision windows match NEXT CLOSURE BY TIDE 1:1:
  // 1) Drop any leftover post-peak ebb tail when doors are already DISCHARGING and next_lock moved on.
  // 2) Restore unclipped next_lock.start_at on a matching tide so the displayed start doesn't creep with nowMs.
  const tides = rawTides
    .filter((t) => {
      if (lock?.status === 'DISCHARGING') {
        const tStart = Date.parse(t.start_at);
        const tEnd = Date.parse(t.end_at);
        if (Number.isFinite(nextLockStartMs)) {
          if (Number.isFinite(tEnd) && tEnd < nextLockStartMs - 10 * 60000) return false;
        } else if (lock?.next_lock === null && Number.isFinite(tStart) && tStart <= nowMs + 60000) {
          // Doors are already open on ebb and no future lock exists in the 72h window
          return false;
        }
      }
      return true;
    })
    .map((t) => {
      const tEnd = Date.parse(t.end_at);
      if (Number.isFinite(nextLockStartMs) && Number.isFinite(nextLockEndMs) && Number.isFinite(tEnd) && Math.abs(tEnd - nextLockEndMs) <= 10 * 60000) {
        return { ...t, start_at: lock.next_lock.start_at };
      }
      return t;
    });
  if (tides.length === 0 && lock?.next_lock) {
    tides.push({
      tide_index: 0,
      start_at: lock.next_lock.start_at,
      end_at: lock.next_lock.end_at,
      duration_min: lock.next_lock.duration_min,
      uncertainty_min: lock.next_lock.end_uncertainty_min ?? 63
    });
  }

  const stormTail = budget?.storm_tail || { widened: false, extra_uncertainty_h: 0, reason: null };
  const stormTailWidened = Boolean(stormTail.widened);
  const stormTailExtraH = stormTailWidened ? (stormTail.extra_uncertainty_h || 2.5) : 0;

  if (!Array.isArray(activeTransits) || activeTransits.length === 0 || tides.length === 0) {
    return {
      status: 'NONE',
      label: null,
      collisions: [],
      open_ebb_transits: [],
      storm_tail_widened: stormTailWidened,
      storm_tail_extra_h: stormTailExtraH,
      detail: null
    };
  }

  // Test only estuary-draining trunk transits heading toward the lower Parrett/KSD outfall
  // (exclude upper-catchment reaches 52108->52109 and 52116->52119)
  const ESTUARY_TRUNK_PAIRS = new Set(['52119->52233', '52162->52118']);
  const relevantTransits = activeTransits.filter(
    t => t && ESTUARY_TRUNK_PAIRS.has(t.pair_id) && t.arrival_window_start_at && t.arrival_window_end_at &&
      Date.parse(t.arrival_window_end_at) >= nowMs - 2 * 3600000
  );

  if (relevantTransits.length === 0) {
    return {
      status: 'NONE',
      label: null,
      collisions: [],
      open_ebb_transits: [],
      storm_tail_widened: stormTailWidened,
      storm_tail_extra_h: stormTailExtraH,
      detail: null
    };
  }

  const weatherAddedH = Number(budget?.weather_added_lock_h ?? 0);
  const lockElevated = stormTailWidened || (Number.isFinite(weatherAddedH) && weatherAddedH > 0);
  const collisions = [];
  const openEbbTransits = [];

  for (const tr of relevantTransits) {
    const arrStartMs = Date.parse(tr.arrival_window_start_at);
    const arrEndMs = Date.parse(tr.arrival_window_end_at);
    if (!Number.isFinite(arrStartMs) || !Number.isFinite(arrEndMs)) continue;

    // Require either elevated tidal lock pressure or a non-lowest-band upstream wave so routine
    // low-flow ripples overlapping an ordinary semi-diurnal tide do not trigger COLLISION.
    const primaryPct = tr.archive_context?.primary_pct;
    const isWaveElevated = Number.isFinite(primaryPct) ? primaryPct >= 50 : true;
    if (!lockElevated && !isWaveElevated) continue;

    let overlappingTide = null;
    let stormTailOnlyOverlap = false;

    for (const tide of tides) {
      const tStartMs = Date.parse(tide.start_at);
      const baseEndMs = Date.parse(tide.end_at);
      if (!Number.isFinite(tStartMs) || !Number.isFinite(baseEndMs)) continue;
      const uncertMs = (typeof tide.uncertainty_min === 'number' && Number.isFinite(tide.uncertainty_min))
        ? tide.uncertainty_min * 60000
        : 0;
      const tEndWithUncertMs = baseEndMs + uncertMs;
      const tEndWithStormTailMs = tEndWithUncertMs + stormTailExtraH * 3600000;

      if (arrStartMs <= tEndWithUncertMs && arrEndMs >= tStartMs) {
        overlappingTide = tide;
        stormTailOnlyOverlap = false;
        break;
      }
      if (stormTailWidened && arrStartMs <= tEndWithStormTailMs && arrEndMs >= tStartMs) {
        overlappingTide = tide;
        stormTailOnlyOverlap = true;
      }
    }

    if (overlappingTide) {
      collisions.push({
        pair_id: tr.pair_id,
        upstream_id: tr.upstream_id,
        downstream_id: tr.downstream_id,
        arrival_window_start_at: tr.arrival_window_start_at,
        arrival_window_end_at: tr.arrival_window_end_at,
        tide_start_at: overlappingTide.start_at,
        tide_end_at: overlappingTide.end_at,
        uncertainty_min: overlappingTide.uncertainty_min ?? 0,
        storm_tail_widened: stormTailWidened,
        storm_tail_extra_h: stormTailExtraH,
        storm_tail_only_overlap: stormTailOnlyOverlap
      });
    } else {
      openEbbTransits.push({
        pair_id: tr.pair_id,
        upstream_id: tr.upstream_id,
        downstream_id: tr.downstream_id,
        arrival_window_start_at: tr.arrival_window_start_at,
        arrival_window_end_at: tr.arrival_window_end_at
      });
    }
  }

  if (collisions.length > 0) {
    const primary = collisions[0];
    const upName = String(STATION_REGISTRY[primary.upstream_id]?.name || primary.upstream_id || '').split(/[(/]/)[0].trim();
    const downName = String(STATION_REGISTRY[primary.downstream_id]?.name || primary.downstream_id || '').split(/[(/]/)[0].trim();
    const reachLabel = (upName && downName) ? `${upName} → ${downName}` : (primary.pair_id || 'upstream reach');
    const stormNote = stormTailWidened
      ? ` (+${stormTailExtraH.toFixed(1)}h storm-surge buffer)`
      : '';
    return {
      status: 'COLLISION',
      label: '🕒 Crest × Tide-Lock Overlap',
      collisions,
      open_ebb_transits: openEbbTransits,
      storm_tail_widened: stormTailWidened,
      storm_tail_extra_h: stormTailExtraH,
      detail: `Incoming ${reachLabel} crest window overlaps Dunball high-tide closure${stormNote}. Outflow pauses while the estuary doors are closed.`
    };
  }

  if (openEbbTransits.length === 0) {
    return {
      status: 'NONE',
      label: null,
      collisions: [],
      open_ebb_transits: [],
      storm_tail_widened: stormTailWidened,
      storm_tail_extra_h: stormTailExtraH,
      detail: null
    };
  }

  return {
    status: 'OPEN_EBB',
    label: '🟢 ARRIVAL ON OPEN EBB',
    collisions: [],
    open_ebb_transits: openEbbTransits,
    storm_tail_widened: stormTailWidened,
    storm_tail_extra_h: stormTailExtraH,
    detail: stormTailWidened
      ? `Incoming crest window falls on an open falling tide (+${stormTailExtraH.toFixed(1)}h storm-surge buffer checked).`
      : 'Incoming crest window falls between Dunball high-tide closures.'
  };
}

function evaluateFeederReliefAtIndex(cleanAsc, idx, stationId, registry) {
  const cfg = WAVE_LAG_CONSTANTS.RELIEF;
  if (!Array.isArray(cleanAsc) || idx < 0 || idx >= cleanAsc.length) {
    return { ready: false, reloading: false, state: 'NO_DATA', stage: null, rate1h: null, rate3h: null };
  }
  const cur = cleanAsc[idx];
  const rates = evaluateRatesAtIndex(cleanAsc, idx);
  const rate1h = rates.rate_1h_m_per_hr;
  const rate3h = rates.rate_3h_m_per_hr;

  const isReloading = (
    rate1h !== null &&
    rate3h !== null &&
    rate1h >= cfg.reload_rate_1h_m_hr &&
    rate3h >= cfg.reload_rate_3h_m_hr
  );
  const isExitRising = isReloading || (rate3h !== null && rate3h > cfg.exit_rate_3h_m_hr);

  const reg = registry?.[stationId];
  const fallback = reg?.fallback_stage_mAOD ?? 0;
  const p65 = WAVE_LAG_P65_BASELINES[stationId] ?? fallback;
  const baseflowCeiling = Number((Math.max(fallback, p65) + cfg.baseflow_offset_m).toFixed(2));
  const settledNearBaseflow = cur.value <= baseflowCeiling;

  const consecRecede = countTrailingConsecReceding(cleanAsc, idx, cfg.max_tick_noise_m);
  const start24Ms = cur.ms - 24 * 3600000;
  let peak24 = cur.value;
  for (let j = idx; j >= 0; j--) {
    if (cleanAsc[j].ms < start24Ms) break;
    if (cleanAsc[j].value > peak24) peak24 = cleanAsc[j].value;
  }
  const dropFromPeak = Number((peak24 - cur.value).toFixed(3));
  const rate1hCleanOk = rate1h !== null && rate1h <= cfg.noise_max_rate_1h_m_hr;
  const cleanlyReceding = (
    consecRecede >= cfg.min_recede_consec &&
    dropFromPeak >= cfg.min_drop_m &&
    rate1h !== null &&
    rate1h <= cfg.max_rate_1h_m_hr &&
    rate1hCleanOk
  );

  return {
    ready: !isReloading && (cleanlyReceding || settledNearBaseflow),
    cleanly_receding: cleanlyReceding,
    settled_near_baseflow: settledNearBaseflow,
    reloading: isReloading,
    exit_rising: isExitRising,
    state: isReloading ? 'RELOADING' : (cleanlyReceding ? 'RECEDING' : (settledNearBaseflow ? 'BASEFLOW' : 'ELEVATED')),
    stage: Number(cur.value.toFixed(2)),
    consec_receding_slots: consecRecede,
    drop_from_peak_m: dropFromPeak,
    rate_1h_m_per_hr: rate1h,
    rate_3h_m_per_hr: rate3h
  };
}

function getLocal6hRateCmHrAtTime(cleanAsc, targetMs) {
  if (!Array.isArray(cleanAsc) || cleanAsc.length < 4) return null;
  const pts6h = cleanAsc.filter(p => p.ms <= targetMs && p.ms >= targetMs - 6 * 3600000);
  if (pts6h.length >= 12) {
    return computeOlsSlopeCmPerHr(pts6h.map(p => ({ ms: p.ms, val: p.value })));
  }
  const lastIdx = cleanAsc.findLastIndex ? cleanAsc.findLastIndex(p => p.ms <= targetMs) : (() => {
    for (let i = cleanAsc.length - 1; i >= 0; i--) {
      if (cleanAsc[i].ms <= targetMs) return i;
    }
    return -1;
  })();
  if (lastIdx <= 0) return null;
  const rates = evaluateRatesAtIndex(cleanAsc, lastIdx);
  if (rates.rate_3h_m_per_hr !== null) return Number((rates.rate_3h_m_per_hr * 100).toFixed(2));
  if (rates.rate_1h_m_per_hr !== null) return Number((rates.rate_1h_m_per_hr * 100).toFixed(2));
  return null;
}

function evaluateSpineRelief(spineName, feederIds, checkTrunkFn, localCleanAsc, sanitizedByStation, options = {}) {
  const registry = options.registry || STATION_REGISTRY;
  const nowMs = options.nowMs ?? Date.now();
  const trajectories = options.trajectories || null;
  const localTrunkId = spineName === 'tone' ? '52118' : '52233';

  // Collect sorted timeline of timestamps over trailing 48h to run causal entry/exit hysteresis
  const cutoffMs = nowMs - 48 * 3600000;
  const tsSet = new Set();
  for (const id of [...feederIds, localTrunkId, ...(spineName === 'parrett' ? ['52120'] : [])]) {
    const arr = sanitizedByStation?.[id]?.cleanAsc || [];
    for (let i = 0; i < arr.length; i++) {
      if (arr[i].ms >= cutoffMs && arr[i].ms <= nowMs) tsSet.add(arr[i].ms);
    }
  }
  const timeline = Array.from(tsSet).sort((a, b) => a - b);

  const stageAt = (id, tMs) => {
    const arr = sanitizedByStation?.[id]?.cleanAsc || [];
    for (let i = arr.length - 1; i >= 0; i--) {
      if (arr[i].ms <= tMs) return { idx: i, pt: arr[i], arr };
    }
    return null;
  };

  let latched = Boolean(options.previousActive);
  let latestEval = {
    active: false,
    trunk_elevated: false,
    local_rate_6h_cm_hr: null,
    feeders: {},
    reason: 'Trunk below threshold'
  };

  const evalAt = (tMs, isLatestStep) => {
    const trunkInfo = checkTrunkFn(stageAt, tMs);
    const hasFreshPrimary = localCleanAsc.some(p => p.ms <= tMs && p.ms >= tMs - 6 * 3600000);
    const effectiveLocalAsc = hasFreshPrimary ? localCleanAsc : (options.fallbackLocalCleanAsc || localCleanAsc);
    const effectiveTrunkId = hasFreshPrimary ? localTrunkId : (options.fallbackLocalTrunkId || localTrunkId);
    const trajRate = isLatestStep && trajectories?.[effectiveTrunkId] && !trajectories[effectiveTrunkId].suppressed
      ? trajectories[effectiveTrunkId].rate_cm_per_hr
      : null;
    const computed6h = getLocal6hRateCmHrAtTime(effectiveLocalAsc, tMs);
    const localRate6h = computed6h !== null ? computed6h : trajRate;

    const feeders = {};
    let reportingCount = 0;
    let allReady = true;
    let anyReceding = false;
    let anyReloading = false;
    let anyExitRising = false;

    for (const fId of feederIds) {
      const hit = stageAt(fId, tMs);
      if (!hit) continue;
      reportingCount++;
      const fEval = evaluateFeederReliefAtIndex(hit.arr, hit.idx, fId, registry);
      feeders[fId] = fEval;
      if (!fEval.ready) allReady = false;
      if (fEval.cleanly_receding) anyReceding = true;
      if (fEval.reloading) anyReloading = true;
      if (fEval.exit_rising) anyExitRising = true;
    }

    const localRateOk = localRate6h !== null && localRate6h <= 0;
    const canEnter = trunkInfo.elevated && reportingCount > 0 && allReady && anyReceding && !anyReloading && localRateOk;
    const mustExit = !trunkInfo.elevated || anyExitRising;

    if (!latched) {
      if (canEnter) latched = true;
    } else if (mustExit) {
      latched = false;
    }

    let reason = 'Monitoring upstream feeders';
    if (latched) {
      reason = 'All active spine feeders receding/at baseflow with non-positive local 6h rate while trunk remains elevated.';
    } else if (!trunkInfo.elevated) {
      reason = 'Downstream trunk not elevated.';
    } else if (anyReloading || anyExitRising) {
      reason = 'Upstream feeder reloading or rising.';
    } else if (!allReady || !anyReceding) {
      reason = 'Upstream feeders still rising or unconfirmed recession (< 2.0h).';
    } else if (!localRateOk) {
      reason = 'Local 6h rate still positive.';
    }

    return {
      active: latched,
      trunk_elevated: trunkInfo.elevated,
      trunk_stage_mAOD: trunkInfo.stage,
      local_rate_6h_cm_hr: localRate6h,
      feeders,
      reason
    };
  };

  if (timeline.length === 0) {
    return latestEval;
  }
  for (let i = 0; i < timeline.length; i++) {
    latestEval = evalAt(timeline[i], i === timeline.length - 1);
  }
  return latestEval;
}

/**
 * Evaluates "Relief on the Way" hysteresis separately for Tone and Parrett spines.
 */
export function evaluateReliefOnTheWay(sanitizedByStation, options = {}) {
  const cfg = WAVE_LAG_CONSTANTS.RELIEF;
  const nowMs = options.nowMs ?? Date.now();
  const prevState = options.previousReliefState || {};

  const toneEval = evaluateSpineRelief(
    'tone',
    cfg.tone_feeders,
    (stageAt, tMs) => {
      const hit = stageAt('52118', tMs);
      const st = hit ? hit.pt.value : null;
      return { elevated: st !== null && st >= cfg.trunk_thresholds_mAOD['52118'], stage: st !== null ? Number(st.toFixed(2)) : null };
    },
    sanitizedByStation?.['52118']?.cleanAsc || [],
    sanitizedByStation,
    { ...options, nowMs, previousActive: Boolean(prevState?.by_spine?.tone?.active) }
  );

  const clean33 = sanitizedByStation?.['52233']?.cleanAsc || [];
  const clean20 = sanitizedByStation?.['52120']?.cleanAsc || [];
  const parrettEval = evaluateSpineRelief(
    'parrett',
    cfg.parrett_feeders,
    (stageAt, tMs) => {
      const hit20 = stageAt('52120', tMs);
      const hit33 = stageAt('52233', tMs);
      const h20 = (hit20 && (tMs - hit20.pt.ms) <= 6 * 3600000) ? hit20.pt.value : null;
      const h33 = (hit33 && (tMs - hit33.pt.ms) <= 6 * 3600000) ? hit33.pt.value : null;
      const elev20 = h20 !== null && h20 >= cfg.trunk_thresholds_mAOD['52120'];
      const elev33 = h33 !== null && h33 >= cfg.trunk_thresholds_mAOD['52233'];
      const stageVal = h33 !== null ? h33 : h20;
      return { elevated: elev20 || elev33, stage: stageVal !== null ? Number(stageVal.toFixed(2)) : null };
    },
    clean33,
    sanitizedByStation,
    {
      ...options,
      nowMs,
      previousActive: Boolean(prevState?.by_spine?.parrett?.active),
      fallbackLocalCleanAsc: clean20,
      fallbackLocalTrunkId: '52120'
    }
  );

  const active = toneEval.active || parrettEval.active;
  let scope = 'NONE';
  let label = null;
  if (toneEval.active && parrettEval.active) {
    scope = 'BOTH';
    label = '🟢 RELIEF ON THE WAY — ALL FEEDERS RECEDING';
  } else if (toneEval.active) {
    scope = 'TONE_ONLY';
    label = '🟢 RELIEF ON THE WAY (RIVER TONE) — FEEDERS RECEDING';
  } else if (parrettEval.active) {
    scope = 'PARRETT_ONLY';
    label = '🟢 RELIEF ON THE WAY (RIVER PARRETT) — FEEDERS RECEDING';
  }

  return {
    active,
    scope,
    label,
    by_spine: {
      tone: toneEval,
      parrett: parrettEval
    }
  };
}

/**
 * Computes the complete Issue #94 Observational Upstream Wave-Lag state across all
 * 4 validated fluvial spines, Langport Multi-Arm Convergence, Second-Wave Reloading,
 * #25 Dunball Tide-Lock Collision, and Relief on the Way hysteresis.
 *
 * Strictly adheres to [RULE-HUM-01], [RULE-CALC-01], [RULE-SSOT-01], and [RULE-PAR-01]:
 * - ZERO predicted downstream peak heights in mAOD
 * - ZERO volumetric discharge / cumecs
 *
 * @param {Record<string, Array|number>} [measures={}]
 * @param {object} [options={}]
 * @returns {object}
 */
export function evaluateWaveLag(measures = {}, options = {}) {
  const safeMeasures = (measures && typeof measures === 'object') ? measures : {};
  const registry = options.registry || STATION_REGISTRY;
  const nowMs = options.nowMs ?? Date.now();
  const catchmentSaturation = options.catchmentSaturation || null;
  const tidalIntelligence = options.tidalIntelligence || null;
  const trajectories = options.trajectories || null;

  const trackedStationIds = ['52108', '52109', '52162', '52118', '52116', '52119', '52233', '52120', '52153'];
  const sanitizedByStation = {};
  for (const id of trackedStationIds) {
    const rawReadings = getStationReadingsFromMeasures(safeMeasures, id, registry);
    sanitizedByStation[id] = sanitizeWaveLagSeries(rawReadings, id, {
      nowMs,
      registry,
      readingsAreMAOD: options.readingsAreMAOD
    });
  }

  // Primary regime selector for summary display (uses fresh <=6h 52119 or 52162 stage)
  const freshStageOf = (id) => {
    const st = getLatestCleanStageAndRise24h(sanitizedByStation[id].cleanAsc, nowMs);
    return (st.latestStage !== null && st.latestMs !== null && (nowMs - st.latestMs) <= 6 * 3600000)
      ? st.latestStage
      : null;
  };
  const sampleUp52119 = freshStageOf('52119');
  const sampleUp52162 = freshStageOf('52162');
  const globalRegime = selectWaveLagRegime(
    catchmentSaturation,
    sampleUp52119 ?? sampleUp52162,
    sampleUp52119 !== null ? '52119' : '52162'
  );

  const spines = {};
  const activeTransits = [];

  for (const [pairId, pairDef] of Object.entries(WAVE_LAG_SPINES.pairs)) {
    const upId = pairDef.upstream_id;
    const downId = pairDef.downstream_id;
    const upSan = sanitizedByStation[upId];
    const downSan = sanitizedByStation[downId];

    const upStats = getLatestCleanStageAndRise24h(upSan.cleanAsc, nowMs);
    const downStats = getLatestCleanStageAndRise24h(downSan.cleanAsc, nowMs);
    const upRates = upSan.cleanDesc.length > 0
      ? computeStageRates(upSan.cleanDesc, 0)
      : { rate_1h_m_per_hr: null, rate_3h_m_per_hr: null };

    const turnaround = detectCausalTurnaround(upSan.cleanAsc, upId, { nowMs });
    const stageForRegime = turnaround ? turnaround.min_prior_24h_mAOD : upStats.latestStage;
    const regimeSel = selectWaveLagRegime(catchmentSaturation, stageForRegime, upId);

    const lagEntry = LAG_TABLE[pairId];
    let selectedLag = regimeSel.mode === 'WET' ? lagEntry.wet : lagEntry.dry;
    let dryFallbackUsed = false;
    if (regimeSel.mode === 'DRY' && (!selectedLag || selectedLag.n <= 4)) {
      const origDryN = selectedLag ? selectedLag.n : 0;
      selectedLag = lagEntry.combined
        ? {
          ...lagEntry.combined,
          small_sample: true,
          sample_note: `low-baseflow n=${origDryN} small sample; using combined archive n=${lagEntry.combined.n}`
        }
        : lagEntry.wet;
      dryFallbackUsed = true;
    } else if (!selectedLag) {
      selectedLag = lagEntry.wet || lagEntry.combined;
      dryFallbackUsed = true;
    }

    // Mandatory Bathpool bore-filter gate for 52162->52118
    let boreGateSuppressed = false;
    let boreGateReason = null;
    if (pairDef.bore_gate) {
      const gate = pairDef.bore_gate;
      const downStage = downStats.latestStage;
      const upRise = Math.max(upStats.rise24h ?? 0, turnaround?.rise_24h_m ?? 0);
      const minPeakMAOD = gate.min_peak_mAOD
        ?? registry[upId]?.typical_low_mAOD
        ?? HYDRO_THRESHOLDS[upId]?.TYPICAL_LOW_MAOD
        ?? null;
      if (turnaround && minPeakMAOD !== null && turnaround.peak_mAOD < minPeakMAOD) {
        boreGateSuppressed = true;
        boreGateReason = `Suppressed by Bathpool minimum-peak gate: ${upId} peak (${turnaround.peak_mAOD.toFixed(2)}m) < ${minPeakMAOD.toFixed(2)}m AOD typical low.`;
      } else if (downStage !== null && downStage < gate.suppress_downstream_below_mAOD && upRise < gate.required_upstream_rise_m) {
        boreGateSuppressed = true;
        boreGateReason = `Suppressed by Bathpool bore-filter gate: 52118 (${downStage.toFixed(2)}m) < ${gate.suppress_downstream_below_mAOD.toFixed(2)}m AOD without >= ${gate.required_upstream_rise_m.toFixed(2)}m rise at 52162 (rise ${upRise.toFixed(2)}m).`;
      }
    }

    const fallingCmHr = upRates.rate_1h_m_per_hr !== null
      ? Number((upRates.rate_1h_m_per_hr * 100).toFixed(1))
      : null;

    const upstreamStale = upStats.latestMs === null ||
      (nowMs - upStats.latestMs) > 6 * 3600000 ||
      Boolean(turnaround?.stale);

    let arrivalStartAt = null;
    let arrivalEndAt = null;
    let etaHoursLow = null;
    let etaHoursHigh = null;
    let inTransit = false;
    let archiveContext = null;

    if (turnaround && !boreGateSuppressed && !upstreamStale && selectedLag) {
      const arrStartMs = turnaround.peak_ms + selectedLag.p25_h * 3600000;
      const arrEndMs = turnaround.peak_ms + selectedLag.p75_h * 3600000;
      arrivalStartAt = new Date(arrStartMs).toISOString();
      arrivalEndAt = new Date(arrEndMs).toISOString();
      etaHoursLow = Math.max(0, Number(((arrStartMs - nowMs) / 3600000).toFixed(1)));
      etaHoursHigh = Math.max(0, Number(((arrEndMs - nowMs) / 3600000).toFixed(1)));

      // Active transit while arrival window has not expired by > 2h and peak age <= 36h
      if (arrEndMs >= nowMs - 2 * 3600000 && turnaround.peak_age_hours <= 36.0) {
        inTransit = true;
      }
      archiveContext = lookupArchiveThreatBand(pairDef.archive_band_key, turnaround.peak_mAOD, downId);
    }

    const upShortName = (registry[upId]?.name || upId).split('(')[0].trim();
    const downShortName = (registry[downId]?.name || downId).split('(')[0].trim();
    const lagRangeStr = selectedLag
      ? `${selectedLag.p25_h.toFixed(1)}–${selectedLag.p75_h.toFixed(1)}h`
      : '--';
    const sampleSizeNote = (selectedLag?.small_sample || dryFallbackUsed) && typeof selectedLag?.n === 'number'
      ? ` (based on ${selectedLag.n} past ${selectedLag.n === 1 ? 'surge' : 'surges'})`
      : '';
    const storageNote = lagEntry.storage_widening_note || null;

    let summaryText = null;
    if (turnaround && upstreamStale) {
      summaryText = `${upShortName} (${upId}) upstream gauge is stale (>6h since last reading; crest timing paused).`;
    } else if (turnaround && !boreGateSuppressed) {
      const ratePart = fallingCmHr !== null && fallingCmHr < 0
        ? ` and is falling (${fallingCmHr.toFixed(1)} cm/h)`
        : (fallingCmHr !== null && fallingCmHr <= 0 ? ' and holding near crest' : '');
      summaryText = `${upShortName} peaked ${turnaround.peak_age_hours.toFixed(1)}h ago at ${turnaround.peak_mAOD.toFixed(2)} mAOD${ratePart}. Typical travel time to ${downShortName}: ${lagRangeStr}${sampleSizeNote}.`;
    }

    const spineResult = {
      pair_id: pairId,
      upstream_id: upId,
      upstream_name: registry[upId]?.name || upId,
      downstream_id: downId,
      downstream_name: registry[downId]?.name || downId,
      spine_group: pairDef.spine_group,
      catchment: pairDef.catchment,
      label: pairDef.label,
      regime_mode: regimeSel.mode,
      regime_basis: regimeSel.basis,
      ground_label: regimeSel.ground_label,
      lag_window: selectedLag ? {
        p25_h: selectedLag.p25_h,
        median_h: selectedLag.median_h ?? null,
        p75_h: selectedLag.p75_h,
        n: selectedLag.n,
        small_sample: Boolean(selectedLag.small_sample),
        sample_note: selectedLag.sample_note || null,
        dry_fallback_used: dryFallbackUsed,
        storage_widening_note: storageNote
      } : null,
      upstream_stage_mAOD: upStats.latestStage,
      downstream_stage_mAOD: downStats.latestStage,
      upstream_rise_24h_m: upStats.rise24h,
      falling_rate_cm_per_hr: fallingCmHr,
      upstream_stale: upstreamStale,
      bore_gate_suppressed: boreGateSuppressed,
      bore_gate_reason: boreGateReason,
      crest_detected: Boolean(turnaround && !boreGateSuppressed && !upstreamStale),
      in_transit: inTransit,
      peak_mAOD: (turnaround && !boreGateSuppressed && !upstreamStale) ? turnaround.peak_mAOD : null,
      peak_at: (turnaround && !boreGateSuppressed && !upstreamStale) ? turnaround.peak_at : null,
      peak_age_hours: (turnaround && !boreGateSuppressed && !upstreamStale) ? turnaround.peak_age_hours : null,
      confirmation_lag_hours: (turnaround && !boreGateSuppressed && !upstreamStale) ? turnaround.confirmation_lag_hours : null,
      arrival_window_start_at: arrivalStartAt,
      arrival_window_end_at: arrivalEndAt,
      eta_hours_low: etaHoursLow,
      eta_hours_high: etaHoursHigh,
      archive_context: archiveContext,
      summary_text: summaryText
    };

    spines[pairId] = spineResult;
    if (inTransit) {
      activeTransits.push(spineResult);
    }
  }

  const langportConvergence = evaluateLangportConvergence(sanitizedByStation, nowMs);
  const secondWave = evaluateSecondWaveReloading(sanitizedByStation, nowMs);
  const tideLockCollision = evaluateTideLockCollision(activeTransits, tidalIntelligence, nowMs);
  const reliefOnTheWay = evaluateReliefOnTheWay(sanitizedByStation, {
    nowMs,
    registry,
    trajectories,
    previousReliefState: options.previousReliefState
  });

  return {
    schema_version: '1.0.0',
    generated_at: new Date(nowMs).toISOString(),
    regime_selector: globalRegime,
    spines,
    active_transits: activeTransits,
    langport_convergence: langportConvergence,
    second_wave: secondWave,
    tide_lock_collision: tideLockCollision,
    relief_on_the_way: reliefOnTheWay,
    unsurveyed_stations: WAVE_LAG_SPINES.unsurveyed_stations,
    excluded_stations: WAVE_LAG_SPINES.excluded_stations,
    excluded_pairs: WAVE_LAG_SPINES.excluded_pairs,
    provenance: {
      tier: 'TIER_3_EMPIRICAL_ARCHIVE',
      methodology: 'Observational upstream crest timing, 384-day IQR travel windows, empirical archive N/M base-rates, and Dunball tidal overlap. Zero predicted downstream peak heights (mAOD) or volumetric discharge (cumecs).',
      is_civil_state_machine_entity: false
    }
  };
}








