/**
 * Hermetic Tests for 7-Day Buffered Camera Time-Machine (Issue #127)
 *
 * Covers:
 * - Contract schemas (`api_camera_nearest_schema.js`) & [RULE-CALC-01] forbidden keys.
 * - HTTP API endpoints (`/api/cameras/:cameraId/nearest`, `/index`, `/frame`):
 *   - Path traversal (`../`, `%2F`), symlink rejection, invalid cameraId (`400`), invalid ISO (`400`),
 *     tolerance bounds (default 30m, capped <= 60m, invalid <0 or NaN -> 400),
 *     out-of-buffer empty state (`200 status: 'unavailable'`), Cache-Control headers, zero path leaks.
 * - Modal Time-Machine tab (`camera_modal.js`):
 *   - Opens cleanly without `this.activeEvent` via `openCameraTimeMachine(...)` (`AMEND-C2`).
 *   - `AMEND-C1`: `"Photo taken: +2 min from gauge reading"` (omitted if 0 min, never `"Offset: +2m from gauge"`).
 *   - `AMEND-C2`: Canonical camera names (`Monk's Leaze Clyse`, `Allermoor Spillway`), dynamic FOV,
 *     and exclusion of `confidence === 'low'` cameras (`westonzoyland_ps`).
 *   - `AMEND-C3` & `AMEND-U1`: `.evidence-frame-meta-bar` below `<img>` (zero image overlays),
 *     neutral slate low-light pill (`#1e293b` / `#64748b` / `#f8fafc`).
 *   - Debounced scrubber (~200ms), `◀ -15m`, `+15m ▶`, `Jump to Latest`, `Jump to earliest saved photo`,
 *     >= 44x44px hit targets, `Source: thecfh.org ↗ (host copyright applies)`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serializeFrameFilename } from '../src/js/api/camera_buffer.js';

// Hermetic isolated DB and camera buffer ([RULE-TEST-02]) before importing server.js
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'camera-time-machine-'));
process.env.DB_PATH = path.join(tmpDir, 'telemetry.db');
process.env.CAMERA_BUFFER_DIR = path.join(tmpDir, 'camera_buffer');

const { server } = await import('../server.js');
const {
  validateApiCameraNearestPayload,
  validateApiCameraIndexPayload
} = await import('../src/js/contracts/index.js');
const {
  CameraModalController,
  openCameraTimeMachine,
  formatPhotoGaugeTimeDelta,
  resolveTimeMachineCameraIds,
  isValidTimeMachineImageUrl
} = await import('../src/js/modules/camera_modal.js');

const JPEG_BYTES = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0xFF, 0xD9]);

function seedFrameAtIso(cameraId, isoStr, suffixBytes = 'FRAME') {
  const dir = path.join(process.env.CAMERA_BUFFER_DIR, cameraId);
  fs.mkdirSync(dir, { recursive: true });
  const filename = serializeFrameFilename(isoStr);
  const buf = Buffer.concat([JPEG_BYTES.subarray(0, JPEG_BYTES.length - 2), Buffer.from(suffixBytes, 'utf8'), Buffer.from([0xFF, 0xD9])]);
  fs.writeFileSync(path.join(dir, filename), buf);
  return { filename, buf };
}

async function httpGet(port, urlPath) {
  return new Promise((resolve, reject) => {
    http.get(`http://localhost:${port}${urlPath}`, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks)
      }));
    }).on('error', reject);
  });
}

function createFakeDomEnvironment() {
  const elementsById = new Map();
  const docListeners = new Map();

  function makeElement(tagName, id = null) {
    const classes = new Set();
    const attrs = new Map();
    const listeners = new Map();
    let innerHtml = '';
    const el = {
      tagName: tagName.toUpperCase(),
      id: id || '',
      style: {},
      value: '0',
      textContent: '',
      href: '',
      src: '',
      alt: '',
      parentNode: null,
      children: [],
      classList: {
        add: (...cls) => cls.forEach(c => classes.add(c)),
        remove: (...cls) => cls.forEach(c => classes.delete(c)),
        toggle: (c, force) => {
          if (force === undefined) {
            if (classes.has(c)) classes.delete(c);
            else classes.add(c);
          } else if (force) {
            classes.add(c);
          } else {
            classes.delete(c);
          }
        },
        contains: (c) => classes.has(c)
      },
      setAttribute: (k, v) => {
        attrs.set(k, String(v));
        if (k === 'id') {
          el.id = String(v);
          elementsById.set(el.id, el);
        }
      },
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      addEventListener: (type, fn) => {
        const arr = listeners.get(type) || [];
        arr.push(fn);
        listeners.set(type, arr);
      },
      dispatchEvent: (event) => {
        const arr = listeners.get(event.type) || [];
        for (const fn of arr) fn(event);
      },
      focus: () => {},
      closest: () => null,
      appendChild: (child) => {
        child.parentNode = el;
        el.children.push(child);
        if (child.id) elementsById.set(child.id, child);
      },
      removeChild: (child) => {
        el.children = el.children.filter(c => c !== child);
        if (child.id) elementsById.delete(child.id);
      },
      querySelector: (selector) => findFirst(el, selector),
      querySelectorAll: (selector) => findAll(el, selector),
      get innerHTML() {
        return innerHtml;
      },
      set innerHTML(val) {
        innerHtml = String(val);
        registerIdsFromHtml(innerHtml, el);
      }
    };
    if (id) elementsById.set(id, el);
    return el;
  }

  function registerIdsFromHtml(html, hostEl) {
    const tagMatches = html.matchAll(/<([a-zA-Z0-9-]+)\b([^>]*)>/g);
    for (const m of tagMatches) {
      const tag = m[1];
      const attrStr = m[2];
      const idMatch = attrStr.match(/\bid="([^"]+)"/);
      if (!idMatch) continue;
      const id = idMatch[1];
      // Replace child element on innerHTML assignment just like real browser DOM (discards stale listeners)
      if (hostEl && hostEl.id === id) continue;
      const node = makeElement(tag, id);
      const roleMatch = attrStr.match(/\brole="([^"]+)"/);
      if (roleMatch) node.setAttribute('role', roleMatch[1]);
      const valMatch = attrStr.match(/\bvalue="([^"]*)"/);
      if (valMatch) node.value = valMatch[1];
      elementsById.set(id, node);
    }
  }

  function findFirst(root, selector) {
    if (selector.startsWith('#')) {
      return elementsById.get(selector.slice(1)) || null;
    }
    if (selector === '.camera-guide-dialog') {
      return makeElement('div');
    }
    return null;
  }

  function findAll(root, selector) {
    if (selector === '[data-modal-tab]') {
      return ['evidence', 'timemachine', 'guide'].map((tab) => {
        const btn = makeElement('button');
        btn.setAttribute('data-modal-tab', tab);
        return btn;
      });
    }
    if (selector === '[data-tm-camera-id]') {
      const html = root.innerHTML || '';
      const ids = [...html.matchAll(/data-tm-camera-id="([^"]+)"/g)].map(m => m[1]);
      return ids.map((camId) => {
        const btn = makeElement('button');
        btn.setAttribute('data-tm-camera-id', camId);
        return btn;
      });
    }
    return [];
  }

  const body = makeElement('body');
  const doc = {
    body,
    activeElement: null,
    createElement: (tag) => makeElement(tag),
    getElementById: (id) => elementsById.get(id) || null,
    addEventListener: (type, fn) => {
      const arr = docListeners.get(type) || [];
      arr.push(fn);
      docListeners.set(type, arr);
    },
    removeEventListener: (type, fn) => {
      const arr = docListeners.get(type) || [];
      docListeners.set(type, arr.filter(f => f !== fn));
    }
  };

  return { doc, elementsById };
}

test('Contract Schemas: api_camera_nearest_schema validates ok/unavailable/index and blocks forbidden keys', () => {
  const validOk = {
    status: 'ok',
    camera_id: 'allermoor_spillway',
    camera_name: 'Allermoor Spillway & River Parrett Intake',
    requested_at: '2026-11-15T12:00:00.000Z',
    captured_at: '2026-11-15T12:02:00.000Z',
    delta_minutes: 2,
    is_daylight: true,
    prev_timestamp: '2026-11-15T11:45:00.000Z',
    next_timestamp: null,
    buffer_bounds: {
      earliest: '2026-11-15T11:45:00.000Z',
      latest: '2026-11-15T12:02:00.000Z'
    },
    image_url: '/api/cameras/allermoor_spillway/frame?file=2026-11-15T12-02-00.000Z.jpg',
    fov_description: 'Wide view framing River Parrett and Allermoor Spillway.',
    fov_look_for: 'River Parrett floodwater overtopping the spillway crest.',
    attribution: 'thecfh.org'
  };
  assert.deepEqual(validateApiCameraNearestPayload(validOk), { valid: true, errors: [] });

  // Forbidden volumetric key ([RULE-CALC-01])
  assert.equal(validateApiCameraNearestPayload({ ...validOk, cumecs: 12.4 }).valid, false);
  // Leaked filesystem path ([RULE-SEC-02])
  assert.equal(validateApiCameraNearestPayload({ ...validOk, filePath: '/data/camera_buffer/x.jpg' }).valid, false);
  // Cross-camera URL mismatch
  assert.equal(
    validateApiCameraNearestPayload({
      ...validOk,
      image_url: '/api/cameras/monks_leaze_clyse/frame?file=2026-11-15T12-02-00.000Z.jpg'
    }).valid,
    false
  );

  const validUnavail = {
    status: 'unavailable',
    camera_id: 'allermoor_spillway',
    camera_name: 'Allermoor Spillway & River Parrett Intake',
    requested_at: '2026-11-10T12:00:00.000Z',
    reason: 'outside_buffer_window',
    buffer_bounds: {
      earliest: '2026-11-15T11:45:00.000Z',
      latest: '2026-11-15T12:02:00.000Z'
    },
    fov_description: 'Wide view framing River Parrett and Allermoor Spillway.',
    fov_look_for: 'River Parrett floodwater overtopping the spillway crest.',
    attribution: 'thecfh.org'
  };
  assert.deepEqual(validateApiCameraNearestPayload(validUnavail), { valid: true, errors: [] });

  const validIndex = {
    status: 'ok',
    camera_id: 'allermoor_spillway',
    count: 2,
    buffer_bounds: {
      earliest: '2026-11-15T11:45:00.000Z',
      latest: '2026-11-15T12:02:00.000Z'
    },
    timestamps: ['2026-11-15T11:45:00.000Z', '2026-11-15T12:02:00.000Z']
  };
  assert.deepEqual(validateApiCameraIndexPayload(validIndex), { valid: true, errors: [] });
  assert.equal(validateApiCameraIndexPayload({ ...validIndex, count: 99 }).valid, false);
});

test('HTTP API /api/cameras/:cameraId/(index|nearest|frame): enforces validation, security, headers, and neighbors', async () => {
  const tNight = '2026-06-15T02:00:00.000Z';
  const tNoon = '2026-06-15T12:02:00.000Z';
  const tAfternoon = '2026-06-15T12:55:00.000Z';
  seedFrameAtIso('allermoor_spillway', tNight, 'NIGHT');
  const noonSeed = seedFrameAtIso('allermoor_spillway', tNoon, 'NOON');
  seedFrameAtIso('allermoor_spillway', tAfternoon, 'AFTERNOON');

  // Symlinked file inside camera directory must be rejected by /frame and ignored by /index
  const outsideFile = path.join(tmpDir, 'outside_secret.jpg');
  fs.writeFileSync(outsideFile, JPEG_BYTES);
  const symlinkName = '2026-06-15T14-00-00.000Z.jpg';
  fs.symlinkSync(outsideFile, path.join(process.env.CAMERA_BUFFER_DIR, 'allermoor_spillway', symlinkName));

  const testServer = http.createServer((req, res) => server.emit('request', req, res));
  await new Promise((resolve) => testServer.listen(0, resolve));
  const port = testServer.address().port;

  try {
    // 1. /index returns sorted timestamps + Cache-Control: public, max-age=60
    const idxRes = await httpGet(port, '/api/cameras/allermoor_spillway/index');
    assert.equal(idxRes.status, 200);
    assert.equal(idxRes.headers['cache-control'], 'public, max-age=60');
    const idxJson = JSON.parse(idxRes.body.toString());
    assert.deepEqual(validateApiCameraIndexPayload(idxJson), { valid: true, errors: [] });
    assert.equal(idxJson.count, 3);
    assert.deepEqual(idxJson.timestamps, [tNight, tNoon, tAfternoon]);

    // 2. /nearest matches non-staff-gauge camera (allermoor_spillway) with signed delta_minutes & neighbors
    const nearRes = await httpGet(port, '/api/cameras/allermoor_spillway/nearest?at=2026-06-15T12:00:00.000Z');
    assert.equal(nearRes.status, 200);
    assert.equal(nearRes.headers['cache-control'], 'public, max-age=60');
    const nearJson = JSON.parse(nearRes.body.toString());
    assert.deepEqual(validateApiCameraNearestPayload(nearJson), { valid: true, errors: [] });
    assert.equal(nearJson.status, 'ok');
    assert.equal(nearJson.captured_at, tNoon);
    assert.equal(nearJson.delta_minutes, 2);
    assert.equal(nearJson.is_daylight, true);
    assert.equal(nearJson.prev_timestamp, tNight);
    assert.equal(nearJson.next_timestamp, tAfternoon);
    assert.equal(nearJson.attribution, 'thecfh.org');

    // 3. Default tolerance is 30 min; cap is 60 min
    const outsideDefault30 = await httpGet(port, '/api/cameras/allermoor_spillway/nearest?at=2026-06-15T02:35:00.000Z');
    assert.equal(outsideDefault30.status, 200);
    const out30Json = JSON.parse(outsideDefault30.body.toString());
    assert.equal(out30Json.status, 'unavailable');
    assert.equal(out30Json.reason, 'no_frame_within_tolerance');
    assert.deepEqual(validateApiCameraNearestPayload(out30Json), { valid: true, errors: [] });

    // 55 min away matches when tolerance_min=120 (capped at 60)
    const withinCap = await httpGet(port, '/api/cameras/allermoor_spillway/nearest?at=2026-06-15T02:55:00.000Z&tolerance_min=120');
    assert.equal(withinCap.status, 200);
    assert.equal(JSON.parse(withinCap.body.toString()).status, 'ok');

    // 65 min away STILL unavailable even when tolerance_min=120 (strict <=60 cap)
    const beyondCap = await httpGet(port, '/api/cameras/allermoor_spillway/nearest?at=2026-06-15T03:05:00.000Z&tolerance_min=120');
    assert.equal(beyondCap.status, 200);
    assert.equal(JSON.parse(beyondCap.body.toString()).status, 'unavailable');

    // Out-of-buffer empty state returns 200 status: 'unavailable' with buffer_bounds
    const emptyCam = await httpGet(port, '/api/cameras/monks_leaze_clyse/nearest?at=2026-06-15T12:00:00.000Z');
    assert.equal(emptyCam.status, 200);
    assert.equal(emptyCam.headers['cache-control'], 'public, max-age=60');
    const emptyJson = JSON.parse(emptyCam.body.toString());
    assert.equal(emptyJson.status, 'unavailable');
    assert.equal(emptyJson.reason, 'empty_buffer');
    assert.deepEqual(emptyJson.buffer_bounds, { earliest: null, latest: null });
    assert.deepEqual(validateApiCameraNearestPayload(emptyJson), { valid: true, errors: [] });

    // 4. /frame serves JPEG with immutable 7-day Cache-Control
    const frameRes = await httpGet(port, nearJson.image_url);
    assert.equal(frameRes.status, 200);
    assert.equal(frameRes.headers['content-type'], 'image/jpeg');
    assert.equal(frameRes.headers['cache-control'], 'public, max-age=604800, immutable');
    assert.deepEqual(frameRes.body, noonSeed.buf);

    // 5. Security & input validation checks (400s, zero filesystem path leaks)
    const badRequests = [
      '/api/cameras/unknown_cam/nearest?at=2026-06-15T12:00:00Z',
      '/api/cameras/unknown_cam/index',
      '/api/cameras/..%2F..%2Fetc/nearest?at=2026-06-15T12:00:00Z',
      '/api/cameras/allermoor_spillway/nearest?at=not-a-date',
      '/api/cameras/allermoor_spillway/nearest',
      '/api/cameras/allermoor_spillway/nearest?at=2026-06-15T12:00:00Z&tolerance_min=-5',
      '/api/cameras/allermoor_spillway/nearest?at=2026-06-15T12:00:00Z&tolerance_min=abc',
      '/api/cameras/allermoor_spillway/frame?file=../outside_secret.jpg',
      '/api/cameras/allermoor_spillway/frame?file=..%2F..%2Fetc%2Fpasswd',
      `/api/cameras/allermoor_spillway/frame?file=${symlinkName}`,
      '/api/cameras/allermoor_spillway/frame?file=not_canonical.jpg'
    ];

    for (const badPath of badRequests) {
      const r = await httpGet(port, badPath);
      assert.equal(r.status, 400, `Expected 400 for ${badPath}, got ${r.status}`);
      const bodyStr = r.body.toString();
      assert.doesNotMatch(bodyStr, /camera-time-machine-|camera_buffer|outside_secret/, `Path leak in response for ${badPath}`);
    }

    // Valid canonical filename not on disk -> 404
    const missingFrame = await httpGet(port, '/api/cameras/allermoor_spillway/frame?file=2026-06-15T20-00-00.000Z.jpg');
    assert.equal(missingFrame.status, 404);
  } finally {
    await new Promise((resolve) => testServer.close(resolve));
  }
});

test('Time-Machine Modal UI: AMEND-C1, AMEND-C2, AMEND-C3, AMEND-U1, debounced scrubber, and empty state', async () => {
  assert.equal(formatPhotoGaugeTimeDelta(2), 'Photo taken: +2 min from gauge reading');
  assert.equal(formatPhotoGaugeTimeDelta(-3), 'Photo taken: -3 min from gauge reading');
  assert.equal(formatPhotoGaugeTimeDelta(0), '');
  assert.equal(formatPhotoGaugeTimeDelta(null), '');

  assert.equal(isValidTimeMachineImageUrl('/api/cameras/monks_leaze_clyse/frame?file=2026-11-15T12-02-00.000Z.jpg'), true);
  assert.equal(isValidTimeMachineImageUrl('/api/cameras/monks_leaze_clyse/frame?file=../secret.jpg'), false);
  assert.equal(isValidTimeMachineImageUrl('https://evil.example/a.jpg'), false);

  // AMEND-C2: westonzoyland_ps (confidence === 'low') must be excluded
  const northmoorCams = resolveTimeMachineCameraIds('52159');
  assert.equal(northmoorCams.includes('westonzoyland_ps'), false);
  assert.equal(northmoorCams.includes('northmoor_ps'), true);
  assert.deepEqual(resolveTimeMachineCameraIds('52159', ['westonzoyland_ps']), []);

  const prevDocument = global.document;
  const { doc, elementsById } = createFakeDomEnvironment();
  global.document = doc;

  try {
    const fetchCalls = [];
    const mockFetch = async (url) => {
      fetchCalls.push(url);
      if (url.includes('/index')) {
        return {
          ok: true,
          json: async () => ({
            status: 'ok',
            camera_id: 'monks_leaze_clyse',
            count: 2,
            buffer_bounds: {
              earliest: '2026-11-15T10:00:00.000Z',
              latest: '2026-11-15T12:02:00.000Z'
            },
            timestamps: ['2026-11-15T10:00:00.000Z', '2026-11-15T12:02:00.000Z']
          })
        };
      }
      return {
        ok: true,
        json: async () => ({
          status: 'ok',
          camera_id: 'monks_leaze_clyse',
          camera_name: "Monk's Leaze Clyse Sluice Gate Lift Board & Water Level Board",
          requested_at: '2026-11-15T12:00:00.000Z',
          captured_at: '2026-11-15T12:02:00.000Z',
          delta_minutes: 2,
          is_daylight: false,
          prev_timestamp: '2026-11-15T10:00:00.000Z',
          next_timestamp: null,
          buffer_bounds: {
            earliest: '2026-11-15T10:00:00.000Z',
            latest: '2026-11-15T12:02:00.000Z'
          },
          image_url: '/api/cameras/monks_leaze_clyse/frame?file=2026-11-15T12-02-00.000Z.jpg',
          fov_description: 'Close-up of the Monk\'s Leaze Clyse concrete sluice headwall with two metric boards: the left board shows the sluice gate height, and the right board shows the water level.',
          fov_look_for: 'Left board: sluice gate height. Right board: water level.',
          attribution: 'thecfh.org'
        })
      };
    };

    const ctl = openCameraTimeMachine({
      stationId: '52233',
      stationLabel: "Monk's Leaze Clyse (52233)",
      cameraIds: ['monks_leaze_clyse', 'allermoor_spillway', 'westonzoyland_ps'],
      timestampIso: '2026-11-15T12:00:00.000Z',
      stageReadings: [
        { station_id: '52233', label: 'River Parrett (52233)', stage_mAOD: 6.42 },
        { station_id: '52234', label: 'Sowy Channel (52234)', stage_mAOD: 4.85 }
      ],
      fetchFn: mockFetch
    });

    // Wait for async fetches
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(ctl.activeEvent, null, 'Time-Machine must open cleanly without activeEvent');
    assert.equal(ctl.activeTab, 'timemachine');
    assert.ok(elementsById.get('tab-btn-timemachine'));
    assert.ok(elementsById.get('panel-camera-timemachine'));
    assert.equal(elementsById.get('panel-camera-timemachine').getAttribute('role'), 'tabpanel');

    const html = elementsById.get('camera-timemachine-container').innerHTML;

    // AMEND-C2: Canonical names, westonzoyland_ps excluded, dynamic FOV
    assert.match(html, /Monk&#39;s Leaze Clyse/);
    assert.match(html, /Allermoor Spillway/);
    assert.doesNotMatch(html, /\(cam1\)|\(cam2\)/);
    assert.doesNotMatch(html, /westonzoyland_ps|Westonzoyland/);
    assert.match(html, /Left board: sluice gate height/);

    // AMEND-C1: Photo time delta wording (never "Offset: +2m from gauge")
    assert.match(html, /Photo taken: \+2 min from gauge reading/);
    assert.doesNotMatch(html, /Offset:\s*\+?2m from gauge/i);

    // Stage readings & zero cumecs
    assert.match(html, /6\.42 mAOD/);
    assert.match(html, /4\.85 mAOD/);
    assert.doesNotMatch(html, /m³\/s|cumec|Ml\/d/i);

    // AMEND-C3: .evidence-frame-meta-bar below <img>, zero overlays inside .evidence-viewport-stage
    assert.match(html, /<div class="evidence-viewport-stage">\s*<img[\s\S]*?<\/div>\s*<div class="evidence-frame-meta-bar">/);

    // AMEND-U1: Neutral slate low-light pill (NOT #312e81 or badge-night-vision)
    assert.match(html, /timemachine-lowlight-pill/);
    assert.match(html, /background:\s*#1e293b;\s*border:\s*1px solid #64748b;\s*color:\s*#f8fafc;/);
    assert.doesNotMatch(html, /#312e81|badge-night-vision/);

    // Touch targets >= 44px, controls, attribution
    assert.match(html, /id="timemachine-prev-15m"[^>]*min-height:\s*44px/);
    assert.match(html, /id="timemachine-next-15m"[^>]*min-height:\s*44px/);
    assert.match(html, /id="timemachine-jump-latest"[^>]*min-height:\s*44px/);
    assert.match(html, /Source: thecfh\.org ↗ \(host copyright applies\)/);

    // Debounced scrubber test (~200ms)
    const slider = elementsById.get('timemachine-scrubber-slider');
    const callsBeforeScrub = fetchCalls.length;
    slider.value = '0';
    slider.dispatchEvent({ type: 'input', target: slider });
    slider.value = '0';
    slider.dispatchEvent({ type: 'input', target: slider });
    assert.equal(fetchCalls.length, callsBeforeScrub, 'Scrubber input must debounce instead of firing immediately');
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(fetchCalls.length, callsBeforeScrub + 1, 'Debounced scrubber should coalesce into a single nearest fetch');

    // Step -15m, +15m, and Jump to Latest controls
    const callsBeforeStep = fetchCalls.length;
    elementsById.get('timemachine-prev-15m').dispatchEvent({ type: 'click' });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetchCalls.length, callsBeforeStep + 1);
    assert.match(fetchCalls[fetchCalls.length - 1], /at=2026-11-15T09%3A45%3A00\.000Z/);

    elementsById.get('timemachine-next-15m').dispatchEvent({ type: 'click' });
    await new Promise((r) => setTimeout(r, 20));
    assert.match(fetchCalls[fetchCalls.length - 1], /at=2026-11-15T10%3A00%3A00\.000Z/);

    elementsById.get('timemachine-jump-latest').dispatchEvent({ type: 'click' });
    await new Promise((r) => setTimeout(r, 20));
    assert.match(fetchCalls[fetchCalls.length - 1], /at=2026-11-15T12%3A02%3A00\.000Z/);

    // Empty / out-of-buffer state + delta_minutes === 0 omission + Allermoor FOV isolation
    const ctlEmpty = new CameraModalController();
    ctlEmpty.openTimeMachine({
      stationId: '52233',
      cameraIds: ['allermoor_spillway'],
      timestampIso: '2026-11-01T12:00:00.000Z',
      stageReadings: [{ station_id: '52233', label: 'River Parrett (52233)', stage_mAOD: null }],
      initialNearestData: {
        status: 'unavailable',
        camera_id: 'allermoor_spillway',
        camera_name: 'Allermoor Spillway & River Parrett Intake',
        requested_at: '2026-11-01T12:00:00.000Z',
        reason: 'outside_buffer_window',
        buffer_bounds: {
          earliest: '2026-11-08T12:00:00.000Z',
          latest: '2026-11-15T12:00:00.000Z'
        },
        fov_description: 'Wide view framing the River Parrett on the left and the Allermoor Spillway on the right.',
        fov_look_for: 'River Parrett floodwater overtopping the bankfull spillway crest.',
        attribution: 'thecfh.org'
      }
    });
    const emptyHtml = elementsById.get('camera-timemachine-container').innerHTML;
    assert.match(emptyHtml, /No archived photo for this time — camera buffer keeps the last 7 days/);
    assert.match(emptyHtml, /id="timemachine-jump-earliest"/);
    assert.match(emptyHtml, /Jump to earliest saved photo/);
    assert.match(emptyHtml, /No reading recorded at this time/);
    assert.doesNotMatch(emptyHtml, /Left board.*gate height/);
    assert.doesNotMatch(emptyHtml, /Photo taken:/);

    ctl.destroy();
    ctlEmpty.destroy();
  } finally {
    global.document = prevDocument;
  }
});

test('Time-Machine Regression (v2.12.5 QA): gap-jumping step, out-of-window stage guard, and focus-before-aria-hidden close', async () => {
  const prevDocument = global.document;
  const elementsById = new Map();
  const focusEvents = [];
  const ariaHiddenAtFocus = [];

  function makeEl(tag, id = null) {
    const attrs = new Map();
    const listeners = new Map();
    const classes = new Set();
    let _innerHTML = '';
    const el = {
      tagName: tag.toUpperCase(),
      id: id || '',
      style: {},
      value: '',
      children: [],
      parentElement: null,
      textContent: '',
      classList: {
        add: (...c) => c.forEach((x) => classes.add(x)),
        remove: (...c) => c.forEach((x) => classes.delete(x)),
        toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
        contains: (c) => classes.has(c)
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      addEventListener: (ev, fn) => {
        const arr = listeners.get(ev) || [];
        arr.push(fn);
        listeners.set(ev, arr);
      },
      dispatchEvent: (ev) => {
        for (const fn of (listeners.get(ev.type) || [])) fn(ev);
      },
      focus: () => {
        focusEvents.push(el.id || tag);
        const backdrop = elementsById.get('camera-guide-modal');
        ariaHiddenAtFocus.push(backdrop ? backdrop.getAttribute('aria-hidden') : null);
      },
      blur: () => {},
      appendChild: (child) => {
        child.parentElement = el;
        el.children.push(child);
        if (child.id) elementsById.set(child.id, child);
        return child;
      },
      remove: () => {},
      contains: () => false,
      querySelector: (sel) => {
        if (sel.startsWith('#')) return elementsById.get(sel.slice(1)) || null;
        return null;
      },
      querySelectorAll: () => [],
      get innerHTML() { return _innerHTML; },
      set innerHTML(val) {
        _innerHTML = String(val);
        const idRe = /id="([^"]+)"/g;
        let m;
        while ((m = idRe.exec(_innerHTML)) !== null) {
          if (!elementsById.has(m[1])) elementsById.set(m[1], makeEl('div', m[1]));
        }
      }
    };
    if (id) elementsById.set(id, el);
    return el;
  }

  const body = makeEl('body');
  const triggerBtn = makeEl('button', 'tm-trigger-btn');
  global.document = {
    body,
    activeElement: null,
    createElement: (t) => makeEl(t),
    getElementById: (id) => elementsById.get(id) || null,
    querySelector: (sel) => (sel.startsWith('#') ? elementsById.get(sel.slice(1)) || null : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {}
  };

  try {
    const fetchCalls = [];
    const mockFetch = async (url) => {
      fetchCalls.push(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: 'ok',
          camera_id: 'monks_leaze_clyse',
          camera_name: "Monk's Leaze Clyse",
          requested_at: '2026-12-22T12:14:55.000Z',
          captured_at: '2026-12-22T12:14:55.000Z',
          delta_minutes: 0,
          is_daylight: true,
          prev_timestamp: '2026-12-22T11:55:42.000Z',
          next_timestamp: '2026-12-26T23:30:36.000Z',
          buffer_bounds: { earliest: '2026-12-19T23:22:56.000Z', latest: '2026-12-26T23:30:36.000Z' },
          image_url: '/api/cameras/monks_leaze_clyse/frame?file=2026-12-22T12-14-55.000Z.jpg',
          fov_description: 'Frames Monk\'s Leaze Clyse.',
          fov_look_for: 'Water level.',
          attribution: 'thecfh.org'
        })
      };
    };

    const ctl = new CameraModalController({ fetchFn: mockFetch });
    ctl.openTimeMachine({
      stationId: '52233',
      cameraIds: ['monks_leaze_clyse'],
      timestampIso: '2026-12-26T23:30:36.000Z',
      stageReadings: [
        { station_id: '52233', label: 'River Parrett (52233)', stage_mAOD: 6.74, timestamp: '2026-12-26T23:15:00.000Z' }
      ],
      initialIndexData: {
        status: 'ok',
        camera_id: 'monks_leaze_clyse',
        count: 3,
        buffer_bounds: { earliest: '2026-12-22T11:55:42.000Z', latest: '2026-12-26T23:30:36.000Z' },
        timestamps: [
          '2026-12-22T11:55:42.000Z',
          '2026-12-22T12:14:55.000Z',
          '2026-12-26T23:30:36.000Z'
        ]
      },
      initialNearestData: {
        status: 'ok',
        camera_id: 'monks_leaze_clyse',
        camera_name: "Monk's Leaze Clyse",
        requested_at: '2026-12-26T23:30:36.000Z',
        captured_at: '2026-12-26T23:30:36.000Z',
        delta_minutes: 0,
        is_daylight: false,
        prev_timestamp: '2026-12-22T12:14:55.000Z',
        next_timestamp: null,
        buffer_bounds: { earliest: '2026-12-22T11:55:42.000Z', latest: '2026-12-26T23:30:36.000Z' },
        image_url: '/api/cameras/monks_leaze_clyse/frame?file=2026-12-26T23-30-36.000Z.jpg',
        fov_description: 'Frames Monk\'s Leaze Clyse.',
        fov_look_for: 'Water level.',
        attribution: 'thecfh.org'
      }
    }, triggerBtn);

    // 1. Stepping -15m across a 4-day gap jumps straight to Dec 22 12:14:55Z instead of repeating Dec 26 23:30:36Z
    const sliderBefore = elementsById.get('timemachine-scrubber-slider');
    ctl.stepTimeMachineMinutes(-15);
    await new Promise((r) => setTimeout(r, 30));
    assert.match(fetchCalls[fetchCalls.length - 1], /at=2026-12-22T12%3A14%3A55\.000Z/);

    // 2. Slider DOM node preserved in place (no innerHTML teardown)
    assert.strictEqual(elementsById.get('timemachine-scrubber-slider'), sliderBefore);

    // 3. Stage reading > 3h away resolves to outOfLoadedWindow rather than showing Dec 26 value
    const resolved = ctl._resolveTimeMachineStageReadouts(ctl.timeMachineState.stageReadings, '2026-12-22T12:14:55.000Z');
    assert.equal(resolved[0].stage_mAOD, null);
    assert.equal(resolved[0].outOfLoadedWindow, true);

    // 4. Closing modal restores focus to trigger BEFORE aria-hidden="true" is applied
    focusEvents.length = 0;
    ariaHiddenAtFocus.length = 0;
    ctl.close();
    assert.equal(focusEvents[0], 'tm-trigger-btn');
    assert.equal(ariaHiddenAtFocus[0], 'false', 'aria-hidden must still be false while returning focus to trigger');
    assert.equal(elementsById.get('camera-guide-modal').getAttribute('aria-hidden'), 'true');

    ctl.destroy();
  } finally {
    global.document = prevDocument;
  }
});

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
