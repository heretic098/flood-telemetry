/**
 * Core Telemetry, Topology, Rainfall, Soil-Groundwater, Catchment & History Routes (Issue #118)
 *
 * Handles:
 *   - GET /api/status
 *   - GET /api/topology
 *   - GET /api/rainfall
 *   - GET /api/forecast
 *   - GET /api/soil-groundwater
 *   - GET /api/catchments
 *   - GET /api/catchments/:id
 *   - GET /api/history
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  evaluateCatchmentGlobalRollup,
  evaluateTopologyNetwork,
  evaluateRoadNetwork,
  computeAllStationTrajectories,
  evaluateSensorIntegrity,
  STATION_REGISTRY,
  STATION_MAX_ON_RECORD,
  REFERENCE_GAUGES,
  RAINGAUGE_PROVENANCE,
  RAINGAUGE_REGISTRY,
  ASSET_DEFINITIONS
} from '../../js/hydro_engine.js';
import { getSowyCorroborationSnapshot } from '../../js/api/hydrology_flow_ingest.js';
import {
  validateApiStatusPayload,
  validateApiTopologyPayload,
  validateApiHistoryPayload,
  validateApiRainfallPayload,
  validateSoilGroundwaterContext,
  validateForecastPayload,
  resolveHistoryDownsampleSpec,
  downsampleReadingsMinMax
} from '../../js/contracts/index.js';
import { getSoilAndGroundwaterContext } from '../../js/cosmos_borehole_manager.js';
import { getActiveTelemetryEvents } from '../../js/event_ledger.js';
import {
  getEAWarningsSummary,
  getActiveEAWarningStatesMap
} from '../../js/ea_warning_manager.js';
import {
  getRainfallTelemetrySnapshot,
  getCatchmentSaturationSnapshot
} from '../../js/api/rainfall_ingest.js';
import { computeCatchmentWetness } from '../../js/api/headwater_baseflow_ingest.js';
import { getRadarTelemetrySnapshot } from '../../js/api/radar_ingest.js';
import {
  getForecastSnapshot,
  loadForecastPoints,
  FORECAST_PROVENANCE,
  FREEZING_RISK_TEMP_C
} from '../../js/api/forecast_ingest.js';
import {
  parseHistoryWindow,
  parseCustomHistoryWindow,
  parseRainfallWindow
} from '../../js/time_window.js';
import { normalizeToIsoString, MEASURE_IDS } from '../telemetry_service.js';
import { sendJson, handleContractValidation } from './http_utils.js';

/**
 * Creates the core telemetry route handler.
 *
 * @param {object} deps
 * @param {object} deps.db
 * @param {string} deps.publicDir
 * @param {object} deps.telemetryService
 */
const ALLOWED_MEASURE_ID_SET = new Set([
  ...MEASURE_IDS,
  ...Object.values(STATION_REGISTRY).flatMap((st) => [
    st?.measure_id,
    ...(Array.isArray(st?.alt_measure_ids) ? st.alt_measure_ids : [])
  ]),
  ...Object.values(REFERENCE_GAUGES).flatMap((st) => [
    st?.measure_id,
    ...(Array.isArray(st?.alt_measure_ids) ? st.alt_measure_ids : [])
  ])
].filter(Boolean));

function splitCsvParam(raw) {
  if (!raw || typeof raw !== 'string') return [];
  const seen = new Set();
  const out = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Resolves comma-separated `?station=` / `?station_id=` and `?measures=` / `?measure_id=`
 * query tokens strictly against allowlisted registries (`STATION_REGISTRY`, `REFERENCE_GAUGES`,
 * and canonical `MEASURE_IDS`) so JSON and CSV share one filter path with zero raw `LIKE`
 * wildcard fallback (Gate 3 AMEND-S2).
 */
export function resolveHistoryMeasureFilter({
  stationRaw = '',
  measureRaw = ''
} = {}) {
  const measureTokens = splitCsvParam(measureRaw);
  const stationTokens = splitCsvParam(stationRaw);

  if (measureTokens.length > 0) {
    const allowlisted = measureTokens.filter((id) => ALLOWED_MEASURE_ID_SET.has(id));
    if (allowlisted.length > 0) {
      return { scoped: true, measureIds: allowlisted, stationTokens, empty: false };
    }
    return { scoped: true, measureIds: [], stationTokens, empty: true };
  }

  if (stationTokens.length > 0) {
    const measureIds = [];
    for (const stId of stationTokens) {
      const reg = Object.hasOwn(STATION_REGISTRY, stId)
        ? STATION_REGISTRY[stId]
        : (Object.hasOwn(REFERENCE_GAUGES, stId) ? REFERENCE_GAUGES[stId] : null);
      if (reg) {
        if (reg.measure_id) measureIds.push(reg.measure_id);
        if (Array.isArray(reg.alt_measure_ids)) {
          for (const alt of reg.alt_measure_ids) {
            if (alt) measureIds.push(alt);
          }
        }
      } else {
        for (const knownMeasure of MEASURE_IDS) {
          if (knownMeasure.startsWith(`${stId}-`)) {
            measureIds.push(knownMeasure);
          }
        }
      }
    }
    const dedupIds = Array.from(new Set(measureIds));
    return {
      scoped: true,
      measureIds: dedupIds,
      stationTokens,
      empty: dedupIds.length === 0
    };
  }

  return { scoped: false, measureIds: [], stationTokens: [], empty: false };
}

export function createTelemetryRouteHandler({
  db,
  publicDir,
  telemetryService
}) {
  const {
    catchmentsDir,
    topologyNetworkConfig,
    getCatchmentConfig,
    getStoredTelemetry,
    computeStationFlatlineHours,
    getTidalIntelligenceMemoized,
    getWaveLagMemoized,
    syncAllTelemetry,
    maybeTriggerIncompleteSync
  } = telemetryService;

  function resolveCatchmentRequest(rawCatchment, availableCatchments) {
    if (rawCatchment === null || rawCatchment === undefined || rawCatchment.trim() === '') {
      return 'somerset';
    }
    const cleanId = rawCatchment.trim().toLowerCase();
    const knownIds = new Set(
      (Array.isArray(availableCatchments) ? availableCatchments : []).map(c => String(c.id || '').toLowerCase())
    );
    knownIds.add('somerset');
    if (!knownIds.has(cleanId)) {
      return null;
    }
    return cleanId;
  }

  return async function handleTelemetryRoutes({ req, res, pathname, urlObj, availableCatchments }) {
    // API Route: Topology schematic payload
    if (pathname === '/api/topology' || pathname === '/api/topology/') {
      const requestedCatchmentId = resolveCatchmentRequest(urlObj.searchParams.get('catchment'), availableCatchments);
      if (!requestedCatchmentId) {
        const rawId = urlObj.searchParams.get('catchment') || '';
        sendJson(res, 404, { status: 'error', message: `Catchment '${rawId}' not found` });
        return true;
      }

      const stored = getStoredTelemetry();
      const nowMs = Date.now();
      const isSomerset = requestedCatchmentId === 'somerset';
      const catchmentConfig = !isSomerset && typeof getCatchmentConfig === 'function'
        ? getCatchmentConfig(requestedCatchmentId)
        : null;
      const targetTopologyConfig = isSomerset
        ? topologyNetworkConfig
        : (catchmentConfig?.topology || null);

      if (!targetTopologyConfig) {
        sendJson(res, 404, { status: 'error', message: `Topology config for catchment '${requestedCatchmentId}' not found` });
        return true;
      }

      const sowyCorroboration = isSomerset ? getSowyCorroborationSnapshot(db, { nowMs }) : null;
      const sensorIntegrity = evaluateSensorIntegrity(stored.measures, { nowMs });
      const topologyPayload = evaluateTopologyNetwork(stored.measures, targetTopologyConfig, {
        nowMs,
        sowyCorroboration,
        sensorIntegrity
      });
      const stationFlatlineHours = computeStationFlatlineHours(stored.measures, db, {
        nowMs,
        dbSyncedAt: stored.db_synced_at
      });

      if (isSomerset) {
        const tidalIntelligence = getTidalIntelligenceMemoized({ nowMs, stored });
        const catchmentSaturation = getCatchmentSaturationSnapshot(db, { nowMs, measures: stored.measures });
        const catchmentWetness = computeCatchmentWetness(db, { includeSeries: false, now: new Date(nowMs) });
        const trajectorySummary = computeAllStationTrajectories(stored.measures, { nowMs, sensorIntegrity });
        topologyPayload.station_flatline_hours = stationFlatlineHours;
        topologyPayload.tidal_intelligence = tidalIntelligence;
        topologyPayload.catchment_saturation = catchmentSaturation;
        topologyPayload.catchment_wetness = catchmentWetness;
        topologyPayload.sowy_corroboration = sowyCorroboration;
        topologyPayload.sensor_integrity = sensorIntegrity;
        topologyPayload.wave_lag = getWaveLagMemoized({
          nowMs,
          stored,
          tidalIntelligence,
          catchmentSaturation,
          trajectories: trajectorySummary.stations
        });
      } else {
        const catchmentNodeIds = new Set((topologyPayload.nodes || []).map(n => n.id));
        const scopedFlatline = {};
        for (const [stId, hrs] of Object.entries(stationFlatlineHours || {})) {
          if (catchmentNodeIds.has(stId)) scopedFlatline[stId] = hrs;
        }
        const scopedAnomalies = {};
        for (const [stId, anom] of Object.entries(sensorIntegrity?.anomalies || {})) {
          if (catchmentNodeIds.has(stId)) scopedAnomalies[stId] = anom;
        }
        const scopedTrajectories = {};
        for (const [stId, traj] of Object.entries(topologyPayload.trajectories || {})) {
          if (catchmentNodeIds.has(stId)) scopedTrajectories[stId] = traj;
        }
        topologyPayload.trajectories = scopedTrajectories;
        topologyPayload.station_flatline_hours = scopedFlatline;
        topologyPayload.tidal_intelligence = null;
        topologyPayload.catchment_saturation = null;
        topologyPayload.catchment_wetness = null;
        topologyPayload.sowy_corroboration = null;
        topologyPayload.wave_lag = null;
        topologyPayload.sensor_integrity = { anomalies: scopedAnomalies, upstream_references: {} };
        delete topologyPayload.huish_cutoff_margin;
        delete topologyPayload.monks_clyse_headroom;
      }

      const topologyValidation = validateApiTopologyPayload(topologyPayload);
      if (handleContractValidation(res, '/api/topology', topologyValidation)) {
        return true;
      }

      sendJson(res, 200, topologyPayload, { 'Cache-Control': 'public, max-age=300' });
      return true;
    }

    // API Route: Catchment & Station Rainfall Telemetry (Issue #65)
    if (pathname === '/api/rainfall' || pathname === '/api/rainfall/') {
      try {
        const nowMs = Date.now();
        const stored = getStoredTelemetry();
        const rainWindow = parseRainfallWindow(urlObj.searchParams.get('period'), { nowMs });
        const snapshot = getRainfallTelemetrySnapshot(db, {
          nowMs,
          period: rainWindow.period,
          measures: stored.measures
        });
        const radarSnapshot = getRadarTelemetrySnapshot(db, { nowMs, period: snapshot.period });

        const rainfallPayload = {
          status: 'ok',
          source: 'sqlite',
          period: snapshot.period,
          bucket_minutes: snapshot.bucket_minutes,
          bucket_label: snapshot.bucket_label,
          archive_coverage_hours: snapshot.archive_coverage_hours,
          is_partial_archive: snapshot.is_partial_archive,
          earliest_rainfall_reading_at: snapshot.earliest_rainfall_reading_at,
          updated_at: snapshot.updated_at,
          latest_rainfall_reading_at: snapshot.latest_rainfall_reading_at,
          provenance: RAINGAUGE_PROVENANCE,
          rainfall_summary: snapshot.rainfall_summary,
          catchment_saturation: snapshot.catchment_saturation,
          catchment_wetness: computeCatchmentWetness(db, { includeSeries: true, now: new Date(nowMs) }),
          catchments: snapshot.catchments,
          stations: snapshot.stations,
          gauge_history_30d: snapshot.gauge_history_30d,
          gauge_history_90d_weekly: snapshot.gauge_history_90d_weekly,
          gauge_period_totals: snapshot.gauge_period_totals,
          radar: radarSnapshot,
          soil_groundwater_context: getSoilAndGroundwaterContext(db, { nowMs }),
          forecast: null
        };

        const rainfallValidation = validateApiRainfallPayload(rainfallPayload);
        if (handleContractValidation(res, '/api/rainfall', rainfallValidation, { includeNoStore: true })) {
          return true;
        }

        sendJson(res, 200, rainfallPayload, {
          'Cache-Control': 'public, max-age=60, s-maxage=60, stale-while-revalidate=120'
        });
      } catch (err) {
        console.error('[API Rainfall Error]', err);
        sendJson(res, 500, { status: 'error', message: 'Failed to retrieve rainfall telemetry' }, { 'Cache-Control': 'no-store' });
      }
      return true;
    }

    // API Route: Met Office Global Spot 16-Point 48h Forecast (Issue #82)
    if (pathname === '/api/forecast' || pathname === '/api/forecast/') {
      try {
        const nowMs = Date.now();
        const snapshot = getForecastSnapshot(db, { nowMs });
        const forecastPayload = snapshot || {
          status: 'unavailable',
          catchment_id: 'somerset',
          provenance: FORECAST_PROVENANCE,
          generated_at: new Date(nowMs).toISOString(),
          model_run_time: null,
          fetched_at: null,
          prior_model_run_time: null,
          run_age_hours: null,
          stale: false,
          partial: false,
          partial_24h: false,
          partial_48h: false,
          freezing_risk_temp_c: FREEZING_RISK_TEMP_C,
          point_count: 0,
          points: loadForecastPoints().points,
          basin: null,
          zones: null,
          dunball_estuary: null
        };
        const validation = validateForecastPayload(forecastPayload);
        if (handleContractValidation(res, '/api/forecast', validation, { includeNoStore: true })) {
          return true;
        }
        sendJson(res, 200, forecastPayload, {
          'Cache-Control': 'public, max-age=300'
        });
      } catch (err) {
        console.error('[API Forecast Error]', err);
        sendJson(res, 500, { status: 'error', message: 'Failed to retrieve weather forecast' }, { 'Cache-Control': 'no-store' });
      }
      return true;
    }

    // API Route: UKCEH COSMOS-UK Soil Moisture & EA Dorset Chalk Boreholes Context (Issue #96)
    if (pathname === '/api/soil-groundwater' || pathname === '/api/soil-groundwater/') {
      try {
        const nowMs = Date.now();
        const contextPayload = getSoilAndGroundwaterContext(db, { nowMs });
        const validation = validateSoilGroundwaterContext(contextPayload);
        if (handleContractValidation(res, '/api/soil-groundwater', validation, { includeNoStore: true })) {
          return true;
        }
        sendJson(res, 200, contextPayload, {
          'Cache-Control': 'public, max-age=300, s-maxage=300, stale-while-revalidate=600'
        });
      } catch (err) {
        console.error('[API Soil-Groundwater Error]', err);
        sendJson(res, 500, { status: 'error', message: 'Failed to retrieve soil and groundwater context' }, { 'Cache-Control': 'no-store' });
      }
      return true;
    }

    // API Route: List catchments
    if (pathname === '/api/catchments' || pathname === '/api/catchments/') {
      sendJson(res, 200, { status: 'ok', catchments: availableCatchments }, { 'Cache-Control': 'no-cache' });
      return true;
    }

    // API Route: Return specific catchment config
    if (pathname.startsWith('/api/catchments/')) {
      const rawId = pathname.substring('/api/catchments/'.length).split('/')[0];
      const catchmentId = rawId.toLowerCase();

      const configFile = path.resolve(path.join(catchmentsDir, `${catchmentId}.json`));
      let configData = null;

      if (configFile.startsWith(catchmentsDir + path.sep) && fs.existsSync(configFile)) {
        try {
          configData = fs.readFileSync(configFile, 'utf8');
        } catch (err) {
          console.error(`[API Error] Failed to read config for ${catchmentId}:`, err);
        }
      } else if (catchmentId === 'somerset') {
        const fallbackFile = path.resolve(path.join(catchmentsDir, 'somerset.json'));
        if (fs.existsSync(fallbackFile)) {
          try {
            configData = fs.readFileSync(fallbackFile, 'utf8');
          } catch (err) {
            console.error('[API Error] Failed to read somerset.json:', err);
          }
        }
      }

      if (configData) {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-cache'
        });
        res.end(configData);
      } else {
        sendJson(res, 404, { status: 'error', message: `Catchment config '${catchmentId}' not found` });
      }
      return true;
    }

    // API Route: Historical telemetry (JSON default, or CSV via ?format=csv [Issue #113, #116, #119])
    if (pathname.startsWith('/api/history')) {
      try {
        const rawFrom = urlObj.searchParams.get('from');
        const rawTo = urlObj.searchParams.get('to');
        const hasCustomParams = rawFrom !== null || rawTo !== null;

        let historyWindow;
        let isCustom = false;
        if (hasCustomParams) {
          const customWin = parseCustomHistoryWindow(rawFrom, rawTo);
          if (!customWin.valid) {
            sendJson(res, 400, { status: 'error', message: customWin.error }, { 'Cache-Control': 'no-store' });
            return true;
          }
          historyWindow = customWin;
          isCustom = true;
        } else {
          historyWindow = parseHistoryWindow(urlObj.searchParams.get('range'), {
            defaultPreset: '30d'
          });
        }

        const range = historyWindow.preset;
        const days = historyWindow.days;
        const sinceTime = historyWindow.fromIso;
        const untilTime = historyWindow.toIso;
        const format = (urlObj.searchParams.get('format') || 'json').toLowerCase().trim();
        const isCsv = format === 'csv';
        const stationRaw = (urlObj.searchParams.get('station_id') || urlObj.searchParams.get('station') || '').trim();
        const measureRaw = (urlObj.searchParams.get('measure_id') || urlObj.searchParams.get('measures') || '').trim();
        const downsampleParam = urlObj.searchParams.get('downsample');

        const filter = resolveHistoryMeasureFilter({
          stationRaw,
          measureRaw
        });

        let rows = [];
        if (!filter.empty) {
          let sql;
          const params = [];
          if (isCustom) {
            // Query with +/- 1s slack on the indexed date_time column so Z vs .000Z string
            // comparison never drops boundary points, then enforce exact ms bounds in JS.
            sql = 'SELECT measure_id, date_time, value FROM historical_telemetry WHERE date_time >= ? AND date_time <= ?';
            params.push(
              new Date(historyWindow.fromMs - 1000).toISOString(),
              new Date(historyWindow.toMs + 1000).toISOString()
            );
          } else {
            sql = 'SELECT measure_id, date_time, value FROM historical_telemetry WHERE date_time >= ?';
            params.push(sinceTime);
          }

          if (filter.measureIds.length > 0) {
            sql += ` AND measure_id IN (${filter.measureIds.map(() => '?').join(', ')})`;
            params.push(...filter.measureIds);
          }
          sql += ' ORDER BY date_time DESC';
          rows = db.prepare(sql).all(...params);

          if (isCustom) {
            rows = rows.filter((r) => {
              const ms = Date.parse(r.date_time);
              return Number.isFinite(ms) && ms >= historyWindow.fromMs && ms <= historyWindow.toMs;
            });
          }
        }

        if (isCsv) {
          const sanitizeCsvCell = (val) => {
            if (val === null || val === undefined) return '';
            let sCell = String(val);
            if (/^[\s]*[=+\-@\t\r]/.test(sCell)) {
              sCell = `'${sCell}`;
            }
            if (/[",\r\n]/.test(sCell)) {
              return `"${sCell.replace(/"/g, '""')}"`;
            }
            return sCell;
          };

          const windowComment = isCustom
            ? `# Window: custom (${sinceTime} to ${untilTime}) | Stage-only observational telemetry (no volumetric discharge)`
            : `# Window: ${range} (since ${sinceTime}) | Stage-only observational telemetry (no volumetric discharge)`;
          const lines = [
            '# Somerset Flood Telemetry Historical Stage Export (Open Government Licence v3.0 - Environment Agency)',
            windowComment,
            'timestamp_utc,station_id,measure_id,stage_raw,stage_mAOD,unit'
          ];

          for (const r of rows) {
            const stId = String(r.measure_id || '').split('-')[0];
            const stReg = STATION_REGISTRY[stId] || REFERENCE_GAUGES[stId] || null;
            const rawVal = typeof r.value === 'number' && Number.isFinite(r.value) ? r.value : null;
            const isMeasureMaod = typeof r.measure_id === 'string' && r.measure_id.endsWith('-mAOD');
            const isRel = stReg
              ? (stReg.datum_offset_mAOD === null || Boolean(stReg.is_relative_datum))
              : !isMeasureMaod;
            const datumOffset = stReg ? (Number(stReg.datum_offset_mAOD) || 0) : 0;
            const maodVal = (rawVal !== null && !isRel)
              ? Number((rawVal + datumOffset).toFixed(3))
              : '';
            const unit = isRel ? (stReg?.stage_unit || 'm') : 'mAOD';
            lines.push([
              sanitizeCsvCell(r.date_time),
              sanitizeCsvCell(stId),
              sanitizeCsvCell(r.measure_id),
              rawVal !== null ? rawVal.toFixed(3) : '',
              maodVal !== '' ? maodVal.toFixed(3) : '',
              sanitizeCsvCell(unit)
            ].join(','));
          }

          const safeFileTag = (stationRaw || measureRaw || 'all_stations').replace(/[^a-zA-Z0-9_-]/g, '_');
          const fileRangeTag = isCustom
            ? `${sinceTime.slice(0, 10)}_to_${untilTime.slice(0, 10)}`
            : range;
          const csvBody = `${lines.join('\r\n')}\r\n`;
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="somerset-flood-${safeFileTag}-${fileRangeTag}.csv"`,
            'Cache-Control': 'public, max-age=300, s-maxage=300'
          });
          res.end(req.method === 'HEAD' ? undefined : csvBody);
          return true;
        }

        const boundsRow = db.prepare(
          'SELECT MIN(date_time) AS earliest, MAX(date_time) AS latest FROM historical_telemetry'
        ).get();
        const archiveBounds = {
          earliest: boundsRow?.earliest || null,
          latest: boundsRow?.latest || null
        };

        const rawMeasures = {};
        for (const r of rows) {
          if (!rawMeasures[r.measure_id]) {
            rawMeasures[r.measure_id] = [];
          }
          rawMeasures[r.measure_id].push({ dateTime: r.date_time, value: r.value });
        }

        const downsampleSpec = resolveHistoryDownsampleSpec(downsampleParam, {
          days,
          isScoped: filter.scoped,
          isCsv: false,
          isCustom
        });

        let measures = rawMeasures;
        let totalRecords = rows.length;
        if (downsampleSpec.downsampled && downsampleSpec.bucketMs > 0) {
          measures = {};
          totalRecords = 0;
          for (const [mId, readings] of Object.entries(rawMeasures)) {
            const downsampledSeries = downsampleReadingsMinMax(readings, downsampleSpec.bucketMs);
            measures[mId] = downsampledSeries;
            totalRecords += downsampledSeries.length;
          }
        }

        const historyPayload = {
          status: 'ok',
          range,
          days,
          since: sinceTime,
          until: untilTime,
          ...(isCustom ? { from: sinceTime, to: untilTime } : {}),
          archive_bounds: archiveBounds,
          resolution: downsampleSpec.resolution,
          downsampled: downsampleSpec.downsampled,
          total_records: totalRecords,
          measures
        };

        const historyValidation = validateApiHistoryPayload(historyPayload);
        if (handleContractValidation(res, '/api/history', historyValidation)) {
          return true;
        }

        sendJson(res, 200, historyPayload, { 'Cache-Control': 'public, max-age=300, s-maxage=300' });
      } catch (err) {
        console.error('[API History Error]', err);
        sendJson(res, 500, { status: 'error', message: 'Failed to retrieve historical telemetry' });
      }
      return true;
    }

    // API Route: Status with all 7 UI/UX Status Tokens & Weir Math
    if (pathname.startsWith('/api/status')) {
      const requestedCatchmentId = resolveCatchmentRequest(urlObj.searchParams.get('catchment'), availableCatchments);
      if (!requestedCatchmentId) {
        const rawId = urlObj.searchParams.get('catchment') || '';
        sendJson(res, 404, { status: 'error', message: `Catchment '${rawId}' not found` });
        return true;
      }

      let stored = getStoredTelemetry();
      const storedMeasureCount = Object.keys(stored.measures).length;

      if (storedMeasureCount === 0 || (typeof req.url === 'string' && req.url.includes('refresh=true'))) {
        await syncAllTelemetry();
        stored = getStoredTelemetry();
      } else {
        maybeTriggerIncompleteSync(storedMeasureCount);
      }

      const nowMs = Date.now();
      const isSomerset = requestedCatchmentId === 'somerset';
      const catchmentConfig = typeof getCatchmentConfig === 'function'
        ? getCatchmentConfig(requestedCatchmentId)
        : null;
      const tidalIntelligence = isSomerset ? getTidalIntelligenceMemoized({ nowMs, stored }) : null;

      const measures = stored.measures;
      const eaWarningsSummary = Array.isArray(catchmentConfig?.ea_flood_areas)
        ? getEAWarningsSummary(db, { targetAreas: catchmentConfig.ea_flood_areas })
        : getEAWarningsSummary(db);
      const { isTideLocked, globalStatus: globalStat } = evaluateCatchmentGlobalRollup(
        measures,
        catchmentConfig,
        { nowMs, tidalIntelligence, eaWarningsSummary }
      );

      // Source active sessions directly from canonical telemetry_events ledger [RULE-ENT-01]
      const allActiveEvents = getActiveTelemetryEvents(db, nowMs);
      const SOMERSET_SCOPE_IDS = new Set([
        'tone', 'parrett', 'yeo_isle', 'sowy_ksd', 'tributaries', 'estuary', 'somerset'
      ]);
      const activeEvents = allActiveEvents.filter((ev) => {
        const cId = ev.catchment_id
          || ASSET_DEFINITIONS[ev.asset_id]?.catchment_id
          || STATION_REGISTRY[ev.asset_id]?.catchment
          || 'somerset';
        return isSomerset ? SOMERSET_SCOPE_IDS.has(cId) : cId === requestedCatchmentId;
      });

      // Evaluate highway passability across monitored corridors [Issue #12, Issue #39, #87]
      const eaWarningStates = getActiveEAWarningStatesMap(db);
      const roadNetwork = evaluateRoadNetwork(measures, activeEvents, {
        nowMs,
        eaWarnings: eaWarningStates,
        catchmentId: requestedCatchmentId
      });
      const rainfallSnapshot = getRainfallTelemetrySnapshot(db, {
        nowMs,
        measures: stored.measures,
        summaryZones: isSomerset ? undefined : [requestedCatchmentId]
      });
      const sowyCorroboration = isSomerset ? getSowyCorroborationSnapshot(db, { nowMs }) : null;
      const fullSensorIntegrity = evaluateSensorIntegrity(measures, { nowMs });
      const fullTrajectories = computeAllStationTrajectories(measures, { nowMs, sensorIntegrity: fullSensorIntegrity });
      const fullFlatlineHours = computeStationFlatlineHours(stored.measures, db, {
        nowMs,
        dbSyncedAt: stored.db_synced_at
      });

      let scopedMeasures = stored.measures;
      let scopedMeasuresSummary = stored.measures_summary;
      let scopedStationRecords = STATION_MAX_ON_RECORD;
      let scopedTrajectories = fullTrajectories.stations;
      let scopedSensorIntegrity = fullSensorIntegrity;
      let scopedFlatlineHours = fullFlatlineHours;

      if (!isSomerset) {
        const catchmentStationIds = new Set();
        for (const sys of Object.values(catchmentConfig?.systems || {})) {
          for (const stId of sys?.stations || []) catchmentStationIds.add(stId);
        }
        const allowedMeasureIds = new Set();
        for (const stId of catchmentStationIds) {
          const reg = STATION_REGISTRY[stId];
          if (reg?.measure_id) allowedMeasureIds.add(reg.measure_id);
          if (Array.isArray(reg?.alt_measure_ids)) {
            for (const altId of reg.alt_measure_ids) allowedMeasureIds.add(altId);
          }
        }
        for (const rg of Object.values(RAINGAUGE_REGISTRY)) {
          if (rg?.catchment === requestedCatchmentId && rg?.measure_id) {
            allowedMeasureIds.add(rg.measure_id);
          }
        }

        scopedMeasures = {};
        for (const [mId, series] of Object.entries(stored.measures || {})) {
          if (allowedMeasureIds.has(mId)) scopedMeasures[mId] = series;
        }
        scopedMeasuresSummary = {};
        for (const [mId, ts] of Object.entries(stored.measures_summary || {})) {
          if (allowedMeasureIds.has(mId)) scopedMeasuresSummary[mId] = ts;
        }
        scopedStationRecords = {};
        for (const stId of catchmentStationIds) {
          if (Object.prototype.hasOwnProperty.call(STATION_MAX_ON_RECORD, stId)) {
            scopedStationRecords[stId] = STATION_MAX_ON_RECORD[stId];
          }
        }
        scopedTrajectories = {};
        for (const stId of catchmentStationIds) {
          if (fullTrajectories.stations?.[stId]) {
            scopedTrajectories[stId] = fullTrajectories.stations[stId];
          }
        }
        const scopedAnomalies = {};
        for (const [stId, anom] of Object.entries(fullSensorIntegrity?.anomalies || {})) {
          if (catchmentStationIds.has(stId)) scopedAnomalies[stId] = anom;
        }
        scopedSensorIntegrity = { anomalies: scopedAnomalies, upstream_references: {} };
        scopedFlatlineHours = {};
        for (const [stId, hrs] of Object.entries(fullFlatlineHours || {})) {
          if (catchmentStationIds.has(stId)) scopedFlatlineHours[stId] = hrs;
        }
      }

      const statusPayload = {
        status: 'ok',
        catchment_id: requestedCatchmentId,
        source: 'sqlite',
        system_timestamps: {
          client_poll_at: new Date(nowMs).toISOString(),
          db_synced_at: normalizeToIsoString(stored.db_synced_at),
          latest_ea_reading_at: normalizeToIsoString(stored.latest_ea_reading_at)
        },
        global_status: {
          counter_pill: globalStat.counterPill,
          banner_text: globalStat.bannerText,
          top_severity: globalStat.topSeverity,
          is_tide_locked: isTideLocked
        },
        active_events: activeEvents,
        ea_warnings: eaWarningsSummary,
        rainfall_summary: rainfallSnapshot.rainfall_summary,
        catchment_saturation: isSomerset ? rainfallSnapshot.catchment_saturation : null,
        catchment_wetness: isSomerset ? computeCatchmentWetness(db, { includeSeries: false, now: new Date(nowMs) }) : null,
        soil_groundwater_context: isSomerset ? getSoilAndGroundwaterContext(db, { nowMs }) : null,
        tidal_intelligence: tidalIntelligence,
        trajectories: scopedTrajectories,
        ...(isSomerset ? {
          huish_cutoff_margin: fullTrajectories.huish_cutoff_margin,
          monks_clyse_headroom: fullTrajectories.monks_clyse_headroom
        } : {}),
        sowy_corroboration: sowyCorroboration,
        sensor_integrity: scopedSensorIntegrity,
        station_records: scopedStationRecords,
        wave_lag: isSomerset
          ? getWaveLagMemoized({
              nowMs,
              stored,
              tidalIntelligence,
              catchmentSaturation: rainfallSnapshot.catchment_saturation,
              trajectories: fullTrajectories.stations
            })
          : null,
        roads: roadNetwork,
        road_corridors: roadNetwork.corridors_list,
        station_flatline_hours: scopedFlatlineHours,
        measures_summary: scopedMeasuresSummary,
        measures: scopedMeasures
      };

      const statusValidation = validateApiStatusPayload(statusPayload);
      if (handleContractValidation(res, '/api/status', statusValidation)) {
        return true;
      }

      sendJson(res, 200, statusPayload, {
        'Cache-Control': 'public, max-age=60, s-maxage=60, stale-while-revalidate=120'
      });
      return true;
    }

    return false;
  };
}
