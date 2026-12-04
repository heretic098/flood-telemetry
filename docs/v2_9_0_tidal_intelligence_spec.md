# v2.9.0 Technical Design Spec — Coastal Nowcast, Dunball Tide-Lock Budget & KSD Tidal Ratchet (#78, #79, #93)

**Gate 2A deliverable.** Status: contract frozen (see §1), implementation is Gate 4. Author: architect.
Contract source of truth: [`src/js/contracts/api_tidal_intelligence_schema.js`](../src/js/contracts/api_tidal_intelligence_schema.js), tests: [`tests/tidal_intelligence_contract.test.js`](../tests/tidal_intelligence_contract.test.js).

> **Provenance caveat.** GitHub issue bodies could not be read from the agent sandbox. Compound conditions were aligned to the exact #79 text relayed by the coordinator (board #9); the rest comes from `docs/estuarine_tidal_forecasting_methods.md` §5–6. Items marked **[CONFIRM]** still need a check against the issues.

---

## 1. Contract freeze

One envelope, `tidal_intelligence`, attached **deep-equal** to both `/api/status` and `/api/topology` (`[RULE-PAR-01]`). Optional + nullable on both endpoints (old clients and degraded builds keep working). The two endpoint validators (`validateApiStatusPayload`, `validateApiTopologyPayload`) now run `validateTidalIntelligence` when the field is present; `assertTidalIntelligenceParity(status, topology)` is the parity gate for tests.

```
tidal_intelligence {
  schema_version: '2.9.0', generated_at (UTC Z)
  coastal_nowcast   | null   // #78
  dunball_tide_lock | null   // #79
  ksd_tidal_ratchet | null   // #79/#93
}
```

| Section | Key fields (units) |
|---|---|
| `coastal_nowcast` | `phase` UNAVAILABLE / AWAITING_PEAK / PEAK_DETECTED / IDLE; `expires_at`; `elevated`, `elevated_reason`, `elevated_threshold{station_id, metric, observed_value, threshold_value, unit, threshold_source}` (Strip T2 gate); `reference{active_station_id 52106\|E72439, mode PRIMARY\|FAILOVER, primary_health, primary_last_good_at, failover_health, provenance_text}`; `ilfracombe{health, latest_stage_mAOD, observed_peak_mAOD/at}`; `targets[≤2]{station_id 52163\|52124, est_peak_mAOD, est_peak_at, lead_min, band_low/high_mAOD, band_half_width_m, band_basis, clearance_to_alert_m}`; `constants_version` |
| `dunball_tide_lock` | tripartite `asset_type:'tidal_gate'`, `asset_id:'dunball_outfall'`, `status DISCHARGING\|TIDE_LOCKED`; `next_lock{start_at, end_at, duration_min, start/end/duration_uncertainty_min, basis, in_progress}`; `budget{window_h 48\|72, tides[], days[]{day_index, date, label, astronomical_lock_h, weather_added_lock_h, total_lock_h, storm_range_low/high_h}, astronomical_lock_h, weather_added_lock_h, total_lock_h, total_lock_48h, gravity_discharge_h, tide_range_trend, data_source, attribution, storm_tail{widened, extra_uncertainty_h, reason}}`; `compound_overtopping_setup{flag, met_count, data_complete, advisory_only:true, conditions[3]{id ∈ high_antecedent_storage\|heavy_catchment_rainfall_forecast\|restricted_tidal_exit, met\|null, window_h (null\|48), observed_value, threshold_value, unit, threshold_source, data_source, evidence[]}}` |
| `ksd_tidal_ratchet` | `non_draining_tolerance_m`; `baseline_capture{status, cycles_captured, min_cycles_required, first_cycle_at}`; `consensus_trend` DRAINING / HOLDING / RATCHETING_UP / UNCLEAR / INSUFFICIENT_DATA, `consensus_reason`; `cycles[≤8]{lock_close_at, lock_open_at, observed/astronomical_lock_min, lock_excess_min, stations[]{station_id E9094\|E9531, ebb_floor_mAOD/at, dh_ebb_m, lock_peak_mAOD/at, dh_peak_m, quality}}`; `summary[]{station_id, consecutive_non_draining_cycles, latest_dh_ebb_m, trend}` |

### Invariants the validator enforces (not just shapes)
- **Hookbridge 52118 tidal peak forecasts are banned:** `coastal_nowcast` is deep-scanned (keys and strings) for `52118`; targets are exactly `52163`, `52124`. Reading Hookbridge's *observed* river stage as antecedent-storage evidence in `compound_overtopping_setup` is allowed (#79). Rainfall evidence ids are restricted to Tone/Parrett, antecedent evidence ids to `E9094`/`52127`/`52118`.
- **No discharge/volume/velocity/gate/pump keys** (`[RULE-CALC-01]`, `[RULE-SUB-01]`); only mAOD, m, min, h, cycle counts.
- **`[ARCH-DATA-01]`/`[ARCH-RESI-01]` alignment:** block validated at the server boundary and by both endpoint validators (same forbidden-key scan as existing contracts); per-section `null` + card-level error boundaries + explicit `expires_at`/age (stale shown, never extrapolated) satisfy resilience. **`[RULE-ENT-01]`:** no new `telemetry_events` types or statuses. Lock status reuses canonical `tidal_gate` states. The compound flag is `advisory_only` and must never write an event row or drive `OVERTOPPING`/`IMPASSABLE` (spillway crests remain unsurveyed per `[RULE-THRESH-01]`).
- **Derived fields are recomputed, not trusted:** `dh_ebb_m`, `dh_peak_m`, `lock_excess_min`, `duration_min = end-start`, `lead_min = est_peak_at - ilfracombe.observed_peak_at`, budget `days[]` and `tides[]` sums (`total = astro + weather_added`, `total + gravity = window_h`, `total_lock_48h` cross-check), `consecutive_non_draining_cycles`, cross-station `consensus_trend` (`UNCLEAR` when `E9094`/`E9531` disagree or one is missing/incomplete), `coastal_nowcast.elevated`, `heavy_catchment_rainfall_forecast = max(tone_upland, parrett_upland)` over 48 h, and compound `flag ⇔ all 3 met`.
- **Honest nulls:** `met: null` (or any `evidence[].met === null` forcing `cond.met === null`) never counts as false; flag stays false and `data_complete:false`. Ratchet `GAP` and `FLATLINE` require `null` `ebb_floor_mAOD` and `lock_peak_mAOD`; `consensus_trend` and station `trend` stay `INSUFFICIENT_DATA` until `baseline_capture.status = CAPTURED`.
- **Failover, Strip T2 & attribution consistency:** `FAILOVER ⇒ active = E72439, primary_health ≠ OK, failover_health = OK`. `targets` non-empty only when `phase = PEAK_DETECTED`; `elevated` can be `true` only when `phase = PEAK_DETECTED` and `elevated_threshold` is met; `band_low ≤ est ≤ band_high`; `expires_at > generated_at`. **Operator Scope Decision (v2.9.0):** Open-Meteo is **excluded** from `v2.9.0` (`budget.data_source = 'POL45_ASTRONOMICAL_ONLY'`, `weather_added_lock_h = 0`, 100% UK `OGL v3.0` data); weather-adjusted surge and rainfall forecasts are deferred to a future Met Office DataHub iteration.
- `/api/status` `global_status.is_tide_locked` must equal `(dunball_tide_lock.status === 'TIDE_LOCKED')`.
- **No numeric thresholds in the contract** (`[RULE-SSOT-01]`/`[RULE-THRESH-01]`): band half-widths, lead times, storm-tail triggers, seasonal gate-timing uncertainties (`start/end/duration_uncertainty_min`), and Strip T2 `elevated` threshold come from Gate 1's `data/tidal_constants.json`; alert levels from `STATION_REGISTRY`; compound thresholds and `non_draining_tolerance_m` are echoed in the payload (`threshold_source` says which).

---

## 2. Module plan for Gate 4 (no production code written in 2A)

| New / changed file | Responsibility |
|---|---|
| `src/js/tidal_intelligence.js` (new, **pure**, no DB/fs) | `buildTidalIntelligence({ nowMs, series, constants, registry })` returning the envelope. Split into `buildCoastalNowcast`, `buildDunballTideLock`, `buildKsdRatchet`, `evaluateCompoundSetup`. Shared by server; client never imports it for computation. |
| `src/js/hydro_engine.js` | Add `E72439` as ingest-only coastal reference (like `52106` today: *not* in `STATION_REGISTRY` stage derivation). Compound/ratchet threshold constants live here as named exports and are echoed in payloads. Reuse `evaluateStationFreshness({ isTidal:true })` (12-reading / 3 h flatline rule) for `primary_health`/`failover_health`. |
| `server.js` | Ingest `E72439-level-tidal_level-i-15_min-mAOD` (add to `MEASURE_IDS`, mirroring the 52106 precedent). Build the envelope **once per cache tick**, memoise ~60 s, attach the same object to `/api/status` and `/api/topology`; run `validateTidalIntelligence` at the boundary (`[ARCH-DATA-01]`). On builder failure attach `null` + log; never fail the endpoint (`[ARCH-RESI-01]`). |
| `data/tidal_constants.json` (Gate 1 hydrology) | < 3 KB: POL-45 harmonic constants, 52106/E72439 → 52163/52124 transfer coefficients, band half-widths, `constants_version`, attribution. Loaded once at start; `null` constants ⇒ sections degrade to `ASTRONOMICAL_ONLY`/`null`, not guessed. |
| Client (`app.js`, `topology.js`, partials) | Render-only. Card-level error boundary per section; stale if `expires_at` passed; timers via the existing single controller (`[ARCH-CTRL-01]`). |

### Data flow
```
EA readings (15 min) -> historical_telemetry -> series loader (last ~100 h of 52163, E9094, E9531, 52106, E72439)
   -> tidal_intelligence.buildTidalIntelligence (pure) -> validateTidalIntelligence
   -> same object attached to /api/status and /api/topology
```

### Algorithms (all stage / time only)
1. **Nowcast peak detection (E72439):** last 4 h of 15-min readings after flatline/bounds QC; a peak is declared when stage has fallen ≥ 2 consecutive readings after a local max above the astronomical mid-tide (sub-sample parabolic refine). Target estimate = Ilfracombe peak + skew/wind-adjusted transfer from constants; arrival = peak time + fitted lead (≈ 49–54 min Dunball per Gate 1 results). Band = ± P95 from the constants file selected by season/`skew` (`P95_EXTREME_SURGE` when skew ≥ +50 cm).
2. **Coastal reference failover:** `primary_health` from `evaluateStationFreshness` on 52106. Flatlined/stale ⇒ `mode: FAILOVER`, `active = E72439` (only if it is healthy). If E72439 itself is bad, phase `UNAVAILABLE`, `targets: []`; the 12 h POL-45 astronomical path continues for the lock budget.
3. **Closure window:** `t_close`/`t_open` by linear sub-sample interpolation of tide (live Ilfracombe/Hinkley nowcast when active, or POL-45 astronomical tide) vs `E9094(t − 12.5 h)` (prior-cycle baseline, zero fitted parameters). Quoted uncertainty (`start_uncertainty_min`, `end_uncertainty_min`, `duration_uncertainty_min`) comes strictly from Gate 1's seasonal empirical bands in `data/tidal_constants.json` (never hardcoded `±15 min` in winter).
4. **48–72 h astronomical closure budget:** iterate predicted POL-45 astronomical tides (`weather_added_min = 0` in `v2.9.0`; Open-Meteo excluded). Server emits `days[]` (`Today / Tomorrow / Day 3`), explicit `total_lock_48h`, `data_source: 'POL45_ASTRONOMICAL_ONLY'`, and pure `OGL v3.0` attribution noting that strong onshore winds or low air pressure can keep doors closed longer.
5. **KSD ratchet:** cycles anchored on observed Dunball lock-close (52163 ≥ E9094 crossing), ~12.42 h apart. Per station: `ebb_floor` = min stage from this lock-open to next lock-close; `lock_peak` = max stage during the lock (`GAP` and `FLATLINE` require `null` for both). `dh_ebb`/`dh_peak` = difference to the previous cycle. A cycle is "non-draining" when `dh_ebb ≥ −non_draining_tolerance_m`; `null` breaks the run. `trend`: DRAINING, HOLDING, RATCHETING_UP (≥ 2 consecutive non-draining), or INSUFFICIENT_DATA. Cross-station `consensus_trend` adds `UNCLEAR` when `E9094`/`E9531` disagree or one station is incomplete.
6. **Compound setup (#79 exact, +24 h → +72 h):** all three must hold, each carries `observed_value`, `threshold_value`, `window_h`, `unit`, `data_source` and per-item `evidence[]`; validator enforces `met ⇔ observed ≥ threshold` and `evidence[].met === null ⇒ cond.met === null`.
   - `high_antecedent_storage` (EA telemetry, `window_h: null`, unit `stations`): observed stage at `E9094`, `52127` (Curry Moor) and `52118` (Hookbridge, observed river stage only) already elevated; evidence is one `mAOD` entry per station with its `STATION_REGISTRY`/proposed reference (null if unsurveyed, then `met: null`); headline = count elevated.
   - `heavy_catchment_rainfall_forecast`: **deferred in `v2.9.0`** (`met: null`, `data_complete: false` until Met Office DataHub is integrated; Open-Meteo excluded).
   - `restricted_tidal_exit` (POL-45 astronomical, `window_h: 48`, unit `h`): 48 h Dunball astronomical closure-hours budget; headline = `budget.total_lock_48h` (always cross-checked even when `budget.window_h === 72`).
   Thresholds start as `ENGINE_CONSTANT_PROPOSED` and **need hydrology sign-off at Gate 3 under `[RULE-THRESH-01]`** — never tuned to make it fire on a chosen event, never colliding with `fallback_stage_mAOD`. Output is advisory (`advisory_only: true`); no event row, no OVERTOPPING.

### Copy rules passed to Designer / Gate 3
Required qualifier on inferred items: *"Inferred from moor and tide stage; advisory only, not an Environment Agency warning."* Estimates always show `±` band and age. No "flow", "discharge", "gate opening", "pumps running". Camera copy untouched (`[RULE-CAM-01]`).

### State lifecycle & error boundaries
- Builder is pure and stateless; the only state is a 60 s memo keyed by latest reading timestamp (invalidated on new data).
- Per-section `null` is a first-class state; UI shows "⚠️ Tide intelligence unavailable" at card level without blocking the other cards.
- Expired nowcast (`now > expires_at`) renders as stale with age; no extrapolation.
- Validation failure at the boundary ⇒ attach `null`, log the first 2 errors (same pattern as the backfill contract warnings).

---

## 3. E72439 Ilfracombe backfill spec (`scripts/backfill_ilfracombe.js`, Gate 4 ingestion work)

Goal: seed ≥ 28 days (target 90 d; ≥ 14 d minimum for UI verification at Gate 4) of `E72439-level-tidal_level-i-15_min-mAOD` into **`telemetry.db` → `historical_telemetry`** (production table, so the nowcast and failover have real history; the research archive `ea_somerset_archive.db` already holds 369 d for offline work).

- **Source:** EA Flood-Monitoring API `/id/measures/<id>/readings?startdate=&enddate=&_sorted&_limit=10000`, one UTC day per request, OGL v3.0 (Gate 1 licensing brief applies). Polite 100–250 ms delay, `User-Agent` set, retries with backoff on 429/5xx.
- **Resumable:** compute `resume_from = max(date_time)` for the measure in `historical_telemetry`, but also scan for interior gaps (> 30 min between rows within the target window) and re-fetch only those days. Idempotent `INSERT … ON CONFLICT(measure_id, date_time) DO UPDATE` (same upsert as `syncBackfillTelemetry`). Flags: `--days N`, `--since/--until`, `--db`, `--dry-run`, `--measure`. Safe to Ctrl-C and re-run; progress logged per day.
- **Validation (reuse, no new parser):** `validateEAIngestPayload` ([ARCH-DATA-01]), then bounds **−8.0 ≤ stage ≤ 7.5 mAOD** (same plausibility window as `STATION_BOUNDS['E72439']` in the spike; `sanitizeStageValue` already clamps −8..100, the script adds the 7.5 m upper bound for this coastal gauge); out-of-bounds rows are counted and dropped, never clamped. Datum check: unit suffix `-mAOD` vs `-m` normalised by prefix (methods doc §1.5).
- **Flatline detection:** after load, run `evaluateStationFreshness(..., { isTidal: true })` logic over the window: ≥ 12 identical consecutive readings (span < 1 mm, 3 h) are flagged. Because `historical_telemetry` has no flag column and we add no schema or event types, flatline runs are **reported in the script summary and excluded from the stored set** (not inserted), so downstream ratchet/nowcast code never sees frozen values as measurements; gaps are left as gaps.
- **Report:** rows fetched/inserted/dropped, bounds-rejected count, flatline runs (start–end), interior gaps remaining, resulting coverage %. Non-zero exit if coverage < `--min-coverage` (default 90 %).
- **Hermetic test (`[RULE-TEST-02]`):** `tests/backfill_ilfracombe.test.js` with isolated `DB_PATH` and injected `fetchFn`; cases: resume after partial run, interior-gap refetch, out-of-range rows dropped (−9.2, 7.9), 12-reading flatline excluded while a 7-reading low-water sill run is kept, idempotent second run (0 inserts).
- **Companion:** the same script path should accept `E9094`/`E9531` for the **#93 baseline capture** (needed ≥ `min_cycles_required` M2 cycles before `ksd_tidal_ratchet` trends are shown); ingest-first, UI second (Gate 4 order per `[RULE-FLOW-01]`).

---

## 4. Gate 4 work split (parallelisable now that the contract is frozen)

| Track | Owner | Depends on |
|---|---|---|
| A. `tidal_intelligence.js` pure builder + unit tests with synthetic series | fullstack | contract, constants file |
| B. E72439 (+ KSD) backfill script, `MEASURE_IDS`, tests | fullstack/qa | none |
| C. `/api/status` + `/api/topology` attach + parity test via `assertTidalIntelligenceParity` | fullstack | A |
| D. UI render + snapshot per Penpot design | ui | contract, Gate 2B/3 |
| E. Threshold sign-off for compound setup (`[RULE-THRESH-01]`) | hydrology | A drafts |

## 5. Open items
1. **[CONFIRM]** ratchet streak tolerance and #93 baseline-capture fields against issues #79/#93 (compound conditions now aligned to #79 per coordinator #9).
2. `cycle` anchoring when Dunball never locks (neap/low-surge days): fallback anchor is astronomical HW ± 12.42 h; ratchet marks `quality: GAP` rather than inventing a lock.
3. Whether E72439 should be promoted to `STATION_REGISTRY` (needs surveyed datum + alert level provenance under `[RULE-THRESH-01]`) — recommended **no** for v2.9.0: keep ingest-only like 52106.
4. Constants-file schema (Gate 1 owner) must expose `band_half_width_m` per `band_basis` and `lead_min` per target so the contract's echoed fields are sourced, not invented.
