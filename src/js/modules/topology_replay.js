/**
 * Pure Multi-Day Storm & Event Replay Engine for Topology Map (Issue #114)
 *
 * Builds point-in-time `TopologySnapshot` payloads from `/api/history` and `/api/events`
 * without ever mutating or falling back to calm `STATION_REGISTRY[id].fallback_stage_mAOD`
 * baselines or interpolating missing readings ([RULE-HUM-01], [RULE-SSOT-01], Gate 3 AMEND-H1..H3).
 */

import {
  ASSET_DEFINITIONS,
  STATION_REGISTRY,
  TOPOLOGY_NETWORK_CONFIG,
  evaluateTopologyNetwork
} from '../hydro_engine.js';

export const REPLAY_TOLERANCE_MS = 30 * 60 * 1000;
export const RADAR_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const REPLAY_SPARKLINE_WINDOW_MS = 24 * 60 * 60 * 1000;

export const REPLAY_RADAR_PROVENANCE = Object.freeze({
  licence: 'CC BY-SA 4.0',
  attribution: 'Met Office 1 km radar archive (7-day rolling buffer, CC BY-SA 4.0)'
});

const ASSET_PLAIN_NAMES = Object.freeze({
  hookbridge: 'Hookbridge Spillway',
  curry_moor: 'Curry Moor Basin',
  cuts_road: 'Cuts Road (East Lyng – Athelney)',
  athelney_spillway: 'Athelney Spillway',
  baltmoor_wall: 'Baltmoor Wall',
  northmoor: 'Northmoor & Saltmoor',
  beer_wall: 'Beer Wall Culverts',
  beer_wall_a372: 'A372 Beer Wall Causeway',
  monks_leaze_clyse: "Monk's Leaze Clyse",
  allermoor_spillway: 'Allermoor Spillway',
  dunball_outfall: 'Dunball Sea Outfall',
  muchelney_access: 'Muchelney Spine Road',
  a361_burrowbridge: 'A361 East Lyng – Burrowbridge',
  new_road_curry: 'New Road (North Curry)',
  bicknells_bridge_access: "Bicknell's Bridge Road",
  moorland_new_cut_road: 'Moorland / Fordgate Road',
  stan_moor_road: 'Stan Moor Road',
  stanmoor: 'Stanmoor Basin',
  wet_moor: 'Wet Moor',
  west_sedgemoor: 'West Sedgemoor',
  westonzoyland: 'Westonzoyland'
});

const STATE_PLAIN_LABELS = Object.freeze({
  OVERTOPPING: 'Overtopping',
  OVERSPILLING: 'Overtopping',
  NEAR_CREST: 'Near crest',
  IMPASSABLE: 'Flooded / impassable',
  ENCROACHING: 'Water on verge',
  PASSABLE: 'Passable',
  DIVERTING: 'Diverting to Sowy',
  THROTTLED: 'Diversion throttled',
  REVERSE_LOCK: 'Reverse lock',
  CLOSED: 'Closed / penning',
  MOBILE_ORDERED: 'Mobile pumps ordered',
  MOBILE_ACTIVE: 'Mobile pumps active',
  DUTY_PUMPING: 'Duty pumping',
  CRITICAL: 'Critical storage',
  TIDE_LOCKED: 'Closed by tide',
  SLACK_RESTRICTED: 'Closed by tide',
  DISCHARGING: 'Discharging',
  ALERT: 'Above alert',
  SECURE: 'Normal',
  NORMAL: 'Normal'
});

const ZONE3_STATES = new Set(['OVERTOPPING', 'OVERSPILLING', 'IMPASSABLE', 'CRITICAL', 'MOBILE_ACTIVE', 'REVERSE_LOCK']);
const ZONE2_STATES = new Set(['NEAR_CREST', 'ENCROACHING', 'MOBILE_ORDERED', 'THROTTLED', 'ALERT', 'TIDE_LOCKED', 'SLACK_RESTRICTED']);

export const REPLAY_CORRELATED_CAMERAS = Object.freeze([
  Object.freeze({
    stationId: '52118',
    label: 'Hookbridge Spillway',
    cameraIds: Object.freeze(['hookbridge_crest', 'stanmoor_ps'])
  }),
  Object.freeze({
    stationId: '52233',
    label: "Monk's Leaze & Allermoor",
    cameraIds: Object.freeze(['monks_leaze_clyse', 'allermoor_spillway', 'oath_lock_sluice'])
  }),
  Object.freeze({
    stationId: '52157',
    label: 'Beer Wall & Beazeley',
    cameraIds: Object.freeze(['beer_wall', 'beer_wall_sluice_gb', 'beazeley_spillway'])
  }),
  Object.freeze({
    stationId: '52163',
    label: 'Dunball Sea Outfall',
    cameraIds: Object.freeze(['dunball_northern_flap', 'dunball_southern_flap', 'dunball_ksd_approach', 'dunball_pump_pipework'])
  }),
  Object.freeze({
    stationId: '52120',
    label: 'Huish Episcopi & Midelney',
    cameraIds: Object.freeze(['huish_episcopi_ps', 'midelney_ps'])
  })
]);

/**
 * Formats an ISO timestamp cleanly in UTC (e.g. `24 Nov 03:30 UTC`).
 *
 * @param {string|number|null|undefined} ts
 * @returns {string}
 */
export function formatReplayUtcTimestamp(ts) {
  if (ts === null || ts === undefined || ts === '') return 'Unknown time';
  const d = typeof ts === 'number' ? new Date(ts) : new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  const day = String(d.getUTCDate()).padStart(2, '0');
  const mon = d.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' });
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${day} ${mon} ${hh}:${mm} UTC`;
}

/**
 * Parses a reading timestamp into finite UTC ms or NaN.
 */
function parseReadingMs(reading) {
  if (!reading || typeof reading !== 'object') return NaN;
  const raw = reading.dateTime || reading.date || reading.timestamp || '';
  if (!raw) return NaN;
  if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(raw)) {
    return Date.parse(raw.replace(' ', 'T') + 'Z');
  }
  return Date.parse(raw);
}

export function resolveReplayBucketMs(resolution) {
  const key = typeof resolution === 'string' ? resolution.trim().toLowerCase() : '';
  if (key === '1h') return 60 * 60 * 1000;
  if (key === '3h') return 3 * 60 * 60 * 1000;
  if (key === '6h') return 6 * 60 * 60 * 1000;
  if (key === '24h' || key === '1d') return 24 * 60 * 60 * 1000;
  return 0;
}

/**
 * Collects a sorted ascending timeline of unique ISO timestamps across `/api/history` measures.
 * For downsampled multi-week history (`1h` / `3h` / `6h` / `24h`), snaps to uniform bucket
 * slots so 27 stations' distinct min/max minute offsets do not cause jagged timeline steps
 * or false `NO_DATA` grey flashes.
 *
 * @param {Record<string, Array<object>>} historyMeasures
 * @param {object} [options]
 * @param {string|null} [options.fromIso]
 * @param {string|null} [options.toIso]
 * @param {string|null} [options.resolution]
 * @returns {string[]}
 */
export function buildReplayTimeline(historyMeasures = {}, options = {}) {
  if (!historyMeasures || typeof historyMeasures !== 'object') return [];
  const fromMs = options.fromIso ? Date.parse(options.fromIso) : -Infinity;
  const toMs = options.toIso ? Date.parse(options.toIso) : Infinity;
  const bucketMs = resolveReplayBucketMs(options.resolution);

  const uniqueMs = new Set();
  for (const series of Object.values(historyMeasures)) {
    if (!Array.isArray(series)) continue;
    for (const pt of series) {
      const ms = parseReadingMs(pt);
      if (!Number.isFinite(ms)) continue;
      if (Number.isFinite(fromMs) && ms < fromMs) continue;
      if (Number.isFinite(toMs) && ms > toMs) continue;
      const slotMs = bucketMs >= 60 * 60 * 1000 ? Math.floor(ms / bucketMs) * bucketMs : ms;
      uniqueMs.add(slotMs);
    }
  }

  return Array.from(uniqueMs)
    .sort((a, b) => a - b)
    .map((ms) => new Date(ms).toISOString());
}

/**
 * Finds the exact nearest reading within `±toleranceMs` (default 30 min).
 * Strictly returns `null` if no reading lies within tolerance OR if the nearest reading
 * itself is `null` / non-finite — never interpolates fake readings ([RULE-HUM-01]).
 *
 * @param {Array<object>} readings
 * @param {number} targetMs
 * @param {number} [toleranceMs=REPLAY_TOLERANCE_MS]
 * @returns {{ dateTime: string, value: number, ms: number }|null}
 */
export function findNearestReadingWithinTolerance(readings, targetMs, toleranceMs = REPLAY_TOLERANCE_MS) {
  if (!Array.isArray(readings) || readings.length === 0 || !Number.isFinite(targetMs)) {
    return null;
  }

  let bestItem = null;
  let bestDiff = Infinity;
  let bestMs = NaN;

  for (const item of readings) {
    const ms = parseReadingMs(item);
    if (!Number.isFinite(ms)) continue;
    const diff = Math.abs(ms - targetMs);
    if (diff > toleranceMs) continue;
    // Prefer closer timestamp; on exact tie prefer the reading at or before targetMs
    if (diff < bestDiff || (diff === bestDiff && ms <= targetMs && bestMs > targetMs)) {
      bestDiff = diff;
      bestItem = item;
      bestMs = ms;
    }
  }

  if (!bestItem) return null;
  if (bestItem.value === null || typeof bestItem.value !== 'number' || !Number.isFinite(bestItem.value)) {
    return null;
  }

  return {
    dateTime: new Date(bestMs).toISOString(),
    value: bestItem.value,
    ms: bestMs
  };
}

/**
 * Builds point-in-time `measures` (for `evaluateTopologyNetwork` replay evaluation) and
 * time-bounded `sparklineMeasures` (up to `targetIso`, preserving `null` gaps, zero future leak).
 *
 * @param {Record<string, Array<object>>} historyMeasures
 * @param {string} targetIso
 * @param {object} [options]
 * @param {number} [options.toleranceMs=REPLAY_TOLERANCE_MS]
 * @param {number} [options.sparklineWindowMs=REPLAY_SPARKLINE_WINDOW_MS]
 * @returns {{
 *   pointInTimeMeasures: Record<string, Array<object>>,
 *   sparklineMeasures: Record<string, Array<object>>,
 *   recordedMeasureCount: number,
 *   totalMeasureCount: number
 * }}
 */
export function buildPointInTimeMeasures(historyMeasures = {}, targetIso, options = {}) {
  const toleranceMs = Number.isFinite(options.toleranceMs) ? options.toleranceMs : REPLAY_TOLERANCE_MS;
  const sparklineWindowMs = Number.isFinite(options.sparklineWindowMs) ? options.sparklineWindowMs : REPLAY_SPARKLINE_WINDOW_MS;
  const targetMs = Date.parse(targetIso || '');
  const pointInTimeMeasures = {};
  const sparklineMeasures = {};
  let recordedMeasureCount = 0;
  let totalMeasureCount = 0;

  if (!historyMeasures || typeof historyMeasures !== 'object' || !Number.isFinite(targetMs)) {
    return { pointInTimeMeasures, sparklineMeasures, recordedMeasureCount, totalMeasureCount };
  }

  const sparklineFromMs = targetMs - sparklineWindowMs;

  for (const [measureId, rawSeries] of Object.entries(historyMeasures)) {
    totalMeasureCount += 1;
    if (!Array.isArray(rawSeries) || rawSeries.length === 0) {
      pointInTimeMeasures[measureId] = [];
      sparklineMeasures[measureId] = [];
      continue;
    }

    const nearest = findNearestReadingWithinTolerance(rawSeries, targetMs, toleranceMs);

    // Sort readings up to targetMs newest-first (preserve null gaps)
    const pastEntries = [];
    for (const r of rawSeries) {
      const ms = parseReadingMs(r);
      if (!Number.isFinite(ms)) continue;
      if (ms > targetMs) continue;
      const val = (r.value === null || (typeof r.value === 'number' && Number.isFinite(r.value)))
        ? r.value
        : null;
      pastEntries.push({ ms, dateTime: new Date(ms).toISOString(), value: val });
    }
    pastEntries.sort((a, b) => b.ms - a.ms);

    if (nearest) {
      recordedMeasureCount += 1;
      const historyTail = pastEntries
        .filter((e) => e.ms < nearest.ms && e.ms >= sparklineFromMs)
        .slice(0, 95)
        .map((e) => ({ dateTime: e.dateTime, value: e.value }));
      pointInTimeMeasures[measureId] = [
        { dateTime: nearest.dateTime, value: nearest.value },
        ...historyTail
      ];
    } else {
      pointInTimeMeasures[measureId] = [];
    }

    const boundedSparkline = pastEntries
      .filter((e) => e.ms >= sparklineFromMs)
      .map((e) => ({ dateTime: e.dateTime, value: e.value }));
    if (nearest && nearest.ms > targetMs) {
      boundedSparkline.unshift({ dateTime: nearest.dateTime, value: nearest.value });
    }
    sparklineMeasures[measureId] = boundedSparkline;
  }

  return {
    pointInTimeMeasures,
    sparklineMeasures,
    recordedMeasureCount,
    totalMeasureCount
  };
}

/**
 * Formats an event into a plain-English label with zero raw `asset_id` slugs (AMEND-U3).
 *
 * @param {object} event
 * @returns {string}
 */
export function formatReplayEventJumpLabel(event) {
  if (!event || typeof event !== 'object') return 'Recorded event';
  const rawAsset = String(event.asset_id || '').trim();
  const assetName = ASSET_PLAIN_NAMES[rawAsset]
    || ASSET_DEFINITIONS?.[rawAsset]?.name
    || (rawAsset
      ? rawAsset.replace(/_/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase())
      : 'Monitored structure');
  const rawState = String(event.to_state || '').trim().toUpperCase();
  const stateLabel = STATE_PLAIN_LABELS[rawState] || 'State change';
  const tsIso = event.peak_time || event.start_time || '';
  const timeLabel = tsIso ? formatReplayUtcTimestamp(tsIso) : '';
  const icon = ZONE3_STATES.has(rawState) ? '🔴' : (ZONE2_STATES.has(rawState) ? '🟡' : '🔵');
  return timeLabel
    ? `${icon} ${assetName} — ${stateLabel} (${timeLabel})`
    : `${icon} ${assetName} — ${stateLabel}`;
}

/**
 * Builds Zone-coded event markers and jump targets aligned to `timelineIsos`.
 *
 * @param {Array<object>} events
 * @param {string[]} timelineIsos
 * @returns {Array<{
 *   id: string|number|null,
 *   timestampIso: string,
 *   timelineIndex: number,
 *   pct: number,
 *   zone: 'zone1'|'zone2'|'zone3',
 *   label: string,
 *   assetId: string,
 *   toState: string
 * }>}
 */
export function buildReplayEventMarkers(events = [], timelineIsos = []) {
  if (!Array.isArray(events) || !Array.isArray(timelineIsos) || timelineIsos.length === 0) {
    return [];
  }

  const timelineMs = timelineIsos.map((iso) => Date.parse(iso)).filter(Number.isFinite);
  if (timelineMs.length === 0) return [];
  const minMs = timelineMs[0];
  const maxMs = timelineMs[timelineMs.length - 1];
  const spanMs = maxMs - minMs;

  const markers = [];
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    const rawState = String(ev.to_state || '').toUpperCase();
    // Skip calm/return-to-normal transitions in Jump to Event markers
    if (['SECURE', 'NORMAL', 'PASSABLE', 'CLOSED', 'STANDBY', 'DISCHARGING'].includes(rawState)) continue;

    const anchorIso = ev.peak_time || ev.start_time;
    const anchorMs = anchorIso ? Date.parse(anchorIso) : NaN;
    if (!Number.isFinite(anchorMs)) continue;
    if (anchorMs < minMs - REPLAY_TOLERANCE_MS || anchorMs > maxMs + REPLAY_TOLERANCE_MS) continue;

    let bestIdx = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < timelineMs.length; i++) {
      const diff = Math.abs(timelineMs[i] - anchorMs);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }

    const pct = spanMs > 0
      ? Math.max(0, Math.min(100, ((timelineMs[bestIdx] - minMs) / spanMs) * 100))
      : 50;
    const zone = ZONE3_STATES.has(rawState)
      ? 'zone3'
      : (ZONE2_STATES.has(rawState) ? 'zone2' : 'zone1');

    markers.push({
      id: ev.id ?? null,
      timestampIso: timelineIsos[bestIdx],
      timelineIndex: bestIdx,
      pct: Number(pct.toFixed(1)),
      zone,
      label: formatReplayEventJumpLabel(ev),
      assetId: String(ev.asset_id || ''),
      toState: rawState
    });
  }

  markers.sort((a, b) => a.timelineIndex - b.timelineIndex);
  return markers;
}

/**
 * Checks whether 7d (168h) archived Met Office radar coverage overlaps the scrubbed timestamp `targetIso`
 * (Gate 3 AMEND-C3).
 *
 * @param {string|null|undefined} targetIso
 * @param {number} [nowMs=Date.now()]
 * @param {object|null} [radarPayload=null]
 * @returns {{ available: boolean, label: string, attribution: string }}
 */
export function isRadarAvailableAtTimestamp(targetIso, nowMs = Date.now(), radarPayload = null) {
  const targetMs = targetIso ? Date.parse(targetIso) : NaN;
  if (!Number.isFinite(targetMs) || !Number.isFinite(nowMs)) {
    return {
      available: false,
      label: 'Radar archive unavailable',
      attribution: REPLAY_RADAR_PROVENANCE.attribution
    };
  }

  const ageMs = nowMs - targetMs;
  const withinRetention = ageMs >= -15 * 60 * 1000 && ageMs <= RADAR_RETENTION_MS;
  if (!withinRetention) {
    return {
      available: false,
      label: '7d Radar outside window (>7d)',
      attribution: REPLAY_RADAR_PROVENANCE.attribution
    };
  }

  const frames = radarPayload?.radar?.replay_frames;
  if (Array.isArray(frames) && frames.length > 0) {
    const hasNearbyFrame = frames.some((fr) => {
      const fMs = Date.parse(fr?.observed_at || '');
      return Number.isFinite(fMs) && Math.abs(fMs - targetMs) <= 3 * 60 * 60 * 1000;
    });
    if (!hasNearbyFrame) {
      return {
        available: false,
        label: 'No radar frame at timestamp',
        attribution: REPLAY_RADAR_PROVENANCE.attribution
      };
    }
  }

  return {
    available: true,
    label: '🌧️ 7d Radar available',
    attribution: REPLAY_RADAR_PROVENANCE.attribution
  };
}

/**
 * Builds stage readouts for the Camera Time-Machine side card from a replay `topologyData` snapshot
 * (strictly omitting `NO_DATA` / null gauges rather than inventing values).
 *
 * @param {object|null} topologyData
 * @param {string|null} stationId
 * @param {string} targetIso
 * @returns {Array<object>}
 */
export function buildReplayStageReadingsForCamera(topologyData, stationId, targetIso) {
  const nodes = Array.isArray(topologyData?.nodes) ? topologyData.nodes : [];
  if (nodes.length === 0) return [];

  const targetNode = nodes.find((n) => n.id === stationId);
  const related = [];
  if (targetNode) related.push(targetNode);

  // Add paired partner node when applicable (e.g. 52163 <-> E9094, 52118 <-> 52127, 52233 <-> 52234)
  const PAIR_MAP = {
    '52118': '52127',
    '52127': '52118',
    '52158': '52159',
    '52159': '52158',
    '52233': '52234',
    '52234': '52233',
    '52163': 'E9094',
    'E9094': '52163',
    '52120': '52153',
    '52153': '52120'
  };
  const partnerId = PAIR_MAP[stationId];
  if (partnerId) {
    const partner = nodes.find((n) => n.id === partnerId);
    if (partner) related.push(partner);
  }

  return related.map((n) => ({
    station_id: n.id,
    label: `${n.name} (${n.id})`,
    stage_mAOD: typeof n.stage_mAOD === 'number' ? n.stage_mAOD : null,
    stage_local: typeof n.stage_local === 'number' ? n.stage_local : null,
    unit: n.unit || STATION_REGISTRY[n.id]?.stage_unit || 'mAOD',
    timestamp: targetIso
  }));
}

/**
 * Builds a complete `TopologySnapshot` for replay timestamp `targetIso`, ready to feed into
 * `renderTopologyState(snapshot)`. Zero live fallback values or `statusData` leakage (`AMEND-H1`, `AMEND-H2`).
 *
 * @param {object} params
 * @param {object|null} params.historyData `/api/history` payload
 * @param {Array<object>} [params.eventsData=[]]
 * @param {string} params.targetIso
 * @param {object} [params.networkConfig=TOPOLOGY_NETWORK_CONFIG]
 * @param {number} [params.nowMs=Date.now()]
 * @param {object|null} [params.radarPayload=null]
 * @returns {object}
 */
export function buildReplaySnapshot({
  historyData,
  eventsData = [],
  targetIso,
  networkConfig = TOPOLOGY_NETWORK_CONFIG,
  nowMs = Date.now(),
  radarPayload = null,
  toleranceMs = null
} = {}) {
  const targetMs = Date.parse(targetIso || '');
  const safeIso = Number.isFinite(targetMs) ? new Date(targetMs).toISOString() : new Date().toISOString();
  const evalMs = Number.isFinite(targetMs) ? targetMs : Date.now();
  const bucketMs = resolveReplayBucketMs(historyData?.resolution);
  const effectiveToleranceMs = Number.isFinite(toleranceMs)
    ? toleranceMs
    : Math.max(REPLAY_TOLERANCE_MS, bucketMs);

  const {
    pointInTimeMeasures,
    sparklineMeasures,
    recordedMeasureCount,
    totalMeasureCount
  } = buildPointInTimeMeasures(historyData?.measures || {}, safeIso, {
    toleranceMs: effectiveToleranceMs
  });

  const topologyResult = evaluateTopologyNetwork(pointInTimeMeasures, networkConfig, {
    mode: 'replay',
    allowNullStages: true,
    nowMs: evalMs,
    updatedAt: safeIso
  });

  topologyResult.mode = 'replay';
  topologyResult.tidal_intelligence = null;
  topologyResult.sowy_corroboration = null;
  topologyResult.wave_lag = null;
  topologyResult.catchment_saturation = null;

  const filteredEvents = Array.isArray(eventsData)
    ? eventsData.filter((ev) => {
        if (!ev) return false;
        const startMs = Date.parse(ev.start_time || '');
        const endMs = ev.end_time ? Date.parse(ev.end_time) : Infinity;
        return Number.isFinite(startMs) && startMs <= evalMs && evalMs <= endMs;
      })
    : [];

  return {
    mode: 'replay',
    timestampIso: safeIso,
    topologyData: topologyResult,
    statusData: null,
    historyData: {
      ...(historyData && typeof historyData === 'object' ? historyData : { status: 'ok' }),
      to: safeIso,
      until: safeIso,
      measures: sparklineMeasures
    },
    eventsData: filteredEvents,
    rainfallData: null,
    replayMeta: {
      recordedMeasureCount,
      totalMeasureCount,
      radar: isRadarAvailableAtTimestamp(safeIso, nowMs, radarPayload)
    }
  };
}
