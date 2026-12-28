/**
 * Multi-Factor Highway Passability & Road Corridor Evaluation
 */

import {
  STATION_REGISTRY,
  ASSET_DEFINITIONS,
  HYDRO_DEADBANDS,
  sanitizeStageValue,
  evaluateStationFreshness,
  isEAFloodWarningState
} from "./registry.js";
import { computeRateOfChange3h } from "./trajectories.js";
import {
  computeTrendVector,
  formatClearanceText,
  calculateDaylightDryHours,
  evaluateAssetTransition
} from "./assets.js";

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

  const allRoadKeys = [
    'cuts_road',
    'muchelney_access',
    'a361_burrowbridge',
    'new_road_curry',
    'bicknells_bridge_access',
    'moorland_new_cut_road',
    'stan_moor_road',
    'beer_wall_a372',
    'b3151_glastonbury_meare',
    'a39_street_glastonbury'
  ];

  const catchmentFilter = typeof options?.catchmentId === 'string' && options.catchmentId.trim()
    ? options.catchmentId.trim().toLowerCase()
    : null;
  let roadKeys;
  if (catchmentFilter === 'somerset') {
    roadKeys = allRoadKeys.filter(key => {
      const cid = ASSET_DEFINITIONS[key]?.catchment_id;
      return cid !== 'brue_sheppey' && cid !== 'axe_cheddar';
    });
  } else if (catchmentFilter && catchmentFilter !== 'all') {
    roadKeys = allRoadKeys.filter(key => ASSET_DEFINITIONS[key]?.catchment_id === catchmentFilter);
  } else {
    roadKeys = allRoadKeys;
  }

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
  } else if (corridorsList.length === 0) {
    summaryBadge = {
      status: 'PASSABLE',
      label: 'NO STAGE-MONITORED ROADS',
      class: 'badge-passable',
      symbol: '🟢'
    };
  } else {
    summaryBadge = {
      status: 'PASSABLE',
      label: `ALL ${corridorsList.length} CORRIDORS PASSABLE`,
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
