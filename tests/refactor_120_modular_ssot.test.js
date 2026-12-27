import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as hydroEngine from '../src/js/hydro_engine.js';
import { AREA_MAPPINGS } from '../src/js/topology.js';
import { renderCatchmentDashboardCards, FALLBACK_SOMERSET_DASHBOARD_CARDS } from '../src/js/modules/dashboard_cards.js';
import { createHtmlRenderer } from '../src/server/html_renderer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

test('Issue #120: hydro_engine.js barrel exposes all 8 domain modules and preserves all canonical exports', () => {
  const hydroDir = path.join(ROOT_DIR, 'src/js/hydro');
  for (const modName of [
    'registry.js',
    'structures.js',
    'trajectories.js',
    'topology_eval.js',
    'assets.js',
    'roads_eval.js',
    'rainfall_math.js',
    'wave_lag.js'
  ]) {
    assert.equal(fs.existsSync(path.join(hydroDir, modName)), true, `src/js/hydro/${modName} must exist`);
  }

  const barrelSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/js/hydro_engine.js'), 'utf8');
  assert.ok(barrelSrc.length < 1024, 'hydro_engine.js must be a thin export * barrel');
  assert.ok(Object.keys(hydroEngine).length >= 133, 'hydro_engine.js must preserve all 133+ exports');
});

test('Issue #120: TOPOLOGY_NETWORK_CONFIG, area_profiles.json, and topology_coordinates.json eliminate 1:1 duplication', () => {
  const topoJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'src/js/config/topology_network.json'), 'utf8'));
  assert.deepEqual(hydroEngine.TOPOLOGY_NETWORK_CONFIG, topoJson);

  const areaProfilesJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'src/js/config/area_profiles.json'), 'utf8'));
  assert.deepEqual(Object.keys(hydroEngine.PATCH_PROFILES), Object.keys(areaProfilesJson));
  assert.deepEqual(
    Object.keys(AREA_MAPPINGS).sort(),
    ['bridgwater', 'burrowbridge', 'curry_moor', 'langport', 'muchelney', 'taunton']
  );
  assert.equal(AREA_MAPPINGS.langport.primaryNodeId, '52233');
  assert.equal(AREA_MAPPINGS.muchelney.catchment, 'tributaries');
  assert.equal(AREA_MAPPINGS.burrowbridge.catchment, 'all');

  const coordsJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'src/js/config/topology_coordinates.json'), 'utf8'));
  assert.deepEqual(coordsJson.viewBox, { x: 0, y: 0, w: 1160, h: 680 });
  assert.equal(Object.keys(coordsJson.nodes).length, 27);
});

test('Issue #120: evaluateCatchmentGlobalRollup preserves Somerset global status parity and supports generic catchments', () => {
  const somersetCfg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'src/js/config/catchments/somerset.json'), 'utf8'));
  assert.ok(somersetCfg.status_rollup && Array.isArray(somersetCfg.status_rollup.evaluations));
  assert.equal(somersetCfg.dashboard_cards.length, 6);
  assert.deepEqual(
    somersetCfg.dashboard_cards.map(c => c.id),
    FALLBACK_SOMERSET_DASHBOARD_CARDS.map(c => c.id)
  );

  // 1. Nominal baseflow
  const nominal = hydroEngine.evaluateCatchmentGlobalRollup({}, somersetCfg, {
    nowMs: Date.parse('2026-01-15T12:00:00Z'),
    tidalIntelligence: { dunball_tide_lock: { status: 'DISCHARGING' } }
  });
  assert.equal(nominal.isTideLocked, false);
  assert.equal(nominal.globalStatus.topSeverity, 5);

  // 2. Hookbridge overtopping + Tide lock
  const overtop = hydroEngine.evaluateCatchmentGlobalRollup({
    '52118-level-stage-i-15_min-mAOD': [{ value: 7.55 }],
    '52127-level-stage-i-15_min-mAOD': [{ value: 5.50 }]
  }, somersetCfg, {
    nowMs: Date.parse('2026-01-15T12:00:00Z'),
    tidalIntelligence: { dunball_tide_lock: { status: 'TIDE_LOCKED' } }
  });
  assert.equal(overtop.isTideLocked, true);
  assert.equal(overtop.globalStatus.topSeverity, 2);

  // 3. Generic custom catchment config (ahead of #87/#88)
  const customCfg = {
    status_rollup: {
      evaluations: [
        { type: 'gauge_alert', name: 'Test Gauge', station_id: '52162', alert_level_mAOD: 6.0 }
      ]
    }
  };
  const customAlert = hydroEngine.evaluateCatchmentGlobalRollup({
    '52162-level-stage-i-15_min-mAOD': [{ value: 6.20 }]
  }, customCfg);
  assert.equal(customAlert.globalStatus.topSeverity, 4);
});

test('Issue #120: renderCatchmentDashboardCards isolates card errors with fallback cards', () => {
  const appended = [];
  const nextCards = { appendChild: (el) => appended.push(el) };
  const evals = [];
  const ctx = {
    evals,
    ui: {
      createMoorFallbackCard: (opts) => ({ fallback: true, ...opts })
    }
  };
  // Deliberately omit telemetry to force renderer exceptions and verify per-card fault isolation
  renderCatchmentDashboardCards(FALLBACK_SOMERSET_DASHBOARD_CARDS, ctx, nextCards);
  assert.equal(appended.length, 6);
  assert.equal(evals.length, 6);
  assert.ok(appended.every(c => c.fallback === true));
});

test('Issue #120: html_renderer importmap covers config JSON files with version cache-busting', () => {
  const renderer = createHtmlRenderer({
    publicDir: path.join(ROOT_DIR, 'src'),
    partialsDir: path.join(ROOT_DIR, 'src/partials'),
    assetVersion: '2.13.0-test'
  });
  const match = renderer.importMapTag.match(/<script type="importmap">([\s\S]*?)<\/script>/);
  assert.ok(match);
  const imports = JSON.parse(match[1]).imports;
  assert.equal(imports['/js/config/topology_network.json'], '/js/config/topology_network.json?v=2.13.0-test');
  assert.equal(imports['/somerset/js/config/area_profiles.json'], '/somerset/js/config/area_profiles.json?v=2.13.0-test');
  assert.equal(imports['/js/config/topology_coordinates.json'], '/js/config/topology_coordinates.json?v=2.13.0-test');
});

test('Issue #120: CSS split puts all shared cross-page selectors in base.css with zero page leakage', () => {
  const baseCss = fs.readFileSync(path.join(ROOT_DIR, 'src/css/base.css'), 'utf8');
  const requiredInBase = [
    '.sponge-inline-pill', '.sponge-moist', '.sponge-dry', '.sponge-saturated', '.sponge-waterlogged',
    '.provenance-tag', '.prov-high', '.prov-medium', '.prov-info',
    '.visual-evidence-btn', '.road-evidence-btn', '.visual-evidence-btn-night',
    '.card-title', '.river-tag', '.badge', '.badge-secure', '.badge-passable',
    '.sparkline-header', '.sparkline-stats-bar', 'svg.micro-sparkline',
    '.gauge-id-badge', '.gauge-rel-badge',
    '.inspector-upstream-context', '.ea-upstream-context',
    '.hyetograph-full-link', '.filter-label', '.status-pill'
  ];
  for (const sel of requiredInBase) {
    assert.ok(baseCss.includes(sel), `base.css must define shared cross-page selector ${sel}`);
  }

  const allCssFiles = ['base.css', 'dashboard.css', 'topology.css', 'rainfall.css', 'roads.css'];
  const classToFiles = new Map();
  for (const f of allCssFiles) {
    const txt = fs.readFileSync(path.join(ROOT_DIR, 'src/css', f), 'utf8');
    for (const m of txt.matchAll(/\.([a-zA-Z_][a-zA-Z0-9_-]*)/g)) {
      if (!classToFiles.has(m[1])) classToFiles.set(m[1], new Set());
      classToFiles.get(m[1]).add(f);
    }
  }

  const strictPages = [
    { name: 'topology.html', ownCss: 'topology.css', sources: ['src/topology.html', 'src/js/topology.js', 'src/js/modules/topology_inspector_renderers.js', 'src/js/modules/ea_warnings_panel.js', 'src/js/modules/tide_outlook_ui.js'] },
    { name: 'roads.html', ownCss: 'roads.css', sources: ['src/roads.html', 'src/js/roads.js', 'src/js/modules/tide_outlook_ui.js'] },
    { name: 'methodology.html', ownCss: null, sources: ['src/methodology.html'] }
  ];
  for (const page of strictPages) {
    for (const srcRel of page.sources) {
      const txt = fs.readFileSync(path.join(ROOT_DIR, srcRel), 'utf8');
      const matches = [
        ...txt.matchAll(/class\s*=\s*["'`]([^"'`${}]+)["'`]/g),
        ...txt.matchAll(/classList\.(?:add|toggle|contains|remove)\(\s*["'`]([^"'`]+)["'`]/g)
      ];
      for (const m of matches) {
        for (const cls of m[1].trim().split(/\s+/)) {
          if (!cls || cls.includes('$')) continue;
          const definedIn = classToFiles.get(cls);
          if (!definedIn) continue;
          const loaded = definedIn.has('base.css') || (page.ownCss && definedIn.has(page.ownCss));
          assert.ok(loaded, `${page.name} (${srcRel}) uses .${cls} which is missing from base.css + ${page.ownCss}`);
        }
      }
    }
  }
});
