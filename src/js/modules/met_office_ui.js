/**
 * Shared Met Office Weather Warnings, 48h Forecast & Rainfall Badge UI Module (Issue #83, #118)
 *
 * Pure browser-safe ES module consumed by both `src/js/app.js` and `src/js/rainfall.js`.
 * Strictly segregated from statutory EA Flood Warnings (`#ea-warning-summary-banner`),
 * never mutates `#counter-pill`, and enforces [RULE-HUM-01], [RULE-PROV-01], [RULE-CALC-01],
 * and [UI-COPY-01] (plain British English; zero "Blue-Sky Flood Guard", zero raw zone IDs).
 */

import {
  RAINGAUGE_REGISTRY,
  classifyRainfallIntensity
} from '../hydro_engine.js';
import { escapeHTML, escapeAttr } from './dom_utils.js';

export const FORECAST_ZONE_DISPLAY_ORDER = Object.freeze([
  'tone_upland',
  'parrett_upland',
  'isle_upland',
  'moors_lowland'
]);

export const FORECAST_ZONE_META = Object.freeze({
  tone_upland: Object.freeze({ label: 'Tone & Blackdowns', short: 'Tone headwaters' }),
  parrett_upland: Object.freeze({ label: 'Parrett & Yeo (Dorset Hills)', short: 'Parrett & Yeo headwaters' }),
  isle_upland: Object.freeze({ label: 'River Isle Headwaters', short: 'Isle headwaters' }),
  moors_lowland: Object.freeze({ label: 'Moors & Sowy/KSD', short: 'lowland moors' })
});

const UK_DAY_TIME_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
});

const UK_SHORT_DT_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  weekday: 'short',
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
});

const UK_HHMM_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
});

function safeRainfallNumber(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : 0.0;
}

function formatUkDayTime(isoStr) {
  if (!isoStr) return 'TBC';
  const ms = Date.parse(isoStr);
  if (!Number.isFinite(ms)) return 'TBC';
  return UK_DAY_TIME_FMT.format(new Date(ms)).replace(/,/g, '');
}

function formatUkShortDateTime(isoStr) {
  if (!isoStr) return 'TBC';
  const ms = Date.parse(isoStr);
  if (!Number.isFinite(ms)) return 'TBC';
  return UK_SHORT_DT_FMT.format(new Date(ms)).replace(/,/g, '');
}

function formatUkHourMinute(isoStr) {
  if (!isoStr) return '';
  const ms = Date.parse(isoStr);
  if (!Number.isFinite(ms)) return '';
  return UK_HHMM_FMT.format(new Date(ms));
}

function formatHazardIcon(hazards) {
  const arr = Array.isArray(hazards) ? hazards : [];
  const lower = arr.map((h) => String(h).toLowerCase());
  if (lower.some((h) => h.includes('thunder') || h.includes('lightning'))) return '⚡';
  if (lower.some((h) => h.includes('snow') || h.includes('ice'))) return '❄️';
  if (lower.some((h) => h.includes('rain')) && lower.some((h) => h.includes('wind'))) return '🌧️';
  if (lower.some((h) => h.includes('wind'))) return '💨';
  return '🌧️';
}

function formatLevelLabel(level) {
  const up = String(level || 'YELLOW').toUpperCase();
  if (up === 'RED') return 'Red';
  if (up === 'AMBER') return 'Amber';
  return 'Yellow';
}

function formatHazardPhrase(warning) {
  const hazards = Array.isArray(warning?.hazards) ? warning.hazards.filter(Boolean) : [];
  if (hazards.length > 0) return hazards.join(' & ');
  if (warning?.raw_weather_type) return String(warning.raw_weather_type);
  return 'Weather';
}

/**
 * Deduplicated rainfall badge metadata computation shared by Overview (`app.js`)
 * and Catchment Rainfall (`rainfall.js`) views (deferred from Issue #118).
 *
 * @param {object|null|undefined} rainfallData
 * @param {object|null|undefined} [fallbackSummary=null]
 */
export function getRainfallBadgeMeta(rainfallData, fallbackSummary = null) {
  const summary = (rainfallData && rainfallData.rainfall_summary) || fallbackSummary || {};
  const catchments = (rainfallData && rainfallData.catchments) || {};
  const stations = Array.isArray(rainfallData?.stations) ? rainfallData.stations : [];

  let totalStations = 0;
  let activeStations = 0;
  let hasStationCounts = false;

  const zoneValues = Object.values(catchments);
  if (stations.length > 0) {
    hasStationCounts = true;
    totalStations = stations.length;
    activeStations = stations.filter((s) => s && !s.is_stale && (s.valid_reading_count ?? 1) > 0).length;
  } else if (zoneValues.length > 0) {
    hasStationCounts = true;
    for (const z of zoneValues) {
      if (!z || typeof z !== 'object') continue;
      totalStations += Number(z.station_count) || 0;
      activeStations += Number(z.active_station_count) || 0;
    }
  } else {
    totalStations = Object.keys(RAINGAUGE_REGISTRY).length;
    activeStations = 0;
  }

  const staleStations = Math.max(0, totalStations - activeStations);
  let basin1h = safeRainfallNumber(summary.basin_1h_mean_mm);
  let basin6h = Math.max(basin1h, safeRainfallNumber(summary.basin_6h_mean_mm));
  let basin24h = Math.max(basin6h, safeRainfallNumber(summary.basin_24h_mean_mm));
  let basin48h = Math.max(basin24h, safeRainfallNumber(summary.basin_48h_mean_mm));
  let headerSuffixOverride = null;

  // Avoid contradicting 0.0mm (Somerset Basin_4z empty) with N/21 live when only Brue/Sheppey or Axe/Cheddar gauges report
  if (stations.length > 0 && activeStations > 0) {
    const activeObjs = stations.filter((s) => s && !s.is_stale && (s.valid_reading_count ?? 1) > 0);
    const somersetZones = new Set(['tone_upland', 'parrett_upland', 'isle_upland', 'moors_lowland']);
    const somersetActiveCount = activeObjs.filter((s) => somersetZones.has(s.catchment)).length;
    if (somersetActiveCount === 0 && Object.keys(catchments).length > 1) {
      const denom = activeObjs.length;
      basin1h = Number((activeObjs.reduce((acc, s) => acc + safeRainfallNumber(s.last_1h_mm), 0) / denom).toFixed(2));
      basin6h = Number(Math.max(basin1h, activeObjs.reduce((acc, s) => acc + safeRainfallNumber(s.last_6h_mm), 0) / denom).toFixed(2));
      basin24h = Number(Math.max(basin6h, activeObjs.reduce((acc, s) => acc + safeRainfallNumber(s.last_24h_mm), 0) / denom).toFixed(2));
      basin48h = Number(Math.max(basin24h, activeObjs.reduce((acc, s) => acc + safeRainfallNumber(s.last_48h_mm), 0) / denom).toFixed(2));
      const tierActive = classifyRainfallIntensity(basin1h);
      const activeZones = new Set(activeObjs.map(s => s.catchment).filter(Boolean));
      const scopeDesc = (activeZones.size === 1 && activeZones.has('brue_sheppey'))
        ? 'Brue & Sheppey only'
        : ((activeZones.size === 1 && activeZones.has('axe_cheddar'))
          ? 'Axe & Cheddar only'
          : 'Brue & Axe only');
      headerSuffixOverride = `${tierActive.label} (${scopeDesc}; Somerset gauges offline)`;
    }
  }

  const hasSummaryData = Boolean(
    summary &&
    typeof summary === 'object' &&
    (
      (typeof summary.upland_peak_station === 'string' && summary.upland_peak_station.trim().length > 0) ||
      (typeof summary.upland_peak_station_id === 'string' && summary.upland_peak_station_id.trim().length > 0) ||
      basin1h > 0 ||
      basin6h > 0 ||
      basin24h > 0 ||
      basin48h > 0 ||
      (typeof summary.rate_category === 'string' && ['LIGHT', 'MODERATE', 'HEAVY', 'TORRENTIAL'].includes(summary.rate_category.toUpperCase()))
    )
  );

  const isAllStale = hasStationCounts ? activeStations === 0 : !hasSummaryData;
  const isSummaryOnly = !hasStationCounts && hasSummaryData;

  if (isAllStale) {
    return {
      isAllStale: true,
      isSummaryOnly: false,
      totalStations,
      activeStations: 0,
      staleStations,
      basin1h,
      basin6h,
      basin24h,
      basin48h,
      badgeClass: 'badge-precip-stale',
      pillClass: 'precip-stale',
      icon: '🕒',
      label: 'AWAITING TBR',
      headerSuffix: 'Awaiting Live TBR'
    };
  }

  const tier = classifyRainfallIntensity(basin1h);
  const icon = tier.code === 'TORRENTIAL'
    ? '⛈️'
    : (tier.code === 'HEAVY' || tier.code === 'MODERATE' ? '🌦️' : '🌧️');

  return {
    isAllStale: false,
    isSummaryOnly,
    totalStations,
    activeStations: isSummaryOnly ? null : activeStations,
    staleStations: isSummaryOnly ? null : staleStations,
    basin1h,
    basin6h,
    basin24h,
    basin48h,
    badgeClass: tier.badge_class,
    pillClass: `precip-${tier.code.toLowerCase()}`,
    icon,
    label: tier.code,
    headerSuffix: headerSuffixOverride || tier.label
  };
}

/**
 * Formats a spatial `{ min, mean, max }` rainfall accumulation triplet as whole millimetres.
 * Never renders `"0–0 mm"`; returns `"< 1 mm"` when rounded max is `< 1`.
 *
 * @param {{ min?: number|null, mean?: number|null, max?: number|null }|null|undefined} triplet
 * @returns {string}
 */
export function formatWholeMmRange(triplet) {
  if (!triplet || typeof triplet !== 'object') return '—';
  const minVal = typeof triplet.min === 'number' && Number.isFinite(triplet.min) ? triplet.min : null;
  const maxVal = typeof triplet.max === 'number' && Number.isFinite(triplet.max) ? triplet.max : null;
  const meanVal = typeof triplet.mean === 'number' && Number.isFinite(triplet.mean) ? triplet.mean : null;

  if (minVal === null && maxVal === null && meanVal === null) return '—';
  const lo = Math.max(0, minVal ?? meanVal ?? maxVal ?? 0);
  const hi = Math.max(lo, maxVal ?? meanVal ?? lo);

  if (hi < 1) return '< 1 mm';
  const loR = Math.round(lo);
  const hiR = Math.round(hi);
  if (loR === hiR) return `${hiR} mm`;
  return `${loR}–${hiR} mm`;
}

/**
 * Returns `true` when forecast 24h basin mean is dry (`< 2 mm`) while active EA warnings,
 * elevated/pumping moors, or upstream wave-lag precursors indicate downstream flood pressure.
 *
 * @param {object|null|undefined} forecastData
 * @param {object} [context={}]
 * @returns {boolean}
 */
export function evaluateDryForecastActiveAlert(forecastData, context = {}) {
  if (!forecastData || forecastData.status === 'unavailable' || forecastData.stale) return false;
  const mean24 = forecastData?.basin?.next_24h_mm?.mean;
  if (typeof mean24 !== 'number' || !Number.isFinite(mean24) || mean24 >= 2.0) return false;

  const hasEaWarning = Boolean(
    (Number(context.eaActiveCount) || 0) > 0 ||
    (Array.isArray(context.eaWarnings) && context.eaWarnings.some((w) => !w.status || String(w.status).toUpperCase() === 'ACTIVE'))
  );
  if (hasEaWarning) return true;

  if (Array.isArray(context.activeEvents) && context.activeEvents.length > 0) {
    const elevated = context.activeEvents.some((ev) =>
      ['OVERTOPPING', 'NEAR_CREST', 'IMPASSABLE', 'ENCROACHING', 'MOBILE_ORDERED', 'MOBILE_ACTIVE', 'CRITICAL', 'DUTY_PUMPING', 'ALERT'].includes(
        String(ev?.to_state || ev?.current_state || '').toUpperCase()
      )
    );
    if (elevated) return true;
  }

  if (context.hasUpstreamPrecursor) return true;
  return false;
}

/**
 * Formats the calm Overview `#rainfall-summary-banner` 48h forecast cue.
 * Zero internal jargon (never "Blue-Sky Flood Guard").
 *
 * @param {object|null|undefined} forecastData
 * @param {object} [context={}]
 * @returns {{ text: string, cls: string, isDryActiveAlert: boolean }}
 */
export function formatOverviewForecastCue(forecastData, context = {}) {
  if (!forecastData || forecastData.status === 'unavailable' || !forecastData.basin) {
    return { text: 'Forecast unavailable', cls: 'is-unavailable', isDryActiveAlert: false };
  }
  if (forecastData.stale) {
    return { text: 'Forecast delayed', cls: 'is-stale', isDryActiveAlert: false };
  }
  if (evaluateDryForecastActiveAlert(forecastData, context)) {
    return { text: 'Dry ahead — upland water still moving down', cls: 'is-dry-alert', isDryActiveAlert: true };
  }
  if (forecastData.partial_48h || forecastData.partial) {
    const range24 = formatWholeMmRange(forecastData.basin.next_24h_mm);
    return { text: `Next 24h: ${range24} (48h delayed)`, cls: 'is-partial', isDryActiveAlert: false };
  }
  const range48 = formatWholeMmRange(forecastData.basin.next_48h_mm);
  return { text: `Next 48h: ${range48}`, cls: 'is-live', isDryActiveAlert: false };
}

/**
 * Formats a concise plain-English run-to-run revision note for a zone summary.
 *
 * @param {object|null|undefined} revision
 * @returns {string}
 */
export function formatRevisionNote(revision) {
  if (!revision || !revision.trend || revision.trend === 'unavailable') return '';
  const hhmm = formatUkHourMinute(revision.prior_model_run_time);
  const delta = typeof revision.delta_mm === 'number' && Number.isFinite(revision.delta_mm)
    ? Math.round(revision.delta_mm)
    : null;
  if (revision.trend === 'revised_up') {
    const dStr = delta !== null && delta > 0 ? ` (+${delta} mm)` : '';
    return `Revised up${hhmm ? ` since ${hhmm}` : ''}${dStr}`;
  }
  if (revision.trend === 'revised_down') {
    const dStr = delta !== null && delta < 0 ? ` (${delta} mm)` : '';
    return `Revised down${hhmm ? ` since ${hhmm}` : ''}${dStr}`;
  }
  return 'Steady across recent updates';
}

/**
 * Formats plain-English Somerset coverage for a Met Office weather warning.
 * Never exposes raw zone IDs (`tone_upland`, etc.).
 *
 * @param {object} warning
 * @returns {string}
 */
export function formatZoneCoverageSummary(warning) {
  const zones = Array.isArray(warning?.affected_zones) ? warning.affected_zones : [];
  const cov = (warning?.zone_coverage && typeof warning.zone_coverage === 'object')
    ? warning.zone_coverage
    : {};

  if (zones.length >= 4) {
    const details = FORECAST_ZONE_DISPLAY_ORDER
      .filter((zid) => cov[zid] && typeof cov[zid].coverage_pct === 'number' && cov[zid].coverage_pct > 0)
      .map((zid) => `${FORECAST_ZONE_META[zid].label.split(' (')[0]} ${Math.round(cov[zid].coverage_pct)}%`);
    return details.length > 0
      ? `Covers all Somerset catchments (${details.join(' · ')})`
      : 'Covers all Somerset catchments';
  }

  if (zones.length === 0) return 'Affects Somerset area';
  const parts = zones.map((zid) => {
    const meta = FORECAST_ZONE_META[zid];
    const label = meta ? meta.label.split(' (')[0] : 'Somerset';
    const pct = cov[zid] && typeof cov[zid].coverage_pct === 'number'
      ? Math.round(cov[zid].coverage_pct)
      : null;
    if (pct !== null && pct < 25 && meta) {
      return `Clips ${meta.short} (${pct}%)`;
    }
    return pct !== null ? `${label} (${pct}%)` : label;
  });
  return parts.join(' · ');
}

/**
 * Classifies whether a current warning renders as an Amber/Red strip or a calm Yellow / >= 24h pill.
 *
 * @param {object} warning
 * @returns {'strip'|'pill'}
 */
export function classifyMetOfficeWarningDisplay(warning) {
  if (!warning) return 'pill';
  const level = String(warning.warning_level || '').toUpperCase();
  const isAmberOrRed = level === 'AMBER' || level === 'RED';
  const isActiveOrImminent = warning.temporal_status === 'ACTIVE_NOW' ||
    (typeof warning.starts_in_hours === 'number' && warning.starts_in_hours < 24);
  return (isAmberOrRed && isActiveOrImminent) ? 'strip' : 'pill';
}

/**
 * Formats the calm Dunball coastal weather advisory note (defensive hook for #110).
 * Returns empty string unless `tidalIntelligence.dunball_tide_lock.coastal_weather_context.surge_weather_risk === true`.
 *
 * @param {object|null|undefined} tidalIntelligence
 * @returns {string}
 */
export function formatDunballWeatherNote(tidalIntelligence) {
  const ctx = tidalIntelligence?.dunball_tide_lock?.coastal_weather_context
    || tidalIntelligence?.coastal_weather_context
    || null;
  if (!ctx || ctx.surge_weather_risk !== true) return '';

  const windMs = typeof ctx.peak_onshore_wind_ms === 'number' && Number.isFinite(ctx.peak_onshore_wind_ms)
    ? ctx.peak_onshore_wind_ms
    : null;
  const windMph = windMs !== null ? Math.round(windMs * 2.23694) : null;
  const mslp = typeof ctx.min_mslp_hpa === 'number' && Number.isFinite(ctx.min_mslp_hpa)
    ? Math.round(ctx.min_mslp_hpa)
    : null;
  const dirLabel = typeof ctx.wind_dir_label === 'string' && ctx.wind_dir_label.trim()
    ? ` ${ctx.wind_dir_label.trim()}`
    : '';

  if (windMph !== null && mslp !== null) {
    return `Weather note: Onshore wind (${windMph} mph${dirLabel}) and low pressure (${mslp} hPa) forecast near high water — tide times above are astronomical only.`;
  }
  if (mslp !== null) {
    return `Weather note: Onshore wind and low pressure (${mslp} hPa) forecast near high water — tide times above are astronomical only.`;
  }
  return 'Weather note: Onshore wind and low pressure forecast near high water — tide times above are astronomical only.';
}

function getCurrentWarnings(warningsPayload) {
  const list = Array.isArray(warningsPayload?.warnings) ? warningsPayload.warnings : [];
  return list.filter((w) =>
    w &&
    w.warning_status === 'ACTIVE' &&
    (w.temporal_status === 'ACTIVE_NOW' || w.temporal_status === 'UPCOMING')
  );
}

function formatWarningTimingLine(w) {
  if (w.temporal_status === 'ACTIVE_NOW') {
    return `Active Now · Until ${formatUkDayTime(w.valid_to)}`;
  }
  const startTxt = formatUkDayTime(w.valid_from);
  const inHrs = typeof w.starts_in_hours === 'number' && Number.isFinite(w.starts_in_hours)
    ? ` (in ${Math.max(1, Math.round(w.starts_in_hours))}h)`
    : '';
  return `Upcoming · Starts ${startTxt}${inHrs}`;
}

/**
 * Renders the Option 2 Met Office Weather Warnings tile (for `.header-summary-row` on `index.html`
 * and standalone slot on `rainfall.html`). Returns empty string when zero intersecting warnings exist.
 *
 * @param {object|null|undefined} warningsPayload
 * @param {object} [options={}]
 * @returns {string}
 */
export function renderMetOfficeWarningsBannerHtml(warningsPayload, options = {}) {
  const current = getCurrentWarnings(warningsPayload);
  if (current.length === 0) return '';

  const top = current[0];
  const display = classifyMetOfficeWarningDisplay(top);
  const level = String(top.warning_level || 'YELLOW').toUpperCase();
  const levelLabel = formatLevelLabel(level);
  const icon = formatHazardIcon(top.hazards);
  const hazardPhrase = formatHazardPhrase(top);
  const timingLine = formatWarningTimingLine(top);
  const extraCount = current.length > 1 ? ` (+${current.length - 1} more)` : '';
  const dialogId = options.dialogId || 'met-office-warnings-dialog';

  if (display === 'pill') {
    return `
      <button type="button" class="met-office-banner met-office-pill is-yellow" id="met-office-warning-banner-btn" aria-haspopup="dialog" aria-controls="${escapeAttr(dialogId)}">
        <span class="met-office-banner-body">
          <span class="met-office-banner-title">${escapeHTML(icon)} <strong>Met Office ${escapeHTML(levelLabel)}:</strong> ${escapeHTML(hazardPhrase)}${escapeHTML(extraCount)}</span>
          <span class="met-office-banner-meta">${escapeHTML(timingLine)}</span>
        </span>
        <span class="met-office-banner-action">View details ›</span>
        <span class="met-office-banner-chevron" aria-hidden="true">›</span>
      </button>
    `;
  }

  const sevClass = level === 'RED' ? 'is-red' : 'is-amber';
  return `
    <button type="button" class="met-office-banner met-office-strip ${sevClass}" id="met-office-warning-banner-btn" aria-haspopup="dialog" aria-controls="${escapeAttr(dialogId)}">
      <span class="met-office-banner-body">
        <span class="met-office-banner-title">${escapeHTML(icon)} <strong>Met Office ${escapeHTML(levelLabel)}:</strong> ${escapeHTML(hazardPhrase)}${escapeHTML(extraCount)}</span>
        <span class="met-office-banner-meta">${escapeHTML(timingLine)}</span>
      </span>
      <span class="met-office-banner-action">View Weather Warning ›</span>
      <span class="met-office-banner-chevron" aria-hidden="true">›</span>
    </button>
  `;
}

/**
 * Renders the body of `<dialog id="met-office-warnings-dialog">`.
 *
 * @param {object|null|undefined} warningsPayload
 * @returns {string}
 */
export function renderMetOfficeWarningsDialogBodyHtml(warningsPayload) {
  const current = getCurrentWarnings(warningsPayload);
  if (current.length === 0) {
    return `
      <div class="mo-dialog-empty">
        <p>No active or upcoming Met Office weather warnings currently intersect Somerset catchments.</p>
      </div>
    `;
  }

  const cards = current.map((w) => {
    const level = String(w.warning_level || 'YELLOW').toUpperCase();
    const sevClass = level === 'RED' ? 'is-red' : (level === 'AMBER' ? 'is-amber' : 'is-yellow');
    const levelLabel = formatLevelLabel(level);
    const hazardPhrase = formatHazardPhrase(w);
    const icon = formatHazardIcon(w.hazards);
    const isNow = w.temporal_status === 'ACTIVE_NOW';
    const timingChip = isNow ? 'Active Now' : `Upcoming · Starts ${formatUkDayTime(w.valid_from)}`;
    const validityRange = `${formatUkShortDateTime(w.valid_from)} – ${formatUkShortDateTime(w.valid_to)}`;
    const coverageTxt = formatZoneCoverageSummary(w);
    const impactTxt = w.impact ? String(w.impact) : 'Not stated';
    const likelihoodTxt = w.likelihood ? String(w.likelihood) : 'Not stated';
    const summaryTxt = w.summary ? String(w.summary) : (w.headline || '');
    const safeUrl = (typeof w.public_url === 'string' && /^https:\/\/(?:weather|www)\.metoffice\.gov\.uk\//i.test(w.public_url))
      ? w.public_url
      : 'https://weather.metoffice.gov.uk/warnings-and-advice/uk-warnings';

    return `
      <article class="mo-warning-card ${sevClass}">
        <div class="mo-warning-card-top">
          <span class="mo-warning-level-pill ${sevClass}">${escapeHTML(icon)} ${escapeHTML(levelLabel.toUpperCase())} · ${escapeHTML(hazardPhrase.toUpperCase())}</span>
          <span class="mo-warning-temporal-pill ${isNow ? 'is-active-now' : 'is-upcoming'}">${escapeHTML(timingChip)}</span>
          <span class="mo-warning-valid">Valid: ${escapeHTML(validityRange)}</span>
        </div>
        <p class="mo-warning-coverage"><strong>Area covered:</strong> ${escapeHTML(coverageTxt)}</p>
        <p class="mo-warning-matrix"><strong>Impact:</strong> ${escapeHTML(impactTxt)} · <strong>Likelihood:</strong> ${escapeHTML(likelihoodTxt)} <span class="mo-warning-matrix-src">| Official Met Office severity matrix</span></p>
        ${summaryTxt ? `<p class="mo-warning-summary">What to expect: ${escapeHTML(summaryTxt)}</p>` : ''}
        <a href="${escapeAttr(safeUrl)}" target="_blank" rel="noopener noreferrer" class="mo-warning-ext-link">Read official warning on Met Office ↗</a>
      </article>
    `;
  }).join('');

  return cards;
}

/**
 * Mounts `#met-office-warnings-slot` and wires `<dialog id="met-office-warnings-dialog">`.
 * Safely toggles `.has-met-office-warning` on `.header-summary-row` when mounted inside it.
 *
 * @param {HTMLElement|null} slotEl
 * @param {HTMLDialogElement|null} dialogEl
 * @param {object|null|undefined} warningsPayload
 * @param {object} [options={}]
 */
export function mountMetOfficeWarnings(slotEl, dialogEl, warningsPayload, options = {}) {
  if (!slotEl) return;
  const html = renderMetOfficeWarningsBannerHtml(warningsPayload, { dialogId: dialogEl?.id || 'met-office-warnings-dialog' });
  const parentRow = typeof slotEl.closest === 'function' ? slotEl.closest('.header-summary-row') : null;

  if (!html) {
    slotEl.innerHTML = '';
    slotEl.hidden = true;
    if (parentRow) parentRow.classList.remove('has-met-office-warning');
    if (dialogEl) {
      const bodyEl = dialogEl.querySelector('#met-office-warnings-modal-body');
      if (bodyEl) {
        bodyEl.innerHTML = renderMetOfficeWarningsDialogBodyHtml(warningsPayload);
      }
    }
    return;
  }

  slotEl.innerHTML = html;
  slotEl.hidden = false;
  if (parentRow) parentRow.classList.add('has-met-office-warning');

  if (dialogEl) {
    const bodyEl = dialogEl.querySelector('#met-office-warnings-modal-body');
    if (bodyEl) {
      bodyEl.innerHTML = renderMetOfficeWarningsDialogBodyHtml(warningsPayload);
    }

    if (!dialogEl.dataset.moBound) {
      dialogEl.dataset.moBound = 'true';
      const closeDialog = () => {
        dialogEl.classList.remove('open');
        if (typeof dialogEl.close === 'function' && dialogEl.open) dialogEl.close();
        else dialogEl.removeAttribute('open');
      };
      const closeBtn = dialogEl.querySelector('#met-office-warnings-close');
      if (closeBtn) {
        closeBtn.addEventListener('click', closeDialog);
      }
      dialogEl.addEventListener('click', (evt) => {
        if (evt.target === dialogEl) closeDialog();
      });
      dialogEl.addEventListener('cancel', () => {
        dialogEl.classList.remove('open');
      });
      dialogEl.addEventListener('close', () => {
        dialogEl.classList.remove('open');
      });
    }

    const triggerBtn = slotEl.querySelector('#met-office-warning-banner-btn');
    if (triggerBtn) {
      triggerBtn.addEventListener('click', () => {
        const refreshedBody = dialogEl.querySelector('#met-office-warnings-modal-body');
        if (refreshedBody) {
          refreshedBody.innerHTML = renderMetOfficeWarningsDialogBodyHtml(options.getLatestWarnings?.() || warningsPayload);
        }
        if (typeof dialogEl.showModal === 'function' && !dialogEl.open) dialogEl.showModal();
        else dialogEl.setAttribute('open', 'open');
        dialogEl.classList.add('open');
      });
    }
  }
}

function computeZoneAntecedentTotals(rainfallData, zoneId) {
  const days = Array.isArray(rainfallData?.gauge_history_30d?.[zoneId])
    ? rainfallData.gauge_history_30d[zoneId]
    : [];
  if (days.length === 0) return { past7d: null, past30d: null };

  const sumValid = (arr) => {
    let sum = 0;
    let count = 0;
    for (const d of arr) {
      const val = d?.mean_mm ?? d?.total_mm ?? d?.value;
      if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
        sum += val;
        count++;
      }
    }
    return count > 0 ? Math.round(sum) : null;
  };

  return {
    past7d: sumValid(days.slice(-7)),
    past30d: sumValid(days)
  };
}

/**
 * Renders the 4-zone 48h Catchment Rainfall Forecast panel for `rainfall.html`.
 * Strictly plain English, whole-mm ranges, no internal jargon, and DataHub attribution.
 *
 * @param {object|null|undefined} forecastData
 * @param {object|null|undefined} rainfallData
 * @param {object} [options={}]
 * @returns {string}
 */
export function renderForecastPanelHtml(forecastData, rainfallData = null, options = {}) {
  const activeZone = options.activeZone || 'all';
  const isDryActiveAlert = evaluateDryForecastActiveAlert(forecastData, options);

  if (!forecastData || forecastData.status === 'unavailable' || !forecastData.zones) {
    return `
      <section class="forecast-panel-section" id="forecast-panel-section" aria-label="48-Hour Catchment Rainfall Forecast">
        <div class="forecast-panel-header">
          <div>
            <h2 class="forecast-panel-title">48-Hour Catchment Rainfall Forecast</h2>
            <p class="forecast-panel-subtitle">16 Met Office forecast points across Somerset headwaters and lowland moors (weather guidance only — not river level predictions).</p>
          </div>
          <span class="forecast-attribution-chip">Powered by Met Office data</span>
        </div>
        <div class="forecast-status-notice is-offline" role="status">
          48h forecast unavailable — live EA gauges and 1 km radar remain active.
        </div>
      </section>
    `;
  }

  const runTimeTxt = forecastData.model_run_time
    ? `Model run ${formatUkShortDateTime(forecastData.model_run_time)}`
    : '';
  const visibleZones = activeZone !== 'all' && FORECAST_ZONE_DISPLAY_ORDER.includes(activeZone)
    ? [activeZone]
    : FORECAST_ZONE_DISPLAY_ORDER;

  const partialBanner = (forecastData.partial || forecastData.partial_48h)
    ? `<div class="forecast-status-notice is-partial" role="status">Next 24h shown — 48h update delayed. Latest model run covers ${Math.round(forecastData.basin?.covered_hours_48h ?? 0)} of 48 hours; 24–48h outlook hidden until next sync.</div>`
    : '';

  const staleBanner = forecastData.stale
    ? `<div class="forecast-status-notice is-partial" role="status">Forecast update delayed — showing the latest available model run (${escapeHTML(runTimeTxt || 'older run')}).</div>`
    : '';

  const dryActiveAlertBanner = isDryActiveAlert
    ? `<div class="forecast-status-notice is-dry-alert" role="status">Dry weather ahead — existing upland water is still moving downstream.</div>`
    : '';

  const cardsHtml = visibleZones.map((zoneId) => {
    const z = forecastData.zones[zoneId];
    if (!z) return '';
    const meta = FORECAST_ZONE_META[zoneId] || { label: zoneId };
    const ptsCount = Number(z.point_count) || 0;
    const range48 = (forecastData.partial || forecastData.partial_48h)
      ? `Next 24h: ${formatWholeMmRange(z.next_24h_mm)}`
      : `Next 48h: ${formatWholeMmRange(z.next_48h_mm)}`;
    const h0_6 = formatWholeMmRange(z.h0_6_mm);
    const h6_24 = formatWholeMmRange(z.h6_24_mm);
    const h24_48 = (forecastData.partial || forecastData.partial_48h) ? null : formatWholeMmRange(z.h24_48_mm);
    const peakRate = typeof z.peak_rate_mm_hr === 'number' && Number.isFinite(z.peak_rate_mm_hr)
      ? `${z.peak_rate_mm_hr.toFixed(1)} mm/h`
      : '—';
    const peakProb = typeof z.max_precip_prob_pct === 'number' && Number.isFinite(z.max_precip_prob_pct)
      ? `${Math.round(z.max_precip_prob_pct)}%`
      : '—';
    const revNote = formatRevisionNote(z.revision);
    const revClass = z.revision?.trend === 'revised_up'
      ? 'is-rev-up'
      : (z.revision?.trend === 'revised_down' ? 'is-rev-down' : 'is-rev-steady');
    const hasFreezeRisk = Boolean(
      (Array.isArray(z.freezing_risk_points) && z.freezing_risk_points.length > 0) ||
      (typeof z.max_snow_mm === 'number' && z.max_snow_mm > 0) ||
      (typeof z.min_temp_c === 'number' && z.min_temp_c <= (forecastData.freezing_risk_temp_c ?? 1.0))
    );
    const ant = computeZoneAntecedentTotals(rainfallData, zoneId);
    const antParts = [];
    if (ant.past7d !== null) antParts.push(`Past 7d: ${ant.past7d} mm`);
    if (ant.past30d !== null) antParts.push(`Past 30d: ${ant.past30d} mm`);
    const antLine = antParts.length > 0 ? `${antParts.join(' · ')} (EA gauges)` : 'Past 7d / 30d: collecting EA history';

    const horizonsHtml = h24_48
      ? `Next 6h: <strong>${escapeHTML(h0_6)}</strong> · 6–24h: <strong>${escapeHTML(h6_24)}</strong> · 24–48h (outlook): <strong>${escapeHTML(h24_48)}</strong>`
      : `Next 6h: <strong>${escapeHTML(h0_6)}</strong> · 6–24h: <strong>${escapeHTML(h6_24)}</strong>`;

    return `
      <article class="forecast-zone-card" data-forecast-zone="${escapeAttr(zoneId)}">
        <div class="forecast-zone-top">
          <h3 class="forecast-zone-name">${escapeHTML(meta.label)}</h3>
          <span class="forecast-zone-pts">${ptsCount} ${ptsCount === 1 ? 'point' : 'points'}</span>
        </div>
        <div class="forecast-zone-hero-row">
          <strong class="forecast-zone-hero">${escapeHTML(range48)}</strong>
          ${revNote ? `<span class="forecast-rev-note ${revClass}">${escapeHTML(revNote)}</span>` : ''}
        </div>
        <div class="forecast-horizons-strip">${horizonsHtml}</div>
        <div class="forecast-zone-stats">
          <span>Peak rate: <strong>${escapeHTML(peakRate)}</strong></span>
          <span>Peak rain chance: <strong>${escapeHTML(peakProb)}</strong></span>
        </div>
        ${hasFreezeRisk ? '<div class="forecast-freeze-badge">❄️ Cold/snow on hilltops (≤ 1°C) — gauges may lag until thaw</div>' : ''}
        <p class="forecast-zone-antecedent">${escapeHTML(antLine)}</p>
      </article>
    `;
  }).join('');

  return `
    <section class="forecast-panel-section" id="forecast-panel-section" aria-label="48-Hour Catchment Rainfall Forecast">
      <div class="forecast-panel-header">
        <div>
          <h2 class="forecast-panel-title">48-Hour Catchment Rainfall Forecast (16 Met Office Spot Points)</h2>
          <p class="forecast-panel-subtitle">Whole-millimetre spatial ranges across each catchment alongside observed 7d / 30d EA antecedent rainfall (weather guidance only — not river stage predictions).</p>
        </div>
        <span class="forecast-attribution-chip">${escapeHTML(runTimeTxt ? `${runTimeTxt} · ` : '')}Powered by Met Office data</span>
      </div>
      ${dryActiveAlertBanner}
      ${partialBanner}
      ${staleBanner}
      <div class="forecast-zones-grid">${cardsHtml}</div>
      <details class="forecast-caveats-details">
        <summary class="forecast-caveats-summary">About this forecast &amp; limits (weather guidance only — local downpours and hilltop rain can vary between forecast points)</summary>
        <div class="forecast-caveats-body">
          <p>These rainfall totals come from Met Office weather forecast models, not measured river levels or official flood warnings. Higher hills (Brendons, Blackdowns, Quantocks, and Dorset Hills) can squeeze out extra rain compared with the forecast average, and heavy local downpours can fall between our 16 forecast points. Cold weather or lying snow on hilltop gauges (≤ 1°C) can delay tipping-bucket readings until thaw.</p>
          <p><strong>Attribution:</strong> Powered by Met Office data (Met Office Weather DataHub Terms — segregated from Environment Agency OGL v3.0 gauges and Met Office CC BY-SA 4.0 radar).</p>
        </div>
      </details>
    </section>
  `;
}
