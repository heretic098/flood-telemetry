/**
 * Config-Driven Dashboard Archetype Card Renderers (Issue #120)
 *
 * Breaks up `refreshLiveDashboard()` in `src/js/app.js` into 5 focused,
 * catchment-config-driven card archetype renderers:
 *   - spillway_polder
 *   - inter_moor_spillway
 *   - relief_sluice
 *   - tidal_outfall
 *   - confluence_tributaries
 *
 * Preserves 100% DOM, evaluation, fault-isolation, and accessibility parity.
 */

import {
  evaluateSpillway,
  evaluateGateState,
  evaluateSowyChannel,
  evaluateAthelneySpillway,
  evaluateGravityClyse,
  evaluateBeerWall,
  evaluateOathLock,
  evaluateDunballEmergencyPumping,
  evaluateHuishEpiscopi,
  evaluateMidelney,
  getActiveCrestHeight,
  STATION_REGISTRY,
  HYDRO_THRESHOLDS,
  computeTrendVector,
  computeStageRates,
  disambiguateRiverTrend,
  evaluateStationFreshness,
  getStationReadingsFromMeasures,
  getValidStageOrFallback,
  formatClearanceText,
  escapeHTML,
  escapeAttr,
  formatHeadDelta
} from '../hydro_engine.js';
import { renderJargonTerm } from '../jargon_popover.js';
import { renderTideOutlookPanel } from './tide_outlook_ui.js';

export const FALLBACK_SOMERSET_DASHBOARD_CARDS = Object.freeze([
  { id: 'card-52118', archetype: 'spillway_polder', station_id: '52118', moor_id: '52127', moor_key: 'curry_moor', title: 'Curry Moor System', fallback_title: 'Curry Moor System' },
  { id: 'card-52127', archetype: 'inter_moor_spillway', station_id: '52127', downstream_station_id: '52159', moor_key: 'curry_moor', title: 'Athelney Spillway (Inter-Moor Relief)', fallback_title: 'Athelney Spillway' },
  { id: 'card-52158', archetype: 'spillway_polder', station_id: '52158', moor_id: '52159', moor_key: 'northmoor', title: 'Northmoor & Saltmoor', fallback_title: 'Northmoor & Saltmoor' },
  { id: 'card-52233', archetype: 'relief_sluice', station_id: '52233', downstream_station_id: '52234', moor_key: 'sowy_channel', title: 'Sowy Relief Channel', fallback_title: 'Sowy Relief Channel & Sedgemoor Drain' },
  { id: 'card-52163', archetype: 'tidal_outfall', station_id: '52163', inland_station_id: 'E9094', moor_key: 'dunball_outfall', title: 'Dunball Sea Outfall', fallback_title: 'Dunball Clyse & Sea Outfall', fallback_station_id: 'E9094' },
  { id: 'card-52120', archetype: 'confluence_tributaries', station_id: '52120', secondary_station_id: '52153', drain_station_id: '52152', moor_key: 'langport_confluence', title: 'Langport Confluence & Tributaries', fallback_title: 'Langport Confluence & Tributaries' }
]);

function formatPumpPillMode(pumpEval) {
  if (pumpEval.stage === 0) return '⚪ STANDBY';
  if (pumpEval.mode === 'PARTIAL_DUTY') return '🟢 LEAD DUTY';
  if (pumpEval.mode === 'FULL_CAPACITY') return '🟢 FULL DUTY';
  if (pumpEval.mode === 'MOBILE_ORDERED') return '🟡 MOBILE ORDERED';
  if (pumpEval.mode === 'EMERGENCY_MOBILE_ACTIVE') return '🔴 MOBILE ACTIVE';
  return '🚨 CRITICAL';
}

function applyStaleBadgeFallback(evalObj, staleInfo) {
  if (staleInfo && staleInfo.isStale && (evalObj.badgeClass === 'badge-secure' || evalObj.code === 'SECURE')) {
    evalObj.badgeClass = staleInfo.badgeClass || 'badge-stale';
    evalObj.symbol = staleInfo.isOffline ? '⚠️' : '🕒';
    evalObj.label = `${evalObj.label} (UNCONFIRMED - ${staleInfo.isOffline ? 'OFFLINE' : 'STALE'})`;
  }
  return evalObj;
}

function formatGaugeStaleTag(freshness, { includeFlatlined = false } = {}) {
  if (!freshness?.isStale) return null;
  if (freshness.isOffline) return '⚠️ OFFLINE';
  if (includeFlatlined && freshness.isFlatlined) return '⚠️ READING STATIC';
  return `⚠️ STALE (${freshness.ageHours}h)`;
}

/**
 * Archetype 1: Spillway + Embanked Polder System (`card-52118`, `card-52158`)
 */
export function renderSpillwayPolderCard(cardCfg, ctx) {
  const {
    hydroConfig,
    effectiveWindowEndDate,
    regime,
    isSummerRegime,
    telemetry,
    activeEventsMap,
    evidenceByAsset,
    effectiveWaveLag,
    athelneyConfig,
    athelneyCrest,
    athelneySpillway,
    ui
  } = ctx;

  const isCurryMoor = cardCfg.station_id === '52118' || cardCfg.moor_key === 'curry_moor';

  if (isCurryMoor) {
    const {
      cmRiverReadings, cmRiverLevel, cmMoorLevel,
      cmRiverHistory, cmMoorHistory,
      cmRiverFreshness, cmMoorFreshness, cmIsStale, cmStaleInfo,
      dunballSea, dbMeasures, traj52127
    } = telemetry;

    const hookbridgeConfig = hydroConfig?.moors?.curry_moor?.spillway;
    const hookbridgeCrest = getActiveCrestHeight(hookbridgeConfig, effectiveWindowEndDate, 7.45);
    const hookbridgeHist = hookbridgeConfig?.crest_history || [];
    const hookbridgeScheme = hookbridgeHist.length ? hookbridgeHist[hookbridgeHist.length - 1].notes : 'EA Survey Baseline';

    const cmEval = applyStaleBadgeFallback(
      { ...evaluateSpillway(cmRiverLevel, cmMoorLevel, hookbridgeCrest), name: 'Curry Moor System' },
      cmIsStale ? cmStaleInfo : null
    );
    ctx.evals.push(cmEval);

    const currymoorPump = ui.getPumpEvaluation('currymoor_ps', cmMoorLevel, 'curry_moor', 'Currymoor PS', 2);
    const stanmoorPump = ui.getPumpEvaluation('stanmoor_ps', cmMoorLevel, 'curry_moor', 'Stanmoor PS', 2);
    const cmGravitySluice = evaluateGravityClyse(cmMoorLevel, cmRiverLevel, 'Currymoor Sluice');

    const cmRiverColor = cmEval.code === 'OVERTOPPING' ? '#f87171' : (cmRiverFreshness.isStale ? '#f59e0b' : '#4ade80');
    const cmMoorColor = cmMoorFreshness.isStale ? '#f59e0b' : '#38bdf8';
    const cmTriggerDelta = ui.getPumpTriggerDelta(currymoorPump, cmMoorLevel);
    const stanmoorTriggerDelta = ui.getPumpTriggerDelta(stanmoorPump, cmMoorLevel);

    const currymoorPillMode = formatPumpPillMode(currymoorPump);
    const stanmoorPillMode = formatPumpPillMode(stanmoorPump);

    const hookbridgeActive = activeEventsMap.get('hookbridge');
    const bpReadings = dbMeasures?.['52162-level-stage-i-15_min-mAOD'];
    const bpStage = bpReadings?.[0]?.value ?? bpReadings?.[0] ?? null;
    const cmTrend = disambiguateRiverTrend(cmRiverReadings, bpStage, dunballSea);
    const cmClearanceFormatted = formatClearanceText(hookbridgeCrest - cmRiverLevel, 'crest');
    const cmClearanceWithTrend = `${cmClearanceFormatted} (${cmTrend})${hookbridgeActive?.duration_formatted ? ` • ⏱️ ${hookbridgeActive.duration_formatted}` : ''}`;

    const cmHeroBanner = ui.renderHeroSpillwayBanner({
      icon: '⚡',
      title: 'Hookbridge Spillway Status',
      mainMetricValue: cmRiverLevel.toFixed(2),
      mainMetricUnit: 'm AOD (Tone Stage)',
      clearanceText: cmClearanceWithTrend,
      minLevel: 5.50,
      maxLevel: hookbridgeCrest,
      currentLevel: cmRiverLevel,
      minLabel: 'Normal Stage: 5.50m',
      maxLabel: `Crest: ${hookbridgeCrest.toFixed(2)}m AOD`,
      isAlert: cmEval.code === 'OVERTOPPING' || cmEval.code === 'NEAR_CREST',
      staleInfo: cmStaleInfo,
      stats: [{ label: 'Surveyed Crest', value: `${hookbridgeCrest.toFixed(2)}m AOD` }]
    });

    return ui.createMoorCard({
      title: cardCfg.title || 'Curry Moor System',
      cardId: 'card-52118',
      stationId: '52118',
      cameraGuideSite: 'hookbridge',
      visualEvidenceEvent: evidenceByAsset.get('hookbridge') || evidenceByAsset.get('curry_moor') || null,
      heroBanner: cmHeroBanner,
      waveTransitHtml: ui.renderWaveTransitCardHtml(effectiveWaveLag, 'card-52118'),
      riverTag: `Catchment: River Tone (${regime.label})`,
      eval: cmEval,
      staleInfo: cmStaleInfo,
      provenanceTag: '📋 EA TRIGGER PLAN',
      provenanceClass: 'prov-medium',
      metricText: `${cmRiverLevel.toFixed(2)}m AOD`,
      clearanceText: cmClearanceWithTrend,
      narrative: `Curry Moor drain sits at ${cmMoorLevel.toFixed(2)}m AOD (${isSummerRegime ? 'normal summer target 4.30–4.45m' : 'winter target 3.40–4.50m'}). ${cmEval.narrative}`,
      pills: [
        {
          html: `<strong>Athelney Spillway (Outflow):</strong> ${athelneySpillway.statusText}`,
          tooltip: `📍 Athelney Crest: ${athelneyCrest.toFixed(2)}m AOD (Standard Profile) | Overflow out of Curry Moor (52127) across Cuts Road toward Northmoor when basin stage ≥ 7.35m AOD`
        },
        `<strong>Currymoor Gravity ${renderJargonTerm('Clyse')}:</strong> ${cmGravitySluice.statusText}`,
        {
          html: `<strong>Currymoor PS:</strong> ${currymoorPillMode} (Curry Moor ${cmMoorLevel.toFixed(2)}m • ${cmTriggerDelta.statusText})`,
          tooltip: '📍 Currymoor Pumping Station: Driven by water stage in Curry Moor Basin (Station 52127), NOT the River Tone. Inferred from EA Trigger Point Plan.'
        },
        {
          html: `<strong>Stanmoor PS:</strong> ${stanmoorPillMode} (Curry Moor ${cmMoorLevel.toFixed(2)}m • ${stanmoorTriggerDelta.statusText})`,
          tooltip: '📍 Stanmoor Pumping Station: Driven by water stage in Curry Moor Basin (Station 52127). Inferred from EA Trigger Point Plan.'
        },
        ui.buildOverviewTrajectoryPill('Curry Moor 6h Trajectory (52127)', traj52127)
      ],
      camLinks: [
        { label: 'Hookbridge Spillway', url: 'https://thecfh.org/parretttonewsom.php#hook', title: 'View 3-min EA Snapshot Camera at Hookbridge' },
        { label: 'Athelney Spillway', url: 'https://thecfh.org/parretttonewsom.php#athelneyspillway', title: 'View 3-min EA Snapshot Camera at Athelney' },
        { label: 'Currymoor PS', url: 'https://thecfh.org/parretttonewsom.php#currymoor', title: 'View 3-min EA Snapshot Camera at Currymoor PS' }
      ],
      spillwayMeta: { crest: hookbridgeCrest.toFixed(2), scheme: hookbridgeScheme },
      sparkline: ui.renderDualSparkline(cmRiverHistory, cmMoorHistory, false, {
        secondaryName: 'River Tone',
        primaryName: 'Curry Moor',
        secondaryColor: cmRiverColor,
        primaryColor: cmMoorColor,
        showTideLock: false,
        statusPill: `Moor ${cmMoorLevel.toFixed(2)}m • ${cmTriggerDelta.statusText}`,
        streamLabel: `<span class="sparkline-legend-item"><span class="stream-dot" style="background:${cmRiverColor}; color:${cmRiverColor}"></span><span class="sparkline-title">River Tone (52118) <span class="nowrap-tag">[Receiving River]</span></span></span> <span style="color:#64748b; font-size:0.65rem;">vs</span> <span class="sparkline-legend-item"><span class="stream-dot" style="background:#38bdf8; color:#38bdf8"></span><span class="sparkline-title">Moor Drain (52127) <span class="nowrap-tag">[🎯 Drives Pumps]</span></span></span>`
      }),
      pumpGauge: ui.renderPumpTriggerGauge(currymoorPump, {
        stationId: '52127',
        stationName: 'Curry Moor Basin',
        riverName: 'River Tone',
        currentLevel: cmMoorLevel,
        color: '#38bdf8',
        isStale: cmMoorFreshness.isStale,
        roleTag: 'Internal Moor Drain'
      }),
      gauges: [
        {
          name: 'River Tone (Currymoor PS)',
          id: '52118',
          value: `${cmRiverLevel.toFixed(2)}m AOD`,
          history: cmRiverHistory,
          color: cmRiverFreshness.isStale ? '#f59e0b' : '#4ade80',
          link: 'https://check-for-flooding.service.gov.uk/station/3073',
          staleTag: formatGaugeStaleTag(cmRiverFreshness)
        },
        {
          name: 'Curry Moor Basin',
          id: '52127',
          value: `${cmMoorLevel.toFixed(2)}m AOD`,
          history: cmMoorHistory,
          color: cmMoorFreshness.isStale ? '#f59e0b' : '#38bdf8',
          link: 'https://check-for-flooding.service.gov.uk/station/3064',
          staleTag: formatGaugeStaleTag(cmMoorFreshness)
        }
      ],
      extLinks: [
        { label: '🗺️ View on River Map ↗', url: 'topology.html?station=52118' },
        { label: '📷 Live Curry Moor Webcams (thecfh.org#hook) ↗', url: 'https://thecfh.org/parretttonewsom.php#hook' },
        { label: '📊 GOV.UK Tone Stage (3073) ↗', url: 'https://check-for-flooding.service.gov.uk/station/3073' },
        { label: '📊 GOV.UK Moor Stage (3064) ↗', url: 'https://check-for-flooding.service.gov.uk/station/3064' },
        { label: 'EA Data (52118) ↗', url: 'https://environment.data.gov.uk/flood-monitoring/id/stations/52118.html' },
        { label: '📄 EA Trigger Plan ↗', url: 'https://www.gov.uk/government/publications/somerset-levels-and-moors-reducing-the-risk-of-flooding' }
      ]
    });
  }

  // Northmoor & Saltmoor (52158 / 52159)
  const {
    nmRiverReadings, nmRiverLevel, nmMoorLevel,
    nmRiverHistory, nmMoorHistory,
    nmRiverFreshness, nmMoorFreshness, nmIsStale, nmStaleInfo,
    beerWallLevel, traj52159
  } = telemetry;

  const baltmoorConfig = hydroConfig?.moors?.northmoor?.spillway;
  const baltmoorCrest = getActiveCrestHeight(baltmoorConfig, effectiveWindowEndDate, 7.80);
  const baltmoorHist = baltmoorConfig?.crest_history || [];
  const baltmoorScheme = baltmoorHist.length ? baltmoorHist[baltmoorHist.length - 1].notes : 'Post-2014 EA Levee Strengthening';
  const nmEval = applyStaleBadgeFallback(
    { ...evaluateSpillway(nmRiverLevel, nmMoorLevel, baltmoorCrest), name: 'Northmoor & Saltmoor' },
    nmIsStale ? nmStaleInfo : null
  );
  ctx.evals.push(nmEval);

  const saltmoorPump = ui.getPumpEvaluation('saltmoor_ps', nmMoorLevel, 'northmoor', 'Saltmoor PS', 2);
  const northmoorPump = ui.getPumpEvaluation('northmoor_ps', nmMoorLevel, 'northmoor', 'Northmoor PS', 2);

  const nmRiverColor = nmEval.code === 'OVERTOPPING' ? '#f87171' : (nmRiverFreshness.isStale ? '#f59e0b' : '#4ade80');
  const nmMoorColor = nmMoorFreshness.isStale ? '#f59e0b' : '#38bdf8';
  const nmTriggerDelta = ui.getPumpTriggerDelta(saltmoorPump, nmMoorLevel);

  const saltmoorPillMode = formatPumpPillMode(saltmoorPump);
  const northmoorPillMode = formatPumpPillMode(northmoorPump);

  const nmGravitySluice = evaluateGravityClyse(nmMoorLevel, nmRiverLevel, 'Northmoor Sluice');
  const beerWallConfig = hydroConfig?.moors?.northmoor?.beer_wall;
  const beerWallCrest = getActiveCrestHeight(beerWallConfig, effectiveWindowEndDate, 7.30);
  const beerWallHist = beerWallConfig?.crest_history || [];
  const beerWallScheme = beerWallHist.length ? beerWallHist[beerWallHist.length - 1].notes : 'SRA Greylake Scheme';
  const beerWallSpillway = evaluateBeerWall(beerWallLevel, beerWallCrest);

  const baltmoorActive = activeEventsMap.get('baltmoor_wall');
  const nmTrend = computeTrendVector(nmRiverReadings);
  const nmClearanceFormatted = formatClearanceText(baltmoorCrest - nmRiverLevel, 'defence crest');
  const nmClearanceWithTrend = `${nmClearanceFormatted} (${nmTrend})${baltmoorActive?.duration_formatted ? ` • ⏱️ ${baltmoorActive.duration_formatted}` : ''}`;

  const nmHeroBanner = ui.renderHeroSpillwayBanner({
    icon: '🌊',
    title: 'Baltmoor Wall Overtopping Status',
    mainMetricValue: nmRiverLevel.toFixed(2),
    mainMetricUnit: 'm AOD (Saltmoor Barrier Drain)',
    clearanceText: nmClearanceWithTrend,
    minLevel: STATION_REGISTRY['52158'].baseline_invert_mAOD ?? 3.50,
    maxLevel: baltmoorCrest,
    currentLevel: nmRiverLevel,
    minLabel: 'Typical Drain: 3.55–3.97m',
    maxLabel: `Defence Crest: ${baltmoorCrest.toFixed(2)}m AOD`,
    isAlert: nmEval.code === 'OVERTOPPING' || nmEval.code === 'NEAR_CREST',
    staleInfo: nmStaleInfo,
    stats: [{ label: 'Defence Crest', value: `${baltmoorCrest.toFixed(2)}m AOD` }]
  });

  return ui.createMoorCard({
    title: cardCfg.title || 'Northmoor & Saltmoor',
    cardId: 'card-52158',
    stationId: '52158',
    cameraGuideSite: 'saltmoor',
    visualEvidenceEvent: evidenceByAsset.get('baltmoor_wall') || evidenceByAsset.get('northmoor') || evidenceByAsset.get('beer_wall') || null,
    heroBanner: nmHeroBanner,
    waveTransitHtml: ui.renderWaveTransitCardHtml(effectiveWaveLag, 'card-52158'),
    riverTag: `Catchment: River Parrett (${regime.label})`,
    eval: nmEval,
    staleInfo: nmStaleInfo,
    provenanceTag: '📋 EA TRIGGER PLAN',
    provenanceClass: 'prov-medium',
    metricText: `${nmRiverLevel.toFixed(2)}m AOD`,
    clearanceText: `Baltmoor Wall: ${nmClearanceWithTrend}`,
    narrative: nmRiverFreshness.isOffline || nmRiverFreshness.isStale
      ? `Saltmoor Barrier gauge (52158) telemetry is currently stale or interrupted; Baltmoor Wall defence crest is ${baltmoorCrest.toFixed(2)}m AOD.`
      : (nmRiverFreshness.isSteadyQuietWater
        ? `Saltmoor Main Drain is resting steadily at ${nmRiverLevel.toFixed(2)}m AOD (within typical 3.55–3.97m penned water), well below the ${baltmoorCrest.toFixed(2)}m Baltmoor Wall defence crest.`
        : `Saltmoor Main Drain at Baltmoor Barrier is ${nmRiverLevel.toFixed(2)}m AOD, monitored against the ${baltmoorCrest.toFixed(2)}m Baltmoor Wall defence crest.`),
    pills: [
      {
        html: `<strong>Athelney Spillway Inflow:</strong> ${athelneySpillway.statusText}`,
        tooltip: `📍 Athelney Crest: ${athelneyCrest.toFixed(2)}m AOD | Overflow from Curry Moor (52127) across Cuts Road into Northmoor retention storage when Curry Moor ≥ 7.35m AOD`
      },
      {
        html: `<strong>Beer Wall Culverts &amp; Beazeley Spillway (52157):</strong> ${beerWallSpillway.statusText} (Sowy ${beerWallLevel.toFixed(2)}m AOD)`,
        tooltip: `📍 Driven by Beerwall Upstream (Station 52157). ${HYDRO_THRESHOLDS.BEERWALL.CREST_MAOD.toFixed(2)}m AOD box culverts relief threshold (${beerWallScheme}). Beazeley Spillway crest: pending EA Asset Survey, decoupled from >${HYDRO_THRESHOLDS.BEERWALL.A372_CROWN_MAOD.toFixed(2)}m A372 road crown.`
      },
      `<strong>Northmoor Gravity ${renderJargonTerm('Clyse')}:</strong> ${nmGravitySluice.statusText}`,
      {
        html: `<strong>Saltmoor PS:</strong> ${saltmoorPillMode} (Northmoor ${nmMoorLevel.toFixed(2)}m • ${nmTriggerDelta.statusText})`,
        tooltip: '📍 Saltmoor Pumping Station: Driven by water stage in Northmoor Main Drain (Station 52159), NOT the River Parrett. Inferred from EA Trigger Point Plan.'
      },
      {
        html: `<strong>Northmoor PS:</strong> ${northmoorPillMode} (Northmoor ${nmMoorLevel.toFixed(2)}m • ${nmTriggerDelta.statusText})`,
        tooltip: '📍 Northmoor Pumping Station: Driven by water stage in Northmoor Main Drain (Station 52159), NOT the River Parrett. Inferred from EA Trigger Point Plan.'
      },
      ui.buildOverviewTrajectoryPill('Northmoor 6h Trajectory (52159)', traj52159)
    ],
    camLinks: [
      { label: 'Saltmoor PS', url: 'https://thecfh.org/parretttonewsom.php#saltmoor', title: 'Permanent cameras framing Saltmoor PS intake drain & River Parrett outfall (Baltmoor Wall temporary camera only deploys during floods)' },
      { label: 'Northmoor PS', url: 'https://thecfh.org/parretttonewsom.php#northmoor', title: 'Frames Northmoor PS intake screen & moor drainage channel' },
      { label: 'Athelney Spillway', url: 'https://thecfh.org/parretttonewsom.php#athelneyspillway', title: 'Grassed Athelney Spillway meadow & dry-grass staff post (inter-moor relief, not 52158 drain)' },
      { label: 'Beer Wall', url: 'https://thecfh.org/parretttonewsom.php#Beerwall', title: 'Frames Beer Wall culverts & Beazeley Spillway along Sowy Relief Channel' }
    ],
    spillwayMeta: { crest: baltmoorCrest.toFixed(2), scheme: baltmoorScheme },
    sparkline: ui.renderDualSparkline(nmRiverHistory, nmMoorHistory, false, {
      secondaryName: 'Saltmoor Barrier',
      primaryName: 'Northmoor',
      secondaryColor: nmRiverColor,
      primaryColor: nmMoorColor,
      showTideLock: false,
      statusPill: `Moor ${nmMoorLevel.toFixed(2)}m • ${nmTriggerDelta.statusText}`,
      streamLabel: `<span class="sparkline-legend-item"><span class="stream-dot" style="background:${nmRiverColor}; color:${nmRiverColor}"></span><span class="sparkline-title">Saltmoor Barrier (52158) <span class="nowrap-tag">[Drain]</span></span></span> <span style="color:#64748b; font-size:0.65rem;">vs</span> <span class="sparkline-legend-item"><span class="stream-dot" style="background:#38bdf8; color:#38bdf8"></span><span class="sparkline-title">Northmoor Drain (52159) <span class="nowrap-tag">[🎯 Drives Pumps]</span></span></span>`
    }),
    pumpGauge: ui.renderPumpTriggerGauge(saltmoorPump, {
      stationId: '52159',
      stationName: 'Northmoor Main Drain',
      riverName: 'River Parrett',
      currentLevel: nmMoorLevel,
      color: '#38bdf8',
      isStale: nmMoorFreshness.isStale,
      roleTag: 'Internal Moor Drain'
    }),
    gauges: [
      {
        name: 'Baltmoor Wall Saltmoor Barrier',
        id: '52158',
        value: `${nmRiverLevel.toFixed(2)}m AOD`,
        history: nmRiverHistory,
        color: nmRiverFreshness.isStale ? '#f59e0b' : '#4ade80',
        link: 'https://check-for-flooding.service.gov.uk/station/3400',
        staleTag: formatGaugeStaleTag(nmRiverFreshness, { includeFlatlined: true })
      },
      {
        name: 'Northmoor Main Drain',
        id: '52159',
        value: `${nmMoorLevel.toFixed(2)}m AOD`,
        history: nmMoorHistory,
        color: nmMoorFreshness.isStale ? '#f59e0b' : '#38bdf8',
        link: 'https://check-for-flooding.service.gov.uk/station/3415',
        staleTag: formatGaugeStaleTag(nmMoorFreshness)
      }
    ],
    extLinks: [
      { label: '🗺️ View on River Map ↗', url: 'topology.html?station=52158' },
      { label: '📷 Live Saltmoor & Northmoor Webcams (thecfh.org#saltmoor) ↗', url: 'https://thecfh.org/parretttonewsom.php#saltmoor' },
      { label: '📊 GOV.UK Wall Stage (3400) ↗', url: 'https://check-for-flooding.service.gov.uk/station/3400' },
      { label: '📊 GOV.UK Drain Stage (3415) ↗', url: 'https://check-for-flooding.service.gov.uk/station/3415' },
      { label: 'EA Data (52158) ↗', url: 'https://environment.data.gov.uk/flood-monitoring/id/stations/52158.html' }
    ]
  });
}

/**
 * Archetype 2: Inter-Moor Cascade Spillway (`card-52127`)
 */
export function renderInterMoorSpillwayCard(cardCfg, ctx) {
  const { telemetry, activeEventsMap, evidenceByAsset, athelneyConfig, athelneyCrest, ui } = ctx;
  const {
    cmMoorReadings, cmMoorLevel, nmMoorLevel,
    cmMoorHistory, nmMoorHistory,
    cmMoorFreshness, nmMoorFreshness,
    athelneyIsStale, athelneyStaleInfo,
    traj52127, traj52159
  } = telemetry;

  const athelneyHist = athelneyConfig?.crest_history || [];
  const athelneyScheme = athelneyHist.length ? athelneyHist[athelneyHist.length - 1].notes : 'Standard Hydraulic Profile';
  const athelneyEval = applyStaleBadgeFallback(
    { ...evaluateSpillway(cmMoorLevel, nmMoorLevel, athelneyCrest), name: 'Athelney Spillway' },
    athelneyIsStale ? athelneyStaleInfo : null
  );
  ctx.evals.push(athelneyEval);

  const cutsRoadActive = activeEventsMap.get('cuts_road');
  const athelneyTrend = computeTrendVector(cmMoorReadings);
  const athelneyClearanceDelta = Number(Math.abs(cmMoorLevel - athelneyCrest).toFixed(2));
  const athelneyClearanceFormatted = formatClearanceText(athelneyCrest - cmMoorLevel, 'spillway crest');
  const athelneyClearanceWithTrend = `${athelneyClearanceFormatted} (${athelneyTrend})${cutsRoadActive?.duration_formatted ? ` • ⏱️ ${cutsRoadActive.duration_formatted}` : ''}`;
  const athelneyCurryColor = athelneyEval.code === 'OVERTOPPING' ? '#f87171' : (cmMoorFreshness.isStale ? '#f59e0b' : '#38bdf8');
  const athelneyNorthmoorColor = nmMoorFreshness.isStale ? '#f59e0b' : '#a78bfa';

  const athelneyHeroBanner = ui.renderHeroSpillwayBanner({
    icon: '🌊',
    title: cardCfg.title || 'Athelney Spillway (Inter-Moor Relief)',
    mainMetricValue: cmMoorLevel.toFixed(2),
    mainMetricUnit: 'm AOD (Curry Moor Level)',
    clearanceText: athelneyClearanceWithTrend,
    minLevel: 3.50,
    maxLevel: athelneyCrest,
    currentLevel: cmMoorLevel,
    minLabel: 'Normal Moor: 3.80m',
    maxLabel: `Spillway Crest: ${athelneyCrest.toFixed(2)}m AOD`,
    isAlert: athelneyEval.code === 'OVERTOPPING' || athelneyEval.code === 'NEAR_CREST',
    staleInfo: athelneyStaleInfo
  });

  return ui.createMoorCard({
    title: cardCfg.title || 'Athelney Spillway (Inter-Moor Relief)',
    cardId: 'card-52127',
    stationId: '52127',
    cameraGuideSite: 'baltmoor',
    visualEvidenceEvent: evidenceByAsset.get('cuts_road') || evidenceByAsset.get('athelney_spillway') || null,
    cardClass: 'athelney-cascade-card',
    heroBanner: athelneyHeroBanner,
    riverTag: 'Inter-Moor Cascade: Curry Moor ➔ Northmoor',
    eval: athelneyEval,
    staleInfo: athelneyStaleInfo,
    provenanceTag: '📋 EA TRIGGER PLAN',
    provenanceClass: 'prov-medium',
    metricText: `${cmMoorLevel.toFixed(2)}m AOD`,
    clearanceText: `Athelney Crest: ${athelneyClearanceWithTrend}`,
    narrative: `Curry Moor sits ${athelneyClearanceDelta.toFixed(2)}m below Athelney Spillway crest (7.35m). Excess water only spills across Athelney toward Northmoor when Curry Moor reaches 7.35m.`,
    pills: [
      '<strong>Overland Conduit:</strong> Curry Moor (52127) relieves into Northmoor (52159) retention storage',
      '<strong>Hydraulic Threshold:</strong> Engineered broad-crested concrete spillway crest at 7.35m AOD',
      ui.buildOverviewTrajectoryPill('Curry Moor 6h Trajectory (52127)', traj52127),
      ui.buildOverviewTrajectoryPill('Northmoor 6h Trajectory (52159)', traj52159)
    ],
    camLinks: [
      { label: 'Athelney Spillway', url: 'https://thecfh.org/parretttonewsom.php#athelneyspillway', title: 'View 3-min EA Snapshot Camera at Athelney' }
    ],
    spillwayMeta: { crest: athelneyCrest.toFixed(2), scheme: athelneyScheme },
    sparkline: ui.renderDualSparkline(cmMoorHistory, nmMoorHistory, false, {
      secondaryName: 'Curry Moor',
      primaryName: 'Northmoor',
      secondaryColor: athelneyCurryColor,
      primaryColor: athelneyNorthmoorColor,
      showTideLock: false,
      statusPill: `Crest: ${athelneyCrest.toFixed(2)}mAOD (${athelneyClearanceDelta.toFixed(2)}m margin)`,
      streamLabel: `<span class="sparkline-legend-item"><span class="stream-dot" style="background:${athelneyCurryColor}; color:${athelneyCurryColor}"></span><span class="sparkline-title">Curry Moor Basin (52127) [Upstream]</span></span> <span style="color:#64748b; font-size:0.65rem;">vs</span> <span class="sparkline-legend-item"><span class="stream-dot" style="background:#a78bfa; color:#a78bfa"></span><span class="sparkline-title">Northmoor Drain (52159) [Cascade Relief]</span></span>`
    }),
    gauges: [
      {
        name: 'Curry Moor Basin',
        id: '52127',
        value: `${cmMoorLevel.toFixed(2)}m AOD`,
        history: cmMoorHistory,
        color: cmMoorFreshness.isStale ? '#f59e0b' : '#38bdf8',
        link: 'https://check-for-flooding.service.gov.uk/station/3064',
        staleTag: formatGaugeStaleTag(cmMoorFreshness)
      },
      {
        name: 'Northmoor Main Drain',
        id: '52159',
        value: `${nmMoorLevel.toFixed(2)}m AOD`,
        history: nmMoorHistory,
        color: nmMoorFreshness.isStale ? '#f59e0b' : '#4ade80',
        link: 'https://check-for-flooding.service.gov.uk/station/3415',
        staleTag: formatGaugeStaleTag(nmMoorFreshness)
      }
    ],
    extLinks: [
      { label: '🗺️ View on River Map ↗', url: 'topology.html?station=52127' },
      { label: '📷 Live Athelney Webcam (thecfh.org) ↗', url: 'https://thecfh.org/parretttonewsom.php#athelneyspillway' },
      { label: '📊 GOV.UK Curry Moor Stage (3064) ↗', url: 'https://check-for-flooding.service.gov.uk/station/3064' },
      { label: '📊 GOV.UK Northmoor Stage (3415) ↗', url: 'https://check-for-flooding.service.gov.uk/station/3415' },
      { label: 'EA Data (52127) ↗', url: 'https://environment.data.gov.uk/flood-monitoring/id/stations/52127.html' }
    ]
  });
}

/**
 * Archetype 3: Relief Channel & Sluice Intake (`card-52233`)
 */
export function renderReliefSluiceCard(cardCfg, ctx) {
  const { hydroConfig, regime, dbData, telemetry, evidenceByAsset, effectiveWaveLag, ui } = ctx;
  const {
    monksUpLevel, monksDownLevel, beerWallReadings, beerWallLevel,
    monksUpHistory, monksDownHistory, beerWallHistory,
    monksUpFreshness, monksDownFreshness, beerWallFreshness,
    sowyIsStale, sowyStaleInfo,
    huishLevel, midelneyLevel,
    parrett52125, westSedgemoorSumpLevel, westSedgemoorSumpHistory, westSedgemoorSumpFreshness,
    monksClyseHeadroom, traj52155
  } = telemetry;

  const sowyTrigger = hydroConfig?.moors?.sowy_channel?.sluices?.[0]?.diversion_threshold_mAOD ?? HYDRO_THRESHOLDS.MONKS_LEAZE.TRIGGER_MAOD;
  const monksSill = hydroConfig?.moors?.sowy_channel?.sluices?.[0]?.sill_elevation_mAOD ?? HYDRO_THRESHOLDS.MONKS_LEAZE.SILL_MAOD;
  const sowyCorroboration = dbData?.sowy_corroboration || null;
  const sensorIntegrity = dbData?.sensor_integrity || null;
  const monksAnomaly = sensorIntegrity?.anomalies?.['52233'] || null;
  const langportRef = sensorIntegrity?.upstream_references?.['52230'] || null;
  const beerWallRates = computeStageRates(beerWallReadings);

  const sowyEval = evaluateSowyChannel(monksUpLevel, monksDownLevel, sowyTrigger, {
    sillM: monksSill,
    isDownstreamFlatlined: monksDownFreshness.isFlatlined,
    isDownstreamStale: monksDownFreshness.isStale || monksDownFreshness.isOffline,
    beerwallRate1h: beerWallRates.rate_1h_m_per_hr,
    beerwallStage: beerWallLevel,
    sowyCorroboration
  });
  if (sowyIsStale && (sowyEval.badgeClass === 'badge-secure' || sowyEval.badgeClass === 'badge-open' || sowyEval.code === 'CLOSED' || sowyEval.code === 'GRAVITY_OPEN')) {
    sowyEval.badgeClass = sowyStaleInfo.badgeClass || 'badge-stale';
    sowyEval.symbol = sowyStaleInfo.isOffline ? '⚠️' : '🕒';
    sowyEval.label = `${sowyEval.label} • ${sowyStaleInfo.isOffline ? 'OFFLINE' : 'STALE'}`;
  }
  const hasHealthyDownstream = Boolean(sowyEval.isDownstreamHealthy);
  const hasFreshSowyFlow = Boolean(sowyCorroboration && sowyCorroboration.is_fresh && typeof sowyCorroboration.ea_gauged_value === 'number');
  const isCorroboratedFlow = Boolean(sowyEval.confidence === 'CORROBORATED_DOWNSTREAM_FLOW');
  const headDropMeters = hasHealthyDownstream ? Number((monksUpLevel - monksDownLevel).toFixed(2)) : null;
  const headDropFormatted = hasHealthyDownstream
    ? formatHeadDelta(headDropMeters)
    : (monksDownFreshness.isFlatlined ? 'Unavailable (52234 reading static)' : 'Unavailable');
  const oathLock = hasHealthyDownstream
    ? evaluateOathLock(monksUpLevel, monksDownLevel)
    : { statusText: '⚪ UNCONFIRMED (52234 Static)', narrative: 'Downstream Sowy sensor (52234) is static, stale, or offline; Oath Lock water level difference cannot be verified.' };
  const beerWallSowyEval = evaluateBeerWall(beerWallLevel, HYDRO_THRESHOLDS.BEERWALL.CREST_MAOD);
  const allermoorProxy = sowyEval.allermoor_spillway?.proxy_trigger_mAOD;
  const allermoorProxyText = Number.isFinite(allermoorProxy) ? allermoorProxy.toFixed(2) : null;
  const allermoorStatusText = allermoorProxyText === null
    ? '⚠️ Crest pending EA Asset Survey'
    : (monksUpLevel >= allermoorProxy
      ? `⚠️ Crest pending EA Asset Survey • Parrett is above the ~${allermoorProxyText}m AOD guidance proxy`
      : `⚠️ Crest pending EA Asset Survey • Parrett is ${Number((allermoorProxy - monksUpLevel).toFixed(2)).toFixed(2)}m below the ~${allermoorProxyText}m AOD guidance proxy`);

  const sowyHeroStats = [
    { label: 'Inferred Clyse State', htmlValue: ui.getSluiceHeroStateText(sowyEval.status) }
  ];
  if (!hasHealthyDownstream && hasFreshSowyFlow) {
    const flowColor = sowyCorroboration.is_corroborating_diversion ? '#38bdf8' : '#cbd5e1';
    const flowSub = sowyCorroboration.is_corroborating_diversion
      ? 'EA 520618 · 3.8 km downstream · Unchecked'
      : 'EA 520618 · Quiet (< 2 m³/s)';
    sowyHeroStats.push({
      label: 'Sowy Flow (Aller Drove)',
      htmlValue: `<span style="color:${flowColor}; font-weight:700;">${sowyCorroboration.ea_gauged_value.toFixed(1)} m³/s</span><br><small style="color:#94a3b8; font-weight:400;">${flowSub}</small>`
    });
  }

  const monksAnomalyBannerHtml = monksAnomaly ? `
    <div class="sensor-integrity-advisory" role="status" aria-live="polite">
      <div class="sensor-integrity-advisory-title">⚠️ ${escapeHTML(monksAnomaly.headline)}</div>
      <p class="sensor-integrity-advisory-body">${escapeHTML(monksAnomaly.message)}</p>
      ${langportRef ? `<div class="sensor-integrity-ref-chip">1 km upstream · Langport Great Bow (52230): <strong>${langportRef.stage_mAOD.toFixed(2)} mAOD</strong></div>` : ''}
    </div>
  ` : '';

  const sowyHeroBanner = monksAnomalyBannerHtml + ui.renderHeroSpillwayBanner({
    icon: '🚰',
    title: "Monk's Leaze Clyse Intake Control",
    mainMetricValue: hasHealthyDownstream ? headDropFormatted : `${monksUpLevel.toFixed(2)}m`,
    mainMetricUnit: hasHealthyDownstream ? 'Head Drop (Parrett ➔ Sowy)' : (isCorroboratedFlow ? 'Parrett Upstream (52233)' : 'Parrett Stage (52234 Degraded)'),
    clearanceText: `Intake Sill: ${monksSill.toFixed(2)}m AOD • Trigger: ${sowyTrigger.toFixed(2)}m AOD`,
    minLevel: monksSill,
    maxLevel: Number((STATION_REGISTRY['52233'].alert_level_mAOD + 0.10).toFixed(2)),
    currentLevel: monksUpLevel,
    minLabel: `Intake Sill: ${monksSill.toFixed(2)}m`,
    maxLabel: `Parrett Stage: ${monksUpLevel.toFixed(2)}m AOD`,
    isAlert: false,
    staleInfo: sowyStaleInfo,
    stats: sowyHeroStats
  });

  const sowyPumpGauge = ui.renderSluiceOperationalGauge(sowyEval, {
    upStage: monksUpLevel,
    downStage: monksDownLevel,
    upFreshness: monksUpFreshness,
    downFreshness: monksDownFreshness,
    triggerM: sowyTrigger,
    sillM: monksSill
  });

  return ui.createMoorCard({
    title: cardCfg.title || 'Sowy Relief Channel',
    cardId: 'card-52233',
    stationId: '52233',
    cameraGuideSite: 'monksleaze',
    visualEvidenceEvent: evidenceByAsset.get('monks_leaze_clyse') || evidenceByAsset.get('allermoor_spillway') || evidenceByAsset.get('beer_wall') || null,
    heroBanner: sowyHeroBanner,
    waveTransitHtml: ui.renderWaveTransitCardHtml(effectiveWaveLag, 'card-52233'),
    inlineStaffGauge: {
      stationId: '52234',
      stationName: "Monk's Leaze Downstream Sowy",
      freshness: monksDownFreshness
    },
    pumpGauge: sowyPumpGauge,
    riverTag: `Diverts: Parrett ➔ Sedgemoor Drain <span class="nowrap-tag">(${renderJargonTerm('KSD')})</span> (${regime.label})`,
    eval: sowyEval,
    staleInfo: sowyStaleInfo,
    provenanceTag: hasHealthyDownstream ? '📡 DEDICATED SENSORS' : (isCorroboratedFlow ? '📡 520618' : '⚠️ 52234 DEGRADED'),
    provenanceClass: (hasHealthyDownstream || isCorroboratedFlow) ? 'prov-high' : 'prov-med',
    upstreamRef: langportRef,
    metricText: hasHealthyDownstream ? `Sowy Level: ${monksDownLevel.toFixed(2)}m AOD` : `Parrett Level: ${monksUpLevel.toFixed(2)}m AOD`,
    clearanceText: hasHealthyDownstream
      ? `Head Drop Across ${renderJargonTerm('Clyse')}: ${headDropFormatted} (${monksUpLevel.toFixed(3)}m ➔ ${monksDownLevel.toFixed(3)}m)`
      : `Head Drop Across ${renderJargonTerm('Clyse')}: ${headDropFormatted} (Parrett ${monksUpLevel.toFixed(2)}m)`,
    narrative: sowyEval.narrative,
    pills: [
      {
        html: `<strong>Monk's Leaze ${renderJargonTerm('Clyse')} (52233):</strong> ${sowyEval.pillText}`,
        tooltip: '📍 Concrete Sill: 4.20m AOD • Headwall: 6.70m AOD • EA Diversion Trigger: 7.20m AOD • Sowy Cap: 7.60m AOD'
      },
      {
        html: `<strong>Allermoor Spillway (Parrett ➔ Sowy):</strong> ${allermoorStatusText} <small style="color:#94a3b8;">(Proxy: Beasley's ${allermoorProxyText ?? '7.50'}m)</small>`,
        tooltip: "📍 The ~7.50m AOD figure is Beasley's Spillway guidance, used only as a proxy and not to declare overtopping. Allermoor's own crest level is not published (pending EA Asset Survey). Under EA protocol, when running, EA protocol closes Monk's Leaze Clyse and curtails upstream tributary pumping at Huish Episcopi, Midelney & Long Load."
      },
      {
        html: `<strong>Oath Lock ${renderJargonTerm('Penning')} Sluice:</strong> ${oathLock.statusText} (Water drop ${headDropFormatted})`,
        tooltip: `📍 Oath Lock Twin Radial Gates: Inferred from the water level difference across Monk's Leaze (${oathLock.narrative})`
      },
      {
        html: `<strong>Sowy Spur &amp; Lang Acre Tilting Weirs (52157):</strong> ${beerWallLevel >= HYDRO_THRESHOLDS.BEERWALL.KSD_CONVEYANCE_MAOD ? '🔵 ACTIVE CONVEYANCE TO ' + renderJargonTerm('KSD') : '⚪ ' + renderJargonTerm('Penning') + ' LEVEL'} (Greylake ${beerWallLevel.toFixed(2)}m / ${HYDRO_THRESHOLDS.BEERWALL.KSD_CONVEYANCE_MAOD.toFixed(2)}m Trigger)`,
        tooltip: `📍 Driven by Beer Wall Upstream (Station 52157). Sowy Spur & Lang Acre tilting weirs lower above ${HYDRO_THRESHOLDS.BEERWALL.KSD_CONVEYANCE_MAOD.toFixed(2)}m AOD to convey flows into King's Sedgemoor Drain.`
      },
      {
        html: `<strong>Beer Wall Culverts &amp; Beazeley Spillway (52157):</strong> ${beerWallSowyEval.statusText} (Greylake ${beerWallLevel.toFixed(2)}m AOD / ${HYDRO_THRESHOLDS.BEERWALL.CREST_MAOD.toFixed(2)}m Box Culverts)`,
        tooltip: `📍 4-bay A372 concrete box culverts at ${HYDRO_THRESHOLDS.BEERWALL.CREST_MAOD.toFixed(2)}m AOD (decoupled from >${HYDRO_THRESHOLDS.BEERWALL.A372_CROWN_MAOD.toFixed(2)}m A372 road crown). Beazeley Spillway crest: pending EA Asset Survey.`
      },
      `<strong>Upstream Tributary Inflow:</strong> River Yeo: ${huishLevel.toFixed(2)}m AOD | River Isle: ${midelneyLevel.toFixed(2)}m AOD`,
      ui.buildMonksHeadroomPill(monksClyseHeadroom, monksDownFreshness),
      ui.buildOverviewTrajectoryPill('West Sedgemoor Sump 6h (52155)', traj52155)
    ],
    camLinks: [
      { label: "Monk's Leaze Clyse", url: 'https://thecfh.org/parretttonewsom.php#monksleaze', title: "View 3-min EA Snapshot Camera at Monk's Leaze Clyse" },
      { label: 'Oath Lock Penning Sluice', url: 'https://thecfh.org/parretttonewsom.php#oath', title: 'View 3-min EA Snapshot Camera at Oath Lock Penning Sluice' },
      { label: 'Beer Wall & Beazeley', url: 'https://thecfh.org/parretttonewsom.php#Beerwall', title: 'View 3-min EA Snapshot Camera at Beer Wall Culverts & Beazeley Spillway' }
    ],
    timeMachineButton: {
      stationId: '52233',
      cameraIds: ['monks_leaze_clyse', 'allermoor_spillway'],
      title: "Open 7-Day Buffered Camera Replay for Monk's Leaze Clyse & Allermoor Spillway"
    },
    sparkline: (() => {
      const parrettColor = monksUpFreshness.isStale ? '#f59e0b' : '#4ade80';
      const sowyDownColor = monksDownFreshness.isStale ? '#f59e0b' : '#38bdf8';
      const hasComparableSowySeries = !monksDownFreshness.isOffline
        && monksUpHistory.length >= 2
        && monksDownHistory.length >= Math.max(2, Math.ceil(monksUpHistory.length * 0.5));
      if (hasComparableSowySeries) {
        return ui.renderDualSparkline(monksDownHistory, monksUpHistory, false, {
          primaryName: 'Parrett',
          secondaryName: 'Sowy',
          primaryColor: parrettColor,
          secondaryColor: sowyDownColor,
          showTideLock: false,
          statusPill: hasHealthyDownstream
            ? `Head Drop: ${headDropFormatted}`
            : (monksUpFreshness.isStale
              ? (monksDownFreshness.isFlatlined ? '52234 Static • 52233 Stale' : '52234 & 52233 Stale')
              : (monksDownFreshness.isFlatlined ? '52234 Static • Parrett Live' : '52234 Degraded • Parrett Live')),
          streamLabel: `<span class="sparkline-legend-item"><span class="stream-dot" style="background:${parrettColor}; color:${parrettColor}"></span><span class="sparkline-title">River Parrett (52233) <span class="nowrap-tag">[Upstream]</span></span></span> <span style="color:#64748b; font-size:0.65rem;">vs</span> <span class="sparkline-legend-item"><span class="stream-dot" style="background:${sowyDownColor}; color:${sowyDownColor}"></span><span class="sparkline-title">Sowy Channel (52234) <span class="nowrap-tag">[Downstream]</span></span></span>`
        });
      }
      return ui.renderSingleSparkline(
        monksUpHistory.length >= 2 ? monksUpHistory : monksDownHistory,
        monksUpHistory.length >= 2 ? parrettColor : sowyDownColor,
        {
          streamLabel: monksUpHistory.length >= 2 ? "Monk's Leaze River Parrett" : "Monk's Leaze Downstream Sowy",
          stationId: monksUpHistory.length >= 2 ? '52233' : '52234',
          unit: 'mAOD'
        }
      );
    })(),
    gauges: [
      {
        name: "Monk's Leaze River Level",
        id: '52233',
        value: `${monksUpLevel.toFixed(2)}m AOD`,
        history: monksUpHistory,
        color: monksUpFreshness.isStale ? '#f59e0b' : '#4ade80',
        link: 'https://environment.data.gov.uk/flood-monitoring/id/stations/52233.html',
        staleTag: formatGaugeStaleTag(monksUpFreshness)
      },
      {
        name: "Monk's Leaze Downstream Sowy",
        id: '52234',
        value: `${monksDownLevel.toFixed(2)}m AOD`,
        history: monksDownHistory,
        color: monksDownFreshness.isStale ? '#f59e0b' : '#38bdf8',
        link: 'https://environment.data.gov.uk/flood-monitoring/id/stations/52234.html',
        freshness: monksDownFreshness,
        staleTag: formatGaugeStaleTag(monksDownFreshness, { includeFlatlined: true })
      },
      {
        name: 'Beer Wall Upstream (Greylake)',
        id: '52157',
        value: `${beerWallLevel.toFixed(2)}m AOD`,
        history: beerWallHistory,
        color: beerWallFreshness.isStale ? '#f59e0b' : '#38bdf8',
        link: 'https://check-for-flooding.service.gov.uk/station/3067',
        staleTag: formatGaugeStaleTag(beerWallFreshness)
      },
      {
        name: 'West Sedgemoor PS (River Parrett)',
        id: '52125',
        value: `${parrett52125.value.toFixed(2)}m AOD`,
        history: parrett52125.history,
        color: parrett52125.freshness.isStale ? '#f59e0b' : '#4ade80',
        link: 'https://check-for-flooding.service.gov.uk/station/3397',
        staleTag: formatGaugeStaleTag(parrett52125.freshness)
      },
      {
        name: 'West Sedgemoor PS (Drain Sump)',
        id: '52155',
        value: `${westSedgemoorSumpLevel.toFixed(2)}m AOD`,
        history: westSedgemoorSumpHistory,
        color: westSedgemoorSumpFreshness.isStale ? '#f59e0b' : '#38bdf8',
        link: 'https://check-for-flooding.service.gov.uk/station/3066',
        staleTag: formatGaugeStaleTag(westSedgemoorSumpFreshness)
      }
    ],
    extLinks: [
      { label: '🗺️ View on River Map ↗', url: 'topology.html?station=52233' },
      { label: '📷 Live Sowy Channel Webcams (thecfh.org#monksleaze) ↗', url: 'https://thecfh.org/parretttonewsom.php#monksleaze' },
      { label: 'EA Upstream (52233) ↗', url: 'https://environment.data.gov.uk/flood-monitoring/id/stations/52233.html' },
      { label: 'EA Downstream (52234) ↗', url: 'https://environment.data.gov.uk/flood-monitoring/id/stations/52234.html' },
      { label: '📊 GOV.UK KSD Stage (9499) ↗', url: 'https://check-for-flooding.service.gov.uk/station/9499' },
      { label: '📊 GOV.UK West Sedgemoor River (3397) ↗', url: 'https://check-for-flooding.service.gov.uk/station/3397' },
      { label: '📊 GOV.UK West Sedgemoor Sump (3066) ↗', url: 'https://check-for-flooding.service.gov.uk/station/3066' }
    ]
  });
}

/**
 * Archetype 4: Tidal Sea Outfall (`card-52163`)
 */
export function renderTidalOutfallCard(cardCfg, ctx) {
  const { regime, isSummerRegime, telemetry, evidenceByAsset, latestTidalIntelligence, effectiveWaveLag, ui } = ctx;
  const {
    dunballInland, dunballSea,
    inlandHistory, seaHistory,
    dunballInlandFreshness, dunballSeaFreshness, dunballIsStale, dunballStaleInfo
  } = telemetry;

  evaluateGateState(dunballInland, dunballSea, 1.0);
  const isTideLocked = dunballSea >= dunballInland;
  ctx.setTideLocked(isTideLocked);
  const dunballEmergencyThreshold = isSummerRegime ? 3.10 : 2.80;
  evaluateDunballEmergencyPumping(dunballInland, isTideLocked, dunballEmergencyThreshold);
  const dunballPumpGaugeEval = ui.getPumpEvaluation('dunball_mobile_ps', dunballInland, 'dunball_outfall', 'Dunball Emergency Pumps', 4);
  const dunballTriggerDelta = ui.getPumpTriggerDelta(dunballPumpGaugeEval, dunballInland);
  const dunballPumpPillMode = formatPumpPillMode(dunballPumpGaugeEval);

  const dunballStatusBadge = isTideLocked
    ? { label: 'CLOSED BY TIDE', badgeClass: 'badge-tide-locked', symbol: '🕒' }
    : (dunballIsStale
      ? { label: `DISCHARGING (UNCONFIRMED - ${dunballStaleInfo.isOffline ? 'OFFLINE' : 'STALE'})`, badgeClass: dunballStaleInfo.badgeClass || 'badge-stale', symbol: dunballStaleInfo.isOffline ? '⚠️' : '🕒' }
      : { label: 'DISCHARGING', badgeClass: 'badge-secure', symbol: '✓' });

  const dunballHeroBanner = ui.renderHeroSpillwayBanner({
    icon: '🚪',
    title: 'Dunball Sea Outfall Doors',
    mainMetricValue: dunballSea.toFixed(2),
    mainMetricUnit: 'm AOD (Parrett Estuary)',
    clearanceText: `Inland ${renderJargonTerm('KSD')}: ${dunballInland.toFixed(2)}m AOD`,
    isAlert: dunballSea >= 6.50,
    staleInfo: dunballStaleInfo
  });

  return ui.createMoorCard({
    title: cardCfg.title || 'Dunball Sea Outfall',
    cardId: 'card-52163',
    stationId: '52163',
    cameraGuideSite: 'dunball',
    visualEvidenceEvent: evidenceByAsset.get('dunball_outfall') || null,
    heroBanner: dunballHeroBanner,
    riverTag: `Outfall: Sedgemoor Drain ➔ Parrett Estuary (${regime.label})`,
    eval: dunballStatusBadge,
    staleInfo: dunballStaleInfo,
    provenanceTag: '⚖️ HYDROSTATIC LAW',
    provenanceClass: 'prov-high',
    metricText: `Sea Tide: ${dunballSea.toFixed(2)}m AOD`,
    clearanceText: `Inland Drain: ${dunballInland.toFixed(2)}m AOD`,
    narrative: isTideLocked
      ? `Sea level (${dunballSea.toFixed(2)}m) is higher than the inland drain (${dunballInland.toFixed(2)}m), pushing the one-way outfall doors shut until the tide drops.`
      : (dunballIsStale
        ? `Telemetry unconfirmed (${dunballStaleInfo.badgeText}). Flap doors inferred from fallback baseline.`
        : `Sea level (${dunballSea.toFixed(2)}m) is lower than the inland drain (${dunballInland.toFixed(2)}m), so the drain can flow out to the estuary.`),
    pills: [
      {
        html: `<strong>Dunball Outfall &amp; ${renderJargonTerm('Penning')} Barrier:</strong> ${isTideLocked ? '🔒 CLOSED AGAINST HIGH TIDE' : (dunballIsStale ? '🟡 UNCONFIRMED DISCHARGE' : '🟢 OPEN — DRAINING')}`,
        tooltip: '📍 Dunball Primary Clyse Outfall'
      },
      {
        html: `<strong>Emergency High-Volume Pumps:</strong> ${dunballPumpPillMode} (KSD ${dunballInland.toFixed(2)}m • ${dunballTriggerDelta.statusText})`,
        tooltip: "📍 Dunball Mobile Pumps: Driven by inland King's Sedgemoor Drain stage (E9094) when closed by tide."
      }
    ],
    camLinks: [
      { label: 'Dunball Clyse Outfall', url: 'https://thecfh.org/parretttonewsom.php#dunball', title: 'View 3-min EA Snapshot Camera at Dunball Outfall' }
    ],
    sparkline: ui.renderDualSparkline(seaHistory, inlandHistory, isTideLocked, {
      secondaryName: 'Sea',
      primaryName: 'Inland',
      secondaryColor: '#0284c7',
      primaryColor: '#34d399',
      showTideLock: true,
      statusPill: isTideLocked ? '🔒 Closed by Tide' : '✓ Gravity Discharge',
      streamLabel: `<span class="sparkline-legend-item"><span class="stream-dot" style="background:#34d399; color:#34d399"></span><span class="sparkline-title">Inland KSD (E9094) [Gravity Drain]</span></span> <span style="color:#64748b; font-size:0.65rem;">vs</span> <span class="sparkline-legend-item"><span class="stream-dot" style="background:#0284c7; color:#0284c7"></span><span class="sparkline-title">Sea Tide (52163) [Parrett Estuary]</span></span>`
    }),
    tidalOutlookHtml: renderTideOutlookPanel(latestTidalIntelligence, {
      mode: 'dashboard',
      isMobile: typeof window !== 'undefined' && window.innerWidth <= 768
    }),
    waveTransitHtml: ui.renderWaveTransitCardHtml(effectiveWaveLag, 'card-52163'),
    pumpGauge: ui.renderPumpTriggerGauge(dunballPumpGaugeEval, {
      stationId: 'E9094',
      stationName: "King's Sedgemoor Drain",
      riverName: 'Parrett Estuary',
      currentLevel: dunballInland,
      color: '#34d399',
      isStale: dunballInlandFreshness.isStale,
      roleTag: 'Internal Gravity Drain'
    }),
    gauges: [
      {
        name: 'Dunball Tidal Parrett',
        id: '52163',
        value: `${dunballSea.toFixed(2)}m AOD`,
        history: seaHistory.map(h => h.value),
        color: "#0284c7",
        link: 'https://check-for-flooding.service.gov.uk/station/9129',
        staleTag: formatGaugeStaleTag(dunballSeaFreshness)
      },
      {
        name: 'Dunball Inland KSD',
        id: 'E9094',
        value: `${dunballInland.toFixed(2)}m AOD`,
        history: inlandHistory.map(h => h.value),
        color: '#34d399',
        link: 'https://check-for-flooding.service.gov.uk/station/9499',
        staleTag: formatGaugeStaleTag(dunballInlandFreshness)
      }
    ],
    extLinks: [
      { label: '🗺️ View on River Map ↗', url: 'topology.html?station=52163' },
      { label: '📷 Live Dunball Webcams (thecfh.org#dunball) ↗', url: 'https://thecfh.org/parretttonewsom.php#dunball' },
      { label: '📊 GOV.UK KSD Stage (9499) ↗', url: 'https://check-for-flooding.service.gov.uk/station/9499' },
      { label: '📊 GOV.UK Tidal Stage (9129) ↗', url: 'https://check-for-flooding.service.gov.uk/station/9129' },
      { label: 'EA Data (E9094) ↗', url: 'https://environment.data.gov.uk/flood-monitoring/id/stations/E9094.html' }
    ]
  });
}

/**
 * Archetype 5: Confluence Gateways & Upstream Feeders (`card-52120`)
 */
export function renderConfluenceTributariesCard(cardCfg, ctx) {
  const { regime, isSummerRegime, telemetry, evidenceByAsset, effectiveWaveLag, ui } = ctx;
  const {
    huishReadings, huishLevel, huishDrainLevel, midelneyLevel, monksUpLevel,
    huishHistory, huishDrainHistory, midelneyHistory,
    huishFreshness, huishDrainFreshness, midelneyFreshness,
    confluenceIsStale, confluenceStaleInfo,
    huishCutoffMargin, traj52152, yeoIsleFeederGauges
  } = telemetry;

  const huishEval = evaluateHuishEpiscopi(huishLevel, isSummerRegime);
  const midelneyEval = evaluateMidelney(midelneyLevel, monksUpLevel);
  ctx.evals.push({ name: 'Langport Confluence', severity: Math.min(huishEval.severity, midelneyEval.severity) });

  const huishPump = ui.getPumpEvaluation('huish_episcopi_ps', huishLevel, 'langport_confluence', 'Huish Episcopi PS', 4);
  const huishTrend = computeTrendVector(huishReadings);
  const huishClearanceFormatted = formatClearanceText(8.20 - huishLevel, 'cut-off level');
  const huishClearanceWithTrend = `${huishClearanceFormatted} (${huishTrend})`;

  const confluenceBadge = huishEval.isPumpsCutoff
    ? { label: 'PUMPS CUT-OFF', badgeClass: 'badge-critical', symbol: '🔒' }
    : (huishEval.code === 'ALERT'
      ? { label: 'ABOVE TYPICAL RANGE', badgeClass: 'badge-alert', symbol: '▲' }
      : (confluenceIsStale
        ? { label: `CONFLUENCE CONVEYING (UNCONFIRMED - ${confluenceStaleInfo.isOffline ? 'OFFLINE' : 'STALE'})`, badgeClass: confluenceStaleInfo.badgeClass || 'badge-stale', symbol: confluenceStaleInfo.isOffline ? '⚠️' : '🕒' }
        : { label: 'CONFLUENCE CONVEYING', badgeClass: 'badge-secure', symbol: '✓' }));

  const confluenceHeroBanner = ui.renderHeroSpillwayBanner({
    icon: '🔀',
    title: 'Langport Confluence Gateways',
    mainMetricValue: huishLevel.toFixed(2),
    mainMetricUnit: 'm AOD (River Yeo @ Huish)',
    clearanceText: huishClearanceWithTrend,
    minLevel: 5.80,
    maxLevel: 8.20,
    currentLevel: huishLevel,
    minLabel: 'Baseflow: 5.80m',
    maxLabel: 'Bankfull Cut-off: 8.20m AOD',
    isAlert: huishEval.isPumpsCutoff || huishEval.code === 'ALERT',
    staleInfo: confluenceStaleInfo,
    stats: [
      { label: 'River Isle (Midelney)', htmlValue: `${midelneyLevel.toFixed(2)}m AOD <span class="nowrap-tag">(${midelneyEval.isHeadLocked ? '🕒 HEAD-LOCKED' : '🟢 GRAVITY'})</span>` }
    ]
  });

  return ui.createMoorCard({
    title: cardCfg.title || 'Langport Confluence & Tributaries',
    cardId: 'card-52120',
    stationId: '52120',
    cameraGuideSite: 'currymoor',
    visualEvidenceEvent: evidenceByAsset.get('wet_moor') || null,
    heroBanner: confluenceHeroBanner,
    waveTransitHtml: ui.renderWaveTransitCardHtml(effectiveWaveLag, 'card-52120'),
    riverTag: `Catchment: River Yeo & Isle Confluence (${regime.label})`,
    eval: confluenceBadge,
    staleInfo: confluenceStaleInfo,
    provenanceTag: '📋 EA TRIGGER PLAN',
    provenanceClass: 'prov-medium',
    metricText: `Yeo: ${huishLevel.toFixed(2)}m | Isle: ${midelneyLevel.toFixed(2)}m AOD`,
    clearanceText: `Cut-off Margin: ${huishEval.clearanceText}`,
    narrative: `Huish Episcopi PS (River Yeo ${huishLevel.toFixed(2)}m AOD): ${huishEval.isPumpsCutoff ? 'Pumps lock out above 8.20m river height.' : `${huishEval.clearanceText} below 8.20m pump cut-off.`} Midelney (River Isle ${midelneyLevel.toFixed(2)}m AOD): ${midelneyEval.isHeadLocked ? 'Outflow held back by higher Parrett water.' : 'Draining freely by gravity to Parrett.'}`,
    pills: [
      {
        html: `<strong>Huish Episcopi Pumping Station:</strong> ${huishEval.isPumpsCutoff ? '🔒 LOCKED OUT (Yeo ≥ 8.20m AOD)' : '⚪ GRAVITY DISCHARGE / STANDBY (< 8.20m Cut-off)'}`,
        tooltip: '📍 Huish Episcopi PS: Receiving River Yeo cut-off interlock at 8.20m AOD (internal Wet Moor drain triggers pending EA survey)'
      },
      ui.buildHuishCutoffPill(huishCutoffMargin),
      ui.buildOverviewTrajectoryPill('Longload Drain 6h (52152)', traj52152),
      {
        html: `<strong>Midelney PS & Sluice (River Isle):</strong> ${midelneyEval.isHeadLocked ? '🕒 HEAD-LOCKED BY PARRETT' : '🟢 GRAVITY DISCHARGE'}`,
        tooltip: '📍 Midelney: Gravity flap doors close when Parrett exceeds Isle stage'
      },
      "<strong>Monk's Leaze Relief Nexus:</strong> Diversion reduces Parrett backwater on Yeo/Isle confluence"
    ],
    camLinks: [
      { label: 'Huish Episcopi PS', url: 'https://thecfh.org/parretttonewsom.php#huish', title: 'View EA Snapshot Camera at Huish Episcopi' }
    ],
    sparkline: ui.renderDualSparkline(midelneyHistory, huishHistory, false, {
      secondaryName: 'Isle',
      primaryName: 'Yeo',
      secondaryColor: midelneyFreshness.isStale ? '#f59e0b' : '#38bdf8',
      primaryColor: huishFreshness.isStale ? '#f59e0b' : '#4ade80',
      streamLabel: '<span class="sparkline-legend-item"><span class="stream-dot" style="background:#4ade80; color:#4ade80"></span><span class="sparkline-title">River Yeo (52120)</span></span> <span style="color:#64748b; font-size:0.65rem;">vs</span> <span class="sparkline-legend-item"><span class="stream-dot" style="background:#38bdf8; color:#38bdf8"></span><span class="sparkline-title">River Isle (52153)</span></span>',
      showTideLock: false,
      statusPill: midelneyEval.isHeadLocked ? '🕒 Head-Locked by Parrett' : (confluenceIsStale ? '⚠️ Unconfirmed Conveyance' : '✓ Confluence Conveying')
    }),
    pumpGauge: ui.renderPumpTriggerGauge(huishPump, {
      stationId: '52120',
      stationName: 'River Yeo @ Huish Episcopi',
      riverName: 'River Parrett',
      currentLevel: huishLevel,
      color: '#4ade80',
      isStale: huishFreshness.isStale,
      roleTag: 'Confluence Tributary'
    }),
    gauges: [
      {
        name: 'Huish Episcopi PS (River Yeo)',
        id: '52120',
        value: `${huishLevel.toFixed(2)}m AOD`,
        history: huishHistory.map(h => h.value),
        color: huishFreshness.isStale ? '#f59e0b' : '#4ade80',
        link: 'https://environment.data.gov.uk/flood-monitoring/id/stations/52120.html',
        staleTag: formatGaugeStaleTag(huishFreshness)
      },
      {
        name: 'Midelney (River Isle)',
        id: '52153',
        value: `${midelneyLevel.toFixed(2)}m AOD`,
        history: midelneyHistory.map(h => h.value),
        color: midelneyFreshness.isStale ? '#f59e0b' : '#38bdf8',
        link: 'https://environment.data.gov.uk/flood-monitoring/id/stations/52153.html',
        staleTag: formatGaugeStaleTag(midelneyFreshness)
      },
      {
        name: 'Huish Episcopi PS (Longload Main Drain)',
        id: '52152',
        value: `${huishDrainLevel.toFixed(2)}m AOD`,
        history: huishDrainHistory.map(h => h.value),
        color: huishDrainFreshness.isStale ? '#f59e0b' : '#38bdf8',
        link: 'https://check-for-flooding.service.gov.uk/station/3379',
        staleTag: formatGaugeStaleTag(huishDrainFreshness)
      },
      ...yeoIsleFeederGauges
    ],
    extLinks: [
      { label: '🗺️ View on River Map ↗', url: 'topology.html?station=52120' },
      { label: 'EA Data (52120) ↗', url: 'https://environment.data.gov.uk/flood-monitoring/id/stations/52120.html' },
      { label: 'EA Data (52152) ↗', url: 'https://environment.data.gov.uk/flood-monitoring/id/stations/52152.html' },
      { label: 'EA Data (52153) ↗', url: 'https://environment.data.gov.uk/flood-monitoring/id/stations/52153.html' },
      { label: '📊 GOV.UK Huish Stage (3071) ↗', url: 'https://check-for-flooding.service.gov.uk/station/3071' },
      { label: '📊 GOV.UK Longload Drain (3379) ↗', url: 'https://check-for-flooding.service.gov.uk/station/3379' }
    ]
  });
}

/**
 * Archetype 6: Open-Channel Fluvial Corridor (`card-brue-corridor`, `card-sheppey-corridor`, `card-brue-drains`)
 * Purely observational in-channel river/drain gauges (zero fabricated polder pump or spillway crest keys).
 */
export function renderFluvialCorridorCard(cardCfg, ctx) {
  const { telemetry, ui } = ctx;
  const dbMeasures = telemetry?.dbMeasures || {};
  const freshnessNowMs = telemetry?.freshnessNowMs || Date.now();
  const extractHistory = telemetry?.extractHistory;

  const rawIds = Array.isArray(cardCfg.station_ids) && cardCfg.station_ids.length > 0
    ? cardCfg.station_ids
    : [cardCfg.hero_station_id || cardCfg.station_id];
  const stationIds = rawIds.filter(Boolean);
  const heroStationId = cardCfg.hero_station_id || cardCfg.station_id || stationIds[0];

  const items = stationIds.map((stId) => {
    const reg = STATION_REGISTRY[stId];
    const isRel = Boolean(reg?.is_relative_datum || reg?.datum_offset_mAOD === null);
    const readings = getStationReadingsFromMeasures(dbMeasures, stId);
    const freshness = evaluateStationFreshness(readings, {
      fallbackLabel: `${reg?.name || stId} Baseline`,
      stationId: stId,
      nowMs: freshnessNowMs
    });
    const datum = isRel ? 0 : (reg?.datum_offset_mAOD ?? 0);
    const fallbackRaw = isRel
      ? (reg?.fallback_stage_local_m ?? 0)
      : ((reg?.fallback_stage_mAOD ?? 0) - datum);
    const rawVal = getValidStageOrFallback(readings, fallbackRaw);
    const stage = Number((rawVal + datum).toFixed(2));
    const alertThreshold = isRel
      ? (reg?.alert_level_local_m ?? null)
      : (reg?.alert_level_mAOD ?? null);
    const isPendingThreshold = typeof alertThreshold !== 'number' || !Number.isFinite(alertThreshold);
    const isAlert = !freshness.isOffline && !isPendingThreshold && stage >= alertThreshold;
    const history = typeof extractHistory === 'function'
      ? extractHistory(readings, datum)
      : readings
          .filter(r => r && typeof r.value === 'number' && Number.isFinite(r.value))
          .slice(0, 96)
          .map(r => ({ value: Number((r.value + datum).toFixed(3)), time: r.dateTime }))
          .reverse();
    const unitLabel = isRel ? (reg?.stage_unit || 'm') : 'm AOD';
    const displayValue = isRel ? `${stage.toFixed(2)} ${unitLabel} (local depth)` : `${stage.toFixed(2)}m AOD`;
    const relBadge = isRel ? 'REL • No mAOD' : null;

    return {
      id: stId,
      reg,
      isRel,
      readings,
      freshness,
      stage,
      alertThreshold,
      isPendingThreshold,
      isAlert,
      history,
      unitLabel,
      displayValue,
      relBadge
    };
  });

  const heroItem = items.find(i => i.id === heroStationId) || items[0];
  const anyAlert = items.some(i => i.isAlert);
  const anyOffline = items.some(i => i.freshness.isOffline);
  const anyStale = items.some(i => i.freshness.isStale);

  let cardEval;
  if (anyAlert) {
    cardEval = {
      code: 'ALERT',
      label: 'ALERT',
      badgeClass: 'badge-overtopping',
      symbol: '🔴',
      severity: 3,
      name: cardCfg.title || cardCfg.id
    };
  } else if (heroItem?.freshness?.isStale || anyOffline) {
    const staleLead = heroItem?.freshness?.isStale
      ? heroItem.freshness
      : items.find(i => i.freshness.isOffline || i.freshness.isStale)?.freshness;
    const isDegraded = Boolean(staleLead?.isOffline || staleLead?.isStale || anyOffline);
    cardEval = {
      code: 'SECURE',
      label: `NORMAL (UNCONFIRMED - ${staleLead?.isOffline ? 'OFFLINE' : 'STALE'})`,
      badgeClass: staleLead?.badgeClass || 'badge-stale',
      symbol: staleLead?.isOffline ? '⚠️' : '🕒',
      severity: 4,
      isOffline: isDegraded,
      name: cardCfg.title || cardCfg.id
    };
  } else {
    cardEval = {
      code: 'SECURE',
      label: 'NORMAL',
      badgeClass: 'badge-secure',
      symbol: '🟢',
      severity: 5,
      name: cardCfg.title || cardCfg.id
    };
  }
  ctx.evals.push(cardEval);

  const heroName = heroItem.reg?.name || heroItem.id;
  const heroTrend = computeTrendVector(heroItem.readings);
  const heroClearance = heroItem.isPendingThreshold
    ? 'Pending EA Stage Threshold'
    : `${formatClearanceText(heroItem.alertThreshold - heroItem.stage, 'EA alert')} (${heroTrend})`;
  const heroMin = heroItem.reg?.typical_low_mAOD ?? heroItem.reg?.baseline_invert_mAOD ?? Number((heroItem.stage - 0.5).toFixed(2));
  const heroMax = heroItem.alertThreshold ?? Number((heroItem.stage + 1.0).toFixed(2));

  const heroBanner = ui.renderHeroSpillwayBanner({
    icon: '🌊',
    title: `${heroName} (${heroItem.id})`,
    mainMetricValue: heroItem.stage.toFixed(2),
    mainMetricUnit: heroItem.isRel ? `${heroItem.unitLabel} (local depth)` : 'm AOD (Channel Stage)',
    clearanceText: heroClearance,
    minLevel: heroMin,
    maxLevel: heroMax,
    currentLevel: heroItem.stage,
    minLabel: heroItem.reg?.typical_low_mAOD != null ? `Typical Low: ${heroItem.reg.typical_low_mAOD.toFixed(2)}m` : 'Baseline',
    maxLabel: heroItem.alertThreshold != null
      ? `EA Alert: ${heroItem.alertThreshold.toFixed(2)}${heroItem.isRel ? ` ${heroItem.unitLabel}` : 'm AOD'}`
      : 'Pending EA Stage Threshold',
    isAlert: heroItem.isAlert,
    staleInfo: heroItem.freshness.isStale ? heroItem.freshness : null,
    stats: [
      {
        label: 'EA Alert Level',
        value: heroItem.alertThreshold != null
          ? `${heroItem.alertThreshold.toFixed(2)}${heroItem.isRel ? ` ${heroItem.unitLabel}` : 'm AOD'}`
          : 'Pending EA Stage Threshold'
      }
    ]
  });

  const pills = items.map((item) => {
    const label = escapeHTML(item.reg?.name || item.id);
    if (item.isRel && item.isPendingThreshold) {
      return {
        html: `<strong>${label} (${escapeHTML(item.id)}):</strong> ${escapeHTML(item.stage.toFixed(2))} ${escapeHTML(item.unitLabel)} <span class="gauge-rel-badge" title="Local datum only — sea-level height (mAOD) is not published">REL • No mAOD</span> • Pending EA Stage Threshold`
      };
    }
    if (item.isRel) {
      return {
        html: `<strong>${label} (${escapeHTML(item.id)}):</strong> ${escapeHTML(item.stage.toFixed(2))} ${escapeHTML(item.unitLabel)} <span class="gauge-rel-badge" title="Local datum only — sea-level height (mAOD) is not published">REL • No mAOD</span> (Alert: ${escapeHTML(item.alertThreshold.toFixed(2))} ${escapeHTML(item.unitLabel)})`
      };
    }
    if (item.isPendingThreshold) {
      return {
        html: `<strong>${label} (${escapeHTML(item.id)}):</strong> ${escapeHTML(item.stage.toFixed(2))}m AOD • Pending EA Stage Threshold`
      };
    }
    return {
      html: `<strong>${label} (${escapeHTML(item.id)}):</strong> ${escapeHTML(item.stage.toFixed(2))}m AOD (${escapeHTML(formatClearanceText(item.alertThreshold - item.stage, 'alert'))})`
    };
  });

  const sparkColor = heroItem.isAlert ? '#f87171' : (heroItem.freshness.isStale ? '#f59e0b' : '#38bdf8');
  const sparkline = ui.renderSingleSparkline(heroItem.history, sparkColor, {
    unit: heroItem.isRel ? heroItem.unitLabel : 'mAOD',
    streamLabel: escapeHTML(heroName),
    stationId: escapeHTML(heroItem.id)
  });

  const narrativeText = cardCfg.subtitle
    ? escapeHTML(cardCfg.subtitle)
    : `Open-channel stage monitoring across ${escapeHTML(cardCfg.title || 'corridor')} (${items.length} EA gauges).`;

  const gauges = items.map(item => ({
    name: item.reg?.name || item.id,
    id: item.id,
    value: item.displayValue,
    relBadge: item.relBadge,
    history: item.history.map(h => h.value),
    color: item.isAlert ? '#f87171' : (item.freshness.isStale ? '#f59e0b' : '#38bdf8'),
    link: item.reg?.govuk_link || `https://environment.data.gov.uk/flood-monitoring/id/stations/${encodeURIComponent(item.id)}.html`,
    staleTag: formatGaugeStaleTag(item.freshness)
  }));

  const extLinks = items.slice(0, 3).map(item => ({
    label: `EA Data (${item.id}) ↗`,
    url: `https://environment.data.gov.uk/flood-monitoring/id/stations/${encodeURIComponent(item.id)}.html`
  }));
  if (heroItem.reg?.govuk_link) {
    extLinks.unshift({
      label: `📊 GOV.UK ${heroItem.reg?.name?.split('(')[0]?.trim() || heroItem.id} ↗`,
      url: heroItem.reg.govuk_link
    });
  }

  return ui.createMoorCard({
    title: cardCfg.title || 'Fluvial Corridor',
    cardId: cardCfg.id || `card-${heroItem.id}`,
    stationId: heroItem.id,
    heroBanner,
    riverTag: escapeHTML(cardCfg.river_tag || `Catchment: ${heroItem.reg?.river || 'River Brue & Sheppey'}`),
    eval: cardEval,
    staleInfo: anyStale && heroItem.freshness.isStale ? heroItem.freshness : null,
    provenanceTag: heroItem.isPendingThreshold ? '📡 EA TELEMETRY (UNTHRESHOLDED)' : '📊 EA STAGE / THRESHOLD',
    provenanceClass: heroItem.isPendingThreshold ? 'prov-info' : 'prov-high',
    metricText: heroItem.displayValue,
    clearanceText: heroClearance,
    narrative: narrativeText,
    pills,
    sparkline,
    gauges,
    extLinks
  });
}

export const ARCHETYPE_RENDERERS = Object.freeze({
  spillway_polder: renderSpillwayPolderCard,
  inter_moor_spillway: renderInterMoorSpillwayCard,
  relief_sluice: renderReliefSluiceCard,
  tidal_outfall: renderTidalOutfallCard,
  confluence_tributaries: renderConfluenceTributariesCard,
  fluvial_corridor: renderFluvialCorridorCard
});

/**
 * Renders an ordered list of config-driven dashboard cards into `nextCards`
 * with per-card fault isolation and fallback cards.
 */
export function renderCatchmentDashboardCards(cardConfigs, ctx, nextCards) {
  const cards = (Array.isArray(cardConfigs) && cardConfigs.length > 0)
    ? cardConfigs
    : FALLBACK_SOMERSET_DASHBOARD_CARDS;

  for (const cardCfg of cards) {
    const renderer = ARCHETYPE_RENDERERS[cardCfg?.archetype];
    if (typeof renderer !== 'function') continue;
    try {
      const cardEl = renderer(cardCfg, ctx);
      if (cardEl) nextCards.appendChild(cardEl);
    } catch (err) {
      console.error(`[Dashboard Card Error: ${cardCfg.id || cardCfg.title}]`, err);
      ctx.evals.push({
        name: cardCfg.title || cardCfg.id || 'Catchment Asset',
        severity: 4,
        status: 'OFFLINE',
        isOffline: true
      });
      nextCards.appendChild(ctx.ui.createMoorFallbackCard({
        title: cardCfg.fallback_title || cardCfg.title || cardCfg.id,
        cardId: cardCfg.id,
        stationId: cardCfg.fallback_station_id || cardCfg.station_id,
        error: err
      }));
    }
  }
}
