import { expect, test } from '@playwright/test';
import { blankState, completedWorkout, installLocalStorageFixture, STORAGE_KEYS } from './fixtures/local-storage.js';
import { chooseSession, jorgeState, openApp } from './helpers/app.js';

async function expectFits(page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

test('Today previews a lineup without starting it and offers a separate blank workout', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await installLocalStorageFixture(page, 'completedWorkouts');
  await openApp(page);
  await chooseSession(page, 'Push');
  const before = await jorgeState(page);
  await expect(page.locator('#sessionOverview')).toContainText('movements');
  await expectFits(page);
  await page.locator('#todayLineup').click();
  await expect(page.locator('.train-preview-row').first()).toBeVisible();
  expect((await jorgeState(page)).activeWorkout).toBeFalsy();
  await page.locator('.bottom-nav [data-view="today"]').click();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await page.locator('#todayFreeStart').click();
  await expect(page.locator('#activePanel')).toBeVisible();
  const after = await jorgeState(page);
  expect(after.activeWorkout.exercises).toEqual([]);
  expect(after.workouts).toEqual(before.workouts);
  await expectFits(page);
});

test('recent sessions, calendar and dashboard windows use saved data without changing it', async ({ page }) => {
  await page.setViewportSize({ width: 430, height: 932 });
  const seed = blankState('jorge');
  seed.workouts = [101, 1, 60].map(days => {
    const time = Date.now() - days * 86400000;
    return completedWorkout({
      id: 'workout-' + days,
      exercises: [...completedWorkout().exercises, {
        id: 'barbell-bench-press', name: 'Barbell Bench Press', muscle: 'Chest', equipment: 'Barbell',
        sets: [{ id: 'bench-' + days, weight: 135, reps: 8, warmup: false, completed: true }]
      }],
      startedAt: new Date(time - 2700000).toISOString(),
      completedAt: new Date(time).toISOString()
    });
  });
  await page.addInitScript(({ keys, seed }) => {
    localStorage.setItem(keys.activeProfile, 'jorge');
    localStorage.setItem(keys.jorge, JSON.stringify(seed));
  }, { keys: STORAGE_KEYS, seed });
  await openApp(page);
  const before = await jorgeState(page);
  const recent = page.locator('[data-recent-session]');
  await expect(recent).toHaveCount(2);
  await expect(recent.first()).toHaveAttribute('data-recent-session', 'workout-1');
  await recent.first().click();
  await expect(page.locator('#historyDialog')).toContainText('Seated Machine Chest Press');
  await page.keyboard.press('Escape');
  await page.locator('.bottom-nav [data-view="progress"]').click();
  const sessions = page.locator('.progress-overview-grid strong').first();
  await expect(sessions).toHaveText('1');
  await page.locator('[data-progress-window="90"]').click();
  await expect(sessions).toHaveText('2');
  const movement = page.locator('#progressExerciseSelect');
  await movement.selectOption({ label: 'Seated Machine Chest Press' });
  await expect(page.locator('#progressPreview .progress-chart')).toHaveCount(0);
  await movement.selectOption({ label: 'Barbell Bench Press' });
  await expect(page.locator('#progressPreview .progress-chart')).toBeVisible();
  await page.locator('[data-progress-section="bodyMapSection"]').click();
  await expect(page.locator('#bodyMapSection')).toBeFocused();
  await page.locator('[data-progress-section="trainingWorkloadTitle"]').click();
  await expect(page.locator('#trainingWorkloadTitle')).toBeFocused();
  await page.locator('#progressCalendar').click();
  await expect(page.locator('#historyCalendarPanel')).toBeVisible();
  await expectFits(page);
  expect(await jorgeState(page)).toEqual(before);
});

async function startRest(page) {
  await installLocalStorageFixture(page, 'activeWorkoutWithTwoExercises');
  await openApp(page);
  const card = page.locator('#activeExercises .active-exercise').first();
  await card.getByRole('button', { name: 'Complete Warm-up' }).click();
  await card.getByRole('button', { name: 'Complete Set 1 of 3' }).click();
  await expect(page.locator('#restExpand')).toBeVisible();
}

test('workout header reorders, and expanded and compact rest share the same saved run', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await startRest(page);
  const before = await jorgeState(page);
  await page.locator('#reorderWorkout').click();
  await expect(page.locator('#reorderDialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#reorderWorkout')).toBeFocused();
  await page.locator('#restExpand').click();
  await expect(page.locator('#restDial')).toBeVisible();
  await expect(page.locator('#dialNext')).toContainText('Set 2 of 3');
  await expect(page.locator('#dialTime')).toHaveText(/^[0-9]+:[0-9]{2}$/);
  await page.locator('#restMinimize').click();
  await expect(page.locator('#restDial')).toBeHidden();
  expect(await jorgeState(page)).toEqual(before);
  await page.locator('#restExpand').click();
  const from = Date.now();
  await page.locator('#dialPresets').getByRole('button', { name: '1:00', exact: true }).click();
  const adjusted = await jorgeState(page);
  expect(adjusted.restTimerEndsAt).toBeGreaterThanOrEqual(from + 59500);
  expect(adjusted.restTimerEndsAt).toBeLessThanOrEqual(Date.now() + 60500);
  await page.keyboard.press('Escape');
  await expect(page.locator('#restDial')).toBeHidden();
  expect((await jorgeState(page)).restTimerEndsAt).toEqual(adjusted.restTimerEndsAt);
  await page.locator('#restExpand').click();
  await page.locator('#dialSkip').click();
  await expect(page.locator('#restDial')).toBeHidden();
  const after = await jorgeState(page);
  expect(after.restTimerEndsAt).toBeNull();
  expect(after.activeWorkout).toEqual(before.activeWorkout);
  await expectFits(page);
});

test('a refused skip stays visible inside the dial and retains the workout and deadline', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 560 });
  await startRest(page);
  const before = await jorgeState(page);
  await page.locator('#restExpand').click();
  await page.evaluate(key => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, value) {
      if (k === key) throw new Error('Storage refused');
      write.call(this, k, value);
    };
  }, STORAGE_KEYS.jorge);
  await page.locator('#dialSkip').click();
  await expect(page.locator('#dialError')).toBeVisible();
  await expect(page.locator('#restDial')).toBeVisible();
  expect(await jorgeState(page)).toEqual(before);
  await expectFits(page);
});

test('timer expiry dismisses the expanded dial and preserves the logged set', async ({ page }) => {
  await startRest(page);
  const before = await jorgeState(page);
  await page.locator('#restExpand').click();
  await page.evaluate(() => {
    state.restTimerEndsAt = Date.now();
    workoutTimerController.reconcile();
  });
  await expect(page.locator('#restDial')).toBeHidden();
  await expect(page.locator('#restExpand')).toBeHidden();
  expect((await jorgeState(page)).activeWorkout).toEqual(before.activeWorkout);
});

test('Plan and Train reach the saved routines without changing an active workout', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await installLocalStorageFixture(page, 'completedWorkouts');
  await openApp(page);
  await page.locator('.bottom-nav [data-view="plan"]').click();
  await page.locator('#planRoutines').click();
  await expect(page.locator('#workoutPanel')).toBeInViewport();
  expect((await jorgeState(page)).activeWorkout).toBeFalsy();
  await page.locator('#loadRoutine').click();
  await expect(page.locator('#activePanel')).toBeVisible();
  const before = await jorgeState(page);
  await page.locator('.train-exercise-toolbar').getByRole('button', { name: 'Saved routines' }).click();
  await expect(page.locator('#workoutPanel')).toBeInViewport();
  expect((await jorgeState(page)).activeWorkout).toEqual(before.activeWorkout);
});

test('header add shortcut returns focus and preserves the current set and rest on cancel', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await startRest(page);
  const before = await jorgeState(page);
  const shortcut = page.getByRole('button', { name: 'Add a movement', exact: true });
  await expect(shortcut).toBeInViewport();
  const box = await shortcut.boundingBox();
  expect(box.width).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeGreaterThanOrEqual(44);
  await shortcut.click();
  await expect(page.locator('#exercisePickerDialog')).toBeVisible();
  await page.locator('#closeExercisePicker').click();
  await expect(shortcut).toBeFocused();
  await expect(page.locator('#timerCard')).toBeVisible();
  expect(await jorgeState(page)).toEqual(before);
});
