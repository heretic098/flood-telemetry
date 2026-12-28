import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { runMigrations } from '../src/js/db_migrations.js';
import {
  aggregateGlobalStatus,
  EA_FLOOD_AREA_CATALOG,
  STATION_REGISTRY,
  getEAFloodAreaMonitoringMeta,
  evaluateHydrographPrecursors,
  cleanHydrographPrecursorSeries,
  HYDROGRAPH_PRECURSOR_THRESHOLDS
} from '../src/js/hydro_engine.js';
import {
  pollAndProcessEAWarnings,
  getEAWarnings,
  getEAWarningsSummary,
  buildEAWarningsTimelineEntries,
  resetWarningManagerState
} from '../src/js/ea_warning_manager.js';
import {
  validateApiStatusPayload,
  validateApiWarningsPayload,
  FORBIDDEN_CALC_KEYS
} from '../src/js/contracts/index.js';
import { buildCardEAWarningStripHtml } from '../src/js/modules/ea_warnings_panel.js';

function createTempDb() {
  const db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  runMigrations(db);
  return db;
}

function makeReadingsSeries({ stationId, baseOffset = 0, stagesMaod, endIso = '2026-12-08T12:00:00Z', stepMin = 15 }) {
  const endMs = new Date(endIso).getTime();
  const n = stagesMaod.length;
  // Chronological descending (newest first, matching EA API & stored.measures convention)
  const out = [];
  for (let i = 0; i < n; i++) {
    const valMaod = stagesMaod[n - 1 - i];
    const ts = new Date(endMs - i * stepMin * 60000).toISOString();
    out.push({
      dateTime: ts,
      value: Number((valMaod - baseOffset).toFixed(3))
    });
  }
  return out;
}

test('aggregateGlobalStatus: preserves 2-arg backwards compatibility and escalates 3-arg EA alerts/warnings cleanly', () => {
  const allSecure = [
    { name: 'Curry Moor System', severity: 5 },
    { name: 'Athelney Spillway & Cuts Road', severity: 5 },
    { name: 'Northmoor & Saltmoor', severity: 5 },
    { name: 'Langport Confluence', severity: 5 }
  ];

  // 2-arg baseline
  const baseline = aggregateGlobalStatus(allSecure, false);
  assert.equal(baseline.topSeverity, 5);
  assert.equal(baseline.counterPill, '[ 🔴 0 Overtopping | 🟡 0 Warning | 🟢 4 Secure ]');
  assert.equal(baseline.bannerText, 'SYSTEM SECURE — ALL MOORS NORMAL | GRAVITY DISCHARGE ACTIVE');

  // 3-arg with 0 active EA warnings matches 2-arg identically
  const zeroEA = aggregateGlobalStatus(allSecure, true, {
    active_count: 0,
    has_severe_warning: false,
    has_flood_warning: false,
    has_flood_alert: false
  });
  assert.equal(zeroEA.topSeverity, 5);
  assert.equal(zeroEA.bannerText, 'SYSTEM SECURE — ALL MOORS NORMAL | Dunball sea gates shut by high tide (normal)');
  assert.equal(zeroEA.counterPill, baseline.counterPill);

  // 3-arg with active Flood Alert (Severity 3) while moors normal -> never SYSTEM SECURE, amber tier 3
  const alertEA = aggregateGlobalStatus(allSecure, false, {
    active_count: 2,
    has_severe_warning: false,
    has_flood_warning: false,
    has_flood_alert: true
  });
  assert.equal(alertEA.topSeverity, 3);
  assert.ok(!alertEA.bannerText.includes('SYSTEM SECURE'), 'Must never display SYSTEM SECURE while EA alerts are active');
  assert.ok(alertEA.bannerText.includes('MOORS NORMAL'), 'Must state MOORS NORMAL transparently');
  assert.ok(alertEA.bannerText.includes('2 EA FLOOD ALERTS ACTIVE (CATCHMENT WATCH)'));
  assert.ok(alertEA.bannerText.endsWith(' | GRAVITY DISCHARGE ACTIVE'));
  assert.ok(alertEA.counterPill.includes('🔴 0 Overtopping | 🟡 0 Warning | 🟢 4 Secure'));
  assert.ok(alertEA.counterPill.includes('2 EA Alerts'));

  // 3-arg with active Flood Warning (Severity 2) while moors normal -> critical tier 2
  const warningEA = aggregateGlobalStatus(allSecure, false, {
    active_count: 1,
    has_severe_warning: false,
    has_flood_warning: true,
    has_flood_alert: false
  });
  assert.equal(warningEA.topSeverity, 2);
  assert.ok(!warningEA.bannerText.includes('SYSTEM SECURE'));
  assert.ok(warningEA.bannerText.includes('1 EA FLOOD WARNING ACTIVE'));
  assert.ok(warningEA.counterPill.includes('1 EA Warning'));

  // 3-arg with physical overtopping + EA warning keeps physical severe counts intact
  const physicalOvertopping = [
    { name: 'Curry Moor System', severity: 2 },
    { name: 'Athelney Spillway & Cuts Road', severity: 5 }
  ];
  const combined = aggregateGlobalStatus(physicalOvertopping, true, {
    active_count: 1,
    has_severe_warning: true,
    has_flood_warning: false,
    has_flood_alert: false
  });
  assert.equal(combined.topSeverity, 1);
  assert.ok(combined.counterPill.includes('🔴 1 Overtopping | 🟡 0 Warning | 🟢 1 Secure'));
  assert.ok(combined.bannerText.includes('ACTION REQUIRED: CURRY MOOR SYSTEM OVERTOPPING'));
  assert.ok(combined.bannerText.includes('1 EA SEVERE FLOOD WARNING ACTIVE'));
});

test('ea_warning_manager: persists narrative_history snapshots across raise -> update -> escalate -> clear without breaking telemetry_events isolation', async () => {
  resetWarningManagerState();
  const db = createTempDb();

  const makeMockFetch = (payload) => async () => ({
    ok: true,
    status: 200,
    json: async () => payload
  });

  const measures = {
    '52118-level-stage-i-15_min-mAOD': [{ dateTime: '2026-12-08T08:00:00Z', value: 7.05 }],
    '52127-level-stage-i-15_min-mAOD': [{ dateTime: '2026-12-08T08:00:00Z', value: 5.20 }]
  };

  // 1. Raise Flood Alert (Severity 3)
  await pollAndProcessEAWarnings(db, makeMockFetch({
    items: [{
      '@id': 'http://environment.data.gov.uk/flood-monitoring/id/floods/112WAFTPM',
      floodArea: { notation: '112WAFTPM' },
      severityLevel: 3,
      timeRaised: '2026-12-08T08:00:00Z',
      timeSeverityChanged: '2026-12-08T08:00:00Z',
      timeMessageChanged: '2026-12-08T08:00:00Z',
      message: 'Initial Flood Alert issued <script>alert(1)</script>.'
    }]
  }), Date.parse('2026-12-08T08:00:00Z'), { measures });

  // 2. Message-only update (severity still 3) -> latest_snapshot_json remains null, narrative_history appends 'updated'
  await pollAndProcessEAWarnings(db, makeMockFetch({
    items: [{
      '@id': 'http://environment.data.gov.uk/flood-monitoring/id/floods/112WAFTPM',
      floodArea: { notation: '112WAFTPM' },
      severityLevel: 3,
      timeRaised: '2026-12-08T08:00:00Z',
      timeMessageChanged: '2026-12-08T10:00:00Z',
      message: 'Updated message: river Tone levels rising steadily.'
    }]
  }), Date.parse('2026-12-08T10:00:00Z'), {
    measures: {
      '52118-level-stage-i-15_min-mAOD': [{ dateTime: '2026-12-08T10:00:00Z', value: 7.25 }]
    }
  });

  const rawAfterUpdate = db.prepare('SELECT latest_snapshot_json FROM ea_warning_events WHERE target_area_notation = ?').get('112WAFTPM');
  assert.equal(rawAfterUpdate.latest_snapshot_json, null, 'Message-only update must preserve latest_snapshot_json === null');

  // 3. Escalate to Flood Warning (Severity 2)
  await pollAndProcessEAWarnings(db, makeMockFetch({
    items: [{
      '@id': 'http://environment.data.gov.uk/flood-monitoring/id/floods/112WAFTPM',
      floodArea: { notation: '112WAFTPM' },
      severityLevel: 2,
      timeRaised: '2026-12-08T08:00:00Z',
      timeSeverityChanged: '2026-12-08T12:00:00Z',
      timeMessageChanged: '2026-12-08T12:00:00Z',
      message: 'Escalated: Flood Warning now in force.'
    }]
  }), Date.parse('2026-12-08T12:00:00Z'), {
    measures: {
      '52118-level-stage-i-15_min-mAOD': [{ dateTime: '2026-12-08T12:00:00Z', value: 7.50 }]
    }
  });

  // 4. Clear via explicit Severity 4
  await pollAndProcessEAWarnings(db, makeMockFetch({
    items: [{
      '@id': 'http://environment.data.gov.uk/flood-monitoring/id/floods/112WAFTPM',
      floodArea: { notation: '112WAFTPM' },
      severityLevel: 4,
      timeSeverityChanged: '2026-12-08T18:00:00Z',
      message: 'Warning removed.'
    }]
  }), Date.parse('2026-12-08T18:00:00Z'), {
    measures: {
      '52118-level-stage-i-15_min-mAOD': [{ dateTime: '2026-12-08T18:00:00Z', value: 6.80 }]
    }
  });

  const warnings = getEAWarnings(db, { status: 'ALL' });
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].status, 'CLOSED');
  assert.equal(warnings[0].narrative_history.length, 4);
  assert.deepEqual(
    warnings[0].narrative_history.map(h => h.event_type),
    ['raised', 'updated', 'escalated', 'cleared']
  );
  assert.equal(warnings[0].narrative_history[0].station_snapshot.stations['52118'].stage_mAOD, 7.05);
  assert.equal(warnings[0].narrative_history[2].severity_level, 2);
  assert.equal(warnings[0].narrative_history[3].severity_level, 4);

  // [RULE-ENT-01]: telemetry_events table must remain completely untouched
  const telemetryCount = db.prepare('SELECT count(*) as c FROM telemetry_events').get().c;
  assert.equal(telemetryCount, 0, 'EA warnings must NEVER be inserted into telemetry_events');

  // Expanded timeline entries include all 4 lifecycle transitions
  const eaEntries = buildEAWarningsTimelineEntries(db, { limit: 20 });
  assert.equal(eaEntries.length, 4);
  assert.deepEqual(
    eaEntries.map(e => e.lifecycle_action),
    ['cleared', 'escalated', 'updated', 'raised']
  );
});

test('112WAFTESR promoted to monitored catchment metadata in catalog, manager, and Brue corridor card strip', () => {
  const entry = EA_FLOOD_AREA_CATALOG['112WAFTESR'];
  assert.equal(entry.is_monitored_catchment, true);
  assert.equal(entry.catchment, 'brue_sheppey');

  const meta = getEAFloodAreaMonitoringMeta('112WAFTESR');
  assert.equal(meta.is_monitored_catchment, true);
  assert.equal(meta.monitoring_status, 'MONITORED');

  const parrettMeta = getEAFloodAreaMonitoringMeta('112WAFYPL');
  assert.equal(parrettMeta.is_monitored_catchment, true);

  const stripHtml = buildCardEAWarningStripHtml('card-brue-corridor', [{
    target_area_notation: '112WAFTESR',
    area_name: entry.name,
    severity_level: 3,
    is_monitored_catchment: true
  }]);
  assert.ok(stripHtml.includes('East Somerset Rivers'));

  const unmonitoredStripHtml = buildCardEAWarningStripHtml('card-52233', [{
    target_area_notation: '112WAFYPL',
    area_name: 'Unmonitored Test Area',
    severity_level: 3,
    is_monitored_catchment: false,
    monitoring_note: 'Gauges not yet tracked on this dashboard'
  }]);
  assert.ok(unmonitoredStripHtml.includes('Gauges Not Tracked Here'));
  assert.ok(unmonitoredStripHtml.includes('Unmonitored Test Area'));
});

test('evaluateHydrographPrecursors: triggers OBSERVED STAGE RATE surges & high margin while suppressing 52153 glitches and 12h sub-invert dropouts', () => {
  const nowIso = '2026-12-08T12:00:00Z';
  const nowMs = Date.parse(nowIso);

  // 1. Rapid pre-alert surge on 52118 (Hookbridge: fallback 4.95, alert 7.15)
  // Build 25 readings over 6h rising from 5.75m to 6.15m (rise_6h = +0.40m >= 0.25m, rate_3h >= 0.067 m/h, margin_frac ~ 0.61 in [0.50, 0.75), headroom 1.00m <= 1.25m)
  const hookbridgeStages = [];
  for (let i = 0; i < 25; i++) {
    hookbridgeStages.push(5.75 + (i * 0.40) / 24);
  }

  // 1b. High pre-alert margin on 52120 (Huish Episcopi: fallback 6.68, alert 8.48 -> 75% margin = 8.03m, flat at 8.05m < 8.48m)
  const huishOffset = STATION_REGISTRY['52120'].datum_offset_mAOD;
  const huishHighMarginStages = Array.from({ length: 12 }, () => 8.05);

  // 2. Upper Tone 52108 station-specific 0.15m 6h rise override (typical/baseline 75.72, alert 76.99)
  const greenhamStages = [];
  for (let i = 0; i < 25; i++) {
    // Rise +0.18m over 6h (76.42 -> 76.60): passes 0.15m override for 52108 and >=50% margin above fallback
    if (i < 12) greenhamStages.push(76.42 + (i * 0.02) / 12);
    else greenhamStages.push(76.44 + ((i - 12) * 0.16) / 12);
  }
  const greenhamOffset = STATION_REGISTRY['52108'].datum_offset_mAOD;

  // 3. 52153 Midelney single-sample telemetry spike glitch (+1.10m in 15m) from calm 6.60m -> 7.70m
  const midelneyOffset = STATION_REGISTRY['52153'].datum_offset_mAOD;
  const midelneyGlitchStages = [
    6.55, 6.56, 6.56, 6.57, 6.57, 6.58, 6.58, 6.59, 6.59, 6.60,
    6.60, 6.60, 7.70 // +1.10m 15m glitch (> 0.75m limit)
  ];

  // 4. 52153 sub-invert dropout (5.20m < 5.50m invert) followed 4h later by rapid rise -> suppressed within 12h
  const midelneySubInvertStages = [
    6.50, 5.20, 6.60, 6.65, 6.72, 6.80, 6.90, 7.00, 7.10, 7.20, 7.30, 7.40, 7.50, 7.60, 7.70, 7.80, 7.90
  ];

  // 5. 52163 Dunball tidal outfall high swing must NEVER trigger fluvial precursors
  const dunballTideStages = [];
  for (let i = 0; i < 25; i++) dunballTideStages.push(2.00 + (i * 4.0) / 24);

  const precursors = evaluateHydrographPrecursors({
    '52118-level-stage-i-15_min-mAOD': makeReadingsSeries({ stationId: '52118', stagesMaod: hookbridgeStages, endIso: nowIso }),
    '52120-level-stage-i-15_min-mASD': makeReadingsSeries({ stationId: '52120', baseOffset: huishOffset, stagesMaod: huishHighMarginStages, endIso: nowIso }),
    '52108-level-stage-i-15_min-mASD': makeReadingsSeries({ stationId: '52108', baseOffset: greenhamOffset, stagesMaod: greenhamStages, endIso: nowIso }),
    '52153-level-stage-i-15_min-mASD': makeReadingsSeries({ stationId: '52153', baseOffset: midelneyOffset, stagesMaod: midelneyGlitchStages, endIso: nowIso }),
    '52163-level-tidal_level-i-15_min-mAOD': makeReadingsSeries({ stationId: '52163', stagesMaod: dunballTideStages, endIso: nowIso })
  }, { nowMs });

  const ids = precursors.map(p => p.station_id);
  assert.ok(ids.includes('52118'), '52118 rapid pre-alert surge must trigger precursor');
  assert.ok(ids.includes('52120'), '52120 high pre-alert margin (>=0.75) must trigger precursor');
  assert.ok(ids.includes('52108'), '52108 0.18m 6h surge must trigger precursor via 0.15m override');
  assert.ok(!ids.includes('52153'), '52153 15m telemetry spike (>0.75m) must be suppressed');
  assert.ok(!ids.includes('52163'), '52163 tidal outfall must never trigger fluvial precursor');

  const p52118 = precursors.find(p => p.station_id === '52118');
  assert.equal(p52118.indicator_label, 'OBSERVED STAGE RATE');
  assert.equal(p52118.trigger_mode, 'RAPID_PRE_ALERT_SURGE');
  assert.ok(p52118.narrative.includes('not a flood forecast'));
  const p52120 = precursors.find(p => p.station_id === '52120');
  assert.equal(p52120.trigger_mode, 'HIGH_PRE_ALERT_MARGIN');
  for (const k of FORBIDDEN_CALC_KEYS) {
    assert.equal(Object.hasOwn(p52118, k), false);
  }

  // Verify 12h post sub-invert suppression directly
  const subInvertSeries = makeReadingsSeries({ stationId: '52153', baseOffset: midelneyOffset, stagesMaod: midelneySubInvertStages, endIso: nowIso });
  const cleanedSub = cleanHydrographPrecursorSeries(subInvertSeries, STATION_REGISTRY['52153']);
  assert.equal(cleanedSub.suppressedBySubInvert, true, '12h window post sub-invert dropout must set suppressedBySubInvert=true');
  assert.ok(HYDROGRAPH_PRECURSOR_THRESHOLDS.SUB_INVERT_SUPPRESS_HOURS === 12);

  const subSuppressed = evaluateHydrographPrecursors({
    '52153-level-stage-i-15_min-mASD': subInvertSeries
  }, { nowMs });
  assert.equal(subSuppressed.length, 0, '52153 precursor must be suppressed for 12h after sub-invert dropout');

  // 6. Verify 5.51-6.12m dropout (below fallback - 0.50 = 6.13m) is caught on 52153
  const midelneyMidDropout = makeReadingsSeries({
    stationId: '52153',
    baseOffset: midelneyOffset,
    stagesMaod: [6.60, 5.90, 6.70, 6.85, 7.05, 7.25, 7.45, 7.65, 7.85],
    endIso: nowIso
  });
  assert.equal(cleanHydrographPrecursorSeries(midelneyMidDropout, STATION_REGISTRY['52153']).suppressedBySubInvert, true);
  assert.equal(evaluateHydrographPrecursors({ '52153-level-stage-i-15_min-mASD': midelneyMidDropout }, { nowMs }).length, 0);

  // 7. Verify calm 52153 (6.63m), summer penning 52120 (7.14m), and excluded tidal/polder/drain stations (52124, 52127, 52159, 52152, 52155, 52234) produce 0 false precursors
  const risingHigh = Array.from({ length: 25 }, (_, i) => i);
  const falsePositiveCheck = evaluateHydrographPrecursors({
    '52153-level-stage-i-15_min-mASD': makeReadingsSeries({ stationId: '52153', baseOffset: midelneyOffset, stagesMaod: Array.from({ length: 25 }, () => 6.63), endIso: nowIso }),
    '52120-level-stage-i-15_min-mASD': makeReadingsSeries({ stationId: '52120', baseOffset: huishOffset, stagesMaod: Array.from({ length: 25 }, () => 7.14), endIso: nowIso }),
    '52124-level-tidal_level-i-15_min-mAOD': makeReadingsSeries({ stationId: '52124', stagesMaod: risingHigh.map(i => 2.0 + i * 0.16), endIso: nowIso }),
    '52127-level-stage-i-15_min-mAOD': makeReadingsSeries({ stationId: '52127', stagesMaod: risingHigh.map(i => 5.0 + i * 0.05), endIso: nowIso }),
    '52159-level-stage-i-15_min-mAOD': makeReadingsSeries({ stationId: '52159', stagesMaod: risingHigh.map(i => 3.2 + i * 0.02), endIso: nowIso }),
    '52152-level-stage-i-15_min-mASD': makeReadingsSeries({ stationId: '52152', baseOffset: STATION_REGISTRY['52152'].datum_offset_mAOD, stagesMaod: risingHigh.map(i => 6.2 + i * 0.025), endIso: nowIso }),
    '52155-level-sump_level-i-15_min-mAOD': makeReadingsSeries({ stationId: '52155', stagesMaod: risingHigh.map(i => 4.6 + i * 0.02), endIso: nowIso }),
    '52234-level-downstage-i-15_min-mAOD': makeReadingsSeries({ stationId: '52234', stagesMaod: risingHigh.map(i => 6.7 + i * 0.03), endIso: nowIso })
  }, { nowMs });
  assert.deepEqual(falsePositiveCheck, [], 'Excluded tidal/polder/drain gauges and calm/penning 52153/52120 must produce 0 precursors');
});

test('/api/status, /api/warnings, and /api/events HTTP parity, unmonitored 112WAFTESR tag, and telemetry_events isolation', async () => {
  const tmpDbPath = path.join(os.tmpdir(), `issue91_server_${process.pid}_${Date.now()}.db`);
  const prevDbPath = process.env.DB_PATH;
  process.env.DB_PATH = tmpDbPath;

  const { server, db } = await import(`../server.js?issue91=${Date.now()}`);

  // Seed all 30 server MEASURE_IDS in telemetry so /api/status never touches external network
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const insertTelemetry = db.prepare(`
    INSERT OR REPLACE INTO telemetry (measure_id, readings_json, updated_at)
    VALUES (?, ?, ?)
  `);
  const insertHist = db.prepare(`
    INSERT OR REPLACE INTO historical_telemetry (measure_id, date_time, value)
    VALUES (?, ?, ?)
  `);

  const seedMeasure = (measureId, rawVal, customReadings = null) => {
    const readings = customReadings || [{ dateTime: nowIso, value: rawVal }];
    insertTelemetry.run(measureId, JSON.stringify(readings), nowIso);
    for (const r of readings) {
      insertHist.run(measureId, r.dateTime, r.value);
    }
  };

  for (const reg of Object.values(STATION_REGISTRY)) {
    const baseMaod = reg.is_relative_datum
      ? (reg.fallback_stage_local_m ?? 0.2)
      : ((reg.fallback_stage_mAOD ?? 3.0) - (reg.datum_offset_mAOD || 0));
    seedMeasure(reg.measure_id, baseMaod);
  }
  seedMeasure('52106-level-tidal_level-i-15_min-mAOD', 1.2);
  seedMeasure('E72439-level-tidal_level-Mean-15_min-mAOD', 1.2);

  // Seed a rapid pre-alert surge for 52118 so /api/events includes an OBSERVED STAGE RATE precursor
  const surgeStages = [];
  for (let i = 0; i < 25; i++) {
    surgeStages.push(5.75 + (i * 0.40) / 24);
  }
  seedMeasure(
    '52118-level-stage-i-15_min-mAOD',
    6.15,
    makeReadingsSeries({ stationId: '52118', stagesMaod: surgeStages, endIso: nowIso })
  );

  // Seed 1 canonical telemetry_events row and 1 active 112WAFTESR Flood Alert
  db.prepare(`
    INSERT INTO telemetry_events (
      asset_type, asset_id, from_state, to_state, severity_tier, start_time,
      trigger_stage_mAOD, peak_stage_mAOD, narrative, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('road', 'cuts_road', 'PASSABLE', 'ENCROACHING', 3, new Date(nowMs - 3600000).toISOString(), 7.12, 7.15, 'Margin water', 'ACTIVE');

  resetWarningManagerState();
  await pollAndProcessEAWarnings(db, async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      items: [{
        '@id': 'http://environment.data.gov.uk/flood-monitoring/id/floods/112WAFTESR',
        floodArea: { notation: '112WAFTESR' },
        severityLevel: 3,
        timeRaised: new Date(nowMs - 1800000).toISOString(),
        timeMessageChanged: new Date(nowMs - 1800000).toISOString(),
        message: 'East Somerset Rivers alert: River Brue rising <img src=x onerror=alert(1)>.'
      }]
    })
  }), nowMs, { measures: {} });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const [statusRes, brueStatusRes, warningsRes, eventsRes, eventsEaRes] = await Promise.all([
      fetch(`${baseUrl}/api/status`),
      fetch(`${baseUrl}/api/status?catchment=brue_sheppey`),
      fetch(`${baseUrl}/api/warnings?status=ACTIVE`),
      fetch(`${baseUrl}/api/events?limit=20`),
      fetch(`${baseUrl}/api/events?category=ea&limit=20`)
    ]);

    assert.equal(statusRes.status, 200);
    assert.equal(brueStatusRes.status, 200);
    assert.equal(warningsRes.status, 200);
    assert.equal(eventsRes.status, 200);
    assert.equal(eventsEaRes.status, 200);

    const statusJson = await statusRes.json();
    const brueStatusJson = await brueStatusRes.json();
    const warningsJson = await warningsRes.json();
    const eventsJson = await eventsRes.json();
    const eventsEaJson = await eventsEaRes.json();

    const statusValidation = validateApiStatusPayload(statusJson);
    assert.equal(statusValidation.valid, true, statusValidation.errors.join('; '));
    const brueStatusValidation = validateApiStatusPayload(brueStatusJson);
    assert.equal(brueStatusValidation.valid, true, brueStatusValidation.errors.join('; '));
    const warningsValidation = validateApiWarningsPayload(warningsJson);
    assert.equal(warningsValidation.valid, true, warningsValidation.errors.join('; '));

    // Somerset /api/status isolates 112WAFTESR out; Brue /api/status escalates global banner parity
    assert.equal(statusJson.ea_warnings.active_count, 0);
    assert.equal(brueStatusJson.ea_warnings.active_count, 1);
    assert.equal(brueStatusJson.global_status.top_severity, 3);
    assert.ok(!brueStatusJson.global_status.banner_text.includes('SYSTEM SECURE'));
    assert.ok(brueStatusJson.global_status.banner_text.includes('1 EA FLOOD ALERT ACTIVE'));
    assert.ok(brueStatusJson.global_status.counter_pill.includes('1 EA Alert'));

    // /api/warnings monitored 112WAFTESR catchment + narrative_history
    assert.equal(warningsJson.warnings.length, 1);
    assert.equal(warningsJson.warnings[0].target_area_notation, '112WAFTESR');
    assert.equal(warningsJson.warnings[0].is_monitored_catchment, true);
    assert.equal(warningsJson.warnings[0].narrative_history.length, 1);

    // /api/events preserves canonical telemetry_events in `events` AND interleaves in `timeline`
    assert.equal(eventsJson.events.length, 1);
    assert.equal(eventsJson.events[0].asset_id, 'cuts_road');
    const kinds = new Set(eventsJson.timeline.map(t => t.item_kind));
    assert.ok(kinds.has('telemetry_event'), 'timeline must contain physical telemetry_event');
    assert.ok(kinds.has('ea_warning_lifecycle'), 'timeline must contain ea_warning_lifecycle');
    assert.ok(kinds.has('hydrograph_precursor'), 'timeline must contain observable hydrograph_precursor');

    const eaTimelineRow = eventsJson.timeline.find(t => t.item_kind === 'ea_warning_lifecycle');
    assert.equal(eaTimelineRow.is_monitored_catchment, true);
    assert.ok(eventsEaJson.timeline.every(t => t.category === 'ea'));
  } finally {
    await new Promise(resolve => server.close(resolve));
    if (db && db.open) db.close();
    if (prevDbPath === undefined) delete process.env.DB_PATH;
    else process.env.DB_PATH = prevDbPath;
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(`${tmpDbPath}${suffix}`)) fs.unlinkSync(`${tmpDbPath}${suffix}`);
    }
  }
});

test('UI rendering: renderEventsTimeline escapes XSS payloads, renders >=44px filter toolbar & 112WAFTESR unmonitored pill', async () => {
  const prevDoc = globalThis.document;
  const listeners = new Map();
  const makeStubElement = (tag) => {
    const el = {
      tagName: String(tag).toUpperCase(),
      className: '',
      id: '',
      _attrs: {},
      _innerHTML: '',
      setAttribute(k, v) { this._attrs[k] = String(v); },
      getAttribute(k) { return this._attrs[k] ?? null; },
      addEventListener(type, fn) { listeners.set(type, fn); },
      querySelector(sel) {
        if (sel === '.events-timeline-list') return { set innerHTML(v) { el._lastListHtml = v; } };
        if (sel === '#timeline-count-badge span:last-child') return { textContent: '' };
        return null;
      },
      querySelectorAll() { return []; },
      set innerHTML(val) { this._innerHTML = String(val); },
      get innerHTML() { return this._innerHTML; }
    };
    return el;
  };

  globalThis.document = {
    readyState: 'loading',
    body: makeStubElement('body'),
    addEventListener() {},
    getElementById() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    createElement: (tag) => makeStubElement(tag)
  };

  try {
    const { renderEventsTimeline, getTimelineItemCategory, normalizePatchId } = await import(`../src/js/app.js?issue91ui=${Date.now()}`);
    const timelineEl = renderEventsTimeline([
      {
        id: 'ea-1-raised-0',
        item_kind: 'ea_warning_lifecycle',
        category: 'ea',
        lifecycle_action: 'raised',
        target_area_notation: '112WAFTESR',
        area_name: 'East Somerset Rivers (River Brue & River Sheppey)',
        severity_level: 3,
        severity_label: 'Flood Alert',
        timestamp: '2026-12-08T11:00:00Z',
        message: 'Alert text <script>alert("xss")</script> & rising',
        status: 'ACTIVE',
        is_monitored_catchment: false,
        monitoring_note: 'River Brue & Sheppey gauges not yet tracked on this dashboard',
        history_count: 2
      },
      {
        id: 'precursor-52118-2026-12-08T12:00:00Z',
        item_kind: 'hydrograph_precursor',
        category: 'physical',
        indicator_label: 'OBSERVED STAGE RATE',
        station_id: '52118',
        station_name: 'Hookbridge (River Tone)',
        timestamp: '2026-12-08T12:00:00Z',
        stage_mAOD: 6.55,
        alert_level_mAOD: 7.15,
        headroom_to_alert_m: 0.60,
        rate_3h_mh: 0.08,
        rise_6h_m: 0.36,
        consecutive_rising_steps: 5
      }
    ]);

    assert.ok(timelineEl.innerHTML.includes('role="toolbar"'));
    assert.ok(timelineEl.innerHTML.includes('All Activity'));
    assert.ok(timelineEl.innerHTML.includes('Leading Indicators'));
    assert.ok(timelineEl.innerHTML.includes('EA Alerts &amp; Warnings'));
    assert.ok(timelineEl.innerHTML.includes('Pumps'));
    assert.ok(timelineEl.innerHTML.includes('Roads, Spillways &amp; Gates'));
    assert.ok(timelineEl.innerHTML.includes('Background Context'));
    assert.ok(!timelineEl.innerHTML.includes('Physical Assets'), 'Legacy "Physical Assets" label must be retired');
    assert.ok(timelineEl.innerHTML.includes('Last 24h'));
    assert.ok(timelineEl.innerHTML.includes('Last 7d'));
    assert.ok(timelineEl.innerHTML.includes('Archive'));
    assert.ok(timelineEl.innerHTML.includes('id="timeline-summary-strip"'));
    assert.ok(timelineEl.innerHTML.includes('OBSERVED STAGE RATE'));
    assert.ok(timelineEl.innerHTML.includes('(not a flood forecast)'), 'Precursor card must display inline non-forecast qualifier');
    assert.ok(timelineEl.innerHTML.includes('River Brue &amp; Sheppey gauges not yet tracked on this dashboard'));
    assert.ok(!timelineEl.innerHTML.includes('<script>alert("xss")</script>'), 'Raw <script> tag must be HTML-escaped');
    assert.ok(timelineEl.innerHTML.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));

    // Quiet-day empty timeline always renders honest copy & 0 EVENTS
    const emptyEl = renderEventsTimeline([]);
    assert.ok(emptyEl.innerHTML.includes('0 EVENTS'));
    assert.ok(emptyEl.innerHTML.includes('No monitored threshold crossings or EA flood warning changes'));

    // Category mapping & My Patch validator
    assert.equal(getTimelineItemCategory({ event_class: 'precursor' }), 'leading');
    assert.equal(getTimelineItemCategory({ event_class: 'ea_warning' }), 'ea');
    assert.equal(getTimelineItemCategory({ event_class: 'asset_state', asset_type: 'polder' }), 'pumps');
    assert.equal(getTimelineItemCategory({ event_class: 'asset_state', asset_type: 'road' }), 'roads_gates');
    assert.equal(getTimelineItemCategory({ event_class: 'context' }), 'context');
    assert.equal(normalizePatchId('curry_moor_lyng'), 'curry_moor_lyng');
    assert.equal(normalizePatchId('__proto__'), 'all');

    // Archive parity: render ALL closed_in_window items (> 16) matching CLOSED (<N>) header
    const manyClosed = Array.from({ length: 24 }, (_, idx) => ({
      partition_key: `asset:52124:${idx + 1}`,
      event_class: 'asset_state',
      catchment_id: 'estuary',
      asset_id: '52124',
      station_id: '52124',
      asset_type: 'gauge',
      normalized_severity: 3,
      status: 'CLOSED',
      to_state: 'ALERT',
      started_at: new Date(Date.UTC(2026, 10, 27 - Math.floor(idx / 2), 8, 0)).toISOString(),
      occurred_at: new Date(Date.UTC(2026, 10, 27 - Math.floor(idx / 2), 9, 15)).toISOString(),
      ended_at: new Date(Date.UTC(2026, 10, 27 - Math.floor(idx / 2), 9, 15)).toISOString(),
      summary_text: `West Quay Bridgwater alert #${idx + 1}`
    }));
    const archiveEl = renderEventsTimeline(manyClosed, {
      window_summary: {
        window: 'all',
        still_active_count: 0,
        opened_count: 0,
        closed_count: 24,
        total_events_count: 24,
        valid_gauge_count: 14,
        total_gauge_count: 14,
        is_telemetry_stale: false
      },
      still_active_carryover: [],
      opened_in_window: [],
      closed_in_window: manyClosed
    });
    assert.ok(archiveEl.innerHTML.includes('CLOSED (24)'));
    assert.equal(
      (archiveEl.innerHTML.match(/class="event-timeline-row /g) || []).length,
      24,
      'Archive must render all 24 closed items instead of silently truncating at 16'
    );
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});
