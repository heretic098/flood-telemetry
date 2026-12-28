/**
 * /api/events and /api/events/trail Response Contracts (Milestone 13 — #100, #101, #85)
 *
 * Enforces:
 * - [RULE-CALC-01]: Deep recursive ban on volumetric/discharge keys (`assertNoForbiddenKeys`).
 * - [RULE-ENT-01]: Canonical 6-class asset types and finite normalized_severity (1..4).
 * - Strict 1:1 3-group partition (`still_active_carryover`, `opened_in_window`, `closed_in_window`)
 *   with zero overlap and `still_active_count + opened_count + closed_count === total_events_count`.
 * - NULL != 0.0 mm rainfall gauge integrity on `window_summary`.
 */

import {
  string,
  number,
  boolean,
  isoDate,
  enumValues,
  array,
  object,
  optional,
  nullable,
  FORBIDDEN_CALC_KEYS,
  assertNoForbiddenKeys,
  validate
} from './schema_validator.js';
import {
  CANONICAL_ASSET_TYPES,
  CANONICAL_STATES
} from '../db_migrations.js';

export const EVENTS_WINDOWS = Object.freeze(['24h', '7d', 'all']);

export const CHANGELOG_CATCHMENT_IDS = Object.freeze([
  'tone',
  'parrett',
  'yeo_isle',
  'sowy_ksd',
  'estuary',
  'somerset',
  'brue_sheppey',
  'axe_cheddar'
]);

export const CHANGELOG_EVENT_CLASSES = Object.freeze([
  'context',
  'precursor',
  'asset_state',
  'ea_warning',
  'ops_health'
]);

export const CHANGELOG_TRANSITION_TYPES = Object.freeze([
  'OPEN', 'ESCALATE', 'CREST', 'DEESCALATE', 'CLOSE',
  'RAISED', 'UPDATED', 'CLEARED',
  'EPISODE_START', 'EPISODE_PEAK', 'EPISODE_END',
  'REGIME_SHIFT', 'HEALTH_CHANGE'
]);

export const EVENTS_FORBIDDEN_CALC_KEYS = Object.freeze([
  ...FORBIDDEN_CALC_KEYS,
  'discharge',
  'm3_s',
  'runoff_m3'
]);

export const FROZEN_TRAIL_CAVEAT =
  'Observed chronological sequence only (prior 24–72h) — not a runoff model, flood forecast, or official EA causal attribution.';

export const telemetryEventRowSchema = object({
  id: optional(number({ min: 1, integer: true })),
  asset_type: enumValues(CANONICAL_ASSET_TYPES),
  asset_id: string({ minLength: 1 }),
  catchment_id: optional(nullable(enumValues(CHANGELOG_CATCHMENT_IDS))),
  from_state: nullable(enumValues(CANONICAL_STATES)),
  to_state: enumValues(CANONICAL_STATES),
  severity_tier: number({ min: 1, max: 4, integer: true }),
  start_time: isoDate({ allowSqlite: true }),
  end_time: optional(nullable(isoDate({ allowSqlite: true }))),
  status: enumValues(['ACTIVE', 'CLOSED']),
  duration_seconds: optional(nullable(number({ min: 0 }))),
  duration_formatted: optional(nullable(string())),
  narrative: optional(nullable(string()))
});

export const causalChangelogStepSchema = object({
  id: optional(number({ min: 1, integer: true })),
  occurred_at: isoDate({ allowSqlite: true }),
  started_at: isoDate({ allowSqlite: true }),
  catchment_id: enumValues(CHANGELOG_CATCHMENT_IDS),
  station_id: nullable(string({ minLength: 1 })),
  asset_id: nullable(string({ minLength: 1 })),
  asset_type: optional(nullable(enumValues(CANONICAL_ASSET_TYPES))),
  event_class: enumValues(CHANGELOG_EVENT_CLASSES),
  normalized_severity: number({ min: 1, max: 4, integer: true }),
  transition_type: enumValues(CHANGELOG_TRANSITION_TYPES),
  episode_key: string({ minLength: 1 }),
  episode_instance_key: string({ minLength: 1 }),
  from_state: nullable(string({ minLength: 1 })),
  to_state: nullable(string({ minLength: 1 })),
  summary_text: string({ minLength: 1 }),
  context_snapshot: optional(nullable(object({}))),
  context_snapshot_json: optional(nullable(string()))
});

export const partitionedEventItemSchema = object({
  partition_key: string({ minLength: 1 }),
  event_class: enumValues(CHANGELOG_EVENT_CLASSES),
  catchment_id: enumValues(CHANGELOG_CATCHMENT_IDS),
  asset_id: nullable(string({ minLength: 1 })),
  station_id: nullable(string({ minLength: 1 })),
  asset_type: nullable(enumValues(CANONICAL_ASSET_TYPES)),
  normalized_severity: number({ min: 1, max: 4, integer: true }),
  status: enumValues(['ACTIVE', 'CLOSED']),
  current_state: nullable(string({ minLength: 1 })),
  to_state: optional(nullable(string({ minLength: 1 }))),
  started_at: isoDate({ allowSqlite: true }),
  occurred_at: isoDate({ allowSqlite: true }),
  ended_at: nullable(isoDate({ allowSqlite: true })),
  duration_seconds: optional(nullable(number({ min: 0 }))),
  duration_formatted: optional(nullable(string())),
  summary_text: string({ minLength: 1 }),
  episode_key: optional(nullable(string({ minLength: 1 }))),
  episode_instance_key: optional(nullable(string({ minLength: 1 }))),
  transition_type: optional(nullable(enumValues(CHANGELOG_TRANSITION_TYPES))),
  stepped_up_in_window: optional(boolean())
});

export const windowSummarySchema = object({
  window: enumValues(EVENTS_WINDOWS),
  window_start: nullable(isoDate({ allowSqlite: true })),
  window_end: isoDate({ allowSqlite: true }),
  still_active_count: number({ min: 0, integer: true }),
  opened_count: number({ min: 0, integer: true }),
  closed_count: number({ min: 0, integer: true }),
  total_events_count: number({ min: 0, integer: true }),
  active_assets_count: number({ min: 0, integer: true }),
  active_ea_warnings_count: number({ min: 0, integer: true }),
  precursor_count: number({ min: 0, integer: true }),
  rain_burst_count: number({ min: 0, integer: true }),
  changed_count: number({ min: 0, integer: true }),
  carryover_count: number({ min: 0, integer: true }),
  peak_24h_catchment_rain_mm: nullable(number({ min: 0 })),
  peak_24h_catchment_zone: nullable(string({ minLength: 1 })),
  valid_gauge_count: number({ min: 0, integer: true }),
  total_gauge_count: number({ min: 0, integer: true }),
  is_telemetry_stale: boolean()
});

export const apiEventsSchema = object({
  status: string({ pattern: /^ok$/ }),
  count: number({ min: 0, integer: true }),
  events: array(telemetryEventRowSchema),
  timeline_count: number({ min: 0, integer: true }),
  timeline: array(object({})),
  still_active_carryover: array(partitionedEventItemSchema),
  opened_in_window: array(partitionedEventItemSchema),
  closed_in_window: array(partitionedEventItemSchema),
  changed_in_window: array(causalChangelogStepSchema),
  window_summary: windowSummarySchema
});

export const trailStepSchema = object({
  episode_instance_key: string({ minLength: 1 }),
  episode_key: string({ minLength: 1 }),
  event_class: enumValues(CHANGELOG_EVENT_CLASSES),
  transition_type: enumValues(CHANGELOG_TRANSITION_TYPES),
  normalized_severity: number({ min: 1, max: 4, integer: true }),
  catchment_id: enumValues(CHANGELOG_CATCHMENT_IDS),
  station_id: nullable(string({ minLength: 1 })),
  asset_id: nullable(string({ minLength: 1 })),
  occurred_at: isoDate({ allowSqlite: true }),
  started_at: isoDate({ allowSqlite: true }),
  sort_key: isoDate({ allowSqlite: true }),
  to_state: nullable(string({ minLength: 1 })),
  summary_text: string({ minLength: 1 })
});

export const apiEventsTrailSchema = object({
  status: string({ pattern: /^ok$/ }),
  hours: number({ min: 24, max: 72, integer: true }),
  reference_at: isoDate({ allowSqlite: true }),
  catchment_ids: array(string({ minLength: 1 })),
  is_monitored_catchment: boolean(),
  note: optional(nullable(string({ minLength: 1 }))),
  steps: array(trailStepSchema, { maxLength: 12 }),
  caveat: string({ minLength: 1 })
});

/**
 * Validates an /api/events response payload for schema conformance,
 * strict 1:1 3-group partition invariants, NULL != 0.0 gauge integrity,
 * and deep [RULE-CALC-01] volumetric key prohibition.
 *
 * @param {any} payload
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateApiEventsPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { valid: false, errors: ['/api/events payload must be a non-null object'] };
  }

  const res = validate(apiEventsSchema, payload, 'api_events');
  const errors = [...res.errors];

  const ws = payload.window_summary;
  const still = payload.still_active_carryover;
  const opened = payload.opened_in_window;
  const closed = payload.closed_in_window;
  const changed = payload.changed_in_window;

  if (ws && typeof ws === 'object') {
    if (Array.isArray(still) && ws.still_active_count !== still.length) {
      errors.push(`api_events.window_summary.still_active_count (${ws.still_active_count}) !== still_active_carryover.length (${still.length})`);
    }
    if (Array.isArray(opened) && ws.opened_count !== opened.length) {
      errors.push(`api_events.window_summary.opened_count (${ws.opened_count}) !== opened_in_window.length (${opened.length})`);
    }
    if (Array.isArray(closed) && ws.closed_count !== closed.length) {
      errors.push(`api_events.window_summary.closed_count (${ws.closed_count}) !== closed_in_window.length (${closed.length})`);
    }
    if (ws.carryover_count !== ws.still_active_count) {
      errors.push(`api_events.window_summary.carryover_count (${ws.carryover_count}) must equal still_active_count (${ws.still_active_count})`);
    }
    if (
      typeof ws.still_active_count === 'number' &&
      typeof ws.opened_count === 'number' &&
      typeof ws.closed_count === 'number' &&
      ws.still_active_count + ws.opened_count + ws.closed_count !== ws.total_events_count
    ) {
      errors.push(
        `api_events.window_summary: partition sum (${ws.still_active_count + ws.opened_count + ws.closed_count}) !== total_events_count (${ws.total_events_count})`
      );
    }
    if (Array.isArray(changed) && ws.changed_count !== changed.length) {
      errors.push(`api_events.window_summary.changed_count (${ws.changed_count}) !== changed_in_window.length (${changed.length})`);
    }
    if (typeof ws.valid_gauge_count === 'number' && typeof ws.total_gauge_count === 'number' &&
        ws.valid_gauge_count > ws.total_gauge_count) {
      errors.push(`api_events.window_summary: valid_gauge_count (${ws.valid_gauge_count}) exceeds total_gauge_count (${ws.total_gauge_count})`);
    }
    if (ws.valid_gauge_count === 0 && ws.peak_24h_catchment_rain_mm !== null) {
      errors.push('api_events.window_summary.peak_24h_catchment_rain_mm must be null when valid_gauge_count === 0 (NULL != 0.0 mm)');
    }
  }

  // Strict 1:1 non-overlapping partition across all 3 arrays
  const seenKeys = new Set();
  const checkPartition = (arr, groupName) => {
    if (!Array.isArray(arr)) return;
    for (let i = 0; i < arr.length; i++) {
      const item = arr[i];
      if (!item || typeof item !== 'object') continue;
      if (item.partition_key) {
        if (seenKeys.has(item.partition_key)) {
          errors.push(`api_events.${groupName}[${i}]: duplicate partition_key "${item.partition_key}" violates 1:1 partition`);
        }
        seenKeys.add(item.partition_key);
      }
    }
  };
  checkPartition(still, 'still_active_carryover');
  checkPartition(opened, 'opened_in_window');
  checkPartition(closed, 'closed_in_window');

  // Deep recursive ban on volumetric discharge keys [RULE-CALC-01]
  errors.push(...assertNoForbiddenKeys(payload, EVENTS_FORBIDDEN_CALC_KEYS, 'api_events'));

  return {
    valid: errors.length === 0,
    errors
  };
}

/**
 * Validates an /api/events/trail response payload.
 *
 * @param {any} payload
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateApiEventsTrailPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { valid: false, errors: ['/api/events/trail payload must be a non-null object'] };
  }

  const res = validate(apiEventsTrailSchema, payload, 'api_events_trail');
  const errors = [...res.errors];

  if (payload.is_monitored_catchment === false && Array.isArray(payload.steps) && payload.steps.length > 0) {
    errors.push('api_events_trail: unmonitored catchment (is_monitored_catchment === false) must return empty steps[]');
  }

  if (Array.isArray(payload.steps)) {
    const seenInstances = new Set();
    let prevSortMs = -Infinity;
    for (let i = 0; i < payload.steps.length; i++) {
      const step = payload.steps[i];
      if (!step || typeof step !== 'object') continue;
      if (step.event_class === 'precursor' && step.episode_instance_key) {
        if (seenInstances.has(step.episode_instance_key)) {
          errors.push(`api_events_trail.steps[${i}]: duplicate precursor episode_instance_key "${step.episode_instance_key}"`);
        }
        seenInstances.add(step.episode_instance_key);
      }
      const ms = Date.parse(step.sort_key || step.started_at || step.occurred_at);
      if (Number.isFinite(ms)) {
        if (ms < prevSortMs) {
          errors.push(`api_events_trail.steps[${i}]: steps must be sorted chronologically ascending (oldest -> newest)`);
          break;
        }
        prevSortMs = ms;
      }
    }
  }

  if (typeof payload.caveat === 'string' && payload.caveat !== FROZEN_TRAIL_CAVEAT) {
    errors.push('api_events_trail.caveat must match frozen non-causal disclaimer');
  }

  errors.push(...assertNoForbiddenKeys(payload, EVENTS_FORBIDDEN_CALC_KEYS, 'api_events_trail'));

  return {
    valid: errors.length === 0,
    errors
  };
}
