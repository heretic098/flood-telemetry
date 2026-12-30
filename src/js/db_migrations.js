/**
 * Database Migration Engine & Versioned Schema Definitions
 * 
 * Expand and Contract Architecture:
 * Phase 1: Provisions the canonical `telemetry_events` table alongside legacy tables.
 * Phase 5: Contract & cleanup - drops legacy `spill_events` table ([RULE-CALC-01], [RULE-ENT-01]).
 * Safe migration execution controlled via SQLite `PRAGMA user_version`.
 */

import { ASSET_DEFINITIONS, resolveStationCatchmentId } from './hydro_engine.js';
import { WEATHER_WARNINGS_DDL, WEATHER_WARNING_REVISIONS_DDL } from './api/weather_warnings_ingest.js';
import { RAINFALL_FORECASTS_DDL } from './api/forecast_ingest.js';
import { HYDROLOGY_FLOW_READINGS_DDL } from './api/hydrology_flow_ingest.js';

export const CANONICAL_ASSET_TYPES = Object.freeze([
  'road',
  'polder',
  'spillway',
  'tidal_gate',
  'sluice',
  'gauge'
]);

export const CANONICAL_STATES = Object.freeze([
  'PASSABLE',
  'ENCROACHING',
  'IMPASSABLE',
  'STANDBY',
  'DUTY_PUMPING',
  'MOBILE_ORDERED',
  'MOBILE_ACTIVE',
  'CRITICAL',
  'SECURE',
  'NEAR_CREST',
  'OVERTOPPING',
  'DISCHARGING',
  'TIDE_LOCKED',
  'CLOSED',
  'DIVERTING',
  'THROTTLED',
  'REVERSE_LOCK',
  'NORMAL',
  'ALERT'
]);

export const MIGRATIONS = [
  {
    version: 1,
    name: 'baseline_legacy_tables',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS telemetry (
          measure_id TEXT PRIMARY KEY,
          readings_json TEXT NOT NULL,
          updated_at DATETIME NOT NULL
        );

        CREATE TABLE IF NOT EXISTS historical_telemetry (
          measure_id TEXT NOT NULL,
          date_time TEXT NOT NULL,
          value REAL,
          PRIMARY KEY (measure_id, date_time)
        );

        CREATE INDEX IF NOT EXISTS idx_historical_telemetry_measure_dt 
          ON historical_telemetry(measure_id, date_time DESC);

        CREATE TABLE IF NOT EXISTS spill_events (
          event_id INTEGER PRIMARY KEY AUTOINCREMENT,
          spillway_id TEXT NOT NULL,
          start_time TEXT NOT NULL,
          end_time TEXT,
          peak_overtop_depth_m REAL NOT NULL,
          peak_discharge_m3s REAL NOT NULL,
          total_volume_m3 REAL DEFAULT 0,
          status TEXT NOT NULL CHECK(status IN ('ACTIVE', 'CLOSED'))
        );

        CREATE INDEX IF NOT EXISTS idx_spill_events_spillway_status 
          ON spill_events(spillway_id, status);

        CREATE TABLE IF NOT EXISTS camera_analysis (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          camera_id TEXT NOT NULL,
          image_hash TEXT NOT NULL,
          image_url TEXT NOT NULL,
          fetched_at TEXT NOT NULL,
          ai_evaluated INTEGER NOT NULL CHECK(ai_evaluated IN (0, 1)),
          analysis_json TEXT,
          trigger_reason TEXT NOT NULL,
          fallback_mode TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_camera_analysis_cam_fetched 
          ON camera_analysis(camera_id, fetched_at DESC);
      `);
    }
  },
  {
    version: 2,
    name: 'provision_telemetry_events_ledger',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS telemetry_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          asset_type TEXT NOT NULL CHECK(asset_type IN ('road', 'polder', 'spillway', 'tidal_gate', 'sluice', 'gauge')),
          asset_id TEXT NOT NULL,
          from_state TEXT CHECK(from_state IS NULL OR from_state IN (
            'PASSABLE', 'ENCROACHING', 'IMPASSABLE',
            'STANDBY', 'DUTY_PUMPING', 'MOBILE_ORDERED', 'MOBILE_ACTIVE', 'CRITICAL',
            'SECURE', 'NEAR_CREST', 'OVERTOPPING',
            'DISCHARGING', 'TIDE_LOCKED',
            'CLOSED', 'DIVERTING', 'THROTTLED', 'REVERSE_LOCK',
            'NORMAL', 'ALERT'
          )),
          to_state TEXT NOT NULL CHECK(to_state IN (
            'PASSABLE', 'ENCROACHING', 'IMPASSABLE',
            'STANDBY', 'DUTY_PUMPING', 'MOBILE_ORDERED', 'MOBILE_ACTIVE', 'CRITICAL',
            'SECURE', 'NEAR_CREST', 'OVERTOPPING',
            'DISCHARGING', 'TIDE_LOCKED',
            'CLOSED', 'DIVERTING', 'THROTTLED', 'REVERSE_LOCK',
            'NORMAL', 'ALERT'
          )),
          severity_tier INTEGER NOT NULL CHECK(severity_tier BETWEEN 1 AND 4),
          start_time TEXT NOT NULL,
          end_time TEXT,
          duration_seconds INTEGER,
          trigger_stage_mAOD REAL NOT NULL,
          peak_stage_mAOD REAL NOT NULL,
          clearance_m REAL,
          camera_id TEXT,
          image_hash TEXT,
          camera_snapshot_id INTEGER,
          narrative TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('ACTIVE', 'CLOSED'))
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_active_asset 
          ON telemetry_events(asset_id) WHERE status = 'ACTIVE';

        CREATE INDEX IF NOT EXISTS idx_telemetry_events_asset 
          ON telemetry_events(asset_id, status);

        CREATE INDEX IF NOT EXISTS idx_telemetry_events_start 
          ON telemetry_events(start_time DESC);

        CREATE INDEX IF NOT EXISTS idx_telemetry_events_severity 
          ON telemetry_events(severity_tier, status);
      `);
    }
  },
  {
    version: 3,
    name: 'contract_drop_spill_events',
    up: (db) => {
      db.exec(`
        DROP TABLE IF EXISTS spill_events;
      `);
    }
  },
  {
    version: 4,
    name: 'purge_spurious_monks_clyse_reverse_lock_events',
    up: (db) => {
      // Purge false-positive REVERSE_LOCK events logged on monks_leaze_clyse during normal baseflow (Issue #36)
      // Upstream flood diversion trigger is 7.20 mAOD; any REVERSE_LOCK event triggered while stage < 7.15 mAOD is spurious
      db.prepare(`
        DELETE FROM telemetry_events 
        WHERE asset_id = 'monks_leaze_clyse' 
          AND to_state = 'REVERSE_LOCK'
          AND trigger_stage_mAOD < 7.15
      `).run();
    }
  },
  {
    version: 5,
    name: 'add_rates_and_peak_time_to_telemetry_and_events',
    up: (db) => {
      // 1. Add rate columns to historical_telemetry (defensive idempotency [RULE-TEST-02])
      const histCols = db.prepare("PRAGMA table_info(historical_telemetry)").all().map(c => c.name);
      if (!histCols.includes('delta_15m_m')) {
        db.exec("ALTER TABLE historical_telemetry ADD COLUMN delta_15m_m REAL;");
      }
      if (!histCols.includes('rate_1h_m_per_hr')) {
        db.exec("ALTER TABLE historical_telemetry ADD COLUMN rate_1h_m_per_hr REAL;");
      }
      if (!histCols.includes('rate_3h_m_per_hr')) {
        db.exec("ALTER TABLE historical_telemetry ADD COLUMN rate_3h_m_per_hr REAL;");
      }

      // 2. Add rate columns and peak_time to telemetry_events
      const eventCols = db.prepare("PRAGMA table_info(telemetry_events)").all().map(c => c.name);
      if (!eventCols.includes('peak_time')) {
        db.exec("ALTER TABLE telemetry_events ADD COLUMN peak_time TEXT;");
      }
      if (!eventCols.includes('trigger_rate_15m_m_per_hr')) {
        db.exec("ALTER TABLE telemetry_events ADD COLUMN trigger_rate_15m_m_per_hr REAL;");
      }
      if (!eventCols.includes('trigger_rate_1h_m_per_hr')) {
        db.exec("ALTER TABLE telemetry_events ADD COLUMN trigger_rate_1h_m_per_hr REAL;");
      }
      if (!eventCols.includes('trigger_rate_3h_m_per_hr')) {
        db.exec("ALTER TABLE telemetry_events ADD COLUMN trigger_rate_3h_m_per_hr REAL;");
      }
      if (!eventCols.includes('max_rate_1h_m_per_hr')) {
        db.exec("ALTER TABLE telemetry_events ADD COLUMN max_rate_1h_m_per_hr REAL;");
      }

      // 3. Backfill peak_time on existing telemetry_events rows (safe because telemetry_events is small)
      db.prepare(`
        UPDATE telemetry_events 
        SET peak_time = start_time 
        WHERE peak_time IS NULL
      `).run();
    }
  },
  {
    version: 6,
    name: 'purge_spurious_curry_moor_duty_pumping_events',
    up: (db) => {
      // 1. Purge closed false-positive DUTY_PUMPING events recorded during dry-weather baseline float-cycling (Issue #42)
      // Normal dry-weather float-switch cycles oscillate between 4.40m and 4.51m AOD.
      db.prepare(`
        DELETE FROM telemetry_events 
        WHERE asset_id = 'curry_moor' 
          AND to_state = 'DUTY_PUMPING'
          AND trigger_stage_mAOD < 4.55
      `).run();

      // 2. Unblock unique index: purge active sessions on curry_moor that never reached 4.55m peak
      db.prepare(`
        DELETE FROM telemetry_events 
        WHERE asset_id = 'curry_moor' 
          AND status = 'ACTIVE'
          AND peak_stage_mAOD < 4.55
      `).run();
    }
  },
  {
    version: 7,
    name: 'provision_ea_warning_events_ledger',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS ea_warning_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          warning_id TEXT NOT NULL,
          target_area_notation TEXT NOT NULL,
          area_name TEXT NOT NULL,
          severity_level INTEGER NOT NULL CHECK(severity_level BETWEEN 1 AND 3),
          severity_label TEXT NOT NULL CHECK(severity_label IN (
            'Severe Flood Warning',
            'Flood Warning',
            'Flood Alert'
          )),
          time_raised TEXT NOT NULL,
          time_severity_changed TEXT,
          time_message_changed TEXT,
          time_cleared TEXT,
          duration_seconds INTEGER,
          narrative TEXT NOT NULL,
          trigger_snapshot_json TEXT NOT NULL,
          latest_snapshot_json TEXT,
          associated_roads_json TEXT NOT NULL DEFAULT '[]',
          status TEXT NOT NULL CHECK(status IN ('ACTIVE', 'CLOSED'))
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_active_ea_warning 
          ON ea_warning_events(target_area_notation) WHERE status = 'ACTIVE';

        CREATE INDEX IF NOT EXISTS idx_ea_warning_area_status 
          ON ea_warning_events(target_area_notation, status);

        CREATE INDEX IF NOT EXISTS idx_ea_warning_raised 
          ON ea_warning_events(time_raised DESC);

        CREATE INDEX IF NOT EXISTS idx_ea_warning_severity 
          ON ea_warning_events(severity_level, status);
      `);
    }
  },
  {
    version: 8,
    name: 'purge_spurious_bicknells_wet_moor_and_routine_dunball_events',
    up: (db) => {
      // 1. Purge false-positive ENCROACHING / IMPASSABLE events logged on bicknells_bridge_access
      // driven by unverified 7.00m/7.30m empirical thresholds on River Yeo 52120 [RULE-THRESH-01]
      db.prepare(`
        DELETE FROM telemetry_events
        WHERE asset_id = 'bicknells_bridge_access'
      `).run();

      // 2. Purge false-positive DUTY_PUMPING sessions logged on wet_moor
      // driven by normal River Yeo 52120 winter baseflow (6.75m threshold) [RULE-THRESH-01]
      db.prepare(`
        DELETE FROM telemetry_events
        WHERE asset_id = 'wet_moor'
      `).run();

      // 3. Purge routine 3h semi-diurnal astronomical tide-lock sessions on dunball_outfall
      // that neither reached the 6.50m AOD storm surge alert nor escalated to Tier 3 extended tide-lock
      db.prepare(`
        DELETE FROM telemetry_events
        WHERE asset_id = 'dunball_outfall'
          AND to_state = 'TIDE_LOCKED'
          AND peak_stage_mAOD < 6.50
          AND severity_tier < 3
      `).run();
    }
  },
  {
    version: 9,
    name: 'provision_historical_rainfall_table',
    up: (db) => {
      // Dedicated historical rainfall table, strictly isolated from telemetry_events ([RULE-ENT-01])
      db.exec(`
        CREATE TABLE IF NOT EXISTS historical_rainfall (
          measure_id TEXT NOT NULL,
          date_time TEXT NOT NULL,
          rainfall_mm REAL NOT NULL,
          ingested_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (measure_id, date_time)
        );

        CREATE INDEX IF NOT EXISTS idx_historical_rainfall_measure_dt
          ON historical_rainfall(measure_id, date_time DESC);
      `);
    }
  },
  {
    version: 10,
    name: 'provision_historical_radar_tables',
    up: (db) => {
      // Dedicated Met Office 1 km radar zonal tables (CC BY-SA 4.0),
      // strictly isolated from OGL v3.0 `historical_rainfall` ([RULE-PROV-01])
      // and civil `telemetry_events` ([RULE-ENT-01]).
      db.exec(`
        CREATE TABLE IF NOT EXISTS historical_radar_catchment (
          catchment_id TEXT NOT NULL CHECK(catchment_id IN (
            'tone_upland',
            'parrett_upland',
            'isle_upland',
            'moors_lowland'
          )),
          observed_at TEXT NOT NULL,
          valid_cells INTEGER NOT NULL,
          total_cells INTEGER NOT NULL,
          wet_cells INTEGER NOT NULL,
          wet_pct REAL NOT NULL,
          dry_cells INTEGER NOT NULL,
          light_cells INTEGER NOT NULL,
          moderate_cells INTEGER NOT NULL,
          heavy_cells INTEGER NOT NULL,
          torrential_cells INTEGER NOT NULL,
          mean_rate_mm_hr REAL NOT NULL,
          peak_rate_mm_hr REAL NOT NULL,
          ingested_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (catchment_id, observed_at)
        );

        CREATE INDEX IF NOT EXISTS idx_historical_radar_catchment_zone_dt
          ON historical_radar_catchment(catchment_id, observed_at DESC);

        CREATE INDEX IF NOT EXISTS idx_historical_radar_catchment_dt
          ON historical_radar_catchment(observed_at DESC);

        CREATE TABLE IF NOT EXISTS historical_radar_frames (
          observed_at TEXT PRIMARY KEY,
          grid_tiers TEXT NOT NULL,
          gauge_rates_json TEXT NOT NULL,
          ingested_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE INDEX IF NOT EXISTS idx_historical_radar_frames_dt
          ON historical_radar_frames(observed_at DESC);
      `);
    }
  },
  {
    version: 11,
    name: 'purge_spurious_muchelney_and_unverified_monks_leaze_events',
    up: (db) => {
      // 1. Purge false-positive ENCROACHING / IMPASSABLE events logged on muchelney_access
      // driven by Longload Main Drain (52152) thresholds erroneously applied to embanked River Yeo 52120 [RULE-THRESH-01]
      db.prepare(`
        DELETE FROM telemetry_events
        WHERE asset_id = 'muchelney_access'
      `).run();

      // 2. Purge uncorroborated DIVERTING events logged on monks_leaze_clyse while downstream 52234
      // was flatlined/degraded and no Beer Wall (52157) diversion wave was verified [RULE-PROV-01]
      db.prepare(`
        DELETE FROM telemetry_events
        WHERE asset_id = 'monks_leaze_clyse'
          AND to_state = 'DIVERTING'
          AND narrative NOT LIKE '%Beer Wall 52157%'
      `).run();
    }
  },
  {
    version: 12,
    name: 'purge_falsified_beer_wall_monks_leaze_events',
    up: (db) => {
      // Purge false-positive DIVERTING events on monks_leaze_clyse inferred from Beer Wall (52157)
      // local catchment runoff while downstream intake 52234 was flatlined at 6.729m AOD.
      // Empirically falsified by EA Monk's Leaze Gate optical camera frames (Dec 2026) showing
      // the clyse gate remained completely closed throughout [RULE-PROV-01 / RULE-SUB-01].
      db.prepare(`
        DELETE FROM telemetry_events
        WHERE asset_id = 'monks_leaze_clyse'
          AND to_state = 'DIVERTING'
      `).run();
    }
  },
  {
    version: 13,
    name: 'nullable_stage_maod_and_local_stage_for_relative_events',
    up: (db) => {
      db.exec(`
        CREATE TABLE telemetry_events_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          asset_type TEXT NOT NULL CHECK(asset_type IN ('road', 'polder', 'spillway', 'tidal_gate', 'sluice', 'gauge')),
          asset_id TEXT NOT NULL,
          from_state TEXT CHECK(from_state IS NULL OR from_state IN (
            'PASSABLE', 'ENCROACHING', 'IMPASSABLE',
            'STANDBY', 'DUTY_PUMPING', 'MOBILE_ORDERED', 'MOBILE_ACTIVE', 'CRITICAL',
            'SECURE', 'NEAR_CREST', 'OVERTOPPING',
            'DISCHARGING', 'TIDE_LOCKED',
            'CLOSED', 'DIVERTING', 'THROTTLED', 'REVERSE_LOCK',
            'NORMAL', 'ALERT'
          )),
          to_state TEXT NOT NULL CHECK(to_state IN (
            'PASSABLE', 'ENCROACHING', 'IMPASSABLE',
            'STANDBY', 'DUTY_PUMPING', 'MOBILE_ORDERED', 'MOBILE_ACTIVE', 'CRITICAL',
            'SECURE', 'NEAR_CREST', 'OVERTOPPING',
            'DISCHARGING', 'TIDE_LOCKED',
            'CLOSED', 'DIVERTING', 'THROTTLED', 'REVERSE_LOCK',
            'NORMAL', 'ALERT'
          )),
          severity_tier INTEGER NOT NULL CHECK(severity_tier BETWEEN 1 AND 4),
          start_time TEXT NOT NULL,
          end_time TEXT,
          duration_seconds INTEGER,
          trigger_stage_mAOD REAL,
          peak_stage_mAOD REAL,
          trigger_stage_local_m REAL,
          peak_stage_local_m REAL,
          stage_unit TEXT,
          is_relative_datum INTEGER NOT NULL DEFAULT 0,
          clearance_m REAL,
          camera_id TEXT,
          image_hash TEXT,
          camera_snapshot_id INTEGER,
          narrative TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('ACTIVE', 'CLOSED')),
          peak_time TEXT,
          trigger_rate_15m_m_per_hr REAL,
          trigger_rate_1h_m_per_hr REAL,
          trigger_rate_3h_m_per_hr REAL,
          max_rate_1h_m_per_hr REAL
        );

        INSERT INTO telemetry_events_new (
          id, asset_type, asset_id, from_state, to_state, severity_tier,
          start_time, end_time, duration_seconds,
          trigger_stage_mAOD, peak_stage_mAOD,
          trigger_stage_local_m, peak_stage_local_m, stage_unit, is_relative_datum,
          clearance_m, camera_id, image_hash, camera_snapshot_id, narrative, status,
          peak_time, trigger_rate_15m_m_per_hr, trigger_rate_1h_m_per_hr, trigger_rate_3h_m_per_hr, max_rate_1h_m_per_hr
        )
        SELECT
          id, asset_type, asset_id, from_state, to_state, severity_tier,
          start_time, end_time, duration_seconds,
          CASE WHEN asset_id IN ('52117', '52113') THEN NULL ELSE trigger_stage_mAOD END,
          CASE WHEN asset_id IN ('52117', '52113') THEN NULL ELSE peak_stage_mAOD END,
          CASE WHEN asset_id IN ('52117', '52113') THEN trigger_stage_mAOD ELSE NULL END,
          CASE WHEN asset_id IN ('52117', '52113') THEN peak_stage_mAOD ELSE NULL END,
          CASE WHEN asset_id = '52117' THEN 'mASD' WHEN asset_id = '52113' THEN 'm' ELSE NULL END,
          CASE WHEN asset_id IN ('52117', '52113') THEN 1 ELSE 0 END,
          clearance_m, camera_id, image_hash, camera_snapshot_id, narrative, status,
          peak_time, trigger_rate_15m_m_per_hr, trigger_rate_1h_m_per_hr, trigger_rate_3h_m_per_hr, max_rate_1h_m_per_hr
        FROM telemetry_events;

        DROP TABLE telemetry_events;
        ALTER TABLE telemetry_events_new RENAME TO telemetry_events;

        CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_active_asset
          ON telemetry_events(asset_id) WHERE status = 'ACTIVE';

        CREATE INDEX IF NOT EXISTS idx_telemetry_events_asset
          ON telemetry_events(asset_id, status);

        CREATE INDEX IF NOT EXISTS idx_telemetry_events_start
          ON telemetry_events(start_time DESC);

        CREATE INDEX IF NOT EXISTS idx_telemetry_events_severity
          ON telemetry_events(severity_tier, status);
      `);
    }
  },
  {
    version: 14,
    name: 'provision_cosmos_and_borehole_tables',
    up: (db) => {
      // Dedicated UKCEH COSMOS-UK daily soil moisture / PE and EA Dorset chalk borehole tables
      // Strictly isolated from civil `telemetry_events` ([RULE-ENT-01]) and `historical_radar_*` ([RULE-PROV-01]).
      // `TADHM` is explicitly excluded by schema CHECK constraint (inactive/empty feed, Issue #96).
      db.exec(`
        CREATE TABLE IF NOT EXISTS cosmos_soil_moisture (
          site_id TEXT NOT NULL CHECK(site_id IN ('NWYKE', 'SYDLG')),
          observed_date TEXT NOT NULL,
          cosmos_vwc_pct REAL,
          pe_mm REAL,
          precip_mm REAL,
          is_unchecked_qc_window INTEGER NOT NULL DEFAULT 1 CHECK(is_unchecked_qc_window IN (0, 1)),
          ingested_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (site_id, observed_date)
        );

        CREATE INDEX IF NOT EXISTS idx_cosmos_soil_moisture_site_dt
          ON cosmos_soil_moisture(site_id, observed_date DESC);

        CREATE TABLE IF NOT EXISTS groundwater_boreholes (
          station_id TEXT NOT NULL CHECK(station_id IN ('44239', '44240', '44237', '44236')),
          measure_id TEXT NOT NULL,
          date_time TEXT NOT NULL,
          level_mAOD REAL NOT NULL,
          ingested_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (station_id, date_time)
        );

        CREATE INDEX IF NOT EXISTS idx_groundwater_boreholes_station_dt
          ON groundwater_boreholes(station_id, date_time DESC);

        CREATE TABLE IF NOT EXISTS external_context_sync (
          source_key TEXT PRIMARY KEY,
          last_attempt_at TEXT,
          last_success_at TEXT,
          last_status TEXT NOT NULL,
          last_error TEXT
        );
      `);
    }
  },
  {
    version: 15,
    description: 'Add narrative_history JSON column to ea_warning_events for EA update/escalation evolution snapshots (Issue #91)',
    up(db) {
      const cols = db.prepare('PRAGMA table_info(ea_warning_events)').all().map(c => c.name);
      if (!cols.includes('narrative_history')) {
        db.exec(`ALTER TABLE ea_warning_events ADD COLUMN narrative_history TEXT NOT NULL DEFAULT '[]';`);
      }
    }
  },
  {
    version: 16,
    name: 'add_catchment_id_to_telemetry_events',
    up(db) {
      const cols = db.prepare('PRAGMA table_info(telemetry_events)').all().map(c => c.name);
      if (!cols.includes('catchment_id')) {
        db.exec(`
          ALTER TABLE telemetry_events
            ADD COLUMN catchment_id TEXT CHECK(
              catchment_id IS NULL OR catchment_id IN ('tone', 'parrett', 'yeo_isle', 'sowy_ksd', 'estuary')
            );
        `);
      }

      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_telemetry_events_catchment_start
          ON telemetry_events(catchment_id, start_time DESC);
      `);

      const backfillStmt = db.prepare(`
        UPDATE telemetry_events
        SET catchment_id = ?
        WHERE asset_id = ? AND catchment_id IS NULL
      `);

      for (const assetDef of Object.values(ASSET_DEFINITIONS)) {
        if (assetDef && assetDef.asset_id && assetDef.catchment_id) {
          backfillStmt.run(assetDef.catchment_id, assetDef.asset_id);
        }
      }

      const auxFallbacks = ['52234', 'E9094', '52152', '52155'];
      for (const stId of auxFallbacks) {
        const cId = resolveStationCatchmentId(stId);
        if (cId) {
          backfillStmt.run(cId, stId);
        }
      }
    }
  },
  {
    version: 17,
    name: 'provision_causal_changelog_events',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS causal_changelog_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          occurred_at TEXT NOT NULL,
          catchment_id TEXT NOT NULL CHECK(
            catchment_id IN ('tone', 'parrett', 'yeo_isle', 'sowy_ksd', 'estuary', 'somerset')
          ),
          station_id TEXT,
          asset_id TEXT,
          event_class TEXT NOT NULL CHECK(
            event_class IN ('context', 'precursor', 'asset_state', 'ea_warning', 'ops_health')
          ),
          normalized_severity INTEGER NOT NULL CHECK(normalized_severity BETWEEN 1 AND 4),
          transition_type TEXT NOT NULL CHECK(
            transition_type IN (
              'OPEN', 'ESCALATE', 'CREST', 'DEESCALATE', 'CLOSE',
              'RAISED', 'UPDATED', 'CLEARED',
              'EPISODE_START', 'EPISODE_PEAK', 'EPISODE_END',
              'REGIME_SHIFT', 'HEALTH_CHANGE'
            )
          ),
          episode_key TEXT NOT NULL,
          episode_instance_key TEXT NOT NULL,
          started_at TEXT NOT NULL,
          from_state TEXT,
          to_state TEXT,
          summary_text TEXT NOT NULL,
          context_snapshot_json TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE INDEX IF NOT EXISTS idx_causal_changelog_occurred
          ON causal_changelog_events(occurred_at DESC);

        CREATE INDEX IF NOT EXISTS idx_causal_changelog_catchment_occurred
          ON causal_changelog_events(catchment_id, occurred_at DESC);

        CREATE INDEX IF NOT EXISTS idx_causal_changelog_class_sev_occurred
          ON causal_changelog_events(event_class, normalized_severity, occurred_at DESC);

        CREATE INDEX IF NOT EXISTS idx_causal_changelog_episode
          ON causal_changelog_events(episode_key, occurred_at DESC);

        CREATE INDEX IF NOT EXISTS idx_causal_changelog_instance_started
          ON causal_changelog_events(episode_instance_key, started_at ASC, occurred_at ASC);

        CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_causal_changelog_step
          ON causal_changelog_events(episode_instance_key, transition_type, occurred_at);

        CREATE TABLE IF NOT EXISTS causal_episode_state (
          episode_key TEXT PRIMARY KEY,
          active_instance_key TEXT,
          event_class TEXT NOT NULL,
          catchment_id TEXT NOT NULL,
          station_id TEXT,
          asset_id TEXT,
          is_active INTEGER NOT NULL DEFAULT 0 CHECK(is_active IN (0, 1)),
          current_state TEXT,
          normalized_severity INTEGER NOT NULL DEFAULT 1,
          started_at TEXT,
          last_transition_at TEXT NOT NULL,
          last_peak_at TEXT,
          last_cleared_at TEXT,
          peak_value REAL,
          consec_start_count INTEGER NOT NULL DEFAULT 0,
          consec_clear_count INTEGER NOT NULL DEFAULT 0,
          metadata_json TEXT NOT NULL DEFAULT '{}'
        );
      `);
    }
  },
  {
    version: 18,
    name: 'provision_met_office_warnings_and_forecasts',
    up(db) {
      db.exec(`
        ${WEATHER_WARNINGS_DDL}

        ${RAINFALL_FORECASTS_DDL}
      `);
    }
  },
  {
    version: 19,
    name: 'provision_weather_warning_revisions',
    up(db) {
      db.exec(WEATHER_WARNING_REVISIONS_DDL);
    }
  },
  {
    version: 20,
    name: 'provision_hydrology_flow_readings',
    up(db) {
      db.exec(HYDROLOGY_FLOW_READINGS_DDL);
    }
  },
  {
    version: 21,
    name: 'add_historical_telemetry_date_time_index',
    up(db) {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_historical_telemetry_date_time
          ON historical_telemetry(date_time DESC);
      `);
    }
  },
  {
    version: 22,
    name: 'expand_catchment_checks_for_brue_sheppey',
    up(db) {
      db.exec(`
        CREATE TABLE telemetry_events_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          asset_type TEXT NOT NULL CHECK(asset_type IN ('road', 'polder', 'spillway', 'tidal_gate', 'sluice', 'gauge')),
          asset_id TEXT NOT NULL,
          from_state TEXT CHECK(from_state IS NULL OR from_state IN (
            'PASSABLE', 'ENCROACHING', 'IMPASSABLE',
            'STANDBY', 'DUTY_PUMPING', 'MOBILE_ORDERED', 'MOBILE_ACTIVE', 'CRITICAL',
            'SECURE', 'NEAR_CREST', 'OVERTOPPING',
            'DISCHARGING', 'TIDE_LOCKED',
            'CLOSED', 'DIVERTING', 'THROTTLED', 'REVERSE_LOCK',
            'NORMAL', 'ALERT'
          )),
          to_state TEXT NOT NULL CHECK(to_state IN (
            'PASSABLE', 'ENCROACHING', 'IMPASSABLE',
            'STANDBY', 'DUTY_PUMPING', 'MOBILE_ORDERED', 'MOBILE_ACTIVE', 'CRITICAL',
            'SECURE', 'NEAR_CREST', 'OVERTOPPING',
            'DISCHARGING', 'TIDE_LOCKED',
            'CLOSED', 'DIVERTING', 'THROTTLED', 'REVERSE_LOCK',
            'NORMAL', 'ALERT'
          )),
          severity_tier INTEGER NOT NULL CHECK(severity_tier BETWEEN 1 AND 4),
          start_time TEXT NOT NULL,
          end_time TEXT,
          duration_seconds INTEGER,
          trigger_stage_mAOD REAL,
          peak_stage_mAOD REAL,
          trigger_stage_local_m REAL,
          peak_stage_local_m REAL,
          stage_unit TEXT,
          is_relative_datum INTEGER NOT NULL DEFAULT 0,
          clearance_m REAL,
          camera_id TEXT,
          image_hash TEXT,
          camera_snapshot_id INTEGER,
          narrative TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('ACTIVE', 'CLOSED')),
          peak_time TEXT,
          trigger_rate_15m_m_per_hr REAL,
          trigger_rate_1h_m_per_hr REAL,
          trigger_rate_3h_m_per_hr REAL,
          max_rate_1h_m_per_hr REAL,
          catchment_id TEXT CHECK(
            catchment_id IS NULL OR catchment_id IN ('tone', 'parrett', 'yeo_isle', 'sowy_ksd', 'estuary', 'brue_sheppey')
          )
        );

        INSERT INTO telemetry_events_new (
          id, asset_type, asset_id, from_state, to_state, severity_tier,
          start_time, end_time, duration_seconds,
          trigger_stage_mAOD, peak_stage_mAOD,
          trigger_stage_local_m, peak_stage_local_m, stage_unit, is_relative_datum,
          clearance_m, camera_id, image_hash, camera_snapshot_id, narrative, status,
          peak_time, trigger_rate_15m_m_per_hr, trigger_rate_1h_m_per_hr, trigger_rate_3h_m_per_hr, max_rate_1h_m_per_hr,
          catchment_id
        )
        SELECT
          id, asset_type, asset_id, from_state, to_state, severity_tier,
          start_time, end_time, duration_seconds,
          trigger_stage_mAOD, peak_stage_mAOD,
          trigger_stage_local_m, peak_stage_local_m, stage_unit, is_relative_datum,
          clearance_m, camera_id, image_hash, camera_snapshot_id, narrative, status,
          peak_time, trigger_rate_15m_m_per_hr, trigger_rate_1h_m_per_hr, trigger_rate_3h_m_per_hr, max_rate_1h_m_per_hr,
          catchment_id
        FROM telemetry_events;

        DROP TABLE telemetry_events;
        ALTER TABLE telemetry_events_new RENAME TO telemetry_events;

        CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_active_asset
          ON telemetry_events(asset_id) WHERE status = 'ACTIVE';

        CREATE INDEX IF NOT EXISTS idx_telemetry_events_asset
          ON telemetry_events(asset_id, status);

        CREATE INDEX IF NOT EXISTS idx_telemetry_events_start
          ON telemetry_events(start_time DESC);

        CREATE INDEX IF NOT EXISTS idx_telemetry_events_severity
          ON telemetry_events(severity_tier, status);

        CREATE INDEX IF NOT EXISTS idx_telemetry_events_catchment_start
          ON telemetry_events(catchment_id, start_time DESC);

        CREATE TABLE causal_changelog_events_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          occurred_at TEXT NOT NULL,
          catchment_id TEXT NOT NULL CHECK(
            catchment_id IN ('tone', 'parrett', 'yeo_isle', 'sowy_ksd', 'estuary', 'somerset', 'brue_sheppey')
          ),
          station_id TEXT,
          asset_id TEXT,
          event_class TEXT NOT NULL CHECK(
            event_class IN ('context', 'precursor', 'asset_state', 'ea_warning', 'ops_health')
          ),
          normalized_severity INTEGER NOT NULL CHECK(normalized_severity BETWEEN 1 AND 4),
          transition_type TEXT NOT NULL CHECK(
            transition_type IN (
              'OPEN', 'ESCALATE', 'CREST', 'DEESCALATE', 'CLOSE',
              'RAISED', 'UPDATED', 'CLEARED',
              'EPISODE_START', 'EPISODE_PEAK', 'EPISODE_END',
              'REGIME_SHIFT', 'HEALTH_CHANGE'
            )
          ),
          episode_key TEXT NOT NULL,
          episode_instance_key TEXT NOT NULL,
          started_at TEXT NOT NULL,
          from_state TEXT,
          to_state TEXT,
          summary_text TEXT NOT NULL,
          context_snapshot_json TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        INSERT INTO causal_changelog_events_new (
          id, occurred_at, catchment_id, station_id, asset_id, event_class,
          normalized_severity, transition_type, episode_key, episode_instance_key,
          started_at, from_state, to_state, summary_text, context_snapshot_json, created_at
        )
        SELECT
          id, occurred_at, catchment_id, station_id, asset_id, event_class,
          normalized_severity, transition_type, episode_key, episode_instance_key,
          started_at, from_state, to_state, summary_text, context_snapshot_json, created_at
        FROM causal_changelog_events;

        DROP TABLE causal_changelog_events;
        ALTER TABLE causal_changelog_events_new RENAME TO causal_changelog_events;

        CREATE INDEX IF NOT EXISTS idx_causal_changelog_occurred
          ON causal_changelog_events(occurred_at DESC);

        CREATE INDEX IF NOT EXISTS idx_causal_changelog_catchment_occurred
          ON causal_changelog_events(catchment_id, occurred_at DESC);

        CREATE INDEX IF NOT EXISTS idx_causal_changelog_class_sev_occurred
          ON causal_changelog_events(event_class, normalized_severity, occurred_at DESC);

        CREATE INDEX IF NOT EXISTS idx_causal_changelog_episode
          ON causal_changelog_events(episode_key, occurred_at DESC);

        CREATE INDEX IF NOT EXISTS idx_causal_changelog_instance_started
          ON causal_changelog_events(episode_instance_key, started_at ASC, occurred_at ASC);

        CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_causal_changelog_step
          ON causal_changelog_events(episode_instance_key, transition_type, occurred_at);
      `);
    }
  },
  {
    version: 23,
    name: 'expand_catchment_checks_for_axe_cheddar',
    up(db) {
      db.exec(`
        CREATE TABLE telemetry_events_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          asset_type TEXT NOT NULL CHECK(asset_type IN ('road', 'polder', 'spillway', 'tidal_gate', 'sluice', 'gauge')),
          asset_id TEXT NOT NULL,
          from_state TEXT CHECK(from_state IS NULL OR from_state IN (
            'PASSABLE', 'ENCROACHING', 'IMPASSABLE',
            'STANDBY', 'DUTY_PUMPING', 'MOBILE_ORDERED', 'MOBILE_ACTIVE', 'CRITICAL',
            'SECURE', 'NEAR_CREST', 'OVERTOPPING',
            'DISCHARGING', 'TIDE_LOCKED',
            'CLOSED', 'DIVERTING', 'THROTTLED', 'REVERSE_LOCK',
            'NORMAL', 'ALERT'
          )),
          to_state TEXT NOT NULL CHECK(to_state IN (
            'PASSABLE', 'ENCROACHING', 'IMPASSABLE',
            'STANDBY', 'DUTY_PUMPING', 'MOBILE_ORDERED', 'MOBILE_ACTIVE', 'CRITICAL',
            'SECURE', 'NEAR_CREST', 'OVERTOPPING',
            'DISCHARGING', 'TIDE_LOCKED',
            'CLOSED', 'DIVERTING', 'THROTTLED', 'REVERSE_LOCK',
            'NORMAL', 'ALERT'
          )),
          severity_tier INTEGER NOT NULL CHECK(severity_tier BETWEEN 1 AND 4),
          start_time TEXT NOT NULL,
          end_time TEXT,
          duration_seconds INTEGER,
          trigger_stage_mAOD REAL,
          peak_stage_mAOD REAL,
          trigger_stage_local_m REAL,
          peak_stage_local_m REAL,
          stage_unit TEXT,
          is_relative_datum INTEGER NOT NULL DEFAULT 0,
          clearance_m REAL,
          camera_id TEXT,
          image_hash TEXT,
          camera_snapshot_id INTEGER,
          narrative TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('ACTIVE', 'CLOSED')),
          peak_time TEXT,
          trigger_rate_15m_m_per_hr REAL,
          trigger_rate_1h_m_per_hr REAL,
          trigger_rate_3h_m_per_hr REAL,
          max_rate_1h_m_per_hr REAL,
          catchment_id TEXT CHECK(
            catchment_id IS NULL OR catchment_id IN ('tone', 'parrett', 'yeo_isle', 'sowy_ksd', 'estuary', 'brue_sheppey', 'axe_cheddar')
          )
        );

        INSERT INTO telemetry_events_new (
          id, asset_type, asset_id, from_state, to_state, severity_tier,
          start_time, end_time, duration_seconds,
          trigger_stage_mAOD, peak_stage_mAOD,
          trigger_stage_local_m, peak_stage_local_m, stage_unit, is_relative_datum,
          clearance_m, camera_id, image_hash, camera_snapshot_id, narrative, status,
          peak_time, trigger_rate_15m_m_per_hr, trigger_rate_1h_m_per_hr, trigger_rate_3h_m_per_hr, max_rate_1h_m_per_hr,
          catchment_id
        )
        SELECT
          id, asset_type, asset_id, from_state, to_state, severity_tier,
          start_time, end_time, duration_seconds,
          trigger_stage_mAOD, peak_stage_mAOD,
          trigger_stage_local_m, peak_stage_local_m, stage_unit, is_relative_datum,
          clearance_m, camera_id, image_hash, camera_snapshot_id, narrative, status,
          peak_time, trigger_rate_15m_m_per_hr, trigger_rate_1h_m_per_hr, trigger_rate_3h_m_per_hr, max_rate_1h_m_per_hr,
          catchment_id
        FROM telemetry_events;

        DROP TABLE telemetry_events;
        ALTER TABLE telemetry_events_new RENAME TO telemetry_events;

        CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_active_asset
          ON telemetry_events(asset_id) WHERE status = 'ACTIVE';

        CREATE INDEX IF NOT EXISTS idx_telemetry_events_asset
          ON telemetry_events(asset_id, status);

        CREATE INDEX IF NOT EXISTS idx_telemetry_events_start
          ON telemetry_events(start_time DESC);

        CREATE INDEX IF NOT EXISTS idx_telemetry_events_severity
          ON telemetry_events(severity_tier, status);

        CREATE INDEX IF NOT EXISTS idx_telemetry_events_catchment_start
          ON telemetry_events(catchment_id, start_time DESC);

        CREATE TABLE causal_changelog_events_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          occurred_at TEXT NOT NULL,
          catchment_id TEXT NOT NULL CHECK(
            catchment_id IN ('tone', 'parrett', 'yeo_isle', 'sowy_ksd', 'estuary', 'somerset', 'brue_sheppey', 'axe_cheddar')
          ),
          station_id TEXT,
          asset_id TEXT,
          event_class TEXT NOT NULL CHECK(
            event_class IN ('context', 'precursor', 'asset_state', 'ea_warning', 'ops_health')
          ),
          normalized_severity INTEGER NOT NULL CHECK(normalized_severity BETWEEN 1 AND 4),
          transition_type TEXT NOT NULL CHECK(
            transition_type IN (
              'OPEN', 'ESCALATE', 'CREST', 'DEESCALATE', 'CLOSE',
              'RAISED', 'UPDATED', 'CLEARED',
              'EPISODE_START', 'EPISODE_PEAK', 'EPISODE_END',
              'REGIME_SHIFT', 'HEALTH_CHANGE'
            )
          ),
          episode_key TEXT NOT NULL,
          episode_instance_key TEXT NOT NULL,
          started_at TEXT NOT NULL,
          from_state TEXT,
          to_state TEXT,
          summary_text TEXT NOT NULL,
          context_snapshot_json TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        INSERT INTO causal_changelog_events_new (
          id, occurred_at, catchment_id, station_id, asset_id, event_class,
          normalized_severity, transition_type, episode_key, episode_instance_key,
          started_at, from_state, to_state, summary_text, context_snapshot_json, created_at
        )
        SELECT
          id, occurred_at, catchment_id, station_id, asset_id, event_class,
          normalized_severity, transition_type, episode_key, episode_instance_key,
          started_at, from_state, to_state, summary_text, context_snapshot_json, created_at
        FROM causal_changelog_events;

        DROP TABLE causal_changelog_events;
        ALTER TABLE causal_changelog_events_new RENAME TO causal_changelog_events;

        CREATE INDEX IF NOT EXISTS idx_causal_changelog_occurred
          ON causal_changelog_events(occurred_at DESC);

        CREATE INDEX IF NOT EXISTS idx_causal_changelog_catchment_occurred
          ON causal_changelog_events(catchment_id, occurred_at DESC);

        CREATE INDEX IF NOT EXISTS idx_causal_changelog_class_sev_occurred
          ON causal_changelog_events(event_class, normalized_severity, occurred_at DESC);

        CREATE INDEX IF NOT EXISTS idx_causal_changelog_episode
          ON causal_changelog_events(episode_key, occurred_at DESC);

        CREATE INDEX IF NOT EXISTS idx_causal_changelog_instance_started
          ON causal_changelog_events(episode_instance_key, started_at ASC, occurred_at ASC);

        CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_causal_changelog_step
          ON causal_changelog_events(episode_instance_key, transition_type, occurred_at);
      `);
    }
  },
  {
    version: 24,
    name: 'provision_historical_headwater_baseflow',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS historical_headwater_baseflow (
          station_id TEXT NOT NULL CHECK(station_id IN ('52108', '52109', '52116', '52114')),
          obs_date TEXT NOT NULL,
          min_stage_mAOD REAL NOT NULL,
          raw_value REAL NOT NULL,
          source TEXT NOT NULL CHECK(source IN ('ea_hydrology_qualified', 'ea_15m_live')),
          quality TEXT,
          ingested_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (station_id, obs_date)
        );
        CREATE INDEX IF NOT EXISTS idx_headwater_baseflow_date
          ON historical_headwater_baseflow (obs_date DESC, station_id);
      `);
    }
  }
];

/**
 * Executes all pending database migrations in sequential order.
 * Wraps each migration in an atomic transaction and updates PRAGMA user_version.
 * 
 * @param {import('better-sqlite3').Database} db
 * @returns {number} The current user_version after running migrations
 */
export function runMigrations(db) {
  const currentVersion = db.pragma('user_version', { simple: true });

  for (const migration of MIGRATIONS) {
    if (migration.version > currentVersion) {
      db.transaction(() => {
        migration.up(db);
        db.pragma(`user_version = ${migration.version}`);
      })();
    }
  }

  return db.pragma('user_version', { simple: true });
}
