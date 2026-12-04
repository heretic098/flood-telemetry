import test from 'node:test';
import assert from 'node:assert/strict';

// Hermetic: pure contract tests, no DB, no network ([RULE-TEST-02]).
const {
  validateTidalIntelligence,
  assertTidalIntelligenceParity,
  validateApiStatusPayload,
  validateApiTopologyPayload
} = await import('../src/js/contracts/index.js');

const clone = (o) => JSON.parse(JSON.stringify(o));

function cycle(i, floor9094, floor9531, peak9094, peak9531, prev) {
  const base = Date.parse('2026-12-01T00:00:00Z') + i * 745 * 60000;
  const iso = (m) => new Date(base + m * 60000).toISOString().replace('.000Z', 'Z');
  const st = (id, floor, peak, p) => ({
    station_id: id,
    ebb_floor_mAOD: floor,
    ebb_floor_at: iso(300),
    dh_ebb_m: p ? Math.round((floor - p.f) * 1000) / 1000 : null,
    lock_peak_mAOD: peak,
    lock_peak_at: iso(200),
    dh_peak_m: p ? Math.round((peak - p.p) * 1000) / 1000 : null,
    quality: 'OK'
  });
  return {
    cycle_index: i,
    lock_close_at: iso(0),
    lock_open_at: iso(300),
    observed_lock_min: 300,
    astronomical_lock_min: 270,
    lock_excess_min: 30,
    stations: [st('E9094', floor9094, peak9094, prev?.a), st('E9531', floor9531, peak9531, prev?.b)]
  };
}

export function makeAstronomicalV290() {
  const c0 = cycle(0, 1.4, 1.6, 2.5, 2.7, null);
  const c1 = cycle(1, 1.6, 1.8, 2.8, 3.0, { a: { f: 1.4, p: 2.5 }, b: { f: 1.6, p: 2.7 } });
  const c2 = cycle(2, 1.8, 2.0, 3.1, 3.3, { a: { f: 1.6, p: 2.8 }, b: { f: 1.8, p: 3.0 } });
  return {
    schema_version: '2.9.0',
    generated_at: '2026-12-01T20:00:00Z',
    coastal_nowcast: {
      phase: 'PEAK_DETECTED',
      generated_at: '2026-12-01T20:00:00Z',
      expires_at: '2026-12-01T21:30:00Z',
      elevated: true,
      elevated_reason: 'Dunball estimated sea peak reaches or exceeds 6.30 m AOD',
      elevated_threshold: {
        station_id: '52163',
        metric: 'STAGE_MAOD',
        observed_value: 6.35,
        threshold_value: 6.3,
        unit: 'mAOD',
        threshold_source: 'TIDAL_CONSTANTS'
      },
      reference: {
        active_station_id: '52106',
        mode: 'PRIMARY',
        primary_station_id: '52106',
        failover_station_id: 'E72439',
        primary_health: 'OK',
        primary_last_good_at: '2026-12-01T19:45:00Z',
        failover_health: 'OK',
        provenance_text: 'Hinkley Point (EA 52106) is the active coastal reference.'
      },
      ilfracombe: {
        station_id: 'E72439',
        health: 'OK',
        latest_stage_mAOD: 4.5,
        latest_at: '2026-12-01T19:45:00Z',
        observed_peak_mAOD: 4.56,
        observed_peak_at: '2026-12-01T19:30:00Z'
      },
      targets: [
        {
          station_id: '52163', name: 'Dunball Sluice', est_peak_mAOD: 6.35, est_peak_at: '2026-12-01T20:22:00Z',
          lead_min: 52, band_low_mAOD: 6.18, band_high_mAOD: 6.52, band_half_width_m: 0.17,
          band_basis: 'P95_WINTER', clearance_to_alert_m: -0.15
        },
        {
          station_id: '52124', name: 'West Quay Bridgwater', est_peak_mAOD: 5.95, est_peak_at: '2026-12-01T20:30:00Z',
          lead_min: 60, band_low_mAOD: 5.78, band_high_mAOD: 6.12, band_half_width_m: 0.17,
          band_basis: 'P95_WINTER', clearance_to_alert_m: -0.15
        }
      ],
      constants_version: '2.9.0-ioc5y-2'
    },
    dunball_tide_lock: {
      asset_type: 'tidal_gate',
      asset_id: 'dunball_outfall',
      status: 'DISCHARGING',
      generated_at: '2026-12-01T20:00:00Z',
      next_lock: {
        start_at: '2026-12-02T02:00:00Z', end_at: '2026-12-02T06:30:00Z', duration_min: 270,
        start_uncertainty_min: 54, end_uncertainty_min: 63, duration_uncertainty_min: 63,
        basis: 'ASTRONOMICAL_ONLY', in_progress: false
      },
      budget: {
        window_h: 72,
        tides: [
          { tide_index: 0, start_at: '2026-12-02T02:00:00Z', end_at: '2026-12-02T06:30:00Z', duration_min: 270, astronomical_min: 270, weather_added_min: 0, uncertainty_min: 63 },
          { tide_index: 1, start_at: '2026-12-02T14:30:00Z', end_at: '2026-12-02T19:00:00Z', duration_min: 270, astronomical_min: 270, weather_added_min: 0, uncertainty_min: 63 },
          { tide_index: 2, start_at: '2026-12-03T03:00:00Z', end_at: '2026-12-03T07:00:00Z', duration_min: 240, astronomical_min: 240, weather_added_min: 0, uncertainty_min: 63 },
          { tide_index: 3, start_at: '2026-12-03T15:30:00Z', end_at: '2026-12-03T19:30:00Z', duration_min: 240, astronomical_min: 240, weather_added_min: 0, uncertainty_min: 63 }
        ],
        days: [
          { day_index: 0, date: '2026-12-01', label: 'Today', astronomical_lock_h: 4.5, weather_added_lock_h: 0, total_lock_h: 4.5, storm_range_low_h: 4.5, storm_range_high_h: 5.33 },
          { day_index: 1, date: '2026-12-02', label: 'Tomorrow', astronomical_lock_h: 4.5, weather_added_lock_h: 0, total_lock_h: 4.5, storm_range_low_h: 4.5, storm_range_high_h: 5.33 },
          { day_index: 2, date: '2026-12-03', label: 'Thursday', astronomical_lock_h: 8.0, weather_added_lock_h: 0, total_lock_h: 8.0, storm_range_low_h: 8.0, storm_range_high_h: 8.83 }
        ],
        astronomical_lock_h: 17,
        weather_added_lock_h: 0,
        total_lock_h: 17,
        total_lock_48h: 9,
        gravity_discharge_h: 55,
        tide_range_trend: 'BUILDING_TO_SPRINGS',
        data_source: 'POL45_ASTRONOMICAL_ONLY',
        attribution: 'Estimated from astronomical tides alone (UK National Tide Gauge Network, EA / NTSLF / BODC, OGL v3.0).',
        storm_tail: { widened: true, extra_uncertainty_h: 2.5, reason: 'Coastal surge tail >= 0.35 m observed; closures may run longer than astronomical prediction' }
      },
      compound_overtopping_setup: {
        flag: false, met_count: 1, data_complete: false, advisory_only: true, watch_active: false,
        conditions: [
          {
            id: 'high_antecedent_storage', met: true, window_h: null, observed_value: 3, threshold_value: 2, unit: 'stations',
            threshold_source: 'ENGINE_CONSTANT_PROPOSED', data_source: 'EA_TELEMETRY',
            evidence: [
              { id: 'E9094', value: 3.1, unit: 'mAOD', reference_value: 3.0, met: true },
              { id: '52127', value: 5.85, unit: 'mAOD', reference_value: 5.8, met: true },
              { id: '52118', value: 7.2, unit: 'mAOD', reference_value: 7.15, met: true }
            ]
          },
          {
            id: 'heavy_catchment_rainfall_forecast', met: null, window_h: 48, observed_value: null, threshold_value: 25, unit: 'mm',
            threshold_source: 'TIDAL_CONSTANTS', data_source: 'DEFERRED_MET_OFFICE_DATAHUB',
            evidence: []
          },
          {
            id: 'restricted_tidal_exit', met: false, window_h: 48, observed_value: 9, threshold_value: 15, unit: 'h',
            threshold_source: 'TIDAL_CONSTANTS', data_source: 'POL45_ASTRONOMICAL_ONLY', evidence: []
          }
        ],
        provenance_text: 'Inferred from moor and tide stage; advisory only, not an official Environment Agency warning.'
      },
      constants_version: '2.9.0-ioc5y-2'
    },
    ksd_tidal_ratchet: {
      generated_at: '2026-12-01T20:00:00Z',
      non_draining_tolerance_m: 0.05,
      baseline_capture: { status: 'CAPTURED', cycles_captured: 3, min_cycles_required: 3, first_cycle_at: '2026-12-01T00:00:00Z' },
      consensus_trend: 'RATCHETING_UP',
      consensus_reason: 'Both E9094 and E9531 have failed to drain downward for 2 cycles.',
      cycles: [c0, c1, c2],
      summary: [
        { station_id: 'E9094', consecutive_non_draining_cycles: 2, latest_dh_ebb_m: 0.2, trend: 'RATCHETING_UP' },
        { station_id: 'E9531', consecutive_non_draining_cycles: 2, latest_dh_ebb_m: 0.2, trend: 'RATCHETING_UP' }
      ],
      provenance_text: 'Ebb floors are the lowest EA stage readings between lock windows.'
    }
  };
}

export function makeNominal() {
  return makeAstronomicalV290();
}

function makeOpenMeteoCompat() {
  const c0 = cycle(0, 1.4, 1.6, 2.5, 2.7, null);
  const c1 = cycle(1, 1.6, 1.8, 2.8, 3.0, { a: { f: 1.4, p: 2.5 }, b: { f: 1.6, p: 2.7 } });
  const c2 = cycle(2, 1.8, 2.0, 3.1, 3.3, { a: { f: 1.6, p: 2.8 }, b: { f: 1.8, p: 3.0 } });
  return {
    schema_version: '2.9.0',
    generated_at: '2026-12-01T20:00:00Z',
    coastal_nowcast: {
      phase: 'PEAK_DETECTED',
      generated_at: '2026-12-01T20:00:00Z',
      expires_at: '2026-12-01T21:30:00Z',
      elevated: true,
      elevated_reason: 'Dunball estimated peak within 0.50 m of alert level',
      elevated_threshold: {
        station_id: '52163',
        metric: 'CLEARANCE_TO_ALERT_M',
        observed_value: -0.4,
        threshold_value: -0.5,
        unit: 'm',
        threshold_source: 'TIDAL_CONSTANTS'
      },
      reference: {
        active_station_id: '52106',
        mode: 'PRIMARY',
        primary_station_id: '52106',
        failover_station_id: 'E72439',
        primary_health: 'OK',
        primary_last_good_at: '2026-12-01T19:45:00Z',
        failover_health: 'OK',
        provenance_text: 'Hinkley Point (EA 52106) is the active coastal reference.'
      },
      ilfracombe: {
        station_id: 'E72439',
        health: 'OK',
        latest_stage_mAOD: 4.5,
        latest_at: '2026-12-01T19:45:00Z',
        observed_peak_mAOD: 4.56,
        observed_peak_at: '2026-12-01T19:30:00Z'
      },
      targets: [
        {
          station_id: '52163', name: 'Dunball Sluice', est_peak_mAOD: 6.1, est_peak_at: '2026-12-01T20:22:00Z',
          lead_min: 52, band_low_mAOD: 5.93, band_high_mAOD: 6.27, band_half_width_m: 0.17,
          band_basis: 'P95_WINTER', clearance_to_alert_m: -0.4
        },
        {
          station_id: '52124', name: 'West Quay Bridgwater', est_peak_mAOD: 5.8, est_peak_at: '2026-12-01T20:30:00Z',
          lead_min: 60, band_low_mAOD: 5.63, band_high_mAOD: 5.97, band_half_width_m: 0.17,
          band_basis: 'P95_WINTER', clearance_to_alert_m: -0.3
        }
      ],
      constants_version: '2.9.0-ioc5y-1'
    },
    dunball_tide_lock: {
      asset_type: 'tidal_gate',
      asset_id: 'dunball_outfall',
      status: 'DISCHARGING',
      generated_at: '2026-12-01T20:00:00Z',
      next_lock: {
        start_at: '2026-12-02T02:00:00Z', end_at: '2026-12-02T07:00:00Z', duration_min: 300,
        start_uncertainty_min: 53, end_uncertainty_min: 62, duration_uncertainty_min: 62,
        basis: 'WEATHER_FORECAST_12H', in_progress: false
      },
      budget: {
        window_h: 72,
        tides: [
          { tide_index: 0, start_at: '2026-12-02T02:00:00Z', end_at: '2026-12-02T07:00:00Z', duration_min: 300, astronomical_min: 270, weather_added_min: 30, uncertainty_min: 62 },
          { tide_index: 1, start_at: '2026-12-02T14:30:00Z', end_at: '2026-12-02T19:30:00Z', duration_min: 300, astronomical_min: 270, weather_added_min: 30, uncertainty_min: 62 },
          { tide_index: 2, start_at: '2026-12-03T03:00:00Z', end_at: '2026-12-03T07:30:00Z', duration_min: 270, astronomical_min: 240, weather_added_min: 30, uncertainty_min: 62 },
          { tide_index: 3, start_at: '2026-12-03T15:30:00Z', end_at: '2026-12-03T20:00:00Z', duration_min: 270, astronomical_min: 240, weather_added_min: 30, uncertainty_min: 62 }
        ],
        days: [
          { day_index: 0, date: '2026-12-01', label: 'Today', astronomical_lock_h: 4.5, weather_added_lock_h: 0.5, total_lock_h: 5.0, storm_range_low_h: 4.5, storm_range_high_h: 5.5 },
          { day_index: 1, date: '2026-12-02', label: 'Tomorrow', astronomical_lock_h: 4.5, weather_added_lock_h: 0.5, total_lock_h: 5.0, storm_range_low_h: 4.5, storm_range_high_h: 6.0 },
          { day_index: 2, date: '2026-12-03', label: 'Day 3', astronomical_lock_h: 8.0, weather_added_lock_h: 1.0, total_lock_h: 9.0, storm_range_low_h: 8.0, storm_range_high_h: 10.5 }
        ],
        astronomical_lock_h: 17,
        weather_added_lock_h: 2,
        total_lock_h: 19,
        total_lock_48h: 10,
        gravity_discharge_h: 53,
        tide_range_trend: 'BUILDING_TO_SPRINGS',
        data_source: 'POL45_PLUS_OPEN_METEO',
        attribution: 'Weather-adjusted surge from Open-Meteo.com (CC BY 4.0); astronomical tide from EA/NTSLF (OGL v3.0).',
        storm_tail: { widened: true, extra_uncertainty_h: 1.5, reason: 'Surge tail in 12h weather forecast' }
      },
      compound_overtopping_setup: {
        flag: false, met_count: 2, data_complete: true, advisory_only: true,
        conditions: [
          {
            id: 'high_antecedent_storage', met: true, window_h: null, observed_value: 3, threshold_value: 2, unit: 'stations',
            threshold_source: 'STATION_REGISTRY', data_source: 'EA_TELEMETRY',
            evidence: [
              { id: 'E9094', value: 3.1, unit: 'mAOD', reference_value: 3.0, met: true },
              { id: '52127', value: 5.85, unit: 'mAOD', reference_value: 5.8, met: true },
              { id: '52118', value: 7.05, unit: 'mAOD', reference_value: 7.0, met: true }
            ]
          },
          {
            id: 'heavy_catchment_rainfall_forecast', met: true, window_h: 48, observed_value: 38, threshold_value: 25, unit: 'mm',
            threshold_source: 'ENGINE_CONSTANT_PROPOSED', data_source: 'OPEN_METEO',
            evidence: [
              { id: 'tone_upland', value: 38, unit: 'mm', reference_value: 25, met: true },
              { id: 'parrett_upland', value: 31, unit: 'mm', reference_value: 25, met: true }
            ]
          },
          {
            id: 'restricted_tidal_exit', met: false, window_h: 48, observed_value: 10, threshold_value: 16.5, unit: 'h',
            threshold_source: 'ENGINE_CONSTANT_PROPOSED', data_source: 'POL45_PLUS_OPEN_METEO', evidence: []
          }
        ],
        provenance_text: 'Inferred from moor and tide stage; advisory only, not an EA warning.'
      },
      constants_version: '2.9.0-ioc5y-1'
    },
    ksd_tidal_ratchet: {
      generated_at: '2026-12-01T20:00:00Z',
      non_draining_tolerance_m: 0.05,
      baseline_capture: { status: 'CAPTURED', cycles_captured: 3, min_cycles_required: 3, first_cycle_at: '2026-12-01T00:00:00Z' },
      consensus_trend: 'RATCHETING_UP',
      consensus_reason: 'Both E9094 and E9531 have failed to drain downward for 2 cycles.',
      cycles: [c0, c1, c2],
      summary: [
        { station_id: 'E9094', consecutive_non_draining_cycles: 2, latest_dh_ebb_m: 0.2, trend: 'RATCHETING_UP' },
        { station_id: 'E9531', consecutive_non_draining_cycles: 2, latest_dh_ebb_m: 0.2, trend: 'RATCHETING_UP' }
      ],
      provenance_text: 'Ebb floors are the lowest EA stage readings between lock windows.'
    }
  };
}

test('nominal tidal_intelligence block passes (including 72h budget + 48h cross-check)', () => {
  const r = validateTidalIntelligence(makeNominal());
  assert.deepEqual(r.errors, []);
});

test('null sections are valid (graceful degradation)', () => {
  const r = validateTidalIntelligence({
    schema_version: '2.9.0', generated_at: '2026-12-01T20:00:00Z',
    coastal_nowcast: null, dunball_tide_lock: null, ksd_tidal_ratchet: null
  });
  assert.deepEqual(r.errors, []);
});

test('Hookbridge 52118 is rejected anywhere in coastal_nowcast', () => {
  const b = makeNominal();
  b.coastal_nowcast.targets[1].station_id = '52118';
  assert.equal(validateTidalIntelligence(b).valid, false);
  const c = makeNominal();
  c.coastal_nowcast.reference.provenance_text = 'includes 52118';
  assert.ok(validateTidalIntelligence(c).errors.some((e) => e.includes('52118')));
});

test('Hookbridge 52118 observed stage is allowed as antecedent-storage evidence only', () => {
  const b = makeNominal();
  assert.ok(b.dunball_tide_lock.compound_overtopping_setup.conditions[0].evidence.some((e) => e.id === '52118'));
  assert.deepEqual(validateTidalIntelligence(b).errors, []);
  const c = makeOpenMeteoCompat();
  c.dunball_tide_lock.compound_overtopping_setup.conditions[1].evidence[0].id = '52118';
  assert.equal(validateTidalIntelligence(c).valid, false);
});

test('discharge/volume keys are banned (RULE-CALC-01)', () => {
  for (const key of ['cumecs', 'discharge', 'volume', 'velocity', 'gate_opening']) {
    const b = makeNominal();
    b.dunball_tide_lock[key] = 1;
    assert.equal(validateTidalIntelligence(b).valid, false, key);
  }
});

test('no new canonical statuses: lock status limited to DISCHARGING/TIDE_LOCKED', () => {
  const b = makeNominal();
  b.dunball_tide_lock.status = 'TIDE_LOCK_COMPOUND_SQUEEZE';
  assert.equal(validateTidalIntelligence(b).valid, false);
});

test('compound flag consistency, advisory-only, and evidence.met===null -> cond.met===null', () => {
  const b = makeNominal();
  b.dunball_tide_lock.compound_overtopping_setup.flag = true;
  assert.ok(validateTidalIntelligence(b).errors.some((e) => e.includes('flag must be true iff')));

  const c = makeNominal();
  c.dunball_tide_lock.compound_overtopping_setup.advisory_only = false;
  assert.equal(validateTidalIntelligence(c).valid, false);

  const d = makeNominal();
  const cs = d.dunball_tide_lock.compound_overtopping_setup;
  cs.conditions[2].met = null; cs.conditions[2].observed_value = null; cs.data_complete = false;
  assert.deepEqual(validateTidalIntelligence(d).errors, []);
  cs.flag = true;
  assert.equal(validateTidalIntelligence(d).valid, false);

  // Edge case: evidence.met === null MUST force cond.met === null
  const e = makeNominal();
  const c0 = e.dunball_tide_lock.compound_overtopping_setup.conditions[0];
  c0.evidence[2].met = null;
  c0.evidence[2].value = null;
  assert.equal(validateTidalIntelligence(e).valid, false); // c0.met is still true
  c0.met = null;
  e.dunball_tide_lock.compound_overtopping_setup.met_count = 0;
  e.dunball_tide_lock.compound_overtopping_setup.data_complete = false;
  assert.deepEqual(validateTidalIntelligence(e).errors, []);
});

test('all three conditions met => flag true is valid (legacy OPEN_METEO mode)', () => {
  const b = makeOpenMeteoCompat();
  const cs = b.dunball_tide_lock.compound_overtopping_setup;
  cs.conditions[2].met = true; cs.conditions[2].threshold_value = 9; cs.met_count = 3; cs.flag = true;
  assert.deepEqual(validateTidalIntelligence(b).errors, []);
});

test('compound conditions: canonical 48h rainfall scalar rule, ids, units, and total_lock_48h cross-check', () => {
  const a = makeNominal();
  a.dunball_tide_lock.compound_overtopping_setup.conditions[0].observed_value = 1;
  assert.equal(validateTidalIntelligence(a).valid, false);

  const b = makeOpenMeteoCompat();
  b.dunball_tide_lock.compound_overtopping_setup.conditions[1].window_h = null;
  assert.equal(validateTidalIntelligence(b).valid, false); // must be 48

  const b2 = makeOpenMeteoCompat();
  b2.dunball_tide_lock.compound_overtopping_setup.conditions[1].observed_value = 34.5; // mean instead of max 38
  assert.equal(validateTidalIntelligence(b2).valid, false);

  const c = makeNominal();
  c.dunball_tide_lock.compound_overtopping_setup.conditions[2].observed_value = 12;
  assert.equal(validateTidalIntelligence(c).valid, false); // must equal budget.total_lock_48h (9) even when window_h=72

  const d = makeOpenMeteoCompat();
  d.dunball_tide_lock.compound_overtopping_setup.conditions[1].threshold_value = 50;
  assert.equal(validateTidalIntelligence(d).valid, false);
});

test('nowcast: elevated gate, lead_min consistency, band ordering, and Hinkley failover', () => {
  const a = makeNominal();
  a.coastal_nowcast.phase = 'AWAITING_PEAK';
  assert.equal(validateTidalIntelligence(a).valid, false); // elevated=true + targets non-empty

  const e = makeNominal();
  e.coastal_nowcast.elevated = false;
  assert.equal(validateTidalIntelligence(e).valid, false); // threshold IS met (6.35 >= 6.3)

  const leadBad = makeNominal();
  leadBad.coastal_nowcast.targets[0].lead_min = 40; // est_peak_at is 52 min after observed_peak_at
  assert.equal(validateTidalIntelligence(leadBad).valid, false);

  const b = makeNominal();
  b.coastal_nowcast.targets[0].band_high_mAOD = 5.0;
  assert.equal(validateTidalIntelligence(b).valid, false);

  const c = makeNominal();
  c.coastal_nowcast.reference.mode = 'FAILOVER';
  assert.equal(validateTidalIntelligence(c).valid, false);
  c.coastal_nowcast.reference.active_station_id = 'E72439';
  c.coastal_nowcast.reference.primary_health = 'FLATLINE';
  assert.deepEqual(validateTidalIntelligence(c).errors, []);
});

test('lock window duration_uncertainty_min and budget days[] + Open-Meteo attribution compatibility', () => {
  const a = makeNominal();
  a.dunball_tide_lock.next_lock.duration_min = 120;
  assert.equal(validateTidalIntelligence(a).valid, false);

  const du = makeNominal();
  du.dunball_tide_lock.next_lock.duration_uncertainty_min = 200; // > start + end
  assert.equal(validateTidalIntelligence(du).valid, false);

  const b = makeNominal();
  b.dunball_tide_lock.budget.days[2].total_lock_h = 12; // sums no longer match total_lock_h
  assert.equal(validateTidalIntelligence(b).valid, false);

  const c = makeOpenMeteoCompat();
  assert.deepEqual(validateTidalIntelligence(c).errors, []);
  c.dunball_tide_lock.budget.attribution = 'Tide gauge estimates.'; // missing Open-Meteo CC BY 4.0
  assert.equal(validateTidalIntelligence(c).valid, false);

  const d = makeNominal();
  d.dunball_tide_lock.status = 'TIDE_LOCKED';
  assert.equal(validateTidalIntelligence(d).valid, false);
});

test('v2.9.0 POL45_ASTRONOMICAL_ONLY rules: pure OGL v3.0, zero weather lock, deferred rainfall, watch_active, 0-lock neap budget', () => {
  // 1. Rejects Open-Meteo mention in attribution when POL45_ASTRONOMICAL_ONLY
  const omAttr = makeAstronomicalV290();
  omAttr.dunball_tide_lock.budget.attribution = 'Open-Meteo and EA OGL v3.0';
  assert.equal(validateTidalIntelligence(omAttr).valid, false);

  // 2. Rejects missing OGL v3.0 in attribution when POL45_ASTRONOMICAL_ONLY
  const noOgl = makeAstronomicalV290();
  noOgl.dunball_tide_lock.budget.attribution = 'Astronomical tide predictions alone.';
  assert.equal(validateTidalIntelligence(noOgl).valid, false);

  // 3. Rejects non-zero weather_added_lock_h, tides[].weather_added_min, or days[].weather_added_lock_h
  const wxBudget = makeAstronomicalV290();
  wxBudget.dunball_tide_lock.budget.weather_added_lock_h = 0.5;
  wxBudget.dunball_tide_lock.budget.total_lock_h = 17.5;
  assert.equal(validateTidalIntelligence(wxBudget).valid, false);

  const wxTide = makeAstronomicalV290();
  wxTide.dunball_tide_lock.budget.tides[0].weather_added_min = 10;
  assert.equal(validateTidalIntelligence(wxTide).valid, false);

  const wxDay = makeAstronomicalV290();
  wxDay.dunball_tide_lock.budget.days[0].weather_added_lock_h = 0.5;
  wxDay.dunball_tide_lock.budget.days[0].total_lock_h = 5.0;
  assert.equal(validateTidalIntelligence(wxDay).valid, false);

  // 4. Rejects restricted_tidal_exit.data_source !== budget.data_source
  const dsMismatch = makeAstronomicalV290();
  dsMismatch.dunball_tide_lock.compound_overtopping_setup.conditions[2].data_source = 'POL45_PLUS_OPEN_METEO';
  assert.equal(validateTidalIntelligence(dsMismatch).valid, false);

  // 5. watch_active valid true/false & rejects disagreement
  const wTrue = makeAstronomicalV290();
  const csTrue = wTrue.dunball_tide_lock.compound_overtopping_setup;
  csTrue.conditions[2].threshold_value = 9.0;
  csTrue.conditions[2].met = true;
  csTrue.met_count = 2;
  csTrue.watch_active = true;
  assert.deepEqual(validateTidalIntelligence(wTrue).errors, []);

  csTrue.watch_active = false; // disagrees with ant.met && exit.met
  assert.equal(validateTidalIntelligence(wTrue).valid, false);

  // 6. Rejects DEFERRED_MET_OFFICE_DATAHUB having non-null met or observed_value
  const defNonNullMet = makeAstronomicalV290();
  defNonNullMet.dunball_tide_lock.compound_overtopping_setup.conditions[1].met = false;
  assert.equal(validateTidalIntelligence(defNonNullMet).valid, false);

  const defNonNullObs = makeAstronomicalV290();
  defNonNullObs.dunball_tide_lock.compound_overtopping_setup.conditions[1].observed_value = 12;
  assert.equal(validateTidalIntelligence(defNonNullObs).valid, false);

  // 7. Accepts neap 0-lock budget (tides: [], total_lock_h: 0, gravity_discharge_h: 72)
  const neap = makeAstronomicalV290();
  neap.dunball_tide_lock.next_lock = null;
  neap.dunball_tide_lock.budget.tides = [];
  neap.dunball_tide_lock.budget.days = [
    { day_index: 0, date: '2026-12-01', label: 'Today', astronomical_lock_h: 0, weather_added_lock_h: 0, total_lock_h: 0, storm_range_low_h: null, storm_range_high_h: null },
    { day_index: 1, date: '2026-12-02', label: 'Tomorrow', astronomical_lock_h: 0, weather_added_lock_h: 0, total_lock_h: 0, storm_range_low_h: null, storm_range_high_h: null },
    { day_index: 2, date: '2026-12-03', label: 'Thursday', astronomical_lock_h: 0, weather_added_lock_h: 0, total_lock_h: 0, storm_range_low_h: null, storm_range_high_h: null }
  ];
  neap.dunball_tide_lock.budget.astronomical_lock_h = 0;
  neap.dunball_tide_lock.budget.total_lock_h = 0;
  neap.dunball_tide_lock.budget.total_lock_48h = 0;
  neap.dunball_tide_lock.budget.gravity_discharge_h = 72;
  neap.dunball_tide_lock.budget.tide_range_trend = 'AT_NEAPS';
  neap.dunball_tide_lock.budget.storm_tail = { widened: false, extra_uncertainty_h: 0, reason: null };
  neap.dunball_tide_lock.compound_overtopping_setup.conditions[2].observed_value = 0;
  assert.deepEqual(validateTidalIntelligence(neap).errors, []);
});

test('ratchet deltas, streak counts, FLATLINE nulls, and UNCLEAR consensus', () => {
  const a = makeNominal();
  a.ksd_tidal_ratchet.cycles[2].stations[0].dh_ebb_m = -0.5;
  assert.equal(validateTidalIntelligence(a).valid, false);

  const b = makeNominal();
  b.ksd_tidal_ratchet.summary[0].consecutive_non_draining_cycles = 5;
  assert.equal(validateTidalIntelligence(b).valid, false);

  // FLATLINE must have null ebb_floor_mAOD and lock_peak_mAOD
  const f = makeNominal();
  f.ksd_tidal_ratchet.cycles[2].stations[1].quality = 'FLATLINE';
  assert.equal(validateTidalIntelligence(f).valid, false);
  f.ksd_tidal_ratchet.cycles[2].stations[1].ebb_floor_mAOD = null;
  f.ksd_tidal_ratchet.cycles[2].stations[1].lock_peak_mAOD = null;
  f.ksd_tidal_ratchet.cycles[2].stations[1].dh_ebb_m = null;
  f.ksd_tidal_ratchet.cycles[2].stations[1].dh_peak_m = null;
  f.ksd_tidal_ratchet.summary[1].consecutive_non_draining_cycles = 0;
  f.ksd_tidal_ratchet.summary[1].trend = 'INSUFFICIENT_DATA';
  assert.equal(validateTidalIntelligence(f).valid, false); // consensus_trend still RATCHETING_UP
  f.ksd_tidal_ratchet.consensus_trend = 'UNCLEAR';
  assert.deepEqual(validateTidalIntelligence(f).errors, []);

  // Cross-station disagreement => UNCLEAR
  const dis = makeNominal();
  dis.ksd_tidal_ratchet.summary[1].trend = 'DRAINING';
  assert.equal(validateTidalIntelligence(dis).valid, false);
  dis.ksd_tidal_ratchet.consensus_trend = 'UNCLEAR';
  assert.deepEqual(validateTidalIntelligence(dis).errors, []);

  const c = makeNominal();
  c.ksd_tidal_ratchet.baseline_capture.status = 'PENDING_BACKFILL';
  assert.equal(validateTidalIntelligence(c).valid, false);
});

test('parity helper: deep-equal blocks and is_tide_locked agreement', () => {
  const ti = makeNominal();
  const status = { global_status: { is_tide_locked: false }, tidal_intelligence: ti };
  const topo = { tidal_intelligence: clone(ti) };
  assert.deepEqual(assertTidalIntelligenceParity(status, topo).errors, []);
  topo.tidal_intelligence.generated_at = '2026-12-01T20:01:00Z';
  assert.equal(assertTidalIntelligenceParity(status, topo).valid, false);
  const bad = { global_status: { is_tide_locked: true }, tidal_intelligence: ti };
  assert.equal(assertTidalIntelligenceParity(bad, { tidal_intelligence: ti }).valid, false);
});

test('endpoint validators run the block checks when present and tolerate absence', () => {
  const ti = makeNominal();
  ti.dunball_tide_lock.gate_opening = 3;
  const s = validateApiStatusPayload({ tidal_intelligence: ti });
  assert.ok(s.errors.some((e) => e.includes('api_status.tidal_intelligence')));
  const t = validateApiTopologyPayload({ tidal_intelligence: ti });
  assert.ok(t.errors.some((e) => e.includes('api_topology.tidal_intelligence')));
  const none = validateApiTopologyPayload({ status: 'ok', catchment_id: 'x', updated_at: '2026-12-01T20:00:00Z', chains: [{ id: 'a', name: 'a', direction: 'd', nodes: ['n'] }] });
  assert.deepEqual(none.errors, []);
});
