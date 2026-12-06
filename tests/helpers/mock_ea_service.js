/**
 * Adverse Environment Agency (EA) Flood Monitoring API mock (Issue #28, WP 2.1).
 *
 * Starts a real loopback HTTP server so ingest code is exercised against genuine sockets
 * (status codes, hangups, stalled bodies, truncated JSON) rather than hand-rolled Response stubs.
 * `mock.fetch` is a drop-in `fetch` that rewrites https://environment.data.gov.uk/... to the
 * loopback server, so no test ever makes an outbound EA request ([RULE-TEST-02]).
 *
 * Only raw public-sensor shapes are emulated (dateTime + stage value). No derived or
 * unmeasured quantities are served ([RULE-PROV-01], [RULE-CALC-01]).
 */

import http from 'node:http';

export const EA_ORIGIN = 'https://environment.data.gov.uk';

/** Every failure mode the harness can simulate. 'ok' is the healthy baseline. */
export const SCENARIOS = Object.freeze([
  'ok',
  'http_429',          // rate limited (Retry-After header)
  'http_502',          // bad gateway
  'http_503',          // service unavailable
  'timeout',           // accepts the request, never answers
  'socket_hangup',     // destroys the socket without a response
  'stalled_body',      // 200 + partial body, then stalls forever
  'truncated_json',    // 200 + JSON cut off mid-document
  'malformed_json',    // 200 + not JSON at all (HTML error page)
  'empty_items',       // 200 + {"items": []}
  'missing_items',     // 200 + valid JSON without an "items" array
  'missing_fields',    // items lacking dateTime and/or value
  'out_of_bounds',     // values > 100 m, < -8 m, NaN-ish, sentinel spikes
  'mixed_valid_invalid' // some good readings sit alongside corrupt ones
]);

/** Out-of-bounds / corrupt reading values the ingest contract must quarantine. */
export const CORRUPT_VALUES = Object.freeze([100.5, 244514, -99, -8.01, 'NaN', 'abc', '', null, '1.2|3.4']);

function isoMinutesAgo(nowMs, minutes) {
  return new Date(nowMs - minutes * 60_000).toISOString();
}

/** Plausible, in-range readings, newest first, 15-minute cadence. */
export function buildValidItems(measureId, count = 4, nowMs = Date.now()) {
  const isRain = measureId.includes('-rainfall-');
  const items = [];
  for (let i = 0; i < count; i++) {
    items.push({
      '@id': `${EA_ORIGIN}/flood-monitoring/data/readings/${measureId}/${i}`,
      dateTime: isoMinutesAgo(nowMs, i * 15),
      measure: `${EA_ORIGIN}/flood-monitoring/id/measures/${measureId}`,
      value: isRain ? 0 : Number((5 + i * 0.01).toFixed(2))
    });
  }
  return items;
}

function bodyFor(scenario, measureId, nowMs) {
  const good = buildValidItems(measureId, 4, nowMs);
  switch (scenario) {
    case 'ok':
      return JSON.stringify({ items: good });
    case 'empty_items':
      return JSON.stringify({ items: [] });
    case 'missing_items':
      return JSON.stringify({ '@context': 'http://environment.data.gov.uk/flood-monitoring/meta/context.jsonld', meta: {} });
    case 'missing_fields':
      return JSON.stringify({
        items: [
          { dateTime: good[0].dateTime },
          { value: 5.1 },
          {},
          { dateTime: good[1].dateTime, value: undefined }
        ]
      });
    case 'out_of_bounds':
      return JSON.stringify({
        items: CORRUPT_VALUES.map((value, i) => ({ dateTime: isoMinutesAgo(nowMs, i * 15), value }))
      });
    case 'mixed_valid_invalid':
      return JSON.stringify({
        items: [
          good[0],
          { dateTime: good[1].dateTime, value: 244514 },
          { dateTime: 'not-a-date', value: 5.2 },
          good[2],
          { dateTime: good[3].dateTime, value: 'NaN' }
        ]
      });
    case 'truncated_json':
      return JSON.stringify({ items: good }).slice(0, 60);
    case 'malformed_json':
      return '<html><body><h1>Bad things happened</h1></body></html>';
    default:
      return JSON.stringify({ items: good });
  }
}

/**
 * @param {object} [options]
 * @param {string} [options.defaultScenario='ok']
 * @param {() => number} [options.now] clock used for reading timestamps
 * @returns {Promise<{
 *   baseUrl: string,
 *   fetch: typeof globalThis.fetch,
 *   requests: Array<{ url: string, path: string, measureId: string|null, scenario: string }>,
 *   setScenario: (scenario: string, match?: RegExp|string|null) => void,
 *   reset: () => void,
 *   requestsFor: (match: RegExp|string) => Array<object>,
 *   close: () => Promise<void>
 * }>}
 */
export async function startMockEaService(options = {}) {
  const nowFn = options.now || Date.now;
  const defaultScenario = options.defaultScenario || 'ok';
  /** @type {Array<{ match: RegExp|string|null, scenario: string }>} */
  let rules = [];
  const requests = [];
  const sockets = new Set();
  const pending = new Set(); // responses we are deliberately leaving hanging

  function resolveScenario(path) {
    for (let i = rules.length - 1; i >= 0; i--) {
      const { match, scenario } = rules[i];
      if (match === null) return scenario;
      if (typeof match === 'string' ? path.includes(match) : match.test(path)) return scenario;
    }
    return defaultScenario;
  }

  const server = http.createServer((req, res) => {
    const path = req.url || '';
    const measureMatch = path.match(/\/flood-monitoring\/id\/measures\/([^/]+)\/readings/);
    const measureId = measureMatch ? decodeURIComponent(measureMatch[1]) : null;
    const scenario = resolveScenario(path);
    requests.push({ url: path, path: path.split('?')[0], measureId, scenario });

    switch (scenario) {
      case 'http_429':
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '120' });
        return res.end(JSON.stringify({ message: 'Too Many Requests' }));
      case 'http_502':
        res.writeHead(502, { 'Content-Type': 'text/html' });
        return res.end('<html>502 Bad Gateway</html>');
      case 'http_503':
        res.writeHead(503, { 'Content-Type': 'text/html', 'Retry-After': '30' });
        return res.end('<html>503 Service Unavailable</html>');
      case 'timeout':
        pending.add(res);
        return; // never respond
      case 'socket_hangup':
        return req.socket.destroy();
      case 'stalled_body':
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"items": [');
        pending.add(res);
        return; // headers + partial body, then silence
      default:
        break;
    }

    // The floods endpoint (EA warnings poller) shares the failure modes but has its own happy payload.
    const isFloods = path.includes('/flood-monitoring/id/floods');
    const body = isFloods
      ? (scenario === 'ok' || scenario === 'empty_items' ? JSON.stringify({ items: [] }) : bodyFor(scenario, 'floods', nowFn()))
      : bodyFor(scenario, measureId || 'unknown', nowFn());
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(body);
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const realFetch = globalThis.fetch;

  return {
    baseUrl,
    requests,
    /** fetch() that redirects EA URLs to the loopback mock. Honors init.signal. */
    fetch: (url, init) => {
      const target = String(url);
      if (!target.startsWith(EA_ORIGIN)) {
        return Promise.reject(new Error(`mock_ea_service refuses non-EA URL: ${target}`));
      }
      return realFetch(baseUrl + target.slice(EA_ORIGIN.length), init);
    },
    /** Apply a scenario to every request, or only to request paths matching `match` (last rule wins). */
    setScenario(scenario, match = null) {
      if (!SCENARIOS.includes(scenario)) throw new Error(`Unknown mock EA scenario: ${scenario}`);
      rules.push({ match, scenario });
    },
    reset() {
      rules = [];
      requests.length = 0;
    },
    requestsFor(match) {
      return requests.filter(r => (typeof match === 'string' ? r.path.includes(match) : match.test(r.path)));
    },
    async close() {
      for (const res of pending) res.destroy();
      pending.clear();
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    }
  };
}
