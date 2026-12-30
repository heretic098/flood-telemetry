/**
 * Hydraulic & Hydrological Physics Engine — Barrel Entrypoint (Issue #120)
 * Re-exports all domain modules under src/js/hydro/ for 100% backwards-compatibility.
 */

export * from "./hydro/registry.js";
export * from "./hydro/structures.js";
export * from "./hydro/trajectories.js";
export * from "./hydro/topology_eval.js";
export * from "./hydro/assets.js";
export * from "./hydro/roads_eval.js";
export * from "./hydro/rainfall_math.js";
export * from "./hydro/wave_lag.js";
export * from "./hydro/catchment_wetness_calibration.js";
