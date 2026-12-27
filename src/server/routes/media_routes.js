/**
 * Health & Camera Media Routes (Issue #118)
 *
 * Handles:
 *   - GET /api/health
 *   - GET /api/staff-gauge-cameras/:cameraId/latest(.jpg)
 *   - GET /api/events/:eventId/frames/:cameraId/:filename.jpg
 */

import fs from 'node:fs';
import { STAFF_GAUGE_CAMERA_MAP } from '../../js/staff_gauge_cameras.js';
import { ALLOWED_CAMERA_IDS, CAMERA_CATALOG } from '../../js/api/camera_buffer.js';
import { validateArchiveCoordinates } from '../../js/api/tigris_archive.js';
import { validateStaffGaugeCameraPayload } from '../../js/contracts/staff_gauge_camera_schema.js';
import {
  validateApiCameraNearestPayload,
  validateApiCameraIndexPayload
} from '../../js/contracts/api_camera_nearest_schema.js';
import { isoDate } from '../../js/contracts/schema_validator.js';
import { sendJson, handleContractValidation } from './http_utils.js';

const STAFF_GAUGE_MAX_FRAME_AGE_MS = 3 * 60 * 60 * 1000;
const CAMERA_TIME_MACHINE_DEFAULT_TOLERANCE_MIN = 30;
const CAMERA_TIME_MACHINE_MAX_TOLERANCE_MIN = 60;
const CAMERA_BY_ID = new Map(CAMERA_CATALOG.map(cam => [cam.id, cam]));
const STRICT_ISO_VALIDATOR = isoDate();

/**
 * Creates the health & media route handler.
 *
 * @param {object} deps
 * @param {object} deps.db
 * @param {object|null} deps.cameraBufferWorker
 * @param {object} deps.tigrisArchiveStore
 * @param {() => boolean} deps.isShuttingDown
 * @param {() => object} [deps.getPollerHealth]
 */
export function createMediaRouteHandler({
  db,
  cameraBufferWorker,
  tigrisArchiveStore,
  isShuttingDown,
  getPollerHealth
}) {
  return async function handleMediaRoutes({ pathname, urlObj, req, res }) {
    // API Route: Health Check (<10ms) - Validates synchronous SQLite liveness
    if (pathname === '/api/health') {
      let dbHealthy = false;
      let journalMode = 'unknown';

      try {
        if (db && db.open && !isShuttingDown()) {
          const row = db.prepare('SELECT 1 as alive').get();
          dbHealthy = row && row.alive === 1;
          journalMode = db.pragma('journal_mode', { simple: true });
        }
      } catch {
        dbHealthy = false;
      }

      const statusCode = dbHealthy ? 200 : 503;
      sendJson(
        res,
        statusCode,
        {
          status: dbHealthy ? 'ok' : 'degraded',
          uptime: process.uptime(),
          timestamp: new Date().toISOString(),
          database: {
            connected: dbHealthy,
            journal_mode: journalMode
          },
          replication: {
            provider: Boolean(process.env.AWS_ACCESS_KEY_ID && process.env.BUCKET_NAME)
              ? 'litestream_tigris'
              : 'local_standalone'
          },
          ...(typeof getPollerHealth === 'function' ? { pollers: getPollerHealth() } : {})
        },
        { 'Cache-Control': 'no-store, no-cache, must-revalidate' }
      );
      return true;
    }

    // API Route: Latest staff-gauge board camera frame (Issue #54).
    // Serves only cameras listed in STAFF_GAUGE_CAMERA_MAP, from our own ring buffer (no hotlinking).
    const staffGaugeMatch = pathname.match(/^\/api\/staff-gauge-cameras\/([a-z0-9_]+)\/latest(\.jpg)?$/);
    if (staffGaugeMatch) {
      const cameraId = staffGaugeMatch[1];
      const wantsImage = Boolean(staffGaugeMatch[2]);
      const notFound = (message) => {
        sendJson(res, 404, { status: 'error', message }, { 'Cache-Control': 'no-store' });
      };

      if (!Object.prototype.hasOwnProperty.call(STAFF_GAUGE_CAMERA_MAP, cameraId) || !cameraBufferWorker) {
        notFound('Unknown staff gauge camera');
        return true;
      }

      try {
        const frame = cameraBufferWorker.getFrameNearestTo(
          cameraId,
          new Date().toISOString(),
          STAFF_GAUGE_MAX_FRAME_AGE_MS
        );
        if (!frame) {
          if (wantsImage) {
            notFound('No recent frame available for this camera');
          } else {
            // Expected state (camera offline / dark): 200 so browsers do not log a console error.
            const unavailablePayload = { status: 'unavailable', camera_id: cameraId };
            const unavailableValidation = validateStaffGaugeCameraPayload(unavailablePayload);
            if (!unavailableValidation.valid) {
              console.warn('[Contract Warning] /api/staff-gauge-cameras:', unavailableValidation.errors.join('; '));
            }
            sendJson(res, 200, unavailablePayload, { 'Cache-Control': 'no-cache' });
          }
          return true;
        }

        if (wantsImage) {
          const buf = fs.readFileSync(frame.filePath);
          res.writeHead(200, {
            'Content-Type': 'image/jpeg',
            'Content-Length': buf.length,
            'Cache-Control': 'no-cache'
          });
          res.end(buf);
          return true;
        }

        const mapping = STAFF_GAUGE_CAMERA_MAP[cameraId];
        const okPayload = {
          status: 'ok',
          camera_id: cameraId,
          station_id: mapping.station_id,
          captured_at: frame.timestamp,
          age_minutes: Math.max(0, Math.round((Date.now() - new Date(frame.timestamp).getTime()) / 60000)),
          image_url: `/api/staff-gauge-cameras/${cameraId}/latest.jpg`
        };
        const okValidation = validateStaffGaugeCameraPayload(okPayload);
        if (!okValidation.valid) {
          console.warn('[Contract Warning] /api/staff-gauge-cameras:', okValidation.errors.join('; '));
        }
        sendJson(res, 200, okPayload, { 'Cache-Control': 'no-cache' });
      } catch (err) {
        console.error('[API Staff Gauge Camera Error]', err.message);
        sendJson(res, 500, { status: 'error', message: 'Failed to retrieve camera frame' }, { 'Cache-Control': 'no-store' });
      }
      return true;
    }

    // API Route: 7-Day Buffered Camera Time-Machine (Issue #127, AMEND-S1)
    const cameraTimeMachineMatch = pathname.match(/^\/api\/cameras\/([^/]+)\/(nearest|index|frame)$/);
    if (cameraTimeMachineMatch) {
      let cameraId;
      try {
        cameraId = decodeURIComponent(cameraTimeMachineMatch[1]);
      } catch {
        sendJson(res, 400, { status: 'error', message: 'Invalid cameraId encoding' }, { 'Cache-Control': 'no-store' });
        return true;
      }
      const action = cameraTimeMachineMatch[2];

      if (!ALLOWED_CAMERA_IDS.has(cameraId)) {
        sendJson(res, 400, { status: 'error', message: 'Unknown or unrecognized cameraId' }, { 'Cache-Control': 'no-store' });
        return true;
      }
      if (!cameraBufferWorker) {
        sendJson(res, 503, { status: 'error', message: 'Camera buffer unavailable' }, { 'Cache-Control': 'no-store' });
        return true;
      }

      const resolvedUrl = urlObj || new URL(req?.url || pathname, 'http://localhost');
      const camMeta = CAMERA_BY_ID.get(cameraId);

      if (action === 'index') {
        try {
          const index = cameraBufferWorker.getCameraBufferIndex(cameraId);
          const payload = {
            status: 'ok',
            camera_id: cameraId,
            count: index.count,
            buffer_bounds: index.bufferBounds,
            timestamps: index.timestamps,
            frames: index.frames
          };
          const validation = validateApiCameraIndexPayload(payload);
          if (handleContractValidation(res, '/api/cameras/:cameraId/index', validation, { includeNoStore: true })) {
            return true;
          }
          if (!validation.valid) {
            console.warn('[Contract Warning] /api/cameras/:cameraId/index:', validation.errors.join('; '));
          }
          sendJson(res, 200, payload, { 'Cache-Control': 'public, max-age=60' });
        } catch (err) {
          console.error('[API Camera Index Error]', err.message);
          sendJson(res, 500, { status: 'error', message: 'Failed to read camera buffer index' }, { 'Cache-Control': 'no-store' });
        }
        return true;
      }

      if (action === 'frame') {
        const filename = resolvedUrl.searchParams.get('file');
        let resolvedFile;
        try {
          resolvedFile = cameraBufferWorker.resolveBufferedFrameFile(cameraId, filename);
        } catch (err) {
          sendJson(res, 400, { status: 'error', message: 'Invalid frame coordinates' }, { 'Cache-Control': 'no-store' });
          return true;
        }

        if (!resolvedFile) {
          sendJson(res, 404, { status: 'error', message: 'Buffered camera frame not found' }, { 'Cache-Control': 'no-store' });
          return true;
        }

        try {
          const buf = await fs.promises.readFile(resolvedFile);
          if (buf.length < 3 || buf[0] !== 0xFF || buf[1] !== 0xD8 || buf[2] !== 0xFF) {
            sendJson(res, 500, { status: 'error', message: 'Corrupt buffered frame' }, { 'Cache-Control': 'no-store' });
            return true;
          }
          res.writeHead(200, {
            'Content-Type': 'image/jpeg',
            'Content-Length': buf.length,
            'Cache-Control': 'public, max-age=604800, immutable'
          });
          res.end(req?.method === 'HEAD' ? undefined : buf);
        } catch (err) {
          console.error('[API Camera Frame Error]', err.message);
          sendJson(res, 500, { status: 'error', message: 'Failed to read buffered camera frame' }, { 'Cache-Control': 'no-store' });
        }
        return true;
      }

      // action === 'nearest'
      const rawAt = resolvedUrl.searchParams.get('at');
      if (!rawAt || !STRICT_ISO_VALIDATOR.validate(rawAt, 'at').valid) {
        sendJson(res, 400, { status: 'error', message: 'Invalid or missing ISO-8601 "at" timestamp' }, { 'Cache-Control': 'no-store' });
        return true;
      }
      const requestedDate = new Date(rawAt);
      const requestedIso = requestedDate.toISOString();

      let toleranceMin = CAMERA_TIME_MACHINE_DEFAULT_TOLERANCE_MIN;
      const rawTolerance = resolvedUrl.searchParams.get('tolerance_min');
      if (rawTolerance !== null && rawTolerance !== '') {
        const parsedTol = Number(rawTolerance);
        if (!Number.isFinite(parsedTol) || parsedTol < 0) {
          sendJson(res, 400, { status: 'error', message: 'Invalid tolerance_min parameter' }, { 'Cache-Control': 'no-store' });
          return true;
        }
        toleranceMin = Math.min(CAMERA_TIME_MACHINE_MAX_TOLERANCE_MIN, parsedTol);
      }

      try {
        const match = cameraBufferWorker.getNearestFrameWithNeighbors(
          cameraId,
          requestedIso,
          toleranceMin * 60 * 1000
        );

        let payload;
        if (match) {
          const deltaMinutes = Math.round((new Date(match.timestamp).getTime() - requestedDate.getTime()) / 60000);
          payload = {
            status: 'ok',
            camera_id: cameraId,
            camera_name: camMeta.name,
            requested_at: requestedIso,
            captured_at: match.timestamp,
            delta_minutes: deltaMinutes,
            is_daylight: Boolean(match.isDaylight),
            prev_timestamp: match.prevTimestamp,
            next_timestamp: match.nextTimestamp,
            buffer_bounds: match.bufferBounds,
            image_url: `/api/cameras/${cameraId}/frame?file=${encodeURIComponent(match.filename)}`,
            fov_description: camMeta.description,
            fov_look_for: camMeta.lookFor,
            attribution: 'thecfh.org'
          };
        } else {
          const index = cameraBufferWorker.getCameraBufferIndex(cameraId);
          let reason = 'no_frame_within_tolerance';
          if (index.count === 0) {
            reason = 'empty_buffer';
          } else {
            const reqMs = requestedDate.getTime();
            const earliestMs = Date.parse(index.bufferBounds.earliest);
            const latestMs = Date.parse(index.bufferBounds.latest);
            if (reqMs < earliestMs || reqMs > latestMs) {
              reason = 'outside_buffer_window';
            }
          }
          payload = {
            status: 'unavailable',
            camera_id: cameraId,
            camera_name: camMeta.name,
            requested_at: requestedIso,
            reason,
            buffer_bounds: index.bufferBounds,
            fov_description: camMeta.description,
            fov_look_for: camMeta.lookFor,
            attribution: 'thecfh.org'
          };
        }

        const validation = validateApiCameraNearestPayload(payload);
        if (handleContractValidation(res, '/api/cameras/:cameraId/nearest', validation, { includeNoStore: true })) {
          return true;
        }
        if (!validation.valid) {
          console.warn('[Contract Warning] /api/cameras/:cameraId/nearest:', validation.errors.join('; '));
        }

        sendJson(res, 200, payload, { 'Cache-Control': 'public, max-age=60' });
      } catch (err) {
        console.error('[API Camera Nearest Error]', err.message);
        sendJson(res, 500, { status: 'error', message: 'Failed to resolve nearest camera frame' }, { 'Cache-Control': 'no-store' });
      }
      return true;
    }

    // API Route: Archived Event Camera Frame Proxy (Issue #23) [RULE-SEC-02]
    const frameMatch = pathname.match(/^\/api\/events\/(\d+)\/frames\/([a-z0-9_]+)\/([a-zA-Z0-9._-]+\.jpg)$/);
    if (frameMatch) {
      try {
        const eventId = parseInt(frameMatch[1], 10);
        const cameraId = frameMatch[2];
        const filename = frameMatch[3];
        validateArchiveCoordinates(eventId, cameraId, filename);

        const frameBuf = await tigrisArchiveStore.fetchFrame(eventId, cameraId, filename);
        if (!frameBuf) {
          sendJson(res, 404, { status: 'error', message: 'Archived event frame not found' }, { 'Cache-Control': 'no-store' });
          return true;
        }

        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Content-Length': frameBuf.length,
          'Cache-Control': 'public, max-age=31536000, immutable'
        });
        res.end(frameBuf);
      } catch (err) {
        const isValidationErr = err.message && (err.message.includes('Security Violation') || err.message.includes('Invalid archive'));
        sendJson(
          res,
          isValidationErr ? 400 : 500,
          { status: 'error', message: isValidationErr ? 'Invalid frame coordinates' : 'Failed to retrieve archived frame' },
          { 'Cache-Control': 'no-store' }
        );
      }
      return true;
    }

    return false;
  };
}
