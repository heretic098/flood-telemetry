/**
 * River Network Topology Map Client Script
 * Handles real-time telemetry fetching, SVG rendering, catchment filtering,
 * status token ring rendering, animated flow paths, and side-by-side node inspection drawer.
 */

import {
  evaluateSpillway,
  evaluateSowyChannel,
  formatHeadDelta,
  escapeHTML,
  escapeAttr,
  getSeasonalRegime,
  getActiveCrestHeight,
  DEFAULT_TOPOLOGY_NODES,
  DEFAULT_TOPOLOGY_EDGES,
  STATION_REGISTRY,
  HYDRO_THRESHOLDS,
  GAUGE_DATUMS,
  STATION_BASELINES,
  computeTrendVector,
  computeTrajectoryMetrics,
  evaluateHuishCutoffMargin,
  evaluateMonksClyseHeadroom,
  disambiguateRiverTrend,
  formatClearanceText,
  evaluateStationFreshness,
  TOPOLOGY_NETWORK_CONFIG,
  PATCH_PROFILES,
  buildAreaMappings,
  PRECIPITATION_PALETTE,
  RADAR_RATE_PALETTE,
  classifyRainfallIntensity,
  RAINGAUGE_REGISTRY,
  RAINGAUGE_PROVENANCE,
  evaluateWaveLag
} from './hydro_engine.js';
import topologyCoordinates from './config/topology_coordinates.json' with { type: 'json' };

import { initJargonPopovers, renderJargonTerm } from './jargon_popover.js';
import { setCameraEventsCatalog, initCameraGuideTriggers } from './camera_guide.js';
import { openCameraTimeMachine, resolveTimeMachineCameraIds } from './modules/camera_modal.js';
import { buildHistoryQueryUrl } from './time_window.js';
import { initTimeRangeControls } from './modules/custom_range_picker.js';
import {
  REPLAY_CORRELATED_CAMERAS,
  REPLAY_RADAR_PROVENANCE,
  buildReplayEventMarkers,
  buildReplaySnapshot,
  buildReplayStageReadingsForCamera,
  buildReplayTimeline,
  formatReplayUtcTimestamp,
  isRadarAvailableAtTimestamp
} from './modules/topology_replay.js';
import { createRefreshController } from './modules/refresh_controller.js';
import { setupOfflineBanner as setupResilienceBanner } from './modules/network_resilience.js';
import { applyFreshnessPill } from './modules/dom_utils.js';
import { buildStaffGaugePanel, loadFrame } from './modules/staff_gauge_panel.js';
import { mountTideWatchStrip, renderTideOutlookPanel } from './modules/tide_outlook_ui.js';
import { loadUpstreamContextIntoDetails } from './modules/ea_warnings_panel.js';
import {
  renderInspectorStatsGridHtml,
  renderActiveEventCardHtml,
  renderTrajectoryCardHtml,
  renderTributaryChainHtml,
  buildInspectorProvenanceItems,
  renderProvenanceListHtml,
  renderIntegrityAdvisoryHtml,
  renderSowyCorroborationHtml,
  renderAllTimePeakHtml,
  renderDunballProvenanceHtml,
  renderInspectorFooterLinksHtml,
  renderInspectorWaveTransitCard
} from './modules/topology_inspector_renderers.js';
import {
  COMPARISON_MAX_GAUGES,
  getCorridorPresets,
  renderNodeCatchmentRainfallCardHtml,
  renderComparisonTrayHtml,
  bindComparisonTrayCrosshair
} from './modules/topology_comparison_tray.js';

// Re-exported for existing consumers/tests; implementation lives in the shared renderer module.
export { renderInspectorWaveTransitCard };

import {
  renderInspectorSparkline,
  bindInspectorSparklineEvents,
  renderDualSparkline,
  bindSparklineEvents
} from './sparkline.js';

/**
 * Everything the topology view needs to paint one moment in time. The live poller and the
 * Issue #114 storm-replay scrubber both build one of these and hand it to
 * `renderTopologyState()` so replay and live share a single renderer ([RULE-PAR-01]).
 *
 * @typedef {object} TopologySnapshot
 * @property {'live'|'replay'} mode `replay` marks archived data (never fetched live).
 * @property {string|null} timestampIso Moment the snapshot represents (ISO 8601 UTC), or null when unknown.
 * @property {object|null} topologyData `/api/topology` payload (`{ nodes, edges, ... }`).
 * @property {object|null} statusData `/api/status` payload.
 * @property {object|null} historyData `/api/history` payload (`{ measures }`).
 * @property {Array<object>} eventsData Event ledger rows (`/api/events`).
 * @property {object|null} rainfallData `/api/rainfall` payload.
 */

let snapshotMode = 'live';
let snapshotTimestampIso = null;
let topologyData = null;
let statusData = null;
let historyData = null;
let rainfallData = null;
let rainfallLayerActive = true;
let eventsData = [];
let activeFilter = 'all';
let activeStatusFilter = null;
let selectedNodeId = '52118'; // Default selection: Hookbridge Spillway
export let refreshController = null;

// Village & Area Focus Mappings (Issue #5)
// Threshold labels derived from the single source of truth [RULE-SSOT-01]
const T_MONKS = HYDRO_THRESHOLDS["52233"] || {};
const T_BEER = HYDRO_THRESHOLDS["52157"] || {};
const fmtM = (v) => (typeof v === "number" ? v.toFixed(2) : "—");

export const AREA_MAPPINGS = buildAreaMappings(PATCH_PROFILES);

let activeAreaFilter = null;

// Node layout mapping loaded from declarative config (src/js/config/topology_coordinates.json) [RULE-SSOT-01]
const NODE_COORDINATES = topologyCoordinates.nodes;
const DEFAULT_VIEWBOX = topologyCoordinates.viewBox;
let currentViewBox = { ...DEFAULT_VIEWBOX };
let isPanning = false;
let panStart = { x: 0, y: 0 };
let isDragMoved = false;


let currentActiveRange = '24h';
let currentCustomRange = null;
let timeRangeController = null;
let lastSuccessfulSyncTime = null;
let liveSnapshotAbortController = null;
let liveSnapshotFetchSeq = 0;

// Issue #109: Multi-Gauge Wave-Travel Comparison Tray & Catchment Rainfall Card State
let pinnedCompareIds = ['52108', '52109', '52111', '52162', '52118'];
let activeComparePresetId = 'tone_corridor';
let compareRainLaneEnabled = true;
let compareMobileCollapsed = typeof window !== 'undefined' ? window.innerWidth < 1024 : false;
let compareLimitNotice = '';
let compareCrosshairTeardown = null;
let activeRainfallCardZoneId = null;

// Issue #114: Multi-Day Storm & Event Replay State
let replayActive = false;
let replayPlaying = false;
let replaySpeed = 1;
let replayWindowRange = '7d';
let replayPlayTimer = null;
let replayTimeline = [];
let replayIndex = 0;
let replayHistoryData = null;
let replayEventsData = [];
let replayRadarPayload = null;
let replayMarkers = [];

export function setupOfflineBanner() {
  return setupResilienceBanner({
    bannerId: 'network-offline-banner',
    onOnline: async () => { await loadTopologyData(false); },
    getLastSyncTime: () => lastSuccessfulSyncTime
  });
}

function setupPeriodListeners() {
  timeRangeController = initTimeRangeControls({
    initialRange: currentActiveRange,
    onChange: async ({ range, customRange }) => {
      currentActiveRange = range;
      currentCustomRange = customRange;
      if (replayActive) {
        await loadReplayWindowData();
      } else {
        await loadTopologyData(false);
      }
    },
    fetchArchiveBounds: async () => {
      try {
        const res = await fetch('/api/history?range=24h&station=52118');
        if (!res.ok) return null;
        const json = await res.json();
        return json?.archive_bounds || null;
      } catch {
        return null;
      }
    }
  });
  currentActiveRange = timeRangeController.getRange();
  currentCustomRange = timeRangeController.getCustomRange();
}

function stopReplayPlayback() {
  replayPlaying = false;
  if (replayPlayTimer) {
    clearInterval(replayPlayTimer);
    replayPlayTimer = null;
  }
  const playBtn = document.getElementById('replay-play-btn');
  if (playBtn) {
    playBtn.innerHTML = '<span aria-hidden="true">▶</span> Play';
    playBtn.setAttribute('aria-label', 'Play archived storm replay');
  }
}

function setLiveControlsPaused(paused) {
  const liveToggle = document.getElementById('live-toggle');
  if (liveToggle) {
    liveToggle.classList.toggle('live-pill--paused', paused);
    if (paused) {
      liveToggle.innerHTML = '<span>⏸ Live paused</span>';
      liveToggle.setAttribute('title', 'Live polling paused during archived replay');
    } else {
      liveToggle.innerHTML = '<span class="live-dot"></span><span>RIVER NETWORK MAP</span>';
      liveToggle.setAttribute('title', 'Telemetry System Operational');
    }
  }
  const countdownPill = document.getElementById('countdown-pill');
  if (countdownPill && paused) {
    countdownPill.classList.remove('refreshing', 'syncing');
    countdownPill.innerText = '⏸ Live paused';
  }
  const refreshBtn = document.getElementById('btn-refresh-now');
  if (refreshBtn) {
    refreshBtn.disabled = Boolean(paused);
  }
  const enterReplayBtn = document.getElementById('btn-enter-replay');
  if (enterReplayBtn) {
    enterReplayBtn.classList.toggle('active', Boolean(paused));
    enterReplayBtn.setAttribute('aria-pressed', paused ? 'true' : 'false');
  }
}

function renderReplayCameraStrip(targetIso) {
  const container = document.getElementById('replay-camera-tiles');
  if (!container) return;
  const ageMs = Date.now() - Date.parse(targetIso || '');
  const within7d = Number.isFinite(ageMs) && ageMs >= -15 * 60 * 1000 && ageMs <= 7 * 24 * 60 * 60 * 1000;

  const tiles = [...REPLAY_CORRELATED_CAMERAS];
  if (selectedNodeId && !tiles.some((t) => t.stationId === selectedNodeId)) {
    const selectedCams = resolveTimeMachineCameraIds(selectedNodeId);
    if (selectedCams.length > 0) {
      const nodeObj = topologyData?.nodes?.find((n) => n.id === selectedNodeId);
      tiles.unshift({
        stationId: selectedNodeId,
        label: nodeObj?.name || `Station ${selectedNodeId}`,
        cameraIds: selectedCams
      });
    }
  }

  container.innerHTML = tiles.map((tile) => {
    const camsAttr = tile.cameraIds.join(',');
    const subNote = within7d ? '7d buffer' : 'Outside 7d buffer';
    return `
      <button type="button"
              class="replay-camera-tile${within7d ? '' : ' replay-camera-tile--outside'}"
              data-replay-cam-station="${escapeAttr(tile.stationId)}"
              data-replay-cam-ids="${escapeAttr(camsAttr)}"
              data-replay-cam-label="${escapeAttr(tile.label)}"
              title="Open 7-Day Camera Replay for ${escapeAttr(tile.label)} at ${escapeAttr(formatReplayUtcTimestamp(targetIso))}">
        <span class="replay-cam-tile-title">📷 ${escapeHTML(tile.label)}</span>
        <span class="replay-cam-tile-sub">${escapeHTML(subNote)}</span>
      </button>
    `;
  }).join('');
}

function renderReplayAtIndex(idx) {
  if (!replayActive || replayTimeline.length === 0) return;
  const clamped = Math.max(0, Math.min(replayTimeline.length - 1, idx));
  replayIndex = clamped;
  const targetIso = replayTimeline[clamped];

  const snapshot = buildReplaySnapshot({
    historyData: replayHistoryData,
    eventsData: replayEventsData,
    targetIso,
    networkConfig: TOPOLOGY_NETWORK_CONFIG,
    nowMs: Date.now(),
    radarPayload: replayRadarPayload
  });

  renderTopologyState(snapshot);

  const utcLabel = formatReplayUtcTimestamp(targetIso);
  const safetyTsEl = document.getElementById('replay-safety-timestamp');
  if (safetyTsEl) safetyTsEl.textContent = `— ${utcLabel}`;

  const currentTimeEl = document.getElementById('replay-current-time-label');
  if (currentTimeEl) currentTimeEl.textContent = `🕒 ${utcLabel}`;

  const sliderEl = document.getElementById('replay-timeline-scrubber');
  if (sliderEl) {
    sliderEl.max = String(Math.max(0, replayTimeline.length - 1));
    sliderEl.value = String(clamped);
  }

  const radarPill = document.getElementById('replay-radar-pill');
  const radarAttr = document.getElementById('replay-radar-attribution');
  const radarState = snapshot.replayMeta?.radar || isRadarAvailableAtTimestamp(targetIso, Date.now(), replayRadarPayload);
  if (radarPill) {
    radarPill.textContent = radarState.label;
    radarPill.classList.toggle('replay-radar-pill--muted', !radarState.available);
    radarPill.classList.toggle('replay-radar-pill--active', Boolean(radarState.available));
  }
  if (radarAttr) {
    radarAttr.textContent = radarState.available
      ? `${REPLAY_RADAR_PROVENANCE.attribution} • EA gauges (OGL v3.0)`
      : 'EA gauges (OGL v3.0) • Met Office 7d radar buffer covers the most recent 168h only';
  }

  renderReplayCameraStrip(targetIso);
}

function stepReplayByMinutes(deltaMinutes) {
  if (!replayActive || replayTimeline.length === 0) return;
  const currentMs = Date.parse(replayTimeline[replayIndex] || '');
  if (!Number.isFinite(currentMs)) return;
  const targetMs = currentMs + deltaMinutes * 60 * 1000;
  let bestIdx = replayIndex;
  let bestDiff = Infinity;
  for (let i = 0; i < replayTimeline.length; i++) {
    const ms = Date.parse(replayTimeline[i]);
    if (!Number.isFinite(ms)) continue;
    const diff = Math.abs(ms - targetMs);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  renderReplayAtIndex(bestIdx);
}

function startReplayPlayback() {
  if (!replayActive || replayTimeline.length <= 1) return;
  stopReplayPlayback();
  replayPlaying = true;
  const playBtn = document.getElementById('replay-play-btn');
  if (playBtn) {
    playBtn.innerHTML = '<span aria-hidden="true">⏸</span> Pause';
    playBtn.setAttribute('aria-label', 'Pause archived storm replay');
  }
  const stepMs = replaySpeed === 4 ? 200 : (replaySpeed === 2 ? 400 : 800);
  replayPlayTimer = setInterval(() => {
    if (!replayActive) {
      stopReplayPlayback();
      return;
    }
    const nextIdx = replayIndex + 1 >= replayTimeline.length ? 0 : replayIndex + 1;
    renderReplayAtIndex(nextIdx);
  }, stepMs);
}

function populateReplayEventControls() {
  const selectEl = document.getElementById('replay-event-jump');
  const markersEl = document.getElementById('replay-event-markers');
  replayMarkers = buildReplayEventMarkers(replayEventsData, replayTimeline);

  if (selectEl) {
    const optionsHtml = replayMarkers.map((m) => (
      `<option value="${m.timelineIndex}">${escapeHTML(m.label)}</option>`
    )).join('');
    selectEl.innerHTML = replayMarkers.length > 0
      ? `<option value="">Jump to Event (${replayMarkers.length})</option>${optionsHtml}`
      : '<option value="">No flood events in window</option>';
  }

  if (markersEl) {
    markersEl.innerHTML = replayMarkers.map((m) => (
      `<span class="replay-event-marker replay-marker-${escapeAttr(m.zone)}" style="left: ${m.pct}%;" title="${escapeAttr(m.label)}"></span>`
    )).join('');
  }

  const startEl = document.getElementById('replay-bounds-start');
  const endEl = document.getElementById('replay-bounds-end');
  if (startEl) {
    startEl.textContent = replayTimeline.length > 0 ? formatReplayUtcTimestamp(replayTimeline[0]) : '--';
  }
  if (endEl) {
    endEl.textContent = replayTimeline.length > 0 ? formatReplayUtcTimestamp(replayTimeline[replayTimeline.length - 1]) : '--';
  }
}

function syncReplayWindowUI() {
  document.querySelectorAll('.replay-window-btn[data-replay-window]').forEach((btn) => {
    const win = btn.getAttribute('data-replay-window');
    const active = win === replayWindowRange;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  const badgeEl = document.getElementById('replay-window-badge');
  if (badgeEl) {
    const labelMap = { '24h': 'Last 24h', '7d': 'Last 7 days', '30d': 'Last 30 days' };
    const winLabel = replayWindowRange === 'custom'
      ? `Custom (${currentCustomRange?.label || 'selected dates'})`
      : (labelMap[replayWindowRange] || replayWindowRange);
    const spanStr = replayTimeline.length >= 2
      ? ` · ${formatReplayUtcTimestamp(replayTimeline[0]).replace(/ \d{2}:\d{2} UTC$/, '')} – ${formatReplayUtcTimestamp(replayTimeline[replayTimeline.length - 1]).replace(/ \d{2}:\d{2} UTC$/, '')}`
      : '';
    badgeEl.textContent = `Scanning: ${winLabel}${spanStr}`;
  }
}

async function loadReplayWindowData() {
  const replayRange = (replayWindowRange === 'custom' && currentCustomRange?.fromIso && currentCustomRange?.toIso)
    ? 'custom'
    : (['24h', '7d', '30d'].includes(replayWindowRange) ? replayWindowRange : '7d');
  const historyUrl = replayRange === 'custom'
    ? buildHistoryQueryUrl({ format: 'json', range: 'custom', customRange: currentCustomRange, downsample: 'raw' })
    : buildHistoryQueryUrl({ format: 'json', range: replayRange, downsample: replayRange === '30d' ? '1h' : 'raw' });

  syncReplayWindowUI();

  const [histRes, evRes, radarRes] = await Promise.allSettled([
    fetch(historyUrl),
    fetch('/api/events?limit=100'),
    fetch('/api/rainfall?period=7d')
  ]);

  if (histRes.status === 'fulfilled' && histRes.value.ok) {
    replayHistoryData = await histRes.value.json();
    if (replayHistoryData?.archive_bounds && timeRangeController) {
      timeRangeController.updateArchiveBounds(replayHistoryData.archive_bounds);
    }
  } else if (!replayHistoryData) {
    replayHistoryData = historyData || { status: 'ok', measures: {} };
  }

  if (evRes.status === 'fulfilled' && evRes.value.ok) {
    const evJson = await evRes.value.json();
    if (Array.isArray(evJson?.events)) {
      replayEventsData = evJson.events;
    }
  } else if (!replayEventsData.length) {
    replayEventsData = Array.isArray(eventsData) ? eventsData : [];
  }

  if (radarRes.status === 'fulfilled' && radarRes.value.ok) {
    replayRadarPayload = await radarRes.value.json();
  }

  replayTimeline = buildReplayTimeline(replayHistoryData?.measures || {}, {
    resolution: replayHistoryData?.resolution || null
  });
  if (replayTimeline.length === 0) {
    replayTimeline = [new Date().toISOString()];
  }
  syncReplayWindowUI();
  populateReplayEventControls();
  renderReplayAtIndex(replayTimeline.length - 1);
}

export async function enterReplayMode() {
  stopReplayPlayback();
  replayActive = true;
  // Default to a scannable 7-day window unless the user explicitly selected Custom Dates
  replayWindowRange = (currentActiveRange === 'custom' && currentCustomRange?.fromIso && currentCustomRange?.toIso)
    ? 'custom'
    : '7d';
  if (refreshController) refreshController.pause();
  setLiveControlsPaused(true);

  const timeEl = document.getElementById('replay-current-time-label');
  if (timeEl) timeEl.textContent = '🕒 Loading archived replay…';

  document.getElementById('replay-safety-banner')?.classList.remove('hidden');
  document.getElementById('storm-replay-bar')?.classList.remove('hidden');

  await loadReplayWindowData();
}

export async function exitReplayMode() {
  stopReplayPlayback();
  replayActive = false;
  snapshotMode = 'live';
  setLiveControlsPaused(false);

  document.getElementById('replay-safety-banner')?.classList.add('hidden');
  document.getElementById('storm-replay-bar')?.classList.add('hidden');

  const freshnessPill = document.getElementById('ea-freshness-pill');
  if (freshnessPill) freshnessPill.textContent = '📡 Refreshing live telemetry…';
  const alertBanner = document.getElementById('alert-banner');
  if (alertBanner && alertBanner.textContent?.includes('ARCHIVED REPLAY')) {
    alertBanner.className = 'alert-banner banner-secure';
    alertBanner.textContent = 'Restoring live Somerset Levels telemetry…';
  }

  if (refreshController) refreshController.resume();
  await loadTopologyData(false);
}

function setupReplayControls() {
  const enterBtn = document.getElementById('btn-enter-replay');
  if (enterBtn) {
    enterBtn.addEventListener('click', () => {
      if (replayActive) {
        void exitReplayMode();
      } else {
        void enterReplayMode();
      }
    });
  }

  document.getElementById('btn-replay-return-live')?.addEventListener('click', () => {
    void exitReplayMode();
  });
  document.getElementById('btn-replay-bar-return-live')?.addEventListener('click', () => {
    void exitReplayMode();
  });

  document.getElementById('replay-play-btn')?.addEventListener('click', () => {
    if (replayPlaying) stopReplayPlayback();
    else startReplayPlayback();
  });

  document.getElementById('replay-step-back-btn')?.addEventListener('click', () => {
    stopReplayPlayback();
    stepReplayByMinutes(-15);
  });

  document.getElementById('replay-step-fwd-btn')?.addEventListener('click', () => {
    stopReplayPlayback();
    stepReplayByMinutes(15);
  });

  document.querySelectorAll('.replay-speed-btn[data-replay-speed]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const spd = parseInt(btn.getAttribute('data-replay-speed') || '1', 10);
      replaySpeed = [1, 2, 4].includes(spd) ? spd : 1;
      document.querySelectorAll('.replay-speed-btn[data-replay-speed]').forEach((b) => {
        const active = parseInt(b.getAttribute('data-replay-speed') || '1', 10) === replaySpeed;
        b.classList.toggle('active', active);
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      if (replayPlaying) {
        startReplayPlayback();
      }
    });
  });

  document.querySelectorAll('.replay-window-btn[data-replay-window]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextWin = btn.getAttribute('data-replay-window');
      if (!nextWin || nextWin === replayWindowRange) return;
      stopReplayPlayback();
      replayWindowRange = nextWin;
      const timeEl = document.getElementById('replay-current-time-label');
      if (timeEl) timeEl.textContent = '🕒 Loading archived replay…';
      void loadReplayWindowData();
    });
  });

  const sliderEl = document.getElementById('replay-timeline-scrubber');
  const tooltipEl = document.getElementById('replay-scrubber-tooltip');
  if (sliderEl) {
    sliderEl.addEventListener('input', (e) => {
      stopReplayPlayback();
      const idx = parseInt(e.target.value, 10);
      if (Number.isInteger(idx)) {
        renderReplayAtIndex(idx);
      }
    });
    if (tooltipEl) {
      sliderEl.addEventListener('pointermove', (e) => {
        if (!replayActive || replayTimeline.length === 0) return;
        const rect = sliderEl.getBoundingClientRect();
        if (!rect.width) return;
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        const hoverIdx = Math.round(ratio * (replayTimeline.length - 1));
        const hoverIso = replayTimeline[hoverIdx];
        if (!hoverIso) return;
        let label = formatReplayUtcTimestamp(hoverIso);
        const hoverPct = ratio * 100;
        const nearMarker = replayMarkers.find((m) => Math.abs(m.pct - hoverPct) <= 2.0);
        if (nearMarker) {
          label += ` • ${nearMarker.label}`;
        }
        tooltipEl.textContent = label;
        tooltipEl.style.left = `${Math.max(10, Math.min(90, hoverPct)).toFixed(1)}%`;
        tooltipEl.classList.remove('hidden');
      });
      sliderEl.addEventListener('pointerleave', () => {
        tooltipEl.classList.add('hidden');
      });
    }
  }

  const jumpSelect = document.getElementById('replay-event-jump');
  if (jumpSelect) {
    jumpSelect.addEventListener('change', (e) => {
      stopReplayPlayback();
      const idx = parseInt(e.target.value, 10);
      if (Number.isInteger(idx)) {
        renderReplayAtIndex(idx);
      }
    });
  }

  const camStrip = document.getElementById('replay-camera-tiles');
  if (camStrip) {
    camStrip.addEventListener('click', (e) => {
      const tile = e.target.closest('.replay-camera-tile');
      if (!tile) return;
      const stationId = tile.getAttribute('data-replay-cam-station') || '';
      const rawIds = tile.getAttribute('data-replay-cam-ids') || '';
      const label = tile.getAttribute('data-replay-cam-label') || `Station ${stationId}`;
      const cameraIds = rawIds.split(',').map((s) => s.trim()).filter(Boolean);
      const targetIso = replayTimeline[replayIndex] || snapshotTimestampIso || new Date().toISOString();
      openCameraTimeMachine({
        stationId,
        cameraIds,
        timestampIso: targetIso,
        stageReadings: buildReplayStageReadingsForCamera(topologyData, stationId, targetIso),
        stationLabel: label
      }, tile);
    });
  }
}

async function initTopology() {
  initJargonPopovers();
  initCameraGuideTriggers();
  setupOfflineBanner();
  setupPeriodListeners();
  if (typeof window !== 'undefined' && window.location) {
    const urlParams = new URLSearchParams(window.location.search);
    const stationParam = urlParams.get('station') || urlParams.get('node');
    const catchmentParam = urlParams.get('catchment');
    const areaParam = urlParams.get('area');

    if (catchmentParam && ['all', 'tone', 'parrett', 'sowy_ksd', 'tributaries'].includes(catchmentParam)) {
      activeFilter = catchmentParam;
    }
    if (areaParam && AREA_MAPPINGS[areaParam]) {
      activeAreaFilter = areaParam;
      if (!stationParam && AREA_MAPPINGS[areaParam].primaryNodeId) {
        selectedNodeId = AREA_MAPPINGS[areaParam].primaryNodeId;
      }
    }
    if (stationParam) {
      selectedNodeId = stationParam;
    }
  }

  setupFilterListeners();
  setupRainfallLayerToggle();
  setupAreaFocusListeners();
  setupLegendListeners();
  setupMobileControlsToggle();
  setupComparisonTrayControls();
  setupSVGDelegation();
  setupZoomPanControls();
  setupKeyboardNavigation();
  setupReplayControls();

  if (typeof window !== 'undefined' && window.innerWidth < 768) {
    currentViewBox = computeInitialMobileViewBox(activeAreaFilter, selectedNodeId);
    applyViewBox();
  }

  const btnCompare = document.getElementById('btn-inspector-compare');
  if (btnCompare && !btnCompare.dataset.bound) {
    btnCompare.dataset.bound = 'true';
    btnCompare.addEventListener('click', () => {
      if (selectedNodeId) {
        toggleComparePin(selectedNodeId);
      }
    });
  }

  const inspectorDrawer = document.getElementById('node-inspector-drawer');
  if (inspectorDrawer && !inspectorDrawer._tmInspectorBound) {
    inspectorDrawer._tmInspectorBound = true;
    inspectorDrawer.addEventListener('click', (e) => {
      const btn = e.target.closest('.camera-timemachine-trigger');
      if (!btn) return;
      e.preventDefault();
      const stationId = btn.getAttribute('data-tm-station') || selectedNodeId || '';
      const rawIds = btn.getAttribute('data-tm-cameras') || '';
      const cameraIds = rawIds ? rawIds.split(',').map((s) => s.trim()).filter(Boolean) : resolveTimeMachineCameraIds(stationId);
      const nodeObj = topologyData?.nodes?.find((n) => n.id === stationId);
      const targetIso = snapshotMode === 'replay'
        ? (snapshotTimestampIso || new Date().toISOString())
        : (statusData?.system_timestamps?.latest_ea_reading_at || snapshotTimestampIso || new Date().toISOString());
      openCameraTimeMachine({
        stationId,
        cameraIds,
        timestampIso: targetIso,
        stageReadings: buildReplayStageReadingsForCamera(topologyData, stationId, targetIso),
        stationLabel: nodeObj?.name || `Station ${stationId}`
      }, btn);
    });
  }

  // Re-sync active state on area focus buttons
  if (activeAreaFilter) {
    const activeBtn = document.querySelector(`.area-pill-btn[data-area="${activeAreaFilter}"]`);
    if (activeBtn) {
      activeBtn.classList.add('active');
      activeBtn.setAttribute('aria-pressed', 'true');
    }
  }
  
  const btnClose = document.getElementById('btn-inspector-close');
  if (btnClose) {
    btnClose.addEventListener('click', deselectNode);
  }

  const upstreamCtxEl = document.getElementById('node-upstream-context');
  if (upstreamCtxEl) {
    upstreamCtxEl.addEventListener('toggle', () => {
      if (upstreamCtxEl.open) {
        const stId = upstreamCtxEl.dataset.trailStationId;
        if (stId) {
          loadUpstreamContextIntoDetails(upstreamCtxEl, { stationId: stId });
        }
      }
    });
  }

  await loadTopologyData();
  
  // Set up 60-second auto-refresh via shared controller
  refreshController = createRefreshController({
    intervalMs: 60000,
    countdownPillId: 'countdown-pill',
    refreshBtnId: 'btn-refresh-now',
    onRefresh: async () => { await loadTopologyData(true); }
  });
  refreshController.start();
}

export function setupAreaFocusListeners() {
  const areaButtons = document.querySelectorAll('.area-pill-btn');
  areaButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      const areaKey = btn.getAttribute('data-area');
      const area = AREA_MAPPINGS[areaKey];
      if (!area) return;

      if (activeAreaFilter === areaKey) {
        // Toggle off area filter
        activeAreaFilter = null;
        areaButtons.forEach(b => {
          b.classList.remove('active');
          b.setAttribute('aria-pressed', 'false');
        });
        syncUrlState();
        renderSVGNetwork();
        return;
      }

      activeAreaFilter = areaKey;
      areaButtons.forEach(b => {
        const isMatch = b.getAttribute('data-area') === areaKey;
        b.classList.toggle('active', isMatch);
        b.setAttribute('aria-pressed', isMatch ? 'true' : 'false');
      });

      // Switch catchment button if area is associated with specific catchment
      if (area.catchment && area.catchment !== activeFilter) {
        activeFilter = area.catchment;
        const filterBtns = document.querySelectorAll('.filter-buttons .filter-btn[data-catchment]');
        filterBtns.forEach(fb => {
          const match = fb.getAttribute('data-catchment') === activeFilter;
          fb.classList.toggle('active', match);
          fb.setAttribute('aria-pressed', match ? 'true' : 'false');
        });
      }

      inspectNode(area.primaryNodeId, false, { scrollIntoView: true });
      syncUrlState();
    });
  });
}

function computeInitialMobileViewBox(areaKey, nodeId) {
  const mobileW = 660;
  const mobileH = 400;
  let focusX = 415;
  let focusY = 298;

  if (areaKey && AREA_MAPPINGS[areaKey]?.primaryNodeId && NODE_COORDINATES[AREA_MAPPINGS[areaKey].primaryNodeId]) {
    const c = NODE_COORDINATES[AREA_MAPPINGS[areaKey].primaryNodeId];
    focusX = c.x;
    focusY = c.y;
  } else if (nodeId && NODE_COORDINATES[nodeId]) {
    const c = NODE_COORDINATES[nodeId];
    focusX = c.x;
    focusY = c.y;
  }

  const maxX = Math.max(0, DEFAULT_VIEWBOX.w - mobileW);
  const maxY = Math.max(0, DEFAULT_VIEWBOX.h - mobileH);
  const x = Math.round(Math.max(0, Math.min(maxX, focusX - mobileW / 2)));
  const y = Math.round(Math.max(0, Math.min(maxY, focusY - mobileH * 0.42)));
  return { x, y, w: mobileW, h: mobileH };
}

function updateMobileControlsSummary() {
  const labelEl = document.getElementById('topology-controls-active-label');
  if (!labelEl) return;
  const activeCatchBtn = document.querySelector('.filter-btn[data-catchment].active');
  const catchText = activeCatchBtn ? activeCatchBtn.textContent.trim() : 'All Catchments';
  const parts = [catchText];
  if (activeAreaFilter && AREA_MAPPINGS[activeAreaFilter]) {
    parts.push(AREA_MAPPINGS[activeAreaFilter].name.split('(')[0].trim());
  }
  if (activeStatusFilter) {
    parts.push(activeStatusFilter);
  }
  labelEl.innerText = parts.join(' • ');
}

function setupMobileControlsToggle() {
  const toggleBtn = document.getElementById('btn-toggle-topology-controls');
  const panel = document.getElementById('topology-controls-panel');
  if (!toggleBtn || !panel) return;
  updateMobileControlsSummary();
  if (toggleBtn.dataset.bound) return;
  toggleBtn.dataset.bound = 'true';
  toggleBtn.addEventListener('click', () => {
    const isOpen = panel.classList.toggle('is-open');
    toggleBtn.setAttribute('aria-expanded', String(isOpen));
    const chevron = toggleBtn.querySelector('.topology-controls-chevron');
    if (chevron) chevron.innerText = isOpen ? '▴' : '▾';
  });
}

function syncCompareButtonState() {
  const btn = document.getElementById('btn-inspector-compare');
  if (!btn || !selectedNodeId) return;
  const pinIdx = pinnedCompareIds.indexOf(selectedNodeId);
  if (pinIdx >= 0) {
    btn.innerText = `Pinned #${pinIdx + 1}`;
    btn.classList.add('is-pinned');
    btn.setAttribute('aria-pressed', 'true');
  } else {
    btn.innerText = '+ Compare';
    btn.classList.remove('is-pinned');
    btn.setAttribute('aria-pressed', 'false');
  }
}

function resolveMatchingComparePreset(ids) {
  const presets = getCorridorPresets();
  for (const p of presets) {
    if (Array.isArray(p.stations) && p.stations.length === ids.length && p.stations.every((id, i) => id === ids[i])) {
      return p.id;
    }
  }
  return null;
}

function toggleComparePin(stationId) {
  if (!stationId) return;
  const idx = pinnedCompareIds.indexOf(stationId);
  if (idx >= 0) {
    pinnedCompareIds = pinnedCompareIds.filter(id => id !== stationId);
    compareLimitNotice = '';
  } else if (pinnedCompareIds.length >= COMPARISON_MAX_GAUGES) {
    compareLimitNotice = `Maximum ${COMPARISON_MAX_GAUGES} gauges can be compared at once — unpin one or click Clear.`;
    renderComparisonTray();
    return;
  } else {
    pinnedCompareIds = [...pinnedCompareIds, stationId];
    compareLimitNotice = '';
  }
  activeComparePresetId = resolveMatchingComparePreset(pinnedCompareIds);
  syncCompareButtonState();
  renderComparisonTray();
  renderSVGNetwork();
}

function renderComparisonTray() {
  const trayEl = document.getElementById('comparison-tray');
  if (!trayEl) return;
  if (typeof compareCrosshairTeardown === 'function') {
    compareCrosshairTeardown();
    compareCrosshairTeardown = null;
  }
  trayEl.innerHTML = renderComparisonTrayHtml({
    pinnedStationIds: pinnedCompareIds,
    activePresetId: activeComparePresetId,
    rainLaneEnabled: compareRainLaneEnabled,
    activeRange: currentActiveRange,
    customRange: currentCustomRange,
    isReplay: snapshotMode === 'replay',
    isMobileCollapsed: compareMobileCollapsed,
    topologyData,
    statusData,
    historyData,
    rainfallData,
    pinLimitNotice: compareLimitNotice
  });
  compareCrosshairTeardown = bindComparisonTrayCrosshair(trayEl, { refreshController });
}

function setupComparisonTrayControls() {
  const trayEl = document.getElementById('comparison-tray');
  if (!trayEl || trayEl.dataset.bound) return;
  trayEl.dataset.bound = 'true';
  trayEl.addEventListener('click', (e) => {
    const presetBtn = e.target.closest('.cmp-preset-btn');
    if (presetBtn) {
      const presetId = presetBtn.getAttribute('data-corridor-preset');
      const preset = getCorridorPresets().find(p => p.id === presetId);
      if (preset) {
        pinnedCompareIds = [...preset.stations];
        activeComparePresetId = preset.id;
        compareLimitNotice = '';
        syncCompareButtonState();
        renderComparisonTray();
        renderSVGNetwork();
      }
      return;
    }
    if (e.target.closest('#btn-toggle-rain-lane')) {
      compareRainLaneEnabled = !compareRainLaneEnabled;
      renderComparisonTray();
      return;
    }
    if (e.target.closest('#btn-clear-comparison')) {
      pinnedCompareIds = [];
      activeComparePresetId = null;
      compareLimitNotice = '';
      syncCompareButtonState();
      renderComparisonTray();
      renderSVGNetwork();
      return;
    }
    if (e.target.closest('#btn-toggle-comparison-tray')) {
      compareMobileCollapsed = !compareMobileCollapsed;
      renderComparisonTray();
    }
  });
}

function deselectNode() {
  selectedNodeId = null;
  syncUrlState();
  renderSVGNetwork();
  const placeholder = document.getElementById('inspector-placeholder');
  const content = document.getElementById('inspector-content');
  if (placeholder) placeholder.classList.remove('hidden');
  if (content) content.classList.add('hidden');
  const tideOutlookSection = document.getElementById('node-tide-outlook-section');
  if (tideOutlookSection) {
    tideOutlookSection.classList.add('hidden');
    tideOutlookSection.innerHTML = '';
  }
  const catchmentRainCard = document.getElementById('node-catchment-rainfall-card');
  if (catchmentRainCard) {
    catchmentRainCard.classList.add('hidden');
    catchmentRainCard.innerHTML = '';
  }
  document.getElementById('node-dunball-provenance')?.remove();
  const titleRow = document.querySelector('.inspector-sparkline-section .sparkline-title-row');
  if (titleRow) {
    titleRow.innerHTML = '<span>24h Stage Hydrograph Trend</span><span class="sparkline-station-badge" id="node-sparkline-badge">--</span>';
  }
}

function syncUrlState() {
  if (typeof window === 'undefined' || !window.location) return;
  const params = new URLSearchParams();
  if (selectedNodeId) params.set('station', selectedNodeId);
  if (activeFilter && activeFilter !== 'all') params.set('catchment', activeFilter);
  if (activeAreaFilter) params.set('area', activeAreaFilter);
  const newQuery = params.toString() ? `?${params.toString()}` : window.location.pathname;
  window.history.replaceState(null, '', newQuery);
}

function setupKeyboardNavigation() {
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const activeEl = document.activeElement;
      if (activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA')) return;
      if (selectedNodeId) {
        deselectNode();
      }
    }
  });
}

function setupLegendListeners() {
  const legendItems = document.querySelectorAll('.topology-legend .legend-item');
  legendItems.forEach(item => {
    item.addEventListener('click', () => {
      const status = item.getAttribute('data-status');
      if (activeStatusFilter === status) {
        activeStatusFilter = null;
        legendItems.forEach(li => li.classList.remove('active-filter'));
      } else {
        activeStatusFilter = status;
        legendItems.forEach(li => li.classList.remove('active-filter'));
        item.classList.add('active-filter');
      }
      renderSVGNetwork();
      updateMobileControlsSummary();
    });
  });
}

function setupZoomPanControls() {
  const svg = document.getElementById('topology-svg');
  const btnZoomIn = document.getElementById('btn-zoom-in');
  const btnZoomOut = document.getElementById('btn-zoom-out');
  const btnZoomReset = document.getElementById('btn-zoom-reset');

  if (btnZoomIn) btnZoomIn.addEventListener('click', () => zoomView(0.8));
  if (btnZoomOut) btnZoomOut.addEventListener('click', () => zoomView(1.25));
  if (btnZoomReset) btnZoomReset.addEventListener('click', () => resetView());

  if (!svg) return;

  const wrapper = document.getElementById('svg-wrapper');
  if (wrapper) {
    wrapper.addEventListener('wheel', (e) => {
      e.preventDefault();
      const zoomFactor = e.deltaY < 0 ? 0.9 : 1.1;
      const rect = svg.getBoundingClientRect();
      const mouseX = e.clientX - rect.left;
      const mouseY = e.clientY - rect.top;
      const svgX = currentViewBox.x + (mouseX / rect.width) * currentViewBox.w;
      const svgY = currentViewBox.y + (mouseY / rect.height) * currentViewBox.h;
      zoomViewAt(zoomFactor, svgX, svgY);
    }, { passive: false });
  }

  svg.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    isPanning = true;
    isDragMoved = false;
    panStart = { x: e.clientX, y: e.clientY };
    svg.classList.add('panning');
  });

  window.addEventListener('mousemove', (e) => {
    if (!isPanning) return;
    const dx = e.clientX - panStart.x;
    const dy = e.clientY - panStart.y;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      isDragMoved = true;
    }
    const svgRect = svg.getBoundingClientRect();
    const scaleX = currentViewBox.w / svgRect.width;
    const scaleY = currentViewBox.h / svgRect.height;

    currentViewBox.x -= dx * scaleX;
    currentViewBox.y -= dy * scaleY;
    panStart = { x: e.clientX, y: e.clientY };
    applyViewBox();
  });

  window.addEventListener('mouseup', () => {
    if (isPanning) {
      isPanning = false;
      svg.classList.remove('panning');
    }
  });

  let touchStartDist = 0;
  svg.addEventListener('touchstart', (e) => {
    if (e.touches.length === 1) {
      isPanning = true;
      isDragMoved = false;
      panStart = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    } else if (e.touches.length === 2) {
      isPanning = false;
      touchStartDist = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY
      );
    }
  }, { passive: true });

  svg.addEventListener('touchmove', (e) => {
    if (isPanning && e.touches.length === 1) {
      const dx = e.touches[0].clientX - panStart.x;
      const dy = e.touches[0].clientY - panStart.y;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) isDragMoved = true;
      const svgRect = svg.getBoundingClientRect();
      currentViewBox.x -= dx * (currentViewBox.w / svgRect.width);
      currentViewBox.y -= dy * (currentViewBox.h / svgRect.height);
      panStart = { x: e.touches[0].clientX, y: e.touches[0].clientY };
      applyViewBox();
    } else if (e.touches.length === 2 && touchStartDist > 0) {
      const currentDist = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY
      );
      const factor = touchStartDist / currentDist;
      zoomView(factor);
      touchStartDist = currentDist;
    }
  }, { passive: true });

  svg.addEventListener('touchend', () => {
    isPanning = false;
  }, { passive: true });
}

function zoomView(factor) {
  const centerX = currentViewBox.x + currentViewBox.w / 2;
  const centerY = currentViewBox.y + currentViewBox.h / 2;
  zoomViewAt(factor, centerX, centerY);
}

function zoomViewAt(factor, focusX, focusY) {
  const minW = 240;
  const maxW = 1920;
  const newW = Math.max(minW, Math.min(maxW, currentViewBox.w * factor));
  const newH = Math.max(155, Math.min(1240, currentViewBox.h * factor));

  currentViewBox.x = focusX - (focusX - currentViewBox.x) * (newW / currentViewBox.w);
  currentViewBox.y = focusY - (focusY - currentViewBox.y) * (newH / currentViewBox.h);
  currentViewBox.w = newW;
  currentViewBox.h = newH;

  applyViewBox();
}

function resetView() {
  currentViewBox = { ...DEFAULT_VIEWBOX };
  applyViewBox();
}

function applyViewBox() {
  const svg = document.getElementById('topology-svg');
  const zoomDisplay = document.getElementById('zoom-level-display');

  if (svg) {
    svg.setAttribute('viewBox', `${currentViewBox.x.toFixed(1)} ${currentViewBox.y.toFixed(1)} ${currentViewBox.w.toFixed(1)} ${currentViewBox.h.toFixed(1)}`);
  }

  if (zoomDisplay) {
    const scalePct = Math.round((DEFAULT_VIEWBOX.w / currentViewBox.w) * 100);
    zoomDisplay.innerText = `${scalePct}%`;
  }
}

function setupSVGDelegation() {
  const svg = document.getElementById('topology-svg');
  if (!svg) return;

  svg.addEventListener('click', (e) => {
    if (isDragMoved) return; // Prevent selection when dragging to pan
    const group = e.target.closest('.topology-node-group');
    if (group) {
      const id = group.getAttribute('data-id');
      if (e.shiftKey) {
        e.preventDefault();
        toggleComparePin(id);
        return;
      }
      inspectNode(id, false, { scrollIntoView: true });
      return;
    }
    const badge = e.target.closest('.topology-edge-badge');
    if (badge) {
      const targetId = badge.getAttribute('data-target-node');
      if (targetId) {
        inspectNode(targetId, false, { scrollIntoView: true });
      }
      return;
    }
    const rainBadge = e.target.closest('.upland-rainfall-badge');
    if (rainBadge) {
      const targetId = rainBadge.getAttribute('data-target-node');
      if (targetId) {
        inspectNode(targetId, false, { scrollIntoView: true });
      }
    }
  });

  svg.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      const group = e.target.closest('.topology-node-group');
      if (group) {
        e.preventDefault();
        const id = group.getAttribute('data-id');
        inspectNode(id, true, { scrollIntoView: true });
        return;
      }
      const badge = e.target.closest('.topology-edge-badge');
      if (badge) {
        e.preventDefault();
        const targetId = badge.getAttribute('data-target-node');
        if (targetId) {
          inspectNode(targetId, true, { scrollIntoView: true });
        }
        return;
      }
      const rainBadge = e.target.closest('.upland-rainfall-badge');
      if (rainBadge) {
        e.preventDefault();
        const targetId = rainBadge.getAttribute('data-target-node');
        if (targetId) {
          inspectNode(targetId, true, { scrollIntoView: true });
        }
      }
    }
  });
}

export function setupRainfallLayerToggle() {
  const btn = document.getElementById('btn-rainfall-layer');
  if (!btn) return;
  btn.classList.toggle('active', rainfallLayerActive);
  btn.setAttribute('aria-pressed', String(rainfallLayerActive));
  btn.addEventListener('click', () => {
    rainfallLayerActive = !rainfallLayerActive;
    btn.classList.toggle('active', rainfallLayerActive);
    btn.setAttribute('aria-pressed', String(rainfallLayerActive));
    renderSVGNetwork();
  });
}

export function setupFilterListeners() {
  const filterBtns = document.querySelectorAll('.filter-btn[data-catchment]');
  filterBtns.forEach(btn => {
    if (btn.getAttribute('data-catchment') === activeFilter) {
      filterBtns.forEach(b => {
        b.classList.remove('active');
        b.setAttribute('aria-pressed', 'false');
      });
      btn.classList.add('active');
      btn.setAttribute('aria-pressed', 'true');
    }

    btn.addEventListener('click', () => {
      filterBtns.forEach(b => {
        b.classList.remove('active');
        b.setAttribute('aria-pressed', 'false');
      });
      btn.classList.add('active');
      btn.setAttribute('aria-pressed', 'true');
      activeFilter = btn.getAttribute('data-catchment') || 'all';

      // Auto-synchronize drawer selection if currently selected node is outside active catchment
      if (selectedNodeId && activeFilter !== 'all') {
        const currentNode = topologyData?.nodes?.find(n => n.id === selectedNodeId);
        if (currentNode && !isNodeMatchingFilter(currentNode)) {
          const PRIMARY_HERO_NODES = {
            'tone': '52118',       // Hookbridge Spillway
            'parrett': '52158',    // Baltmoor Wall Spillway
            'tributaries': '52120',// Huish Episcopi PS
            'sowy_ksd': '52233'    // Monk's Leaze Clyse
          };
          const heroId = PRIMARY_HERO_NODES[activeFilter];
          if (heroId) {
            inspectNode(heroId);
          } else {
            deselectNode();
          }
        }
      }

      syncUrlState();
      renderSVGNetwork();
      updateMobileControlsSummary();
    });
  });
}





/**
 * Normalises a partial snapshot into the full `TopologySnapshot` contract.
 *
 * @param {Partial<TopologySnapshot>} [partial]
 * @returns {TopologySnapshot}
 */
export function createTopologySnapshot(partial = {}) {
  const src = partial || {};
  return {
    mode: src.mode === 'replay' ? 'replay' : 'live',
    timestampIso: typeof src.timestampIso === 'string' && src.timestampIso ? src.timestampIso : null,
    topologyData: src.topologyData ?? null,
    statusData: src.statusData ?? null,
    historyData: src.historyData ?? null,
    eventsData: Array.isArray(src.eventsData) ? src.eventsData : [],
    rainfallData: src.rainfallData ?? null
  };
}

/**
 * The snapshot currently on screen (a fresh object; the data slices are shared by reference).
 *
 * @returns {TopologySnapshot}
 */
export function getTopologySnapshot() {
  return createTopologySnapshot({
    mode: snapshotMode,
    timestampIso: snapshotTimestampIso,
    topologyData,
    statusData,
    historyData,
    eventsData,
    rainfallData
  });
}

/**
 * Network layer: fetches the five live feeds and merges them over the last good snapshot
 * (a failed feed keeps its previous data). Performs no rendering.
 *
 * @returns {Promise<TopologySnapshot>}
 */
export async function fetchLiveTopologySnapshot() {
  if (liveSnapshotAbortController) {
    liveSnapshotAbortController.abort();
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  liveSnapshotAbortController = controller;
  const seq = ++liveSnapshotFetchSeq;
  const fetchOpts = controller?.signal ? { signal: controller.signal } : undefined;

  const historyUrl = currentActiveRange === 'custom' && currentCustomRange?.fromIso && currentCustomRange?.toIso
    ? buildHistoryQueryUrl({ format: 'json', range: 'custom', customRange: currentCustomRange })
    : buildHistoryQueryUrl({ format: 'json', range: currentActiveRange });
  const rainfallPromise = (currentActiveRange === '7d' || currentActiveRange === '30d' || currentActiveRange === '90d')
    ? fetch(`/api/rainfall?period=${encodeURIComponent(currentActiveRange)}`, fetchOpts)
    : (fetchOpts ? fetch('/api/rainfall', fetchOpts) : fetch('/api/rainfall'));
  const results = await Promise.allSettled([
    fetch('/api/topology', fetchOpts),
    fetch('/api/status', fetchOpts),
    fetch(historyUrl, fetchOpts),
    fetch('/api/events?limit=30', fetchOpts),
    rainfallPromise
  ]);

  if (seq !== liveSnapshotFetchSeq || controller?.signal?.aborted) {
    return null;
  }

  let nextTopology = topologyData;
  let nextStatus = statusData;
  let nextHistory = historyData;
  let nextEvents = eventsData;
  let nextRainfall = rainfallData;

  if (results[0].status === 'fulfilled' && results[0].value.ok) {
    nextTopology = await results[0].value.json();
    lastSuccessfulSyncTime = new Date();
  } else if (!nextTopology) {
    nextTopology = { nodes: DEFAULT_TOPOLOGY_NODES, edges: DEFAULT_TOPOLOGY_EDGES };
  }

  if (results[1].status === 'fulfilled' && results[1].value.ok) {
    nextStatus = await results[1].value.json();
    lastSuccessfulSyncTime = new Date();
  }

  if (results[2].status === 'fulfilled' && results[2].value.ok) {
    nextHistory = await results[2].value.json();
    if (nextHistory?.archive_bounds && timeRangeController) {
      timeRangeController.updateArchiveBounds(nextHistory.archive_bounds);
    }
  }

  if (results[3]?.status === 'fulfilled' && results[3].value.ok) {
    const evJson = await results[3].value.json();
    if (Array.isArray(evJson?.events)) {
      nextEvents = evJson.events;
    }
  }

  if (results[4]?.status === 'fulfilled' && results[4].value.ok) {
    nextRainfall = await results[4].value.json();
  }

  return createTopologySnapshot({
    mode: 'live',
    timestampIso: new Date().toISOString(),
    topologyData: nextTopology,
    statusData: nextStatus,
    historyData: nextHistory,
    eventsData: nextEvents,
    rainfallData: nextRainfall
  });
}

function syncCameraEventsCatalog() {
  const activeEvents = Array.isArray(statusData?.active_events) ? statusData.active_events : [];
  const seenEventIds = new Set();
  const mergedCatalog = [];
  for (const ev of [...activeEvents, ...eventsData]) {
    if (!ev) continue;
    const key = ev.id !== undefined ? `id:${ev.id}` : `${ev.asset_id}:${ev.start_time}`;
    if (!seenEventIds.has(key)) {
      seenEventIds.add(key);
      mergedCatalog.push(ev);
    }
  }
  setCameraEventsCatalog(mergedCatalog);
}

function mountTideWatch() {
  const mountEl = document.getElementById('tide-watch-strip');
  if (snapshotMode === 'replay') {
    if (mountEl) {
      mountEl.classList.add('hidden');
      mountEl.innerHTML = '';
    }
    return;
  }
  const ti = statusData?.tidal_intelligence ?? topologyData?.tidal_intelligence ?? null;
  mountTideWatchStrip(mountEl, ti, {
    onInspectDunball: () => {
      inspectNode('52163', false, { scrollIntoView: true });
    }
  });
}

/**
 * Presentation layer: paints one `TopologySnapshot` (header banner, tide watch strip, SVG
 * network and the active node inspector). It never fetches live feeds, so the Issue #114
 * replay scrubber can pass archived snapshots through the exact same code path.
 *
 * @param {Partial<TopologySnapshot>} snapshot
 * @param {object} [options]
 * @param {boolean} [options.inspectSelected=true] Re-render the selected node's inspector.
 * @returns {TopologySnapshot} The normalised snapshot that was rendered.
 */
export function renderTopologyState(snapshot, options = {}) {
  const snap = createTopologySnapshot(snapshot);
  snapshotMode = snap.mode;
  snapshotTimestampIso = snap.timestampIso;
  topologyData = snap.topologyData || { nodes: DEFAULT_TOPOLOGY_NODES, edges: DEFAULT_TOPOLOGY_EDGES };
  statusData = snap.statusData;
  historyData = snap.historyData;
  eventsData = snap.eventsData;
  rainfallData = snap.rainfallData;

  syncCameraEventsCatalog();
  updateHeaderBanner();
  mountTideWatch();
  renderSVGNetwork();
  renderComparisonTray();

  if (selectedNodeId && options.inspectSelected !== false) {
    inspectNode(selectedNodeId);
  }
  return snap;
}

/**
 * Live polling entry point: fetch, then render. Replay callers skip this and call
 * `renderTopologyState()` directly with archived data.
 *
 * @param {boolean} [isSilentRefresh=false]
 */
export async function loadTopologyData(isSilentRefresh = false) {
  void isSilentRefresh;
  if (replayActive) return;
  const startSeq = liveSnapshotFetchSeq + 1;
  try {
    const snapshot = await fetchLiveTopologySnapshot();
    if (replayActive || !snapshot || startSeq !== liveSnapshotFetchSeq) return;
    renderTopologyState(snapshot);
  } catch (err) {
    if (err?.name === 'AbortError') return;
    console.error('[Topology Error] Failed to fetch data:', err);
    if (replayActive || startSeq !== liveSnapshotFetchSeq) return;
    renderTopologyState(getTopologySnapshot(), { inspectSelected: false });
  }
}

function updateHeaderBanner() {
  const counterPill = document.getElementById('counter-pill');
  const alertBanner = document.getElementById('alert-banner');
  const freshnessPill = document.getElementById('ea-freshness-pill');

  if (snapshotMode === 'replay' && !statusData?.global_status) {
    const nodes = Array.isArray(topologyData?.nodes) ? topologyData.nodes : [];
    const recordedCount = nodes.filter((n) => n && n.status !== 'NO_DATA').length;
    const overtoppingCount = nodes.filter((n) => n && (n.status === 'OVERSPILLING' || n.status === 'OVERTOPPING')).length;
    const alertCount = nodes.filter((n) => n && ['ALERT', 'THROTTLED', 'REVERSE_LOCK', 'NEAR_CREST'].includes(n.status)).length;
    const replayTimeLabel = formatReplayUtcTimestamp(snapshotTimestampIso);

    if (counterPill) {
      counterPill.innerText = `[ Replay: ${recordedCount}/${nodes.length} Gauges Recorded ]`;
    }
    if (alertBanner) {
      if (overtoppingCount > 0) {
        alertBanner.innerText = `ARCHIVED REPLAY (${replayTimeLabel}) — ${overtoppingCount} STRUCTURE${overtoppingCount > 1 ? 'S' : ''} OVERTOPPING`;
        alertBanner.className = 'alert-banner banner-critical';
      } else if (alertCount > 0) {
        alertBanner.innerText = `ARCHIVED REPLAY (${replayTimeLabel}) — ${alertCount} STATION${alertCount > 1 ? 'S' : ''} ABOVE ALERT / TRIGGER`;
        alertBanner.className = 'alert-banner banner-alert';
      } else {
        alertBanner.innerText = `ARCHIVED REPLAY (${replayTimeLabel}) — HISTORICAL NETWORK SNAPSHOT (NOT LIVE)`;
        alertBanner.className = 'alert-banner banner-secure';
      }
    }
    if (freshnessPill) {
      freshnessPill.className = 'telemetry-freshness-pill freshness-replay';
      freshnessPill.innerText = `🕒 Replay Time: ${replayTimeLabel}`;
    }
    return;
  }

  if (statusData && statusData.global_status) {
    if (counterPill) counterPill.innerText = statusData.global_status.counter_pill;
    if (alertBanner) {
      alertBanner.innerText = statusData.global_status.banner_text;
      const topSev = statusData.global_status.top_severity ?? 5;
      if (topSev <= 2) {
        alertBanner.className = 'alert-banner banner-critical';
      } else if (topSev === 3 || topSev === 4) {
        alertBanner.className = 'alert-banner banner-alert';
      } else {
        alertBanner.className = 'alert-banner banner-secure';
      }
    }
  } else if (topologyData) {
    if (counterPill) counterPill.innerText = `[ ${topologyData.nodes?.length || 17} Network Nodes Active ]`;
    if (alertBanner) {
      alertBanner.innerText = 'RIVER NETWORK TOPOLOGY STREAM — REAL-TIME NODE SYSTEM OPERATIONAL';
      alertBanner.className = 'alert-banner banner-secure';
    }
  } else {
    if (counterPill) counterPill.innerText = '[ Syncing Topology... ]';
    if (alertBanner) {
      alertBanner.innerText = 'RIVER NETWORK TOPOLOGY STREAM — INITIALIZING SENSOR DATA...';
      alertBanner.className = 'alert-banner banner-secure';
    }
  }

  if (freshnessPill) {
    applyFreshnessPill(freshnessPill, statusData?.system_timestamps?.latest_ea_reading_at || null);
  }
}

function renderSVGNetwork() {
  const svg = document.getElementById('topology-svg');
  if (!svg || !topologyData || !topologyData.nodes) return;

  const nodes = topologyData.nodes;
  const edges = topologyData.edges || [];

  // Build SVG Content
  let svgContent = `
    <defs>
      <!-- Arrow Markers for Flow Direction (100% Color Aligned to Path Strokes) -->
      <marker id="arrow-nominal" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 0 1 L 10 5 L 0 9 z" fill="#38bdf8" />
      </marker>
      <marker id="arrow-alert" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 0 1 L 10 5 L 0 9 z" fill="#fbbf24" />
      </marker>
      <marker id="arrow-overspill" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 0 1 L 10 5 L 0 9 z" fill="#ef4444" />
      </marker>
      <marker id="arrow-divert" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 0 1 L 10 5 L 0 9 z" fill="#0284c7" />
      </marker>
      <marker id="arrow-muted" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 0 1 L 10 5 L 0 9 z" fill="#64748b" />
      </marker>
      <marker id="arrow-rainfall" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
        <path d="M 0 1 L 10 5 L 0 9 z" fill="rgba(129, 140, 248, 0.75)" />
      </marker>
      
      <!-- Linear Gradients for Rivers -->
      <linearGradient id="tone-gradient" x1="0%" y1="0%" x2="100%" y2="0%">
        <stop offset="0%" stop-color="#0284c7" />
        <stop offset="100%" stop-color="#38bdf8" />
      </linearGradient>
      <linearGradient id="parrett-gradient" x1="0%" y1="100%" x2="100%" y2="0%">
        <stop offset="0%" stop-color="#0369a1" />
        <stop offset="100%" stop-color="#38bdf8" />
      </linearGradient>

      <!-- Linear Gradients for Lowland Polder Retention Basins (Issue #5) -->
      <linearGradient id="polder-curry-gradient" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="#0284c7" stop-opacity="0.14" />
        <stop offset="100%" stop-color="#0369a1" stop-opacity="0.04" />
      </linearGradient>
      <linearGradient id="polder-northmoor-gradient" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="#0284c7" stop-opacity="0.14" />
        <stop offset="100%" stop-color="#0369a1" stop-opacity="0.04" />
      </linearGradient>
    </defs>

    <!-- Background Grid Lines (Decorative - aria-hidden) -->
    <g class="topology-bg-grid" opacity="0.15" aria-hidden="true">
      <path d="M 0 100 L 1160 100 M 0 200 L 1160 200 M 0 300 L 1160 300 M 0 400 L 1160 400 M 0 500 L 1160 500 M 0 600 L 1160 600" stroke="#334155" stroke-width="1" stroke-dasharray="4 4"/>
    </g>

    <!-- Polder Storage Basins Shaded Containers (Decorative Canvas Guides - aria-hidden) [Issue #5] -->
    <g class="polder-containers" aria-hidden="true">
      <!-- Curry Moor Basin Polder -->
      <rect x="365" y="390" width="185" height="95" rx="14" 
            class="polder-rect ${isFiltered('tone') ? '' : 'dimmed'}" 
            fill="url(#polder-curry-gradient)" stroke="rgba(56, 189, 248, 0.45)" stroke-width="2" />
      <rect x="369" y="394" width="177" height="87" rx="10" 
            fill="none" stroke="rgba(148, 163, 184, 0.25)" stroke-width="1" stroke-dasharray="4 2" />
      <text x="375" y="407" fill="#94a3b8" font-size="10" font-weight="700" letter-spacing="0.05em">CURRY MOOR POLDER (Storage Basin)</text>
      <text x="375" y="420" fill="#64748b" font-size="8" font-weight="500">Tone Inflow: 7.45m | Outflow: Athelney 7.35m</text>
      
      <!-- Northmoor Basin Polder -->
      <rect x="495" y="158" width="215" height="98" rx="14" 
            class="polder-rect ${isFiltered('parrett') ? '' : 'dimmed'}" 
            fill="url(#polder-northmoor-gradient)" stroke="rgba(56, 189, 248, 0.45)" stroke-width="2" />
      <rect x="499" y="162" width="207" height="90" rx="10" 
            fill="none" stroke="rgba(148, 163, 184, 0.25)" stroke-width="1" stroke-dasharray="4 2" />
      <text x="505" y="174" fill="#94a3b8" font-size="10" font-weight="700" letter-spacing="0.05em">NORTHMOOR POLDER (Storage Basin)</text>
      <text x="505" y="186" fill="#64748b" font-size="8" font-weight="500">Curry Moor Cascade (7.35m) &amp; Parrett Wall (7.80m)</text>
    </g>

    <!-- Geographic Reference Anchors & Landmarks Layer (aria-hidden) [Issue #5] -->
    <g class="geographic-anchors" aria-hidden="true">
      <!-- Bridgwater Bay / Bristol Channel (Sea Outfall) -->
      <g class="geographic-anchor">
        <text x="24" y="38" fill="#94a3b8" font-size="10" font-weight="700" letter-spacing="0.05em">🌊 BRIDGWATER BAY / BRISTOL CHANNEL</text>
        <text x="24" y="50" fill="#64748b" font-size="8" font-weight="500">Tidal Estuary Outfall (Dunball Macro-Tidal Gates)</text>
      </g>
      <!-- Bridgwater Corridor -->
      <g class="geographic-anchor">
        <text x="125" y="165" fill="#94a3b8" font-size="10" font-weight="700" letter-spacing="0.05em">📍 BRIDGWATER</text>
        <text x="125" y="177" fill="#64748b" font-size="8" font-weight="500">Tidal River Parrett Corridor</text>
      </g>
      <!-- Burrow Mump Landmark at Burrowbridge Confluence -->
      <g class="geographic-anchor">
        <text x="510" y="264" fill="#94a3b8" font-size="9.5" font-weight="700" letter-spacing="0.05em">⛰️ BURROW MUMP</text>
        <text x="510" y="275" fill="#64748b" font-size="7.5" font-weight="500">Burrowbridge Confluence (Tone + Parrett)</text>
      </g>
      <!-- Taunton Corridor -->
      <g class="geographic-anchor">
        <text x="150" y="495" fill="#94a3b8" font-size="10" font-weight="700" letter-spacing="0.05em">📍 TAUNTON</text>
        <text x="150" y="507" fill="#64748b" font-size="8" font-weight="500">River Tone Urban Corridor</text>
      </g>
      <!-- Langport Hub -->
      <g class="geographic-anchor">
        <text x="695" y="405" fill="#94a3b8" font-size="10" font-weight="700" letter-spacing="0.05em">📍 LANGPORT</text>
        <text x="695" y="417" fill="#64748b" font-size="8" font-weight="500">Parrett &amp; Sowy Relief Hub</text>
      </g>
      <!-- A361 Moor Corridor -->
      <g class="geographic-anchor">
        <text x="235" y="450" fill="#94a3b8" font-size="9" font-weight="700" letter-spacing="0.05em">🛣️ A361 CORRIDOR</text>
        <text x="235" y="461" fill="#64748b" font-size="7.5" font-weight="500">East Lyng ↔ Burrowbridge (Cuts Rd)</text>
      </g>
      <!-- Muchelney Island Village -->
      <g class="geographic-anchor">
        <text x="730" y="602" fill="#94a3b8" font-size="9.5" font-weight="700" letter-spacing="0.05em">📍 MUCHELNEY</text>
        <text x="730" y="613" fill="#64748b" font-size="7.5" font-weight="500">Spine Road Access Island</text>
      </g>
    </g>

    <!-- Downstream Fluvial Flow Indicators Layer (aria-hidden) [Issue #5] -->
    <g class="downstream-flow-indicators" aria-hidden="true">
      <text x="115" y="534" fill="#0284c7" font-size="8" font-weight="700" letter-spacing="0.04em">Tone Flow ➔</text>
      <text x="274" y="416" fill="#0284c7" font-size="8" font-weight="700" letter-spacing="0.04em">Tone Flow ➔</text>
      <text x="392" y="165" fill="#0284c7" font-size="8" font-weight="700" letter-spacing="0.04em">▲ Seaward Flow</text>
      <text x="340" y="118" fill="#0284c7" font-size="8" font-weight="700" letter-spacing="0.04em">▲ To Estuary</text>
      <text x="680" y="440" fill="#0284c7" font-size="8" font-weight="700" letter-spacing="0.04em">▲ Parrett Flow</text>
      <text x="805" y="255" fill="#0284c7" font-size="8" font-weight="700" letter-spacing="0.04em">▲ Sowy Relief</text>
    </g>

    <!-- Flow Lines & Edges Layer (Structural Layout - aria-hidden) -->
    <g class="topology-edges" aria-hidden="true">
  `;

  let edgeBadgesHTML = '';

  // Draw Edges
  edges.forEach(edge => {
    const fromCoord = getNodeCoordinates(edge.from, nodes, edges);
    const toCoord = getNodeCoordinates(edge.to, nodes, edges);
    if (!fromCoord || !toCoord) return;

    const fromNode = nodes.find(n => n.id === edge.from);
    const toNode = nodes.find(n => n.id === edge.to);

    const isTone = fromNode?.catchment === 'tone' || toNode?.catchment === 'tone';
    const isParrett = fromNode?.catchment === 'parrett' || toNode?.catchment === 'parrett';
    const isSowy = edge.type === 'diversion_clyse' || edge.type === 'diversion_route';

    // Defensive consistency: If control structure is CLOSED/SECURE, outbound relief diversion/spill cannot be active
    let isFlowActive = !!edge.flow_active;
    if (edge.type === 'diversion_clyse' && (fromNode?.status === 'CLOSED' || fromNode?.status === 'SECURE')) {
      isFlowActive = false;
    }
    if (edge.type === 'spillway_overtopping' && (fromNode?.status === 'SECURE' || fromNode?.status === 'ALERT')) {
      isFlowActive = false;
    }
    if (edge.type === 'polder_overflow' && (typeof fromNode?.stage_mAOD === 'number' && fromNode.stage_mAOD < 7.35)) {
      isFlowActive = false;
    }

    let edgeClass = 'topology-flow-line';
    if (isFlowActive) edgeClass += ' flow-active';
    if (edge.type === 'spillway_overtopping' || edge.type === 'polder_overflow') edgeClass += ' flow-overtop';
    if (edge.type === 'diversion_clyse') edgeClass += ' flow-divert';

    let strokeColor = '#38bdf8';
    let markerType = 'nominal';

    if (edge.type === 'spillway_overtopping' || edge.type === 'polder_overflow') {
      strokeColor = isFlowActive ? '#ef4444' : '#64748b';
      markerType = isFlowActive ? 'overspill' : 'muted';
    } else if (edge.type === 'uncalibrated_feeder') {
      // Uncalibrated local-datum reach (52117 / 52113) excluded from mAOD slope comparison
      const isFromUncalibrated = fromNode?.datum_offset_mAOD === null || fromNode?.is_relative_datum;
      strokeColor = isFromUncalibrated ? '#64748b' : '#38bdf8';
      markerType = isFromUncalibrated ? 'muted' : 'nominal';
    } else if (edge.type === 'diversion_clyse' || edge.type === 'diversion_route') {
      strokeColor = isFlowActive ? '#0284c7' : '#64748b';
      markerType = isFlowActive ? 'divert' : 'muted';
    } else if (edge.type === 'sea_outfall') {
      // Nominal active discharge into estuary when tide is OUT: deep estuarine blue (#0284c7)
      // Inactive when tide is IN (tide-locked): muted slate (#64748b)
      strokeColor = isFlowActive ? '#0284c7' : '#64748b';
      markerType = isFlowActive ? 'divert' : 'muted';
    } else {
      strokeColor = isFlowActive ? '#38bdf8' : '#64748b';
      markerType = isFlowActive ? 'nominal' : 'muted';
    }

    const isUncalibratedOutgoing = edge.type === 'uncalibrated_feeder' && (fromNode?.datum_offset_mAOD === null || fromNode?.is_relative_datum);
    const strokeWidth = (edge.type === 'spillway_overtopping' || edge.type === 'polder_overflow') ? (isFlowActive ? '3.5' : '2') : '2.5';
    const dashStyle = (!isFlowActive || isUncalibratedOutgoing) ? 'stroke-dasharray="4, 4"' : '';
    const dimmed = !isEdgeMatchingFilter(edge, fromNode, toNode);

    // Path calculation: adaptively select dominant curvature axis for natural river flow
    let pathD = `M ${fromCoord.x} ${fromCoord.y} L ${toCoord.x} ${toCoord.y}`;
    if (fromCoord.x !== toCoord.x && fromCoord.y !== toCoord.y) {
      const dx = Math.abs(toCoord.x - fromCoord.x);
      const dy = Math.abs(toCoord.y - fromCoord.y);
      if (dy > dx * 1.2) {
        const midY = (fromCoord.y + toCoord.y) / 2;
        pathD = `M ${fromCoord.x} ${fromCoord.y} C ${fromCoord.x} ${midY}, ${toCoord.x} ${midY}, ${toCoord.x} ${toCoord.y}`;
      } else {
        const midX = (fromCoord.x + toCoord.x) / 2;
        pathD = `M ${fromCoord.x} ${fromCoord.y} C ${midX} ${fromCoord.y}, ${midX} ${toCoord.y}, ${toCoord.x} ${toCoord.y}`;
      }
    }

    let edgeTitle = `${fromNode?.name || edge.from} → ${toNode?.name || edge.to}`;
    if (edge.from === '52118' && edge.to === '52127') {
      edgeTitle = `Hookbridge Spillway: Controlled relief overflow from River Tone into Curry Moor when stage ≥ 7.45m AOD (Status: ${isFlowActive ? 'ACTIVE OVERFLOW' : 'STANDBY / DRY'})`;
    } else if (edge.from === '52158' && edge.to === '52159') {
      edgeTitle = `Baltmoor Wall Levee Defence: Overtopping from River Parrett/Tone Confluence into Northmoor when stage ≥ 7.80m AOD (Status: ${isFlowActive ? 'ACTIVE OVERTOPPING' : 'SECURE'})`;
    } else if (edge.type === 'polder_overflow' || (edge.from === '52127' && edge.to === '52159')) {
      edgeTitle = `Athelney Spillway (Curry Moor ➔ Northmoor Cascade): Overtopping from Curry Moor into Northmoor when stage ≥ 7.35m AOD (Status: ${isFlowActive ? 'ACTIVE OVERFLOW' : 'STANDBY / DRY'})`;
    } else if (edge.from === '52233' && edge.to === '52234') {
      edgeTitle = `Monk's Leaze Clyse: Controlled gravity diversion from River Parrett into Sowy Relief Channel (Sill: ${fmtM(T_MONKS.SILL_MAOD)}m AOD • Trigger: ${fmtM(T_MONKS.TRIGGER_MAOD)}m AOD, Status: ${isFlowActive ? 'DIVERTING' : 'CLOSED'})`;
    } else if (edge.from === '52157' && edge.to === 'E9531') {
      edgeTitle = `Beer Wall Culverts & Sowy Spur Tilting Weirs: Sowy Relief Channel into King's Sedgemoor Drain (Tilting Weirs: ${fmtM(T_BEER.KSD_CONVEYANCE_MAOD)}m AOD • Box Culverts: ${fmtM(T_BEER.CREST_MAOD)}m AOD • Beazeley Spillway crest: Pending EA Asset Survey)`;
    } else if (edge.type === 'uncalibrated_feeder') {
      edgeTitle = `${fromNode?.name || edge.from} → ${toNode?.name || edge.to} (Local datum feeder reach — not directly comparable in mAOD)`;
    }

    svgContent += `
      <path d="${pathD}" 
            class="${edgeClass} ${dimmed ? 'dimmed' : ''}" 
            stroke="${strokeColor}" 
            stroke-width="${strokeWidth}"
            ${dashStyle}
            fill="none" 
            marker-end="url(#arrow-${markerType})">
        <title>${escapeHTML(edgeTitle)}</title>
      </path>
    `;

    // Generate On-Canvas Infrastructure Badges for Relief & Cascade Conduits
    if (edge.from === '52118' && edge.to === '52127') {
      const bX = 438, bY = 360, bW = 120;
      const bLabel = isFlowActive ? '▲ Hookbridge Spilling 7.45m' : 'Hookbridge Spillway 7.45m';
      const bBg = isFlowActive ? 'rgba(127, 29, 29, 0.95)' : 'rgba(15, 23, 42, 0.92)';
      const bStroke = isFlowActive ? '#ef4444' : '#475569';
      const bTextFill = isFlowActive ? '#fca5a5' : '#cbd5e1';
      edgeBadgesHTML += `
        <g class="topology-edge-badge ${dimmed ? 'dimmed' : ''}" data-target-node="52118" tabindex="0" role="button" aria-label="Hookbridge Spillway at 7.45m AOD">
          <rect x="${bX - bW/2}" y="${bY - 9}" width="${bW}" height="18" rx="4" fill="${bBg}" stroke="${bStroke}" stroke-width="1.2" />
          <text x="${bX}" y="${bY}" fill="${bTextFill}" font-size="8.5" font-weight="600" text-anchor="middle" dominant-baseline="central" letter-spacing="0.02em">${bLabel}</text>
          <rect x="${bX - bW/2 - 8}" y="${bY - 18}" width="${bW + 16}" height="36" fill="transparent" pointer-events="all" />
          <title>${escapeHTML(edgeTitle)} (Click to inspect Hookbridge Spillway)</title>
        </g>
      `;
    } else if (edge.type === 'polder_overflow' || (edge.from === '52127' && edge.to === '52159')) {
      const bX = 548, bY = 322, bW = 148;
      const bLabel = isFlowActive ? '▲ Athelney Cascade Active 7.35m' : 'Athelney Spillway 7.35m (Cuts Rd)';
      const bBg = isFlowActive ? 'rgba(127, 29, 29, 0.95)' : 'rgba(15, 23, 42, 0.92)';
      const bStroke = isFlowActive ? '#ef4444' : '#475569';
      const bTextFill = isFlowActive ? '#fca5a5' : '#cbd5e1';
      edgeBadgesHTML += `
        <g class="topology-edge-badge ${dimmed ? 'dimmed' : ''}" data-target-node="52127" tabindex="0" role="button" aria-label="Athelney Spillway (Curry Moor ➔ Northmoor Cascade) at 7.35m AOD">
          <rect x="${bX - bW/2}" y="${bY - 9}" width="${bW}" height="18" rx="4" fill="${bBg}" stroke="${bStroke}" stroke-width="1.2" />
          <text x="${bX}" y="${bY}" fill="${bTextFill}" font-size="8.2" font-weight="600" text-anchor="middle" dominant-baseline="central" letter-spacing="0.02em">${bLabel}</text>
          <rect x="${bX - bW/2 - 8}" y="${bY - 18}" width="${bW + 16}" height="36" fill="transparent" pointer-events="all" />
          <title>${escapeHTML(edgeTitle)} (Click to inspect Curry Moor Basin)</title>
        </g>
      `;
    } else if (edge.from === '52158' && edge.to === '52159') {
      const bX = 560, bY = 222, bW = 104;
      const bLabel = isFlowActive ? '▲ Baltmoor Overtopping 7.80m' : 'Baltmoor Wall 7.80m';
      const bBg = isFlowActive ? 'rgba(127, 29, 29, 0.95)' : 'rgba(15, 23, 42, 0.92)';
      const bStroke = isFlowActive ? '#ef4444' : '#475569';
      const bTextFill = isFlowActive ? '#fca5a5' : '#cbd5e1';
      edgeBadgesHTML += `
        <g class="topology-edge-badge ${dimmed ? 'dimmed' : ''}" data-target-node="52158" tabindex="0" role="button" aria-label="Baltmoor Wall Levee Defence at 7.80m AOD">
          <rect x="${bX - bW/2}" y="${bY - 9}" width="${bW}" height="18" rx="4" fill="${bBg}" stroke="${bStroke}" stroke-width="1.2" />
          <text x="${bX}" y="${bY}" fill="${bTextFill}" font-size="8.2" font-weight="600" text-anchor="middle" dominant-baseline="central" letter-spacing="0.02em">${bLabel}</text>
          <rect x="${bX - bW/2 - 8}" y="${bY - 18}" width="${bW + 16}" height="36" fill="transparent" pointer-events="all" />
          <title>${escapeHTML(edgeTitle)} (Click to inspect Baltmoor Wall)</title>
        </g>
      `;
    } else if (edge.from === '52233' && edge.to === '52234') {
      const bX = 778, bY = 356, bW = 124;
      const bLabel = isFlowActive ? `🔵 Monk's Leaze Diverting ${fmtM(T_MONKS.TRIGGER_MAOD)}m` : `Monk's Leaze Clyse ${fmtM(T_MONKS.SILL_MAOD)}m`;
      const bBg = isFlowActive ? 'rgba(12, 74, 110, 0.95)' : 'rgba(15, 23, 42, 0.92)';
      const bStroke = isFlowActive ? '#0284c7' : '#475569';
      const bTextFill = isFlowActive ? '#38bdf8' : '#cbd5e1';
      edgeBadgesHTML += `
        <g class="topology-edge-badge ${dimmed ? 'dimmed' : ''}" data-target-node="52233" tabindex="0" role="button" aria-label="Monk's Leaze Clyse Sluice Gate at ${fmtM(T_MONKS.SILL_MAOD)}m AOD">
          <rect x="${bX - bW/2}" y="${bY - 9}" width="${bW}" height="18" rx="4" fill="${bBg}" stroke="${bStroke}" stroke-width="1.2" />
          <text x="${bX}" y="${bY}" fill="${bTextFill}" font-size="8.2" font-weight="600" text-anchor="middle" dominant-baseline="central" letter-spacing="0.02em">${bLabel}</text>
          <rect x="${bX - bW/2 - 8}" y="${bY - 18}" width="${bW + 16}" height="36" fill="transparent" pointer-events="all" />
          <title>${escapeHTML(edgeTitle)} (Click to inspect Monk's Leaze Clyse)</title>
        </g>
      `;
    } else if (edge.from === '52157' && edge.to === 'E9531') {
      const bX = 748, bY = 142, bW = 142;
      const stage52157 = typeof fromNode?.stage_mAOD === 'number'
        ? fromNode.stage_mAOD
        : (snapshotMode === 'replay' ? null : STATION_REGISTRY['52157']?.fallback_stage_mAOD);
      let bLabel = `Beer Wall ${fmtM(T_BEER.CREST_MAOD)}m / Weirs ${fmtM(T_BEER.KSD_CONVEYANCE_MAOD)}m`;
      let bBg = 'rgba(15, 23, 42, 0.92)';
      let bStroke = '#475569';
      let bTextFill = '#cbd5e1';
      if (typeof stage52157 === 'number' && Number.isFinite(stage52157)) {
        if (stage52157 >= T_BEER.CREST_MAOD) {
          bLabel = `▲ Beer Wall Relief ${fmtM(T_BEER.CREST_MAOD)}m`;
          bBg = 'rgba(127, 29, 29, 0.95)';
          bStroke = '#ef4444';
          bTextFill = '#fca5a5';
        } else if (stage52157 >= 7.15) {
          bLabel = `⚠️ Beer Wall Near Crest ${fmtM(T_BEER.CREST_MAOD)}m`;
          bBg = 'rgba(120, 53, 15, 0.95)';
          bStroke = '#f59e0b';
          bTextFill = '#fde68a';
        } else if (stage52157 >= T_BEER.KSD_CONVEYANCE_MAOD) {
          bLabel = `🔵 Tilting Weirs Active ${fmtM(T_BEER.KSD_CONVEYANCE_MAOD)}m`;
          bBg = 'rgba(12, 74, 110, 0.95)';
          bStroke = '#0284c7';
          bTextFill = '#38bdf8';
        }
      }
      edgeBadgesHTML += `
        <g class="topology-edge-badge ${dimmed ? 'dimmed' : ''}" data-target-node="52157" tabindex="0" role="button" aria-label="Beer Wall Box Culverts at ${fmtM(T_BEER.CREST_MAOD)}m AOD (Beazeley Spillway crest pending EA Asset Survey) and Sowy Spur Tilting Weirs at ${fmtM(T_BEER.KSD_CONVEYANCE_MAOD)}m AOD">
          <rect x="${bX - bW/2}" y="${bY - 9}" width="${bW}" height="18" rx="4" fill="${bBg}" stroke="${bStroke}" stroke-width="1.2" />
          <text x="${bX}" y="${bY}" fill="${bTextFill}" font-size="8.0" font-weight="600" text-anchor="middle" dominant-baseline="central" letter-spacing="0.02em">${bLabel}</text>
          <rect x="${bX - bW/2 - 8}" y="${bY - 18}" width="${bW + 16}" height="36" fill="transparent" pointer-events="all" />
          <title>${escapeHTML(edgeTitle)} (Click to inspect Beer Wall Upstream)</title>
        </g>
      `;
    }
  });

  svgContent += `</g>`; // close topology-edges
  svgContent += `<g class="topology-edge-badges">${edgeBadgesHTML}</g>`;
  svgContent += `<g class="topology-nodes">`;

  const uplandOrigins = Array.isArray(topologyData?.upland_rainfall_origins)
    ? topologyData.upland_rainfall_origins
    : (TOPOLOGY_NETWORK_CONFIG.upland_rainfall_origins || []);

  const placedLabelBoxes = [
    // Geographic anchors
    { x: 24, y: 26, w: 225, h: 32 },
    { x: 125, y: 154, w: 100, h: 26 },
    { x: 510, y: 253, w: 145, h: 26 },
    { x: 150, y: 484, w: 96, h: 26 },
    { x: 695, y: 394, w: 98, h: 26 },
    { x: 730, y: 591, w: 100, h: 26 },
    { x: 235, y: 439, w: 126, h: 26 },
    // Polder basin title & subtext headers
    { x: 375, y: 396, w: 206, h: 28 },
    { x: 505, y: 163, w: 206, h: 28 },
    // Downstream flow indicator arrows
    { x: 115, y: 524, w: 56, h: 14 },
    { x: 274, y: 406, w: 56, h: 14 },
    { x: 392, y: 155, w: 72, h: 14 },
    { x: 340, y: 108, w: 58, h: 14 },
    { x: 680, y: 430, w: 64, h: 14 },
    { x: 805, y: 245, w: 62, h: 14 },
    // Edge badges (all 5)
    { x: 378, y: 351, w: 120, h: 18 },
    { x: 474, y: 313, w: 148, h: 18 },
    { x: 508, y: 213, w: 104, h: 18 },
    { x: 716, y: 347, w: 124, h: 18 },
    { x: 677, y: 133, w: 142, h: 18 },
    // Upland rainfall origin pills
    ...uplandOrigins
      .filter(o => o && o.svg_anchor)
      .map(o => ({ x: o.svg_anchor.x, y: o.svg_anchor.y, w: o.svg_anchor.w, h: o.svg_anchor.h }))
  ];

  // Draw Nodes
  nodes.forEach(node => {
    const coord = getNodeCoordinates(node.id, nodes, edges);
    if (!coord) return;

    const isSelected = selectedNodeId === node.id;
    const compareIdx = pinnedCompareIds.indexOf(node.id);
    const dimmed = !isNodeMatchingFilter(node);
    const statusObj = getNodeStatusVisual(node);

    // Pulse animation ring for overspilling or diverting nodes
    let pulseRing = '';
    if (node.status === 'OVERSPILLING') {
      pulseRing = `<circle cx="${coord.x}" cy="${coord.y}" r="22" class="node-pulse-ring overspilling" />`;
    } else if (node.status === 'DIVERTING') {
      pulseRing = `<circle cx="${coord.x}" cy="${coord.y}" r="22" class="node-pulse-ring diverting" />`;
    }

    const compareRingSvg = compareIdx >= 0
      ? `<circle cx="${coord.x}" cy="${coord.y}" r="18.5" class="node-compare-ring" />`
      : '';
    const compareChipSvg = compareIdx >= 0
      ? `<g class="node-compare-chip" aria-hidden="true">
           <circle cx="${coord.x + 13}" cy="${coord.y - 13}" r="8" fill="#0284c7" stroke="#f8fafc" stroke-width="1.2" />
           <text x="${coord.x + 13}" y="${coord.y - 13}" text-anchor="middle" dominant-baseline="central" fill="#ffffff" font-size="8.5" font-weight="800">${compareIdx + 1}</text>
         </g>`
      : '';

    const dashRingAttr = statusObj.isNoData ? ' stroke-dasharray="4 3"' : '';
    let nodeShape = `
      <circle cx="${coord.x}" cy="${coord.y}" r="14" 
              class="node-circle ${isSelected ? 'selected' : ''}" 
              stroke="${statusObj.stroke}" stroke-width="3"${dashRingAttr} fill="${statusObj.fill}" />
    `;

    if (node.node_type === 'polder_basin') {
      nodeShape = `
        <rect x="${coord.x - 12}" y="${coord.y - 12}" width="24" height="24" rx="5" 
              class="node-rect ${isSelected ? 'selected' : ''}" 
              stroke="${statusObj.stroke}" stroke-width="3"${dashRingAttr} fill="${statusObj.fill}" />
      `;
    }

    const isUncalibratedRel = node.datum_offset_mAOD === null || node.is_relative_datum === true;
    const stageDisplay = isUncalibratedRel
      ? (typeof node.stage_local === 'number' ? `${node.stage_local.toFixed(2)} ${node.unit || 'm'}` : '--')
      : (typeof node.stage_mAOD === 'number' ? `${node.stage_mAOD.toFixed(2)}m` : '--');
    const { line1X, line1Y, line2X, line2Y, stageX, stageY, textAnchor, labelParts } = computeSmartLabelLayout(node, coord, placedLabelBoxes, nodes);
    const localPillWidth = 114;
    const localPillX = textAnchor === 'end'
      ? stageX - localPillWidth
      : (textAnchor === 'start' ? stageX : stageX - localPillWidth / 2);
    const localPillY = stageY + 4;
    const localPillSvg = isUncalibratedRel ? `
        <rect x="${localPillX}" y="${localPillY}" width="${localPillWidth}" height="13" rx="3" fill="rgba(30, 41, 59, 0.92)" stroke="#64748b" stroke-width="1" stroke-dasharray="2 2" />
        <text x="${localPillX + localPillWidth / 2}" y="${localPillY + 6.5}" text-anchor="middle" dominant-baseline="central" fill="#e2e8f0" font-size="7.2" font-weight="700" letter-spacing="0.03em">LOCAL DATUM (NO mAOD)</text>
    ` : '';
    const ariaStageNote = isUncalibratedRel ? `${stageDisplay} (Local datum only — no mAOD)` : stageDisplay;

    svgContent += `
      <g class="topology-node topology-node-group ${dimmed ? 'dimmed' : ''}" 
         data-id="${escapeAttr(node.id)}" 
         tabindex="0" 
         role="button" 
         aria-label="Station ${escapeAttr(node.name)}, ID ${escapeAttr(node.id)}, Stage ${escapeAttr(ariaStageNote)}, Status: ${escapeAttr(node.status)}"
         aria-expanded="${isSelected ? 'true' : 'false'}">
        <title>${escapeHTML(node.name)} (${escapeHTML(node.river)})&#10;Stage: ${escapeHTML(ariaStageNote)} | Status: ${escapeHTML(node.status)}&#10;Click to inspect 24h hydrograph</title>
        <!-- Invisible Touch Hit Target Ring (48x48px) -->
        <circle cx="${coord.x}" cy="${coord.y}" r="24" fill="transparent" pointer-events="all" />
        ${pulseRing}
        ${compareRingSvg}
        ${nodeShape}
        <text x="${coord.x}" y="${coord.y + 4}" text-anchor="middle" fill="#ffffff" font-size="10" font-weight="800" pointer-events="none">
          ${statusObj.symbol}
        </text>
        ${compareChipSvg}
        <text x="${line1X}" y="${line1Y}" text-anchor="${textAnchor}" class="node-label-title">
          ${escapeHTML(labelParts.line1)}
        </text>
        ${labelParts.line2 ? `
        <text x="${line2X}" y="${line2Y}" text-anchor="${textAnchor}" class="node-label-subtitle" fill="#94a3b8" font-size="10">
          ${escapeHTML(labelParts.line2)}
        </text>` : ''}
        <text x="${stageX}" y="${stageY}" text-anchor="${textAnchor}" class="node-label-stage">
          ${escapeHTML(stageDisplay)}
        </text>
        ${localPillSvg}
      </g>
    `;
  });

  svgContent += `</g>`;
  if (rainfallLayerActive) {
    svgContent += renderUplandRainfallLayer(uplandOrigins);
  }
  svg.innerHTML = svgContent;
}

function formatNodeLabelLines(name) {
  if (!name) return { line1: '', line2: '' };
  
  if (name.includes('(') && name.includes(')')) {
    const parts = name.split('(');
    const line1 = parts[0].trim();
    const line2 = parts[1].replace(')', '').trim();
    return { line1, line2 };
  }
  
  if (name.includes('/')) {
    const parts = name.split('/');
    return { line1: parts[0].trim(), line2: parts[1].trim() };
  }

  const words = name.split(' ');
  if (words.length >= 3 && name.length > 14) {
    const mid = Math.ceil(words.length / 2);
    return {
      line1: words.slice(0, mid).join(' '),
      line2: words.slice(mid).join(' ')
    };
  }

  return { line1: name, line2: '' };
}

function computeSmartLabelLayout(node, coord, placedBoxes = [], nodes = []) {
  const preferred = coord.labelPos || 'bottom';
  const labelParts = formatNodeLabelLines(node.name);
  const isUncalibratedRel = node.datum_offset_mAOD === null || node.is_relative_datum === true;
  const maxLen = Math.max(labelParts.line1.length, labelParts.line2.length, isUncalibratedRel ? 22 : 0);
  const estWidth = Math.max(50, maxLen * 7.0);
  const estHeight = (labelParts.line2 ? 38 : 26) + (isUncalibratedRel ? 20 : 0);

  const candidatePositions = [preferred, 'top', 'bottom', 'right', 'left'].filter((v, i, a) => a.indexOf(v) === i);

  for (const pos of candidatePositions) {
    let line1X = coord.x;
    let line1Y = coord.y + 26;
    let line2X = coord.x;
    let line2Y = coord.y + 38;
    let stageX = coord.x;
    let stageY = coord.y + (labelParts.line2 ? 51 : 39);
    let textAnchor = 'middle';
    let boxX = coord.x - estWidth / 2;
    let boxY = coord.y + 16;

    if (pos === 'top') {
      const topExtra = isUncalibratedRel ? 24 : 0;
      line1Y = coord.y - (labelParts.line2 ? 42 : 30) - topExtra;
      line2Y = coord.y - 30 - topExtra;
      stageY = coord.y - 18 - topExtra;
      boxY = coord.y - (labelParts.line2 ? 52 : 40) - topExtra;
    } else if (pos === 'left') {
      line1X = coord.x - 22;
      line2X = coord.x - 22;
      stageX = coord.x - 22;
      line1Y = coord.y - (labelParts.line2 ? 8 : 4);
      line2Y = coord.y + 5;
      stageY = coord.y + (labelParts.line2 ? 18 : 10);
      textAnchor = 'end';
      boxX = coord.x - 22 - estWidth;
      boxY = coord.y - 14;
    } else if (pos === 'right') {
      line1X = coord.x + 22;
      line2X = coord.x + 22;
      stageX = coord.x + 22;
      line1Y = coord.y - (labelParts.line2 ? 8 : 4);
      line2Y = coord.y + 5;
      stageY = coord.y + (labelParts.line2 ? 18 : 10);
      textAnchor = 'start';
      boxX = coord.x + 22;
      boxY = coord.y - 14;
    }

    // Canvas boundary check (1160x680 SVG viewBox)
    if (boxX < 10 || boxX + estWidth > 1150 || boxY < 10 || boxY + estHeight > 670) {
      continue;
    }

    // Node circle collision check
    let nodeCollision = false;
    for (const otherNode of nodes) {
      if (otherNode.id === node.id) continue;
      const otherCoord = getNodeCoordinates(otherNode.id, nodes, []);
      if (!otherCoord) continue;
      if (
        otherCoord.x >= boxX - 16 &&
        otherCoord.x <= boxX + estWidth + 16 &&
        otherCoord.y >= boxY - 16 &&
        otherCoord.y <= boxY + estHeight + 16
      ) {
        nodeCollision = true;
        break;
      }
    }
    if (nodeCollision) continue;

    // Label-label collision check (>=10px clearance)
    const labelPad = 10;
    let labelCollision = false;
    for (const box of placedBoxes) {
      if (
        boxX - labelPad < box.x + box.w &&
        boxX + estWidth + labelPad > box.x &&
        boxY - labelPad < box.y + box.h &&
        boxY + estHeight + labelPad > box.y
      ) {
        labelCollision = true;
        break;
      }
    }
    if (labelCollision) continue;

    // Valid collision-free position found!
    placedBoxes.push({ x: boxX, y: boxY, w: estWidth, h: estHeight });
    return { line1X, line1Y, line2X, line2Y, stageX, stageY, textAnchor, labelParts, pos };
  }

  // Fallback if tight space
  let line1X = coord.x;
  let line1Y = coord.y + 26;
  let line2X = coord.x;
  let line2Y = coord.y + 38;
  let stageX = coord.x;
  let stageY = coord.y + (labelParts.line2 ? 51 : 39);
  let textAnchor = 'middle';
  if (preferred === 'top') {
    const topExtra = isUncalibratedRel ? 24 : 0;
    line1Y = coord.y - (labelParts.line2 ? 42 : 30) - topExtra;
    line2Y = coord.y - 30 - topExtra;
    stageY = coord.y - 18 - topExtra;
  } else if (preferred === 'left') {
    line1X = coord.x - 22;
    line2X = coord.x - 22;
    stageX = coord.x - 22;
    line1Y = coord.y - (labelParts.line2 ? 8 : 4);
    line2Y = coord.y + 5;
    stageY = coord.y + (labelParts.line2 ? 18 : 10);
    textAnchor = 'end';
  } else if (preferred === 'right') {
    line1X = coord.x + 22;
    line2X = coord.x + 22;
    stageX = coord.x + 22;
    line1Y = coord.y - (labelParts.line2 ? 8 : 4);
    line2Y = coord.y + 5;
    stageY = coord.y + (labelParts.line2 ? 18 : 10);
    textAnchor = 'start';
  }
  return { line1X, line1Y, line2X, line2Y, stageX, stageY, textAnchor, labelParts, pos: preferred };
}

function getNodeCoordinates(nodeId, nodes, edges, visited = new Set()) {
  if (NODE_COORDINATES[nodeId]) {
    return NODE_COORDINATES[nodeId];
  }

  // Dynamic Topological Rank Fallback Calculation for unmapped stations
  visited.add(nodeId);
  const incoming = (edges || []).filter(e => e.to === nodeId);
  for (const edge of incoming) {
    if (!visited.has(edge.from)) {
      const parentCoord = getNodeCoordinates(edge.from, nodes, edges, visited);
      if (parentCoord) {
        return {
          x: Math.min(900, Math.max(60, parentCoord.x + 80)),
          y: Math.min(560, Math.max(60, parentCoord.y + 40)),
          labelPos: 'bottom'
        };
      }
    }
  }

  return { x: 480, y: 300, labelPos: 'top' };
}

export function getNodeStatusVisual(node) {
  if (node.status === 'NO_DATA') {
    return {
      stroke: '#64748b',
      fill: '#1e293b',
      symbol: '⚪',
      label: 'NO READING AT TIMESTAMP',
      badgeClass: 'badge-no-data',
      sparklineColor: '#64748b',
      isNoData: true
    };
  }
  if (node.node_type === 'tidal_outfall') {
    if (node.status === 'ALERT') {
      return { stroke: '#f59e0b', fill: '#78350f', symbol: '⚠️', label: 'STORM SURGE ALERT', badgeClass: 'badge-near-crest', sparklineColor: '#f59e0b' };
    }
    if (node.status === 'SLACK_RESTRICTED' || node.status === 'TIDE_LOCKED' || node.is_tide_locked) {
      return { stroke: '#64748b', fill: '#1e293b', symbol: '🕒', label: 'CLOSED BY TIDE', badgeClass: 'badge-tide-locked', sparklineColor: '#0284c7' };
    }
    return { stroke: '#0284c7', fill: '#0c4a6e', symbol: '🟢', label: 'DISCHARGING', badgeClass: 'badge-secure', sparklineColor: '#0284c7' };
  }
  switch (node.status) {
    case 'OVERSPILLING':
    case 'OVERTOPPING':
      return { stroke: '#ef4444', fill: '#7f1d1d', symbol: '🔴', label: node.status === 'OVERTOPPING' ? 'OVERTOPPING' : 'OVERSPILLING', badgeClass: 'badge-overtopping' };
    case 'ALERT':
    case 'NEAR_CREST':
      return { stroke: '#f59e0b', fill: '#78350f', symbol: '⚠️', label: node.node_type === 'spillway' ? 'NEAR CREST' : 'ALERT', badgeClass: 'badge-near-crest' };
    case 'PASSABLE':
      return { stroke: '#10b981', fill: '#064e3b', symbol: '🟢', label: 'PASSABLE', badgeClass: 'badge-secure' };
    case 'ENCROACHING':
      return { stroke: '#f59e0b', fill: '#78350f', symbol: '⚠️', label: 'ENCROACHING', badgeClass: 'badge-near-crest' };
    case 'IMPASSABLE':
      return { stroke: '#ef4444', fill: '#7f1d1d', symbol: '🔴', label: 'IMPASSABLE', badgeClass: 'badge-overtopping' };
    case 'DUTY_PUMPING':
      return { stroke: '#38bdf8', fill: '#0c4a6e', symbol: '💧', label: 'DUTY PUMPING', badgeClass: 'badge-open' };
    case 'MOBILE_ORDERED':
      return { stroke: '#f59e0b', fill: '#78350f', symbol: '⚠️', label: 'MOBILE ORDERED', badgeClass: 'badge-near-crest' };
    case 'MOBILE_ACTIVE':
      return { stroke: '#f59e0b', fill: '#78350f', symbol: '⚠️', label: 'MOBILE ACTIVE', badgeClass: 'badge-near-crest' };
    case 'CRITICAL':
      return { stroke: '#ef4444', fill: '#7f1d1d', symbol: '🔴', label: 'CRITICAL', badgeClass: 'badge-overtopping' };
    case 'DIVERTING':
      return { stroke: '#0284c7', fill: '#0c4a6e', symbol: '🔵', label: 'DIVERTING', badgeClass: 'badge-open' };
    case 'THROTTLED':
      return { stroke: '#f59e0b', fill: '#78350f', symbol: '⚠️', label: 'THROTTLED', badgeClass: 'badge-near-crest' };
    case 'REVERSE_LOCK':
      return { stroke: '#ef4444', fill: '#7f1d1d', symbol: '🔴', label: 'REVERSE LOCK', badgeClass: 'badge-overtopping' };
    case 'SLACK_RESTRICTED':
    case 'TIDE_LOCKED':
      return { stroke: '#64748b', fill: '#1e293b', symbol: '🕒', label: 'CLOSED BY TIDE', badgeClass: 'badge-tide-locked', sparklineColor: node.id === 'E9094' ? '#34d399' : '#0284c7' };
    case 'CLOSED':
      return { stroke: '#64748b', fill: '#1e293b', symbol: '⛔', label: 'CLOSED', badgeClass: 'badge-tide-locked' };
    case 'SECURE':
    case 'NORMAL':
    default:
      return { stroke: '#10b981', fill: '#064e3b', symbol: '🟢', label: 'SECURE', badgeClass: 'badge-secure', sparklineColor: node.id === 'E9094' ? '#34d399' : '#10b981' };
  }
}

function isFiltered(catchmentId) {
  if (activeFilter === 'all') return true;
  return activeFilter === catchmentId;
}

function isNodeMatchingFilter(node) {
  if (activeStatusFilter) {
    if (activeStatusFilter === 'CLOSED') {
      if (node.status !== 'CLOSED' && node.status !== 'SLACK_RESTRICTED' && node.status !== 'TIDE_LOCKED') return false;
    } else if (activeStatusFilter === 'ALERT') {
      // Throttled / reverse-lock clyse states are amber / red conditions, so surface them under Alert
      if (!['ALERT', 'THROTTLED', 'REVERSE_LOCK'].includes(node.status)) return false;
    } else if (node.status !== activeStatusFilter) {
      return false;
    }
  }
  if (activeAreaFilter && AREA_MAPPINGS[activeAreaFilter]) {
    if (!AREA_MAPPINGS[activeAreaFilter].stations.includes(node.id)) {
      return false;
    }
  }
  if (activeFilter === 'all') return true;
  if (activeFilter === 'tone') return node.catchment === 'tone';
  if (activeFilter === 'parrett') return node.catchment === 'parrett';
  if (activeFilter === 'tributaries') return node.catchment === 'tributaries' || node.id === '52233';
  if (activeFilter === 'sowy_ksd') return node.catchment === 'sowy_ksd';
  return true;
}

function isEdgeMatchingFilter(edge, fromNode, toNode) {
  if (activeAreaFilter && AREA_MAPPINGS[activeAreaFilter]) {
    const areaStations = AREA_MAPPINGS[activeAreaFilter].stations;
    if (!areaStations.includes(edge.from) && !areaStations.includes(edge.to)) {
      return false;
    }
  }
  if (activeFilter === 'all') return true;
  if (activeFilter === 'tone') return fromNode?.catchment === 'tone' || toNode?.catchment === 'tone';
  if (activeFilter === 'parrett') return fromNode?.catchment === 'parrett' || toNode?.catchment === 'parrett';
  if (activeFilter === 'tributaries') return fromNode?.catchment === 'tributaries' || toNode?.catchment === 'tributaries';
  if (activeFilter === 'sowy_ksd') return edge.type === 'diversion_clyse' || edge.type === 'diversion_route' || fromNode?.catchment === 'sowy_ksd';
  return true;
}

export function getDashboardCardIdForNode(nodeId) {
  const NODE_TO_CARD_MAP = {
    '52108': '52118',
    '52109': '52118',
    '52111': '52118',
    '52162': '52118',
    '52118': '52118',
    '52127': '52118',
    'currymoor_ps': '52118',
    '52116': '52158',
    '52119': '52158',
    '52158': '52158',
    '52159': '52158',
    'saltmoor_ps': '52158',
    '52124': '52158',
    '52233': '52233',
    '52234': '52233',
    '52157': '52233',
    'E9531': '52233',
    '52163': '52163',
    'E9094': '52163',
    '52120': '52120',
    '52121': '52120',
    '52117': '52120',
    '52112': '52120',
    '52113': '52120',
    '52130': '52120',
    '52153': '52120',
    '52115': '52120',
    '52114': '52120',
    '52125': '52233'
  };
  return NODE_TO_CARD_MAP[nodeId] || nodeId;
}

function inspectNode(nodeId, restoreFocus = false, options = {}) {
  const prevNodeId = selectedNodeId;
  selectedNodeId = nodeId;
  if (prevNodeId !== nodeId) {
    activeRainfallCardZoneId = null;
  }
  syncUrlState();
  renderSVGNetwork(); // re-render to update selected highlight ring
  syncCompareButtonState();

  if (restoreFocus) {
    const svg = document.getElementById('topology-svg');
    const targetEl = svg?.querySelector(`.topology-node-group[data-id="${nodeId}"]`);
    if (targetEl) {
      targetEl.focus();
    }
  }

  const node = topologyData?.nodes?.find(n => n.id === nodeId);
  const placeholder = document.getElementById('inspector-placeholder');
  const content = document.getElementById('inspector-content');

  if (!node) {
    if (placeholder) placeholder.classList.remove('hidden');
    if (content) content.classList.add('hidden');
    return;
  }

  if (placeholder) placeholder.classList.add('hidden');
  if (content) content.classList.remove('hidden');

  // Populate drawer fields
  const typeBadge = document.getElementById('node-type-badge');
  const title = document.getElementById('node-title');
  const subtitle = document.getElementById('node-subtitle');
  const statusPill = document.getElementById('node-status-pill');
  const stageNum = document.getElementById('node-stage-num');
  const crestLabel = document.getElementById('node-crest-label');
  const crestVal = document.getElementById('node-crest-val');
  const clearancePill = document.getElementById('node-clearance-pill');
  const trackSection = document.getElementById('node-track-section');
  const trackMin = document.getElementById('node-track-min');
  const trackMax = document.getElementById('node-track-max');
  const progressbar = document.getElementById('node-progressbar');
  const trackFill = document.getElementById('node-track-fill');
  const durationVal = document.getElementById('node-duration-val');
  const sparklineBadge = document.getElementById('node-sparkline-badge');
  const sparklineBox = document.getElementById('node-sparkline-box');
  const narrative = document.getElementById('node-narrative');
  const govukLink = document.getElementById('node-govuk-link');

  const vis = getNodeStatusVisual(node);
  const effectiveEndIso = snapshotMode === 'replay'
    ? (snapshotTimestampIso || new Date().toISOString())
    : (historyData?.to || historyData?.until || currentCustomRange?.toIso || statusData?.system_timestamps?.latest_ea_reading_at || new Date().toISOString());
  const effectiveEndDate = new Date(effectiveEndIso);
  const activeRangeLabel = currentActiveRange === 'custom'
    ? (currentCustomRange?.label || 'Custom')
    : currentActiveRange;

  // Progressive Disclosure Level 2: Seasonal Regime & Active Session [RULE-ENT-01]
  const regime = getSeasonalRegime(Number.isNaN(effectiveEndDate.getTime()) ? new Date() : effectiveEndDate);
  if (typeBadge) typeBadge.innerText = node.node_type ? node.node_type.toUpperCase().replace('_', ' ') : 'GAUGE NODE';
  if (title) title.innerText = node.name;
  if (subtitle) subtitle.innerHTML = `EA Station ID: ${escapeHTML(node.id)} (${escapeHTML(node.river)}) • <span style="color:#38bdf8;">${regime.isSummer ? '☀️ Summer Penning' : '❄️ Winter Flood'}</span>`;

  if (statusPill) {
    statusPill.className = `status-pill status-${vis.badgeClass.replace('badge-', '')}`;
    statusPill.innerText = `${vis.symbol} ${vis.label}`;
  }

  const isUncalibratedRel = node.datum_offset_mAOD === null || node.is_relative_datum === true;
  const localUnit = node.unit || STATION_REGISTRY[node.id]?.stage_unit || 'm';
  const stageLocal = isUncalibratedRel && typeof node.stage_local === 'number' ? node.stage_local : null;
  const alertLocal = isUncalibratedRel
    ? (typeof node.alert_level_local === 'number' ? node.alert_level_local : (STATION_REGISTRY[node.id]?.alert_level_local_m ?? null))
    : null;
  const stage = typeof node.stage_mAOD === 'number' ? node.stage_mAOD : null;
  const stageUnit = document.querySelector('.inspector-hero-metric .stage-unit');
  const resolvedCrestHeight = !isUncalibratedRel && node.node_type === 'spillway'
    ? getActiveCrestHeight(node.id, effectiveEndIso, node.crest_elevation_mAOD)
    : node.crest_elevation_mAOD;
  const crest = isUncalibratedRel ? alertLocal : (resolvedCrestHeight || node.alert_level_mAOD || null);

  const isRelativeGauge = !isUncalibratedRel && GAUGE_DATUMS[node.id] !== undefined;
  const datum = isUncalibratedRel ? null : GAUGE_DATUMS[node.id];
  const isPolder = node.node_type === 'polder_basin';

  // Extract readings for 3h trend calculation [Progressive Disclosure Level 1]
  const historyMeasures = historyData?.measures || {};
  const statusMeasures = statusData?.measures || {};
  const isCustomHistory = currentActiveRange === 'custom' || historyData?.range === 'custom';
  const measureKey = Object.keys(historyMeasures).find(k => k.startsWith(`${node.id}-`)) ||
                     Object.keys(statusMeasures).find(k => k.startsWith(`${node.id}-`)) ||
                     `${node.id}-level-stage-i-15_min-mAOD`;
  const readings = isCustomHistory
    ? (historyMeasures[measureKey] || [])
    : (historyMeasures[measureKey] || statusMeasures[measureKey] || []);
  let trendVector = computeTrendVector(readings);
  if (node.id === '52118') {
    const bpKey = Object.keys(historyMeasures).find(k => k.startsWith('52162-')) ||
                  Object.keys(statusMeasures).find(k => k.startsWith('52162-')) ||
                  '52162-level-stage-i-15_min-mAOD';
    const bpReadings = historyMeasures[bpKey] || statusMeasures[bpKey] || [];
    const estKey = Object.keys(historyMeasures).find(k => k.startsWith('52163-')) ||
                   Object.keys(statusMeasures).find(k => k.startsWith('52163-')) ||
                   '52163-level-tidal_level-i-15_min-mAOD';
    const estReadings = historyMeasures[estKey] || statusMeasures[estKey] || [];
    trendVector = disambiguateRiverTrend(readings, bpReadings?.[0], estReadings?.[0]);
  }

  // Active event session lookup [Progressive Disclosure Level 1 & 2]
  const activeEvents = statusData?.active_events || [];
  // Priority-ordered asset lists for nodes that can match several events, so a more
  // specific structure (e.g. Monk's Leaze Clyse) is never shadowed by a catch-all one.
  const ACTIVE_EVENT_PRIORITY = {
    '52233': ['monks_leaze_clyse', 'allermoor_spillway', 'west_sedgemoor']
  };
  const prioritisedAssets = ACTIVE_EVENT_PRIORITY[node.id];
  const prioritisedEvent = prioritisedAssets
    ? prioritisedAssets.map(id => activeEvents.find(e => e.asset_id === id)).find(Boolean)
    : null;
  const activeEvent = prioritisedEvent || activeEvents.find(e => {
    if (prioritisedAssets) return false;
    if (node.id === '52118') return e.asset_id === 'hookbridge' || e.asset_id === 'stanmoor';
    if (node.id === '52158') return e.asset_id === 'baltmoor_wall';
    if (node.id === '52157') return e.asset_id === 'beer_wall' || e.asset_id === 'westonzoyland';
    if (node.id === '52127') return e.asset_id === 'curry_moor' || e.asset_id === 'stanmoor' || e.asset_id === 'cuts_road';
    if (node.id === '52159') return e.asset_id === 'northmoor' || e.asset_id === 'westonzoyland';
    if (node.id === '52163') return e.asset_id === 'dunball_outfall';
    if (node.id === '52120') return e.asset_id === 'muchelney_access' || e.asset_id === 'wet_moor';
    if (node.id === '52153') return e.asset_id === 'wet_moor';
    return false;
  });
  const durTimer = activeEvent?.duration_formatted ? ` • ⏱️ ${activeEvent.duration_formatted}` : '';

  const isReplay = snapshotMode === 'replay';
  const isNoData = node.status === 'NO_DATA' || (isUncalibratedRel ? stageLocal === null : stage === null);
  const isDunballTidalNode = node.id === '52163' || node.id === 'E9094';
  if (trackSection) trackSection.classList.toggle('hidden', isDunballTidalNode);

  if (isNoData) {
    if (stageNum) stageNum.innerText = '--';
    if (stageUnit) {
      if (isUncalibratedRel) stageUnit.innerText = `${localUnit} (local depth)`;
      else if (isRelativeGauge) stageUnit.innerText = 'm depth';
      else stageUnit.innerHTML = renderJargonTerm('mAOD');
    }

    if (isUncalibratedRel) {
      if (crestLabel) crestLabel.innerText = 'EA Alert Level (Local):';
      if (crestVal) crestVal.innerText = alertLocal !== null ? `${alertLocal.toFixed(2)} ${localUnit}` : 'Not set';
      if (trackMin) trackMin.innerText = `Local Zero: 0.00 ${localUnit}`;
      if (trackMax) trackMax.innerText = alertLocal !== null ? `Local Alert: ${alertLocal.toFixed(2)} ${localUnit}` : 'Local Scale';
    } else if (isRelativeGauge && datum !== undefined) {
      if (crestLabel) crestLabel.innerText = 'Surveyed Gauge Zero:';
      if (crestVal) crestVal.innerText = `${datum.toFixed(2)}mAOD`;
      if (trackMin) trackMin.innerText = 'Channel Bed: 0.00m';
      if (trackMax) trackMax.innerText = 'No reading recorded';
    } else {
      const hasCrest = !!resolvedCrestHeight && !isPolder;
      const effectiveCrest = resolvedCrestHeight || node.alert_level_mAOD || 7.45;
      const minLevel = node.ground_elevation_mAOD || STATION_BASELINES[node.id] || (effectiveCrest > 3.0 ? effectiveCrest - 3.0 : 0.0);
      if (crestLabel) {
        if (isPolder) crestLabel.innerText = 'Spillway Capacity Crest:';
        else if (node.node_type === 'tidal_outfall') crestLabel.innerText = 'Storm Surge Alert:';
        else crestLabel.innerText = hasCrest ? 'Engineered Crest:' : 'Alert Level:';
      }
      if (crestVal) crestVal.innerText = `${effectiveCrest.toFixed(2)}mAOD`;
      if (trackMin) trackMin.innerText = isPolder ? `Moor Bed: ${minLevel.toFixed(2)}mAOD` : `Baseline: ${minLevel.toFixed(2)}m`;
      if (trackMax) trackMax.innerText = isPolder ? `Capacity: ${effectiveCrest.toFixed(2)}mAOD` : (hasCrest ? `Crest: ${effectiveCrest.toFixed(2)}mAOD` : `Alert: ${effectiveCrest.toFixed(2)}mAOD`);
    }

    if (clearancePill) {
      clearancePill.className = 'clearance-pill pill-no-data';
      clearancePill.innerText = 'Data unavailable at this time';
    }
    if (progressbar) progressbar.setAttribute('aria-valuenow', '0');
    if (trackFill) {
      trackFill.style.width = '0%';
      trackFill.className = 'track-bar-fill';
    }
  } else if (isUncalibratedRel) {
    if (stageNum) stageNum.innerText = stageLocal !== null ? stageLocal.toFixed(2) : '--';
    if (stageUnit) stageUnit.innerText = `${localUnit} (local depth)`;

    if (crestLabel) crestLabel.innerText = 'EA Alert Level (Local):';
    if (crestVal) crestVal.innerText = alertLocal !== null ? `${alertLocal.toFixed(2)} ${localUnit}` : 'Not set';

    let relClearanceText = 'Local datum only (no mAOD)';
    let relClearanceClass = 'clearance-pill pill-secure';
    if (stageLocal !== null && alertLocal !== null) {
      const delta = stageLocal - alertLocal;
      if (delta >= 0) {
        const overFmt = delta < 1.0 ? `${Math.round(delta * 100)}cm` : `${delta.toFixed(2)}m`;
        relClearanceText = `▲ Above Local Alert by +${overFmt} (${trendVector})${durTimer}`;
        relClearanceClass = 'clearance-pill pill-overspill';
      } else {
        const clrM = Math.abs(delta);
        const clrFmt = clrM < 1.0 ? `${Math.round(clrM * 100)}cm` : `${clrM.toFixed(2)}m`;
        relClearanceText = `${clrFmt} below local alert (${trendVector})${durTimer}`;
      }
    }
    if (clearancePill) {
      clearancePill.className = relClearanceClass;
      clearancePill.innerText = relClearanceText;
    }

    const pct = (stageLocal !== null && alertLocal !== null && alertLocal > 0)
      ? Math.max(0, Math.min(100, (stageLocal / alertLocal) * 100))
      : 0;
    if (trackMin) trackMin.innerText = `Local Zero: 0.00 ${localUnit}`;
    if (trackMax) trackMax.innerText = alertLocal !== null ? `Local Alert: ${alertLocal.toFixed(2)} ${localUnit}` : 'Local Scale';
    if (progressbar) progressbar.setAttribute('aria-valuenow', pct.toFixed(0));
    if (trackFill) {
      trackFill.style.width = `${pct}%`;
      trackFill.className = `track-bar-fill ${node.status === 'ALERT' ? 'fill-alert' : ''}`;
    }
  } else if (isRelativeGauge && stage !== null && datum !== undefined) {
    const channelDepth = Math.max(0, stage - datum);
    if (stageNum) stageNum.innerText = channelDepth.toFixed(2);
    if (stageUnit) stageUnit.innerText = 'm depth';

    if (crestLabel) crestLabel.innerText = 'Surface Elevation:';
    if (crestVal) crestVal.innerText = `${stage.toFixed(2)}mAOD`;
    
    if (clearancePill) {
      clearancePill.className = 'clearance-pill pill-secure';
      clearancePill.innerText = `Gauge Zero: ${datum.toFixed(2)}mAOD (${trendVector})${durTimer}`;
    }

    if (trackMin) trackMin.innerText = `Channel Bed: 0.00m`;
    if (trackMax) trackMax.innerText = `Elevation: ${stage.toFixed(2)}mAOD`;
    if (progressbar) progressbar.setAttribute('aria-valuenow', '100');
    if (trackFill) {
      trackFill.style.width = '100%';
      trackFill.className = 'track-bar-fill';
    }
  } else {
    if (stageNum) stageNum.innerText = stage !== null ? stage.toFixed(2) : '--';
    if (stageUnit) stageUnit.innerHTML = renderJargonTerm('mAOD');

    // Compute Crest / Alert Clearance
    const hasCrest = !!resolvedCrestHeight && !isPolder;
    const effectiveCrest = resolvedCrestHeight || node.alert_level_mAOD || 7.45;
    let minLevel = node.ground_elevation_mAOD || STATION_BASELINES[node.id] || (effectiveCrest > 3.0 ? effectiveCrest - 3.0 : 0.0);

    if (crestLabel) {
      if (isPolder) crestLabel.innerText = 'Spillway Capacity Crest:';
      else if (node.node_type === 'tidal_outfall') crestLabel.innerText = 'Storm Surge Alert:';
      else crestLabel.innerText = hasCrest ? 'Engineered Crest:' : 'Alert Level:';
    }
    if (crestVal) crestVal.innerText = `${effectiveCrest.toFixed(2)}mAOD`;
    
    let clearanceText = '';
    if (stage !== null) {
      const delta = stage - effectiveCrest;
      if (node.node_type === 'tidal_outfall' && delta < 0) {
        const ti = isReplay ? null : (statusData?.tidal_intelligence ?? topologyData?.tidal_intelligence ?? null);
        const inlandNode = topologyData?.nodes?.find(n => n.id === 'E9094');
        const inlandFallback = isReplay ? null : (STATION_REGISTRY.E9094?.fallback_stage_mAOD ?? 2.62);
        const inlandStage = typeof node.inland_stage_mAOD === 'number'
          ? node.inland_stage_mAOD
          : (typeof inlandNode?.stage_mAOD === 'number' ? inlandNode.stage_mAOD : inlandFallback);
        const hasValidInland = typeof inlandStage === 'number' && Number.isFinite(inlandStage);
        if (!hasValidInland) {
          clearanceText = `Inland ${renderJargonTerm('KSD')} unavailable at this time (${trendVector})${durTimer}`;
          if (clearancePill) clearancePill.className = 'clearance-pill pill-secure';
        } else {
          const isTideLocked = ti?.dunball_tide_lock
            ? (ti.dunball_tide_lock.status === 'TIDE_LOCKED')
            : (stage >= inlandStage);
          if (isTideLocked) {
            clearanceText = `🕒 Closed by Tide (Inland ${renderJargonTerm('KSD')}: ${inlandStage.toFixed(2)}mAOD) (${trendVector})${durTimer}`;
            if (clearancePill) clearancePill.className = 'clearance-pill pill-tide-locked';
          } else {
            clearanceText = `✓ Discharging (Inland ${renderJargonTerm('KSD')}: ${inlandStage.toFixed(2)}mAOD) (${trendVector})${durTimer}`;
            if (clearancePill) clearancePill.className = 'clearance-pill pill-secure';
          }
        }
      } else if (delta >= 0) {
        const deltaFormatted = delta < 1.0 ? `${Math.round(delta * 100)}cm` : `${delta.toFixed(2)}m`;
        clearanceText = hasCrest ? `▲ Overtopping by +${deltaFormatted} over crest (${trendVector})${durTimer}` : (isPolder ? `▲ Overtopping Inflow Active (${trendVector})${durTimer}` : `▲ Above Alert by +${deltaFormatted} (${trendVector})${durTimer}`);
        if (clearancePill) clearancePill.className = 'clearance-pill pill-overspill';
      } else {
        const clearanceM = Math.abs(delta);
        const clearanceFormatted = clearanceM < 1.0 ? `${Math.round(clearanceM * 100)}cm` : `${clearanceM.toFixed(2)}m`;
        clearanceText = hasCrest ? `${clearanceFormatted} below crest (${trendVector})${durTimer}` : (isPolder ? `${clearanceFormatted} retention head below crest (${trendVector})${durTimer}` : `${clearanceFormatted} below alert (${trendVector})${durTimer}`);
        if (clearancePill) clearancePill.className = 'clearance-pill pill-secure';
      }
    }
    if (clearancePill) clearancePill.innerHTML = clearanceText;

    // Track progress fill calculation
    let pct = 0;
    if (stage !== null && effectiveCrest > minLevel) {
      pct = Math.max(0, Math.min(100, ((stage - minLevel) / (effectiveCrest - minLevel)) * 100));
    }
    if (trackMin) {
      trackMin.innerText = isPolder ? `Moor Bed: ${minLevel.toFixed(2)}mAOD` : `Baseline: ${minLevel.toFixed(2)}m`;
    }
    if (trackMax) {
      trackMax.innerText = isPolder ? `Capacity: ${effectiveCrest.toFixed(2)}mAOD` : (hasCrest ? `Crest: ${effectiveCrest.toFixed(2)}mAOD` : `Alert: ${effectiveCrest.toFixed(2)}mAOD`);
    }
    if (progressbar) progressbar.setAttribute('aria-valuenow', pct.toFixed(0));
    if (trackFill) {
      trackFill.style.width = `${pct}%`;
      trackFill.className = `track-bar-fill ${node.status === 'OVERSPILLING' || node.status === 'ALERT' ? 'fill-alert' : ''}`;
    }
  }

  // Stats Grid: Displays duration for spillways/clyses, pumping station status for polders, and surveyed datums for gauges
  const statsGrid = document.getElementById('node-stats-grid');
  const isControlStructure = ['spillway', 'clyse_gate', 'clyse_tailwater', 'spillway_channel', 'outfall_estuary', 'outfall_inland'].includes(node.node_type) || node.status === 'OVERSPILLING' || node.status === 'DIVERTING';
  // 52234 has its own ponding / Beer Wall wave-check card; it must not fall into the generic
  // control-structure branch when its status is DIVERTING.
  const useControlStructureCard = isControlStructure && node.id !== '52234';

  const activeEventCardHTML = renderActiveEventCardHtml(activeEvent);

  const nodeTrajectory = isNoData
    ? {
        regime: 'NO_DATA',
        badge_tone: 'slate',
        label: 'No reading recorded at this replay time',
        detail: 'Missing telemetry is never estimated or backfilled from calm baselines.',
        suppressed: true,
        is_pumped_basin: isPolder
      }
    : (node.trajectory ||
      statusData?.trajectories?.[node.id] ||
      topologyData?.trajectories?.[node.id] ||
      computeTrajectoryMetrics(statusMeasures[measureKey] || readings, {
        stationId: node.id,
        stageMAOD: stage,
        stageLocalM: stageLocal
      }));
  const huishCutoffMargin = isReplay
    ? (topologyData?.huish_cutoff_margin || null)
    : (topologyData?.huish_cutoff_margin ||
      statusData?.huish_cutoff_margin ||
      evaluateHuishCutoffMargin(statusMeasures, { stageMAOD: node.id === '52120' ? stage : undefined }));
  const monksClyseHeadroom = isReplay
    ? (topologyData?.monks_clyse_headroom || null)
    : (topologyData?.monks_clyse_headroom ||
      statusData?.monks_clyse_headroom ||
      evaluateMonksClyseHeadroom(statusMeasures));
  const traj52152 = isReplay
    ? (topologyData?.trajectories?.['52152'] || null)
    : (topologyData?.trajectories?.['52152'] ||
      statusData?.trajectories?.['52152'] ||
      computeTrajectoryMetrics(statusMeasures['52152-level-stage-i-15_min-mASD'] || [], { stationId: '52152' }));
  const traj52155 = isReplay
    ? (topologyData?.trajectories?.['52155'] || null)
    : (topologyData?.trajectories?.['52155'] ||
      statusData?.trajectories?.['52155'] ||
      computeTrajectoryMetrics(statusMeasures['52155-level-sump_level-i-15_min-mAOD'] || [], { stationId: '52155' }));
  const effectiveWaveLag = isReplay
    ? null
    : (topologyData?.wave_lag || statusData?.wave_lag || evaluateWaveLag(statusMeasures, {
        catchmentSaturation: topologyData?.catchment_saturation || statusData?.catchment_saturation || null,
        tidalIntelligence: topologyData?.tidal_intelligence || statusData?.tidal_intelligence || null,
        trajectories: statusData?.trajectories || topologyData?.trajectories || null
      }));

  const trajectoryCardHTML = renderTrajectoryCardHtml(nodeTrajectory);

  if (statsGrid) {
    statsGrid.style.display = 'grid';
    statsGrid.innerHTML = renderInspectorStatsGridHtml({
      node,
      stage,
      regime,
      isPolder,
      isUncalibratedRel,
      localUnit,
      datum,
      useControlStructureCard,
      topologyData,
      statusData,
      historyData,
      statusMeasures,
      historyMeasures,
      activeEventCardHTML,
      trajectoryCardHTML,
      huishCutoffMargin,
      monksClyseHeadroom,
      traj52152,
      traj52155
    });

    const waveCardHtml = renderInspectorWaveTransitCard(node.id, effectiveWaveLag);
    if (waveCardHtml) {
      const trajEl = statsGrid.querySelector('#node-trajectory-card');
      if (trajEl) {
        trajEl.insertAdjacentHTML('afterend', waveCardHtml);
      } else {
        statsGrid.insertAdjacentHTML('afterbegin', waveCardHtml);
      }
      if (!statsGrid.dataset.waveJumpBound) {
        statsGrid.dataset.waveJumpBound = 'true';
        statsGrid.addEventListener('click', (e) => {
          const btn = e.target.closest('.wave-transit-jump-btn');
          if (!btn) return;
          const targetId = btn.getAttribute('data-inspect-node');
          if (targetId) inspectNode(targetId, false, { scrollIntoView: true });
        });
      }
    }
  }

  // Upstream Tributary Feeder Chain Accordion Rendering
  const tribChainEl = document.getElementById('node-tributary-chain');
  const tribStepperEl = document.getElementById('tributary-chain-stepper');
  if (tribChainEl && tribStepperEl) {
    if (node.upstream_tributaries && node.upstream_tributaries.length > 0) {
      tribChainEl.classList.remove('hidden');
      if (!tribStepperEl.dataset.bound) {
        tribStepperEl.dataset.bound = 'true';
        tribStepperEl.addEventListener('click', (e) => {
          const btn = e.target.closest('.tributary-step-inspect-btn');
          if (!btn) return;
          const targetId = btn.getAttribute('data-inspect-node');
          if (targetId) inspectNode(targetId, false, { scrollIntoView: true });
        });
      }
      tribStepperEl.innerHTML = renderTributaryChainHtml(node, topologyData);
    } else {
      tribChainEl.classList.add('hidden');
    }
  }

  // Contributing Catchment Rainfall Card (Issue #109 — suppressed in replay mode)
  const catchmentRainCard = document.getElementById('node-catchment-rainfall-card');
  if (catchmentRainCard) {
    if (!catchmentRainCard.dataset.zoneBound) {
      catchmentRainCard.dataset.zoneBound = 'true';
      catchmentRainCard.addEventListener('click', (e) => {
        const tabBtn = e.target.closest('.rainfall-card-zone-tab');
        if (!tabBtn) return;
        const zoneId = tabBtn.getAttribute('data-rainfall-zone-id');
        if (!zoneId) return;
        activeRainfallCardZoneId = zoneId;
        const curNode = topologyData?.nodes?.find(n => n.id === selectedNodeId);
        if (curNode && snapshotMode !== 'replay') {
          catchmentRainCard.innerHTML = renderNodeCatchmentRainfallCardHtml(curNode, rainfallData, {
            isReplay: false,
            activeZoneId: activeRainfallCardZoneId
          });
        }
      });
    }
    const cardHtml = isReplay
      ? ''
      : renderNodeCatchmentRainfallCardHtml(node, rainfallData, {
          isReplay,
          activeZoneId: activeRainfallCardZoneId
        });
    if (cardHtml) {
      catchmentRainCard.innerHTML = cardHtml;
      catchmentRainCard.classList.remove('hidden');
    } else {
      catchmentRainCard.innerHTML = '';
      catchmentRainCard.classList.add('hidden');
    }
  }

  // Correlated Upland TBR Hyetograph (Stacked Above River Stage Hydrograph) [Issue #67]
  // Suppressed in replay mode to guarantee zero live TBR leakage (AMEND-H2)
  const hyetoSection = document.getElementById('node-hyetograph-section');
  const hyetoBadge = document.getElementById('node-hyetograph-badge');
  const hyetoSummary = document.getElementById('node-hyetograph-summary');
  const hyetoBox = document.getElementById('node-hyetograph-box');
  const hyetoProv = document.getElementById('node-hyetograph-provenance');
  if (hyetoSection && hyetoBox) {
    const correlated = isReplay ? null : resolveCorrelatedUplandTbr(node.id, rainfallData);
    if (correlated && correlated.station) {
      const tbr = correlated.station;
      const peerSuffix = correlated.peerCount > 0 ? ` (+${correlated.peerCount} gauge)` : '';
      hyetoSection.classList.remove('hidden');
      if (hyetoBadge) {
        const shortName = tbr.ea_label || tbr.name || tbr.id;
        hyetoBadge.innerText = `TBR ${tbr.id} • ${shortName}${peerSuffix}`;
      }
      if (hyetoSummary) {
        const isStaleOrEmpty = Boolean(tbr.is_stale) || (tbr.valid_reading_count ?? 0) === 0;
        if (isStaleOrEmpty) {
          hyetoSummary.innerHTML = `
            <span class="hyetograph-stat-pill stale">Awaiting live TBR sync</span>
            <span class="hyetograph-stat-pill stale">24h: —</span>
          `;
        } else {
          const r1h = typeof tbr.last_1h_mm === 'number' ? tbr.last_1h_mm.toFixed(1) : '0.0';
          const r6h = typeof tbr.last_6h_mm === 'number' ? tbr.last_6h_mm.toFixed(1) : '0.0';
          const r24h = typeof tbr.last_24h_mm === 'number' ? tbr.last_24h_mm.toFixed(1) : '0.0';
          const radarZone = (rainfallData?.radar && !rainfallData.radar.is_stale)
            ? rainfallData.radar.catchments?.[tbr.catchment]
            : null;
          const radarPillHtml = radarZone
            ? `<span class="hyetograph-stat-pill">Radar: ${escapeHTML(radarZone.coverage_label)} (${Math.round(radarZone.wet_pct)}%)</span>`
            : '';
          hyetoSummary.innerHTML = `
            <span class="hyetograph-stat-pill">1h: ${escapeHTML(r1h)} mm</span>
            <span class="hyetograph-stat-pill">6h: ${escapeHTML(r6h)} mm</span>
            <span class="hyetograph-stat-pill">24h: ${escapeHTML(r24h)} mm</span>
            <span class="hyetograph-stat-pill">${escapeHTML(tbr.rate_label || 'Dry (0.0 mm/h)')}</span>
            ${radarPillHtml}
          `;
        }
      }
      const hyetoLink = hyetoSection.querySelector('a[href^="rainfall.html"]');
      if (hyetoLink && tbr.catchment) {
        hyetoLink.setAttribute('href', `rainfall.html?catchment=${encodeURIComponent(tbr.catchment)}`);
      }
      hyetoBox.innerHTML = renderInspectorHyetograph(tbr);
      bindInspectorHyetographEvents(hyetoBox, { refreshController });
      if (hyetoProv) {
        const attrText = rainfallData?.provenance?.attribution || RAINGAUGE_PROVENANCE.attribution;
        hyetoProv.innerText = `${attrText} • 15-min TBR depth (mm). Collector elevation unsurveyed.`;
      }
    } else {
      hyetoSection.classList.add('hidden');
      hyetoBox.innerHTML = '';
    }
  }

  const ti = isReplay ? null : (statusData?.tidal_intelligence ?? topologyData?.tidal_intelligence ?? null);
  const tideOutlookSection = document.getElementById('node-tide-outlook-section');
  if (tideOutlookSection) {
    if (isDunballTidalNode && !isReplay) {
      const isMobile = typeof window !== 'undefined' && window.innerWidth <= 768;
      tideOutlookSection.innerHTML = renderTideOutlookPanel(ti, { mode: 'inspector', isMobile });
      tideOutlookSection.classList.remove('hidden');
    } else {
      tideOutlookSection.classList.add('hidden');
      tideOutlookSection.innerHTML = '';
    }
  }

  const titleRow = document.querySelector('.inspector-sparkline-section .sparkline-title-row');
  if (titleRow) {
    const chartRangePrefix = activeRangeLabel === '24h' ? '24h' : escapeHTML(activeRangeLabel);
    if (isDunballTidalNode) {
      titleRow.innerHTML = activeRangeLabel === '24h'
        ? '<span>24h Level Chart — Sea Tide (52163) &amp; Inland KSD (E9094)</span><span class="sparkline-legend-tag">Shaded = Closed by Tide</span>'
        : `<span>${chartRangePrefix} Level Chart — Sea Tide (52163) &amp; Inland KSD (E9094)</span><span class="sparkline-legend-tag">Shaded = Closed by Tide</span>`;
    } else {
      titleRow.innerHTML = activeRangeLabel === '24h'
        ? `<span>24h Stage Hydrograph Trend</span><span class="sparkline-station-badge" id="node-sparkline-badge">Gauge ${escapeHTML(node.id)}</span>`
        : `<span>${chartRangePrefix} Stage Hydrograph Trend</span><span class="sparkline-station-badge" id="node-sparkline-badge">Gauge ${escapeHTML(node.id)}</span>`;
    }
  } else if (sparklineBadge) {
    sparklineBadge.innerText = `Gauge ${node.id}`;
  }

  // Render Sparkline
  if (sparklineBox) {
    const isSpillway = node.node_type === 'spillway';
    const crestForSparkline = isSpillway ? (node.crest_elevation_mAOD || null) : null;
    const effectiveCrestForSparkline = isSpillway ? (resolvedCrestHeight || crestForSparkline) : null;

    const historyMeasures = historyData?.measures || {};
    const statusMeasures = statusData?.measures || {};

    if (isDunballTidalNode) {
      const seaKey = Object.keys(historyMeasures).find(k => k.startsWith('52163-')) ||
                     Object.keys(statusMeasures).find(k => k.startsWith('52163-')) ||
                     '52163-level-tidal_level-i-15_min-mAOD';
      const inlandKey = Object.keys(historyMeasures).find(k => k.startsWith('E9094-')) ||
                        Object.keys(statusMeasures).find(k => k.startsWith('E9094-')) ||
                        'E9094-level-stage-i-15_min-mAOD';
      const seaRaw = isCustomHistory
        ? (historyMeasures[seaKey] || [])
        : (historyMeasures[seaKey] || statusMeasures[seaKey] || []);
      const inlandRaw = isCustomHistory
        ? (historyMeasures[inlandKey] || [])
        : (historyMeasures[inlandKey] || statusMeasures[inlandKey] || []);
      const toDualSeries = (arr) => (Array.isArray(arr) ? arr : [])
        .filter(r => r && (r.value === null || (typeof r.value === 'number' && Number.isFinite(r.value))))
        .map(r => ({ value: r.value, time: r.dateTime || '' }))
        .reverse();
      const seaSeries = toDualSeries(seaRaw);
      const inlandSeries = toDualSeries(inlandRaw);
      const seaNode = topologyData?.nodes?.find(n => n.id === '52163');
      const inlandNode = topologyData?.nodes?.find(n => n.id === 'E9094');
      const seaFallback = isReplay ? null : (STATION_REGISTRY['52163']?.fallback_stage_mAOD ?? 0.84);
      const inlandFallback = isReplay ? null : (STATION_REGISTRY.E9094?.fallback_stage_mAOD ?? 2.62);
      const seaVal = node.id === '52163' ? stage : (seaNode?.stage_mAOD ?? seaFallback);
      const inlandVal = node.id === 'E9094' ? stage : (inlandNode?.stage_mAOD ?? inlandFallback);
      const dualLocked = ti?.dunball_tide_lock
        ? (ti.dunball_tide_lock.status === 'TIDE_LOCKED')
        : (typeof seaVal === 'number' && typeof inlandVal === 'number' ? seaVal >= inlandVal : node.status === 'SLACK_RESTRICTED');

      const tmCamIds = resolveTimeMachineCameraIds(node.id);
      const handleChartPointClick = tmCamIds.length > 0
        ? (pt) => {
            const targetIso = pt?.timestamp || effectiveEndIso;
            openCameraTimeMachine({
              stationId: node.id,
              cameraIds: tmCamIds,
              timestampIso: targetIso,
              stageReadings: buildReplayStageReadingsForCamera(topologyData, node.id, targetIso),
              stationLabel: node.name
            }, pt?.wrapper || sparklineBox);
          }
        : undefined;

      sparklineBox.innerHTML = renderDualSparkline(seaSeries, inlandSeries, dualLocked, {
        secondaryName: 'Sea',
        primaryName: 'Inland',
        secondaryColor: '#0284c7',
        primaryColor: '#34d399',
        showTideLock: true,
        currentRange: currentActiveRange,
        statusPill: (isNoData || typeof seaVal !== 'number' || typeof inlandVal !== 'number')
          ? '⚪ No reading at timestamp'
          : (dualLocked ? '🔒 Closed by Tide' : '✓ Gravity Discharge'),
        streamLabel: `<span class="sparkline-legend-item"><span class="stream-dot" style="background:#34d399; color:#34d399"></span><span class="sparkline-title">Inland KSD (E9094)</span></span> <span style="color:#64748b; font-size:0.65rem;">vs</span> <span class="sparkline-legend-item"><span class="stream-dot" style="background:#0284c7; color:#0284c7"></span><span class="sparkline-title">Sea Tide (52163)</span></span>`
      });
      bindSparklineEvents(sparklineBox, { refreshController, onPointClick: handleChartPointClick });
    } else {
    const measureKey = Object.keys(historyMeasures).find(k => k.startsWith(`${node.id}-`)) ||
                       Object.keys(statusMeasures).find(k => k.startsWith(`${node.id}-`)) ||
                       `${node.id}-level-stage-i-15_min-mAOD`;
    const readings = isCustomHistory
      ? (historyMeasures[measureKey] || [])
      : (historyMeasures[measureKey] || statusMeasures[measureKey] || []);

    const sparklineColor = vis.sparklineColor || vis.stroke;
    const sparklineUnitOpts = {
      ...(isUncalibratedRel ? { unit: localUnit } : {}),
      rangeLabel: activeRangeLabel
    };
    const tmCamIds = resolveTimeMachineCameraIds(node.id);
    const handleInspectorChartClick = tmCamIds.length > 0
      ? (pt) => {
          const targetIso = pt?.timestamp || effectiveEndIso;
          openCameraTimeMachine({
            stationId: node.id,
            cameraIds: tmCamIds,
            timestampIso: targetIso,
            stageReadings: buildReplayStageReadingsForCamera(topologyData, node.id, targetIso),
            stationLabel: node.name
          }, pt?.wrapper || sparklineBox);
        }
      : undefined;
    if (readings.length > 0 || isCustomHistory || isReplay) {
      sparklineBox.innerHTML = renderInspectorSparkline(readings, sparklineColor, effectiveCrestForSparkline, isRelativeGauge, sparklineUnitOpts);
      bindInspectorSparklineEvents(sparklineBox, { refreshController, onPointClick: handleInspectorChartClick });
    } else {
      sparklineBox.innerHTML = `<div style="padding:1rem; text-align:center; color:#38bdf8; font-size:0.8rem;">📡 Fetching live 24h EA telemetry hydrograph...</div>`;
      const candidateKeys = [
        ...(STATION_REGISTRY[node.id]?.measure_id ? [STATION_REGISTRY[node.id].measure_id] : []),
        `${node.id}-level-stage-i-15_min-mASD`,
        `${node.id}-level-stage-i-15_min-mAOD`,
        `${node.id}-level-stage-i-15_min-m`,
        `${node.id}-level-tidal_level-i-15_min-mAOD`,
        `${node.id}-level-downstage-i-15_min-mAOD`
      ];
      (async () => {
        let fetchedReadings = null;
        for (const candKey of candidateKeys) {
          try {
            const res = await fetch(`https://environment.data.gov.uk/flood-monitoring/id/measures/${candKey}/readings?_sorted&_limit=96`);
            if (res.ok) {
              const data = await res.json();
              if (data.items && data.items.length > 0) {
                fetchedReadings = data.items;
                if (!historyData) historyData = { measures: {} };
                if (!historyData.measures) historyData.measures = {};
                historyData.measures[candKey] = data.items;
                break;
              }
            }
          } catch (_) {}
        }
        if (selectedNodeId === node.id) {
          sparklineBox.innerHTML = renderInspectorSparkline(fetchedReadings || [], sparklineColor, crestForSparkline, isRelativeGauge, sparklineUnitOpts);
          bindInspectorSparklineEvents(sparklineBox, { refreshController });
        }
      })();
    }
    }
  }

  if (options.scrollIntoView === true && typeof window !== 'undefined' && window.innerWidth < 1024) {
    const drawer = document.getElementById('node-inspector-drawer');
    if (drawer && typeof drawer.scrollIntoView === 'function') {
      drawer.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  if (narrative) {
    if (isNoData) {
      narrative.innerHTML = 'No reading recorded at this replay time. Missing telemetry is never estimated or backfilled from calm baselines.';
    } else if (isDunballTidalNode) {
      const seaNode = topologyData?.nodes?.find(n => n.id === '52163');
      const inlandNode = topologyData?.nodes?.find(n => n.id === 'E9094');
      const seaVal = node.id === '52163' ? stage : (typeof node.sea_stage_mAOD === 'number' ? node.sea_stage_mAOD : (seaNode?.stage_mAOD ?? null));
      const inlandVal = node.id === 'E9094' ? stage : (typeof node.inland_stage_mAOD === 'number' ? node.inland_stage_mAOD : (inlandNode?.stage_mAOD ?? null));
      const lockState = ti?.dunball_tide_lock;
      const isTideLocked = lockState
        ? (lockState.status === 'TIDE_LOCKED')
        : (typeof seaVal === 'number' && typeof inlandVal === 'number' ? seaVal >= inlandVal : node.status === 'SLACK_RESTRICTED');
      const seaStr = typeof seaVal === 'number' ? `${seaVal.toFixed(2)} mAOD` : '--';
      const inlandStr = typeof inlandVal === 'number' ? `${inlandVal.toFixed(2)} mAOD` : '--';
      let summaryText = (typeof seaVal !== 'number' || typeof inlandVal !== 'number')
        ? 'No reading recorded at this replay time for Dunball Sea / Inland KSD comparison.'
        : (isTideLocked
          ? `Sea level at Dunball (${seaStr}) is higher than the inland ${renderJargonTerm('KSD')} (${inlandStr}), holding the one-way outfall doors shut.`
          : `Inland ${renderJargonTerm('KSD')} stage (${inlandStr}) sits ${(inlandVal - seaVal).toFixed(2)} m above sea level (${seaStr}), allowing gravity discharge through the Dunball outfall doors until the next incoming tide.`);
      if (lockState?.compound_overtopping_setup?.watch_active) {
        const lock48h = lockState.budget?.total_lock_48h;
        const lock48hStr = typeof lock48h === 'number' ? ` (≈ ${lock48h.toFixed(1)} h over the next 48 h)` : '';
        summaryText += ` High inland water levels and long tidal closures${lock48hStr} coincide.`;
      }
      narrative.innerHTML = summaryText;
    } else {
      const nodeExtendedFlatlineHours = topologyData?.station_flatline_hours?.[node.id] ?? statusData?.station_flatline_hours?.[node.id];
      const nodeFreshness = isReplay
        ? null
        : (Array.isArray(readings) && readings.length > 0
          ? evaluateStationFreshness(readings, { stationId: node.id, extendedFlatlineHours: nodeExtendedFlatlineHours })
          : (node.telemetry_source === 'cached_fallback' ? { isOffline: true, isStale: true, isFlatlined: false } : null));
      narrative.innerHTML = getInspectorNarrative(node, stage, crest, {
        freshness: nodeFreshness,
        trajectory: nodeTrajectory,
        seasonalRegime: regime
      });
    }
    narrative.className = `inspector-narrative status-border-${node.status.toLowerCase().replace('_', '-')}`;
  }

  const upstreamCtxEl = document.getElementById('node-upstream-context');
  if (upstreamCtxEl) {
    const trailStationId = node.id === 'currymoor_ps'
      ? '52127'
      : (node.id === 'saltmoor_ps' ? '52159' : (node.station_id || node.id || ''));
    if (upstreamCtxEl.dataset.trailStationId !== trailStationId) {
      upstreamCtxEl.open = false;
      delete upstreamCtxEl.dataset.trailLoaded;
      upstreamCtxEl.dataset.trailStationId = trailStationId;
      const summaryEl = document.getElementById('node-upstream-context-summary');
      const bodyEl = document.getElementById('node-upstream-context-body');
      if (summaryEl) summaryEl.textContent = 'Upstream Context (Prior 24–72h)';
      if (bodyEl) bodyEl.innerHTML = '<p class="upstream-context-status">Expand to load prior 24–72h upstream observations.</p>';
    }
    upstreamCtxEl.classList.toggle('hidden', isReplay || !trailStationId);
  }

  // Populate Hydraulic Thresholds & Provenance Breakdown
  const provList = document.getElementById('node-provenance-list');
  if (provList) {
    const provItems = buildInspectorProvenanceItems(node, { isPolder, isUncalibratedRel, alertLocal, localUnit, datum });

    provList.innerHTML = renderProvenanceListHtml(provItems);
  }

  const provSection = document.getElementById('node-provenance-section');
  document.getElementById('node-dunball-provenance')?.remove();
  document.getElementById('node-integrity-advisory')?.remove();
  document.getElementById('node-all-time-peak')?.remove();
  document.getElementById('node-sowy-corroboration')?.remove();
  if (provSection) {
    // #128 Sensor Integrity Advisory (plain-English resident copy)
    const anomaly = node.sensor_anomaly || topologyData?.sensor_integrity?.anomalies?.[node.id] || null;
    if (anomaly) {
      const adv = document.createElement('div');
      adv.id = 'node-integrity-advisory';
      adv.className = 'sensor-integrity-advisory';
      adv.setAttribute('role', 'status');
      adv.innerHTML = renderIntegrityAdvisoryHtml(anomaly);
      provSection.prepend(adv);
    }

    // #129 EA Hydrology 520618 Sowy Flow & 52230 Langport Great Bow Reference
    if (node.id === '52233' || node.id === '52234') {
      const sc = topologyData?.sowy_corroboration || statusData?.sowy_corroboration || null;
      const upRef = topologyData?.sensor_integrity?.upstream_references?.['52230']
        || statusData?.sensor_integrity?.upstream_references?.['52230']
        || null;
      if ((sc && sc.is_fresh && typeof sc.ea_gauged_value === 'number') || upRef) {
        const sowyBox = document.createElement('div');
        sowyBox.id = 'node-sowy-corroboration';
        sowyBox.className = 'all-time-peak-card';
        sowyBox.innerHTML = renderSowyCorroborationHtml(node.id, sc, upRef);
        provSection.appendChild(sowyBox);
      }
    }

    // #112 All-Time Recorded Peak (EA stageScale.maxOnRecord)
    const peakHtml = renderAllTimePeakHtml(node);
    if (peakHtml) {
      const peakCard = document.createElement('div');
      peakCard.id = 'node-all-time-peak';
      peakCard.className = 'all-time-peak-card';
      peakCard.innerHTML = peakHtml;
      provSection.appendChild(peakCard);
    }
  }
  if (provSection && isDunballTidalNode && !isReplay) {
    const dunballProv = document.createElement('div');
    dunballProv.id = 'node-dunball-provenance';
    dunballProv.className = 'dunball-provenance-note';
    dunballProv.innerHTML = renderDunballProvenanceHtml(ti);
    provSection.appendChild(dunballProv);
  }

  const footerLinks = document.getElementById('node-footer-links');
  if (footerLinks) {
    footerLinks.innerHTML = renderInspectorFooterLinksHtml(node, {
      cardTargetId: getDashboardCardIdForNode(node.id),
      statusData: isReplay ? null : statusData,
      eventsData,
      activeRange: currentActiveRange,
      customRange: currentCustomRange
    });

    // Staff gauge camera cross-check (Issue #54) — suppressed in replay mode (AMEND-H2)
    const existingPanel = document.getElementById('node-staff-gauge-camera');
    if (isReplay) {
      existingPanel?.remove();
    } else {
      const keepOpenPanel = Boolean(
        existingPanel &&
        existingPanel.dataset?.nodeId === String(node.id) &&
        existingPanel._staffGaugeEntry &&
        !existingPanel.querySelector('.staff-gauge-load')
      );
      if (keepOpenPanel) {
        const body = existingPanel.querySelector('.staff-gauge-body');
        if (body && body.querySelector('img.staff-gauge-frame')) {
          loadFrame(existingPanel._staffGaugeEntry, body, { silent: true });
        }
      } else {
        existingPanel?.remove();
        const staffGaugePanel = buildStaffGaugePanel(node, readings, {
          extendedFlatlineHours: topologyData?.station_flatline_hours?.[node.id] ?? statusData?.station_flatline_hours?.[node.id]
        });
        if (staffGaugePanel) footerLinks.insertAdjacentElement('beforebegin', staffGaugePanel);
      }
    }
  }
}

function getCatchmentLabel(c) {
  if (c === 'tone') return 'River Tone Catchment';
  if (c === 'parrett') return 'River Parrett Catchment';
  if (c === 'sowy_ksd') return 'Sowy / Sedgemoor Diversion Corridor';
  return 'Somerset Catchment';
}

export function getInspectorNarrative(node, stage, crest, options = {}) {
  const freshness = options.freshness || null;
  const isUncalibratedRel = node.datum_offset_mAOD === null || node.is_relative_datum === true;
  const stageStrPreview = typeof stage === 'number' && Number.isFinite(stage) ? `${stage.toFixed(2)} ${renderJargonTerm('mAOD', 'm AOD')}` : '--';
  const crestStrPreview = typeof crest === 'number' && Number.isFinite(crest) ? `${crest.toFixed(2)} ${renderJargonTerm('mAOD', 'm AOD')}` : 'threshold';
  const safeNodeId = escapeHTML(String(node.id || ''));

  if (freshness?.isOffline) {
    return `TELEMETRY OFFLINE: Live gauge readings are temporarily unavailable; showing the cached calm baseline (${stageStrPreview}).`;
  }
  if (freshness?.isFlatlined && node.status !== 'OVERSPILLING' && node.status !== 'ALERT') {
    if (freshness.isExpectedQuietPonding) {
      return `PONDED STILLING WELL (STATIC): Downstream Sowy intake (${safeNodeId}) is holding static at ${stageStrPreview} while Monk's Leaze ${renderJargonTerm('Clyse')} is closed. Differential head and rate estimates are paused until levels vary.`;
    }
    return `SENSOR READING STATIC (${freshness.flatlineHours || 12}h+): Readings (${stageStrPreview}) have not varied; rate and margin runway estimates are paused until levels vary or the gauge updates.`;
  }
  if (freshness?.isStale && node.status !== 'OVERSPILLING' && node.status !== 'ALERT') {
    return `TELEMETRY STALE: Latest gauge reading (${stageStrPreview}) is ${freshness.ageHours ?? '--'}h old; rate and margin runway estimates are paused.`;
  }
  if (freshness?.isSteadyQuietWater && node.id === '52158') {
    return `SECURE (QUIET PENNED DRAIN): Telemetry is live &amp; active. Saltmoor Main Drain at Baltmoor Barrier (${stageStrPreview}) sits calmly within its typical penned range (3.55–3.97 m AOD), securely below the Baltmoor Wall flood defence crest (${crestStrPreview}).`;
  }

  if (isUncalibratedRel) {
    const unit = node.unit || STATION_REGISTRY[node.id]?.stage_unit || 'm';
    const localVal = typeof node.stage_local === 'number' ? `${node.stage_local.toFixed(2)} ${unit}` : '--';
    const localAlertVal = typeof node.alert_level_local === 'number'
      ? `${node.alert_level_local.toFixed(2)} ${unit}`
      : (typeof crest === 'number' ? `${crest.toFixed(2)} ${unit}` : 'local alert');
    if (node.status === 'ALERT') {
      return `LOCAL ALERT: Local water depth (${localVal}) has reached the Environment Agency local alert threshold (${localAlertVal}). Sea-level height (mAOD) is not published for this gauge.`;
    }
    return `NOMINAL / SECURE: Local water depth (${localVal}) is within normal range, below the EA local alert (${localAlertVal}). EA reports local depth only; sea-level height (mAOD) is not published.`;
  }
  const isPolder = node.node_type === 'polder_basin';
  const hasCrest = !!node.crest_elevation_mAOD && !isPolder;
  const crestStr = typeof crest === 'number' ? `${crest.toFixed(2)} ${renderJargonTerm('mAOD', 'm AOD')}` : 'threshold';
  const stageStr = stage !== null && stage !== undefined ? `${stage.toFixed(2)} ${renderJargonTerm('mAOD', 'm AOD')}` : '--';
  const groundStr = node.ground_elevation_mAOD !== undefined ? `${node.ground_elevation_mAOD.toFixed(2)} ${renderJargonTerm('mAOD', 'm AOD')}` : '--';

  if (isPolder) {
    if (node.status === 'ALERT') {
      return `POLDER STORAGE ALERT: Moor stage height (${stageStr}) has reached the high storage threshold (${crestStr}). IDB/EA evacuation pumps are on high alert.`;
    }
    return `POLDER STORAGE SECURE: Moor water level (${stageStr}) is resting safely on moor bed (${groundStr}), securely below evacuation triggers.`;
  }
  if (node.status === 'OVERSPILLING') {
    return `CRITICAL: Stage height (${stageStr}) exceeds the engineered crest height (${crestStr}). Floodwaters are overtopping into adjacent storage basins.`;
  }
  if (node.status === 'ALERT') {
    return hasCrest
      ? `ALERT: Water elevation (${stageStr}) is within pre-warning threshold (<30cm) of engineered spillway crest (${crestStr}).`
      : `ALERT: Water elevation (${stageStr}) has reached the high water alert threshold (${crestStr}).`;
  }
  if (node.status === 'DIVERTING') {
    return `ACTIVE DIVERSION (inferred): River Parrett stage (${stageStr}) is above the EA diversion trigger with a positive head difference into the Sowy Relief Channel, so flow is expected to pass through Monk's Leaze Clyse. Gate position is not broadcast.`;
  }
  if (node.status === 'THROTTLED') {
    return `THROTTLED (inferred): River Parrett stage (${stageStr}) is above the diversion trigger, but the Sowy level is at its capacity threshold or the head difference is below the minimum, so diversion is expected to be restricted. Gate position is not broadcast.`;
  }
  if (node.status === 'REVERSE_LOCK') {
    return `REVERSE LOCK (inferred): the Sowy level (52234) is above the River Parrett level (52233) at Monk's Leaze Clyse, so the clyse is expected to be shut against back-flow. Stage now ${stageStr}. Gate position is not broadcast.`;
  }
  if (node.status === 'SLACK_RESTRICTED') {
    return `CLOSED BY TIDE: Sea level in the Parrett Estuary is higher than the inland drain, pushing the one-way outfall doors shut until the tide drops.`;
  }
  const regime = options.seasonalRegime || getSeasonalRegime();
  const baseflowPhrase = regime.isSummer ? 'steady summer baseflow' : 'steady winter baseflow';
  return `NOMINAL / SECURE: Telemetry is live & active. River stage (${stageStr}) is in ${baseflowPhrase}, well below the warning threshold (${crestStr}).`;
}

/**
 * Evaluates whether an upland watershed origin badge matches the active catchment/area filter.
 *
 * @param {object} origin
 * @returns {boolean}
 */
function isUplandOriginMatchingFilter(origin) {
  if (!origin) return false;
  if (activeAreaFilter && AREA_MAPPINGS[activeAreaFilter]) {
    const areaStations = AREA_MAPPINGS[activeAreaFilter].stations || [];
    const correlated = Array.isArray(origin.correlated_river_station_ids) ? origin.correlated_river_station_ids : [];
    const matchesArea = areaStations.includes(origin.entry_node_id) || correlated.some(id => areaStations.includes(id));
    if (!matchesArea) return false;
  }
  if (activeFilter === 'all') return true;
  return origin.catchment_filter === activeFilter;
}

/**
 * Builds null-safe display data for a decoupled upland headwater rainfall badge.
 * Never fabricates live mm totals when the DB is empty or all upland gauges are stale.
 *
 * @param {object} origin
 * @param {object|null|undefined} rainfallPayload
 * @returns {{ hasLive: boolean, primaryText: string, subText: string, ariaLabel: string, tooltip: string }}
 */
export function buildUplandRainfallBadgeModel(origin, rainfallPayload) {
  const label = origin?.label || origin?.id || 'Upland';
  const fullLabel = origin?.full_label || label;
  const river = origin?.river || 'Catchment';
  const catchment = rainfallPayload?.catchments?.[origin?.id] || null;
  const stationCount = catchment?.station_count ?? (Array.isArray(origin?.tbr_station_ids) ? origin.tbr_station_ids.length : 0);

  if (!rainfallPayload) {
    const primaryText = `🌧️ ${label}: — (24h)`;
    const subText = 'Rainfall feed unavailable';
    return {
      hasLive: false,
      primaryText,
      subText,
      ariaLabel: `${fullLabel} (${river}) upland rainfall origin: ${subText}. Click to inspect headwater river gauge.`,
      tooltip: `${fullLabel} (${river})\nRainfall feed unavailable (awaiting /api/rainfall)`
    };
  }

  if (!catchment || catchment.all_stale || catchment.active_station_count === 0) {
    const primaryText = `🌧️ ${label}: — (24h)`;
    const subText = `Awaiting live gauge sync (0/${stationCount})`;
    return {
      hasLive: false,
      primaryText,
      subText,
      ariaLabel: `${fullLabel} (${river}) upland rainfall origin: awaiting live gauge sync. Click to inspect headwater river gauge.`,
      tooltip: `${fullLabel} (${river})\n0 of ${stationCount} TBR gauges currently live (stale or empty).`
    };
  }

  const mean24 = (typeof catchment.mean_24h_mm === 'number' && Number.isFinite(catchment.mean_24h_mm))
    ? catchment.mean_24h_mm
    : 0;
  const mean1 = (typeof catchment.mean_1h_mm === 'number' && Number.isFinite(catchment.mean_1h_mm))
    ? catchment.mean_1h_mm
    : 0;
  const mean6 = (typeof catchment.mean_6h_mm === 'number' && Number.isFinite(catchment.mean_6h_mm))
    ? catchment.mean_6h_mm
    : 0;
  const primaryText = `🌧️ ${label}: ${mean24.toFixed(1)} mm (24h)`;
  const rateLabel = catchment.rate_label || 'Dry (0.0 mm/h)';
  const subText = `${rateLabel} • ${catchment.active_station_count}/${stationCount} live`;
  const peakNote = catchment.peak_station
    ? `\nPeak 24h: ${Number(catchment.peak_24h_mm ?? 0).toFixed(1)} mm at ${catchment.peak_station}`
    : '';

  return {
    hasLive: true,
    primaryText,
    subText,
    ariaLabel: `${fullLabel} (${river}) upland rainfall: ${mean24.toFixed(1)} mm in 24 hours, ${rateLabel}. Click to inspect headwater river gauge.`,
    tooltip: `${fullLabel} (${river})\nMeans — 1h: ${mean1.toFixed(1)} mm | 6h: ${mean6.toFixed(1)} mm | 24h: ${mean24.toFixed(1)} mm${peakNote}\nEA 15-min TBR (OGL v3.0)`
  };
}

function renderUplandRainfallLayer(uplandOrigins) {
  if (!Array.isArray(uplandOrigins) || uplandOrigins.length === 0) return '';
  let layerHTML = '<g class="upland-rainfall-layer">';

  for (const origin of uplandOrigins) {
    const anchor = origin?.svg_anchor;
    if (!anchor) continue;
    const dimmed = !isUplandOriginMatchingFilter(origin);
    const model = buildUplandRainfallBadgeModel(origin, rainfallData);
    const { x, y, w, h, connector_from: cFrom, connector_to: cTo } = anchor;

    if (cFrom && cTo) {
      layerHTML += `
        <path d="M ${cFrom.x} ${cFrom.y} L ${cTo.x} ${cTo.y}"
              class="upland-rainfall-connector ${dimmed ? 'dimmed' : ''}"
              stroke="rgba(99, 102, 241, 0.45)"
              stroke-width="1.5"
              stroke-dasharray="3, 3"
              fill="none"
              marker-end="url(#arrow-rainfall)"
              aria-hidden="true"
              pointer-events="none" />
      `;
    }

    const hitY = Math.min(y, y - (44 - h) / 2);
    const hitH = Math.max(44, h + 6);

    // Optional slim 3.5px segmented Met Office 1 km radar coverage bar inside upland pill (Issue #76)
    let radarBarSvg = '';
    const radarZone = (rainfallData?.radar && !rainfallData.radar.is_stale)
      ? rainfallData.radar.catchments?.[origin.id]
      : null;
    if (radarZone && radarZone.tier_pcts) {
      const barX = x + 10;
      const barY = y + h - 5.5;
      const barW = Math.max(20, w - 20);
      const segs = [
        { tier: 4, pct: radarZone.tier_pcts.torrential || 0 },
        { tier: 3, pct: radarZone.tier_pcts.heavy || 0 },
        { tier: 2, pct: radarZone.tier_pcts.moderate || 0 },
        { tier: 1, pct: radarZone.tier_pcts.light || 0 },
        { tier: 0, pct: radarZone.tier_pcts.dry || 0 }
      ];
      let curX = barX;
      radarBarSvg += `<g class="upland-radar-strip" aria-hidden="true" pointer-events="none">`;
      for (const seg of segs) {
        if (seg.pct <= 0) continue;
        const segW = Number(((seg.pct / 100) * barW).toFixed(1));
        if (segW <= 0) continue;
        radarBarSvg += `<rect x="${curX.toFixed(1)}" y="${barY.toFixed(1)}" width="${segW}" height="3.5" fill="${RADAR_RATE_PALETTE[seg.tier].hex}" />`;
        curX += segW;
      }
      radarBarSvg += '</g>';
    }

    layerHTML += `
      <g class="upland-rainfall-badge ${dimmed ? 'dimmed' : ''}"
         data-origin-id="${escapeAttr(origin.id)}"
         data-target-node="${escapeAttr(origin.entry_node_id)}"
         tabindex="0"
         role="button"
         aria-label="${escapeAttr(model.ariaLabel)}">
        <title>${escapeHTML(model.tooltip)}</title>
        <rect x="${x - 4}" y="${hitY}" width="${w + 8}" height="${hitH}" fill="transparent" pointer-events="all" />
        <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10"
              class="upland-badge-rect"
              fill="rgba(30, 27, 75, 0.7)"
              stroke="rgba(99, 102, 241, 0.4)"
              stroke-width="1.4" />
        <text x="${x + w / 2}" y="${y + 15}"
              text-anchor="middle"
              fill="#f8fafc"
              font-size="9.5"
              font-weight="700"
              letter-spacing="0.01em"
              pointer-events="none">${escapeHTML(model.primaryText)}</text>
        <text x="${x + w / 2}" y="${y + 29}"
              text-anchor="middle"
              fill="#c7d2fe"
              font-size="7.8"
              font-weight="500"
              pointer-events="none">${escapeHTML(model.subText)}</text>
        ${radarBarSvg}
      </g>
    `;
  }

  layerHTML += '</g>';
  return layerHTML;
}

/**
 * Resolves the primary correlated upland tipping-bucket raingauge (TBR) for a river station node.
 *
 * @param {string} nodeId
 * @param {object|null|undefined} rainfallPayload
 * @param {Record<string, object>} [registry=RAINGAUGE_REGISTRY]
 * @returns {{ station: object, peerCount: number, peers: Array<object> }|null}
 */
export function resolveCorrelatedUplandTbr(nodeId, rainfallPayload, registry = RAINGAUGE_REGISTRY) {
  if (!nodeId) return null;
  const sourceStations = Array.isArray(rainfallPayload?.stations) && rainfallPayload.stations.length > 0
    ? rainfallPayload.stations
    : Object.values(registry || {});

  const candidates = sourceStations.filter(
    st => st && st.correlated_river_station_id === nodeId && st.pillar === 'upland'
  );
  if (candidates.length === 0) return null;

  const sorted = [...candidates].sort((a, b) => {
    const aLive = !a.is_stale && (a.valid_reading_count ?? 0) > 0 ? 1 : 0;
    const bLive = !b.is_stale && (b.valid_reading_count ?? 0) > 0 ? 1 : 0;
    if (aLive !== bLive) return bLive - aLive;
    const a24 = typeof a.last_24h_mm === 'number' ? a.last_24h_mm : 0;
    const b24 = typeof b.last_24h_mm === 'number' ? b.last_24h_mm : 0;
    if (a24 !== b24) return b24 - a24;
    return 0;
  });

  return {
    station: sorted[0],
    peerCount: sorted.length - 1,
    peers: sorted.slice(1)
  };
}

function getHyetographBarColor(rainfallMm) {
  if (typeof rainfallMm !== 'number' || !Number.isFinite(rainfallMm) || rainfallMm <= 0) {
    return PRECIPITATION_PALETTE.DRY.hex;
  }
  return classifyRainfallIntensity(rainfallMm * 4).color_hex;
}

/**
 * Renders an interactive discrete-bar TBR hyetograph SVG (with cumulative mass curve)
 * using the orthogonal indigo/violet PRECIPITATION_PALETTE.
 *
 * @param {object|null|undefined} tbrStation
 * @returns {string}
 */
export function renderInspectorHyetograph(tbrStation) {
  const series = Array.isArray(tbrStation?.series_15min) ? tbrStation.series_15min : [];
  if (series.length === 0) {
    const msg = tbrStation?.is_stale
      ? 'Awaiting live 15-min TBR readings (stale or empty)'
      : 'No 24h precipitation tips recorded';
    return `<div style="padding:0.75rem; text-align:center; color:#c7d2fe; font-size:0.76rem;">${escapeHTML(msg)}</div>`;
  }

  const width = 300;
  const height = 88;
  const marginTop = 10;
  const marginBottom = 14;
  const marginLeft = 6;
  const marginRight = 44;
  const drawWidth = width - marginLeft - marginRight;
  const drawHeight = height - marginTop - marginBottom;

  const safeMm = (pt) => (pt && typeof pt.rainfall_mm === 'number' && Number.isFinite(pt.rainfall_mm) && pt.rainfall_mm > 0 ? pt.rainfall_mm : 0);
  const safeCum = (pt) => (pt && typeof pt.cumulative_mm === 'number' && Number.isFinite(pt.cumulative_mm) && pt.cumulative_mm >= 0 ? pt.cumulative_mm : 0);

  const maxIntervalMm = series.reduce((m, pt) => Math.max(m, safeMm(pt)), 0.4);
  const maxCumMm = series.reduce((m, pt) => Math.max(m, safeCum(pt)), 0.4);
  const count = series.length;
  const stepW = drawWidth / Math.max(1, count);
  const barW = Math.max(1.5, stepW - 0.6);

  let barsHTML = '';
  const cumPts = [];
  const compactSeries = [];

  for (let i = 0; i < count; i++) {
    const pt = series[i];
    const mm = safeMm(pt);
    const cum = safeCum(pt);
    const barX = marginLeft + i * stepW;
    const barH = mm > 0 ? Math.max(2, (mm / maxIntervalMm) * drawHeight) : 1;
    const barY = height - marginBottom - barH;
    const fill = getHyetographBarColor(mm);

    barsHTML += `<rect x="${barX.toFixed(1)}" y="${barY.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" fill="${fill}" rx="0.6" />`;

    const centerX = barX + barW / 2;
    const cumY = height - marginBottom - ((cum / maxCumMm) * drawHeight);
    cumPts.push(`${centerX.toFixed(1)},${cumY.toFixed(1)}`);
    compactSeries.push({
      t: pt?.timestamp || '',
      mm: Number(mm.toFixed(2)),
      cum: Number(cum.toFixed(2))
    });
  }

  const serialized = escapeAttr(JSON.stringify(compactSeries));
  const stationLabel = escapeAttr(tbrStation.ea_label || tbrStation.name || tbrStation.id || 'Upland TBR');

  return `
    <div class="hyetograph-wrapper"
         tabindex="0"
         role="region"
         aria-label="${stationLabel} 24h hyetograph. Use Left and Right Arrow keys to inspect 15-minute rainfall intervals.">
      <svg class="inspector-hyetograph-svg"
           viewBox="0 0 ${width} ${height}"
           preserveAspectRatio="none"
           data-series="${serialized}"
           data-max-mm="${maxIntervalMm}">
        <line x1="${marginLeft}" y1="${marginTop}" x2="${width - marginRight}" y2="${marginTop}" stroke="rgba(129, 140, 248, 0.25)" stroke-dasharray="3 3" />
        <line x1="${marginLeft}" y1="${height - marginBottom}" x2="${width - marginRight}" y2="${height - marginBottom}" stroke="rgba(129, 140, 248, 0.35)" />
        ${barsHTML}
        <polyline fill="none" stroke="${PRECIPITATION_PALETTE.CUMULATIVE_LINE.hex}" stroke-width="1.4" stroke-opacity="0.75" points="${cumPts.join(' ')}" />
        <text x="${width - marginRight + 4}" y="${marginTop + 4}" fill="#c7d2fe" font-size="8" font-family="monospace">${maxIntervalMm.toFixed(1)}mm</text>
        <text x="${width - marginRight + 4}" y="${height - marginBottom}" fill="#94a3b8" font-size="8" font-family="monospace">0.0mm</text>
        <line class="hyetograph-crosshair" x1="${marginLeft}" y1="${marginTop}" x2="${marginLeft}" y2="${height - marginBottom}" />
        <circle class="hyetograph-dot-highlight" cx="0" cy="0" r="3.5" />
        <rect class="hyetograph-touch-overlay" x="${marginLeft}" y="0" width="${drawWidth}" height="${height}" fill="transparent" style="touch-action:none; cursor:crosshair;" />
      </svg>
      <div class="hyetograph-tooltip"></div>
    </div>
  `;
}

function formatHyetographTime(isoStr) {
  if (!isoStr) return 'Unknown';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return String(isoStr);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const mon = d.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' });
  return `${day} ${mon} ${hh}:${mm} UTC`;
}

/**
 * Binds pointer, touch, and keyboard scrubbing on an inspector hyetograph wrapper.
 *
 * @param {HTMLElement} container
 * @param {object} [options={}]
 */
export function bindInspectorHyetographEvents(container, options = {}) {
  const wrapper = container?.querySelector?.('.hyetograph-wrapper');
  const svg = wrapper?.querySelector?.('svg.inspector-hyetograph-svg');
  const overlay = wrapper?.querySelector?.('.hyetograph-touch-overlay');
  if (!wrapper || !svg || !overlay) return;

  let series = [];
  try {
    series = JSON.parse(svg.dataset.series || '[]');
  } catch (_) {
    series = [];
  }
  if (!Array.isArray(series) || series.length === 0) return;

  const maxMm = parseFloat(svg.dataset.maxMm || '1') || 1;
  const width = 300;
  const height = 88;
  const marginTop = 10;
  const marginBottom = 14;
  const marginLeft = 6;
  const marginRight = 44;
  const drawWidth = width - marginLeft - marginRight;
  const drawHeight = height - marginTop - marginBottom;

  const crosshair = svg.querySelector('.hyetograph-crosshair');
  const dot = svg.querySelector('.hyetograph-dot-highlight');
  const tooltip = wrapper.querySelector('.hyetograph-tooltip');
  let activeIdx = null;
  let clearTimer = null;

  const setActive = (idx) => {
    if (clearTimer) {
      clearTimeout(clearTimer);
      clearTimer = null;
    }
    if (idx === null || idx < 0 || idx >= series.length) {
      activeIdx = null;
      wrapper.classList.remove('crosshair-active');
      if (options.refreshController) options.refreshController.setScrubbing(false);
      return;
    }
    activeIdx = idx;
    wrapper.classList.add('crosshair-active');
    if (options.refreshController) options.refreshController.setScrubbing(true);

    const pt = series[idx];
    const ptMm = pt && typeof pt.mm === 'number' && Number.isFinite(pt.mm) && pt.mm > 0 ? pt.mm : 0;
    const ptCum = pt && typeof pt.cum === 'number' && Number.isFinite(pt.cum) && pt.cum >= 0 ? pt.cum : 0;
    const stepW = drawWidth / Math.max(1, series.length);
    const targetX = marginLeft + idx * stepW + stepW / 2;
    const barH = ptMm > 0 ? Math.max(2, (ptMm / maxMm) * drawHeight) : 0;
    const targetY = height - marginBottom - barH;

    if (crosshair) {
      crosshair.setAttribute('x1', targetX.toFixed(1));
      crosshair.setAttribute('x2', targetX.toFixed(1));
    }
    if (dot) {
      dot.setAttribute('cx', targetX.toFixed(1));
      dot.setAttribute('cy', targetY.toFixed(1));
    }
    if (tooltip) {
      tooltip.innerText = `${formatHyetographTime(pt?.t)} • ${ptMm.toFixed(1)}mm (Sum ${ptCum.toFixed(1)}mm)`;
      const rawPct = (targetX / width) * 100;
      const wrapperW = wrapper.clientWidth || 0;
      const tipW = tooltip.offsetWidth || 0;
      if (wrapperW > 0 && tipW > 0) {
        const centerPx = (targetX / width) * wrapperW;
        const maxLeft = Math.max(0, wrapperW - tipW);
        const clampedPx = Math.max(0, Math.min(maxLeft, centerPx - tipW / 2));
        tooltip.style.left = `${clampedPx.toFixed(1)}px`;
        tooltip.style.right = 'auto';
        tooltip.style.transform = 'none';
      } else if (rawPct <= 25) {
        tooltip.style.left = '0';
        tooltip.style.right = 'auto';
        tooltip.style.transform = 'none';
      } else if (rawPct >= 75) {
        tooltip.style.left = 'auto';
        tooltip.style.right = '0';
        tooltip.style.transform = 'none';
      } else {
        tooltip.style.left = `${rawPct.toFixed(1)}%`;
        tooltip.style.right = 'auto';
        tooltip.style.transform = 'translateX(-50%)';
      }
    }
  };

  const handlePointer = (e) => {
    const clientX = e.touches?.[0]?.clientX ?? e.clientX;
    if (typeof clientX !== 'number') return;
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    const relX = ((clientX - rect.left) / rect.width) * width;
    const ratio = Math.max(0, Math.min(1, (relX - marginLeft) / drawWidth));
    const idx = Math.min(series.length - 1, Math.max(0, Math.floor(ratio * series.length)));
    setActive(idx);
  };

  overlay.addEventListener('pointermove', handlePointer);
  overlay.addEventListener('touchmove', handlePointer, { passive: true });
  overlay.addEventListener('pointerleave', () => {
    clearTimer = setTimeout(() => setActive(null), 1200);
  });
  wrapper.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setActive(activeIdx === null ? series.length - 1 : Math.max(0, activeIdx - 1));
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      setActive(activeIdx === null ? 0 : Math.min(series.length - 1, activeIdx + 1));
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActive(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setActive(series.length - 1);
    } else if (e.key === 'Escape') {
      setActive(null);
    }
  });
}


// Auto-boot if in browser context
if (typeof window !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      initTopology();
    });
  } else {
    initTopology();
  }
}

