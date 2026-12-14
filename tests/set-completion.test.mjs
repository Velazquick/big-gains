import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { activeWorkout } from './fixtures/local-storage.js';

const window = {};
for (const file of ['workout-session-controller', 'timer-controller']) {
  runInNewContext(readFileSync(new URL('../' + file + '.js', import.meta.url), 'utf8'), { window });
}

function fixture(ports = {}) {
  const session = activeWorkout({ programOrigin: { slotIndex: 2 }, displayUnitOverride: 'kg' });
  const [exercise] = session.exercises;
  exercise.sets.length = 2;
  const [, set] = exercise.sets;
  session.exercises.push({ id: 'next', sets: [{ id: 'later', completed: false }] });
  const state = { activeWorkout: session, restTimerEndsAt: 12345, workouts: [], prs: {}, programCapture: { slot: 2 } };
  const events = [], snapshots = [], frames = [], feedback = [];
  const io = { write: () => ({ committed: true }) };
  const controller = window.BigGainsWorkoutSessionController.create({
    getState: () => state, getActiveWorkout: () => state.activeWorkout, setActiveWorkout: value => { state.activeWorkout = value; },
    getSelectedDay: () => 'Push', setSelectedDay() {}, routineEngine: {}, exerciseCatalog: { getById() {} },
    previousPerformance() {}, estimate1RM: weight => weight, createId: () => assert.fail('Unexpected rekey'),
    persist() {
      const receipt = io.write();
      if (receipt?.committed) snapshots.push(structuredClone(state));
      return receipt;
    },
    renderHero: () => events.push('hero'), renderActiveMutation: () => events.push('render'),
    acknowledgeTimerReady: () => events.push('ready'), startRestTimer: () => events.push('rest'),
    scheduleAfterCompletion: fn => frames.push(fn), onCompletionAdvanced: () => events.push('advance'),
    onSetFeedback: message => feedback.push(message),
    advanceProgramSequence: () => { events.push('program'); return { capture: { slot: 3 } }; },
    onCompleted: () => events.push('receipt'),
    ...ports
  });
  return { state, session, exercise, set, controller, io, events, snapshots, frames, feedback,
    toggle: (index = 1) => controller.toggleSetCompleted(0, index) };
}

const failures = {
  exception: () => { throw new DOMException('Synthetic quota', 'QuotaExceededError'); },
  refusal: () => ({ committed: false }),
  missing: () => undefined
};
for (const [name, fail] of Object.entries(failures)) {
  test('set ' + name + ' preserves inputs, identity, READY and Finish eligibility until a single retry', () => {
    const f = fixture();
    f.io.write = fail;
    const before = structuredClone(f.state);
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal(f.toggle(), false);
      assert.equal(f.controller.complete(), false);
      assert.deepEqual(f.state, before);
      assert.equal(f.state.activeWorkout, f.session);
      assert.equal(f.exercise.sets[1], f.set);
      assert.deepEqual([f.events, f.snapshots, f.frames], [[], [], []]);
    }
    f.io.write = () => ({ committed: true });
    assert.equal(f.toggle(), true);
    assert.equal(f.snapshots.length, 1);
    assert.equal(f.snapshots[0].activeWorkout.exercises[0].sets[1].completed, true);
    assert.equal(f.events.filter(event => event === 'rest').length, 1);
    assert.equal(f.frames.length, 1);
    assert.equal(f.controller.complete(), true);
    assert.equal(f.controller.complete(), false);
    f.frames[0]();
    assert.equal(f.state.workouts.length, 1);
    assert.equal(f.state.workouts[0].id, f.session.id);
    assert.deepEqual(f.events.slice(-2), ['program', 'receipt']);
    assert.equal(f.snapshots.length, 2);
  });

  test('deferred focus ' + name + ' cannot undo the set or leak a partial collapse', () => {
    const f = fixture();
    f.toggle();
    const before = structuredClone(f.state);
    f.io.write = fail;
    f.frames[0]();
    f.io.write = () => ({ committed: true });
    f.frames[0]();
    assert.deepEqual(f.state, before);
    assert.equal(f.snapshots.length, 1);
    assert.ok(!f.events.includes('advance'));
    assert.match(f.feedback.at(-1), /set saved/i);
  });
}

for (const [model, resistance] of [['load_reps', 'bodyweight_plus_external'], ['assistance_reps', 'assistance'], ['duration', 'none']]) {
  test(model + ' normalizes a blank only on successful completion and preserves it on failed undo', () => {
    const f = fixture({ resolveMeasurement: () => ({ trackingModel: model, loadSemantics: { resistanceSemantics: resistance } }) });
    Object.assign(f.set, { weight: '', duration: 62, distance: 5 });
    delete f.exercise.collapsed;
    const before = structuredClone(f.state);
    f.io.write = failures.refusal;
    assert.equal(f.toggle(), false);
    assert.deepEqual(f.state, before);
    f.io.write = () => ({ committed: true });
    assert.equal(f.toggle(), true);
    assert.equal(f.set.weight, 0);
    const accepted = structuredClone(f.state);
    f.io.write = failures.exception;
    assert.equal(f.toggle(), false);
    assert.deepEqual(f.state, accepted);
    assert.equal(f.events.filter(event => event === 'rest').length, 1);
  });
}

test('queued callbacks cannot override later taps, manual focus or a replacement session', () => {
  for (const action of ['undo-redo', 'focus', 'replace']) {
    const f = fixture();
    f.toggle();
    if (action === 'undo-redo') { f.toggle(); f.toggle(); }
    if (action === 'focus') f.session.focusedExerciseId = 'next';
    if (action === 'replace') f.state.activeWorkout = structuredClone(f.session);
    const before = structuredClone(f.state), writes = f.snapshots.length;
    f.frames[0]();
    assert.deepEqual(f.state, before);
    assert.equal(f.snapshots.length, writes);
    if (action === 'undo-redo') {
      f.frames[1]();
      f.frames[1]();
      assert.equal(f.session.focusedExerciseId, 'next');
      assert.equal(f.exercise.collapsed, true);
      assert.equal(f.session.exercises[1].collapsed, false);
      assert.equal(f.events.filter(event => event === 'advance').length, 1);
      assert.equal(f.snapshots.length, writes + 1);
    }
  }
});

test('a later display exception cannot reject a committed set or suppress its rest', () => {
  const f = fixture({ renderActiveMutation() { throw new Error('render'); }, renderHero() { throw new Error('hero'); } });
  assert.equal(f.toggle(), true);
  assert.equal(f.set.completed, true);
  assert.equal(f.events.filter(event => event === 'rest').length, 1);
  assert.match(f.feedback.at(-1), /saved/i);
  assert.equal(f.controller.complete(), true);
  assert.equal(f.state.workouts[0].exercises[0].sets[0].id, f.set.id);
});

test('losing the timer write preserves the deadline and preset, losing the display after it does not', () => {
  const state = { restTimerEndsAt: null };
  let write = failures.exception, failRender = false;
  const timer = window.BigGainsTimerController.create({
    getState: () => state, getActiveWorkout: () => session, persist: () => write(),
    resolveRestDuration: ({ overrideSeconds }) => overrideSeconds || 90, setPetState() {},
    documentTarget: { body: { dataset: {} } }, navigatorTarget: {}, now: () => 1000,
    getElement: () => { if (failRender) throw new Error('display'); return null; },
    formatTime: String, scheduleInterval: () => 1, cancelInterval() {}, cancelTimeout() {}
  });
  const session = activeWorkout();
  timer.selectPreset(45);
  for (const fail of Object.values(failures)) {
    write = fail;
    assert.equal(timer.start(0), false);
    assert.equal(state.restTimerEndsAt, null);
    assert.equal(timer.getStatus().oneShotOverrideSeconds, 45);
    assert.equal(timer.getStatus().tickerActive, false);
  }
  write = () => ({ committed: true });
  failRender = true;
  assert.throws(() => timer.start(0), /display/);
  failRender = false;
  assert.equal(state.restTimerEndsAt, 46000);
  assert.equal(timer.getStatus().oneShotOverrideSeconds, null);
});

test('failed replacement rest does not disturb a running timer or its original callback', () => {
  const session = activeWorkout(), ticks = [], stopped = [];
  const state = { restTimerEndsAt: 91000 };
  let clock = 1000;
  const timer = window.BigGainsTimerController.create({
    getState: () => state, getActiveWorkout: () => session, persist: failures.refusal,
    resolveRestDuration: () => 180, setPetState() {}, documentTarget: { body: { dataset: {} } },
    getElement: () => null, navigatorTarget: {}, formatTime: String, now: () => clock,
    scheduleInterval: callback => ticks.push(callback), cancelInterval: id => stopped.push(id), cancelTimeout() {}
  });
  timer.reconcile();
  const before = timer.getStatus(), previousStops = stopped.length;
  assert.equal(timer.start(0), false);
  assert.deepEqual(timer.getStatus(), before);
  assert.equal(stopped.length, previousStops);
  assert.equal(ticks.length, 1);
  clock += 2000;
  ticks[0]();
  assert.equal(timer.getStatus().remainingSeconds, 88);
  assert.equal(state.restTimerEndsAt, 91000);
});

test('a failed undo before the next frame preserves the completed row and invalidates the pending collapse', () => {
  const f = fixture();
  f.toggle();
  const committed = structuredClone(f.state);
  f.io.write = failures.refusal;
  assert.equal(f.toggle(), false);
  f.frames[0]();
  assert.deepEqual(f.state, committed);
  assert.equal(f.snapshots.length, 1);
  assert.equal(f.events.filter(item => item === 'rest').length, 1);
  assert.ok(!f.events.includes('advance'));
});
