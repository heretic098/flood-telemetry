/**
 * Pure Browser-Safe Update & Briefing Formatter (Milestone 13 — #85, #101)
 *
 * 100% browser-safe ES module importing ONLY `./hydro_engine.js` and `./modules/dom_utils.js`.
 * Zero `better-sqlite3` and zero `node:*` imports.
 *
 * Exports:
 * - `formatPatchUpdateText(options)`: WhatsApp/SMS-ready "Copy Update" text per §4.3.
 * - `buildMarkdownSummary(options)`: Deterministic `/api/summary.md` briefing per §4.3.
 *
 * Governing Invariants:
 * - [RULE-HUM-01]: Deterministic observed transitions, stage-inferred qualifiers, Hedley Byrne notice.
 * - [RULE-CALC-01]: Zero volumetric discharge / cumecs.
 * - [RULE-PROV-01]: OGL v3.0 only — zero Met Office CC BY-SA 4.0 radar data in updates/briefings.
 * - [RULE-SSOT-01]: Uses `PATCH_PROFILES`, `ASSET_DEFINITIONS`, `STATION_REGISTRY`, `RAINGAUGE_REGISTRY`.
 */

import {
  ASSET_DEFINITIONS,
  CANONICAL_CATCHMENT_IDS,
  DEFAULT_TELEMETRY_OPS_STALE_MINUTES,
  EA_FLOOD_AREA_CATALOG,
  HYDRO_THRESHOLDS,
  PATCH_PROFILES,
  RAINFALL_CATCHMENT_ZONES,
  RAINGAUGE_REGISTRY,
  STATION_REGISTRY,
  computeStageRates,
  computeTrendVector,
  evaluateHuishEpiscopi,
  evaluateMidelney,
  evaluateRoadNetwork,
  evaluateSowyChannel,
  evaluateSpillway,
  evaluateStationFreshness,
  extractStationLocalStage,
  extractStationStage,
  getSeasonalRegime,
  getStationReadingsFromMeasures,
  resolveStationCatchmentId,
  resolveTargetAreaCatchmentIds
} from './hydro_engine.js';
import { formatTimeSpan } from './modules/dom_utils.js';

const CATCHMENT_LABELS = Object.freeze({
  tone: 'River Tone & Curry Moor',
  parrett: 'River Parrett & Northmoor',
  yeo_isle: 'River Yeo & River Isle',
  sowy_ksd: "River Sowy & King's Sedgemoor Drain",
  estuary: 'Parrett Estuary & Dunball',
  brue_sheppey: 'River Brue & River Sheppey',
  axe_cheddar: 'Somerset River Axe & Cheddar Yeo',
  somerset: 'All Somerset'
});

const UK_DATE_TIME_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZoneName: 'short'
});

const UK_SHORT_DT_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
});

const UK_TIME_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZoneName: 'short'
});

const UTC_SHORT_DT_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
});

function toValidDate(ts) {
  if (ts === null || ts === undefined || ts === '') return null;
  if (ts instanceof Date) return Number.isFinite(ts.getTime()) ? ts : null;
  if (typeof ts === 'number') return Number.isFinite(ts) ? new Date(ts) : null;
  if (typeof ts === 'string') {
    const trimmed = ts.trim();
    if (!trimmed) return null;
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)
      ? `${trimmed.replace(' ', 'T')}Z`
      : trimmed;
    const ms = Date.parse(normalized);
    return Number.isFinite(ms) ? new Date(ms) : null;
  }
  return null;
}

function formatUkDateTime(ts) {
  const d = toValidDate(ts);
  if (!d) return 'Unavailable';
  return UK_DATE_TIME_FMT.format(d).replace(/,/g, '');
}

function formatUkShortDateTime(ts) {
  const d = toValidDate(ts);
  if (!d) return 'Unknown time';
  return UK_SHORT_DT_FMT.format(d).replace(/,/g, '');
}

function formatUkTime(ts) {
  const d = toValidDate(ts);
  if (!d) return 'Unknown time';
  return UK_TIME_FMT.format(d).replace(/,/g, '');
}

function formatUtcShortDateTime(ts) {
  const d = toValidDate(ts);
  if (!d) return 'Unknown time';
  return `${UTC_SHORT_DT_FMT.format(d).replace(/,/g, '')} UTC`;
}

function formatAgeShort(nowMs, thenTs) {
  const d = toValidDate(thenTs);
  if (!d) return 'unknown age';
  const diffMins = Math.max(0, Math.floor((nowMs - d.getTime()) / 60000));
  if (diffMins < 1) return 'just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  const h = Math.floor(diffMins / 60);
  const m = diffMins % 60;
  if (h < 24) return m > 0 ? `${h}h ${m}m ago` : `${h}h ago`;
  const days = Math.floor(h / 24);
  return `${days}d ${h % 24}h ago`;
}

function resolveScope(patchId, catchmentId) {
  const cleanPatch = (typeof patchId === 'string' && Object.hasOwn(PATCH_PROFILES, patchId))
    ? PATCH_PROFILES[patchId]
    : null;
  const cleanCatchment = (!cleanPatch && typeof catchmentId === 'string' && CANONICAL_CATCHMENT_IDS.includes(catchmentId))
    ? catchmentId
    : null;

  return {
    patch: cleanPatch,
    patchId: cleanPatch ? cleanPatch.id : null,
    catchmentId: cleanCatchment,
    label: cleanPatch
      ? cleanPatch.label
      : (cleanCatchment ? (CATCHMENT_LABELS[cleanCatchment] || cleanCatchment) : 'All Somerset')
  };
}

function itemMatchesScope(item, scope) {
  if (!item || typeof item !== 'object') return false;
  if (scope.patch) {
    const p = scope.patch;
    const assetId = item.asset_id || item.target_area_notation || null;
    const stationId = item.station_id || null;
    const episodeKey = item.episode_key || '';
    if (assetId && p.asset_ids.includes(assetId)) return true;
    if (stationId && p.station_ids.includes(stationId)) return true;
    if (item.event_class === 'ea_warning' && assetId && p.ea_target_areas.includes(assetId)) return true;
    if (p.driving_rainfall_zones.some(z => episodeKey === `burst:${z}` || episodeKey === `context:api30:${z}`)) return true;
    return false;
  }
  if (scope.catchmentId) {
    if (item.event_class === 'ea_warning') {
      const notation = item.asset_id || item.target_area_notation;
      return notation ? resolveTargetAreaCatchmentIds(notation).includes(scope.catchmentId) : false;
    }
    if (item.catchment_id === scope.catchmentId) return true;
    const assetDef = item.asset_id ? ASSET_DEFINITIONS[item.asset_id] : null;
    if (assetDef?.catchment_id === scope.catchmentId) return true;
    if (item.station_id && resolveStationCatchmentId(item.station_id) === scope.catchmentId) return true;
    return false;
  }
  return true;
}

function filterWarningsForScope(warnings, scope) {
  const arr = Array.isArray(warnings) ? warnings : [];
  if (scope.patch) {
    return arr.filter(w => scope.patch.ea_target_areas.includes(w.target_area_notation));
  }
  if (scope.catchmentId) {
    return arr.filter(w => resolveTargetAreaCatchmentIds(w.target_area_notation).includes(scope.catchmentId));
  }
  return arr;
}

function filterRoadsForScope(corridors, scope) {
  const arr = Array.isArray(corridors) ? corridors : [];
  if (scope.patch) {
    return arr.filter(c =>
      scope.patch.asset_ids.includes(c.asset_id) ||
      (c.primary_station && scope.patch.station_ids.includes(c.primary_station))
    );
  }
  if (scope.catchmentId) {
    return arr.filter(c => ASSET_DEFINITIONS[c.asset_id]?.catchment_id === scope.catchmentId);
  }
  return arr;
}

function getFreshnessTagForStation(measures, stationId, nowMs) {
  const readings = getStationReadingsFromMeasures(measures || {}, stationId);
  if (!Array.isArray(readings) || readings.length === 0) {
    return { isStale: true, isFlatlined: false, label: 'offline/stale' };
  }
  const f = evaluateStationFreshness(readings, { nowMs, stationId });
  if (f.isFlatlined) return { isStale: true, isFlatlined: true, label: 'flatlined' };
  if (f.isStale || f.isOffline) return { isStale: true, isFlatlined: false, label: 'stale' };
  return { isStale: false, isFlatlined: false, label: 'live' };
}

function formatStationReadingSummary(measures, stationId, nowMs) {
  const reg = STATION_REGISTRY[stationId];
  if (!reg) return null;
  const readings = getStationReadingsFromMeasures(measures || {}, stationId);
  const freshness = getFreshnessTagForStation(measures, stationId, nowMs);
  const isRel = Boolean(reg.is_relative_datum || reg.datum_offset_mAOD === null);

  let stageStr = 'N/A';
  let stageNum = null;
  if (isRel) {
    stageNum = extractStationLocalStage(measures, stationId);
    if (typeof stageNum === 'number' && Number.isFinite(stageNum)) {
      stageStr = `${stageNum.toFixed(2)} ${reg.stage_unit || 'm'} (local datum)`;
    }
  } else {
    stageNum = extractStationStage(measures, stationId);
    if (typeof stageNum === 'number' && Number.isFinite(stageNum)) {
      stageStr = `${stageNum.toFixed(2)} mAOD`;
    }
  }

  const trend = Array.isArray(readings) && readings.length >= 2 ? computeTrendVector(readings) : null;
  const shortTrend = trend ? trend.replace('▲ ', '↑').replace('▼ ', '↓').replace('— ', '') : '';
  const staleNote = freshness.isStale ? ` (${freshness.label})` : '';
  const trendNote = shortTrend && !freshness.isStale ? ` ${shortTrend}` : '';

  return {
    stationId,
    name: reg.name || stationId,
    stageNum,
    isRel,
    freshness,
    text: `${reg.name || stationId} (${stationId}) ${stageStr}${trendNote}${staleNote}`
  };
}

function evaluateKeyAssetsForScope({ measures = {}, nowMs, scope, precomputedAssets = null }) {
  if (Array.isArray(precomputedAssets) && precomputedAssets.length > 0) {
    return precomputedAssets;
  }

  const regime = getSeasonalRegime(new Date(nowMs));
  const lines = [];
  const addedKeys = new Set();

  const pushUnique = (key, text) => {
    if (!text || addedKeys.has(key)) return;
    addedKeys.add(key);
    lines.push(text);
  };

  const candidateAssetIds = scope.patch
    ? scope.patch.asset_ids
    : (scope.catchmentId
      ? Object.values(ASSET_DEFINITIONS).filter(a => a.catchment_id === scope.catchmentId).map(a => a.asset_id)
      : ['hookbridge', 'curry_moor', 'baltmoor_wall', 'northmoor', 'beer_wall', 'monks_leaze_clyse', 'dunball_outfall']);

  for (const assetId of candidateAssetIds) {
    const def = ASSET_DEFINITIONS[assetId];
    if (!def) continue;

    if (def.asset_type === 'spillway') {
      const stage = def.primary_station ? extractStationStage(measures, def.primary_station) : null;
      const freshness = def.primary_station ? getFreshnessTagForStation(measures, def.primary_station, nowMs) : { isStale: false, label: 'live' };
      if (def.crest_elevation_mAOD === null || def.survey_tier === 'UNSURVEYED') {
        const stageText = typeof stage === 'number' ? `${stage.toFixed(2)} mAOD` : 'N/A';
        pushUnique(assetId, `${def.name}: ${stageText} (unsurveyed crest${freshness.isStale ? `, ${freshness.label}` : ''})`);
      } else if (typeof stage === 'number' && Number.isFinite(stage)) {
        const status = stage >= def.crest_elevation_mAOD
          ? 'OVERTOPPING'
          : (stage >= (def.pre_spill_elevation_mAOD ?? (def.crest_elevation_mAOD - 0.15)) ? 'NEAR_CREST' : 'SECURE');
        const delta = stage - def.crest_elevation_mAOD;
        const clearStr = delta >= 0 ? `+${delta.toFixed(2)}m over crest` : `+${Math.abs(delta).toFixed(2)}m clearance`;
        pushUnique(assetId, `${def.name} (${def.primary_station}) ${stage.toFixed(2)} mAOD ${status} (${clearStr}${freshness.isStale ? `, ${freshness.label}` : ''})`);
      }
    } else if (def.asset_type === 'polder') {
      if (def.survey_tier === 'UNSURVEYED' || !def.primary_station) {
        const ctxStation = def.receiving_river_station || def.sump_station_id || def.nearest_context_station;
        const stInfo = ctxStation ? formatStationReadingSummary(measures, ctxStation, nowMs) : null;
        pushUnique(
          assetId,
          `${def.name} UNSURVEYED (thresholds pending EA survey${stInfo ? `; context: ${stInfo.text}` : ''})`
        );
      } else {
        const stage = extractStationStage(measures, def.primary_station);
        const duty = regime.isSummer ? def.duty_pump_summer_mAOD : def.duty_pump_winter_mAOD;
        let state = 'STANDBY';
        if (typeof def.critical_mAOD === 'number' && stage >= def.critical_mAOD) state = 'CRITICAL';
        else if (typeof def.mobile_active_mAOD === 'number' && stage >= def.mobile_active_mAOD) state = 'MOBILE_ACTIVE';
        else if (typeof def.mobile_ordered_mAOD === 'number' && stage >= def.mobile_ordered_mAOD) state = 'MOBILE_ORDERED';
        else if (typeof duty === 'number' && stage >= duty) state = 'DUTY_PUMPING';
        const freshness = getFreshnessTagForStation(measures, def.primary_station, nowMs);
        pushUnique(
          assetId,
          `${def.name} (${def.primary_station}) ${typeof stage === 'number' ? `${stage.toFixed(2)} mAOD` : 'N/A'} ${state} (inferred from water stage vs EA trigger plan${freshness.isStale ? `; ${freshness.label}` : ''})`
        );
      }
    } else if (def.asset_type === 'tidal_gate') {
      const sea = extractStationStage(measures, '52163');
      const ksd = extractStationStage(measures, 'E9094');
      const seaFresh = getFreshnessTagForStation(measures, '52163', nowMs);
      const isLocked = typeof sea === 'number' && typeof ksd === 'number' && sea >= ksd;
      const state = isLocked ? 'TIDE_LOCKED' : 'DISCHARGING';
      pushUnique(
        assetId,
        `${def.name} (52163) ${state} (sea ${typeof sea === 'number' ? sea.toFixed(2) : 'N/A'} vs KSD ${typeof ksd === 'number' ? ksd.toFixed(2) : 'N/A'} mAOD${seaFresh.isStale ? `; ${seaFresh.label}` : ''})`
      );
    } else if (def.asset_type === 'sluice') {
      const up = extractStationStage(measures, '52233');
      const down = extractStationStage(measures, '52234');
      const downReadings = getStationReadingsFromMeasures(measures, '52234');
      const downFresh = getFreshnessTagForStation(measures, '52234', nowMs);
      const beerReadings = getStationReadingsFromMeasures(measures, '52157');
      const beerStage = extractStationStage(measures, '52157');
      const beerRates = Array.isArray(beerReadings) && beerReadings.length > 0
        ? computeStageRates(beerReadings)
        : { rate_1h_m_per_hr: null };
      const evalRes = evaluateSowyChannel(up, down, HYDRO_THRESHOLDS.MONKS_LEAZE.TRIGGER_MAOD, {
        sillM: HYDRO_THRESHOLDS.MONKS_LEAZE.SILL_MAOD,
        minDeltaH: HYDRO_THRESHOLDS.MONKS_LEAZE.MIN_DELTA_H,
        isDownstreamFlatlined: downFresh.isFlatlined,
        isDownstreamStale: downFresh.isStale && !downFresh.isFlatlined,
        beerwallRate1h: beerRates.rate_1h_m_per_hr,
        beerwallStage: beerStage
      });
      const downNote = downReadings.length > 0 && downFresh.isStale ? ` [52234 ${downFresh.label}]` : '';
      pushUnique(
        assetId,
        `${def.name} (52233/52234) ${evalRes.status} (${typeof up === 'number' ? up.toFixed(2) : 'N/A'} mAOD${downNote})`
      );
    } else if (def.asset_type === 'gauge') {
      const stInfo = formatStationReadingSummary(measures, assetId, nowMs);
      if (stInfo) pushUnique(assetId, stInfo.text);
    }
  }

  // Ensure patch station_ids without standalone asset_ids (e.g. 52152, E9094) are visible if lines are short
  if (scope.patch && lines.length < 4) {
    for (const stId of scope.patch.station_ids) {
      if (lines.length >= 5) break;
      if (addedKeys.has(stId)) continue;
      const stInfo = formatStationReadingSummary(measures, stId, nowMs);
      if (stInfo) pushUnique(stId, stInfo.text);
    }
  }

  return lines.slice(0, 6);
}

function resolveRainfallDigest(rainfall, scope) {
  if (!rainfall || typeof rainfall !== 'object') {
    return {
      text: 'Unavailable (gauge telemetry pending)',
      validGaugeCount: 0,
      totalGaugeCount: scope.patch ? scope.patch.raingauge_ids.length : Object.keys(RAINGAUGE_REGISTRY).length
    };
  }

  // Support explicit pre-summarized rainfall object
  if (typeof rainfall.valid_gauge_count === 'number' && typeof rainfall.total_gauge_count === 'number') {
    if (rainfall.valid_gauge_count === 0) {
      return {
        text: `Unavailable (0/${rainfall.total_gauge_count} gauges reporting — omitted, never 0.0 mm)`,
        validGaugeCount: 0,
        totalGaugeCount: rainfall.total_gauge_count
      };
    }
    const label = rainfall.zone_label || RAINFALL_CATCHMENT_ZONES[rainfall.zone_id]?.label || 'Somerset';
    const meanPart = typeof rainfall.zone_mean_24h_mm === 'number'
      ? `${rainfall.zone_mean_24h_mm.toFixed(1)} mm mean`
      : 'mean N/A';
    const peakPart = typeof rainfall.peak_1h_mm === 'number'
      ? `peak 1h: ${rainfall.peak_1h_mm.toFixed(1)} mm/h${rainfall.peak_1h_station ? ` at ${rainfall.peak_1h_station}` : ''}, `
      : '';
    return {
      text: `${label} ${meanPart} (${peakPart}${rainfall.valid_gauge_count}/${rainfall.total_gauge_count} gauges)`,
      validGaugeCount: rainfall.valid_gauge_count,
      totalGaugeCount: rainfall.total_gauge_count
    };
  }

  // Support full /api/rainfall snapshot shape
  const zones = scope.patch
    ? scope.patch.driving_rainfall_zones
    : (scope.catchmentId
      ? Object.entries({
          tone: ['tone_upland', 'moors_lowland'],
          parrett: ['parrett_upland', 'moors_lowland'],
          yeo_isle: ['parrett_upland', 'isle_upland'],
          sowy_ksd: ['moors_lowland', 'parrett_upland'],
          estuary: ['moors_lowland'],
          brue_sheppey: ['brue_sheppey'],
          axe_cheddar: ['axe_cheddar']
        }[scope.catchmentId] || []).map(([, z]) => z)
      : Object.keys(RAINFALL_CATCHMENT_ZONES));

  const targetGaugeIds = scope.patch
    ? new Set(scope.patch.raingauge_ids)
    : new Set(
        Object.values(RAINGAUGE_REGISTRY)
          .filter(g => zones.includes(g.catchment))
          .map(g => g.id)
      );

  const stationsArr = Array.isArray(rainfall.stations) ? rainfall.stations : [];
  const scopedStations = stationsArr.filter(s => targetGaugeIds.has(s.id));
  const totalGaugeCount = targetGaugeIds.size;
  const activeScoped = scopedStations.filter(s => s && s.is_stale === false);
  const validGaugeCount = activeScoped.length;

  if (validGaugeCount === 0) {
    return {
      text: `Unavailable (0/${totalGaugeCount} gauges reporting — omitted, never 0.0 mm)`,
      validGaugeCount: 0,
      totalGaugeCount
    };
  }

  const catchments = rainfall.catchments || {};
  let bestZone = null;
  let bestMean = -1;
  for (const z of zones) {
    const c = catchments[z];
    if (c && c.active_station_count > 0 && typeof c.mean_24h_mm === 'number') {
      if (c.mean_24h_mm > bestMean) {
        bestMean = c.mean_24h_mm;
        bestZone = c;
      }
    }
  }

  let peak1hSt = null;
  let peak1hVal = -1;
  for (const s of activeScoped) {
    if (typeof s.last_1h_mm === 'number' && s.last_1h_mm > peak1hVal) {
      peak1hVal = s.last_1h_mm;
      peak1hSt = s;
    }
  }

  const zoneLabel = bestZone?.label || RAINFALL_CATCHMENT_ZONES[zones[0]]?.label || 'Somerset';
  const meanStr = bestZone ? `${bestZone.mean_24h_mm.toFixed(1)} mm mean` : 'mean N/A';
  const peakStr = peak1hSt
    ? `peak 1h: ${peak1hVal.toFixed(1)} mm/h at ${peak1hSt.ea_label || peak1hSt.name}, `
    : '';

  return {
    text: `${zoneLabel} ${meanStr} (${peakStr}${validGaugeCount}/${totalGaugeCount} gauges)`,
    validGaugeCount,
    totalGaugeCount
  };
}

function buildChangeBulletLine(item) {
  if (!item) return null;
  const timeStr = formatUkTime(item.occurred_at || item.started_at);
  if (item.summary_text) {
    return `  - ${timeStr}: ${item.summary_text}`;
  }
  const name = item.asset_id || item.station_id || item.episode_key || 'Station';
  const transition = item.to_state ? `-> ${item.to_state}` : (item.transition_type || 'UPDATED');
  return `  - ${timeStr}: ${name} ${transition}`;
}

function buildCarryoverBulletLine(item) {
  if (!item) return null;
  const def = item.asset_id ? ASSET_DEFINITIONS[item.asset_id] : null;
  const area = item.asset_id ? EA_FLOOD_AREA_CATALOG[item.asset_id] : null;
  const name = item.area_name || def?.name || area?.name || item.asset_id || item.station_id || item.episode_key;
  const state = item.current_state || item.to_state || 'ACTIVE';
  const since = formatUkShortDateTime(item.started_at);
  const metricParts = [];
  if (typeof item.stage_local_m === 'number' && item.is_relative_datum) {
    metricParts.push(`${item.stage_local_m.toFixed(2)} ${item.stage_unit || 'm'} local`);
  } else if (typeof item.stage_mAOD === 'number') {
    metricParts.push(`${item.stage_mAOD.toFixed(2)} mAOD`);
  }
  if (item.duration_formatted) metricParts.push(item.duration_formatted);
  const suffix = metricParts.length > 0 ? ` (${metricParts.join(', ')})` : '';
  return `  - ${name} ${state} since ${since}${suffix}`;
}

/**
 * Compresses key-asset status entries into scannable plain English for Copy Update (SMS/WhatsApp).
 * Preserves `(inferred from water stage vs EA trigger plan)` once when any inferred polder/sluice
 * state is active/included so epistemic provenance remains visible without repeating 4-5 times.
 */
function formatKeyAssetsForUpdate(rawAssets = [], scope = null) {
  if (!Array.isArray(rawAssets) || rawAssets.length === 0) {
    return 'All normal — awaiting live readings';
  }

  let hasInferredPlan = false;
  let elevatedCount = 0;
  let staleCount = 0;
  let tideLockedCount = 0;
  let unsurveyedCount = 0;
  let hasSpillway = false;
  let hasPump = false;
  let hasSluice = false;
  let hasDunball = false;
  let hasGauge = false;
  const compactItems = [];

  for (const raw of rawAssets) {
    let text = String(raw || '').trim();
    if (!text) continue;
    if (text.includes('inferred from water stage vs EA trigger plan')) {
      hasInferredPlan = true;
    }
    if (/(OVERTOPPING|NEAR_CREST|DIVERTING|THROTTLED|REVERSE_LOCK|MOBILE_|DUTY|HIGH-VOLUME|ALERT|CUTOFF|LOCKED OUT)/i.test(text)) {
      elevatedCount++;
    }
    if (/(offline|stale|flatlined)/i.test(text)) staleCount++;
    if (/TIDE_LOCKED/i.test(text)) tideLockedCount++;
    if (/UNSURVEYED|pending survey/i.test(text)) unsurveyedCount++;

    if (/Spillway|Culverts/i.test(text)) hasSpillway = true;
    if (/Polder Basin|STANDBY|DUTY|MOBILE_|PUMPS/i.test(text)) hasPump = true;
    if (/Clyse|Sluice/i.test(text)) hasSluice = true;
    if (/Dunball/i.test(text)) hasDunball = true;
    if (!/Spillway|Culverts|Polder Basin|Clyse|Sluice|Dunball/i.test(text)) hasGauge = true;

    text = text
      .replace(/\s*\(\d{5}(?:\/\d{5})?\)/g, '')
      .replace(/\s*\(E\d{4}(?:\/\d{5})?\)/g, '')
      .replace(/\bPolder Basin\b/g, '')
      .replace(/\bSpillway & Box Culverts\b/g, 'Culverts')
      .replace(/\bSea Outfall\b/g, '')
      .replace(/\bmAOD\b/g, 'm')
      .replace(/;\s*inferred from water stage vs EA trigger plan/gi, '')
      .replace(/\s*\(inferred from water stage vs EA trigger plan(?:;\s*([^)]+))?\)/gi, (_, extra) => (extra ? ` (${extra})` : ''))
      .replace(/\s{2,}/g, ' ')
      .trim();
    compactItems.push(text);
  }

  // Only collapse into a concise calm summary when every item in scope is surveyed, fresh,
  // nominal, and not tide-locked — building phrases strictly from asset types present in `scope`.
  if (
    compactItems.length > 3 &&
    elevatedCount === 0 &&
    staleCount === 0 &&
    tideLockedCount === 0 &&
    unsurveyedCount === 0
  ) {
    const calmParts = [];
    if (hasSpillway) calmParts.push('spillways well below crest');
    if (hasPump) calmParts.push('pumps on standby');
    if (hasSluice) calmParts.push('sluices normal');
    if (hasDunball && (!scope || scope.isAllSomerset || scope.patchId === 'bridgwater_ksd')) {
      calmParts.push('Dunball draining');
    }
    if (hasGauge) {
      calmParts.push(
        !hasSpillway && !hasPump && !hasSluice && !hasDunball
          ? 'all monitored river gauges within typical range'
          : 'gauges normal'
      );
    }
    const baseCalm = calmParts.length > 0 ? `All normal (${calmParts.join('; ')})` : 'All monitored stations normal';
    return hasInferredPlan ? `${baseCalm} (inferred from water stage vs EA trigger plan)` : baseCalm;
  }

  const joined = compactItems.join('; ');
  if (hasInferredPlan) {
    return `${joined} (inferred from water stage vs EA trigger plan)`;
  }
  return joined;
}

/**
 * Formats WhatsApp / SMS-ready "Copy Update" text for a patch or All Somerset (§4.3).
 * Strictly pure, OGL v3.0 only (100% Met Office radar free), named transitions only.
 *
 * @param {object} [options]
 * @returns {string}
 */
export function formatPatchUpdateText(options = {}) {
  const nowDate = toValidDate(options.generatedAt ?? options.nowMs) || new Date();
  const nowMs = nowDate.getTime();
  const windowKey = options.window === '7d' ? '7d' : '24h';
  const windowLabel = windowKey === '7d' ? '7d' : '24h';
  const scope = resolveScope(options.patchId ?? options.patch, options.catchmentId ?? options.catchment);
  const measures = options.measures || options.statusData?.measures || {};
  const rawLatestEa = options.latestEaReadingAt ?? options.statusData?.system_timestamps?.latest_ea_reading_at;
  const latestEaDate = toValidDate(rawLatestEa);
  const lagMinutes = latestEaDate ? Math.max(0, Math.floor((nowMs - latestEaDate.getTime()) / 60000)) : null;
  const isTelemetryStale = Boolean(options.isTelemetryStale) || (lagMinutes !== null && lagMinutes > DEFAULT_TELEMETRY_OPS_STALE_MINUTES);

  const rawWarnings = options.eaWarnings ?? options.activeWarnings ?? options.statusData?.ea_warnings?.warnings;
  const scopedWarnings = filterWarningsForScope(rawWarnings, scope)
    .filter(w => !w.status || String(w.status).toUpperCase() === 'ACTIVE');

  const rawRoads = options.roads ?? options.roadData;
  let roadCorridors = Array.isArray(rawRoads)
    ? rawRoads
    : (Array.isArray(rawRoads?.corridors_list) ? rawRoads.corridors_list : null);
  if (!roadCorridors) {
    roadCorridors = evaluateRoadNetwork(measures, [], { nowMs }).corridors_list || [];
  }
  const scopedRoads = filterRoadsForScope(roadCorridors, scope);

  const keyAssets = evaluateKeyAssetsForScope({
    measures,
    nowMs,
    scope,
    precomputedAssets: options.keyAssets
  });

  const rainfallDigest = resolveRainfallDigest(options.rainfall ?? options.rainfallData, scope);

  // Scoped changes (exclude sev-1 `context` background noise from headline update bullets; keep CLOSE/CLEARED/EPISODE_END)
  const evPayload = options.eventsPayload;
  const changedSrc = options.changedInWindow ?? evPayload?.changed_in_window;
  const openedSrc = options.openedInWindow ?? evPayload?.opened_in_window;
  const closedSrc = options.closedInWindow ?? evPayload?.closed_in_window;
  const rawChanges = [
    ...(Array.isArray(changedSrc) ? changedSrc : []),
    ...(Array.isArray(openedSrc) ? openedSrc : []),
    ...(Array.isArray(closedSrc) ? closedSrc : [])
  ];
  const dedupedChanges = [];
  const seenChangeKeys = new Set();
  for (const ch of rawChanges) {
    if (!itemMatchesScope(ch, scope)) continue;
    if (ch.event_class === 'context') continue;
    const key = ch.partition_key || `${ch.episode_instance_key || ch.asset_id}:${ch.transition_type || ch.status}:${ch.occurred_at || ch.started_at}`;
    if (seenChangeKeys.has(key)) continue;
    seenChangeKeys.add(key);
    dedupedChanges.push(ch);
  }
  dedupedChanges.sort((a, b) => {
    const tb = Date.parse(b.occurred_at || b.started_at || '') || 0;
    const ta = Date.parse(a.occurred_at || a.started_at || '') || 0;
    if (tb !== ta) return tb - ta;
    return (b.normalized_severity || 1) - (a.normalized_severity || 1);
  });

  const carryoverSrc = options.stillActiveCarryover ?? evPayload?.still_active_carryover;
  const carryover = (Array.isArray(carryoverSrc) ? carryoverSrc : [])
    .filter(item => itemMatchesScope(item, scope) && item.event_class !== 'context')
    .sort((a, b) => (b.normalized_severity || 1) - (a.normalized_severity || 1));

  // Build EA Warnings line
  let warningsLine = 'None active';
  if (scopedWarnings.length > 0) {
    const groups = new Map();
    for (const w of scopedWarnings) {
      const label = w.severity_label || (w.severity_level === 1 ? 'Severe Flood Warning' : (w.severity_level === 2 ? 'Flood Warning' : 'Flood Alert'));
      const areaMeta = EA_FLOOD_AREA_CATALOG[w.target_area_notation];
      const unmonitored = w.is_monitored_catchment === false || areaMeta?.is_monitored_catchment === false;
      const areaLabel = `${w.area_name || areaMeta?.name || w.target_area_notation} [${w.target_area_notation}]${unmonitored ? ' [Gauges not tracked on this dashboard]' : ''}`;
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(areaLabel);
    }
    warningsLine = Array.from(groups.entries())
      .map(([lbl, names]) => `${names.length} ${lbl} (${names.join(', ')})`)
      .join('; ');
  }

  // Build Roads line
  let roadsLine = '';
  const disrupted = scopedRoads.filter(r => r.status === 'IMPASSABLE' || r.status === 'ENCROACHING');
  if (scopedRoads.length === 0) {
    roadsLine = scope.catchmentId === 'axe_cheddar'
      ? `No stage-monitored road corridors in ${scope.label} (check Travel Somerset)`
      : `No monitored lowland road corridors in ${scope.label}`;
  } else if (disrupted.length === 0) {
    const allUnsurveyed = scopedRoads.every(r => r.survey_tier === 'UNSURVEYED');
    const someUnsurveyed = scopedRoads.some(r => r.survey_tier === 'UNSURVEYED');
    if (allUnsurveyed) {
      roadsLine = `All ${scopedRoads.length} monitored routes passable (no active EA road flood warnings; road elevations pending survey)`;
    } else if (someUnsurveyed) {
      roadsLine = `All ${scopedRoads.length} monitored routes passable (stage vs road levels; unsurveyed routes checked via EA flood warnings)`;
    } else {
      roadsLine = `All ${scopedRoads.length} monitored routes passable (stage vs road levels)`;
    }
  } else {
    roadsLine = disrupted.map(r => {
      const shortName = (r.name || r.asset_id).split('(')[0].trim();
      if (typeof r.stage_mAOD === 'number' && typeof r.crown_elevation_mAOD === 'number') {
        return `${shortName} ${r.status} (${r.stage_mAOD.toFixed(2)} mAOD vs ${r.crown_elevation_mAOD.toFixed(2)}m crown)`;
      }
      if (typeof r.stage_mAOD === 'number') {
        return `${shortName} ${r.status} (${r.stage_mAOD.toFixed(2)} mAOD)`;
      }
      return `${shortName} ${r.status}`;
    }).join('; ');
  }

  const offlineGauges = Math.max(0, rainfallDigest.totalGaugeCount - rainfallDigest.validGaugeCount);
  const lines = [];

  if (isTelemetryStale || offlineGauges > 0) {
    const lagText = lagMinutes !== null
      ? `${(lagMinutes / 60).toFixed(1)}h`
      : 'unavailable';
    if (isTelemetryStale && offlineGauges > 0) {
      lines.push(`TELEMETRY NOTICE: EA telemetry lagging ${lagText}; ${offlineGauges}/${rainfallDigest.totalGaugeCount} rain gauges offline (omitted from averages, never 0.0 mm).`);
    } else if (isTelemetryStale) {
      lines.push(`TELEMETRY NOTICE: EA telemetry lagging ${lagText} — recent crossings may be incomplete.`);
    } else {
      lines.push(`TELEMETRY NOTICE: ${offlineGauges}/${rainfallDigest.totalGaugeCount} rain gauges offline (omitted from averages, never 0.0 mm).`);
    }
  }

  const hasExplicitKeyAssets = Array.isArray(options.keyAssets) && options.keyAssets.length > 0;
  const keyAssetsSummary = hasExplicitKeyAssets
    ? keyAssets.join('; ')
    : formatKeyAssetsForUpdate(keyAssets, scope);

  lines.push(`Somerset Flood Update — ${scope.label}`);
  lines.push(
    `Generated: ${formatUkDateTime(nowMs)} (Latest EA reading: ${
      latestEaDate ? `${formatUkShortDateTime(latestEaDate)}, ${formatAgeShort(nowMs, latestEaDate)}` : 'Unavailable'
    })`
  );
  lines.push(`• EA Warnings: ${warningsLine}`);
  lines.push(`• Roads: ${roadsLine}`);
  lines.push(`• Key Gauges, Spillways & Pumps: ${keyAssets.length > 0 ? keyAssetsSummary : 'All normal / awaiting live readings'}`);
  lines.push(`• Last ${windowLabel} Changes:`);

  if (isTelemetryStale && dedupedChanges.length === 0) {
    lines.push('  - Telemetry lagging/degraded — cannot confirm absence of crossings');
  } else if (dedupedChanges.length === 0) {
    lines.push('  - No monitored gauge crossings or EA warning changes');
  } else {
    const topChanges = dedupedChanges.slice(0, 5);
    for (const ch of topChanges) {
      const line = buildChangeBulletLine(ch);
      if (line) lines.push(line);
    }
    if (dedupedChanges.length > 5) {
      lines.push(`  …and ${dedupedChanges.length - 5} more (see link)`);
    }
  }

  if (carryover.length > 0) {
    lines.push('• Still Active from Earlier:');
    for (const item of carryover.slice(0, 3)) {
      const line = buildCarryoverBulletLine(item);
      if (line) lines.push(line);
    }
    if (carryover.length > 3) {
      lines.push(`  …and ${carryover.length - 3} more`);
    }
  }

  lines.push(`• Rain (24h, EA gauges): ${rainfallDigest.text}`);

  // Optional Met Office Weather Warnings & 48h Forecast lines (strictly attributed when included)
  let includedMetOfficeData = false;
  const rawWeatherWarnings = Array.isArray(options.weatherWarnings) ? options.weatherWarnings : [];
  const urgentWeatherWarnings = rawWeatherWarnings.filter((w) => {
    if (!w || (w.warning_status && w.warning_status !== 'ACTIVE')) return false;
    const lvl = String(w.warning_level || '').toUpperCase();
    const isUrgentLvl = lvl === 'AMBER' || lvl === 'RED';
    const isActiveOrImminent = w.temporal_status === 'ACTIVE_NOW' ||
      (typeof w.starts_in_hours === 'number' && w.starts_in_hours < 24);
    return isUrgentLvl && isActiveOrImminent;
  });
  for (const w of urgentWeatherWarnings.slice(0, 2)) {
    const lvl = String(w.warning_level || '').toUpperCase() === 'RED' ? 'Red' : 'Amber';
    const hazards = Array.isArray(w.hazards) && w.hazards.length > 0 ? w.hazards.join(' & ') : 'Weather';
    const timing = w.temporal_status === 'ACTIVE_NOW'
      ? `Active Now until ${formatUkShortDateTime(w.valid_to)}`
      : `Starts ${formatUkShortDateTime(w.valid_from)}`;
    lines.push(`• Met Office ${lvl} Warning (${hazards}): ${timing}.`);
    includedMetOfficeData = true;
  }

  const forecast = options.forecast;
  if (forecast && forecast.status !== 'unavailable' && !forecast.stale && forecast.basin) {
    const isPartial = Boolean(forecast.partial || forecast.partial_48h);
    const zoneObjs = forecast.zones && typeof forecast.zones === 'object' ? Object.values(forecast.zones) : [];
    const maxZoneMean = zoneObjs.reduce((mx, z) => {
      const m = isPartial ? z?.next_24h_mm?.mean : z?.next_48h_mm?.mean;
      return (typeof m === 'number' && Number.isFinite(m) && m > mx) ? m : mx;
    }, typeof (isPartial ? forecast.basin?.next_24h_mm?.mean : forecast.basin?.next_48h_mm?.mean) === 'number'
      ? (isPartial ? forecast.basin.next_24h_mm.mean : forecast.basin.next_48h_mm.mean)
      : 0);
    const mean24 = forecast.basin?.next_24h_mm?.mean;
    const hasActiveContext = scopedWarnings.length > 0 || /(OVERTOPPING|NEAR_CREST|IMPASSABLE|ENCROACHING|MOBILE_|DUTY|ALERT)/i.test(keyAssetsSummary);

    if (maxZoneMean >= 15) {
      const bucket = isPartial ? forecast.basin.next_24h_mm : forecast.basin.next_48h_mm;
      const lo = Math.round(Math.max(0, bucket?.min ?? bucket?.mean ?? 0));
      const hi = Math.round(Math.max(lo, bucket?.max ?? bucket?.mean ?? lo));
      const rangeStr = hi < 1 ? '< 1 mm' : (lo === hi ? `${hi} mm` : `${lo}–${hi} mm`);
      const horizonLabel = isPartial ? '24h rain forecast (48h delayed)' : '48h rain forecast';
      lines.push(`• ${horizonLabel}: ${rangeStr} across Somerset (weather guidance only).`);
      includedMetOfficeData = true;
    } else if (typeof mean24 === 'number' && Number.isFinite(mean24) && mean24 < 2.0 && hasActiveContext) {
      lines.push('• Forecast: Dry ahead (< 2 mm), but existing upland water is still moving downstream.');
      includedMetOfficeData = true;
    }
  }

  lines.push('Note: Stage-inferred statuses & third-party telemetry; informational only — no legal responsibility or duty of care is assumed. Not a flood forecast, weather warning, or official road closure. Never drive through floodwater.');
  lines.push('Official info: check-for-flooding.service.gov.uk | Floodline 0345 988 1188 | Road closures: travelsomerset.co.uk');
  lines.push('Attribution: Contains Environment Agency data © Crown copyright and database right 2026 (Open Government Licence v3.0).');
  if (includedMetOfficeData) {
    lines.push('Powered by Met Office data.');
  }

  const baseUrl = String(options.baseUrl || 'https://floodtelemetry.uk').replace(/\/+$/, '');
  const queryParams = [];
  if (scope.patchId) queryParams.push(`patch=${encodeURIComponent(scope.patchId)}`);
  else if (scope.catchmentId) queryParams.push(`catchment=${encodeURIComponent(scope.catchmentId)}`);
  lines.push(`More: ${baseUrl}/${queryParams.length > 0 ? `?${queryParams.join('&')}` : ''}`);

  return lines.join('\n');
}

function formatMarkdownItemBullet(item, mode) {
  if (!item) return null;
  const def = item.asset_id ? ASSET_DEFINITIONS[item.asset_id] : null;
  const area = item.asset_id ? EA_FLOOD_AREA_CATALOG[item.asset_id] : null;
  const name = item.area_name || def?.name || area?.name || item.asset_id || item.station_id || item.episode_key;
  const state = item.current_state || item.to_state || item.status || 'ACTIVE';
  if (mode === 'closed') {
    const startStr = formatUtcShortDateTime(item.started_at);
    const endStr = formatUtcShortDateTime(item.ended_at || item.occurred_at);
    const dur = item.duration_formatted || (typeof item.duration_seconds === 'number' ? formatTimeSpan(item.duration_seconds) : null);
    return `- **${name}** (${state}): ${startStr} → ${endStr}${dur ? ` (${dur})` : ''} — ${item.summary_text}`;
  }
  const ts = formatUtcShortDateTime(mode === 'still_active' ? item.started_at : (item.started_at || item.occurred_at));
  const updatedNote = (mode === 'still_active' && item.stepped_up_in_window && item.occurred_at)
    ? ` *(updated ${formatUtcShortDateTime(item.occurred_at)})*`
    : '';
  return `- **${ts}** — **${name}** (${state})${updatedNote}: ${item.summary_text}`;
}

/**
 * Builds deterministic `/api/summary.md` Markdown briefing (§4.3).
 * Top Non-Reliance Notice always renders ABOVE `## What Changed`.
 * Bottom Soil/Borehole and Official Authorities sections always render with verbatim OGL/UKCEH notices.
 * Zero Met Office CC BY-SA 4.0 radar data included.
 *
 * @param {object} [options]
 * @returns {string}
 */
export function buildMarkdownSummary(options = {}) {
  const nowDate = toValidDate(options.generatedAt ?? options.nowMs) || new Date();
  const nowMs = nowDate.getTime();
  const nowIso = nowDate.toISOString();
  const dbSyncedAt = toValidDate(options.dbSyncedAt)?.toISOString() || null;
  const latestEaDate = toValidDate(options.latestEaReadingAt);
  const latestEaReadingAt = latestEaDate ? latestEaDate.toISOString() : null;

  const windowKey = options.window === '7d' ? '7d' : '24h';
  const windowHeading = windowKey === '7d' ? 'Last 7 Days' : 'Last 24 Hours';
  const windowLower = windowKey === '7d' ? '7 days' : '24 hours';
  const scope = resolveScope(options.patchId ?? options.patch, options.catchmentId ?? options.catchment);

  const measures = options.measures || {};
  const lagMinutes = latestEaDate ? Math.max(0, Math.floor((nowMs - latestEaDate.getTime()) / 60000)) : null;
  const isTelemetryStale = Boolean(options.isTelemetryStale) || (lagMinutes !== null && lagMinutes > DEFAULT_TELEMETRY_OPS_STALE_MINUTES);

  const stillActive = (Array.isArray(options.stillActiveCarryover) ? options.stillActiveCarryover : [])
    .filter(item => itemMatchesScope(item, scope) && item.event_class !== 'context');
  const opened = (Array.isArray(options.openedInWindow) ? options.openedInWindow : [])
    .filter(item => itemMatchesScope(item, scope) && item.event_class !== 'context');
  const closed = (Array.isArray(options.closedInWindow) ? options.closedInWindow : [])
    .filter(item => itemMatchesScope(item, scope) && item.event_class !== 'context');
  const noteworthyChanges = (Array.isArray(options.changedInWindow) ? options.changedInWindow : [])
    .filter(item => itemMatchesScope(item, scope) && item.event_class !== 'context');

  const hookbridgeStage = extractStationStage(measures, '52118');
  const curryMoorStage = extractStationStage(measures, '52127');
  const baltmoorStage = extractStationStage(measures, '52158');
  const northMoorStage = extractStationStage(measures, '52159');
  const monksUpStage = extractStationStage(measures, '52233');
  const monksDownStage = extractStationStage(measures, '52234');
  const beerwallStage = extractStationStage(measures, '52157');
  const dunballInlandStage = extractStationStage(measures, 'E9094');
  const seaStage = extractStationStage(measures, '52163');

  const isTideLocked = seaStage >= dunballInlandStage;
  const monksDownReadings = measures['52234-level-downstage-i-15_min-mAOD'];
  let monksDownFlatlined = false;
  let monksDownStale = false;
  if (Array.isArray(monksDownReadings) && monksDownReadings.length > 0) {
    const monksDownFreshness = evaluateStationFreshness(monksDownReadings, { nowMs, stationId: '52234' });
    monksDownFlatlined = monksDownFreshness.isFlatlined;
    monksDownStale = (monksDownFreshness.isStale && !monksDownFreshness.isFlatlined) || monksDownFreshness.isOffline;
  }
  const beerwallReadings = measures['52157-level-stage-i-15_min-mAOD'];
  const beerwallRates = Array.isArray(beerwallReadings) && beerwallReadings.length > 0
    ? computeStageRates(beerwallReadings)
    : { rate_1h_m_per_hr: null };
  const sowyEval = evaluateSowyChannel(
    monksUpStage,
    monksDownStage,
    HYDRO_THRESHOLDS.MONKS_LEAZE.TRIGGER_MAOD,
    {
      sillM: HYDRO_THRESHOLDS.MONKS_LEAZE.SILL_MAOD,
      minDeltaH: HYDRO_THRESHOLDS.MONKS_LEAZE.MIN_DELTA_H,
      isDownstreamFlatlined: monksDownFlatlined,
      isDownstreamStale: monksDownStale,
      beerwallRate1h: beerwallRates.rate_1h_m_per_hr,
      beerwallStage
    }
  );

  const regime = getSeasonalRegime(nowDate);
  const activeEvents = Array.isArray(options.activeEvents) ? options.activeEvents : [];
  const roadNetwork = options.roadNetwork || evaluateRoadNetwork(measures, activeEvents, {
    nowMs,
    eaWarnings: options.eaWarningStates || {},
    catchmentId: scope.catchmentId || undefined
  });

  const evalSpillwayStatus = (stage, crest) => {
    if (stage >= crest) return 'OVERTOPPING';
    if (stage >= (crest - 0.15)) return 'NEAR_CREST';
    return 'SECURE';
  };

  const hookbridgeCrest = HYDRO_THRESHOLDS.HOOKBRIDGE.CREST_MAOD;
  const baltmoorCrest = HYDRO_THRESHOLDS.BALTMOOR.CREST_MAOD;
  const beerwallCrest = HYDRO_THRESHOLDS.BEERWALL.CREST_MAOD;
  const athelneyCrest = ASSET_DEFINITIONS.cuts_road?.crown_elevation_mAOD || 7.35;

  const hookbridgeStatus = evalSpillwayStatus(hookbridgeStage, hookbridgeCrest);
  const baltmoorStatus = evalSpillwayStatus(baltmoorStage, baltmoorCrest);
  const beerwallStatus = evalSpillwayStatus(beerwallStage, beerwallCrest);
  const athelneyStatus = evalSpillwayStatus(curryMoorStage, athelneyCrest);

  const formatClearance = (crest, stage) => {
    if (typeof stage !== 'number' || !Number.isFinite(stage) || typeof crest !== 'number' || !Number.isFinite(crest)) return 'N/A';
    const diff = crest - stage;
    return diff >= 0 ? `+${diff.toFixed(2)}m clearance` : `+${Math.abs(diff).toFixed(2)}m over crest`;
  };
  const fmtMaod = (val) => (typeof val === 'number' && Number.isFinite(val) ? `${val.toFixed(2)} mAOD` : 'N/A');
  const fmtDeltaM = (a, b) => (typeof a === 'number' && Number.isFinite(a) && typeof b === 'number' && Number.isFinite(b) ? `${(a - b).toFixed(2)}m` : 'N/A');

  const cmDef = ASSET_DEFINITIONS.curry_moor;
  const curryMoorDuty = regime.isSummer ? cmDef.duty_pump_summer_mAOD : cmDef.duty_pump_winter_mAOD;
  const curryMoorStatus = curryMoorStage >= cmDef.critical_mAOD ? 'CRITICAL'
    : (curryMoorStage >= cmDef.mobile_active_mAOD ? 'MOBILE_ACTIVE'
      : (curryMoorStage >= cmDef.mobile_ordered_mAOD ? 'MOBILE_ORDERED'
        : (curryMoorStage >= curryMoorDuty ? 'DUTY_PUMPING' : 'STANDBY')));

  const nmDef = ASSET_DEFINITIONS.northmoor;
  const northMoorDuty = regime.isSummer ? nmDef.duty_pump_summer_mAOD : nmDef.duty_pump_winter_mAOD;
  const northMoorStatus = northMoorStage >= nmDef.critical_mAOD ? 'CRITICAL'
    : (northMoorStage >= nmDef.mobile_active_mAOD ? 'MOBILE_ACTIVE'
      : (northMoorStage >= nmDef.mobile_ordered_mAOD ? 'MOBILE_ORDERED'
        : (northMoorStage >= northMoorDuty ? 'DUTY_PUMPING' : 'STANDBY')));

  const dunballStatus = isTideLocked ? 'TIDE_LOCKED' : 'DISCHARGING';
  const monksStatus = sowyEval.status;

  const roadRows = (roadNetwork.corridors_list || []).map(r => {
    const crown = (typeof r.crown_elevation_mAOD === 'number' && Number.isFinite(r.crown_elevation_mAOD))
      ? `${r.crown_elevation_mAOD.toFixed(2)} mAOD` : 'N/A';
    const stage = (typeof r.stage_mAOD === 'number' && Number.isFinite(r.stage_mAOD))
      ? `${r.stage_mAOD.toFixed(2)} mAOD` : 'N/A';
    return `| ${r.name} | **${r.status}** | ${stage} | ${crown} | ${r.clearance_text || 'N/A'} | ${r.momentum_text || 'Steady'} | ${r.driving_station_label || r.primary_station} |`;
  }).join('\n');

  const soilCtx = options.soilContext || { cosmos_uk: { sites: [] }, dorset_boreholes: { stations: [] } };
  const satCtx = options.catchmentSaturation || { is_cold_start: true, window_days_available: 0, api_30_mm: 0 };
  const wetnessCtx = options.catchmentWetness || null;
  const wetnessSummaryLine = (() => {
    if (!wetnessCtx || typeof wetnessCtx !== 'object') {
      return '- **Catchment Wetness (4-Year Headwater Baseflow, EA Archive):** Awaiting initial sync *(ambient context only — not a flood forecast or warning)*';
    }
    if (wetnessCtx.reporting_feeders_count > 0 && typeof wetnessCtx.median_percentile === 'number') {
      const p = Math.round(wetnessCtx.median_percentile);
      const m100 = p % 100;
      const ord = (m100 >= 11 && m100 <= 13) ? `${p}th` : (p % 10 === 1 ? `${p}st` : (p % 10 === 2 ? `${p}nd` : (p % 10 === 3 ? `${p}rd` : `${p}th`)));
      return `- **Catchment Wetness (4-Year Headwater Baseflow, EA Archive):** ${wetnessCtx.regime_label} (${ord} %ile across ${wetnessCtx.reporting_feeders_count}/${wetnessCtx.total_feeders_count} Somerset feeders; ${wetnessCtx.wet_feeders_count} at ≥65th %ile) — ${wetnessCtx.soak_summary}`;
    }
    const statusLabel = wetnessCtx.status === 'stale' ? 'Stale (>24h)' : 'Unavailable (awaiting sync)';
    return `- **Catchment Wetness (4-Year Headwater Baseflow, EA Archive):** ${statusLabel} — ${wetnessCtx.soak_summary}`;
  })();
  const satSummaryText = satCtx.is_cold_start
    ? `Partial Window (${satCtx.window_days_available}/30 valid days; regime suppressed — paired with upland baseflow)`
    : `${satCtx.regime} (${satCtx.api_30_mm.toFixed(1)} mm; ${satCtx.window_days_available}/30d observed${satCtx.is_normalized ? ', weight-normalized' : ''})`;
  const cosmosSummaryLines = (soilCtx.cosmos_uk?.sites || []).map(s => {
    const vwc = typeof s.latest_vwc_pct === 'number' ? `${s.latest_vwc_pct.toFixed(1)}% VWC` : 'VWC N/A';
    const pe = typeof s.latest_pe_mm_day === 'number' ? `${s.latest_pe_mm_day.toFixed(1)} mm/day PE` : 'PE N/A';
    const dt = s.latest_observed_date ? s.latest_observed_date.slice(0, 10) : 'Pending sync';
    return `- **${s.name} (${s.site_id}):** ${vwc}, ${pe} (${dt}; ${s.is_stale ? 'stale/cached' : 'observed'})`;
  }).join('\n');
  const boreholeSummaryLines = (soilCtx.dorset_boreholes?.stations || []).map(b => {
    const lvl = typeof b.level_mAOD === 'number' ? `${b.level_mAOD.toFixed(2)} mAOD` : 'N/A';
    return `- **${b.name} (${b.station_id}):** ${lvl} (${b.range_band})`;
  }).join('\n');

  // Build What Changed section
  const isQuietWindow = stillActive.length === 0 && opened.length === 0 && closed.length === 0 && noteworthyChanges.length === 0;
  let whatChangedBody = '';
  if (isTelemetryStale && isQuietWindow) {
    whatChangedBody = `- Telemetry currently lagging/degraded — cannot confirm absence of threshold crossings; consult GOV.UK Flood Service or Floodline 0345 988 1188.`;
  } else if (isQuietWindow) {
    whatChangedBody = `- No monitored gauge threshold crossings, active precursor surges, or EA flood warning changes recorded in the last ${windowLower} (excludes local surface water ponding, unmonitored catchments, and Met Office weather warnings).`;
  } else {
    const sections = [];
    sections.push('### Still Active');
    sections.push(
      stillActive.length > 0
        ? stillActive.map(it => formatMarkdownItemBullet(it, 'still_active')).join('\n')
        : '- None.'
    );
    sections.push('');
    sections.push(`### Opened in ${windowHeading}`);
    sections.push(
      opened.length > 0
        ? opened.map(it => formatMarkdownItemBullet(it, 'opened')).join('\n')
        : '- None.'
    );
    sections.push('');
    sections.push(`### Closed in ${windowHeading}`);
    sections.push(
      closed.length > 0
        ? closed.map(it => formatMarkdownItemBullet(it, 'closed')).join('\n')
        : '- None.'
    );
    if (isTelemetryStale) {
      sections.push('');
      sections.push('- *Note: Telemetry currently lagging/degraded — recent transitions may be incomplete; consult GOV.UK Flood Service or Floodline 0345 988 1188.*');
    }
    whatChangedBody = sections.join('\n');
  }

  const weatherWarningsList = Array.isArray(options.weatherWarnings)
    ? options.weatherWarnings.filter((w) => w && w.warning_status === 'ACTIVE' && (w.temporal_status === 'ACTIVE_NOW' || w.temporal_status === 'UPCOMING'))
    : [];
  const forecastObj = options.forecast && typeof options.forecast === 'object' ? options.forecast : null;
  const fmtRange = (triplet) => {
    if (!triplet || typeof triplet !== 'object') return 'N/A';
    const lo = Math.max(0, triplet.min ?? triplet.mean ?? 0);
    const hi = Math.max(lo, triplet.max ?? triplet.mean ?? lo);
    if (hi < 1) return '< 1 mm';
    const loR = Math.round(lo);
    const hiR = Math.round(hi);
    return loR === hiR ? `${hiR} mm` : `${loR}–${hiR} mm`;
  };
  const moWarningLines = weatherWarningsList.length > 0
    ? weatherWarningsList.map((w) => {
        const lvl = w.warning_level || 'YELLOW';
        const haz = Array.isArray(w.hazards) && w.hazards.length ? w.hazards.join(' & ') : 'Weather';
        const timing = w.temporal_status === 'ACTIVE_NOW'
          ? `Active Now until ${formatUtcShortDateTime(w.valid_to)}`
          : `Upcoming from ${formatUtcShortDateTime(w.valid_from)}`;
        return `- **${lvl} ${haz}:** ${timing} (Impact: ${w.impact || 'N/A'}, Likelihood: ${w.likelihood || 'N/A'})`;
      }).join('\n')
    : '- No active or upcoming Met Office weather warnings intersecting Somerset.';
  let moForecastLine = '- **48h Rainfall Forecast:** Unavailable (live EA gauges remain active).';
  if (forecastObj && forecastObj.status !== 'unavailable' && forecastObj.basin) {
    const isPartial = Boolean(forecastObj.partial || forecastObj.partial_48h);
    const label = isPartial ? 'Next 24h (48h delayed)' : 'Next 48h';
    const val = isPartial
      ? fmtRange(forecastObj.basin.next_24h_mm)
      : fmtRange(forecastObj.basin.next_48h_mm);
    const stalePrefix = forecastObj.stale ? 'cached / stale — ' : '';
    const runTag = forecastObj.model_run_time
      ? ` *(${stalePrefix}model run ${formatUtcShortDateTime(forecastObj.model_run_time)})*`
      : (forecastObj.stale ? ' *(cached / stale)*' : '');
    moForecastLine = `- **${label} Rainfall Forecast (16 Somerset points):** ${val}${runTag}`;
  }

  const buildFluvialGaugeRows = (stationIds, defaultReach) => stationIds.map((stId) => {
    const reg = STATION_REGISTRY[stId];
    const isRel = Boolean(reg?.is_relative_datum || reg?.datum_offset_mAOD === null);
    const rawStage = isRel ? extractStationLocalStage(measures, stId, { allowNull: true }) : extractStationStage(measures, stId, { allowNull: true });
    const unit = isRel ? `${reg?.stage_unit || 'm'} (local datum)` : 'mAOD';
    const valStr = typeof rawStage === 'number' && Number.isFinite(rawStage) ? `${rawStage.toFixed(2)} ${unit}` : 'Pending sync';
    const thresh = isRel ? reg?.alert_level_local_m : reg?.alert_level_mAOD;
    const threshStr = typeof thresh === 'number' && Number.isFinite(thresh)
      ? `${thresh.toFixed(2)} ${isRel ? (reg?.stage_unit || 'm') : 'mAOD'}`
      : 'Pending EA Stage Threshold';
    const isAlert = typeof rawStage === 'number' && typeof thresh === 'number' && rawStage >= thresh;
    return `| ${reg?.name || stId} (${stId}) | ${reg?.river || defaultReach} | **${isAlert ? 'ALERT' : 'NORMAL'}** | ${valStr} | ${threshStr} |`;
  }).join('\n');

  const brueStationIds = ['52208', '52211', '52207', '52206', '52226', 'E4660', '52212', '52213', 'E10525', 'E10565', 'E9092'];
  if (scope.catchmentId === 'brue_sheppey') {
    const brueGaugeRows = buildFluvialGaugeRows(brueStationIds, 'Brue & Sheppey');

    return `# River Brue & River Sheppey Flood Telemetry — Live Situation Report

> Generated: ${nowIso} | DB Synced: ${dbSyncedAt} | Latest EA Reading: ${latestEaReadingAt} | Scope: ${scope.label} (${windowHeading})

> [!IMPORTANT]
> **Non-Reliance & Epistemic Humility Notice ([RULE-HUM-01]):**
> Highway passability, gauge alerts, and stage summaries are inferred or displayed directly from third-party Environment Agency telemetry (OGL v3.0). Met Office 1 km rain radar under CC BY-SA 4.0 is served separately on \`/rainfall.html\` and \`/api/rainfall\` and is excluded from this briefing. These metrics DO NOT constitute flood forecasts, official flood warnings, or visual on-the-ground confirmation; under UK law (*Hedley Byrne*), no duty of care is assumed. Local surface water ponding, road debris, police closures, or council gate actions may exist independently of sensor readings. Never drive through floodwater.

## What Changed (${windowHeading})
${whatChangedBody}

## Catchment Overview
- **Catchment Scope:** East Somerset Rivers (River Brue, River Sheppey & North Drain, \`112WAFTESR\`) — isolated non-tidal fluvial & drain monitoring (Somerset Levels polder/tidal telemetry excluded)
- **Road Network Status:** ${roadNetwork.summary_badge ? roadNetwork.summary_badge.label : 'Active'} (EA Flood Warning driven; road crown surveys pending)
- **Active Canonical Event Sessions:** ${activeEvents.filter(e => itemMatchesScope(e, scope)).length > 0 ? activeEvents.filter(e => itemMatchesScope(e, scope)).map(e => `${e.asset_id} (${e.to_state})`).join(', ') : 'None (All systems within nominal boundaries)'}

## Highway Corridor Passability (${roadNetwork.corridors_list?.length || 2} Monitored Corridors)
| Corridor | Status | Current Stage | Crown Elev | Clearance | Trend | Monitoring Station |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
${roadRows}

## River Brue, River Sheppey & North Drain Gauges (11 EA Stations)
| Station | Reach | Status | Current Stage | EA Alert / Threshold |
| :--- | :--- | :--- | :--- | :--- |
${brueGaugeRows}

## Data Attribution & Soil Context (OGL v3.0)
- *EA Telemetry Attribution:* Contains Environment Agency data © Crown copyright and database right 2026 (OGL v3.0) under [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/).
- *Regional Context Note:* 30-Day Weighted Rainfall (\`API_30\`) applies only to the 4 Somerset Levels \`Basin_4z\` rainfall zones and is omitted on the River Brue & River Sheppey briefing.

## Official Authorities & Emergency Information
- Travel Somerset Road Closures & Live Traffic: https://www.travelsomerset.co.uk
- UK Environment Agency Flood Warnings: https://check-for-flooding.service.gov.uk
- Environment Agency Floodline: 0345 988 1188 (24-hour service)
- Somerset Council Emergency Planning: https://www.somerset.gov.uk
- Platform Documentation: https://floodtelemetry.uk/llms.txt
- Full Machine Reference: https://floodtelemetry.uk/llms-full.txt
`;
  }

  const axeStationIds = ['52205', '52229', '51130'];
  if (scope.catchmentId === 'axe_cheddar') {
    const axeGaugeRows = buildFluvialGaugeRows(axeStationIds, 'Axe & Cheddar');

    return `# Somerset River Axe & Cheddar Yeo Flood Telemetry — Live Situation Report

> Generated: ${nowIso} | DB Synced: ${dbSyncedAt} | Latest EA Reading: ${latestEaReadingAt} | Scope: ${scope.label} (${windowHeading})

> [!IMPORTANT]
> **Non-Reliance & Epistemic Humility Notice ([RULE-HUM-01]):**
> Gauge alerts and stage summaries are inferred or displayed directly from third-party Environment Agency telemetry (OGL v3.0). Met Office 1 km rain radar under CC BY-SA 4.0 is served separately on \`/rainfall.html\` and \`/api/rainfall\` and is excluded from this briefing. These metrics DO NOT constitute flood forecasts, official flood warnings, or visual on-the-ground confirmation; under UK law (*Hedley Byrne*), no duty of care is assumed. Mid/lower River Axe (Wedmore, Mark, Clewer, Panborough, Bleadon) has no live 15-min EA Flood Monitoring gauges (EA Hydrology batch archive only, ~12 days delayed / \`Unchecked\`). EA Flood Alert area \`112WAFTNSA\` also covers excluded Congresbury Yeo & River Banwell. Never drive through floodwater.

## What Changed (${windowHeading})
${whatChangedBody}

## Catchment Overview
- **Catchment Scope:** Somerset River Axe & Cheddar Yeo (\`112WAFTNSA\` partial coverage + coastal \`112FWTBRE03\` / \`112FWTUPH01\` / \`112FWTUPH02\`) — isolated from Somerset Levels polder/tidal telemetry and River Brue/Sheppey (Congresbury Yeo, River Banwell & East Devon Axe excluded)
- **Road Network Status:** ${roadNetwork.summary_badge ? roadNetwork.summary_badge.label : 'No stage-monitored road corridors'} (no surveyed road crowns; check Travel Somerset for road closures)
- **Active Canonical Event Sessions:** ${activeEvents.filter(e => itemMatchesScope(e, scope)).length > 0 ? activeEvents.filter(e => itemMatchesScope(e, scope)).map(e => `${e.asset_id} (${e.to_state})`).join(', ') : 'None (All systems within nominal boundaries)'}

## Somerset River Axe & Cheddar Yeo Gauges (3 EA Stations)
| Station | Reach | Status | Current Stage | EA Alert / Threshold |
| :--- | :--- | :--- | :--- | :--- |
${axeGaugeRows}

## Data Attribution & Coverage Notice (OGL v3.0)
- *EA Telemetry Attribution:* Contains Environment Agency data © Crown copyright and database right 2026 (OGL v3.0) under [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/).
- *Coverage & Regional Note:* Mid/lower River Axe has no live 15-min EA gauges; \`112WAFTNSA\` also bundles excluded Congresbury Yeo & River Banwell. 30-Day Weighted Rainfall (\`API_30\`) applies only to the 4 Somerset Levels \`Basin_4z\` zones and is omitted here.

## Official Authorities & Emergency Information
- Travel Somerset Road Closures & Live Traffic: https://www.travelsomerset.co.uk
- UK Environment Agency Flood Warnings: https://check-for-flooding.service.gov.uk
- Environment Agency Floodline: 0345 988 1188 (24-hour service)
- Somerset Council Emergency Planning: https://www.somerset.gov.uk
- Platform Documentation: https://floodtelemetry.uk/llms.txt
- Full Machine Reference: https://floodtelemetry.uk/llms-full.txt
`;
  }

  return `# Somerset Levels & Moors Flood Telemetry — Live Situation Report

> Generated: ${nowIso} | DB Synced: ${dbSyncedAt} | Latest EA Reading: ${latestEaReadingAt} | Scope: ${scope.label} (${windowHeading})

> [!IMPORTANT]
> **Non-Reliance & Epistemic Humility Notice ([RULE-HUM-01]):**
> Highway passability, infrastructure operational statuses, 6h/1h linear rate trajectory runways (linear rate estimate, not a flood forecast), Catchment Wetness 4-year headwater baseflow percentiles (ambient context only — not a flood forecast or official flood warning), API_30 30-Day Weighted Rainfall (prior observed rainfall index only — does not measure soil moisture or evaporation; not a flood forecast or warning), and stage-inferred operational triggers are mathematical inferences or past-observation indices from third-party telemetry (Environment Agency OGL v3.0, UKCEH COSMOS-UK OGL v3.0). Met Office 1 km rain radar under CC BY-SA 4.0 is served separately on \`/rainfall.html\` and \`/api/rainfall\` and is excluded from this briefing. These metrics DO NOT constitute flood forecasts, official flood warnings, or visual on-the-ground confirmation; under UK law (*Hedley Byrne*), no duty of care is assumed. Local surface water ponding, road debris, police closures, or council gate actions may exist independently of sensor readings. Never drive through floodwater.

## What Changed (${windowHeading})
${whatChangedBody}

## Catchment Overview
- **Seasonal Penning Regime:** ${regime.label}
- **Road Network Status:** ${roadNetwork.summary_badge ? roadNetwork.summary_badge.label : 'Active'}
- **Tidal Lock Status:** **${dunballStatus}** (${isTideLocked ? 'Sea flap doors closed against Bristol Channel high tide' : 'Gravity outfall actively discharging into Parrett Estuary'})
- **Active Canonical Event Sessions:** ${activeEvents.length > 0 ? activeEvents.map(e => `${e.asset_id} (${e.to_state})`).join(', ') : 'None (All systems within nominal boundaries)'}

## Highway Corridor Passability (${roadNetwork.corridors_list?.length || 10} Monitored Corridors)
| Corridor | Status | Current Stage | Crown Elev | Clearance | Trend | Monitoring Station |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
${roadRows}

## Spillway Weirs & Relief Channels
| Spillway Asset | Status | Current Stage | Crest Elevation | Clearance | Primary Pathway |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Hookbridge Spillway | **${hookbridgeStatus}** | ${fmtMaod(hookbridgeStage)} | ${fmtMaod(hookbridgeCrest)} | ${formatClearance(hookbridgeCrest, hookbridgeStage)} | River Tone → Curry Moor Polder Basin |
| Athelney Spillway & Cuts Rd | **${athelneyStatus}** | ${fmtMaod(curryMoorStage)} | ${fmtMaod(athelneyCrest)} | ${formatClearance(athelneyCrest, curryMoorStage)} | Curry Moor → Cuts Road Carriageway |
| Baltmoor Wall Spillway | **${baltmoorStatus}** | ${fmtMaod(baltmoorStage)} | ${fmtMaod(baltmoorCrest)} | ${formatClearance(baltmoorCrest, baltmoorStage)} | River Parrett → Northmoor Polder Basin |
| Beer Wall Spillway | **${beerwallStatus}** | ${fmtMaod(beerwallStage)} | ${fmtMaod(beerwallCrest)} | ${formatClearance(beerwallCrest, beerwallStage)} | Sowy Relief Channel → King's Sedgemoor Drain |
| Monk's Leaze Clyse Sluice | **${monksStatus}** | Up: ${fmtMaod(monksUpStage)} / Down: ${fmtMaod(monksDownStage)} | Diversion Trigger: ${fmtMaod(HYDRO_THRESHOLDS.MONKS_LEAZE.TRIGGER_MAOD)} | Δh: ${fmtDeltaM(monksUpStage, monksDownStage)} | Parrett Relief Diversion into Sowy Channel |

## Lowland Storage Polder Basins
| Polder Basin | Operational State | Water Stage | Basin Floor | Critical Level | Operational Trigger Context |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Curry Moor Basin (52127) | **${curryMoorStatus}** | ${fmtMaod(curryMoorStage)} | ${fmtMaod(cmDef?.floor_elevation_mAOD)} | ${fmtMaod(cmDef?.critical_mAOD)} | Inferred from moor water stage relative to the EA Somerset Levels Trigger Point Plan. |
| Northmoor Basin (52159) | **${northMoorStatus}** | ${fmtMaod(northMoorStage)} | ${fmtMaod(nmDef?.floor_elevation_mAOD)} | ${fmtMaod(nmDef?.critical_mAOD)} | Inferred from moor water stage relative to the EA Somerset Levels Trigger Point Plan. |

## Estuarine Sea Outfall (Dunball Clyse)
- **Tidal Gate State:** **${dunballStatus}**
- **Parrett Estuary Stage (52163):** ${fmtMaod(seaStage)}
- **Inland King's Sedgemoor Drain Stage (E9094):** ${fmtMaod(dunballInlandStage)}
- **Hydrostatic Differential Head:** ${fmtDeltaM(dunballInlandStage, seaStage)} (${isTideLocked ? 'Sea stage higher than drain; gravity flapper closed to prevent estuarine backflow' : 'Inland stage higher than sea; gravity discharge active'})

## Soil Moisture & Regional Chalk Borehole Context (OGL v3.0)
${wetnessSummaryLine}
- **30-Day Weighted Rainfall (API_30, k=0.90, Basin_4z):** ${satSummaryText} *(Prior observed rainfall index only — ignores soil moisture & evaporation; not a flood forecast or warning)*
- *UKCEH COSMOS-UK Attribution & Caveat:* Contains UKCEH COSMOS-UK data © UK Centre for Ecology and Hydrology (supported by NERC NE/R016429/1 (UK-SCAPE), OGL v3.0). Last 10 days unchecked / subject to routine UKCEH weekly quality control checks (TADHM Tadham Moor excluded: inactive).
- *EA Boreholes & Telemetry Attribution:* Contains Environment Agency data © Crown copyright and database right 2026 (OGL v3.0) under [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/).
${cosmosSummaryLines}
${boreholeSummaryLines}

## Met Office Weather Warnings & 48h Forecast (DataHub Terms)
${moWarningLines}
${moForecastLine}
- *Attribution & Boundary:* Powered by Met Office data (Met Office Weather DataHub Terms — segregated from OGL v3.0 EA telemetry and CC BY-SA 4.0 radar). Weather guidance only; not river level predictions or official Environment Agency flood warnings.

## Official Authorities & Emergency Information
- Travel Somerset Road Closures & Live Traffic: https://www.travelsomerset.co.uk
- UK Environment Agency Flood Warnings: https://check-for-flooding.service.gov.uk
- Environment Agency Floodline: 0345 988 1188 (24-hour service)
- Somerset Council Emergency Planning: https://www.somerset.gov.uk
- Platform Documentation: https://floodtelemetry.uk/llms.txt
- Full Machine Reference: https://floodtelemetry.uk/llms-full.txt
`;
}
