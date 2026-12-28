/**
 * Events, Root-Cause Trail, EA Warnings & Plain-Text Summary Routes (Issue #118)
 *
 * Handles:
 *   - GET /api/summary.md & /status.txt
 *   - GET /api/events/trail
 *   - GET /api/events
 *   - GET /api/warnings/weather
 *   - GET /api/warnings
 */

import {
  CANONICAL_CATCHMENT_IDS,
  PATCH_PROFILES,
  evaluateRoadNetwork
} from '../../js/hydro_engine.js';
import {
  validateApiEventsPayload,
  validateApiEventsTrailPayload,
  validateWeatherWarningsPayload
} from '../../js/contracts/index.js';
import { validateApiWarningsPayload } from '../../js/contracts/ea_warnings_schema.js';
import { formatPatchUpdateText } from '../../js/update_formatter.js';
import { getActiveTelemetryEvents } from '../../js/event_ledger.js';
import {
  getEAWarnings,
  getActiveEAWarningStatesMap
} from '../../js/ea_warning_manager.js';
import { getWeatherWarningsSnapshot } from '../../js/api/weather_warnings_ingest.js';
import { getForecastSnapshot } from '../../js/api/forecast_ingest.js';
import { parseSummaryWindow } from '../../js/time_window.js';
import { normalizeToIsoString } from '../telemetry_service.js';
import {
  buildWindowedEventsPayload,
  buildRootCauseTrailPayload
} from '../unified_timeline_service.js';
import { sendJson, handleContractValidation } from './http_utils.js';

/**
 * Creates the events, warnings, and summary route handler.
 *
 * @param {object} deps
 * @param {object} deps.db
 * @param {() => object} deps.getStoredTelemetry
 * @param {(stored?: object, dbInstance?: object, options?: object) => string} deps.renderSummaryMarkdown
 */
export function createEventsRouteHandler({
  db,
  getStoredTelemetry,
  renderSummaryMarkdown
}) {
  return async function handleEventsRoutes({ pathname, urlObj, res }) {
    // API Route: Live Plain-Text / Markdown Briefing & WhatsApp/SMS Patch Update [Issue #32, #85, #101]
    if (pathname === '/api/summary.md' || pathname === '/status.txt') {
      const stored = getStoredTelemetry();
      const windowParam = parseSummaryWindow(urlObj.searchParams.get('window')).preset;
      const rawPatch = urlObj.searchParams.get('patch')?.trim() || null;
      const patchId = (rawPatch && rawPatch !== 'all' && Object.hasOwn(PATCH_PROFILES, rawPatch)) ? rawPatch : null;
      const rawCatchment = urlObj.searchParams.get('catchment')?.trim()?.toLowerCase() || null;
      const catchmentId = (!patchId && rawCatchment && CANONICAL_CATCHMENT_IDS.includes(rawCatchment)) ? rawCatchment : null;
      const formatParam = urlObj.searchParams.get('format')?.trim()?.toLowerCase() || 'md';

      if (formatParam === 'update') {
        const nowMs = Date.now();
        const eventsView = buildWindowedEventsPayload(db, stored, {
          nowMs,
          window: windowParam,
          patch: patchId,
          catchment: catchmentId,
          min_severity: 2
        });
        const eaWarnings = getEAWarnings(db, { status: 'ACTIVE', limit: 100 });
        const activeEvents = getActiveTelemetryEvents(db, nowMs);
        const eaWarningStates = getActiveEAWarningStatesMap(db);
        const roadNetwork = evaluateRoadNetwork(stored?.measures || {}, activeEvents, {
          nowMs,
          eaWarnings: eaWarningStates,
          catchmentId: catchmentId || undefined
        });
        let weatherWarningsSnapshot = null;
        let forecastSnapshot = null;
        const isNonSomersetCatchment = Boolean(catchmentId && catchmentId !== 'somerset');
        try { weatherWarningsSnapshot = getWeatherWarningsSnapshot(db, { nowMs }); } catch { /* degrade */ }
        if (!isNonSomersetCatchment) {
          try { forecastSnapshot = getForecastSnapshot(db, { nowMs }); } catch { /* degrade */ }
        }
        const updateText = formatPatchUpdateText({
          nowMs,
          generatedAt: nowMs,
          latestEaReadingAt: normalizeToIsoString(stored?.latest_ea_reading_at),
          isTelemetryStale: eventsView.window_summary.is_telemetry_stale,
          window: windowParam,
          patchId,
          catchmentId,
          measures: stored?.measures || {},
          eaWarnings,
          weatherWarnings: weatherWarningsSnapshot?.warnings || [],
          forecast: forecastSnapshot,
          roads: roadNetwork.corridors_list || [],
          changedInWindow: eventsView.changed_in_window,
          openedInWindow: eventsView.opened_in_window,
          closedInWindow: eventsView.closed_in_window,
          stillActiveCarryover: eventsView.still_active_carryover,
          rainfall: eventsView._meta.rainfallSnapshot
        });
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'public, max-age=60, s-maxage=60, stale-while-revalidate=120'
        });
        res.end(updateText);
        return true;
      }

      const markdown = renderSummaryMarkdown(stored, db, {
        window: windowParam,
        patch: patchId,
        catchment: catchmentId
      });
      res.writeHead(200, {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=60, s-maxage=60, stale-while-revalidate=120'
      });
      res.end(markdown);
      return true;
    }

    // API Route: Root-Cause Upstream Context Trail (Milestone 13 — #101)
    if (pathname === '/api/events/trail' || pathname === '/api/events/trail/') {
      try {
        const trailPayload = buildRootCauseTrailPayload(db, {
          catchment: urlObj.searchParams.get('catchment'),
          station_id: urlObj.searchParams.get('station_id'),
          area: urlObj.searchParams.get('area'),
          hours: urlObj.searchParams.get('hours'),
          at: urlObj.searchParams.get('at')
        });
        const validation = validateApiEventsTrailPayload(trailPayload);
        if (handleContractValidation(res, '/api/events/trail', validation, { includeNoStore: true })) {
          return true;
        }
        sendJson(res, 200, trailPayload, { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
      } catch (err) {
        console.error('[API Events Trail Error]', err);
        sendJson(res, 500, { status: 'error', message: 'Failed to retrieve root-cause trail' });
      }
      return true;
    }

    // API Route: Canonical Telemetry Events Ledger (Phase 4) + Windowed Causal Changelog (Milestone 13 — #101)
    if (pathname === '/api/events' || pathname === '/api/events/') {
      try {
        const statusParam = urlObj.searchParams.get('status')?.trim()?.toUpperCase() || null;
        const stored = getStoredTelemetry();
        const built = buildWindowedEventsPayload(db, stored, {
          nowMs: Date.now(),
          window: urlObj.searchParams.get('window'),
          patch: urlObj.searchParams.get('patch'),
          catchment: urlObj.searchParams.get('catchment'),
          event_class: urlObj.searchParams.get('event_class'),
          min_severity: urlObj.searchParams.get('min_severity'),
          status: statusParam,
          asset_id: urlObj.searchParams.get('asset_id'),
          category: urlObj.searchParams.get('category'),
          limit: urlObj.searchParams.get('limit')
        });

        const { _meta, ...payload } = built;
        const validation = validateApiEventsPayload(payload);
        if (handleContractValidation(res, '/api/events', validation, { includeNoStore: true })) {
          return true;
        }

        const cacheHeader = (statusParam === 'CLOSED')
          ? 'public, max-age=300'
          : 'no-cache, no-store, must-revalidate';

        sendJson(res, 200, payload, { 'Cache-Control': cacheHeader });
      } catch (err) {
        console.error('[API Events Error]', err);
        sendJson(res, 500, { status: 'error', message: 'Failed to retrieve telemetry events' });
      }
      return true;
    }

    // API Route: Met Office NSWWS Weather Warnings (Issue #81)
    // Matched strictly before `/api/warnings` to avoid any route collision.
    if (pathname === '/api/warnings/weather' || pathname === '/api/warnings/weather/') {
      try {
        const payload = getWeatherWarningsSnapshot(db);
        const validation = validateWeatherWarningsPayload(payload);
        if (handleContractValidation(res, '/api/warnings/weather', validation, { includeNoStore: true })) {
          return true;
        }
        sendJson(res, 200, payload, {
          'Cache-Control': 'public, max-age=60'
        });
      } catch (err) {
        console.error('[API Weather Warnings Error]', err);
        sendJson(res, 500, { status: 'error', message: 'Failed to retrieve weather warnings' }, { 'Cache-Control': 'no-store' });
      }
      return true;
    }

    // API Route: Environment Agency Flood Alerts & Warnings (Issue #39)
    if (pathname === '/api/warnings' || pathname === '/api/warnings/') {
      try {
        const statusParam = urlObj.searchParams.get('status')?.trim()?.toUpperCase() || 'ACTIVE';
        const areaParam = urlObj.searchParams.get('area')?.trim() || null;
        const rawLimit = parseInt(urlObj.searchParams.get('limit'), 10);
        const limit = Math.min(100, Math.max(1, isNaN(rawLimit) ? 20 : rawLimit));

        const validStatuses = ['ACTIVE', 'CLOSED', 'ALL'];
        const status = validStatuses.includes(statusParam) ? statusParam : 'ACTIVE';

        const warnings = getEAWarnings(db, { status, area: areaParam, limit });

        // Link active road status to each warning's associated_roads
        const stored = getStoredTelemetry();
        const nowMs = Date.now();
        const activeEvents = getActiveTelemetryEvents(db, nowMs);
        const eaWarningStates = getActiveEAWarningStatesMap(db);
        const roadNetwork = evaluateRoadNetwork(stored.measures, activeEvents, { nowMs, eaWarnings: eaWarningStates });

        const enrichedWarnings = warnings.map(w => {
          const associated = Array.isArray(w.associated_roads) ? w.associated_roads : [];
          const correlatedRoads = associated.map(roadKey => {
            const corridor = roadNetwork?.corridors?.[roadKey];
            if (!corridor) return null;
            return {
              asset_id: corridor.asset_id,
              name: corridor.name,
              current_status: corridor.status,
              crown_elevation_mAOD: corridor.crown_elevation_mAOD,
              clearance_m: corridor.clearance_m
            };
          }).filter(Boolean);

          return {
            ...w,
            correlated_roads: correlatedRoads
          };
        });

        const payload = {
          status: 'ok',
          count: enrichedWarnings.length,
          warnings: enrichedWarnings
        };

        const validation = validateApiWarningsPayload(payload);
        if (!validation.valid) {
          console.warn('[Contract Warning] /api/warnings:', validation.errors.join('; '));
        }

        sendJson(res, 200, payload, {
          'Cache-Control': 'public, max-age=60, s-maxage=60, stale-while-revalidate=120'
        });
      } catch (err) {
        console.error('[API Warnings Error]', err);
        sendJson(res, 500, { status: 'error', message: 'Failed to retrieve flood warnings' });
      }
      return true;
    }

    return false;
  };
}
