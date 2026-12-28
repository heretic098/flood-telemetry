/**
 * EA Tipping-Bucket Raingauge Registry, Accumulation Math, API_30 Saturation & Precursors
 */

import {
  STATION_REGISTRY,
  EA_FLOOD_AREA_CATALOG,
  sanitizeStageValue,
  extractStationStage,
  getStationReadingsFromMeasures
} from "./registry.js";

// ============================================================================
// Environment Agency Tipping-Bucket Raingauge (TBR) SSOT Registry &
// Temporal Rolling Accumulator Engine (Issues #61 & #64)
// ============================================================================

/**
 * Open Government Licence v3.0 (OGL v3.0) provenance and physical sensor metadata
 * for UK Environment Agency automated Tipping-Bucket Raingauges (TBR).
 * Enforces [RULE-PROV-01], [RULE-HUM-01], and [RULE-ENT-01].
 */
export const RAINGAUGE_PROVENANCE = Object.freeze({
  authority: 'UK Environment Agency Real-Time Flood Monitoring & Hydrology Data Explorer API',
  licence: 'Open Government Licence v3.0 (OGL v3.0)',
  licence_url: 'https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/',
  attribution: 'Contains Environment Agency information © Crown copyright and database right',
  sensor_type: 'tipping_bucket_raingauge',
  sensor_classification: 'ambient_environmental_sensor',
  is_civil_state_machine_entity: false,
  tip_resolution_mm: 0.20,
  interval_minutes: 15,
  period_seconds: 900,
  unit: 'mm',
  value_type: 'total'
});

/**
 * Dedicated Atmospheric Indigo/Violet/Orchid Color Palette (--precip-*).
 * Luminance increases monotonically on dark (#0f172a) surfaces from slate-grey
 * through indigo and lavender to vivid orchid for intense rain.
 * Orthogonal to Estuarine Deep Blue (#0284c7, reserved for Dunball low-tide discharge
 * under UI-COL-01/02) and life-safety flood alert red/amber.
 */
export const PRECIPITATION_PALETTE = Object.freeze({
  DRY: Object.freeze({ token: '--precip-0', hex: '#334155', label: 'Dry' }),
  LIGHT: Object.freeze({ token: '--precip-1', hex: '#6366f1', label: 'Light' }),
  MODERATE: Object.freeze({ token: '--precip-2', hex: '#a78bfa', label: 'Steady' }),
  HEAVY: Object.freeze({ token: '--precip-3', hex: '#f0abfc', label: 'Heavy' }),
  TORRENTIAL: Object.freeze({ token: '--precip-4', hex: '#fdf4ff', label: 'Intense' }),
  CUMULATIVE_LINE: Object.freeze({ token: '--precip-sum', hex: '#e0e7ff', label: 'Cumulative Mass Curve' })
});

/**
 * WCAG 2.1 AA / Luminance-Verified Live 1 km Radar & Rain Rate Palette (--radar-0..4).
 * Indigo -> Violet -> Orchid -> White, monotonically increasing luminance on #0f172a.
 */
export const RADAR_RATE_PALETTE = Object.freeze([
  Object.freeze({ tier: 0, code: 'DRY', token: '--radar-0', hex: '#334155', label: 'Dry', range: '<0.1' }),
  Object.freeze({ tier: 1, code: 'LIGHT', token: '--radar-1', hex: '#6366f1', label: 'Light', range: '0.1–2' }),
  Object.freeze({ tier: 2, code: 'MODERATE', token: '--radar-2', hex: '#a78bfa', label: 'Steady', range: '2–5' }),
  Object.freeze({ tier: 3, code: 'HEAVY', token: '--radar-3', hex: '#f0abfc', label: 'Heavy', range: '5–10' }),
  Object.freeze({ tier: 4, code: 'TORRENTIAL', token: '--radar-4', hex: '#fdf4ff', label: 'Intense', range: '10+' })
]);

/**
 * WCAG 2.1 AA / Luminance-Verified Multi-Day Soak Palette (--soak-0..4) for 30d/90d Rainfall History.
 * Unified 5-stop atmospheric Indigo -> Violet -> Orchid -> White-Orchid ramp (#334155..#fdf4ff),
 * orthogonal to Estuarine Deep Blue (#0284c7, reserved for Dunball low-tide discharge).
 */
export const DAILY_SOAK_PALETTE = Object.freeze([
  Object.freeze({ tier: 0, code: 'DRY', token: '--soak-0', hex: '#334155', label: 'Dry', daily_range: '<1', weekly_range: '<5' }),
  Object.freeze({ tier: 1, code: 'DAMP', token: '--soak-1', hex: '#6366f1', label: 'Damp', daily_range: '1–10', weekly_range: '5–25' }),
  Object.freeze({ tier: 2, code: 'WET', token: '--soak-2', hex: '#a78bfa', label: 'Wet', daily_range: '10–20', weekly_range: '25–50' }),
  Object.freeze({ tier: 3, code: 'VERY_WET', token: '--soak-3', hex: '#f0abfc', label: 'Very wet', daily_range: '20–35', weekly_range: '50–100' }),
  Object.freeze({ tier: 4, code: 'EXTREME', token: '--soak-4', hex: '#fdf4ff', label: 'Extreme', daily_range: '35+', weekly_range: '100+' })
]);

/**
 * Classifies daily rainfall accumulation (mm/day) into 0..4 soak tiers [RULE-SSOT-01].
 * Thresholds: <1 (0), 1–<10 (1), 10–<20 (2), 20–<35 (3), >=35 (4).
 *
 * @param {number|null|undefined} dailyMm
 * @returns {0|1|2|3|4}
 */
export function classifyDailySoakTier(dailyMm) {
  if (typeof dailyMm !== 'number' || !Number.isFinite(dailyMm) || dailyMm < 1.0) return 0;
  if (dailyMm < 10.0) return 1;
  if (dailyMm < 20.0) return 2;
  if (dailyMm < 35.0) return 3;
  return 4;
}

/**
 * Classifies weekly rainfall accumulation (mm/week) into 0..4 soak tiers [RULE-SSOT-01].
 * Thresholds: <5 (0), 5–<25 (1), 25–<50 (2), 50–<100 (3), >=100 (4).
 *
 * @param {number|null|undefined} weeklyMm
 * @returns {0|1|2|3|4}
 */
export function classifyWeeklySoakTier(weeklyMm) {
  if (typeof weeklyMm !== 'number' || !Number.isFinite(weeklyMm) || weeklyMm < 5.0) return 0;
  if (weeklyMm < 25.0) return 1;
  if (weeklyMm < 50.0) return 2;
  if (weeklyMm < 100.0) return 3;
  return 4;
}

/**
 * Canonical Somerset Catchment Zones for Spatial Precipitation Aggregation.
 */
export const RAINFALL_CATCHMENT_ZONES = Object.freeze({
  tone_upland: Object.freeze({
    id: 'tone_upland',
    label: 'River Tone Headwaters (Brendon & Blackdown Hills)',
    short_label: 'Blackdowns',
    pill_label: 'Tone & Blackdowns',
    display_label: 'River Tone & Blackdowns',
    topology_badge_prefix: 'Blackdowns',
    pillar: 'upland',
    river: 'River Tone',
    downstream_station_ids: Object.freeze(['52108', '52109', '52111', '52162', '52118'])
  }),
  parrett_upland: Object.freeze({
    id: 'parrett_upland',
    label: 'Upper Parrett & Yeo Headwaters (Dorset Hills)',
    short_label: 'Dorset Hills',
    pill_label: 'Parrett & Yeo',
    display_label: 'Parrett & Yeo (Dorset Hills)',
    topology_badge_prefix: 'Dorset Hills',
    pillar: 'upland',
    river: 'River Parrett & River Yeo',
    downstream_station_ids: Object.freeze(['52116', '52119', '52120', '52233'])
  }),
  isle_upland: Object.freeze({
    id: 'isle_upland',
    label: 'Upper River Isle Headwaters (Chard & Blackdown East)',
    short_label: 'Isle Headwaters',
    pill_label: 'River Isle',
    display_label: 'River Isle Headwaters',
    topology_badge_prefix: 'Isle Headwaters',
    pillar: 'upland',
    river: 'River Isle',
    downstream_station_ids: Object.freeze(['52153'])
  }),
  moors_lowland: Object.freeze({
    id: 'moors_lowland',
    alias_ids: Object.freeze(['lowland_levels']),
    label: 'Central Lowland Moors & King\'s Sedgemoor Drain',
    short_label: 'Lowland Moors & KSD',
    pill_label: 'Moors & Sowy/KSD',
    display_label: 'Lowland Moors & Sowy / KSD',
    topology_badge_prefix: 'Lowland Moors',
    pillar: 'lowland',
    river: 'Curry Moor, Northmoor & King\'s Sedgemoor Drain',
    downstream_station_ids: Object.freeze(['52127', '52159', '52157', 'E9531', 'E9094'])
  }),
  brue_sheppey: Object.freeze({
    id: 'brue_sheppey',
    label: 'East Somerset & Mendip Headwaters (River Brue & River Sheppey)',
    short_label: 'Brue & Sheppey',
    pill_label: 'Brue & Sheppey',
    display_label: 'River Brue & Sheppey',
    topology_badge_prefix: 'Brue & Sheppey',
    pillar: 'upland',
    river: 'River Brue, River Sheppey & North Drain',
    downstream_station_ids: Object.freeze(['52208', '52211', '52207', '52206', '52226', 'E4660', '52212', '52213'])
  }),
  axe_cheddar: Object.freeze({
    id: 'axe_cheddar',
    label: 'Mendip West & Axe Valley (Somerset River Axe & Cheddar Yeo)',
    short_label: 'Axe & Cheddar',
    pill_label: 'Axe & Cheddar',
    display_label: 'Somerset River Axe & Cheddar Yeo',
    topology_badge_prefix: 'Axe & Cheddar',
    pillar: 'upland',
    river: 'River Axe & Cheddar Yeo',
    downstream_station_ids: Object.freeze(['52205', '52229', '51130'])
  })
});

/**
 * Canonical 2×2 / page display order for Somerset radar catchment zones [RULE-SSOT-01]:
 * Matches geographic Somerset layout & Main Overview moor progression:
 *   Top-Left: tone_upland (NW) | Top-Right: moors_lowland (N/Central lowlands)
 *   Bottom-Left: isle_upland (SW) | Bottom-Right: parrett_upland (SE)
 */
export const RAINFALL_ZONE_DISPLAY_ORDER = Object.freeze([
  'tone_upland',
  'moors_lowland',
  'isle_upland',
  'parrett_upland'
]);

/**
 * Display order for EA tipping-bucket raingauge inspector zones (4 Somerset zones + Brue & Sheppey) [RULE-SSOT-01].
 */
export const RAINFALL_GAUGE_ZONE_DISPLAY_ORDER = Object.freeze([
  'tone_upland',
  'moors_lowland',
  'isle_upland',
  'parrett_upland',
  'brue_sheppey',
  'axe_cheddar'
]);

/**
 * Canonical display order for individual EA raingauges within each zone [RULE-SSOT-01]
 * (explicit array because JS Object.keys() re-sorts numeric string keys before 'E14620').
 * Lowland Moors follows Curry Moor (52147) -> Northmoor (52105) -> KSD (52227) -> Upper KSD (52102).
 */
export const RAINGAUGE_STATION_DISPLAY_ORDER = Object.freeze([
  '52100', '45168', '52101', '45232', 'E14620', '51126',
  '52147', '52105', '52227', '52102',
  '52129',
  '52148', '52103', '52149',
  '52210', '52222', '52224', '53114', '53115',
  '52201', '52225'
]);

function createRaingaugeStationEntry(def) {
  const stationUrl = `https://environment.data.gov.uk/flood-monitoring/id/stations/${def.id}`;
  const measureUrl = `https://environment.data.gov.uk/flood-monitoring/id/measures/${def.measure_id}`;
  return Object.freeze({
    id: def.id,
    notation: def.id,
    wiski_id: def.wiski_id,
    name: def.name,
    ea_label: def.ea_label,
    measure_id: def.measure_id,
    catchment: def.catchment,
    catchment_tags: Object.freeze(def.catchment_tags),
    pillar: def.pillar,
    sub_catchment: def.sub_catchment,
    correlated_river_station_id: def.correlated_river_station_id,
    grid_reference: def.grid_reference,
    lat: def.lat,
    long: def.long,
    easting: def.easting,
    northing: def.northing,
    coordinates: Object.freeze({
      lat: def.lat,
      long: def.long,
      easting: def.easting,
      northing: def.northing,
      grid_reference: def.grid_reference
    }),
    // EA Flood Monitoring & Hydrology APIs do not publish surveyed collector mAOD elevations
    // for TBR stations; kept explicitly null per [RULE-THRESH-01] & [RULE-HUM-01].
    elevation_mAOD: null,
    survey_status: 'UNSURVEYED',
    tip_resolution_mm: 0.20,
    interval_minutes: 15,
    period_seconds: 900,
    unit: 'mm',
    sensor_type: 'tipping_bucket_raingauge',
    sensor_classification: 'ambient_environmental_sensor',
    is_civil_asset: false,
    provenance: Object.freeze({
      authority: RAINGAUGE_PROVENANCE.authority,
      licence: RAINGAUGE_PROVENANCE.licence,
      licence_url: RAINGAUGE_PROVENANCE.licence_url,
      attribution: RAINGAUGE_PROVENANCE.attribution,
      station_url: stationUrl,
      measure_url: measureUrl
    })
  });
}

/**
 * Single Source of Truth (SSOT) Registry for Somerset Environment Agency
 * Automated Tipping-Bucket Raingauges (TBR) ([RULE-SSOT-01]).
 *
 * All 14 stations are verified active 15-minute TBR outstations from the
 * UK Environment Agency Flood Monitoring & Hydrology Data Explorer APIs (OGL v3.0).
 * Raingauges are ambient environmental sensors outside the civil asset state machine ([RULE-ENT-01]).
 */
export const RAINGAUGE_REGISTRY = Object.freeze({
  '52100': createRaingaugeStationEntry({
    id: '52100',
    wiski_id: '402074',
    name: 'Maundown (Clatworthy / Brendon Hills)',
    ea_label: 'Maundown',
    measure_id: '52100-rainfall-tipping_bucket_raingauge-t-15_min-mm',
    catchment: 'tone_upland',
    catchment_tags: ['tone_upland', 'brendon_hills'],
    pillar: 'upland',
    sub_catchment: 'River Tone Headwaters (Brendon Hills)',
    correlated_river_station_id: '52108',
    grid_reference: 'ST064291',
    lat: 51.054044,
    long: -3.336105,
    easting: 306450,
    northing: 129150
  }),
  '45168': createRaingaugeStationEntry({
    id: '45168',
    wiski_id: '358163',
    name: 'Hockworthy (Upper Tone West)',
    ea_label: 'Hockworthy',
    measure_id: '45168-rainfall-tipping_bucket_raingauge-t-15_min-mm',
    catchment: 'tone_upland',
    catchment_tags: ['tone_upland', 'upper_tone'],
    pillar: 'upland',
    sub_catchment: 'Upper River Tone (Greenham Reach)',
    correlated_river_station_id: '52108',
    grid_reference: 'ST029202',
    lat: 50.973456,
    long: -3.383642,
    easting: 302950,
    northing: 120250
  }),
  '52101': createRaingaugeStationEntry({
    id: '52101',
    wiski_id: '402746',
    name: 'Fulwood (Blagdon Hill / Blackdown Hills)',
    ea_label: 'Fulwood',
    measure_id: '52101-rainfall-tipping_bucket_raingauge-t-15_min-mm',
    catchment: 'tone_upland',
    catchment_tags: ['tone_upland', 'blackdown_hills'],
    pillar: 'upland',
    sub_catchment: 'Blackdown Hills North / Mid Tone',
    correlated_river_station_id: '52109',
    grid_reference: 'ST212197',
    lat: 50.971757,
    long: -3.122948,
    easting: 321250,
    northing: 119750
  }),
  '45232': createRaingaugeStationEntry({
    id: '45232',
    wiski_id: '352859',
    name: 'Stopgate Farm (Churchstanton / Blackdown Hills)',
    ea_label: 'Stopgate Farm',
    measure_id: '45232-rainfall-tipping_bucket_raingauge-t-15_min-mm',
    catchment: 'tone_upland',
    catchment_tags: ['tone_upland', 'blackdown_hills'],
    pillar: 'upland',
    sub_catchment: 'Blackdown Hills Plateau',
    correlated_river_station_id: '52111',
    grid_reference: 'ST232097',
    lat: 50.882121,
    long: -3.092361,
    easting: 323250,
    northing: 109750
  }),
  'E14620': createRaingaugeStationEntry({
    id: 'E14620',
    wiski_id: null,
    name: 'Kingston St Mary (Taunton Urban / Quantock South)',
    ea_label: 'Kingston St Mary',
    measure_id: 'E14620-rainfall-tipping_bucket_raingauge-t-15_min-mm',
    catchment: 'tone_upland',
    catchment_tags: ['tone_upland', 'taunton_urban'],
    pillar: 'upland',
    sub_catchment: 'Taunton Urban Drainage & Quantock South',
    correlated_river_station_id: '52111',
    grid_reference: 'ST227300',
    lat: 51.064563,
    long: -3.103786,
    easting: 322750,
    northing: 130050
  }),
  '51126': createRaingaugeStationEntry({
    id: '51126',
    wiski_id: '404517',
    name: 'Quantock Farm (Quantock Hills Ridge)',
    ea_label: 'Quantock Farm',
    measure_id: '51126-rainfall-tipping_bucket_raingauge-t-15_min-mm',
    catchment: 'tone_upland',
    catchment_tags: ['tone_upland', 'quantock_hills'],
    pillar: 'upland',
    sub_catchment: 'Quantock Hills Ridge (Orographic Proxy — Tone North / West Somerset Divide)',
    correlated_river_station_id: '52111',
    grid_reference: 'ST160368',
    lat: 51.124753,
    long: -3.200962,
    easting: 316050,
    northing: 136850
  }),
  '52148': createRaingaugeStationEntry({
    id: '52148',
    wiski_id: '398493',
    name: 'South Perrott (Crewkerne / Dorset Border)',
    ea_label: 'South Perrott',
    measure_id: '52148-rainfall-tipping_bucket_raingauge-t-15_min-mm',
    catchment: 'parrett_upland',
    catchment_tags: ['parrett_upland', 'dorset_border'],
    pillar: 'upland',
    sub_catchment: 'Upper River Parrett (Chedington & Crewkerne)',
    correlated_river_station_id: '52116',
    grid_reference: 'ST476062',
    lat: 50.853381,
    long: -2.745053,
    easting: 347650,
    northing: 106250
  }),
  '52103': createRaingaugeStationEntry({
    id: '52103',
    wiski_id: '400409',
    name: 'Sutton Bingham (Yeovil / Upper River Yeo)',
    ea_label: 'Sutton Bingham',
    measure_id: '52103-rainfall-tipping_bucket_raingauge-t-15_min-mm',
    catchment: 'parrett_upland',
    catchment_tags: ['parrett_upland', 'yeo_upland'],
    pillar: 'upland',
    sub_catchment: 'Upper River Yeo (Yeovil Headwaters)',
    correlated_river_station_id: '52120',
    grid_reference: 'ST556116',
    lat: 50.902608,
    long: -2.632068,
    easting: 355650,
    northing: 111650
  }),
  '52149': createRaingaugeStationEntry({
    id: '52149',
    wiski_id: '400022',
    name: 'Sherborne (Upper River Yeo East)',
    ea_label: 'Sherborne',
    measure_id: '52149-rainfall-tipping_bucket_raingauge-t-15_min-mm',
    catchment: 'parrett_upland',
    catchment_tags: ['parrett_upland', 'yeo_upland'],
    pillar: 'upland',
    sub_catchment: 'Eastern Upper River Yeo (Sherborne & River Wriggle)',
    correlated_river_station_id: '52120',
    grid_reference: 'ST630154',
    lat: 50.937299,
    long: -2.527224,
    easting: 363050,
    northing: 115450
  }),
  '52129': createRaingaugeStationEntry({
    id: '52129',
    wiski_id: '399184',
    name: 'Chard Snowdon Hill (Upper River Isle)',
    ea_label: 'Chards Snowdon Hill',
    measure_id: '52129-rainfall-tipping_bucket_raingauge-t-15_min-mm',
    catchment: 'isle_upland',
    catchment_tags: ['isle_upland', 'chard_headwaters'],
    pillar: 'upland',
    sub_catchment: 'Upper River Isle (Chard Headwaters)',
    correlated_river_station_id: '52153',
    grid_reference: 'ST310089',
    lat: 50.875913,
    long: -2.981351,
    easting: 331050,
    northing: 108950
  }),
  '52147': createRaingaugeStationEntry({
    id: '52147',
    wiski_id: '401445',
    name: 'West Sedgemoor (Curry Moor & Stathe)',
    ea_label: 'West Sedgemoor',
    measure_id: '52147-rainfall-tipping_bucket_raingauge-t-15_min-mm',
    catchment: 'moors_lowland',
    catchment_tags: ['moors_lowland', 'lowland_levels', 'curry_moor'],
    pillar: 'lowland',
    sub_catchment: 'Curry Moor, Stanmoor & West Sedgemoor Basin',
    correlated_river_station_id: '52127',
    grid_reference: 'ST375286',
    lat: 51.053779,
    long: -2.892367,
    easting: 337550,
    northing: 128650
  }),
  '52105': createRaingaugeStationEntry({
    id: '52105',
    wiski_id: '403538',
    name: 'Rivers House (Bridgwater / Northmoor & Lower KSD)',
    ea_label: 'Rivers House',
    measure_id: '52105-rainfall-tipping_bucket_raingauge-t-15_min-mm',
    catchment: 'moors_lowland',
    catchment_tags: ['moors_lowland', 'lowland_levels', 'northmoor', 'ksd_lowland'],
    pillar: 'lowland',
    sub_catchment: 'Northmoor, Westonzoyland & Lower Parrett',
    correlated_river_station_id: '52159',
    grid_reference: 'ST301377',
    lat: 51.134741,
    long: -2.999693,
    easting: 330150,
    northing: 137750
  }),
  '52227': createRaingaugeStationEntry({
    id: '52227',
    wiski_id: '405278',
    name: 'Gold Corner (King\'s Sedgemoor Drain / Polden)',
    ea_label: 'Gold Corner',
    measure_id: '52227-rainfall-tipping_bucket_raingauge-t-15_min-mm',
    catchment: 'moors_lowland',
    catchment_tags: ['moors_lowland', 'lowland_levels', 'ksd_polden', 'brue_sheppey'],
    pillar: 'lowland',
    sub_catchment: 'King\'s Sedgemoor Drain & Polden Ridge',
    correlated_river_station_id: 'E9094',
    grid_reference: 'ST367430',
    lat: 51.183161,
    long: -2.90631,
    easting: 336750,
    northing: 143050
  }),
  '52102': createRaingaugeStationEntry({
    id: '52102',
    wiski_id: '403910',
    name: 'Somerton (River Cary / Upper KSD Feeder)',
    ea_label: 'Somerton',
    measure_id: '52102-rainfall-tipping_bucket_raingauge-t-15_min-mm',
    catchment: 'moors_lowland',
    catchment_tags: ['moors_lowland', 'lowland_levels', 'cary_ksd_feeder'],
    pillar: 'lowland',
    sub_catchment: 'River Cary & Upper King\'s Sedgemoor Drain',
    correlated_river_station_id: 'E9531',
    grid_reference: 'ST484297',
    lat: 51.064754,
    long: -2.737025,
    easting: 348450,
    northing: 129750
  }),
  '52210': createRaingaugeStationEntry({
    id: '52210',
    wiski_id: null,
    name: 'Bruton (Upper River Brue)',
    ea_label: 'Bruton',
    measure_id: '52210-rainfall-tipping_bucket_raingauge-t-15_min-mm',
    catchment: 'brue_sheppey',
    catchment_tags: ['brue_sheppey', 'upper_brue'],
    pillar: 'upland',
    sub_catchment: 'Upper River Brue (Bruton Dam Headwaters)',
    correlated_river_station_id: '52208',
    grid_reference: 'ST696353',
    lat: 51.116629,
    long: -2.434978,
    easting: 369650,
    northing: 135350
  }),
  '52222': createRaingaugeStationEntry({
    id: '52222',
    wiski_id: null,
    name: 'East Brue (Witham / Brewham Headwaters)',
    ea_label: 'East Brue',
    measure_id: '52222-rainfall-tipping_bucket_raingauge-t-15_min-mm',
    catchment: 'brue_sheppey',
    catchment_tags: ['brue_sheppey', 'upper_brue'],
    pillar: 'upland',
    sub_catchment: 'Eastern River Brue Headwaters',
    correlated_river_station_id: '52208',
    grid_reference: 'ST726372',
    lat: 51.133865,
    long: -2.392264,
    easting: 372650,
    northing: 137250
  }),
  '52224': createRaingaugeStationEntry({
    id: '52224',
    wiski_id: null,
    name: 'Mid Brue / Sheppey (Evercreech / Pilton)',
    ea_label: 'Mid Brue / Sheppey',
    measure_id: '52224-rainfall-tipping_bucket_raingauge-t-15_min-mm',
    catchment: 'brue_sheppey',
    catchment_tags: ['brue_sheppey', 'mid_brue'],
    pillar: 'upland',
    sub_catchment: 'Mid River Brue & Whitelake Corridor',
    correlated_river_station_id: '52207',
    grid_reference: 'ST645417',
    lat: 51.173881,
    long: -2.508469,
    easting: 364550,
    northing: 141750
  }),
  '53114': createRaingaugeStationEntry({
    id: '53114',
    wiski_id: null,
    name: 'Upper Sheppey (Mendip South)',
    ea_label: 'Upper Sheppey',
    measure_id: '53114-rainfall-tipping_bucket_raingauge-t-15_min-mm',
    catchment: 'brue_sheppey',
    catchment_tags: ['brue_sheppey', 'upper_sheppey'],
    pillar: 'upland',
    sub_catchment: 'Upper River Sheppey (Mendip Ridge)',
    correlated_river_station_id: '52226',
    grid_reference: 'ST661480',
    lat: 51.230626,
    long: -2.486179,
    easting: 366150,
    northing: 148050
  }),
  '53115': createRaingaugeStationEntry({
    id: '53115',
    wiski_id: null,
    name: 'East Mendip / Sheppey (Doulting)',
    ea_label: 'East Mendip / Sheppey',
    measure_id: '53115-rainfall-tipping_bucket_raingauge-t-15_min-mm',
    catchment: 'brue_sheppey',
    catchment_tags: ['brue_sheppey', 'upper_sheppey'],
    pillar: 'upland',
    sub_catchment: 'East Mendip & River Sheppey Headwaters',
    correlated_river_station_id: 'E4660',
    grid_reference: 'ST686457',
    lat: 51.210088,
    long: -2.450174,
    easting: 368650,
    northing: 145750
  }),
  '52201': createRaingaugeStationEntry({
    id: '52201',
    wiski_id: '407214',
    name: 'Priddy Chancellors Farm (Central Mendip)',
    ea_label: 'Priddy',
    measure_id: '52201-rainfall-tipping_bucket_raingauge-t-15_min-mm',
    catchment: 'axe_cheddar',
    catchment_tags: ['axe_cheddar', 'upper_axe_cheddar'],
    pillar: 'upland',
    sub_catchment: 'Central Mendip Plateau (Wookey & Cheddar Headwaters)',
    correlated_river_station_id: '52205',
    grid_reference: 'ST524525',
    lat: 51.270106,
    long: -2.682976,
    easting: 352450,
    northing: 152550
  }),
  '52225': createRaingaugeStationEntry({
    id: '52225',
    wiski_id: '407632',
    name: 'Clewer (Lower Axe & Wedmore Moors)',
    ea_label: 'Clewer',
    measure_id: '52225-rainfall-tipping_bucket_raingauge-t-15_min-mm',
    catchment: 'axe_cheddar',
    catchment_tags: ['axe_cheddar', 'lower_axe'],
    pillar: 'lowland',
    sub_catchment: 'Lower River Axe & Wedmore Moors',
    correlated_river_station_id: '51130',
    grid_reference: 'ST438515',
    lat: 51.260331,
    long: -2.806081,
    easting: 343850,
    northing: 151550
  })
});

/**
 * Plausibility bounds for a single 15-minute TBR interval reading (mm).
 * Rejects negative fault sentinels (e.g. -99) and electrical spikes (> 100.0 mm / 15 min).
 */
export const RAINFALL_INTERVAL_BOUNDS_MM = Object.freeze({
  min_mm: 0.0,
  max_mm: 100.0
});

/**
 * Ambient air temperature threshold (°C) at or below which unheated TBR collector
 * funnels risk snow-capping / frozen blockages ("snow blindness").
 */
export const FREEZING_RISK_TEMP_C = 1.0;

/**
 * Default maximum expected transmission age (minutes) before a TBR outstation
 * is tagged with STALE_BATCH.
 */
export const DEFAULT_RAINGAUGE_STALE_MINUTES = 180;
export const DEFAULT_RADAR_STALE_MINUTES = 45;

/**
 * Canonical period and adaptive hyetograph bucketing configurations for `/api/rainfall`.
 * Enforces [RULE-SSOT-01] across backend aggregation, API contracts, and frontend hyetographs.
 */
export const RAINFALL_PERIOD_CONFIG = Object.freeze({
  '24h': Object.freeze({
    period: '24h',
    window_hours: 24,
    lookback_hours: 50,
    bucket_minutes: 15,
    bucket_label: '15m',
    expected_bars: 96,
    label: '24h'
  }),
  '72h': Object.freeze({
    period: '72h',
    window_hours: 72,
    lookback_hours: 74,
    bucket_minutes: 60,
    bucket_label: '1h',
    expected_bars: 72,
    label: '72h'
  }),
  '7d': Object.freeze({
    period: '7d',
    window_hours: 168,
    lookback_hours: 170,
    bucket_minutes: 180,
    bucket_label: '3h',
    expected_bars: 56,
    label: '7d'
  }),
  '30d': Object.freeze({
    period: '30d',
    window_hours: 720,
    lookback_hours: 722,
    bucket_minutes: 1440,
    bucket_label: 'day',
    expected_bars: 30,
    label: '30d'
  }),
  '90d': Object.freeze({
    period: '90d',
    window_hours: 2160,
    lookback_hours: 2162,
    bucket_minutes: 10080,
    bucket_label: 'week',
    expected_bars: 13,
    label: '90d'
  })
});

/**
 * Normalizes a requested rainfall period string to a canonical key ('24h' | '7d' | '30d').
 * Unknown or empty values safely default to '24h'.
 *
 * @param {any} rawPeriod
 * @returns {'24h'|'7d'|'30d'}
 */
export function normalizeRainfallPeriod(rawPeriod) {
  const key = typeof rawPeriod === 'string' ? rawPeriod.trim().toLowerCase() : '24h';
  return Object.prototype.hasOwnProperty.call(RAINFALL_PERIOD_CONFIG, key) ? key : '24h';
}

/**
 * UK-frontal-calibrated 1-hour rainfall intensity classification tiers (mm/hr).
 * Preserves canonical machine codes (DRY, LIGHT, MODERATE, HEAVY, TORRENTIAL)
 * and badge classes (badge-precip-*) for API/CSS backward compatibility.
 */
export const RAINFALL_INTENSITY_TIERS = Object.freeze([
  Object.freeze({
    code: 'DRY',
    min_mm_hr: 0.0,
    max_mm_hr: 0.0,
    upper_exclusive_mm_hr: 0.1,
    label: 'Dry',
    color_token: PRECIPITATION_PALETTE.DRY.token,
    color_hex: PRECIPITATION_PALETTE.DRY.hex,
    badge_class: 'badge-precip-dry'
  }),
  Object.freeze({
    code: 'LIGHT',
    min_mm_hr: 0.1,
    max_mm_hr: 1.9,
    upper_exclusive_mm_hr: 2.0,
    label: 'Light',
    color_token: PRECIPITATION_PALETTE.LIGHT.token,
    color_hex: PRECIPITATION_PALETTE.LIGHT.hex,
    badge_class: 'badge-precip-light'
  }),
  Object.freeze({
    code: 'MODERATE',
    min_mm_hr: 2.0,
    max_mm_hr: 4.9,
    upper_exclusive_mm_hr: 5.0,
    label: 'Steady',
    color_token: PRECIPITATION_PALETTE.MODERATE.token,
    color_hex: PRECIPITATION_PALETTE.MODERATE.hex,
    badge_class: 'badge-precip-moderate'
  }),
  Object.freeze({
    code: 'HEAVY',
    min_mm_hr: 5.0,
    max_mm_hr: 9.9,
    upper_exclusive_mm_hr: 10.0,
    label: 'Heavy',
    color_token: PRECIPITATION_PALETTE.HEAVY.token,
    color_hex: PRECIPITATION_PALETTE.HEAVY.hex,
    badge_class: 'badge-precip-heavy'
  }),
  Object.freeze({
    code: 'TORRENTIAL',
    min_mm_hr: 10.0,
    max_mm_hr: Infinity,
    upper_exclusive_mm_hr: Infinity,
    label: 'Intense',
    color_token: PRECIPITATION_PALETTE.TORRENTIAL.token,
    color_hex: PRECIPITATION_PALETTE.TORRENTIAL.hex,
    badge_class: 'badge-precip-torrential'
  })
]);

/**
 * Sanitizes a single 15-minute rainfall reading value (mm).
 * Strictly rejects null, undefined, booleans, empty strings, NaN, Infinity,
 * negative values, and implausible spikes (> 100.0 mm per 15-minute interval).
 *
 * @param {any} val
 * @returns {number|null}
 */
export function sanitizeRainfallReadingValue(val) {
  if (val === null || val === undefined) return null;
  if (typeof val !== 'number' && typeof val !== 'string') return null;
  if (typeof val === 'string' && val.trim() === '') return null;

  const num = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(num) || Number.isNaN(num)) return null;
  if (num < RAINFALL_INTERVAL_BOUNDS_MM.min_mm || num > RAINFALL_INTERVAL_BOUNDS_MM.max_mm) {
    return null;
  }
  return num;
}

/**
 * Classifies a 1-hour rainfall accumulation / intensity rate (mm/hr) into
 * standardized plain-English categories: DRY, LIGHT, MODERATE, HEAVY, TORRENTIAL.
 *
 * @param {number|null|undefined} rateMmPerHour
 * @returns {{ code: string, category: string, label: string, rate_label: string, rate_mm_per_hr: number, color_token: string, color_hex: string, badge_class: string }}
 */
export function classifyRainfallIntensity(rateMmPerHour) {
  const cleanRate = (typeof rateMmPerHour === 'number' && Number.isFinite(rateMmPerHour) && rateMmPerHour >= 0)
    ? Number(rateMmPerHour.toFixed(2))
    : 0.0;

  let matchedTier = RAINFALL_INTENSITY_TIERS[0];
  for (let i = RAINFALL_INTENSITY_TIERS.length - 1; i >= 0; i--) {
    const tier = RAINFALL_INTENSITY_TIERS[i];
    if (cleanRate >= tier.min_mm_hr) {
      matchedTier = tier;
      break;
    }
  }

  const displayRate = matchedTier.code === 'DRY'
    ? '0.0'
    : (Number(cleanRate.toFixed(1)) >= matchedTier.upper_exclusive_mm_hr
      ? (Math.floor(cleanRate * 10) / 10).toFixed(1)
      : cleanRate.toFixed(1));

  return {
    code: matchedTier.code,
    category: matchedTier.code,
    label: matchedTier.label,
    rate_label: `${matchedTier.label} (${displayRate} mm/h)`,
    rate_mm_per_hr: cleanRate,
    color_token: matchedTier.color_token,
    color_hex: matchedTier.color_hex,
    badge_class: matchedTier.badge_class
  };
}

function parseNormalizedRainfallReadings(readings) {
  if (!Array.isArray(readings) || readings.length === 0) {
    return { validReadings: [], rejectedCount: 0 };
  }

  const byEpoch = new Map();
  let rejectedCount = 0;

  for (let i = 0; i < readings.length; i++) {
    const item = readings[i];
    if (!item || typeof item !== 'object') {
      rejectedCount++;
      continue;
    }

    const rawDate = item.dateTime ?? item.date_time ?? item.timestamp ?? item.date ?? null;
    if (typeof rawDate !== 'string' || rawDate.trim() === '') {
      rejectedCount++;
      continue;
    }

    const epochMs = Date.parse(rawDate);
    if (!Number.isFinite(epochMs) || Number.isNaN(epochMs)) {
      rejectedCount++;
      continue;
    }

    const rawVal = item.rainfall_mm !== undefined ? item.rainfall_mm : item.value;
    const cleanMm = sanitizeRainfallReadingValue(rawVal);
    if (cleanMm === null) {
      rejectedCount++;
      continue;
    }

    if (!byEpoch.has(epochMs)) {
      byEpoch.set(epochMs, {
        epochMs,
        timestamp: new Date(epochMs).toISOString(),
        rawTimestamp: rawDate,
        rainfall_mm: cleanMm
      });
    }
  }

  const validReadings = Array.from(byEpoch.values()).sort((a, b) => a.epochMs - b.epochMs);
  return { validReadings, rejectedCount };
}

function resolveReferenceEpochMs(validReadings, options = {}) {
  const explicitRef = options.nowMs ?? options.referenceTime ?? null;
  if (explicitRef !== null && explicitRef !== undefined) {
    const parsed = typeof explicitRef === 'number' ? explicitRef : Date.parse(String(explicitRef));
    if (Number.isFinite(parsed) && !Number.isNaN(parsed)) {
      return parsed;
    }
  }
  if (validReadings.length > 0) {
    return validReadings[validReadings.length - 1].epochMs;
  }
  return Date.now();
}

/**
 * Builds a chronological (ascending) 24-hour 15-minute quantized rainfall series
 * with monotonically rising cumulative mass totals (`cumulative_mm`) for SVG hyetographs.
 *
 * @param {Array<object>} readings
 * @param {object} [options]
 * @param {number|string|Date} [options.nowMs]
 * @param {number|string|Date} [options.referenceTime]
 * @param {number} [options.windowHours=24]
 * @param {number} [options.futureDriftToleranceMs=120000]
 * @returns {Array<{ timestamp: string, rainfall_mm: number, cumulative_mm: number }>}
 */
export function buildRainfallSeries15Min(readings, options = {}) {
  const { validReadings } = parseNormalizedRainfallReadings(readings);
  if (validReadings.length === 0) return [];

  const refMs = resolveReferenceEpochMs(validReadings, options);
  const windowHours = (typeof options.windowHours === 'number' && options.windowHours > 0)
    ? options.windowHours
    : 24;
  const windowMs = windowHours * 3600 * 1000;
  const futureDriftMs = options.futureDriftToleranceMs ?? 120 * 1000;
  const lowerBoundMs = refMs - windowMs;
  const upperBoundMs = refMs + futureDriftMs;

  const series = [];
  let runningCumulative = 0;

  for (let i = 0; i < validReadings.length; i++) {
    const r = validReadings[i];
    if (r.epochMs > lowerBoundMs && r.epochMs <= upperBoundMs) {
      runningCumulative = Number((runningCumulative + r.rainfall_mm).toFixed(2));
      series.push({
        timestamp: r.timestamp,
        rainfall_mm: Number(r.rainfall_mm.toFixed(2)),
        cumulative_mm: runningCumulative
      });
    }
  }

  return series;
}

/**
 * Computes rolling temporal precipitation accumulations (1h, 6h, 24h, 48h in mm),
 * 1-hour intensity classification, quantized 24h hyetograph series, and sensor anomaly
 * flags (`FREEZING_RISK`, `STALE_BATCH`).
 *
 * Strictly enforces [RULE-CALC-01] (zero volumetric runoff or discharge speculation)
 * and interval monotonicity (0 <= R_1h <= R_6h <= R_24h <= R_48h).
 *
 * @param {Array<object>|null|undefined} readings
 * @param {object} [options]
 * @param {number|string|Date} [options.nowMs] - Reference epoch ms or ISO timestamp
 * @param {number|string|Date} [options.referenceTime] - Alias for nowMs
 * @param {number|null} [options.ambientTempC] - Optional ambient air temperature (°C) for FREEZING_RISK
 * @param {number} [options.maxStaleMinutes=180] - Staleness threshold in minutes for STALE_BATCH
 * @param {number} [options.futureDriftToleranceMs=120000] - Forward RTC drift tolerance (ms)
 * @returns {object}
 */
export function computeRainfallAccumulators(readings, options = {}) {
  const periodKey = normalizeRainfallPeriod(options.period);
  const periodCfg = RAINFALL_PERIOD_CONFIG[periodKey];
  const { validReadings, rejectedCount } = parseNormalizedRainfallReadings(readings);
  const maxStaleMinutes = (typeof options.maxStaleMinutes === 'number' && options.maxStaleMinutes > 0)
    ? options.maxStaleMinutes
    : (typeof options.maxAgeHours === 'number' && options.maxAgeHours > 0
      ? options.maxAgeHours * 60
      : DEFAULT_RAINGAUGE_STALE_MINUTES);

  const rawTemp = options.ambientTempC ?? options.temperatureC ?? options.ambient_temp_c ?? null;
  const ambientTempC = (typeof rawTemp === 'number' && Number.isFinite(rawTemp)) ? rawTemp : null;
  const freezingRisk = ambientTempC !== null && ambientTempC <= FREEZING_RISK_TEMP_C;

  if (validReadings.length === 0) {
    const dryIntensity = classifyRainfallIntensity(0);
    const anomalyFlags = ['STALE_BATCH'];
    if (freezingRisk) anomalyFlags.push('FREEZING_RISK');

    return {
      period: periodKey,
      bucket_minutes: periodCfg.bucket_minutes,
      bucket_label: periodCfg.bucket_label,
      period_total_mm: 0.0,
      last_1h_mm: 0.0,
      last_6h_mm: 0.0,
      last_24h_mm: 0.0,
      last_48h_mm: 0.0,
      r_1h_mm: 0.0,
      r_6h_mm: 0.0,
      r_24h_mm: 0.0,
      r_48h_mm: 0.0,
      rate_mm_per_hr: 0.0,
      intensity_category: dryIntensity.code,
      rate_category: dryIntensity.code,
      rate_label: dryIntensity.rate_label,
      intensity: dryIntensity,
      is_stale: true,
      freezing_risk: freezingRisk,
      ambient_temp_c: ambientTempC,
      age_minutes: null,
      latest_timestamp: null,
      anomaly_flags: anomalyFlags,
      valid_reading_count: 0,
      rejected_reading_count: rejectedCount,
      series_15min: [],
      series: []
    };
  }

  const refMs = resolveReferenceEpochMs(validReadings, options);
  const futureDriftMs = options.futureDriftToleranceMs ?? 120 * 1000;
  const upperBoundMs = refMs + futureDriftMs;

  const cut1h = refMs - 1 * 3600 * 1000;
  const cut6h = refMs - 6 * 3600 * 1000;
  const cut24h = refMs - 24 * 3600 * 1000;
  const cut48h = refMs - 48 * 3600 * 1000;
  const cutPeriod = refMs - periodCfg.window_hours * 3600 * 1000;
  const bucketMs = periodCfg.bucket_minutes * 60 * 1000;

  let sum1h = 0;
  let sum6h = 0;
  let sum24h = 0;
  let sum48h = 0;
  let sumPeriod = 0;
  const series15Min = [];
  const periodBuckets = periodKey === '24h' ? null : new Map();
  let latestEligibleReading = null;
  let eligibleCount = 0;
  let futureRejectedCount = 0;

  for (let i = 0; i < validReadings.length; i++) {
    const r = validReadings[i];
    if (r.epochMs > upperBoundMs) {
      futureRejectedCount++;
      continue;
    }

    eligibleCount++;
    latestEligibleReading = r;

    if (r.epochMs > cutPeriod) {
      sumPeriod += r.rainfall_mm;
      if (periodBuckets) {
        const bucketStartMs = Math.floor(r.epochMs / bucketMs) * bucketMs;
        periodBuckets.set(bucketStartMs, (periodBuckets.get(bucketStartMs) || 0) + r.rainfall_mm);
      }
    }

    if (r.epochMs > cut48h) {
      sum48h += r.rainfall_mm;
      if (r.epochMs > cut24h) {
        sum24h += r.rainfall_mm;
        series15Min.push({
          timestamp: r.timestamp,
          rainfall_mm: Number(r.rainfall_mm.toFixed(2)),
          cumulative_mm: Number(sum24h.toFixed(2))
        });
        if (r.epochMs > cut6h) {
          sum6h += r.rainfall_mm;
          if (r.epochMs > cut1h) {
            sum1h += r.rainfall_mm;
          }
        }
      }
    }
  }

  if (eligibleCount === 0 || !latestEligibleReading) {
    const dryIntensity = classifyRainfallIntensity(0);
    const anomalyFlags = ['STALE_BATCH'];
    if (freezingRisk) anomalyFlags.push('FREEZING_RISK');

    return {
      period: periodKey,
      bucket_minutes: periodCfg.bucket_minutes,
      bucket_label: periodCfg.bucket_label,
      period_total_mm: 0.0,
      last_1h_mm: 0.0,
      last_6h_mm: 0.0,
      last_24h_mm: 0.0,
      last_48h_mm: 0.0,
      r_1h_mm: 0.0,
      r_6h_mm: 0.0,
      r_24h_mm: 0.0,
      r_48h_mm: 0.0,
      rate_mm_per_hr: 0.0,
      intensity_category: dryIntensity.code,
      rate_category: dryIntensity.code,
      rate_label: dryIntensity.rate_label,
      intensity: dryIntensity,
      is_stale: true,
      freezing_risk: freezingRisk,
      ambient_temp_c: ambientTempC,
      age_minutes: null,
      latest_timestamp: null,
      anomaly_flags: anomalyFlags,
      valid_reading_count: 0,
      rejected_reading_count: rejectedCount + futureRejectedCount,
      series_15min: [],
      series: []
    };
  }

  const last1hMm = Number(sum1h.toFixed(2));
  const last6hMm = Number(Math.max(last1hMm, sum6h).toFixed(2));
  const last24hMm = Number(Math.max(last6hMm, sum24h).toFixed(2));
  const last48hMm = Number(Math.max(last24hMm, sum48h).toFixed(2));
  const periodTotalMm = periodKey === '24h'
    ? last24hMm
    : Number(Math.max(last48hMm, sumPeriod).toFixed(2));

  let adaptiveSeries = series15Min;
  if (periodBuckets) {
    const sortedKeys = Array.from(periodBuckets.keys()).sort((a, b) => a - b);
    let runningCum = 0;
    adaptiveSeries = sortedKeys.map((bucketStartMs) => {
      const mm = Number((periodBuckets.get(bucketStartMs) || 0).toFixed(2));
      runningCum = Number((runningCum + mm).toFixed(2));
      return {
        timestamp: new Date(bucketStartMs).toISOString(),
        rainfall_mm: mm,
        cumulative_mm: runningCum
      };
    });
  }

  const ageMs = Math.max(0, refMs - latestEligibleReading.epochMs);
  const ageMinutes = Math.floor(ageMs / 60000);
  const isStale = ageMinutes > maxStaleMinutes;

  const anomalyFlags = [];
  if (isStale) anomalyFlags.push('STALE_BATCH');
  if (freezingRisk) anomalyFlags.push('FREEZING_RISK');

  const intensity = classifyRainfallIntensity(last1hMm);

  return {
    period: periodKey,
    bucket_minutes: periodCfg.bucket_minutes,
    bucket_label: periodCfg.bucket_label,
    period_total_mm: periodTotalMm,
    last_1h_mm: last1hMm,
    last_6h_mm: last6hMm,
    last_24h_mm: last24hMm,
    last_48h_mm: last48hMm,
    r_1h_mm: last1hMm,
    r_6h_mm: last6hMm,
    r_24h_mm: last24hMm,
    r_48h_mm: last48hMm,
    rate_mm_per_hr: last1hMm,
    intensity_category: intensity.code,
    rate_category: intensity.code,
    rate_label: intensity.rate_label,
    intensity,
    is_stale: isStale,
    freezing_risk: freezingRisk,
    ambient_temp_c: ambientTempC,
    age_minutes: ageMinutes,
    latest_timestamp: latestEligibleReading.timestamp,
    anomaly_flags: anomalyFlags,
    valid_reading_count: eligibleCount,
    rejected_reading_count: rejectedCount + futureRejectedCount,
    series_15min: series15Min,
    series: adaptiveSeries
  };
}

/**
 * Aggregates station rainfall accumulations into sub-catchment spatial arithmetic means (mm),
 * peak station intensities, and a basin-wide status summary.
 *
 * Strictly enforces [RULE-CALC-01]: spatial aggregations are arithmetic mean precipitation
 * depths (mm) and rates (mm/hr); zero volumetric runoff (m^3) or discharge (m^3/s / cumecs)
 * conversion is performed.
 *
 * @param {Record<string, Array<object>>|Map<string, Array<object>>|null|undefined} readingsByStationOrMeasure
 * @param {object} [options]
 * @param {Record<string, object>} [options.registry=RAINGAUGE_REGISTRY]
 * @param {number|string|Date} [options.nowMs]
 * @param {number|string|Date} [options.referenceTime]
 * @param {number|null} [options.ambientTempC]
 * @param {number} [options.maxStaleMinutes=180]
 * @returns {{ catchments: Record<string, object>, stations: Array<object>, stations_by_id: Record<string, object>, rainfall_summary: object }}
 */
export function aggregateCatchmentRainfall(readingsByStationOrMeasure = {}, options = {}) {
  const periodKey = normalizeRainfallPeriod(options.period);
  const periodCfg = RAINFALL_PERIOD_CONFIG[periodKey];
  const registry = options.registry || RAINGAUGE_REGISTRY;
  const sourceMap = (readingsByStationOrMeasure instanceof Map)
    ? Object.fromEntries(readingsByStationOrMeasure.entries())
    : (readingsByStationOrMeasure && typeof readingsByStationOrMeasure === 'object' ? readingsByStationOrMeasure : {});

  const stations = [];
  const stationsById = {};

  for (const stationDef of Object.values(registry)) {
    if (!stationDef || typeof stationDef !== 'object') continue;
    const rawReadings = sourceMap[stationDef.id] ?? sourceMap[stationDef.measure_id] ?? [];
    const stationTemp = (options.stationTemperatures && typeof options.stationTemperatures === 'object')
      ? (options.stationTemperatures[stationDef.id] ?? options.stationTemperatures[stationDef.measure_id] ?? options.ambientTempC)
      : options.ambientTempC;

    const acc = computeRainfallAccumulators(rawReadings, {
      ...options,
      period: periodKey,
      ambientTempC: stationTemp
    });

    const stationRecord = {
      id: stationDef.id,
      notation: stationDef.notation || stationDef.id,
      wiski_id: stationDef.wiski_id ?? null,
      name: stationDef.name,
      ea_label: stationDef.ea_label || stationDef.name,
      measure_id: stationDef.measure_id,
      catchment: stationDef.catchment,
      catchment_tags: stationDef.catchment_tags || [stationDef.catchment],
      pillar: stationDef.pillar || (stationDef.catchment === 'moors_lowland' ? 'lowland' : 'upland'),
      sub_catchment: stationDef.sub_catchment || '',
      correlated_river_station_id: stationDef.correlated_river_station_id || null,
      elevation_mAOD: stationDef.elevation_mAOD ?? null,
      survey_status: stationDef.survey_status || 'UNSURVEYED',
      coordinates: stationDef.coordinates || {
        lat: stationDef.lat,
        long: stationDef.long,
        easting: stationDef.easting,
        northing: stationDef.northing,
        grid_reference: stationDef.grid_reference
      },
      tip_resolution_mm: stationDef.tip_resolution_mm ?? 0.20,
      provenance: stationDef.provenance || RAINGAUGE_PROVENANCE,
      last_1h_mm: acc.last_1h_mm,
      last_6h_mm: acc.last_6h_mm,
      last_24h_mm: acc.last_24h_mm,
      last_48h_mm: acc.last_48h_mm,
      period_total_mm: acc.period_total_mm,
      bucket_minutes: acc.bucket_minutes,
      bucket_label: acc.bucket_label,
      rate_mm_per_hr: acc.rate_mm_per_hr,
      rate_label: acc.rate_label,
      intensity_category: acc.intensity_category,
      rate_category: acc.rate_category,
      is_stale: acc.is_stale,
      freezing_risk: acc.freezing_risk,
      age_minutes: acc.age_minutes,
      latest_timestamp: acc.latest_timestamp,
      anomaly_flags: acc.anomaly_flags,
      valid_reading_count: acc.valid_reading_count,
      rejected_reading_count: acc.rejected_reading_count,
      series_15min: acc.series_15min,
      series: acc.series
    };

    stations.push(stationRecord);
    stationsById[stationRecord.id] = stationRecord;
  }

  const canonicalZones = ['tone_upland', 'parrett_upland', 'isle_upland', 'moors_lowland', 'brue_sheppey', 'axe_cheddar'];
  const catchments = {};

  for (const zoneId of canonicalZones) {
    const zoneMeta = RAINFALL_CATCHMENT_ZONES[zoneId] || {
      id: zoneId,
      label: zoneId,
      short_label: zoneId,
      pillar: zoneId === 'moors_lowland' ? 'lowland' : 'upland',
      river: ''
    };

    const zoneStations = stations.filter(
      s => s.catchment === zoneId || (Array.isArray(s.catchment_tags) && s.catchment_tags.includes(zoneId))
    );
    const activeStations = zoneStations.filter(s => !s.is_stale && s.valid_reading_count > 0);
    const denom = activeStations.length;

    let mean1h = 0.0;
    let mean6h = 0.0;
    let mean24h = 0.0;
    let mean48h = 0.0;
    let meanPeriod = 0.0;

    if (denom > 0) {
      const sum1h = activeStations.reduce((acc, s) => acc + s.last_1h_mm, 0);
      const sum6h = activeStations.reduce((acc, s) => acc + s.last_6h_mm, 0);
      const sum24h = activeStations.reduce((acc, s) => acc + s.last_24h_mm, 0);
      const sum48h = activeStations.reduce((acc, s) => acc + s.last_48h_mm, 0);
      const sumPeriod = activeStations.reduce((acc, s) => acc + s.period_total_mm, 0);

      mean1h = Number((sum1h / denom).toFixed(2));
      mean6h = Number(Math.max(mean1h, sum6h / denom).toFixed(2));
      mean24h = Number(Math.max(mean6h, sum24h / denom).toFixed(2));
      mean48h = Number(Math.max(mean24h, sum48h / denom).toFixed(2));
      meanPeriod = periodKey === '24h'
        ? mean24h
        : Number(Math.max(mean48h, sumPeriod / denom).toFixed(2));
    }

    let peak24hStation = activeStations[0] || null;
    let peak1hStation = activeStations[0] || null;

    for (const s of activeStations) {
      if (
        !peak24hStation ||
        s.last_24h_mm > peak24hStation.last_24h_mm ||
        (s.last_24h_mm === peak24hStation.last_24h_mm && s.last_1h_mm > peak24hStation.last_1h_mm)
      ) {
        peak24hStation = s;
      }
      if (
        !peak1hStation ||
        s.last_1h_mm > peak1hStation.last_1h_mm ||
        (s.last_1h_mm === peak1hStation.last_1h_mm && s.last_24h_mm > peak1hStation.last_24h_mm)
      ) {
        peak1hStation = s;
      }
    }

    const peak1hMm = peak1hStation ? peak1hStation.last_1h_mm : 0.0;
    const peak6hMm = activeStations.length > 0 ? Math.max(...activeStations.map(s => s.last_6h_mm)) : 0.0;
    const peak24hMm = peak24hStation ? peak24hStation.last_24h_mm : 0.0;
    const peak48hMm = activeStations.length > 0 ? Math.max(...activeStations.map(s => s.last_48h_mm)) : 0.0;
    const peakPeriodMm = activeStations.length > 0 ? Math.max(...activeStations.map(s => s.period_total_mm)) : 0.0;

    const meanIntensity = classifyRainfallIntensity(mean1h);
    const peakIntensity = classifyRainfallIntensity(peak1hMm);

    catchments[zoneId] = {
      id: zoneId,
      label: zoneMeta.label,
      short_label: zoneMeta.short_label,
      pillar: zoneMeta.pillar,
      river: zoneMeta.river,
      station_count: zoneStations.length,
      active_station_count: activeStations.length,
      mean_1h_mm: mean1h,
      mean_6h_mm: mean6h,
      mean_24h_mm: mean24h,
      mean_48h_mm: mean48h,
      period_total_mm: meanPeriod,
      peak_1h_mm: Number(peak1hMm.toFixed(2)),
      peak_6h_mm: Number(peak6hMm.toFixed(2)),
      peak_24h_mm: Number(peak24hMm.toFixed(2)),
      peak_48h_mm: Number(peak48hMm.toFixed(2)),
      peak_period_mm: Number(peakPeriodMm.toFixed(2)),
      peak_station: peak24hStation ? peak24hStation.name : null,
      peak_station_id: peak24hStation ? peak24hStation.id : null,
      peak_intensity_station: peak1hStation ? peak1hStation.name : null,
      peak_intensity_station_id: peak1hStation ? peak1hStation.id : null,
      rate_category: meanIntensity.code,
      peak_rate_category: peakIntensity.code,
      rate_label: meanIntensity.rate_label,
      has_freezing_risk: zoneStations.some(s => s.freezing_risk),
      all_stale: zoneStations.length === 0 || zoneStations.every(s => s.is_stale)
    };
  }

  // Provide non-enumerable alias `lowland_levels` -> `moors_lowland` so both
  // canonical key and alias work without duplicating entries in Object.keys/JSON.
  if (catchments.moors_lowland) {
    Object.defineProperty(catchments, 'lowland_levels', {
      value: catchments.moors_lowland,
      enumerable: false,
      configurable: true
    });
  }

  // Basin-wide summary for /api/status (Issue #65) — scoped by summaryZones (default 4 Somerset zones)
  const defaultSummaryZones = ['tone_upland', 'parrett_upland', 'isle_upland', 'moors_lowland'];
  const summaryZones = Array.isArray(options.summaryZones) && options.summaryZones.length > 0
    ? options.summaryZones
    : defaultSummaryZones;
  const summaryZoneSet = new Set(summaryZones);
  const scopedSummaryStations = stations.filter(s => summaryZoneSet.has(s.catchment));
  const activeBasinStations = scopedSummaryStations.filter(s => !s.is_stale && s.valid_reading_count > 0);
  const basinDenom = activeBasinStations.length;
  const basin1hMeanMm = basinDenom > 0
    ? Number((activeBasinStations.reduce((acc, s) => acc + s.last_1h_mm, 0) / basinDenom).toFixed(2))
    : 0.0;
  const basin6hMeanMm = basinDenom > 0
    ? Number(Math.max(basin1hMeanMm, activeBasinStations.reduce((acc, s) => acc + s.last_6h_mm, 0) / basinDenom).toFixed(2))
    : 0.0;
  const basin24hMeanMm = basinDenom > 0
    ? Number(Math.max(basin6hMeanMm, activeBasinStations.reduce((acc, s) => acc + s.last_24h_mm, 0) / basinDenom).toFixed(2))
    : 0.0;
  const basin48hMeanMm = basinDenom > 0
    ? Number(Math.max(basin24hMeanMm, activeBasinStations.reduce((acc, s) => acc + s.last_48h_mm, 0) / basinDenom).toFixed(2))
    : 0.0;
  const basinPeriodMeanMm = basinDenom > 0
    ? (periodKey === '24h'
      ? basin24hMeanMm
      : Number(Math.max(basin48hMeanMm, activeBasinStations.reduce((acc, s) => acc + s.period_total_mm, 0) / basinDenom).toFixed(2)))
    : 0.0;

  const activeUplandStations = activeBasinStations.filter(s => s.pillar === 'upland');
  let uplandPeakStation = activeUplandStations[0] || null;
  for (const s of activeUplandStations) {
    if (
      !uplandPeakStation ||
      s.last_24h_mm > uplandPeakStation.last_24h_mm ||
      (s.last_24h_mm === uplandPeakStation.last_24h_mm && s.last_1h_mm > uplandPeakStation.last_1h_mm)
    ) {
      uplandPeakStation = s;
    }
  }

  const basinIntensity = classifyRainfallIntensity(basin1hMeanMm);

  const rainfallSummary = {
    period: periodKey,
    bucket_minutes: periodCfg.bucket_minutes,
    bucket_label: periodCfg.bucket_label,
    period_total_mm: basinPeriodMeanMm,
    basin_1h_mean_mm: basin1hMeanMm,
    basin_6h_mean_mm: basin6hMeanMm,
    basin_24h_mean_mm: basin24hMeanMm,
    basin_48h_mean_mm: basin48hMeanMm,
    upland_peak_station: uplandPeakStation ? uplandPeakStation.name : null,
    upland_peak_station_id: uplandPeakStation ? uplandPeakStation.id : null,
    upland_peak_24h_mm: uplandPeakStation ? uplandPeakStation.last_24h_mm : 0.0,
    upland_peak_1h_mm: uplandPeakStation ? uplandPeakStation.last_1h_mm : 0.0,
    rate_category: basinIntensity.code
  };

  return {
    period: periodKey,
    bucket_minutes: periodCfg.bucket_minutes,
    bucket_label: periodCfg.bucket_label,
    catchments,
    stations,
    stations_by_id: stationsById,
    rainfall_summary: rainfallSummary
  };
}

/**
 * Empirically measures the out-of-sample cross-correlation lag (in hours) between
 * 15-minute rainfall accumulations (mm) and positive downstream river stage rises (m).
 *
 * Strictly complies with [RULE-HUM-01], [RULE-SUB-01], and [RULE-CALC-01]:
 * correlates observed point rainfall depth (mm) against observed positive stage change
 * (delta_h in metres) without any volumetric runoff or discharge inference.
 *
 * @param {Array<object>} rainfallReadings - 15-min rainfall readings ({ dateTime|date_time, rainfall_mm|value })
 * @param {Array<object>} stageReadings - 15-min stage readings ({ dateTime|date_time, value|stage_mAOD })
 * @param {object} [options]
 * @param {number} [options.minLagHours=0.5]
 * @param {number} [options.maxLagHours=24.0]
 * @param {number} [options.minSamplePairs=16]
 * @returns {{ peak_lag_hours: number|null, peak_correlation_r: number|null, sample_pairs: number, sufficient_data: boolean, lag_profile: Array<{ lag_hours: number, correlation_r: number, sample_pairs: number }> }}
 */
export function computeEmpiricalCatchmentLag(rainfallReadings, stageReadings, options = {}) {
  const STEP_MS = 15 * 60 * 1000;
  const minLagHours = options.minLagHours ?? 0.5;
  const maxLagHours = options.maxLagHours ?? 24.0;
  const minSamplePairs = options.minSamplePairs ?? 16;

  const { validReadings: cleanRain } = parseNormalizedRainfallReadings(rainfallReadings);
  if (!Array.isArray(stageReadings) || cleanRain.length < minSamplePairs || stageReadings.length < minSamplePairs) {
    return {
      peak_lag_hours: null,
      peak_correlation_r: null,
      sample_pairs: 0,
      sufficient_data: false,
      lag_profile: []
    };
  }

  const rainBySlot = new Map();
  for (const r of cleanRain) {
    const slot = Math.round(r.epochMs / STEP_MS) * STEP_MS;
    rainBySlot.set(slot, (rainBySlot.get(slot) || 0) + r.rainfall_mm);
  }

  const stageBySlot = new Map();
  for (const item of stageReadings) {
    if (!item || typeof item !== 'object') continue;
    const rawDate = item.dateTime ?? item.date_time ?? item.timestamp ?? item.date ?? null;
    if (typeof rawDate !== 'string') continue;
    const epochMs = Date.parse(rawDate);
    if (!Number.isFinite(epochMs)) continue;
    const rawStage = item.stage_mAOD !== undefined ? item.stage_mAOD : item.value;
    const cleanStage = sanitizeStageValue(rawStage);
    if (cleanStage === null) continue;
    const slot = Math.round(epochMs / STEP_MS) * STEP_MS;
    if (!stageBySlot.has(slot)) {
      stageBySlot.set(slot, cleanStage);
    }
  }

  // Compute positive 15-min stage rise delta_h >= 0 (in metres)
  const stageRiseBySlot = new Map();
  const sortedStageSlots = Array.from(stageBySlot.keys()).sort((a, b) => a - b);
  for (let i = 1; i < sortedStageSlots.length; i++) {
    const currSlot = sortedStageSlots[i];
    const prevSlot = sortedStageSlots[i - 1];
    if (currSlot - prevSlot === STEP_MS) {
      const deltaM = stageBySlot.get(currSlot) - stageBySlot.get(prevSlot);
      stageRiseBySlot.set(currSlot, Math.max(0, deltaM));
    }
  }

  const minSteps = Math.max(0, Math.round((minLagHours * 3600 * 1000) / STEP_MS));
  const maxSteps = Math.max(minSteps, Math.round((maxLagHours * 3600 * 1000) / STEP_MS));
  const rainSlots = Array.from(rainBySlot.keys()).sort((a, b) => a - b);

  const lagProfile = [];
  let bestLagHours = null;
  let bestR = -Infinity;
  let bestPairs = 0;

  for (let stepLag = minSteps; stepLag <= maxSteps; stepLag++) {
    const lagMs = stepLag * STEP_MS;
    const xs = [];
    const ys = [];

    for (let i = 0; i < rainSlots.length; i++) {
      const rSlot = rainSlots[i];
      const targetSlot = rSlot + lagMs;
      if (stageRiseBySlot.has(targetSlot)) {
        xs.push(rainBySlot.get(rSlot));
        ys.push(stageRiseBySlot.get(targetSlot));
      }
    }

    const n = xs.length;
    if (n < minSamplePairs) continue;

    let sumX = 0;
    let sumY = 0;
    for (let i = 0; i < n; i++) {
      sumX += xs[i];
      sumY += ys[i];
    }
    const meanX = sumX / n;
    const meanY = sumY / n;

    let cov = 0;
    let varX = 0;
    let varY = 0;
    for (let i = 0; i < n; i++) {
      const dx = xs[i] - meanX;
      const dy = ys[i] - meanY;
      cov += dx * dy;
      varX += dx * dx;
      varY += dy * dy;
    }

    if (varX <= 1e-12 || varY <= 1e-12) continue;
    const r = Number((cov / Math.sqrt(varX * varY)).toFixed(4));
    const lagHours = Number(((stepLag * 15) / 60).toFixed(2));

    lagProfile.push({
      lag_hours: lagHours,
      correlation_r: r,
      sample_pairs: n
    });

    if (r > bestR) {
      bestR = r;
      bestLagHours = lagHours;
      bestPairs = n;
    }
  }

  if (bestLagHours === null) {
    return {
      peak_lag_hours: null,
      peak_correlation_r: null,
      sample_pairs: 0,
      sufficient_data: false,
      lag_profile: []
    };
  }

  return {
    peak_lag_hours: bestLagHours,
    peak_correlation_r: bestR,
    sample_pairs: bestPairs,
    sufficient_data: true,
    lag_profile: lagProfile
  };
}

// ============================================================================
// ISSUE #95: CATCHMENT SATURATION (API_30 "CATCHMENT SPONGE" & REGIME)
// ============================================================================

const API30_DECAY_K = 0.90;
const API30_WINDOW_DAYS = 30;
const API30_WEIGHT_CAPACITY_30D = Number(
  ((1 - Math.pow(API30_DECAY_K, API30_WINDOW_DAYS)) / (1 - API30_DECAY_K)).toFixed(6)
);

/**
 * Single Source of Truth (SSOT) configuration for 30-day Antecedent Precipitation
 * Index (API_30, k=0.90) calibrated empirically across Somerset EA TBRs and UKCEH
 * COSMOS-UK soil moisture ([RULE-SSOT-01], [RULE-THRESH-01] Tier 3 Heuristic).
 */
export const API30_CONFIG = Object.freeze({
  decay_k: API30_DECAY_K,
  window_days: API30_WINDOW_DAYS,
  min_valid_slots_per_day: 48,
  cold_start_min_days: 7,
  full_window_min_days: 21,
  half_life_days: Number((Math.log(0.5) / Math.log(API30_DECAY_K)).toFixed(2)),
  weight_capacity_30d: API30_WEIGHT_CAPACITY_30D,
  regime_thresholds_mm: Object.freeze({
    dry_upper_exclusive: 25.0,
    moist_upper_exclusive: 50.0,
    saturated_upper_exclusive: 70.0
  }),
  upland_baseflow_benchmarks: Object.freeze({
    '52108': Object.freeze({
      station_id: '52108',
      name: STATION_REGISTRY['52108'].name,
      baseline_mAOD: STATION_REGISTRY['52108'].fallback_stage_mAOD
    }),
    '52116': Object.freeze({
      station_id: '52116',
      name: STATION_REGISTRY['52116'].name,
      baseline_mAOD: STATION_REGISTRY['52116'].fallback_stage_mAOD
    })
  }),
  provenance: Object.freeze({
    tier: 'TIER_3_HEURISTIC',
    licence: RAINGAUGE_PROVENANCE.licence,
    methodology: 'Exponentially decayed 30-day Antecedent Precipitation Index (API_30, k=0.90) from pure observed 24h UTC EA TBR rain, equal-weighted across 4 Somerset rainfall zones (Basin_4z).',
    is_civil_state_machine_entity: false
  })
});

/**
 * Orthogonal precipitation-palette regime metadata for 30-Day Weighted Rainfall (API_30).
 * Keeps zero semantic collision with Zone 1/2/3 river safety colours ([UI-COL-01]).
 * Purely an age-weighted EA raingauge summary (not soil moisture or evaporation).
 */
export const API30_REGIMES = Object.freeze({
  DRY: Object.freeze({
    code: 'DRY',
    label: 'Light',
    display_label: 'Light Recent Rain (<25 mm)',
    description: 'Low 30-day weighted rainfall',
    icon: '🌦️',
    color_hex: PRECIPITATION_PALETTE.DRY.hex,
    color_token: PRECIPITATION_PALETTE.DRY.token,
    badge_class: 'sponge-dry'
  }),
  MOIST: Object.freeze({
    code: 'MOIST',
    label: 'Moderate',
    display_label: 'Moderate Recent Rain (25–50 mm)',
    description: 'Elevated 30-day weighted rainfall',
    icon: '💧',
    color_hex: PRECIPITATION_PALETTE.LIGHT.hex,
    color_token: PRECIPITATION_PALETTE.LIGHT.token,
    badge_class: 'sponge-moist'
  }),
  SATURATED: Object.freeze({
    code: 'SATURATED',
    label: 'Heavy',
    display_label: 'Heavy Recent Rain (50–70 mm)',
    description: 'High 30-day weighted rainfall',
    icon: '🌧️',
    color_hex: PRECIPITATION_PALETTE.HEAVY.hex,
    color_token: PRECIPITATION_PALETTE.HEAVY.token,
    text_color_hex: '#3b0764',
    badge_class: 'sponge-saturated'
  }),
  WATERLOGGED: Object.freeze({
    code: 'WATERLOGGED',
    label: 'Sustained Wet',
    display_label: 'Sustained Heavy Rain (70+ mm)',
    description: 'Persistently heavy 30-day weighted rainfall',
    icon: '🌊',
    color_hex: PRECIPITATION_PALETTE.TORRENTIAL.hex,
    color_token: PRECIPITATION_PALETTE.TORRENTIAL.token,
    text_color_hex: '#3b0764',
    badge_class: 'sponge-waterlogged'
  }),
  COLD_START: Object.freeze({
    code: null,
    label: 'Cold start',
    display_label: 'Partial Window (Cold Start)',
    description: 'Insufficient 30-day rainfall history — paired with observed upland baseflow',
    icon: '🕒',
    color_hex: '#94a3b8',
    color_token: PRECIPITATION_PALETTE.DRY.token,
    badge_class: 'sponge-partial'
  })
});

/**
 * Classifies an API_30 value (mm) into the 4-tier catchment wetness regime
 * (<25.0 DRY, 25.0..<50.0 MOIST, 50.0..<70.0 SATURATED, >=70.0 WATERLOGGED)
 * or COLD_START when null.
 *
 * @param {number|null|undefined} api30Mm
 * @returns {object}
 */
export function classifyApi30Regime(api30Mm) {
  if (typeof api30Mm !== 'number' || !Number.isFinite(api30Mm) || api30Mm < 0) {
    return API30_REGIMES.COLD_START;
  }
  if (api30Mm < API30_CONFIG.regime_thresholds_mm.dry_upper_exclusive) {
    return API30_REGIMES.DRY;
  }
  if (api30Mm < API30_CONFIG.regime_thresholds_mm.moist_upper_exclusive) {
    return API30_REGIMES.MOIST;
  }
  if (api30Mm < API30_CONFIG.regime_thresholds_mm.saturated_upper_exclusive) {
    return API30_REGIMES.SATURATED;
  }
  return API30_REGIMES.WATERLOGGED;
}

function extractLiveUplandStageOrNull(measures, stationId) {
  const station = STATION_REGISTRY[stationId];
  if (!station || !measures || typeof measures !== 'object') return null;

  let entry = measures[station.measure_id];
  if (!entry && Array.isArray(station.alt_measure_ids)) {
    for (const altId of station.alt_measure_ids) {
      if (measures[altId] !== undefined && measures[altId] !== null) {
        entry = measures[altId];
        break;
      }
    }
  }
  if (entry === undefined || entry === null) return null;

  let hasNumeric = false;
  if (typeof entry === 'number' && Number.isFinite(entry)) {
    hasNumeric = true;
  } else if (Array.isArray(entry) && entry.length > 0) {
    const first = entry[0];
    hasNumeric = (typeof first === 'number' && Number.isFinite(first)) ||
      (first && typeof first === 'object' && typeof first.value === 'number' && Number.isFinite(first.value));
  } else if (typeof entry === 'object' && typeof entry.value === 'number' && Number.isFinite(entry.value)) {
    hasNumeric = true;
  }

  if (!hasNumeric) return null;
  return extractStationStage(measures, stationId);
}

function evaluateApi30AtAnchor(zoneDayStationTotals, canonicalZones, anchorMs, k, windowDays, weightCap) {
  const zoneResults = {};
  for (const z of canonicalZones) {
    const zoneMeta = RAINFALL_CATCHMENT_ZONES[z] || { id: z, short_label: z, label: z };
    let observedDays = 0;
    let wObs = 0;
    let apiRaw = 0;

    for (let d = 0; d < windowDays; d++) {
      const dayStr = new Date(anchorMs - d * 86400000).toISOString().slice(0, 10);
      const vals = zoneDayStationTotals[z][dayStr];
      if (!vals || vals.length === 0) continue;

      const dayMean = vals.reduce((acc, v) => acc + v, 0) / vals.length;
      const weight = Math.pow(k, d);
      observedDays++;
      wObs += weight;
      apiRaw += weight * dayMean;
    }

    const weightCoveragePct = Number(Math.min(100, (wObs / weightCap) * 100).toFixed(1));
    const isColdStart = observedDays < API30_CONFIG.cold_start_min_days;
    const isNormalized = !isColdStart && observedDays < API30_CONFIG.full_window_min_days;
    const coverageState = isColdStart ? 'COLD_START' : (isNormalized ? 'PARTIAL' : 'FULL');

    const apiRawRounded = observedDays > 0 ? Number(apiRaw.toFixed(1)) : null;
    let apiEffective = null;
    if (!isColdStart) {
      const val = isNormalized && wObs > 0 ? apiRaw * (weightCap / wObs) : apiRaw;
      apiEffective = Number(val.toFixed(1));
    }

    const regimeMeta = classifyApi30Regime(apiEffective);

    zoneResults[z] = {
      id: z,
      label: zoneMeta.short_label || zoneMeta.label || z,
      api_30_mm: apiEffective,
      api_30_raw_mm: apiRawRounded,
      regime: regimeMeta.code,
      regime_label: regimeMeta.display_label,
      observed_days: observedDays,
      weight_coverage_pct: weightCoveragePct,
      coverage_state: coverageState,
      is_cold_start: isColdStart,
      is_normalized: isNormalized
    };
  }

  const allZoneList = canonicalZones.map(z => zoneResults[z]);
  const reportingZones = allZoneList.filter(z => !z.is_cold_start && z.api_30_mm !== null);
  const zonesReporting = reportingZones.length;

  let basinApi30Mm = null;
  let basinApi30RawMm = null;
  let basinWindowDaysAvailable = 0;
  let basinWeightCoveragePct = 0;
  const basinValidDaysMean = Math.round(
    allZoneList.reduce((acc, z) => acc + z.observed_days, 0) / canonicalZones.length
  );

  if (zonesReporting > 0) {
    const sumEffective = reportingZones.reduce((acc, z) => acc + z.api_30_mm, 0);
    basinApi30Mm = Number((sumEffective / zonesReporting).toFixed(1));

    const rawVals = reportingZones.map(z => z.api_30_raw_mm).filter(v => typeof v === 'number');
    basinApi30RawMm = rawVals.length > 0
      ? Number((rawVals.reduce((acc, v) => acc + v, 0) / rawVals.length).toFixed(1))
      : null;

    basinWindowDaysAvailable = Math.min(...reportingZones.map(z => z.observed_days));
    basinWeightCoveragePct = Number(
      (reportingZones.reduce((acc, z) => acc + z.weight_coverage_pct, 0) / zonesReporting).toFixed(1)
    );
  } else {
    const rawVals = allZoneList.map(z => z.api_30_raw_mm).filter(v => typeof v === 'number');
    basinApi30RawMm = rawVals.length > 0
      ? Number((rawVals.reduce((acc, v) => acc + v, 0) / rawVals.length).toFixed(1))
      : null;
    basinWindowDaysAvailable = Math.min(
      API30_CONFIG.cold_start_min_days - 1,
      Math.max(0, ...allZoneList.map(z => z.observed_days))
    );
    basinWeightCoveragePct = Number(
      (allZoneList.reduce((acc, z) => acc + z.weight_coverage_pct, 0) / canonicalZones.length).toFixed(1)
    );
  }

  const basinIsColdStart = zonesReporting === 0 || basinWindowDaysAvailable < API30_CONFIG.cold_start_min_days;
  const basinIsNormalized = !basinIsColdStart && reportingZones.some(z => z.is_normalized);
  const basinCoverageState = basinIsColdStart
    ? 'COLD_START'
    : ((basinWindowDaysAvailable < API30_CONFIG.full_window_min_days || zonesReporting < canonicalZones.length)
      ? 'PARTIAL'
      : 'FULL');

  const basinRegimeMeta = classifyApi30Regime(basinIsColdStart ? null : basinApi30Mm);

  return {
    zoneResults,
    zonesReporting,
    basinApi30Mm: basinIsColdStart ? null : basinApi30Mm,
    basinApi30RawMm,
    basinWindowDaysAvailable,
    basinValidDaysMean,
    basinWeightCoveragePct,
    basinIsColdStart,
    basinIsNormalized,
    basinCoverageState,
    basinRegimeMeta
  };
}

/**
 * Computes 30-day Antecedent Precipitation Index (API_30, k=0.90) per canonical
 * Somerset rainfall zone and as a 4-zone equal mean (Basin_4z), plus a 30-day
 * daily rolling series aligned with `gauge_history_30d`, enforcing:
 * - [RULE-SUB-01] / [RULE-CALC-01]: Pure observed 24h UTC EA TBR mm only.
 * - Valid-day completeness gate (>= 48 of 96 15-min slots per UTC day).
 * - Cold-start (< 7 valid days): suppresses regime conclusion, pairs with 52108/52116 baseflow.
 * - Partial window (7..20 valid days): weight-normalized API_30 flagged with N/30d coverage.
 * - Sufficient window (>= 21 valid days): raw API_30 (<4% tail truncation).
 *
 * @param {Array<object>|object|null|undefined} stationDailyInput
 * @param {object} [options]
 * @param {number|string|Date} [options.nowMs]
 * @param {Record<string, object>} [options.registry=RAINGAUGE_REGISTRY]
 * @param {Record<string, any>} [options.measures]
 * @returns {object}
 */
export function computeCatchmentSaturation(stationDailyInput = [], options = {}) {
  const registry = options.registry || RAINGAUGE_REGISTRY;
  const rawRef = options.nowMs ?? options.referenceTime ?? Date.now();
  const parsedRef = typeof rawRef === 'number' ? rawRef : Date.parse(String(rawRef));
  const nowMs = (Number.isFinite(parsedRef) && !Number.isNaN(parsedRef)) ? parsedRef : Date.now();

  const k = API30_CONFIG.decay_k;
  const windowDays = API30_CONFIG.window_days;
  const minSlots = API30_CONFIG.min_valid_slots_per_day;
  const weightCap = API30_CONFIG.weight_capacity_30d;
  const canonicalZones = ['tone_upland', 'parrett_upland', 'isle_upland', 'moors_lowland'];

  const nowDate = new Date(nowMs);
  const todayUtcMs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate());
  const todayUtcStr = new Date(todayUtcMs).toISOString().slice(0, 10);

  const measureToZone = {};
  const stationToZone = {};
  for (const st of Object.values(registry || {})) {
    if (!st || typeof st !== 'object') continue;
    if (typeof st.measure_id === 'string' && typeof st.catchment === 'string') {
      measureToZone[st.measure_id] = st.catchment;
    }
    if (typeof st.id === 'string' && typeof st.catchment === 'string') {
      stationToZone[st.id] = st.catchment;
    }
  }

  // zoneDayStationTotals[zoneId][dayUtc] = [stationDayMm, ...] (only slot_count >= minSlots)
  const zoneDayStationTotals = {};
  for (const z of canonicalZones) {
    zoneDayStationTotals[z] = {};
  }

  let hasValidToday = false;

  if (Array.isArray(stationDailyInput)) {
    for (const row of stationDailyInput) {
      if (!row || typeof row !== 'object') continue;
      const dayUtc = typeof row.day_utc === 'string'
        ? row.day_utc.slice(0, 10)
        : (typeof row.date === 'string' ? row.date.slice(0, 10) : null);
      if (!dayUtc || !/^\d{4}-\d{2}-\d{2}$/.test(dayUtc)) continue;

      const slotCount = Number(row.slot_count ?? row.slots ?? 0);
      if (!Number.isFinite(slotCount) || slotCount < minSlots) continue;

      const dayMm = Number(row.day_mm ?? row.rainfall_mm ?? row.mean_mm);
      if (!Number.isFinite(dayMm) || dayMm < 0) continue;

      const zoneId = row.zone_id || row.catchment ||
        (row.measure_id ? measureToZone[row.measure_id] : null) ||
        (row.station_id ? stationToZone[row.station_id] : null);
      if (!zoneId || !zoneDayStationTotals[zoneId]) continue;

      if (!zoneDayStationTotals[zoneId][dayUtc]) {
        zoneDayStationTotals[zoneId][dayUtc] = [];
      }
      zoneDayStationTotals[zoneId][dayUtc].push(dayMm);
      if (dayUtc === todayUtcStr) {
        hasValidToday = true;
      }
    }
  } else if (stationDailyInput && typeof stationDailyInput === 'object') {
    const zoneDaily = stationDailyInput.zone_daily || stationDailyInput;
    for (const z of canonicalZones) {
      const zEntries = zoneDaily[z];
      if (!zEntries || typeof zEntries !== 'object') continue;
      for (const [dayUtc, entry] of Object.entries(zEntries)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dayUtc) || !entry || typeof entry !== 'object') continue;
        const slotCount = Number(entry.slot_count ?? (entry.is_valid === true ? minSlots : 0));
        if (!Number.isFinite(slotCount) || slotCount < minSlots) continue;
        const meanMm = Number(entry.mean_mm ?? entry.day_mm);
        if (!Number.isFinite(meanMm) || meanMm < 0) continue;
        zoneDayStationTotals[z][dayUtc] = [meanMm];
        if (dayUtc === todayUtcStr) {
          hasValidToday = true;
        }
      }
    }
  }

  // Anchor at todayUtc once >= 48 slots exist or >= 12h UTC have elapsed; otherwise anchor at yesterdayUtc
  // so healthy 30-day archives do not drop to 29/30d immediately after 00:00 UTC.
  const elapsedTodayMs = nowMs - todayUtcMs;
  const anchorDayMs = (hasValidToday || elapsedTodayMs >= 12 * 3600 * 1000)
    ? todayUtcMs
    : todayUtcMs - 86400000;

  let anchorEval = null;
  const dailySeries = [];

  for (let i = windowDays - 1; i >= 0; i--) {
    const dayMs = todayUtcMs - i * 86400000;
    const dayStr = new Date(dayMs).toISOString().slice(0, 10);

    const zoneDailyMeans = [];
    for (const z of canonicalZones) {
      const vals = zoneDayStationTotals[z][dayStr];
      if (vals && vals.length > 0) {
        zoneDailyMeans.push(vals.reduce((acc, v) => acc + v, 0) / vals.length);
      }
    }
    const basinRainMm = zoneDailyMeans.length > 0
      ? Number((zoneDailyMeans.reduce((acc, v) => acc + v, 0) / zoneDailyMeans.length).toFixed(1))
      : null;

    if (i === 0 && !hasValidToday && elapsedTodayMs < 12 * 3600 * 1000) {
      dailySeries.push({
        date: dayStr,
        basin_rain_mm: null,
        api_30_mm: null,
        regime: null,
        is_cold_start: true
      });
      continue;
    }

    const dayEval = evaluateApi30AtAnchor(zoneDayStationTotals, canonicalZones, dayMs, k, windowDays, weightCap);
    if (dayMs === anchorDayMs) {
      anchorEval = dayEval;
    }

    dailySeries.push({
      date: dayStr,
      basin_rain_mm: basinRainMm,
      api_30_mm: dayEval.basinIsColdStart ? null : dayEval.basinApi30Mm,
      regime: dayEval.basinIsColdStart ? null : dayEval.basinRegimeMeta.code,
      is_cold_start: dayEval.basinIsColdStart
    });
  }

  if (!anchorEval) {
    anchorEval = evaluateApi30AtAnchor(zoneDayStationTotals, canonicalZones, anchorDayMs, k, windowDays, weightCap);
  }

  // Pair with observed upland baseflow (52108 Greenham vs 76.14m & 52116 Chiselborough vs 20.75m)
  const bench52108 = API30_CONFIG.upland_baseflow_benchmarks['52108'];
  const bench52116 = API30_CONFIG.upland_baseflow_benchmarks['52116'];
  const stage52108 = extractLiveUplandStageOrNull(options.measures, '52108');
  const stage52116 = extractLiveUplandStageOrNull(options.measures, '52116');

  return {
    model: 'API_30',
    decay_k: k,
    aggregation: 'Basin_4z',
    tier_classification: API30_CONFIG.provenance.tier,
    api_30_mm: anchorEval.basinApi30Mm,
    api_30_raw_mm: anchorEval.basinApi30RawMm,
    regime: anchorEval.basinIsColdStart ? null : anchorEval.basinRegimeMeta.code,
    regime_label: anchorEval.basinRegimeMeta.display_label,
    regime_description: anchorEval.basinRegimeMeta.description,
    window_days_target: windowDays,
    window_days_available: anchorEval.basinWindowDaysAvailable,
    valid_days_mean: anchorEval.basinValidDaysMean,
    min_slots_per_valid_day: minSlots,
    weight_coverage_pct: anchorEval.basinWeightCoveragePct,
    coverage_state: anchorEval.basinCoverageState,
    is_cold_start: anchorEval.basinIsColdStart,
    is_normalized: anchorEval.basinIsNormalized,
    zones_reporting: anchorEval.zonesReporting,
    zones: anchorEval.zoneResults,
    daily_series: dailySeries,
    upland_baseflow_context: {
      upper_tone_52108: {
        station_id: '52108',
        name: bench52108.name,
        stage_mAOD: stage52108,
        baseline_mAOD: bench52108.baseline_mAOD,
        delta_above_baseline_m: stage52108 !== null ? Number((stage52108 - bench52108.baseline_mAOD).toFixed(2)) : null,
        is_elevated: stage52108 !== null ? stage52108 >= Number((bench52108.baseline_mAOD + 0.25).toFixed(2)) : null
      },
      upper_parrett_52116: {
        station_id: '52116',
        name: bench52116.name,
        stage_mAOD: stage52116,
        baseline_mAOD: bench52116.baseline_mAOD,
        delta_above_baseline_m: stage52116 !== null ? Number((stage52116 - bench52116.baseline_mAOD).toFixed(2)) : null,
        is_elevated: stage52116 !== null ? stage52116 >= Number((bench52116.baseline_mAOD + 0.25).toFixed(2)) : null
      }
    },
    provenance: API30_CONFIG.provenance
  };
}


/**
 * Calibrated empirical thresholds for Observable Raw Hydrograph Precursors [RULE-HUM-01].
 * UI / Timeline leading indicator only — zero cumecs [RULE-CALC-01], never a flood forecast.
 */
export const HYDROGRAPH_PRECURSOR_THRESHOLDS = Object.freeze({
  MAX_STEP_DELTA_15M_M: 0.75,
  SUB_INVERT_SUPPRESS_HOURS: 12,
  MIN_CONSECUTIVE_RISING_STEPS: 4,
  MIN_RATE_3H_MH: 0.05,
  MIN_RATE_1H_MH: 0.0,
  MIN_RISE_6H_M: 0.25,
  STATION_MIN_RISE_6H_M: Object.freeze({
    '52108': 0.15
  }),
  RAPID_SURGE_MIN_MARGIN_FRAC: 0.50,
  RAPID_SURGE_MAX_HEADROOM_M: 1.25,
  RAPID_SURGE_HIGH_MARGIN_OVERRIDE_FRAC: 0.65,
  HIGH_MARGIN_FRAC: 0.75,
  HIGH_MARGIN_MIN_RATE_1H_MH: -0.01,
  MAX_PRECURSOR_AGE_HOURS: 6
});

export const HYDROGRAPH_PRECURSOR_EXCLUDED_STATIONS = Object.freeze([
  '52163', // Dunball Tidal Outfall (tidal)
  '52124', // West Quay Bridgwater (tidal)
  '52127', // Curry Moor Polder Basin (pumped storage)
  '52159', // Northmoor Basin (pumped storage)
  '52152', // Huish Episcopi PS Longload Main Drain (pumped drain)
  '52155', // West Sedgemoor PS Drain Sump (pumped sump)
  '52234'  // Monk's Leaze Clyse Downstream Sowy (stagnant/ponded channel)
]);

const HYDROGRAPH_PRECURSOR_EXCLUDED_SET = new Set(HYDROGRAPH_PRECURSOR_EXCLUDED_STATIONS);

/**
 * Filters raw station readings for anti-glitch continuity (|Δ15m| <= 0.75m) and
 * detects sub-invert dropout intervals requiring 12h post-dropout suppression.
 *
 * @param {Array} rawReadings
 * @param {object} stationReg
 * @returns {{ cleanSeries: Array<{ ms: number, iso: string, stage: number }>, suppressedBySubInvert: boolean, rejectedGlitchCount: number }}
 */
export function cleanHydrographPrecursorSeries(rawReadings, stationReg) {
  if (!Array.isArray(rawReadings) || rawReadings.length === 0 || !stationReg) {
    return { cleanSeries: [], suppressedBySubInvert: false, rejectedGlitchCount: 0 };
  }

  const offset = typeof stationReg.datum_offset_mAOD === 'number' ? stationReg.datum_offset_mAOD : 0;
  const parsed = [];
  for (const item of rawReadings) {
    const rawVal = (typeof item === 'object' && item !== null) ? item.value : item;
    const dt = (typeof item === 'object' && item !== null) ? (item.dateTime || item.date) : null;
    if (!dt) continue;
    const ms = new Date(dt).getTime();
    if (!Number.isFinite(ms)) continue;
    const sanitized = sanitizeStageValue(rawVal);
    if (sanitized === null) continue;
    parsed.push({
      ms,
      iso: new Date(ms).toISOString(),
      stage: Number((sanitized + offset).toFixed(3))
    });
  }

  if (parsed.length === 0) {
    return { cleanSeries: [], suppressedBySubInvert: false, rejectedGlitchCount: 0 };
  }

  parsed.sort((a, b) => a.ms - b.ms);

  const fallback = (typeof stationReg.fallback_stage_mAOD === 'number' && Number.isFinite(stationReg.fallback_stage_mAOD))
    ? stationReg.fallback_stage_mAOD
    : null;
  const invertFloor = fallback !== null
    ? Number((fallback - 0.50).toFixed(3))
    : ((typeof stationReg.typical_low_mAOD === 'number' && Number.isFinite(stationReg.typical_low_mAOD))
      ? Number((stationReg.typical_low_mAOD - 0.50).toFixed(3))
      : ((typeof stationReg.baseline_invert_mAOD === 'number' && Number.isFinite(stationReg.baseline_invert_mAOD))
        ? stationReg.baseline_invert_mAOD
        : null));

  const cleanSeries = [];
  let lastSubInvertMs = null;
  let rejectedGlitchCount = 0;

  for (const pt of parsed) {
    if (invertFloor !== null && pt.stage < invertFloor) {
      lastSubInvertMs = pt.ms;
      rejectedGlitchCount++;
      continue;
    }

    if (cleanSeries.length > 0) {
      const prev = cleanSeries[cleanSeries.length - 1];
      const dtMin = (pt.ms - prev.ms) / 60000;
      if (dtMin <= 30 && Math.abs(pt.stage - prev.stage) > HYDROGRAPH_PRECURSOR_THRESHOLDS.MAX_STEP_DELTA_15M_M) {
        rejectedGlitchCount++;
        continue;
      }
    }

    cleanSeries.push(pt);
  }

  const latestMs = parsed[parsed.length - 1].ms;
  const suppressWindowMs = HYDROGRAPH_PRECURSOR_THRESHOLDS.SUB_INVERT_SUPPRESS_HOURS * 3600 * 1000;
  const suppressedBySubInvert = lastSubInvertMs !== null && (latestMs - lastSubInvertMs) <= suppressWindowMs;

  return { cleanSeries, suppressedBySubInvert, rejectedGlitchCount };
}

/**
 * Evaluates Observable Raw Hydrograph Precursors across monitored non-tidal stations.
 * Detects:
 *  - Rapid pre-alert surge: consec >= 4, rate_3h >= 0.05 m/h, rate_1h > 0, rise_6h >= 0.25m (0.15m for 52108), margin_frac >= 0.35, stage < alert
 *  - High pre-alert margin: margin_frac >= 0.75, stage < alert
 * Suppresses 15m step glitches (> 0.75m) and 12h windows following sub-invert dropouts.
 *
 * @param {object} measures - Raw measures dictionary keyed by EA measure_id or station_id
 * @param {object} [options]
 * @param {number} [options.nowMs]
 * @param {boolean} [options.ignoreStale=false]
 * @returns {Array<object>}
 */
export function evaluateHydrographPrecursors(measures, options = {}) {
  if (!measures || typeof measures !== 'object') return [];
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const ignoreStale = Boolean(options.ignoreStale);
  const precursors = [];

  for (const reg of Object.values(STATION_REGISTRY)) {
    if (!reg || reg.node_type === 'tidal_outfall' || reg.node_type === 'polder_basin') continue;
    if (HYDROGRAPH_PRECURSOR_EXCLUDED_SET.has(reg.id)) continue;
    if (typeof reg.measure_id === 'string' && reg.measure_id.includes('-tidal_level-')) continue;
    if (reg.is_relative_datum === true || reg.datum_offset_mAOD === null) continue;
    if (typeof reg.alert_level_mAOD !== 'number' || !Number.isFinite(reg.alert_level_mAOD)) continue;

    const rawReadings = getStationReadingsFromMeasures(measures, reg.id);
    if (!Array.isArray(rawReadings) || rawReadings.length === 0) continue;

    const { cleanSeries, suppressedBySubInvert } = cleanHydrographPrecursorSeries(rawReadings, reg);
    if (suppressedBySubInvert || cleanSeries.length === 0) continue;

    const latest = cleanSeries[cleanSeries.length - 1];
    const ageHours = (nowMs - latest.ms) / 3600000;
    if (!ignoreStale && ageHours > HYDROGRAPH_PRECURSOR_THRESHOLDS.MAX_PRECURSOR_AGE_HOURS) continue;

    const alert = reg.alert_level_mAOD;
    if (latest.stage >= alert) continue;

    const base = (typeof reg.fallback_stage_mAOD === 'number' && Number.isFinite(reg.fallback_stage_mAOD))
      ? reg.fallback_stage_mAOD
      : ((typeof reg.typical_low_mAOD === 'number' && Number.isFinite(reg.typical_low_mAOD))
        ? reg.typical_low_mAOD
        : reg.baseline_invert_mAOD);
    if (typeof base !== 'number' || !Number.isFinite(base)) continue;

    const span = alert - base;
    if (span <= 0.10) continue;

    const marginFrac = (latest.stage - base) / span;
    if (!Number.isFinite(marginFrac) || marginFrac < HYDROGRAPH_PRECURSOR_THRESHOLDS.RAPID_SURGE_MIN_MARGIN_FRAC) {
      continue;
    }

    // Count consecutive rising steps ending at latest
    let consec = 0;
    for (let i = cleanSeries.length - 1; i >= 1; i--) {
      const curr = cleanSeries[i];
      const prev = cleanSeries[i - 1];
      const dtMin = (curr.ms - prev.ms) / 60000;
      if (dtMin > 0 && dtMin <= 45 && curr.stage > prev.stage) {
        consec++;
      } else {
        break;
      }
    }

    const findAnchor = (targetAgoMs, minAgoMs, maxAgoMs) => {
      const targetMs = latest.ms - targetAgoMs;
      let best = null;
      let bestDist = Infinity;
      for (let i = cleanSeries.length - 2; i >= 0; i--) {
        const agoMs = latest.ms - cleanSeries[i].ms;
        if (agoMs < minAgoMs || agoMs > maxAgoMs) continue;
        const dist = Math.abs(cleanSeries[i].ms - targetMs);
        if (dist < bestDist) {
          bestDist = dist;
          best = cleanSeries[i];
        }
      }
      return best;
    };

    const p1h = findAnchor(3600000, 30 * 60000, 90 * 60000);
    const p3h = findAnchor(3 * 3600000, 2 * 3600000, 4 * 3600000);
    const p6h = findAnchor(6 * 3600000, 4.5 * 3600000, 7.5 * 3600000);

    const rate1h = p1h ? (latest.stage - p1h.stage) / ((latest.ms - p1h.ms) / 3600000) : null;
    const rate3h = p3h ? (latest.stage - p3h.stage) / ((latest.ms - p3h.ms) / 3600000) : null;
    const rise6h = p6h ? (latest.stage - p6h.stage) : null;

    const minRise6h = HYDROGRAPH_PRECURSOR_THRESHOLDS.STATION_MIN_RISE_6H_M[reg.id]
      ?? HYDROGRAPH_PRECURSOR_THRESHOLDS.MIN_RISE_6H_M;

    const headroomRaw = alert - latest.stage;
    const headroomOk = headroomRaw <= HYDROGRAPH_PRECURSOR_THRESHOLDS.RAPID_SURGE_MAX_HEADROOM_M
      || marginFrac >= HYDROGRAPH_PRECURSOR_THRESHOLDS.RAPID_SURGE_HIGH_MARGIN_OVERRIDE_FRAC;
    const isRapidSurge = (
      consec >= HYDROGRAPH_PRECURSOR_THRESHOLDS.MIN_CONSECUTIVE_RISING_STEPS
      && rate3h !== null && rate3h >= HYDROGRAPH_PRECURSOR_THRESHOLDS.MIN_RATE_3H_MH
      && rate1h !== null && rate1h > HYDROGRAPH_PRECURSOR_THRESHOLDS.MIN_RATE_1H_MH
      && rise6h !== null && rise6h >= minRise6h
      && marginFrac >= HYDROGRAPH_PRECURSOR_THRESHOLDS.RAPID_SURGE_MIN_MARGIN_FRAC
      && headroomOk
    );
    const isNotActivelyReceding = rate1h === null || rate1h > HYDROGRAPH_PRECURSOR_THRESHOLDS.HIGH_MARGIN_MIN_RATE_1H_MH;
    const isHighMargin = marginFrac >= HYDROGRAPH_PRECURSOR_THRESHOLDS.HIGH_MARGIN_FRAC && isNotActivelyReceding;

    if (!isRapidSurge && !isHighMargin) continue;

    const headroomM = Number((alert - latest.stage).toFixed(2));
    const triggerMode = isRapidSurge && isHighMargin
      ? 'RAPID_SURGE_AND_HIGH_MARGIN'
      : (isRapidSurge ? 'RAPID_PRE_ALERT_SURGE' : 'HIGH_PRE_ALERT_MARGIN');

    const rateDesc = rate3h !== null ? `+${(rate3h * 100).toFixed(1)} cm/h over 3h` : 'elevated pre-alert stage';
    const riseDesc = rise6h !== null ? `+${rise6h.toFixed(2)}m in 6h` : '';
    const detailParts = [
      `Observed stage ${latest.stage.toFixed(2)}m AOD (${headroomM.toFixed(2)}m below ${alert.toFixed(2)}m alert threshold)`,
      isRapidSurge ? `${rateDesc}${riseDesc ? ` / ${riseDesc}` : ''}` : `${Math.round(marginFrac * 100)}% of baseline-to-alert range`
    ];

    precursors.push({
      id: `precursor-${reg.id}-${latest.iso}`,
      item_kind: 'hydrograph_precursor',
      category: 'precursor',
      indicator_label: 'OBSERVED STAGE RATE',
      trigger_mode: triggerMode,
      station_id: reg.id,
      station_name: reg.name,
      river: reg.river,
      catchment: reg.catchment,
      timestamp: latest.iso,
      stage_mAOD: Number(latest.stage.toFixed(2)),
      alert_level_mAOD: alert,
      headroom_to_alert_m: headroomM,
      margin_fraction: Number(marginFrac.toFixed(3)),
      consecutive_rising_steps: consec,
      rate_1h_mh: rate1h !== null ? Number(rate1h.toFixed(3)) : null,
      rate_3h_mh: rate3h !== null ? Number(rate3h.toFixed(3)) : null,
      rise_6h_m: rise6h !== null ? Number(rise6h.toFixed(2)) : null,
      narrative: `OBSERVED STAGE RATE (not a flood forecast): ${detailParts.join('; ')}.`
    });
  }

  precursors.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  return precursors;
}
