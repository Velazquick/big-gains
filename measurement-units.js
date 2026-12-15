((scope) => {
  'use strict';

  // Storage and all training math remain canonical pounds. This module is the
  // only display/input boundary for the profile-level weight-unit preference.
  const POUNDS_PER_KILOGRAM = 2.2046226218;
  const UNITS = new Set(['lb', 'kg']);
  const finite = value => value !== '' && value != null && Number.isFinite(Number(value));
  const preference = value => Object.freeze({
    contractVersion: 1,
    weightUnit: UNITS.has(value?.weightUnit) ? value.weightUnit : 'lb'
  });
  const unitFor = state => preference(state?.unitPreferences).weightUnit;
  const effectiveUnitFor = (activeExercise, state) => UNITS.has(activeExercise?.displayUnitOverride)
    ? activeExercise.displayUnitOverride
    : unitFor(state);
  const displayUnit = (state, override) => UNITS.has(override) ? override : unitFor(state);
  const round = (value, digits) => {
    const power = 10 ** digits;
    return Math.round((Number(value) + Number.EPSILON) * power) / power;
  };
  const displayDigits = ({ workload = false } = {}) => workload ? 0 : 1;

  function fromCanonicalPounds(value, unit = 'lb', options = {}) {
    if (value === '' || value == null) return '';
    if (!finite(value)) return null;
    const converted = unit === 'kg' ? Number(value) / POUNDS_PER_KILOGRAM : Number(value);
    return round(converted, options.digits ?? displayDigits(options));
  }

  function toCanonicalPounds(value, unit = 'lb') {
    if (value === '' || value == null) return '';
    if (typeof value === 'string' && !/^\s*(?:\d+(?:\.\d*)?|\.\d+)\s*$/.test(value)) return null;
    if (!finite(value)) return null;
    return unit === 'kg' ? Number(value) * POUNDS_PER_KILOGRAM : Number(value);
  }

  function formatNumber(value, { digits = 1, compact = false } = {}) {
    if (!finite(value)) return '—';
    if (compact && Math.abs(Number(value)) >= 1000) {
      return new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(Number(value));
    }
    return new Intl.NumberFormat('en-US', {
      minimumFractionDigits: 0,
      maximumFractionDigits: digits,
      useGrouping: true
    }).format(Number(value));
  }

  function formatLoad(value, state, { suffix = '', digits = 1, unit = null } = {}) {
    if (!finite(value)) return '—';
    const shownUnit = displayUnit(state, unit);
    return `${formatNumber(fromCanonicalPounds(value, shownUnit, { digits }), { digits })} ${shownUnit}${suffix}`;
  }

  function formatBodyweight(value, state) {
    return formatLoad(value, state, { digits: 1 });
  }

  function formatWorkload(value, state, { kind = null, compact = false, unit = null } = {}) {
    if (!finite(value)) return '—';
    const shownUnit = displayUnit(state, unit);
    const shown = fromCanonicalPounds(value, shownUnit, { workload: true });
    const qualifier = kind === 'indicated_load' ? 'indicated '
      : kind === 'modeled_system_load' ? 'modeled '
        : '';
    return `${formatNumber(shown, { digits: 0, compact })} ${qualifier}${shownUnit}`;
  }

  function inputValue(value, state, { unit = null } = {}) {
    if (value === '' || value == null) return '';
    return fromCanonicalPounds(value, displayUnit(state, unit), { digits: 3 });
  }

  function inputStep(canonicalStep, state, { unit = null } = {}) {
    if (!finite(canonicalStep) || Number(canonicalStep) <= 0) return 0.1;
    return displayUnit(state, unit) === 'kg'
      ? Math.max(0.1, round(Number(canonicalStep) / POUNDS_PER_KILOGRAM, 1))
      : Number(canonicalStep);
  }

  function parseInput(value, state, { allowZero = false } = {}) {
    const canonical = toCanonicalPounds(value, unitFor(state));
    if (canonical === '') return Object.freeze({ ok: false, blank: true, value: '' });
    if (canonical === null || canonical < 0 || (!allowZero && canonical === 0)) {
      return Object.freeze({ ok: false, malformed: canonical === null, value: null });
    }
    return Object.freeze({ ok: true, value: canonical });
  }

  // New bodyweight values cross a numeric(10,3) boundary. Choose the canonical
  // value once, before creating its content-based identity. Never re-quantize
  // stored readings or the more precise exercise measurements.
  function readingPounds(value, state) {
    const parsed = parseInput(value, state);
    if (!parsed.ok) return null;
    const pounds = round(parsed.value, 3);
    return pounds > 0 && pounds < 10_000_000 ? pounds : null;
  }

  // Bind an intent to the exact profile, collection, unit and (for an edit)
  // original reading. A stale form cannot operate on the next row at its index.
  function createReadingEditor({ getState, canWrite, persist, now = () => new Date().toISOString() }) {
    function begin(entry = null) {
      const owner = getState(), rows = owner.weights, unit = unitFor(owner);
      const original = entry?.weight, date = entry?.date;
      let retired = false, busy = false, attemptedAt;
      const current = () => !retired && !busy && owner === getState()
        && rows === owner.weights && unit === unitFor(owner)
        && (!entry || (rows.includes(entry) && entry.weight === original && entry.date === date));
      function commit(action, raw) {
        if (!current() || !canWrite()) return 'stale';
        const index = entry ? rows.indexOf(entry) : -1;
        let apply, undo;
        if (action === 'unit' && !entry && UNITS.has(raw)) {
          if (unit === raw) return 'unchanged';
          const had = Object.hasOwn(owner, 'unitPreferences'), previous = owner.unitPreferences;
          apply = () => { owner.unitPreferences = preference({ weightUnit: raw }); };
          undo = () => { if (had) owner.unitPreferences = previous; else delete owner.unitPreferences; };
        } else if (action === 'delete' && entry) {
          apply = () => rows.splice(index, 1);
          undo = () => rows.splice(index, 0, entry);
        } else if (action === 'save') {
          const pounds = readingPounds(raw, owner);
          if (pounds === null) return 'invalid';
          if (entry) {
            // A formatting round trip is not an edit, even for legacy precision.
            if (Number(raw) === inputValue(original, owner) || pounds === original) return 'unchanged';
            apply = () => { entry.weight = pounds; };
            undo = () => { entry.weight = original; };
          } else {
            attemptedAt ??= now();
            const reading = { weight: pounds, date: attemptedAt };
            apply = () => rows.unshift(reading);
            undo = () => {
              const inserted = rows.indexOf(reading);
              if (inserted !== -1) rows.splice(inserted, 1);
            };
          }
        } else return 'invalid';
        busy = true;
        let staged = false;
        try {
          apply();
          staged = true;
          if (persist()?.committed !== true) throw new Error('Missing profile receipt');
        } catch (error) {
          if (staged) undo();
          return String(error?.code).startsWith('local-') ? 'stale' : 'failed';
        } finally {
          busy = false;
        }
        retired = true;
        return 'saved';
      }
      return Object.freeze({ unit, current, commit, cancel() { retired = true; } });
    }
    return Object.freeze({ begin });
  }

  Object.defineProperty(scope, 'BigGainsUnits', {
    configurable: false,
    enumerable: true,
    value: Object.freeze({
      POUNDS_PER_KILOGRAM,
      preference,
      unitFor,
      effectiveUnitFor,
      fromCanonicalPounds,
      toCanonicalPounds,
      formatNumber,
      formatLoad,
      formatBodyweight,
      formatWorkload,
      inputValue,
      inputStep,
      parseInput,
      readingPounds,
      createReadingEditor
    }),
    writable: false
  });
})(typeof window === 'object' ? window : globalThis);
