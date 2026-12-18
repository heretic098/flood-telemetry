import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Hermetic isolated DB & camera buffer ([RULE-TEST-02]) BEFORE importing server.js
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue94-wave-lag-'));
process.env.DB_PATH = path.join(tmpDir, 'telemetry.db');
process.env.CAMERA_BUFFER_DIR = path.join(tmpDir, 'camera_buffer');

const {
  STATION_REGISTRY,
  WAVE_LAG_P65_BASELINES,
  P65_BASELINES,
  WAVE_LAG_SPINES,
  LAG_TABLE,
  ARCHIVE_THREAT_BANDS,
  lookupArchiveThreatBand,
  sanitizeWaveLagSeries,
  detectCausalTurnaround,
  selectWaveLagRegime,
  evaluateLangportConvergence,
  evaluateSecondWaveReloading,
  evaluateTideLockCollision,
  evaluateReliefOnTheWay,
  evaluateWaveLag
} = await import('../src/js/hydro_engine.js');

const {
  validateWaveLagPayload,
  validateApiStatusPayload,
  validateApiTopologyPayload
} = await import('../src/js/contracts/index.js');

const { renderWaveTransitCardHtml } = await import('../src/js/app.js');
const { renderInspectorWaveTransitCard } = await import('../src/js/topology.js');
const { server, db, resetWaveLagCache } = await import('../server.js');

const STEP_15M = 15 * 60000;

function makeSeries(nowMs, valuesAsc, startOffsetHours = null) {
  const totalMs = (valuesAsc.length - 1) * STEP_15M;
  const startMs = startOffsetHours !== null
    ? nowMs - startOffsetHours * 3600000
    : nowMs - totalMs;
  return valuesAsc.map((v, idx) => ({
    dateTime: new Date(startMs + idx * STEP_15M).toISOString(),
    value: Number(v.toFixed(3))
  }));
}

function makeRamp(startVal, endVal, steps) {
  const out = [];
  for (let i = 0; i < steps; i++) {
    const t = steps <= 1 ? 1 : i / (steps - 1);
    out.push(startVal + (endVal - startVal) * t);
  }
  return out;
}

test('SSOT constants, validated spines, exclusions & 52125 UNSURVEYED_LAG', () => {
  assert.equal(P65_BASELINES, WAVE_LAG_P65_BASELINES);
  assert.deepEqual(
    Object.keys(WAVE_LAG_SPINES.pairs).sort(),
    ['52108->52109', '52116->52119', '52119->52120', '52119->52233', '52162->52118'].sort()
  );
  for (const excludedPair of ['52109->52111', '52111->52162', '52109->52111->52162', '52153->52233']) {
    assert.ok(WAVE_LAG_SPINES.excluded_pairs.includes(excludedPair));
    assert.equal(WAVE_LAG_SPINES.pairs[excludedPair], undefined);
  }
  for (const excludedStation of ['52111', '52124', '52158', '52234']) {
    assert.ok(WAVE_LAG_SPINES.excluded_stations.includes(excludedStation));
  }
  assert.equal(WAVE_LAG_SPINES.unsurveyed_stations['52125'].status, 'UNSURVEYED_LAG');
  assert.equal(WAVE_LAG_SPINES.unsurveyed_stations['52125'].archive_rows, 0);
  assert.equal(lookupArchiveThreatBand('52125->52233', 7.0), null);
  assert.equal(ARCHIVE_THREAT_BANDS['52125->52233'], undefined);

  assert.equal(LAG_TABLE['52119->52233'].wet.p25_h, 8.00);
  assert.equal(LAG_TABLE['52119->52233'].wet.p75_h, 13.00);
  assert.equal(LAG_TABLE['52119->52233'].wet.small_sample, true);
  assert.equal(LAG_TABLE['52119->52233'].wet.n, 5);
});

test('Anti-glitch pre-filter (52153 / 52120) drops spikes and suppresses 12h after sub-invert dropouts', () => {
  const nowMs = Date.parse('2026-11-19T18:00:00.000Z');
  // 52153 fallback ~ 6.60 mAOD, dropout floor < 6.13m (fallback - 0.50)
  // Build 48h series: steady 6.75m, isolated +1.10m single-slot spike at -24h,
  // then a sub-invert dropout to 5.80m at -3h followed by normal 6.85..7.10m readings.
  const vals = Array(193).fill(6.75);
  vals[96] = 7.90; // isolated >0.75m spike
  const dropoutIdx = 180; // -3h
  vals[dropoutIdx] = 5.80; // < 6.13m dropout
  for (let i = dropoutIdx + 1; i < vals.length; i++) {
    vals[i] = 6.90 + (i - dropoutIdx) * 0.02;
  }

  const raw = makeSeries(nowMs, vals);
  const res = sanitizeWaveLagSeries(raw, '52153', { nowMs, readingsAreMAOD: true });
  assert.ok(res.droppedSpikeCount >= 1, 'isolated >0.75m spike must be dropped');
  assert.ok(res.suppressedCount >= 12, 'readings within 12h of sub-invert dropout must be suppressed');
  assert.equal(res.hasRecentGlitch, true);
  assert.equal(res.cleanAsc.some(p => p.value > 7.80), false);
  // All points >= -3h (within 12h window) must be suppressed
  assert.equal(res.cleanAsc.some(p => p.ms >= nowMs - 3 * 3600000), false);
});

test('Causal turnaround hysteresis enforces >= 1.0h confirmation lag and per-gauge rules', () => {
  const nowMs = Date.parse('2026-11-19T18:00:00.000Z');
  // 52162 requires rise_24h >= 0.20m, drop >= 0.05m, consec >= 8 (2h)
  // Case A: only 5 falling slots (1.25h) -> NOT confirmed yet
  const unconfirmed = [
    ...Array(20).fill(7.60),
    ...makeRamp(7.60, 8.35, 16),
    8.33, 8.31, 8.29, 8.27, 8.25
  ];
  const sUnconf = sanitizeWaveLagSeries(makeSeries(nowMs, unconfirmed), '52162', { nowMs, readingsAreMAOD: true });
  assert.equal(detectCausalTurnaround(sUnconf.cleanAsc, '52162', { nowMs }), null);

  // Case B: 8 falling slots (2.0h) dropping 0.14m -> confirmed with peak_age_hours >= 1.0
  const confirmed = [
    ...Array(20).fill(7.60),
    ...makeRamp(7.60, 8.35, 16),
    8.33, 8.31, 8.29, 8.27, 8.25, 8.23, 8.21, 8.19
  ];
  const sConf = sanitizeWaveLagSeries(makeSeries(nowMs, confirmed), '52162', { nowMs, readingsAreMAOD: true });
  const t = detectCausalTurnaround(sConf.cleanAsc, '52162', { nowMs });
  assert.ok(t, '52162 turnaround must confirm after 8 falling slots');
  assert.ok(t.peak_age_hours >= 1.0);
  assert.equal(t.peak_mAOD, 8.35);

  // 52108 requires rise_24h >= 0.15m, drop >= 0.05m, consec >= 4
  const greenhamVals = [
    ...Array(16).fill(75.85),
    ...makeRamp(75.85, 76.55, 12),
    76.53, 76.51, 76.49, 76.47
  ];
  const s52108 = sanitizeWaveLagSeries(makeSeries(nowMs, greenhamVals), '52108', { nowMs, readingsAreMAOD: true });
  const t52108 = detectCausalTurnaround(s52108.cleanAsc, '52108', { nowMs });
  assert.ok(t52108);
  assert.ok(t52108.peak_age_hours >= 1.0);
});

test('Bathpool bore-filter gate suppresses 52118 < 6.10m ripples unless 52162 rose >= 0.20m', () => {
  const nowMs = Date.parse('2026-11-19T18:00:00.000Z');
  // 52162 only rises 0.08m (< 0.20m) and falls back; 52118 sits at 5.85m (< 6.10m)
  const flat52162 = [
    ...Array(16).fill(7.65),
    ...makeRamp(7.65, 7.73, 8),
    7.71, 7.69, 7.68, 7.67, 7.66, 7.65, 7.64, 7.63
  ];
  // Construct a synthetic rise >= 0.20? No, rise here is 0.08m so turnaround wouldn't confirm either;
  // check also when 52162 peaked at 7.80 from 7.62 (rise 0.18m < 0.20m) or forced bore gate check:
  // If 52162 had prior noise 7.55 -> 7.85? No, test exact rise_24h = 0.20m vs 0.19m & 52118 < 6.10m.
  const low52118 = Array(32).fill(5.85);
  const suppressedEval = evaluateWaveLag({
    [STATION_REGISTRY['52162'].measure_id]: makeSeries(nowMs, flat52162),
    [STATION_REGISTRY['52118'].measure_id]: makeSeries(nowMs, low52118)
  }, { nowMs, readingsAreMAOD: true });
  assert.equal(suppressedEval.spines['52162->52118'].in_transit, false);
  assert.equal(suppressedEval.spines['52162->52118'].bore_gate_suppressed, true);

  // Sub-typical-low 52162 peak (8.35m < 8.50m typical_low) is suppressed even when rise >= 0.20m
  const lowPeak52162 = [
    ...Array(16).fill(7.80),
    ...makeRamp(7.80, 8.35, 12),
    8.33, 8.31, 8.29, 8.27, 8.25, 8.23, 8.21, 8.19, 8.17, 8.15, 8.13, 8.11
  ];
  const lowPeakEval = evaluateWaveLag({
    [STATION_REGISTRY['52162'].measure_id]: makeSeries(nowMs, lowPeak52162),
    [STATION_REGISTRY['52118'].measure_id]: makeSeries(nowMs, low52118)
  }, { nowMs, readingsAreMAOD: true });
  assert.equal(lowPeakEval.spines['52162->52118'].bore_gate_suppressed, true);
  assert.equal(lowPeakEval.spines['52162->52118'].in_transit, false);

  // Now 52162 rises 0.80m (>= 0.20m) from 7.80 (>= P65 7.69m) to 8.60m (>= 8.50m typical_low) -> passes bore gate & selects high-baseflow window
  const surge52162 = [
    ...Array(16).fill(7.80),
    ...makeRamp(7.80, 8.60, 12),
    8.58, 8.56, 8.54, 8.52, 8.50, 8.48, 8.46, 8.44, 8.42, 8.40, 8.38, 8.36
  ];
  const passEval = evaluateWaveLag({
    [STATION_REGISTRY['52162'].measure_id]: makeSeries(nowMs, surge52162),
    [STATION_REGISTRY['52118'].measure_id]: makeSeries(nowMs, low52118)
  }, {
    nowMs,
    readingsAreMAOD: true,
    catchmentSaturation: { is_cold_start: false, api_30_mm: 18.0, regime: 'DRY' }
  });
  const sp = passEval.spines['52162->52118'];
  assert.equal(sp.bore_gate_suppressed, false);
  assert.equal(sp.in_transit, true);
  assert.equal(sp.regime_mode, 'WET');
  assert.equal(sp.regime_basis, 'P65_BASEFLOW');
  assert.equal(sp.ground_label, 'Baseflow: High (≥ P65)');
  assert.equal(sp.lag_window.p25_h, 8.38);
  assert.equal(sp.lag_window.p75_h, 18.38);
  assert.match(sp.lag_window.storage_widening_note, /7\.15–7\.45m/);
  assert.equal(sp.archive_context.primary_numerator, 5);
  assert.equal(sp.archive_context.primary_denominator, 19);
  const highBand = lookupArchiveThreatBand('52162->52118', 9.05);
  assert.equal(highBand.primary_numerator, 4);
  assert.equal(highBand.primary_denominator, 4);
  assert.equal(highBand.secondary_numerator, 2);
  const extremeBand = lookupArchiveThreatBand('52162->52118', 9.40);
  assert.equal(extremeBand.primary_numerator, 16);
  assert.equal(extremeBand.primary_denominator, 16);
});

test('Wet/Dry regime selector uses upstream P65 baseflow directly (ignoring API_30)', () => {
  // Even when API_30 is elevated (25.0mm), upstream below P65 (7.69m) stays DRY (low baseflow)
  const lowStageHighApi = selectWaveLagRegime({ is_cold_start: false, api_30_mm: 25.0, regime: 'MOIST' }, 7.0, '52162');
  assert.equal(lowStageHighApi.mode, 'DRY');
  assert.equal(lowStageHighApi.basis, 'P65_BASEFLOW');
  assert.equal(lowStageHighApi.ground_label, 'Baseflow: Low (< P65)');

  // Even when API_30 is low (15.0mm), upstream at/above P65 selects WET (high baseflow)
  const highStageLowApi = selectWaveLagRegime({ is_cold_start: false, api_30_mm: 15.0, regime: 'DRY' }, 7.69, '52162');
  assert.equal(highStageLowApi.mode, 'WET');
  assert.equal(highStageLowApi.basis, 'P65_BASEFLOW');
  assert.equal(highStageLowApi.ground_label, 'Baseflow: High (≥ P65)');

  // Cold-start API_30 still resolves directly via P65
  const coldDry = selectWaveLagRegime({ is_cold_start: true, api_30_mm: null }, 7.68, '52162');
  assert.equal(coldDry.mode, 'DRY');
  assert.equal(coldDry.basis, 'P65_BASEFLOW');

  // Missing upstream stage returns P65_UNAVAILABLE_DEFAULT
  const missingStage = selectWaveLagRegime({ is_cold_start: true, api_30_mm: null }, null, '52162');
  assert.equal(missingStage.mode, 'DRY');
  assert.equal(missingStage.basis, 'P65_UNAVAILABLE_DEFAULT');
  assert.equal(missingStage.ground_label, 'Baseflow: Unknown');
});

test('Low-baseflow small dry sample (n <= 4) falls back to combined archive window rather than narrow n=4 dry subset', () => {
  const nowMs = Date.parse('2026-11-19T18:00:00.000Z');
  const low52118 = Array(40).fill(6.25);
  // 52162 starts at 7.50 (< P65 7.69) and surges +0.85m to 8.35 -> passes bore gate under DRY (< P65) baseflow
  const lowBase52162 = [
    ...Array(16).fill(7.50),
    ...makeRamp(7.50, 8.35, 12),
    8.33, 8.31, 8.29, 8.27, 8.25, 8.23, 8.21, 8.19, 8.17, 8.15, 8.13, 8.11
  ];
  const lowEval = evaluateWaveLag({
    [STATION_REGISTRY['52162'].measure_id]: makeSeries(nowMs, lowBase52162),
    [STATION_REGISTRY['52118'].measure_id]: makeSeries(nowMs, low52118)
  }, { nowMs, readingsAreMAOD: true });
  const sp = lowEval.spines['52162->52118'];
  assert.equal(sp.regime_mode, 'DRY');
  assert.equal(sp.regime_basis, 'P65_BASEFLOW');
  assert.equal(sp.lag_window.dry_fallback_used, true);
  assert.equal(sp.lag_window.n, 19);
  assert.equal(sp.lag_window.p25_h, 7.38);
  assert.equal(sp.lag_window.p75_h, 18.38);
});

test('Per-spine UI pills render the card/node own P65 baseflow label rather than global 52119 regime', () => {
  const nowMs = Date.parse('2026-11-19T18:00:00.000Z');
  const surge52162 = [
    ...Array(16).fill(7.80),
    ...makeRamp(7.80, 8.35, 12),
    8.33, 8.31, 8.29, 8.27, 8.25, 8.23, 8.21, 8.19, 8.17, 8.15, 8.13, 8.11
  ];
  const waveLag = evaluateWaveLag({
    [STATION_REGISTRY['52162'].measure_id]: makeSeries(nowMs, surge52162),
    [STATION_REGISTRY['52118'].measure_id]: makeSeries(nowMs, Array(40).fill(6.25)),
    [STATION_REGISTRY['52119'].measure_id]: makeSeries(nowMs, Array(40).fill(9.80)) // Parrett < P65 (10.52) -> LOW
  }, { nowMs, readingsAreMAOD: true });

  assert.equal(waveLag.regime_selector.ground_label, 'Baseflow: Low (< P65)');
  assert.equal(waveLag.spines['52162->52118'].ground_label, 'Baseflow: High (≥ P65)');

  const hookbridgeHtml = renderWaveTransitCardHtml(waveLag, 'card-52118');
  assert.match(hookbridgeHtml, />Baseflow: High</);
  assert.match(hookbridgeHtml, /65th-percentile \(P65\)/);
  assert.doesNotMatch(hookbridgeHtml, />Baseflow: Low</);

  const hookbridgeInspector = renderInspectorWaveTransitCard('52118', waveLag);
  assert.match(hookbridgeInspector, />Baseflow: High</);
  assert.match(hookbridgeInspector, /65th-percentile \(P65\)/);
});

test('Langport Multi-Arm Convergence distinguishes 2-ARM vs 3-ARM and blocks glitched 52153', () => {
  const nowMs = Date.parse('2026-11-19T18:00:00.000Z');
  const s52119 = sanitizeWaveLagSeries(makeSeries(nowMs, [...Array(12).fill(10.60), ...makeRamp(10.60, 11.20, 14)]), '52119', { nowMs, readingsAreMAOD: true });
  const s52120 = sanitizeWaveLagSeries(makeSeries(nowMs, [...Array(12).fill(7.15), ...makeRamp(7.15, 7.65, 14)]), '52120', { nowMs, readingsAreMAOD: true });
  const flat52153 = sanitizeWaveLagSeries(makeSeries(nowMs, Array(26).fill(6.70)), '52153', { nowMs, readingsAreMAOD: true });

  const twoArm = evaluateLangportConvergence({ '52119': s52119, '52120': s52120, '52153': flat52153 }, nowMs);
  assert.equal(twoArm.active, true);
  assert.equal(twoArm.arm_count, 2);
  assert.equal(twoArm.code, '2-ARM_CONVERGENCE');
  assert.match(twoArm.label, /2-Arm Confluence Watch/);

  const rising52153 = sanitizeWaveLagSeries(makeSeries(nowMs, [...Array(12).fill(6.95), ...makeRamp(6.95, 7.40, 14)]), '52153', { nowMs, readingsAreMAOD: true });
  const threeArm = evaluateLangportConvergence({ '52119': s52119, '52120': s52120, '52153': rising52153 }, nowMs);
  assert.equal(threeArm.active, true);
  assert.equal(threeArm.arm_count, 3);
  assert.equal(threeArm.code, '3-ARM_CONVERGENCE');
  assert.equal(threeArm.high_stage, false);
  assert.match(threeArm.label, /3-Arm Confluence Watch/);

  // Inject dropout < 6.13m into 52153 within 12h -> anti-glitch strips 52153 back to 2-ARM
  const glitched52153Vals = [...Array(12).fill(6.95), 5.90, ...makeRamp(6.95, 7.40, 13)];
  const glitched52153 = sanitizeWaveLagSeries(makeSeries(nowMs, glitched52153Vals), '52153', { nowMs, readingsAreMAOD: true });
  const downgraded = evaluateLangportConvergence({ '52119': s52119, '52120': s52120, '52153': glitched52153 }, nowMs);
  assert.equal(downgraded.arm_count, 2);
  assert.equal(downgraded.code, '2-ARM_CONVERGENCE');
});

test('Second Wave reloading triggers within 72h post-turnaround while trunk remains elevated', () => {
  const nowMs = Date.parse('2026-11-19T18:00:00.000Z');
  // 52162 peaked 10h ago, dropped for 4h (16 slots), now rising >= 0.15m over 6h (>= P65 7.69 + 0.10 = 7.79)
  const wave52162 = [
    ...Array(20).fill(7.60),
    ...makeRamp(7.60, 8.30, 16),
    ...makeRamp(8.28, 7.80, 16),
    ...makeRamp(7.80, 8.15, 12)
  ];
  const s52162 = sanitizeWaveLagSeries(makeSeries(nowMs, wave52162), '52162', { nowMs, readingsAreMAOD: true });
  const s52118 = sanitizeWaveLagSeries(makeSeries(nowMs, Array(20).fill(6.85)), '52118', { nowMs, readingsAreMAOD: true });

  const reload = evaluateSecondWaveReloading({ '52162': s52162, '52118': s52118 }, nowMs);
  assert.equal(reload.active, true);
  assert.equal(reload.by_spine.tone, true);
  assert.equal(reload.by_gauge['52162'].reloading, true);
  assert.match(reload.label, /SECOND WAVE RELOADING/);
});

test('#25 Dunball Tide-Lock Collision detects COLLISION, OPEN_EBB, and +2.5h storm tail overlap', () => {
  const nowMs = Date.parse('2026-11-19T12:00:00.000Z');
  const transit = [{
    pair_id: '52119->52233',
    upstream_id: '52119',
    downstream_id: '52233',
    arrival_window_start_at: '2026-11-19T16:00:00.000Z',
    arrival_window_end_at: '2026-11-19T20:00:00.000Z'
  }];

  const collisionTidal = {
    dunball_tide_lock: {
      budget: {
        tides: [{
          tide_index: 0,
          start_at: '2026-11-19T17:00:00.000Z',
          end_at: '2026-11-19T19:00:00.000Z',
          uncertainty_min: 30
        }],
        storm_tail: { widened: false, extra_uncertainty_h: 0, reason: null }
      }
    }
  };
  const col = evaluateTideLockCollision(transit, collisionTidal, nowMs);
  assert.equal(col.status, 'COLLISION');
  assert.match(col.label, /Crest × Tide-Lock Overlap/);

  // Upper-catchment pairs (e.g. 52116->52119) are excluded from Dunball tide-lock collision checks
  const upperCol = evaluateTideLockCollision([{
    ...transit[0],
    pair_id: '52116->52119',
    upstream_id: '52116',
    downstream_id: '52119'
  }], collisionTidal, nowMs);
  assert.equal(upperCol.status, 'NONE');

  // Low-band upstream wave (<50% primary_pct) without storm-tail or weather-added lock must NOT emit COLLISION
  const lowBandCol = evaluateTideLockCollision([{
    ...transit[0],
    archive_context: { primary_pct: 26 }
  }], collisionTidal, nowMs);
  assert.equal(lowBandCol.status, 'NONE');

  const openEbbTidal = {
    dunball_tide_lock: {
      budget: {
        tides: [{
          tide_index: 0,
          start_at: '2026-11-19T11:00:00.000Z',
          end_at: '2026-11-19T13:00:00.000Z',
          uncertainty_min: 15
        }],
        storm_tail: { widened: false, extra_uncertainty_h: 0, reason: null }
      }
    }
  };
  const ebb = evaluateTideLockCollision(transit, openEbbTidal, nowMs);
  assert.equal(ebb.status, 'OPEN_EBB');
  assert.match(ebb.label, /ARRIVAL ON OPEN EBB/);

  // Storm tail +2.5h extends 13:15 end -> 15:45 (still clear) vs 13:45 end -> 16:15 (collides with 16:00!)
  const stormTailTidal = {
    dunball_tide_lock: {
      budget: {
        tides: [{
          tide_index: 0,
          start_at: '2026-11-19T11:30:00.000Z',
          end_at: '2026-11-19T13:30:00.000Z',
          uncertainty_min: 15
        }],
        storm_tail: { widened: true, extra_uncertainty_h: 2.5, reason: 'Storm tail surge' }
      }
    }
  };
  const stormCol = evaluateTideLockCollision(transit, stormTailTidal, nowMs);
  assert.equal(stormCol.status, 'COLLISION');
  assert.equal(stormCol.storm_tail_widened, true);
  assert.equal(stormCol.collisions[0].storm_tail_only_overlap, true);

  // Verify tide-lock collision aligns with unclipped next_lock and drops stale post-peak ebb tails
  const alignedTidal = {
    dunball_tide_lock: {
      status: 'DISCHARGING',
      next_lock: {
        start_at: '2026-11-19T16:45:00.000Z',
        end_at: '2026-11-19T19:00:00.000Z',
        duration_min: 135,
        end_uncertainty_min: 30,
        in_progress: false
      },
      budget: {
        tides: [
          {
            tide_index: 0,
            start_at: '2026-11-19T12:00:00.000Z', // already-reopened ebb tail before next_lock
            end_at: '2026-11-19T13:15:00.000Z',
            uncertainty_min: 30
          },
          {
            tide_index: 1,
            start_at: '2026-11-19T17:10:00.000Z', // clipped start
            end_at: '2026-11-19T19:00:00.000Z',
            uncertainty_min: 30
          }
        ],
        storm_tail: { widened: false, extra_uncertainty_h: 0, reason: null }
      }
    }
  };
  const alignedCol = evaluateTideLockCollision(transit, alignedTidal, nowMs);
  assert.equal(alignedCol.status, 'COLLISION');
  assert.equal(alignedCol.collisions[0].tide_start_at, '2026-11-19T16:45:00.000Z', 'Collision start must match unclipped next_lock.start_at');
  assert.doesNotMatch(alignedCol.detail, /52119->52233/, 'Collision detail must use plain reach names, not raw ID arrows');
});

test('Wave alerts use plain-English reach names, station-scoped Sowy archive copy, expired-window handling & single disclaimer', () => {
  const monksBand = lookupArchiveThreatBand('52119->52120/52233', 10.69, '52233');
  const huishBand = lookupArchiveThreatBand('52119->52120/52233', 10.69, '52120');
  assert.match(monksBand.summary_text, /Monk's Leaze reaching 7\.90m in 0 of 8 surges/);
  assert.match(huishBand.summary_text, /Huish Episcopi reaching 8\.20m in 4 of 17 surges/);
  assert.doesNotMatch(monksBand.summary_text, /52119|52120|52233|>=/);

  const mockWaveLag = {
    regime_selector: { ground_label: 'Baseflow: Low (< P65)' },
    spines: {
      '52119->52120': {
        pair_id: '52119->52120',
        upstream_id: '52119',
        upstream_name: 'Gaw Bridge',
        downstream_id: '52120',
        downstream_name: 'Huish Episcopi PS (River Yeo)',
        ground_label: 'Baseflow: Low (< P65)',
        in_transit: true,
        crest_detected: true,
        eta_hours_low: 0,
        eta_hours_high: 0,
        arrival_window_start_at: '2026-12-17T18:22:00.000Z',
        arrival_window_end_at: '2026-12-17T22:22:00.000Z',
        summary_text: 'Gaw Bridge peaked 9.5h ago at 10.69 mAOD and is falling (-0.8 cm/h). Typical travel time to Huish Episcopi PS: 6.4–10.4h.',
        archive_context: huishBand,
        lag_window: { storage_widening_note: null }
      },
      '52119->52233': {
        pair_id: '52119->52233',
        upstream_id: '52119',
        upstream_name: 'Gaw Bridge',
        downstream_id: '52233',
        downstream_name: "Monk's Leaze Clyse",
        ground_label: 'Baseflow: Low (< P65)',
        in_transit: true,
        crest_detected: true,
        eta_hours_low: 0,
        eta_hours_high: 2.3,
        arrival_window_start_at: '2026-12-17T20:00:00.000Z',
        arrival_window_end_at: '2026-12-18T01:00:00.000Z',
        summary_text: "Gaw Bridge peaked 9.5h ago at 10.69 mAOD and is falling (-0.8 cm/h). Typical travel time to Monk's Leaze Clyse: 8.0–13.0h (based on 5 past surges).",
        archive_context: monksBand,
        lag_window: { storage_widening_note: null }
      }
    },
    tide_lock_collision: {
      status: 'COLLISION',
      label: '🕒 SURGE × TIDE-LOCK COLLISION',
      detail: "Incoming Gaw Bridge → Monk's Leaze Clyse crest window overlaps Dunball high-tide closure. Outflow pauses while the estuary doors are closed.",
      collisions: [{
        pair_id: '52119->52233',
        upstream_id: '52119',
        tide_start_at: '2026-12-17T22:15:00.000Z',
        tide_end_at: '2026-12-18T02:18:00.000Z'
      }],
      storm_tail_widened: false,
      storm_tail_extra_h: 0
    }
  };

  const langportHtml = renderWaveTransitCardHtml(mockWaveLag, 'card-52120');
  assert.match(langportHtml, /Typical arrival window recently passed \(18:22–22:22 UK\)/);
  assert.doesNotMatch(langportHtml, /~0\.0–0\.0h/);
  assert.doesNotMatch(langportHtml, /52119->52120|52119-&gt;52120/);
  assert.equal((langportHtml.match(/not a flood forecast/g) || []).length, 1, 'Disclaimer should appear once per strip');

  const langportInsp = renderInspectorWaveTransitCard('52120', mockWaveLag);
  assert.match(langportInsp, /Typical arrival window recently passed \(18:22–22:22 UK\)/);
  assert.doesNotMatch(langportInsp, /~0\.0–0\.0h/);

  const sowyHtml = renderWaveTransitCardHtml(mockWaveLag, 'card-52233');
  assert.match(sowyHtml, /Arriving now — up to ~2\.3h left \(20:00–01:00 UK\)/);
  assert.match(sowyHtml, /Monk&#39;s Leaze reaching 7\.90m in 0 of 8 surges/);
  assert.equal((sowyHtml.match(/not a flood forecast/g) || []).length, 1);

  const dunballHtml = renderWaveTransitCardHtml(mockWaveLag, 'card-52163');
  assert.match(dunballHtml, /Outfall Surge Watch/);
  assert.equal((dunballHtml.match(/Surge × Tide-Lock Collision/gi) || []).length, 1, 'Dunball collision label must not duplicate across title and badge');

  // Verify Topology Inspector parity for Dunball (collision, open-ebb, idle) and outgoing feeder disclaimer
  const dunballInsp = renderInspectorWaveTransitCard('52163', mockWaveLag);
  assert.match(dunballInsp, /Outfall Surge Watch/);
  assert.match(dunballInsp, /class="wave-transit-disclaimer"/);
  assert.match(dunballInsp, /not a flood forecast/);

  const dunballIdleDash = renderWaveTransitCardHtml({ ...mockWaveLag, tide_lock_collision: { status: 'NONE' } }, 'card-52163');
  const dunballIdleInsp = renderInspectorWaveTransitCard('52163', { ...mockWaveLag, tide_lock_collision: { status: 'NONE' } });
  assert.match(dunballIdleDash, /Outfall Surge Watch/);
  assert.match(dunballIdleInsp, /Outfall Surge Watch/);

  const outgoingWaveLag = {
    ...mockWaveLag,
    spines: {
      ...mockWaveLag.spines,
      '52162->52118': {
        pair_id: '52162->52118',
        upstream_id: '52162',
        downstream_id: '52118',
        downstream_name: 'Hookbridge Spillway',
        ground_label: 'Baseflow: High (≥ P65)',
        in_transit: true,
        crest_detected: true,
        summary_text: 'Bathpool peaked 2.0h ago at 8.80 mAOD.',
        archive_context: lookupArchiveThreatBand('52162->52118', 8.80)
      }
    }
  };
  const outgoingInsp = renderInspectorWaveTransitCard('52162', outgoingWaveLag);
  assert.match(outgoingInsp, /class="wave-transit-disclaimer"/);
  assert.match(outgoingInsp, /not a flood forecast/);
});

test('Relief on the Way hysteresis supports Tone-only, Parrett-only, pause hold, and reload exit', () => {
  const nowMs = Date.parse('2026-11-19T18:00:00.000Z');
  const fallingTone = (base, peak) => [
    ...Array(8).fill(base),
    ...makeRamp(base, peak, 10),
    ...makeRamp(peak - 0.03, peak - 0.35, 10) // 10 falling slots >= 8, drop >= 0.04m
  ];
  const s52108 = sanitizeWaveLagSeries(makeSeries(nowMs, fallingTone(75.95, 76.60)), '52108', { nowMs, readingsAreMAOD: true });
  const s52109 = sanitizeWaveLagSeries(makeSeries(nowMs, fallingTone(16.90, 17.60)), '52109', { nowMs, readingsAreMAOD: true });
  const s52162 = sanitizeWaveLagSeries(makeSeries(nowMs, fallingTone(7.65, 8.40)), '52162', { nowMs, readingsAreMAOD: true });
  // Downstream 52118 elevated at 6.80m and plateaued/falling (6h rate <= 0)
  const s52118 = sanitizeWaveLagSeries(makeSeries(nowMs, [...Array(12).fill(6.85), ...makeRamp(6.85, 6.75, 25)]), '52118', { nowMs, readingsAreMAOD: true });

  const reliefTone = evaluateReliefOnTheWay({
    '52108': s52108,
    '52109': s52109,
    '52162': s52162,
    '52118': s52118
  }, { nowMs });
  assert.equal(reliefTone.active, true);
  assert.equal(reliefTone.scope, 'TONE_ONLY');
  assert.equal(reliefTone.by_spine.tone.active, true);
  assert.equal(reliefTone.by_spine.parrett.active, false);

  // If 52162 starts reloading (+0.15m over 6h, >= 4 rising slots), relief MUST exit immediately
  const reload52162 = [
    ...Array(20).fill(7.65),
    ...makeRamp(7.65, 8.40, 12),
    ...makeRamp(8.38, 7.85, 16),
    ...makeRamp(7.85, 8.15, 8)
  ];
  const sReload52162 = sanitizeWaveLagSeries(makeSeries(nowMs, reload52162), '52162', { nowMs, readingsAreMAOD: true });
  const exited = evaluateReliefOnTheWay({
    '52108': s52108,
    '52109': s52109,
    '52162': sReload52162,
    '52118': s52118
  }, { nowMs, previousReliefState: reliefTone });
  assert.equal(exited.by_spine.tone.active, false);
});

test('Dashboard and Inspector UI renderers obey Ground copy, no Sponge, no mini-chart, and 52125 disclosure', () => {
  const nowMs = Date.parse('2026-11-19T18:00:00.000Z');
  const surge52162 = [
    ...Array(16).fill(7.60),
    ...makeRamp(7.60, 8.60, 12),
    8.58, 8.56, 8.54, 8.52, 8.50, 8.48, 8.46, 8.44, 8.42, 8.40
  ];
  const waveLag = evaluateWaveLag({
    [STATION_REGISTRY['52162'].measure_id]: makeSeries(nowMs, surge52162),
    [STATION_REGISTRY['52118'].measure_id]: makeSeries(nowMs, Array(28).fill(6.90)),
    [STATION_REGISTRY['52119'].measure_id]: makeSeries(nowMs, [...Array(12).fill(10.60), ...makeRamp(10.60, 11.20, 14)]),
    [STATION_REGISTRY['52120'].measure_id]: makeSeries(nowMs, [...Array(12).fill(7.15), ...makeRamp(7.15, 7.65, 14)]),
    [STATION_REGISTRY['52153'].measure_id]: makeSeries(nowMs, [...Array(12).fill(6.95), ...makeRamp(6.95, 7.40, 14)])
  }, {
    nowMs,
    readingsAreMAOD: true,
    catchmentSaturation: { is_cold_start: false, api_30_mm: 30.0, regime: 'SATURATED' },
    tidalIntelligence: {
      dunball_tide_lock: {
        budget: {
          tides: [{
            tide_index: 0,
            start_at: new Date(nowMs + 8 * 3600000).toISOString(),
            end_at: new Date(nowMs + 12 * 3600000).toISOString(),
            uncertainty_min: 30
          }],
          storm_tail: { widened: true, extra_uncertainty_h: 2.5, reason: 'Surge' }
        }
      }
    }
  });

  const valid = validateWaveLagPayload(waveLag);
  assert.equal(valid.valid, true, valid.errors.join('; '));

  for (const cid of ['card-52118', 'card-52158', 'card-52233', 'card-52163', 'card-52120']) {
    const html = renderWaveTransitCardHtml(waveLag, cid);
    assert.match(html, /class="wave-transit-strip/);
    assert.match(html, /Baseflow:/);
    assert.doesNotMatch(html, /sponge/i);
    assert.doesNotMatch(html, /TOPOLOGY INSPECTOR|375PX MOBILE|Excludes:/);
    assert.doesNotMatch(html, /cumec|m³\/s/i);
  }
  assert.match(renderWaveTransitCardHtml(waveLag, 'card-52118'), /not a flood forecast/);
  const card52120Html = renderWaveTransitCardHtml(waveLag, 'card-52120');
  assert.match(card52120Html, /3-Arm (Confluence|Convergence) Watch/);
  assert.doesNotMatch(card52120Html, /wave-transit-badge--rose/, 'Advisory convergence must never use Zone-3 rose-red badge');
  const card52233Html = renderWaveTransitCardHtml(waveLag, 'card-52233');
  assert.doesNotMatch(card52233Html, /Tide-Lock Overlap/, 'Sowy/Parrett card must not display Tone-only tide-lock overlap badge');

  const card52118Insp = renderInspectorWaveTransitCard('52118', waveLag);
  assert.match(card52118Insp, /id="node-wave-transit-card"/);
  assert.match(card52118Insp, /class="wave-transit-jump-btn"/);
  assert.match(card52118Insp, /not a flood forecast/);
  assert.doesNotMatch(card52118Insp, /<svg|<canvas/i, 'Inspector wave card must NOT contain mini-charts/sparklines');
  assert.doesNotMatch(card52118Insp, /sponge/i);

  const card52233Steady = renderInspectorWaveTransitCard('52233', waveLag);
  assert.doesNotMatch(card52233Steady, /52119->52233|52119-&gt;52233/);
  assert.doesNotMatch(card52233Steady, /Tide-Lock (Overlap|Collision)/, 'Inspector 52233 must not show Tone-only overlap badge');
  assert.doesNotMatch(renderInspectorWaveTransitCard('52120', waveLag), /wave-transit-badge--rose/, 'Inspector 52120 must not emit Zone-3 rose badge');
  assert.doesNotMatch(renderInspectorWaveTransitCard('52153', waveLag), /wave-transit-badge--rose/, 'Inspector 52153 must not emit Zone-3 rose badge');

  const card52125Insp = renderInspectorWaveTransitCard('52125', waveLag);
  assert.match(card52125Insp, /UNSURVEYED_LAG/);
  assert.match(card52125Insp, /n=0/);
});

test('Stale upstream (>6h) pauses live transit countdown and Parrett relief falls back to 52120 when 52233 is offline', () => {
  const nowMs = Date.parse('2026-11-19T18:00:00.000Z');
  const staleRefMs = nowMs - 8 * 3600000;
  const surge52162 = [
    ...Array(16).fill(7.60),
    ...makeRamp(7.60, 8.60, 12),
    8.58, 8.56, 8.54, 8.52, 8.50, 8.48, 8.46, 8.44, 8.42, 8.40
  ];
  const staleSeries = makeSeries(staleRefMs, surge52162);
  const sStale = sanitizeWaveLagSeries(staleSeries, '52162', { nowMs, readingsAreMAOD: true });
  const tStale = detectCausalTurnaround(sStale.cleanAsc, '52162', { nowMs });
  assert.ok(tStale);
  assert.equal(tStale.stale, true);
  assert.ok(tStale.peak_age_hours >= 10.0, 'peak_age_hours should reflect nowMs when stale instead of freezing');

  const staleEval = evaluateWaveLag({
    [STATION_REGISTRY['52162'].measure_id]: staleSeries,
    [STATION_REGISTRY['52118'].measure_id]: makeSeries(nowMs, Array(28).fill(6.90))
  }, { nowMs, readingsAreMAOD: true });
  const spStale = staleEval.spines['52162->52118'];
  assert.equal(spStale.upstream_stale, true);
  assert.equal(spStale.in_transit, false);
  assert.equal(spStale.crest_detected, false);
  assert.match(spStale.summary_text, /stale/i);

  // Parrett relief with 52233 offline/stale, 52116 + 52119 cleanly receding, and 52120 elevated (>= 7.60m) & non-rising
  const fallingParrett = (base, peak) => [
    ...Array(8).fill(base),
    ...makeRamp(base, peak, 10),
    ...makeRamp(peak - 0.03, peak - 0.35, 10)
  ];
  const s52116 = sanitizeWaveLagSeries(makeSeries(nowMs, fallingParrett(20.80, 22.30)), '52116', { nowMs, readingsAreMAOD: true });
  const s52119 = sanitizeWaveLagSeries(makeSeries(nowMs, fallingParrett(10.50, 12.10)), '52119', { nowMs, readingsAreMAOD: true });
  const s52120 = sanitizeWaveLagSeries(makeSeries(nowMs, [...Array(12).fill(7.72), ...makeRamp(7.72, 7.62, 25)]), '52120', { nowMs, readingsAreMAOD: true });
  const s52233Stale = sanitizeWaveLagSeries(makeSeries(nowMs - 10 * 3600000, Array(16).fill(7.35)), '52233', { nowMs, readingsAreMAOD: true });

  const reliefFallback = evaluateReliefOnTheWay({
    '52116': s52116,
    '52119': s52119,
    '52120': s52120,
    '52233': s52233Stale
  }, { nowMs });
  assert.equal(reliefFallback.active, true);
  assert.equal(reliefFallback.scope, 'PARRETT_ONLY');
  assert.equal(reliefFallback.by_spine.parrett.active, true);
});

test('Hermetic /api/status & /api/topology parity for wave_lag ([RULE-PAR-01])', async () => {
  const nowMs = Date.now();
  const insertHist = db.prepare(
    'INSERT OR REPLACE INTO historical_telemetry (measure_id, date_time, value) VALUES (?, ?, ?)'
  );
  const insertLive = db.prepare(
    'INSERT OR REPLACE INTO telemetry (measure_id, readings_json, updated_at) VALUES (?, ?, ?)'
  );

  // Seed 52162->52118 surge (mAOD) and 52119 (mASD) -> 52120 (mASD) into isolated DB
  const surge52162 = [
    ...Array(16).fill(7.60),
    ...makeRamp(7.60, 8.60, 12),
    8.58, 8.56, 8.54, 8.52, 8.50, 8.48, 8.46, 8.44, 8.42, 8.40
  ];
  const m52162 = STATION_REGISTRY['52162'].measure_id;
  const s52162 = makeSeries(nowMs, surge52162);
  const m52118 = STATION_REGISTRY['52118'].measure_id;
  const s52118 = makeSeries(nowMs, Array(28).fill(6.90));

  const tx = db.transaction(() => {
    for (const pt of s52162) insertHist.run(m52162, pt.dateTime, pt.value);
    for (const pt of s52118) insertHist.run(m52118, pt.dateTime, pt.value);
    insertLive.run(m52162, JSON.stringify([...s52162].reverse()), new Date(nowMs).toISOString());
    insertLive.run(m52118, JSON.stringify([...s52118].reverse()), new Date(nowMs).toISOString());
  });
  tx();
  resetWaveLagCache();

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    const base = `http://127.0.0.1:${addr.port}`;
    const [statusPayload, topologyPayload] = await Promise.all([
      fetch(`${base}/api/status`).then(r => r.json()),
      fetch(`${base}/api/topology`).then(r => r.json())
    ]);

    const stVal = validateApiStatusPayload(statusPayload);
    assert.equal(stVal.valid, true, stVal.errors.join('; '));
    const tpVal = validateApiTopologyPayload(topologyPayload);
    assert.equal(tpVal.valid, true, tpVal.errors.join('; '));

    assert.ok(statusPayload.wave_lag, '/api/status must return wave_lag');
    assert.ok(topologyPayload.wave_lag, '/api/topology must return wave_lag');
    assert.deepEqual(topologyPayload.wave_lag.spines, statusPayload.wave_lag.spines);
    assert.deepEqual(topologyPayload.wave_lag.langport_convergence, statusPayload.wave_lag.langport_convergence);
    assert.deepEqual(topologyPayload.wave_lag.second_wave, statusPayload.wave_lag.second_wave);
    assert.deepEqual(topologyPayload.wave_lag.tide_lock_collision, statusPayload.wave_lag.tide_lock_collision);
    assert.deepEqual(topologyPayload.wave_lag.relief_on_the_way, statusPayload.wave_lag.relief_on_the_way);
    assert.equal(statusPayload.wave_lag.spines['52162->52118'].in_transit, true);
    assert.equal(statusPayload.wave_lag.unsurveyed_stations['52125'].status, 'UNSURVEYED_LAG');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test.after(() => {
  try { db.close(); } catch { /* already closed */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
