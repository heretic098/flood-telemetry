import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import Database from 'better-sqlite3';

import { runMigrations } from '../src/js/db_migrations.js';
import {
  normalizeHydrologyDateTime,
  fetchHydrologyFlowReadings,
  upsertHydrologyFlowReadings,
  getSowyCorroborationSnapshot,
  SOWY_FLOW_MEASURE_ID,
  SOWY_FLOW_STATION_ID
} from '../src/js/api/hydrology_flow_ingest.js';
import {
  STATION_REGISTRY,
  STATION_MAX_ON_RECORD,
  evaluateSowyChannel,
  evaluateSensorIntegrity,
  computeAllStationTrajectories,
  evaluateTopologyNetwork
} from '../src/js/hydro_engine.js';
import {
  assertNoForbiddenKeys,
  FORBIDDEN_CALC_KEYS
} from '../src/js/contracts/schema_validator.js';
import { validateApiTopologyPayload } from '../src/js/contracts/api_topology_schema.js';
import { createTelemetryRouteHandler } from '../src/server/routes/telemetry_routes.js';

describe('v2.12.4 — Monk\'s Leaze Resilience (#129), Sensor Integrity (#128), maxOnRecord (#112) & CSV (#113)', () => {
  let db;

  before(() => {
    db = new Database(':memory:');
    runMigrations(db);
  });

  after(() => {
    if (db && db.open) db.close();
  });

  describe('#129 — EA Hydrology 520618 Ingestion & Hysteresis Corroboration', () => {
    it('normalizes EA Hydrology timestamps and filters out-of-range values', async () => {
      assert.equal(normalizeHydrologyDateTime('2026-12-23T11:00:00'), '2026-12-23T11:00:00.000Z');
      assert.equal(normalizeHydrologyDateTime('2026-12-23T11:00:00Z'), '2026-12-23T11:00:00.000Z');
      assert.equal(normalizeHydrologyDateTime(''), null);

      let requestedUrl = '';
      const mockFetch = async (url) => {
        requestedUrl = url;
        return {
          ok: true,
          json: async () => ({
            items: [
              { dateTime: '2026-12-23T11:00:00', value: 15.22, quality: 'Unchecked' },
              { dateTime: '2026-12-23T11:15:00', value: 9999, quality: 'Unchecked' }, // outlier rejected
              { dateTime: '2026-12-23T11:30:00', value: 14.8, quality: 'Unchecked' }
            ]
          })
        };
      };

      const readings = await fetchHydrologyFlowReadings({
        sinceDate: '2026-12-23',
        limit: 50,
        fetchImpl: mockFetch
      });

      assert.ok(!requestedUrl.includes('_sorted'), 'Hydrology API URL must never pass _sorted');
      assert.equal(readings.length, 2);
      assert.equal(readings[0].station_id, SOWY_FLOW_STATION_ID);
      assert.equal(readings[0].value, 15.22);
    });

    it('enforces >= 2 consecutive readings >= 2.0 m3/s to enter, hysteresis >= 1.0 to hold, and < 1.0 to clear', () => {
      const nowMs = Date.parse('2026-12-23T12:00:00Z');

      // Closed-gate quiet baseline
      db.exec('DELETE FROM hydrology_flow_readings');
      upsertHydrologyFlowReadings(db, [
        { measure_id: SOWY_FLOW_MEASURE_ID, station_id: '520618', date_time: '2026-12-23T11:30:00Z', value: 0.31, quality: 'Unchecked' },
        { measure_id: SOWY_FLOW_MEASURE_ID, station_id: '520618', date_time: '2026-12-23T11:45:00Z', value: 0.42, quality: 'Unchecked' }
      ]);
      let snap = getSowyCorroborationSnapshot(db, { nowMs });
      assert.equal(snap.is_fresh, true);
      assert.equal(snap.is_corroborating_diversion, false);
      assert.deepEqual(assertNoForbiddenKeys(snap, FORBIDDEN_CALC_KEYS, 'sowy_corroboration'), []);

      // Single spike >= 2.0 does NOT corroborate
      upsertHydrologyFlowReadings(db, [
        { measure_id: SOWY_FLOW_MEASURE_ID, station_id: '520618', date_time: '2026-12-23T12:00:00Z', value: 2.5, quality: 'Unchecked' }
      ]);
      snap = getSowyCorroborationSnapshot(db, { nowMs });
      assert.equal(snap.is_corroborating_diversion, false);

      // Second consecutive reading >= 2.0 DOES corroborate
      upsertHydrologyFlowReadings(db, [
        { measure_id: SOWY_FLOW_MEASURE_ID, station_id: '520618', date_time: '2026-12-23T12:15:00Z', value: 15.2, quality: 'Unchecked' }
      ]);
      snap = getSowyCorroborationSnapshot(db, { nowMs: Date.parse('2026-12-23T12:20:00Z') });
      assert.equal(snap.is_corroborating_diversion, true);
      assert.equal(snap.ea_gauged_value, 15.2);

      // Hysteresis hold at 1.4 m3/s (>= 1.0)
      upsertHydrologyFlowReadings(db, [
        { measure_id: SOWY_FLOW_MEASURE_ID, station_id: '520618', date_time: '2026-12-23T12:30:00Z', value: 1.4, quality: 'Unchecked' }
      ]);
      snap = getSowyCorroborationSnapshot(db, { nowMs: Date.parse('2026-12-23T12:35:00Z') });
      assert.equal(snap.is_corroborating_diversion, true);

      // Clears below 1.0 m3/s
      upsertHydrologyFlowReadings(db, [
        { measure_id: SOWY_FLOW_MEASURE_ID, station_id: '520618', date_time: '2026-12-23T12:45:00Z', value: 0.7, quality: 'Unchecked' }
      ]);
      snap = getSowyCorroborationSnapshot(db, { nowMs: Date.parse('2026-12-23T12:50:00Z') });
      assert.equal(snap.is_corroborating_diversion, false);

      // Stale readings (> 6h) never corroborate
      snap = getSowyCorroborationSnapshot(db, { nowMs: Date.parse('2026-12-24T00:00:00Z') });
      assert.equal(snap.is_fresh, false);
      assert.equal(snap.is_corroborating_diversion, false);
    });

    it('evaluateSowyChannel corroborates DIVERTING when 52234 is flatlined and 520618 is active', () => {
      const corroborated = evaluateSowyChannel(7.65, 6.73, 7.20, {
        isDownstreamFlatlined: true,
        sowyCorroboration: {
          station_id: '520618',
          ea_gauged_value: 15.2,
          is_fresh: true,
          is_corroborating_diversion: true
        }
      });
      assert.equal(corroborated.status, 'DIVERTING');
      assert.equal(corroborated.confidence, 'CORROBORATED_DOWNSTREAM_FLOW');
      assert.equal(corroborated.deltaH, null);
      assert.ok(corroborated.pillText.includes('ACTIVE DIVERSION (CORROBORATED)'));

      const unconfirmed = evaluateSowyChannel(7.65, 6.73, 7.20, {
        isDownstreamFlatlined: true,
        sowyCorroboration: null
      });
      assert.equal(unconfirmed.status, 'CLOSED');
      assert.ok(unconfirmed.pillText.includes('GATE POSITION UNCONFIRMED'));
    });
  });

  describe('#128 — Cross-Gauge Hydraulic Slope Drift & Step-Reset Anomaly Flags', () => {
    it('flags Dec 20 uphill drift (52233 > 52230 + 0.20m sustained) and suppresses trajectory projections', () => {
      const measures = {
        '52233-level-stage-i-15_min-mAOD': [
          { dateTime: '2026-12-20T12:15:00Z', value: 9.634 },
          { dateTime: '2026-12-20T12:00:00Z', value: 9.632 }
        ],
        '52230-level-stage-i-15_min-mAOD': [
          { dateTime: '2026-12-20T12:15:00Z', value: 8.191 },
          { dateTime: '2026-12-20T12:00:00Z', value: 8.188 }
        ]
      };
      const integrity = evaluateSensorIntegrity(measures, { nowMs: Date.parse('2026-12-20T12:20:00Z') });
      assert.ok(integrity.anomalies['52233'], '52233 drift must be flagged');
      assert.equal(integrity.anomalies['52233'].type, 'SENSOR_SLOPE_ANOMALY');
      assert.equal(integrity.anomalies['52233'].reference_station_id, '52230');
      assert.equal(integrity.upstream_references['52230'].stage_mAOD, 8.191);

      const traj = computeAllStationTrajectories(measures, {
        nowMs: Date.parse('2026-12-20T12:20:00Z'),
        sensorIntegrity: integrity
      });
      assert.equal(traj.stations['52233'].suppressed, true);
      assert.equal(traj.stations['52233'].suppression_reason, 'SENSOR_ANOMALY');
      assert.equal(traj.stations['52233'].rate_m_per_hr, null);
      assert.equal(traj.monks_clyse_headroom.suppressed, true);
      assert.equal(traj.monks_clyse_headroom.suppression_reason, '52233_SENSOR_ANOMALY');
    });

    it('produces zero false positives on normal post-fix Dec 25 readings', () => {
      const measures = {
        '52233-level-stage-i-15_min-mAOD': [
          { dateTime: '2026-12-25T21:15:00Z', value: 6.804 },
          { dateTime: '2026-12-25T21:00:00Z', value: 6.799 }
        ],
        '52230-level-stage-i-15_min-mAOD': [
          { dateTime: '2026-12-25T21:15:00Z', value: 6.758 },
          { dateTime: '2026-12-25T21:00:00Z', value: 6.755 }
        ]
      };
      const integrity = evaluateSensorIntegrity(measures, { nowMs: Date.parse('2026-12-25T21:20:00Z') });
      assert.equal(integrity.anomalies['52233'], undefined);
    });

    it('flags Dec 21 11:30Z maintenance step-reset (-1.73m in 15m) while neighbours stay steady', () => {
      const measures = {
        '52233-level-stage-i-15_min-mAOD': [
          { dateTime: '2026-12-21T12:00:00Z', value: 7.655 },
          { dateTime: '2026-12-21T11:45:00Z', value: 7.070 },
          { dateTime: '2026-12-21T11:30:00Z', value: 7.106 },
          { dateTime: '2026-12-21T11:15:00Z', value: 8.836 }
        ],
        '52230-level-stage-i-15_min-mAOD': [
          { dateTime: '2026-12-21T12:00:00Z', value: 7.696 },
          { dateTime: '2026-12-21T11:45:00Z', value: 7.710 },
          { dateTime: '2026-12-21T11:30:00Z', value: 7.729 },
          { dateTime: '2026-12-21T11:15:00Z', value: 7.749 }
        ]
      };
      const integrity = evaluateSensorIntegrity(measures, { nowMs: Date.parse('2026-12-21T12:05:00Z') });
      assert.ok(integrity.anomalies['52233']);
      assert.equal(integrity.anomalies['52233'].type, 'SENSOR_STEP_RESET');
    });

    it('excludes tidal, sump, and downstage-gate stations from SENSOR_STEP_RESET', () => {
      const measures = {
        '52163-level-tidal_level-i-15_min-mAOD': [
          { dateTime: '2026-12-21T12:00:00Z', value: 2.50 },
          { dateTime: '2026-12-21T11:45:00Z', value: 1.80 }
        ],
        '52234-level-downstage-i-15_min-mAOD': [
          { dateTime: '2026-12-21T12:00:00Z', value: 5.10 },
          { dateTime: '2026-12-21T11:45:00Z', value: 4.30 }
        ],
        '52155-level-sump_level-i-15_min-mAOD': [
          { dateTime: '2026-12-21T12:00:00Z', value: 3.10 },
          { dateTime: '2026-12-21T11:45:00Z', value: 2.10 }
        ]
      };
      const integrity = evaluateSensorIntegrity(measures, { nowMs: Date.parse('2026-12-21T12:05:00Z') });
      assert.equal(integrity.anomalies['52163'], undefined);
      assert.equal(integrity.anomalies['52234'], undefined);
      assert.equal(integrity.anomalies['52155'], undefined);
    });
  });

  describe('#112 — EA stageScale.maxOnRecord on STATION_REGISTRY & /api/topology', () => {
    it('populates verified max_on_record_* across all 34 surveyed stations and leaves uncalibrated ones null', () => {
      const withRecord = Object.values(STATION_REGISTRY).filter(s => s.max_on_record_at !== null);
      assert.equal(withRecord.length, 34);
      assert.equal(STATION_REGISTRY['52125'].max_on_record_mAOD, 7.947);
      assert.equal(STATION_REGISTRY['52113'].max_on_record_mAOD, null);
      assert.equal(STATION_REGISTRY['52113'].max_on_record_local_m, 2.86);
      assert.equal(STATION_REGISTRY['52233'].max_on_record_mAOD, null);
      assert.equal(STATION_REGISTRY['52234'].max_on_record_mAOD, null);
      assert.equal(STATION_MAX_ON_RECORD['52125'].mAOD, 7.947);

      const topo = evaluateTopologyNetwork({}, undefined, { nowMs: Date.parse('2026-12-25T12:00:00Z') });
      const node52125 = topo.nodes.find(n => n.id === '52125');
      assert.equal(node52125.max_on_record_mAOD, 7.947);
      assert.equal(node52125.max_on_record_at, '2024-10-19T20:30:00Z');
      const check = validateApiTopologyPayload(topo);
      assert.equal(check.valid, true, check.errors.join('; '));
    });
  });

  describe('#113 — /api/history?format=csv Open Data Export', () => {
    it('returns sanitized stage-only CSV with EA OGL v3.0 header and station_id scoping', async () => {
      db.prepare(`
        INSERT INTO historical_telemetry (measure_id, date_time, value)
        VALUES (?, ?, ?), (?, ?, ?), (?, ?, ?), (?, ?, ?)
      `).run(
        '52120-level-stage-i-15_min-mASD', new Date(Date.now() - 3600000).toISOString(), 1.85,
        '52233-level-stage-i-15_min-mAOD', new Date(Date.now() - 3600000).toISOString(), 6.80,
        '=CMD()-level-stage-i-15_min-m', new Date(Date.now() - 3600000).toISOString(), 1.23,
        '  =SUM(A1)-level-stage-i-15_min-m', new Date(Date.now() - 3600000).toISOString(), 1.45
      );

      const handler = createTelemetryRouteHandler({
        db,
        publicDir: process.cwd(),
        telemetryService: {
          catchmentsDir: process.cwd(),
          topologyNetworkConfig: {},
          getStoredTelemetry: () => ({ measures: {}, measures_summary: {} }),
          computeStationFlatlineHours: () => ({}),
          getTidalIntelligenceMemoized: () => null,
          getWaveLagMemoized: () => null,
          syncAllTelemetry: async () => {},
          maybeTriggerIncompleteSync: () => {}
        }
      });

      const srv = http.createServer(async (req, res) => {
        const urlObj = new URL(req.url, 'http://localhost');
        const handled = await handler({ req, res, pathname: urlObj.pathname, urlObj, availableCatchments: [] });
        if (!handled) { res.writeHead(404); res.end(); }
      });

      await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
      const port = srv.address().port;

      try {
        // 1. Station-scoped CSV for 52120 (mASD + 5.00m datum -> 6.850 mAOD)
        const r1 = await fetch(`http://127.0.0.1:${port}/api/history?format=csv&station_id=52120&range=24h`);
        assert.equal(r1.status, 200);
        assert.ok(r1.headers.get('content-type').includes('text/csv'));
        assert.ok(r1.headers.get('content-disposition').includes('somerset-flood-52120-24h.csv'));
        const body1 = await r1.text();
        assert.ok(body1.includes('Open Government Licence v3.0'));
        assert.ok(body1.includes('timestamp_utc,station_id,measure_id,stage_raw,stage_mAOD,unit'));
        assert.ok(body1.includes(',52120,52120-level-stage-i-15_min-mASD,1.850,6.850,mAOD'));
        assert.ok(!body1.includes('52233'), 'station_id filter must exclude other stations');
        for (const forbidden of FORBIDDEN_CALC_KEYS) {
          assert.ok(!body1.toLowerCase().includes(forbidden), `CSV must not contain ${forbidden}`);
        }

        // 2. Formula-injection sanitization check (including leading whitespace)
        const r2 = await fetch(`http://127.0.0.1:${port}/api/history?format=csv&range=24h`);
        const body2 = await r2.text();
        assert.ok(body2.includes("'=CMD()"), 'Formula-leading cell must be neutralized with leading single quote');
        assert.ok(body2.includes("'  =SUM(A1)"), 'Whitespace-padded formula cell must be neutralized');
      } finally {
        await new Promise(resolve => srv.close(resolve));
      }
    });
  });
});
