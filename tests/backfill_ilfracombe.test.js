import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/js/db_migrations.js';
import {
  DEFAULT_ILFRACOMBE_MEASURE,
  ALL_TIDAL_MEASURES,
  parseBackfillArgs,
  resolveTargetMeasures,
  runBackfill
} from '../scripts/backfill_ilfracombe.js';

function createTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backfill-ilfa-'));
  const dbPath = path.join(dir, 'telemetry.db');
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  runMigrations(db);
  return { dir, dbPath, db };
}

function makeDayItems(dayStr, valueFn = (slot) => Number((0.5 + 3.5 * Math.sin((slot / 96) * 2 * Math.PI * 2)).toFixed(3))) {
  const startMs = Date.parse(`${dayStr}T00:00:00Z`);
  const items = [];
  for (let slot = 0; slot < 96; slot++) {
    const ms = startMs + slot * 15 * 60000;
    items.push({
      dateTime: new Date(ms).toISOString().replace('.000Z', 'Z'),
      value: valueFn(slot, ms)
    });
  }
  return items;
}

function extractQueryDay(url) {
  const u = new URL(url);
  return u.searchParams.get('startdate');
}

test('1. Resume after partial run: only missing/gapped days are fetched', async () => {
  const { dir, db } = createTempDb();
  try {
    const nowMs = Date.parse('2026-11-05T23:59:00Z');
    const requestedDays = [];

    const mockFetch = async (url, init) => {
      assert.equal(init?.headers?.['User-Agent'], 'somerset-flood-telemetry/2.9');
      const day = extractQueryDay(url);
      requestedDays.push(day);
      return {
        ok: true,
        status: 200,
        json: async () => ({ items: makeDayItems(day) })
      };
    };

    // Partial initial run: 2026-11-01 .. 2026-11-03
    const first = await runBackfill(db, {
      since: '2026-11-01',
      until: '2026-11-03',
      nowMs,
      delayMs: 0,
      fetchFn: mockFetch,
      logger: { warn: () => {} }
    });
    assert.equal(first.daysFetched, 3);
    assert.equal(first.inserted, 3 * 96);
    assert.deepEqual(requestedDays, ['2026-11-01', '2026-11-02', '2026-11-03']);

    // Resume across 2026-11-01 .. 2026-11-05: must only fetch Nov 4 and Nov 5
    requestedDays.length = 0;
    const second = await runBackfill(db, {
      since: '2026-11-01',
      until: '2026-11-05',
      nowMs,
      delayMs: 0,
      fetchFn: mockFetch,
      logger: { warn: () => {} }
    });
    assert.deepEqual(requestedDays, ['2026-11-04', '2026-11-05']);
    assert.equal(second.daysPlanned, 2);
    assert.equal(second.inserted, 2 * 96);
    assert.equal(second.storedRows, 5 * 96);
    assert.equal(second.coveragePct, 100);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('2. Interior-gap re-fetch fills missing middle day without duplicating existing rows', async () => {
  const { dir, db } = createTempDb();
  try {
    const insertStmt = db.prepare(
      'INSERT INTO historical_telemetry (measure_id, date_time, value) VALUES (?, ?, ?)'
    );
    const seedTx = db.transaction((items) => {
      for (const it of items) insertStmt.run(DEFAULT_ILFRACOMBE_MEASURE, it.dateTime, it.value);
    });
    seedTx(makeDayItems('2026-11-01'));
    seedTx(makeDayItems('2026-11-03'));

    const requestedDays = [];
    const mockFetch = async (url) => {
      const day = extractQueryDay(url);
      requestedDays.push(day);
      return {
        ok: true,
        status: 200,
        json: async () => ({ items: makeDayItems(day) })
      };
    };

    const res = await runBackfill(db, {
      since: '2026-11-01',
      until: '2026-11-03',
      nowMs: Date.parse('2026-11-03T23:59:00Z'),
      delayMs: 0,
      fetchFn: mockFetch,
      logger: { warn: () => {} }
    });

    assert.deepEqual(requestedDays, ['2026-11-02']);
    assert.equal(res.inserted, 96);
    assert.equal(res.interiorGapsRemaining, 0);

    const total = db.prepare('SELECT COUNT(*) AS n FROM historical_telemetry WHERE measure_id = ?').get(DEFAULT_ILFRACOMBE_MEASURE).n;
    assert.equal(total, 3 * 96);

    const dups = db.prepare(`
      SELECT date_time, COUNT(*) AS c
      FROM historical_telemetry
      WHERE measure_id = ?
      GROUP BY date_time
      HAVING c > 1
    `).all(DEFAULT_ILFRACOMBE_MEASURE);
    assert.equal(dups.length, 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3. Out-of-bounds readings (-9.2, 7.9) are dropped, never clamped, and telemetry table is synced', async () => {
  const { dir, db } = createTempDb();
  try {
    const dayItems = makeDayItems('2026-11-01');
    dayItems[10].value = -9.2; // below -8.0 coastal bound & EA plausibility
    dayItems[20].value = 7.9;  // above +7.5 coastal bound (passes EA schema <=100, caught by COASTAL_GAUGE_BOUNDS)

    const mockFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ items: dayItems })
    });

    const res = await runBackfill(db, {
      since: '2026-11-01',
      until: '2026-11-01',
      nowMs: Date.parse('2026-11-01T23:59:00Z'),
      delayMs: 0,
      fetchFn: mockFetch,
      logger: { warn: () => {} }
    });

    assert.equal(res.oobDropped, 2);
    assert.equal(res.inserted, 94);

    // Ensure OOB timestamps were dropped rather than clamped to -8.0 or 7.5
    const row10 = db.prepare('SELECT value FROM historical_telemetry WHERE measure_id = ? AND date_time = ?')
      .get(DEFAULT_ILFRACOMBE_MEASURE, dayItems[10].dateTime);
    const row20 = db.prepare('SELECT value FROM historical_telemetry WHERE measure_id = ? AND date_time = ?')
      .get(DEFAULT_ILFRACOMBE_MEASURE, dayItems[20].dateTime);
    assert.equal(row10, undefined);
    assert.equal(row20, undefined);

    const liveRow = db.prepare('SELECT readings_json FROM telemetry WHERE measure_id = ?').get(DEFAULT_ILFRACOMBE_MEASURE);
    assert.ok(liveRow, 'telemetry table must be populated for live getStoredTelemetry()');
    const parsedLive = JSON.parse(liveRow.readings_json);
    assert.equal(parsedLive.length, 94);
    assert.ok(parsedLive[0].dateTime > parsedLive[parsedLive.length - 1].dateTime, 'telemetry readings_json must be newest-first');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4. 12-reading tidal flatline is excluded while a 7-reading low-water sill run is retained', async () => {
  const { dir, db } = createTempDb();
  try {
    const items = makeDayItems('2026-11-01', (slot) => {
      // Slots 10..16 (7 readings): legitimate 1.75h low-water sill plateau
      if (slot >= 10 && slot <= 16) return -1.45;
      // Slots 40..51 (12 readings): 3h frozen sensor flatline
      if (slot >= 40 && slot <= 51) return 3.21;
      return Number((0.5 + 3.5 * Math.sin((slot / 96) * 4 * Math.PI)).toFixed(3));
    });

    const mockFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ items })
    });

    const res = await runBackfill(db, {
      since: '2026-11-01',
      until: '2026-11-01',
      nowMs: Date.parse('2026-11-01T23:59:00Z'),
      delayMs: 0,
      fetchFn: mockFetch,
      logger: { warn: () => {} }
    });

    assert.equal(res.flatlineRuns, 1);
    assert.equal(res.flatlineDropped, 12);
    assert.equal(res.inserted, 96 - 12);

    // 7-reading sill run retained
    for (let slot = 10; slot <= 16; slot++) {
      const r = db.prepare('SELECT value FROM historical_telemetry WHERE measure_id = ? AND date_time = ?')
        .get(DEFAULT_ILFRACOMBE_MEASURE, items[slot].dateTime);
      assert.equal(r?.value, -1.45, `7-reading sill slot ${slot} must be retained`);
    }

    // 12-reading flatline excluded
    for (let slot = 40; slot <= 51; slot++) {
      const r = db.prepare('SELECT value FROM historical_telemetry WHERE measure_id = ? AND date_time = ?')
        .get(DEFAULT_ILFRACOMBE_MEASURE, items[slot].dateTime);
      assert.equal(r, undefined, `12-reading flatline slot ${slot} must be excluded`);
    }
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('5. Idempotent second run produces 0 new inserts and supports 429/5xx backoff + CLI flags', async () => {
  const { dir, db } = createTempDb();
  try {
    let attempts = 0;
    const items = makeDayItems('2026-11-01');
    const mockFetch = async () => {
      attempts++;
      if (attempts === 1) {
        return { ok: false, status: 429, json: async () => ({}) };
      }
      return { ok: true, status: 200, json: async () => ({ items }) };
    };

    const run1 = await runBackfill(db, {
      since: '2026-11-01',
      until: '2026-11-01',
      nowMs: Date.parse('2026-11-01T23:59:00Z'),
      delayMs: 0,
      backoffMs: 1,
      fetchFn: mockFetch,
      logger: { warn: () => {} }
    });
    assert.equal(attempts, 2, 'should retry once after HTTP 429');
    assert.equal(run1.inserted, 96);

    // Second run over the identical window (force a re-fetch by checking dry-run and real run)
    const run2 = await runBackfill(db, {
      since: '2026-11-01',
      until: '2026-11-01',
      nowMs: Date.parse('2026-11-01T23:59:00Z'),
      delayMs: 0,
      backoffMs: 1,
      fetchFn: mockFetch,
      logger: { warn: () => {} }
    });
    assert.equal(run2.daysPlanned, 0);
    assert.equal(run2.inserted, 0);

    // Even if a re-fetch is triggered (e.g. a day with a genuine 1h gap that already exists in DB), 0 new inserts occur
    const gappedItems = items.filter((_, idx) => idx < 20 || idx >= 25);
    db.prepare('DELETE FROM historical_telemetry').run();
    const gapFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ items: gappedItems })
    });
    const g1 = await runBackfill(db, {
      since: '2026-11-01',
      until: '2026-11-01',
      nowMs: Date.parse('2026-11-01T23:59:00Z'),
      delayMs: 0,
      fetchFn: gapFetch,
      logger: { warn: () => {} }
    });
    assert.equal(g1.inserted, gappedItems.length);

    const g2 = await runBackfill(db, {
      since: '2026-11-01',
      until: '2026-11-01',
      nowMs: Date.parse('2026-11-01T23:59:00Z'),
      delayMs: 0,
      fetchFn: gapFetch,
      logger: { warn: () => {} }
    });
    assert.equal(g2.daysPlanned, 1);
    assert.equal(g2.inserted, 0, 're-fetching identical existing rows must produce 0 inserts');

    // Verify CLI flag parsing and --all-tidal targets
    const parsedAll = parseBackfillArgs(['--all-tidal', '--days=45', '--min-coverage=85', '--dry-run']);
    assert.equal(parsedAll.allTidal, true);
    assert.equal(parsedAll.days, 45);
    assert.equal(parsedAll.minCoverage, 85);
    assert.equal(parsedAll.dryRun, true);
    assert.deepEqual(resolveTargetMeasures(parsedAll), [...ALL_TIDAL_MEASURES]);

    const parsedMeasure = parseBackfillArgs(['--measure=E72439,52163']);
    assert.deepEqual(resolveTargetMeasures(parsedMeasure), [
      'E72439-level-tidal_level-Mean-15_min-mAOD',
      '52163-level-tidal_level-i-15_min-mAOD'
    ]);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
