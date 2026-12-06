#!/usr/bin/env node
/**
 * Read-Only Empirical Backtest for Issue #92 Trajectory Engine
 *
 * Verifies cycle-matched 6h OLS rates, sawtooth + routine-band suppression,
 * 4-slot persistence, Jan 24 Chandra acceleration, Jan 25-26 deceleration,
 * 52120 8.20 mAOD cut-off correlation, 52152 Dec 3 spike, and 52234 flatline
 * against ea_somerset_archive.db (and telemetry.db for 52152 / Dec 2026).
 *
 * Usage:
 *   node scripts/backtest_trajectory_archive.js [--archive=/path/to/ea_somerset_archive.db] [--telemetry=/path/to/telemetry.db]
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import Database from 'better-sqlite3';
import {
  STATION_REGISTRY,
  computeTrajectoryMetrics,
  evaluateHuishCutoffMargin,
  evaluateMonksClyseHeadroom
} from '../src/js/hydro_engine.js';

const args = process.argv.slice(2);
const archivePath = args.find(a => a.startsWith('--archive='))?.split('=')[1]
  || (fs.existsSync('./ea_somerset_archive.db') ? './ea_somerset_archive.db' : '/home/jonathan/Desktop/flood-telemetry/ea_somerset_archive.db');
const telemetryPath = args.find(a => a.startsWith('--telemetry='))?.split('=')[1]
  || (fs.existsSync('./telemetry.db') ? './telemetry.db' : '/home/jonathan/Desktop/flood-telemetry/telemetry.db');

const adb = new Database(archivePath, { readonly: true });
const tdb = fs.existsSync(telemetryPath) ? new Database(telemetryPath, { readonly: true }) : null;

function loadSeriesDesc(db, table, measureId, minDt = null, maxDt = null) {
  let sql = `SELECT date_time AS dateTime, value FROM ${table} WHERE measure_id = ?`;
  const params = [measureId];
  if (minDt) { sql += ' AND date_time >= ?'; params.push(minDt); }
  if (maxDt) { sql += ' AND date_time <= ?'; params.push(maxDt); }
  sql += ' ORDER BY date_time DESC';
  return db.prepare(sql).all(...params);
}

console.log('[Backtest #92] Archive:', archivePath);

// 1. 52127 (Curry Moor): Jan 19-20 calm cycling vs Jan 24 Chandra accel vs Jan 25 decel
const rows52127Jan = loadSeriesDesc(adb, 'historical_telemetry', '52127-level-stage-i-15_min-mAOD', '2026-01-18T00:00:00Z', '2026-01-27T00:00:00Z');
const sliceAt = (descRows, iso) => {
  const idx = descRows.findIndex(r => r.dateTime === iso);
  assert.ok(idx >= 0, `Missing slot ${iso}`);
  // Pass trailing 24h (96 slots) newest-first
  return descRows.slice(idx, idx + 96);
};

// 1a. Jan 19-20 calm sawtooth cycling -> 0 RISING_ACCELERATING
const jan19_20Slots = rows52127Jan.filter(r => r.dateTime >= '2026-01-19T00:00:00Z' && r.dateTime <= '2026-01-20T18:00:00Z');
let calmAccelFlips = 0;
for (const r of jan19_20Slots) {
  const win = sliceAt(rows52127Jan, r.dateTime);
  const traj = computeTrajectoryMetrics(win, { stationId: '52127', nowMs: Date.parse(r.dateTime) });
  if (traj.regime === 'RISING_ACCELERATING') calmAccelFlips++;
}
assert.equal(calmAccelFlips, 0, `Expected 0 calm acceleration flips on Jan 19-20, got ${calmAccelFlips}`);

// 1b. Jan 24 Storm Chandra -> cleanly detects RISING_ACCELERATING
const jan24Win = sliceAt(rows52127Jan, '2026-01-24T14:45:00Z');
const jan24Traj = computeTrajectoryMetrics(jan24Win, { stationId: '52127', nowMs: Date.parse('2026-01-24T14:45:00Z') });
assert.equal(jan24Traj.regime, 'RISING_ACCELERATING');
assert.ok(jan24Traj.rate_cm_per_hr >= 1.9 && jan24Traj.inflection_cm_per_hr >= 0.5);
console.log('  ✔ 52127 Jan 24 Chandra:', jan24Traj.label, '| inflection=', jan24Traj.inflection_cm_per_hr, 'cm/h');

// 1c. Jan 25 curve-bending deceleration -> cleanly detects RISING_DECELERATING
const jan25Win = sliceAt(rows52127Jan, '2026-01-25T10:00:00Z');
const jan25Traj = computeTrajectoryMetrics(jan25Win, { stationId: '52127', nowMs: Date.parse('2026-01-25T10:00:00Z') });
assert.equal(jan25Traj.regime, 'RISING_DECELERATING');
assert.ok(jan25Traj.rate_cm_per_hr > 1.0 && jan25Traj.inflection_cm_per_hr <= -0.9);
console.log('  ✔ 52127 Jan 25 Deceleration:', jan25Traj.label, '| inflection=', jan25Traj.inflection_cm_per_hr, 'cm/h');

// 2. Summer/Autumn 2026 calm cycling check across 52127, 52159, 52155 (Apr 01 - Nov 24 2026)
for (const [id, mid] of [
  ['52127', '52127-level-stage-i-15_min-mAOD'],
  ['52159', '52159-level-stage-i-15_min-mAOD'],
  ['52155', '52155-level-sump_level-i-15_min-mAOD']
]) {
  const summerRows = loadSeriesDesc(adb, 'historical_telemetry', mid, '2026-04-01T00:00:00Z', '2026-11-24T23:45:00Z');
  let summerAccelFlips = 0;
  for (let i = 0; i <= summerRows.length - 96; i++) {
    const win = summerRows.slice(i, i + 96);
    const traj = computeTrajectoryMetrics(win, { stationId: id, nowMs: Date.parse(win[0].dateTime) });
    if (traj.regime === 'RISING_ACCELERATING') summerAccelFlips++;
  }
  assert.equal(summerAccelFlips, 0, `${id} summer calm must have 0 RISING_ACCELERATING flips, got ${summerAccelFlips}`);
  console.log(`  ✔ ${id} Apr–Nov 2026 calm (${summerRows.length} slots): 0 false acceleration flips`);
}

// 3. 52234 Frozen Sensor Freeze Verification (pre-freeze vs post-freeze 2026-08-29T19:30Z)
const rows52234Post = loadSeriesDesc(adb, 'historical_telemetry', '52234-level-downstage-i-15_min-mAOD', '2026-08-29T19:30:00Z', '2026-09-05T00:00:00Z');
const rows52233Post = loadSeriesDesc(adb, 'historical_telemetry', '52233-level-stage-i-15_min-mAOD', '2026-08-29T19:30:00Z', '2026-09-05T00:00:00Z');
const postWin52234 = rows52234Post.slice(0, 96);
const postWin52233 = rows52233Post.slice(0, 96);
const postNowMs = Date.parse(postWin52234[0].dateTime);
const frozenTraj = computeTrajectoryMetrics(postWin52234, { stationId: '52234', nowMs: postNowMs });
assert.equal(frozenTraj.suppressed, true);
assert.equal(frozenTraj.suppression_reason, 'FLATLINED');
assert.equal(frozenTraj.rate_cm_per_hr, null);
assert.equal(frozenTraj.runway, null);

const suppressedHeadroom = evaluateMonksClyseHeadroom({
  '52233-level-stage-i-15_min-mAOD': postWin52233,
  '52234-level-downstage-i-15_min-mAOD': postWin52234
}, { nowMs: postNowMs });
assert.equal(suppressedHeadroom.suppressed, true);
assert.equal(suppressedHeadroom.delta_h_m, null);
assert.equal(suppressedHeadroom.shrinkage_warning, false);
console.log('  ✔ 52234 Post-Freeze (Aug 29+):', frozenTraj.label, '| headroom suppressed=', suppressedHeadroom.suppressed);

// 4. telemetry.db checks: 52152 Dec 3 spike + 0 calm flips, and 52120 8.20m crossing
if (tdb) {
  const rows52152 = loadSeriesDesc(tdb, 'historical_telemetry', '52152-level-stage-i-15_min-mASD');
  let spikeDetected = false;
  let calmFlips52152 = 0;
  for (let i = 0; i <= rows52152.length - 96; i++) {
    const win = rows52152.slice(i, i + 96);
    const dt = win[0].dateTime;
    const traj = computeTrajectoryMetrics(win, { stationId: '52152', nowMs: Date.parse(dt) });
    if (traj.regime === 'RISING_ACCELERATING') {
      if (dt.startsWith('2026-12-03')) spikeDetected = true;
      else calmFlips52152++;
    }
  }
  assert.equal(calmFlips52152, 0, `52152 must have 0 calm acceleration flips, got ${calmFlips52152}`);
  assert.equal(spikeDetected, true, '52152 must detect Dec 3 spike');
  console.log('  ✔ 52152 telemetry.db backtest: Dec 3 spike caught, 0 calm/post-spike false flips');

  const rows52120 = loadSeriesDesc(tdb, 'historical_telemetry', '52120-level-stage-i-15_min-mASD', '2026-12-02T12:00:00Z', '2026-12-03T06:00:00Z');
  const idx0400 = rows52120.findIndex(r => r.dateTime === '2026-12-03T04:00:00Z');
  assert.ok(idx0400 >= 0);
  const cutoffAt0400 = evaluateHuishCutoffMargin(rows52120.slice(idx0400, idx0400 + 48), { nowMs: Date.parse('2026-12-03T04:00:00Z') });
  assert.equal(cutoffAt0400.suppressed, false);
  assert.ok(cutoffAt0400.closing_rate_cm_per_hr >= 4.0);
  console.log('  ✔ 52120 Dec 3 04:00Z 8.20m Cut-Off:', cutoffAt0400.status_label);
  tdb.close();
}

adb.close();
console.log('[Backtest #92] ALL ARCHIVE ASSERTIONS PASSED');
