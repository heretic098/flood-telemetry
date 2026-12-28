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
  CUSTOM_TIME_RANGE_STORAGE_KEY,
  parseHistoryWindow,
  parseCustomHistoryWindow,
  parseStrictIsoTimestamp,
  parseEventsWindow,
  parseSummaryWindow,
  parseTrailWindow,
  parseRainfallWindow,
  normalizeClientRangePreset,
  readSavedTimeRange,
  saveTimeRange,
  readSavedCustomTimeRange,
  saveCustomTimeRange,
  formatCustomRangeChipLabel,
  buildHistoryQueryUrl,
  bindTimeRangeButtons
} from '../src/js/time_window.js';
import {
  evaluateCustomRangeInputs,
  formatArchiveBoundsCaption
} from '../src/js/modules/custom_range_picker.js';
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

  // 90d is enabled in DEFAULT_HISTORY_ALLOWED_PRESETS (#116)
  const w90 = parseHistoryWindow('90d', { nowMs: FIXED_NOW_MS });
  assert.equal(w90.preset, '90d');
  assert.equal(w90.days, 90);
  assert.equal(w90.windowHours, 2160);

  // Disallowed or unknown presets fall back cleanly to defaultPreset ('30d')
  const fallback = parseHistoryWindow('365d', { nowMs: FIXED_NOW_MS });
  assert.equal(fallback.preset, '30d');
  assert.equal(fallback.days, 30);

  const restricted = parseHistoryWindow('90d', { nowMs: FIXED_NOW_MS, allowedPresets: ['24h', '7d', '30d'] });
  assert.equal(restricted.preset, '30d');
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
    station_flatline_hours: { '52234': 2762.3 }
  };
  assert.equal(validateApiTopologyPayload(validTopo).valid, true);

  const badTopo = { ...validTopo, station_flatline_hours: { '52234': 'not-a-number' } };
  assert.equal(validateApiTopologyPayload(badTopo).valid, false);

  // Explicit null tidal_intelligence / wave_lag is forbidden on somerset and accepted on brue_sheppey
  assert.equal(validateApiStatusPayload({ ...validStatusBase, catchment_id: 'somerset', tidal_intelligence: null, wave_lag: null }).valid, false);
  assert.equal(validateApiStatusPayload({ ...validStatusBase, catchment_id: 'brue_sheppey', tidal_intelligence: null, wave_lag: null }).valid, true);
  assert.equal(validateApiTopologyPayload({ ...validTopo, catchment_id: 'somerset', tidal_intelligence: null, wave_lag: null }).valid, false);
  assert.equal(validateApiTopologyPayload({ ...validTopo, catchment_id: 'brue_sheppey', tidal_intelligence: null, wave_lag: null }).valid, true);
});

test('parseCustomHistoryWindow & parseStrictIsoTimestamp: enforce Gate 3 AMEND-S2 validation', () => {
  // Valid ISO timestamps within 90 days
  const ok = parseCustomHistoryWindow('2026-10-01T00:00:00Z', '2026-10-15T23:59:59Z');
  assert.equal(ok.valid, true);
  assert.equal(ok.preset, 'custom');
  assert.equal(ok.fromIso, '2026-10-01T00:00:00.000Z');
  assert.equal(ok.toIso, '2026-10-15T23:59:59.000Z');

  // Exact 90-day boundary succeeds
  const ok90 = parseCustomHistoryWindow('2026-09-01T00:00:00Z', '2026-11-30T00:00:00Z');
  assert.equal(ok90.valid, true);
  assert.equal(ok90.days, 90);

  // Malformed timestamps rejected (including calendar overflow like Feb 30 and missing tz)
  assert.equal(parseStrictIsoTimestamp('2026-02-30'), null);
  assert.equal(parseStrictIsoTimestamp('2026-11-01T12:00:00'), null);
  assert.equal(parseCustomHistoryWindow('not-a-date', '2026-11-01T00:00:00Z').valid, false);
  assert.equal(parseCustomHistoryWindow('2026-11-01T00:00:00Z', '').valid, false);

  // from >= to rejected
  assert.equal(parseCustomHistoryWindow('2026-11-10T00:00:00Z', '2026-11-10T00:00:00Z').valid, false);
  assert.equal(parseCustomHistoryWindow('2026-11-12T00:00:00Z', '2026-11-10T00:00:00Z').valid, false);

  // > 90 days rejected
  assert.equal(parseCustomHistoryWindow('2026-08-01T00:00:00Z', '2026-11-01T00:00:00Z').valid, false);
});

test('custom range picker helpers: dynamic archive_bounds, pre-archive clamping, and URL/storage parity', () => {
  assert.equal(formatArchiveBoundsCaption(null), 'Saved archive: awaiting readings');
  assert.equal(
    formatArchiveBoundsCaption({ earliest: '2026-10-05T00:00:00Z', latest: '2026-12-26T12:00:00Z' }),
    'Saved archive: 5 Oct 2026 – 26 Dec 2026'
  );

  const bounds = { earliest: '2026-10-05T00:00:00Z', latest: '2026-12-26T12:00:00Z' };

  // Pre-archive start date clamps to earliest while keeping Apply enabled when clampedFrom <= to
  const clamped = evaluateCustomRangeInputs({
    fromDate: '2026-09-15',
    toDate: '2026-10-20',
    archiveBounds: bounds
  });
  assert.equal(clamped.valid, true);
  assert.equal(clamped.applyEnabled, true);
  assert.equal(clamped.wasClamped, true);
  assert.equal(clamped.clampedFromDate, '2026-10-05');
  assert.ok(clamped.warningMessage.includes('5 Oct 2026'));

  // from >= to disables Apply
  const reversed = evaluateCustomRangeInputs({ fromDate: '2026-11-20', toDate: '2026-11-10', archiveBounds: bounds });
  assert.equal(reversed.applyEnabled, false);
  const equalDates = evaluateCustomRangeInputs({ fromDate: '2026-11-20', toDate: '2026-11-20', archiveBounds: bounds });
  assert.equal(equalDates.applyEnabled, false);

  // > 90 days disables Apply (both un-clamped and post-clamp spans > 90d)
  const oversized = evaluateCustomRangeInputs({ fromDate: '2026-10-06', toDate: '2027-01-15', archiveBounds: bounds });
  assert.equal(oversized.applyEnabled, false);
  const oversizedNoBounds = evaluateCustomRangeInputs({ fromDate: '2026-09-01', toDate: '2026-12-25', archiveBounds: null });
  assert.equal(oversizedNoBounds.applyEnabled, false);

  // Custom URL & storage helpers
  const csvUrl = buildHistoryQueryUrl({
    format: 'csv',
    stationId: '52118',
    range: 'custom',
    customRange: { fromIso: '2026-11-12T00:00:00.000Z', toIso: '2026-11-24T23:59:59.999Z' }
  });
  assert.ok(csvUrl.includes('format=csv'));
  assert.ok(csvUrl.includes('station_id=52118'));
  assert.ok(csvUrl.includes('from=2026-11-12T00%3A00%3A00.000Z'));
  assert.ok(csvUrl.includes('to=2026-11-24T23%3A59%3A59.999Z'));

  assert.equal(
    formatCustomRangeChipLabel('2026-11-12T00:00:00.000Z', '2026-11-24T23:59:59.999Z'),
    '12 Nov – 24 Nov'
  );

  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, v),
    removeItem: (k) => mem.delete(k)
  };
  saveCustomTimeRange({ fromIso: '2026-11-12T00:00:00.000Z', toIso: '2026-11-24T23:59:59.999Z' }, fakeStorage);
  assert.ok(mem.has(CUSTOM_TIME_RANGE_STORAGE_KEY));
  assert.equal(readSavedCustomTimeRange(fakeStorage).fromIso, '2026-11-12T00:00:00.000Z');
  saveCustomTimeRange(null, fakeStorage);
  assert.equal(readSavedCustomTimeRange(fakeStorage), null);
});
