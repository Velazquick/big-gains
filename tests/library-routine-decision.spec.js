import { test, expect } from '@playwright/test';
import { activeWorkout, blankState } from './fixtures/local-storage.js';
import { openApp, openLibraryFromMore, jorgeState } from './helpers/app.js';
for (const choice of [
  'cancel',
  'append',
  'replace',
  'escape',
  'failure',
  'duplicate',
  'refuse replacement',
  'changed storage',
  'double tap',
])
  test('Library during rest · ' + choice, async ({ page }) => {
    await page.setViewportSize({ width: choice === 'double tap' ? 320 : 390, height: 700 });
    await page.route('**/*', (r) =>
      new URL(r.request().url()).hostname === '127.0.0.1' ? r.continue() : r.abort(),
    );
    const w = activeWorkout();
    w.startedAt = new Date().toISOString();
    w.exercises[0].sets[1].completed = true;
    await page.addInitScript(
      (s) => {
        if (!sessionStorage.seed) {
          localStorage.setItem('big-gains-active-profile', 'jorge');
          localStorage.setItem('big-gains-v2', JSON.stringify(s));
          sessionStorage.seed = '1';
        }
      },
      { ...blankState('jorge'), activeWorkout: w, restTimerEndsAt: Date.now() + 120000 },
    );
    await openApp(page);
    await page.getByRole('button', { name: 'Exit Workout Mode' }).click();
    await openLibraryFromMore(page);
    await page.locator('#dayTabs [data-day="Pull"]').click();
    const before = await jorgeState(page);
    await page.locator('#loadRoutine').click();
    await expect(page.locator('#routineDecision')).toBeVisible();
    await expect(page.locator('#viewLibrary')).toBeVisible();
    expect(await jorgeState(page)).toEqual(before);
    if (['failure', 'refuse replacement'].includes(choice))
      await page.evaluate(() => {
        const set = Storage.prototype.setItem;
        Storage.prototype.setItem = function (k, v) {
          if (k === 'big-gains-v2') throw new Error('refused');
          set.call(this, k, v);
        };
      });
    if (choice === 'changed storage') {
      await page.evaluate(() => {
        const key = 'big-gains-v2',
          state = JSON.parse(localStorage.getItem(key));
        state.activeWorkout.exercises[0].sets[1].reps = 11;
        localStorage.setItem(key, JSON.stringify(state));
      });
      const newer = await jorgeState(page);
      page.once('dialog', (dialog) => dialog.dismiss());
      await page.locator('#appendRoutine').click();
      await expect(page.locator('#routineDecision')).not.toBeVisible();
      expect(await jorgeState(page)).toEqual(newer);
      return;
    }
    if (choice === 'double tap') {
      await page.locator('#replaceRoutine').dblclick();
      expect(await jorgeState(page)).toEqual(before);
      return;
    }
    if (['append', 'failure', 'duplicate'].includes(choice))
      await page.locator('#appendRoutine').click();
    else {
      await page.locator('#replaceRoutine').click();
      await expect(page.locator('#routineDecisionInfo')).toContainText('1 logged set');
      expect(await jorgeState(page)).toEqual(before);
      if (choice === 'escape') await page.keyboard.press('Escape');
      else await page.locator(choice === 'cancel' ? '#keepRoutine' : '#confirmRoutine').click();
    }
    const accepted = ['append', 'duplicate', 'replace'].includes(choice);
    await expect(page.locator(accepted ? '#viewTrain' : '#viewLibrary')).toBeVisible();
    if (['failure', 'refuse replacement'].includes(choice))
      await expect(page.locator('#libraryLoadError')).toContainText('Could not load');
    const after = await jorgeState(page);
    expect(after.workouts).toEqual(before.workouts);
    if (choice === 'replace') {
      expect(after.activeWorkout.id).not.toBe(w.id);
      expect(after.activeWorkout.type).toBe('Pull');
      expect(after.restTimerEndsAt).toBeNull();
    } else if (['append', 'duplicate'].includes(choice)) {
      expect(after.activeWorkout.id).toBe(w.id);
      expect(after.activeWorkout.startedAt).toBe(before.activeWorkout.startedAt);
      expect(after.activeWorkout.exercises[0]).toEqual(before.activeWorkout.exercises[0]);
      expect(after.activeWorkout.exercises.length).toBeGreaterThan(
        before.activeWorkout.exercises.length,
      );
      expect(after.restTimerEndsAt).toBe(before.restTimerEndsAt);
      if (choice === 'duplicate') {
        await page.locator('#exitWorkoutMode').click();
        await openLibraryFromMore(page);
        await page.locator('#dayTabs [data-day=Pull]').click();
        await page.locator('#loadRoutine').click();
        await expect(page.locator('#appendRoutine')).toBeDisabled();
        await page.locator('#keepRoutine').click();
      }
    } else expect(after).toEqual(before);
    await openApp(page);
    expect((await jorgeState(page)).activeWorkout).toEqual(after.activeWorkout);
    expect((await jorgeState(page)).restTimerEndsAt).toBe(after.restTimerEndsAt);
  });
