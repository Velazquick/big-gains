import { downloadFile } from './helpers/download.js';
import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { clickCentered, waitForControlledAppShell } from './helpers/app.js';
import { test as outageTest } from './helpers/network-outage.js';
import { createProgramFixture } from './helpers/program.js';
import { blankState, activeWorkout, completedWorkout, installLocalStorageFixture } from './fixtures/local-storage.js';

async function seed(page, { corrupt = null, kind = 'managed-owner', version = 5, empty = false, baseURL = test.info().project.use.baseURL } = {}) {
  const workout = activeWorkout({ startedAt: new Date().toISOString() });
  workout.exercises[0].sets[1].completed = !empty;
  const value = { ...blankState('jorge'), version, workouts: empty ? [] : [completedWorkout()], activeWorkout: workout };
  // Include the existing display default so the compatibility assertion can
  // compare the entire History record without conflating UI normalization.
  if (version !== 5) {
    value.workouts.forEach(entry => entry.exercises.forEach(exercise => { exercise.collapsed = true; }));
    value.weights = [{ weight: 0, date: '2026-10-12T12:00:00.000Z' }];
  }
  await page.context().route('**/*', route => new URL(route.request().url()).origin === new URL(baseURL).origin ? route.continue() : route.abort());
  await page.addInitScript(({ value, corrupt, kind }) => {
    if (localStorage.getItem('__integrity_seed')) return;
    let key = 'big-gains-v2';
    if (kind === 'independent' || kind === 'managed-member') {
      const authUserId = 'synthetic-user', cloudAccountId = 'synthetic-account', cloudProfileId = 'synthetic-profile';
      const clientId = kind === 'independent' ? 'independent-synthetic' : 'jorge';
      const record = { kind, authUserId, cloudAccountId, cloudProfileId, clientId, displayName: 'Synthetic', newlyProvisioned: false, accessKind: 'managed-member' };
      localStorage.setItem('big-gains-runtime-accounts-v1', JSON.stringify({ version: 1, activeAuthUserId: authUserId, accounts: { [authUserId]: record } }));
      value.profileId = clientId;
      key = kind === 'independent' ? `big-gains-cloud-${cloudAccountId}-${cloudProfileId}-v1` : `big-gains-managed-member-${authUserId}-${cloudAccountId}-${cloudProfileId}-v1`;
    } else if (kind === 'guest') { value.profileId = 'guest'; key = 'big-gains-device-guest-v1'; }
    else localStorage.setItem('big-gains-active-profile', 'jorge');
    localStorage.setItem(key, corrupt ?? JSON.stringify(value));
    localStorage.setItem('__integrity_seed', '1');
  }, { value, corrupt, kind });
  await open(page);
}

async function open(page) {
  await page.goto('/');
  await page.waitForFunction(() => window.bigGainsStatePersistence
    && ((window.BigGainsAppRuntime?.initialized
      && (window.BigGainsRuntimeGate?.canInteract() || BigGainsBootGate.status().state === 'recovery'))
      || (bigGainsStatePersistence.writerStatus() === 'occupied' && BigGainsBootGate.status().state === 'recovery')));
}

const raw = page => page.evaluate(() => localStorage.getItem(bigGainsAccounts.registry.loadActive().storageKey));

for (const kind of ['managed-owner', 'independent', 'managed-member', 'guest']) {
  test(`completed History survives stale tab writes in ${kind}`, async ({ page, context }) => {
    await seed(page, { kind });
    const other = await context.newPage();
    await open(other);
    expect(await other.evaluate(() => ({ writer: bigGainsStatePersistence.writerStatus(), sync: typeof window.BigGainsCloudSync }))).toEqual({ writer: 'occupied', sync: 'undefined' });
    expect(await page.evaluate(() => workoutSessionController.complete())).toBe(true);
    const committed = await raw(page);
    expect(JSON.parse(committed).workouts).toHaveLength(2);
    expect(await other.evaluate(committed => {
      try { bigGainsStatePersistence.writeRawOwnedState(bigGainsAccounts.registry.loadActive().storageKey, committed); return null; }
      catch (error) { return error.code; }
    }, committed)).toBe('local-writer-unavailable');
    await other.evaluate(() => {
      try { workoutSessionController.updateSet(0, 1, 'reps', 99); } catch {}
      try { workoutSessionController.complete(); } catch {}
      window.dispatchEvent(new Event('pagehide'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(await raw(other)).toBe(committed);
    await page.close();
    // No automatic promotion of the old in-memory document when the owner exits.
    await other.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    expect(await raw(other)).toBe(committed);
    // page.close resolves before the browser releases its document's lock.
    // Observe teardown without promoting the denied document or sleeping.
    await other.evaluate(() => navigator.locks.request(
      `big-gains-writer:${bigGainsAccounts.runtime.storageNamespace}`,
      { signal: AbortSignal.timeout(3000) }, () => {}));
    expect(await other.evaluate(() => bigGainsStatePersistence.writerStatus())).toBe('occupied');
    expect(await raw(other)).toBe(committed);
    await other.reload();
    await other.waitForFunction(() => BigGainsBootGate.canRender());
    expect(await other.evaluate(() => ({ history: state.workouts.length, active: active?.id ?? null }))).toEqual({ history: 2, active: null });
  });
}

for (const action of ['discard', 'complete', 'replace']) {
  test(`failed ${action} keeps recoverable workout and usable controls`, async ({ page }) => {
    await seed(page);
    const before = await raw(page);
    const result = await page.evaluate(action => {
      const before = structuredClone(active), deadline = state.restTimerEndsAt;
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) { if (key === ACCOUNT.storageKey) throw new DOMException('Synthetic quota', 'QuotaExceededError'); return original.call(this, key, value); };
      let outcome, error;
      try { outcome = workoutSessionController[action](); } catch (e) { error = e.name; }
      Storage.prototype.setItem = original;
      return { outcome, error, before, after: structuredClone(active), deadline, afterDeadline: state.restTimerEndsAt };
    }, action);
    expect(result.outcome).toBe(false);
    expect(result.error).toBeUndefined();
    expect(result.after).toEqual(result.before);
    expect(result.afterDeadline).toBe(result.deadline);
    expect(await raw(page)).toBe(before);
    await expect(page.locator('#activePanel')).toBeVisible();
    await expect(page.locator('#cancelWorkout')).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    expect(JSON.parse(await raw(page)).activeWorkout.id).toBe(result.before.id);
    await page.reload();
    await page.waitForFunction(() => BigGainsBootGate.canRender());
    expect(await page.evaluate(() => active.id)).toBe(result.before.id);
  });
}

test('deferred completion cannot advance a replacement workout', async ({ page }) => {
  await seed(page);
  const result = await page.evaluate(() => {
    const original = requestAnimationFrame, callbacks = [];
    window.requestAnimationFrame = callback => { callbacks.push(callback); return callbacks.length; };
    active.exercises[0].sets.forEach(set => { set.completed = true; });
    active.exercises[0].sets[1].completed = false;
    workoutSessionController.toggleSetCompleted(0, 1);
    const replacement = structuredClone(active);
    replacement.id = 'replacement'; replacement.exercises[0].collapsed = false;
    replacement.exercises.push({ ...structuredClone(replacement.exercises[0]), id: 'lat-pulldown', sets: [{ id: 'new-set', weight: 90, reps: 10, warmup: false, completed: false }] });
    active = replacement; state.activeWorkout = replacement;
    const before = JSON.stringify(replacement);
    callbacks.slice().forEach(callback => callback());
    window.requestAnimationFrame = original;
    return { scheduled: callbacks.length, before, after: JSON.stringify(active) };
  });
  expect(result.scheduled).toBeGreaterThan(0);
  expect(result.after).toBe(result.before);
});

test('corrupt boot preserves original bytes through background and reload', async ({ page }) => {
  const corrupt = '{synthetic-unreadable-workout';
  await seed(page, { corrupt });
  expect(await raw(page)).toBe(corrupt);
  await page.evaluate(() => { window.dispatchEvent(new Event('pagehide')); document.dispatchEvent(new Event('visibilitychange')); });
  expect(await raw(page)).toBe(corrupt);
  await page.reload();
  await page.waitForFunction(() => window.BigGainsAppRuntime?.initialized);
  expect(await raw(page)).toBe(corrupt);
});

for (const corrupt of ['null', '{"version":99,"profileId":"jorge","workouts":[],"weights":[]}', '{"version":5,"profileId":"jorge","workouts":[{"id":"keep-me"}],"weights":[]}']) {
  test(`unreadable structured state remains protected: ${corrupt.slice(0, 24)}`, async ({ page }) => {
    await seed(page, { corrupt });
    expect(await page.evaluate(() => BigGainsBootGate.status().state)).toBe('recovery');
    expect(await page.evaluate(() => {
      try { statePersistenceApi.save(state, active); return null; } catch (error) { return error.code; }
    })).toBe('local-state-unreadable');
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    expect(await raw(page)).toBe(corrupt);
    const { path } = await downloadFile(page, '#downloadRecoveryData');
    expect(await test.step('Download recovery · read file', () => readFile(path, 'utf8'))).toBe(corrupt);
  });
}

// Keep the original unsynchronized corrupt-state cases above. These controls
// exercise the lifetime of the browser's real download, including its file.
async function expectRecoveryFile(download, path, source, profile) {
  expect(download.suggestedFilename()).toBe('big-gains-recovery-' + profile + '.json');
  expect(await download.failure()).toBeNull();
  expect(await test.step('Download recovery · read file', () => readFile(path))).toEqual(Buffer.from(source));
}

test('recovery delivery outlives the caller and reuses one URL until identity changes', async ({ page }) => {
  const corrupt = '\uFEFF{\r\n  "accent": "Café 🏋️",\r\n  "invalid": \u0000  ';
  await seed(page, { corrupt });
  await page.evaluate(() => {
    const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
    const click = HTMLAnchorElement.prototype.click;
    const events = window.delivery = [];
    URL.createObjectURL = blob => { events.push('create'); return create(blob); };
    URL.revokeObjectURL = url => { events.push('revoke'); revoke(url); };
    HTMLAnchorElement.prototype.click = function () {
      if (!this.download.startsWith('big-gains-recovery-')) return click.call(this);
      events.push('request');
      // Fault injection only. Forward the real click once after the app's
      // caller returns, without making a new URL or producing a file.
      queueMicrotask(() => { events.push('forward'); click.call(this); });
    };
  });
  for (let i = 0; i < 2; i++) {
    const { download, path } = await downloadFile(page, '#downloadRecoveryData');
    await expectRecoveryFile(download, path, corrupt, 'jorge');
  }
  expect(await page.evaluate(() => window.delivery)).toEqual(['create', 'request', 'forward', 'request', 'forward']);
  await page.evaluate(() => BigGainsBootGate.beginTransition('auth-sign-out'));
  await expect(page.locator('#downloadRecoveryData')).toBeHidden();
  expect(await page.evaluate(() => window.delivery)).toEqual(['create', 'request', 'forward', 'request', 'forward', 'revoke']);
  expect(await raw(page)).toBe(corrupt);
});

test('recovery delivery retains exact owner evidence offline after storage becomes unavailable', async ({ page, context }) => {
  const corrupt = '{"version":5,"profileId":"independent-synthetic","workouts":[{"id":"retain"}],"weights":[]}\n';
  await seed(page, { corrupt, kind: 'independent' });
  const key = await page.evaluate(() => {
    const key = statePersistenceApi.storageKey;
    localStorage.setItem('big-gains-v2', 'different private profile');
    const get = Storage.prototype.getItem;
    Storage.prototype.getItem = function (name) {
      if (name === key) throw new DOMException('Synthetic read failure', 'SecurityError');
      return get.call(this, name);
    };
    window.restoreRead = () => { Storage.prototype.getItem = get; };
    return key;
  });
  await context.setOffline(true);
  try {
    const button = page.getByRole('button', { name: 'Download saved data for recovery' });
    await button.focus();
    await expect(button).toBeFocused();
    const [download] = await Promise.all([page.waitForEvent('download'), button.press('Enter')]);
    await expectRecoveryFile(download, await download.path(), corrupt, 'independent-synthetic');
  } finally {
    await context.setOffline(false);
    await page.evaluate(() => window.restoreRead());
  }
  expect(await page.evaluate(key => [localStorage.getItem(key), localStorage.getItem('big-gains-v2')], key))
    .toEqual([corrupt, 'different private profile']);
});

test('recovery delivery survives failed preparation and failed dispatch with a real retry', async ({ page }) => {
  const corrupt = '{"version":5,"workouts":[';
  await seed(page, { corrupt });
  await page.evaluate(() => {
    const create = URL.createObjectURL, click = HTMLAnchorElement.prototype.click;
    URL.createObjectURL = () => {
      URL.createObjectURL = create;
      throw new Error('Synthetic object URL refusal');
    };
    HTMLAnchorElement.prototype.click = function () {
      HTMLAnchorElement.prototype.click = click;
      throw new Error('Synthetic dispatch refusal');
    };
  });
  const button = page.locator('#downloadRecoveryData');
  const status = page.locator('#recoveryDownloadStatus');
  for (const phase of ['prepare', 'start']) {
    await button.click();
    await expect(status).toContainText('could not ' + phase);
    await expect(status).toContainText('Try again');
    await expect(button).toBeEnabled();
    expect(await raw(page)).toBe(corrupt);
  }
  const { download, path } = await downloadFile(page, '#downloadRecoveryData');
  await expectRecoveryFile(download, path, corrupt, 'jorge');
  await expect(status).toContainText('Check');
  expect(await raw(page)).toBe(corrupt);
});

test('recovery delivery of empty retained evidence works when shell initialization fails', async ({ page }) => {
  await page.route('**/shell-init.js*', route => route.abort());
  await seed(page, { corrupt: '' });
  await page.waitForFunction(() => BigGainsRuntimeGate.status().state === 'recovery');
  await expect(page.locator('.app-shell')).toHaveAttribute('aria-hidden', 'true');
  const { download, path } = await downloadFile(page, '#downloadRecoveryData');
  await expectRecoveryFile(download, path, '', 'jorge');
  expect(await raw(page)).toBe('');
});

test('valid recovery state keeps normal exact backup and does not offer raw recovery', async ({ page }) => {
  await seed(page, { corrupt: JSON.stringify({ ...blankState('jorge'), workouts: [completedWorkout()] }) });
  await expect(page.locator('#downloadRecoveryData')).toHaveCount(0);
  await page.locator('.bottom-nav [data-view="more"]').click();
  await page.locator('#openSettings').click();
  const expected = await page.evaluate(() => JSON.stringify(state, null, 2));
  const { download, path } = await downloadFile(page, '#exportData');
  expect(download.suggestedFilename()).toMatch(/^big-gains-backup-\d{4}-\d{2}-\d{2}\.json$/);
  expect(await download.failure()).toBeNull();
  expect(await readFile(path)).toEqual(Buffer.from(expected));
});

test('recovery delivery refuses to substitute a blank when reading fails at startup', async ({ page }) => {
  const corrupt = '{"private":"original data"}';
  await page.addInitScript(() => {
    const get = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      if (key === 'big-gains-v2') throw new DOMException('Synthetic denied read', 'SecurityError');
      return get.call(this, key);
    };
    window.restoreRead = () => { Storage.prototype.getItem = get; };
  });
  await seed(page, { corrupt });
  await expect(page.locator('#bootShellDetail')).toContainText('Check site storage access and reload');
  await expect(page.locator('#downloadRecoveryData')).toHaveCount(0);
  await page.evaluate(() => window.restoreRead());
  expect(await raw(page)).toBe(corrupt);
});

test('recovery delivery retires the file and button with the cached document writer', async ({ page }) => {
  await seed(page, { corrupt: 'null' });
  const { download, path } = await downloadFile(page, '#downloadRecoveryData');
  await expectRecoveryFile(download, path, 'null', 'jorge');
  expect(await page.evaluate(() => {
    const revoke = URL.revokeObjectURL.bind(URL);
    let released = 0;
    URL.revokeObjectURL = url => { released++; revoke(url); };
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    document.querySelector('#downloadRecoveryData').click();
    return [bigGainsStatePersistence.writerStatus(), released];
  })).toEqual(['retired', 1]);
  await expect(page.locator('#downloadRecoveryData')).toBeHidden();
  expect(await raw(page)).toBe('null');
});

test('external drift cannot be legitimized by loading again or raw recovery writes', async ({ page }) => {
  await seed(page);
  const result = await page.evaluate(() => {
    const newer = JSON.stringify({ ...state, activeWorkout: null, workouts: [{ ...state.workouts[0], id: 'newer-authority' }, ...state.workouts] });
    localStorage.setItem(ACCOUNT.storageKey, newer);
    statePersistenceApi.load();
    const errors = [];
    for (const action of [() => statePersistenceApi.save(state, active), () => bigGainsStatePersistence.writeRawOwnedState(ACCOUNT.storageKey, '{}'), () => bigGainsStatePersistence.removeRawOwnedState(ACCOUNT.storageKey)]) {
      try { action(); errors.push(null); } catch (error) { errors.push(error.code); }
    }
    window.dispatchEvent(new Event('pagehide'));
    return { newer, stored: localStorage.getItem(ACCOUNT.storageKey), errors };
  });
  expect(result.errors.every(Boolean)).toBe(true);
  expect(result.stored).toBe(result.newer);
  await page.reload();
  await page.waitForFunction(() => BigGainsBootGate.canRender());
  expect(await page.evaluate(() => state.workouts[0].id)).toBe('newer-authority');
});

test('cached document retires its profile and queue write ownership', async ({ page, context }) => {
  await seed(page);
  const before = await raw(page);
  const result = await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    BigGainsBootGate.authorize();
    let error;
    try { statePersistenceApi.save(state, active); } catch (failure) { error = failure.code; }
    return { error, gate: BigGainsBootGate.status().state, writer: bigGainsStatePersistence.writerStatus() };
  });
  expect(result).toEqual({ error: 'local-writer-unavailable', gate: 'recovery', writer: 'retired' });
  expect(await raw(page)).toBe(before);
  const other = await context.newPage();
  await open(other);
  expect(await other.evaluate(() => bigGainsStatePersistence.writerStatus())).toBe('owned');
  expect(await raw(other)).toBe(before);
});

test('failed Finish can retry exactly once without duplicating completed History', async ({ page }) => {
  await seed(page);
  const result = await page.evaluate(() => {
    const before = localStorage.getItem(ACCOUNT.storageKey), original = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) { if (key === ACCOUNT.storageKey) throw new DOMException('Interrupted', 'QuotaExceededError'); return original.call(this, key, value); };
    const failed = workoutSessionController.complete();
    const unchanged = localStorage.getItem(ACCOUNT.storageKey) === before;
    Storage.prototype.setItem = original;
    return { failed, unchanged, success: workoutSessionController.complete(), repeated: workoutSessionController.complete(), stored: JSON.parse(localStorage.getItem(ACCOUNT.storageKey)) };
  });
  expect(result.failed).toBe(false);
  expect(result.unchanged).toBe(true);
  expect(result.success).toBe(true);
  expect(result.repeated).toBe(false);
  expect(result.stored.workouts).toHaveLength(2);
  expect(result.stored.activeWorkout).toBeNull();
});

test('post-commit sync capture failure cannot restore completed session', async ({ page }) => {
  await seed(page);
  const result = await page.evaluate(() => {
    const original = queueMicrotask;
    window.queueMicrotask = () => { throw new Error('Synthetic capture setup failure'); };
    const success = workoutSessionController.complete();
    window.queueMicrotask = original;
    return { success, active: active?.id ?? null, stored: JSON.parse(localStorage.getItem(ACCOUNT.storageKey)) };
  });
  expect(result.success).toBe(true);
  expect(result.active).toBeNull();
  expect(result.stored.activeWorkout).toBeNull();
  expect(result.stored.workouts).toHaveLength(2);
  await page.reload();
  await page.waitForFunction(() => BigGainsBootGate.canRender());
  expect(await page.evaluate(() => active)).toBeNull();
});

test('unreadable queue cannot be replaced by a new operation', async ({ page }) => {
  await seed(page);
  const result = await page.evaluate(() => {
    const key = '__synthetic_queue', corrupt = '{pending-evidence';
    localStorage.setItem(key, corrupt);
    const queue = BigGainsCloud.createDurableQueue({ key });
    const operation = BigGainsCloud.createOperation({ owner: { accountId: 'synthetic', profileId: 'synthetic' }, entityType: 'workouts', entityId: 'synthetic-workout', mutation: 'upsert', payload: { id: 'synthetic-workout' }, version: 1, updatedAt: '2026-10-12T12:00:00.000Z' });
    let error;
    try { queue.enqueue(operation); } catch (failure) { error = failure.message; }
    return { error, stored: localStorage.getItem(key), corrupt, pending: queue.pending().length };
  });
  expect(result.error).toContain('original data is protected');
  expect(result.stored).toBe(result.corrupt);
  expect(result.pending).toBe(0);
});

for (const version of [2, 3, 4]) {
  test(`valid schema ${version} preserves performed History and remains writable`, async ({ page }) => {
    await seed(page, { version });
    const before = JSON.parse(await raw(page)).workouts;
    expect(await page.evaluate(() => statePersistenceApi.status().writable)).toBe(true);
    await page.evaluate(() => saveState());
    expect(JSON.parse(await raw(page)).workouts).toEqual(before);
    expect(JSON.parse(await raw(page)).version).toBe(5);
    expect(JSON.parse(await raw(page)).weights).toEqual([{ weight: 0, date: '2026-10-12T12:00:00.000Z' }]);
  });
}

test('storage read fault cannot bootstrap an empty profile over existing data', async ({ page }) => {
  await page.addInitScript(() => {
    const original = Storage.prototype.getItem;
    Storage.prototype.getItem = function(key) {
      if (key === 'big-gains-v2') throw new DOMException('Synthetic unavailable storage', 'SecurityError');
      return original.call(this, key);
    };
    window.__restoreStorageRead = () => { Storage.prototype.getItem = original; };
  });
  await seed(page);
  expect(await page.evaluate(() => BigGainsBootGate.status().state)).toBe('recovery');
  await page.evaluate(() => window.__restoreStorageRead());
  const before = await raw(page);
  expect(JSON.parse(before).workouts).toHaveLength(1);
  expect(await page.evaluate(() => {
    try { statePersistenceApi.save(state, active); return null; } catch (error) { return error.code; }
  })).toBe('local-state-unreadable');
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  expect(await raw(page)).toBe(before);
});

test('inactive corrupt managed profile cannot be replaced by recovery or rollback', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('big-gains-alexa-v1', '{inactive-evidence'));
  await seed(page);
  const result = await page.evaluate(() => {
    const key = bigGainsStatePersistence.storageKeyForProfile('alexa'), before = localStorage.getItem(key), errors = [];
    for (const action of [() => bigGainsStatePersistence.writeRawOwnedState(key, '{}'), () => bigGainsStatePersistence.removeRawOwnedState(key)]) {
      try { action(); errors.push(null); } catch (error) { errors.push(error.code); }
    }
    return { before, after: localStorage.getItem(key), errors };
  });
  expect(result.before).toBe('{inactive-evidence');
  expect(result.after).toBe(result.before);
  expect(result.errors).toEqual(['local-state-unreadable', 'local-state-unreadable']);
});

test('offline Finish persists authoritative History without awaiting cloud acknowledgement', async ({ page, context }) => {
  await seed(page);
  await context.setOffline(true);
  expect(await page.evaluate(() => workoutSessionController.complete())).toBe(true);
  const committed = await raw(page);
  expect(JSON.parse(committed).workouts).toHaveLength(2);
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  expect(await raw(page)).toBe(committed);
  await context.setOffline(false);
  await page.reload();
  await page.waitForFunction(() => BigGainsBootGate.canRender());
  expect(await page.evaluate(() => state.workouts.length)).toBe(2);
  expect(await page.evaluate(() => active)).toBeNull();
});

test('failed backup import preserves live and durable training through background save and reload', async ({ page }) => {
  await seed(page);
  const before = await raw(page), beforeMemory = await page.evaluate(() => ({ history: structuredClone(state.workouts), active: structuredClone(active) }));
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) { if (key === ACCOUNT.storageKey) throw new DOMException('Synthetic quota', 'QuotaExceededError'); return original.call(this, key, value); };
    window.__restoreStorageWrite = () => { Storage.prototype.setItem = original; };
  });
  page.once('dialog', dialog => { expect(dialog.message()).toContain('Your existing training is unchanged'); return dialog.accept(); });
  await page.locator('#importData').setInputFiles({ name: 'synthetic-backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(blankState('jorge'))) });
  await expect(page.locator('#importData')).toHaveValue('');
  expect(await raw(page)).toBe(before);
  expect(await page.evaluate(() => ({ history: structuredClone(state.workouts), active: structuredClone(active) }))).toEqual(beforeMemory);
  await page.evaluate(() => { window.__restoreStorageWrite(); window.dispatchEvent(new Event('pagehide')); });
  expect(JSON.parse(await raw(page)).workouts).toEqual(beforeMemory.history);
  expect(JSON.parse(await raw(page)).activeWorkout).toEqual(beforeMemory.active);
  await page.reload();
  await page.waitForFunction(() => BigGainsBootGate.canRender());
  expect(await page.evaluate(() => active.id)).toBe(beforeMemory.active.id);
  expect(await page.evaluate(() => state.workouts)).toEqual(beforeMemory.history);
});

const mark = (page, index) => page.locator('[data-complete-set][data-ei="0"][data-si="' + index + '"]');

async function failProfileWrite(page, attempt = 0) {
  await page.evaluate(attempt => {
    const key = bigGainsAccounts.registry.loadActive().storageKey;
    const original = Storage.prototype.setItem;
    window.__profileAttempts = 0;
    window.__restoreProfile = () => { Storage.prototype.setItem = original; };
    Storage.prototype.setItem = function (name, value) {
      if (name === key && (++window.__profileAttempts === attempt || !attempt)) {
        throw new DOMException('Injected profile quota', 'QuotaExceededError');
      }
      return original.call(this, name, value);
    };
  }, attempt);
}

test('set transaction rejects hidden completion through clock, edit, pagehide and Finish', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 375, height: 812 });
  await seed(page, { kind: 'independent', empty: true });
  await clickCentered(page.locator('[data-exercise-unit="kg"][data-ei="0"]'));
  const field = page.locator('input[data-field="weight"][data-ei="0"][data-si="1"]');
  await field.fill('67.5');
  await field.blur();
  const before = await raw(page);
  const memory = await page.evaluate(() => {
    window.__owner = active;
    window.__queueBefore = structuredClone(BigGainsCloudSync.queue.pending());
    window.__captures = [];
    for (const name of ['BigGainsCloudSync', 'BigGainsProgramPortability']) {
      const port = window[name];
      window[name] = { ...port, captureLocalSnapshot(...args) {
        window.__captures.push({ name, completed: active?.exercises[0].sets[1].completed });
        return port.captureLocalSnapshot(...args);
      } };
    }
    return structuredClone(active);
  });
  await failProfileWrite(page);
  const button = mark(page, 1);
  await button.focus();
  await button.press('Space');
  const after = await page.evaluate(() => {
    renderWorkoutClock();
    return { active: structuredClone(active), same: active === window.__owner, deadline: state.restTimerEndsAt,
      enabled: !document.querySelector('#finishWorkout').disabled, captures: window.__captures, attempts: window.__profileAttempts };
  });
  expect(after).toEqual({ active: memory, same: true, deadline: null, enabled: false, captures: [], attempts: 1 });
  expect(await raw(page)).toBe(before);
  expect(await page.evaluate(() => BigGainsCloudSync.queue.pending())).toEqual(await page.evaluate(() => window.__queueBefore));
  await expect(button).toBeFocused();
  await expect(button).toHaveAttribute('aria-pressed', 'false');
  await expect(field).toHaveValue('67.5');
  await expect(page.locator('#setSaveFeedback[role=alert]')).toContainText(/not saved.*try again/i);
  await expect(page.locator('#setSaveFeedback')).toBeInViewport();
  expect(await page.evaluate(() => {
    window.__restoreProfile();
    return workoutSessionController.complete();
  })).toBe(false);
  await expect(page.locator('#workoutCompletion')).toBeHidden();
  await page.locator('input[data-field="reps"][data-ei="0"][data-si="2"]').fill('9');
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  expect(await page.evaluate(() => window.__captures.some(item => item.completed))).toBe(false);
  const saved = JSON.parse(await raw(page));
  expect(saved.activeWorkout.exercises[0].sets[1]).toEqual(memory.exercises[0].sets[1]);
  expect(saved.workouts).toEqual([]);
  expect(saved.prs).toEqual(JSON.parse(before).prs);
  expect(errors).toEqual([]);
});

test('set transaction keeps accepted work through failed undo and failed heavier set, including the receipt', async ({ page }) => {
  await seed(page, { kind: 'managed-member', empty: true });
  await clickCentered(mark(page, 1));
  await page.locator('input[data-field="weight"][data-ei="0"][data-si="2"]').fill('300');
  const before = await raw(page);
  const accepted = JSON.parse(before);
  expect(accepted.restTimerEndsAt).toBeGreaterThan(0);
  await failProfileWrite(page);
  await clickCentered(mark(page, 1));
  await expect(mark(page, 1)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#setSaveFeedback')).toContainText(/still complete/i);
  await clickCentered(mark(page, 2));
  expect(await raw(page)).toBe(before);
  expect(await page.evaluate(() => {
    renderWorkoutClock();
    return [active.exercises[0].sets.map(set => set.completed), state.restTimerEndsAt, workoutTimerController.getStatus().tickerActive];
  })).toEqual([[false, true, false, false], accepted.restTimerEndsAt, true]);
  await page.evaluate(() => window.__restoreProfile());
  await clickCentered(page.locator('#finishWorkout'));
  await expect(page.locator('#workoutCompletion')).toBeVisible();
  const finished = JSON.parse(await raw(page));
  expect(finished.workouts).toHaveLength(1);
  expect(finished.workouts[0].exercises[0].sets).toEqual([accepted.activeWorkout.exercises[0].sets[1]]);
  expect(finished.prs).toEqual(await page.evaluate(() => derivePersonalRecords().records));
  await expect(page.locator('#completionWorkingSets')).toHaveText('1');
  await expect(page.locator('.completion-set-value')).toHaveText(['100 lb × 8']);
  await expect(page.locator('#workoutCompletion')).not.toContainText('300 lb');
});

outageTest('set transaction offline warm-up failure, reload, retry and successful undo', async ({ page, baseURL, setAppNetworkUnavailable }) => {
  await seed(page, { empty: true, baseURL });
  await waitForControlledAppShell(page);
  await setAppNetworkUnavailable(true);
  try {
    const before = await raw(page);
    await failProfileWrite(page);
    await clickCentered(mark(page, 0));
    await clickCentered(mark(page, 0));
    expect(await raw(page)).toBe(before);
    expect(await page.evaluate(() => [active.exercises[0].sets[0].completed, state.restTimerEndsAt, window.__profileAttempts])).toEqual([false, null, 2]);
    await page.evaluate(() => { window.__restoreProfile(); window.dispatchEvent(new Event('pagehide')); });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(mark(page, 0)).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('#finishWorkout')).toBeDisabled();
    await clickCentered(mark(page, 0));
    const saved = JSON.parse(await raw(page));
    expect(saved.activeWorkout.exercises[0].sets.map(set => set.completed)).toEqual([true, false, false, false]);
    expect(saved.restTimerEndsAt).toBeGreaterThan(0);
    await expect(page.locator('#setSaveFeedback')).toBeEmpty();
    await clickCentered(mark(page, 0));
    const undone = JSON.parse(await raw(page));
    expect(undone.activeWorkout.exercises[0].sets[0].completed).toBe(false);
    expect(undone.restTimerEndsAt).toBe(saved.restTimerEndsAt);
  } finally {
    await setAppNetworkUnavailable(false);
  }
});

test('set transaction cannot overwrite newer profile bytes or bypass sticky protection', async ({ page }) => {
  await seed(page, { empty: true });
  const newer = await page.evaluate(() => {
    const key = bigGainsAccounts.registry.loadActive().storageKey;
    const value = JSON.parse(localStorage.getItem(key));
    value.activeWorkout.id = 'replacement';
    localStorage.setItem(key, JSON.stringify(value));
    return localStorage.getItem(key);
  });
  await clickCentered(mark(page, 1));
  expect(await page.evaluate(() => [active.exercises[0].sets[1].completed, statePersistenceApi.status().writable,
    workoutSessionController.toggleSetCompleted(0, 1), workoutSessionController.complete()])).toEqual([false, false, false, false]);
  expect(await raw(page)).toBe(newer);
  await expect(page.locator('#setSaveFeedback')).toContainText(/reopen/i);
});

test('set transaction survives rejected rest write and backup capture without replaying a set', async ({ page }) => {
  await seed(page, { empty: true });
  await page.evaluate(() => {
    window.__backup = [];
    window.BigGainsCloudSync = { ...BigGainsCloudSync, captureLocalSnapshot() {
      window.__backup.push(active?.exercises[0].sets[1].completed);
      return Promise.reject(new Error('synthetic backup'));
    } };
  });
  await failProfileWrite(page, 2);
  await clickCentered(mark(page, 1));
  const saved = JSON.parse(await raw(page));
  expect(saved.activeWorkout.exercises[0].sets[1].completed).toBe(true);
  expect(saved.restTimerEndsAt).toBeNull();
  expect(await page.evaluate(() => [active.exercises[0].sets[1].completed, state.restTimerEndsAt,
    workoutTimerController.getStatus().tickerActive, window.__profileAttempts, window.__backup])).toEqual([true, null, false, 2, [true]]);
  await expect(mark(page, 1)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#setSaveFeedback')).toContainText(/set saved.*rest/i);
  await page.evaluate(() => window.__restoreProfile());
  await page.reload();
  await expect(mark(page, 1)).toHaveAttribute('aria-pressed', 'true');
  expect(JSON.parse(await raw(page)).restTimerEndsAt).toBeNull();
});

test('set transaction advances a Program exactly once after a retry, never on rejection', async ({ page }) => {
  await installLocalStorageFixture(page, 'blankJorge');
  await open(page);
  await createProgramFixture(page);
  const origin = await page.evaluate(() => {
    const session = BigGainsProgramSetup.startNextProgramSession();
    workoutSessionController.updateSet(0, 1, 'weight', 200);
    workoutSessionController.updateSet(0, 1, 'reps', 5);
    renderActive();
    return session.programOrigin;
  });
  const before = await raw(page);
  expect(JSON.parse(before).programCapture.sequenceState.nextSlotIndex).toBe(0);
  await failProfileWrite(page);
  await clickCentered(mark(page, 1));
  const rejected = await page.evaluate(() => {
    window.__restoreProfile();
    return { result: workoutSessionController.complete(), origin: active?.programOrigin,
      sequence: state.programCapture.sequenceState, history: state.workouts };
  });
  expect(rejected).toEqual({ result: false, origin, sequence: JSON.parse(before).programCapture.sequenceState, history: [] });
  expect(await raw(page)).toBe(before);
  await clickCentered(mark(page, 1));
  await expect(mark(page, 1)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#setSaveFeedback')).toBeEmpty();
  expect(JSON.parse(await raw(page)).programCapture.sequenceState.nextSlotIndex).toBe(0);
  await clickCentered(page.locator('#finishWorkout'));
  await expect(page.locator('#completionWorkingSets')).toHaveText('1');
  expect(await page.evaluate(() => workoutSessionController.complete())).toBe(false);
  const saved = JSON.parse(await raw(page));
  expect(saved.programCapture.sequenceState.nextSlotIndex).toBe(1);
  expect(saved.workouts).toHaveLength(1);
  expect(saved.workouts[0].id).toBe(JSON.parse(before).activeWorkout.id);
  expect(saved.workouts[0].programOrigin).toEqual(origin);
});

test('set transaction rejects retired writer and delayed advancement after pagehide', async ({ page }) => {
  await seed(page, { empty: true });
  const outcome = await page.evaluate(() => {
    const schedule = window.requestAnimationFrame, callbacks = [];
    window.requestAnimationFrame = callback => callbacks.push(callback);
    try {
      active.exercises[0].sets.length = 2;
      const accepted = workoutSessionController.toggleSetCompleted(0, 1);
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      const before = localStorage.getItem(ACCOUNT.storageKey);
      callbacks.slice().forEach(callback => callback());
      const undo = workoutSessionController.toggleSetCompleted(0, 1);
      return { accepted, undo, writer: bigGainsStatePersistence.writerStatus(),
        same: localStorage.getItem(ACCOUNT.storageKey) === before, completed: active.exercises[0].sets[1].completed,
        collapsed: active.exercises[0].collapsed, finish: workoutSessionController.complete() };
    } finally { window.requestAnimationFrame = schedule; }
  });
  expect(outcome).toEqual({ accepted: true, undo: false, writer: 'retired', same: true, completed: true, collapsed: false, finish: false });
});

test('set transaction keeps a confirmed set through a broken renderer and backup setup', async ({ page }) => {
  await seed(page, { empty: true });
  const result = await page.evaluate(() => {
    const box = document.getElementById('activeExercises'), enqueue = window.queueMicrotask;
    Object.defineProperty(box, 'innerHTML', { configurable: true, set() { throw new Error('synthetic renderer'); } });
    window.queueMicrotask = () => { throw new Error('synthetic backup setup'); };
    try {
      const accepted = workoutSessionController.toggleSetCompleted(0, 1);
      return { accepted, id: active.id, completed: active.exercises[0].sets[1].completed, deadline: state.restTimerEndsAt };
    } finally {
      delete box.innerHTML;
      window.queueMicrotask = enqueue;
    }
  });
  expect(result).toMatchObject({ accepted: true, completed: true, id: 'active-push-1' });
  expect(result.deadline).toBeGreaterThan(0);
  await expect(page.locator('#setSaveFeedback')).toContainText(/saved.*reopen/i);
  await expect(mark(page, 1)).toBeDisabled();
  await page.reload();
  await expect(mark(page, 1)).toHaveAttribute('aria-pressed', 'true');
  const saved = JSON.parse(await raw(page));
  expect(saved.restTimerEndsAt).toBe(result.deadline);
  expect(saved.activeWorkout.id).toBe(result.id);
  expect(saved.activeWorkout.exercises[0].sets.map(set => set.completed)).toEqual([false, true, false, false]);
});

test('set transaction respects managed recovery protection without depending on backup availability', async ({ page }) => {
  await seed(page, { kind: 'managed-member', empty: true });
  const before = await raw(page);
  const result = await page.evaluate(() => {
    const recovery = window.BigGainsManagedProfileRecovery;
    window.BigGainsManagedProfileRecovery = { ...recovery, suppressingLocalSave: () => true };
    try {
      const accepted = workoutSessionController.toggleSetCompleted(0, 1);
      return { accepted, completed: active.exercises[0].sets[1].completed, deadline: state.restTimerEndsAt };
    } finally { window.BigGainsManagedProfileRecovery = recovery; }
  });
  expect(result).toEqual({ accepted: false, completed: false, deadline: null });
  expect(await raw(page)).toBe(before);
  await expect(page.locator('#setSaveFeedback')).toContainText(/recovery/i);
  await page.evaluate(() => { window.BigGainsCloudSync = null; });
  await clickCentered(mark(page, 1));
  const saved = JSON.parse(await raw(page));
  expect(saved.activeWorkout.exercises[0].sets[1].completed).toBe(true);
  expect(saved.restTimerEndsAt).toBeGreaterThan(0);
});

const measurementInput = (page, index, field = 'weight') => page.locator('input[data-ei="0"][data-si="' + index + '"][data-field="' + field + '"]');

test('mutation boundary keeps a failed edit as a local draft through clock, other saves and Finish', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await seed(page, { kind: 'independent', empty: true });
  await clickCentered(mark(page, 1));
  const field = measurementInput(page, 1);
  const before = await raw(page);
  const accepted = JSON.parse(before);
  await page.waitForFunction(() => !BigGainsCloudSync.status().capturePending);
  const queue = await page.evaluate(() => {
    window.__signals = [];
    for (const name of ['BigGainsCloudSync', 'BigGainsProgramPortability']) {
      const port = window[name];
      window[name] = { ...port, captureLocalSnapshot(...args) {
        const view = args[1]?.stateSnapshot?.activeWorkout || active;
        window.__signals.push([name, view?.exercises[0].sets[1].weight]);
        return port.captureLocalSnapshot(...args);
      } };
    }
    return BigGainsCloudSync.queue.pending();
  });
  await failProfileWrite(page);
  await field.fill('205');
  expect(await page.evaluate(() => {
    renderWorkoutClock();
    return [active.exercises[0].sets[1].weight, state.restTimerEndsAt, window.__signals, BigGainsCloudSync.queue.pending()];
  })).toEqual([100, accepted.restTimerEndsAt, [], queue]);
  expect(await raw(page)).toBe(before);
  await expect(field).toHaveValue('205');
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('[data-edit-draft]')).toContainText(/100/);
  await expect(page.locator('#finishWorkout')).toBeDisabled();
  await page.evaluate(() => window.__restoreProfile());
  await field.fill('209.5');
  expect(await page.evaluate(() => workoutSessionController.complete())).toBe(false);
  await measurementInput(page, 2, 'reps').fill('12');
  await page.evaluate(() => { window.dispatchEvent(new Event('pagehide')); renderActive(); });
  await expect(field).toHaveValue('209.5');
  expect(await page.evaluate(() => window.__signals.every(([, value]) => value === 100))).toBe(true);
  const updated = JSON.parse(await raw(page));
  expect(updated.activeWorkout.exercises[0].sets[1].weight).toBe(100);
  expect(updated.activeWorkout.exercises[0].sets[2].reps).toBe(12);
  await clickCentered(page.locator('[data-restore-edit]'));
  await expect(field).toHaveValue('100');
  await expect(field).toBeFocused();
  await clickCentered(page.locator('#finishWorkout'));
  await expect(page.locator('.completion-set-value')).toHaveText(['100 lb × 8']);
  const finished = JSON.parse(await raw(page));
  expect(finished.workouts[0].exercises[0].sets).toEqual([accepted.activeWorkout.exercises[0].sets[1]]);
  expect(finished.prs).toEqual(await page.evaluate(() => derivePersonalRecords().records));
});

test('mutation boundary requires fresh confirmation after a rejected working set removal', async ({ page }) => {
  await seed(page);
  const before = await raw(page);
  const remove = page.locator('[data-remove-set][data-ei="0"][data-si="1"]');
  await clickCentered(remove);
  await failProfileWrite(page);
  await remove.focus();
  const position = await page.evaluate(() => window.scrollY);
  await remove.press('Space');
  expect(await page.evaluate(() => active.exercises[0].sets.map(set => set.id))).toEqual(
    JSON.parse(before).activeWorkout.exercises[0].sets.map(set => set.id));
  expect(await raw(page)).toBe(before);
  await expect(remove).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(position);
  await expect(remove).not.toHaveClass(/is-confirming/);
  await expect(page.locator('#setSaveFeedback')).toContainText(/not saved/i);
  await page.evaluate(() => window.__restoreProfile());
  await clickCentered(remove);
  await expect(remove).toHaveClass(/is-confirming/);
  expect(await raw(page)).toBe(before);
  await clickCentered(remove);
  expect(JSON.parse(await raw(page)).activeWorkout.exercises[0].sets.map(set => set.id)).toEqual(
    ['active-warmup-1','active-working-2','active-working-3']);
});

outageTest('mutation boundary retries an offline kg warm-up exactly once and reloads only accepted facts', async ({ page, baseURL, setAppNetworkUnavailable }) => {
  await seed(page, { empty: true, baseURL });
  await waitForControlledAppShell(page);
  await clickCentered(page.locator('[data-exercise-unit="kg"][data-ei="0"]'));
  const field = measurementInput(page, 0);
  await setAppNetworkUnavailable(true);
  try {
    await failProfileWrite(page);
    await field.fill('');
    const retry = page.locator('[data-retry-edit]');
    await field.fill('22.75');
    await clickCentered(retry);
    expect(await page.evaluate(() => [window.__profileAttempts, active.exercises[0].sets[0].weight])).toEqual([2, 45]);
    await page.evaluate(() => {
      window.__restoreProfile();
      window.__oldRetry = document.querySelector('[data-retry-edit]');
      window.__captures = 0;
      window.BigGainsCloudSync = { ...BigGainsCloudSync, captureLocalSnapshot() {
        window.__captures++;
        return Promise.reject(new Error('offline synthetic'));
      } };
    });
    await clickCentered(retry);
    await expect(retry).toHaveCount(0);
    await expect(field).toHaveValue('22.75');
    await page.evaluate(() => window.__oldRetry.click());
    expect(await page.evaluate(() => window.__captures)).toBe(1);
    const saved = JSON.parse(await raw(page));
    expect(saved.activeWorkout.exercises[0].sets[0].weight).toBeCloseTo(22.75 / 0.45359237, 7);
    expect(saved.restTimerEndsAt).toBeNull();
    await failProfileWrite(page);
    await measurementInput(page, 1).fill('199');
    await expect(retry).toBeVisible();
    await page.evaluate(() => window.__restoreProfile());
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(field).toHaveValue('22.75');
    await expect(measurementInput(page, 1)).toHaveValue('45.359');
    await expect(retry).toHaveCount(0);
    expect(JSON.parse(await raw(page)).activeWorkout.id).toBe(saved.activeWorkout.id);
  } finally { await setAppNetworkUnavailable(false); }
});

test('mutation boundary keeps Program facts, backup inputs and receipt through a failed step and removal', async ({ page }) => {
  await installLocalStorageFixture(page, 'blankJorge');
  await open(page);
  await createProgramFixture(page);
  const origin = await page.evaluate(() => {
    const session = BigGainsProgramSetup.startNextProgramSession();
    workoutSessionController.updateSet(0, 1, 'weight', 195);
    workoutSessionController.updateSet(0, 1, 'reps', 5);
    workoutSessionController.toggleSetCompleted(0, 1);
    return session.programOrigin;
  });
  const before = await raw(page);
  const row = JSON.parse(before).activeWorkout.exercises[0].sets[1];
  await failProfileWrite(page);
  const rejected = await page.evaluate(() => {
    const c = workoutSessionController;
    return [c.adjustSet(0, 1, 'weight', 5), c.removeSet(0, 1, {confirmed:true}).removed,
      c.removeExercise(0, {confirmed:true}).removed, c.swapExercise(0, 'lat-pulldown', {confirmed:true}).swapped];
  });
  expect(rejected).toEqual([false, false, false, false]);
  expect(await raw(page)).toBe(before);
  await page.evaluate(() => {
    window.__restoreProfile();
    window.__completedCaptures = [];
    const port = window.BigGainsProgramPortability;
    window.BigGainsProgramPortability = { ...port, captureLocalSnapshot(profileId, options) {
      window.__completedCaptures.push(structuredClone(options.stateSnapshot.workouts[0]));
      return port.captureLocalSnapshot(profileId, options);
    } };
  });
  await clickCentered(page.locator('#finishWorkout'));
  await expect(page.locator('#completionWorkingSets')).toHaveText('1');
  await expect(page.locator('.completion-set-value')).toHaveText(['195 lb × 5']);
  const saved = JSON.parse(await raw(page));
  expect(saved.workouts).toHaveLength(1);
  expect(saved.workouts[0].exercises[0].sets).toEqual([row]);
  expect(saved.workouts[0].programOrigin).toEqual(origin);
  expect(saved.programCapture.sequenceState.nextSlotIndex).toBe(1);
  const captures = await page.evaluate(() => window.__completedCaptures);
  expect(captures.length).toBeGreaterThan(0);
  for (const workout of captures) expect(workout.exercises[0].sets).toEqual([row]);
});

test('mutation boundary stops retries from a stale account or replaced session', async ({ page }) => {
  await seed(page, { kind: 'independent', empty: true });
  const newer = await page.evaluate(() => {
    const key = bigGainsAccounts.registry.loadActive().storageKey;
    const value = JSON.parse(localStorage.getItem(key));
    value.activeWorkout.exercises[0].sets[1].weight = 145;
    localStorage.setItem(key, JSON.stringify(value));
    return localStorage.getItem(key);
  });
  await measurementInput(page, 1).fill('210');
  await clickCentered(page.locator('[data-retry-edit]'));
  await expect(page.locator('#setSaveFeedback')).toContainText(/reopen/i);
  expect(await page.evaluate(() => active.exercises[0].sets[1].weight)).toBe(100);
  expect(await raw(page)).toBe(newer);
  await page.evaluate(() => {
    const button = document.querySelector('[data-retry-edit]');
    const replacement = structuredClone(active);
    replacement.exercises[0].sets[1].weight = 88;
    state.activeWorkout = active = replacement;
    button.click();
    renderActive();
  });
  await expect(measurementInput(page, 1)).toHaveValue('88');
  await expect(page.locator('[data-retry-edit]')).toHaveCount(0);
  expect(await raw(page)).toBe(newer);
});

test('mutation boundary disables stale controls if a committed removal cannot render', async ({ page }) => {
  await seed(page);
  const result = await page.evaluate(() => {
    const box = document.getElementById('activeExercises'), enqueue = window.queueMicrotask;
    Object.defineProperty(box, 'innerHTML', { configurable: true, set() { throw new Error('synthetic display'); } });
    window.queueMicrotask = () => { throw new Error('synthetic capture'); };
    try { return workoutSessionController.removeSet(0, 1, { confirmed: true }); }
    finally { delete box.innerHTML; window.queueMicrotask = enqueue; }
  });
  expect(result.removed).toBe(true);
  await expect(page.locator('#setSaveFeedback')).toContainText(/saved.*reopen/i);
  await expect(page.locator('[data-remove-set][data-ei="0"][data-si="1"]')).toBeDisabled();
  const ids = ['active-warmup-1','active-working-2','active-working-3'];
  expect(JSON.parse(await raw(page)).activeWorkout.exercises[0].sets.map(row => row.id)).toEqual(ids);
  await page.reload();
  await page.waitForFunction(() => BigGainsBootGate.canRender());
  expect(await page.evaluate(() => active.exercises[0].sets.map(row => row.id))).toEqual(ids);
});

test('mutation boundary restores units, notes, cue and rest preference without losing unrelated changes', async ({ page }) => {
  await seed(page, { empty: true });
  const before = await raw(page);
  await failProfileWrite(page);
  await clickCentered(page.locator('[data-exercise-unit="kg"][data-ei="0"]'));
  await expect(page.locator('[data-exercise-unit="lb"][data-ei="0"]')).toHaveAttribute('aria-pressed', 'true');
  await clickCentered(page.locator('[data-note-block="0"] summary'));
  const rest = page.locator('[data-rest-seconds="0"]');
  const seconds = await rest.inputValue();
  await rest.selectOption('60');
  await expect(rest).toHaveValue(seconds);
  await page.locator('[data-session-note="0"]').fill('private draft');
  await page.locator('[data-saved-cue="0"]').fill('new setup');
  expect(await raw(page)).toBe(before);
  await expect(page.locator('[data-edit-draft]')).toHaveCount(2);
  await page.evaluate(() => window.__restoreProfile());
  await clickCentered(page.locator('[data-edit-draft="note"] [data-restore-edit]'));
  await clickCentered(page.locator('[data-edit-draft="cue"] [data-retry-edit]'));
  const saved = JSON.parse(await raw(page));
  const exercise = saved.activeWorkout.exercises[0];
  expect(exercise.note).toBe(JSON.parse(before).activeWorkout.exercises[0].note);
  expect(saved.exercisePreferences[exercise.id]).toEqual({ cue: 'new setup' });
  expect(exercise.displayUnitOverride).toBeUndefined();
});

test('mutation boundary blocks Finish for an incomplete number even after a redraw', async ({ page }) => {
  await seed(page, { kind: 'independent' });
  const field = measurementInput(page, 1);
  const before = await raw(page);
  await field.focus();
  await field.press('End');
  await field.press('e');
  expect(await field.evaluate(input => input.validity.badInput)).toBe(true);
  expect(await raw(page)).toBe(before);
  await expect(field).toBeFocused();
  expect(await page.locator('#finishWorkout').isDisabled()).toBe(true);
  expect(await page.evaluate(() => {
    renderActive();
    return workoutSessionController.complete();
  })).toBe(false);
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('[data-edit-draft]')).toContainText(/incomplete/i);
  await clickCentered(page.locator('[data-retry-edit]'));
  expect(await raw(page)).toBe(before);
  await expect(page.locator('#finishWorkout')).toBeDisabled();
  await clickCentered(page.locator('[data-restore-edit]'));
  await expect(field).toHaveValue('100');
  await expect(page.locator('#finishWorkout')).toBeEnabled();
  expect(await raw(page)).toBe(before);
});

test('mutation boundary makes only one attempt when empty-session repair is refused', async ({ page }) => {
  await installLocalStorageFixture(page, 'blankJorge');
  await open(page);
  const result = await page.evaluate(() => {
    const session = workoutSessionController.start('Pull', { loadRoutine: false, scroll: false });
    const key = bigGainsAccounts.registry.loadActive().storageKey;
    const original = Storage.prototype.setItem;
    const before = localStorage.getItem(key);
    let attempts = 0;
    Storage.prototype.setItem = function (name, value) {
      if (name === key && ++attempts === 1) throw new DOMException('Once', 'QuotaExceededError');
      return original.call(this, name, value);
    };
    try { loadRoutine('Pull', false); }
    finally { Storage.prototype.setItem = original; }
    const failed = { attempts, same: active === session, bytes: localStorage.getItem(key) === before, count: active.exercises.length };
    loadRoutine('Pull', false);
    return { failed, after: JSON.parse(localStorage.getItem(key)).activeWorkout.exercises.length };
  });
  expect(result.failed).toEqual({ attempts: 1, same: true, bytes: true, count: 0 });
  expect(result.after).toBe(6);
});

test('mutation boundary keeps a draft reachable when completion advancement is already queued', async ({ page }) => {
  await seed(page, { empty: true });
  expect(await page.evaluate(() => {
    const schedule = window.requestAnimationFrame, frames = [];
    window.requestAnimationFrame = callback => frames.push(callback);
    try {
      active.exercises[0].sets.length = 2;
      window.__advance = () => frames.slice().forEach(callback => callback(performance.now()));
      return workoutSessionController.toggleSetCompleted(0, 1) && frames.length > 0;
    } finally { window.requestAnimationFrame = schedule; }
  })).toBe(true);
  const before = await raw(page);
  const field = measurementInput(page, 1);
  await field.focus();
  await field.press('End');
  await field.press('e');
  expect(await field.evaluate(input => input.validity.badInput)).toBe(true);
  expect(await page.evaluate(() => {
    window.__advance();
    return active.exercises[0].collapsed;
  })).toBe(false);
  expect(await raw(page)).toBe(before);
  await expect(page.locator('#finishWorkout')).toBeDisabled();
  await clickCentered(page.locator('[data-restore-edit]'));
  await expect(field).toHaveValue('100');
  await expect(page.locator('#finishWorkout')).toBeEnabled();
});
