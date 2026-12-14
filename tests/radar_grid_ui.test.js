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
import { renderAllRaingaugesInline } from '../src/js/rainfall.js';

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

test('2. 2x2 radar catchment cards and inline raingauge groups place Lowland Moors / KSD in top-right and follow moor order', () => {
  resetRadarGridStateForTests();
  const rootEl = {
    innerHTML: '',
    querySelectorAll: () => [],
    querySelector: () => null
  };
  globalThis.document = {
    getElementById: (id) => (id === 'radar-spatial-root' ? rootEl : null)
  };

  renderSpatialRadarSections(makeSyntheticPayloadWithRadar(), 'all', null);

  const cardsBlock = (rootEl.innerHTML.split('id="radar-catchments-2x2"')[1] || '').split('</section>')[0];
  const zoneOrder = [...cardsBlock.matchAll(/data-zone="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(zoneOrder, ['tone_upland', 'moors_lowland', 'isle_upland', 'parrett_upland']);

  const inlineHtml = renderAllRaingaugesInline({
    period: '24h',
    catchments: {},
    stations: [
      { id: '52102', name: 'Somerton', catchment: 'moors_lowland', series: [] },
      { id: '52105', name: 'Rivers House', catchment: 'moors_lowland', series: [] },
      { id: '52147', name: 'West Sedgemoor', catchment: 'moors_lowland', series: [] },
      { id: '52227', name: 'Gold Corner', catchment: 'moors_lowland', series: [] },
      { id: '52148', name: 'South Perrott', catchment: 'parrett_upland', series: [] },
      { id: '52129', name: 'Chard Snowdon Hill', catchment: 'isle_upland', series: [] },
      { id: '45168', name: 'Hockworthy', catchment: 'tone_upland', series: [] }
    ]
  }, 'all');

  const renderedZoneSections = [...inlineHtml.matchAll(/data-zone-group="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(renderedZoneSections, ['tone_upland', 'moors_lowland', 'isle_upland', 'parrett_upland']);

  const lowlandsBlock = inlineHtml.split('data-zone-group="moors_lowland"')[1].split('data-zone-group="isle_upland"')[0];
  const lowlandsStations = [...lowlandsBlock.matchAll(/data-station-id="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(lowlandsStations, ['52147', '52105', '52227', '52102']);

  resetRadarGridStateForTests();
});

test('72h view: getRadarTelemetrySnapshot returns 72h replay_frames and hovering a 48h-old bar updates the 1km grid', () => {
  resetRadarGridStateForTests();
  const db = new Database(':memory:');
  runMigrations(db);
  const gridMap = loadRadarCatchmentGridMap();
  const nowMs = Date.parse('2026-11-28T14:30:00.000Z');
  const past48hTs = '2026-11-26T14:15:00.000Z';
  const latestTs = '2026-11-28T14:30:00.000Z';

  // Seed a wet frame 48h ago and a dry frame now
  const wetSlice = new Float32Array(gridMap.bbox.rows * gridMap.bbox.cols);
  for (let i = 0; i < wetSlice.length; i++) wetSlice[i] = 7.5;
  ingestRadarFrame(db, aggregateSomersetSliceToCatchments(wetSlice, gridMap, past48hTs));

  const drySlice = new Float32Array(gridMap.bbox.rows * gridMap.bbox.cols);
  ingestRadarFrame(db, aggregateSomersetSliceToCatchments(drySlice, gridMap, latestTs));

  const radar72h = getRadarTelemetrySnapshot(db, { nowMs, period: '72h', gridMap });
  db.close();

  assert.equal(radar72h.replay_frames_24h.length, 1, 'replay_frames_24h stays scoped to 24h');
  assert.equal(radar72h.replay_frames.length, 2, 'replay_frames includes the 48h-old frame in 72h mode');
  assert.equal(radar72h.replay_frames[0].observed_at, past48hTs);

  const agg = aggregateCatchmentRainfall({
    '52100': [
      { dateTime: past48hTs, value: 2.2 },
      { dateTime: latestTs, value: 0.0 }
    ]
  }, { nowMs, period: '72h' });

  const payload = {
    status: 'ok',
    period: '72h',
    bucket_minutes: 60,
    bucket_label: '1h',
    rainfall_summary: agg.rainfall_summary,
    catchments: agg.catchments,
    stations: agg.stations,
    radar: radar72h,
    forecast: null
  };

  // Minimal DOM mock to verify mouseenter on the 48h-old EA bar swaps the SVG & badge
  const wrapEl = { innerHTML: '' };
  const badgeEl = { textContent: '', classList: { toggle: () => {} } };
  const readoutEl = { textContent: '' };
  const eaListeners = {};
  const eaBarOld = {
    dataset: { ts: '2026-11-26T14:00:00.000Z', mm: '2.20' },
    classList: { add: () => {}, remove: () => {} },
    addEventListener: (ev, fn) => { eaListeners[ev] = fn; }
  };
  const eaTrackEl = {
    querySelectorAll: () => [eaBarOld],
    addEventListener: () => {}
  };
  const rootEl = {
    id: 'radar-spatial-root',
    innerHTML: '',
    querySelectorAll: () => [],
    querySelector: (sel) => {
      if (sel === '#radar-grid-svg-wrap') return wrapEl;
      if (sel === '#radar-grid-status-badge') return badgeEl;
      if (sel === '#timeline-readout-bar') return readoutEl;
      if (sel === '#ea-timeline-track') return eaTrackEl;
      return null;
    }
  };
  globalThis.document = {
    getElementById: (id) => (id === 'radar-spatial-root' ? rootEl : null)
  };

  renderSpatialRadarSections(payload, 'all', null);
  assert.equal(typeof eaListeners.mouseenter, 'function');

  eaListeners.mouseenter();
  assert.ok(badgeEl.textContent.includes('Inspecting 26 Nov 14:15 UTC'), `Unexpected badge: ${badgeEl.textContent}`);
  assert.ok(wrapEl.innerHTML.includes('fill="#f0abfc"'), '48h-old heavy rain grid rendered on hover');
  assert.ok(readoutEl.textContent.includes('26 Nov 14:00 UTC'), `Unexpected readout: ${readoutEl.textContent}`);

  resetRadarGridStateForTests();
});


test('Issue #89: Section 3 places .radar-key-bar below .history-kpi-grid, renders 1h burst pips, soak caveat & readout formats', () => {
  resetRadarGridStateForTests();
  const readoutBar = { textContent: '' };
  const tileListeners = new Map();
  const makeTileMock = (dataset) => {
    const ls = {};
    const t = {
      dataset,
      classList: { toggle: () => {} },
      addEventListener: (ev, fn) => { ls[ev] = fn; }
    };
    tileListeners.set(`${dataset.zone}:${dataset.dayIdx}:${dataset.track}`, { tile: t, ls });
    return t;
  };
  const burstTile = makeTileMock({
    dayIdx: '0',
    zone: 'parrett_upland',
    track: 'EA Gauges',
    date: '28 Nov',
    val: '26.8 mm',
    peak1h: '8.4',
    peak1hStation: 'South Perrott',
    maxGauge: '35.5',
    maxGaugeStation: 'South Perrott',
    reportingGauges: '3',
    totalGauges: '3',
    hasBurst: 'true'
  });
  const nullTile = makeTileMock({
    dayIdx: '1',
    zone: 'parrett_upland',
    track: 'EA Gauges',
    date: '30 Nov',
    val: 'No gauge archive',
    reportingGauges: '0',
    totalGauges: '3',
    hasBurst: 'false'
  });
  const historyMatrixMock = {
    querySelectorAll: (sel) => (sel === '.soak-tile' ? [burstTile, nullTile] : [])
  };
  const rootEl = {
    id: 'radar-spatial-root',
    innerHTML: '',
    querySelectorAll: () => [],
    querySelector: (sel) => {
      if (sel === '#history-readout-bar') return readoutBar;
      if (sel === '#history-soak-matrix') return historyMatrixMock;
      return null;
    }
  };
  globalThis.document = {
    getElementById: (id) => (id === 'radar-spatial-root' ? rootEl : null)
  };

  const payload = makeSyntheticPayloadWithRadar();
  payload.gauge_history_30d = {
    tone_upland: [],
    parrett_upland: [
      {
        date: '2026-11-28',
        mean_mm: 26.8,
        soak_tier: 3,
        reporting_gauges: 3,
        total_gauges: 3,
        peak_1h_mm: 8.4,
        peak_1h_station: 'South Perrott',
        max_gauge_mm: 35.5,
        max_gauge_station: 'South Perrott',
        has_heavy_burst: true
      },
      {
        date: '2026-11-30',
        mean_mm: null,
        soak_tier: null,
        reporting_gauges: 0,
        total_gauges: 3,
        peak_1h_mm: null,
        max_gauge_mm: null,
        has_heavy_burst: false
      }
    ],
    isle_upland: [],
    moors_lowland: []
  };

  renderSpatialRadarSections(payload, 'all', null);
  const html = rootEl.innerHTML;

  // Spatial order: .history-kpi-grid -> .radar-key-bar -> #history-soak-matrix -> #history-readout-bar -> #rainfall-soak-caveat
  const kpiIdx = html.indexOf('class="history-kpi-grid"');
  const keyIdx = html.indexOf('aria-label="Filter history tiles by rainfall total"');
  const matrixIdx = html.indexOf('id="history-soak-matrix"');
  const readoutIdx = html.indexOf('id="history-readout-bar"');
  const caveatIdx = html.indexOf('id="rainfall-soak-caveat"');
  assert.ok(kpiIdx > 0 && keyIdx > kpiIdx && matrixIdx > keyIdx && readoutIdx > matrixIdx && caveatIdx > readoutIdx, 'Section 3 DOM order must place .radar-key-bar below .history-kpi-grid and caveat after readout');

  assert.ok(html.includes('radar-key-burst-legend'));
  assert.ok(html.includes('Heavy 1h burst (≥5 mm/h)'));
  assert.ok(html.includes('class="soak-tile is-nodata"'));
  assert.ok(html.includes('has-rain-burst'));
  assert.ok(html.includes('class="soak-burst-pip"'));
  assert.ok(html.includes('Short intense bursts drive sharp headwater spikes'));

  // Verify readout formatting on hover
  tileListeners.get('parrett_upland:0:EA Gauges').ls.mouseenter();
  assert.ok(readoutBar.textContent.includes('peak 1h: 8.4 mm/h at South Perrott — Heavy 1h burst'));
  assert.ok(readoutBar.textContent.includes('max gauge: 35.5 mm at South Perrott (3/3 gauges)'));

  tileListeners.get('parrett_upland:1:EA Gauges').ls.mouseenter();
  assert.ok(readoutBar.textContent.includes('No gauge archive (0/3 gauges reporting — omitted from averages)'));

  resetRadarGridStateForTests();
});
