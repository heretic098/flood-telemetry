/**
 * Declarative Hydrological Network Topology Evaluation [RULE-SSOT-01, RULE-PAR-01]
 */

import topologyNetworkJson from "../config/topology_network.json" with { type: "json" };
import {
  STATION_REGISTRY,
  ASSET_DEFINITIONS,
  HYDRO_THRESHOLDS,
  sanitizeStageValue,
  getActiveCrestHeight,
  extractStationStage,
  extractStationLocalStage,
  evaluateSensorIntegrity,
  evaluateStationFreshness,
  getStationReadingsFromMeasures
} from "./registry.js";
import { evaluateSowyChannel } from "./structures.js";
import {
  extractReadingMeta,
  computeStageRates,
  computeTrajectoryMetrics,
  computeAllStationTrajectories
} from "./trajectories.js";

/**
 * Declarative Somerset Hydrological Network Topology Configuration [RULE-SSOT-01, RULE-PAR-01]
 * Sourced directly from src/js/config/topology_network.json (zero 1:1 duplication).
 */
export const TOPOLOGY_NETWORK_CONFIG = topologyNetworkJson;

/**
 * Resolves a dotted threshold reference (e.g. "HOOKBRIDGE.CREST_MAOD" or "52120.RIVER_CUTOFF_MAOD")
 * against the canonical HYDRO_THRESHOLDS registry.
 */
export function resolveThresholdRef(ref, thresholds = HYDRO_THRESHOLDS) {
  if (!ref || typeof ref !== 'string') return undefined;
  const parts = ref.split('.');
  let current = thresholds;
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return undefined;
    }
    current = current[part];
  }
  return typeof current === 'number' ? current : undefined;
}

/**
 * Builds a single base topology node record from a declarative node definition and STATION_REGISTRY.
 */
export function buildDefaultTopologyNode(nodeDef, registry = STATION_REGISTRY) {
  const reg = registry[nodeDef.id] || {};
  const isRelativeDatum = reg.datum_offset_mAOD === null || Boolean(reg.is_relative_datum);
  const node = {
    id: nodeDef.id,
    name: nodeDef.name,
    river: nodeDef.river,
    catchment: nodeDef.catchment,
    node_type: nodeDef.node_type,
    stage_mAOD: isRelativeDatum ? null : reg.fallback_stage_mAOD
  };
  if (isRelativeDatum) {
    node.datum_offset_mAOD = null;
    node.is_relative_datum = true;
    node.stage_local = reg.fallback_stage_local_m ?? null;
    node.unit = reg.stage_unit || 'm';
    node.alert_level_local = reg.alert_level_local_m ?? null;
    node.alert_level_mAOD = null;
  } else if (reg.datum_offset_mAOD !== undefined) {
    node.datum_offset_mAOD = reg.datum_offset_mAOD;
  }
  if (reg.ground_elevation_mAOD !== undefined) {
    node.ground_elevation_mAOD = reg.ground_elevation_mAOD;
  }
  if (reg.crest_elevation_mAOD !== undefined && nodeDef.node_type !== 'polder_basin') {
    node.crest_elevation_mAOD = reg.crest_elevation_mAOD;
  }
  if (reg.sill_elevation_mAOD !== undefined) {
    node.sill_elevation_mAOD = reg.sill_elevation_mAOD;
  }
  if (nodeDef.status_rule?.type === 'tidal_estuary') {
    const inlandReg = registry[nodeDef.status_rule.inland_node_id];
    node.inland_stage_mAOD = inlandReg?.fallback_stage_mAOD;
    node.is_tide_locked = false;
  }
  if (nodeDef.status_rule?.type === 'tidal_inland') {
    const seaReg = registry[nodeDef.status_rule.sea_node_id];
    node.sea_stage_mAOD = seaReg?.fallback_stage_mAOD;
    node.is_tide_locked = false;
  }
  if (!isRelativeDatum && reg.alert_level_mAOD !== undefined) {
    node.alert_level_mAOD = reg.alert_level_mAOD;
  }
  if (reg.crest_elevation_mAOD !== undefined && nodeDef.node_type === 'polder_basin') {
    node.crest_elevation_mAOD = reg.crest_elevation_mAOD;
  }
  node.status = nodeDef.default_status || 'SECURE';
  if (nodeDef.downstream_node_id !== undefined) {
    node.downstream_node_id = nodeDef.downstream_node_id;
  }
  if (nodeDef.diverts_to_node_id !== undefined) {
    node.diverts_to_node_id = nodeDef.diverts_to_node_id;
  }
  if (nodeDef.upstream_tributaries !== undefined) {
    node.upstream_tributaries = [...nodeDef.upstream_tributaries];
  }
  if (nodeDef.has_sparkline !== undefined) {
    node.has_sparkline = nodeDef.has_sparkline;
  }
  if (nodeDef.govuk_link !== undefined) {
    node.govuk_link = nodeDef.govuk_link;
  }
  if (nodeDef.ea_link !== undefined) {
    node.ea_link = nodeDef.ea_link;
  }
  node.provenance = reg.provenance || null;
  return node;
}

/**
 * Default topology node fallbacks derived from TOPOLOGY_NETWORK_CONFIG & STATION_REGISTRY [RULE-SSOT-01]
 */
export const DEFAULT_TOPOLOGY_NODES = TOPOLOGY_NETWORK_CONFIG.nodes.map(nodeDef =>
  buildDefaultTopologyNode(nodeDef, STATION_REGISTRY)
);

/**
 * Default topology edges derived directly from TOPOLOGY_NETWORK_CONFIG.edges [RULE-SSOT-01]
 */
export const DEFAULT_TOPOLOGY_EDGES = TOPOLOGY_NETWORK_CONFIG.edges.map(e => ({
  from: e.from,
  to: e.to,
  type: e.type,
  flow_active: Boolean(e.default_flow_active ?? true),
  ...(e.penning_drawdown_exempt ? { penning_drawdown_exempt: true } : {})
}));

/**
 * Evaluates the declarative topology network graph against current telemetry measures [RULE-SSOT-01, RULE-PAR-01]
 */
export function evaluateTopologyNetwork(measures = {}, config = TOPOLOGY_NETWORK_CONFIG, options = {}) {
  const safeMeasures = (measures && typeof measures === 'object') ? measures : {};
  const safeConfig = (config && typeof config === 'object') ? config : TOPOLOGY_NETWORK_CONFIG;
  const safeOptions = (options && typeof options === 'object') ? options : {};
  const mode = safeOptions.mode === 'replay' ? 'replay' : 'live';
  const allowNullStages = Boolean(safeOptions.allowNullStages) || mode === 'replay';
  const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
  const registry = safeOptions.registry || STATION_REGISTRY;
  const thresholds = safeOptions.thresholds || HYDRO_THRESHOLDS;
  const configNodes = Array.isArray(safeConfig.nodes) ? safeConfig.nodes : TOPOLOGY_NETWORK_CONFIG.nodes;
  const configEdges = Array.isArray(safeConfig.edges) ? safeConfig.edges : TOPOLOGY_NETWORK_CONFIG.edges;
  const configChains = Array.isArray(safeConfig.chains) ? safeConfig.chains : TOPOLOGY_NETWORK_CONFIG.chains;
  const configFlankingPolders = Array.isArray(safeConfig.flanking_polders)
    ? safeConfig.flanking_polders
    : TOPOLOGY_NETWORK_CONFIG.flanking_polders;

  const stageByNodeId = {};
  const localStageByNodeId = {};
  for (const nodeDef of configNodes) {
    const reg = registry[nodeDef.id];
    const isRel = reg?.datum_offset_mAOD === null || Boolean(reg?.is_relative_datum);
    if (isRel) {
      stageByNodeId[nodeDef.id] = null;
      const extractedLocal = extractStationLocalStage(safeMeasures, nodeDef.id, { allowNull: allowNullStages });
      localStageByNodeId[nodeDef.id] = allowNullStages
        ? (extractedLocal ?? null)
        : (extractedLocal ?? reg?.fallback_stage_local_m ?? null);
    } else {
      const fallback = reg?.fallback_stage_mAOD;
      const extracted = extractStationStage(safeMeasures, nodeDef.id, { allowNull: allowNullStages });
      stageByNodeId[nodeDef.id] = allowNullStages
        ? (extracted ?? null)
        : (extracted ?? fallback);
    }
  }

  const coupledState = {};
  const coupledClyseStatus = {};
  if (safeConfig.coupled_rules && typeof safeConfig.coupled_rules === 'object') {
    for (const [ruleId, rule] of Object.entries(safeConfig.coupled_rules)) {
      if (rule.type === 'clyse_diverting') {
        const upStage = stageByNodeId[rule.upstream_node_id];
        const downStage = stageByNodeId[rule.downstream_node_id];
        if (allowNullStages && !isNum(upStage)) {
          coupledClyseStatus[ruleId] = 'NO_DATA';
          coupledState[ruleId] = false;
          continue;
        }
        const sill = resolveThresholdRef(rule.sill_threshold_ref, thresholds);
        const minDeltaH = resolveThresholdRef(rule.min_delta_h_ref, thresholds);
        const sowyCapM = resolveThresholdRef(
          rule.capacity_threshold_ref || 'MONKS_LEAZE.DOWNSTREAM_ALERT_MAOD',
          thresholds
        ) ?? ASSET_DEFINITIONS?.monks_leaze_clyse?.sowy_capacity_mAOD ?? 7.60;
        const upReg = registry[rule.upstream_node_id];
        const downReg = registry[rule.downstream_node_id];
        const upReadings = safeMeasures[upReg?.measure_id] || safeMeasures[rule.upstream_node_id];
        const downReadings = safeMeasures[downReg?.measure_id] || safeMeasures[rule.downstream_node_id];
        let isDownstreamFlatlined = Boolean(safeOptions.isDownstreamFlatlined);
        let isDownstreamStale = Boolean(safeOptions.isDownstreamStale);
        if (Array.isArray(downReadings) && downReadings.length > 0) {
          const downLatest = downReadings[0];
          const downDateStr = (typeof downLatest === 'object' && downLatest !== null) ? (downLatest.dateTime || downLatest.date) : null;
          if (downDateStr) {
            const upLatest = Array.isArray(upReadings) && upReadings.length > 0 ? upReadings[0] : null;
            const upDateStr = (typeof upLatest === 'object' && upLatest !== null) ? (upLatest.dateTime || upLatest.date) : null;
            const upMs = upDateStr ? Date.parse(upDateStr) : NaN;
            const refNowMs = safeOptions.nowMs ?? (!isNaN(upMs) ? upMs : Date.now());
            const downFreshness = evaluateStationFreshness(downReadings, { nowMs: refNowMs, stationId: rule.downstream_node_id });
            isDownstreamFlatlined = isDownstreamFlatlined || downFreshness.isFlatlined;
            isDownstreamStale = isDownstreamStale || (downFreshness.isStale && !downFreshness.isFlatlined) || downFreshness.isOffline;
          }
        }
        if (isNum(sill) && isNum(minDeltaH)) {
          const verifyId = ASSET_DEFINITIONS?.monks_leaze_clyse?.verification_station || '52157';
          const verifyReg = registry[verifyId];
          const verifyReadings = safeMeasures[verifyReg?.measure_id] || safeMeasures[verifyId] || [];
          const verifyRates = Array.isArray(verifyReadings) && verifyReadings.length > 0
            ? computeStageRates(verifyReadings)
            : { rate_1h_m_per_hr: null };
          const verifyStageRaw = Array.isArray(verifyReadings) && verifyReadings.length > 0
            ? (typeof verifyReadings[0] === 'object' && verifyReadings[0] !== null ? verifyReadings[0].value : verifyReadings[0])
            : null;
          const beerwallStage = sanitizeStageValue(verifyStageRaw);
          const sowyEval = evaluateSowyChannel(upStage, downStage, sill, {
            minDeltaH,
            sowyCapM,
            isDownstreamFlatlined,
            isDownstreamStale,
            beerwallRate1h: verifyRates.rate_1h_m_per_hr,
            beerwallStage,
            sowyCorroboration: mode === 'replay' ? null : (safeOptions.sowyCorroboration || null)
          });
          coupledClyseStatus[ruleId] = sowyEval.status;
          coupledState[ruleId] = sowyEval.status === 'DIVERTING';
        } else {
          coupledClyseStatus[ruleId] = 'CLOSED';
          coupledState[ruleId] = false;
        }
      } else if (rule.type === 'stage_gte_node') {
        const nodeStage = stageByNodeId[rule.node_id];
        const cmpStage = stageByNodeId[rule.compare_node_id];
        coupledState[ruleId] = isNum(nodeStage) && isNum(cmpStage) && nodeStage >= cmpStage;
      }
    }
  }

  const hasLiveTelemetry = (stationId) => {
    return Object.keys(safeMeasures).some(
      k => k.startsWith(stationId) && Array.isArray(safeMeasures[k]) && safeMeasures[k].length > 0
    );
  };

  let latestMeasureMs = null;
  if (safeOptions.nowMs === undefined || safeOptions.nowMs === null) {
    for (const arr of Object.values(safeMeasures)) {
      if (Array.isArray(arr) && arr.length > 0) {
        const meta = extractReadingMeta(arr[0]);
        if (meta && meta.ms !== null && (latestMeasureMs === null || meta.ms > latestMeasureMs)) {
          latestMeasureMs = meta.ms;
        }
      }
    }
  }
  const evalNowMs = safeOptions.nowMs ?? latestMeasureMs ?? Date.now();
  const topologySensorIntegrity = safeOptions.sensorIntegrity
    || evaluateSensorIntegrity(safeMeasures, { nowMs: evalNowMs, registry });

  const nodes = configNodes.map(nodeDef => {
    const baseNode = buildDefaultTopologyNode(nodeDef, registry);
    const isRel = baseNode.is_relative_datum === true || baseNode.datum_offset_mAOD === null;
    const stage = isRel
      ? null
      : (allowNullStages ? (stageByNodeId[baseNode.id] ?? null) : (stageByNodeId[baseNode.id] ?? baseNode.stage_mAOD));
    const stageLocal = isRel
      ? (allowNullStages ? (localStageByNodeId[baseNode.id] ?? null) : (localStageByNodeId[baseNode.id] ?? baseNode.stage_local ?? null))
      : undefined;
    const isMissingStage = allowNullStages && (isRel ? !isNum(stageLocal) : !isNum(stage));
    const rule = nodeDef.status_rule || { type: 'alert_threshold' };
    let status = isMissingStage
      ? 'NO_DATA'
      : ((!isRel && isNum(stage) && isNum(baseNode.alert_level_mAOD) && stage >= baseNode.alert_level_mAOD)
        ? 'ALERT'
        : 'SECURE');
    const dynamicFields = {};

    switch (rule.type) {
      case 'spillway_overtopping': {
        const staticCrest = resolveThresholdRef(rule.crest_threshold_ref, thresholds) ?? baseNode.crest_elevation_mAOD;
        const crest = getActiveCrestHeight(baseNode.id, evalNowMs, staticCrest);
        const alert = resolveThresholdRef(rule.alert_threshold_ref, thresholds) ?? baseNode.alert_level_mAOD;
        if (isNum(crest)) {
          dynamicFields.crest_elevation_mAOD = crest;
        }
        if (isMissingStage) {
          status = 'NO_DATA';
        } else {
          status = (isNum(crest) && isNum(stage) && stage >= crest)
            ? 'OVERSPILLING'
            : ((isNum(alert) && isNum(stage) && stage >= alert) ? 'ALERT' : 'SECURE');
        }
        break;
      }
      case 'clyse_upstream': {
        const alert = resolveThresholdRef(rule.alert_threshold_ref, thresholds) ?? baseNode.alert_level_mAOD;
        const clyseStatus = coupledClyseStatus[rule.coupled_rule];
        const isDiverting = Boolean(coupledState[rule.coupled_rule]);
        if (isMissingStage) {
          status = 'NO_DATA';
        } else if (clyseStatus === 'REVERSE_LOCK' || clyseStatus === 'THROTTLED') {
          status = clyseStatus;
        } else {
          status = (isNum(alert) && isNum(stage) && stage >= alert) ? 'ALERT' : (isDiverting ? 'DIVERTING' : 'CLOSED');
        }
        break;
      }
      case 'clyse_downstream': {
        const alert = resolveThresholdRef(rule.alert_threshold_ref, thresholds) ?? baseNode.alert_level_mAOD;
        const isDiverting = Boolean(coupledState[rule.coupled_rule]);
        if (isMissingStage) {
          status = 'NO_DATA';
        } else {
          status = (isNum(alert) && isNum(stage) && stage >= alert) ? 'ALERT' : (isDiverting ? 'DIVERTING' : 'SECURE');
        }
        break;
      }
      case 'tidal_estuary': {
        const inlandStage = stageByNodeId[rule.inland_node_id];
        const alert = resolveThresholdRef(rule.alert_threshold_ref, thresholds) ?? baseNode.alert_level_mAOD;
        const isTideLocked = !isMissingStage && isNum(stage) && isNum(inlandStage) ? stage >= inlandStage : false;
        dynamicFields.inland_stage_mAOD = isNum(inlandStage) ? inlandStage : null;
        dynamicFields.is_tide_locked = isTideLocked;
        if (isMissingStage) {
          status = 'NO_DATA';
        } else {
          status = (isNum(alert) && isNum(stage) && stage >= alert) ? 'ALERT' : (isTideLocked ? 'SLACK_RESTRICTED' : 'SECURE');
        }
        break;
      }
      case 'tidal_inland': {
        const seaStage = stageByNodeId[rule.sea_node_id];
        const alert = resolveThresholdRef(rule.alert_threshold_ref, thresholds) ?? baseNode.alert_level_mAOD;
        const isTideLocked = !isMissingStage && isNum(stage) && isNum(seaStage) ? seaStage >= stage : false;
        dynamicFields.sea_stage_mAOD = isNum(seaStage) ? seaStage : null;
        dynamicFields.is_tide_locked = isTideLocked;
        if (isMissingStage) {
          status = 'NO_DATA';
        } else {
          status = isTideLocked ? 'SLACK_RESTRICTED' : ((isNum(alert) && isNum(stage) && stage >= alert) ? 'ALERT' : 'SECURE');
        }
        break;
      }
      case 'alert_threshold_local': {
        const localAlert = baseNode.alert_level_local;
        if (isMissingStage) {
          status = 'NO_DATA';
        } else {
          status = (isNum(stageLocal) && isNum(localAlert) && stageLocal >= localAlert)
            ? 'ALERT'
            : 'SECURE';
        }
        break;
      }
      case 'alert_threshold':
      default: {
        if (isMissingStage) {
          status = 'NO_DATA';
        } else if (isRel) {
          const localAlert = baseNode.alert_level_local;
          status = (isNum(stageLocal) && isNum(localAlert) && stageLocal >= localAlert)
            ? 'ALERT'
            : 'SECURE';
        } else {
          const alert = rule.alert_threshold_ref
            ? (resolveThresholdRef(rule.alert_threshold_ref, thresholds) ?? baseNode.alert_level_mAOD)
            : baseNode.alert_level_mAOD;
          status = (isNum(stage) && isNum(alert) && stage >= alert) ? 'ALERT' : 'SECURE';
        }
        break;
      }
    }

    const nodeReadings = getStationReadingsFromMeasures(safeMeasures, baseNode.id, registry);
    let nodeTrajectory = computeTrajectoryMetrics(nodeReadings, {
      stationId: baseNode.id,
      nowMs: evalNowMs,
      stageMAOD: stage,
      stageLocalM: stageLocal,
      registry
    });
    const sensorAnomaly = topologySensorIntegrity.anomalies[baseNode.id] || null;
    if (sensorAnomaly && nodeTrajectory) {
      nodeTrajectory = {
        ...nodeTrajectory,
        suppressed: true,
        suppression_reason: 'SENSOR_ANOMALY',
        regime: 'SUPPRESSED',
        label: 'Trend forecasts paused (gauge reading check)',
        short_label: 'Trend forecasts paused',
        detail: sensorAnomaly.message || 'Trend forecasts paused while gauge reading is checked.',
        rate_m_per_hr: null,
        rate_cm_per_hr: null,
        prior_rate_cm_per_hr: null,
        inflection_cm_per_hr: null,
        runway: null
      };
    }
    const regNode = registry[baseNode.id] || {};

    return {
      ...baseNode,
      gauge_id: baseNode.id,
      stage_mAOD: stage,
      ...(isRel ? { stage_local: stageLocal } : {}),
      max_on_record_mAOD: regNode.max_on_record_mAOD ?? null,
      max_on_record_local_m: regNode.max_on_record_local_m ?? null,
      max_on_record_at: regNode.max_on_record_at ?? null,
      sensor_anomaly: sensorAnomaly,
      status,
      ...(nodeDef.overrides || {}),
      ...dynamicFields,
      trajectory: nodeTrajectory,
      telemetry_source: mode === 'replay'
        ? (hasLiveTelemetry(baseNode.id) ? 'replay' : 'no_data')
        : (hasLiveTelemetry(baseNode.id) ? 'live' : 'cached_fallback'),
      provenance: regNode.provenance || baseNode.provenance || null
    };
  });

  const trajectorySummary = computeAllStationTrajectories(safeMeasures, {
    nowMs: evalNowMs,
    registry,
    sensorIntegrity: topologySensorIntegrity
  });
  for (const n of nodes) {
    if (n && n.trajectory) {
      trajectorySummary.stations[n.id] = n.trajectory;
    }
  }

  const edges = configEdges.map(edgeDef => {
    const rule = edgeDef.flow_rule || { type: 'always_active' };
    let flow_active = Boolean(edgeDef.default_flow_active ?? true);

    switch (rule.type) {
      case 'always_active':
        flow_active = true;
        break;
      case 'stage_gte_threshold': {
        const targetId = rule.node_id || edgeDef.from;
        const targetStage = stageByNodeId[targetId];
        const threshold = resolveThresholdRef(rule.threshold_ref, thresholds);
        flow_active = isNum(threshold)
          ? (isNum(targetStage) && targetStage >= threshold)
          : (allowNullStages ? false : Boolean(edgeDef.default_flow_active ?? false));
        break;
      }
      case 'stage_lt_threshold': {
        const targetId = rule.node_id || edgeDef.from;
        const targetStage = stageByNodeId[targetId];
        const threshold = resolveThresholdRef(rule.threshold_ref, thresholds);
        flow_active = isNum(threshold)
          ? (isNum(targetStage) && targetStage < threshold)
          : (allowNullStages ? false : Boolean(edgeDef.default_flow_active ?? true));
        break;
      }
      case 'head_gradient': {
        const upId = rule.upstream_node_id || edgeDef.from;
        const downId = rule.downstream_node_id || edgeDef.to;
        const upStage = stageByNodeId[upId];
        const downStage = stageByNodeId[downId];
        flow_active = isNum(upStage) && isNum(downStage) && upStage > downStage;
        break;
      }
      case 'coupled_rule':
        flow_active = Boolean(coupledState[rule.rule_id]);
        break;
      default:
        flow_active = Boolean(edgeDef.default_flow_active ?? true);
        break;
    }

    return {
      from: edgeDef.from,
      to: edgeDef.to,
      type: edgeDef.type,
      flow_active,
      ...(edgeDef.penning_drawdown_exempt ? { penning_drawdown_exempt: true } : {})
    };
  });

  return {
    status: 'ok',
    mode,
    catchment_id: safeConfig.catchment_id || 'somerset',
    updated_at: safeOptions.updatedAt || (mode === 'replay' && Number.isFinite(evalNowMs) ? new Date(evalNowMs).toISOString() : new Date().toISOString()),
    chains: configChains.map(c => ({ ...c, nodes: Array.isArray(c.nodes) ? [...c.nodes] : [] })),
    nodes,
    edges,
    trajectories: trajectorySummary.stations,
    huish_cutoff_margin: trajectorySummary.huish_cutoff_margin,
    monks_clyse_headroom: trajectorySummary.monks_clyse_headroom,
    sensor_integrity: topologySensorIntegrity,
    sowy_corroboration: mode === 'replay' ? null : (safeOptions.sowyCorroboration || null),
    flanking_polders: configFlankingPolders.map(p => ({
      ...p,
      choke_point_nodes: Array.isArray(p.choke_point_nodes) ? [...p.choke_point_nodes] : [],
      pumping_stations: Array.isArray(p.pumping_stations) ? [...p.pumping_stations] : []
    }))
  };
}
