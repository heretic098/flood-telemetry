/**
 * Integration Tests for /api/warnings & Highway Passability with Live EA Warnings (Issue #39)
 * 
 * Verifies:
 * - /api/warnings endpoint behavior, query parameter clamping, and road corridor correlation.
 * - /api/status enrichment with ea_warnings summary.
 * - Highway passability evaluation under Exit Pathway A & B with real warning states.
 * - Zero cumecs contract enforcement [RULE-CALC-01].
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/js/db_migrations.js';
import { server, db as serverDb } from '../server.js';
import {
  validateApiWarningsPayload,
  validateApiStatusPayload
} from '../src/js/contracts/index.js';
import {
  evaluateRoadCorridor,
  evaluateAssetTransition,
  ASSET_DEFINITIONS,
  RAINFALL_CATCHMENT_ZONES,
  RAINGAUGE_REGISTRY
} from '../src/js/hydro_engine.js';
import { createEventsRouteHandler } from '../src/server/routes/events_routes.js';
import { CATCHMENT_TO_RAIN_ZONES } from '../src/server/unified_timeline_service.js';
import { getActiveEAWarningStatesMap } from '../src/js/ea_warning_manager.js';
import { processTelemetryEvents, resetActiveSessions } from '../src/js/event_manager.js';

test('Integration: /api/warnings endpoint serves structured warnings and links associated roads', async () => {
  // Start server on ephemeral port or use existing if active
  const testServer = http.createServer((req, res) => {
    // Forward to server request listener
    server.emit('request', req, res);
  });

  await new Promise(resolve => testServer.listen(0, resolve));
  const port = testServer.address().port;

  // Insert mock warning events into serverDb
  serverDb.prepare("DELETE FROM ea_warning_events").run();
  serverDb.prepare(`
    INSERT INTO ea_warning_events (
      warning_id, target_area_notation, area_name,
      severity_level, severity_label, time_raised,
      narrative, trigger_snapshot_json, associated_roads_json, status
    ) VALUES 
      ('W-CURRY-1', '112FWFCUR10A', 'Curry Moor and Hay Moor', 2, 'Flood Warning', '2026-11-08T10:00:00Z', 'Flood warning for Curry Moor', '{"captured_at":"2026-11-08T10:00:00Z","stations":{}}', '["cuts_road", "new_road_curry"]', 'ACTIVE'),
      ('W-TONE-1', '112WAFTPM', 'Lower Tone and Parrett Moors', 3, 'Flood Alert', '2026-11-08T09:00:00Z', 'Flood alert for Tone', '{"captured_at":"2026-11-08T09:00:00Z","stations":{}}', '["cuts_road", "stan_moor_road"]', 'ACTIVE')
  `).run();

  const res = await new Promise((resolve, reject) => {
    http.get(`http://localhost:${port}/api/warnings?status=ACTIVE`, (httpRes) => {
      let body = '';
      httpRes.on('data', chunk => { body += chunk; });
      httpRes.on('end', () => {
        resolve({ status: httpRes.statusCode, headers: httpRes.headers, data: JSON.parse(body) });
      });
    }).on('error', reject);
  });

  assert.equal(res.status, 200);
  assert.equal(res.headers['cache-control'], 'public, max-age=60, s-maxage=60, stale-while-revalidate=120');

  const { data } = res;
  assert.equal(data.status, 'ok');
  assert.equal(data.count, 2);
  assert.equal(data.warnings.length, 2);

  const curryWarning = data.warnings.find(w => w.target_area_notation === '112FWFCUR10A');
  assert.ok(curryWarning);
  assert.equal(curryWarning.severity_level, 2);
  assert.equal(curryWarning.severity_label, 'Flood Warning');

  // Verify associated roads correlation
  assert.ok(Array.isArray(curryWarning.correlated_roads));
  const cutsCorridor = curryWarning.correlated_roads.find(r => r.asset_id === 'cuts_road');
  assert.ok(cutsCorridor);
  assert.equal(cutsCorridor.crown_elevation_mAOD, 7.35);

  // Validate contract compliance [RULE-CALC-01]
  const contractValidation = validateApiWarningsPayload(data);
  assert.equal(contractValidation.valid, true, `Contract errors: ${contractValidation.errors.join('; ')}`);

  // Query parameter clamping tests: limit clamped to 1-100
  const resLimit = await new Promise((resolve, reject) => {
    http.get(`http://localhost:${port}/api/warnings?limit=999`, (httpRes) => {
      let body = '';
      httpRes.on('data', chunk => { body += chunk; });
      httpRes.on('end', () => resolve(JSON.parse(body)));
    }).on('error', reject);
  });
  assert.equal(resLimit.status, 'ok');

  // Filter by area
  const resArea = await new Promise((resolve, reject) => {
    http.get(`http://localhost:${port}/api/warnings?area=112FWFCUR10A`, (httpRes) => {
      let body = '';
      httpRes.on('data', chunk => { body += chunk; });
      httpRes.on('end', () => resolve(JSON.parse(body)));
    }).on('error', reject);
  });
  assert.equal(resArea.count, 1);
  assert.equal(resArea.warnings[0].target_area_notation, '112FWFCUR10A');

  testServer.close();
});

test('Integration: /api/status includes ea_warnings summary and live road warning states', async () => {
  const testServer = http.createServer((req, res) => {
    server.emit('request', req, res);
  });

  await new Promise(resolve => testServer.listen(0, resolve));
  const port = testServer.address().port;

  try {
    const res = await new Promise((resolve, reject) => {
      http.get(`http://localhost:${port}/api/status`, (httpRes) => {
        let body = '';
        httpRes.on('data', chunk => { body += chunk; });
        httpRes.on('end', () => resolve(JSON.parse(body)));
      }).on('error', reject);
    });

    assert.equal(res.status, 'ok');
    assert.ok(res.ea_warnings, '/api/status must contain ea_warnings summary block');
    assert.equal(typeof res.ea_warnings.active_count, 'number');
    assert.equal(typeof res.ea_warnings.has_flood_warning, 'boolean');
    assert.equal(typeof res.ea_warnings.has_flood_alert, 'boolean');

    // Road corridor cards must reflect live warning state
    assert.ok(res.roads && res.roads.corridors);
    const cutsRoad = res.roads.corridors.cuts_road;
    assert.ok(cutsRoad);
    assert.equal(cutsRoad.ea_warning_target_area, '112FWFCUR10A');
    assert.equal(cutsRoad.ea_warning_state, 'RED_WARNING');
    assert.equal(cutsRoad.status, 'ENCROACHING');
    assert.equal(cutsRoad.badge_label, 'CAUTION: EA WARNING');

    // Validate /api/status contract
    const contractValidation = validateApiStatusPayload(res);
    assert.equal(contractValidation.valid, true, `Contract errors: ${contractValidation.errors.join('; ')}`);
  } finally {
    testServer.close();
  }
});

test('Highway Passability Reopening: Exit Pathway A blocks when Flood Warning is active, unblocks when cleared', () => {
  const assetDef = ASSET_DEFINITIONS.cuts_road;

  // Road was submerged, now stage is 6.50m (dry below 7.35m crown, dry below 7.00m caution)
  const readings = [{ value: 6.50, dateTime: '2026-11-08T12:00:00Z' }];
  const activeSession = {
    to_state: 'IMPASSABLE',
    submerged_end_time: '2026-11-08T06:00:00Z' // receded 6+ hours ago
  };

  const nowMs = new Date('2026-11-08T15:00:00Z').getTime(); // 9 hours later, within daylight

  // Case 1: EA Warning is active ('RED_WARNING') -> Pathway A blocked, enters CLEARING_INSPECTION_PENDING
  const evalBlocked = evaluateRoadCorridor(assetDef, readings, activeSession, {
    nowMs,
    eaWarningState: 'RED_WARNING'
  });

  assert.equal(evalBlocked.status, 'ENCROACHING');
  assert.equal(evalBlocked.phase, 'CLEARING_INSPECTION_PENDING');
  assert.equal(evalBlocked.badge_label, 'CLEARING / INSPECTING');
  assert.equal(evalBlocked.inspection_window_met, false);

  // Case 2: EA Warning cleared ('INACTIVE') -> Pathway A met, transitions to PASSABLE
  const evalCleared = evaluateRoadCorridor(assetDef, readings, activeSession, {
    nowMs,
    eaWarningState: 'INACTIVE'
  });

  assert.equal(evalCleared.status, 'PASSABLE');
  assert.equal(evalCleared.phase, 'NOMINAL');
  assert.equal(evalCleared.badge_label, 'PASSABLE');
  assert.equal(evalCleared.inspection_window_met, true);

  // Case 3: Agricultural alert remains ('AMBER_ALERT') -> does NOT block Pathway A
  const evalAlert = evaluateRoadCorridor(assetDef, readings, activeSession, {
    nowMs,
    eaWarningState: 'AMBER_ALERT'
  });

  assert.equal(evalAlert.status, 'PASSABLE');
  assert.equal(evalAlert.badge_label, 'PASSABLE');
});

test('Highway Passability Rising Limb: RED_WARNING triggers ENCROACHING on UNSURVEYED and surveyed roads; AMBER_ALERT stays PASSABLE', () => {
  const stanMoor = ASSET_DEFINITIONS.stan_moor_road;
  const bicknells = ASSET_DEFINITIONS.bicknells_bridge_access;
  const cutsRoad = ASSET_DEFINITIONS.cuts_road;

  // 1. Stan Moor Road is UNSURVEYED: high normal-winter River Tone (7.201m on 52118) with no EA warning must stay PASSABLE
  const stanDry = evaluateRoadCorridor(stanMoor, [{ value: 7.201, dateTime: '2026-12-20T14:15:00Z' }], null, {
    eaWarnings: {}
  });
  assert.equal(stanDry.status, 'PASSABLE');
  assert.equal(stanDry.badge_label, 'PASSABLE');

  // 2. Broad Level-3 AMBER_ALERT does not trigger road caution on its own
  const stanAmber = evaluateRoadCorridor(stanMoor, [{ value: 7.201, dateTime: '2026-12-20T14:15:00Z' }], null, {
    eaWarnings: { '112FWFSTA10A': 'AMBER_ALERT' }
  });
  assert.equal(stanAmber.status, 'PASSABLE');

  // 3. Official EA Flood Warning (RED_WARNING) on 112FWFSTA10A transitions UNSURVEYED Stan Moor Road to ENCROACHING
  const stanRed = evaluateRoadCorridor(stanMoor, [{ value: 7.201, dateTime: '2026-12-20T14:15:00Z' }], null, {
    eaWarnings: { '112FWFSTA10A': 'RED_WARNING' }
  });
  assert.equal(stanRed.status, 'ENCROACHING');
  assert.equal(stanRed.severity_tier, 3);
  assert.equal(stanRed.badge_label, 'CAUTION: EA WARNING');
  assert.match(stanRed.narrative, /112FWFSTA10A/);

  // 4. Official EA Flood Warning (RED_WARNING) on 112FWFMTM10A transitions UNSURVEYED Bicknell's Bridge to ENCROACHING
  const bicknellsRed = evaluateRoadCorridor(bicknells, [{ value: 8.60, dateTime: '2026-12-20T14:15:00Z' }], null, {
    eaWarnings: { '112FWFMTM10A': 'RED_WARNING' }
  });
  assert.equal(bicknellsRed.status, 'ENCROACHING');
  assert.equal(bicknellsRed.badge_label, 'CAUTION: EA WARNING');

  // 5. Surveyed road (Cuts Road) at dry moor stage (4.13m) triggers ENCROACHING on RED_WARNING but not AMBER_ALERT
  const cutsRed = evaluateRoadCorridor(cutsRoad, [{ value: 4.13, dateTime: '2026-12-20T14:15:00Z' }], null, {
    eaWarnings: { '112FWFCUR10A': 'RED_WARNING' }
  });
  assert.equal(cutsRed.status, 'ENCROACHING');
  assert.equal(cutsRed.badge_label, 'CAUTION: EA WARNING');

  const cutsAmber = evaluateRoadCorridor(cutsRoad, [{ value: 4.13, dateTime: '2026-12-20T14:15:00Z' }], null, {
    eaWarnings: { '112FWFCUR10A': 'AMBER_ALERT' }
  });
  assert.equal(cutsAmber.status, 'PASSABLE');

  // 6. Offline gauge (stage === null) with active RED_WARNING must still report ENCROACHING
  const cutsOfflineRed = evaluateRoadCorridor(cutsRoad, [], null, {
    eaWarnings: { '112FWFCUR10A': 'RED_WARNING' }
  });
  assert.equal(cutsOfflineRed.status, 'ENCROACHING');
  assert.equal(cutsOfflineRed.badge_label, 'CAUTION: EA WARNING');
  assert.equal(cutsOfflineRed.stage_mAOD, null);
});

test('Event Ledger Parity: processTelemetryEvents opens and closes UNSURVEYED road events on EA RED_WARNING transitions', () => {
  const memDb = new Database(':memory:');
  runMigrations(memDb);
  resetActiveSessions();

  const storedBase = {
    measures: {
      '52118-level-stage-i-15_min-mAOD': [
        { dateTime: '2026-12-20T14:15:00Z', value: 7.201 },
        { dateTime: '2026-12-20T14:00:00Z', value: 7.195 }
      ]
    }
  };

  try {
    // 1. High normal-winter Tone stage without EA warning -> no active stan_moor_road event
    processTelemetryEvents(memDb, storedBase);
    let activeStan = memDb.prepare("SELECT * FROM telemetry_events WHERE asset_id = 'stan_moor_road' AND status = 'ACTIVE'").all();
    assert.equal(activeStan.length, 0, 'stan_moor_road must not open without EA Flood Warning');

    // 2. EA raises Flood Warning 112FWFSTA10A (Severity 2) between gauge readings -> immediately opens ENCROACHING
    memDb.prepare(`
      INSERT INTO ea_warning_events (
        warning_id, target_area_notation, area_name,
        severity_level, severity_label, time_raised,
        narrative, trigger_snapshot_json, associated_roads_json, status
      ) VALUES (
        'W-STAN-1', '112FWFSTA10A', 'Stan Moor (Athelney and Curload)',
        2, 'Flood Warning', '2026-12-20T14:20:00Z',
        'Flooding expected on Stan Moor', '{"captured_at":"2026-12-20T14:20:00Z","stations":{}}', '["stan_moor_road"]', 'ACTIVE'
      )
    `).run();

    processTelemetryEvents(memDb, storedBase);
    activeStan = memDb.prepare("SELECT * FROM telemetry_events WHERE asset_id = 'stan_moor_road' AND status = 'ACTIVE'").all();
    assert.equal(activeStan.length, 1, 'stan_moor_road must open ENCROACHING immediately when 112FWFSTA10A RED_WARNING is raised');
    assert.equal(activeStan[0].to_state, 'ENCROACHING');
    assert.equal(activeStan[0].severity_tier, 3);

    // 3. EA clears 112FWFSTA10A -> closes after 2 consecutive nominal readings (debounce)
    memDb.prepare("UPDATE ea_warning_events SET status = 'CLOSED', time_cleared = '2026-12-20T14:25:00Z' WHERE warning_id = 'W-STAN-1'").run();
    processTelemetryEvents(memDb, {
      measures: {
        '52118-level-stage-i-15_min-mAOD': [
          { dateTime: '2026-12-20T14:30:00Z', value: 7.190 },
          { dateTime: '2026-12-20T14:15:00Z', value: 7.201 }
        ]
      }
    });
    processTelemetryEvents(memDb, {
      measures: {
        '52118-level-stage-i-15_min-mAOD': [
          { dateTime: '2026-12-20T14:45:00Z', value: 7.185 },
          { dateTime: '2026-12-20T14:30:00Z', value: 7.190 }
        ]
      }
    });

    activeStan = memDb.prepare("SELECT * FROM telemetry_events WHERE asset_id = 'stan_moor_road' AND status = 'ACTIVE'").all();
    assert.equal(activeStan.length, 0, 'stan_moor_road must close after 112FWFSTA10A clears and 2 nominal readings pass');
    const closedStan = memDb.prepare("SELECT * FROM telemetry_events WHERE asset_id = 'stan_moor_road' AND status = 'CLOSED'").all();
    assert.equal(closedStan.length, 1);

    // 4. Direct evaluateAssetTransition parity check on surveyed road with RED_WARNING
    const cutsRes = evaluateAssetTransition(ASSET_DEFINITIONS.cuts_road, null, [{ dateTime: '2026-12-20T14:15:00Z', value: 4.13 }], null, {
      eaWarnings: { '112FWFCUR10A': 'RED_WARNING' }
    });
    assert.equal(cutsRes.action, 'OPEN');
    assert.equal(cutsRes.to_state, 'ENCROACHING');
    assert.equal(cutsRes.severity_tier, 3);
  } finally {
    resetActiveSessions();
    memDb.close();
  }
});

test('Unit: /api/warnings fails closed (HTTP 500 + no-store) on [RULE-CALC-01] contract violations', async () => {
  const memDb = new Database(':memory:');
  runMigrations(memDb);

  try {
    memDb.prepare(`
      INSERT INTO ea_warning_events (
        warning_id, target_area_notation, area_name,
        severity_level, severity_label, time_raised,
        narrative, trigger_snapshot_json, associated_roads_json, status
      ) VALUES (
        'W-PROHIBITED-1', '112FWFCUR10A', 'Curry Moor and Hay Moor',
        2, 'Flood Warning', '2026-11-08T10:00:00Z',
        'Test prohibited key', '{"captured_at":"2026-11-08T10:00:00Z","stations":{},"cumecs":14.5}', '[]', 'ACTIVE'
      )
    `).run();

    const handleEventsRoutes = createEventsRouteHandler({
      db: memDb,
      getStoredTelemetry: () => ({ measures: {} }),
      renderSummaryMarkdown: () => ''
    });

    let statusCode = null;
    let headers = null;
    let body = '';
    const mockRes = {
      writeHead(code, hdrs) {
        statusCode = code;
        headers = hdrs;
      },
      end(chunk) {
        body += chunk || '';
      }
    };

    const urlObj = new URL('http://127.0.0.1/api/warnings?status=ACTIVE');
    const handled = await handleEventsRoutes({
      pathname: urlObj.pathname,
      urlObj,
      res: mockRes
    });

    assert.equal(handled, true);
    assert.equal(statusCode, 500);
    assert.equal(headers['Cache-Control'], 'no-store');
    const parsed = JSON.parse(body);
    assert.equal(parsed.status, 'error');
    assert.match(parsed.message, /prohibited keys/i);
  } finally {
    memDb.close();
  }
});

test('Unit: CATCHMENT_TO_RAIN_ZONES references only valid RAINFALL_CATCHMENT_ZONES and includes isle_upland for tributaries', () => {
  for (const [catchmentId, zones] of Object.entries(CATCHMENT_TO_RAIN_ZONES)) {
    for (const z of zones) {
      assert.ok(
        Object.hasOwn(RAINFALL_CATCHMENT_ZONES, z),
        `CATCHMENT_TO_RAIN_ZONES.${catchmentId} references unknown rainfall zone "${z}"`
      );
    }
  }

  assert.deepEqual([...CATCHMENT_TO_RAIN_ZONES.tributaries], ['isle_upland', 'parrett_upland', 'moors_lowland']);
  assert.ok(!CATCHMENT_TO_RAIN_ZONES.tributaries.includes('tributaries_upland'));

  const tribGauges = Object.values(RAINGAUGE_REGISTRY)
    .filter(g => CATCHMENT_TO_RAIN_ZONES.tributaries.includes(g.catchment));
  assert.ok(tribGauges.some(g => g.catchment === 'isle_upland'), 'tributaries rain zones must match isle_upland gauges');
});
