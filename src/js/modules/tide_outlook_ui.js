/**
 * Shared UI Renderers for Dunball Tidal Closure Outlook & Global TideWatchStrip
 *
 * Consumes the server-computed `tidal_intelligence` payload (deep-equal across
 * /api/status and /api/topology) and renders plain-English, non-alarmist UI
 * components matching the signed-off Penpot baseline.
 *
 * Invariants:
 * - [RULE-HUM-01] / [RULE-PROV-01] / [RULE-SUB-01]: Advisory estimates only; never
 *   recomputes thresholds or extrapolates beyond expires_at.
 * - [RULE-CALC-01]: Stage (mAOD), clearance (m), and duration (min / h) only.
 * - [UI-DAT-01]: Spatial monotonicity on E9094 Ebb-Floor SVG y-axis labels.
 * - [UI-ACC-01]: 44x44px hit targets and escaped dynamic HTML/attributes.
 */

import { escapeHTML, escapeAttr } from './dom_utils.js';
import { renderJargonTerm } from '../jargon_popover.js';
import { formatDunballWeatherNote } from './met_office_ui.js';

const CLOCK_FMT = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'Europe/London'
});

/**
 * Formats an ISO timestamp as UK local HH:MM (e.g. "21:10"), or "--:--" if invalid.
 * @param {string|null|undefined} isoStr
 * @returns {string}
 */
export function formatClockHHMM(isoStr) {
  if (!isoStr || typeof isoStr !== 'string') return '--:--';
  const ms = Date.parse(isoStr);
  if (!Number.isFinite(ms)) return '--:--';
  return CLOCK_FMT.format(new Date(ms));
}

function fmtSignedMetres(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '--';
  const prefix = val >= 0 ? '+' : '-';
  return `${prefix}${Math.abs(val).toFixed(2)}`;
}

/**
 * Sanitizes an href string so only relative URLs or http(s) URLs are emitted.
 * Rejects protocol-relative URLs (`//...`), control characters, and dangerous
 * schemes (`javascript:`, `data:`, `vbscript:`, etc.).
 *
 * @param {string|null|undefined} rawHref
 * @param {string} [fallback='topology.html?station=52163']
 * @returns {string}
 */
function sanitizeSafeHref(rawHref, fallback = 'topology.html?station=52163') {
  if (typeof rawHref !== 'string') return fallback;
  const trimmed = rawHref.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return fallback;
  if (trimmed.startsWith('//') || trimmed.startsWith('\\\\')) return fallback;
  const beforeDelim = trimmed.split(/[/?#]/)[0];
  if (beforeDelim.includes(':')) {
    return /^https?:\/\//i.test(trimmed) ? trimmed : fallback;
  }
  return trimmed;
}

function getCompoundWatchMeta(compoundSetup, budget) {
  const conditions = Array.isArray(compoundSetup?.conditions) ? compoundSetup.conditions : [];
  const antCond = conditions.find((c) => c && c.id === 'high_antecedent_storage') || null;
  const exitCond = conditions.find((c) => c && c.id === 'restricted_tidal_exit') || null;

  const antMet = antCond?.met === true;
  const exitMet = exitCond?.met === true;
  const activeMetCount = (antMet ? 1 : 0) + (exitMet ? 1 : 0);
  const watchActive = Boolean(
    compoundSetup?.watch_active !== undefined && compoundSetup?.watch_active !== null
      ? compoundSetup.watch_active
      : (antMet && exitMet)
  );

  const elevCount = (typeof antCond?.observed_value === 'number' && Number.isFinite(antCond.observed_value))
    ? antCond.observed_value
    : null;
  const totalStations = Array.isArray(antCond?.evidence) && antCond.evidence.length > 0
    ? antCond.evidence.length
    : 3;

  const total48h = (typeof exitCond?.observed_value === 'number' && Number.isFinite(exitCond.observed_value))
    ? exitCond.observed_value
    : (typeof budget?.total_lock_48h === 'number' && Number.isFinite(budget.total_lock_48h) ? budget.total_lock_48h : null);

  return {
    antMet,
    exitMet,
    activeMetCount,
    watchActive,
    elevCount,
    totalStations,
    total48h
  };
}

/**
 * Renders the Global TideWatchStrip banner (#tide-watch-strip inner markup).
 * Returns '' when none of T1 (2-factor compound watch), T2 (elevated coastal nowcast),
 * or T3 (backup coastal gauge failover) is active.
 *
 * @param {object|null|undefined} tidalIntelligence
 * @param {object} [options={}]
 * @param {string} [options.targetHref='topology.html?station=52163']
 * @param {boolean} [options.useButton=false]
 * @returns {string}
 */
export function renderTideWatchStrip(tidalIntelligence, options = {}) {
  if (!tidalIntelligence || typeof tidalIntelligence !== 'object') return '';

  const nowcast = tidalIntelligence.coastal_nowcast || null;
  const lock = tidalIntelligence.dunball_tide_lock || null;
  const watchMeta = getCompoundWatchMeta(lock?.compound_overtopping_setup, lock?.budget);

  const isT1 = watchMeta.watchActive;
  const isT2 = nowcast?.phase === 'PEAK_DETECTED' && nowcast?.elevated === true;
  const isT3 = nowcast?.reference?.mode === 'FAILOVER';

  if (!isT1 && !isT2 && !isT3) return '';

  const targetHref = sanitizeSafeHref(options.targetHref);
  const useButton = Boolean(options.useButton);
  const dunballTarget = Array.isArray(nowcast?.targets)
    ? nowcast.targets.find((t) => t && t.station_id === '52163')
    : null;

  const isAmber = isT1 || isT2;
  const variantClass = isAmber ? 'tide-watch-strip-amber' : 'tide-watch-strip-failover';

  let headline = '';
  let subline = '';

  if (isT2 && dunballTarget && typeof dunballTarget.est_peak_mAOD === 'number' && Number.isFinite(dunballTarget.est_peak_mAOD)) {
    const peakHHMM = formatClockHHMM(dunballTarget.est_peak_at);
    const estStr = dunballTarget.est_peak_mAOD.toFixed(2);
    const hwVal = (typeof dunballTarget.band_half_width_m === 'number' && Number.isFinite(dunballTarget.band_half_width_m))
      ? dunballTarget.band_half_width_m
      : 0.19;
    const hwStr = hwVal.toFixed(2);
    headline = isT1
      ? `⚠ WATER ALREADY HIGH · HIGH SEA PEAK EXPECTED ABOUT ${peakHHMM}`
      : `▲ HIGH SEA PEAK EXPECTED ABOUT ${peakHHMM}`;
    subline = `≈ ${estStr} m AOD ± ${hwStr} m at Dunball, from the Ilfracombe gauge (E72439). This is an estimate, not an official flood warning.`;
  } else if (isT1) {
    headline = '⚠ WATER ALREADY HIGH & LONG TIDAL CLOSURES AHEAD';
  } else {
    headline = '↪ USING BACKUP COAST GAUGE';
    subline = "Hinkley Point (52106) isn't updating. Dunball estimates now use Ilfracombe (E72439).";
  }

  const backupChipHtml = (isT3 && isAmber)
    ? `<span class="tide-watch-backup-chip">↪ BACKUP GAUGE: Ilfracombe (E72439)</span>`
    : '';
  const weatherNote = formatDunballWeatherNote(tidalIntelligence);
  const weatherNoteHtml = weatherNote
    ? `<div class="tide-weather-advisory-note" role="note">${escapeHTML(weatherNote)}</div>`
    : '';

  const ctaHtml = useButton
    ? `<button type="button" class="tide-watch-cta" data-action="inspect-dunball">Dunball details →</button>`
    : `<a href="${escapeAttr(targetHref)}" class="tide-watch-cta">Dunball details →</a>`;

  return `
    <div class="tide-watch-strip ${variantClass}" role="status" aria-live="polite">
      <div class="tide-watch-strip-content">
        <div class="tide-watch-strip-headline">${escapeHTML(headline)}</div>
        ${subline ? `<div class="tide-watch-strip-subline">${escapeHTML(subline)}</div>` : ''}
        ${backupChipHtml}
        ${weatherNoteHtml}
      </div>
      ${ctaHtml}
    </div>
  `;
}

/**
 * Renders and wires #tide-watch-strip into a DOM mount element.
 * Safe no-op in non-DOM environments.
 *
 * @param {HTMLElement|null} mountEl
 * @param {object|null|undefined} tidalIntelligence
 * @param {object} [options={}]
 * @param {string} [options.targetHref='topology.html?station=52163']
 * @param {Function} [options.onInspectDunball]
 */
export function mountTideWatchStrip(mountEl, tidalIntelligence, options = {}) {
  if (!mountEl) return;
  const useButton = typeof options.onInspectDunball === 'function';
  const html = renderTideWatchStrip(tidalIntelligence, {
    targetHref: options.targetHref || 'topology.html?station=52163',
    useButton
  });

  if (!html) {
    mountEl.innerHTML = '';
    mountEl.classList.add('hidden');
    return;
  }

  mountEl.classList.remove('hidden');
  mountEl.innerHTML = html;

  if (useButton) {
    const btn = mountEl.querySelector('[data-action="inspect-dunball"]');
    if (btn) {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        options.onInspectDunball();
      });
    }
  }
}

/**
 * Extracts up to 4 most recent valid E9094 ebb-floor points (oldest -> newest)
 * from `ksd_tidal_ratchet.cycles`.
 */
function getValidE9094RatchetPoints(ratchet) {
  const cycles = Array.isArray(ratchet?.cycles) ? ratchet.cycles : [];
  const valid = [];
  for (const cy of cycles) {
    if (!cy || !Array.isArray(cy.stations)) continue;
    const st = cy.stations.find((s) => s && s.station_id === 'E9094');
    if (st && st.quality === 'OK' && typeof st.ebb_floor_mAOD === 'number' && Number.isFinite(st.ebb_floor_mAOD)) {
      valid.push({
        cycleIndex: cy.cycle_index,
        ebbFloor: st.ebb_floor_mAOD,
        dhEbb: (typeof st.dh_ebb_m === 'number' && Number.isFinite(st.dh_ebb_m)) ? st.dh_ebb_m : null
      });
    }
  }
  return valid.slice(-4);
}

/**
 * Renders the 4-tide Ebb-Floor SVG sparkline for E9094.
 * Omitted (returns '') when fewer than 2 valid points exist.
 *
 * @param {object|null|undefined} ratchet
 * @returns {string}
 */
export function renderRatchetSparkline(ratchet) {
  const pts = getValidE9094RatchetPoints(ratchet);
  if (pts.length < 2) return '';

  const consensus = ratchet?.consensus_trend || 'INSUFFICIENT_DATA';
  let strokeColor = '#94a3b8';
  if (consensus === 'DRAINING') strokeColor = '#34d399';
  else if (consensus === 'RATCHETING_UP') strokeColor = '#fbbf24';

  const vals = pts.map((p) => p.ebbFloor);
  const rawMin = Math.min(...vals);
  const rawMax = Math.max(...vals);
  const span = rawMax - rawMin;
  const pad = Math.max(0.06, span * 0.25);
  let yMin = Number((rawMin - pad).toFixed(2));
  let yMax = Number((rawMax + pad).toFixed(2));
  if (yMax.toFixed(2) === yMin.toFixed(2)) {
    yMin = Number((rawMin - 0.10).toFixed(2));
    yMax = Number((rawMax + 0.10).toFixed(2));
  }
  const effectiveRange = (yMax - yMin) || 0.20;

  const w = 291;
  const h = 64;
  const marginTop = 14;
  const marginBottom = 10;
  const marginLeft = 68;
  const marginRight = 18;
  const drawW = w - marginLeft - marginRight;
  const drawH = h - marginTop - marginBottom;

  const denom = Math.max(1, pts.length - 1);
  const coords = pts.map((p, idx) => {
    const x = marginLeft + (idx / denom) * drawW;
    const norm = (p.ebbFloor - yMin) / effectiveRange;
    const y = h - marginBottom - norm * drawH;
    return { x, y, value: p.ebbFloor, isLatest: idx === pts.length - 1 };
  });

  const polylinePoints = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');

  const dotsAndLabels = coords.map((c) => {
    const labelY = Math.max(10, c.y - 6);
    const circle = c.isLatest
      ? `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="4" fill="${strokeColor}" stroke="#f8fafc" stroke-width="1.5" />`
      : `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="3" fill="${strokeColor}" />`;
    const weight = c.isLatest ? '700' : '500';
    return `${circle}<text x="${c.x.toFixed(1)}" y="${labelY.toFixed(1)}" text-anchor="middle" fill="#f8fafc" font-size="8.5" font-weight="${weight}" font-family="monospace">${c.value.toFixed(2)}</text>`;
  }).join('');

  return `
    <div class="tide-ratchet-chart">
      <svg class="tide-ratchet-svg"
           viewBox="0 0 ${w} ${h}"
           role="img"
           aria-label="Dunball inland drain (E9094) lowest levels across recent tides: ${escapeAttr(vals.map((v) => v.toFixed(2) + ' mAOD').join(', '))}">
        <line x1="${marginLeft}" y1="${marginTop}" x2="${w - 6}" y2="${marginTop}" stroke="rgba(51, 65, 85, 0.9)" stroke-dasharray="2 2" stroke-width="1" />
        <line x1="${marginLeft}" y1="${h - marginBottom}" x2="${w - 6}" y2="${h - marginBottom}" stroke="rgba(51, 65, 85, 0.45)" stroke-dasharray="2 2" stroke-width="1" />
        <text x="6" y="${marginTop + 3}" fill="#e2e8f0" font-size="8.5" font-family="monospace">${yMax.toFixed(2)} mAOD</text>
        <text x="6" y="${h - marginBottom + 3}" fill="#e2e8f0" font-size="8.5" font-family="monospace">${yMin.toFixed(2)} mAOD</text>
        <polyline fill="none" stroke="${strokeColor}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" points="${polylinePoints}" />
        ${dotsAndLabels}
      </svg>
    </div>
  `;
}

function buildRatchetCopy(ratchet, validPoints) {
  if (!ratchet) {
    return 'Collected 0 of 3 tides needed to compare drain emptying.';
  }
  const consensus = ratchet.consensus_trend || 'INSUFFICIENT_DATA';
  const summaryArr = Array.isArray(ratchet.summary) ? ratchet.summary : [];
  const s9094 = summaryArr.find((s) => s && s.station_id === 'E9094') || null;
  const s9531 = summaryArr.find((s) => s && s.station_id === 'E9531') || null;

  if (consensus === 'INSUFFICIENT_DATA') {
    const rawCaptured = ratchet.baseline_capture?.cycles_captured;
    const rawReq = ratchet.baseline_capture?.min_cycles_required;
    const captured = (typeof rawCaptured === 'number' && Number.isFinite(rawCaptured)) ? rawCaptured : 0;
    const req = (typeof rawReq === 'number' && Number.isFinite(rawReq)) ? rawReq : 3;
    return `Collected ${captured} of ${req} tides needed to compare drain emptying.`;
  }

  if (consensus === 'DRAINING') {
    if (validPoints.length >= 2) {
      const first = validPoints[0].ebbFloor;
      const last = validPoints[validPoints.length - 1].ebbFloor;
      const drop = first - last;
      if (drop >= 0) {
        return `Lowest drain level fell ${drop.toFixed(2)} m over the last ${validPoints.length} tides (${first.toFixed(2)} → ${last.toFixed(2)} mAOD).`;
      }
    }
    return ratchet.consensus_reason || 'Lowest drain level is falling across recent tides.';
  }

  if (consensus === 'RATCHETING_UP') {
    const tol = typeof ratchet.non_draining_tolerance_m === 'number' ? ratchet.non_draining_tolerance_m : 0.05;
    const risingDeltas = [];
    for (let i = validPoints.length - 1; i >= 0; i--) {
      const d = validPoints[i].dhEbb;
      if (typeof d === 'number' && Number.isFinite(d) && d > tol) {
        risingDeltas.unshift(d);
      } else {
        break;
      }
    }
    const deltas = risingDeltas.slice(-3);
    if (deltas.length >= 2) {
      const deltaStr = deltas.map((d) => fmtSignedMetres(d)).join(', ');
      return `Lowest drain level rose for ${deltas.length} tides in a row (${deltaStr} m).`;
    }
    return ratchet.consensus_reason || 'Lowest drain level rose across recent tides.';
  }

  if (consensus === 'HOLDING') {
    if (validPoints.length >= 2) {
      const prev = validPoints[validPoints.length - 2].ebbFloor;
      const last = validPoints[validPoints.length - 1].ebbFloor;
      return `Lowest drain level holding steady near ${last.toFixed(2)} mAOD (latest change ${fmtSignedMetres(last - prev)} m).`;
    }
    return ratchet.consensus_reason || 'Lowest drain level held steady over recent tides.';
  }

  // UNCLEAR
  if (typeof s9094?.latest_dh_ebb_m === 'number' && typeof s9531?.latest_dh_ebb_m === 'number') {
    return `Dunball (E9094) and Bradney (E9531) disagreed on the latest tide (${fmtSignedMetres(s9094.latest_dh_ebb_m)} m vs ${fmtSignedMetres(s9531.latest_dh_ebb_m)} m).`;
  }
  return ratchet.consensus_reason || 'Dunball (E9094) and Bradney (E9531) disagreed on the latest tide.';
}

function getConsensusChipMeta(consensus) {
  switch (consensus) {
    case 'DRAINING':
      return { text: '▼ DRAINING', cls: 'tide-chip-draining' };
    case 'RATCHETING_UP':
      return { text: '▲ NOT DRAINING', cls: 'tide-chip-not-draining' };
    case 'HOLDING':
      return { text: '▬ HOLDING', cls: 'tide-chip-neutral' };
    case 'UNCLEAR':
      return { text: '◆ UNCLEAR', cls: 'tide-chip-neutral' };
    default:
      return { text: '◆ COLLECTING BASELINE', cls: 'tide-chip-neutral' };
  }
}

function buildTrendSentenceHtml(trend) {
  const jargon = renderJargonTerm('Spring & Neap Tides', 'neap tides');
  const springJargon = renderJargonTerm('Spring & Neap Tides', 'spring tides');
  const cycleJargon = renderJargonTerm('Spring & Neap Tides', 'spring & neap tides');
  switch (trend) {
    case 'EASING_TO_NEAPS':
      return `↘ Tidal closures getting shorter (big spring tides easing to smaller ${jargon})`;
    case 'BUILDING_TO_SPRINGS':
      return `↗ Tidal closures getting longer (smaller neap tides building to big ${springJargon})`;
    case 'AT_SPRINGS':
      return `↔ Near peak spring tides (longer tidal closures; ${cycleJargon})`;
    case 'AT_NEAPS':
      return `↔ Near neap tides (shorter tidal closures; ${cycleJargon})`;
    default:
      return '';
  }
}

function renderOutlookHeaderHtml() {
  return `
    <div class="tide-outlook-header">
      <div class="tide-outlook-title-group">
        <span class="tide-outlook-title">TIDAL CLOSURE OUTLOOK</span>
        <span class="tide-outlook-est-pill">≈ ESTIMATE</span>
      </div>
      <button type="button"
              class="tide-outlook-info-btn jargon-term"
              data-term="Tidal Closure Outlook"
              aria-haspopup="dialog"
              aria-expanded="false"
              aria-label="About Tidal Closure Outlook">ⓘ</button>
    </div>
  `;
}

/**
 * Renders the Tidal Closure Outlook panel (.tide-outlook).
 * Supports Dashboard card placement (`mode: 'dashboard'`) and Topology Inspector (`mode: 'inspector'`).
 *
 * @param {object|null|undefined} tidalIntelligence
 * @param {object} [options={}]
 * @param {'dashboard'|'inspector'} [options.mode='dashboard']
 * @param {boolean} [options.isMobile=false]
 * @param {number} [options.nowMs]
 * @returns {string}
 */
export function renderTideOutlookPanel(tidalIntelligence, options = {}) {
  const mode = options.mode === 'inspector' ? 'inspector' : 'dashboard';
  const isMobile = Boolean(options.isMobile);
  const nowMs = (typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)) ? options.nowMs : Date.now();

  if (!tidalIntelligence || typeof tidalIntelligence !== 'object' || !tidalIntelligence.dunball_tide_lock) {
    return `
      <section class="tide-outlook tide-outlook-unavailable" aria-label="Tidal Closure Outlook">
        ${renderOutlookHeaderHtml()}
        <p class="tide-outlook-unavailable-msg">⚠️ Tide outlook temporarily unavailable — live Dunball stage and door state remain active.</p>
      </section>
    `;
  }

  const nowcast = tidalIntelligence.coastal_nowcast || null;
  const lock = tidalIntelligence.dunball_tide_lock;
  const ratchet = tidalIntelligence.ksd_tidal_ratchet || null;
  const isFailover = nowcast?.reference?.mode === 'FAILOVER';
  const watchMeta = getCompoundWatchMeta(lock.compound_overtopping_setup, lock.budget);

  // Row 0: Sea Peak Estimate (Coastal Nowcast)
  let row0Html = '';
  const dunballTarget = nowcast?.phase === 'PEAK_DETECTED' && Array.isArray(nowcast.targets)
    ? nowcast.targets.find((t) => t && t.station_id === '52163')
    : null;
  if (dunballTarget && typeof dunballTarget.est_peak_mAOD === 'number' && Number.isFinite(dunballTarget.est_peak_mAOD)) {
    const estStr = dunballTarget.est_peak_mAOD.toFixed(2);
    const hwVal = (typeof dunballTarget.band_half_width_m === 'number' && Number.isFinite(dunballTarget.band_half_width_m))
      ? dunballTarget.band_half_width_m
      : 0.19;
    const hwStr = hwVal.toFixed(2);
    const peakHHMM = formatClockHHMM(dunballTarget.est_peak_at);
    const obsPeak = (typeof nowcast.ilfracombe?.observed_peak_mAOD === 'number' && Number.isFinite(nowcast.ilfracombe.observed_peak_mAOD))
      ? `${nowcast.ilfracombe.observed_peak_mAOD.toFixed(2)} m AOD`
      : '--';
    const obsHHMM = formatClockHHMM(nowcast.ilfracombe?.observed_peak_at);
    const leadMin = (typeof dunballTarget.lead_min === 'number' && Number.isFinite(dunballTarget.lead_min))
      ? Math.round(dunballTarget.lead_min)
      : 52;

    const expiresMs = Date.parse(nowcast.expires_at);
    const isExpired = Number.isFinite(expiresMs) && nowMs > expiresMs;
    const ageMin = isExpired ? Math.max(1, Math.round((nowMs - expiresMs) / 60000)) : 0;
    const staleTagHtml = isExpired
      ? `<div class="tide-nowcast-stale-tag" role="status">⚠️ Peak estimate expired (${ageMin}m ago)</div>`
      : '';

    row0Html = `
      <div class="tide-row0-nowcast">
        <div class="tide-row-eyebrow tide-eyebrow-amber">SEA PEAK ESTIMATE</div>
        <div class="tide-nowcast-val-row">
          <span class="tide-peak-chip">≈ ${escapeHTML(estStr)} m AOD ± ${escapeHTML(hwStr)} m</span>
          <span class="tide-peak-around">around ${escapeHTML(peakHHMM)}</span>
        </div>
        <div class="tide-nowcast-prov">Ilfracombe (E72439) peaked at ${escapeHTML(obsPeak)} at ${escapeHTML(obsHHMM)}. The sea at Dunball usually peaks about ${escapeHTML(String(leadMin))} minutes later.</div>
        ${staleTagHtml}
      </div>
    `;
  }

  // Row 1: Next / Active Closure by Tide
  const nl = lock.next_lock;
  let row1Html = '';
  if (nl) {
    const durMinStr = (typeof nl.duration_min === 'number' && Number.isFinite(nl.duration_min))
      ? String(Math.round(nl.duration_min))
      : '--';
    const startHHMM = formatClockHHMM(nl.start_at);
    const endHHMM = formatClockHHMM(nl.end_at);
    const startUnc = (typeof nl.start_uncertainty_min === 'number' && Number.isFinite(nl.start_uncertainty_min))
      ? Math.round(nl.start_uncertainty_min)
      : 18;
    const endUnc = (typeof nl.end_uncertainty_min === 'number' && Number.isFinite(nl.end_uncertainty_min))
      ? Math.round(nl.end_uncertainty_min)
      : 24;
    const durUnc = (typeof nl.duration_uncertainty_min === 'number' && Number.isFinite(nl.duration_uncertainty_min))
      ? Math.round(nl.duration_uncertainty_min)
      : 26;

    const titleText = nl.in_progress ? 'CLOSED BY TIDE NOW' : 'NEXT CLOSURE BY TIDE';
    const startMs = Date.parse(nl.start_at || '');
    const genMs = Date.parse(lock.generated_at || '');
    const isImminentClosing = !nl.in_progress && Number.isFinite(startMs) && Number.isFinite(genMs) && startMs <= genMs;
    const timesHtml = nl.in_progress
      ? `<div class="tide-lock-times-stack">
           <div>Closed since ${escapeHTML(startHHMM)}</div>
           <div>Reopens about ${escapeHTML(endHHMM)}</div>
         </div>`
      : `<div class="tide-lock-times-inline">
           <span>${isImminentClosing ? `Closing soon (est. ${escapeHTML(startHHMM)})` : `Starts about ${escapeHTML(startHHMM)}`}</span>
           <span>Reopens about ${escapeHTML(endHHMM)}</span>
         </div>`;

    const marginNote = (nl.in_progress && endUnc >= 45)
      ? 'Reopening time varies by up to ~1 hour in winter.'
      : (nl.in_progress
        ? `Typical margin: ±${startUnc} min at closing, ±${endUnc} min at reopening.`
        : `Typical margin: ±${startUnc} min at closing, ±${endUnc} min at reopening, ±${durUnc} min duration.`);

    row1Html = `
      <div class="tide-row1-lock">
        <div class="tide-row1-head">
          <span class="tide-row-eyebrow">${escapeHTML(titleText)}</span>
          <span class="tide-duration-pill">≈ ${escapeHTML(durMinStr)} min</span>
        </div>
        ${timesHtml}
        <div class="tide-muted-note">${escapeHTML(marginNote)}</div>
        ${isFailover ? `<div class="tide-muted-note">Based on backup gauge (E72439).</div>` : ''}
      </div>
    `;
  } else {
    row1Html = `
      <div class="tide-row1-lock">
        <div class="tide-row1-head">
          <span class="tide-row-eyebrow">NEXT CLOSURE BY TIDE</span>
        </div>
        <div class="tide-muted-note">No tidal closure expected in the next 72 hours (inland drain stays higher than predicted tides).</div>
      </div>
    `;
  }

  // Row 2: Are the drains emptying between tides?
  const consensus = ratchet?.consensus_trend || 'INSUFFICIENT_DATA';
  const chipMeta = getConsensusChipMeta(consensus);
  const validPoints = getValidE9094RatchetPoints(ratchet);
  const ratchetSummaryText = buildRatchetCopy(ratchet, validPoints);
  const ratchetChartHtml = renderRatchetSparkline(ratchet);

  const row2Html = `
    <div class="tide-row2-ratchet">
      <div class="tide-row-eyebrow">ARE THE DRAINS EMPTYING BETWEEN TIDES?</div>
      <div class="tide-consensus-row">
        <span class="tide-consensus-chip ${chipMeta.cls}">${escapeHTML(chipMeta.text)}</span>
      </div>
      <div class="tide-ratchet-copy">${escapeHTML(ratchetSummaryText)}</div>
      ${ratchetChartHtml}
      <div class="tide-muted-note">Dunball (E9094), checked against Bradney (E9531).</div>
    </div>
  `;

  // Inspector-only Watch Factors sub-box
  let watchBoxHtml = '';
  if (mode === 'inspector') {
    const activeCls = watchMeta.watchActive ? 'is-active' : 'is-inactive';
    const antIcon = watchMeta.antMet ? '✓' : '○';
    const exitIcon = watchMeta.exitMet ? '✓' : '○';
    const elevStr = watchMeta.elevCount !== null ? `${watchMeta.elevCount} of ${watchMeta.totalStations}` : 'unknown';
    const h48Str = watchMeta.total48h !== null ? `${watchMeta.total48h.toFixed(1)} h` : '--';

    watchBoxHtml = `
      <div class="tide-watch-factors-box ${activeCls}">
        <div class="tide-watch-factors-title">${watchMeta.activeMetCount} OF 2 WATCH FACTORS MET${watchMeta.watchActive ? ' (ADVISORY ONLY)' : ''}</div>
        <div class="tide-watch-factor-pill">${antIcon} WATER ALREADY HIGH · ${escapeHTML(elevStr)} gauges elevated</div>
        <div class="tide-watch-factor-pill">${exitIcon} LONG TIDAL CLOSURES AHEAD · ≈ ${escapeHTML(h48Str)} in next 48 h</div>
      </div>
    `;
  }

  // Row 3: Hours closed by tide, next 72h (rolling 24h windows)
  const budget = lock.budget;
  let row3Html = '';
  if (budget && Array.isArray(budget.days) && budget.days.length > 0) {
    const h72Text = (typeof budget.total_lock_h === 'number' && Number.isFinite(budget.total_lock_h))
      ? budget.total_lock_h.toFixed(1)
      : '--';
    const ROLLING_WINDOW_PREFIXES = ['0–24h · ', '24–48h · ', '48–72h · '];
    const daysHtml = budget.days.map((d) => {
      const hVal = typeof d.total_lock_h === 'number' && Number.isFinite(d.total_lock_h) ? d.total_lock_h : 0;
      const pct = Math.max(0, Math.min(100, (hVal / 24) * 100));
      const windowPrefix = (typeof d.day_index === 'number' && ROLLING_WINDOW_PREFIXES[d.day_index])
        ? ROLLING_WINDOW_PREFIXES[d.day_index]
        : '';
      const rawLabel = d.label || d.date || '';
      const stormRangeNote = (
        budget.storm_tail?.widened &&
        typeof d.storm_range_high_h === 'number' &&
        Number.isFinite(d.storm_range_high_h) &&
        d.storm_range_high_h > hVal
      )
        ? ` <span class="tide-storm-tail-note">(up to ≈ ${d.storm_range_high_h.toFixed(1)} h)</span>`
        : '';
      return `
        <div class="tide-budget-day">
          <div class="tide-budget-day-top">
            <span class="tide-budget-day-label">${escapeHTML(windowPrefix)}${escapeHTML(rawLabel)}</span>
            <span class="tide-budget-day-val">≈ ${hVal.toFixed(1)} h${stormRangeNote}</span>
          </div>
          <div class="tide-budget-track">
            <div class="tide-budget-fill" style="width: ${pct.toFixed(1)}%;"></div>
          </div>
        </div>
      `;
    }).join('');

    const trendSentenceHtml = buildTrendSentenceHtml(budget.tide_range_trend);
    const stormTailHtml = (budget.storm_tail?.widened && budget.storm_tail?.reason)
      ? `<div class="tide-muted-note">${escapeHTML(budget.storm_tail.reason)}</div>`
      : '';

    const budgetInnerHtml = `
      <div class="tide-row3-hdr">
        <span class="tide-row-eyebrow">HOURS CLOSED BY TIDE, NEXT 72H</span>
        <span class="tide-budget-48h-pill">Total (72h): ≈ ${escapeHTML(h72Text)} h closed</span>
      </div>
      <div class="tide-budget-days">${daysHtml}</div>
      ${trendSentenceHtml ? `<div class="tide-budget-trend">${trendSentenceHtml}</div>` : ''}
      ${stormTailHtml}
      ${isFailover ? `<div class="tide-muted-note">Based on backup gauge (E72439).</div>` : ''}
    `;

    if (mode === 'dashboard' && isMobile && !watchMeta.watchActive) {
      row3Html = `
        <details class="tide-budget-disclosure">
          <summary class="tide-budget-toggle">
            <span>Next 72h tide-closure hours (≈ ${escapeHTML(h72Text)} h total)</span>
            <span class="tide-budget-caret" aria-hidden="true">▸</span>
          </summary>
          <div class="tide-budget-disclosure-body">
            ${budgetInnerHtml}
          </div>
        </details>
      `;
    } else {
      row3Html = `<div class="tide-row3-budget">${budgetInnerHtml}</div>`;
    }
  } else {
    row3Html = `
      <div class="tide-row3-budget">
        <div class="tide-row-eyebrow">HOURS CLOSED BY TIDE, NEXT 72H</div>
        <div class="tide-muted-note">72-hour astronomical closure budget temporarily unavailable.</div>
      </div>
    `;
  }

  // Row 4: Reference & Attribution
  const refBlockHtml = isFailover
    ? `<span class="tide-watch-backup-chip">↪ BACKUP GAUGE: Ilfracombe (E72439)</span>
       <div class="tide-ref-line">Hinkley Point (52106) has stopped updating. Estimates now use the next gauge along the coast. Treat them with extra care.</div>`
    : `<div class="tide-ref-line">Sea reference: Hinkley Point gauge (52106).</div>`;

  const weatherNote = formatDunballWeatherNote(tidalIntelligence);
  const weatherNoteHtml = weatherNote
    ? `<div class="tide-weather-advisory-note" role="note">${escapeHTML(weatherNote)}</div>`
    : '';

  const row4Html = `
    <div class="tide-row4-source">
      ${weatherNoteHtml}
      ${refBlockHtml}
      <div class="tide-attribution-line">Estimated from astronomical tides alone (UK National Tide Gauge Network, EA / NTSLF / BODC, OGL v3.0). Strong onshore winds or low air pressure can keep the doors closed longer. Not an official flood warning.</div>
    </div>
  `;

  return `
    <section class="tide-outlook" aria-label="Tidal Closure Outlook">
      ${renderOutlookHeaderHtml()}
      ${row0Html}
      ${row1Html}
      <div class="tide-outlook-divider" aria-hidden="true"></div>
      ${row2Html}
      ${watchBoxHtml}
      <div class="tide-outlook-divider" aria-hidden="true"></div>
      ${row3Html}
      <div class="tide-outlook-divider" aria-hidden="true"></div>
      ${row4Html}
    </section>
  `;
}
