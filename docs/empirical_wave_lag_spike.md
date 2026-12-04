# Empirical Upstream-to-Downstream River Wave & Peak Lag Spike (#77)

**Status:** Completed Research Spike (Offline PoC — Zero Production UI/DB Mutations)  
**Issue:** `#77` (*Milestone 10: v2.10.0 — Early Indicators, Feeder Coverage & Wave-Lag*)  
**Reproducible Script:** [scripts/spike_wave_lag.js](../scripts/spike_wave_lag.js) (`node scripts/spike_wave_lag.js --fetch-supplement=/tmp/recent_storm_supplement.db`)  
**Governing Rules:** `[RULE-HUM-01]`, `[RULE-PROV-01]`, `[RULE-SUB-01]`, `[RULE-CALC-01]`, `[RULE-SSOT-01]`

---

## 1. Executive Verdict: Narrow, Conditional **GO** (Timing-First, Selected Fluvial Spines Only)

Across **384 continuous days** of 15-minute Environment Agency telemetry (`2025-11-16` through `2026-12-04`, ~36,200 readings/station combining `ea_somerset_archive.db`, `telemetry.db`, and the continuous `2026-11-24..12-04` storm capture), **flood crests travel with reliable, actionable multi-hour lead time (`4–16h` after a `1.0h` causal peak-confirmation delay) on specific open fluvial reaches—but fail sharply across short urban hops, tidal backwater zones, levee-protected landside drains, and headlocked tributaries.**

### Summary Decision Matrix

| Reach / Application | Actionable Lead Time ($\tau_{\text{med}} - 1\text{h}$) | Out-of-Sample Timing MAE | Crest Height Predictability vs. Local Trend | Verdict |
| :--- | :---: | :---: | :--- | :---: |
| **Parrett: Chiselborough (`52116`) $\to$ Gaw Bridge (`52119`)** | **5.1h** (`P25–P75: 3.9–7.2h`) | **2.05h** (`n=32`) | Local 2h damped trend wins (`5.1 cm` vs `12.1 cm`) due to unmonitored E/S tributaries | **GO (Timing-Only Tracker)** |
| **Parrett: Gaw Bridge (`52119`) $\to$ Monk's Leaze (`52233`)** | **7.8h** (`Wet ~3.7h` / `Dry ~9.9h`) | **6.61h** (`n=8`, post-Jul 2026) | Causal in-transit wave transfer beats Persist (`12.4 cm` vs `28.1 cm`, `+56%`) & Trend (`14.1 cm`, `+13%`) | **GO (Timing Range; Wet/Dry Split)** |
| **Parrett: Gaw Bridge (`52119`) $\to$ Huish Episcopi (`52120`)** | **5.3h** (`P25–P75: 2.8–7.3h`) | **2.85h** (`n=27`) | Causal in-transit wave transfer beats Persist (`8.1 cm` vs `14.4 cm`, `+44%`) & Trend (`12.9 cm`, `+37%`) | **GO (Timing + Turnaround Signal)** |
| **Tone: Greenham (`52108`) $\to$ Bishops Hull (`52109`)** | **4.2h** (`P25–P75: 2.5–7.0h`) | **3.22h** (`n=25`) | Causal in-transit wave transfer crushes Persist (`5.7 cm` vs `19.3 cm`, `+71%`) & Trend (`15.0 cm`, `+62%`) | **GO (Best Physical Reach)** |
| **Tone: Bathpool (`52162`) / Bishops Hull (`52109`) $\to$ Hookbridge (`52118`)** | **8.6h – 8.7h** (`P25–P75: 5.4–16.9h`) | **3.75h – 4.88h** (`n=20–25`) | **Must gate out spring tides (`<6.10m`)**; `7.45m` spillway clamps high crests (`rawSlope = -0.15`) | **CONDITIONAL GO (Timing-Only, Fluvial-Gated)** |
| **Sowy: Beer Wall (`52157`) $\to$ Bradney (`E9531`)** | **9.3h** (`P25–P75: 7.8–20.8h`) | **4.15h** (`n=25`) | Causal in-transit wave transfer beats Persist (`25.4 cm` vs `39.1 cm`, `+35%`) & Trend (`31.6 cm`, `+20%`) | **SECONDARY / LOW PRIORITY** |
| **KSD Tide-Lock (`#25` Cross-Check): Bradney (`E9531`) $\to$ Dunball (`E9094`)** | **5h Tide-Lock Window** | *Tide-locked* | Zero-intercept `0.71 * Δh_Bradney_12.5h` cuts rapid-inflow `E9094(t_open)` MAE **`20.3 cm` $\to$ `7.8 cm` (`-62%`)** | **GO (Upgrade `#25` Tide-Lock Model)** |
| **Short Tone Hops (`52109` $\to$ `52111` $\to$ `52162`)** | **$-0.5\text{h}$ to $+0.5\text{h}$** | `0.67h – 1.65h` | Downstream peaks *before* or right as upstream turnaround is confirmed (`1.0h` delay) | **NO-GO (Too Fast)** |
| **Midelney (`52153`) $\to$ Monk's Leaze (`52233`)** | **0.6h** (`P25: -1.6h`) | `1.82h` | Parrett headlocks River Isle (`r = 0.11`), frequently reversing peak order (`-0.54h` on 27 Nov) | **NO-GO (Headlocked)** |
| **Parrett $\to$ Baltmoor Wall (`52158`) / Bridgwater (`52124`)** | Decoupled / Tidal | `8.2h+` | `52158` is landside drain (`0` events in Nov–Dec storms); `52124` is macro-tidal (`r = 0.00`) | **NO-GO (Wrong Regime)** |
| **Sowy via Monk's Leaze Down (`52234`)** | Sensor Frozen | — | **`52234` frozen bit-identically at `6.729 mAOD` since `2026-08-29T19:30Z` (`9,220` readings)** | **NO-GO (Broken Sensor)** |

> **Core Recommendation (`[RULE-HUM-01]`):** Do **NOT** display predicted downstream peak heights in metres on river cards. Spillway clamping (`7.45m` at Hookbridge), unmonitored lateral tributaries (`#90`), and overbank washland storage make stage-height predictions fragile during major floods. **DO** build a disciplined, purely observational **"Upstream Crest Tracker"** on the 4–5 validated fluvial reaches (`52116 -> 52119`, `52119 -> 52233/52120`, `52108 -> 52109`, and tide-gated `52109/52162 -> 52118`), strictly reporting observed upstream crest time, subsequent drop, and empirical P25–P75 travel-time range.

---

## 2. Dataset Hygiene & Critical Infrastructure Findings

Before computing lag statistics, auditing the 384-day archive surfaced four data and physical anomalies that any future code in Milestone 10 (`#90`, `#91`, `#92`) must respect:

1. **Archive Sensor Outliers:** Raw EA CSV archives contain extreme telemetry glitches—most notably `244,514 mAOD` at `52124` (West Quay Bridgwater), `-99 mAOD` at `52106` (Hinkley Point), `0.000 mAOD` dropouts (`127` readings) at `E9531` (Bradney), and `129` sub-invert dropouts at `52153` (Midelney). All were stripped via station-specific plausibility envelopes and single-slot spike rejection (`|v(t) - v(t±15m)| > 0.75m`).
2. **`52234` (Monk's Leaze Downstream Sowy) Frozen for 97+ Days:** At `2026-08-29T19:30:00Z`, `52234` jumped to `6.729 mAOD` (matching the `6.70 mAOD` clyse headwall) and has emitted `6.729` on **every single 15-minute reading through `2026-12-04` (`9,220` consecutive slots)**. Meanwhile `52233` (Monk's Leaze Upstream) only began archiving on `2026-07-29`, leaving just 31 days of dual-sensor overlap in August 2026. Live Sowy logic must not rely on `52234` rising; `52157` (Beer Wall Upstream) is the first active downstream Sowy gauge.
3. **`52158` (Baltmoor Wall) Measures a Landside/Levee Drain, Not the Open River Parrett:** Throughout the late-Nov / early-Dec 2026 storm sequence—while `52233` Monk's Leaze surged to `8.50 mAOD` and `52118` Hookbridge hit `7.10 mAOD`—`52158` remained completely flat at **`3.77–3.85 mAOD`** (`0` matched wave events). Over the full year, `52158` only exceeded `3.97 mAOD` during the extreme Jan–Feb 2026 moor inundations (`5.20 mAOD`). Conversely, **`52125` (West Sedgemoor PS river-side, listed as an "Optional Secondary Check" in `#90`)** tracked the true Lower Parrett channel cleanly (`4.84 mAOD` baseflow $\to$ `7.32 mAOD` on 29 Nov and `7.53 mAOD` on 03 Dec, peaking `0.7–2.0h` after Monk's Leaze). **Recommendation for `#90`:** Promote `52125` to mandatory inclusion.
4. **Causal Confirmation Delay ($\Delta t_{\text{confirm}} = 1.0\text{h}$) & Hindsight Crest Caveat:** At the exact timestamp $t_{\text{up\_peak}}$, a live system cannot yet know the river has stopped rising. Requiring 4 consecutive 15-minute slots (`1.0h`) of turnaround deducts `1.0h` from every theoretical crest-to-crest lag ($\text{Actionable Lead} = \tau_{\text{crest}} - 1.0\text{h}$). Note that offline `detectCrests()` uses `[t-5h, t+5h]` windows + `15h` non-maximum suppression to isolate true storm crests, so Section 5 evaluates *conditional* lead time on true crests; Follow-Up Ticket A must calibrate live turnaround hysteresis against mid-storm pauses.

---

## 3. Question 1: Empirical Peak Lag & Rising-Limb Celerity (Dry vs. Wet)

Antecedent wetness was stratified objectively using each upstream station's 384-day **65th-percentile baseflow stage ($P_{65}$)** in the 24 hours preceding the rise (`Wet` = winter / saturated floodplain baseflow $\ge P_{65}$; `Dry` = summer/autumn or dry-antecedent baseflow $< P_{65}$), alongside 1-hour rising-limb cross-correlation $R(\tau)$:

| Reach | $N$ | Crest Lag Median | Crest Lag P25–P75 | Crest Lag P95 | Actionable Lead | Wet Crest Med ($n$) | Dry Crest Med ($n$) | Rising-Limb XCorr Lag ($r$) | Wet / Dry XCorr Lag |
| :--- | :-: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Parrett: `52116` $\to$ `52119`** (Chiselborough $\to$ Gaw Bridge) | 32 | **6.15h** | `4.9 – 8.2h` | `11.7h` | **5.1h** | `6.61h` (25) | `5.65h` (7) | **2.5h** (`0.73`) | **2.3h / 3.3h** |
| **Parrett: `52119` $\to$ `52233`** (Gaw Bridge $\to$ Monk's Leaze) | 8 | **8.76h** | `5.2 – 12.3h` | `13.8h` | **7.8h** | **4.73h** (2) | **10.88h** (6) | **11.5h** (`0.49`) | **8.0h / 13.5h** |
| **Parrett: `52116` $\to$ `52233`** (2-hop Upper $\to$ Langport) | 5 | **13.80h** | `10.0 – 17.0h` | `20.3h` | **12.8h** | **11.92h** (2) | **17.02h** (3) | **14.0h** (`0.54`) | **11.8h / 14.5h** |
| **Parrett: `52119` $\to$ `52120`** (Gaw Bridge $\to$ Huish PS) | 27 | **6.28h** | `3.8 – 8.3h` | `12.1h` | **5.3h** | **6.00h** (15) | **7.66h** (12) | **4.5h** (`0.22`) | **3.3h / 8.0h** |
| **Parrett: `52120` $\to$ `52233`** (Huish Yeo $\to$ Monk's Leaze) | 15 | **2.24h** | `0.5 – 6.8h` | `10.4h` | **1.2h** | `2.63h` (1) | `2.08h` (14) | **0.8h** (`0.31`) | `0.8h / 0.8h` |
| **Parrett: `52233` $\to$ `52125`** (Monk's Leaze $\to$ W. Sedgemoor) | 13 | **1.93h** | `0.7 – 4.3h` | `14.9h` | **0.9h** | `0.74h` (1) | `2.01h` (12) | **2.3h** (`0.21`) | `2.3h / 2.3h` |
| **Sowy: `52119` $\to$ `52234`** (Gaw Bridge $\to$ Sowy, pre-Aug 29) | 18 | **9.06h** | `4.3 – 16.3h` | `32.6h` | **8.1h** | `8.60h` (16) | `9.52h` (2) | **7.8h** (`0.28`) | **7.0h / 13.8h** |
| **Sowy: `52234` $\to$ `52157`** (Monk's Leaze $\to$ Beer Wall) | 19 | **4.59h** | `1.4 – 8.4h` | `16.4h` | **3.6h** | `5.76h` (14) | `2.56h` (5) | **1.3h** (`0.73`) | `1.3h / 1.3h` |
| **KSD: `52157` $\to$ `E9531`** (Beer Wall $\to$ Bradney) | 25 | **10.35h** | `8.8 – 21.8h` | `22.8h` | **9.3h** | `9.19h` (3) | `10.39h` (22) | **9.5h** (`0.23`) | `9.5h / 10.3h` |
| **Tone: `52108` $\to$ `52109`** (Greenham $\to$ Bishops Hull) | 25 | **5.24h** | `3.5 – 8.0h` | `13.8h` | **4.2h** | `5.24h` (17) | `5.48h` (8) | **3.0h** (`0.52`) | `3.0h / —` |
| **Tone: `52109` $\to$ `52111`** (Bishops Hull $\to$ Taunton) | 19 | **0.54h** | `0.2 – 1.6h` | `2.9h` | **-0.5h** | `0.42h` (12) | `1.50h` (7) | **1.0h** (`0.64`) | `-0.3h / 1.0h` |
| **Tone: `52109` $\to$ `52162`** (Bishops Hull $\to$ Bathpool) | 32 | **1.50h** | `1.2 – 1.8h` | `2.8h` | **0.5h** | `1.50h` (24) | `1.48h` (8) | **0.5h** (`0.74`) | `0.3h / 0.8h` |
| **Tone: `52162` $\to$ `52118`** (Bathpool $\to$ Hookbridge, Tide-Filt.) | 25 | **9.55h** | `6.4 – 17.9h` | `19.9h` | **8.6h** | **12.58h** (17) | **8.41h** (8) | **3.5h** (`0.25`) | **2.8h / 4.5h** |
| **Tone: `52109` $\to$ `52118`** (Bishops Hull $\to$ Hookbridge, Tide-Filt.) | 20 | **9.68h** | `6.4 – 14.7h` | `21.4h` | **8.7h** | **10.08h** (12) | **9.24h** (8) | **0.5h** (`0.16`) | `1.3h / 0.5h` |
| **Tone: `52108` $\to$ `52118`** (Greenham $\to$ Hookbridge Spine) | 14 | **15.90h** | `9.7 – 19.9h` | `24.9h` | **14.9h** | `18.85h` (8) | `12.63h` (6) | **2.3h** (`0.11`) | `2.5h / 8.5h` |

### Key Physical Insight: Rising-Limb Wave Front Speedup vs. Overbank Crest Broadening
Notice a striking hydraulic duality across both rivers:
1. **Rising-limb wave fronts (`XCorr` on $\dot{h}_{1\text{h}}$) consistently travel FASTER in wet winter conditions:**
   - `Chiselborough -> Gaw Bridge`: `2.3h` Wet vs `3.3h` Dry (`r = 0.73`).
   - `Gaw Bridge -> Monk's Leaze`: `8.0h` Wet vs `13.5h` Dry (`r = 0.49`), and discrete crests sped up from **`9.70h` (`Dry`, 29 Nov) to `5.40h` (`Wet`, 02 Dec)**!
   - `Bathpool -> Hookbridge`: `2.8h` Wet vs `4.5h` Dry (`XCorr`), and in the recent in-bank Nov–Dec storm pair, Hookbridge crest lag sped up from **`13.24h` (`Dry`, 29 Nov) to `9.29h` (`Wet`, 03 Dec)**!
2. **Why full-winter crest-to-crest medians (`12.58h` at Hookbridge, `6.61h` at Gaw Bridge) widen during extreme floods:**
   - Once winter storms exceed bankfull stage (`>12.2m AOD` above Gaw Bridge washlands, or `>7.15m AOD` with prolonged frontal rain + tidal locking at Hookbridge), overbank floodplain storage widens the hydrograph top, delaying the final broad crest even though the initial flood wave arrived faster.

### Rainfall $\to$ Headwater Early Warning Bonus (`2026-10-31 .. 2026-12-04`)
Upstream tipping-bucket rainfall (`RAINGAUGE_REGISTRY`) adds a clean **first-tier lead time** *before* headwater river gauges even peak:
- **South Perrott (`52148`) $\to$ Chiselborough (`52116`):** **`5.50h`** peak rate-of-rise lag (`r = 0.536`, `n = 3,078`), and **`9.50h`** to Gaw Bridge (`52119`, `r = 0.549`).
- **Brendon/Upper Tone (`52100`, `45168`) $\to$ Greenham (`52108`):** **`2.75h`** (`r = 0.236`), and **`6.75h`** to Bishops Hull (`52109`, `r = 0.221`).
- **Sutton Bingham/Sherborne (`52103`, `52149`) $\to$ Huish Episcopi (`52120`):** **`15.25h`** (`r = 0.235`) — explaining why `#90`'s intermediate Yeo/Cam/Wriggle river gauges (`52117`, `52130`, `52113`, `52112`) are needed to bridge that 15-hour blind spot!

---

## 4. Natural Experiment Walkthrough: The Nov 28 – Dec 04, 2026 Rainstorm Sequence

The recent multi-pulse storm sequence provided a textbook natural test: **Storm A (`28–29 Nov`, `69.2 mm` max at South Perrott)** struck an initially dry/moderate-baseflow catchment, saturating the soils; **Storm B1 (`01–02 Dec`)** and **Storm B2 (`02–03 Dec`, `34.0 mm`)** struck an already wet, bankfull catchment 3–4 days later:

- **Parrett Wave Acceleration (`Chiselborough 52116 -> Gaw Bridge 52119 -> Monk's Leaze 52233`):**
  - *Storm A (Dry antecedent, 28–29 Nov):* Chiselborough peaked `28 Nov 21:40Z` (`22.52 mAOD`) $\xrightarrow{+7.33\text{h}}$ Gaw Bridge `29 Nov 05:00Z` (`12.01 mAOD`) $\xrightarrow{+9.70\text{h}}$ Monk's Leaze `29 Nov 14:41Z` (`8.16 mAOD`). Total 2-hop travel: **`17.02h`** (`16.0h` actionable).
  - *Storm B1 (Wet antecedent, 01–02 Dec):* Chiselborough peaked `01 Dec 17:13Z` (`22.60 mAOD`) $\xrightarrow{+8.40\text{h}}$ Gaw Bridge `02 Dec 01:37Z` (`12.05 mAOD`) $\xrightarrow{+5.40\text{h}}$ Monk's Leaze `02 Dec 07:01Z` (`8.07 mAOD`). Gaw Bridge $\to$ Monk's Leaze sped up from **`9.70h` $\to$ `5.40h`**, cutting total 2-hop lag to **`13.80h`**!
  - *Storm B2 (Saturated bankfull pulse, 03 Dec):* Chiselborough `03 Dec 03:27Z` (`22.36 mAOD`) $\xrightarrow{+3.98\text{h}}$ Gaw Bridge `03 Dec 07:26Z` (`11.93 mAOD`), with combined Yeo (`52120` `8.31 mAOD` at `10:52Z`) + Isle (`52153` `8.11 mAOD` at `09:42Z`) driving Monk's Leaze to **`8.50 mAOD` at `13:30Z`** (`10.05h` 2-hop lag from Chiselborough) and West Sedgemoor river-side (`52125`) to **`7.53 mAOD` at `14:15Z`** (`+0.74h` after Monk's Leaze).
- **Tone Full-Spine Cascade (`02–03 Dec`):**
  - Greenham (`52108`) peaked `02 Dec 15:32Z` (`76.26 mAOD`) $\xrightarrow{+7.96\text{h}}$ Bishops Hull (`52109`) `23:30Z` (`17.44 mAOD`) $\xrightarrow{+0.50\text{h}}$ Taunton (`52111`) `00:00Z` (`13.57 mAOD`) $\xrightarrow{+0.71\text{h}}$ Bathpool (`52162`) `00:42Z` (`9.04 mAOD`) $\xrightarrow{+9.29\text{h}}$ Hookbridge (`52118`) `03 Dec 10:00Z` (`7.10 mAOD`, just `5 cm` shy of `7.15 mAOD` pre-spill alert!).
  - Notice how **Storm A (`29 Nov`, dry antecedent)** took **`15.15h`** from Bishops Hull to Hookbridge (`13.24h` from Bathpool), whereas **Storm B2 (`03 Dec`, wet antecedent)** accelerated to **`10.50h`** from Bishops Hull (`9.29h` from Bathpool) — giving residents **8.3–9.5 hours of clean post-confirmation warning** before Hookbridge peaked!

---

## 5. Question 2: Out-of-Sample Crest Timing & Height Error

All models were evaluated strictly out-of-sample (`Train < 2026-02-10` vs. `Test >= 2026-02-10`, or chronological `60/40` for post-July `52233`) at the **causal detection instant $t_{\text{detect}} = t_{\text{up\_peak}} + 1.0\text{h}$**:
- **Persistence (`PersistMAE`):** $\hat{h}_D = h_D(t_{\text{detect}})$
- **Local Trend (`TrendMAE`):** $\hat{h}_D = h_D(t_{\text{detect}}) + 0.5\,\dot{h}_{D,2\text{h}}(t_{\text{detect}})\,\max(0, \hat{\tau} - 1\text{h})$
- **Direct Peak Regression (`PeakTrMAE`):** $\hat{h}_D = a + b\,h_U(t_{\text{up\_peak}})$
- **Causal Remaining-Wave Transfer (`RemWaveMAE`):** $\hat{h}_D = h_D(t_{\text{detect}}) + \max\big(0,\, a + b\,[h_U(t_{\text{up\_peak}}) - h_U(t_{\text{detect}} - \hat{\tau})]_+\big)$ with physical monotonicity $\beta \ge 0$.

| Reach | Split (`Tr/Te`) | Timing MAE (Strat.) | Persist MAE | Local Trend MAE | Direct Peak MAE | Remaining-Wave MAE | Skill vs. Persist | Skill vs. Trend |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Tone: `52108` $\to$ `52109`** | Date (`16/9`) | **3.22h** | `19.3 cm` | `15.0 cm` | `46.5 cm` | **5.7 cm** | **+70.6%** | **+62.2%** |
| **Parrett: `52119` $\to$ `52120`** | Date (`12/15`) | **2.85h** | `14.4 cm` | `12.9 cm` | `35.7 cm` | **8.1 cm** | **+43.7%** | **+37.1%** |
| **Parrett: `52119` $\to$ `52233`** | Chrono (`4/4`) | **6.61h** | `28.1 cm` | `14.1 cm` | `98.5 cm` | **12.4 cm** | **+56.0%** | **+12.6%** |
| **Sowy/KSD: `52157` $\to$ `E9531`** | Date (`19/6`) | **4.15h** | `39.1 cm` | `31.6 cm` | `26.2 cm` | **25.4 cm** | **+35.0%** | **+19.7%** |
| **Tone: `52162` $\to$ `52118` (Tide-Filt.)** | Date (`13/12`) | **4.88h** | `25.4 cm` | `16.5 cm` | `69.3 cm` | **13.0 cm** ($\beta=0^*$) | **+48.7%** | **+20.8%** |
| **Tone: `52109` $\to$ `52118` (Tide-Filt.)** | Date (`10/8`) | **3.75h** | `19.1 cm` | `12.0 cm` | `69.0 cm` | **11.8 cm** ($\beta=0^*$) | **+38.1%** | **+1.4%** |
| **Parrett: `52116` $\to$ `52119`** | Date (`20/12`) | **2.05h** | `12.5 cm` | **5.1 cm** | `27.1 cm` | `12.1 cm` | `+3.4%` | `-137.1%` |

*\*Note on Hookbridge (`52118`) and Direct Peak Regression:* Naive `DirectPeak` (`a + b * h_U`) fails badly across **every** reach (`27–99 cm` MAE) because seasonal penning and antecedent storage shift downstream baseflow by `0.5–1.5 m`. Anchoring on observed $h_D(t_{\text{detect}})$ + remaining unarrived wave (`RemWave`) solves baseflow drift on open channels (`5.7–12.4 cm` MAE), **except** where lateral tributaries dominate (`52116 -> 52119`) or spillway overtopping clamps stage (`52162 -> 52118`, where unconstrained OLS yields `rawSlope = -0.15`).

---

## 6. Question 3: Quantified Failure Modes & `#25` Inland Drain Cross-Check

1. **Estuarine Spring-Tide Backwater Contamination at Hookbridge (`52118`):**
   - Out of `216` raw crests (`>= 0.25m` rise) detected at Hookbridge over 384 days, **`165` (`76.4%`) are astronomical spring-tide backwater bores** (`< 5.95 mAOD`) arriving `+1.0h` to `+2.75h` after Bridgwater High Water (`52124 >= 4.5 mAOD`) during calm Tone baseflow! Any automated Tone wave tracker MUST gate out Hookbridge peaks `< 6.10 mAOD` unless Bathpool (`52162`) rose `>= 0.20m` in the preceding 16 hours.
2. **Spillway Ceiling & Piecewise Coupling (`52118` Hookbridge $\to$ `52127` Curry Moor):**
   - Below `7.15 mAOD` (`30,142` slots), Curry Moor mean 6h rate is **`-0.06 cm/h`** (decoupled). Above the `7.45 mAOD` spillway crest (`3,003` slots in Jan–Feb 2026), Curry Moor rises at **`+0.65 cm/h` mean (`+5.27 cm/h` max)** while Hookbridge itself is hydraulically clamped (`7.45–7.88 mAOD`).
3. **Sluice Threshold Gating at Monk's Leaze (`52233` $\to$ `52157` Beer Wall Sowy):**
   - Below `7.00 mAOD` at Monk's Leaze (`10,686` slots), 95th-percentile 6h rise at Beer Wall is **`0.6 cm`** (clyse closed). Above the `7.20 mAOD` diversion trigger (`872` slots), 95th-percentile 6h rise jumps **20-fold to `11.9 cm`**, with crests arriving `5.5–9.8h` later at Beer Wall.
4. **Reverse-Propagating Tide-Lock Waves on King's Sedgemoor Drain (`E9531` $\leftrightarrow$ `E9094` — `#25` Cross-Check):**
   - Every 12.4 hours, Dunball tidal locking (`H_52163 >= H_E9094`) ponds water behind the outfall (`E9094`) and sends a **backwater wave upstream to Bradney (`E9531`)**. When Dunball gates open, `E9094` peaks and drops **`15 minutes before` Bradney (`MedLag = -0.24h`, `XCorr r = 0.90` at `-0.75h`, `n = 211`)**!
   - **High-Value `#25` Upgrade:** Across `387` out-of-sample Dunball tide locks (`>= 2026-02-10`), adding a zero-intercept Bradney 12.5-hour stage change term (`0.71 * Δh_Bradney_12.5h`) to the `#25` prior-tidal-cycle baseline (`H_E9094(t - 12.5h)`) cuts overall `E9094(t_open)` MAE from `4.29 cm` $\to$ **`3.35 cm`**, and during **rapid winter flood-inflow changes (`|Δh_Bradney_12.5h| >= 15 cm`, `n = 16`)** slashes `E9094(t_open)` error by **61.6%** (`20.3 cm` $\to$ **`7.8 cm`**)!

---

## 7. Concrete Follow-Up Scope (Recommended for Milestone 10)

1. **Follow-Up Ticket A — Purely Observational "Upstream Crest Tracker" Badge (`hydro_engine.js` + Downstream Station Cards):**
   - Scope strictly to **4 validated fluvial pairs**:
     1. `52108` Greenham $\to$ `52109` Bishops Hull (`3.5–8.0h` typical crest lag)
     2. `52109` Bishops Hull / `52162` Bathpool $\to$ `52118` Hookbridge (`6.5–13h` wet / `8–18h` dry, strictly gated on `Bathpool` 16h rise `>= 0.20m` to reject tidal bores)
     3. `52116` Chiselborough $\to$ `52119` Gaw Bridge (`5.0–8.5h` typical crest lag)
     4. `52119` Gaw Bridge $\to$ `52233` Monk's Leaze & `52120` Huish Episcopi (`5–9h` wet / `8–12h` dry)
   - Trigger **only** after upstream has risen `>= 0.25m` (`0.15m` at Greenham/Bishops Hull), passed a confirmed turnaround (`>= 1.0h` falling by `>= 2 cm`), and while downstream is still rising.
   - Microcopy (`[RULE-HUM-01]`): *"Upstream at Gaw Bridge peaked 2.5h ago at 12.05m AOD and is now falling (-0.04 m/hr). Observed crest travel time to Monk's Leaze in wet conditions is typically 5–9 hours."* (**Zero predicted downstream peak height in metres.**)
2. **Follow-Up Ticket B (or fold into `#90` / `#92`):**
   - Promote **`52125` (West Sedgemoor PS river-side)** from optional to mandatory in `#90`, and audit `52234`'s `6.729 mAOD` sensor freeze in station health / flatline diagnostics (`#92`).
   - Optionally fold the `+0.71 * Δh_Bradney_12.5h` inland-inflow term into Dunball KSD (`E9094`) tide-lock outlook if `#25` tide-lock elevation projections are extended.
