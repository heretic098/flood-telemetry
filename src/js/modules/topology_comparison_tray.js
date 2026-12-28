/**
 * Multi-Gauge Wave-Travel Comparison Tray & Catchment Rainfall Card (Issue #109)
 *
 * Pure renderers, shared-timeline projection, fluvial peak-gap exclusions,
 * and synced crosshair/keyboard controller for `topology.html`.
 *
 * Enforces:
 * - [RULE-SSOT-01]: `STATION_REGISTRY`, `RAINFALL_CATCHMENT_ZONES`, `RAINFALL_PERIOD_CONFIG`,
 *   `DEFAULT_RADAR_STALE_MINUTES`, `TOPOLOGY_NETWORK_CONFIG.corridor_presets`.
 * - [RULE-SUB-01] / [RULE-CALC-01]: Observed peak timestamps & stage depths only; zero flow/speed
 *   estimation, zero missing-data-as-0.0mm fabrication, macro-tidal & flatline exclusions.
 * - [UI-COL-01] / [UI-COL-03] / [UI-DAT-01]: Indigo/violet precipitation tokens separated from
 *   Zone 1/2/3 river status; dynamic crest guides only on spillways (52118, 52158); flatline collapse.
 */

import {
  escapeHTML,
  escapeAttr,
  STATION_REGISTRY,
  ASSET_DEFINITIONS,
  TOPOLOGY_NETWORK_CONFIG,
  RAINFALL_CATCHMENT_ZONES,
  RAINFALL_PERIOD_CONFIG,
  DEFAULT_RADAR_STALE_MINUTES,
  RADAR_RATE_PALETTE,
  PRECIPITATION_PALETTE,
  classifyRainfallIntensity,
  normalizeRainfallPeriod,
  isTidalStationOrMeasure,
  resolveStationCatchmentId,
  getActiveCrestHeight
} from '../hydro_engine.js';
import {
  computeSparklineBounds,
  checkFlatStage,
  evaluateCrestVisuals,
  buildSvgPath
} from '../sparkline.js';

export const COMPARISON_MAX_GAUGES = 5;
export const COMPARISON_MIN_GAUGES = 2;
export const COMPARISON_STICKY_MS = 1300;
export const FLATLINE_PEAK_EXCLUSION_SPAN_M = 0.02;
const SPILLWAY_CREST_SCOPED_IDS = new Set(['52118', '52158']);

export const DEFAULT_CORRIDOR_PRESETS = Object.freeze([
  Object.freeze({
    id: 'tone_corridor',
    label: 'Tone Corridor',
    short_label: 'Tone',
    catchment: 'tone',
    stations: Object.freeze(['52108', '52109', '52111', '52162', '52118']),
    rainfall_zone: 'tone_upland'
  }),
  Object.freeze({
    id: 'parrett_corridor',
    label: 'Parrett Corridor',
    short_label: 'Parrett',
    catchment: 'parrett',
    stations: Object.freeze(['52116', '52119', '52233', '52125', '52158']),
    rainfall_zone: 'parrett_upland'
  }),
  Object.freeze({
    id: 'sowy_ksd',
    label: 'Sowy / KSD',
    short_label: 'Sowy / KSD',
    catchment: 'sowy_ksd',
    stations: Object.freeze(['52233', '52234', '52157', 'E9531', 'E9094']),
    rainfall_zone: 'moors_lowland'
  })
]);

export function getCorridorPresets() {
  const cfgPresets = TOPOLOGY_NETWORK_CONFIG?.corridor_presets;
  if (Array.isArray(cfgPresets) && cfgPresets.length > 0) {
    return cfgPresets;
  }
  return DEFAULT_CORRIDOR_PRESETS;
}

/**
 * Resolves the canonical contributing rainfall zones for a station or asset ID from SSOT.
 *
 * @param {string} nodeId
 * @returns {string[]}
 */
export function resolveDrivingRainfallZones(nodeId) {
  if (!nodeId) return [];
  const regZones = STATION_REGISTRY[nodeId]?.driving_rainfall_zones;
  if (Array.isArray(regZones) && regZones.length > 0) {
    return regZones.filter(z => Boolean(RAINFALL_CATCHMENT_ZONES[z]));
  }
  const assetZones = ASSET_DEFINITIONS[nodeId]?.driving_rainfall_zones;
  if (Array.isArray(assetZones) && assetZones.length > 0) {
    return assetZones.filter(z => Boolean(RAINFALL_CATCHMENT_ZONES[z]));
  }
  const fallbackCatch = resolveStationCatchmentId(nodeId);
  if (fallbackCatch === 'tone') return ['tone_upland'];
  if (fallbackCatch === 'parrett') return ['parrett_upland'];
  if (fallbackCatch === 'yeo_isle') return ['parrett_upland'];
  if (fallbackCatch === 'sowy_ksd' || fallbackCatch === 'estuary') return ['moors_lowland'];
  return [];
}

/**
 * Formats an epoch ms timestamp into short UK/UTC clock (`HH:MM`).
 *
 * @param {number} ms
 * @returns {string}
 */
export function formatShortClockUtc(ms) {
  if (!Number.isFinite(ms)) return '--:--';
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * Formats a full tooltip timestamp (`18 Oct 21:45 UTC`).
 *
 * @param {number} ms
 * @returns {string}
 */
export function formatFullTooltipUtc(ms) {
  if (!Number.isFinite(ms)) return 'Unknown time';
  const d = new Date(ms);
  const day = String(d.getUTCDate()).padStart(2, '0');
  const mon = d.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' });
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${day} ${mon} ${hh}:${mm} UTC`;
}

/**
 * Formats signed minute gaps cleanly (`+1h 45m`, `-30m`, `+0h 00m`).
 *
 * @param {number} deltaMs
 * @returns {string}
 */
export function formatSignedGapDuration(deltaMs) {
  if (!Number.isFinite(deltaMs)) return '--';
  const sign = deltaMs >= 0 ? '+' : '-';
  const totalMin = Math.round(Math.abs(deltaMs) / 60000);
  const hrs = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return `${sign}${hrs}h ${String(mins).padStart(2, '0')}m`;
}

/**
 * Renders `#node-catchment-rainfall-card` HTML for the inspector drawer.
 * Hidden (`''`) during `isReplay === true` or when no zone maps to the node.
 *
 * @param {object|null} node
 * @param {object|null} rainfallData
 * @param {object} [options]
 * @param {boolean} [options.isReplay=false]
 * @param {string|null} [options.activeZoneId=null]
 * @returns {string}
 */
export function renderNodeCatchmentRainfallCardHtml(node, rainfallData, options = {}) {
  if (options.isReplay || !node) return '';
  const zones = resolveDrivingRainfallZones(node.id);
  if (zones.length === 0) return '';

  const activeZoneId = (options.activeZoneId && zones.includes(options.activeZoneId))
    ? options.activeZoneId
    : zones[0];
  const zoneMeta = RAINFALL_CATCHMENT_ZONES[activeZoneId];
  const zoneTitle = zoneMeta?.display_label || zoneMeta?.label || activeZoneId;
  const catchment = rainfallData?.catchments?.[activeZoneId] || null;
  const totalCount = catchment?.station_count ?? 0;
  const activeCount = catchment?.active_station_count ?? 0;
  const isDegraded = !rainfallData || !catchment || Boolean(catchment.all_stale) || activeCount === 0;

  const radar = rainfallData?.radar || null;
  const radarAgeMin = typeof radar?.age_minutes === 'number' && Number.isFinite(radar.age_minutes)
    ? Math.round(radar.age_minutes)
    : null;
  const isRadarStale = !radar || radar.is_stale === true || (radarAgeMin !== null && radarAgeMin > DEFAULT_RADAR_STALE_MINUTES);
  const radarZone = !isRadarStale ? (radar.catchments?.[activeZoneId] || null) : null;

  let radarHtml = '';
  let radarShown = false;
  if (radarZone) {
    radarShown = true;
    const covLabel = radarZone.coverage_label || 'Dry';
    const wetPct = Math.round(Number(radarZone.wet_pct || 0));
    const peakRate = Number(radarZone.peak_rate_mm_hr || 0);
    const freshNote = radarAgeMin !== null ? `Fresh • ${radarAgeMin}m ago` : 'Fresh';
    const tierPcts = radarZone.tier_pcts || {};
    const segs = [
      { tier: 4, pct: Number(tierPcts.torrential || 0) },
      { tier: 3, pct: Number(tierPcts.heavy || 0) },
      { tier: 2, pct: Number(tierPcts.moderate || 0) },
      { tier: 1, pct: Number(tierPcts.light || 0) },
      { tier: 0, pct: Number(tierPcts.dry || 0) }
    ];
    const hasAnySeg = segs.some(s => s.pct > 0);
    const segBars = hasAnySeg
      ? segs.filter(s => s.pct > 0).map(s => `<span class="rainfall-card-radar-seg" style="width:${s.pct.toFixed(1)}%; background:${RADAR_RATE_PALETTE[s.tier].hex};"></span>`).join('')
      : `<span class="rainfall-card-radar-seg" style="width:100%; background:${RADAR_RATE_PALETTE[0].hex};"></span>`;

    radarHtml = `
      <div class="rainfall-card-radar-row">
        <span class="rainfall-card-radar-text">Live Radar: ${escapeHTML(covLabel)} (${wetPct}%) • Peak ${peakRate.toFixed(1)} mm/h</span>
        <span class="rainfall-card-radar-age">${escapeHTML(freshNote)}</span>
      </div>
      <div class="rainfall-card-radar-bar" aria-hidden="true">${segBars}</div>
    `;
  } else {
    const staleMsg = radar
      ? `Radar delayed (${radarAgeMin !== null ? `${radarAgeMin}m` : `>${DEFAULT_RADAR_STALE_MINUTES}m`} old — hidden)`
      : 'Radar unavailable (hidden)';
    radarHtml = `
      <div class="rainfall-card-radar-delayed" role="status">
        ${escapeHTML(staleMsg)}
      </div>
    `;
  }

  const fmtAvg = (val) => (!isDegraded && typeof val === 'number' && Number.isFinite(val))
    ? `${val.toFixed(1)} mm`
    : '—';

  const val1h = fmtAvg(catchment?.mean_1h_mm);
  const val6h = fmtAvg(catchment?.mean_6h_mm);
  const val24h = fmtAvg(catchment?.mean_24h_mm);
  const val48h = fmtAvg(catchment?.mean_48h_mm);

  const peakLineHtml = (!isDegraded && catchment?.peak_station)
    ? `<div class="rainfall-card-peak">Peak gauge: <strong>${escapeHTML(catchment.peak_station)}</strong> (${Number(catchment.peak_24h_mm || 0).toFixed(1)} mm / 24h)</div>`
    : (isDegraded ? `<div class="rainfall-card-unavailable">Rainfall unavailable (missing data is not shown as 0.0 mm).</div>` : '');

  const zoneSwitcherHtml = zones.length > 1
    ? `<div class="rainfall-card-zone-tabs" role="tablist" aria-label="Contributing rainfall zones">
        ${zones.map((zId) => {
          const zMeta = RAINFALL_CATCHMENT_ZONES[zId];
          const isSelected = zId === activeZoneId;
          return `<button type="button"
                          role="tab"
                          aria-selected="${isSelected ? 'true' : 'false'}"
                          class="rainfall-card-zone-tab ${isSelected ? 'active' : ''}"
                          data-rainfall-zone-id="${escapeAttr(zId)}">${escapeHTML(zMeta?.pill_label || zMeta?.short_label || zId)}</button>`;
        }).join('')}
      </div>`
    : '';

  const attributionHtml = radarShown
    ? 'EA rain gauges (OGL v3.0) • Met Office 1 km radar (CC BY-SA 4.0)'
    : 'Source: EA rain gauges (OGL v3.0)';

  const activePillClass = isDegraded ? 'is-degraded' : 'is-active';
  const activeLabel = totalCount > 0 ? `${activeCount}/${totalCount} active` : (isDegraded ? '0/0 active' : `${activeCount} active`);

  return `
    <div class="rainfall-card-inner ${isDegraded ? 'is-degraded' : ''}">
      <div class="rainfall-card-header">
        <div>
          <div class="rainfall-card-eyebrow">CONTRIBUTING CATCHMENT RAINFALL (OBSERVED)</div>
          <h4 class="rainfall-card-zone-title">${escapeHTML(zoneTitle)}</h4>
        </div>
        <span class="rainfall-card-active-pill ${activePillClass}">${escapeHTML(activeLabel)}</span>
      </div>
      ${zoneSwitcherHtml}
      ${radarHtml}
      <div class="rainfall-card-metrics-grid">
        <div class="rainfall-card-metric-box">
          <span class="rainfall-card-metric-label">1h gauge avg</span>
          <strong class="rainfall-card-metric-val">${escapeHTML(val1h)}</strong>
        </div>
        <div class="rainfall-card-metric-box">
          <span class="rainfall-card-metric-label">6h gauge avg</span>
          <strong class="rainfall-card-metric-val">${escapeHTML(val6h)}</strong>
        </div>
        <div class="rainfall-card-metric-box">
          <span class="rainfall-card-metric-label">24h gauge avg</span>
          <strong class="rainfall-card-metric-val">${escapeHTML(val24h)}</strong>
        </div>
        <div class="rainfall-card-metric-box">
          <span class="rainfall-card-metric-label">48h gauge avg</span>
          <strong class="rainfall-card-metric-val">${escapeHTML(val48h)}</strong>
        </div>
      </div>
      ${peakLineHtml}
      <div class="rainfall-card-attribution">${escapeHTML(attributionHtml)}</div>
      <a href="rainfall.html?catchment=${encodeURIComponent(activeZoneId)}" class="rainfall-card-breakdown-btn">Full Zone Breakdown →</a>
    </div>
  `;
}

/**
 * Determines whether a station is macro-tidal and therefore excluded from fluvial wave peak-gap timing.
 *
 * @param {string} stationId
 * @param {object|null} node
 * @returns {boolean}
 */
export function isMacroTidalComparisonNode(stationId, node = null) {
  if (stationId === '52124' || stationId === '52163') return true;
  if (node?.node_type === 'tidal_outfall') return true;
  return isTidalStationOrMeasure(stationId);
}

/**
 * Extracts and chronologically normalizes stage points for a station within a shared window.
 *
 * @param {Array<object>} rawReadings
 * @param {{ windowStartMs?: number, windowEndMs?: number }} [options]
 * @returns {{
 *   points: Array<{ ms: number, iso: string, value: number|null }>,
 *   validCount: number,
 *   min: number|null,
 *   max: number|null,
 *   latest: number|null,
 *   peakVal: number|null,
 *   peakMs: number|null,
 *   isSparklineFlat: boolean,
 *   isPeakExcludedFlatline: boolean
 * }}
 */
export function buildComparisonStageSeries(rawReadings, options = {}) {
  const arr = Array.isArray(rawReadings) ? rawReadings : [];
  const winStart = Number.isFinite(options.windowStartMs) ? options.windowStartMs : -Infinity;
  const winEnd = Number.isFinite(options.windowEndMs) ? options.windowEndMs : Infinity;
  const datumOffset = Number.isFinite(options.datumOffsetM) ? options.datumOffsetM : 0;

  const parsed = [];
  for (const r of arr) {
    if (!r || typeof r !== 'object') continue;
    const rawIso = r.dateTime || r.date || r.timestamp || '';
    const ms = Date.parse(rawIso);
    if (!Number.isFinite(ms)) continue;
    if (ms < winStart || ms > winEnd) continue;
    const rawNum = r.value === null ? null : (typeof r.value === 'number' && Number.isFinite(r.value) ? r.value : null);
    const val = rawNum === null ? null : Number((rawNum + datumOffset).toFixed(3));
    parsed.push({ ms, iso: new Date(ms).toISOString(), value: val });
  }
  parsed.sort((a, b) => a.ms - b.ms);

  const finitePts = parsed.filter(p => typeof p.value === 'number' && Number.isFinite(p.value));
  if (finitePts.length === 0) {
    return {
      points: parsed,
      validCount: 0,
      min: null,
      max: null,
      latest: null,
      peakVal: null,
      peakMs: null,
      isSparklineFlat: true,
      isPeakExcludedFlatline: true
    };
  }

  let min = Infinity;
  let max = -Infinity;
  let peakPt = finitePts[0];
  for (const pt of finitePts) {
    if (pt.value < min) min = pt.value;
    if (pt.value > max) {
      max = pt.value;
      peakPt = pt;
    }
  }
  const latest = finitePts[finitePts.length - 1].value;
  const span = max - min;

  return {
    points: parsed,
    validCount: finitePts.length,
    min,
    max,
    latest,
    peakVal: peakPt.value,
    peakMs: peakPt.ms,
    isSparklineFlat: span < 0.01 || max.toFixed(2) === min.toFixed(2),
    isPeakExcludedFlatline: finitePts.length < 2 || span < FLATLINE_PEAK_EXCLUSION_SPAN_M
  };
}

/**
 * Aggregates catchment mean precipitation buckets for Lane #0 using period-accurate bucket series.
 * Returns null if all stations in the zone are stale or have no readings (never fabricates 0.0 mm).
 *
 * @param {string} zoneId
 * @param {object|null} rainfallData
 * @param {string} [periodKey='24h']
 * @returns {{
 *   zoneId: string,
 *   zoneTitle: string,
 *   bucketLabel: string,
 *   bucketMinutes: number,
 *   activeCount: number,
 *   stationCount: number,
 *   allStale: boolean,
 *   bars: Array<{ ms: number, iso: string, mm: number, rateMmHr: number|null }>,
 *   peakBar: { ms: number, mm: number, rateMmHr: number|null }|null
 * }}
 */
export function buildComparisonRainLaneModel(zoneId, rainfallData, periodKey = '24h') {
  const normPeriod = normalizeRainfallPeriod(periodKey);
  const periodCfg = RAINFALL_PERIOD_CONFIG[normPeriod] || RAINFALL_PERIOD_CONFIG['24h'];
  const zoneMeta = RAINFALL_CATCHMENT_ZONES[zoneId] || RAINFALL_CATCHMENT_ZONES.tone_upland;
  const catchment = rainfallData?.catchments?.[zoneId] || null;
  const allStations = Array.isArray(rainfallData?.stations) ? rainfallData.stations : [];
  const zoneStations = allStations.filter(
    s => s && (s.catchment === zoneId || (Array.isArray(s.catchment_tags) && s.catchment_tags.includes(zoneId)))
  );
  const activeStations = zoneStations.filter(s => !s.is_stale && (s.valid_reading_count ?? 0) > 0);
  const stationCount = catchment?.station_count ?? zoneStations.length;
  const activeCount = catchment?.active_station_count ?? activeStations.length;
  const allStale = !rainfallData || !catchment || Boolean(catchment.all_stale) || activeCount === 0;

  if (allStale) {
    return {
      zoneId,
      zoneTitle: zoneMeta?.display_label || zoneId,
      bucketLabel: periodCfg.bucket_label,
      bucketMinutes: periodCfg.bucket_minutes,
      activeCount: 0,
      stationCount,
      allStale: true,
      bars: [],
      peakBar: null
    };
  }

  // Group active station series buckets by UTC timestamp so mean depth per bucket is honest
  const bucketMap = new Map();
  for (const st of activeStations) {
    const series = (normPeriod === '24h' || !Array.isArray(st.series) || st.series.length === 0)
      ? (st.series_15min || [])
      : st.series;
    for (const pt of series) {
      if (!pt || !pt.timestamp) continue;
      const ms = Date.parse(pt.timestamp);
      const mm = typeof pt.rainfall_mm === 'number' && Number.isFinite(pt.rainfall_mm) && pt.rainfall_mm >= 0
        ? pt.rainfall_mm
        : null;
      if (!Number.isFinite(ms) || mm === null) continue;
      const entry = bucketMap.get(ms) || { sum: 0, count: 0 };
      entry.sum += mm;
      entry.count += 1;
      bucketMap.set(ms, entry);
    }
  }

  const bars = Array.from(bucketMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([ms, { sum, count }]) => {
      const meanMm = count > 0 ? Number((sum / count).toFixed(2)) : 0;
      const rateMmHr = periodCfg.bucket_minutes === 15
        ? Number((meanMm * 4).toFixed(1))
        : (periodCfg.bucket_minutes === 60 ? Number(meanMm.toFixed(1)) : null);
      return {
        ms,
        iso: new Date(ms).toISOString(),
        mm: meanMm,
        rateMmHr
      };
    });

  let peakBar = null;
  for (const b of bars) {
    if (!peakBar || b.mm > peakBar.mm) peakBar = b;
  }

  return {
    zoneId,
    zoneTitle: zoneMeta?.display_label || zoneId,
    bucketLabel: periodCfg.bucket_label,
    bucketMinutes: periodCfg.bucket_minutes,
    activeCount,
    stationCount,
    allStale: false,
    bars,
    peakBar: peakBar && peakBar.mm > 0 ? peakBar : null
  };
}

/**
 * Resolves the short human name for a station in comparison lanes & peak strips.
 *
 * @param {string} stationId
 * @param {object|null} node
 * @returns {string}
 */
export function getComparisonShortName(stationId, node = null) {
  const raw = node?.name || STATION_REGISTRY[stationId]?.name || `Station ${stationId}`;
  return raw.split('(')[0].split('/')[0].trim();
}

/**
 * Computes observed fluvial peak progression tokens across pinned lanes,
 * strictly skipping macro-tidal, stale, and flatline (<0.02m / <2 readings) lanes.
 *
 * @param {Array<object>} lanes
 * @param {object|null} rainLane
 * @returns {string}
 */
export function formatObservedPeakSummaryHtml(lanes, rainLane = null) {
  const parts = [];
  if (rainLane && !rainLane.allStale && !rainLane.disabled && rainLane.peakBar) {
    const rateNote = rainLane.peakBar.rateMmHr !== null
      ? `${rainLane.peakBar.rateMmHr.toFixed(1)} mm/h`
      : `${rainLane.peakBar.mm.toFixed(1)} mm`;
    parts.push(`<span class="cmp-peak-step cmp-peak-rain">Rain ${escapeHTML(rateNote)} @ ${formatShortClockUtc(rainLane.peakBar.ms)}</span>`);
  }

  let prevEligibleMs = null;
  let eligibleCount = 0;

  for (const lane of lanes) {
    const shortName = getComparisonShortName(lane.stationId, lane.node);
    const chipLabel = `${lane.index} ${shortName}`;
    if (lane.isMacroTidal) {
      parts.push(`<span class="cmp-peak-step cmp-peak-excluded">${escapeHTML(chipLabel)} (tidal — excluded from fluvial peak timing)</span>`);
      continue;
    }
    if (lane.isStaleOrEmpty) {
      parts.push(`<span class="cmp-peak-step cmp-peak-excluded">${escapeHTML(chipLabel)} (skipped from peak timing)</span>`);
      continue;
    }
    if (lane.series.isPeakExcludedFlatline || !Number.isFinite(lane.series.peakMs)) {
      parts.push(`<span class="cmp-peak-step cmp-peak-excluded">${escapeHTML(chipLabel)} (steady — skipped from peak timing)</span>`);
      continue;
    }

    eligibleCount += 1;
    const gapHtml = prevEligibleMs !== null
      ? ` <span class="cmp-peak-gap">(${escapeHTML(formatSignedGapDuration(lane.series.peakMs - prevEligibleMs))})</span>`
      : '';
    parts.push(`<span class="cmp-peak-step">${escapeHTML(chipLabel)} ${formatShortClockUtc(lane.series.peakMs)}${gapHtml}</span>`);
    prevEligibleMs = lane.series.peakMs;
  }

  if (eligibleCount === 0 && !rainLane?.peakBar) {
    const routeList = lanes.map((l) => {
      const unitTag = l.isUncalibratedRel ? 'REL' : 'mAOD';
      return `${l.index} ${getComparisonShortName(l.stationId, l.node)} (${unitTag})`;
    }).join(' • ');
    return `<span class="cmp-peak-prefix">Upstream → Downstream:</span> ${escapeHTML(routeList)} <span class="cmp-peak-sep">|</span> <span>Separate height scales per gauge • Shared timeline</span>`;
  }

  return `<span class="cmp-peak-prefix">Observed Peaks:</span> ${parts.join(' <span class="cmp-peak-arrow" aria-hidden="true">→</span> ')}`;
}

/**
 * Renders the complete `<section id="comparison-tray">` inner HTML.
 *
 * @param {object} params
 * @returns {string}
 */
export function renderComparisonTrayHtml({
  pinnedStationIds = [],
  activePresetId = null,
  rainLaneEnabled = true,
  activeRange = '24h',
  customRange = null,
  isReplay = false,
  isMobileCollapsed = false,
  topologyData = null,
  statusData = null,
  historyData = null,
  rainfallData = null,
  pinLimitNotice = ''
} = {}) {
  const presets = getCorridorPresets();
  const nodes = Array.isArray(topologyData?.nodes) ? topologyData.nodes : [];
  const historyMeasures = historyData?.measures || {};
  const statusMeasures = statusData?.measures || {};
  const isCustomRange = activeRange === 'custom';

  const windowBadgeText = isCustomRange
    ? (customRange?.label || 'Custom')
    : `${activeRange} window`;

  // Compute shared horizontal timeline bounds across pinned gauges and rain lane
  const allTimeBounds = [];
  const laneRawData = pinnedStationIds.map((stId, idx) => {
    const node = nodes.find(n => n.id === stId) || null;
    const reg = STATION_REGISTRY[stId] || {};
    const measureKey = (isCustomRange || isReplay)
      ? (findMeasureKey(historyMeasures, stId, reg) || reg.measure_id || `${stId}-level-stage-i-15_min-mAOD`)
      : (findMeasureKey(historyMeasures, stId, reg) || findMeasureKey(statusMeasures, stId, reg) || reg.measure_id || `${stId}-level-stage-i-15_min-mAOD`);
    const rawReadings = (isCustomRange || isReplay)
      ? (historyMeasures[measureKey] || [])
      : (historyMeasures[measureKey] || statusMeasures[measureKey] || []);

    const isUncalibratedRel = reg.datum_offset_mAOD === null || reg.is_relative_datum === true || node?.is_relative_datum === true;
    const unit = isUncalibratedRel ? (node?.unit || reg.stage_unit || 'm') : 'mAOD';
    const isMacroTidal = isMacroTidalComparisonNode(stId, node);
    const datumOffsetM = (!isUncalibratedRel && typeof reg.datum_offset_mAOD === 'number' && !measureKey.endsWith('-mAOD'))
      ? reg.datum_offset_mAOD
      : 0;

    const series = buildComparisonStageSeries(rawReadings, { datumOffsetM });
    for (const pt of series.points) {
      allTimeBounds.push(pt.ms);
    }

    const isNoData = node?.status === 'NO_DATA' || series.validCount < 2;
    return {
      index: idx + 1,
      stationId: stId,
      node,
      reg,
      unit,
      isUncalibratedRel,
      isMacroTidal,
      isStaleOrEmpty: isNoData,
      series
    };
  });

  // Resolve Lane #0 catchment zone
  const activePreset = presets.find(p => p.id === activePresetId) || null;
  let rainZoneId = activePreset?.rainfall_zone || null;
  if (!rainZoneId && pinnedStationIds.length > 0) {
    const firstZones = resolveDrivingRainfallZones(pinnedStationIds[0]);
    rainZoneId = firstZones[0] || 'tone_upland';
  }
  if (!rainZoneId) rainZoneId = 'tone_upland';

  const rainDisabledReason = isReplay
    ? 'Catchment rainfall lane is paused during archived storm replay.'
    : (isCustomRange
      ? 'Catchment rainfall lane is available for 24h, 7d, 30d, and 90d presets (not custom date spans).'
      : null);

  const rainLane = rainLaneEnabled
    ? (rainDisabledReason
      ? {
          zoneId: rainZoneId,
          zoneTitle: RAINFALL_CATCHMENT_ZONES[rainZoneId]?.display_label || rainZoneId,
          bucketLabel: '',
          disabled: true,
          disabledReason: rainDisabledReason,
          allStale: true,
          bars: [],
          peakBar: null
        }
      : buildComparisonRainLaneModel(rainZoneId, rainfallData, activeRange))
    : null;

  if (rainLane && !rainLane.disabled && !rainLane.allStale) {
    for (const b of rainLane.bars) allTimeBounds.push(b.ms);
  }

  let windowStartMs = allTimeBounds.length > 0 ? Math.min(...allTimeBounds) : (Date.now() - 24 * 3600000);
  let windowEndMs = allTimeBounds.length > 0 ? Math.max(...allTimeBounds) : Date.now();
  if (windowEndMs <= windowStartMs) {
    windowStartMs = windowEndMs - 24 * 3600000;
  }

  const presetButtonsHtml = presets.map((p) => {
    const isActive = p.id === activePresetId;
    return `
      <button type="button"
              class="cmp-preset-btn ${isActive ? 'active' : ''}"
              data-corridor-preset="${escapeAttr(p.id)}"
              aria-pressed="${isActive ? 'true' : 'false'}">
        <span class="cmp-label-desktop">${escapeHTML(p.label)}</span>
        <span class="cmp-label-mobile">${escapeHTML(p.short_label || p.label)}</span>
      </button>
    `;
  }).join('');

  const rainToggleLabel = rainLaneEnabled ? 'Rain Lane: ON' : '+ Catchment Rain';
  const countBadge = pinnedStationIds.length > 0 ? ` (${pinnedStationIds.length})` : '';

  const hasAnyLanes = pinnedStationIds.length > 0 || rainLaneEnabled;

  // Lane SVG geometry
  const laneW = 480;
  const laneH = 44;
  const padL = 6;
  const padR = 112;
  const padT = 8;
  const padB = 8;
  const drawW = laneW - padL - padR;
  const drawH = laneH - padT - padB;
  const winSpanMs = Math.max(1, windowEndMs - windowStartMs);

  const renderLaneZeroHtml = () => {
    if (!rainLane) return '';
    if (rainLane.disabled) {
      return `
        <div class="comparison-lane comparison-lane-rain is-disabled" data-lane-kind="rain">
          <div class="comparison-lane-meta">
            <span class="cmp-chip cmp-chip-rain">0</span>
            <div class="cmp-lane-labels">
              <strong class="cmp-lane-name">${escapeHTML(rainLane.zoneTitle)}</strong>
              <span class="cmp-lane-range">${escapeHTML(rainLane.disabledReason)}</span>
            </div>
          </div>
          <div class="comparison-lane-empty">${escapeHTML(rainLane.disabledReason)}</div>
        </div>
      `;
    }
    if (rainLane.allStale || rainLane.bars.length === 0) {
      return `
        <div class="comparison-lane comparison-lane-rain is-degraded" data-lane-kind="rain">
          <div class="comparison-lane-meta">
            <span class="cmp-chip cmp-chip-rain">0</span>
            <div class="cmp-lane-labels">
              <strong class="cmp-lane-name">${escapeHTML(rainLane.zoneTitle)} (${escapeHTML(rainLane.bucketLabel)})</strong>
              <span class="cmp-lane-range cmp-lane-range-degraded">${rainLane.activeCount}/${rainLane.stationCount} gauges active</span>
            </div>
          </div>
          <div class="comparison-lane-empty">Rainfall unavailable (missing data is not shown as 0.0 mm).</div>
        </div>
      `;
    }

    const maxMm = Math.max(0.4, ...rainLane.bars.map(b => b.mm));
    const barCount = Math.max(1, rainLane.bars.length);
    const stepPx = drawW / barCount;
    const barW = Math.max(1.8, Math.min(8, stepPx - 0.8));

    const barsSvg = rainLane.bars.map((b) => {
      const ratio = Math.max(0, Math.min(1, (b.ms - windowStartMs) / winSpanMs));
      const x = padL + ratio * (drawW - barW);
      const h = b.mm > 0 ? Math.max(2, (b.mm / maxMm) * drawH) : 1.2;
      const y = laneH - padB - h;
      const fill = b.mm <= 0
        ? PRECIPITATION_PALETTE.DRY.hex
        : (b.rateMmHr !== null
          ? classifyRainfallIntensity(b.rateMmHr).color_hex
          : PRECIPITATION_PALETTE.MODERATE.hex);
      return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" fill="${fill}" rx="0.8" />`;
    }).join('');

    const peakReadout = rainLane.peakBar
      ? (rainLane.peakBar.rateMmHr !== null
        ? `Peak ${rainLane.peakBar.rateMmHr.toFixed(1)} mm/h @ ${formatShortClockUtc(rainLane.peakBar.ms)}`
        : `Peak ${rainLane.peakBar.mm.toFixed(1)} mm @ ${formatShortClockUtc(rainLane.peakBar.ms)}`)
      : 'Dry in window';

    const sourceCaption = rainLane.bucketMinutes === 15
      ? 'EA 15-min gauge avg (OGL v3.0)'
      : `EA gauge avg (${rainLane.bucketLabel} buckets • OGL v3.0)`;

    const serializedRain = escapeAttr(JSON.stringify(rainLane.bars.map(b => ({
      ms: b.ms,
      mm: b.mm,
      rate: b.rateMmHr
    }))));

    return `
      <div class="comparison-lane comparison-lane-rain" data-lane-kind="rain">
        <div class="comparison-lane-meta">
          <span class="cmp-chip cmp-chip-rain">0</span>
          <div class="cmp-lane-labels">
            <strong class="cmp-lane-name">${escapeHTML(rainLane.zoneTitle)} (${escapeHTML(rainLane.bucketLabel)})</strong>
            <span class="cmp-lane-range">${escapeHTML(sourceCaption)} • ${rainLane.activeCount}/${rainLane.stationCount} live</span>
          </div>
        </div>
        <div class="comparison-lane-chart">
          <svg class="comparison-lane-svg comparison-rain-svg"
               viewBox="0 0 ${laneW} ${laneH}"
               preserveAspectRatio="none"
               data-rain-series="${serializedRain}"
               data-bucket-label="${escapeAttr(rainLane.bucketLabel)}"
               data-bucket-minutes="${rainLane.bucketMinutes}"
               data-max-mm="${maxMm}"
               aria-label="${escapeAttr(rainLane.zoneTitle)} rainfall lane (${escapeAttr(rainLane.bucketLabel)})">
            <line x1="${padL}" y1="${laneH - padB}" x2="${laneW - padR}" y2="${laneH - padB}" stroke="rgba(129, 140, 248, 0.35)" stroke-width="1" />
            ${barsSvg}
            <g transform="translate(${laneW - 4}, ${padT + 8})">
              <rect x="-106" y="-9" width="106" height="14" rx="3" fill="rgba(15, 23, 42, 0.94)" stroke="rgba(129, 140, 248, 0.35)" stroke-width="0.6" />
              <text x="-4" y="1" text-anchor="end" fill="#e0e7ff" font-size="8.5" font-weight="700" font-family="monospace">${escapeHTML(peakReadout)}</text>
            </g>
            <line class="comparison-crosshair-line" x1="${padL}" y1="2" x2="${padL}" y2="${laneH - 2}" />
            <circle class="comparison-crosshair-dot comparison-crosshair-dot-rain" cx="0" cy="0" r="3.5" />
            <rect class="comparison-lane-hit" x="${padL}" y="0" width="${drawW}" height="${laneH}" fill="transparent" />
          </svg>
        </div>
      </div>
    `;
  };

  const renderRiverLaneHtml = (lane) => {
    const shortName = getComparisonShortName(lane.stationId, lane.node);
    const fullName = lane.node?.name || lane.reg?.name || shortName;
    const datumTag = lane.isUncalibratedRel
      ? `<span class="cmp-datum-pill cmp-datum-rel" title="Relative datum only — no published mAOD">REL • No mAOD</span>`
      : `<span class="cmp-datum-pill cmp-datum-maod">mAOD</span>`;

    if (lane.isStaleOrEmpty) {
      return `
        <div class="comparison-lane is-stale" data-lane-kind="stage" data-station-id="${escapeAttr(lane.stationId)}">
          <div class="comparison-lane-meta">
            <span class="cmp-chip">${lane.index}</span>
            <div class="cmp-lane-labels">
              <strong class="cmp-lane-name">${escapeHTML(fullName)}</strong>
              <div class="cmp-lane-sub">${datumTag} <span class="cmp-lane-range">STALE / NO DATA</span></div>
            </div>
          </div>
          <div class="comparison-lane-empty">No recent readings — skipped from peak timing</div>
        </div>
      `;
    }

    const { points, min, max, latest, peakVal, peakMs, isSparklineFlat, isPeakExcludedFlatline } = lane.series;
    const effectiveEndIso = snapshotEndIso(historyData, statusData);
    const isScopedSpillway = lane.node?.node_type === 'spillway' && SPILLWAY_CREST_SCOPED_IDS.has(lane.stationId);
    const crestHeight = isScopedSpillway
      ? getActiveCrestHeight(lane.stationId, effectiveEndIso, lane.node?.crest_elevation_mAOD ?? lane.reg?.crest_elevation_mAOD ?? null)
      : null;

    const valuesOnly = points.map(p => p.value);
    const bounds = computeSparklineBounds(valuesOnly, { crestHeight, spanPadding: 0.20 });
    const dims = {
      width: laneW,
      height: laneH,
      marginTop: padT,
      marginBottom: padB,
      marginLeft: padL,
      marginRight: padR,
      drawWidth: drawW,
      drawHeight: drawH
    };

    const projected = points.map((pt) => {
      const ratio = Math.max(0, Math.min(1, (pt.ms - windowStartMs) / winSpanMs));
      const x = padL + ratio * drawW;
      if (pt.value === null) return { x, y: null, value: null };
      const normY = (pt.value - bounds.yMin) / bounds.effectiveRange;
      const y = laneH - padB - normY * drawH;
      return { x, y, value: pt.value };
    });

    const pathD = buildSvgPath(projected);
    const { isFlatStage } = checkFlatStage(min, max, max - min);
    const useFlat = isSparklineFlat || isFlatStage;
    const unitSuffix = lane.isUncalibratedRel ? ` ${lane.unit}` : 'm';

    // Semantic stroke color (spillways adapt dynamically; tidal outfalls use estuarine blue #0284c7)
    let strokeColor = '#10b981';
    let laneStatusClass = '';
    let crestLineSvg = '';
    let rightReadoutText = useFlat
      ? `Steady ${latest.toFixed(2)}${unitSuffix}`
      : (isPeakExcludedFlatline
        ? `Steady ~${latest.toFixed(2)}${unitSuffix}`
        : `Peak ${peakVal.toFixed(2)}${unitSuffix} @ ${formatShortClockUtc(peakMs)}`);
    let rightReadoutBg = 'rgba(15, 23, 42, 0.94)';
    let rightReadoutBorder = 'rgba(56, 189, 248, 0.35)';
    let rightReadoutColor = '#f8fafc';

    if (lane.isMacroTidal) {
      strokeColor = '#0284c7';
      rightReadoutBorder = 'rgba(2, 132, 199, 0.5)';
      rightReadoutColor = '#7dd3fc';
    }

    if (isScopedSpillway && typeof crestHeight === 'number') {
      const visuals = evaluateCrestVisuals(latest, crestHeight);
      if (latest >= crestHeight) {
        strokeColor = '#ef4444';
        laneStatusClass = 'is-overtopping';
        rightReadoutText = `Overtopping ${latest.toFixed(2)}m (+${(latest - crestHeight).toFixed(2)}m)`;
        rightReadoutBg = 'rgba(127, 29, 29, 0.95)';
        rightReadoutBorder = '#ef4444';
        rightReadoutColor = '#fca5a5';
      } else if (latest >= crestHeight - 0.30) {
        strokeColor = '#f59e0b';
        laneStatusClass = 'is-near-crest';
        rightReadoutText = `Near Crest ${latest.toFixed(2)}m (-${(crestHeight - latest).toFixed(2)}m)`;
        rightReadoutBg = 'rgba(120, 53, 15, 0.95)';
        rightReadoutBorder = '#f59e0b';
        rightReadoutColor = '#fde68a';
      } else {
        rightReadoutText = (useFlat || isPeakExcludedFlatline)
          ? `Steady ${useFlat ? '' : '~'}${latest.toFixed(2)}m (Crest ${crestHeight.toFixed(2)}m)`
          : `Crest ${crestHeight.toFixed(2)}m (${(crestHeight - latest).toFixed(2)}m below)`;
      }

      if (bounds.isCrestRelevant && crestHeight >= bounds.yMin && crestHeight <= bounds.yMax) {
        const crestNormY = (crestHeight - bounds.yMin) / bounds.effectiveRange;
        const crestY = laneH - padB - crestNormY * drawH;
        crestLineSvg = `
          <line x1="${padL}" y1="${crestY.toFixed(1)}" x2="${laneW - padR}" y2="${crestY.toFixed(1)}"
                stroke="${visuals.crestStroke}" stroke-width="1.2" stroke-dasharray="4 3" />
        `;
      }
    }

    const centerY = padT + drawH / 2;
    const guideLineSvg = useFlat
      ? `<line x1="${padL}" y1="${centerY.toFixed(1)}" x2="${laneW - padR}" y2="${centerY.toFixed(1)}" stroke="rgba(255,255,255,0.22)" stroke-dasharray="3 3" stroke-width="1" />`
      : `<line x1="${padL}" y1="${padT}" x2="${laneW - padR}" y2="${padT}" stroke="rgba(255,255,255,0.12)" stroke-dasharray="3 3" stroke-width="1" />
         <line x1="${padL}" y1="${laneH - padB}" x2="${laneW - padR}" y2="${laneH - padB}" stroke="rgba(255,255,255,0.12)" stroke-dasharray="3 3" stroke-width="1" />`;

    const rangeSummary = useFlat
      ? `Steady ${min.toFixed(2)} ${lane.unit}`
      : `${min.toFixed(2)}–${max.toFixed(2)} ${lane.unit}`;

    const serializedStage = escapeAttr(JSON.stringify(points.map(p => ({
      ms: p.ms,
      v: p.value
    }))));

    // Position the readout pill above the crest dashed line area so dashed lines never strike through text
    const pillW = Math.min(padR - 4, Math.max(88, rightReadoutText.length * 5.3 + 12));
    const pillY = Math.max(2, padT - 1);

    return `
      <div class="comparison-lane ${laneStatusClass}" data-lane-kind="stage" data-station-id="${escapeAttr(lane.stationId)}">
        <div class="comparison-lane-meta">
          <span class="cmp-chip">${lane.index}</span>
          <div class="cmp-lane-labels">
            <strong class="cmp-lane-name">${escapeHTML(fullName)}</strong>
            <div class="cmp-lane-sub">${datumTag} <span class="cmp-lane-range">${escapeHTML(rangeSummary)}</span></div>
          </div>
        </div>
        <div class="comparison-lane-chart">
          <svg class="comparison-lane-svg comparison-stage-svg"
               viewBox="0 0 ${laneW} ${laneH}"
               preserveAspectRatio="none"
               data-station-id="${escapeAttr(lane.stationId)}"
               data-station-name="${escapeAttr(shortName)}"
               data-unit="${escapeAttr(lane.unit)}"
               data-crest="${crestHeight !== null ? crestHeight : ''}"
               data-ymin="${bounds.yMin}"
               data-ymax="${bounds.yMax}"
               data-points="${serializedStage}"
               aria-label="${escapeAttr(fullName)} (${escapeAttr(rangeSummary)})">
            ${guideLineSvg}
            ${crestLineSvg}
            <path d="${pathD}" fill="none" stroke="${strokeColor}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
            <g transform="translate(${laneW - 3}, ${pillY})">
              <rect x="${-pillW}" y="0" width="${pillW}" height="15" rx="3" fill="${rightReadoutBg}" stroke="${rightReadoutBorder}" stroke-width="0.6" />
              <text x="-5" y="10.5" text-anchor="end" fill="${rightReadoutColor}" font-size="8" font-weight="700" font-family="monospace">${escapeHTML(rightReadoutText)}</text>
            </g>
            <line class="comparison-crosshair-line" x1="${padL}" y1="2" x2="${padL}" y2="${laneH - 2}" />
            <circle class="comparison-crosshair-dot" cx="0" cy="0" r="3.5" fill="${strokeColor}" stroke="#f8fafc" stroke-width="1.2" />
            <rect class="comparison-lane-hit" x="${padL}" y="0" width="${drawW}" height="${laneH}" fill="transparent" />
          </svg>
        </div>
      </div>
    `;
  };

  const peakSummaryHtml = hasAnyLanes ? formatObservedPeakSummaryHtml(laneRawData, rainLane) : '';

  const bodyContentHtml = !hasAnyLanes
    ? `<div class="comparison-empty-state">
         Tap <strong>+ Compare</strong> in the inspector (or <strong>Shift+Click</strong> a map node, or choose a corridor preset above) to compare 2–5 gauges on a shared timeline.
       </div>`
    : `
      <div class="comparison-peak-strip" id="comparison-peak-strip">${peakSummaryHtml}</div>
      ${pinnedStationIds.length === 1 ? '<div class="comparison-single-hint">Pin 1 more gauge (2–5) or select a corridor preset to compare downstream peak timing.</div>' : ''}
      <div class="comparison-lanes-wrap"
           id="comparison-lanes-wrap"
           tabindex="0"
           role="region"
           data-win-start="${windowStartMs}"
           data-win-end="${windowEndMs}"
           aria-label="Multi-gauge wave travel comparison timeline. Use Left and Right Arrow keys to inspect synchronized readings.">
        <div class="comparison-shared-tooltip" id="comparison-shared-tooltip" role="status" aria-live="polite"></div>
        ${renderLaneZeroHtml()}
        ${laneRawData.map(renderRiverLaneHtml).join('')}
      </div>
      <div class="comparison-axis-ticks" aria-hidden="true">
        <span>${escapeHTML(formatShortClockUtc(windowStartMs))}</span>
        <span>${escapeHTML(formatShortClockUtc(windowStartMs + winSpanMs * 0.33))}</span>
        <span>${escapeHTML(formatShortClockUtc(windowStartMs + winSpanMs * 0.66))}</span>
        <span>${escapeHTML(formatFullTooltipUtc(windowEndMs))}</span>
      </div>
      <div class="comparison-disclaimer">
        Observed peak times &amp; time gaps only — not a flood forecast, and no river speed or flow volume is estimated.
      </div>
    `;

  return `
    <div class="comparison-tray-header">
      <div class="comparison-tray-title-group">
        <h3 class="comparison-tray-title">
          <span class="cmp-title-desktop">Wave Travel &amp; Gauge Comparison</span>
          <span class="cmp-title-mobile">Wave Travel Comparison${escapeHTML(countBadge)}</span>
        </h3>
        <span class="comparison-window-pill" id="comparison-window-pill">${escapeHTML(windowBadgeText)}</span>
      </div>
      <div class="comparison-tray-controls" role="toolbar" aria-label="Comparison corridor presets and controls">
        ${presetButtonsHtml}
        <button type="button"
                id="btn-toggle-rain-lane"
                class="cmp-rain-toggle-btn ${rainLaneEnabled ? 'active' : ''}"
                aria-pressed="${rainLaneEnabled ? 'true' : 'false'}">
          ${escapeHTML(rainToggleLabel)}
        </button>
        <button type="button" id="btn-clear-comparison" class="cmp-clear-btn">Clear</button>
        <button type="button"
                id="btn-toggle-comparison-tray"
                class="cmp-mobile-collapse-btn"
                aria-expanded="${isMobileCollapsed ? 'false' : 'true'}"
                aria-controls="comparison-tray-body">
          ${isMobileCollapsed ? 'Expand ▾' : 'Collapse ▴'}
        </button>
      </div>
    </div>
    ${pinLimitNotice ? `<div class="comparison-limit-notice" role="status">${escapeHTML(pinLimitNotice)}</div>` : ''}
    <div class="comparison-tray-body ${isMobileCollapsed ? 'is-mobile-collapsed' : ''}" id="comparison-tray-body">
      ${bodyContentHtml}
    </div>
  `;
}

function findMeasureKey(measuresObj, stId, reg) {
  if (!measuresObj || typeof measuresObj !== 'object') return null;
  if (reg?.measure_id && Array.isArray(measuresObj[reg.measure_id])) return reg.measure_id;
  if (Array.isArray(reg?.alt_measure_ids)) {
    const alt = reg.alt_measure_ids.find(id => Array.isArray(measuresObj[id]));
    if (alt) return alt;
  }
  return Object.keys(measuresObj).find(k => k.startsWith(`${stId}-`)) || null;
}

function snapshotEndIso(historyData, statusData) {
  return historyData?.to
    || historyData?.until
    || statusData?.system_timestamps?.latest_ea_reading_at
    || new Date().toISOString();
}

function findNearestByMs(arr, targetMs) {
  if (!Array.isArray(arr) || arr.length === 0) return null;
  let best = arr[0];
  let bestDiff = Math.abs(arr[0].ms - targetMs);
  for (let i = 1; i < arr.length; i++) {
    const diff = Math.abs(arr[i].ms - targetMs);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = arr[i];
    }
  }
  return best;
}

/**
 * Binds synchronized pointer, touch, and keyboard crosshair scrubbing across all stacked
 * comparison lanes (Lane #0 + pinned river lanes). Returns a clean teardown callback.
 *
 * @param {HTMLElement} trayEl
 * @param {object} [options]
 * @returns {() => void}
 */
export function bindComparisonTrayCrosshair(trayEl, options = {}) {
  const wrap = trayEl?.querySelector?.('#comparison-lanes-wrap');
  if (!wrap) return () => {};

  const winStart = Number(wrap.dataset.winStart);
  const winEnd = Number(wrap.dataset.winEnd);
  if (!Number.isFinite(winStart) || !Number.isFinite(winEnd) || winEnd <= winStart) {
    return () => {};
  }

  const tooltip = wrap.querySelector('#comparison-shared-tooltip');
  const laneSvgs = Array.from(wrap.querySelectorAll('svg.comparison-lane-svg'));
  if (laneSvgs.length === 0) return () => {};

  const laneW = 480;
  const laneH = 44;
  const padL = 6;
  const padR = 112;
  const padT = 8;
  const padB = 8;
  const drawW = laneW - padL - padR;
  const drawH = laneH - padT - padB;
  const winSpan = winEnd - winStart;

  const parsedLanes = laneSvgs.map((svg) => {
    const isRain = svg.classList.contains('comparison-rain-svg');
    let data = [];
    try {
      data = JSON.parse(isRain ? (svg.dataset.rainSeries || '[]') : (svg.dataset.points || '[]'));
    } catch {
      data = [];
    }
    return {
      svg,
      isRain,
      data,
      stationName: svg.dataset.stationName || '',
      unit: svg.dataset.unit || 'mAOD',
      crest: svg.dataset.crest ? Number(svg.dataset.crest) : null,
      yMin: Number(svg.dataset.ymin || 0),
      yMax: Number(svg.dataset.ymax || 1),
      bucketLabel: svg.dataset.bucketLabel || '15m',
      bucketMinutes: Number(svg.dataset.bucketMinutes || 15),
      maxMm: Number(svg.dataset.maxMm || 1),
      lineEl: svg.querySelector('.comparison-crosshair-line'),
      dotEl: svg.querySelector('.comparison-crosshair-dot')
    };
  });

  let activeRatio = null;
  let stickyTimer = null;

  const updateAtRatio = (ratio) => {
    if (stickyTimer) {
      clearTimeout(stickyTimer);
      stickyTimer = null;
    }

    if (ratio === null || !Number.isFinite(ratio)) {
      activeRatio = null;
      wrap.classList.remove('crosshair-active');
      if (options.refreshController) options.refreshController.setScrubbing(false);
      return;
    }

    activeRatio = Math.max(0, Math.min(1, ratio));
    wrap.classList.add('crosshair-active');
    if (options.refreshController) options.refreshController.setScrubbing(true);

    const targetMs = winStart + activeRatio * winSpan;
    const xSvg = padL + activeRatio * drawW;
    const tooltipLines = [];

    for (const lane of parsedLanes) {
      if (lane.lineEl) {
        lane.lineEl.setAttribute('x1', xSvg.toFixed(1));
        lane.lineEl.setAttribute('x2', xSvg.toFixed(1));
      }
      const nearest = findNearestByMs(lane.data, targetMs);
      if (lane.isRain) {
        if (nearest && lane.dotEl) {
          const mm = Math.max(0, nearest.mm || 0);
          const h = mm > 0 ? Math.max(2, (mm / Math.max(0.4, lane.maxMm)) * drawH) : 1.2;
          const ySvg = laneH - padB - h;
          const dotX = padL + ((nearest.ms - winStart) / winSpan) * drawW;
          lane.dotEl.setAttribute('cx', dotX.toFixed(1));
          lane.dotEl.setAttribute('cy', ySvg.toFixed(1));
          lane.dotEl.style.display = '';
        } else if (lane.dotEl) {
          lane.dotEl.style.display = 'none';
        }
        if (nearest) {
          const rateTxt = nearest.rate !== null
            ? `${nearest.mm.toFixed(1)} mm / ${lane.bucketLabel} (${nearest.rate.toFixed(1)} mm/h)`
            : `${nearest.mm.toFixed(1)} mm / ${lane.bucketLabel}`;
          tooltipLines.push(`Rain: ${rateTxt}`);
        }
      } else {
        if (nearest && typeof nearest.v === 'number' && Number.isFinite(nearest.v)) {
          const effRange = (lane.yMax - lane.yMin) || 1;
          const normY = (nearest.v - lane.yMin) / effRange;
          const ySvg = laneH - padB - normY * drawH;
          const dotX = padL + ((nearest.ms - winStart) / winSpan) * drawW;
          if (lane.dotEl) {
            lane.dotEl.setAttribute('cx', dotX.toFixed(1));
            lane.dotEl.setAttribute('cy', ySvg.toFixed(1));
            lane.dotEl.style.display = '';
          }
          const crestDiff = (lane.crest !== null && Number.isFinite(lane.crest))
            ? ` (${nearest.v >= lane.crest ? '+' : ''}${(nearest.v - lane.crest).toFixed(2)}m)`
            : '';
          tooltipLines.push(`${lane.stationName}: ${nearest.v.toFixed(2)} ${lane.unit}${crestDiff}`);
        } else if (lane.dotEl) {
          lane.dotEl.style.display = 'none';
        }
      }
    }

    if (tooltip) {
      tooltip.innerHTML = `
        <div class="cmp-tooltip-time">${escapeHTML(formatFullTooltipUtc(targetMs))}</div>
        ${tooltipLines.map(line => `<div class="cmp-tooltip-row">${escapeHTML(line)}</div>`).join('')}
      `;
      const wrapW = wrap.clientWidth || 600;
      const tipW = tooltip.offsetWidth || 180;
      const firstRect = laneSvgs[0].getBoundingClientRect();
      const wrapRect = wrap.getBoundingClientRect();
      const chartOffsetLeft = Math.max(0, firstRect.left - wrapRect.left);
      const chartWidthPx = firstRect.width || wrapW;
      const centerPx = chartOffsetLeft + ((xSvg / laneW) * chartWidthPx);
      const clampedLeft = Math.max(4, Math.min(Math.max(4, wrapW - tipW - 4), centerPx - tipW / 2));
      tooltip.style.left = `${clampedLeft.toFixed(1)}px`;
    }
  };

  const ratioFromClientX = (clientX, targetSvg) => {
    const svg = targetSvg || laneSvgs[0];
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return 0;
    const svgX = ((clientX - rect.left) / rect.width) * laneW;
    return Math.max(0, Math.min(1, (svgX - padL) / drawW));
  };

  const handlePointerMove = (e) => {
    const hitSvg = e.target.closest('svg.comparison-lane-svg');
    if (!hitSvg) return;
    const clientX = e.touches?.[0]?.clientX ?? e.clientX;
    if (typeof clientX !== 'number') return;
    updateAtRatio(ratioFromClientX(clientX, hitSvg));
  };

  const handlePointerLeave = () => {
    if (stickyTimer) clearTimeout(stickyTimer);
    stickyTimer = setTimeout(() => updateAtRatio(null), COMPARISON_STICKY_MS);
  };

  const handleKeyDown = (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Escape'].includes(e.key)) return;
    e.preventDefault();
    if (e.key === 'Escape') {
      updateAtRatio(null);
      return;
    }
    const step = e.shiftKey ? 0.08 : 0.02;
    let next = activeRatio !== null ? activeRatio : 1;
    if (e.key === 'ArrowLeft') next = Math.max(0, next - step);
    if (e.key === 'ArrowRight') next = Math.min(1, next + step);
    if (e.key === 'Home') next = 0;
    if (e.key === 'End') next = 1;
    updateAtRatio(next);
  };

  wrap.addEventListener('pointermove', handlePointerMove);
  wrap.addEventListener('touchmove', handlePointerMove, { passive: true });
  wrap.addEventListener('pointerleave', handlePointerLeave);
  wrap.addEventListener('keydown', handleKeyDown);

  return () => {
    if (stickyTimer) clearTimeout(stickyTimer);
    wrap.removeEventListener('pointermove', handlePointerMove);
    wrap.removeEventListener('touchmove', handlePointerMove);
    wrap.removeEventListener('pointerleave', handlePointerLeave);
    wrap.removeEventListener('keydown', handleKeyDown);
  };
}
