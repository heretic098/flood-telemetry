/**
 * Shared Time-Window Contract, Flatline Memoization & Schema Parity Tests (Issue #118)
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import {
  TIME_RANGE_STORAGE_KEY,
  parseHistoryWindow,
  parseEventsWindow,
  parseSummaryWindow,
  parseTrailWindow,
  parseRainfallWindow,
  normalizeClientRangePreset,
  readSavedTimeRange,
  saveTimeRange,
  bindTimeRangeButtons
} from '../src/js/time_window.js';
import {
  validateApiStatusPayload,
  validateApiTopologyPayload
} from '../src/js/contracts/index.js';
import { runMigrations } from '../src/js/db_migrations.js';
import { createTelemetryService } from '../src/server/telemetry_service.js';

const FIXED_NOW_MS = Date.parse('2026-12-22T12:00:00.000Z');

test('parseHistoryWindow: normalizes presets, enforces allowedPresets, and returns canonical bounds', () => {
  const w7 = parseHistoryWindow('7d', { nowMs: FIXED_NOW_MS });
  assert.equal(w7.preset, '7d');
  assert.equal(w7.days, 7);
  assert.equal(w7.windowHours, 168);
  assert.equal(w7.resolution, '15m');
  assert.equal(w7.toIso, '2026-12-22T12:00:00.000Z');
  assert.equal(w7.fromIso, '2026-12-15T12:00:00.000Z');

  // Invalid or disallowed presets fall back cleanly to defaultPreset ('30d')
  const fallback = parseHistoryWindow('90d', { nowMs: FIXED_NOW_MS });
  assert.equal(fallback.preset, '30d');
  assert.equal(fallback.days, 30);

  // Explicit opt-in for future 90d replay (#116)
  const w90 = parseHistoryWindow('90d', { nowMs: FIXED_NOW_MS, allowedPresets: ['24h', '7d', '30d', '90d'] });
  assert.equal(w90.preset, '90d');
  assert.equal(w90.days, 90);
});

test('parseEventsWindow & parseSummaryWindow: return exact bounds and defaults', () => {
  const allWin = parseEventsWindow(null, { nowMs: FIXED_NOW_MS });
  assert.equal(allWin.preset, 'all');
  assert.equal(allWin.fromMs, null);
  assert.equal(allWin.fromIso, null);
  assert.equal(allWin.toIso, '2026-12-22T12:00:00.000Z');

  const dayWin = parseEventsWindow('24h', { nowMs: FIXED_NOW_MS });
  assert.equal(dayWin.preset, '24h');
  assert.equal(dayWin.windowHours, 24);
  assert.equal(dayWin.fromIso, '2026-12-21T12:00:00.000Z');

  const sumDefault = parseSummaryWindow('invalid', { nowMs: FIXED_NOW_MS });
  assert.equal(sumDefault.preset, '24h');
  const sum7d = parseSummaryWindow('7D', { nowMs: FIXED_NOW_MS });
  assert.equal(sum7d.preset, '7d');
  assert.equal(sum7d.windowHours, 168);
});

test('parseTrailWindow: clamps hours [24..72] and honors valid `at` anchor', () => {
  const clampedLow = parseTrailWindow('6', '2026-12-20T06:00:00.000Z', { nowMs: FIXED_NOW_MS });
  assert.equal(clampedLow.hours, 24);
  assert.equal(clampedLow.preset, '24h');
  assert.equal(clampedLow.toIso, '2026-12-20T06:00:00.000Z');
  assert.equal(clampedLow.fromIso, '2026-12-19T06:00:00.000Z');

  const clampedHigh = parseTrailWindow('200', 'not-a-date', { nowMs: FIXED_NOW_MS });
  assert.equal(clampedHigh.hours, 72);
  assert.equal(clampedHigh.toIso, '2026-12-22T12:00:00.000Z');
});

test('parseRainfallWindow: delegates to canonical RAINFALL_PERIOD_CONFIG', () => {
  const p72 = parseRainfallWindow('72h', { nowMs: FIXED_NOW_MS });
  assert.equal(p72.preset, '72h');
  assert.equal(p72.windowHours, 72);
  assert.equal(p72.bucketMinutes, 60);
  assert.equal(p72.resolution, '1h');

  const pFallback = parseRainfallWindow('bogus', { nowMs: FIXED_NOW_MS });
  assert.equal(pFallback.preset, '24h');
  assert.equal(pFallback.bucketMinutes, 15);
  assert.equal(pFallback.resolution, '15m');
});

test('client time-range storage & bindTimeRangeButtons: rehydrates, toggles active class, and persists clicks', async () => {
  const backing = new Map([[TIME_RANGE_STORAGE_KEY, '7d']]);
  const fakeStorage = {
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => backing.set(k, v)
  };

  assert.equal(normalizeClientRangePreset('30D'), '30d');
  assert.equal(normalizeClientRangePreset('invalid', '24h'), '24h');
  assert.equal(readSavedTimeRange(fakeStorage, '24h'), '7d');

  const makeButton = (range) => {
    const classes = new Set(range === '24h' ? ['active'] : []);
    const listeners = {};
    return {
      getAttribute: (name) => (name === 'data-range' ? range : null),
      classList: {
        toggle: (cls, force) => (force ? classes.add(cls) : classes.delete(cls)),
        contains: (cls) => classes.has(cls)
      },
      addEventListener: (evt, fn) => { listeners[evt] = fn; },
      click: () => listeners.click && listeners.click()
    };
  };

  const b24 = makeButton('24h');
  const b7 = makeButton('7d');
  const b30 = makeButton('30d');
  const changes = [];

  const ctrl = bindTimeRangeButtons({
    buttons: [b24, b7, b30],
    initialRange: '24h',
    storage: fakeStorage,
    onChange: async (next) => { changes.push(next); }
  });

  // Rehydrated '7d' from storage
  assert.equal(ctrl.getRange(), '7d');
  assert.equal(b24.classList.contains('active'), false);
  assert.equal(b7.classList.contains('active'), true);

  await b30.click();
  assert.equal(ctrl.getRange(), '30d');
  assert.equal(b30.classList.contains('active'), true);
  assert.equal(b7.classList.contains('active'), false);
  assert.equal(backing.get(TIME_RANGE_STORAGE_KEY), '30d');
  assert.deepEqual(changes, ['30d']);

  // Storage throwing errors must not break save/read
  const brokenStorage = {
    getItem: () => { throw new Error('QuotaExceeded'); },
    setItem: () => { throw new Error('QuotaExceeded'); }
  };
  assert.equal(readSavedTimeRange(brokenStorage, '24h'), '24h');
  assert.equal(saveTimeRange('7d', brokenStorage), false);
});

test('computeStationFlatlineHours: memoizes per dbSyncedAt & flatline signature and resets cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flatline-memo-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const testDb = new Database(dbPath);
  runMigrations(testDb);

  try {
    const measureId = '52234-level-downstage-i-15_min-mAOD';
    const latestMs = Date.parse('2026-12-22T12:00:00.000Z');
    const readings = [];
    for (let i = 0; i < 60; i++) {
      readings.push({ dateTime: new Date(latestMs - i * 15 * 60000).toISOString(), value: 4.55 });
    }

    // Seed historical_telemetry with an anchor 100h earlier
    const anchorIso = new Date(latestMs - 100 * 3600000).toISOString();
    testDb.prepare('INSERT INTO historical_telemetry (measure_id, date_time, value) VALUES (?, ?, ?)').run(measureId, anchorIso, 4.55);

    const svc = createTelemetryService({
      db: testDb,
      publicDir: path.resolve('src'),
      tidalConstantsPath: path.resolve('data', 'tidal_constants.json'),
      cameraBufferWorker: null,
      tigrisArchiveStore: null
    });

    let prepareCalls = 0;
    const origPrepare = testDb.prepare.bind(testDb);
    testDb.prepare = (...args) => {
      prepareCalls += 1;
      return origPrepare(...args);
    };

    const r1 = svc.computeStationFlatlineHours({ [measureId]: readings }, testDb, { nowMs: latestMs, dbSyncedAt: '2026-12-22 12:00:00' });
    assert.equal(r1['52234'], 100);
    const callsAfterFirst = prepareCalls;
    assert.ok(callsAfterFirst > 0);

    // Second call with same dbSyncedAt + readings within 60s TTL hits memoized cache (0 extra DB queries)
    const r2 = svc.computeStationFlatlineHours({ [measureId]: readings }, testDb, { nowMs: latestMs + 5000, dbSyncedAt: '2026-12-22 12:00:00' });
    assert.equal(r2['52234'], 100);
    assert.equal(prepareCalls, callsAfterFirst, 'memoized call must not re-query SQLite');

    // Explicit cache reset forces recomputation
    svc.resetFlatlineHoursCache();
    svc.computeStationFlatlineHours({ [measureId]: readings }, testDb, { nowMs: latestMs + 5000, dbSyncedAt: '2026-12-22 12:00:00' });
    assert.ok(prepareCalls > callsAfterFirst, 'resetFlatlineHoursCache must invalidate memoization');
  } finally {
    testDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('api_status_schema & api_topology_schema validate optional station_flatline_hours', () => {
  const validStatusBase = {
    status: 'ok',
    system_timestamps: {
      client_poll_at: '2026-12-22T12:00:00.000Z',
      db_synced_at: '2026-12-22T12:00:00.000Z',
      latest_ea_reading_at: '2026-12-22T11:45:00.000Z'
    },
    global_status: {
      counter_pill: 'All Normal',
      banner_text: 'All stations normal',
      top_severity: 1,
      is_tide_locked: false
    },
    tidal_intelligence: null,
    wave_lag: null,
    active_events: [],
    roads: {
      counts: { all: 0, impassable: 0, encroaching: 0, passable: 0 },
      corridors_list: []
    },
    station_flatline_hours: { '52234': 2762.3 }
  };
  assert.equal(validateApiStatusPayload(validStatusBase).valid, true);

  const badStatus = { ...validStatusBase, station_flatline_hours: { '52234': -5 } };
  assert.equal(validateApiStatusPayload(badStatus).valid, false);

  const validTopo = {
    status: 'ok',
    catchment_id: 'somerset',
    updated_at: '2026-12-22T12:00:00.000Z',
    chains: [{ id: 'tone', name: 'River Tone', direction: 'W->E', nodes: ['52118'] }],
    tidal_intelligence: null,
    wave_lag: null,
    station_flatline_hours: { '52234': 2762.3 }
  };
  assert.equal(validateApiTopologyPayload(validTopo).valid, true);

  const badTopo = { ...validTopo, station_flatline_hours: { '52234': 'not-a-number' } };
  assert.equal(validateApiTopologyPayload(badTopo).valid, false);
});
