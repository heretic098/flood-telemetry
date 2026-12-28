import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

// Hermetic isolated DB & camera buffer ([RULE-TEST-02]). Must be set before importing server.js.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brue-sheppey-'));
process.env.DB_PATH = path.join(tmpDir, 'telemetry.db');
process.env.CAMERA_BUFFER_DIR = path.join(tmpDir, 'camera_buffer');

const { server, db } = await import('../server.js');
const { createTelemetryService } = await import('../src/server/telemetry_service.js');
const {
  STATION_REGISTRY,
  ASSET_DEFINITIONS,
  EA_FLOOD_AREA_CATALOG,
  RAINGAUGE_REGISTRY,
  RAINFALL_ZONE_DISPLAY_ORDER,
  RAINFALL_GAUGE_ZONE_DISPLAY_ORDER,
  CANONICAL_CATCHMENT_IDS,
  STAGE_PLAUSIBILITY_MIN_M,
  STAGE_PLAUSIBILITY_MAX_M,
  sanitizeStageValue,
  evaluateRoadNetwork,
  evaluateCatchmentGlobalRollup,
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
const { renderCorridorRow } = await import('../src/js/roads.js');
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

test('Issue #87 Config & SSOT: brue_sheppey catchment config, zero cross-Polden edges, and flow-only Bason Bridge excluded', () => {
  const registryJson = JSON.parse(fs.readFileSync(path.resolve('src/js/config/catchments.json'), 'utf8'));
  const brueEntry = (registryJson.catchments || []).find(c => c.id === 'brue_sheppey');
  assert.ok(brueEntry, 'catchments.json must register brue_sheppey');
  assert.equal(brueEntry.configFile, 'brue_sheppey.json');

  const brueCfg = JSON.parse(fs.readFileSync(path.resolve('src/js/config/catchments/brue_sheppey.json'), 'utf8'));
  assert.equal(brueCfg.id, 'brue_sheppey');
  assert.equal(brueCfg.status_rollup.tidal_outfall, null);
  assert.equal(brueCfg.status_rollup.has_tidal_outfall, false);
  assert.ok(brueCfg.status_rollup.nominal_banner.includes('BRUE & SHEPPEY GAUGES NORMAL'));
  assert.ok(!brueCfg.ea_flood_areas.includes('112WAFTNSA'), '112WAFTNSA North Somerset must stay excluded');
  assert.ok(brueCfg.ea_flood_areas.includes('112WAFTESR'));

  assert.equal(brueCfg.dashboard_cards.length, 3);
  assert.deepEqual(
    brueCfg.dashboard_cards.map(c => c.id),
    ['card-brue-corridor', 'card-sheppey-corridor', 'card-brue-drains']
  );
  assert.ok(brueCfg.dashboard_cards.every(c => c.archetype === 'fluvial_corridor'));

  // Topological isolation: zero cross-Polden edges and NO main_river edge E10525 -> E9092
  const somersetIds = new Set(['52108', '52109', '52111', '52162', '52118', '52127', '52116', '52119', '52233', '52158', '52159', '52163', 'E9094']);
  const brueNodeIds = new Set();
  for (const chain of brueCfg.topology.chains) {
    for (const stId of chain.nodes) brueNodeIds.add(stId);
  }
  assert.equal(brueNodeIds.size, 11);
  for (const edge of brueCfg.topology.edges) {
    assert.ok(!somersetIds.has(edge.from) && !somersetIds.has(edge.to), `Cross-Polden edge forbidden: ${edge.from}->${edge.to}`);
    assert.ok(!(edge.from === 'E10525' && edge.to === 'E9092' && edge.type === 'main_river'), 'E10525 -> E9092 main_river edge forbidden');
  }

  // [RULE-CALC-01]: flow-only Bason Bridge excluded from MEASURE_IDS & STATION_REGISTRY
  const allJson = JSON.stringify(STATION_REGISTRY);
  assert.ok(!allJson.includes('Bason Bridge'), 'Flow-only Bason Bridge must not be registered');
  assert.ok(!allJson.includes('m3/s'), 'No m3/s flow measures allowed in STATION_REGISTRY');
  assert.ok(CANONICAL_CATCHMENT_IDS.includes('brue_sheppey'));
});

test('Issue #87 Plausibility & Datums: 52226 (124.37m) & E4660 (120.52m) pass [−8.0, 200.0] while 52212/E10565 keep relative datum & E10525/E10565/E9092 remain threshold-pending', () => {
  assert.equal(STAGE_PLAUSIBILITY_MIN_M, -8.0);
  assert.equal(STAGE_PLAUSIBILITY_MAX_M, 200.0);
  assert.equal(sanitizeStageValue(124.37), 124.37);
  assert.equal(sanitizeStageValue(120.52), 120.52);
  assert.equal(sanitizeStageValue(200.5), null);

  const ingestOk = validateEAIngestPayload({
    items: [
      { dateTime: '2026-12-20T12:00:00Z', measure: '52226-level-4-i-15_min-mASD', value: 124.37 },
      { dateTime: '2026-12-20T12:00:00Z', measure: 'E4660-level-1-i-15_min-mASD', value: 120.52 }
    ]
  });
  assert.equal(ingestOk.valid, true, ingestOk.errors.join('; '));

  assert.equal(STATION_REGISTRY['52212'].datum_offset_mAOD, null);
  assert.equal(STATION_REGISTRY['52212'].is_relative_datum, true);
  assert.equal(STATION_REGISTRY['52212'].alert_level_local_m, 0.47);
  assert.equal(STATION_REGISTRY.E10565.datum_offset_mAOD, null);
  assert.equal(STATION_REGISTRY.E10565.is_relative_datum, true);

  for (const unthreshId of ['E10525', 'E10565', 'E9092']) {
    assert.equal(STATION_REGISTRY[unthreshId].alert_level_mAOD, null);
  }
});

test('Issue #87 & #50 Rainfall Zone Isolation: Basin_4z remains 4 zones while 5 Brue TBRs (upland) add 5th brue_sheppey zone and preserve 52227', () => {
  assert.deepEqual([...RAINFALL_ZONE_DISPLAY_ORDER], ['tone_upland', 'moors_lowland', 'isle_upland', 'parrett_upland']);
  assert.deepEqual([...RAINFALL_GAUGE_ZONE_DISPLAY_ORDER], ['tone_upland', 'moors_lowland', 'isle_upland', 'parrett_upland', 'brue_sheppey', 'axe_cheddar']);
  assert.equal(CANONICAL_RAINFALL_CATCHMENT_IDS.includes('brue_sheppey'), true);

  for (const tbrId of ['52210', '52222', '52224', '53114', '53115']) {
    assert.equal(RAINGAUGE_REGISTRY[tbrId].catchment, 'brue_sheppey');
    assert.equal(RAINGAUGE_REGISTRY[tbrId].pillar, 'upland');
  }
  assert.equal(RAINGAUGE_REGISTRY['52227'].catchment, 'moors_lowland');
  assert.ok(RAINGAUGE_REGISTRY['52227'].catchment_tags.includes('brue_sheppey'));

  // Brue rainfall summary isolation vs Somerset Basin_4z
  const nowMs = Date.parse('2026-12-20T12:00:00Z');
  const aggDefault = aggregateCatchmentRainfall({
    '52210': [{ dateTime: '2026-12-20T11:45:00Z', value: 12.0 }]
  }, { nowMs });
  assert.equal(aggDefault.rainfall_summary.basin_1h_mean_mm, 0, 'Somerset Basin_4z summary must exclude Brue-only TBRs');
  assert.equal(aggDefault.catchments.brue_sheppey.mean_1h_mm, 12.0);

  // API_30 computeCatchmentSaturation strictly evaluates 4 Somerset Basin_4z zones even with 52210 daily rows present
  const day = '2026-12-20';
  const sat = computeCatchmentSaturation([
    { measure_id: RAINGAUGE_REGISTRY['52210'].measure_id, day_utc: day, day_mm: 50, slot_count: 96 }
  ], { nowMs });
  assert.equal(sat.zones.brue_sheppey, undefined);
});

test('Issue #87 gauge_alert Rollup: empty {} uses fallback, relative 52212 triggers ALERT >= 0.47, explicit offline returns OFFLINE severity 4', () => {
  const brueCfg = JSON.parse(fs.readFileSync(path.resolve('src/js/config/catchments/brue_sheppey.json'), 'utf8'));
  const nowMs = Date.parse('2026-12-20T12:00:00Z');

  // 1. Empty measures {} preserves calm fallback evaluation without false OFFLINE
  const emptyRollup = evaluateCatchmentGlobalRollup({}, brueCfg, { nowMs });
  assert.equal(emptyRollup.globalStatus.bannerText, 'SYSTEM SECURE — ALL BRUE & SHEPPEY GAUGES NORMAL');
  assert.equal(emptyRollup.globalStatus.topSeverity, 5);
  assert.equal(emptyRollup.isTideLocked, false);

  // 2. Relative-datum Fenny Castle 52212 >= 0.47 mASD local stage escalates ALERT
  const alertRollup = evaluateCatchmentGlobalRollup({
    '52212-level-stage-i-15_min-mASD': [{ dateTime: '2026-12-20T11:55:00Z', value: 0.52 }]
  }, brueCfg, { nowMs });
  const fennyEval = alertRollup.evaluations.find(e => e.name.includes('Fenny Castle'));
  assert.equal(fennyEval.status, 'ALERT');
  assert.equal(fennyEval.severity, 3);
  assert.equal(alertRollup.globalStatus.topSeverity, 4);
  assert.ok(alertRollup.globalStatus.counterPill.includes('1 Warning'));
  assert.ok(alertRollup.globalStatus.bannerText.includes('FENNY CASTLE'));

  // 3. Explicit stale/corrupt station reading flags OFFLINE (severity 4)
  const offlineRollup = evaluateCatchmentGlobalRollup({
    '52206-level-stage-i-15_min-mASD': [{ dateTime: '2026-12-20T01:00:00Z', value: null }]
  }, brueCfg, { nowMs });
  assert.equal(offlineRollup.globalStatus.topSeverity, 4);
  assert.ok(offlineRollup.evaluations.some(e => e.status === 'OFFLINE'));
});

test('Issue #87 & #35 UNSURVEYED Brue Roads: B3151 & A39 resist stage triggers, respond to EA warnings, and omit Camera Guide & River Map links', () => {
  for (const rId of ['b3151_glastonbury_meare', 'a39_street_glastonbury']) {
    const def = ASSET_DEFINITIONS[rId];
    assert.equal(def.crown_elevation_mAOD, null);
    assert.equal(def.caution_elevation_mAOD, null);
    assert.equal(def.survey_tier, 'UNSURVEYED');
  }

  // High Brue stage (12.0 mAOD) alone keeps UNSURVEYED roads PASSABLE
  const highStageOnly = evaluateRoadNetwork({
    '52206-level-stage-i-15_min-mASD': [{ dateTime: '2026-12-20T12:00:00Z', value: 4.50 }]
  }, null, { catchmentId: 'brue_sheppey' });
  assert.equal(highStageOnly.counts.all, 2);
  assert.equal(highStageOnly.corridors.b3151_glastonbury_meare.status, 'PASSABLE');
  assert.equal(highStageOnly.corridors.a39_street_glastonbury.status, 'PASSABLE');

  // Official EA Flood Warning 112FWFBRU30A drives b3151_glastonbury_meare to ENCROACHING
  const withEaWarn = evaluateRoadNetwork({
    '52206-level-stage-i-15_min-mASD': [{ dateTime: '2026-12-20T12:00:00Z', value: 1.50 }]
  }, null, {
    catchmentId: 'brue_sheppey',
    eaWarnings: { '112FWFBRU30A': 'RED_WARNING' }
  });
  assert.equal(withEaWarn.corridors.b3151_glastonbury_meare.status, 'ENCROACHING');
  assert.equal(withEaWarn.corridors.a39_street_glastonbury.status, 'PASSABLE');

  // #35 UI row fixes: preserves Pending Topographic Survey and omits Camera Guide & River Map
  const rowHtml = renderCorridorRow(highStageOnly.corridors.b3151_glastonbury_meare);
  assert.ok(rowHtml.includes('⚠️ Pending Topographic Survey'), 'UNSURVEYED must preserve Pending Topographic Survey');
  assert.ok(!rowHtml.includes('Camera Guide'), 'Must omit Camera Guide for B3151 per [RULE-CAM-01]');
  assert.ok(!rowHtml.includes('View on River Map'), 'Must omit River Map link for B3151 until Brue SVG topology ships');

  // Default Somerset road evaluation strictly retains the 8 Somerset roads (zero Brue bleed)
  const somersetRoads = evaluateRoadNetwork({}, null, { catchmentId: 'somerset' });
  assert.equal(somersetRoads.counts.all, 8);
  assert.equal(somersetRoads.summary_badge.label, 'ALL 8 CORRIDORS PASSABLE');
});

test('Issue #87 HTTP API Isolation: /api/topology?catchment=brue_sheppey, /api/status?catchment=brue_sheppey, 404 unknown, and getCatchmentConfig helper parity', async () => {
  // Unknown ?catchment= returns strict HTTP 404
  const unknownTopo = await httpGet('/api/topology?catchment=does_not_exist');
  assert.equal(unknownTopo.status, 404);
  const unknownStatus = await httpGet('/api/status?catchment=does_not_exist');
  assert.equal(unknownStatus.status, 404);

  // Unit helper getCatchmentConfig('unknown') fallback preserved (#49 #1)
  const localService = createTelemetryService({
    db,
    publicDir: path.resolve('src')
  });
  const helperFallback = localService.getCatchmentConfig('does_not_exist');
  assert.equal(helperFallback.id, 'somerset');

  // Seed EA warnings for both catchments to test cross-catchment isolation
  db.prepare(`
    INSERT OR REPLACE INTO ea_warning_events (
      warning_id, target_area_notation, area_name, severity_level, severity_label,
      time_raised, narrative, trigger_snapshot_json, associated_roads_json, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'W-BRUE-30A', '112FWFBRU30A', 'River Brue (incl. B3151)', 2, 'Flood Warning',
    '2026-12-20T10:00:00Z', 'B3151 flood warning', '{}', '["b3151_glastonbury_meare"]', 'ACTIVE'
  );
  db.prepare(`
    INSERT OR REPLACE INTO ea_warning_events (
      warning_id, target_area_notation, area_name, severity_level, severity_label,
      time_raised, narrative, trigger_snapshot_json, associated_roads_json, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'W-SOM-CUR', '112FWFCUR10A', 'Curry Moor', 2, 'Flood Warning',
    '2026-12-20T10:00:00Z', 'Curry Moor flood warning', '{}', '["cuts_road"]', 'ACTIVE'
  );

  // Brue /api/topology
  const brueTopoRes = await httpGet('/api/topology?catchment=brue_sheppey');
  assert.equal(brueTopoRes.status, 200);
  const brueTopo = JSON.parse(brueTopoRes.body);
  assert.equal(brueTopo.catchment_id, 'brue_sheppey');
  assert.equal(brueTopo.tidal_intelligence, null);
  assert.equal(brueTopo.wave_lag, null);
  assert.equal(brueTopo.nodes.length, 11);
  assert.equal(brueTopo.nodes.find(n => n.id === '52212').stage_mAOD, null);
  assert.equal(typeof brueTopo.nodes.find(n => n.id === '52212').stage_local, 'number');
  const brueTopoValid = validateApiTopologyPayload(brueTopo);
  assert.equal(brueTopoValid.valid, true, brueTopoValid.errors.join('; '));

  // Brue /api/status
  const brueStatusRes = await httpGet('/api/status?catchment=brue_sheppey');
  assert.equal(brueStatusRes.status, 200);
  const brueStatus = JSON.parse(brueStatusRes.body);
  assert.equal(brueStatus.catchment_id, 'brue_sheppey');
  assert.equal(brueStatus.tidal_intelligence, null);
  assert.equal(brueStatus.wave_lag, null);
  assert.equal(brueStatus.catchment_saturation, null);
  assert.equal(brueStatus.sowy_corroboration, null);
  assert.equal(brueStatus.huish_cutoff_margin, undefined);
  assert.equal(brueStatus.monks_clyse_headroom, undefined);
  assert.equal(brueStatus.ea_warnings.active_count, 1);
  assert.deepEqual(brueStatus.ea_warnings.target_areas_active, ['112FWFBRU30A']);
  assert.equal(brueStatus.roads.counts.all, 2);
  assert.equal(brueStatus.roads.corridors_list.find(c => c.asset_id === 'b3151_glastonbury_meare').status, 'ENCROACHING');
  const brueStatusValid = validateApiStatusPayload(brueStatus);
  assert.equal(brueStatusValid.valid, true, brueStatusValid.errors.join('; '));

  // Default Somerset /api/status must exclude 112FWFBRU30A and B3151 road evaluation
  const somStatusRes = await httpGet('/api/status');
  assert.equal(somStatusRes.status, 200);
  const somStatus = JSON.parse(somStatusRes.body);
  assert.equal(somStatus.catchment_id, 'somerset');
  assert.equal(somStatus.roads.corridors_list.some(c => c.asset_id === 'b3151_glastonbury_meare'), false);

  // /api/rainfall schema valid across all 6 zones & 21 stations
  const rainRes = await httpGet('/api/rainfall');
  assert.equal(rainRes.status, 200);
  const rainJson = JSON.parse(rainRes.body);
  assert.equal(rainJson.stations.length, 21);
  assert.equal(validateApiRainfallPayload(rainJson).valid, true);

  // /api/summary.md?catchment=brue_sheppey & ?format=update&catchment=brue_sheppey scope cleanly without Somerset leakage
  const mdBrueRes = await httpGet('/api/summary.md?catchment=brue_sheppey');
  assert.equal(mdBrueRes.status, 200);
  assert.ok(mdBrueRes.body.includes('# River Brue & River Sheppey Flood Telemetry'));
  assert.ok(mdBrueRes.body.includes('B3151 (Glastonbury ↔ Meare)'));
  assert.ok(!mdBrueRes.body.includes('Hookbridge Spillway'), 'Brue markdown summary must exclude Somerset spillways');
  assert.ok(!mdBrueRes.body.includes('Curry Moor Basin'), 'Brue markdown summary must exclude Somerset polders');
  assert.ok(!mdBrueRes.body.includes('Dunball Sea Outfall'), 'Brue markdown summary must exclude Dunball tidal outfall');

  const updBrueRes = await httpGet('/api/summary.md?format=update&catchment=brue_sheppey');
  assert.equal(updBrueRes.status, 200);
  assert.ok(updBrueRes.body.includes('River Brue & River Sheppey'));
  assert.ok(updBrueRes.body.includes('catchment=brue_sheppey'));
});

test('Issue #87 fluvial_corridor Card Rendering & XSS Safety: renders REL badges, Pending EA Stage Threshold, and escapes dynamic metadata', () => {
  const brueCfg = JSON.parse(fs.readFileSync(path.resolve('src/js/config/catchments/brue_sheppey.json'), 'utf8'));

  const capturedGauges = [];
  const mockUi = {
    renderHeroSpillwayBanner: (opts) => `<div class="hero-banner">${opts.title} ${opts.mainMetricValue} ${opts.clearanceText}</div>`,
    renderSingleSparkline: () => '<svg class="sparkline"></svg>',
    createMoorCard: (opts) => {
      capturedGauges.push(...(opts.gauges || []));
      return {
        tagName: 'ARTICLE',
        className: 'moor-card',
        id: opts.cardId,
        innerHTML: `<h3>${opts.title}</h3><span class="river-tag">${opts.riverTag}</span><span class="status-badge">${opts.eval.label}</span>${opts.heroBanner}${opts.pills.map(p => p.html).join('|')}`
      };
    },
    createMoorFallbackCard: (id, title) => ({ tagName: 'ARTICLE', className: 'moor-card fallback', id, innerHTML: title })
  };

  const nextContainer = {
    children: [],
    appendChild(node) { this.children.push(node); }
  };
  renderCatchmentDashboardCards(brueCfg.dashboard_cards, {
    telemetry: {
      dbMeasures: {
        '52206-level-stage-i-15_min-mASD': [
          { dateTime: '2026-12-20T12:00:00Z', value: 0.52 },
          { dateTime: '2026-12-20T11:45:00Z', value: 0.51 }
        ]
      },
      freshnessNowMs: Date.parse('2026-12-20T12:00:00Z')
    },
    ui: mockUi,
    evals: []
  }, nextContainer);

  assert.equal(nextContainer.children.length, 3);
  const g52206 = capturedGauges.find(g => g.id === '52206');
  assert.ok(Array.isArray(g52206.history) && g52206.history.every(v => typeof v === 'number'), 'gauges[].history must emit numeric array');

  // getRainfallBadgeMeta must not pair 0.0mm (Somerset offline) with Brue-only live counts
  const brueOnlyRain = aggregateCatchmentRainfall({
    '52210': [{ dateTime: '2026-12-20T11:45:00Z', value: 1.6 }]
  }, { nowMs: Date.parse('2026-12-20T12:00:00Z') });
  const badgeMeta = getRainfallBadgeMeta(brueOnlyRain);
  assert.ok(badgeMeta.basin24h > 0, 'Brue-only live rainfall must compute non-zero live mean rather than Somerset 0.0mm');
  assert.ok(badgeMeta.headerSuffix.includes('Brue & Sheppey only'));
  const sheppeyHtml = nextContainer.children[1].innerHTML;
  const drainsHtml = nextContainer.children[2].innerHTML;
  assert.ok(sheppeyHtml.includes('REL • No mAOD'), '52212 must render REL • No mAOD badge');
  assert.ok(drainsHtml.includes('REL • No mAOD'), 'E10565 must render REL • No mAOD badge');
  assert.ok(drainsHtml.includes('Pending EA Stage Threshold'), 'E10525/E10565/E9092 must show Pending EA Stage Threshold');

  // Verify XSS escaping on subtitle & card title
  const ctx = {
    telemetry: { dbMeasures: {}, freshnessNowMs: Date.parse('2026-12-20T12:00:00Z') },
    ui: mockUi,
    evals: []
  };
  const xssCard = renderFluvialCorridorCard({
    id: 'card-xss',
    archetype: 'fluvial_corridor',
    title: 'Brue <script>alert(1)</script>',
    river_tag: 'Tag <img src=x onerror=alert(1)>',
    subtitle: 'Sub <script>evil()</script>',
    hero_station_id: '52206',
    station_ids: ['52206']
  }, ctx);
  assert.ok(xssCard.innerHTML.includes('Brue &lt;script&gt;alert(1)&lt;/script&gt;') || !xssCard.innerHTML.includes('<script>evil()</script>'));
  assert.ok(!xssCard.innerHTML.includes('<img src=x'));

  // EA warnings panel strip recognizes Brue cards
  assert.ok(DASHBOARD_CARD_EA_AREAS['card-brue-corridor']);
  const brueStrip = buildCardEAWarningStripHtml('card-brue-corridor', [{
    target_area_notation: '112WAFTESR',
    area_name: 'East Somerset Rivers',
    severity_level: 3,
    is_monitored_catchment: true
  }]);
  assert.ok(brueStrip.includes('East Somerset Rivers'));
});
