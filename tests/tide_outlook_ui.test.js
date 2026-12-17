import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  renderTideWatchStrip,
  mountTideWatchStrip,
  renderTideOutlookPanel,
  renderRatchetSparkline,
  formatClockHHMM
} from '../src/js/modules/tide_outlook_ui.js';
import { JARGON_DEFINITIONS } from '../src/js/jargon_popover.js';
import { validateTidalIntelligence } from '../src/js/contracts/index.js';

const BANNED_UI_TERMS = [
  'Head Differential',
  'Level Difference',
  'Tidal Outfall Hydrostatics',
  'SURGE SEALED',
  'reverse hydrostatic pressure',
  'SAMPLE DATA',
  'v2.9.0',
  'Open-Meteo'
];

function makeStateFixture(mode = 'A') {
  const isB = mode === 'B';
  const isC = mode === 'C';
  const isUnclear = mode === 'UNCLEAR';
  const isInsufficient = mode === 'INSUFFICIENT_DATA';

  const days = isB
    ? [
        { day_index: 0, date: '2026-12-03', label: 'Today', astronomical_lock_h: 7.6, weather_added_lock_h: 0, total_lock_h: 7.6, storm_range_low_h: null, storm_range_high_h: null },
        { day_index: 1, date: '2026-12-04', label: 'Tomorrow', astronomical_lock_h: 7.8, weather_added_lock_h: 0, total_lock_h: 7.8, storm_range_low_h: null, storm_range_high_h: null },
        { day_index: 2, date: '2026-12-05', label: 'Saturday', astronomical_lock_h: 7.2, weather_added_lock_h: 0, total_lock_h: 7.2, storm_range_low_h: null, storm_range_high_h: null }
      ]
    : [
        { day_index: 0, date: '2026-12-03', label: 'Today', astronomical_lock_h: 6.0, weather_added_lock_h: 0, total_lock_h: 6.0, storm_range_low_h: null, storm_range_high_h: null },
        { day_index: 1, date: '2026-12-04', label: 'Tomorrow', astronomical_lock_h: 5.8, weather_added_lock_h: 0, total_lock_h: 5.8, storm_range_low_h: null, storm_range_high_h: null },
        { day_index: 2, date: '2026-12-05', label: 'Saturday', astronomical_lock_h: 5.5, weather_added_lock_h: 0, total_lock_h: 5.5, storm_range_low_h: null, storm_range_high_h: null }
      ];

  const tides = [];
  days.forEach((d, dayIdx) => {
    const dayMin = Math.round(d.total_lock_h * 60);
    const dur1 = Math.floor(dayMin / 2);
    const dur2 = dayMin - dur1;
    [dur1, dur2].forEach((dur, halfIdx) => {
      const startAt = `${d.date}T${halfIdx === 0 ? '06:00:00.000Z' : '18:00:00.000Z'}`;
      const endAt = new Date(Date.parse(startAt) + dur * 60000).toISOString();
      tides.push({
        tide_index: dayIdx * 2 + halfIdx,
        start_at: startAt,
        end_at: endAt,
        duration_min: dur,
        astronomical_min: dur,
        weather_added_min: 0,
        uncertainty_min: 30
      });
    });
  });

  const e9094Floors = isB ? [2.91, 3.02, 3.10, 3.25] : (isUnclear ? [2.95, 2.98, 2.96, 2.90] : [3.02, 3.01, 2.88, 2.74]);
  const e9531Floors = isB ? [2.65, 2.76, 2.86, 2.97] : (isUnclear ? [2.65, 2.68, 2.70, 2.74] : [2.85, 2.78, 2.68, 2.58]);
  const makeStationCycle = (stationId, arr, idx) => {
    const v = arr[idx];
    const prev = idx > 0 ? arr[idx - 1] : null;
    const pk = Number((v + 0.12).toFixed(2));
    const prevPk = prev !== null ? Number((prev + 0.12).toFixed(2)) : null;
    return {
      station_id: stationId,
      ebb_floor_mAOD: v,
      ebb_floor_at: `2026-12-0${idx + 1}T12:00:00.000Z`,
      dh_ebb_m: prev === null ? null : Number((v - prev).toFixed(3)),
      lock_peak_mAOD: pk,
      lock_peak_at: `2026-12-0${idx + 1}T08:30:00.000Z`,
      dh_peak_m: prevPk === null ? null : Number((pk - prevPk).toFixed(3)),
      quality: 'OK'
    };
  };

  return {
    schema_version: '2.9.0',
    generated_at: '2026-12-03T19:15:00.000Z',
    coastal_nowcast: {
      phase: isB ? 'PEAK_DETECTED' : 'IDLE',
      generated_at: '2026-12-03T19:15:00.000Z',
      expires_at: '2026-12-03T20:13:00.000Z',
      elevated: isB,
      elevated_reason: isB ? 'Dunball estimated sea peak reaches or exceeds 6.30 m AOD' : null,
      elevated_threshold: isB
        ? {
            station_id: '52163',
            metric: 'STAGE_MAOD',
            observed_value: 6.35,
            threshold_value: 6.30,
            unit: 'mAOD',
            threshold_source: 'TIDAL_CONSTANTS'
          }
        : null,
      reference: {
        active_station_id: isC ? 'E72439' : '52106',
        mode: isC ? 'FAILOVER' : 'PRIMARY',
        primary_station_id: '52106',
        failover_station_id: 'E72439',
        primary_health: isC ? 'STALE' : 'OK',
        primary_last_good_at: isC ? '2026-12-03T16:15:00.000Z' : '2026-12-03T19:15:00.000Z',
        failover_health: 'OK',
        provenance_text: isC
          ? 'Hinkley Point (52106) is not updating; using Ilfracombe (E72439) backup coastal gauge.'
          : 'Hinkley Point (EA 52106) is the active coastal reference.'
      },
      ilfracombe: {
        station_id: 'E72439',
        health: 'OK',
        latest_stage_mAOD: isB ? 4.48 : 1.15,
        latest_at: '2026-12-03T19:15:00.000Z',
        observed_peak_mAOD: isB ? 4.56 : null,
        observed_peak_at: isB ? '2026-12-03T18:43:00.000Z' : null
      },
      targets: isB
        ? [
            {
              station_id: '52163',
              name: 'Dunball Tidal Parrett',
              est_peak_mAOD: 6.35,
              est_peak_at: '2026-12-03T19:35:00.000Z',
              lead_min: 52,
              band_low_mAOD: 6.16,
              band_high_mAOD: 6.54,
              band_half_width_m: 0.19,
              band_basis: 'P95_WINTER',
              clearance_to_alert_m: -0.15
            }
          ]
        : [],
      constants_version: '2.9.0-ioc5y-2'
    },
    dunball_tide_lock: {
      asset_type: 'tidal_gate',
      asset_id: 'dunball_outfall',
      status: isB ? 'TIDE_LOCKED' : 'DISCHARGING',
      generated_at: '2026-12-03T19:15:00.000Z',
      next_lock: isB
        ? {
            start_at: '2026-12-03T18:40:00.000Z',
            end_at: '2026-12-03T22:05:00.000Z',
            duration_min: 205,
            start_uncertainty_min: 54,
            end_uncertainty_min: 63,
            duration_uncertainty_min: 63,
            basis: 'COASTAL_NOWCAST',
            in_progress: true
          }
        : {
            start_at: '2026-12-03T21:10:00.000Z',
            end_at: '2026-12-03T23:05:00.000Z',
            duration_min: 115,
            start_uncertainty_min: 18,
            end_uncertainty_min: 24,
            duration_uncertainty_min: 26,
            basis: 'ASTRONOMICAL_ONLY',
            in_progress: false
          },
      budget: {
        window_h: 72,
        tides,
        days,
        astronomical_lock_h: isB ? 22.6 : 17.3,
        weather_added_lock_h: 0,
        total_lock_h: isB ? 22.6 : 17.3,
        total_lock_48h: isB ? 15.4 : 11.8,
        gravity_discharge_h: isB ? 49.4 : 54.7,
        tide_range_trend: isB ? 'BUILDING_TO_SPRINGS' : 'EASING_TO_NEAPS',
        data_source: 'POL45_ASTRONOMICAL_ONLY',
        attribution: 'Estimated from astronomical tides alone (UK National Tide Gauge Network, EA / NTSLF / BODC, OGL v3.0).',
        storm_tail: { widened: false, extra_uncertainty_h: 0, reason: null }
      },
      compound_overtopping_setup: {
        flag: false,
        met_count: isB ? 2 : 0,
        data_complete: false,
        advisory_only: true,
        watch_active: isB,
        conditions: [
          {
            id: 'high_antecedent_storage',
            met: isB,
            window_h: null,
            observed_value: isB ? 3 : 0,
            threshold_value: 2,
            unit: 'stations',
            threshold_source: 'ENGINE_CONSTANT_PROPOSED',
            data_source: 'EA_TELEMETRY',
            evidence: [
              { id: 'E9094', value: isB ? 3.25 : 2.74, unit: 'mAOD', reference_value: 3.00, met: isB },
              { id: '52127', value: isB ? 5.92 : 4.47, unit: 'mAOD', reference_value: 5.80, met: isB },
              { id: '52118', value: isB ? 7.32 : 4.50, unit: 'mAOD', reference_value: 7.15, met: isB }
            ]
          },
          {
            id: 'heavy_catchment_rainfall_forecast',
            met: null,
            window_h: 48,
            observed_value: null,
            threshold_value: 25,
            unit: 'mm',
            threshold_source: 'TIDAL_CONSTANTS',
            data_source: 'DEFERRED_MET_OFFICE_DATAHUB',
            evidence: []
          },
          {
            id: 'restricted_tidal_exit',
            met: isB,
            window_h: 48,
            observed_value: isB ? 15.4 : 11.8,
            threshold_value: 15.0,
            unit: 'h',
            threshold_source: 'TIDAL_CONSTANTS',
            data_source: 'POL45_ASTRONOMICAL_ONLY',
            evidence: []
          }
        ],
        provenance_text: 'Inferred from moor and tide stage; advisory only, not an official Environment Agency warning.'
      },
      constants_version: '2.9.0-ioc5y-2'
    },
    ksd_tidal_ratchet: isInsufficient
      ? {
          generated_at: '2026-12-03T19:15:00.000Z',
          non_draining_tolerance_m: 0.05,
          baseline_capture: { status: 'PENDING_BACKFILL', cycles_captured: 1, min_cycles_required: 3, first_cycle_at: '2026-12-03T06:00:00.000Z' },
          consensus_trend: 'INSUFFICIENT_DATA',
          consensus_reason: 'Collected 1 of 3 cycles.',
          cycles: [
            {
              cycle_index: 0,
              lock_close_at: '2026-12-03T06:00:00.000Z',
              lock_open_at: '2026-12-03T08:00:00.000Z',
              observed_lock_min: 120,
              astronomical_lock_min: 115,
              lock_excess_min: 5,
              stations: [
                { station_id: 'E9094', ebb_floor_mAOD: 2.91, ebb_floor_at: '2026-12-03T11:30:00.000Z', dh_ebb_m: null, lock_peak_mAOD: 3.10, lock_peak_at: '2026-12-03T08:00:00.000Z', dh_peak_m: null, quality: 'OK' },
                { station_id: 'E9531', ebb_floor_mAOD: 2.65, ebb_floor_at: '2026-12-03T11:30:00.000Z', dh_ebb_m: null, lock_peak_mAOD: 2.77, lock_peak_at: '2026-12-03T08:00:00.000Z', dh_peak_m: null, quality: 'OK' }
              ]
            }
          ],
          summary: [
            { station_id: 'E9094', consecutive_non_draining_cycles: 0, latest_dh_ebb_m: null, trend: 'INSUFFICIENT_DATA' },
            { station_id: 'E9531', consecutive_non_draining_cycles: 0, latest_dh_ebb_m: null, trend: 'INSUFFICIENT_DATA' }
          ],
          provenance_text: 'Measured E9094 and E9531 stages.'
        }
      : {
          generated_at: '2026-12-03T19:15:00.000Z',
          non_draining_tolerance_m: 0.05,
          baseline_capture: { status: 'CAPTURED', cycles_captured: 4, min_cycles_required: 3, first_cycle_at: '2026-12-02T00:00:00.000Z' },
          consensus_trend: isUnclear ? 'UNCLEAR' : (isB ? 'RATCHETING_UP' : 'DRAINING'),
          consensus_reason: isUnclear ? 'Dunball (E9094) and Bradney (E9531) disagreed on the latest tide (-0.06 m vs +0.04 m).' : null,
          cycles: e9094Floors.map((_, idx) => ({
            cycle_index: idx,
            lock_close_at: `2026-12-0${idx + 1}T06:00:00.000Z`,
            lock_open_at: `2026-12-0${idx + 1}T08:30:00.000Z`,
            observed_lock_min: 150,
            astronomical_lock_min: 145,
            lock_excess_min: 5,
            stations: [
              makeStationCycle('E9094', e9094Floors, idx),
              makeStationCycle('E9531', e9531Floors, idx)
            ]
          })),
          summary: [
            {
              station_id: 'E9094',
              consecutive_non_draining_cycles: isB ? 3 : 0,
              latest_dh_ebb_m: isUnclear ? -0.06 : (isB ? 0.15 : -0.14),
              trend: isB ? 'RATCHETING_UP' : 'DRAINING'
            },
            {
              station_id: 'E9531',
              consecutive_non_draining_cycles: isB ? 3 : (isUnclear ? 1 : 0),
              latest_dh_ebb_m: isUnclear ? 0.04 : (isB ? 0.11 : -0.10),
              trend: isUnclear ? 'HOLDING' : (isB ? 'RATCHETING_UP' : 'DRAINING')
            }
          ],
          provenance_text: 'Measured E9094 and E9531 stages.'
        }
  };
}

function assertNoBannedCopy(html, contextLabel) {
  for (const term of BANNED_UI_TERMS) {
    assert.equal(
      html.toLowerCase().includes(term.toLowerCase()),
      false,
      `${contextLabel} must NOT contain banned copy "${term}"`
    );
  }
  assert.equal(/\b(defense|defenses|armored)\b/i.test(html), false, `${contextLabel} must use British English`);
  assert.equal(html.includes('NaN'), false, `${contextLabel} must never emit NaN`);
}

test('formatClockHHMM formats UTC ISO strings into UK HH:MM and degrades safely', () => {
  assert.equal(formatClockHHMM('2026-12-03T19:35:00.000Z'), '19:35');
  assert.equal(formatClockHHMM(null), '--:--');
  assert.equal(formatClockHHMM('not-a-date'), '--:--');
});

test('renderTideWatchStrip covers T1, T2, T3, T1+T3, and hidden nominal State A', () => {
  // State A: inactive -> ''
  assert.equal(renderTideWatchStrip(makeStateFixture('A')), '');
  assert.equal(renderTideWatchStrip(null), '');

  // T1 only (watch active, nowcast IDLE)
  const t1Only = makeStateFixture('B');
  t1Only.coastal_nowcast.phase = 'IDLE';
  t1Only.coastal_nowcast.elevated = false;
  const htmlT1 = renderTideWatchStrip(t1Only);
  assert.ok(htmlT1.includes('tide-watch-strip-amber'));
  assert.ok(htmlT1.includes('WATER ALREADY HIGH &amp; LONG TIDAL CLOSURES AHEAD'));
  assert.ok(htmlT1.includes('href="topology.html?station=52163"'));
  assert.ok(htmlT1.includes('Dunball details →'));
  assertNoBannedCopy(htmlT1, 'T1 strip');

  // T2 only (elevated nowcast, watch inactive)
  const t2Only = makeStateFixture('B');
  t2Only.dunball_tide_lock.compound_overtopping_setup.watch_active = false;
  const htmlT2 = renderTideWatchStrip(t2Only);
  assert.ok(htmlT2.includes('HIGH SEA PEAK EXPECTED ABOUT 19:35'));
  assert.ok(htmlT2.includes('≈ 6.35 m AOD ± 0.19 m at Dunball, from the Ilfracombe gauge (E72439). This is an estimate, not an official flood warning.'));
  assertNoBannedCopy(htmlT2, 'T2 strip');

  // T3 only (failover active, State C)
  const htmlT3 = renderTideWatchStrip(makeStateFixture('C'));
  assert.ok(htmlT3.includes('tide-watch-strip-failover'));
  assert.ok(htmlT3.includes('USING BACKUP COAST GAUGE'));
  assert.ok(htmlT3.includes("Hinkley Point (52106) isn&#39;t updating. Dunball estimates now use Ilfracombe (E72439)."));
  assertNoBannedCopy(htmlT3, 'T3 strip');

  // T1 + T3 combined + button CTA mode
  const t1T3 = makeStateFixture('C');
  t1T3.dunball_tide_lock.compound_overtopping_setup.watch_active = true;
  const htmlT1T3 = renderTideWatchStrip(t1T3, { useButton: true });
  assert.ok(htmlT1T3.includes('tide-watch-strip-amber'));
  assert.ok(htmlT1T3.includes('BACKUP GAUGE: Ilfracombe (E72439)'));
  assert.ok(htmlT1T3.includes('data-action="inspect-dunball"'));
  assertNoBannedCopy(htmlT1T3, 'T1+T3 strip');
});

test('mountTideWatchStrip toggles .hidden and wires inspect-dunball callback', () => {
  let clicked = 0;
  const classes = new Set(['hidden']);
  const listeners = {};
  const fakeBtn = {
    addEventListener(ev, fn) { listeners[ev] = fn; }
  };
  const fakeMount = {
    innerHTML: '',
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c)
    },
    querySelector: (sel) => (sel === '[data-action="inspect-dunball"]' ? fakeBtn : null)
  };

  mountTideWatchStrip(fakeMount, makeStateFixture('C'), {
    onInspectDunball: () => { clicked += 1; }
  });
  assert.equal(classes.has('hidden'), false);
  assert.ok(fakeMount.innerHTML.includes('USING BACKUP COAST GAUGE'));
  listeners.click({ preventDefault() {} });
  assert.equal(clicked, 1);

  mountTideWatchStrip(fakeMount, makeStateFixture('A'));
  assert.equal(classes.has('hidden'), true);
  assert.equal(fakeMount.innerHTML, '');
});

test('renderTideOutlookPanel renders States A, B, C, UNCLEAR, INSUFFICIENT_DATA, unavailable, and expired nowcast', () => {
  // State A (Desktop Dashboard)
  const htmlA = renderTideOutlookPanel(makeStateFixture('A'), { mode: 'dashboard', isMobile: false });
  assert.ok(htmlA.includes('TIDAL CLOSURE OUTLOOK'));
  assert.ok(htmlA.includes('≈ ESTIMATE'));
  assert.ok(htmlA.includes('data-term="Tidal Closure Outlook"'));
  assert.ok(htmlA.includes('NEXT CLOSURE BY TIDE'));
  assert.ok(htmlA.includes('Starts about 21:10'));
  assert.ok(htmlA.includes('Reopens about 23:05'));

  // Imminent rising-tide closure (DISCHARGING with start_at <= generated_at) renders "Closing soon"
  const imminentFixture = makeStateFixture('A');
  imminentFixture.dunball_tide_lock.generated_at = '2026-12-03T21:20:00.000Z';
  const htmlAImminent = renderTideOutlookPanel(imminentFixture, { mode: 'dashboard', isMobile: false });
  assert.ok(htmlAImminent.includes('Closing soon (est. 21:10)'), 'Imminent discharging closure must render Closing soon instead of past Starts about');
  assert.ok(!htmlAImminent.includes('Starts about 21:10'));
  assert.ok(htmlA.includes('▼ DRAINING'));
  assert.ok(htmlA.includes('Lowest drain level fell 0.28 m over the last 4 tides (3.02 → 2.74 mAOD).'));
  assert.ok(htmlA.includes('tide-ratchet-svg'));
  assert.ok(htmlA.includes('HOURS CLOSED BY TIDE, NEXT 72H'));
  assert.ok(htmlA.includes('Total (72h): ≈ 17.3 h closed'));
  assert.ok(htmlA.includes('0–24h · Today'));
  assert.ok(htmlA.includes('24–48h · Tomorrow'));
  assert.ok(htmlA.includes('48–72h · Saturday'));
  assert.ok(htmlA.includes('Sea reference: Hinkley Point gauge (52106).'));
  assert.ok(!htmlA.includes('tide-budget-disclosure'), 'Desktop dashboard must render budget expanded');
  assert.ok(!htmlA.includes('WATCH FACTORS MET'), 'Dashboard mode must not render inspector Watch Factors sub-box');
  assertNoBannedCopy(htmlA, 'State A Dashboard');

  // State A (Mobile Dashboard -> collapsible <details>)
  const htmlAMobile = renderTideOutlookPanel(makeStateFixture('A'), { mode: 'dashboard', isMobile: true });
  assert.ok(htmlAMobile.includes('<details class="tide-budget-disclosure">'));
  assert.ok(htmlAMobile.includes('Next 72h tide-closure hours (≈ 17.3 h total)'));

  // State B (Inspector + Elevated Watch + Active Closure + Sea Peak Estimate)
  const htmlBInsp = renderTideOutlookPanel(makeStateFixture('B'), {
    mode: 'inspector',
    isMobile: false,
    nowMs: Date.parse('2026-12-03T19:15:00.000Z')
  });
  assert.ok(htmlBInsp.includes('SEA PEAK ESTIMATE'));
  assert.ok(htmlBInsp.includes('≈ 6.35 m AOD ± 0.19 m'));
  assert.ok(htmlBInsp.includes('around 19:35'));
  assert.ok(htmlBInsp.includes('Ilfracombe (E72439) peaked at 4.56 m AOD at 18:43.'));
  assert.ok(htmlBInsp.includes('CLOSED BY TIDE NOW'));
  assert.ok(htmlBInsp.includes('Closed since 18:40'));
  assert.ok(htmlBInsp.includes('Reopens about 22:05'));
  assert.ok(htmlBInsp.includes('Reopening time varies by up to ~1 hour in winter.'));
  assert.ok(htmlBInsp.includes('▲ NOT DRAINING'));
  assert.ok(htmlBInsp.includes('Lowest drain level rose for 3 tides in a row (+0.11, +0.08, +0.15 m).'));
  assert.ok(htmlBInsp.includes('2 OF 2 WATCH FACTORS MET (ADVISORY ONLY)'));
  assert.ok(htmlBInsp.includes('✓ WATER ALREADY HIGH · 3 of 3 gauges elevated'));
  assert.ok(htmlBInsp.includes('✓ LONG TIDAL CLOSURES AHEAD · ≈ 15.4 h in next 48 h'));
  assert.ok(!htmlBInsp.includes('Peak estimate expired'), 'Non-expired nowcast must not show expired badge');
  assertNoBannedCopy(htmlBInsp, 'State B Inspector');

  // State B Mobile Dashboard -> expanded (not collapsed in <details> when watchActive is true)
  const htmlBMobile = renderTideOutlookPanel(makeStateFixture('B'), { mode: 'dashboard', isMobile: true });
  assert.ok(!htmlBMobile.includes('<details class="tide-budget-disclosure">'), 'Elevated State B on mobile expands 3-day bars');

  // State B with expired nowcast -> stale badge rendered
  const htmlBExpired = renderTideOutlookPanel(makeStateFixture('B'), {
    mode: 'dashboard',
    isMobile: false,
    nowMs: Date.parse('2026-12-03T20:28:00.000Z')
  });
  assert.ok(htmlBExpired.includes('⚠️ Peak estimate expired (15m ago)'));

  // State C (Failover)
  const htmlC = renderTideOutlookPanel(makeStateFixture('C'), { mode: 'dashboard', isMobile: false });
  assert.ok(htmlC.includes('Based on backup gauge (E72439).'));
  assert.ok(htmlC.includes('↪ BACKUP GAUGE: Ilfracombe (E72439)'));
  assert.ok(htmlC.includes('Hinkley Point (52106) has stopped updating. Estimates now use the next gauge along the coast. Treat them with extra care.'));
  assertNoBannedCopy(htmlC, 'State C Dashboard');

  // UNCLEAR state
  const htmlUnclear = renderTideOutlookPanel(makeStateFixture('UNCLEAR'), { mode: 'dashboard' });
  assert.ok(htmlUnclear.includes('◆ UNCLEAR'));
  assert.ok(htmlUnclear.includes('Dunball (E9094) and Bradney (E9531) disagreed on the latest tide'));

  // INSUFFICIENT_DATA state -> omits SVG when < 2 points
  const insuffFixture = makeStateFixture('INSUFFICIENT_DATA');
  assert.equal(renderRatchetSparkline(insuffFixture.ksd_tidal_ratchet), '');
  const htmlInsuff = renderTideOutlookPanel(insuffFixture, { mode: 'dashboard' });
  assert.ok(htmlInsuff.includes('◆ COLLECTING BASELINE'));
  assert.ok(htmlInsuff.includes('Collected 1 of 3 tides needed to compare drain emptying.'));
  assert.ok(!htmlInsuff.includes('tide-ratchet-svg'));

  // Unavailable boundary
  const htmlUnavailable = renderTideOutlookPanel(null);
  assert.ok(htmlUnavailable.includes('tide-outlook-unavailable'));
  assert.ok(htmlUnavailable.includes('Tide outlook temporarily unavailable — live Dunball stage and door state remain active.'));
});

test('XSS escaping & JARGON_DEFINITIONS Tidal Closure Outlook entry', () => {
  const xssFixture = makeStateFixture('C');
  xssFixture.dunball_tide_lock.budget.days[2].label = '<script>alert(1)</script>';
  xssFixture.ksd_tidal_ratchet.consensus_trend = 'UNCLEAR';
  xssFixture.ksd_tidal_ratchet.consensus_reason = '<img src=x onerror=alert(2)>';
  xssFixture.ksd_tidal_ratchet.summary[0].latest_dh_ebb_m = null;
  xssFixture.dunball_tide_lock.budget.storm_tail = {
    widened: true,
    extra_uncertainty_h: 2.5,
    reason: '<svg onload=alert(3)>'
  };

  const html = renderTideOutlookPanel(xssFixture);
  assert.equal(html.includes('<script>'), false);
  assert.equal(html.includes('<img src=x'), false);
  assert.equal(html.includes('<svg onload'), false);
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(2)&gt;'));
  assert.ok(html.includes('&lt;svg onload=alert(3)&gt;'));

  // Jargon popover definition exists
  assert.ok(JARGON_DEFINITIONS['Tidal Closure Outlook']);
  assert.ok(JARGON_DEFINITIONS['Tidal Closure Outlook'].definition.includes('OGL v3.0'));

  // Source module itself has zero banned copy
  const moduleSrc = fs.readFileSync(path.resolve('src/js/modules/tide_outlook_ui.js'), 'utf8');
  assertNoBannedCopy(moduleSrc, 'tide_outlook_ui.js source');
});

test('State fixtures A, B, C satisfy tidal_intelligence schema contract', () => {
  for (const mode of ['A', 'B', 'C']) {
    const res = validateTidalIntelligence(makeStateFixture(mode));
    assert.equal(res.valid, true, `State ${mode} contract errors: ${res.errors.join('; ')}`);
  }
});

test('renderTideWatchStrip sanitizes unsafe targetHref schemes', () => {
  const fx = makeStateFixture('B');

  const jsSchemeHtml = renderTideWatchStrip(fx, { targetHref: 'javascript:alert(1)' });
  assert.ok(jsSchemeHtml.includes('href="topology.html?station=52163"'));
  assert.equal(jsSchemeHtml.includes('javascript:'), false);

  const dataSchemeHtml = renderTideWatchStrip(fx, { targetHref: 'data:text/html,<script>alert(1)</script>' });
  assert.ok(dataSchemeHtml.includes('href="topology.html?station=52163"'));
  assert.equal(dataSchemeHtml.includes('data:text/html'), false);

  const protoRelHtml = renderTideWatchStrip(fx, { targetHref: '//evil.example/phish' });
  assert.ok(protoRelHtml.includes('href="topology.html?station=52163"'));

  const validRelHtml = renderTideWatchStrip(fx, { targetHref: 'topology.html?station=E9094' });
  assert.ok(validRelHtml.includes('href="topology.html?station=E9094"'));
});

test('renderTideOutlookPanel & renderTideWatchStrip never emit NaN or Infinity on non-finite numeric fields', () => {
  const broken = makeStateFixture('B');
  broken.coastal_nowcast.targets[0].est_peak_mAOD = Number.NaN;
  broken.coastal_nowcast.targets[0].band_half_width_m = Number.POSITIVE_INFINITY;
  broken.coastal_nowcast.targets[0].lead_min = Number.NaN;
  broken.coastal_nowcast.ilfracombe.observed_peak_mAOD = Number.POSITIVE_INFINITY;
  broken.dunball_tide_lock.next_lock.duration_min = Number.NaN;
  broken.dunball_tide_lock.next_lock.start_uncertainty_min = Number.POSITIVE_INFINITY;
  broken.dunball_tide_lock.next_lock.end_uncertainty_min = Number.NaN;
  broken.dunball_tide_lock.next_lock.duration_uncertainty_min = Number.POSITIVE_INFINITY;
  broken.dunball_tide_lock.budget.total_lock_h = Number.NaN;
  broken.dunball_tide_lock.budget.total_lock_48h = Number.NaN;
  broken.dunball_tide_lock.budget.days[0].total_lock_h = Number.POSITIVE_INFINITY;
  broken.dunball_tide_lock.budget.days[1].total_lock_h = Number.NaN;
  broken.dunball_tide_lock.budget.storm_tail = { widened: true, extra_uncertainty_h: 1.5, reason: 'Surge risk' };
  broken.dunball_tide_lock.budget.days[0].storm_range_high_h = Number.POSITIVE_INFINITY;
  broken.dunball_tide_lock.budget.days[1].storm_range_high_h = Number.NaN;

  const panelHtml = renderTideOutlookPanel(broken, { mode: 'inspector', isMobile: false });
  assert.equal(panelHtml.includes('NaN'), false, 'Panel must never emit NaN');
  assert.equal(panelHtml.includes('Infinity'), false, 'Panel must never emit Infinity');

  const panelEstInf = makeStateFixture('B');
  panelEstInf.coastal_nowcast.targets[0].est_peak_mAOD = Number.POSITIVE_INFINITY;
  panelEstInf.dunball_tide_lock.next_lock.duration_min = Number.POSITIVE_INFINITY;
  const panelInfHtml = renderTideOutlookPanel(panelEstInf, { mode: 'dashboard', isMobile: false });
  assert.equal(panelInfHtml.includes('NaN'), false);
  assert.equal(panelInfHtml.includes('Infinity'), false);

  const stripHtml = renderTideWatchStrip(broken);
  assert.equal(stripHtml.includes('NaN'), false, 'Strip must never emit NaN');
  assert.equal(stripHtml.includes('Infinity'), false, 'Strip must never emit Infinity');
});
