#!/usr/bin/env node
/**
 * Offline Static 1 km OSGB36 (EPSG:27700) Catchment Radar Grid Lookup Generator (Issue #72)
 *
 * Maps the UK Met Office 1 km composite radar grid (ODIM_H5 v2.2, EPSG:27700,
 * Upper-Left origin E=-405000m, N=+1550000m, 2175x1725) onto Somerset's 4 canonical
 * flood catchment zones (`tone_upland`, `parrett_upland`, `isle_upland`, `moors_lowland`).
 *
 * Outputs `data/radar_catchment_grid_map.json` (OGL v3.0 / Apache-2.0 safe; contains
 * zero Met Office CC BY-SA 4.0 radar observations).
 *
 * Usage:
 *   node scripts/build_radar_grid_map.js
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RAINFALL_CATCHMENT_ZONES,
  RAINGAUGE_REGISTRY
} from '../src/js/hydro_engine.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const OUTPUT_PATH = path.join(ROOT_DIR, 'data', 'radar_catchment_grid_map.json');

/**
 * Verified UK Met Office ODIM_H5 v2.2 1 km Composite Grid Metadata (Issue #71).
 */
export const MET_OFFICE_OSGB_GRID = Object.freeze({
  projection: 'EPSG:27700',
  cell_size_m: 1000,
  origin_ul_easting_m: -405000,
  origin_ul_northing_m: 1550000,
  global_rows: 2175,
  global_cols: 1725,
  chunk_rows: 75,
  chunk_cols: 1725
});

/**
 * Somerset Basin 1 km Bounding Box in OSGB36 (70 cols x 43 rows).
 * Global row/col offsets align 1:1 with Met Office ODIM_H5 v2.2 dataset1/data1/data.
 */
export const SOMERSET_RADAR_BBOX = Object.freeze({
  projection: 'EPSG:27700',
  cell_size_m: 1000,
  min_easting_m: 298000,
  max_easting_m: 368000,
  min_northing_m: 103000,
  max_northing_m: 146000,
  cols: 70,
  rows: 43,
  global_col_start: (298000 - MET_OFFICE_OSGB_GRID.origin_ul_easting_m) / 1000, // 703
  global_row_start: (MET_OFFICE_OSGB_GRID.origin_ul_northing_m - 146000) / 1000 // 1404
});

export const ZONE_MASK_CODES = Object.freeze({
  tone_upland: '1',
  parrett_upland: '2',
  isle_upland: '3',
  moors_lowland: '4'
});

/**
 * Hydrographic catchment polygons in OSGB36 km ([easting_km, northing_km]).
 * Shaped to follow the Brendon/Quantock/Blackdown watershed (Tone),
 * Chard/Ilminster headwaters (River Isle), Dorset/Yeovil/Sherborne hills (Parrett & Yeo),
 * and the central Somerset Levels, Curry Moor, Northmoor & King's Sedgemoor Drain basin.
 *
 * Non-overlapping in priority order: moors_lowland, tone_upland, isle_upland, parrett_upland.
 */
const CATCHMENT_POLYGONS_KM = Object.freeze({
  moors_lowland: [
    [325, 134], [327, 139], [331, 143], [338, 145], [346, 143],
    [352, 138], [354, 132], [352, 126], [346, 122], [338, 121],
    [332, 122], [326, 125], [324, 129]
  ],
  tone_upland: [
    [300, 122], [301, 129], [305, 134], [312, 138], [319, 139],
    [325, 135], [326, 128], [325, 121], [326, 113], [324, 108],
    [318, 107], [311, 111], [305, 116], [301, 118]
  ],
  isle_upland: [
    [325, 122], [333, 122], [341, 121], [342, 115], [340, 109],
    [335, 106], [329, 106], [325, 110], [324, 116]
  ],
  parrett_upland: [
    [341, 121], [349, 123], [358, 122], [365, 119], [367, 114],
    [364, 109], [357, 106], [349, 104], [343, 105], [340, 110],
    [341, 116]
  ]
});

/**
 * Orienting Somerset towns for the 1 km Catchment Radar Grid (OSGB36 metres).
 */
const SOMERSET_LANDMARKS = Object.freeze([
  { id: 'wellington', name: 'Wellington', easting: 313800, northing: 120600, catchment: 'tone_upland' },
  { id: 'taunton', name: 'Taunton', easting: 322700, northing: 124500, catchment: 'tone_upland' },
  { id: 'bridgwater', name: 'Bridgwater', easting: 330000, northing: 137000, catchment: 'moors_lowland' },
  { id: 'burrowbridge', name: 'Burrowbridge', easting: 335900, northing: 130600, catchment: 'moors_lowland' },
  { id: 'langport', name: 'Langport', easting: 342100, northing: 126700, catchment: 'moors_lowland' },
  { id: 'ilminster', name: 'Ilminster', easting: 336100, northing: 114600, catchment: 'isle_upland' },
  { id: 'yeovil', name: 'Yeovil', easting: 355600, northing: 116000, catchment: 'parrett_upland' }
]);

/**
 * Standard ray-casting point-in-polygon check (inclusive of boundary tolerance).
 *
 * @param {number} x
 * @param {number} y
 * @param {Array<[number, number]>} polygon
 * @returns {boolean}
 */
export function pointInPolygon(x, y, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i][0];
    const yi = polygon[i][1];
    const xj = polygon[j][0];
    const yj = polygon[j][1];
    const intersect = ((yi > y) !== (yj > y)) &&
      (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Converts OSGB36 (easting_m, northing_m) to local Somerset bbox (row, col)
 * and Met Office global ODIM_H5 (global_row, global_col).
 *
 * @param {number} eastingM
 * @param {number} northingM
 * @returns {{ row: number, col: number, global_row: number, global_col: number }}
 */
export function osgbToGridCell(eastingM, northingM) {
  const eKm = Math.floor(eastingM / 1000);
  const nKm = Math.floor(northingM / 1000);
  const col = eKm - (SOMERSET_RADAR_BBOX.min_easting_m / 1000);
  const row = (SOMERSET_RADAR_BBOX.max_northing_m / 1000) - 1 - nKm;
  const globalCol = Math.floor((eastingM - MET_OFFICE_OSGB_GRID.origin_ul_easting_m) / 1000);
  const globalRow = Math.floor((MET_OFFICE_OSGB_GRID.origin_ul_northing_m - northingM) / 1000);
  return { row, col, global_row: globalRow, global_col: globalCol };
}

/**
 * Classifies a 1 km OSGB36 cell centroid into one of the 4 canonical Somerset catchments.
 *
 * @param {number} eKmCenter
 * @param {number} nKmCenter
 * @returns {string|null}
 */
export function classifyCellZone(eKmCenter, nKmCenter) {
  const order = ['moors_lowland', 'tone_upland', 'isle_upland', 'parrett_upland'];
  for (const zoneId of order) {
    if (pointInPolygon(eKmCenter, nKmCenter, CATCHMENT_POLYGONS_KM[zoneId])) {
      return zoneId;
    }
  }
  return null;
}

/**
 * Builds the deterministic static catchment radar grid lookup object.
 * Throws if any of the 14 EA gauges in RAINGAUGE_REGISTRY falls outside its assigned zone.
 */
export function buildRadarCatchmentGridMap() {
  const zoneIds = ['tone_upland', 'parrett_upland', 'isle_upland', 'moors_lowland'];
  const zones = {};
  for (const zoneId of zoneIds) {
    const def = RAINFALL_CATCHMENT_ZONES[zoneId];
    zones[zoneId] = {
      zone_id: zoneId,
      mask_code: ZONE_MASK_CODES[zoneId],
      label: def.label,
      short_label: def.short_label,
      pillar: def.pillar,
      cell_count: 0,
      area_km2: 0,
      centroid: { row: 0, col: 0 },
      gauge_cells: [],
      cells: []
    };
  }

  const maskChars = [];
  let activeCellCount = 0;

  for (let row = 0; row < SOMERSET_RADAR_BBOX.rows; row++) {
    const nKm = (SOMERSET_RADAR_BBOX.max_northing_m / 1000) - 1 - row;
    for (let col = 0; col < SOMERSET_RADAR_BBOX.cols; col++) {
      const eKm = (SOMERSET_RADAR_BBOX.min_easting_m / 1000) + col;
      const zoneId = classifyCellZone(eKm + 0.5, nKm + 0.5);
      if (zoneId && zones[zoneId]) {
        zones[zoneId].cells.push([row, col]);
        maskChars.push(ZONE_MASK_CODES[zoneId]);
        activeCellCount++;
      } else {
        maskChars.push('0');
      }
    }
  }

  for (const zoneId of zoneIds) {
    const cells = zones[zoneId].cells;
    zones[zoneId].cell_count = cells.length;
    zones[zoneId].area_km2 = cells.length;
    if (cells.length > 0) {
      let sumR = 0;
      let sumC = 0;
      for (const [r, c] of cells) {
        sumR += r;
        sumC += c;
      }
      zones[zoneId].centroid = {
        row: Number((sumR / cells.length).toFixed(1)),
        col: Number((sumC / cells.length).toFixed(1))
      };
    }
  }

  const stationVerification = [];
  for (const station of Object.values(RAINGAUGE_REGISTRY)) {
    // Only the 4 Somerset Basin_4z radar zones map inside the Somerset 70x43 radar grid
    if (!Object.hasOwn(ZONE_MASK_CODES, station.catchment)) {
      continue;
    }
    const cell = osgbToGridCell(station.easting, station.northing);
    const inBounds = cell.row >= 0 && cell.row < SOMERSET_RADAR_BBOX.rows &&
      cell.col >= 0 && cell.col < SOMERSET_RADAR_BBOX.cols;
    if (!inBounds) {
      throw new Error(`Station ${station.id} (${station.name}) falls outside Somerset radar bbox: (${cell.row}, ${cell.col})`);
    }
    const maskIdx = cell.row * SOMERSET_RADAR_BBOX.cols + cell.col;
    const expectedCode = ZONE_MASK_CODES[station.catchment];
    if (maskChars[maskIdx] !== expectedCode) {
      throw new Error(
        `Grid mapping invariant failure: station ${station.id} (${station.name}) at (${cell.row},${cell.col}) ` +
        `mapped to code '${maskChars[maskIdx]}', expected '${expectedCode}' (${station.catchment})`
      );
    }

    zones[station.catchment].gauge_cells.push({
      station_id: station.id,
      name: station.name,
      ea_label: station.ea_label,
      row: cell.row,
      col: cell.col,
      easting: station.easting,
      northing: station.northing,
      grid_reference: station.grid_reference
    });

    stationVerification.push({
      station_id: station.id,
      ea_label: station.ea_label,
      catchment: station.catchment,
      row: cell.row,
      col: cell.col,
      global_row: cell.global_row,
      global_col: cell.global_col,
      verified_in_zone: true
    });
  }

  const landmarks = SOMERSET_LANDMARKS.map((lm) => {
    const cell = osgbToGridCell(lm.easting, lm.northing);
    return {
      id: lm.id,
      name: lm.name,
      catchment: lm.catchment,
      row: cell.row,
      col: cell.col,
      easting: lm.easting,
      northing: lm.northing
    };
  });

  return {
    schema_version: '1.1.0',
    source_licence: 'Apache-2.0 (project-authored catchment polygons & zone mask); EA raingauge identifiers/locations under OGL v3.0; Met Office grid geometry constants are factual metadata — contains no Met Office radar observations',
    met_office_grid: MET_OFFICE_OSGB_GRID,
    bbox: SOMERSET_RADAR_BBOX,
    active_cell_count: activeCellCount,
    zone_mask_legend: {
      '0': null,
      '1': 'tone_upland',
      '2': 'parrett_upland',
      '3': 'isle_upland',
      '4': 'moors_lowland'
    },
    zone_mask: maskChars.join(''),
    landmarks,
    station_verification: stationVerification,
    zones
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const gridMap = buildRadarCatchmentGridMap();
  fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(gridMap, null, 2) + '\n', 'utf8');
  console.log(
    `Generated ${path.relative(ROOT_DIR, OUTPUT_PATH)} — ` +
    `${gridMap.active_cell_count} active 1 km cells across 4 catchments, ` +
    `${gridMap.station_verification.length}/14 EA gauges verified in-zone.`
  );
  for (const [zoneId, z] of Object.entries(gridMap.zones)) {
    console.log(`  - ${zoneId}: ${z.cell_count} km² (${z.gauge_cells.length} gauges)`);
  }
}
