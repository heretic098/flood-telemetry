/**
 * /api/cameras/:cameraId/nearest and /api/cameras/:cameraId/index Response Contracts [ARCH-DATA-01]
 *
 * Enforces:
 * - [RULE-CAM-01]: Optical ground-truth metadata (`fov_description`, `fov_look_for`, `attribution`).
 * - [RULE-CALC-01]: Strict ban on volumetric/discharge keys (`FORBIDDEN_CALC_KEYS`).
 * - [RULE-SEC-02]: No leaked filesystem or bucket paths (`image_url` is strictly `/api/cameras/:id/frame?file=<safe>`).
 */

import {
  string,
  number,
  boolean,
  isoDate,
  array,
  object,
  optional,
  nullable,
  validate,
  assertNoForbiddenKeys
} from './schema_validator.js';
import { FORBIDDEN_CALC_KEYS } from './api_status_schema.js';

const CAMERA_ID_PATTERN = /^[a-z0-9_]+$/;
const SAFE_CAMERA_FRAME_URL_PATTERN = /^\/api\/cameras\/[a-z0-9_]+\/frame\?file=[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}(?:\.[0-9]{3}|-[0-9]{3})?Z\.jpg$/;

export const bufferBoundsSchema = object({
  earliest: nullable(isoDate()),
  latest: nullable(isoDate())
});

export const apiCameraNearestOkSchema = object({
  status: string({ pattern: /^ok$/ }),
  camera_id: string({ pattern: CAMERA_ID_PATTERN }),
  camera_name: string({ minLength: 1 }),
  requested_at: isoDate(),
  captured_at: isoDate(),
  delta_minutes: number({ integer: true, min: -60, max: 60 }),
  is_daylight: boolean(),
  prev_timestamp: nullable(isoDate()),
  next_timestamp: nullable(isoDate()),
  buffer_bounds: bufferBoundsSchema,
  image_url: string({ pattern: SAFE_CAMERA_FRAME_URL_PATTERN }),
  fov_description: string({ minLength: 1 }),
  fov_look_for: string({ minLength: 1 }),
  attribution: string({ pattern: /^thecfh\.org$/ })
});

export const apiCameraNearestUnavailableSchema = object({
  status: string({ pattern: /^unavailable$/ }),
  camera_id: string({ pattern: CAMERA_ID_PATTERN }),
  camera_name: string({ minLength: 1 }),
  requested_at: isoDate(),
  reason: string({ minLength: 1 }),
  buffer_bounds: bufferBoundsSchema,
  fov_description: string({ minLength: 1 }),
  fov_look_for: string({ minLength: 1 }),
  attribution: string({ pattern: /^thecfh\.org$/ })
});

const SAFE_FRAME_FILENAME_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}(?:\.[0-9]{3}|-[0-9]{3})?Z\.jpg$/;

export const apiCameraIndexFrameSchema = object({
  timestamp: isoDate(),
  filename: string({ pattern: SAFE_FRAME_FILENAME_PATTERN }),
  is_daylight: boolean()
});

export const apiCameraIndexSchema = object({
  status: string({ pattern: /^ok$/ }),
  camera_id: string({ pattern: CAMERA_ID_PATTERN }),
  count: number({ integer: true, min: 0 }),
  buffer_bounds: bufferBoundsSchema,
  timestamps: array(isoDate()),
  frames: optional(array(apiCameraIndexFrameSchema))
});

/**
 * Validates a `/api/cameras/:cameraId/nearest` JSON payload.
 *
 * @param {any} payload
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateApiCameraNearestPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { valid: false, errors: ['/api/cameras/:cameraId/nearest payload must be a non-null object'] };
  }

  const errors = [];
  if (payload.status === 'ok') {
    errors.push(...validate(apiCameraNearestOkSchema, payload, 'api_camera_nearest').errors);
    if (
      typeof payload.camera_id === 'string' &&
      typeof payload.image_url === 'string' &&
      !payload.image_url.startsWith(`/api/cameras/${payload.camera_id}/frame?file=`)
    ) {
      errors.push('api_camera_nearest.image_url: must reference the same camera_id');
    }
  } else if (payload.status === 'unavailable') {
    errors.push(...validate(apiCameraNearestUnavailableSchema, payload, 'api_camera_nearest').errors);
  } else {
    errors.push(`api_camera_nearest.status: expected 'ok' or 'unavailable', got ${JSON.stringify(payload.status)}`);
  }

  errors.push(...assertNoForbiddenKeys(payload, FORBIDDEN_CALC_KEYS, 'api_camera_nearest'));

  const allowed = payload.status === 'ok'
    ? Object.keys(apiCameraNearestOkSchema.shape)
    : Object.keys(apiCameraNearestUnavailableSchema.shape);
  for (const key of Object.keys(payload)) {
    if (!allowed.includes(key)) {
      errors.push(`api_camera_nearest.${key}: unexpected property`);
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Validates a `/api/cameras/:cameraId/index` JSON payload.
 *
 * @param {any} payload
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateApiCameraIndexPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { valid: false, errors: ['/api/cameras/:cameraId/index payload must be a non-null object'] };
  }

  const errors = [...validate(apiCameraIndexSchema, payload, 'api_camera_index').errors];
  if (Array.isArray(payload.timestamps) && payload.count !== payload.timestamps.length) {
    errors.push(`api_camera_index.count (${payload.count}) must match timestamps.length (${payload.timestamps.length})`);
  }

  errors.push(...assertNoForbiddenKeys(payload, FORBIDDEN_CALC_KEYS, 'api_camera_index'));

  const allowed = Object.keys(apiCameraIndexSchema.shape);
  for (const key of Object.keys(payload)) {
    if (!allowed.includes(key)) {
      errors.push(`api_camera_index.${key}: unexpected property`);
    }
  }

  return { valid: errors.length === 0, errors };
}
