import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

// Hermetic isolated DB & camera buffer ([RULE-TEST-02]). Must be set before importing server.js.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axe-cheddar-'));
process.env.DB_PATH = path.join(tmpDir, 'telemetry.db');
process.env.CAMERA_BUFFER_DIR = path.join(tmpDir, 'camera_buffer');

const { server, db } = await import('../server.js');
const { MEASURE_IDS } = await import('../src/server/telemetry_service.js');
const {
  STATION_REGISTRY,
  ASSET_DEFINITIONS,
  EA_FLOOD_AREA_CATALOG,
  RAINGAUGE_REGISTRY,
  RAINFALL_ZONE_DISPLAY_ORDER,
  RAINFALL_GAUGE_ZONE_DISPLAY_ORDER,
  CANONICAL_CATCHMENT_IDS,
  STATION_MAX_ON_RECORD,
  GAUGE_DATUMS,
  getEAFloodAreaMonitoringMeta,
  evaluateRoadNetwork,
  evaluateCatchmentGlobalRollup,
  aggregateGlobalStatus,
  aggregateCatchmentRainfall,
  computeCatchmentSaturation
} = await import('../src/js/hydro_engine.js');
const {
  validateEAIngestPayload,
  validateApiTopologyPayload,
  validateApiStatusPayload,
  validateApiRainfallPayload,
  CANONICAL_RAINFALL_CATCHMENT_IDS
} = await import('../src/js/contracts/index.js');
const { renderFluvialCorridorCard, renderCatchmentDashboardCards } = await import('../src/js/modules/dashboard_cards.js');
const { getRainfallBadgeMeta } = await import('../src/js/modules/met_office_ui.js');
const { updateRoadStatusSummaryBanner } = await import('../src/js/app.js');
const { updateSummaryCards } = await import('../src/js/roads.js');
const { formatPatchUpdateText } = await import('../src/js/update_formatter.js');
const {
  DASHBOARD_CARD_EA_AREAS,
  buildCardEAWarningStripHtml
} = await import('../src/js/modules/ea_warnings_panel.js');

const originalFetch = globalThis.fetch;
let testPort;
let baseUrl;

function httpGet(reqPath) {
  return new Promise((resolve, reject) => {
    http.get(`${baseUrl}${reqPath}`, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    }).on('error', reject);
  });
}

test.before(async () => {
  globalThis.fetch = async () => ({
    ok: false,
    status: 503,
    json: async () => ({})
  });

  await new Promise((resolve) => {
    server.listen(0, () => {
      testPort = server.address().port;
      baseUrl = `http://localhost:${testPort}`;
      resolve();
    });
  });
});

test.after(async () => {
  globalThis.fetch = originalFetch;
  await new Promise((resolve) => {
    server.close(resolve);
  });
  try { db.close(); } catch { /* already closed */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Issue #88 Config & Strict Scope Exclusion: axe_cheddar config, zero cross-basin edges, and Congresbury/Banwell/Devon Axe excluded', () => {
  const registryJson = JSON.parse(fs.readFileSync(path.resolve('src/js/config/catchments.json'), 'utf8'));
  const axeEntry = (registryJson.catchments || []).find(c => c.id === 'axe_cheddar');
  assert.ok(axeEntry, 'catchments.json must register axe_cheddar');
  assert.equal(axeEntry.configFile, 'axe_cheddar.json');

  const axeCfg = JSON.parse(fs.readFileSync(path.resolve('src/js/config/catchments/axe_cheddar.json'), 'utf8'));
  assert.equal(axeCfg.id, 'axe_cheddar');
  assert.equal(axeCfg.status_rollup.tidal_outfall, null);
  assert.equal(axeCfg.status_rollup.has_tidal_outfall, false);
  assert.equal(axeCfg.status_rollup.nominal_label, 'ALL MONITORED AXE & CHEDDAR GAUGES NORMAL');
  assert.ok(axeCfg.status_rollup.nominal_banner.includes('ALL MONITORED AXE & CHEDDAR GAUGES NORMAL'));
  assert.deepEqual(axeCfg.ea_flood_areas, ['112WAFTNSA', '112FWTBRE03', '112FWTUPH01', '112FWTUPH02']);
  assert.ok(!axeCfg.ea_flood_areas.includes('112WATSOM3'), '112WATSOM3 must remain omitted from axe_cheddar');
  assert.ok(axeCfg.coverage_notice.includes('Wedmore') && axeCfg.coverage_notice.includes('112WAFTNSA'));

  // status_rollup evaluates ONLY 52205 and 52229 (excluding 51130)
  assert.deepEqual(axeCfg.status_rollup.evaluations.map(e => e.station_id), ['52205', '52229']);

  assert.equal(axeCfg.dashboard_cards.length, 2);
  assert.deepEqual(
    axeCfg.dashboard_cards.map(c => c.id),
    ['card-axe-corridor', 'card-cheddar-corridor']
  );
  assert.ok(axeCfg.dashboard_cards.every(c => c.archetype === 'fluvial_corridor'));

  // Topological isolation: zero cross-basin edges to Somerset or Brue/Sheppey
  const somersetOrBrueIds = new Set([
    '52108', '52109', '52111', '52162', '52118', '52127', '52116', '52119', '52233', '52158', '52159', '52163', 'E9094',
    '52208', '52211', '52207', '52206', '52226', 'E4660', '52212', '52213', 'E10525', 'E10565', 'E9092'
  ]);
  const axeNodeIds = new Set();
  for (const chain of axeCfg.topology.chains) {
    for (const stId of chain.nodes) axeNodeIds.add(stId);
  }
  assert.deepEqual([...axeNodeIds].sort(), ['51130', '52205', '52229']);
  for (const edge of axeCfg.topology.edges) {
    assert.ok(!somersetOrBrueIds.has(edge.from) && !somersetOrBrueIds.has(edge.to), `Cross-basin edge forbidden: ${edge.from}->${edge.to}`);
  }
  const cheddarEdge = axeCfg.topology.edges.find(e => e.from === '52229' && e.to === '51130');
  assert.equal(cheddarEdge?.type, 'uncalibrated_feeder');

  // Strict exclusions: Congresbury Yeo, Banwell, Devon Axe, 112WAFTMBA, Chew/Bristol
  const allStationJson = JSON.stringify(STATION_REGISTRY);
  const allRainJson = JSON.stringify(RAINGAUGE_REGISTRY);
  const allAreaJson = JSON.stringify(EA_FLOOD_AREA_CATALOG);
  const allMeasuresJson = JSON.stringify(MEASURE_IDS);
  for (const excludedId of ['52204', 'E7532', '112FWFCON10A', '112FWFCON20A', '52223', '521320', '521310', '113WABTW09', '112WAFTMBA', '53183', '53139', '53160', '52209', '531172']) {
    assert.ok(!allStationJson.includes(excludedId), `STATION_REGISTRY must exclude ${excludedId}`);
    assert.ok(!allRainJson.includes(excludedId), `RAINGAUGE_REGISTRY must exclude ${excludedId}`);
    assert.ok(!allAreaJson.includes(excludedId), `EA_FLOOD_AREA_CATALOG must exclude ${excludedId}`);
    assert.ok(!allMeasuresJson.includes(excludedId), `MEASURE_IDS must exclude ${excludedId}`);
  }
  assert.ok(CANONICAL_CATCHMENT_IDS.includes('axe_cheddar'));
});

test('Issue #88 Stations & Datums: 52205 (+27.916), 52229 (qualifier 1 REL mASD, alert 0.36), and 51130 (unthresholded gauge)', () => {
  assert.equal(Object.keys(STATION_REGISTRY).length, 43);
  assert.equal(GAUGE_DATUMS['52205'], 27.916);
  assert.equal(STATION_REGISTRY['52205'].alert_level_mAOD, 28.68);
  assert.equal(STATION_MAX_ON_RECORD['52205'].mAOD, 29.317);

  assert.equal(STATION_REGISTRY['52229'].measure_id, '52229-level-1-i-15_min-mASD');
  assert.equal(STATION_REGISTRY['52229'].datum_offset_mAOD, null);
  assert.equal(STATION_REGISTRY['52229'].is_relative_datum, true);
  assert.equal(STATION_REGISTRY['52229'].stage_unit, 'mASD');
  assert.equal(STATION_REGISTRY['52229'].alert_level_mAOD, null);
  assert.equal(STATION_REGISTRY['52229'].alert_level_local_m, 0.36);
  assert.equal(STATION_MAX_ON_RECORD['52229'].local_m, 0.642);

  assert.equal(STATION_REGISTRY['51130'].node_type, 'gauge');
  assert.equal(STATION_REGISTRY['51130'].datum_offset_mAOD, 0.00);
  assert.equal(STATION_REGISTRY['51130'].alert_level_mAOD, null);
  assert.equal(STATION_REGISTRY['51130'].crest_elevation_mAOD, undefined);
  assert.equal(STATION_MAX_ON_RECORD['51130'], null);

  const ingestOk = validateEAIngestPayload({
    items: [
      { dateTime: '2026-12-28T12:00:00Z', measure: '52205-level-stage-i-15_min-mASD', value: 0.686 },
      { dateTime: '2026-12-28T12:00:00Z', measure: '52229-level-1-i-15_min-mASD', value: 0.264 },
      { dateTime: '2026-12-28T12:00:00Z', measure: '51130-level-stage-i-15_min-mAOD', value: 3.285 }
    ]
  });
  assert.equal(ingestOk.valid, true, ingestOk.errors.join('; '));
});

test('Issue #88 Rainfall Isolation: Basin_4z remains 4 Somerset zones while 52225 (lowland) & 52201 (upland) add axe_cheddar (21 TBRs)', () => {
  assert.equal(Object.keys(RAINGAUGE_REGISTRY).length, 21);
  assert.deepEqual([...RAINFALL_ZONE_DISPLAY_ORDER], ['tone_upland', 'moors_lowland', 'isle_upland', 'parrett_upland']);
  assert.deepEqual([...RAINFALL_GAUGE_ZONE_DISPLAY_ORDER], ['tone_upland', 'moors_lowland', 'isle_upland', 'parrett_upland', 'brue_sheppey', 'axe_cheddar']);
  assert.equal(CANONICAL_RAINFALL_CATCHMENT_IDS.includes('axe_cheddar'), true);

  assert.equal(RAINGAUGE_REGISTRY['52225'].catchment, 'axe_cheddar');
  assert.equal(RAINGAUGE_REGISTRY['52225'].pillar, 'lowland');
  assert.equal(RAINGAUGE_REGISTRY['52201'].catchment, 'axe_cheddar');
  assert.equal(RAINGAUGE_REGISTRY['52201'].pillar, 'upland');

  const nowMs = Date.parse('2026-12-28T12:00:00Z');
  const agg = aggregateCatchmentRainfall({
    '52201': [{ dateTime: '2026-12-28T11:45:00Z', value: 6.0 }]
  }, { nowMs });
  assert.equal(agg.rainfall_summary.basin_1h_mean_mm, 0, 'Somerset Basin_4z summary must exclude Axe-only TBRs');
  assert.equal(agg.catchments.axe_cheddar.mean_1h_mm, 6.0);

  const sat = computeCatchmentSaturation([
    { measure_id: RAINGAUGE_REGISTRY['52201'].measure_id, day_utc: '2026-12-28', day_mm: 40, slot_count: 96 }
  ], { nowMs });
  assert.equal(sat.zones.axe_cheddar, undefined);
});

test('Issue #88 112WAFTNSA PARTIAL_CATCHMENT metadata, gauge_alert rollup, and empty-road + Wave 3 carry-forward polish (#81/#82)', () => {
  const nsaMeta = getEAFloodAreaMonitoringMeta('112WAFTNSA');
  assert.equal(nsaMeta.is_monitored_catchment, true);
  assert.equal(nsaMeta.monitoring_status, 'PARTIAL_CATCHMENT');
  assert.ok(nsaMeta.monitoring_note.includes('Congresbury Yeo'));
  assert.deepEqual([...EA_FLOOD_AREA_CATALOG['112FWTUPH01'].primary_gauges], ['51130']);
  assert.deepEqual([...EA_FLOOD_AREA_CATALOG['112FWTUPH02'].primary_gauges], ['51130']);

  const axeCfg = JSON.parse(fs.readFileSync(path.resolve('src/js/config/catchments/axe_cheddar.json'), 'utf8'));
  const nowMs = Date.parse('2026-12-28T12:00:00Z');

  // Calm rollup
  const calmRollup = evaluateCatchmentGlobalRollup({}, axeCfg, { nowMs });
  assert.equal(calmRollup.globalStatus.bannerText, 'SYSTEM SECURE — ALL MONITORED AXE & CHEDDAR GAUGES NORMAL');
  assert.equal(calmRollup.globalStatus.topSeverity, 5);
  assert.equal(calmRollup.isTideLocked, false);

  // Relative 52229 >= 0.36 mASD escalates ALERT without leaking BRUE & SHEPPEY copy
  const alertRollup = evaluateCatchmentGlobalRollup({
    '52229-level-1-i-15_min-mASD': [{ dateTime: '2026-12-28T11:55:00Z', value: 0.40 }]
  }, axeCfg, { nowMs });
  assert.equal(alertRollup.globalStatus.topSeverity, 4);
  assert.ok(alertRollup.globalStatus.bannerText.includes('CHEDDAR GORGE'));

  // EA warning escalation uses Axe & Cheddar label, never Brue & Sheppey
  const eaWarnRollup = evaluateCatchmentGlobalRollup({}, axeCfg, {
    nowMs,
    eaWarningsSummary: { active_count: 1, has_severe_warning: false, has_flood_warning: false, has_flood_alert: true }
  });
  assert.ok(eaWarnRollup.globalStatus.bannerText.includes('AXE & CHEDDAR'));
  assert.ok(!eaWarnRollup.globalStatus.bannerText.includes('BRUE'));

  // Empty-road guard in roads_eval.js
  const axeRoads = evaluateRoadNetwork({}, null, { catchmentId: 'axe_cheddar' });
  assert.equal(axeRoads.counts.all, 0);
  assert.deepEqual(axeRoads.corridors_list, []);
  assert.equal(axeRoads.summary_badge.label, 'NO STAGE-MONITORED ROADS');

  // Empty-road guard in app.js (updateRoadStatusSummaryBanner) + carry-forward #81 in roads.js (updateSummaryCards)
  const elements = new Map();
  const makeEl = (id) => {
    const el = { id, className: '', innerHTML: '', textContent: '' };
    elements.set(id, el);
    return el;
  };
  const roadBanner = makeEl('road-status-summary-banner');
  const alertBanner = makeEl('alert-banner');
  const prevDoc = globalThis.document;
  globalThis.document = { getElementById: (id) => elements.get(id) || null };
  try {
    updateRoadStatusSummaryBanner(axeRoads);
    assert.ok(roadBanner.innerHTML.includes('No stage-monitored road corridors in catchment (check Travel Somerset)'));

    updateSummaryCards({ impassable: 0, encroaching: 0, passable: 2, all: 2 }, { allUnsurveyed: true });
    assert.equal(alertBanner.textContent, 'ROAD NETWORK NOMINAL: No active EA road flood warnings (2 routes — surveys pending)');

    updateSummaryCards({ impassable: 0, encroaching: 0, passable: 0, all: 0 });
    assert.ok(alertBanner.textContent.includes('NO STAGE-MONITORED ROAD CORRIDORS IN CATCHMENT'));
  } finally {
    globalThis.document = prevDoc;
  }

  // Carry-forward #81/#82: non-Somerset update text must not mention Somerset forecast
  const axeUpdateText = formatPatchUpdateText({
    catchmentId: 'axe_cheddar',
    nowMs,
    roads: [],
    forecast: null
  });
  assert.ok(axeUpdateText.includes('Somerset River Axe & Cheddar Yeo'));
  assert.ok(axeUpdateText.includes('No stage-monitored road corridors'));
});

test('Issue #88 HTTP API Isolation: /api/topology?catchment=axe_cheddar, /api/status?catchment=axe_cheddar, zero 112WAFTNSA bleed, and /api/summary.md', async () => {
  db.prepare(`
    INSERT OR REPLACE INTO ea_warning_events (
      warning_id, target_area_notation, area_name, severity_level, severity_label,
      time_raised, narrative, trigger_snapshot_json, associated_roads_json, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'W-NSA-1', '112WAFTNSA', 'North Somerset area', 3, 'Flood Alert',
    '2026-12-28T10:00:00Z', 'North Somerset flood alert', '{}', '[]', 'ACTIVE'
  );
  db.prepare(`
    INSERT OR REPLACE INTO ea_warning_events (
      warning_id, target_area_notation, area_name, severity_level, severity_label,
      time_raised, narrative, trigger_snapshot_json, associated_roads_json, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'W-SOM-CUR', '112FWFCUR10A', 'Curry Moor', 2, 'Flood Warning',
    '2026-12-28T10:00:00Z', 'Curry Moor flood warning', '{}', '["cuts_road"]', 'ACTIVE'
  );

  db.prepare(`
    INSERT OR REPLACE INTO ea_warning_events (
      warning_id, target_area_notation, area_name, severity_level, severity_label,
      time_raised, narrative, trigger_snapshot_json, associated_roads_json, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'W-ESR-1', '112WAFTESR', 'East Somerset Rivers', 3, 'Flood Alert',
    '2026-12-28T10:00:00Z', 'East Somerset flood alert', '{}', '[]', 'ACTIVE'
  );
  const insertTe = db.prepare(`
    INSERT INTO telemetry_events (
      asset_type, asset_id, from_state, to_state, severity_tier, start_time, narrative, status, catchment_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?)
  `);
  insertTe.run('gauge', '52205', 'NORMAL', 'ALERT', 3, '2026-12-28T10:05:00Z', 'Wookey alert', 'axe_cheddar');
  insertTe.run('gauge', '52229', 'NORMAL', 'ALERT', 3, '2026-12-28T10:06:00Z', 'Cheddar alert', 'axe_cheddar');
  insertTe.run('gauge', '52206', 'NORMAL', 'ALERT', 3, '2026-12-28T10:07:00Z', 'Clyse Hole alert', 'brue_sheppey');
  insertTe.run('gauge', '52118', 'NORMAL', 'ALERT', 3, '2026-12-28T10:08:00Z', 'Hookbridge alert', 'tone');
  const axeTopoRes = await httpGet('/api/topology?catchment=axe_cheddar');
  assert.equal(axeTopoRes.status, 200);
  const axeTopo = JSON.parse(axeTopoRes.body);
  assert.equal(axeTopo.catchment_id, 'axe_cheddar');
  assert.equal(axeTopo.tidal_intelligence, null);
  assert.equal(axeTopo.wave_lag, null);
  assert.equal(axeTopo.nodes.length, 3);
  assert.equal(axeTopo.nodes.find(n => n.id === '52229').stage_mAOD, null);
  assert.equal(typeof axeTopo.nodes.find(n => n.id === '52229').stage_local, 'number');
  assert.equal(axeTopo.nodes.find(n => n.id === '51130').crest_elevation_mAOD, undefined);
  const axeTopoValid = validateApiTopologyPayload(axeTopo);
  assert.equal(axeTopoValid.valid, true, axeTopoValid.errors.join('; '));

  // Axe /api/status
  const axeStatusRes = await httpGet('/api/status?catchment=axe_cheddar');
  assert.equal(axeStatusRes.status, 200);
  const axeStatus = JSON.parse(axeStatusRes.body);
  assert.equal(axeStatus.catchment_id, 'axe_cheddar');
  assert.equal(axeStatus.tidal_intelligence, null);
  assert.equal(axeStatus.wave_lag, null);
  assert.equal(axeStatus.catchment_saturation, null);
  assert.equal(axeStatus.ea_warnings.active_count, 1);
  assert.deepEqual(axeStatus.ea_warnings.target_areas_active, ['112WAFTNSA']);
  assert.equal(axeStatus.roads.counts.all, 0);
  assert.deepEqual(axeStatus.roads.corridors_list, []);
  const axeStatusValid = validateApiStatusPayload(axeStatus);
  assert.equal(axeStatusValid.valid, true, axeStatusValid.errors.join('; '));

  // Zero 112WAFTNSA / 112WAFTESR / Axe / Brue bleed into Somerset /api/status (ea_warnings & active_events) or /api/events?catchment=somerset
  const somStatus = JSON.parse((await httpGet('/api/status')).body);
  assert.ok(!somStatus.ea_warnings.target_areas_active.includes('112WAFTNSA'), '112WAFTNSA must not bleed into Somerset');
  assert.ok(!somStatus.ea_warnings.target_areas_active.includes('112WAFTESR'), '112WAFTESR must not bleed into Somerset');
  const somActiveAssets = (somStatus.active_events || []).map(e => e.asset_id);
  assert.ok(somActiveAssets.includes('52118'), 'Somerset /api/status active_events should retain Tone station 52118');
  assert.ok(!somActiveAssets.includes('52205') && !somActiveAssets.includes('52229'), 'Axe events must not leak into Somerset active_events');
  assert.ok(!somActiveAssets.includes('52206'), 'Brue events must not leak into Somerset active_events');

  const somEventsRes = await httpGet('/api/events?catchment=somerset&window=all&min_severity=1&limit=50');
  assert.equal(somEventsRes.status, 200);
  const somEvents = JSON.parse(somEventsRes.body);
  assert.equal(somEvents.window_summary.total_gauge_count, 14, 'Somerset ?catchment=somerset should count all 14 Basin_4z gauges including 52129 isle_upland');
  const somTimelineAssets = (somEvents.timeline || []).map(e => e.target_area_notation || e.asset_id);
  const somEventAssets = (somEvents.events || []).map(e => e.asset_id);
  assert.ok(somTimelineAssets.includes('112FWFCUR10A'), 'Somerset /api/events should retain Somerset EA area');
  assert.ok(somEventAssets.includes('52118'), 'Somerset /api/events should retain Tone telemetry event');
  assert.ok(!somTimelineAssets.includes('112WAFTNSA'), '112WAFTNSA must not leak into /api/events?catchment=somerset');
  assert.ok(!somTimelineAssets.includes('112WAFTESR'), '112WAFTESR must not leak into /api/events?catchment=somerset');
  for (const excludedId of ['52205', '52229', '52206']) {
    assert.ok(!somTimelineAssets.includes(excludedId) && !somEventAssets.includes(excludedId), `${excludedId} must not leak into Somerset /api/events`);
  }

  // Unscoped GET /api/events (no catchment param) remains global for backward compatibility
  const unscopedEvents = JSON.parse((await httpGet('/api/events?window=all&min_severity=1&limit=50')).body);
  const unscopedTimelineAssets = (unscopedEvents.timeline || []).map(e => e.target_area_notation || e.asset_id);
  assert.ok(unscopedTimelineAssets.includes('112WAFTNSA') && unscopedTimelineAssets.includes('112FWFCUR10A'));

  const brueStatus = JSON.parse((await httpGet('/api/status?catchment=brue_sheppey')).body);
  assert.ok(!brueStatus.ea_warnings.target_areas_active.includes('112WAFTNSA'), '112WAFTNSA must not bleed into Brue & Sheppey');

  // /api/rainfall schema valid across 6 zones & 21 stations
  const rainRes = await httpGet('/api/rainfall');
  assert.equal(rainRes.status, 200);
  const rainJson = JSON.parse(rainRes.body);
  assert.equal(rainJson.stations.length, 21);
  assert.equal(validateApiRainfallPayload(rainJson).valid, true);

  // /api/summary.md?catchment=axe_cheddar & ?format=update&catchment=axe_cheddar scope cleanly without Somerset/Brue leakage
  const mdAxeRes = await httpGet('/api/summary.md?catchment=axe_cheddar');
  assert.equal(mdAxeRes.status, 200);
  assert.ok(mdAxeRes.body.includes('# Somerset River Axe & Cheddar Yeo Flood Telemetry'));
  assert.ok(mdAxeRes.body.includes('52205') && mdAxeRes.body.includes('52229') && mdAxeRes.body.includes('51130'));
  assert.ok(mdAxeRes.body.includes('112WAFTNSA'));
  assert.ok(!mdAxeRes.body.includes('Hookbridge Spillway'), 'Axe summary must exclude Somerset spillways');
  assert.ok(!mdAxeRes.body.includes('Bruton Dam'), 'Axe summary must exclude Brue gauges');

  const updAxeRes = await httpGet('/api/summary.md?format=update&catchment=axe_cheddar');
  assert.equal(updAxeRes.status, 200);
  assert.ok(updAxeRes.body.includes('Somerset River Axe & Cheddar Yeo'));
  assert.ok(!updAxeRes.body.includes('Met Office'), 'Non-Somerset ?format=update must not pass Somerset forecast');
});

test('Issue #88 fluvial_corridor Card Rendering: renders 52205, 51130 (Pending EA Stage Threshold), and 52229 (REL • No mAOD)', () => {
  const axeCfg = JSON.parse(fs.readFileSync(path.resolve('src/js/config/catchments/axe_cheddar.json'), 'utf8'));
  const mockUi = {
    renderHeroSpillwayBanner: (opts) => `<div class="hero-banner">${opts.title} ${opts.mainMetricValue} ${opts.clearanceText}</div>`,
    renderSingleSparkline: () => '<svg class="sparkline"></svg>',
    createMoorCard: (opts) => ({
      tagName: 'ARTICLE',
      className: 'moor-card',
      id: opts.cardId,
      innerHTML: `<h3>${opts.title}</h3><span class="river-tag">${opts.riverTag}</span><span class="status-badge">${opts.eval.label}</span>${opts.heroBanner}${opts.pills.map(p => p.html).join('|')}`
    }),
    createMoorFallbackCard: (id, title) => ({ tagName: 'ARTICLE', className: 'moor-card fallback', id, innerHTML: title })
  };

  const nextContainer = {
    children: [],
    appendChild(node) { this.children.push(node); }
  };
  renderCatchmentDashboardCards(axeCfg.dashboard_cards, {
    telemetry: {
      dbMeasures: {
        '52205-level-stage-i-15_min-mASD': [{ dateTime: '2026-12-28T12:00:00Z', value: 0.686 }],
        '52229-level-1-i-15_min-mASD': [{ dateTime: '2026-12-28T12:00:00Z', value: 0.264 }],
        '51130-level-stage-i-15_min-mAOD': [{ dateTime: '2026-12-28T12:00:00Z', value: 3.285 }]
      },
      freshnessNowMs: Date.parse('2026-12-28T12:00:00Z')
    },
    ui: mockUi,
    evals: []
  }, nextContainer);

  assert.equal(nextContainer.children.length, 2);
  const axeHtml = nextContainer.children[0].innerHTML;
  const cheddarHtml = nextContainer.children[1].innerHTML;
  assert.ok(axeHtml.includes('28.60') && axeHtml.includes('Pending EA Stage Threshold'));
  assert.ok(cheddarHtml.includes('REL • No mAOD') && cheddarHtml.includes('0.36'));

  // getRainfallBadgeMeta for Axe-only live rainfall
  const axeOnlyRain = aggregateCatchmentRainfall({
    '52201': [{ dateTime: '2026-12-28T11:45:00Z', value: 1.4 }]
  }, { nowMs: Date.parse('2026-12-28T12:00:00Z') });
  const badgeMeta = getRainfallBadgeMeta(axeOnlyRain);
  assert.ok(badgeMeta.headerSuffix.includes('Axe & Cheddar only'));

  // EA warnings panel strip recognizes Axe cards
  assert.ok(DASHBOARD_CARD_EA_AREAS['card-axe-corridor']);
  const axeStrip = buildCardEAWarningStripHtml('card-axe-corridor', [{
    target_area_notation: '112WAFTNSA',
    area_name: 'North Somerset area',
    severity_level: 3,
    is_monitored_catchment: true
  }]);
  assert.ok(axeStrip.includes('North Somerset area'));
});

test('Issue #88 Stale-but-calm fluvial_corridor parity: 48h-old calm telemetry emits DATA DEGRADED instead of false HIGH WATER', () => {
  const axeCfg = JSON.parse(fs.readFileSync(path.resolve('src/js/config/catchments/axe_cheddar.json'), 'utf8'));
  const nowMs = Date.parse('2026-12-28T12:00:00Z');
  const stale48hIso = new Date(nowMs - 48 * 3600 * 1000).toISOString();
  const staleDbMeasures = {
    '52205-level-stage-i-15_min-mASD': [{ dateTime: stale48hIso, value: 0.44 }], // 28.356 mAOD (< 28.68 alert)
    '52229-level-1-i-15_min-mASD': [{ dateTime: stale48hIso, value: 0.24 }],     // 0.24 mASD (< 0.36 alert)
    '51130-level-stage-i-15_min-mAOD': [{ dateTime: stale48hIso, value: 3.45 }]
  };

  const mockUi = {
    renderHeroSpillwayBanner: (opts) => `<div class="hero-banner">${opts.title} ${opts.mainMetricValue}</div>`,
    renderSingleSparkline: () => '<svg class="sparkline"></svg>',
    createMoorCard: (opts) => ({ tagName: 'ARTICLE', className: 'moor-card', id: opts.cardId, innerHTML: opts.eval.label }),
    createMoorFallbackCard: (id, title) => ({ tagName: 'ARTICLE', className: 'moor-card fallback', id, innerHTML: title })
  };
  const nextContainer = { children: [], appendChild(node) { this.children.push(node); } };
  const clientEvals = [];

  renderCatchmentDashboardCards(axeCfg.dashboard_cards, {
    telemetry: { dbMeasures: staleDbMeasures, freshnessNowMs: nowMs },
    ui: mockUi,
    evals: clientEvals
  }, nextContainer);

  assert.equal(clientEvals.length, 2);
  assert.equal(clientEvals.every(e => e.isOffline === true), true, 'stale fluvial_corridor cards must mark isOffline for banner parity');

  const clientGlobal = aggregateGlobalStatus(clientEvals, false, { active_count: 1, has_severe_warning: false, has_flood_warning: false }, {
    hasTidalOutfall: false,
    nominalBanner: axeCfg.status_rollup.nominal_banner,
    normalScopeLabel: axeCfg.status_rollup.normal_scope_label
  });
  assert.ok(clientGlobal.bannerText.includes('DATA DEGRADED'), `Expected DATA DEGRADED banner, got: ${clientGlobal.bannerText}`);
  assert.ok(!clientGlobal.bannerText.includes('HIGH WATER'), `Must never emit false HIGH WATER for stale calm gauges: ${clientGlobal.bannerText}`);

  const backendGlobal = evaluateCatchmentGlobalRollup(staleDbMeasures, axeCfg, {
    nowMs,
    eaWarningsSummary: { active_count: 1, has_severe_warning: false, has_flood_warning: false }
  });
  assert.ok(backendGlobal.globalStatus.bannerText.includes('DATA DEGRADED'));
  assert.ok(!backendGlobal.globalStatus.bannerText.includes('HIGH WATER'));
});
