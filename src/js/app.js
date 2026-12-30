import { aggregateGlobalStatus, evaluatePumpStatus, evaluateAthelneySpillway, getSeasonalRegime, getActiveCrestHeight, getActiveCatchmentId, loadCatchmentConfig, evaluateHuishEpiscopi, STATION_REGISTRY, ASSET_DEFINITIONS, PATCH_PROFILES, RAINFALL_CATCHMENT_ZONES, RAINFALL_ZONE_DISPLAY_ORDER, TOPOLOGY_NETWORK_CONFIG, COASTAL_GAUGE_BOUNDS, GAUGE_DATUMS, EA_FLOOD_AREA_CATALOG, getEAFloodAreaMonitoringMeta, computeStageRates, computeTrajectoryMetrics, evaluateHuishCutoffMargin, evaluateMonksClyseHeadroom, evaluateRoadNetwork, evaluateStationFreshness, getValidStageOrFallback, CANONICAL_PUMP_THRESHOLDS, classifyApi30Regime, evaluateWaveLag, DEFAULT_TELEMETRY_OPS_STALE_MINUTES, RAINGAUGE_REGISTRY } from './hydro_engine.js';
import { initJargonPopovers, renderJargonTerm } from './jargon_popover.js';
import { setCameraEventsCatalog, openVisualEvidence, initCameraGuideTriggers } from './camera_guide.js';
import { openCameraTimeMachine, resolveTimeMachineCameraIds } from './modules/camera_modal.js';
import { createRefreshController } from './modules/refresh_controller.js';
import { setupOfflineBanner as setupResilienceBanner } from './modules/network_resilience.js';
import {
  escapeAttr,
  escapeHTML,
  formatSpanUnit,
  formatHeadDelta,
  applyFreshnessPill
} from './modules/dom_utils.js';
export { escapeAttr, escapeHTML, formatSpanUnit, formatHeadDelta };
import { renderCorridorRow } from './roads.js';
import { renderMicroSparkline, renderSingleSparkline as renderSingleSparklineCore, renderDualSparkline as renderDualSparklineCore, bindSparklineEvents as bindSparklineEventsCore } from './sparkline.js';
import { getStaffGaugeCameraForStation } from './staff_gauge_cameras.js';
import { loadFrame, getStaffGaugePanelCopy, getStaffGaugePanelMode, createStaffGaugeSourceCaption } from './modules/staff_gauge_panel.js';
import { updateEAWarningSummaryBanner, buildCardEAWarningStripHtml, initEAWarningsDialog, loadUpstreamContextIntoDetails } from './modules/ea_warnings_panel.js';
import { mountTideWatchStrip, renderTideOutlookPanel } from './modules/tide_outlook_ui.js';
import {
  getRainfallBadgeMeta,
  formatOverviewForecastCue,
  mountMetOfficeWarnings
} from './modules/met_office_ui.js';
export { getRainfallBadgeMeta };
import { formatPlainEnglishTransition, classifyVisualEvidenceFreshness } from './modules/state_labels.js';
import { buildHistoryQueryUrl, downsampleReadingsMinMax } from './time_window.js';
import { initTimeRangeControls } from './modules/custom_range_picker.js';
import { renderCatchmentDashboardCards, FALLBACK_SOMERSET_DASHBOARD_CARDS } from './modules/dashboard_cards.js';
import { formatWaveWindowUK, formatWaveBaseflowLabel, formatWaveReachLabel, formatWaveEtaText, renderWaveBadgesHtml } from './modules/wave_transit_format.js';

export function renderHeroSpillwayBanner(opts) {
  const isAlert = opts.isAlert || opts.isOvertopping;
  const alertClass = isAlert ? ' hero-spillway-alert' : '';
  
  let pct = 0;
  if (typeof opts.currentLevel === 'number' && typeof opts.minLevel === 'number' && typeof opts.maxLevel === 'number' && opts.maxLevel > opts.minLevel) {
    pct = Math.max(0, Math.min(100, ((opts.currentLevel - opts.minLevel) / (opts.maxLevel - opts.minLevel)) * 100));
  }
  
  const fillClass = isAlert ? ' hero-stage-fill fill-alert' : ' hero-stage-fill';

  let badgeClass = opts.statusBadge?.badgeClass || '';
  let badgeSymbol = opts.statusBadge?.symbol || '';
  let badgeLabel = opts.statusBadge?.label || '';

  if (opts.staleInfo && opts.staleInfo.isStale) {
    if (badgeClass === 'badge-secure' || badgeClass === 'badge-passable') {
      badgeClass = opts.staleInfo.badgeClass || 'badge-stale';
      badgeSymbol = opts.staleInfo.isOffline ? '⚠️' : '🕒';
    }
  }

  const badgeHtml = opts.statusBadge ? `
    <div class="status-badge ${badgeClass}" aria-live="polite">
      <span aria-hidden="true">${badgeSymbol}</span>
      <span class="sr-only">Status: </span>
      <span>${badgeLabel}</span>
    </div>
  ` : '';

  const staleBannerHtml = (opts.staleInfo && opts.staleInfo.isStale && opts.staleInfo.badgeText) ? `
    <div class="sensor-offline-banner" role="alert" aria-live="polite">
      <span>${escapeHTML(opts.staleInfo.badgeText)}</span>
    </div>
  ` : '';

  const trackHtml = (opts.minLevel !== undefined && opts.maxLevel !== undefined) ? `
    <div class="hero-stage-track-box">
      <div class="hero-stage-track-labels">
        <span>${escapeHTML(opts.minLabel || '')}</span>
        <span>${escapeHTML(opts.maxLabel || '')}</span>
      </div>
      <div class="hero-stage-track" role="progressbar" aria-valuenow="${pct.toFixed(0)}" aria-valuemin="0" aria-valuemax="100" aria-label="${escapeAttr(opts.title || 'Stage')} Progress">
        <div class="${fillClass}" style="width: ${pct.toFixed(1)}%;"></div>
      </div>
    </div>
  ` : '';

  const statsHtml = Array.isArray(opts.stats) ? opts.stats.map(s => `
    <div class="hero-stat-item">
      <span class="hero-stat-label">${escapeHTML(s.label)}</span>
      <span class="hero-stat-val">${s.htmlValue || escapeHTML(s.value || '')}</span>
    </div>
  `).join('') : '';

  const camBtnHtml = opts.camLink ? `
    <a href="${escapeAttr(opts.camLink.url)}" target="_blank" rel="noopener noreferrer" class="cctv-badge-btn hero-cam-btn" title="${escapeAttr(opts.camLink.title || 'View Camera')}" aria-label="${escapeAttr(opts.camLink.ariaLabel || 'View Camera')}">📷 LIVE CAM ↗</a>
  ` : '';

  const statsRowHtml = (statsHtml || camBtnHtml) ? `
      <div class="hero-banner-stats-row">
        ${statsHtml}
        ${camBtnHtml}
      </div>` : '';

  return `
    <section class="hero-spillway-banner${alertClass}" aria-label="${escapeAttr(opts.title || 'Hero Banner')} Top Hero Banner">
      <div class="hero-banner-header">
        <div class="hero-banner-title-group">
          <span class="hero-asset-icon" aria-hidden="true">${opts.icon || '🌊'}</span>
          <h3 class="hero-asset-title">${escapeHTML(opts.title)}</h3>
        </div>
        ${badgeHtml}
      </div>
      ${staleBannerHtml}

      <div class="hero-banner-main-metric">
        <div>
          <span class="hero-metric-value">${escapeHTML(opts.mainMetricValue)}</span>
          <span class="hero-metric-unit">${opts.mainMetricUnitHtml || escapeHTML(opts.mainMetricUnit || '')}</span>
        </div>
        ${opts.clearanceText ? `<span class="hero-clearance-pill">${opts.clearanceText}</span>` : ''}
      </div>

      ${trackHtml}
      ${statsRowHtml}
    </section>
  `;
}


let hydroConfig = null;
let activeCatchmentId = 'somerset';
let latestRainfallData = null;
let latestWeatherWarningsData = null;
let latestForecastData = null;
let latestTidalIntelligence = null;
let latestWaveLag = null;

// Fetch live readings from the Environment Agency REST API
// Fetch 96 readings = 24 hours of 15-minute telemetry backfill
async function fetchEAReadings(measureId) {
  const url = `https://environment.data.gov.uk/flood-monitoring/id/measures/${measureId}/readings?_sorted&_limit=96`;
  try {
    const res = await fetch(url);
    const data = await res.json();
    if (data.items && data.items.length > 0) {
      return data.items;
    }
  } catch (err) {
    console.warn(`Failed to fetch live readings for measure ${measureId}:`, err);
  }
  return null;
}

let currentActiveRange = '24h';
let currentCustomRange = null;
let timeRangeController = null;
let latestStationFlatlineHours = {};

export async function setupCatchmentNav(currentCatchmentId) {
  const navContainer = document.querySelector('.nav-links');
  if (!navContainer) return;

  const pathname = window.location.pathname;
  const isDashboard = pathname.endsWith('index.html') || pathname === '/' || pathname.endsWith('/somerset') || pathname.endsWith('/somerset/');
  const isRoads = pathname.endsWith('roads.html');
  const isTopology = pathname.endsWith('topology.html');
  const isRainfall = pathname.endsWith('rainfall.html');
  const isMethodology = pathname.endsWith('methodology.html');

  // If server-side partial injection already rendered nav links, safely update active state in place without re-creating DOM
  const existingLinks = navContainer.querySelectorAll('a.nav-btn');
  if (existingLinks.length > 0) {
    existingLinks.forEach(link => {
      const href = link.getAttribute('href');
      let isActive = false;
      if (href === 'index.html' && isDashboard) isActive = true;
      else if (href === 'roads.html' && isRoads) isActive = true;
      else if (href === 'topology.html' && isTopology) isActive = true;
      else if (href === 'rainfall.html' && isRainfall) isActive = true;
      else if (href === 'methodology.html' && isMethodology) isActive = true;

      if (isActive) {
        link.classList.add('active');
        link.setAttribute('aria-current', 'page');
      } else if (!link.classList.contains('nav-btn-kofi')) {
        link.classList.remove('active');
        link.removeAttribute('aria-current');
      }
    });
  }
}

export { getValidStageOrFallback };

let isUserInspecting = false;
let isRefreshing = false;
let currentHoverRatio = null;
let lastHandledHash = null;

export const refreshController = createRefreshController({
  intervalMs: 60000,
  countdownPillId: 'countdown-pill',
  refreshBtnId: 'btn-refresh-now',
  onRefresh: async () => { await refreshLiveDashboard(); },
  isUserInspectingFn: () => isUserInspecting || currentHoverRatio !== null
});

export function updateCountdownDisplay() {
  refreshController.updateDisplay();
}

export function startAutoRefresh(intervalMs = 60000) {
  refreshController.start(intervalMs);
}

export function stopAutoRefresh() {
  refreshController.stop();
}

export async function triggerManualRefresh() {
  await refreshController.triggerManualRefresh();
}

export function getAutoRefreshState() {
  return refreshController.getState();
}

function setupManualRefreshListener() {
  // refresh_controller handles click binding automatically
}

const MY_PATCH_STORAGE_KEY = 'sft_my_patch';
let activePatchId = 'all';
let latestEventsPayload = null;
let latestTelemetryStale = false;
let latestSystemTimestamps = null;
let latestDbData = null;
let latestRoadData = null;
let copyStatusResetTimer = null;

export function normalizePatchId(rawId) {
  if (typeof rawId !== 'string') return 'all';
  const trimmed = rawId.trim();
  if (!trimmed || trimmed === 'all') return 'all';
  return Object.hasOwn(PATCH_PROFILES, trimmed) ? trimmed : 'all';
}

export function getActivePatchId() {
  return activePatchId;
}

export function applyPatchFilterToCards(containerEl = (typeof document !== 'undefined' ? document.getElementById('cards-container') : null)) {
  if (!containerEl || typeof containerEl.querySelectorAll !== 'function') return;
  const profile = activePatchId !== 'all' && Object.hasOwn(PATCH_PROFILES, activePatchId)
    ? PATCH_PROFILES[activePatchId]
    : null;
  const allowedCards = profile ? new Set(profile.dashboard_card_ids || []) : null;
  containerEl.querySelectorAll('.moor-card[id^="card-"]').forEach((cardEl) => {
    if (!cardEl || !cardEl.id || cardEl.id === 'card-road-network') return;
    const hideCard = Boolean(allowedCards && !allowedCards.has(cardEl.id));
    cardEl.classList?.toggle('is-patch-hidden', hideCard);
  });
}

function syncMyPatchUiState() {
  if (typeof document === 'undefined') return;
  const selectEl = document.getElementById('my-patch-select');
  const resetBtn = document.getElementById('btn-reset-patch');
  const summaryEl = document.getElementById('my-patch-scope-summary');
  const copyBtn = document.getElementById('btn-copy-update');
  const profile = activePatchId !== 'all' && Object.hasOwn(PATCH_PROFILES, activePatchId)
    ? PATCH_PROFILES[activePatchId]
    : null;

  if (selectEl) {
    selectEl.value = profile ? profile.id : 'all';
    selectEl.classList?.toggle('is-filtered', Boolean(profile));
  }
  if (resetBtn) {
    resetBtn.classList?.toggle('hidden', !profile);
  }
  if (summaryEl) {
    if (activeCatchmentId !== 'somerset') {
      summaryEl.textContent = hydroConfig?.description || `${hydroConfig?.name || activeCatchmentId} telemetry`;
    } else {
      summaryEl.textContent = profile
        ? `Showing ${profile.label} cards, events & 24h update`
        : 'Filters overview cards, events & 24h update';
    }
  }
  if (copyBtn && !copyBtn.classList?.contains('is-copied')) {
    copyBtn.textContent = latestTelemetryStale
      ? '📋 Copy Update (With Stale Note)'
      : '📋 Copy Update (24h)';
  }
}

export function setActivePatchId(rawPatchId, { persist = true, updateUrl = true } = {}) {
  const prevPatchId = activePatchId;
  activePatchId = normalizePatchId(rawPatchId);
  if (activePatchId !== prevPatchId && typeof document !== 'undefined') {
    const copyStatusEl = document.getElementById('copy-update-status');
    if (copyStatusEl) copyStatusEl.textContent = '';
    const copyBtn = document.getElementById('btn-copy-update');
    copyBtn?.classList?.remove('is-copied');
  }
  if (persist && typeof window !== 'undefined' && window.localStorage) {
    try {
      if (activePatchId === 'all') {
        window.localStorage.removeItem(MY_PATCH_STORAGE_KEY);
      } else {
        window.localStorage.setItem(MY_PATCH_STORAGE_KEY, activePatchId);
      }
    } catch {}
  }
  if (updateUrl && typeof window !== 'undefined' && window.history?.replaceState && window.location) {
    try {
      const url = new URL(window.location.href);
      if (activePatchId === 'all') url.searchParams.delete('patch');
      else url.searchParams.set('patch', activePatchId);
      window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
    } catch {}
  }
  syncMyPatchUiState();
  applyPatchFilterToCards();
  return activePatchId;
}

function buildFallbackPatchUpdateText() {
  const profile = activePatchId !== 'all' && Object.hasOwn(PATCH_PROFILES, activePatchId)
    ? PATCH_PROFILES[activePatchId]
    : null;
  const label = profile ? profile.label : 'All Somerset';
  const nowIso = new Date().toISOString();
  const latestEa = latestSystemTimestamps?.latest_ea_reading_at || null;
  const ageMin = latestEa ? Math.max(0, Math.round((Date.now() - Date.parse(latestEa)) / 60000)) : null;
  const ageStr = ageMin === null ? 'age unknown' : (ageMin < 60 ? `${ageMin}m ago` : `${(ageMin / 60).toFixed(1)}h ago`);
  const staleLine = latestTelemetryStale
    ? `TELEMETRY NOTICE: EA telemetry lagging ${ageMin !== null ? (ageMin / 60).toFixed(1) : '>2.0'}h; check official GOV.UK Flood Service.\n\n`
    : '';
  const patchWarnings = profile
    ? latestActiveEAWarnings.filter(w => profile.ea_target_areas.includes(w?.target_area_notation))
    : latestActiveEAWarnings;
  const warnSummary = patchWarnings.length > 0
    ? patchWarnings.map(w => `${w.area_name || w.target_area_notation} [${w.target_area_notation}]`).join('; ')
    : 'None active';
  const corridors = Array.isArray(latestRoadData?.corridors_list) ? latestRoadData.corridors_list : [];
  const scopedRoads = profile
    ? corridors.filter(r => profile.asset_ids.includes(r.asset_id))
    : corridors;
  const affectedRoads = scopedRoads.filter(r => r.status === 'IMPASSABLE' || r.status === 'ENCROACHING');
  const roadSummary = affectedRoads.length > 0
    ? affectedRoads.map(r => `${r.name} ${r.status}`).join('; ')
    : `All ${scopedRoads.length || 8} monitored routes passable (stage vs road levels)`;
  const moreUrl = profile
    ? `https://floodtelemetry.uk/?patch=${encodeURIComponent(profile.id)}`
    : 'https://floodtelemetry.uk/';
  return [
    `${staleLine}Somerset Flood Update — ${label}`,
    `Generated: ${formatEventUtcTimestamp(nowIso) || nowIso} (Latest EA reading: ${latestEa ? (formatEventUtcTimestamp(latestEa) || latestEa) : 'N/A'}, ${ageStr})`,
    `• EA Warnings: ${warnSummary}`,
    `• Roads: ${roadSummary}`,
    'Note: Stage-inferred statuses & third-party telemetry; informational only — no legal responsibility or duty of care is assumed. Not a flood forecast, weather warning, or official road closure. Never drive through floodwater.',
    'Official info: check-for-flooding.service.gov.uk | Floodline 0345 988 1188 | Road closures: travelsomerset.co.uk',
    'Attribution: Contains Environment Agency data © Crown copyright and database right 2026 (Open Government Licence v3.0).',
    `More: ${moreUrl}`
  ].join('\n');
}

async function copyTextToClipboard(text) {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    await navigator.clipboard.writeText(text);
    return;
  }
  if (typeof document !== 'undefined' && document.body && typeof document.execCommand === 'function') {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    if (!ok) throw new Error('Clipboard copy unavailable');
    return;
  }
  throw new Error('Clipboard API unavailable');
}

async function handleCopyUpdateClick() {
  if (typeof document === 'undefined') return;
  const copyBtn = document.getElementById('btn-copy-update');
  const statusEl = document.getElementById('copy-update-status');
  const isNonSomerset = activeCatchmentId && activeCatchmentId !== 'somerset';
  const profile = !isNonSomerset && activePatchId !== 'all' && Object.hasOwn(PATCH_PROFILES, activePatchId)
    ? PATCH_PROFILES[activePatchId]
    : null;
  const label = profile
    ? profile.label
    : (isNonSomerset ? (hydroConfig?.name || activeCatchmentId) : 'All Somerset');

  let updateText = '';
  try {
    const qs = new URLSearchParams({ format: 'update', window: '24h' });
    if (profile) qs.set('patch', profile.id);
    else if (isNonSomerset) qs.set('catchment', activeCatchmentId);
    const res = await fetch(`/api/summary.md?${qs.toString()}`);
    if (res.ok) {
      const candidate = await res.text();
      if (candidate.startsWith('Somerset Flood Update') || candidate.startsWith('River Brue') || candidate.startsWith('Somerset River Axe') || candidate.startsWith('TELEMETRY NOTICE:')) {
        updateText = candidate;
      }
    }
  } catch {}

  if (!updateText) {
    try {
      const mod = await import('./update_formatter.js').catch(() => null);
      if (mod && typeof mod.formatPatchUpdateText === 'function') {
        const roadCorridors = Array.isArray(latestRoadData?.corridors_list)
          ? latestRoadData.corridors_list
          : (Array.isArray(latestRoadData) ? latestRoadData : undefined);
        updateText = mod.formatPatchUpdateText({
          patchId: isNonSomerset ? 'all' : activePatchId,
          catchmentId: activeCatchmentId,
          measures: latestDbData?.measures,
          latestEaReadingAt: latestSystemTimestamps?.latest_ea_reading_at ?? latestDbData?.system_timestamps?.latest_ea_reading_at,
          eaWarnings: latestActiveEAWarnings,
          weatherWarnings: latestWeatherWarningsData?.warnings,
          forecast: isNonSomerset ? null : latestForecastData,
          roads: roadCorridors,
          rainfall: latestRainfallData,
          changedInWindow: latestEventsPayload?.changed_in_window,
          openedInWindow: latestEventsPayload?.opened_in_window,
          closedInWindow: latestEventsPayload?.closed_in_window,
          stillActiveCarryover: latestEventsPayload?.still_active_carryover,
          isTelemetryStale: latestTelemetryStale
        });
      }
    } catch {}
  }

  if (!updateText) {
    updateText = buildFallbackPatchUpdateText();
  }

  try {
    await copyTextToClipboard(updateText);
    if (copyBtn) {
      copyBtn.classList?.add('is-copied');
      copyBtn.textContent = '✓ Copied Update';
    }
    if (statusEl) {
      statusEl.textContent = `Copied 24h update for ${label}`;
    }
    if (copyStatusResetTimer) clearTimeout(copyStatusResetTimer);
    copyStatusResetTimer = setTimeout(() => {
      if (copyBtn) {
        copyBtn.classList?.remove('is-copied');
      }
      syncMyPatchUiState();
    }, 2500);
  } catch {
    if (statusEl) {
      statusEl.textContent = 'Copy failed — open /api/summary.md?format=update';
    }
  }
}

async function reloadTimelineSectionInPlace() {
  if (typeof document === 'undefined') return;
  const { timeline, payload } = await fetchUnifiedTimelineFromDB({
    window: activeTimelineWindow,
    minSeverity: activeTimelineFilter === 'context' ? 1 : 2,
    patch: activePatchId,
    limit: activeTimelineWindow === 'all' ? 100 : 50
  });
  const nextSection = renderEventsTimeline(timeline, payload);
  const existingSection = document.getElementById('events-timeline-section');
  if (existingSection && typeof existingSection.replaceWith === 'function') {
    existingSection.replaceWith(nextSection);
  }
}

export function initMyPatchControls() {
  if (typeof document === 'undefined') return;
  let initialPatch = 'all';
  if (typeof window !== 'undefined' && window.location) {
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.has('patch')) {
        initialPatch = normalizePatchId(params.get('patch'));
      } else if (window.localStorage) {
        initialPatch = normalizePatchId(window.localStorage.getItem(MY_PATCH_STORAGE_KEY));
      }
    } catch {}
  }
  setActivePatchId(initialPatch, { persist: true, updateUrl: initialPatch !== 'all' });

  const selectEl = document.getElementById('my-patch-select');
  if (selectEl && !selectEl.dataset.patchWired) {
    selectEl.dataset.patchWired = 'true';
    selectEl.addEventListener('change', async () => {
      setActivePatchId(selectEl.value);
      await reloadTimelineSectionInPlace();
    });
  }

  const resetBtn = document.getElementById('btn-reset-patch');
  if (resetBtn && !resetBtn.dataset.patchWired) {
    resetBtn.dataset.patchWired = 'true';
    resetBtn.addEventListener('click', async () => {
      setActivePatchId('all');
      await reloadTimelineSectionInPlace();
    });
  }

  const copyBtn = document.getElementById('btn-copy-update');
  if (copyBtn && !copyBtn.dataset.patchWired) {
    copyBtn.dataset.patchWired = 'true';
    copyBtn.addEventListener('click', () => {
      handleCopyUpdateClick();
    });
  }
}

function syncCatchmentUiState() {
  if (typeof document === 'undefined') return;
  const catchmentSelect = document.getElementById('catchment-select');
  if (catchmentSelect) {
    catchmentSelect.value = activeCatchmentId;
  }
  const isSomerset = activeCatchmentId === 'somerset';
  const patchSelect = document.getElementById('my-patch-select');
  const patchLabel = document.querySelector('label[for="my-patch-select"]');
  const patchSummary = document.getElementById('my-patch-scope-summary');
  const resetBtn = document.getElementById('btn-reset-patch');
  if (patchSelect) {
    patchSelect.classList?.toggle('hidden', !isSomerset);
    patchSelect.hidden = !isSomerset;
  }
  if (patchLabel) {
    patchLabel.classList?.toggle('hidden', !isSomerset);
    patchLabel.hidden = !isSomerset;
  }
  if (patchSummary && !isSomerset) {
    patchSummary.textContent = hydroConfig?.description || `${hydroConfig?.name || activeCatchmentId} telemetry`;
  }
  if (resetBtn && !isSomerset) {
    resetBtn.classList?.add('hidden');
  }
  const noticeEl = document.getElementById('catchment-coverage-notice');
  if (noticeEl) {
    const noticeText = typeof hydroConfig?.coverage_notice === 'string' ? hydroConfig.coverage_notice.trim() : '';
    if (noticeText) {
      noticeEl.innerHTML = `<span aria-hidden="true">ℹ️</span> <strong>Telemetry Coverage Notice:</strong> ${escapeHTML(noticeText)}`;
      noticeEl.classList?.remove('hidden');
      noticeEl.hidden = false;
    } else {
      noticeEl.innerHTML = '';
      noticeEl.classList?.add('hidden');
      noticeEl.hidden = true;
    }
  }
  if (hydroConfig && hydroConfig.name) {
    const h1Elem = document.querySelector('header h1') || document.querySelector('h1');
    if (h1Elem) {
      h1Elem.innerText = `${hydroConfig.name} Flood Status`;
    }
    const printH1 = document.querySelector('.print-situation-header h1');
    if (printH1) {
      printH1.innerText = `${hydroConfig.name} — Flood Telemetry Situation Report`;
    }
    document.title = `${hydroConfig.name} Flood & Infrastructure Status`;
  }
}

export async function initApp() {
  initJargonPopovers();
  initCameraGuideTriggers();
  initDashboardStaffGaugeTriggers(document.getElementById('cards-container'));
  initEAWarningsDialog(document.getElementById('cards-container'));
  initMyPatchControls();
  activeCatchmentId = getActiveCatchmentId();
  try {
    hydroConfig = await loadCatchmentConfig(activeCatchmentId);
  } catch (err) {
    console.warn(`Failed to load catchment config for ${activeCatchmentId}:`, err);
  }

  syncCatchmentUiState();

  const catchmentSelect = document.getElementById('catchment-select');
  if (catchmentSelect && !catchmentSelect.dataset.catchmentWired) {
    catchmentSelect.dataset.catchmentWired = 'true';
    catchmentSelect.addEventListener('change', async () => {
      activeCatchmentId = catchmentSelect.value || 'somerset';
      if (typeof window !== 'undefined' && window.history?.replaceState && window.location) {
        try {
          const url = new URL(window.location.href);
          if (activeCatchmentId === 'somerset') url.searchParams.delete('catchment');
          else url.searchParams.set('catchment', activeCatchmentId);
          window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
        } catch {}
      }
      try {
        hydroConfig = await loadCatchmentConfig(activeCatchmentId);
      } catch (err) {
        console.warn(`Failed to load catchment config for ${activeCatchmentId}:`, err);
      }
      syncCatchmentUiState();
      await refreshLiveDashboard();
    });
  }

  await setupCatchmentNav(activeCatchmentId);
  setupModalListeners();
  setupPeriodListeners();
  setupManualRefreshListener();
  setupOfflineBanner();
  await refreshLiveDashboard();
  startAutoRefresh(60000);
}

function setupModalListeners() {
  const toggleBtn = document.getElementById('sys-health-toggle');
  const closeBtn = document.getElementById('sys-health-close');
  const backdrop = document.getElementById('sys-health-backdrop');

  if (toggleBtn && backdrop) {
    toggleBtn.addEventListener('click', () => {
      backdrop.classList.add('open');
    });
  }

  if (closeBtn && backdrop) {
    closeBtn.addEventListener('click', () => {
      backdrop.classList.remove('open');
    });
  }

  if (backdrop) {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) {
        backdrop.classList.remove('open');
      }
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && backdrop && backdrop.classList.contains('open')) {
      backdrop.classList.remove('open');
      toggleBtn?.focus();
    }
  });
}

let lastSuccessfulSyncTime = null;

/**
 * Updates sticky network offline banner ("Network Disconnected" / "Connection Restored").
 * Wires window.addEventListener('offline', ...) and window.addEventListener('online', ...) via shared controller.
 */
export function setupOfflineBanner() {
  return setupResilienceBanner({
    bannerId: 'network-offline-banner',
    onOnline: async () => { await refreshLiveDashboard(); },
    getLastSyncTime: () => lastSuccessfulSyncTime,
    isScrubbingFn: () => isUserInspecting || currentHoverRatio !== null
  });
}

export function updateRoadStatusSummaryBanner(roadData) {
  if (typeof document === 'undefined') return;
  const banner = document.getElementById('road-status-summary-banner');
  if (!banner) return;

  const corridorsList = roadData?.corridors_list || [];
  const counts = roadData?.counts || {
    all: corridorsList.length,
    impassable: corridorsList.filter(c => c.status === 'IMPASSABLE').length,
    encroaching: corridorsList.filter(c => c.status === 'ENCROACHING').length,
    passable: corridorsList.filter(c => c.status === 'PASSABLE').length
  };

  const closedCorridors = corridorsList.filter(c => c.status === 'IMPASSABLE');
  const encroachingCorridors = corridorsList.filter(c => c.status === 'ENCROACHING');
  const affectedCount = closedCorridors.length + encroachingCorridors.length;

  const roadsHref = (activeCatchmentId && activeCatchmentId !== 'somerset')
    ? `roads.html?catchment=${encodeURIComponent(activeCatchmentId)}`
    : 'roads.html';

  if (affectedCount === 0) {
    banner.className = 'road-status-banner banner-passable';
    if (counts.all === 0) {
      banner.innerHTML = `
        <a href="${roadsHref}" class="road-banner-inner" id="road-banner-link">
          <span class="road-banner-text">🚗 <strong>Roads &amp; Access:</strong> No stage-monitored road corridors in catchment (check Travel Somerset)</span>
          <span class="road-banner-action">View Roads Status ↗</span>
        </a>
      `;
      return;
    }
    const routeCount = counts.all || corridorsList.length || 10;
    const allUnsurveyed = corridorsList.length > 0 && corridorsList.every(c => c.survey_tier === 'UNSURVEYED');
    const summaryText = allUnsurveyed
      ? `No active EA road flood warnings (${routeCount} routes — surveys pending)`
      : `All ${routeCount} Monitored Corridors Passable`;
    banner.innerHTML = `
      <a href="${roadsHref}" class="road-banner-inner" id="road-banner-link">
        <span class="road-banner-text">🚗 <strong>Roads &amp; Access:</strong> ${summaryText}</span>
        <span class="road-banner-action">View Roads Status ↗</span>
      </a>
    `;
  } else {
    const leadCorridor = closedCorridors[0] || encroachingCorridors[0];
    const leadName = leadCorridor ? leadCorridor.name : 'Highway';
    const leadStatus = closedCorridors.length > 0 ? 'Impassable' : 'Encroaching';
    const warningClass = closedCorridors.length > 0 ? 'banner-critical' : 'banner-alert';
    banner.className = `road-status-banner ${warningClass}`;
    banner.innerHTML = `
      <a href="${roadsHref}" class="road-banner-inner" id="road-banner-link">
        <span class="road-banner-text">⚠️ <strong>Road Warning:</strong> ${affectedCount} Corridor${affectedCount > 1 ? 's' : ''} Affected (${escapeHTML(leadName)} ${leadStatus})</span>
        <span class="road-banner-action">View Roads Dashboard ↗</span>
      </a>
    `;
  }
}

function setupPeriodListeners() {
  timeRangeController = initTimeRangeControls({
    initialRange: currentActiveRange,
    onChange: async ({ range, customRange }) => {
      currentActiveRange = range;
      currentCustomRange = customRange;
      await refreshLiveDashboard();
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

async function fetchAllTelemetryFromDB(range = currentActiveRange, customRange = currentCustomRange) {
  try {
    const statusEndpoint = activeCatchmentId && activeCatchmentId !== 'somerset'
      ? `/api/status?catchment=${encodeURIComponent(activeCatchmentId)}`
      : '/api/status';
    const endpoint = range === '24h'
      ? statusEndpoint
      : buildHistoryQueryUrl({ format: 'json', range, customRange });
    const res = await fetch(endpoint);
    if (!res.ok) return null;
    const data = await res.json();
    if (data?.archive_bounds && timeRangeController) {
      timeRangeController.updateArchiveBounds(data.archive_bounds);
    }
    if (range === '24h' && data && data.status === 'ok') {
      return data;
    }
    if (data?.measures && Object.keys(data.measures).length > 0) {
      return data;
    }
  } catch (err) {
    console.warn(`Failed to fetch from local SQLite endpoint (${range}):`, err);
  }
  return null;
}

export async function fetchUnifiedTimelineFromDB(limitOrOpts = 25) {
  const opts = (limitOrOpts && typeof limitOrOpts === 'object') ? limitOrOpts : { limit: limitOrOpts };
  const limit = Number.isFinite(Number(opts.limit)) ? Number(opts.limit) : 50;
  const win = ['24h', '7d', 'all'].includes(opts.window) ? opts.window : activeTimelineWindow;
  const minSev = Number.isFinite(Number(opts.minSeverity))
    ? Number(opts.minSeverity)
    : (activeTimelineFilter === 'context' ? 1 : 2);
  const patch = opts.patch ? normalizePatchId(opts.patch) : activePatchId;

  const qs = new URLSearchParams({
    window: win,
    min_severity: String(minSev),
    limit: String(limit)
  });
  if (patch !== 'all') {
    qs.set('patch', patch);
  } else if (activeCatchmentId) {
    qs.set('catchment', activeCatchmentId);
  }

  try {
    const res = await fetch(`/api/events?${qs.toString()}`);
    if (res.ok) {
      const data = await res.json();
      latestEventsPayload = data;
      const events = Array.isArray(data.events) ? data.events : [];
      const timeline = Array.isArray(data.timeline) ? data.timeline : events;
      return { events, timeline, payload: data };
    }
  } catch (err) {
    console.warn('Failed to fetch unified timeline from /api/events:', err);
  }
  return { events: [], timeline: [], payload: null };
}

export async function fetchRecentEventsFromDB(limit = 15) {
  const { events } = await fetchUnifiedTimelineFromDB(limit);
  return events;
}

const EVENT_ASSET_DISPLAY_NAMES = Object.freeze({
  dunball_outfall: 'Dunball Tidal Outfall (52163)',
  hookbridge: 'Hookbridge Spillway (52118)',
  curry_moor: 'Curry Moor Polder Basin (52127)',
  cuts_road: 'Cuts Road • East Lyng ↔ Athelney',
  baltmoor_wall: 'Baltmoor Wall Spillway (52158)',
  northmoor: 'Northmoor & Saltmoor Basin (52159)',
  beer_wall: 'Beer Wall Spillway & Sluices (52157)',
  monks_leaze_clyse: "Monk's Leaze Clyse Sluice (52233)",
  allermoor_spillway: 'Allermoor Spillway',
  muchelney_access: 'Muchelney Spine Road (Langport ↔ Muchelney)',
  a361_burrowbridge: 'A361 East Lyng ↔ Burrowbridge',
  new_road_curry: 'New Road (West Sedgemoor ↔ North Curry)',
  bicknells_bridge_access: "Bicknell's Bridge & Drayton Lane",
  moorland_new_cut_road: 'Moorland / Fordgate (Northmoor Road)',
  stan_moor_road: 'Stan Moor Road (Stoke St Gregory ↔ Burrowbridge)',
  beer_wall_a372: 'A372 Beer Wall Causeway (Othery ↔ Aller)',
  wet_moor: 'Wet Moor Polder Basin (Huish Episcopi • 52120)',
  west_sedgemoor: 'West Sedgemoor Polder Basin (SSSI • Sump 52155)',
  stanmoor: 'Stanmoor Polder Basin (Curry Moor Flank • 52127)',
  westonzoyland: 'Westonzoyland Polder Basin (Engine Rhyne • 52159)'
});

const EVENT_STATE_SYMBOLS = Object.freeze({
  PASSABLE: '🟢',
  ENCROACHING: '🟡',
  IMPASSABLE: '🔴',
  SECURE: '🟢',
  NEAR_CREST: '🟡',
  OVERTOPPING: '🔴',
  STANDBY: '⚪',
  DUTY_PUMPING: '🟢',
  MOBILE_ORDERED: '🟡',
  MOBILE_ACTIVE: '🔴',
  CRITICAL: '🚨',
  DISCHARGING: '🔵',
  TIDE_LOCKED: '🕒',
  CLOSED: '⚪',
  DIVERTING: '🟢',
  THROTTLED: '🟡',
  REVERSE_LOCK: '🟠',
  NORMAL: '🟢',
  ALERT: '🔴'
});

const TOPOLOGY_NODE_IDS = new Set(
  (Array.isArray(TOPOLOGY_NETWORK_CONFIG?.nodes) ? TOPOLOGY_NETWORK_CONFIG.nodes : [])
    .map(n => n?.id)
    .filter(Boolean)
);

function formatEventUtcTimestamp(ts) {
  if (!ts) return null;
  const parsed = new Date(ts);
  if (Number.isNaN(parsed.getTime())) return null;
  return `${parsed.toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' })} GMT`;
}

/**
 * Resolves display metadata for an event row using EVENT_ASSET_DISPLAY_NAMES,
 * ASSET_DEFINITIONS, STATION_REGISTRY, and TOPOLOGY_NODE_IDS [RULE-SSOT-01].
 * @param {object} ev
 * @returns {{ name: string, stationId: string|null, alertLevelMaod: number|null, topologyHref: string|null }}
 */
export function resolveEventAssetMeta(ev) {
  const assetId = ev && ev.asset_id ? String(ev.asset_id) : '';
  const directStation = assetId && Object.hasOwn(STATION_REGISTRY, assetId) ? STATION_REGISTRY[assetId] : null;
  const assetDef = assetId && Object.hasOwn(ASSET_DEFINITIONS, assetId) ? ASSET_DEFINITIONS[assetId] : null;
  const stationId = directStation?.id || assetDef?.primary_station || assetDef?.sea_station || assetDef?.upstream_station || null;
  const station = directStation || (stationId && Object.hasOwn(STATION_REGISTRY, stationId) ? STATION_REGISTRY[stationId] : null);
  const displayOverride = assetId && Object.hasOwn(EVENT_ASSET_DISPLAY_NAMES, assetId) ? EVENT_ASSET_DISPLAY_NAMES[assetId] : null;
  const name = displayOverride
    || (station ? `${station.name} (${station.id})` : (assetDef?.name || assetId || 'Monitored Asset'));
  const isRelativeDatum = Boolean(station && (station.datum_offset_mAOD === null || station.is_relative_datum));
  const stageUnit = isRelativeDatum ? (station.stage_unit || 'm') : 'm AOD';
  const rawAlert = isRelativeDatum
    ? (directStation?.alert_level_local_m ?? station?.alert_level_local_m ?? null)
    : (directStation?.alert_level_mAOD ?? directStation?.thresholds?.alert?.value ?? null);
  const alertLevelMaod = Number.isFinite(rawAlert) ? rawAlert : null;
  const topologyHref = stationId && TOPOLOGY_NODE_IDS.has(stationId)
    ? `/topology.html?station=${encodeURIComponent(stationId)}`
    : null;
  return { name, stationId, alertLevelMaod, stageUnit, isRelativeDatum, topologyHref };
}

let activeTimelineWindow = '24h';
let activeTimelineFilter = 'all';

const TIMELINE_FILTER_PILLS = Object.freeze([
  { key: 'all', label: 'All Activity' },
  { key: 'leading', label: 'Leading Indicators' },
  { key: 'ea', label: 'EA Alerts & Warnings' },
  { key: 'pumps', label: 'Pumps' },
  { key: 'roads_gates', label: 'Roads, Spillways & Gates' },
  { key: 'context', label: 'Background Context' }
]);

const TIMELINE_WINDOW_BUTTONS = Object.freeze([
  { key: '24h', label: 'Last 24h' },
  { key: '7d', label: 'Last 7d' },
  { key: 'all', label: 'Archive' }
]);

export function getTimelineItemCategory(item) {
  if (!item || typeof item !== 'object') return 'roads_gates';
  if (item.event_class === 'precursor' || item.item_kind === 'hydrograph_precursor') return 'leading';
  if (item.event_class === 'ea_warning' || item.item_kind === 'ea_warning_lifecycle' || item.category === 'ea') return 'ea';
  if (item.event_class === 'context' || item.event_class === 'ops_health') return 'context';
  const resolvedAssetType = item.asset_type || (item.asset_id && Object.hasOwn(ASSET_DEFINITIONS, item.asset_id) ? ASSET_DEFINITIONS[item.asset_id]?.asset_type : null);
  if (resolvedAssetType === 'polder') return 'pumps';
  return 'roads_gates';
}

function buildChangelogEventRowHtml(ev) {
  const category = getTimelineItemCategory(ev);
  const tsStr = formatEventUtcTimestamp(ev.occurred_at || ev.started_at || ev.timestamp) || 'N/A';
  const startStr = formatEventUtcTimestamp(ev.started_at) || tsStr;
  const endStr = ev.ended_at ? formatEventUtcTimestamp(ev.ended_at) : null;
  const isClosed = Boolean(endStr) || ev.transition_type === 'CLOSE' || ev.transition_type === 'CLEARED' || ev.transition_type === 'EPISODE_END';

  let rowAccentClass = 'event-row-active';
  let pillClass = '';
  let pillLabel = 'TRANSITION';
  if (category === 'leading') {
    rowAccentClass = 'event-row-precursor';
    pillClass = 'event-pill-precursor';
    pillLabel = 'LEADING INDICATOR';
  } else if (category === 'ea') {
    rowAccentClass = isClosed ? 'event-row-ea-cleared' : (Number(ev.normalized_severity) >= 3 ? 'event-row-ea-critical' : 'event-row-ea-alert');
    pillClass = 'event-pill-ea';
    pillLabel = `EA ${String(ev.transition_type || 'UPDATE').toUpperCase()}`;
  } else if (category === 'pumps') {
    rowAccentClass = isClosed ? 'event-row-resolved' : 'event-row-active';
    pillClass = 'event-pill-pumps';
    pillLabel = 'POLDER PUMPS';
  } else if (ev.event_class === 'ops_health') {
    rowAccentClass = 'event-row-ops';
    pillClass = 'event-pill-ops';
    pillLabel = 'SYSTEM HEALTH';
  } else if (category === 'context') {
    rowAccentClass = 'event-row-context';
    pillClass = 'event-pill-context';
    pillLabel = 'BACKGROUND CONTEXT';
  } else {
    rowAccentClass = isClosed ? 'event-row-resolved' : 'event-row-active';
    const assetTypeUpper = String(ev.asset_type || ASSET_DEFINITIONS[ev.asset_id]?.asset_type || 'ASSET').toUpperCase().replace(/_/g, ' ');
    pillLabel = assetTypeUpper;
  }

  const assetMeta = resolveEventAssetMeta(ev);
  const friendlyEpisodeNames = {
    ksd_ratchet: "King's Sedgemoor Drain (KSD)",
    coastal_storm_tail: 'Bridgwater Bay / Dunball Tidal Gate',
    coastal_skew: 'Bridgwater Bay / Dunball Tidal Gate',
    tide_lock_collision: 'Dunball Tidal Outfall',
    NWYKE: 'North Wyke Soil Moisture (UKCEH COSMOS-UK)',
    SYDLG: 'Sydling Soil Moisture (UKCEH COSMOS-UK)'
  };
  const zoneTitle = ev.asset_id && RAINFALL_CATCHMENT_ZONES[ev.asset_id]?.pill_label;
  const fallbackFriendly = ev.asset_id && friendlyEpisodeNames[ev.asset_id];
  const titleText = ev.area_name || zoneTitle || fallbackFriendly || assetMeta.name || ev.station_id || ev.catchment_id || 'Somerset Telemetry';
  const summaryText = ev.summary_text || '';
  const changelogTransition = (ev.from_state || ev.to_state)
    ? formatPlainEnglishTransition(ev.from_state || '', ev.to_state || ev.transition_type || '', ev.asset_type)
    : null;
  const stateTransitionHtml = changelogTransition ? `
    <span class="event-transition-pill"${ev.from_state ? ` data-from-state="${escapeAttr(ev.from_state)}"` : ''}${ev.to_state ? ` data-to-state="${escapeAttr(ev.to_state)}"` : ''}>
      ${changelogTransition.fromLabel ? `${escapeHTML(changelogTransition.fromLabel)} <span aria-hidden="true">➔</span> ` : ''}<strong>${escapeHTML(changelogTransition.toLabel)}</strong>
    </span>
  ` : '';

  const actionHtml = (category === 'ea' && (ev.target_area_notation || ev.asset_id))
    ? `
      <button type="button"
              class="visual-evidence-btn ea-timeline-briefing-btn"
              data-ea-warning-area="${escapeAttr(ev.target_area_notation || ev.asset_id)}"
              aria-haspopup="dialog"
              aria-controls="ea-warnings-dialog">
        <span aria-hidden="true">🏛️</span> EA Briefing ↗
      </button>
    `
    : (assetMeta.topologyHref
      ? `
        <a href="${escapeAttr(assetMeta.topologyHref)}"
           class="visual-evidence-btn event-telemetry-link"
           title="Inspect station stage and upstream context on River Map">
          <span aria-hidden="true">📈</span> Stage Chart ↗
        </a>
      `
      : '<span class="event-sensor-only-tag">📡 Observed Log</span>');

  return `
    <div class="event-timeline-row ${rowAccentClass}" role="listitem" data-timeline-category="${escapeAttr(category)}" data-event-id="${escapeAttr(String(ev.id || ev.episode_instance_key || ''))}">
      <div class="event-row-main">
        <div class="event-tripartite-group">
          <span class="event-asset-type-pill ${pillClass}">${escapeHTML(pillLabel)}</span>
          <strong class="event-asset-title">${escapeHTML(titleText)}</strong>
          ${stateTransitionHtml}
          ${isClosed ? '<span class="event-resolved-tag">✓ CLOSED</span>' : '<span class="event-live-tag">● ACTIVE</span>'}
        </div>
        ${summaryText ? `<div class="event-narrative-excerpt">${escapeHTML(summaryText)}</div>` : ''}
        <div class="event-meta-strip">
          <span class="event-meta-item"><strong>${isClosed ? 'Started:' : 'Observed:'}</strong> ${escapeHTML(startStr)}</span>
          ${endStr ? `<span class="event-meta-item"><strong>Ended:</strong> ${escapeHTML(endStr)}</span>` : ''}
        </div>
      </div>
      <div class="event-row-actions">
        ${actionHtml}
      </div>
    </div>
  `;
}

function buildTimelineRowHtml(ev) {
  if (ev.item_kind === 'ea_warning_lifecycle') {
    const action = String(ev.lifecycle_action || 'updated').toLowerCase();
    const actionLabel = action.toUpperCase();
    const sevLevel = Number(ev.severity_level) || 3;
    const isCleared = action === 'cleared' || sevLevel === 4;
    const rowAccentClass = isCleared
      ? 'event-row-ea-cleared'
      : (sevLevel <= 2 ? 'event-row-ea-critical' : 'event-row-ea-alert');
    const sevIcon = isCleared ? '✓' : (sevLevel <= 2 ? '🚨' : '⚠️');
    const sevLabel = ev.severity_label || (isCleared ? 'Warning Removed' : (sevLevel <= 2 ? 'Flood Warning' : 'Flood Alert'));
    const notation = ev.target_area_notation || '';
    const areaName = ev.area_name || EA_FLOOD_AREA_CATALOG[notation]?.name || notation || 'Environment Agency Flood Area';
    const tsStr = formatEventUtcTimestamp(ev.timestamp) || 'N/A';
    const monitoringMeta = getEAFloodAreaMonitoringMeta(notation);
    const isUnmonitored = ev.is_monitored_catchment === false || !monitoringMeta.is_monitored_catchment;
    const unmonitoredNote = ev.monitoring_note || monitoringMeta.monitoring_note || 'River gauges not yet tracked on this dashboard';
    const unmonitoredPill = isUnmonitored
      ? `<span class="unmonitored-area-pill" title="${escapeAttr(unmonitoredNote)}">ℹ️ ${escapeHTML(unmonitoredNote)}</span>`
      : '';
    const msgText = String(ev.message || '').trim();
    const msgExcerpt = msgText.length > 220 ? `${msgText.slice(0, 217)}...` : msgText;
    const historyBadge = Number(ev.history_count) > 1
      ? `<span class="event-meta-item"><strong>Updates:</strong> ${escapeHTML(String(ev.history_count))} snapshots</span>`
      : '';
    const durBadge = ev.duration_formatted && ev.duration_formatted !== '—'
      ? `<span class="event-meta-item"><strong>Duration:</strong> ${escapeHTML(ev.duration_formatted)}</span>`
      : '';

    return `
      <div class="event-timeline-row ${rowAccentClass}" role="listitem" data-timeline-category="ea" data-event-id="${escapeAttr(String(ev.id || ''))}" data-ea-area="${escapeAttr(notation)}">
        <div class="event-row-main">
          <div class="event-tripartite-group">
            <span class="event-asset-type-pill event-pill-ea">EA ${escapeHTML(actionLabel)}</span>
            <strong class="event-asset-title">${escapeHTML(areaName)}</strong>
            <span class="event-transition-pill">
              <span aria-hidden="true">${sevIcon}</span> <strong>${escapeHTML(sevLabel)}</strong>
              ${notation ? `<code>${escapeHTML(notation)}</code>` : ''}
            </span>
            ${isCleared ? '<span class="event-resolved-tag">✓ CLEARED</span>' : '<span class="event-live-tag">● ACTIVE</span>'}
            ${unmonitoredPill}
          </div>
          ${msgExcerpt ? `<div class="event-narrative-excerpt">${escapeHTML(msgExcerpt)}</div>` : ''}
          <div class="event-meta-strip">
            <span class="event-meta-item"><strong>Logged:</strong> ${escapeHTML(tsStr)}</span>
            ${durBadge}
            ${historyBadge}
          </div>
        </div>
        <div class="event-row-actions">
          <button type="button"
                  class="visual-evidence-btn ea-timeline-briefing-btn"
                  data-ea-warning-area="${escapeAttr(notation)}"
                  aria-haspopup="dialog"
                  aria-controls="ea-warnings-dialog">
            <span aria-hidden="true">🏛️</span> EA Briefing ↗
          </button>
        </div>
      </div>
    `;
  }

  if (ev.item_kind === 'hydrograph_precursor') {
    const stationId = ev.station_id || '';
    const stationName = ev.station_name || STATION_REGISTRY[stationId]?.name || stationId || 'River Gauge';
    const tsStr = formatEventUtcTimestamp(ev.timestamp) || 'N/A';
    const stageStr = Number.isFinite(ev.stage_mAOD) ? `${ev.stage_mAOD.toFixed(2)}m AOD` : 'N/A';
    const alertStr = Number.isFinite(ev.alert_level_mAOD) ? `${ev.alert_level_mAOD.toFixed(2)}m AOD` : 'N/A';
    const headroomStr = Number.isFinite(ev.headroom_to_alert_m) ? `${ev.headroom_to_alert_m.toFixed(2)}m below alert` : '';
    const rate3hHtml = Number.isFinite(ev.rate_3h_mh)
      ? `<span class="event-meta-item"><strong>3h Stage Rate:</strong> <code>+${(ev.rate_3h_mh * 100).toFixed(1)} cm/h</code></span>`
      : '';
    const rise6hHtml = Number.isFinite(ev.rise_6h_m)
      ? `<span class="event-meta-item"><strong>6h Rise:</strong> +${ev.rise_6h_m.toFixed(2)}m</span>`
      : '';
    const consecHtml = Number.isFinite(ev.consecutive_rising_steps) && ev.consecutive_rising_steps > 0
      ? `<span class="event-meta-item"><strong>Rising Steps:</strong> ${ev.consecutive_rising_steps} × 15m</span>`
      : '';

    return `
      <div class="event-timeline-row event-row-precursor" role="listitem" data-timeline-category="leading" data-event-id="${escapeAttr(String(ev.id || ''))}" data-station-id="${escapeAttr(stationId)}">
        <div class="event-row-main">
          <div class="event-tripartite-group">
            <span class="event-asset-type-pill event-pill-precursor">${escapeHTML(ev.indicator_label || 'OBSERVED STAGE RATE')}</span>
            <strong class="event-asset-title">${escapeHTML(stationName)} (${escapeHTML(stationId)})</strong>
            <span class="event-transition-pill">📈 Pre-Alert Hydrograph Trend <span class="event-nonforecast-note">(not a flood forecast)</span></span>
          </div>
          <div class="event-meta-strip">
            <span class="event-meta-item"><strong>Observed:</strong> ${escapeHTML(tsStr)}</span>
            <span class="event-meta-item"><strong>Stage:</strong> <code>${escapeHTML(stageStr)}</code>${headroomStr ? ` (${escapeHTML(headroomStr)})` : ''}</span>
            <span class="event-meta-item"><strong>Alert:</strong> ${escapeHTML(alertStr)}</span>
            ${rate3hHtml}
            ${rise6hHtml}
            ${consecHtml}
          </div>
        </div>
        <div class="event-row-actions">
          <a href="/topology.html?station=${escapeAttr(encodeURIComponent(stationId))}"
             class="visual-evidence-btn event-telemetry-link"
             title="Inspect live observed stage hydrograph (not a flood forecast)">
            <span aria-hidden="true">📈</span> Stage Chart ↗
          </a>
        </div>
      </div>
    `;
  }

  if (!ev.item_kind && ev.event_class && (ev.event_class === 'context' || ev.event_class === 'ops_health' || ev.event_class === 'precursor' || (ev.event_class === 'ea_warning' && !ev.lifecycle_action) || (ev.event_class === 'asset_state' && !ev.start_time))) {
    return buildChangelogEventRowHtml(ev);
  }

  const resolvedCat = getTimelineItemCategory(ev);
  const assetTypeUpper = String(ev.asset_type || 'asset').toUpperCase().replace(/_/g, ' ');
  const assetMeta = resolveEventAssetMeta(ev);
  const assetName = assetMeta.name;
  const fromState = ev.from_state || 'NORMAL';
  const toState = ev.to_state || 'ALERT';
  const transition = formatPlainEnglishTransition(fromState, toState, ev.asset_type);
  const fromSym = escapeHTML(Object.hasOwn(EVENT_STATE_SYMBOLS, fromState) ? EVENT_STATE_SYMBOLS[fromState] : '⚪');
  const toSym = escapeHTML(Object.hasOwn(EVENT_STATE_SYMBOLS, toState) ? EVENT_STATE_SYMBOLS[toState] : '🔴');
  const statusStr = ev.status ? String(ev.status).toUpperCase() : '';
  const isActive = statusStr === 'ACTIVE' || (!statusStr && !ev.end_time);

  const rawPeakStage = assetMeta.isRelativeDatum
    ? (ev.peak_stage_local_m ?? null)
    : ev.peak_stage_mAOD;
  const hasPeakStage = Number.isFinite(rawPeakStage);
  const stageUnitSuffix = assetMeta.stageUnit || 'm AOD';
  const peakStageStr = hasPeakStage ? `${rawPeakStage.toFixed(2)} ${stageUnitSuffix}`.replace(' m AOD', 'm AOD') : 'Verified';
  let exceedanceNoteHtml = '';
  let alertLevelItemHtml = '';
  if (ev.asset_type === 'gauge' && hasPeakStage && Number.isFinite(assetMeta.alertLevelMaod)) {
    const roundedDelta = Math.round((rawPeakStage - assetMeta.alertLevelMaod) * 100) / 100;
    const safeDelta = Object.is(roundedDelta, -0) ? 0 : roundedDelta;
    const isOver = safeDelta >= 0;
    const deltaClass = isOver ? 'event-threshold-over' : 'event-threshold-below';
    const deltaLabel = isOver
      ? `(+${safeDelta.toFixed(2)}m above alert)`
      : `(${safeDelta.toFixed(2)}m below alert)`;
    exceedanceNoteHtml = ` <span class="${deltaClass}">${escapeHTML(deltaLabel)}</span>`;
    const alertStr = `${assetMeta.alertLevelMaod.toFixed(2)} ${stageUnitSuffix}`.replace(' m AOD', 'm AOD');
    alertLevelItemHtml = `<span class="event-meta-item"><strong>Alert Level:</strong> <span class="event-meta-neutral">${escapeHTML(alertStr)}</span></span>`;
  }
  const startStr = formatEventUtcTimestamp(ev.start_time) || 'N/A';
  const endStr = !isActive ? formatEventUtcTimestamp(ev.end_time) : null;
  const durStr = ev.duration_formatted || '0h 0m';

  const ce = ev.camera_evidence || null;
  const seqCount = Array.isArray(ce?.sequence_frames) ? ce.sequence_frames.length : 0;
  const isNightOnly = Boolean(ce && ce.fallback_mode === 'NIGHT_TELEMETRY' && seqCount === 0);
  const hasOpticalFrames = Boolean(ce && !isNightOnly && (ce.image_url || seqCount > 0));

  let actionBtnHtml = assetMeta.topologyHref
    ? `
      <a href="${escapeAttr(assetMeta.topologyHref)}"
         class="visual-evidence-btn event-telemetry-link"
         title="No optical camera at this gauge — open live stage chart &amp; thresholds on Topology Map"
         aria-label="No optical camera for ${escapeAttr(assetName)}: inspect stage chart on Topology Map">
        <span aria-hidden="true">📈</span> Stage Chart (No Cam) <span aria-hidden="true">↗</span>
      </a>
    `
    : `<span class="event-sensor-only-tag" title="No optical camera correlated to this transition">📡 Sensor-Only Record</span>`;
  if (hasOpticalFrames) {
    const countBadge = seqCount > 1 ? ` (${seqCount} frames)` : '';
    actionBtnHtml = `
      <button type="button"
              class="visual-evidence-btn visual-evidence-trigger"
              data-visual-evidence-event-id="${escapeAttr(String(ev.id))}"
              data-visual-evidence-asset="${escapeAttr(ev.asset_id)}"
              aria-label="Inspect optical visual evidence for ${escapeAttr(assetName)} (${escapeAttr(transition.fromLabel)} to ${escapeAttr(transition.toLabel)})">
        <span aria-hidden="true">📷</span> Visual Evidence${escapeHTML(countBadge)}
      </button>
    `;
  } else if (isNightOnly) {
    actionBtnHtml = `
      <button type="button"
              class="visual-evidence-btn visual-evidence-btn-night visual-evidence-trigger"
              data-visual-evidence-event-id="${escapeAttr(String(ev.id))}"
              data-visual-evidence-asset="${escapeAttr(ev.asset_id)}"
              aria-label="Inspect night telemetry verification for ${escapeAttr(assetName)} (${escapeAttr(transition.fromLabel)} to ${escapeAttr(transition.toLabel)})">
        <span aria-hidden="true">🌙</span> Night Telemetry
      </button>
    `;
  }

  return `
    <div class="event-timeline-row ${isActive ? 'event-row-active' : 'event-row-resolved'}" role="listitem" data-timeline-category="${escapeAttr(resolvedCat)}" data-event-id="${escapeAttr(String(ev.id))}" data-asset-id="${escapeAttr(ev.asset_id)}">
      <div class="event-row-main">
        <div class="event-tripartite-group">
          <span class="event-asset-type-pill ${resolvedCat === 'pumps' ? 'event-pill-pumps' : ''}">${escapeHTML(assetTypeUpper)}</span>
          <strong class="event-asset-title">${escapeHTML(assetName)}</strong>
          <span class="event-transition-pill" data-from-state="${escapeAttr(fromState)}" data-to-state="${escapeAttr(toState)}">
            <span aria-hidden="true">${fromSym}</span> ${escapeHTML(transition.fromLabel)}
            <span aria-hidden="true">➔</span>
            <span aria-hidden="true">${toSym}</span> <strong>${escapeHTML(transition.toLabel)}</strong>
          </span>
          ${isActive ? '<span class="event-live-tag">● ACTIVE</span>' : '<span class="event-resolved-tag">✓ ARCHIVED</span>'}
        </div>
        <div class="event-meta-strip">
          <span class="event-meta-item"><strong>Started:</strong> ${escapeHTML(startStr)}</span>
          ${endStr ? `<span class="event-meta-item"><strong>Ended:</strong> ${escapeHTML(endStr)}</span>` : ''}
          <span class="event-meta-item"><strong>Duration:</strong> ${escapeHTML(durStr)}</span>
          <span class="event-meta-item"><strong>Max Stage:</strong> <code>${escapeHTML(peakStageStr)}</code>${exceedanceNoteHtml}</span>
          ${alertLevelItemHtml}
        </div>
      </div>
      <div class="event-row-actions">
        ${actionBtnHtml}
      </div>
    </div>
  `;
}

/**
 * Renders the Unified Chronological Timeline & Visual Evidence Ledger [Issue #24 / Issue #91]
 * @param {Array<object>} events
 * @returns {HTMLElement}
 */
function isRowIncludedByFilter(item, filterKey) {
  if (!item || typeof item !== 'object') return false;
  if (filterKey === 'all') {
    if (item.event_class === 'context') return Number(item.normalized_severity) >= 2;
    if (item.event_class === 'ops_health' && Number(item.normalized_severity) < 2) return false;
    return true;
  }
  return getTimelineItemCategory(item) === filterKey;
}

function partitionLegacyEventsIntoGroups(validEvents, windowKey) {
  const nowMs = Date.now();
  const windowMs = windowKey === '24h' ? 86400000 : (windowKey === '7d' ? 7 * 86400000 : Infinity);
  const windowStartMs = Number.isFinite(windowMs) ? (nowMs - windowMs) : -Infinity;
  const stillActive = [];
  const opened = [];
  const closed = [];

  for (const ev of validEvents) {
    const statusStr = String(ev.status || '').toUpperCase();
    const tType = String(ev.transition_type || '').toUpperCase();
    const isClosed = Boolean(ev.end_time || ev.ended_at) ||
      statusStr === 'RESOLVED' ||
      statusStr === 'CLEARED' ||
      tType === 'CLOSE' ||
      tType === 'CLEARED' ||
      tType === 'EPISODE_END';
    if (isClosed) {
      closed.push(ev);
      continue;
    }
    const startIso = ev.started_at || ev.start_time || ev.occurred_at || ev.timestamp;
    const startMs = startIso ? Date.parse(startIso) : NaN;
    if (Number.isFinite(startMs) && Number.isFinite(windowStartMs) && startMs < windowStartMs) {
      stillActive.push(ev);
    } else {
      opened.push(ev);
    }
  }
  return { stillActive, opened, closed };
}

function formatSummaryPeakRainText(windowSummary) {
  if (windowSummary) {
    if (windowSummary.valid_gauge_count === 0 || windowSummary.peak_24h_catchment_rain_mm === null) {
      return 'N/A (gauges offline)';
    }
    if (typeof windowSummary.peak_24h_catchment_rain_mm === 'number' && Number.isFinite(windowSummary.peak_24h_catchment_rain_mm)) {
      const zKey = windowSummary.peak_24h_catchment_zone;
      const zLabel = (zKey && RAINFALL_CATCHMENT_ZONES[zKey]?.pill_label) || zKey || 'Somerset';
      return `${windowSummary.peak_24h_catchment_rain_mm.toFixed(1)} mm (${zLabel})`;
    }
  }
  const catchments = latestRainfallData?.catchments || {};
  const profile = activePatchId !== 'all' && Object.hasOwn(PATCH_PROFILES, activePatchId)
    ? PATCH_PROFILES[activePatchId]
    : null;
  const zoneKeys = profile ? profile.driving_rainfall_zones : Object.keys(catchments);
  let bestVal = null;
  let bestLabel = null;
  for (const zk of zoneKeys) {
    const z = catchments[zk];
    const activeCount = Number(z?.active_gauges ?? z?.valid_gauge_count ?? 0);
    if (activeCount <= 0) continue;
    const v = z?.mean_24h_mm;
    if (typeof v === 'number' && Number.isFinite(v) && (bestVal === null || v > bestVal)) {
      bestVal = v;
      bestLabel = RAINFALL_CATCHMENT_ZONES[zk]?.pill_label || zk;
    }
  }
  if (bestVal !== null) return `${bestVal.toFixed(1)} mm (${bestLabel})`;
  return 'N/A';
}

function formatSummaryGaugeCountText(windowSummary) {
  if (windowSummary && Number.isFinite(Number(windowSummary.valid_gauge_count)) && Number.isFinite(Number(windowSummary.total_gauge_count))) {
    return `${Number(windowSummary.valid_gauge_count)}/${Number(windowSummary.total_gauge_count)} rain gauges`;
  }
  const badgeMeta = latestRainfallData ? getRainfallBadgeMeta(latestRainfallData) : null;
  if (badgeMeta && Number.isFinite(badgeMeta.activeStations) && Number.isFinite(badgeMeta.totalStations)) {
    return `${badgeMeta.activeStations}/${badgeMeta.totalStations} rain gauges`;
  }
  return `--/${Object.keys(RAINGAUGE_REGISTRY).length} rain gauges`;
}

/**
 * Renders the Unified Chronological Timeline & Visual Evidence Ledger [Issue #24 / Issue #91 / Issue #101]
 * @param {Array<object>|object} eventsOrPayload
 * @param {object|null} [payloadArg=null]
 * @returns {HTMLElement}
 */
export function renderEventsTimeline(eventsOrPayload = [], payloadArg = null) {
  const payload = (eventsOrPayload && !Array.isArray(eventsOrPayload) && typeof eventsOrPayload === 'object')
    ? eventsOrPayload
    : (payloadArg && typeof payloadArg === 'object' ? payloadArg : null);
  const rawEvents = Array.isArray(eventsOrPayload)
    ? eventsOrPayload
    : (Array.isArray(payload?.timeline) ? payload.timeline : (Array.isArray(payload?.events) ? payload.events : []));

  const section = document.createElement('section');
  section.className = 'moor-card events-timeline-section';
  section.id = 'events-timeline-section';
  section.setAttribute('aria-label', 'Chronological EA Flood Alerts, Telemetry State Transitions & Visual Evidence Ledger');

  const validEvents = rawEvents.filter(ev => ev && typeof ev === 'object');
  const winSummary = payload?.window_summary || null;
  const winKey = ['24h', '7d', 'all'].includes(winSummary?.window) ? winSummary.window : activeTimelineWindow;
  const hasServerGroups = Boolean(
    payload &&
    Array.isArray(payload.still_active_carryover) &&
    Array.isArray(payload.opened_in_window) &&
    Array.isArray(payload.closed_in_window)
  );
  const baseGroups = hasServerGroups
    ? {
        stillActive: payload.still_active_carryover.filter(ev => ev && typeof ev === 'object'),
        opened: payload.opened_in_window.filter(ev => ev && typeof ev === 'object'),
        closed: payload.closed_in_window.filter(ev => ev && typeof ev === 'object')
      }
    : partitionLegacyEventsIntoGroups(validEvents, winKey);

  const isStale = Boolean(winSummary?.is_telemetry_stale ?? latestTelemetryStale);
  const isPartial = Boolean(
    isStale ||
    (winSummary && Number.isFinite(Number(winSummary.valid_gauge_count)) && Number.isFinite(Number(winSummary.total_gauge_count)) && Number(winSummary.valid_gauge_count) < Number(winSummary.total_gauge_count))
  );

  const buildSummaryStripHtml = (aCount, bCount, cCount) => {
    const winPrefix = winKey === '7d' ? '7D SUMMARY' : (winKey === 'all' ? 'ARCHIVE SUMMARY' : '24H SUMMARY');
    const kicker = `${winPrefix}${isPartial ? ' (PARTIAL)' : ''}:`;
    const peakRain = formatSummaryPeakRainText(winSummary);
    const gaugeText = formatSummaryGaugeCountText(winSummary);
    return `
      <span class="timeline-summary-kicker">${escapeHTML(kicker)}</span>
      <span>${aCount} ongoing from earlier</span>
      <span aria-hidden="true">•</span>
      <span>${bCount} opened</span>
      <span aria-hidden="true">•</span>
      <span>${cCount} closed</span>
      <span aria-hidden="true">•</span>
      <span>Peak 24h rain: ${escapeHTML(peakRain)}</span>
      <span aria-hidden="true">•</span>
      <span>${escapeHTML(gaugeText)}</span>
    `;
  };

  const renderFilteredRows = (filterKey) => {
    const stillActive = baseGroups.stillActive.filter(item => isRowIncludedByFilter(item, filterKey));
    const opened = baseGroups.opened.filter(item => isRowIncludedByFilter(item, filterKey));
    const closed = baseGroups.closed.filter(item => isRowIncludedByFilter(item, filterKey));
    const totalCount = stillActive.length + opened.length + closed.length;

    const openedLabel = winKey === '7d'
      ? `OPENED IN LAST 7 DAYS (${opened.length})`
      : (winKey === 'all' ? `OPENED (${opened.length})` : `OPENED IN LAST 24 HOURS (${opened.length})`);
    const closedLabel = winKey === '7d'
      ? `CLOSED IN LAST 7 DAYS (${closed.length})`
      : (winKey === 'all' ? `CLOSED (${closed.length})` : `CLOSED IN LAST 24 HOURS (${closed.length})`);

    const listParts = [];
    if (stillActive.length > 0) {
      listParts.push(`<div class="timeline-group-heading" id="timeline-still-active-heading">ONGOING FROM EARLIER (${stillActive.length})</div>`);
      listParts.push(stillActive.map(buildTimelineRowHtml).join(''));
    }
    if (opened.length > 0) {
      listParts.push(`<div class="timeline-group-heading" id="timeline-opened-heading">${escapeHTML(openedLabel)}</div>`);
      listParts.push(opened.map(buildTimelineRowHtml).join(''));
    }
    if (closed.length > 0) {
      listParts.push(`<div class="timeline-group-heading" id="timeline-closed-heading">${escapeHTML(closedLabel)}</div>`);
      listParts.push(closed.map(buildTimelineRowHtml).join(''));
    }

    const windowText = winKey === '7d' ? 'last 7 days' : (winKey === 'all' ? 'archived window' : 'last 24 hours');
    if (isStale && opened.length === 0 && closed.length === 0) {
      listParts.push(`
        <div class="events-timeline-empty is-stale-notice" role="status">
          <span>⚠️ EA telemetry currently stale or degraded — recent transitions may be incomplete. Check GOV.UK Flood Service (0345 988 1188) and Travel Somerset.</span>
        </div>
      `);
    } else if (stillActive.length > 0 && opened.length === 0 && closed.length === 0) {
      listParts.push(`
        <div class="events-timeline-empty">
          <span>No new threshold crossings or EA flood warning changes in the ${escapeHTML(windowText)} — ongoing roads, spillways, moors, or warnings remain listed above.</span>
        </div>
      `);
    } else if (totalCount === 0) {
      const quickBtnHtml = winKey === '24h'
        ? '<button type="button" class="timeline-empty-quick-btn" data-timeline-window="7d">View Last 7d</button>'
        : '';
      const earlierHint = winKey === '24h'
        ? ' Earlier resolved events remain under Last 7d or Archive.'
        : (winKey === '7d' ? ' Earlier resolved events remain under Archive.' : '');
      const emptyScopeSub = activeCatchmentId === 'brue_sheppey'
        ? 'Monitored River Brue & River Sheppey gauges and EA road-warning corridors only (excludes surface water ponding, unmonitored routes, and Met Office weather warnings).'
        : (activeCatchmentId === 'axe_cheddar'
          ? 'Monitored upper River Axe (Wookey 52205), Cheddar Yeo (52229), and Uphill Rhyne Terrace (51130) gauges only — mid/lower River Axe has no live 15-min EA gauges (excludes surface water ponding, unmonitored routes, and Met Office weather warnings).'
          : 'Monitored Somerset roads, spillways, moors, and gauges only (excludes surface water ponding, unmonitored routes, and Met Office weather warnings).');
      listParts.push(`
        <div class="events-timeline-empty">
          <span>No monitored threshold crossings or EA flood warning changes in the ${escapeHTML(windowText)}.</span>
          <span class="events-timeline-empty-sub">${emptyScopeSub} ${earlierHint}</span>
          ${quickBtnHtml}
        </div>
      `);
    }

    return {
      stillActiveCount: stillActive.length,
      openedCount: opened.length,
      closedCount: closed.length,
      totalCount,
      listHtml: listParts.join('')
    };
  };

  const initial = renderFilteredRows(activeTimelineFilter);
  const windowBtnsHtml = TIMELINE_WINDOW_BUTTONS.map(b => `
    <button type="button" class="timeline-window-btn${winKey === b.key ? ' active' : ''}" data-timeline-window="${b.key}" aria-pressed="${winKey === b.key ? 'true' : 'false'}">${escapeHTML(b.label)}</button>
  `).join('');
  const filterBtnsHtml = TIMELINE_FILTER_PILLS.map(p => `
    <button type="button" class="timeline-filter-btn${activeTimelineFilter === p.key ? ' active' : ''}" data-timeline-filter="${p.key}" aria-pressed="${activeTimelineFilter === p.key ? 'true' : 'false'}">${escapeHTML(p.label)}</button>
  `).join('');

  section.innerHTML = `
    <div class="card-header events-timeline-header">
      <div>
        <h2 class="card-title">📸 Chronological Activity, EA Alerts &amp; Visual Evidence Ledger</h2>
        <div class="river-tag">Environment Agency Warnings, Telemetry State Transitions, Observed Stage Rates &amp; ±60m Optical Camera Sequences</div>
      </div>
      <div class="status-badge badge-secure" id="timeline-count-badge">
        <span aria-hidden="true">🗂️</span>
        <span>${initial.totalCount} EVENT${initial.totalCount === 1 ? '' : 'S'}</span>
      </div>
    </div>
    <div class="timeline-window-bar" role="group" aria-label="Select timeline time window">
      ${windowBtnsHtml}
    </div>
    <div class="timeline-summary-strip${isPartial ? ' is-partial' : ''}" id="timeline-summary-strip" role="status" aria-live="polite">
      ${buildSummaryStripHtml(initial.stillActiveCount, initial.openedCount, initial.closedCount)}
    </div>
    <div class="timeline-filter-bar" role="toolbar" aria-label="Filter chronological activity timeline">
      ${filterBtnsHtml}
    </div>
    <div class="events-timeline-list" role="list">
      ${initial.listHtml}
    </div>
  `;

  if (typeof section.addEventListener === 'function') {
    section.addEventListener('click', (e) => {
      const winBtn = e.target?.closest?.('[data-timeline-window]');
      if (winBtn) {
        const nextWin = winBtn.getAttribute('data-timeline-window') || '24h';
        if (!['24h', '7d', 'all'].includes(nextWin)) return;
        activeTimelineWindow = nextWin;
        reloadTimelineSectionInPlace();
        return;
      }

      const filterBtn = e.target?.closest?.('[data-timeline-filter]');
      if (!filterBtn) return;
      const nextFilter = filterBtn.getAttribute('data-timeline-filter') || 'all';
      const validFilters = new Set(TIMELINE_FILTER_PILLS.map(p => p.key));
      if (!validFilters.has(nextFilter)) return;
      const prevFilter = activeTimelineFilter;
      activeTimelineFilter = nextFilter;

      section.querySelectorAll?.('[data-timeline-filter]')?.forEach((btn) => {
        const isSelected = btn.getAttribute('data-timeline-filter') === activeTimelineFilter;
        btn.classList?.toggle('active', isSelected);
        btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
      });

      if ((prevFilter === 'context' || nextFilter === 'context') && typeof fetch === 'function' && payload) {
        reloadTimelineSectionInPlace();
        return;
      }

      const updated = renderFilteredRows(activeTimelineFilter);
      const listEl = section.querySelector?.('.events-timeline-list');
      if (listEl) listEl.innerHTML = updated.listHtml;
      const badgeEl = section.querySelector?.('#timeline-count-badge span:last-child');
      if (badgeEl) badgeEl.textContent = `${updated.totalCount} EVENT${updated.totalCount === 1 ? '' : 'S'}`;
      const stripEl = section.querySelector?.('#timeline-summary-strip');
      if (stripEl) stripEl.innerHTML = buildSummaryStripHtml(updated.stillActiveCount, updated.openedCount, updated.closedCount);
    });
  }

  return section;
}

export async function refreshLiveDashboard() {
  if (typeof document === 'undefined') return;
  const container = document.getElementById('cards-container');
  if (!container) return;

  isRefreshing = true;
  refreshController.isRefreshing = true;
  updateCountdownDisplay();
  const refreshBtn = document.getElementById('btn-refresh-now');
  if (refreshBtn) refreshBtn.setAttribute('aria-busy', 'true');

  try {
    const statusTidalPromise = (currentActiveRange !== '24h' && (!latestTidalIntelligence || !latestWaveLag))
      ? fetch(activeCatchmentId && activeCatchmentId !== 'somerset' ? `/api/status?catchment=${encodeURIComponent(activeCatchmentId)}` : '/api/status').then(r => (r.ok ? r.json() : null)).catch(() => null)
      : Promise.resolve(null);
    const [dbData, fetchedRainfall, fetchedWeatherWarnings, fetchedForecast, statusFallbackData] = await Promise.all([
      fetchAllTelemetryFromDB(),
      fetchRainfallFromDB(),
      fetchWeatherWarningsFromDB(),
      fetchForecastFromDB(),
      statusTidalPromise
    ]);
    if (fetchedRainfall) {
      latestRainfallData = fetchedRainfall;
    }
    if (fetchedWeatherWarnings) {
      latestWeatherWarningsData = fetchedWeatherWarnings;
    }
    if (fetchedForecast) {
      latestForecastData = fetchedForecast;
    }
    if (dbData && Object.prototype.hasOwnProperty.call(dbData, 'tidal_intelligence')) {
      latestTidalIntelligence = dbData.tidal_intelligence ?? null;
    } else if (statusFallbackData && Object.prototype.hasOwnProperty.call(statusFallbackData, 'tidal_intelligence')) {
      latestTidalIntelligence = statusFallbackData.tidal_intelligence ?? null;
    }
    if (dbData && Object.prototype.hasOwnProperty.call(dbData, 'wave_lag')) {
      latestWaveLag = dbData.wave_lag ?? null;
    } else if (statusFallbackData && Object.prototype.hasOwnProperty.call(statusFallbackData, 'wave_lag')) {
      latestWaveLag = statusFallbackData.wave_lag ?? null;
    }
    if (dbData && dbData.station_flatline_hours && typeof dbData.station_flatline_hours === 'object') {
      latestStationFlatlineHours = dbData.station_flatline_hours;
    } else if (statusFallbackData && statusFallbackData.station_flatline_hours && typeof statusFallbackData.station_flatline_hours === 'object') {
      latestStationFlatlineHours = statusFallbackData.station_flatline_hours;
    }
    const hasTidalOutfall = hydroConfig?.status_rollup
      ? (hydroConfig.status_rollup.tidal_outfall !== null && hydroConfig.status_rollup.has_tidal_outfall !== false)
      : (activeCatchmentId === 'somerset');
    mountTideWatchStrip(
      document.getElementById('tide-watch-strip'),
      hasTidalOutfall ? latestTidalIntelligence : null,
      { targetHref: 'topology.html?station=52163' }
    );
    mountMetOfficeWarnings(
      document.getElementById('met-office-warnings-slot'),
      document.getElementById('met-office-warnings-dialog'),
      latestWeatherWarningsData,
      { getLatestWarnings: () => latestWeatherWarningsData }
    );
    const rawRainfallData = fetchedRainfall || latestRainfallData;
    let effectiveRainfallData = rawRainfallData;
    let effectiveForecastData = latestForecastData;
    const isNonSomerset = activeCatchmentId && activeCatchmentId !== 'somerset';
    if (isNonSomerset && rawRainfallData) {
      const zoneSummary = rawRainfallData.catchments?.[activeCatchmentId] || null;
      const scopedStations = Array.isArray(rawRainfallData.stations)
        ? rawRainfallData.stations.filter(s => s && s.catchment === activeCatchmentId)
        : [];
      effectiveRainfallData = {
        ...rawRainfallData,
        rainfall_summary: dbData?.rainfall_summary || (zoneSummary ? {
          period: rawRainfallData.period || '24h',
          basin_1h_mean_mm: zoneSummary.mean_1h_mm,
          basin_6h_mean_mm: zoneSummary.mean_6h_mm,
          basin_24h_mean_mm: zoneSummary.mean_24h_mm,
          basin_48h_mean_mm: zoneSummary.mean_48h_mm,
          upland_peak_station: zoneSummary.peak_station,
          upland_peak_station_id: zoneSummary.peak_station_id,
          upland_peak_24h_mm: zoneSummary.peak_24h_mm,
          upland_peak_1h_mm: zoneSummary.peak_1h_mm,
          rate_category: zoneSummary.rate_category
        } : null),
        catchments: zoneSummary ? { [activeCatchmentId]: zoneSummary } : {},
        stations: scopedStations,
        catchment_saturation: null,
        catchment_wetness: null,
        radar: null
      };
      effectiveForecastData = null;
    } else if (rawRainfallData) {
      const somersetZoneSet = new Set(RAINFALL_ZONE_DISPLAY_ORDER);
      const scopedCatchments = {};
      for (const z of RAINFALL_ZONE_DISPLAY_ORDER) {
        if (rawRainfallData.catchments?.[z]) scopedCatchments[z] = rawRainfallData.catchments[z];
      }
      const scopedStations = Array.isArray(rawRainfallData.stations)
        ? rawRainfallData.stations.filter(s => s && somersetZoneSet.has(s.catchment))
        : [];
      effectiveRainfallData = {
        ...rawRainfallData,
        catchments: scopedCatchments,
        stations: scopedStations
      };
    }
    const fallbackSaturation = isNonSomerset
      ? null
      : (dbData?.catchment_saturation || statusFallbackData?.catchment_saturation || null);
    const fallbackCatchmentWetness = isNonSomerset
      ? null
      : (dbData?.catchment_wetness || statusFallbackData?.catchment_wetness || null);
    updateBasinRainHeaderBadge(effectiveRainfallData, dbData?.rainfall_summary || null, fallbackSaturation, fallbackCatchmentWetness);
    updateRainfallSummaryBanner(effectiveRainfallData, dbData?.rainfall_summary || null, fallbackSaturation, effectiveForecastData, {
      eaActiveCount: dbData?.ea_warnings?.active_count || 0,
      eaWarnings: latestActiveEAWarnings,
      activeEvents: Array.isArray(dbData?.active_events) ? dbData.active_events : [],
      hasUpstreamPrecursor: Boolean(latestWaveLag?.active_transits?.length > 0)
    }, fallbackCatchmentWetness);
    const dbMeasures = dbData ? dbData.measures : null;
    const sysTimestamps = dbData ? dbData.system_timestamps : null;
    const measuresSummary = dbData ? dbData.measures_summary : null;

    // Update telemetry freshness pill & sys health modal drawer
    if (sysTimestamps) {
      const eaReadingTime = sysTimestamps.latest_ea_reading_at ? new Date(sysTimestamps.latest_ea_reading_at) : new Date();
      const diffMs = Date.now() - eaReadingTime.getTime();
      const diffMins = Math.max(0, Math.floor(diffMs / 60000));
      
      let ageStr = `${diffMins} min ago`;
      if (diffMins < 1) ageStr = 'Just now';
      else if (diffMins >= 60) ageStr = `${(diffMins / 60).toFixed(1)} hrs ago`;
      latestTelemetryStale = diffMins > DEFAULT_TELEMETRY_OPS_STALE_MINUTES;
      latestSystemTimestamps = sysTimestamps;

      const eaPill = document.getElementById('ea-freshness-pill');
      if (eaPill) {
        applyFreshnessPill(eaPill, sysTimestamps.latest_ea_reading_at);
      }

      const modalEaTime = document.getElementById('modal-ea-time');
      const modalEaAge = document.getElementById('modal-ea-age');
      const modalDbTime = document.getElementById('modal-db-time');
      const modalClientTime = document.getElementById('modal-client-time');

      if (modalEaTime) modalEaTime.innerText = eaReadingTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      if (modalEaAge) modalEaAge.innerText = `Reading age: ${ageStr}`;
      if (modalDbTime) modalDbTime.innerText = new Date(sysTimestamps.db_synced_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      if (modalClientTime) modalClientTime.innerText = new Date(sysTimestamps.client_poll_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }

    // Populate station telemetry matrix in modal
    if (measuresSummary && Object.keys(measuresSummary).length > 0) {
      const matrixBody = document.getElementById('modal-station-matrix');
      if (matrixBody) {
        const registryByMeasure = new Map();
        for (const st of Object.values(STATION_REGISTRY)) {
          if (!st || !st.name) continue;
          const label = st.id ? `${st.name} (${st.id})` : st.name;
          if (st.measure_id) registryByMeasure.set(st.measure_id, label);
          if (Array.isArray(st.alt_measure_ids)) {
            for (const altId of st.alt_measure_ids) registryByMeasure.set(altId, label);
          }
        }
        for (const coastal of Object.values(COASTAL_GAUGE_BOUNDS)) {
          if (coastal && coastal.measure_id && coastal.name) {
            registryByMeasure.set(coastal.measure_id, coastal.id ? `${coastal.name} (${coastal.id})` : coastal.name);
          }
        }

        matrixBody.innerHTML = Object.entries(measuresSummary).map(([measureId, timeStr]) => {
          const name = registryByMeasure.get(measureId) || measureId;
          const time = timeStr ? new Date(timeStr) : null;
          const timeFormatted = time ? time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'N/A';
          const diffMins = time ? Math.max(0, Math.floor((Date.now() - time.getTime()) / 60000)) : 999;
          const ageFormatted = diffMins < 60 ? `${diffMins}m ago` : `${(diffMins/60).toFixed(1)}h ago`;
          const statusBadge = diffMins <= 120 ? 
            '<span class="badge freshness-fresh">🟢 FRESH</span>' : 
            (diffMins <= 360 ? '<span class="badge freshness-warning">🟡 LAGGING</span>' : '<span class="badge freshness-stale">🔴 STALE</span>');

          return `
            <tr>
              <td><strong>${escapeHTML(name)}</strong><br><small style="color:#64748b;">${escapeHTML(measureId)}</small></td>
              <td><code>${escapeHTML(timeFormatted)}</code></td>
              <td>${escapeHTML(ageFormatted)}</td>
              <td>${statusBadge}</td>
            </tr>
          `;
        }).join('');
      }
    }

    const effectiveWindowEndDate = (currentActiveRange === 'custom' && currentCustomRange?.toIso)
      ? new Date(currentCustomRange.toIso)
      : (dbData?.until
        ? new Date(dbData.until)
        : (dbData?.to ? new Date(dbData.to) : new Date()));

    // Populate Infrastructure Baseline & Spillway Crest Matrix in Modal
    const infraBody = document.getElementById('modal-infra-matrix');
    if (infraBody && hydroConfig && hydroConfig.moors) {
      const SPILLWAY_ROWS = [
        { name: "Hookbridge Spillway (River Tone ➔ Curry Moor)", config: hydroConfig.moors.curry_moor?.spillway, fallback: 7.45 },
        { name: "Athelney Spillway (Curry Moor ➔ Northmoor Cascade)", config: hydroConfig.moors.curry_moor?.athelney_spillway, fallback: 7.35 },
        { name: "Baltmoor Wall Defence (River Parrett ➔ Northmoor Overtopping)", config: hydroConfig.moors.northmoor?.spillway, fallback: 7.80 },
        { name: "Beer Wall / Allens Spillway (Greylake ➔ Sowy Relief)", config: hydroConfig.moors.northmoor?.beer_wall, fallback: 7.30 }
      ];
      infraBody.innerHTML = SPILLWAY_ROWS.map(item => {
        const crest = getActiveCrestHeight(item.config, effectiveWindowEndDate, item.fallback);
        const history = item.config?.crest_history || [];
        const latestEntry = history.length > 0 ? history[history.length - 1] : null;
        const scheme = latestEntry ? latestEntry.notes : 'EA Hydraulic Baseline';
        const dateWindow = latestEntry ? `${latestEntry.valid_from ? latestEntry.valid_from.substring(0, 4) : '1970'} – Present` : '1970 – Present';
        return `
          <tr>
            <td><strong>${escapeHTML(item.name)}</strong></td>
            <td><code style="color: #38bdf8; font-weight: 700;">${crest.toFixed(2)}m AOD</code></td>
            <td><span class="scheme-badge">${escapeHTML(scheme)}</span></td>
            <td><small style="color: #94a3b8;">${escapeHTML(dateWindow)}</small></td>
          </tr>
        `;
      }).join('');
    }

    // Seasonal Penning Regime Evaluation (Summer: April 15 - Oct 15 | Winter: Oct 16 - April 14)
    const regime = getSeasonalRegime(effectiveWindowEndDate);
    const isSummerRegime = regime.isSummer;

    // 1. Curry Moor Live Data (River Tone 52118 & Curry Moor 52127)
    const cmRiverReadings = (dbMeasures && dbMeasures["52118-level-stage-i-15_min-mAOD"]) || await fetchEAReadings("52118-level-stage-i-15_min-mAOD");
    const cmMoorReadings = (dbMeasures && dbMeasures["52127-level-stage-i-15_min-mAOD"]) || await fetchEAReadings("52127-level-stage-i-15_min-mAOD");

    const cmRiverLevel = getValidStageOrFallback(cmRiverReadings, STATION_REGISTRY['52118'].fallback_stage_mAOD);
    const cmMoorLevel = getValidStageOrFallback(cmMoorReadings, STATION_REGISTRY['52127'].fallback_stage_mAOD);

    // 2. Northmoor & Saltmoor Live Data (Baltmoor Wall Saltmoor 52158 & Northmoor Drain 52159)
    const nmRiverReadings = (dbMeasures && dbMeasures["52158-level-stage-i-15_min-mAOD"]) || await fetchEAReadings("52158-level-stage-i-15_min-mAOD");
    const nmMoorReadings = (dbMeasures && dbMeasures["52159-level-stage-i-15_min-mAOD"]) || await fetchEAReadings("52159-level-stage-i-15_min-mAOD");

    const nmRiverLevel = getValidStageOrFallback(nmRiverReadings, STATION_REGISTRY['52158'].fallback_stage_mAOD);
    const nmMoorLevel = getValidStageOrFallback(nmMoorReadings, STATION_REGISTRY['52159'].fallback_stage_mAOD);

    // 3. Monk's Leaze / Sowy Relief Channel Live Data (52233 Upstream, 52234 Downstream Sowy & 52157 Beer Wall Greylake)
    const monksUpReadings = (dbMeasures && dbMeasures["52233-level-stage-i-15_min-mAOD"]) || await fetchEAReadings("52233-level-stage-i-15_min-mAOD");
    const monksDownReadings = (dbMeasures && dbMeasures["52234-level-downstage-i-15_min-mAOD"]) || await fetchEAReadings("52234-level-downstage-i-15_min-mAOD");
    const beerWallReadings = (dbMeasures && dbMeasures["52157-level-stage-i-15_min-mAOD"]) || await fetchEAReadings("52157-level-stage-i-15_min-mAOD");

    const monksUpLevel = getValidStageOrFallback(monksUpReadings, STATION_REGISTRY['52233'].fallback_stage_mAOD);
    const monksDownLevel = getValidStageOrFallback(monksDownReadings, STATION_REGISTRY['52234'].fallback_stage_mAOD);
    const beerWallLevel = getValidStageOrFallback(beerWallReadings, STATION_REGISTRY['52157'].fallback_stage_mAOD);

    // 4. Dunball Outfall Live Data (E9094 Inland & 52163 Sea Tidal)
    const dunballInlandReadings = (dbMeasures && dbMeasures["E9094-level-stage-i-15_min-mAOD"]) || await fetchEAReadings("E9094-level-stage-i-15_min-mAOD");
    const seaReadings = (dbMeasures && dbMeasures["52163-level-tidal_level-i-15_min-mAOD"]) || await fetchEAReadings("52163-level-tidal_level-i-15_min-mAOD");

    const dunballInland = getValidStageOrFallback(dunballInlandReadings, STATION_REGISTRY['E9094'].fallback_stage_mAOD);
    const dunballSea = getValidStageOrFallback(seaReadings, STATION_REGISTRY['52163'].fallback_stage_mAOD);

    // 5. Langport Confluence & Pumping Drain Live Data (River Yeo 52120, Longload Main Drain 52152, River Isle 52153, West Sedgemoor PS Sump 52155)
    const huishReadings = (dbMeasures && dbMeasures["52120-level-stage-i-15_min-mASD"]) || await fetchEAReadings("52120-level-stage-i-15_min-mASD");
    const huishDrainReadings = (dbMeasures && dbMeasures["52152-level-stage-i-15_min-mASD"]) || await fetchEAReadings("52152-level-stage-i-15_min-mASD");
    const midelneyReadings = (dbMeasures && dbMeasures["52153-level-stage-i-15_min-mASD"]) || await fetchEAReadings("52153-level-stage-i-15_min-mASD");
    const westSedgemoorSumpReadings = (dbMeasures && dbMeasures["52155-level-sump_level-i-15_min-mAOD"]) || await fetchEAReadings("52155-level-sump_level-i-15_min-mAOD");

    const huishDatum = STATION_REGISTRY['52120']?.datum_offset_mAOD ?? GAUGE_DATUMS['52120'];
    const huishDrainDatum = STATION_REGISTRY['52152']?.datum_offset_mAOD ?? GAUGE_DATUMS['52152'];
    const midelneyDatum = STATION_REGISTRY['52153']?.datum_offset_mAOD ?? GAUGE_DATUMS['52153'];
    const huishDefaultStage = (STATION_REGISTRY['52120']?.fallback_stage_mAOD ?? 6.68) - huishDatum;
    const huishDrainDefaultStage = (STATION_REGISTRY['52152']?.fallback_stage_mAOD ?? 6.28) - huishDrainDatum;
    const midelneyDefaultStage = (STATION_REGISTRY['52153']?.fallback_stage_mAOD ?? 6.60) - midelneyDatum;
    const huishRaw = getValidStageOrFallback(huishReadings, huishDefaultStage);
    const huishDrainRaw = getValidStageOrFallback(huishDrainReadings, huishDrainDefaultStage);
    const midelneyRaw = getValidStageOrFallback(midelneyReadings, midelneyDefaultStage);
    const huishLevel = Number((huishRaw + huishDatum).toFixed(2));
    const huishDrainLevel = Number((huishDrainRaw + huishDrainDatum).toFixed(2));
    const midelneyLevel = Number((midelneyRaw + midelneyDatum).toFixed(2));
    const westSedgemoorSumpLevel = getValidStageOrFallback(westSedgemoorSumpReadings, STATION_REGISTRY['52155']?.fallback_stage_mAOD ?? 4.64);

    // Station Freshness Evaluations [Issue #14: Ban Zombie Gauges]
    // In historical custom date-range mode (#116), evaluate freshness relative to the window end
    // rather than Date.now() so past archive windows do not falsely show "SENSOR OFFLINE (1100h old)".
    const freshnessNowMs = (currentActiveRange === 'custom' && currentCustomRange?.toIso)
      ? Math.min(Date.now(), Date.parse(currentCustomRange.toIso) || Date.now())
      : Date.now();
    const cmRiverFreshness = evaluateStationFreshness(cmRiverReadings, { fallbackLabel: 'River Tone 52118 Baseline', stationId: '52118', nowMs: freshnessNowMs });
    const cmMoorFreshness = evaluateStationFreshness(cmMoorReadings, { fallbackLabel: 'Curry Moor 52127 Baseline', stationId: '52127', nowMs: freshnessNowMs });
    const cmIsStale = cmRiverFreshness.isStale || cmMoorFreshness.isStale;
    const cmStaleInfo = cmRiverFreshness.isStale ? cmRiverFreshness : (cmMoorFreshness.isStale ? cmMoorFreshness : null);

    const nmRiverFreshness = evaluateStationFreshness(nmRiverReadings, { fallbackLabel: 'Baltmoor Wall 52158 Baseline', stationId: '52158', nowMs: freshnessNowMs });
    const nmMoorFreshness = evaluateStationFreshness(nmMoorReadings, { fallbackLabel: 'Northmoor 52159 Baseline', stationId: '52159', nowMs: freshnessNowMs });
    const nmIsStale = nmRiverFreshness.isStale || nmMoorFreshness.isStale;
    const nmStaleInfo = nmRiverFreshness.isStale ? nmRiverFreshness : (nmMoorFreshness.isStale ? nmMoorFreshness : null);

    const athelneyIsStale = cmMoorFreshness.isStale || nmMoorFreshness.isStale;
    const athelneyStaleInfo = cmMoorFreshness.isStale ? cmMoorFreshness : (nmMoorFreshness.isStale ? nmMoorFreshness : null);

    const monksUpFreshness = evaluateStationFreshness(monksUpReadings, { fallbackLabel: 'Monk\'s Leaze 52233 Baseline', stationId: '52233', nowMs: freshnessNowMs });
    const monksDownFreshness = evaluateStationFreshness(monksDownReadings, {
      fallbackLabel: 'Monk\'s Leaze 52234 Baseline',
      stationId: '52234',
      extendedFlatlineHours: latestStationFlatlineHours['52234'],
      nowMs: freshnessNowMs
    });
    const beerWallFreshness = evaluateStationFreshness(beerWallReadings, { fallbackLabel: 'Beer Wall 52157 Baseline', stationId: '52157', nowMs: freshnessNowMs });
    const beerWallRates = computeStageRates(beerWallReadings);
    const sowyIsStale = monksUpFreshness.isStale || monksDownFreshness.isStale;
    const sowyStaleInfo = monksUpFreshness.isStale ? monksUpFreshness : (monksDownFreshness.isStale ? monksDownFreshness : null);

    const dunballInlandFreshness = evaluateStationFreshness(dunballInlandReadings, { fallbackLabel: 'Dunball Inland E9094 Baseline', stationId: 'E9094', nowMs: freshnessNowMs });
    const dunballSeaFreshness = evaluateStationFreshness(seaReadings, { fallbackLabel: 'Dunball Sea 52163 Baseline', stationId: '52163', nowMs: freshnessNowMs });
    const dunballIsStale = dunballInlandFreshness.isStale || dunballSeaFreshness.isStale;
    const dunballStaleInfo = dunballInlandFreshness.isStale ? dunballInlandFreshness : (dunballSeaFreshness.isStale ? dunballSeaFreshness : null);

    const huishFreshness = evaluateStationFreshness(huishReadings, { fallbackLabel: 'Huish 52120 Baseline', stationId: '52120', nowMs: freshnessNowMs });
    const huishDrainFreshness = evaluateStationFreshness(huishDrainReadings, { fallbackLabel: 'Longload Drain 52152 Baseline', stationId: '52152', nowMs: freshnessNowMs });
    const midelneyFreshness = evaluateStationFreshness(midelneyReadings, { fallbackLabel: 'Midelney 52153 Baseline', stationId: '52153', nowMs: freshnessNowMs });
    const westSedgemoorSumpFreshness = evaluateStationFreshness(westSedgemoorSumpReadings, { fallbackLabel: 'West Sedgemoor Sump 52155 Baseline', stationId: '52155', nowMs: freshnessNowMs });
    const confluenceIsStale = huishFreshness.isStale || midelneyFreshness.isStale;
    const confluenceStaleInfo = huishFreshness.isStale ? huishFreshness : (midelneyFreshness.isStale ? midelneyFreshness : null);

    stationFreshnessById.set('52157', beerWallFreshness);
    stationFreshnessById.set('52234', monksDownFreshness);
    stationFreshnessById.set('52120', huishFreshness);
    stationFreshnessById.set('52152', huishDrainFreshness);
    stationFreshnessById.set('52153', midelneyFreshness);
    stationFreshnessById.set('52155', westSedgemoorSumpFreshness);

    const serverTrajectories = dbData?.trajectories || null;
    const traj52127 = serverTrajectories?.['52127'] || computeTrajectoryMetrics(cmMoorReadings, { stationId: '52127', freshness: cmMoorFreshness });
    const traj52159 = serverTrajectories?.['52159'] || computeTrajectoryMetrics(nmMoorReadings, { stationId: '52159', freshness: nmMoorFreshness });
    const traj52152 = serverTrajectories?.['52152'] || computeTrajectoryMetrics(huishDrainReadings, { stationId: '52152', freshness: huishDrainFreshness });
    const traj52155 = serverTrajectories?.['52155'] || computeTrajectoryMetrics(westSedgemoorSumpReadings, { stationId: '52155', freshness: westSedgemoorSumpFreshness });
    const huishCutoffMargin = dbData?.huish_cutoff_margin || evaluateHuishCutoffMargin(huishReadings, { stageMAOD: huishLevel });
    const monksClyseHeadroom = dbData?.monks_clyse_headroom || evaluateMonksClyseHeadroom({
      '52233-level-stage-i-15_min-mAOD': monksUpReadings,
      '52234-level-downstage-i-15_min-mAOD': monksDownReadings
    });

    let effectiveWaveLag = dbData?.wave_lag || statusFallbackData?.wave_lag || latestWaveLag || null;
    if (!effectiveWaveLag) {
      const waveMeasures = dbMeasures ? { ...dbMeasures } : {};
      const ensureWaveMeasure = async (sid, existingArr) => {
        const mId = STATION_REGISTRY[sid]?.measure_id;
        if (!mId) return;
        if (Array.isArray(existingArr) && existingArr.length > 0) {
          waveMeasures[mId] = existingArr;
          return;
        }
        if (!waveMeasures[mId]) {
          const fetched = await fetchEAReadings(mId);
          if (fetched) waveMeasures[mId] = fetched;
        }
      };
      await Promise.all([
        ensureWaveMeasure('52118', cmRiverReadings),
        ensureWaveMeasure('52233', monksUpReadings),
        ensureWaveMeasure('52120', huishReadings),
        ensureWaveMeasure('52153', midelneyReadings),
        ...['52108', '52109', '52162', '52116', '52119'].map(id => ensureWaveMeasure(id, null))
      ]);
      effectiveWaveLag = evaluateWaveLag(waveMeasures, {
        catchmentSaturation: fallbackSaturation,
        tidalIntelligence: latestTidalIntelligence,
        trajectories: {
          ...(serverTrajectories || {}),
          '52127': traj52127,
          '52159': traj52159,
          '52152': traj52152,
          '52155': traj52155
        }
      });
      latestWaveLag = effectiveWaveLag;
    }

    // Build trend histories according to selected lookback period (24h, 7d, 30d, 90d, custom)
    // preserving null outage gaps and peak/trough extrema ([RULE-HUM-01], Gate 3 AMEND-H4)
    const rangeLimitMap = { '24h': 96, '7d': 672, '30d': 2880, '90d': 8640, 'custom': 8640 };
    const maxLimit = rangeLimitMap[currentActiveRange] || 96;

    const extractHistory = (items, datum = 0) => {
      if (!items || !Array.isArray(items) || items.length === 0) return [];
      const validDatum = Number.isFinite(datum) ? datum : 0;
      let sliced = items
        .filter(i => i && (i.value === null || (typeof i.value === 'number' && Number.isFinite(i.value))))
        .slice(0, maxLimit)
        .map(i => ({
          dateTime: i.dateTime,
          value: i.value === null ? null : Number((i.value + validDatum).toFixed(3))
        }));
      if (sliced.length > 400) {
        const bucketMs = currentActiveRange === '90d' || currentActiveRange === 'custom'
          ? 3 * 60 * 60 * 1000
          : 60 * 60 * 1000;
        sliced = downsampleReadingsMinMax(sliced, bucketMs);
      }
      return sliced
        .map(i => ({ value: i.value, time: i.dateTime }))
        .reverse();
    };
    const cmRiverHistory = extractHistory(cmRiverReadings);
    const cmMoorHistory = extractHistory(cmMoorReadings);
    const nmRiverHistory = extractHistory(nmRiverReadings);
    const nmMoorHistory = extractHistory(nmMoorReadings);
    const monksUpHistory = extractHistory(monksUpReadings);
    const monksDownHistory = extractHistory(monksDownReadings);
    const beerWallHistory = extractHistory(beerWallReadings);
    const inlandHistory = extractHistory(dunballInlandReadings);
    const seaHistory = extractHistory(seaReadings);
    const huishHistory = extractHistory(huishReadings, huishDatum);
    const huishDrainHistory = extractHistory(huishDrainReadings, huishDrainDatum);
    const midelneyHistory = extractHistory(midelneyReadings, midelneyDatum);
    const westSedgemoorSumpHistory = extractHistory(westSedgemoorSumpReadings);

    // 6. Upstream Yeo/Cam/Wriggle/Isle Feeder Gauges & 52125 West Sedgemoor PS River-Side (Issue #90)
    const loadRegisteredGauge = async (stationId) => {
      const reg = STATION_REGISTRY[stationId];
      const measureId = reg?.measure_id;
      const readings = (dbMeasures && measureId && dbMeasures[measureId]) || (measureId ? await fetchEAReadings(measureId) : null);
      const isRel = reg?.datum_offset_mAOD === null || Boolean(reg?.is_relative_datum);
      const datum = isRel ? 0 : (reg?.datum_offset_mAOD ?? GAUGE_DATUMS[stationId] ?? 0);
      const fallbackRaw = isRel
        ? (reg?.fallback_stage_local_m ?? 0)
        : ((reg?.fallback_stage_mAOD ?? 0) - datum);
      const rawVal = getValidStageOrFallback(readings, fallbackRaw);
      const value = Number((rawVal + datum).toFixed(2));
      const freshness = evaluateStationFreshness(readings, { fallbackLabel: `${reg?.name || stationId} Baseline`, stationId });
      stationFreshnessById.set(stationId, freshness);
      const history = extractHistory(readings, datum);
      return { id: stationId, reg, isRel, unit: isRel ? (reg?.stage_unit || 'm') : 'm AOD', value, freshness, history };
    };
    const [
      feeder52121,
      feeder52117,
      feeder52112,
      feeder52113,
      feeder52130,
      feeder52115,
      feeder52114,
      parrett52125
    ] = await Promise.all(['52121', '52117', '52112', '52113', '52130', '52115', '52114', '52125'].map(loadRegisteredGauge));
    const yeoIsleFeederGauges = [feeder52121, feeder52117, feeder52112, feeder52113, feeder52130, feeder52115, feeder52114].map(g => ({
      name: g.reg?.name || g.id,
      id: g.id,
      value: g.isRel ? `${g.value.toFixed(2)} ${g.unit} (local depth)` : `${g.value.toFixed(2)}m AOD`,
      relBadge: g.isRel ? 'REL • No mAOD' : null,
      history: g.history,
      color: g.freshness.isStale ? '#f59e0b' : '#38bdf8',
      link: g.reg?.govuk_link || `https://environment.data.gov.uk/flood-monitoring/id/stations/${g.id}.html`,
      staleTag: g.freshness.isStale ? (g.freshness.isOffline ? '⚠️ OFFLINE' : `⚠️ STALE (${g.freshness.ageHours}h)`) : null
    }));

  const openDrawers = new Set(
    Array.from(container.querySelectorAll('.moor-card'))
      .filter(c => c.id && c.querySelector('.drawer-content.open'))
      .map(c => c.id)
  );
  const nextCards = document.createDocumentFragment();

  const evals = [];
  const hasTidalOutfallForGlobal = hydroConfig?.status_rollup
    ? (hydroConfig.status_rollup.tidal_outfall !== null && hydroConfig.status_rollup.has_tidal_outfall !== false)
    : (activeCatchmentId === 'somerset');
  let isTideLocked = hasTidalOutfallForGlobal ? (dunballSea >= dunballInland) : false;

  // Progressive Disclosure: Sourced active event sessions [RULE-ENT-01] & Visual Evidence Catalog [Issue #24]
  const { events: recentEvents, timeline: serverTimeline, payload: timelinePayload } = await fetchUnifiedTimelineFromDB({
    window: activeTimelineWindow,
    minSeverity: activeTimelineFilter === 'context' ? 1 : 2,
    patch: activePatchId,
    limit: activeTimelineWindow === 'all' ? 100 : 50
  });
  const activeEventsMap = new Map();
  const evidenceByAsset = new Map();

  for (const ev of recentEvents) {
    if (ev && ev.asset_id && ev.camera_evidence && !evidenceByAsset.has(ev.asset_id)) {
      evidenceByAsset.set(ev.asset_id, ev);
    }
  }
  if (Array.isArray(dbData?.active_events)) {
    for (const ev of dbData.active_events) {
      activeEventsMap.set(ev.asset_id, ev);
      if (ev && ev.asset_id && ev.camera_evidence) {
        evidenceByAsset.set(ev.asset_id, ev);
      }
    }
  }

  const allCatalogEvents = [...recentEvents];
  if (Array.isArray(dbData?.active_events)) {
    for (const activeEv of dbData.active_events) {
      if (activeEv && !allCatalogEvents.some(e => e && e.id === activeEv.id)) {
        allCatalogEvents.unshift(activeEv);
      }
    }
  }
  setCameraEventsCatalog(allCatalogEvents);

  const unifiedTimelineItems = Array.isArray(serverTimeline) && serverTimeline.length > 0
    ? [...serverTimeline]
    : [...allCatalogEvents];
  if (Array.isArray(dbData?.active_events)) {
    for (const activeEv of dbData.active_events) {
      if (activeEv && !unifiedTimelineItems.some(e => e && e.id === activeEv.id)) {
        unifiedTimelineItems.unshift({
          ...activeEv,
          item_kind: 'telemetry_event',
          category: 'physical',
          timestamp: activeEv.start_time
        });
      }
    }
  }

  // Dedicated Community Roads & Access Summary Bridge Banner [Issue #12 / Roads Carve-Out]
  const roadData = dbData?.roads || evaluateRoadNetwork(dbMeasures || {}, activeEventsMap, { catchmentId: activeCatchmentId });
  latestDbData = dbData;
  latestRoadData = roadData;
  updateRoadStatusSummaryBanner(roadData);

  // Official EA Flood Warnings Header Banner & Per-Card Briefing Badges [Issue #55]
  updateEAWarningSummaryBanner(dbData?.ea_warnings, {
    catchmentName: activeCatchmentId === 'somerset' ? 'Somerset Catchment' : (hydroConfig?.name || 'Catchment')
  });
  if ((dbData?.ea_warnings?.active_count || 0) <= 0) {
    latestActiveEAWarnings = [];
  } else {
    try {
      const warnRes = await fetch('/api/warnings?status=ACTIVE');
      if (warnRes.ok) {
        const warnPayload = await warnRes.json();
        const allActiveWarnings = Array.isArray(warnPayload?.warnings) ? warnPayload.warnings : [];
        const allowedAreas = Array.isArray(hydroConfig?.ea_flood_areas) ? new Set(hydroConfig.ea_flood_areas) : null;
        latestActiveEAWarnings = allowedAreas
          ? allActiveWarnings.filter(w => w && allowedAreas.has(w.target_area_notation))
          : allActiveWarnings;
      }
    } catch {
      // Preserve last known active warnings on transient fetch failure
    }
  }

  const athelneyConfig = hydroConfig?.moors?.curry_moor?.athelney_spillway;
  const athelneyCrest = getActiveCrestHeight(athelneyConfig, effectiveWindowEndDate, 7.35);
  const athelneySpillway = evaluateAthelneySpillway(cmMoorLevel, athelneyCrest);

  const cardCtx = {
    hydroConfig,
    effectiveWindowEndDate,
    regime,
    isSummerRegime,
    dbData,
    activeEventsMap,
    evidenceByAsset,
    effectiveWaveLag,
    latestTidalIntelligence,
    athelneyConfig,
    athelneyCrest,
    athelneySpillway,
    evals,
    setTideLocked: (val) => { isTideLocked = val; },
    telemetry: {
      cmRiverReadings, cmMoorReadings, cmRiverLevel, cmMoorLevel,
      cmRiverHistory, cmMoorHistory,
      cmRiverFreshness, cmMoorFreshness, cmIsStale, cmStaleInfo,
      nmRiverReadings, nmRiverLevel, nmMoorLevel,
      nmRiverHistory, nmMoorHistory,
      nmRiverFreshness, nmMoorFreshness, nmIsStale, nmStaleInfo,
      athelneyIsStale, athelneyStaleInfo,
      monksUpLevel, monksDownLevel, beerWallReadings, beerWallLevel,
      monksUpHistory, monksDownHistory, beerWallHistory,
      monksUpFreshness, monksDownFreshness, beerWallFreshness, sowyIsStale, sowyStaleInfo,
      dunballInland, dunballSea, inlandHistory, seaHistory,
      dunballInlandFreshness, dunballSeaFreshness, dunballIsStale, dunballStaleInfo,
      huishReadings, huishLevel, huishDrainLevel, midelneyLevel,
      huishHistory, huishDrainHistory, midelneyHistory,
      huishFreshness, huishDrainFreshness, midelneyFreshness, confluenceIsStale, confluenceStaleInfo,
      parrett52125, westSedgemoorSumpLevel, westSedgemoorSumpHistory, westSedgemoorSumpFreshness,
      yeoIsleFeederGauges,
      traj52127, traj52159, traj52152, traj52155,
      huishCutoffMargin, monksClyseHeadroom,
      dbMeasures,
      freshnessNowMs,
      extractHistory
    },
    ui: {
      renderHeroSpillwayBanner,
      createMoorCard,
      createMoorFallbackCard,
      renderWaveTransitCardHtml,
      renderPumpTriggerGauge,
      renderSluiceOperationalGauge,
      getSluiceHeroStateText,
      renderSingleSparkline,
      renderDualSparkline,
      getPumpEvaluation,
      getPumpTriggerDelta,
      buildOverviewTrajectoryPill,
      buildHuishCutoffPill,
      buildMonksHeadroomPill
    }
  };

  renderCatchmentDashboardCards(
    hydroConfig?.dashboard_cards || FALLBACK_SOMERSET_DASHBOARD_CARDS,
    cardCtx,
    nextCards
  );

  // Render Chronological Activity, EA Alerts & Visual Evidence Ledger [Issue #24 / Issue #91 / Issue #101]
  nextCards.appendChild(renderEventsTimeline(unifiedTimelineItems, timelinePayload));

  // Atomically swap rendered cards after all async fetches complete so #cards-container never collapses to 0px mid-scroll
  if (typeof container.replaceChildren === 'function') {
    container.replaceChildren(nextCards);
  } else {
    container.innerHTML = '';
    container.appendChild(nextCards);
  }
  applyPatchFilterToCards(container);
  syncMyPatchUiState();

  // Restore any technical telemetry drawers that were open prior to the 60s re-render
  openDrawers.forEach((cardId) => {
    const cardEl = document.getElementById(cardId);
    const drawer = cardEl?.querySelector('.drawer-content');
    if (drawer) drawer.classList.add('open');
  });

  // Global Status Banner Render [RULE-PAR-01]
  const eaSummaryForGlobal = dbData?.ea_warnings || (Array.isArray(latestActiveEAWarnings) && latestActiveEAWarnings.length > 0
    ? {
        active_count: latestActiveEAWarnings.length,
        has_severe_warning: latestActiveEAWarnings.some(w => Number(w?.severity_level) === 1),
        has_flood_warning: latestActiveEAWarnings.some(w => Number(w?.severity_level) === 2),
        has_flood_alert: latestActiveEAWarnings.some(w => Number(w?.severity_level) === 3)
      }
    : null);
  const rollupBanner = hydroConfig?.status_rollup?.nominal_banner
    || (hydroConfig?.status_rollup?.nominal_label ? `SYSTEM SECURE — ${hydroConfig.status_rollup.nominal_label}` : undefined);
  const globalStat = aggregateGlobalStatus(evals, isTideLocked, eaSummaryForGlobal, {
    hasTidalOutfall: hasTidalOutfallForGlobal,
    nominalBanner: rollupBanner,
    normalScopeLabel: hydroConfig?.status_rollup?.normal_scope_label
  });
  const counterPillElem = document.getElementById('counter-pill');
  if (counterPillElem) counterPillElem.innerText = globalStat.counterPill;

  const alertBannerElem = document.getElementById('alert-banner');
  if (alertBannerElem) {
    alertBannerElem.innerText = globalStat.bannerText;
    const topSev = globalStat.topSeverity ?? 5;
    if (topSev <= 2) {
      alertBannerElem.className = 'alert-banner banner-critical';
    } else if (topSev === 3 || topSev === 4) {
      alertBannerElem.className = 'alert-banner banner-alert';
    } else {
      alertBannerElem.className = 'alert-banner banner-secure';
    }
  }

  const now = new Date();
  const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const updatedPill = document.getElementById('updated-at-pill');
  if (updatedPill) {
    updatedPill.innerHTML = `⏱️ Synced ${timeStr}`;
  }

  // Update print situation header timestamp
  const printTimeEl = document.getElementById('print-time-stamp');
  if (printTimeEl) {
    printTimeEl.textContent = new Date().toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
  }

  // Bind synchronized crosshair & tooltip event listeners across all cards
  bindSparklineEvents(container);

  // Smooth-scroll and focus target card once per URL hash (Issue #17 Deep Linking)
  if (typeof window !== 'undefined' && window.location && window.location.hash && window.location.hash !== lastHandledHash) {
    try {
      const hashTarget = document.querySelector(window.location.hash);
      if (hashTarget) {
        lastHandledHash = window.location.hash;
        hashTarget.scrollIntoView({ behavior: 'smooth' });
        hashTarget.focus();
      }
    } catch (e) {
      // Ignore invalid selector in hash
    }
  }
  } finally {
    isRefreshing = false;
    refreshController.isRefreshing = false;
    if (refreshBtn) refreshBtn.setAttribute('aria-busy', 'false');
    updateCountdownDisplay();
  }
}

/**
 * Creates an accessible fallback card when moor telemetry is offline or corrupted [WP 1.4]
 */
export function createMoorFallbackCard(opts) {
  const card = document.createElement('article');
  card.className = 'moor-card card-fallback';
  card.setAttribute('role', 'alert');
  card.setAttribute('tabindex', '0');
  card.setAttribute('aria-label', `${opts.title || 'Moor Station'} Telemetry Offline`);
  if (opts.cardId) card.id = opts.cardId;
  else if (opts.stationId) card.id = `card-${opts.stationId}`;
  card.style.minHeight = '280px';

  const fallbackCardId = opts.cardId || (opts.stationId ? `card-${opts.stationId}` : '');
  const fallbackEaWarningStripHtml = buildCardEAWarningStripHtml(fallbackCardId, opts.eaWarnings || latestActiveEAWarnings);

  card.innerHTML = `
    <div class="moor-card-header">
      <div class="moor-title-group">
        <span class="card-icon" aria-hidden="true">⚠️</span>
        <h3 class="moor-title">${escapeHTML(opts.title || 'Station Telemetry')}</h3>
      </div>
      <div class="status-pill status-alert">⚠️ TELEMETRY OFFLINE</div>
    </div>
    ${fallbackEaWarningStripHtml}
    <div class="card-fallback-body">
      <p class="card-fallback-text"><strong>Data Degraded:</strong> Real-time sensor readings for this station could not be processed safely or telemetry is currently offline.</p>
      <div class="card-fallback-links">
        <p>For verified flood warnings and travel conditions, please consult:</p>
        <div class="fallback-links-group">
          <a href="https://www.travelsomerset.co.uk" target="_blank" rel="noopener noreferrer" class="fallback-link">🚗 Travel Somerset ↗</a>
          <a href="https://check-for-flooding.service.gov.uk" target="_blank" rel="noopener noreferrer" class="fallback-link">🌊 GOV.UK Flood Warnings ↗</a>
        </div>
      </div>
    </div>
  `;
  return card;
}

const dashboardStaffGaugeState = new Map();
const stationFreshnessById = new Map();
const boundStaffGaugeContainers = new WeakSet();
let latestActiveEAWarnings = [];

/** Clears cached dashboard staff-gauge panel state (intended for test isolation). */
export function resetDashboardStaffGaugeState() {
  dashboardStaffGaugeState.clear();
  stationFreshnessById.clear();
}

export function buildOverviewTrajectoryPill(labelPrefix, traj) {
  if (!traj) return null;
  const tone = traj.badge_tone || 'slate';
  const className = `trajectory-pill trajectory-pill--${tone}`;
  if (traj.suppressed) {
    return {
      className,
      html: `<strong>${escapeHTML(labelPrefix)}:</strong> ${escapeHTML(traj.label)}`,
      tooltip: `📍 ${traj.detail || 'Rate & runway paused while reading is frozen'}`
    };
  }
  const runwayHtml = traj.runway
    ? ` <span class="trajectory-runway-inline">${escapeHTML(traj.runway.label)} <span class="trajectory-runway-disclaimer">(linear rate estimate, not a flood forecast)</span></span>`
    : '';
  const bandHtml = traj.observed_drawdown_band
    ? ` <span class="trajectory-band-inline">(Jan–Feb median ${traj.observed_drawdown_band.median_cm_per_hr.toFixed(2)} cm/h)</span>`
    : '';
  const tooltipParts = [traj.detail];
  if (traj.runway) tooltipParts.push(`${traj.runway.label} (linear rate estimate, not a flood forecast)`);
  if (traj.observed_drawdown_band) tooltipParts.push(traj.observed_drawdown_band.comparison_note);
  return {
    className,
    html: `<strong>${escapeHTML(labelPrefix)}:</strong> ${escapeHTML(traj.label)}${runwayHtml}${bandHtml}`,
    tooltip: `📍 ${tooltipParts.filter(Boolean).join(' • ')}`
  };
}

export function buildHuishCutoffPill(cutoffMargin) {
  if (!cutoffMargin) return null;
  const tone = cutoffMargin.suppressed
    ? 'slate'
    : (cutoffMargin.is_cutoff || (typeof cutoffMargin.closing_rate_cm_per_hr === 'number' && cutoffMargin.closing_rate_cm_per_hr >= 1.0 && typeof cutoffMargin.headroom_m === 'number' && cutoffMargin.headroom_m <= 0.50)
      ? 'amber'
      : (typeof cutoffMargin.closing_rate_cm_per_hr === 'number' && cutoffMargin.closing_rate_cm_per_hr >= 1.0 ? 'amber_slate' : 'sky'));
  const hasRunway = !cutoffMargin.suppressed && typeof cutoffMargin.runway_hours === 'number' && Number.isFinite(cutoffMargin.runway_hours);
  const disclaimerHtml = hasRunway
    ? ' <span class="trajectory-runway-disclaimer">(linear rate estimate, not a flood forecast)</span>'
    : '';
  const tooltipRunwayNote = hasRunway ? ' (linear rate estimate, not a flood forecast).' : '.';
  return {
    className: `trajectory-pill trajectory-pill--${tone}`,
    html: `<strong>8.20m Cut-Off Headroom (52120):</strong> ${escapeHTML(cutoffMargin.status_label)}${disclaimerHtml}`,
    tooltip: `📍 ${cutoffMargin.provenance_note}${tooltipRunwayNote} Rate & runway pause automatically if sensor is frozen or stale.`
  };
}

export function buildMonksHeadroomPill(clyseHeadroom, downFreshness = null) {
  if (!clyseHeadroom) return null;
  if (clyseHeadroom.suppressed) {
    const isFrozen = downFreshness?.isFlatlined || String(clyseHeadroom.suppression_reason || '').includes('FLATLINED');
    const staticText = (downFreshness?.isFlatlined && downFreshness?.flatlineHours)
      ? `❄️ SENSOR FROZEN (52234 Static • >${downFreshness.flatlineHours}h)`
      : `❄️ ${clyseHeadroom.status_label}`;
    return {
      className: 'trajectory-pill trajectory-pill--slate',
      html: `<strong>Monk's Leaze Headroom (52233–52234):</strong> ${escapeHTML(isFrozen ? staticText : clyseHeadroom.status_label)}`,
      tooltip: '📍 Rate, runway & water level difference alerts (52233−52234) are paused while 52234 is static, stale, or offline.'
    };
  }
  const tone = clyseHeadroom.shrinkage_warning ? 'amber' : 'sky';
  return {
    className: `trajectory-pill trajectory-pill--${tone}`,
    html: `<strong>Monk's Leaze Headroom (52233–52234):</strong> ${escapeHTML(clyseHeadroom.status_label)}`,
    tooltip: `📍 Differential head (Δh = 52233 − 52234) tracks closing margin before THROTTLED (Δh < ${clyseHeadroom.min_delta_h_m.toFixed(2)}m) or REVERSE_LOCK.`
  };
}

function renderWaveTransitDetails(spine) {
  if (!spine || !spine.summary_text) return '';
  const etaPart = formatWaveEtaText(spine);
  const archiveText = spine.archive_context?.summary_text || null;
  const wideningNote = spine.lag_window?.storage_widening_note || null;

  return `
    <p class="wave-transit-summary">${escapeHTML(spine.summary_text)}</p>
    ${etaPart ? `<div class="wave-transit-eta">${escapeHTML(etaPart)}</div>` : ''}
    ${archiveText ? `<div class="wave-transit-archive">📊 ${escapeHTML(archiveText)}</div>` : ''}
    ${wideningNote ? `<div class="wave-transit-note">ℹ️ ${escapeHTML(wideningNote)}</div>` : ''}
    <div class="wave-transit-disclaimer">Observational timing &amp; archive base-rates — not a flood forecast.</div>
  `;
}

/**
 * Renders the Issue #94 Observational Upstream Wave-Lag strip between `.narrative-text`
 * and `.infra-footer` (above #92 trajectory pills). Zero predicted mAOD peaks, zero cumecs,
 * and displays the P65 river baseflow regime label (never "Sponge").
 */
export function renderWaveTransitCardHtml(waveLag, cardId) {
  if (!waveLag || typeof waveLag !== 'object') return '';

  let groundLabel = waveLag.regime_selector?.ground_label || 'Baseflow: Unknown';
  const spines = waveLag.spines || {};
  const convergence = waveLag.langport_convergence || null;
  const secondWave = waveLag.second_wave || null;
  const tideCollision = waveLag.tide_lock_collision || null;
  const relief = waveLag.relief_on_the_way || null;

  const badgeChips = [];
  let variant = 'muted';
  let titleText = '🌊 Upstream Wave Watch';
  let bodyHtml = '';
  let linkStationId = null;

  if (cardId === 'card-52118') {
    const sBishops = spines['52162->52118'];
    const sHalse = spines['52108->52109'];
    const toneRelief = relief?.by_spine?.tone;
    const toneReload = secondWave?.by_spine?.tone;
    const toneReloadGauges = (secondWave?.reloading_gauges || []).filter(g => g.spine_group === 'tone');

    linkStationId = '52162';
    if (toneRelief?.active) {
      badgeChips.push({ tone: 'emerald', text: '🟢 Relief on the Way (River Tone)' });
      variant = 'emerald';
    }
    if (toneReload) {
      const reloadNames = toneReloadGauges.map(g => `${g.name.split(' ')[0]} (+${g.rise_6h_m.toFixed(2)}m)`).join(', ');
      badgeChips.push({ tone: 'amber', text: `🔄 Second Wave Reloading${reloadNames ? `: ${reloadNames}` : ''}` });
      variant = 'amber';
    }

    const activeTone = sBishops?.in_transit ? sBishops : (sHalse?.in_transit ? sHalse : null);
    if ((activeTone || sBishops || sHalse)?.ground_label) {
      groundLabel = (activeTone || sBishops || sHalse).ground_label;
    }
    if (activeTone) {
      titleText = `🌊 Tone Wave: ${formatWaveReachLabel(activeTone)}`;
      if (variant === 'muted') variant = 'sky';
      linkStationId = activeTone.upstream_id;
      bodyHtml = renderWaveTransitDetails(activeTone);
    } else if (sBishops?.upstream_stale) {
      bodyHtml = `<p class="wave-transit-summary">${escapeHTML(sBishops.summary_text || 'Bathpool (52162) upstream gauge is stale (>6h since last reading; crest timing paused).')}</p>`;
    } else if (sBishops?.bore_gate_suppressed) {
      const isMinPeakGate = /minimum-peak/i.test(String(sBishops.bore_gate_reason || ''));
      bodyHtml = isMinPeakGate
        ? `<p class="wave-transit-summary">Minor Bathpool (52162) ripple below typical river range — no flood crest currently in transit toward Hookbridge.</p>`
        : `<p class="wave-transit-summary">Shallow Hookbridge ripples (&lt; 6.10 mAOD) filtered while Bathpool (52162) rise is under 0.20m.</p>`;
    } else if (toneRelief?.active) {
      bodyHtml = `<p class="wave-transit-summary">${escapeHTML(toneRelief.reason || 'Upper Tone feeders receding while Curry Moor trunk stays elevated.')}</p>`;
    } else {
      bodyHtml = `<p class="wave-transit-summary">Upper River Tone gauges steady — no flood crest currently in transit toward Hookbridge.</p>`;
    }
  } else if (cardId === 'card-52158') {
    const sChisel = spines['52116->52119'];
    const parrettRelief = relief?.by_spine?.parrett;
    const parrettReload = secondWave?.by_spine?.parrett;

    linkStationId = '52116';
    if (sChisel?.ground_label) groundLabel = sChisel.ground_label;
    if (parrettRelief?.active) {
      badgeChips.push({ tone: 'emerald', text: '🟢 Relief on the Way (River Parrett)' });
      variant = 'emerald';
    }
    if (parrettReload) {
      badgeChips.push({ tone: 'amber', text: '🔄 Second Wave Reloading (Upper Parrett)' });
      variant = 'amber';
    }
    if (sChisel?.in_transit) {
      titleText = `🌊 Parrett Wave: ${formatWaveReachLabel(sChisel)}`;
      if (variant === 'muted') variant = 'sky';
      bodyHtml = renderWaveTransitDetails(sChisel);
    } else if (parrettRelief?.active) {
      bodyHtml = `<p class="wave-transit-summary">${escapeHTML(parrettRelief.reason || 'Upper Parrett feeders receding above Langport.')}</p>`;
    } else {
      bodyHtml = `<p class="wave-transit-summary">Upper Parrett feeders steady above Langport. Downstream Baltmoor levels remain shaped by tidal &amp; spillway controls.</p>`;
    }
  } else if (cardId === 'card-52233') {
    const sGawbridge = spines['52119->52233'];
    const parrettRelief = relief?.by_spine?.parrett;
    const parrettReload = secondWave?.by_spine?.parrett;

    linkStationId = '52119';
    if (sGawbridge?.ground_label) groundLabel = sGawbridge.ground_label;
    if (convergence?.active) {
      const convTone = (convergence.high_stage && convergence.arm_count >= 3) ? 'amber' : 'sky';
      badgeChips.push({ tone: convTone, text: convergence.label });
      variant = convTone;
    }
    if (parrettRelief?.active) {
      badgeChips.push({ tone: 'emerald', text: '🟢 Relief on the Way (River Parrett)' });
      if (variant === 'muted') variant = 'emerald';
    }
    if (parrettReload) {
      badgeChips.push({ tone: 'amber', text: '🔄 Second Wave Reloading (Upper Parrett)' });
      variant = 'amber';
    }
    const hasParrettCollision = tideCollision?.status === 'COLLISION'
      && Array.isArray(tideCollision.collisions)
      && tideCollision.collisions.some(c => c && c.pair_id === '52119->52233');
    if (hasParrettCollision) {
      badgeChips.push({ tone: 'tide', text: '🕒 Crest × Tide-Lock Overlap' });
    }

    if (sGawbridge?.in_transit) {
      titleText = `🌊 Parrett Wave: ${formatWaveReachLabel(sGawbridge)}`;
      if (variant === 'muted') variant = 'sky';
      bodyHtml = renderWaveTransitDetails(sGawbridge);
    } else if (convergence?.active) {
      const armNames = (convergence.qualifying_arms || []).map(id => `${id}`).join(' + ');
      bodyHtml = `<p class="wave-transit-summary">Simultaneous rise across ${escapeHTML(String(convergence.arm_count))} catchment arms (${escapeHTML(armNames)}) approaching Langport &amp; Monk's Leaze.</p>`;
    } else if (sGawbridge?.upstream_stale) {
      bodyHtml = `<p class="wave-transit-summary">${escapeHTML(sGawbridge.summary_text || 'Gaw Bridge (52119) upstream gauge is stale (>6h since last reading; crest timing paused).')}</p>`;
    } else if (parrettRelief?.active) {
      bodyHtml = `<p class="wave-transit-summary">${escapeHTML(parrettRelief.reason || 'Upper Parrett feeders receding while Monk\'s Leaze stays elevated.')}</p>`;
    } else {
      bodyHtml = `<p class="wave-transit-summary">Upper Parrett at Gaw Bridge (52119) steady — no flood crest currently in transit to Monk's Leaze.</p>`;
    }
  } else if (cardId === 'card-52120') {
    const sGawHuish = spines['52119->52120'];
    const sChisel = spines['52116->52119'];
    const parrettRelief = relief?.by_spine?.parrett;
    const parrettReload = secondWave?.by_spine?.parrett;

    linkStationId = '52119';
    if (convergence?.active) {
      const convTone = (convergence.high_stage && convergence.arm_count >= 3) ? 'amber' : 'sky';
      badgeChips.push({ tone: convTone, text: convergence.label });
      variant = convTone;
    }
    if (parrettRelief?.active) {
      badgeChips.push({ tone: 'emerald', text: '🟢 Relief on the Way (River Parrett)' });
      if (variant === 'muted') variant = 'emerald';
    }
    if (parrettReload) {
      badgeChips.push({ tone: 'amber', text: '🔄 Second Wave Reloading (Upper Parrett)' });
      variant = 'amber';
    }

    const activeSpine = sGawHuish?.in_transit ? sGawHuish : (sChisel?.in_transit ? sChisel : null);
    if ((activeSpine || sGawHuish || sChisel)?.ground_label) {
      groundLabel = (activeSpine || sGawHuish || sChisel).ground_label;
    }
    if (convergence?.active) {
      const armDetailsList = Array.isArray(convergence.arm_details)
        ? convergence.arm_details
        : Object.values(convergence.arm_details || {});
      const armList = armDetailsList
        .filter(a => a && a.qualified)
        .map(a => `${String(a.name || a.station_id).split(' ')[0]} (+${((a.rate_3h_m_per_hr ?? 0) * 100).toFixed(1)} cm/h)`)
        .join(' • ');
      titleText = `🌊 Multi-Arm Confluence Watch`;
      bodyHtml = `
        <p class="wave-transit-summary">Coincident rising arms within 4h window: ${escapeHTML(armList || (convergence.qualifying_arms || []).join(', '))}.</p>
        ${activeSpine ? renderWaveTransitDetails(activeSpine) : ''}
      `;
    } else if (activeSpine) {
      titleText = `🌊 Parrett Wave: ${formatWaveReachLabel(activeSpine)}`;
      if (variant === 'muted') variant = 'sky';
      linkStationId = activeSpine.upstream_id;
      bodyHtml = renderWaveTransitDetails(activeSpine);
    } else if (sGawHuish?.upstream_stale) {
      bodyHtml = `<p class="wave-transit-summary">${escapeHTML(sGawHuish.summary_text || 'Gaw Bridge (52119) upstream gauge is stale (>6h since last reading; crest timing paused).')}</p>`;
    } else if (parrettRelief?.active) {
      bodyHtml = `<p class="wave-transit-summary">${escapeHTML(parrettRelief.reason || 'Upper Parrett feeders receding.')}</p>`;
    } else {
      bodyHtml = `<p class="wave-transit-summary">Langport tributaries (Parrett, Yeo &amp; Isle) steady — no multi-arm convergence active.</p>`;
    }
  } else if (cardId === 'card-52163') {
    linkStationId = '52233';
    titleText = '🌊 Outfall Surge Watch';
    const tideTransitKey = tideCollision?.collisions?.[0]?.pair_id || tideCollision?.open_ebb_transits?.[0]?.pair_id || '52119->52233';
    if (spines[tideTransitKey]?.ground_label) groundLabel = spines[tideTransitKey].ground_label;
    const stormExtraH = Number.isFinite(Number(tideCollision?.storm_tail_extra_h)) ? Number(tideCollision.storm_tail_extra_h) : 2.5;
    if (tideCollision?.status === 'COLLISION') {
      variant = 'tide';
      badgeChips.push({ tone: 'tide', text: tideCollision.label || '🕒 Crest × Tide-Lock Overlap' });
      const primary = tideCollision.collisions?.[0];
      if (primary?.upstream_id) linkStationId = primary.upstream_id;
      const tideClock = primary ? formatWaveWindowUK(primary.tide_start_at, primary.tide_end_at) : null;
      const stormNote = tideCollision.storm_tail_widened
        ? ` Includes +${stormExtraH.toFixed(1)}h storm-surge buffer.`
        : '';
      bodyHtml = `
        <p class="wave-transit-summary">${escapeHTML(tideCollision.detail || 'Incoming crest window overlaps Dunball high-tide closure.')}</p>
        ${tideClock ? `<div class="wave-transit-eta">Tide-lock window: ${escapeHTML(tideClock)} UK${escapeHTML(stormNote)}</div>` : (stormNote ? `<div class="wave-transit-note">${escapeHTML(stormNote.trim())}</div>` : '')}
        <div class="wave-transit-disclaimer">Observational timing &amp; astronomical tide window — not a flood forecast.</div>
      `;
    } else if (tideCollision?.status === 'OPEN_EBB') {
      variant = 'emerald';
      badgeChips.push({ tone: 'emerald', text: tideCollision.label || '🟢 ARRIVAL ON OPEN EBB' });
      const ebbPrimary = tideCollision.open_ebb_transits?.[0];
      if (ebbPrimary?.upstream_id) linkStationId = ebbPrimary.upstream_id;
      const stormNote = tideCollision.storm_tail_widened
        ? ` Checked with +${stormExtraH.toFixed(1)}h storm-surge buffer.`
        : '';
      bodyHtml = `
        <p class="wave-transit-summary">${escapeHTML(tideCollision.detail || 'Incoming crest window falls between Dunball high-tide closures.')}${escapeHTML(stormNote)}</p>
        <div class="wave-transit-disclaimer">Observational timing &amp; astronomical tide window — not a flood forecast.</div>
      `;
    } else {
      bodyHtml = `<p class="wave-transit-summary">No upstream flood crest currently in transit toward Dunball Sea Outfall.</p>`;
    }
  } else {
    return '';
  }

  const baseflowBadge = formatWaveBaseflowLabel(groundLabel);
  const badgesHtml = renderWaveBadgesHtml(badgeChips);

  return `
    <div class="wave-transit-strip wave-transit--${escapeAttr(variant)}" data-wave-card="${escapeAttr(cardId)}">
      <div class="wave-transit-header">
        <span class="wave-transit-title">${escapeHTML(titleText)}</span>
        <span class="wave-transit-ground" title="${escapeAttr(baseflowBadge.tooltip)}">${escapeHTML(baseflowBadge.text)}</span>
      </div>
      ${badgesHtml ? `<div class="wave-transit-badges">${badgesHtml}</div>` : ''}
      <div class="wave-transit-body">${bodyHtml}</div>
      ${linkStationId ? `<div class="wave-transit-actions"><a class="wave-transit-link" href="topology.html?station=${escapeAttr(linkStationId)}">Inspect upstream gauge (${escapeHTML(linkStationId)}) →</a></div>` : ''}
    </div>
  `;
}

/**
 * Re-derives the freshness notice for an (possibly cached) dashboard staff-gauge panel so it
 * never shows a notice that was true when the panel was first opened but is stale now.
 */
function syncDashboardStaffGaugeNotice(panel, entry, stationId) {
  const freshness = stationFreshnessById.get(String(stationId)) || { isOffline: false, isStale: false, isFlatlined: false };
  const mode = getStaffGaugePanelMode(entry, freshness);
  let noticeP = panel.querySelector?.('.staff-gauge-notice') || null;
  if (!mode.notice) {
    if (noticeP) noticeP.remove();
    return;
  }
  if (!noticeP) {
    noticeP = document.createElement('p');
    noticeP.className = 'staff-gauge-status staff-gauge-warning staff-gauge-notice';
    const copyP = panel.querySelector?.('.staff-gauge-copy');
    if (copyP && typeof panel.insertBefore === 'function') panel.insertBefore(noticeP, copyP);
    else panel.appendChild(noticeP);
  }
  noticeP.textContent = mode.notice;
}

function createDashboardStaffGaugePanel(entry, stationId) {
  const freshness = stationFreshnessById.get(String(stationId)) || { isOffline: false, isStale: false, isFlatlined: false };
  const mode = getStaffGaugePanelMode(entry, freshness);

  const panel = document.createElement('section');
  panel.className = 'staff-gauge-panel';
  panel.setAttribute('aria-label', 'Staff gauge camera view');

  const copyP = document.createElement('p');
  copyP.className = 'staff-gauge-status staff-gauge-copy';
  copyP.textContent = getStaffGaugePanelCopy(entry);
  panel.appendChild(copyP);
  syncDashboardStaffGaugeNotice(panel, entry, stationId);

  const body = document.createElement('div');
  body.className = 'staff-gauge-body';
  panel.appendChild(body);
  panel.appendChild(createStaffGaugeSourceCaption());

  return { panel, body };
}

/**
 * Delegates on-demand staff-gauge camera button clicks on a stable card container
 * so 60s innerHTML card rebuilds never drop click handlers or reload active frames.
 */
export function initDashboardStaffGaugeTriggers(container) {
  if (!container || boundStaffGaugeContainers.has(container)) return;
  boundStaffGaugeContainers.add(container);

  container.addEventListener('click', (event) => {
    const btn = event.target?.closest?.('.staff-gauge-load');
    if (!btn) return;
    const cameraId = btn.getAttribute('data-staff-gauge-camera');
    const stationId = btn.getAttribute('data-staff-gauge-station');
    if (!cameraId || !stationId) return;

    const entry = getStaffGaugeCameraForStation(stationId);
    if (!entry || entry.confidence === 'low' || entry.camera_id !== cameraId) return;

    const slot = btn.closest('.staff-gauge-slot');
    if (!slot) return;

    const slotScope = slot.getAttribute('data-slot-scope') || 'drawer';
    const stateKey = slotScope === 'inline' ? `inline:${cameraId}` : cameraId;

    let state = dashboardStaffGaugeState.get(stateKey);
    if (!state) {
      const { panel, body } = createDashboardStaffGaugePanel(entry, stationId);
      state = { panel, body, isOpen: true };
      dashboardStaffGaugeState.set(stateKey, state);
      slot.appendChild(panel);
      btn.setAttribute('aria-expanded', 'true');
      loadFrame(entry, body);
      return;
    }

    state.isOpen = !state.isOpen;
    if (state.isOpen) {
      if (state.panel.parentNode !== slot) {
        slot.appendChild(state.panel);
      }
      btn.setAttribute('aria-expanded', 'true');
      syncDashboardStaffGaugeNotice(state.panel, entry, stationId);
      if (!state.body.querySelector?.('img.staff-gauge-frame')) {
        loadFrame(entry, state.body);
      } else {
        // Refresh the "captured X ago" caption on re-open without a loading flash
        loadFrame(entry, state.body, { silent: true });
      }
    } else {
      if (state.panel.parentNode === slot) {
        slot.removeChild(state.panel);
      }
      btn.setAttribute('aria-expanded', 'false');
    }
  });
}

/**
 * Renders a single sub-station gauge row, attaching an on-demand metric-board
 * camera button only when the gauge has a non-low-confidence camera mapping.
 */
export function renderSubStationGaugeRow(g) {
  const entry = getStaffGaugeCameraForStation(g.id);
  const hasCam = Boolean(entry && entry.confidence !== 'low');
  const camSlotHtml = hasCam ? `
    <div class="staff-gauge-slot" data-camera-id="${escapeAttr(entry.camera_id)}" data-station-id="${escapeAttr(g.id)}">
      <button type="button"
              class="ext-link-btn staff-gauge-load"
              data-staff-gauge-camera="${escapeAttr(entry.camera_id)}"
              data-staff-gauge-station="${escapeAttr(g.id)}"
              aria-label="Camera view of the metric board for ${escapeAttr(g.name)} (${escapeAttr(g.id)})"
              aria-expanded="false">
        📷 Camera view of the metric board
      </button>
    </div>
  ` : '';

  return `
    <div class="sub-station-gauge-card" data-station-id="${escapeAttr(g.id)}">
      <div class="sub-station-gauge-row">
        <div class="gauge-info">
          <div class="gauge-name">
            <a href="${escapeAttr(g.link)}" target="_blank" rel="noopener noreferrer" class="gauge-link" title="Verify Station ${escapeAttr(g.id)} on GOV.UK">${escapeHTML(g.name)}</a>
            <span class="gauge-id-badge">ID: ${escapeHTML(g.id)}</span>
            ${g.relBadge ? `<span class="gauge-rel-badge" title="Local datum only — sea-level height (mAOD) is not published">${escapeHTML(g.relBadge)}</span>` : ''}
            ${g.staleTag ? `<span class="gauge-offline-tag">${escapeHTML(g.staleTag)}</span>` : ''}
          </div>
          <div class="gauge-value">${escapeHTML(g.value)}</div>
        </div>
        <div class="gauge-sparkline-box">
          ${renderMicroSparkline(g.history, g.color)}
        </div>
      </div>
      ${camSlotHtml}
    </div>
  `;
}

export function createMoorCard(opts) {
  if (Array.isArray(opts.gauges)) {
    for (const g of opts.gauges) {
      if (g && g.id && g.freshness) {
        stationFreshnessById.set(String(g.id), g.freshness);
      }
    }
  }
  const card = document.createElement('article');
  card.className = opts.cardClass ? `moor-card ${opts.cardClass}` : 'moor-card';
  card.setAttribute('tabindex', '0');
  card.setAttribute('aria-label', `${opts.title} Infrastructure Status`);
  if (opts.cardId) {
    card.id = opts.cardId;
  } else if (opts.stationId) {
    card.id = `card-${opts.stationId}`;
  }

  let badgeClass = opts.eval?.badgeClass || '';
  let badgeSymbol = opts.eval?.symbol || '';
  let badgeLabel = opts.eval?.label || '';

  if (opts.staleInfo && opts.staleInfo.isStale) {
    if (badgeClass === 'badge-secure' || badgeClass === 'badge-passable') {
      badgeClass = opts.staleInfo.badgeClass || 'badge-stale';
      badgeSymbol = opts.staleInfo.isOffline ? '⚠️' : '🕒';
    }
  }

  // Consolidate into a single, unified hero block per card (Issue #1 UX Usability)
  // When heroBanner is present, it already renders the complete stage & clearance hero.
  // Rendering .hero-metric / .clearance-text when heroBanner exists causes redundant double-hero display.
  const standaloneHero = (!opts.heroBanner && opts.metricText) ? `
    <div class="hero-metric">${escapeHTML(opts.metricText)}</div>
    ${opts.clearanceText ? `<div class="clearance-text">${escapeHTML(opts.clearanceText)}</div>` : ''}
  ` : '';

  const staleBannerHtml = (opts.staleInfo && opts.staleInfo.isStale && opts.staleInfo.badgeText && !opts.heroBanner) ? `
    <div class="sensor-offline-banner" role="alert" aria-live="polite">
      <span>${escapeHTML(opts.staleInfo.badgeText)}</span>
    </div>
  ` : '';

  const camGuideBtn = opts.cameraGuideSite ? `
    <button type="button" class="cam-bar-btn camera-guide-trigger" data-camera-guide="${escapeAttr(opts.cameraGuideSite)}" title="Open Layperson Camera Guide for ${escapeAttr(opts.title)}">
      🧭 Camera Guide
    </button>
  ` : '';

  const evObj = opts.visualEvidenceEvent || null;
  const evCe = evObj?.camera_evidence || null;
  const evSeqCount = Array.isArray(evCe?.sequence_frames) ? evCe.sequence_frames.length : 0;
  const evIsNight = Boolean(evCe && evCe.fallback_mode === 'NIGHT_TELEMETRY' && evSeqCount === 0);
  const evFreshness = classifyVisualEvidenceFreshness(evObj, opts.activeRange || currentActiveRange);
  const visualEvidenceBtn = (evObj && evCe && evFreshness.tier !== 'none') ? `
    <button type="button"
            class="cam-bar-btn visual-evidence-btn ${evIsNight ? 'visual-evidence-btn-night' : ''} ${evFreshness.isArchive ? 'visual-evidence-archive' : ''} visual-evidence-trigger"
            data-visual-evidence-event-id="${escapeAttr(String(evObj.id || ''))}"
            data-visual-evidence-asset="${escapeAttr(evObj.asset_id || '')}"
            data-evidence-freshness="${escapeAttr(evFreshness.tier)}"
            aria-label="${escapeAttr(evFreshness.ariaLabel)}"
            title="${escapeAttr(evFreshness.isArchive ? `${evFreshness.buttonLabel} — open archived optical event inspector` : (evIsNight ? 'Inspect Night Telemetry Verification' : 'Inspect Archived Event Keyframes & Transition Sequence'))}">
      <span aria-hidden="true">${evIsNight ? '🌙' : '📷'}</span> ${escapeHTML(evFreshness.buttonLabel)}
    </button>
  ` : '';

  const timeMachineBtnHtml = opts.timeMachineButton ? `
    <button type="button"
            class="cam-bar-btn camera-timemachine-trigger"
            data-tm-station="${escapeAttr(opts.timeMachineButton.stationId || opts.stationId || '')}"
            data-tm-cameras="${escapeAttr((opts.timeMachineButton.cameraIds || []).join(','))}"
            title="${escapeAttr(opts.timeMachineButton.title || 'Open 7-Day Buffered Camera Replay')}">
      🕒 7d Camera Replay
    </button>
  ` : '';

  const camBarHtml = ((Array.isArray(opts.camLinks) && opts.camLinks.length > 0) || opts.cameraGuideSite || visualEvidenceBtn || timeMachineBtnHtml) ? `
    <div class="card-cam-bar" aria-label="${escapeAttr(opts.title)} Ground-Truth Cameras">
      <span class="cam-bar-label"><span aria-hidden="true">📷</span> Live Cameras:</span>
      <div class="cam-bar-links">
        ${timeMachineBtnHtml}
        ${visualEvidenceBtn}
        ${(opts.camLinks || []).map(c => `
          <a href="${escapeAttr(c.url)}" target="_blank" rel="noopener noreferrer" class="cam-bar-btn" title="${escapeAttr(c.title || c.label)}" aria-label="${escapeAttr(c.ariaLabel || c.label)}">
            ${escapeHTML(c.label)} <span class="cam-arrow" aria-hidden="true" style="color: #38bdf8; font-weight: bold; margin-left: 2px;">↗</span>
          </a>
        `).join('')}
        ${camGuideBtn}
      </div>
    </div>
  ` : '';

  if (opts.inlineStaffGauge && opts.inlineStaffGauge.stationId && opts.inlineStaffGauge.freshness) {
    stationFreshnessById.set(String(opts.inlineStaffGauge.stationId), opts.inlineStaffGauge.freshness);
  }
  const inlineStaffGaugeHtml = (() => {
    const cfg = opts.inlineStaffGauge;
    if (!cfg || !cfg.stationId || !cfg.freshness) return '';
    const entry = getStaffGaugeCameraForStation(cfg.stationId);
    if (!entry || entry.confidence === 'low') return '';
    const mode = getStaffGaugePanelMode(entry, cfg.freshness);
    if (!mode.autoLoad) return '';
    const stationLabel = cfg.stationName || `Station ${cfg.stationId}`;
    return `
      <div class="staff-gauge-slot staff-gauge-slot-inline" data-slot-scope="inline" data-auto-load="true" data-camera-id="${escapeAttr(entry.camera_id)}" data-station-id="${escapeAttr(cfg.stationId)}">
        <button type="button"
                class="ext-link-btn staff-gauge-load"
                data-staff-gauge-camera="${escapeAttr(entry.camera_id)}"
                data-staff-gauge-station="${escapeAttr(cfg.stationId)}"
                aria-label="Toggle inline camera view of the metric board for ${escapeAttr(stationLabel)} (${escapeAttr(cfg.stationId)})"
                aria-expanded="true">
          📷 Camera view of the metric board (${escapeHTML(cfg.stationId)})
        </button>
      </div>
    `;
  })();

  const cardEaWarningStripHtml = buildCardEAWarningStripHtml(card.id, opts.eaWarnings || latestActiveEAWarnings);
  const showCardUpstreamContext = Boolean(
    opts.stationId && (
      opts.showUpstreamContext ||
      cardEaWarningStripHtml ||
      opts.hasActiveEvent ||
      opts.hasActivePrecursor ||
      (typeof opts.eval?.severity === 'number' && opts.eval.severity < 5)
    )
  );
  const cardUpstreamContextHtml = showCardUpstreamContext ? `
    <details class="card-upstream-context" data-trail-station-id="${escapeAttr(opts.stationId)}">
      <summary class="upstream-context-summary">Upstream Context (Prior 24–72h)</summary>
      <div class="upstream-context-body">
        <p class="upstream-context-status">Expand to load prior 24–72h upstream observations.</p>
      </div>
    </details>
  ` : '';

  card.innerHTML = `
    <div>
      <div class="card-header">
        <div>
          <h2 class="card-title">${escapeHTML(opts.title)}</h2>
          <div class="river-tag">${opts.riverTag}</div>
        </div>
        <div class="status-badge ${escapeAttr(badgeClass)}" aria-live="polite">
          <span aria-hidden="true">${escapeHTML(badgeSymbol)}</span>
          <span class="sr-only">Status: </span>
          <span>${escapeHTML(badgeLabel)}</span>
        </div>
      </div>
      ${cardEaWarningStripHtml}
      ${staleBannerHtml}

      ${opts.heroBanner || standaloneHero}

      <div class="sparkline-container">${opts.sparkline}</div>
      <div class="narrative-text">${opts.narrative}</div>
      ${opts.tidalOutlookHtml || ''}
      ${opts.waveTransitHtml || ''}
      ${cardUpstreamContextHtml}
    </div>
    <div>
      <div class="infra-footer">
        ${opts.pills.filter(Boolean).map(p => {
          if (typeof p === 'object' && p !== null) {
            const safeTooltip = escapeAttr(p.tooltip);
            const tooltipAttr = p.tooltip ? ` data-tooltip="${safeTooltip}" title="${safeTooltip}" tabindex="0"` : '';
            const extraClass = p.className ? ` ${escapeAttr(p.className)}` : '';
            return `<div class="infra-pill${extraClass}"${tooltipAttr}>${p.html}</div>`;
          }
          return `<div class="infra-pill">${p}</div>`;
        }).join('')}
      </div>
      ${inlineStaffGaugeHtml}
      ${camBarHtml}
      <button class="drawer-toggle" onclick="this.nextElementSibling.classList.toggle('open')">
        ▼ Technical Telemetry & Sub-Station Gauges
      </button>
      <div class="drawer-content">
        ${opts.pumpGauge || ''}
        <div class="drawer-section-title">Individual Gauge Telemetry & Trends</div>
        ${opts.gauges ? opts.gauges.map(g => renderSubStationGaugeRow(g)).join('') : ''}

        <div class="sub-station-row" style="margin-top: 0.5rem; padding-top: 0.4rem; border-top: 1px solid rgba(255,255,255,0.08);">
          <span>Data Provenance</span>
          <strong class="provenance-tag ${escapeAttr(opts.provenanceClass || 'prov-high')}">${escapeHTML(opts.provenanceTag || '📡 DIRECT SENSOR')}</strong>
        </div>
        ${opts.spillwayMeta ? `
        <div class="sub-station-row">
          <span>Surveyed Spillway Crest</span>
          <strong style="color: #38bdf8; font-family: monospace;">${escapeHTML(String(opts.spillwayMeta.crest))} ${renderJargonTerm('mAOD', 'm AOD')}</strong>
        </div>
        <div class="sub-station-row">
          <span>Survey & Scheme Origin</span>
          <strong><span class="scheme-badge">${escapeHTML(opts.spillwayMeta.scheme)}</span></strong>
        </div>
        ` : ''}
        <div class="sub-station-row">
          <span>EA Sync Cadence</span>
          <strong>15 min</strong>
        </div>
        ${(() => {
          const stReg = opts.stationId ? STATION_REGISTRY[opts.stationId] : null;
          if (!stReg || (stReg.max_on_record_mAOD === null && stReg.max_on_record_local_m === null) || !stReg.max_on_record_at) return '';
          const peakVal = stReg.max_on_record_mAOD !== null
            ? `${Number(stReg.max_on_record_mAOD).toFixed(2)} mAOD`
            : `${Number(stReg.max_on_record_local_m).toFixed(2)} m (local depth)`;
          const dt = new Date(stReg.max_on_record_at);
          const dateLabel = Number.isFinite(dt.getTime())
            ? dt.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
            : String(stReg.max_on_record_at).slice(0, 10);
          return `
        <div class="sub-station-row all-time-peak-row">
          <span>All-Time Recorded Peak (EA)</span>
          <strong>${escapeHTML(peakVal)} <small style="color:#94a3b8; font-weight:400;">(${escapeHTML(dateLabel)})</small></strong>
        </div>`;
        })()}
        ${opts.upstreamRef ? `
        <div class="sub-station-row">
          <span>1 km Upstream Reference</span>
          <strong>${escapeHTML(opts.upstreamRef.name)} (${escapeHTML(opts.upstreamRef.station_id)}): ${opts.upstreamRef.stage_mAOD.toFixed(2)} mAOD</strong>
        </div>
        ` : ''}
        <div class="ext-validation-links">
          ${opts.stationId ? (() => {
            const csvRange = opts.activeRange || currentActiveRange || '30d';
            const csvCustom = opts.customRange || currentCustomRange || null;
            const csvHref = buildHistoryQueryUrl({
              format: 'csv',
              stationId: opts.stationId,
              range: csvRange,
              customRange: csvCustom
            });
            const csvLabel = csvRange === 'custom' && csvCustom?.label ? csvCustom.label : csvRange;
            return `<a href="${escapeAttr(csvHref)}" download class="ext-link-btn csv-download-btn" title="Download ${escapeAttr(csvLabel)} stage telemetry as CSV (EA OGL v3.0)">⬇ Download CSV (${escapeHTML(csvLabel)})</a>`;
          })() : ''}
          ${opts.extLinks ? opts.extLinks.map(l => `<a href="${escapeAttr(l.url)}" target="_blank" rel="noopener noreferrer" class="ext-link-btn">${escapeHTML(l.label)}</a>`).join('') : ''}
        </div>
      </div>
    </div>
  `;

  const slots = card.querySelectorAll?.('.staff-gauge-slot[data-camera-id]');
  if (slots) {
    slots.forEach((slot) => {
      const cameraId = slot.getAttribute('data-camera-id');
      const stationId = slot.getAttribute('data-station-id');
      const slotScope = slot.getAttribute('data-slot-scope') || 'drawer';
      const stateKey = slotScope === 'inline' ? `inline:${cameraId}` : cameraId;
      let state = cameraId ? dashboardStaffGaugeState.get(stateKey) : null;
      const entry = stationId ? getStaffGaugeCameraForStation(stationId) : null;

      if (!state && slot.getAttribute('data-auto-load') === 'true' && entry && entry.confidence !== 'low') {
        const { panel, body } = createDashboardStaffGaugePanel(entry, stationId);
        state = { panel, body, isOpen: true };
        dashboardStaffGaugeState.set(stateKey, state);
        slot.appendChild(panel);
        const btn = slot.querySelector('.staff-gauge-load');
        if (btn) btn.setAttribute('aria-expanded', 'true');
        loadFrame(entry, body);
        return;
      }

      if (state && state.isOpen) {
        slot.appendChild(state.panel);
        const btn = slot.querySelector('.staff-gauge-load');
        if (btn) btn.setAttribute('aria-expanded', 'true');
        // Re-check the camera on each 60s refresh so the "captured X ago" caption never goes stale
        if (entry) {
          syncDashboardStaffGaugeNotice(state.panel, entry, stationId);
          loadFrame(entry, state.body, { silent: true });
        }
      } else if (state && !state.isOpen) {
        const btn = slot.querySelector('.staff-gauge-load');
        if (btn) btn.setAttribute('aria-expanded', 'false');
      }
    });
  }

  const cardUpstreamEl = card.querySelector?.('.card-upstream-context[data-trail-station-id]');
  if (cardUpstreamEl && typeof cardUpstreamEl.addEventListener === 'function') {
    cardUpstreamEl.addEventListener('toggle', () => {
      if (cardUpstreamEl.open) {
        loadUpstreamContextIntoDetails(cardUpstreamEl, {
          stationId: cardUpstreamEl.getAttribute('data-trail-station-id')
        });
      }
    });
  }

  return card;
}

/**
 * Renders the Dedicated Community Roads & Access Master Card (Top-tier Strategic Anchor Card)
 * Supports all 8 monitored Somerset Levels corridors with interactive client-side filtering,
 * elapsed dry timer, daylight inspection progress bar, and ground-truth optical webcam links.
 * 
 * @param {object|null} roadEvaluations - Evaluated road network data or raw readings
 * @param {Map|object|null} [activeEventsMap=null] - Active event sessions map
 * @returns {HTMLElement} Article element containing the master road card
 */
export function renderRoadNetworkCard(roadEvaluations, activeEventsMap = null) {
  let roadData = roadEvaluations;
  if (!roadData || !roadData.corridors_list) {
    roadData = evaluateRoadNetwork(roadEvaluations || {}, activeEventsMap);
  }

  const corridors_list = Array.isArray(roadData.corridors_list) ? roadData.corridors_list : [];
  const counts = roadData.counts || {
    all: corridors_list.length,
    impassable: corridors_list.filter(c => c.status === 'IMPASSABLE').length,
    encroaching: corridors_list.filter(c => c.status === 'ENCROACHING').length,
    passable: corridors_list.filter(c => c.status === 'PASSABLE').length
  };
  const summary_badge = roadData.summary_badge || {
    status: 'PASSABLE',
    label: `ALL ${corridors_list.length || 10} CORRIDORS PASSABLE`,
    class: 'badge-passable',
    symbol: '🟢'
  };

  const card = document.createElement('article');
  card.className = 'moor-card road-network-card';
  card.id = 'card-road-network';
  card.setAttribute('tabindex', '0');
  card.setAttribute('aria-label', 'Community Roads & Access Highway Passability');

  const summaryBadgeHtml = `
    <div class="road-network-summary-badge" id="road-network-global-badge" aria-live="polite">
      <span class="status-badge ${escapeAttr(summary_badge.class || 'badge-passable')}">
        <span aria-hidden="true">${escapeHTML(summary_badge.symbol || '🟢')}</span>
        <span>${escapeHTML(summary_badge.label || `ALL ${corridors_list.length || 10} CORRIDORS PASSABLE`)}</span>
      </span>
    </div>
  `;

  const corridorsHtml = corridors_list.map(corridor => {
    const correlatedEvent = (activeEventsMap instanceof Map)
      ? activeEventsMap.get(corridor.asset_id)
      : (activeEventsMap && typeof activeEventsMap === 'object' ? activeEventsMap[corridor.asset_id] : null);
    return renderCorridorRow(corridor, correlatedEvent);
  }).join('');

  card.innerHTML = `
    <div class="card-header road-card-header">
      <div class="road-title-group">
        <div class="road-icon-title">
          <span class="road-header-icon" aria-hidden="true">🚗</span>
          <div>
            <h2 class="card-title">Community Roads &amp; Access</h2>
            <div class="river-tag">Somerset Levels Highway Passability &amp; Council Emergency Gates</div>
          </div>
        </div>
        ${summaryBadgeHtml}
      </div>
    </div>

    <div class="road-safety-banner" role="alert">
      <span aria-hidden="true">⚠️</span>
      <span><strong>Life-Safety Warning:</strong> Water stage estimates are theoretical inferences and do not detect physical council gate padlocks, localized silt, or ditch ponding. <strong>Never attempt to drive through floodwater.</strong> Check <a href="https://www.travelsomerset.co.uk" target="_blank" rel="noopener noreferrer">Travel Somerset ↗</a> for official highway orders.</span>
    </div>

    <div class="road-humility-notice" role="note">
      <span class="humility-icon" aria-hidden="true">ℹ️</span>
      <p>
        <strong>How Passability is Evaluated:</strong> Status combines live EA river telemetry, rate-of-rise momentum, 
        statutory flood warnings, and Somerset Council emergency gate procedures. Emergency gates are locked manually by council crews 
        and remain locked until daylight safety inspections for silt and structural scour are completed.
      </p>
    </div>

    <div class="road-filter-bar" role="toolbar" aria-label="Filter road corridors by status">
      <span class="filter-label">Filter:</span>
      <button type="button" class="road-filter-btn active" data-filter="all" aria-pressed="true">All (${counts.all || corridors_list.length})</button>
      <button type="button" class="road-filter-btn" data-filter="impassable" aria-pressed="false">🔴 Closed (${counts.impassable || 0})</button>
      <button type="button" class="road-filter-btn" data-filter="encroaching" aria-pressed="false">🟡 Caution / Clearing (${counts.encroaching || 0})</button>
      <button type="button" class="road-filter-btn" data-filter="passable" aria-pressed="false">🟢 Passable (${counts.passable || 0})</button>
    </div>

    <div class="road-corridors-list" id="road-corridors-container" role="list">
      ${corridorsHtml}
    </div>
  `;

  // Attach interactive filter event handlers
  const filterButtons = card.querySelectorAll('.road-filter-btn');
  const corridorRows = card.querySelectorAll('.road-corridor-row');

  filterButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      const filter = btn.getAttribute('data-filter');

      filterButtons.forEach(b => {
        b.classList.remove('active');
        b.setAttribute('aria-pressed', 'false');
      });

      btn.classList.add('active');
      btn.setAttribute('aria-pressed', 'true');

      corridorRows.forEach(row => {
        const rowStatus = row.getAttribute('data-status');
        if (filter === 'all' || rowStatus === filter) {
          row.style.display = '';
        } else {
          row.style.display = 'none';
        }
      });
    });
  });

  return card;
}

export function getPumpEvaluation(stationId, moorLevel, moorConfigId, stationFallbackName, defaultPumps = 2, configOverride = undefined) {
  const regime = getSeasonalRegime();
  const isSummer = regime.isSummer;
  const seasonKey = isSummer ? 'summer' : 'winter';
  const activeConfig = configOverride !== undefined ? configOverride : hydroConfig;

  let psConfig = null;
  if (activeConfig && activeConfig.moors && activeConfig.moors[moorConfigId]) {
    const moor = activeConfig.moors[moorConfigId];
    if (moor.pumping_stations) {
      psConfig = moor.pumping_stations.find(ps => ps.id === stationId);
    }
    if (!psConfig && moor[stationId]) {
      psConfig = moor[stationId];
    }
    if (!psConfig && moor.emergency_pumps && moor.emergency_pumps.id === stationId) {
      psConfig = moor.emergency_pumps;
    }
  }

  if (psConfig && psConfig.thresholds && psConfig.thresholds[seasonKey]) {
    const t = psConfig.thresholds[seasonKey];
    if (typeof t.lead === 'number' && typeof t.duty === 'number') {
      return evaluatePumpStatus(
        moorLevel,
        psConfig.name || stationFallbackName,
        psConfig.total_pumps || defaultPumps,
        t.lead,
        t.duty,
        t.mobile_order,
        t.mobile_active,
        t.critical_spill,
        isSummer
      );
    }
  }

  // Fallback to canonical seasonal thresholds if hydroConfig not loaded yet [RULE-SSOT-01].
  // Never fall back to currymoor_ps for unsurveyed or receiving-river stations (e.g. huish_episcopi_ps).
  const fb = CANONICAL_PUMP_THRESHOLDS[stationId] && CANONICAL_PUMP_THRESHOLDS[stationId][seasonKey];
  if (fb && typeof fb.lead === 'number' && typeof fb.duty === 'number') {
    return evaluatePumpStatus(
      moorLevel,
      stationFallbackName,
      defaultPumps,
      fb.lead,
      fb.duty,
      fb.mobile_order,
      fb.mobile_active,
      fb.critical_spill,
      isSummer
    );
  }

  const stationName = psConfig?.name || stationFallbackName || stationId;
  const totalPumps = psConfig?.total_pumps || defaultPumps;

  if (stationId === 'huish_episcopi_ps') {
    const huishEval = evaluateHuishEpiscopi(moorLevel, isSummer);
    const isCutoff = Boolean(huishEval.isPumpsCutoff);
    const isAlert = huishEval.code === 'ALERT';
    return {
      stationName,
      stage: 0,
      stageLabel: isAlert
        ? 'ABOVE TYPICAL RANGE / PUMPS LOCKED (≥8.48m AOD)'
        : (isCutoff ? 'PUMPS LOCKED OUT (RIVER ≥8.20m CUT-OFF)' : 'STANDBY (<8.20m RIVER CUT-OFF)'),
      badgeClass: isAlert ? 'stage-4' : (isCutoff ? 'stage-3' : 'stage-0'),
      statusText: isCutoff
        ? '🔒 PUMPS LOCKED OUT (≥8.20m Cut-off)'
        : '⚪ STANDBY (<8.20m River Cut-off)',
      runningCount: 0,
      totalPumps,
      mode: isCutoff ? 'CUT_OFF' : 'STANDBY',
      mobileStatus: 'OFF',
      isPumpsCutoff: isCutoff,
      isAlert,
      progressPct: 0,
      thresholds: null,
      isSummer,
      regimeTag: '🔒 8.20m River Cut-off Interlock',
      confidence: 'TIER_2_CUTOFF_ONLY',
      confidenceTag: '⚠️ INTERNAL MOOR TRIGGERS PENDING EA SURVEY',
      narrative: huishEval.narrative
    };
  }

  return {
    stationName,
    stage: 0,
    stageLabel: 'STANDBY (PENDING EA ASSET SURVEY)',
    badgeClass: 'stage-0',
    statusText: '⚪ STANDBY (Pending EA Survey)',
    runningCount: 0,
    totalPumps,
    mode: 'STANDBY',
    mobileStatus: 'OFF',
    progressPct: 0,
    thresholds: null,
    isSummer,
    regimeTag: '⚠️ Pending EA Asset Survey',
    confidence: 'UNSURVEYED',
    confidenceTag: '⚠️ PENDING EA ASSET SURVEY',
    narrative: `${stationName}: Internal moor pump triggers pending EA Trigger Point Plan verification.`
  };
}

/**
 * Resolves the operational pump regime and calculates signed delta to the next trigger.
 *
 * @param {Object} pumpEval - Output of evaluatePumpStatus
 * @param {number} currentLevel - Active driving sensor water level in mAOD
 * @returns {Object}
 */
export function getPumpTriggerDelta(pumpEval, currentLevel) {
  if (!pumpEval || !pumpEval.thresholds || pumpEval.thresholds.length === 0 || typeof currentLevel !== 'number' || isNaN(currentLevel)) {
    return {
      regime: 'STANDBY',
      statusText: '--',
      deltaText: '--',
      activeTrigger: null,
      nextTrigger: null,
      nextDelta: null,
      aboveDelta: null
    };
  }

  const thresholds = pumpEval.thresholds;
  const leadTrigger = thresholds[0];
  const dutyTrigger = thresholds[1] || thresholds[0];
  const mobileOrderTrigger = thresholds[2];
  const mobileActiveTrigger = thresholds[3];

  let regime = 'STANDBY';
  let activeTrigger = null;
  let nextTrigger = thresholds[0];

  if (mobileActiveTrigger && currentLevel >= mobileActiveTrigger.level) {
    regime = 'MOBILE_ACTIVE';
    activeTrigger = mobileActiveTrigger;
    nextTrigger = null;
  } else if (mobileOrderTrigger && currentLevel >= mobileOrderTrigger.level) {
    regime = 'MOBILE_ORDERED';
    activeTrigger = mobileOrderTrigger;
    nextTrigger = mobileActiveTrigger || null;
  } else if (dutyTrigger && currentLevel >= dutyTrigger.level) {
    regime = 'FULL_DUTY';
    activeTrigger = dutyTrigger;
    nextTrigger = mobileOrderTrigger || mobileActiveTrigger || null;
  } else if (leadTrigger && currentLevel >= leadTrigger.level) {
    regime = 'LEAD_DUTY';
    activeTrigger = leadTrigger;
    nextTrigger = dutyTrigger || mobileOrderTrigger || null;
  } else {
    regime = 'STANDBY';
    activeTrigger = null;
    nextTrigger = leadTrigger;
  }

  let deltaText = '';
  let statusText = '';
  let nextDelta = null;
  let aboveDelta = null;

  if (nextTrigger) {
    nextDelta = Number((nextTrigger.level - currentLevel).toFixed(2));
  }
  if (activeTrigger) {
    aboveDelta = Number((currentLevel - activeTrigger.level).toFixed(2));
  }

  if (!activeTrigger) {
    const formattedNext = nextDelta !== null ? formatSpanUnit(Math.abs(nextDelta)) : '--';
    deltaText = `${formattedNext} to ${nextTrigger.label} (@ ${nextTrigger.level.toFixed(2)}m)`;
    statusText = deltaText;
  } else if (nextTrigger) {
    const formattedAbove = aboveDelta !== null ? formatSpanUnit(Math.abs(aboveDelta)) : '0cm';
    const formattedNext = nextDelta !== null ? formatSpanUnit(Math.abs(nextDelta)) : '--';
    deltaText = `Active (+${formattedAbove} above ${activeTrigger.label}) • ${formattedNext} to ${nextTrigger.label} (@ ${nextTrigger.level.toFixed(2)}m)`;
    statusText = `${formattedNext} to ${nextTrigger.label} (@ ${nextTrigger.level.toFixed(2)}m)`;
  } else {
    const formattedAbove = aboveDelta !== null ? formatSpanUnit(Math.abs(aboveDelta)) : '0cm';
    deltaText = `Active (+${formattedAbove} above ${activeTrigger.label}) • At/Above Maximum Trigger (@ ${activeTrigger.level.toFixed(2)}m)`;
    statusText = `Active (+${formattedAbove} above ${activeTrigger.label})`;
  }

  return {
    regime,
    statusText,
    deltaText,
    activeTrigger,
    nextTrigger,
    nextDelta,
    aboveDelta
  };
}

export function renderPumpTriggerGauge(pumpEval, drivingInfo) {
  if (!pumpEval || !Array.isArray(pumpEval.thresholds) || pumpEval.thresholds.length === 0) return '';

  const info = drivingInfo || {
    stationId: '52127',
    stationName: 'Curry Moor Basin',
    riverName: 'River Tone',
    currentLevel: 4.00,
    color: '#38bdf8',
    isStale: false,
    roleTag: 'Internal Moor Drain'
  };

  const currentLevel = (typeof info.currentLevel === 'number' && !isNaN(info.currentLevel)) ? info.currentLevel : 0;
  const deltaResult = getPumpTriggerDelta(pumpEval, currentLevel);

  const STAGE_FILL_COLORS = {
    0: '#38bdf8', // Standby / Calm Hydro Blue
    1: '#4ade80', // Permanent Duty Green
    2: '#facc15', // Mobile Ordered Yellow
    3: '#f87171', // Mobile Active Red
    4: '#ef4444'  // Critical Overspill Red
  };

  const fillColor = STAGE_FILL_COLORS[pumpEval.stage] || '#38bdf8';
  const regimeBadge = pumpEval.regimeTag || (pumpEval.isSummer ? '☀️ Summer Triggers' : '❄️ Winter Triggers');
  const progressPct = pumpEval.progressPct !== undefined ? pumpEval.progressPct : 0;

  const thresholdsHTML = pumpEval.thresholds.map((t, idx) => {
    const isTop = idx % 2 === 0;
    const isNext = deltaResult.nextTrigger && deltaResult.nextTrigger.label === t.label;
    const nextTargetClass = isNext ? ' tick-next-target' : '';
    return `
      <div class="gauge-tick ${isTop ? 'tick-top' : 'tick-bottom'}${nextTargetClass}" style="left: ${t.pct}%" title="${escapeAttr(t.label)}: ${t.level.toFixed(2)}m AOD">
        <span class="tick-line"></span>
        <span class="tick-label">${escapeHTML(t.label)}<br><strong>${t.level.toFixed(2)}m</strong></span>
      </div>
    `;
  }).join('');

  const drivingStageMarkup = info.isStale
    ? `<span class="stage-stale-tag" style="color: #f59e0b; font-weight: 600;">⚠️ Telemetry Offline (Baseline Fallback)</span>`
    : `<code style="color: #38bdf8; font-weight: 700; font-size: 0.82rem;">${currentLevel.toFixed(2)}m AOD</code>`;

  return `
    <div class="pump-trigger-gauge-box">
      <div class="gauge-header">
        <div>
          <span class="gauge-title">⚙️ ${escapeHTML(pumpEval.stationName || 'Pumping Operational Scale')}</span>
          <span class="gauge-subtitle-pill">${regimeBadge}</span>
          <span class="next-pill" title="Next operational trigger delta">${escapeHTML(deltaResult.deltaText)}</span>
        </div>
        <span class="stage-badge ${pumpEval.badgeClass}">${pumpEval.stageLabel}</span>
      </div>

      <div class="gauge-driving-attribution">
        <span>📡 Driven by: <strong>${escapeHTML(info.stationName)} (Station ${escapeHTML(info.stationId)})</strong> [${escapeHTML(info.roleTag || 'Internal Moor Drain')}]</span>
        <span class="driving-stage-display">${drivingStageMarkup}</span>
      </div>

      <div class="gauge-explainer-callout">
        <p>ℹ️ <strong>How this works:</strong> Pumping is triggered by water levels inside the moor drain (${escapeHTML(info.stationName)} – Station ${escapeHTML(info.stationId)}), not the river. When water rises in the moor, the pumps lift it over the bank into the ${escapeHTML(info.riverName || 'river')}.</p>
        <p class="gauge-explainer-sub">Operational triggers are inferred from the EA Somerset Levels Trigger Point Plan; live mechanical pump motor run-states are not broadcast.</p>
      </div>

      <div class="gauge-track-container">
        <div class="gauge-track-fill" style="width: ${progressPct}%; background: ${fillColor};"></div>
        <div class="gauge-pin" style="left: ${progressPct}%" title="Current Water Level: ${currentLevel.toFixed(2)}m AOD (${progressPct}% of scale window)">
          <span class="pin-bubble">${currentLevel.toFixed(2)}m</span>
          <span class="pin-head">▼</span>
        </div>
        ${thresholdsHTML}
      </div>

      <div class="gauge-legend">
        <span>⚪ Standby</span>
        <span>🟢 Lead Duty</span>
        <span>🟢 Full Duty</span>
        <span>🟡 Mobile Order</span>
        <span>🔴 Mobile Active</span>
      </div>
    </div>
  `;
}

/**
 * Hero-stat text for the four canonical sluice states. The state is inferred from the
 * Parrett / Sowy gauge levels; gate position is not broadcast, so it is never claimed.
 */
export function getSluiceHeroStateText(status) {
  switch (status) {
    case 'DIVERTING': return '🔵 DIVERTING';
    case 'THROTTLED': return '🟡 THROTTLED';
    case 'REVERSE_LOCK': return '🔴 REVERSE LOCK';
    case 'CLOSED': return '🔒 CLOSED · PENNING';
    default: return '⚪ UNCONFIRMED';
  }
}

/**
 * Describes a degraded station freshness for the sluice gauge, or null when healthy.
 * Wording is neutral: a static reading is not called a sensor fault.
 */
function describeSluiceStationDegradation(freshness, stage) {
  const f = freshness || {};
  if (f.isOffline) return { tag: '⚠️ Offline', reason: 'offline' };
  if (f.isFlatlined) {
    const staticVal = Number.isFinite(stage) ? `${stage.toFixed(2)}m` : null;
    return { tag: `⚠️ Reading static${staticVal ? ` (${staticVal})` : ''}`, reason: 'reading static' };
  }
  if (f.isStale) {
    const ageLabel = f.ageHours !== undefined && f.ageHours !== null ? `${f.ageHours}h` : 'stale';
    return { tag: `🕒 Stale (${ageLabel})`, reason: 'stale' };
  }
  return null;
}

export function renderSluiceOperationalGauge(sowyEval, opts = {}) {
  if (!sowyEval) return '';

  const regUp = STATION_REGISTRY['52233'];
  const regDown = STATION_REGISTRY['52234'];
  const minLevel = opts.sillM ?? regUp.sill_elevation_mAOD;
  const upAlert = regUp.alert_level_mAOD;
  const maxLevel = Number((upAlert + 0.10).toFixed(2));
  const headwall = regUp.headwall_elevation_mAOD;
  const trigger = opts.triggerM ?? regUp.diversion_trigger_mAOD;
  const downAlert = regDown.alert_level_mAOD;
  const approachingMargin = 0.20;

  const upStage = Number.isFinite(opts.upStage) ? opts.upStage : regUp.fallback_stage_mAOD;
  const downStage = Number.isFinite(opts.downStage) ? opts.downStage : null;
  const downFreshness = opts.downFreshness || {};
  const upFreshness = opts.upFreshness || {};
  const upDegradation = describeSluiceStationDegradation(upFreshness, upStage);
  const isDownstreamHealthy = Boolean(
    sowyEval.isDownstreamHealthy &&
    downStage !== null &&
    !downFreshness.isFlatlined &&
    !downFreshness.isStale &&
    !downFreshness.isOffline
  );

  const canonicalStatus = sowyEval.status || 'CLOSED';
  const isApproaching = canonicalStatus === 'CLOSED' && upStage >= (trigger - approachingMargin);

  const statusPresentation = {
    REVERSE_LOCK: { pill: '🔴 REVERSE LOCK', cls: 'sluice-status-reverse', fill: '#ef4444' },
    THROTTLED: { pill: '🟡 THROTTLED', cls: 'sluice-status-throttled', fill: '#f59e0b' },
    DIVERTING: { pill: '🔵 DIVERTING', cls: 'sluice-status-diverting', fill: '#0284c7' },
    CLOSED: isApproaching
      ? { pill: '🟡 CLOSED · APPROACHING TRIGGER', cls: 'sluice-status-approaching', fill: '#f59e0b' }
      : { pill: '🔒 CLOSED · PENNING', cls: 'sluice-status-closed', fill: '#38bdf8' }
  }[canonicalStatus] || { pill: '🔒 CLOSED · PENNING', cls: 'sluice-status-closed', fill: '#38bdf8' };

  const span = maxLevel - minLevel;
  const toPct = (val) => {
    if (!Number.isFinite(val) || span <= 0) return 0;
    return Math.max(0, Math.min(100, Number((((val - minLevel) / span) * 100).toFixed(1))));
  };

  const progressPct = toPct(upStage);
  const deltaToTrigger = Number((trigger - upStage).toFixed(2));
  const nextPillText = upStage >= trigger
    ? `+${Math.abs(deltaToTrigger).toFixed(2)}m above Diversion Trigger (@ ${trigger.toFixed(2)}m)`
    : `${deltaToTrigger.toFixed(2)}m to Diversion Trigger (@ ${trigger.toFixed(2)}m)`;

  const alertTickStateClass = upStage >= upAlert
    ? 'tick-alert-active'
    : (upStage >= (upAlert - 0.30) ? 'tick-alert-approaching' : 'tick-alert-dormant');

  const ticks = [
    { label: 'Sill', level: minLevel, side: 'tick-bottom tick-edge-start', extraClass: '' },
    { label: 'Headwall', level: headwall, side: 'tick-top', extraClass: '' },
    { label: 'Diversion Trigger', level: trigger, side: 'tick-bottom', extraClass: upStage < trigger ? 'tick-next-target' : '' },
    { label: 'Parrett Alert', level: upAlert, side: 'tick-top tick-edge-end', extraClass: alertTickStateClass }
  ];

  const ticksHTML = ticks.map((t) => {
    const pct = toPct(t.level);
    const cls = ['gauge-tick', t.side, t.extraClass].filter(Boolean).join(' ');
    return `
      <div class="${cls}" style="left: ${pct}%" title="${escapeAttr(t.label)}: ${t.level.toFixed(2)}m AOD">
        <span class="tick-line"></span>
        <span class="tick-label">${escapeHTML(t.label)}<br><strong>${t.level.toFixed(2)}m</strong></span>
      </div>
    `;
  }).join('');

  let deltaHtml;
  let downstreamValHtml;
  let degradedNoteHtml = '';

  if (isDownstreamHealthy) {
    const deltaH = Number((upStage - downStage).toFixed(2));
    const deltaSign = deltaH >= 0 ? '+' : '';
    deltaHtml = `<span class="sluice-delta-pill">➔ Δh: ${deltaSign}${deltaH.toFixed(2)}m</span>`;
    downstreamValHtml = `<code class="sluice-attr-val">${downStage.toFixed(2)}m AOD</code> <span class="sluice-cap-tag">(Cap/Alert ${downAlert.toFixed(2)}m)</span>`;
  } else {
    const downDegradation = describeSluiceStationDegradation(downFreshness, downStage);
    const downStatusTag = downDegradation?.tag || '⚠️ Unavailable';
    const downReason = downDegradation?.reason || 'unavailable';
    deltaHtml = `<span class="sluice-delta-pill sluice-delta-unavailable" role="status">➔ Head Drop: Unavailable</span>`;
    downstreamValHtml = `<span class="stage-stale-tag">${escapeHTML(downStatusTag)}</span> <span class="sluice-cap-tag">(Cap/Alert ${downAlert.toFixed(2)}m)</span>`;
    degradedNoteHtml = `<p class="gauge-explainer-sub sluice-degraded-note">⚠️ Downstream Sowy gauge (52234) is currently ${escapeHTML(downReason)}; head drop cannot be verified and status is inferred from upstream Parrett (52233) only.</p>`;
  }

  return `
    <section class="pump-trigger-gauge-box sluice-operational-gauge-box" data-status="${escapeAttr(canonicalStatus)}" aria-label="Monk's Leaze Clyse Sluice Operational Scale">
      <div class="gauge-header">
        <div>
          <span class="gauge-title">🚰 Monk's Leaze Clyse Intake Scale</span>
          <span class="gauge-subtitle-pill">Parrett (52233) ➔ Sowy (52234)</span>
          <span class="next-pill" title="Distance to EA Diversion Trigger">${escapeHTML(nextPillText)}</span>
        </div>
        <span class="stage-badge ${statusPresentation.cls}">${statusPresentation.pill}</span>
      </div>

      <div class="sluice-dual-attribution" role="group" aria-label="Upstream and downstream sensor comparison">
        <div class="sluice-attr-node">
          <span class="sluice-attr-role">Upstream · Parrett (52233)</span>
          <span class="sluice-attr-val-wrap">
            <code class="sluice-attr-val">${upStage.toFixed(2)}m AOD</code>
            ${upDegradation ? `<span class="stage-stale-tag">${escapeHTML(upDegradation.tag)}</span>` : ''}
          </span>
        </div>
        <div class="sluice-attr-delta">
          ${deltaHtml}
        </div>
        <div class="sluice-attr-node sluice-attr-right">
          <span class="sluice-attr-role">Downstream · Sowy (52234)</span>
          <span class="sluice-attr-val-wrap">${downstreamValHtml}</span>
        </div>
      </div>

      <div class="gauge-explainer-callout">
        <p>ℹ️ <strong>How this works:</strong> Operational status is inferred from River Parrett stage (52233) relative to the EA Somerset Levels Trigger Point Plan, as live penstock actuator SCADA is not broadcast publicly.</p>
        ${degradedNoteHtml}
        ${upDegradation ? `<p class="gauge-explainer-sub sluice-degraded-note">⚠️ Upstream Parrett gauge (52233) is currently ${escapeHTML(upDegradation.reason)}; the stage shown may not be current, so the inferred clyse state is unconfirmed.</p>` : ''}
      </div>

      <div class="gauge-track-container sluice-track">
        <div class="gauge-track-fill" style="width: ${progressPct}%; background: ${statusPresentation.fill};"></div>
        <div class="gauge-pin sluice-gauge-pin" style="left: ${progressPct}%" title="Current Parrett Level: ${upStage.toFixed(2)}m AOD (${progressPct}% of scale window)">
          <span class="pin-bubble">${upStage.toFixed(2)}m</span>
          <span class="pin-stem" aria-hidden="true"></span>
          <span class="pin-head" aria-hidden="true">▼</span>
        </div>
        ${ticksHTML}
      </div>

      <div class="gauge-legend">
        <span>🔒 Closed · Penning</span>
        <span>🟡 Approaching / Throttled</span>
        <span>🔵 Diverting (≥${trigger.toFixed(2)}m)</span>
        <span>🔴 Reverse Lock</span>
      </div>
    </section>
  `;
}

export { renderMicroSparkline };

export function renderSingleSparkline(pointsInput, strokeColor = '#4ade80', options = {}) {
  const activeRangeLabel = currentActiveRange === 'custom'
    ? (currentCustomRange?.label || 'Custom')
    : (typeof currentActiveRange !== 'undefined' ? currentActiveRange : '24h');
  return renderSingleSparklineCore(pointsInput, strokeColor, {
    rangeLabel: options.rangeLabel || activeRangeLabel,
    ...options
  });
}

export function renderDualSparkline(seaInput, inlandInput, isTideLocked, options = {}) {
  // Uses Estuarine Deep Blue #0284c7 for sea tide stream, preventing warning orange collisions (UI-COL-02)
  return renderDualSparklineCore(seaInput, inlandInput, isTideLocked, {
    secondaryColor: options.secondaryColor || '#0284c7',
    currentRange: options.currentRange || (typeof currentActiveRange !== 'undefined' ? currentActiveRange : '24h'),
    ...options
  });
}

const CARD_CAMERA_MAP = Object.freeze({
  'card-52118': Object.freeze({
    stationId: '52118',
    stationLabel: 'Hookbridge Spillway & Curry Moor (52118 / 52127)',
    cameraIds: Object.freeze(['hookbridge_crest', 'currymoor_ps', 'stanmoor_ps'])
  }),
  'card-52127': Object.freeze({
    stationId: '52127',
    stationLabel: 'Athelney Spillway & Curry Moor (52127)',
    cameraIds: Object.freeze(['athelney_spillway', 'athelney_gauge', 'currymoor_ps'])
  }),
  'card-52158': Object.freeze({
    stationId: '52158',
    stationLabel: 'Baltmoor Wall & Northmoor (52158 / 52159)',
    cameraIds: Object.freeze(['baltmoor_wall', 'northmoor_ps', 'northmoor_drain', 'saltmoor_drain', 'saltmoor_river'])
  }),
  'card-52233': Object.freeze({
    stationId: '52233',
    stationLabel: "Monk's Leaze Clyse & Allermoor (52233 / 52234)",
    cameraIds: Object.freeze(['monks_leaze_clyse', 'allermoor_spillway', 'oath_lock_sluice'])
  }),
  'card-52163': Object.freeze({
    stationId: '52163',
    stationLabel: 'Dunball Sea Outfall (52163 / E9094)',
    cameraIds: Object.freeze(['dunball_northern_flap', 'dunball_southern_flap', 'dunball_ksd_approach', 'dunball_pump_pipework'])
  }),
  'card-52120': Object.freeze({
    stationId: '52120',
    stationLabel: 'Huish Episcopi & Midelney (52120 / 52153)',
    cameraIds: Object.freeze(['huish_episcopi_ps', 'midelney_ps'])
  })
});

function buildCardStageReadingsForTimeMachine(stationId, timestampIso) {
  const measures = latestDbData?.measures || {};
  const targetMs = timestampIso ? Date.parse(timestampIso) : NaN;
  const PAIR_STATIONS = {
    '52118': ['52118', '52127'],
    '52127': ['52127', '52159'],
    '52158': ['52158', '52159'],
    '52233': ['52233', '52234'],
    '52163': ['52163', 'E9094'],
    '52120': ['52120', '52153']
  };
  const stationIds = PAIR_STATIONS[stationId] || [stationId];
  const out = [];
  for (const stId of stationIds) {
    const reg = STATION_REGISTRY[stId];
    if (!reg) continue;
    const key = Object.keys(measures).find(k => k.startsWith(`${stId}-`)) || reg.measure_id;
    const series = Array.isArray(measures[key]) ? measures[key] : [];
    const datum = (reg.datum_offset_mAOD === null || reg.is_relative_datum) ? 0 : (reg.datum_offset_mAOD ?? 0);
    let chosen = null;
    if (series.length > 0 && Number.isFinite(targetMs)) {
      let bestDiff = Infinity;
      for (const item of series) {
        const ms = item?.dateTime ? Date.parse(item.dateTime) : NaN;
        if (!Number.isFinite(ms)) continue;
        const diff = Math.abs(ms - targetMs);
        if (diff < bestDiff) {
          bestDiff = diff;
          chosen = item;
        }
      }
    } else if (series.length > 0) {
      chosen = series[0];
    }
    const rawVal = chosen && typeof chosen.value === 'number' && Number.isFinite(chosen.value) ? chosen.value : null;
    const isRel = reg.datum_offset_mAOD === null || Boolean(reg.is_relative_datum);
    out.push({
      station_id: stId,
      label: `${reg.name || stId} (${stId})`,
      stage_mAOD: (!isRel && rawVal !== null) ? Number((rawVal + datum).toFixed(2)) : null,
      stage_local: (isRel && rawVal !== null) ? Number(rawVal.toFixed(2)) : null,
      unit: isRel ? (reg.stage_unit || 'm') : 'mAOD',
      timestamp: chosen?.dateTime || timestampIso || new Date().toISOString()
    });
  }
  return out;
}

function bindCardCameraTimeMachineTriggers(container) {
  if (!container || container._tmDelegatedBound) return;
  container._tmDelegatedBound = true;
  container.addEventListener('click', (e) => {
    const btn = e.target.closest('.camera-timemachine-trigger');
    if (!btn) return;
    e.preventDefault();
    const stationId = btn.getAttribute('data-tm-station') || '';
    const rawCameras = btn.getAttribute('data-tm-cameras') || '';
    const cameraIds = rawCameras
      ? rawCameras.split(',').map(s => s.trim()).filter(Boolean)
      : resolveTimeMachineCameraIds(stationId);
    const timestampIso = new Date().toISOString();
    const cardMeta = CARD_CAMERA_MAP[`card-${stationId}`] || null;
    openCameraTimeMachine({
      stationId,
      cameraIds,
      timestampIso,
      stageReadings: buildCardStageReadingsForTimeMachine(stationId, timestampIso),
      stationLabel: cardMeta?.stationLabel || STATION_REGISTRY[stationId]?.name || `Station ${stationId}`
    }, btn);
  });
}

export function bindSparklineEvents(container = document) {
  bindCardCameraTimeMachineTriggers(container);
  return bindSparklineEventsCore(container, {
    stickyDelay: 1200,
    refreshController,
    onHoverChange: (ratio) => {
      currentHoverRatio = ratio;
      isUserInspecting = ratio !== null;
      updateCountdownDisplay();
    },
    onPointClick: (pt) => {
      if (!pt || !pt.cardId) return;
      const cfg = CARD_CAMERA_MAP[pt.cardId];
      if (!cfg) return;
      const cameraIds = resolveTimeMachineCameraIds(cfg.stationId, cfg.cameraIds);
      if (cameraIds.length === 0) return;
      const timestampIso = pt.timestamp || latestSystemTimestamps?.latest_ea_reading_at || new Date().toISOString();
      openCameraTimeMachine({
        stationId: cfg.stationId,
        cameraIds,
        timestampIso,
        stageReadings: buildCardStageReadingsForTimeMachine(cfg.stationId, timestampIso),
        stationLabel: cfg.stationLabel
      }, pt.wrapper);
    }
  });
}

// ============================================================================
// Catchment Rainfall Summary Helpers (Overview Header Pill & Summary Banner)
// Full Two-Pillar model & 14-gauge inline view live on rainfall.html / rainfall.js
// ============================================================================

/**
 * Fetches `/api/rainfall` from the local backend cache.
 * Returns null gracefully on network or parse error.
 */
export async function fetchRainfallFromDB() {
  try {
    const res = await fetch('/api/rainfall');
    if (!res || !res.ok) return null;
    const data = await res.json();
    if (data && data.status === 'ok') {
      return data;
    }
  } catch (err) {
    console.warn('Failed to fetch from /api/rainfall:', err);
  }
  return null;
}

export async function fetchWeatherWarningsFromDB() {
  try {
    const res = await fetch('/api/warnings/weather');
    if (!res || !res.ok) return null;
    const data = await res.json();
    if (data && data.status === 'ok') return data;
  } catch (err) {
    console.warn('Failed to fetch from /api/warnings/weather:', err);
  }
  return null;
}

export async function fetchForecastFromDB() {
  try {
    const res = await fetch('/api/forecast');
    if (!res || !res.ok) return null;
    const data = await res.json();
    if (data && typeof data.status === 'string') return data;
  } catch (err) {
    console.warn('Failed to fetch from /api/forecast:', err);
  }
  return null;
}

const CATCHMENT_WETNESS_PILL_MAP = Object.freeze({
  DRY_LOW: Object.freeze({ icon: '☀️', label: 'Catchment: Dry baseflow', badgeClass: 'sponge-dry' }),
  TYPICAL: Object.freeze({ icon: '🌱', label: 'Catchment: Typical baseflow', badgeClass: 'sponge-moist' }),
  WET_WINTER: Object.freeze({ icon: '💧', label: 'Catchment: Wet baseflow', badgeClass: 'sponge-saturated' }),
  SATURATED: Object.freeze({ icon: '🌊', label: 'Catchment: Saturated baseflow', badgeClass: 'sponge-waterlogged' })
});

function formatOverviewSpongeMeta(saturation, catchmentWetness = null) {
  const cw = catchmentWetness && typeof catchmentWetness === 'object' ? catchmentWetness : null;
  const cwFresh = Boolean(
    cw &&
    (cw.status === 'live' || cw.status === 'partial') &&
    Number(cw.reporting_feeders_count) > 0 &&
    cw.regime &&
    CATCHMENT_WETNESS_PILL_MAP[cw.regime]
  );
  if (cwFresh) {
    const pillMeta = CATCHMENT_WETNESS_PILL_MAP[cw.regime];
    const disclaimer = 'Ambient catchment wetness context — not an official flood warning';
    const pct = typeof cw.median_percentile === 'number' && Number.isFinite(cw.median_percentile)
      ? `${Math.round(cw.median_percentile)}th %ile`
      : null;
    const tooltip = pct
      ? `${disclaimer} (${pct}, ${cw.reporting_feeders_count}/${cw.total_feeders_count || 4} Somerset feeders)`
      : disclaimer;
    return {
      pillHtml: `<a href="/rainfall.html#catchment-wetness-section" class="sponge-inline-pill ${escapeAttr(pillMeta.badgeClass)}" aria-label="${escapeAttr(disclaimer)}" title="${escapeAttr(disclaimer)}">${escapeHTML(pillMeta.icon)} ${escapeHTML(pillMeta.label)}</a>`,
      tooltip
    };
  }

  if (!saturation || typeof saturation !== 'object') return null;
  const days = Number(saturation.window_days_available) || 0;
  if (saturation.is_cold_start || typeof saturation.api_30_mm !== 'number' || !Number.isFinite(saturation.api_30_mm)) {
    const tooltip = `30-Day Weighted Rainfall (API₃₀): ${days}/30 days observed (partial archive; paired with upland baseflow)`;
    return {
      pillHtml: `<a href="/rainfall.html#rainfall-history-section" class="sponge-inline-pill sponge-partial" title="${escapeAttr(tooltip)}">🕒 Recent rain: Partial (${days}/30d)</a>`,
      tooltip
    };
  }
  const regimeMeta = classifyApi30Regime(saturation.api_30_mm);
  const plainBannerLabel = regimeMeta.code === 'WATERLOGGED'
    ? 'Recent rain: Sustained wet'
    : (regimeMeta.code === 'SATURATED'
      ? 'Recent rain: Heavy'
      : (regimeMeta.code === 'MOIST' ? 'Recent rain: Moderate' : 'Recent rain: Light'));
  const tooltip = `30-Day Weighted Rainfall (API₃₀): ${regimeMeta.display_label} (${saturation.api_30_mm.toFixed(1)} mm, ${days}/30d) — ${regimeMeta.description}`;
  return {
    pillHtml: `<a href="/rainfall.html#rainfall-history-section" class="sponge-inline-pill ${escapeAttr(regimeMeta.badge_class)}" title="${escapeAttr(tooltip)}">${escapeHTML(regimeMeta.icon)} ${escapeHTML(plainBannerLabel)}</a>`,
    tooltip
  };
}

/**
 * Updates the Level 0 neutral meteorological badge in the secondary header bar (#basin-rain-pill).
 * Rainfall never enters the primary life-safety #alert-banner.
 *
 * @param {object|null|undefined} rainfallData
 * @param {object|null|undefined} [fallbackSummary=null]
 * @param {object|null|undefined} [fallbackSaturation=null]
 * @param {object|null|undefined} [fallbackCatchmentWetness=null]
 */
export function updateBasinRainHeaderBadge(
  rainfallData,
  fallbackSummary = null,
  fallbackSaturation = null,
  fallbackCatchmentWetness = null
) {
  if (typeof document === 'undefined') return;
  const pill = document.getElementById('basin-rain-pill');
  if (!pill) return;

  const meta = getRainfallBadgeMeta(rainfallData, fallbackSummary);
  pill.className = `basin-rain-pill ${meta.pillClass}`;
  const val1h = meta.isAllStale ? '—' : `${meta.basin1h.toFixed(1)}mm`;
  const val24h = meta.isAllStale ? '—' : `${meta.basin24h.toFixed(1)}mm`;
  pill.textContent = `🌧️ Basin Rain: ${val1h} (1h) | ${val24h} (24h) • ${meta.headerSuffix}`;

  const sat = rainfallData?.catchment_saturation || fallbackSaturation || null;
  const wetness = rainfallData?.catchment_wetness || fallbackCatchmentWetness || null;
  const sponge = formatOverviewSpongeMeta(sat, wetness);
  const baseTitle = `Basin-wide average rainfall across ${Object.keys(RAINGAUGE_REGISTRY).length} Environment Agency Tipping-Bucket Raingauges (OGL v3.0) — open full Catchment Rainfall view`;
  pill.title = sponge ? `${baseTitle} • ${sponge.tooltip}` : baseTitle;
}

/**
 * Updates the compact 1-row Catchment Rainfall Summary Banner on Overview (#rainfall-summary-banner).
 *
 * @param {object|null|undefined} rainfallData
 * @param {object|null|undefined} [fallbackSummary=null]
 * @param {object|null|undefined} [fallbackSaturation=null]
 * @param {object|null|undefined} [forecastData=latestForecastData]
 * @param {object} [alertContext={}]
 * @param {object|null|undefined} [fallbackCatchmentWetness=null]
 */
export function updateRainfallSummaryBanner(
  rainfallData,
  fallbackSummary = null,
  fallbackSaturation = null,
  forecastData = latestForecastData,
  alertContext = {},
  fallbackCatchmentWetness = null
) {
  if (typeof document === 'undefined') return;
  const banner = document.getElementById('rainfall-summary-banner');
  const textEl = document.getElementById('rainfall-banner-text');
  if (!banner || !textEl) return;

  const meta = getRainfallBadgeMeta(rainfallData, fallbackSummary);
  banner.className = `rainfall-summary-banner ${meta.pillClass}`;
  const radarLive = rainfallData?.radar && !rainfallData.radar.is_stale && rainfallData.radar.basin_summary;
  const radarCue = radarLive
    ? ` • Radar: ${escapeHTML(radarLive.coverage_label)} (${Math.round(radarLive.wet_pct)}%)`
    : '';
  const forecastCueObj = formatOverviewForecastCue(forecastData, alertContext);
  const forecastCue = forecastCueObj?.text
    ? ` <span class="rainfall-forecast-inline ${escapeAttr(forecastCueObj.cls)}">· ${escapeHTML(forecastCueObj.text)}</span>`
    : '';
  const sat = rainfallData?.catchment_saturation || fallbackSaturation || null;
  const wetness = rainfallData?.catchment_wetness || fallbackCatchmentWetness || null;
  const sponge = formatOverviewSpongeMeta(sat, wetness);
  const spongeCue = sponge ? ` ${sponge.pillHtml}` : '';
  const mainHref = (activeCatchmentId && activeCatchmentId !== 'somerset')
    ? `/rainfall.html?catchment=${encodeURIComponent(activeCatchmentId)}`
    : '/rainfall.html';
  const actionLink = document.getElementById('rainfall-banner-link');
  if (actionLink) {
    actionLink.setAttribute('href', mainHref);
  }
  const mainContent = meta.isAllStale
    ? `${escapeHTML(meta.icon)} <strong>Catchment Rainfall:</strong> Awaiting Live TBR${radarCue}${forecastCue}`
    : `${escapeHTML(meta.icon)} <strong>Catchment Rainfall:</strong> ${escapeHTML(meta.headerSuffix)} • ${meta.basin1h.toFixed(1)}mm (1h) | ${meta.basin24h.toFixed(1)}mm (24h)${radarCue}${forecastCue}`;
  textEl.innerHTML = `<a href="${mainHref}" class="rainfall-banner-main-link">${mainContent}</a>${spongeCue}`;

  const bannerInner = document.getElementById('rainfall-banner-inner');
  if (bannerInner && !bannerInner.dataset.rainTapBound) {
    bannerInner.dataset.rainTapBound = 'true';
    bannerInner.addEventListener('click', (evt) => {
      const target = evt.target;
      if (target && typeof target.closest === 'function' && target.closest('a, button, .sponge-inline-pill')) {
        return;
      }
      if (typeof window !== 'undefined' && window.location) {
        window.location.href = mainHref;
      }
    });
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initApp);
  } else {
    initApp();
  }
}
