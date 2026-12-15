import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { activeWorkout } from './fixtures/local-storage.js';

const window = {};
runInNewContext(readFileSync(new URL('../workout-session-controller.js', import.meta.url), 'utf8'), { window });
const accepted = () => ({ committed: true });
const faults = {
  quota: () => { throw new DOMException('Synthetic storage', 'QuotaExceededError'); },
  refused: () => ({ committed: false }),
  missing: () => undefined,
  conflict: () => { throw Object.assign(new Error('conflict'), { code: 'local-state-changed' }); }
};

function fixture(overrides = {}) {
  const session = activeWorkout({ focusedExerciseId: 'next', programOrigin: { slotIndex: 3 } });
  const [exercise] = session.exercises;
  const [, first, second] = exercise.sets;
  first.completed = second.completed = true;
  session.exercises.push({ id: 'next', collapsed: false, sets: [{ id: 'later', weight: 50, reps: 10, completed: true }] });
  const state = { activeWorkout: session, restTimerEndsAt: 123456, workouts: [], prs: {}, programCapture: { slot: 3 }, exercisePreferences: {} };
  const events = [], snapshots = [], feedback = [], frames = [];
  let id = 0, day = 'Push';
  const io = { write: accepted };
  const controller = window.BigGainsWorkoutSessionController.create({
    getState: () => state, getActiveWorkout: () => state.activeWorkout, setActiveWorkout: value => { state.activeWorkout = value; },
    getSelectedDay: () => day, setSelectedDay: value => { day = value; },
    routineEngine: { getRoutine: () => ['extra'], getPrescription: () => null, hasRoutine: () => true },
    exerciseCatalog: { getById: id => ({ id, name: id }), canonicalIdFor: id => id },
    previousPerformance() {}, estimate1RM: weight => weight, createId: () => 'generated-' + ++id,
    persist() {
      const result = io.write();
      if (result?.committed) snapshots.push(structuredClone(state));
      return result;
    },
    acknowledgeTimerReady: () => events.push('ready'), renderHero: () => events.push('hero'),
    renderActiveMutation: () => events.push('render'), renderLibraryMutation: () => events.push('library'),
    renderLoadedSession: () => events.push('loaded'), onSetFeedback: message => feedback.push(message),
    scheduleAfterCompletion: callback => frames.push(callback), onCompletionAdvanced: () => events.push('advance'),
    advanceProgramSequence: () => { events.push('program'); return { capture: { slot: 4 } }; },
    onCompleted: () => events.push('receipt'),
    ...overrides
  });
  return { session, state, exercise, first, second, events, snapshots, feedback, io, controller, frames, day: () => day };
}

const commands = {
  edit: c => c.updateSet(0, 1, 'weight', 205),
  step: c => c.adjustSet(0, 1, 'weight', 5),
  remove: c => c.removeSet(0, 1, { confirmed: true }).removed,
  removeWarmup: c => c.removeSet(0, 0, { confirmed: true }).removed,
  removeExercise: c => c.removeExercise(0, { confirmed: true }).removed,
  swap: c => c.swapExercise(0, 'extra', { confirmed: true }).swapped,
  add: c => c.addSet(0),
  warmup: c => c.addWarmupSet(0),
  addExercise: c => c.addExercise('extra'),
  routine: c => c.loadRoutine('Push'),
  reorder: c => c.moveExercise(0, 1),
  collapse: c => c.toggleExercise(0),
};

function assertRejected(f, action) {
  const before = structuredClone(f.state);
  const exercises = f.session.exercises, objects = [...exercises], rows = f.exercise.sets, sets = [...rows];
  assert.ok(!action(f.controller));
  assert.deepEqual(f.state, before);
  assert.equal(f.state.activeWorkout, f.session);
  assert.equal(f.session.exercises, exercises);
  assert.equal(f.exercise.sets, rows);
  objects.forEach((item, index) => assert.equal(exercises[index], item));
  sets.forEach((item, index) => assert.equal(rows[index], item));
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.snapshots, []);
  assert.ok(f.feedback.at(-1));
}

for (const [name, action] of Object.entries(commands)) {
  test(name + ' preserves accepted facts and references on quota, refusal, missing acknowledgment and changed owner', () => {
    for (const fail of Object.values(faults)) {
      const f = fixture();
      f.io.write = fail;
      assertRejected(f, action);
      assertRejected(f, action);
      f.io.write = accepted;
      assert.ok(f.controller.updateSet(1, 0, 'reps', 11));
      assert.equal(f.snapshots[0].activeWorkout.exercises[0].sets[1].weight, 100);
      assert.ok(f.controller.complete());
      assert.equal(f.controller.complete(), false);
      const saved = f.snapshots[1];
      assert.equal(saved.workouts.length, 1);
      assert.equal(saved.workouts[0].id, f.session.id);
      assert.deepEqual(saved.workouts[0].programOrigin, { slotIndex: 3 });
      assert.deepEqual(saved.workouts[0].exercises[0].sets, [f.first, f.second]);
      assert.equal(saved.workouts[0].exercises[1].sets[0].reps, 11);
      assert.deepEqual(f.events.slice(-2), ['program', 'receipt']);
    }
  });
}

test('accepted edits, increments and confirmed removal survive failed follow-up renders', () => {
  const fail = () => { throw new Error('presentation unavailable'); };
  const f = fixture({ renderHero: fail, renderActiveMutation: fail, renderLibraryMutation: fail });
  assert.ok(commands.edit(f.controller));
  assert.ok(commands.step(f.controller));
  assert.equal(f.first.weight, 210);
  assert.equal(f.controller.removeSet(0, 1).confirmationRequired, true);
  assert.ok(commands.remove(f.controller));
  assert.equal(f.exercise.sets[1], f.second);
  assert.ok(commands.swap(f.controller));
  assert.equal(f.session.exercises[0].id, 'extra');
  assert.deepEqual(f.snapshots.map(s => s.activeWorkout.exercises[0].sets[1].weight), [205, 210, 100, 0]);
  assert.equal(f.snapshots.length, 4);
  assert.match(f.feedback.at(-1), /saved/i);
});

test('every numeric measurement field, blank, warm-up and zero round trips through failed edits and adjustments', () => {
  for (const [model, fields] of Object.entries({
    load_reps: ['weight','reps'], assistance_reps: ['weight','reps'], reps_only: ['reps'],
    load_duration: ['weight','duration'], load_distance: ['weight','distance'],
    distance_duration: ['distance','duration'], distance_only: ['distance'], duration: ['duration']
  })) {
    for (const field of fields) {
      const f = fixture();
      f.exercise.measurement = { trackingModel: model };
      f.io.write = faults.refused;
      for (const value of ['', 0, 3.75]) assertRejected(f, c => c.updateSet(0, 1, field, value));
      assertRejected(f, c => c.adjustSet(0, 1, field, -1));
      f.io.write = accepted;
      assert.ok(f.controller.updateSet(0, 1, field, 3.75));
      assert.equal(f.first[field], 3.75);
    }
  }
  const f = fixture();
  f.io.write = faults.quota;
  assertRejected(f, c => c.updateSet(0, 0, 'reps', ''));
  f.io.write = accepted;
  assert.ok(f.controller.updateSet(0, 0, 'reps', ''));
  assert.equal(f.exercise.sets[0].reps, '');
});

test('an interrupted edit or removal invalidates an older deferred collapse even after storage recovers', () => {
  for (const action of [commands.edit, commands.remove, commands.swap, commands.reorder]) {
    const f = fixture();
    assert.ok(f.controller.toggleSetCompleted(0, 3));
    const before = structuredClone(f.state);
    f.io.write = faults.refused;
    assert.ok(!action(f.controller));
    f.io.write = accepted;
    f.frames[0]();
    assert.deepEqual(f.state, before);
    assert.equal(f.snapshots.length, 1);
    assert.ok(!f.events.includes('advance'));
  }
});

test('partial routine materialization and new session refusal restore exact collections, session and day', () => {
  const f = fixture({ routineEngine: { getRoutine: () => ['one','two'], getPrescription: () => null },
    prepareExercise({ exercise }) { if (exercise.id === 'two') throw new Error('interrupted'); return exercise; } });
  assertRejected(f, commands.routine);
  const empty = fixture();
  empty.session.exercises.length = 0;
  empty.io.write = faults.refused;
  assert.equal(empty.controller.repairEmpty(empty.session), false);
  assert.equal(empty.session.exercises.length, 0);
  empty.state.activeWorkout = null;
  for (const action of [c => c.start('Pull'), commands.addExercise, c => c.startProgram({
    routineVersion: { source: { routineType: 'Pull' }, exercises: [{ exerciseId: 'one' }] }, programOrigin: { slotIndex: 1 }
  })]) {
    assert.ok(!action(empty.controller));
    assert.equal(empty.state.activeWorkout, null);
    assert.equal(empty.day(), 'Push');
    assert.equal(empty.state.restTimerEndsAt, 123456);
  }
});

test('compound guidance and exercise preference edits roll back all values before unrelated writes', () => {
  const f = fixture({ applyGuidance(exercise) {
    for (const set of exercise.sets.filter(s => !s.warmup)) { set.weight = 215; set.reps = 4; }
    exercise.goalGuidance = { status: 'available' };
    return true;
  } });
  const preferences = { cue: 'original', restSeconds: 90 };
  f.state.exercisePreferences[f.exercise.id] = preferences;
  f.io.write = faults.refused;
  for (const [field, value] of [['goalGuidance'], ['note','change'], ['cue','other'], ['restSeconds',60], ['displayUnitOverride','kg']]) {
    assertRejected(f, c => c.updateExercise(0, field, value));
  }
  assert.equal(f.state.exercisePreferences[f.exercise.id], preferences);
  f.io.write = accepted;
  assert.ok(f.controller.updateSet(1, 0, 'reps', 8));
  assert.deepEqual(f.snapshots[0].exercisePreferences[f.exercise.id], { cue: 'original', restSeconds: 90 });
  assert.equal(f.snapshots[0].activeWorkout.exercises[0].sets[1].weight, 100);
  assert.ok(f.controller.updateExercise(0, 'goalGuidance'));
  assert.equal(f.first.weight, 215);
  assert.equal(f.second.reps, 4);
});

test('confirmed collection changes retry exactly once with stable identities and order', () => {
  for (const command of ['remove','removeWarmup','removeExercise','swap','add','warmup','addExercise','routine','reorder']) {
    const f = fixture();
    const exercises = f.session.exercises, rows = f.exercise.sets, original = [...rows], other = exercises[1];
    f.io.write = faults.quota;
    assertRejected(f, commands[command]);
    f.io.write = accepted;
    assert.ok(commands[command](f.controller));
    assert.equal(f.snapshots.length, 1);
    assert.equal(f.session.exercises, exercises);
    assert.equal(f.state.restTimerEndsAt, 123456);
    assert.equal(f.exercise.sets, rows);
    assert.deepEqual(f.snapshots[0].activeWorkout, structuredClone(f.session));
    if (command === 'remove') assert.deepEqual(rows, [original[0], original[2], original[3]]);
    if (command === 'removeWarmup') assert.deepEqual(rows, original.slice(1));
    if (command === 'removeExercise') assert.deepEqual(exercises, [other]);
    if (command === 'reorder') assert.deepEqual(exercises, [other, f.exercise]);
    if (command === 'swap') assert.equal(exercises[0].id, 'extra');
    if (command === 'add' || command === 'warmup') {
      assert.equal(rows.length, original.length + 1);
      assert.equal(rows[command === 'add' ? original.length : 1].completed, false);
    }
    if (command === 'addExercise' || command === 'routine') assert.equal(exercises.length, 3);
  }
});

test('an interruption after a splice restores members in place without attempting the writer', () => {
  const f = fixture();
  const rows = f.exercise.sets;
  const before = [...rows];
  let writes = 0;
  f.io.write = () => { writes++; return accepted(); };
  Object.defineProperty(rows, 'splice', { configurable: true, value(...args) {
    Array.prototype.splice.apply(this, args);
    throw new Error('interrupted after mutation');
  } });
  try { assert.equal(commands.remove(f.controller), false); }
  finally { delete rows.splice; }
  assert.equal(writes, 0);
  assert.equal(f.exercise.sets, rows);
  before.forEach((set, i) => assert.equal(set, rows[i]));
  assert.equal(commands.remove(f.controller), true);
  assert.equal(writes, 1);
});

test('a pending editor refuses Finish and destructive changes but preserves independent saves', () => {
  const f = fixture({ hasPendingEdits: session => !!session });
  assert.equal(f.controller.complete(), false);
  assert.equal(f.controller.replace('Pull'), false);
  for (const key of ['remove','swap','removeExercise','step','reorder']) assertRejected(f, commands[key]);
  assert.equal(f.controller.toggleSetCompleted(0,1), false);
  assert.equal(f.controller.updateSet(1,0,'reps',11), true);
  assert.equal(f.snapshots.length, 1);
  assert.equal(f.first.completed, true);
});

test('failed materialization restores the exact prior goal decision, timestamp and session before later saves', () => {
  for (const action of ['start', 'startProgram', 'replace', 'addExercise', 'repairEmpty', 'loadRoutine']) {
    const prior = { current: { decisionId: 'previous' }, trace: [] };
    const goal = { progressionState: prior, updatedAt: 'original' };
    const f = fixture({ prepareExercise({ exercise }) {
      goal.progressionState = { current: { decisionId: 'uncommitted' } };
      goal.updatedAt = 'changed';
      return exercise;
    } });
    f.state.goals = { strengthGoals: [goal] };
    if (action.startsWith('start')) f.state.activeWorkout = null;
    if (action === 'repairEmpty') f.session.exercises.length = 0;
    const before = structuredClone(f.state), owner = f.state.activeWorkout;
    const args = action === 'startProgram' ? [{ routineVersion: { source: { routineType: 'Pull' },
      exercises: [{ exerciseId: 'extra' }] }, programOrigin: { slotIndex: 1 } }] :
      action === 'repairEmpty' ? [] : [action === 'addExercise' ? 'extra' : 'Pull'];
    let attempted;
    f.io.write = () => {
      attempted = goal.progressionState.current.decisionId;
      return { committed: false };
    };
    assert.ok(!f.controller[action](...args), action);
    assert.equal(attempted, 'uncommitted', action);
    assert.equal(f.state.activeWorkout, owner);
    assert.equal(f.state.goals.strengthGoals[0], goal);
    assert.equal(goal.progressionState, prior, action);
    assert.deepEqual(f.state, before);
    f.io.write = accepted;
    if (owner) f.controller.discard();
    else f.controller.start('Push', { loadRoutine: false });
    assert.deepEqual(f.snapshots[0].goals, before.goals);
  }
});
