/**
 * Shared Accessible Camera Modal, Event Visual Evidence Inspector & Disambiguation Drawer Controller
 *
 * Provides:
 * 1. Event Visual Evidence Inspector (Issue #24 / Phase 3):
 *    - Interactive ±60m Transition Sequence Player ("Little Video" flipbook scrubber with Play/Pause,
 *      ◀/▶ frame step, 1x/2x speed, and Start/Peak/End phase pins).
 *    - Keyframe Inspector (EVENT_START, EVENT_PEAK, EVENT_END) with temporal correlation Δt audit.
 *    - Side-by-Side / Stacked Before & After Transition Comparison.
 *    - Nighttime & Mixed Day/Night Resilience (`NIGHT_TELEMETRY` high-contrast sensor verification card).
 * 2. Community Camera Field Guide & Disambiguation Drawer (Issue #18):
 *    - Layperson guidance and optical ground-truth field-of-view fidelity for third-party community
 *      webcams hosted by thecfh.org and the Environment Agency.
 *
 * Invariants:
 * - [RULE-CAM-01]: Optical Camera Ground-Truth Invariant (Field-of-View Fidelity).
 *   Strictly describe what camera lenses physically capture (weir crests, carriageways,
 *   staff gauges, pump discharge plumes). Never claim optical verification of internal
 *   submerged sluice gates, penstocks, pump impellers, or council gate padlocks.
 * - [RULE-ENT-01]: Canonical Tripartite Entity Invariant (asset_type -> asset_name -> status).
 * - [RULE-SUB-01] & [RULE-CALC-01]: Empirical substantiation; zero volumetric/cumec speculation.
 * - [UI-ACC-01] WCAG 2.1 AA Accessibility: role="dialog", aria-modal="true", keyboard focus trapping,
 *   Escape dismissal, ArrowLeft/ArrowRight frame stepping, Space play/pause, >= 44x44px touch targets.
 */

import { escapeHTML, escapeAttr } from './dom_utils.js';
import { formatPlainEnglishTransition } from './state_labels.js';
import { STAFF_GAUGE_CAMERA_MAP } from '../staff_gauge_cameras.js';

const CAMERA_TIME_MACHINE_META = Object.freeze({
  dunball_northern_flap: Object.freeze({
    shortName: 'Dunball Northern Flap',
    name: 'Dunball Northern Tidal Flap Sluice',
    siteKey: 'dunball',
    description: 'Downstream northern gravity flap door discharging King\'s Sedgemoor Drain into Parrett Estuary.',
    lookFor: 'Gravity flap door open discharging inland water at low tide; sealed shut by estuarine backpressure at high tide.'
  }),
  dunball_southern_flap: Object.freeze({
    shortName: 'Dunball Southern Flap',
    name: 'Dunball Southern Tidal Flap Sluice',
    siteKey: 'dunball',
    description: 'Downstream southern gravity flap door and lower concrete apron.',
    lookFor: 'Tidal water elevation relative to the outfall headwall sill.'
  }),
  dunball_ksd_approach: Object.freeze({
    shortName: 'Dunball KSD Approach',
    name: 'Dunball King\'s Sedgemoor Drain Upstream Approach',
    siteKey: 'dunball',
    description: 'Inland King\'s Sedgemoor Drain (KSD) approach basin, road bridge, and penstock headwall deck upstream of Dunball Sluice.',
    lookFor: 'Inland KSD water elevation against the sheet-piled bank walls and surface draw toward the sluice penstocks.'
  }),
  dunball_pump_pipework: Object.freeze({
    shortName: 'Dunball Pump Outfall',
    name: 'Dunball High-Volume Pump Outfall & Tidal Bank',
    siteKey: 'dunball',
    description: 'Rock-armoured tidal bank, mudflat outfall channel into the River Parrett, and high-volume delivery pipe manifold (top-left).',
    lookFor: 'Turbulent surface boiling and white foam plumes in the tidal outfall channel below the green delivery pipes during active pumping.'
  }),
  hookbridge_crest: Object.freeze({
    shortName: 'Hookbridge Spillway',
    name: 'Hookbridge Spillway Engineered Weir Crest',
    siteKey: 'hookbridge',
    description: 'Concrete and grassed weir crest (7.45m AOD) separating River Tone from Curry Moor flood storage basin.',
    lookFor: 'Lateral water contact and turbulent cascade over the surveyed 7.45m AOD weir crest into Curry Moor.'
  }),
  currymoor_ps: Object.freeze({
    shortName: 'Currymoor Pumping Station',
    name: 'Currymoor Pumping Station Intake Weed Screens',
    siteKey: 'currymoor',
    description: 'Overhead view from the pumphouse looking down onto the concrete intake bays and angled steel weed screens (trash racks) on the Curry Moor drainage side.',
    lookFor: 'Water elevation against the concrete intake bay divider walls and floating weed or debris accumulation on the angled steel trash racks.'
  }),
  stanmoor_ps: Object.freeze({
    shortName: 'Stanmoor Pumping Station',
    name: 'Stanmoor Pumping Station Intake Basin & Weed Screens',
    siteKey: 'currymoor',
    description: 'Stanmoor pumping station drainage collection basin and twin angled steel weed screens bordering the River Tone.',
    lookFor: 'Water elevation in the Stanmoor collection basin and duckweed or debris build-up against the twin intake screens.'
  }),
  athelney_spillway: Object.freeze({
    shortName: 'Athelney Spillway',
    name: 'Athelney Spillway Embankment & Meadow',
    siteKey: 'baltmoor',
    description: 'Grassed Athelney Spillway overflow embankment and meadow (7.35m AOD crest) governing cascade from Curry Moor toward Cuts Road.',
    lookFor: 'Sheet water standing across the grassed spillway meadow or overtopping the 7.35m AOD embankment crest (note: lens frames the grass spillway meadow, not the Cuts Road asphalt carriageway).'
  }),
  athelney_gauge: Object.freeze({
    shortName: 'Athelney Staff Gauge',
    name: 'Athelney Spillway Crest Staff Gauge Board',
    siteKey: 'baltmoor',
    description: 'Close-up of a vertical staff gauge board on a timber fence post at the Athelney Spillway, standing in dry grass. Decimetre graduations run either side of a white zero band; the zero band is not surveyed, so the marks are not metres AOD.',
    lookFor: 'Normally dry. Floodwater reaching the post and the water edge against its decimetre marks, which only happens in extreme floods when the spillway is running.'
  }),
  baltmoor_wall: Object.freeze({
    shortName: 'Baltmoor Wall',
    name: 'Baltmoor Wall Parrett Flood Bank Defence (Temporary Deployment)',
    siteKey: 'baltmoor',
    description: 'Temporary deployment camera position on the Baltmoor Wall flood defence embankment (7.80m AOD crest) between East Lyng and Athelney.',
    lookFor: 'Water stage encroaching on the engineered Baltmoor Wall embankment crest (camera offline outside active Environment Agency flood deployments).'
  }),
  saltmoor_river: Object.freeze({
    shortName: 'Saltmoor River',
    name: 'Saltmoor Pumping Station River Parrett & Outfall',
    siteKey: 'saltmoor',
    description: 'Permanent view across the embanked River Parrett channel and foreground discharge pipe manifold at Saltmoor Pumping Station.',
    lookFor: 'River Parrett water stage relative to the grassy flood embankments and turbulent discharge boil from the foreground pumping station pipework.'
  }),
  saltmoor_drain: Object.freeze({
    shortName: 'Saltmoor Drain',
    name: 'Saltmoor Pumping Station Intake Screen',
    siteKey: 'saltmoor',
    description: 'Saltmoor pumping station landward drainage channel and angled steel intake trash rack.',
    lookFor: 'Moor drainage water elevation in the stone-lined intake channel and debris accumulation on the steel weed screen.'
  }),
  northmoor_ps: Object.freeze({
    shortName: 'Northmoor Intake Screen',
    name: 'Northmoor Pumping Station Intake Screen',
    siteKey: 'saltmoor',
    description: 'Close-up view of the Northmoor pumping station angled steel intake weed screen bars and collection sump water surface.',
    lookFor: 'Water stage and floating weed or duckweed accumulation directly against the angled steel intake screen bars.'
  }),
  northmoor_drain: Object.freeze({
    shortName: 'Northmoor Main Drain',
    name: 'Northmoor Main Drain Approach Channel',
    siteKey: 'saltmoor',
    description: 'Wide view along the Northmoor Main Drain approach rhyne conveying moorland water toward Northmoor Pumping Station.',
    lookFor: 'Drainage channel water level relative to the vegetated rhyne banks and surface flow movement toward the pumping station.'
  }),
  westonzoyland_ps: Object.freeze({
    shortName: 'Westonzoyland Engine Rhyne',
    name: 'Westonzoyland Pumping Station Engine Rhyne & Staff Gauge',
    siteKey: 'saltmoor',
    description: 'Overhead view of the Westonzoyland pumping station intake: angled steel weed screen on the right of the shot, with a vertical metric staff gauge board showing the level of the drain coming into the station.',
    lookFor: 'Drain water level against the vertical metric staff gauge board and weed accumulation on the intake trash rack.'
  }),
  monks_leaze_clyse: Object.freeze({
    shortName: "Monk's Leaze Clyse",
    name: "Monk's Leaze Clyse Sluice Gate Lift Board & Water Level Board",
    siteKey: 'monksleaze',
    description: 'Close-up of the Monk\'s Leaze Clyse concrete sluice headwall and vertical lifting chain, with two metric boards: the left board shows the sluice gate height (lift position), and the right board shows the water level.',
    lookFor: 'Left board: sluice gate height (gate lift position, not water level). Right board: water level against its graduations. Also surface flow turbulence passing under the clyse headwall.'
  }),
  allermoor_spillway: Object.freeze({
    shortName: 'Allermoor Spillway',
    name: 'Allermoor Spillway & River Parrett Intake',
    siteKey: 'monksleaze',
    description: 'Wide view framing the River Parrett on the left and the Allermoor Spillway bankfull overflow embankment / Sowy Flood Relief Channel intake on the right.',
    lookFor: 'River Parrett floodwater overtopping the bankfull spillway crest into the Sowy intake embayment on the right.'
  }),
  oath_lock_sluice: Object.freeze({
    shortName: 'Oath Lock Sluice',
    name: 'Oath Lock Penning Sluice Twin Radial Gates',
    siteKey: 'monksleaze',
    description: 'Downstream view of the twin steel penning gates across the River Parrett at Oath Lock.',
    lookFor: 'River Parrett stage against the twin steel sluice gates and turbulent white-water discharge passing beneath or over the gates.'
  }),
  beer_wall: Object.freeze({
    shortName: 'Beer Wall Culverts',
    name: 'Beer Wall Lang Acre Culverts & Relief Channel',
    siteKey: 'beerwall',
    description: 'Twin rectangular concrete box culverts and wingwall headwall conveying Sowy / Beer Wall flood relief (7.30m AOD threshold) beneath the A372 corridor.',
    lookFor: 'Water elevation in the approach channel relative to the twin rectangular concrete box culvert soffits and concrete wingwalls.'
  }),
  beer_wall_sluice_gb: Object.freeze({
    shortName: 'Beer Wall Sluice Board',
    name: 'Beer Wall Sluice Culvert Gates & Staff Gauge Board',
    siteKey: 'beerwall',
    description: 'Close-up of the Beer Wall sluice concrete culvert bays and vertical metric staff gauge board.',
    lookFor: 'Water meniscus against the vertical metric staff gauge board on the central concrete pier.'
  }),
  beazeley_spillway: Object.freeze({
    shortName: 'Beazeley Spillway',
    name: 'Beazeley Spillway Embankment & Sowy Channel',
    siteKey: 'beerwall',
    description: 'Wide view along the grassed Beazeley Spillway flood embankment and adjacent Sowy / KSD channel.',
    lookFor: 'High water stage in the left-hand channel approaching or spilling across the grassed Beazeley Spillway crest.'
  }),
  huish_episcopi_ps: Object.freeze({
    shortName: 'Huish Episcopi Intake',
    name: 'Huish Episcopi Pumping Station Intake & Staff Gauge',
    siteKey: 'currymoor',
    description: 'Huish Episcopi pumping station twin angled steel weed screens and vertical metric staff gauge board (1m–3m markings) serving the Wet Moor / Muchelney basin.',
    lookFor: 'Water elevation against the vertical metric staff gauge board on the concrete wingwall and debris on the twin intake screens.'
  }),
  midelney_ps: Object.freeze({
    shortName: 'Midelney Intake',
    name: 'Midelney Pumping Station Intake & Staff Gauge',
    siteKey: 'currymoor',
    description: 'Midelney pumping station twin angled steel weed screens and rear vertical metric staff gauge board serving the River Isle / Wet Moor floodplain.',
    lookFor: 'Floodwater stage against the rear vertical metric staff gauge board and concrete divider piers.'
  }),
  west_sedgemoor_ps: Object.freeze({
    shortName: 'West Sedgemoor Intake',
    name: 'West Sedgemoor Pumping Station Intake & Staff Gauge',
    siteKey: 'currymoor',
    description: 'Overhead view of the West Sedgemoor pumping station drain intake: angled steel weed screen on the right of the shot, with a vertical metric staff gauge board on the concrete wall.',
    lookFor: 'Drain water level against the vertical metric staff gauge board and debris build-up on the intake trash rack.'
  })
});

const STATION_CAMERA_DEFAULTS = Object.freeze({
  '52163': ['dunball_northern_flap', 'dunball_southern_flap', 'dunball_ksd_approach', 'dunball_pump_pipework'],
  dunball_outfall: ['dunball_northern_flap', 'dunball_southern_flap', 'dunball_ksd_approach', 'dunball_pump_pipework'],
  E9094: ['dunball_ksd_approach', 'dunball_northern_flap'],
  '52118': ['hookbridge_crest', 'stanmoor_ps'],
  hookbridge: ['hookbridge_crest', 'stanmoor_ps'],
  '52127': ['currymoor_ps', 'stanmoor_ps'],
  curry_moor: ['currymoor_ps', 'stanmoor_ps'],
  cuts_road: ['athelney_spillway', 'athelney_gauge'],
  '52158': ['baltmoor_wall'],
  baltmoor_wall: ['baltmoor_wall'],
  '52159': ['northmoor_ps', 'northmoor_drain', 'saltmoor_drain', 'saltmoor_river', 'westonzoyland_ps'],
  northmoor: ['northmoor_ps', 'northmoor_drain', 'saltmoor_drain', 'saltmoor_river', 'westonzoyland_ps'],
  '52233': ['monks_leaze_clyse', 'allermoor_spillway', 'oath_lock_sluice'],
  '52234': ['monks_leaze_clyse', 'allermoor_spillway', 'oath_lock_sluice'],
  monks_leaze_clyse: ['monks_leaze_clyse', 'allermoor_spillway', 'oath_lock_sluice'],
  allermoor_spillway: ['allermoor_spillway', 'monks_leaze_clyse', 'oath_lock_sluice'],
  '52157': ['beer_wall', 'beer_wall_sluice_gb', 'beazeley_spillway'],
  beer_wall: ['beer_wall', 'beer_wall_sluice_gb', 'beazeley_spillway'],
  '52120': ['huish_episcopi_ps', 'midelney_ps'],
  '52153': ['midelney_ps', 'huish_episcopi_ps'],
  muchelney_access: ['huish_episcopi_ps', 'midelney_ps'],
  '52155': ['west_sedgemoor_ps'],
  west_sedgemoor: ['west_sedgemoor_ps']
});

let defaultControllerInstance = null;

const ASSET_TO_GUIDE_SITE = Object.freeze({
  dunball_outfall: 'dunball',
  dunball_ksd: 'dunball',
  hookbridge: 'hookbridge',
  curry_moor: 'currymoor',
  cuts_road: 'baltmoor',
  athelney_spillway: 'baltmoor',
  baltmoor_wall: 'baltmoor',
  stan_moor_road: 'baltmoor',
  a361_burrowbridge: 'baltmoor',
  northmoor: 'saltmoor',
  moorland_new_cut_road: 'saltmoor',
  beer_wall: 'beerwall',
  beer_wall_a372: 'beerwall',
  monks_leaze_clyse: 'monksleaze',
  allermoor_spillway: 'monksleaze',
  muchelney_access: 'currymoor',
  new_road_curry: 'currymoor',
  bicknells_bridge_access: 'currymoor'
});

const ASSET_DISPLAY_NAMES = Object.freeze({
  dunball_outfall: 'Dunball Tidal Outfall (52163)',
  hookbridge: 'Hookbridge Spillway (52118)',
  curry_moor: 'Curry Moor Polder Basin (52127)',
  cuts_road: 'Cuts Road • East Lyng ↔ Athelney',
  baltmoor_wall: 'Baltmoor Wall Spillway (52158)',
  northmoor: 'Northmoor & Saltmoor Basin (52159)',
  beer_wall: 'Beer Wall Spillway & Sluices (52157)',
  monks_leaze_clyse: "Monk's Leaze Clyse Sluice (52233)",
  allermoor_spillway: 'Allermoor Spillway',
  muchelney_access: 'Muchelney Spine Road (Langport ↔ Muchelney)',
  a361_burrowbridge: 'A361 East Lyng ↔ Burrowbridge',
  new_road_curry: 'New Road (West Sedgemoor ↔ North Curry)',
  bicknells_bridge_access: "Bicknell's Bridge & Drayton Lane",
  moorland_new_cut_road: 'Moorland / Fordgate (Northmoor Road)',
  stan_moor_road: 'Stan Moor Road (Stoke St Gregory ↔ Burrowbridge)',
  beer_wall_a372: 'A372 Beer Wall Causeway (Othery ↔ Aller)'
});

const STATE_SYMBOLS = Object.freeze({
  PASSABLE: '🟢',
  ENCROACHING: '🟡',
  IMPASSABLE: '🔴',
  SECURE: '🟢',
  NEAR_CREST: '🟡',
  OVERTOPPING: '🔴',
  STANDBY: '⚪',
  DUTY_PUMPING: '🟢',
  MOBILE_ORDERED: '🟡',
  MOBILE_ACTIVE: '🔴',
  CRITICAL: '🚨',
  DISCHARGING: '🔵',
  TIDE_LOCKED: '🕒',
  CLOSED: '⚪',
  DIVERTING: '🟢',
  THROTTLED: '🟡',
  REVERSE_LOCK: '🟠',
  NORMAL: '🟢',
  ALERT: '🔴'
});

export class CameraModalController {
  /**
   * @param {object} options
   * @param {string} [options.modalId='camera-guide-modal']
   * @param {Record<string, object>} [options.fieldGuides={}]
   * @param {string} [options.defaultSiteKey='dunball']
   */
  constructor(options = {}) {
    this.modalId = options.modalId || 'camera-guide-modal';
    this.fieldGuides = options.fieldGuides || {};
    this.defaultSiteKey = options.defaultSiteKey || 'dunball';
    this.fetchFn = options.fetchFn || (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);

    this.activeTriggerElement = null;
    this.backdrop = null;

    // Event Visual Evidence State (Issue #24)
    this.eventsById = new Map();
    this.eventsByAsset = new Map();
    this.activeTab = 'guide'; // 'evidence' | 'timemachine' | 'guide'
    this.activeSiteKey = this.defaultSiteKey;
    this.activeEvent = null;
    this.evidenceViewMode = 'sequence'; // 'sequence' | 'keyframes' | 'compare'
    this.selectedPhase = 'peak'; // 'start' | 'peak' | 'end'
    this.sequenceIndex = 0;
    this.isPlaying = false;
    this.playbackSpeed = 1; // 1 (650ms) | 2 (325ms)
    this.playbackTimer = null;
    this.compareSwapped = false;
    this.useDawnFallbackInCompare = false;

    // 7-Day Buffered Camera Time-Machine State (Issue #127)
    this.timeMachineState = null;
    this.timeMachinePlaying = false;
    this.timeMachinePlaybackSpeed = 1;
    this._timeMachinePlayTimer = null;
    this._timeMachineDebounceTimer = null;
    this._timeMachineAbortController = null;

    this._handleKeyDown = this._handleKeyDown.bind(this);
    this._handleBackdropClick = this._handleBackdropClick.bind(this);
    this.close = this.close.bind(this);

    if (this.modalId === 'camera-guide-modal' && !defaultControllerInstance) {
      defaultControllerInstance = this;
    }
  }

  /**
   * Registers correlated telemetry events so delegated triggers (`[data-visual-evidence-event-id]`
   * and `[data-visual-evidence-asset]`) can open the Visual Evidence inspector directly.
   *
   * @param {Array<object>} events
   */
  setEventsCatalog(events = []) {
    if (!Array.isArray(events)) return;
    this.eventsById.clear();
    this.eventsByAsset.clear();
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      if (ev.id !== undefined && ev.id !== null) {
        this.eventsById.set(String(ev.id), ev);
      }
      if (ev.asset_id) {
        const existing = this.eventsByAsset.get(ev.asset_id);
        // Prefer events that have camera_evidence or are ACTIVE
        if (!existing || (ev.camera_evidence && !existing.camera_evidence) || ev.status === 'ACTIVE') {
          this.eventsByAsset.set(ev.asset_id, ev);
        }
      }
    }
  }

  /**
   * Normalizes arbitrary site strings to canonical guide keys
   */
  normalizeSiteKey(siteKey) {
    if (!siteKey || typeof siteKey !== 'string') return this.defaultSiteKey;
    if (ASSET_TO_GUIDE_SITE[siteKey]) return ASSET_TO_GUIDE_SITE[siteKey];
    const key = siteKey.toLowerCase().replace(/[^a-z0-9]/g, '');

    if (this.fieldGuides[key]) return key;

    for (const canonicalKey of Object.keys(this.fieldGuides)) {
      if (key.includes(canonicalKey) || canonicalKey.includes(key)) {
        return canonicalKey;
      }
    }
    return this.defaultSiteKey;
  }

  /**
   * Generates or retrieves the modal DOM container
   */
  getOrCreateModalDOM() {
    if (typeof document === 'undefined') return null;

    let backdrop = document.getElementById(this.modalId);
    if (backdrop) {
      this.backdrop = backdrop;
      return backdrop;
    }

    backdrop = document.createElement('div');
    backdrop.id = this.modalId;
    backdrop.className = 'camera-guide-backdrop';
    backdrop.setAttribute('role', 'presentation');
    backdrop.setAttribute('aria-hidden', 'true');

    backdrop.innerHTML = `
      <div class="camera-guide-dialog" role="dialog" aria-modal="true" aria-labelledby="camera-guide-title">
        <div class="camera-guide-handle" aria-hidden="true"></div>
        <div class="camera-guide-header">
          <div class="camera-guide-title-wrap">
            <span class="guide-header-icon" id="camera-modal-header-icon" aria-hidden="true">🧭</span>
            <div>
              <h3 id="camera-guide-title" class="camera-guide-title">Community Camera Field Guide</h3>
              <p id="camera-guide-subtitle" class="camera-guide-subtitle">Optical Ground-Truth Fidelity &amp; Disambiguation</p>
            </div>
          </div>
          <button type="button" class="camera-guide-close" id="camera-guide-close" aria-label="Close camera modal">✕</button>
        </div>

        <div class="camera-modal-top-tabs" id="camera-modal-top-tabs" role="tablist" aria-label="Camera Inspector Mode" style="display: none;">
          <button type="button" role="tab" id="tab-btn-evidence" class="camera-modal-top-tab active" aria-selected="true" aria-controls="panel-visual-evidence" data-modal-tab="evidence">
            <span aria-hidden="true">📸</span> Event Visual Evidence
          </button>
          <button type="button" role="tab" id="tab-btn-timemachine" class="camera-modal-top-tab" aria-selected="false" aria-controls="panel-camera-timemachine" data-modal-tab="timemachine" style="display: none;">
            <span aria-hidden="true">🕒</span> 7-Day Camera Replay
          </button>
          <button type="button" role="tab" id="tab-btn-guide" class="camera-modal-top-tab" aria-selected="false" aria-controls="panel-field-guide" data-modal-tab="guide">
            <span aria-hidden="true">🧭</span> Community Camera Field Guide
          </button>
        </div>

        <div class="camera-guide-body" id="panel-visual-evidence" role="tabpanel" aria-labelledby="tab-btn-evidence" style="display: none;">
          <div id="visual-evidence-container"></div>
        </div>

        <div class="camera-guide-body" id="panel-camera-timemachine" role="tabpanel" aria-labelledby="tab-btn-timemachine" style="display: none;">
          <div id="camera-timemachine-container"></div>
        </div>

        <div class="camera-guide-body" id="panel-field-guide" role="tabpanel" aria-labelledby="tab-btn-guide">
          <div class="guide-section">
            <h4 class="guide-section-heading">What are you looking for?</h4>
            <ul class="guide-questions-list" id="camera-guide-questions"></ul>
          </div>

          <div class="guide-section">
            <h4 class="guide-section-heading">Visual Identification Checklist</h4>
            <div class="guide-checklist-container" id="camera-guide-checklist"></div>
          </div>

          <div class="guide-footer-action">
            <a href="https://thecfh.org" target="_blank" rel="noopener noreferrer" class="camera-guide-cta" id="camera-guide-cta-btn">
              Open Live Feeds on thecfh.org ↗
            </a>
            <p class="guide-attribution-note">
              Camera streams hosted by <a href="https://thecfh.org" target="_blank" rel="noopener noreferrer">thecfh.org ↗</a>. Camera lens perspectives subject to weather, daylight, and physical positioning.
            </p>
          </div>
        </div>
      </div>
    `;

    const closeBtn = backdrop.querySelector('#camera-guide-close');
    if (closeBtn) {
      closeBtn.addEventListener('click', this.close);
    }

    const tabBtns = backdrop.querySelectorAll('[data-modal-tab]');
    tabBtns.forEach(btn => {
      btn.addEventListener('click', () => {
        const targetTab = btn.getAttribute('data-modal-tab');
        this.switchTopTab(targetTab);
      });
    });

    backdrop.addEventListener('click', this._handleBackdropClick);
    document.addEventListener('keydown', this._handleKeyDown);

    document.body.appendChild(backdrop);
    this.backdrop = backdrop;
    return backdrop;
  }

  /**
   * Switches between the top-level 'evidence', 'timemachine', and 'guide' tabs inside the modal
   * @param {'evidence'|'timemachine'|'guide'} tabName
   */
  switchTopTab(tabName) {
    if (!this.backdrop) return;
    if (tabName === 'evidence') {
      this.activeTab = 'evidence';
    } else if (tabName === 'timemachine') {
      this.activeTab = 'timemachine';
    } else {
      this.activeTab = 'guide';
    }

    if (this.activeTab !== 'evidence') {
      this.stopSequencePlayback();
    }
    if (this.activeTab !== 'timemachine') {
      this.stopTimeMachinePlayback();
      this._clearTimeMachineDebounce();
    }

    const dialogEl = this.backdrop.querySelector('.camera-guide-dialog');
    const tabEvidence = this.backdrop.querySelector('#tab-btn-evidence');
    const tabTimeMachine = this.backdrop.querySelector('#tab-btn-timemachine');
    const tabGuide = this.backdrop.querySelector('#tab-btn-guide');
    const panelEvidence = this.backdrop.querySelector('#panel-visual-evidence');
    const panelTimeMachine = this.backdrop.querySelector('#panel-camera-timemachine');
    const panelGuide = this.backdrop.querySelector('#panel-field-guide');
    const iconEl = this.backdrop.querySelector('#camera-modal-header-icon');
    const titleEl = this.backdrop.querySelector('#camera-guide-title');
    const subtitleEl = this.backdrop.querySelector('#camera-guide-subtitle');

    if (dialogEl) {
      dialogEl.classList.toggle('dialog-visual-evidence', this.activeTab === 'evidence' || this.activeTab === 'timemachine');
    }

    const isEv = this.activeTab === 'evidence';
    const isTm = this.activeTab === 'timemachine';
    const isGuide = this.activeTab === 'guide';

    if (tabEvidence) {
      tabEvidence.style.display = this.activeEvent ? '' : 'none';
      tabEvidence.classList.toggle('active', isEv);
      tabEvidence.setAttribute('aria-selected', isEv ? 'true' : 'false');
    }
    if (tabTimeMachine) {
      tabTimeMachine.style.display = this.timeMachineState ? '' : 'none';
      tabTimeMachine.classList.toggle('active', isTm);
      tabTimeMachine.setAttribute('aria-selected', isTm ? 'true' : 'false');
    }
    if (tabGuide) {
      tabGuide.classList.toggle('active', isGuide);
      tabGuide.setAttribute('aria-selected', isGuide ? 'true' : 'false');
    }

    if (panelEvidence) panelEvidence.style.display = isEv ? '' : 'none';
    if (panelTimeMachine) panelTimeMachine.style.display = isTm ? '' : 'none';
    if (panelGuide) panelGuide.style.display = isGuide ? '' : 'none';

    if (isEv && this.activeEvent) {
      const assetTitle = ASSET_DISPLAY_NAMES[this.activeEvent.asset_id] || this.activeEvent.asset_id || 'Telemetry Event';
      const camName = this.activeEvent.camera_evidence?.camera_name || 'Optical Transition Keyframe Inspector';
      if (iconEl) iconEl.textContent = '📸';
      if (titleEl) titleEl.textContent = `Visual Evidence: ${assetTitle}`;
      if (subtitleEl) subtitleEl.textContent = `${camName} • Optical Ground-Truth`;
    } else if (isTm && this.timeMachineState) {
      const camMeta = CAMERA_TIME_MACHINE_META[this.timeMachineState.activeCameraId];
      const headerLabel = this.timeMachineState.stationLabel
        || (this.timeMachineState.stationId ? ASSET_DISPLAY_NAMES[this.timeMachineState.stationId] || `Station ${this.timeMachineState.stationId}` : '')
        || camMeta?.shortName
        || 'Camera Buffer';
      const camSubtitle = this.timeMachineState.nearestData?.camera_name || camMeta?.name || '7-Day Rolling Camera Buffer';
      if (iconEl) iconEl.textContent = '🕒';
      if (titleEl) titleEl.textContent = `7-Day Camera Replay: ${headerLabel}`;
      if (subtitleEl) subtitleEl.textContent = `${camSubtitle} • thecfh.org`;
    } else {
      const guide = this.fieldGuides[this.activeSiteKey] || this.fieldGuides[this.defaultSiteKey] || {
        title: 'Camera Field Guide',
        subtitle: 'Optical Ground-Truth Verification'
      };
      if (iconEl) iconEl.textContent = '🧭';
      if (titleEl) titleEl.textContent = guide.title;
      if (subtitleEl) subtitleEl.textContent = guide.subtitle;
    }
  }

  _handleBackdropClick(e) {
    if (e.target === this.backdrop) {
      this.close();
    }
  }

  _handleKeyDown(e) {
    if (!this.backdrop || !this.backdrop.classList.contains('open')) return;

    if (e.key === 'Escape') {
      this.close();
      return;
    }

    // Keyboard shortcuts when inside Visual Evidence tab [UI-ACC-01]
    if (this.activeTab === 'evidence' && this.activeEvent) {
      const tag = (document.activeElement?.tagName || '').toLowerCase();
      const isRangeInput = tag === 'input' && document.activeElement?.type === 'range';

      if (e.key === 'ArrowLeft' && !isRangeInput) {
        e.preventDefault();
        this.stepFrame(-1);
        return;
      }
      if (e.key === 'ArrowRight' && !isRangeInput) {
        e.preventDefault();
        this.stepFrame(1);
        return;
      }
      if (e.key === 'Home' && !isRangeInput) {
        e.preventDefault();
        this.jumpToSequenceIndex(0);
        return;
      }
      if (e.key === 'End' && !isRangeInput) {
        e.preventDefault();
        const frames = this._getPlayableSequenceFrames(this.activeEvent);
        if (frames.length > 0) this.jumpToSequenceIndex(frames.length - 1);
        return;
      }
      if (e.key === ' ' && tag !== 'button' && tag !== 'a' && !isRangeInput) {
        e.preventDefault();
        this.toggleSequencePlayback();
        return;
      }
    }

    if (this.activeTab === 'timemachine' && this.timeMachineState) {
      const tag = (document.activeElement?.tagName || '').toLowerCase();
      const isRangeInput = tag === 'input' && document.activeElement?.type === 'range';
      if (e.key === 'ArrowLeft' && !isRangeInput) {
        e.preventDefault();
        this.stepTimeMachineMinutes(-15);
        return;
      }
      if (e.key === 'ArrowRight' && !isRangeInput) {
        e.preventDefault();
        this.stepTimeMachineMinutes(15);
        return;
      }
      if (e.key === ' ' && tag !== 'button' && tag !== 'a' && !isRangeInput) {
        e.preventDefault();
        this.toggleTimeMachinePlayback();
        return;
      }
    }

    if (e.key === 'Tab') {
      const focusableEls = Array.from(
        this.backdrop.querySelectorAll(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter(el => el.offsetParent !== null && !el.closest('[style*="display: none"]'));

      if (focusableEls.length === 0) return;
      const firstEl = focusableEls[0];
      const lastEl = focusableEls[focusableEls.length - 1];

      if (e.shiftKey) {
        if (document.activeElement === firstEl || !this.backdrop.contains(document.activeElement)) {
          e.preventDefault();
          lastEl.focus();
        }
      } else {
        if (document.activeElement === lastEl || !this.backdrop.contains(document.activeElement)) {
          e.preventDefault();
          firstEl.focus();
        }
      }
    }
  }

  /**
   * Populates the Field Guide tab content for a normalized siteKey
   */
  _populateFieldGuideDOM(normalizedKey) {
    const backdrop = this.getOrCreateModalDOM();
    if (!backdrop) return;

    const guide = this.fieldGuides[normalizedKey] || this.fieldGuides[this.defaultSiteKey] || {
      title: 'Camera Field Guide',
      subtitle: 'Optical Ground-Truth Verification',
      cfhUrl: 'https://thecfh.org',
      questions: [],
      checklist: []
    };

    const questionsListEl = backdrop.querySelector('#camera-guide-questions');
    const checklistEl = backdrop.querySelector('#camera-guide-checklist');
    const ctaBtn = backdrop.querySelector('#camera-guide-cta-btn');

    if (questionsListEl) {
      questionsListEl.innerHTML = (guide.questions || []).map(q => `
        <li class="guide-question-item">
          <span class="guide-q-icon" aria-hidden="true">❓</span>
          <span>${escapeHTML(q)}</span>
        </li>
      `).join('');
    }

    if (checklistEl) {
      checklistEl.innerHTML = (guide.checklist || []).map(item => `
        <div class="guide-camera-card">
          <div class="guide-camera-header">
            <span class="guide-cam-badge" aria-hidden="true">📷</span>
            <h4 class="guide-camera-name">${escapeHTML(item.cameraName)}</h4>
          </div>
          <p class="guide-camera-desc"><strong>Lens View:</strong> ${escapeHTML(item.description)}</p>
          <div class="guide-lookfor-box">
            <span class="guide-box-label">🔍 What to Look For:</span>
            <p>${escapeHTML(item.lookFor)}</p>
          </div>
          <div class="guide-limitation-box" role="note">
            <span class="guide-box-label">⚠️ Physical Limitations:</span>
            <p>${escapeHTML(item.physicalLimitation)}</p>
          </div>
        </div>
      `).join('');
    }

    if (ctaBtn) {
      ctaBtn.href = guide.cfhUrl || 'https://thecfh.org';
      ctaBtn.innerHTML = `Open Live Feeds on thecfh.org ↗ <span class="sr-only">(opens external link to ${escapeHTML(guide.title)})</span>`;
    }
  }

  /**
   * Opens modal for a designated camera site (Field Guide tab)
   * @param {string} siteKey
   * @param {HTMLElement} [triggerEl=null]
   */
  open(siteKey, triggerEl = null) {
    if (typeof document === 'undefined') return;

    this.stopSequencePlayback();
    const normalizedKey = this.normalizeSiteKey(siteKey);
    this.activeSiteKey = normalizedKey;
    this.activeTriggerElement = triggerEl || (typeof document.activeElement !== 'undefined' ? document.activeElement : null);

    const backdrop = this.getOrCreateModalDOM();
    if (!backdrop) return;

    this._populateFieldGuideDOM(normalizedKey);

    // Check if there is an active event or Time-Machine context
    const topTabs = backdrop.querySelector('#camera-modal-top-tabs');
    if (topTabs) {
      topTabs.style.display = (this.activeEvent || this.timeMachineState) ? 'flex' : 'none';
    }

    this.switchTopTab('guide');

    backdrop.classList.add('open');
    backdrop.setAttribute('aria-hidden', 'false');

    const closeBtn = backdrop.querySelector('#camera-guide-close');
    if (closeBtn) closeBtn.focus();
  }

  /**
   * Opens the 7-Day Buffered Camera Time-Machine tab without requiring `this.activeEvent` (Issue #127)
   *
   * @param {object} options
   * @param {string} [options.stationId]
   * @param {string[]} [options.cameraIds]
   * @param {string} [options.timestampIso]
   * @param {Array<object>|object} [options.stageReadings]
   * @param {string} [options.stationLabel]
   * @param {function} [options.fetchFn]
   * @param {object|null} [options.initialNearestData]
   * @param {object|null} [options.initialIndexData]
   * @param {HTMLElement|null} [triggerEl=null]
   */
  openTimeMachine(options = {}, triggerEl = null) {
    if (typeof document === 'undefined') return;

    this.stopSequencePlayback();
    this._clearTimeMachineDebounce();
    this._abortTimeMachineFetch();

    const stationId = options.stationId ? String(options.stationId) : null;
    const filteredCameraIds = resolveTimeMachineCameraIds(stationId, options.cameraIds);
    const activeCameraId = filteredCameraIds[0] || null;
    const parsedTarget = options.timestampIso ? new Date(options.timestampIso) : new Date();
    const targetTimestampIso = Number.isNaN(parsedTarget.getTime())
      ? new Date().toISOString()
      : parsedTarget.toISOString();

    const guideKeySource = (activeCameraId && CAMERA_TIME_MACHINE_META[activeCameraId]?.siteKey)
      || stationId
      || this.defaultSiteKey;
    this.activeSiteKey = this.normalizeSiteKey(guideKeySource);
    this.activeTriggerElement = triggerEl || (typeof document.activeElement !== 'undefined' ? document.activeElement : null);

    this.timeMachineState = {
      stationId,
      stationLabel: options.stationLabel ? String(options.stationLabel) : '',
      cameraIds: filteredCameraIds,
      activeCameraId,
      targetTimestampIso,
      stageReadings: options.stageReadings || [],
      indexData: options.initialIndexData || null,
      nearestData: options.initialNearestData || null,
      loading: Boolean(activeCameraId && !options.initialNearestData),
      error: null,
      fetchFn: options.fetchFn || this.fetchFn
    };

    const backdrop = this.getOrCreateModalDOM();
    if (!backdrop) return;

    this._populateFieldGuideDOM(this.activeSiteKey);

    const topTabs = backdrop.querySelector('#camera-modal-top-tabs');
    if (topTabs) {
      topTabs.style.display = 'flex';
    }

    this.renderTimeMachinePanel();
    this.switchTopTab('timemachine');

    backdrop.classList.add('open');
    backdrop.setAttribute('aria-hidden', 'false');

    const closeBtn = backdrop.querySelector('#camera-guide-close');
    if (closeBtn) closeBtn.focus();

    if (activeCameraId && !options.initialNearestData && this.timeMachineState.fetchFn) {
      void this._fetchTimeMachineData({ fetchIndex: !options.initialIndexData, fetchNearest: true });
    }
  }

  _clearTimeMachineDebounce() {
    if (this._timeMachineDebounceTimer) {
      clearTimeout(this._timeMachineDebounceTimer);
      this._timeMachineDebounceTimer = null;
    }
  }

  stopTimeMachinePlayback() {
    this.timeMachinePlaying = false;
    if (this._timeMachinePlayTimer) {
      clearTimeout(this._timeMachinePlayTimer);
      this._timeMachinePlayTimer = null;
    }
    this._syncTimeMachinePlayButton();
  }

  _syncTimeMachinePlayButton() {
    const playBtn = this.backdrop?.querySelector('#timemachine-play-btn');
    if (!playBtn) return;
    playBtn.setAttribute('aria-label', this.timeMachinePlaying ? 'Pause 7-day camera replay' : 'Play 7-day camera replay');
    playBtn.setAttribute('aria-pressed', this.timeMachinePlaying ? 'true' : 'false');
    playBtn.innerHTML = this.timeMachinePlaying
      ? '<span aria-hidden="true">⏸</span> Pause'
      : '<span aria-hidden="true">▶</span> Play';
  }

  toggleTimeMachinePlayback() {
    if (this.timeMachinePlaying) {
      this.stopTimeMachinePlayback();
    } else {
      this.startTimeMachinePlayback();
    }
  }

  setTimeMachinePlaybackSpeed(speed) {
    this.timeMachinePlaybackSpeed = speed === 2 ? 2 : 1;
    const container = this.backdrop?.querySelector('#camera-timemachine-container');
    if (container) {
      container.querySelectorAll('[data-tm-speed]').forEach((btn) => {
        const active = parseInt(btn.getAttribute('data-tm-speed') || '1', 10) === this.timeMachinePlaybackSpeed;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    }
  }

  startTimeMachinePlayback() {
    const state = this.timeMachineState;
    const timestamps = Array.isArray(state?.indexData?.timestamps) ? state.indexData.timestamps : [];
    if (!state || timestamps.length <= 1) return;

    this.stopTimeMachinePlayback();
    this._clearTimeMachineDebounce();
    this.timeMachinePlaying = true;
    this._syncTimeMachinePlayButton();

    // If already at the final frame, wrap to frame 0 so Play always plays
    const currentIdx = this._getCurrentTimeMachineIndex();
    if (currentIdx >= timestamps.length - 1) {
      this._applyTimeMachineIndexFrame(0);
    }

    this._scheduleNextTimeMachinePlayTick();
  }

  _getCurrentTimeMachineIndex() {
    const state = this.timeMachineState;
    const timestamps = Array.isArray(state?.indexData?.timestamps) ? state.indexData.timestamps : [];
    if (timestamps.length === 0) return -1;
    const captured = state.nearestData?.status === 'ok' ? state.nearestData.captured_at : null;
    if (captured) {
      const exact = timestamps.indexOf(captured);
      if (exact >= 0) return exact;
    }
    const targetMs = Date.parse(state.targetTimestampIso || '');
    if (!Number.isFinite(targetMs)) return 0;
    let bestIdx = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < timestamps.length; i++) {
      const ms = Date.parse(timestamps[i]);
      if (!Number.isFinite(ms)) continue;
      const diff = Math.abs(ms - targetMs);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  _applyTimeMachineIndexFrame(idx) {
    const state = this.timeMachineState;
    const timestamps = Array.isArray(state?.indexData?.timestamps) ? state.indexData.timestamps : [];
    const frames = Array.isArray(state?.indexData?.frames) ? state.indexData.frames : null;
    if (!state || idx < 0 || idx >= timestamps.length) return;

    const ts = timestamps[idx];
    state.targetTimestampIso = ts;

    if (frames && frames[idx] && frames[idx].filename) {
      const f = frames[idx];
      const camId = state.activeCameraId;
      const camMeta = CAMERA_TIME_MACHINE_META[camId] || {};
      const imageUrl = `/api/cameras/${camId}/frame?file=${encodeURIComponent(f.filename)}`;
      if (isValidTimeMachineImageUrl(imageUrl)) {
        state.nearestData = {
          status: 'ok',
          camera_id: camId,
          camera_name: state.nearestData?.camera_name || camMeta.name || camId,
          requested_at: ts,
          captured_at: f.timestamp,
          delta_minutes: 0,
          is_daylight: Boolean(f.is_daylight),
          prev_timestamp: idx > 0 ? timestamps[idx - 1] : null,
          next_timestamp: idx < timestamps.length - 1 ? timestamps[idx + 1] : null,
          buffer_bounds: state.indexData.buffer_bounds || state.nearestData?.buffer_bounds || { earliest: timestamps[0], latest: timestamps[timestamps.length - 1] },
          image_url: imageUrl,
          fov_description: state.nearestData?.fov_description || camMeta.description || '',
          fov_look_for: state.nearestData?.fov_look_for || camMeta.lookFor || '',
          attribution: 'thecfh.org'
        };
        if (!this._patchTimeMachineInPlace()) {
          this.renderTimeMachinePanel();
        }
        return;
      }
    }

    // Fallback if server /index did not include filenames
    void this._fetchTimeMachineData({ fetchIndex: false, fetchNearest: true, preserveSlider: true });
  }

  _scheduleNextTimeMachinePlayTick() {
    if (!this.timeMachinePlaying) return;
    const delayMs = this.timeMachinePlaybackSpeed === 2 ? 450 : 950;
    const scheduleAdvance = () => {
      if (!this.timeMachinePlaying) return;
      this._timeMachinePlayTimer = setTimeout(() => {
        this._timeMachinePlayTimer = null;
        if (!this.timeMachinePlaying) return;
        // Pause automatically if tab is hidden so background tabs never burn bandwidth
        if (typeof document !== 'undefined' && document.hidden) {
          this.stopTimeMachinePlayback();
          return;
        }
        const state = this.timeMachineState;
        const timestamps = Array.isArray(state?.indexData?.timestamps) ? state.indexData.timestamps : [];
        const curIdx = this._getCurrentTimeMachineIndex();
        if (curIdx < 0 || curIdx >= timestamps.length - 1) {
          this.stopTimeMachinePlayback();
          return;
        }
        this._applyTimeMachineIndexFrame(curIdx + 1);
        if (curIdx + 1 >= timestamps.length - 1) {
          this.stopTimeMachinePlayback();
          return;
        }
        this._scheduleNextTimeMachinePlayTick();
      }, delayMs);
    };

    // Wait for the current frame image to finish loading (capped at 1500ms) so slow mobile links don't pile up requests
    const imgEl = this.backdrop?.querySelector('#timemachine-frame-img');
    if (imgEl && imgEl.complete === false && typeof imgEl.addEventListener === 'function') {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        if (this._timeMachinePlayTimer) {
          clearTimeout(this._timeMachinePlayTimer);
          this._timeMachinePlayTimer = null;
        }
        scheduleAdvance();
      };
      imgEl.addEventListener('load', done, { once: true });
      imgEl.addEventListener('error', done, { once: true });
      this._timeMachinePlayTimer = setTimeout(done, 1500);
      return;
    }

    scheduleAdvance();
  }

  _abortTimeMachineFetch() {
    if (this._timeMachineAbortController) {
      try {
        this._timeMachineAbortController.abort();
      } catch {
        // Ignore abort errors
      }
      this._timeMachineAbortController = null;
    }
  }

  async _fetchTimeMachineData({ fetchIndex = false, fetchNearest = true, preserveSlider = false } = {}) {
    const state = this.timeMachineState;
    if (!state || !state.activeCameraId || typeof state.fetchFn !== 'function') return;

    this._abortTimeMachineFetch();
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    this._timeMachineAbortController = controller;
    const cameraId = state.activeCameraId;
    const targetIso = state.targetTimestampIso;

    state.loading = true;
    state.error = null;
    const container = this.backdrop?.querySelector('#camera-timemachine-container');
    const existingImg = container?.querySelector('#timemachine-frame-img');
    if (preserveSlider && existingImg) {
      existingImg.style.opacity = '0.65';
    } else if (!preserveSlider) {
      this.renderTimeMachinePanel();
    }

    try {
      const fetchOpts = controller ? { signal: controller.signal } : {};
      const tasks = [];

      if (fetchIndex) {
        tasks.push(
          state.fetchFn(`/api/cameras/${encodeURIComponent(cameraId)}/index`, fetchOpts)
            .then(async (res) => {
              if (!res.ok) throw new Error(`Index HTTP ${res.status}`);
              return res.json();
            })
            .then((idxJson) => {
              if (this.timeMachineState === state && state.activeCameraId === cameraId) {
                state.indexData = idxJson;
              }
            })
        );
      }

      if (fetchNearest) {
        tasks.push(
          state.fetchFn(
            `/api/cameras/${encodeURIComponent(cameraId)}/nearest?at=${encodeURIComponent(targetIso)}&tolerance_min=30`,
            fetchOpts
          )
            .then(async (res) => {
              if (!res.ok) throw new Error(`Nearest HTTP ${res.status}`);
              return res.json();
            })
            .then((nearJson) => {
              if (this.timeMachineState === state && state.activeCameraId === cameraId) {
                state.nearestData = nearJson;
              }
            })
        );
      }

      await Promise.all(tasks);
      if (this.timeMachineState === state && state.activeCameraId === cameraId) {
        state.loading = false;
        const patched = preserveSlider && this._patchTimeMachineInPlace();
        if (!patched) {
          this.renderTimeMachinePanel();
        }
        if (this.activeTab === 'timemachine') {
          this.switchTopTab('timemachine');
        }
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (this.timeMachineState === state && state.activeCameraId === cameraId) {
        state.loading = false;
        state.error = 'Unable to load buffered camera frame right now.';
        this.renderTimeMachinePanel();
      }
    }
  }

  /**
   * Patches the Time-Machine image, timestamp pill, low-light indicator, and stage readout
   * in place without destroying `#timemachine-scrubber-slider` during active drag/step.
   * Returns false if a full re-render is required (e.g. transitioning between empty and image views).
   */
  _patchTimeMachineInPlace() {
    const state = this.timeMachineState;
    const container = this.backdrop?.querySelector('#camera-timemachine-container');
    if (!state || !container) return false;

    const near = state.nearestData;
    const imgEl = container.querySelector('#timemachine-frame-img');
    const sliderEl = container.querySelector('#timemachine-scrubber-slider');
    if (!sliderEl || !imgEl || !near || near.status !== 'ok' || !isValidTimeMachineImageUrl(near.image_url)) {
      return false;
    }

    const activeCamId = state.activeCameraId;
    const camMeta = activeCamId ? CAMERA_TIME_MACHINE_META[activeCamId] : null;
    const capturedLabel = formatShortGmt(near.captured_at);
    const timestamps = Array.isArray(state.indexData?.timestamps) ? state.indexData.timestamps : [];

    imgEl.src = near.image_url;
    imgEl.alt = `${near.camera_name || camMeta?.name || activeCamId} captured at ${capturedLabel}`;
    imgEl.style.opacity = '1';

    const tsEl = container.querySelector('#timemachine-frame-timestamp');
    if (tsEl) {
      const idx = timestamps.indexOf(near.captured_at);
      const countSuffix = idx >= 0 && timestamps.length > 0 ? ` • Frame ${idx + 1}/${timestamps.length}` : '';
      tsEl.textContent = `${capturedLabel} • 7d Buffer${countSuffix}`;
    }

    const metaBar = tsEl?.parentElement;
    if (metaBar) {
      let lowLightPill = container.querySelector('#timemachine-lowlight-pill');
      if (near.is_daylight === false) {
        if (!lowLightPill) {
          lowLightPill = document.createElement('span');
          lowLightPill.className = 'frame-phase-badge timemachine-lowlight-pill';
          lowLightPill.id = 'timemachine-lowlight-pill';
          lowLightPill.setAttribute('style', 'background: #1e293b; border: 1px solid #64748b; color: #f8fafc;');
          lowLightPill.textContent = '🌙 Low-light / dark frame';
          metaBar.appendChild(lowLightPill);
        }
      } else if (lowLightPill) {
        lowLightPill.remove();
      }
    }

    const targetTimeEl = container.querySelector('#timemachine-target-time');
    if (targetTimeEl) {
      targetTimeEl.textContent = `Selected time: ${formatShortGmt(state.targetTimestampIso)}`;
    }
    const stageListEl = container.querySelector('#timemachine-stage-list');
    if (stageListEl) {
      stageListEl.innerHTML = this._renderTimeMachineStageListHtml(
        this._resolveTimeMachineStageReadouts(state.stageReadings, state.targetTimestampIso)
      );
    }

    const stageCard = container.querySelector('#timemachine-stage-card');
    if (stageCard) {
      const deltaText = formatPhotoGaugeTimeDelta(near.delta_minutes);
      let deltaEl = container.querySelector('#timemachine-photo-delta');
      if (deltaText) {
        if (!deltaEl) {
          deltaEl = document.createElement('p');
          deltaEl.id = 'timemachine-photo-delta';
          deltaEl.setAttribute('style', 'margin: 0.6rem 0 0; font-size: 0.85rem; color: #cbd5e1;');
          stageCard.appendChild(deltaEl);
        }
        deltaEl.textContent = deltaText;
      } else if (deltaEl) {
        deltaEl.remove();
      }

      let lowLightNoteEl = container.querySelector('#timemachine-lowlight-note');
      if (near.is_daylight === false) {
        if (!lowLightNoteEl) {
          lowLightNoteEl = document.createElement('p');
          lowLightNoteEl.id = 'timemachine-lowlight-note';
          lowLightNoteEl.setAttribute('style', 'margin: 0.6rem 0 0; font-size: 0.85rem; color: #cbd5e1;');
          lowLightNoteEl.textContent = 'Low-light / dark frame — check the river level reading alongside.';
          stageCard.appendChild(lowLightNoteEl);
        }
      } else if (lowLightNoteEl) {
        lowLightNoteEl.remove();
      }
    }

    if (timestamps.length > 0) {
      const exactIdx = timestamps.indexOf(near.captured_at);
      if (exactIdx >= 0 && document.activeElement !== sliderEl) {
        sliderEl.value = String(exactIdx);
      }
    }

    return true;
  }

  _scheduleTimeMachineFetch(delayMs = 150) {
    this._clearTimeMachineDebounce();
    this._timeMachineDebounceTimer = setTimeout(() => {
      this._timeMachineDebounceTimer = null;
      void this._fetchTimeMachineData({ fetchIndex: false, fetchNearest: true, preserveSlider: true });
    }, delayMs);
  }

  stepTimeMachineMinutes(deltaMinutes) {
    const state = this.timeMachineState;
    if (!state) return;
    this.stopTimeMachinePlayback();

    const direction = deltaMinutes < 0 ? -1 : 1;
    const timestamps = Array.isArray(state.indexData?.timestamps) ? state.indexData.timestamps : [];
    const targetMs = Date.parse(state.targetTimestampIso || '');
    const currentCapturedIso = state.nearestData?.status === 'ok' ? state.nearestData.captured_at : null;
    const capturedMs = Date.parse(currentCapturedIso || '');
    const useCapturedAnchor = Number.isFinite(capturedMs)
      && (!Number.isFinite(targetMs) || Math.abs(capturedMs - targetMs) <= 30 * 60 * 1000);
    const anchorMs = useCapturedAnchor ? capturedMs : (Number.isFinite(targetMs) ? targetMs : Date.now());
    const desiredMs = anchorMs + deltaMinutes * 60 * 1000;

    let nextTargetIso = null;

    if (timestamps.length > 0) {
      const currentIdx = useCapturedAnchor && currentCapturedIso ? timestamps.indexOf(currentCapturedIso) : -1;
      if (direction < 0) {
        // Prefer a real buffered frame at or before desiredMs, otherwise immediately previous buffered frame
        let candidate = null;
        for (let i = timestamps.length - 1; i >= 0; i--) {
          const ms = Date.parse(timestamps[i]);
          if (Number.isFinite(ms) && ms <= desiredMs && ms < anchorMs) {
            candidate = timestamps[i];
            break;
          }
        }
        if (!candidate && currentIdx > 0) {
          candidate = timestamps[currentIdx - 1];
        } else if (!candidate) {
          for (let i = timestamps.length - 1; i >= 0; i--) {
            const ms = Date.parse(timestamps[i]);
            if (Number.isFinite(ms) && ms < anchorMs) {
              candidate = timestamps[i];
              break;
            }
          }
        }
        nextTargetIso = candidate;
      } else {
        // Prefer a real buffered frame at or after desiredMs, otherwise immediately next buffered frame
        let candidate = null;
        for (let i = 0; i < timestamps.length; i++) {
          const ms = Date.parse(timestamps[i]);
          if (Number.isFinite(ms) && ms >= desiredMs && ms > anchorMs) {
            candidate = timestamps[i];
            break;
          }
        }
        if (!candidate && currentIdx >= 0 && currentIdx < timestamps.length - 1) {
          candidate = timestamps[currentIdx + 1];
        } else if (!candidate) {
          for (let i = 0; i < timestamps.length; i++) {
            const ms = Date.parse(timestamps[i]);
            if (Number.isFinite(ms) && ms > anchorMs) {
              candidate = timestamps[i];
              break;
            }
          }
        }
        nextTargetIso = candidate;
      }
    }

    // Fallback to server-provided neighbor pointers when index isn't populated yet
    if (!nextTargetIso && useCapturedAnchor && state.nearestData?.status === 'ok') {
      nextTargetIso = direction < 0
        ? state.nearestData.prev_timestamp || null
        : state.nearestData.next_timestamp || null;
    }

    // Final fallback: raw clock step if no buffered neighbor exists
    state.targetTimestampIso = nextTargetIso || new Date(desiredMs).toISOString();
    this._clearTimeMachineDebounce();
    if (state.activeCameraId && typeof state.fetchFn === 'function') {
      void this._fetchTimeMachineData({ fetchIndex: false, fetchNearest: true, preserveSlider: true });
    } else {
      this.renderTimeMachinePanel();
    }
  }

  jumpTimeMachineToBound(boundKey) {
    const state = this.timeMachineState;
    if (!state) return;
    this.stopTimeMachinePlayback();
    const bounds = state.nearestData?.buffer_bounds || state.indexData?.buffer_bounds || {};
    const target = boundKey === 'earliest'
      ? bounds.earliest
      : (bounds.latest || new Date().toISOString());
    if (!target) return;
    state.targetTimestampIso = target;
    this._clearTimeMachineDebounce();
    this.renderTimeMachinePanel();
    if (state.activeCameraId && typeof state.fetchFn === 'function') {
      void this._fetchTimeMachineData({ fetchIndex: false, fetchNearest: true });
    }
  }

  selectTimeMachineCamera(cameraId) {
    const state = this.timeMachineState;
    if (!state || !state.cameraIds.includes(cameraId) || state.activeCameraId === cameraId) return;
    this.stopTimeMachinePlayback();
    state.activeCameraId = cameraId;
    state.indexData = null;
    state.nearestData = null;
    state.error = null;
    const meta = CAMERA_TIME_MACHINE_META[cameraId];
    if (meta?.siteKey) {
      this.activeSiteKey = this.normalizeSiteKey(meta.siteKey);
      this._populateFieldGuideDOM(this.activeSiteKey);
    }
    this._clearTimeMachineDebounce();
    this.renderTimeMachinePanel();
    if (this.activeTab === 'timemachine') {
      this.switchTopTab('timemachine');
    }
    if (typeof state.fetchFn === 'function') {
      void this._fetchTimeMachineData({ fetchIndex: true, fetchNearest: true });
    }
  }

  _resolveTimeMachineStageReadouts(stageReadings, targetIso) {
    const list = Array.isArray(stageReadings)
      ? stageReadings
      : (stageReadings && typeof stageReadings === 'object' ? Object.values(stageReadings) : []);
    if (list.length === 0) return [];

    const targetMs = Date.parse(targetIso || '');
    const grouped = new Map();
    const ungrouped = [];

    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const key = item.station_id || item.label || item.name;
      if (key && item.timestamp) {
        const arr = grouped.get(String(key)) || [];
        arr.push(item);
        grouped.set(String(key), arr);
      } else {
        ungrouped.push(item);
      }
    }

    const resolved = [...ungrouped];
    for (const entries of grouped.values()) {
      if (!Number.isFinite(targetMs)) {
        resolved.push(entries[entries.length - 1]);
        continue;
      }
      let best = entries[0];
      let bestDiff = Infinity;
      for (const e of entries) {
        const ms = Date.parse(e.timestamp);
        if (!Number.isFinite(ms)) continue;
        const diff = Math.abs(ms - targetMs);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = e;
        }
      }
      // Do not silently show a reading from days away (e.g. scrubbing to Dec 22 while Overview is on 24h)
      if (bestDiff > 3 * 60 * 60 * 1000) {
        resolved.push({
          ...best,
          stage_mAOD: null,
          stage_local: null,
          value: null,
          outOfLoadedWindow: true
        });
      } else {
        resolved.push(best);
      }
    }
    return resolved;
  }

  renderTimeMachinePanel() {
    if (!this.backdrop || !this.timeMachineState) return;
    const container = this.backdrop.querySelector('#camera-timemachine-container');
    if (!container) return;

    const state = this.timeMachineState;
    const activeCamId = state.activeCameraId;
    const camMeta = activeCamId ? CAMERA_TIME_MACHINE_META[activeCamId] : null;
    const near = state.nearestData;
    const bounds = near?.buffer_bounds || state.indexData?.buffer_bounds || { earliest: null, latest: null };
    const timestamps = Array.isArray(state.indexData?.timestamps) ? state.indexData.timestamps : [];

    // Camera switcher pills (AMEND-C2: canonical names, >= 44x44px, confidence==='low' already excluded)
    const switcherHtml = state.cameraIds.length > 0
      ? `
        <div class="timemachine-camera-switcher" role="group" aria-label="Select camera" style="display: flex; flex-wrap: wrap; gap: 0.5rem; margin-bottom: 0.75rem;">
          ${state.cameraIds.map((camId) => {
            const meta = CAMERA_TIME_MACHINE_META[camId];
            const label = meta?.shortName || camId;
            const isActive = camId === activeCamId;
            return `
              <button type="button"
                      class="evidence-phase-pill${isActive ? ' active' : ''}"
                      data-tm-camera-id="${escapeAttr(camId)}"
                      aria-pressed="${isActive ? 'true' : 'false'}"
                      style="min-height: 44px; min-width: 44px; ${isActive ? 'background: #0284c7; border-color: #38bdf8; color: #ffffff;' : ''}">
                <span aria-hidden="true">📷</span> ${escapeHTML(label)}
              </button>
            `;
          }).join('')}
        </div>
      `
      : '';

    // Scrubber position
    let sliderIdx = 0;
    if (timestamps.length > 0) {
      const targetMs = Date.parse(state.targetTimestampIso || '');
      let bestDiff = Infinity;
      timestamps.forEach((ts, idx) => {
        const ms = Date.parse(ts);
        if (Number.isFinite(ms) && Number.isFinite(targetMs)) {
          const diff = Math.abs(ms - targetMs);
          if (diff < bestDiff) {
            bestDiff = diff;
            sliderIdx = idx;
          }
        }
      });
    }

    // Left Pane: Image stage or empty/loading state
    let mediaViewportHtml = '';
    if (!activeCamId) {
      mediaViewportHtml = `
        <div class="timemachine-empty-viewport" id="timemachine-empty-viewport" role="status" style="background: #0f172a; border: 1px dashed #475569; border-radius: 0.5rem; padding: 1.5rem; text-align: center;">
          <p style="margin: 0; color: #f8fafc; font-weight: 600;">No camera feed is mapped for this station.</p>
        </div>
      `;
    } else if (near && near.status === 'ok' && isValidTimeMachineImageUrl(near.image_url)) {
      const capturedLabel = formatShortGmt(near.captured_at);
      const lowLightPillHtml = near.is_daylight === false
        ? `<span class="frame-phase-badge timemachine-lowlight-pill" id="timemachine-lowlight-pill" style="background: #1e293b; border: 1px solid #64748b; color: #f8fafc;">🌙 Low-light / dark frame</span>`
        : '';
      const frameIdx = timestamps.indexOf(near.captured_at);
      const frameCountSuffix = frameIdx >= 0 && timestamps.length > 0 ? ` • Frame ${frameIdx + 1}/${timestamps.length}` : '';
      mediaViewportHtml = `
        <div class="evidence-viewport-stage">
          <img src="${escapeAttr(near.image_url)}"
               alt="${escapeAttr(`${near.camera_name || camMeta?.name || activeCamId} captured at ${capturedLabel}`)}"
               class="evidence-frame-img"
               id="timemachine-frame-img"
               loading="eager" />
        </div>
        <div class="evidence-frame-meta-bar">
          <span class="frame-counter-pill" id="timemachine-frame-timestamp" aria-live="polite">
            ${escapeHTML(capturedLabel)} • 7d Buffer${escapeHTML(frameCountSuffix)}
          </span>
          ${lowLightPillHtml}
        </div>
      `;
    } else if (state.loading && !near) {
      mediaViewportHtml = `
        <div class="timemachine-empty-viewport" id="timemachine-loading-viewport" role="status" style="background: #0f172a; border: 1px dashed #475569; border-radius: 0.5rem; padding: 1.5rem; text-align: center;">
          <p style="margin: 0; color: #cbd5e1;">Loading buffered camera frame…</p>
        </div>
      `;
    } else {
      const earliestBtnHtml = bounds.earliest
        ? `
          <button type="button"
                  id="timemachine-jump-earliest"
                  class="evidence-transport-btn"
                  style="min-height: 44px; min-width: 44px; margin-top: 0.75rem;">
            Jump to earliest saved photo
          </button>
        `
        : '';
      mediaViewportHtml = `
        <div class="timemachine-empty-viewport" id="timemachine-empty-viewport" role="status" style="background: #0f172a; border: 1px dashed #475569; border-radius: 0.5rem; padding: 1.5rem; text-align: center;">
          <p style="margin: 0; color: #f8fafc; font-weight: 600;">No archived photo for this time — camera buffer keeps the last 7 days</p>
          ${state.error ? `<p style="margin: 0.5rem 0 0; color: #cbd5e1; font-size: 0.85rem;">${escapeHTML(state.error)}</p>` : ''}
          ${earliestBtnHtml}
        </div>
      `;
    }

    // Scrubber & Transport controls (>= 44x44px touch targets)
    const scrubberHtml = activeCamId
      ? `
        <div class="evidence-scrubber-wrap" style="margin-top: 0.65rem;">
          <input type="range"
                 id="timemachine-scrubber-slider"
                 class="evidence-scrubber-input"
                 min="0"
                 max="${Math.max(0, timestamps.length - 1)}"
                 step="1"
                 value="${sliderIdx}"
                 ${timestamps.length <= 1 ? 'disabled' : ''}
                 aria-label="Scrub 7-day buffered camera timestamps" />
          <div class="scrubber-endpoints-row">
            <span>${escapeHTML(bounds.earliest ? formatShortGmt(bounds.earliest) : 'Buffer start')}</span>
            <span>${escapeHTML(bounds.latest ? formatShortGmt(bounds.latest) : 'Latest frame')}</span>
          </div>
        </div>
        <div class="evidence-transport-bar" role="toolbar" aria-label="Camera Time-Machine Step Controls" style="margin-top: 0.5rem; flex-wrap: wrap; gap: 0.5rem;">
          <div class="transport-left-group" style="display: flex; flex-wrap: wrap; gap: 0.5rem;">
            <button type="button"
                    class="evidence-transport-btn btn-play-toggle"
                    id="timemachine-play-btn"
                    aria-label="${this.timeMachinePlaying ? 'Pause 7-day camera replay' : 'Play 7-day camera replay'}"
                    aria-pressed="${this.timeMachinePlaying ? 'true' : 'false'}"
                    ${timestamps.length <= 1 ? 'disabled' : ''}
                    style="min-height: 44px; min-width: 44px;">
              <span aria-hidden="true">${this.timeMachinePlaying ? '⏸' : '▶'}</span> ${this.timeMachinePlaying ? 'Pause' : 'Play'}
            </button>
            <button type="button" class="evidence-transport-btn" id="timemachine-prev-15m" aria-label="Step back 15 minutes" style="min-height: 44px; min-width: 44px;">
              <span aria-hidden="true">◀</span> -15m
            </button>
            <button type="button" class="evidence-transport-btn" id="timemachine-next-15m" aria-label="Step forward 15 minutes" style="min-height: 44px; min-width: 44px;">
              +15m <span aria-hidden="true">▶</span>
            </button>
          </div>
          <div class="transport-right-group" style="display: flex; flex-wrap: wrap; gap: 0.4rem; align-items: center;">
            <button type="button" class="evidence-transport-btn speed-btn${this.timeMachinePlaybackSpeed === 1 ? ' active' : ''}" data-tm-speed="1" aria-pressed="${this.timeMachinePlaybackSpeed === 1 ? 'true' : 'false'}" style="min-height: 44px; min-width: 44px;">1×</button>
            <button type="button" class="evidence-transport-btn speed-btn${this.timeMachinePlaybackSpeed === 2 ? ' active' : ''}" data-tm-speed="2" aria-pressed="${this.timeMachinePlaybackSpeed === 2 ? 'true' : 'false'}" style="min-height: 44px; min-width: 44px;">2×</button>
            <button type="button" class="evidence-transport-btn" id="timemachine-jump-latest" style="min-height: 44px; min-width: 44px; background: #0284c7; border-color: #38bdf8; color: #ffffff;">
              Jump to Latest
            </button>
          </div>
        </div>
      `
      : '';

    // Right Pane: Gauge Stage at This Time (AMEND-C1: NO "Offset: +2m from gauge"; use "Photo taken: +2 min from gauge reading" or omit if 0)
    const stageReadouts = this._resolveTimeMachineStageReadouts(state.stageReadings, state.targetTimestampIso);
    const stageListHtml = this._renderTimeMachineStageListHtml(stageReadouts);

    const photoTimeDeltaText = near?.status === 'ok' ? formatPhotoGaugeTimeDelta(near.delta_minutes) : '';
    const lowLightNoteHtml = (near?.status === 'ok' && near.is_daylight === false)
      ? `<p id="timemachine-lowlight-note" style="margin: 0.6rem 0 0; font-size: 0.85rem; color: #cbd5e1;">Low-light / dark frame — check the river level reading alongside.</p>`
      : '';

    const stageCardHtml = `
      <aside id="timemachine-stage-card" role="region" aria-label="Gauge Stage at This Time" style="background: #0f172a; border: 1px solid #334155; border-radius: 0.5rem; padding: 0.9rem;">
        <h4 style="margin: 0 0 0.35rem; font-size: 0.95rem; color: #f8fafc;">Gauge Stage at This Time</h4>
        <p id="timemachine-target-time" style="margin: 0 0 0.6rem; font-size: 0.8rem; color: #94a3b8;">
          Selected time: ${escapeHTML(formatShortGmt(state.targetTimestampIso))}
        </p>
        <ul id="timemachine-stage-list" style="list-style: none; margin: 0; padding: 0; font-size: 0.9rem;">
          ${stageListHtml}
        </ul>
        ${photoTimeDeltaText ? `<p id="timemachine-photo-delta" style="margin: 0.6rem 0 0; font-size: 0.85rem; color: #cbd5e1;">${escapeHTML(photoTimeDeltaText)}</p>` : ''}
        ${lowLightNoteHtml}
      </aside>
    `;

    // Provenance Footer (AMEND-C2: Dynamic CAMERA_CATALOG FOV + thecfh.org attribution)
    const fovDescription = near?.fov_description || camMeta?.description || 'Frames physical river or flood defence structure.';
    const fovLookFor = near?.fov_look_for || camMeta?.lookFor || 'Surface water elevation against physical landmarks.';
    const guideObj = this.fieldGuides[this.activeSiteKey] || this.fieldGuides[this.defaultSiteKey];
    const cfhUrl = guideObj?.cfhUrl || 'https://thecfh.org';

    container.innerHTML = `
      ${switcherHtml}
      <div class="timemachine-split-grid" style="display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 0.9rem; align-items: start;">
        <div class="timemachine-media-col">
          ${mediaViewportHtml}
        </div>
        ${stageCardHtml}
      </div>
      ${scrubberHtml}
      <div class="evidence-provenance-card" role="region" aria-label="Optical Camera Field-of-View Provenance" style="margin-top: 0.75rem;">
        <div class="evidence-prov-header">
          <span aria-hidden="true">📷</span>
          <strong>${escapeHTML(near?.camera_name || camMeta?.name || activeCamId || 'Community Camera')}</strong>
        </div>
        <p class="evidence-prov-line">
          <strong>Physical lens view:</strong> ${escapeHTML(fovDescription)}
        </p>
        <p class="evidence-prov-line">
          <strong>What to look for:</strong> ${escapeHTML(fovLookFor)}
        </p>
        <div class="evidence-audit-strip">
          <a href="${escapeAttr(cfhUrl)}" target="_blank" rel="noopener noreferrer" class="evidence-cfh-link" style="min-height: 44px; display: inline-flex; align-items: center;">
            Source: thecfh.org ↗ (host copyright applies)
          </a>
        </div>
      </div>
    `;

    this._bindTimeMachineEvents(container);
  }

  _renderTimeMachineStageListHtml(stageReadouts) {
    if (!Array.isArray(stageReadouts) || stageReadouts.length === 0) {
      return '<li style="color: #94a3b8; padding: 0.25rem 0;">No gauge reading provided for this timestamp.</li>';
    }
    return stageReadouts.map((r) => {
      const label = r.label || r.name || (r.station_id ? `Station ${r.station_id}` : 'River Gauge');
      const val = typeof r.stage_mAOD === 'number'
        ? `${r.stage_mAOD.toFixed(2)} mAOD`
        : (typeof r.stage_local === 'number'
          ? `${r.stage_local.toFixed(2)} ${r.unit || 'm'}`
          : (typeof r.value === 'number' ? `${r.value.toFixed(2)} ${r.unit || 'mAOD'}` : null));
      const fallbackLabel = r.outOfLoadedWindow
        ? 'Outside loaded chart range'
        : 'No reading recorded at this time';
      return `
        <li style="display: flex; justify-content: space-between; align-items: baseline; gap: 0.75rem; padding: 0.35rem 0; border-bottom: 1px solid #1e293b;">
          <span style="color: #cbd5e1;">${escapeHTML(label)}</span>
          <strong style="color: #f8fafc; white-space: nowrap; flex-shrink: 0;">${escapeHTML(val || fallbackLabel)}</strong>
        </li>
      `;
    }).join('');
  }

  _bindTimeMachineEvents(container) {
    container.querySelectorAll('[data-tm-camera-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const camId = btn.getAttribute('data-tm-camera-id');
        this.selectTimeMachineCamera(camId);
      });
    });

    const slider = container.querySelector('#timemachine-scrubber-slider');
    if (slider) {
      const handleSliderSelection = (e, immediate = false) => {
        this.stopTimeMachinePlayback();
        const state = this.timeMachineState;
        const timestamps = state?.indexData?.timestamps || [];
        const idx = parseInt(e.target.value, 10);
        if (Number.isInteger(idx) && timestamps[idx]) {
          state.targetTimestampIso = timestamps[idx];
          const targetTimeEl = container.querySelector('#timemachine-target-time');
          if (targetTimeEl) {
            targetTimeEl.textContent = `Selected time: ${formatShortGmt(state.targetTimestampIso)}`;
          }
          const stageListEl = container.querySelector('#timemachine-stage-list');
          if (stageListEl) {
            stageListEl.innerHTML = this._renderTimeMachineStageListHtml(
              this._resolveTimeMachineStageReadouts(state.stageReadings, state.targetTimestampIso)
            );
          }
          if (immediate) {
            this._clearTimeMachineDebounce();
            void this._fetchTimeMachineData({ fetchIndex: false, fetchNearest: true, preserveSlider: true });
          } else {
            this._scheduleTimeMachineFetch(120);
          }
        }
      };
      slider.addEventListener('input', (e) => handleSliderSelection(e, false));
      slider.addEventListener('change', (e) => handleSliderSelection(e, true));
    }

    const playBtn = container.querySelector('#timemachine-play-btn');
    if (playBtn) {
      playBtn.addEventListener('click', () => this.toggleTimeMachinePlayback());
    }

    container.querySelectorAll('[data-tm-speed]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const speed = parseInt(btn.getAttribute('data-tm-speed') || '1', 10);
        this.setTimeMachinePlaybackSpeed(speed);
      });
    });

    const prevBtn = container.querySelector('#timemachine-prev-15m');
    if (prevBtn) {
      prevBtn.addEventListener('click', () => this.stepTimeMachineMinutes(-15));
    }

    const nextBtn = container.querySelector('#timemachine-next-15m');
    if (nextBtn) {
      nextBtn.addEventListener('click', () => this.stepTimeMachineMinutes(15));
    }

    const latestBtn = container.querySelector('#timemachine-jump-latest');
    if (latestBtn) {
      latestBtn.addEventListener('click', () => this.jumpTimeMachineToBound('latest'));
    }

    const earliestBtn = container.querySelector('#timemachine-jump-earliest');
    if (earliestBtn) {
      earliestBtn.addEventListener('click', () => this.jumpTimeMachineToBound('earliest'));
    }
  }

  /**
   * Opens modal in Event Visual Evidence Inspector mode (Issue #24)
   *
   * @param {object|string|number} eventOrId - Full event row object, event ID, or asset_id
   * @param {HTMLElement} [triggerEl=null]
   */
  openVisualEvidence(eventOrId, triggerEl = null) {
    if (typeof document === 'undefined') return;

    this.stopSequencePlayback();

    let ev = null;
    if (eventOrId && typeof eventOrId === 'object') {
      ev = eventOrId;
    } else if (eventOrId !== undefined && eventOrId !== null) {
      const key = String(eventOrId);
      ev = this.eventsById.get(key) || this.eventsByAsset.get(key) || null;
    }

    if (!ev) return;

    this.activeEvent = ev;
    this.activeSiteKey = this.normalizeSiteKey(ev.asset_id || ev.camera_evidence?.camera_id || this.defaultSiteKey);
    this.activeTriggerElement = triggerEl || (typeof document.activeElement !== 'undefined' ? document.activeElement : null);
    this.compareSwapped = false;
    this.useDawnFallbackInCompare = false;

    const frames = this._getPlayableSequenceFrames(ev);
    const keyframes = this._normalizeKeyframes(ev);

    // Default selection: select first available keyframe with an image ('start' -> 'end' -> 'peak')
    if (keyframes.start && keyframes.start.image_url) {
      this.selectedPhase = 'start';
    } else if (keyframes.end && keyframes.end.image_url) {
      this.selectedPhase = 'end';
    } else if (keyframes.peak && keyframes.peak.image_url) {
      this.selectedPhase = 'peak';
    } else {
      this.selectedPhase = keyframes.start ? 'start' : (keyframes.end ? 'end' : 'peak');
    }

    if (frames.length > 1) {
      this.evidenceViewMode = 'sequence';
      // Start scrubber at Start transition frame (or first frame) for immediate context
      const startIdx = this._findNearestSequenceIndex(frames, keyframes.start?.timestamp || ev.start_time);
      this.sequenceIndex = startIdx >= 0 ? startIdx : 0;
    } else {
      this.evidenceViewMode = 'keyframes';
      this.sequenceIndex = 0;
    }

    const backdrop = this.getOrCreateModalDOM();
    if (!backdrop) return;

    this._populateFieldGuideDOM(this.activeSiteKey);

    const topTabs = backdrop.querySelector('#camera-modal-top-tabs');
    if (topTabs) {
      topTabs.style.display = 'flex';
    }

    this.renderVisualEvidencePanel();
    this.switchTopTab('evidence');

    backdrop.classList.add('open');
    backdrop.setAttribute('aria-hidden', 'false');

    const closeBtn = backdrop.querySelector('#camera-guide-close');
    if (closeBtn) closeBtn.focus();
  }

  /**
   * Normalizes keyframes from `event.camera_evidence` into `{ start, peak, end }`
   */
  _normalizeKeyframes(ev) {
    const ce = ev?.camera_evidence || {};
    const rawKf = ce.keyframes || {};

    const buildEntry = (phaseKey, label, rawEntry, fallbackTimestamp) => {
      if (rawEntry && typeof rawEntry === 'object') {
        const isDaylightVal = typeof rawEntry.is_daylight === 'boolean' ? rawEntry.is_daylight : undefined;
        const isNightVisionVal = Boolean(
          rawEntry.is_night_vision ?? (isDaylightVal === false || rawEntry.fallback_mode === 'NIGHT_TELEMETRY')
        );
        return {
          key: phaseKey,
          label,
          phase: rawEntry.phase || `EVENT_${phaseKey.toUpperCase()}`,
          timestamp: rawEntry.timestamp || fallbackTimestamp || ce.fetched_at || null,
          image_url: safeImageUrl(rawEntry.image_url),
          delta_ms: typeof rawEntry.delta_ms === 'number' ? rawEntry.delta_ms : null,
          fallback_mode: rawEntry.fallback_mode || null,
          is_daylight: isDaylightVal,
          is_night_vision: isNightVisionVal
        };
      }
      // If no explicit keyframes map exists on single-snapshot record, map main snapshot to matching trigger_reason
      const reasonMatch = (ce.trigger_reason === `EVENT_${phaseKey.toUpperCase()}`) || (phaseKey === 'start' && !rawKf.start && !rawKf.peak && !rawKf.end);
      if (reasonMatch && (safeImageUrl(ce.image_url) || ce.fallback_mode)) {
        const isDaylightVal = typeof ce.is_daylight === 'boolean' ? ce.is_daylight : undefined;
        const isNightVisionVal = Boolean(
          ce.is_night_vision ?? (isDaylightVal === false || ce.fallback_mode === 'NIGHT_TELEMETRY')
        );
        return {
          key: phaseKey,
          label,
          phase: ce.trigger_reason || `EVENT_${phaseKey.toUpperCase()}`,
          timestamp: ce.fetched_at || fallbackTimestamp || null,
          image_url: safeImageUrl(ce.image_url),
          delta_ms: null,
          fallback_mode: ce.fallback_mode || null,
          is_daylight: isDaylightVal,
          is_night_vision: isNightVisionVal
        };
      }
      return null;
    };

    const startEntry = buildEntry('start', 'Transition Start', rawKf.start, ev?.start_time);
    const endEntry = ev?.end_time ? buildEntry('end', 'Transition End', rawKf.end, ev?.end_time) : null;

    // Only surface a separate 'peak' keyframe if it is genuinely distinct from both Start and End
    // and not a binary mechanical gate/sluice transition.
    const isBinaryGateType = ev?.asset_type === 'tidal_gate' || ev?.asset_type === 'sluice';
    const rawPeakEntry = !isBinaryGateType
      ? buildEntry('peak', ev?.status === 'ACTIVE' ? 'High Stage So Far' : 'Peak Stage', rawKf.peak, ev?.peak_time)
      : null;

    const isSameFrame = (a, b) => {
      if (!a || !b) return false;
      if (a.image_url && b.image_url && a.image_url === b.image_url) return true;
      const tA = new Date(a.timestamp).getTime();
      const tB = new Date(b.timestamp).getTime();
      if (Number.isFinite(tA) && Number.isFinite(tB) && Math.abs(tA - tB) < 5 * 60 * 1000 && a.fallback_mode === b.fallback_mode) {
        return true;
      }
      return false;
    };

    const peakEntry = (rawPeakEntry && !isSameFrame(rawPeakEntry, startEntry) && !isSameFrame(rawPeakEntry, endEntry))
      ? rawPeakEntry
      : null;

    return {
      start: startEntry,
      peak: peakEntry,
      end: endEntry
    };
  }

  /**
   * Extracts ordered playable frames from `camera_evidence.sequence_frames`
   * (including night vision captures, falling back to keyframes if sequence is empty).
   */
  _getPlayableSequenceFrames(ev) {
    const ce = ev?.camera_evidence || {};
    const seq = Array.isArray(ce.sequence_frames) ? ce.sequence_frames : [];
    const validSeq = seq.filter(f => f && isValidEventImageUrl(f.image_url));
    if (validSeq.length > 0) {
      return validSeq;
    }

    // If explicit NIGHT_TELEMETRY with zero images, return empty
    if (ce.fallback_mode === 'NIGHT_TELEMETRY' && (!ce.image_url || !isValidEventImageUrl(ce.image_url))) {
      return [];
    }

    const kf = this._normalizeKeyframes(ev);
    const fallbackFrames = [];
    const seenUrls = new Set();
    for (const entry of [kf.start, kf.peak, kf.end]) {
      if (entry && entry.image_url && isValidEventImageUrl(entry.image_url) && !seenUrls.has(entry.image_url)) {
        seenUrls.add(entry.image_url);
        fallbackFrames.push({
          timestamp: entry.timestamp,
          image_url: entry.image_url,
          phase: entry.phase,
          is_daylight: entry.is_daylight,
          is_night_vision: entry.is_night_vision ?? (entry.is_daylight === false)
        });
      }
    }
    return fallbackFrames;
  }

  _findNearestSequenceIndex(frames, targetIso) {
    if (!Array.isArray(frames) || frames.length === 0 || !targetIso) return -1;
    const targetMs = new Date(targetIso).getTime();
    if (!Number.isFinite(targetMs)) return 0;

    let bestIdx = 0;
    let bestDiff = Infinity;
    frames.forEach((f, idx) => {
      const ms = new Date(f.timestamp).getTime();
      if (Number.isFinite(ms)) {
        const diff = Math.abs(ms - targetMs);
        if (diff < bestDiff) {
          bestDiff = diff;
          bestIdx = idx;
        }
      }
    });
    return bestIdx;
  }

  /**
   * Renders the full Visual Evidence Inspector panel DOM inside `#visual-evidence-container`
   */
  renderVisualEvidencePanel() {
    if (!this.backdrop || !this.activeEvent) return;
    const container = this.backdrop.querySelector('#visual-evidence-container');
    if (!container) return;

    const ev = this.activeEvent;
    const ce = ev.camera_evidence || {};
    const keyframes = this._normalizeKeyframes(ev);
    const frames = this._getPlayableSequenceFrames(ev);
    const hasAnyImage = Boolean(
      (frames && frames.length > 0) ||
      keyframes.start?.image_url ||
      keyframes.peak?.image_url ||
      keyframes.end?.image_url
    );
    const isAllNight = ce.fallback_mode === 'NIGHT_TELEMETRY' && !hasAnyImage;

    const assetTypeUpper = String(ev.asset_type || 'asset').toUpperCase().replace(/_/g, ' ');
    const assetName = ASSET_DISPLAY_NAMES[ev.asset_id] || ev.asset_id || 'Monitored Asset';
    const fromState = ev.from_state || 'NORMAL';
    const toState = ev.to_state || 'ALERT';
    const transition = formatPlainEnglishTransition(fromState, toState, ev.asset_type);
    const fromSym = STATE_SYMBOLS[fromState] || '⚪';
    const toSym = STATE_SYMBOLS[toState] || '🔴';

    const startTimeStr = formatShortGmt(ev.start_time);
    const peakTimeStr = formatShortGmt(ev.peak_time || ev.start_time);
    const endTimeStr = ev.end_time ? formatShortGmt(ev.end_time) : 'Active (Ongoing)';
    const peakStageStr = typeof ev.peak_stage_mAOD === 'number' ? `${ev.peak_stage_mAOD.toFixed(2)}m AOD` : 'Sensor Verified';
    const durationStr = ev.duration_formatted || '0h 0m';

    // Phase Jump / Selector Pills (Start & End transitions; Peak only when distinct)
    const phaseEntries = [
      { key: 'start', label: 'Start', data: keyframes.start, icon: '🟢', pillClass: 'phase-start' },
      { key: 'peak', label: ev.status === 'ACTIVE' ? 'High So Far' : 'Peak Stage', data: keyframes.peak, icon: '⭐', pillClass: 'phase-peak' },
      { key: 'end', label: 'End', data: keyframes.end, icon: '🔵', pillClass: 'phase-end' }
    ].filter(p => p.data !== null);

    const phasePillsHtml = phaseEntries.map(p => {
      const hasImage = Boolean(p.data.image_url);
      const isNightVision = Boolean(p.data.is_night_vision ?? (p.data.is_daylight === false || p.data.fallback_mode === 'NIGHT_TELEMETRY'));
      const isActive = this.selectedPhase === p.key;
      const timeLabel = formatTimeOnlyGmt(p.data.timestamp);
      const badgeIcon = isNightVision ? '🌙' : p.icon;
      const suffix = isNightVision ? ' • Night Vision' : '';
      return `
        <button type="button"
                class="evidence-phase-pill ${p.pillClass}${isActive ? ' active' : ''}"
                data-evidence-phase="${p.key}"
                aria-pressed="${isActive ? 'true' : 'false'}"
                title="${escapeAttr(hasImage ? `Inspect ${p.label}${isNightVision ? ' (Night Vision)' : ''} keyframe (${timeLabel})` : `${p.label} occurred in darkness (Night Telemetry)`)}">
          <span aria-hidden="true">${badgeIcon}</span>
          <span>${escapeHTML(p.label)} (${escapeHTML(timeLabel)}${escapeHTML(suffix)})</span>
        </button>
      `;
    }).join('');

    // Viewport Body according to mode
    let viewportHtml = '';
    if (isAllNight) {
      viewportHtml = this._renderNightTelemetryCard(ev, keyframes[this.selectedPhase] || keyframes.peak || keyframes.start);
    } else if (this.evidenceViewMode === 'sequence' && frames.length > 0) {
      viewportHtml = this._renderSequencePlayerHtml(ev, frames, keyframes);
    } else if (this.evidenceViewMode === 'compare') {
      viewportHtml = this._renderCompareModeHtml(ev, frames, keyframes);
    } else {
      viewportHtml = this._renderSingleKeyframeHtml(ev, keyframes);
    }

    // Provenance & [RULE-CAM-01] Optical Ground-Truth Footer
    const activeKf = keyframes[this.selectedPhase] || keyframes.start || keyframes.end || keyframes.peak || {};
    const deltaMins = typeof activeKf.delta_ms === 'number'
      ? `±${(activeKf.delta_ms / 60000).toFixed(1)} min`
      : 'Not recorded';
    const camName = ce.camera_name || ce.camera_id || 'Community Flood Hub Camera';
    const camDesc = ce.camera_description || 'Frames physical flood defence structure and water surface level.';
    const camLookFor = ce.camera_look_for || 'Surface water contact, overtopping cascade, or carriageway submergence.';
    const guideObj = this.fieldGuides[this.activeSiteKey] || this.fieldGuides[this.defaultSiteKey];
    const cfhUrl = guideObj?.cfhUrl || 'https://thecfh.org';

    container.innerHTML = `
      <div class="evidence-event-summary-strip" role="region" aria-label="Tripartite Event Summary">
        <div class="evidence-tripartite-row">
          <span class="evidence-asset-type-pill">${escapeHTML(assetTypeUpper)}</span>
          <strong class="evidence-asset-name">${escapeHTML(assetName)}</strong>
          <span class="evidence-transition-badge" data-from-state="${escapeAttr(fromState)}" data-to-state="${escapeAttr(toState)}">
            <span aria-hidden="true">${fromSym}</span> ${escapeHTML(transition.fromLabel)}
            <span aria-hidden="true">➔</span>
            <span aria-hidden="true">${toSym}</span> <strong>${escapeHTML(transition.toLabel)}</strong>
          </span>
        </div>
        <div class="evidence-metrics-row">
          <span><strong>Started:</strong> ${escapeHTML(startTimeStr)}</span>
          <span>•</span>
          <span><strong>Ended:</strong> ${escapeHTML(endTimeStr)}</span>
          <span>•</span>
          <span><strong>Duration:</strong> ${escapeHTML(durationStr)}</span>
          <span>•</span>
          <span><strong>Max Stage:</strong> <code>${escapeHTML(peakStageStr)}</code>${keyframes.peak ? ` (${escapeHTML(peakTimeStr)})` : ''}</span>
        </div>
      </div>

      ${!isAllNight ? `
      <div class="evidence-controls-header">
        <div class="evidence-mode-tabs" role="group" aria-label="Visual Evidence View Mode">
          <button type="button" class="evidence-mode-tab${this.evidenceViewMode === 'sequence' ? ' active' : ''}" data-evidence-mode="sequence" aria-pressed="${this.evidenceViewMode === 'sequence'}" ${frames.length === 0 ? 'disabled' : ''}>
            🎬 Sequence Player (${frames.length})
          </button>
          <button type="button" class="evidence-mode-tab${this.evidenceViewMode === 'keyframes' ? ' active' : ''}" data-evidence-mode="keyframes" aria-pressed="${this.evidenceViewMode === 'keyframes'}">
            🖼️ Keyframes (${phaseEntries.length})
          </button>
          <button type="button" class="evidence-mode-tab${this.evidenceViewMode === 'compare' ? ' active' : ''}" data-evidence-mode="compare" aria-pressed="${this.evidenceViewMode === 'compare'}">
            ⚖️ Before / After Compare
          </button>
        </div>

        ${phasePillsHtml ? `
        <div class="evidence-phase-bar" role="group" aria-label="Jump to Event Phase">
          <span class="evidence-phase-label">Phase:</span>
          ${phasePillsHtml}
        </div>
        ` : ''}
      </div>
      ` : ''}

      <div class="evidence-stage-wrapper" id="evidence-stage-wrapper">
        ${viewportHtml}
      </div>

      <div class="evidence-provenance-card" role="region" aria-label="Optical Camera Field-of-View Provenance">
        <div class="evidence-prov-header">
          <span aria-hidden="true">📷</span>
          <strong>Camera: ${escapeHTML(camName)}</strong>
          <code class="evidence-cam-id-tag">${escapeHTML(ce.camera_id || 'cfh_cam')}</code>
        </div>
        <p class="evidence-prov-line">
          <strong>🔭 Physical Lens View:</strong> ${escapeHTML(camDesc)}
        </p>
        <p class="evidence-prov-line">
          <strong>🔍 What to Look For:</strong> ${escapeHTML(camLookFor)}
        </p>
        <div class="evidence-audit-strip">
          <span>⏱️ <strong>Correlation Audit:</strong> Phase <code>${escapeHTML(activeKf.phase || ce.trigger_reason || 'EVENT_START')}</code></span>
          <span>•</span>
          <span>Frame Captured: <code>${escapeHTML(formatShortGmt(activeKf.timestamp || ce.fetched_at))}</code></span>
          <span>•</span>
          <span>Offset (Δt): <code>${escapeHTML(deltaMins)}</code></span>
          <span>•</span>
          <a href="${escapeAttr(cfhUrl)}" target="_blank" rel="noopener noreferrer" class="evidence-cfh-link">Source: thecfh.org ↗</a>
        </div>
      </div>
    `;

    this._bindEvidencePanelEvents(container, frames, keyframes);
  }

  _renderFrameUnavailableCard(ev, phaseEntry = null) {
    const phaseTime = formatShortGmt(phaseEntry?.timestamp || ev.peak_time || ev.start_time);
    const peakStageStr = typeof ev.peak_stage_mAOD === 'number' ? `${ev.peak_stage_mAOD.toFixed(2)}m AOD` : 'Not recorded';
    const fromState = ev.from_state || 'NORMAL';
    const toState = ev.to_state || 'ALERT';
    const transition = formatPlainEnglishTransition(fromState, toState, ev.asset_type);
    return `
      <div class="evidence-night-card evidence-unavailable-card" role="status" aria-live="polite">
        <div class="night-card-icon" aria-hidden="true">📷</div>
        <h4 class="night-card-title">Optical frame unavailable for this moment.</h4>
        <p class="night-card-subtitle">
          No archived camera frame was captured for ${escapeHTML(phaseTime)} (the camera may have been offline or its image unreadable).
        </p>
        <div class="night-sensor-box">
          <div class="night-sensor-heading">📡 ENVIRONMENT AGENCY STAGE TELEMETRY</div>
          <ul class="night-sensor-list">
            <li><strong>State Transition:</strong> <span data-from-state="${escapeAttr(fromState)}" data-to-state="${escapeAttr(toState)}">${escapeHTML(transition.text)}</span></li>
            <li><strong>Peak Water Stage:</strong> <code>${escapeHTML(peakStageStr)}</code></li>
          </ul>
        </div>
      </div>
    `;
  }

  _renderNightTelemetryCard(ev, phaseEntry = null) {
    const peakStageStr = typeof ev.peak_stage_mAOD === 'number' ? `${ev.peak_stage_mAOD.toFixed(2)}m AOD` : 'Verified';
    const phaseTime = formatShortGmt(phaseEntry?.timestamp || ev.peak_time || ev.start_time);
    const assetName = ASSET_DISPLAY_NAMES[ev.asset_id] || ev.asset_id || 'Monitored Asset';
    const phaseLabel = phaseEntry?.label ? ` (${phaseEntry.label} Phase @ ${phaseTime})` : '';
    const fromState = ev.from_state || 'NORMAL';
    const toState = ev.to_state || 'ALERT';
    const transition = formatPlainEnglishTransition(fromState, toState, ev.asset_type);

    return `
      <div class="evidence-night-card" role="status" aria-live="polite">
        <div class="night-card-icon" aria-hidden="true">🌙</div>
        <h4 class="night-card-title">🌙 Night Telemetry Active — Visual frame obscured by darkness. Sensor stage verified.</h4>
        <p class="night-card-subtitle">
          Transition phase${escapeHTML(phaseLabel)} occurred below civil twilight (solar elevation &le; &minus;6.0&deg;).
        </p>
        <div class="night-sensor-box">
          <div class="night-sensor-heading">📡 VERIFIED ENVIRONMENT AGENCY STAGE TELEMETRY</div>
          <ul class="night-sensor-list">
            <li><strong>Monitored Asset:</strong> ${escapeHTML(assetName)}</li>
            <li><strong>State Transition:</strong> <span data-from-state="${escapeAttr(fromState)}" data-to-state="${escapeAttr(toState)}">${escapeHTML(transition.text)}</span></li>
            <li><strong>Peak Water Stage:</strong> <code>${escapeHTML(peakStageStr)}</code></li>
            <li><strong>Timestamp:</strong> <code>${escapeHTML(phaseTime)}</code></li>
          </ul>
        </div>
        <p class="night-humility-note">
          Unilluminated rural webcam feeds capture pitch-black frames after dusk. Because dark frames show nothing useful, they are suppressed in favour of calibrated Environment Agency stage sensors.
        </p>
      </div>
    `;
  }

  _computeSequenceFrameBadgeSpec(ev, frames, keyframes, safeIdx) {
    const currentFrame = frames[safeIdx] || {};
    const peakStageStr = typeof ev?.peak_stage_mAOD === 'number' ? `${ev.peak_stage_mAOD.toFixed(2)}m AOD` : '';

    // Determine if current frame corresponds to Start, Peak, or End keyframe
    const startIdx = keyframes?.start?.image_url ? this._findNearestSequenceIndex(frames, keyframes.start.timestamp) : -1;
    const peakIdx = keyframes?.peak?.image_url ? this._findNearestSequenceIndex(frames, keyframes.peak.timestamp) : -1;
    const endIdx = keyframes?.end?.image_url ? this._findNearestSequenceIndex(frames, keyframes.end.timestamp) : -1;

    let phaseBadgeClass = 'badge-seq-step';
    let phaseBadgeText = '🎞️ TRANSITION SEQUENCE';
    if (safeIdx === startIdx) {
      phaseBadgeClass = 'badge-seq-start';
      phaseBadgeText = '🟢 TRANSITION START';
    } else if (safeIdx === endIdx) {
      phaseBadgeClass = 'badge-seq-end';
      phaseBadgeText = '🔵 TRANSITION END';
    } else if (safeIdx === peakIdx) {
      phaseBadgeClass = 'badge-seq-peak';
      phaseBadgeText = `⭐ PEAK STAGE${peakStageStr ? ` • ${peakStageStr}` : ''}`;
    }

    const isNightVision = Boolean(
      currentFrame.is_night_vision ?? (currentFrame.is_daylight === false || currentFrame.fallback_mode === 'NIGHT_TELEMETRY')
    );

    return {
      startIdx,
      peakIdx,
      endIdx,
      isNightVision,
      phaseBadgeClass,
      phaseBadgeText
    };
  }

  _renderSequenceTopBadgesHtml(ev, frames, keyframes, safeIdx) {
    const spec = this._computeSequenceFrameBadgeSpec(ev, frames, keyframes, safeIdx);
    const nightVisionBadge = spec.isNightVision
      ? '<span class="frame-phase-badge badge-night-vision">🌙 NIGHT VISION</span>'
      : '';
    const phaseOverlayBadge = `<span class="frame-phase-badge ${spec.phaseBadgeClass}">${escapeHTML(spec.phaseBadgeText)}</span>`;
    return `${nightVisionBadge}${phaseOverlayBadge}`;
  }

  _renderSequencePlayerHtml(ev, frames, keyframes) {
    const safeIdx = Math.max(0, Math.min(frames.length - 1, this.sequenceIndex));
    const currentFrame = frames[safeIdx];
    const frameTimeStr = formatShortGmt(currentFrame.timestamp);
    const assetName = ASSET_DISPLAY_NAMES[ev.asset_id] || ev.asset_id || 'Asset';
    const badgeSpec = this._computeSequenceFrameBadgeSpec(ev, frames, keyframes, safeIdx);
    const { startIdx, peakIdx, endIdx } = badgeSpec;
    const topBadgesHtml = this._renderSequenceTopBadgesHtml(ev, frames, keyframes, safeIdx);

    // Build pin markers along scrubber track (avoid duplicate overlapping pins on identical frame indices)
    const usedPinIndices = new Set();
    const buildPin = (idx, label, cls) => {
      if (idx < 0 || frames.length <= 1 || usedPinIndices.has(idx)) return '';
      usedPinIndices.add(idx);
      const pct = ((idx / (frames.length - 1)) * 100).toFixed(1);
      const alignStyle = idx === 0
        ? 'left: 0%; transform: translateX(0);'
        : (idx === frames.length - 1 ? 'left: 100%; transform: translateX(-100%);' : `left: ${pct}%; transform: translateX(-50%);`);
      return `<span class="scrubber-phase-pin ${cls}" style="${alignStyle}" title="${escapeAttr(label)} (Frame ${idx + 1})">${escapeHTML(label)}</span>`;
    };

    return `
      <div class="evidence-viewport-stage">
        <img src="${escapeAttr(currentFrame.image_url)}"
             alt="${escapeAttr(`${assetName} optical camera frame ${safeIdx + 1} of ${frames.length} captured at ${frameTimeStr}`)}"
             class="evidence-frame-img"
             id="evidence-sequence-img"
             loading="eager" />
      </div>
      <div class="evidence-frame-meta-bar">
        <span class="frame-counter-pill" id="evidence-live-counter" aria-live="polite">
          Frame ${safeIdx + 1} / ${frames.length} • ${escapeHTML(frameTimeStr)}
        </span>
        <span id="evidence-live-badges" style="display: contents;">${topBadgesHtml}</span>
      </div>

      <div class="evidence-scrubber-wrap">
        <div class="scrubber-pins-track" aria-hidden="true">
          ${buildPin(startIdx, '🟢 Start', 'pin-start')}
          ${buildPin(peakIdx, '⭐ Peak', 'pin-peak')}
          ${buildPin(endIdx, '🔵 End', 'pin-end')}
        </div>
        <input type="range"
               id="evidence-scrubber-slider"
               class="evidence-scrubber-input"
               min="0"
               max="${Math.max(0, frames.length - 1)}"
               step="1"
               value="${safeIdx}"
               aria-label="Scrub event transition frame sequence from frame 1 to ${frames.length}" />
        <div class="scrubber-endpoints-row">
          <span>${escapeHTML(formatTimeOnlyGmt(frames[0]?.timestamp))} (Frame 1)</span>
          <span>${escapeHTML(formatTimeOnlyGmt(frames[frames.length - 1]?.timestamp))} (Frame ${frames.length})</span>
        </div>
      </div>

      <div class="evidence-transport-bar" role="toolbar" aria-label="Sequence Playback Controls">
        <div class="transport-left-group">
          <button type="button" class="evidence-transport-btn btn-play-toggle" id="evidence-play-btn" aria-label="${this.isPlaying ? 'Pause transition sequence' : 'Play transition sequence'}">
            <span aria-hidden="true">${this.isPlaying ? '⏸' : '▶'}</span>
            <span>${this.isPlaying ? 'Pause' : 'Play'}</span>
          </button>
          <button type="button" class="evidence-transport-btn" id="evidence-prev-btn" aria-label="Previous frame">
            <span aria-hidden="true">◀</span> Prev
          </button>
          <button type="button" class="evidence-transport-btn" id="evidence-next-btn" aria-label="Next frame">
            Next <span aria-hidden="true">▶</span>
          </button>
        </div>

        <div class="transport-right-group">
          <span class="speed-label">Speed:</span>
          <button type="button" class="evidence-transport-btn speed-btn${this.playbackSpeed === 1 ? ' active' : ''}" data-playback-speed="1" aria-pressed="${this.playbackSpeed === 1}">1×</button>
          <button type="button" class="evidence-transport-btn speed-btn${this.playbackSpeed === 2 ? ' active' : ''}" data-playback-speed="2" aria-pressed="${this.playbackSpeed === 2}">2×</button>
        </div>
      </div>
    `;
  }

  _renderSingleKeyframeHtml(ev, keyframes) {
    const selected = keyframes[this.selectedPhase] || keyframes.peak || keyframes.start || keyframes.end;
    if (!selected || !selected.image_url) {
      if (selected?.fallback_mode === 'NIGHT_TELEMETRY') {
        return this._renderNightTelemetryCard(ev, selected);
      }
      return this._renderFrameUnavailableCard(ev, selected);
    }

    const isNightVision = Boolean(selected.is_night_vision ?? (selected.is_daylight === false || selected.fallback_mode === 'NIGHT_TELEMETRY'));
    const nightVisionBadge = isNightVision
      ? '<span class="frame-phase-badge badge-night-vision">🌙 NIGHT VISION</span>'
      : '';

    const assetName = ASSET_DISPLAY_NAMES[ev.asset_id] || ev.asset_id || 'Asset';
    const timeStr = formatShortGmt(selected.timestamp);
    const deltaMins = typeof selected.delta_ms === 'number'
      ? `Δt ${(selected.delta_ms / 60000).toFixed(1)}m from gauge`
      : 'Matched keyframe';

    return `
      <div class="evidence-viewport-stage">
        <img src="${escapeAttr(selected.image_url)}"
             alt="${escapeAttr(`${assetName} ${selected.label || this.selectedPhase} keyframe captured at ${timeStr}`)}"
             class="evidence-frame-img"
             loading="eager" />
      </div>
      <div class="evidence-frame-meta-bar">
        <span class="frame-counter-pill" aria-live="polite">
          ${escapeHTML((selected.label || this.selectedPhase).toUpperCase())} KEYFRAME • ${escapeHTML(timeStr)}
        </span>
        ${nightVisionBadge}
        <span class="frame-phase-badge badge-seq-peak">${escapeHTML(selected.phase || 'KEYFRAME')} • ${escapeHTML(deltaMins)}</span>
      </div>
    `;
  }

  _renderCompareModeHtml(ev, frames, keyframes) {
    const assetName = ASSET_DISPLAY_NAMES[ev.asset_id] || ev.asset_id || 'Asset';
    const earliestSeqFrame = frames.length > 0 ? frames[0] : null;
    const earliestDaylightSeqFrame = frames.find(
      f => f && f.image_url && !f.is_night_vision && f.is_daylight !== false
    ) || null;

    let beforeItem = (keyframes.start && keyframes.start.image_url) ? keyframes.start : (earliestSeqFrame ? {
      label: 'Pre-Transition (T-60m)',
      phase: 'PRE_EVENT',
      timestamp: earliestSeqFrame.timestamp,
      image_url: earliestSeqFrame.image_url,
      fallback_mode: earliestSeqFrame.fallback_mode || null,
      is_daylight: earliestSeqFrame.is_daylight,
      is_night_vision: Boolean(
        earliestSeqFrame.is_night_vision ?? (earliestSeqFrame.is_daylight === false || earliestSeqFrame.fallback_mode === 'NIGHT_TELEMETRY')
      )
    } : keyframes.start || null);

    // Allow 1-click override if Start was at night (night vision or dark fallback) but an early daylight sequence frame exists
    const beforeIsNight = Boolean(
      beforeItem && (
        beforeItem.is_night_vision ||
        beforeItem.is_daylight === false ||
        beforeItem.fallback_mode === 'NIGHT_TELEMETRY'
      )
    );
    const canOfferDawnFallback = Boolean(
      beforeIsNight &&
      earliestDaylightSeqFrame &&
      earliestDaylightSeqFrame.image_url &&
      earliestDaylightSeqFrame.image_url !== beforeItem?.image_url
    );

    if (canOfferDawnFallback && this.useDawnFallbackInCompare) {
      beforeItem = {
        label: 'Earliest Daylight Frame',
        phase: 'DAWN_SEQUENCE_START',
        timestamp: earliestDaylightSeqFrame.timestamp,
        image_url: earliestDaylightSeqFrame.image_url,
        fallback_mode: null,
        is_daylight: true,
        is_night_vision: false
      };
    }

    const lastSeqFrame = frames.length > 1 ? frames[frames.length - 1] : null;
    const afterItem = (keyframes.end && keyframes.end.image_url)
      ? keyframes.end
      : (keyframes.peak && keyframes.peak.image_url ? keyframes.peak : (lastSeqFrame ? {
          label: 'Post-Transition Frame',
          phase: 'EVENT_TRANSITION',
          timestamp: lastSeqFrame.timestamp,
          image_url: lastSeqFrame.image_url,
          fallback_mode: lastSeqFrame.fallback_mode || null,
          is_daylight: lastSeqFrame.is_daylight,
          is_night_vision: Boolean(
            lastSeqFrame.is_night_vision ?? (lastSeqFrame.is_daylight === false || lastSeqFrame.fallback_mode === 'NIGHT_TELEMETRY')
          )
        } : keyframes.end || keyframes.peak || keyframes.start));

    const panes = this.compareSwapped
      ? [{ role: 'AFTER (Post-Transition)', isBefore: false, item: afterItem }, { role: 'BEFORE (Transition Start)', isBefore: true, item: beforeItem }]
      : [{ role: 'BEFORE (Transition Start)', isBefore: true, item: beforeItem }, { role: 'AFTER (Post-Transition)', isBefore: false, item: afterItem }];

    const dawnFallbackBtnHtml = (canOfferDawnFallback && !this.useDawnFallbackInCompare)
      ? `
        <button type="button" class="evidence-transport-btn" id="btn-use-dawn-compare">
          ☀️ Compare Earliest Daylight Frame (${escapeHTML(formatTimeOnlyGmt(earliestDaylightSeqFrame.timestamp))})
        </button>
      `
      : '';

    const renderPane = (pane) => {
      const item = pane.item;
      if (!item || !item.image_url) {
        const isNightPane = !item || item.fallback_mode === 'NIGHT_TELEMETRY' || item.is_night_vision || item.is_daylight === false;
        return `
          <div class="evidence-compare-pane">
            <div class="compare-pane-header">
              <strong>${escapeHTML(pane.role)}</strong>
              <span>${escapeHTML(formatShortGmt(item?.timestamp || ev.start_time))}</span>
            </div>
            <div class="compare-pane-night">
              <span aria-hidden="true">🌙</span>
              <strong>${isNightPane ? 'Night Telemetry Active' : 'Optical Frame Unavailable'}</strong>
              <p>${isNightPane ? 'Frame obscured by darkness' : 'No archived frame'} at ${escapeHTML(formatTimeOnlyGmt(item?.timestamp || ev.start_time))}. Sensor stage verified.</p>
              ${pane.isBefore ? dawnFallbackBtnHtml : ''}
            </div>
          </div>
        `;
      }

      const isNightVision = Boolean(item.is_night_vision ?? (item.is_daylight === false || item.fallback_mode === 'NIGHT_TELEMETRY'));
      const nightVisionBadge = isNightVision
        ? ' <span class="frame-phase-badge badge-night-vision">🌙 NIGHT VISION</span>'
        : '';

      return `
        <div class="evidence-compare-pane">
          <div class="compare-pane-header">
            <strong>${escapeHTML(pane.role)}</strong>
            <span>${escapeHTML(formatShortGmt(item.timestamp))}${isNightVision ? ' • 🌙 Night Vision' : ''}${nightVisionBadge}</span>
          </div>
          <div class="compare-pane-img-wrap">
            <img src="${escapeAttr(item.image_url)}"
                 alt="${escapeAttr(`${assetName} ${pane.role} captured at ${formatShortGmt(item.timestamp)}`)}"
                 class="evidence-frame-img" />
          </div>
          ${pane.isBefore && dawnFallbackBtnHtml ? `<div class="compare-pane-actions">${dawnFallbackBtnHtml}</div>` : ''}
        </div>
      `;
    };

    return `
      <div class="evidence-compare-toolbar">
        <span class="compare-toolbar-label">Side-by-side optical transition comparison (Pre-Transition Baseline vs. Peak/Transition Moment)</span>
        <button type="button" class="evidence-transport-btn" id="evidence-swap-compare-btn" aria-label="Swap Before and After comparison order">
          🔄 Swap A↔B
        </button>
      </div>
      <div class="evidence-compare-grid">
        ${panes.map(renderPane).join('')}
      </div>
    `;
  }

  _bindEvidencePanelEvents(container, frames, keyframes) {
    // Mode tabs
    container.querySelectorAll('[data-evidence-mode]').forEach(btn => {
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-evidence-mode');
        this.stopSequencePlayback();
        this.evidenceViewMode = mode;
        this.renderVisualEvidencePanel();
      });
    });

    // Phase pills
    container.querySelectorAll('[data-evidence-phase]').forEach(btn => {
      btn.addEventListener('click', () => {
        const phase = btn.getAttribute('data-evidence-phase');
        this.stopSequencePlayback();
        this.selectedPhase = phase;
        const targetKf = keyframes[phase];

        if (this.evidenceViewMode === 'sequence') {
          if (!targetKf?.image_url) {
            // Switch to keyframes view to show the fallback card for that missing phase
            this.evidenceViewMode = 'keyframes';
          } else if (targetKf?.timestamp && frames.length > 0) {
            const idx = this._findNearestSequenceIndex(frames, targetKf.timestamp);
            if (idx >= 0) this.sequenceIndex = idx;
          }
        }
        this.renderVisualEvidencePanel();
      });
    });

    // Scrubber range input
    const slider = container.querySelector('#evidence-scrubber-slider');
    if (slider) {
      slider.addEventListener('input', (e) => {
        this.stopSequencePlayback();
        this.jumpToSequenceIndex(parseInt(e.target.value, 10));
      });
    }

    // Play / Pause button
    const playBtn = container.querySelector('#evidence-play-btn');
    if (playBtn) {
      playBtn.addEventListener('click', () => {
        this.toggleSequencePlayback();
      });
    }

    // Prev / Next frame buttons
    const prevBtn = container.querySelector('#evidence-prev-btn');
    if (prevBtn) {
      prevBtn.addEventListener('click', () => {
        this.stopSequencePlayback();
        this.stepFrame(-1);
      });
    }

    const nextBtn = container.querySelector('#evidence-next-btn');
    if (nextBtn) {
      nextBtn.addEventListener('click', () => {
        this.stopSequencePlayback();
        this.stepFrame(1);
      });
    }

    // Speed buttons
    container.querySelectorAll('[data-playback-speed]').forEach(btn => {
      btn.addEventListener('click', () => {
        const spd = parseInt(btn.getAttribute('data-playback-speed'), 10);
        this.playbackSpeed = spd === 2 ? 2 : 1;
        if (this.isPlaying) {
          this.stopSequencePlayback();
          this.startSequencePlayback();
        } else {
          this.renderVisualEvidencePanel();
        }
      });
    });

    // Compare Swap button
    const swapBtn = container.querySelector('#evidence-swap-compare-btn');
    if (swapBtn) {
      swapBtn.addEventListener('click', () => {
        this.compareSwapped = !this.compareSwapped;
        this.renderVisualEvidencePanel();
      });
    }

    // Dawn fallback button in Compare mode
    const dawnBtn = container.querySelector('#btn-use-dawn-compare');
    if (dawnBtn) {
      dawnBtn.addEventListener('click', () => {
        this.useDawnFallbackInCompare = true;
        this.renderVisualEvidencePanel();
      });
    }
  }

  /**
   * Steps forward or backward by `delta` frames
   */
  stepFrame(delta) {
    if (!this.activeEvent) return;
    const frames = this._getPlayableSequenceFrames(this.activeEvent);
    if (this.evidenceViewMode === 'sequence' && frames.length > 0) {
      const nextIdx = (this.sequenceIndex + delta + frames.length) % frames.length;
      this.jumpToSequenceIndex(nextIdx);
    } else if (this.evidenceViewMode === 'keyframes') {
      const keyframes = this._normalizeKeyframes(this.activeEvent);
      const order = ['start', 'peak', 'end'].filter(k => Boolean(keyframes[k]));
      if (order.length > 0) {
        const currIdx = Math.max(0, order.indexOf(this.selectedPhase));
        const nextPhase = order[(currIdx + delta + order.length) % order.length];
        this.selectedPhase = nextPhase;
        this.renderVisualEvidencePanel();
      }
    }
  }

  /**
   * Updates sequence index and refreshes viewport DOM in-place without losing slider focus
   */
  jumpToSequenceIndex(index) {
    if (!this.activeEvent) return;
    const frames = this._getPlayableSequenceFrames(this.activeEvent);
    if (frames.length === 0) return;

    this.sequenceIndex = Math.max(0, Math.min(frames.length - 1, index));
    const currentFrame = frames[this.sequenceIndex];

    if (!this.backdrop) return;
    const imgEl = this.backdrop.querySelector('#evidence-sequence-img');
    const counterEl = this.backdrop.querySelector('#evidence-live-counter');
    const sliderEl = this.backdrop.querySelector('#evidence-scrubber-slider');

    if (imgEl && currentFrame) {
      const frameTimeStr = formatShortGmt(currentFrame.timestamp);
      const assetName = ASSET_DISPLAY_NAMES[this.activeEvent.asset_id] || this.activeEvent.asset_id || 'Asset';
      const keyframes = this._normalizeKeyframes(this.activeEvent);
      const topBadgesHtml = this._renderSequenceTopBadgesHtml(this.activeEvent, frames, keyframes, this.sequenceIndex);
      imgEl.src = currentFrame.image_url;
      imgEl.alt = `${assetName} optical camera frame ${this.sequenceIndex + 1} of ${frames.length} captured at ${frameTimeStr}`;
      if (counterEl) {
        counterEl.textContent = `Frame ${this.sequenceIndex + 1} / ${frames.length} • ${frameTimeStr}`;
      }
      const badgesEl = this.backdrop.querySelector('#evidence-live-badges');
      if (badgesEl) {
        badgesEl.innerHTML = topBadgesHtml;
      } else {
        const metaBarEl = this.backdrop.querySelector('.evidence-frame-meta-bar, .evidence-frame-overlay-top');
        if (metaBarEl) {
          metaBarEl.innerHTML = `
            <span class="frame-counter-pill" id="evidence-live-counter" aria-live="polite">
              Frame ${this.sequenceIndex + 1} / ${frames.length} • ${escapeHTML(frameTimeStr)}
            </span>
            <span id="evidence-live-badges" style="display: contents;">${topBadgesHtml}</span>
          `;
        }
      }
      if (sliderEl && Number(sliderEl.value) !== this.sequenceIndex) {
        sliderEl.value = String(this.sequenceIndex);
      }
    } else {
      this.renderVisualEvidencePanel();
    }
  }

  toggleSequencePlayback() {
    if (this.isPlaying) {
      this.stopSequencePlayback();
      this.renderVisualEvidencePanel();
    } else {
      this.startSequencePlayback();
    }
  }

  startSequencePlayback() {
    if (!this.activeEvent) return;
    const frames = this._getPlayableSequenceFrames(this.activeEvent);
    if (frames.length <= 1) return;

    this.stopSequencePlayback();
    this.isPlaying = true;
    this.renderVisualEvidencePanel();

    const intervalMs = this.playbackSpeed === 2 ? 325 : 650;
    this.playbackTimer = setInterval(() => {
      if (!this.isOpen() || this.activeTab !== 'evidence') {
        this.stopSequencePlayback();
        return;
      }
      const nextIdx = (this.sequenceIndex + 1) % frames.length;
      this.jumpToSequenceIndex(nextIdx);
    }, intervalMs);
  }

  stopSequencePlayback() {
    this.isPlaying = false;
    if (this.playbackTimer) {
      clearInterval(this.playbackTimer);
      this.playbackTimer = null;
    }
  }

  /**
   * Closes the modal, stops any active sequence timer, and restores focus
   */
  close() {
    this.stopSequencePlayback();
    this.stopTimeMachinePlayback();
    this._clearTimeMachineDebounce();
    this._abortTimeMachineFetch();
    if (typeof document === 'undefined') return;
    const backdrop = this.backdrop || document.getElementById(this.modalId);
    if (backdrop && backdrop.classList.contains('open')) {
      // Return focus BEFORE setting aria-hidden="true" so assistive tech never sees a focused hidden descendant
      if (this.activeTriggerElement && this.activeTriggerElement.isConnected !== false && typeof this.activeTriggerElement.focus === 'function') {
        try {
          this.activeTriggerElement.focus();
        } catch (e) {
          // Ignore focus errors
        }
      }
      // Always blur if focus remained inside the modal (e.g. if trigger was detached by a 60s re-render)
      if (document.activeElement && backdrop.contains(document.activeElement) && typeof document.activeElement.blur === 'function') {
        document.activeElement.blur();
      }
      backdrop.classList.remove('open');
      backdrop.setAttribute('aria-hidden', 'true');
    }
  }

  /**
   * Initializes delegated click listener on both Field Guide and Visual Evidence trigger buttons
   */
  initTriggers(container = document) {
    if (typeof container === 'undefined' || !container.addEventListener) return;
    if (container._cameraModalTriggersBound) return;
    container._cameraModalTriggersBound = true;

    container.addEventListener('click', (e) => {
      const evidenceTrigger = e.target.closest('[data-visual-evidence-event-id], [data-visual-evidence-asset], .visual-evidence-trigger');
      if (evidenceTrigger) {
        e.preventDefault();
        const eventId = evidenceTrigger.getAttribute('data-visual-evidence-event-id');
        const assetId = evidenceTrigger.getAttribute('data-visual-evidence-asset');
        this.openVisualEvidence(eventId || assetId, evidenceTrigger);
        return;
      }

      const guideTrigger = e.target.closest('[data-camera-guide], .camera-guide-trigger');
      if (guideTrigger) {
        e.preventDefault();
        const siteKey = guideTrigger.getAttribute('data-camera-guide') || guideTrigger.dataset.cameraGuide;
        this.open(siteKey, guideTrigger);
      }
    });
  }

  isOpen() {
    return Boolean(this.backdrop && this.backdrop.classList.contains('open'));
  }

  destroy() {
    this.stopSequencePlayback();
    this._clearTimeMachineDebounce();
    this._abortTimeMachineFetch();
    if (typeof document !== 'undefined') {
      document.removeEventListener('keydown', this._handleKeyDown);
    }
    if (this.backdrop && this.backdrop.parentNode) {
      this.backdrop.parentNode.removeChild(this.backdrop);
      this.backdrop = null;
    }
    if (defaultControllerInstance === this) {
      defaultControllerInstance = null;
    }
  }
}

function formatShortGmt(isoStr) {
  if (!isoStr) return 'N/A';
  const d = new Date(isoStr);
  if (isNaN(d.getTime())) return String(isoStr);
  return d.toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZone: 'UTC'
  }) + ' GMT';
}

function formatTimeOnlyGmt(isoStr) {
  if (!isoStr) return '--:--';
  const d = new Date(isoStr);
  if (isNaN(d.getTime())) return '--:--';
  return d.toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC'
  }) + ' GMT';
}

/**
 * Only same-origin archived event frames are ever rendered as images.
 */
export function isValidEventImageUrl(url) {
  return typeof url === 'string' && /^\/api\/events\/\d+\/frames\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9._-]+\.jpe?g$/i.test(url);
}

function safeImageUrl(url) {
  return isValidEventImageUrl(url) ? url : null;
}

/**
 * Only same-origin buffered Time-Machine camera frames are ever rendered as images.
 */
export function isValidTimeMachineImageUrl(url) {
  return typeof url === 'string' &&
    /^\/api\/cameras\/[a-z0-9_]+\/frame\?file=[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}(?:\.[0-9]{3}|-[0-9]{3})?Z\.jpg$/.test(url);
}

/**
 * Formats the photo-to-gauge capture time delta in plain English [AMEND-C1].
 * Returns empty string when delta is 0 minutes or unavailable.
 * @param {number|null|undefined} deltaMinutes
 * @returns {string}
 */
export function formatPhotoGaugeTimeDelta(deltaMinutes) {
  if (typeof deltaMinutes !== 'number' || !Number.isFinite(deltaMinutes)) return '';
  const rounded = Math.round(deltaMinutes);
  if (rounded === 0) return '';
  const sign = rounded > 0 ? '+' : '';
  return `Photo taken: ${sign}${rounded} min from gauge reading`;
}

/**
 * Resolves and filters candidate camera IDs for Time-Machine replay, excluding
 * `confidence === 'low'` staff-gauge cameras (`westonzoyland_ps`) [AMEND-C2].
 *
 * @param {string|null|undefined} stationId
 * @param {string[]|null|undefined} cameraIds
 * @returns {string[]}
 */
export function resolveTimeMachineCameraIds(stationId, cameraIds = null) {
  const rawList = Array.isArray(cameraIds) && cameraIds.length > 0
    ? cameraIds
    : (stationId && Object.hasOwn(STATION_CAMERA_DEFAULTS, String(stationId))
      ? STATION_CAMERA_DEFAULTS[String(stationId)]
      : []);

  const seen = new Set();
  const result = [];
  for (const rawId of rawList) {
    if (typeof rawId !== 'string') continue;
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    if (!Object.hasOwn(CAMERA_TIME_MACHINE_META, id)) continue;
    const staffGaugeMeta = Object.hasOwn(STAFF_GAUGE_CAMERA_MAP, id) ? STAFF_GAUGE_CAMERA_MAP[id] : null;
    if (staffGaugeMeta && staffGaugeMeta.confidence === 'low') continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

/**
 * Opens the 7-Day Buffered Camera Time-Machine modal tab directly [Issue #127].
 *
 * @param {object} options
 * @param {string} [options.stationId]
 * @param {string[]} [options.cameraIds]
 * @param {string} [options.timestampIso]
 * @param {Array<object>|object} [options.stageReadings]
 * @param {string} [options.stationLabel]
 * @param {HTMLElement|null} [triggerEl=null]
 */
export function openCameraTimeMachine(options = {}, triggerEl = null) {
  const controller = defaultControllerInstance || new CameraModalController();
  controller.openTimeMachine(options, triggerEl);
  return controller;
}

export function createCameraModal(options) {
  return new CameraModalController(options);
}
