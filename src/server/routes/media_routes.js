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
import { validateArchiveCoordinates } from '../../js/api/tigris_archive.js';
import { validateStaffGaugeCameraPayload } from '../../js/contracts/staff_gauge_camera_schema.js';
import { sendJson } from './http_utils.js';

const STAFF_GAUGE_MAX_FRAME_AGE_MS = 3 * 60 * 60 * 1000;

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
  return async function handleMediaRoutes({ pathname, res }) {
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
