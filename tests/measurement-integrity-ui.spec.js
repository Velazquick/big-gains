import { expect, test } from '@playwright/test';
import { activeWorkout, blankState, completedWorkout, STORAGE_KEYS } from './fixtures/local-storage.js';
import { clickCentered, jorgeState, openApp, reloadApp } from './helpers/app.js';
import { openHistory, openHistoryWorkout } from './helpers/history.js';

const set = (id, values) => ({ id, completed: true, warmup: false, ...values });
const pull = (...sets) => ({ id: 'pull-up', name: 'Pull-Up', muscle: 'Back', equipment: 'Bodyweight', collapsed: true, sets });
const family = '[data-workload-family="modeled_system_load"]';

async function install(page, profile) {
  await page.clock.setFixedTime(new Date('2026-08-05T12:00:00Z'));
  await page.addInitScript(({ keys, data }) => {
    if (localStorage.getItem(keys.activeProfile) !== null) return;
    localStorage.setItem(keys.activeProfile, 'jorge');
    localStorage.setItem(keys.jorge, JSON.stringify(data));
  }, { keys: STORAGE_KEYS, data: { ...blankState('jorge'), ...profile } });
  await openApp(page);
}

test('missing Pull-Up load stays unknown across History, receipt, Records and Progress after a later weigh-in', async ({ page }) => {
  const workout = completedWorkout({
    id: 'missing-load', type: 'Pull', startedAt: undefined, durationSeconds: undefined,
    exercises: [pull(set('unknown', { reps: 8 }), set('zero', { weight: 0, reps: 5 }))]
  });
  await install(page, { workouts: [workout], weights: [{ weight: 180, date: '2026-08-01T12:00:00Z' }] });
  await page.evaluate(() => {
    state.weights.unshift({ weight: 181, date: new Date().toISOString() });
    saveState();
  });
  await reloadApp(page);
  const saved = await jorgeState(page);
  expect(saved.weights[0].weight).toBe(181);
  expect(saved.workouts[0].exercises[0].sets).toEqual(workout.exercises[0].sets);

  await openHistory(page);
  await openHistoryWorkout(page, workout.id);
  const detail = page.locator('#historyDialogContent');
  // The 8 reps are still a working set, but only (180 + 0) × 5 can be credited.
  const modeled = detail.locator(family);
  await expect(modeled.locator('strong')).toHaveText('900 lb');
  await expect(modeled).toContainText('1 set missing measurements');
  await expect(modeled).toContainText('known subtotal');
  await expect(detail.locator('.history-summary-grid strong')).toHaveText(['Not recorded', '1', '2']);
  await expect(detail.locator('.history-set-value')).toHaveText(['Load not recorded · 8 reps', 'Bodyweight × 5 reps']);
  await expect(detail.locator('.history-set').first().locator('.best-chip, .record-chip')).toHaveCount(0);
  await expect(detail.locator('.history-set').last().locator('.record-chip')).toHaveCount(1);
  await expect(detail.locator('.history-record-list')).toContainText('210 lb');
  await expect(detail).not.toContainText(/2,340|228 lb|00:00/);

  await clickCentered(page.locator('#viewHistoryReceipt'));
  await expect(page.locator('#completionVolume ' + family + ' strong')).toHaveText('900 lb');
  await expect(page.locator('#completionDuration')).toHaveText('Not recorded');
  await expect(page.locator('.completion-set-value')).toHaveText(['Load not recorded · 8 reps', 'Bodyweight × 5']);
  await page.locator('#completionHistoryBack').click();
  await page.locator('#closeHistoryDialog').click();
  await expect(page.locator('#historyArchiveList [data-history-id="missing-load"]')).toContainText('known subtotal');
  await page.locator('#closeHistoryArchive').click();

  await page.locator('#progressExerciseSelect').selectOption('pull-up');
  const workload = page.locator('.training-workload-row' + family);
  await expect(workload).toContainText('900 lb known');
  await expect(workload).toContainText('Comparison unavailable');
  await expect(workload).not.toContainText('no prior bodyweight');
  await expect(page.locator('#progressPreview')).toContainText('Bodyweight × 5');
  await expect(page.locator('#progressPreview')).toContainText('Best measured set');
  await page.locator('#openSelectedProgress').click();
  const progress = page.locator('#progressDialogContent');
  await expect(progress.locator('.exercise-workload-read')).toContainText('900 lb known subtotal');
  await expect(progress.locator('.progress-session')).toContainText('210 lb e1RM');
  await expect(progress.locator('.progress-chart')).toHaveCount(0);
  await progress.locator('details summary').click();
  await expect(progress.locator('li')).toHaveText(['Set 1: Load not recorded · 8 reps', 'Set 2: Bodyweight × 5']);
  expect((await jorgeState(page)).workouts).toEqual(saved.workouts);
});

test('retrospective typed measurements have the same meaning in metric History and Progress', async ({ page }) => {
  const reviewed = completedWorkout({
    id: 'typed', type: 'FullBody', entryMethod: 'retrospective',
    exercises: [
      { id: 'seated-machine-chest-press', name: 'Chest Press', sets: [
        set('warm', { weight: 600, reps: 10, warmup: true }), set('partial', { weight: 500 }),
        set('unfinished', { weight: 700, reps: 5, completed: false }), set('complete', { weight: 100, reps: 8 })
      ] },
      { id: 'assisted-pull-up', name: 'Assisted Pull-Up', sets: [set('unassisted', { weight: 0, reps: 5 })] },
      { id: 'plank', name: 'Plank', sets: [set('seconds', { durationSeconds: 90 })] },
      { id: 'farmer-carry', name: 'Farmer Carry', sets: [set('carry', { weight: 40, distance: 30 })] },
      { id: 'air-bike', name: 'Air Bike', sets: [set('bike', { distance: 2.5 })] }
    ]
  });
  await install(page, { workouts: [reviewed], unitPreferences: { contractVersion: 1, weightUnit: 'kg' } });
  await openHistory(page);
  await openHistoryWorkout(page, reviewed.id);
  const detail = page.locator('#historyDialogContent');
  await expect(detail.locator('.history-set-value')).toHaveText([
    '272.2 kg × 10 reps', '226.8 kg · Reps not recorded', '45.4 kg × 8 reps',
    '0 kg assistance × 5 reps', '90 sec', '18.1 kg per hand · 30 ft', '2.5 mi · Duration not recorded'
  ]);
  await expect(detail.locator('.history-set.is-warmup .record-chip')).toHaveCount(0);
  await expect(detail.locator('.history-record-list')).toContainText('45.4 kg');
  await expect(detail.locator('[data-workload-family="machine_indicated"] strong')).toHaveText('363 kg');
  await expect(detail.locator(family)).toContainText('missing bodyweight');
  await page.locator('#closeHistoryDialog').click();
  await page.locator('#closeHistoryArchive').click();
  for (const [id, expected] of [
    ['plank', '90 sec'], ['farmer-carry', '18.1 kg per hand · 30 ft'],
    ['air-bike', '2.5 mi · Duration not recorded'], ['assisted-pull-up', '0 kg assistance × 5']
  ]) {
    await page.locator('#progressExerciseSelect').selectOption(id);
    await expect(page.locator('.progress-preview-stats > div:first-child span')).toHaveText('Recorded set');
    await page.locator('#openSelectedProgress').click();
    await expect(page.locator('.progress-summary-grid > div:first-child span')).toHaveText('Recorded set');
    const session = page.locator('.progress-session');
    await session.locator('summary').click();
    await expect(session.locator('li')).toHaveText('Set 1: ' + expected);
    await expect(session).not.toContainText(/× (0|null)|NaN|undefined/);
    await page.locator('#closeProgressDialog').click();
  }
});

test('Train leaves unmeasured recommendations empty and keeps an explicit zero through reload', async ({ page }) => {
  const latest = completedWorkout({
    id: 'latest', type: 'Pull',
    exercises: [pull(set('missing', { reps: 8 }), set('zero', { weight: 0, reps: 5 }))]
  });
  await install(page, { workouts: [latest], activeWorkout: activeWorkout() });
  await page.evaluate(() => { addExercise('pull-up', false); });
  const card = page.locator('#activeExercises [data-exercise-id="pull-up"]');
  await clickCentered(card.locator('[data-toggle-exercise]'));
  await expect(card.locator('[data-previous-performance]')).toBeVisible();
  await expect(card.locator('[data-previous-performance]')).toHaveText('Bodyweight × 5');
  await expect(card.locator('.previous-working-sets')).toHaveText('Load not recorded · 8 reps · Bodyweight × 5');
  await expect(card.locator('input[data-field="weight"][data-si="1"]')).toHaveValue('');
  await expect(card.locator('input[data-field="weight"][data-si="2"]')).toHaveValue('0');
  const missing=card.locator('[data-complete-set][data-si="1"]');
  await clickCentered(missing);
  await expect(missing).toHaveAttribute('aria-pressed','false');
  await expect(page.locator('#setSaveFeedback')).toContainText('Enter the missing measurements');
  await expect(card.locator('[data-improvement-delta]')).toHaveCount(0);
  await reloadApp(page);
  const saved = await jorgeState(page);
  expect(saved.activeWorkout.exercises.map(exercise => exercise.id)).toEqual(['seated-machine-chest-press', 'pull-up']);
  expect(saved.activeWorkout.exercises[1].sets.slice(1, 3)).toMatchObject([
    { weight: null, reps: 8, completed: false }, { weight: 0, reps: 5, completed: false }
  ]);
  expect(saved.workouts[0].exercises[0].sets).toEqual(latest.exercises[0].sets);
});

test('active missing loads survive undo and reload, and require a measurement before rechecking', async ({ page }) => {
  const recovered = pull(
    set('legacy', { weight: null, reps: 6 }),
    set('omitted', { reps: 8, completed: false }),
    set('explicit-null', { weight: null, reps: 9, completed: false })
  );
  recovered.collapsed = false;
  await install(page, { activeWorkout: activeWorkout({ type: 'Pull', focusedExerciseId: 'pull-up', exercises: [recovered] }) });
  const card = page.locator('#activeExercises [data-exercise-id="pull-up"]');
  const toggle = index => card.locator('[data-complete-set][data-si="' + index + '"]');
  const load = index => card.locator('input[data-field="weight"][data-si="' + index + '"]');
  await expect(toggle(0)).toHaveAttribute('aria-pressed', 'true');
  await clickCentered(toggle(0));
  const undone = await jorgeState(page);
  expect(undone.activeWorkout.exercises[0].sets[0]).toMatchObject({ weight: null, completed: false });
  for (const index of [0, 1, 2]) {
    await expect(load(index)).toHaveValue('');
    await expect(load(index)).toHaveAttribute('placeholder', '—');
    await clickCentered(toggle(index));
    await expect(toggle(index)).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('#setSaveFeedback')).toContainText('Enter the missing measurements');
  }
  expect((await jorgeState(page)).activeWorkout).toEqual(undone.activeWorkout);
  await clickCentered(card.locator('[data-add-set]'));
  await expect(load(3)).toHaveValue('');
  await reloadApp(page);
  const sets = (await jorgeState(page)).activeWorkout.exercises[0].sets;
  expect(sets[0].weight).toBeNull();
  expect(sets[1]).not.toHaveProperty('weight');
  expect(sets[2].weight).toBeNull();
  expect(sets[3].weight).toBeNull();
  await load(0).fill('0');
  await clickCentered(toggle(0));
  await expect(toggle(0)).toHaveAttribute('aria-pressed', 'true');
  expect((await jorgeState(page)).activeWorkout.exercises[0].sets[0]).toMatchObject({ weight: 0, completed: true });
});

test('a historical duration alias survives a rejected retrospective save, note edit and active reload',async({page})=>{
  const exercise={id:'plank',name:'Plank',muscle:'Core',equipment:'Bodyweight',collapsed:false,
    sets:[set('timed',{durationSeconds:90})]};
  const workout=completedWorkout({id:'alias',exercises:[exercise],entryMethod:'retrospective'});
  await install(page,{workouts:[workout]});
  await openHistory(page);
  await openHistoryWorkout(page,'alias');
  await expect(page.locator('.history-set-value')).toHaveText('90 sec');
  await page.locator('#editCompletedWorkout').click();
  await expect(page.locator('[data-retro-field="duration"]')).toHaveValue('90');
  await page.locator('#retrospectiveWorkoutNote').fill('Same original time');
  await page.evaluate(()=>{window.restoreRetrospective=saveState;saveState=()=>({committed:false})});
  await page.locator('#saveRetrospectiveWorkout').click();
  await expect(page.locator('#retrospectiveError')).toContainText('could not be saved');
  await page.evaluate(()=>{saveState=restoreRetrospective;saveState()});
  expect((await jorgeState(page)).workouts[0].note).toBe(workout.note);
  await page.locator('#saveRetrospectiveWorkout').click();
  await expect(page.locator('#retrospectiveDialog')).toBeHidden();
  const saved=(await jorgeState(page)).workouts[0];
  expect(saved.exercises[0].sets[0]).toEqual(exercise.sets[0]);
  const active=activeWorkout({focusedExerciseId:'plank',exercises:[{...exercise,sets:[
    {...exercise.sets[0],completed:false},set('invalid',{durationSeconds:true,completed:false})
  ]}]});
  await page.evaluate(({key,active})=>{
    const profile=JSON.parse(localStorage.getItem(key));
    localStorage.setItem(key,JSON.stringify({...profile,activeWorkout:active}));
  },{key:STORAGE_KEYS.jorge,active});
  await reloadApp(page);
  const fields=page.locator('#activeExercises input[data-field="duration"]');
  await expect(fields).toHaveCount(2);
  await expect(fields.first()).toHaveValue('90');
  await expect(fields.last()).toHaveValue('');
  expect(await page.evaluate(()=>isCompletableSet(active.exercises[0],active.exercises[0].sets[1]))).toBe(false);
  expect((await jorgeState(page)).workouts[0]).toEqual(saved);
});
