/**
 * Hydraulic & Hydrological Physics Engine
 * Implements Stage & Structural Clearance Evaluation, Differential Head Gate Inference,
 * and EA Seasonal Penning Regime Rules.
 */

export { escapeHTML, escapeAttr, formatHeadDelta } from './modules/dom_utils.js';
import { STAGE_PLAUSIBILITY_MIN_M, STAGE_PLAUSIBILITY_MAX_M } from './contracts/ea_telemetry_schema.js';
export { STAGE_PLAUSIBILITY_MIN_M, STAGE_PLAUSIBILITY_MAX_M };

export function getSeasonalRegime(date = new Date()) {
  const month = date.getMonth(); // 0-indexed: 0 = Jan, 3 = Apr, 9 = Oct, 11 = Dec
  const day = date.getDate();

  let isSummer = false;
  if (month > 3 && month < 9) {
    // May, June, July, August, September
    isSummer = true;
  } else if (month === 3 && day >= 15) {
    // April 15 – April 30
    isSummer = true;
  } else if (month === 9 && day <= 15) {
    // October 1 – October 15
    isSummer = true;
  }

  return {
    isSummer,
    name: isSummer ? "Summer Penning Regime" : "Winter Flood Regime",
    icon: isSummer ? "☀️" : "❄️",
    label: isSummer ? "☀️ SUMMER PENNING REGIME (Apr 15 - Oct 15)" : "❄️ WINTER FLOOD REGIME (Oct 16 - Apr 14)"
  };
}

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

export function aggregateGlobalStatus(moorEvaluations, isTideLocked = false, eaWarningsSummary = null) {
  const evals = Array.isArray(moorEvaluations) ? moorEvaluations : [];
  const severe = evals.filter(m => m.severity <= 2);
  const offline = evals.filter(m => m.isOffline || m.status === 'OFFLINE');
  const warnings = evals.filter(m => !m.isOffline && m.status !== 'OFFLINE' && (m.severity === 3 || m.severity === 4));
  const secure = evals.filter(m => !m.isOffline && m.status !== 'OFFLINE' && m.severity === 5);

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
      ? `ACTION REQUIRED: MOORS NORMAL · ${eaPhrase}`
      : `MOORS NORMAL · ${eaPhrase}`;
  } else {
    bannerText = `SYSTEM SECURE — ALL MOORS NORMAL`;
  }

  if (isTideLocked) {
    bannerText += " | Dunball sea gates shut by high tide (normal)";
  } else {
    bannerText += " | GRAVITY DISCHARGE ACTIVE";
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
 * Canonical survey-date crest history by station/asset ID ([RULE-THRESH-01]).
 * Mirrors `crest_history` in `src/js/config/hydro_config.json` so isomorphic callers
 * (`getActiveCrestHeight(stationId, timestampIso)`) work identically in Node and browser.
 */
export const SPILLWAY_CREST_HISTORY = Object.freeze({
  '52118': Object.freeze([
    Object.freeze({ valid_from: '1970-01-01T00:00:00Z', valid_to: '2021-09-30T23:59:59Z', crest_mAOD: 7.45, notes: 'Pre-SRA Upgrade Baseline' }),
    Object.freeze({ valid_from: '2021-10-01T00:00:00Z', valid_to: null, crest_mAOD: 7.45, notes: 'EA Survey Baseline (Post-Phase 1 Works)' })
  ]),
  '52158': Object.freeze([
    Object.freeze({ valid_from: '1970-01-01T00:00:00Z', valid_to: '2014-04-30T23:59:59Z', crest_mAOD: 7.70, notes: 'Pre-2014 Flood Wall Profile' }),
    Object.freeze({ valid_from: '2014-05-01T00:00:00Z', valid_to: null, crest_mAOD: 7.80, notes: 'Post-2014 EA Raising & Parrett Levee Strengthening' })
  ]),
  '52157': Object.freeze([
    Object.freeze({ valid_from: '1970-01-01T00:00:00Z', valid_to: '2022-08-31T23:59:59Z', crest_mAOD: 7.30, notes: 'Pre-SRA Capacity Scheme' }),
    Object.freeze({ valid_from: '2022-09-01T00:00:00Z', valid_to: null, crest_mAOD: 7.30, notes: 'SRA / EA Greylake Relief Channel Upgrade' })
  ]),
  athelney_spillway: Object.freeze([
    Object.freeze({ valid_from: '1970-01-01T00:00:00Z', valid_to: null, crest_mAOD: 7.35, notes: 'Standard Hydraulic Profile' })
  ])
});

/**
 * Resolves the effective spillway crest height (mAOD) for a given date/timestamp.
 * Accepts either a spillway config object (containing `crest_history`) or a canonical
 * station/asset ID string (`'52118'`, `'52158'`, `'52157'`, `'athelney_spillway'`, etc.).
 * Falls back to `baseline_crest_mAOD`, registry `crest_elevation_mAOD`, or `fallbackCrest`.
 */
export function getActiveCrestHeight(spillwayConfigOrId, timestamp = new Date(), fallbackCrest = 7.45) {
  if (!spillwayConfigOrId) return fallbackCrest;

  let spillwayConfig = spillwayConfigOrId;
  let resolvedFallback = fallbackCrest;
  if (typeof spillwayConfigOrId === 'string') {
    const key = spillwayConfigOrId.trim();
    const assetAlias = {
      hookbridge: '52118',
      baltmoor_wall: '52158',
      beer_wall: '52157'
    };
    const canonicalKey = assetAlias[key] || key;
    const history = SPILLWAY_CREST_HISTORY[canonicalKey] || SPILLWAY_CREST_HISTORY[key] || null;
    const reg = STATION_REGISTRY[canonicalKey] || STATION_REGISTRY[key] || null;
    const assetDef = ASSET_DEFINITIONS?.[key] || null;
    resolvedFallback = reg?.crest_elevation_mAOD ?? assetDef?.crest_elevation_mAOD ?? fallbackCrest;
    if (!history) {
      return resolvedFallback;
    }
    spillwayConfig = {
      baseline_crest_mAOD: resolvedFallback,
      crest_history: history
    };
  }

  const timeMs = new Date(timestamp).getTime();
  if (isNaN(timeMs)) return spillwayConfig.baseline_crest_mAOD || resolvedFallback;

  if (Array.isArray(spillwayConfig.crest_history) && spillwayConfig.crest_history.length > 0) {
    const match = spillwayConfig.crest_history.find(entry => {
      const fromMs = new Date(entry.valid_from).getTime();
      if (isNaN(fromMs)) return false;

      let toMs = Infinity;
      if (entry.valid_to) {
        const parsedTo = new Date(entry.valid_to).getTime();
        toMs = isNaN(parsedTo) ? Infinity : parsedTo;
      }

      return timeMs >= fromMs && timeMs <= toMs;
    });

    if (match && typeof match.crest_mAOD === 'number' && !isNaN(match.crest_mAOD)) {
      return match.crest_mAOD;
    }
  }

  return spillwayConfig.baseline_crest_mAOD || resolvedFallback;
}

/**
 * Detects the active catchment ID from a location object, URL string, or pathname.
 * Precedence:
 * 1. Query parameter ?catchment=<id>
 * 2. URL path /<id> (e.g. /somerset or /fens)
 * 3. Default fallback: 'somerset'
 */
export function getActiveCatchmentId(inputLocation) {
  let searchStr = '';
  let pathStr = '';

  if (typeof inputLocation === 'string') {
    try {
      const parsed = new URL(inputLocation, 'http://localhost');
      searchStr = parsed.search;
      pathStr = parsed.pathname;
    } catch {
      pathStr = inputLocation;
    }
  } else if (inputLocation && typeof inputLocation === 'object') {
    searchStr = inputLocation.search || '';
    pathStr = inputLocation.pathname || '';
  } else if (typeof window !== 'undefined' && window.location) {
    searchStr = window.location.search;
    pathStr = window.location.pathname;
  }

  if (searchStr) {
    const params = new URLSearchParams(searchStr);
    const paramCatchment = params.get('catchment');
    if (paramCatchment && paramCatchment.trim()) {
      return paramCatchment.trim().toLowerCase();
    }
  }

  if (pathStr) {
    const segments = pathStr.split('/').filter(Boolean);
    if (segments.length > 0) {
      const first = segments[0].toLowerCase();
      const nonCatchments = ['api', 'css', 'js', 'index.html', 'methodology.html'];
      if (!nonCatchments.includes(first) && !first.endsWith('.html')) {
        return first;
      }
    }
  }

  return 'somerset';
}

/**
 * Canonical sub-catchment enum for Milestone 13 (#85 / #100).
 * Used by ASSET_DEFINITIONS, telemetry_events, causal_changelog_events, and PATCH_PROFILES.
 */
export const CANONICAL_CATCHMENT_IDS = Object.freeze([
  'tone',
  'parrett',
  'yeo_isle',
  'sowy_ksd',
  'estuary'
]);

/**
 * Dynamically loads catchment configuration by ID via API endpoint with file fallback.
 */
export async function loadCatchmentConfig(catchmentId = 'somerset', fetchFn = globalThis.fetch) {
  const activeId = catchmentId || 'somerset';

  if (!fetchFn) return null;

  try {
    const res = await fetchFn(`/api/catchments/${activeId}`);
    if (res && res.ok) {
      return await res.json();
    }
  } catch (err) {
    // API endpoint unavailable, try direct static config file
  }

  try {
    const res = await fetchFn(`/js/config/catchments/${activeId}.json`);
    if (res && res.ok) {
      return await res.json();
    }
  } catch (err) {
    // Direct file unavailable
  }

  try {
    const res = await fetchFn('/js/config/hydro_config.json');
    if (res && res.ok) {
      return await res.json();
    }
  } catch (err) {
    // Fallback unavailable
  }

  return null;
}

/**
 * 4-Tier Provenance Classification Taxonomy
 * Strictly separates surveyed physical geometry, official agency plans,
 * EA statistical envelopes, and platform-derived heuristics.
 */
export const PROVENANCE_TIERS = {
  TIER_1_SURVEYED: { tier: 1, code: 'SURVEYED', label: 'Surveyed', icon: '📐', description: 'Fixed physical civil geometry from official EA/SRA asset surveys' },
  TIER_2_AGENCY_PLAN: { tier: 2, code: 'AGENCY_PLAN', label: 'Agency Plan', icon: '📋', description: 'Statutory EA / Somerset Council Trigger Point Plan threshold' },
  TIER_3_EA_TYPICAL: { tier: 3, code: 'EA_TYPICAL', label: 'EA Typical', icon: '📊', description: 'Calibrated from official EA stageScale.typicalRangeHigh historical envelope' },
  TIER_4_DERIVED: { tier: 4, code: 'DERIVED', label: 'Derived', icon: '⚙️', description: 'Platform-derived operational heuristic or safety buffer' }
};

/**
 * Canonical 29-Station Hydrological Network Registry
 * Authoritative single source of truth for all network assets, geodetic datums,
 * structural taxonomy classes, alert thresholds, and calm baseflow fallbacks.
 */
export const STATION_REGISTRY = {
  '52108': {
    id: '52108',
    name: 'Greenham (Upper Tone)',
    river: 'River Tone',
    catchment: 'tone',
    node_type: 'gauge',
    measure_id: '52108-level-stage-i-15_min-mASD',
    alt_measure_ids: ['52108-level-stage-i-15_min-m'],
    datum_offset_mAOD: 75.69,
    baseline_invert_mAOD: 75.72,
    alert_level_mAOD: 76.99,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 76.14,
    downstream_node_id: '52109',
    has_sparkline: true,
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+75.69m ODN)' },
      invert: { tier: 1, label: 'Surveyed Bed Invert', authority: 'EA Tone Channel Bed Survey' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh (1.30m stage)' }
    }
  },
  '52109': {
    id: '52109',
    name: 'Bishops Hull (Mid Tone)',
    river: 'River Tone',
    catchment: 'tone',
    node_type: 'gauge',
    measure_id: '52109-level-stage-i-15_min-mASD',
    alt_measure_ids: ['52109-level-stage-i-15_min-m'],
    datum_offset_mAOD: 16.58,
    baseline_invert_mAOD: 16.60,
    alert_level_mAOD: 17.48,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 16.93,
    downstream_node_id: '52111',
    has_sparkline: true,
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+16.58m ODN)' },
      invert: { tier: 1, label: 'Surveyed Bed Invert', authority: 'EA Tone Channel Bed Survey' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh (0.90m stage)' }
    }
  },
  '52111': {
    id: '52111',
    name: 'Taunton Market',
    river: 'River Tone',
    catchment: 'tone',
    node_type: 'gauge',
    measure_id: '52111-level-stage-i-15_min-mASD',
    alt_measure_ids: ['52111-level-stage-i-15_min-m'],
    datum_offset_mAOD: 12.47,
    baseline_invert_mAOD: 12.67,
    alert_level_mAOD: 14.24,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 13.12,
    downstream_node_id: '52162',
    has_sparkline: true,
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+12.47m ODN)' },
      invert: { tier: 1, label: 'Surveyed Bed Invert', authority: 'EA Tone Channel Bed Survey' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh (1.77m stage)' }
    }
  },
  '52162': {
    id: '52162',
    name: 'Bathpool Outfall',
    river: 'River Tone',
    catchment: 'tone',
    node_type: 'gauge',
    measure_id: '52162-level-stage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: 7.50,
    ground_elevation_mAOD: 7.50,
    alert_level_mAOD: 9.50,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 7.54,
    downstream_node_id: '52118',
    has_sparkline: true,
    provenance: {
      datum: { tier: 1, label: 'Direct mAOD Sensor', authority: 'EA Telemetry Stream (0.00m offset)' },
      invert: { tier: 1, label: 'Surveyed Bed Invert', authority: 'EA Channel Bed Survey' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA Typical High Flood Stage' }
    }
  },
  '52118': {
    id: '52118',
    name: 'Hookbridge Spillway / Currymoor PS',
    river: 'River Tone',
    catchment: 'tone',
    node_type: 'spillway',
    measure_id: '52118-level-stage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: 3.30,
    alert_level_mAOD: 7.15,
    crest_elevation_mAOD: 7.45,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 4.50,
    downstream_node_id: '52158',
    diverts_to_node_id: '52127',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3073',
    provenance: {
      crest: { tier: 1, label: 'Surveyed Concrete Crest', authority: 'EA Asset Survey / SRA 2014 Benchmark (7.45m ODN)' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh' },
      invert: { tier: 1, label: 'Surveyed Bed Invert', authority: 'EA Tone Channel Bed Invert' },
      near_crest: { tier: 4, label: 'Platform 15cm Buffer', authority: 'Platform Heuristic (15cm Pre-Warning)' }
    }
  },
  '52127': {
    id: '52127',
    name: 'Curry Moor Basin',
    river: 'Curry Moor Basin',
    catchment: 'tone',
    node_type: 'polder_basin',
    measure_id: '52127-level-stage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: 2.10,
    ground_elevation_mAOD: 2.10,
    alert_level_mAOD: 6.50,
    crest_elevation_mAOD: 7.45,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 4.47,
    downstream_node_id: 'currymoor_ps',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3064',
    provenance: {
      crest: { tier: 1, label: 'Hookbridge Inflow Crest', authority: 'EA Surveyed Broad-Crested Weir (7.45m ODN)' },
      alert: { tier: 3, label: 'EA Typical High Stage', authority: 'EA stageScale High Envelope' },
      ground: { tier: 1, label: 'Surveyed Basin Floor', authority: 'EA Moor Topography Survey (2.10m ODN)' },
      operational: { tier: 2, label: 'EA Trigger Point Plan', authority: 'EA Somerset Levels Trigger Point Plan (Currymoor PS 5.80m/6.10m)' }
    }
  },
  '52116': {
    id: '52116',
    name: 'Chiselborough (Upper Parrett)',
    river: 'River Parrett',
    catchment: 'parrett',
    node_type: 'gauge',
    measure_id: '52116-level-stage-i-15_min-m',
    alt_measure_ids: ['52116-level-stage-i-15_min-mASD'],
    datum_offset_mAOD: 20.70,
    baseline_invert_mAOD: 20.70,
    alert_level_mAOD: 22.50,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 20.75,
    downstream_node_id: '52119',
    has_sparkline: true,
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+20.70m ODN)' },
      invert: { tier: 1, label: 'Surveyed Bed Invert', authority: 'EA Parrett Channel Bed Survey' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh (1.80m stage)' }
    }
  },
  '52119': {
    id: '52119',
    name: 'Gaw Bridge (Mid Parrett)',
    river: 'River Parrett',
    catchment: 'parrett',
    node_type: 'gauge',
    measure_id: '52119-level-stage-i-15_min-mASD',
    alt_measure_ids: ['52119-level-stage-i-15_min-m'],
    datum_offset_mAOD: 10.00,
    baseline_invert_mAOD: 10.16,
    alert_level_mAOD: 12.80,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 10.42,
    downstream_node_id: '52233',
    has_sparkline: true,
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+10.00m ODN)' },
      invert: { tier: 1, label: 'Surveyed Bed Invert', authority: 'EA Parrett Channel Bed Survey' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh (2.80m stage)' }
    }
  },
  '52120': {
    id: '52120',
    name: 'Huish Episcopi PS (River Yeo)',
    river: 'River Yeo',
    catchment: 'tributaries',
    node_type: 'gauge',
    measure_id: '52120-level-stage-i-15_min-mASD',
    alt_measure_ids: ['52120-level-stage-i-15_min-m'],
    datum_offset_mAOD: 5.000,
    baseline_invert_mAOD: 5.80,
    alert_level_mAOD: 8.48,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 6.68,
    downstream_node_id: '52233',
    upstream_tributaries: ['52121', '52130', '52117', '52113', '52112'],
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3071',
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+5.00m ODN)' },
      invert: { tier: 1, label: 'Surveyed Bed Invert', authority: 'EA River Yeo Bed Survey' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh (3.48m stage)' },
      operational: { tier: 2, label: 'EA Operating Rules', authority: 'EA Huish Episcopi PS Receiving River Cut-off Interlock at 8.20m AOD' }
    }
  },
  '52153': {
    id: '52153',
    name: 'Midelney (River Isle)',
    river: 'River Isle',
    catchment: 'tributaries',
    node_type: 'gauge',
    measure_id: '52153-level-stage-i-15_min-mASD',
    alt_measure_ids: ['52153-level-stage-i-15_min-m'],
    datum_offset_mAOD: 5.185,
    baseline_invert_mAOD: 5.50,
    alert_level_mAOD: 8.20,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 6.63,
    downstream_node_id: '52233',
    upstream_tributaries: ['52115', '52114'],
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3380',
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+5.185m ODN)' },
      invert: { tier: 1, label: 'Surveyed Bed Invert', authority: 'EA River Isle Bed Survey' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh (3.01m stage)' },
      operational: { tier: 2, label: 'FSA Operating Strategy', authority: 'West Moor FSA Duty Pumping (6.70m) & Reverse Headlock (8.20m)' }
    }
  },
  '52233': {
    id: '52233',
    name: "Monk's Leaze Clyse (Upstream)",
    river: 'River Parrett',
    catchment: 'parrett',
    node_type: 'clyse_gate',
    measure_id: '52233-level-stage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: 4.20,
    sill_elevation_mAOD: 4.20,
    headwall_elevation_mAOD: 6.70,
    diversion_trigger_mAOD: 7.20,
    alert_level_mAOD: 7.90,
    crest_elevation_mAOD: undefined,
    fallback_stage_mAOD: 6.73,
    downstream_node_id: '52125',
    diverts_to_node_id: '52234',
    has_sparkline: true,
    ea_link: 'https://environment.data.gov.uk/flood-monitoring/id/stations/52233.html',
    provenance: {
      sill: { tier: 1, label: 'Surveyed Clyse Sill', authority: 'EA Surveyed Intake Sill of Sowy Relief Channel (4.20m ODN; Headwall 6.70m ODN)' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh' },
      operational: { tier: 2, label: 'EA Operating Protocol', authority: 'EA Sowy Protocol: Clyse diversion trigger 7.20m AOD; Allermoor Spillway assumed to spill at about the same Parrett stage as Beasley\'s Spillway (7.50m AOD proxy; Allermoor\'s own crest level is not published), curtailing upstream tributary pumping (Huish Episcopi, Midelney & Long Load)' }
    }
  },
  '52158': {
    id: '52158',
    name: 'Baltmoor Wall (Burrowbridge Confluence)',
    river: 'Saltmoor Main Drain',
    catchment: 'parrett',
    node_type: 'spillway',
    measure_id: '52158-level-stage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: 3.50,
    typical_range_low_mAOD: 3.55,
    typical_range_high_mAOD: 3.97,
    quiet_water_min_mAOD: 3.30,
    quiet_water_max_mAOD: 4.30,
    alert_level_mAOD: 7.50,
    crest_elevation_mAOD: 7.80,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 3.78,
    downstream_node_id: '52124',
    diverts_to_node_id: '52159',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3400',
    provenance: {
      crest: { tier: 1, label: 'Surveyed Levee Defence', authority: 'EA Surveyed Armoured Clay Embankment (7.80m ODN)' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale typical envelope' },
      invert: { tier: 1, label: 'Surveyed Bed Invert', authority: 'EA Parrett Channel Invert at Burrowbridge' },
      near_crest: { tier: 4, label: 'Platform 15cm Buffer', authority: 'Platform Heuristic (15cm Pre-Warning)' }
    }
  },
  '52159': {
    id: '52159',
    name: 'Northmoor Basin',
    river: 'Northmoor Basin',
    catchment: 'parrett',
    node_type: 'polder_basin',
    measure_id: '52159-level-stage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: 1.80,
    ground_elevation_mAOD: 1.80,
    alert_level_mAOD: 3.80,
    crest_elevation_mAOD: 7.80,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 3.17,
    downstream_node_id: 'saltmoor_ps',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3415',
    provenance: {
      crest: { tier: 1, label: 'Baltmoor Levee Defence', authority: 'EA Surveyed Armoured Clay Embankment (7.80m ODN)' },
      alert: { tier: 3, label: 'EA High Storage Threshold', authority: 'EA High Storage Warning' },
      ground: { tier: 1, label: 'Surveyed Basin Floor', authority: 'EA Moor Topography Survey (1.80m ODN)' },
      operational: { tier: 2, label: 'EA Trigger Point Plan', authority: 'EA Somerset Levels Trigger Point Plan (Northmoor/Saltmoor PS 4.80m/5.20m)' }
    }
  },
  '52124': {
    id: '52124',
    name: 'West Quay Bridgwater',
    river: 'River Parrett',
    catchment: 'parrett',
    node_type: 'gauge',
    measure_id: '52124-level-tidal_level-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: 0.50,
    alert_level_mAOD: 6.10,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 3.10,
    downstream_node_id: '52163',
    has_sparkline: true,
    provenance: {
      datum: { tier: 1, label: 'Direct mAOD Sensor', authority: 'EA Telemetry Stream (0.00m offset)' },
      invert: { tier: 1, label: 'Estuarine Bed Invert', authority: 'EA Tidal Parrett Bed Survey' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh (High Tide Alert)' }
    }
  },
  '52163': {
    id: '52163',
    name: 'Dunball Tidal Outfall',
    river: 'Parrett Estuary',
    catchment: 'parrett',
    node_type: 'tidal_outfall',
    measure_id: '52163-level-tidal_level-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: -1.50,
    alert_level_mAOD: 6.50,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 0.84,
    downstream_node_id: 'sea_outfall',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/9129',
    provenance: {
      datum: { tier: 1, label: 'Direct mAOD Sensor', authority: 'EA Telemetry Stream (0.00m offset)' },
      invert: { tier: 1, label: 'Outfall Apron Invert', authority: 'EA Surveyed Sea Outfall Invert (-1.50m ODN)' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA Storm Surge Alert Level' },
      operational: { tier: 4, label: 'Hydrostatic Balance', authority: 'Platform Differential Head Check (Sea vs Inland KSD)' }
    }
  },
  '52234': {
    id: '52234',
    name: "Monk's Leaze Clyse (Downstream Sowy)",
    river: 'Sowy Relief Channel',
    catchment: 'sowy_ksd',
    node_type: 'gauge',
    measure_id: '52234-level-downstage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: 4.20,
    typical_range_low_mAOD: 6.01,
    typical_range_high_mAOD: 7.41,
    expected_quiet_ponding_min_mAOD: 5.50,
    expected_quiet_ponding_max_mAOD: 7.41,
    expected_quiet_ponding_max_hours: 72,
    alert_level_mAOD: 7.60,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 6.72,
    downstream_node_id: '52157',
    has_sparkline: true,
    ea_link: 'https://environment.data.gov.uk/flood-monitoring/id/stations/52234.html',
    provenance: {
      datum: { tier: 1, label: 'Direct mAOD Sensor', authority: 'EA Telemetry Stream (0.00m offset)' },
      invert: { tier: 1, label: 'Channel Bed Invert', authority: 'EA Sowy Tailwater Survey' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh' }
    }
  },
  '52157': {
    id: '52157',
    name: 'Beerwall Upstream (Greylake)',
    river: 'Sowy Relief Channel',
    catchment: 'sowy_ksd',
    node_type: 'spillway',
    measure_id: '52157-level-stage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: 2.30,
    alert_level_mAOD: 4.20,
    ksd_conveyance_mAOD: 6.00,
    crest_elevation_mAOD: 7.30,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 3.92,
    downstream_node_id: 'E9531',
    has_sparkline: true,
    provenance: {
      crest: { tier: 1, label: 'Surveyed Culvert Crest', authority: 'EA/SRA Surveyed Concrete Weir Crest at Beer Wall Box Culverts (7.30m ODN)' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale typical envelope (4.20m in-channel alert)' },
      invert: { tier: 1, label: 'Channel Bed Invert', authority: 'EA Sowy Channel Bed Survey' },
      operational: { tier: 2, label: 'SRA Sowy/KSD Scheme', authority: 'Sowy Spur & Lang Acre tilting weirs active ≥6.00m AOD; 4-bay A372 box culverts relief threshold at 7.30m AOD (Beazeley Spillway grassed embankment crest unsurveyed — ⚠️ Pending EA Asset Survey)' }
    }
  },
  'E9531': {
    id: 'E9531',
    name: "Bradney (King's Sedgemoor Drain)",
    river: "King's Sedgemoor Drain",
    catchment: 'sowy_ksd',
    node_type: 'gauge',
    measure_id: 'E9531-level-stage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: 1.00,
    alert_level_mAOD: 3.50,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 3.20,
    downstream_node_id: 'E9094',
    has_sparkline: true,
    ea_link: 'https://environment.data.gov.uk/flood-monitoring/id/stations/E9531.html',
    provenance: {
      datum: { tier: 1, label: 'Direct mAOD Sensor', authority: 'EA Telemetry Stream (0.00m offset)' },
      invert: { tier: 1, label: 'Drain Bed Invert', authority: 'EA KSD Bed Survey' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh' }
    }
  },
  'E9094': {
    id: 'E9094',
    name: 'Dunball Inland KSD Outfall',
    river: "King's Sedgemoor Drain",
    catchment: 'sowy_ksd',
    node_type: 'gauge',
    measure_id: 'E9094-level-stage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: 0.50,
    alert_level_mAOD: 3.50,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 2.62,
    downstream_node_id: '52163',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/9499',
    provenance: {
      datum: { tier: 1, label: 'Direct mAOD Sensor', authority: 'EA Telemetry Stream (0.00m offset)' },
      invert: { tier: 1, label: 'Inland Apron Invert', authority: 'EA KSD Outfall Apron Survey' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh' }
    }
  },
  '52152': {
    id: '52152',
    name: 'Huish Episcopi PS (Longload Main Drain)',
    river: 'Longload Main Drain',
    catchment: 'tributaries',
    node_type: 'gauge',
    measure_id: '52152-level-stage-i-15_min-mASD',
    datum_offset_mAOD: 5.000,
    baseline_invert_mAOD: 5.81,
    typical_low_mAOD: 5.94,
    alert_level_mAOD: 6.90,
    max_on_record_mAOD: 8.88,
    fallback_stage_mAOD: 6.28,
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3379',
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Flood Monitoring stageScale.datum / datumOffset (+5.00m ODN)' },
      alert: { tier: 2, label: 'Statutory Trigger Plan', authority: 'GOV.UK Station 3379 alertThreshold (6.90m AOD) & EA Warning 112WAFYPM (Langport–Muchelney 7.30m AOD)' }
    }
  },
  '52155': {
    id: '52155',
    name: 'West Sedgemoor PS (Drain Sump)',
    river: 'West Sedgemoor Drain',
    catchment: 'parrett',
    node_type: 'gauge',
    measure_id: '52155-level-sump_level-i-15_min-mAOD',
    datum_offset_mAOD: 0.000,
    baseline_invert_mAOD: 3.60,
    typical_low_mAOD: 4.06,
    alert_level_mAOD: 5.17,
    max_on_record_mAOD: 6.675,
    fallback_stage_mAOD: 4.64,
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3066',
    provenance: {
      datum: { tier: 1, label: 'Direct mAOD Sensor', authority: 'EA Flood Monitoring Direct Ordnance Datum Measure (station 52155)' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh / GOV.UK Station 3066 (5.17m AOD; low-lying land flooding possible)' }
    }
  },
  '52121': {
    id: '52121',
    name: 'Sherborne Lake (River Yeo)',
    river: 'River Yeo',
    catchment: 'tributaries',
    node_type: 'gauge',
    measure_id: '52121-level-stage-i-15_min-mASD',
    datum_offset_mAOD: 59.20,
    baseline_invert_mAOD: 59.20,
    typical_low_mAOD: 59.22,
    alert_level_mAOD: 59.50,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 59.31,
    downstream_node_id: '52117',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3070',
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+59.20m ODN)' },
      invert: { tier: 1, label: 'Surveyed Stage Zero', authority: 'EA stageScale.minOnRecord (0.00m stage / 59.20m ODN)' },
      alert: { tier: 2, label: 'Statutory Trigger Plan', authority: 'GOV.UK Station 3070 alertThreshold (0.30m stage / 59.50m AOD)' }
    }
  },
  '52117': {
    id: '52117',
    name: 'Pen Mill (Yeovil, River Yeo)',
    river: 'River Yeo',
    catchment: 'tributaries',
    node_type: 'gauge',
    measure_id: '52117-level-stage-i-15_min-mASD',
    datum_offset_mAOD: null,
    is_relative_datum: true,
    stage_unit: 'mASD',
    baseline_invert_mAOD: null,
    alert_level_mAOD: null,
    alert_level_local_m: 3.10,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: null,
    fallback_stage_local_m: 0.27,
    downstream_node_id: '52112',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3074',
    provenance: {
      datum: { tier: 3, label: 'Local Zero Only (Unsurveyed)', authority: 'EA stageScale.datum = 0 (relative mASD only; mAOD Newlyn datum unpublished)' },
      alert: { tier: 2, label: 'EA Local Alert Threshold', authority: 'GOV.UK Station 3074 alertThreshold / typHigh (3.10 mASD local stage)' }
    }
  },
  '52112': {
    id: '52112',
    name: 'Ilchester (River Yeo)',
    river: 'River Yeo',
    catchment: 'tributaries',
    node_type: 'gauge',
    measure_id: '52112-level-stage-i-15_min-mASD',
    datum_offset_mAOD: 9.30,
    baseline_invert_mAOD: 9.30,
    typical_low_mAOD: 9.36,
    alert_level_mAOD: 12.30,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 9.57,
    downstream_node_id: '52120',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3079',
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+9.30m ODN)' },
      invert: { tier: 1, label: 'Surveyed Stage Zero', authority: 'EA stageScale.minOnRecord (0.00m stage / 9.30m ODN)' },
      alert: { tier: 2, label: 'Statutory Trigger Plan', authority: 'GOV.UK Station 3079 alertThreshold (3.00m stage / 12.30m AOD)' }
    }
  },
  '52113': {
    id: '52113',
    name: 'Weston Bampfylde (River Cam)',
    river: 'River Cam',
    catchment: 'tributaries',
    node_type: 'gauge',
    measure_id: '52113-level-stage-i-15_min-m',
    datum_offset_mAOD: null,
    is_relative_datum: true,
    stage_unit: 'm',
    baseline_invert_mAOD: null,
    alert_level_mAOD: null,
    alert_level_local_m: 0.60,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: null,
    fallback_stage_local_m: 0.08,
    downstream_node_id: '52112',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3078',
    provenance: {
      datum: { tier: 3, label: 'Local Zero Only (Unsurveyed)', authority: 'EA stageScale.datum = 0 (relative m via -m measure only; mAOD Newlyn datum unpublished)' },
      alert: { tier: 2, label: 'EA Local Alert Threshold', authority: 'GOV.UK Station 3078 alertThreshold / typHigh (0.60 m local stage)' }
    }
  },
  '52130': {
    id: '52130',
    name: 'Chetnole (River Wriggle)',
    river: 'River Wriggle',
    catchment: 'tributaries',
    node_type: 'gauge',
    measure_id: '52130-level-stage-i-15_min-mASD',
    datum_offset_mAOD: 62.95,
    baseline_invert_mAOD: 62.95,
    typical_low_mAOD: 62.99,
    alert_level_mAOD: 64.05,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 63.13,
    downstream_node_id: '52117',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3063',
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+62.95m ODN)' },
      invert: { tier: 1, label: 'Surveyed Stage Zero', authority: 'EA stageScale.minOnRecord (0.00m stage / 62.95m ODN)' },
      alert: { tier: 2, label: 'Statutory Trigger Plan', authority: 'GOV.UK Station 3063 alertThreshold / typHigh (1.10m stage / 64.05m AOD)' }
    }
  },
  '52115': {
    id: '52115',
    name: 'Donyatt (River Isle)',
    river: 'River Isle',
    catchment: 'tributaries',
    node_type: 'gauge',
    measure_id: '52115-level-stage-i-15_min-mASD',
    datum_offset_mAOD: 35.00,
    baseline_invert_mAOD: 35.00,
    typical_low_mAOD: 35.12,
    alert_level_mAOD: 36.40,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 35.33,
    downstream_node_id: '52114',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3076',
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+35.00m ODN)' },
      invert: { tier: 1, label: 'Surveyed Stage Zero', authority: 'EA stageScale.minOnRecord (0.00m stage / 35.00m ODN)' },
      alert: { tier: 2, label: 'Statutory Trigger Plan', authority: 'GOV.UK Station 3076 alertThreshold (1.40m stage / 36.40m AOD)' }
    }
  },
  '52114': {
    id: '52114',
    name: 'Ashford Mill (River Isle)',
    river: 'River Isle',
    catchment: 'tributaries',
    node_type: 'gauge',
    measure_id: '52114-level-stage-i-15_min-mASD',
    datum_offset_mAOD: 14.73,
    baseline_invert_mAOD: 14.76,
    typical_low_mAOD: 14.81,
    alert_level_mAOD: 16.23,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 14.93,
    downstream_node_id: '52153',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3077',
    provenance: {
      datum: { tier: 1, label: 'Surveyed Datum', authority: 'EA Geodetic Benchmark (+14.73m ODN)' },
      invert: { tier: 1, label: 'Surveyed Stage Zero', authority: 'EA stageScale.minOnRecord (0.03m stage / 14.76m ODN)' },
      alert: { tier: 2, label: 'Statutory Trigger Plan', authority: 'GOV.UK Station 3077 alertThreshold (1.50m stage / 16.23m AOD)' }
    }
  },
  '52125': {
    id: '52125',
    name: 'West Sedgemoor PS (River Parrett)',
    river: 'River Parrett',
    catchment: 'parrett',
    node_type: 'gauge',
    measure_id: '52125-level-stage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    baseline_invert_mAOD: null,
    typical_low_mAOD: 4.55,
    alert_level_mAOD: 7.61,
    crest_elevation_mAOD: undefined,
    sill_elevation_mAOD: undefined,
    fallback_stage_mAOD: 5.85,
    downstream_node_id: '52158',
    has_sparkline: true,
    govuk_link: 'https://check-for-flooding.service.gov.uk/station/3397',
    provenance: {
      datum: { tier: 1, label: 'Direct mAOD Sensor', authority: 'EA Telemetry Stream (0.00m offset, station 52125)' },
      alert: { tier: 3, label: 'EA Statistical Envelope', authority: 'EA stageScale.typicalRangeHigh / GOV.UK Station 3397 pc5 (7.61m AOD)' }
    }
  }
};

/**
 * Verified EA Flood Monitoring `stageScale.maxOnRecord` peaks & timestamps (Issue #112, OGL v3.0).
 * Converted to mAOD using surveyed `datum_offset_mAOD`, or kept as `max_on_record_local_m` for
 * relative-datum stations (`52113`, `52117`). Stations without published EA `stageScale` (`52233`, `52234`)
 * remain `null` ([RULE-THRESH-01]).
 */
export const STATION_MAX_ON_RECORD = Object.freeze({
  '52108': Object.freeze({ mAOD: 77.885, local_m: 2.195, dateTime: '2000-12-07T20:00:00Z' }),
  '52109': Object.freeze({ mAOD: 19.172, local_m: 2.592, dateTime: '2000-10-30T08:59:00Z' }),
  '52111': Object.freeze({ mAOD: 14.306, local_m: 1.836, dateTime: '2012-11-21T14:15:00Z' }),
  '52112': Object.freeze({ mAOD: 13.291, local_m: 3.991, dateTime: '2000-10-30T19:15:00Z' }),
  '52113': Object.freeze({ mAOD: null, local_m: 2.860, dateTime: '2023-05-09T18:45:00Z' }),
  '52114': Object.freeze({ mAOD: 16.932, local_m: 2.202, dateTime: '2008-12-13T09:30:00Z' }),
  '52115': Object.freeze({ mAOD: 37.632, local_m: 2.632, dateTime: '2000-12-31T23:00:00Z' }),
  '52116': Object.freeze({ mAOD: 23.625, local_m: 2.925, dateTime: '1979-05-30T14:30:00Z' }),
  '52117': Object.freeze({ mAOD: null, local_m: 4.565, dateTime: '1979-12-28T05:00:00Z' }),
  '52118': Object.freeze({ mAOD: 8.099, local_m: 8.099, dateTime: '2008-03-10T09:45:00Z' }),
  '52119': Object.freeze({ mAOD: 13.843, local_m: 3.843, dateTime: '1999-09-13T11:15:00Z' }),
  '52120': Object.freeze({ mAOD: 9.920, local_m: 4.920, dateTime: '2008-10-21T16:00:00Z' }),
  '52121': Object.freeze({ mAOD: 59.588, local_m: 0.388, dateTime: '2012-07-08T02:30:00Z' }),
  '52124': Object.freeze({ mAOD: 8.085, local_m: 8.085, dateTime: '2014-01-03T08:00:00Z' }),
  '52125': Object.freeze({ mAOD: 7.947, local_m: 7.947, dateTime: '2024-10-19T20:30:00Z' }),
  '52127': Object.freeze({ mAOD: 8.049, local_m: 8.049, dateTime: '2014-02-06T01:00:00Z' }),
  '52130': Object.freeze({ mAOD: 65.292, local_m: 2.342, dateTime: '2012-07-07T10:15:00Z' }),
  '52152': Object.freeze({ mAOD: 8.876, local_m: 3.876, dateTime: '2014-01-07T08:00:00Z' }),
  '52153': Object.freeze({ mAOD: 9.115, local_m: 3.930, dateTime: '2001-01-01T11:30:00Z' }),
  '52155': Object.freeze({ mAOD: 6.675, local_m: 6.675, dateTime: '2014-02-15T00:30:00Z' }),
  '52157': Object.freeze({ mAOD: 5.065, local_m: 5.065, dateTime: '2014-01-07T07:00:00Z' }),
  '52158': Object.freeze({ mAOD: 6.103, local_m: 6.103, dateTime: '2014-02-16T06:50:00Z' }),
  '52159': Object.freeze({ mAOD: 5.889, local_m: 5.889, dateTime: '2009-08-14T11:15:00Z' }),
  '52162': Object.freeze({ mAOD: 11.028, local_m: 11.028, dateTime: '2023-12-04T22:15:00Z' }),
  '52163': Object.freeze({ mAOD: 7.094, local_m: 7.094, dateTime: '2019-02-21T00:00:00Z' }),
  '52233': null,
  '52234': null,
  'E9531': Object.freeze({ mAOD: 4.438, local_m: 4.438, dateTime: '2014-01-09T00:00:00Z' }),
  'E9094': Object.freeze({ mAOD: 4.071, local_m: 4.071, dateTime: '2012-11-29T06:15:00Z' })
});

// Attach verified max_on_record_* fields onto STATION_REGISTRY entries [RULE-SSOT-01, Issue #112]
for (const [stId, regEntry] of Object.entries(STATION_REGISTRY)) {
  const rec = STATION_MAX_ON_RECORD[stId] || null;
  regEntry.max_on_record_mAOD = rec ? rec.mAOD : null;
  regEntry.max_on_record_local_m = rec ? rec.local_m : null;
  regEntry.max_on_record_at = rec ? rec.dateTime : null;
}

/**
 * Ingest-only upstream/reach reference gauges (not rendered as separate Overview cards or Topology SVG nodes).
 * Used for cross-gauge sensor integrity bracketing (#128) and detail drawer cross-checks (#129).
 */
export const REFERENCE_GAUGES = Object.freeze({
  '52230': Object.freeze({
    id: '52230',
    name: 'Langport Great Bow',
    river: 'River Parrett',
    measure_id: '52230-level-stage-i-15_min-mAOD',
    datum_offset_mAOD: 0.00,
    reference_for_station: '52233',
    distance_upstream_km: 1.0,
    ea_link: 'https://environment.data.gov.uk/flood-monitoring/id/stations/52230.html'
  })
});

const STEP_RESET_EXCLUDED_STATIONS = new Set([
  '52124', '52163', '52106', 'E72439', 'E73039', // tidal
  '52155', // West Sedgemoor pump sump
  '52234'  // Monk's Leaze downstream gate apron (legitimate gate-lift jumps)
]);

const STEP_RESET_NEIGHBOURS = Object.freeze({
  '52233': ['52230', '52125', '52120'],
  '52125': ['52233', '52158'],
  '52120': ['52230', '52233', '52153'],
  '52153': ['52120', '52233'],
  '52119': ['52116', '52230'],
  '52118': ['52162', '52127'],
  '52162': ['52111', '52118'],
  '52108': ['52109'],
  '52109': ['52108', '52111'],
  '52114': ['52115', '52153'],
  '52115': ['52114'],
  '52112': ['52120']
});

/**
 * Evaluates cross-gauge hydraulic slope drift (`SENSOR_SLOPE_ANOMALY`) and abrupt
 * recalibration/servicing step discontinuities (`SENSOR_STEP_RESET`) without altering
 * raw EA telemetry ([RULE-PROV-01], Issue #128).
 *
 * @param {object} measures - Map of measure_id -> readings array (newest-first)
 * @param {object} [options]
 * @param {number} [options.nowMs=Date.now()]
 * @param {object} [options.registry=STATION_REGISTRY]
 * @returns {{ anomalies: Record<string, object>, upstream_references: Record<string, object> }}
 */
export function evaluateSensorIntegrity(measures = {}, options = {}) {
  const safeMeasures = (measures && typeof measures === 'object') ? measures : {};
  const registry = options.registry || STATION_REGISTRY;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const anomalies = {};
  const upstream_references = {};

  const getCalibratedSeries = (stationId) => {
    const reg = registry[stationId] || REFERENCE_GAUGES[stationId];
    if (!reg || reg.datum_offset_mAOD === null) return [];
    const rawArr = safeMeasures[reg.measure_id]
      || (Array.isArray(reg.alt_measure_ids) ? reg.alt_measure_ids.map(k => safeMeasures[k]).find(Array.isArray) : null)
      || safeMeasures[stationId]
      || [];
    if (!Array.isArray(rawArr)) return [];
    const offset = Number(reg.datum_offset_mAOD) || 0;
    const out = [];
    for (const item of rawArr) {
      if (!item || typeof item !== 'object') continue;
      const val = sanitizeStageValue(item.value);
      const dtStr = item.dateTime || item.date;
      const ms = dtStr ? Date.parse(dtStr) : NaN;
      if (val === null || !Number.isFinite(ms)) continue;
      out.push({ ms, dateTime: new Date(ms).toISOString(), mAOD: Number((val + offset).toFixed(3)) });
    }
    out.sort((a, b) => b.ms - a.ms); // newest first
    return out;
  };

  const toTimeMap = (series) => {
    const m = new Map();
    for (const pt of series) {
      if (!m.has(pt.ms)) m.set(pt.ms, pt.mAOD);
    }
    return m;
  };

  // Extract 52230 (Langport Great Bow) upstream reference snapshot
  const s30 = getCalibratedSeries('52230');
  const s33 = getCalibratedSeries('52233');
  const s25 = getCalibratedSeries('52125');
  const s20 = getCalibratedSeries('52120');
  const s53 = getCalibratedSeries('52153');

  if (s30.length > 0) {
    const latest30 = s30[0];
    const latest33 = s33.length > 0 ? s33[0] : null;
    const ageHours = Number((Math.max(0, nowMs - latest30.ms) / 3600000).toFixed(2));
    const isFresh = ageHours <= 6;
    const diffVs33 = (latest33 && Math.abs(latest33.ms - latest30.ms) <= 30 * 60 * 1000)
      ? Number((latest33.mAOD - latest30.mAOD).toFixed(3))
      : null;
    upstream_references['52230'] = {
      station_id: '52230',
      name: REFERENCE_GAUGES['52230'].name,
      river: REFERENCE_GAUGES['52230'].river,
      reference_for_station: '52233',
      distance_upstream_km: 1.0,
      stage_mAOD: latest30.mAOD,
      date_time: latest30.dateTime,
      age_hours: ageHours,
      is_fresh: isFresh,
      diff_52233_minus_52230_m: diffVs33
    };
  }

  // 1. Cross-Gauge Hydraulic Slope Anomaly for 52233 (Monk's Leaze Upstream)
  if (s33.length >= 2) {
    const map30 = toTimeMap(s30);
    const map20 = toTimeMap(s20);
    const map53 = toTimeMap(s53);
    const map25 = toTimeMap(s25);

    // Primary tight bracket: 52233 vs 52230 (1 km upstream on main Parrett; threshold > +0.20m sustained >= 2)
    let consec30 = 0;
    let latestDiff30 = null;
    let latest30Val = null;
    for (const pt of s33.slice(0, 6)) {
      const v30 = map30.get(pt.ms);
      if (v30 === undefined) continue;
      const diff = Number((pt.mAOD - v30).toFixed(3));
      if (latestDiff30 === null) { latestDiff30 = diff; latest30Val = v30; }
      if (diff > 0.20) {
        consec30++;
      } else {
        break;
      }
    }

    if (consec30 >= 2 && latestDiff30 !== null) {
      anomalies['52233'] = {
        station_id: '52233',
        type: 'SENSOR_SLOPE_ANOMALY',
        severity: 'advisory',
        pill_text: '⚠️ GAUGE READING MAY BE OFF',
        headline: "Monk's Leaze gauge may be reading high",
        message: `This gauge reads ${s33[0].mAOD.toFixed(2)} m — ${latestDiff30.toFixed(2)} m higher than the river at Langport Great Bow (${latest30Val.toFixed(2)} m) 1 km upstream, which shouldn't happen. Trend forecasts are paused.`,
        observed_mAOD: s33[0].mAOD,
        reference_station_id: '52230',
        reference_station_name: 'Langport Great Bow',
        reference_mAOD: latest30Val,
        discrepancy_m: latestDiff30,
        consecutive_readings: consec30,
        detected_at: s33[0].dateTime
      };
    } else if (s30.length === 0) {
      // Secondary fallback when 52230 is unavailable: 52233 vs max(52120, 52153) > +0.25m OR 52233 - 52125 > 1.00m
      let consecTrib = 0;
      let latestDiffTrib = null;
      let latestTribVal = null;
      let refTribId = '52120';
      for (const pt of s33.slice(0, 6)) {
        const v20 = map20.get(pt.ms);
        const v53 = map53.get(pt.ms);
        if (v20 === undefined && v53 === undefined) continue;
        const upMax = (v20 !== undefined && v53 !== undefined) ? Math.max(v20, v53) : (v20 ?? v53);
        const diff = Number((pt.mAOD - upMax).toFixed(3));
        if (latestDiffTrib === null) {
          latestDiffTrib = diff;
          latestTribVal = upMax;
          refTribId = (v20 !== undefined && (v53 === undefined || v20 >= v53)) ? '52120' : '52153';
        }
        if (diff > 0.25) consecTrib++;
        else break;
      }

      if (consecTrib >= 2 && latestDiffTrib !== null) {
        const refName = refTribId === '52120' ? 'Huish Episcopi (River Yeo)' : 'Midelney (River Isle)';
        anomalies['52233'] = {
          station_id: '52233',
          type: 'SENSOR_SLOPE_ANOMALY',
          severity: 'advisory',
          pill_text: '⚠️ GAUGE READING MAY BE OFF',
          headline: "Monk's Leaze gauge may be reading high",
          message: `This gauge reads ${s33[0].mAOD.toFixed(2)} m — ${latestDiffTrib.toFixed(2)} m higher than upstream ${refName} (${latestTribVal.toFixed(2)} m), which shouldn't happen. Trend forecasts are paused.`,
          observed_mAOD: s33[0].mAOD,
          reference_station_id: refTribId,
          reference_station_name: refName,
          reference_mAOD: latestTribVal,
          discrepancy_m: latestDiffTrib,
          consecutive_readings: consecTrib,
          detected_at: s33[0].dateTime
        };
      } else {
        let consecDown = 0;
        let latestDiffDown = null;
        let latest25Val = null;
        for (const pt of s33.slice(0, 6)) {
          const v25 = map25.get(pt.ms);
          if (v25 === undefined) continue;
          const diff = Number((pt.mAOD - v25).toFixed(3));
          if (latestDiffDown === null) { latestDiffDown = diff; latest25Val = v25; }
          if (diff > 1.00) consecDown++;
          else break;
        }
        if (consecDown >= 2 && latestDiffDown !== null) {
          anomalies['52233'] = {
            station_id: '52233',
            type: 'SENSOR_SLOPE_ANOMALY',
            severity: 'advisory',
            pill_text: '⚠️ GAUGE READING MAY BE OFF',
            headline: "Monk's Leaze gauge may be reading high",
            message: `This gauge reads ${s33[0].mAOD.toFixed(2)} m — ${latestDiffDown.toFixed(2)} m above West Sedgemoor (${latest25Val.toFixed(2)} m) ~2 km downstream. Trend forecasts are paused.`,
            observed_mAOD: s33[0].mAOD,
            reference_station_id: '52125',
            reference_station_name: 'West Sedgemoor PS (River Parrett)',
            reference_mAOD: latest25Val,
            discrepancy_m: latestDiffDown,
            consecutive_readings: consecDown,
            detected_at: s33[0].dateTime
          };
        }
      }
    }
  }

  // 2. Abrupt Step / Likely Maintenance Recalibration Discontinuity (SENSOR_STEP_RESET)
  // Checks exact 15-min steps |Δ15m| >= 0.40m within last 6h while available neighbours moved < 0.05m
  const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
  for (const stationId of Object.keys(registry)) {
    if (STEP_RESET_EXCLUDED_STATIONS.has(stationId) || anomalies[stationId]) continue;
    const series = getCalibratedSeries(stationId);
    if (series.length < 2) continue;
    const refTimeMs = series[0].ms;
    const cutoffMs = Math.max(nowMs - SIX_HOURS_MS, refTimeMs - SIX_HOURS_MS);

    const neighbourIds = STEP_RESET_NEIGHBOURS[stationId] || [];
    const neighbourMaps = neighbourIds.map(nid => toTimeMap(getCalibratedSeries(nid)));

    for (let i = 0; i < series.length - 1; i++) {
      const cur = series[i];
      const prev = series[i + 1];
      if (cur.ms < cutoffMs) break;
      if (cur.ms - prev.ms !== 15 * 60 * 1000) continue; // exact 15-min step only
      const delta = Number((cur.mAOD - prev.mAOD).toFixed(3));
      if (Math.abs(delta) < 0.40) continue;

      // Confirm at least one neighbour (if available at both timestamps) did NOT move >= 0.05m
      let neighbourConfirmedSteady = neighbourMaps.length === 0;
      let anyNeighbourMatched = false;
      for (const nMap of neighbourMaps) {
        const nCur = nMap.get(cur.ms);
        const nPrev = nMap.get(prev.ms);
        if (nCur !== undefined && nPrev !== undefined) {
          anyNeighbourMatched = true;
          if (Math.abs(nCur - nPrev) < 0.05) {
            neighbourConfirmedSteady = true;
          } else {
            neighbourConfirmedSteady = false;
            break;
          }
        }
      }
      if (!anyNeighbourMatched) neighbourConfirmedSteady = true;

      if (neighbourConfirmedSteady) {
        const stName = registry[stationId]?.name || stationId;
        const jumpAbs = Math.abs(delta).toFixed(2);
        anomalies[stationId] = {
          station_id: stationId,
          type: 'SENSOR_STEP_RESET',
          severity: 'advisory',
          pill_text: '⚠️ GAUGE READING MAY BE OFF',
          headline: 'SUDDEN GAUGE JUMP (LIKELY MAINTENANCE)',
          message: `${stName} jumped ${jumpAbs} m in 15 mins while nearby gauges barely moved — likely EA gauge servicing. Trend forecasts are paused.`,
          observed_mAOD: cur.mAOD,
          step_delta_m: delta,
          detected_at: cur.dateTime
        };
        break;
      }
    }
  }

  return { anomalies, upstream_references };
}

/**
 * Resolves the structured threshold provenance record for a given station and threshold type.
 * @param {string} stationId - EA station ID
 * @param {string} thresholdKey - 'crest' | 'alert' | 'datum' | 'invert' | 'ground' | 'operational' | 'near_crest'
 * @returns {object|null} Structured provenance descriptor or null
 */
export function getThresholdProvenance(stationId, thresholdKey = 'alert') {
  const station = STATION_REGISTRY[stationId];
  if (!station || !station.provenance) return null;
  return station.provenance[thresholdKey] || null;
}

/**
 * Extracts and calculates water elevation in mAOD for a given station.
 * Applies surveyed datum offsets, plausibility sanitization, and fallback values.
 * Returns null for relative-datum stations where datum_offset_mAOD is null [RULE-THRESH-01].
 */
export function extractStationStage(measures, stationId, options = {}) {
  const allowNull = Boolean(options?.allowNull);
  const station = STATION_REGISTRY[stationId];
  if (!station || station.datum_offset_mAOD === null) {
    return null;
  }

  if (measures && typeof measures === 'object') {
    let measureEntry = measures[station.measure_id];
    
    if (!measureEntry && Array.isArray(station.alt_measure_ids)) {
      for (const altId of station.alt_measure_ids) {
        if (measures[altId]) {
          measureEntry = measures[altId];
          break;
        }
      }
    }

    if (measureEntry !== undefined && measureEntry !== null) {
      let rawVal = null;
      if (typeof measureEntry === 'number' && Number.isFinite(measureEntry)) {
        rawVal = measureEntry;
      } else if (Array.isArray(measureEntry) && measureEntry.length > 0) {
        const item = measureEntry[0];
        if (typeof item === 'number' && Number.isFinite(item)) {
          rawVal = item;
        } else if (item && typeof item.value === 'number' && Number.isFinite(item.value)) {
          rawVal = item.value;
        }
      } else if (typeof measureEntry.value === 'number' && Number.isFinite(measureEntry.value)) {
        rawVal = measureEntry.value;
      }

      if (rawVal !== null) {
        const stageAOD = Number((rawVal + (station.datum_offset_mAOD || 0)).toFixed(2));
        const sanitized = sanitizeStageValue(stageAOD);
        if (sanitized !== null) {
          return sanitized;
        }
      }
    }
  }

  return allowNull ? null : station.fallback_stage_mAOD;
}

/**
 * Extracts raw local stage (mASD / m) for uncalibrated relative-datum stations
 * where datum_offset_mAOD is null [RULE-THRESH-01].
 */
export function extractStationLocalStage(measures, stationId, options = {}) {
  const allowNull = Boolean(options?.allowNull);
  const station = STATION_REGISTRY[stationId];
  if (!station) {
    return null;
  }
  if (measures && typeof measures === 'object') {
    let measureEntry = measures[station.measure_id];
    if (!measureEntry && Array.isArray(station.alt_measure_ids)) {
      for (const altId of station.alt_measure_ids) {
        if (measures[altId]) {
          measureEntry = measures[altId];
          break;
        }
      }
    }
    if (measureEntry !== undefined && measureEntry !== null) {
      let rawVal = null;
      if (typeof measureEntry === 'number' && Number.isFinite(measureEntry)) {
        rawVal = measureEntry;
      } else if (Array.isArray(measureEntry) && measureEntry.length > 0) {
        const item = measureEntry[0];
        if (typeof item === 'number' && Number.isFinite(item)) {
          rawVal = item;
        } else if (item && typeof item.value === 'number' && Number.isFinite(item.value)) {
          rawVal = item.value;
        }
      } else if (typeof measureEntry.value === 'number' && Number.isFinite(measureEntry.value)) {
        rawVal = measureEntry.value;
      }
      if (rawVal !== null) {
        const clean = sanitizeStageValue(Number(rawVal.toFixed(2)));
        if (clean !== null) {
          return clean;
        }
      }
    }
  }
  return allowNull ? null : (station.fallback_stage_local_m ?? null);
}

/**
 * Safely extracts the latest stage reading or returns the surveyed fallback baseline.
 * Guards against empty arrays, null, undefined, non-finite values, and malformed items.
 *
 * @param {Array|object|null|undefined} readings - Telemetry reading(s)
 * @param {number} fallbackValue - Surveyed fallback baseline in mAOD or mASD
 * @returns {number}
 */
export function getValidStageOrFallback(readings, fallbackValue) {
  if (Array.isArray(readings) && readings.length > 0) {
    const item = readings[0];
    const val = (typeof item === 'object' && item !== null) ? item.value : item;
    const clean = sanitizeStageValue(val);
    if (clean !== null) {
      return clean;
    }
  } else if (readings && typeof readings === 'object') {
    const clean = sanitizeStageValue(readings.value);
    if (clean !== null) {
      return clean;
    }
  }
  return fallbackValue;
}

export const DEFAULT_MIN_FLATLINE_READINGS = 48; // 12h @ 15-min intervals (inland river/moor gauges)
export const TIDAL_MIN_FLATLINE_READINGS = 12;   // 3h @ 15-min intervals (macro-tidal gauges; 0 false positives across 369d archive where max normal low-tide sill run is 7 readings / 1.75h)

/**
 * Determines whether a station ID or EA measure ID corresponds to a macro-tidal gauge
 * (e.g., Hinkley Point 52106, Dunball Sea 52163, Bridgwater Tidal 52124).
 *
 * @param {string|null|undefined} stationOrMeasureId
 * @returns {boolean}
 */
export function isTidalStationOrMeasure(stationOrMeasureId) {
  if (typeof stationOrMeasureId !== 'string') return false;
  const trimmed = stationOrMeasureId.trim();
  if (!trimmed) return false;
  if (trimmed.includes('-tidal_level-')) return true;
  if (trimmed === '52106') return true; // Hinkley Point coastal tide gauge (ingest-only)
  if (trimmed === 'E72439') return true; // Ilfracombe coastal tide gauge (ingest-only)
  const regEntry = (typeof STATION_REGISTRY === 'object' && STATION_REGISTRY !== null)
    ? STATION_REGISTRY[trimmed]
    : null;
  if (regEntry) {
    if (regEntry.node_type === 'tidal_outfall') return true;
    if (typeof regEntry.measure_id === 'string' && regEntry.measure_id.includes('-tidal_level-')) return true;
  }
  return false;
}

export const DEFAULT_STATION_STALE_HOURS = 3.0;
export const DEFAULT_TIDAL_STALE_HOURS = 2.0;
export const DEFAULT_TELEMETRY_OPS_STALE_MINUTES = 240;

/**
 * Evaluates the freshness of station telemetry readings against latency and flatline thresholds.
 * Detects both latency staleness (>3h inland / >2h macro-tidal age) and zero-variance frozen sensor failure
 * (>=12h static for inland gauges, >=3h static for macro-tidal gauges).
 * Prevents "zombie gauges" from silently presenting stale readings as fresh/nominal.
 *
 * @param {Array|null|undefined} readings - Array of reading items sorted descending by time (latest first)
 * @param {object} [options]
 * @param {number} [options.maxAgeHours] - Age in hours after which data is classified as STALE (defaults to 3.0h inland / 2.0h tidal)
 * @param {number} [options.nowMs=Date.now()] - Current epoch timestamp
 * @param {string} [options.fallbackLabel='Fallback Baseline'] - Label when no readings are available
 * @param {boolean} [options.isTidal] - Explicitly enable macro-tidal flatline & latency threshold (2h stale / 3h flatline)
 * @param {string} [options.stationId] - Optional station ID to auto-detect tidal threshold from STATION_REGISTRY
 * @param {string} [options.measureId] - Optional EA measure ID to auto-detect tidal threshold
 * @param {number} [options.minFlatlineReadings] - Minimum consecutive latest readings to evaluate flatline (default 48 inland / 12 tidal)
 * @param {number} [options.flatlineThresholdM=0.001] - Max variance span to qualify as zero-variance flatline (<1mm)
 * @returns {object} { isFresh: boolean, isStale: boolean, isOffline: boolean, isFlatlined: boolean, flatlineHours: number|null, ageHours: number|null, ageMinutes: number|null, latestTimestamp: string|null, badgeText: string|null, badgeClass: string }
 */
export function evaluateStationFreshness(readings, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const fallbackLabel = options.fallbackLabel || 'Fallback Baseline';
  const latestMetaId = (Array.isArray(readings) && readings.length > 0 && typeof readings[0] === 'object' && readings[0] !== null)
    ? (readings[0].measure_id || readings[0].measure || null)
    : null;
  const isTidal = options.isTidal === true
    || (options.isTidal !== false && (
      isTidalStationOrMeasure(options.stationId)
      || isTidalStationOrMeasure(options.measureId)
      || isTidalStationOrMeasure(latestMetaId)
    ));
  const maxAgeHours = options.maxAgeHours ?? (isTidal ? DEFAULT_TIDAL_STALE_HOURS : DEFAULT_STATION_STALE_HOURS);
  const minFlatlineReadings = options.minFlatlineReadings
    ?? (isTidal ? TIDAL_MIN_FLATLINE_READINGS : DEFAULT_MIN_FLATLINE_READINGS);
  const flatlineThresholdM = options.flatlineThresholdM ?? 0.001;

  if (!readings || !Array.isArray(readings) || readings.length === 0) {
    return {
      isFresh: false,
      isStale: true,
      isOffline: true,
      isFlatlined: false,
      flatlineHours: null,
      ageHours: null,
      ageMinutes: null,
      latestTimestamp: null,
      badgeText: `⚠️ SENSOR OFFLINE (${fallbackLabel})`,
      badgeClass: 'badge-offline'
    };
  }

  const latest = readings[0];
  const dateStr = (typeof latest === 'object' && latest !== null) ? (latest.dateTime || latest.date) : null;
  const rawVal = (typeof latest === 'object' && latest !== null) ? latest.value : latest;

  if (!dateStr || rawVal === null || rawVal === undefined || !Number.isFinite(Number(rawVal))) {
    return {
      isFresh: false,
      isStale: true,
      isOffline: true,
      isFlatlined: false,
      flatlineHours: null,
      ageHours: null,
      ageMinutes: null,
      latestTimestamp: null,
      badgeText: `⚠️ SENSOR OFFLINE (${fallbackLabel})`,
      badgeClass: 'badge-offline'
    };
  }

  const readingMs = new Date(dateStr).getTime();
  if (isNaN(readingMs)) {
    return {
      isFresh: false,
      isStale: true,
      isOffline: true,
      isFlatlined: false,
      flatlineHours: null,
      ageHours: null,
      ageMinutes: null,
      latestTimestamp: null,
      badgeText: `⚠️ SENSOR OFFLINE (${fallbackLabel})`,
      badgeClass: 'badge-offline'
    };
  }

  const ageMs = Math.max(0, nowMs - readingMs);
  const ageMinutes = Math.floor(ageMs / 60000);
  const ageHours = Number((ageMs / (1000 * 60 * 60)).toFixed(1));

  // Extract all valid numeric readings for variance analysis
  const validValues = [];
  for (const r of readings) {
    const v = (typeof r === 'object' && r !== null) ? r.value : r;
    if (v !== null && v !== undefined && Number.isFinite(Number(v))) {
      validValues.push(Number(v));
    }
  }

  // Zero-Variance Sensor Flatline Detection (evaluated over latest consecutive run)
  if (validValues.length >= minFlatlineReadings) {
    let minVal = validValues[0];
    let maxVal = validValues[0];
    let flatlineRunCount = 1;
    for (let i = 1; i < validValues.length; i++) {
      const v = validValues[i];
      const nextMin = v < minVal ? v : minVal;
      const nextMax = v > maxVal ? v : maxVal;
      if ((nextMax - nextMin) < flatlineThresholdM) {
        minVal = nextMin;
        maxVal = nextMax;
        flatlineRunCount++;
      } else {
        break;
      }
    }

    if (flatlineRunCount >= minFlatlineReadings) {
      const countHours = Number((flatlineRunCount * 0.25).toFixed(1));
      let spanHours = 0;
      const tailReading = readings[flatlineRunCount - 1];
      const tailDateStr = tailReading && (tailReading.dateTime || tailReading.date_time || tailReading.timestamp);
      if (tailDateStr) {
        const tailMs = new Date(tailDateStr).getTime();
        if (Number.isFinite(tailMs) && readingMs >= tailMs) {
          spanHours = Number(((readingMs - tailMs) / (1000 * 60 * 60)).toFixed(1));
        }
      }
      const extendedHours = Number.isFinite(Number(options.extendedFlatlineHours)) && Number(options.extendedFlatlineHours) > 0
        ? Number(options.extendedFlatlineHours)
        : 0;
      const observedFlatlineHours = Math.max(countHours, spanHours, extendedHours);

      const is24h = flatlineRunCount >= 96;
      const is12h = flatlineRunCount >= 48;
      let flatlineHours;
      let flatlineLabel;
      if (observedFlatlineHours > 24) {
        flatlineHours = observedFlatlineHours >= 48
          ? Math.round(observedFlatlineHours)
          : Number(observedFlatlineHours.toFixed(1));
        flatlineLabel = observedFlatlineHours >= 72
          ? `${Math.floor(observedFlatlineHours / 24)}d+`
          : `${Math.floor(observedFlatlineHours)}h+`;
      } else {
        flatlineHours = is24h
          ? 24
          : (is12h ? 12 : countHours);
        flatlineLabel = is24h
          ? '24h+'
          : (is12h ? '12h+' : `${Number.isInteger(flatlineHours) ? flatlineHours : flatlineHours.toFixed(1)}h+`);
      }

      const resolvedStationId = options.stationId
        ? String(options.stationId)
        : (latestMetaId ? String(latestMetaId).split('-')[0] : null);
      const stationMeta = resolvedStationId ? STATION_REGISTRY?.[resolvedStationId] : null;
      const latestVal = validValues[0];
      const isAgeFresh = ageHours <= maxAgeHours;

      // Penned drainage gauges (e.g. 52158 Saltmoor Main Drain) normally sit within a tight
      // quiet-water band when telemetry is actively updating every 15 minutes. Do not mark
      // fresh in-range penned water as a broken flood sensor; still catch mid-flood freezes
      // or genuinely stale feeds.
      if (
        isAgeFresh &&
        stationMeta?.quiet_water_max_mAOD != null &&
        latestVal <= stationMeta.quiet_water_max_mAOD &&
        latestVal >= (stationMeta.quiet_water_min_mAOD ?? -Infinity)
      ) {
        return {
          isFresh: true,
          isStale: false,
          isOffline: false,
          isFlatlined: false,
          isSteadyQuietWater: true,
          isExpectedQuietPonding: false,
          steadyHours: flatlineHours,
          flatlineHours: null,
          ageHours,
          ageMinutes,
          latestTimestamp: dateStr,
          badgeText: null,
          badgeClass: 'badge-fresh'
        };
      }

      // Ponded downstream stilling wells (e.g. 52234 Sowy intake while clyse is shut)
      // still pause differential-head & rate inferences [RULE-PROV-01], but flag
      // `isExpectedQuietPonding` only for short-term ponding (<= 72h). Multi-day freezes
      // (> 72h, e.g. 115d stuck gauge) must never assert "gate closed" [Issue #126].
      const maxExpectedPondingHours = stationMeta?.expected_quiet_ponding_max_hours ?? 72;
      const isExpectedQuietPonding = Boolean(
        isAgeFresh &&
        stationMeta?.expected_quiet_ponding_max_mAOD != null &&
        latestVal <= stationMeta.expected_quiet_ponding_max_mAOD &&
        latestVal >= (stationMeta.expected_quiet_ponding_min_mAOD ?? -Infinity) &&
        observedFlatlineHours <= maxExpectedPondingHours
      );

      return {
        isFresh: false,
        isStale: true,
        isOffline: false,
        isFlatlined: true,
        isSteadyQuietWater: false,
        isExpectedQuietPonding,
        flatlineHours,
        ageHours,
        ageMinutes,
        latestTimestamp: dateStr,
        badgeText: isExpectedQuietPonding
          ? `💧 STATIC PONDED WATER (${flatlineLabel} — gate closed)`
          : `⚠️ SENSOR FLATLINED (Static reading for ${flatlineLabel})`,
        badgeClass: 'badge-flatlined'
      };
    }
  }

  if (ageHours > maxAgeHours) {
    return {
      isFresh: false,
      isStale: true,
      isOffline: false,
      isFlatlined: false,
      flatlineHours: null,
      ageHours,
      ageMinutes,
      latestTimestamp: dateStr,
      badgeText: `⚠️ SENSOR OFFLINE (Showing ${ageHours.toFixed(1)}h old reading)`,
      badgeClass: 'badge-stale'
    };
  }

  return {
    isFresh: true,
    isStale: false,
    isOffline: false,
    isFlatlined: false,
    flatlineHours: null,
    ageHours,
    ageMinutes,
    latestTimestamp: dateStr,
    badgeText: null,
    badgeClass: 'badge-fresh'
  };
}

/**
 * Surveyed relative gauge vertical datum transformations (+mAOD)
 */
export const GAUGE_DATUMS = {
  '52108': 75.69,
  '52109': 16.58,
  '52111': 12.47,
  '52112': 9.30,
  '52114': 14.73,
  '52115': 35.00,
  '52116': 20.70,
  '52119': 10.00,
  '52120': 5.000,
  '52121': 59.20,
  '52130': 62.95,
  '52152': 5.000,
  '52153': 5.185
};

/**
 * Channel bed invert and moor basin ground elevations (+mAOD)
 */
export const STATION_BASELINES = {
  '52162': 7.50,
  '52118': 3.30,
  '52127': 2.10,
  '52158': 3.50,
  '52159': 1.80,
  '52233': 4.20,
  '52234': 4.20,
  // Nov–Dec 2026 27d observed low used as UI progress-bar floor while baseline_invert_mAOD remains null (excludes 2001 0.0m sentinel)
  '52125': 4.72,
  '52157': 2.30,
  'E9531': 1.00,
  'E9094': 0.50,
  '52124': 0.50,
  '52163': -1.50,
  '52120': 5.80,
  '52153': 5.50
};

/**
 * Single Authoritative Hydrological Threshold Registry (mAOD)
 */
export const HYDRO_THRESHOLDS = {
  // Canonical 29-station threshold records
  '52108': { ALERT_MAOD: 76.99, DATUM_MAOD: 75.69, BASELINE_MAOD: 75.72, TYPICAL_LOW_MAOD: 75.84, MAX_ON_RECORD_MAOD: 77.89 },
  '52109': { ALERT_MAOD: 17.48, DATUM_MAOD: 16.58, BASELINE_MAOD: 16.60, TYPICAL_LOW_MAOD: 16.67, MAX_ON_RECORD_MAOD: 19.17 },
  '52111': { ALERT_MAOD: 14.24, DATUM_MAOD: 12.47, BASELINE_MAOD: 12.67, TYPICAL_LOW_MAOD: 13.29, MAX_ON_RECORD_MAOD: 14.31 },
  '52162': { ALERT_MAOD: 9.50, DATUM_MAOD: 0.00, BASELINE_MAOD: 7.50, TYPICAL_LOW_MAOD: 8.50, MAX_ON_RECORD_MAOD: 11.03 },
  '52118': { CREST_MAOD: 7.45, ALERT_MAOD: 7.15, DATUM_MAOD: 0.00, BASELINE_MAOD: 3.30, TYPICAL_LOW_MAOD: 4.71, MAX_ON_RECORD_MAOD: 8.10 },
  '52127': { CREST_MAOD: 7.45, ATHELNEY_CREST_MAOD: 7.35, ALERT_MAOD: 6.50, GROUND_MAOD: 2.10, DATUM_MAOD: 0.00, BASELINE_MAOD: 2.10, TYPICAL_LOW_MAOD: 3.92, MAX_ON_RECORD_MAOD: 8.05 },
  '52116': { ALERT_MAOD: 22.50, DATUM_MAOD: 20.70, BASELINE_MAOD: 20.70, TYPICAL_LOW_MAOD: 20.75, MAX_ON_RECORD_MAOD: 23.63 },
  '52119': { ALERT_MAOD: 12.80, DATUM_MAOD: 10.00, BASELINE_MAOD: 10.16, TYPICAL_LOW_MAOD: 10.23, MAX_ON_RECORD_MAOD: 13.84 },
  '52120': {
    DATUM_MAOD: 5.000,
    GROUND_INVERT_MAOD: 5.80,
    BASELINE_MAOD: 5.80,
    LEAD_PUMP_WINTER: null,
    DUTY_PUMP_WINTER: null,
    LEAD_PUMP_SUMMER: null,
    DUTY_PUMP_SUMMER: null,
    RIVER_CUTOFF_MAOD: 8.20,
    ALERT_MAOD: 8.48,
    EMBANKMENT_CREST_MAOD: 8.80,
    TYPICAL_LOW_MAOD: 6.44,
    MAX_ON_RECORD_MAOD: 9.92
  },
  '52153': {
    DATUM_MAOD: 5.185,
    GROUND_INVERT_MAOD: 5.50,
    BASELINE_MAOD: 5.50,
    LEAD_PUMP: 6.40,
    DUTY_PUMP: 6.70,
    HEADLOCK_OVERFLOW_MAOD: 8.20,
    ALERT_MAOD: 8.20,
    TYPICAL_LOW_MAOD: 6.10,
    MAX_ON_RECORD_MAOD: 9.12
  },
  '52233': {
    SILL_MAOD: 4.20,
    HEADWALL_MAOD: 6.70,
    TRIGGER_MAOD: 7.20,
    MIN_DELTA_H: 0.05,
    UPSTREAM_ALERT_MAOD: 7.90,
    DOWNSTREAM_ALERT_MAOD: 7.60,
    ALERT_MAOD: 7.90,
    DATUM_MAOD: 0.00,
    BASELINE_MAOD: 4.20,
    TYPICAL_LOW_MAOD: 6.01,
    MAX_ON_RECORD_MAOD: 8.50
  },
  '52158': { CREST_MAOD: 7.80, ALERT_MAOD: 7.50, DATUM_MAOD: 0.00, BASELINE_MAOD: 3.50, TYPICAL_LOW_MAOD: 3.55, MAX_ON_RECORD_MAOD: 7.80 },
  '52159': { CREST_MAOD: 7.80, ALERT_MAOD: 3.80, GROUND_MAOD: 1.80, DATUM_MAOD: 0.00, BASELINE_MAOD: 1.80, TYPICAL_LOW_MAOD: 2.50, MAX_ON_RECORD_MAOD: 5.89 },
  '52124': { ALERT_MAOD: 6.10, DATUM_MAOD: 0.00, BASELINE_MAOD: 0.50, TYPICAL_LOW_MAOD: 1.20, MAX_ON_RECORD_MAOD: 8.09 },
  '52163': { ESTUARY_ALERT_MAOD: 6.50, ALERT_MAOD: 6.50, DATUM_MAOD: 0.00, BASELINE_MAOD: -1.50, TYPICAL_LOW_MAOD: -1.50, MAX_ON_RECORD_MAOD: 7.09 },
  '52234': { ALERT_MAOD: 7.60, DATUM_MAOD: 0.00, BASELINE_MAOD: 4.20, TYPICAL_LOW_MAOD: 6.01, MAX_ON_RECORD_MAOD: 7.90 },
  '52157': { CREST_MAOD: 7.30, PRE_SPILL_MAOD: 7.15, KSD_CONVEYANCE_MAOD: 6.00, A372_CROWN_MAOD: 8.00, ALERT_MAOD: 4.20, DATUM_MAOD: 0.00, BASELINE_MAOD: 2.30, TYPICAL_LOW_MAOD: 2.33, MAX_ON_RECORD_MAOD: 5.07 },
  'E9531': { ALERT_MAOD: 3.50, DATUM_MAOD: 0.00, BASELINE_MAOD: 1.00, TYPICAL_LOW_MAOD: 1.00, MAX_ON_RECORD_MAOD: 4.44 },
  'E9094': { INLAND_ALERT_MAOD: 3.50, ALERT_MAOD: 3.50, DATUM_MAOD: 0.00, BASELINE_MAOD: 0.50, TYPICAL_LOW_MAOD: 1.00, MAX_ON_RECORD_MAOD: 4.07 },
  '52152': { DATUM_MAOD: 5.000, BASELINE_MAOD: 5.81, TYPICAL_LOW_MAOD: 5.94, ALERT_MAOD: 6.90, TYPICAL_HIGH_MAOD: 7.06, LANGPORT_MUCHELNEY_ROAD_MAOD: 7.30, LONGLOAD_ROAD_MAOD: 7.86, THORNEY_ROAD_MAOD: 7.93, PROPERTY_WARNING_MAOD: 8.35, DRAYTON_LAW_LANE_MAOD: 8.80, MAX_ON_RECORD_MAOD: 8.88 },
  '52155': { DATUM_MAOD: 0.000, BASELINE_MAOD: 3.60, TYPICAL_LOW_MAOD: 4.06, ALERT_MAOD: 5.17, MAX_ON_RECORD_MAOD: 6.675 },
  '52121': { ALERT_MAOD: 59.50, DATUM_MAOD: 59.20, BASELINE_MAOD: 59.20, TYPICAL_LOW_MAOD: 59.22, TYPICAL_HIGH_MAOD: 59.40, MAX_ON_RECORD_MAOD: 59.588 },
  '52117': { ALERT_MAOD: null, ALERT_LOCAL_M: 3.10, DATUM_MAOD: null, BASELINE_LOCAL_M: 0.00, TYPICAL_LOW_LOCAL_M: 0.116, TYPICAL_HIGH_LOCAL_M: 3.100, MAX_ON_RECORD_LOCAL_M: 4.565 },
  '52112': { ALERT_MAOD: 12.30, DATUM_MAOD: 9.30, BASELINE_MAOD: 9.30, TYPICAL_LOW_MAOD: 9.356, TYPICAL_HIGH_MAOD: 12.20, MAX_ON_RECORD_MAOD: 13.291 },
  '52113': { ALERT_MAOD: null, ALERT_LOCAL_M: 0.60, DATUM_MAOD: null, BASELINE_LOCAL_M: 0.00, TYPICAL_LOW_LOCAL_M: 0.026, TYPICAL_HIGH_LOCAL_M: 0.600, MAX_ON_RECORD_LOCAL_M: 2.860 },
  '52130': { ALERT_MAOD: 64.05, DATUM_MAOD: 62.95, BASELINE_MAOD: 62.95, TYPICAL_LOW_MAOD: 62.989, TYPICAL_HIGH_MAOD: 64.05, MAX_ON_RECORD_MAOD: 65.292 },
  '52115': { ALERT_MAOD: 36.40, DATUM_MAOD: 35.00, BASELINE_MAOD: 35.00, TYPICAL_LOW_MAOD: 35.124, TYPICAL_HIGH_MAOD: 36.20, MAX_ON_RECORD_MAOD: 37.632 },
  '52114': { ALERT_MAOD: 16.23, DATUM_MAOD: 14.73, BASELINE_MAOD: 14.76, TYPICAL_LOW_MAOD: 14.805, TYPICAL_HIGH_MAOD: 16.03, MAX_ON_RECORD_MAOD: 16.932 },
  '52125': { ALERT_MAOD: 7.61, DATUM_MAOD: 0.00, BASELINE_MAOD: 4.72, TYPICAL_LOW_MAOD: 4.554, TYPICAL_HIGH_MAOD: 7.613, MAX_ON_RECORD_MAOD: 7.947 },

  // Named aliases for backward compatibility
  HOOKBRIDGE: {
    CREST_MAOD: 7.45,
    ALERT_MAOD: 7.15
  },
  BALTMOOR: {
    CREST_MAOD: 7.80,
    ALERT_MAOD: 7.50
  },
  MONKS_LEAZE: {
    SILL_MAOD: 4.20,
    HEADWALL_MAOD: 6.70,
    TRIGGER_MAOD: 7.20,
    MIN_DELTA_H: 0.05,
    UPSTREAM_ALERT_MAOD: 7.90,
    DOWNSTREAM_ALERT_MAOD: 7.60
  },
  BEERWALL: {
    CREST_MAOD: 7.30,
    PRE_SPILL_MAOD: 7.15,
    KSD_CONVEYANCE_MAOD: 6.00,
    A372_CROWN_MAOD: 8.00,
    ALERT_MAOD: 4.20
  },
  CURRY_MOOR: {
    GROUND_MAOD: 2.10,
    LEAD_PUMP_WINTER: 4.00,
    DUTY_PUMP_WINTER: 4.55,
    LEAD_PUMP_SUMMER: 4.60,
    DUTY_PUMP_SUMMER: 4.80,
    MOBILE_ORDERED_MAOD: 5.80,
    MOBILE_ACTIVE_MAOD: 6.10,
    CRITICAL_MAOD: 6.50,
    CRITICAL_SPILL_MAOD: 7.35,
    ALERT_MAOD: 6.50,
    CREST_MAOD: 7.45,
    ATHELNEY_CREST_MAOD: 7.35
  },
  ATHELNEY: {
    CREST_MAOD: 7.35
  },
  NORTHMOOR: {
    GROUND_MAOD: 1.80,
    LEAD_PUMP_WINTER: 3.40,
    DUTY_PUMP_WINTER: 3.70,
    LEAD_PUMP_SUMMER: 4.00,
    DUTY_PUMP_SUMMER: 4.20,
    MOBILE_ORDERED_MAOD: 4.80,
    MOBILE_ACTIVE_MAOD: 5.20,
    CRITICAL_MAOD: 5.60,
    CRITICAL_SPILL_MAOD: 7.80,
    ALERT_MAOD: 3.80,
    CREST_MAOD: 7.80
  },
  DUNBALL: {
    ESTUARY_ALERT_MAOD: 6.50,
    INLAND_ALERT_MAOD: 3.50
  },
  HUISH_EPISCOPI: {
    DATUM_MAOD: 5.000,
    GROUND_INVERT_MAOD: 5.80,
    LEAD_PUMP_WINTER: null,
    DUTY_PUMP_WINTER: null,
    LEAD_PUMP_SUMMER: null,
    DUTY_PUMP_SUMMER: null,
    RIVER_CUTOFF_MAOD: 8.20,
    ALERT_MAOD: 8.48,
    EMBANKMENT_CREST_MAOD: 8.80
  },
  MIDELNEY: {
    DATUM_MAOD: 5.185,
    GROUND_INVERT_MAOD: 5.50,
    LEAD_PUMP: 6.40,
    DUTY_PUMP: 6.70,
    HEADLOCK_OVERFLOW_MAOD: 8.20,
    ALERT_MAOD: 8.20
  },
  STANMOOR: {
    GROUND_MAOD: 2.10,
    LEAD_PUMP_WINTER: 4.10,
    DUTY_PUMP_WINTER: 4.55,
    LEAD_PUMP_SUMMER: 4.70,
    DUTY_PUMP_SUMMER: 4.90,
    MOBILE_ORDERED_MAOD: 5.80,
    MOBILE_ACTIVE_MAOD: 6.10,
    CRITICAL_MAOD: 7.35,
    CRITICAL_SPILL_MAOD: 7.35
  },
  WET_MOOR: {
    GROUND_MAOD: 5.80,
    LEAD_PUMP_WINTER: null,
    DUTY_PUMP_WINTER: null,
    LEAD_PUMP_SUMMER: null,
    DUTY_PUMP_SUMMER: null,
    RIVER_CUTOFF_MAOD: 8.20,
    MOBILE_ORDERED_MAOD: null,
    MOBILE_ACTIVE_MAOD: null,
    CRITICAL_MAOD: null,
    CRITICAL_SPILL_MAOD: null
  },
  WEST_SEDGEMOOR: {
    GROUND_MAOD: 3.60,
    LEAD_PUMP_WINTER: null,
    DUTY_PUMP_WINTER: null,
    LEAD_PUMP_SUMMER: null,
    DUTY_PUMP_SUMMER: null,
    MOBILE_ORDERED_MAOD: null,
    MOBILE_ACTIVE_MAOD: null,
    CRITICAL_MAOD: null,
    CRITICAL_SPILL_MAOD: null
  },
  WESTONZOYLAND: {
    GROUND_MAOD: 1.80,
    LEAD_PUMP_WINTER: null,
    DUTY_PUMP_WINTER: null,
    LEAD_PUMP_SUMMER: null,
    DUTY_PUMP_SUMMER: null,
    MOBILE_ORDERED_MAOD: null,
    MOBILE_ACTIVE_MAOD: null,
    CRITICAL_MAOD: null,
    CRITICAL_SPILL_MAOD: null
  }
};

/**
 * Declarative Somerset Hydrological Network Topology Configuration [RULE-SSOT-01, RULE-PAR-01]
 * Synchronized 1:1 with src/js/config/topology_network.json
 */
export const TOPOLOGY_NETWORK_CONFIG = {
  catchment_id: "somerset",
  coupled_rules: {
    monks_leaze_diverting: {
      type: "clyse_diverting",
      upstream_node_id: "52233",
      downstream_node_id: "52234",
      sill_threshold_ref: "MONKS_LEAZE.TRIGGER_MAOD",
      min_delta_h_ref: "MONKS_LEAZE.MIN_DELTA_H"
    },
    dunball_tide_locked: {
      type: "stage_gte_node",
      node_id: "52163",
      compare_node_id: "E9094"
    }
  },
  chains: [
    {
      id: "tone",
      name: "River Tone Chain",
      direction: "West → East",
      nodes: ["52108", "52109", "52111", "52162", "52118", "52158"]
    },
    {
      id: "currymoor_polder",
      name: "Curry Moor Polder Basin",
      direction: "Storage Area",
      nodes: ["52118", "52127"]
    },
    {
      id: "parrett",
      name: "River Parrett Chain",
      direction: "South → North",
      nodes: ["52116", "52119", "52233", "52125", "52158", "52124", "52163"]
    },
    {
      id: "tributaries",
      name: "River Yeo & River Isle Tributaries",
      direction: "Upland → Langport Confluence",
      nodes: ["52120", "52153", "52233"]
    },
    {
      id: "yeo_feeders",
      name: "River Yeo, Cam & Wriggle Feeders",
      direction: "Dorset/Somerset Borders → Huish Episcopi",
      nodes: ["52121", "52130", "52117", "52113", "52112", "52120"]
    },
    {
      id: "isle_feeders",
      name: "River Isle Headwater Feeders",
      direction: "Blackdown East → Midelney",
      nodes: ["52115", "52114", "52153"]
    },
    {
      id: "northmoor_polder",
      name: "Northmoor Polder Basin",
      direction: "Storage Area",
      nodes: ["52158", "52159"]
    },
    {
      id: "sowy_ksd",
      name: "Sowy Relief Channel & Sedgemoor Drain",
      direction: "Diversion Route",
      nodes: ["52233", "52234", "52157", "E9531", "E9094", "52163"]
    }
  ],
  nodes: [
    {
      id: "52108",
      name: "Greenham (Upper Tone)",
      river: "River Tone",
      catchment: "tone",
      node_type: "gauge",
      default_status: "SECURE",
      downstream_node_id: "52109",
      has_sparkline: true,
      status_rule: { type: "alert_threshold" }
    },
    {
      id: "52109",
      name: "Bishops Hull (Mid Tone)",
      river: "River Tone",
      catchment: "tone",
      node_type: "gauge",
      default_status: "SECURE",
      downstream_node_id: "52111",
      has_sparkline: true,
      status_rule: { type: "alert_threshold" }
    },
    {
      id: "52111",
      name: "Taunton Market",
      river: "River Tone",
      catchment: "tone",
      node_type: "gauge",
      default_status: "SECURE",
      downstream_node_id: "52162",
      has_sparkline: true,
      overrides: { name: "Taunton Market (Urban Tone)" },
      status_rule: { type: "alert_threshold" }
    },
    {
      id: "52162",
      name: "Bathpool Outfall",
      river: "River Tone",
      catchment: "tone",
      node_type: "gauge",
      default_status: "SECURE",
      downstream_node_id: "52118",
      has_sparkline: true,
      overrides: { name: "Bathpool Outfall (Lower Tone)" },
      status_rule: { type: "alert_threshold" }
    },
    {
      id: "52118",
      name: "Hookbridge Spillway / Currymoor PS",
      river: "River Tone",
      catchment: "tone",
      node_type: "spillway",
      default_status: "SECURE",
      downstream_node_id: "52158",
      diverts_to_node_id: "52127",
      has_sparkline: true,
      govuk_link: "https://check-for-flooding.service.gov.uk/station/3073",
      overrides: { downstream_node_id: "athelney_junction" },
      status_rule: {
        type: "spillway_overtopping",
        crest_threshold_ref: "HOOKBRIDGE.CREST_MAOD",
        alert_threshold_ref: "HOOKBRIDGE.ALERT_MAOD"
      }
    },
    {
      id: "52127",
      name: "Curry Moor Basin",
      river: "Curry Moor Basin",
      catchment: "tone",
      node_type: "polder_basin",
      default_status: "SECURE",
      downstream_node_id: "currymoor_ps",
      has_sparkline: true,
      govuk_link: "https://check-for-flooding.service.gov.uk/station/3064",
      status_rule: { type: "alert_threshold" }
    },
    {
      id: "52116",
      name: "Chiselborough (Upper Parrett)",
      river: "River Parrett",
      catchment: "parrett",
      node_type: "gauge",
      default_status: "SECURE",
      downstream_node_id: "52119",
      has_sparkline: true,
      status_rule: { type: "alert_threshold" }
    },
    {
      id: "52119",
      name: "Gaw Bridge (Mid Parrett)",
      river: "River Parrett",
      catchment: "parrett",
      node_type: "gauge",
      default_status: "SECURE",
      downstream_node_id: "52233",
      has_sparkline: true,
      status_rule: { type: "alert_threshold" }
    },
    {
      id: "52120",
      name: "Huish Episcopi PS (River Yeo)",
      river: "River Yeo",
      catchment: "tributaries",
      node_type: "gauge",
      default_status: "SECURE",
      downstream_node_id: "52233",
      upstream_tributaries: ["52121", "52130", "52117", "52113", "52112"],
      has_sparkline: true,
      govuk_link: "https://check-for-flooding.service.gov.uk/station/3071",
      status_rule: {
        type: "alert_threshold",
        alert_threshold_ref: "52120.ALERT_MAOD"
      }
    },
    {
      id: "52153",
      name: "Midelney (River Isle)",
      river: "River Isle",
      catchment: "tributaries",
      node_type: "gauge",
      default_status: "SECURE",
      downstream_node_id: "52233",
      upstream_tributaries: ["52115", "52114"],
      has_sparkline: true,
      govuk_link: "https://check-for-flooding.service.gov.uk/station/3380",
      status_rule: { type: "alert_threshold" }
    },
    {
      id: "52121",
      name: "Sherborne Lake (River Yeo)",
      river: "River Yeo",
      catchment: "tributaries",
      node_type: "gauge",
      default_status: "SECURE",
      downstream_node_id: "52117",
      has_sparkline: true,
      govuk_link: "https://check-for-flooding.service.gov.uk/station/3070",
      status_rule: { type: "alert_threshold" }
    },
    {
      id: "52117",
      name: "Pen Mill (Yeovil, River Yeo)",
      river: "River Yeo",
      catchment: "tributaries",
      node_type: "gauge",
      default_status: "SECURE",
      downstream_node_id: "52112",
      has_sparkline: true,
      govuk_link: "https://check-for-flooding.service.gov.uk/station/3074",
      status_rule: { type: "alert_threshold_local" }
    },
    {
      id: "52112",
      name: "Ilchester (River Yeo)",
      river: "River Yeo",
      catchment: "tributaries",
      node_type: "gauge",
      default_status: "SECURE",
      downstream_node_id: "52120",
      has_sparkline: true,
      govuk_link: "https://check-for-flooding.service.gov.uk/station/3079",
      status_rule: { type: "alert_threshold" }
    },
    {
      id: "52113",
      name: "Weston Bampfylde (River Cam)",
      river: "River Cam",
      catchment: "tributaries",
      node_type: "gauge",
      default_status: "SECURE",
      downstream_node_id: "52112",
      has_sparkline: true,
      govuk_link: "https://check-for-flooding.service.gov.uk/station/3078",
      status_rule: { type: "alert_threshold_local" }
    },
    {
      id: "52130",
      name: "Chetnole (River Wriggle)",
      river: "River Wriggle",
      catchment: "tributaries",
      node_type: "gauge",
      default_status: "SECURE",
      downstream_node_id: "52117",
      has_sparkline: true,
      govuk_link: "https://check-for-flooding.service.gov.uk/station/3063",
      status_rule: { type: "alert_threshold" }
    },
    {
      id: "52115",
      name: "Donyatt (River Isle)",
      river: "River Isle",
      catchment: "tributaries",
      node_type: "gauge",
      default_status: "SECURE",
      downstream_node_id: "52114",
      has_sparkline: true,
      govuk_link: "https://check-for-flooding.service.gov.uk/station/3076",
      status_rule: { type: "alert_threshold" }
    },
    {
      id: "52114",
      name: "Ashford Mill (River Isle)",
      river: "River Isle",
      catchment: "tributaries",
      node_type: "gauge",
      default_status: "SECURE",
      downstream_node_id: "52153",
      has_sparkline: true,
      govuk_link: "https://check-for-flooding.service.gov.uk/station/3077",
      status_rule: { type: "alert_threshold" }
    },
    {
      id: "52233",
      name: "Monk's Leaze Clyse (Upstream)",
      river: "River Parrett",
      catchment: "parrett",
      node_type: "clyse_gate",
      default_status: "CLOSED",
      downstream_node_id: "52125",
      diverts_to_node_id: "52234",
      has_sparkline: true,
      overrides: {
        ea_link: "https://environment.data.gov.uk/flood-monitoring/id/stations/52233.html"
      },
      status_rule: {
        type: "clyse_upstream",
        alert_threshold_ref: "MONKS_LEAZE.UPSTREAM_ALERT_MAOD",
        coupled_rule: "monks_leaze_diverting"
      }
    },
    {
      id: "52125",
      name: "West Sedgemoor PS (River Parrett)",
      river: "River Parrett",
      catchment: "parrett",
      node_type: "gauge",
      default_status: "SECURE",
      downstream_node_id: "52158",
      has_sparkline: true,
      govuk_link: "https://check-for-flooding.service.gov.uk/station/3397",
      status_rule: { type: "alert_threshold" }
    },
    {
      id: "52158",
      name: "Baltmoor Wall (Burrowbridge Confluence)",
      river: "Saltmoor Main Drain",
      catchment: "parrett",
      node_type: "spillway",
      default_status: "SECURE",
      downstream_node_id: "52124",
      diverts_to_node_id: "52159",
      has_sparkline: true,
      govuk_link: "https://check-for-flooding.service.gov.uk/station/3400",
      status_rule: {
        type: "spillway_overtopping",
        crest_threshold_ref: "BALTMOOR.CREST_MAOD",
        alert_threshold_ref: "BALTMOOR.ALERT_MAOD"
      }
    },
    {
      id: "52159",
      name: "Northmoor Basin",
      river: "Northmoor Basin",
      catchment: "parrett",
      node_type: "polder_basin",
      default_status: "SECURE",
      downstream_node_id: "saltmoor_ps",
      has_sparkline: true,
      govuk_link: "https://check-for-flooding.service.gov.uk/station/3415",
      status_rule: { type: "alert_threshold" }
    },
    {
      id: "52124",
      name: "West Quay Bridgwater",
      river: "River Parrett",
      catchment: "parrett",
      node_type: "gauge",
      default_status: "SECURE",
      downstream_node_id: "52163",
      has_sparkline: true,
      status_rule: { type: "alert_threshold" }
    },
    {
      id: "52163",
      name: "Dunball Tidal Outfall",
      river: "Parrett Estuary",
      catchment: "parrett",
      node_type: "tidal_outfall",
      default_status: "SECURE",
      has_sparkline: true,
      govuk_link: "https://check-for-flooding.service.gov.uk/station/9129",
      overrides: {
        name: "Dunball Tidal (Parrett Estuary)",
        downstream_node_id: "sea_outfall"
      },
      status_rule: {
        type: "tidal_estuary",
        inland_node_id: "E9094",
        alert_threshold_ref: "DUNBALL.ESTUARY_ALERT_MAOD"
      }
    },
    {
      id: "52234",
      name: "Monk's Leaze Clyse (Downstream Sowy)",
      river: "Sowy Relief Channel",
      catchment: "sowy_ksd",
      node_type: "gauge",
      default_status: "SECURE",
      downstream_node_id: "52157",
      has_sparkline: true,
      overrides: {
        ea_link: "https://environment.data.gov.uk/flood-monitoring/id/stations/52234.html"
      },
      status_rule: {
        type: "clyse_downstream",
        alert_threshold_ref: "MONKS_LEAZE.DOWNSTREAM_ALERT_MAOD",
        coupled_rule: "monks_leaze_diverting"
      }
    },
    {
      id: "52157",
      name: "Beerwall Upstream (Greylake)",
      river: "Sowy Relief Channel",
      catchment: "sowy_ksd",
      node_type: "spillway",
      default_status: "SECURE",
      downstream_node_id: "E9531",
      has_sparkline: true,
      status_rule: { type: "alert_threshold" }
    },
    {
      id: "E9531",
      name: "Bradney (King's Sedgemoor Drain)",
      river: "King's Sedgemoor Drain",
      catchment: "sowy_ksd",
      node_type: "gauge",
      default_status: "SECURE",
      downstream_node_id: "E9094",
      has_sparkline: true,
      ea_link: "https://environment.data.gov.uk/flood-monitoring/id/stations/E9531.html",
      status_rule: { type: "alert_threshold" }
    },
    {
      id: "E9094",
      name: "Dunball Inland KSD Outfall",
      river: "King's Sedgemoor Drain",
      catchment: "sowy_ksd",
      node_type: "gauge",
      default_status: "SECURE",
      downstream_node_id: "52163",
      has_sparkline: true,
      govuk_link: "https://check-for-flooding.service.gov.uk/station/9499",
      status_rule: {
        type: "tidal_inland",
        sea_node_id: "52163",
        alert_threshold_ref: "DUNBALL.INLAND_ALERT_MAOD"
      }
    }
  ],
  edges: [
    {
      from: "52108",
      to: "52109",
      type: "main_river",
      default_flow_active: true,
      flow_rule: { type: "always_active" }
    },
    {
      from: "52109",
      to: "52111",
      type: "main_river",
      default_flow_active: true,
      flow_rule: { type: "always_active" }
    },
    {
      from: "52111",
      to: "52162",
      type: "main_river",
      default_flow_active: true,
      flow_rule: { type: "always_active" }
    },
    {
      from: "52162",
      to: "52118",
      type: "main_river",
      default_flow_active: true,
      flow_rule: { type: "always_active" }
    },
    {
      from: "52118",
      to: "52158",
      type: "main_river",
      default_flow_active: true,
      flow_rule: { type: "always_active" }
    },
    {
      from: "52118",
      to: "52127",
      type: "spillway_overtopping",
      default_flow_active: false,
      flow_rule: {
        type: "stage_gte_threshold",
        node_id: "52118",
        threshold_ref: "HOOKBRIDGE.CREST_MAOD"
      }
    },
    {
      from: "52116",
      to: "52119",
      type: "main_river",
      default_flow_active: true,
      flow_rule: { type: "always_active" }
    },
    {
      from: "52119",
      to: "52233",
      type: "main_river",
      default_flow_active: true,
      flow_rule: { type: "always_active" }
    },
    {
      from: "52120",
      to: "52233",
      type: "tributary_inflow",
      default_flow_active: true,
      flow_rule: {
        type: "stage_lt_threshold",
        node_id: "52120",
        threshold_ref: "HUISH_EPISCOPI.RIVER_CUTOFF_MAOD"
      }
    },
    {
      from: "52153",
      to: "52233",
      type: "tributary_inflow",
      default_flow_active: true,
      flow_rule: {
        type: "head_gradient",
        upstream_node_id: "52153",
        downstream_node_id: "52233"
      }
    },
    {
      from: "52121",
      to: "52117",
      type: "uncalibrated_feeder",
      default_flow_active: true,
      flow_rule: { type: "always_active" }
    },
    {
      from: "52130",
      to: "52117",
      type: "uncalibrated_feeder",
      default_flow_active: true,
      flow_rule: { type: "always_active" }
    },
    {
      from: "52117",
      to: "52112",
      type: "uncalibrated_feeder",
      default_flow_active: true,
      flow_rule: { type: "always_active" }
    },
    {
      from: "52113",
      to: "52112",
      type: "uncalibrated_feeder",
      default_flow_active: true,
      flow_rule: { type: "always_active" }
    },
    {
      from: "52112",
      to: "52120",
      type: "tributary_inflow",
      default_flow_active: true,
      flow_rule: { type: "always_active" }
    },
    {
      from: "52115",
      to: "52114",
      type: "tributary_inflow",
      default_flow_active: true,
      flow_rule: { type: "always_active" }
    },
    {
      from: "52114",
      to: "52153",
      type: "tributary_inflow",
      default_flow_active: true,
      flow_rule: { type: "always_active" }
    },
    {
      from: "52233",
      to: "52125",
      type: "main_river",
      penning_drawdown_exempt: true,
      default_flow_active: true,
      flow_rule: { type: "always_active" }
    },
    {
      from: "52125",
      to: "52158",
      type: "main_river",
      default_flow_active: true,
      flow_rule: { type: "always_active" }
    },
    {
      from: "52158",
      to: "52159",
      type: "spillway_overtopping",
      default_flow_active: false,
      flow_rule: {
        type: "stage_gte_threshold",
        node_id: "52158",
        threshold_ref: "BALTMOOR.CREST_MAOD"
      }
    },
    {
      from: "52127",
      to: "52159",
      type: "polder_overflow",
      default_flow_active: false,
      flow_rule: {
        type: "stage_gte_threshold",
        node_id: "52127",
        threshold_ref: "CURRY_MOOR.ATHELNEY_CREST_MAOD"
      }
    },
    {
      from: "52158",
      to: "52124",
      type: "main_river",
      default_flow_active: true,
      flow_rule: { type: "always_active" }
    },
    {
      from: "52124",
      to: "52163",
      type: "sea_outfall",
      default_flow_active: true,
      flow_rule: {
        type: "head_gradient",
        upstream_node_id: "52124",
        downstream_node_id: "52163"
      }
    },
    {
      from: "52233",
      to: "52234",
      type: "diversion_clyse",
      default_flow_active: false,
      flow_rule: {
        type: "coupled_rule",
        rule_id: "monks_leaze_diverting"
      }
    },
    {
      from: "52234",
      to: "52157",
      type: "diversion_route",
      default_flow_active: false,
      flow_rule: {
        type: "coupled_rule",
        rule_id: "monks_leaze_diverting"
      }
    },
    {
      from: "52157",
      to: "E9531",
      type: "diversion_route",
      default_flow_active: false,
      flow_rule: {
        type: "coupled_rule",
        rule_id: "monks_leaze_diverting"
      }
    },
    {
      from: "E9531",
      to: "E9094",
      type: "diversion_route",
      default_flow_active: true,
      flow_rule: { type: "always_active" }
    },
    {
      from: "E9094",
      to: "52163",
      type: "sea_outfall",
      default_flow_active: true,
      flow_rule: {
        type: "head_gradient",
        upstream_node_id: "E9094",
        downstream_node_id: "52163"
      }
    }
  ],
  flanking_polders: [
    {
      id: "wet_moor",
      name: "Wet Moor Polder Basin (Huish Episcopi & Midelney)",
      choke_point_nodes: ["52120", "52153", "52233"],
      pumping_stations: ["huish_episcopi_ps", "midelney_ps"],
      primary_station: null,
      receiving_river_station: "52120",
      secondary_river_station: "52153",
      survey_status: "UNSURVEYED"
    },
    {
      id: "stanmoor",
      name: "Stanmoor Polder Basin",
      choke_point_nodes: ["52118", "52127", "52158"],
      pumping_stations: ["stanmoor_ps"],
      primary_station: "52127",
      survey_status: "TIER_2_TRIGGER_PLAN"
    },
    {
      id: "west_sedgemoor",
      name: "West Sedgemoor Polder Basin (SSSI Wet Grassland)",
      choke_point_nodes: ["52127", "52233", "52125", "52158"],
      pumping_stations: ["west_sedgemoor_ps"],
      primary_station: null,
      river_side_station: "52125",
      sump_measure_id: "52155-level-sump_level-i-15_min-mAOD",
      survey_status: "UNSURVEYED"
    },
    {
      id: "westonzoyland",
      name: "Westonzoyland Polder Basin (Engine Rhyne)",
      choke_point_nodes: ["52159", "52157"],
      pumping_stations: ["westonzoyland_ps"],
      primary_station: null,
      nearest_context_station: "52159",
      survey_status: "UNSURVEYED"
    }
  ],
  upland_rainfall_origins: [
    {
      id: "tone_upland",
      label: "Blackdowns",
      full_label: "Blackdowns & Brendon Hills",
      river: "River Tone",
      catchment_filter: "tone",
      entry_node_id: "52108",
      correlated_river_station_ids: ["52108", "52109", "52111", "52162", "52118"],
      tbr_station_ids: ["52100", "45168", "52101", "45232", "E14620", "51126"],
      svg_anchor: {
        x: 18,
        y: 566,
        w: 224,
        h: 42,
        connector_from: { x: 80, y: 566 },
        connector_to: { x: 80, y: 518 }
      }
    },
    {
      id: "parrett_upland",
      label: "Dorset Hills",
      full_label: "Dorset Hills (Upper Parrett)",
      river: "River Parrett",
      catchment_filter: "parrett",
      entry_node_id: "52116",
      correlated_river_station_ids: ["52116", "52119", "52120", "52125", "52233"],
      tbr_station_ids: ["52148", "52103", "52149"],
      svg_anchor: {
        x: 502,
        y: 566,
        w: 216,
        h: 42,
        connector_from: { x: 672, y: 566 },
        connector_to: { x: 718, y: 550 }
      }
    },
    {
      id: "isle_upland",
      label: "Isle Headwaters",
      full_label: "Isle Headwaters (Chard & Blackdown East)",
      river: "River Isle",
      catchment_filter: "tributaries",
      entry_node_id: "52153",
      correlated_river_station_ids: ["52115", "52114", "52153"],
      tbr_station_ids: ["52129"],
      svg_anchor: {
        x: 264,
        y: 566,
        w: 218,
        h: 42,
        connector_from: { x: 375, y: 566 },
        connector_to: { x: 375, y: 528 }
      }
    }
  ]
};

/**
 * Resolves a dotted threshold reference (e.g. "HOOKBRIDGE.CREST_MAOD" or "52120.RIVER_CUTOFF_MAOD")
 * against the canonical HYDRO_THRESHOLDS registry.
 */
export function resolveThresholdRef(ref, thresholds = HYDRO_THRESHOLDS) {
  if (!ref || typeof ref !== 'string') return undefined;
  const parts = ref.split('.');
  let current = thresholds;
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return undefined;
    }
    current = current[part];
  }
  return typeof current === 'number' ? current : undefined;
}

/**
 * Builds a single base topology node record from a declarative node definition and STATION_REGISTRY.
 */
export function buildDefaultTopologyNode(nodeDef, registry = STATION_REGISTRY) {
  const reg = registry[nodeDef.id] || {};
  const isRelativeDatum = reg.datum_offset_mAOD === null || Boolean(reg.is_relative_datum);
  const node = {
    id: nodeDef.id,
    name: nodeDef.name,
    river: nodeDef.river,
    catchment: nodeDef.catchment,
    node_type: nodeDef.node_type,
    stage_mAOD: isRelativeDatum ? null : reg.fallback_stage_mAOD
  };
  if (isRelativeDatum) {
    node.datum_offset_mAOD = null;
    node.is_relative_datum = true;
    node.stage_local = reg.fallback_stage_local_m ?? null;
    node.unit = reg.stage_unit || 'm';
    node.alert_level_local = reg.alert_level_local_m ?? null;
    node.alert_level_mAOD = null;
  } else if (reg.datum_offset_mAOD !== undefined) {
    node.datum_offset_mAOD = reg.datum_offset_mAOD;
  }
  if (reg.ground_elevation_mAOD !== undefined) {
    node.ground_elevation_mAOD = reg.ground_elevation_mAOD;
  }
  if (reg.crest_elevation_mAOD !== undefined && nodeDef.node_type !== 'polder_basin') {
    node.crest_elevation_mAOD = reg.crest_elevation_mAOD;
  }
  if (reg.sill_elevation_mAOD !== undefined) {
    node.sill_elevation_mAOD = reg.sill_elevation_mAOD;
  }
  if (nodeDef.status_rule?.type === 'tidal_estuary') {
    const inlandReg = registry[nodeDef.status_rule.inland_node_id];
    node.inland_stage_mAOD = inlandReg?.fallback_stage_mAOD;
    node.is_tide_locked = false;
  }
  if (nodeDef.status_rule?.type === 'tidal_inland') {
    const seaReg = registry[nodeDef.status_rule.sea_node_id];
    node.sea_stage_mAOD = seaReg?.fallback_stage_mAOD;
    node.is_tide_locked = false;
  }
  if (!isRelativeDatum && reg.alert_level_mAOD !== undefined) {
    node.alert_level_mAOD = reg.alert_level_mAOD;
  }
  if (reg.crest_elevation_mAOD !== undefined && nodeDef.node_type === 'polder_basin') {
    node.crest_elevation_mAOD = reg.crest_elevation_mAOD;
  }
  node.status = nodeDef.default_status || 'SECURE';
  if (nodeDef.downstream_node_id !== undefined) {
    node.downstream_node_id = nodeDef.downstream_node_id;
  }
  if (nodeDef.diverts_to_node_id !== undefined) {
    node.diverts_to_node_id = nodeDef.diverts_to_node_id;
  }
  if (nodeDef.upstream_tributaries !== undefined) {
    node.upstream_tributaries = [...nodeDef.upstream_tributaries];
  }
  if (nodeDef.has_sparkline !== undefined) {
    node.has_sparkline = nodeDef.has_sparkline;
  }
  if (nodeDef.govuk_link !== undefined) {
    node.govuk_link = nodeDef.govuk_link;
  }
  if (nodeDef.ea_link !== undefined) {
    node.ea_link = nodeDef.ea_link;
  }
  node.provenance = reg.provenance || null;
  return node;
}

/**
 * Default topology node fallbacks derived from TOPOLOGY_NETWORK_CONFIG & STATION_REGISTRY [RULE-SSOT-01]
 */
export const DEFAULT_TOPOLOGY_NODES = TOPOLOGY_NETWORK_CONFIG.nodes.map(nodeDef =>
  buildDefaultTopologyNode(nodeDef, STATION_REGISTRY)
);

/**
 * Default topology edges derived directly from TOPOLOGY_NETWORK_CONFIG.edges [RULE-SSOT-01]
 */
export const DEFAULT_TOPOLOGY_EDGES = TOPOLOGY_NETWORK_CONFIG.edges.map(e => ({
  from: e.from,
  to: e.to,
  type: e.type,
  flow_active: Boolean(e.default_flow_active ?? true),
  ...(e.penning_drawdown_exempt ? { penning_drawdown_exempt: true } : {})
}));

/**
 * Evaluates the declarative topology network graph against current telemetry measures [RULE-SSOT-01, RULE-PAR-01]
 */
export function evaluateTopologyNetwork(measures = {}, config = TOPOLOGY_NETWORK_CONFIG, options = {}) {
  const safeMeasures = (measures && typeof measures === 'object') ? measures : {};
  const safeConfig = (config && typeof config === 'object') ? config : TOPOLOGY_NETWORK_CONFIG;
  const safeOptions = (options && typeof options === 'object') ? options : {};
  const mode = safeOptions.mode === 'replay' ? 'replay' : 'live';
  const allowNullStages = Boolean(safeOptions.allowNullStages) || mode === 'replay';
  const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
  const registry = safeOptions.registry || STATION_REGISTRY;
  const thresholds = safeOptions.thresholds || HYDRO_THRESHOLDS;
  const configNodes = Array.isArray(safeConfig.nodes) ? safeConfig.nodes : TOPOLOGY_NETWORK_CONFIG.nodes;
  const configEdges = Array.isArray(safeConfig.edges) ? safeConfig.edges : TOPOLOGY_NETWORK_CONFIG.edges;
  const configChains = Array.isArray(safeConfig.chains) ? safeConfig.chains : TOPOLOGY_NETWORK_CONFIG.chains;
  const configFlankingPolders = Array.isArray(safeConfig.flanking_polders)
    ? safeConfig.flanking_polders
    : TOPOLOGY_NETWORK_CONFIG.flanking_polders;

  const stageByNodeId = {};
  const localStageByNodeId = {};
  for (const nodeDef of configNodes) {
    const reg = registry[nodeDef.id];
    const isRel = reg?.datum_offset_mAOD === null || Boolean(reg?.is_relative_datum);
    if (isRel) {
      stageByNodeId[nodeDef.id] = null;
      const extractedLocal = extractStationLocalStage(safeMeasures, nodeDef.id, { allowNull: allowNullStages });
      localStageByNodeId[nodeDef.id] = allowNullStages
        ? (extractedLocal ?? null)
        : (extractedLocal ?? reg?.fallback_stage_local_m ?? null);
    } else {
      const fallback = reg?.fallback_stage_mAOD;
      const extracted = extractStationStage(safeMeasures, nodeDef.id, { allowNull: allowNullStages });
      stageByNodeId[nodeDef.id] = allowNullStages
        ? (extracted ?? null)
        : (extracted ?? fallback);
    }
  }

  const coupledState = {};
  const coupledClyseStatus = {};
  if (safeConfig.coupled_rules && typeof safeConfig.coupled_rules === 'object') {
    for (const [ruleId, rule] of Object.entries(safeConfig.coupled_rules)) {
      if (rule.type === 'clyse_diverting') {
        const upStage = stageByNodeId[rule.upstream_node_id];
        const downStage = stageByNodeId[rule.downstream_node_id];
        if (allowNullStages && !isNum(upStage)) {
          coupledClyseStatus[ruleId] = 'NO_DATA';
          coupledState[ruleId] = false;
          continue;
        }
        const sill = resolveThresholdRef(rule.sill_threshold_ref, thresholds);
        const minDeltaH = resolveThresholdRef(rule.min_delta_h_ref, thresholds);
        const sowyCapM = resolveThresholdRef(
          rule.capacity_threshold_ref || 'MONKS_LEAZE.DOWNSTREAM_ALERT_MAOD',
          thresholds
        ) ?? ASSET_DEFINITIONS?.monks_leaze_clyse?.sowy_capacity_mAOD ?? 7.60;
        const upReg = registry[rule.upstream_node_id];
        const downReg = registry[rule.downstream_node_id];
        const upReadings = safeMeasures[upReg?.measure_id] || safeMeasures[rule.upstream_node_id];
        const downReadings = safeMeasures[downReg?.measure_id] || safeMeasures[rule.downstream_node_id];
        let isDownstreamFlatlined = Boolean(safeOptions.isDownstreamFlatlined);
        let isDownstreamStale = Boolean(safeOptions.isDownstreamStale);
        if (Array.isArray(downReadings) && downReadings.length > 0) {
          const downLatest = downReadings[0];
          const downDateStr = (typeof downLatest === 'object' && downLatest !== null) ? (downLatest.dateTime || downLatest.date) : null;
          if (downDateStr) {
            const upLatest = Array.isArray(upReadings) && upReadings.length > 0 ? upReadings[0] : null;
            const upDateStr = (typeof upLatest === 'object' && upLatest !== null) ? (upLatest.dateTime || upLatest.date) : null;
            const upMs = upDateStr ? Date.parse(upDateStr) : NaN;
            const refNowMs = safeOptions.nowMs ?? (!isNaN(upMs) ? upMs : Date.now());
            const downFreshness = evaluateStationFreshness(downReadings, { nowMs: refNowMs, stationId: rule.downstream_node_id });
            isDownstreamFlatlined = isDownstreamFlatlined || downFreshness.isFlatlined;
            isDownstreamStale = isDownstreamStale || (downFreshness.isStale && !downFreshness.isFlatlined) || downFreshness.isOffline;
          }
        }
        if (isNum(sill) && isNum(minDeltaH)) {
          const verifyId = ASSET_DEFINITIONS?.monks_leaze_clyse?.verification_station || '52157';
          const verifyReg = registry[verifyId];
          const verifyReadings = safeMeasures[verifyReg?.measure_id] || safeMeasures[verifyId] || [];
          const verifyRates = Array.isArray(verifyReadings) && verifyReadings.length > 0
            ? computeStageRates(verifyReadings)
            : { rate_1h_m_per_hr: null };
          const verifyStageRaw = Array.isArray(verifyReadings) && verifyReadings.length > 0
            ? (typeof verifyReadings[0] === 'object' && verifyReadings[0] !== null ? verifyReadings[0].value : verifyReadings[0])
            : null;
          const beerwallStage = sanitizeStageValue(verifyStageRaw);
          const sowyEval = evaluateSowyChannel(upStage, downStage, sill, {
            minDeltaH,
            sowyCapM,
            isDownstreamFlatlined,
            isDownstreamStale,
            beerwallRate1h: verifyRates.rate_1h_m_per_hr,
            beerwallStage,
            sowyCorroboration: mode === 'replay' ? null : (safeOptions.sowyCorroboration || null)
          });
          coupledClyseStatus[ruleId] = sowyEval.status;
          coupledState[ruleId] = sowyEval.status === 'DIVERTING';
        } else {
          coupledClyseStatus[ruleId] = 'CLOSED';
          coupledState[ruleId] = false;
        }
      } else if (rule.type === 'stage_gte_node') {
        const nodeStage = stageByNodeId[rule.node_id];
        const cmpStage = stageByNodeId[rule.compare_node_id];
        coupledState[ruleId] = isNum(nodeStage) && isNum(cmpStage) && nodeStage >= cmpStage;
      }
    }
  }

  const hasLiveTelemetry = (stationId) => {
    return Object.keys(safeMeasures).some(
      k => k.startsWith(stationId) && Array.isArray(safeMeasures[k]) && safeMeasures[k].length > 0
    );
  };

  let latestMeasureMs = null;
  if (safeOptions.nowMs === undefined || safeOptions.nowMs === null) {
    for (const arr of Object.values(safeMeasures)) {
      if (Array.isArray(arr) && arr.length > 0) {
        const meta = extractReadingMeta(arr[0]);
        if (meta && meta.ms !== null && (latestMeasureMs === null || meta.ms > latestMeasureMs)) {
          latestMeasureMs = meta.ms;
        }
      }
    }
  }
  const evalNowMs = safeOptions.nowMs ?? latestMeasureMs ?? Date.now();
  const topologySensorIntegrity = safeOptions.sensorIntegrity
    || evaluateSensorIntegrity(safeMeasures, { nowMs: evalNowMs, registry });

  const nodes = configNodes.map(nodeDef => {
    const baseNode = buildDefaultTopologyNode(nodeDef, registry);
    const isRel = baseNode.is_relative_datum === true || baseNode.datum_offset_mAOD === null;
    const stage = isRel
      ? null
      : (allowNullStages ? (stageByNodeId[baseNode.id] ?? null) : (stageByNodeId[baseNode.id] ?? baseNode.stage_mAOD));
    const stageLocal = isRel
      ? (allowNullStages ? (localStageByNodeId[baseNode.id] ?? null) : (localStageByNodeId[baseNode.id] ?? baseNode.stage_local ?? null))
      : undefined;
    const isMissingStage = allowNullStages && (isRel ? !isNum(stageLocal) : !isNum(stage));
    const rule = nodeDef.status_rule || { type: 'alert_threshold' };
    let status = isMissingStage
      ? 'NO_DATA'
      : ((!isRel && isNum(stage) && isNum(baseNode.alert_level_mAOD) && stage >= baseNode.alert_level_mAOD)
        ? 'ALERT'
        : 'SECURE');
    const dynamicFields = {};

    switch (rule.type) {
      case 'spillway_overtopping': {
        const staticCrest = resolveThresholdRef(rule.crest_threshold_ref, thresholds) ?? baseNode.crest_elevation_mAOD;
        const crest = getActiveCrestHeight(baseNode.id, evalNowMs, staticCrest);
        const alert = resolveThresholdRef(rule.alert_threshold_ref, thresholds) ?? baseNode.alert_level_mAOD;
        if (isNum(crest)) {
          dynamicFields.crest_elevation_mAOD = crest;
        }
        if (isMissingStage) {
          status = 'NO_DATA';
        } else {
          status = (isNum(crest) && isNum(stage) && stage >= crest)
            ? 'OVERSPILLING'
            : ((isNum(alert) && isNum(stage) && stage >= alert) ? 'ALERT' : 'SECURE');
        }
        break;
      }
      case 'clyse_upstream': {
        const alert = resolveThresholdRef(rule.alert_threshold_ref, thresholds) ?? baseNode.alert_level_mAOD;
        const clyseStatus = coupledClyseStatus[rule.coupled_rule];
        const isDiverting = Boolean(coupledState[rule.coupled_rule]);
        if (isMissingStage) {
          status = 'NO_DATA';
        } else if (clyseStatus === 'REVERSE_LOCK' || clyseStatus === 'THROTTLED') {
          status = clyseStatus;
        } else {
          status = (isNum(alert) && isNum(stage) && stage >= alert) ? 'ALERT' : (isDiverting ? 'DIVERTING' : 'CLOSED');
        }
        break;
      }
      case 'clyse_downstream': {
        const alert = resolveThresholdRef(rule.alert_threshold_ref, thresholds) ?? baseNode.alert_level_mAOD;
        const isDiverting = Boolean(coupledState[rule.coupled_rule]);
        if (isMissingStage) {
          status = 'NO_DATA';
        } else {
          status = (isNum(alert) && isNum(stage) && stage >= alert) ? 'ALERT' : (isDiverting ? 'DIVERTING' : 'SECURE');
        }
        break;
      }
      case 'tidal_estuary': {
        const inlandStage = stageByNodeId[rule.inland_node_id];
        const alert = resolveThresholdRef(rule.alert_threshold_ref, thresholds) ?? baseNode.alert_level_mAOD;
        const isTideLocked = !isMissingStage && isNum(stage) && isNum(inlandStage) ? stage >= inlandStage : false;
        dynamicFields.inland_stage_mAOD = isNum(inlandStage) ? inlandStage : null;
        dynamicFields.is_tide_locked = isTideLocked;
        if (isMissingStage) {
          status = 'NO_DATA';
        } else {
          status = (isNum(alert) && isNum(stage) && stage >= alert) ? 'ALERT' : (isTideLocked ? 'SLACK_RESTRICTED' : 'SECURE');
        }
        break;
      }
      case 'tidal_inland': {
        const seaStage = stageByNodeId[rule.sea_node_id];
        const alert = resolveThresholdRef(rule.alert_threshold_ref, thresholds) ?? baseNode.alert_level_mAOD;
        const isTideLocked = !isMissingStage && isNum(stage) && isNum(seaStage) ? seaStage >= stage : false;
        dynamicFields.sea_stage_mAOD = isNum(seaStage) ? seaStage : null;
        dynamicFields.is_tide_locked = isTideLocked;
        if (isMissingStage) {
          status = 'NO_DATA';
        } else {
          status = isTideLocked ? 'SLACK_RESTRICTED' : ((isNum(alert) && isNum(stage) && stage >= alert) ? 'ALERT' : 'SECURE');
        }
        break;
      }
      case 'alert_threshold_local': {
        const localAlert = baseNode.alert_level_local;
        if (isMissingStage) {
          status = 'NO_DATA';
        } else {
          status = (isNum(stageLocal) && isNum(localAlert) && stageLocal >= localAlert)
            ? 'ALERT'
            : 'SECURE';
        }
        break;
      }
      case 'alert_threshold':
      default: {
        if (isMissingStage) {
          status = 'NO_DATA';
        } else if (isRel) {
          const localAlert = baseNode.alert_level_local;
          status = (isNum(stageLocal) && isNum(localAlert) && stageLocal >= localAlert)
            ? 'ALERT'
            : 'SECURE';
        } else {
          const alert = rule.alert_threshold_ref
            ? (resolveThresholdRef(rule.alert_threshold_ref, thresholds) ?? baseNode.alert_level_mAOD)
            : baseNode.alert_level_mAOD;
          status = (isNum(stage) && isNum(alert) && stage >= alert) ? 'ALERT' : 'SECURE';
        }
        break;
      }
    }

    const nodeReadings = getStationReadingsFromMeasures(safeMeasures, baseNode.id, registry);
    let nodeTrajectory = computeTrajectoryMetrics(nodeReadings, {
      stationId: baseNode.id,
      nowMs: evalNowMs,
      stageMAOD: stage,
      stageLocalM: stageLocal,
      registry
    });
    const sensorAnomaly = topologySensorIntegrity.anomalies[baseNode.id] || null;
    if (sensorAnomaly && nodeTrajectory) {
      nodeTrajectory = {
        ...nodeTrajectory,
        suppressed: true,
        suppression_reason: 'SENSOR_ANOMALY',
        regime: 'SUPPRESSED',
        label: 'Trend forecasts paused (gauge reading check)',
        short_label: 'Trend forecasts paused',
        detail: sensorAnomaly.message || 'Trend forecasts paused while gauge reading is checked.',
        rate_m_per_hr: null,
        rate_cm_per_hr: null,
        prior_rate_cm_per_hr: null,
        inflection_cm_per_hr: null,
        runway: null
      };
    }
    const regNode = registry[baseNode.id] || {};

    return {
      ...baseNode,
      gauge_id: baseNode.id,
      stage_mAOD: stage,
      ...(isRel ? { stage_local: stageLocal } : {}),
      max_on_record_mAOD: regNode.max_on_record_mAOD ?? null,
      max_on_record_local_m: regNode.max_on_record_local_m ?? null,
      max_on_record_at: regNode.max_on_record_at ?? null,
      sensor_anomaly: sensorAnomaly,
      status,
      ...(nodeDef.overrides || {}),
      ...dynamicFields,
      trajectory: nodeTrajectory,
      telemetry_source: mode === 'replay'
        ? (hasLiveTelemetry(baseNode.id) ? 'replay' : 'no_data')
        : (hasLiveTelemetry(baseNode.id) ? 'live' : 'cached_fallback'),
      provenance: regNode.provenance || baseNode.provenance || null
    };
  });

  const trajectorySummary = computeAllStationTrajectories(safeMeasures, {
    nowMs: evalNowMs,
    registry,
    sensorIntegrity: topologySensorIntegrity
  });
  for (const n of nodes) {
    if (n && n.trajectory) {
      trajectorySummary.stations[n.id] = n.trajectory;
    }
  }

  const edges = configEdges.map(edgeDef => {
    const rule = edgeDef.flow_rule || { type: 'always_active' };
    let flow_active = Boolean(edgeDef.default_flow_active ?? true);

    switch (rule.type) {
      case 'always_active':
        flow_active = true;
        break;
      case 'stage_gte_threshold': {
        const targetId = rule.node_id || edgeDef.from;
        const targetStage = stageByNodeId[targetId];
        const threshold = resolveThresholdRef(rule.threshold_ref, thresholds);
        flow_active = isNum(threshold)
          ? (isNum(targetStage) && targetStage >= threshold)
          : (allowNullStages ? false : Boolean(edgeDef.default_flow_active ?? false));
        break;
      }
      case 'stage_lt_threshold': {
        const targetId = rule.node_id || edgeDef.from;
        const targetStage = stageByNodeId[targetId];
        const threshold = resolveThresholdRef(rule.threshold_ref, thresholds);
        flow_active = isNum(threshold)
          ? (isNum(targetStage) && targetStage < threshold)
          : (allowNullStages ? false : Boolean(edgeDef.default_flow_active ?? true));
        break;
      }
      case 'head_gradient': {
        const upId = rule.upstream_node_id || edgeDef.from;
        const downId = rule.downstream_node_id || edgeDef.to;
        const upStage = stageByNodeId[upId];
        const downStage = stageByNodeId[downId];
        flow_active = isNum(upStage) && isNum(downStage) && upStage > downStage;
        break;
      }
      case 'coupled_rule':
        flow_active = Boolean(coupledState[rule.rule_id]);
        break;
      default:
        flow_active = Boolean(edgeDef.default_flow_active ?? true);
        break;
    }

    return {
      from: edgeDef.from,
      to: edgeDef.to,
      type: edgeDef.type,
      flow_active,
      ...(edgeDef.penning_drawdown_exempt ? { penning_drawdown_exempt: true } : {})
    };
  });

  return {
    status: 'ok',
    mode,
    catchment_id: safeConfig.catchment_id || 'somerset',
    updated_at: safeOptions.updatedAt || (mode === 'replay' && Number.isFinite(evalNowMs) ? new Date(evalNowMs).toISOString() : new Date().toISOString()),
    chains: configChains.map(c => ({ ...c, nodes: Array.isArray(c.nodes) ? [...c.nodes] : [] })),
    nodes,
    edges,
    trajectories: trajectorySummary.stations,
    huish_cutoff_margin: trajectorySummary.huish_cutoff_margin,
    monks_clyse_headroom: trajectorySummary.monks_clyse_headroom,
    sensor_integrity: topologySensorIntegrity,
    sowy_corroboration: mode === 'replay' ? null : (safeOptions.sowyCorroboration || null),
    flanking_polders: configFlankingPolders.map(p => ({
      ...p,
      choke_point_nodes: Array.isArray(p.choke_point_nodes) ? [...p.choke_point_nodes] : [],
      pumping_stations: Array.isArray(p.pumping_stations) ? [...p.pumping_stations] : []
    }))
  };
}

/**
 * Pre-Overtopping 30cm Warning Alert Thresholds (mAOD)
 */
export const PRE_OVERTOPPING_THRESHOLDS = {
  HOOKBRIDGE_ALERT_MAOD: HYDRO_THRESHOLDS.HOOKBRIDGE.ALERT_MAOD, // 30cm below 7.45m crest
  BALTMOOR_ALERT_MAOD: HYDRO_THRESHOLDS.BALTMOOR.ALERT_MAOD     // 30cm below 7.80m crest
};

/**
 * Canonical Seasonal Pumping Station Regimes & Operational Thresholds (mAOD) [RULE-SSOT-01]
 * Source: Environment Agency Somerset Levels & Moors Trigger Point Plan (OGL v3.0)
 */
export const CANONICAL_PUMP_THRESHOLDS = Object.freeze({
  currymoor_ps: Object.freeze({
    summer: Object.freeze({
      lead: HYDRO_THRESHOLDS.CURRY_MOOR.LEAD_PUMP_SUMMER,
      duty: HYDRO_THRESHOLDS.CURRY_MOOR.DUTY_PUMP_SUMMER,
      mobile_order: HYDRO_THRESHOLDS.CURRY_MOOR.MOBILE_ORDERED_MAOD,
      mobile_active: HYDRO_THRESHOLDS.CURRY_MOOR.MOBILE_ACTIVE_MAOD,
      critical_spill: HYDRO_THRESHOLDS.CURRY_MOOR.CRITICAL_SPILL_MAOD
    }),
    winter: Object.freeze({
      lead: HYDRO_THRESHOLDS.CURRY_MOOR.LEAD_PUMP_WINTER,
      duty: HYDRO_THRESHOLDS.CURRY_MOOR.DUTY_PUMP_WINTER,
      mobile_order: HYDRO_THRESHOLDS.CURRY_MOOR.MOBILE_ORDERED_MAOD,
      mobile_active: HYDRO_THRESHOLDS.CURRY_MOOR.MOBILE_ACTIVE_MAOD,
      critical_spill: HYDRO_THRESHOLDS.CURRY_MOOR.CRITICAL_SPILL_MAOD
    })
  }),
  stanmoor_ps: Object.freeze({
    summer: Object.freeze({
      lead: HYDRO_THRESHOLDS.STANMOOR.LEAD_PUMP_SUMMER,
      duty: HYDRO_THRESHOLDS.STANMOOR.DUTY_PUMP_SUMMER,
      mobile_order: HYDRO_THRESHOLDS.STANMOOR.MOBILE_ORDERED_MAOD,
      mobile_active: HYDRO_THRESHOLDS.STANMOOR.MOBILE_ACTIVE_MAOD,
      critical_spill: HYDRO_THRESHOLDS.STANMOOR.CRITICAL_SPILL_MAOD
    }),
    winter: Object.freeze({
      lead: HYDRO_THRESHOLDS.STANMOOR.LEAD_PUMP_WINTER,
      duty: HYDRO_THRESHOLDS.STANMOOR.DUTY_PUMP_WINTER,
      mobile_order: HYDRO_THRESHOLDS.STANMOOR.MOBILE_ORDERED_MAOD,
      mobile_active: HYDRO_THRESHOLDS.STANMOOR.MOBILE_ACTIVE_MAOD,
      critical_spill: HYDRO_THRESHOLDS.STANMOOR.CRITICAL_SPILL_MAOD
    })
  }),
  saltmoor_ps: Object.freeze({
    summer: Object.freeze({
      lead: HYDRO_THRESHOLDS.NORTHMOOR.LEAD_PUMP_SUMMER,
      duty: HYDRO_THRESHOLDS.NORTHMOOR.DUTY_PUMP_SUMMER,
      mobile_order: HYDRO_THRESHOLDS.NORTHMOOR.MOBILE_ORDERED_MAOD,
      mobile_active: HYDRO_THRESHOLDS.NORTHMOOR.MOBILE_ACTIVE_MAOD,
      critical_spill: HYDRO_THRESHOLDS.NORTHMOOR.CRITICAL_SPILL_MAOD
    }),
    winter: Object.freeze({
      lead: HYDRO_THRESHOLDS.NORTHMOOR.LEAD_PUMP_WINTER,
      duty: HYDRO_THRESHOLDS.NORTHMOOR.DUTY_PUMP_WINTER,
      mobile_order: HYDRO_THRESHOLDS.NORTHMOOR.MOBILE_ORDERED_MAOD,
      mobile_active: HYDRO_THRESHOLDS.NORTHMOOR.MOBILE_ACTIVE_MAOD,
      critical_spill: HYDRO_THRESHOLDS.NORTHMOOR.CRITICAL_SPILL_MAOD
    })
  }),
  northmoor_ps: Object.freeze({
    summer: Object.freeze({ lead: 4.10, duty: 4.30, mobile_order: 4.80, mobile_active: 5.20, critical_spill: 7.80 }),
    winter: Object.freeze({ lead: 3.50, duty: 3.80, mobile_order: 4.80, mobile_active: 5.20, critical_spill: 7.80 })
  }),
  dunball_mobile_ps: Object.freeze({
    summer: Object.freeze({ lead: 3.10, duty: 3.30, mobile_order: 3.50, mobile_active: 3.70, critical_spill: 4.10 }),
    winter: Object.freeze({ lead: 2.80, duty: 3.10, mobile_order: 3.30, mobile_active: 3.50, critical_spill: 3.80 })
  })
});

/**
 * Canonical Physical Hysteresis Deadbands (m) [RULE-SSOT-01]
 * Directional deadbands (delta) preventing high-frequency sensor noise flapping.
 */
export const HYDRO_DEADBANDS = {
  weir_crest: 0.03,    // 3cm weir crest overtopping exit
  pre_spill: 0.05,     // 5cm approaching buffer exit
  polder_pump: 0.05,   // 5cm pumping station deactivation
  road_crown: 0.03,    // 3cm road inundation clearance exit
  road_caution: 0.05,  // 5cm road caution margin exit
  inter_moor: 0.03,    // 3cm Cuts Road cascade cessation
  clyse_head: 0.05,    // 5cm dual-gauge differential head (exceeds 2-sigma combined sensor noise)
  reverse_lock: 0.10,  // 10cm reverse head deadband preventing baseflow flapping
  tidal_flap: 0.05,    // 5cm sea flap cracking head differential
  river_gauge: 0.05    // 5cm in-channel typical-high clearance
};

/**
 * Sanitizes and validates stage values against plausibility bounds (-8.0m to 100.0m AOD / ASD) (SEC-06).
 * Accommodates Bristol Channel spring low tides (e.g., Hinkley Point down to ~-6.3m AOD)
 * and upper Tone catchment gauges (e.g., Greenham ~76m AOD) while rejecting EA fault sentinels (-99, 244514).
 */
export function sanitizeStageValue(val) {
  if (val === null || val === undefined || typeof val !== 'number' || !Number.isFinite(val)) {
    return null;
  }
  if (val < STAGE_PLAUSIBILITY_MIN_M || val > STAGE_PLAUSIBILITY_MAX_M) {
    return null; // Out of bounds telemetry outlier
  }
  return val;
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
 * Canonical Environment Agency Flood Alert & Warning Areas Catalog [RULE-SSOT-01]
 * Authoritative Single Source of Truth for Somerset Catchment Target Areas
 * Source: UK Environment Agency Flood Monitoring Service (Open Government Licence v3.0)
 */
export const EA_FLOOD_AREA_CATALOG = Object.freeze({
  // ==========================================
  // Broad Flood Alert Areas (Severity Level 3)
  // ==========================================
  '112WAFTPM': Object.freeze({
    notation: '112WAFTPM',
    type: 'FLOOD_ALERT_AREA',
    name: 'Lower Tone and Parrett Moors',
    description: 'Lower Tone and Parrett Moors including Curry Moor, Hay Moor, North Moor, Salt Moor, Stan Moor and West Moor.',
    catchment: 'tone_parrett',
    primary_gauges: Object.freeze(['52118', '52127', '52158', '52159']),
    associated_roads: Object.freeze(['cuts_road', 'new_road_curry', 'stan_moor_road', 'moorland_new_cut_road'])
  }),
  '112WAFYPM': Object.freeze({
    notation: '112WAFYPM',
    type: 'FLOOD_ALERT_AREA',
    name: 'River Yeo and River Parrett Moors around Muchelney and Thorney',
    description: 'River Yeo and River Parrett Moors including Muchelney, Thorney and surrounding agricultural lowlands.',
    catchment: 'yeo_parrett',
    primary_gauges: Object.freeze(['52120', '52153', '52119']),
    associated_roads: Object.freeze(['muchelney_access', 'bicknells_bridge_access'])
  }),
  '112WAFYPL': Object.freeze({
    notation: '112WAFYPL',
    type: 'FLOOD_ALERT_AREA',
    name: 'River Yeo and Parrett, The Levels',
    description: "River Yeo, River Parrett, King's Sedgemoor Drain, and River Sowy across the Somerset Levels and Moors.",
    catchment: 'levels_general',
    primary_gauges: Object.freeze(['52127', '52159', '52233', '52125', '52157', 'E9531']),
    associated_roads: Object.freeze(['cuts_road', 'new_road_curry', 'beer_wall_a372'])
  }),
  '112WAFYPY': Object.freeze({
    notation: '112WAFYPY',
    type: 'FLOOD_ALERT_AREA',
    name: 'River Yeo and Parrett, Yeovilton to Huish Episcopi',
    description: 'River Yeo and River Parrett valley corridor from Yeovilton downstream to Huish Episcopi.',
    catchment: 'yeo',
    primary_gauges: Object.freeze(['52112', '52120']),
    associated_roads: Object.freeze(['muchelney_access'])
  }),
  '112WAFYPU': Object.freeze({
    notation: '112WAFYPU',
    type: 'FLOOD_ALERT_AREA',
    name: 'River Yeo and Parrett, Upper Reaches',
    description: 'Upper reaches of the River Yeo, River Parrett, and River Cary feeding into the Somerset Levels.',
    catchment: 'yeo_parrett',
    primary_gauges: Object.freeze(['52116', '52119', '52120']),
    associated_roads: Object.freeze([])
  }),
  '112WAFTSSR': Object.freeze({
    notation: '112WAFTSSR',
    type: 'FLOOD_ALERT_AREA',
    name: 'South Somerset Rivers, Upper Reaches',
    description: 'Upper River Parrett and River Isle including Chiselborough, Isle Brewers, Fivehead, and Ilford Bridges.',
    catchment: 'parrett_isle',
    primary_gauges: Object.freeze(['52116', '52119', '52115', '52114', '52153']),
    associated_roads: Object.freeze([])
  }),
  '112WAFTSES': Object.freeze({
    notation: '112WAFTSES',
    type: 'FLOOD_ALERT_AREA',
    name: 'South East Somerset Rivers, Upper Reaches',
    description: 'Upper River Yeo, River Cam, River Wriggle, Barwick Stream, and West Coker Stream feeding into Huish Episcopi.',
    catchment: 'yeo',
    primary_gauges: Object.freeze(['52121', '52130', '52117', '52113', '52112', '52120']),
    associated_roads: Object.freeze([])
  }),
  '112WAFRTC': Object.freeze({
    notation: '112WAFRTC',
    type: 'FLOOD_ALERT_AREA',
    name: 'River Tone catchment',
    description: 'River Tone, Hillfarrance Brook, and Halsewater Stream through Taunton downstream toward Hookbridge.',
    catchment: 'tone',
    primary_gauges: Object.freeze(['52111', '52162', '52118']),
    associated_roads: Object.freeze([])
  }),
  '112WAFTESR': Object.freeze({
    notation: '112WAFTESR',
    type: 'FLOOD_ALERT_AREA',
    name: 'East Somerset Rivers (River Brue & River Sheppey)',
    description: 'River Brue, River Sheppey, North Drain, and South Drain (Glastonbury, Meare, Westhay, Bruton) adjacent to the East Levels.',
    catchment: 'brue_sheppey',
    is_monitored_catchment: false,
    monitoring_status: 'UNMONITORED_CATCHMENT',
    monitoring_note: 'River Brue & Sheppey gauges not yet tracked on this dashboard',
    primary_gauges: Object.freeze([]),
    associated_roads: Object.freeze([])
  }),
  '112WAFYPB': Object.freeze({
    notation: '112WAFYPB',
    type: 'FLOOD_ALERT_AREA',
    name: 'River Yeo and Parrett, Bridgwater to the Coast',
    description: "Lower River Parrett and King's Sedgemoor Drain from Bridgwater to Dunball and the Bristol Channel coast.",
    catchment: 'parrett_estuary',
    primary_gauges: Object.freeze(['52124', '52163', 'E9094']),
    associated_roads: Object.freeze([])
  }),
  '112WAFBCR': Object.freeze({
    notation: '112WAFBCR',
    type: 'FLOOD_ALERT_AREA',
    name: 'Bridgwater, Cannington and Combwich rivers',
    description: 'Huntworth Business Park Rhyne, Stockmoor Rhyne, Hamp Brook, Durleigh Brook, Cannington Brook, and Combwich Brook.',
    catchment: 'parrett_estuary',
    primary_gauges: Object.freeze(['52124', '52163']),
    associated_roads: Object.freeze([])
  }),
  '112WATSOM3': Object.freeze({
    notation: '112WATSOM3',
    type: 'FLOOD_ALERT_AREA',
    name: 'Somerset coast at Minehead, Bridgwater, Burnham-on-Sea and Uphill to Kingston Seymour',
    description: 'Bristol Channel coastal flood alert covering Bridgwater Bay, Dunball, and the Parrett Estuary coast.',
    catchment: 'parrett_estuary',
    primary_gauges: Object.freeze(['52163', '52124']),
    associated_roads: Object.freeze([])
  }),

  // ============================================
  // Specific Flood Warning Areas (Severity 2 / 1)
  // ============================================
  '112FWFCUR10A': Object.freeze({
    notation: '112FWFCUR10A',
    type: 'FLOOD_WARNING_AREA',
    name: 'Curry Moor and Hay Moor',
    description: 'Curry Moor and Hay Moor including Cuts Road and New Road.',
    catchment: 'tone',
    primary_gauges: Object.freeze(['52118', '52127']),
    associated_roads: Object.freeze(['cuts_road', 'new_road_curry'])
  }),
  '112FWFEAS10A': Object.freeze({
    notation: '112FWFEAS10A',
    type: 'FLOOD_WARNING_AREA',
    name: 'A361 East Lyng to Burrowbridge',
    description: 'A361 regional corridor between East Lyng and Burrowbridge.',
    catchment: 'tone_parrett',
    primary_gauges: Object.freeze(['52158', '52127']),
    associated_roads: Object.freeze(['a361_burrowbridge'])
  }),
  '112FWFSAL10A': Object.freeze({
    notation: '112FWFSAL10A',
    type: 'FLOOD_WARNING_AREA',
    name: 'Salt Moor and North Moor',
    description: 'Salt Moor and North Moor including Moorland and Fordgate.',
    catchment: 'parrett',
    primary_gauges: Object.freeze(['52158', '52159']),
    associated_roads: Object.freeze(['moorland_new_cut_road'])
  }),
  '112FWFSTA10A': Object.freeze({
    notation: '112FWFSTA10A',
    type: 'FLOOD_WARNING_AREA',
    name: 'Stan Moor (Athelney and Curload)',
    description: 'Stan Moor including Stan Moor Road near Curload and Athelney.',
    catchment: 'tone',
    primary_gauges: Object.freeze(['52118', '52127']),
    associated_roads: Object.freeze(['stan_moor_road'])
  }),
  '112FWFMTM10A': Object.freeze({
    notation: '112FWFMTM10A',
    type: 'FLOOD_WARNING_AREA',
    name: 'Muchelney, Thorney and surrounding properties',
    description: 'Properties and roads in Muchelney and Thorney.',
    catchment: 'yeo_parrett',
    primary_gauges: Object.freeze(['52120', '52119']),
    associated_roads: Object.freeze(['muchelney_access', 'bicknells_bridge_access'])
  }),
  '112FWTBRI03': Object.freeze({
    notation: '112FWTBRI03',
    type: 'FLOOD_WARNING_AREA',
    name: 'Tidal Parrett at Burrowbridge, Stathe and Moorland',
    description: 'Tidal River Parrett downstream from Oath Lock through Burrowbridge to Moorland.',
    catchment: 'parrett',
    primary_gauges: Object.freeze(['52125', '52158', '52124']),
    associated_roads: Object.freeze(['a361_burrowbridge'])
  }),
  '112FWTCOM02': Object.freeze({
    notation: '112FWTCOM02',
    type: 'FLOOD_WARNING_AREA',
    name: 'Dunball Reach and Combwich on Parrett Estuary',
    description: 'Tidal flood warning zone around Dunball Sluice and Combwich wharf.',
    catchment: 'parrett_estuary',
    primary_gauges: Object.freeze(['52163', 'E9094']),
    associated_roads: Object.freeze([])
  }),
  '112FWFPAR20A': Object.freeze({
    notation: '112FWFPAR20A',
    type: 'FLOOD_WARNING_AREA',
    name: 'Upper River Parrett from South Petherton to Langport',
    description: "Upper River Parrett corridor upstream of Monk's Leaze Clyse.",
    catchment: 'parrett',
    primary_gauges: Object.freeze(['52116', '52119']),
    associated_roads: Object.freeze([])
  }),
  '112FWFPAR30A': Object.freeze({
    notation: '112FWFPAR30A',
    type: 'FLOOD_WARNING_AREA',
    name: 'River Parrett at Langport and Westover Trading Estate',
    description: 'Langport town bridge and Westover commercial area.',
    catchment: 'parrett',
    primary_gauges: Object.freeze(['52119', '52233']),
    associated_roads: Object.freeze([])
  }),
  '112FWFTON30A': Object.freeze({
    notation: '112FWFTON30A',
    type: 'FLOOD_WARNING_AREA',
    name: 'River Tone from Taunton to Ham (Bathpool, Ham)',
    description: 'River Tone downstream of Taunton including Bathpool outfall.',
    catchment: 'tone',
    primary_gauges: Object.freeze(['52111', '52162', '52118']),
    associated_roads: Object.freeze([])
  })
});

/**
 * Canonical Network Asset Definitions [RULE-ENT-01] [RULE-TAX-06]
 * Structured canonical definitions covering all 6 physical asset classes.
 */
const GAUGE_ASSET_CATCHMENT_META = Object.freeze({
  '52108': Object.freeze({ catchment_id: 'tone', driving_rainfall_zones: Object.freeze(['tone_upland']) }),
  '52109': Object.freeze({ catchment_id: 'tone', driving_rainfall_zones: Object.freeze(['tone_upland']) }),
  '52111': Object.freeze({ catchment_id: 'tone', driving_rainfall_zones: Object.freeze(['tone_upland']) }),
  '52162': Object.freeze({ catchment_id: 'tone', driving_rainfall_zones: Object.freeze(['tone_upland']) }),
  '52116': Object.freeze({ catchment_id: 'parrett', driving_rainfall_zones: Object.freeze(['parrett_upland']) }),
  '52119': Object.freeze({ catchment_id: 'parrett', driving_rainfall_zones: Object.freeze(['parrett_upland']) }),
  '52125': Object.freeze({ catchment_id: 'parrett', driving_rainfall_zones: Object.freeze(['parrett_upland', 'moors_lowland']) }),
  '52120': Object.freeze({ catchment_id: 'yeo_isle', driving_rainfall_zones: Object.freeze(['parrett_upland']) }),
  '52121': Object.freeze({ catchment_id: 'yeo_isle', driving_rainfall_zones: Object.freeze(['parrett_upland']) }),
  '52117': Object.freeze({ catchment_id: 'yeo_isle', driving_rainfall_zones: Object.freeze(['parrett_upland']) }),
  '52112': Object.freeze({ catchment_id: 'yeo_isle', driving_rainfall_zones: Object.freeze(['parrett_upland']) }),
  '52113': Object.freeze({ catchment_id: 'yeo_isle', driving_rainfall_zones: Object.freeze(['parrett_upland']) }),
  '52130': Object.freeze({ catchment_id: 'yeo_isle', driving_rainfall_zones: Object.freeze(['parrett_upland']) }),
  '52153': Object.freeze({ catchment_id: 'yeo_isle', driving_rainfall_zones: Object.freeze(['isle_upland']) }),
  '52115': Object.freeze({ catchment_id: 'yeo_isle', driving_rainfall_zones: Object.freeze(['isle_upland']) }),
  '52114': Object.freeze({ catchment_id: 'yeo_isle', driving_rainfall_zones: Object.freeze(['isle_upland']) }),
  '52124': Object.freeze({ catchment_id: 'estuary', driving_rainfall_zones: Object.freeze(['parrett_upland', 'tone_upland', 'moors_lowland']) }),
  'E9531': Object.freeze({ catchment_id: 'sowy_ksd', driving_rainfall_zones: Object.freeze(['moors_lowland', 'parrett_upland']) })
});

export const ASSET_DEFINITIONS = Object.freeze({
  // --- 1. ROADS ---
  cuts_road: Object.freeze({
    asset_type: 'road',
    asset_id: 'cuts_road',
    name: 'Cuts Road / Cutts Road (East Lyng ↔ Athelney)',
    aliases: Object.freeze(['Cutts Road']),
    catchment_id: 'tone',
    driving_rainfall_zones: Object.freeze(['tone_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: '52127',
    crown_elevation_mAOD: 7.35,
    caution_elevation_mAOD: 7.00,
    deadband_crown: HYDRO_DEADBANDS.road_crown,
    deadband_caution: HYDRO_DEADBANDS.road_caution,
    corridor_type: 'Polder Overflow Crossing',
    driving_station_label: 'Curry Moor Basin (52127)',
    ea_warning_target_area: '112FWFCUR10A',
    ea_target_area_name: 'Curry Moor and Hay Moor',
    survey_tier: 'TIER_1_SURVEYED',
    survey_label: '📐 SURVEYED CIVIL GEOMETRY',
    survey_tooltip: 'Concrete spillway relief crest surveyed at 7.35m AOD.',
    camera_id: 'athelney_cuts_rd',
    cam_url: 'https://thecfh.org/parretttonewsom.php#athelneyspillway',
    cam_label: 'Check Live Camera (Carriageway & Spillway) ↗',
    station_url: 'https://check-for-flooding.service.gov.uk/station/3064'
  }),
  muchelney_access: Object.freeze({
    asset_type: 'road',
    asset_id: 'muchelney_access',
    name: 'Muchelney Spine Road (Langport / Huish Episcopi ↔ Muchelney)',
    catchment_id: 'yeo_isle',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'isle_upland']),
    tidal_boundary_station: '52163',
    primary_station: '52152',
    // [RULE-THRESH-01] EA Flood Warning 112WAFYPM ties road flooding around Muchelney
    // (Langport–Muchelney >7.30m, Long Load >7.86m, Thorney >7.93m, Drayton Law Lane >8.80m AOD)
    // to Longload Main Drain at Huish Episcopi PS (EA 52152, RLOI 3379, datum +5.00m ODN,
    // typicalRange 5.94m–7.06m AOD, GOV.UK alertThreshold 6.90m AOD), verified against Jan–Feb 2026
    // Storm Chandra closures (52152 rose to 7.99–8.63m AOD while Law Lane 8.80m stayed open).
    crown_elevation_mAOD: 7.30,
    caution_elevation_mAOD: 6.90,
    deadband_crown: HYDRO_DEADBANDS.road_crown,
    deadband_caution: HYDRO_DEADBANDS.road_caution,
    corridor_type: 'Community Lifeline Spine',
    driving_station_label: 'Longload Main Drain @ Huish PS (52152)',
    ea_warning_target_area: '112FWFMTM10A',
    ea_target_area_name: 'Muchelney, Thorney and surrounding properties',
    survey_tier: 'TIER_2_TRIGGER_PLAN',
    survey_label: '⚠️ TRIGGER PROTOCOL (PENDING SURVEY)',
    survey_tooltip: 'EA Flood Warning 112WAFYPM sets Langport–Muchelney flooding at 7.30m AOD on Longload Main Drain (52152, RLOI 3379); 6.90m caution matches GOV.UK Station 3379 Alert level. Other 52152 approaches: Long Load 7.86m, Thorney 7.93m, raised Drayton Law Lane 8.80m.',
    camera_id: 'huish_episcopi',
    cam_url: 'https://thecfh.org/parretttonewsom.php#huish',
    cam_label: 'Check Live Camera (Huish PS Intake) ↗',
    station_url: 'https://check-for-flooding.service.gov.uk/station/3379'
  }),
  beer_wall_a372: Object.freeze({
    asset_type: 'road',
    asset_id: 'beer_wall_a372',
    name: 'A372 at Beer Wall / Greylake (Aller ↔ Othery)',
    catchment_id: 'sowy_ksd',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: '52157',
    crown_elevation_mAOD: 8.00, // ⚠️ PENDING AS-BUILT HIGHWAYS SURVEY (>8.00m AOD)
    caution_elevation_mAOD: 7.30, // Culvert relief activation threshold into 4 box culverts
    deadband_crown: HYDRO_DEADBANDS.road_crown,
    deadband_caution: HYDRO_DEADBANDS.road_caution,
    corridor_type: 'Engineered Culvert Crossing',
    driving_station_label: 'River Sowy @ Beerwall (52157)',
    ea_warning_target_area: '112WAFYPL',
    ea_target_area_name: "River Yeo and Parrett, The Levels (incl. River Sowy & KSD)",
    survey_tier: 'TIER_1_WEIR_PENDING_SURVEY_CROWN',
    survey_label: '⚠️ PENDING AS-BUILT SURVEY',
    survey_tooltip: 'Weir surveyed 7.30m; Carriageway Crown Pending As-Built Survey (>8.00m AOD).',
    station_url: 'https://check-for-flooding.service.gov.uk/station/3067'
  }),
  new_road_curry: Object.freeze({
    asset_type: 'road',
    asset_id: 'new_road_curry',
    name: 'New Road (West Lyng ↔ North Curry)',
    catchment_id: 'tone',
    driving_rainfall_zones: Object.freeze(['tone_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: '52127',
    crown_elevation_mAOD: 7.10, // ⚠️ PENDING TOPOGRAPHIC SURVEY (Council gate closure stage)
    caution_elevation_mAOD: 6.20,
    deadband_crown: HYDRO_DEADBANDS.road_crown,
    deadband_caution: HYDRO_DEADBANDS.road_caution,
    corridor_type: 'Moor Basin Highway',
    driving_station_label: 'Curry Moor Basin (52127)',
    ea_warning_target_area: '112FWFCUR10A',
    ea_target_area_name: 'Curry Moor and Hay Moor',
    survey_tier: 'TIER_2_TRIGGER_PLAN',
    survey_label: '⚠️ TRIGGER PROTOCOL (PENDING SURVEY)',
    survey_tooltip: 'Correlated to EA Moor stage and Somerset Council emergency gate closure triggers. Topographic road survey pending.',
    station_url: 'https://check-for-flooding.service.gov.uk/station/3064'
  }),
  a361_burrowbridge: Object.freeze({
    asset_type: 'road',
    asset_id: 'a361_burrowbridge',
    name: 'A361 Corridor (East Lyng ↔ Burrowbridge)',
    catchment_id: 'parrett',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'tone_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: '52158', // Baltmoor Wall / River Parrett at Burrowbridge
    secondary_station: '52127', // Curry Moor cascade
    crown_elevation_mAOD: 7.80, // ⚠️ PENDING AS-BUILT HIGHWAYS SURVEY (Baltmoor levee overtopping)
    caution_elevation_mAOD: 7.35, // Athelney cascade
    deadband_crown: HYDRO_DEADBANDS.road_crown,
    deadband_caution: HYDRO_DEADBANDS.road_caution,
    corridor_type: 'Strategic Regional Arterial',
    driving_station_label: 'Baltmoor (52158) & Curry Moor (52127)',
    ea_warning_target_area: '112FWFEAS10A',
    ea_target_area_name: 'A361 East Lyng to Burrowbridge',
    survey_tier: 'TIER_2_TRIGGER_PLAN',
    survey_label: '⚠️ TRIGGER PROTOCOL (PENDING SURVEY)',
    survey_tooltip: 'Correlated to Baltmoor levee and Curry Moor cascade triggers. As-built highways survey pending.',
    station_url: 'https://check-for-flooding.service.gov.uk/station/3400'
  }),
  bicknells_bridge_access: Object.freeze({
    asset_type: 'road',
    asset_id: 'bicknells_bridge_access',
    name: "Bicknell's Bridge & Huish Level (Langport ↔ Muchelney)",
    catchment_id: 'yeo_isle',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'isle_upland']),
    tidal_boundary_station: '52163',
    primary_station: '52120',
    crown_elevation_mAOD: null,
    caution_elevation_mAOD: null,
    deadband_crown: HYDRO_DEADBANDS.road_crown,
    deadband_caution: HYDRO_DEADBANDS.road_caution,
    corridor_type: 'Lowland Rural Connector',
    driving_station_label: 'River Yeo @ Huish (52120)',
    ea_warning_target_area: '112FWFMTM10A',
    ea_target_area_name: 'Muchelney, Thorney and surrounding properties',
    survey_tier: 'UNSURVEYED',
    survey_label: '⚠️ Pending Topographic Survey',
    survey_tooltip: '⚠️ Pending Topographic Survey: Approach road elevations at Bicknell\'s Bridge are not published in primary engineering surveys; unverified empirical thresholds (7.00m/7.30m AOD) sat inside normal River Yeo winter flow (52120 typicalRange 6.44m–8.48m AOD). River-stage triggers are disabled; road caution is driven by official EA Flood Warning 112FWFMTM10A.',
    station_url: 'https://check-for-flooding.service.gov.uk/station/3071'
  }),
  moorland_new_cut_road: Object.freeze({
    asset_type: 'road',
    asset_id: 'moorland_new_cut_road',
    name: 'New Cut & Moorland Access (Northmoor Polder)',
    catchment_id: 'parrett',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'tone_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: '52159',
    crown_elevation_mAOD: 4.80, // ⚠️ PENDING TOPOGRAPHIC SURVEY (Deep storage retention)
    caution_elevation_mAOD: 3.80, // Basin alert stage
    deadband_crown: HYDRO_DEADBANDS.road_crown,
    deadband_caution: HYDRO_DEADBANDS.road_caution,
    corridor_type: 'Internal Polder Network',
    driving_station_label: 'Northmoor Basin (52159)',
    ea_warning_target_area: '112FWFSAL10A',
    ea_target_area_name: 'Salt Moor & North Moor',
    survey_tier: 'TIER_2_TRIGGER_PLAN',
    survey_label: '⚠️ TRIGGER PROTOCOL (PENDING SURVEY)',
    survey_tooltip: 'Internal polder road approaches pending topographic survey.',
    station_url: 'https://check-for-flooding.service.gov.uk/station/3415'
  }),
  stan_moor_road: Object.freeze({
    asset_type: 'road',
    asset_id: 'stan_moor_road',
    name: 'Stan Moor Road (Curload ↔ Athelney)',
    catchment_id: 'tone',
    driving_rainfall_zones: Object.freeze(['tone_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: '52118', // Hookbridge / River Tone (context gauge)
    secondary_station: '52127', // Curry Moor
    crown_elevation_mAOD: null,
    caution_elevation_mAOD: null,
    deadband_crown: HYDRO_DEADBANDS.road_crown,
    deadband_caution: HYDRO_DEADBANDS.road_caution,
    corridor_type: 'River Embankment Bank',
    driving_station_label: 'Hookbridge (52118) & Curry Moor (52127)',
    ea_warning_target_area: '112FWFSTA10A',
    ea_target_area_name: 'Stan Moor (Athelney & Curload)',
    survey_tier: 'UNSURVEYED',
    survey_label: '⚠️ Pending Topographic Survey',
    survey_tooltip: '⚠️ Pending Topographic Survey: Stan Moor Road sits inside the Stan Moor polder behind the River Tone floodbank; unverified Tone river-stage thresholds (7.15m/7.30m AOD) sat inside normal winter flow on 52118 (EA typicalRangeHigh 7.297m AOD). River-stage triggers are disabled; road caution is driven by official EA Flood Warning 112FWFSTA10A.',
    station_url: 'https://check-for-flooding.service.gov.uk/station/3073'
  }),

  // --- 2. SPILLWAYS ---
  hookbridge: Object.freeze({
    asset_type: 'spillway',
    asset_id: 'hookbridge',
    name: 'Hookbridge Spillway',
    catchment_id: 'tone',
    driving_rainfall_zones: Object.freeze(['tone_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: '52118',
    crest_elevation_mAOD: 7.45,
    pre_spill_elevation_mAOD: 7.30,
    spring_backwater_mAOD: 5.50,
    compound_fluvial_warning_mAOD: 6.40,
    deadband_crest: HYDRO_DEADBANDS.weir_crest,
    deadband_pre_spill: HYDRO_DEADBANDS.pre_spill
  }),
  baltmoor_wall: Object.freeze({
    asset_type: 'spillway',
    asset_id: 'baltmoor_wall',
    name: 'Baltmoor Wall Spillway',
    catchment_id: 'parrett',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'tone_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: '52158',
    crest_elevation_mAOD: 7.80,
    pre_spill_elevation_mAOD: 7.65,
    deadband_crest: HYDRO_DEADBANDS.weir_crest,
    deadband_pre_spill: HYDRO_DEADBANDS.pre_spill
  }),
  beer_wall: Object.freeze({
    asset_type: 'spillway',
    asset_id: 'beer_wall',
    name: 'Beer Wall Spillway & Box Culverts',
    catchment_id: 'sowy_ksd',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: '52157',
    crest_elevation_mAOD: 7.30,
    pre_spill_elevation_mAOD: 7.15,
    ksd_conveyance_mAOD: 6.00,
    in_channel_alert_mAOD: 4.20,
    deadband_crest: HYDRO_DEADBANDS.weir_crest,
    deadband_pre_spill: HYDRO_DEADBANDS.pre_spill
  }),
  allermoor_spillway: Object.freeze({
    asset_type: 'spillway',
    asset_id: 'allermoor_spillway',
    name: 'Allermoor Spillway',
    catchment_id: 'parrett',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'isle_upland']),
    tidal_boundary_station: '52163',
    primary_station: '52233',
    crest_elevation_mAOD: null,
    pre_spill_elevation_mAOD: null,
    proxy_trigger_mAOD: 7.50,
    curtails_tributary_pumps: true,
    driving_station_label: "River Parrett @ Monk's Leaze (52233)",
    ea_warning_target_area: '112WAFYPL',
    ea_target_area_name: 'River Yeo and Parrett, The Levels (incl. River Sowy & KSD)',
    survey_tier: 'UNSURVEYED',
    survey_label: '⚠️ Pending EA Asset Survey (Beasley\'s ~7.50m AOD Proxy)',
    survey_tooltip: '⚠️ Pending EA Asset Survey: Allermoor\'s own crest level is not published in primary public records. EA Somerset Levels guidance notes it operates at approximately the same Parrett stage as Beasley\'s Spillway (~7.50m AOD proxy), closing Monk\'s Leaze Clyse and curtailing upstream tributary pumps. Automated OVERTOPPING event triggers are disabled.',
    deadband_crest: HYDRO_DEADBANDS.weir_crest,
    deadband_pre_spill: HYDRO_DEADBANDS.pre_spill,
    station_url: 'https://environment.data.gov.uk/flood-monitoring/id/stations/52233.html'
  }),

  // --- 3. POLDERS ---
  curry_moor: Object.freeze({
    asset_type: 'polder',
    asset_id: 'curry_moor',
    name: 'Curry Moor Polder Basin',
    catchment_id: 'tone',
    driving_rainfall_zones: Object.freeze(['tone_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: '52127',
    floor_elevation_mAOD: HYDRO_THRESHOLDS.CURRY_MOOR.GROUND_MAOD,
    lead_pump_winter_mAOD: CANONICAL_PUMP_THRESHOLDS.currymoor_ps.winter.lead,
    lead_pump_summer_mAOD: CANONICAL_PUMP_THRESHOLDS.currymoor_ps.summer.lead,
    duty_pump_winter_mAOD: CANONICAL_PUMP_THRESHOLDS.currymoor_ps.winter.duty,
    duty_pump_summer_mAOD: CANONICAL_PUMP_THRESHOLDS.currymoor_ps.summer.duty,
    mobile_ordered_mAOD: CANONICAL_PUMP_THRESHOLDS.currymoor_ps.winter.mobile_order,
    mobile_active_mAOD: CANONICAL_PUMP_THRESHOLDS.currymoor_ps.winter.mobile_active,
    critical_mAOD: HYDRO_THRESHOLDS.CURRY_MOOR.CRITICAL_MAOD,
    sump_ceiling_mAOD: 4.52,
    rapid_inrush_threshold_mh: 0.10,
    deadband_pump: 0.10
  }),
  northmoor: Object.freeze({
    asset_type: 'polder',
    asset_id: 'northmoor',
    name: 'Northmoor Polder Basin',
    catchment_id: 'parrett',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'tone_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: '52159',
    floor_elevation_mAOD: HYDRO_THRESHOLDS.NORTHMOOR.GROUND_MAOD,
    lead_pump_winter_mAOD: CANONICAL_PUMP_THRESHOLDS.saltmoor_ps.winter.lead,
    lead_pump_summer_mAOD: CANONICAL_PUMP_THRESHOLDS.saltmoor_ps.summer.lead,
    duty_pump_winter_mAOD: CANONICAL_PUMP_THRESHOLDS.saltmoor_ps.winter.duty,
    duty_pump_summer_mAOD: CANONICAL_PUMP_THRESHOLDS.saltmoor_ps.summer.duty,
    mobile_ordered_mAOD: CANONICAL_PUMP_THRESHOLDS.saltmoor_ps.winter.mobile_order,
    mobile_active_mAOD: CANONICAL_PUMP_THRESHOLDS.saltmoor_ps.winter.mobile_active,
    critical_mAOD: HYDRO_THRESHOLDS.NORTHMOOR.CRITICAL_MAOD,
    sump_ceiling_mAOD: 3.35,
    rapid_inrush_threshold_mh: 0.10,
    deadband_pump: HYDRO_DEADBANDS.polder_pump
  }),
  wet_moor: Object.freeze({
    asset_type: 'polder',
    asset_id: 'wet_moor',
    name: 'Wet Moor Polder Basin (Huish Episcopi / Muchelney)',
    catchment_id: 'yeo_isle',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'isle_upland']),
    tidal_boundary_station: '52163',
    primary_station: null,
    secondary_station: null,
    receiving_river_station: '52120',
    secondary_river_station: '52153',
    floor_elevation_mAOD: HYDRO_THRESHOLDS.WET_MOOR.GROUND_MAOD,
    lead_pump_winter_mAOD: HYDRO_THRESHOLDS.WET_MOOR.LEAD_PUMP_WINTER,
    lead_pump_summer_mAOD: HYDRO_THRESHOLDS.WET_MOOR.LEAD_PUMP_SUMMER,
    duty_pump_winter_mAOD: HYDRO_THRESHOLDS.WET_MOOR.DUTY_PUMP_WINTER,
    duty_pump_summer_mAOD: HYDRO_THRESHOLDS.WET_MOOR.DUTY_PUMP_SUMMER,
    river_cutoff_mAOD: HYDRO_THRESHOLDS.WET_MOOR.RIVER_CUTOFF_MAOD,
    mobile_ordered_mAOD: null,
    mobile_active_mAOD: null,
    critical_mAOD: null,
    rapid_inrush_threshold_mh: null,
    survey_tier: 'UNSURVEYED',
    survey_label: '⚠️ Pending EA Asset Survey (Decoupled from River Yeo 52120)',
    survey_tooltip: 'Wet Moor internal rhyne/sump stage is not broadcast by an in-polder EA sensor; station 52120 measures the receiving River Yeo channel (typicalRange 6.44m–8.48m AOD, bankfull pump cut-off 8.20m AOD). Automated polder duty-pumping event triggers are disabled until dedicated internal moor thresholds are verified.',
    deadband_pump: HYDRO_DEADBANDS.polder_pump
  }),
  west_sedgemoor: Object.freeze({
    asset_type: 'polder',
    asset_id: 'west_sedgemoor',
    name: 'West Sedgemoor Polder Basin (SSSI Wet Grassland)',
    catchment_id: 'parrett',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: null,
    secondary_station: null,
    sump_measure_id: '52155-level-sump_level-i-15_min-mAOD',
    sump_station_id: '52155',
    receiving_river_station: '52233',
    floor_elevation_mAOD: HYDRO_THRESHOLDS.WEST_SEDGEMOOR.GROUND_MAOD,
    lead_pump_winter_mAOD: null,
    lead_pump_summer_mAOD: null,
    duty_pump_winter_mAOD: null,
    duty_pump_summer_mAOD: null,
    mobile_ordered_mAOD: null,
    mobile_active_mAOD: null,
    critical_mAOD: null,
    rapid_inrush_threshold_mh: null,
    survey_tier: 'UNSURVEYED',
    survey_label: '⚠️ Pending EA Asset Survey (Sump 52155)',
    survey_tooltip: 'West Sedgemoor PS drain sump (EA 52155, RLOI 3066) and intake camera board are monitored, but polder pump trigger elevations remain pending EA Trigger Point Plan verification and decoupled from River Parrett (52233).',
    deadband_pump: HYDRO_DEADBANDS.polder_pump
  }),
  stanmoor: Object.freeze({
    asset_type: 'polder',
    asset_id: 'stanmoor',
    name: 'Stanmoor Polder Basin (Curry Moor Flank)',
    catchment_id: 'tone',
    driving_rainfall_zones: Object.freeze(['tone_upland', 'moors_lowland']),
    tidal_boundary_station: '52163',
    primary_station: '52127',
    secondary_station: '52118',
    floor_elevation_mAOD: HYDRO_THRESHOLDS.STANMOOR.GROUND_MAOD,
    lead_pump_winter_mAOD: CANONICAL_PUMP_THRESHOLDS.stanmoor_ps.winter.lead,
    lead_pump_summer_mAOD: CANONICAL_PUMP_THRESHOLDS.stanmoor_ps.summer.lead,
    duty_pump_winter_mAOD: CANONICAL_PUMP_THRESHOLDS.stanmoor_ps.winter.duty,
    duty_pump_summer_mAOD: CANONICAL_PUMP_THRESHOLDS.stanmoor_ps.summer.duty,
    mobile_ordered_mAOD: CANONICAL_PUMP_THRESHOLDS.stanmoor_ps.winter.mobile_order,
    mobile_active_mAOD: CANONICAL_PUMP_THRESHOLDS.stanmoor_ps.winter.mobile_active,
    critical_mAOD: HYDRO_THRESHOLDS.STANMOOR.CRITICAL_MAOD,
    rapid_inrush_threshold_mh: null,
    survey_tier: 'TIER_2_TRIGGER_PLAN',
    survey_label: '📋 EA Trigger Point Plan (Curry Moor & Stanmoor Chapter)',
    authority: 'EA Somerset Levels & Moors Trigger Point Plan (Curry Moor & Stanmoor Operational Chapter, Station 52127)',
    deadband_pump: HYDRO_DEADBANDS.polder_pump
  }),
  westonzoyland: Object.freeze({
    asset_type: 'polder',
    asset_id: 'westonzoyland',
    name: 'Westonzoyland Polder Basin (Engine Rhyne)',
    catchment_id: 'parrett',
    driving_rainfall_zones: Object.freeze(['moors_lowland', 'parrett_upland']),
    tidal_boundary_station: '52163',
    primary_station: null,
    secondary_station: null,
    nearest_context_station: '52159',
    floor_elevation_mAOD: HYDRO_THRESHOLDS.WESTONZOYLAND.GROUND_MAOD,
    lead_pump_winter_mAOD: null,
    lead_pump_summer_mAOD: null,
    duty_pump_winter_mAOD: null,
    duty_pump_summer_mAOD: null,
    mobile_ordered_mAOD: null,
    mobile_active_mAOD: null,
    critical_mAOD: null,
    rapid_inrush_threshold_mh: null,
    survey_tier: 'UNSURVEYED',
    survey_label: '⚠️ Pending EA Asset Survey (Engine Rhyne Thresholds Unpublished)',
    survey_tooltip: 'Westonzoyland PS (Engine Rhyne) has no dedicated EA telemetry sensor or published EA Trigger Point Plan thresholds in primary records; Northmoor (52159) is location context only.',
    deadband_pump: HYDRO_DEADBANDS.polder_pump
  }),

  // --- 4. TIDAL GATES ---
  dunball_outfall: Object.freeze({
    asset_type: 'tidal_gate',
    asset_id: 'dunball_outfall',
    name: 'Dunball Sea Outfall Clyse',
    catchment_id: 'estuary',
    driving_rainfall_zones: Object.freeze(['moors_lowland', 'parrett_upland', 'tone_upland']),
    tidal_boundary_station: '52163',
    sea_station: '52163',
    inland_station: 'E9094',
    extended_tide_lock_seconds: 14 * 3600,
    elevated_inland_mAOD: 2.65,
    inland_watch_winter_mAOD: CANONICAL_PUMP_THRESHOLDS.dunball_mobile_ps.winter.lead,
    inland_watch_summer_mAOD: CANONICAL_PUMP_THRESHOLDS.dunball_mobile_ps.summer.lead,
    estuary_alert_mAOD: HYDRO_THRESHOLDS.DUNBALL.ESTUARY_ALERT_MAOD,
    deadband_flap: HYDRO_DEADBANDS.tidal_flap
  }),

  // --- 5. SLUICES ---
  monks_leaze_clyse: Object.freeze({
    asset_type: 'sluice',
    asset_id: 'monks_leaze_clyse',
    name: "Monk's Leaze Clyse Intake",
    catchment_id: 'parrett',
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'isle_upland']),
    tidal_boundary_station: '52163',
    upstream_station: '52233',
    downstream_station: '52234',
    verification_station: '52157',
    sill_elevation_mAOD: 4.20,
    headwall_elevation_mAOD: 6.70,
    trigger_elevation_mAOD: 7.20,
    sowy_capacity_mAOD: 7.60,
    min_delta_h: 0.05,
    deadband_clyse: HYDRO_DEADBANDS.clyse_head,
    reverse_lock_deadband: HYDRO_DEADBANDS.reverse_lock
  }),

  // --- 6. GAUGES ---
  ...Object.fromEntries(
    ['52108', '52109', '52111', '52116', '52119', '52120', '52153', '52162', '52124', 'E9531', '52121', '52117', '52112', '52113', '52130', '52115', '52114', '52125'].map(id => {
      const reg = STATION_REGISTRY[id];
      const isRel = reg?.datum_offset_mAOD === null || Boolean(reg?.is_relative_datum);
      const catchmentMeta = GAUGE_ASSET_CATCHMENT_META[id];
      return [
        id,
        Object.freeze({
          asset_type: 'gauge',
          asset_id: id,
          name: reg?.name || id,
          station_id: id,
          catchment_id: catchmentMeta.catchment_id,
          driving_rainfall_zones: catchmentMeta.driving_rainfall_zones,
          tidal_boundary_station: '52163',
          alert_elevation_mAOD: isRel ? null : (reg?.alert_level_mAOD ?? reg?.thresholds?.alert?.value ?? null),
          ...(isRel ? { alert_elevation_local_m: reg?.alert_level_local_m ?? null, stage_unit: reg?.stage_unit || 'm', is_relative_datum: true } : {}),
          deadband_alert: HYDRO_DEADBANDS.river_gauge
        })
      ];
    })
  )
});

/**
 * Resolves the canonical sub-catchment ID for any EA station or asset ID (#85).
 *
 * @param {string} stationOrAssetId
 * @returns {string|null}
 */
export function resolveStationCatchmentId(stationOrAssetId) {
  if (typeof stationOrAssetId !== 'string' || !stationOrAssetId.trim()) return null;
  const id = stationOrAssetId.trim();
  if (Object.prototype.hasOwnProperty.call(ASSET_DEFINITIONS, id) && ASSET_DEFINITIONS[id]?.catchment_id) {
    return ASSET_DEFINITIONS[id].catchment_id;
  }
  if (id === '52124' || id === '52163' || id === '52106' || id === 'E72439') return 'estuary';
  if (id === '52234' || id === 'E9094' || id === '52157') return 'sowy_ksd';
  if (id === '52152') return 'yeo_isle';
  if (id === '52155' || id === '52233' || id === '52158' || id === '52159') return 'parrett';
  if (id === '52118' || id === '52127') return 'tone';

  const reg = STATION_REGISTRY[id];
  if (!reg) return null;
  if (reg.catchment === 'tributaries') return 'yeo_isle';
  return CANONICAL_CATCHMENT_IDS.includes(reg.catchment) ? reg.catchment : null;
}

/**
 * Resolves canonical sub-catchment IDs for an EA Flood Area notation or legacy catchment tag (#85).
 *
 * @param {string} notationOrCatchment
 * @returns {string[]}
 */
export function resolveTargetAreaCatchmentIds(notationOrCatchment) {
  if (typeof notationOrCatchment !== 'string' || !notationOrCatchment.trim()) return [];
  const raw = notationOrCatchment.trim();
  const entry = Object.prototype.hasOwnProperty.call(EA_FLOOD_AREA_CATALOG, raw)
    ? EA_FLOOD_AREA_CATALOG[raw]
    : null;
  const cat = String(entry?.catchment || raw).toLowerCase();
  switch (cat) {
    case 'tone': return ['tone'];
    case 'parrett': return ['parrett'];
    case 'yeo':
    case 'yeo_isle': return ['yeo_isle'];
    case 'sowy_ksd': return ['sowy_ksd'];
    case 'estuary': return ['estuary'];
    case 'parrett_isle':
    case 'yeo_parrett': return ['yeo_isle', 'parrett'];
    case 'tone_parrett': return ['tone', 'parrett'];
    case 'parrett_estuary': return ['estuary', 'parrett'];
    case 'levels_general': return ['parrett', 'sowy_ksd', 'yeo_isle', 'tone'];
    case 'brue_sheppey': return ['somerset'];
    default: return CANONICAL_CATCHMENT_IDS.includes(cat) ? [cat] : [];
  }
}

/**
 * Frozen "My Patch" community corridor profiles (#85).
 */
export const PATCH_PROFILES = Object.freeze({
  muchelney: Object.freeze({
    id: 'muchelney',
    label: 'Muchelney & Thorney',
    catchment_ids: Object.freeze(['yeo_isle', 'parrett']),
    asset_ids: Object.freeze(['muchelney_access', 'bicknells_bridge_access', 'wet_moor', '52120', '52153', '52119']),
    station_ids: Object.freeze(['52120', '52152', '52153', '52119', '52112', '52114']),
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'isle_upland']),
    raingauge_ids: Object.freeze(['52103', '52149', '52148', '52129']),
    ea_target_areas: Object.freeze(['112FWFMTM10A', '112WAFYPM', '112WAFYPY', '112WAFTSSR']),
    dashboard_card_ids: Object.freeze(['card-52120'])
  }),
  curry_moor_lyng: Object.freeze({
    id: 'curry_moor_lyng',
    label: 'Curry Moor & Lyng',
    catchment_ids: Object.freeze(['tone']),
    asset_ids: Object.freeze(['hookbridge', 'curry_moor', 'stanmoor', 'cuts_road', 'new_road_curry', 'stan_moor_road', '52162']),
    station_ids: Object.freeze(['52118', '52127', '52162', '52109', '52108']),
    driving_rainfall_zones: Object.freeze(['tone_upland', 'moors_lowland']),
    raingauge_ids: Object.freeze(['52100', '45168', '52101', '45232', 'E14620', '51126', '52147']),
    ea_target_areas: Object.freeze(['112FWFCUR10A', '112FWFSTA10A', '112FWFTON30A', '112WAFTPM']),
    dashboard_card_ids: Object.freeze(['card-52118', 'card-52127'])
  }),
  burrowbridge_moorland: Object.freeze({
    id: 'burrowbridge_moorland',
    label: 'Burrowbridge & Northmoor',
    catchment_ids: Object.freeze(['parrett', 'tone']),
    asset_ids: Object.freeze(['baltmoor_wall', 'northmoor', 'westonzoyland', 'a361_burrowbridge', 'moorland_new_cut_road', '52125']),
    station_ids: Object.freeze(['52158', '52159', '52125', '52127', '52118']),
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'tone_upland', 'moors_lowland']),
    raingauge_ids: Object.freeze(['52147', '52105', '52148', '52101']),
    ea_target_areas: Object.freeze(['112FWFEAS10A', '112FWFSAL10A', '112FWTBRI03', '112WAFTPM']),
    dashboard_card_ids: Object.freeze(['card-52158', 'card-52127'])
  }),
  langport_sowy: Object.freeze({
    id: 'langport_sowy',
    label: 'Langport, Sowy & Aller',
    catchment_ids: Object.freeze(['parrett', 'sowy_ksd', 'yeo_isle']),
    asset_ids: Object.freeze(['monks_leaze_clyse', 'allermoor_spillway', 'beer_wall', 'beer_wall_a372', 'west_sedgemoor', 'wet_moor', '52116', '52119', '52120', '52153']),
    station_ids: Object.freeze(['52116', '52119', '52233', '52234', '52157', '52155', '52125', '52120', '52152', '52153']),
    driving_rainfall_zones: Object.freeze(['parrett_upland', 'isle_upland', 'moors_lowland']),
    raingauge_ids: Object.freeze(['52148', '52103', '52149', '52129', '52147', '52102']),
    ea_target_areas: Object.freeze(['112FWFPAR20A', '112FWFPAR30A', '112WAFYPL']),
    dashboard_card_ids: Object.freeze(['card-52233', 'card-52120'])
  }),
  taunton: Object.freeze({
    id: 'taunton',
    label: 'Taunton & Upper Tone',
    catchment_ids: Object.freeze(['tone']),
    asset_ids: Object.freeze(['52108', '52109', '52111', '52162']),
    station_ids: Object.freeze(['52108', '52109', '52111', '52162']),
    driving_rainfall_zones: Object.freeze(['tone_upland']),
    raingauge_ids: Object.freeze(['52100', '45168', '52101', '45232', 'E14620', '51126']),
    ea_target_areas: Object.freeze(['112WAFRTC', '112FWFTON30A']),
    dashboard_card_ids: Object.freeze(['card-52118'])
  }),
  bridgwater_ksd: Object.freeze({
    id: 'bridgwater_ksd',
    label: 'Bridgwater, KSD & Dunball',
    catchment_ids: Object.freeze(['estuary', 'sowy_ksd']),
    asset_ids: Object.freeze(['dunball_outfall', '52124', 'E9531', 'beer_wall', 'beer_wall_a372']),
    station_ids: Object.freeze(['52163', '52124', 'E9094', 'E9531', '52157']),
    driving_rainfall_zones: Object.freeze(['moors_lowland', 'parrett_upland', 'tone_upland']),
    raingauge_ids: Object.freeze(['52105', '52227', '52102']),
    ea_target_areas: Object.freeze(['112FWTCOM02', '112WAFYPB', '112WAFBCR', '112WATSOM3', '112WAFYPL']),
    dashboard_card_ids: Object.freeze(['card-52163', 'card-52233'])
  })
});

/**
 * Plausible coastal tide gauge elevation bounds (mAOD) for Hinkley Point (52106)
 * and Ilfracombe (E72439) [v2.9.0].
 */
export const COASTAL_GAUGE_BOUNDS = Object.freeze({
  '52106': Object.freeze({
    id: '52106',
    name: 'Hinkley Point Tide Gauge',
    measure_id: '52106-level-tidal_level-i-15_min-mAOD',
    min: -8.0,
    max: 7.5
  }),
  E72439: Object.freeze({
    id: 'E72439',
    name: 'Ilfracombe Tide Gauge',
    measure_id: 'E72439-level-tidal_level-Mean-15_min-mAOD',
    min: -8.0,
    max: 7.5
  })
});

/**
 * Single Source of Truth constants for the v2.9.0 2-factor Compound Watch & KSD Ratchet
 * ([RULE-SSOT-01], [RULE-THRESH-01]). References ASSET_DEFINITIONS and STATION_REGISTRY directly.
 */
export const COMPOUND_WATCH_CONSTANTS = Object.freeze({
  ANTECEDENT_MIN_ELEVATED_STATIONS: 2, // >= 2 of 3 gauges elevated (ENGINE_CONSTANT_PROPOSED)
  ANTECEDENT_STATIONS: Object.freeze({
    E9094: Object.freeze({ threshold_mAOD: 3.00, source: 'TIDAL_CONSTANTS' }), // data/tidal_constants.json compound.ant_m.E9094; fallback 2.62, alert 3.50
    '52127': Object.freeze({ threshold_mAOD: ASSET_DEFINITIONS.curry_moor.mobile_ordered_mAOD, source: 'STATION_REGISTRY' }), // Tier 2 EA Trigger Plan (5.80m); fallback 4.47
    '52118': Object.freeze({ threshold_mAOD: STATION_REGISTRY['52118'].alert_level_mAOD, source: 'STATION_REGISTRY' }) // Tier 3 EA stageScale.typicalRangeHigh (7.15m); fallback 4.50, crest 7.45
  }),
  RATCHET_MIN_CYCLES_REQUIRED: 3
});

/**
 * Computes 3-hour trend momentum vector [▲ Rising, ▼ Receding, — Steady]
 * @param {Array<{ dateTime?: string, value?: number }|number>} readings
 * @returns {'▲ Rising' | '▼ Receding' | '— Steady'}
 */
export function computeTrendVector(readings) {
  if (!Array.isArray(readings) || readings.length < 2) {
    return '— Steady';
  }

  const latestItem = readings[0];
  const latestVal = (typeof latestItem === 'object' && latestItem !== null) ? latestItem.value : latestItem;
  if (latestVal === null || latestVal === undefined || isNaN(latestVal)) {
    return '— Steady';
  }

  const nowMs = (typeof latestItem === 'object' && latestItem?.dateTime)
    ? new Date(latestItem.dateTime).getTime()
    : Date.now();
  const threeHoursMs = 3 * 60 * 60 * 1000;

  let refReading = null;
  let minDiff = Infinity;

  for (let i = 1; i < readings.length; i++) {
    const r = readings[i];
    const val = (typeof r === 'object' && r !== null) ? r.value : r;
    if (val !== null && val !== undefined && !isNaN(val)) {
      if (typeof r === 'object' && r?.dateTime) {
        const age = Math.abs(nowMs - new Date(r.dateTime).getTime());
        const diff = Math.abs(age - threeHoursMs);
        if (diff < minDiff) {
          minDiff = diff;
          refReading = val;
        }
      }
    }
  }

  // Fallback to reading around index 12 if timestamps not provided
  if (refReading === null && readings.length >= 2) {
    const idx = Math.min(12, readings.length - 1);
    const item = readings[idx];
    refReading = (typeof item === 'object' && item !== null) ? item.value : item;
  }

  if (refReading === null || refReading === undefined || isNaN(refReading)) {
    return '— Steady';
  }

  const delta = Number((latestVal - refReading).toFixed(3));
  if (delta >= 0.02) {
    return '▲ Rising';
  } else if (delta <= -0.02) {
    return '▼ Receding';
  }
  return '— Steady';
}

/**
 * Disambiguates Hookbridge River Tone trend vector between astronomical tidal backwater and upland fluvial pulses [RULE-ENT-01, RULE-HUM-01]
 * 
 * @param {Array<{ dateTime?: string, value?: number }|number>} hookbridgeReadings 
 * @param {number|{ value?: number }|null} [bathpoolStage] 
 * @param {number|{ value?: number }|null} [estuaryStage] 
 * @returns {'▲ Rising' | '▼ Receding' | '— Steady' | '▲ Tidal Pulse' | '▲ Rising on Ebb (Fluvial)'}
 */
export function disambiguateRiverTrend(hookbridgeReadings, bathpoolStage = null, estuaryStage = null) {
  const baseTrend = computeTrendVector(hookbridgeReadings);
  if (baseTrend !== '▲ Rising') return baseTrend;

  if (!Array.isArray(hookbridgeReadings) || hookbridgeReadings.length === 0) return baseTrend;
  const latest = hookbridgeReadings[0];
  const currentHookbridge = sanitizeStageValue((typeof latest === 'object' && latest !== null) ? latest.value : latest);
  if (currentHookbridge === null) return baseTrend;

  const bpVal = (typeof bathpoolStage === 'object' && bathpoolStage !== null) ? bathpoolStage.value : bathpoolStage;
  const estVal = (typeof estuaryStage === 'object' && estuaryStage !== null) ? estuaryStage.value : estuaryStage;
  const bpStage = sanitizeStageValue(bpVal);
  const estStage = sanitizeStageValue(estVal);

  // Tier 3: Fluvial Rise during Ebb or high upland head
  if (currentHookbridge >= 6.40) {
    if ((bpStage !== null && bpStage >= 8.50) || (estStage !== null && estStage < 2.00)) {
      return '▲ Rising on Ebb (Fluvial)';
    }
  }

  // Tier 2: Astronomical Spring Tide Backwater Pulse
  if (currentHookbridge >= 5.50 && bpStage !== null && bpStage < 8.50) {
    return '▲ Tidal Pulse';
  }

  return baseTrend;
}

/**
 * Formats physical clearance strictly adhering to the Centimetre Rule for sub-metre values [Section 3.1]
 * E.g. 18cm below crest, +1.45m clearance to road crown, ▲ Overtopping by +14cm (physical crests/crowns),
 * ▲ +12cm above cut-off level (operational/statistical thresholds).
 * @param {number} clearanceMeters
 * @param {string} descriptor
 * @returns {string}
 */
export function formatClearanceText(clearanceMeters, descriptor = 'crest') {
  if (clearanceMeters === null || clearanceMeters === undefined || isNaN(clearanceMeters)) {
    return 'Clearance N/A';
  }

  const safeDescriptor = (typeof descriptor === 'string' && descriptor.trim()) ? descriptor.trim() : 'crest';

  if (safeDescriptor === 'differential head' || safeDescriptor === 'reverse head') {
    const absHead = Math.abs(clearanceMeters);
    const cm = Math.round(absHead * 100);
    const formatted = absHead < 1.0 ? `${cm}cm` : `${absHead.toFixed(2)}m`;
    if (clearanceMeters < 0) {
      return `-${formatted} reverse head`;
    }
    return `+${formatted} differential head`;
  }

  if (clearanceMeters < 0) {
    const overspill = Math.abs(clearanceMeters);
    const formatted = overspill < 1.0
      ? `${Math.round(overspill * 100)}cm`
      : `${overspill.toFixed(2)}m`;
    const descLower = safeDescriptor.toLowerCase();
    const isPhysicalCrest = descLower.includes('crest') || descLower === 'road crown';
    if (isPhysicalCrest) {
      return `▲ Overtopping by +${formatted}`;
    }
    return `▲ +${formatted} above ${safeDescriptor}`;
  }

  if (clearanceMeters < 1.0) {
    const cm = Math.round(clearanceMeters * 100);
    return `${cm}cm below ${safeDescriptor}`;
  }

  return `+${clearanceMeters.toFixed(2)}m clearance to ${safeDescriptor}`;
}

/**
 * Returns the canonical nominal state for a given asset type in accordance with [RULE-ENT-01]
 * @param {string} assetType
 * @returns {string}
 */
export function getNominalStateForAssetType(assetType) {
  switch (assetType) {
    case 'road':
      return 'PASSABLE';
    case 'spillway':
      return 'SECURE';
    case 'polder':
      return 'STANDBY';
    case 'tidal_gate':
      return 'DISCHARGING';
    case 'sluice':
      return 'CLOSED';
    case 'gauge':
    default:
      return 'NORMAL';
  }
}

/**
 * Calculates continuous daylight hours between startTime and endTime within the Somerset
 * working window (08:00 to 17:00 local time) respecting Europe/London (GMT/BST) boundaries.
 * 
 * @param {string|number|Date} startTime - Start of recession / dry condition
 * @param {string|number|Date} [endTime=new Date()] - Current evaluation timestamp
 * @returns {number} Elapsed daylight hours rounded to 2 decimal places
 */
export function calculateDaylightDryHours(startTime, endTime = new Date()) {
  const start = new Date(startTime);
  const end = new Date(endTime);

  if (isNaN(start.getTime()) || isNaN(end.getTime()) || end <= start) {
    return 0;
  }

  const getLondonParts = (date) => {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/London',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric'
    }).formatToParts(date);
    const map = {};
    for (const p of parts) map[p.type] = p.value;
    return { year: parseInt(map.year, 10), month: parseInt(map.month, 10), day: parseInt(map.day, 10) };
  };

  const startParts = getLondonParts(start);
  const endParts = getLondonParts(end);

  let totalMs = 0;
  let curUtc = new Date(Date.UTC(startParts.year, startParts.month - 1, startParts.day, 12, 0, 0));
  const lastUtc = new Date(Date.UTC(endParts.year, endParts.month - 1, endParts.day, 12, 0, 0));

  while (curUtc <= lastUtc) {
    const p = getLondonParts(curUtc);
    const testD = new Date(Date.UTC(p.year, p.month - 1, p.day, 8, 0, 0));
    const h = parseInt(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: 'numeric', hourCycle: 'h23' }).format(testD), 10);
    const offset = h - 8;
    const dayStart = new Date(Date.UTC(p.year, p.month - 1, p.day, 8 - offset, 0, 0));
    const dayEnd = new Date(Date.UTC(p.year, p.month - 1, p.day, 17 - offset, 0, 0));

    const winStart = Math.max(start.getTime(), dayStart.getTime());
    const winEnd = Math.min(end.getTime(), dayEnd.getTime());

    if (winEnd > winStart) {
      totalMs += (winEnd - winStart);
    }

    curUtc = new Date(curUtc.getTime() + 24 * 60 * 60 * 1000);
  }

  return Number((totalMs / (1000 * 60 * 60)).toFixed(2));
}

/**
 * Pure Deterministic State Transition Evaluator [RULE-ENT-01, RULE-PUMP-01, RULE-ALT-01, RULE-SUB-01, RULE-CALC-01]
 * Zero I/O, zero network, zero SQLite dependencies.
 * 
 * Enforces:
 * 1. Directional deadband hysteresis on falling stages
 * 2. 30-minute debounce window (2 consecutive nominal readings required for CLOSE)
 * 3. Chronological accuracy: end_time stamped with timestamp of FIRST nominal exit reading
 * 4. Zero-Trust Telemetry Rule: sensor dropout freezes session in TELEMETRY_INTERRUPTED without closing
 * 5. Centimetre Rule (<1m formatted as cm) & 3-hour trend momentum vectors
 * 
 * @param {object} assetDef
 * @param {object|null} activeSession
 * @param {Array|object} readingsWindow
 * @param {object|null} seasonalRegime
 * @param {object} options
 * @returns {object} TransitionDecision
 */
export function evaluateAssetTransition(assetDef, activeSession = null, readingsWindow = [], seasonalRegime = null, options = {}) {
  const regime = seasonalRegime || getSeasonalRegime();
  const isSummer = regime.isSummer;

  // Extract readings for the primary/target station(s)
  let readings = [];
  let secReadings = [];

  if (Array.isArray(readingsWindow)) {
    readings = readingsWindow;
  } else if (readingsWindow && typeof readingsWindow === 'object') {
    if (assetDef.asset_type === 'tidal_gate') {
      readings = readingsWindow.sea || readingsWindow[assetDef.sea_station] || [];
      secReadings = readingsWindow.inland || readingsWindow[assetDef.inland_station] || [];
    } else if (assetDef.asset_type === 'sluice') {
      readings = readingsWindow.upstream || readingsWindow[assetDef.upstream_station] || [];
      secReadings = readingsWindow.downstream || readingsWindow[assetDef.downstream_station] || [];
    } else {
      const stationKey = assetDef.primary_station || assetDef.station_id;
      readings = (stationKey ? readingsWindow[stationKey] : null) || readingsWindow.primary || [];
      if (assetDef.secondary_station) {
        secReadings = readingsWindow[assetDef.secondary_station] || readingsWindow.secondary || [];
      }
    }
  }

  // Get latest reading
  const latestItem = readings[0];
  const rawStage = (typeof latestItem === 'object' && latestItem !== null) ? latestItem.value : latestItem;
  const stage = sanitizeStageValue(rawStage);
  const readingTime = (typeof latestItem === 'object' && latestItem?.dateTime)
    ? latestItem.dateTime
    : (options.timestamp || new Date().toISOString());

  // Zero-Trust Telemetry Rule check:
  if (stage === null) {
    if (activeSession && activeSession.status === 'ACTIVE') {
      return {
        action: 'UPDATE',
        asset_type: assetDef.asset_type,
        asset_id: assetDef.asset_id,
        from_state: activeSession.to_state,
        to_state: activeSession.to_state, // Never set TELEMETRY_INTERRUPTED in to_state (preserves SQLite CHECK constraint)
        severity_tier: activeSession.severity_tier,
        trigger_stage_mAOD: activeSession.trigger_stage_mAOD,
        peak_stage_mAOD: activeSession.peak_stage_mAOD,
        peak_time: activeSession.peak_time || activeSession.start_time || readingTime,
        trigger_rate_15m_m_per_hr: activeSession.trigger_rate_15m_m_per_hr ?? null,
        trigger_rate_1h_m_per_hr: activeSession.trigger_rate_1h_m_per_hr ?? null,
        trigger_rate_3h_m_per_hr: activeSession.trigger_rate_3h_m_per_hr ?? null,
        max_rate_1h_m_per_hr: activeSession.max_rate_1h_m_per_hr ?? null,
        clearance_m: activeSession.clearance_m ?? null,
        clearance_text: 'Telemetry interrupted',
        trend_vector: '— Steady',
        narrative: 'Upstream telemetry station offline or corrupted. Active session frozen in current state to preserve incident continuity (telemetry interrupted).',
        start_time: activeSession.start_time,
        end_time: null,
        duration_seconds: null,
        session_updates: {
          consecutiveNominalCount: activeSession.consecutiveNominalCount || 0,
          firstNominalReading: activeSession.firstNominalReading || null,
          peak_stage_mAOD: activeSession.peak_stage_mAOD,
          peak_time: activeSession.peak_time || activeSession.start_time,
          trigger_rate_15m_m_per_hr: activeSession.trigger_rate_15m_m_per_hr ?? null,
          trigger_rate_1h_m_per_hr: activeSession.trigger_rate_1h_m_per_hr ?? null,
          trigger_rate_3h_m_per_hr: activeSession.trigger_rate_3h_m_per_hr ?? null,
          max_rate_1h_m_per_hr: activeSession.max_rate_1h_m_per_hr ?? null,
          is_interrupted: true
        }
      };
    }
    return {
      action: 'NONE',
      asset_type: assetDef.asset_type,
      asset_id: assetDef.asset_id,
      from_state: null,
      to_state: getNominalStateForAssetType(assetDef.asset_type), // Road assets fall back to PASSABLE, never NORMAL
      severity_tier: 1,
      trigger_stage_mAOD: 0,
      peak_stage_mAOD: 0,
      peak_time: null,
      trigger_rate_15m_m_per_hr: null,
      trigger_rate_1h_m_per_hr: null,
      trigger_rate_3h_m_per_hr: null,
      max_rate_1h_m_per_hr: null,
      clearance_m: null,
      clearance_text: 'Sensor offline',
      trend_vector: '— Steady',
      narrative: 'No valid telemetry received from station.',
      start_time: null,
      end_time: null,
      duration_seconds: null,
      session_updates: {
        consecutiveNominalCount: 0,
        firstNominalReading: null,
        peak_stage_mAOD: 0,
        peak_time: null,
        trigger_rate_15m_m_per_hr: null,
        trigger_rate_1h_m_per_hr: null,
        trigger_rate_3h_m_per_hr: null,
        max_rate_1h_m_per_hr: null
      }
    };
  }

  let evaluatedState = 'NORMAL';
  let evaluatedSeverity = 1;
  let clearanceM = null;
  let clearanceDescriptor = 'threshold';
  let narrative = '';

  const stageRates = computeStageRates(readings);
  const currentRate15m = stageRates.rate_15m_m_per_hr;
  const currentRate1h = stageRates.rate_1h_m_per_hr;
  const currentRate3h = stageRates.rate_3h_m_per_hr;
  let regime_signature = null;

  const currentSt = activeSession?.to_state || null;

  switch (assetDef.asset_type) {
    case 'spillway': {
      const Z_crest = assetDef.crest_elevation_mAOD;
      if (Z_crest === null || Z_crest === undefined || !Number.isFinite(Z_crest) || assetDef.survey_tier === 'UNSURVEYED') {
        evaluatedState = 'SECURE';
        evaluatedSeverity = 1;
        clearanceM = null;
        clearanceDescriptor = 'pending EA crest survey';
        narrative = `${assetDef.name}: ⚠️ Pending EA Asset Survey. Unsurveyed crest elevation is not wired to automated OVERTOPPING event triggers.`;
        break;
      }
      const Z_pre = assetDef.pre_spill_elevation_mAOD ?? (Z_crest - 0.15);
      const dbCrest = assetDef.deadband_crest ?? HYDRO_DEADBANDS.weir_crest;
      const dbPre = assetDef.deadband_pre_spill ?? HYDRO_DEADBANDS.pre_spill;

      if (currentSt === 'OVERTOPPING') {
        if (stage >= Z_crest - dbCrest) {
          evaluatedState = 'OVERTOPPING';
          evaluatedSeverity = 4;
        } else if (stage >= Z_pre - dbPre) {
          evaluatedState = 'NEAR_CREST';
          evaluatedSeverity = 3;
        } else {
          evaluatedState = 'SECURE';
          evaluatedSeverity = 1;
        }
      } else if (currentSt === 'NEAR_CREST') {
        if (stage >= Z_crest) {
          evaluatedState = 'OVERTOPPING';
          evaluatedSeverity = 4;
        } else if (stage >= Z_pre - dbPre) {
          evaluatedState = 'NEAR_CREST';
          evaluatedSeverity = 3;
        } else {
          evaluatedState = 'SECURE';
          evaluatedSeverity = 1;
        }
      } else {
        if (stage >= Z_crest) {
          evaluatedState = 'OVERTOPPING';
          evaluatedSeverity = 4;
        } else if (stage >= Z_pre) {
          evaluatedState = 'NEAR_CREST';
          evaluatedSeverity = 3;
        } else {
          evaluatedState = 'SECURE';
          evaluatedSeverity = 1;
        }
      }

      clearanceM = Number((Z_crest - stage).toFixed(3));
      clearanceDescriptor = 'spillway crest';
      if (evaluatedState === 'OVERTOPPING') {
        narrative = `${assetDef.name} is actively overtopping into adjacent retention moor. River stage exceeds ${Z_crest.toFixed(2)}m AOD crest.`;
      } else if (evaluatedState === 'NEAR_CREST') {
        narrative = `${assetDef.name} is near crest. River level is within 15cm pre-spill warning threshold.`;
      } else {
        narrative = `${assetDef.name} is secure. River levels passing safely within channel banks.`;
      }
      break;
    }

    case 'road': {
      const Z_crown = assetDef.crown_elevation_mAOD;
      const Z_caut = assetDef.caution_elevation_mAOD;
      const eaWarningState = options.eaWarnings?.[assetDef.ea_warning_target_area] || options.eaWarningState || 'INACTIVE';
      const hasEAFloodWarning = isEAFloodWarningState(eaWarningState);
      if (
        assetDef.survey_tier === 'UNSURVEYED' ||
        Z_crown === null || Z_crown === undefined || !Number.isFinite(Z_crown) ||
        Z_caut === null || Z_caut === undefined || !Number.isFinite(Z_caut)
      ) {
        clearanceM = null;
        if (hasEAFloodWarning) {
          evaluatedState = 'ENCROACHING';
          evaluatedSeverity = 3;
          clearanceDescriptor = 'EA Flood Warning active';
          narrative = `${assetDef.name}: Official EA Flood Warning active (${assetDef.ea_warning_target_area}). Flooding expected in area; Somerset Council may close emergency gates. Check Travel Somerset.`;
        } else {
          evaluatedState = 'PASSABLE';
          evaluatedSeverity = 1;
          clearanceDescriptor = 'pending topographic survey';
          narrative = `${assetDef.name}: ⚠️ Pending Topographic Survey. Unsurveyed road elevations are not wired to river-stage triggers; monitoring EA Flood Warning ${assetDef.ea_warning_target_area || 'area'}.`;
        }
        break;
      }
      const dbCrown = assetDef.deadband_crown ?? HYDRO_DEADBANDS.road_crown;
      const dbCaut = assetDef.deadband_caution ?? HYDRO_DEADBANDS.road_caution;

      if (currentSt === 'IMPASSABLE') {
        if (stage >= Z_crown - dbCrown) {
          evaluatedState = 'IMPASSABLE';
          evaluatedSeverity = 4;
        } else if (stage >= Z_caut - dbCaut || hasEAFloodWarning) {
          evaluatedState = 'ENCROACHING';
          evaluatedSeverity = 3;
        } else {
          evaluatedState = 'PASSABLE';
          evaluatedSeverity = 1;
        }
      } else if (currentSt === 'ENCROACHING') {
        if (stage >= Z_crown) {
          evaluatedState = 'IMPASSABLE';
          evaluatedSeverity = 4;
        } else if (stage >= Z_caut - dbCaut || hasEAFloodWarning) {
          evaluatedState = 'ENCROACHING';
          evaluatedSeverity = 3;
        } else {
          evaluatedState = 'PASSABLE';
          evaluatedSeverity = 1;
        }
      } else {
        if (stage >= Z_crown) {
          evaluatedState = 'IMPASSABLE';
          evaluatedSeverity = 4;
        } else if (stage >= Z_caut || hasEAFloodWarning) {
          evaluatedState = 'ENCROACHING';
          evaluatedSeverity = 3;
        } else {
          evaluatedState = 'PASSABLE';
          evaluatedSeverity = 1;
        }
      }

      const isEAWarningOnlyEncroaching = evaluatedState === 'ENCROACHING' && hasEAFloodWarning && stage < (currentSt === 'ENCROACHING' || currentSt === 'IMPASSABLE' ? Z_caut - dbCaut : Z_caut);
      clearanceM = Number((Z_crown - stage).toFixed(3));
      clearanceDescriptor = 'road crown';
      if (evaluatedState === 'IMPASSABLE') {
        narrative = `${assetDef.name} is flooded and impassable. Water stage has submerged the road crown (${Z_crown.toFixed(2)}m AOD), or council emergency closure gates are assumed closed.`;
      } else if (isEAWarningOnlyEncroaching) {
        narrative = `${assetDef.name}: Official EA Flood Warning active (${assetDef.ea_warning_target_area}). Flooding expected in area; Somerset Council may close emergency gates ahead of overtopping. Check Travel Somerset.`;
      } else if (evaluatedState === 'ENCROACHING') {
        narrative = `${assetDef.name} has margin water encroachment. Low spots damp/flooded; caution advised for low vehicles. Gates assumed closed pending inspection if water recently receded.`;
      } else {
        narrative = `${assetDef.name} is passable. Road crown is dry.`;
      }
      break;
    }

    case 'polder': {
      const Z_duty = isSummer ? assetDef.duty_pump_summer_mAOD : assetDef.duty_pump_winter_mAOD;
      const Z_ordered = assetDef.mobile_ordered_mAOD;
      const Z_active = assetDef.mobile_active_mAOD;
      const Z_critical = assetDef.critical_mAOD;
      const dbPump = assetDef.deadband_pump ?? HYDRO_DEADBANDS.polder_pump;

      if (assetDef.survey_tier === 'UNSURVEYED' || Z_duty === null || Z_duty === undefined || !Number.isFinite(Z_duty)) {
        evaluatedState = 'STANDBY';
        evaluatedSeverity = 1;
        clearanceM = null;
        clearanceDescriptor = 'pending EA threshold survey';
        narrative = `${assetDef.name}: ⚠️ Pending EA Asset Survey. Automated polder pump and inrush alerts are disabled until verified EA Trigger Point Plan thresholds are available.`;
        break;
      }

      const hasCritical = typeof Z_critical === 'number' && Number.isFinite(Z_critical);
      const hasActive = typeof Z_active === 'number' && Number.isFinite(Z_active);
      const hasOrdered = typeof Z_ordered === 'number' && Number.isFinite(Z_ordered);

      if (currentSt === 'CRITICAL' && hasCritical) {
        if (stage >= Z_critical - dbPump) {
          evaluatedState = 'CRITICAL';
          evaluatedSeverity = 4;
        } else if (hasActive && stage >= Z_active - dbPump) {
          evaluatedState = 'MOBILE_ACTIVE';
          evaluatedSeverity = 3;
        } else if (hasOrdered && stage >= Z_ordered - dbPump) {
          evaluatedState = 'MOBILE_ORDERED';
          evaluatedSeverity = 3;
        } else if (stage >= Z_duty - dbPump) {
          evaluatedState = 'DUTY_PUMPING';
          evaluatedSeverity = 2;
        } else {
          evaluatedState = 'STANDBY';
          evaluatedSeverity = 1;
        }
      } else if (currentSt === 'MOBILE_ACTIVE' && hasActive) {
        if (hasCritical && stage >= Z_critical) {
          evaluatedState = 'CRITICAL';
          evaluatedSeverity = 4;
        } else if (stage >= Z_active - dbPump) {
          evaluatedState = 'MOBILE_ACTIVE';
          evaluatedSeverity = 3;
        } else if (hasOrdered && stage >= Z_ordered - dbPump) {
          evaluatedState = 'MOBILE_ORDERED';
          evaluatedSeverity = 3;
        } else if (stage >= Z_duty - dbPump) {
          evaluatedState = 'DUTY_PUMPING';
          evaluatedSeverity = 2;
        } else {
          evaluatedState = 'STANDBY';
          evaluatedSeverity = 1;
        }
      } else if (currentSt === 'MOBILE_ORDERED' && hasOrdered) {
        if (hasCritical && stage >= Z_critical) {
          evaluatedState = 'CRITICAL';
          evaluatedSeverity = 4;
        } else if (hasActive && stage >= Z_active) {
          evaluatedState = 'MOBILE_ACTIVE';
          evaluatedSeverity = 3;
        } else if (stage >= Z_ordered - dbPump) {
          evaluatedState = 'MOBILE_ORDERED';
          evaluatedSeverity = 3;
        } else if (stage >= Z_duty - dbPump) {
          evaluatedState = 'DUTY_PUMPING';
          evaluatedSeverity = 2;
        } else {
          evaluatedState = 'STANDBY';
          evaluatedSeverity = 1;
        }
      } else if (currentSt === 'DUTY_PUMPING') {
        if (hasCritical && stage >= Z_critical) {
          evaluatedState = 'CRITICAL';
          evaluatedSeverity = 4;
        } else if (hasActive && stage >= Z_active) {
          evaluatedState = 'MOBILE_ACTIVE';
          evaluatedSeverity = 3;
        } else if (hasOrdered && stage >= Z_ordered) {
          evaluatedState = 'MOBILE_ORDERED';
          evaluatedSeverity = 3;
        } else if (stage >= Z_duty - dbPump) {
          evaluatedState = 'DUTY_PUMPING';
          evaluatedSeverity = 2;
        } else {
          evaluatedState = 'STANDBY';
          evaluatedSeverity = 1;
        }
      } else {
        if (hasCritical && stage >= Z_critical) {
          evaluatedState = 'CRITICAL';
          evaluatedSeverity = 4;
        } else if (hasActive && stage >= Z_active) {
          evaluatedState = 'MOBILE_ACTIVE';
          evaluatedSeverity = 3;
        } else if (hasOrdered && stage >= Z_ordered) {
          evaluatedState = 'MOBILE_ORDERED';
          evaluatedSeverity = 3;
        } else if (stage >= Z_duty) {
          evaluatedState = 'DUTY_PUMPING';
          evaluatedSeverity = 2;
        } else {
          evaluatedState = 'STANDBY';
          evaluatedSeverity = 1;
        }
      }

      clearanceM = Number((Z_duty - stage).toFixed(3));
      clearanceDescriptor = 'pump start trigger';
      if (evaluatedState === 'CRITICAL') {
        narrative = `${assetDef.name} retention capacity is near full (${stage.toFixed(2)}m AOD). Critical storage alarm.`;
      } else if (evaluatedState === 'MOBILE_ACTIVE') {
        narrative = `Inferred from moor stage relative to EA Trigger Plan: emergency contractor mobile pumps active at ${assetDef.name}.`;
      } else if (evaluatedState === 'MOBILE_ORDERED') {
        narrative = `Inferred from moor stage relative to EA Trigger Plan: contractor mobile pumps ordered for ${assetDef.name}.`;
      } else if (evaluatedState === 'DUTY_PUMPING') {
        narrative = `Inferred from moor stage relative to EA Trigger Plan: water level above duty pumping threshold at ${assetDef.name} (${stage.toFixed(2)}m AOD).`;
      } else {
        narrative = `${assetDef.name} in standby/penning mode. Water levels normal.`;
      }

      // Polder Diagnostic Signatures: Sump Ceiling Breach & Rapid Inrush [Issue #42]
      const rapidThreshold = assetDef.rapid_inrush_threshold_mh === undefined ? 0.10 : assetDef.rapid_inrush_threshold_mh;
      const isRapidInrush = (
        typeof rapidThreshold === 'number' &&
        Number.isFinite(rapidThreshold) &&
        currentRate1h !== null &&
        currentRate1h >= rapidThreshold &&
        currentRate15m !== null &&
        currentRate15m > 0
      );
      const sumpCeiling = assetDef.sump_ceiling_mAOD;
      const isCeilingBreach = (sumpCeiling !== undefined && stage > sumpCeiling && currentRate3h !== null && currentRate3h >= 0.02);

      if (isRapidInrush) {
        evaluatedSeverity = Math.max(evaluatedSeverity, 3);
        regime_signature = {
          anomaly_type: 'POLDER_INRUSH',
          confidence: 'HIGH_STAGE_RATE',
          rate_1h_mh: currentRate1h
        };
        narrative = `Rapid Inflow Warning: Moor stage surging at +${Math.round(currentRate1h * 100)}cm/h (potential spillway inrush or major storm pulse). Inferred from moor water stage relative to EA Trigger Point Plan.`;
      } else if (isCeilingBreach) {
        regime_signature = {
          anomaly_type: 'SUMP_CEILING_BREACH',
          rate_3h_mh: currentRate3h
        };
        narrative = `Polder Sump Ceiling Breached: Water rising above rhyne bankfull into moor storage (+${Math.round(currentRate3h * 100)}cm/h over 3h). Inferred from moor stage relative to EA Trigger Plan.`;
      }
      break;
    }

    case 'tidal_gate': {
      const seaFreshness = evaluateStationFreshness(readings, {
        nowMs: options.nowMs ?? Date.now(),
        stationId: assetDef.primary_station || '52163',
        isTidal: true
      });
      if (seaFreshness.isFlatlined) {
        evaluatedState = currentSt || 'DISCHARGING';
        evaluatedSeverity = (activeSession && activeSession.status !== 'CLOSED')
          ? (activeSession.severity_tier || 1)
          : 1;
        clearanceM = null;
        clearanceDescriptor = 'sensor fault';
        narrative = `${assetDef.name}: estuary sea sensor flatlined (${seaFreshness.flatlineHours}h+ static reading); suppressing false tide-lock / surge alert.`;
        break;
      }

      const secLatest = secReadings[0];
      const secStageRaw = (typeof secLatest === 'object' && secLatest !== null) ? secLatest.value : secLatest;
      const inlandStage = sanitizeStageValue(secStageRaw);
      const dbFlap = assetDef.deadband_flap ?? HYDRO_DEADBANDS.tidal_flap;
      const inlandWatch = isSummer
        ? (assetDef.inland_watch_summer_mAOD ?? 3.10)
        : (assetDef.inland_watch_winter_mAOD ?? 2.80);
      const estuaryAlert = assetDef.estuary_alert_mAOD ?? HYDRO_THRESHOLDS.DUNBALL.ESTUARY_ALERT_MAOD ?? 6.50;
      const hasActiveTideLockSession = Boolean(activeSession && activeSession.status !== 'CLOSED' && currentSt === 'TIDE_LOCKED');

      if (inlandStage === null) {
        if (currentSt === 'TIDE_LOCKED') {
          evaluatedState = 'TIDE_LOCKED';
          evaluatedSeverity = 2;
          narrative = `${assetDef.name}: inland sensor offline; retaining active TIDE_LOCKED state.`;
        } else if (stage >= 2.65) {
          evaluatedState = 'TIDE_LOCKED';
          evaluatedSeverity = 2;
          narrative = `${assetDef.name}: inland sensor offline; estuary elevated (≥2.65m AOD). Evaluating TIDE_LOCKED fail-safe.`;
        } else {
          evaluatedState = 'DISCHARGING';
          evaluatedSeverity = 1;
          narrative = `${assetDef.name}: inland sensor offline; estuary low (<2.65m AOD).`;
        }
      } else {
        const isLocked = currentSt === 'TIDE_LOCKED'
          ? (stage >= inlandStage - dbFlap)
          : (stage >= inlandStage);

        if (isLocked) {
          evaluatedState = 'TIDE_LOCKED';
          // Routine 3h semi-diurnal high tides (inland KSD < 2.80m/3.10m watch and sea < 6.50m surge alert)
          // remain Severity Tier 1 so they do not flood telemetry_events with twice-daily astronomical locks.
          const isElevatedIncident = (
            hasActiveTideLockSession ||
            inlandStage >= inlandWatch ||
            stage >= estuaryAlert
          );
          evaluatedSeverity = isElevatedIncident ? 2 : 1;
        } else {
          evaluatedState = 'DISCHARGING';
          evaluatedSeverity = 1;
        }
      }

      const headDelta = inlandStage !== null ? Number((inlandStage - stage).toFixed(3)) : null;
      clearanceM = headDelta;
      clearanceDescriptor = 'tide-lock boundary';
      if (inlandStage !== null) {
        narrative = evaluatedState === 'TIDE_LOCKED'
          ? `Parrett Estuary tide (${stage.toFixed(2)}m) exceeds inland drain (${inlandStage.toFixed(2)}m). Gravity flap doors closed.`
          : `Low tide in Parrett Estuary: safe gravity discharge to sea (${headDelta >= 0 ? '+' : ''}${headDelta.toFixed(2)}m head).`;
      }

      // Extended Tide-Lock / Skipped Ebb Diagnostic [Issue #42]
      if (evaluatedState === 'TIDE_LOCKED' && inlandStage !== null) {
        const extDurationSec = assetDef.extended_tide_lock_seconds ?? (14 * 3600);
        const inlandElevatedThresh = assetDef.elevated_inland_mAOD ?? 2.65;
        const readingTimeMs = new Date(readingTime).getTime();
        const lockRefStart = (activeSession && activeSession.status !== 'CLOSED')
          ? (activeSession.start_time || activeSession.tide_lock_start_time || null)
          : null;
        const sessionDurationSec = (lockRefStart && Number.isFinite(readingTimeMs))
          ? Math.max(0, Math.floor((readingTimeMs - new Date(lockRefStart).getTime()) / 1000))
          : 0;

        // Also compute continuous tide-lock duration from historical readings/secReadings so an
        // inland stage in [2.65m, 2.80m winter / 3.10m summer) that remained Tier 1 (<14h)
        // without opening a Tier 2 session still escalates to Tier 3 EXTENDED_TIDE_LOCK once >=14h.
        let windowDurationSec = 0;
        if (Number.isFinite(readingTimeMs)) {
          const extractTimedPoints = (arr) => {
            if (!Array.isArray(arr)) return [];
            const pts = [];
            for (const item of arr) {
              if (!item || typeof item !== 'object') continue;
              const dt = item.dateTime ?? item.date_time ?? item.timestamp ?? item.date;
              const ms = dt ? Date.parse(dt) : NaN;
              const val = sanitizeStageValue(item.value);
              if (Number.isFinite(ms) && ms <= readingTimeMs && val !== null) {
                pts.push({ ms, val });
              }
            }
            pts.sort((a, b) => b.ms - a.ms);
            return pts;
          };

          const seaPts = extractTimedPoints(readings);
          const inlandPts = extractTimedPoints(secReadings);
          const nearestVal = (pts, targetMs, fallbackVal) => {
            if (pts.length === 0) return fallbackVal;
            let best = pts[0].val;
            let minDiff = Math.abs(pts[0].ms - targetMs);
            for (let i = 1; i < pts.length; i++) {
              const diff = Math.abs(pts[i].ms - targetMs);
              if (diff < minDiff) {
                minDiff = diff;
                best = pts[i].val;
              }
            }
            return best;
          };

          const candidateEpochs = Array.from(
            new Set([...seaPts.map(p => p.ms), ...inlandPts.map(p => p.ms)])
          ).sort((a, b) => b - a);

          let earliestLockMs = readingTimeMs;
          for (const epochMs of candidateEpochs) {
            const sVal = nearestVal(seaPts, epochMs, stage);
            const iVal = nearestVal(inlandPts, epochMs, inlandStage);
            if (sVal !== null && iVal !== null && sVal >= (iVal - dbFlap)) {
              earliestLockMs = epochMs;
            } else {
              break;
            }
          }
          windowDurationSec = Math.max(0, Math.floor((readingTimeMs - earliestLockMs) / 1000));
        }

        const currentDuration = Math.max(sessionDurationSec, windowDurationSec);

        const inlandRates = computeStageRates(secReadings);
        const inlandRate1h = inlandRates.rate_1h_m_per_hr;
        const failedToDrain = (inlandRate1h === null || inlandRate1h >= -0.02);

        if (currentDuration >= extDurationSec && inlandStage > inlandElevatedThresh && failedToDrain) {
          evaluatedSeverity = 3; // Escalate Tier 1/2 -> Tier 3 Warning
          const hours = (currentDuration / 3600).toFixed(1);
          regime_signature = {
            anomaly_type: 'EXTENDED_TIDE_LOCK',
            confidence: 'HIGH_DURATION',
            duration_hours: Number(hours)
          };
          narrative = `Extended Tide-Lock Alert: Dunball outfall has remained tide-locked for ${hours}h (>14h tidal cycle threshold) with inland KSD elevated at ${inlandStage.toFixed(2)}m AOD. Gravity discharge skipped full ebb window.`;
        }
      }
      break;
    }

    case 'sluice': {
      const secLatest = secReadings[0];
      const secStageRaw = (typeof secLatest === 'object' && secLatest !== null) ? secLatest.value : secLatest;
      const downstreamStage = sanitizeStageValue(secStageRaw);
      const Z_trig = assetDef.trigger_elevation_mAOD ?? 7.20;
      const Z_cap = assetDef.sowy_capacity_mAOD ?? 7.60;
      const minDelta = assetDef.min_delta_h ?? 0.05;
      const dbClyse = assetDef.deadband_clyse ?? HYDRO_DEADBANDS.clyse_head;
      const revDeadband = assetDef.reverse_lock_deadband ?? HYDRO_DEADBANDS.reverse_lock ?? 0.10;

      // Downstream Sensor Health & Flatline Inspection
      const secFreshness = evaluateStationFreshness(secReadings, {
        nowMs: options.nowMs ?? Date.now(),
        stationId: assetDef.downstream_station || assetDef.secondary_station
      });
      const isDownstreamHealthy = downstreamStage !== null && !secFreshness.isFlatlined && !secFreshness.isStale && !secFreshness.isOffline;

      // [RULE-PROV-01 / RULE-SUB-01] Empirical ground truth (EA Monk's Leaze Gate camera, Dec 2026):
      // When downstream intake 52234 is flatlined/stale/offline, neither upstream Parrett stage (52233)
      // nor downstream Beer Wall (52157, which rises from local catchment runoff) proves EA penstock
      // gates are open. Suppress automated DIVERTING events until 52234 telemetry is healthy.
      const deltaH = downstreamStage !== null ? Number((stage - downstreamStage).toFixed(2)) : 0;
      const revDeltaH = downstreamStage !== null ? Number((downstreamStage - stage).toFixed(2)) : 0;
      const isUpstreamElevated = (stage >= Z_trig - dbClyse) || currentSt === 'DIVERTING' || currentSt === 'REVERSE_LOCK';
      const isAboveDiversionTrigger = (stage >= Z_trig) || (currentSt === 'DIVERTING' && stage >= Z_trig - dbClyse);

      if (isDownstreamHealthy && isUpstreamElevated && (revDeltaH >= revDeadband)) {
        evaluatedState = 'REVERSE_LOCK';
        evaluatedSeverity = 3;
      } else if (isDownstreamHealthy && stage >= Z_trig && (downstreamStage >= Z_cap || deltaH < minDelta)) {
        evaluatedState = 'THROTTLED';
        evaluatedSeverity = 3;
      } else if (isAboveDiversionTrigger && isDownstreamHealthy) {
        evaluatedState = 'DIVERTING';
        evaluatedSeverity = 2;
      } else {
        evaluatedState = 'CLOSED';
        evaluatedSeverity = 1;
      }

      if (evaluatedState === 'REVERSE_LOCK') {
        clearanceM = Number((stage - downstreamStage).toFixed(3));
        clearanceDescriptor = 'differential head';
        const revCm = Math.round(Math.abs(deltaH) * 100);
        narrative = `Downstream tailwater higher than river (-${revCm}cm differential head). Monk's Leaze Clyse sealed to prevent reverse flooding.`;
      } else if (evaluatedState === 'THROTTLED') {
        clearanceM = downstreamStage !== null ? Number((stage - downstreamStage).toFixed(3)) : Number((Z_trig - stage).toFixed(3));
        clearanceDescriptor = downstreamStage !== null ? 'differential head' : 'diversion trigger';
        narrative = `Sowy Relief Channel downstream full (${downstreamStage?.toFixed(2)}m AOD). Diversion throttled.`;
      } else if (evaluatedState === 'DIVERTING') {
        clearanceM = downstreamStage !== null ? Number((stage - downstreamStage).toFixed(3)) : Number((Z_trig - stage).toFixed(3));
        clearanceDescriptor = downstreamStage !== null ? 'differential head' : 'diversion trigger';
        narrative = `Penstock gates open: actively diverting excess floodwaters into Sowy Relief Channel.`;
      } else if (isAboveDiversionTrigger && !isDownstreamHealthy) {
        clearanceM = Number((Z_trig - stage).toFixed(3));
        clearanceDescriptor = 'diversion trigger';
        narrative = `Upstream Parrett (${stage.toFixed(2)}m AOD) exceeds ${Z_trig.toFixed(2)}m AOD reference trigger, but downstream intake 52234 is ${secFreshness.isFlatlined ? 'flatlined/ponded' : 'stale/unavailable'} and EA gate-position SCADA is not broadcast. Check the Monk's Leaze Gate optical camera to visually confirm whether the gate is raised.`;
      } else {
        clearanceM = Number((Z_trig - stage).toFixed(3));
        clearanceDescriptor = 'diversion trigger';
        narrative = `Monk's Leaze Clyse gates closed in routine agricultural penning/river conveyance mode.`;
      }
      break;
    }

    case 'gauge':
    default: {
      const reg = STATION_REGISTRY[assetDef.station_id || assetDef.asset_id];
      const isRel = reg?.datum_offset_mAOD === null || Boolean(reg?.is_relative_datum) || Boolean(assetDef.is_relative_datum);
      const unitLabel = isRel ? (reg?.stage_unit || assetDef.stage_unit || 'm') : 'm AOD';
      const Z_alert = isRel
        ? (assetDef.alert_elevation_local_m ?? reg?.alert_level_local_m ?? null)
        : (assetDef.alert_elevation_mAOD ?? reg?.alert_level_mAOD ?? reg?.thresholds?.alert?.value ?? null);
      const dbAlert = assetDef.deadband_alert ?? HYDRO_DEADBANDS.river_gauge;

      if (Z_alert !== null && Z_alert !== undefined) {
        if (currentSt === 'ALERT') {
          if (stage >= Z_alert - dbAlert) {
            evaluatedState = 'ALERT';
            evaluatedSeverity = 3;
          } else {
            evaluatedState = 'NORMAL';
            evaluatedSeverity = 1;
          }
        } else {
          if (stage >= Z_alert) {
            evaluatedState = 'ALERT';
            evaluatedSeverity = 3;
          } else {
            evaluatedState = 'NORMAL';
            evaluatedSeverity = 1;
          }
        }
      } else {
        evaluatedState = 'NORMAL';
        evaluatedSeverity = 1;
      }

      clearanceM = (Z_alert !== null && Z_alert !== undefined) ? Number((Z_alert - stage).toFixed(3)) : null;
      clearanceDescriptor = isRel ? 'local typical high' : 'typical high range';
      narrative = evaluatedState === 'ALERT'
        ? `${assetDef.name} is above the Environment Agency ${isRel ? 'local typical-high level' : 'typical high range'} (${stage.toFixed(2)} ${unitLabel}).`
        : `${assetDef.name} within typical seasonal envelope (${stage.toFixed(2)} ${unitLabel}).`;
      break;
    }
  }

  const trend_vector = computeTrendVector(readings);
  const clearance_text = clearanceM !== null ? formatClearanceText(clearanceM, clearanceDescriptor) : 'Clearance N/A';

  const assetStationId = assetDef.station_id || assetDef.asset_id;
  const assetReg = STATION_REGISTRY[assetStationId];
  const isAssetRelative = Boolean(
    assetDef.asset_type === 'gauge'
    && assetReg
    && (assetReg.datum_offset_mAOD === null || assetReg.is_relative_datum)
  );
  const activeTriggerStage = isAssetRelative
    ? (activeSession?.trigger_stage_local_m ?? null)
    : (activeSession?.trigger_stage_mAOD ?? null);
  const activePeakStage = isAssetRelative
    ? (activeSession?.peak_stage_local_m ?? null)
    : (activeSession?.peak_stage_mAOD ?? null);

  // State Transition & Debounce Window logic
  let action = 'NONE';
  let from_state = activeSession?.to_state || getNominalStateForAssetType(assetDef.asset_type);
  let to_state = evaluatedState;
  let severity_tier = evaluatedSeverity;
  let start_time = activeSession?.start_time || null;
  let end_time = null;
  let duration_seconds = null;
  let resolvedTriggerStage = activeTriggerStage ?? stage;
  let resolvedPeakStage = activePeakStage ?? stage;
  let peak_time = activeSession?.peak_time || activeSession?.start_time || readingTime;
  let trigger_rate_15m_m_per_hr = activeSession?.trigger_rate_15m_m_per_hr ?? null;
  let trigger_rate_1h_m_per_hr = activeSession?.trigger_rate_1h_m_per_hr ?? null;
  let trigger_rate_3h_m_per_hr = activeSession?.trigger_rate_3h_m_per_hr ?? null;
  let max_rate_1h_m_per_hr = activeSession?.max_rate_1h_m_per_hr ?? null;
  let consecutiveNominalCount = activeSession?.consecutiveNominalCount || 0;
  let firstNominalReading = activeSession?.firstNominalReading || null;

  if (evaluatedSeverity >= 2) {
    // Elevated incident condition
    if (!activeSession || activeSession.status === 'CLOSED') {
      action = 'OPEN';
      start_time = readingTime;
      resolvedTriggerStage = stage;
      resolvedPeakStage = stage;
      peak_time = readingTime;
      trigger_rate_15m_m_per_hr = currentRate15m;
      trigger_rate_1h_m_per_hr = currentRate1h;
      trigger_rate_3h_m_per_hr = currentRate3h;
      max_rate_1h_m_per_hr = currentRate1h;
      severity_tier = evaluatedSeverity;
      consecutiveNominalCount = 0;
      firstNominalReading = null;
    } else {
      action = 'UPDATE';
      // Plateau invariant [RULE-HUM-01]: Only advance peak_time and peak stage on strict increase (> +0.001m)
      if (stage !== null && stage > (activePeakStage ?? stage) + 0.001) {
        resolvedPeakStage = stage;
        peak_time = readingTime;
      } else {
        resolvedPeakStage = activePeakStage ?? stage;
        peak_time = activeSession.peak_time || activeSession.start_time || readingTime;
      }

      // Max 1-hour rate tracking
      if (currentRate1h !== null) {
        if (max_rate_1h_m_per_hr === null || currentRate1h > max_rate_1h_m_per_hr) {
          max_rate_1h_m_per_hr = currentRate1h;
        }
      }

      consecutiveNominalCount = 0;
      firstNominalReading = null;
    }
  } else {
    // Nominal state (severity_tier === 1)
    if (!activeSession || activeSession.status === 'CLOSED') {
      action = 'NONE';
      to_state = evaluatedState;
      severity_tier = 1;
    } else {
      // Transitioning towards closure: enforce 30-minute debounce window (2 consecutive nominal readings)
      if (consecutiveNominalCount === 0) {
        action = 'UPDATE';
        consecutiveNominalCount = 1;
        firstNominalReading = { dateTime: readingTime, value: stage };
        to_state = activeSession.to_state; // Keep elevated badge during debounce window
        severity_tier = activeSession.severity_tier ?? 2; // Latch peak severity during recovery debounce
        resolvedPeakStage = activePeakStage ?? stage; // Latch peak stage during recovery debounce
        peak_time = activeSession.peak_time || activeSession.start_time || readingTime;
        max_rate_1h_m_per_hr = activeSession.max_rate_1h_m_per_hr;
        narrative = `${assetDef.name} level receding below threshold; confirming 30-min debounce recovery (1/2 confirmed)...`;
      } else {
        // Second consecutive nominal reading! Close event.
        action = 'CLOSE';
        to_state = evaluatedState;
        severity_tier = 1;
        resolvedPeakStage = activePeakStage; // Retain peak stage on close
        peak_time = activeSession.peak_time || activeSession.start_time || readingTime;
        max_rate_1h_m_per_hr = activeSession.max_rate_1h_m_per_hr;
        end_time = firstNominalReading?.dateTime || readingTime;
        duration_seconds = Math.max(0, Math.floor((new Date(end_time).getTime() - new Date(start_time).getTime()) / 1000));
        narrative = `${assetDef.name} incident concluded after confirmed nominal recovery window.`;
      }
    }
  }

  const trigger_stage_mAOD = isAssetRelative ? null : resolvedTriggerStage;
  const peak_stage_mAOD = isAssetRelative ? null : resolvedPeakStage;
  const trigger_stage_local_m = isAssetRelative ? resolvedTriggerStage : null;
  const peak_stage_local_m = isAssetRelative ? resolvedPeakStage : null;

  return {
    action,
    asset_type: assetDef.asset_type,
    asset_id: assetDef.asset_id,
    from_state,
    to_state,
    severity_tier,
    stage_mAOD: isAssetRelative ? null : stage,
    ...(isAssetRelative ? {
      stage_local: stage,
      stage_unit: assetReg.stage_unit || 'm',
      is_relative_datum: true
    } : {}),
    trigger_stage_mAOD,
    peak_stage_mAOD,
    trigger_stage_local_m,
    peak_stage_local_m,
    peak_time,
    trigger_rate_15m_m_per_hr,
    trigger_rate_1h_m_per_hr,
    trigger_rate_3h_m_per_hr,
    max_rate_1h_m_per_hr,
    clearance_m: clearanceM,
    clearance_text,
    trend_vector,
    stage_rates: stageRates,
    regime_signature,
    narrative,
    start_time,
    end_time,
    duration_seconds,
    session_updates: {
      consecutiveNominalCount,
      firstNominalReading,
      peak_stage_mAOD,
      peak_stage_local_m,
      peak_time,
      trigger_rate_15m_m_per_hr,
      trigger_rate_1h_m_per_hr,
      trigger_rate_3h_m_per_hr,
      max_rate_1h_m_per_hr
    }
  };
}

/**
 * Evaluates all canonical network assets in ASSET_DEFINITIONS against a station readings map
 * or calm baseflow fallback stages from STATION_REGISTRY [RULE-SSOT-01, RULE-PAR-01].
 *
 * @param {object} [readingsInput={}] - Map of station_id or measure_id to readings array or numeric stage (mAOD)
 * @param {object|Map|null} [seasonalRegimeOrSessions=null] - Seasonal regime ({ isSummer }) or active sessions map
 * @param {object|null} [seasonalRegimeArg=null] - Seasonal regime if second arg is active sessions
 * @param {object} [options={}]
 * @returns {Record<string, object>} Map of asset_id -> TransitionDecision with .status alias for .to_state
 */
export function evaluateAllAssets(readingsInput = {}, seasonalRegimeOrSessions = null, seasonalRegimeArg = null, options = {}) {
  let activeSessionsMap = null;
  let regime = seasonalRegimeArg;

  if (seasonalRegimeOrSessions && typeof seasonalRegimeOrSessions === 'object' && typeof seasonalRegimeOrSessions.isSummer === 'boolean') {
    regime = seasonalRegimeOrSessions;
  } else if (seasonalRegimeOrSessions instanceof Map) {
    activeSessionsMap = seasonalRegimeOrSessions;
  } else if (seasonalRegimeOrSessions && typeof seasonalRegimeOrSessions === 'object') {
    activeSessionsMap = new Map(Object.entries(seasonalRegimeOrSessions));
  }

  const resolvedRegime = regime || getSeasonalRegime();
  const nowIso = options.timestamp || new Date().toISOString();
  const normalizedReadings = {};

  for (const [stId, reg] of Object.entries(STATION_REGISTRY)) {
    const rawEntry = (readingsInput && typeof readingsInput === 'object')
      ? (readingsInput[stId] ?? readingsInput[reg.measure_id])
      : undefined;

    if (Array.isArray(rawEntry) && rawEntry.length > 0) {
      normalizedReadings[stId] = rawEntry;
    } else if (typeof rawEntry === 'number' && Number.isFinite(rawEntry)) {
      normalizedReadings[stId] = [{ value: rawEntry, dateTime: nowIso }];
    } else if (rawEntry && typeof rawEntry === 'object' && typeof rawEntry.value === 'number') {
      normalizedReadings[stId] = [{ value: rawEntry.value, dateTime: rawEntry.dateTime || nowIso }];
    } else {
      const fallbackVal = (reg.datum_offset_mAOD === null || reg.is_relative_datum)
        ? reg.fallback_stage_local_m
        : reg.fallback_stage_mAOD;
      normalizedReadings[stId] = [{ value: fallbackVal, dateTime: nowIso }];
    }
  }

  const results = {};
  for (const [assetId, assetDef] of Object.entries(ASSET_DEFINITIONS)) {
    const activeSession = activeSessionsMap ? (activeSessionsMap.get(assetId) || null) : null;
    const decision = evaluateAssetTransition(assetDef, activeSession, normalizedReadings, resolvedRegime, options);
    results[assetId] = {
      ...decision,
      status: decision.to_state
    };
  }

  return results;
}

/**
 * Strict physical search windows and guardrails for rate-of-change calculations [RULE-SUB-01, RULE-HUM-01]
 * - 15m window: [10m, 25m] lookback, min 5m elapsed
 * - 1h window:  [45m, 75m] lookback, min 30m elapsed
 * - 3h window:  [150m, 210m] lookback, min 120m elapsed
 */
export const RATE_TOLERANCE_WINDOWS = Object.freeze({
  window_15m: Object.freeze({
    targetMs: 15 * 60 * 1000,
    minMs: 10 * 60 * 1000,
    maxMs: 25 * 60 * 1000,
    minElapsedMs: 5 * 60 * 1000
  }),
  window_1h: Object.freeze({
    targetMs: 60 * 60 * 1000,
    minMs: 45 * 60 * 1000,
    maxMs: 75 * 60 * 1000,
    minElapsedMs: 30 * 60 * 1000
  }),
  window_3h: Object.freeze({
    targetMs: 180 * 60 * 1000,
    minMs: 150 * 60 * 1000,
    maxMs: 210 * 60 * 1000,
    minElapsedMs: 120 * 60 * 1000
  })
});

/**
 * Extracts numeric value and millisecond timestamp from a reading object or primitive.
 * @param {any} item
 * @returns {{ value: number, dateTime: string|null, ms: number|null }|null}
 */
export function extractReadingMeta(item) {
  if (item === null || item === undefined) return null;
  const rawVal = (typeof item === 'object' && item !== null) ? item.value : item;
  if (rawVal === null || rawVal === undefined || isNaN(rawVal)) return null;
  const numVal = Number(rawVal);
  if (!Number.isFinite(numVal)) return null;

  const dt = (typeof item === 'object' && item?.dateTime) ? item.dateTime : null;
  let ms = null;
  if (dt) {
    const parsed = typeof dt === 'number' ? dt : Date.parse(dt);
    if (!isNaN(parsed)) ms = parsed;
  }

  return {
    value: numVal,
    dateTime: dt,
    ms
  };
}

function findBestWindowRef(valid, startIdx, endIdx, targetMs, win) {
  let best = null;
  let minDiff = Infinity;
  for (let k = startIdx; k < endIdx; k++) {
    const elapsedMs = targetMs - valid[k].meta.ms;
    if (elapsedMs < win.minMs) break; // valid is sorted ascending; elapsedMs decreases monotonically
    if (elapsedMs <= win.maxMs) {
      const diff = Math.abs(elapsedMs - win.targetMs);
      if (diff < minDiff) {
        minDiff = diff;
        best = { ref: valid[k].meta, elapsedMs };
      }
    }
  }
  return best;
}

function buildWindowRates(targetVal, best15, best1h, best3h) {
  const { window_15m, window_1h, window_3h } = RATE_TOLERANCE_WINDOWS;
  let delta_15m_m = null;
  let rate_15m_m_per_hr = null;
  if (best15 && best15.elapsedMs >= window_15m.minElapsedMs) {
    delta_15m_m = Number((targetVal - best15.ref.value).toFixed(3));
    rate_15m_m_per_hr = Number((delta_15m_m / (best15.elapsedMs / 3600000)).toFixed(3));
  }
  const rate_1h_m_per_hr = (best1h && best1h.elapsedMs >= window_1h.minElapsedMs)
    ? Number(((targetVal - best1h.ref.value) / (best1h.elapsedMs / 3600000)).toFixed(3))
    : null;
  const rate_3h_m_per_hr = (best3h && best3h.elapsedMs >= window_3h.minElapsedMs)
    ? Number(((targetVal - best3h.ref.value) / (best3h.elapsedMs / 3600000)).toFixed(3))
    : null;
  return { delta_15m_m, rate_15m_m_per_hr, rate_1h_m_per_hr, rate_3h_m_per_hr };
}

/**
 * Computes exact gap-safe stage rates for a single target reading relative to historical readings.
 * Returns null for any scale where no valid reference reading exists within the physical tolerance window [RULE-SUB-01].
 * 
 * @param {Array} readings - Array of readings (defaults to index 0 as target)
 * @param {number} [targetIndex=0] - Index of reading to compute rates for
 * @returns {{ delta_15m_m: number|null, rate_15m_m_per_hr: number|null, rate_1h_m_per_hr: number|null, rate_3h_m_per_hr: number|null }}
 */
export function computeStageRates(readings, targetIndex = 0) {
  if (!Array.isArray(readings) || readings.length === 0 || targetIndex < 0 || targetIndex >= readings.length) {
    return { delta_15m_m: null, rate_15m_m_per_hr: null, rate_1h_m_per_hr: null, rate_3h_m_per_hr: null };
  }

  const target = extractReadingMeta(readings[targetIndex]);
  if (!target || target.ms === null) {
    return { delta_15m_m: null, rate_15m_m_per_hr: null, rate_1h_m_per_hr: null, rate_3h_m_per_hr: null };
  }

  const { window_15m, window_1h, window_3h } = RATE_TOLERANCE_WINDOWS;
  let best15 = null;
  let minDiff15 = Infinity;
  let best1h = null;
  let minDiff1h = Infinity;
  let best3h = null;
  let minDiff3h = Infinity;

  for (let i = 0; i < readings.length; i++) {
    if (i === targetIndex) continue;
    const ref = extractReadingMeta(readings[i]);
    if (!ref || ref.ms === null) continue;

    // Strictly backward in time
    const elapsedMs = target.ms - ref.ms;
    if (elapsedMs <= 0) continue;

    if (elapsedMs >= window_15m.minMs && elapsedMs <= window_15m.maxMs) {
      const diff = Math.abs(elapsedMs - window_15m.targetMs);
      if (diff < minDiff15) {
        minDiff15 = diff;
        best15 = { ref, elapsedMs };
      }
    }
    if (elapsedMs >= window_1h.minMs && elapsedMs <= window_1h.maxMs) {
      const diff = Math.abs(elapsedMs - window_1h.targetMs);
      if (diff < minDiff1h) {
        minDiff1h = diff;
        best1h = { ref, elapsedMs };
      }
    }
    if (elapsedMs >= window_3h.minMs && elapsedMs <= window_3h.maxMs) {
      const diff = Math.abs(elapsedMs - window_3h.targetMs);
      if (diff < minDiff3h) {
        minDiff3h = diff;
        best3h = { ref, elapsedMs };
      }
    }
  }

  return buildWindowRates(target.value, best15, best1h, best3h);
}

/**
 * Computes stage rates across a batch of readings in strictly O(N) linear time using monotonic pointers.
 * Suitable for high-volume backfills (up to 10,000 readings) without blocking the Node.js event loop.
 * 
 * @param {Array} readings - Array of reading items
 * @returns {Array<object>} Array of items decorated with rate fields
 */
export function computeBatchStageRates(readings) {
  if (!Array.isArray(readings) || readings.length === 0) {
    return [];
  }

  const len = readings.length;
  const items = new Array(len);
  const valid = [];
  for (let i = 0; i < len; i++) {
    const r = readings[i];
    const meta = extractReadingMeta(r);
    const entry = { original: r, originalIndex: i, meta };
    items[i] = entry;
    if (meta && meta.ms !== null) valid.push(entry);
  }

  valid.sort((a, b) => a.meta.ms - b.meta.ms);

  const { window_15m, window_1h, window_3h } = RATE_TOLERANCE_WINDOWS;
  let p15 = 0;
  let p1h = 0;
  let p3h = 0;
  const emptyRates = { delta_15m_m: null, rate_15m_m_per_hr: null, rate_1h_m_per_hr: null, rate_3h_m_per_hr: null };
  const ratesByIndex = new Array(len).fill(emptyRates);

  for (let i = 0; i < valid.length; i++) {
    const target = valid[i].meta;
    while (p15 < i && (target.ms - valid[p15].meta.ms) > window_15m.maxMs) p15++;
    while (p1h < i && (target.ms - valid[p1h].meta.ms) > window_1h.maxMs) p1h++;
    while (p3h < i && (target.ms - valid[p3h].meta.ms) > window_3h.maxMs) p3h++;

    const best15 = findBestWindowRef(valid, p15, i, target.ms, window_15m);
    const best1h = findBestWindowRef(valid, p1h, i, target.ms, window_1h);
    const best3h = findBestWindowRef(valid, p3h, i, target.ms, window_3h);
    ratesByIndex[valid[i].originalIndex] = buildWindowRates(target.value, best15, best1h, best3h);
  }

  const out = new Array(len);
  for (let i = 0; i < len; i++) {
    const orig = items[i].original;
    const rates = ratesByIndex[i];
    out[i] = (typeof orig === 'object' && orig !== null)
      ? { ...orig, ...rates }
      : { value: orig, ...rates };
  }
  return out;
}

/**
 * Calculates rate of change in stage over 3 hours (dh/dt in m/h)
 * Preserved for backward compatibility, delegates to computeStageRates.
 * 
 * @param {Array} readings 
 * @returns {number} rate in m/h rounded to 3 decimal places
 */
export function computeRateOfChange3h(readings) {
  const rates = computeStageRates(readings, 0);
  return rates.rate_3h_m_per_hr ?? 0;
}

/**
 * Stations governed by pumped drain/moor sawtooth cycles (6h OLS cycle-matched trajectory).
 * Open fluvial gauges use 1h / 3h windows.
 */
export const PUMPED_TRAJECTORY_STATION_IDS = Object.freeze(['52127', '52159', '52152', '52155']);

const PUMPED_TRAJECTORY_SET = new Set(PUMPED_TRAJECTORY_STATION_IDS);

export const TRAJECTORY_ENGINE_CONSTANTS = Object.freeze({
  PUMPED_WINDOW_HOURS: 6,
  PUMPED_MIN_READINGS: 12,
  PUMPED_MIN_SPAN_HOURS: 4.5,
  PUMPED_RATE_RISE_DEADBAND_CM_HR: 0.5,
  PUMPED_RATE_FALL_DEADBAND_CM_HR: -0.2,
  PUMPED_INFLECTION_ACCEL_CM_HR: 0.5,
  PUMPED_INFLECTION_DECEL_CM_HR: -0.5,
  PUMPED_FALL_INFLECTION_CM_HR: 0.3,
  SAWTOOTH_LOOKBACK_HOURS: 12,
  SAWTOOTH_DRAWDOWN_STEP_M: -0.02,
  SAWTOOTH_MAX_GAP_MIN: 45,
  SAWTOOTH_MAX_SPAN_M: 0.16,
  SAWTOOTH_MAX_ABS_NET_M: 0.06,
  SAWTOOTH_MIN_NET_BREAKOUT_M: 0.08,
  ROUTINE_BAND_OFFSET_M: 0.25,
  PERSISTENCE_SLOTS: 4,
  FLUVIAL_RATE_DEADBAND_CM_HR: 1.0,
  FLUVIAL_INFLECTION_DEADBAND_CM_HR: 1.0,
  RUNWAY_MAX_HOURS: 12,
  RUNWAY_DECEL_MAX_CLEARANCE_M: 0.60,
  CLYSE_HEADROOM_WARN_M: 0.30,
  CLYSE_HEADROOM_SHRINK_CM_HR: -1.0
});

/**
 * Empirical Jan–Feb 2026 observed stage drawdown speed bands (ea_somerset_archive.db + telemetry.db).
 * Strictly historical observed stage recession rates (cm/h) — zero cumecs or unmeasured pump telemetry [RULE-CALC-01].
 */
export const OBSERVED_DRAWDOWN_BANDS = Object.freeze({
  '52127': Object.freeze([
    Object.freeze({ minStageM: 6.50, maxStageM: null, label: 'High Storage (>6.50m)', p25CmHr: -0.55, medianCmHr: -0.45, p75CmHr: -0.32, fastestCmHr: -1.30 }),
    Object.freeze({ minStageM: 5.80, maxStageM: 6.50, label: 'Mobile Pump Band (5.80–6.50m)', p25CmHr: -0.82, medianCmHr: -0.61, p75CmHr: -0.52, fastestCmHr: -0.97 }),
    Object.freeze({ minStageM: 4.60, maxStageM: 5.80, label: 'Fixed Duty Band (4.60–5.80m)', p25CmHr: -1.20, medianCmHr: -0.85, p75CmHr: -0.55, fastestCmHr: -4.88 })
  ]),
  '52159': Object.freeze([
    Object.freeze({ minStageM: 3.80, maxStageM: null, label: 'High Storage (>3.80m)', p25CmHr: -0.44, medianCmHr: -0.33, p75CmHr: -0.26, fastestCmHr: -1.06 }),
    Object.freeze({ minStageM: 3.40, maxStageM: 3.80, label: 'Fixed Duty Band (3.40–3.80m)', p25CmHr: -0.86, medianCmHr: -0.42, p75CmHr: -0.35, fastestCmHr: -2.17 })
  ]),
  '52155': Object.freeze([
    Object.freeze({ minStageM: 5.17, maxStageM: null, label: 'High Sump (>5.17m)', p25CmHr: -0.47, medianCmHr: -0.33, p75CmHr: -0.26, fastestCmHr: -12.88 }),
    Object.freeze({ minStageM: 4.80, maxStageM: 5.17, label: 'Lower Sump Recession (4.80–5.17m)', p25CmHr: -0.57, medianCmHr: -0.43, p75CmHr: -0.29, fastestCmHr: -4.56 })
  ]),
  '52152': Object.freeze([
    Object.freeze({ minStageM: 6.00, maxStageM: null, label: 'Drain Recession (>=6.00m)', p25CmHr: -0.37, medianCmHr: -0.30, p75CmHr: -0.25, fastestCmHr: -11.14 })
  ])
});

/**
 * Resolves raw reading array for a station from a measures map using STATION_REGISTRY [RULE-SSOT-01].
 */
export function getStationReadingsFromMeasures(measures, stationId, registry = STATION_REGISTRY) {
  if (!measures || typeof measures !== 'object' || !stationId) return [];
  const reg = registry?.[stationId];
  if (reg?.measure_id && Array.isArray(measures[reg.measure_id])) {
    return measures[reg.measure_id];
  }
  if (Array.isArray(reg?.alt_measure_ids)) {
    for (const altId of reg.alt_measure_ids) {
      if (Array.isArray(measures[altId])) return measures[altId];
    }
  }
  if (Array.isArray(measures[stationId])) {
    return measures[stationId];
  }
  return [];
}

/**
 * Returns ascending sorted surveyed / EA Trigger-Plan thresholds for bounded runway estimation [RULE-THRESH-01].
 */
export function getStationRunwayTargets(stationId, registry = STATION_REGISTRY) {
  const reg = registry?.[stationId];
  if (!reg) return [];
  if (reg.is_relative_datum === true || reg.datum_offset_mAOD === null) {
    return typeof reg.alert_level_local_m === 'number' && Number.isFinite(reg.alert_level_local_m)
      ? [{ threshold: reg.alert_level_local_m, label: 'Local Alert', isLocal: true }]
      : [];
  }

  const targets = [];
  if (stationId === '52127') {
    targets.push(
      { threshold: CANONICAL_PUMP_THRESHOLDS.currymoor_ps.winter.mobile_order, label: 'Mobile Pumps Ordered' },
      { threshold: CANONICAL_PUMP_THRESHOLDS.currymoor_ps.winter.mobile_active, label: 'Mobile Pumps Active' },
      { threshold: HYDRO_THRESHOLDS['52127'].ALERT_MAOD, label: 'Critical Storage' },
      { threshold: ASSET_DEFINITIONS.cuts_road.crown_elevation_mAOD, label: 'Athelney crest' }
    );
  } else if (stationId === '52159') {
    targets.push(
      { threshold: HYDRO_THRESHOLDS['52159'].ALERT_MAOD, label: 'High Storage Alert' },
      { threshold: CANONICAL_PUMP_THRESHOLDS.saltmoor_ps.winter.mobile_order, label: 'Mobile Pumps Ordered' },
      { threshold: CANONICAL_PUMP_THRESHOLDS.saltmoor_ps.winter.mobile_active, label: 'Mobile Pumps Active' },
      { threshold: HYDRO_THRESHOLDS.NORTHMOOR.CRITICAL_MAOD, label: 'Critical Storage' }
    );
  } else if (stationId === '52152') {
    targets.push(
      { threshold: ASSET_DEFINITIONS.muchelney_access.caution_elevation_mAOD, label: 'Muchelney Caution' },
      { threshold: ASSET_DEFINITIONS.muchelney_access.crown_elevation_mAOD, label: 'Muchelney Road' },
      { threshold: HYDRO_THRESHOLDS['52152'].LONGLOAD_ROAD_MAOD, label: 'Long Load Road' }
    );
  } else if (stationId === '52120') {
    targets.push(
      { threshold: HYDRO_THRESHOLDS.HUISH_EPISCOPI.RIVER_CUTOFF_MAOD, label: 'pump cut-off' },
      { threshold: HYDRO_THRESHOLDS.HUISH_EPISCOPI.ALERT_MAOD, label: 'typical high range' }
    );
  } else if (stationId === '52118') {
    targets.push(
      { threshold: reg.alert_level_mAOD, label: 'typical high range' },
      { threshold: reg.crest_elevation_mAOD, label: 'Hookbridge crest' }
    );
  } else if (stationId === '52158') {
    targets.push(
      { threshold: reg.alert_level_mAOD, label: 'typical high range' },
      { threshold: reg.crest_elevation_mAOD, label: 'Baltmoor Wall crest' }
    );
  } else if (stationId === '52233') {
    targets.push(
      { threshold: HYDRO_THRESHOLDS.MONKS_LEAZE.TRIGGER_MAOD, label: 'Sowy diversion trigger' },
      { threshold: reg.alert_level_mAOD, label: 'typical high range' }
    );
  } else if (stationId === '52157') {
    targets.push(
      { threshold: reg.alert_level_mAOD, label: 'High channel flow' },
      { threshold: reg.ksd_conveyance_mAOD, label: 'Tilting weirs' },
      { threshold: reg.crest_elevation_mAOD, label: 'Beer Wall crest' }
    );
  } else {
    if (typeof reg.alert_level_mAOD === 'number' && Number.isFinite(reg.alert_level_mAOD)) {
      targets.push({ threshold: reg.alert_level_mAOD, label: 'typical high range' });
    }
    if (reg.node_type === 'spillway' && typeof reg.crest_elevation_mAOD === 'number' && Number.isFinite(reg.crest_elevation_mAOD)) {
      targets.push({ threshold: reg.crest_elevation_mAOD, label: 'Spillway crest' });
    }
  }

  return targets
    .filter(t => typeof t.threshold === 'number' && Number.isFinite(t.threshold))
    .sort((a, b) => a.threshold - b.threshold);
}

/**
 * Ordinary least-squares (OLS) slope in cm/h over a time-sorted ascending array of `{ ms, val }`.
 * Requires >= 12 readings spanning >= 4.5h to reject 60–90 min pump-sawtooth aliasing.
 */
export function computeOlsSlopeCmPerHr(points, options = {}) {
  const minReadings = options.minReadings ?? TRAJECTORY_ENGINE_CONSTANTS.PUMPED_MIN_READINGS;
  const minSpanMs = (options.minSpanHours ?? TRAJECTORY_ENGINE_CONSTANTS.PUMPED_MIN_SPAN_HOURS) * 3600000;
  if (!Array.isArray(points) || points.length < minReadings) return null;
  const t0 = points[0].ms;
  const tLast = points[points.length - 1].ms;
  if ((tLast - t0) < minSpanMs) return null;

  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumXY = 0;
  for (let i = 0; i < points.length; i++) {
    const x = (points[i].ms - t0) / 3600000;
    const y = points[i].val;
    sumX += x;
    sumY += y;
    sumXX += x * x;
    sumXY += x * y;
  }
  const n = points.length;
  const denom = n * sumXX - sumX * sumX;
  if (!(denom > 0)) return null;
  const slopeMPerHr = (n * sumXY - sumX * sumY) / denom;
  return Number((slopeMPerHr * 100).toFixed(2));
}

/**
 * Evaluates trailing 12h pump-sawtooth waveform characteristics (`hasDrawdownStep`, `span12h`, `net12h`, `isSawtooth`).
 */
export function evaluateSawtoothWaveform(points12h) {
  if (!Array.isArray(points12h) || points12h.length < 2) {
    return { hasDrawdownStep: false, span12h: 0, net12h: 0, isSawtooth: false };
  }
  const maxGapMs = TRAJECTORY_ENGINE_CONSTANTS.SAWTOOTH_MAX_GAP_MIN * 60000;
  let hasDrawdownStep = false;
  let minV = points12h[0].val;
  let maxV = points12h[0].val;
  for (let i = 1; i < points12h.length; i++) {
    const v = points12h[i].val;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
    if ((points12h[i].ms - points12h[i - 1].ms) <= maxGapMs) {
      if ((v - points12h[i - 1].val) <= TRAJECTORY_ENGINE_CONSTANTS.SAWTOOTH_DRAWDOWN_STEP_M) {
        hasDrawdownStep = true;
      }
    }
  }
  const span12h = Number((maxV - minV).toFixed(3));
  const net12h = Number((points12h[points12h.length - 1].val - points12h[0].val).toFixed(3));
  const isSawtooth = hasDrawdownStep && (
    span12h <= TRAJECTORY_ENGINE_CONSTANTS.SAWTOOTH_MAX_SPAN_M ||
    Math.abs(net12h) <= TRAJECTORY_ENGINE_CONSTANTS.SAWTOOTH_MAX_ABS_NET_M
  );
  return { hasDrawdownStep, span12h, net12h, isSawtooth };
}

/**
 * Matches an active falling stage rate (`<= -0.2 cm/h`) against empirical Jan–Feb 2026 observed drawdown bands.
 */
export function lookupObservedDrawdownBand(stationId, stageMAOD, rateCmPerHr) {
  if (rateCmPerHr === null || rateCmPerHr === undefined || rateCmPerHr > TRAJECTORY_ENGINE_CONSTANTS.PUMPED_RATE_FALL_DEADBAND_CM_HR) {
    return null;
  }
  if (typeof stageMAOD !== 'number' || !Number.isFinite(stageMAOD)) return null;
  const bands = OBSERVED_DRAWDOWN_BANDS[stationId];
  if (!Array.isArray(bands)) return null;

  const matched = bands.find(b =>
    stageMAOD >= b.minStageM && (b.maxStageM === null || stageMAOD < b.maxStageM)
  );
  if (!matched) return null;

  return {
    label: matched.label,
    median_cm_per_hr: matched.medianCmHr,
    p25_cm_per_hr: matched.p25CmHr,
    p75_cm_per_hr: matched.p75CmHr,
    fastest_cm_per_hr: matched.fastestCmHr,
    comparison_note: `Observed Jan–Feb 2026 ${matched.label} median: ${matched.medianCmHr.toFixed(2)} cm/h (typical ${matched.p75CmHr.toFixed(2)} to ${matched.p25CmHr.toFixed(2)} cm/h, fastest ${matched.fastestCmHr.toFixed(2)} cm/h)`
  };
}

/**
 * Computes bounded linear margin runway (<36h only), explicitly framed as a rate estimate [RULE-HUM-01].
 */
export function computeBoundedRunway(stationId, currentStage, rateCmPerHr, options = {}) {
  if (options.suppressed) return null;
  const minRiseRate = options.minRiseRateCmHr ?? TRAJECTORY_ENGINE_CONSTANTS.PUMPED_RATE_RISE_DEADBAND_CM_HR;
  if (typeof currentStage !== 'number' || !Number.isFinite(currentStage)) return null;
  if (typeof rateCmPerHr !== 'number' || !Number.isFinite(rateCmPerHr) || rateCmPerHr < minRiseRate) return null;

  const targets = getStationRunwayTargets(stationId, options.registry || STATION_REGISTRY);
  const nextTarget = targets.find(t => t.threshold > currentStage);
  if (!nextTarget) return null;

  const clearanceM = nextTarget.threshold - currentStage;
  const rateMPerHr = rateCmPerHr / 100;
  if (!(rateMPerHr > 0)) return null;

  const runwayHours = clearanceM / rateMPerHr;
  if (!(runwayHours > 0) || runwayHours >= TRAJECTORY_ENGINE_CONSTANTS.RUNWAY_MAX_HOURS) {
    return null;
  }

  const roundedHours = Number(runwayHours.toFixed(1));
  const hourStr = runwayHours < 1 ? '<1h' : `~${Math.round(runwayHours)}h`;
  return {
    hours: roundedHours,
    target_mAOD: nextTarget.isLocal ? null : nextTarget.threshold,
    ...(nextTarget.isLocal ? { target_local_m: nextTarget.threshold } : {}),
    target_label: nextTarget.label,
    clearance_m: Number(clearanceM.toFixed(2)),
    is_rate_estimate: true,
    label: `⏱️ ${hourStr} to ${nextTarget.label} (${nextTarget.threshold.toFixed(2)}m) at current rise rate`
  };
}

function formatSignedCmHr(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '0.0';
  const rounded = Number(val.toFixed(1));
  const sign = rounded > 0 ? '+' : '';
  return `${sign}${rounded.toFixed(1)}`;
}

/**
 * Computes cycle-matched trajectory metrics (rate, inflection, sawtooth suppression, bounded runway,
 * and empirical drawdown speed bands) for pumped drains/basins (`6h OLS`) and open fluvial gauges (`1h / 3h`).
 * Strictly suppresses all derived metrics whenever `isFlatlined || isStale || isOffline`.
 */
export function computeTrajectoryMetrics(readings, options = {}) {
  const stationId = options.stationId || null;
  const registry = options.registry || STATION_REGISTRY;
  const reg = stationId ? registry?.[stationId] : null;
  const isPumped = Boolean(options.isPumped ?? (stationId && PUMPED_TRAJECTORY_SET.has(stationId)));
  const isRel = Boolean(reg?.is_relative_datum === true || reg?.datum_offset_mAOD === null);
  const datumOffset = (options.readingsAreMAOD === true || isRel)
    ? 0
    : (typeof options.datumOffset === 'number' ? options.datumOffset : (reg?.datum_offset_mAOD ?? 0));

  const windowHours = isPumped ? TRAJECTORY_ENGINE_CONSTANTS.PUMPED_WINDOW_HOURS : 1;
  const inflectionWindowHours = isPumped ? TRAJECTORY_ENGINE_CONSTANTS.PUMPED_WINDOW_HOURS : 3;

  const nowMs = options.nowMs ?? Date.now();
  const freshness = options.freshness || evaluateStationFreshness(readings, { nowMs, stationId });

  const sortedAsc = [];
  if (Array.isArray(readings)) {
    for (let i = 0; i < readings.length; i++) {
      const meta = extractReadingMeta(readings[i]);
      if (meta && meta.ms !== null) {
        sortedAsc.push({ ms: meta.ms, val: meta.value + datumOffset });
      }
    }
    sortedAsc.sort((a, b) => a.ms - b.ms);
  }

  const latestValFromSeries = sortedAsc.length > 0 ? sortedAsc[sortedAsc.length - 1].val : null;
  const currentStageMAOD = isRel
    ? null
    : (typeof options.stageMAOD === 'number' && Number.isFinite(options.stageMAOD)
      ? options.stageMAOD
      : (latestValFromSeries !== null ? Number(latestValFromSeries.toFixed(3)) : null));
  const currentStageLocalM = isRel
    ? (typeof options.stageLocalM === 'number' && Number.isFinite(options.stageLocalM)
      ? options.stageLocalM
      : (latestValFromSeries !== null ? Number(latestValFromSeries.toFixed(3)) : null))
    : null;
  const currentCompareStage = isRel ? currentStageLocalM : currentStageMAOD;

  if (freshness.isFlatlined || freshness.isStale || freshness.isOffline) {
    const suppressionReason = freshness.isFlatlined ? 'FLATLINED' : (freshness.isOffline ? 'OFFLINE' : 'STALE');
    const staticText = currentStageMAOD !== null ? `${currentStageMAOD.toFixed(2)}m` : '--';
    const flatHoursText = freshness.flatlineHours ? `>${freshness.flatlineHours}h` : '>12h';
    return {
      station_id: stationId,
      window_hours: windowHours,
      inflection_window_hours: inflectionWindowHours,
      is_pumped_basin: isPumped,
      suppressed: true,
      suppression_reason: suppressionReason,
      freshness_status: suppressionReason,
      flatline_hours: freshness.flatlineHours ?? null,
      static_stage_mAOD: currentStageMAOD,
      regime: 'SUPPRESSED',
      label: freshness.isFlatlined
        ? `❄️ SENSOR FROZEN (Static ${staticText} • ${flatHoursText})`
        : (freshness.isOffline ? '⚠️ SENSOR OFFLINE' : `🕒 TELEMETRY STALE (${freshness.ageHours ?? '--'}h)`),
      short_label: freshness.isFlatlined ? 'SENSOR FROZEN' : (freshness.isOffline ? 'SENSOR OFFLINE' : 'TELEMETRY STALE'),
      detail: freshness.isFlatlined
        ? 'Rate & runway paused while reading is frozen'
        : 'Rate & runway paused while sensor reading is stale or offline',
      rate_m_per_hr: null,
      rate_cm_per_hr: null,
      prior_rate_cm_per_hr: null,
      inflection_cm_per_hr: null,
      is_sawtooth_cycling: false,
      sawtooth_lost: false,
      net_12h_m: null,
      span_12h_m: null,
      runway: null,
      observed_drawdown_band: null,
      badge_tone: 'slate'
    };
  }

  let rateCmPerHr = null;
  let priorRateCmPerHr = null;
  let inflectionCmPerHr = null;
  let isSawtooth = false;
  let sawtoothLost = false;
  let net12hM = null;
  let span12hM = null;
  let regime = 'STEADY';
  let label = '→ 0.0 cm/h • Steady';
  let shortLabel = 'Steady';
  let detail = 'Within deadband';
  let badgeTone = 'slate';

  if (isPumped) {
    const evalSlotAt = (endIdx) => {
      const tMs = sortedAsc[endIdx].ms;
      const wNow = [];
      const wPrior = [];
      const w12 = [];
      for (let k = endIdx; k >= 0; k--) {
        const dt = tMs - sortedAsc[k].ms;
        if (dt > 12 * 3600000) break;
        w12.push(sortedAsc[k]);
        if (dt <= 6 * 3600000) wNow.push(sortedAsc[k]);
        if (dt >= 6 * 3600000 && dt <= 12 * 3600000) wPrior.push(sortedAsc[k]);
      }
      wNow.reverse();
      wPrior.reverse();
      w12.reverse();
      const r6 = computeOlsSlopeCmPerHr(wNow);
      const r6Prior = computeOlsSlopeCmPerHr(wPrior);
      const acc = (r6 !== null && r6Prior !== null) ? Number((r6 - r6Prior).toFixed(2)) : null;
      const wf = evaluateSawtoothWaveform(w12);
      const slotStage = sortedAsc[endIdx].val;
      const fallbackM = typeof options.fallbackStageMAOD === 'number'
        ? options.fallbackStageMAOD
        : (typeof reg?.fallback_stage_mAOD === 'number' ? reg.fallback_stage_mAOD : null);
      const isPureWaveformStation = stationId === '52152';
      const isAboveRoutineBand = isPureWaveformStation || fallbackM === null
        ? true
        : (slotStage > fallbackM + TRAJECTORY_ENGINE_CONSTANTS.ROUTINE_BAND_OFFSET_M);
      const isAccelCandidate = (
        r6 !== null &&
        acc !== null &&
        r6 >= TRAJECTORY_ENGINE_CONSTANTS.PUMPED_RATE_RISE_DEADBAND_CM_HR &&
        acc >= TRAJECTORY_ENGINE_CONSTANTS.PUMPED_INFLECTION_ACCEL_CM_HR &&
        !wf.isSawtooth &&
        wf.net12h >= TRAJECTORY_ENGINE_CONSTANTS.SAWTOOTH_MIN_NET_BREAKOUT_M &&
        isAboveRoutineBand
      );
      return { r6, r6Prior, acc, wf, isAboveRoutineBand, isPureWaveformStation, isAccelCandidate };
    };

    if (sortedAsc.length > 0) {
      const latestIdx = sortedAsc.length - 1;
      const latestEval = evalSlotAt(latestIdx);
      rateCmPerHr = latestEval.r6;
      priorRateCmPerHr = latestEval.r6Prior;
      inflectionCmPerHr = latestEval.acc;
      isSawtooth = latestEval.wf.isSawtooth;
      net12hM = latestEval.wf.net12h;
      span12hM = latestEval.wf.span12h;

      const requiredPersist = Math.max(1, options.persistenceSlots ?? TRAJECTORY_ENGINE_CONSTANTS.PERSISTENCE_SLOTS);
      let accelPersisted = latestEval.isAccelCandidate;
      if (accelPersisted && requiredPersist > 1) {
        if (latestIdx + 1 < requiredPersist) {
          accelPersisted = false;
        } else {
          for (let offset = 1; offset < requiredPersist; offset++) {
            if (!evalSlotAt(latestIdx - offset).isAccelCandidate) {
              accelPersisted = false;
              break;
            }
          }
        }
      }

      if (rateCmPerHr !== null) {
        const rateStr = formatSignedCmHr(rateCmPerHr);
        const riseDeadband = TRAJECTORY_ENGINE_CONSTANTS.PUMPED_RATE_RISE_DEADBAND_CM_HR;
        const fallDeadband = TRAJECTORY_ENGINE_CONSTANTS.PUMPED_RATE_FALL_DEADBAND_CM_HR;
        const decelGate = latestEval.isPureWaveformStation
          ? (!isSawtooth && net12hM >= TRAJECTORY_ENGINE_CONSTANTS.SAWTOOTH_MIN_NET_BREAKOUT_M)
          : (!isSawtooth && latestEval.isAboveRoutineBand);

        if (accelPersisted) {
          regime = 'RISING_ACCELERATING';
          sawtoothLost = !latestEval.wf.hasDrawdownStep;
          shortLabel = 'Climbing faster';
          label = `↗ ${rateStr} cm/h • Climbing faster`;
          detail = `6h rolling rate (${formatSignedCmHr(inflectionCmPerHr)} cm/h vs prior 6h)${sawtoothLost ? ' • Normal pump cycling lost' : ''}`;
          badgeTone = 'amber';
        } else if (
          rateCmPerHr >= riseDeadband &&
          inflectionCmPerHr !== null &&
          inflectionCmPerHr <= TRAJECTORY_ENGINE_CONSTANTS.PUMPED_INFLECTION_DECEL_CM_HR &&
          decelGate
        ) {
          regime = 'RISING_DECELERATING';
          sawtoothLost = !latestEval.wf.hasDrawdownStep;
          shortLabel = 'Still rising, climb slowing';
          label = `↗ ${rateStr} cm/h • Still rising, climb slowing`;
          detail = `6h rolling rate (${formatSignedCmHr(inflectionCmPerHr)} cm/h vs prior 6h)`;
          badgeTone = 'amber_slate';
        } else if (rateCmPerHr >= riseDeadband && !isSawtooth && (latestEval.isPureWaveformStation ? net12hM >= TRAJECTORY_ENGINE_CONSTANTS.SAWTOOTH_MIN_NET_BREAKOUT_M : latestEval.isAboveRoutineBand)) {
          regime = 'RISING_STEADY';
          sawtoothLost = !latestEval.wf.hasDrawdownStep;
          shortLabel = 'Rising';
          label = `↗ ${rateStr} cm/h • Rising`;
          detail = `6h rolling rate${inflectionCmPerHr !== null ? ` (${formatSignedCmHr(inflectionCmPerHr)} cm/h vs prior 6h)` : ''}`;
          badgeTone = 'amber_slate';
        } else if (!isSawtooth && rateCmPerHr <= fallDeadband) {
          if (inflectionCmPerHr !== null && inflectionCmPerHr <= -TRAJECTORY_ENGINE_CONSTANTS.PUMPED_FALL_INFLECTION_CM_HR) {
            regime = 'FALLING_ACCELERATING';
            shortLabel = 'Draining briskly';
            label = `↘ ${rateStr} cm/h • Draining briskly`;
            detail = `6h rolling rate (${formatSignedCmHr(inflectionCmPerHr)} cm/h vs prior 6h)`;
            badgeTone = 'emerald';
          } else if (inflectionCmPerHr !== null && inflectionCmPerHr >= TRAJECTORY_ENGINE_CONSTANTS.PUMPED_FALL_INFLECTION_CM_HR) {
            regime = 'FALLING_STALLING';
            shortLabel = 'Drawdown flattening';
            label = `↘ ${rateStr} cm/h • Drawdown flattening`;
            detail = `6h rolling rate (${formatSignedCmHr(inflectionCmPerHr)} cm/h vs prior 6h)`;
            badgeTone = 'sky';
          } else {
            regime = 'FALLING_STALLING';
            shortLabel = 'Draining steadily';
            label = `↘ ${rateStr} cm/h • Draining steadily`;
            detail = `6h rolling rate`;
            badgeTone = 'sky';
          }
        } else {
          regime = 'STEADY';
          shortLabel = isSawtooth ? 'Normal pump cycling' : 'Steady';
          label = `→ ${rateStr} cm/h (6h avg) • ${shortLabel}`;
          detail = isSawtooth
            ? 'Normal pump on/off cycling (smoothed over 6h)'
            : 'Level steady within 6h cycle-matched deadband';
          badgeTone = 'slate';
        }
      } else {
        label = '→ -- cm/h (6h avg) • Insufficient 6h data';
        shortLabel = 'Insufficient 6h data';
        detail = 'Requires >=12 readings across >=4.5h for cycle-matched 6h rate';
      }
    }
  } else {
    const descReadings = [...sortedAsc].reverse().map(p => ({ dateTime: p.ms, value: p.val }));
    const rates = computeStageRates(descReadings, 0);
    rateCmPerHr = rates.rate_1h_m_per_hr !== null ? Number((rates.rate_1h_m_per_hr * 100).toFixed(2)) : null;
    priorRateCmPerHr = rates.rate_3h_m_per_hr !== null ? Number((rates.rate_3h_m_per_hr * 100).toFixed(2)) : null;
    inflectionCmPerHr = (rateCmPerHr !== null && priorRateCmPerHr !== null)
      ? Number((rateCmPerHr - priorRateCmPerHr).toFixed(2))
      : null;

    if (rateCmPerHr !== null) {
      const rateStr = formatSignedCmHr(rateCmPerHr);
      const rDb = TRAJECTORY_ENGINE_CONSTANTS.FLUVIAL_RATE_DEADBAND_CM_HR;
      const iDb = TRAJECTORY_ENGINE_CONSTANTS.FLUVIAL_INFLECTION_DEADBAND_CM_HR;
      if (rateCmPerHr >= rDb) {
        if (inflectionCmPerHr !== null && inflectionCmPerHr >= iDb) {
          regime = 'RISING_ACCELERATING';
          shortLabel = 'Climbing faster';
          label = `↗ ${rateStr} cm/h • Climbing faster`;
          const isBeerWallBelowWeirs = stationId === '52157'
            && currentStageMAOD !== null
            && currentStageMAOD < (reg?.ksd_conveyance_mAOD ?? HYDRO_THRESHOLDS.BEERWALL.KSD_CONVEYANCE_MAOD);
          badgeTone = isBeerWallBelowWeirs ? 'amber_slate' : 'amber';
        } else if (inflectionCmPerHr !== null && inflectionCmPerHr <= -iDb) {
          regime = 'RISING_DECELERATING';
          shortLabel = 'Still rising, climb slowing';
          label = `↗ ${rateStr} cm/h • Still rising, climb slowing`;
          badgeTone = 'amber_slate';
        } else {
          regime = 'RISING_STEADY';
          shortLabel = 'Rising';
          label = `↗ ${rateStr} cm/h • Rising`;
          badgeTone = 'amber_slate';
        }
        detail = inflectionCmPerHr !== null ? `1h rate (${formatSignedCmHr(inflectionCmPerHr)} cm/h vs 3h)` : '1h rate';
      } else if (rateCmPerHr <= -rDb) {
        if (inflectionCmPerHr !== null && inflectionCmPerHr <= -iDb) {
          regime = 'FALLING_ACCELERATING';
          shortLabel = 'Draining briskly';
          label = `↘ ${rateStr} cm/h • Draining briskly`;
          badgeTone = 'emerald';
        } else if (inflectionCmPerHr !== null && inflectionCmPerHr >= iDb) {
          regime = 'FALLING_STALLING';
          shortLabel = 'Drawdown flattening';
          label = `↘ ${rateStr} cm/h • Drawdown flattening`;
          badgeTone = 'sky';
        } else {
          regime = 'FALLING_STALLING';
          shortLabel = 'Draining steadily';
          label = `↘ ${rateStr} cm/h • Draining steadily`;
          badgeTone = 'sky';
        }
        detail = inflectionCmPerHr !== null ? `1h rate (${formatSignedCmHr(inflectionCmPerHr)} cm/h vs 3h)` : '1h rate';
      } else {
        regime = 'STEADY';
        if (freshness.isSteadyQuietWater) {
          shortLabel = 'Steady penned water';
          label = `→ ${rateStr} cm/h • Steady penned water`;
          detail = 'Quiet penned drain within typical EA range';
        } else {
          shortLabel = 'Steady';
          label = `→ ${rateStr} cm/h (1h) • Steady`;
          detail = 'Within ±1.0 cm/h fluvial deadband';
        }
        badgeTone = 'slate';
      }
    } else {
      label = '→ -- cm/h (1h) • Insufficient data';
      shortLabel = 'Insufficient data';
      detail = 'Requires valid 1h lookback reading';
    }
  }

  const minRiseRate = isPumped
    ? TRAJECTORY_ENGINE_CONSTANTS.PUMPED_RATE_RISE_DEADBAND_CM_HR
    : TRAJECTORY_ENGINE_CONSTANTS.FLUVIAL_RATE_DEADBAND_CM_HR;
  const allowRunway = !isSawtooth && (
    regime === 'RISING_ACCELERATING' ||
    regime === 'RISING_DECELERATING' ||
    regime === 'RISING_STEADY'
  );
  let runway = allowRunway
    ? computeBoundedRunway(stationId, currentCompareStage, rateCmPerHr, {
        suppressed: false,
        minRiseRateCmHr: minRiseRate,
        registry
      })
    : null;
  if (
    !isPumped &&
    regime === 'RISING_DECELERATING' &&
    runway &&
    typeof runway.clearance_m === 'number' &&
    runway.clearance_m > TRAJECTORY_ENGINE_CONSTANTS.RUNWAY_DECEL_MAX_CLEARANCE_M
  ) {
    runway = null;
  }
  const observedDrawdownBand = (!isSawtooth && !isRel)
    ? lookupObservedDrawdownBand(stationId, currentStageMAOD, rateCmPerHr)
    : null;

  return {
    station_id: stationId,
    window_hours: windowHours,
    inflection_window_hours: inflectionWindowHours,
    is_pumped_basin: isPumped,
    suppressed: false,
    suppression_reason: null,
    freshness_status: 'FRESH',
    flatline_hours: null,
    static_stage_mAOD: null,
    regime,
    label,
    short_label: shortLabel,
    detail,
    rate_m_per_hr: rateCmPerHr !== null ? Number((rateCmPerHr / 100).toFixed(4)) : null,
    rate_cm_per_hr: rateCmPerHr,
    prior_rate_cm_per_hr: priorRateCmPerHr,
    inflection_cm_per_hr: inflectionCmPerHr,
    is_sawtooth_cycling: isSawtooth,
    sawtooth_lost: sawtoothLost,
    net_12h_m: net12hM,
    span_12h_m: span12hM,
    runway,
    observed_drawdown_band: observedDrawdownBand,
    badge_tone: badgeTone
  };
}

/**
 * Evaluates Huish Episcopi PS (52120 River Yeo) headroom to the 8.20 mAOD receiving-river pump cut-off
 * and its closing rate, ahead of Longload Main Drain (52152) spikes.
 */
export function evaluateHuishCutoffMargin(measuresOrReadings, options = {}) {
  const registry = options.registry || STATION_REGISTRY;
  const readings = Array.isArray(measuresOrReadings)
    ? measuresOrReadings
    : getStationReadingsFromMeasures(measuresOrReadings, '52120', registry);
  const cutoffM = HYDRO_THRESHOLDS.HUISH_EPISCOPI.RIVER_CUTOFF_MAOD;
  const nowMs = options.nowMs ?? Date.now();
  const traj = computeTrajectoryMetrics(readings, {
    stationId: '52120',
    nowMs,
    registry,
    readingsAreMAOD: options.readingsAreMAOD
  });

  const huishAnomaly = options.sensorIntegrity?.anomalies?.['52120'] || null;
  if (traj.suppressed || huishAnomaly) {
    return {
      station_id: '52120',
      cutoff_mAOD: cutoffM,
      stage_mAOD: huishAnomaly ? huishAnomaly.observed_mAOD : traj.static_stage_mAOD,
      headroom_m: null,
      is_cutoff: false,
      suppressed: true,
      suppression_reason: huishAnomaly ? 'SENSOR_ANOMALY' : traj.suppression_reason,
      closing_rate_cm_per_hr: null,
      runway_hours: null,
      status_label: huishAnomaly ? 'Trend forecasts paused (gauge reading check)' : traj.label,
      provenance_note: 'EA Huish Episcopi PS 8.20 mAOD receiving-river pump cut-off correlation (River Yeo 52120 -> Longload Drain 52152)'
    };
  }

  const reg = registry?.['52120'];
  const stageM = typeof options.stageMAOD === 'number' && Number.isFinite(options.stageMAOD)
    ? options.stageMAOD
    : extractStationStage(
        Array.isArray(measuresOrReadings) ? { [reg?.measure_id || '52120']: measuresOrReadings } : measuresOrReadings,
        '52120'
      );
  const headroomM = typeof stageM === 'number' && Number.isFinite(stageM)
    ? Number((cutoffM - stageM).toFixed(2))
    : null;
  const isCutoff = headroomM !== null ? headroomM <= 0 : false;
  const rateCmHr = traj.rate_cm_per_hr;
  const runwayHours = (!isCutoff && traj.runway && traj.runway.target_mAOD === cutoffM)
    ? traj.runway.hours
    : null;

  let statusLabel = '8.20m Cut-off Margin Unavailable';
  if (headroomM !== null) {
    const headroomStr = isCutoff
      ? `${Math.abs(headroomM).toFixed(2)}m above 8.20m cut-off`
      : `+${headroomM.toFixed(2)}m headroom`;
    let rateCue = 'Steady';
    if (typeof rateCmHr === 'number') {
      if (rateCmHr >= TRAJECTORY_ENGINE_CONSTANTS.FLUVIAL_RATE_DEADBAND_CM_HR) {
        rateCue = isCutoff ? `Rising +${rateCmHr.toFixed(1)} cm/h` : `Closing +${rateCmHr.toFixed(1)} cm/h`;
      } else if (rateCmHr <= -TRAJECTORY_ENGINE_CONSTANTS.FLUVIAL_RATE_DEADBAND_CM_HR) {
        rateCue = `Receding ${rateCmHr.toFixed(1)} cm/h`;
      }
    }
    const runwayCue = runwayHours !== null ? ` • ~${runwayHours < 1 ? '<1' : Math.round(runwayHours)}h to cut-off` : '';
    statusLabel = `${headroomStr} • ${rateCue}${runwayCue}`;
  }

  return {
    station_id: '52120',
    cutoff_mAOD: cutoffM,
    stage_mAOD: stageM,
    headroom_m: headroomM,
    is_cutoff: isCutoff,
    suppressed: false,
    suppression_reason: null,
    closing_rate_cm_per_hr: rateCmHr,
    runway_hours: runwayHours,
    status_label: statusLabel,
    provenance_note: 'EA Huish Episcopi PS 8.20 mAOD receiving-river pump cut-off correlation (River Yeo 52120 -> Longload Drain 52152)'
  };
}

/**
 * Evaluates Monk's Leaze Clyse differential head (52233 - 52234) and closing rate.
 * Strictly suppresses delta-h shrinkage alerts whenever 52234 (or 52233) is flatlined, stale, or offline.
 */
export function evaluateMonksClyseHeadroom(measures, options = {}) {
  const registry = options.registry || STATION_REGISTRY;
  const nowMs = options.nowMs ?? Date.now();
  const upReadings = getStationReadingsFromMeasures(measures, '52233', registry);
  const downReadings = getStationReadingsFromMeasures(measures, '52234', registry);

  const upTraj = computeTrajectoryMetrics(upReadings, { stationId: '52233', nowMs, registry });
  const downTraj = computeTrajectoryMetrics(downReadings, { stationId: '52234', nowMs, registry });
  const minDeltaH = HYDRO_THRESHOLDS.MONKS_LEAZE.MIN_DELTA_H;

  const upAnomaly = options.sensorIntegrity?.anomalies?.['52233'] || null;
  if (upTraj.suppressed || downTraj.suppressed || upAnomaly) {
    const reason = upAnomaly
      ? '52233_SENSOR_ANOMALY'
      : (downTraj.suppressed
        ? `52234_${downTraj.suppression_reason}`
        : `52233_${upTraj.suppression_reason}`);
    return {
      upstream_station_id: '52233',
      downstream_station_id: '52234',
      suppressed: true,
      suppression_reason: reason,
      delta_h_m: null,
      delta_h_rate_cm_per_hr: null,
      min_delta_h_m: minDeltaH,
      shrinkage_warning: false,
      status_label: upAnomaly
        ? 'Head differential paused (52233 gauge reading check)'
        : (downTraj.suppressed
          ? `Head differential paused (52234 ${downTraj.short_label.toLowerCase()})`
          : `Head differential paused (52233 ${upTraj.short_label.toLowerCase()})`)
    };
  }

  const upStage = extractStationStage(measures, '52233');
  const downStage = extractStationStage(measures, '52234');
  const deltaH = (typeof upStage === 'number' && typeof downStage === 'number')
    ? Number((upStage - downStage).toFixed(2))
    : null;
  const deltaHRate = (upTraj.rate_cm_per_hr !== null && downTraj.rate_cm_per_hr !== null)
    ? Number((upTraj.rate_cm_per_hr - downTraj.rate_cm_per_hr).toFixed(2))
    : null;
  const shrinkageWarning = (
    deltaH !== null &&
    deltaH > 0 &&
    deltaH <= TRAJECTORY_ENGINE_CONSTANTS.CLYSE_HEADROOM_WARN_M &&
    deltaHRate !== null &&
    deltaHRate <= TRAJECTORY_ENGINE_CONSTANTS.CLYSE_HEADROOM_SHRINK_CM_HR
  );

  let statusLabel = 'Head differential unavailable';
  if (deltaH !== null) {
    const deltaStr = `${deltaH >= 0 ? '+' : ''}${deltaH.toFixed(2)}m Δh`;
    const rateCue = deltaHRate !== null
      ? (deltaHRate <= TRAJECTORY_ENGINE_CONSTANTS.CLYSE_HEADROOM_SHRINK_CM_HR
        ? `Shrinking ${deltaHRate.toFixed(1)} cm/h`
        : (deltaHRate >= 1.0 ? `Widening +${deltaHRate.toFixed(1)} cm/h` : 'Steady'))
      : 'Steady';
    statusLabel = `${deltaStr} • ${rateCue}`;
  }

  return {
    upstream_station_id: '52233',
    downstream_station_id: '52234',
    suppressed: false,
    suppression_reason: null,
    delta_h_m: deltaH,
    delta_h_rate_cm_per_hr: deltaHRate,
    min_delta_h_m: minDeltaH,
    shrinkage_warning: shrinkageWarning,
    status_label: statusLabel
  };
}

/**
 * Computes trajectory metrics across all registered stations plus cut-off/headroom summaries [RULE-PAR-01].
 */
export function computeAllStationTrajectories(measures = {}, options = {}) {
  const registry = options.registry || STATION_REGISTRY;
  const nowMs = options.nowMs ?? Date.now();
  const sensorIntegrity = options.sensorIntegrity || evaluateSensorIntegrity(measures, { nowMs, registry });
  const stations = {};
  const stationIds = Object.keys(registry).sort();
  for (const stationId of stationIds) {
    const reg = registry[stationId];
    const isRel = reg?.datum_offset_mAOD === null || Boolean(reg?.is_relative_datum);
    const readings = getStationReadingsFromMeasures(measures, stationId, registry);
    const stageMAOD = isRel ? null : extractStationStage(measures, stationId);
    const stageLocalM = isRel ? extractStationLocalStage(measures, stationId) : null;
    let traj = computeTrajectoryMetrics(readings, {
      stationId,
      nowMs,
      stageMAOD,
      stageLocalM,
      registry
    });
    if (sensorIntegrity?.anomalies?.[stationId] && traj) {
      traj = {
        ...traj,
        suppressed: true,
        suppression_reason: 'SENSOR_ANOMALY',
        regime: 'SUPPRESSED',
        label: 'Trend forecasts paused (gauge reading check)',
        short_label: 'Trend forecasts paused',
        detail: sensorIntegrity.anomalies[stationId].message || 'Trend forecasts paused while gauge reading is checked.',
        rate_m_per_hr: null,
        rate_cm_per_hr: null,
        prior_rate_cm_per_hr: null,
        inflection_cm_per_hr: null,
        runway: null
      };
    }
    stations[stationId] = traj;
  }
  return {
    stations,
    huish_cutoff_margin: evaluateHuishCutoffMargin(measures, { nowMs, registry, sensorIntegrity }),
    monks_clyse_headroom: evaluateMonksClyseHeadroom(measures, { nowMs, registry, sensorIntegrity })
  };
}

/**
 * Returns true when an EA warning state represents an official Flood Warning
 * or Severe Flood Warning (Severity 1 or 2), accepting both live DB strings
 * ('RED_WARNING') and legacy shorthand ('WARNING').
 * Broad agricultural Flood Alerts ('AMBER_ALERT' / 'ALERT', Severity 3) return false.
 */
function isEAFloodWarningState(state) {
  return state === 'RED_WARNING' || state === 'WARNING';
}

/**
 * Evaluates highway passability for a single road corridor adhering strictly
 * to the Multi-Factor Passability Model [docs/road_network_passability_spec.md v3.0]
 * 
 * @param {object} assetDef - Definition from ASSET_DEFINITIONS
 * @param {Array|object} readingsSource - Readings array or measures map
 * @param {object|null} activeSession - Active event session from SQLite telemetry_events
 * @param {object} [options]
 * @returns {object} Evaluated road entity payload
 */
export function evaluateRoadCorridor(assetDef, readingsSource = [], activeSession = null, options = {}) {
  const stationId = assetDef.primary_station;
  let readings = [];
  let secReadings = [];

  const resolveStationReadings = (id) => {
    if (!id) return [];
    const stReg = STATION_REGISTRY[id];
    let list = readingsSource[id];
    if (!list && stReg?.measure_id) {
      list = readingsSource[stReg.measure_id];
    }
    if (!list && Array.isArray(stReg?.alt_measure_ids)) {
      for (const altId of stReg.alt_measure_ids) {
        if (readingsSource[altId]) {
          list = readingsSource[altId];
          break;
        }
      }
    }
    if (!list) {
      list = readingsSource[`${id}-level-stage-i-15_min-mAOD`]
        || readingsSource[`${id}-level-stage-i-15_min-mASD`]
        || [];
    }
    if (typeof list === 'number') {
      return Number.isFinite(list) ? [{ value: list, dateTime: options.timestamp || new Date().toISOString() }] : [];
    }
    return Array.isArray(list) ? list : [];
  };

  // Extract readings for primary station
  if (Array.isArray(readingsSource)) {
    readings = readingsSource;
  } else if (readingsSource && typeof readingsSource === 'object') {
    readings = resolveStationReadings(stationId);
    if (assetDef.secondary_station) {
      secReadings = resolveStationReadings(assetDef.secondary_station);
    }
  }

  // Datum offset correction if readings are mASD (e.g. Huish 52120 / Longload Drain 52152: +5.000m)
  const reg = STATION_REGISTRY[stationId];
  const datumOffset = reg?.datum_offset_mAOD || 0;

  const latestItem = readings[0];
  let rawStage = (typeof latestItem === 'object' && latestItem !== null) ? latestItem.value : latestItem;
  if (typeof rawStage === 'number' && Number.isFinite(rawStage) && datumOffset > 0 && rawStage < datumOffset) {
    rawStage = Number((rawStage + datumOffset).toFixed(3));
  }
  const stage = sanitizeStageValue(rawStage);
  const rawReadingTime = (typeof latestItem === 'object' && latestItem?.dateTime)
    ? latestItem.dateTime
    : options.timestamp;
  const parsedReadingMs = rawReadingTime ? Date.parse(rawReadingTime) : NaN;
  const readingTime = Number.isFinite(parsedReadingMs)
    ? new Date(parsedReadingMs).toISOString()
    : new Date().toISOString();

  const rateOfRise = computeRateOfChange3h(readings);
  const trendVector = computeTrendVector(readings);

  // EA Warning state (options or default INACTIVE)
  const eaWarningState = options.eaWarnings?.[assetDef.ea_warning_target_area] || options.eaWarningState || 'INACTIVE';
  const hasEAFloodWarning = isEAFloodWarningState(eaWarningState);

  const Z_crown = assetDef.crown_elevation_mAOD;
  const Z_caution = assetDef.caution_elevation_mAOD;
  const dbCrown = assetDef.deadband_crown ?? HYDRO_DEADBANDS.road_crown;
  const dbCaution = assetDef.deadband_caution ?? HYDRO_DEADBANDS.road_caution;

  // Handle offline sensor
  if (stage === null) {
    if (activeSession && activeSession.status === 'ACTIVE') {
      return {
        asset_type: 'road',
        asset_id: assetDef.asset_id,
        name: assetDef.name,
        corridor_type: assetDef.corridor_type || 'Highway Corridor',
        status: activeSession.to_state || 'PASSABLE',
        severity_tier: activeSession.severity_tier || 1,
        phase: activeSession.to_state === 'IMPASSABLE' ? 'SUBMERGED' : 'APPROACHING_FLOOD',
        primary_station: stationId,
        secondary_station: assetDef.secondary_station || null,
        driving_station_label: assetDef.driving_station_label || stationId,
        stage_mAOD: null,
        crown_elevation_mAOD: Z_crown,
        caution_elevation_mAOD: Z_caution,
        clearance_m: null,
        clearance_text: 'Telemetry interrupted',
        rate_of_rise_mh: 0,
        trend_vector: '— Steady',
        ea_warning_target_area: assetDef.ea_warning_target_area,
        ea_target_area_name: assetDef.ea_target_area_name,
        ea_warning_state: eaWarningState,
        submerged_end_time: null,
        dry_duration_hours: 0,
        daylight_dry_hours: 0,
        daylight_progress_percent: 0,
        inspection_window_met: false,
        camera_id: assetDef.camera_id || null,
        cam_url: assetDef.cam_url || null,
        cam_label: assetDef.cam_label || null,
        station_url: assetDef.station_url || null,
        survey_tier: assetDef.survey_tier || 'TIER_2_TRIGGER_PLAN',
        survey_label: assetDef.survey_label || '⚠️ TRIGGER PROTOCOL (PENDING SURVEY)',
        survey_tooltip: assetDef.survey_tooltip || '',
        badge_symbol: activeSession.to_state === 'IMPASSABLE' ? '🔴' : '🟡',
        badge_label: activeSession.to_state === 'IMPASSABLE' ? 'CLOSED & SUBMERGED' : 'CAUTION: VERGE WATER',
        badge_class: activeSession.to_state === 'IMPASSABLE' ? 'badge-impassable' : 'badge-encroaching',
        narrative: 'Upstream telemetry station offline. Session state preserved.'
      };
    }
    if (hasEAFloodWarning) {
      return {
        asset_type: 'road',
        asset_id: assetDef.asset_id,
        name: assetDef.name,
        corridor_type: assetDef.corridor_type || 'Highway Corridor',
        status: 'ENCROACHING',
        severity_tier: 3,
        phase: 'APPROACHING_FLOOD',
        primary_station: stationId,
        secondary_station: assetDef.secondary_station || null,
        driving_station_label: assetDef.driving_station_label || stationId,
        stage_mAOD: null,
        crown_elevation_mAOD: Z_crown,
        caution_elevation_mAOD: Z_caution,
        clearance_m: null,
        clearance_text: 'EA Flood Warning active',
        rate_of_rise_mh: 0,
        trend_vector: '— Steady',
        ea_warning_target_area: assetDef.ea_warning_target_area,
        ea_target_area_name: assetDef.ea_target_area_name,
        ea_warning_state: eaWarningState,
        submerged_end_time: null,
        dry_duration_hours: 0,
        daylight_dry_hours: 0,
        daylight_progress_percent: 0,
        inspection_window_met: false,
        camera_id: assetDef.camera_id || null,
        cam_url: assetDef.cam_url || null,
        cam_label: assetDef.cam_label || null,
        station_url: assetDef.station_url || null,
        survey_tier: assetDef.survey_tier || 'TIER_2_TRIGGER_PLAN',
        survey_label: assetDef.survey_label || '⚠️ TRIGGER PROTOCOL (PENDING SURVEY)',
        survey_tooltip: assetDef.survey_tooltip || '',
        badge_symbol: '🟡',
        badge_label: 'CAUTION: EA WARNING',
        badge_class: 'badge-encroaching',
        narrative: `Official EA Flood Warning active (${assetDef.ea_warning_target_area}); gauge telemetry unavailable. Flooding expected in area; Somerset Council may close emergency gates. Check Travel Somerset.`
      };
    }
    return {
      asset_type: 'road',
      asset_id: assetDef.asset_id,
      name: assetDef.name,
      corridor_type: assetDef.corridor_type || 'Highway Corridor',
      status: 'PASSABLE',
      severity_tier: 1,
      phase: 'NOMINAL',
      primary_station: stationId,
      secondary_station: assetDef.secondary_station || null,
      driving_station_label: assetDef.driving_station_label || stationId,
      stage_mAOD: null,
      crown_elevation_mAOD: Z_crown,
      caution_elevation_mAOD: Z_caution,
      clearance_m: null,
      clearance_text: 'Sensor offline',
      rate_of_rise_mh: 0,
      trend_vector: '— Steady',
      ea_warning_target_area: assetDef.ea_warning_target_area,
      ea_target_area_name: assetDef.ea_target_area_name,
      ea_warning_state: eaWarningState,
      submerged_end_time: null,
      dry_duration_hours: 0,
      daylight_dry_hours: 0,
      daylight_progress_percent: 0,
      inspection_window_met: true,
      camera_id: assetDef.camera_id || null,
      cam_url: assetDef.cam_url || null,
      cam_label: assetDef.cam_label || null,
      station_url: assetDef.station_url || null,
      survey_tier: assetDef.survey_tier || 'TIER_2_TRIGGER_PLAN',
      survey_label: assetDef.survey_label || '⚠️ TRIGGER PROTOCOL (PENDING SURVEY)',
      survey_tooltip: assetDef.survey_tooltip || '',
      badge_symbol: '🟢',
      badge_label: 'PASSABLE',
      badge_class: 'badge-passable',
      narrative: 'Sensor offline. Fallback to normal access.'
    };
  }

  // Physical clearance to crown (null-safe for unsurveyed roads [RULE-THRESH-01])
  const isUnsurveyed = (
    assetDef.survey_tier === 'UNSURVEYED' ||
    Z_crown === null || Z_crown === undefined || !Number.isFinite(Z_crown) ||
    Z_caution === null || Z_caution === undefined || !Number.isFinite(Z_caution)
  );
  const isTriggerOnly = assetDef.asset_id === 'muchelney_access';
  const clearanceM = isUnsurveyed ? null : Number((Z_crown - stage).toFixed(3));
  const clearanceText = isUnsurveyed
    ? (hasEAFloodWarning ? 'EA Flood Warning active' : 'Pending Topographic Survey')
    : formatClearanceText(clearanceM, isTriggerOnly ? 'EA road trigger' : 'road crown');

  let status = 'PASSABLE';
  let severityTier = 1;
  let phase = 'NOMINAL';
  let badgeSymbol = '🟢';
  let badgeLabel = 'PASSABLE';
  let badgeClass = 'badge-passable';
  let narrative = '';

  let submergedEndTime = activeSession?.submerged_end_time || options.submergedEndTime || null;
  let dryDurationHours = 0;
  let daylightDryHours = 0;
  let daylightProgressPercent = 0;
  let inspectionWindowMet = false;

  const prevSessionState = activeSession?.to_state || null;
  const isRisingSurge = !isUnsurveyed && (rateOfRise >= 0.03 && stage >= (Z_caution - 0.10));

  // Determine State & Phase
  if (isUnsurveyed) {
    if (hasEAFloodWarning) {
      status = 'ENCROACHING';
      severityTier = 3;
      phase = 'APPROACHING_FLOOD';
      badgeSymbol = '🟡';
      badgeLabel = 'CAUTION: EA WARNING';
      badgeClass = 'badge-encroaching';
      narrative = `Official EA Flood Warning active (${assetDef.ea_warning_target_area}). Flooding expected in area; Somerset Council may close emergency gates. Check Travel Somerset.`;
    } else {
      status = 'PASSABLE';
      severityTier = 1;
      phase = 'NOMINAL';
      badgeSymbol = '🟢';
      badgeLabel = 'PASSABLE';
      badgeClass = 'badge-passable';
      narrative = `⚠️ Road elevations pending topographic survey; river-stage triggers disabled. Monitoring EA Flood Warning ${assetDef.ea_warning_target_area || 'area'} — check Travel Somerset during flood warnings.`;
    }
  } else if (prevSessionState === 'IMPASSABLE' || options.forceClearing) {
    // Road was submerged / closed
    if (stage >= Z_crown - dbCrown && !options.forceClearing) {
      // Still submerged
      status = 'IMPASSABLE';
      severityTier = 4;
      phase = 'SUBMERGED';
      badgeSymbol = '🔴';
      badgeLabel = 'CLOSED & SUBMERGED';
      badgeClass = 'badge-impassable';
      narrative = `Carriageway submerged or Somerset Council emergency gates locked shut. Impassable to all vehicles. Follow official highways diversion.`;
    } else {
      // Receded below crown: Enter CLEARING_INSPECTION_PENDING
      const parsedSubmergedEndMs = submergedEndTime ? Date.parse(submergedEndTime) : NaN;
      if (!Number.isFinite(parsedSubmergedEndMs)) {
        submergedEndTime = readingTime;
      }
      const nowMs = options.nowMs || Date.now();
      dryDurationHours = Math.max(0, Number(((nowMs - Date.parse(submergedEndTime)) / (3600 * 1000)).toFixed(2)));
      daylightDryHours = calculateDaylightDryHours(submergedEndTime, nowMs);
      daylightProgressPercent = Math.min(100, Math.round((daylightDryHours / 6.0) * 100));

      const isCrownDry = stage < (Z_crown - dbCrown);
      const isRhyneDrained = stage < (Z_caution - dbCaution);
      // Exit Pathway A requires official Flood Warning (Severity 1 or 2) to be cleared;
      // ambient agricultural Flood Alerts (Severity 3) do not block daylight inspection reopening.
      const isWarningCleared = !hasEAFloodWarning;

      // Exit Pathway A: 6 daylight hours + drained + warning cleared
      const pathwayAMet = isCrownDry && isRhyneDrained && isWarningCleared && (daylightDryHours >= 6.0);
      // Exit Pathway B: 24 continuous dry hours + drained (overriding agricultural warnings)
      const pathwayBMet = isCrownDry && isRhyneDrained && (dryDurationHours >= 24.0);

      if (pathwayAMet || pathwayBMet) {
        inspectionWindowMet = true;
        status = 'PASSABLE';
        severityTier = 1;
        phase = 'NOMINAL';
        badgeSymbol = '🟢';
        badgeLabel = 'PASSABLE';
        badgeClass = 'badge-passable';
        narrative = pathwayBMet && !isWarningCleared
          ? `Road dry for >24h; council safety inspection window complete. (Agricultural flood warning remains active for surrounding low-lying moorland).`
          : `Road safety inspection window complete and carriageway clear. Standard vehicular access restored.`;
      } else {
        status = 'ENCROACHING';
        severityTier = 3;
        phase = 'CLEARING_INSPECTION_PENDING';
        badgeSymbol = '🕒';
        badgeLabel = 'CLEARING / INSPECTING';
        badgeClass = 'badge-clearing';
        const recedeTimeFormatted = new Date(submergedEndTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        narrative = `Floodwaters receded below road crown at ${recedeTimeFormatted} (dry for ${dryDurationHours.toFixed(1)}h). Carriageway is clear of standing water, but emergency gates remain padlocked pending daylight safety inspection for hazardous river silt, debris, and tarmac scour.`;
      }
    }
  } else {
    // Corridors operating on normal rising/falling logic
    let isImpassable = false;
    let isEncroaching = false;

    // Corridor-specific triggers
    if (assetDef.asset_id === 'cuts_road') {
      if (stage >= Z_crown) isImpassable = true;
      else if (stage >= Z_caution) isEncroaching = true;
    } else if (assetDef.asset_id === 'muchelney_access') {
      if (stage >= Z_crown) isImpassable = true;
      else if (stage >= Z_caution) isEncroaching = true;
    } else if (assetDef.asset_id === 'beer_wall_a372') {
      // Hydraulic decoupling: 7.30m activates 4 box culverts beneath A372 (ENCROACHING); road crown is >8.00m
      if (stage >= Z_crown) isImpassable = true;
      else if (stage >= Z_caution) isEncroaching = true;
    } else if (assetDef.asset_id === 'new_road_curry') {
      if (stage >= Z_crown) isImpassable = true;
      else if (stage >= Z_caution) isEncroaching = true;
    } else if (assetDef.asset_id === 'a361_burrowbridge') {
      // Baltmoor levee overtopping is 7.80m; Curry Moor cascade caution is 7.35m
      const curryStage = sanitizeStageValue(secReadings[0]?.value ?? secReadings[0] ?? null);
      if (stage >= Z_crown) isImpassable = true;
      else if (stage >= Z_caution || (curryStage !== null && curryStage >= 7.35)) isEncroaching = true;
    } else if (assetDef.asset_id === 'moorland_new_cut_road') {
      if (stage >= Z_crown) isImpassable = true;
      else if (stage >= Z_caution) isEncroaching = true;
    } else {
      if (stage >= Z_crown) isImpassable = true;
      else if (stage >= Z_caution) isEncroaching = true;
    }

    if (isImpassable) {
      status = 'IMPASSABLE';
      severityTier = 4;
      phase = 'SUBMERGED';
      badgeSymbol = '🔴';
      badgeLabel = 'CLOSED & SUBMERGED';
      badgeClass = 'badge-impassable';
      narrative = `Carriageway submerged or Somerset Council emergency gates locked shut. Impassable to all vehicles. Follow official highways diversion.`;
    } else if (isEncroaching || isRisingSurge || hasEAFloodWarning) {
      status = 'ENCROACHING';
      severityTier = 3;
      phase = 'APPROACHING_FLOOD';
      if (isRisingSurge) {
        badgeSymbol = '⚠️';
        badgeLabel = 'HIGH RISK: RISING';
        badgeClass = 'badge-encroaching-surge';
        narrative = `Water rising rapidly (+${rateOfRise.toFixed(2)}m/h) toward road crown. Somerset Council emergency gate closure imminent. Plan alternative route.`;
      } else if (!isEncroaching && hasEAFloodWarning) {
        badgeSymbol = '🟡';
        badgeLabel = 'CAUTION: EA WARNING';
        badgeClass = 'badge-encroaching';
        narrative = `Official EA Flood Warning active (${assetDef.ea_warning_target_area}). Flooding expected in area; Somerset Council may close emergency gates ahead of overtopping. Check Travel Somerset.`;
      } else {
        badgeSymbol = '🟡';
        badgeLabel = 'CAUTION: VERGE WATER';
        badgeClass = 'badge-encroaching';
        const freeboardCm = Math.max(0, Math.round(clearanceM * 100));
        narrative = `Water encroaching on roadside rhynes and low verge spots (${freeboardCm}cm freeboard remaining). Low vehicles use caution.`;
      }
    } else {
      status = 'PASSABLE';
      severityTier = 1;
      phase = 'NOMINAL';
      badgeSymbol = '🟢';
      badgeLabel = 'PASSABLE';
      badgeClass = 'badge-passable';
      narrative = isTriggerOnly
        ? `Water stage below published EA flood trigger threshold (${Z_crown.toFixed(2)}m AOD on ${stationId}). Standard vehicular transit open. (If council gates remain shut for local maintenance, report to Somerset Highways).`
        : `Road crown is clear and dry. Standard vehicular transit open. (If council gates remain shut for local maintenance, report to Somerset Highways).`;
    }
  }

  // Format momentum display string
  const momentumText = rateOfRise >= 0.02
    ? `Rising (+${rateOfRise.toFixed(2)} m/h)`
    : (rateOfRise <= -0.02 ? `Falling (${rateOfRise.toFixed(2)} m/h)` : `Steady (${rateOfRise >= 0 ? '+' : ''}${rateOfRise.toFixed(2)} m/h)`);

  return {
    asset_type: 'road',
    asset_id: assetDef.asset_id,
    name: assetDef.name,
    corridor_type: assetDef.corridor_type || 'Highway Corridor',
    status,
    severity_tier: severityTier,
    phase,
    primary_station: stationId,
    secondary_station: assetDef.secondary_station || null,
    driving_station_label: assetDef.driving_station_label || stationId,
    stage_mAOD: stage,
    crown_elevation_mAOD: Z_crown,
    caution_elevation_mAOD: Z_caution,
    clearance_m: clearanceM,
    clearance_text: clearanceText,
    rate_of_rise_mh: rateOfRise,
    trend_vector: trendVector,
    momentum_text: momentumText,
    ea_warning_target_area: assetDef.ea_warning_target_area,
    ea_target_area_name: assetDef.ea_target_area_name,
    ea_warning_state: eaWarningState,
    submerged_end_time: submergedEndTime,
    dry_duration_hours: dryDurationHours,
    daylight_dry_hours: daylightDryHours,
    daylight_progress_percent: daylightProgressPercent,
    inspection_window_met: inspectionWindowMet,
    camera_id: assetDef.camera_id || null,
    cam_url: assetDef.cam_url || null,
    cam_label: assetDef.cam_label || null,
    station_url: assetDef.station_url || null,
    survey_tier: assetDef.survey_tier || 'TIER_2_TRIGGER_PLAN',
    survey_label: assetDef.survey_label || '⚠️ TRIGGER PROTOCOL (PENDING SURVEY)',
    survey_tooltip: assetDef.survey_tooltip || '',
    badge_symbol: badgeSymbol,
    badge_label: badgeLabel,
    badge_class: badgeClass,
    narrative
  };
}

/**
 * Evaluates the full 8-corridor highway network across the Somerset Levels.
 * 
 * @param {object|Array} readingsSource - Readings map or measures summary
 * @param {Map|object|null} [activeEvents=null] - Active event sessions map or array
 * @param {object} [options]
 * @returns {object} { corridors, corridors_list, counts, summary_badge }
 */
export function evaluateRoadNetwork(readingsSource, activeEvents = null, options = {}) {
  const activeEventsMap = (activeEvents instanceof Map)
    ? activeEvents
    : new Map(Array.isArray(activeEvents) ? activeEvents.map(e => [e.asset_id, e]) : Object.entries(activeEvents || {}));

  const roadKeys = [
    'cuts_road',
    'muchelney_access',
    'a361_burrowbridge',
    'new_road_curry',
    'bicknells_bridge_access',
    'moorland_new_cut_road',
    'stan_moor_road',
    'beer_wall_a372'
  ];

  const corridors = {};
  const corridorsList = [];
  let closedCount = 0;
  let cautionCount = 0;
  let passableCount = 0;

  for (const key of roadKeys) {
    const assetDef = ASSET_DEFINITIONS[key];
    if (!assetDef) continue;

    const activeSession = activeEventsMap.get(key) || null;
    const evaluated = evaluateRoadCorridor(assetDef, readingsSource, activeSession, options);
    corridors[key] = evaluated;
    corridorsList.push(evaluated);

    if (evaluated.status === 'IMPASSABLE') {
      closedCount++;
    } else if (evaluated.status === 'ENCROACHING') {
      cautionCount++;
    } else {
      passableCount++;
    }
  }

  // Summary badge for the master card header
  let summaryBadge;
  if (closedCount > 0) {
    summaryBadge = {
      status: 'IMPASSABLE',
      label: `${closedCount} CLOSED • ${cautionCount} CAUTION`,
      class: 'badge-impassable',
      symbol: '🔴'
    };
  } else if (cautionCount > 0) {
    summaryBadge = {
      status: 'ENCROACHING',
      label: `${cautionCount} CAUTION / CLEARING`,
      class: 'badge-encroaching',
      symbol: '🟡'
    };
  } else {
    summaryBadge = {
      status: 'PASSABLE',
      label: 'ALL 8 CORRIDORS PASSABLE',
      class: 'badge-passable',
      symbol: '🟢'
    };
  }

  return {
    corridors,
    corridors_list: corridorsList,
    counts: {
      all: corridorsList.length,
      impassable: closedCount,
      encroaching: cautionCount,
      passable: passableCount
    },
    summary_badge: summaryBadge
  };
}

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
  })
});

/**
 * Canonical 2×2 / page display order for rainfall catchment zones [RULE-SSOT-01]:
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
 * Canonical display order for individual EA raingauges within each zone [RULE-SSOT-01]
 * (explicit array because JS Object.keys() re-sorts numeric string keys before 'E14620').
 * Lowland Moors follows Curry Moor (52147) -> Northmoor (52105) -> KSD (52227) -> Upper KSD (52102).
 */
export const RAINGAUGE_STATION_DISPLAY_ORDER = Object.freeze([
  '52100', '45168', '52101', '45232', 'E14620', '51126',
  '52147', '52105', '52227', '52102',
  '52129',
  '52148', '52103', '52149'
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
    catchment_tags: ['moors_lowland', 'lowland_levels', 'ksd_polden'],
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

  const canonicalZones = ['tone_upland', 'parrett_upland', 'isle_upland', 'moors_lowland'];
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

  // Basin-wide summary for /api/status (Issue #65)
  const activeBasinStations = stations.filter(s => !s.is_stale && s.valid_reading_count > 0);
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
 * Resolves monitoring coverage metadata for an EA Flood Area notation [RULE-HUM-01].
 * Clearly identifies areas like 112WAFTESR (East Somerset Rivers) whose local gauges
 * are not tracked by this Parrett & Tone dashboard.
 *
 * @param {string} notation
 * @returns {{ is_monitored_catchment: boolean, monitoring_status: string, monitoring_note: string|null }}
 */
export function getEAFloodAreaMonitoringMeta(notation) {
  const entry = notation ? EA_FLOOD_AREA_CATALOG[notation] : null;
  if (!entry) {
    return {
      is_monitored_catchment: true,
      monitoring_status: 'MONITORED',
      monitoring_note: null
    };
  }
  const hasNoPrimaryGauges = Array.isArray(entry.primary_gauges) && entry.primary_gauges.length === 0;
  if (entry.is_monitored_catchment === false || hasNoPrimaryGauges) {
    return {
      is_monitored_catchment: false,
      monitoring_status: entry.monitoring_status || 'UNMONITORED_CATCHMENT',
      monitoring_note: entry.monitoring_note || 'Local river gauges for this EA target area are not yet tracked on this dashboard'
    };
  }
  return {
    is_monitored_catchment: true,
    monitoring_status: 'MONITORED',
    monitoring_note: null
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

// ============================================================================
// ISSUE #94: OBSERVATIONAL UPSTREAM WAVE-LAG, ARCHIVE CONTEXT, CONVERGENCE,
// SECOND WAVE, DUNBALL TIDE-LOCK COLLISION & RELIEF ON THE WAY
// ============================================================================

/**
 * Local 65th-percentile (P65) hydrological baselines (mAOD) used as:
 * - Cold-start Wet/Dry selector fallback when #95 API_30 is in cold start
 * - Base threshold offsets for Langport Multi-Arm Convergence (+0.25m),
 *   Second-Wave reloading (+0.10m), and Relief baseflow settling (+0.08m).
 * Single Source of Truth ([RULE-SSOT-01]).
 */
export const WAVE_LAG_P65_BASELINES = Object.freeze({
  '52108': 75.98,
  '52109': 16.94,
  '52162': 7.69,
  '52116': 20.84,
  '52119': 10.52,
  '52120': 7.04,
  '52153': 6.79
});

export const P65_BASELINES = WAVE_LAG_P65_BASELINES;

/**
 * Validated fluvial wave-lag spines, mandatory bore gates, and explicit exclusions.
 * Excludes 52109->52111->52162 (Taunton hydraulic jump), standalone 52153->52233,
 * estuarine 52124, 52158, frozen 52234, and marks 52125 UNSURVEYED_LAG (n=0 archive rows).
 */
export const WAVE_LAG_SPINES = Object.freeze({
  pairs: Object.freeze({
    '52108->52109': Object.freeze({
      id: '52108->52109',
      upstream_id: '52108',
      downstream_id: '52109',
      spine_group: 'tone',
      catchment: 'tone',
      label: 'Greenham → Bishops Hull',
      archive_band_key: '52108->52109',
      bore_gate: null
    }),
    '52162->52118': Object.freeze({
      id: '52162->52118',
      upstream_id: '52162',
      downstream_id: '52118',
      feeder_id: '52109',
      spine_group: 'tone',
      catchment: 'tone',
      label: 'Bathpool (52162) / Bishops Hull (52109) → Hookbridge',
      archive_band_key: '52162->52118',
      bore_gate: Object.freeze({
        suppress_downstream_below_mAOD: 6.10,
        required_upstream_rise_m: 0.20,
        weir_plateau_min_mAOD: 7.15,
        weir_plateau_max_mAOD: 7.45,
        disclosure: 'Curry Moor weir (7.15–7.45m AOD) storage widens and delays wet crest arrival.'
      })
    }),
    '52116->52119': Object.freeze({
      id: '52116->52119',
      upstream_id: '52116',
      downstream_id: '52119',
      spine_group: 'parrett',
      catchment: 'parrett',
      label: 'Chiselborough → Gaw Bridge',
      archive_band_key: '52116->52119',
      bore_gate: null
    }),
    '52119->52233': Object.freeze({
      id: '52119->52233',
      upstream_id: '52119',
      downstream_id: '52233',
      spine_group: 'parrett',
      catchment: 'parrett',
      label: "Gaw Bridge → Monk's Leaze",
      archive_band_key: '52119->52120/52233',
      bore_gate: null
    }),
    '52119->52120': Object.freeze({
      id: '52119->52120',
      upstream_id: '52119',
      downstream_id: '52120',
      spine_group: 'parrett',
      catchment: 'tributaries',
      label: 'Gaw Bridge → Huish Episcopi (Yeo)',
      archive_band_key: '52119->52120/52233',
      bore_gate: null
    })
  }),
  excluded_pairs: Object.freeze([
    '52109->52111',
    '52111->52162',
    '52109->52111->52162',
    '52153->52233'
  ]),
  excluded_stations: Object.freeze(['52111', '52124', '52158', '52234']),
  unsurveyed_stations: Object.freeze({
    '52125': Object.freeze({
      station_id: '52125',
      status: 'UNSURVEYED_LAG',
      archive_rows: 0,
      note: 'West Sedgemoor PS river-side (52125) has n=0 historical storm rows; omitted from archive lag and threat bands.'
    })
  })
});

/**
 * Calibrated 384-day crest-to-crest P25–P75 travel windows (hours) by Wet/Dry regime.
 * Purely observational timing windows — zero downstream peak height forecasts ([RULE-HUM-01]).
 */
export const LAG_TABLE = Object.freeze({
  '52108->52109': Object.freeze({
    wet: Object.freeze({ p25_h: 3.56, median_h: 5.25, p75_h: 7.38, n: 14, small_sample: false, sample_note: null }),
    dry: Object.freeze({ p25_h: 1.06, median_h: 1.25, p75_h: 6.23, n: 7, small_sample: false, sample_note: null }),
    combined: Object.freeze({ p25_h: 3.00, p75_h: 7.50, n: 21 }),
    storage_widening_note: null
  }),
  '52162->52118': Object.freeze({
    wet: Object.freeze({ p25_h: 8.38, median_h: 16.00, p75_h: 18.38, n: 15, small_sample: false, sample_note: null }),
    dry: Object.freeze({ p25_h: 6.69, median_h: 7.25, p75_h: 10.62, n: 4, small_sample: false, sample_note: null }),
    combined: Object.freeze({ p25_h: 7.38, p75_h: 18.38, n: 19 }),
    storage_widening_note: 'Curry Moor weir (7.15–7.45m AOD) storage widens and delays wet crest arrival.'
  }),
  '52116->52119': Object.freeze({
    wet: Object.freeze({ p25_h: 5.12, median_h: 7.25, p75_h: 10.00, n: 23, small_sample: false, sample_note: null }),
    dry: Object.freeze({ p25_h: 5.38, median_h: 5.75, p75_h: 6.25, n: 3, small_sample: false, sample_note: null }),
    combined: Object.freeze({ p25_h: 5.06, p75_h: 9.44, n: 26 }),
    storage_widening_note: null
  }),
  '52119->52233': Object.freeze({
    wet: Object.freeze({
      p25_h: 8.00,
      median_h: 9.75,
      p75_h: 13.00,
      min_h: 4.25,
      max_h: 14.50,
      n: 5,
      small_sample: true,
      sample_note: 'n=5 small sample (archive starts 2026-07-29)'
    }),
    dry: null,
    combined: Object.freeze({ p25_h: 8.00, median_h: 9.75, p75_h: 13.00, n: 5, small_sample: true }),
    storage_widening_note: null
  }),
  '52119->52120': Object.freeze({
    wet: Object.freeze({ p25_h: 4.00, median_h: 6.62, p75_h: 7.56, n: 16, small_sample: false, sample_note: null }),
    dry: Object.freeze({ p25_h: 6.38, median_h: 8.25, p75_h: 10.38, n: 7, small_sample: false, sample_note: null }),
    combined: Object.freeze({ p25_h: 4.12, p75_h: 8.50, n: 23 }),
    storage_widening_note: null
  })
});

/**
 * Empirical Archive Threat Bands (384-day N/M historical base-rates only).
 * Strictly historical context ([RULE-THRESH-01], [RULE-HUM-01]); never statutory triggers or mAOD forecasts.
 * Station 52125 (n=0) is intentionally omitted.
 */
export const ARCHIVE_THREAT_BANDS = Object.freeze({
  '52162->52118': Object.freeze({
    pair_id: '52162->52118',
    upstream_id: '52162',
    downstream_id: '52118',
    total_n: 42,
    bands: Object.freeze([
      Object.freeze({
        min_inclusive: null,
        max_exclusive: 8.70,
        label: '<8.70 mAOD',
        primary_numerator: 5,
        primary_denominator: 19,
        primary_pct: 26,
        primary_target: '52118 >= 7.15m',
        secondary_numerator: 0,
        secondary_denominator: 19,
        secondary_pct: 0,
        secondary_target: '52118 >= 7.45m',
        summary_text: 'Past Bathpool crests below 8.70m preceded Hookbridge reaching 7.15m in 5 of 19 surges (26%; 0 of 19 reached 7.45m).'
      }),
      Object.freeze({
        min_inclusive: 8.70,
        max_exclusive: 9.00,
        label: '8.70–9.00 mAOD',
        primary_numerator: 2,
        primary_denominator: 3,
        primary_pct: 67,
        primary_target: '52118 >= 7.15m',
        secondary_numerator: 0,
        secondary_denominator: 3,
        secondary_pct: 0,
        secondary_target: '52118 >= 7.45m',
        summary_text: 'Past Bathpool crests (8.70–9.00m) preceded Hookbridge reaching 7.15m in 2 of 3 surges (67%; 0 of 3 reached 7.45m).'
      }),
      Object.freeze({
        min_inclusive: 9.00,
        max_exclusive: 9.30,
        label: '9.00–9.30 mAOD',
        primary_numerator: 4,
        primary_denominator: 4,
        primary_pct: 100,
        primary_target: '52118 >= 7.15m',
        secondary_numerator: 2,
        secondary_denominator: 4,
        secondary_pct: 50,
        secondary_target: '52118 >= 7.45m',
        summary_text: 'Past Bathpool crests (9.00–9.30m) preceded Hookbridge reaching 7.15m in 4 of 4 surges (100%; 2 of 4 reached 7.45m).'
      }),
      Object.freeze({
        min_inclusive: 9.30,
        max_exclusive: null,
        label: '>=9.30 mAOD',
        primary_numerator: 16,
        primary_denominator: 16,
        primary_pct: 100,
        primary_target: '52118 >= 7.15m',
        secondary_numerator: 15,
        secondary_denominator: 16,
        secondary_pct: 94,
        secondary_target: '52118 >= 7.45m',
        summary_text: 'Past Bathpool crests of 9.30m or higher preceded Hookbridge reaching 7.15m in 16 of 16 surges (100%; 15 of 16 reached 7.45m).'
      })
    ])
  }),
  '52119->52120/52233': Object.freeze({
    pair_id: '52119->52120/52233',
    upstream_id: '52119',
    downstream_id: '52120/52233',
    total_n: 38,
    bands: Object.freeze([
      Object.freeze({
        min_inclusive: null,
        max_exclusive: 11.75,
        label: '<11.75 mAOD',
        primary_numerator: 4,
        primary_denominator: 17,
        primary_pct: 24,
        primary_target: '52120 >= 8.20m',
        secondary_numerator: 1,
        secondary_denominator: 17,
        secondary_pct: 6,
        secondary_target: '52120 >= 8.48m',
        monks_note: '52233: 0/8 >= 7.90m',
        monks_summary_text: "Past Gaw Bridge crests below 11.75m coincided with Monk's Leaze reaching 7.90m in 0 of 8 surges (0%; Huish Episcopi reached 8.20m in 4 of 17).",
        summary_text: 'Past Gaw Bridge crests below 11.75m coincided with Huish Episcopi reaching 8.20m in 4 of 17 surges (24%; 1 of 17 reached 8.48m).'
      }),
      Object.freeze({
        min_inclusive: 11.75,
        max_exclusive: 12.10,
        label: '11.75–12.10 mAOD',
        primary_numerator: 7,
        primary_denominator: 8,
        primary_pct: 88,
        primary_target: '52120 >= 8.20m',
        secondary_numerator: 4,
        secondary_denominator: 8,
        secondary_pct: 50,
        secondary_target: '52120 >= 8.48m',
        monks_note: '52233: 1/1 >= 7.90m',
        monks_summary_text: "Past Gaw Bridge crests (11.75–12.10m) coincided with Monk's Leaze reaching 7.90m in 1 of 1 surge (Huish Episcopi reached 8.20m in 7 of 8).",
        summary_text: 'Past Gaw Bridge crests (11.75–12.10m) coincided with Huish Episcopi reaching 8.20m in 7 of 8 surges (88%; 4 of 8 reached 8.48m).'
      }),
      Object.freeze({
        min_inclusive: 12.10,
        max_exclusive: 12.50,
        label: '12.10–12.50 mAOD',
        primary_numerator: 4,
        primary_denominator: 4,
        primary_pct: 100,
        primary_target: '52120 >= 8.20m',
        secondary_numerator: 4,
        secondary_denominator: 4,
        secondary_pct: 100,
        secondary_target: '52120 >= 8.48m',
        monks_summary_text: "Past Gaw Bridge crests (12.10–12.50m) coincided with Huish Episcopi reaching 8.20m and 8.48m in 4 of 4 surges (100%; Monk's Leaze archive sample limited).",
        summary_text: 'Past Gaw Bridge crests (12.10–12.50m) coincided with Huish Episcopi reaching 8.20m and 8.48m in 4 of 4 surges (100%).'
      }),
      Object.freeze({
        min_inclusive: 12.50,
        max_exclusive: null,
        label: '>=12.50 mAOD',
        primary_numerator: 9,
        primary_denominator: 9,
        primary_pct: 100,
        primary_target: '52120 >= 8.20m',
        secondary_numerator: 9,
        secondary_denominator: 9,
        secondary_pct: 100,
        secondary_target: '52120 >= 8.48m',
        monks_summary_text: "Past Gaw Bridge crests of 12.50m or higher coincided with Huish Episcopi reaching 8.20m and 8.48m in 9 of 9 surges (100%; Monk's Leaze archive sample limited).",
        summary_text: 'Past Gaw Bridge crests of 12.50m or higher coincided with Huish Episcopi reaching 8.20m and 8.48m in 9 of 9 surges (100%).'
      })
    ])
  }),
  '52116->52119': Object.freeze({
    pair_id: '52116->52119',
    upstream_id: '52116',
    downstream_id: '52119',
    total_n: 39,
    bands: Object.freeze([
      Object.freeze({
        min_inclusive: null,
        max_exclusive: 21.50,
        label: '<21.50 mAOD',
        primary_numerator: 0,
        primary_denominator: 7,
        primary_pct: 0,
        primary_target: '52119 >= 12.00m',
        summary_text: 'Past Chiselborough crests below 21.50m preceded Gaw Bridge reaching 12.00m in 0 of 7 surges (0%).'
      }),
      Object.freeze({
        min_inclusive: 21.50,
        max_exclusive: 22.00,
        label: '21.50–22.00 mAOD',
        primary_numerator: 0,
        primary_denominator: 4,
        primary_pct: 0,
        primary_target: '52119 >= 12.00m',
        summary_text: 'Past Chiselborough crests (21.50–22.00m) preceded Gaw Bridge reaching 12.00m in 0 of 4 surges (0%).'
      }),
      Object.freeze({
        min_inclusive: 22.00,
        max_exclusive: 22.50,
        label: '22.00–22.50 mAOD',
        primary_numerator: 4,
        primary_denominator: 13,
        primary_pct: 31,
        primary_target: '52119 >= 12.00m',
        secondary_numerator: 0,
        secondary_denominator: 13,
        secondary_pct: 0,
        secondary_target: '52119 >= 12.50m',
        summary_text: 'Past Chiselborough crests (22.00–22.50m) preceded Gaw Bridge reaching 12.00m in 4 of 13 surges (31%; 0 of 13 reached 12.50m).'
      }),
      Object.freeze({
        min_inclusive: 22.50,
        max_exclusive: null,
        label: '>=22.50 mAOD',
        primary_numerator: 15,
        primary_denominator: 15,
        primary_pct: 100,
        primary_target: '52119 >= 12.00m',
        secondary_numerator: 9,
        secondary_denominator: 15,
        secondary_pct: 60,
        secondary_target: '52119 >= 12.50m',
        summary_text: 'Past Chiselborough crests of 22.50m or higher preceded Gaw Bridge reaching 12.00m in 15 of 15 surges (100%; 9 of 15 reached 12.50m).'
      })
    ])
  }),
  '52108->52109': Object.freeze({
    pair_id: '52108->52109',
    upstream_id: '52108',
    downstream_id: '52109',
    total_n: 26,
    bands: Object.freeze([
      Object.freeze({
        min_inclusive: null,
        max_exclusive: 76.40,
        label: '<76.40 mAOD',
        primary_numerator: 2,
        primary_denominator: 13,
        primary_pct: 15,
        primary_target: '52109 >= 17.48m',
        summary_text: 'Past Greenham crests below 76.40m preceded Bishops Hull reaching 17.48m in 2 of 13 surges (15%).'
      }),
      Object.freeze({
        min_inclusive: 76.40,
        max_exclusive: 76.70,
        label: '76.40–76.70 mAOD',
        primary_numerator: 8,
        primary_denominator: 8,
        primary_pct: 100,
        primary_target: '52109 >= 17.48m',
        summary_text: 'Past Greenham crests (76.40–76.70m) preceded Bishops Hull reaching 17.48m in 8 of 8 surges (100%).'
      }),
      Object.freeze({
        min_inclusive: 76.70,
        max_exclusive: null,
        label: '>=76.70 mAOD',
        primary_numerator: 5,
        primary_denominator: 5,
        primary_pct: 100,
        primary_target: '52109 >= 17.48m',
        summary_text: 'Past Greenham crests of 76.70m or higher preceded Bishops Hull reaching 17.48m in 5 of 5 surges (100%).'
      })
    ])
  })
});

export const WAVE_LAG_CONSTANTS = Object.freeze({
  ANTIGLITCH_GAUGES: Object.freeze(['52153', '52120']),
  ANTIGLITCH_SPIKE_DELTA_M: 0.75,
  ANTIGLITCH_ADJ_JUMP_M: 0.75,
  ANTIGLITCH_DROPOUT_OFFSET_M: 0.50,
  ANTIGLITCH_SUPPRESS_HOURS: 12.0,
  TURNAROUND_MIN_AGE_HOURS: 1.0,
  TURNAROUND_GAUGE_RULES: Object.freeze({
    '52108': Object.freeze({ min_rise_24h_m: 0.15, min_drop_m: 0.05, min_consec_slots: 4 }),
    '52109': Object.freeze({ min_rise_24h_m: 0.25, min_drop_m: 0.04, min_consec_slots: 4 }),
    '52162': Object.freeze({ min_rise_24h_m: 0.20, min_drop_m: 0.04, min_consec_slots: 8 }),
    '52116': Object.freeze({ min_rise_24h_m: 0.25, min_drop_m: 0.04, min_consec_slots: 4 }),
    '52119': Object.freeze({ min_rise_24h_m: 0.25, min_drop_m: 0.04, min_consec_slots: 4 })
  }),
  BATHPOOL_BORE_GATE: Object.freeze({
    suppress_downstream_below_mAOD: 6.10,
    required_upstream_rise_m: 0.20,
    weir_plateau_min_mAOD: 7.15,
    weir_plateau_max_mAOD: 7.45
  }),
  API30_WET_THRESHOLD_MM: 25.0,
  CONVERGENCE: Object.freeze({
    arms: Object.freeze(['52119', '52120', '52153']),
    target_station_id: '52233',
    min_arms: 2,
    min_consec_slots: 4,
    min_rate_3h_m_hr: 0.03,
    min_rate_1h_m_hr: 0.0,
    window_hours: 4.0,
    p65_offset_m: 0.25
  }),
  SECOND_WAVE: Object.freeze({
    upper_gauges: Object.freeze(['52108', '52109', '52162', '52116']),
    post_turnaround_hours: 72.0,
    turnaround_min_drop_m: 0.04,
    turnaround_min_consec: 6,
    min_consec_slots: 4,
    min_rate_3h_m_hr: 0.05,
    min_rate_1h_m_hr: 0.0,
    min_rise_6h_m: 0.15,
    p65_offset_m: 0.10,
    trunk_thresholds_mAOD: Object.freeze({
      '52118': 6.00,
      '52120': 7.40,
      '52233': 7.20
    })
  }),
  RELIEF: Object.freeze({
    tone_feeders: Object.freeze(['52108', '52109', '52162']),
    parrett_feeders: Object.freeze(['52116', '52119']),
    min_recede_consec: 8,
    max_tick_noise_m: 0.01,
    noise_max_rate_1h_m_hr: 0.005,
    min_drop_m: 0.04,
    max_rate_1h_m_hr: 0.0,
    baseflow_offset_m: 0.08,
    reload_rate_1h_m_hr: 0.02,
    reload_rate_3h_m_hr: 0.025,
    exit_rate_3h_m_hr: 0.02,
    trunk_thresholds_mAOD: Object.freeze({
      '52118': 6.40,
      '52120': 7.60,
      '52233': 7.20
    })
  })
});

/**
 * Looks up the empirical 384-day archive threat band for a validated spine pair and upstream crest stage.
 * Returns historical N/M counts only; returns null for unsurveyed stations (e.g. 52125).
 *
 * @param {string} pairKey
 * @param {number|null|undefined} peakStageMAOD
 * @returns {object|null}
 */
export function lookupArchiveThreatBand(pairKey, peakStageMAOD, targetStationId = null) {
  if (typeof peakStageMAOD !== 'number' || !Number.isFinite(peakStageMAOD)) return null;
  const spec = ARCHIVE_THREAT_BANDS[pairKey];
  if (!spec || !Array.isArray(spec.bands)) return null;

  const matched = spec.bands.find((b) => {
    const minOk = b.min_inclusive === null || peakStageMAOD >= b.min_inclusive;
    const maxOk = b.max_exclusive === null || peakStageMAOD < b.max_exclusive;
    return minOk && maxOk;
  });
  if (!matched) return null;

  const summaryText = (String(targetStationId || '') === '52233' && matched.monks_summary_text)
    ? matched.monks_summary_text
    : matched.summary_text;

  return {
    pair_id: spec.pair_id,
    total_n: spec.total_n,
    band_label: matched.label,
    primary_numerator: matched.primary_numerator,
    primary_denominator: matched.primary_denominator,
    primary_pct: matched.primary_pct,
    primary_target: matched.primary_target,
    secondary_numerator: matched.secondary_numerator ?? null,
    secondary_denominator: matched.secondary_denominator ?? null,
    secondary_pct: matched.secondary_pct ?? null,
    secondary_target: matched.secondary_target ?? null,
    summary_text: summaryText
  };
}

/**
 * Normalizes a station's readings to chronological mAOD points and applies the Issue #94
 * anti-glitch pre-filter (drops isolated |delta15m| > 0.75m spikes and suppresses readings
 * within 12.0h of sub-invert dropouts < fallback - 0.50m or > 0.75m adjacent step jumps
 * on 52153 and 52120).
 *
 * @param {Array<object|number>} readings
 * @param {string} stationId
 * @param {object} [options]
 * @returns {{ cleanAsc: Array<{ ms: number, value: number, dateTime: string }>, cleanDesc: Array<{ ms: number, value: number, dateTime: string }>, rawAsc: Array<{ ms: number, value: number, dateTime: string }>, droppedSpikeCount: number, suppressedCount: number, hasRecentGlitch: boolean }}
 */
export function sanitizeWaveLagSeries(readings, stationId, options = {}) {
  const registry = options.registry || STATION_REGISTRY;
  const reg = registry?.[stationId] || null;
  const nowMs = options.nowMs ?? Date.now();
  const maxAllowedMs = nowMs + 2 * 60000;
  const isRel = Boolean(reg?.is_relative_datum === true || reg?.datum_offset_mAOD === null);
  const datumOffset = (options.readingsAreMAOD === true || isRel)
    ? 0
    : (typeof options.datumOffset === 'number' ? options.datumOffset : (reg?.datum_offset_mAOD ?? 0));

  const byMs = new Map();
  if (Array.isArray(readings)) {
    for (let i = 0; i < readings.length; i++) {
      const meta = extractReadingMeta(readings[i]);
      if (!meta || meta.ms === null || meta.ms > maxAllowedMs) continue;
      const valMAOD = Number((meta.value + datumOffset).toFixed(4));
      const cleanVal = sanitizeStageValue(valMAOD);
      if (cleanVal === null) continue;
      byMs.set(meta.ms, {
        ms: meta.ms,
        value: cleanVal,
        dateTime: new Date(meta.ms).toISOString()
      });
    }
  }

  const rawAsc = Array.from(byMs.values()).sort((a, b) => a.ms - b.ms);
  if (rawAsc.length === 0) {
    return {
      cleanAsc: [],
      cleanDesc: [],
      rawAsc: [],
      droppedSpikeCount: 0,
      suppressedCount: 0,
      hasRecentGlitch: false
    };
  }

  const isAntiGlitchGauge = WAVE_LAG_CONSTANTS.ANTIGLITCH_GAUGES.includes(stationId);
  const fallback = reg?.fallback_stage_mAOD;
  const dropoutFloor = (isAntiGlitchGauge && typeof fallback === 'number' && Number.isFinite(fallback))
    ? Number((fallback - WAVE_LAG_CONSTANTS.ANTIGLITCH_DROPOUT_OFFSET_M).toFixed(3))
    : null;
  const suppressMs = WAVE_LAG_CONSTANTS.ANTIGLITCH_SUPPRESS_HOURS * 3600000;
  const suppressWindows = [];

  if (dropoutFloor !== null) {
    for (let i = 0; i < rawAsc.length; i++) {
      if (rawAsc[i].value < dropoutFloor) {
        suppressWindows.push([rawAsc[i].ms, rawAsc[i].ms + suppressMs]);
      }
    }
  }

  // Drop isolated |delta15m| > 0.75m spikes
  const noSpikes = [];
  let droppedSpikeCount = 0;
  for (let i = 0; i < rawAsc.length; i++) {
    if (i > 0 && i < rawAsc.length - 1) {
      const prev = rawAsc[i - 1];
      const cur = rawAsc[i];
      const next = rawAsc[i + 1];
      const adjGapOk = (cur.ms - prev.ms <= 30 * 60000) && (next.ms - cur.ms <= 30 * 60000);
      if (
        adjGapOk &&
        Math.abs(cur.value - prev.value) > WAVE_LAG_CONSTANTS.ANTIGLITCH_SPIKE_DELTA_M &&
        Math.abs(cur.value - next.value) > WAVE_LAG_CONSTANTS.ANTIGLITCH_SPIKE_DELTA_M &&
        Math.abs(next.value - prev.value) <= WAVE_LAG_CONSTANTS.ANTIGLITCH_SPIKE_DELTA_M
      ) {
        droppedSpikeCount++;
        continue;
      }
    }
    noSpikes.push(rawAsc[i]);
  }

  // Suppress 12.0h after any remaining > 0.75m adjacent step jump on 52153 / 52120
  if (isAntiGlitchGauge) {
    for (let i = 1; i < noSpikes.length; i++) {
      const prev = noSpikes[i - 1];
      const cur = noSpikes[i];
      if ((cur.ms - prev.ms <= 30 * 60000) && Math.abs(cur.value - prev.value) > WAVE_LAG_CONSTANTS.ANTIGLITCH_ADJ_JUMP_M) {
        suppressWindows.push([cur.ms, cur.ms + suppressMs]);
      }
    }
  }

  let suppressedCount = 0;
  const cleanAsc = [];
  for (let i = 0; i < noSpikes.length; i++) {
    const pt = noSpikes[i];
    const inSuppress = suppressWindows.some(([start, end]) => pt.ms >= start && pt.ms <= end);
    if (inSuppress) {
      suppressedCount++;
      continue;
    }
    cleanAsc.push(pt);
  }

  const latestRawMs = rawAsc[rawAsc.length - 1].ms;
  const hasRecentGlitch = suppressWindows.some(([start, end]) => latestRawMs >= start && latestRawMs <= end);

  return {
    cleanAsc,
    cleanDesc: [...cleanAsc].reverse(),
    rawAsc,
    droppedSpikeCount,
    suppressedCount,
    hasRecentGlitch
  };
}

function getLatestCleanStageAndRise24h(cleanAsc, nowMs) {
  if (!Array.isArray(cleanAsc) || cleanAsc.length === 0) {
    return { latestStage: null, latestMs: null, min24h: null, rise24h: null };
  }
  const latest = cleanAsc[cleanAsc.length - 1];
  const refMs = Math.min(nowMs, latest.ms);
  const cutoff24h = refMs - 24 * 3600000;
  let min24h = Infinity;
  for (let i = cleanAsc.length - 1; i >= 0; i--) {
    if (cleanAsc[i].ms < cutoff24h) break;
    if (cleanAsc[i].value < min24h) min24h = cleanAsc[i].value;
  }
  if (!Number.isFinite(min24h)) min24h = latest.value;
  return {
    latestStage: Number(latest.value.toFixed(2)),
    latestMs: latest.ms,
    min24h: Number(min24h.toFixed(2)),
    rise24h: Number((latest.value - min24h).toFixed(3))
  };
}

/**
 * Causally detects a confirmed crest turnaround on a clean ascending series with zero future peeking.
 * Always enforces >= 1.0h confirmation deduction before reporting peak age.
 *
 * @param {Array<{ ms: number, value: number }>} cleanAsc
 * @param {string} stationId
 * @param {object} [options]
 * @returns {object|null}
 */
export function detectCausalTurnaround(cleanAsc, stationId, options = {}) {
  if (!Array.isArray(cleanAsc) || cleanAsc.length < 5) return null;
  const rule = WAVE_LAG_CONSTANTS.TURNAROUND_GAUGE_RULES[stationId] || {
    min_rise_24h_m: 0.25,
    min_drop_m: 0.04,
    min_consec_slots: 4
  };
  const minRise24h = options.minRise24h ?? rule.min_rise_24h_m;
  const minDrop = options.minDrop ?? rule.min_drop_m;
  const minConsec = options.minConsec ?? rule.min_consec_slots;
  const nowMs = options.nowMs ?? cleanAsc[cleanAsc.length - 1].ms;

  let candPeak = cleanAsc[0];
  let consecNonRising = 0;
  let latestConfirmed = null;
  let troughSinceConfirm = Infinity;
  let awaitingNewWave = false;

  for (let i = 1; i < cleanAsc.length; i++) {
    const prev = cleanAsc[i - 1];
    const cur = cleanAsc[i];
    const gapMs = cur.ms - prev.ms;

    if (gapMs > 3 * 3600000) {
      candPeak = cur;
      consecNonRising = 0;
      awaitingNewWave = false;
      troughSinceConfirm = cur.value;
      continue;
    }

    if (awaitingNewWave) {
      if (cur.value < troughSinceConfirm) troughSinceConfirm = cur.value;
      if (cur.value > latestConfirmed.peak_raw) {
        // New wave has climbed past the prior confirmed peak — clear stale crest until it peaks
        latestConfirmed = null;
        awaitingNewWave = false;
        candPeak = cur;
        consecNonRising = 0;
        continue;
      } else if ((cur.value - troughSinceConfirm) >= minRise24h) {
        awaitingNewWave = false;
        candPeak = cur;
        consecNonRising = 0;
        continue;
      } else {
        continue;
      }
    }

    if (latestConfirmed && cur.value > latestConfirmed.peak_raw) {
      latestConfirmed = null;
    }

    if (cur.value > candPeak.value) {
      candPeak = cur;
      consecNonRising = 0;
      continue;
    }

    if (cur.value <= prev.value + 0.005) {
      consecNonRising++;
    } else {
      consecNonRising = 0;
      continue;
    }

    const drop = candPeak.value - cur.value;
    const elapsedMs = cur.ms - candPeak.ms;
    if (drop >= minDrop && consecNonRising >= minConsec && elapsedMs >= 60 * 60000) {
      const prior24Start = candPeak.ms - 24 * 3600000;
      let minPrior24 = candPeak.value;
      for (let j = i; j >= 0; j--) {
        if (cleanAsc[j].ms < prior24Start) break;
        if (cleanAsc[j].ms <= candPeak.ms && cleanAsc[j].value < minPrior24) {
          minPrior24 = cleanAsc[j].value;
        }
      }
      const rise24h = candPeak.value - minPrior24;
      if (rise24h >= minRise24h) {
        latestConfirmed = {
          station_id: stationId,
          peak_raw: candPeak.value,
          peak_mAOD: Number(candPeak.value.toFixed(2)),
          peak_ms: candPeak.ms,
          peak_at: new Date(candPeak.ms).toISOString(),
          confirmed_ms: cur.ms,
          confirmed_at: new Date(cur.ms).toISOString(),
          confirmation_lag_hours: Number((elapsedMs / 3600000).toFixed(2)),
          rise_24h_m: Number(rise24h.toFixed(2)),
          drop_m: Number(drop.toFixed(2)),
          consec_slots: consecNonRising,
          min_prior_24h_mAOD: Number(minPrior24.toFixed(2))
        };
        troughSinceConfirm = cur.value;
        awaitingNewWave = true;
      }
    }
  }

  if (!latestConfirmed) return null;

  const latestMs = cleanAsc[cleanAsc.length - 1].ms;
  const staleThresholdMs = (options.staleHours ?? 6.0) * 3600000;
  const isStale = (nowMs - latestMs) > staleThresholdMs;
  const refMs = isStale
    ? nowMs
    : Math.max(latestConfirmed.confirmed_ms, Math.min(nowMs, latestMs));
  const peakAgeHours = Math.max(
    WAVE_LAG_CONSTANTS.TURNAROUND_MIN_AGE_HOURS,
    Number(((refMs - latestConfirmed.peak_ms) / 3600000).toFixed(1))
  );

  return {
    station_id: latestConfirmed.station_id,
    peak_mAOD: latestConfirmed.peak_mAOD,
    peak_ms: latestConfirmed.peak_ms,
    peak_at: latestConfirmed.peak_at,
    confirmed_ms: latestConfirmed.confirmed_ms,
    confirmed_at: latestConfirmed.confirmed_at,
    confirmation_lag_hours: latestConfirmed.confirmation_lag_hours,
    peak_age_hours: peakAgeHours,
    stale: isStale,
    rise_24h_m: latestConfirmed.rise_24h_m,
    drop_m: latestConfirmed.drop_m,
    consec_slots: latestConfirmed.consec_slots,
    min_prior_24h_mAOD: latestConfirmed.min_prior_24h_mAOD
  };
}

/**
 * Selects WET (high channel baseflow) vs DRY (low channel baseflow) travel-time regime
 * directly from observed upstream river stage/pre-rise trough vs each station's 384-day P65
 * threshold — matching the empirical stratification in docs/empirical_wave_lag_spike.md
 * rather than relying on rainfall-only API_30 decay.
 */
export function selectWaveLagRegime(catchmentSaturation, upstreamStageOrTrough, upstreamId) {
  const p65 = WAVE_LAG_P65_BASELINES[upstreamId] ?? null;
  const hasApi30 = Boolean(
    catchmentSaturation &&
    catchmentSaturation.is_cold_start === false &&
    typeof catchmentSaturation.api_30_mm === 'number' &&
    Number.isFinite(catchmentSaturation.api_30_mm)
  );
  const api30Mm = hasApi30 ? catchmentSaturation.api_30_mm : null;
  const api30Regime = hasApi30 ? (catchmentSaturation.regime || null) : null;

  if (typeof upstreamStageOrTrough === 'number' && Number.isFinite(upstreamStageOrTrough) && p65 !== null) {
    const isAboveP65 = upstreamStageOrTrough >= p65;
    return {
      mode: isAboveP65 ? 'WET' : 'DRY',
      basis: 'P65_BASEFLOW',
      api_30_mm: api30Mm,
      api_30_regime: api30Regime,
      ground_label: isAboveP65 ? 'Baseflow: High (≥ P65)' : 'Baseflow: Low (< P65)',
      is_cold_start: false
    };
  }

  return {
    mode: 'DRY',
    basis: 'P65_UNAVAILABLE_DEFAULT',
    api_30_mm: api30Mm,
    api_30_regime: api30Regime,
    ground_label: 'Baseflow: Unknown',
    is_cold_start: true
  };
}

function countTrailingConsecRising(cleanAsc, endIdx) {
  if (!Array.isArray(cleanAsc) || endIdx <= 0) return 0;
  let totalSlots = 0;
  let strictlyRising = 0;
  for (let i = endIdx; i > 0; i--) {
    const cur = cleanAsc[i];
    const prev = cleanAsc[i - 1];
    if ((cur.ms - prev.ms) > 45 * 60000) break;
    if (cur.value >= prev.value - 0.002) {
      totalSlots++;
      if (cur.value > prev.value) {
        strictlyRising++;
      }
    } else {
      break;
    }
  }
  if (totalSlots === 0 || cleanAsc[endIdx].value <= cleanAsc[Math.max(0, endIdx - totalSlots)].value) {
    return 0;
  }
  return strictlyRising;
}

function countTrailingConsecReceding(cleanAsc, endIdx, maxNoiseM = 0.01) {
  if (!Array.isArray(cleanAsc) || endIdx <= 0) return 0;
  let consec = 0;
  for (let i = endIdx; i > 0; i--) {
    const cur = cleanAsc[i];
    const prev = cleanAsc[i - 1];
    if ((cur.ms - prev.ms) > 45 * 60000) break;
    if (cur.value <= prev.value + maxNoiseM) {
      consec++;
    } else {
      break;
    }
  }
  return consec;
}

function evaluateRatesAtIndex(cleanAsc, idx) {
  if (!Array.isArray(cleanAsc) || idx < 0 || idx >= cleanAsc.length) {
    return { rate_1h_m_per_hr: null, rate_3h_m_per_hr: null };
  }
  const descSlice = cleanAsc.slice(0, idx + 1).reverse();
  return computeStageRates(descSlice, 0);
}

/**
 * Evaluates Langport Multi-Arm Convergence (52119 + 52120 + 52153 -> 52233)
 * over clean glitch-filtered series within a rolling 4.0h window.
 */
export function evaluateLangportConvergence(sanitizedByStation, nowMs = Date.now()) {
  const cfg = WAVE_LAG_CONSTANTS.CONVERGENCE;
  const winStartMs = nowMs - cfg.window_hours * 3600000;
  const qualifyingArms = [];
  const armDetails = {};

  for (const armId of cfg.arms) {
    const p65 = WAVE_LAG_P65_BASELINES[armId];
    const minStage = Number((p65 + cfg.p65_offset_m).toFixed(2));
    const sObj = sanitizedByStation?.[armId];
    const cleanAsc = sObj?.cleanAsc || [];
    const latest = cleanAsc.length > 0 ? cleanAsc[cleanAsc.length - 1] : null;

    let qualified = false;
    let bestRate3h = null;
    let bestRate1h = null;
    let bestConsec = 0;
    let qualifiedAt = null;

    if (latest && latest.value >= minStage && (nowMs - latest.ms) <= 6 * 3600000) {
      for (let i = cleanAsc.length - 1; i >= 0; i--) {
        if (cleanAsc[i].ms < winStartMs) break;
        if (cleanAsc[i].value < minStage) continue;
        const consec = countTrailingConsecRising(cleanAsc, i);
        if (consec < cfg.min_consec_slots) continue;
        const rates = evaluateRatesAtIndex(cleanAsc, i);
        if (
          rates.rate_3h_m_per_hr !== null &&
          rates.rate_3h_m_per_hr >= cfg.min_rate_3h_m_hr &&
          rates.rate_1h_m_per_hr !== null &&
          rates.rate_1h_m_per_hr > cfg.min_rate_1h_m_hr
        ) {
          qualified = true;
          bestRate3h = rates.rate_3h_m_per_hr;
          bestRate1h = rates.rate_1h_m_per_hr;
          bestConsec = consec;
          qualifiedAt = cleanAsc[i].dateTime;
          break;
        }
      }
    }

    if (qualified) {
      qualifyingArms.push(armId);
    }

    armDetails[armId] = {
      station_id: armId,
      name: STATION_REGISTRY[armId]?.name || armId,
      qualified,
      latest_stage_mAOD: latest ? Number(latest.value.toFixed(2)) : null,
      threshold_mAOD: minStage,
      consec_rising_slots: bestConsec,
      rate_1h_m_per_hr: bestRate1h,
      rate_3h_m_per_hr: bestRate3h,
      qualified_at: qualifiedAt,
      suppressed_glitch_count: sObj?.suppressedCount ?? 0
    };
  }

  const armCount = qualifyingArms.length;
  const active = armCount >= cfg.min_arms;
  const code = armCount >= 3 ? '3-ARM_CONVERGENCE' : (armCount === 2 ? '2-ARM_CONVERGENCE' : 'NONE');
  const armNames = qualifyingArms.map((id) => {
    if (id === '52119') return 'Parrett (52119)';
    if (id === '52120') return 'Yeo (52120)';
    if (id === '52153') return 'Isle (52153)';
    return id;
  });
  const highStageArms = qualifyingArms.filter((id) => {
    const det = armDetails[id];
    const reg = STATION_REGISTRY[id];
    if (!det || typeof det.latest_stage_mAOD !== 'number' || !reg) return false;
    const upper = id === '52120'
      ? HYDRO_THRESHOLDS.HUISH_EPISCOPI.RIVER_CUTOFF_MAOD
      : reg.alert_level_mAOD;
    const base = reg.fallback_stage_mAOD ?? reg.typical_low_mAOD ?? WAVE_LAG_P65_BASELINES[id];
    if (typeof upper !== 'number' || typeof base !== 'number' || (upper - base) <= 0.1) return false;
    return ((det.latest_stage_mAOD - base) / (upper - base)) >= 0.70;
  });
  const highStage = highStageArms.length > 0;
  const label = active
    ? `🔀 ${armCount}-Arm ${highStage ? 'Convergence' : 'Confluence'} Watch (${armNames.join(' + ')} rising)`
    : null;

  return {
    active,
    high_stage: highStage,
    arm_count: armCount,
    code,
    label,
    qualifying_arms: qualifyingArms,
    arm_details: armDetails,
    rolling_window_hours: cfg.window_hours
  };
}

/**
 * Evaluates Second Wave / Reloading on upper gauges (52108, 52109, 52162, 52116)
 * within 72h post-turnaround while downstream trunk remains elevated.
 */
export function evaluateSecondWaveReloading(sanitizedByStation, nowMs = Date.now()) {
  const cfg = WAVE_LAG_CONSTANTS.SECOND_WAVE;
  const latestOf = (id) => {
    const arr = sanitizedByStation?.[id]?.cleanAsc || [];
    return arr.length > 0 ? arr[arr.length - 1].value : null;
  };
  const stage52118 = latestOf('52118');
  const stage52120 = latestOf('52120');
  const stage52233 = latestOf('52233');

  const toneTrunkElevated = stage52118 !== null && stage52118 >= cfg.trunk_thresholds_mAOD['52118'];
  const parrettTrunkElevated = (stage52120 !== null && stage52120 >= cfg.trunk_thresholds_mAOD['52120']) ||
    (stage52233 !== null && stage52233 >= cfg.trunk_thresholds_mAOD['52233']);
  const anyTrunkElevated = toneTrunkElevated || parrettTrunkElevated;

  const reloadingGauges = [];
  const byGauge = {};

  for (const id of cfg.upper_gauges) {
    const sObj = sanitizedByStation?.[id];
    const cleanAsc = sObj?.cleanAsc || [];
    const p65 = WAVE_LAG_P65_BASELINES[id];
    const minStage = Number((p65 + cfg.p65_offset_m).toFixed(2));
    const spineGroup = id === '52116' ? 'parrett' : 'tone';

    let reloading = false;
    let turnaround = null;
    let rise6h = 0;
    let rate1h = null;
    let rate3h = null;
    let consecRising = 0;
    const latest = cleanAsc.length > 0 ? cleanAsc[cleanAsc.length - 1] : null;

    if (anyTrunkElevated && cleanAsc.length >= 10 && latest && latest.value >= minStage) {
      turnaround = detectCausalTurnaround(cleanAsc, id, {
        nowMs,
        minDrop: cfg.turnaround_min_drop_m,
        minConsec: cfg.turnaround_min_consec
      });

      if (turnaround && (nowMs - turnaround.confirmed_ms) <= cfg.post_turnaround_hours * 3600000 && latest.ms > turnaround.confirmed_ms) {
        const endIdx = cleanAsc.length - 1;
        consecRising = countTrailingConsecRising(cleanAsc, endIdx);
        const rates = evaluateRatesAtIndex(cleanAsc, endIdx);
        rate1h = rates.rate_1h_m_per_hr;
        rate3h = rates.rate_3h_m_per_hr;

        const sixHoursAgo = Math.max(turnaround.peak_ms, latest.ms - 6 * 3600000);
        let min6h = latest.value;
        for (let i = endIdx; i >= 0; i--) {
          if (cleanAsc[i].ms < sixHoursAgo) break;
          if (cleanAsc[i].value < min6h) min6h = cleanAsc[i].value;
        }
        rise6h = Number((latest.value - min6h).toFixed(3));

        if (
          consecRising >= cfg.min_consec_slots &&
          rate3h !== null && rate3h >= cfg.min_rate_3h_m_hr &&
          rate1h !== null && rate1h > cfg.min_rate_1h_m_hr &&
          rise6h >= cfg.min_rise_6h_m
        ) {
          reloading = true;
          reloadingGauges.push({
            station_id: id,
            name: STATION_REGISTRY[id]?.name || id,
            spine_group: spineGroup,
            stage_mAOD: Number(latest.value.toFixed(2)),
            rise_6h_m: rise6h,
            rate_1h_m_per_hr: rate1h,
            rate_3h_m_per_hr: rate3h,
            prior_peak_mAOD: turnaround.peak_mAOD,
            prior_peak_at: turnaround.peak_at
          });
        }
      }
    }

    byGauge[id] = {
      station_id: id,
      spine_group: spineGroup,
      reloading,
      stage_mAOD: latest ? Number(latest.value.toFixed(2)) : null,
      rise_6h_m: rise6h,
      rate_1h_m_per_hr: rate1h,
      rate_3h_m_per_hr: rate3h,
      consec_rising_slots: consecRising
    };
  }

  const toneReloading = reloadingGauges.some(g => g.spine_group === 'tone');
  const parrettReloading = reloadingGauges.some(g => g.spine_group === 'parrett');

  return {
    active: reloadingGauges.length > 0,
    label: reloadingGauges.length > 0
      ? `🔄 SECOND WAVE RELOADING (${reloadingGauges.map(g => `${g.name.split(' ')[0]} +${g.rise_6h_m.toFixed(2)}m`).join(', ')})`
      : null,
    reloading_gauges: reloadingGauges,
    by_spine: {
      tone: toneReloading,
      parrett: parrettReloading
    },
    by_gauge: byGauge
  };
}

/**
 * Cross-checks active transit arrival windows [t_peak + P25, t_peak + P75] against
 * Issue #25 `dunball_tide_lock.tides` (including +2.5h storm_tail.widened uncertainty).
 */
export function evaluateTideLockCollision(activeTransits, tidalIntelligence, nowMs = Date.now()) {
  const lock = tidalIntelligence?.dunball_tide_lock || null;
  const budget = lock?.budget || null;
  const rawTides = Array.isArray(budget?.tides) ? budget.tides.map(t => ({ ...t })) : [];
  const nextLockStartMs = lock?.next_lock?.start_at ? Date.parse(lock.next_lock.start_at) : NaN;
  const nextLockEndMs = lock?.next_lock?.end_at ? Date.parse(lock.next_lock.end_at) : NaN;
  // Align budget.tides with lock.next_lock so collision windows match NEXT CLOSURE BY TIDE 1:1:
  // 1) Drop any leftover post-peak ebb tail when doors are already DISCHARGING and next_lock moved on.
  // 2) Restore unclipped next_lock.start_at on a matching tide so the displayed start doesn't creep with nowMs.
  const tides = rawTides
    .filter((t) => {
      if (lock?.status === 'DISCHARGING') {
        const tStart = Date.parse(t.start_at);
        const tEnd = Date.parse(t.end_at);
        if (Number.isFinite(nextLockStartMs)) {
          if (Number.isFinite(tEnd) && tEnd < nextLockStartMs - 10 * 60000) return false;
        } else if (lock?.next_lock === null && Number.isFinite(tStart) && tStart <= nowMs + 60000) {
          // Doors are already open on ebb and no future lock exists in the 72h window
          return false;
        }
      }
      return true;
    })
    .map((t) => {
      const tEnd = Date.parse(t.end_at);
      if (Number.isFinite(nextLockStartMs) && Number.isFinite(nextLockEndMs) && Number.isFinite(tEnd) && Math.abs(tEnd - nextLockEndMs) <= 10 * 60000) {
        return { ...t, start_at: lock.next_lock.start_at };
      }
      return t;
    });
  if (tides.length === 0 && lock?.next_lock) {
    tides.push({
      tide_index: 0,
      start_at: lock.next_lock.start_at,
      end_at: lock.next_lock.end_at,
      duration_min: lock.next_lock.duration_min,
      uncertainty_min: lock.next_lock.end_uncertainty_min ?? 63
    });
  }

  const stormTail = budget?.storm_tail || { widened: false, extra_uncertainty_h: 0, reason: null };
  const stormTailWidened = Boolean(stormTail.widened);
  const stormTailExtraH = stormTailWidened ? (stormTail.extra_uncertainty_h || 2.5) : 0;

  if (!Array.isArray(activeTransits) || activeTransits.length === 0 || tides.length === 0) {
    return {
      status: 'NONE',
      label: null,
      collisions: [],
      open_ebb_transits: [],
      storm_tail_widened: stormTailWidened,
      storm_tail_extra_h: stormTailExtraH,
      detail: null
    };
  }

  // Test only estuary-draining trunk transits heading toward the lower Parrett/KSD outfall
  // (exclude upper-catchment reaches 52108->52109 and 52116->52119)
  const ESTUARY_TRUNK_PAIRS = new Set(['52119->52233', '52162->52118']);
  const relevantTransits = activeTransits.filter(
    t => t && ESTUARY_TRUNK_PAIRS.has(t.pair_id) && t.arrival_window_start_at && t.arrival_window_end_at &&
      Date.parse(t.arrival_window_end_at) >= nowMs - 2 * 3600000
  );

  if (relevantTransits.length === 0) {
    return {
      status: 'NONE',
      label: null,
      collisions: [],
      open_ebb_transits: [],
      storm_tail_widened: stormTailWidened,
      storm_tail_extra_h: stormTailExtraH,
      detail: null
    };
  }

  const weatherAddedH = Number(budget?.weather_added_lock_h ?? 0);
  const lockElevated = stormTailWidened || (Number.isFinite(weatherAddedH) && weatherAddedH > 0);
  const collisions = [];
  const openEbbTransits = [];

  for (const tr of relevantTransits) {
    const arrStartMs = Date.parse(tr.arrival_window_start_at);
    const arrEndMs = Date.parse(tr.arrival_window_end_at);
    if (!Number.isFinite(arrStartMs) || !Number.isFinite(arrEndMs)) continue;

    // Require either elevated tidal lock pressure or a non-lowest-band upstream wave so routine
    // low-flow ripples overlapping an ordinary semi-diurnal tide do not trigger COLLISION.
    const primaryPct = tr.archive_context?.primary_pct;
    const isWaveElevated = Number.isFinite(primaryPct) ? primaryPct >= 50 : true;
    if (!lockElevated && !isWaveElevated) continue;

    let overlappingTide = null;
    let stormTailOnlyOverlap = false;

    for (const tide of tides) {
      const tStartMs = Date.parse(tide.start_at);
      const baseEndMs = Date.parse(tide.end_at);
      if (!Number.isFinite(tStartMs) || !Number.isFinite(baseEndMs)) continue;
      const uncertMs = (typeof tide.uncertainty_min === 'number' && Number.isFinite(tide.uncertainty_min))
        ? tide.uncertainty_min * 60000
        : 0;
      const tEndWithUncertMs = baseEndMs + uncertMs;
      const tEndWithStormTailMs = tEndWithUncertMs + stormTailExtraH * 3600000;

      if (arrStartMs <= tEndWithUncertMs && arrEndMs >= tStartMs) {
        overlappingTide = tide;
        stormTailOnlyOverlap = false;
        break;
      }
      if (stormTailWidened && arrStartMs <= tEndWithStormTailMs && arrEndMs >= tStartMs) {
        overlappingTide = tide;
        stormTailOnlyOverlap = true;
      }
    }

    if (overlappingTide) {
      collisions.push({
        pair_id: tr.pair_id,
        upstream_id: tr.upstream_id,
        downstream_id: tr.downstream_id,
        arrival_window_start_at: tr.arrival_window_start_at,
        arrival_window_end_at: tr.arrival_window_end_at,
        tide_start_at: overlappingTide.start_at,
        tide_end_at: overlappingTide.end_at,
        uncertainty_min: overlappingTide.uncertainty_min ?? 0,
        storm_tail_widened: stormTailWidened,
        storm_tail_extra_h: stormTailExtraH,
        storm_tail_only_overlap: stormTailOnlyOverlap
      });
    } else {
      openEbbTransits.push({
        pair_id: tr.pair_id,
        upstream_id: tr.upstream_id,
        downstream_id: tr.downstream_id,
        arrival_window_start_at: tr.arrival_window_start_at,
        arrival_window_end_at: tr.arrival_window_end_at
      });
    }
  }

  if (collisions.length > 0) {
    const primary = collisions[0];
    const upName = String(STATION_REGISTRY[primary.upstream_id]?.name || primary.upstream_id || '').split(/[(/]/)[0].trim();
    const downName = String(STATION_REGISTRY[primary.downstream_id]?.name || primary.downstream_id || '').split(/[(/]/)[0].trim();
    const reachLabel = (upName && downName) ? `${upName} → ${downName}` : (primary.pair_id || 'upstream reach');
    const stormNote = stormTailWidened
      ? ` (+${stormTailExtraH.toFixed(1)}h storm-surge buffer)`
      : '';
    return {
      status: 'COLLISION',
      label: '🕒 Crest × Tide-Lock Overlap',
      collisions,
      open_ebb_transits: openEbbTransits,
      storm_tail_widened: stormTailWidened,
      storm_tail_extra_h: stormTailExtraH,
      detail: `Incoming ${reachLabel} crest window overlaps Dunball high-tide closure${stormNote}. Outflow pauses while the estuary doors are closed.`
    };
  }

  if (openEbbTransits.length === 0) {
    return {
      status: 'NONE',
      label: null,
      collisions: [],
      open_ebb_transits: [],
      storm_tail_widened: stormTailWidened,
      storm_tail_extra_h: stormTailExtraH,
      detail: null
    };
  }

  return {
    status: 'OPEN_EBB',
    label: '🟢 ARRIVAL ON OPEN EBB',
    collisions: [],
    open_ebb_transits: openEbbTransits,
    storm_tail_widened: stormTailWidened,
    storm_tail_extra_h: stormTailExtraH,
    detail: stormTailWidened
      ? `Incoming crest window falls on an open falling tide (+${stormTailExtraH.toFixed(1)}h storm-surge buffer checked).`
      : 'Incoming crest window falls between Dunball high-tide closures.'
  };
}

function evaluateFeederReliefAtIndex(cleanAsc, idx, stationId, registry) {
  const cfg = WAVE_LAG_CONSTANTS.RELIEF;
  if (!Array.isArray(cleanAsc) || idx < 0 || idx >= cleanAsc.length) {
    return { ready: false, reloading: false, state: 'NO_DATA', stage: null, rate1h: null, rate3h: null };
  }
  const cur = cleanAsc[idx];
  const rates = evaluateRatesAtIndex(cleanAsc, idx);
  const rate1h = rates.rate_1h_m_per_hr;
  const rate3h = rates.rate_3h_m_per_hr;

  const isReloading = (
    rate1h !== null &&
    rate3h !== null &&
    rate1h >= cfg.reload_rate_1h_m_hr &&
    rate3h >= cfg.reload_rate_3h_m_hr
  );
  const isExitRising = isReloading || (rate3h !== null && rate3h > cfg.exit_rate_3h_m_hr);

  const reg = registry?.[stationId];
  const fallback = reg?.fallback_stage_mAOD ?? 0;
  const p65 = WAVE_LAG_P65_BASELINES[stationId] ?? fallback;
  const baseflowCeiling = Number((Math.max(fallback, p65) + cfg.baseflow_offset_m).toFixed(2));
  const settledNearBaseflow = cur.value <= baseflowCeiling;

  const consecRecede = countTrailingConsecReceding(cleanAsc, idx, cfg.max_tick_noise_m);
  const start24Ms = cur.ms - 24 * 3600000;
  let peak24 = cur.value;
  for (let j = idx; j >= 0; j--) {
    if (cleanAsc[j].ms < start24Ms) break;
    if (cleanAsc[j].value > peak24) peak24 = cleanAsc[j].value;
  }
  const dropFromPeak = Number((peak24 - cur.value).toFixed(3));
  const rate1hCleanOk = rate1h !== null && rate1h <= cfg.noise_max_rate_1h_m_hr;
  const cleanlyReceding = (
    consecRecede >= cfg.min_recede_consec &&
    dropFromPeak >= cfg.min_drop_m &&
    rate1h !== null &&
    rate1h <= cfg.max_rate_1h_m_hr &&
    rate1hCleanOk
  );

  return {
    ready: !isReloading && (cleanlyReceding || settledNearBaseflow),
    cleanly_receding: cleanlyReceding,
    settled_near_baseflow: settledNearBaseflow,
    reloading: isReloading,
    exit_rising: isExitRising,
    state: isReloading ? 'RELOADING' : (cleanlyReceding ? 'RECEDING' : (settledNearBaseflow ? 'BASEFLOW' : 'ELEVATED')),
    stage: Number(cur.value.toFixed(2)),
    consec_receding_slots: consecRecede,
    drop_from_peak_m: dropFromPeak,
    rate_1h_m_per_hr: rate1h,
    rate_3h_m_per_hr: rate3h
  };
}

function getLocal6hRateCmHrAtTime(cleanAsc, targetMs) {
  if (!Array.isArray(cleanAsc) || cleanAsc.length < 4) return null;
  const pts6h = cleanAsc.filter(p => p.ms <= targetMs && p.ms >= targetMs - 6 * 3600000);
  if (pts6h.length >= 12) {
    return computeOlsSlopeCmPerHr(pts6h.map(p => ({ ms: p.ms, val: p.value })));
  }
  const lastIdx = cleanAsc.findLastIndex ? cleanAsc.findLastIndex(p => p.ms <= targetMs) : (() => {
    for (let i = cleanAsc.length - 1; i >= 0; i--) {
      if (cleanAsc[i].ms <= targetMs) return i;
    }
    return -1;
  })();
  if (lastIdx <= 0) return null;
  const rates = evaluateRatesAtIndex(cleanAsc, lastIdx);
  if (rates.rate_3h_m_per_hr !== null) return Number((rates.rate_3h_m_per_hr * 100).toFixed(2));
  if (rates.rate_1h_m_per_hr !== null) return Number((rates.rate_1h_m_per_hr * 100).toFixed(2));
  return null;
}

function evaluateSpineRelief(spineName, feederIds, checkTrunkFn, localCleanAsc, sanitizedByStation, options = {}) {
  const registry = options.registry || STATION_REGISTRY;
  const nowMs = options.nowMs ?? Date.now();
  const trajectories = options.trajectories || null;
  const localTrunkId = spineName === 'tone' ? '52118' : '52233';

  // Collect sorted timeline of timestamps over trailing 48h to run causal entry/exit hysteresis
  const cutoffMs = nowMs - 48 * 3600000;
  const tsSet = new Set();
  for (const id of [...feederIds, localTrunkId, ...(spineName === 'parrett' ? ['52120'] : [])]) {
    const arr = sanitizedByStation?.[id]?.cleanAsc || [];
    for (let i = 0; i < arr.length; i++) {
      if (arr[i].ms >= cutoffMs && arr[i].ms <= nowMs) tsSet.add(arr[i].ms);
    }
  }
  const timeline = Array.from(tsSet).sort((a, b) => a - b);

  const stageAt = (id, tMs) => {
    const arr = sanitizedByStation?.[id]?.cleanAsc || [];
    for (let i = arr.length - 1; i >= 0; i--) {
      if (arr[i].ms <= tMs) return { idx: i, pt: arr[i], arr };
    }
    return null;
  };

  let latched = Boolean(options.previousActive);
  let latestEval = {
    active: false,
    trunk_elevated: false,
    local_rate_6h_cm_hr: null,
    feeders: {},
    reason: 'Trunk below threshold'
  };

  const evalAt = (tMs, isLatestStep) => {
    const trunkInfo = checkTrunkFn(stageAt, tMs);
    const hasFreshPrimary = localCleanAsc.some(p => p.ms <= tMs && p.ms >= tMs - 6 * 3600000);
    const effectiveLocalAsc = hasFreshPrimary ? localCleanAsc : (options.fallbackLocalCleanAsc || localCleanAsc);
    const effectiveTrunkId = hasFreshPrimary ? localTrunkId : (options.fallbackLocalTrunkId || localTrunkId);
    const trajRate = isLatestStep && trajectories?.[effectiveTrunkId] && !trajectories[effectiveTrunkId].suppressed
      ? trajectories[effectiveTrunkId].rate_cm_per_hr
      : null;
    const computed6h = getLocal6hRateCmHrAtTime(effectiveLocalAsc, tMs);
    const localRate6h = computed6h !== null ? computed6h : trajRate;

    const feeders = {};
    let reportingCount = 0;
    let allReady = true;
    let anyReceding = false;
    let anyReloading = false;
    let anyExitRising = false;

    for (const fId of feederIds) {
      const hit = stageAt(fId, tMs);
      if (!hit) continue;
      reportingCount++;
      const fEval = evaluateFeederReliefAtIndex(hit.arr, hit.idx, fId, registry);
      feeders[fId] = fEval;
      if (!fEval.ready) allReady = false;
      if (fEval.cleanly_receding) anyReceding = true;
      if (fEval.reloading) anyReloading = true;
      if (fEval.exit_rising) anyExitRising = true;
    }

    const localRateOk = localRate6h !== null && localRate6h <= 0;
    const canEnter = trunkInfo.elevated && reportingCount > 0 && allReady && anyReceding && !anyReloading && localRateOk;
    const mustExit = !trunkInfo.elevated || anyExitRising;

    if (!latched) {
      if (canEnter) latched = true;
    } else if (mustExit) {
      latched = false;
    }

    let reason = 'Monitoring upstream feeders';
    if (latched) {
      reason = 'All active spine feeders receding/at baseflow with non-positive local 6h rate while trunk remains elevated.';
    } else if (!trunkInfo.elevated) {
      reason = 'Downstream trunk not elevated.';
    } else if (anyReloading || anyExitRising) {
      reason = 'Upstream feeder reloading or rising.';
    } else if (!allReady || !anyReceding) {
      reason = 'Upstream feeders still rising or unconfirmed recession (< 2.0h).';
    } else if (!localRateOk) {
      reason = 'Local 6h rate still positive.';
    }

    return {
      active: latched,
      trunk_elevated: trunkInfo.elevated,
      trunk_stage_mAOD: trunkInfo.stage,
      local_rate_6h_cm_hr: localRate6h,
      feeders,
      reason
    };
  };

  if (timeline.length === 0) {
    return latestEval;
  }
  for (let i = 0; i < timeline.length; i++) {
    latestEval = evalAt(timeline[i], i === timeline.length - 1);
  }
  return latestEval;
}

/**
 * Evaluates "Relief on the Way" hysteresis separately for Tone and Parrett spines.
 */
export function evaluateReliefOnTheWay(sanitizedByStation, options = {}) {
  const cfg = WAVE_LAG_CONSTANTS.RELIEF;
  const nowMs = options.nowMs ?? Date.now();
  const prevState = options.previousReliefState || {};

  const toneEval = evaluateSpineRelief(
    'tone',
    cfg.tone_feeders,
    (stageAt, tMs) => {
      const hit = stageAt('52118', tMs);
      const st = hit ? hit.pt.value : null;
      return { elevated: st !== null && st >= cfg.trunk_thresholds_mAOD['52118'], stage: st !== null ? Number(st.toFixed(2)) : null };
    },
    sanitizedByStation?.['52118']?.cleanAsc || [],
    sanitizedByStation,
    { ...options, nowMs, previousActive: Boolean(prevState?.by_spine?.tone?.active) }
  );

  const clean33 = sanitizedByStation?.['52233']?.cleanAsc || [];
  const clean20 = sanitizedByStation?.['52120']?.cleanAsc || [];
  const parrettEval = evaluateSpineRelief(
    'parrett',
    cfg.parrett_feeders,
    (stageAt, tMs) => {
      const hit20 = stageAt('52120', tMs);
      const hit33 = stageAt('52233', tMs);
      const h20 = (hit20 && (tMs - hit20.pt.ms) <= 6 * 3600000) ? hit20.pt.value : null;
      const h33 = (hit33 && (tMs - hit33.pt.ms) <= 6 * 3600000) ? hit33.pt.value : null;
      const elev20 = h20 !== null && h20 >= cfg.trunk_thresholds_mAOD['52120'];
      const elev33 = h33 !== null && h33 >= cfg.trunk_thresholds_mAOD['52233'];
      const stageVal = h33 !== null ? h33 : h20;
      return { elevated: elev20 || elev33, stage: stageVal !== null ? Number(stageVal.toFixed(2)) : null };
    },
    clean33,
    sanitizedByStation,
    {
      ...options,
      nowMs,
      previousActive: Boolean(prevState?.by_spine?.parrett?.active),
      fallbackLocalCleanAsc: clean20,
      fallbackLocalTrunkId: '52120'
    }
  );

  const active = toneEval.active || parrettEval.active;
  let scope = 'NONE';
  let label = null;
  if (toneEval.active && parrettEval.active) {
    scope = 'BOTH';
    label = '🟢 RELIEF ON THE WAY — ALL FEEDERS RECEDING';
  } else if (toneEval.active) {
    scope = 'TONE_ONLY';
    label = '🟢 RELIEF ON THE WAY (RIVER TONE) — FEEDERS RECEDING';
  } else if (parrettEval.active) {
    scope = 'PARRETT_ONLY';
    label = '🟢 RELIEF ON THE WAY (RIVER PARRETT) — FEEDERS RECEDING';
  }

  return {
    active,
    scope,
    label,
    by_spine: {
      tone: toneEval,
      parrett: parrettEval
    }
  };
}

/**
 * Computes the complete Issue #94 Observational Upstream Wave-Lag state across all
 * 4 validated fluvial spines, Langport Multi-Arm Convergence, Second-Wave Reloading,
 * #25 Dunball Tide-Lock Collision, and Relief on the Way hysteresis.
 *
 * Strictly adheres to [RULE-HUM-01], [RULE-CALC-01], [RULE-SSOT-01], and [RULE-PAR-01]:
 * - ZERO predicted downstream peak heights in mAOD
 * - ZERO volumetric discharge / cumecs
 *
 * @param {Record<string, Array|number>} [measures={}]
 * @param {object} [options={}]
 * @returns {object}
 */
export function evaluateWaveLag(measures = {}, options = {}) {
  const safeMeasures = (measures && typeof measures === 'object') ? measures : {};
  const registry = options.registry || STATION_REGISTRY;
  const nowMs = options.nowMs ?? Date.now();
  const catchmentSaturation = options.catchmentSaturation || null;
  const tidalIntelligence = options.tidalIntelligence || null;
  const trajectories = options.trajectories || null;

  const trackedStationIds = ['52108', '52109', '52162', '52118', '52116', '52119', '52233', '52120', '52153'];
  const sanitizedByStation = {};
  for (const id of trackedStationIds) {
    const rawReadings = getStationReadingsFromMeasures(safeMeasures, id, registry);
    sanitizedByStation[id] = sanitizeWaveLagSeries(rawReadings, id, {
      nowMs,
      registry,
      readingsAreMAOD: options.readingsAreMAOD
    });
  }

  // Primary regime selector for summary display (uses fresh <=6h 52119 or 52162 stage)
  const freshStageOf = (id) => {
    const st = getLatestCleanStageAndRise24h(sanitizedByStation[id].cleanAsc, nowMs);
    return (st.latestStage !== null && st.latestMs !== null && (nowMs - st.latestMs) <= 6 * 3600000)
      ? st.latestStage
      : null;
  };
  const sampleUp52119 = freshStageOf('52119');
  const sampleUp52162 = freshStageOf('52162');
  const globalRegime = selectWaveLagRegime(
    catchmentSaturation,
    sampleUp52119 ?? sampleUp52162,
    sampleUp52119 !== null ? '52119' : '52162'
  );

  const spines = {};
  const activeTransits = [];

  for (const [pairId, pairDef] of Object.entries(WAVE_LAG_SPINES.pairs)) {
    const upId = pairDef.upstream_id;
    const downId = pairDef.downstream_id;
    const upSan = sanitizedByStation[upId];
    const downSan = sanitizedByStation[downId];

    const upStats = getLatestCleanStageAndRise24h(upSan.cleanAsc, nowMs);
    const downStats = getLatestCleanStageAndRise24h(downSan.cleanAsc, nowMs);
    const upRates = upSan.cleanDesc.length > 0
      ? computeStageRates(upSan.cleanDesc, 0)
      : { rate_1h_m_per_hr: null, rate_3h_m_per_hr: null };

    const turnaround = detectCausalTurnaround(upSan.cleanAsc, upId, { nowMs });
    const stageForRegime = turnaround ? turnaround.min_prior_24h_mAOD : upStats.latestStage;
    const regimeSel = selectWaveLagRegime(catchmentSaturation, stageForRegime, upId);

    const lagEntry = LAG_TABLE[pairId];
    let selectedLag = regimeSel.mode === 'WET' ? lagEntry.wet : lagEntry.dry;
    let dryFallbackUsed = false;
    if (regimeSel.mode === 'DRY' && (!selectedLag || selectedLag.n <= 4)) {
      const origDryN = selectedLag ? selectedLag.n : 0;
      selectedLag = lagEntry.combined
        ? {
          ...lagEntry.combined,
          small_sample: true,
          sample_note: `low-baseflow n=${origDryN} small sample; using combined archive n=${lagEntry.combined.n}`
        }
        : lagEntry.wet;
      dryFallbackUsed = true;
    } else if (!selectedLag) {
      selectedLag = lagEntry.wet || lagEntry.combined;
      dryFallbackUsed = true;
    }

    // Mandatory Bathpool bore-filter gate for 52162->52118
    let boreGateSuppressed = false;
    let boreGateReason = null;
    if (pairDef.bore_gate) {
      const gate = pairDef.bore_gate;
      const downStage = downStats.latestStage;
      const upRise = Math.max(upStats.rise24h ?? 0, turnaround?.rise_24h_m ?? 0);
      const minPeakMAOD = gate.min_peak_mAOD
        ?? registry[upId]?.typical_low_mAOD
        ?? HYDRO_THRESHOLDS[upId]?.TYPICAL_LOW_MAOD
        ?? null;
      if (turnaround && minPeakMAOD !== null && turnaround.peak_mAOD < minPeakMAOD) {
        boreGateSuppressed = true;
        boreGateReason = `Suppressed by Bathpool minimum-peak gate: ${upId} peak (${turnaround.peak_mAOD.toFixed(2)}m) < ${minPeakMAOD.toFixed(2)}m AOD typical low.`;
      } else if (downStage !== null && downStage < gate.suppress_downstream_below_mAOD && upRise < gate.required_upstream_rise_m) {
        boreGateSuppressed = true;
        boreGateReason = `Suppressed by Bathpool bore-filter gate: 52118 (${downStage.toFixed(2)}m) < ${gate.suppress_downstream_below_mAOD.toFixed(2)}m AOD without >= ${gate.required_upstream_rise_m.toFixed(2)}m rise at 52162 (rise ${upRise.toFixed(2)}m).`;
      }
    }

    const fallingCmHr = upRates.rate_1h_m_per_hr !== null
      ? Number((upRates.rate_1h_m_per_hr * 100).toFixed(1))
      : null;

    const upstreamStale = upStats.latestMs === null ||
      (nowMs - upStats.latestMs) > 6 * 3600000 ||
      Boolean(turnaround?.stale);

    let arrivalStartAt = null;
    let arrivalEndAt = null;
    let etaHoursLow = null;
    let etaHoursHigh = null;
    let inTransit = false;
    let archiveContext = null;

    if (turnaround && !boreGateSuppressed && !upstreamStale && selectedLag) {
      const arrStartMs = turnaround.peak_ms + selectedLag.p25_h * 3600000;
      const arrEndMs = turnaround.peak_ms + selectedLag.p75_h * 3600000;
      arrivalStartAt = new Date(arrStartMs).toISOString();
      arrivalEndAt = new Date(arrEndMs).toISOString();
      etaHoursLow = Math.max(0, Number(((arrStartMs - nowMs) / 3600000).toFixed(1)));
      etaHoursHigh = Math.max(0, Number(((arrEndMs - nowMs) / 3600000).toFixed(1)));

      // Active transit while arrival window has not expired by > 2h and peak age <= 36h
      if (arrEndMs >= nowMs - 2 * 3600000 && turnaround.peak_age_hours <= 36.0) {
        inTransit = true;
      }
      archiveContext = lookupArchiveThreatBand(pairDef.archive_band_key, turnaround.peak_mAOD, downId);
    }

    const upShortName = (registry[upId]?.name || upId).split('(')[0].trim();
    const downShortName = (registry[downId]?.name || downId).split('(')[0].trim();
    const lagRangeStr = selectedLag
      ? `${selectedLag.p25_h.toFixed(1)}–${selectedLag.p75_h.toFixed(1)}h`
      : '--';
    const sampleSizeNote = (selectedLag?.small_sample || dryFallbackUsed) && typeof selectedLag?.n === 'number'
      ? ` (based on ${selectedLag.n} past ${selectedLag.n === 1 ? 'surge' : 'surges'})`
      : '';
    const storageNote = lagEntry.storage_widening_note || null;

    let summaryText = null;
    if (turnaround && upstreamStale) {
      summaryText = `${upShortName} (${upId}) upstream gauge is stale (>6h since last reading; crest timing paused).`;
    } else if (turnaround && !boreGateSuppressed) {
      const ratePart = fallingCmHr !== null && fallingCmHr < 0
        ? ` and is falling (${fallingCmHr.toFixed(1)} cm/h)`
        : (fallingCmHr !== null && fallingCmHr <= 0 ? ' and holding near crest' : '');
      summaryText = `${upShortName} peaked ${turnaround.peak_age_hours.toFixed(1)}h ago at ${turnaround.peak_mAOD.toFixed(2)} mAOD${ratePart}. Typical travel time to ${downShortName}: ${lagRangeStr}${sampleSizeNote}.`;
    }

    const spineResult = {
      pair_id: pairId,
      upstream_id: upId,
      upstream_name: registry[upId]?.name || upId,
      downstream_id: downId,
      downstream_name: registry[downId]?.name || downId,
      spine_group: pairDef.spine_group,
      catchment: pairDef.catchment,
      label: pairDef.label,
      regime_mode: regimeSel.mode,
      regime_basis: regimeSel.basis,
      ground_label: regimeSel.ground_label,
      lag_window: selectedLag ? {
        p25_h: selectedLag.p25_h,
        median_h: selectedLag.median_h ?? null,
        p75_h: selectedLag.p75_h,
        n: selectedLag.n,
        small_sample: Boolean(selectedLag.small_sample),
        sample_note: selectedLag.sample_note || null,
        dry_fallback_used: dryFallbackUsed,
        storage_widening_note: storageNote
      } : null,
      upstream_stage_mAOD: upStats.latestStage,
      downstream_stage_mAOD: downStats.latestStage,
      upstream_rise_24h_m: upStats.rise24h,
      falling_rate_cm_per_hr: fallingCmHr,
      upstream_stale: upstreamStale,
      bore_gate_suppressed: boreGateSuppressed,
      bore_gate_reason: boreGateReason,
      crest_detected: Boolean(turnaround && !boreGateSuppressed && !upstreamStale),
      in_transit: inTransit,
      peak_mAOD: (turnaround && !boreGateSuppressed && !upstreamStale) ? turnaround.peak_mAOD : null,
      peak_at: (turnaround && !boreGateSuppressed && !upstreamStale) ? turnaround.peak_at : null,
      peak_age_hours: (turnaround && !boreGateSuppressed && !upstreamStale) ? turnaround.peak_age_hours : null,
      confirmation_lag_hours: (turnaround && !boreGateSuppressed && !upstreamStale) ? turnaround.confirmation_lag_hours : null,
      arrival_window_start_at: arrivalStartAt,
      arrival_window_end_at: arrivalEndAt,
      eta_hours_low: etaHoursLow,
      eta_hours_high: etaHoursHigh,
      archive_context: archiveContext,
      summary_text: summaryText
    };

    spines[pairId] = spineResult;
    if (inTransit) {
      activeTransits.push(spineResult);
    }
  }

  const langportConvergence = evaluateLangportConvergence(sanitizedByStation, nowMs);
  const secondWave = evaluateSecondWaveReloading(sanitizedByStation, nowMs);
  const tideLockCollision = evaluateTideLockCollision(activeTransits, tidalIntelligence, nowMs);
  const reliefOnTheWay = evaluateReliefOnTheWay(sanitizedByStation, {
    nowMs,
    registry,
    trajectories,
    previousReliefState: options.previousReliefState
  });

  return {
    schema_version: '1.0.0',
    generated_at: new Date(nowMs).toISOString(),
    regime_selector: globalRegime,
    spines,
    active_transits: activeTransits,
    langport_convergence: langportConvergence,
    second_wave: secondWave,
    tide_lock_collision: tideLockCollision,
    relief_on_the_way: reliefOnTheWay,
    unsurveyed_stations: WAVE_LAG_SPINES.unsurveyed_stations,
    excluded_stations: WAVE_LAG_SPINES.excluded_stations,
    excluded_pairs: WAVE_LAG_SPINES.excluded_pairs,
    provenance: {
      tier: 'TIER_3_EMPIRICAL_ARCHIVE',
      methodology: 'Observational upstream crest timing, 384-day IQR travel windows, empirical archive N/M base-rates, and Dunball tidal overlap. Zero predicted downstream peak heights (mAOD) or volumetric discharge (cumecs).',
      is_civil_state_machine_entity: false
    }
  };
}








