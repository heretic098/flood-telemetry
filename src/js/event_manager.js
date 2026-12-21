/**
 * Telemetry Event Manager & Active Session Lifecycle Engine
 * 
 * Manages transactional persistence in `telemetry_events` table (SQLite WAL mode).
 * Coordinates in-memory active session tracking, startup rehydration, and
 * chronological batch replay with bounded sliding windows.
 * 
 * Governing Invariants:
 * - [RULE-ENT-01] Canonical tripartite schema (asset_type -> asset_id -> status)
 * - [RULE-TAX-06] Closed 19-state normalized dictionary
 * - [RULE-CALC-01] Strict ban on volumetric flow / cumec speculation
 * - [RULE-SSOT-01] Single Source of Truth in STATION_REGISTRY & ASSET_DEFINITIONS
 * - [RULE-TEST-02] Hermetic clean-room test execution
 */

import {
  ASSET_DEFINITIONS,
  STATION_REGISTRY,
  evaluateAssetTransition,
  getSeasonalRegime,
  resolveStationCatchmentId,
  sanitizeStageValue
} from './hydro_engine.js';
import {
  appendCausalChangelogStep,
  buildContextSnapshot,
  getEpisodeState,
  hasCausalChangelogTables,
  toUtcIso,
  upsertEpisodeState
} from './causal_episodes.js';

// In-memory active session tracker keyed by asset_id
const activeSessions = new Map();

// In-memory tracker of last processed reading ISO timestamp per asset_id
const lastProcessedTimestamps = new Map();

// In-memory tracker of last evaluated EA warning state per road asset_id
// Ensures EA warning raises/clears re-evaluate roads even between 15m gauge readings
const lastRoadEAWarningStates = new Map();

/**
 * Reads active EA warning states directly from SQLite without circular imports.
 * Returns { [target_area_notation]: 'RED_WARNING' | 'AMBER_ALERT' }.
 */
function readActiveEAWarningStatesMap(db) {
  const map = {};
  if (!db) return map;
  try {
    const rows = db.prepare(`
      SELECT target_area_notation, severity_level
      FROM ea_warning_events
      WHERE status = 'ACTIVE'
    `).all();
    for (const r of rows) {
      if (r.severity_level === 1 || r.severity_level === 2) {
        map[r.target_area_notation] = 'RED_WARNING';
      } else if (r.severity_level === 3 && map[r.target_area_notation] !== 'RED_WARNING') {
        map[r.target_area_notation] = 'AMBER_ALERT';
      }
    }
  } catch {
    // Table may not exist in minimal unit-test fixtures
  }
  return map;
}

// Maximum readings replayed per asset in a single sync batch (8 hours @ 15m)
export const MAX_REPLAY_BATCH_SIZE = 32;

/**
 * Rehydrates in-memory active sessions from the SQLite database on startup.
 * @param {import('better-sqlite3').Database} db
 * @returns {Map<string, object>} The populated activeSessions map
 */
export function rehydrateActiveSessions(db) {
  activeSessions.clear();
  lastProcessedTimestamps.clear();
  lastRoadEAWarningStates.clear();
  try {
    const rows = db.prepare(`
      SELECT * FROM telemetry_events 
      WHERE status = 'ACTIVE'
    `).all();

    for (const row of rows) {
      activeSessions.set(row.asset_id, {
        id: row.id,
        asset_type: row.asset_type,
        asset_id: row.asset_id,
        catchment_id: row.catchment_id ?? ASSET_DEFINITIONS[row.asset_id]?.catchment_id ?? resolveStationCatchmentId(row.asset_id) ?? null,
        from_state: row.from_state,
        to_state: row.to_state,
        severity_tier: row.severity_tier,
        start_time: row.start_time,
        trigger_stage_mAOD: row.trigger_stage_mAOD ?? null,
        peak_stage_mAOD: row.peak_stage_mAOD ?? null,
        trigger_stage_local_m: row.trigger_stage_local_m ?? null,
        peak_stage_local_m: row.peak_stage_local_m ?? null,
        stage_unit: row.stage_unit ?? null,
        is_relative_datum: Boolean(row.is_relative_datum),
        peak_time: row.peak_time || row.start_time,
        trigger_rate_15m_m_per_hr: row.trigger_rate_15m_m_per_hr ?? null,
        trigger_rate_1h_m_per_hr: row.trigger_rate_1h_m_per_hr ?? null,
        trigger_rate_3h_m_per_hr: row.trigger_rate_3h_m_per_hr ?? null,
        max_rate_1h_m_per_hr: row.max_rate_1h_m_per_hr ?? null,
        clearance_m: row.clearance_m,
        camera_id: row.camera_id,
        image_hash: row.image_hash,
        camera_snapshot_id: row.camera_snapshot_id,
        narrative: row.narrative,
        status: 'ACTIVE',
        consecutiveNominalCount: 0,
        firstNominalReading: null
      });

      if (row.start_time) {
        lastProcessedTimestamps.set(row.asset_id, row.start_time);
      }
    }

    console.log(`[Event Manager] Rehydrated ${rows.length} active sessions from telemetry_events.`);
  } catch (err) {
    console.warn('[Event Manager] Could not rehydrate active sessions:', err.message);
  }
  return activeSessions;
}

/**
 * Returns a copy of the active in-memory sessions.
 * @returns {Array<object>}
 */
export function getActiveSessions() {
  return Array.from(activeSessions.values());
}

/**
 * Returns a copy of the last processed timestamps map (for inspection & testing).
 * @returns {Map<string, string>}
 */
export function getLastProcessedTimestamps() {
  return new Map(lastProcessedTimestamps);
}

/**
 * Resets the in-memory active sessions and last-processed timestamps (primarily used in test suites).
 */
export function resetActiveSessions() {
  activeSessions.clear();
  lastProcessedTimestamps.clear();
  lastRoadEAWarningStates.clear();
}

/**
 * Updates camera correlation metadata on an active in-memory session if present.
 * @param {string} assetId
 * @param {{camera_id?: string, image_hash?: string, camera_snapshot_id?: number}} meta
 */
export function updateActiveSessionCameraMeta(assetId, meta = {}) {
  const session = activeSessions.get(assetId);
  if (!session) return;
  if (meta.camera_id !== undefined) session.camera_id = meta.camera_id;
  if (meta.image_hash !== undefined) session.image_hash = meta.image_hash;
  if (meta.camera_snapshot_id !== undefined) session.camera_snapshot_id = meta.camera_snapshot_id;
}

/**
 * Transforms raw measures dictionary into a station-keyed map of stage readings in mAOD.
 * @param {object} measures - Dict of measure_id -> readings array
 * @returns {object} Map of station_id -> Array<{ dateTime, value }> in mAOD
 */
export function buildStationReadingsMap(measures) {
  const map = {};
  if (!measures || typeof measures !== 'object') return map;

  for (const [stationId, reg] of Object.entries(STATION_REGISTRY)) {
    let rawReadings = measures[reg.measure_id];
    if (!rawReadings && Array.isArray(reg.alt_measure_ids)) {
      for (const altId of reg.alt_measure_ids) {
        if (measures[altId]) {
          rawReadings = measures[altId];
          break;
        }
      }
    }

    if (Array.isArray(rawReadings)) {
      const offset = reg.datum_offset_mAOD || 0;
      map[stationId] = rawReadings.map(r => {
        const rawVal = (typeof r === 'object' && r !== null) ? r.value : r;
        const dt = (typeof r === 'object' && r !== null) ? (r.dateTime || r.date) : null;
        const cleanVal = sanitizeStageValue(rawVal);
        return {
          dateTime: dt,
          value: cleanVal !== null ? Number((cleanVal + offset).toFixed(3)) : null
        };
      });
    } else {
      map[stationId] = [];
    }
  }

  return map;
}

/**
 * Processes live telemetry across all canonical assets and updates telemetry_events.
 * Implements chronological batch replay with bounded sliding windows across a single SQLite transaction.
 * 
 * @param {import('better-sqlite3').Database} db
 * @param {object} storedTelemetry - Telemetry object containing .measures
 * @param {object} [options] - Optional overrides (seasonalRegime, timestamp, camera metadata)
 * @returns {Array<object>} Array of asset evaluation decisions
 */
export function processTelemetryEvents(db, storedTelemetry, options = {}) {
  const measures = storedTelemetry?.measures || storedTelemetry || {};
  const readingsMap = buildStationReadingsMap(measures);

  const regime = options.seasonalRegime || getSeasonalRegime(
    options.timestamp ? new Date(options.timestamp) : new Date()
  );

  const decisions = [];

  const hasChangelog = hasCausalChangelogTables(db);
  const insertStmt = db.prepare(`
    INSERT INTO telemetry_events (
      asset_type, asset_id, catchment_id, from_state, to_state, severity_tier,
      start_time, end_time, duration_seconds, trigger_stage_mAOD,
      peak_stage_mAOD, trigger_stage_local_m, peak_stage_local_m,
      stage_unit, is_relative_datum,
      peak_time, trigger_rate_15m_m_per_hr,
      trigger_rate_1h_m_per_hr, trigger_rate_3h_m_per_hr,
      max_rate_1h_m_per_hr, clearance_m, camera_id, image_hash,
      camera_snapshot_id, narrative, status
    ) VALUES (
      ?, ?, ?, ?, ?, ?,
      ?, NULL, NULL, ?,
      ?, ?, ?,
      ?, ?,
      ?, ?,
      ?, ?,
      ?, ?, ?, ?,
      ?, ?, 'ACTIVE'
    )
  `);

  const updateStmt = db.prepare(`
    UPDATE telemetry_events
    SET to_state = ?, severity_tier = ?, peak_stage_mAOD = ?, peak_stage_local_m = ?, peak_time = ?, max_rate_1h_m_per_hr = ?, clearance_m = ?, narrative = ?
    WHERE id = ?
  `);

  const closeStmt = db.prepare(`
    UPDATE telemetry_events
    SET severity_tier = ?, peak_stage_mAOD = ?, peak_stage_local_m = ?, peak_time = ?, max_rate_1h_m_per_hr = ?, end_time = ?, duration_seconds = ?, status = 'CLOSED', narrative = ?
    WHERE id = ?
  `);

  const defaultTimestamp = options.timestamp || new Date().toISOString();
  const maxFutureMs = Date.now() + 15 * 60 * 1000;
  const activeEAWarningStates = options.eaWarnings || readActiveEAWarningStatesMap(db);

  const tx = db.transaction(() => {
    for (const assetDef of Object.values(ASSET_DEFINITIONS)) {
      const activeSession = activeSessions.get(assetDef.asset_id) || null;

      // Determine primary and secondary station IDs
      let primaryStationId;
      let secondaryStationId = null;

      if (assetDef.asset_type === 'tidal_gate') {
        primaryStationId = assetDef.sea_station;
        secondaryStationId = assetDef.inland_station;
      } else if (assetDef.asset_type === 'sluice') {
        primaryStationId = assetDef.upstream_station;
        secondaryStationId = assetDef.downstream_station;
      } else {
        primaryStationId = assetDef.primary_station || assetDef.station_id;
        secondaryStationId = assetDef.secondary_station || null;
      }

      const allPrimary = readingsMap[primaryStationId] || [];
      const allSecondary = secondaryStationId ? (readingsMap[secondaryStationId] || []) : [];

      // Timestamp sanitization & filtering: reject invalid dates and clock-skew > 15m in future
      const validPrimary = allPrimary.map(r => {
        if (!r) return null;
        const dt = r.dateTime || defaultTimestamp;
        const ms = new Date(dt).getTime();
        if (isNaN(ms) || ms > maxFutureMs) return null;
        return { ...r, dateTime: dt };
      }).filter(Boolean);

      if (validPrimary.length === 0) {
        continue;
      }

      // Sort descending (newest first)
      validPrimary.sort((a, b) => new Date(b.dateTime).getTime() - new Date(a.dateTime).getTime());

      // Determine candidate unseen readings
      const isColdBoot = !lastProcessedTimestamps.has(assetDef.asset_id);
      let unseenReadings = [];

      if (isColdBoot) {
        if (activeSession) {
          // Rehydrated active session: resume from active session start_time
          const resumeMs = new Date(activeSession.start_time).getTime();
          unseenReadings = validPrimary.filter(r => new Date(r.dateTime).getTime() > resumeMs);
        } else {
          // Cold-boot inactive: only evaluate newest reading without replaying past nominal readings
          unseenReadings = [validPrimary[0]];
        }
      } else {
        const lastProcessedIso = lastProcessedTimestamps.get(assetDef.asset_id);
        const lastProcessedMs = new Date(lastProcessedIso).getTime();
        unseenReadings = validPrimary.filter(r => new Date(r.dateTime).getTime() > lastProcessedMs);
      }

      const currentRoadEaState = assetDef.asset_type === 'road'
        ? (activeEAWarningStates[assetDef.ea_warning_target_area] || 'INACTIVE')
        : null;
      const roadEaStateChanged = assetDef.asset_type === 'road' &&
        lastRoadEAWarningStates.has(assetDef.asset_id) &&
        lastRoadEAWarningStates.get(assetDef.asset_id) !== currentRoadEaState;

      if (unseenReadings.length === 0) {
        if (roadEaStateChanged) {
          unseenReadings = [validPrimary[0]];
        } else {
          if (assetDef.asset_type === 'road') {
            lastRoadEAWarningStates.set(assetDef.asset_id, currentRoadEaState);
          }
          continue;
        }
      }

      if (assetDef.asset_type === 'road') {
        lastRoadEAWarningStates.set(assetDef.asset_id, currentRoadEaState);
      }

      // Clamp to MAX_REPLAY_BATCH_SIZE (32) and sort chronological (oldest -> newest)
      const batchToReplay = unseenReadings
        .sort((a, b) => new Date(b.dateTime).getTime() - new Date(a.dateTime).getTime())
        .slice(0, MAX_REPLAY_BATCH_SIZE)
        .sort((a, b) => new Date(a.dateTime).getTime() - new Date(b.dateTime).getTime());

      for (const targetReading of batchToReplay) {
        const targetTimeMs = new Date(targetReading.dateTime).getTime();

        // Bounded sliding window of up to 96 readings ending at targetTimeMs (newest first)
        const primaryWindow = validPrimary
          .filter(r => new Date(r.dateTime).getTime() <= targetTimeMs)
          .slice(0, 96);

        let secondaryWindow = [];
        if (secondaryStationId && allSecondary.length > 0) {
          secondaryWindow = allSecondary
            .map(r => {
              if (!r) return null;
              const dt = r.dateTime || defaultTimestamp;
              const ms = new Date(dt).getTime();
              if (isNaN(ms) || ms > maxFutureMs) return null;
              return { ...r, dateTime: dt };
            })
            .filter(Boolean)
            .filter(r => new Date(r.dateTime).getTime() <= (targetTimeMs + 30 * 60 * 1000))
            .sort((a, b) => new Date(b.dateTime).getTime() - new Date(a.dateTime).getTime())
            .slice(0, 96);
        }

        const windowMap = {
          ...readingsMap,
          [primaryStationId]: primaryWindow,
          primary: primaryWindow
        };

        if (secondaryStationId) {
          windowMap[secondaryStationId] = secondaryWindow;
          windowMap.secondary = secondaryWindow;
          if (assetDef.asset_type === 'tidal_gate') {
            windowMap.sea = primaryWindow;
            windowMap.inland = secondaryWindow;
          } else if (assetDef.asset_type === 'sluice') {
            windowMap.upstream = primaryWindow;
            windowMap.downstream = secondaryWindow;
          }
        }

        if (assetDef.verification_station) {
          const allVerify = readingsMap[assetDef.verification_station] || [];
          windowMap[assetDef.verification_station] = allVerify
            .map(r => {
              if (!r) return null;
              const dt = r.dateTime || defaultTimestamp;
              const ms = new Date(dt).getTime();
              if (isNaN(ms) || ms > maxFutureMs) return null;
              return { ...r, dateTime: dt };
            })
            .filter(Boolean)
            .filter(r => new Date(r.dateTime).getTime() <= (targetTimeMs + 30 * 60 * 1000))
            .sort((a, b) => new Date(b.dateTime).getTime() - new Date(a.dateTime).getTime())
            .slice(0, 96);
        }

        const currentActive = activeSessions.get(assetDef.asset_id) || null;
        const evalOptions = {
          ...options,
          eaWarnings: activeEAWarningStates,
          timestamp: targetReading.dateTime,
          nowMs: targetTimeMs
        };

        const decision = evaluateAssetTransition(assetDef, currentActive, windowMap, regime, evalOptions);
        decisions.push(decision);

        if (decision.action === 'OPEN') {
          const resolvedPeakTime = decision.peak_time ?? decision.start_time ?? null;
          const resolvedTrigger15m = decision.trigger_rate_15m_m_per_hr ?? null;
          const resolvedTrigger1h = decision.trigger_rate_1h_m_per_hr ?? null;
          const resolvedTrigger3h = decision.trigger_rate_3h_m_per_hr ?? null;
          const resolvedMaxRate = decision.max_rate_1h_m_per_hr ?? resolvedTrigger1h;
          const catchmentId = assetDef.catchment_id ?? resolveStationCatchmentId(assetDef.asset_id) ?? null;

          const info = insertStmt.run(
            decision.asset_type,
            decision.asset_id,
            catchmentId,
            decision.from_state,
            decision.to_state,
            decision.severity_tier,
            decision.start_time,
            decision.trigger_stage_mAOD ?? null,
            decision.peak_stage_mAOD ?? null,
            decision.trigger_stage_local_m ?? null,
            decision.peak_stage_local_m ?? null,
            decision.stage_unit ?? null,
            decision.is_relative_datum ? 1 : 0,
            resolvedPeakTime,
            resolvedTrigger15m,
            resolvedTrigger1h,
            resolvedTrigger3h,
            resolvedMaxRate,
            decision.clearance_m,
            options.camera_id || null,
            options.image_hash || null,
            options.camera_snapshot_id || null,
            decision.narrative
          );

          const newEventId = Number(info.lastInsertRowid);
          decision.event_id = newEventId;
          decision.catchment_id = catchmentId;

          activeSessions.set(decision.asset_id, {
            id: newEventId,
            asset_type: decision.asset_type,
            asset_id: decision.asset_id,
            catchment_id: catchmentId,
            from_state: decision.from_state,
            to_state: decision.to_state,
            severity_tier: decision.severity_tier,
            start_time: decision.start_time,
            trigger_stage_mAOD: decision.trigger_stage_mAOD ?? null,
            peak_stage_mAOD: decision.peak_stage_mAOD ?? null,
            trigger_stage_local_m: decision.trigger_stage_local_m ?? null,
            peak_stage_local_m: decision.peak_stage_local_m ?? null,
            stage_unit: decision.stage_unit ?? null,
            is_relative_datum: Boolean(decision.is_relative_datum),
            peak_time: resolvedPeakTime,
            trigger_rate_15m_m_per_hr: resolvedTrigger15m,
            trigger_rate_1h_m_per_hr: resolvedTrigger1h,
            trigger_rate_3h_m_per_hr: resolvedTrigger3h,
            max_rate_1h_m_per_hr: resolvedMaxRate,
            clearance_m: decision.clearance_m,
            camera_id: options.camera_id || null,
            image_hash: options.image_hash || null,
            camera_snapshot_id: options.camera_snapshot_id || null,
            narrative: decision.narrative,
            status: 'ACTIVE',
            consecutiveNominalCount: decision.session_updates?.consecutiveNominalCount || 0,
            firstNominalReading: decision.session_updates?.firstNominalReading || null
          });

          if (hasChangelog) {
            const startedAtIso = toUtcIso(decision.start_time) || toUtcIso(targetReading.dateTime);
            const episodeKey = `asset:${decision.asset_id}`;
            const instanceKey = `asset:${decision.asset_id}:${newEventId}`;
            const stageVal = decision.is_relative_datum
              ? (decision.trigger_stage_local_m ?? decision.peak_stage_local_m ?? null)
              : (decision.trigger_stage_mAOD ?? decision.peak_stage_mAOD ?? null);

            appendCausalChangelogStep(db, {
              occurred_at: startedAtIso,
              started_at: startedAtIso,
              catchment_id: catchmentId || 'somerset',
              station_id: primaryStationId || null,
              asset_id: decision.asset_id,
              event_class: 'asset_state',
              normalized_severity: decision.severity_tier,
              transition_type: 'OPEN',
              episode_key: episodeKey,
              episode_instance_key: instanceKey,
              from_state: decision.from_state,
              to_state: decision.to_state,
              summary_text: decision.narrative,
              context_snapshot: buildContextSnapshot({
                db,
                occurred_at: startedAtIso,
                catchment_id: catchmentId,
                station_id: primaryStationId,
                asset_id: decision.asset_id,
                stage_mAOD: decision.is_relative_datum ? null : (decision.trigger_stage_mAOD ?? null),
                stage_local_m: decision.is_relative_datum ? (decision.trigger_stage_local_m ?? null) : null,
                stage_unit: decision.stage_unit ?? (decision.is_relative_datum ? 'm' : 'mAOD'),
                is_relative_datum: Boolean(decision.is_relative_datum),
                rate_1h_mh: resolvedTrigger1h,
                rate_3h_mh: resolvedTrigger3h
              })
            });

            upsertEpisodeState(db, {
              episode_key: episodeKey,
              active_instance_key: instanceKey,
              event_class: 'asset_state',
              catchment_id: catchmentId || 'somerset',
              station_id: primaryStationId || null,
              asset_id: decision.asset_id,
              is_active: 1,
              current_state: decision.to_state,
              normalized_severity: decision.severity_tier,
              started_at: startedAtIso,
              last_transition_at: startedAtIso,
              last_peak_at: startedAtIso,
              peak_value: stageVal,
              metadata: {
                last_logged_crest_stage: stageVal,
                last_crest_at: startedAtIso
              }
            });
          }
        } else if (decision.action === 'UPDATE' && currentActive) {
          const episodeKey = `asset:${decision.asset_id}`;
          const stateRow = hasChangelog ? getEpisodeState(db, episodeKey) : null;
          const prevState = stateRow?.current_state || currentActive.to_state;
          const prevStateSeverity = stateRow?.normalized_severity ?? currentActive.severity_tier ?? 1;

          const peakSeverity = Math.max(currentActive.severity_tier || 1, decision.severity_tier);
          const resolvedPeakTime = decision.peak_time ?? currentActive.peak_time ?? null;
          const resolvedMaxRate = decision.max_rate_1h_m_per_hr ?? currentActive.max_rate_1h_m_per_hr ?? null;
          decision.event_id = Number(currentActive.id);
          decision.peak_time_changed = Boolean(resolvedPeakTime && resolvedPeakTime !== currentActive.peak_time);

          updateStmt.run(
            decision.to_state,
            peakSeverity,
            decision.peak_stage_mAOD ?? null,
            decision.peak_stage_local_m ?? null,
            resolvedPeakTime,
            resolvedMaxRate,
            decision.clearance_m,
            decision.narrative,
            currentActive.id
          );

          currentActive.to_state = decision.to_state;
          currentActive.severity_tier = peakSeverity;
          currentActive.peak_stage_mAOD = decision.peak_stage_mAOD ?? null;
          currentActive.peak_stage_local_m = decision.peak_stage_local_m ?? null;
          currentActive.peak_time = resolvedPeakTime;
          currentActive.max_rate_1h_m_per_hr = resolvedMaxRate;
          currentActive.clearance_m = decision.clearance_m;
          currentActive.narrative = decision.narrative;
          currentActive.consecutiveNominalCount = decision.session_updates?.consecutiveNominalCount || 0;
          currentActive.firstNominalReading = decision.session_updates?.firstNominalReading || null;

          if (hasChangelog) {
            const catchmentId = currentActive.catchment_id || assetDef.catchment_id || resolveStationCatchmentId(assetDef.asset_id) || 'somerset';
            const startedAtIso = toUtcIso(currentActive.start_time);
            const occurredAtIso = toUtcIso(targetReading.dateTime);
            const instanceKey = stateRow?.active_instance_key || `asset:${decision.asset_id}:${decision.event_id}`;
            const stageVal = decision.is_relative_datum
              ? (decision.peak_stage_local_m ?? null)
              : (decision.peak_stage_mAOD ?? null);
            const meta = stateRow?.metadata || {};

            if (decision.to_state !== prevState) {
              const transitionType = decision.severity_tier > prevStateSeverity
                ? 'ESCALATE'
                : (decision.severity_tier < prevStateSeverity ? 'DEESCALATE' : 'UPDATED');
              appendCausalChangelogStep(db, {
                occurred_at: occurredAtIso,
                started_at: startedAtIso,
                catchment_id: catchmentId,
                station_id: primaryStationId || null,
                asset_id: decision.asset_id,
                event_class: 'asset_state',
                normalized_severity: decision.severity_tier,
                transition_type: transitionType,
                episode_key: episodeKey,
                episode_instance_key: instanceKey,
                from_state: prevState,
                to_state: decision.to_state,
                summary_text: decision.narrative,
                context_snapshot: buildContextSnapshot({
                  db,
                  occurred_at: occurredAtIso,
                  catchment_id: catchmentId,
                  station_id: primaryStationId,
                  asset_id: decision.asset_id,
                  stage_mAOD: decision.is_relative_datum ? null : (decision.peak_stage_mAOD ?? null),
                  stage_local_m: decision.is_relative_datum ? (decision.peak_stage_local_m ?? null) : null,
                  stage_unit: decision.stage_unit ?? (decision.is_relative_datum ? 'm' : 'mAOD'),
                  is_relative_datum: Boolean(decision.is_relative_datum),
                  rate_1h_mh: resolvedMaxRate
                })
              });

              const nextLoggedCrest = (typeof stageVal === 'number' && (typeof meta.last_logged_crest_stage !== 'number' || stageVal > meta.last_logged_crest_stage))
                ? stageVal
                : (meta.last_logged_crest_stage ?? stageVal);
              upsertEpisodeState(db, {
                episode_key: episodeKey,
                active_instance_key: instanceKey,
                event_class: 'asset_state',
                catchment_id: catchmentId,
                station_id: primaryStationId || null,
                asset_id: decision.asset_id,
                is_active: 1,
                current_state: decision.to_state,
                normalized_severity: decision.severity_tier,
                started_at: startedAtIso,
                last_transition_at: occurredAtIso,
                last_peak_at: stateRow?.last_peak_at || startedAtIso,
                peak_value: nextLoggedCrest,
                metadata: {
                  ...meta,
                  last_logged_crest_stage: nextLoggedCrest,
                  last_crest_at: meta.last_crest_at || stateRow?.last_peak_at || startedAtIso
                }
              });
            } else if (decision.peak_time_changed) {
              const lastCrestStage = meta.last_logged_crest_stage
                ?? (decision.is_relative_datum ? currentActive.trigger_stage_local_m : currentActive.trigger_stage_mAOD);
              const lastCrestAtIso = meta.last_crest_at || stateRow?.last_peak_at || startedAtIso;
              const elapsedMs = Date.parse(occurredAtIso) - Date.parse(lastCrestAtIso);
              if (
                typeof stageVal === 'number' &&
                typeof lastCrestStage === 'number' &&
                stageVal >= lastCrestStage + 0.10 &&
                Number.isFinite(elapsedMs) &&
                elapsedMs >= 60 * 60000
              ) {
                const crestAtIso = toUtcIso(resolvedPeakTime) || occurredAtIso;
                appendCausalChangelogStep(db, {
                  occurred_at: crestAtIso,
                  started_at: startedAtIso,
                  catchment_id: catchmentId,
                  station_id: primaryStationId || null,
                  asset_id: decision.asset_id,
                  event_class: 'asset_state',
                  normalized_severity: decision.severity_tier,
                  transition_type: 'CREST',
                  episode_key: episodeKey,
                  episode_instance_key: instanceKey,
                  from_state: prevState,
                  to_state: decision.to_state,
                  summary_text: decision.narrative,
                  context_snapshot: buildContextSnapshot({
                    db,
                    occurred_at: crestAtIso,
                    catchment_id: catchmentId,
                    station_id: primaryStationId,
                    asset_id: decision.asset_id,
                    stage_mAOD: decision.is_relative_datum ? null : (decision.peak_stage_mAOD ?? null),
                    stage_local_m: decision.is_relative_datum ? (decision.peak_stage_local_m ?? null) : null,
                    stage_unit: decision.stage_unit ?? (decision.is_relative_datum ? 'm' : 'mAOD'),
                    is_relative_datum: Boolean(decision.is_relative_datum),
                    rate_1h_mh: resolvedMaxRate
                  })
                });
                upsertEpisodeState(db, {
                  episode_key: episodeKey,
                  active_instance_key: instanceKey,
                  event_class: 'asset_state',
                  catchment_id: catchmentId,
                  station_id: primaryStationId || null,
                  asset_id: decision.asset_id,
                  is_active: 1,
                  current_state: decision.to_state,
                  normalized_severity: decision.severity_tier,
                  started_at: startedAtIso,
                  last_transition_at: crestAtIso,
                  last_peak_at: crestAtIso,
                  peak_value: stageVal,
                  metadata: {
                    ...meta,
                    last_logged_crest_stage: stageVal,
                    last_crest_at: crestAtIso
                  }
                });
              }
            }
          }
        } else if (decision.action === 'CLOSE' && currentActive) {
          const episodeKey = `asset:${decision.asset_id}`;
          const stateRow = hasChangelog ? getEpisodeState(db, episodeKey) : null;
          const prevState = stateRow?.current_state || currentActive.to_state;

          const peakSeverity = Math.max(currentActive.severity_tier || 1, decision.severity_tier);
          const resolvedPeakTime = decision.peak_time ?? currentActive.peak_time ?? null;
          const resolvedMaxRate = decision.max_rate_1h_m_per_hr ?? currentActive.max_rate_1h_m_per_hr ?? null;
          decision.event_id = Number(currentActive.id);
          decision.peak_time_changed = Boolean(resolvedPeakTime && resolvedPeakTime !== currentActive.peak_time);

          closeStmt.run(
            peakSeverity,
            decision.peak_stage_mAOD ?? null,
            decision.peak_stage_local_m ?? null,
            resolvedPeakTime,
            resolvedMaxRate,
            decision.end_time,
            decision.duration_seconds,
            decision.narrative,
            currentActive.id
          );

          if (hasChangelog) {
            const catchmentId = currentActive.catchment_id || assetDef.catchment_id || resolveStationCatchmentId(assetDef.asset_id) || 'somerset';
            const startedAtIso = toUtcIso(currentActive.start_time);
            const occurredAtIso = toUtcIso(decision.end_time) || toUtcIso(targetReading.dateTime);
            const instanceKey = stateRow?.active_instance_key || `asset:${decision.asset_id}:${decision.event_id}`;
            appendCausalChangelogStep(db, {
              occurred_at: occurredAtIso,
              started_at: startedAtIso,
              catchment_id: catchmentId,
              station_id: primaryStationId || null,
              asset_id: decision.asset_id,
              event_class: 'asset_state',
              normalized_severity: 1,
              transition_type: 'CLOSE',
              episode_key: episodeKey,
              episode_instance_key: instanceKey,
              from_state: prevState,
              to_state: decision.to_state,
              summary_text: decision.narrative,
              context_snapshot: buildContextSnapshot({
                db,
                occurred_at: occurredAtIso,
                catchment_id: catchmentId,
                station_id: primaryStationId,
                asset_id: decision.asset_id,
                stage_mAOD: decision.is_relative_datum ? null : (decision.peak_stage_mAOD ?? null),
                stage_local_m: decision.is_relative_datum ? (decision.peak_stage_local_m ?? null) : null,
                stage_unit: decision.stage_unit ?? (decision.is_relative_datum ? 'm' : 'mAOD'),
                is_relative_datum: Boolean(decision.is_relative_datum)
              })
            });
            upsertEpisodeState(db, {
              episode_key: episodeKey,
              active_instance_key: instanceKey,
              event_class: 'asset_state',
              catchment_id: catchmentId,
              station_id: primaryStationId || null,
              asset_id: decision.asset_id,
              is_active: 0,
              current_state: decision.to_state,
              normalized_severity: 1,
              started_at: startedAtIso,
              last_transition_at: occurredAtIso,
              last_cleared_at: occurredAtIso,
              peak_value: decision.is_relative_datum ? decision.peak_stage_local_m : decision.peak_stage_mAOD
            });
          }

          activeSessions.delete(assetDef.asset_id);
        }

        // Advance lastProcessedTimestamp to current replayed reading timestamp
        lastProcessedTimestamps.set(assetDef.asset_id, targetReading.dateTime);
      }
    }
  });

  tx();
  return decisions;
}
