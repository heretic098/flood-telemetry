import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Hermetic pure unit suite ([RULE-TEST-02]): reads static data/tidal_constants.json, zero DB, zero network.
const CONSTANTS = JSON.parse(
  fs.readFileSync(path.resolve(process.cwd(), 'data/tidal_constants.json'), 'utf8')
);

const {
  createPol45Predictor,
  buildCoastalNowcast,
  buildDunballTideLock,
  buildKsdRatchet,
  evaluateCompoundSetup,
  buildTidalIntelligence
} = await import('../src/js/tidal_intelligence.js');

const {
  validateTidalIntelligence
} = await import('../src/js/contracts/api_tidal_intelligence_schema.js');

const {
  STATION_REGISTRY,
  ASSET_DEFINITIONS,
  COMPOUND_WATCH_CONSTANTS
} = await import('../src/js/hydro_engine.js');

const STEP_15M_MS = 15 * 60000;
const HOUR_MS = 3600000;

function makeIso(ms) {
  return new Date(ms).toISOString().replace('.000Z', 'Z');
}

function makeAstroSeries(predictFn, startMs, endMs, { offsetFn = () => 0, stepMs = STEP_15M_MS } = {}) {
  const out = [];
  for (let t = startMs; t <= endMs; t += stepMs) {
    out.push({
      dateTime: makeIso(t),
      value: Number((predictFn(t) + offsetFn(t)).toFixed(4))
    });
  }
  return out;
}

function findNextAstroHwMs(predictFn, afterMs, minZ0 = 0.25) {
  const step5m = 5 * 60000;
  for (let t = afterMs + step5m; t <= afterMs + 16 * HOUR_MS; t += step5m) {
    const y0 = predictFn(t - step5m);
    const y1 = predictFn(t);
    const y2 = predictFn(t + step5m);
    if (y1 > minZ0 && y1 >= y0 && y1 >= y2) {
      const denom = y0 - 2 * y1 + y2;
      if (denom < -1e-9) {
        const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom));
        return Math.round((t + delta * step5m) / STEP_15M_MS) * STEP_15M_MS;
      }
      return Math.round(t / STEP_15M_MS) * STEP_15M_MS;
    }
  }
  throw new Error('Failed to locate astronomical high water');
}

function makeFlatSeries(val, startMs, endMs, stepMs = STEP_15M_MS) {
  const out = [];
  for (let t = startMs; t <= endMs; t += stepMs) {
    out.push({ dateTime: makeIso(t), value: val });
  }
  return out;
}

function validateEnvelope(block, label) {
  const res = validateTidalIntelligence(block);
  assert.deepEqual(res.errors, [], `${label} failed validateTidalIntelligence: ${res.errors.join('; ')}`);
}

// ---------------------------------------------------------------------------
// 1. POL-45 Harmonic Predictor Parity
// ---------------------------------------------------------------------------

test('POL-45 harmonic predictor matches data/tidal_constants.json across seasons', () => {
  const hink = createPol45Predictor(CONSTANTS, 'hink_pol45');
  const ilfa = createPol45Predictor(CONSTANTS, 'ilfa_pol45');
  assert.ok(hink && ilfa);
  assert.equal(hink.constituents.length, 45);
  assert.equal(ilfa.constituents.length, 45);
  assert.equal(hink.z0, CONSTANTS.hink_pol45.z0);
  assert.equal(ilfa.z0, CONSTANTS.ilfa_pol45.z0);

  // Check spring/neap physical bounds in Bristol Channel over winter & summer months
  for (const startIso of ['2026-01-15T00:00:00Z', '2026-07-15T00:00:00Z']) {
    const startMs = Date.parse(startIso);
    let hMin = Infinity;
    let hMax = -Infinity;
    let iMin = Infinity;
    let iMax = -Infinity;
    for (let h = 0; h < 24 * 15; h += 0.25) {
      const t = startMs + h * HOUR_MS;
      const hv = hink.predict(t);
      const iv = ilfa.predict(t);
      if (hv < hMin) hMin = hv;
      if (hv > hMax) hMax = hv;
      if (iv < iMin) iMin = iv;
      if (iv > iMax) iMax = iv;
    }
    assert.ok(hMin >= -7.0 && hMin <= -2.0, `hMin=${hMin}`);
    assert.ok(hMax >= 3.0 && hMax <= 7.0, `hMax=${hMax}`);
    assert.ok(iMin >= -5.5 && iMin <= -1.5, `iMin=${iMin}`);
    assert.ok(iMax >= 2.0 && iMax <= 5.8, `iMax=${iMax}`);
  }

  // Missing constants gracefully return null
  assert.equal(createPol45Predictor(null, 'hink_pol45'), null);
  assert.equal(createPol45Predictor({}, 'ilfa_pol45'), null);
});

// ---------------------------------------------------------------------------
// 2. Coastal Nowcast (#78)
// ---------------------------------------------------------------------------

test('Coastal nowcast: PEAK_DETECTED with 52163/52124, Gaw Bridge 52119 fluvial adjustment, P95_EXTREME_SURGE & Strip T2 elevated gate', () => {
  const hinkPred = createPol45Predictor(CONSTANTS, 'hink_pol45');
  const ilfaPred = createPol45Predictor(CONSTANTS, 'ilfa_pol45');

  // Spring high water around 2026-03-20 (equinoctial spring) + +0.65m storm surge -> P95_EXTREME_SURGE + elevated >= 6.30m
  const hwMs = findNextAstroHwMs((t) => ilfaPred.predict(t), Date.parse('2026-03-20T04:00:00Z'), CONSTANTS.ilfa_pol45.z0);
  const nowMs = hwMs + 45 * 60000; // 45m after peak (3 readings after peak -> confirmed falling, within 90m expiry)

  const surge = 0.65;
  const ilfaSeries = makeAstroSeries((t) => ilfaPred.predict(t), hwMs - 6 * HOUR_MS, nowMs, { offsetFn: () => surge });
  const hinkSeries = makeAstroSeries((t) => hinkPred.predict(t), hwMs - 6 * HOUR_MS, nowMs, { offsetFn: () => surge });

  // Gaw Bridge (52119) raw EA mASD readings (2.50 mASD + 10.00 datum = 12.50 mAOD)
  const gawSeries = makeFlatSeries(2.50, hwMs - 6 * HOUR_MS, nowMs);

  const block = buildTidalIntelligence({
    nowMs,
    constants: CONSTANTS,
    series: {
      '52106': hinkSeries,
      E72439: ilfaSeries,
      '52119-level-stage-i-15_min-mASD': gawSeries,
      '52118': makeFlatSeries(6.5, nowMs - 6 * HOUR_MS, nowMs) // Present in series, MUST NOT leak into coastal_nowcast
    }
  });
  validateEnvelope(block, 'coastal_nowcast PEAK_DETECTED extreme surge');

  const nc = block.coastal_nowcast;
  assert.equal(nc.phase, 'PEAK_DETECTED');
  assert.equal(nc.reference.mode, 'PRIMARY');
  assert.equal(nc.reference.active_station_id, '52106');
  assert.equal(nc.targets.length, 2);
  assert.equal(nc.targets[0].station_id, '52163');
  assert.equal(nc.targets[0].lead_min, 52);
  assert.equal(nc.targets[0].band_basis, 'P95_EXTREME_SURGE');
  assert.equal(nc.targets[1].station_id, '52124');
  assert.equal(nc.targets[1].lead_min, 60);
  assert.equal(nc.elevated, true);
  assert.equal(nc.elevated_threshold.station_id, '52163');
  assert.equal(nc.elevated_threshold.threshold_value, CONSTANTS.nowcast.elevated.stage_m);
  assert.ok(nc.elevated_threshold.observed_value >= 6.3);
  assert.equal(JSON.stringify(nc).includes('52118'), false, 'Hookbridge 52118 must never appear in coastal_nowcast');

  // Verify Gaw Bridge fluvial adjustment altered 52124 prediction vs sea-only
  const blockNoGaw = buildCoastalNowcast({
    nowMs,
    constants: CONSTANTS,
    series: { '52106': hinkSeries, E72439: ilfaSeries }
  });
  assert.notEqual(
    nc.targets[1].est_peak_mAOD,
    blockNoGaw.targets[1].est_peak_mAOD,
    'Gaw Bridge 52119 fluvial stage must influence 52124 estimate'
  );

  // Verify gaw_fluvial.extra_m triggers on 52124 when dun_brg_gaw is absent and Gaw >= 12.0m
  const constantsSeaOnly = structuredClone(CONSTANTS);
  delete constantsSeaOnly.nowcast.dun_brg_gaw;
  const blockSeaFallbackGaw = buildCoastalNowcast({
    nowMs,
    constants: constantsSeaOnly,
    series: { '52106': hinkSeries, E72439: ilfaSeries, '52119': makeFlatSeries(12.6, hwMs - 6 * HOUR_MS, nowMs) }
  });
  assert.equal(
    blockSeaFallbackGaw.targets[1].band_half_width_m,
    Number((CONSTANTS.nowcast.targets['52124'].band_half_width_m.P95_EXTREME_SURGE + CONSTANTS.nowcast.targets['52124'].gaw_fluvial.extra_m).toFixed(3))
  );
});

test('Coastal nowcast: AWAITING_PEAK, IDLE, UNAVAILABLE, FAILOVER, missing constants, and outlier rejection', () => {
  const hinkPred = createPol45Predictor(CONSTANTS, 'hink_pol45');
  const ilfaPred = createPol45Predictor(CONSTANTS, 'ilfa_pol45');

  const hwMs = findNextAstroHwMs((t) => ilfaPred.predict(t), Date.parse('2026-07-10T02:00:00Z'), CONSTANTS.ilfa_pol45.z0);

  // 1. AWAITING_PEAK: 90m before astro HW (no recent peak in last 90m)
  const awaitMs = hwMs - 90 * 60000;
  const ilfaAwait = makeAstroSeries((t) => ilfaPred.predict(t), awaitMs - 6 * HOUR_MS, awaitMs);
  const hinkAwait = makeAstroSeries((t) => hinkPred.predict(t), awaitMs - 6 * HOUR_MS, awaitMs);
  const bAwait = buildTidalIntelligence({
    nowMs: awaitMs,
    constants: CONSTANTS,
    series: { '52106': hinkAwait, E72439: ilfaAwait }
  });
  validateEnvelope(bAwait, 'AWAITING_PEAK');
  assert.equal(bAwait.coastal_nowcast.phase, 'AWAITING_PEAK');
  assert.equal(bAwait.coastal_nowcast.elevated, false);
  assert.deepEqual(bAwait.coastal_nowcast.targets, []);

  // 2. IDLE: near low water (~5.5h before astro HW, outside [now-30m, now+180m])
  const idleMs = hwMs - 5 * HOUR_MS - 30 * 60000;
  const ilfaIdle = makeAstroSeries((t) => ilfaPred.predict(t), idleMs - 6 * HOUR_MS, idleMs);
  const hinkIdle = makeAstroSeries((t) => hinkPred.predict(t), idleMs - 6 * HOUR_MS, idleMs);
  const bIdle = buildTidalIntelligence({
    nowMs: idleMs,
    constants: CONSTANTS,
    series: { '52106': hinkIdle, E72439: ilfaIdle }
  });
  validateEnvelope(bIdle, 'IDLE');
  assert.equal(bIdle.coastal_nowcast.phase, 'IDLE');

  // 3. FAILOVER: 52106 flatlined (>=12 readings) while E72439 is OK
  const peakNowMs = hwMs + 45 * 60000;
  const ilfaPeak = makeAstroSeries((t) => ilfaPred.predict(t), peakNowMs - 8 * HOUR_MS, peakNowMs);
  const hinkFlat = makeFlatSeries(2.1, peakNowMs - 4 * HOUR_MS, peakNowMs);
  const bFailover = buildTidalIntelligence({
    nowMs: peakNowMs,
    constants: CONSTANTS,
    series: { '52106': hinkFlat, E72439: ilfaPeak }
  });
  validateEnvelope(bFailover, 'FAILOVER');
  assert.equal(bFailover.coastal_nowcast.reference.mode, 'FAILOVER');
  assert.equal(bFailover.coastal_nowcast.reference.active_station_id, 'E72439');
  assert.equal(bFailover.coastal_nowcast.reference.primary_health, 'FLATLINE');
  assert.equal(bFailover.coastal_nowcast.phase, 'PEAK_DETECTED');

  // 4. UNAVAILABLE: E72439 stale (> 2h old)
  const ilfaStale = makeAstroSeries((t) => ilfaPred.predict(t), peakNowMs - 8 * HOUR_MS, peakNowMs - 3 * HOUR_MS);
  const bUnavail = buildTidalIntelligence({
    nowMs: peakNowMs,
    constants: CONSTANTS,
    series: { '52106': hinkFlat, E72439: ilfaStale }
  });
  validateEnvelope(bUnavail, 'UNAVAILABLE');
  assert.equal(bUnavail.coastal_nowcast.phase, 'UNAVAILABLE');
  assert.equal(bUnavail.coastal_nowcast.ilfracombe.health, 'STALE');

  // 5. Missing constants guard -> coastal_nowcast: null (even when E72439 is OK)
  const bNullConst = buildTidalIntelligence({
    nowMs: peakNowMs,
    constants: null,
    series: { '52106': ilfaPeak, E72439: ilfaPeak }
  });
  validateEnvelope(bNullConst, 'missing constants');
  assert.equal(bNullConst.coastal_nowcast, null);
  assert.equal(bNullConst.dunball_tide_lock.next_lock, null);
  assert.equal(bNullConst.dunball_tide_lock.budget, null);

  // 6. Outlier guard: |iSkew| > 1.5 discarded (uses +2.2m artificial multi-point offset at HW)
  const ilfaOutlier = makeAstroSeries((t) => ilfaPred.predict(t), peakNowMs - 8 * HOUR_MS, peakNowMs, {
    offsetFn: () => 2.2
  });
  const bOutlier = buildTidalIntelligence({
    nowMs: peakNowMs,
    constants: CONSTANTS,
    series: { '52106': ilfaPeak, E72439: ilfaOutlier }
  });
  validateEnvelope(bOutlier, 'outlier skew discarded');
  assert.notEqual(bOutlier.coastal_nowcast.phase, 'PEAK_DETECTED');
});

// ---------------------------------------------------------------------------
// 3. Dunball Tide Lock & 72h/48h Budget (#79)
// ---------------------------------------------------------------------------

test('Dunball tide lock: TIDE_LOCKED vs DISCHARGING, non-midnight rolling 24h days[] parity, storm_tail widening & outlier guard', () => {
  const hinkPred = createPol45Predictor(CONSTANTS, 'hink_pol45');
  const ilfaPred = createPol45Predictor(CONSTANTS, 'ilfa_pol45');

  // Pick a non-midnight timestamp during a spring tide cycle (e.g. 2026-03-20T14:37:00Z)
  const springHwMs = findNextAstroHwMs((t) => hinkPred.predict(t), Date.parse('2026-03-20T10:00:00Z'), CONSTANTS.hink_pol45.z0);
  const nonMidnightNowMs = springHwMs + 22 * 60000 + 37 * 1000; // right around HW, non-midnight!

  // E9094 = 2.62 mAOD, 52163 = 5.50 mAOD -> TIDE_LOCKED
  const seriesLocked = {
    '52163': [
      { dateTime: makeIso(nonMidnightNowMs - 2 * HOUR_MS), value: 2.10 },
      { dateTime: makeIso(nonMidnightNowMs - 1 * HOUR_MS), value: 4.50 },
      { dateTime: makeIso(nonMidnightNowMs), value: 5.50 }
    ],
    E9094: makeFlatSeries(2.62, nonMidnightNowMs - 24 * HOUR_MS, nonMidnightNowMs),
    // Healthy 52106 with +0.48m surge skew (between 0.35 and 1.50) at recent HW
    '52106': makeAstroSeries((t) => hinkPred.predict(t), nonMidnightNowMs - 13 * HOUR_MS, nonMidnightNowMs, {
      offsetFn: () => 0.48
    }),
    E72439: makeAstroSeries((t) => ilfaPred.predict(t), nonMidnightNowMs - 13 * HOUR_MS, nonMidnightNowMs, {
      offsetFn: () => 0.45
    })
  };

  const bLocked = buildTidalIntelligence({ nowMs: nonMidnightNowMs, constants: CONSTANTS, series: seriesLocked });
  validateEnvelope(bLocked, 'Dunball TIDE_LOCKED + storm_tail');

  const dtl = bLocked.dunball_tide_lock;
  assert.equal(dtl.status, 'TIDE_LOCKED');
  assert.equal(dtl.next_lock.in_progress, true);
  assert.ok(Date.parse(dtl.next_lock.start_at) < nonMidnightNowMs);
  assert.ok(Date.parse(dtl.next_lock.end_at) > nonMidnightNowMs);

  const b = dtl.budget;
  assert.equal(b.window_h, 72);
  assert.equal(b.data_source, 'POL45_ASTRONOMICAL_ONLY');
  assert.equal(b.weather_added_lock_h, 0);
  assert.ok(/OGL\s*v?3\.0/i.test(b.attribution));
  assert.equal(/open-meteo/i.test(b.attribution), false);
  assert.equal(b.days.length, 3);
  assert.equal(b.days[0].label, 'Today');
  assert.equal(b.days[1].label, 'Tomorrow');
  // Rolling day 2 label = UTC weekday of nowMs + 48h
  const expectedDay2Label = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][
    new Date(nonMidnightNowMs + 48 * HOUR_MS).getUTCDay()
  ];
  assert.equal(b.days[2].label, expectedDay2Label);

  const daySum = Number((b.days[0].total_lock_h + b.days[1].total_lock_h + b.days[2].total_lock_h).toFixed(2));
  assert.equal(daySum, b.total_lock_h);
  assert.equal(Number((b.days[0].total_lock_h + b.days[1].total_lock_h).toFixed(2)), b.total_lock_48h);
  assert.ok(Math.abs(b.tides.reduce((s, t) => s + t.duration_min, 0) / 60 - b.total_lock_h) <= 0.05);
  assert.ok(b.tides.every((t) => t.weather_added_min === 0));
  assert.ok(b.days.every((d) => d.weather_added_lock_h === 0));

  // Storm tail widened because +0.48m >= 0.35m
  assert.equal(b.storm_tail.widened, true);
  assert.equal(b.storm_tail.extra_uncertainty_h, CONSTANTS.dun_tr.storm_tail.extra_h);
  assert.ok(b.days.some((d) => d.storm_range_high_h > d.total_lock_h));

  // Outlier rejection on storm tail: +2.0m glitch > 1.5m must NOT widen storm_tail
  const bOutlierTail = buildDunballTideLock({
    nowMs: nonMidnightNowMs,
    constants: CONSTANTS,
    series: {
      ...seriesLocked,
      '52106': makeAstroSeries((t) => hinkPred.predict(t), nonMidnightNowMs - 13 * HOUR_MS, nonMidnightNowMs, {
        offsetFn: () => 2.0
      })
    }
  });
  assert.equal(bOutlierTail.budget.storm_tail.widened, false);
  assert.equal(bOutlierTail.budget.storm_tail.extra_uncertainty_h, 0);
  assert.ok(bOutlierTail.budget.days.every((d) => d.storm_range_low_h === null && d.storm_range_high_h === null));

  // DISCHARGING + Neap 0-lock tides: [] case (astronomical neap tide on 2026-03-13 with elevated KSD 4.5m -> 0 locks in 72h)
  const neapNowMs = Date.parse('2026-03-13T12:00:00Z');
  const neapLock = buildTidalIntelligence({
    nowMs: neapNowMs,
    constants: CONSTANTS,
    series: {
      '52163': makeFlatSeries(1.20, neapNowMs - 6 * HOUR_MS, neapNowMs),
      E9094: makeFlatSeries(4.50, neapNowMs - 24 * HOUR_MS, neapNowMs)
    }
  });
  validateEnvelope(neapLock, 'Neap 0-lock tides: []');
  assert.equal(neapLock.dunball_tide_lock.status, 'DISCHARGING');
  assert.equal(neapLock.dunball_tide_lock.next_lock, null);
  assert.deepEqual(neapLock.dunball_tide_lock.budget.tides, []);
  assert.equal(neapLock.dunball_tide_lock.budget.total_lock_h, 0);
  assert.equal(neapLock.dunball_tide_lock.budget.total_lock_48h, 0);
  assert.equal(neapLock.dunball_tide_lock.budget.gravity_discharge_h, 72);

  // 4. DISCHARGING on a rising tide whose astronomical start just passed (before high water)
  // must keep tonight's imminent closure in next_lock rather than skipping 12h ahead.
  const imminentNowMs = Date.parse('2026-12-17T22:39:00Z');
  const imminentLock = buildTidalIntelligence({
    nowMs: imminentNowMs,
    constants: CONSTANTS,
    series: {
      '52163': makeFlatSeries(1.01, imminentNowMs - 6 * HOUR_MS, imminentNowMs),
      E9094: makeFlatSeries(2.16, imminentNowMs - 6 * HOUR_MS, imminentNowMs)
    }
  });
  validateEnvelope(imminentLock, 'DISCHARGING imminent rising-tide closure');
  assert.equal(imminentLock.dunball_tide_lock.status, 'DISCHARGING');
  assert.equal(imminentLock.dunball_tide_lock.next_lock.in_progress, false);
  const nextEndMs = Date.parse(imminentLock.dunball_tide_lock.next_lock.end_at);
  const firstBudgetEndMs = Date.parse(imminentLock.dunball_tide_lock.budget.tides[0].end_at);
  assert.ok(Math.abs(nextEndMs - firstBudgetEndMs) <= 60000, 'next_lock must match imminent tonight tide rather than skipping 12h ahead');
});

test('Dunball tide lock regression: non-periodic rising E9094 cycle never fragments ebb shoulder or drops Day 2 closures while BUILDING_TO_SPRINGS', () => {
  // Reproduces Dec 2026 neap->spring condition where E9094 rose sharply before latest reading
  // (~38 min before nowMs) while draining rapidly in prior ebb, previously causing sawtooth cliffs
  // at M2 wrap boundaries and >8 interval slice truncation of Day 2.
  const regNowMs = Date.parse('2026-12-04T17:38:37Z');
  const lastReadMs = Date.parse('2026-12-04T17:00:00Z');
  const e9094Readings = [];
  for (let t = regNowMs - 24 * HOUR_MS; t <= lastReadMs; t += STEP_15M_MS) {
    const hrsAgoFromLast = (lastReadMs - t) / HOUR_MS;
    // Prior cycle ebb around Dec 4 04:00->12:30 (3.1m -> 1.12m), then sharp flood-fill 12:30->16:30 (1.12m -> 3.07m)
    let val = 1.25;
    if (hrsAgoFromLast <= 0.5) val = 2.80 + (hrsAgoFromLast / 0.5) * 0.27;
    else if (hrsAgoFromLast <= 4.5) val = 3.07 - ((hrsAgoFromLast - 0.5) / 4.0) * 1.95;
    else if (hrsAgoFromLast <= 12.0) val = 1.12 + ((hrsAgoFromLast - 4.5) / 7.5) * 0.25;
    else if (hrsAgoFromLast <= 13.5) val = 1.37 + ((hrsAgoFromLast - 12.0) / 1.5) * 1.73;
    else val = 2.60;
    e9094Readings.push({ dateTime: makeIso(t), value: Number(val.toFixed(3)) });
  }

  const res = buildTidalIntelligence({
    nowMs: regNowMs,
    constants: CONSTANTS,
    series: {
      '52163': [{ dateTime: makeIso(regNowMs), value: 2.65 }],
      E9094: e9094Readings
    }
  });
  validateEnvelope(res, 'Dec 2026 BUILDING_TO_SPRINGS non-periodic E9094');
  const b = res.dunball_tide_lock.budget;
  assert.equal(b.tide_range_trend, 'BUILDING_TO_SPRINGS');
  // Must have no micro-fragmentation (<45 min internal intervals) inflating interval count
  for (let i = 1; i < b.tides.length; i++) {
    const gapMin = (Date.parse(b.tides[i].start_at) - Date.parse(b.tides[i - 1].end_at)) / 60000;
    assert.ok(gapMin >= 45, `Unexpected short reopen gap ${gapMin.toFixed(1)}m between tide ${i - 1} and ${i}`);
  }
  assert.ok(b.tides.length <= 8, `Expected clean semidiurnal locks, got ${b.tides.length}`);
  assert.ok(b.days[2].total_lock_h > b.days[1].total_lock_h, `Expected Day 2 (${b.days[2].total_lock_h}h) > Day 1 (${b.days[1].total_lock_h}h) while building to springs`);
  assert.equal(Number((b.days[0].total_lock_h + b.days[1].total_lock_h + b.days[2].total_lock_h).toFixed(2)), b.total_lock_h);
});

// ---------------------------------------------------------------------------
// 4. KSD Ratchet (#79 / #93)
// ---------------------------------------------------------------------------

function makeRatchetSeries(nowMs, cycleFloorsE9094, cycleFloorsE9531, { forceNeapNoLock = false } = {}) {
  const hinkPred = createPol45Predictor(CONSTANTS, 'hink_pol45');
  const n = cycleFloorsE9094.length;
  // Find the last n astronomical HWs strictly ending >= 4h before nowMs so each cycle has a completed ebb before nowMs
  const allHws = [];
  let cursor = nowMs - (n + 1) * 13 * HOUR_MS;
  while (cursor < nowMs - 4 * HOUR_MS) {
    const hw = findNextAstroHwMs((t) => hinkPred.predict(t), cursor, CONSTANTS.hink_pol45.z0);
    if (hw <= nowMs - 4 * HOUR_MS) allHws.push(hw);
    cursor = hw + 8 * HOUR_MS;
  }
  const hws = allHws.slice(-n);
  const ksdReadings = [];
  const bradReadings = [];
  const seaReadings = [];

  for (let i = 0; i < hws.length; i++) {
    const cStart = hws[i] - 2 * HOUR_MS;
    const lockOpen = hws[i] + 2 * HOUR_MS;
    const cEnd = i + 1 < hws.length ? hws[i + 1] - 2 * HOUR_MS : nowMs;
    const f94 = cycleFloorsE9094[i];
    const f31 = cycleFloorsE9531[i];

    for (let t = cStart; t <= cEnd; t += STEP_15M_MS) {
      if (i + 1 < hws.length && t === cEnd) continue;
      const inLock = t >= cStart && t < lockOpen;
      const kVal = inLock ? f94 + 0.55 : f94 + 0.05 * Math.max(0, 1 - (t - lockOpen) / (7 * HOUR_MS));
      const bVal = inLock ? f31 + 0.55 : f31 + 0.05 * Math.max(0, 1 - (t - lockOpen) / (7 * HOUR_MS));
      const sVal = forceNeapNoLock
        ? 1.0
        : (inLock ? f94 + 1.80 : 0.80);

      ksdReadings.push({ dateTime: makeIso(t), value: Number(kVal.toFixed(3)) });
      bradReadings.push({ dateTime: makeIso(t), value: Number(bVal.toFixed(3)) });
      seaReadings.push({ dateTime: makeIso(t), value: Number(sVal.toFixed(3)) });
    }
  }
  return { '52163': seaReadings, E9094: ksdReadings, E9531: bradReadings };
}

test('KSD ratchet: DRAINING, HOLDING, RATCHETING_UP, UNCLEAR, PENDING_BACKFILL, FLATLINE/GAP, and neap missing-lock fallback', () => {
  const nowMs = Date.parse('2026-12-01T20:00:00Z');

  // 1. DRAINING (floors falling by -0.15m per cycle over 4 cycles)
  const draining = buildTidalIntelligence({
    nowMs,
    constants: CONSTANTS,
    series: makeRatchetSeries(nowMs, [2.40, 2.25, 2.10, 1.95], [2.60, 2.45, 2.30, 2.15])
  });
  validateEnvelope(draining, 'Ratchet DRAINING');
  assert.equal(draining.ksd_tidal_ratchet.baseline_capture.status, 'CAPTURED');
  assert.equal(draining.ksd_tidal_ratchet.consensus_trend, 'DRAINING');

  // 2. HOLDING (latest cycle delta within +-0.05m tolerance; previous cycles draining)
  const holding = buildTidalIntelligence({
    nowMs,
    constants: CONSTANTS,
    series: makeRatchetSeries(nowMs, [2.40, 2.25, 2.10, 2.08], [2.60, 2.45, 2.30, 2.28])
  });
  validateEnvelope(holding, 'Ratchet HOLDING');
  assert.equal(holding.ksd_tidal_ratchet.consensus_trend, 'HOLDING');

  // 2b. Multi-cycle steady baseflow (multiple flat/small-wobble cycles within +-0.05m must stay HOLDING, not RATCHETING_UP)
  const steadyBaseflow = buildTidalIntelligence({
    nowMs,
    constants: CONSTANTS,
    series: makeRatchetSeries(nowMs, [1.20, 1.20, 1.22, 1.20], [2.30, 2.31, 2.31, 2.33])
  });
  validateEnvelope(steadyBaseflow, 'Ratchet steady baseflow HOLDING');
  assert.equal(steadyBaseflow.ksd_tidal_ratchet.consensus_trend, 'HOLDING');

  // 3. RATCHETING_UP (>= 2 consecutive non-draining cycles)
  const ratcheting = buildTidalIntelligence({
    nowMs,
    constants: CONSTANTS,
    series: makeRatchetSeries(nowMs, [1.80, 1.95, 2.12, 2.28], [2.00, 2.15, 2.32, 2.48])
  });
  validateEnvelope(ratcheting, 'Ratchet RATCHETING_UP');
  assert.equal(ratcheting.ksd_tidal_ratchet.consensus_trend, 'RATCHETING_UP');
  assert.ok(ratcheting.ksd_tidal_ratchet.summary[0].consecutive_non_draining_cycles >= 2);

  // 4. UNCLEAR (E9094 ratcheting up, E9531 draining)
  const unclearDisagree = buildTidalIntelligence({
    nowMs,
    constants: CONSTANTS,
    series: makeRatchetSeries(nowMs, [1.80, 1.95, 2.12, 2.28], [2.60, 2.45, 2.30, 2.15])
  });
  validateEnvelope(unclearDisagree, 'Ratchet UNCLEAR disagreement');
  assert.equal(unclearDisagree.ksd_tidal_ratchet.consensus_trend, 'UNCLEAR');

  // 5. PENDING_BACKFILL (< 3 cycles captured)
  const pending = buildTidalIntelligence({
    nowMs,
    constants: CONSTANTS,
    series: makeRatchetSeries(nowMs, [2.10, 2.25], [2.30, 2.45])
  });
  validateEnvelope(pending, 'Ratchet PENDING_BACKFILL');
  assert.equal(pending.ksd_tidal_ratchet.baseline_capture.status, 'PENDING_BACKFILL');
  assert.equal(pending.ksd_tidal_ratchet.baseline_capture.cycles_captured, 2);
  assert.equal(pending.ksd_tidal_ratchet.consensus_trend, 'INSUFFICIENT_DATA');

  // 6. FLATLINE on E9531 & GAP on E9531 -> null ebb_floor_mAOD / lock_peak_mAOD + UNCLEAR consensus
  const baseSeries = makeRatchetSeries(nowMs, [1.80, 1.95, 2.12, 2.28], [2.00, 2.15, 2.32, 2.48]);
  // Flatten last 14h of E9531 (56 readings >= 48)
  const flatCutoff = nowMs - 14 * HOUR_MS;
  const flatBrad = baseSeries.E9531.map((pt) =>
    Date.parse(pt.dateTime) >= flatCutoff ? { ...pt, value: 2.32 } : pt
  );
  const flatRes = buildTidalIntelligence({
    nowMs,
    constants: CONSTANTS,
    series: { ...baseSeries, E9531: flatBrad }
  });
  validateEnvelope(flatRes, 'Ratchet E9531 FLATLINE');
  const lastBradFlat = flatRes.ksd_tidal_ratchet.cycles.at(-1).stations.find((s) => s.station_id === 'E9531');
  assert.equal(lastBradFlat.quality, 'FLATLINE');
  assert.equal(lastBradFlat.ebb_floor_mAOD, null);
  assert.equal(lastBradFlat.lock_peak_mAOD, null);
  assert.equal(flatRes.ksd_tidal_ratchet.consensus_trend, 'UNCLEAR');

  // Gap on latest cycle of E9531 (> 90 min missing)
  const gapCutoff = nowMs - 8 * HOUR_MS;
  const gapBrad = baseSeries.E9531.filter((pt) => Date.parse(pt.dateTime) < gapCutoff);
  const gapRes = buildTidalIntelligence({
    nowMs,
    constants: CONSTANTS,
    series: { ...baseSeries, E9531: gapBrad }
  });
  validateEnvelope(gapRes, 'Ratchet E9531 GAP');
  const lastBradGap = gapRes.ksd_tidal_ratchet.cycles.at(-1).stations.find((s) => s.station_id === 'E9531');
  assert.equal(lastBradGap.quality, 'GAP');
  assert.equal(lastBradGap.ebb_floor_mAOD, null);
  assert.equal(lastBradGap.lock_peak_mAOD, null);
  assert.equal(gapRes.ksd_tidal_ratchet.consensus_trend, 'UNCLEAR');

  // 7. Neap missing-lock fallback anchor (52163 never >= E9094, synthetic cycles from astroHw - 2h)
  const neapSeries = makeRatchetSeries(nowMs, [2.40, 2.25, 2.10, 1.95], [2.60, 2.45, 2.30, 2.15], {
    forceNeapNoLock: true
  });
  const neapRatchet = buildTidalIntelligence({
    nowMs,
    constants: CONSTANTS,
    series: neapSeries
  });
  validateEnvelope(neapRatchet, 'Ratchet neap missing-lock fallback');
  assert.ok(neapRatchet.ksd_tidal_ratchet.cycles.length >= 4);
  const last4Neap = neapRatchet.ksd_tidal_ratchet.cycles.slice(-4);
  assert.equal(last4Neap[0].lock_open_at, null);
  assert.equal(last4Neap[0].observed_lock_min, null);
  assert.equal(last4Neap[0].lock_excess_min, null);
  assert.ok(last4Neap.every((cy) => cy.stations[0].ebb_floor_mAOD !== null && cy.stations[0].lock_peak_mAOD !== null));
  assert.equal(neapRatchet.ksd_tidal_ratchet.baseline_capture.status, 'CAPTURED');
  assert.equal(neapRatchet.ksd_tidal_ratchet.consensus_trend, 'DRAINING');
});

// ---------------------------------------------------------------------------
// 5. 2-Factor Compound Watch (evaluateCompoundSetup)
// ---------------------------------------------------------------------------

test('2-Factor Watch: watch_active true/false, strict freshness === OK (rejects fresh-timestamp flatline), deferred rainfall, SSOT thresholds', () => {
  const nowMs = Date.parse('2026-03-20T12:00:00Z');
  // Varying fresh readings above threshold (must vary so inland 48-reading flatline detector passes)
  const makeVarying = (baseVal, hours = 14) => {
    const out = [];
    for (let t = nowMs - hours * HOUR_MS; t <= nowMs; t += STEP_15M_MS) {
      out.push({ dateTime: makeIso(t), value: Number((baseVal + ((t / STEP_15M_MS) % 2 === 0 ? 0.01 : 0)).toFixed(3)) });
    }
    return out;
  };

  // Verify SSOT constant linkage & #123 recalibrated lock_48h_h = 16.4
  assert.equal(COMPOUND_WATCH_CONSTANTS.ANTECEDENT_STATIONS['52127'].threshold_mAOD, ASSET_DEFINITIONS.curry_moor.mobile_ordered_mAOD);
  assert.equal(COMPOUND_WATCH_CONSTANTS.ANTECEDENT_STATIONS['52118'].threshold_mAOD, STATION_REGISTRY['52118'].alert_level_mAOD);
  assert.equal(CONSTANTS.compound.lock_48h_h, 16.4);
  assert.equal(CONSTANTS.compound.threshold_tier, 'TIER_4_ADVISORY_HEURISTIC');
  assert.equal(CONSTANTS.compound.advisory_only, true);
  assert.equal(typeof CONSTANTS.compound.lock_provenance_note, 'string');
  assert.ok(CONSTANTS.compound.lock_provenance_note.length >= 20);

  // Case A: Both non-deferred factors met at exact boundary (16.4h >= 16.4h) -> watch_active: true
  const watchTrue = evaluateCompoundSetup({
    nowMs,
    constants: CONSTANTS,
    budget: { total_lock_48h: 16.4 },
    series: {
      E9094: makeVarying(3.25),
      '52127': makeVarying(5.95),
      '52118': makeVarying(6.80) // 2 of 3 elevated -> met!
    }
  });
  assert.equal(watchTrue.advisory_only, true);
  assert.equal(watchTrue.data_complete, false);
  assert.equal(watchTrue.flag, false);
  assert.equal(watchTrue.watch_active, true);
  assert.equal(watchTrue.met_count, 2);
  assert.equal(watchTrue.conditions[1].data_source, 'MET_OFFICE_DATAHUB_SPOT');
  assert.equal(watchTrue.conditions[1].threshold_value, 30);
  assert.equal(watchTrue.conditions[1].threshold_tier, 'TIER_4_ADVISORY_HEURISTIC');
  assert.equal(watchTrue.conditions[1].advisory_only, true);
  assert.equal(watchTrue.conditions[1].met, null);
  assert.equal(watchTrue.conditions[1].observed_value, null);
  assert.equal(watchTrue.conditions[2].threshold_value, 16.4);
  assert.equal(watchTrue.conditions[2].met, true);

  // Case B: Antecedent elevated, exit < 16.4h (15.5h previously triggered under old 15.0h) -> watch_active: false
  for (const subLockH of [11.4, 15.5, 16.39]) {
    const watchFalseExit = evaluateCompoundSetup({
      nowMs,
      constants: CONSTANTS,
      budget: { total_lock_48h: subLockH },
      series: {
        E9094: makeVarying(3.25),
        '52127': makeVarying(5.95),
        '52118': makeVarying(7.25)
      }
    });
    assert.equal(watchFalseExit.watch_active, false, `expected watch_active=false at ${subLockH}h`);
    assert.equal(watchFalseExit.conditions[2].met, false, `expected restricted_tidal_exit.met=false at ${subLockH}h`);
    assert.equal(watchFalseExit.met_count, 1);
  }

  // Case B2: constants === null falls back to DEFAULT_LOCK_48H_H === 16.4
  const nullConstFalse = evaluateCompoundSetup({
    nowMs,
    constants: null,
    budget: { total_lock_48h: 15.5 },
    series: { E9094: makeVarying(3.25), '52127': makeVarying(5.95), '52118': makeVarying(7.25) }
  });
  assert.equal(nullConstFalse.conditions[2].threshold_value, 16.4);
  assert.equal(nullConstFalse.conditions[2].met, false);
  assert.equal(nullConstFalse.watch_active, false);

  const nullConstTrue = evaluateCompoundSetup({
    nowMs,
    constants: null,
    budget: { total_lock_48h: 16.4 },
    series: { E9094: makeVarying(3.25), '52127': makeVarying(5.95), '52118': makeVarying(7.25) }
  });
  assert.equal(nullConstTrue.conditions[2].threshold_value, 16.4);
  assert.equal(nullConstTrue.conditions[2].met, true);
  assert.equal(nullConstTrue.watch_active, true);

  // Case C: Flatline on 52127 even with latest timestamp at nowMs (0 min old!) -> rejected by strict freshness === 'OK'
  const flatCurry = makeFlatSeries(5.95, nowMs - 14 * HOUR_MS, nowMs); // 57 identical readings >= 48
  const watchFlatlineRejected = evaluateCompoundSetup({
    nowMs,
    constants: CONSTANTS,
    budget: { total_lock_48h: 16.5 },
    series: {
      E9094: makeVarying(3.25),
      '52127': flatCurry,
      '52118': makeVarying(7.25)
    }
  });
  const antCond = watchFlatlineRejected.conditions[0];
  assert.equal(antCond.evidence.find((e) => e.id === '52127').met, null);
  assert.equal(antCond.met, null);
  assert.equal(antCond.observed_value, null);
  assert.equal(watchFlatlineRejected.watch_active, false);
  assert.equal(watchFlatlineRejected.flag, false);

  // Full envelope validation of Watch active vs sub-threshold on 2026-03-20 equinoctial spring
  const hinkPred = createPol45Predictor(CONSTANTS, 'hink_pol45');
  const springNow = findNextAstroHwMs((t) => hinkPred.predict(t), Date.parse('2026-03-20T06:00:00Z'), CONSTANTS.hink_pol45.z0);
  const makeSpringVarying = (baseVal) => {
    const out = [];
    for (let t = springNow - 14 * HOUR_MS; t <= springNow; t += STEP_15M_MS) {
      out.push({ dateTime: makeIso(t), value: Number((baseVal + ((t / STEP_15M_MS) % 2 === 0 ? 0.01 : 0)).toFixed(3)) });
    }
    return out;
  };
  // Flat 3.25 mAOD KSD on springNow yields 15.44h (< 16.4h) -> restricted_tidal_exit stays false
  const subThreshSpringBlock = buildTidalIntelligence({
    nowMs: springNow,
    constants: CONSTANTS,
    series: {
      E9094: makeSpringVarying(3.25),
      '52127': makeSpringVarying(5.95),
      '52118': makeSpringVarying(7.20),
      '52163': [{ dateTime: makeIso(springNow), value: 5.20 }]
    }
  });
  validateEnvelope(subThreshSpringBlock, 'Full envelope with flat 3.25m KSD (15.44h < 16.4h)');
  assert.ok(subThreshSpringBlock.dunball_tide_lock.budget.total_lock_48h < 16.4);
  assert.equal(subThreshSpringBlock.dunball_tide_lock.compound_overtopping_setup.watch_active, false);

  // Realistic tidal KSD cycle (2.35 mAOD prior ebb -> 3.25 mAOD high-water lock) yields >= 16.4h -> watch_active: true
  const springKsdCycle = [];
  for (let t = springNow - 14 * HOUR_MS; t <= springNow; t += STEP_15M_MS) {
    const isRecent = t >= springNow - 2 * HOUR_MS;
    const base = isRecent ? 3.25 : 2.35;
    springKsdCycle.push({
      dateTime: makeIso(t),
      value: Number((base + ((t / STEP_15M_MS) % 2 === 0 ? 0.01 : 0)).toFixed(3))
    });
  }
  const fullWatchBlock = buildTidalIntelligence({
    nowMs: springNow,
    constants: CONSTANTS,
    series: {
      E9094: springKsdCycle,
      '52127': makeSpringVarying(5.95),
      '52118': makeSpringVarying(7.20),
      '52163': [{ dateTime: makeIso(springNow), value: 5.20 }]
    }
  });
  validateEnvelope(fullWatchBlock, 'Full envelope with 2-Factor Watch active');
  assert.ok(fullWatchBlock.dunball_tide_lock.budget.total_lock_48h >= 16.4);
  assert.equal(fullWatchBlock.dunball_tide_lock.compound_overtopping_setup.watch_active, true);
  assert.equal(fullWatchBlock.dunball_tide_lock.compound_overtopping_setup.advisory_only, true);
  assert.equal(fullWatchBlock.dunball_tide_lock.compound_overtopping_setup.flag, false);
});

// ---------------------------------------------------------------------------
// 6. Regression: Multi-day telemetry gap mid-lock must never bridge intervals
// ---------------------------------------------------------------------------

test('KSD ratchet regression: 72h telemetry gap mid-lock (52163 >= E9094 with missing KSD at boundary) never bridges >1440m and marks gap cycles GAP', () => {
  const nowMs = Date.parse('2026-12-03T23:00:00Z');
  const hinkPred = createPol45Predictor(CONSTANTS, 'hink_pol45');

  // Build 105h baseline of 8 cycles, then carve out a 74h telemetry gap mid-lock in cycle 1
  const full = makeRatchetSeries(
    nowMs,
    [2.40, 2.30, 2.20, 2.10, 2.00, 1.95, 1.90, 1.85],
    [2.60, 2.50, 2.40, 2.30, 2.20, 2.15, 2.10, 2.05]
  );

  // Locate the 2nd astronomical high water (~nowMs - 88h) so the gap spans ~74h and resumes ~14h before nowMs
  const allHws = [];
  let cursor = nowMs - 9 * 13 * HOUR_MS;
  while (cursor < nowMs - 4 * HOUR_MS) {
    const hw = findNextAstroHwMs((t) => hinkPred.predict(t), cursor, CONSTANTS.hink_pol45.z0);
    if (hw <= nowMs - 4 * HOUR_MS) allHws.push(hw);
    cursor = hw + 8 * HOUR_MS;
  }
  const gapHwMs = allHws.slice(-8)[1];
  const gapStartMs = gapHwMs; // Mid-lock: 52163 >= E9094 started at gapHwMs - 2h
  const gapEndMs = gapStartMs + 74 * HOUR_MS;

  // Drop E9094 105 min before gapStartMs so the final pre-gap 52163 point at gapStartMs
  // gets thresh === null (setting prev = null while locked === true) before the 74h jump.
  const seaWithGap = full['52163'].filter((pt) => {
    const ms = Date.parse(pt.dateTime);
    return ms <= gapStartMs || ms >= gapEndMs;
  });
  const ksdWithGap = full.E9094.filter((pt) => {
    const ms = Date.parse(pt.dateTime);
    return ms <= gapStartMs - 105 * 60000 || ms >= gapEndMs;
  });
  const bradWithGap = full.E9531.filter((pt) => {
    const ms = Date.parse(pt.dateTime);
    return ms <= gapStartMs || ms >= gapEndMs;
  });

  const ti = buildTidalIntelligence({
    nowMs,
    constants: CONSTANTS,
    series: {
      '52163': seaWithGap,
      E9094: ksdWithGap,
      E9531: bradWithGap
    }
  });

  const validation = validateTidalIntelligence(ti);
  assert.equal(validation.valid, true, `Expected valid tidal_intelligence, got: ${validation.errors.join('; ')}`);

  const cycles = ti.ksd_tidal_ratchet.cycles;
  assert.ok(cycles.length >= 2, 'Expected multiple cycles across 105h window');
  for (const cy of cycles) {
    if (cy.observed_lock_min !== null) {
      assert.ok(cy.observed_lock_min >= 0 && cy.observed_lock_min <= 1440, `observed_lock_min out of bounds: ${cy.observed_lock_min}`);
    }
    if (cy.lock_excess_min !== null) {
      assert.ok(cy.lock_excess_min >= -1440 && cy.lock_excess_min <= 1440, `lock_excess_min out of bounds: ${cy.lock_excess_min}`);
    }
  }

  const gapCycles = cycles.filter((cy) => {
    const ms = Date.parse(cy.lock_close_at);
    return ms >= gapStartMs - 3 * HOUR_MS && ms < gapEndMs - 2 * HOUR_MS;
  });
  assert.ok(gapCycles.length >= 4, `Expected >= 4 gap cycles during 74h outage, got ${gapCycles.length}`);
  for (const cy of gapCycles) {
    for (const st of cy.stations) {
      assert.equal(st.quality, 'GAP', `Expected GAP quality for ${st.station_id} at ${cy.lock_close_at}`);
    }
  }
});

// ---------------------------------------------------------------------------
// 7. Issue #123 Empirical POL45 Sweep Calibration & Artifact Bounds
// ---------------------------------------------------------------------------

test('Issue #123: lock_48h_h (16.4 h) aligns with 365d POL45 P80 at elevated E9094 (3.00 mAOD) and respects <4 KB artifact budget', () => {
  const rawBytes = fs.statSync(path.resolve(process.cwd(), 'data/tidal_constants.json')).size;
  assert.ok(rawBytes < 4096, `data/tidal_constants.json must stay < 4096 bytes (got ${rawBytes})`);
  assert.equal(CONSTANTS.compound.lock_48h_h, 16.4);

  // Verify empirically across a 365-day (2026) POL45 sweep at E9094 = 3.00 mAOD (compound.ant_m.E9094)
  const hinkPred = createPol45Predictor(CONSTANTS, 'hink_pol45');
  const { fl, eb, hw } = CONSTANTS.dun_tr;
  const ksdRef = CONSTANTS.compound.ant_m.E9094;
  const startMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  const endMs = Date.UTC(2027, 0, 4, 0, 0, 0);
  const lockedFlags = [];
  for (let t = startMs; t < endMs; t += STEP_15M_MS) {
    const hNow = hinkPred.predict(t);
    const hPrev = hinkPred.predict(t - STEP_15M_MS);
    const limb = hNow >= hPrev ? fl : eb;
    const dMid = limb[1] + limb[2] * hinkPred.predict(t - limb[0] * 60000);
    const hHw = hinkPred.predict(t - hw[0] * 60000);
    const dHw = hw[1] + hw[2] * hHw + hw[3] * hHw * hHw;
    const wHw = Math.max(0, Math.min(1, (dMid - 3.5) / 1.0));
    const dAst = Math.max(0.5, (1 - wHw) * dMid + wHw * dHw);
    lockedFlags.push(dAst >= ksdRef ? 0.25 : 0);
  }

  // Rolling 48h sums (192 steps) stepped every 6h (24 steps) over 365 days
  const lock48Dist = [];
  let winSum = 0;
  for (let i = 0; i < 192; i++) winSum += lockedFlags[i];
  for (let i = 192; i < 365 * 96 + 192; i++) {
    if ((i - 192) % 24 === 0) lock48Dist.push(winSum);
    winSum += lockedFlags[i] - lockedFlags[i - 192];
  }
  lock48Dist.sort((a, b) => a - b);
  const p75 = lock48Dist[Math.floor(0.75 * (lock48Dist.length - 1))];
  const p85 = lock48Dist[Math.floor(0.85 * (lock48Dist.length - 1))];
  assert.ok(
    CONSTANTS.compound.lock_48h_h >= p75 && CONSTANTS.compound.lock_48h_h <= p85,
    `lock_48h_h (${CONSTANTS.compound.lock_48h_h}h) must fall within 365d E9094=3.00m P75..P85 [${p75}h, ${p85}h]`
  );

  // Mid-tide at E9094=3.00 mAOD stays below 16.4h; Jan-Feb 2026 spring flood (2026-02-01) stays >= 16.4h
  const midTideMs = Date.parse('2026-03-13T12:00:00Z');
  const midLock = buildDunballTideLock({
    nowMs: midTideMs,
    constants: CONSTANTS,
    series: { E9094: makeFlatSeries(3.0, midTideMs - 24 * HOUR_MS, midTideMs), '52163': [{ dateTime: makeIso(midTideMs), value: 1.5 }] }
  });
  assert.equal(midLock.compound_overtopping_setup.conditions[2].met, false);

  const febFloodMs = Date.parse('2026-02-02T12:00:00Z');
  const febLock = buildDunballTideLock({
    nowMs: febFloodMs,
    constants: CONSTANTS,
    series: { E9094: makeFlatSeries(3.0, febFloodMs - 24 * HOUR_MS, febFloodMs), '52163': [{ dateTime: makeIso(febFloodMs), value: 5.5 }] }
  });
  assert.ok(febLock.budget.total_lock_48h >= 16.4, `Expected Feb 2026 spring flood @ 3.0m >= 16.4h, got ${febLock.budget.total_lock_48h}`);
  assert.equal(febLock.compound_overtopping_setup.conditions[2].met, true);
});
