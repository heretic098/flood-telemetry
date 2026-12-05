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
  RAINFALL_CATCHMENT_ZONES,
  RAINFALL_ZONE_DISPLAY_ORDER,
  RADAR_RATE_PALETTE,
  DAILY_SOAK_PALETTE
} from './hydro_engine.js';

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
 * Renders Section 2: Rainfall Over Time dual-strip (Radar coverage + EA gauge mean)
 * with a subtle "Now" right-edge seam marker for future forecasts.
 */
function buildRainfallTimelineHtml(payload, activeZone) {
  const radar = payload.radar;
  const radarLive = radar && !radar.is_stale;
  const zoneIds = activeZone === 'all' ? ZONE_ORDER : [activeZone];
  const scopeLabel = activeZone === 'all'
    ? 'All Somerset (14 gauges)'
    : `${RAINFALL_CATCHMENT_ZONES[activeZone]?.pill_label || activeZone}`;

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

      radarStripHtml = `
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
      const hPct = Math.max(b.mean_mm > 0 ? 10 : 4, Math.round((b.mean_mm / maxEaMm) * 100));
      const rateApprox = b.mean_mm * (60 / Math.max(15, payload.bucket_minutes || 15));
      const tier = classifyRateTier(rateApprox);
      const hex = RADAR_RATE_PALETTE[tier].hex;
      return `<button type="button" class="timeline-bar-col is-ea" data-ts="${escapeHtml(b.timestamp)}" data-mm="${b.mean_mm.toFixed(2)}" aria-label="${formatFrameTimestamp(b.timestamp, payload.period)} UTC: ${b.mean_mm.toFixed(2)} mm"><span class="timeline-bar-fill" style="height:${hPct}%;background:${hex};"></span></button>`;
    }).join('')
    : '<p class="timeline-empty-note">No recent EA gauge readings in this window.</p>';

  return `
    <section class="radar-panel-card radar-timeline-section" id="radar-timeline-section" aria-label="Rainfall over time">
        <div class="radar-section-head">
        <div>
          <h2 class="radar-section-title">Rainfall over time — ${escapeHtml(scopeLabel)}</h2>
          <p class="radar-section-subtitle">Synchronised Met Office radar coverage and Environment Agency rain gauge averages.</p>
        </div>
        <div class="timeline-head-chips">
          ${radarLive ? '<span class="timeline-scrub-hint-pill" aria-hidden="true">↔ Hover or tap bars to replay map ↑</span>' : ''}
          <span class="timeline-now-chip">Observations up to Now</span>
        </div>
      </div>
      ${radarStripHtml}
      <div class="timeline-strip-row">
        <div class="timeline-strip-label">
          <span>EA rain gauges (mm)</span>
          <small>Bucket: ${escapeHtml(payload.bucket_label || '15m')}</small>
        </div>
        <div class="timeline-bars-track" id="ea-timeline-track">
          ${eaBars}
          <div class="timeline-now-marker" title="Now (latest observation)"><span>Now</span></div>
        </div>
      </div>
      <div class="radar-readout-bar" id="timeline-readout-bar" role="status" aria-live="polite">
        Hover or tap any time bar above to inspect radar coverage and replay the 1 km grid.
      </div>
    </section>
  `;
}

/**
 * Renders Section 3: Rainfall History (30d daily / 90d weekly toggle) with paired
 * 2-track Radar (top) + Gauges (bottom) rows in the Sky-Blue soak ramp.
 */
function buildRainfallHistoryHtml(payload, activeZone) {
  const mode = state.historyMode; // '30d' | '90d'
  const is90d = mode === '90d';
  const radar = payload.radar;
  const gaugeHist = is90d ? payload.gauge_history_90d_weekly : payload.gauge_history_30d;
  const radarHist = radar ? (is90d ? radar.history_90d_weekly : radar.history_30d) : null;
  const totalsByZone = payload.gauge_period_totals || {};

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

      radarCellsHtml.push(
        `<span class="soak-tile${rTier === null ? ' is-nodata' : ''}${rDim ? ' is-tier-dimmed' : ''}" data-soak-tier="${rTier ?? -1}" data-zone="${zoneId}" data-track="Radar" data-date="${escapeHtml(dateLabel)}" data-val="${escapeHtml(rVal)}" style="background:${rHex};"></span>`
      );
      gaugeCellsHtml.push(
        `<span class="soak-tile${gTier === null ? ' is-nodata' : ''}${gDim ? ' is-tier-dimmed' : ''}" data-soak-tier="${gTier ?? -1}" data-zone="${zoneId}" data-track="EA Gauges" data-date="${escapeHtml(dateLabel)}" data-val="${escapeHtml(gVal)}" style="background:${gHex};"></span>`
      );
    }

    return `
      <div class="history-catchment-row${isDimmed ? ' is-dimmed' : ''}" data-zone="${zoneId}">
        <div class="history-row-label">
          <strong>${escapeHtml(def.pill_label || def.short_label)}</strong>
          <small>${is90d ? `${(totalsByZone[zoneId]?.mean_90d_mm ?? 0).toFixed(0)} mm` : `${(totalsByZone[zoneId]?.mean_30d_mm ?? 0).toFixed(0)} mm`}</small>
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

  const archiveNote = radar?.earliest_observed_at
    ? `Radar archive available from ${formatShortDate(radar.earliest_observed_at)}.`
    : 'Radar archive builds automatically as 15-minute frames are ingested; EA gauge archive shown below.';

  return `
    <section class="radar-panel-card rainfall-history-section" id="rainfall-history-section" aria-label="Rainfall history">
      <div class="radar-section-head">
        <div>
          <h2 class="radar-section-title">${is90d ? '90-Day Rainfall History (Weekly)' : '30-Day Rainfall History (Daily)'}</h2>
          <p class="radar-section-subtitle">${escapeHtml(archiveNote)}</p>
        </div>
        <div class="history-mode-toggle" role="group" aria-label="Select history span">
          <button type="button" class="history-mode-btn${!is90d ? ' active' : ''}" data-history-mode="30d" aria-pressed="${!is90d ? 'true' : 'false'}">30d</button>
          <button type="button" class="history-mode-btn${is90d ? ' active' : ''}" data-history-mode="90d" aria-pressed="${is90d ? 'true' : 'false'}">90d</button>
        </div>
      </div>

      <div class="radar-key-bar" role="toolbar" aria-label="Filter history tiles by rainfall total">
        <span class="radar-key-prefix">${is90d ? 'WEEKLY RAIN (mm):' : 'DAILY RAIN (mm):'}</span>
        ${keyItems}
      </div>

      <div class="history-kpi-grid">
        <div class="history-kpi-card"><small>7-Day Gauge Avg</small><strong>${avg7d} mm</strong></div>
        <div class="history-kpi-card"><small>${is90d ? '90-Day Gauge Avg' : '30-Day Gauge Avg'}</small><strong>${avgWindow} mm</strong></div>
        <div class="history-kpi-card"><small>Wet Days (≥1 mm)</small><strong>${maxWetDays} / ${is90d ? 91 : 30}</strong></div>
        <div class="history-kpi-card"><small>Wettest Catchment</small><strong>${escapeHtml(peakZoneLabel)}</strong></div>
      </div>

      <div class="history-matrix" id="history-soak-matrix">
        ${rowsHtml}
      </div>

      <div class="radar-readout-bar" id="history-readout-bar" role="status" aria-live="polite">
        Hover any day or week tile to compare radar-estimated rainfall against Environment Agency rain gauges.
      </div>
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
export function renderSpatialRadarSections(payload, activeZone = 'all', onSelectZone = null) {
  const root = document.getElementById('radar-spatial-root');
  if (!root || !payload) return;

  state.lastPayload = payload;
  state.activeZone = activeZone || 'all';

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

    ${buildRainfallTimelineHtml(payload, state.activeZone)}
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

  // 5. History tile hover readout
  const historyReadout = root.querySelector('#history-readout-bar');
  if (historyReadout) {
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

  const clearScrubHighlights = () => {
    if (activeRadarBarEl) activeRadarBarEl.classList.remove('is-scrub-active');
    if (activeEaBarEl) activeEaBarEl.classList.remove('is-scrub-active');
    activeRadarBarEl = null;
    activeEaBarEl = null;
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
