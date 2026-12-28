/**
 * Hydraulic Structure, Spillway, Sluice, Pump & Catchment Rollup Evaluators
 */

import {
  STATION_REGISTRY,
  ASSET_DEFINITIONS,
  HYDRO_THRESHOLDS,
  HYDRO_DEADBANDS,
  getSeasonalRegime,
  getActiveCrestHeight,
  extractStationStage,
  extractStationLocalStage,
  evaluateStationFreshness,
  getStationReadingsFromMeasures,
  sanitizeStageValue
} from "./registry.js";

export function evaluateSpillway(h_river, h_moor, Z_crest) {
  const H_u = h_river - Z_crest;
  const H_d = h_moor - Z_crest;
  const freeboardMargin = 0.15; // 15cm threshold

  if (H_u < -freeboardMargin) {
    const margin = Math.abs(H_u).toFixed(2);
    return {
      code: "SECURE",
      label: "SECURE",
      badgeClass: "badge-secure",
      symbol: "✓",
      clearanceText: `+${margin}m Clearance`,
      narrative: `River level is ${margin}m below spillway crest. System is secure.`,
      severity: 5
    };
  } else if (H_u < 0) {
    const margin = Math.abs(H_u).toFixed(2);
    return {
      code: "NEAR_CREST",
      label: "NEAR CREST",
      badgeClass: "badge-near-crest",
      symbol: "▲",
      clearanceText: `${margin}m Clearance Remaining`,
      narrative: `Caution: River level is within ${Math.round(margin * 100)}cm of overtopping spillway.`,
      severity: 4
    };
  } else {
    // River level exceeds spillway crest
    if (H_d >= H_u) {
      return {
        code: "REVERSE_SPILL",
        label: "REVERSE SPILL",
        badgeClass: "badge-reverse-spill",
        symbol: "↺",
        clearanceText: `+${Math.abs(H_d - H_u).toFixed(2)}m Reverse Head`,
        narrative: "Critical Alert: Moor water level is higher than river level, spilling back into channel.",
        severity: 1
      };
    }

    const submergenceRatio = H_u > 0 ? (H_d / H_u) : 0;
    const overtopDepthCm = Math.round(H_u * 100);

    if (submergenceRatio >= 0.70) {
      return {
        code: "SUBMERGED",
        label: "SUBMERGED",
        badgeClass: "badge-submerged",
        symbol: "≈",
        clearanceText: `+${overtopDepthCm}cm over crest (Drowned)`,
        narrative: `Spillway is drowned by tailwater in moor. Overtopping at +${overtopDepthCm}cm depth with reduced discharge capacity.`,
        severity: 3
      };
    } else {
      return {
        code: "OVERTOPPING",
        label: "OVERTOPPING",
        badgeClass: "badge-overtopping",
        symbol: "▼",
        clearanceText: `+${overtopDepthCm}cm over crest`,
        narrative: `Active Spill: Water is flowing over spillway crest at +${overtopDepthCm}cm depth.`,
        severity: 2
      };
    }
  }
}

export function evaluateGateState(h_up, h_down, Z_sill) {
  const deltaH = h_up - h_down;

  if (h_down >= h_up) {
    return {
      code: "TIDE_LOCKED",
      label: "CLOSED BY TIDE",
      badgeClass: "badge-tide-locked",
      symbol: "🕒",
      text: "Closed by Tide (Sea doors pushed shut by high tide)"
    };
  } else if (deltaH >= 0.20) {
    return {
      code: "CLOSED",
      label: "CLOSED / PENNING",
      badgeClass: "badge-closed",
      symbol: "🔒",
      text: "Gate closed to stack/retain upstream water level."
    };
  } else if (deltaH >= 0.05) {
    return {
      code: "OPEN",
      label: "OPEN & DIVERTING",
      badgeClass: "badge-open",
      symbol: "➔",
      text: "Gate open, actively discharging flow."
    };
  } else {
    return {
      code: "SLACK_WATER",
      label: "SLACK WATER",
      badgeClass: "badge-open",
      symbol: "⏸️",
      text: "Equalized water level across gate."
    };
  }
}

export function aggregateGlobalStatus(moorEvaluations, isTideLocked = false, eaWarningsSummary = null, options = {}) {
  const evals = Array.isArray(moorEvaluations) ? moorEvaluations : [];
  const severe = evals.filter(m => m.severity <= 2);
  const offline = evals.filter(m => m.isOffline || m.status === 'OFFLINE');
  const warnings = evals.filter(m => !m.isOffline && m.status !== 'OFFLINE' && (m.severity === 3 || m.severity === 4));
  const secure = evals.filter(m => !m.isOffline && m.status !== 'OFFLINE' && m.severity === 5);

  const hasTidalOutfall = options?.hasTidalOutfall !== false;
  const nominalBanner = (typeof options?.nominalBanner === 'string' && options.nominalBanner.trim())
    ? options.nominalBanner.trim()
    : 'SYSTEM SECURE — ALL MOORS NORMAL';
  const normalScopeLabel = (typeof options?.normalScopeLabel === 'string' && options.normalScopeLabel.trim())
    ? options.normalScopeLabel.trim()
    : (hasTidalOutfall ? 'MOORS NORMAL' : nominalBanner.replace(/^SYSTEM SECURE\s*[—–-]\s*(?:ALL\s+)?/i, ''));

  const totalWarnings = warnings.length + offline.length;
  const activeEACount = Math.max(0, Number(eaWarningsSummary?.active_count) || 0);
  const hasSevereEA = Boolean(eaWarningsSummary?.has_severe_warning);
  const hasFloodWarningEA = Boolean(eaWarningsSummary?.has_flood_warning);

  let counterPill = `[ 🔴 ${severe.length} Overtopping | 🟡 ${totalWarnings} Warning | 🟢 ${secure.length} Secure ]`;
  if (activeEACount > 0) {
    const eaUnit = (hasSevereEA || hasFloodWarningEA)
      ? (activeEACount === 1 ? 'EA Warning' : 'EA Warnings')
      : (activeEACount === 1 ? 'EA Alert' : 'EA Alerts');
    counterPill = `[ 🔴 ${severe.length} Overtopping | 🟡 ${totalWarnings} Warning | 🟢 ${secure.length} Secure | 🏛️ ${activeEACount} ${eaUnit} ]`;
  }

  let eaPhrase = '';
  if (activeEACount > 0) {
    if (hasSevereEA) {
      eaPhrase = `${activeEACount} EA SEVERE FLOOD WARNING${activeEACount === 1 ? '' : 'S'} ACTIVE`;
    } else if (hasFloodWarningEA) {
      eaPhrase = `${activeEACount} EA FLOOD WARNING${activeEACount === 1 ? '' : 'S'} ACTIVE`;
    } else {
      eaPhrase = `${activeEACount} EA FLOOD ALERT${activeEACount === 1 ? '' : 'S'} ACTIVE (CATCHMENT WATCH)`;
    }
  }

  let bannerText = "";
  if (severe.length >= 2) {
    const names = severe.map(m => m.name.split(' ')[0]).join(' & ');
    bannerText = `CRITICAL: ${names.toUpperCase()} BOTH OVERTOPPING`;
    if (eaPhrase) bannerText += ` · ${eaPhrase}`;
  } else if (severe.length === 1) {
    bannerText = `ACTION REQUIRED: ${severe[0].name.toUpperCase()} OVERTOPPING`;
    if (eaPhrase) bannerText += ` · ${eaPhrase}`;
  } else if (offline.length > 0) {
    const names = offline.map(m => m.name || 'STATION').join(' & ');
    bannerText = `⚠️ DATA DEGRADED: TELEMETRY OFFLINE FOR ${names.toUpperCase()} — STATUS UNCONFIRMED`;
    if (eaPhrase) bannerText += ` · ${eaPhrase}`;
  } else if (warnings.length > 0) {
    bannerText = `WARNING: HIGH WATER IN ${warnings[0].name.toUpperCase()}`;
    if (eaPhrase) bannerText += ` · ${eaPhrase}`;
  } else if (activeEACount > 0) {
    bannerText = (hasSevereEA || hasFloodWarningEA)
      ? `ACTION REQUIRED: ${normalScopeLabel} · ${eaPhrase}`
      : `${normalScopeLabel} · ${eaPhrase}`;
  } else {
    bannerText = nominalBanner;
  }

  if (hasTidalOutfall) {
    if (isTideLocked) {
      bannerText += " | Dunball sea gates shut by high tide (normal)";
    } else {
      bannerText += " | GRAVITY DISCHARGE ACTIVE";
    }
  }

  const physicalTopSeverity = severe.length > 0
    ? (severe.length > 1 ? 1 : 2)
    : (offline.length > 0 || warnings.length > 0 ? 4 : 5);
  const eaTopSeverity = activeEACount > 0
    ? (hasSevereEA ? 1 : (hasFloodWarningEA ? 2 : 3))
    : 5;

  return {
    counterPill,
    bannerText,
    topSeverity: Math.min(physicalTopSeverity, eaTopSeverity)
  };
}

export function evaluatePumpStatus(
  moorLevel,
  stationName,
  totalPumps = 2,
  startTrigger = 4.00,
  fullTrigger = 4.30,
  mobileOrderTrigger = 5.80,
  mobileActiveTrigger = 6.10,
  criticalSpillTrigger = 6.50,
  isSummer = false
) {
  let stage = 0;
  let stageLabel = "STANDBY / GRAVITY";
  let badgeClass = "stage-0";
  let statusText = `⚪ STANDBY`;
  let runningCount = 0;
  let mode = "STANDBY";
  let mobileStatus = "OFF";

  const minLevel = startTrigger - 0.40;
  // Focus scale on pump operational envelope (up to mobileActive + 0.40m)
  // Prevents squishing lower thresholds when spillway crest is much higher
  const maxLevel = Math.max(mobileActiveTrigger + 0.40, Math.min(criticalSpillTrigger, mobileActiveTrigger + 0.60));
  const clampedLevel = Math.max(minLevel, Math.min(maxLevel, moorLevel));
  const progressPct = Math.round(((clampedLevel - minLevel) / (maxLevel - minLevel)) * 100);

  if (moorLevel >= criticalSpillTrigger) {
    stage = 4;
    stageLabel = "STAGE 4: CRITICAL OVERSPILL RISK (Inferred)";
    badgeClass = "stage-4";
    statusText = `🚨 CRITICAL OVERSPILL RISK (Inferred from EA Plan)`;
    runningCount = totalPumps;
    mode = "CRITICAL_OVERSPILL";
    mobileStatus = "OPERATING";
  } else if (moorLevel >= mobileActiveTrigger) {
    stage = 3;
    stageLabel = "STAGE 3: EMERGENCY MOBILE ACTIVE (Inferred)";
    badgeClass = "stage-3";
    statusText = `🔴 ABOVE MOBILE ACTIVE TRIGGER (Inferred from EA Plan)`;
    runningCount = totalPumps;
    mode = "EMERGENCY_MOBILE_ACTIVE";
    mobileStatus = "OPERATING";
  } else if (moorLevel >= mobileOrderTrigger) {
    stage = 2;
    stageLabel = "STAGE 2: MOBILE ORDER TRIGGER MET (Inferred)";
    badgeClass = "stage-2";
    statusText = `🟡 ABOVE MOBILE ORDER TRIGGER (Inferred from EA Plan)`;
    runningCount = totalPumps;
    mode = "MOBILE_ORDERED";
    mobileStatus = "MOBILIZING";
  } else if (moorLevel >= fullTrigger) {
    stage = 1;
    stageLabel = "STAGE 1: FULL DUTY REGIME (Inferred)";
    badgeClass = "stage-1";
    statusText = `⚡ ABOVE DUTY TRIGGER (Inferred from EA Plan)`;
    runningCount = totalPumps;
    mode = "FULL_CAPACITY";
    mobileStatus = "STANDBY";
  } else if (moorLevel >= startTrigger) {
    stage = 1;
    stageLabel = "STAGE 1: LEAD DUTY REGIME (Inferred)";
    badgeClass = "stage-1";
    const running = Math.max(1, Math.floor(totalPumps / 2));
    statusText = `⚡ ABOVE LEAD TRIGGER (Inferred from EA Plan)`;
    runningCount = running;
    mode = "PARTIAL_DUTY";
    mobileStatus = "STANDBY";
  }

  const thresholds = [
    { level: startTrigger, label: "Lead ON", pct: Math.round(((startTrigger - minLevel) / (maxLevel - minLevel)) * 100) },
    { level: fullTrigger, label: "Duty ON", pct: Math.round(((fullTrigger - minLevel) / (maxLevel - minLevel)) * 100) },
    { level: mobileOrderTrigger, label: "Mobile Order", pct: Math.round(((mobileOrderTrigger - minLevel) / (maxLevel - minLevel)) * 100) },
    { level: mobileActiveTrigger, label: "Mobile Active", pct: Math.round(((mobileActiveTrigger - minLevel) / (maxLevel - minLevel)) * 100) }
  ];

  return {
    stage,
    stageLabel,
    badgeClass,
    statusText,
    runningCount,
    totalPumps,
    mode,
    mobileStatus,
    progressPct,
    thresholds,
    isSummer,
    regimeTag: isSummer ? "☀️ Summer Triggers" : "❄️ Winter Triggers",
    confidence: "HIGH_SOP_5STAGE",
    confidenceTag: "⚡ 5-STAGE OPERATIONAL SOP",
    narrative: `${stationName}: ${stageLabel} (${isSummer ? '☀️ Summer Penning Regime' : '❄️ Winter Flood Regime'}). Current level ${moorLevel.toFixed(2)}m AOD relative to triggers (Lead ${startTrigger.toFixed(2)}m, Duty ${fullTrigger.toFixed(2)}m, Mobile Order ${mobileOrderTrigger.toFixed(2)}m, Mobile Active ${mobileActiveTrigger.toFixed(2)}m). Status inferred from moor water stage relative to EA Trigger Point Plan.`
  };
}

/**
 * @deprecated [RULE-CALC-01] Volumetric discharge speculation is strictly banned. Telemetry only provides stage (m) and datum (mAOD). Open-channel discharge cannot be substantiated without surveyed rating curves. Strictly banned from production telemetry, API responses, and event triggering. Preserved only for unit test backwards-compatibility.
 */
export function estimateClyseFlow(h_up, h_down, z_sill = 4.20, B = 4.20, Cd = 0.60) {
  const g = 9.81;
  const H_head = Math.max(0, h_up - z_sill);
  const deltaH = Math.max(0, h_up - h_down);

  if (H_head <= 0 || deltaH <= 0.05) {
    return {
      flowM3s: 0,
      flowMLD: 0,
      formatted: "0.0 m³/s"
    };
  }

  // Hydraulic Submerged Gate Discharge Formula: Q = Cd * B * H_head * sqrt(2g * deltaH)
  const qRaw = Cd * B * H_head * Math.sqrt(2 * g * deltaH);
  const flowM3s = Math.min(17.0, Math.round(qRaw * 10) / 10); // Cap at max structure capacity ~17.0 m³/s
  const flowMLD = Math.round(flowM3s * 86.4); // 1 m³/s = 86.4 Megalitres/day

  return {
    flowM3s,
    flowMLD,
    formatted: `~${flowM3s.toFixed(1)} m³/s (${flowMLD} MLD)`
  };
}

export function evaluateSowyChannel(h_up, h_down, thresholdTrigger = 7.20, options = {}) {
  const sillM = (typeof options.sillM === 'number' && Number.isFinite(options.sillM)) ? options.sillM : 4.20;
  const cleanTrigger = (typeof thresholdTrigger === 'number' && Number.isFinite(thresholdTrigger)) ? thresholdTrigger : 7.20;
  const allermoorProxyM = (typeof options.allermoorCrestM === 'number' && Number.isFinite(options.allermoorCrestM))
    ? options.allermoorCrestM
    : 7.50;
  const isUpstreamValid = typeof h_up === 'number' && Number.isFinite(h_up);
  const isDownstreamFlatlined = Boolean(options.isDownstreamFlatlined);
  const isDownstreamStale = Boolean(options.isDownstreamStale);
  const isDownstreamHealthy = (
    isUpstreamValid &&
    h_down !== null &&
    typeof h_down === 'number' &&
    Number.isFinite(h_down) &&
    !isDownstreamFlatlined &&
    !isDownstreamStale
  );
  const deltaH = isDownstreamHealthy ? Number((h_up - h_down).toFixed(2)) : null;
  const revDeltaH = isDownstreamHealthy ? Number((h_down - h_up).toFixed(2)) : null;
  const minDelta = (typeof options.minDeltaH === 'number' && Number.isFinite(options.minDeltaH))
    ? options.minDeltaH
    : (ASSET_DEFINITIONS?.monks_leaze_clyse?.min_delta_h ?? 0.05);
  const sowyCapM = (typeof options.sowyCapM === 'number' && Number.isFinite(options.sowyCapM))
    ? options.sowyCapM
    : (ASSET_DEFINITIONS?.monks_leaze_clyse?.sowy_capacity_mAOD ?? 7.60);
  const dbClyse = HYDRO_DEADBANDS?.clyse_head ?? 0.05;
  const revDeadband = HYDRO_DEADBANDS?.reverse_lock ?? 0.10;
  // [RULE-PROV-01 / RULE-SUB-01] Empirical ground truth (EA Monk's Leaze Gate camera, Dec 2026):
  // Beer Wall (52157) rises from local Sowy/KSD catchment runoff even while the Monk's Leaze gate
  // remains completely shut. Never infer DIVERTING from Beer Wall stage/rate when 52234 is degraded.
  const isWaveConfirmed = false;

  // [RULE-THRESH-01] Allermoor Spillway crest is not published in primary EA records:
  // crest_elevation_mAOD remains null (UNSURVEYED) and never triggers automated OVERTOPPING events.
  const allermoor_spillway = {
    asset_type: 'spillway',
    asset_id: 'allermoor_spillway',
    status: 'SECURE',
    crest_elevation_mAOD: null,
    proxy_trigger_mAOD: allermoorProxyM,
    survey_tier: 'UNSURVEYED',
    survey_label: '⚠️ Pending EA Asset Survey',
    clearance_m: null
  };
  const allermoorNote = (isUpstreamValid && h_up >= allermoorProxyM)
    ? ` Note: Parrett stage exceeds the ~${allermoorProxyM.toFixed(2)}m AOD Beasley's Spillway guidance proxy (Allermoor Spillway crest pending EA asset survey); under EA protocol, Monk's Leaze Clyse closes and upstream tributary pumps (Huish Episcopi, Midelney, Long Load) are curtailed.`
    : '';

  if (!isUpstreamValid) {
    return {
      asset_type: 'sluice',
      asset_id: 'monks_leaze_clyse',
      status: 'CLOSED',
      code: "CLOSED",
      label: "PENNING / CLOSED",
      badgeClass: "badge-closed",
      symbol: "🔒",
      pillText: "⚪ PENNING / CLOSED (TELEMETRY UNAVAILABLE)",
      confidence: "DEGRADED_SINGLE_SENSOR",
      confidenceTag: "⚠️ 52233 UNAVAILABLE",
      isDownstreamHealthy: false,
      deltaH: null,
      isWaveConfirmed: false,
      allermoor_spillway,
      metricText: "Penning / Telemetry Unavailable",
      clearanceText: `Trigger: ${cleanTrigger.toFixed(2)}m AOD (Stage Unavailable)`,
      narrative: `Monk's Leaze Clyse in penning mode. Upstream Parrett telemetry unavailable (diversion threshold ${cleanTrigger.toFixed(2)}m AOD; concrete sill ${sillM.toFixed(2)}m AOD).`
    };
  }

  if (isDownstreamHealthy && h_up >= (cleanTrigger - dbClyse) && revDeltaH >= revDeadband) {
    return {
      asset_type: 'sluice',
      asset_id: 'monks_leaze_clyse',
      status: 'REVERSE_LOCK',
      code: "REVERSE_LOCK",
      label: "REVERSE LOCK",
      badgeClass: "badge-overtopping",
      symbol: "🔴",
      pillText: "🔴 REVERSE LOCK (DUAL GAUGE)",
      confidence: "HIGH_DUAL_SENSOR",
      confidenceTag: "📡 DEDICATED SENSORS",
      isDownstreamHealthy,
      deltaH,
      isWaveConfirmed,
      allermoor_spillway,
      metricText: `Head Drop: ${deltaH >= 0 ? '+' : ''}${deltaH.toFixed(2)}m`,
      clearanceText: "Downstream Exceeds Parrett",
      narrative: `Monk's Leaze Clyse sealed in reverse lock. Downstream Sowy tailwater (${h_down.toFixed(2)}m AOD) exceeds upstream Parrett (${h_up.toFixed(2)}m AOD) by ${revDeltaH.toFixed(2)}m.${allermoorNote}`
    };
  } else if (isDownstreamHealthy && h_up >= cleanTrigger && (h_down >= sowyCapM || deltaH < minDelta)) {
    return {
      asset_type: 'sluice',
      asset_id: 'monks_leaze_clyse',
      status: 'THROTTLED',
      code: "THROTTLED",
      label: "RESTRICTED FLOW",
      badgeClass: "badge-near-crest",
      symbol: "▲",
      pillText: "🟡 DIVERSION RESTRICTED (DUAL GAUGE)",
      confidence: "HIGH_DUAL_SENSOR",
      confidenceTag: "📡 DEDICATED SENSORS",
      isDownstreamHealthy,
      deltaH,
      isWaveConfirmed,
      allermoor_spillway,
      metricText: h_down >= sowyCapM ? `Sowy At Capacity (${h_down.toFixed(2)}m)` : "Head Differential Neutral",
      clearanceText: h_down >= sowyCapM ? `Sowy Cap/Alert: ${sowyCapM.toFixed(2)}m` : "Downstream Head Equalized",
      narrative: `Monk's Leaze Clyse throttled. Downstream Sedgemoor Drain level (${h_down.toFixed(2)}m AOD) limits diversion capacity.${allermoorNote}`
    };
  } else if (
    isDownstreamHealthy && h_up >= cleanTrigger && deltaH >= minDelta && h_down < sowyCapM
  ) {
    return {
      asset_type: 'sluice',
      asset_id: 'monks_leaze_clyse',
      status: 'DIVERTING',
      code: "GRAVITY_OPEN",
      label: "GRAVITY FLOW",
      badgeClass: "badge-open",
      symbol: "➔",
      pillText: "🟢 ACTIVE DIVERSION (DUAL GAUGE)",
      confidence: "HIGH_DUAL_SENSOR",
      confidenceTag: "📡 DEDICATED SENSORS",
      isDownstreamHealthy,
      deltaH,
      isWaveConfirmed: false,
      sowyCorroboration: options.sowyCorroboration || null,
      allermoor_spillway,
      metricText: `Head Drop: +${deltaH.toFixed(2)}m`,
      clearanceText: `Intake Sill Margin: +${(h_up - sillM).toFixed(2)}m`,
      narrative: `Monk's Leaze Clyse gravity diversion active. Upstream Parrett stage (${h_up.toFixed(2)}m AOD) exceeds ${cleanTrigger.toFixed(2)}m AOD trigger (${sillM.toFixed(2)}m sill) with a +${deltaH.toFixed(2)}m head drop into the Sowy Relief Channel.${allermoorNote}`
    };
  } else if (
    !isDownstreamHealthy
    && h_up >= cleanTrigger
    && options.sowyCorroboration
    && options.sowyCorroboration.is_corroborating_diversion === true
  ) {
    const flowVal = typeof options.sowyCorroboration.ea_gauged_value === 'number'
      ? options.sowyCorroboration.ea_gauged_value
      : null;
    const flowText = flowVal !== null ? `${flowVal.toFixed(1)} m³/s` : 'active flow';
    return {
      asset_type: 'sluice',
      asset_id: 'monks_leaze_clyse',
      status: 'DIVERTING',
      code: "GRAVITY_OPEN",
      label: "GRAVITY FLOW",
      badgeClass: "badge-open",
      symbol: "➔",
      pillText: "🔵 ACTIVE DIVERSION (CORROBORATED)",
      confidence: "CORROBORATED_DOWNSTREAM_FLOW",
      confidenceTag: "📡 520618",
      isDownstreamHealthy: false,
      deltaH: null,
      isWaveConfirmed: false,
      sowyCorroboration: options.sowyCorroboration,
      allermoor_spillway,
      metricText: `Sowy Flow (Aller Drove): ${flowText}`,
      clearanceText: `+${(h_up - cleanTrigger).toFixed(2)}m Above ${cleanTrigger.toFixed(2)}m Trigger`,
      narrative: `Monk's Leaze Clyse is actively diverting Parrett floodwater into the Sowy Relief Channel. Corroborated downstream at Aller Drove Bridge (${flowText}, EA Hydrology 520618, 3.8 km downstream, Unchecked) while intake gauge 52234 is ${isDownstreamFlatlined ? 'flatlined/ponded' : 'stale/unavailable'}.${allermoorNote}`
    };
  } else {
    const isUnconfirmedAboveTrigger = h_up >= cleanTrigger && !isDownstreamHealthy;
    const hasFreshQuietFlow = !isDownstreamHealthy
      && options.sowyCorroboration
      && options.sowyCorroboration.is_fresh === true
      && options.sowyCorroboration.is_corroborating_diversion === false;
    return {
      asset_type: 'sluice',
      asset_id: 'monks_leaze_clyse',
      status: 'CLOSED',
      code: "CLOSED",
      label: "PENNING / CLOSED",
      badgeClass: "badge-closed",
      symbol: "🔒",
      pillText: isUnconfirmedAboveTrigger
        ? (hasFreshQuietFlow ? "⚪ PENNING / CLOSED (NO SOWY FLOW AT 520618)" : "⚪ GATE POSITION UNCONFIRMED")
        : (isDownstreamHealthy ? "⚪ PENNING / CLOSED (DUAL GAUGE)" : (hasFreshQuietFlow ? "⚪ PENNING / CLOSED" : "⚪ PENNING / CLOSED (UPSTREAM 52233)")),
      confidence: isDownstreamHealthy
        ? "HIGH_DUAL_SENSOR"
        : (hasFreshQuietFlow ? "CORROBORATED_DOWNSTREAM_FLOW" : "DEGRADED_SINGLE_SENSOR"),
      confidenceTag: isDownstreamHealthy
        ? "📡 DEDICATED SENSORS"
        : (hasFreshQuietFlow ? "📡 520618" : "⚠️ 52234 DEGRADED"),
      isDownstreamHealthy,
      deltaH,
      isWaveConfirmed: false,
      sowyCorroboration: options.sowyCorroboration || null,
      allermoor_spillway,
      metricText: isUnconfirmedAboveTrigger
        ? (hasFreshQuietFlow ? "No Sowy Flow at Aller Drove" : "Gate Unverified (52234 Degraded)")
        : "Penning / No Diversion",
      clearanceText: isUnconfirmedAboveTrigger
        ? `Upstream +${(h_up - cleanTrigger).toFixed(2)}m Above Trigger (${hasFreshQuietFlow ? '520618 Quiet' : 'Unconfirmed'})`
        : `${(cleanTrigger - h_up).toFixed(2)}m Below Trigger`,
      narrative: isUnconfirmedAboveTrigger
        ? (hasFreshQuietFlow
          ? `Upstream Parrett (${h_up.toFixed(2)}m AOD) is above the ${cleanTrigger.toFixed(2)}m AOD diversion trigger, but Aller Drove Bridge (520618, 3.8 km downstream) shows no sustained Sowy flow (${typeof options.sowyCorroboration.ea_gauged_value === 'number' ? options.sowyCorroboration.ea_gauged_value.toFixed(1) + ' m³/s' : 'quiet'}). Check the live Monk's Leaze camera for immediate gate movement.${allermoorNote}`
          : `Upstream Parrett (${h_up.toFixed(2)}m AOD) exceeds ${cleanTrigger.toFixed(2)}m AOD reference trigger, but downstream intake 52234 is ${isDownstreamFlatlined ? 'flatlined/ponded' : 'stale/unavailable'} and EA gate-position SCADA is not broadcast. Check the Monk's Leaze Gate optical camera to visually confirm whether the gate is raised.${allermoorNote}`)
        : `Monk's Leaze Clyse in penning mode. River level (${h_up.toFixed(2)}m AOD) is below diversion threshold (${cleanTrigger.toFixed(2)}m AOD; concrete sill ${sillM.toFixed(2)}m AOD).`
    };
  }
}

/**
 * Evaluates Athelney Spillway overflow state against the Curry Moor flood storage basin stage
 * (EA station 52127), per Somerset Rivers Authority cascade mechanics: River Tone (52118) spills
 * at Hookbridge (7.45m AOD) into Curry Moor (52127), which in turn spills over Athelney Spillway
 * (7.35m AOD) across Cuts Road toward Northmoor / Saltmoor (52159).
 *
 * @param {number} h_curry_moor - Curry Moor flood storage basin stage in mAOD (EA station 52127)
 * @param {number} [Z_crest=7.35] - Active Athelney Spillway crest elevation in mAOD
 * @returns {{ statusText: string }}
 */
export function evaluateAthelneySpillway(h_curry_moor, Z_crest = 7.35) {
  if (typeof h_curry_moor !== 'number' || !Number.isFinite(h_curry_moor) || !Number.isFinite(Z_crest)) {
    return { statusText: '⚪ UNKNOWN (No stage data)' };
  }
  const delta = h_curry_moor - Z_crest;
  if (delta < -0.15) {
    return { statusText: `🟢 SECURE (+${Math.abs(delta).toFixed(2)}m)` };
  } else if (delta < 0) {
    return { statusText: `🟡 NEAR CREST (${Math.abs(delta).toFixed(2)}m)` };
  } else {
    return { statusText: `🔴 OVERTOPPING (+${(delta * 100).toFixed(0)}cm)` };
  }
}

export function evaluateGravityClyse(h_moor, h_river, structureName = "Gravity Sluice") {
  const deltaH = h_moor - h_river;
  if (deltaH >= 0.05) {
    return { statusText: `🟢 GRAVITY DISCHARGING (${(deltaH * 100).toFixed(0)}cm head)` };
  } else {
    return { statusText: `🔒 PENNING / RIVER HEAD` };
  }
}

export function evaluateBeerWall(h_saltmoor, Z_crest = 7.30, options = {}) {
  const delta = h_saltmoor - Z_crest;
  const ksdConveyanceThreshold = options.ksdConveyanceThreshold ?? 6.00;
  const channelAlert = options.channelAlert ?? 4.20;
  const isTiltingWeirsActive = h_saltmoor >= ksdConveyanceThreshold;
  const isChannelAlert = h_saltmoor >= channelAlert;

  let status = 'SECURE';
  let statusText = `🟢 SECURE (+${Math.abs(delta).toFixed(2)}m)`;
  let narrative = `Beer Wall 4-bay box culverts (${Z_crest.toFixed(2)}m AOD) are secure with +${Math.abs(delta).toFixed(2)}m freeboard (Beazeley Spillway grassed embankment crest unsurveyed).`;

  if (delta >= 0) {
    status = 'OVERTOPPING';
    statusText = `🔴 RELIEF SPILL (SOWY)`;
    narrative = `Sowy stage at Greylake (${h_saltmoor.toFixed(2)}m AOD) has reached the ${Z_crest.toFixed(2)}m AOD Beer Wall 4-bay box culverts relief threshold beneath the raised A372 (>8.00m AOD).`;
  } else if (delta >= -0.15) {
    status = 'NEAR_CREST';
    statusText = `🟡 NEAR CREST (${Math.abs(delta).toFixed(2)}m)`;
    narrative = `Sowy stage at Greylake (${h_saltmoor.toFixed(2)}m AOD) is within ${Math.round(Math.abs(delta) * 100)}cm of the ${Z_crest.toFixed(2)}m AOD Beer Wall box culvert relief threshold.`;
  } else if (isTiltingWeirsActive) {
    narrative = `Sowy Spur & Lang Acre tilting weirs active (≥${ksdConveyanceThreshold.toFixed(2)}m AOD), routing flow into King's Sedgemoor Drain (${Math.abs(delta).toFixed(2)}m below ${Z_crest.toFixed(2)}m relief crest).`;
  }

  return {
    asset_type: 'spillway',
    asset_id: 'beer_wall',
    status,
    statusText,
    isTiltingWeirsActive,
    isChannelAlert,
    clearance_m: Number((-delta).toFixed(2)),
    beazeley_spillway: {
      asset_type: 'spillway',
      asset_id: 'beazeley_spillway',
      status: 'SECURE',
      crest_elevation_mAOD: null,
      survey_tier: 'UNSURVEYED',
      survey_label: '⚠️ Pending EA Asset Survey'
    },
    narrative
  };
}

export function evaluateOathLock(h_up, h_down) {
  const deltaH = Number((h_up - h_down).toFixed(2));
  if (deltaH >= 0.30) {
    return {
      asset_type: 'sluice',
      asset_id: 'oath_lock_sluice',
      status: 'CLOSED',
      statusText: `🔒 PENNING (FORCING SOWY)`,
      deltaH,
      narrative: `Inferred from +${deltaH.toFixed(2)}m head differential across Monk's Leaze / Oath reach: Oath Lock twin radial gates penning River Parrett to build head for Sowy intake.`
    };
  } else if (deltaH >= 0.05) {
    return {
      asset_type: 'sluice',
      asset_id: 'oath_lock_sluice',
      status: 'DIVERTING',
      statusText: `🟢 GRAVITY PASSING`,
      deltaH,
      narrative: `Inferred from +${deltaH.toFixed(2)}m head differential: Oath Lock twin radial gates passing River Parrett flow downstream toward Burrowbridge.`
    };
  } else {
    return {
      asset_type: 'sluice',
      asset_id: 'oath_lock_sluice',
      status: 'THROTTLED',
      statusText: `⏸️ EQUILIBRIUM`,
      deltaH,
      narrative: `Inferred from ${deltaH >= 0 ? '+' : ''}${deltaH.toFixed(2)}m head differential: near-equalized water surface across Oath Lock reach.`
    };
  }
}

export function evaluateDunballEmergencyPumping(h_ksd, isTideLocked, threshold = 2.80) {
  if (isTideLocked && h_ksd >= threshold) {
    return { statusText: `⚡ HIGH-VOLUME PUMP TRIGGER MET (Inferred from KSD Level)` };
  } else if (isTideLocked) {
    return { statusText: `⚪ PUMPS STANDBY (MONITORING KSD)` };
  } else {
    return { statusText: `⚪ PUMPS STANDBY (GRAVITY OK)` };
  }
}

/**
 * Evaluates Huish Episcopi Pumping Station on the River Yeo, including
 * automatic receiving river cut-off interlock (8.20m AOD) and alert threshold (8.48m AOD).
 */
export function evaluateHuishEpiscopi(stage_mAOD, _isSummer = false) {
  const cleanStage = sanitizeStageValue(stage_mAOD);
  if (cleanStage === null) {
    return { code: "OFFLINE", label: "OFFLINE", badgeClass: "badge-offline", narrative: "No telemetry", severity: 1 };
  }

  const t = HYDRO_THRESHOLDS.HUISH_EPISCOPI;
  const riverCutoff = t.RIVER_CUTOFF_MAOD;
  const alertLevel = t.ALERT_MAOD;

  const cutoffClearance = Number((riverCutoff - cleanStage).toFixed(2));

  let pumpStatus = "STANDBY";
  let pumpLabel = "STANDBY (GRAVITY DRAINAGE)";
  if (cleanStage >= riverCutoff) {
    pumpStatus = "CUT_OFF";
    pumpLabel = "PUMPS LOCKED (RIVER FULL - ≥8.20m Cut-off)";
  }

  let code = "SECURE";
  let label = "SECURE (CONVEYING)";
  let badgeClass = "badge-secure";
  let symbol = "✓";
  let severity = 5;
  let narrative = `River Yeo level is ${cleanStage.toFixed(2)}m AOD. ${cutoffClearance > 0 ? `+${cutoffClearance.toFixed(2)}m clearance to 8.20m river cut-off.` : 'Receiving river is bankfull.'}`;

  if (cleanStage >= alertLevel) {
    code = "ALERT";
    label = "ABOVE TYPICAL RANGE";
    badgeClass = "badge-alert";
    symbol = "▲";
    severity = 3;
    narrative = `Above typical range: River Yeo level (${cleanStage.toFixed(2)}m AOD) exceeds typical high (${alertLevel}m AOD).`;
  } else if (cleanStage >= riverCutoff) {
    code = "CUT_OFF";
    label = "RIVER FULL / PUMPS LOCKED";
    badgeClass = "badge-restricted";
    symbol = "🔒";
    severity = 3;
    narrative = `River Yeo stage has reached ${cleanStage.toFixed(2)}m AOD (≥ 8.20m bankfull limit). Huish Episcopi permanent pumps are automatically locked out to prevent levee breach.`;
  }

  return {
    code,
    label,
    badgeClass,
    symbol,
    severity,
    stage_mAOD: cleanStage,
    pumpStatus,
    pumpLabel,
    cutoffClearance: cutoffClearance,
    clearanceText: cutoffClearance >= 0 ? `+${cutoffClearance.toFixed(2)}m to Cut-off` : `${Math.abs(cutoffClearance).toFixed(2)}m above Cut-off`,
    isPumpsCutoff: cleanStage >= riverCutoff,
    narrative
  };
}

/**
 * Evaluates Midelney on the River Isle, including gravity sluice vs headlocked pumping
 * and flood storage area (FSA) overflow status.
 */
export function evaluateMidelney(stage_mAOD, parrettStage_mAOD = null) {
  const cleanStage = sanitizeStageValue(stage_mAOD);
  const cleanParrett = sanitizeStageValue(parrettStage_mAOD);
  if (cleanStage === null) {
    return { code: "OFFLINE", label: "OFFLINE", badgeClass: "badge-offline", narrative: "No telemetry", severity: 1 };
  }

  const t = HYDRO_THRESHOLDS.MIDELNEY;
  const isHeadLocked = cleanParrett !== null && cleanParrett >= cleanStage;
  const isPumping = cleanStage >= t.LEAD_PUMP;
  const isAlert = cleanStage >= t.ALERT_MAOD;

  let code = "SECURE";
  let label = "GRAVITY DISCHARGE";
  let badgeClass = "badge-secure";
  let symbol = "✓";
  let severity = 5;

  if (isAlert) {
    code = "ALERT";
    label = "ABOVE TYPICAL RANGE / FSA OVERFLOW";
    badgeClass = "badge-alert";
    symbol = "▲";
    severity = 3;
  } else if (isHeadLocked) {
    code = "HEAD_LOCKED";
    label = isPumping ? "HEAD-LOCKED (PUMPING)" : "HEAD-LOCKED";
    badgeClass = "badge-restricted";
    symbol = "🕒";
    // Routine penning head-lock during low baseflow (<7.30m AOD) is a normal operational state (severity 5);
    // only escalate to global flood warning (severity 4) when high water backs up (>= 7.30m AOD).
    severity = cleanStage >= 7.30 ? 4 : 5;
  }

  return {
    code,
    label,
    badgeClass,
    symbol,
    severity,
    stage_mAOD: cleanStage,
    isHeadLocked,
    isPumping,
    isAlert,
    clearanceText: (t.ALERT_MAOD - cleanStage).toFixed(2) + 'm to typical high',
    narrative: `River Isle stage is ${cleanStage.toFixed(2)}m AOD. ${isHeadLocked ? 'Parrett head backpressure forces Midelney gravity flaps shut; West Moor pumping required.' : 'Free gravity discharge into River Parrett active.'}`
  };
}


/**
 * Resolves a dotted path (e.g. "moors.curry_moor.spillway") from a catchment config object.
 */
function resolveConfigPath(obj, dottedPath) {
  if (!obj || typeof dottedPath !== "string") return undefined;
  return dottedPath.split(".").reduce((acc, part) => (acc && typeof acc === "object" ? acc[part] : undefined), obj);
}

/**
 * Evaluates a catchment's declarative global status_rollup rules against live measures [RULE-SSOT-01, RULE-PAR-01].
 * Replaces hardcoded Somerset station IDs in /api/status so additional catchments (#87, #88) plug in via JSON.
 *
 * @param {object} measures
 * @param {object|null} catchmentConfig
 * @param {object} [options]
 * @returns {{ isTideLocked: boolean, evaluations: Array<object>, globalStatus: object }}
 */
export function evaluateCatchmentGlobalRollup(measures = {}, catchmentConfig = null, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const nowDate = new Date(nowMs);
  const regime = getSeasonalRegime(nowDate);
  const tidalIntelligence = options.tidalIntelligence || null;
  const rollup = catchmentConfig?.status_rollup;

  let isTideLocked = false;
  if (rollup?.tidal_outfall) {
    const outCfg = rollup.tidal_outfall;
    const tiKey = outCfg.tidal_intelligence_key;
    if (tiKey && tidalIntelligence?.[tiKey]) {
      isTideLocked = tidalIntelligence[tiKey].status === "TIDE_LOCKED";
    } else if (outCfg.sea_station_id && outCfg.inland_station_id) {
      const seaStage = extractStationStage(measures, outCfg.sea_station_id);
      const inlandStage = extractStationStage(measures, outCfg.inland_station_id);
      isTideLocked = seaStage >= inlandStage;
    }
  }

  const evaluations = [];
  const rules = Array.isArray(rollup?.evaluations) ? rollup.evaluations : [];
  for (const rule of rules) {
    if (!rule || typeof rule !== "object") continue;
    if (rule.type === "spillway") {
      const riverStage = extractStationStage(measures, rule.river_station_id);
      const moorStage = extractStationStage(measures, rule.moor_station_id);
      let crestM = rule.fallback_crest_mAOD;
      if (rule.asset_crest_id && ASSET_DEFINITIONS[rule.asset_crest_id]?.crown_elevation_mAOD != null) {
        crestM = ASSET_DEFINITIONS[rule.asset_crest_id].crown_elevation_mAOD;
      } else if (rule.crest_source) {
        const crestCfg = resolveConfigPath(catchmentConfig, rule.crest_source);
        if (crestCfg) {
          crestM = getActiveCrestHeight(crestCfg, nowDate, rule.fallback_crest_mAOD);
        }
      }
      evaluations.push({
        ...evaluateSpillway(riverStage, moorStage, crestM),
        name: rule.name
      });
    } else if (rule.type === "confluence_gateways") {
      const yeoStage = extractStationStage(measures, rule.yeo_station_id);
      const isleStage = extractStationStage(measures, rule.isle_station_id);
      const parrettStage = extractStationStage(measures, rule.parrett_station_id);
      const huishEval = evaluateHuishEpiscopi(yeoStage, regime.isSummer);
      const midelneyEval = evaluateMidelney(isleStage, parrettStage);
      evaluations.push({
        name: rule.name,
        severity: Math.min(huishEval.severity, midelneyEval.severity)
      });
    } else if (rule.type === "gauge_alert") {
      const reg = STATION_REGISTRY[rule.station_id];
      const displayName = rule.name || reg?.name || rule.station_id;
      const isRel = Boolean(rule.is_relative_datum || reg?.is_relative_datum || reg?.datum_offset_mAOD === null);
      const hasExplicitStationEntry = Boolean(
        measures && typeof measures === "object" && (
          (reg?.measure_id && Object.prototype.hasOwnProperty.call(measures, reg.measure_id)) ||
          (Array.isArray(reg?.alt_measure_ids) && reg.alt_measure_ids.some(k => Object.prototype.hasOwnProperty.call(measures, k))) ||
          Object.prototype.hasOwnProperty.call(measures, rule.station_id)
        )
      );
      const stage = isRel
        ? extractStationLocalStage(measures, rule.station_id, { allowNull: hasExplicitStationEntry })
        : extractStationStage(measures, rule.station_id, { allowNull: hasExplicitStationEntry });

      let isOffline = hasExplicitStationEntry && stage === null;
      if (!isOffline && hasExplicitStationEntry) {
        const readings = getStationReadingsFromMeasures(measures, rule.station_id);
        const firstItem = Array.isArray(readings) && readings.length > 0 ? readings[0] : null;
        const hasTimestamp = Boolean(typeof firstItem === "object" && firstItem !== null && (firstItem.dateTime || firstItem.date));
        if (hasTimestamp) {
          const freshness = evaluateStationFreshness(readings, { stationId: rule.station_id, nowMs });
          if (freshness.isOffline || freshness.isStale) {
            isOffline = true;
          }
        }
      }

      if (isOffline) {
        evaluations.push({
          name: displayName,
          status: 'OFFLINE',
          isOffline: true,
          severity: 4
        });
      } else {
        const alertM = isRel
          ? (rule.alert_level_local_m ?? reg?.alert_level_local_m)
          : (rule.alert_level_mAOD ?? reg?.alert_level_mAOD);
        const isAlert = typeof alertM === "number" && Number.isFinite(stage) && stage >= alertM;
        evaluations.push({
          name: displayName,
          status: isAlert ? 'ALERT' : 'NORMAL',
          severity: isAlert ? 3 : 5
        });
      }
    }
  }

  const hasTidalOutfall = rollup ? (rollup.tidal_outfall !== null && rollup.has_tidal_outfall !== false) : true;
  const nominalBanner = rollup?.nominal_banner
    || (rollup?.nominal_label ? `SYSTEM SECURE — ${rollup.nominal_label}` : undefined);
  const normalScopeLabel = rollup?.normal_scope_label;
  const globalStatus = aggregateGlobalStatus(evaluations, isTideLocked, options.eaWarningsSummary || null, {
    hasTidalOutfall,
    nominalBanner,
    normalScopeLabel
  });
  return { isTideLocked, evaluations, globalStatus };
}
