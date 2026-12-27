/**
 * Shared Wave-Transit Formatters (Issue #119 / [RULE-SSOT-01])
 *
 * Single source for the Issue #94 observational upstream wave-lag copy helpers used by
 * both the dashboard strip (`src/js/app.js`) and the topology inspector card
 * (`src/js/modules/topology_inspector_renderers.js`). Pure, DOM-free, isomorphic.
 *
 * Observational timing only — never a flood forecast, never a discharge estimate.
 */

import { escapeHTML, escapeAttr } from '../hydro_engine.js';

/**
 * Formats a UK-local `HH:MM–HH:MM` clock window from two ISO timestamps.
 *
 * @param {string|null|undefined} startIso
 * @param {string|null|undefined} endIso
 * @returns {string|null}
 */
export function formatWaveClockUK(startIso, endIso) {
  if (!startIso || !endIso) return null;
  try {
    const fmt = new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'Europe/London'
    });
    const s = new Date(startIso);
    const e = new Date(endIso);
    if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) return null;
    return `${fmt.format(s)}–${fmt.format(e)}`;
  } catch {
    return null;
  }
}

/** Alias kept for the dashboard strip's historical name. */
export const formatWaveWindowUK = formatWaveClockUK;

/**
 * P65 baseflow chip text + tooltip from a regime ground label.
 *
 * @param {string|null|undefined} groundLabel
 * @returns {{ text: string, tooltip: string }}
 */
export function formatWaveBaseflowLabel(groundLabel) {
  const raw = String(groundLabel || '').trim();
  if (/high/i.test(raw)) return { text: 'Baseflow: High', tooltip: 'Upstream river level at or above seasonal 65th-percentile (P65) baseline' };
  if (/low/i.test(raw)) return { text: 'Baseflow: Low', tooltip: 'Upstream river level below seasonal 65th-percentile (P65) baseline' };
  return { text: 'Baseflow: Unknown', tooltip: 'Upstream river baseflow relative to seasonal P65 baseline unavailable' };
}

/**
 * Short `Upstream → Downstream` reach label for a wave-lag spine.
 *
 * @param {object|null|undefined} spine
 * @returns {string}
 */
export function formatWaveReachLabel(spine) {
  if (!spine) return '';
  const up = (spine.upstream_name || spine.upstream_id || '').split(/[(/]/)[0].trim();
  const down = (spine.downstream_name || spine.downstream_id || '').split(/[(/]/)[0].trim();
  if (up && down) return `${up} → ${down}`;
  return spine.pair_id || '';
}

/**
 * Plain-English typical-arrival sentence for an in-transit spine (no trailing full stop).
 *
 * @param {object|null|undefined} spine
 * @returns {string|null}
 */
export function formatWaveEtaText(spine) {
  if (!spine) return null;
  const windowClock = formatWaveClockUK(spine.arrival_window_start_at, spine.arrival_window_end_at);
  const etaLow = Number.isFinite(spine.eta_hours_low) ? spine.eta_hours_low : null;
  const etaHigh = Number.isFinite(spine.eta_hours_high) ? spine.eta_hours_high : null;
  if (etaLow !== null && etaHigh !== null) {
    if (etaLow <= 0 && etaHigh <= 0) {
      return windowClock
        ? `Typical arrival window recently passed (${windowClock} UK)`
        : 'Typical arrival window recently passed';
    }
    if (etaLow <= 0) {
      return `Arriving now — up to ~${etaHigh.toFixed(1)}h left${windowClock ? ` (${windowClock} UK)` : ''}`;
    }
    return `Typical arrival window: ~${etaLow.toFixed(1)}–${etaHigh.toFixed(1)}h${windowClock ? ` (${windowClock} UK)` : ''}`;
  }
  if (windowClock) return `Typical arrival window: ${windowClock} UK`;
  return null;
}

/**
 * Badge chips shared by the dashboard strip and the inspector card.
 *
 * @param {Array<{ tone: string, text: string }>} badges
 * @returns {string}
 */
export function renderWaveBadgesHtml(badges) {
  return (Array.isArray(badges) ? badges : []).map(b =>
    `<span class="wave-transit-badge wave-transit-badge--${escapeAttr(b.tone)}">${escapeHTML(b.text)}</span>`
  ).join('');
}
