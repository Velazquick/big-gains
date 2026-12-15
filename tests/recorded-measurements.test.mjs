import test from 'node:test';
import assert from 'node:assert/strict';
import '../exercise-catalog.js';
import '../analytics.js';
import '../measurement-units.js';
import '../goals-progression.js';

const { BigGainsAnalytics: analytics, BigGainsExerciseCatalog: catalog, BigGainsUnits: units } = globalThis;
const options = { weights: [{ weight: 181, date: '2026-08-05' }, { weight: 180, date: '2026-08-01' }] };
const set = (id, values) => ({ id, completed: true, ...values });
const exercise = (definitionId, ...sets) => ({ id: 'instance-' + definitionId, definitionId, sets });
const workout = (id, ...exercises) => ({ id, completedAt: '2026-08-04T12:00:00Z', exercises });

test('History credits only the measured Pull-Up and retains both working sets and the original record source', () => {
  const pull = exercise('pull-up', set('missing', { reps: 8 }), set('zero', { weight: 0, reps: 5 }));
  const w = workout('pull', pull);
  const before = structuredClone(w);
  const summary = analytics.workoutSummary(w, options);
  assert.equal(summary.effectiveSystemLoadVolume, 900);
  assert.equal(summary.knownWorkload, 900);
  assert.equal(summary.workingSetCount, 2);
  assert.equal(summary.totalReps, 13);
  assert.equal(summary.workingSetVolume, null);
  assert.equal(summary.durationSeconds, null);
  const previous = analytics.previousPerformance([w], 'pull-up', options);
  assert.equal(previous.missingMeasurementCount, 1);
  assert.equal(previous.knownWorkload, 900);
  assert.equal(previous.workload, null);
  assert.equal(previous.bestWorkingSet.id, 'zero');
  assert.deepEqual(previous.workingSets.map(s => s.enteredLoad), [null, 0]);
  const family = analytics.lifetimeWorkload([w], options).families.modeled_system_load;
  assert.deepEqual([family.total, family.workingSetCount, family.gapCount, family.missingMeasurementCount], [900, 1, 1, 1]);
  const { records, recordEvents } = analytics.derivePersonalRecords([w], options);
  assert.equal(recordEvents.length, 1);
  assert.deepEqual(recordEvents[0].source, { setId: 'zero', exerciseIndex: 0, setIndex: 1 });
  assert.equal(records['pull-up'].estimated1RM, 210);
  assert.deepEqual(w, before);
});

test('absent, malformed or unsupported quantities cannot become an entered zero or an estimated load', () => {
  const pull = catalog.getById('pull-up');
  for (const weight of [undefined, null, '', ' ', false, true, [], {}, NaN, Infinity, -1]) {
    const metrics = analytics.metricsForSet(set('missing', { weight, reps: 8 }), { exercise: pull, bodyweight: 180 });
    assert.deepEqual([metrics.enteredLoad, metrics.effectiveSystemLoad, metrics.volume, metrics.estimated1RM], [null, null, null, null]);
  }
  const zero = set('zero', { weight: '0', reps: '5' });
  assert.equal(analytics.estimate1RM(null, 8), null);
  assert.equal(analytics.estimate1RM(125, ''), null);
  assert.equal(analytics.hasRecordedMeasurements(pull, zero), true);
  assert.equal(analytics.hasRecordedMeasurements(catalog.getById('barbell-bench-press'), zero), false);
  assert.equal(analytics.hasRecordedMeasurements({ id: 'unknown' }, zero), false);
  const withoutLoad = set('bodyweight', { reps: 10 });
  assert.equal(analytics.hasRecordedMeasurements(catalog.getById('push-up'), withoutLoad), true);
  assert.equal(analytics.hasRecordedMeasurements(pull, withoutLoad), false);
});

test('warm-ups, incomplete sets and a high machine indication without reps cannot win a record', () => {
  const machine = exercise('seated-machine-chest-press',
    set('warm', { weight: 800, reps: 10, warmup: true }), set('missing', { weight: 500, reps: '' }),
    set('unfinished', { weight: 600, reps: 9, completed: false }), set('measured', { weight: 100, reps: 8 }));
  const w = { ...workout('later', machine), entryMethod: 'retrospective' };
  const { recordEvents } = analytics.derivePerformanceRecords([w]);
  assert.deepEqual(recordEvents.map(event => [event.source.setIndex, event.observedValue]), [[3, 100]]);
  const summary = analytics.setSummary(machine);
  assert.equal(summary.workingSetCount, 2);
  assert.equal(summary.workingSetVolume, null);
  assert.equal(summary.knownWorkload, 800);
  assert.equal(summary.totalReps, null);
  assert.equal(summary.bestWorkingSet.id, 'measured');
  assert.equal(analytics.bestMeasuredSet(machine.sets.map(s => analytics.metricsForSet(s, { exercise: machine }))).id, 'measured');
  const family = analytics.trainingWorkloadWindows([w], { now: '2026-08-05' }).current.families.machine_indicated;
  assert.deepEqual([family.total, family.workingSetCount, family.gapCount], [800, 1, 1]);
  assert.equal(units.formatWorkload(family.total, { unitPreferences: { weightUnit: 'kg' } }), '363 kg');
});

test('assisted workload separates unknown assistance, bodyweight gaps and a genuine modeled zero', () => {
  const assist = weight => exercise('assisted-pull-up', set('assist', { weight, reps: 5 }));
  const family = (weight, opts) => analytics.lifetimeWorkload([workout('assisted', assist(weight))], opts).families.modeled_system_load;
  const absent = family(undefined, options);
  assert.deepEqual([absent.total, absent.workingSetCount, absent.missingMeasurementCount], [null, 0, 1]);
  const missingContext = family(60, { weights: [] });
  assert.deepEqual([missingContext.total, missingContext.gapCount, missingContext.missingMeasurementCount ?? 0], [null, 1, 0]);
  assert.equal(family(60, options).total, 600);
  assert.equal(family(0, options).total, 900);
  assert.equal(family('', options).total, null);
  assert.equal(family(200, options).total, 0);
  assert.equal(family(200, options).workingSetCount, 1);
});

test('an unmeasured adjacent exposure remains in the trend but supplies no best or comparison', () => {
  const entry = (id, day, weight) => ({ ...workout(id, exercise('barbell-bench-press', set(id, { weight, reps: 5 }))), completedAt: day });
  const rows = [entry('new', '2026-08-04', 110), entry('gap', '2026-08-03'), entry('old', '2026-08-02', 100)];
  const trend = analytics.exerciseTrend(rows, 'barbell-bench-press');
  assert.equal(trend.sessions.length, 3);
  assert.equal(trend.previous.bestWorkingSet, null);
  assert.equal(trend.latest.delta, null);
  assert.equal(trend.points[1].weight, null);
  assert.equal(analytics.exerciseWorkloadTrend(rows, 'barbell-bench-press').change, null);
  assert.equal(analytics.bestMeasuredSet(trend.sessions.map(s => s.bestWorkingSet)).id, 'new');
});

test('duration and distance retain independent observations and require both factors for load-distance', () => {
  const summary = (id, facts) => analytics.setSummary(exercise(id, set('set', facts)));
  const partial = summary('air-bike', { distance: 2.5 });
  assert.deepEqual([partial.duration, partial.distance, partial.bestWorkingSet], [null, 2.5, null]);
  assert.equal(summary('plank', { durationSeconds: 90 }).duration, 90);
  assert.equal(summary('plank', { duration: 0 }).duration, null);
  assert.equal(summary('farmer-carry', { weight: 50 }).externalLoadDistance, null);
  assert.equal(summary('farmer-carry', { weight: 50, distance: 30 }).externalLoadDistance, 3000);
  assert.equal(summary('sled-push', { distance: 50 }).indicatedLoadDistance, null);
  assert.equal(summary('sled-push', { weight: 20, distance: 50 }).indicatedLoadDistance, 1000);
});

test('only a recorded duration or genuine interval supplies elapsed time', () => {
  const w = workout('elapsed');
  assert.equal(analytics.durationSeconds(w), null);
  assert.equal(analytics.durationSeconds({ ...w, durationSeconds: 0, startedAt: w.completedAt, entryMethod: 'retrospective' }), null);
  assert.equal(analytics.durationSeconds({ ...w, startedAt: null }), null);
  assert.equal(analytics.durationSeconds({ ...w, startedAt: '2026-08-04T11:30:00Z' }), 1800);
  assert.equal(analytics.durationSeconds({ ...w, durationSeconds: 61 }), 61);
});

test('canonical pounds retain precision through per-hand multiplication before display rounding', () => {
  const weight = units.toCanonicalPounds('13.7', 'kg');
  const movement = exercise('dumbbell-bench-press', set('known', { weight, reps: 9 }));
  const summary = analytics.setSummary(movement);
  assert.equal(summary.workingSetVolume, weight * 2 * 9);
  assert.equal(units.formatWorkload(summary.workingSetVolume, { unitPreferences: { weightUnit: 'kg' } }), '247 kg');
  assert.equal(movement.sets[0].weight, weight);
});

test('measurement eligibility follows every catalog tracking model without requiring unused fields', () => {
  for (const definition of catalog.exercises) {
    const fields = catalog.inputFieldsFor(definition);
    const measured = set('working', Object.fromEntries(fields.map(field => [field.name, 5])));
    assert.equal(analytics.hasRecordedMeasurements(definition, measured), true, definition.id);
    for (const field of fields) {
      const partial = { ...measured };
      delete partial[field.name];
      assert.equal(analytics.hasRecordedMeasurements(definition, partial), false, definition.id + ':' + field.name);
      const zero = { ...measured, [field.name]: 0 };
      const expected = field.mayBeZero || (field.name === 'weight' && definition.measurement.trackingModel === 'assistance_reps');
      assert.equal(analytics.hasRecordedMeasurements(definition, zero), expected, definition.id + ':' + field.name);
      assert.equal(analytics.recordedField(zero, field, definition.measurement), expected ? 0 : null);
    }
  }
});

test('a partial completed set cannot establish a strength progression baseline', () => {
  const definition = catalog.getById('barbell-bench-press');
  const { measurement, canonicalId: exerciseId } = definition;
  const loadBasis = measurement.analytics.e1rmLoadBasis;
  function resolve(weight) {
    const e = exercise(definition.id, set('first', { weight: 100, reps: 5 }), set('second', { weight, reps: 5 }));
    return globalThis.BigGainsGoalsProgression.resolve({
      goal: { exerciseId, status: 'active', guidanceEnabled: true, metric: 'one_rep_max', targetValue: 200,
        unit: 'lb', targetBasis: loadBasis, policy: { id: 'strength_double_progression_v1', version: 1 } },
      measurement, routine: { exerciseId, source: 'saved_routine', workingSetCount: 2, targetReps: '4–6' },
      loadability: { increment: 5 }, evidenceCutoff: '2026-08-05T00:00:00Z',
      evidence: [{ workoutId: 'bench', completedAt: '2026-08-04T12:00:00Z', exerciseId, unit: 'lb', loadBasis,
        contentRevision: measurement.contentRevision, sets: analytics.setSummary(e).workingSets }]
    });
  }
  assert.equal(resolve(undefined).reasonCode, 'ESTABLISH_BASELINE');
  assert.equal(resolve(100).recommendation.enteredLoad, 100);
});

test('equal-timestamp readings agree with cloud recovery order without rewriting source entries',()=>{
  const date='2026-08-04T12:00:00Z';
  const local=[{date,weight:172},{date,weight:180}];
  const recovered=local.slice().reverse();
  for(const rows of [local,recovered]){
    assert.equal(analytics.bodyweightAt(rows,date),180);
    assert.equal(analytics.profileBodyweight(rows),180);
  }
  assert.deepEqual(local.map(r=>r.weight),[172,180]);
});
