/**
 * Shared Time-Range & Custom Date-Range Popover Controller (Issue #116)
 *
 * Unifies preset buttons (`24h`, `7d`, `30d`, `90d`) and the `Custom Dates`
 * popover (`#custom-range-popover`) across Main Dashboard (`app.js`) and
 * River Network Topology (`topology.js`) ([RULE-SSOT-01], Gate 3 AMEND-H4/U2/U3).
 *
 * Isomorphic-safe: DOM listeners attach only when elements exist.
 */

import {
  CLIENT_TIME_RANGE_PRESETS,
  MAX_CUSTOM_HISTORY_DAYS,
  bindTimeRangeButtons,
  formatCustomRangeChipLabel,
  parseStrictIsoTimestamp,
  readSavedCustomTimeRange,
  saveCustomTimeRange,
  saveTimeRange
} from '../time_window.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Formats an ISO timestamp or ms epoch as `D Mon YYYY` in UTC (e.g. `16 Nov 2025`).
 *
 * @param {string|number|null|undefined} ts
 * @returns {string}
 */
export function formatArchiveShortDate(ts) {
  if (ts === null || ts === undefined || ts === '') return '';
  const d = typeof ts === 'number' ? new Date(ts) : new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC'
  });
}

/**
 * Formats the dynamic archive bounds caption from `/api/history` `archive_bounds`.
 *
 * @param {{ earliest?: string|null, latest?: string|null }|null|undefined} archiveBounds
 * @returns {string}
 */
export function formatArchiveBoundsCaption(archiveBounds) {
  const earliestStr = formatArchiveShortDate(archiveBounds?.earliest);
  const latestStr = formatArchiveShortDate(archiveBounds?.latest);
  if (!earliestStr || !latestStr) {
    return 'Saved archive: awaiting readings';
  }
  return `Saved archive: ${earliestStr} – ${latestStr}`;
}

/**
 * Pure validator & pre-archive clamping evaluator for `#custom-range-popover` (Gate 3 AMEND-H4).
 * Clamps pre-archive `fromDate` to `archiveBounds.earliest` while keeping `Apply` enabled
 * whenever `clampedFrom <= to`; disables `Apply` only when `from >= to`, invalid, or `> 90d`.
 *
 * @param {object} params
 * @param {string} params.fromDate `YYYY-MM-DD`
 * @param {string} params.toDate `YYYY-MM-DD`
 * @param {{ earliest?: string|null, latest?: string|null }|null} [params.archiveBounds]
 * @returns {{
 *   valid: boolean,
 *   applyEnabled: boolean,
 *   warningMessage: string,
 *   wasClamped: boolean,
 *   clampedFromDate: string,
 *   fromIso: string|null,
 *   toIso: string|null
 * }}
 */
export function evaluateCustomRangeInputs({ fromDate = '', toDate = '', archiveBounds = null } = {}) {
  const rawFrom = typeof fromDate === 'string' ? fromDate.trim() : '';
  const rawTo = typeof toDate === 'string' ? toDate.trim() : '';

  if (!rawFrom || !rawTo) {
    return {
      valid: false,
      applyEnabled: false,
      warningMessage: '',
      wasClamped: false,
      clampedFromDate: rawFrom,
      fromIso: null,
      toIso: null
    };
  }

  const parsedFrom = parseStrictIsoTimestamp(rawFrom);
  const parsedTo = parseStrictIsoTimestamp(rawTo);
  if (!parsedFrom || !parsedFrom.dateOnly || !parsedTo || !parsedTo.dateOnly) {
    return {
      valid: false,
      applyEnabled: false,
      warningMessage: 'Enter valid start and end dates',
      wasClamped: false,
      clampedFromDate: rawFrom,
      fromIso: null,
      toIso: null
    };
  }

  if (rawFrom >= rawTo) {
    return {
      valid: false,
      applyEnabled: false,
      warningMessage: 'Start date must be before end date',
      wasClamped: false,
      clampedFromDate: rawFrom,
      fromIso: null,
      toIso: null
    };
  }

  const [ty, tm, td] = rawTo.split('-').map(Number);
  const toMs = Date.UTC(ty, tm - 1, td, 23, 59, 59, 999);
  const toIso = new Date(toMs).toISOString();

  let effectiveFromMs = parsedFrom.ms;
  let clampedFromDate = rawFrom;
  let wasClamped = false;
  let warningMessage = '';

  const earliestParsed = archiveBounds?.earliest ? parseStrictIsoTimestamp(archiveBounds.earliest) : null;
  if (earliestParsed && effectiveFromMs < earliestParsed.ms) {
    effectiveFromMs = earliestParsed.ms;
    clampedFromDate = new Date(earliestParsed.ms).toISOString().slice(0, 10);
    wasClamped = true;

    if (effectiveFromMs > toMs) {
      return {
        valid: false,
        applyEnabled: false,
        warningMessage: `Archive starts ${formatArchiveShortDate(earliestParsed.ms)} — no saved readings before end date`,
        wasClamped: true,
        clampedFromDate,
        fromIso: null,
        toIso
      };
    }
    warningMessage = `Archive starts ${formatArchiveShortDate(earliestParsed.ms)} — clamped to earliest saved reading`;
  }

  if ((toMs - effectiveFromMs) > MAX_CUSTOM_HISTORY_DAYS * DAY_MS) {
    return {
      valid: false,
      applyEnabled: false,
      warningMessage: `Custom range cannot exceed ${MAX_CUSTOM_HISTORY_DAYS} days`,
      wasClamped,
      clampedFromDate,
      fromIso: null,
      toIso
    };
  }

  return {
    valid: true,
    applyEnabled: true,
    warningMessage,
    wasClamped,
    clampedFromDate,
    fromIso: new Date(effectiveFromMs).toISOString(),
    toIso
  };
}

/**
 * Wires preset buttons (`24h`, `7d`, `30d`, `90d`) and `#custom-range-popover`.
 *
 * @param {object} params
 * @param {Document} [params.doc]
 * @param {string} [params.initialRange='24h']
 * @param {Storage|null} [params.storage]
 * @param {(state: { range: string, customRange: { fromIso: string, toIso: string, fromDate: string, toDate: string, label: string }|null }) => (void|Promise<void>)} [params.onChange]
 * @param {() => Promise<{ earliest?: string|null, latest?: string|null }|null>} [params.fetchArchiveBounds]
 */
export function initTimeRangeControls({
  doc = (typeof document !== 'undefined' ? document : null),
  initialRange = '24h',
  storage = undefined,
  onChange = null,
  fetchArchiveBounds = null
} = {}) {
  if (!doc) {
    return {
      getRange: () => initialRange,
      getCustomRange: () => null,
      updateArchiveBounds: () => {},
      closePopover: () => {}
    };
  }

  const presetButtons = doc.querySelectorAll('.preset-btn[data-range]');
  const groupEl = doc.getElementById('time-preset-group');
  const customBtn = doc.getElementById('btn-preset-custom');
  const popoverEl = doc.getElementById('custom-range-popover');
  const fromInput = doc.getElementById('custom-range-from');
  const toInput = doc.getElementById('custom-range-to');
  const boundsCaption = doc.getElementById('custom-range-bounds-caption');
  const warningEl = doc.getElementById('custom-range-warning');
  const applyBtn = doc.getElementById('custom-range-apply');
  const resetBtn = doc.getElementById('custom-range-reset');

  let archiveBounds = null;
  let activeRange = initialRange;
  let activeCustomRange = null;
  let boundsFetchAttempted = false;

  const syncCustomBtnUI = () => {
    if (!customBtn) return;
    const isCustom = activeRange === 'custom' && Boolean(activeCustomRange);
    customBtn.classList.toggle('active', isCustom);
    customBtn.textContent = isCustom
      ? formatCustomRangeChipLabel(activeCustomRange.fromIso, activeCustomRange.toIso)
      : 'Custom Dates';
  };

  const syncValidationUI = () => {
    if (!fromInput || !toInput) return null;
    const evalRes = evaluateCustomRangeInputs({
      fromDate: fromInput.value,
      toDate: toInput.value,
      archiveBounds
    });
    if (applyBtn) {
      applyBtn.disabled = !evalRes.applyEnabled;
    }
    if (warningEl) {
      if (evalRes.warningMessage) {
        warningEl.textContent = evalRes.warningMessage;
        warningEl.classList.remove('hidden');
      } else {
        warningEl.textContent = '';
        warningEl.classList.add('hidden');
      }
    }
    return evalRes;
  };

  const updateArchiveBounds = (nextBounds) => {
    if (!nextBounds || typeof nextBounds !== 'object') return;
    archiveBounds = {
      earliest: nextBounds.earliest || null,
      latest: nextBounds.latest || null
    };
    if (boundsCaption) {
      boundsCaption.textContent = formatArchiveBoundsCaption(archiveBounds);
    }
    if (fromInput && toInput && (!fromInput.value || !toInput.value)) {
      const latestMs = archiveBounds.latest ? Date.parse(archiveBounds.latest) : Date.now();
      const safeEndMs = Number.isFinite(latestMs) ? latestMs : Date.now();
      const defaultStartMs = safeEndMs - 14 * DAY_MS;
      const earliestMs = archiveBounds.earliest ? Date.parse(archiveBounds.earliest) : NaN;
      const clampedStartMs = Number.isFinite(earliestMs) && defaultStartMs < earliestMs
        ? earliestMs
        : defaultStartMs;
      if (!toInput.value) toInput.value = new Date(safeEndMs).toISOString().slice(0, 10);
      if (!fromInput.value) {
        const startStr = new Date(clampedStartMs).toISOString().slice(0, 10);
        fromInput.value = startStr < toInput.value
          ? startStr
          : new Date(safeEndMs - DAY_MS).toISOString().slice(0, 10);
      }
    }
    syncValidationUI();
  };

  const closePopover = (restoreFocus = false) => {
    if (!popoverEl || !customBtn) return;
    popoverEl.classList.add('hidden');
    customBtn.setAttribute('aria-expanded', 'false');
    if (restoreFocus && typeof customBtn.focus === 'function') {
      customBtn.focus();
    }
  };

  const openPopover = () => {
    if (!popoverEl || !customBtn) return;
    if (activeCustomRange && fromInput && toInput) {
      fromInput.value = activeCustomRange.fromDate || activeCustomRange.fromIso.slice(0, 10);
      toInput.value = activeCustomRange.toDate || activeCustomRange.toIso.slice(0, 10);
    } else if (fromInput && toInput && (!fromInput.value || !toInput.value)) {
      const now = Date.now();
      toInput.value = toInput.value || new Date(now).toISOString().slice(0, 10);
      fromInput.value = fromInput.value || new Date(now - 7 * DAY_MS).toISOString().slice(0, 10);
    }
    popoverEl.classList.remove('hidden');
    customBtn.setAttribute('aria-expanded', 'true');
    syncValidationUI();

    if (!archiveBounds && !boundsFetchAttempted && typeof fetchArchiveBounds === 'function') {
      boundsFetchAttempted = true;
      Promise.resolve(fetchArchiveBounds()).then((bounds) => {
        if (bounds) updateArchiveBounds(bounds);
      }).catch(() => {});
    }
  };

  const presetCtrl = bindTimeRangeButtons({
    buttons: presetButtons,
    initialRange,
    allowed: CLIENT_TIME_RANGE_PRESETS,
    storage,
    onChange: async (nextRange) => {
      activeRange = nextRange;
      activeCustomRange = null;
      saveCustomTimeRange(null, storage);
      syncCustomBtnUI();
      closePopover(false);
      if (typeof onChange === 'function') {
        await onChange({ range: activeRange, customRange: null });
      }
    }
  });

  const savedCustom = readSavedCustomTimeRange(storage);
  if (savedCustom) {
    activeRange = 'custom';
    activeCustomRange = {
      ...savedCustom,
      label: formatCustomRangeChipLabel(savedCustom.fromIso, savedCustom.toIso)
    };
    presetCtrl.clearActive();
    syncCustomBtnUI();
  } else {
    activeRange = presetCtrl.getRange();
    syncCustomBtnUI();
  }

  if (customBtn && popoverEl) {
    customBtn.addEventListener('click', (e) => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      const isOpen = !popoverEl.classList.contains('hidden');
      if (isOpen) closePopover(false);
      else openPopover();
    });
  }

  if (fromInput) fromInput.addEventListener('input', syncValidationUI);
  if (toInput) toInput.addEventListener('input', syncValidationUI);

  if (applyBtn) {
    applyBtn.addEventListener('click', async () => {
      const evalRes = syncValidationUI();
      if (!evalRes || !evalRes.applyEnabled || !evalRes.fromIso || !evalRes.toIso) return;
      if (evalRes.wasClamped && fromInput) {
        fromInput.value = evalRes.clampedFromDate;
      }
      activeRange = 'custom';
      activeCustomRange = {
        fromIso: evalRes.fromIso,
        toIso: evalRes.toIso,
        fromDate: evalRes.clampedFromDate,
        toDate: toInput.value,
        label: formatCustomRangeChipLabel(evalRes.fromIso, evalRes.toIso)
      };
      saveCustomTimeRange(activeCustomRange, storage);
      presetCtrl.clearActive();
      syncCustomBtnUI();
      closePopover(false);
      if (typeof onChange === 'function') {
        await onChange({ range: 'custom', customRange: activeCustomRange });
      }
    });
  }

  if (resetBtn) {
    resetBtn.addEventListener('click', async () => {
      activeRange = '24h';
      activeCustomRange = null;
      saveCustomTimeRange(null, storage);
      saveTimeRange('24h', storage);
      presetCtrl.setRange('24h', { persist: true });
      syncCustomBtnUI();
      closePopover(false);
      if (typeof onChange === 'function') {
        await onChange({ range: '24h', customRange: null });
      }
    });
  }

  if (typeof doc.addEventListener === 'function') {
    doc.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && popoverEl && !popoverEl.classList.contains('hidden')) {
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        closePopover(true);
      }
    });
    doc.addEventListener('click', (e) => {
      if (!popoverEl || popoverEl.classList.contains('hidden')) return;
      if (groupEl && typeof groupEl.contains === 'function' && groupEl.contains(e.target)) return;
      closePopover(false);
    });
  }

  return {
    getRange: () => activeRange,
    getCustomRange: () => activeCustomRange,
    updateArchiveBounds,
    closePopover
  };
}
