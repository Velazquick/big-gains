import { expect, test } from '@playwright/test';
import { blankState, completedWorkout, readStoredJson, STORAGE_KEYS } from './fixtures/local-storage.js';
import { jorgeState, openApp, switchProfile } from './helpers/app.js';

async function openStaleWorkout(page) {
  const workout = completedWorkout({ id: 'utility-active' });
  delete workout.completedAt;
  delete workout.durationSeconds;
  workout.exercises[0].sets.push({ id: 'next-set', weight: 100, reps: 10, completed: false, warmup: false });
  workout.focusedExerciseId = workout.exercises[0].id;
  await page.addInitScript(({ keys, jorge, alexa, workout }) => {
    if (localStorage.getItem(keys.jorge)) return;
    workout.startedAt = new Date(Date.now() - 7 * 3600000).toISOString();
    localStorage.setItem(keys.activeProfile, 'jorge');
    localStorage.setItem(keys.jorge, JSON.stringify({ ...jorge, activeWorkout: workout }));
    // Deliberately reuse the same session ID under a different profile.
    localStorage.setItem(keys.alexa, JSON.stringify({ ...alexa, activeWorkout: { ...workout, type: 'PilatesPull' } }));
  }, { keys: STORAGE_KEYS, jorge: blankState('jorge'), alexa: blankState('alexa'), workout });
  await openApp(page);
  return page.locator('#staleWorkoutDiscard');
}

test('a workout-clock refresh during the second trusted Discard press preserves the click', async ({ page }, info) => {
  const button = await openStaleWorkout(page);
  const before = await jorgeState(page);
  expect(before.restTimerEndsAt).toBeNull();
  await button.click();
  await expect(button).toHaveAccessibleName('Tap again to discard');
  expect(await jorgeState(page)).toEqual(before);
  await button.evaluate(target => {
    const observed = window.discardPress = { events: [], writes: 0 };
    for (const name of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      document.addEventListener(name, event => {
        if (event.target !== target) return;
        observed.events.push([name, event.isTrusted]);
        if (name !== 'mousedown') return;
        // The real clock handler runs while the pointer is down. Leave the
        // native interval, activation, confirmation and profile writer intact.
        const text = target.firstChild;
        renderWorkoutClock();
        observed.replaced = text !== target.firstChild;
        observed.label = target.textContent;
        observed.enabled = !target.disabled;
      }, true);
    }
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, raw) {
      const result = original.apply(this, arguments);
      if (key === ACCOUNT.storageKey && JSON.parse(raw).activeWorkout === null) observed.writes++;
      return result;
    };
  });
  await button.click();
  const observed = await page.evaluate(() => window.discardPress);
  const after = await jorgeState(page);
  await info.attach('discard-press.json', {
    body: JSON.stringify({ ...observed, retained: after.activeWorkout?.id ?? null }), contentType: 'application/json'
  });
  expect(observed).toEqual({
    label: 'Tap again to discard', enabled: true, replaced: false, writes: 1,
    events: ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].map(name => [name, true])
  });
  expect(after.activeWorkout).toBeNull();
  expect(after.workouts).toEqual(before.workouts);
  expect(after.programCapture).toEqual(before.programCapture);
  expect(after.restTimerEndsAt).toBeNull();
});

test('keyboard confirmation expires and requires two fresh activations', async ({ page }) => {
  const button = await openStaleWorkout(page);
  const initial = await jorgeState(page);
  await button.press('Enter');
  await expect(button).toBeFocused();
  await expect(button).toHaveAccessibleName('Tap again to discard');
  await page.evaluate(() => {
    const actual = Date.now;
    Date.now = () => actual() + 2501;
    renderWorkoutClock();
  });
  await expect(button).toHaveAccessibleName('Discard workout');
  await button.press('Space');
  await expect(button).toHaveAccessibleName('Tap again to discard');
  expect(await jorgeState(page)).toEqual(initial);
  await button.press('Enter');
  expect((await jorgeState(page)).activeWorkout).toBeNull();
});

test('recovery becoming unsafe during the confirming press prevents discard', async ({ page }) => {
  const button = await openStaleWorkout(page);
  const initial = await jorgeState(page);
  await button.click();
  await expect(button).toHaveAccessibleName('Tap again to discard');
  await button.evaluate(target => {
    target.addEventListener('mousedown', () => {
      window.BigGainsManagedProfileRecovery = { updateSafety: () => false };
      renderWorkoutClock();
    }, { once: true });
  });
  await button.click();
  await expect(button).toBeDisabled();
  await expect(page.locator('#staleWorkoutGuard')).toBeVisible();
  expect(await jorgeState(page)).toEqual(initial);
});

test('a rejected discard retains the workout, committed rest and unrelated facts', async ({ page }) => {
  const button = await openStaleWorkout(page);
  await page.evaluate(() => {
    workoutTimerController.start(0);
    const original = Storage.prototype.setItem;
    window.discardWrites = 0;
    window.discardOwner = active;
    Storage.prototype.setItem = function (key, raw) {
      if (key === ACCOUNT.storageKey && JSON.parse(raw).activeWorkout === null) {
        window.discardWrites++;
        throw new DOMException('Synthetic quota', 'QuotaExceededError');
      }
      return original.apply(this, arguments);
    };
  });
  const before = await jorgeState(page);
  expect(before.restTimerEndsAt).toBeGreaterThan(0);
  await button.click();
  await button.click();
  expect(await page.evaluate(() => ({
    writes: window.discardWrites, same: active === window.discardOwner,
    deadline: state.restTimerEndsAt, ticking: workoutTimerController.getStatus().tickerActive
  }))).toEqual({ writes: 1, same: true, deadline: before.restTimerEndsAt, ticking: true });
  expect(await jorgeState(page)).toEqual(before);
});

test('newer writer bytes survive a confirmation from the older workout', async ({ page }) => {
  const button = await openStaleWorkout(page);
  await button.click();
  await expect(button).toHaveAccessibleName('Tap again to discard');
  const replacement = await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem(ACCOUNT.storageKey));
    saved.activeWorkout.id = 'newer-owner';
    localStorage.setItem(ACCOUNT.storageKey, JSON.stringify(saved));
    return saved;
  });
  await button.click();
  await expect(page.locator('#heroNote')).toContainText('This action was not saved');
  expect(await jorgeState(page)).toEqual(replacement);
});

test('a matching workout ID on another profile does not inherit a confirmation', async ({ page }) => {
  const button = await openStaleWorkout(page);
  const jorge = await jorgeState(page);
  await button.click();
  await expect(button).toHaveAccessibleName('Tap again to discard');
  await page.locator('#exitWorkoutMode').click();
  await switchProfile(page, 'alexa');
  const alexa = await readStoredJson(page, STORAGE_KEYS.alexa);
  expect(alexa.activeWorkout.id).toBe(jorge.activeWorkout.id);
  await expect(button).toHaveAccessibleName('Discard workout');
  await button.click();
  await expect(button).toHaveAccessibleName('Tap again to discard');
  expect(await readStoredJson(page, STORAGE_KEYS.alexa)).toEqual(alexa);
  await button.click();
  expect((await readStoredJson(page, STORAGE_KEYS.alexa)).activeWorkout).toBeNull();
  expect(await jorgeState(page)).toEqual(jorge);
});
