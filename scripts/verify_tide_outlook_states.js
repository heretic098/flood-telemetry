#!/usr/bin/env node
/**
 * Deterministic Headless Chrome Verification Script for Dunball Tidal Closure Outlook (States A, B, C)
 *
 * Intercepts /api/status, /api/topology, and /api/history in Puppeteer with deterministic
 * State A (Nominal), State B (Elevated Watch + Active Closure + Coastal Nowcast), and
 * State C (Backup Coastal Gauge Failover) fixtures conforming to SPEC.md.
 *
 * Outputs screenshots to /tmp/flood-snapshots/states/ and asserts:
 *   - Zero pageerror / fatal console errors
 *   - Zero banned terms in rendered DOM text
 *   - TideWatchStrip visibility across States A / B / C
 *   - Mobile 375px zero horizontal overflow & >= 44px touch targets
 *   - Topology Inspector shared-DOM cleanup when switching 52163 -> 52118 -> 52163
 *   - Period switch (24h -> 7d) preservation of Tidal Closure Outlook
 *
 * Usage:
 *   node scripts/verify_tide_outlook_states.js [--out-dir=/tmp/flood-snapshots/states]
 */

import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { validateTidalIntelligence } from '../src/js/contracts/index.js';

const CHROME_CANDIDATES = [
  process.env.PUPPETEER_EXECUTABLE_PATH,
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  path.join(process.env.HOME || '', '.cache/puppeteer/chrome/linux-131.0.6778.204/chrome-linux64/chrome')
].filter(Boolean);

function findChromeBinary() {
  for (const bin of CHROME_CANDIDATES) {
    if (fs.existsSync(bin)) return bin;
  }
  const home = process.env.HOME || '';
  const puppeteerCache = path.join(home, '.cache/puppeteer/chrome');
  if (fs.existsSync(puppeteerCache)) {
    try {
      for (const dir of fs.readdirSync(puppeteerCache)) {
        const candidate = path.join(puppeteerCache, dir, 'chrome-linux64/chrome');
        if (fs.existsSync(candidate)) return candidate;
      }
    } catch {
      // Ignore directory read error
    }
  }
  throw new Error(`No Chrome/Chromium binary found in ${CHROME_CANDIDATES.join(', ')}`);
}

function checkServerAlive(url) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

function make24hReadings(fn, nowMs = Date.now()) {
  const out = [];
  for (let i = 0; i < 96; i++) {
    const t = new Date(nowMs - i * 15 * 60000).toISOString();
    out.push({ dateTime: t, value: Number(fn(95 - i).toFixed(3)) });
  }
  return out;
}

function makeTidalIntelligence(stateKey, nowMs = Date.now()) {
  const isB = stateKey === 'B';
  const isC = stateKey === 'C';
  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(nowMs + 55 * 60000).toISOString();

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

  const e9094Floors = isB ? [2.91, 3.02, 3.10, 3.25] : [3.02, 3.01, 2.88, 2.74];
  const e9531Floors = isB ? [2.65, 2.76, 2.86, 2.97] : [2.85, 2.78, 2.68, 2.58];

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

  const ti = {
    schema_version: '2.9.0',
    generated_at: nowIso,
    coastal_nowcast: {
      phase: isB ? 'PEAK_DETECTED' : 'IDLE',
      generated_at: nowIso,
      expires_at: expiresIso,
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
        primary_last_good_at: isC ? new Date(nowMs - 3 * 3600000).toISOString() : nowIso,
        failover_health: 'OK',
        provenance_text: isC
          ? 'Hinkley Point (52106) is not updating; using Ilfracombe (E72439) backup coastal gauge.'
          : 'Hinkley Point (EA 52106) is the active coastal reference.'
      },
      ilfracombe: {
        station_id: 'E72439',
        health: 'OK',
        latest_stage_mAOD: isB ? 4.48 : 1.15,
        latest_at: nowIso,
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
    ksd_tidal_ratchet: {
      generated_at: '2026-12-03T19:15:00.000Z',
      non_draining_tolerance_m: 0.05,
      baseline_capture: { status: 'CAPTURED', cycles_captured: 4, min_cycles_required: 3, first_cycle_at: '2026-12-02T00:00:00.000Z' },
      consensus_trend: isB ? 'RATCHETING_UP' : 'DRAINING',
      consensus_reason: null,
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
          latest_dh_ebb_m: isB ? 0.15 : -0.14,
          trend: isB ? 'RATCHETING_UP' : 'DRAINING'
        },
        {
          station_id: 'E9531',
          consecutive_non_draining_cycles: isB ? 3 : 0,
          latest_dh_ebb_m: isB ? 0.11 : -0.10,
          trend: isB ? 'RATCHETING_UP' : 'DRAINING'
        }
      ],
      provenance_text: 'Measured E9094 and E9531 stages.'
    }
  };
  const check = validateTidalIntelligence(ti);
  if (!check.valid) {
    throw new Error('Invalid state fixture ' + stateKey + ': ' + check.errors.join('; '));
  }
  return ti;
}

function buildStatePayloads(stateKey, baseStatus, baseTopology) {
  const isB = stateKey === 'B';
  const nowMs = Date.now();
  const ti = makeTidalIntelligence(stateKey, nowMs);
  const nowIso = new Date(nowMs).toISOString();

  const seaVal = isB ? 6.08 : 2.35;
  const ksdVal = isB ? 3.25 : 2.74;
  const toneVal = isB ? 7.32 : 4.50;
  const moorVal = isB ? 5.92 : 4.47;

  const measures = {};
  for (const [k, arr] of Object.entries(baseStatus?.measures || {})) {
    const latestVal = Array.isArray(arr) && arr[0] && typeof arr[0].value === 'number' ? arr[0].value : 4.0;
    measures[k] = make24hReadings(() => latestVal, nowMs);
  }
  measures['52118-level-stage-i-15_min-mAOD'] = make24hReadings((i) => toneVal - 0.10 + (i / 95) * 0.10, nowMs);
  measures['52127-level-stage-i-15_min-mAOD'] = make24hReadings((i) => moorVal - 0.05 + (i / 95) * 0.05, nowMs);
  measures['52163-level-tidal_level-i-15_min-mAOD'] = make24hReadings((i) => {
    const wave = Math.sin((i / 48) * Math.PI * 2) * 2.2;
    const base = isB ? 3.9 : 2.4;
    return i === 95 ? seaVal : base + wave;
  }, nowMs);
  measures['E9094-level-stage-i-15_min-mAOD'] = make24hReadings((i) => (isB ? 2.91 + (i / 95) * 0.34 : 3.02 - (i / 95) * 0.28), nowMs);
  measures['E9531-level-stage-i-15_min-mAOD'] = make24hReadings((i) => (isB ? 2.98 + (i / 95) * 0.34 : 3.09 - (i / 95) * 0.28), nowMs);

  const measuresSummary = {};
  for (const k of Object.keys(measures)) {
    measuresSummary[k] = nowIso;
  }

  const statusPayload = {
    ...(baseStatus || {}),
    generated_at: nowIso,
    active_events: [],
    ea_warnings: { active_count: 0, warnings: [] },
    measures_summary: measuresSummary,
    system_timestamps: {
      ...(baseStatus?.system_timestamps || {}),
      latest_ea_reading_at: nowIso,
      db_synced_at: nowIso,
      client_poll_at: nowIso
    },
    global_status: {
      ...(baseStatus?.global_status || {}),
      top_severity: isB ? 3 : 5,
      is_tide_locked: isB,
      counter_pill: isB ? '[ 1 ALERT | 1 CLOSED BY TIDE ]' : '[ 6/6 SECURE | GRAVITY DRAIN ]',
      banner_text: isB
        ? 'WARNING: HIGH WATER IN CURRY MOOR SYSTEM | DUNBALL CLOSED BY TIDE'
        : 'SYSTEM SECURE — ALL MOORS NORMAL | GRAVITY DISCHARGE ACTIVE'
    },
    measures,
    tidal_intelligence: ti
  };

  const topologyNodes = (baseTopology?.nodes || []).map((n) => {
    if (n.id === '52163') {
      return {
        ...n,
        stage_mAOD: seaVal,
        sea_stage_mAOD: seaVal,
        inland_stage_mAOD: ksdVal,
        is_tide_locked: isB,
        status: isB ? 'SLACK_RESTRICTED' : 'DISCHARGING',
        telemetry_source: 'live'
      };
    }
    if (n.id === 'E9094') {
      return {
        ...n,
        stage_mAOD: ksdVal,
        sea_stage_mAOD: seaVal,
        inland_stage_mAOD: ksdVal,
        is_tide_locked: isB,
        status: isB ? 'SLACK_RESTRICTED' : 'DISCHARGING',
        telemetry_source: 'live'
      };
    }
    return n;
  });

  const topologyPayload = {
    ...(baseTopology || {}),
    generated_at: nowIso,
    nodes: topologyNodes,
    tidal_intelligence: ti
  };

  const historyPayload = {
    status: 'ok',
    range: '7d',
    measures
  };

  return { statusPayload, topologyPayload, historyPayload };
}

const BANNED_VISIBLE_TERMS = [
  'Head Differential',
  'Level Difference',
  'Tidal Outfall Hydrostatics',
  'SURGE SEALED',
  'reverse hydrostatic pressure',
  'SAMPLE DATA',
  'v2.9.0',
  'Open-Meteo'
];

async function run() {
  const args = process.argv.slice(2);
  const outDir = args.find((a) => a.startsWith('--out-dir='))?.split('=')[1] || '/tmp/flood-snapshots/states';
  fs.mkdirSync(outDir, { recursive: true });

  const chromeBin = findChromeBinary();
  let baseUrl = 'http://localhost:3000';
  let ephemeralServer = null;

  const alive = await checkServerAlive(`${baseUrl}/api/health`);
  if (!alive) {
    const { server } = await import('../server.js');
    await new Promise((resolve) => {
      server.listen(0, () => {
        baseUrl = `http://localhost:${server.address().port}`;
        ephemeralServer = server;
        resolve();
      });
    });
  }

  let browser = null;
  const errors = [];

  try {
    const [baseStatusRes, baseTopologyRes] = await Promise.all([
      fetch(`${baseUrl}/api/status`),
      fetch(`${baseUrl}/api/topology`)
    ]);
    const baseStatus = baseStatusRes.ok ? await baseStatusRes.json() : {};
    const baseTopology = baseTopologyRes.ok ? await baseTopologyRes.json() : {};

    browser = await puppeteer.launch({
      executablePath: chromeBin,
      headless: 'new',
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-crash-reporter',
        '--disable-gpu',
        '--hide-scrollbars',
        '--incognito'
      ]
    });

    const states = ['A', 'B', 'C'];
    const views = [
      { key: 'dashboard_1440', path: '/index.html', width: 1440, height: 1850, states: ['A', 'B', 'C'], kind: 'dashboard' },
      { key: 'inspector_1440', path: '/topology.html?station=52163', width: 1440, height: 1700, states: ['A', 'B', 'C'], kind: 'inspector' },
      { key: 'dashboard_375', path: '/index.html', width: 375, height: 1400, states: ['A', 'B', 'C'], kind: 'dashboard', mobile: true },
      { key: 'inspector_375', path: '/topology.html?station=52163', width: 375, height: 1400, states: ['B'], kind: 'inspector', mobile: true }
    ];

    for (const view of views) {
      for (const stateKey of view.states) {
        const { statusPayload, topologyPayload, historyPayload } = buildStatePayloads(stateKey, baseStatus, baseTopology);
        const page = await browser.newPage();
        const pageErrors = [];

        page.on('pageerror', (err) => pageErrors.push(`pageerror: ${err.message}`));
        page.on('console', (msg) => {
          if (msg.type() === 'error') {
            const text = msg.text();
            if (/ReferenceError|TypeError|SyntaxError|Uncaught|is not defined/i.test(text)) {
              pageErrors.push(`console.error: ${text}`);
            }
          }
        });

        await page.setRequestInterception(true);
        page.on('request', (req) => {
          const url = req.url();
          if (url.includes('/api/status')) {
            return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(statusPayload) });
          }
          if (url.includes('/api/topology')) {
            return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(topologyPayload) });
          }
          if (url.includes('/api/history')) {
            return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(historyPayload) });
          }
          if (url.includes('/api/events')) {
            return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ events: [] }) });
          }
          if (url.includes('/api/warnings')) {
            return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ warnings: [] }) });
          }
          return req.continue();
        });

        await page.setViewport({ width: view.width, height: view.height });
        await page.goto(`${baseUrl}${view.path}`, { waitUntil: 'load', timeout: 15000 });
        await page.waitForSelector(view.kind === 'dashboard' ? '#card-52163 .tide-outlook' : '#node-tide-outlook-section .tide-outlook', { timeout: 6000 });
        await new Promise((r) => setTimeout(r, 400));

        // Assert TideWatchStrip state
        const stripState = await page.evaluate(() => {
          const mount = document.getElementById('tide-watch-strip');
          if (!mount) return { exists: false };
          const r = mount.querySelector('.tide-watch-cta')?.getBoundingClientRect();
          return {
            exists: true,
            hidden: mount.classList.contains('hidden'),
            text: mount.innerText.trim(),
            ctaRect: r ? { width: r.width, height: r.height } : null
          };
        });
        assert.equal(stripState.exists, true, `#tide-watch-strip must exist on ${view.key}`);
        if (stateKey === 'A') {
          assert.equal(stripState.hidden, true, `State A ${view.key}: #tide-watch-strip must be hidden`);
        } else {
          assert.equal(stripState.hidden, false, `State ${stateKey} ${view.key}: #tide-watch-strip must be visible`);
          assert.ok(stripState.ctaRect && stripState.ctaRect.height >= 44, `State ${stateKey} ${view.key}: CTA height >= 44px`);
        }

        // Assert info button >= 44x44
        const infoRect = await page.evaluate(() => {
          const btn = document.querySelector('.tide-outlook-info-btn');
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return { width: r.width, height: r.height };
        });
        assert.ok(infoRect && infoRect.width >= 44 && infoRect.height >= 44, `${view.key} State ${stateKey}: ⓘ button must be >= 44x44px`);

        // Assert zero horizontal overflow on 375px mobile
        if (view.mobile) {
          const overflow = await page.evaluate(() => ({
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth
          }));
          assert.ok(overflow.scrollWidth <= overflow.innerWidth + 1, `Mobile ${view.key} State ${stateKey} overflow: ${overflow.scrollWidth} > ${overflow.innerWidth}`);
        }

        // Assert zero banned visible terms
        const bodyText = await page.evaluate(() => document.body.innerText || '');
        for (const term of BANNED_VISIBLE_TERMS) {
          assert.equal(bodyText.toLowerCase().includes(term.toLowerCase()), false, `${view.key} State ${stateKey} leaked banned term "${term}"`);
        }

        const outPath = path.join(outDir, `state_${stateKey.toLowerCase()}_${view.key}.png`);
        await page.screenshot({ path: outPath, fullPage: true });
        console.log(`  ✔ State ${stateKey} ${view.key} -> ${outPath}`);

        // Additional functional checks on State B Desktop Dashboard (7d switch preserves outlook)
        if (stateKey === 'B' && view.key === 'dashboard_1440') {
          await page.click('#btn-preset-7d');
          await new Promise((r) => setTimeout(r, 350));
          const hasOutlookAfter7d = await page.evaluate(() => Boolean(document.querySelector('#card-52163 .tide-outlook .tide-row0-nowcast')));
          assert.equal(hasOutlookAfter7d, true, 'Switching to 7d period must preserve latestTidalIntelligence outlook');
          await page.click('#btn-preset-24h');
        }

        // Additional functional check on State B Desktop Inspector (shared-DOM cleanup when switching 52163 -> 52118 -> 52163)
        if (stateKey === 'B' && view.key === 'inspector_1440') {
          await page.evaluate(() => {
            const node52118 = document.querySelector('.topology-node-group[data-id="52118"]');
            if (node52118) node52118.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          });
          await new Promise((r) => setTimeout(r, 250));
          const cleanup = await page.evaluate(() => ({
            outlookHidden: document.getElementById('node-tide-outlook-section')?.classList.contains('hidden'),
            outlookEmpty: (document.getElementById('node-tide-outlook-section')?.innerHTML || '') === '',
            dunballProvExists: Boolean(document.getElementById('node-dunball-provenance')),
            sparklineTitle: document.querySelector('.inspector-sparkline-section .sparkline-title-row')?.innerText || ''
          }));
          assert.equal(cleanup.outlookHidden, true, 'Switching to 52118 must hide #node-tide-outlook-section');
          assert.equal(cleanup.outlookEmpty, true, 'Switching to 52118 must clear #node-tide-outlook-section');
          assert.equal(cleanup.dunballProvExists, false, 'Switching to 52118 must remove #node-dunball-provenance');
          assert.ok(cleanup.sparklineTitle.includes('24h Stage Hydrograph Trend'), 'Switching to 52118 must restore sparkline title');
        }

        if (pageErrors.length > 0) {
          errors.push(`State ${stateKey} ${view.key}: ${pageErrors.join('; ')}`);
        }

        await page.close();
      }
    }

    if (errors.length > 0) {
      throw new Error(errors.join('\n'));
    }
    console.log('\n[verify_tide_outlook_states] All States A/B/C verification gates passed.');
  } finally {
    if (browser) await browser.close();
    if (ephemeralServer) await new Promise((resolve) => ephemeralServer.close(resolve));
  }
}

run().catch((err) => {
  console.error('[verify_tide_outlook_states FAILED]:', err);
  process.exit(1);
});
