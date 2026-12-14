#!/usr/bin/env node
/**
 * Idempotent Causal Changelog Backfill CLI & Module (Milestone 13 — #100)
 *
 * Runs v16+v17 SQLite migrations and deterministically backfills `causal_changelog_events`
 * from `telemetry_events`, `ea_warning_events.narrative_history`, and `historical_rainfall`
 * heavy-burst periods (`>= 5.0 mm/h` sliding 60-min) using `INSERT OR IGNORE` and canonical
 * UTC `toUtcIso()` timestamps.
 *
 * Usage:
 *   node scripts/backfill_causal_changelog.js
 *   DB_PATH=./telemetry.db node scripts/backfill_causal_changelog.js
 *   node scripts/backfill_causal_changelog.js --db=/data/telemetry.db
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/js/db_migrations.js';
import {
  ASSET_DEFINITIONS,
  EA_FLOOD_AREA_CATALOG,
  RAINFALL_CATCHMENT_ZONES,
  RAINGAUGE_REGISTRY,
  resolveStationCatchmentId,
  resolveTargetAreaCatchmentIds
} from '../src/js/hydro_engine.js';
import {
  appendCausalChangelogStep,
  buildContextSnapshot,
  getEpisodeState,
  mapEASeverityToNormalized,
  toUtcIso,
  upsertEpisodeState
} from '../src/js/causal_episodes.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_DB_PATH = process.env.DB_PATH || path.resolve(__dirname, '../telemetry.db');

const RAIN_ZONE_TO_CATCHMENT = Object.freeze({
  tone_upland: 'tone',
  parrett_upland: 'parrett',
  isle_upland: 'yeo_isle',
  moors_lowland: 'sowy_ksd'
});

const RAIN_ZONE_BURST_LABELS = Object.freeze({
  tone_upland: 'Tone & Blackdowns',
  parrett_upland: 'Parrett & Yeo',
  isle_upland: 'River Isle',
  moors_lowland: 'Lowland Moors & Sowy/KSD'
});

export function parseBackfillArgs(argv) {
  const opts = { dbPath: DEFAULT_DB_PATH };
  for (const arg of argv) {
    if (arg.startsWith('--db=')) opts.dbPath = arg.slice(5);
  }
  return opts;
}

function mapSeverityLevelToLabel(level) {
  switch (Number(level)) {
    case 1: return 'Severe Flood Warning';
    case 2: return 'Flood Warning';
    case 3: return 'Flood Alert';
    case 4: return 'Warning Removed';
    default: return 'Flood Alert';
  }
}

function resolveAssetPrimaryStation(assetId) {
  const def = ASSET_DEFINITIONS[assetId];
  if (!def) return assetId;
  return def.primary_station || def.sea_station || def.upstream_station || def.station_id || assetId;
}

function backfillFromTelemetryEvents(db) {
  const rows = db.prepare('SELECT * FROM telemetry_events ORDER BY start_time ASC, id ASC').all();
  let inserted = 0;

  for (const row of rows) {
    const startedAt = toUtcIso(row.start_time);
    if (!startedAt) continue;

    const catchmentId = row.catchment_id
      || ASSET_DEFINITIONS[row.asset_id]?.catchment_id
      || resolveStationCatchmentId(row.asset_id)
      || 'somerset';
    const stationId = resolveAssetPrimaryStation(row.asset_id);
    const isRel = Boolean(row.is_relative_datum);
    const episodeKey = `asset:${row.asset_id}`;
    const instanceKey = `asset:${row.asset_id}:${row.id}`;

    const trigStage = isRel ? row.trigger_stage_local_m : row.trigger_stage_mAOD;
    const peakStage = isRel ? row.peak_stage_local_m : row.peak_stage_mAOD;

    const openStep = {
      occurred_at: startedAt,
      started_at: startedAt,
      catchment_id: catchmentId,
      station_id: stationId,
      asset_id: row.asset_id,
      event_class: 'asset_state',
      normalized_severity: row.severity_tier,
      transition_type: 'OPEN',
      episode_key: episodeKey,
      episode_instance_key: instanceKey,
      from_state: row.from_state || null,
      to_state: row.to_state,
      summary_text: row.narrative,
      context_snapshot: buildContextSnapshot({
        db,
        occurred_at: startedAt,
        catchment_id: catchmentId,
        station_id: stationId,
        asset_id: row.asset_id,
        stage_mAOD: isRel ? null : row.trigger_stage_mAOD,
        stage_local_m: isRel ? row.trigger_stage_local_m : null,
        stage_unit: row.stage_unit || (isRel ? 'm' : 'mAOD'),
        is_relative_datum: isRel,
        rate_1h_mh: row.trigger_rate_1h_m_per_hr,
        rate_3h_mh: row.trigger_rate_3h_m_per_hr
      })
    };
    if (appendCausalChangelogStep(db, openStep).inserted) inserted++;

    const peakAt = toUtcIso(row.peak_time);
    if (
      peakAt &&
      typeof peakStage === 'number' &&
      typeof trigStage === 'number' &&
      peakStage >= trigStage + 0.10 &&
      (Date.parse(peakAt) - Date.parse(startedAt)) >= 60 * 60000
    ) {
      const crestStep = {
        occurred_at: peakAt,
        started_at: startedAt,
        catchment_id: catchmentId,
        station_id: stationId,
        asset_id: row.asset_id,
        event_class: 'asset_state',
        normalized_severity: row.severity_tier,
        transition_type: 'CREST',
        episode_key: episodeKey,
        episode_instance_key: instanceKey,
        from_state: row.to_state,
        to_state: row.to_state,
        summary_text: row.narrative,
        context_snapshot: buildContextSnapshot({
          db,
          occurred_at: peakAt,
          catchment_id: catchmentId,
          station_id: stationId,
          asset_id: row.asset_id,
          stage_mAOD: isRel ? null : row.peak_stage_mAOD,
          stage_local_m: isRel ? row.peak_stage_local_m : null,
          stage_unit: row.stage_unit || (isRel ? 'm' : 'mAOD'),
          is_relative_datum: isRel,
          rate_1h_mh: row.max_rate_1h_m_per_hr
        })
      };
      if (appendCausalChangelogStep(db, crestStep).inserted) inserted++;
    }

    const endedAt = toUtcIso(row.end_time);
    if (row.status === 'CLOSED' && endedAt) {
      const closeStep = {
        occurred_at: endedAt,
        started_at: startedAt,
        catchment_id: catchmentId,
        station_id: stationId,
        asset_id: row.asset_id,
        event_class: 'asset_state',
        normalized_severity: 1,
        transition_type: 'CLOSE',
        episode_key: episodeKey,
        episode_instance_key: instanceKey,
        from_state: row.to_state,
        to_state: 'NOMINAL',
        summary_text: row.narrative,
        context_snapshot: buildContextSnapshot({
          db,
          occurred_at: endedAt,
          catchment_id: catchmentId,
          station_id: stationId,
          asset_id: row.asset_id,
          stage_mAOD: isRel ? null : row.peak_stage_mAOD,
          stage_local_m: isRel ? row.peak_stage_local_m : null,
          stage_unit: row.stage_unit || (isRel ? 'm' : 'mAOD'),
          is_relative_datum: isRel
        })
      };
      if (appendCausalChangelogStep(db, closeStep).inserted) inserted++;
    } else if (row.status === 'ACTIVE' && !getEpisodeState(db, episodeKey)) {
      upsertEpisodeState(db, {
        episode_key: episodeKey,
        active_instance_key: instanceKey,
        event_class: 'asset_state',
        catchment_id: catchmentId,
        station_id: stationId,
        asset_id: row.asset_id,
        is_active: 1,
        current_state: row.to_state,
        normalized_severity: row.severity_tier,
        started_at: startedAt,
        last_transition_at: peakAt || startedAt,
        last_peak_at: peakAt || startedAt,
        peak_value: peakStage ?? trigStage ?? null,
        metadata: {
          last_logged_crest_stage: peakStage ?? trigStage ?? null,
          last_crest_at: peakAt || startedAt
        }
      });
    }
  }

  return inserted;
}

function backfillFromEAWarnings(db) {
  const rows = db.prepare('SELECT * FROM ea_warning_events ORDER BY time_raised ASC, id ASC').all();
  let inserted = 0;

  for (const row of rows) {
    const notation = row.target_area_notation;
    const startedAt = toUtcIso(row.time_raised);
    if (!notation || !startedAt) continue;

    const catchmentId = resolveTargetAreaCatchmentIds(notation)[0] || 'somerset';
    const primaryStation = EA_FLOOD_AREA_CATALOG[notation]?.primary_gauges?.[0] || null;
    const episodeKey = `ea:${notation}`;
    const instanceKey = `ea:${notation}:${row.id}`;

    let history = [];
    try {
      const parsed = JSON.parse(row.narrative_history || '[]');
      if (Array.isArray(parsed)) history = parsed;
    } catch {
      history = [];
    }

    if (history.length === 0) {
      history.push({
        event_type: 'raised',
        timestamp: startedAt,
        severity_level: row.severity_level,
        severity_label: row.severity_label,
        message: row.narrative,
        station_snapshot: null
      });
      if (row.status === 'CLOSED' && row.time_cleared) {
        history.push({
          event_type: 'cleared',
          timestamp: row.time_cleared,
          severity_level: 4,
          severity_label: 'Warning Removed',
          message: row.narrative,
          station_snapshot: null
        });
      }
    }

    let prevSevLevel = null;
    let prevSevLabel = null;
    for (let idx = 0; idx < history.length; idx++) {
      const snap = history[idx];
      if (!snap) continue;
      const occurredAt = toUtcIso(snap.timestamp) || startedAt;
      const evType = String(snap.event_type || (idx === 0 ? 'raised' : 'updated')).toLowerCase();
      const sevLevel = Number(snap.severity_level ?? row.severity_level);
      const sevLabel = snap.severity_label || mapSeverityLevelToLabel(sevLevel);
      const stSnap = primaryStation ? snap.station_snapshot?.stations?.[primaryStation] : null;
      const dunSnap = snap.station_snapshot?.stations?.['52163'] || null;

      let transitionType = 'UPDATED';
      let normSev = mapEASeverityToNormalized(sevLevel);
      if (evType === 'raised' || idx === 0) {
        transitionType = 'RAISED';
      } else if (evType === 'cleared' || sevLevel === 4) {
        transitionType = 'CLEARED';
        normSev = 1;
      } else if (prevSevLevel !== null && sevLevel !== prevSevLevel) {
        transitionType = sevLevel < prevSevLevel ? 'ESCALATE' : 'DEESCALATE';
      }

      const summaryText = transitionType === 'RAISED'
        ? `EA ${sevLabel} issued — ${row.area_name} [${notation}]`
        : transitionType === 'CLEARED'
          ? `EA ${prevSevLabel || row.severity_label} cleared — ${row.area_name} [${notation}]`
          : transitionType === 'UPDATED'
            ? `EA ${sevLabel} narrative updated — ${row.area_name} [${notation}]`
            : `EA ${sevLabel} (${transitionType === 'ESCALATE' ? 'escalated' : 'de-escalated'} from ${prevSevLabel}) — ${row.area_name} [${notation}]`;

      const step = {
        occurred_at: occurredAt,
        started_at: startedAt,
        catchment_id: catchmentId,
        station_id: primaryStation,
        asset_id: notation,
        event_class: 'ea_warning',
        normalized_severity: normSev,
        transition_type: transitionType,
        episode_key: episodeKey,
        episode_instance_key: instanceKey,
        from_state: transitionType === 'RAISED' ? null : prevSevLabel,
        to_state: sevLabel,
        summary_text: summaryText,
        context_snapshot: buildContextSnapshot({
          db,
          occurred_at: occurredAt,
          catchment_id: catchmentId,
          station_id: primaryStation,
          stage_mAOD: stSnap?.stage_mAOD ?? null,
          rate_1h_mh: stSnap?.rate_1h_mh ?? null,
          rate_3h_mh: stSnap?.rate_3h_mh ?? null,
          dunball_sea_mAOD: dunSnap?.stage_mAOD ?? null
        })
      };
      if (appendCausalChangelogStep(db, step).inserted) inserted++;
      prevSevLevel = sevLevel;
      prevSevLabel = sevLabel;
    }
  }

  return inserted;
}

function backfillFromHistoricalRainfall(db) {
  const hasTable = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'historical_rainfall'"
  ).get();
  if (!hasTable) return 0;

  const measureToStation = new Map();
  const totalByZone = {};
  for (const zoneId of Object.keys(RAINFALL_CATCHMENT_ZONES)) {
    totalByZone[zoneId] = 0;
  }
  for (const st of Object.values(RAINGAUGE_REGISTRY)) {
    if (st && st.measure_id) {
      measureToStation.set(st.measure_id, st);
      if (Object.prototype.hasOwnProperty.call(totalByZone, st.catchment)) {
        totalByZone[st.catchment]++;
      }
    }
  }

  const rows = db.prepare(`
    SELECT measure_id, date_time, rainfall_mm
    FROM historical_rainfall
    WHERE rainfall_mm >= 0 AND rainfall_mm <= 100
    ORDER BY date_time ASC
  `).all();

  // zone -> Map<stationId, Array<{ ms, iso, mm, st }>>
  const readingsByZoneStation = {};
  for (const zoneId of Object.keys(RAINFALL_CATCHMENT_ZONES)) {
    readingsByZoneStation[zoneId] = new Map();
  }

  for (const r of rows) {
    const st = measureToStation.get(r.measure_id);
    if (!st || !readingsByZoneStation[st.catchment]) continue;
    const iso = toUtcIso(r.date_time);
    const ms = iso ? Date.parse(iso) : NaN;
    const mm = Number(r.rainfall_mm);
    if (!Number.isFinite(ms) || !Number.isFinite(mm) || mm < 0 || mm > 100) continue;
    let arr = readingsByZoneStation[st.catchment].get(st.id);
    if (!arr) {
      arr = [];
      readingsByZoneStation[st.catchment].set(st.id, arr);
    }
    arr.push({ ms, iso, mm, st });
  }

  let inserted = 0;

  for (const zoneId of Object.keys(RAINFALL_CATCHMENT_ZONES)) {
    const stationMap = readingsByZoneStation[zoneId];
    const catchmentId = RAIN_ZONE_TO_CATCHMENT[zoneId] || 'somerset';
    const zoneLabel = RAIN_ZONE_BURST_LABELS[zoneId] || zoneId;
    const totalGauges = totalByZone[zoneId] || 0;
    const episodeKey = `burst:${zoneId}`;

    // Build chronological timeline of station sliding-1h totals at each reading timestamp
    const eventsAtTs = new Map(); // tsMs -> Array<{ st, peak1h }>
    for (const arr of stationMap.values()) {
      arr.sort((a, b) => a.ms - b.ms);
      let winSum = 0;
      let left = 0;
      for (let right = 0; right < arr.length; right++) {
        const pt = arr[right];
        winSum += pt.mm;
        while (left <= right && (pt.ms - arr[left].ms) >= 3600000) {
          winSum -= arr[left].mm;
          left++;
        }
        let list = eventsAtTs.get(pt.ms);
        if (!list) {
          list = [];
          eventsAtTs.set(pt.ms, list);
        }
        list.push({ st: pt.st, peak1h: Number(winSum.toFixed(1)) });
      }
    }

    const sortedTs = Array.from(eventsAtTs.keys()).sort((a, b) => a - b);
    let activeEpisode = null;
    let consecClear = 0;

    for (const tsMs of sortedTs) {
      const list = eventsAtTs.get(tsMs);
      list.sort((a, b) => b.peak1h - a.peak1h);
      const best = list[0];
      const tsIso = new Date(tsMs).toISOString();
      const tierState = best.peak1h >= 10.0 ? 'TORRENTIAL' : (best.peak1h >= 5.0 ? 'HEAVY' : 'BELOW_BURST');
      const sev = tierState === 'TORRENTIAL' ? 3 : 2;

      if (!activeEpisode) {
        if (best.peak1h >= 5.0) {
          const instanceKey = `${episodeKey}:${tsIso}`;
          const step = {
            occurred_at: tsIso,
            started_at: tsIso,
            catchment_id: catchmentId,
            station_id: best.st.id,
            asset_id: zoneId,
            event_class: 'precursor',
            normalized_severity: sev,
            transition_type: 'EPISODE_START',
            episode_key: episodeKey,
            episode_instance_key: instanceKey,
            from_state: null,
            to_state: tierState,
            summary_text: `${zoneLabel} rain burst: peak 1h ${best.peak1h.toFixed(1)} mm/h at ${best.st.ea_label || best.st.name} (${tierState})`,
            context_snapshot: buildContextSnapshot({
              db,
              occurred_at: tsIso,
              catchment_id: catchmentId,
              rainfall_zone: zoneId,
              valid_gauge_count: list.length,
              total_gauge_count: totalGauges
            })
          };
          if (appendCausalChangelogStep(db, step).inserted) inserted++;
          activeEpisode = {
            instanceKey,
            startedAt: tsIso,
            lastPeakAtMs: tsMs,
            lastLoggedPeak: best.peak1h,
            state: tierState,
            stationId: best.st.id
          };
          consecClear = 0;
        }
      } else if (best.peak1h < 3.0) {
        consecClear++;
        if (consecClear >= 2) {
          const endStep = {
            occurred_at: tsIso,
            started_at: activeEpisode.startedAt,
            catchment_id: catchmentId,
            station_id: best.st.id,
            asset_id: zoneId,
            event_class: 'precursor',
            normalized_severity: 1,
            transition_type: 'EPISODE_END',
            episode_key: episodeKey,
            episode_instance_key: activeEpisode.instanceKey,
            from_state: activeEpisode.state,
            to_state: 'SUBSIDED',
            summary_text: `${zoneLabel} rain burst subsided (<3.0 mm/h)`,
            context_snapshot: buildContextSnapshot({
              db,
              occurred_at: tsIso,
              catchment_id: catchmentId,
              rainfall_zone: zoneId,
              valid_gauge_count: list.length,
              total_gauge_count: totalGauges
            })
          };
          if (appendCausalChangelogStep(db, endStep).inserted) inserted++;
          activeEpisode = null;
          consecClear = 0;
        }
      } else {
        consecClear = 0;
        const cooldownOk = (tsMs - activeEpisode.lastPeakAtMs) >= 60 * 60000;
        const upgraded = tierState === 'TORRENTIAL' && activeEpisode.state === 'HEAVY';
        const jumped = best.peak1h >= activeEpisode.lastLoggedPeak + 3.0;
        if (cooldownOk && (upgraded || jumped)) {
          const peakStep = {
            occurred_at: tsIso,
            started_at: activeEpisode.startedAt,
            catchment_id: catchmentId,
            station_id: best.st.id,
            asset_id: zoneId,
            event_class: 'precursor',
            normalized_severity: sev,
            transition_type: 'EPISODE_PEAK',
            episode_key: episodeKey,
            episode_instance_key: activeEpisode.instanceKey,
            from_state: activeEpisode.state,
            to_state: tierState === 'BELOW_BURST' ? activeEpisode.state : tierState,
            summary_text: `${zoneLabel} rain burst intensified: peak 1h ${best.peak1h.toFixed(1)} mm/h at ${best.st.ea_label || best.st.name}`,
            context_snapshot: buildContextSnapshot({
              db,
              occurred_at: tsIso,
              catchment_id: catchmentId,
              rainfall_zone: zoneId,
              valid_gauge_count: list.length,
              total_gauge_count: totalGauges
            })
          };
          if (appendCausalChangelogStep(db, peakStep).inserted) inserted++;
          activeEpisode.lastPeakAtMs = tsMs;
          activeEpisode.lastLoggedPeak = Math.max(activeEpisode.lastLoggedPeak, best.peak1h);
          activeEpisode.state = peakStep.to_state;
        }
      }
    }
  }

  return inserted;
}

/**
 * Deterministically and idempotently backfills `causal_changelog_events` from
 * `telemetry_events`, `ea_warning_events`, and `historical_rainfall`.
 *
 * @param {import('better-sqlite3').Database} db
 * @returns {{ migration_version: number, telemetry_inserted: number, ea_inserted: number, rainfall_inserted: number, total_inserted: number }}
 */
export function backfillCausalChangelog(db) {
  const migrationVersion = runMigrations(db);
  return db.transaction(() => {
    const telemetryInserted = backfillFromTelemetryEvents(db);
    const eaInserted = backfillFromEAWarnings(db);
    const rainfallInserted = backfillFromHistoricalRainfall(db);
    return {
      migration_version: migrationVersion,
      telemetry_inserted: telemetryInserted,
      ea_inserted: eaInserted,
      rainfall_inserted: rainfallInserted,
      total_inserted: telemetryInserted + eaInserted + rainfallInserted
    };
  })();
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const opts = parseBackfillArgs(process.argv.slice(2));
  console.log(`[Causal Backfill] Target DB: ${opts.dbPath}`);
  const db = new Database(opts.dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');

  const startedAt = Date.now();
  const result = backfillCausalChangelog(db);
  db.close();

  const elapsedMs = Date.now() - startedAt;
  console.log(
    `[Causal Backfill] Complete in ${elapsedMs}ms (schema v${result.migration_version}) — ` +
    `inserted: ${result.total_inserted} (telemetry: ${result.telemetry_inserted}, EA: ${result.ea_inserted}, rain bursts: ${result.rainfall_inserted})`
  );
}
