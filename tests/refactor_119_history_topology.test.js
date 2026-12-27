import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import Database from 'better-sqlite3';

import { runMigrations } from '../src/js/db_migrations.js';
import {
  STATION_REGISTRY,
  DEFAULT_TOPOLOGY_NODES,
  DEFAULT_TOPOLOGY_EDGES
} from '../src/js/hydro_engine.js';
import {
  validateApiHistoryPayload,
  downsampleReadingsMinMax,
  resolveHistoryDownsampleSpec,
  DEFAULT_AUTO_DOWNSAMPLE_DAYS_THRESHOLD
} from '../src/js/contracts/api_history_schema.js';
import {
  createTelemetryRouteHandler,
  resolveHistoryMeasureFilter
} from '../src/server/routes/telemetry_routes.js';
import {
  formatWaveClockUK,
  formatWaveWindowUK,
  formatWaveBaseflowLabel,
  formatWaveReachLabel,
  formatWaveEtaText,
  renderWaveBadgesHtml
} from '../src/js/modules/wave_transit_format.js';
import {
  INSPECTOR_ARCHETYPES,
  resolveInspectorArchetype,
  renderInspectorStatsGridHtml,
  renderPolderInspectorStats,
  renderSpillwayInspectorStats,
  renderSluiceInspectorStats,
  renderTidalOutfallInspectorStats,
  renderGaugeInspectorStats,
  renderActiveEventCardHtml,
  renderTrajectoryCardHtml,
  renderTributaryChainHtml,
  buildInspectorProvenanceItems,
  renderProvenanceListHtml,
  renderInspectorFooterLinksHtml,
  renderInspectorWaveTransitCard
} from '../src/js/modules/topology_inspector_renderers.js';
import {
  createTopologySnapshot,
  getTopologySnapshot,
  renderTopologyState
} from '../src/js/topology.js';

function makeStubElement(id = '') {
  const attrs = new Map();
  const listeners = new Map();
  const classSet = new Set();
  const el = {
    id,
    tagName: 'DIV',
    dataset: {},
    style: {},
    innerText: '',
    textContent: '',
    open: false,
    _innerHTML: '',
    classList: {
      add: (...c) => c.forEach((x) => classSet.add(x)),
      remove: (...c) => c.forEach((x) => classSet.delete(x)),
      toggle: (x, force) => {
        if (force === undefined) {
          if (classSet.has(x)) { classSet.delete(x); return false; }
          classSet.add(x); return true;
        }
        if (force) classSet.add(x); else classSet.delete(x);
        return force;
      },
      contains: (x) => classSet.has(x)
    },
    set className(val) {
      classSet.clear();
      String(val || '').split(/\s+/).filter(Boolean).forEach((c) => classSet.add(c));
    },
    get className() {
      return Array.from(classSet).join(' ');
    },
    set innerHTML(val) {
      el._innerHTML = String(val ?? '');
    },
    get innerHTML() {
      return el._innerHTML;
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    insertAdjacentHTML: (_pos, html) => { el._innerHTML += String(html ?? ''); },
    insertAdjacentElement: () => {},
    prepend: () => {},
    appendChild: () => {},
    remove: () => {}
  };
  return el;
}

describe('Phase 1 / Issue #119 — /api/history Scoping & Downsampling + Pure Topology Split', () => {
  let db;
  let srv;
  let baseUrl;

  const nowMs = Date.now();
  const isoAgo = (minutesAgo) => new Date(nowMs - minutesAgo * 60 * 1000).toISOString();

  before(async () => {
    db = new Database(':memory:');
    runMigrations(db);

    const insertStmt = db.prepare(
      'INSERT INTO historical_telemetry (measure_id, date_time, value) VALUES (?, ?, ?)'
    );

    // Seed 24h + multi-day (10d ago) readings with sharp peaks & troughs across two allowlisted stations
    const mHook = STATION_REGISTRY['52118'].measure_id;
    const mMonks = STATION_REGISTRY['52233'].measure_id;
    const mDunball = STATION_REGISTRY['52163'].measure_id;

    // 4 readings within one UTC hour (~3h ago) containing peak 7.62 and trough 6.91
    const baseHourMs = Math.floor((nowMs - 3 * 3600 * 1000) / 3600000) * 3600000;
    const withinHourOffsets = [
      { min: 0, vHook: 7.10, vMonks: 6.50 },
      { min: 15, vHook: 7.62, vMonks: 6.60 }, // peak
      { min: 30, vHook: 6.91, vMonks: 6.20 }, // trough
      { min: 45, vHook: 7.22, vMonks: 6.45 }
    ];
    for (const pt of withinHourOffsets) {
      const ts = new Date(baseHourMs + pt.min * 60 * 1000).toISOString();
      insertStmt.run(mHook, ts, pt.vHook);
      insertStmt.run(mMonks, ts, pt.vMonks);
      insertStmt.run(mDunball, ts, pt.min === 15 ? 4.95 : 0.42);
    }

    // Older reading (10d ago) inside 30d window
    insertStmt.run(mHook, isoAgo(10 * 24 * 60), 6.80);
    insertStmt.run(mMonks, isoAgo(10 * 24 * 60), 6.10);

    // Null-only bucket (5h ago) to verify sensor dropout preservation
    const nullHourMs = Math.floor((nowMs - 5 * 3600 * 1000) / 3600000) * 3600000;
    insertStmt.run(mHook, new Date(nullHourMs + 10 * 60 * 1000).toISOString(), null);
    insertStmt.run(mHook, new Date(nullHourMs + 25 * 60 * 1000).toISOString(), null);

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

    srv = http.createServer(async (req, res) => {
      const urlObj = new URL(req.url, 'http://localhost');
      const handled = await handler({ req, res, pathname: urlObj.pathname, urlObj, availableCatchments: [] });
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });

    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${srv.address().port}`;
  });

  after(async () => {
    if (srv) await new Promise((resolve) => srv.close(resolve));
    if (db && db.open) db.close();
  });

  describe('1. /api/history Station/Measure Scoping & Peak/Trough Downsampling', () => {
    it('supports ?station= and ?measures= comma-separated allowlists on JSON responses', async () => {
      const res = await fetch(`${baseUrl}/api/history?range=24h&station=52118,52233`);
      assert.equal(res.status, 200);
      const body = await res.json();

      assert.equal(validateApiHistoryPayload(body).valid, true);
      assert.equal(body.downsampled, false);
      assert.equal(body.resolution, '15m');
      assert.deepEqual(
        Object.keys(body.measures).sort(),
        [STATION_REGISTRY['52118'].measure_id, STATION_REGISTRY['52233'].measure_id].sort()
      );
      assert.equal(body.measures[STATION_REGISTRY['52163'].measure_id], undefined);

      // ?measures= takes precedence and drops unknown/unallowlisted tokens
      const mId = STATION_REGISTRY['52163'].measure_id;
      const res2 = await fetch(`${baseUrl}/api/history?range=24h&measures=${encodeURIComponent(mId)},bogus-injection-id`);
      assert.equal(res2.status, 200);
      const body2 = await res2.json();
      assert.deepEqual(Object.keys(body2.measures), [mId]);
      assert.equal(body2.measures[mId].length, 4);

      // Non-allowlisted JSON filter yields empty measures rather than SQL error or leaking other stations
      const res3 = await fetch(`${baseUrl}/api/history?range=24h&station=unknown_999`);
      assert.equal(res3.status, 200);
      const body3 = await res3.json();
      assert.deepEqual(body3.measures, {});
      assert.equal(body3.total_records, 0);
    });

    it('preserves exact peak and trough readings per UTC bucket when downsampled (never averages)', async () => {
      const mHook = STATION_REGISTRY['52118'].measure_id;
      const res = await fetch(`${baseUrl}/api/history?range=24h&station=52118&downsample=1h`);
      assert.equal(res.status, 200);
      const body = await res.json();

      assert.equal(validateApiHistoryPayload(body).valid, true, 'downsampled payload passes contract');
      assert.equal(body.downsampled, true);
      assert.equal(body.resolution, '1h');

      const series = body.measures[mHook];
      assert.ok(Array.isArray(series) && series.length >= 3);
      const values = series.map((r) => r.value);
      assert.ok(values.includes(7.62), 'exact peak 7.62m must survive min/max envelope');
      assert.ok(values.includes(6.91), 'exact trough 6.91m must survive min/max envelope');
      assert.ok(!values.includes(7.10), 'interior non-extremum reading is pruned in 1h bucket');
      assert.ok(values.includes(null), 'null-only dropout bucket preserves a null sentinel');

      // Chronological descending order (newest-first)
      for (let i = 1; i < series.length; i++) {
        assert.ok(
          Date.parse(series[i - 1].dateTime) >= Date.parse(series[i].dateTime),
          'downsampled series must stay newest-first'
        );
      }
    });

    it('auto-downsamples unfiltered multi-station 30d JSON queries while keeping scoped & CSV queries raw', async () => {
      assert.equal(DEFAULT_AUTO_DOWNSAMPLE_DAYS_THRESHOLD, 7);

      // Unfiltered 30d JSON auto-downsamples to 1h
      const resUnfiltered = await fetch(`${baseUrl}/api/history?range=30d`);
      const bodyUnfiltered = await resUnfiltered.json();
      assert.equal(validateApiHistoryPayload(bodyUnfiltered).valid, true);
      assert.equal(bodyUnfiltered.downsampled, true);
      assert.equal(bodyUnfiltered.resolution, '1h');

      // Unfiltered 30d with explicit ?downsample=raw stays raw 15m
      const resForcedRaw = await fetch(`${baseUrl}/api/history?range=30d&downsample=raw`);
      const bodyForcedRaw = await resForcedRaw.json();
      assert.equal(bodyForcedRaw.downsampled, false);
      assert.equal(bodyForcedRaw.resolution, '15m');

      // Single-station 30d JSON stays raw 15m by default
      const resScoped = await fetch(`${baseUrl}/api/history?range=30d&station=52118`);
      const bodyScoped = await resScoped.json();
      assert.equal(bodyScoped.downsampled, false);
      assert.equal(bodyScoped.resolution, '15m');
      assert.equal(bodyScoped.measures[STATION_REGISTRY['52118'].measure_id].length, 7);

      // CSV export ALWAYS stays raw 15m even with range=30d and ?downsample=6h (#113)
      const resCsv = await fetch(`${baseUrl}/api/history?format=csv&range=30d&station=52118&downsample=6h`);
      assert.equal(resCsv.status, 200);
      assert.ok(resCsv.headers.get('content-type').includes('text/csv'));
      const csvText = await resCsv.text();
      const dataLines = csvText.trim().split(/\r?\n/).filter((l) => l && !l.startsWith('#') && !l.startsWith('timestamp_utc'));
      assert.equal(dataLines.length, 7, 'CSV export must retain every raw 15m row (never downsampled)');
    });

    it('validates schema contract options and downsampler edge cases', () => {
      assert.deepEqual(downsampleReadingsMinMax([], 3600000), []);
      assert.equal(resolveHistoryDownsampleSpec('3h', { days: 1, isScoped: true }).bucketMs, 3 * 3600000);
      assert.equal(resolveHistoryDownsampleSpec('6h', { days: 30, isCsv: true }).downsampled, false);
      assert.deepEqual(resolveHistoryMeasureFilter({ stationRaw: '52118', measureRaw: '' }).measureIds, [
        STATION_REGISTRY['52118'].measure_id
      ]);

      const basePayload = {
        status: 'ok',
        range: '30d',
        days: 30,
        since: '2026-11-01T00:00:00Z',
        resolution: '1h',
        downsampled: true,
        total_records: 1,
        measures: { '52118-level-stage-i-15_min-mAOD': [{ dateTime: '2026-11-02T00:00:00Z', value: 7.5 }] }
      };
      assert.equal(validateApiHistoryPayload(basePayload).valid, true);
      assert.equal(validateApiHistoryPayload({ ...basePayload, resolution: '5m' }).valid, false);
      assert.equal(validateApiHistoryPayload({ ...basePayload, downsampled: 'yes' }).valid, false);
      assert.equal(validateApiHistoryPayload({ ...basePayload, cumecs: 12.3 }).valid, false);
    });
  });

  describe('2. Shared Wave-Transit Formatters & Pure Inspector Archetypes', () => {
    it('formats UK clock windows, P65 baseflow chips, reach labels, ETA text, and badges consistently', () => {
      assert.equal(formatWaveClockUK, formatWaveWindowUK);
      const clock = formatWaveClockUK('2026-01-15T09:15:00Z', '2026-01-15T11:45:00Z');
      assert.equal(clock, '09:15–11:45');
      assert.equal(formatWaveClockUK(null, '2026-01-15T11:45:00Z'), null);

      assert.equal(formatWaveBaseflowLabel('High (P65+)').text, 'Baseflow: High');
      assert.equal(formatWaveBaseflowLabel('Low (<P65)').text, 'Baseflow: Low');
      assert.equal(formatWaveBaseflowLabel('').text, 'Baseflow: Unknown');

      assert.equal(
        formatWaveReachLabel({ upstream_name: 'Gaw Bridge (52119)', downstream_name: "Monk's Leaze (52233)" }),
        "Gaw Bridge → Monk's Leaze"
      );

      const eta = formatWaveEtaText({
        eta_hours_low: 1.5,
        eta_hours_high: 3.0,
        arrival_window_start_at: '2026-01-15T09:15:00Z',
        arrival_window_end_at: '2026-01-15T11:45:00Z'
      });
      assert.equal(eta, 'Typical arrival window: ~1.5–3.0h (09:15–11:45 UK)');

      const badges = renderWaveBadgesHtml([{ tone: 'sky', text: 'Wave <Active>' }]);
      assert.ok(badges.includes('wave-transit-badge--sky') && badges.includes('Wave &lt;Active&gt;'));
    });

    it('routes all 5 inspector archetypes and produces pure HTML strings', () => {
      assert.deepEqual(INSPECTOR_ARCHETYPES, ['polder', 'spillway', 'sluice', 'tidal_outfall', 'gauge']);

      const baseCtx = {
        stage: 7.20,
        regime: { isSummer: false },
        isPolder: false,
        isUncalibratedRel: false,
        localUnit: 'm',
        datum: undefined,
        useControlStructureCard: false,
        topologyData: { nodes: DEFAULT_TOPOLOGY_NODES },
        statusData: { measures: {} },
        historyData: { measures: {} },
        statusMeasures: {},
        historyMeasures: {},
        activeEventCardHTML: renderActiveEventCardHtml(null),
        trajectoryCardHTML: renderTrajectoryCardHtml(null),
        huishCutoffMargin: { suppressed: false, status_label: '+1.00m clearance', runway_hours: null },
        monksClyseHeadroom: { suppressed: false, status_label: '+0.40m headroom', shrinkage_warning: false },
        traj52152: { label: 'Steady', suppressed: true },
        traj52155: { label: 'Steady', suppressed: true }
      };

      // Polder
      const polderCtx = { ...baseCtx, isPolder: true, node: { id: '52127', name: 'Curry Moor', node_type: 'polder_basin' } };
      assert.equal(resolveInspectorArchetype(polderCtx), 'polder');
      const polderHtml = renderPolderInspectorStats(polderCtx);
      assert.ok(polderHtml.includes('Currymoor Pumping Station') && polderHtml.includes('Athelney Spillway'));

      // Spillway
      const spillCtx = { ...baseCtx, useControlStructureCard: true, node: { id: '52118', name: 'Hookbridge', node_type: 'spillway', status: 'SECURE' } };
      assert.equal(resolveInspectorArchetype(spillCtx), 'spillway');
      const spillHtml = renderSpillwayInspectorStats(spillCtx);
      assert.ok(spillHtml.includes('Spill Duration') && spillHtml.includes('River Tone'));

      // Sluice (52234 even when status=DIVERTING uses sluice card, not spillway)
      const sluiceCtx = { ...baseCtx, useControlStructureCard: false, node: { id: '52234', name: 'Sowy Intake', node_type: 'clyse_tailwater', status: 'DIVERTING' } };
      assert.equal(resolveInspectorArchetype(sluiceCtx), 'sluice');
      const sluiceHtml = renderSluiceInspectorStats(sluiceCtx);
      assert.ok(sluiceHtml.includes('Beer Wall (52157) Wave Check'));

      // Tidal Outfall
      const tidalCtx = { ...baseCtx, stage: 1.1, node: { id: '52163', name: 'Dunball Sea', node_type: 'tidal_outfall', status: 'DISCHARGING' } };
      assert.equal(resolveInspectorArchetype(tidalCtx), 'tidal_outfall');
      const tidalHtml = renderTidalOutfallInspectorStats(tidalCtx);
      assert.ok(tidalHtml.includes('Dunball Sea Door State'));

      // Gauge (52120 + generic)
      const gaugeCtx = { ...baseCtx, stage: 7.40, node: { id: '52120', name: 'Huish Episcopi PS', node_type: 'gauge', status: 'SECURE' } };
      assert.equal(resolveInspectorArchetype(gaugeCtx), 'gauge');
      const gaugeHtml = renderGaugeInspectorStats(gaugeCtx);
      assert.ok(gaugeHtml.includes('Huish Episcopi Pumping Station'));

      assert.equal(renderInspectorStatsGridHtml(polderCtx), polderHtml);

      // Provenance, tributary chain, footer links & wave-transit card
      const provItems = buildInspectorProvenanceItems(
        { id: '52118', crest_elevation_mAOD: 7.45, alert_level_mAOD: 7.30 },
        { isPolder: false, isUncalibratedRel: false, alertLocal: null, localUnit: 'm', datum: null }
      );
      assert.ok(provItems.length >= 2 && renderProvenanceListHtml(provItems).includes('7.45m AOD'));
      const tribHtml = renderTributaryChainHtml({ upstream_tributaries: ['52121'] }, { nodes: [] });
      assert.ok(tribHtml.includes('Sherborne Lake'));
      const footerHtml = renderInspectorFooterLinksHtml(
        { id: '52233', name: "Monk's Leaze" },
        { cardTargetId: '52233', statusData: null, eventsData: [] }
      );
      assert.ok(footerHtml.includes('/api/history?format=csv&amp;station_id=52233'));
      assert.equal(renderInspectorWaveTransitCard('52125', { spines: {} }).includes('UNSURVEYED_LAG'), true);
    });
  });

  describe('3. Pure renderTopologyState(snapshot) Decoupled from Live Polling', () => {
    it('renders a replay TopologySnapshot into DOM elements with zero network fetches', () => {
      const prevDoc = globalThis.document;
      const prevFetch = globalThis.fetch;

      const elements = new Map();
      const getEl = (id) => {
        if (!elements.has(id)) elements.set(id, makeStubElement(id));
        return elements.get(id);
      };

      let fetchCalls = 0;
      globalThis.fetch = async () => {
        fetchCalls += 1;
        throw new Error('renderTopologyState must never perform network fetches');
      };
      globalThis.document = {
        getElementById: (id) => getEl(id),
        querySelector: () => makeStubElement('query'),
        querySelectorAll: () => [],
        createElement: (tag) => makeStubElement(tag)
      };

      try {
        const replayIso = '2026-11-24T03:30:00.000Z';
        const nodes = DEFAULT_TOPOLOGY_NODES.map((n) => (
          n.id === '52118' ? { ...n, stage_mAOD: 7.52, status: 'OVERSPILLING' } : { ...n }
        ));
        const snap = createTopologySnapshot({
          mode: 'replay',
          timestampIso: replayIso,
          topologyData: { nodes, edges: DEFAULT_TOPOLOGY_EDGES, trajectories: {} },
          statusData: {
            global_status: {
              counter_pill: '[ 1 Overtopping ]',
              banner_text: 'ARCHIVED REPLAY SNAPSHOT',
              top_severity: 2
            },
            system_timestamps: { latest_ea_reading_at: replayIso },
            measures: {
              [STATION_REGISTRY['52118'].measure_id]: [
                { dateTime: replayIso, value: 7.52 },
                { dateTime: '2026-11-24T03:15:00.000Z', value: 7.46 }
              ]
            },
            active_events: []
          },
          historyData: {
            measures: {
              [STATION_REGISTRY['52118'].measure_id]: [
                { dateTime: replayIso, value: 7.52 },
                { dateTime: '2026-11-24T03:15:00.000Z', value: 7.46 }
              ]
            }
          },
          eventsData: [],
          rainfallData: null
        });

        const rendered = renderTopologyState(snap);
        assert.equal(fetchCalls, 0, 'renderTopologyState must perform zero fetch() calls');
        assert.equal(rendered.mode, 'replay');
        assert.equal(rendered.timestampIso, replayIso);
        assert.deepEqual(getTopologySnapshot().mode, 'replay');
        assert.equal(getEl('counter-pill').innerText, '[ 1 Overtopping ]');
        assert.equal(getEl('alert-banner').className, 'alert-banner banner-critical');
        assert.ok(getEl('topology-svg').innerHTML.includes('topology-node-group'));
        assert.equal(getEl('node-stage-num').innerText, '7.52');
        assert.ok(getEl('node-stats-grid').innerHTML.includes('Hookbridge') || getEl('node-stats-grid').innerHTML.includes('River Tone'));
      } finally {
        if (prevDoc === undefined) delete globalThis.document;
        else globalThis.document = prevDoc;
        if (prevFetch === undefined) delete globalThis.fetch;
        else globalThis.fetch = prevFetch;
      }
    });
  });
});
