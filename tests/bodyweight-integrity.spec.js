import { expect } from '@playwright/test';
import { test } from './helpers/network-outage.js';
import { openApp, reloadApp, waitForControlledAppShell, jorgeState } from './helpers/app.js';
import { blankState, activeWorkout, STORAGE_KEYS } from './fixtures/local-storage.js';

const first = {date:'2026-07-01T12:00:00.000Z',weight:180};
async function start(page, extra = {}) {
  await page.addInitScript(({key,profile})=>{
    if(!localStorage.getItem(key))localStorage.setItem(key,JSON.stringify(profile));
  },{key:STORAGE_KEYS.jorge,profile:{...blankState('jorge'),weights:[first],...extra}});
  await openApp(page);
  if(extra.activeWorkout)await page.locator('#exitWorkoutMode').click();
  await page.locator('.bottom-nav [data-view="progress"]').click();
}
async function fail(page, mode) {
  await page.evaluate(mode=>{
    const storage=Storage.prototype.setItem, writer=saveState;
    if(mode==='refused')saveState=()=>({committed:false});
    else Storage.prototype.setItem=function(key,value) {
      if(key===ACCOUNT.storageKey)throw new DOMException('Synthetic quota','QuotaExceededError');
      return storage.call(this,key,value);
    };
    window.restoreWriter=()=>{saveState=writer;Storage.prototype.setItem=storage;};
  },mode);
}
const restore=page=>page.evaluate(()=>window.restoreWriter());
const add=page=>page.locator('#weightForm button[type="submit"]').click();
const edit=page=>page.locator('#weightHistory button').first().click();
const unit=page=>page.locator('#weightUnitChoice label:has(input[value="kg"])').click();

for(const fault of ['quota','refused'])test('a '+fault+' weigh-in cannot reach a later save or a second reading on retry',async({page})=>{
  await start(page,{activeWorkout:activeWorkout()});
  const original=await jorgeState(page);
  await page.evaluate(()=>{
    window.who=[state.weights,state.weights[0],active];
    window.snapshots=[];
    window.BigGainsProgramPortability={...window.BigGainsProgramPortability,captureLocalSnapshot:(_id,opts)=>snapshots.push(opts.stateSnapshot.weights)};
  });
  await fail(page,fault);
  const input=page.locator('#bodyweight');
  await input.fill('177.7');
  await add(page);
  await expect(input).toHaveValue('177.7');
  await expect(input).toBeFocused();
  await expect(page.locator('#weightMessage')).toContainText('not saved');
  await expect(page.locator('#latestWeight')).toHaveText('180 lb');
  expect(await page.evaluate(()=>[state.weights===who[0],state.weights[0]===who[1],active===who[2],state.weights,snapshots])).toEqual([true,true,true,[first],[]]);
  expect((await jorgeState(page)).weights).toEqual([first]);
  await restore(page);
  await page.evaluate(()=>{state.timerPreferences.sound=false;saveState()});
  expect(await page.evaluate(()=>snapshots)).toEqual([[first]]);
  await add(page);
  await expect(input).toHaveValue('');
  await page.evaluate(()=>document.querySelector('#weightForm').requestSubmit());
  const saved=await jorgeState(page);
  expect(saved.weights.map(x=>x.weight)).toEqual([177.7,180]);
  expect(saved.timerPreferences.sound).toBe(false);
  expect(saved.activeWorkout).toEqual(original.activeWorkout);
  expect(saved.workouts).toEqual(original.workouts);
  expect(saved.goals).toEqual(original.goals);
  expect(await page.evaluate(()=>snapshots)).toEqual([[first],saved.weights]);
  await reloadApp(page);
  expect((await jorgeState(page)).weights).toEqual(saved.weights);
});

test('editing and deleting one of two equal values preserves the intended row, date, history and ordered references on fault',async({page})=>{
  const prior={weight:180,date:'2026-06-28T01:02:03.000Z'};
  await start(page,{weights:[first,prior]});
  await page.evaluate(()=>{window.rows=[state.weights,...state.weights]});
  await edit(page);
  await expect(page.locator('#weightEditValue')).toBeFocused();
  await page.locator('#weightEditValue').fill('178.2');
  await fail(page,'refused');
  await page.locator('#weightEditSave').click();
  await expect(page.locator('#weightEditError')).toContainText('not saved');
  await expect(page.locator('#weightEditValue')).toHaveValue('178.2');
  await restore(page);
  await page.evaluate(()=>saveState());
  expect((await jorgeState(page)).weights).toEqual([first,prior]);
  await page.locator('#weightEditSave').click();
  const corrected=[{...first,weight:178.2},prior];
  expect((await jorgeState(page)).weights).toEqual(corrected);
  await edit(page);
  await page.locator('#weightEditDelete').click();
  await expect(page.locator('#weightEditCancel')).toBeFocused();
  expect((await jorgeState(page)).weights).toEqual(corrected);
  await page.keyboard.press('Escape');
  await edit(page);
  await page.locator('#weightEditDelete').click();
  await fail(page,'quota');
  await page.locator('#weightConfirmDelete').click();
  await expect(page.locator('#weightEditError')).toContainText('not saved');
  expect(await page.evaluate(()=>rows.every((r,i)=>r===[state.weights,...state.weights][i]))).toBe(true);
  await restore(page);
  await page.evaluate(()=>saveState());
  expect((await jorgeState(page)).weights).toEqual(corrected);
  await page.locator('#weightConfirmDelete').click();
  await reloadApp(page);
  expect((await jorgeState(page)).weights).toEqual([prior]);
});

test('a stale editor, replacement profile or competing writer cannot erase an accepted reading',async({page})=>{
  await start(page);
  await edit(page);
  await page.locator('#weightEditDelete').click();
  await page.evaluate(()=>{window.late=document.getElementById('weightConfirmDelete').onclick});
  await page.locator('#weightEditCancel').click();
  await edit(page);
  await page.locator('#weightEditDelete').click();
  await page.evaluate(()=>{late();state=structuredClone(state);});
  await page.locator('#weightConfirmDelete').click();
  await expect(page.locator('#weightEditError')).toContainText('profile changed');
  expect((await jorgeState(page)).weights).toEqual([first]);
  await page.keyboard.press('Escape');
  await reloadApp(page);
  await page.locator('.bottom-nav [data-view="progress"]').click();
  await edit(page);
  const competing=await page.evaluate(()=>{
    const other=JSON.parse(localStorage.getItem(ACCOUNT.storageKey));
    other.weights[0].weight=199;
    const raw=JSON.stringify(other);
    localStorage.setItem(ACCOUNT.storageKey,raw);
    return raw;
  });
  await page.locator('#weightEditValue').fill('175');
  await page.locator('#weightEditSave').click();
  await expect(page.locator('#weightEditError')).toContainText('profile changed');
  expect(await page.evaluate(()=>localStorage.getItem(ACCOUNT.storageKey))).toBe(competing);
  expect(await page.evaluate(()=>state.weights)).toEqual([first]);
});

test('unsubmitted values retain units and failed unit changes restore controls without later leakage',async({page})=>{
  await start(page);
  const before=await jorgeState(page);
  const field=page.locator('#bodyweight');
  await field.fill('170.9');
  await page.locator('.bottom-nav [data-view="more"]').click();
  await page.locator('#openSettings').click();
  await unit(page);
  await expect(page.locator('#weightUnitError')).toContainText('Progress');
  await expect(field).toHaveValue('170.9');
  await expect(field).toHaveAttribute('aria-label','Bodyweight in lb');
  await page.locator('.bottom-nav [data-view="progress"]').click();
  await field.clear();
  await page.locator('.bottom-nav [data-view="more"]').click();
  await page.locator('#openSettings').click();
  for(const fault of ['refused','quota']){
    await fail(page,fault);
    await unit(page);
    await expect(page.locator('#weightUnitError')).toContainText('not saved');
    await expect(page.locator('#weightUnitChoice input[value="lb"]')).toBeChecked();
    await restore(page);
    await page.evaluate(()=>saveState());
    expect((await jorgeState(page)).unitPreferences).toEqual(before.unitPreferences);
    expect(await page.evaluate(()=>BigGainsUnits.unitFor(state))).toBe('lb');
  }
  await unit(page);
  await expect(field).toHaveAttribute('aria-label','Bodyweight in kg');
  expect((await jorgeState(page)).unitPreferences.weightUnit).toBe('kg');
  expect((await jorgeState(page)).weights).toEqual([first]);
});

test('an offline metric reading survives replay, reload, display conversion and a later renderer failure',async({page,setAppNetworkUnavailable})=>{
  await start(page,{unitPreferences:{contractVersion:1,weightUnit:'kg'}});
  await waitForControlledAppShell(page);
  const reach=()=>page.evaluate(async()=>{try{return (await fetch('/index.html',{method:'HEAD',cache:'no-store'})).status}catch(e){return e.name}});
  expect(await reach()).toBe(200);
  await setAppNetworkUnavailable(true);
  expect(await reach()).toBe('TypeError');
  await page.locator('#bodyweight').fill('100');
  await page.evaluate(()=>{
    renderAll=()=>{throw new Error('Synthetic display fault')};
    window.BigGainsCloudSync={...window.BigGainsCloudSync,captureLocalSnapshot:()=>Promise.reject(new Error('Synthetic offline rejection'))};
  });
  await add(page);
  await expect(page.locator('#weightMessage')).toContainText('Reload');
  const rows=(await jorgeState(page)).weights;
  expect(rows.map(r=>r.weight)).toEqual([220.462,180]);
  await reloadApp(page);
  expect(await reach()).toBe('TypeError');
  expect((await jorgeState(page)).weights).toEqual(rows);
  await expect(page.locator('#latestWeight')).toHaveText('100 kg');
  await setAppNetworkUnavailable(false);
});

test('a form rendered for the old units cannot submit after a same-ID replacement and a display failure',async({page})=>{
  await start(page);
  await page.locator('#bodyweight').fill('180');
  const before=await page.evaluate(()=>{
    const replacement=structuredClone(state);
    replacement.unitPreferences=BigGainsUnits.preference({weightUnit:'kg'});
    commitState(replacement,active);
    state=replacement;
    // The presenter never ran. The old input is still labeled in pounds.
    return localStorage.getItem(ACCOUNT.storageKey);
  });
  await add(page);
  await expect(page.locator('#weightMessage')).toContainText('profile changed');
  expect(await page.evaluate(()=>localStorage.getItem(ACCOUNT.storageKey))).toBe(before);
  await page.locator('#bodyweight').fill('179');
  await add(page);
  expect(await page.evaluate(()=>localStorage.getItem(ACCOUNT.storageKey))).toBe(before);
  await page.evaluate(()=>renderAll());
  await expect(page.locator('#bodyweight')).toHaveValue('');
  await expect(page.locator('#bodyweight')).toHaveAttribute('aria-label','Bodyweight in kg');
});

test('a committed preference survives a failed full render and refreshes the workout load before another edit',async({page})=>{
  const workout=activeWorkout();
  workout.exercises[0].collapsed=false;
  await start(page,{activeWorkout:workout});
  const load=page.locator('#activeExercises input[data-field="weight"][data-ei="0"][data-si="1"]');
  await expect(load).toHaveValue('100');
  await page.locator('.bottom-nav [data-view="more"]').click();
  await page.locator('#openSettings').click();
  await page.evaluate(()=>{renderAll=()=>{throw new Error('Interrupted after commit')}});
  await unit(page);
  await expect(page.locator('#weightUnitError')).toContainText('Unit saved');
  expect((await jorgeState(page)).unitPreferences.weightUnit).toBe('kg');
  await expect(load).toHaveValue('45.359');
  await expect(page.locator('#bodyweight')).toHaveAttribute('aria-label','Bodyweight in kg');
  expect((await jorgeState(page)).activeWorkout.exercises[0].sets[1].weight).toBe(100);
});
