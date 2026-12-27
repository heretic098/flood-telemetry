# Somerset Flood Telemetry: Engineering Process & Multi-Agent Governance

**Status:** Authoritative Engineering Governance Standard  
**Governing Rules:** `AGENTS.md` (`[RULE-MOD-01]`, `[RULE-HUM-01]`, `[RULE-CALC-01]`, `[RULE-ENT-01]`, `[RULE-PROC-01]`, `[RULE-SSOT-01]`, `[RULE-FLOW-01]`, `[UI-VIS-01]`)  
**Scope:** Work breakdown planning, issue management, technical design, implementation, and zero-trust verification.

---

## 1. Operating Philosophy: Separation of Duties & Epistemic Humility

In this civic life-safety telemetry platform, **no single agent operates without independent checks and balances**:
- The **Lead Developer** writes features and bugfixes but is **strictly forbidden from reviewing or approving its own work**.
- The **Review Panel** operates with zero trust: code is assumed to contain latent defects, physical falsehoods, memory leaks, or accessibility regressions until empirically proven otherwise.
- The **Human Operator** holds supreme executive governance over priority, scope, and public transparency.

---

## 2. Macro-Level Lifecycle: Work Breakdown Structure (WBS) & Inception

Before code is written, feature requests and architectural milestones progress through the collaborative planning loop:

```mermaid
flowchart TD
    OP["👤 Operator (Human)<br/>Sets strategic intent & priorities"] --> ORCH["🤖 Orchestrator Agent<br/>Synthesizes intent into draft Work Breakdown Structure (WBS)"]
    ORCH --> PANEL["👥 Multi-Disciplinary Review Panel<br/>• Climate & Hydrology Scientist (Datums, Physics, EA API)<br/>• UI/UX Designer (Cognitive load, WCAG, Trichromatic, Penpot)<br/>• Cynical Code Reviewer (DRY, SSOT, Memory Leaks)<br/>• Legal Eagle (OGL v3.0, Crown Copyright, Hedley Byrne)"]
    PANEL -->|"Critiques, stress-tests & identifies hidden risks"| ORCH
    ORCH -->|"Refined WBS signed off by Operator"| GH["📋 Logged GitHub Issues<br/>Scoped, bounded, and mapped to domain invariants"]
```

1. **Strategic Intent:** The human operator identifies platform needs (e.g. monetization, national brand migration, highway passability).
2. **Draft WBS Synthesis:** The orchestrator translates intent into discrete work packages, identifying dependencies, risks, and required invariants.
3. **Review Panel Critique:** Specialized domain subagents (running at or above the `[RULE-MOD-01]` model quality floor via `Model: 'inherit'` or pinned `swarm` workers) critique the draft:
   - *Hydrology:* Verifies mAOD datums, 5-class taxonomy, and downhill hydraulic invariants.
   - *UI/UX:* Evaluates visual hierarchy, color safety zones (`[UI-COL-01]`), interactive scrubbing, and Penpot prototype readiness.
   - *Cynical Auditor:* Enforces single source of truth (`[RULE-SSOT-01]`), DRY layout architecture, and state lifecycle.
   - *Legal:* Verifies OGL v3.0 licensing compliance, Crown copyright attribution, and disclaimer shielding.
4. **Issue Creation:** The orchestrator logs unambiguous, well-scoped GitHub issues containing clear acceptance criteria.

---

## 3. Micro-Level Lifecycle: Feature & Issue Execution Pipeline

Every GitHub issue progresses through a mandatory 5-gate pipeline (with a Penpot prototyping sub-gate for UI-bearing issues):

```mermaid
sequenceDiagram
    autonumber
    participant DEV as Lead Developer / UI-UX (Floor+ Tier)
    participant PEN as Penpot MCP Canvas
    participant PANEL as Review Panel (Floor+ Tier)
    participant CI as Automated Verification Pipeline
    participant AUDIT as Cynical Code Reviewer (High/Argon)
    participant PROD as Production / Deployment

    Note over DEV,PANEL: Phase 1: Design, Visual Prototype & Pre-Implementation Review
    DEV->>DEV: Gate 1 & 2A: Ingest Issue & Draft Technical Design Spec
    opt UI-Bearing Issue (New Views, Widgets, Charts, or Badges)
        DEV->>PEN: Gate 2B: Compose State Matrix on 02_* using 01_Design_System_&_Tokens
        PEN->>DEV: Analyze bounds (analyzeDescendants) & export_shape (PNG)
    end
    DEV->>PANEL: Gate 3: Submit Technical Spec + Penpot PNGs
    PANEL->>DEV: Critique Design (Hydrology, UX/APCA, Microcopy, Architecture, Security)
    
    Note over DEV,CI: Phase 2: Implementation & Verification Gates
    DEV->>DEV: Gate 4: Implement Code, Data Contracts, Token Sync & Unit Tests
    DEV->>CI: Execute ESLint Scope Analysis (no-undef)
    DEV->>CI: Execute Clean-Room Unit & Invariant Suite (npm run test:clean:quiet)
    DEV->>CI: Execute Headless Chrome Snapshot Audit (npm run snapshot)
    
    Note over AUDIT,PROD: Phase 3: Independent Review & Sign-Off
    DEV->>AUDIT: Gate 5: Handoff PR, Test Proof, Chrome PNGs & Approved Penpot PNGs
    AUDIT->>AUDIT: Zero-Trust Audit against Rubrics A-F & Visual Parity Check
    AUDIT->>AUDIT: Visually inspect /tmp/flood-snapshots/*.png vs Penpot PNGs via read_file
    alt Review Verdict: REJECTED / WARN
        AUDIT->>DEV: Issue Mandatory Amendments
        DEV->>DEV: Remediate & Re-trigger Pipeline
    else Review Verdict: PASS / APPROVED
        AUDIT->>PROD: Formal Sign-Off -> Merge & Fly.io Deploy
    end
```

### Gate 1: Issue Ingestion & Invariant Scoping
- The developer reviews the issue, identifies relevant physical invariants (`[RULE-HUM-01]` through `[RULE-THRESH-01]`), and checks whether the change requires UI prototyping (Gate 2B) or is strictly backend/data-only.
- **Shift-Left Third-Party Licensing Brief:** Whenever an issue introduces a new external dataset or licence (e.g. `CC BY-SA 4.0` alongside `OGL v3.0`), lock down table/API segregation, attribution strings, and JSON-LD licence requirements at Gate 1 before writing code rather than retrofitting across templates after UI completion.

### Gate 2: Technical Design & Visual Prototyping
- **Gate 2A (Technical Architecture Spec):** Before writing production code, the developer produces a design spec covering data contracts, layout partials, state lifecycle, and error boundaries.
  - **Contract Freeze & Data-First Backfill Plan:** Freeze both REST schemas (`src/js/contracts/`) and shared JS module `options`/return signatures (`@typedef` / JSDoc) in Gate 2A before spawning parallel Gate 4 `share` tracks (requiring cross-module caller-to-callee integration tests). For any new time-series or historical source, scope a resumable backfill/seed script as part of ingestion (not a post-UI afterthought).
- **Gate 2B (Penpot Pre-Implementation Prototype — Required for UI-Bearing Issues):**
  - Instead of writing throwaway DOM/CSS spikes (`[RULE-PROC-01]`), the `ui_ux_designer` subagent prototypes new screens, cross-screen widgets, or significant visual changes in Penpot (`02_*` boards) using tokens and library components from `01_Design_System_&_Tokens`.
  - **Screenshot-Anchored Baselines for Modified Targets:** Whenever a change modifies an existing card or panel, the prototyping agent MUST capture the live target card/panel via `npm run snapshot` (desktop `1440px` and mobile `375px`) and embed the real PNG(s) in Penpot as the locked **Baseline** — never redraw the target card from memory as a simplified wireframe. Split the real screenshot at the exact DOM insertion seam and composite the new Penpot vector component directly between the real top and bottom slices so true height, visual weight, and spacing are immediately visible. Untouched surrounding cards and chrome may remain sparse schematic placeholders.
  - **Keep Vector Work Focused on What Is New:** Spend full Penpot vector fidelity on the new or modified components (`02_Component_*` across all states and breakpoints) and composite them onto real screenshots of the modified target card/panel.
  - **Mandatory 4-Line DOM Change Manifest:** Every Gate 2B board/spec modifying an existing view MUST include an explicit change manifest:
    - **UNCHANGED:** existing sections preserved verbatim.
    - **INSERTED AT:** exact DOM anchor (e.g. inside `#card-52163`, after `.hero-spillway-banner` and before `.sparkline-container`).
    - **MODIFIED:** specific existing elements changed (or `None`).
    - **REMOVED:** specific existing elements deleted (or `None — additive only`).
    - **Anti-Deletion Rule:** Nothing omitted from a mockup or cropped out of a board may ever be deleted in code unless explicitly listed under `REMOVED` and signed off by the Human Operator.
  - Every UI prototype MUST cover a **4-State Matrix** on the canvas:
    1. *Nominal / Baseline* state (anchored to real production screenshot).
    2. *Active / Elevated* telemetry state.
    3. *Degraded / Offline / Stale Telemetry* fallback (`[ARCH-RESI-01]`).
    4. *Responsive Breakpoints* (`1440px` desktop context and `375px` mobile viewport).
  - **Gate 2B Baseline Parity Check:** Before submitting to Gate 3, the prototyping agent runs `penpotUtils.analyzeDescendants()` to verify zero containment/overflow violations and `>= 44x44px` interactive hit targets, exports PNGs via `export_shape`, and visually compares the Penpot baseline against `/tmp/flood-snapshots/*.png` via `read_file`. If the baseline diverges from production, stop and re-anchor it before cloning into state matrices.
  - **Penpot Chunking & Hard Stop Rule:** Never build multiple large boards in a single `execute_code` call (build 1 board per call so Penpot's automatic save does not hit MCP Gateway Timeout). If Penpot MCP fails or times out, **stop and report the block to the Human Operator** — never silently skip Gate 2B visual prototypes and jump to Gate 4 implementation without explicit operator sign-off.

### Gate 3: Review Panel Design Critique
- The design is stress-tested by the review panel before production code is written.
- For UI-bearing issues, the Review Panel (`climate_hydrology_scientist`, `ui_ux_designer`, `code_reviewer`, `legal_eagle`) and Human Operator inspect the exported **Penpot PNGs** directly via `read_file` alongside the technical spec:
  - *UI/UX* checks trichromatic vs. precipitation color separation (`[UI-COL-01]`), unified scales across adjacent legends/meters, APCA contrast, and Triple Encoding.
  - *UI/UX & Legal* audit **every** literal user-facing string (buttons, pills, summary strips, empty states, SMS/WhatsApp `Copy Update` exports) for plain English (`[UI-COPY-01]` — zero `Sitrep`, `Physical Assets`, `Hedley Byrne`, or raw DB IDs in resident copy) and 1:1 summary-vs-heading verb/count parity before Human Operator Gate 3B review.
  - *Hydrology & Legal* audit visible labels, units (`m`/`mAOD`, `mm`, `mm/h`, `h` — never cumecs), and epistemic/provenance microcopy (`[RULE-HUM-01]`, `[RULE-PROV-01]`).
- If the design introduces uncalibrated estimates, cumec calculations, duplicated HTML chrome, color collisions, or inaccessible touch targets, it is rejected at Gate 3 before code is written.

### Gate 4: Implementation & Automated Verification Gates
- Code is written under strict constraints:
  - **Design-to-Code Handoff & Token Parity (`[RULE-SSOT-01]`):** Extract layout structure, spacing, and token references from the approved Penpot board (`penpot.generateStyle()` / `penpot.generateMarkup()`), splitting isolated widgets into canonical templates (`[ARCH-VIEW-01]`). Any new semantic token or reusable component approved in Penpot MUST be synchronized between `01_Design_System_&_Tokens` and `:root` in `src/css/styles.css`.
  - **Contract Boundary:** Ingestion and API endpoints must validate schemas via `src/js/contracts/` (`[ARCH-DATA-01]`).
  - **Presentation DRY:** Shared layout shells must use server partials or template injection (`[ARCH-VIEW-01]`).
  - **State Lifecycle:** Controllers must manage timers defensively (`[ARCH-CTRL-01]`).
- The developer must pass all automated verification gates:
  1. *Static Scope Analysis:* `npm run lint` (`eslint` with `no-undef`).
  2. *Clean-Room Unit, Boundary & Contract Suite:* `npm run test:clean:quiet` (all tests passing with 0 failures against a hermetic database, `[RULE-TEST-02]`), including `> limit` fixtures for archive/list caps (`rendered rows === header count`), stale/offline (`0/N` gauges `NULL != 0.0 mm`) DOM assertions, and caller-to-callee fallback integration tests.
  3. *Seed Real Multi-Day Telemetry Before UI Verification:* For time-series features, run the resumable backfill/seed script against local `telemetry.db` before UI verification so screenshots and interactive checks exercise real recent weather (e.g. multi-day rain/flood windows) instead of empty or fallback-only states.
  4. *Empirical Snapshot, Adversarial Transition & Interactive Parity Suite:* `npm run snapshot` (Headless Chromium driving `/usr/bin/google-chrome` with 0 console errors and verified DOM node assertions), plus live interactive Chromium verification of real clicks, drags, and state transitions before handoff to Gate 5:
     - **Adversarial Real-Data Fixtures (No Happy-Path-Only Testing):** Time-series, replay, and camera features MUST be tested against (a) a **multi-day buffer gap** (verifying step controls advance to a distinct frame/URL instead of repeating the same frame), (b) a **multi-week-old custom date range** (verifying zero false `SENSOR OFFLINE` / staleness alarms evaluated against `Date.now()`), and (c) an **out-of-window timestamp** (verifying stage readouts never silently display a different day's value).
     - **State-Transition & DOM-Identity Assertions:** Exercise transitions (`night → daylight`, `replay → Return to Live`, `modal open → close`, slider drag `input → change`), assert that `<input type="range">` DOM nodes preserve object identity across async fetches (`sliderAfter === sliderBefore`, banning `innerHTML` mid-drag teardown), and assert that stepped/scrubbed images actually change `src` and render (`img.naturalWidth > 0`).
     - **Real Viewport Fold & Zero-Warning Gate:** Verify modals/drawers at realistic `1440×900` / `1920×1080` and `375×812` viewports (not only tall full-page screenshots) so primary transport controls sit above the modal scroll fold, and trap browser console a11y/focus warnings (e.g. `Blocked aria-hidden ... retained focus`).

### Gate 5: Independent Cynical Code Review
- The Cynical Reviewer reviews the PR with zero trust, verifies clean-room test outputs, inspects `/tmp/flood-snapshots/*.png` via `read_file`, compares UI-bearing changes against their **approved Gate 3 Penpot PNG exports** for visual/copy parity, and issues a structured **PASS / FAIL / WARN** report.
- **Single-Pass Batched Audit:** Run all required independent reviews (Cynical Code, Security, UI/UX, Legal) in parallel against the complete implementation and apply all amendments in one consolidated fix pass rather than staggered review/fix loops.
- **Pre-Flight Release Auth Check:** Before starting any git push, Fly.io deploy, or production backfill sequence, run `gh auth status` and `flyctl auth whoami` upfront so expired credentials are refreshed once before execution begins.
- **Mandatory Sign-Off & Version Check Before Ship:** No matter how small the change (including CSS/copy polish), do **not** run `git commit`, `git push`, or `flyctl deploy` until Gate 5 reviews pass, `package.json` version bump (`patch`/`minor`/unchanged) is explicitly confirmed, and the Human Operator gives the go-ahead.
- **Post-Deploy Live Sanity Check:** After every `flyctl deploy`, inspect live `/api/status`, `/api/events?window=all`, and rendered UI (including `Archive` row-count parity via Chromium or `curl`) to verify version string, physical consistency, and zero stale assumptions.

---

## 4. Retrospective Loop: Incident-Driven Governance

When defects, omissions, or process gaps escape into the codebase, the team executes a **Retrospective Conversion**:
1. **Never rely on human memory or goodwill:** If a failure mode occurred, it was because a structural gate was missing.
2. **Convert failures into automated gates:**
   - *Example 1 (Silent runtime crash):* Headless Chrome CLI exited 0 on an empty DOM $\to$ Implemented Puppeteer console error trapping and DOM node count assertions in `capture_views.js`.
   - *Example 2 (Scope reference error):* Undeclared variable crashed runtime $\to$ Chained ESLint `no-undef` into `npm test`.
   - *Example 3 (400-line DRY violation):* Reviewer missed duplicated HTML because it checked diff consistency $\to$ Codified `[ARCH-VIEW-01]` in `ARCHITECTURAL_PRINCIPLES.md` and added an HTML Markup DRY gate to `SKILL.md`.
   - *Example 4 (Happy-path & initial-state blindspot in `v2.12.5`):* Unit tests and initial-state snapshots passed while live browser testing caught `-15m` stuck across a 4-day camera gap, `innerHTML` tearing down `#timemachine-scrubber-slider` mid-drag, stale `"Low-light / dark frame"` text persisting on night→daylight scrub, 24h stage values leaking onto 4-day-old frames, `SENSOR OFFLINE (1106h old)` on November custom date ranges, and `aria-hidden` focus warnings on modal close $\to$ Codified the Gate 2B Penpot Chunking & Hard Stop Rule, Gate 4 Adversarial Real-Data / State-Transition / DOM-Identity / Viewport Fold gates, and permanent regression tests in `tests/camera_time_machine.test.js`.
