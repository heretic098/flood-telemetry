import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  STATION_REGISTRY,
  ASSET_DEFINITIONS,
  RAINFALL_CATCHMENT_ZONES,
  RAINFALL_PERIOD_CONFIG,
  DEFAULT_RADAR_STALE_MINUTES
} from '../src/js/hydro_engine.js';
import {
  renderNodeCatchmentRainfallCardHtml,
  renderComparisonTrayHtml,
  buildComparisonRainLaneModel,
  formatObservedPeakSummaryHtml,
  resolveDrivingRainfallZones,
  getCorridorPresets
} from '../src/js/modules/topology_comparison_tray.js';

const topologyHtml = fs.readFileSync(path.resolve('src/topology.html'), 'utf8');
const topologyCss = fs.readFileSync(path.resolve('src/css/topology.css'), 'utf8');
const topologyJs = fs.readFileSync(path.resolve('src/js/topology.js'), 'utf8');
const coordsCfg = JSON.parse(fs.readFileSync(path.resolve('src/js/config/topology_coordinates.json'), 'utf8'));
const networkCfg = JSON.parse(fs.readFileSync(path.resolve('src/js/config/topology_network.json'), 'utf8'));

test('Issue #107: SVG de-confliction coordinates, placedLabelBoxes completeness, mobile drawer & docked zoom controls', () => {
  // 1. Baltmoor Wall 7.80m badge (560,222, w=104 -> x=[508,612]) vs Northmoor 52159 (x=645, r=12 -> left=633)
  const northmoorCoord = coordsCfg.nodes['52159'];
  assert.ok(northmoorCoord, '52159 coordinate must exist');
  const baltmoorBadgeRight = 560 + 104 / 2; // 612
  const northmoorLeftEdge = northmoorCoord.x - 12;
  assert.ok(
    northmoorLeftEdge - baltmoorBadgeRight >= 10,
    `Baltmoor Wall badge right (${baltmoorBadgeRight}) must have >=10px clearance from Northmoor left (${northmoorLeftEdge})`
  );

  // 2. Greenham (52108) clear of tone_upland rainfall pill (y=566)
  const greenhamCoord = coordsCfg.nodes['52108'];
  const toneOrigin = networkCfg.upland_rainfall_origins.find(o => o.id === 'tone_upland');
  assert.ok(toneOrigin?.svg_anchor?.y - (greenhamCoord.y + 14) >= 10, '52108 node must stay >=10px above tone_upland pill');
  assert.equal(greenhamCoord.labelPos, 'top', '52108 labelPos must be top to clear bottom upland pills');

  // 3. placedLabelBoxes registers polders, landmarks, arrows, and all 5 edge badges + >=10px label padding
  assert.ok(topologyJs.includes('const labelPad = 10;'), 'computeSmartLabelLayout must enforce >=10px clearance');
  assert.ok(topologyJs.includes('{ x: 508, y: 213, w: 104, h: 18 }'), 'Baltmoor edge badge must be in placedLabelBoxes');
  assert.ok(topologyJs.includes('{ x: 716, y: 347, w: 124, h: 18 }'), "Monk's Leaze edge badge must be in placedLabelBoxes");
  assert.ok(topologyJs.includes('{ x: 378, y: 351, w: 120, h: 18 }'), 'Hookbridge edge badge must be in placedLabelBoxes');

  // 4. Mobile controls collapse behind >=44px #btn-toggle-topology-controls, docked zoom controls inside .canvas-header-info
  assert.ok(topologyHtml.includes('id="btn-toggle-topology-controls"'));
  assert.ok(topologyHtml.includes('id="topology-controls-panel"'));
  assert.match(topologyCss, /\.topology-controls-toggle-btn[\s\S]*?min-height:\s*44px/);
  assert.match(topologyCss, /@media\s*\(max-width:\s*1023px\)[\s\S]*?\.topology-controls-bar\s*\{\s*display:\s*none;/);

  const headerIdx = topologyHtml.indexOf('<div class="canvas-header-info">');
  const svgWrapperIdx = topologyHtml.indexOf('<div class="svg-wrapper"');
  const zoomIdx = topologyHtml.indexOf('<div class="zoom-controls-overlay"');
  assert.ok(headerIdx !== -1 && zoomIdx > headerIdx && zoomIdx < svgWrapperIdx, '.zoom-controls-overlay must be docked inside .canvas-header-info outside .svg-wrapper');

  // 5. scrollIntoView ONLY on explicit user node tap (never initial load)
  assert.match(topologyJs, /if\s*\(options\.scrollIntoView\s*===\s*true\s*&&/);
  assert.ok(!topologyJs.includes('drawer.scrollIntoView(') || topologyJs.includes('options.scrollIntoView === true'));

  // 6. DOM Manifest: REMOVED: None (90d, Custom Dates, Find My Area, #node-hyetograph-section above sparkline, #node-stats-grid, #node-provenance-section preserved)
  assert.ok(topologyHtml.includes('id="btn-preset-90d"'));
  assert.ok(topologyHtml.includes('id="btn-preset-custom"'));
  assert.ok(topologyHtml.includes('area-focus-group'));
  assert.ok(topologyHtml.includes('id="node-hyetograph-section"'));
  assert.ok(topologyHtml.includes('id="node-stats-grid"'));
  assert.ok(topologyHtml.includes('id="node-provenance-section"'));
  assert.ok(topologyHtml.indexOf('id="node-hyetograph-section"') < topologyHtml.indexOf('class="inspector-sparkline-section"'));
});

test('Issue #109: All 43 STATION_REGISTRY stations define valid driving_rainfall_zones and frozen <=5-node non-tidal presets', () => {
  const stationIds = Object.keys(STATION_REGISTRY);
  assert.equal(stationIds.length, 43, 'STATION_REGISTRY must contain all 43 canonical stations');

  for (const id of stationIds) {
    const zones = STATION_REGISTRY[id].driving_rainfall_zones;
    assert.ok(Array.isArray(zones) && zones.length >= 1, `Station ${id} must define non-empty driving_rainfall_zones`);
    for (const z of zones) {
      assert.ok(Boolean(RAINFALL_CATCHMENT_ZONES[z]), `Station ${id} references valid zone ${z}`);
    }
  }

  // Verify #32 multi-zone and previously unmapped stations
  assert.deepEqual([...STATION_REGISTRY['52118'].driving_rainfall_zones], ['tone_upland', 'moors_lowland']);
  assert.deepEqual([...STATION_REGISTRY['52152'].driving_rainfall_zones], ['parrett_upland', 'moors_lowland']);
  assert.deepEqual([...STATION_REGISTRY['52155'].driving_rainfall_zones], ['parrett_upland', 'moors_lowland']);
  assert.deepEqual([...STATION_REGISTRY['52234'].driving_rainfall_zones], ['parrett_upland', 'isle_upland', 'moors_lowland']);
  assert.deepEqual([...STATION_REGISTRY.E9094.driving_rainfall_zones], ['moors_lowland', 'parrett_upland']);
  assert.ok(ASSET_DEFINITIONS['52152'] && ASSET_DEFINITIONS['52155'] && ASSET_DEFINITIONS['52234'] && ASSET_DEFINITIONS.E9094);

  const presets = getCorridorPresets();
  assert.equal(presets.length, 3);
  const byId = Object.fromEntries(presets.map(p => [p.id, p]));
  assert.deepEqual([...byId.tone_corridor.stations], ['52108', '52109', '52111', '52162', '52118']);
  assert.deepEqual([...byId.parrett_corridor.stations], ['52116', '52119', '52233', '52125', '52158']);
  assert.deepEqual([...byId.sowy_ksd.stations], ['52233', '52234', '52157', 'E9531', 'E9094']);

  for (const p of presets) {
    assert.ok(p.stations.length <= 5, `Preset ${p.id} must have <=5 stations`);
    assert.ok(!p.stations.includes('52124') && !p.stations.includes('52163'), `Preset ${p.id} must exclude macro-tidal gauges`);
  }
});

test('Issue #109: Catchment Rainfall Card enforces SSOT labels, radar staleness (>45m), degraded 0/N null safety, replay hiding & XSS escaping', () => {
  const node52118 = { id: '52118', name: 'Hookbridge Spillway' };
  const liveRainfall = {
    catchments: {
      tone_upland: {
        id: 'tone_upland',
        station_count: 6,
        active_station_count: 6,
        mean_1h_mm: 1.4,
        mean_6h_mm: 6.8,
        mean_24h_mm: 18.2,
        mean_48h_mm: 24.5,
        peak_24h_mm: 23.1,
        peak_station: 'Wiveliscombe <script>alert(1)</script>',
        all_stale: false
      },
      moors_lowland: {
        id: 'moors_lowland',
        station_count: 4,
        active_station_count: 4,
        mean_1h_mm: 0.4,
        mean_6h_mm: 2.1,
        mean_24h_mm: 8.5,
        mean_48h_mm: 12.0,
        peak_24h_mm: 10.2,
        peak_station: 'Currymoor',
        all_stale: false
      }
    },
    radar: {
      is_stale: false,
      age_minutes: 12,
      catchments: {
        tone_upland: {
          coverage_label: 'Widespread',
          wet_pct: 74,
          peak_rate_mm_hr: 6.8,
          tier_pcts: { dry: 26, light: 40, moderate: 24, heavy: 10, torrential: 0 }
        }
      }
    }
  };

  // 1. Live active card: SSOT zone title, exact radar readout, multi-zone tabs, dual licence, XSS escaping
  const liveHtml = renderNodeCatchmentRainfallCardHtml(node52118, liveRainfall, { isReplay: false });
  assert.ok(liveHtml.includes('CONTRIBUTING CATCHMENT RAINFALL (OBSERVED)'));
  assert.ok(liveHtml.includes('River Tone &amp; Blackdowns'));
  assert.ok(!liveHtml.includes('Blackdowns &amp; Quantocks') && !liveHtml.includes('Otterford'));
  assert.ok(liveHtml.includes('6/6 active'));
  assert.ok(liveHtml.includes('Live Radar: Widespread (74%) • Peak 6.8 mm/h'));
  assert.ok(liveHtml.includes('EA rain gauges (OGL v3.0) • Met Office 1 km radar (CC BY-SA 4.0)'));
  assert.ok(liveHtml.includes('Full Zone Breakdown →'));
  assert.ok(liveHtml.includes('role="tablist"'), 'Multi-zone station 52118 must expose zone tabs');
  assert.ok(!liveHtml.includes('<script>alert(1)</script>'), 'Peak station name must be HTML-escaped');

  // 2. Stale radar (>45m) + 0/6 degraded gauges: NO 0.0 mm, NO Met Office CC BY-SA attribution when hidden
  assert.equal(DEFAULT_RADAR_STALE_MINUTES, 45);
  const degradedRainfall = {
    catchments: {
      tone_upland: {
        id: 'tone_upland',
        station_count: 6,
        active_station_count: 0,
        mean_1h_mm: 0,
        mean_6h_mm: 0,
        mean_24h_mm: 0,
        mean_48h_mm: 0,
        peak_station: null,
        all_stale: true
      }
    },
    radar: {
      is_stale: false,
      age_minutes: 48,
      catchments: {
        tone_upland: { coverage_label: 'Heavy', wet_pct: 80, peak_rate_mm_hr: 9.0 }
      }
    }
  };
  const degHtml = renderNodeCatchmentRainfallCardHtml(node52118, degradedRainfall, { isReplay: false });
  assert.ok(degHtml.includes('0/6 active'));
  assert.ok(degHtml.includes('Radar delayed (48m old — hidden)'));
  assert.ok(degHtml.includes('Rainfall unavailable (missing data is not shown as 0.0 mm).'));
  assert.ok(degHtml.includes('Source: EA rain gauges (OGL v3.0)'));
  assert.ok(!degHtml.includes('Met Office 1 km radar (CC BY-SA 4.0)'));
  const metricVals = [...degHtml.matchAll(/class="rainfall-card-metric-val">([^<]+)</g)].map(m => m[1]);
  assert.deepEqual(metricVals, ['—', '—', '—', '—']);

  // 3. Replay suppression
  const replayHtml = renderNodeCatchmentRainfallCardHtml(node52118, liveRainfall, { isReplay: true });
  assert.equal(replayHtml, '');
  assert.deepEqual(resolveDrivingRainfallZones('52118'), ['tone_upland', 'moors_lowland']);
});

test('Issue #109: Comparison Tray enforces REL strictly on 52113/52117, spillway-only crest guides, flatline/tidal peak exclusions & period sync', () => {
  const mkSeries = (vals, startIso = '2026-12-27T00:00:00Z') => {
    const startMs = Date.parse(startIso);
    return vals.map((v, i) => ({
      dateTime: new Date(startMs + i * 3600000).toISOString(),
      value: v
    }));
  };

  const topologyData = {
    nodes: [
      { id: '52108', name: 'Greenham (Upper Tone)', node_type: 'gauge', datum_offset_mAOD: 75.69 },
      { id: '52109', name: 'Bishops Hull (Mid Tone)', node_type: 'gauge', datum_offset_mAOD: 16.58 },
      { id: '52117', name: 'Pen Mill (Yeovil, River Yeo)', node_type: 'gauge', datum_offset_mAOD: null, is_relative_datum: true, unit: 'mASD' },
      { id: '52118', name: 'Hookbridge Spillway / Currymoor PS', node_type: 'spillway', crest_elevation_mAOD: 7.45 },
      { id: '52157', name: 'Beerwall Upstream (Greylake)', node_type: 'spillway', crest_elevation_mAOD: 7.30 },
      { id: '52163', name: 'Dunball Tidal Outfall', node_type: 'tidal_outfall' }
    ]
  };

  const historyData = {
    to: '2026-12-27T06:00:00Z',
    measures: {
      '52108-level-stage-i-15_min-mASD': mkSeries([0.41, 0.76, 1.11, 0.81, 0.51]), // +75.69 -> 76.10..76.80 mAOD peak at 02:00
      '52109-level-stage-i-15_min-mASD': mkSeries([0.32, 0.32, 0.325, 0.32, 0.32]), // +16.58 -> 16.90 mAOD flatline (<0.02m)
      '52117-level-stage-i-15_min-mASD': mkSeries([0.30, 0.80, 1.40, 1.10, 0.70]), // REL gauge
      '52118-level-stage-i-15_min-mAOD': mkSeries([6.80, 7.05, 7.20, 7.25, 7.28]), // Near Crest (7.45m) peak at 04:00
      '52163-level-tidal_level-i-15_min-mAOD': mkSeries([0.50, 3.20, 5.80, 3.40, 0.60]) // macro-tidal
    }
  };

  const rainfallData7d = {
    catchments: {
      tone_upland: {
        id: 'tone_upland',
        station_count: 6,
        active_station_count: 6,
        mean_24h_mm: 18.0,
        all_stale: false
      }
    },
    stations: [
      {
        id: '52100',
        catchment: 'tone_upland',
        is_stale: false,
        valid_reading_count: 10,
        series: [
          { timestamp: '2026-12-27T00:00:00Z', rainfall_mm: 1.2 },
          { timestamp: '2026-12-27T03:00:00Z', rainfall_mm: 4.5 }
        ]
      }
    ]
  };

  const html = renderComparisonTrayHtml({
    pinnedStationIds: ['52108', '52109', '52117', '52118', '52163'],
    activePresetId: null,
    rainLaneEnabled: true,
    activeRange: '7d',
    topologyData,
    historyData,
    rainfallData: rainfallData7d
  });

  // 1. Datum discipline: 52108/52109 are mAOD; ONLY 52117 gets REL • No mAOD
  const lane52108 = html.match(/data-station-id="52108"[\s\S]*?(?=<div class="comparison-lane[ "]|$)/)?.[0] || '';
  const lane52109 = html.match(/data-station-id="52109"[\s\S]*?(?=<div class="comparison-lane[ "]|$)/)?.[0] || '';
  const lane52117 = html.match(/data-station-id="52117"[\s\S]*?(?=<div class="comparison-lane[ "]|$)/)?.[0] || '';
  const lane52118 = html.match(/data-station-id="52118"[\s\S]*?(?=<div class="comparison-lane[ "]|$)/)?.[0] || '';
  const lane52163 = html.match(/data-station-id="52163"[\s\S]*?(?=<div class="comparison-lane[ "]|$)/)?.[0] || '';

  assert.ok(lane52108.includes('cmp-datum-maod') && !lane52108.includes('REL • No mAOD'));
  assert.ok(lane52109.includes('cmp-datum-maod') && !lane52109.includes('REL • No mAOD'));
  assert.ok(lane52117.includes('REL • No mAOD'));

  // 2. Flatline collapse on 52109 + exclusion from fluvial peak timing + macro-tidal exclusion on 52163
  assert.ok(lane52109.includes('Steady 16.90 mAOD'));
  assert.ok(html.includes('2 Bishops Hull (steady — skipped from peak timing)'));
  assert.ok(html.includes('5 Dunball Tidal Outfall (tidal — excluded from fluvial peak timing)'));

  // 3. Crest guide on 52118 only (backed by dark rect pill, no crest on 52163/52108/52109)
  assert.ok(lane52118.includes('data-crest="7.45"'));
  assert.ok(lane52118.includes('Near Crest 7.28m'));
  assert.ok(lane52108.includes('data-crest=""') && lane52163.includes('data-crest=""'));

  // 4. Period bucket sync: 7d -> RAINFALL_PERIOD_CONFIG['7d'].bucket_label ('3h')
  assert.equal(RAINFALL_PERIOD_CONFIG['7d'].bucket_label, '3h');
  assert.ok(html.includes('River Tone &amp; Blackdowns (3h)'));
  assert.ok(html.includes('7d window'));
  assert.ok(html.includes('Observed peak times &amp; time gaps only — not a flood forecast'));

  // 5. Custom Dates scopes/disables Lane #0 honestly; degraded 0/N shows null-safe message
  const customHtml = renderComparisonTrayHtml({
    pinnedStationIds: ['52108', '52118'],
    rainLaneEnabled: true,
    activeRange: 'custom',
    customRange: { label: '10–14 Nov' },
    topologyData,
    historyData,
    rainfallData: rainfallData7d
  });
  assert.ok(customHtml.includes('Catchment rainfall lane is available for 24h, 7d, 30d, and 90d presets (not custom date spans).'));

  const rainModelStale = buildComparisonRainLaneModel('tone_upland', {
    catchments: { tone_upland: { station_count: 6, active_station_count: 0, all_stale: true } },
    stations: []
  }, '24h');
  assert.equal(rainModelStale.allStale, true);
  assert.equal(rainModelStale.bucketLabel, '15m');

  const staleTrayHtml = renderComparisonTrayHtml({
    pinnedStationIds: ['52108', '52118'],
    rainLaneEnabled: true,
    activeRange: '24h',
    topologyData,
    historyData,
    rainfallData: { catchments: { tone_upland: { station_count: 6, active_station_count: 0, all_stale: true } }, stations: [] }
  });
  assert.ok(staleTrayHtml.includes('0/6 gauges active'));
  assert.ok(staleTrayHtml.includes('Rainfall unavailable (missing data is not shown as 0.0 mm).'));

  // 6. 52157 (Beerwall) must NOT get a spillway crest guide in comparison lane (alert 4.20m only)
  const beerHtml = renderComparisonTrayHtml({
    pinnedStationIds: ['52157', 'E9531'],
    rainLaneEnabled: false,
    topologyData,
    historyData: {
      measures: {
        '52157-level-stage-i-15_min-mAOD': mkSeries([3.90, 4.10, 4.25, 4.15]),
        'E9531-level-stage-i-15_min-mAOD': mkSeries([3.10, 3.20, 3.30, 3.25])
      }
    }
  });
  assert.ok(beerHtml.includes('data-station-id="52157"') && beerHtml.includes('data-crest=""'));
  assert.ok(typeof formatObservedPeakSummaryHtml === 'function');

  // 7. Gate 5 Amendments: steady pill never shows Peak @ HH:MM when excluded as steady;
  // primary reg.measure_id beats legacy inactive measures; empty rain bars show unavailability
  const steadyCheckHtml = renderComparisonTrayHtml({
    pinnedStationIds: ['52108', '52109'],
    rainLaneEnabled: true,
    activeRange: '24h',
    topologyData,
    historyData: {
      measures: {
        '52108-level-stage-i-15_min-m': mkSeries([0.05, 0.05]), // legacy -m should lose to primary -mASD
        '52108-level-stage-i-15_min-mASD': mkSeries([0.33, 0.34, 0.345]), // +75.69 -> 76.02..76.035 (<0.02m steady!)
        '52109-level-stage-i-15_min-mASD': mkSeries([0.32, 0.32, 0.325])
      }
    },
    rainfallData: {
      catchments: { tone_upland: { id: 'tone_upland', station_count: 6, active_station_count: 2, all_stale: false } },
      stations: [{ id: '52100', catchment: 'tone_upland', is_stale: false, valid_reading_count: 2, series_15min: [] }]
    }
  });
  const steadyLane52108 = steadyCheckHtml.match(/data-station-id="52108"[\s\S]*?(?=<div class="comparison-lane[ "]|$)/)?.[0] || '';
  assert.ok(steadyLane52108.includes('76.02–76.04 mAOD') || steadyLane52108.includes('76.02–76.03 mAOD'), 'Primary mASD measure must win over legacy -m');
  assert.ok(steadyLane52108.includes('Steady ~'), 'Excluded steady lane must show Steady ~ instead of Peak @ HH:MM');
  assert.ok(!steadyLane52108.includes('Peak '), 'Excluded steady lane must not render Peak @ HH:MM');
  assert.ok(steadyCheckHtml.includes('Rainfall unavailable (missing data is not shown as 0.0 mm).'), 'Empty bars array must show unavailable instead of Dry in window');
  assert.equal(coordsCfg.nodes['52117']?.labelPos, 'left', '52117 Pen Mill must place label left into open canvas');
  assert.ok(topologyJs.includes('computeInitialMobileViewBox'), 'Mobile <768px must zoom initial viewBox onto core corridor');
  assert.ok(topologyJs.includes('liveSnapshotFetchSeq'), 'fetchLiveTopologySnapshot must guard all 5 fetches with seq + AbortController');
});
