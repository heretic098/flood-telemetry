/**
 * Somerset Catchment Wetness & Headwater Baseflow Calibration SSOT ([RULE-SSOT-01])
 *
 * Tier 3 Empirical Archive provenance ([RULE-THRESH-01]):
 * 4-year (2023–2026) empirical daily-minimum river stage CDFs across 4 free-flowing
 * Somerset headwater feeder gauges (`52108`, `52109`, `52116`, `52114`) with zero
 * summer sluice penning, plus UKCEH COSMOS-UK 4-year empirical VWC CDFs (`NWYKE`, `SYDLG`).
 *
 * Basis Note vs `wave_lag.js` (`1–3 cm` difference):
 * `WAVE_LAG_P65_BASELINES` in `src/js/hydro/wave_lag.js` (`52108: 75.98`, `52109: 16.94`,
 * `52116: 20.84`) is derived from 384-day 15-minute instantaneous stage, whereas this
 * module uses 4-year (2023–2026) EA Hydrology daily-minimum stage (`level-min-86400-m-qualified`:
 * `52108: 76.00`, `52109: 16.97`, `52116: 20.85`). This 1–3 cm basis difference is expected
 * and documented so domain audits do not confuse it with [RULE-SSOT-01] drift.
 *
 * Datum offsets are read dynamically from `STATION_REGISTRY[id].datum_offset_mAOD` —
 * never duplicated as standalone literals.
 */

import { STATION_REGISTRY } from './registry.js';

export const CATCHMENT_WETNESS_CALIBRATION_WINDOW = '2023–2026 (4-year EA Hydrology daily baseflow)';

export const HEADWATER_FEEDER_ORDER = Object.freeze(['52108', '52109', '52116', '52114']);

function buildFeederEntry(def) {
  const reg = STATION_REGISTRY[def.station_id];
  if (!reg || typeof reg.datum_offset_mAOD !== 'number' || !Number.isFinite(reg.datum_offset_mAOD)) {
    throw new Error(`[RULE-SSOT-01] Missing surveyed datum_offset_mAOD in STATION_REGISTRY for ${def.station_id}`);
  }
  return Object.freeze({
    station_id: def.station_id,
    name: def.name,
    short_label: def.short_label,
    catchment_zone: def.catchment_zone,
    sub_catchment_label: def.sub_catchment_label,
    datum_offset_mAOD: reg.datum_offset_mAOD,
    hydrology_guid: def.hydrology_guid,
    hydrology_measure_id: `${def.hydrology_guid}-level-min-86400-m-qualified`,
    provenance_tier: 'TIER_3_EMPIRICAL_ARCHIVE',
    calibration: Object.freeze(def.calibration)
  });
}

export const HEADWATER_WETNESS_CALIBRATION = Object.freeze({
  '52108': buildFeederEntry({
    station_id: '52108',
    name: 'Upper Tone (Greenham)',
    short_label: 'Upper Tone',
    catchment_zone: 'tone_upland',
    sub_catchment_label: 'Upper Tone',
    hydrology_guid: '02c30d3b-4cab-4632-a4e9-b293706a02fb',
    calibration: {
      min: 75.80,
      p10: 75.83,
      p25: 75.86,
      p50: 75.93,
      p65: 76.00,
      p75: 76.04,
      p85: 76.11,
      p90: 76.16,
      max: 76.98,
      sample_days: 1160
    }
  }),
  '52109': buildFeederEntry({
    station_id: '52109',
    name: 'Mid Tone (Bishops Hull)',
    short_label: 'Mid Tone',
    catchment_zone: 'tone_upland',
    sub_catchment_label: 'Mid Tone',
    hydrology_guid: 'd7ea5745-0ca5-40fa-b5c9-3f788256411b',
    calibration: {
      min: 16.64,
      p10: 16.74,
      p25: 16.79,
      p50: 16.89,
      p65: 16.97,
      p75: 17.03,
      p85: 17.12,
      p90: 17.16,
      max: 17.99,
      sample_days: 1127
    }
  }),
  '52116': buildFeederEntry({
    station_id: '52116',
    name: 'Upper Parrett (Chiselborough)',
    short_label: 'Upper Parrett',
    catchment_zone: 'parrett_upland',
    sub_catchment_label: 'Upper Parrett',
    hydrology_guid: '7998bf73-641d-4084-b00c-ca6989f2ba2b',
    calibration: {
      min: 20.74,
      p10: 20.75,
      p25: 20.77,
      p50: 20.81,
      p65: 20.85,
      p75: 20.88,
      p85: 21.01,
      p90: 21.26,
      max: 22.76,
      sample_days: 1196
    }
  }),
  '52114': buildFeederEntry({
    station_id: '52114',
    name: 'River Isle (Ashford Mill)',
    short_label: 'River Isle',
    catchment_zone: 'isle_upland',
    sub_catchment_label: 'River Isle',
    hydrology_guid: '404429da-b05c-4c95-98ee-4941b2133cb6',
    calibration: {
      min: 14.81,
      p10: 14.82,
      p25: 14.83,
      p50: 14.88,
      p65: 14.91,
      p75: 14.96,
      p85: 15.02,
      p90: 15.07,
      max: 15.66,
      sample_days: 1139
    }
  })
});

export const COSMOS_WETNESS_CALIBRATION = Object.freeze({
  NWYKE: Object.freeze({
    site_id: 'NWYKE',
    label: 'Devon Clay Soil Proxy (North Wyke)',
    geography_disclosure: '~60 km W in mid-Devon (outside Somerset)',
    sample_days: 1458,
    min_pct: 17.4,
    p25_pct: 35.5,
    p50_pct: 44.7,
    p75_pct: 51.2,
    p90_pct: 55.2,
    max_pct: 65.9
  }),
  SYDLG: Object.freeze({
    site_id: 'SYDLG',
    label: 'Dorset Chalk Hill Soil Proxy (Sydling)',
    geography_disclosure: '~35 km SE in Dorset (outside Somerset)',
    sample_days: 1452,
    min_pct: 10.3,
    p25_pct: 30.8,
    p50_pct: 38.5,
    p75_pct: 43.1,
    p90_pct: 46.5,
    max_pct: 59.7
  })
});

/**
 * Canonical 4-tier plain-English runoff readiness bands using the orthogonal
 * slate-indigo-violet-magenta wetness palette ([UI-COL-01]).
 */
export const CATCHMENT_WETNESS_BANDS = Object.freeze({
  DRY_LOW: Object.freeze({
    code: 'DRY_LOW',
    short_label: 'Dry',
    icon: '☀️',
    min_percentile: 0,
    max_percentile_exclusive: 25,
    color_hex: '#64748b',
    color_token: '--precip-0',
    regime_label: 'Dry Ground — Extra Soak Capacity',
    overview_pill_label: 'Catchment: Dry baseflow',
    soak_summary: 'Local feeder rivers are at low summer-level baseflow. Dry hillside ground can usually absorb initial light-to-moderate rainfall before rivers rise.'
  }),
  TYPICAL: Object.freeze({
    code: 'TYPICAL',
    short_label: 'Typical',
    icon: '🌱',
    min_percentile: 25,
    max_percentile_exclusive: 65,
    color_hex: '#818cf8',
    color_token: '--precip-1',
    regime_label: 'Typical Ground Moisture — Some Soak Room',
    overview_pill_label: 'Catchment: Typical baseflow',
    soak_summary: 'Local feeder rivers are running at normal baseflow. Ground can absorb light-to-moderate rain, though sustained fronts will build river levels.'
  }),
  WET_WINTER: Object.freeze({
    code: 'WET_WINTER',
    short_label: 'Wet Winter',
    icon: '💧',
    min_percentile: 65,
    max_percentile_exclusive: 85,
    color_hex: '#c084fc',
    color_token: '--precip-3',
    regime_label: 'Wet Winter Ground — Fast Runoff',
    overview_pill_label: 'Catchment: Wet baseflow',
    soak_summary: 'Local feeder rivers are still draining high between storms (≥65th %ile). Little spare room in hillside soils — new heavy rain will run off quickly.'
  }),
  SATURATED: Object.freeze({
    code: 'SATURATED',
    short_label: 'Saturated',
    icon: '🌊',
    min_percentile: 85,
    max_percentile_exclusive: 101,
    color_hex: '#f0abfc',
    color_token: '--precip-4',
    regime_label: 'Saturated Catchment — Immediate Runoff',
    overview_pill_label: 'Catchment: Saturated baseflow',
    soak_summary: 'Local feeder rivers remain near winter highs even between storms (≥85th %ile). Hillside soils have very little spare soak room — new rain will run off quickly into rivers.'
  })
});

export const CATCHMENT_WETNESS_BAND_ORDER = Object.freeze([
  'DRY_LOW',
  'TYPICAL',
  'WET_WINTER',
  'SATURATED'
]);

/**
 * Piecewise-linear interpolation over empirical `[value, percentile]` knots.
 * Returns an integer percentile in `[0, 100]` (via `Math.round()`), or `null` if invalid.
 *
 * @param {number|null|undefined} value
 * @param {Array<[number, number]>} knots
 * @returns {number|null}
 */
export function interpolateEmpiricalPercentile(value, knots) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Array.isArray(knots) || knots.length < 2) {
    return null;
  }
  if (value <= knots[0][0]) return knots[0][1];
  const last = knots[knots.length - 1];
  if (value >= last[0]) return last[1];

  for (let i = 1; i < knots.length; i++) {
    const [x0, p0] = knots[i - 1];
    const [x1, p1] = knots[i];
    if (value <= x1) {
      if (x1 === x0) return Math.round(p1);
      const raw = p0 + ((value - x0) / (x1 - x0)) * (p1 - p0);
      return Math.max(0, Math.min(100, Math.round(raw)));
    }
  }
  return last[1];
}

/**
 * Computes the 4-year empirical daily-baseflow percentile (`0..100`) for one of the
 * 4 Somerset headwater feeder gauges (`52108`, `52109`, `52116`, `52114`).
 *
 * @param {number|null|undefined} stageMaod
 * @param {string} stationId
 * @returns {number|null}
 */
export function computeHeadwaterPercentile(stageMaod, stationId) {
  const entry = HEADWATER_WETNESS_CALIBRATION[String(stationId)];
  if (!entry) return null;
  const cal = entry.calibration;
  const knots = [
    [cal.min, 0],
    [cal.p10, 10],
    [cal.p25, 25],
    [cal.p50, 50],
    [cal.p65, 65],
    [cal.p75, 75],
    [cal.p85, 85],
    [cal.p90, 90],
    [cal.max, 100]
  ];
  return interpolateEmpiricalPercentile(stageMaod, knots);
}

/**
 * Computes the 4-year empirical soil moisture percentile (`0..100`) for UKCEH COSMOS-UK
 * sites (`NWYKE`, `SYDLG`).
 *
 * @param {number|null|undefined} vwcPct
 * @param {string} siteId
 * @returns {number|null}
 */
export function computeCosmosVwcPercentile(vwcPct, siteId) {
  const cal = COSMOS_WETNESS_CALIBRATION[String(siteId || '').toUpperCase()];
  if (!cal) return null;
  const knots = [
    [cal.min_pct, 0],
    [cal.p25_pct, 25],
    [cal.p50_pct, 50],
    [cal.p75_pct, 75],
    [cal.p90_pct, 90],
    [cal.max_pct, 100]
  ];
  return interpolateEmpiricalPercentile(vwcPct, knots);
}

/**
 * Computes the even-k / odd-k median across reporting percentiles and applies
 * `Math.round()` BEFORE band classification so displayed integer percentiles and
 * band thresholds never disagree at boundaries (e.g., `64.5 -> 65 -> WET_WINTER`).
 *
 * @param {Array<number>} percentiles
 * @returns {number|null}
 */
export function computeRoundedMedianPercentile(percentiles) {
  if (!Array.isArray(percentiles)) return null;
  const valid = percentiles
    .filter(p => typeof p === 'number' && Number.isFinite(p))
    .map(p => Math.max(0, Math.min(100, p)))
    .sort((a, b) => a - b);

  const k = valid.length;
  if (k === 0) return null;

  const mid = Math.floor(k / 2);
  const rawMedian = (k % 2 === 1)
    ? valid[mid]
    : (valid[mid - 1] + valid[mid]) / 2;

  return Math.max(0, Math.min(100, Math.round(rawMedian)));
}

/**
 * Classifies a rounded integer percentile (`0..100`) into one of the 4 canonical
 * Catchment Wetness bands, or returns `null` when unavailable.
 *
 * @param {number|null|undefined} percentile
 * @returns {object|null}
 */
export function classifyCatchmentWetnessBand(percentile) {
  if (typeof percentile !== 'number' || !Number.isFinite(percentile)) {
    return null;
  }
  const rounded = Math.max(0, Math.min(100, Math.round(percentile)));
  if (rounded < 25) return CATCHMENT_WETNESS_BANDS.DRY_LOW;
  if (rounded < 65) return CATCHMENT_WETNESS_BANDS.TYPICAL;
  if (rounded < 85) return CATCHMENT_WETNESS_BANDS.WET_WINTER;
  return CATCHMENT_WETNESS_BANDS.SATURATED;
}

/**
 * Maps observed UKCEH COSMOS-UK potential evaporation (`pe_mm`, mm/day) to a
 * plain-English drying rate label, or `null` when PE is unavailable.
 *
 * @param {number|null|undefined} peMmDay
 * @returns {string|null}
 */
export function formatCosmosDryingLabel(peMmDay) {
  if (typeof peMmDay !== 'number' || !Number.isFinite(peMmDay)) {
    return null;
  }
  if (peMmDay < 0.5) return 'Minimal drying (<0.5 mm/day)';
  if (peMmDay < 1.5) return 'Slow drying (0.5–1.4 mm/day)';
  if (peMmDay < 3.0) return 'Moderate drying (1.5–2.9 mm/day)';
  return 'Brisk drying (≥3.0 mm/day)';
}
