import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STATION_REGISTRY,
  HYDRO_THRESHOLDS,
  PUMPED_TRAJECTORY_STATION_IDS,
  OBSERVED_DRAWDOWN_BANDS,
  computeTrajectoryMetrics,
  computeOlsSlopeCmPerHr,
  evaluateSawtoothWaveform,
  computeBoundedRunway,
  lookupObservedDrawdownBand,
  evaluateHuishCutoffMargin,
  evaluateMonksClyseHeadroom,
  computeAllStationTrajectories,
  evaluateTopologyNetwork
} from '../src/js/hydro_engine.js';

import {
  validateApiStatusPayload,
  validateApiTopologyPayload,
  validateTrajectoryInvariants
} from '../src/js/contracts/index.js';

import {
  buildOverviewTrajectoryPill,
  buildHuishCutoffPill,
  buildMonksHeadroomPill
} from '../src/js/app.js';

function make15MinSeries(startIso, values, datumOffset = 0) {
  const startMs = Date.parse(startIso);
  // Returned newest-first like EA / SQLite telemetry store
  return values.map((v, idx) => ({
    dateTime: new Date(startMs + idx * 15 * 60 * 1000).toISOString(),
    value: Number((v - datumOffset).toFixed(4))
  })).reverse();
}

test('Pumped trajectory station list and empirical drawdown bands satisfy [RULE-SSOT-01] & [RULE-CALC-01]', () => {
  assert.deepEqual([...PUMPED_TRAJECTORY_STATION_IDS], ['52127', '52159', '52152', '52155']);
  for (const id of PUMPED_TRAJECTORY_STATION_IDS) {
    assert.ok(Array.isArray(OBSERVED_DRAWDOWN_BANDS[id]) && OBSERVED_DRAWDOWN_BANDS[id].length >= 1);
    for (const band of OBSERVED_DRAWDOWN_BANDS[id]) {
      assert.ok(band.medianCmHr < 0);
      assert.ok(band.fastestCmHr <= band.p25CmHr);
      assert.equal(Object.prototype.hasOwnProperty.call(band, 'cumecs'), false);
    }
  }
});

test('6h OLS window rejects insufficient sample count (<12) or short span (<4.5h)', () => {
  const baseMs = Date.parse('2026-11-08T12:00:00Z');
  const shortSpan = Array.from({ length: 12 }, (_, i) => ({
    ms: baseMs + i * 15 * 60 * 1000, // 2.75h span < 4.5h
    val: 5.0 + i * 0.01
  }));
  assert.equal(computeOlsSlopeCmPerHr(shortSpan), null);

  const sparsePts = Array.from({ length: 8 }, (_, i) => ({
    ms: baseMs + i * 45 * 60 * 1000, // 5.25h span, only 8 readings < 12
    val: 5.0 + i * 0.02
  }));
  assert.equal(computeOlsSlopeCmPerHr(sparsePts), null);
});

test('Sawtooth guard suppresses routine 60-90 min pump cycling on 52127 and 52152 [Archive Calibration]', () => {
  // 24h (96 slots) of 90-min pump sawtooth around Curry Moor fallback 4.47m (5cm drawdown steps)
  const vals52127 = [];
  for (let i = 0; i < 96; i++) {
    const phase = i % 6; // 90-min cycle: rises 5 slots, drops 1 slot by 0.05m
    vals52127.push(4.42 + (phase === 5 ? 0.00 : phase * 0.012));
  }
  const readings52127 = make15MinSeries('2026-01-19T00:00:00Z', vals52127);
  const nowMs = Date.parse(readings52127[0].dateTime);
  const traj52127 = computeTrajectoryMetrics(readings52127, { stationId: '52127', nowMs });

  assert.equal(traj52127.suppressed, false);
  assert.equal(traj52127.window_hours, 6);
  assert.equal(traj52127.is_sawtooth_cycling, true);
  assert.equal(traj52127.regime, 'STEADY');
  assert.match(traj52127.label, /Normal pump cycling/);
  assert.equal(traj52127.runway, null);

  // 52152 (Longload Drain, datum +5.0m): post-spike drawdown recovery (net12h < +0.08m) must stay STEADY
  const vals52152 = [];
  for (let i = 0; i < 96; i++) {
    if (i < 48) vals52152.push(6.50 - i * 0.01); // receding from 6.50 -> 6.03
    else vals52152.push(6.03 + (i % 4 === 3 ? -0.025 : 0.008)); // cycling near 6.03 (net12h < 0.08)
  }
  const readings52152 = make15MinSeries('2026-12-03T16:00:00Z', vals52152, STATION_REGISTRY['52152'].datum_offset_mAOD);
  const traj52152 = computeTrajectoryMetrics(readings52152, {
    stationId: '52152',
    nowMs: Date.parse(readings52152[0].dateTime)
  });
  assert.notEqual(traj52152.regime, 'RISING_ACCELERATING');
  assert.equal(traj52152.regime, 'STEADY');
});

test('Pumped basin 4-slot persistence detects sustained flood acceleration and curve-bending deceleration', () => {
  // Build 18h (72 slots) on Curry Moor (52127, fallback 4.47m, routine ceiling 4.72m):
  // First 6h (slots 0..23): steady at 6.10m (0 cm/h)
  // Next 6h (slots 24..47): rising +1.0 cm/h (0.0025m/slot -> 6.10 -> 6.16)
  // Final 6h (slots 48..71): accelerating to +3.0 cm/h (0.0075m/slot -> 6.16 -> 6.34)
  const accelVals = [];
  for (let i = 0; i < 72; i++) {
    if (i < 24) accelVals.push(6.10);
    else if (i < 48) accelVals.push(6.10 + (i - 23) * 0.0025);
    else accelVals.push(6.16 + (i - 47) * 0.0075);
  }
  const accelReadings = make15MinSeries('2026-01-24T00:00:00Z', accelVals);
  const trajAccel = computeTrajectoryMetrics(accelReadings, {
    stationId: '52127',
    nowMs: Date.parse(accelReadings[0].dateTime)
  });
  assert.equal(trajAccel.regime, 'RISING_ACCELERATING');
  assert.ok(trajAccel.rate_cm_per_hr >= 2.0);
  assert.ok(trajAccel.inflection_cm_per_hr >= 0.5);
  assert.equal(trajAccel.sawtooth_lost, true);
  assert.ok(trajAccel.runway !== null && trajAccel.runway.hours < 36);
  assert.equal(trajAccel.runway.is_rate_estimate, true);
  assert.match(trajAccel.runway.label, /at current rise rate/);

  // Now curve bending (decelerating): prior 6h +3.0 cm/h, latest 6h +1.0 cm/h
  const decelVals = [];
  for (let i = 0; i < 72; i++) {
    if (i < 48) decelVals.push(6.20 + i * 0.0075); // +3.0 cm/h
    else decelVals.push(6.20 + 47 * 0.0075 + (i - 47) * 0.0025); // +1.0 cm/h
  }
  const decelReadings = make15MinSeries('2026-01-25T00:00:00Z', decelVals);
  const trajDecel = computeTrajectoryMetrics(decelReadings, {
    stationId: '52127',
    nowMs: Date.parse(decelReadings[0].dateTime)
  });
  assert.equal(trajDecel.regime, 'RISING_DECELERATING');
  assert.ok(trajDecel.rate_cm_per_hr > 0.5);
  assert.ok(trajDecel.inflection_cm_per_hr <= -0.5);
  assert.match(trajDecel.label, /Still rising, climb slowing/);
});

test('Bounded runway strictly hides >=12h and never displays forecast claims [RULE-HUM-01]', () => {
  // Stage 6.60m rising slowly at +0.6 cm/h -> 0.75m below 7.35m Athelney crest -> 125h (>= 12h) -> null!
  const slowRunway = computeBoundedRunway('52127', 6.60, 0.6);
  assert.equal(slowRunway, null);

  // Stage 7.00m rising at +2.0 cm/h -> 0.35m below 7.35m -> 17.5h (>= 12h) -> null!
  const midRunway = computeBoundedRunway('52127', 7.00, 2.0);
  assert.equal(midRunway, null);

  // Stage 7.00m rising at +5.0 cm/h -> 0.35m below 7.35m -> 7.0h (< 12h) -> shown!
  const activeRunway = computeBoundedRunway('52127', 7.00, 5.0);
  assert.ok(activeRunway !== null);
  assert.equal(activeRunway.hours, 7.0);
  assert.equal(activeRunway.target_mAOD, 7.35);
  assert.equal(activeRunway.is_rate_estimate, true);

  // Huish 52120 does not duplicate 8.20m in label
  const huishRunway = computeBoundedRunway('52120', 7.90, 5.0);
  assert.ok(huishRunway !== null);
  assert.match(huishRunway.label, /to pump cut-off \(8\.20m\)/);
  assert.doesNotMatch(huishRunway.label, /8\.20m pump cut-off \(8\.20m\)/);

  // Beer Wall 52157 uses High channel flow label (not In-channel alert) and amber_slate below 6.00m
  const bwVals = [
    ...Array.from({ length: 12 }, () => 3.20),
    3.24, 3.30, 3.38, 3.48
  ];
  const bwReadings = make15MinSeries('2026-12-18T12:00:00Z', bwVals);
  const bwTraj = computeTrajectoryMetrics(bwReadings, {
    stationId: '52157',
    nowMs: Date.parse(bwReadings[0].dateTime)
  });
  assert.equal(bwTraj.regime, 'RISING_ACCELERATING');
  assert.equal(bwTraj.badge_tone, 'amber_slate');
  assert.ok(bwTraj.runway !== null);
  assert.equal(bwTraj.runway.target_label, 'High channel flow');

  // Open fluvial gauge decelerating far below alert (>0.60m) suppresses linear runway even when <12h
  const decelVals = [
    ...Array.from({ length: 8 }, (_, i) => 5.60 + i * 0.08),
    6.20, 6.22, 6.24, 6.26
  ];
  const decelReadings = make15MinSeries('2026-12-18T12:00:00Z', decelVals);
  const decelTraj = computeTrajectoryMetrics(decelReadings, {
    stationId: '52118',
    nowMs: Date.parse(decelReadings[0].dateTime)
  });
  assert.equal(decelTraj.regime, 'RISING_DECELERATING');
  assert.equal(decelTraj.runway, null);
});

test('Observed drawdown bands attach when falling <= -0.2 cm/h without sawtooth cycling', () => {
  // 18h steady recession at -0.50 cm/h from 6.90m down toward 6.81m
  const vals = Array.from({ length: 72 }, (_, i) => 6.90 - i * 0.00125);
  const readings = make15MinSeries('2026-01-27T00:00:00Z', vals);
  const traj = computeTrajectoryMetrics(readings, {
    stationId: '52127',
    nowMs: Date.parse(readings[0].dateTime)
  });
  assert.ok(traj.rate_cm_per_hr <= -0.2);
  assert.ok(traj.observed_drawdown_band !== null);
  assert.equal(traj.observed_drawdown_band.label, 'High Storage (>6.50m)');
  assert.equal(traj.observed_drawdown_band.median_cm_per_hr, -0.45);
});

test('52234 flatline freeze strictly suppresses rate, inflection, runway, and 52233-52234 shrinkage alerts', () => {
  // 60 identical 6.729m readings (15h static >= 12h DEFAULT_MIN_FLATLINE_READINGS=48)
  const frozenVals = Array.from({ length: 60 }, () => 6.729);
  const frozen52234 = make15MinSeries('2026-12-04T02:00:00Z', frozenVals);
  const rising52233Vals = Array.from({ length: 60 }, (_, i) => 6.75 + i * 0.01);
  const fresh52233 = make15MinSeries('2026-12-04T02:00:00Z', rising52233Vals);
  const nowMs = Date.parse(fresh52233[0].dateTime);

  const traj52234 = computeTrajectoryMetrics(frozen52234, { stationId: '52234', nowMs });
  assert.equal(traj52234.suppressed, true);
  assert.equal(traj52234.suppression_reason, 'FLATLINED');
  assert.equal(traj52234.rate_m_per_hr, null);
  assert.equal(traj52234.rate_cm_per_hr, null);
  assert.equal(traj52234.inflection_cm_per_hr, null);
  assert.equal(traj52234.runway, null);
  assert.match(traj52234.label, /SENSOR FROZEN/);

  const headroom = evaluateMonksClyseHeadroom({
    '52233-level-stage-i-15_min-mAOD': fresh52233,
    '52234-level-downstage-i-15_min-mAOD': frozen52234
  }, { nowMs });
  assert.equal(headroom.suppressed, true);
  assert.equal(headroom.delta_h_m, null);
  assert.equal(headroom.delta_h_rate_cm_per_hr, null);
  assert.equal(headroom.shrinkage_warning, false);
});

test('52120 8.20 mAOD Huish cut-off headroom tracks closing rate and <36h runway', () => {
  // 52120 rising from 7.50m to 7.98m over 12h (+4.0 cm/h) -> headroom +0.22m, ~5.5h to 8.20m
  const vals = Array.from({ length: 49 }, (_, i) => 7.50 + i * 0.01);
  const readings = make15MinSeries('2026-12-03T00:00:00Z', vals, STATION_REGISTRY['52120'].datum_offset_mAOD);
  const nowMs = Date.parse(readings[0].dateTime);
  const cutoff = evaluateHuishCutoffMargin(readings, { nowMs });

  assert.equal(cutoff.suppressed, false);
  assert.equal(cutoff.cutoff_mAOD, HYDRO_THRESHOLDS.HUISH_EPISCOPI.RIVER_CUTOFF_MAOD);
  assert.equal(cutoff.headroom_m, 0.22);
  assert.equal(cutoff.closing_rate_cm_per_hr, 4);
  assert.ok(cutoff.runway_hours > 5 && cutoff.runway_hours < 6);
  assert.match(cutoff.status_label, /Closing \+4\.0 cm\/h/);
});

test('API contract parity: evaluateTopologyNetwork and computeAllStationTrajectories pass schema validators [RULE-PAR-01]', () => {
  const vals52127 = Array.from({ length: 60 }, (_, i) => 6.20 + i * 0.004);
  const vals52234 = Array.from({ length: 60 }, () => 6.729);
  const r52127 = make15MinSeries('2026-12-04T02:00:00Z', vals52127);
  const r52234 = make15MinSeries('2026-12-04T02:00:00Z', vals52234);
  const nowMs = Date.parse(r52127[0].dateTime);
  const measures = {
    '52127-level-stage-i-15_min-mAOD': r52127,
    '52234-level-downstage-i-15_min-mAOD': r52234
  };

  const topo = evaluateTopologyNetwork(measures, undefined, { nowMs });
  const summary = computeAllStationTrajectories(measures, { nowMs });

  assert.deepEqual(topo.trajectories['52127'], summary.stations['52127']);
  assert.deepEqual(topo.trajectories['52234'], summary.stations['52234']);
  assert.deepEqual(topo.nodes.find(n => n.id === '52234').trajectory, summary.stations['52234']);
  assert.equal(validateTrajectoryInvariants(summary.stations).length, 0);

  const topoCheck = validateApiTopologyPayload(topo);
  assert.equal(topoCheck.valid, true, topoCheck.errors.join('; '));

  const statusCheck = validateApiStatusPayload({
    status: 'ok',
    system_timestamps: {
      client_poll_at: new Date(nowMs).toISOString(),
      db_synced_at: new Date(nowMs).toISOString(),
      latest_ea_reading_at: new Date(nowMs).toISOString()
    },
    global_status: {
      counter_pill: 'All Systems Nominal',
      banner_text: 'Nominal',
      top_severity: 5,
      is_tide_locked: false
    },
    tidal_intelligence: null,
    trajectories: summary.stations,
    huish_cutoff_margin: summary.huish_cutoff_margin,
    monks_clyse_headroom: summary.monks_clyse_headroom,
    active_events: [],
    roads: {
      counts: { all: 1, impassable: 0, encroaching: 0, passable: 1 },
      corridors_list: [{ asset_id: 'cuts_road', name: 'Cuts Road', status: 'PASSABLE', stage_mAOD: 6.44 }]
    }
  });
  assert.equal(statusCheck.valid, true, statusCheck.errors.join('; '));
});

test('Overview trajectory pill builders triple-encode active states and suppress frozen sensors', () => {
  const vals = Array.from({ length: 72 }, (_, i) => (i < 48 ? 6.70 + i * 0.0025 : 6.82 + (i - 47) * 0.0075));
  const accelReadings = make15MinSeries('2026-01-24T00:00:00Z', vals);
  const traj = computeTrajectoryMetrics(accelReadings, {
    stationId: '52127',
    nowMs: Date.parse(accelReadings[0].dateTime)
  });
  const accelPill = buildOverviewTrajectoryPill('Curry Moor 6h Trajectory (52127)', traj);
  assert.ok(accelPill.className.includes('trajectory-pill--amber'));
  assert.match(accelPill.html, /Climbing faster/);
  assert.match(accelPill.html, /at current rise rate/);
  assert.match(accelPill.html, /linear rate estimate, not a flood forecast/);
  assert.match(accelPill.tooltip, /linear rate estimate, not a flood forecast/);

  const frozenVals = Array.from({ length: 60 }, () => 6.729);
  const frozen52234 = make15MinSeries('2026-12-04T02:00:00Z', frozenVals);
  const frozenTraj = computeTrajectoryMetrics(frozen52234, {
    stationId: '52234',
    nowMs: Date.parse(frozen52234[0].dateTime)
  });
  const frozenPill = buildOverviewTrajectoryPill('Sowy (52234)', frozenTraj);
  assert.ok(frozenPill.className.includes('trajectory-pill--slate'));
  assert.match(frozenPill.html, /SENSOR FROZEN/);
  assert.doesNotMatch(frozenPill.html, /cm\/h/);

  const headroom = evaluateMonksClyseHeadroom({
    '52233-level-stage-i-15_min-mAOD': accelReadings,
    '52234-level-downstage-i-15_min-mAOD': frozen52234
  }, { nowMs: Date.parse(frozen52234[0].dateTime) });
  const headroomPill = buildMonksHeadroomPill(headroom, { isFlatlined: true, flatlineHours: 12 });
  assert.match(headroomPill.html, /SENSOR FROZEN/);
  assert.match(headroomPill.tooltip, /paused while 52234 is static, stale, or offline/);

  const cutoff = evaluateHuishCutoffMargin(
    make15MinSeries('2026-12-03T00:00:00Z', Array.from({ length: 49 }, (_, i) => 7.50 + i * 0.01), STATION_REGISTRY['52120'].datum_offset_mAOD),
    { nowMs: Date.parse('2026-12-03T12:00:00Z') }
  );
  const cutoffPill = buildHuishCutoffPill(cutoff);
  assert.ok(cutoffPill.className.includes('trajectory-pill--amber'));
  assert.match(cutoffPill.html, /\+0\.22m headroom/);
  assert.match(cutoffPill.html, /Closing \+4\.0 cm\/h/);
  assert.match(cutoffPill.html, /linear rate estimate, not a flood forecast/);
});
