/**
 * Issue #24: Visual Evidence UI tests (zero-dependency, no DOM library).
 * Covers keyframe dedup, playable sequence frames, night telemetry, corridor/topology/dashboard wiring,
 * and the status payload contract.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CameraModalController, isValidEventImageUrl } from '../src/js/modules/camera_modal.js';
import {
  PLAIN_ENGLISH_STATE_LABELS,
  formatPlainEnglishState,
  formatPlainEnglishTransition,
  classifyVisualEvidenceFreshness
} from '../src/js/modules/state_labels.js';
import { resolveEventAssetMeta, renderEventsTimeline } from '../src/js/app.js';
import { renderCorridorRow } from '../src/js/roads.js';
import { validateApiStatusPayload } from '../src/js/contracts/api_status_schema.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
// Logic-only instance: skips constructor (which builds DOM)
const ctl = Object.create(CameraModalController.prototype);

const U = (id, ts) => `/api/events/${id}/frames/cam/${ts}.jpg`;

test('Issue #24 Visual Evidence UI Suite', async (t) => {
  await t.test('1. Binary tidal_gate transition omits Peak keyframe', () => {
    const ev = {
      id: 101, asset_type: 'tidal_gate', asset_id: 'dunball_outfall', status: 'CLOSED',
      start_time: '2026-11-10T14:24:00.000Z', peak_time: '2026-11-10T14:35:00.000Z', end_time: '2026-11-10T14:45:00.000Z',
      camera_evidence: { keyframes: {
        start: { timestamp: '2026-11-10T14:24:47Z', image_url: U(101, 'a') },
        peak: { timestamp: '2026-11-10T14:34:47Z', image_url: U(101, 'b') },
        end: { timestamp: '2026-11-10T14:44:48Z', image_url: U(101, 'c') } },
        sequence_frames: [{ timestamp: '2026-11-10T14:24:47Z', image_url: U(101, 'a') }, { timestamp: '2026-11-10T14:44:48Z', image_url: U(101, 'c') }] }
    };
    const kf = ctl._normalizeKeyframes(ev);
    assert.ok(kf.start); assert.ok(kf.end); assert.equal(kf.peak, null);
    assert.equal(ctl._getPlayableSequenceFrames(ev).length, 2);
  });

  await t.test('2. Spillway with distinct Peak keeps it; identical Peak is dropped', () => {
    const base = { id: 102, asset_type: 'spillway', asset_id: 'hookbridge', status: 'CLOSED',
      start_time: '2026-11-10T05:15:00Z', peak_time: '2026-11-10T11:30:00Z', end_time: '2026-11-10T14:45:00Z' };
    const mk = (peakUrl, peakTs) => ({ ...base, camera_evidence: { keyframes: {
      start: { timestamp: '2026-11-10T05:15:00Z', image_url: U(102, 's') },
      peak: { timestamp: peakTs, image_url: peakUrl },
      end: { timestamp: '2026-11-10T14:45:00Z', image_url: U(102, 'e') } } } });
    assert.ok(ctl._normalizeKeyframes(mk(U(102, 'p'), '2026-11-10T11:30:00Z')).peak);
    assert.equal(ctl._normalizeKeyframes(mk(U(102, 'e'), '2026-11-10T14:45:00Z')).peak, null);
    assert.equal(ctl._normalizeKeyframes(mk(U(102, 'x'), '2026-11-10T14:42:00Z')).peak, null);
  });

  await t.test('3. Night vision sequence frames are playable; NIGHT_TELEMETRY with zero images yields empty', () => {
    const evNight = { id: 103, asset_type: 'road', asset_id: 'muchelney_access', status: 'CLOSED',
      camera_evidence: { fallback_mode: null, sequence_frames: [{ timestamp: '2026-11-12T06:14:59Z', image_url: '/api/events/103/frames/cam/2026-11-12T06-14-59Z.jpg', is_night_vision: true }] } };
    assert.equal(ctl._getPlayableSequenceFrames(evNight).length, 1);

    const evNoImage = { id: 104, asset_type: 'road', asset_id: 'muchelney_access', status: 'CLOSED',
      camera_evidence: { fallback_mode: 'NIGHT_TELEMETRY', image_url: null, sequence_frames: [] } };
    assert.deepEqual(ctl._getPlayableSequenceFrames(evNoImage), []);
  });

  await t.test('4. Corridor row renders Visual Evidence / Night Telemetry triggers', () => {
    const corridor = { asset_id: 'cuts_road', name: 'Cuts Road', corridor_type: 'X', status: 'PASSABLE',
      badge_class: 'badge-passable', badge_symbol: '🟢', badge_label: 'PASSABLE', stage_mAOD: 4.4, crown_elevation_mAOD: 7.35, clearance_text: 'ok' };
    const day = renderCorridorRow(corridor, { id: 201, asset_id: 'cuts_road', camera_evidence: { fallback_mode: null,
      sequence_frames: [{ timestamp: 'a', image_url: '/a.jpg' }, { timestamp: 'b', image_url: '/b.jpg' }] } });
    assert.match(day, /data-visual-evidence-event-id="201"/);
    assert.match(day, /Visual Evidence \(2\)/);
    const night = renderCorridorRow(corridor, { id: 202, asset_id: 'cuts_road', camera_evidence: { fallback_mode: 'NIGHT_TELEMETRY', sequence_frames: [] } });
    assert.match(night, /Night Telemetry/);
    assert.doesNotMatch(renderCorridorRow(corridor, null), /visual-evidence-trigger/);
  });

  await t.test('5. Evidence wired into dashboard, roads card, and topology inspector', () => {
    const app = read('src/js/app.js'),
      topo = read('src/js/topology.js') + '\n' + read('src/js/modules/topology_inspector_renderers.js'),
      roads = read('src/js/roads.js');
    for (const [n, s] of [['app', app], ['topology', topo], ['roads', roads]]) {
      assert.ok(s.includes('visual-evidence-trigger'), n + ' must render visual-evidence-trigger');
    }
    assert.ok(topo.includes('setCameraEventsCatalog') && topo.includes('/api/events'), 'topology must load events catalog');
    assert.ok(topo.includes('initCameraGuideTriggers'), 'topology must init triggers');
    assert.ok(app.includes('renderEventsTimeline'));
  });

  await t.test('6. API Status Schema allows optional camera_evidence', () => {
    const now = new Date().toISOString();
    const res = validateApiStatusPayload({
      status: 'ok', generated_at: now,
      system_timestamps: { latest_ea_reading_at: now, db_synced_at: now, client_poll_at: now },
      global_status: { counter_pill: 'x', banner_text: 'y', top_severity: 3, is_tide_locked: false },
      roads: { counts: { all: 0, impassable: 0, encroaching: 0, passable: 0 }, corridors_list: [] },
      active_events: [{ id: 1, asset_type: 'spillway', asset_id: 'hookbridge', from_state: 'SECURE', to_state: 'NEAR_CREST',
        severity_tier: 2, start_time: now, end_time: null, duration_seconds: 120, duration_formatted: '0h 2m',
        trigger_stage_mAOD: 7.2, peak_stage_mAOD: 7.22, peak_time: now, clearance_m: 0.23, status: 'ACTIVE', narrative: 'n',
        camera_id: 'c', camera_snapshot_id: 5,
        camera_evidence: { snapshot_id: 5, camera_id: 'c', image_url: '/a.jpg', fallback_mode: null, sequence_frames: [] } }]
    });
    assert.equal(res.valid, true, (res.errors || []).join(', '));
  });

  await t.test('7. Same-origin image URL validation, catalog reset, and zero user-facing RULE-IDs', () => {
    assert.equal(isValidEventImageUrl('/api/events/101/frames/dunball_northern_flap/2026-11-10T14-24-47.667Z.jpg'), true);
    assert.equal(isValidEventImageUrl('https://evil.example/x.jpg'), false);
    assert.equal(isValidEventImageUrl('javascript:alert(1)'), false);
    assert.equal(isValidEventImageUrl('/api/events/101/frames/../secret.jpg'), false);

    const mockModal = Object.assign(Object.create(CameraModalController.prototype), {
      eventsById: new Map([['999', { id: 999 }]]),
      eventsByAsset: new Map([['stale_asset', { id: 999 }]])
    });
    mockModal.setEventsCatalog([{ id: 1, asset_id: 'hookbridge', status: 'ACTIVE' }]);
    assert.equal(mockModal.eventsById.has('999'), false);
    assert.equal(mockModal.eventsByAsset.has('stale_asset'), false);
    assert.equal(mockModal.eventsById.has('1'), true);

    const modalSrc = read('src/js/modules/camera_modal.js');
    assert.doesNotMatch(modalSrc, /Optical Ground-Truth \[RULE-/);
    assert.doesNotMatch(modalSrc, /Physical Limitations \[RULE-/);
  });

  await t.test('8. _normalizeKeyframes(ev) preserves is_night_vision: true and is_daylight: false across start, peak, and end', () => {
    const ev = {
      id: 301,
      asset_type: 'spillway',
      asset_id: 'hookbridge',
      status: 'CLOSED',
      start_time: '2026-11-10T01:00:00Z',
      peak_time: '2026-11-10T03:30:00Z',
      end_time: '2026-11-10T06:00:00Z',
      camera_evidence: {
        keyframes: {
          start: { timestamp: '2026-11-10T01:02:00Z', image_url: U(301, 's'), is_daylight: false, is_night_vision: true, fallback_mode: null },
          peak: { timestamp: '2026-11-10T03:28:00Z', image_url: U(301, 'p'), is_daylight: false, is_night_vision: true, fallback_mode: null },
          end: { timestamp: '2026-11-10T06:03:00Z', image_url: U(301, 'e'), is_daylight: false, is_night_vision: true, fallback_mode: null }
        }
      }
    };
    const kf = ctl._normalizeKeyframes(ev);
    for (const slot of ['start', 'peak', 'end']) {
      assert.ok(kf[slot], `${slot} keyframe must exist`);
      assert.equal(kf[slot].is_night_vision, true, `${slot}.is_night_vision must be preserved as true`);
      assert.equal(kf[slot].is_daylight, false, `${slot}.is_daylight must be preserved as false`);
    }

    // Also verify single-snapshot fallback preserves is_night_vision & is_daylight
    const singleEv = {
      id: 302,
      asset_type: 'road',
      asset_id: 'cuts_road',
      status: 'ACTIVE',
      start_time: '2026-11-10T02:00:00Z',
      camera_evidence: {
        trigger_reason: 'EVENT_START',
        fetched_at: '2026-11-10T02:01:00Z',
        image_url: U(302, 'single'),
        is_daylight: false,
        is_night_vision: true,
        fallback_mode: null
      }
    };
    const singleKf = ctl._normalizeKeyframes(singleEv);
    assert.equal(singleKf.start.is_night_vision, true);
    assert.equal(singleKf.start.is_daylight, false);
  });

  await t.test('9. renderVisualEvidencePanel, _renderSingleKeyframeHtml, and _renderCompareModeHtml emit .badge-night-vision, Night Vision phase pills, and Dawn Fallback toggle', () => {
    const ev = {
      id: 303,
      asset_type: 'spillway',
      asset_id: 'hookbridge',
      from_state: 'NEAR_CREST',
      to_state: 'OVERTOPPING',
      status: 'CLOSED',
      peak_stage_mAOD: 7.55,
      start_time: '2026-11-10T02:00:00Z',
      peak_time: '2026-11-10T05:00:00Z',
      end_time: '2026-11-10T10:00:00Z',
      camera_evidence: {
        camera_id: 'hookbridge_crest',
        fallback_mode: null,
        keyframes: {
          start: { timestamp: '2026-11-10T02:00:00Z', image_url: U(303, 'night_start'), is_daylight: false, is_night_vision: true, delta_ms: 60000 },
          peak: { timestamp: '2026-11-10T05:00:00Z', image_url: U(303, 'night_peak'), is_daylight: false, is_night_vision: true, delta_ms: 30000 },
          end: { timestamp: '2026-11-10T10:00:00Z', image_url: U(303, 'day_end'), is_daylight: true, is_night_vision: false, delta_ms: 45000 }
        },
        sequence_frames: [
          { timestamp: '2026-11-10T02:00:00Z', image_url: U(303, 'night_start'), is_daylight: false, is_night_vision: true },
          { timestamp: '2026-11-10T08:15:00Z', image_url: U(303, 'dawn_seq'), is_daylight: true, is_night_vision: false },
          { timestamp: '2026-11-10T10:00:00Z', image_url: U(303, 'day_end'), is_daylight: true, is_night_vision: false }
        ]
      }
    };

    const keyframes = ctl._normalizeKeyframes(ev);
    const frames = ctl._getPlayableSequenceFrames(ev);

    // Single keyframe HTML for night-vision start
    const modalInstance = Object.assign(Object.create(CameraModalController.prototype), {
      activeEvent: ev,
      selectedPhase: 'start',
      evidenceViewMode: 'keyframes',
      sequenceIndex: 0,
      isPlaying: false,
      playbackSpeed: 1,
      compareSwapped: false,
      useDawnFallbackInCompare: false,
      fieldGuides: {},
      defaultSiteKey: 'hookbridge',
      activeSiteKey: 'hookbridge'
    });

    const singleHtml = modalInstance._renderSingleKeyframeHtml(ev, keyframes);
    assert.match(singleHtml, /badge-night-vision/);
    assert.match(singleHtml, /🌙 NIGHT VISION/);

    // Compare mode HTML with night-vision start and daylight sequence frame -> offers Dawn Fallback toggle
    const compareHtml = modalInstance._renderCompareModeHtml(ev, frames, keyframes);
    assert.match(compareHtml, /badge-night-vision/);
    assert.match(compareHtml, /🌙 NIGHT VISION/);
    assert.match(compareHtml, /id="btn-use-dawn-compare"/);
    assert.match(compareHtml, /Compare Earliest Daylight Frame/);

    // Activate Dawn Fallback toggle -> replaces night start with earliest daylight sequence frame
    modalInstance.useDawnFallbackInCompare = true;
    const compareDawnHtml = modalInstance._renderCompareModeHtml(ev, frames, keyframes);
    assert.match(compareDawnHtml, /dawn_seq\.jpg/);
    assert.doesNotMatch(compareDawnHtml, /id="btn-use-dawn-compare"/);

    // Full renderVisualEvidencePanel emits "• Night Vision" phase pills and .badge-night-vision
    const containerEl = {
      innerHTML: '',
      querySelectorAll: () => [],
      querySelector: () => null
    };
    modalInstance.backdrop = {
      querySelector: (sel) => (sel === '#visual-evidence-container' ? containerEl : null)
    };
    modalInstance.renderVisualEvidencePanel();
    assert.match(containerEl.innerHTML, /• Night Vision/);
    assert.match(containerEl.innerHTML, /badge-night-vision/);
  });

  await t.test('10. jumpToSequenceIndex() dynamically updates .badge-night-vision and .badge-seq-* badges in the DOM', () => {
    const ev = {
      id: 304,
      asset_type: 'spillway',
      asset_id: 'hookbridge',
      status: 'CLOSED',
      peak_stage_mAOD: 7.60,
      start_time: '2026-11-10T02:00:00Z',
      peak_time: '2026-11-10T09:00:00Z',
      end_time: '2026-11-10T11:00:00Z',
      camera_evidence: {
        keyframes: {
          start: { timestamp: '2026-11-10T02:00:00Z', image_url: U(304, 'f0_night_start'), is_daylight: false, is_night_vision: true },
          peak: { timestamp: '2026-11-10T09:00:00Z', image_url: U(304, 'f2_day_peak'), is_daylight: true, is_night_vision: false },
          end: { timestamp: '2026-11-10T11:00:00Z', image_url: U(304, 'f3_day_end'), is_daylight: true, is_night_vision: false }
        },
        sequence_frames: [
          { timestamp: '2026-11-10T02:00:00Z', image_url: U(304, 'f0_night_start'), is_daylight: false, is_night_vision: true },
          { timestamp: '2026-11-10T08:00:00Z', image_url: U(304, 'f1_day_step'), is_daylight: true, is_night_vision: false },
          { timestamp: '2026-11-10T09:00:00Z', image_url: U(304, 'f2_day_peak'), is_daylight: true, is_night_vision: false },
          { timestamp: '2026-11-10T11:00:00Z', image_url: U(304, 'f3_day_end'), is_daylight: true, is_night_vision: false }
        ]
      }
    };

    const imgEl = { src: '', alt: '' };
    const counterEl = { textContent: '' };
    const badgesEl = { innerHTML: '' };
    const sliderEl = { value: '0' };

    const modalInstance = Object.assign(Object.create(CameraModalController.prototype), {
      activeEvent: ev,
      sequenceIndex: 0,
      backdrop: {
        querySelector: (sel) => {
          if (sel === '#evidence-sequence-img') return imgEl;
          if (sel === '#evidence-live-counter') return counterEl;
          if (sel === '#evidence-live-badges') return badgesEl;
          if (sel === '#evidence-scrubber-slider') return sliderEl;
          return null;
        }
      }
    });

    // Step 0: Night-vision Start frame
    modalInstance.jumpToSequenceIndex(0);
    assert.match(badgesEl.innerHTML, /badge-night-vision/);
    assert.match(badgesEl.innerHTML, /badge-seq-start/);
    assert.match(badgesEl.innerHTML, /🟢 TRANSITION START/);

    // Step 1: Daylight intermediate sequence frame -> removes .badge-night-vision, switches to .badge-seq-step
    modalInstance.jumpToSequenceIndex(1);
    assert.doesNotMatch(badgesEl.innerHTML, /badge-night-vision/);
    assert.match(badgesEl.innerHTML, /badge-seq-step/);
    assert.match(badgesEl.innerHTML, /🎞️ TRANSITION SEQUENCE/);
    assert.equal(sliderEl.value, '1');

    // Step 2: Daylight Peak frame -> switches to .badge-seq-peak
    modalInstance.jumpToSequenceIndex(2);
    assert.doesNotMatch(badgesEl.innerHTML, /badge-night-vision/);
    assert.match(badgesEl.innerHTML, /badge-seq-peak/);
    assert.match(badgesEl.innerHTML, /⭐ PEAK STAGE • 7\.60m AOD/);

    // Step 3: Daylight End frame -> switches to .badge-seq-end
    modalInstance.jumpToSequenceIndex(3);
    assert.doesNotMatch(badgesEl.innerHTML, /badge-night-vision/);
    assert.match(badgesEl.innerHTML, /badge-seq-end/);
    assert.match(badgesEl.innerHTML, /🔵 TRANSITION END/);
  });

  await t.test('11. Events timeline resolves STATION_REGISTRY/ASSET_DEFINITIONS metadata, threshold deltas, non-topology guards, and XSS/prototype safety', () => {
    const meta = resolveEventAssetMeta({ asset_type: 'gauge', asset_id: '52116' });
    assert.equal(meta.name, 'Chiselborough (Upper Parrett) (52116)');
    assert.equal(meta.alertLevelMaod, 22.5);
    assert.equal(meta.topologyHref, '/topology.html?station=52116');

    // Sensor-only ASSET_DEFINITIONS key resolves primary_station topology link
    const beerWallMeta = resolveEventAssetMeta({ asset_type: 'spillway', asset_id: 'beer_wall' });
    assert.equal(beerWallMeta.stationId, '52157');
    assert.equal(beerWallMeta.topologyHref, '/topology.html?station=52157');

    // Non-topology registered gauges (52152, 52155) must NOT emit broken topology links
    const sumpMeta = resolveEventAssetMeta({ asset_type: 'gauge', asset_id: '52155' });
    assert.equal(sumpMeta.stationId, '52155');
    assert.equal(sumpMeta.topologyHref, null);
    assert.equal(resolveEventAssetMeta({ asset_type: 'gauge', asset_id: '52152' }).topologyHref, null);

    // Prototype key guard
    const protoMeta = resolveEventAssetMeta({ asset_type: 'gauge', asset_id: 'constructor' });
    assert.equal(protoMeta.stationId, null);
    assert.equal(protoMeta.name, 'constructor');

    const prevDocument = global.document;
    global.document = {
      createElement: () => ({
        className: '',
        id: '',
        attrs: {},
        innerHTML: '',
        setAttribute(k, v) { this.attrs[k] = String(v); }
      })
    };
    try {
      const section = renderEventsTimeline([
        {
          id: 89,
          asset_type: 'gauge',
          asset_id: '52116',
          from_state: 'NORMAL',
          to_state: 'ALERT',
          status: 'RESOLVED',
          start_time: '2026-12-01T14:15:00.000Z',
          end_time: '2026-12-01T23:30:00.000Z',
          duration_formatted: '9h 15m',
          peak_stage_mAOD: 22.6,
          camera_evidence: null
        },
        {
          id: 90,
          asset_type: 'gauge',
          asset_id: '52116',
          from_state: 'NORMAL',
          to_state: 'ALERT',
          status: 'RESOLVED',
          start_time: '2026-12-02T01:00:00.000Z',
          end_time: null,
          duration_formatted: '1h 0m',
          peak_stage_mAOD: 22.499, // -0.001 below 22.50 -> rounds cleanly without '-0.00m'
          camera_evidence: null
        },
        {
          id: 91,
          asset_type: 'gauge',
          asset_id: '52155',
          from_state: 'NORMAL',
          to_state: 'ALERT',
          status: 'ACTIVE',
          start_time: '2026-12-02T03:00:00.000Z',
          end_time: null,
          duration_formatted: '0h 30m',
          peak_stage_mAOD: Number.NaN,
          camera_evidence: null
        },
        {
          id: 92,
          asset_type: 'gauge',
          asset_id: '52116',
          from_state: 'constructor',
          to_state: '<img src=x onerror=alert(1)>',
          status: 'CLOSED',
          start_time: 'not-a-date',
          end_time: '2026-12-02T05:00:00.000Z',
          duration_formatted: '0h 15m',
          peak_stage_mAOD: 22.4,
          camera_evidence: null
        }
      ]);
      assert.match(section.innerHTML, /Chiselborough \(Upper Parrett\) \(52116\)/);
      assert.match(section.innerHTML, /22\.60m AOD/);
      assert.match(section.innerHTML, /\(\+0\.10m above alert\)/);
      assert.match(section.innerHTML, /<strong>Alert Level:<\/strong> <span class="event-meta-neutral">22\.50m AOD<\/span>/);
      assert.match(section.innerHTML, /\(-0\.10m below alert\)/);
      assert.match(section.innerHTML, /href="\/topology\.html\?station=52116"/);
      assert.match(section.innerHTML, /Stage Chart \(No Cam\)/);
      assert.doesNotMatch(section.innerHTML, /<span>•<\/span>/);
      assert.doesNotMatch(section.innerHTML, /-0\.00m/);
      assert.doesNotMatch(section.innerHTML, /NaNm/);
      assert.doesNotMatch(section.innerHTML, /Invalid Date/);
      assert.doesNotMatch(section.innerHTML, /\[native code\]/);
      assert.doesNotMatch(section.innerHTML, /<img src=x/);
      assert.match(section.innerHTML, /Sensor-Only Record/); // 52155 without dead topology link
      assert.match(section.innerHTML, /● ACTIVE/);
      assert.match(section.innerHTML, /✓ ARCHIVED/);
      // Plain-English transitions rendered in timeline while preserving canonical data-* attributes
      assert.match(section.innerHTML, /data-from-state="NORMAL"/);
      assert.match(section.innerHTML, /data-to-state="ALERT"/);
      assert.match(section.innerHTML, /Normal level/);
      assert.match(section.innerHTML, /Above typical range/);
    } finally {
      global.document = prevDocument;
    }
  });

  await t.test('12. state_labels.js maps all 19 canonical [RULE-ENT-01] enums + safe fallback (zero SCREAMING_SNAKE_CASE)', () => {
    const expected19 = {
      PASSABLE: 'Road passable',
      ENCROACHING: 'Water at road edge',
      IMPASSABLE: 'Road flooded',
      SECURE: 'Below spillway crest',
      NEAR_CREST: 'Near spillway crest',
      OVERTOPPING: 'Spilling over crest',
      STANDBY: 'Pumps on standby',
      DUTY_PUMPING: 'Duty pumps running',
      MOBILE_ORDERED: 'Mobile pumps ordered',
      MOBILE_ACTIVE: 'Mobile pumps running',
      CRITICAL: 'Critical basin level',
      DISCHARGING: 'Outfall open',
      TIDE_LOCKED: 'Held shut by high tide',
      CLOSED: 'Sluice closed',
      DIVERTING: 'Diverting to Sowy',
      THROTTLED: 'Diversion throttled',
      REVERSE_LOCK: 'Reverse-flow locked',
      NORMAL: 'Normal level',
      ALERT: 'Above typical range'
    };

    assert.equal(Object.keys(PLAIN_ENGLISH_STATE_LABELS).length, 19);
    for (const [enumKey, expectedCopy] of Object.entries(expected19)) {
      assert.equal(formatPlainEnglishState(enumKey), expectedCopy, `${enumKey} must map to "${expectedCopy}"`);
      assert.doesNotMatch(expectedCopy, /[A-Z]{2,}_[A-Z]{2,}/);
      assert.doesNotMatch(expectedCopy, /\bflood\s+alert\b/i, `${enumKey} label must not conflate station states with official EA Flood Alerts`);
    }

    // Fallback converts unknown SCREAMING_SNAKE_CASE to sentence case & guards prototype keys
    assert.equal(formatPlainEnglishState('CUSTOM_WATER_STATE'), 'Custom water state');
    assert.equal(formatPlainEnglishState('constructor'), 'Constructor');
    assert.equal(formatPlainEnglishState('__proto__'), 'Proto');
    assert.equal(formatPlainEnglishState(''), '');
    assert.equal(formatPlainEnglishState(null), '');

    const tr = formatPlainEnglishTransition('DISCHARGING', 'TIDE_LOCKED', 'tidal_gate');
    assert.equal(tr.fromLabel, 'Outfall open');
    assert.equal(tr.toLabel, 'Held shut by high tide');
    assert.equal(tr.text, 'Outfall open ➔ Held shut by high tide');
  });

  await t.test('13. classifyVisualEvidenceFreshness handles 24h/7d/30d windows, ACTIVE override, and night archive labels', () => {
    const nowMs = Date.parse('2026-12-15T12:00:00Z');
    const mkEv = (status, isoTime, extraCe = {}) => ({
      id: 400,
      asset_id: 'dunball_outfall',
      status,
      start_time: isoTime,
      end_time: status === 'ACTIVE' ? null : isoTime,
      camera_evidence: {
        image_url: '/api/events/400/frames/cam/a.jpg',
        fallback_mode: null,
        sequence_frames: [{ image_url: '/a.jpg' }, { image_url: '/b.jpg' }],
        ...extraCe
      }
    });

    // Missing camera_evidence -> tier: 'none'
    assert.equal(classifyVisualEvidenceFreshness(null, '24h', nowMs).tier, 'none');
    assert.equal(classifyVisualEvidenceFreshness({ id: 1, camera_evidence: null }, '24h', nowMs).tier, 'none');

    // ACTIVE event even 10 days old is ALWAYS prominent
    const oldActive = mkEv('ACTIVE', '2026-12-05T12:00:00Z');
    const activeRes = classifyVisualEvidenceFreshness(oldActive, '24h', nowMs);
    assert.equal(activeRes.tier, 'prominent');
    assert.equal(activeRes.isProminent, true);
    assert.equal(activeRes.isArchive, false);
    assert.equal(activeRes.buttonLabel, 'Visual Evidence (2)');

    // Closed event 36h old under 24h -> prominent (48h grace window)
    const recentClosed = mkEv('CLOSED', '2026-12-14T00:00:00Z');
    const graceRes = classifyVisualEvidenceFreshness(recentClosed, '24h', nowMs);
    assert.equal(graceRes.tier, 'prominent');
    assert.equal(graceRes.buttonLabel, 'Visual Evidence (2)');

    // Closed event 10 days old under 24h or 7d -> archive with DD Mon UTC label
    const tenDayClosed = mkEv('CLOSED', '2026-12-05T08:00:00Z');
    for (const range of ['24h', '7d']) {
      const res = classifyVisualEvidenceFreshness(tenDayClosed, range, nowMs);
      assert.equal(res.tier, 'archive', `10d closed event under ${range} must be archive`);
      assert.equal(res.isArchive, true);
      assert.equal(res.dateShort, '05 Dec');
      assert.equal(res.buttonLabel, 'Archive photos (05 Dec)');
    }

    // Same 10-day-old event under 30d -> prominent
    const thirtyRes = classifyVisualEvidenceFreshness(tenDayClosed, '30d', nowMs);
    assert.equal(thirtyRes.tier, 'prominent');
    assert.equal(thirtyRes.buttonLabel, 'Visual Evidence (2)');

    // Night-only archive event -> Archive telemetry (DD Mon)
    const tenDayNight = mkEv('CLOSED', '2026-12-05T02:00:00Z', {
      fallback_mode: 'NIGHT_TELEMETRY',
      sequence_frames: []
    });
    const nightArchiveRes = classifyVisualEvidenceFreshness(tenDayNight, '24h', nowMs);
    assert.equal(nightArchiveRes.tier, 'archive');
    assert.equal(nightArchiveRes.buttonLabel, 'Archive telemetry (05 Dec)');
  });

  await t.test('14. CameraModalController renders plain-English transitions and .evidence-frame-meta-bar outside <img>', () => {
    const ev = {
      id: 405,
      asset_type: 'tidal_gate',
      asset_id: 'dunball_outfall',
      from_state: 'DISCHARGING',
      to_state: 'TIDE_LOCKED',
      status: 'CLOSED',
      peak_stage_mAOD: 6.10,
      start_time: '2026-12-05T10:00:00Z',
      end_time: '2026-12-05T14:00:00Z',
      camera_evidence: {
        camera_id: 'dunball_outfall',
        fallback_mode: null,
        keyframes: {
          start: { timestamp: '2026-12-05T10:00:00Z', image_url: U(405, 's'), is_daylight: true, is_night_vision: false },
          end: { timestamp: '2026-12-05T14:00:00Z', image_url: U(405, 'e'), is_daylight: true, is_night_vision: false }
        },
        sequence_frames: [
          { timestamp: '2026-12-05T10:00:00Z', image_url: U(405, 's'), is_daylight: true, is_night_vision: false },
          { timestamp: '2026-12-05T14:00:00Z', image_url: U(405, 'e'), is_daylight: true, is_night_vision: false }
        ]
      }
    };

    const modalInstance = Object.assign(Object.create(CameraModalController.prototype), {
      activeEvent: ev,
      selectedPhase: 'start',
      evidenceViewMode: 'sequence',
      sequenceIndex: 0,
      isPlaying: false,
      playbackSpeed: 1,
      compareSwapped: false,
      useDawnFallbackInCompare: false,
      fieldGuides: {},
      defaultSiteKey: 'dunball',
      activeSiteKey: 'dunball'
    });

    const containerEl = { innerHTML: '', querySelectorAll: () => [], querySelector: () => null };
    modalInstance.backdrop = { querySelector: (sel) => (sel === '#visual-evidence-container' ? containerEl : null) };
    modalInstance.renderVisualEvidencePanel();

    // Plain-English transition in summary strip; canonical enums preserved in data-*
    assert.match(containerEl.innerHTML, /Outfall open/);
    assert.match(containerEl.innerHTML, /Held shut by high tide/);
    assert.match(containerEl.innerHTML, /data-from-state="DISCHARGING"/);
    assert.match(containerEl.innerHTML, /data-to-state="TIDE_LOCKED"/);
    assert.doesNotMatch(containerEl.innerHTML, />DISCHARGING</);
    assert.doesNotMatch(containerEl.innerHTML, />TIDE_LOCKED</);

    // Unobstructed photo frame: .evidence-frame-meta-bar rendered outside .evidence-viewport-stage
    assert.doesNotMatch(containerEl.innerHTML, /evidence-frame-overlay-top/);
    assert.match(containerEl.innerHTML, /<div class="evidence-viewport-stage">\s*<img[\s\S]*?<\/div>\s*<div class="evidence-frame-meta-bar">/);
    assert.match(containerEl.innerHTML, /id="evidence-live-counter"/);
    assert.match(containerEl.innerHTML, /id="evidence-live-badges"/);

    // Single keyframe mode also places .evidence-frame-meta-bar outside .evidence-viewport-stage
    const kf = ctl._normalizeKeyframes(ev);
    const singleHtml = modalInstance._renderSingleKeyframeHtml(ev, kf);
    assert.doesNotMatch(singleHtml, /evidence-frame-overlay-top/);
    assert.match(singleHtml, /<div class="evidence-viewport-stage">\s*<img[\s\S]*?<\/div>\s*<div class="evidence-frame-meta-bar">/);

    // Night & Unavailable fallback cards use plain-English transition copy
    const nightHtml = modalInstance._renderNightTelemetryCard(ev, kf.start);
    assert.match(nightHtml, /Outfall open ➔ Held shut by high tide/);
    const unavailHtml = modalInstance._renderFrameUnavailableCard(ev, kf.start);
    assert.match(unavailHtml, /Outfall open ➔ Held shut by high tide/);
  });

  await t.test('15. Overview cards omit duplicate statusBadge/camLink from renderHeroSpillwayBanner callers', () => {
    const appSrc = read('src/js/app.js');
    const cardsSrc = read('src/js/modules/dashboard_cards.js');
    const heroCalls = [...cardsSrc.matchAll(/renderHeroSpillwayBanner\(\{[\s\S]*?\}\);/g)].map(m => m[0]);
    assert.equal(heroCalls.length, 6, 'Expected 6 Overview card renderHeroSpillwayBanner calls');
    for (const callSrc of heroCalls) {
      assert.doesNotMatch(callSrc, /\bstatusBadge\s*:/, 'Overview hero banner must not duplicate card-header .status-badge');
      assert.doesNotMatch(callSrc, /\bcamLink\s*:/, 'Overview hero banner must not duplicate .card-cam-bar LIVE CAM link');
    }
    assert.ok(appSrc.includes('classifyVisualEvidenceFreshness('), 'createMoorCard must classify visual evidence freshness');
    assert.ok(appSrc.includes('visual-evidence-archive'), 'createMoorCard must apply .visual-evidence-archive modifier');
  });
});
