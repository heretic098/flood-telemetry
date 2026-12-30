/**
 * Unified Timeline, Causal Changelog, Root-Cause Trail & Markdown Summary Service (Issue #118)
 *
 * Extracted from `server.js` (~940 lines) into a focused service module using
 * the shared `time_window.js` contract.
 */

import {
  ASSET_DEFINITIONS,
  CANONICAL_CATCHMENT_IDS,
  EA_FLOOD_AREA_CATALOG,
  PATCH_PROFILES,
  RAINFALL_CATCHMENT_ZONES,
  RAINGAUGE_REGISTRY,
  WAVE_LAG_SPINES,
  evaluateRoadNetwork,
  evaluateHydrographPrecursors,
  resolveStationCatchmentId,
  resolveTargetAreaCatchmentIds,
  DEFAULT_TELEMETRY_OPS_STALE_MINUTES
} from '../js/hydro_engine.js';
import { FROZEN_TRAIL_CAVEAT } from '../js/contracts/index.js';
import {
  hasCausalChangelogTables,
  mapEASeverityToNormalized,
  toUtcIso
} from '../js/causal_episodes.js';
import { buildMarkdownSummary } from '../js/update_formatter.js';
import { formatTimeSpan } from '../js/modules/dom_utils.js';
import { getSoilAndGroundwaterContext } from '../js/cosmos_borehole_manager.js';
import { getTelemetryEvents, getActiveTelemetryEvents } from '../js/event_ledger.js';
import {
  getEAWarnings,
  getActiveEAWarningStatesMap,
  buildEAWarningsTimelineEntries
} from '../js/ea_warning_manager.js';
import {
  getRainfallTelemetrySnapshot,
  getCatchmentSaturationSnapshot
} from '../js/api/rainfall_ingest.js';
import { computeCatchmentWetness } from '../js/api/headwater_baseflow_ingest.js';
import { getWeatherWarningsSnapshot } from '../js/api/weather_warnings_ingest.js';
import { getForecastSnapshot } from '../js/api/forecast_ingest.js';
import {
  parseEventsWindow,
  parseTrailWindow,
  parseSummaryWindow
} from '../js/time_window.js';
import { normalizeToIsoString } from './telemetry_service.js';

export const CATCHMENT_TO_RAIN_ZONES = Object.freeze({
  somerset: Object.freeze(['tone_upland', 'parrett_upland', 'moors_lowland', 'isle_upland']),
  tone: Object.freeze(['tone_upland', 'moors_lowland']),
  parrett: Object.freeze(['parrett_upland', 'moors_lowland']),
  sowy_ksd: Object.freeze(['parrett_upland', 'moors_lowland']),
  tributaries: Object.freeze(['isle_upland', 'parrett_upland', 'moors_lowland']),
  estuary: Object.freeze(['moors_lowland']),
  brue_sheppey: Object.freeze(['brue_sheppey']),
  axe_cheddar: Object.freeze(['axe_cheddar'])
});

const SOMERSET_CATCHMENT_SCOPE_SET = new Set([
  'tone', 'parrett', 'yeo_isle', 'sowy_ksd', 'tributaries', 'estuary', 'somerset'
]);
const TIMELINE_SUPPORTED_CATCHMENTS = new Set([...CANONICAL_CATCHMENT_IDS, 'somerset']);

function matchesCatchmentScope(candidateCatchmentId, requestedCatchmentId) {
  if (!requestedCatchmentId) return true;
  if (requestedCatchmentId === 'somerset') {
    return SOMERSET_CATCHMENT_SCOPE_SET.has(candidateCatchmentId);
  }
  return candidateCatchmentId === requestedCatchmentId;
}

function targetAreaMatchesCatchment(notation, requestedCatchmentId) {
  if (!requestedCatchmentId) return true;
  if (!notation) return false;
  const areaCatchments = resolveTargetAreaCatchmentIds(notation);
  if (requestedCatchmentId === 'somerset') {
    return areaCatchments.some(c => SOMERSET_CATCHMENT_SCOPE_SET.has(c));
  }
  return areaCatchments.includes(requestedCatchmentId);
}

export const CANONICAL_EVENT_CLASS_SET = new Set([
  'asset_state',
  'ea_warning',
  'precursor',
  'context',
  'ops_health'
]);

export const STRUCTURAL_UPSTREAM_LINKS = Object.freeze({
  '52127': Object.freeze(['52118']),
  '52159': Object.freeze(['52158', '52127', '52119']),
  '52158': Object.freeze(['52119']),
  '52157': Object.freeze(['52233', '52120', '52153']),
  'E9531': Object.freeze(['52157', '52159', '52233']),
  'E9094': Object.freeze(['E9531', '52157', '52159']),
  '52163': Object.freeze(['E9094']),
  '52125': Object.freeze(['52120', '52153', '52116']),
  '52155': Object.freeze(['52125', '52120', '52153']),
  // River Brue, River Sheppey & North Drain (strictly isolated north of Polden Hills)
  '52211': Object.freeze(['52208']),
  '52207': Object.freeze(['52211']),
  '52206': Object.freeze(['52207']),
  E4660: Object.freeze(['52226']),
  '52212': Object.freeze(['E4660']),
  E10525: Object.freeze(['52213']),
  // Somerset River Axe & Cheddar Yeo (strictly isolated)
  '51130': Object.freeze(['52205', '52229'])
});

export const DUNBALL_LEADING_STATION_SET = new Set(['52163', 'E9094', 'E9531', '52157', '52159', '52127']);

export function resolveCanonicalAssetType(assetId, fallbackType = null) {
  if (assetId && Object.hasOwn(ASSET_DEFINITIONS, assetId)) {
    return ASSET_DEFINITIONS[assetId].asset_type;
  }
  return fallbackType ?? null;
}

export function buildWindowedEventsPayload(dbInstance, stored, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const win = parseEventsWindow(options.window, { nowMs, defaultPreset: 'all' });
  const windowKey = win.preset;
  const windowStartMs = win.fromMs;
  const windowStartIso = win.fromIso;
  const windowEndIso = win.toIso;

  const rawPatch = options.patch ? String(options.patch).trim() : null;
  const patchId = (rawPatch && rawPatch !== 'all' && Object.hasOwn(PATCH_PROFILES, rawPatch)) ? rawPatch : null;
  const patchProfile = patchId ? PATCH_PROFILES[patchId] : null;

  const rawCatchment = options.catchment ? String(options.catchment).trim().toLowerCase() : null;
  const catchmentParam = (!patchProfile && rawCatchment && TIMELINE_SUPPORTED_CATCHMENTS.has(rawCatchment))
    ? rawCatchment
    : null;

  const rawEventClass = options.event_class ? String(options.event_class).trim().toLowerCase() : '';
  const parsedClasses = rawEventClass
    ? rawEventClass.split(',').map(s => s.trim()).filter(s => CANONICAL_EVENT_CLASS_SET.has(s))
    : [];
  const eventClassSet = parsedClasses.length > 0 ? new Set(parsedClasses) : null;

  const minSeverity = options.min_severity !== undefined && options.min_severity !== null && options.min_severity !== ''
    ? Math.min(4, Math.max(1, parseInt(options.min_severity, 10) || 1))
    : 1;

  const statusParam = options.status ? String(options.status).trim().toUpperCase() : null;
  const assetIdParam = options.asset_id ? String(options.asset_id).trim().toLowerCase() : null;
  const categoryParam = options.category ? String(options.category).trim().toLowerCase() : 'all';
  const parsedLimit = Math.min(100, Math.max(1, parseInt(options.limit, 10) || 25));

  const matchesScope = (item) => {
    if (!item) return false;
    if (patchProfile) {
      const aId = item.asset_id || item.target_area_notation || null;
      const stId = item.station_id || null;
      const epKey = item.episode_key || '';
      const inAssets = Boolean(aId && patchProfile.asset_ids.includes(aId));
      const inStations = Boolean(stId && patchProfile.station_ids.includes(stId));
      const inEa = item.event_class === 'ea_warning' && Boolean(aId && patchProfile.ea_target_areas.includes(aId));
      const inBurst = patchProfile.driving_rainfall_zones.some(
        z => epKey === `burst:${z}` || epKey === `context:api30:${z}`
      );
      if (!inAssets && !inStations && !inEa && !inBurst) return false;
    } else if (catchmentParam) {
      if (item.event_class === 'ea_warning') {
        const notation = item.asset_id || item.target_area_notation;
        if (!targetAreaMatchesCatchment(notation, catchmentParam)) return false;
      } else if (!matchesCatchmentScope(item.catchment_id, catchmentParam)) {
        return false;
      }
    }
    if (assetIdParam && String(item.asset_id || '').toLowerCase() !== assetIdParam) {
      return false;
    }
    if (eventClassSet && !eventClassSet.has(item.event_class)) {
      return false;
    }
    if (typeof item.normalized_severity === 'number' && item.normalized_severity < minSeverity) {
      return false;
    }
    if (categoryParam === 'ea' && item.event_class !== 'ea_warning') {
      return false;
    }
    if (categoryParam === 'physical' && item.event_class !== 'asset_state' && item.event_class !== 'precursor') {
      return false;
    }
    return true;
  };

  let allTelemetryEvents = [];
  let eaWarningsAll = [];
  let changedRows = [];
  let activeEpisodeRows = [];
  let closedEpisodeRows = [];
  const episodeMaxSevMap = new Map();
  const latestTransitionByInstance = new Map();
  const steppedUpInstances = new Set();
  let opsHealthDegraded = false;

  const hasChangelog = Boolean(dbInstance && hasCausalChangelogTables(dbInstance));

  if (dbInstance && typeof dbInstance.prepare === 'function') {
    try {
      allTelemetryEvents = getTelemetryEvents(dbInstance, {
        status: statusParam,
        asset_id: assetIdParam,
        limit: 200,
        nowMs
      }) || [];
    } catch {
      allTelemetryEvents = [];
    }

    try {
      eaWarningsAll = (!assetIdParam)
        ? (getEAWarnings(dbInstance, { status: statusParam || 'ALL', limit: 100 }) || [])
        : [];
    } catch {
      eaWarningsAll = [];
    }

    if (hasChangelog) {
      try {
        const opsRow = dbInstance.prepare(
          "SELECT is_active FROM causal_episode_state WHERE episode_key = 'ops:ea_ingest'"
        ).get();
        opsHealthDegraded = Boolean(opsRow && opsRow.is_active === 1);

        changedRows = windowStartIso
          ? dbInstance.prepare(`
              SELECT * FROM causal_changelog_events
              WHERE occurred_at >= ? AND occurred_at <= ?
              ORDER BY occurred_at DESC
            `).all(windowStartIso, windowEndIso)
          : dbInstance.prepare(`
              SELECT * FROM causal_changelog_events
              ORDER BY occurred_at DESC
              LIMIT 200
            `).all();

        for (const r of changedRows) {
          const prev = latestTransitionByInstance.get(r.episode_instance_key);
          if (!prev || r.occurred_at > prev.occurred_at) {
            latestTransitionByInstance.set(r.episode_instance_key, r);
          }
          if (r.transition_type === 'ESCALATE' || r.transition_type === 'CREST' || r.transition_type === 'EPISODE_PEAK') {
            steppedUpInstances.add(r.episode_instance_key);
          }
        }

        activeEpisodeRows = dbInstance.prepare(`
          SELECT * FROM causal_episode_state
          WHERE is_active = 1 AND event_class IN ('precursor', 'context', 'ops_health')
          ORDER BY last_transition_at DESC
        `).all();

        closedEpisodeRows = windowStartIso
          ? dbInstance.prepare(`
              SELECT * FROM causal_changelog_events
              WHERE event_class IN ('precursor', 'context', 'ops_health')
                AND (
                  transition_type = 'EPISODE_END'
                  OR (event_class = 'context' AND transition_type = 'CLEARED')
                  OR (transition_type = 'HEALTH_CHANGE' AND to_state = 'HEALTHY')
                )
                AND occurred_at >= ? AND occurred_at <= ?
              ORDER BY occurred_at DESC
            `).all(windowStartIso, windowEndIso)
          : dbInstance.prepare(`
              SELECT * FROM causal_changelog_events
              WHERE event_class IN ('precursor', 'context', 'ops_health')
                AND (
                  transition_type = 'EPISODE_END'
                  OR (event_class = 'context' AND transition_type = 'CLEARED')
                  OR (transition_type = 'HEALTH_CHANGE' AND to_state = 'HEALTHY')
                )
              ORDER BY occurred_at DESC
              LIMIT 200
            `).all();

        if (closedEpisodeRows.length > 0) {
          const instKeys = Array.from(new Set(closedEpisodeRows.map(r => r.episode_instance_key)));
          const placeholders = instKeys.map(() => '?').join(',');
          const sevRows = dbInstance.prepare(`
            SELECT episode_instance_key, MAX(normalized_severity) AS peak_sev
            FROM causal_changelog_events
            WHERE episode_instance_key IN (${placeholders})
            GROUP BY episode_instance_key
          `).all(...instKeys);
          for (const sr of sevRows) {
            episodeMaxSevMap.set(sr.episode_instance_key, Number(sr.peak_sev) || 1);
          }
        }
      } catch {
        changedRows = [];
        activeEpisodeRows = [];
        closedEpisodeRows = [];
      }
    }
  }

  const normalizedEvents = allTelemetryEvents.map(ev => {
    const def = ASSET_DEFINITIONS[ev.asset_id] || null;
    const catchmentId = ev.catchment_id || def?.catchment_id || resolveStationCatchmentId(ev.asset_id) || 'somerset';
    return {
      ...ev,
      catchment_id: catchmentId,
      asset_type: resolveCanonicalAssetType(ev.asset_id, ev.asset_type)
    };
  });

  const scopedLegacyEvents = normalizedEvents
    .filter(ev => {
      if (!patchProfile && !catchmentParam) return true;
      const stId = ASSET_DEFINITIONS[ev.asset_id]?.primary_station
        || ASSET_DEFINITIONS[ev.asset_id]?.station_id
        || ASSET_DEFINITIONS[ev.asset_id]?.upstream_station
        || ASSET_DEFINITIONS[ev.asset_id]?.sea_station
        || null;
      if (patchProfile) {
        return patchProfile.asset_ids.includes(ev.asset_id) || (stId && patchProfile.station_ids.includes(stId));
      }
      return matchesCatchmentScope(ev.catchment_id, catchmentParam);
    })
    .slice(0, parsedLimit);

  const stillActiveCarryover = [];
  const openedInWindow = [];
  const closedInWindow = [];
  const seenPartitionKeys = new Set();

  const pushPartitioned = (item) => {
    if (!item || !item.partition_key || seenPartitionKeys.has(item.partition_key)) return;
    if (!matchesScope(item)) return;
    seenPartitionKeys.add(item.partition_key);
    if (item.status === 'CLOSED') {
      closedInWindow.push(item);
      return;
    }
    const startedMs = Date.parse(item.started_at);
    if (windowStartMs !== null && Number.isFinite(startedMs) && startedMs < windowStartMs) {
      stillActiveCarryover.push(item);
    } else {
      openedInWindow.push(item);
    }
  };

  // 1. Canonical telemetry_events -> partition
  for (const ev of normalizedEvents) {
    const def = ASSET_DEFINITIONS[ev.asset_id] || null;
    const stationId = def?.primary_station || def?.station_id || def?.upstream_station || def?.sea_station || null;
    const startedAt = toUtcIso(ev.start_time) || ev.start_time;
    const endedAt = ev.status === 'CLOSED' ? (toUtcIso(ev.end_time) || ev.end_time || startedAt) : null;
    if (ev.status === 'CLOSED' && windowStartMs !== null) {
      const endMs = Date.parse(endedAt || '');
      if (!Number.isFinite(endMs) || endMs < windowStartMs || endMs > nowMs) continue;
    }
    const instanceKey = `asset:${ev.asset_id}:${ev.id}`;
    const latestStep = latestTransitionByInstance.get(instanceKey) || null;
    const occurredAt = ev.status === 'CLOSED'
      ? endedAt
      : (latestStep ? toUtcIso(latestStep.occurred_at) : startedAt);

    pushPartitioned({
      partition_key: instanceKey,
      event_class: 'asset_state',
      catchment_id: ev.catchment_id,
      asset_id: ev.asset_id,
      station_id: stationId,
      asset_type: ev.asset_type,
      normalized_severity: Math.min(4, Math.max(1, Number(ev.severity_tier) || 1)),
      status: ev.status,
      current_state: latestStep?.to_state || ev.to_state,
      to_state: latestStep?.to_state || ev.to_state,
      started_at: startedAt,
      occurred_at: occurredAt || startedAt,
      ended_at: endedAt,
      duration_seconds: ev.duration_seconds ?? null,
      duration_formatted: ev.duration_formatted ?? null,
      summary_text: latestStep?.summary_text || ev.narrative || `${def?.name || ev.asset_id} -> ${ev.to_state}`,
      episode_key: `asset:${ev.asset_id}`,
      episode_instance_key: instanceKey,
      transition_type: latestStep?.transition_type || (ev.status === 'CLOSED' ? 'CLOSE' : 'OPEN'),
      stepped_up_in_window: ev.status === 'ACTIVE' && steppedUpInstances.has(instanceKey),
      is_relative_datum: Boolean(ev.is_relative_datum),
      stage_mAOD: ev.peak_stage_mAOD ?? ev.trigger_stage_mAOD ?? null,
      stage_local_m: ev.peak_stage_local_m ?? ev.trigger_stage_local_m ?? null,
      stage_unit: ev.stage_unit ?? null
    });
  }

  // 2. EA warning events -> partition
  for (const w of eaWarningsAll) {
    const startedAt = toUtcIso(w.time_raised) || w.time_raised;
    const endedAt = w.status === 'CLOSED' ? (toUtcIso(w.time_cleared) || w.time_cleared || startedAt) : null;
    if (w.status === 'CLOSED' && windowStartMs !== null) {
      const endMs = Date.parse(endedAt || '');
      if (!Number.isFinite(endMs) || endMs < windowStartMs || endMs > nowMs) continue;
    }
    const instanceKey = `ea:${w.target_area_notation}:${w.id}`;
    const latestStep = latestTransitionByInstance.get(instanceKey) || null;
    const catchmentId = resolveTargetAreaCatchmentIds(w.target_area_notation)[0] || 'somerset';
    const stationId = EA_FLOOD_AREA_CATALOG[w.target_area_notation]?.primary_gauges?.[0] || null;
    const occurredAt = w.status === 'CLOSED'
      ? endedAt
      : (latestStep ? toUtcIso(latestStep.occurred_at) : (toUtcIso(w.time_severity_changed || w.time_message_changed || w.time_raised) || startedAt));

    pushPartitioned({
      partition_key: instanceKey,
      event_class: 'ea_warning',
      catchment_id: catchmentId,
      asset_id: w.target_area_notation,
      station_id: stationId,
      asset_type: null,
      normalized_severity: mapEASeverityToNormalized(w.severity_level),
      status: w.status,
      current_state: w.severity_label,
      to_state: w.severity_label,
      started_at: startedAt,
      occurred_at: occurredAt || startedAt,
      ended_at: endedAt,
      duration_seconds: w.duration_seconds ?? null,
      duration_formatted: w.duration_formatted && w.duration_formatted !== '—' ? w.duration_formatted : null,
      summary_text: latestStep?.summary_text || `EA ${w.severity_label} — ${w.area_name} [${w.target_area_notation}]`,
      episode_key: `ea:${w.target_area_notation}`,
      episode_instance_key: instanceKey,
      transition_type: latestStep?.transition_type || (w.status === 'CLOSED' ? 'CLEARED' : 'RAISED'),
      stepped_up_in_window: w.status === 'ACTIVE' && steppedUpInstances.has(instanceKey),
      target_area_notation: w.target_area_notation,
      area_name: w.area_name,
      severity_level: w.severity_level,
      severity_label: w.severity_label,
      is_monitored_catchment: w.is_monitored_catchment,
      monitoring_note: w.monitoring_note
    });
  }

  // 3. Causal episode state (active precursors, bursts, wavelag, context, ops_health)
  const activeEpisodeKeys = new Set();
  const activeInstanceKeys = new Set();
  for (const ep of activeEpisodeRows) {
    const startedAt = toUtcIso(ep.started_at || ep.last_transition_at);
    const occurredAt = toUtcIso(ep.last_transition_at || ep.started_at);
    if (!startedAt) continue;
    const instanceKey = ep.active_instance_key || `${ep.episode_key}:${startedAt}`;
    activeEpisodeKeys.add(ep.episode_key);
    activeInstanceKeys.add(instanceKey);
    const latestStep = latestTransitionByInstance.get(instanceKey) || null;
    if (statusParam === 'CLOSED') continue;

    const durSec = Math.max(0, Math.floor((nowMs - Date.parse(startedAt)) / 1000));
    const fallbackSummary = (() => {
      if (ep.episode_key?.startsWith('context:cosmos:')) {
        const siteCode = ep.asset_id || ep.station_id || 'COSMOS-UK';
        const stateHuman = ep.current_state === 'WET_SOIL' ? 'Wet Soil' : (ep.current_state || 'Active');
        return `Soil moisture at ${siteCode}: ${stateHuman} (UKCEH COSMOS-UK, OGL v3.0; last 10 days unchecked)`;
      }
      if (ep.episode_key?.startsWith('met_office_warning:')) {
        let meta = {};
        try {
          meta = ep.metadata_json ? JSON.parse(ep.metadata_json) : {};
        } catch {
          meta = {};
        }
        const rawLevel = String(ep.current_state || 'ACTIVE').toUpperCase();
        const levelLabel = (rawLevel === 'YELLOW' || rawLevel === 'AMBER' || rawLevel === 'RED')
          ? rawLevel.charAt(0) + rawLevel.slice(1).toLowerCase()
          : 'Weather';
        const hazards = Array.isArray(meta.hazards) && meta.hazards.length > 0
          ? meta.hazards.join(' and ')
          : 'severe weather';
        return `Met Office ${levelLabel} ${hazards} warning active across Somerset (Powered by Met Office data)`;
      }
      return `${ep.asset_id || ep.station_id || ep.catchment_id || 'Telemetry'} — ${ep.current_state || 'ACTIVE'}`;
    })();
    pushPartitioned({
      partition_key: instanceKey,
      event_class: ep.event_class,
      catchment_id: ep.catchment_id || 'somerset',
      asset_id: ep.asset_id ?? null,
      station_id: ep.station_id ?? null,
      asset_type: resolveCanonicalAssetType(ep.asset_id, null),
      normalized_severity: Math.min(4, Math.max(1, Number(ep.normalized_severity) || 1)),
      status: 'ACTIVE',
      current_state: ep.current_state ?? null,
      to_state: ep.current_state ?? null,
      started_at: startedAt,
      occurred_at: occurredAt || startedAt,
      ended_at: null,
      duration_seconds: durSec,
      duration_formatted: formatTimeSpan(durSec),
      summary_text: latestStep?.summary_text || fallbackSummary,
      episode_key: ep.episode_key,
      episode_instance_key: instanceKey,
      transition_type: latestStep?.transition_type || 'EPISODE_START',
      stepped_up_in_window: steppedUpInstances.has(instanceKey)
    });
  }

  // 4. Closed causal episodes inside window
  if (statusParam !== 'ACTIVE') {
    for (const row of closedEpisodeRows) {
      if (activeInstanceKeys.has(row.episode_instance_key)) continue;
      const startedAt = toUtcIso(row.started_at || row.occurred_at);
      const endedAt = toUtcIso(row.occurred_at);
      if (!startedAt || !endedAt) continue;
      const durSec = Math.max(0, Math.floor((Date.parse(endedAt) - Date.parse(startedAt)) / 1000));
      const peakSev = episodeMaxSevMap.get(row.episode_instance_key) ?? row.normalized_severity ?? 1;

      pushPartitioned({
        partition_key: row.episode_instance_key,
        event_class: row.event_class,
        catchment_id: row.catchment_id || 'somerset',
        asset_id: row.asset_id ?? null,
        station_id: row.station_id ?? null,
        asset_type: resolveCanonicalAssetType(row.asset_id, null),
        normalized_severity: Math.min(4, Math.max(1, Number(peakSev) || 1)),
        status: 'CLOSED',
        current_state: row.to_state ?? null,
        to_state: row.to_state ?? null,
        started_at: startedAt,
        occurred_at: endedAt,
        ended_at: endedAt,
        duration_seconds: durSec,
        duration_formatted: formatTimeSpan(durSec),
        summary_text: row.summary_text,
        episode_key: row.episode_key,
        episode_instance_key: row.episode_instance_key,
        transition_type: row.transition_type,
        stepped_up_in_window: false
      });
    }
  }

  // 5. Fallback live hydrograph precursors not yet persisted into causal_episode_state
  const livePrecursors = statusParam !== 'CLOSED'
    ? evaluateHydrographPrecursors(stored?.measures || {}, { nowMs })
    : [];
  for (const p of livePrecursors) {
    const epKey = `precursor:${p.station_id}`;
    if (activeEpisodeKeys.has(epKey)) continue;
    const startedAt = toUtcIso(p.timestamp) || windowEndIso;
    const catchmentId = resolveStationCatchmentId(p.station_id) || 'somerset';
    pushPartitioned({
      partition_key: `${epKey}:${startedAt}`,
      event_class: 'precursor',
      catchment_id: catchmentId,
      asset_id: p.station_id,
      station_id: p.station_id,
      asset_type: resolveCanonicalAssetType(p.station_id, null),
      normalized_severity: 2,
      status: 'ACTIVE',
      current_state: p.trigger_mode || 'RAPID_PRE_ALERT_SURGE',
      to_state: p.trigger_mode || 'RAPID_PRE_ALERT_SURGE',
      started_at: startedAt,
      occurred_at: startedAt,
      ended_at: null,
      duration_seconds: 0,
      duration_formatted: '0h 0m',
      summary_text: `${p.station_name || p.station_id} (${p.station_id}) pre-alert surge: ${Number(p.stage_mAOD).toFixed(2)} mAOD`,
      episode_key: epKey,
      episode_instance_key: `${epKey}:${startedAt}`,
      transition_type: 'EPISODE_START',
      stepped_up_in_window: false
    });
  }

  // Canonical chronological sorting (NEVER sort by SQLite id or created_at)
  const sortDescBy = (fieldA, fieldB) => (a, b) => {
    const tb = Date.parse(b[fieldA] || b[fieldB] || '') || 0;
    const ta = Date.parse(a[fieldA] || a[fieldB] || '') || 0;
    return tb - ta;
  };
  stillActiveCarryover.sort(sortDescBy('occurred_at', 'started_at'));
  openedInWindow.sort(sortDescBy('started_at', 'occurred_at'));
  closedInWindow.sort(sortDescBy('ended_at', 'occurred_at'));

  const changedInWindow = changedRows
    .map(r => ({
      id: r.id,
      occurred_at: toUtcIso(r.occurred_at) || r.occurred_at,
      started_at: toUtcIso(r.started_at) || r.occurred_at,
      catchment_id: r.catchment_id,
      station_id: r.station_id ?? null,
      asset_id: r.asset_id ?? null,
      asset_type: resolveCanonicalAssetType(r.asset_id, null),
      event_class: r.event_class,
      normalized_severity: Number(r.normalized_severity) || 1,
      transition_type: r.transition_type,
      episode_key: r.episode_key,
      episode_instance_key: r.episode_instance_key,
      from_state: r.from_state ?? null,
      to_state: r.to_state ?? null,
      summary_text: r.summary_text
    }))
    .filter(matchesScope)
    .sort(sortDescBy('occurred_at', 'started_at'));

  // Backwards-compatible unified timeline
  const physicalTimelineItems = scopedLegacyEvents.map(ev => ({
    ...ev,
    item_kind: 'telemetry_event',
    category: 'physical',
    timestamp: ev.start_time
  }));
  const includeSecondaryStreams = !assetIdParam && statusParam !== 'CLOSED';
  const eaTimelineItems = (!assetIdParam && dbInstance)
    ? (() => {
        try {
          return buildEAWarningsTimelineEntries(dbInstance, { limit: parsedLimit })
            .filter(item => !statusParam || String(item.status || '').toUpperCase() === statusParam)
            .filter(item => {
              if (patchProfile) return patchProfile.ea_target_areas.includes(item.target_area_notation);
              if (catchmentParam) return targetAreaMatchesCatchment(item.target_area_notation, catchmentParam);
              return true;
            });
        } catch {
          return [];
        }
      })()
    : [];
  const precursorTimelineItems = includeSecondaryStreams
    ? livePrecursors.filter(p => {
        if (patchProfile) return patchProfile.station_ids.includes(p.station_id);
        if (catchmentParam) return matchesCatchmentScope(resolveStationCatchmentId(p.station_id) || 'somerset', catchmentParam);
        return true;
      })
    : [];

  let timeline = [...physicalTimelineItems, ...eaTimelineItems, ...precursorTimelineItems];
  if (categoryParam === 'ea') {
    timeline = timeline.filter(item => item.category === 'ea');
  } else if (categoryParam === 'physical') {
    timeline = timeline.filter(item => item.category === 'physical' || item.category === 'precursor');
  }
  timeline.sort((a, b) => new Date(b.timestamp || 0).getTime() - new Date(a.timestamp || 0).getTime());
  timeline = timeline.slice(0, parsedLimit);

  // Scoped rainfall summary & telemetry staleness for window_summary
  let rainfallSnapshot = null;
  if (dbInstance && typeof dbInstance.prepare === 'function') {
    try {
      rainfallSnapshot = getRainfallTelemetrySnapshot(dbInstance, { nowMs, measures: stored?.measures || {} });
    } catch {
      rainfallSnapshot = null;
    }
  }
  const scopedZones = patchProfile
    ? patchProfile.driving_rainfall_zones
    : (catchmentParam ? (CATCHMENT_TO_RAIN_ZONES[catchmentParam] || Object.keys(RAINFALL_CATCHMENT_ZONES)) : Object.keys(RAINFALL_CATCHMENT_ZONES));
  const scopedGaugeIds = patchProfile
    ? new Set(patchProfile.raingauge_ids)
    : new Set(
        Object.values(RAINGAUGE_REGISTRY)
          .filter(g => scopedZones.includes(g.catchment))
          .map(g => g.id)
      );
  const totalGaugeCount = scopedGaugeIds.size;
  const validGaugeCount = Array.isArray(rainfallSnapshot?.stations)
    ? rainfallSnapshot.stations.filter(s => scopedGaugeIds.has(s.id) && s.is_stale === false).length
    : 0;

  let peakRainMm = null;
  let peakRainZone = null;
  if (validGaugeCount > 0 && rainfallSnapshot?.catchments) {
    let bestMm = -1;
    for (const z of scopedZones) {
      const c = rainfallSnapshot.catchments[z];
      if (c && c.active_station_count > 0 && typeof c.mean_24h_mm === 'number' && c.mean_24h_mm > bestMm) {
        bestMm = c.mean_24h_mm;
        peakRainMm = Number(c.mean_24h_mm.toFixed(1));
        peakRainZone = z;
      }
    }
  }

  const latestEaMs = stored?.latest_ea_reading_at ? Date.parse(stored.latest_ea_reading_at) : NaN;
  const isTelemetryStale = Boolean(
    opsHealthDegraded ||
    (Number.isFinite(latestEaMs) && (nowMs - latestEaMs) > DEFAULT_TELEMETRY_OPS_STALE_MINUTES * 60000)
  );

  const activeItems = [...stillActiveCarryover, ...openedInWindow];
  const windowSummary = {
    window: windowKey,
    window_start: windowStartIso,
    window_end: windowEndIso,
    still_active_count: stillActiveCarryover.length,
    opened_count: openedInWindow.length,
    closed_count: closedInWindow.length,
    total_events_count: stillActiveCarryover.length + openedInWindow.length + closedInWindow.length,
    active_assets_count: activeItems.filter(i => i.event_class === 'asset_state').length,
    active_ea_warnings_count: activeItems.filter(i => i.event_class === 'ea_warning').length,
    precursor_count: activeItems.filter(i => i.event_class === 'precursor').length,
    rain_burst_count: activeItems.filter(i => i.episode_key && i.episode_key.startsWith('burst:')).length,
    changed_count: changedInWindow.length,
    carryover_count: stillActiveCarryover.length,
    peak_24h_catchment_rain_mm: validGaugeCount === 0 ? null : peakRainMm,
    peak_24h_catchment_zone: validGaugeCount === 0 ? null : peakRainZone,
    valid_gauge_count: validGaugeCount,
    total_gauge_count: totalGaugeCount,
    is_telemetry_stale: isTelemetryStale
  };

  return {
    status: 'ok',
    count: scopedLegacyEvents.length,
    events: scopedLegacyEvents,
    timeline_count: timeline.length,
    timeline,
    still_active_carryover: stillActiveCarryover,
    opened_in_window: openedInWindow,
    closed_in_window: closedInWindow,
    changed_in_window: changedInWindow,
    window_summary: windowSummary,
    _meta: {
      patchId,
      catchmentParam,
      rainfallSnapshot
    }
  };
}

export function buildRootCauseTrailPayload(dbInstance, options = {}) {
  const trailWindow = parseTrailWindow(options.hours, options.at);
  const hours = trailWindow.hours;
  const referenceAt = trailWindow.toIso;
  const sinceIso = trailWindow.fromIso;

  const area = options.area ? String(options.area).trim() : null;
  const stationOrAssetId = options.station_id ? String(options.station_id).trim() : null;
  const rawCatchment = options.catchment ? String(options.catchment).trim().toLowerCase() : null;
  const catchmentParam = (rawCatchment && CANONICAL_CATCHMENT_IDS.includes(rawCatchment)) ? rawCatchment : null;

  // Unmonitored target area guard (112WAFTESR — Brue & Sheppey)
  if (area && Object.hasOwn(EA_FLOOD_AREA_CATALOG, area)) {
    const areaDef = EA_FLOOD_AREA_CATALOG[area];
    if (areaDef.is_monitored_catchment === false || (Array.isArray(areaDef.primary_gauges) && areaDef.primary_gauges.length === 0)) {
      return {
        status: 'ok',
        hours,
        reference_at: referenceAt,
        catchment_ids: [],
        is_monitored_catchment: false,
        note: 'River Brue & Sheppey gauges not yet tracked on this dashboard.',
        steps: [],
        caveat: FROZEN_TRAIL_CAVEAT
      };
    }
  }

  const isCoastalArea = area === '112WATSOM3';
  const isCoastalBrookArea = area === '112WAFBCR';
  const stationSet = new Set();
  const assetSet = new Set();
  const resolvedCatchments = new Set();

  if (area && Object.hasOwn(EA_FLOOD_AREA_CATALOG, area)) {
    const areaDef = EA_FLOOD_AREA_CATALOG[area];
    assetSet.add(area);
    for (const g of areaDef.primary_gauges || []) stationSet.add(g);
    for (const r of areaDef.associated_roads || []) assetSet.add(r);
    for (const c of resolveTargetAreaCatchmentIds(area)) resolvedCatchments.add(c);
  }

  if (stationOrAssetId) {
    if (Object.hasOwn(ASSET_DEFINITIONS, stationOrAssetId)) {
      const def = ASSET_DEFINITIONS[stationOrAssetId];
      assetSet.add(stationOrAssetId);
      if (def.catchment_id) resolvedCatchments.add(def.catchment_id);
      if (def.primary_station) stationSet.add(def.primary_station);
      if (def.secondary_station) stationSet.add(def.secondary_station);
      if (def.upstream_station) stationSet.add(def.upstream_station);
      if (def.sea_station) stationSet.add(def.sea_station);
      if (def.station_id) stationSet.add(def.station_id);
    } else {
      stationSet.add(stationOrAssetId);
      const c = resolveStationCatchmentId(stationOrAssetId);
      if (c) resolvedCatchments.add(c);
    }
  }

  if (catchmentParam) {
    resolvedCatchments.add(catchmentParam);
  }

  // Strict primary_gauges-first backward transitive graph (skip for coastal/brook areas)
  if (!isCoastalArea && !isCoastalBrookArea && stationSet.size > 0) {
    const upstreamAdj = new Map();
    for (const pair of Object.values(WAVE_LAG_SPINES.pairs || {})) {
      if (!pair || !pair.downstream_id) continue;
      if (!upstreamAdj.has(pair.downstream_id)) upstreamAdj.set(pair.downstream_id, new Set());
      if (pair.upstream_id) upstreamAdj.get(pair.downstream_id).add(pair.upstream_id);
      if (pair.feeder_id) upstreamAdj.get(pair.downstream_id).add(pair.feeder_id);
    }
    for (const [downId, ups] of Object.entries(STRUCTURAL_UPSTREAM_LINKS)) {
      if (!upstreamAdj.has(downId)) upstreamAdj.set(downId, new Set());
      for (const u of ups) upstreamAdj.get(downId).add(u);
    }

    const queue = Array.from(stationSet);
    while (queue.length > 0) {
      const curr = queue.shift();
      const ups = upstreamAdj.get(curr);
      if (!ups) continue;
      for (const u of ups) {
        if (!stationSet.has(u)) {
          stationSet.add(u);
          queue.push(u);
        }
      }
    }
  }

  // Resolve assets belonging to stationSet (unless coastal/brook where we keep strictly coastal outfall)
  for (const def of Object.values(ASSET_DEFINITIONS)) {
    if (isCoastalArea || isCoastalBrookArea) {
      if (def.asset_id === 'dunball_outfall' || def.asset_id === '52124') {
        assetSet.add(def.asset_id);
      }
      continue;
    }
    const refs = [def.primary_station, def.secondary_station, def.upstream_station, def.sea_station, def.station_id];
    if (refs.some(r => r && stationSet.has(r))) {
      assetSet.add(def.asset_id);
    }
  }

  // Resolve allowed rainfall bursts and Dunball/KSD leading keys
  const allowedEpisodeKeys = new Set();
  if (isCoastalArea) {
    allowedEpisodeKeys.add('precursor:coastal_storm_tail:estuary');
    allowedEpisodeKeys.add('context:coastal_skew:estuary');
    allowedEpisodeKeys.add('wavelag:tide_lock_collision:estuary');
  } else if (isCoastalBrookArea) {
    allowedEpisodeKeys.add('precursor:coastal_storm_tail:estuary');
    allowedEpisodeKeys.add('context:coastal_skew:estuary');
    allowedEpisodeKeys.add('wavelag:tide_lock_collision:estuary');
    allowedEpisodeKeys.add('burst:moors_lowland');
  } else {
    for (const stId of stationSet) {
      const def = ASSET_DEFINITIONS[stId];
      if (def?.driving_rainfall_zones) {
        for (const z of def.driving_rainfall_zones) allowedEpisodeKeys.add(`burst:${z}`);
      } else {
        const stCatch = resolveStationCatchmentId(stId);
        const zones = stCatch ? CATCHMENT_TO_RAIN_ZONES[stCatch] : null;
        if (zones) {
          for (const z of zones) allowedEpisodeKeys.add(`burst:${z}`);
        }
      }
    }
    for (const aId of assetSet) {
      const def = ASSET_DEFINITIONS[aId];
      if (def?.driving_rainfall_zones) {
        for (const z of def.driving_rainfall_zones) allowedEpisodeKeys.add(`burst:${z}`);
      }
    }
    if (Array.from(stationSet).some(s => DUNBALL_LEADING_STATION_SET.has(s))) {
      allowedEpisodeKeys.add('precursor:coastal_storm_tail:estuary');
      allowedEpisodeKeys.add('context:coastal_skew:estuary');
      allowedEpisodeKeys.add('wavelag:tide_lock_collision:estuary');
      allowedEpisodeKeys.add('precursor:ksd_ratchet:sowy_ksd');
    }
    for (const pair of Object.values(WAVE_LAG_SPINES.pairs || {})) {
      if (stationSet.has(pair.upstream_id) || stationSet.has(pair.downstream_id) || (pair.feeder_id && stationSet.has(pair.feeder_id))) {
        allowedEpisodeKeys.add(`wavelag:${pair.id}`);
      }
    }
  }

  let rawRows = [];
  if (dbInstance && hasCausalChangelogTables(dbInstance)) {
    try {
      rawRows = dbInstance.prepare(`
        SELECT * FROM causal_changelog_events
        WHERE (started_at >= ? OR occurred_at >= ?)
          AND occurred_at <= ?
        ORDER BY started_at ASC, occurred_at ASC
      `).all(sinceIso, sinceIso, referenceAt);
    } catch {
      rawRows = [];
    }
  }

  const useEntityGraphFilter = Boolean(area || stationOrAssetId);
  const filteredRows = rawRows.filter(r => {
    if (useEntityGraphFilter) {
      if (r.event_class === 'context' && r.episode_key !== 'context:coastal_skew:estuary') return false;
      if (r.station_id && stationSet.has(r.station_id)) return true;
      if (r.asset_id && assetSet.has(r.asset_id)) return true;
      if (r.episode_key && allowedEpisodeKeys.has(r.episode_key)) return true;
      return false;
    }
    if (catchmentParam) {
      if (r.event_class === 'context' && r.episode_key !== 'context:coastal_skew:estuary') return false;
      return r.catchment_id === catchmentParam;
    }
    return r.event_class !== 'context' || r.episode_key === 'context:coastal_skew:estuary';
  });

  // Group precursor episodes (1 step per episode_instance_key ordered by started_at / spine.peak_at)
  const precursorGroups = new Map();
  const milestoneSteps = [];

  for (const r of filteredRows) {
    const occurredIso = toUtcIso(r.occurred_at) || r.occurred_at;
    const startedIso = toUtcIso(r.started_at || r.occurred_at) || occurredIso;

    if (r.event_class === 'precursor' || r.episode_key === 'context:coastal_skew:estuary') {
      const existing = precursorGroups.get(r.episode_instance_key);
      const sev = Number(r.normalized_severity) || 1;
      if (!existing) {
        precursorGroups.set(r.episode_instance_key, {
          episode_instance_key: r.episode_instance_key,
          episode_key: r.episode_key,
          event_class: r.event_class,
          transition_type: r.transition_type,
          normalized_severity: sev,
          catchment_id: r.catchment_id,
          station_id: r.station_id ?? null,
          asset_id: r.asset_id ?? null,
          occurred_at: occurredIso,
          started_at: startedIso,
          sort_key: startedIso,
          to_state: r.to_state ?? null,
          summary_text: r.summary_text
        });
      } else {
        if (sev >= existing.normalized_severity) {
          existing.normalized_severity = sev;
        }
        if (r.transition_type === 'EPISODE_PEAK') {
          existing.summary_text = r.summary_text;
          existing.to_state = r.to_state ?? existing.to_state;
          existing.occurred_at = occurredIso;
        } else if (r.transition_type === 'EPISODE_END' && existing.transition_type !== 'EPISODE_PEAK') {
          existing.to_state = r.to_state ?? existing.to_state;
        }
        if (startedIso < existing.started_at) {
          existing.started_at = startedIso;
          existing.sort_key = startedIso;
        }
      }
      continue;
    }

    if (
      (r.event_class === 'asset_state' || r.event_class === 'ea_warning') &&
      (r.transition_type === 'OPEN' || r.transition_type === 'ESCALATE' || r.transition_type === 'CREST' || r.transition_type === 'RAISED') &&
      occurredIso >= sinceIso &&
      occurredIso <= referenceAt
    ) {
      milestoneSteps.push({
        episode_instance_key: r.episode_instance_key,
        episode_key: r.episode_key,
        event_class: r.event_class,
        transition_type: r.transition_type,
        normalized_severity: Number(r.normalized_severity) || 1,
        catchment_id: r.catchment_id,
        station_id: r.station_id ?? null,
        asset_id: r.asset_id ?? null,
        occurred_at: occurredIso,
        started_at: startedIso,
        sort_key: occurredIso,
        to_state: r.to_state ?? null,
        summary_text: r.summary_text
      });
    }
  }

  const combined = [...precursorGroups.values(), ...milestoneSteps];
  combined.sort((a, b) => {
    const ka = Date.parse(a.sort_key) || 0;
    const kb = Date.parse(b.sort_key) || 0;
    if (ka !== kb) return ka - kb;
    return (Date.parse(a.occurred_at) || 0) - (Date.parse(b.occurred_at) || 0);
  });

  const steps = combined.slice(0, 12);
  if (resolvedCatchments.size === 0) {
    for (const s of steps) {
      if (s.catchment_id) resolvedCatchments.add(s.catchment_id);
    }
  }

  return {
    status: 'ok',
    hours,
    reference_at: referenceAt,
    catchment_ids: Array.from(resolvedCatchments),
    is_monitored_catchment: true,
    steps,
    caveat: FROZEN_TRAIL_CAVEAT
  };
}

/**
 * Generates real-time, human- and LLM-parsable Markdown briefing [Issue #32]
 * Adheres strictly to [RULE-HUM-01], [RULE-CALC-01], and [RULE-ENT-01].
 *
 * @param {object} stored - Stored telemetry payload from getStoredTelemetry()
 * @param {object} dbInstance - SQLite database instance
 * @param {object} [options] - Optional { window, patch, catchment, nowMs }
 * @returns {string} Plain-text Markdown briefing
 */
export function renderSummaryMarkdownWithDeps(stored, dbInstance, options = {}) {
  const safeStored = (stored && typeof stored === 'object') ? stored : {};
  const measures = safeStored.measures || {};
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const windowKey = parseSummaryWindow(options.window, { nowMs }).preset;

  let activeEvents = [];
  if (dbInstance) {
    try {
      activeEvents = getActiveTelemetryEvents(dbInstance, nowMs) || [];
    } catch (dbErr) {
      console.warn('[Server Warning] getActiveTelemetryEvents failed in renderSummaryMarkdown:', dbErr.message);
      activeEvents = [];
    }
  }
  const eaWarningStates = dbInstance ? getActiveEAWarningStatesMap(dbInstance) : {};
  const scopedCatchmentId = options.catchment ?? options.catchmentId ?? null;
  const roadNetwork = evaluateRoadNetwork(measures, activeEvents, {
    nowMs,
    eaWarnings: eaWarningStates,
    catchmentId: scopedCatchmentId || undefined
  });

  let soilCtx = { cosmos_uk: { sites: [] }, dorset_boreholes: { stations: [] } };
  let satCtx = { is_cold_start: true, window_days_available: 0, api_30_mm: 0 };
  let wetnessCtx = null;
  let weatherWarningsList = [];
  let forecastSnapshot = null;
  if (dbInstance) {
    try {
      soilCtx = getSoilAndGroundwaterContext(dbInstance, { nowMs });
    } catch { /* fallback empty */ }
    try {
      satCtx = getCatchmentSaturationSnapshot(dbInstance, { nowMs, measures });
    } catch { /* fallback empty */ }
    try {
      wetnessCtx = computeCatchmentWetness(dbInstance, { includeSeries: false, now: new Date(nowMs) });
    } catch { /* fallback empty */ }
    try {
      weatherWarningsList = getWeatherWarningsSnapshot(dbInstance, { nowMs })?.warnings || [];
    } catch { /* fallback empty */ }
    try {
      forecastSnapshot = getForecastSnapshot(dbInstance, { nowMs });
    } catch { /* fallback empty */ }
  }

  const eventsView = buildWindowedEventsPayload(dbInstance, safeStored, {
    nowMs,
    window: windowKey,
    patch: options.patch ?? options.patchId ?? null,
    catchment: options.catchment ?? options.catchmentId ?? null,
    min_severity: 2
  });

  return buildMarkdownSummary({
    nowMs,
    generatedAt: nowMs,
    dbSyncedAt: normalizeToIsoString(safeStored.db_synced_at),
    latestEaReadingAt: normalizeToIsoString(safeStored.latest_ea_reading_at),
    window: windowKey,
    patchId: options.patch ?? options.patchId ?? null,
    catchmentId: options.catchment ?? options.catchmentId ?? null,
    measures,
    activeEvents,
    eaWarningStates,
    roadNetwork,
    soilContext: soilCtx,
    catchmentSaturation: satCtx,
    catchmentWetness: wetnessCtx,
    weatherWarnings: weatherWarningsList,
    forecast: forecastSnapshot,
    stillActiveCarryover: eventsView.still_active_carryover,
    openedInWindow: eventsView.opened_in_window,
    closedInWindow: eventsView.closed_in_window,
    changedInWindow: eventsView.changed_in_window,
    isTelemetryStale: eventsView.window_summary.is_telemetry_stale
  });
}
