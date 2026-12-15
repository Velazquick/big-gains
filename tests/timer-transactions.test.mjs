import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const window = {};
runInNewContext(readFileSync(new URL('../timer-controller.js', import.meta.url), 'utf8'), { window });

const deadline = 91000;
const accept = () => ({ committed: true });
const failures = {
  refusal: () => ({ committed: false }),
  missing: () => undefined,
  exception: () => { throw new DOMException('Synthetic quota', 'QuotaExceededError'); }
};

function fixture() {
  const f = {
    state: { activeWorkout: { id: 'session' }, restTimerEndsAt: deadline, timerPreferences: { sound: true, vibration: true } },
    clock: 1000, write: accept, attempts: [], saved: [], effects: [], ticks: [], stopped: []
  };
  function effect(name) {
    f.effects.push(name);
    if (name === f.broken) throw new Error(name);
  }
  const events = {}, body = { dataset: {} };
  const elements = {
    timerCard: { dataset: {}, classList: { add() {}, remove() {} } },
    timerSkip: { addEventListener() {} }, timerFeedbackStatus: {}, timerDisplay: {},
    timerCompletionAudio: {
      volume: 1, pause() {},
      addEventListener(name, fn) { this[name] = fn; },
      removeEventListener(name) { delete this[name]; },
      play() { effect('audio'); this.playing(); return Promise.resolve(); }
    }
  };
  f.audio = elements.timerCompletionAudio;
  f.timer = window.BigGainsTimerController.create({
    getState: () => f.state, getActiveWorkout: () => f.state.activeWorkout,
    persist() {
      f.attempts.push(f.state.restTimerEndsAt);
      const result = f.write();
      if (result?.committed) f.saved.push(structuredClone(f.state));
      return result;
    },
    setPetState(value) {
      if (value === 'ready') effect('pet');
      body.dataset.workoutPetState = value;
    },
    getElement: id => elements[id] || null, resolveRestDuration: () => 90,
    formatTime(seconds) {
      if (f.broken === 'display') throw Error('display');
      return String(seconds);
    },
    documentTarget: { body, addEventListener() {} },
    windowTarget: { addEventListener(name, fn) { events[name] = fn; } },
    navigatorTarget: { vibrate() { effect('vibration'); return true; } },
    now: () => f.clock, warn() {},
    // Retain even cancelled callbacks to simulate one already queued by the browser.
    scheduleInterval: fn => f.ticks.push(fn), cancelInterval: id => f.stopped.push(id),
    scheduleTimeout: () => 1, cancelTimeout() {}
  });
  f.timer.initialize();
  f.timer.reconcile();
  f.focus = () => events.focus();
  f.tick = f.ticks[0];
  return f;
}

for (const [name, fail] of Object.entries(failures)) {
  test('expiry ' + name + ' preserves the exact deadline until one successful retry', () => {
    const f = fixture();
    f.write = fail;
    f.clock = deadline;
    f.tick();
    const status = f.timer.getStatus();
    assert.equal(status.lifecycle, 'elapsed');
    assert.equal(status.remainingSeconds, 0);
    assert.equal(status.feedbackPending, false);
    assert.equal(status.lastAnnouncedCompletionKey, null);
    assert.equal(f.state.restTimerEndsAt, deadline);
    assert.equal(status.deadline, deadline);
    f.write = accept;
    f.tick();
    assert.deepEqual(f.attempts, [null]);
    assert.deepEqual([f.saved, f.effects], [[], []]);

    if (name === 'refusal') f.focus();
    else f.timer.reconcile();
    assert.equal(f.timer.getStatus().lifecycle, 'ready');
    assert.equal(f.state.restTimerEndsAt, null);
    f.tick();
    f.focus();
    f.timer.reconcile();
    assert.deepEqual(f.attempts, [null, null]);
    assert.deepEqual(f.saved.map(s => s.restTimerEndsAt), [null]);
    assert.deepEqual(f.effects, ['pet', 'vibration']);
  });

  for (const action of ['skip', 'preset']) {
    test(action + ' ' + name + ' keeps the original running callback and rest duration', () => {
      const f = fixture(), before = f.timer.getStatus(), stops = f.stopped.length;
      f.write = fail;
      assert.equal(action === 'skip' ? f.timer.skip() : f.timer.selectPreset(180), false);
      assert.deepEqual(f.attempts, [action === 'skip' ? null : 181000]);
      assert.equal(f.state.restTimerEndsAt, deadline);
      assert.deepEqual(f.timer.getStatus(), before);
      assert.equal(f.stopped.length, stops);
      assert.equal(f.ticks.length, 1);
      f.clock += 2000;
      f.tick();
      assert.equal(f.timer.getStatus().remainingSeconds, 88);
      assert.deepEqual([f.saved, f.effects], [[], []]);
    });
  }
}

for (const owner of ['profile state', 'active workout']) {
  test('old tick cannot expire a replacement ' + owner + ' with equal ID and deadline', () => {
    const f = fixture();
    if (owner === 'profile state') f.state = { ...f.state };
    else f.state.activeWorkout = { ...f.state.activeWorkout };
    f.clock = deadline;
    f.tick();
    assert.equal(f.state.restTimerEndsAt, deadline);
    assert.deepEqual([f.attempts, f.effects], [[], []]);
  });
}

for (const broken of ['pet', 'audio', 'vibration']) {
  test('expiry remains committed when ' + broken + ' feedback throws', async () => {
    const f = fixture();
    assert.equal((await f.timer.feedback.verifyFromGesture({ isTrusted: true })).ok, true);
    f.effects.length = 0;
    f.broken = broken;
    f.clock = deadline;
    f.tick();
    assert.equal(f.effects.filter(value => value === broken).length, 1);
    assert.equal(f.state.restTimerEndsAt, null);
    f.tick();
    f.focus();
    assert.deepEqual(f.attempts, [null]);
    assert.deepEqual(f.saved.map(s => s.restTimerEndsAt), [null]);
    assert.equal(f.effects.filter(value => value === broken).length, 1);
  });
}

test('pending expiry owns zero despite clock rollback and cannot leak a failed one-shot', () => {
  const f = fixture();
  f.clock = deadline;
  f.write = failures.refusal;
  f.tick();
  f.clock -= 2000;
  assert.equal(f.timer.selectPreset(60), false);
  assert.equal(f.timer.getStatus().oneShotOverrideSeconds, null);
  assert.equal(f.timer.getStatus().remainingSeconds, 0);
  assert.equal(f.timer.getStatus().tickerActive, false);
  f.write = accept;
  assert.equal(f.timer.selectPreset(60), true);
  assert.equal(f.timer.getStatus().oneShotOverrideSeconds, 60);
  assert.equal(f.timer.getStatus().lifecycle, 'ready');
  assert.equal(f.timer.getStatus().feedbackPending, true);
  assert.deepEqual(f.effects, ['pet','vibration']);
  assert.deepEqual(f.saved.map(s => s.restTimerEndsAt), [null]);
});

test('a committed replacement owns feedback even if the previous identity and deadline recur', () => {
  const f = fixture();
  f.clock = deadline;
  f.tick();
  f.timer.deactivate();
  f.state = { ...f.state, activeWorkout: { ...f.state.activeWorkout }, restTimerEndsAt: deadline };
  f.write = failures.refusal;
  f.focus();
  assert.equal(f.timer.getStatus().lifecycle, 'elapsed');
  f.write = accept;
  f.focus();
  f.focus();
  assert.equal(f.timer.getStatus().lifecycle, 'ready');
  assert.deepEqual(f.effects, ['pet','vibration','pet','vibration']);
  assert.deepEqual(f.saved.map(s => s.restTimerEndsAt), [null,null]);
});

test('a display exception cannot strand a saved preset or undo expiry', () => {
  const f = fixture();
  f.broken = 'display';
  assert.throws(() => f.timer.selectPreset(30), /display/);
  const status = f.timer.getStatus();
  assert.equal(status.deadline, 31000);
  assert.equal(status.tickerActive, true);
  f.clock = status.deadline;
  f.ticks.at(-1)();
  f.broken = null;
  f.focus();
  assert.equal(f.timer.getStatus().lifecycle, 'idle');
  assert.deepEqual(f.saved.map(s => s.restTimerEndsAt), [31000,null]);
  assert.deepEqual(f.effects, ['pet','vibration']);
});

test('a new accepted rest with a repeated wall-clock deadline owns one fresh completion', () => {
  const f = fixture();
  f.clock = deadline;
  f.tick();
  const key = f.timer.getStatus().lastAnnouncedCompletionKey;
  f.clock -= 90000;
  f.write = failures.refusal;
  assert.equal(f.timer.start(0), false);
  assert.equal(f.timer.getStatus().lastAnnouncedCompletionKey, key);
  f.write = accept;
  assert.equal(f.timer.start(0), 90);
  assert.equal(f.timer.getStatus().deadline, deadline);
  f.clock = deadline;
  assert.equal(f.tick(), false);
  f.ticks.at(-1)();
  f.focus();
  assert.equal(f.timer.getStatus().lifecycle, 'ready');
  assert.deepEqual(f.effects, ['pet','vibration','pet','vibration']);
  assert.deepEqual(f.saved.map(s => s.restTimerEndsAt), [null,deadline,null]);
});

test('a retired quiet arm cannot pause playback for the new owner', async () => {
  const f = fixture(), listeners = new Set();
  let pauses = 0;
  Object.assign(f.audio, {
    play: () => Promise.resolve(), pause: () => { pauses++; },
    addEventListener: (_, listener) => listeners.add(listener),
    removeEventListener: (_, listener) => listeners.delete(listener)
  });
  const old = f.timer.feedback.armFromGesture({isTrusted:true});
  const stale = [...listeners][0];
  f.timer.deactivate();
  const next = f.timer.feedback.verifyFromGesture({isTrusted:true});
  const before = pauses;
  stale();
  for (const notify of listeners) notify();
  assert.equal((await old).ok, false);
  assert.equal((await next).ok, true);
  assert.equal(pauses, before);
  assert.equal(f.audio.volume, 1);
  assert.equal(listeners.size, 0);
});
