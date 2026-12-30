import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigrations, CANONICAL_ASSET_TYPES, CANONICAL_STATES, MIGRATIONS } from '../src/js/db_migrations.js';

test('Database Migrations: runMigrations cleanly upgrades fresh database from 0 to 24', () => {
  const db = new Database(':memory:');
  assert.equal(db.pragma('user_version', { simple: true }), 0);

  const finalVersion = runMigrations(db);
  assert.equal(finalVersion, 24);
  assert.equal(db.pragma('user_version', { simple: true }), 24);

  // Verify all expected tables exist
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
  assert.ok(tables.includes('telemetry'));
  assert.ok(tables.includes('historical_telemetry'));
  assert.ok(tables.includes('camera_analysis'));
  assert.ok(tables.includes('telemetry_events'));
  assert.ok(tables.includes('ea_warning_events'));
  assert.ok(tables.includes('historical_rainfall'));
  assert.ok(tables.includes('historical_radar_catchment'));
  assert.ok(tables.includes('historical_radar_frames'));
  assert.ok(tables.includes('cosmos_soil_moisture'));
  assert.ok(tables.includes('groundwater_boreholes'));
  assert.ok(tables.includes('external_context_sync'));
  assert.ok(tables.includes('causal_changelog_events'));
  assert.ok(tables.includes('causal_episode_state'));
  assert.ok(tables.includes('weather_warnings'));
  assert.ok(tables.includes('weather_warning_revisions'));
  assert.ok(tables.includes('rainfall_forecasts'));
  assert.ok(tables.includes('historical_headwater_baseflow'));

  // Verify legacy spill_events has been dropped [RULE-CALC-01, RULE-ENT-01]
  assert.ok(!tables.includes('spill_events'), 'spill_events must be dropped in migration 3');

  // Calling runMigrations again is idempotent
  const secondRun = runMigrations(db);
  assert.equal(secondRun, 24);
});

test('Database Migrations: upgrades cleanly from version 1 to version 24', () => {
  const db = new Database(':memory:');
  
  // Apply only migration 1
  MIGRATIONS[0].up(db);
  db.pragma('user_version = 1');
  assert.equal(db.pragma('user_version', { simple: true }), 1);

  // Verify spill_events exists and telemetry_events does NOT exist yet at v1
  const tablesV1 = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
  assert.ok(tablesV1.includes('spill_events'));
  assert.ok(!tablesV1.includes('telemetry_events'));

  // Now runMigrations - should upgrade to latest (24)
  const upgradedVersion = runMigrations(db);
  assert.equal(upgradedVersion, 24);
  assert.equal(db.pragma('user_version', { simple: true }), 24);

  const tablesV3 = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
  assert.ok(tablesV3.includes('telemetry_events'));
  assert.ok(tablesV3.includes('ea_warning_events'));
  assert.ok(tablesV3.includes('historical_rainfall'));
  assert.ok(tablesV3.includes('historical_radar_catchment'));
  assert.ok(!tablesV3.includes('spill_events'), 'spill_events must be dropped after migration 3');
});

test('Database Migrations: upgrades cleanly from version 2 to version 10', () => {
  const db = new Database(':memory:');
  
  // Apply migrations 1 and 2
  MIGRATIONS[0].up(db);
  MIGRATIONS[1].up(db);
  db.pragma('user_version = 2');
  assert.equal(db.pragma('user_version', { simple: true }), 2);

  // Verify both spill_events and telemetry_events exist at v2
  const tablesV2 = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
  assert.ok(tablesV2.includes('spill_events'));
  assert.ok(tablesV2.includes('telemetry_events'));

  // Now runMigrations - should upgrade to latest (24) and drop spill_events
  const upgradedVersion = runMigrations(db);
  assert.equal(upgradedVersion, 24);
  assert.equal(db.pragma('user_version', { simple: true }), 24);

  const tablesV3 = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
  assert.ok(tablesV3.includes('telemetry_events'));
  assert.ok(tablesV3.includes('ea_warning_events'));
  assert.ok(tablesV3.includes('historical_rainfall'));
  assert.ok(tablesV3.includes('historical_radar_catchment'));
  assert.ok(!tablesV3.includes('spill_events'), 'spill_events must be dropped after migration 3');
});

test('Database Migrations: migration 3 drop table is idempotent', () => {
  const db = new Database(':memory:');
  runMigrations(db);
  assert.equal(db.pragma('user_version', { simple: true }), 24);

  // Directly running migration 3 up function again must not throw
  assert.doesNotThrow(() => {
    MIGRATIONS[2].up(db);
  });

  // Calling runMigrations again on v24 must remain 24
  const rerun = runMigrations(db);
  assert.equal(rerun, 24);
});

test('Database Migrations: migration 4 purges spurious monks_leaze_clyse baseflow REVERSE_LOCK events', () => {
  const db = new Database(':memory:');
  // Run up to version 3
  MIGRATIONS[0].up(db);
  MIGRATIONS[1].up(db);
  MIGRATIONS[2].up(db);
  db.pragma('user_version = 3');

  // Insert seed events:
  // 1. Spurious monks_leaze_clyse reverse lock during baseflow (6.72m)
  // 2. Legitimate monks_leaze_clyse reverse lock during flood (7.30m)
  // 3. Other asset event (dunball_outfall tide locked)
  const insertStmt = db.prepare(`
    INSERT INTO telemetry_events (
      asset_type, asset_id, to_state, severity_tier, start_time,
      trigger_stage_mAOD, peak_stage_mAOD, narrative, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  insertStmt.run('sluice', 'monks_leaze_clyse', 'REVERSE_LOCK', 3, '2026-11-05T12:00:00Z', 6.72, 6.73, 'Spurious baseflow', 'ACTIVE');
  insertStmt.run('sluice', 'monks_leaze_clyse', 'REVERSE_LOCK', 3, '2026-11-05T18:00:00Z', 7.30, 7.45, 'Real flood reverse lock', 'CLOSED');
  insertStmt.run('tidal_gate', 'dunball_outfall', 'TIDE_LOCKED', 2, '2026-11-05T14:00:00Z', 6.50, 6.80, 'High tide', 'CLOSED');

  assert.equal(db.prepare("SELECT count(*) as c FROM telemetry_events").get().c, 3);

  // Run migrations up to latest
  const finalVersion = runMigrations(db);
  assert.equal(finalVersion, 24);
  assert.equal(db.pragma('user_version', { simple: true }), 24);

  const remaining = db.prepare("SELECT * FROM telemetry_events ORDER BY id ASC").all();
  assert.equal(remaining.length, 2, 'Spurious baseflow event must be deleted; valid flood & other events preserved');
  assert.equal(remaining[0].trigger_stage_mAOD, 7.30, 'Real flood event preserved');
  assert.equal(remaining[1].asset_id, 'dunball_outfall', 'Other asset event preserved');
});

test('Database Migrations: migration 6 purges spurious curry_moor dry-weather duty pumping events and unblocks unique active index', () => {
  const db = new Database(':memory:');
  // Run up to version 5
  for (let i = 0; i < 5; i++) {
    MIGRATIONS[i].up(db);
  }
  db.pragma('user_version = 5');

  const insertStmt = db.prepare(`
    INSERT INTO telemetry_events (
      asset_type, asset_id, to_state, severity_tier, start_time,
      trigger_stage_mAOD, peak_stage_mAOD, narrative, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // 1. Spurious active session on curry_moor recorded at 4.47m (under old 4.30m threshold during normal float cycling)
  insertStmt.run('polder', 'curry_moor', 'DUTY_PUMPING', 2, '2026-11-06T00:00:00Z', 4.35, 4.47, 'False duty pumping', 'ACTIVE');

  // 2. Closed spurious event on curry_moor at 4.42m
  insertStmt.run('polder', 'curry_moor', 'DUTY_PUMPING', 2, '2026-11-05T00:00:00Z', 4.32, 4.42, 'Closed false duty pumping', 'CLOSED');

  // 3. Legitimate flood event on curry_moor at 4.75m (> 4.55m)
  insertStmt.run('polder', 'curry_moor', 'DUTY_PUMPING', 2, '2026-11-07T00:00:00Z', 4.60, 4.75, 'Real flood duty pumping', 'CLOSED');

  // 4. Other asset event
  insertStmt.run('road', 'cuts_road', 'IMPASSABLE', 4, '2026-11-07T02:00:00Z', 7.40, 7.55, 'Flooded', 'CLOSED');

  assert.equal(db.prepare("SELECT count(*) as c FROM telemetry_events").get().c, 4);

  // Run migrations up to latest
  const finalVersion = runMigrations(db);
  assert.equal(finalVersion, 24);
  assert.equal(db.pragma('user_version', { simple: true }), 24);

  const remaining = db.prepare("SELECT * FROM telemetry_events ORDER BY id ASC").all();
  assert.equal(remaining.length, 2, 'Both spurious events (< 4.55m) must be deleted; legitimate event & other asset preserved');
  assert.equal(remaining[0].trigger_stage_mAOD, 4.60, 'Legitimate flood event preserved');
  assert.equal(remaining[1].asset_id, 'cuts_road', 'Cuts road event preserved');

  // Verify unique active index is unblocked: inserting a new active event on curry_moor must succeed
  assert.doesNotThrow(() => {
    insertStmt.run('polder', 'curry_moor', 'DUTY_PUMPING', 2, '2026-11-08T00:00:00Z', 4.58, 4.62, 'New flood event', 'ACTIVE');
  });
});

test('Database Migrations: migration 8 purges spurious bicknells_bridge_access, wet_moor, and routine dunball_outfall tide-lock events', () => {
  const db = new Database(':memory:');
  // Run up to version 7
  for (let i = 0; i < 7; i++) {
    MIGRATIONS[i].up(db);
  }
  db.pragma('user_version = 7');

  const insertStmt = db.prepare(`
    INSERT INTO telemetry_events (
      asset_type, asset_id, to_state, severity_tier, start_time,
      trigger_stage_mAOD, peak_stage_mAOD, narrative, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // 1. Spurious bicknells_bridge_access ENCROACHING event at 7.05m AOD
  insertStmt.run('road', 'bicknells_bridge_access', 'ENCROACHING', 3, '2026-11-18T12:00:00Z', 7.01, 7.12, 'Spurious road encroachment', 'CLOSED');
  // 2. Spurious wet_moor ACTIVE DUTY_PUMPING event at 6.84m AOD
  insertStmt.run('polder', 'wet_moor', 'DUTY_PUMPING', 2, '2026-11-18T14:00:00Z', 6.78, 7.02, 'Spurious Yeo river baseflow duty pumping', 'ACTIVE');
  // 3. Routine semi-diurnal dunball_outfall TIDE_LOCKED event (peak 5.67m < 6.50m, severity 2)
  insertStmt.run('tidal_gate', 'dunball_outfall', 'TIDE_LOCKED', 2, '2026-11-18T16:00:00Z', 3.21, 5.67, 'Routine high tide', 'CLOSED');
  // 4. Genuine storm surge dunball_outfall TIDE_LOCKED event (peak 6.72m >= 6.50m)
  insertStmt.run('tidal_gate', 'dunball_outfall', 'TIDE_LOCKED', 2, '2026-11-17T08:00:00Z', 6.52, 6.72, 'Storm surge tide lock', 'CLOSED');
  // 5. Genuine extended tide-lock dunball_outfall event (severity 3)
  insertStmt.run('tidal_gate', 'dunball_outfall', 'TIDE_LOCKED', 3, '2026-11-16T08:00:00Z', 4.10, 5.80, 'Extended tide-lock >14h', 'CLOSED');
  // 6. Legitimate cuts_road road event
  insertStmt.run('road', 'cuts_road', 'ENCROACHING', 3, '2026-11-18T18:00:00Z', 7.10, 7.20, 'Margin water encroachment', 'CLOSED');

  assert.equal(db.prepare("SELECT count(*) as c FROM telemetry_events").get().c, 6);

  const finalVersion = runMigrations(db);
  assert.equal(finalVersion, 24);

  const remaining = db.prepare("SELECT * FROM telemetry_events ORDER BY id ASC").all();
  assert.equal(remaining.length, 3, 'Spurious bicknells_bridge_access, wet_moor, and routine dunball_outfall events must be deleted');
  assert.equal(remaining[0].peak_stage_mAOD, 6.72, 'Storm surge dunball_outfall event preserved');
  assert.equal(remaining[1].severity_tier, 3, 'Extended tide-lock dunball_outfall event preserved');
  assert.equal(remaining[2].asset_id, 'cuts_road', 'Legitimate cuts_road event preserved');
});

test('Database Migrations: migration 5 adds rate columns to historical_telemetry and telemetry_events and backfills peak_time', () => {
  const db = new Database(':memory:');
  // Run up to version 4
  for (let i = 0; i < 4; i++) {
    MIGRATIONS[i].up(db);
  }
  db.pragma('user_version = 4');

  // Insert seed events into telemetry_events at v4
  db.prepare(`
    INSERT INTO telemetry_events (
      asset_type, asset_id, to_state, severity_tier, start_time,
      trigger_stage_mAOD, peak_stage_mAOD, narrative, status
    ) VALUES ('road', 'cuts_road', 'IMPASSABLE', 4, '2026-11-06T08:30:00Z', 6.20, 6.45, 'Inundated', 'ACTIVE')
  `).run();

  // Run migration 5..latest
  const finalVersion = runMigrations(db);
  assert.equal(finalVersion, 24);

  // Verify historical_telemetry columns
  const histCols = db.prepare("PRAGMA table_info(historical_telemetry)").all().map(c => c.name);
  assert.ok(histCols.includes('delta_15m_m'), 'historical_telemetry must have delta_15m_m');
  assert.ok(histCols.includes('rate_1h_m_per_hr'), 'historical_telemetry must have rate_1h_m_per_hr');
  assert.ok(histCols.includes('rate_3h_m_per_hr'), 'historical_telemetry must have rate_3h_m_per_hr');

  // Verify telemetry_events columns
  const eventCols = db.prepare("PRAGMA table_info(telemetry_events)").all().map(c => c.name);
  assert.ok(eventCols.includes('peak_time'), 'telemetry_events must have peak_time');
  assert.ok(eventCols.includes('trigger_rate_15m_m_per_hr'), 'telemetry_events must have trigger_rate_15m_m_per_hr');
  assert.ok(eventCols.includes('trigger_rate_1h_m_per_hr'), 'telemetry_events must have trigger_rate_1h_m_per_hr');
  assert.ok(eventCols.includes('trigger_rate_3h_m_per_hr'), 'telemetry_events must have trigger_rate_3h_m_per_hr');
  assert.ok(eventCols.includes('max_rate_1h_m_per_hr'), 'telemetry_events must have max_rate_1h_m_per_hr');

  // Verify peak_time was backfilled with start_time
  const event = db.prepare("SELECT * FROM telemetry_events WHERE asset_id = 'cuts_road'").get();
  assert.equal(event.peak_time, '2026-11-06T08:30:00Z');
});

test('Database Migrations: telemetry_events enforces asset_type CHECK constraint', () => {
  const db = new Database(':memory:');
  runMigrations(db);

  const insertStmt = db.prepare(`
    INSERT INTO telemetry_events (
      asset_type, asset_id, to_state, severity_tier, start_time,
      trigger_stage_mAOD, peak_stage_mAOD, narrative, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // Valid asset types should succeed
  for (const assetType of CANONICAL_ASSET_TYPES) {
    const info = insertStmt.run(
      assetType,
      `test_${assetType}`,
      'SECURE',
      1,
      '2026-11-01T12:00:00Z',
      7.00,
      7.00,
      'Nominal test',
      'CLOSED'
    );
    assert.ok(info.changes > 0);
  }

  // Invalid asset type should throw SQLite constraint error
  assert.throws(() => {
    insertStmt.run(
      'invalid_bridge',
      'test_fail',
      'SECURE',
      1,
      '2026-11-01T12:00:00Z',
      7.00,
      7.00,
      'Should fail',
      'CLOSED'
    );
  }, /CHECK constraint failed/);
});

test('Database Migrations: telemetry_events enforces state closed-dictionary CHECK constraint', () => {
  const db = new Database(':memory:');
  runMigrations(db);

  const insertStmt = db.prepare(`
    INSERT INTO telemetry_events (
      asset_type, asset_id, from_state, to_state, severity_tier, start_time,
      trigger_stage_mAOD, peak_stage_mAOD, narrative, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // Valid from_state and to_state
  const info = insertStmt.run(
    'spillway',
    'hookbridge_spillway',
    'SECURE',
    'NEAR_CREST',
    3,
    '2026-11-01T12:00:00Z',
    7.32,
    7.32,
    'Approaching crest test',
    'CLOSED'
  );
  assert.ok(info.changes > 0);

  // from_state can be NULL (initial event opening)
  const initialOpen = insertStmt.run(
    'spillway',
    'baltmoor_wall',
    null,
    'OVERTOPPING',
    4,
    '2026-11-01T12:15:00Z',
    7.82,
    7.82,
    'Overtopping test',
    'CLOSED'
  );
  assert.ok(initialOpen.changes > 0);

  // Invalid to_state must fail
  assert.throws(() => {
    insertStmt.run(
      'spillway',
      'hookbridge_spillway',
      'SECURE',
      'SUPER_FLOODED', // Invalid enum value
      4,
      '2026-11-01T12:30:00Z',
      7.90,
      7.90,
      'Invalid state test',
      'CLOSED'
    );
  }, /CHECK constraint failed/);

  // Invalid from_state must fail
  assert.throws(() => {
    insertStmt.run(
      'spillway',
      'hookbridge_spillway',
      'ALMOST_FULL', // Invalid enum value
      'OVERTOPPING',
      4,
      '2026-11-01T12:30:00Z',
      7.90,
      7.90,
      'Invalid from_state test',
      'CLOSED'
    );
  }, /CHECK constraint failed/);
});

test('Database Migrations: telemetry_events enforces severity_tier between 1 and 4', () => {
  const db = new Database(':memory:');
  runMigrations(db);

  const insertStmt = db.prepare(`
    INSERT INTO telemetry_events (
      asset_type, asset_id, to_state, severity_tier, start_time,
      trigger_stage_mAOD, peak_stage_mAOD, narrative, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // Tiers 1, 2, 3, 4 must succeed
  for (const tier of [1, 2, 3, 4]) {
    const info = insertStmt.run(
      'road',
      `road_tier_${tier}`,
      'PASSABLE',
      tier,
      '2026-11-01T12:00:00Z',
      5.00,
      5.00,
      `Tier ${tier} test`,
      'CLOSED'
    );
    assert.ok(info.changes > 0);
  }

  // Tier 0 must fail
  assert.throws(() => {
    insertStmt.run(
      'road',
      'road_tier_0',
      'PASSABLE',
      0,
      '2026-11-01T12:00:00Z',
      5.00,
      5.00,
      'Tier 0 fail',
      'CLOSED'
    );
  }, /CHECK constraint failed/);

  // Tier 5 must fail
  assert.throws(() => {
    insertStmt.run(
      'road',
      'road_tier_5',
      'PASSABLE',
      5,
      '2026-11-01T12:00:00Z',
      5.00,
      5.00,
      'Tier 5 fail',
      'CLOSED'
    );
  }, /CHECK constraint failed/);
});

test('Database Migrations: partial unique index permits multiple CLOSED events but rejects duplicate ACTIVE events for same asset', () => {
  const db = new Database(':memory:');
  runMigrations(db);

  const insertStmt = db.prepare(`
    INSERT INTO telemetry_events (
      asset_type, asset_id, to_state, severity_tier, start_time, end_time,
      trigger_stage_mAOD, peak_stage_mAOD, narrative, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // First CLOSED event
  insertStmt.run(
    'spillway',
    'hookbridge_spillway',
    'OVERTOPPING',
    4,
    '2026-11-01T10:00:00Z',
    '2026-11-01T11:00:00Z',
    7.50,
    7.60,
    'Historic spill 1',
    'CLOSED'
  );

  // Second CLOSED event for the SAME asset_id (must succeed)
  insertStmt.run(
    'spillway',
    'hookbridge_spillway',
    'OVERTOPPING',
    4,
    '2026-11-01T12:00:00Z',
    '2026-11-01T13:00:00Z',
    7.48,
    7.55,
    'Historic spill 2',
    'CLOSED'
  );

  // First ACTIVE event for hookbridge_spillway (must succeed)
  insertStmt.run(
    'spillway',
    'hookbridge_spillway',
    'OVERTOPPING',
    4,
    '2026-11-01T14:00:00Z',
    null,
    7.52,
    7.52,
    'Current active spill',
    'ACTIVE'
  );

  // Second concurrent ACTIVE event for the SAME asset_id (must throw UNIQUE constraint violation)
  assert.throws(() => {
    insertStmt.run(
      'spillway',
      'hookbridge_spillway',
      'OVERTOPPING',
      4,
      '2026-11-01T14:15:00Z',
      null,
      7.55,
      7.55,
      'Duplicate active spill',
      'ACTIVE'
    );
  }, /UNIQUE constraint failed/);

  // A different asset CAN have an ACTIVE event simultaneously
  const secondAssetInfo = insertStmt.run(
    'spillway',
    'baltmoor_wall',
    'OVERTOPPING',
    4,
    '2026-11-01T14:15:00Z',
    null,
    7.82,
    7.82,
    'Baltmoor active spill',
    'ACTIVE'
  );
  assert.ok(secondAssetInfo.changes > 0);
});

test('Database Migrations: migration 11 purges spurious muchelney_access and unverified monks_leaze_clyse events while preserving verified events', () => {
  const db = new Database(':memory:');

  // Run migrations 1..10
  for (const m of MIGRATIONS.filter(m => m.version <= 10)) {
    db.transaction(() => {
      m.up(db);
      db.pragma(`user_version = ${m.version}`);
    })();
  }
  assert.equal(db.pragma('user_version', { simple: true }), 10);

  const insertStmt = db.prepare(`
    INSERT INTO telemetry_events (
      asset_type, asset_id, from_state, to_state, severity_tier, start_time,
      trigger_stage_mAOD, peak_stage_mAOD, narrative, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // 1. Spurious muchelney_access IMPASSABLE event (driven by embanked River Yeo 52120)
  insertStmt.run('road', 'muchelney_access', 'PASSABLE', 'IMPASSABLE', 4, '2026-11-29T09:30:00Z', 7.96, 7.96, 'Submerged', 'ACTIVE');
  // 2. Unverified monks_leaze_clyse DIVERTING event (no Beer Wall 52157 verification)
  insertStmt.run('sluice', 'monks_leaze_clyse', 'CLOSED', 'DIVERTING', 2, '2026-11-29T09:30:00Z', 8.00, 8.02, 'Penstock gates open: actively diverting excess floodwaters into Sowy Relief Channel.', 'ACTIVE');
  // 3. Verified monks_leaze_clyse DIVERTING event (closed historical event with Beer Wall 52157 confirmation)
  insertStmt.run('sluice', 'monks_leaze_clyse', 'CLOSED', 'DIVERTING', 2, '2026-11-20T06:00:00Z', 7.43, 7.44, 'Penstock gates open: actively diverting excess floodwaters into Sowy Relief Channel. Downstream 52234 stilling-well ponded/flatlined; active diversion wave verified at Beer Wall 52157 (+8cm/h).', 'CLOSED');
  // 4. Legitimate cuts_road event must remain untouched
  insertStmt.run('road', 'cuts_road', 'PASSABLE', 'ENCROACHING', 3, '2026-11-20T09:00:00Z', 7.10, 7.12, 'Margin water', 'CLOSED');

  // Run only migration 11 directly to verify its selective purge
  const mig11 = MIGRATIONS.find(m => m.version === 11);
  db.transaction(() => {
    mig11.up(db);
    db.pragma('user_version = 11');
  })();

  const after11 = db.prepare('SELECT asset_id, to_state, status FROM telemetry_events ORDER BY id').all();
  assert.equal(after11.length, 2);
  assert.equal(after11[0].asset_id, 'monks_leaze_clyse');
  assert.equal(after11[0].status, 'CLOSED');
  assert.equal(after11[1].asset_id, 'cuts_road');

  // Now run migration 12 via runMigrations — must purge Beer-Wall-inferred monks_leaze_clyse DIVERTING events
  // including closed rows whose narrative was overwritten on close, while preserving cuts_road.
  insertStmt.run('sluice', 'monks_leaze_clyse', 'CLOSED', 'DIVERTING', 2, '2026-12-02T06:45:00Z', 8.05, 8.07, "Monk's Leaze Clyse Intake incident concluded after confirmed nominal recovery window.", 'CLOSED');

  const finalVersion = runMigrations(db);
  assert.equal(finalVersion, 24);

  const remaining = db.prepare('SELECT asset_id, to_state, status FROM telemetry_events ORDER BY id').all();
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].asset_id, 'cuts_road');
});

test('Database Migrations: migration 13 allows nullable mAOD event columns and preserves local stage for relative gauges', () => {
  const db = new Database(':memory:');
  for (const m of MIGRATIONS.filter(m => m.version <= 12)) {
    db.transaction(() => {
      m.up(db);
      db.pragma(`user_version = ${m.version}`);
    })();
  }
  db.prepare(`
    INSERT INTO telemetry_events (
      asset_type, asset_id, from_state, to_state, severity_tier, start_time,
      trigger_stage_mAOD, peak_stage_mAOD, narrative, status
    ) VALUES ('gauge', '52117', 'NORMAL', 'ALERT', 3, '2026-12-06T10:00:00Z', 3.45, 3.55, 'Legacy local row', 'ACTIVE')
  `).run();

  const finalVersion = runMigrations(db);
  assert.equal(finalVersion, 24);

  const row = db.prepare("SELECT * FROM telemetry_events WHERE asset_id = '52117'").get();
  assert.equal(row.trigger_stage_mAOD, null);
  assert.equal(row.peak_stage_mAOD, null);
  assert.equal(row.trigger_stage_local_m, 3.45);
  assert.equal(row.peak_stage_local_m, 3.55);
  assert.equal(row.stage_unit, 'mASD');
  assert.equal(row.is_relative_datum, 1);
});

test('Database Migrations: migration 14 provisions cosmos_soil_moisture and groundwater_boreholes with strict site allowlists', () => {
  const db = new Database(':memory:');
  const finalVersion = runMigrations(db);
  assert.equal(finalVersion, 24);

  // Valid COSMOS-UK sites insert cleanly
  const insertCosmos = db.prepare(`
    INSERT INTO cosmos_soil_moisture (site_id, observed_date, cosmos_vwc_pct, pe_mm, precip_mm, is_unchecked_qc_window)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  insertCosmos.run('NWYKE', '2026-12-04T00:00:00Z', 45.3, 0.6, 0.0, 1);
  insertCosmos.run('SYDLG', '2026-12-04T00:00:00Z', 41.7, 0.1, 0.0, 1);

  // Excluded inactive TADHM site is rejected by CHECK constraint
  assert.throws(() => {
    insertCosmos.run('TADHM', '2026-12-04T00:00:00Z', null, null, null, 1);
  }, /CHECK constraint failed/);

  // Valid Dorset chalk boreholes insert cleanly
  const insertBorehole = db.prepare(`
    INSERT INTO groundwater_boreholes (station_id, measure_id, date_time, level_mAOD)
    VALUES (?, ?, ?, ?)
  `);
  insertBorehole.run('44239', '44239-level-groundwater-i-15_min-mAOD', '2026-12-06T09:00:00Z', 106.34);

  assert.throws(() => {
    insertBorehole.run('99999', '99999-level-groundwater-i-15_min-mAOD', '2026-12-06T09:00:00Z', 50.0);
  }, /CHECK constraint failed/);
});

test('Database Migrations: migration 15 adds narrative_history JSON column to ea_warning_events idempotently', () => {
  const db = new Database(':memory:');
  for (const m of MIGRATIONS.filter(m => m.version <= 14)) {
    db.transaction(() => {
      m.up(db);
      db.pragma(`user_version = ${m.version}`);
    })();
  }
  assert.equal(db.pragma('user_version', { simple: true }), 14);

  const finalVersion = runMigrations(db);
  assert.equal(finalVersion, 24);

  const cols = db.prepare('PRAGMA table_info(ea_warning_events)').all().map(c => c.name);
  assert.ok(cols.includes('narrative_history'), 'ea_warning_events must include narrative_history after migration 15');

  // Re-running migration 15 up() must be idempotent
  assert.doesNotThrow(() => {
    MIGRATIONS.find(m => m.version === 15).up(db);
  });
});

test('Database Migrations: migrations 16 & 17 add catchment_id on telemetry_events and provision causal_changelog_events idempotently', () => {
  const db = new Database(':memory:');
  for (const m of MIGRATIONS.filter(m => m.version <= 15)) {
    db.transaction(() => {
      m.up(db);
      db.pragma(`user_version = ${m.version}`);
    })();
  }
  assert.equal(db.pragma('user_version', { simple: true }), 15);

  db.prepare(`
    INSERT INTO telemetry_events (
      asset_type, asset_id, from_state, to_state, severity_tier, start_time,
      trigger_stage_mAOD, peak_stage_mAOD, narrative, status
    ) VALUES
      ('road', 'cuts_road', 'PASSABLE', 'IMPASSABLE', 4, '2026-11-28T10:00:00Z', 7.36, 7.40, 'Cuts Road flooded', 'CLOSED'),
      ('gauge', '52152', 'NORMAL', 'ALERT', 3, '2026-11-28T11:00:00Z', 6.95, 7.05, 'Longload Main Drain alert', 'CLOSED')
  `).run();

  const finalVersion = runMigrations(db);
  assert.equal(finalVersion, 24);

  const eventCols = db.prepare('PRAGMA table_info(telemetry_events)').all().map(c => c.name);
  assert.ok(eventCols.includes('catchment_id'));

  const cutsRow = db.prepare("SELECT catchment_id FROM telemetry_events WHERE asset_id = 'cuts_road'").get();
  assert.equal(cutsRow.catchment_id, 'tone');
  const auxRow = db.prepare("SELECT catchment_id FROM telemetry_events WHERE asset_id = '52152'").get();
  assert.equal(auxRow.catchment_id, 'yeo_isle');

  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
  assert.ok(tables.includes('causal_changelog_events'));
  assert.ok(tables.includes('causal_episode_state'));

  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'causal_changelog_events'").all().map(r => r.name);
  for (const idx of [
    'idx_causal_changelog_occurred',
    'idx_causal_changelog_catchment_occurred',
    'idx_causal_changelog_class_sev_occurred',
    'idx_causal_changelog_episode',
    'idx_causal_changelog_instance_started',
    'idx_unique_causal_changelog_step'
  ]) {
    assert.ok(indexes.includes(idx), `Missing index ${idx}`);
  }

  // Re-running v16 and v17 up() must be idempotent
  assert.doesNotThrow(() => {
    MIGRATIONS.find(m => m.version === 16).up(db);
    MIGRATIONS.find(m => m.version === 17).up(db);
  });
});

test('Database Migrations: migration 19 provisions weather_warning_revisions cleanly and idempotently from v18', () => {
  const db = new Database(':memory:');
  for (const m of MIGRATIONS.filter(m => m.version <= 18)) {
    db.transaction(() => {
      m.up(db);
      db.pragma(`user_version = ${m.version}`);
    })();
  }
  assert.equal(db.pragma('user_version', { simple: true }), 18);

  const finalVersion = runMigrations(db);
  assert.equal(finalVersion, 24);

  const revCols = db.prepare('PRAGMA table_info(weather_warning_revisions)').all().map(c => c.name);
  assert.deepEqual(revCols, [
    'catchment_id',
    'warning_id',
    'content_hash',
    'observed_at',
    'transition_type',
    'warning_level',
    'valid_from',
    'valid_to',
    'headline',
    'description',
    'what_to_expect_json',
    'impact_level',
    'likelihood_level',
    'max_zone_coverage_pct',
    'basin_overlap_km2'
  ]);

  assert.doesNotThrow(() => {
    MIGRATIONS.find(m => m.version === 19).up(db);
  });
});

test('Database Migrations: migration 20 provisions hydrology_flow_readings cleanly and idempotently from v19', () => {
  const db = new Database(':memory:');
  for (const m of MIGRATIONS.filter(m => m.version <= 19)) {
    db.transaction(() => {
      m.up(db);
      db.pragma(`user_version = ${m.version}`);
    })();
  }
  assert.equal(db.pragma('user_version', { simple: true }), 19);

  const finalVersion = runMigrations(db);
  assert.equal(finalVersion, 24);

  const cols = db.prepare('PRAGMA table_info(hydrology_flow_readings)').all().map(c => c.name);
  assert.deepEqual(cols, [
    'measure_id',
    'station_id',
    'date_time',
    'value',
    'quality',
    'fetched_at'
  ]);

  assert.doesNotThrow(() => {
    MIGRATIONS.find(m => m.version === 20).up(db);
  });
});

test('Database Migrations: migration 21 provisions idx_historical_telemetry_date_time cleanly and idempotently from v20', () => {
  const db = new Database(':memory:');
  for (const m of MIGRATIONS.filter(m => m.version <= 20)) {
    db.transaction(() => {
      m.up(db);
      db.pragma(`user_version = ${m.version}`);
    })();
  }
  assert.equal(db.pragma('user_version', { simple: true }), 20);

  const finalVersion = runMigrations(db);
  assert.equal(finalVersion, 24);
  assert.equal(db.pragma('user_version', { simple: true }), 24);

  const indexes = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'historical_telemetry'").all();
  const dtIdx = indexes.find(idx => idx.name === 'idx_historical_telemetry_date_time');
  assert.ok(dtIdx, 'idx_historical_telemetry_date_time must exist on historical_telemetry');
  assert.ok(dtIdx.sql.includes('date_time DESC'), 'idx_historical_telemetry_date_time must index date_time DESC');

  assert.doesNotThrow(() => {
    MIGRATIONS.find(m => m.version === 21).up(db);
  });
});

test('Database Migrations: migration 22 expands catchment_id CHECK constraints for brue_sheppey cleanly and idempotently from v21', () => {
  const db = new Database(':memory:');
  for (const m of MIGRATIONS.filter(m => m.version <= 21)) {
    db.transaction(() => {
      m.up(db);
      db.pragma(`user_version = ${m.version}`);
    })();
  }
  assert.equal(db.pragma('user_version', { simple: true }), 21);

  // Pre-seed a Somerset row in both tables to verify zero data loss during table rebuild
  db.prepare(`
    INSERT INTO telemetry_events (
      asset_type, asset_id, catchment_id, from_state, to_state, severity_tier, start_time, trigger_stage_mAOD, peak_stage_mAOD, narrative, status
    ) VALUES ('road', 'cuts_road', 'tone', 'PASSABLE', 'ENCROACHING', 2, '2026-12-01T10:00:00Z', 7.05, 7.08, 'Pre-migration row', 'CLOSED')
  `).run();
  db.prepare(`
    INSERT INTO causal_changelog_events (
      occurred_at, started_at, catchment_id, event_class, normalized_severity, transition_type, episode_key, episode_instance_key, summary_text, context_snapshot_json
    ) VALUES ('2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z', 'tone', 'asset_state', 2, 'EPISODE_START', 'asset:cuts_road', 'asset:cuts_road:1', 'Pre-migration causal row', '{}')
  `).run();

  const finalVersion = runMigrations(db);
  assert.equal(finalVersion, 24);
  assert.equal(db.pragma('user_version', { simple: true }), 24);

  // Verify pre-seeded rows survived and 'brue_sheppey' is now accepted by CHECK constraints
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM telemetry_events').get().c, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM causal_changelog_events').get().c, 1);

  assert.doesNotThrow(() => {
    db.prepare(`
      INSERT INTO telemetry_events (
        asset_type, asset_id, catchment_id, from_state, to_state, severity_tier, start_time, trigger_stage_mAOD, peak_stage_mAOD, narrative, status
      ) VALUES ('gauge', '52206', 'brue_sheppey', 'NORMAL', 'ALERT', 3, '2026-12-20T10:00:00Z', 8.75, 8.80, 'Brue Clyse Hole alert', 'ACTIVE')
    `).run();
    db.prepare(`
      INSERT INTO causal_changelog_events (
        occurred_at, started_at, catchment_id, event_class, normalized_severity, transition_type, episode_key, episode_instance_key, summary_text, context_snapshot_json
      ) VALUES ('2026-12-20T10:00:00Z', '2026-12-20T10:00:00Z', 'brue_sheppey', 'asset_state', 3, 'EPISODE_START', 'asset:52206', 'asset:52206:1', 'Brue causal row', '{}')
    `).run();
  });

  // Invalid catchment_id still rejected
  assert.throws(() => {
    db.prepare(`
      INSERT INTO telemetry_events (
        asset_type, asset_id, catchment_id, from_state, to_state, severity_tier, start_time, trigger_stage_mAOD, peak_stage_mAOD, narrative, status
      ) VALUES ('gauge', '52206', 'invalid_catchment', 'NORMAL', 'ALERT', 3, '2026-12-20T11:00:00Z', 8.75, 8.80, 'Bad', 'CLOSED')
    `).run();
  });

  // Idempotent rerun on v22
  assert.doesNotThrow(() => {
    MIGRATIONS.find(m => m.version === 22).up(db);
  });
});

test('Database Migrations: migration 23 expands catchment_id CHECK constraints for axe_cheddar cleanly and idempotently from v22', () => {
  const db = new Database(':memory:');
  for (const m of MIGRATIONS.filter(m => m.version <= 22)) {
    db.transaction(() => {
      m.up(db);
      db.pragma(`user_version = ${m.version}`);
    })();
  }
  assert.equal(db.pragma('user_version', { simple: true }), 22);

  db.prepare(`
    INSERT INTO telemetry_events (
      asset_type, asset_id, catchment_id, from_state, to_state, severity_tier, start_time, trigger_stage_mAOD, peak_stage_mAOD, narrative, status
    ) VALUES ('gauge', '52206', 'brue_sheppey', 'NORMAL', 'ALERT', 3, '2026-12-20T10:00:00Z', 8.75, 8.80, 'Pre-migration Brue row', 'CLOSED')
  `).run();
  db.prepare(`
    INSERT INTO causal_changelog_events (
      occurred_at, started_at, catchment_id, event_class, normalized_severity, transition_type, episode_key, episode_instance_key, summary_text, context_snapshot_json
    ) VALUES ('2026-12-20T10:00:00Z', '2026-12-20T10:00:00Z', 'brue_sheppey', 'asset_state', 3, 'EPISODE_START', 'asset:52206', 'asset:52206:1', 'Pre-migration Brue causal row', '{}')
  `).run();

  const finalVersion = runMigrations(db);
  assert.equal(finalVersion, 24);
  assert.equal(db.pragma('user_version', { simple: true }), 24);

  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM telemetry_events').get().c, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM causal_changelog_events').get().c, 1);

  assert.doesNotThrow(() => {
    db.prepare(`
      INSERT INTO telemetry_events (
        asset_type, asset_id, catchment_id, from_state, to_state, severity_tier, start_time, trigger_stage_mAOD, peak_stage_mAOD, narrative, status
      ) VALUES ('gauge', '52205', 'axe_cheddar', 'NORMAL', 'ALERT', 3, '2026-12-28T10:00:00Z', 28.70, 28.75, 'Axe Wookey alert', 'ACTIVE')
    `).run();
    db.prepare(`
      INSERT INTO causal_changelog_events (
        occurred_at, started_at, catchment_id, event_class, normalized_severity, transition_type, episode_key, episode_instance_key, summary_text, context_snapshot_json
      ) VALUES ('2026-12-28T10:00:00Z', '2026-12-28T10:00:00Z', 'axe_cheddar', 'asset_state', 3, 'EPISODE_START', 'asset:52205', 'asset:52205:1', 'Axe causal row', '{}')
    `).run();
  });

  assert.throws(() => {
    db.prepare(`
      INSERT INTO telemetry_events (
        asset_type, asset_id, catchment_id, from_state, to_state, severity_tier, start_time, trigger_stage_mAOD, peak_stage_mAOD, narrative, status
      ) VALUES ('gauge', '52205', 'invalid_catchment', 'NORMAL', 'ALERT', 3, '2026-12-28T11:00:00Z', 28.70, 28.75, 'Bad', 'CLOSED')
    `).run();
  });

  assert.doesNotThrow(() => {
    MIGRATIONS.find(m => m.version === 23).up(db);
  });
});

test('Database Migrations: migration 24 provisions historical_headwater_baseflow cleanly and idempotently from v23', () => {
  const db = new Database(':memory:');
  for (const m of MIGRATIONS.filter(m => m.version <= 23)) {
    db.transaction(() => {
      m.up(db);
      db.pragma(`user_version = ${m.version}`);
    })();
  }
  assert.equal(db.pragma('user_version', { simple: true }), 23);

  const finalVersion = runMigrations(db);
  assert.equal(finalVersion, 24);
  assert.equal(db.pragma('user_version', { simple: true }), 24);

  const cols = db.prepare('PRAGMA table_info(historical_headwater_baseflow)').all().map(c => c.name);
  assert.deepEqual(cols, [
    'station_id',
    'obs_date',
    'min_stage_mAOD',
    'raw_value',
    'source',
    'quality',
    'ingested_at'
  ]);

  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'historical_headwater_baseflow'").all().map(r => r.name);
  assert.ok(idx.includes('idx_headwater_baseflow_date'));

  const insertStmt = db.prepare(`
    INSERT INTO historical_headwater_baseflow (station_id, obs_date, min_stage_mAOD, raw_value, source, quality)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  assert.doesNotThrow(() => {
    insertStmt.run('52108', '2026-12-28', 76.00, 0.31, 'ea_hydrology_qualified', 'Good');
    insertStmt.run('52114', '2026-12-28', 14.91, 0.18, 'ea_15m_live', 'Provisional');
  });

  // Enforce CHECK constraints on station_id and source
  assert.throws(() => {
    insertStmt.run('52127', '2026-12-28', 4.40, 4.40, 'ea_hydrology_qualified', 'Good');
  }, /CHECK constraint failed/);
  assert.throws(() => {
    insertStmt.run('52108', '2026-12-29', 76.00, 0.31, 'manual_override', 'Good');
  }, /CHECK constraint failed/);

  assert.doesNotThrow(() => {
    MIGRATIONS.find(m => m.version === 24).up(db);
  });
});
