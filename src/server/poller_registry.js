/**
 * Background Poller Registry & Graceful Shutdown Drainer (Issue #118)
 *
 * Provides uniform cadence scheduling, single-flight concurrency locking,
 * fault isolation, optional `external_context_sync` SQLite health tracking,
 * and coordinated `gracefulShutdown` draining across all background pollers
 * (EA telemetry, EA warnings, Met Office 1 km radar, COSMOS/boreholes, and
 * upcoming v2.12.0 Met Office NSWWS / DataHub 48h forecast pollers).
 */

/**
 * Records a poller's attempt/success/error state into `external_context_sync`.
 * Best-effort: never throws if the table does not exist or the DB is closing.
 *
 * @param {object|null} dbInstance
 * @param {string} sourceKey
 * @param {'ok'|'error'|'degraded'|'skipped'} status
 * @param {string|null} [errorMessage=null]
 * @param {string} [nowIso=new Date().toISOString()]
 * @returns {boolean}
 */
export function recordExternalContextSync(
  dbInstance,
  sourceKey,
  status,
  errorMessage = null,
  nowIso = new Date().toISOString()
) {
  if (!dbInstance || !dbInstance.open || typeof dbInstance.prepare !== 'function' || !sourceKey) {
    return false;
  }
  try {
    dbInstance.prepare(`
      INSERT INTO external_context_sync (source_key, last_attempt_at, last_success_at, last_status, last_error)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(source_key) DO UPDATE SET
        last_attempt_at = excluded.last_attempt_at,
        last_success_at = CASE WHEN excluded.last_status = 'ok' THEN excluded.last_success_at ELSE external_context_sync.last_success_at END,
        last_status = excluded.last_status,
        last_error = excluded.last_error
    `).run(
      sourceKey,
      nowIso,
      status === 'ok' ? nowIso : null,
      status,
      errorMessage ? String(errorMessage).slice(0, 500) : null
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates a lightweight poller registry with single-flight locking, fault isolation,
 * `external_context_sync` tracking, and coordinated shutdown draining.
 *
 * @param {object} [options]
 * @param {object|null} [options.db=null] - SQLite database handle for optional health tracking
 * @param {{ log?: Function, warn?: Function, error?: Function }} [options.logger=console]
 */
export function createPollerRegistry({ db = null, logger = console } = {}) {
  const pollers = new Map();
  let stopped = false;

  /**
   * Registers a background poller.
   *
   * @param {object} spec
   * @param {string} spec.id - Unique poller identifier
   * @param {number} spec.intervalMs - Polling interval in milliseconds (> 0)
   * @param {() => Promise<any>|any} spec.run - Async work function
   * @param {boolean} [spec.runOnStart=false] - Run immediately when `startAll()` is called
   * @param {boolean} [spec.deferInitial=false] - Defer initial run via `setImmediate` when `runOnStart` is true
   * @param {boolean} [spec.trackExternalSync=false] - Persist attempt/success/error into `external_context_sync`
   * @param {string} [spec.externalSyncKey] - Override `source_key` in `external_context_sync` (defaults to `id`)
   * @param {string} [spec.logPrefix] - Optional prefix for warning logs
   */
  function register(spec) {
    if (!spec || typeof spec !== 'object') {
      throw new TypeError('Poller spec must be an object');
    }
    const {
      id,
      intervalMs,
      run,
      runOnStart = false,
      deferInitial = false,
      trackExternalSync = false,
      externalSyncKey = id,
      logPrefix = `[Poller:${id}]`
    } = spec;

    if (typeof id !== 'string' || id.trim().length === 0) {
      throw new TypeError('Poller spec requires a non-empty string id');
    }
    if (pollers.has(id)) {
      throw new Error(`Poller '${id}' is already registered`);
    }
    if (typeof intervalMs !== 'number' || !Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new RangeError(`Poller '${id}' requires a finite positive intervalMs`);
    }
    if (typeof run !== 'function') {
      throw new TypeError(`Poller '${id}' requires a run() function`);
    }

    const entry = {
      id,
      intervalMs,
      run,
      runOnStart: Boolean(runOnStart),
      deferInitial: Boolean(deferInitial),
      trackExternalSync: Boolean(trackExternalSync),
      externalSyncKey: externalSyncKey || id,
      logPrefix,
      timer: null,
      initialImmediate: null,
      inFlightPromise: null,
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastStatus: 'idle',
      lastError: null,
      runCount: 0,
      errorCount: 0
    };

    pollers.set(id, entry);
    return entry;
  }

  /**
   * Executes a single poller with single-flight locking and fault isolation.
   * If the poller is already running, returns `{ skipped: true }` without overlapping.
   *
   * @param {string} id
   * @returns {Promise<{ skipped?: boolean, ok?: boolean, result?: any, error?: Error }>}
   */
  async function trigger(id) {
    const entry = pollers.get(id);
    if (!entry) {
      throw new Error(`Unknown poller '${id}'`);
    }
    if (entry.inFlightPromise) {
      return { skipped: true };
    }

    const attemptIso = new Date().toISOString();
    entry.lastAttemptAt = attemptIso;
    entry.runCount += 1;

    const promise = (async () => {
      try {
        // Yield one microtask so `entry.inFlightPromise = promise` always runs
        // before synchronous throws inside `entry.run()` can trigger `finally`.
        await Promise.resolve();
        const result = await entry.run();
        if (result && typeof result === 'object' && result.ok === false) {
          const errMsg = result.error
            ? (result.error.message || String(result.error))
            : 'Poller returned { ok: false }';
          entry.lastStatus = 'error';
          entry.lastError = errMsg;
          entry.errorCount += 1;
          if (entry.trackExternalSync) {
            recordExternalContextSync(db, entry.externalSyncKey, 'error', errMsg, new Date().toISOString());
          }
          if (logger && typeof logger.warn === 'function') {
            logger.warn(`${entry.logPrefix} Warning:`, errMsg);
          }
          return { ok: false, result };
        }
        const successIso = new Date().toISOString();
        entry.lastSuccessAt = successIso;
        entry.lastStatus = 'ok';
        entry.lastError = null;
        if (entry.trackExternalSync) {
          recordExternalContextSync(db, entry.externalSyncKey, 'ok', null, successIso);
        }
        return { ok: true, result };
      } catch (err) {
        const errMsg = err && err.message ? err.message : String(err);
        entry.lastStatus = 'error';
        entry.lastError = errMsg;
        entry.errorCount += 1;
        if (entry.trackExternalSync) {
          recordExternalContextSync(db, entry.externalSyncKey, 'error', errMsg, new Date().toISOString());
        }
        if (logger && typeof logger.warn === 'function') {
          logger.warn(`${entry.logPrefix} Warning:`, errMsg);
        }
        return { ok: false, error: err };
      } finally {
        entry.inFlightPromise = null;
      }
    })();

    entry.inFlightPromise = promise;
    return promise;
  }

  /**
   * Starts all registered poller timers (unref'd so they do not block clean exit)
   * and triggers initial runs for pollers with `runOnStart: true`.
   */
  function startAll() {
    stopped = false;
    for (const entry of pollers.values()) {
      if (entry.timer) {
        clearInterval(entry.timer);
        entry.timer = null;
      }

      if (entry.initialImmediate) {
        clearImmediate(entry.initialImmediate);
        entry.initialImmediate = null;
      }

      if (entry.runOnStart) {
        if (entry.deferInitial) {
          entry.initialImmediate = setImmediate(() => {
            entry.initialImmediate = null;
            if (!stopped) {
              trigger(entry.id);
            }
          });
        } else {
          trigger(entry.id);
        }
      }

      const timer = setInterval(() => {
        if (!stopped) {
          trigger(entry.id);
        }
      }, entry.intervalMs);
      if (timer && typeof timer.unref === 'function') {
        timer.unref();
      }
      entry.timer = timer;
    }
  }

  /**
   * Stops all interval timers immediately so no new ticks fire.
   */
  function stopAll() {
    stopped = true;
    for (const entry of pollers.values()) {
      if (entry.initialImmediate) {
        clearImmediate(entry.initialImmediate);
        entry.initialImmediate = null;
      }
      if (entry.timer) {
        clearInterval(entry.timer);
        entry.timer = null;
      }
    }
  }

  function isActive(id) {
    const entry = pollers.get(id);
    return Boolean(entry && entry.inFlightPromise);
  }

  function getActiveIds() {
    const active = [];
    for (const entry of pollers.values()) {
      if (entry.inFlightPromise) {
        active.push(entry.id);
      }
    }
    return active;
  }

  function isAnyActive() {
    return getActiveIds().length > 0;
  }

  /**
   * Stops timers and drains all in-flight poller tasks plus any optional external
   * active-state predicates (e.g. direct `syncAllTelemetry()` calls) up to `timeoutMs`.
   *
   * @param {number} [timeoutMs=2500]
   * @param {Array<{ id: string, isActive: () => boolean }>} [extraActiveChecks=[]]
   * @returns {Promise<{ drained: boolean, remaining: string[] }>}
   */
  async function drain(timeoutMs = 2500, extraActiveChecks = []) {
    stopAll();
    const deadlineMs = Date.now() + Math.max(0, timeoutMs);

    const getRemaining = () => {
      const remaining = getActiveIds();
      for (const check of extraActiveChecks) {
        if (check && typeof check.isActive === 'function' && check.isActive()) {
          if (!remaining.includes(check.id)) {
            remaining.push(check.id);
          }
        }
      }
      return remaining;
    };

    const inFlightPromises = Array.from(pollers.values())
      .map(e => e.inFlightPromise)
      .filter(Boolean);

    if (inFlightPromises.length > 0 && timeoutMs > 0) {
      let timerId = null;
      await Promise.race([
        Promise.allSettled(inFlightPromises),
        new Promise((resolve) => {
          timerId = setTimeout(resolve, Math.max(0, deadlineMs - Date.now()));
        })
      ]);
      if (timerId) clearTimeout(timerId);
    }

    while (getRemaining().length > 0 && Date.now() < deadlineMs) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(50, Math.max(1, deadlineMs - Date.now()))));
    }

    const remaining = getRemaining();
    return {
      drained: remaining.length === 0,
      remaining
    };
  }

  function getHealthSnapshot() {
    const snapshot = {};
    for (const entry of pollers.values()) {
      snapshot[entry.id] = {
        id: entry.id,
        interval_ms: entry.intervalMs,
        active: Boolean(entry.inFlightPromise),
        last_attempt_at: entry.lastAttemptAt,
        last_success_at: entry.lastSuccessAt,
        last_status: entry.lastStatus,
        last_error: entry.lastError,
        run_count: entry.runCount,
        error_count: entry.errorCount
      };
    }
    return snapshot;
  }

  return {
    register,
    trigger,
    startAll,
    stopAll,
    drain,
    isActive,
    isAnyActive,
    getActiveIds,
    getHealthSnapshot
  };
}
