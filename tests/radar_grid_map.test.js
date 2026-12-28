import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RAINGAUGE_REGISTRY } from '../src/js/hydro_engine.js';
import {
  MET_OFFICE_OSGB_GRID,
  SOMERSET_RADAR_BBOX,
  ZONE_MASK_CODES,
  buildRadarCatchmentGridMap,
  osgbToGridCell
} from '../scripts/build_radar_grid_map.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const GRID_MAP_PATH = path.resolve(__dirname, '../data/radar_catchment_grid_map.json');

test('Issue #72: static data/radar_catchment_grid_map.json exists and matches deterministic builder', () => {
  assert.ok(fs.existsSync(GRID_MAP_PATH), 'data/radar_catchment_grid_map.json must exist');
  const onDisk = JSON.parse(fs.readFileSync(GRID_MAP_PATH, 'utf8'));
  const rebuilt = buildRadarCatchmentGridMap();

  assert.deepStrictEqual(onDisk, rebuilt, 'Committed radar grid map must match build_radar_grid_map.js output');
  assert.equal(onDisk.bbox.cols, 70);
  assert.equal(onDisk.bbox.rows, 43);
  assert.equal(onDisk.zone_mask.length, 70 * 43);
  assert.ok(onDisk.active_cell_count > 1000 && onDisk.active_cell_count < 3010);
});

test('Issue #72: all 14 Somerset radar-zone EA tipping-bucket gauges map cleanly into their assigned catchment zone', () => {
  const gridMap = JSON.parse(fs.readFileSync(GRID_MAP_PATH, 'utf8'));
  const stations = Object.values(RAINGAUGE_REGISTRY).filter(st => Object.hasOwn(ZONE_MASK_CODES, st.catchment));
  assert.equal(stations.length, 14);
  assert.equal(gridMap.station_verification.length, 14);

  for (const st of stations) {
    const cell = osgbToGridCell(st.easting, st.northing);
    assert.ok(cell.row >= 0 && cell.row < SOMERSET_RADAR_BBOX.rows, `${st.id} row in bounds`);
    assert.ok(cell.col >= 0 && cell.col < SOMERSET_RADAR_BBOX.cols, `${st.id} col in bounds`);
    const maskCode = gridMap.zone_mask[cell.row * SOMERSET_RADAR_BBOX.cols + cell.col];
    assert.equal(
      maskCode,
      ZONE_MASK_CODES[st.catchment],
      `Station ${st.id} (${st.name}) must fall inside ${st.catchment}`
    );
  }
});

test('Issue #72: ODIM_H5 v2.2 global grid offsets align with verified Met Office chunks 18-19', () => {
  const { global_row_start, rows, global_col_start, cols } = SOMERSET_RADAR_BBOX;
  assert.equal(global_col_start, 703);
  assert.equal(global_row_start, 1404);
  const firstChunk = Math.floor(global_row_start / MET_OFFICE_OSGB_GRID.chunk_rows);
  const lastChunk = Math.floor((global_row_start + rows - 1) / MET_OFFICE_OSGB_GRID.chunk_rows);
  assert.equal(firstChunk, 18);
  assert.equal(lastChunk, 19);
  assert.ok(global_col_start + cols <= MET_OFFICE_OSGB_GRID.global_cols);
});

test('Issue #72: orienting Somerset landmarks fall within bbox and grid map contains zero radar observations', () => {
  const gridMap = JSON.parse(fs.readFileSync(GRID_MAP_PATH, 'utf8'));
  assert.ok(Array.isArray(gridMap.landmarks) && gridMap.landmarks.length >= 7);
  for (const lm of gridMap.landmarks) {
    assert.ok(lm.row >= 0 && lm.row < gridMap.bbox.rows, `Landmark ${lm.name} row in bounds`);
    assert.ok(lm.col >= 0 && lm.col < gridMap.bbox.cols, `Landmark ${lm.name} col in bounds`);
  }
  const rawJson = JSON.stringify(gridMap);
  assert.ok(!rawJson.includes('CC BY-SA'), 'Static OGL v3.0 lookup must not embed CC BY-SA radar data');
});
