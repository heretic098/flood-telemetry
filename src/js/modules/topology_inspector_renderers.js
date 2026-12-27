/**
 * Pure Topology Inspector Archetype Renderers (Issue #119)
 *
 * Extracted from the former ~1,200-line `inspectNode()` in `src/js/topology.js`. Every
 * function here is DOM-free: it takes plain data (node + snapshot slices) and returns an
 * HTML string, so the live poller and the Issue #114 storm-replay scrubber can feed the
 * exact same renderers ([RULE-PAR-01]). Thresholds still come from `STATION_REGISTRY` /
 * `HYDRO_THRESHOLDS` ([RULE-SSOT-01]); nothing here computes discharge ([RULE-CALC-01]).
 *
 * Archetypes: `polder`, `spillway`, `sluice`, `tidal_outfall`, `gauge`.
 */

import {
  escapeHTML,
  escapeAttr,
  evaluateOathLock,
  evaluateBeerWall,
  evaluateHuishEpiscopi,
  evaluateMidelney,
  evaluatePumpStatus,
  STATION_REGISTRY,
  HYDRO_THRESHOLDS,
  ASSET_DEFINITIONS,
  computeStageRates,
  evaluateStationFreshness,
  WAVE_LAG_SPINES
} from '../hydro_engine.js';
import { renderJargonTerm } from '../jargon_popover.js';
import { buildHistoryQueryUrl } from '../time_window.js';
import { resolveTimeMachineCameraIds } from './camera_modal.js';
import {
  formatWaveClockUK,
  formatWaveBaseflowLabel,
  formatWaveReachLabel,
  formatWaveEtaText,
  renderWaveBadgesHtml
} from './wave_transit_format.js';

// Threshold labels derived from the single source of truth [RULE-SSOT-01]
const T_MONKS = HYDRO_THRESHOLDS['52233'] || {};
const T_BEER = HYDRO_THRESHOLDS['52157'] || {};
const fmtM = (v) => (typeof v === 'number' ? v.toFixed(2) : '—');

export const INSPECTOR_ARCHETYPES = Object.freeze(['polder', 'spillway', 'sluice', 'tidal_outfall', 'gauge']);

/**
 * @typedef {object} InspectorStatsContext
 * @property {object} node Topology node being inspected.
 * @property {number|null} stage Stage in mAOD (null when unavailable).
 * @property {{ isSummer: boolean }} regime Seasonal regime.
 * @property {boolean} isPolder
 * @property {boolean} isUncalibratedRel Relative-datum gauge with no published mAOD.
 * @property {string} localUnit Local stage unit for relative-datum gauges.
 * @property {number|undefined} datum Surveyed gauge-zero datum (mAOD) when known.
 * @property {boolean} useControlStructureCard Node is rendered as a control structure.
 * @property {object|null} topologyData `/api/topology` payload (or replay slice).
 * @property {object|null} statusData `/api/status` payload (or replay slice).
 * @property {object|null} historyData `/api/history` payload (or replay slice).
 * @property {object} statusMeasures
 * @property {object} historyMeasures
 * @property {string} activeEventCardHTML
 * @property {string} trajectoryCardHTML
 * @property {object|null} huishCutoffMargin
 * @property {object|null} monksClyseHeadroom
 * @property {object|null} traj52152
 * @property {object|null} traj52155
 */

function formatPolderPumpSummary(stage, def, stationName, pumpCount, isSummer) {
  if (typeof stage !== 'number' || !Number.isFinite(stage)) {
    return '⚪ No reading at timestamp';
  }
  const leadThresh = isSummer ? def.lead_pump_summer_mAOD : def.lead_pump_winter_mAOD;
  const dutyThresh = isSummer ? def.duty_pump_summer_mAOD : def.duty_pump_winter_mAOD;
  const pumpEval = evaluatePumpStatus(
    stage,
    stationName,
    pumpCount,
    leadThresh,
    dutyThresh,
    def.mobile_ordered_mAOD,
    def.mobile_active_mAOD,
    def.critical_mAOD,
    isSummer
  );
  if (pumpEval.mode === 'CRITICAL_OVERSPILL' || pumpEval.mode === 'EMERGENCY_MOBILE_ACTIVE') {
    return `⚡ EA MOBILE TRIGGER MET (≥${def.mobile_active_mAOD.toFixed(2)}m, Inferred)`;
  }
  if (pumpEval.mode === 'MOBILE_ORDERED') {
    return `⚠️ EA MOBILE ORDER TRIGGER MET (≥${def.mobile_ordered_mAOD.toFixed(2)}m, Inferred)`;
  }
  if (pumpEval.mode === 'FULL_CAPACITY') {
    return `⚡ ABOVE DUTY TRIGGER (≥${dutyThresh.toFixed(2)}m, Inferred)`;
  }
  if (pumpEval.mode === 'PARTIAL_DUTY') {
    return `⚡ ABOVE LEAD TRIGGER (≥${leadThresh.toFixed(2)}m, Inferred)`;
  }
  return `🟢 Standby (Lead ${leadThresh.toFixed(2)}m, Duty ${dutyThresh.toFixed(2)}m)`;
}
/**
 * Active telemetry event session card (spans two columns).
 *
 * @param {object|null} activeEvent
 * @returns {string}
 */
export function renderActiveEventCardHtml(activeEvent) {
  if (!activeEvent) return '';
  return `
    <div class="stat-card" style="grid-column: span 2; background: rgba(30, 41, 59, 0.85); border: 1px solid #38bdf8;">
      <span class="stat-title">⚡ ACTIVE TELEMETRY EVENT SESSION (${escapeHTML(activeEvent.asset_id)})</span>
      <strong class="stat-val" style="font-size: 0.85rem; color: #f8fafc;">
        State: <code style="color: #38bdf8;">${escapeHTML(activeEvent.to_state)}</code> (Tier ${activeEvent.severity_tier}) • ⏱️ ${escapeHTML(activeEvent.duration_formatted)}
      </strong>
      <p style="font-size: 0.78rem; color: #cbd5e1; margin-top: 0.35rem; line-height: 1.4;">${escapeHTML(activeEvent.narrative)}</p>
    </div>
  `;
}

/**
 * 1h/3h (or 6h pumped-basin) trajectory card. Rates pause when a sensor is stale.
 *
 * @param {object|null} nodeTrajectory
 * @returns {string}
 */
export function renderTrajectoryCardHtml(nodeTrajectory) {
  if (!nodeTrajectory) return '';
  const trajTone = nodeTrajectory?.badge_tone || 'slate';
  const trajTitle = nodeTrajectory?.is_pumped_basin
    ? '6h Cycle-Matched Rate &amp; Inflection (Anti-Sawtooth)'
    : '1h / 3h Stage Rate &amp; Inflection';
  const trajExplainCopy = nodeTrajectory?.is_pumped_basin
    ? 'Pumped drains &amp; moors cycle every 60–90 min, causing noisy 1h swings. A 6h least-squares trend and 6h-vs-prior-6h inflection strip out routine pump cycling while catching sustained rises or slowdowns.'
    : 'Compares 1h stage rate against the 3h rate (and for 52120, headroom to the 8.20 mAOD Huish pump cut-off). All rates and runways pause automatically if a sensor freezes or goes stale.';
  return `
    <div class="stat-card trajectory-stat-card" id="node-trajectory-card">
      <span class="stat-title">${trajTitle}</span>
      <div>
        <span class="trajectory-pill-badge trajectory-pill--${escapeAttr(trajTone)}">${escapeHTML(nodeTrajectory.label)}</span>
      </div>
      <div class="trajectory-subtext">${escapeHTML(nodeTrajectory.detail)}</div>
      ${(!nodeTrajectory.suppressed && nodeTrajectory.runway) ? `
        <div class="trajectory-runway-box">
          ${escapeHTML(nodeTrajectory.runway.label)} <span class="trajectory-runway-disclaimer">(linear rate estimate, not a flood forecast)</span>
        </div>
      ` : ''}
      ${(!nodeTrajectory.suppressed && nodeTrajectory.observed_drawdown_band) ? `
        <div class="trajectory-subtext" style="color:#93c5fd;">
          📊 ${escapeHTML(nodeTrajectory.observed_drawdown_band.comparison_note)}
        </div>
      ` : ''}
      <details class="trajectory-explain-details">
        <summary class="trajectory-explain-trigger">ℹ️ Why 6h Rate &amp; Cut-Off Margin?</summary>
        <p class="trajectory-explain-body">${trajExplainCopy}</p>
      </details>
    </div>
  `;
}

/**
 * Gauge archetype: Huish Episcopi PS gauge (52120), relative-datum feeders, West Sedgemoor river-side (52125) and plain in-channel gauges.
 *
 * @param {object} ctx Inspector render context (see `@typedef InspectorStatsContext`).
 * @returns {string}
 */
export function renderGaugeInspectorStats(ctx) {
  const { node, stage, regime, isPolder, isUncalibratedRel, localUnit, datum, useControlStructureCard, topologyData, statusData, historyData, statusMeasures, historyMeasures, activeEventCardHTML, trajectoryCardHTML, huishCutoffMargin, monksClyseHeadroom, traj52152, traj52155 } = ctx;
if (node.id === '52120') {
    const hasStage = typeof stage === 'number' && Number.isFinite(stage);
    const huishEval = evaluateHuishEpiscopi(stage, regime.isSummer);
    const isCutoff = hasStage && huishEval.isPumpsCutoff;
    const isAlert = hasStage && huishEval.code === 'ALERT';
    const pumpText = !hasStage
      ? '⚪ No reading at timestamp'
      : (isCutoff
        ? '🔒 PUMPS LOCKED (RIVER FULL - ≥8.20m Cut-off)'
        : (isAlert ? '▲ ABOVE TYPICAL RANGE (≥8.48m AOD)' : '🟢 STANDBY (GRAVITY DRAIN - <8.20m Cut-off)'));
    const cutoffDisplay = huishCutoffMargin?.suppressed
      ? huishCutoffMargin.status_label
      : (huishCutoffMargin?.status_label || (stage !== null ? (8.20 - stage >= 0 ? `+${(8.20 - stage).toFixed(2)}m clearance` : `${Math.abs(8.20 - stage).toFixed(2)}m above cutoff`) : '--'));
    return `
      ${activeEventCardHTML}
      ${trajectoryCardHTML}
      <div class="stat-card">
        <span class="stat-title">8.20m River Cut-off Margin &amp; Closing Rate</span>
        <strong class="stat-val" style="color: ${isCutoff ? '#ef4444' : '#38bdf8'}; font-size:0.82rem;">${escapeHTML(cutoffDisplay)}</strong>
        ${(!huishCutoffMargin?.suppressed && typeof huishCutoffMargin?.runway_hours === 'number' && Number.isFinite(huishCutoffMargin.runway_hours)) ? '<span class="trajectory-runway-disclaimer">(linear rate estimate, not a flood forecast)</span>' : ''}
      </div>
      <div class="stat-card">
        <span class="stat-title">8.48m Typical High Margin</span>
        <strong class="stat-val" style="color: ${isAlert ? '#ef4444' : '#10b981'}">${stage !== null ? (8.48 - stage >= 0 ? `+${(8.48 - stage).toFixed(2)}m margin` : `▲ ABOVE TYPICAL RANGE`) : '--'}</strong>
      </div>
      <div class="stat-card" style="grid-column: span 2;">
        <span class="stat-title">Longload Main Drain @ Huish PS (52152 • 6h Cycle-Matched)</span>
        <strong class="stat-val" style="font-size:0.8rem; color:#f8fafc;">${escapeHTML(traj52152?.label || '--')}</strong>
        ${(!traj52152?.suppressed && traj52152?.runway) ? `<span class="trajectory-subtext" style="color:#fef3c7;">${escapeHTML(traj52152.runway.label)} <span class="trajectory-runway-disclaimer">(linear rate estimate, not a flood forecast)</span></span>` : ''}
      </div>
      <div class="stat-card" style="grid-column: span 2;">
        <span class="stat-title">Huish Episcopi Pumping Station (8.20m River Cut-off Interlock)</span>
        <strong class="stat-val" style="font-size:0.8rem; font-family:monospace;">${pumpText}</strong>
      </div>
    `;
}
if (isUncalibratedRel) {
    return `
      ${activeEventCardHTML}
      ${trajectoryCardHTML}
      <div class="stat-card">
        <span class="stat-title">Hydraulic Asset Type</span>
        <strong class="stat-val">Relative-Datum Feeder Gauge</strong>
      </div>
      <div class="stat-card">
        <span class="stat-title">Ordnance Datum (mAOD)</span>
        <strong class="stat-val" style="font-size:0.78rem; color:#fde68a;">⚠️ Unsurveyed (Local Zero Only)</strong>
      </div>
      <div class="stat-card" style="grid-column: span 2;">
        <span class="stat-title">Datum &amp; Slope Notice</span>
        <strong class="stat-val" style="font-size:0.78rem; font-weight:normal; color:#cbd5e1; line-height:1.45;">
          EA reports local water depth only (${escapeHTML(localUnit)}); sea-level height (mAOD) is not published. Excluded from cross-station mAOD slope calculations.
        </strong>
      </div>
    `;
}
if (node.id === '52125') {
    const isReplay = topologyData?.mode === 'replay';
    const sumpKey = Object.keys(statusMeasures).find(k => k.startsWith('52155-')) || '52155-level-sump_level-i-15_min-mAOD';
    const sumpReadings = historyMeasures[sumpKey] || statusMeasures[sumpKey] || [];
    const replayTargetMs = isReplay && topologyData?.timestamp ? Date.parse(topologyData.timestamp) : NaN;
    let sumpRaw = null;
    if (Array.isArray(sumpReadings) && sumpReadings.length > 0) {
      if (isReplay && Number.isFinite(replayTargetMs)) {
        let bestDelta = Infinity;
        for (const r of sumpReadings) {
          const ts = Date.parse(r?.dateTime || '');
          if (!Number.isFinite(ts) || ts > replayTargetMs) continue;
          const delta = Math.abs(replayTargetMs - ts);
          if (delta <= 30 * 60 * 1000 && delta < bestDelta) {
            bestDelta = delta;
            sumpRaw = (typeof r.value === 'number' && Number.isFinite(r.value)) ? r.value : null;
          }
        }
      } else {
        sumpRaw = sumpReadings[0]?.value ?? null;
      }
    }
    const sumpFallback = isReplay ? null : (STATION_REGISTRY['52155']?.fallback_stage_mAOD ?? 4.64);
    const sumpStage = (typeof sumpRaw === 'number' && Number.isFinite(sumpRaw)) ? sumpRaw : sumpFallback;
    const hasValidSump = typeof sumpStage === 'number' && Number.isFinite(sumpStage);
    const riverHeadAboveSump = (stage !== null && hasValidSump) ? (stage - sumpStage) : null;
    const headDiffText = riverHeadAboveSump !== null
      ? `${riverHeadAboveSump >= 0 ? '+' : ''}${riverHeadAboveSump.toFixed(2)}m ${riverHeadAboveSump >= 0 ? 'river head above sump' : 'sump above river'}`
      : '--';
    const sumpStageDisplay = hasValidSump ? `${sumpStage.toFixed(2)}m AOD (52155)` : '--';
    return `
      ${activeEventCardHTML}
      ${trajectoryCardHTML}
      <div class="stat-card">
        <span class="stat-title">River Parrett vs Sump (52155)</span>
        <strong class="stat-val" style="font-size:0.8rem; font-family:monospace; color:#38bdf8;">${escapeHTML(headDiffText)}</strong>
      </div>
      <div class="stat-card">
        <span class="stat-title">West Sedgemoor Drain Sump</span>
        <strong class="stat-val" style="font-size:0.8rem; font-family:monospace;">${escapeHTML(sumpStageDisplay)}</strong>
      </div>
      <div class="stat-card" style="grid-column: span 2;">
        <span class="stat-title">West Sedgemoor Sump 6h Trajectory (52155)</span>
        <strong class="stat-val" style="font-size:0.8rem; color:#f8fafc;">${escapeHTML(traj52155?.label || '--')}</strong>
      </div>
      <div class="stat-card" style="grid-column: span 2;">
        <span class="stat-title">Lower Parrett Channel &amp; Oath Lock Context</span>
        <strong class="stat-val" style="font-size:0.78rem; font-weight:normal; color:#cbd5e1; line-height:1.45;">
          Monitors the River Parrett river-side channel outside West Sedgemoor Pumping Station (below Oath Lock). Subject to Oath Lock penning drawdown; polder pump trigger elevations remain pending EA Trigger Point Plan verification.
        </strong>
      </div>
    `;
}
  const datumSubtext = datum !== undefined ? `Gauge Zero: ${datum.toFixed(2)}mAOD` : `River Corridor`;
  return `
    ${activeEventCardHTML}
    ${trajectoryCardHTML}
    <div class="stat-card">
      <span class="stat-title">Hydraulic Asset Type</span>
      <strong class="stat-val">In-Channel River Gauging</strong>
    </div>
    <div class="stat-card">
      <span class="stat-title">Surveyed Datum</span>
      <strong class="stat-val" style="font-size:0.8rem; font-family:monospace;">${datumSubtext}</strong>
    </div>
  `;
}

/**
 * Polder archetype: Curry Moor (52127) and Northmoor/Saltmoor (52159) basins.
 *
 * @param {object} ctx Inspector render context (see `@typedef InspectorStatsContext`).
 * @returns {string}
 */
export function renderPolderInspectorStats(ctx) {
  const { node, stage, regime, isPolder, isUncalibratedRel, localUnit, datum, useControlStructureCard, topologyData, statusData, historyData, statusMeasures, historyMeasures, activeEventCardHTML, trajectoryCardHTML, huishCutoffMargin, monksClyseHeadroom, traj52152, traj52155 } = ctx;
  if (node.id === '52127') {
    const pumpText = formatPolderPumpSummary(stage, ASSET_DEFINITIONS.curry_moor, 'Currymoor PS', 2, regime.isSummer);

    const athelneyDelta = typeof stage === 'number' && Number.isFinite(stage) ? (7.35 - stage) : null;
    let athelneyText = '⚪ No reading at timestamp';
    if (athelneyDelta !== null) {
      if (stage >= 7.35) athelneyText = '🔴 OVERTOPPING CASCADE (7.35m crest)';
      else if (stage >= 7.05) athelneyText = `⚠️ NEAR CREST: ${athelneyDelta.toFixed(2)}m margin`;
      else athelneyText = `🟢 DRY: ${athelneyDelta.toFixed(2)}m below crest`;
    }

    return `
      ${activeEventCardHTML}
      ${trajectoryCardHTML}
      <div class="stat-card">
        <span class="stat-title">Currymoor Pumping Station (Inferred)</span>
        <strong class="stat-val" style="font-size:0.8rem; font-family:monospace;">${pumpText}</strong>
      </div>
      <div class="stat-card">
        <span class="stat-title">Athelney Spillway &amp; Cuts Rd</span>
        <strong class="stat-val" style="font-size:0.8rem; font-family:monospace;">${athelneyText}</strong>
      </div>
      <div class="stat-card" style="grid-column: span 2;">
        <span class="stat-title">Hydraulic Flow Pathways</span>
        <strong class="stat-val" style="font-size:0.8rem; font-weight:normal; color:#cbd5e1;">
          Inflow from River Tone via Hookbridge Spillway (7.45m). Overspill cascade to Northmoor Basin via Athelney Spillway (7.35m AOD crest).
        </strong>
      </div>
    `;
  } else {
    const pumpText = formatPolderPumpSummary(stage, ASSET_DEFINITIONS.northmoor, 'Saltmoor & Northmoor PS', 4, regime.isSummer);

    return `
      ${activeEventCardHTML}
      ${trajectoryCardHTML}
      <div class="stat-card">
        <span class="stat-title">Saltmoor &amp; Northmoor PS (Inferred)</span>
        <strong class="stat-val" style="font-size:0.8rem; font-family:monospace;">${pumpText}</strong>
      </div>
      <div class="stat-card">
        <span class="stat-title">Baltmoor Wall Defence</span>
        <strong class="stat-val" style="font-size:0.8rem; font-family:monospace;">Crest: 7.80mAOD (Levee Defence)</strong>
      </div>
      <div class="stat-card" style="grid-column: span 2;">
        <span class="stat-title">Dual Inflow Pathways</span>
        <strong class="stat-val" style="font-size:0.8rem; font-weight:normal; color:#cbd5e1;">
          1. Inter-moor cascade from Curry Moor via Athelney Spillway (7.35m AOD crest).<br/>
          2. Extreme Parrett river overtopping via Baltmoor Wall (7.80m levee crest at Burrowbridge).
        </strong>
      </div>
    `;
  }
}

/**
 * Spillway / control-structure archetype: Hookbridge, Baltmoor Wall, Monk's Leaze Clyse, Beer Wall and generic spill cards.
 *
 * @param {object} ctx Inspector render context (see `@typedef InspectorStatsContext`).
 * @returns {string}
 */
export function renderSpillwayInspectorStats(ctx) {
  const { node, stage, regime, isPolder, isUncalibratedRel, localUnit, datum, useControlStructureCard, topologyData, statusData, historyData, statusMeasures, historyMeasures, activeEventCardHTML, trajectoryCardHTML, huishCutoffMargin, monksClyseHeadroom, traj52152, traj52155 } = ctx;
  let durText = '⏱️ Inactive';
  if (node.status === 'OVERSPILLING') {
    const cardData = statusData?.spillways?.[node.id];
    durText = cardData?.spill_duration_formatted ? `⏱️ ${cardData.spill_duration_formatted}` : '⏱️ Active Spill';
  } else if (node.status === 'DIVERTING') {
    durText = '⏱️ Active Diversion';
  }

  if (node.id === '52118') {
    return `
      ${activeEventCardHTML}
      ${trajectoryCardHTML}
      <div class="stat-card">
        <span class="stat-title">Spill Duration</span>
        <strong class="stat-val" id="node-duration-val">${durText}</strong>
      </div>
      <div class="stat-card">
        <span class="stat-title">Relief Overflow Pathway</span>
        <strong class="stat-val" style="font-size:0.8rem; color:#38bdf8;">River Tone ➔ Curry Moor Basin</strong>
      </div>
      <div class="stat-card" style="grid-column: span 2;">
        <span class="stat-title">Fluvial Conveyance</span>
        <strong class="stat-val" style="font-size:0.8rem; font-weight:normal; color:#cbd5e1;">
          Crest 7.45mAOD. When river &lt; 7.45m, Tone channel flows uninterrupted downstream to Baltmoor Wall / Burrowbridge confluence.
        </strong>
      </div>
    `;
  } else if (node.id === '52158') {
    return `
      ${activeEventCardHTML}
      ${trajectoryCardHTML}
      <div class="stat-card">
        <span class="stat-title">Overtopping Status</span>
        <strong class="stat-val" id="node-duration-val">${durText}</strong>
      </div>
      <div class="stat-card">
        <span class="stat-title">Measured Channel</span>
        <strong class="stat-val" style="font-size:0.8rem; color:#38bdf8;">Saltmoor Main Drain (3.55–3.97m typical)</strong>
      </div>
      <div class="stat-card" style="grid-column: span 2;">
        <span class="stat-title">Levee Defence Function</span>
        <strong class="stat-val" style="font-size:0.8rem; font-weight:normal; color:#cbd5e1;">
          EA gauge 52158 monitors Saltmoor Main Drain at Baltmoor Wall Saltmoor Barrier behind the 7.80m AOD flood bank at the Tone/Parrett confluence. Inter-moor floodwaters from Curry Moor enter Northmoor via Athelney Spillway (7.35m).
        </strong>
      </div>
    `;
  } else if (node.id === '52233') {
    const isReplay = topologyData?.mode === 'replay';
    const downNode = topologyData?.nodes?.find(n => n.id === '52234');
    const downStage = typeof downNode?.stage_mAOD === 'number'
      ? downNode.stage_mAOD
      : (isReplay ? null : STATION_REGISTRY['52234']?.fallback_stage_mAOD);
    const upStageForOath = stage ?? (isReplay ? null : STATION_REGISTRY['52233']?.fallback_stage_mAOD);
    // Oath Lock is inferred from the 52233 - 52234 head difference. Suppress the inference
    // when either reading is a cached fallback or the downstream sensor is offline / stale.
    const downMeasureKey = Object.keys(historyMeasures).find(k => k.startsWith('52234-'))
      || Object.keys(statusMeasures).find(k => k.startsWith('52234-'));
    const downReadings = (downMeasureKey && (historyMeasures?.[downMeasureKey] || statusMeasures?.[downMeasureKey])) || [];
    const downFreshness = Array.isArray(downReadings) && downReadings.length > 0
      ? evaluateStationFreshness(downReadings, {
          stationId: '52234',
          extendedFlatlineHours: topologyData?.station_flatline_hours?.['52234'] ?? statusData?.station_flatline_hours?.['52234']
        })
      : { isOffline: true, isStale: true, isFlatlined: false };
    const oathDegraded = node.telemetry_source === 'cached_fallback' ||
      node.telemetry_source === 'no_data' ||
      downNode?.telemetry_source === 'cached_fallback' ||
      downNode?.telemetry_source === 'no_data' ||
      !Number.isFinite(downStage) || !Number.isFinite(upStageForOath) ||
      (!isReplay && Boolean(downFreshness.isOffline || downFreshness.isStale || downFreshness.isFlatlined));
    const oathEval = oathDegraded
      ? {
          statusText: '⚠️ NOT ASSESSED (52234 reading unavailable)',
          narrative: 'Not assessed: the downstream Monk\'s Leaze reading (52234) is offline, stale or a cached fallback, so no head difference can be inferred.'
        }
      : evaluateOathLock(upStageForOath, downStage);
    return `
      ${activeEventCardHTML}
      ${trajectoryCardHTML}
      <div class="stat-card" style="grid-column: span 2;">
        <span class="stat-title">Differential Head Margin (52233 vs 52234)</span>
        <strong class="stat-val" style="font-size:0.8rem; color:${monksClyseHeadroom?.suppressed ? '#cbd5e1' : (monksClyseHeadroom?.shrinkage_warning ? '#fbbf24' : '#38bdf8')};">${escapeHTML(monksClyseHeadroom?.status_label || '--')}</strong>
      </div>
      <div class="stat-card">
        <span class="stat-title">Monk's Leaze ${renderJargonTerm('Clyse')} Sluice</span>
        <strong class="stat-val" style="font-size:0.78rem; font-family:monospace; color:#38bdf8;">Sill: ${fmtM(T_MONKS.SILL_MAOD)}m • Trigger: ${fmtM(T_MONKS.TRIGGER_MAOD)}m AOD</strong>
      </div>
      <div class="stat-card">
        <span class="stat-title">Oath Lock ${renderJargonTerm('Penning')} (Inferred)</span>
        <strong class="stat-val" style="font-size:0.78rem; font-family:monospace;">${oathEval.statusText}</strong>
      </div>
      <div class="stat-card" style="grid-column: span 2;">
        <span class="stat-title">3-Structure Control Complex (Monk's Leaze, Allermoor &amp; Oath Lock)</span>
        <strong class="stat-val" style="font-size:0.78rem; font-weight:normal; color:#cbd5e1; line-height:1.45;">
          1. <strong>Monk's Leaze ${renderJargonTerm('Clyse')} Sluice:</strong> Concrete Sill ${fmtM(T_MONKS.SILL_MAOD)}m AOD • Headwall ${fmtM(T_MONKS.HEADWALL_MAOD)}m AOD • EA Diversion Trigger ${fmtM(T_MONKS.TRIGGER_MAOD)}m AOD • Sowy Cap ${fmtM(T_MONKS.DOWNSTREAM_ALERT_MAOD)}m AOD.<br/>
          2. <strong>Allermoor Spillway:</strong> ⚠️ Crest pending EA Asset Survey. Allermoor's own crest level is not published; ~7.50m AOD is Beasley's Spillway guidance used only as a proxy and is not used to declare overtopping. When running, EA protocol closes Monk's Leaze ${renderJargonTerm('Clyse')} and curtails upstream tributary pumping at Huish Episcopi, Midelney &amp; Long Load.<br/>
          3. <strong>Oath Lock Twin Radial Gates:</strong> ${oathEval.narrative}
        </strong>
      </div>
    `;
  } else if (node.id === '52157') {
    const isReplay = topologyData?.mode === 'replay';
    const bwReg = STATION_REGISTRY['52157'] || {};
    const bwStage = stage ?? (isReplay ? null : bwReg.fallback_stage_mAOD);
    const hasBwStage = typeof bwStage === 'number' && Number.isFinite(bwStage);
    const bwEval = hasBwStage
      ? evaluateBeerWall(bwStage, bwReg.crest_elevation_mAOD, {
          ksdConveyanceThreshold: bwReg.ksd_conveyance_mAOD,
          channelAlert: bwReg.alert_level_mAOD
        })
      : null;
    return `
      ${activeEventCardHTML}
      ${trajectoryCardHTML}
      <div class="stat-card">
        <span class="stat-title">Sowy Spur &amp; Lang Acre Tilting Weirs</span>
        <strong class="stat-val" style="font-size:0.78rem; font-family:monospace; color:${bwEval?.isTiltingWeirsActive ? '#38bdf8' : '#cbd5e1'};">${!hasBwStage ? '⚪ NO READING AT TIMESTAMP' : (bwEval.isTiltingWeirsActive ? `🔵 ACTIVE CONVEYANCE (≥${fmtM(T_BEER.KSD_CONVEYANCE_MAOD)}m)` : `⚪ PENNING (<${fmtM(T_BEER.KSD_CONVEYANCE_MAOD)}m AOD)`)}</strong>
      </div>
      <div class="stat-card">
        <span class="stat-title">Beer Wall Culverts &amp; Beazeley Spillway</span>
        <strong class="stat-val" style="font-size:0.78rem; font-family:monospace;">${hasBwStage ? `${bwEval.statusText} (${fmtM(T_BEER.CREST_MAOD)}m AOD)` : 'Data unavailable at this time'}</strong>
      </div>
      <div class="stat-card" style="grid-column: span 2;">
        <span class="stat-title">4-Tier Hydraulic Elevation Profile (Greylake / A372)</span>
        <strong class="stat-val" style="font-size:0.78rem; font-weight:normal; color:#cbd5e1; line-height:1.45;">
          • <strong>${fmtM(T_BEER.ALERT_MAOD)}m AOD:</strong> In-channel Sowy high-water alert envelope.<br/>
          • <strong>${fmtM(T_BEER.KSD_CONVEYANCE_MAOD)}m AOD:</strong> Sowy Spur &amp; Lang Acre tilting weirs lower into ${renderJargonTerm('KSD')} conveyance.<br/>
          • <strong>${fmtM(T_BEER.CREST_MAOD)}m AOD:</strong> 4-bay A372 concrete box culverts relief threshold (Beazeley Spillway crest: ⚠️ Pending EA Asset Survey).<br/>
          • <strong>&gt;${fmtM(T_BEER.A372_CROWN_MAOD)}m AOD:</strong> Raised A372 highway carriageway crown (⚠️ Pending As-Built Highways Survey).
        </strong>
      </div>
    `;
  } else {
    return `
      ${activeEventCardHTML}
      ${trajectoryCardHTML}
      <div class="stat-card">
        <span class="stat-title">Spill / Flow Duration</span>
        <strong class="stat-val" id="node-duration-val">${durText}</strong>
      </div>
    `;
  }
}

/**
 * Sluice archetype: Midelney gravity flap sluice (52153) and Monk's Leaze downstream Sowy intake (52234).
 *
 * @param {object} ctx Inspector render context (see `@typedef InspectorStatsContext`).
 * @returns {string}
 */
export function renderSluiceInspectorStats(ctx) {
  const { node, stage, regime, isPolder, isUncalibratedRel, localUnit, datum, useControlStructureCard, topologyData, statusData, historyData, statusMeasures, historyMeasures, activeEventCardHTML, trajectoryCardHTML, huishCutoffMargin, monksClyseHeadroom, traj52152, traj52155 } = ctx;
if (node.id === '52153') {
    const hasStage = typeof stage === 'number' && Number.isFinite(stage);
    const parrettNode = topologyData?.nodes?.find(n => n.id === '52233' || n.id === '52158');
    const parrettStage = typeof parrettNode?.stage_mAOD === 'number' ? parrettNode.stage_mAOD : null;
    const midelneyEval = evaluateMidelney(stage, parrettStage);
    const sluiceColor = !hasStage ? '#cbd5e1' : (midelneyEval.isAlert ? '#ef4444' : (midelneyEval.isHeadLocked ? '#f59e0b' : '#10b981'));
    const sluiceLabel = !hasStage
      ? '⚪ No reading at timestamp'
      : (midelneyEval.isAlert ? '🚨 FSA Overflow / Alert' : (midelneyEval.isHeadLocked ? '🔒 Head-Locked (Pumping)' : '🟢 Gravity Flap Sluice'));
    const fsaLabel = !hasStage
      ? 'Data unavailable at this time'
      : (midelneyEval.isPumping ? '⚡ PUMP TRIGGER MET (≥6.40m, Inferred)' : 'Lead: 6.40m | Duty: 6.70m');
    return `
      ${activeEventCardHTML}
      ${trajectoryCardHTML}
      <div class="stat-card">
        <span class="stat-title">Midelney Sluice State</span>
        <strong class="stat-val" style="color:${sluiceColor}">${sluiceLabel}</strong>
      </div>
      <div class="stat-card">
        <span class="stat-title">West Moor FSA Pumping (Inferred)</span>
        <strong class="stat-val" style="font-size:0.8rem; font-family:monospace;">${fsaLabel}</strong>
      </div>
    `;
}
  const isReplay = topologyData?.mode === 'replay';
  const bwNode = topologyData?.nodes?.find(n => n.id === '52157');
  const bwStage = typeof bwNode?.stage_mAOD === 'number'
    ? bwNode.stage_mAOD
    : (isReplay ? null : STATION_REGISTRY['52157']?.fallback_stage_mAOD);
  const hasBwStage = typeof bwStage === 'number' && Number.isFinite(bwStage);
  const bwReadings = historyData?.measures?.['52157-level-stage-i-15_min-mAOD'] || statusData?.measures?.['52157-level-stage-i-15_min-mAOD'] || [];
  const bwRates = computeStageRates(bwReadings);
  const waveDetected = hasBwStage && ((bwRates.rate_1h_m_per_hr !== null && bwRates.rate_1h_m_per_hr >= 0.02) || bwStage >= T_BEER.ALERT_MAOD);
  return `
    ${activeEventCardHTML}
    ${trajectoryCardHTML}
    <div class="stat-card">
      <span class="stat-title">Sowy Intake Channel Envelope</span>
      <strong class="stat-val" style="font-size:0.78rem; font-family:monospace;">Bed: ${fmtM(T_MONKS.SILL_MAOD)}m • Cap: ${fmtM(T_MONKS.DOWNSTREAM_ALERT_MAOD)}m AOD</strong>
    </div>
    <div class="stat-card">
      <span class="stat-title">Beer Wall (52157) Wave Check</span>
      <strong class="stat-val" style="font-size:0.78rem; font-family:monospace; color:${waveDetected ? '#38bdf8' : '#cbd5e1'};">${!hasBwStage ? '⚪ No reading (--)' : (waveDetected ? `🔵 Wave Active (${bwStage.toFixed(2)}m)` : `⚪ Baseflow (${bwStage.toFixed(2)}m)`)}</strong>
    </div>
    <div class="stat-card" style="grid-column: span 2;">
      <span class="stat-title">Stilling-Well Ponding &amp; Downstream Wave Verification</span>
      <strong class="stat-val" style="font-size:0.78rem; font-weight:normal; color:#cbd5e1; line-height:1.45;">
        When Monk's Leaze ${renderJargonTerm('Clyse')} is shut, the downstream Sowy intake stilling well (52234) frequently ponds at a static flatline (~${fmtM(STATION_REGISTRY['52234']?.fallback_stage_mAOD)}m AOD). Active Sowy conveyance is cross-verified against downstream wave arrival (dh/dt &ge; +0.02m/h) at Beer Wall Upstream (Station 52157).
      </strong>
    </div>
  `;
}

/**
 * Tidal-outfall archetype: Dunball sea door (52163) and inland KSD outfall (E9094).
 *
 * @param {object} ctx Inspector render context (see `@typedef InspectorStatsContext`).
 * @returns {string}
 */
export function renderTidalOutfallInspectorStats(ctx) {
  const { node, stage, regime, isPolder, isUncalibratedRel, localUnit, datum, useControlStructureCard, topologyData, statusData, historyData, statusMeasures, historyMeasures, activeEventCardHTML, trajectoryCardHTML, huishCutoffMargin, monksClyseHeadroom, traj52152, traj52155 } = ctx;
  const isReplay = topologyData?.mode === 'replay';
  const ti = isReplay ? null : (statusData?.tidal_intelligence ?? topologyData?.tidal_intelligence ?? null);
  const seaNode = topologyData?.nodes?.find(n => n.id === '52163');
  const inlandNode = topologyData?.nodes?.find(n => n.id === 'E9094');
  const seaFallback = isReplay ? null : (STATION_REGISTRY['52163']?.fallback_stage_mAOD ?? 0.84);
  const inlandFallback = isReplay ? null : (STATION_REGISTRY.E9094?.fallback_stage_mAOD ?? 2.62);
  const seaVal = node.id === '52163' ? stage : (typeof node.sea_stage_mAOD === 'number' ? node.sea_stage_mAOD : (seaNode?.stage_mAOD ?? seaFallback));
  const inlandVal = node.id === 'E9094' ? stage : (typeof node.inland_stage_mAOD === 'number' ? node.inland_stage_mAOD : (inlandNode?.stage_mAOD ?? inlandFallback));
  const hasBothStages = typeof seaVal === 'number' && Number.isFinite(seaVal) && typeof inlandVal === 'number' && Number.isFinite(inlandVal);
  const isTideLocked = ti?.dunball_tide_lock
    ? (ti.dunball_tide_lock.status === 'TIDE_LOCKED')
    : (hasBothStages ? (seaVal >= inlandVal) : (node.status === 'SLACK_RESTRICTED'));
  const doorStateText = (node.status === 'NO_DATA' || !hasBothStages)
    ? '⚪ NO READING AT TIMESTAMP'
    : (isTideLocked ? '🕒 CLOSED BY TIDE' : '🟢 OPEN');
  const doorStateColor = (node.status === 'NO_DATA' || !hasBothStages)
    ? '#cbd5e1'
    : (isTideLocked ? '#e2e8f0' : '#34d399');
  const outfallStatusText = (node.status === 'NO_DATA' || !hasBothStages)
    ? 'Data unavailable at this time'
    : (isTideLocked ? 'Sea > KSD (Shut)' : 'KSD > Sea (Open)');
  const nextLock = ti?.dunball_tide_lock?.next_lock || null;
  const nextClosureText = nextLock && typeof nextLock.duration_min === 'number'
    ? `≈ ${Math.round(nextLock.duration_min)} min`
    : '--';
  return `
    ${activeEventCardHTML}
    ${trajectoryCardHTML}
    <div class="stat-card" style="grid-column: span 2;">
      <span class="stat-title">Dunball Sea Door State</span>
      <strong class="stat-val" style="color: ${doorStateColor}; font-size:0.84rem;">${doorStateText}</strong>
    </div>
    <div class="stat-card">
      <span class="stat-title">Tidal Outfall Status</span>
      <strong class="stat-val" style="font-size:0.82rem; color:#f8fafc;">${outfallStatusText}</strong>
    </div>
    <div class="stat-card">
      <span class="stat-title">Next Closure by Tide</span>
      <strong class="stat-val" style="font-size:0.82rem; color:#f8fafc;">${escapeHTML(nextClosureText)}</strong>
    </div>
  `;
}

/**
 * Resolves the inspector archetype for a node. Order mirrors the original `inspectNode()`
 * if/else chain so behaviour is unchanged.
 *
 * @param {InspectorStatsContext} ctx
 * @returns {'polder'|'spillway'|'sluice'|'tidal_outfall'|'gauge'}
 */
export function resolveInspectorArchetype(ctx) {
  const { node, isPolder, isUncalibratedRel, useControlStructureCard } = ctx;
  if (node.id === '52120') return 'gauge';
  if (node.id === '52153') return 'sluice';
  if (node.id === '52163' || node.id === 'E9094') return 'tidal_outfall';
  if (isPolder) return 'polder';
  if (useControlStructureCard) return 'spillway';
  if (node.id === '52234') return 'sluice';
  if (isUncalibratedRel) return 'gauge';
  return 'gauge';
}

const ARCHETYPE_RENDERERS = Object.freeze({
  polder: renderPolderInspectorStats,
  spillway: renderSpillwayInspectorStats,
  sluice: renderSluiceInspectorStats,
  tidal_outfall: renderTidalOutfallInspectorStats,
  gauge: renderGaugeInspectorStats
});

/**
 * Pure `#node-stats-grid` HTML for any node (excluding the wave-transit card, which the
 * caller inserts after the trajectory card).
 *
 * @param {InspectorStatsContext} ctx
 * @returns {string}
 */
export function renderInspectorStatsGridHtml(ctx) {
  return ARCHETYPE_RENDERERS[resolveInspectorArchetype(ctx)](ctx);
}

/**
 * Upstream feeder chain stepper cards.
 *
 * @param {object} node
 * @param {object|null} topologyData
 * @returns {string}
 */
export function renderTributaryChainHtml(node, topologyData) {
  if (!node || !Array.isArray(node.upstream_tributaries) || node.upstream_tributaries.length === 0) return '';
const UPSTREAM_STATIONS_META = {
  '52121': { name: 'Sherborne Lake', role: 'Headwater Attenuation Reservoir', loc: 'Sherborne, Dorset' },
  '52130': { name: 'Chetnole (River Wriggle)', role: 'Upper Wriggle Tributary Gauge', loc: 'Chetnole, Dorset' },
  '52117': { name: 'Pen Mill (Yeovil)', role: 'Urban Yeo Early Warning', loc: 'Yeovil, Somerset' },
  '52113': { name: 'Weston Bampfylde (River Cam)', role: 'River Cam Feeder Gauge', loc: 'Weston Bampfylde, Somerset' },
  '52112': { name: 'Ilchester', role: 'Mid-Yeo Floodplain Reach', loc: 'Ilchester, Somerset' },
  '52115': { name: 'Donyatt', role: 'Upper Isle Runoff Gauge', loc: 'Ilminster, Somerset' },
  '52114': { name: 'Ashford Mill', role: 'Mid-Isle Conveyance Reach', loc: 'Ilton, Somerset' },
  '52125': { name: 'West Sedgemoor PS (River Parrett)', role: 'Lower Parrett River-Side Gauge', loc: 'Stathe / Oath, Somerset' }
};
return node.upstream_tributaries.map(stId => {
  const meta = UPSTREAM_STATIONS_META[stId] || { name: `Station ${stId}`, role: 'Feeder Reach', loc: 'Somerset' };
  const feederNode = topologyData?.nodes?.find(n => n.id === stId);
  const feederReg = STATION_REGISTRY[stId];
  const feederIsRel = feederReg?.datum_offset_mAOD === null || feederNode?.is_relative_datum;
  const isReplay = topologyData?.mode === 'replay';
  const feederStageStr = feederIsRel
    ? (typeof feederNode?.stage_local === 'number'
      ? `${feederNode.stage_local.toFixed(2)} ${feederNode.unit || feederReg?.stage_unit || 'm'}`
      : (isReplay ? '--' : `${(feederReg?.fallback_stage_local_m ?? 0).toFixed(2)} ${feederReg?.stage_unit || 'm'}`))
    : (typeof feederNode?.stage_mAOD === 'number'
      ? `${feederNode.stage_mAOD.toFixed(2)}m AOD`
      : (!isReplay && typeof feederReg?.fallback_stage_mAOD === 'number' ? `${feederReg.fallback_stage_mAOD.toFixed(2)}m AOD` : '--'));
  const relBadgeHtml = feederIsRel
    ? `<span class="gauge-rel-badge" title="Local datum only — sea-level height (mAOD) is not published">REL • No mAOD</span>`
    : '';
  return `
    <div class="tributary-step-card">
      <div class="tributary-step-info">
        <span class="tributary-step-name">${escapeHTML(meta.name)} <code style="color:#64748b; font-size:0.75rem;">(${escapeHTML(stId)})</code> ${relBadgeHtml}</span>
        <span class="tributary-step-role">${escapeHTML(meta.role)} • ${escapeHTML(meta.loc)} • <strong>${escapeHTML(feederStageStr)}</strong></span>
      </div>
      <div class="tributary-step-actions">
        <button type="button" class="tributary-step-inspect-btn" data-inspect-node="${escapeAttr(stId)}" title="Inspect ${escapeAttr(meta.name)} on topology map" aria-label="Inspect ${escapeAttr(meta.name)} on topology map">Inspect</button>
        <a href="https://environment.data.gov.uk/flood-monitoring/id/stations/${escapeAttr(stId)}.html" target="_blank" rel="noopener noreferrer" class="tributary-step-link" title="View EA official telemetry for ${escapeAttr(meta.name)}">
          EA ↗
        </a>
      </div>
    </div>
  `;
}).join('');
}

/**
 * Provenance tier rows (surveyed crest, sill, alert, datum, operational plan).
 *
 * @param {object} node
 * @param {object} opts
 * @param {boolean} opts.isPolder
 * @param {boolean} opts.isUncalibratedRel
 * @param {number|null} opts.alertLocal
 * @param {string} opts.localUnit
 * @param {number|null|undefined} opts.datum
 * @returns {Array<object>}
 */
export function buildInspectorProvenanceItems(node, { isPolder, isUncalibratedRel, alertLocal, localUnit, datum }) {
  const provItems = [];
  const prov = node.provenance || STATION_REGISTRY[node.id]?.provenance || {};

  if (node.crest_elevation_mAOD !== undefined && node.crest_elevation_mAOD !== null) {
    const crestProv = prov.crest || { tier: 1, label: 'Surveyed Crest', authority: 'EA Asset Survey (ODN)' };
    provItems.push({
      label: isPolder ? 'Spillway Capacity Crest' : 'Engineered Crest',
      value: `${Number(node.crest_elevation_mAOD).toFixed(2)}m AOD`,
      tier: crestProv.tier,
      tierLabel: crestProv.label,
      authority: crestProv.authority,
      icon: '📐'
    });
  }

  if (node.sill_elevation_mAOD !== undefined && node.sill_elevation_mAOD !== null) {
    const sillProv = prov.sill || { tier: 1, label: 'Surveyed Sill', authority: 'EA Intake Sill Survey' };
    provItems.push({
      label: 'Concrete Intake Sill',
      value: `${Number(node.sill_elevation_mAOD).toFixed(2)}m AOD`,
      tier: sillProv.tier,
      tierLabel: sillProv.label,
      authority: sillProv.authority,
      icon: '📐'
    });
  }

  if (isUncalibratedRel) {
    if (alertLocal !== null) {
      const alertProv = prov.alert || { tier: 2, label: 'EA Local Alert', authority: 'GOV.UK Local Alert Threshold' };
      provItems.push({
        label: 'EA Alert Level (Local)',
        value: `${Number(alertLocal).toFixed(2)} ${localUnit}`,
        tier: alertProv.tier,
        tierLabel: alertProv.label,
        authority: alertProv.authority,
        icon: '📋'
      });
    }
    const datumProv = prov.datum || { tier: 3, label: 'Local Zero Only', authority: 'EA stageScale.datum = 0 (UNSURVEYED)' };
    provItems.push({
      label: 'Ordnance Datum (mAOD)',
      value: 'Unsurveyed (Local Zero Only)',
      tier: datumProv.tier,
      tierLabel: datumProv.label,
      authority: datumProv.authority,
      icon: '⚠️'
    });
  } else if (node.alert_level_mAOD !== undefined && node.alert_level_mAOD !== null) {
    const alertProv = prov.alert || { tier: 3, label: 'EA Typical High', authority: 'EA stageScale.typicalRangeHigh' };
    provItems.push({
      label: 'Typical High Range',
      value: `${Number(node.alert_level_mAOD).toFixed(2)}m AOD`,
      tier: alertProv.tier,
      tierLabel: alertProv.label,
      authority: alertProv.authority,
      icon: alertProv.tier === 2 ? '📋' : (alertProv.tier === 1 ? '📐' : '📊')
    });
  }

  if (datum !== undefined && datum !== null) {
    const datumProv = prov.datum || { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (ODN)' };
    provItems.push({
      label: 'Surveyed Datum (ODN)',
      value: `+${Number(datum).toFixed(2)}m AOD`,
      tier: datumProv.tier,
      tierLabel: datumProv.label,
      authority: datumProv.authority,
      icon: '📐'
    });
  }

  if (prov.operational) {
    provItems.push({
      label: 'Operational Trigger Plan',
      value: isPolder ? 'Mobile Pumps Trigger' : 'Operating Rules',
      tier: prov.operational.tier,
      tierLabel: prov.operational.label,
      authority: prov.operational.authority,
      icon: '📋'
    });
  }

  if (prov.near_crest) {
    provItems.push({
      label: 'Near-Crest Pre-Warning',
      value: '15cm Buffer',
      tier: prov.near_crest.tier,
      tierLabel: prov.near_crest.label,
      authority: prov.near_crest.authority,
      icon: '⚙️'
    });
  }
  return provItems;
}

/**
 * @param {Array<object>} provItems
 * @returns {string}
 */
export function renderProvenanceListHtml(provItems) {
  return provItems.map(item => `
    <div class="provenance-item">
      <div class="provenance-item-meta">
        <span class="provenance-item-label">${escapeHTML(item.label)}:</span>
        <code class="provenance-item-val">${escapeHTML(item.value)}</code>
      </div>
      <span class="prov-pill prov-tier-${item.tier}" 
            title="Tier ${item.tier} (${escapeAttr(item.tierLabel)}): ${escapeAttr(item.authority)}"
            tabindex="0"
            role="note"
            aria-label="Provenance: Tier ${item.tier} ${escapeAttr(item.tierLabel)} - ${escapeAttr(item.authority)}">
        ${item.icon} ${escapeHTML(item.tierLabel)}
      </span>
    </div>
  `).join('');
}

/** @param {object} anomaly `node.sensor_anomaly` (#128). */
export function renderIntegrityAdvisoryHtml(anomaly) {
  return `
        <div class="sensor-integrity-advisory-title">⚠️ ${escapeHTML(anomaly.headline)}</div>
        <p class="sensor-integrity-advisory-body">${escapeHTML(anomaly.message)}</p>
      `;
}

/**
 * Sowy flow corroboration (EA 520618) + Langport Great Bow reference (52230) inner HTML (#129).
 * Returns '' when neither source is fresh.
 */
export function renderSowyCorroborationHtml(nodeId, sc, upRef) {
  const parts = [];
  if (sc && sc.is_fresh && typeof sc.ea_gauged_value === 'number') {
    const flowTone = sc.is_corroborating_diversion ? '#38bdf8' : '#cbd5e1';
    parts.push(`
            <div class="all-time-peak-label">SOWY FLOW · ALLER DROVE BRIDGE (EA 520618)</div>
            <div class="all-time-peak-val"><span style="color:${flowTone};">${sc.ea_gauged_value.toFixed(1)} m³/s</span> <small style="color:#94a3b8; font-weight:400;">3.8 km downstream · ${escapeHTML(sc.quality || 'Unchecked')}</small></div>
          `);
  }
  if (upRef && nodeId === '52233') {
    parts.push(`
            <div class="all-time-peak-label" style="margin-top:0.45rem;">1 KM UPSTREAM REFERENCE (LANGPORT GREAT BOW · 52230)</div>
            <div class="all-time-peak-sub">${upRef.stage_mAOD.toFixed(2)} mAOD</div>
          `);
  }
  return parts.join('');
}

/** All-time recorded peak inner HTML (#112); '' when the node has no record. */
export function renderAllTimePeakHtml(node) {
  const hasPeak = (typeof node.max_on_record_mAOD === 'number' || typeof node.max_on_record_local_m === 'number') && node.max_on_record_at;
  if (!hasPeak) return '';
  const isMaodPeak = typeof node.max_on_record_mAOD === 'number';
  const peakValText = isMaodPeak
    ? `${node.max_on_record_mAOD.toFixed(2)} mAOD`
    : `${node.max_on_record_local_m.toFixed(2)} m (local depth)`;
  const peakDt = new Date(node.max_on_record_at);
  const peakDateText = Number.isFinite(peakDt.getTime())
    ? peakDt.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
    : String(node.max_on_record_at).slice(0, 10);
  const marginLine = (isMaodPeak && typeof node.stage_mAOD === 'number')
    ? (node.max_on_record_mAOD >= node.stage_mAOD
      ? `Currently ${(node.max_on_record_mAOD - node.stage_mAOD).toFixed(2)}m below highest recorded level (EA OGL v3.0)`
      : `Currently ${(node.stage_mAOD - node.max_on_record_mAOD).toFixed(2)}m above prior EA record`)
    : 'EA OGL v3.0 · stageScale.maxOnRecord';
  return `
        <div class="all-time-peak-label">ALL-TIME RECORDED PEAK (EA)</div>
        <div class="all-time-peak-val">${escapeHTML(peakValText)} <small style="color:#94a3b8; font-weight:400;">· ${escapeHTML(peakDateText)}</small></div>
        <div class="all-time-peak-sub">${escapeHTML(marginLine)}</div>
      `;
}

/** Dunball coast-reference provenance note inner HTML. */
export function renderDunballProvenanceHtml(ti) {
  const isFailover = ti?.coastal_nowcast?.reference?.mode === 'FAILOVER';
  const refText = isFailover
    ? 'Ilfracombe (E72439) — backup gauge active while Hinkley Point (52106) is not updating.'
    : 'Hinkley Point (52106).';
  return `
      <p class="dunball-prov-ref"><strong>Coast reference gauge in use:</strong> ${escapeHTML(refText)}</p>
      <p>Tide predictions are built from 5 years of Bristol Channel tide records; door timings were checked against a year of local Dunball readings (usually within ±18–24 min in summer, or up to ~1 hour in winter when drain levels change fast).</p>
      <p class="dunball-prov-attr">Contains Environment Agency data © Crown copyright and database right 2026 (OGL v3.0).</p>
      <p class="dunball-prov-attr">Tidal reference constants derived from UK National Tide Gauge Network (EA / NTSLF / BODC) data (OGL v3.0).</p>
    `;
}

/**
 * Footer link row (visual evidence, dashboard card, camera, CSV, GOV.UK).
 *
 * @param {object} node
 * @param {object} ctx
 * @param {string} ctx.cardTargetId Dashboard card id for the node.
 * @param {object|null} ctx.statusData
 * @param {Array<object>} ctx.eventsData
 * @param {object} [ctx.customRange]
 * @param {string} [ctx.activeRange]
 * @returns {string}
 */
export function renderInspectorFooterLinksHtml(node, { cardTargetId, statusData, eventsData, activeRange = '30d', customRange = null }) {
  const mainGovUkUrl = node.govuk_link || node.ea_link || `https://environment.data.gov.uk/flood-monitoring/id/stations/${node.id}.html`;
  const mainGovUkText = node.govuk_link ? '📊 View GOV.UK Gauge Page ↗' : '📡 View EA Open Telemetry API ↗';
  
  const dashboardCardBtn = `
    <a href="index.html#card-${cardTargetId}" class="ext-link-btn" id="btn-view-dashboard-card" title="View Full Dashboard Card for ${escapeAttr(node.name)}">
      📊 View Full Dashboard Card ↗
    </a>
  `;

  const NODE_CAM_MAP = {
    '52118': 'hookbridge',
    '52127': 'currymoor',
    'currymoor_ps': 'currymoor',
    '52159': 'saltmoor',
    'saltmoor_ps': 'saltmoor',
    '52233': 'monksleaze',
    '52234': 'monksleaze',
    '52157': 'beerwall',
    '52163': 'dunball',
    'E9094': 'dunball'
  };
  const camSite = NODE_CAM_MAP[node.id];
  const camGuideHtml = camSite ? `
    <button type="button" class="ext-link-btn camera-guide-trigger" data-camera-guide="${camSite}" title="Open Layperson Camera Guide">🧭 Camera Guide</button>
  ` : '';

  const NODE_ASSET_CANDIDATES = {
    '52118': ['hookbridge', 'curry_moor', 'stanmoor'],
    '52127': ['curry_moor', 'stanmoor', 'cuts_road', 'new_road_curry'],
    '52158': ['baltmoor_wall', 'a361_burrowbridge', 'stan_moor_road', 'west_sedgemoor'],
    '52159': ['northmoor', 'westonzoyland', 'moorland_new_cut_road'],
    '52157': ['beer_wall', 'beer_wall_a372', 'westonzoyland'],
    '52163': ['dunball_outfall'],
    'E9094': ['dunball_outfall'],
    '52233': ['monks_leaze_clyse', 'allermoor_spillway', 'west_sedgemoor'],
    '52234': ['monks_leaze_clyse', 'allermoor_spillway'],
    '52120': ['wet_moor', 'muchelney_access', 'bicknells_bridge_access'],
    '52153': ['wet_moor']
  };
  const candidateAssets = NODE_ASSET_CANDIDATES[node.id] || [];
  const allKnownEvents = [...(statusData?.active_events || []), ...(eventsData || [])];
  const correlatedEvidenceEvent = allKnownEvents.find(ev => ev && ev.camera_evidence && candidateAssets.includes(ev.asset_id)) || null;
  const evCe = correlatedEvidenceEvent?.camera_evidence || null;
  const evSeqCount = Array.isArray(evCe?.sequence_frames) ? evCe.sequence_frames.length : 0;
  const evIsNight = Boolean(evCe && evCe.fallback_mode === 'NIGHT_TELEMETRY' && evSeqCount === 0);
  const visualEvidenceBtnHtml = (correlatedEvidenceEvent && evCe) ? `
    <button type="button"
            class="ext-link-btn visual-evidence-btn ${evIsNight ? 'visual-evidence-btn-night' : ''} visual-evidence-trigger"
            data-visual-evidence-event-id="${escapeAttr(String(correlatedEvidenceEvent.id || ''))}"
            data-visual-evidence-asset="${escapeAttr(correlatedEvidenceEvent.asset_id || '')}"
            title="${evIsNight ? 'Inspect Night Telemetry Verification' : 'Inspect Archived Event Keyframes & Transition Sequence'}">
      <span aria-hidden="true">${evIsNight ? '🌙' : '📷'}</span> ${evIsNight ? 'Night Telemetry' : `Visual Evidence${evSeqCount > 1 ? ` (${evSeqCount})` : ''}`}
    </button>
  ` : '';

  const cameraHtml = node.id === '52233' ? `
    <a href="https://thecfh.org/parretttonewsom.php#monksleaze" target="_blank" rel="noopener noreferrer" class="ext-link-btn" style="border-color: rgba(56, 189, 248, 0.4); color: #38bdf8;" title="View Monk's Leaze Clyse Spillway Crest &amp; Intake Camera at thecfh.org">📷 Spillway Crest &amp; Intake Camera ↗</a>
  ` : (node.id === '52157' ? `
    <a href="https://thecfh.org/parretttonewsom.php#Beerwall" target="_blank" rel="noopener noreferrer" class="ext-link-btn" style="border-color: rgba(56, 189, 248, 0.4); color: #38bdf8;" title="View Beer Wall Box Culverts &amp; Beazeley Spillway Camera at thecfh.org">📷 Beer Wall Culverts &amp; Beazeley Camera ↗</a>
  ` : '');

  const csvHref = buildHistoryQueryUrl({
    format: 'csv',
    stationId: node.id,
    range: activeRange || '30d',
    customRange
  });
  const csvWindowLabel = activeRange === 'custom' && customRange?.label
    ? customRange.label
    : activeRange;
  const csvDownloadHtml = `
    <a href="${escapeAttr(csvHref)}" download class="ext-link-btn csv-download-btn" id="node-csv-download" title="Download ${escapeAttr(csvWindowLabel)} stage telemetry as CSV (EA OGL v3.0)">⬇ Download CSV (${escapeHTML(csvWindowLabel)})</a>
  `;

  const tmCameraIds = resolveTimeMachineCameraIds(node.id);
  const timeMachineBtnHtml = tmCameraIds.length > 0 ? `
    <button type="button"
            class="ext-link-btn camera-timemachine-trigger"
            id="btn-inspector-camera-timemachine"
            data-tm-station="${escapeAttr(node.id)}"
            data-tm-cameras="${escapeAttr(tmCameraIds.join(','))}"
            title="Open 7-Day Buffered Camera Replay for ${escapeAttr(node.name)}">
      🕒 7d Camera Replay
    </button>
  ` : '';

  return `
    ${timeMachineBtnHtml}
    ${visualEvidenceBtnHtml}
    ${dashboardCardBtn}
    ${cameraHtml}
    ${camGuideHtml}
    ${csvDownloadHtml}
    <a href="${escapeAttr(mainGovUkUrl)}" target="_blank" rel="noopener noreferrer" class="ext-link-btn" id="node-govuk-link">${escapeHTML(mainGovUkText)}</a>
  `;
}

/**
 * Renders `#node-wave-transit-card` directly inside `#node-stats-grid` below `#node-trajectory-card`
 * (`grid-column: 1 / -1`). Clear text status card + >=44px clickable jump button; zero mini-charts/sparklines.
 */
export function renderInspectorWaveTransitCard(nodeId, waveLag) {
  if (!waveLag || typeof waveLag !== 'object') return '';

  let groundLabel = waveLag.regime_selector?.ground_label || 'Baseflow: Unknown';
  const spines = waveLag.spines || {};
  const convergence = waveLag.langport_convergence || null;
  const secondWave = waveLag.second_wave || null;
  const tideCollision = waveLag.tide_lock_collision || null;
  const relief = waveLag.relief_on_the_way || null;

  const incomingMap = {
    '52109': '52108->52109',
    '52118': '52162->52118',
    '52119': '52116->52119',
    '52233': '52119->52233',
    '52120': '52119->52120'
  };
  const outgoingMap = {
    '52108': '52108->52109',
    '52162': '52162->52118',
    '52116': '52116->52119'
  };

  let variant = 'muted';
  let titleText = '🌊 Upstream Wave-Lag & Timing';
  const badges = [];
  const paragraphs = [];
  let disclaimerText = null;
  let jumpTargetId = null;
  let jumpLabel = null;

  if (nodeId === '52125') {
    const unsurveyed = waveLag.unsurveyed_stations?.['52125'] || WAVE_LAG_SPINES.unsurveyed_stations['52125'];
    titleText = '🌊 Upstream Wave-Lag Status (Unsurveyed Reach)';
    badges.push({ tone: 'slate', text: `${unsurveyed?.status || 'UNSURVEYED_LAG'} (n=0 archive events)` });
    paragraphs.push(
      'West Sedgemoor PS River-Side (52125) has zero historical lag events in the 384-day archive and is omitted from archive threat bands. No automated arrival window is published here.'
    );
    jumpTargetId = '52233';
    jumpLabel = "Inspect Upstream Monk's Leaze (52233) →";
  } else if (nodeId === '52163') {
    titleText = '🌊 Outfall Surge Watch';
    const tideTransitKey = tideCollision?.collisions?.[0]?.pair_id || tideCollision?.open_ebb_transits?.[0]?.pair_id || '52119->52233';
    if (spines[tideTransitKey]?.ground_label) groundLabel = spines[tideTransitKey].ground_label;
    if (tideCollision?.status === 'COLLISION') {
      variant = 'tide';
      badges.push({ tone: 'tide', text: tideCollision.label || '🕒 Crest × Tide-Lock Overlap' });
      const primary = tideCollision.collisions?.[0];
      const tideClock = primary ? formatWaveClockUK(primary.tide_start_at, primary.tide_end_at) : null;
      const stormExtraH = Number.isFinite(Number(tideCollision.storm_tail_extra_h)) ? Number(tideCollision.storm_tail_extra_h) : 2.5;
      const stormNote = tideCollision.storm_tail_widened
        ? ` (+${stormExtraH.toFixed(1)}h storm-surge buffer included)`
        : '';
      paragraphs.push(tideCollision.detail || 'Incoming crest window overlaps Dunball high-tide closure.');
      if (tideClock) paragraphs.push(`Tide-lock window: ${tideClock} UK${stormNote}.`);
      disclaimerText = 'Observational timing & astronomical tide window — not a flood forecast.';
      jumpTargetId = primary?.upstream_id || '52233';
      jumpLabel = `Inspect Upstream Gauge (${jumpTargetId}) →`;
    } else if (tideCollision?.status === 'OPEN_EBB') {
      variant = 'emerald';
      badges.push({ tone: 'emerald', text: tideCollision.label || '🟢 ARRIVAL ON OPEN EBB' });
      const stormExtraH = Number.isFinite(Number(tideCollision.storm_tail_extra_h)) ? Number(tideCollision.storm_tail_extra_h) : 2.5;
      const stormNote = tideCollision.storm_tail_widened
        ? ` Checked with +${stormExtraH.toFixed(1)}h storm-surge buffer.`
        : '';
      paragraphs.push(`${tideCollision.detail || 'Incoming crest window falls between Dunball high-tide closures.'}${stormNote}`);
      disclaimerText = 'Observational timing & astronomical tide window — not a flood forecast.';
      jumpTargetId = tideCollision.open_ebb_transits?.[0]?.upstream_id || '52233';
      jumpLabel = `Inspect Upstream Gauge (${jumpTargetId}) →`;
    } else {
      paragraphs.push('No upstream flood crest is currently in transit toward Dunball Sea Outfall.');
      jumpTargetId = '52233';
      jumpLabel = "Inspect Upstream Monk's Leaze (52233) →";
    }
  } else if (incomingMap[nodeId]) {
    const pairKey = incomingMap[nodeId];
    const spine = spines[pairKey];
    if (spine?.ground_label) groundLabel = spine.ground_label;
    const isTone = spine?.spine_group === 'tone';
    const spineRelief = isTone ? relief?.by_spine?.tone : relief?.by_spine?.parrett;
    const spineReload = isTone ? secondWave?.by_spine?.tone : secondWave?.by_spine?.parrett;

    if (spineRelief?.active) {
      variant = 'emerald';
      badges.push({ tone: 'emerald', text: isTone ? '🟢 Relief on the Way (River Tone)' : '🟢 Relief on the Way (River Parrett)' });
    }
    if (spineReload) {
      variant = 'amber';
      badges.push({ tone: 'amber', text: '🔄 Second Wave Reloading Upstream' });
    }
    if ((nodeId === '52233' || nodeId === '52120') && convergence?.active) {
      const convTone = (convergence.high_stage && convergence.arm_count >= 3) ? 'amber' : 'sky';
      if (variant === 'muted') variant = convTone;
      badges.push({ tone: convTone, text: convergence.label });
    }
    const hasParrettCollision = nodeId === '52233'
      && tideCollision?.status === 'COLLISION'
      && Array.isArray(tideCollision.collisions)
      && tideCollision.collisions.some(c => c && c.pair_id === '52119->52233');
    if (hasParrettCollision) {
      badges.push({ tone: 'tide', text: '🕒 Crest × Tide-Lock Overlap' });
    }

    if (spine?.in_transit) {
      if (variant === 'muted') variant = 'sky';
      titleText = `🌊 Upstream Wave: ${formatWaveReachLabel(spine)}`;
      if (spine.summary_text) paragraphs.push(spine.summary_text);
        const etaText = formatWaveEtaText(spine);
      if (etaText) paragraphs.push(`${etaText}.`);
      if (spine.archive_context?.summary_text) {
        paragraphs.push(spine.archive_context.summary_text);
      }
      if (spine.lag_window?.storage_widening_note) {
        paragraphs.push(spine.lag_window.storage_widening_note);
      }
      disclaimerText = 'Observational timing & archive base-rates — not a flood forecast.';
    } else if (spine?.upstream_stale) {
      paragraphs.push(spine.summary_text || 'Upstream gauge is stale (>6h since last reading; crest timing paused).');
    } else if (spine?.bore_gate_suppressed) {
      const isMinPeakGate = /minimum-peak/i.test(String(spine.bore_gate_reason || ''));
      paragraphs.push(
        isMinPeakGate
          ? 'Minor Bathpool (52162) ripple below typical river range — no flood crest currently in transit toward Hookbridge.'
          : 'Shallow Hookbridge ripples (< 6.10 mAOD) are filtered unless Bathpool (52162) rises by >= 0.20m.'
      );
    } else if (spineRelief?.active) {
      paragraphs.push(spineRelief.reason || 'All active upstream feeders are cleanly receding while the trunk remains elevated.');
    } else {
      const upShort = (spine?.upstream_name || spine?.upstream_id || 'Upstream').split('(')[0].trim();
      const downShort = (spine?.downstream_name || spine?.downstream_id || 'Downstream').split('(')[0].trim();
      const reachName = (spine?.upstream_id && spine?.downstream_id)
        ? `${upShort} (${spine.upstream_id}) → ${downShort} (${spine.downstream_id})`
        : (spine?.label || pairKey);
      paragraphs.push(`${upShort} (${spine?.upstream_id || '--'}) is steady — no flood crest currently in transit along ${reachName}.`);
    }

    if (spine?.upstream_id) {
      const upShort = (spine.upstream_name || spine.upstream_id).split('(')[0].trim();
      jumpTargetId = spine.upstream_id;
      jumpLabel = `Inspect Upstream Feeder (${upShort} ${spine.upstream_id}) →`;
    }
  } else if (outgoingMap[nodeId]) {
    const pairKey = outgoingMap[nodeId];
    const spine = spines[pairKey];
    if (spine?.ground_label) groundLabel = spine.ground_label;
    const gaugeReload = secondWave?.by_gauge?.[nodeId];
    if (gaugeReload?.reloading) {
      variant = 'amber';
      badges.push({ tone: 'amber', text: `🔄 Second Wave Reloading (+${gaugeReload.rise_6h_m.toFixed(2)}m in 6h)` });
    }
    if (spine?.in_transit) {
      if (variant === 'muted') variant = 'sky';
      if (spine.summary_text) paragraphs.push(spine.summary_text);
      if (spine.archive_context?.summary_text) paragraphs.push(spine.archive_context.summary_text);
      disclaimerText = 'Observational timing & archive base-rates — not a flood forecast.';
    } else if (spine?.upstream_stale) {
      paragraphs.push(spine.summary_text || 'Upstream gauge is stale (>6h since last reading; crest timing paused).');
    } else {
      const downShort = (spine?.downstream_name || spine?.downstream_id || 'downstream').split('(')[0].trim();
      paragraphs.push(`Monitoring upper feeder crest turnarounds toward ${downShort} (${spine?.downstream_id || pairKey}).`);
    }
    if (spine?.downstream_id) {
      const downShort = (spine.downstream_name || spine.downstream_id).split('(')[0].trim();
      jumpTargetId = spine.downstream_id;
      jumpLabel = `Inspect Downstream Trunk (${downShort} ${spine.downstream_id}) →`;
    }
  } else if (nodeId === '52153') {
    titleText = '🌊 Langport Confluence Arm (River Isle)';
    if (convergence?.active) {
      const convTone = (convergence.high_stage && convergence.arm_count >= 3) ? 'amber' : 'sky';
      variant = convTone;
      badges.push({ tone: convTone, text: convergence.label });
    }
    paragraphs.push(
      'Midelney (52153) participates in multi-arm convergence timing into Langport & Monk\'s Leaze alongside Gaw Bridge (52119) and Huish Episcopi (52120). Standalone 52153 lag timing is not published.'
    );
    jumpTargetId = '52233';
    jumpLabel = "Inspect Downstream Monk's Leaze (52233) →";
  } else if (nodeId === '52158') {
    if (spines['52119->52233']?.ground_label) groundLabel = spines['52119->52233'].ground_label;
    const parrettRelief = relief?.by_spine?.parrett;
    const parrettReload = secondWave?.by_spine?.parrett;
    if (parrettRelief?.active) {
      variant = 'emerald';
      badges.push({ tone: 'emerald', text: '🟢 Relief on the Way (River Parrett)' });
    }
    if (parrettReload) {
      variant = 'amber';
      badges.push({ tone: 'amber', text: '🔄 Second Wave Reloading (Upper Parrett)' });
    }
    paragraphs.push(
      parrettRelief?.active
        ? (parrettRelief.reason || 'Upper Parrett feeders receding while trunk stays elevated.')
        : 'Baltmoor Wall (52158) levels are governed by downstream tidal & spillway plateaus; monitor upper Parrett timing at Monk\'s Leaze (52233).'
    );
    jumpTargetId = '52233';
    jumpLabel = "Inspect Upstream Monk's Leaze (52233) →";
  } else {
    return '';
  }

  const baseflow = formatWaveBaseflowLabel(groundLabel);
  const badgesHtml = renderWaveBadgesHtml(badges);
  const bodyHtml = [
    ...paragraphs.map(p => `<p class="wave-transit-summary">${escapeHTML(p)}</p>`),
    disclaimerText ? `<div class="wave-transit-disclaimer">${escapeHTML(disclaimerText)}</div>` : ''
  ].join('');

  return `
    <div class="stat-card wave-transit-stat-card wave-transit--${escapeAttr(variant)}" id="node-wave-transit-card">
      <div class="wave-transit-header">
        <span class="stat-title">${escapeHTML(titleText)}</span>
        <span class="wave-transit-ground" title="${escapeAttr(baseflow.tooltip)}">${escapeHTML(baseflow.text)}</span>
      </div>
      ${badgesHtml ? `<div class="wave-transit-badges">${badgesHtml}</div>` : ''}
      <div class="wave-transit-body">${bodyHtml}</div>
      ${jumpTargetId ? `
        <button type="button" class="wave-transit-jump-btn" data-inspect-node="${escapeAttr(jumpTargetId)}">
          ${escapeHTML(jumpLabel)}
        </button>
      ` : ''}
    </div>
  `;
}
