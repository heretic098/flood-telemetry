/**
 * Canonical Asset State Machine, Trend Vectors & Clearance Formatting ([RULE-ENT-01])
 */

import {
  STATION_REGISTRY,
  HYDRO_THRESHOLDS,
  HYDRO_DEADBANDS,
  ASSET_DEFINITIONS,
  getSeasonalRegime,
  sanitizeStageValue,
  evaluateStationFreshness,
  isEAFloodWarningState
} from "./registry.js";
import { computeStageRates } from "./trajectories.js";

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
