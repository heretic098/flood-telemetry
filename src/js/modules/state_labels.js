/**
 * Plain-English Resident State Labels & Timeframe-Coupled Visual Evidence Freshness
 *
 * Zero-dependency shared module used by Overview cards, Event Ledger, and Camera Modal.
 *
 * Invariants:
 * - [RULE-ENT-01]: Canonical enums (e.g. TIDE_LOCKED, OVERTOPPING) remain untouched in
 *   SQLite, API payloads, and `data-*` attributes. Only visible resident copy uses these helpers.
 * - [UI-COPY-01]: Never leak raw SCREAMING_SNAKE_CASE enums into resident-facing UI.
 */

export const PLAIN_ENGLISH_STATE_LABELS = Object.freeze({
  // road
  PASSABLE: 'Road passable',
  ENCROACHING: 'Water at road edge',
  IMPASSABLE: 'Road flooded',
  // spillway
  SECURE: 'Below spillway crest',
  NEAR_CREST: 'Near spillway crest',
  OVERTOPPING: 'Spilling over crest',
  // polder
  STANDBY: 'Pumps on standby',
  DUTY_PUMPING: 'Duty pumps running',
  MOBILE_ORDERED: 'Mobile pumps ordered',
  MOBILE_ACTIVE: 'Mobile pumps running',
  CRITICAL: 'Critical basin level',
  // tidal_gate
  DISCHARGING: 'Outfall open',
  TIDE_LOCKED: 'Held shut by high tide',
  // sluice
  CLOSED: 'Sluice closed',
  DIVERTING: 'Diverting to Sowy',
  THROTTLED: 'Diversion throttled',
  REVERSE_LOCK: 'Reverse-flow locked',
  // gauge
  NORMAL: 'Normal level',
  ALERT: 'Above typical range'
});

const LEADING_INDICATOR_STATE_LABELS = Object.freeze({
  RAPID_PRE_ALERT_SURGE: 'Rapid pre-alert rise',
  HIGH_PRE_ALERT_MARGIN: 'High pre-alert level',
  RAPID_SURGE_AND_HIGH_MARGIN: 'Rising near alert',
  IN_TRANSIT: 'Wave in transit',
  COLLISION: 'Tide-lock overlap',
  SUBSIDED: 'Subsided',
  WINDOW_ELAPSED: 'Window passed',
  CREST_ARRIVED: 'Crest arrived'
});

const RANGE_WINDOWS_MS = Object.freeze({
  '24h': 48 * 3600 * 1000, // 48h grace window on default 24h view
  '7d': 7 * 24 * 3600 * 1000,
  '30d': 30 * 24 * 3600 * 1000
});

/**
 * Maps canonical [RULE-ENT-01] status enum to plain British English for resident UI.
 * Canonical enums remain untouched in SQLite, API payloads, and data-* attributes.
 *
 * @param {string} state - Canonical status enum (e.g. 'TIDE_LOCKED', 'OVERTOPPING')
 * @param {string} [assetType=''] - Optional canonical asset_type for context
 * @returns {string}
 */
export function formatPlainEnglishState(state, assetType = '') {
  void assetType;
  if (state === null || state === undefined) return '';
  const raw = String(state).trim();
  if (!raw) return '';

  const upperKey = raw.toUpperCase();
  if (Object.hasOwn(PLAIN_ENGLISH_STATE_LABELS, upperKey)) {
    return PLAIN_ENGLISH_STATE_LABELS[upperKey];
  }
  if (Object.hasOwn(LEADING_INDICATOR_STATE_LABELS, upperKey)) {
    return LEADING_INDICATOR_STATE_LABELS[upperKey];
  }

  // Safe sentence-case fallback — never emit raw SCREAMING_SNAKE_CASE
  const normalized = raw.replace(/_/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!normalized) return '';
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

/**
 * Formats a canonical state transition for resident display.
 *
 * @param {string} fromState
 * @param {string} toState
 * @param {string} [assetType='']
 * @returns {{ fromLabel: string, toLabel: string, text: string }}
 */
export function formatPlainEnglishTransition(fromState, toState, assetType = '') {
  const fromLabel = formatPlainEnglishState(fromState, assetType);
  const toLabel = formatPlainEnglishState(toState, assetType);
  const text = (fromLabel && toLabel)
    ? `${fromLabel} ➔ ${toLabel}`
    : (toLabel || fromLabel || '');
  return { fromLabel, toLabel, text };
}

/**
 * Formats a UTC timestamp in ms to `DD Mon` (en-GB UTC, e.g. `05 Dec`).
 *
 * @param {number} ms
 * @returns {string}
 */
function formatShortUtcDate(ms) {
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    timeZone: 'UTC'
  });
}

/**
 * Classifies whether an event's Visual Evidence button should render as
 * prominent (in-window or active flood/non-nominal event) or demoted to a
 * muted dated archive pill.
 *
 * @param {object|null|undefined} ev - Telemetry event record
 * @param {'24h'|'7d'|'30d'|string} [activeRange='24h'] - Active dashboard Period preset
 * @param {number} [nowMs=Date.now()] - Reference timestamp in ms (injectable for deterministic tests)
 * @returns {{
 *   tier: 'prominent'|'archive'|'none',
 *   isProminent: boolean,
 *   isArchive: boolean,
 *   dateShort: string,
 *   buttonLabel: string,
 *   ariaLabel: string
 * }}
 */
export function classifyVisualEvidenceFreshness(ev, activeRange = '24h', nowMs = Date.now()) {
  if (!ev || typeof ev !== 'object' || !ev.camera_evidence) {
    return {
      tier: 'none',
      isProminent: false,
      isArchive: false,
      dateShort: '',
      buttonLabel: '',
      ariaLabel: ''
    };
  }

  const ce = ev.camera_evidence;
  const seqCount = Array.isArray(ce.sequence_frames) ? ce.sequence_frames.length : 0;
  const isNightOnly = Boolean(ce.fallback_mode === 'NIGHT_TELEMETRY' && seqCount === 0);

  const refIso = ev.end_time || ev.peak_time || ev.start_time || ce.fetched_at || null;
  const refMs = refIso ? Date.parse(refIso) : NaN;
  const dateShort = formatShortUtcDate(refMs);

  const isActive = String(ev.status || '').toUpperCase() === 'ACTIVE';
  const rangeKey = typeof activeRange === 'string' ? activeRange.trim().toLowerCase() : '24h';
  const windowMs = Object.hasOwn(RANGE_WINDOWS_MS, rangeKey)
    ? RANGE_WINDOWS_MS[rangeKey]
    : RANGE_WINDOWS_MS['24h'];

  const isWithinWindow = Number.isFinite(refMs) && Number.isFinite(nowMs) && (nowMs - refMs) <= windowMs;
  const isProminent = isActive || isWithinWindow;
  const tier = isProminent ? 'prominent' : 'archive';
  const isArchive = tier === 'archive';

  let buttonLabel;
  let ariaLabel;
  if (isProminent) {
    if (isNightOnly) {
      buttonLabel = 'Night Telemetry';
      ariaLabel = 'Inspect night telemetry verification';
    } else {
      buttonLabel = seqCount > 1 ? `Visual Evidence (${seqCount})` : 'Visual Evidence';
      ariaLabel = seqCount > 1
        ? `Inspect visual evidence (${seqCount} frames)`
        : 'Inspect visual evidence';
    }
  } else {
    const dateSuffix = dateShort ? ` (${dateShort})` : '';
    if (isNightOnly) {
      buttonLabel = `Archive telemetry${dateSuffix}`;
      ariaLabel = `Inspect archived night telemetry${dateSuffix}`;
    } else {
      buttonLabel = `Archive photos${dateSuffix}`;
      ariaLabel = `Inspect archived visual evidence photos${dateSuffix}`;
    }
  }

  return {
    tier,
    isProminent,
    isArchive,
    dateShort,
    buttonLabel,
    ariaLabel
  };
}
