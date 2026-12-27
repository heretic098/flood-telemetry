/**
 * Shared Time-Window Contract & Client Preset Helpers (Issue #118)
 *
 * Unifies the ad-hoc window parsers across:
 *   - /api/history?range=
 *   - /api/rainfall?period=
 *   - /api/events?window=
 *   - /api/events/trail?hours=&at=
 *   - /api/summary.md?window=
 * plus the shared client preset button + sessionStorage persistence used by
 * app.js and topology.js.
 *
 * Isomorphic: safe in both Node.js server modules and browser ES modules.
 */

import { RAINFALL_PERIOD_CONFIG, normalizeRainfallPeriod } from './hydro_engine.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export const TIME_RANGE_STORAGE_KEY = 'somerset_time_range';
export const CUSTOM_TIME_RANGE_STORAGE_KEY = 'somerset_custom_time_range';
export const MAX_CUSTOM_HISTORY_DAYS = 90;
export const CLIENT_TIME_RANGE_PRESETS = Object.freeze(['24h', '7d', '30d', '90d']);

export const HISTORY_WINDOW_PRESETS = Object.freeze({
  '24h': Object.freeze({ preset: '24h', days: 1, windowHours: 24, resolution: '15m' }),
  '7d': Object.freeze({ preset: '7d', days: 7, windowHours: 168, resolution: '15m' }),
  '30d': Object.freeze({ preset: '30d', days: 30, windowHours: 720, resolution: '15m' }),
  '90d': Object.freeze({ preset: '90d', days: 90, windowHours: 2160, resolution: '15m' })
});

export const DEFAULT_HISTORY_ALLOWED_PRESETS = Object.freeze(['24h', '7d', '30d', '90d']);
export const EVENTS_WINDOW_PRESETS = Object.freeze(['24h', '7d', 'all']);
export const SUMMARY_WINDOW_PRESETS = Object.freeze(['24h', '7d']);

const STRICT_ISO_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const STRICT_ISO_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})$/;

/**
 * Strictly parses an ISO-8601 date (`YYYY-MM-DD`) or UTC/offset datetime string,
 * rejecting calendar overflows (e.g. `2026-02-30`), missing timezone offsets, and
 * non-ISO formats.
 *
 * @param {string|null|undefined} raw
 * @returns {{ ms: number, iso: string, dateOnly: boolean }|null}
 */
export function parseStrictIsoTimestamp(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const dateOnlyMatch = STRICT_ISO_DATE_ONLY_RE.exec(trimmed);
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);
    const ms = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
    const check = new Date(ms);
    if (
      !Number.isFinite(ms) ||
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() + 1 !== month ||
      check.getUTCDate() !== day
    ) {
      return null;
    }
    return { ms, iso: check.toISOString(), dateOnly: true };
  }

  const dtMatch = STRICT_ISO_DATETIME_RE.exec(trimmed);
  if (!dtMatch) return null;
  const year = Number(dtMatch[1]);
  const month = Number(dtMatch[2]);
  const day = Number(dtMatch[3]);
  const hour = Number(dtMatch[4]);
  const minute = Number(dtMatch[5]);
  const second = dtMatch[6] !== undefined ? Number(dtMatch[6]) : 0;

  if (hour > 23 || minute > 59 || second > 59) return null;
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() + 1 !== month ||
    calendarCheck.getUTCDate() !== day
  ) {
    return null;
  }

  const normalizedTz = dtMatch[7].length === 5 && dtMatch[7] !== 'Z'
    ? `${dtMatch[7].slice(0, 3)}:${dtMatch[7].slice(3)}`
    : dtMatch[7];
  const normalizedInput = normalizedTz !== dtMatch[7]
    ? `${trimmed.slice(0, -5)}${normalizedTz}`
    : trimmed;

  const ms = Date.parse(normalizedInput);
  if (!Number.isFinite(ms)) return null;
  return { ms, iso: new Date(ms).toISOString(), dateOnly: false };
}

/**
 * Validates and parses explicit `/api/history?from=<ISO>&to=<ISO>` custom windows
 * per Gate 3 AMEND-S2 (rejects malformed timestamps, `from >= to`, and spans > 90 days).
 *
 * @param {string|null|undefined} rawFrom
 * @param {string|null|undefined} rawTo
 * @param {object} [options]
 * @param {number} [options.maxDays=MAX_CUSTOM_HISTORY_DAYS]
 * @returns {{
 *   valid: boolean,
 *   error?: string,
 *   preset?: 'custom',
 *   isCustom?: true,
 *   days?: number,
 *   windowHours?: number,
 *   fromMs?: number,
 *   toMs?: number,
 *   fromIso?: string,
 *   toIso?: string,
 *   resolution?: string
 * }}
 */
export function parseCustomHistoryWindow(rawFrom, rawTo, options = {}) {
  const maxDays = Number.isFinite(options.maxDays) && options.maxDays > 0
    ? options.maxDays
    : MAX_CUSTOM_HISTORY_DAYS;

  if (typeof rawFrom !== 'string' || !rawFrom.trim() || typeof rawTo !== 'string' || !rawTo.trim()) {
    return { valid: false, error: 'Both `from` and `to` ISO-8601 timestamps are required for custom date ranges.' };
  }

  const parsedFrom = parseStrictIsoTimestamp(rawFrom);
  if (!parsedFrom) {
    return { valid: false, error: 'Malformed `from` timestamp; expected ISO-8601 date or UTC datetime.' };
  }

  const parsedTo = parseStrictIsoTimestamp(rawTo);
  if (!parsedTo) {
    return { valid: false, error: 'Malformed `to` timestamp; expected ISO-8601 date or UTC datetime.' };
  }

  if (parsedFrom.ms >= parsedTo.ms) {
    return { valid: false, error: '`from` timestamp must be strictly earlier than `to` timestamp.' };
  }

  const spanMs = parsedTo.ms - parsedFrom.ms;
  if (spanMs > maxDays * DAY_MS) {
    return { valid: false, error: `Custom date range cannot exceed ${maxDays} days.` };
  }

  const days = Number((spanMs / DAY_MS).toFixed(4));
  const windowHours = Number((spanMs / HOUR_MS).toFixed(2));
  return {
    valid: true,
    preset: 'custom',
    isCustom: true,
    days,
    windowHours,
    fromMs: parsedFrom.ms,
    toMs: parsedTo.ms,
    fromIso: parsedFrom.iso,
    toIso: parsedTo.iso,
    resolution: '15m'
  };
}

/**
 * Parses `/api/history?range=` into a canonical `{ preset, fromIso, toIso, resolution }` contract.
 *
 * @param {string|null|undefined} rawRange
 * @param {object} [options]
 * @param {number} [options.nowMs=Date.now()]
 * @param {string} [options.defaultPreset='30d']
 * @param {readonly string[]} [options.allowedPresets=DEFAULT_HISTORY_ALLOWED_PRESETS]
 * @returns {{ preset: string, days: number, windowHours: number, fromMs: number, fromIso: string, toIso: string, resolution: string }}
 */
export function parseHistoryWindow(rawRange, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const allowed = Array.isArray(options.allowedPresets) && options.allowedPresets.length > 0
    ? options.allowedPresets
    : DEFAULT_HISTORY_ALLOWED_PRESETS;
  const defaultPreset = (typeof options.defaultPreset === 'string' && Object.hasOwn(HISTORY_WINDOW_PRESETS, options.defaultPreset))
    ? options.defaultPreset
    : '30d';

  const normalized = typeof rawRange === 'string' ? rawRange.trim().toLowerCase() : '';
  const preset = (allowed.includes(normalized) && Object.hasOwn(HISTORY_WINDOW_PRESETS, normalized))
    ? normalized
    : defaultPreset;
  const spec = HISTORY_WINDOW_PRESETS[preset];
  const fromMs = nowMs - spec.days * DAY_MS;

  return {
    preset: spec.preset,
    days: spec.days,
    windowHours: spec.windowHours,
    fromMs,
    fromIso: new Date(fromMs).toISOString(),
    toIso: new Date(nowMs).toISOString(),
    resolution: spec.resolution
  };
}

/**
 * Parses `/api/events?window=` into a canonical time-window contract.
 *
 * @param {string|null|undefined} rawWindow
 * @param {object} [options]
 * @param {number} [options.nowMs=Date.now()]
 * @param {string} [options.defaultPreset='all']
 * @returns {{ preset: '24h'|'7d'|'all', windowHours: number|null, fromMs: number|null, fromIso: string|null, toIso: string, resolution: string }}
 */
export function parseEventsWindow(rawWindow, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const defaultPreset = EVENTS_WINDOW_PRESETS.includes(options.defaultPreset) ? options.defaultPreset : 'all';
  const normalized = typeof rawWindow === 'string' ? rawWindow.trim().toLowerCase() : '';
  const preset = EVENTS_WINDOW_PRESETS.includes(normalized) ? normalized : defaultPreset;

  const windowHours = preset === '24h' ? 24 : (preset === '7d' ? 168 : null);
  const fromMs = windowHours !== null ? nowMs - windowHours * HOUR_MS : null;

  return {
    preset,
    windowHours,
    fromMs,
    fromIso: fromMs !== null ? new Date(fromMs).toISOString() : null,
    toIso: new Date(nowMs).toISOString(),
    resolution: 'event'
  };
}

/**
 * Parses `/api/summary.md?window=` into a canonical time-window contract (`24h` | `7d`).
 *
 * @param {string|null|undefined} rawWindow
 * @param {object} [options]
 * @param {number} [options.nowMs=Date.now()]
 * @returns {{ preset: '24h'|'7d', windowHours: number, fromMs: number, fromIso: string, toIso: string, resolution: string }}
 */
export function parseSummaryWindow(rawWindow, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const normalized = typeof rawWindow === 'string' ? rawWindow.trim().toLowerCase() : '';
  const preset = normalized === '7d' ? '7d' : '24h';
  const windowHours = preset === '7d' ? 168 : 24;
  const fromMs = nowMs - windowHours * HOUR_MS;

  return {
    preset,
    windowHours,
    fromMs,
    fromIso: new Date(fromMs).toISOString(),
    toIso: new Date(nowMs).toISOString(),
    resolution: 'event'
  };
}

/**
 * Parses `/api/events/trail?hours=&at=` into a canonical bounded lookback window.
 *
 * @param {string|number|null|undefined} rawHours
 * @param {string|null|undefined} rawAt
 * @param {object} [options]
 * @param {number} [options.nowMs=Date.now()]
 * @param {number} [options.minHours=24]
 * @param {number} [options.maxHours=72]
 * @param {number} [options.defaultHours=72]
 * @returns {{ preset: string, hours: number, windowHours: number, referenceMs: number, fromMs: number, fromIso: string, toIso: string, resolution: string }}
 */
export function parseTrailWindow(rawHours, rawAt = null, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const minHours = Number.isFinite(options.minHours) ? options.minHours : 24;
  const maxHours = Number.isFinite(options.maxHours) ? options.maxHours : 72;
  const defaultHours = Number.isFinite(options.defaultHours) ? options.defaultHours : 72;

  const parsedHours = parseInt(rawHours, 10);
  const hours = Number.isFinite(parsedHours)
    ? Math.min(maxHours, Math.max(minHours, parsedHours))
    : defaultHours;

  const trimmedAt = rawAt ? String(rawAt).trim() : null;
  const parsedAt = trimmedAt ? Date.parse(trimmedAt) : NaN;
  const referenceMs = Number.isFinite(parsedAt) ? parsedAt : nowMs;
  const fromMs = referenceMs - hours * HOUR_MS;

  return {
    preset: `${hours}h`,
    hours,
    windowHours: hours,
    referenceMs,
    fromMs,
    fromIso: new Date(fromMs).toISOString(),
    toIso: new Date(referenceMs).toISOString(),
    resolution: '15m'
  };
}

/**
 * Parses `/api/rainfall?period=` into a canonical time-window contract using
 * `RAINFALL_PERIOD_CONFIG` from `hydro_engine.js` ([RULE-SSOT-01]).
 *
 * @param {string|null|undefined} rawPeriod
 * @param {object} [options]
 * @param {number} [options.nowMs=Date.now()]
 * @returns {{ preset: string, period: string, windowHours: number, bucketMinutes: number, fromMs: number, fromIso: string, toIso: string, resolution: string }}
 */
export function parseRainfallWindow(rawPeriod, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const period = normalizeRainfallPeriod(rawPeriod);
  const cfg = RAINFALL_PERIOD_CONFIG[period] || RAINFALL_PERIOD_CONFIG['24h'];
  const fromMs = nowMs - cfg.window_hours * HOUR_MS;

  return {
    preset: period,
    period,
    windowHours: cfg.window_hours,
    bucketMinutes: cfg.bucket_minutes,
    fromMs,
    fromIso: new Date(fromMs).toISOString(),
    toIso: new Date(nowMs).toISOString(),
    resolution: cfg.bucket_label
  };
}

/**
 * Normalizes a client range preset (`24h` | `7d` | `30d`).
 *
 * @param {string|null|undefined} value
 * @param {string} [fallback='24h']
 * @param {readonly string[]} [allowed=CLIENT_TIME_RANGE_PRESETS]
 * @returns {string}
 */
export function normalizeClientRangePreset(value, fallback = '24h', allowed = CLIENT_TIME_RANGE_PRESETS) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return allowed.includes(normalized) ? normalized : fallback;
}

function getDefaultStorage() {
  try {
    if (typeof globalThis !== 'undefined' && globalThis.sessionStorage) {
      return globalThis.sessionStorage;
    }
  } catch {
    // Storage access may throw in sandboxed iframes or privacy modes
  }
  return null;
}

/**
 * Reads the persisted time-range preset from storage safely.
 *
 * @param {Storage|null} [storage]
 * @param {string} [fallback='24h']
 * @param {readonly string[]} [allowed=CLIENT_TIME_RANGE_PRESETS]
 * @returns {string}
 */
export function readSavedTimeRange(storage = getDefaultStorage(), fallback = '24h', allowed = CLIENT_TIME_RANGE_PRESETS) {
  if (!storage || typeof storage.getItem !== 'function') return fallback;
  try {
    const saved = storage.getItem(TIME_RANGE_STORAGE_KEY);
    return normalizeClientRangePreset(saved, fallback, allowed);
  } catch {
    return fallback;
  }
}

/**
 * Persists a time-range preset to storage safely.
 *
 * @param {string} range
 * @param {Storage|null} [storage]
 * @returns {boolean}
 */
export function saveTimeRange(range, storage = getDefaultStorage()) {
  if (!storage || typeof storage.setItem !== 'function') return false;
  try {
    storage.setItem(TIME_RANGE_STORAGE_KEY, range);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads the persisted custom time-range `{ fromIso, toIso }` from storage safely.
 *
 * @param {Storage|null} [storage]
 * @returns {{ fromIso: string, toIso: string, fromDate?: string, toDate?: string }|null}
 */
export function readSavedCustomTimeRange(storage = getDefaultStorage()) {
  if (!storage || typeof storage.getItem !== 'function') return null;
  try {
    const raw = storage.getItem(CUSTOM_TIME_RANGE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const check = parseCustomHistoryWindow(parsed.fromIso, parsed.toIso);
    if (!check.valid) return null;
    return {
      fromIso: check.fromIso,
      toIso: check.toIso,
      fromDate: typeof parsed.fromDate === 'string' ? parsed.fromDate : check.fromIso.slice(0, 10),
      toDate: typeof parsed.toDate === 'string' ? parsed.toDate : check.toIso.slice(0, 10)
    };
  } catch {
    return null;
  }
}

/**
 * Persists or clears the custom time-range in storage safely.
 *
 * @param {{ fromIso: string, toIso: string, fromDate?: string, toDate?: string }|null} customRange
 * @param {Storage|null} [storage]
 * @returns {boolean}
 */
export function saveCustomTimeRange(customRange, storage = getDefaultStorage()) {
  if (!storage) return false;
  try {
    if (!customRange) {
      if (typeof storage.removeItem === 'function') {
        storage.removeItem(CUSTOM_TIME_RANGE_STORAGE_KEY);
      }
      return true;
    }
    if (typeof storage.setItem !== 'function') return false;
    storage.setItem(CUSTOM_TIME_RANGE_STORAGE_KEY, JSON.stringify({
      fromIso: customRange.fromIso,
      toIso: customRange.toIso,
      fromDate: customRange.fromDate || customRange.fromIso.slice(0, 10),
      toDate: customRange.toDate || customRange.toIso.slice(0, 10)
    }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Formats a concise chip label for an active custom date range (e.g. `12 Nov – 24 Nov`).
 *
 * @param {string} fromIso
 * @param {string} toIso
 * @returns {string}
 */
export function formatCustomRangeChipLabel(fromIso, toIso) {
  const dFrom = fromIso ? new Date(fromIso) : null;
  const dTo = toIso ? new Date(toIso) : null;
  if (!dFrom || !dTo || Number.isNaN(dFrom.getTime()) || Number.isNaN(dTo.getTime())) {
    return 'Custom Dates';
  }
  const sameYear = dFrom.getUTCFullYear() === dTo.getUTCFullYear();
  const fmt = (d, includeYear) => d.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    ...(includeYear ? { year: 'numeric' } : {}),
    timeZone: 'UTC'
  });
  return `${fmt(dFrom, !sameYear)} – ${fmt(dTo, !sameYear)}`;
}

/**
 * Builds the canonical `/api/history` URL for JSON telemetry or raw CSV export (#113, #116).
 *
 * @param {object} [opts]
 * @param {'json'|'csv'} [opts.format='json']
 * @param {string|null} [opts.stationId]
 * @param {string} [opts.range='30d']
 * @param {{ fromIso?: string, toIso?: string }|null} [opts.customRange]
 * @returns {string}
 */
export function buildHistoryQueryUrl({
  format = 'json',
  stationId = null,
  range = '30d',
  customRange = null
} = {}) {
  const params = new URLSearchParams();
  if (format === 'csv') {
    params.set('format', 'csv');
  }
  if (stationId) {
    params.set('station_id', String(stationId));
  }
  if (range === 'custom' && customRange?.fromIso && customRange?.toIso) {
    params.set('from', customRange.fromIso);
    params.set('to', customRange.toIso);
  } else {
    params.set('range', normalizeClientRangePreset(range, '30d'));
  }
  return `/api/history?${params.toString()}`;
}

/**
 * Deterministic peak/trough-preserving min/max envelope downsampler for one measure's
 * readings (newest-first, matching `/api/history` order). Within each fixed UTC time bucket
 * `[k*bucketMs, (k+1)*bucketMs)`, keeps the exact minimum and maximum readings in their true
 * chronological order so neither flood peaks nor low-tide troughs are smoothed away.
 * Null-only buckets keep one null sentinel so sensor dropouts stay visible.
 *
 * @param {Array<{ dateTime: string, value: number|null }>} readings Newest-first readings.
 * @param {number} bucketMs Bucket width in milliseconds (`<= 0` returns input unchanged).
 * @returns {Array<{ dateTime: string, value: number|null }>} Newest-first envelope points.
 */
export function downsampleReadingsMinMax(readings, bucketMs) {
  if (!Array.isArray(readings) || readings.length === 0 || !Number.isFinite(bucketMs) || bucketMs <= 0) {
    return Array.isArray(readings) ? readings : [];
  }

  const buckets = new Map();
  for (const r of readings) {
    if (!r || typeof r.dateTime !== 'string') continue;
    const iso = r.dateTime.includes('T') ? r.dateTime : `${r.dateTime.replace(' ', 'T')}Z`;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) continue;
    const bucketKey = Math.floor(ms / bucketMs);
    const val = (typeof r.value === 'number' && Number.isFinite(r.value)) ? r.value : null;

    let b = buckets.get(bucketKey);
    if (!b) {
      b = { bucketKey, min: null, max: null, fallback: { dateTime: r.dateTime, value: null, ms } };
      buckets.set(bucketKey, b);
    }
    if (val !== null) {
      const point = { dateTime: r.dateTime, value: val, ms };
      if (!b.min || val < b.min.value || (val === b.min.value && ms < b.min.ms)) {
        b.min = point;
      }
      if (!b.max || val > b.max.value || (val === b.max.value && ms > b.max.ms)) {
        b.max = point;
      }
    }
  }

  const sortedBuckets = Array.from(buckets.values()).sort((a, b) => b.bucketKey - a.bucketKey);
  const out = [];
  for (const b of sortedBuckets) {
    if (!b.min && !b.max) {
      out.push({ dateTime: b.fallback.dateTime, value: null });
      continue;
    }
    if (b.min.dateTime === b.max.dateTime && b.min.value === b.max.value) {
      out.push({ dateTime: b.min.dateTime, value: b.min.value });
      continue;
    }
    // Emit newest-first within the bucket, matching raw /api/history sort order.
    if (b.max.ms >= b.min.ms) {
      out.push({ dateTime: b.max.dateTime, value: b.max.value });
      out.push({ dateTime: b.min.dateTime, value: b.min.value });
    } else {
      out.push({ dateTime: b.min.dateTime, value: b.min.value });
      out.push({ dateTime: b.max.dateTime, value: b.max.value });
    }
  }
  return out;
}

/**
 * Binds `.preset-btn` time-range buttons with unified sessionStorage rehydration
 * and active class synchronization across views (`app.js` & `topology.js`).
 * Buttons without `data-range` (such as `#btn-preset-custom`) are skipped so they
 * can be controlled by `custom_range_picker.js`.
 *
 * @param {object} params
 * @param {Iterable<Element>|ArrayLike<Element>} params.buttons
 * @param {string} [params.initialRange='24h']
 * @param {readonly string[]} [params.allowed=CLIENT_TIME_RANGE_PRESETS]
 * @param {Storage|null} [params.storage]
 * @param {(range: string) => (void|Promise<void>)} [params.onChange]
 * @returns {{ getRange: () => string, setRange: (nextRange: string, opts?: { persist?: boolean }) => string, clearActive: () => void }}
 */
export function bindTimeRangeButtons({
  buttons,
  initialRange = '24h',
  allowed = CLIENT_TIME_RANGE_PRESETS,
  storage = getDefaultStorage(),
  onChange = null
} = {}) {
  const buttonList = (buttons ? Array.from(buttons) : [])
    .filter(btn => btn && typeof btn.getAttribute === 'function' && btn.getAttribute('data-range'));
  let activeRange = normalizeClientRangePreset(initialRange, '24h', allowed);

  const syncButtons = (clearAll = false) => {
    for (const btn of buttonList) {
      if (!btn || !btn.classList) continue;
      const isMatch = !clearAll && btn.getAttribute('data-range') === activeRange;
      btn.classList.toggle('active', isMatch);
    }
  };

  const saved = readSavedTimeRange(storage, null, allowed);
  if (saved) {
    activeRange = saved;
    syncButtons();
  }

  for (const btn of buttonList) {
    if (typeof btn.addEventListener !== 'function') continue;
    btn.addEventListener('click', async () => {
      const next = normalizeClientRangePreset(btn.getAttribute('data-range'), '24h', allowed);
      activeRange = next;
      syncButtons();
      saveTimeRange(activeRange, storage);
      if (typeof onChange === 'function') {
        await onChange(activeRange);
      }
    });
  }

  return {
    getRange: () => activeRange,
    setRange: (nextRange, { persist = false } = {}) => {
      activeRange = normalizeClientRangePreset(nextRange, activeRange, allowed);
      syncButtons();
      if (persist) {
        saveTimeRange(activeRange, storage);
      }
      return activeRange;
    },
    clearActive: () => {
      syncButtons(true);
    }
  };
}
