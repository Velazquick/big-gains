import { expect, test } from '@playwright/test';
import { blankState, completedWorkout, installLocalStorageFixture, STORAGE_KEYS } from './fixtures/local-storage.js';
import { clickCentered, jorgeState, openApp, reloadApp, switchProfile } from './helpers/app.js';
import { openHistory, openHistoryWorkout } from './helpers/history.js';
import { test as networkTest } from './helpers/network-outage.js';

test.use({ timezoneId: 'America/New_York' });
const literalNote = '<script>literal & "quoted" \'notes\'</script>\nKeep < 90° & breathe.';

async function prepare(page, { long = false, overnight = false, kg = false } = {}) {
  await page.clock.setFixedTime(new Date('2026-11-09T06:30:00.000Z'));
  await installLocalStorageFixture(page, 'activeWorkoutWithTwoExercises');
  await openApp(page);
  await page.evaluate(({ long, overnight, kg, note }) => {
    const specs = [
      ['barbell-bench-press', [{ weight: 45, reps: 10, warmup: true }, { weight: 135, reps: 8 }, { weight: 155, reps: 6 }]],
      ['seated-machine-chest-press', [{ weight: 100, reps: 10 }]],
      ['push-up', [{ weight: 0, reps: 20 }]],
      ['pull-up', [{ weight: 25, reps: 6 }]],
      ['assisted-pull-up', [{ weight: 50, reps: 8 }]],
      ['plank', [{ weight: 0, duration: 90 }]],
      ['farmer-carry', [{ weight: 40, distance: 30 }]],
      ['air-bike', [{ weight: 0, distance: 2.5, duration: 600 }]]
    ];
    active.startedAt = overnight ? '2026-11-09T04:10:00.000Z' : new Date(Date.now() - 125000).toISOString();
    active.type = 'FullBody';
    active.note = note;
    active.exercises = Array.from({ length: long ? 16 : specs.length }, (_, index) => {
      const [id, sets] = specs[index % specs.length];
      const definition = exerciseCatalog.getById(id);
      if (!definition) throw new Error(`Missing fixture definition: ${id}`);
      return {
        ...definition, id: long ? `receipt-${index}` : id, definitionId: id,
        name: long ? `${String(index + 1).padStart(2, '0')} · ${definition.name} — controlled tempo and full range of motion` : definition.name,
        note: index === 0 ? note : '',
        sets: [...sets.map((set, setIndex) => ({ id: `receipt-${index}-${setIndex}`, completed: true, warmup: false, ...set })),
          { id: `unfinished-${index}`, weight: 999, reps: 99, completed: false, warmup: false }]
      };
    });
    state.weights = [{ date: '2026-11-01T12:00:00.000Z', weight: 180 }];
    if (kg) state.unitPreferences = { contractVersion: 1, weightUnit: 'kg' };
    saveState();
    renderActive();
    window.bigGainsViewShell.showView('train', { instant: true, workout: true });
  }, { long, overnight, kg, note: literalNote });
  await expect(page.locator('#finishWorkout')).toBeEnabled();
}

async function finish(page) {
  await clickCentered(page.locator('#finishWorkout'));
  await expect(page.locator('#workoutCompletion')).toBeVisible();
  await expect(page.locator('#completionDetail')).toBeVisible();
  await expect(page.locator('#workoutCompletionTitle')).toBeFocused();
}

test('mixed receipt uses committed ordered measurements, notes, real record events and separate workloads', async ({ page }) => {
  await prepare(page);
  await finish(page);
  const saved = (await jorgeState(page)).workouts[0];
  const cards = page.locator('#completionExercisesList .completion-exercise');
  await expect(cards).toHaveCount(8);
  await expect(cards.locator('h3')).toHaveText(saved.exercises.map(exercise => exercise.name));
  await expect(page.locator('.completion-set')).toHaveCount(10);
  await expect(page.locator('#completionWorkingSets')).toHaveText('9');
  await expect(page.locator('#completionWarmups')).toHaveText('1');
  await expect(page.locator('#completionExercises')).toHaveText('8');
  await expect(cards.nth(0).locator('.completion-set-label')).toHaveText(['Warm-up 1', 'Working 1', 'Working 2']);
  await expect(cards.nth(0).locator('.completion-set-value')).toHaveText(['45 lb × 10', '135 lb × 8', '155 lb × 6']);
  await expect(cards.nth(2).locator('.completion-set-value')).toHaveText('Bodyweight × 20');
  await expect(cards.nth(3).locator('.completion-set-value')).toHaveText('Bodyweight + 25 lb × 6');
  await expect(cards.nth(4).locator('.completion-set-value')).toHaveText('50 lb assistance × 8');
  await expect(cards.nth(5).locator('.completion-set-value')).toHaveText('90 sec');
  await expect(cards.nth(6).locator('.completion-set-value')).toHaveText('40 lb per hand · 30 ft');
  await expect(cards.nth(7).locator('.completion-set-value')).toHaveText('2.5 mi · 600 sec');
  await expect(page.locator('#completionWorkoutNote p')).toHaveText(literalNote);
  await expect(cards.first().locator('.completion-note p')).toHaveText(literalNote);
  expect(await page.locator('#workoutCompletion script').count()).toBe(0);
  const families = page.locator('#completionVolume [data-workload-family]');
  await expect(families).toHaveCount(3);
  await expect(page.locator('#completionVolume [data-workload-family="external_load"] strong')).toHaveText('2,010 lb');
  await expect(page.locator('#completionVolume [data-workload-family="machine_indicated"] strong')).toHaveText('1,000 lb');
  await expect(page.locator('#completionVolume [data-workload-family="modeled_system_load"] strong')).toHaveText('2,270 lb');
  expect(await page.evaluate(() => volumeForWorkout(state.workouts[0]))).toBeNull();
  const events = await page.evaluate(() => derivePersonalRecords().workoutRecordEvents[state.workouts[0].id]);
  await expect(page.locator('#completionPrCount')).toHaveText(String(events.length));
  await expect(page.locator('.completion-record')).toHaveText(events.map(event => event.shortLabel));
  // The committed receipt and History use the same established measurements.
  await clickCentered(page.locator('#completionReview'));
  await expect(page.locator('#historyDialog')).toBeVisible();
  await expect(page.locator('#historyDialogContent .history-set')).toHaveCount(10);
  await expect(page.locator('#historyDialogContent .history-exercise h3')).toHaveText(saved.exercises.map(exercise => exercise.name));
  await page.locator('#closeHistoryDialog').click();
  await clickCentered(page.locator('#completionDone'));
  await expect(page.locator('#workoutCompletion')).toBeHidden();
  await expect(page.locator('#trainingPetHome #trainingPetCard')).toBeVisible();
  expect(await page.evaluate(() => document.querySelector('main').inert)).toBe(false);
  await expect(page.locator('#quickStartSession')).toBeFocused();
  expect((await jorgeState(page)).workouts).toEqual([saved]);
});

test('a just-finished workout can reopen in History and return to the Finish receipt', async ({ page }) => {
  await prepare(page);
  await finish(page);
  const saved = await jorgeState(page);
  await clickCentered(page.locator('#completionReview'));
  await viewReceipt(page);
  await expect(page.locator('[data-exercise-id="farmer-carry"] .completion-set-value')).toHaveText('40 lb per hand · 30 ft');
  await clickCentered(page.locator('#completionDone'));
  await expect(page.locator('#viewHistoryReceipt')).toBeFocused();
  await page.locator('#closeHistoryDialog').click();
  await expect(page.locator('#workoutCompletionTitle')).toHaveText('WORKOUT COMPLETE');
  await expect(page.locator('#completionReview')).toBeVisible();
  await clickCentered(page.locator('#completionDone'));
  expect(await jorgeState(page)).toEqual(saved);
});

async function installHistory(page, jorge, alexa = blankState('alexa')) {
  await page.addInitScript(({ keys, jorge, alexa }) => {
    if (localStorage.getItem(keys.activeProfile) !== null) return;
    localStorage.setItem(keys.activeProfile, 'jorge');
    localStorage.setItem(keys.jorge, JSON.stringify(jorge));
    localStorage.setItem(keys.alexa, JSON.stringify(alexa));
  }, { keys: STORAGE_KEYS, jorge, alexa });
  await openApp(page);
}

async function viewReceipt(page) {
  await clickCentered(page.getByRole('button', { name: 'View receipt' }));
  await expect(page.getByRole('dialog', { name: 'WORKOUT RECEIPT' })).toBeVisible();
  await expect(page.locator('#workoutCompletionTitle')).toBeFocused();
}

test('legacy history receipt shows known facts, preserves the workout order and performs no writes', async ({ page }) => {
  const workout = {
    id: 'legacy-partial', type: 'FullBody', completedAt: '2026-08-04T18:30:00.000Z', note: literalNote,
    exercises: [
      { id: 'seated-machine-chest-press', name: 'Chest press from my log', sets: [
        { id: 'warmup', weight: 45, reps: 10, warmup: true, completed: true },
        { id: 'known', weight: 100, reps: 8, completed: true },
        { id: 'missing-reps', weight: 500, reps: '', completed: true },
        { id: 'ignored', weight: 999, reps: 9, completed: false }
      ] },
      { id: 'my-pull-up', definitionId: 'pull-up', name: 'Pull-up on old rig', sets: [
        { id: 'missing-load', reps: 6, completed: true },
        { id: 'recorded-zero-added-load', weight: 0, reps: 5, completed: true }
      ] },
      { id: 'plank', name: 'Plank', sets: [
        { id: 'saved-duration', durationSeconds: 90, completed: true },
        { id: 'missing-duration', completed: true }
      ] },
      { id: 'custom-erg', name: 'My old erg', sets: [{ id: 'custom-set', distance: 2.5, duration: 45, completed: true }] },
      { id: 'air-bike', name: 'Air Bike', sets: [{ id: 'partial-bike', distance: 2.5, completed: true }] },
      { id: 'farmer-carry', name: 'Farmer Carry', sets: [] }
    ]
  };
  const profile = { ...blankState('jorge'), version: 3, workouts: [workout], unitPreferences: { contractVersion: 1, weightUnit: 'kg' } };
  await installHistory(page, profile);
  const storageBefore = await page.evaluate(() => Object.entries(localStorage).sort());
  await openHistory(page);
  const entry = page.locator('#historyArchiveList [data-history-id="legacy-partial"]');
  await entry.press('Enter');
  await viewReceipt(page);
  const receipt = page.locator('#workoutCompletion');
  await expect(receipt.locator('#completionDuration')).toHaveText('Not recorded');
  await expect(receipt.locator('#completionWorkingSets')).toHaveText('8');
  await expect(receipt.locator('#completionWarmups')).toHaveText('1');
  await expect(receipt.locator('#completionWorkoutNote p')).toHaveText(literalNote);
  await expect(receipt.locator('.completion-exercise h3')).toHaveText(workout.exercises.map(exercise => exercise.name));
  await expect(receipt.locator('.completion-set-value')).toHaveText([
    '20.4 kg × 10', '45.4 kg × 8', '226.8 kg · Reps not recorded',
    'Load not recorded · 6 reps', 'Bodyweight × 5', '90 sec', 'Duration not recorded',
    'Distance 2.5 (unit unavailable) · Duration 45 (unit unavailable)',
    '2.5 mi · Duration not recorded'
  ]);
  await expect(receipt.locator('#completionVolume [data-workload-family="machine_indicated"] strong')).toHaveText('363 kg');
  await expect(receipt.locator('#completionPrCount')).toHaveText('1');
  await expect(receipt.locator('[data-exercise-id="pull-up"]')).toContainText('Pull-up on old rig');
  await expect(receipt.locator('[data-exercise-id="farmer-carry"]')).toContainText('No completed sets recorded.');
  await expect(receipt.locator('#completionWorkloadNote')).toBeVisible();
  await expect(receipt.locator('#completionReview')).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(page.locator('#historyReceiptDialog')).toBeHidden();
  await expect(page.locator('#viewHistoryReceipt')).toBeFocused();
  await expect(page.locator('#historyDialog')).toBeVisible();
  await page.locator('#closeHistoryDialog').click();
  await expect(entry).toBeFocused();
  expect(await page.evaluate(() => Object.entries(localStorage).sort())).toEqual(storageBefore);
});

test('empty workouts still have a receipt and genuine start and end times can supply elapsed time', async ({ page }) => {
  const empty = completedWorkout({ id: 'empty-receipt', entryMethod: 'retrospective', startedAt: '2026-08-04T18:30:00.000Z', durationSeconds: 0, exercises: [] });
  const timed = {
    id: 'legacy-timed', type: 'Push', completedAt: '2026-08-03T18:30:00.000Z',
    startedAt: '2026-08-03T17:22:00.000Z', exercises: []
  };
  await installHistory(page, { ...blankState('jorge'), workouts: [empty, timed] });
  await openHistory(page);
  await openHistoryWorkout(page, empty.id);
  await viewReceipt(page);
  await expect(page.locator('#completionDuration')).toHaveText('Not recorded');
  await expect(page.locator('#completionWorkingSets')).toHaveText('0');
  await expect(page.locator('#completionExercisesList')).toHaveText('No exercises were recorded for this workout.');
  await expect(page.locator('#completionVolume')).toContainText('No eligible workload');
  await page.locator('#completionHistoryBack').click();
  await page.locator('#closeHistoryDialog').click();
  await openHistoryWorkout(page, timed.id);
  await viewReceipt(page);
  await expect(page.locator('#completionDuration')).toHaveText('1:08:00');
});

test('an unrelated save and a note edit preserve missing load and elapsed fields across reload', async ({ page }) => {
  const workout = completedWorkout({
    id: 'missing-facts', type: 'Pull', startedAt: undefined, durationSeconds: undefined,
    exercises: [{
      id: 'pull-up', name: 'Pull-Up', muscle: 'Back', equipment: 'Bodyweight', collapsed: true,
      sets: [
        { id: 'missing-load', reps: 8, completed: true, warmup: false },
        { id: 'zero-load', weight: 0, reps: 5, completed: true, warmup: false }
      ]
    }]
  });
  const profile = { ...blankState('jorge'), workouts: [workout], weights: [{ date: workout.completedAt, weight: 180 }] };
  await installHistory(page, profile);
  await page.evaluate(() => {
    state.timerPreferences.sound = false;
    saveState();
  });
  let saved = (await jorgeState(page)).workouts[0];
  expect(saved).not.toHaveProperty('startedAt');
  expect(saved).not.toHaveProperty('durationSeconds');
  expect(saved.exercises[0].sets).toEqual(workout.exercises[0].sets);
  await reloadApp(page);
  await openHistory(page);
  await openHistoryWorkout(page, workout.id);
  await page.locator('#editCompletedWorkout').click();
  await expect(page.locator('#retrospectiveDuration')).toHaveValue('');
  await page.locator('#retrospectiveWorkoutNote').fill('Added a note without filling in the missing facts.');
  await page.locator('#saveRetrospectiveWorkout').click();
  saved = (await jorgeState(page)).workouts[0];
  expect(saved).not.toHaveProperty('startedAt');
  expect(saved).not.toHaveProperty('durationSeconds');
  expect(saved.exercises[0].sets).toEqual(workout.exercises[0].sets);
  await viewReceipt(page);
  await expect(page.locator('#completionWorkoutNote p')).toHaveText('Added a note without filling in the missing facts.');
  await expect(page.locator('#completionDuration')).toHaveText('Not recorded');
  await expect(page.locator('.completion-set-value')).toHaveText(['Load not recorded · 8 reps', 'Bodyweight × 5']);
  await expect(page.locator('#completionVolume [data-workload-family="modeled_system_load"] strong')).toHaveText('900 lb');
});

test('reopening the receipt after a History edit uses the saved corrections', async ({ page }) => {
  const workout = completedWorkout({ id: 'receipt-edit', note: 'Original note' });
  const unrelated = completedWorkout({ id: 'unrelated', note: 'Other session' });
  await installHistory(page, { ...blankState('jorge'), workouts: [workout, unrelated] });
  await openHistory(page);
  await openHistoryWorkout(page, workout.id);
  await viewReceipt(page);
  await expect(page.locator('.completion-set-value')).toHaveText('100 lb × 10');
  await page.locator('#completionHistoryBack').click();
  await page.locator('#editCompletedWorkout').click();
  await page.locator('[data-retro-field="reps"][data-ei="0"][data-si="0"]').fill('12');
  await page.locator('#saveRetrospectiveWorkout').click();
  await expect(page.locator('#historyDialog')).toHaveAttribute('data-workout-id', workout.id);
  const saved = await jorgeState(page);
  expect(saved.workouts[0].exercises[0].sets[0]).toMatchObject({ id: 'completed-set-1', weight: 100, reps: 12 });
  expect(saved.workouts[1]).toEqual(unrelated);
  await viewReceipt(page);
  await expect(page.locator('.completion-set-value')).toHaveText('100 lb × 12');
  await expect(page.locator('#completionVolume')).toContainText('1,200 lb');
  await page.locator('#completionHistoryBack').click();
  expect(await jorgeState(page)).toEqual(saved);
});

test('a History receipt resolves the same workout ID within the current profile only', async ({ page }) => {
  const jorge = { ...blankState('jorge'), workouts: [completedWorkout({ note: 'Jorge’s private workout' })] };
  const alexa = { ...blankState('alexa'), workouts: [completedWorkout({ note: 'Alexa’s private workout' })] };
  await installHistory(page, jorge, alexa);
  await openHistory(page);
  await openHistoryWorkout(page, jorge.workouts[0].id);
  await viewReceipt(page);
  await expect(page.locator('#completionWorkoutNote p')).toHaveText('Jorge’s private workout');
  await page.keyboard.press('Escape');
  await page.locator('#closeHistoryDialog').click();
  await page.locator('.bottom-nav [data-view="more"]').click();
  await page.locator('#openSettings').click();
  await switchProfile(page, 'alexa');
  await expect(page.locator('#historyReceiptDialog')).toBeHidden();
  await openHistory(page);
  await openHistoryWorkout(page, alexa.workouts[0].id);
  await viewReceipt(page);
  await expect(page.locator('#completionWorkoutNote p')).toHaveText('Alexa’s private workout');
  await expect(page.locator('#workoutCompletion')).not.toContainText('Jorge’s private workout');
  expect((await jorgeState(page)).workouts).toEqual(jorge.workouts);
});

networkTest('mobile Calendar opens a receipt after an offline reload and restores detail focus', async ({ page, setAppNetworkUnavailable }) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await page.clock.setFixedTime(new Date('2026-08-04T19:10:00.000Z'));
  const workout = completedWorkout();
  await installHistory(page, { ...blankState('jorge'), workouts: [workout] });
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  await setAppNetworkUnavailable(true);
  try {
    await reloadApp(page, { waitUntil: 'domcontentloaded' });
    await openHistory(page, 'calendar');
    await page.locator('[data-calendar-date="2026-08-04"]').click();
    const entry = page.locator('#calendarDayWorkouts [data-history-id="completed-push-1"]');
    await entry.press('Enter');
    await viewReceipt(page);
    await expect(page.locator('.completion-set-value')).toHaveText('100 lb × 10');
    const back = page.getByRole('button', { name: 'Back to workout details' }).first();
    expect((await back.boundingBox()).height).toBeGreaterThanOrEqual(44);
    await back.click();
    await expect(page.locator('#viewHistoryReceipt')).toBeFocused();
    await page.getByRole('button', { name: 'Back to History Calendar' }).click();
    await expect(entry).toBeFocused();
    await expect(page.locator('body')).toHaveAttribute('data-route', 'history-calendar');
  } finally {
    await setAppNetworkUnavailable(false);
  }
});

test('overnight receipt labels elapsed time with hours and completion date', async ({ page }) => {
  await prepare(page, { overnight: true });
  await finish(page);
  await expect(page.locator('#completionDuration')).toHaveText('2:20:00');
  await expect(page.locator('#completionDate')).toContainText('November 9, 2026');
  await expect(page.locator('#completionDate')).toHaveAttribute('datetime', '2026-11-09T06:30:00.000Z');
  await expect(page.locator('#workoutCompletion')).toContainText('Elapsed');
  await expect(page.locator('#workoutCompletion')).not.toContainText(/active time|calories|cloud synced/i);
});

test('preferred units reuse the existing formatter without rewriting committed loads', async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => { state.unitPreferences = { contractVersion: 1, weightUnit: 'kg' }; saveState(); });
  await finish(page);
  await expect(page.locator('.completion-set-value').first()).toHaveText('20.4 kg × 10');
  expect((await jorgeState(page)).workouts[0].exercises[0].sets[0].weight).toBe(45);
});

test('rendering twice replaces every row without storage writes or duplicate footer handlers', async ({ page }) => {
  await prepare(page);
  await finish(page);
  const saved = await jorgeState(page);
  await page.evaluate(() => {
    window.__receiptWrites = 0;
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) { if (key === ACCOUNT.storageKey) window.__receiptWrites++; return write.call(this, key, value); };
    renderCompletion(state.workouts[0]);
    renderCompletion(state.workouts[0]);
    window.__receiptHistoryOpens = 0;
    const open = openHistory;
    openHistory = (...args) => { window.__receiptHistoryOpens++; return open(...args); };
  });
  await expect(page.locator('.completion-exercise')).toHaveCount(8);
  await expect(page.locator('.completion-set')).toHaveCount(10);
  await expect(page.locator('#completionWorkoutNote .completion-note')).toHaveCount(1);
  expect(await page.evaluate(() => window.__receiptWrites)).toBe(0);
  await clickCentered(page.locator('#completionReview'));
  expect(await page.evaluate(() => window.__receiptHistoryOpens)).toBe(1);
  await page.locator('#closeHistoryDialog').click();
  await clickCentered(page.locator('#completionDone'));
  expect(await jorgeState(page)).toEqual(saved);
  expect(await page.evaluate(() => document.querySelector('main').inert)).toBe(false);
});

test('failed persistence never opens a false completion receipt', async ({ page }) => {
  await prepare(page);
  const saved = await jorgeState(page);
  const result = await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) { if (key === ACCOUNT.storageKey) throw new DOMException('Synthetic quota', 'QuotaExceededError'); return original.call(this, key, value); };
    try { return workoutSessionController.complete(); }
    finally { Storage.prototype.setItem = original; }
  });
  expect(result).toBe(false);
  await expect(page.locator('#workoutCompletion')).toBeHidden();
  expect(await jorgeState(page)).toEqual(saved);
  await expect(page.locator('#finishWorkout')).toBeEnabled();
});

test('formatter failure leaves committed facts intact and a functional minimal receipt', async ({ page }) => {
  await prepare(page);
  const result = await page.evaluate(() => {
    window.__restoreLoggedSet = formatLoggedSet;
    formatLoggedSet = () => { throw new Error('Synthetic presentation failure'); };
    return workoutSessionController.complete();
  });
  expect(result).toBe(true);
  const saved = await jorgeState(page);
  expect(saved.workouts).toHaveLength(1);
  expect(saved.activeWorkout).toBeNull();
  await expect(page.locator('#workoutCompletion')).toBeVisible();
  await expect(page.locator('#completionDetail')).toBeHidden();
  await expect(page.locator('#completionReceiptCopy')).toHaveText('Saved on this device. Full details are available in History.');
  await expect(page.locator('#workoutCompletionTitle')).toBeFocused();
  await page.evaluate(() => { formatLoggedSet = window.__restoreLoggedSet; });
  await clickCentered(page.locator('#completionReview'));
  await expect(page.locator('#historyDialogContent .history-set')).toHaveCount(10);
  await page.locator('#closeHistoryDialog').click();
  await clickCentered(page.locator('#completionDone'));
  await reloadApp(page);
  expect((await jorgeState(page)).workouts).toEqual(saved.workouts);
});

for (const [width, accent] of [[375, 'cobalt'], [390, 'merlot'], [1280, 'cobalt']]) {
  test(`long receipt is readable and scrolls at ${width}px in ${accent}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 860 });
    await prepare(page, { long: true });
    await page.evaluate(accent => BigGainsAppearance.select(accent), accent);
    await finish(page);
    const saved = (await jorgeState(page)).workouts[0];
    await expect(page.locator('.completion-exercise')).toHaveCount(16);
    await expect(page.locator('.completion-exercise h3')).toHaveText(saved.exercises.map(exercise => exercise.name));
    await expect(page.locator('.completion-set')).toHaveCount(20);
    const rows = await page.evaluate(() => [...document.querySelectorAll('.completion-exercise')].map(card => [...card.querySelectorAll('.completion-set-value')].map(row => row.textContent)));
    expect(rows).toEqual(await page.evaluate(() => state.workouts[0].exercises.map(exercise => exercise.sets.map(set => formatLoggedSet(exercise, set)))));
    const geometry = await page.locator('#workoutCompletion').evaluate(element => ({
      overflow: element.scrollWidth > element.clientWidth, scrolls: element.scrollHeight > element.clientHeight,
      animation: getComputedStyle(element).animationName, bodyOverflow: getComputedStyle(document.body).overflow,
      pageOverflow: document.documentElement.scrollWidth > innerWidth
    }));
    expect(geometry).toEqual({ overflow: false, scrolls: true, animation: 'none', bodyOverflow: 'hidden', pageOverflow: false });
    const topPath=info.outputPath(`receipt-${width}-${accent}-top.png`);
    await page.screenshot({ path: topPath });
    await info.attach(`Receipt ${width}px ${accent}`, { path: topPath, contentType: 'image/png' });
    await page.locator('.completion-exercise').nth(8).scrollIntoViewIfNeeded();
    await expect(page.locator('.completion-exercise').nth(8)).toBeInViewport();
    const scrollPath=info.outputPath(`receipt-${width}-${accent}-scroll.png`);
    await page.screenshot({ path: scrollPath });
    await info.attach(`Receipt ${width}px ${accent}, scrolled`, { path: scrollPath, contentType: 'image/png' });
    await clickCentered(page.locator('#completionDone'));
    await expect(page.locator('#trainingPetHome #trainingPetCard')).toBeVisible();
    await expect(page.locator('#quickStartSession')).toBeFocused();
    await page.locator('#quickStartSession').click();
    await expect(page.locator('#activePanel')).toBeVisible();
    expect((await jorgeState(page)).workouts).toEqual([saved]);
  });
}
