/**
 * Stage 2 UI, Formatter & Deduplication Tests (Issue #83, #118)
 *
 * Covers:
 * - Deduplicated `getRainfallBadgeMeta()` identity across app.js, rainfall.js, met_office_ui.js
 * - Whole-mm range formatter (never "0–0 mm", "< 1 mm" for sub-mm)
 * - Calm Yellow / >= 24h pill vs Active Amber / Red strip classification
 * - Overview `#rainfall-summary-banner` cue: dry, active, partial, offline, dry+active-alert
 *   (and bans internal "Blue-Sky Flood Guard" phrase from resident copy)
 * - Met Office warnings dialog HTML (attribution, separation notice, official URL, coverage)
 * - 4-zone Forecast Panel (nominal, active, freeze/snow, partial, offline, dry+active-alert,
 *   no jargon like "convective showers" / "2 km point sampling" / "(Near)" / "Hourly rain chance")
 * - Defensive Dunball weather note hook (`coastal_weather_context.surge_weather_risk`)
 * - Option 3 Ghost Column edge-case rule (point_count >= 2 && max - min >= 0.1) in radar_grid.js
 * - Copy Update (24h) & /api/summary.md Met Office warnings + 48h forecast + attribution
 * - HTML & methodology.html wiring checks
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  getRainfallBadgeMeta as sharedBadgeMeta,
  formatWholeMmRange,
  evaluateDryForecastActiveAlert,
  formatOverviewForecastCue,
  formatRevisionNote,
  formatZoneCoverageSummary,
  classifyMetOfficeWarningDisplay,
  formatDunballWeatherNote,
  renderMetOfficeWarningsBannerHtml,
  renderMetOfficeWarningsDialogBodyHtml,
  renderForecastPanelHtml
} from '../src/js/modules/met_office_ui.js';
import { getRainfallBadgeMeta as appBadgeMeta } from '../src/js/app.js';
import { getRainfallBadgeMeta as rainfallBadgeMeta } from '../src/js/rainfall.js';
import { renderTideOutlookPanel, renderTideWatchStrip } from '../src/js/modules/tide_outlook_ui.js';
import { buildForecastTimelineColumns } from '../src/js/radar_grid.js';
import { formatPatchUpdateText, buildMarkdownSummary } from '../src/js/update_formatter.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function makeForecastFixture(overrides = {}) {
  const baseTs = Date.parse('2026-12-23T06:00:00Z');
  const makeZone = (zoneId, pts, min48, mean48, max48, extra = {}) => ({
    zone_id: zoneId,
    point_count: pts,
    next_6h_mm: { min: min48 * 0.2, mean: mean48 * 0.2, max: max48 * 0.2 },
    next_24h_mm: { min: min48 * 0.65, mean: mean48 * 0.65, max: max48 * 0.65 },
    next_48h_mm: { min: min48, mean: mean48, max: max48 },
    h0_6_mm: { min: min48 * 0.2, mean: mean48 * 0.2, max: max48 * 0.2 },
    h6_24_mm: { min: min48 * 0.45, mean: mean48 * 0.45, max: max48 * 0.45 },
    h24_48_mm: { min: min48 * 0.35, mean: mean48 * 0.35, max: max48 * 0.35 },
    peak_rate_mm_hr: 4.2,
    max_precip_prob_pct: 80,
    max_snow_mm: 0,
    min_temp_c: 5.5,
    freezing_risk_points: [],
    covered_hours_6h: 6,
    covered_hours_24h: 24,
    covered_hours_48h: 48,
    partial_24h: false,
    partial_48h: false,
    partial: false,
    stale: false,
    revision: { trend: 'steady', delta_mm: 0, prior_model_run_time: '2026-12-23T00:00:00Z', overlap_hours: 36 },
    hourly_series: [
      { timestamp: new Date(baseTs).toISOString(), mean_mm: 1.5, min_mm: 0.5, max_mm: 2.5, mean_rate_mm_hr: 1.5, max_prob_pct: 80, point_count: pts },
      { timestamp: new Date(baseTs + 3600000).toISOString(), mean_mm: 0.5, min_mm: 0.5, max_mm: 0.5, mean_rate_mm_hr: 0.5, max_prob_pct: 40, point_count: 1 }
    ],
    ...extra
  });

  return {
    status: 'live',
    catchment_id: 'somerset',
    model_run_time: '2026-12-23T06:00:00Z',
    stale: false,
    partial: false,
    partial_24h: false,
    partial_48h: false,
    freezing_risk_temp_c: 1.0,
    point_count: 16,
    basin: makeZone('basin', 16, 12, 18, 28),
    zones: {
      tone_upland: makeZone('tone_upland', 6, 18, 23, 28, {
        min_temp_c: 0.5,
        freezing_risk_points: ['52100'],
        revision: { trend: 'revised_up', delta_mm: 4.2, prior_model_run_time: '2026-12-23T00:00:00Z', overlap_hours: 36 }
      }),
      parrett_upland: makeZone('parrett_upland', 3, 14, 18, 22),
      isle_upland: makeZone('isle_upland', 2, 11, 14, 18),
      moors_lowland: makeZone('moors_lowland', 5, 9, 12, 15, {
        revision: { trend: 'revised_down', delta_mm: -2.1, prior_model_run_time: '2026-12-23T00:00:00Z', overlap_hours: 36 }
      })
    },
    ...overrides
  };
}

const AMBER_WARNING = {
  catchment_id: 'somerset',
  warning_id: 'mo-amber-01',
  warning_level: 'AMBER',
  normalized_severity: 2,
  hazards: ['Rain', 'Wind'],
  is_dual_hazard: true,
  warning_status: 'ACTIVE',
  temporal_status: 'ACTIVE_NOW',
  starts_in_hours: 0,
  ends_in_hours: 15,
  headline: 'Amber warning of rain and wind',
  summary: 'Heavy rain and strong gusts may bring surface water on roads.',
  impact: 'Medium',
  likelihood: 'Medium',
  affected_zones: ['tone_upland', 'parrett_upland', 'isle_upland', 'moors_lowland'],
  zone_coverage: {
    tone_upland: { coverage_pct: 98 },
    parrett_upland: { coverage_pct: 94 },
    isle_upland: { coverage_pct: 89 },
    moors_lowland: { coverage_pct: 100 }
  },
  valid_from: '2026-12-23T00:00:00Z',
  valid_to: '2026-12-24T09:00:00Z',
  public_url: 'https://weather.metoffice.gov.uk/warnings-and-advice/uk-warnings'
};

const YELLOW_FAR_WARNING = {
  ...AMBER_WARNING,
  warning_id: 'mo-yellow-02',
  warning_level: 'YELLOW',
  normalized_severity: 1,
  hazards: ['Rain'],
  temporal_status: 'UPCOMING',
  starts_in_hours: 34,
  affected_zones: ['tone_upland'],
  zone_coverage: { tone_upland: { coverage_pct: 12 } }
};

test('Issue #118 dedup: app.js and rainfall.js re-export the exact same getRainfallBadgeMeta', () => {
  assert.equal(appBadgeMeta, sharedBadgeMeta);
  assert.equal(rainfallBadgeMeta, sharedBadgeMeta);
});

test('formatWholeMmRange never renders 0–0 mm and handles sub-mm, exact, and range values', () => {
  assert.equal(formatWholeMmRange({ min: 0, mean: 0.1, max: 0.3 }), '< 1 mm');
  assert.equal(formatWholeMmRange({ min: 0, mean: 0, max: 0 }), '< 1 mm');
  assert.equal(formatWholeMmRange({ min: 5.2, mean: 5.3, max: 5.4 }), '5 mm');
  assert.equal(formatWholeMmRange({ min: 17.8, mean: 22.1, max: 28.4 }), '18–28 mm');
  assert.equal(formatWholeMmRange(null), '—');
});

test('Warnings classification and rendering separate calm Yellow pill from active Amber/Red strip', () => {
  assert.equal(classifyMetOfficeWarningDisplay(AMBER_WARNING), 'strip');
  assert.equal(classifyMetOfficeWarningDisplay(YELLOW_FAR_WARNING), 'pill');
  assert.equal(classifyMetOfficeWarningDisplay({ ...AMBER_WARNING, temporal_status: 'UPCOMING', starts_in_hours: 30 }), 'pill');

  assert.equal(renderMetOfficeWarningsBannerHtml({ warnings: [] }), '');

  const stripHtml = renderMetOfficeWarningsBannerHtml({ warnings: [AMBER_WARNING] });
  assert.match(stripHtml, /met-office-strip is-amber/);
  assert.match(stripHtml, /Met Office Amber:/);
  assert.match(stripHtml, /Rain &amp; Wind/);
  assert.match(stripHtml, /Active Now/);

  const pillHtml = renderMetOfficeWarningsBannerHtml({ warnings: [YELLOW_FAR_WARNING] });
  assert.match(pillHtml, /met-office-pill is-yellow/);
  assert.match(pillHtml, /Met Office Yellow:/);
  assert.match(pillHtml, /in 34h/);

  const dialogHtml = renderMetOfficeWarningsDialogBodyHtml({ warnings: [AMBER_WARNING] });
  assert.match(dialogHtml, /Covers all Somerset catchments/);
  assert.match(dialogHtml, /Read official warning on Met Office/);
  assert.doesNotMatch(dialogHtml, /mo-dialog-attribution/, 'attribution lives once in .drawer-footer-note (no duplication)');
  assert.match(dialogHtml, /is-amber/);
  assert.doesNotMatch(dialogHtml, /tone_upland/);

  assert.match(formatZoneCoverageSummary(YELLOW_FAR_WARNING), /Clips Tone headwaters \(12%\)/);
});

test('Overview forecast cue handles dry, active, partial, offline, and dry-with-active-alert without banned jargon', () => {
  assert.equal(formatOverviewForecastCue(null).text, 'Forecast unavailable');
  assert.equal(formatOverviewForecastCue(makeForecastFixture({ status: 'unavailable', basin: null })).text, 'Forecast unavailable');
  assert.equal(formatOverviewForecastCue(makeForecastFixture({ stale: true })).text, 'Forecast delayed');

  const active = makeForecastFixture();
  assert.equal(formatOverviewForecastCue(active).text, 'Next 48h: 12–28 mm');

  const partial = makeForecastFixture({ partial: true, partial_48h: true });
  assert.match(formatOverviewForecastCue(partial).text, /Next 24h:.*48h delayed/);

  const dry = makeForecastFixture({
    basin: { ...makeForecastFixture().basin, next_24h_mm: { min: 0, mean: 0.2, max: 0.5 }, next_48h_mm: { min: 0, mean: 0.4, max: 0.9 } }
  });
  assert.equal(evaluateDryForecastActiveAlert(dry, {}), false);
  assert.equal(evaluateDryForecastActiveAlert(dry, { eaActiveCount: 1 }), true);
  assert.equal(formatOverviewForecastCue(dry, {}).text, 'Next 48h: < 1 mm');
  const dryAlertCue = formatOverviewForecastCue(dry, { eaActiveCount: 1 }).text;
  assert.equal(dryAlertCue, 'Dry ahead — upland water still moving down');
  assert.doesNotMatch(dryAlertCue, /blue-sky/i);
});

test('4-Zone Forecast Panel renders approved plain-English copy, freeze badge, revision notes, and zero jargon', () => {
  const rainfallMock = {
    gauge_history_30d: {
      tone_upland: Array.from({ length: 30 }, () => ({ mean_mm: 2.0 }))
    }
  };
  const html = renderForecastPanelHtml(makeForecastFixture(), rainfallMock);
  assert.match(html, /Tone &amp; Blackdowns/);
  assert.match(html, /Parrett &amp; Yeo \(Dorset Hills\)/);
  assert.match(html, /River Isle Headwaters/);
  assert.match(html, /Moors &amp; Sowy\/KSD/);
  assert.match(html, /Next 48h: 18–28 mm/);
  assert.match(html, /24–48h \(outlook\):/);
  assert.match(html, /Peak rain chance:/);
  assert.match(html, /Cold\/snow on hilltops/);
  assert.match(html, /Revised up since 00:00 \(\+4 mm\)/);
  assert.match(html, /Past 7d: 14 mm · Past 30d: 60 mm \(EA gauges\)/);
  assert.match(html, /Powered by Met Office data/);
  assert.doesNotMatch(html, /Hourly rain chance/i);
  assert.doesNotMatch(html, /\(Near\)|\(Mod\)/);
  assert.doesNotMatch(html, /convective showers/i);
  assert.doesNotMatch(html, /2 km point sampling/i);
  assert.doesNotMatch(html, /blue-sky/i);
  const visibleText = html.replace(/<[^>]+>/g, ' ');
  assert.doesNotMatch(visibleText, /tone_upland|parrett_upland|isle_upland|moors_lowland/);

  const partialHtml = renderForecastPanelHtml(makeForecastFixture({ partial: true, partial_48h: true }));
  assert.match(partialHtml, /Next 24h shown — 48h update delayed/);

  const offlineHtml = renderForecastPanelHtml({ status: 'unavailable' });
  assert.match(offlineHtml, /48h forecast unavailable — live EA gauges and 1 km radar remain active\./);

  const dryFc = makeForecastFixture({
    basin: { ...makeForecastFixture().basin, next_24h_mm: { min: 0, mean: 0.1, max: 0.3 } }
  });
  const dryAlertHtml = renderForecastPanelHtml(dryFc, null, { eaActiveCount: 2 });
  assert.match(dryAlertHtml, /Dry weather ahead — existing upland water is still moving downstream\./);

  assert.equal(formatRevisionNote({ trend: 'steady' }), 'Steady across recent updates');
});

test('Dunball weather note hook renders ONLY when coastal_weather_context.surge_weather_risk === true', () => {
  assert.equal(formatDunballWeatherNote({ dunball_tide_lock: {} }), '');
  assert.equal(
    formatDunballWeatherNote({ dunball_tide_lock: { coastal_weather_context: { surge_weather_risk: false } } }),
    ''
  );
  const tiActive = {
    dunball_tide_lock: {
      coastal_weather_context: {
        surge_weather_risk: true,
        peak_onshore_wind_ms: 12.1,
        wind_dir_label: 'WSW',
        min_mslp_hpa: 994.2
      },
      budget: { total_lock_h: 10.5, days: [] }
    }
  };
  const note = formatDunballWeatherNote(tiActive);
  assert.equal(note, 'Weather note: Onshore wind (27 mph WSW) and low pressure (994 hPa) forecast near high water — tide times above are astronomical only.');

  const panelHtml = renderTideOutlookPanel(tiActive, { mode: 'dashboard' });
  assert.match(panelHtml, /Weather note: Onshore wind \(27 mph WSW\) and low pressure \(994 hPa\)/);
  const stripHtml = renderTideWatchStrip({
    ...tiActive,
    coastal_nowcast: { phase: 'NOMINAL' },
    dunball_tide_lock: { ...tiActive.dunball_tide_lock, compound_overtopping_setup: { watch_active: true, factors: {} } }
  });
  assert.match(stripHtml, /Weather note: Onshore wind/);
});

test('Copy Update (24h) and /api/summary.md include Met Office warnings, 48h forecast, and DataHub attribution', () => {
  const nowMs = Date.parse('2026-12-23T06:00:00Z');
  const fc = makeForecastFixture();

  // Heavy rain + Amber warning -> included + Powered by Met Office data
  const activeUpdate = formatPatchUpdateText({
    nowMs,
    generatedAt: nowMs,
    measures: {},
    weatherWarnings: [AMBER_WARNING, YELLOW_FAR_WARNING],
    forecast: fc
  });
  assert.match(activeUpdate, /Met Office Amber Warning \(Rain & Wind\): Active Now/);
  assert.doesNotMatch(activeUpdate, /Met Office Yellow Warning/, 'Far yellow warning should not clutter SMS update');
  assert.match(activeUpdate, /48h rain forecast: 12–28 mm across Somerset/);
  assert.match(activeUpdate, /Powered by Met Office data\./);

  // Dry forecast + active EA warning -> dry ahead note + attribution
  const dryFc = makeForecastFixture({
    basin: { ...fc.basin, next_24h_mm: { min: 0, mean: 0.1, max: 0.3 }, next_48h_mm: { min: 0, mean: 0.2, max: 0.4 } },
    zones: {
      tone_upland: { ...fc.zones.tone_upland, next_48h_mm: { min: 0, mean: 0.2, max: 0.4 } }
    }
  });
  const dryAlertUpdate = formatPatchUpdateText({
    nowMs,
    generatedAt: nowMs,
    measures: {},
    eaWarnings: [{ target_area_notation: '112WAFTPM', area_name: 'River Tone', severity_level: 3, severity_label: 'Flood Alert', status: 'ACTIVE' }],
    forecast: dryFc
  });
  assert.match(dryAlertUpdate, /Dry ahead \(< 2 mm\), but existing upland water is still moving downstream/);
  assert.match(dryAlertUpdate, /Powered by Met Office data\./);

  // Summary Markdown always includes segregated DataHub section
  const md = buildMarkdownSummary({
    nowMs,
    generatedAt: nowMs,
    measures: {},
    weatherWarnings: [AMBER_WARNING],
    forecast: fc
  });
  assert.match(md, /## Met Office Weather Warnings & 48h Forecast \(DataHub Terms\)/);
  assert.match(md, /AMBER Rain & Wind/);
  assert.match(md, /\*\*Next 48h Rainfall Forecast \(16 Somerset points\):\*\* 12–28 mm/);
  assert.match(md, /Powered by Met Office data/);
  // Partial 48h & stale run guards ([POLISH-5])
  const partialFc = {
    ...fc,
    partial_48h: true,
    basin: { ...fc.basin, next_24h_mm: { min: 12, mean: 16, max: 22 } }
  };
  const partialUpdate = formatPatchUpdateText({
    nowMs,
    generatedAt: nowMs,
    eaWarnings: [{ target_area_notation: '112WAFTPM', area_name: 'Curry Moor', severity_level: 3, severity_label: 'Flood Alert', status: 'ACTIVE' }],
    measures: {},
    weatherWarnings: [],
    forecast: partialFc
  });
  assert.match(partialUpdate, /24h rain forecast \(48h delayed\): 12–22 mm across Somerset/);

  const staleMd = buildMarkdownSummary({
    nowMs,
    generatedAt: nowMs,
    measures: {},
    weatherWarnings: [],
    forecast: { ...fc, stale: true, partial_48h: true }
  });
  assert.match(staleMd, /Next 24h \(48h delayed\)/);
  assert.match(staleMd, /cached \/ stale/);
});

test('HTML views, methodology, JSON-LD licence segregation, and radar_grid ghost-column DOM contract', () => {
  const indexHtml = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');
  const rainfallHtml = fs.readFileSync(path.join(ROOT, 'src/rainfall.html'), 'utf8');
  const methodologyHtml = fs.readFileSync(path.join(ROOT, 'src/methodology.html'), 'utf8');
  const radarGridSrc = fs.readFileSync(path.join(ROOT, 'src/js/radar_grid.js'), 'utf8');

  // Option 2: #met-office-warnings-slot lives inside .header-summary-row on index.html
  const rowIdx = indexHtml.indexOf('class="header-summary-row"');
  const slotIdx = indexHtml.indexOf('id="met-office-warnings-slot"');
  const rainBannerIdx = indexHtml.indexOf('id="rainfall-summary-banner"');
  assert.ok(rowIdx > 0 && slotIdx > rowIdx && slotIdx < rainBannerIdx);
  assert.ok(indexHtml.includes('id="met-office-warnings-dialog"'));
  assert.ok(rainfallHtml.includes('id="met-office-warnings-dialog"'));
  assert.ok(rainfallHtml.includes('id="forecast-panel-root"'));
  assert.ok(rainfallHtml.includes('Met Office Weather DataHub Terms'));
  assert.ok(methodologyHtml.includes('id="met-office-datahub-methodology"'));

  // Consolidated single attribution in modal .drawer-footer-note ([POLISH-1])
  assert.match(indexHtml, /id="met-office-warnings-dialog"[\s\S]*?drawer-footer-note[\s\S]*?Powered by Met Office data/);
  assert.match(rainfallHtml, /id="met-office-warnings-dialog"[\s\S]*?drawer-footer-note[\s\S]*?Powered by Met Office data/);

  // JSON-LD 3-way licence segregation ([BLOCKER-4]): DataHub URLs live inside isBasedOn, NOT parent distribution
  const parseLd = (html) => {
    const m = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    assert.ok(m, 'JSON-LD script missing');
    return JSON.parse(m[1]);
  };
  for (const [name, html] of [['index.html', indexHtml], ['rainfall.html', rainfallHtml]]) {
    const ld = parseLd(html);
    const ds = ld['@graph'].find((n) => n['@type'] === 'Dataset');
    const parentUrls = ds.distribution.map((d) => d.contentUrl);
    assert.ok(!parentUrls.some((u) => u.includes('/api/warnings/weather') || u.includes('/api/forecast')), `${name} leaks DataHub URLs into parent distribution`);
    assert.equal(ds.isBasedOn.license, 'https://datahub.metoffice.gov.uk/terms-and-conditions');
    const dhUrls = ds.isBasedOn.distribution.map((d) => d.contentUrl);
    assert.ok(dhUrls.includes('https://floodtelemetry.uk/api/warnings/weather'));
    assert.ok(dhUrls.includes('https://floodtelemetry.uk/api/forecast'));
  }

  // Real DOM render assertions for Option 3 ghost column & min <= avg <= max ([BLOCKER-1]) + partial spacers ([BLOCKER-2])
  const ghostHtml = buildForecastTimelineColumns([
    { timestamp: '2026-12-24T01:00:00Z', point_count: 1, min_mm: 0.2, mean_mm: 0.2, max_mm: 1.5, mean_rate_mm_hr: 5.0, max_prob_pct: 40 },
    { timestamp: '2026-12-24T02:00:00Z', point_count: 2, min_mm: 0.4, mean_mm: 0.42, max_mm: 0.45, mean_rate_mm_hr: 3.0, max_prob_pct: 50 },
    { timestamp: '2026-12-24T03:00:00Z', point_count: 16, min_mm: 0.4, mean_mm: 1.2, max_mm: 2.5, mean_rate_mm_hr: 9.9, max_prob_pct: 80 }
  ], 4.0, '24h');
  const buttons = Array.from(ghostHtml.matchAll(/<button[^>]*data-lead-h="(\d+)"[^>]*data-avg="([^"]+)"[^>]*data-min="([^"]+)"[^>]*data-max="([^"]+)"[^>]*data-has-ghost="([^"]+)"/g));
  assert.equal(buttons.length, 3);
  assert.equal(buttons[0][5], 'false', 'point_count === 1 must not render ghost column');
  assert.equal(buttons[1][5], 'false', 'max - min < 0.1 must not render ghost column');
  assert.equal(buttons[2][5], 'true', 'point_count >= 2 && max - min >= 0.1 must render ghost column');
  for (const [, leadH, avgS, minS, maxS] of buttons) {
    const avg = Number(avgS);
    const min = Number(minS);
    const max = Number(maxS);
    assert.ok(avg >= min && avg <= max, `lead +${leadH}h violated min <= avg <= max (${min} <= ${avg} <= ${max})`);
  }
  assert.equal((ghostHtml.match(/class="forecast-ghost-col"/g) || []).length, 1);
  assert.equal((ghostHtml.match(/is-forecast-spacer/g) || []).length, 45, 'partial 3h series should emit 45 spacers to lock 48h Cartesian scale');
  assert.ok(radarGridSrc.includes('Past 24h observed · Next 48h forecast'));
});
