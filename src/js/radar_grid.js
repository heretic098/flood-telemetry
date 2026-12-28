/**
 * Somerset 1 km Catchment Radar Grid, Synced Timeline & 30d/90d History Renderer (Issue #75)
 *
 * Implements:
 * - Section 1: 1 km Catchment Radar Grid (70x43 OSGB36 clipped to 4 Somerset catchments,
 *   zero connecting lines, dark-pill landmarks, 14 EA gauge pins with hollow dashed rings
 *   for offline/stale sensors, fixed readout bar, ▶ Replay 3h loop) beside 2x2 Catchment Cards.
 * - Section 2: Rainfall Over Time dual-strip (Radar coverage + EA gauge mean, subtle "Now"
 *   future-forecast seam marker, synced scrub that replays the 1 km grid).
 * - Section 3: Rainfall History (30d daily / 90d weekly toggle, Sky-Blue soak ramp,
 *   paired 2-track Radar + Gauges rows across all 4 catchments).
 * - Bidirectional cross-highlighting (Key <-> Grid <-> Cards <-> Sticky Catchment Filter).
 * - Graceful degradation when Met Office radar is offline or >45 min stale.
 */

import {
  API30_CONFIG,
  API30_REGIMES,
  RAINFALL_CATCHMENT_ZONES,
  RAINFALL_ZONE_DISPLAY_ORDER,
  RADAR_RATE_PALETTE,
  DAILY_SOAK_PALETTE,
  classifyApi30Regime
} from './hydro_engine.js';
import { renderJargonTerm } from './jargon_popover.js';

const ZONE_ORDER = RAINFALL_ZONE_DISPLAY_ORDER;
const MASK_CODE_TO_ZONE = {
  '1': 'tone_upland',
  '2': 'parrett_upland',
  '3': 'isle_upland',
  '4': 'moors_lowland'
};
const ZONE_TO_MASK_CODE = {
  tone_upland: '1',
  parrett_upland: '2',
  isle_upland: '3',
  moors_lowland: '4'
};

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatUtcHHMM(iso) {
  if (!iso) return '--:--';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '--:--';
  return d.toISOString().slice(11, 16);
}

function formatFrameTimestamp(iso, period) {
  const hhmm = formatUtcHHMM(iso);
  if (!period || period === '24h') return hhmm;
  const datePart = formatShortDate(iso);
  return datePart ? `${datePart} ${hhmm}` : hhmm;
}

function formatShortDate(isoDate) {
  if (!isoDate || isoDate.length < 10) return '';
  const d = new Date(`${isoDate.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(d.getTime())) return isoDate;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

function classifyRateTier(rateMmHr) {
  if (typeof rateMmHr !== 'number' || !Number.isFinite(rateMmHr) || rateMmHr < 0.1) return 0;
  if (rateMmHr < 2.0) return 1;
  if (rateMmHr < 5.0) return 2;
  if (rateMmHr < 10.0) return 3;
  return 4;
}

/**
 * Interactive state for the spatial radar view (isolated for clean re-renders & tests).
 */
const state = {
  historyMode: '30d', // '30d' | '90d'
  pinnedRateTier: null, // 0..4 | null
  pinnedSoakTier: null, // 0..4 | null
  replayTimer: null,
  replayIndex: null, // null = Live, integer = frame index in replay_frames_24h
  lastForecastData: null,
  lastPayload: null,
  activeZone: 'all'
};

export function stopRadarReplayLoop() {
  if (state.replayTimer) {
    clearInterval(state.replayTimer);
    state.replayTimer = null;
  }
}

export function resetRadarGridStateForTests() {
  stopRadarReplayLoop();
  state.historyMode = '30d';
  state.pinnedRateTier = null;
  state.pinnedSoakTier = null;
  state.replayIndex = null;
  state.lastPayload = null;
  state.lastForecastData = null;
  state.activeZone = 'all';
}

/**
 * Builds the 70x43 SVG string for the 1 km Catchment Radar Grid, merging cells
 * per intensity tier + catchment into compact `<path>` elements for fast DOM rendering.
 *
 * @param {object} radar
 * @param {Array<object>} stations
 * @param {object} frame
 * @param {string} activeZone
 * @param {number|null} activeTierFilter
 * @returns {string}
 */
export function buildRadarGridSvg(radar, stations, frame, activeZone = 'all', activeTierFilter = null) {
  const meta = radar?.grid_meta;
  if (!meta || !frame || typeof frame.grid_tiers !== 'string') return '';

  const { rows, cols, zone_mask: mask, landmarks = [], gauge_cells: gaugeCells = [] } = meta;
  const cellPx = 9;
  const padX = 14;
  const padY = 14;
  const svgW = cols * cellPx + padX * 2;
  const svgH = rows * cellPx + padY * 2;

  // Group cell rectangles by (zoneId, tier) into compact SVG path strings
  const pathsByZoneTier = {};
  for (const z of ZONE_ORDER) {
    pathsByZoneTier[z] = ['', '', '', '', ''];
  }

  let activeIdx = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const code = mask[r * cols + c];
      if (code === '0') continue;
      const zoneId = MASK_CODE_TO_ZONE[code];
      const ch = frame.grid_tiers[activeIdx] || '0';
      activeIdx++;
      if (!zoneId || ch === '.') continue;
      const tier = Number(ch);
      if (tier >= 0 && tier <= 4) {
        const x = padX + c * cellPx;
        const y = padY + r * cellPx;
        pathsByZoneTier[zoneId][tier] += `M${x},${y}h${cellPx - 1}v${cellPx - 1}h-${cellPx - 1}z`;
      }
    }
  }

  // Catchment boundary outline paths (edges where neighbor has different mask code)
  const boundaryPaths = {};
  for (const z of ZONE_ORDER) boundaryPaths[z] = '';
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const code = mask[r * cols + c];
      if (code === '0') continue;
      const zoneId = MASK_CODE_TO_ZONE[code];
      const x = padX + c * cellPx;
      const y = padY + r * cellPx;
      if (r === 0 || mask[(r - 1) * cols + c] !== code) boundaryPaths[zoneId] += `M${x},${y}h${cellPx}`;
      if (r === rows - 1 || mask[(r + 1) * cols + c] !== code) boundaryPaths[zoneId] += `M${x},${y + cellPx}h${cellPx}`;
      if (c === 0 || mask[r * cols + (c - 1)] !== code) boundaryPaths[zoneId] += `M${x},${y}v${cellPx}`;
      if (c === cols - 1 || mask[r * cols + (c + 1)] !== code) boundaryPaths[zoneId] += `M${x + cellPx},${y}v${cellPx}`;
    }
  }

  const stationById = Object.fromEntries((stations || []).map((s) => [s.id, s]));

  // Render cells grouped by zone & tier
  let cellsMarkup = '';
  for (const zoneId of ZONE_ORDER) {
    const zoneDimmed = activeZone !== 'all' && activeZone !== zoneId;
    cellsMarkup += `<g class="radar-zone-group${zoneDimmed ? ' is-dimmed' : ''}" data-zone="${zoneId}">`;
    for (let tier = 0; tier <= 4; tier++) {
      const d = pathsByZoneTier[zoneId][tier];
      if (!d) continue;
      const hex = RADAR_RATE_PALETTE[tier].hex;
      const tierDimmed = activeTierFilter !== null && activeTierFilter !== tier;
      cellsMarkup += `<path class="radar-tier-path${tierDimmed ? ' is-tier-dimmed' : ''}" data-zone="${zoneId}" data-tier="${tier}" d="${d}" fill="${hex}" />`;
    }
    const bPath = boundaryPaths[zoneId];
    if (bPath) {
      const isSelected = activeZone === zoneId;
      cellsMarkup += `<path class="radar-zone-outline${isSelected ? ' is-selected' : ''}" data-zone="${zoneId}" d="${bPath}" fill="none" stroke="${isSelected ? '#a5b4fc' : '#64748b'}" stroke-width="${isSelected ? 1.8 : 1.0}" stroke-opacity="${isSelected ? 0.95 : 0.6}" />`;
    }
    cellsMarkup += '</g>';
  }

  // Dark-pill orienting town landmarks (zero connecting lines)
  let landmarksMarkup = '<g class="radar-landmarks-layer" aria-hidden="true">';
  for (const lm of landmarks) {
    const cx = padX + lm.col * cellPx + cellPx / 2;
    const cy = padY + lm.row * cellPx + cellPx / 2;
    const label = escapeHtml(lm.name);
    const pillW = Math.max(46, lm.name.length * 5.8 + 12);
    const pillX = cx - pillW / 2;
    const pillY = cy - 23; // clears the 6.4px-radius gauge pin ring when a gauge shares the landmark square
    landmarksMarkup += `
      <g class="radar-landmark-pill" data-zone="${escapeHtml(lm.catchment)}">
        <rect x="${pillX.toFixed(1)}" y="${pillY.toFixed(1)}" width="${pillW.toFixed(1)}" height="14" rx="4" fill="#0b1120" fill-opacity="0.88" stroke="#334155" stroke-width="0.9" />
        <text x="${cx.toFixed(1)}" y="${(pillY + 10.2).toFixed(1)}" text-anchor="middle" font-size="9" font-weight="600" fill="#e2e8f0" font-family="system-ui, -apple-system, sans-serif">${label}</text>
      </g>
    `;
  }
  landmarksMarkup += '</g>';

  // 14 EA rain gauge pins positioned on their exact 1 km squares
  let gaugesMarkup = '<g class="radar-gauges-layer">';
  for (const gc of gaugeCells) {
    const st = stationById[gc.station_id];
    const cx = padX + gc.col * cellPx + cellPx / 2;
    const cy = padY + gc.row * cellPx + cellPx / 2;
    const isStale = st ? Boolean(st.is_stale) : true;
    const gaugeRate = st ? Number(st.rate_mm_per_hr || 0) : 0;
    const gaugeTier = classifyRateTier(gaugeRate);
    const gaugeHex = RADAR_RATE_PALETTE[gaugeTier].hex;
    const overheadRate = frame.gauge_rates ? frame.gauge_rates[gc.station_id] : null;
    const zoneDimmed = activeZone !== 'all' && activeZone !== gc.catchment;
    const label = escapeHtml(st?.ea_label || gc.ea_label || gc.station_id);
    const overheadText = overheadRate === null || overheadRate === undefined ? 'N/A' : `${overheadRate.toFixed(1)} mm/h`;

    if (isStale) {
      // Distinct hollow dashed ring for stale/offline EA gauges
      gaugesMarkup += `
        <g class="radar-gauge-pin is-offline${zoneDimmed ? ' is-dimmed' : ''}" tabindex="0" role="button"
           data-station-id="${escapeHtml(gc.station_id)}" data-zone="${escapeHtml(gc.catchment)}"
           data-row="${gc.row}" data-col="${gc.col}" data-tier="-1"
           aria-label="${label} gauge offline; overhead radar ${overheadText}">
          <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="5.5" fill="#0b1120" fill-opacity="0.75" stroke="#94a3b8" stroke-width="1.6" stroke-dasharray="2.5 2" />
          <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="10" fill="transparent" />
        </g>
      `;
    } else {
      gaugesMarkup += `
        <g class="radar-gauge-pin${zoneDimmed ? ' is-dimmed' : ''}" tabindex="0" role="button"
           data-station-id="${escapeHtml(gc.station_id)}" data-zone="${escapeHtml(gc.catchment)}"
           data-row="${gc.row}" data-col="${gc.col}" data-tier="${gaugeTier}"
           aria-label="${label} gauge ${gaugeRate.toFixed(1)} mm/h; overhead radar ${overheadText}">
          <circle class="radar-gauge-halo" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="8.2" fill="none" stroke="#ffffff" stroke-width="1.5" stroke-opacity="0" />
          <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="6.4" fill="none" stroke="#f8fafc" stroke-width="1.1" stroke-opacity="0.9" />
          <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.8" fill="${gaugeHex}" stroke="#0b1120" stroke-width="1.8" />
          <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="10" fill="transparent" />
        </g>
      `;
    }
  }
  gaugesMarkup += '</g>';

  return `
    <svg id="somerset-radar-grid-svg" class="radar-grid-svg" viewBox="0 0 ${svgW} ${svgH}"
         role="img" aria-label="Somerset 1 km catchment rainfall radar grid with 14 Environment Agency rain gauges"
         data-rows="${rows}" data-cols="${cols}" data-cell-px="${cellPx}" data-pad-x="${padX}" data-pad-y="${padY}">
      <rect x="0" y="0" width="${svgW}" height="${svgH}" rx="8" fill="#0b1120" />
      ${cellsMarkup}
      ${landmarksMarkup}
      ${gaugesMarkup}
      <rect id="radar-hover-cell-ring" class="radar-hover-cell-ring" x="-20" y="-20" width="${cellPx}" height="${cellPx}" fill="none" stroke="#ffffff" stroke-width="1.6" style="display:none;pointer-events:none;" />
    </svg>
  `;
}

function classifyCoverageLabel(wetPct) {
  if (wetPct <= 0) return 'Dry';
  if (wetPct < 25) return 'Isolated';
  if (wetPct < 60) return 'Patchy';
  if (wetPct < 85) return 'Widespread';
  return 'Catchment-wide';
}

/**
 * Derives per-catchment coverage % and intensity tier percentages from any 1 km
 * replay frame (`frame.grid_tiers` + `gridMeta.zone_mask`) so the 2x2 Catchment
 * Summary cards stay in lockstep with the 1 km map during hover/replay.
 */
function computeFrameCatchmentStats(gridMeta, frame) {
  if (!gridMeta?.zone_mask || !frame || typeof frame.grid_tiers !== 'string') return null;
  const mask = gridMeta.zone_mask;
  const counts = {};
  for (const z of ZONE_ORDER) counts[z] = { valid: 0, tiers: [0, 0, 0, 0, 0] };

  let activeIdx = 0;
  for (let i = 0; i < mask.length; i++) {
    const code = mask[i];
    if (code === '0') continue;
    const ch = frame.grid_tiers[activeIdx++];
    const z = MASK_CODE_TO_ZONE[code];
    if (!z || !ch || ch === '.') continue;
    const t = Number(ch);
    if (t >= 0 && t <= 4) {
      counts[z].valid++;
      counts[z].tiers[t]++;
    }
  }

  const out = {};
  for (const z of ZONE_ORDER) {
    const { valid, tiers } = counts[z];
    const denom = Math.max(1, valid);
    const wetCells = tiers[1] + tiers[2] + tiers[3] + tiers[4];
    const wetPct = valid > 0 ? Number(((wetCells / valid) * 100).toFixed(1)) : 0;
    const maxTier = tiers[4] > 0 ? 4 : tiers[3] > 0 ? 3 : tiers[2] > 0 ? 2 : tiers[1] > 0 ? 1 : 0;
    out[z] = {
      wet_pct: wetPct,
      coverage_label: classifyCoverageLabel(wetPct),
      max_tier_label: RADAR_RATE_PALETTE[maxTier].label,
      tier_pcts: {
        dry: Number(((tiers[0] / denom) * 100).toFixed(1)),
        light: Number(((tiers[1] / denom) * 100).toFixed(1)),
        moderate: Number(((tiers[2] / denom) * 100).toFixed(1)),
        heavy: Number(((tiers[3] / denom) * 100).toFixed(1)),
        torrential: Number(((tiers[4] / denom) * 100).toFixed(1))
      }
    };
  }
  return out;
}

/**
 * Renders the 2x2 Catchment Summary cards beside the 1 km Radar Grid.
 * Syncs live radar coverage & intensity bars to `activeFrame` when hovering or replaying.
 */
function buildCatchmentCardsHtml(payload, activeZone, activeFrame = null, isPast = false) {
  const radar = payload.radar;
  const radarLive = radar && !radar.is_stale;
  const frameStats = (radarLive && isPast && activeFrame)
    ? computeFrameCatchmentStats(radar.grid_meta, activeFrame)
    : null;
  const frameTimeLabel = activeFrame ? formatUtcHHMM(activeFrame.observed_at) : null;

  return ZONE_ORDER.map((zoneId) => {
    const def = RAINFALL_CATCHMENT_ZONES[zoneId];
    const eaCatchment = payload.catchments?.[zoneId];
    const radarCatchment = radarLive ? radar.catchments?.[zoneId] : null;
    const isSelected = activeZone === zoneId;
    const isDimmed = activeZone !== 'all' && !isSelected;

    const mean1h = eaCatchment ? Number(eaCatchment.mean_1h_mm || 0).toFixed(1) : '0.0';
    const mean24h = eaCatchment ? Number(eaCatchment.mean_24h_mm || 0).toFixed(1) : '0.0';
    const mean48h = eaCatchment ? Number(eaCatchment.mean_48h_mm || 0).toFixed(1) : '0.0';
    const activeCount = eaCatchment ? eaCatchment.active_station_count : 0;
    const totalCount = eaCatchment ? eaCatchment.station_count : 0;

    let radarBarHtml = '';
    let coverageMeta = '';
    if (frameStats && frameStats[zoneId]) {
      const fs = frameStats[zoneId];
      const pcts = fs.tier_pcts;
      const segs = [
        { tier: 4, pct: pcts.torrential },
        { tier: 3, pct: pcts.heavy },
        { tier: 2, pct: pcts.moderate },
        { tier: 1, pct: pcts.light },
        { tier: 0, pct: pcts.dry }
      ];
      const barSegs = segs
        .filter((s) => s.pct > 0)
        .map((s) => `<span class="radar-seg-chunk" data-tier="${s.tier}" style="width:${s.pct}%;background:${RADAR_RATE_PALETTE[s.tier].hex};"></span>`)
        .join('');
      radarBarHtml = `
        <div class="radar-card-bar-wrap" aria-label="Radar intensity mix at ${frameTimeLabel} UTC: ${fs.wet_pct}% wet">
          <div class="radar-seg-bar">${barSegs}</div>
        </div>
      `;
      coverageMeta = `
        <div class="radar-card-coverage-row">
          <span class="radar-cov-badge is-replay-sync">At ${frameTimeLabel}: ${escapeHtml(fs.coverage_label)} (${fs.wet_pct.toFixed(0)}%)</span>
          <span class="radar-peak-rate">Up to ${escapeHtml(fs.max_tier_label)}</span>
        </div>
      `;
    } else if (radarCatchment) {
      const pcts = radarCatchment.tier_pcts || { dry: 100, light: 0, moderate: 0, heavy: 0, torrential: 0 };
      const segs = [
        { tier: 4, pct: pcts.torrential },
        { tier: 3, pct: pcts.heavy },
        { tier: 2, pct: pcts.moderate },
        { tier: 1, pct: pcts.light },
        { tier: 0, pct: pcts.dry }
      ];
      const barSegs = segs
        .filter((s) => s.pct > 0)
        .map((s) => `<span class="radar-seg-chunk" data-tier="${s.tier}" style="width:${s.pct}%;background:${RADAR_RATE_PALETTE[s.tier].hex};"></span>`)
        .join('');
      const trend = radarCatchment.trend_60m || { arrow: '→', label: 'Steady' };
      const nowPrefix = frameTimeLabel ? `Now (${frameTimeLabel}): ` : 'Now: ';
      radarBarHtml = `
        <div class="radar-card-bar-wrap" aria-label="Radar intensity mix: ${radarCatchment.wet_pct}% wet">
          <div class="radar-seg-bar">${barSegs}</div>
        </div>
      `;
      coverageMeta = `
        <div class="radar-card-coverage-row">
          <span class="radar-cov-badge">${nowPrefix}${escapeHtml(radarCatchment.coverage_label)} (${Number(radarCatchment.wet_pct || 0).toFixed(0)}%)</span>
          <span class="radar-trend-pill">${escapeHtml(trend.arrow)} ${escapeHtml(trend.label)}</span>
          <span class="radar-peak-rate">Peak ${Number(radarCatchment.peak_rate_mm_hr || 0).toFixed(1)} mm/h</span>
        </div>
      `;
    } else {
      const offlineMsg = activeCount > 0
        ? 'Radar offline — EA gauges live'
        : 'Radar offline — awaiting live EA gauges';
      coverageMeta = `
        <div class="radar-card-coverage-row">
          <span class="radar-cov-badge is-offline">${offlineMsg}</span>
        </div>
      `;
    }

    return `
      <button type="button" class="radar-catchment-card${isSelected ? ' is-selected' : ''}${isDimmed ? ' is-dimmed' : ''}"
              data-zone="${zoneId}" aria-pressed="${isSelected ? 'true' : 'false'}">
        <div class="radar-card-top">
          <span class="radar-card-title">${escapeHtml(def.display_label || def.label)}</span>
          <span class="radar-card-gauge-count">${activeCount}/${totalCount} gauges</span>
        </div>
        ${coverageMeta}
        ${radarBarHtml}
        <div class="radar-card-ea-metrics">
          <span><strong>${mean1h} mm</strong> <small>1h avg</small></span>
          <span><strong>${mean24h} mm</strong> <small>24h avg</small></span>
          <span><strong>${mean48h} mm</strong> <small>48h avg</small></span>
        </div>
      </button>
    `;
  }).join('');
}

/**
 * Builds the Option 3 Forecast +48h track HTML (right of the blue NOW divider on 24h view).
 * Refined Ghost Column (`#A78BFA` ~30% opacity from min->max + `#F0ABFC` top cap at max)
 * renders strictly ONLY when `point_count >= 2 && (max - min) >= 0.1` mm/h.
 * Uses `pt.mean_mm` (1-hour accumulation, equivalent to 1h mean mm/h) first so `min <= avg <= max`
 * always holds consistently against `min_mm` and `max_mm`.
 */
export function buildForecastTimelineColumns(series, maxRateScale, period) {
  if (!Array.isArray(series) || series.length === 0) return '';
  const scaleMax = Math.max(0.5, maxRateScale);
  const capped = series.slice(0, 48);
  const colsHtml = capped.map((pt, idx) => {
    const hasMeanMm = typeof pt?.mean_mm === 'number' && Number.isFinite(pt.mean_mm);
    const meanVal = hasMeanMm
      ? Math.max(0, pt.mean_mm)
      : (typeof pt?.mean_rate_mm_hr === 'number' && Number.isFinite(pt.mean_rate_mm_hr) ? Math.max(0, pt.mean_rate_mm_hr) : 0);
    const minVal = hasMeanMm && typeof pt?.min_mm === 'number' && Number.isFinite(pt.min_mm)
      ? Math.max(0, pt.min_mm)
      : meanVal;
    const maxVal = hasMeanMm && typeof pt?.max_mm === 'number' && Number.isFinite(pt.max_mm)
      ? Math.max(minVal, pt.max_mm)
      : meanVal;
    const ptCount = Number(pt?.point_count) || 0;
    const probPct = typeof pt?.max_prob_pct === 'number' && Number.isFinite(pt.max_prob_pct)
      ? Math.round(pt.max_prob_pct)
      : null;

    const meanPct = Math.max(meanVal > 0 ? 6 : 3, Math.min(100, Math.round((meanVal / scaleMax) * 100)));
    const showGhost = hasMeanMm && ptCount >= 2 && (maxVal - minVal) >= 0.1;
    const minPct = Math.max(0, Math.min(100, Math.round((minVal / scaleMax) * 100)));
    const maxPct = Math.max(minPct + 2, Math.min(100, Math.round((maxVal / scaleMax) * 100)));
    const ghostHeightPct = Math.max(2, maxPct - minPct);
    const tsLabel = formatFrameTimestamp(pt.timestamp, period);
    const rangeTxt = showGhost
      ? `Range across ${ptCount} points: ${minVal.toFixed(1)}–${maxVal.toFixed(1)} mm/h`
      : '';
    const probTxt = probPct !== null ? `${probPct}% chance` : '';
    const aria = [
      `${tsLabel} UTC forecast`,
      `avg ${meanVal.toFixed(1)} mm/h`,
      rangeTxt,
      probTxt
    ].filter(Boolean).join(', ');

    const ghostHtml = showGhost
      ? `<span class="forecast-ghost-col" style="bottom:${minPct}%;height:${ghostHeightPct}%;" aria-hidden="true"><span class="forecast-ghost-cap"></span></span>`
      : '';

    return `<button type="button" class="timeline-bar-col is-forecast" data-ts="${escapeHtml(pt.timestamp)}" data-lead-h="${idx + 1}" data-avg="${meanVal.toFixed(1)}" data-min="${minVal.toFixed(1)}" data-max="${maxVal.toFixed(1)}" data-pt-count="${ptCount}" data-has-ghost="${showGhost ? 'true' : 'false'}" data-prob="${probPct !== null ? probPct : ''}" aria-label="${escapeHtml(aria)}">${ghostHtml}<span class="timeline-forecast-bar" style="height:${meanPct}%;"></span></button>`;
  }).join('');

  const spacerCount = Math.max(0, 48 - capped.length);
  const spacersHtml = spacerCount > 0
    ? '<span class="timeline-bar-col is-forecast-spacer" aria-hidden="true"></span>'.repeat(spacerCount)
    : '';
  return colsHtml + spacersHtml;
}

/**
 * Renders Section 2: Rainfall Over Time dual-strip (Radar coverage + EA gauge mean)
 * with continuous `-24h -> NOW -> +48h` Met Office forecast bridge on live `24h` view.
 */
function buildRainfallTimelineHtml(payload, activeZone, forecastData = null) {
  const radar = payload.radar;
  const radarLive = radar && !radar.is_stale;
  const zoneIds = activeZone === 'all' ? ZONE_ORDER : [activeZone];
  const scopeLabel = activeZone === 'all'
    ? 'All Somerset (14 gauges)'
    : `${RAINFALL_CATCHMENT_ZONES[activeZone]?.pill_label || activeZone}`;

  const forecastSeriesSrc = (payload.period === '24h' && forecastData && forecastData.status !== 'unavailable')
    ? (activeZone !== 'all' && forecastData.zones?.[activeZone]?.hourly_series
      ? forecastData.zones[activeZone].hourly_series
      : forecastData.basin?.hourly_series)
    : null;
  const hasForecastTrack = Array.isArray(forecastSeriesSrc) && forecastSeriesSrc.length > 0;
  const forecastSeries = hasForecastTrack ? forecastSeriesSrc.slice(0, 48) : [];

  // Build EA gauge mean buckets from active stations in scope
  const scopedStations = (payload.stations || []).filter(
    (s) => !s.is_stale && zoneIds.includes(s.catchment)
  );
  const bucketMap = new Map();
  for (const st of scopedStations) {
    const pts = Array.isArray(st.series) && st.series.length > 0 ? st.series : (st.series_15min || []);
    for (const pt of pts) {
      let b = bucketMap.get(pt.timestamp);
      if (!b) {
        b = { timestamp: pt.timestamp, sum: 0, count: 0 };
        bucketMap.set(pt.timestamp, b);
      }
      b.sum += Number(pt.rainfall_mm || 0);
      b.count++;
    }
  }
  const eaBuckets = Array.from(bucketMap.values())
    .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
    .map((b) => ({
      timestamp: b.timestamp,
      mean_mm: b.count > 0 ? Number((b.sum / b.count).toFixed(2)) : 0
    }));

  const maxEaMm = Math.max(0.5, ...eaBuckets.map((b) => b.mean_mm));
  const rateScaleFactor = 60 / Math.max(15, payload.bucket_minutes || 15);
  const maxObservedRate = Math.max(0.5, ...eaBuckets.map((b) => b.mean_mm * rateScaleFactor));
  const maxForecastRate = hasForecastTrack
    ? Math.max(
        0.5,
        ...forecastSeries.map((pt) => {
          const avg = typeof pt?.mean_mm === 'number' && Number.isFinite(pt.mean_mm)
            ? pt.mean_mm
            : Number(pt?.mean_rate_mm_hr || 0);
          return Math.max(avg, Number(pt?.max_mm || 0));
        })
      )
    : 0.5;
  const sharedRateMax = Math.max(maxObservedRate, maxForecastRate, 0.5);

  // Build radar coverage strip aligned by timestamp
  let radarStripHtml = '';
  if (radarLive) {
    const radarBucketMap = new Map();
    for (const z of zoneIds) {
      const pts = radar.catchments?.[z]?.series || [];
      for (const pt of pts) {
        let b = radarBucketMap.get(pt.timestamp);
        if (!b) {
          b = { timestamp: pt.timestamp, wetSum: 0, rateSum: 0, peakMax: 0, count: 0 };
          radarBucketMap.set(pt.timestamp, b);
        }
        b.wetSum += Number(pt.wet_pct || 0);
        b.rateSum += Number(pt.mean_rate_mm_hr || 0);
        if (pt.peak_rate_mm_hr > b.peakMax) b.peakMax = pt.peak_rate_mm_hr;
        b.count++;
      }
    }
    const radarBuckets = Array.from(radarBucketMap.values())
      .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

    if (radarBuckets.length > 0) {
      const bars = radarBuckets.map((b, idx) => {
        const wetPct = b.count > 0 ? b.wetSum / b.count : 0;
        const avgRate = b.count > 0 ? b.rateSum / b.count : 0;
        const tier = classifyRateTier(avgRate);
        const hPct = Math.max(6, Math.round(wetPct));
        const hex = RADAR_RATE_PALETTE[tier].hex;
        return `<button type="button" class="timeline-bar-col" data-ts="${escapeHtml(b.timestamp)}" data-idx="${idx}" data-wet="${wetPct.toFixed(0)}" data-rate="${avgRate.toFixed(1)}" data-peak="${b.peakMax.toFixed(1)}" aria-label="${formatFrameTimestamp(b.timestamp, payload.period)} UTC: ${wetPct.toFixed(0)}% wet, avg ${avgRate.toFixed(1)} mm/h"><span class="timeline-bar-fill" style="height:${hPct}%;background:${hex};"></span></button>`;
      }).join('');

      radarStripHtml = hasForecastTrack
        ? `
        <div class="timeline-strip-row">
          <div class="timeline-strip-label">
            <span>Radar coverage (%)</span>
            <small>Hover or tap bars to replay map ↑</small>
          </div>
          <div class="timeline-continuous-wrap is-radar-paired">
            <div class="timeline-bars-track timeline-past-track" id="radar-timeline-track">
              ${bars}
            </div>
            <div class="timeline-now-seam is-paired-seam" aria-hidden="true"></div>
            <div class="timeline-observed-only-slot" aria-hidden="true">
              <span>Radar is past-only (no forecast radar)</span>
            </div>
          </div>
        </div>
        `
        : `
        <div class="timeline-strip-row">
          <div class="timeline-strip-label">
            <span>Radar coverage (%)</span>
            <small>Hover or tap bars to replay map ↑</small>
          </div>
          <div class="timeline-bars-track" id="radar-timeline-track">
            ${bars}
            <div class="timeline-now-marker" title="Now (latest observation)"><span>Now</span></div>
          </div>
        </div>
        `;
    }
  }

  const eaBars = eaBuckets.length > 0
    ? eaBuckets.map((b) => {
      const rateApprox = b.mean_mm * rateScaleFactor;
      const denom = hasForecastTrack ? sharedRateMax : maxEaMm;
      const valForHeight = hasForecastTrack ? rateApprox : b.mean_mm;
      const hPct = Math.max(valForHeight > 0 ? 10 : 4, Math.min(100, Math.round((valForHeight / denom) * 100)));
      const tier = classifyRateTier(rateApprox);
      const hex = RADAR_RATE_PALETTE[tier].hex;
      return `<button type="button" class="timeline-bar-col is-ea" data-ts="${escapeHtml(b.timestamp)}" data-mm="${b.mean_mm.toFixed(2)}" aria-label="${formatFrameTimestamp(b.timestamp, payload.period)} UTC: ${b.mean_mm.toFixed(2)} mm"><span class="timeline-bar-fill" style="height:${hPct}%;background:${hex};"></span></button>`;
    }).join('')
    : '<p class="timeline-empty-note">No recent EA gauge readings in this window.</p>';

  const nowChipText = hasForecastTrack
    ? 'Past 24h observed · Next 48h forecast'
    : 'Observations up to Now';
  const subtitleText = hasForecastTrack
    ? 'Observed Past 24h (EA gauges & 1 km radar) bridged continuously with Met Office 48h forecast.'
    : 'Synchronised Met Office radar coverage and Environment Agency rain gauge averages.';

  const eaTrackHtml = hasForecastTrack
    ? `
      <div class="timeline-continuous-wrap">
        <div class="timeline-bars-track timeline-past-track" id="ea-timeline-track">
          ${eaBars}
        </div>
        <div class="timeline-now-seam" aria-hidden="true"><span>NOW</span></div>
        <div class="timeline-bars-track timeline-forecast-track" id="forecast-timeline-track">
          ${buildForecastTimelineColumns(forecastSeries, sharedRateMax, payload.period)}
        </div>
      </div>
      <div class="timeline-continuous-axis" aria-hidden="true">
        <span class="t-axis-obs">
          <span class="t-tick-start">-24h</span>
          <span class="t-tick-mid">-12h</span>
        </span>
        <span class="t-axis-now">NOW</span>
        <span class="t-axis-fc">
          <span class="t-tick-6h">+6h</span>
          <span class="t-tick-24h">+24h</span>
          <span class="t-tick-48h">+48h</span>
        </span>
      </div>
      <div class="timeline-continuous-legend">
        <span class="timeline-leg-item"><i class="t-leg-swatch is-solid"></i>Past 24h measured (solid)</span>
        <span class="timeline-leg-item"><i class="t-leg-swatch is-hatched"></i>Next 48h forecast (hatched)</span>
        <span class="timeline-leg-item"><i class="t-leg-swatch is-ghost"></i>Min–max spread across catchment (cap = wettest point)</span>
        <span class="timeline-leg-attr">Powered by Met Office data</span>
      </div>
    `
    : `
      <div class="timeline-bars-track" id="ea-timeline-track">
        ${eaBars}
        <div class="timeline-now-marker" title="Now (latest observation)"><span>Now</span></div>
      </div>
    `;

  return `
    <section class="radar-panel-card radar-timeline-section" id="radar-timeline-section" aria-label="Rainfall over time">
        <div class="radar-section-head">
        <div>
          <h2 class="radar-section-title">Rainfall over time — ${escapeHtml(scopeLabel)}</h2>
          <p class="radar-section-subtitle">${escapeHtml(subtitleText)}</p>
        </div>
        <div class="timeline-head-chips">
          ${radarLive ? '<span class="timeline-scrub-hint-pill" aria-hidden="true">↔ Hover or tap bars to replay map ↑</span>' : ''}
          <span class="timeline-now-chip">${escapeHtml(nowChipText)}</span>
        </div>
      </div>
      ${radarStripHtml}
      <div class="timeline-strip-row">
        <div class="timeline-strip-label">
          <span>${hasForecastTrack ? 'Past 24h / +48h' : 'EA rain gauges (mm)'}</span>
          <small>${hasForecastTrack ? 'Observed mm vs. forecast mm/h' : `Bucket: ${escapeHtml(payload.bucket_label || '15m')}`}</small>
        </div>
        <div class="timeline-strip-content">
          ${eaTrackHtml}
        </div>
      </div>
      <div class="radar-readout-bar" id="timeline-readout-bar" role="status" aria-live="polite">
        ${hasForecastTrack ? 'Hover or tap any observed bar to replay the 1 km grid, or any forecast bar to inspect the +48h range and rain chance.' : 'Hover or tap any time bar above to inspect radar coverage and replay the 1 km grid.'}
      </div>
    </section>
  `;
}

function buildGroundWetnessHeroHtml(saturation) {
  const sat = (saturation && typeof saturation === 'object') ? saturation : null;
  const days = sat ? (Number(sat.window_days_available) || 0) : 0;
  const isColdStart = !sat || sat.is_cold_start || typeof sat.api_30_mm !== 'number' || !Number.isFinite(sat.api_30_mm);

  const meterSegmentsHtml = `
    <div class="wetness-meter-wrap" aria-label="30-day weighted rainfall 4-tier scale">
      <div class="wetness-meter-bar">
        <span class="wetness-seg wetness-seg-dry" style="width:25%"></span>
        <span class="wetness-seg wetness-seg-moist" style="width:25%"></span>
        <span class="wetness-seg wetness-seg-saturated" style="width:20%"></span>
        <span class="wetness-seg wetness-seg-waterlogged" style="width:30%"></span>
        ${!isColdStart ? `<span class="wetness-meter-marker" style="left:${Math.max(1.5, Math.min(98.5, (sat.api_30_mm / 100) * 100)).toFixed(1)}%;" title="API₃₀ ${sat.api_30_mm.toFixed(1)} mm"></span>` : ''}
      </div>
      <div class="wetness-meter-labels">
        <span class="wetness-lbl-item"><i class="wetness-lbl-dot" style="background:${API30_REGIMES.DRY.color_hex};"></i>0–25 Light</span>
        <span class="wetness-lbl-item"><i class="wetness-lbl-dot" style="background:${API30_REGIMES.MOIST.color_hex};"></i>25–50 Moderate</span>
        <span class="wetness-lbl-item"><i class="wetness-lbl-dot" style="background:${API30_REGIMES.SATURATED.color_hex};"></i>50–70 Heavy</span>
        <span class="wetness-lbl-item"><i class="wetness-lbl-dot" style="background:${API30_REGIMES.WATERLOGGED.color_hex};"></i>70+ Sustained wet</span>
      </div>
    </div>
  `;

  if (isColdStart) {
    const u52108 = sat?.upland_baseflow_context?.upper_tone_52108;
    const u52116 = sat?.upland_baseflow_context?.upper_parrett_52116;
    const base52108 = u52108?.baseline_mAOD ?? API30_CONFIG.upland_baseflow_benchmarks['52108'].baseline_mAOD;
    const base52116 = u52116?.baseline_mAOD ?? API30_CONFIG.upland_baseflow_benchmarks['52116'].baseline_mAOD;
    const tText = typeof u52108?.stage_mAOD === 'number'
      ? `52108 ${u52108.stage_mAOD.toFixed(2)}m (base ${base52108.toFixed(2)}m)`
      : `52108 base ${base52108.toFixed(2)}m`;
    const pText = typeof u52116?.stage_mAOD === 'number'
      ? `52116 ${u52116.stage_mAOD.toFixed(2)}m (base ${base52116.toFixed(2)}m)`
      : `52116 base ${base52116.toFixed(2)}m`;

    return `
      <div class="history-wetness-hero sponge-partial" id="history-ground-wetness-hero">
        <div class="history-wetness-top">
          <div class="history-wetness-heading">
            <span class="history-wetness-kicker">${renderJargonTerm('Catchment Sponge', '30-Day Weighted Rainfall')}</span>
            <span class="sponge-regime-pill sponge-partial">🕒 Partial (${days}/30d)</span>
          </div>
          <div class="history-wetness-readout">
            <strong>API₃₀ Awaiting 7+ days</strong>
            <span>${days}/30d observed</span>
          </div>
        </div>
        <p class="history-wetness-desc">API₃₀ requires 7+ valid days (${days}/30d available) • Paired with upland baseflow (${escapeHtml(tText)} • ${escapeHtml(pText)})</p>
        <p class="history-wetness-caveat">Prior observed rainfall index only (does not measure soil moisture or evaporation) — not a flood forecast or warning.</p>
        ${meterSegmentsHtml}
      </div>
    `;
  }

  const regimeMeta = classifyApi30Regime(sat.api_30_mm);
  const covText = sat.is_normalized
    ? `${days}/30d observed (normalized)`
    : `${days}/30d observed`;

  return `
    <div class="history-wetness-hero ${escapeHtml(regimeMeta.badge_class)}" id="history-ground-wetness-hero">
      <div class="history-wetness-top">
        <div class="history-wetness-heading">
          <span class="history-wetness-kicker">${renderJargonTerm('Catchment Sponge', '30-Day Weighted Rainfall')}</span>
          <span class="sponge-regime-pill ${escapeHtml(regimeMeta.badge_class)}">${escapeHtml(regimeMeta.icon)} ${escapeHtml(regimeMeta.label)}</span>
        </div>
        <div class="history-wetness-readout">
          <strong>API₃₀ ${sat.api_30_mm.toFixed(1)} mm</strong>
          <span>${escapeHtml(covText)}</span>
        </div>
      </div>
      <p class="history-wetness-desc">${escapeHtml(regimeMeta.description)} • Age-weighted EA rain gauge average (10%/day decay)</p>
      <p class="history-wetness-caveat">Prior observed rainfall index only (does not measure soil moisture or evaporation) — not a flood forecast or warning.</p>
      ${meterSegmentsHtml}
    </div>
  `;
}

function buildApi30CurveRowHtml(saturation, gaugeHist) {
  const rawSeries = Array.isArray(saturation?.daily_series) ? saturation.daily_series : null;
  const fallbackDates = (gaugeHist?.tone_upland || []).map(c => c?.date || '');
  const points = rawSeries && rawSeries.length === 30
    ? rawSeries
    : Array.from({ length: 30 }, (_, i) => ({
      date: fallbackDates[i] || '',
      basin_rain_mm: null,
      api_30_mm: null,
      regime: null,
      is_cold_start: true
    }));

  const validVals = points
    .map(p => (typeof p?.api_30_mm === 'number' && Number.isFinite(p.api_30_mm) ? p.api_30_mm : null))
    .filter(v => v !== null);
  const maxVal = validVals.length > 0 ? Math.max(...validVals) : 0;
  const yMax = Math.max(100, Math.ceil((maxVal + 10) / 10) * 10);
  const svgW = 600;
  const svgH = 72;
  const padTop = 6;
  const drawH = 60;
  const yFor = (val) => padTop + (1 - Math.max(0, Math.min(yMax, val)) / yMax) * drawH;
  const xFor = (idx) => ((idx + 0.5) / 30) * svgW;

  let linePath = '';
  let areaPath = '';
  let run = [];
  const flushRun = () => {
    if (run.length === 0) return;
    linePath += run.map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' ');
    const baseY = (padTop + drawH).toFixed(1);
    areaPath += `M${run[0].x.toFixed(1)},${baseY} ` +
      run.map(pt => `L${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' ') +
      ` L${run[run.length - 1].x.toFixed(1)},${baseY} Z `;
    run = [];
  };

  for (let i = 0; i < points.length; i++) {
    const val = points[i]?.api_30_mm;
    if (typeof val === 'number' && Number.isFinite(val)) {
      run.push({ x: xFor(i), y: yFor(val) });
    } else {
      flushRun();
    }
  }
  flushRun();

  const guides = [
    { val: 25, color: API30_REGIMES.MOIST.color_hex, label: '25' },
    { val: 50, color: API30_REGIMES.SATURATED.color_hex, label: '50' },
    { val: 70, color: API30_REGIMES.WATERLOGGED.color_hex, label: '70' }
  ];
  const guideLinesSvg = guides.map((g) => {
    const y = yFor(g.val).toFixed(1);
    return `<line x1="0" y1="${y}" x2="${svgW}" y2="${y}" stroke="${g.color}" stroke-width="1" stroke-opacity="0.7" stroke-dasharray="4 3" vector-effect="non-scaling-stroke" />`;
  }).join('');
  const guideLabelsHtml = guides.map((g) => {
    const topPct = ((yFor(g.val) / svgH) * 100).toFixed(1);
    return `<span class="history-api30-guide-lbl" style="top:${topPct}%;color:${g.color};">${g.label}</span>`;
  }).join('');

  const colsHtml = points.map((pt, i) => {
    const dateLabel = formatShortDate(pt?.date || '');
    const rainVal = (typeof pt?.basin_rain_mm === 'number' && Number.isFinite(pt.basin_rain_mm))
      ? `${pt.basin_rain_mm.toFixed(1)} mm`
      : 'No gauge archive';
    const hasApi = typeof pt?.api_30_mm === 'number' && Number.isFinite(pt.api_30_mm);
    const ptMeta = hasApi ? classifyApi30Regime(pt.api_30_mm) : null;
    const apiText = hasApi
      ? `${ptMeta.label} (${pt.api_30_mm.toFixed(1)} mm)`
      : 'Partial (cold start)';
    const dotTopPct = hasApi ? ((yFor(pt.api_30_mm) / svgH) * 100).toFixed(2) : null;
    const dotHtml = dotTopPct !== null
      ? `<span class="history-api30-dot" style="top:${dotTopPct}%;background:${ptMeta.color_hex};"></span>`
      : '';
    return `<button type="button" class="history-api30-col" data-day-idx="${i}" data-date="${escapeHtml(dateLabel)}" data-rain="${escapeHtml(rainVal)}" data-api30="${escapeHtml(apiText)}" aria-label="${escapeHtml(`${dateLabel || `Day ${i + 1}`}: EA Gauges ${rainVal}, Weighted Rain API₃₀ ${apiText}`)}">${dotHtml}</button>`;
  }).join('');

  return `
    <div class="history-catchment-row history-api30-curve-row">
      <div class="history-row-label">
        <strong>Recent Rain Load</strong>
        <small>Daily API₃₀ (0–${yMax} mm)</small>
      </div>
      <div class="history-tracks-stack">
        <div class="history-track-line history-api30-track-line">
          <span class="history-track-tag">API₃₀</span>
          <div class="history-api30-chart-wrap" id="history-api30-chart">
            <svg class="history-api30-svg" viewBox="0 0 ${svgW} ${svgH}" preserveAspectRatio="none" aria-hidden="true">
              ${guideLinesSvg}
              ${areaPath ? `<path d="${areaPath.trim()}" fill="rgba(129, 140, 248, 0.14)" />` : ''}
              ${linePath ? `<path d="${linePath.trim()}" fill="none" stroke="#e0e7ff" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke" />` : ''}
            </svg>
            ${guideLabelsHtml}
            <div class="history-api30-cols" role="group" aria-label="Daily 30-day weighted rainfall curve">${colsHtml}</div>
          </div>
        </div>
      </div>
    </div>
  `;
}

function formatBoreholeDelta(deltaM, windowLabel) {
  if (typeof deltaM !== 'number' || !Number.isFinite(deltaM)) {
    return `${windowLabel}: N/A`;
  }
  const sign = deltaM > 0 ? '+' : '';
  return `${windowLabel}: ${sign}${deltaM.toFixed(2)} m`;
}

function formatBoreholeBandMeta(rangeBand) {
  if (rangeBand === 'ABOVE_TYPICAL') return { label: 'Above typical', cls: 'borehole-band-above' };
  if (rangeBand === 'WITHIN_TYPICAL') return { label: 'Within typical', cls: 'borehole-band-within' };
  if (rangeBand === 'BELOW_TYPICAL') return { label: 'Below typical', cls: 'borehole-band-below' };
  return { label: 'Awaiting sync', cls: 'borehole-band-unavailable' };
}

function buildGroundObservationsHtml(soilContext) {
  const rawSites = Array.isArray(soilContext?.cosmos_uk?.sites) ? soilContext.cosmos_uk.sites : [];
  const allowedIds = ['NWYKE', 'SYDLG'];
  const siteById = new Map();
  for (const s of rawSites) {
    if (s && allowedIds.includes(s.site_id)) {
      siteById.set(s.site_id, s);
    }
  }

  const cosmosDefaults = [
    { site_id: 'NWYKE', display: 'NWYKE — North Wyke (Devon clay)' },
    { site_id: 'SYDLG', display: 'SYDLG — Sydling (Dorset chalk hills)' }
  ];

  const cosmosCardsHtml = cosmosDefaults.map(({ site_id, display }) => {
    const s = siteById.get(site_id);
    const vwcText = (s && typeof s.latest_vwc_pct === 'number' && Number.isFinite(s.latest_vwc_pct))
      ? `${s.latest_vwc_pct.toFixed(1)}% VWC`
      : 'VWC awaiting sync';
    const peText = (s && typeof s.latest_pe_mm_day === 'number' && Number.isFinite(s.latest_pe_mm_day))
      ? `PE ${s.latest_pe_mm_day.toFixed(1)} mm/day`
      : 'PE N/A';
    const obsDate = s?.latest_vwc_date
      ? s.latest_vwc_date.slice(0, 10)
      : (s?.latest_observed_date ? s.latest_observed_date.slice(0, 10) : null);
    const statusText = s
      ? (obsDate ? `${obsDate}${s.is_stale ? ' (cached)' : ''}` : 'Awaiting daily sync')
      : 'Awaiting daily sync';

    return `
      <div class="ground-obs-item" data-cosmos-site="${escapeHtml(site_id)}">
        <div class="ground-obs-item-name">${escapeHtml(display)}</div>
        <div class="ground-obs-item-metrics">
          <strong>${escapeHtml(vwcText)}</strong>
          <span>•</span>
          <span>${escapeHtml(peText)}</span>
          <span class="ground-obs-item-date">${escapeHtml(statusText)}</span>
        </div>
      </div>
    `;
  }).join('');

  const rawBoreholes = Array.isArray(soilContext?.dorset_boreholes?.stations)
    ? soilContext.dorset_boreholes.stations
    : [];
  const boreholeById = new Map();
  for (const b of rawBoreholes) {
    if (b && b.station_id) boreholeById.set(String(b.station_id), b);
  }
  const boreholeDefaults = [
    { station_id: '44239', name: 'Kingston Russell' },
    { station_id: '44240', name: 'Delcombe Wood' },
    { station_id: '44237', name: 'Dickley Down' },
    { station_id: '44236', name: 'Doles Ash' }
  ];

  const boreholeCardsHtml = boreholeDefaults.map(({ station_id, name }) => {
    const b = boreholeById.get(station_id);
    const displayName = b?.name || name;
    const levelText = (b && typeof b.level_mAOD === 'number' && Number.isFinite(b.level_mAOD))
      ? `${b.level_mAOD.toFixed(2)} mAOD`
      : 'Awaiting sync';
    const delta24h = formatBoreholeDelta(b?.delta_24h_m, '24h');
    const delta7d = formatBoreholeDelta(b?.delta_7d_m, '7d');
    const band = formatBoreholeBandMeta(b?.range_band);
    const typicalText = (typeof b?.typical_range_low_mAOD === 'number' && typeof b?.typical_range_high_mAOD === 'number')
      ? `Typical: ${b.typical_range_low_mAOD.toFixed(1)}–${b.typical_range_high_mAOD.toFixed(1)} mAOD`
      : 'Typical range via EA Groundwater';

    return `
      <div class="ground-obs-item" data-borehole-id="${escapeHtml(station_id)}">
        <div class="ground-obs-item-head">
          <span class="ground-obs-item-name">${escapeHtml(displayName)} <code>${escapeHtml(station_id)}</code></span>
          <span class="borehole-band-pill ${escapeHtml(band.cls)}">${escapeHtml(band.label)}</span>
        </div>
        <div class="ground-obs-item-metrics">
          <strong>${escapeHtml(levelText)}</strong>
          <span>•</span>
          <span>${escapeHtml(delta24h)}</span>
          <span>•</span>
          <span>${escapeHtml(delta7d)}</span>
        </div>
        <div class="ground-obs-item-sub">${escapeHtml(typicalText)}${b?.is_stale ? ' (cached)' : ''}</div>
      </div>
    `;
  }).join('');

  return `
    <div class="ground-observations-grid" id="history-ground-observations" role="region" aria-label="Ground Observations: Soil Moisture and Chalk Boreholes">
      <section class="ground-obs-card ground-obs-cosmos" aria-label="Direct Soil Moisture UKCEH COSMOS-UK">
        <div class="ground-obs-header">
          <h3>🌱 Direct Soil Moisture <small>(UKCEH COSMOS-UK, OGL v3.0)</small></h3>
          <span class="rainfall-cosmos-tag">TADHM excluded</span>
        </div>
        <div class="ground-obs-list">${cosmosCardsHtml}</div>
        <p class="ground-obs-caveat">
          Last 10 days unchecked / subject to routine UKCEH weekly quality control checks • Contains UKCEH COSMOS-UK data &copy; UK Centre for Ecology and Hydrology, NERC NE/R016429/1 (UK-SCAPE, OGL v3.0).
        </p>
      </section>
      <section class="ground-obs-card ground-obs-boreholes" aria-label="EA Dorset Chalk Boreholes">
        <div class="ground-obs-header">
          <h3>🪨 EA Dorset Chalk Boreholes <small>(Wessex Chalk, OGL v3.0)</small></h3>
          <span class="rainfall-cosmos-tag">Upper Parrett &amp; Yeo</span>
        </div>
        <div class="ground-obs-borehole-grid">${boreholeCardsHtml}</div>
        <p class="ground-obs-caveat">
          Ambient upper-catchment groundwater head (mAOD) vs EA typical range • Contains Environment Agency data &copy; Crown copyright and database right 2026 (OGL v3.0).
        </p>
      </section>
    </div>
  `;
}

/**
 * Renders Section 3: 30-Day Rainfall History & Ground Wetness (30d daily / 90d weekly
 * toggle, 4-tier Ground Wetness meter, paired 2-track Radar + Gauges rows, aligned
 * daily API_30 curve, and 2-column COSMOS-UK + Dorset Chalk Boreholes sub-panel).
 */
function buildRainfallHistoryHtml(payload, activeZone) {
  const mode = state.historyMode; // '30d' | '90d'
  const is90d = mode === '90d';
  const radar = payload.radar;
  const gaugeHist = is90d ? payload.gauge_history_90d_weekly : payload.gauge_history_30d;
  const radarHist = radar ? (is90d ? radar.history_90d_weekly : radar.history_30d) : null;
  const totalsByZone = payload.gauge_period_totals || {};
  const saturation = payload.catchment_saturation || null;
  const satZones = (saturation && saturation.zones) || {};

  const zoneIds = activeZone === 'all' ? ZONE_ORDER : [activeZone];
  let sum7d = 0;
  let sumWindow = 0;
  let maxWetDays = 0;
  let peakZoneLabel = '—';
  let peakZoneMm = -1;

  for (const z of zoneIds) {
    const t = totalsByZone[z] || { mean_7d_mm: 0, mean_30d_mm: 0, mean_90d_mm: 0, wet_days_30d: 0, wet_days_90d: 0 };
    const winMm = is90d ? t.mean_90d_mm : t.mean_30d_mm;
    sum7d += t.mean_7d_mm;
    sumWindow += winMm;
    const wd = is90d ? t.wet_days_90d : t.wet_days_30d;
    if (wd > maxWetDays) maxWetDays = wd;
    if (winMm > peakZoneMm) {
      peakZoneMm = winMm;
      peakZoneLabel = RAINFALL_CATCHMENT_ZONES[z]?.pill_label || z;
    }
  }
  const avg7d = (sum7d / zoneIds.length).toFixed(1);
  const avgWindow = (sumWindow / zoneIds.length).toFixed(1);

  const keyItems = DAILY_SOAK_PALETTE.map((p) => {
    const rangeTxt = is90d ? p.weekly_range : p.daily_range;
    const isPinned = state.pinnedSoakTier === p.tier;
    return `
      <button type="button" class="radar-key-chip soak-key-chip${isPinned ? ' is-pinned' : ''}" data-soak-tier="${p.tier}" aria-pressed="${isPinned ? 'true' : 'false'}">
        <span class="radar-key-swatch" style="background:${p.hex};"></span>
        <span>${escapeHtml(p.label)} <small>(${escapeHtml(rangeTxt)})</small></span>
      </button>
    `;
  }).join('');

  const rowsHtml = ZONE_ORDER.map((zoneId) => {
    const def = RAINFALL_CATCHMENT_ZONES[zoneId];
    const isDimmed = activeZone !== 'all' && activeZone !== zoneId;
    const gCells = gaugeHist?.[zoneId] || [];
    const rCells = radarHist?.[zoneId] || [];
    const count = Math.max(gCells.length, rCells.length, is90d ? 13 : 30);

    const radarCellsHtml = [];
    const gaugeCellsHtml = [];

    for (let i = 0; i < count; i++) {
      const rCell = rCells[i];
      const gCell = gCells[i];
      const dateLabel = is90d
        ? (gCell ? `${formatShortDate(gCell.week_start)} – ${formatShortDate(gCell.week_end)}` : '')
        : formatShortDate(gCell?.date || rCell?.date || '');

      const rTier = rCell && rCell.soak_tier !== null ? rCell.soak_tier : null;
      const rHex = rTier !== null ? DAILY_SOAK_PALETTE[rTier].hex : '#1e293b';
      const rVal = rCell && rCell.est_mm !== null ? `${rCell.est_mm.toFixed(1)} mm` : 'No radar archive';
      const rDim = state.pinnedSoakTier !== null && rTier !== state.pinnedSoakTier;

      const gTier = gCell && gCell.soak_tier !== null ? gCell.soak_tier : null;
      const gHex = gTier !== null ? DAILY_SOAK_PALETTE[gTier].hex : '#1e293b';
      const gVal = gCell && gCell.mean_mm !== null ? `${gCell.mean_mm.toFixed(1)} mm` : 'No gauge archive';
      const gDim = state.pinnedSoakTier !== null && gTier !== state.pinnedSoakTier;
      const gHasBurst = Boolean(gCell && (gCell.has_heavy_burst || (typeof gCell.peak_1h_mm === 'number' && gCell.peak_1h_mm >= 5.0)));
      const gPeak1hStr = gCell && typeof gCell.peak_1h_mm === 'number' && Number.isFinite(gCell.peak_1h_mm)
        ? gCell.peak_1h_mm.toFixed(1)
        : '';
      const gPeak1hStation = gCell?.peak_1h_station ? String(gCell.peak_1h_station) : '';
      const gMaxGaugeStr = gCell && typeof gCell.max_gauge_mm === 'number' && Number.isFinite(gCell.max_gauge_mm)
        ? gCell.max_gauge_mm.toFixed(1)
        : '';
      const gMaxGaugeStation = gCell?.max_gauge_station ? String(gCell.max_gauge_station) : '';
      const gRep = (gCell && typeof gCell.reporting_gauges === 'number') ? gCell.reporting_gauges : '';
      const gTot = (gCell && typeof gCell.total_gauges === 'number') ? gCell.total_gauges : '';

      let gAriaLabel = `${dateLabel}: ${gVal}`;
      if (gCell && gCell.mean_mm !== null) {
        const parts = [`${dateLabel}: ${gVal} mean`];
        if (gMaxGaugeStr) {
          parts.push(`max gauge ${gMaxGaugeStr} mm${gMaxGaugeStation ? ` at ${gMaxGaugeStation}` : ''}`);
        }
        if (gPeak1hStr) {
          parts.push(`peak 1h ${gPeak1hStr} mm/h${gPeak1hStation ? ` at ${gPeak1hStation}` : ''}${gHasBurst ? ' — heavy 1h burst' : ''}`);
        }
        gAriaLabel = parts.join(', ');
      } else if (gTot !== '') {
        gAriaLabel = `${dateLabel}: No gauge archive (${gRep === '' ? 0 : gRep}/${gTot} gauges reporting)`;
      }

      radarCellsHtml.push(
        `<span class="soak-tile${rTier === null ? ' is-nodata' : ''}${rDim ? ' is-tier-dimmed' : ''}" data-day-idx="${i}" data-soak-tier="${rTier ?? -1}" data-zone="${zoneId}" data-track="Radar" data-date="${escapeHtml(dateLabel)}" data-val="${escapeHtml(rVal)}" style="background:${rHex};"></span>`
      );
      gaugeCellsHtml.push(
        `<span class="soak-tile${gTier === null ? ' is-nodata' : ''}${gDim ? ' is-tier-dimmed' : ''}${gHasBurst ? ' has-rain-burst' : ''}" data-day-idx="${i}" data-soak-tier="${gTier ?? -1}" data-zone="${zoneId}" data-track="EA Gauges" data-date="${escapeHtml(dateLabel)}" data-val="${escapeHtml(gVal)}" data-peak-1h="${escapeHtml(gPeak1hStr)}" data-peak-1h-station="${escapeHtml(gPeak1hStation)}" data-max-gauge="${escapeHtml(gMaxGaugeStr)}" data-max-gauge-station="${escapeHtml(gMaxGaugeStation)}" data-reporting-gauges="${escapeHtml(String(gRep))}" data-total-gauges="${escapeHtml(String(gTot))}" data-has-burst="${gHasBurst ? 'true' : 'false'}" aria-label="${escapeHtml(gAriaLabel)}" style="background:${gHex};">${gHasBurst ? '<span class="soak-burst-pip" aria-hidden="true"></span>' : ''}</span>`
      );
    }

    const zSat = satZones[zoneId] || null;
    let zoneWetnessHtml = '';
    if (zSat && typeof zSat === 'object') {
      const zDays = Number(zSat.observed_days) || 0;
      if (zSat.is_cold_start || typeof zSat.api_30_mm !== 'number' || !Number.isFinite(zSat.api_30_mm)) {
        zoneWetnessHtml = `<span class="history-zone-wetness sponge-partial" title="Partial 30-day rainfall archive (${zDays}/30 valid days)">30d Rain: Partial (${zDays}/30d)</span>`;
      } else {
        const zMeta = classifyApi30Regime(zSat.api_30_mm);
        zoneWetnessHtml = `<span class="history-zone-wetness ${escapeHtml(zMeta.badge_class)}" title="${escapeHtml(zMeta.display_label)} (API₃₀ ${zSat.api_30_mm.toFixed(1)} mm)">30d Rain: ${escapeHtml(zMeta.label)} · ${zSat.api_30_mm.toFixed(1)} mm</span>`;
      }
    }

    return `
      <div class="history-catchment-row${isDimmed ? ' is-dimmed' : ''}" data-zone="${zoneId}">
        <div class="history-row-label">
          <strong>${escapeHtml(def.pill_label || def.short_label)}</strong>
          <small>${is90d ? `${(totalsByZone[zoneId]?.mean_90d_mm ?? 0).toFixed(0)} mm` : `${(totalsByZone[zoneId]?.mean_30d_mm ?? 0).toFixed(0)} mm`}</small>
          ${zoneWetnessHtml}
        </div>
        <div class="history-tracks-stack">
          <div class="history-track-line">
            <span class="history-track-tag">Radar</span>
            <div class="history-tiles-grid${is90d ? ' is-90d' : ''}">${radarCellsHtml.join('')}</div>
          </div>
          <div class="history-track-line">
            <span class="history-track-tag">Gauges</span>
            <div class="history-tiles-grid${is90d ? ' is-90d' : ''}">${gaugeCellsHtml.join('')}</div>
          </div>
        </div>
      </div>
    `;
  }).join('');

  const api30CurveHtml = is90d ? '' : buildApi30CurveRowHtml(saturation, gaugeHist);

  const archiveNote = radar?.earliest_observed_at
    ? `Radar archive available from ${formatShortDate(radar.earliest_observed_at)}.`
    : 'Radar archive builds automatically as 15-minute frames are ingested; EA gauge archive and 30-day weighted rainfall shown below.';

  return `
    <section class="radar-panel-card rainfall-history-section" id="rainfall-history-section" aria-label="30-Day Rainfall History and Weighted Load">
      <div class="radar-section-head">
        <div>
          <h2 class="radar-section-title">${is90d ? '90-Day Rainfall History &amp; Weighted Load' : '30-Day Rainfall History &amp; Weighted Load'}</h2>
          <p class="radar-section-subtitle">${escapeHtml(archiveNote)}</p>
        </div>
        <div class="history-mode-toggle" role="group" aria-label="Select history span">
          <button type="button" class="history-mode-btn${!is90d ? ' active' : ''}" data-history-mode="30d" aria-pressed="${!is90d ? 'true' : 'false'}">30d</button>
          <button type="button" class="history-mode-btn${is90d ? ' active' : ''}" data-history-mode="90d" aria-pressed="${is90d ? 'true' : 'false'}">90d</button>
        </div>
      </div>

      ${buildGroundWetnessHeroHtml(saturation)}

      <div class="history-kpi-grid">
        <div class="history-kpi-card"><small>7-Day Gauge Avg</small><strong>${avg7d} mm</strong></div>
        <div class="history-kpi-card"><small>${is90d ? '90-Day Gauge Avg' : '30-Day Gauge Avg'}</small><strong>${avgWindow} mm</strong></div>
        <div class="history-kpi-card"><small>Wet Days (≥1 mm)</small><strong>${maxWetDays} / ${is90d ? 91 : 30}</strong></div>
        <div class="history-kpi-card"><small>Wettest Catchment</small><strong>${escapeHtml(peakZoneLabel)}</strong></div>
      </div>

      <div class="radar-key-bar" role="toolbar" aria-label="Filter history tiles by rainfall total">
        <span class="radar-key-prefix">${is90d ? 'WEEKLY RAIN (mm):' : 'DAILY RAIN (mm):'}</span>
        ${keyItems}
        <span class="radar-key-burst-legend"><span class="soak-burst-pip-sample" aria-hidden="true"></span> Heavy 1h burst (≥5 mm/h)</span>
      </div>

      <div class="history-matrix" id="history-soak-matrix">
        ${rowsHtml}
        ${api30CurveHtml}
      </div>

      <div class="radar-readout-bar" id="history-readout-bar" role="status" aria-live="polite">
        ${is90d
          ? 'Hover or tap any week tile to compare radar-estimated rainfall against Environment Agency rain gauges.'
          : 'Hover or tap any day tile or the Recent Rain Load curve above to inspect daily rainfall and the API₃₀ index.'}
      </div>

      <p class="rainfall-soak-caveat" id="rainfall-soak-caveat">Short intense bursts drive sharp headwater spikes, while prolonged soaking rain adds slow-draining storage pressure on the lowland moors. Observed rainfall totals only (EA tipping-bucket gauges &amp; Met Office radar) — not a runoff model or flood forecast.</p>

      ${buildGroundObservationsHtml(payload.soil_groundwater_context || null)}
    </section>
  `;
}

/**
 * Main entry point called by `rainfall.js` whenever payload or active catchment changes.
 *
 * @param {object} payload
 * @param {string} [activeZone='all']
 * @param {(zoneId: string) => void} [onSelectZone]
 */
export function renderSpatialRadarSections(payload, activeZone = 'all', onSelectZone = null, forecastData = undefined) {
  const root = document.getElementById('radar-spatial-root');
  if (!root || !payload) return;

  state.lastPayload = payload;
  state.activeZone = (activeZone && ZONE_ORDER.includes(activeZone)) ? activeZone : 'all';
  if (forecastData !== undefined) {
    state.lastForecastData = forecastData;
  }
  const effectiveForecast = state.lastForecastData;

  const radar = payload.radar;
  const radarLive = Boolean(radar && !radar.is_stale && radar.latest_frame);
  if (!radarLive) {
    stopRadarReplayLoop();
    state.replayIndex = null;
  }
  const frames = radarLive
    ? (radar.replay_frames || radar.replay_frames_24h || [radar.latest_frame])
    : [];
  const liveFrame = radarLive ? (radar.latest_frame || frames[frames.length - 1]) : null;
  const activeFrame = radarLive
    ? (state.replayIndex !== null && frames[state.replayIndex] ? frames[state.replayIndex] : liveFrame)
    : null;
  const isInspectingPast = state.replayIndex !== null && frames[state.replayIndex]?.observed_at !== liveFrame?.observed_at;

  const activeEaCount = (payload.stations || []).filter((s) => s && !s.is_stale).length;
  const totalEaCount = (payload.stations || []).length || 14;
  const degradedEaCopy = activeEaCount > 0
    ? `${activeEaCount} of ${totalEaCount} Environment Agency tipping-bucket rain gauges remain live in the catchment cards and directory below.`
    : 'Environment Agency rain gauges are also awaiting their next live telemetry sync; recent archive totals are shown below.';

  const rateKeyHtml = RADAR_RATE_PALETTE.map((p) => {
    const isPinned = state.pinnedRateTier === p.tier;
    return `
      <button type="button" class="radar-key-chip rate-key-chip${isPinned ? ' is-pinned' : ''}" data-rate-tier="${p.tier}" aria-pressed="${isPinned ? 'true' : 'false'}">
        <span class="radar-key-swatch" style="background:${p.hex};"></span>
        <span>${escapeHtml(p.label)} <small>(${escapeHtml(p.range)})</small></span>
      </button>
    `;
  }).join('');

  const gridLeftHtml = radarLive && activeFrame
    ? `
      <div class="radar-grid-card">
        <div class="radar-grid-topbar">
          <span class="radar-grid-badge${isInspectingPast ? ' is-replay' : ''}" id="radar-grid-status-badge">
            ${isInspectingPast ? `Inspecting ${formatFrameTimestamp(activeFrame.observed_at, payload.period)} UTC` : `Latest radar • ${formatUtcHHMM(activeFrame.observed_at)} UTC (obs, ~10–15m lag)`}
          </span>
          <div class="radar-replay-controls">
            <button type="button" class="radar-replay-btn" id="btn-radar-replay" aria-pressed="${state.replayTimer ? 'true' : 'false'}">
              ${state.replayTimer ? '⏸ Pause' : '▶ Replay 3h'}
            </button>
            ${isInspectingPast ? '<button type="button" class="radar-live-reset-btn" id="btn-radar-live-reset">Live</button>' : ''}
          </div>
        </div>
        <div class="radar-grid-svg-wrap" id="radar-grid-svg-wrap">
          ${buildRadarGridSvg(radar, payload.stations, activeFrame, state.activeZone, state.pinnedRateTier)}
        </div>
        <div class="radar-pin-legend" aria-label="Rain gauge pin key">
          <span class="radar-pin-legend-item"><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.4" fill="none" stroke="#f8fafc" stroke-width="1.1" stroke-opacity="0.9" /><circle cx="8" cy="8" r="4.8" fill="#a78bfa" stroke="#0b1120" stroke-width="1.8" /></svg>Live EA gauge (fill = gauge rate)</span>
          <span class="radar-pin-legend-item"><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5" fill="#0b1120" fill-opacity="0.75" stroke="#94a3b8" stroke-width="1.6" stroke-dasharray="2.5 2" /></svg>Offline EA gauge</span>
        </div>
        <div class="radar-readout-bar" id="radar-grid-readout" role="status" aria-live="polite">
          Hover or tap any 1 km square, rain gauge pin, or the time bars below to step through past rainfall.
        </div>
      </div>
    `
    : `
      <div class="radar-grid-card is-degraded">
        <div class="radar-degraded-notice" role="status">
          <strong>Met Office 1 km Radar ${radar?.is_stale ? 'Delayed (>45 min)' : 'Awaiting First Frame'}</strong>
          <p>Live 1 km spatial radar is temporarily unavailable. ${escapeHtml(degradedEaCopy)}</p>
        </div>
      </div>
    `;

  root.innerHTML = `
    <section class="radar-panel-card radar-hero-section" id="radar-catchment-section" aria-label="Catchment rainfall and recent radar coverage">
      <div class="radar-section-head">
        <div>
          <h2 class="radar-section-title">Catchment rainfall &amp; recent radar coverage</h2>
          <p class="radar-section-subtitle">UK Met Office 1 km radar clipped to Somerset’s 4 catchments, with 14 EA rain gauges plotted on the 1 km square containing each gauge. Radar estimates past rainfall — not a forecast or flood warning (check GOV.UK Flood Warnings / Floodline 0345 988 1188).</p>
        </div>
      </div>

      <div class="radar-key-bar" role="toolbar" aria-label="Filter radar map by rain rate">
        <span class="radar-key-prefix">RAIN RATE (mm/h):</span>
        ${rateKeyHtml}
      </div>

      <div class="radar-hero-split">
        ${gridLeftHtml}
        <div class="radar-catchments-2x2" id="radar-catchments-2x2">
          ${buildCatchmentCardsHtml(payload, state.activeZone, activeFrame, isInspectingPast)}
        </div>
      </div>
    </section>

    ${buildRainfallTimelineHtml(payload, state.activeZone, effectiveForecast)}
    ${buildRainfallHistoryHtml(payload, state.activeZone)}
  `;

  bindSpatialInteractions(root, payload, frames, activeFrame, onSelectZone);
}

function bindSpatialInteractions(root, payload, frames, activeFrame, onSelectZone) {
  if (typeof root.querySelectorAll !== 'function') return;

  // 1. Catchment 2x2 cards -> global filter toggle
  root.querySelectorAll('.radar-catchment-card').forEach((card) => {
    card.addEventListener('click', () => {
      const z = card.dataset.zone;
      const nextZone = state.activeZone === z ? 'all' : z;
      if (typeof onSelectZone === 'function') onSelectZone(nextZone);
    });
  });

  // 2. Rate key chips -> click-to-pin + hover filter
  root.querySelectorAll('.rate-key-chip').forEach((chip) => {
    const tier = Number(chip.dataset.rateTier);
    chip.addEventListener('click', () => {
      state.pinnedRateTier = state.pinnedRateTier === tier ? null : tier;
      renderSpatialRadarSections(payload, state.activeZone, onSelectZone);
    });
    chip.addEventListener('mouseenter', () => {
      if (state.pinnedRateTier !== null) return;
      applyRateTierHighlight(root, tier);
    });
    chip.addEventListener('mouseleave', () => {
      if (state.pinnedRateTier !== null) return;
      applyRateTierHighlight(root, null);
    });
  });

  // 3. Soak key chips -> click-to-pin
  root.querySelectorAll('.soak-key-chip').forEach((chip) => {
    const tier = Number(chip.dataset.soakTier);
    chip.addEventListener('click', () => {
      state.pinnedSoakTier = state.pinnedSoakTier === tier ? null : tier;
      renderSpatialRadarSections(payload, state.activeZone, onSelectZone);
    });
  });

  // 4. 30d | 90d history toggle
  root.querySelectorAll('.history-mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextMode = btn.dataset.historyMode === '90d' ? '90d' : '30d';
      if (nextMode !== state.historyMode) {
        state.historyMode = nextMode;
        renderSpatialRadarSections(payload, state.activeZone, onSelectZone);
      }
    });
  });

  // 5. Lockstep history tile + daily API_30 curve hover/tap/keyboard readout
  const historyReadout = root.querySelector('#history-readout-bar');
  const historyMatrix = root.querySelector('#history-soak-matrix');
  if (historyReadout && historyMatrix && typeof historyMatrix.querySelectorAll === 'function') {
    const allTiles = Array.from(historyMatrix.querySelectorAll('.soak-tile'));
    const allCurveCols = Array.from(historyMatrix.querySelectorAll('.history-api30-col'));
    const curveByIdx = new Map(allCurveCols.map(c => [c.dataset.dayIdx, c]));

    const highlightDay = (dayIdx, readoutText) => {
      for (const el of allTiles) {
        el.classList?.toggle('is-day-active', el.dataset.dayIdx === dayIdx);
      }
      for (const el of allCurveCols) {
        el.classList?.toggle('is-day-active', el.dataset.dayIdx === dayIdx);
      }
      historyReadout.textContent = readoutText;
    };

    const formatTileReadoutText = (tile) => {
      const zLabel = RAINFALL_CATCHMENT_ZONES[tile.dataset.zone]?.pill_label || tile.dataset.zone;
      const curveCol = state.historyMode === '30d' ? curveByIdx.get(tile.dataset.dayIdx) : null;
      const apiSuffix = curveCol ? ` | Weighted Rain: ${curveCol.dataset.api30}` : '';

      if (tile.dataset.track === 'EA Gauges') {
        const val = tile.dataset.val || 'No gauge archive';
        const rep = tile.dataset.reportingGauges !== '' && tile.dataset.reportingGauges !== undefined
          ? Number(tile.dataset.reportingGauges)
          : null;
        const tot = tile.dataset.totalGauges !== '' && tile.dataset.totalGauges !== undefined
          ? Number(tile.dataset.totalGauges)
          : null;
        if (val === 'No gauge archive' || rep === 0) {
          const offlineSuffix = (tot !== null && Number.isFinite(tot))
            ? ` (${rep === null ? 0 : rep}/${tot} gauges reporting — omitted from averages)`
            : '';
          return `${tile.dataset.date} • ${zLabel} • No gauge archive${offlineSuffix}`;
        }
        const peak1h = tile.dataset?.peak1h || tile.getAttribute?.('data-peak-1h') || '';
        const peakStation = tile.dataset?.peak1hStation || tile.getAttribute?.('data-peak-1h-station') || '';
        const maxGauge = tile.dataset.maxGauge;
        const maxStation = tile.dataset.maxGaugeStation;
        if (!peak1h && !maxGauge && rep === null) {
          return `${tile.dataset.date} • ${zLabel} (${tile.dataset.track}: ${val})${apiSuffix}`;
        }
        const hasBurst = tile.dataset.hasBurst === 'true' || (peak1h && Number(peak1h) >= 5.0);
        const burstPart = peak1h
          ? ` (peak 1h: ${peak1h} mm/h${peakStation ? ` at ${peakStation}` : ''}${hasBurst ? ' — Heavy 1h burst' : ''})`
          : '';
        const maxPart = maxGauge
          ? ` • max gauge: ${maxGauge} mm${maxStation ? ` at ${maxStation}` : ''}`
          : '';
        let gaugePart = '';
        if (rep !== null && tot !== null && Number.isFinite(rep) && Number.isFinite(tot) && tot > 0) {
          gaugePart = rep < tot
            ? ` (${rep}/${tot} gauges — ${tot - rep} offline)`
            : ` (${rep}/${tot} gauges)`;
        }
        return `${tile.dataset.date} • ${zLabel} • ${val}${burstPart}${maxPart}${gaugePart}${apiSuffix}`;
      }
      return `${tile.dataset.date} • ${zLabel} (${tile.dataset.track}: ${tile.dataset.val})${apiSuffix}`;
    };

    allTiles.forEach((tile) => {
      const onInspectTile = () => {
        highlightDay(tile.dataset.dayIdx, formatTileReadoutText(tile));
      };
      tile.addEventListener('mouseenter', onInspectTile);
      tile.addEventListener('click', onInspectTile);
    });

    allCurveCols.forEach((col, idx) => {
      const onInspectCol = () => {
        const text = `${col.dataset.date} • EA Gauges: ${col.dataset.rain} | Weighted Rain: ${col.dataset.api30}`;
        highlightDay(col.dataset.dayIdx, text);
      };
      col.addEventListener('mouseenter', onInspectCol);
      col.addEventListener('focus', onInspectCol);
      col.addEventListener('click', onInspectCol);
      col.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowRight' && idx + 1 < allCurveCols.length) {
          e.preventDefault();
          allCurveCols[idx + 1].focus();
        } else if (e.key === 'ArrowLeft' && idx - 1 >= 0) {
          e.preventDefault();
          allCurveCols[idx - 1].focus();
        }
      });
    });
  } else if (historyReadout) {
    root.querySelectorAll('.soak-tile').forEach((tile) => {
      tile.addEventListener('mouseenter', () => {
        const zLabel = RAINFALL_CATCHMENT_ZONES[tile.dataset.zone]?.pill_label || tile.dataset.zone;
        historyReadout.textContent = `${zLabel} • ${tile.dataset.date} • ${tile.dataset.track}: ${tile.dataset.val}`;
      });
    });
  }

  // 6. Bind 1 km grid cell & gauge pin interactions (reusable across replay/scrub swaps)
  bindGridAndGaugeInteractions(root, payload, activeFrame);

  // 7. Replay 3h play/pause button (updates only the 1 km grid SVG & badge to preserve focus)
  const replayBtn = root.querySelector('#btn-radar-replay');
  if (replayBtn && frames.length > 1) {
    const getReplayStartIdx = (frameList) => {
      const lastMs = Date.parse(frameList[frameList.length - 1]?.observed_at || '');
      if (!Number.isFinite(lastMs)) return Math.max(0, frameList.length - 12);
      const cutoff = lastMs - 3 * 3600000;
      const idx = frameList.findIndex((f) => Date.parse(f.observed_at) >= cutoff);
      return idx >= 0 ? Math.min(idx, frameList.length - 2) : Math.max(0, frameList.length - 12);
    };
    replayBtn.addEventListener('click', () => {
      if (state.replayTimer) {
        stopRadarReplayLoop();
        replayBtn.textContent = '▶ Replay 3h';
        replayBtn.setAttribute('aria-pressed', 'false');
        return;
      }
      const startIdx = getReplayStartIdx(frames);
      state.replayIndex = startIdx;
      replayBtn.textContent = '⏸ Pause';
      replayBtn.setAttribute('aria-pressed', 'true');
      swapRadarGridFrameInPlace(root, payload, frames[startIdx], true, onSelectZone);

      state.replayTimer = setInterval(() => {
        if (!state.lastPayload) {
          stopRadarReplayLoop();
          return;
        }
        const curFrames = state.lastPayload.radar?.replay_frames || state.lastPayload.radar?.replay_frames_24h || [];
        if (curFrames.length < 2) {
          stopRadarReplayLoop();
          return;
        }
        const minIdx = getReplayStartIdx(curFrames);
        state.replayIndex = (state.replayIndex === null || state.replayIndex >= curFrames.length - 1)
          ? minIdx
          : state.replayIndex + 1;
        const nextFrame = curFrames[state.replayIndex];
        swapRadarGridFrameInPlace(root, state.lastPayload, nextFrame, state.replayIndex < curFrames.length - 1, onSelectZone);
      }, 650);
    });
  }

  const resetBtn = root.querySelector('#btn-radar-live-reset');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      stopRadarReplayLoop();
      state.replayIndex = null;
      renderSpatialRadarSections(payload, state.activeZone, onSelectZone);
    });
  }

  // 8. Timeline hover & click on BOTH Radar and EA Gauge tracks -> synced highlight + live replay of 1 km grid & cards
  const timelineReadout = root.querySelector('#timeline-readout-bar');
  const radarTrack = root.querySelector('#radar-timeline-track');
  const eaTrack = root.querySelector('#ea-timeline-track');
  const gridCard = root.querySelector('.radar-grid-card');

  const radarBarsByTs = new Map();
  root.querySelectorAll('#radar-timeline-track .timeline-bar-col').forEach((rBar) => {
    if (rBar.dataset.ts) radarBarsByTs.set(rBar.dataset.ts, rBar);
  });
  const eaBarsByTs = new Map();
  root.querySelectorAll('#ea-timeline-track .timeline-bar-col').forEach((eaBar) => {
    if (eaBar.dataset.ts) eaBarsByTs.set(eaBar.dataset.ts, eaBar);
  });

  let pinnedBarTs = null;
  let activeRadarBarEl = null;
  let activeEaBarEl = null;

  const forecastTrack = root.querySelector('#forecast-timeline-track');

  const clearForecastActive = () => {
    if (!forecastTrack) return;
    forecastTrack.querySelectorAll('.timeline-bar-col.is-forecast.is-active').forEach((b) => {
      b.classList.remove('is-active');
    });
  };

  const clearScrubHighlights = () => {
    if (activeRadarBarEl) activeRadarBarEl.classList.remove('is-scrub-active');
    if (activeEaBarEl) activeEaBarEl.classList.remove('is-scrub-active');
    activeRadarBarEl = null;
    activeEaBarEl = null;
    clearForecastActive();
    if (gridCard) gridCard.classList.remove('is-timeline-scrubbing');
  };

  const liveFrame = payload.radar?.latest_frame || frames[frames.length - 1];
  const maxMatchDiffMs = Math.max(3600000, (Number(payload.bucket_minutes) || 15) * 60000);

  const inspectTimestamp = (ts, isClick) => {
    if (!ts) return;
    if (isClick) {
      pinnedBarTs = pinnedBarTs === ts ? null : ts;
      if (!pinnedBarTs) {
        clearScrubHighlights();
        if (frames.length > 0 && !state.replayTimer) {
          state.replayIndex = null;
          swapRadarGridFrameInPlace(root, payload, liveFrame, false, onSelectZone);
        }
        if (timelineReadout) {
          timelineReadout.textContent = 'Hover or tap any time bar above to inspect radar coverage and replay the 1 km grid.';
        }
        return;
      }
    }

    clearScrubHighlights();
    const matchingRadar = radarBarsByTs.get(ts);
    const matchingEa = eaBarsByTs.get(ts);
    if (matchingRadar) {
      matchingRadar.classList.add('is-scrub-active');
      activeRadarBarEl = matchingRadar;
    }
    if (matchingEa) {
      matchingEa.classList.add('is-scrub-active');
      activeEaBarEl = matchingEa;
    }
    if (gridCard) gridCard.classList.add('is-timeline-scrubbing');

    if (timelineReadout) {
      const radarPart = matchingRadar
        ? `Radar: ${matchingRadar.dataset.wet}% wet • Avg ${matchingRadar.dataset.rate} mm/h • Peak ${matchingRadar.dataset.peak} mm/h`
        : 'Radar: —';
      const eaPart = matchingEa ? ` • EA Gauge Avg: ${matchingEa.dataset.mm} mm` : '';
      const pinHint = pinnedBarTs === ts ? ' [Pinned — click again to return to latest]' : '';
      timelineReadout.textContent = `${formatFrameTimestamp(ts, payload.period)} UTC — ${radarPart}${eaPart}${pinHint}`;
    }

    if (frames.length > 0 && !state.replayTimer) {
      const targetMs = Date.parse(ts);
      let bestIdx = frames.length - 1;
      let bestDiff = Infinity;
      for (let i = 0; i < frames.length; i++) {
        const diff = Math.abs(Date.parse(frames[i].observed_at) - targetMs);
        if (diff < bestDiff) {
          bestDiff = diff;
          bestIdx = i;
        }
      }
      if (bestDiff <= maxMatchDiffMs && bestIdx !== state.replayIndex && frames[bestIdx]) {
        state.replayIndex = bestIdx;
        swapRadarGridFrameInPlace(root, payload, frames[bestIdx], frames[bestIdx]?.observed_at !== liveFrame?.observed_at, onSelectZone);
      }
    }
  };

  const bindTrackBars = (trackEl) => {
    if (!trackEl) return;
    trackEl.querySelectorAll('.timeline-bar-col').forEach((bar) => {
      bar.addEventListener('mouseenter', () => {
        if (!pinnedBarTs) inspectTimestamp(bar.dataset.ts, false);
      });
      bar.addEventListener('click', () => inspectTimestamp(bar.dataset.ts, true));
    });
    trackEl.addEventListener('mouseleave', () => {
      if (pinnedBarTs || state.replayTimer) return;
      clearScrubHighlights();
      if (frames.length > 0 && state.replayIndex !== null) {
        state.replayIndex = null;
        swapRadarGridFrameInPlace(root, payload, liveFrame, false, onSelectZone);
      }
    });
  };

  bindTrackBars(radarTrack);
  bindTrackBars(eaTrack);

  // Bind hover/tap/focus tooltip for +48h forecast bars
  if (forecastTrack && timelineReadout) {
    forecastTrack.querySelectorAll('.timeline-bar-col.is-forecast').forEach((bar) => {
      const showForecastTip = () => {
        if (!pinnedBarTs) {
          if (activeRadarBarEl) activeRadarBarEl.classList.remove('is-scrub-active');
          if (activeEaBarEl) activeEaBarEl.classList.remove('is-scrub-active');
          activeRadarBarEl = null;
          activeEaBarEl = null;
          if (gridCard) gridCard.classList.remove('is-timeline-scrubbing');
        }
        forecastTrack.querySelectorAll('.timeline-bar-col.is-forecast').forEach((b) => b.classList.toggle('is-active', b === bar));
        const tsTxt = formatFrameTimestamp(bar.dataset.ts, payload.period);
        const avgTxt = bar.dataset.avg ?? '0.0';
        const ptCount = Number(bar.dataset.ptCount) || 0;
        const hasGhost = bar.dataset.hasGhost === 'true';
        const prob = bar.dataset.prob;
        const parts = [`${tsTxt} UTC (forecast +${bar.dataset.leadH}h): avg ${avgTxt} mm/h`];
        if (hasGhost) {
          parts.push(`Range across ${ptCount} points: ${bar.dataset.min}–${bar.dataset.max} mm/h`);
        }
        if (prob !== '' && prob !== undefined) {
          parts.push(`Peak rain chance: ${prob}%`);
        }
        parts.push('Powered by Met Office data');
        timelineReadout.textContent = parts.join(' • ');
      };
      bar.addEventListener('mouseenter', showForecastTip);
      bar.addEventListener('focus', showForecastTip);
      bar.addEventListener('click', showForecastTip);
    });
    forecastTrack.addEventListener('mouseleave', () => {
      clearForecastActive();
      if (!pinnedBarTs) {
        timelineReadout.textContent = 'Hover or tap any time bar above to inspect radar coverage and replay the 1 km grid.';
      }
    });
  }
}

function swapRadarGridFrameInPlace(root, payload, frame, isPast, onSelectZone = null) {
  if (!root || !frame || !payload?.radar) return;
  const wrap = root.querySelector('#radar-grid-svg-wrap');
  const badge = root.querySelector('#radar-grid-status-badge');
  const cardsContainer = root.querySelector('#radar-catchments-2x2');
  if (wrap) {
    wrap.innerHTML = buildRadarGridSvg(
      payload.radar,
      payload.stations,
      frame,
      state.activeZone,
      state.pinnedRateTier
    );
    bindGridAndGaugeInteractions(root, payload, frame);
  }
  if (cardsContainer) {
    cardsContainer.innerHTML = buildCatchmentCardsHtml(payload, state.activeZone, frame, isPast);
    cardsContainer.querySelectorAll('.radar-catchment-card').forEach((card) => {
      card.addEventListener('click', () => {
        const z = card.dataset.zone;
        const nextZone = state.activeZone === z ? 'all' : z;
        if (typeof onSelectZone === 'function') onSelectZone(nextZone);
      });
    });
  }
  if (badge) {
    badge.textContent = isPast
      ? `Inspecting ${formatFrameTimestamp(frame.observed_at, payload.period)} UTC`
      : `Latest radar • ${formatUtcHHMM(frame.observed_at)} UTC (obs, ~10–15m lag)`;
    badge.classList.toggle('is-replay', Boolean(isPast));
  }
}

function bindGridAndGaugeInteractions(root, payload, activeFrame) {
  const gridReadout = root.querySelector('#radar-grid-readout');
  const hoverRing = root.querySelector('#radar-hover-cell-ring');
  const svgEl = root.querySelector('#somerset-radar-grid-svg');
  if (!svgEl) return;

  const stationById = Object.fromEntries((payload.stations || []).map((s) => [s.id, s]));
  const cellPx = Number(svgEl.dataset.cellPx || 9);
  const padX = Number(svgEl.dataset.padX || 14);
  const padY = Number(svgEl.dataset.padY || 14);

  // Gauge pin priority interactions (hover / click / keyboard focus)
  svgEl.querySelectorAll('.radar-gauge-pin').forEach((pin) => {
    const showGauge = (evt) => {
      if (evt && typeof evt.stopPropagation === 'function') evt.stopPropagation();
      const st = stationById[pin.dataset.stationId];
      const overhead = activeFrame?.gauge_rates?.[pin.dataset.stationId];
      const overheadTxt = overhead === null || overhead === undefined ? 'N/A' : `${overhead.toFixed(1)} mm/h`;
      if (gridReadout && st) {
        const zLabel = RAINFALL_CATCHMENT_ZONES[st.catchment]?.pill_label || st.catchment;
        if (st.is_stale) {
          gridReadout.textContent = `${st.ea_label || st.name} (${zLabel}) — EA Gauge: Offline • Overhead 1 km Radar: ${overheadTxt}`;
        } else {
          gridReadout.textContent =
            `${st.ea_label || st.name} (${zLabel}) — EA Gauge: ${Number(st.rate_mm_per_hr || 0).toFixed(1)} mm/h ` +
            `(1h: ${Number(st.last_1h_mm || 0).toFixed(1)} mm, 24h: ${Number(st.last_24h_mm || 0).toFixed(1)} mm) • Overhead 1 km Radar: ${overheadTxt}`;
        }
      }
      if (hoverRing) {
        hoverRing.setAttribute('x', String(padX + Number(pin.dataset.col) * cellPx));
        hoverRing.setAttribute('y', String(padY + Number(pin.dataset.row) * cellPx));
        hoverRing.style.display = 'block';
      }
    };
    pin.addEventListener('mouseenter', showGauge);
    pin.addEventListener('click', showGauge);
    pin.addEventListener('focus', showGauge);
  });

  // 1 km radar cell hover/click readout across the clipped Somerset catchment grid
  const meta = payload.radar?.grid_meta;
  if (meta && activeFrame && typeof activeFrame.grid_tiers === 'string') {
    const mask = meta.zone_mask;
    const rows = meta.rows;
    const cols = meta.cols;
    // Build fast (row,col) -> active cell index lookup
    const cellToActiveIdx = new Int32Array(rows * cols).fill(-1);
    let idxCounter = 0;
    for (let i = 0; i < mask.length; i++) {
      if (mask[i] !== '0') cellToActiveIdx[i] = idxCounter++;
    }

    const inspectSvgPoint = (evt) => {
      if (!svgEl.getBoundingClientRect) return;
      const rect = svgEl.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      const viewW = cols * cellPx + padX * 2;
      const viewH = rows * cellPx + padY * 2;
      const sx = ((evt.clientX - rect.left) / rect.width) * viewW;
      const sy = ((evt.clientY - rect.top) / rect.height) * viewH;
      const col = Math.floor((sx - padX) / cellPx);
      const row = Math.floor((sy - padY) / cellPx);
      if (row < 0 || row >= rows || col < 0 || col >= cols) return;
      const flat = row * cols + col;
      const activeIdx = cellToActiveIdx[flat];
      if (activeIdx < 0) return;

      const zoneId = MASK_CODE_TO_ZONE[mask[flat]];
      const tierChar = activeFrame.grid_tiers[activeIdx];
      const tierNum = tierChar === '.' ? null : Number(tierChar);
      const tierInfo = tierNum !== null ? RADAR_RATE_PALETTE[tierNum] : null;
      const zLabel = RAINFALL_CATCHMENT_ZONES[zoneId]?.pill_label || zoneId;

      if (hoverRing) {
        hoverRing.setAttribute('x', String(padX + col * cellPx));
        hoverRing.setAttribute('y', String(padY + row * cellPx));
        hoverRing.style.display = 'block';
      }
      if (gridReadout) {
        const rateDesc = tierInfo ? `${tierInfo.label} (${tierInfo.range} mm/h)` : 'No radar return';
        gridReadout.textContent = `1 km square (${zLabel}) — Overhead Radar: ${rateDesc} at ${formatUtcHHMM(activeFrame.observed_at)} UTC`;
      }
    };

    svgEl.addEventListener('mousemove', inspectSvgPoint);
    svgEl.addEventListener('click', inspectSvgPoint);
  }
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', stopRadarReplayLoop);
}

function applyRateTierHighlight(root, tier) {
  root.querySelectorAll('.radar-tier-path').forEach((el) => {
    const elTier = Number(el.dataset.tier);
    el.classList.toggle('is-tier-dimmed', tier !== null && elTier !== tier);
  });
}

export { ZONE_TO_MASK_CODE };
