import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import Database from 'better-sqlite3';

// Hermetic isolated DB & camera buffer ([RULE-TEST-02]). Must be set before importing server.js.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causal-changelog-'));
process.env.TEST_DB_PATH = path.join(tmpDir, 'telemetry.db');
process.env.CAMERA_BUFFER_DIR = path.join(tmpDir, 'camera_buffer');

const { runMigrations } = await import('../src/js/db_migrations.js');
const {
  STATION_REGISTRY,
  RAINGAUGE_REGISTRY,
  ASSET_DEFINITIONS
} = await import('../src/js/hydro_engine.js');
const {
  processTelemetryEvents,
  resetActiveSessions
} = await import('../src/js/event_manager.js');
const {
  pollAndProcessEAWarnings,
  resetWarningManagerState
} = await import('../src/js/ea_warning_manager.js');
const {
  toUtcIso,
  buildContextSnapshot,
  appendCausalChangelogStep,
  evaluateCausalEpisodes,
  evaluatePrecursorEpisodes,
  evaluateWaveLagEpisodes,
  evaluateTideLockCollisionEpisode,
  evaluateRainBurstEpisodes,
  evaluateKsdRatchetEpisode,
  evaluateCoastalSkewEpisodes,
  evaluateOpsHealthEpisode
} = await import('../src/js/causal_episodes.js');
const { backfillCausalChangelog } = await import('../scripts/backfill_causal_changelog.js');
const {
  formatPatchUpdateText,
  buildMarkdownSummary
} = await import('../src/js/update_formatter.js');
const {
  validateApiEventsPayload,
  validateApiEventsTrailPayload,
  validateApiRainfallPayload,
  validateTidalIntelligence,
  FROZEN_TRAIL_CAVEAT
} = await import('../src/js/contracts/index.js');

const originalFetch = globalThis.fetch;
globalThis.fetch = async () => ({
  ok: false,
  status: 503,
  json: async () => ({})
});

const { server, db } = await import('../server.js');

let testPort;
let baseUrl;

function httpGet(reqPath) {
  return new Promise((resolve, reject) => {
    http.get(`${baseUrl}${reqPath}`, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    }).on('error', reject);
  });
}

function makeCleanUnitDb() {
  const memDb = new Database(':memory:');
  runMigrations(memDb);
  return memDb;
}

function seedBaselineTelemetryForServer(targetDb, nowMs) {
  const nowIso = new Date(nowMs).toISOString();
  const insertTel = targetDb.prepare('INSERT OR REPLACE INTO telemetry (measure_id, readings_json, updated_at) VALUES (?, ?, ?)');
  const insertHist = targetDb.prepare('INSERT OR REPLACE INTO historical_telemetry (measure_id, date_time, value) VALUES (?, ?, ?)');

  for (const reg of Object.values(STATION_REGISTRY)) {
    const raw = reg.is_relative_datum
      ? (reg.fallback_stage_local_m ?? 0.25)
      : ((reg.fallback_stage_mAOD ?? 3.0) - (reg.datum_offset_mAOD || 0));
    const readings = [{ dateTime: nowIso, value: raw }];
    insertTel.run(reg.measure_id, JSON.stringify(readings), nowIso);
    insertHist.run(reg.measure_id, nowIso, raw);
  }
  insertTel.run('52106-level-tidal_level-i-15_min-mAOD', JSON.stringify([{ dateTime: nowIso, value: 1.4 }]), nowIso);
  insertTel.run('E72439-level-tidal_level-Mean-15_min-mAOD', JSON.stringify([{ dateTime: nowIso, value: 1.3 }]), nowIso);
}

test.before(async () => {
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      testPort = server.address().port;
      baseUrl = `http://127.0.0.1:${testPort}`;
      resolve();
    });
  });
});

test.after(async () => {
  globalThis.fetch = originalFetch;
  await new Promise((resolve) => {
    server.close(resolve);
  });
  try { db.close(); } catch { /* already closed */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('1. Migrations v16 & v17 are idempotent, backfill telemetry_events.catchment_id, and create unique step index', () => {
  const unitDb = makeCleanUnitDb();
  const cols = unitDb.prepare('PRAGMA table_info(telemetry_events)').all().map(c => c.name);
  assert.ok(cols.includes('catchment_id'), 'v16 must add telemetry_events.catchment_id');

  const tables = unitDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
  assert.ok(tables.includes('causal_changelog_events'), 'v17 must create causal_changelog_events');
  assert.ok(tables.includes('causal_episode_state'), 'v17 must create causal_episode_state');

  const indexes = unitDb.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name);
  assert.ok(indexes.includes('idx_telemetry_events_catchment_start'));
  assert.ok(indexes.includes('idx_unique_causal_changelog_step'));
  assert.ok(indexes.includes('idx_causal_changelog_instance_started'));

  // Re-running runMigrations must be a no-op
  runMigrations(unitDb);
  const version = unitDb.pragma('user_version', { simple: true });
  assert.ok(version >= 17);
  unitDb.close();
});

test('2. Canonical UTC toISOString() normalization, mixed-offset lexical sorting, and out-of-order replay INSERT OR IGNORE idempotency', () => {
  const unitDb = makeCleanUnitDb();

  assert.equal(toUtcIso('2026-11-28T10:15:00+01:00'), '2026-11-28T09:15:00.000Z');
  assert.equal(toUtcIso('2026-11-28 09:30:00'), '2026-11-28T09:30:00.000Z');
  assert.equal(toUtcIso('not-a-date'), null);

  // Insert out-of-order with mixed +01:00, +00:00, and SQLite space timestamps
  const r1 = appendCausalChangelogStep(unitDb, {
    occurred_at: '2026-11-28T11:30:00+01:00', // 10:30Z (later!)
    started_at: '2026-11-28T09:00:00Z',
    catchment_id: 'tone',
    station_id: '52118',
    asset_id: 'hookbridge',
    event_class: 'asset_state',
    normalized_severity: 4,
    transition_type: 'ESCALATE',
    episode_key: 'asset:hookbridge',
    episode_instance_key: 'asset:hookbridge:1',
    from_state: 'NEAR_CREST',
    to_state: 'OVERTOPPING',
    summary_text: 'Hookbridge Spillway -> OVERTOPPING'
  });
  const r2 = appendCausalChangelogStep(unitDb, {
    occurred_at: '2026-11-28 09:00:00', // 09:00Z (earlier, inserted second!)
    started_at: '2026-11-28T09:00:00+00:00',
    catchment_id: 'tone',
    station_id: '52118',
    asset_id: 'hookbridge',
    event_class: 'asset_state',
    normalized_severity: 3,
    transition_type: 'OPEN',
    episode_key: 'asset:hookbridge',
    episode_instance_key: 'asset:hookbridge:1',
    from_state: 'SECURE',
    to_state: 'NEAR_CREST',
    summary_text: 'Hookbridge Spillway -> NEAR_CREST'
  });
  // Exact replay duplicate -> ignored
  const rDup = appendCausalChangelogStep(unitDb, {
    occurred_at: '2026-11-28T10:30:00.000Z',
    started_at: '2026-11-28T09:00:00.000Z',
    catchment_id: 'tone',
    station_id: '52118',
    asset_id: 'hookbridge',
    event_class: 'asset_state',
    normalized_severity: 4,
    transition_type: 'ESCALATE',
    episode_key: 'asset:hookbridge',
    episode_instance_key: 'asset:hookbridge:1',
    from_state: 'NEAR_CREST',
    to_state: 'OVERTOPPING',
    summary_text: 'Hookbridge Spillway -> OVERTOPPING'
  });

  assert.equal(r1.inserted, true);
  assert.equal(r2.inserted, true);
  assert.equal(rDup.inserted, false);

  const ordered = unitDb.prepare('SELECT id, occurred_at, transition_type FROM causal_changelog_events ORDER BY occurred_at ASC').all();
  assert.equal(ordered.length, 2);
  assert.equal(ordered[0].transition_type, 'OPEN');
  assert.equal(ordered[0].occurred_at, '2026-11-28T09:00:00.000Z');
  assert.equal(ordered[1].transition_type, 'ESCALATE');
  assert.equal(ordered[1].occurred_at, '2026-11-28T10:30:00.000Z');
  assert.ok(ordered[0].id > ordered[1].id, 'Chronological occurred_at ordering must hold even when earlier timestamp has higher SQLite id');

  // Backfill idempotency check
  unitDb.prepare(`
    INSERT INTO telemetry_events (
      asset_type, asset_id, catchment_id, from_state, to_state, severity_tier,
      start_time, end_time, status, narrative
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('road', 'cuts_road', 'tone', 'PASSABLE', 'IMPASSABLE', 4, '2026-11-28T08:00:00Z', '2026-11-28T14:00:00Z', 'CLOSED', 'Cuts Road impassable');
  const bf1 = backfillCausalChangelog(unitDb);
  const bf2 = backfillCausalChangelog(unitDb);
  assert.ok(bf1.total_inserted >= 2);
  assert.equal(bf2.total_inserted, 0, 'Second backfill run must insert 0 duplicate rows');

  unitDb.close();
});

test('3. episode_instance_key keeps back-to-back rain burst storms inside 72h distinct instead of collapsing', () => {
  const unitDb = makeCleanUnitDb();
  const t0 = Date.parse('2026-11-28T02:00:00.000Z');

  // Storm 1 starts
  evaluateRainBurstEpisodes(unitDb, {
    nowMs: t0,
    zoneBursts: {
      tone_upland: { validGaugeCount: 6, totalGaugeCount: 6, peak1hMm: 6.4, peakStationId: '52100', peakStationLabel: 'Maundown', peakAtIso: new Date(t0).toISOString() }
    }
  });
  // Clears (< 3.0 mm/h for 2 consecutive cycles)
  for (let c = 1; c <= 2; c++) {
    evaluateRainBurstEpisodes(unitDb, {
      nowMs: t0 + c * 15 * 60000,
      zoneBursts: {
        tone_upland: { validGaugeCount: 6, totalGaugeCount: 6, peak1hMm: 1.2, peakStationId: '52100', peakStationLabel: 'Maundown', peakAtIso: new Date(t0 + c * 15 * 60000).toISOString() }
      }
    });
  }
  // Storm 2 starts 12h later
  const t2 = t0 + 12 * 3600000;
  evaluateRainBurstEpisodes(unitDb, {
    nowMs: t2,
    zoneBursts: {
      tone_upland: { validGaugeCount: 6, totalGaugeCount: 6, peak1hMm: 11.2, peakStationId: '52100', peakStationLabel: 'Maundown', peakAtIso: new Date(t2).toISOString() }
    }
  });

  const rows = unitDb.prepare("SELECT episode_instance_key, transition_type, to_state FROM causal_changelog_events WHERE episode_key = 'burst:tone_upland' ORDER BY occurred_at ASC").all();
  const starts = rows.filter(r => r.transition_type === 'EPISODE_START');
  assert.equal(starts.length, 2, 'Two back-to-back storms inside 72h must emit 2 distinct EPISODE_START steps');
  assert.notEqual(starts[0].episode_instance_key, starts[1].episode_instance_key);
  assert.equal(starts[0].to_state, 'HEAVY');
  assert.equal(starts[1].to_state, 'TORRENTIAL');
  unitDb.close();
});

test('4. Instantaneous severity rebound (4 -> 2 -> 3) in event_manager.js & relative-datum CREST (>= +0.10m & >= 60m cooldown)', () => {
  const unitDb = makeCleanUnitDb();
  const baseMs = Date.parse('2026-11-28T10:00:00.000Z');
  const iso = (minOffset) => new Date(baseMs + minOffset * 60000).toISOString();

  // Exercise curry_moor polder: CRITICAL (4, >=6.50) -> DUTY_PUMPING (2, >=5.20, <5.80-deadband) -> MOBILE_ORDERED (3, >=5.80)
  // Plus relative-datum gauge 52117 (Pen Mill Yeovil, alert_level_local_m = 3.10)
  const curryMeasure = STATION_REGISTRY['52127'].measure_id;
  const penMillMeasure = STATION_REGISTRY['52117'].measure_id;

  const runCycle = (minOffset, curryStage, penMillLocal) => {
    processTelemetryEvents(unitDb, {
      measures: {
        [curryMeasure]: [{ dateTime: iso(minOffset), value: curryStage }],
        [penMillMeasure]: [{ dateTime: iso(minOffset), value: penMillLocal }]
      }
    }, { nowMs: baseMs + minOffset * 60000 });
  };

  resetActiveSessions();
  runCycle(0, 6.60, 3.20);  // curry_moor OPEN CRITICAL (4); 52117 OPEN ALERT (3)
  runCycle(15, 5.40, 3.25); // curry_moor DEESCALATE -> DUTY_PUMPING (2); 52117 +0.05m (no CREST)
  runCycle(75, 5.95, 3.35); // curry_moor ESCALATE -> MOBILE_ORDERED (3); 52117 +0.15m & >=60m -> CREST!

  // telemetry_events latches peakSeverity = 4
  const teCurry = unitDb.prepare("SELECT severity_tier, to_state FROM telemetry_events WHERE asset_id = 'curry_moor' AND status = 'ACTIVE'").get();
  assert.equal(teCurry.severity_tier, 4, 'telemetry_events must remain latched at peak severity 4');
  assert.equal(teCurry.to_state, 'MOBILE_ORDERED');

  // causal_changelog_events accurately tracks instantaneous 4 -> 2 -> 3 rebound!
  const currySteps = unitDb.prepare("SELECT transition_type, from_state, to_state, normalized_severity FROM causal_changelog_events WHERE episode_key = 'asset:curry_moor' ORDER BY occurred_at ASC").all();
  assert.deepEqual(
    currySteps.map(s => [s.transition_type, s.normalized_severity, s.to_state]),
    [
      ['OPEN', 4, 'CRITICAL'],
      ['DEESCALATE', 2, 'DUTY_PUMPING'],
      ['ESCALATE', 3, 'MOBILE_ORDERED']
    ]
  );

  // Relative-datum 52117 CREST & context_snapshot_json hygiene (stage_mAOD === null)
  const penMillSteps = unitDb.prepare("SELECT transition_type, context_snapshot_json FROM causal_changelog_events WHERE episode_key = 'asset:52117' ORDER BY occurred_at ASC").all();
  assert.deepEqual(penMillSteps.map(s => s.transition_type), ['OPEN', 'CREST']);
  const crestSnap = JSON.parse(penMillSteps[1].context_snapshot_json);
  assert.equal(crestSnap.stage_mAOD, null, 'Relative-datum gauge must never fabricate stage_mAOD');
  assert.equal(crestSnap.stage_local_m, 3.35);

  resetActiveSessions();
  unitDb.close();
});

test('5. Evaluators: tide_lock_collision (.status === COLLISION), coastal skew (>=+0.35 vs +0.30..+0.34), ksd_tidal_ratchet, and NULL != 0.0 mm', () => {
  const unitDb = makeCleanUnitDb();
  const t0 = Date.parse('2026-11-28T06:00:00.000Z');

  // A. tide_lock_collision ignores { active: true, status: 'OPEN_EBB' } and triggers only on status === 'COLLISION'
  evaluateTideLockCollisionEpisode(unitDb, {
    nowMs: t0,
    waveLag: { tide_lock_collision: { active: true, status: 'OPEN_EBB' } }
  });
  assert.equal(
    unitDb.prepare("SELECT COUNT(*) AS n FROM causal_changelog_events WHERE episode_key = 'wavelag:tide_lock_collision:estuary'").get().n,
    0,
    'OPEN_EBB with active=true must NOT emit COLLISION'
  );
  evaluateTideLockCollisionEpisode(unitDb, {
    nowMs: t0 + 15 * 60000,
    waveLag: { tide_lock_collision: { status: 'COLLISION', summary_text: 'Tone wave overlaps Dunball lock' } }
  });
  assert.equal(
    unitDb.prepare("SELECT normalized_severity, to_state FROM causal_changelog_events WHERE episode_key = 'wavelag:tide_lock_collision:estuary'").get().normalized_severity,
    3
  );

  // B. Coastal HW skew: +0.32m sustained 2 cycles -> sev 1 context; then +0.38m -> sev 2 precursor + suppresses modest
  evaluateCoastalSkewEpisodes(unitDb, { nowMs: t0, observedSkewM: 0.32 });
  assert.equal(unitDb.prepare("SELECT COUNT(*) AS n FROM causal_changelog_events WHERE episode_key = 'context:coastal_skew:estuary'").get().n, 0);
  evaluateCoastalSkewEpisodes(unitDb, { nowMs: t0 + 15 * 60000, observedSkewM: 0.32 });
  const modestRow = unitDb.prepare("SELECT normalized_severity, event_class, to_state FROM causal_changelog_events WHERE episode_key = 'context:coastal_skew:estuary'").get();
  assert.equal(modestRow.normalized_severity, 1);
  assert.equal(modestRow.event_class, 'context');
  assert.equal(modestRow.to_state, 'MODEST_HW_SKEW');

  evaluateCoastalSkewEpisodes(unitDb, { nowMs: t0 + 30 * 60000, observedSkewM: 0.38 });
  const stormRow = unitDb.prepare("SELECT normalized_severity, event_class, to_state FROM causal_changelog_events WHERE episode_key = 'precursor:coastal_storm_tail:estuary'").get();
  assert.equal(stormRow.normalized_severity, 2);
  assert.equal(stormRow.event_class, 'precursor');
  assert.equal(stormRow.to_state, 'STORM_TAIL_SURGE');

  // C. KSD Tidal Ratchet: CAPTURED + RATCHETING_UP -> sev 3, holds on UNCLEAR, closes on DRAINING
  evaluateKsdRatchetEpisode(unitDb, {
    nowMs: t0,
    tidalIntelligence: { ksd_tidal_ratchet: { baseline_capture: { status: 'CAPTURED' }, consensus_trend: 'RATCHETING_UP' } }
  });
  evaluateKsdRatchetEpisode(unitDb, {
    nowMs: t0 + 15 * 60000,
    tidalIntelligence: { ksd_tidal_ratchet: { baseline_capture: { status: 'CAPTURED' }, consensus_trend: 'UNCLEAR' } }
  });
  assert.equal(
    unitDb.prepare("SELECT is_active FROM causal_episode_state WHERE episode_key = 'precursor:ksd_ratchet:sowy_ksd'").get().is_active,
    1,
    'UNCLEAR must hold active state without flipping'
  );
  evaluateKsdRatchetEpisode(unitDb, {
    nowMs: t0 + 30 * 60000,
    tidalIntelligence: { ksd_tidal_ratchet: { baseline_capture: { status: 'CAPTURED' }, consensus_trend: 'DRAINING' } }
  });
  const ratchetSteps = unitDb.prepare("SELECT transition_type, normalized_severity, to_state FROM causal_changelog_events WHERE episode_key = 'precursor:ksd_ratchet:sowy_ksd' ORDER BY occurred_at ASC").all();
  assert.deepEqual(ratchetSteps.map(r => [r.transition_type, r.normalized_severity, r.to_state]), [
    ['EPISODE_START', 3, 'RATCHETING_UP'],
    ['EPISODE_END', 1, 'DRAINING']
  ]);

  // D. NULL != 0.0 mm in buildContextSnapshot when valid_gauge_count === 0
  const ctx = buildContextSnapshot({
    db: unitDb,
    occurred_at: new Date(t0).toISOString(),
    catchment_id: 'tone',
    rainfall_zone: 'tone_upland'
  });
  assert.equal(ctx.valid_gauge_count, 0);
  assert.equal(ctx.rain_6h_mm, null);
  assert.equal(ctx.rain_24h_mm, null);
  assert.equal(ctx.rain_72h_mm, null);

  unitDb.close();
});

test('6. Wave-lag episode records started_at = spine.peak_at so trail sorts upstream crest before downstream crossing', () => {
  const unitDb = makeCleanUnitDb();
  const peakIso = '2026-11-28T03:00:00.000Z';
  const evalNowMs = Date.parse('2026-11-28T06:00:00.000Z'); // detected 3h after peak

  evaluateWaveLagEpisodes(unitDb, {
    nowMs: evalNowMs,
    waveLag: {
      spines: {
        '52162->52118': {
          upstream_id: '52162',
          upstream_name: 'Bathpool',
          downstream_id: '52118',
          downstream_name: 'Hookbridge',
          crest_detected: true,
          in_transit: true,
          peak_at: peakIso,
          peak_mAOD: 4.95,
          lag_window: { p25_h: 8.4, p75_h: 18.4 },
          arrival_window_start_at: '2026-11-28T11:24:00.000Z',
          arrival_window_end_at: '2026-11-28T21:24:00.000Z'
        }
      }
    }
  });

  const row = unitDb.prepare("SELECT started_at, occurred_at FROM causal_changelog_events WHERE episode_key = 'wavelag:52162->52118'").get();
  assert.equal(row.started_at, peakIso);
  assert.equal(row.occurred_at, peakIso);
  unitDb.close();
});

test('7. Pure update_formatter.js: formatPatchUpdateText (active, quiet, stale, relative/stale gauge, zero radar) & buildMarkdownSummary (Top Notice above What Changed)', () => {
  const nowMs = Date.parse('2026-11-28T10:15:00.000Z');
  const latestEa = '2026-11-28T10:00:00.000Z';
  const measures = {
    [STATION_REGISTRY['52118'].measure_id]: [{ dateTime: latestEa, value: 7.52 }],
    [STATION_REGISTRY['52127'].measure_id]: [{ dateTime: latestEa, value: 7.38 }],
    [STATION_REGISTRY['52117'].measure_id]: [{ dateTime: latestEa, value: 1.85 }], // relative datum!
    [STATION_REGISTRY['52234'].measure_id]: Array.from({ length: 50 }, (_, i) => ({
      dateTime: new Date(Date.parse(latestEa) - i * 15 * 60000).toISOString(),
      value: 4.55 // flatlined!
    }))
  };

  // 6 changes -> capped at 5 + "…and 1 more (see link)"; 4 carryover -> capped at 3 + "…and 1 more"
  const changedInWindow = Array.from({ length: 6 }, (_, idx) => ({
    occurred_at: new Date(nowMs - (idx + 1) * 3600000).toISOString(),
    started_at: new Date(nowMs - (idx + 1) * 3600000).toISOString(),
    catchment_id: 'tone',
    station_id: '52127',
    asset_id: 'cuts_road',
    event_class: 'asset_state',
    normalized_severity: 4,
    transition_type: 'OPEN',
    episode_key: 'asset:cuts_road',
    episode_instance_key: `asset:cuts_road:${idx + 1}`,
    summary_text: `Cuts Road transition #${idx + 1} -> IMPASSABLE`
  }));
  const stillActiveCarryover = Array.from({ length: 4 }, (_, idx) => ({
    partition_key: `carry:${idx}`,
    event_class: idx === 0 ? 'ea_warning' : 'asset_state',
    catchment_id: 'tone',
    asset_id: idx === 0 ? '112FWFCUR10A' : 'hookbridge',
    station_id: '52118',
    area_name: idx === 0 ? 'Curry Moor and Hay Moor' : undefined,
    current_state: idx === 0 ? 'Flood Warning' : 'OVERTOPPING',
    started_at: new Date(nowMs - (30 + idx) * 3600000).toISOString(),
    occurred_at: new Date(nowMs - 2 * 3600000).toISOString(),
    normalized_severity: 4,
    stage_mAOD: 7.52,
    duration_formatted: '30h 0m',
    summary_text: 'Ongoing'
  }));

  const activeText = formatPatchUpdateText({
    nowMs,
    generatedAt: nowMs,
    latestEaReadingAt: latestEa,
    patchId: 'curry_moor_lyng',
    measures,
    eaWarnings: [
      { target_area_notation: '112FWFCUR10A', area_name: 'Curry Moor and Hay Moor', severity_level: 2, severity_label: 'Flood Warning', status: 'ACTIVE' }
    ],
    changedInWindow,
    stillActiveCarryover,
    rainfall: {
      zone_id: 'tone_upland',
      zone_label: 'Tone & Blackdowns',
      zone_mean_24h_mm: 22.4,
      peak_1h_mm: 7.2,
      peak_1h_station: 'Maundown',
      valid_gauge_count: 6,
      total_gauge_count: 6
    }
  });

  assert.ok(activeText.startsWith('Somerset Flood Update — Curry Moor & Lyng'));
  assert.ok(activeText.includes('(inferred from water stage vs EA trigger plan)'));
  assert.ok(activeText.includes('…and 1 more (see link)'));
  assert.ok(activeText.includes('Still Active from Earlier:'));
  assert.ok(activeText.includes('…and 1 more'));
  assert.ok(activeText.includes('no legal responsibility or duty of care is assumed'));
  assert.ok(!/hedley byrne/i.test(activeText), 'Resident Copy Update SMS export must use plain English without legal case-law jargon');
  assert.ok(activeText.includes('Open Government Licence v3.0'));
  assert.ok(activeText.includes('https://floodtelemetry.uk/?patch=curry_moor_lyng'));
  assert.ok(!/met office|radar/i.test(activeText), 'Copy Update must be 100% Met Office radar free');
  assert.ok(!/escalated|cleared\b/i.test(activeText), 'Must not print bare escalated/cleared counts');

  // Relative datum + flatlined + unmonitored 112WAFTESR + quiet + stale tests
  const quietText = formatPatchUpdateText({
    nowMs,
    generatedAt: nowMs,
    latestEaReadingAt: latestEa,
    patchId: 'muchelney',
    measures,
    eaWarnings: [
      { target_area_notation: '112WAFTESR', area_name: 'East Somerset Rivers', severity_level: 3, severity_label: 'Flood Alert', status: 'ACTIVE', is_monitored_catchment: false }
    ],
    keyAssets: ['Pen Mill Yeovil (52117) 1.85 mASD (local datum)', "Monk's Leaze Clyse (52233/52234) CLOSED [52234 flatlined]"],
    rainfall: { valid_gauge_count: 0, total_gauge_count: 4 }
  });
  assert.ok(quietText.includes('TELEMETRY NOTICE: 4/4 rain gauges offline (omitted from averages, never 0.0 mm)'));
  assert.ok(quietText.includes('No monitored gauge crossings or EA warning changes'));
  assert.ok(quietText.includes('1.85 mASD (local datum)'));
  assert.ok(quietText.includes('flatlined'));

  const staleText = formatPatchUpdateText({
    nowMs,
    generatedAt: nowMs,
    latestEaReadingAt: new Date(nowMs - 4 * 3600000).toISOString(),
    isTelemetryStale: true,
    measures,
    eaWarnings: [],
    rainfall: { valid_gauge_count: 0, total_gauge_count: 14 }
  });
  assert.ok(staleText.includes('TELEMETRY NOTICE: EA telemetry lagging 4.0h; 14/14 rain gauges offline'));
  assert.ok(staleText.includes('Telemetry lagging/degraded — cannot confirm absence of crossings'));

  // buildMarkdownSummary invariant: Top Notice strictly ABOVE ## What Changed
  const md = buildMarkdownSummary({
    nowMs,
    generatedAt: nowMs,
    latestEaReadingAt: latestEa,
    window: '24h',
    patchId: 'curry_moor_lyng',
    measures,
    stillActiveCarryover,
    openedInWindow: [changedInWindow[0]],
    closedInWindow: []
  });
  const noticeIdx = md.indexOf('Non-Reliance & Epistemic Humility Notice');
  const whatChangedIdx = md.indexOf('## What Changed (Last 24 Hours)');
  assert.ok(noticeIdx > 0 && whatChangedIdx > noticeIdx, 'Top Non-Reliance Notice must render ABOVE ## What Changed');
  assert.ok(md.includes('### Still Active'));
  assert.ok(md.includes('### Opened in Last 24 Hours'));
  assert.ok(md.includes('### Closed in Last 24 Hours'));
  assert.ok(md.includes('Contains Environment Agency data © Crown copyright and database right 2026 (OGL v3.0)'));
  assert.ok(md.includes('Last 10 days unchecked / subject to routine UKCEH weekly quality control checks'));
  assert.ok(!/cumec|m3\/s|m³\/s|megalitre/i.test(md));

  // Client offline fallback option aliases ([LEGAL-G5-BLK-01] / [REV-G5-BLK-01]) + zero "Assets" jargon
  const offlineFallbackText = formatPatchUpdateText({
    nowMs,
    generatedAt: nowMs,
    patchId: 'curry_moor_lyng',
    statusData: { measures, system_timestamps: { latest_ea_reading_at: latestEa } },
    activeWarnings: [
      { target_area_notation: '112FWFCUR10A', area_name: 'Curry Moor and Hay Moor', severity_level: 2, severity_label: 'Flood Warning', status: 'ACTIVE' }
    ],
    roadData: {
      corridors_list: [
        { asset_id: 'cuts_road', name: 'Cuts Road (Athelney)', catchment_id: 'tone', status: 'IMPASSABLE', stage_mAOD: 7.38, crown_elevation_mAOD: 7.35 }
      ]
    },
    eventsPayload: {
      changed_in_window: changedInWindow.slice(0, 1),
      still_active_carryover: stillActiveCarryover.slice(0, 1)
    },
    rainfallData: { catchments: {} },
    isTelemetryStale: false
  });
  assert.ok(offlineFallbackText.includes('1 Flood Warning (Curry Moor and Hay Moor [112FWFCUR10A])'), 'Offline fallback must preserve active EA Flood Warnings');
  assert.ok(offlineFallbackText.includes('Cuts Road IMPASSABLE (7.38 mAOD vs 7.35m crown)'), 'Offline fallback must preserve IMPASSABLE roads');
  assert.ok(offlineFallbackText.includes('Key Gauges, Spillways & Pumps:'), 'Must avoid "Assets" jargon in Copy Update bullet label');
  assert.ok(!offlineFallbackText.includes('None active'), 'Offline fallback must never claim None active when warning is live');

  // Cold-start fallback & SSOT polder floor/critical invariants in buildMarkdownSummary
  const emptyMd = buildMarkdownSummary({ nowMs, generatedAt: nowMs, measures: {}, window: '24h' });
  assert.ok(
    emptyMd.includes(`| Curry Moor Basin (52127) | **STANDBY** | ${STATION_REGISTRY['52127'].fallback_stage_mAOD.toFixed(2)} mAOD | ${ASSET_DEFINITIONS.curry_moor.floor_elevation_mAOD.toFixed(2)} mAOD | ${ASSET_DEFINITIONS.curry_moor.critical_mAOD.toFixed(2)} mAOD |`),
    'buildMarkdownSummary must use ASSET_DEFINITIONS/STATION_REGISTRY SSOT values cleanly'
  );

  // Calm-patch Copy Update without explicit keyAssets ([BLOCKER-1] / Issue #103):
  // - Non-Dunball patches (e.g. taunton) never emit Dunball/spillway/pump fabrications
  // - Patches with UNSURVEYED assets (e.g. muchelney) preserve UNSURVEYED disclosures
  // - Calm All-Somerset summary retains `(inferred from water stage vs EA trigger plan)`
  const calmMeasures = {};
  for (const st of Object.values(STATION_REGISTRY)) {
    const base = st.fallback_stage_mAOD ?? st.fallback_stage_local_m;
    const raw = (st.datum_offset_mAOD !== null && !st.is_relative_datum) ? base - (st.datum_offset_mAOD ?? 0) : base;
    calmMeasures[st.measure_id] = Array.from({ length: 96 }, (_, i) => ({
      value: Number((raw + 0.02 * Math.sin(i)).toFixed(3)),
      dateTime: new Date(nowMs - i * 900000).toISOString()
    }));
  }
  const calmTaunton = formatPatchUpdateText({
    nowMs,
    generatedAt: nowMs,
    latestEaReadingAt: new Date(nowMs).toISOString(),
    patchId: 'taunton',
    measures: calmMeasures
  });
  assert.ok(!calmTaunton.includes('Dunball'), 'Taunton calm update must never claim Dunball status');
  assert.ok(!calmTaunton.includes('spillways'), 'Taunton calm update must not fabricate spillways');
  assert.ok(calmTaunton.includes('all monitored river gauges within typical range'));

  const calmMuchelney = formatPatchUpdateText({
    nowMs,
    generatedAt: nowMs,
    latestEaReadingAt: new Date(nowMs).toISOString(),
    patchId: 'muchelney',
    measures: calmMeasures
  });
  assert.ok(calmMuchelney.includes('UNSURVEYED'), 'Muchelney calm update must preserve UNSURVEYED asset disclosure');

  const calmAll = formatPatchUpdateText({
    nowMs,
    generatedAt: nowMs,
    latestEaReadingAt: new Date(nowMs).toISOString(),
    patchId: 'all',
    measures: calmMeasures
  });
  assert.ok(calmAll.includes('(inferred from water stage vs EA trigger plan)'));
});

test('8. HTTP /api/events, /api/events/trail, /api/summary.md, /api/rainfall, and /api/status contracts', async () => {
  const nowMs = Date.now();
  seedBaselineTelemetryForServer(db, nowMs);
  db.prepare('DELETE FROM telemetry_events').run();
  db.prepare('DELETE FROM ea_warning_events').run();
  db.prepare('DELETE FROM causal_changelog_events').run();
  db.prepare('DELETE FROM causal_episode_state').run();
  db.prepare('DELETE FROM historical_rainfall').run();

  // Seed rainfall gauges (Tone heavy burst + valid reporting)
  const rg52100 = RAINGAUGE_REGISTRY['52100'].measure_id;
  const rg52147 = RAINGAUGE_REGISTRY['52147'].measure_id;
  const insRain = db.prepare('INSERT OR REPLACE INTO historical_rainfall (measure_id, date_time, rainfall_mm) VALUES (?, ?, ?)');
  insRain.run(rg52100, new Date(nowMs - 30 * 60000).toISOString(), 4.2);
  insRain.run(rg52100, new Date(nowMs - 15 * 60000).toISOString(), 3.4);
  insRain.run(rg52147, new Date(nowMs - 20 * 60000).toISOString(), 1.2);

  // 1. Carryover telemetry_event (started 36h ago, stepped up 3h ago) -> STILL ACTIVE (not in OPENED!)
  const start36h = new Date(nowMs - 36 * 3600000).toISOString();
  const step3h = new Date(nowMs - 3 * 3600000).toISOString();
  const teInfo = db.prepare(`
    INSERT INTO telemetry_events (
      asset_type, asset_id, catchment_id, from_state, to_state, severity_tier,
      start_time, trigger_stage_mAOD, peak_stage_mAOD, status, narrative
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('spillway', 'hookbridge', 'tone', 'SECURE', 'OVERTOPPING', 4, start36h, 7.32, 7.50, 'ACTIVE', 'Hookbridge overtopping');
  const hookInstance = `asset:hookbridge:${teInfo.lastInsertRowid}`;
  appendCausalChangelogStep(db, {
    occurred_at: start36h,
    started_at: start36h,
    catchment_id: 'tone',
    station_id: '52118',
    asset_id: 'hookbridge',
    event_class: 'asset_state',
    normalized_severity: 3,
    transition_type: 'OPEN',
    episode_key: 'asset:hookbridge',
    episode_instance_key: hookInstance,
    from_state: 'SECURE',
    to_state: 'NEAR_CREST',
    summary_text: 'Hookbridge reached NEAR_CREST'
  });
  appendCausalChangelogStep(db, {
    occurred_at: step3h,
    started_at: start36h,
    catchment_id: 'tone',
    station_id: '52118',
    asset_id: 'hookbridge',
    event_class: 'asset_state',
    normalized_severity: 4,
    transition_type: 'ESCALATE',
    episode_key: 'asset:hookbridge',
    episode_instance_key: hookInstance,
    from_state: 'NEAR_CREST',
    to_state: 'OVERTOPPING',
    summary_text: 'Hookbridge stepped up to OVERTOPPING'
  });

  // 2. Opened in last 24h: cuts_road (tone) + northmoor (parrett, to test strict patch isolation)
  const start4h = new Date(nowMs - 4 * 3600000).toISOString();
  db.prepare(`
    INSERT INTO telemetry_events (
      asset_type, asset_id, catchment_id, from_state, to_state, severity_tier,
      start_time, trigger_stage_mAOD, peak_stage_mAOD, status, narrative
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('road', 'cuts_road', 'tone', 'PASSABLE', 'IMPASSABLE', 4, start4h, 7.38, 7.38, 'ACTIVE', 'Cuts Road impassable');

  db.prepare(`
    INSERT INTO telemetry_events (
      asset_type, asset_id, catchment_id, from_state, to_state, severity_tier,
      start_time, trigger_stage_mAOD, peak_stage_mAOD, status, narrative
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('polder', 'northmoor', 'parrett', 'STANDBY', 'DUTY_PUMPING', 2, start4h, 3.30, 3.30, 'ACTIVE', 'Northmoor duty pumping');

  // 3. Closed in last 24h: tone_upland rain burst (started 10h ago, peaked 9h ago, ended 2h ago)
  const burstStart = new Date(nowMs - 10 * 3600000).toISOString();
  const burstPeak = new Date(nowMs - 9 * 3600000).toISOString();
  const burstEnd = new Date(nowMs - 2 * 3600000).toISOString();
  const burstInst = `burst:tone_upland:${burstStart}`;
  appendCausalChangelogStep(db, {
    occurred_at: burstStart,
    started_at: burstStart,
    catchment_id: 'tone',
    station_id: '52100',
    asset_id: 'tone_upland',
    event_class: 'precursor',
    normalized_severity: 2,
    transition_type: 'EPISODE_START',
    episode_key: 'burst:tone_upland',
    episode_instance_key: burstInst,
    to_state: 'HEAVY',
    summary_text: 'Tone & Blackdowns rain burst started'
  });
  appendCausalChangelogStep(db, {
    occurred_at: burstPeak,
    started_at: burstStart,
    catchment_id: 'tone',
    station_id: '52100',
    asset_id: 'tone_upland',
    event_class: 'precursor',
    normalized_severity: 3,
    transition_type: 'EPISODE_PEAK',
    episode_key: 'burst:tone_upland',
    episode_instance_key: burstInst,
    to_state: 'TORRENTIAL',
    summary_text: 'Tone & Blackdowns rain burst peaked 11.4 mm/h at Maundown'
  });
  appendCausalChangelogStep(db, {
    occurred_at: burstEnd,
    started_at: burstStart,
    catchment_id: 'tone',
    station_id: '52100',
    asset_id: 'tone_upland',
    event_class: 'precursor',
    normalized_severity: 1,
    transition_type: 'EPISODE_END',
    episode_key: 'burst:tone_upland',
    episode_instance_key: burstInst,
    to_state: 'SUBSIDED',
    summary_text: 'Tone & Blackdowns rain burst subsided'
  });

  // 4. Wave-lag crest at 52162->52118 (started_at = peak_at 8h ago) + EA warning + coastal/parrett isolation entries
  const wavePeak = new Date(nowMs - 8 * 3600000).toISOString();
  appendCausalChangelogStep(db, {
    occurred_at: wavePeak,
    started_at: wavePeak,
    catchment_id: 'tone',
    station_id: '52162',
    asset_id: '52118',
    event_class: 'precursor',
    normalized_severity: 2,
    transition_type: 'EPISODE_START',
    episode_key: 'wavelag:52162->52118',
    episode_instance_key: `wavelag:52162->52118:${wavePeak}`,
    to_state: 'IN_TRANSIT',
    summary_text: 'Bathpool (52162) peaked 8h ago; wave in transit to Hookbridge (52118)'
  });

  // Parrett inland surge (must NOT bleed into 112WATSOM3 or 112WAFBCR!)
  const parrettSurgeTs = new Date(nowMs - 6 * 3600000).toISOString();
  appendCausalChangelogStep(db, {
    occurred_at: parrettSurgeTs,
    started_at: parrettSurgeTs,
    catchment_id: 'parrett',
    station_id: '52116',
    asset_id: '52116',
    event_class: 'precursor',
    normalized_severity: 2,
    transition_type: 'EPISODE_START',
    episode_key: 'precursor:52116',
    episode_instance_key: `precursor:52116:${parrettSurgeTs}`,
    to_state: 'RAPID_PRE_ALERT_SURGE',
    summary_text: 'Chiselborough (52116) pre-alert surge'
  });
  // Coastal storm-tail + moors_lowland burst
  const coastTs = new Date(nowMs - 5 * 3600000).toISOString();
  appendCausalChangelogStep(db, {
    occurred_at: coastTs,
    started_at: coastTs,
    catchment_id: 'estuary',
    station_id: '52163',
    asset_id: 'dunball_outfall',
    event_class: 'precursor',
    normalized_severity: 2,
    transition_type: 'EPISODE_START',
    episode_key: 'precursor:coastal_storm_tail:estuary',
    episode_instance_key: `precursor:coastal_storm_tail:estuary:${coastTs}`,
    to_state: 'STORM_TAIL_SURGE',
    summary_text: 'Coastal storm surge (+0.38 m HW skew) widening Dunball tide-lock'
  });
  appendCausalChangelogStep(db, {
    occurred_at: coastTs,
    started_at: coastTs,
    catchment_id: 'sowy_ksd',
    station_id: '52147',
    asset_id: 'moors_lowland',
    event_class: 'precursor',
    normalized_severity: 2,
    transition_type: 'EPISODE_START',
    episode_key: 'burst:moors_lowland',
    episode_instance_key: `burst:moors_lowland:${coastTs}`,
    to_state: 'HEAVY',
    summary_text: 'Lowland Moors & Sowy/KSD rain burst: 6.1 mm/h'
  });

  // A. GET /api/events?window=24h&min_severity=2
  const ev24Res = await httpGet('/api/events?window=24h&min_severity=2');
  assert.equal(ev24Res.status, 200);
  const ev24 = JSON.parse(ev24Res.body);
  const ev24Val = validateApiEventsPayload(ev24);
  assert.deepEqual(ev24Val.errors, [], `api_events failed validation: ${ev24Val.errors.join('; ')}`);
  assert.equal(ev24.window_summary.window, '24h');
  assert.equal(ev24.still_active_carryover.length, 1);
  assert.equal(ev24.still_active_carryover[0].asset_id, 'hookbridge');
  assert.equal(ev24.still_active_carryover[0].stepped_up_in_window, true);
  assert.equal(ev24.still_active_carryover[0].asset_type, 'spillway');
  assert.ok(!ev24.opened_in_window.some(x => x.asset_id === 'hookbridge'), 'Carryover step-up must NEVER double-count in opened_in_window');
  assert.equal(ev24.opened_in_window.length, 2, 'cuts_road + northmoor');
  assert.equal(ev24.closed_in_window.length, 1, 'closed burst:tone_upland retains peak sev 3');
  assert.equal(ev24.window_summary.still_active_count + ev24.window_summary.opened_count + ev24.window_summary.closed_count, ev24.window_summary.total_events_count);

  // B. Strict ?patch= scoping (taunton must NOT include cuts_road or hookbridge!)
  const tauntonRes = await httpGet('/api/events?window=24h&patch=taunton&min_severity=2');
  const tauntonJson = JSON.parse(tauntonRes.body);
  assert.deepEqual(validateApiEventsPayload(tauntonJson).errors, []);
  const tauntonAll = [...tauntonJson.still_active_carryover, ...tauntonJson.opened_in_window, ...tauntonJson.closed_in_window];
  assert.ok(!tauntonAll.some(x => x.asset_id === 'cuts_road' || x.asset_id === 'hookbridge'), 'taunton patch must NOT bleed Curry Moor/Hookbridge');
  assert.ok(tauntonAll.some(x => x.episode_key === 'burst:tone_upland'), 'taunton patch includes tone_upland burst');

  const muchelneyRes = await httpGet('/api/events?window=24h&patch=muchelney&min_severity=2');
  const muchelneyJson = JSON.parse(muchelneyRes.body);
  const muchelneyAll = [...muchelneyJson.still_active_carryover, ...muchelneyJson.opened_in_window, ...muchelneyJson.closed_in_window];
  assert.ok(!muchelneyAll.some(x => x.asset_id === 'northmoor'), 'muchelney patch must NOT bleed Northmoor');

  // C. Default window when omitted is 'all'
  const defRes = await httpGet('/api/events');
  const defJson = JSON.parse(defRes.body);
  assert.equal(defJson.window_summary.window, 'all');

  // D. GET /api/events/trail: grouping by started_at, 112WAFTESR unmonitored, 112WATSOM3 / 112WAFBCR isolation
  const hookTrailRes = await httpGet('/api/events/trail?station_id=52118&hours=48');
  assert.equal(hookTrailRes.status, 200);
  const hookTrail = JSON.parse(hookTrailRes.body);
  assert.deepEqual(validateApiEventsTrailPayload(hookTrail).errors, []);
  const burstSteps = hookTrail.steps.filter(s => s.episode_key === 'burst:tone_upland');
  assert.equal(burstSteps.length, 1, 'Multi-step burst must collapse to 1 step per episode_instance_key');
  assert.ok(burstSteps[0].summary_text.includes('11.4 mm/h'), 'Collapsed burst must retain peak summary');
  const waveIdx = hookTrail.steps.findIndex(s => s.episode_key === 'wavelag:52162->52118');
  const escalIdx = hookTrail.steps.findIndex(s => s.episode_key === 'asset:hookbridge' && s.transition_type === 'ESCALATE');
  assert.ok(waveIdx >= 0 && escalIdx > waveIdx, 'Wave crest (started_at = peak_at) must sort before later Hookbridge escalation');
  assert.equal(hookTrail.caveat, FROZEN_TRAIL_CAVEAT);

  const brueTrailRes = await httpGet('/api/events/trail?area=112WAFTESR');
  const brueTrail = JSON.parse(brueTrailRes.body);
  assert.deepEqual(validateApiEventsTrailPayload(brueTrail).errors, []);
  assert.equal(brueTrail.is_monitored_catchment, false);
  assert.deepEqual(brueTrail.steps, []);
  assert.ok(brueTrail.note.includes('River Brue & Sheppey'));

  const coastTrailRes = await httpGet('/api/events/trail?area=112WATSOM3');
  const coastTrail = JSON.parse(coastTrailRes.body);
  assert.deepEqual(validateApiEventsTrailPayload(coastTrail).errors, []);
  assert.ok(!coastTrail.steps.some(s => s.station_id === '52116' || s.episode_key === 'burst:moors_lowland'), '112WATSOM3 must not bleed inland 52116 or inland bursts');
  assert.ok(coastTrail.steps.some(s => s.episode_key === 'precursor:coastal_storm_tail:estuary'));

  const brookTrailRes = await httpGet('/api/events/trail?area=112WAFBCR');
  const brookTrail = JSON.parse(brookTrailRes.body);
  assert.deepEqual(validateApiEventsTrailPayload(brookTrail).errors, []);
  assert.ok(!brookTrail.steps.some(s => s.station_id === '52116'), '112WAFBCR must not bleed Upper Parrett 52116');
  assert.ok(brookTrail.steps.some(s => s.episode_key === 'burst:moors_lowland'), '112WAFBCR allows moors_lowland');

  // E. GET /api/summary.md?format=update&patch=curry_moor_lyng & ?window=7d
  const updRes = await httpGet('/api/summary.md?format=update&patch=curry_moor_lyng&window=24h');
  assert.equal(updRes.status, 200);
  assert.ok(updRes.headers['content-type'].includes('text/plain'));
  assert.ok(updRes.body.includes('Somerset Flood Update — Curry Moor & Lyng'));
  assert.ok(updRes.body.includes('Cuts Road'));
  assert.ok(!updRes.body.includes('Northmoor'), 'Patch update must not leak Northmoor');

  const md7dRes = await httpGet('/api/summary.md?window=7d&patch=curry_moor_lyng');
  assert.equal(md7dRes.status, 200);
  assert.ok(md7dRes.body.includes('## What Changed (Last 7 Days)'));

  // F. /api/rainfall & /api/status contract validation (gauge_history_30d + storm_tail.observed_skew_m)
  const rainRes = await httpGet('/api/rainfall');
  assert.equal(rainRes.status, 200);
  const rainJson = JSON.parse(rainRes.body);
  assert.deepEqual(validateApiRainfallPayload(rainJson).errors, []);
  assert.ok(rainJson.gauge_history_30d && rainJson.gauge_history_90d_weekly && rainJson.gauge_period_totals);

  // Verify validator rejects NULL=0.0 masking & peak_1h > max_gauge violation
  const badRain = structuredClone(rainJson);
  const emptyDay = badRain.gauge_history_30d.isle_upland.find(d => d.mean_mm === null);
  assert.ok(emptyDay, 'Empty isle_upland day must have mean_mm === null');
  emptyDay.reporting_gauges = 1; // violates NULL invariant
  assert.equal(validateApiRainfallPayload(badRain).valid, false);

  const badEvents = structuredClone(ev24);
  badEvents.window_summary.valid_gauge_count = 0;
  badEvents.window_summary.peak_24h_catchment_rain_mm = 0.0; // violates NULL != 0.0
  assert.equal(validateApiEventsPayload(badEvents).valid, false);

  const statusRes = await httpGet('/api/status');
  const statusJson = JSON.parse(statusRes.body);
  assert.ok('observed_skew_m' in statusJson.tidal_intelligence.dunball_tide_lock.budget.storm_tail);
  assert.deepEqual(validateTidalIntelligence(statusJson.tidal_intelligence).errors, []);
});

test('10. ops:ea_ingest staleness threshold tolerates routine EA batch lag (<=240m) and triggers/recovers >240m', () => {
  const opsDb = new Database(':memory:');
  runMigrations(opsDb);
  const t0 = Date.parse('2026-12-16T10:00:00Z');

  // 150 min lag (above old 120m cutoff, within new 240m envelope) must NOT emit DEGRADED
  const normalBatchLag = evaluateOpsHealthEpisode(opsDb, {
    nowMs: t0,
    opsHealth: { consecutiveFullPollFailures: 0, latestReadingAgeMinutes: 150 }
  });
  assert.equal(normalBatchLag.length, 0, '150 min EA batch lag must not spam ops:ea_ingest');

  // 250 min lag (>240m) opens DEGRADED, then fresh 30m reading recovers to HEALTHY
  const degraded = evaluateOpsHealthEpisode(opsDb, {
    nowMs: t0 + 2 * 3600000,
    opsHealth: { consecutiveFullPollFailures: 0, latestReadingAgeMinutes: 250 }
  });
  assert.equal(degraded.length, 1);
  assert.equal(degraded[0].to_state, 'DEGRADED');
  assert.ok(degraded[0].summary_text.includes('(>240 min)'));

  const recovered = evaluateOpsHealthEpisode(opsDb, {
    nowMs: t0 + 2 * 3600000 + 900000,
    opsHealth: { consecutiveFullPollFailures: 0, latestReadingAgeMinutes: 30 }
  });
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].to_state, 'HEALTHY');
  opsDb.close();
});

test('11. evaluatePrecursorEpisodes closes active precursor to SUBSIDED when station recedes (value vs stage regression)', () => {
  const precDb = new Database(':memory:');
  runMigrations(precDb);
  const t0 = Date.parse('2026-12-18T12:00:00Z');
  const measureId = STATION_REGISTRY['52118'].measure_id;

  // Open an active precursor episode for 52118 at 6.30 mAOD
  const opened = evaluatePrecursorEpisodes(precDb, {
    nowMs: t0,
    precursors: [{
      station_id: '52118',
      station_name: 'Hookbridge',
      trigger_mode: 'RAPID_PRE_ALERT_SURGE',
      timestamp: new Date(t0).toISOString(),
      stage_mAOD: 6.30,
      headroom_to_alert_m: 0.85,
      rate_1h_mh: 0.06,
      rate_3h_mh: 0.05
    }],
    measures: {
      [measureId]: [
        { dateTime: new Date(t0).toISOString(), value: 6.30 },
        { dateTime: new Date(t0 - 3600000).toISOString(), value: 6.24 }
      ]
    }
  });
  assert.equal(opened.length, 1);
  assert.equal(opened[0].transition_type, 'EPISODE_START');

  // Two consecutive receding polls (rate1h <= 0) with empty precursors -> must close to SUBSIDED
  const t1 = t0 + 15 * 60000;
  const poll1 = evaluatePrecursorEpisodes(precDb, {
    nowMs: t1,
    precursors: [],
    measures: {
      [measureId]: [
        { dateTime: new Date(t1).toISOString(), value: 6.22 },
        { dateTime: new Date(t1 - 3600000).toISOString(), value: 6.30 }
      ]
    }
  });
  assert.equal(poll1.length, 0, 'First clear poll increments consec_clear_count to 1');

  const t2 = t0 + 30 * 60000;
  const poll2 = evaluatePrecursorEpisodes(precDb, {
    nowMs: t2,
    precursors: [],
    measures: {
      [measureId]: [
        { dateTime: new Date(t2).toISOString(), value: 6.18 },
        { dateTime: new Date(t2 - 3600000).toISOString(), value: 6.28 }
      ]
    }
  });
  assert.equal(poll2.length, 1);
  assert.equal(poll2[0].transition_type, 'EPISODE_END');
  assert.equal(poll2[0].to_state, 'SUBSIDED');
  precDb.close();
});
