import test from 'node:test';
import assert from 'node:assert/strict';

import {
  formatTimeSpan,
  formatFreshnessPill,
  applyFreshnessPill
} from '../src/js/modules/dom_utils.js';

import {
  escapeHTML,
  escapeAttr,
  normalizePoints,
  computeSparklineBounds,
  checkFlatStage,
  getSparklineDimensions,
  projectCoordinates,
  buildSvgPoints,
  buildSvgPath,
  calculatePointY,
  computeTideLockIntervals,
  evaluateCrestVisuals,
  formatTimestampTooltip,
  formatRelativeAge,
  formatSpanUnit,
  calculateRatioFromEvent,
  calculateSparklineScrubIndex,
  renderGridLines,
  renderYAxisLabels,
  renderCrestGuide,
  renderSingleSparkline,
  renderDualSparkline,
  renderInspectorSparkline,
  renderMicroSparkline,
  normalizeRainfallSeries,
  renderHyetographSparkline,
  PRECIPITATION_PALETTE
} from '../src/js/sparkline.js';

test('Sparkline: normalizePoints normalizes numbers and various object shapes', () => {
  const numInput = [1.2, 1.5, 1.8];
  const normNums = normalizePoints(numInput);
  assert.equal(normNums.count, 3);
  assert.deepEqual(normNums.values, [1.2, 1.5, 1.8]);
  assert.equal(normNums.latestVal, 1.8);

  const objInput = [
    { value: 2.10, time: '2026-10-29T10:00:00Z' },
    { value: 2.35, isoTime: '2026-10-29T10:15:00Z' },
    { value: 2.50, dateTime: '2026-10-29T10:30:00Z' },
    { value: NaN } // should be filtered
  ];
  const normObjs = normalizePoints(objInput);
  assert.equal(normObjs.count, 3);
  assert.deepEqual(normObjs.values, [2.10, 2.35, 2.50]);
  assert.deepEqual(normObjs.timestamps, [
    '2026-10-29T10:00:00Z',
    '2026-10-29T10:15:00Z',
    '2026-10-29T10:30:00Z'
  ]);
  assert.equal(normObjs.latestVal, 2.50);

  // Empty / invalid cases
  assert.deepEqual(normalizePoints([]), { values: [], timestamps: [], count: 0, latestVal: null });
  assert.deepEqual(normalizePoints(null), { values: [], timestamps: [], count: 0, latestVal: null });
});

test('Sparkline: computeSparklineBounds enforces minSpan and handles small variations', () => {
  const tightValues = [5.00, 5.02, 5.01];
  const bounds = computeSparklineBounds(tightValues, { minSpan: 0.50 });
  assert.equal(bounds.rawMin, 5.00);
  assert.equal(bounds.rawMax, 5.02);
  assert.ok(Math.abs(bounds.rawRange - 0.02) < 1e-6);
  // minSpan = 0.50 enforced around midpoint 5.01
  assert.ok(Math.abs(bounds.yMin - (5.01 - 0.25)) < 1e-6);
  assert.ok(Math.abs(bounds.yMax - (5.01 + 0.25)) < 1e-6);
  assert.equal(bounds.effectiveRange, 0.50);
});

test('Sparkline: computeSparklineBounds expands frame only when crest is relevant (UI-DAT-02)', () => {
  const calmValues = [5.10, 5.15, 5.20]; // Hookbridge crest = 7.45m; difference > 2m
  const calmBounds = computeSparklineBounds(calmValues, { crestHeight: 7.45 });
  assert.equal(calmBounds.isCrestRelevant, false);
  // Does NOT blow out axis scale by 300% to fit distant dormant crest
  assert.ok(calmBounds.yMax < 6.00);

  const floodValues = [6.50, 6.70, 6.95]; // Within 0.80m of 7.45m crest
  const floodBounds = computeSparklineBounds(floodValues, { crestHeight: 7.45 });
  assert.equal(floodBounds.isCrestRelevant, true);
  assert.ok(floodBounds.yMax >= 7.45 + 0.05);
  assert.ok(floodBounds.yMin <= 7.45 - 0.80);
});

test('Sparkline: checkFlatStage enforces [UI-DAT-01] Spatial Monotonicity', () => {
  // Delta < 1cm
  const flat = checkFlatStage(3.400, 3.404, 0.004);
  assert.equal(flat.isFlatStage, true);
  assert.equal(flat.topLabel, 'Max 3.40m');
  assert.equal(flat.botLabel, 'Min 3.40m');

  // Delta >= 1cm
  const normal = checkFlatStage(3.40, 3.65, 0.25);
  assert.equal(normal.isFlatStage, false);
  assert.equal(normal.topLabel, 'Max 3.65m');
  assert.equal(normal.botLabel, 'Min 3.40m');
});

test('Sparkline: projectCoordinates projects Cartesian extremes accurately (UI-DAT-02)', () => {
  const values = [2.00, 3.00, 4.00];
  const bounds = { yMin: 2.00, effectiveRange: 2.00 };
  const dims = {
    width: 300,
    height: 75,
    marginTop: 16,
    marginBottom: 16,
    marginLeft: 8,
    marginRight: 68,
    drawWidth: 224,
    drawHeight: 43
  };

  const projected = projectCoordinates(values, bounds, dims);
  assert.equal(projected.length, 3);
  // First point at x = marginLeft, y = height - marginBottom (normalizedY = 0)
  assert.equal(projected[0].x, 8);
  assert.equal(projected[0].y, 75 - 16);

  // Mid point at normalizedY = 0.5
  assert.equal(projected[1].x, 8 + 112);
  assert.equal(projected[1].y, 75 - 16 - 21.5);

  // Last point at x = marginLeft + drawWidth, y = marginTop (normalizedY = 1)
  assert.equal(projected[2].x, 8 + 224);
  assert.equal(projected[2].y, 16);

  const pointsStr = buildSvgPoints(projected);
  assert.equal(pointsStr, '8.0,59.0 120.0,37.5 232.0,16.0');

  const pathStr = buildSvgPath(projected);
  assert.equal(pathStr, 'M 8.0,59.0 120.0,37.5 232.0,16.0');
});

test('Sparkline: computeTideLockIntervals accurately flags sea >= inland windows', () => {
  const sea = [3.0, 3.5, 4.2, 4.5, 3.8, 2.5];
  const inland = [3.2, 3.4, 3.4, 3.5, 3.5, 3.5];
  // i=0: sea 3.0 < inland 3.2 (open)
  // i=1: sea 3.5 >= inland 3.4 (locked)
  // i=2: sea 4.2 >= inland 3.4 (locked)
  // i=3: sea 4.5 >= inland 3.5 (locked)
  // i=4: sea 3.8 >= inland 3.5 (locked)
  // i=5: sea 2.5 < inland 3.5 (open)
  const intervals = computeTideLockIntervals(sea, inland);
  assert.deepEqual(intervals, [{ start: 1, end: 4 }]);
});

test('Sparkline: evaluateCrestVisuals enforces [UI-COL-03] dynamic semantic colors', () => {
  const crest = 7.45;

  // Safe (> 30cm clearance): Muted Slate #64748b
  const safe = evaluateCrestVisuals(6.80, crest);
  assert.equal(safe.crestStroke, '#64748b');
  assert.ok(safe.crestLabelText.includes('Crest 7.45m'));
  assert.ok(!safe.crestLabelText.includes('▲'));
  assert.ok(!safe.crestLabelText.includes('⚠️'));

  // Near crest (<= 30cm clearance): Amber #f59e0b
  const near = evaluateCrestVisuals(7.20, crest);
  assert.equal(near.crestStroke, '#f59e0b');
  assert.ok(near.crestLabelText.includes('⚠️ Crest 7.45m'));

  // Active Overtopping (stage >= crest): Emergency Red #ef4444
  const over = evaluateCrestVisuals(7.55, crest);
  assert.equal(over.crestStroke, '#ef4444');
  assert.ok(over.crestLabelText.includes('▲ Overtopping 7.45m'));
});

test('Sparkline: formatTimestampTooltip and formatRelativeAge handle time formatting', () => {
  const iso = '2026-10-29T14:30:00Z';
  const formatted = formatTimestampTooltip(iso);
  assert.equal(formatted.isValid, true);
  assert.ok(formatted.dateStr.includes('29'));
  assert.ok(formatted.dateStr.includes('Oct'));
  assert.ok(formatted.fullGmt.includes('29 Oct'));
  assert.ok(formatted.fullGmt.includes('GMT'));

  // Relative age tests
  const now = Date.now();
  assert.equal(formatRelativeAge(now - 10000), '(Just now)');
  assert.equal(formatRelativeAge(now - 5 * 60 * 1000), '(5m ago)');
  assert.equal(formatRelativeAge(now - 150 * 60 * 1000), '(2h 30m ago)');
  assert.equal(formatRelativeAge(now - 28 * 3600 * 1000), '(1d 4h ago)');
});

test('Sparkline: calculateSparklineScrubIndex and calculateRatioFromEvent bounds checking', () => {
  assert.equal(calculateSparklineScrubIndex(0, 96), 0);
  assert.equal(calculateSparklineScrubIndex(1.0, 96), 95);
  assert.equal(calculateSparklineScrubIndex(0.5, 96), 48);
  assert.equal(calculateSparklineScrubIndex(-0.1, 96), 0);
  assert.equal(calculateSparklineScrubIndex(1.5, 96), 95);
});

test('Sparkline: renderSingleSparkline and renderDualSparkline render WCAG accessible SVG', () => {
  const points = [
    { value: 2.10, time: '2026-10-29T10:00:00Z' },
    { value: 3.50, time: '2026-10-29T11:00:00Z' },
    { value: 4.80, time: '2026-10-29T12:00:00Z' }
  ];

  const singleHtml = renderSingleSparkline(points, '#4ade80', { streamLabel: 'Currymoor PS', stationId: '52118' });
  assert.ok(singleHtml.includes('class="sparkline-wrapper"'));
  assert.ok(singleHtml.includes('class="sparkline-crosshair"'));
  assert.ok(singleHtml.includes('class="sparkline-dot-highlight"'));
  assert.ok(singleHtml.includes('class="sparkline-touch-overlay"'));
  assert.ok(singleHtml.includes('class="sparkline-tooltip"'));
  assert.ok(singleHtml.includes('Current:'));
  assert.ok(singleHtml.includes('4.80'));
  assert.ok(singleHtml.includes('2.10'));

  const dualHtml = renderDualSparkline(points, points, false);
  assert.ok(dualHtml.includes('class="sparkline-wrapper"'));
  assert.ok(dualHtml.includes('#0284c7'), 'Dual sparkline must use estuarine deep blue #0284c7');
  assert.ok(!dualHtml.includes('#fb923c'), 'Dual sparkline must never use warning orange');
  assert.ok(dualHtml.includes('Inland:'));
  assert.ok(dualHtml.includes('Sea:'));
});

test('Sparkline: renderInspectorSparkline includes dynamic crest guide and accessibility attributes', () => {
  const readings = [
    { value: 7.20, dateTime: '2026-10-29T10:00:00Z' },
    { value: 7.30, dateTime: '2026-10-29T11:00:00Z' },
    { value: 7.40, dateTime: '2026-10-29T12:00:00Z' }
  ];

  // Near-crest (7.40m vs 7.45m crest): should display amber crest line
  const nearHtml = renderInspectorSparkline(readings, '#4ade80', 7.45);
  assert.ok(nearHtml.includes('class="sparkline-wrapper"'));
  assert.ok(nearHtml.includes('role="region"'));
  assert.ok(nearHtml.includes('tabindex="0"'));
  assert.ok(nearHtml.includes('#f59e0b'), 'Near crest must render warning amber guide');
  assert.ok(nearHtml.includes('⚠️ Crest 7.45m'));
});

test('DOM Utils: formatTimeSpan formats duration seconds into Xh Ym strings', () => {
  assert.equal(formatTimeSpan(0), '0h 0m');
  assert.equal(formatTimeSpan(-45), '0h 0m');
  assert.equal(formatTimeSpan(3661), '1h 1m');
  assert.equal(formatTimeSpan(7500), '2h 5m');
});

test('DOM Utils: formatFreshnessPill and applyFreshnessPill enforce triple-encoded freshness states', () => {
  const nowMs = Date.UTC(2026, 10, 15, 12, 0, 0);

  const justNow = formatFreshnessPill(new Date(nowMs - 20 * 1000), nowMs);
  assert.equal(justNow.state, 'FRESH');
  assert.equal(justNow.modifierClass, 'freshness-fresh');
  assert.ok(justNow.text.includes('📡 Telemetry: Just now'));

  const freshMins = formatFreshnessPill(new Date(nowMs - 45 * 60000), nowMs);
  assert.equal(freshMins.state, 'FRESH');
  assert.equal(freshMins.text, '📡 Telemetry: 45m ago');

  const lagging = formatFreshnessPill(new Date(nowMs - 180 * 60000), nowMs);
  assert.equal(lagging.state, 'WARNING');
  assert.equal(lagging.modifierClass, 'freshness-warning');
  assert.ok(lagging.text.includes('⚠️ Telemetry: 3.0h ago (Lagging)'));

  const stale = formatFreshnessPill(new Date(nowMs - 420 * 60000), nowMs);
  assert.equal(stale.state, 'STALE');
  assert.equal(stale.modifierClass, 'freshness-stale');
  assert.ok(stale.text.includes('⏱️ Telemetry: 7.0h ago (Stale)'));

  const offline = formatFreshnessPill(null, nowMs);
  assert.equal(offline.state, 'STALE');
  assert.equal(offline.modifierClass, 'freshness-stale');
  assert.equal(offline.text, '⏱️ Telemetry: Offline / Unknown');

  const stubEl = { textContent: '', innerText: '', className: '' };
  applyFreshnessPill(stubEl, new Date(nowMs - 15 * 60000), nowMs);
  assert.equal(stubEl.textContent, '📡 Telemetry: 15m ago');
  assert.equal(stubEl.innerText, '📡 Telemetry: 15m ago');
  assert.equal(stubEl.className, 'telemetry-freshness-pill freshness-fresh');
});

test('Hyetograph: normalizeRainfallSeries enforces monotonic cumulative totals and sanitizes inputs', () => {
  const series = normalizeRainfallSeries([
    { timestamp: '2026-11-19T10:00:00Z', rainfall_mm: 0.2, cumulative_mm: 0.2 },
    { timestamp: '2026-11-19T10:15:00Z', rainfall_mm: 1.4, cumulative_mm: 1.6 },
    { timestamp: '2026-11-19T10:30:00Z', rainfall_mm: -0.5 }, // ignored negative
    { timestamp: '2026-11-19T10:45:00Z', rainfall_mm: 7.0 } // missing cumulative -> computed monotonically
  ]);
  assert.equal(series.count, 3);
  assert.deepEqual(series.bars, [0.2, 1.4, 7.0]);
  assert.deepEqual(series.cumulative, [0.2, 1.6, 8.6]);
  assert.equal(series.totalCumulativeMm, 8.6);
  assert.equal(series.maxBarMm, 7.0);
  assert.deepEqual(normalizeRainfallSeries([]).count, 0);
  assert.deepEqual(normalizeRainfallSeries(null).count, 0);
});

test('Hyetograph: renderHyetographSparkline renders upward discrete bars, cumulative mass curve, and orthogonal palette', () => {
  const html = renderHyetographSparkline([
    { timestamp: '2026-11-19T10:00:00Z', rainfall_mm: 0.2, cumulative_mm: 0.2 },
    { timestamp: '2026-11-19T10:15:00Z', rainfall_mm: 0.8, cumulative_mm: 1.0 },
    { timestamp: '2026-11-19T10:30:00Z', rainfall_mm: 1.6, cumulative_mm: 2.6 },
    { timestamp: '2026-11-19T10:45:00Z', rainfall_mm: 3.2, cumulative_mm: 5.8 }
  ], { title: 'Test Uplands Hyetograph' });

  assert.ok(html.includes('hyetograph-wrapper'));
  assert.ok(html.includes('class="hyetograph-svg"'));
  assert.ok(html.includes('tabindex="0"'));
  assert.ok(html.includes('role="region"'));
  assert.ok(html.includes('class="hyetograph-bar"'));
  assert.ok(html.includes('class="hyetograph-cumulative-line"'));
  assert.ok(html.includes(PRECIPITATION_PALETTE.LIGHT.hex), 'Light rain must use #818cf8');
  assert.ok(html.includes(PRECIPITATION_PALETTE.MODERATE.hex), 'Steady rain must use #a5b4fc');
  assert.ok(html.includes(PRECIPITATION_PALETTE.HEAVY.hex), 'Heavy rain must use #c084fc');
  assert.ok(html.includes(PRECIPITATION_PALETTE.TORRENTIAL.hex), 'Intense rain must use #f0abfc');
  assert.ok(html.includes(PRECIPITATION_PALETTE.CUMULATIVE_LINE.hex), 'Cumulative mass curve must use #e0e7ff');

  // Strict UI-COL-01/02 orthogonal separation: never estuarine blue or flood red/amber
  assert.ok(!html.includes('#0284c7'), 'Hyetograph must never use estuarine deep blue #0284c7');
  assert.ok(!html.includes('#ef4444'), 'Hyetograph must never use emergency red #ef4444');
  assert.ok(!html.includes('#f59e0b'), 'Hyetograph must never use warning amber #f59e0b');

  // Dry series collapses cleanly to single reassuring Dry 0.0mm guide
  const dryHtml = renderHyetographSparkline([
    { timestamp: '2026-11-19T10:00:00Z', rainfall_mm: 0, cumulative_mm: 0 },
    { timestamp: '2026-11-19T10:15:00Z', rainfall_mm: 0, cumulative_mm: 0 }
  ]);
  assert.ok(dryHtml.includes('Dry 0.0mm'));
  assert.ok(!dryHtml.includes('hyetograph-cumulative-line'));

  // Empty series renders clean empty box without NaN
  const emptyHtml = renderHyetographSparkline([]);
  assert.ok(emptyHtml.includes('hyetograph-empty-state'));
  assert.ok(!emptyHtml.includes('NaN'));
});

test('Hyetograph: renderHyetographSparkline escapes HTML attribute breakout payloads in data-timestamps', () => {
  const maliciousTs = `' onload='alert(1)' " autofocus="onfocus=alert(2)" ><svg onload=alert(3)>`;
  const html = renderHyetographSparkline([
    { timestamp: maliciousTs, rainfall_mm: 0.4, cumulative_mm: 0.4 }
  ], { title: 'XSS Check' });

  // Double-quoted escaped attributes must contain no raw attribute breakout
  assert.match(html, /data-points="\[0\.4\]"/);
  assert.match(html, /data-cumulative-points="\[0\.4\]"/);
  assert.match(html, /data-timestamps="\[&quot;&#39; onload=&#39;alert\(1\)&#39;/);
  assert.ok(!html.includes("data-timestamps='"), 'Must not use single-quoted raw JSON attributes');
  assert.ok(!html.includes('<svg onload=alert(3)>'), 'Must not inject raw <svg> elements');
  assert.ok(!/data-timestamps="[^"]*"\s+onload=/i.test(html), 'Must not break out into an event handler attribute');
});

test('Hyetograph: renderHyetographSparkline supports adaptive 7d (3h) and 30d (day) buckets with intensity scaling', () => {
  const html7d = renderHyetographSparkline([
    { timestamp: '2026-11-15T00:00:00Z', rainfall_mm: 9.0, cumulative_mm: 9.0 }, // 3.0 mm/h -> Steady (#a5b4fc)
    { timestamp: '2026-11-15T03:00:00Z', rainfall_mm: 18.0, cumulative_mm: 27.0 } // 6.0 mm/h -> Heavy (#c084fc)
  ], { title: '7D Hyetograph', bucketMinutes: 180, bucketLabel: '3h', periodLabel: '7d' });

  assert.ok(html7d.includes('mm/3h'), '7d hyetograph must label peak in mm/3h');
  assert.ok(html7d.includes('data-bucket-minutes="180"'));
  assert.ok(html7d.includes('data-bucket-label="3h"'));
  assert.ok(html7d.includes(PRECIPITATION_PALETTE.MODERATE.hex));
  assert.ok(html7d.includes(PRECIPITATION_PALETTE.HEAVY.hex));

  const html30d = renderHyetographSparkline([
    { timestamp: '2026-11-01T00:00:00Z', rainfall_mm: 24.0, cumulative_mm: 24.0 } // 1.0 mm/h -> Light (#818cf8)
  ], { title: '30D Hyetograph', bucketMinutes: 1440, bucketLabel: 'day', periodLabel: '30d' });

  assert.ok(html30d.includes('mm/day'), '30d hyetograph must label peak in mm/day');
  assert.ok(html30d.includes('data-bucket-minutes="1440"'));
  assert.ok(html30d.includes('data-bucket-label="day"'));
  assert.ok(html30d.includes(PRECIPITATION_PALETTE.LIGHT.hex));
});

test('Sparkline (AMEND-H4): preserves null intervals as discontinuous SVG gaps without zero-fill or bridging', () => {
  const gappedSeries = [
    { value: 5.10, time: '2026-11-10T10:00:00Z' },
    { value: 5.20, time: '2026-11-10T10:15:00Z' },
    { value: null, time: '2026-11-10T10:30:00Z' },
    { value: null, time: '2026-11-10T10:45:00Z' },
    { value: 5.40, time: '2026-11-10T11:00:00Z' },
    { value: 5.50, time: '2026-11-10T11:15:00Z' }
  ];

  const norm = normalizePoints(gappedSeries);
  assert.equal(norm.count, 6);
  assert.deepEqual(norm.values, [5.10, 5.20, null, null, 5.40, 5.50]);

  const bounds = computeSparklineBounds(norm.values, { minSpan: 0.50 });
  assert.equal(bounds.rawMin, 5.10, 'null must never coerce to 0 in Math.min');
  assert.equal(bounds.rawMax, 5.50);

  const dims = getSparklineDimensions();
  const projected = projectCoordinates(norm.values, bounds, dims);
  assert.equal(projected[2].y, null);
  assert.equal(projected[3].y, null);

  const pathD = buildSvgPath(projected);
  const moveCmds = pathD.match(/\bM\s/g) || [];
  assert.equal(moveCmds.length, 2, 'null gap must split SVG path into 2 separate M subpaths');

  // Single sparkline uses discontinuous <path> instead of bridging <polyline>
  const singleHtml = renderSingleSparkline(gappedSeries, '#4ade80', { rangeLabel: '90d' });
  assert.ok(singleHtml.includes('<path '), 'Gapped single sparkline must render <path> with M subpaths');
  assert.ok(!singleHtml.includes('<polyline '), 'Gapped single sparkline must not bridge across nulls with <polyline>');
  assert.ok(singleHtml.includes('Min: <strong>5.10m</strong>'));

  // Dual sparkline preserves null gaps and skips null in tide-lock checks
  assert.deepEqual(computeTideLockIntervals([5.0, null, 5.0], [4.0, 4.0, null]), [{ start: 0, end: 0 }]);
  const dualHtml = renderDualSparkline(gappedSeries, gappedSeries, false, { currentRange: 'custom' });
  assert.ok(dualHtml.includes('<path '), 'Gapped dual sparkline must render <path> with discontinuous subpaths');

  // Inspector sparkline renders full >96 point windows and splits path across null gaps
  const longReadings = Array.from({ length: 140 }, (_, i) => ({
    dateTime: new Date(Date.UTC(2026, 10, 1, 0, i * 15)).toISOString(),
    value: (i >= 50 && i <= 54) ? null : Number((6.0 + (i % 10) * 0.05).toFixed(2))
  })).reverse();
  const inspHtml = renderInspectorSparkline(longReadings, '#38bdf8', null, false, { rangeLabel: '90d' });
  const inspPathMatch = inspHtml.match(/<path d="([^"]+)"/);
  assert.ok(inspPathMatch, 'Inspector sparkline must render <path>');
  assert.equal((inspPathMatch[1].match(/\bM\s/g) || []).length, 2, 'Inspector sparkline must split <path> across null outage');
  const parsedDataPts = JSON.parse(inspHtml.match(/data-points='([^']+)'/)[1]);
  assert.equal(parsedDataPts.length, 140, 'Inspector sparkline must not truncate >96 points for multi-day windows');

  // Micro sparkline handles null gaps safely
  const microHtml = renderMicroSparkline(gappedSeries, '#38bdf8');
  assert.ok(microHtml.includes('<path ') && !microHtml.includes('NaN'));
});
