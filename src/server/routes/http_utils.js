/**
 * HTTP Security Headers, Rate Limiter & Response Utilities (Issue #118)
 */

/**
 * Applies standard security and CORS headers to every HTTP response.
 *
 * @param {import('node:http').ServerResponse} res
 */
export function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; connect-src 'self' https://environment.data.gov.uk; img-src 'self' data: https://environment.data.gov.uk; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline';"
  );
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-goog-api-key');
}

/**
 * Creates a bounded in-memory sliding-window rate limiter (SEC-04) with
 * periodic stale-entry pruning to prevent unbounded memory growth.
 *
 * @param {object} [options]
 * @param {number} [options.windowMs=60000]
 * @param {number} [options.maxReqs=60]
 * @param {number} [options.maxEntries=10000]
 * @param {number} [options.purgeIntervalMs=300000]
 */
export function createRateLimiter({
  windowMs = 60 * 1000,
  maxReqs = 60,
  maxEntries = 10000,
  purgeIntervalMs = 5 * 60 * 1000
} = {}) {
  const requestCounts = new Map();

  const purgeTimer = setInterval(() => {
    const now = Date.now();
    for (const [ip, record] of requestCounts.entries()) {
      if (now - record.startTime > windowMs) {
        requestCounts.delete(ip);
      }
    }
  }, purgeIntervalMs);
  if (purgeTimer && typeof purgeTimer.unref === 'function') {
    purgeTimer.unref();
  }

  function checkRateLimit(req, res) {
    const ip = req.socket?.remoteAddress || '127.0.0.1';
    const now = Date.now();

    let record = requestCounts.get(ip);
    if (!record || now - record.startTime > windowMs) {
      if (requestCounts.size > maxEntries) {
        requestCounts.clear(); // Emergency safeguard against unbounded memory ballooning
      }
      record = { startTime: now, count: 1 };
      requestCounts.set(ip, record);
    } else {
      record.count++;
    }

    if (record.count > maxReqs) {
      res.writeHead(429, {
        'Content-Type': 'application/json',
        'Retry-After': '60'
      });
      res.end(JSON.stringify({ status: 'error', message: 'Rate limit exceeded. Maximum 60 requests per minute.' }));
      return false;
    }
    return true;
  }

  function stop() {
    clearInterval(purgeTimer);
    requestCounts.clear();
  }

  return { checkRateLimit, stop };
}

/**
 * Writes a JSON response with explicit status code and optional headers.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {number} statusCode
 * @param {any} payload
 * @param {Record<string, string>} [extraHeaders={}]
 */
export function sendJson(res, statusCode, payload, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    ...extraHeaders
  });
  res.end(JSON.stringify(payload));
}

/**
 * Checks contract validation errors for prohibited domain keys ([RULE-CALC-01]).
 * Returns `true` if a 500 error response was written and the caller should abort.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {string} routeLabel
 * @param {{ valid: boolean, errors: string[] }} validation
 * @param {{ includeNoStore?: boolean }} [options]
 * @returns {boolean}
 */
export function handleContractValidation(res, routeLabel, validation, { includeNoStore = false } = {}) {
  if (!validation || validation.valid) return false;
  console.error(`[Contract Violation] ${routeLabel}:`, validation.errors);
  if (validation.errors.some(e => e.includes('strictly prohibited') || e.includes('[RULE-CALC-01]'))) {
    const headers = includeNoStore
      ? { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
      : { 'Content-Type': 'application/json' };
    res.writeHead(500, headers);
    res.end(JSON.stringify({ status: 'error', message: 'Domain contract violation: prohibited keys' }));
    return true;
  }
  return false;
}
