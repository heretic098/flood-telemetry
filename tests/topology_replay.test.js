import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  STATION_REGISTRY,
  TOPOLOGY_NETWORK_CONFIG,
  evaluateTopologyNetwork
} from '../src/js/hydro_engine.js';
import { validateApiTopologyPayload } from '../src/js/contracts/api_topology_schema.js';
import {
  RADAR_RETENTION_MS,
  REPLAY_RADAR_PROVENANCE,
  REPLAY_TOLERANCE_MS,
  buildPointInTimeMeasures,
  buildReplayEventMarkers,
  buildReplaySnapshot,
  buildReplayStageReadingsForCamera,
  buildReplayTimeline,
  findNearestReadingWithinTolerance,
  formatReplayEventJumpLabel,
  isRadarAvailableAtTimestamp
} from '../src/js/modules/topology_replay.js';
import { renderInspectorFooterLinksHtml, renderInspectorStatsGridHtml } from '../src/js/modules/topology_inspector_renderers.js';
import {
  bindInspectorSparklineEvents,
  bindInteractiveScrubbing,
  bindSparklineEvents,
  renderInspectorSparkline,
  renderSingleSparkline
} from '../src/js/sparkline.js';
import { RefreshController } from '../src/js/modules/refresh_controller.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function createMockElement(tagName = 'div') {
  const listeners = {};
  const classSet = new Set();
  return {
    tagName: tagName.toUpperCase(),
    dataset: {},
    style: {},
    attributes: {},
    innerHTML: '',
    innerText: '',
    textContent: '',
    children: [],
    classList: {
      add: (...c) => c.forEach((x) => classSet.add(x)),
      remove: (...c) => c.forEach((x) => classSet.delete(x)),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classSet.has(c)) classSet.delete(c);
          else classSet.add(c);
        } else if (force) {
          classSet.add(c);
        } else {
          classSet.delete(c);
        }
      },
      contains: (c) => classSet.has(c)
    },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    getAttribute(k) { return this.attributes[k] ?? null; },
    addEventListener(type, fn) {
      listeners[type] = listeners[type] || [];
      listeners[type].push(fn);
    },
    removeEventListener(type, fn) {
      if (!listeners[type]) return;
      listeners[type] = listeners[type].filter((f) => f !== fn);
    },
    dispatchEvent(evt) {
      const e = { preventDefault() {}, ...evt };
      (listeners[e.type] || []).forEach((fn) => fn(e));
    },
    getBoundingClientRect() {
      return { left: 0, width: 300, top: 0, height: 100 };
    },
    closest() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; }
  };
}

test('Issue #114 AMEND-H1: evaluateTopologyNetwork replay mode suppresses fallback leakage and null >= null coercion', () => {
  const emptyReplay = evaluateTopologyNetwork({}, TOPOLOGY_NETWORK_CONFIG, {
    mode: 'replay',
    allowNullStages: true,
    nowMs: Date.parse('2026-11-24T03:30:00Z')
  });

  assert.equal(emptyReplay.mode, 'replay');
  assert.equal(emptyReplay.sowy_corroboration, null);

  for (const node of emptyReplay.nodes) {
    assert.equal(node.stage_mAOD, null, `Node ${node.id} must have stage_mAOD: null in empty replay`);
    if (node.is_relative_datum || node.datum_offset_mAOD === null) {
      assert.equal(node.stage_local, null, `Relative-datum node ${node.id} must have stage_local: null`);
    }
    assert.equal(node.status, 'NO_DATA', `Node ${node.id} must report NO_DATA when missing`);
    assert.equal(node.telemetry_source, 'no_data');
  }

  const dunballSea = emptyReplay.nodes.find((n) => n.id === '52163');
  const dunballInland = emptyReplay.nodes.find((n) => n.id === 'E9094');
  assert.equal(dunballSea.is_tide_locked, false, 'null >= null must NOT mark 52163 tide-locked');
  assert.equal(dunballSea.inland_stage_mAOD, null);
  assert.equal(dunballInland.is_tide_locked, false, 'null >= null must NOT mark E9094 tide-locked');
  assert.equal(dunballInland.sea_stage_mAOD, null);

  // Threshold/gradient edges must not evaluate flow_active: true from null comparisons
  const hookEdge = emptyReplay.edges.find((e) => e.from === '52118' && e.to === '52127');
  const baltmoorEdge = emptyReplay.edges.find((e) => e.from === '52158' && e.to === '52159');
  const athelneyEdge = emptyReplay.edges.find((e) => e.from === '52127' && e.to === '52159');
  const seaEdge = emptyReplay.edges.find((e) => e.from === 'E9094' && e.to === '52163');
  const monksEdge = emptyReplay.edges.find((e) => e.from === '52233' && e.to === '52234');
  assert.equal(hookEdge.flow_active, false);
  assert.equal(baltmoorEdge.flow_active, false);
  assert.equal(athelneyEdge.flow_active, false);
  assert.equal(seaEdge.flow_active, false);
  assert.equal(monksEdge.flow_active, false);

  // Replay payload passes api_topology_schema with allowNullStages/mode: 'replay'
  const replayContract = validateApiTopologyPayload(emptyReplay);
  assert.equal(replayContract.valid, true, `Replay contract failed: ${replayContract.errors.join('; ')}`);

  // Live schema remains strict: rejects null stage_mAOD on calibrated node in live mode
  const fakeLiveWithNull = { ...emptyReplay, mode: 'live' };
  const liveContract = validateApiTopologyPayload(fakeLiveWithNull);
  assert.equal(liveContract.valid, false, 'Live mode contract must reject NO_DATA null stage_mAOD');
});

test('Issue #114 AMEND-H3: evaluateTopologyNetwork resolves effective survey crest height from replay nowMs', () => {
  const pre2014Measures = {
    '52158-level-stage-i-15_min-mAOD': [{ dateTime: '2014-01-15T12:00:00Z', value: 7.72 }]
  };
  const post2014Measures = {
    '52158-level-stage-i-15_min-mAOD': [{ dateTime: '2026-11-24T03:30:00Z', value: 7.72 }]
  };

  const evalPre = evaluateTopologyNetwork(pre2014Measures, TOPOLOGY_NETWORK_CONFIG, {
    mode: 'replay',
    allowNullStages: true,
    nowMs: Date.parse('2014-01-15T12:00:00Z')
  });
  const evalPost = evaluateTopologyNetwork(post2014Measures, TOPOLOGY_NETWORK_CONFIG, {
    mode: 'replay',
    allowNullStages: true,
    nowMs: Date.parse('2026-11-24T03:30:00Z')
  });

  const nodePre = evalPre.nodes.find((n) => n.id === '52158');
  const nodePost = evalPost.nodes.find((n) => n.id === '52158');
  assert.equal(nodePre.crest_elevation_mAOD, 7.70);
  assert.equal(nodePre.status, 'OVERSPILLING', '7.72m exceeds pre-2014 Baltmoor crest 7.70m');
  assert.equal(nodePost.crest_elevation_mAOD, 7.80);
  assert.equal(nodePost.status, 'ALERT', '7.72m is pre-warning ALERT below post-2014 7.80m crest');
});

test('Issue #114 Pure Replay Engine: ±30m nearest reading, strict null gaps, zero future leakage & zero fallback', () => {
  const targetIso = '2026-11-24T03:30:00.000Z';
  const targetMs = Date.parse(targetIso);

  // Within ±30m vs outside ±30m vs explicit null reading
  const readingsGap = [
    { dateTime: '2026-11-24T04:15:00Z', value: 7.90 }, // +45m (outside ±30m)
    { dateTime: '2026-11-24T02:45:00Z', value: 6.10 }  // -45m (outside ±30m)
  ];
  assert.equal(findNearestReadingWithinTolerance(readingsGap, targetMs, REPLAY_TOLERANCE_MS), null);

  const readingsExplicitNull = [
    { dateTime: '2026-11-24T03:30:00Z', value: null },
    { dateTime: '2026-11-24T03:15:00Z', value: 6.40 }
  ];
  assert.equal(
    findNearestReadingWithinTolerance(readingsExplicitNull, targetMs, REPLAY_TOLERANCE_MS),
    null,
    'Explicit null reading at target timestamp must return null rather than borrowing adjacent point'
  );

  const historyMeasures = {
    '52118-level-stage-i-15_min-mAOD': [
      { dateTime: '2026-11-24T04:00:00Z', value: 7.99 }, // Future reading after T
      { dateTime: '2026-11-24T03:15:00Z', value: 7.52 }, // -15m -> nearest valid reading (overtopping)
      { dateTime: '2026-11-24T03:00:00Z', value: null }, // Outage gap preserved in sparkline
      { dateTime: '2026-11-24T02:45:00Z', value: 7.20 }
    ],
    // Hookbridge present, Curry Moor 52127 missing around T
    '52127-level-stage-i-15_min-mAOD': [
      { dateTime: '2026-11-24T02:00:00Z', value: 4.50 } // -90m (missing at T)
    ]
  };

  const timeline = buildReplayTimeline(historyMeasures);
  assert.deepEqual(timeline, [
    '2026-11-24T02:00:00.000Z',
    '2026-11-24T02:45:00.000Z',
    '2026-11-24T03:00:00.000Z',
    '2026-11-24T03:15:00.000Z',
    '2026-11-24T04:00:00.000Z'
  ]);

  const { pointInTimeMeasures, sparklineMeasures } = buildPointInTimeMeasures(historyMeasures, targetIso);
  assert.equal(pointInTimeMeasures['52118-level-stage-i-15_min-mAOD'][0].value, 7.52);
  assert.deepEqual(pointInTimeMeasures['52127-level-stage-i-15_min-mAOD'], []);
  assert.equal(
    sparklineMeasures['52118-level-stage-i-15_min-mAOD'].some((r) => Date.parse(r.dateTime) > targetMs),
    false,
    'Sparkline replay slice must not leak post-T future readings'
  );
  assert.equal(
    sparklineMeasures['52118-level-stage-i-15_min-mAOD'].some((r) => r.value === null),
    true,
    'Null outage gaps must be preserved in replay sparkline slice'
  );

  const snapshot = buildReplaySnapshot({
    historyData: { status: 'ok', measures: historyMeasures },
    eventsData: [
      {
        id: 101,
        asset_id: 'hookbridge',
        to_state: 'OVERTOPPING',
        start_time: '2026-11-24T03:10:00Z',
        peak_time: '2026-11-24T03:20:00Z'
      }
    ],
    targetIso,
    nowMs: Date.parse('2026-11-25T12:00:00Z')
  });

  assert.equal(snapshot.mode, 'replay');
  assert.equal(snapshot.statusData, null);
  assert.equal(snapshot.rainfallData, null);
  assert.equal(snapshot.topologyData.tidal_intelligence, null);
  assert.equal(snapshot.topologyData.sowy_corroboration, null);
  assert.equal(snapshot.topologyData.wave_lag, null);

  const hookNode = snapshot.topologyData.nodes.find((n) => n.id === '52118');
  const curryNode = snapshot.topologyData.nodes.find((n) => n.id === '52127');
  assert.equal(hookNode.stage_mAOD, 7.52);
  assert.equal(hookNode.status, 'OVERSPILLING');
  assert.equal(curryNode.stage_mAOD, null);
  assert.equal(curryNode.status, 'NO_DATA');
  assert.notEqual(curryNode.stage_mAOD, STATION_REGISTRY['52127'].fallback_stage_mAOD);
});

test('Issue #114 AMEND-U3 & AMEND-C3: Plain-English Jump to Event labels, Zone markers & 7d Radar availability', () => {
  const timeline = [
    '2026-11-24T00:00:00.000Z',
    '2026-11-24T03:30:00.000Z',
    '2026-11-24T06:00:00.000Z'
  ];
  const events = [
    { id: 1, asset_id: 'monks_leaze_clyse', to_state: 'DIVERTING', start_time: '2026-11-24T00:05:00Z' },
    { id: 2, asset_id: 'cuts_road', to_state: 'IMPASSABLE', peak_time: '2026-11-24T03:30:00Z' },
    { id: 3, asset_id: 'hookbridge', to_state: 'NEAR_CREST', start_time: '2026-11-24T05:55:00Z' },
    { id: 4, asset_id: 'hookbridge', to_state: 'SECURE', start_time: '2026-11-24T06:00:00Z' } // calm transition excluded
  ];

  const label1 = formatReplayEventJumpLabel(events[0]);
  const label2 = formatReplayEventJumpLabel(events[1]);
  assert.ok(label1.includes("Monk's Leaze Clyse"));
  assert.ok(label1.includes('Diverting to Sowy'));
  assert.ok(!label1.includes('monks_leaze_clyse'), 'Raw asset_id slug must never appear in Jump to Event');
  assert.ok(label2.includes('Cuts Road'));
  assert.ok(label2.includes('Flooded / impassable'));
  assert.ok(!label2.includes('cuts_road'), 'Raw asset_id slug must never appear in Jump to Event');

  const markers = buildReplayEventMarkers(events, timeline);
  assert.equal(markers.length, 3);
  assert.equal(markers[0].zone, 'zone1');
  assert.equal(markers[1].zone, 'zone3');
  assert.equal(markers[1].timelineIndex, 1);
  assert.equal(markers[1].pct, 58.3);
  assert.equal(markers[2].zone, 'zone2');

  const nowMs = Date.parse('2026-12-26T12:00:00Z');
  const inside7d = new Date(nowMs - 48 * 3600 * 1000).toISOString();
  const outside7d = new Date(nowMs - RADAR_RETENTION_MS - 3600 * 1000).toISOString();

  const radarIn = isRadarAvailableAtTimestamp(inside7d, nowMs, null);
  const radarOut = isRadarAvailableAtTimestamp(outside7d, nowMs, null);
  assert.equal(radarIn.available, true);
  assert.equal(radarIn.label, '🌧️ 7d Radar available');
  assert.ok(radarIn.attribution.includes(REPLAY_RADAR_PROVENANCE.licence));
  assert.equal(radarOut.available, false);
});

test('Issue #114: RefreshController pause() and resume() cleanly pause and restart live polling', () => {
  const controller = new RefreshController({
    intervalMs: 60000,
    onRefresh: async () => {}
  });
  try {
    controller.start();
    assert.equal(controller.getState().isRunning, true);
    controller.pause();
    assert.equal(controller.getState().isRunning, false);
    controller.resume();
    assert.equal(controller.getState().isRunning, true);
  } finally {
    controller.destroy();
  }
});

test('Issue #114: Replay inspector suppresses fallback leaks and renders 7d Camera Replay trigger on camera-mapped nodes only', () => {
  const replayTopo = evaluateTopologyNetwork({}, TOPOLOGY_NETWORK_CONFIG, {
    mode: 'replay',
    allowNullStages: true,
    nowMs: Date.parse('2026-11-24T03:30:00Z')
  });

  const node52125 = replayTopo.nodes.find((n) => n.id === '52125');
  const html52125 = renderInspectorStatsGridHtml({
    node: node52125,
    stage: null,
    regime: { isSummer: false },
    isPolder: false,
    isUncalibratedRel: false,
    localUnit: 'm',
    datum: undefined,
    useControlStructureCard: false,
    topologyData: replayTopo,
    statusData: null,
    historyData: { measures: {} },
    statusMeasures: {},
    historyMeasures: {},
    activeEventCardHTML: '',
    trajectoryCardHTML: '',
    huishCutoffMargin: null,
    monksClyseHeadroom: null,
    traj52152: null,
    traj52155: null
  });
  assert.ok(!html52125.includes('4.64m AOD'), 'Missing 52155 in replay must not leak 4.64m fallback');

  const node52233 = replayTopo.nodes.find((n) => n.id === '52233');
  const footer52233 = renderInspectorFooterLinksHtml(node52233, {
    cardTargetId: '52233',
    statusData: null,
    eventsData: [],
    activeRange: '7d',
    customRange: null
  });
  assert.ok(footer52233.includes('id="btn-inspector-camera-timemachine"'));
  assert.ok(footer52233.includes('🕒 7d Camera Replay'));

  const node52108 = replayTopo.nodes.find((n) => n.id === '52108');
  const footer52108 = renderInspectorFooterLinksHtml(node52108, {
    cardTargetId: '52118',
    statusData: null,
    eventsData: [],
    activeRange: '7d',
    customRange: null
  });
  assert.ok(!footer52108.includes('btn-inspector-camera-timemachine'), 'Unmapped gauge 52108 must not show camera replay button');

  const camReadings = buildReplayStageReadingsForCamera(replayTopo, '52233', '2026-11-24T03:30:00Z');
  assert.equal(camReadings.length, 2);
  assert.equal(camReadings[0].stage_mAOD, null);
});

test('Issue #127 Part A: sparkline onPointClick fires on pointer click and Enter/Space keyboard activation', () => {
  const html = renderSingleSparkline([
    { value: 6.1, time: '2026-12-26T10:00:00Z' },
    { value: 6.3, time: '2026-12-26T10:15:00Z' },
    { value: 6.5, time: '2026-12-26T10:30:00Z' }
  ]);
  const pointsMatch = html.match(/data-points='([^']+)'/);
  const tsMatch = html.match(/data-timestamps='([^']+)'/);
  assert.ok(pointsMatch && tsMatch);

  const wrapper = createMockElement('div');
  const svg = createMockElement('svg');
  svg.dataset.points = pointsMatch[1];
  svg.dataset.timestamps = tsMatch[1];
  svg.dataset.ymin = '5.8';
  svg.dataset.ymax = '6.8';
  svg.dataset.unit = 'mAOD';
  const overlay = createMockElement('rect');

  wrapper.querySelector = (sel) => {
    if (sel.includes('svg')) return svg;
    if (sel.includes('overlay')) return overlay;
    return null;
  };
  wrapper.querySelectorAll = (sel) => (sel === '.sparkline-wrapper' ? [wrapper] : []);
  wrapper.closest = (sel) => (sel === '.moor-card' ? { id: 'card-52233' } : null);

  const clicks = [];
  const container = {
    querySelector: (sel) => (sel === '.sparkline-wrapper' ? wrapper : null),
    querySelectorAll: (sel) => (sel === '.sparkline-wrapper' ? [wrapper] : [])
  };

  const teardown = bindInteractiveScrubbing(wrapper, {
    svg,
    onPointClick: (pt) => clicks.push(pt)
  });

  // Pointer click near middle point
  overlay.dispatchEvent({ type: 'click', clientX: 150 });
  assert.equal(clicks.length, 1);
  assert.equal(clicks[0].index, 1);
  assert.equal(clicks[0].value, 6.3);
  assert.equal(clicks[0].timestamp, '2026-12-26T10:15:00Z');

  // Keyboard Enter & Space
  wrapper.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
  wrapper.dispatchEvent({ type: 'keydown', key: 'Enter' });
  wrapper.dispatchEvent({ type: 'keydown', key: ' ' });
  assert.equal(clicks.length, 3);
  teardown();

  // bindInspectorSparklineEvents & bindSparklineEvents also support onPointClick
  const inspHtml = renderInspectorSparkline([
    { dateTime: '2026-12-26T10:30:00Z', value: 6.5 },
    { dateTime: '2026-12-26T10:15:00Z', value: 6.3 },
    { dateTime: '2026-12-26T10:00:00Z', value: 6.1 }
  ]);
  assert.ok(inspHtml.includes('inspector-sparkline-svg'));

  const inspClicks = [];
  bindInspectorSparklineEvents(container, { onPointClick: (pt) => inspClicks.push(pt) });
  overlay.dispatchEvent({ type: 'click', clientX: 8 });
  assert.equal(inspClicks.length, 1);

  const dashClicks = [];
  bindSparklineEvents(container, { onPointClick: (pt) => dashClicks.push(pt) });
  overlay.dispatchEvent({ type: 'click', clientX: 8 });
  assert.equal(dashClicks.length, 1);
  assert.equal(dashClicks[0].cardId, 'card-52233');
});

test('Issue #127 & #114 Static Wiring: card-52233 trigger, topology.html DOM & styles.css rules exist', () => {
  const appJs = fs.readFileSync(path.join(ROOT, 'src/js/app.js'), 'utf8') + '\n' +
    fs.readFileSync(path.join(ROOT, 'src/js/modules/dashboard_cards.js'), 'utf8');
  const topoHtml = fs.readFileSync(path.join(ROOT, 'src/topology.html'), 'utf8');
  const stylesCss = fs.readFileSync(path.join(ROOT, 'src/css/base.css'), 'utf8') + '\n' +
    fs.readFileSync(path.join(ROOT, 'src/css/topology.css'), 'utf8');

  assert.ok(appJs.includes('openCameraTimeMachine'));
  assert.ok(appJs.includes("cameraIds: ['monks_leaze_clyse', 'allermoor_spillway']"));
  assert.ok(appJs.includes('7d Camera Replay'));

  assert.ok(topoHtml.includes('id="btn-enter-replay"'));
  assert.ok(topoHtml.includes('id="replay-safety-banner"'));
  assert.ok(topoHtml.includes('id="storm-replay-bar"'));
  assert.ok(topoHtml.includes('id="replay-event-jump"'));
  assert.ok(topoHtml.includes('id="replay-radar-pill"'));
  assert.ok(topoHtml.includes('id="replay-camera-tiles"'));

  assert.ok(stylesCss.includes('max-width: 920px'));
  assert.ok(stylesCss.includes('.storm-replay-bar'));
  assert.ok(stylesCss.includes('.replay-safety-banner'));
  assert.ok(stylesCss.includes('.timemachine-lowlight-pill'));
});
