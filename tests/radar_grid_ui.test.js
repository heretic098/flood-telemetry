import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/js/db_migrations.js';
import { aggregateCatchmentRainfall } from '../src/js/hydro_engine.js';
import {
  loadRadarCatchmentGridMap,
  aggregateSomersetSliceToCatchments,
  ingestRadarFrame,
  getRadarTelemetrySnapshot
} from '../src/js/api/radar_ingest.js';
import {
  buildRadarGridSvg,
  renderSpatialRadarSections,
  resetRadarGridStateForTests
} from '../src/js/radar_grid.js';

function makeSyntheticPayloadWithRadar() {
  const db = new Database(':memory:');
  runMigrations(db);
  const gridMap = loadRadarCatchmentGridMap();
  const nowMs = Date.parse('2026-11-28T14:30:00.000Z');

  // Seed 2 synthetic radar frames (15 min apart)
  for (let i = 1; i >= 0; i--) {
    const ts = new Date(nowMs - i * 900000).toISOString();
    const slice = new Float32Array(gridMap.bbox.rows * gridMap.bbox.cols);
    for (let r = 0; r < gridMap.bbox.rows; r++) {
      for (let c = 0; c < gridMap.bbox.cols; c++) {
        slice[r * gridMap.bbox.cols + c] = c < 25 ? 6.5 : 0.4;
      }
    }
    ingestRadarFrame(db, aggregateSomersetSliceToCatchments(slice, gridMap, ts));
  }

  const radar = getRadarTelemetrySnapshot(db, { nowMs, period: '24h', gridMap });
  db.close();

  const agg = aggregateCatchmentRainfall({
    '52100': [{ dateTime: '2026-11-28T14:15:00.000Z', value: 1.6 }]
    // Leave other gauges empty so we test both live and offline hollow dashed rings!
  }, { nowMs });

  return {
    status: 'ok',
    period: '24h',
    bucket_minutes: 15,
    bucket_label: '15m',
    rainfall_summary: agg.rainfall_summary,
    catchments: agg.catchments,
    stations: agg.stations,
    radar,
    forecast: null
  };
}

test('Issue #75: buildRadarGridSvg renders 70x43 Somerset catchments, town pills, live & offline gauge rings, and zero connecting lines', () => {
  const payload = makeSyntheticPayloadWithRadar();
  const svg = buildRadarGridSvg(payload.radar, payload.stations, payload.radar.latest_frame, 'all', null);

  assert.ok(svg.includes('id="somerset-radar-grid-svg"'));
  assert.ok(svg.includes('Wellington'));
  assert.ok(svg.includes('Taunton'));
  assert.ok(svg.includes('Bridgwater'));
  assert.ok(svg.includes('radar-gauge-pin is-offline'), 'Stale/offline gauges must render hollow dashed rings');
  assert.ok(svg.includes('stroke-dasharray="2.5 2"'), 'Offline gauge ring uses dashed stroke');
  assert.ok(svg.includes('data-station-id="52100"'), 'Live Maundown gauge rendered');
  assert.ok(!svg.includes('<line '), 'Zero connecting lines between rain gauges');
});

test('Issue #75: renderSpatialRadarSections renders 1km grid, Replay 3h, Now seam, 30d/90d toggle, and degrades cleanly when radar is null', () => {
  resetRadarGridStateForTests();
  const rootEl = {
    id: 'radar-spatial-root',
    innerHTML: '',
    querySelectorAll: () => [],
    querySelector: () => null
  };
  globalThis.document = {
    getElementById: (id) => (id === 'radar-spatial-root' ? rootEl : null)
  };

  const payload = makeSyntheticPayloadWithRadar();
  renderSpatialRadarSections(payload, 'all', null);

  assert.ok(rootEl.innerHTML.includes('id="somerset-radar-grid-svg"'));
  assert.ok(rootEl.innerHTML.includes('id="btn-radar-replay"'));
  assert.ok(rootEl.innerHTML.includes('Replay 3h'));
  assert.ok(rootEl.innerHTML.includes('timeline-now-marker'), 'Future-forecast Now seam marker present');
  assert.ok(rootEl.innerHTML.includes('data-history-mode="30d"'));
  assert.ok(rootEl.innerHTML.includes('data-history-mode="90d"'));
  assert.ok(rootEl.innerHTML.includes('history-track-tag">Radar</span>'));
  assert.ok(rootEl.innerHTML.includes('history-track-tag">Gauges</span>'));

  // Graceful offline degradation when radar === null
  renderSpatialRadarSections({ ...payload, radar: null }, 'all', null);
  assert.ok(rootEl.innerHTML.includes('Awaiting First Frame'));
  assert.ok(!rootEl.innerHTML.includes('id="somerset-radar-grid-svg"'));
  assert.ok(rootEl.innerHTML.includes('radar-catchment-card'), 'EA catchment cards remain live');

  resetRadarGridStateForTests();
});
