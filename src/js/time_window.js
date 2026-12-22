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
export const CLIENT_TIME_RANGE_PRESETS = Object.freeze(['24h', '7d', '30d']);

export const HISTORY_WINDOW_PRESETS = Object.freeze({
  '24h': Object.freeze({ preset: '24h', days: 1, windowHours: 24, resolution: '15m' }),
  '7d': Object.freeze({ preset: '7d', days: 7, windowHours: 168, resolution: '15m' }),
  '30d': Object.freeze({ preset: '30d', days: 30, windowHours: 720, resolution: '15m' }),
  '90d': Object.freeze({ preset: '90d', days: 90, windowHours: 2160, resolution: '15m' })
});

export const DEFAULT_HISTORY_ALLOWED_PRESETS = Object.freeze(['24h', '7d', '30d']);
export const EVENTS_WINDOW_PRESETS = Object.freeze(['24h', '7d', 'all']);
export const SUMMARY_WINDOW_PRESETS = Object.freeze(['24h', '7d']);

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
 * Binds `.preset-btn` time-range buttons with unified sessionStorage rehydration
 * and active class synchronization across views (`app.js` & `topology.js`).
 *
 * @param {object} params
 * @param {Iterable<Element>|ArrayLike<Element>} params.buttons
 * @param {string} [params.initialRange='24h']
 * @param {readonly string[]} [params.allowed=CLIENT_TIME_RANGE_PRESETS]
 * @param {Storage|null} [params.storage]
 * @param {(range: string) => (void|Promise<void>)} [params.onChange]
 * @returns {{ getRange: () => string, setRange: (nextRange: string, opts?: { persist?: boolean }) => string }}
 */
export function bindTimeRangeButtons({
  buttons,
  initialRange = '24h',
  allowed = CLIENT_TIME_RANGE_PRESETS,
  storage = getDefaultStorage(),
  onChange = null
} = {}) {
  const buttonList = buttons ? Array.from(buttons) : [];
  let activeRange = normalizeClientRangePreset(initialRange, '24h', allowed);

  const syncButtons = () => {
    for (const btn of buttonList) {
      if (!btn || !btn.classList || typeof btn.getAttribute !== 'function') continue;
      const isMatch = btn.getAttribute('data-range') === activeRange;
      btn.classList.toggle('active', isMatch);
    }
  };

  const saved = readSavedTimeRange(storage, null, allowed);
  if (saved) {
    activeRange = saved;
    syncButtons();
  }

  for (const btn of buttonList) {
    if (!btn || typeof btn.addEventListener !== 'function') continue;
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
    }
  };
}
