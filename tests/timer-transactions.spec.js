import { test, expect } from '@playwright/test';
import { installLocalStorageFixture, readStoredJson, STORAGE_KEYS } from './fixtures/local-storage.js';
import { openApp, reloadApp, waitForControlledAppShell, waitForAppRuntime } from './helpers/app.js';
import { createServer, get } from 'node:http';

async function openTimer(page) {
  await installLocalStorageFixture(page, 'activeWorkoutWithExercises');
  await openApp(page);
}

test('rejected Skip and duration cannot leak into a background snapshot', async ({ page }) => {
  await openTimer(page);
  const result = await page.evaluate(() => {
    const t = workoutTimerController, owner = active;
    t.start(0);
    const deadline = state.restTimerEndsAt;
    const initial = JSON.parse(localStorage.getItem(ACCOUNT.storageKey));
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === ACCOUNT.storageKey) throw new DOMException('Synthetic', 'QuotaExceededError');
      return original.call(this, key, value);
    };
    const outcomes = [];
    try {
      for (const attempt of [() => t.selectPreset(30), () => t.skip(), () => t.skip()]) {
        try { outcomes.push(attempt()); } catch { outcomes.push('threw'); }
      }
    } finally { Storage.prototype.setItem = original; }
    window.dispatchEvent(new Event('pagehide'));
    const after = JSON.parse(localStorage.getItem(ACCOUNT.storageKey));
    return { outcomes, deadline, initial: initial.restTimerEndsAt, saved: after.restTimerEndsAt,
      same: owner === active && JSON.stringify(initial.activeWorkout) === JSON.stringify(after.activeWorkout),
      status: t.getStatus(), disabled: document.querySelector('#timerSkip').disabled };
  });
  expect(result.outcomes).toEqual([false, false, false]);
  expect(result.saved).toBe(result.deadline);
  expect(result.initial).toBe(result.deadline);
  expect(result).toMatchObject({same:true, disabled:false, status:{tickerActive:true, deadline:result.deadline}});
  await expect(page.locator('#timerSaveError')).toContainText(/storage/i);
  await expect(page.locator('#timerSaveError')).toBeInViewport();
  await page.locator('#timerSkip').click();
  expect((await readStoredJson(page, STORAGE_KEYS.jorge)).restTimerEndsAt).toBeNull();
  await expect(page.locator('#timerSaveError')).toBeHidden();
});

test('elapsed rest stays at zero on refusal and only an accepted retry announces completion', async ({ page }) => {
  await openTimer(page);
  const before = await page.evaluate(() => {
    const t = workoutTimerController;
    window.__buzzes = 0;
    Object.defineProperty(navigator, 'vibrate', {configurable:true, value:()=>{ window.__buzzes++; return true; }});
    state.restTimerEndsAt = Date.now() - 100;
    saveState();
    const stored = localStorage.getItem(ACCOUNT.storageKey);
    const real = saveState;
    let attempts = 0;
    saveState = () => { attempts++; return {committed:false}; };
    try {
      t.reconcile();
      window.dispatchEvent(new Event('focus'));
      t.selectPreset(60);
    } finally { saveState = real; }
    return { attempts, deadline: JSON.parse(stored).restTimerEndsAt,
      same: stored === localStorage.getItem(ACCOUNT.storageKey), status: t.getStatus(), buzzes: window.__buzzes };
  });
  expect(before.attempts).toBe(3);
  expect(before).toMatchObject({same:true, buzzes:0, status:{
    deadline:before.deadline, lifecycle:'elapsed', remainingSeconds:0, tickerActive:false,
    oneShotOverrideSeconds:null, lastAnnouncedCompletionKey:null, feedbackPending:false
  }});
  await expect(page.locator('#timerDisplay')).toHaveText('00:00');
  await expect(page.locator('#timerSkip')).toBeDisabled();
  await expect(page.locator('#timerRetry')).toBeVisible();
  await expect(page.locator('#timerSaveError')).toBeInViewport();
  await page.locator('#timerRetry').click();
  const final = await page.evaluate(() => {
    const key = workoutTimerController.getStatus().lastAnnouncedCompletionKey;
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('pageshow'));
    return {key, after:workoutTimerController.getStatus().lastAnnouncedCompletionKey, buzzes:window.__buzzes};
  });
  expect(final.key).toContain(String(before.deadline));
  expect(final.after).toBe(final.key);
  expect(final.buzzes).toBe(1);
  await expect(page.locator('#timerRetry')).toBeHidden();
  expect((await readStoredJson(page, STORAGE_KEYS.jorge)).restTimerEndsAt).toBeNull();
});

test('both Settings checkboxes and workout toggles restore accepted preferences on refusal', async ({ page }) => {
  await openTimer(page);
  const result = await page.evaluate(() => {
    const previous = state.timerPreferences;
    Object.defineProperty(navigator, 'vibrate', {configurable:true, value:()=>true});
    workoutTimerController.renderPreferences();
    const real = saveState;
    let attempts = 0;
    saveState = () => { attempts++; return {committed:false}; };
    const read = id => document.getElementById(id);
    const samples = [];
    try {
      for (const name of ['Sound','Vibration']) {
        const setting = read('settingsTimer'+name), toggle = read('timer'+name+'Toggle');
        for (const control of [setting,toggle]) {
          control.click();
          samples.push([setting.checked,toggle.getAttribute('aria-pressed'),state.timerPreferences[name.toLowerCase()]]);
        }
      }
    } finally { saveState = real; }
    saveState();
    return {same:state.timerPreferences===previous, samples, attempts,
      message:read('settingsTimerError')?.textContent,
      saved:JSON.parse(localStorage.getItem(ACCOUNT.storageKey)).timerPreferences};
  });
  expect(result.attempts).toBe(4);
  expect(result.same).toBe(true);
  expect(result.samples).toEqual(Array(4).fill([true,'true',true]));
  expect(result.saved).toEqual({sound:true,vibration:true});
  expect(result.message).toMatch(/storage/i);
  await page.locator('#settingsTimerSound').evaluate(el=>el.click());
  expect((await readStoredJson(page, STORAGE_KEYS.jorge)).timerPreferences.sound).toBe(false);
  await expect(page.locator('#timerSoundToggle')).toHaveAttribute('aria-pressed','false');
});

test('a new workout cannot inherit an orphaned deadline', async ({page}) => {
  await installLocalStorageFixture(page,'blankJorge');
  await openApp(page);
  const result = await page.evaluate(() => {
    const orphan = Date.now()+60000;
    state.restTimerEndsAt = orphan;
    saveState();
    const real = commitState;
    commitState = () => ({committed:false});
    try { workoutSessionController.start('Push'); } finally { commitState = real; }
    const retained = !active && state.restTimerEndsAt === orphan;
    workoutSessionController.start('Push');
    const stored = JSON.parse(localStorage.getItem(ACCOUNT.storageKey));
    return {retained, stored:stored.restTimerEndsAt, live:state.restTimerEndsAt, running:workoutTimerController.getStatus().tickerActive};
  });
  expect(result).toEqual({retained:true,stored:null,live:null,running:false});
});

test('offline relaunch recovers a rejected expiry once from its original deadline', async ({ page, baseURL }) => {
  await page.addInitScript(() => {
    window.__feedback = 0;
    Object.defineProperty(navigator, 'vibrate', { configurable:true, value:()=>{ window.__feedback++; return true; } });
  });
  // Use the socket failure boundary from custom-domain-transition.spec.js.
  // No server response can supply the app or any asset on either relaunch.
  const port = new URL(baseURL).port;
  let offline = false;
  const server = createServer((request, response) => {
    if (offline) { request.socket.destroy(); return; }
    get({hostname:'127.0.0.1', port, path:request.url}, upstream => {
      response.writeHead(upstream.statusCode, upstream.headers);
      upstream.pipe(response);
    }).on('error', () => response.destroy());
  });
  // HEAD bypasses the GET-only service worker. Require a reachable origin
  // first and a network rejection during both offline launches.
  const origin = () => page.evaluate(async () => {
    try { return (await fetch('/index.html', {method:'HEAD',cache:'no-store'})).status; }
    catch (error) { return error.name; }
  });
  await installLocalStorageFixture(page, 'activeWorkoutWithExercises');
  await new Promise((resolve,reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve));
  page.once('close', () => { server.close(); server.closeAllConnections(); });
  await page.goto('http://127.0.0.1:' + server.address().port + '/');
  await waitForAppRuntime(page);
  await waitForControlledAppShell(page);
  expect(await origin()).toBe(200);
  offline = true;
  server.closeAllConnections();
  expect(await origin()).toBe('TypeError');
  const result = await page.evaluate(() => {
    state.restTimerEndsAt = Date.now()-500;
    saveState();
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key,value) {
      if (key === ACCOUNT.storageKey && JSON.parse(value).restTimerEndsAt === null)
        throw new DOMException('Synthetic quota', 'QuotaExceededError');
      return original.call(this,key,value);
    };
    workoutTimerController.reconcile();
    window.dispatchEvent(new Event('focus'));
    return {owner:active.id, deadline:state.restTimerEndsAt, feedback:window.__feedback,
      stored:JSON.parse(localStorage.getItem(ACCOUNT.storageKey)).restTimerEndsAt};
  });
  expect(result.deadline).toBeGreaterThan(0);
  expect(result.stored).toBe(result.deadline);
  expect(result.feedback).toBe(0);
  await reloadApp(page);
  expect(await origin()).toBe('TypeError');
  expect(await page.evaluate(() => {
    window.dispatchEvent(new Event('focus'));
    return [active.id,window.__feedback,workoutTimerController.getStatus().lastAnnouncedCompletionKey];
  })).toEqual([result.owner,1,result.owner+':'+result.deadline]);
  expect((await readStoredJson(page, STORAGE_KEYS.jorge)).restTimerEndsAt).toBeNull();
  await reloadApp(page);
  expect(await origin()).toBe('TypeError');
  expect(await page.evaluate(()=>[window.__feedback,state.restTimerEndsAt])).toEqual([0,null]);
});

test('changed owner bytes prevent Skip, preference mutation and stale completion', async ({page}) => {
  await openTimer(page);
  const result = await page.evaluate(() => {
    const t = workoutTimerController;
    t.start(0);
    const deadline = state.restTimerEndsAt;
    const other = JSON.parse(localStorage.getItem(ACCOUNT.storageKey));
    other.activeWorkout.id = 'another-owner';
    other.restTimerEndsAt = deadline + 90000;
    const bytes = JSON.stringify(other);
    localStorage.setItem(ACCOUNT.storageKey,bytes);
    const skip = t.skip();
    document.querySelector('#settingsTimerSound').click();
    const original = Date.now;
    try {
      Date.now = () => deadline+1;
      t.reconcile();
      window.dispatchEvent(new Event('focus'));
    } finally { Date.now = original; }
    return {skip, unchanged:localStorage.getItem(ACCOUNT.storageKey) === bytes,
      sound:state.timerPreferences.sound, deadline, status:t.getStatus()};
  });
  expect(result).toMatchObject({skip:false,unchanged:true,sound:true,
    status:{lifecycle:'elapsed',remainingSeconds:0,deadline:result.deadline,
      tickerActive:false,lastAnnouncedCompletionKey:null}});
  await expect(page.locator('#timerSaveError')).toContainText(/reopen/i);
});

test('a rejected second write keeps the completed set, original rest and unrelated facts', async ({page}) => {
  await openTimer(page);
  const result = await page.evaluate(async () => {
    const t = workoutTimerController;
    t.start(0);
    const deadline = state.restTimerEndsAt, owner = active;
    // Let the initial accepted start dispatch its own queued capture before
    // counting the distinct set, failed timer write and Skip below.
    await Promise.resolve();
    const original = saveState;
    const backups = [];
    window.BigGainsCloudSync = { captureLocalSnapshot() {
      backups.push(JSON.parse(localStorage.getItem(ACCOUNT.storageKey)).restTimerEndsAt);
      return Promise.reject(new Error('Synthetic sync failure'));
    }};
    let calls = 0, accepted;
    // The workout writer captured saveState during boot. Only timer start uses this live port.
    saveState = () => { calls++; return {committed:false}; };
    try { accepted = workoutSessionController.toggleSetCompleted(0,1); }
    finally { saveState = original; }
    await Promise.resolve();
    const retained = t.getStatus();
    const saved = JSON.parse(localStorage.getItem(ACCOUNT.storageKey));
    const skipped = t.skip();
    await Promise.resolve();
    return {accepted, skipped, deadline, calls, retained, backups, same:active===owner,
      saved:saved.restTimerEndsAt, completed:saved.activeWorkout.exercises[0].sets[1].completed};
  });
  expect(result).toMatchObject({accepted:true, skipped:true, calls:1, completed:true, same:true,
    saved:result.deadline, retained:{deadline:result.deadline, tickerActive:true}});
  expect(result.backups).toEqual([result.deadline,null]);
  expect((await readStoredJson(page, STORAGE_KEYS.jorge)).restTimerEndsAt).toBeNull();
});

async function openTransitionTimer(page) {
  await openTimer(page);
  await page.evaluate(() => {
    const t = workoutTimerController;
    const raw = () => localStorage.getItem(ACCOUNT.storageKey);
    window.__startObservedRest = (start = () => t.start(0)) => {
      const native = window.setInterval;
      let tick;
      try {
        window.setInterval = (callback, ms, ...args) => {
          if (ms === 1000) tick = callback;
          return native(callback, ms, ...args);
        };
        if (!start() || !tick || !t.getStatus().tickerActive) throw Error('Rest did not start');
      } finally { window.setInterval = native; }
      return { owner: active, tick, deadline: state.restTimerEndsAt, bytes: raw() };
    };
    window.__refuseSessionWrite = (rest, transition) => {
      // Session persistence captured saveState at startup. Fault the commit it calls.
      const original = commitState;
      let attempts = 0, result;
      try {
        commitState = () => { attempts++; return { committed: false }; };
        result = transition();
      } finally { commitState = original; }
      const ticked = rest.tick();
      const status = t.getStatus();
      return {
        result, attempts, ticked,
        same: active === rest.owner && rest.bytes === raw(),
        intact: status.deadline === rest.deadline && rest.deadline === JSON.parse(rest.bytes).restTimerEndsAt,
        running: status.lifecycle === 'running' && status.tickerActive,
        disabled: document.getElementById('timerSkip').disabled
      };
    };
  });
}

const refusedLiveTransition = {
  result: false, attempts: 1, ticked: true, same: true, intact: true, running: true, disabled: false
};

test('rejected replacement and discard preserve the live tick until each transition commits', async ({ page }) => {
  await openTransitionTimer(page);
  const result = await page.evaluate(() => {
    const w = workoutSessionController, t = workoutTimerController;
    const raw = () => localStorage.getItem(ACCOUNT.storageKey);
    const a = window.__startObservedRest();
    const replace = () => w.replace('Pull', { scroll: false });
    const rejectedReplace = window.__refuseSessionWrite(a, replace);
    const next = replace();
    const saved = JSON.parse(raw());
    const replaced = next === active && active.id !== a.owner.id && saved.activeWorkout.id === active.id
      && saved.restTimerEndsAt === null && !t.getStatus().tickerActive && t.getStatus().deadline === null;

    const b = window.__startObservedRest();
    const staleA = a.tick();
    const rejectedDiscard = window.__refuseSessionWrite(b, () => w.discard());
    const discarded = w.discard();
    const ended = raw();
    const staleB = b.tick();
    return { rejectedReplace, replaced, staleA, rejectedDiscard, discarded, staleB,
      unchanged: ended === raw(), status: t.getStatus() };
  });
  expect(result).toMatchObject({
    rejectedReplace: refusedLiveTransition, replaced: true, staleA: false,
    rejectedDiscard: refusedLiveTransition, discarded: true, staleB: false, unchanged: true,
    status: { activeWorkoutId: null, deadline: null, tickerActive: false, feedbackPending: false }
  });
  expect(await readStoredJson(page, STORAGE_KEYS.jorge)).toMatchObject({
    activeWorkout: null, restTimerEndsAt: null, workouts: []
  });
});

test('Finish preserves a running rest on refusal and supersedes an uncommitted expiry on success', async ({ page }) => {
  await openTransitionTimer(page);
  const result = await page.evaluate(() => {
    const w = workoutSessionController, t = workoutTimerController;
    const a = window.__startObservedRest(() => w.toggleSetCompleted(0, 1));
    const rejected = window.__refuseSessionWrite(a, () => w.complete());
    const nativeNow = Date.now, original = saveState;
    let attempts = 0;
    try {
      Date.now = () => a.deadline + 1;
      saveState = () => { attempts++; return { committed: false }; };
      a.tick();
      saveState = original;
      const pending = t.getStatus();
      const retry = !!document.getElementById('timerRetry')?.getClientRects().length;
      const retained = active === a.owner && localStorage.getItem(ACCOUNT.storageKey) === a.bytes;
      const finished = w.complete();
      const saved = localStorage.getItem(ACCOUNT.storageKey);
      const stale = a.tick();
      window.dispatchEvent(new Event('focus'));
      return { rejected, attempts, retained, retry, pending, deadline: a.deadline, id: a.owner.id,
        finished, stale, unchanged: saved === localStorage.getItem(ACCOUNT.storageKey), status: t.getStatus() };
    } finally { Date.now = nativeNow; saveState = original; }
  });
  expect(result).toMatchObject({
    rejected: refusedLiveTransition, attempts: 1, retained: true, retry: true,
    pending: { lifecycle: 'elapsed', deadline: result.deadline, tickerActive: false,
      feedbackPending: false, lastAnnouncedCompletionKey: null },
    finished: true, stale: false, unchanged: true,
    status: { deadline: null, tickerActive: false, feedbackPending: false, lastAnnouncedCompletionKey: null }
  });
  await expect(page.locator('#timerRetry')).toBeHidden();
  expect(await readStoredJson(page, STORAGE_KEYS.jorge)).toMatchObject({
    activeWorkout: null, restTimerEndsAt: null,
    workouts: [{ id: result.id, exercises: [{ sets: [{ id: 'active-working-1', completed: true }] }] }]
  });
});

test('same-ID backup with the same deadline retires the old tick before a failed render', async ({ page }) => {
  await openTransitionTimer(page);
  await page.evaluate(() => { window.__restForImport = window.__startObservedRest(); });
  await page.waitForFunction(() => !window.BigGainsCloudSync?.status?.().capturePending);
  const result = await page.evaluate(async () => {
    const a = window.__restForImport;
    const incoming = JSON.parse(a.bytes);
    incoming.activeWorkout.exercises[0].sets[1].weight = 117;
    const input = document.getElementById('importData');
    const transfer = new DataTransfer();
    transfer.items.add(new File([JSON.stringify(incoming)], 'synthetic.json', { type: 'application/json' }));
    input.files = transfer.files;
    const original = renderAll, notify = window.alert, nativeNow = Date.now;
    let renders = 0;
    try {
      renderAll = () => { renders++; throw Error('Synthetic post-commit render failure'); };
      const message = await new Promise(resolve => {
        window.alert = resolve;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      const saved = localStorage.getItem(ACCOUNT.storageKey);
      Date.now = () => a.deadline + 1;
      const stale = a.tick();
      return { message, renders, stale, replaced: active !== a.owner && active.id === a.owner.id,
        deadline: a.deadline, current: state.restTimerEndsAt, weight: active.exercises[0].sets[1].weight,
        unchanged: saved === localStorage.getItem(ACCOUNT.storageKey), status: workoutTimerController.getStatus() };
    } finally { renderAll = original; window.alert = notify; Date.now = nativeNow; }
  });
  expect(result).toMatchObject({
    message: 'Backup restored for Jorge.', renders: 1, stale: false, replaced: true,
    current: result.deadline, weight: 117, unchanged: true,
    status: { feedbackPending: false, lastAnnouncedCompletionKey: null, tickerActive: true }
  });
  const stored = await readStoredJson(page, STORAGE_KEYS.jorge);
  expect(stored.restTimerEndsAt).toBe(result.deadline);
  expect(stored.activeWorkout.exercises[0].sets[1].weight).toBe(117);
});

test('concealment suspends ownership until an authorized profile render', async ({page}) => {
  await openTransitionTimer(page);
  const result = await page.evaluate(() => {
    const a = window.__startObservedRest();
    const token = BigGainsBootGate.beginTransition('auth-sign-out');
    const native = Date.now;
    try {
      Date.now = () => a.deadline + 1;
      const stale = a.tick();
      window.dispatchEvent(new Event('focus'));
      const before = workoutTimerController.getStatus();
      const same = a.bytes === localStorage.getItem(ACCOUNT.storageKey);
      const restored = BigGainsBootGate.restore(token);
      const after = workoutTimerController.getStatus();
      return {same, stale, restored, before, after, deadline:a.deadline};
    } finally { Date.now = native; }
  });
  expect(result).toMatchObject({same:true,stale:false,restored:true,
    before:{deadline:result.deadline,tickerActive:false,lastAnnouncedCompletionKey:null},
    after:{deadline:null,lifecycle:'ready',tickerActive:false}});
  expect(result.after.lastAnnouncedCompletionKey).toContain(String(result.deadline));
  expect((await readStoredJson(page, STORAGE_KEYS.jorge)).restTimerEndsAt).toBeNull();
});

test('a late playback rejection cannot disable a subsequently saved Sound off', async ({page}) => {
  await openTimer(page);
  await page.evaluate(() => {
    workoutTimerController.start(0);
    const audio = document.getElementById('timerCompletionAudio');
    audio.play = () => new Promise((resolve,reject) => { window.__lateFailure = reject; });
    const button = document.getElementById('timerSoundToggle');
    button.click();
    button.addEventListener('click', () => {
      // Turn Sound off synchronously after the trusted verification attempt.
      button.click();
      window.__lateFailure(new Error('stale playback'));
    }, {once:true});
  });
  await page.locator('#timerSoundToggle').click();
  await expect(page.locator('#timerSoundToggle')).toBeEnabled();
  await expect(page.locator('#timerSoundToggle')).toHaveAttribute('aria-pressed','false');
  await expect(page.locator('#timerFeedbackStatus')).toHaveText('Sound off. Visual feedback stays on.');
  expect((await readStoredJson(page, STORAGE_KEYS.jorge)).timerPreferences.sound).toBe(false);
});

test('retired back-forward cache pages cannot expire or alter the saved timer', async ({page}) => {
  await openTransitionTimer(page);
  const result = await page.evaluate(() => {
    const a = window.__startObservedRest();
    const native = Date.now;
    try {
      window.dispatchEvent(new PageTransitionEvent('pagehide', {persisted:true}));
      Date.now = () => a.deadline+1;
      const stale = a.tick();
      window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted:true}));
      window.dispatchEvent(new Event('focus'));
      return { writer:bigGainsStatePersistence.writerStatus(), stale,
        unchanged:a.bytes===localStorage.getItem(ACCOUNT.storageKey),
        deadline:a.deadline, status:workoutTimerController.getStatus() };
    } finally { Date.now = native; }
  });
  expect(result).toMatchObject({writer:'retired',stale:false,unchanged:true,
    status:{deadline:result.deadline,tickerActive:false,feedbackPending:false,lastAnnouncedCompletionKey:null}});
});
