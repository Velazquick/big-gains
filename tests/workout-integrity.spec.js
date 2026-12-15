import { downloadFile } from './helpers/download.js';
import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { blankState, activeWorkout, completedWorkout } from './fixtures/local-storage.js';

async function seed(page, { corrupt = null, kind = 'managed-owner', version = 5 } = {}) {
  const workout = activeWorkout({ startedAt: new Date().toISOString() });
  workout.exercises[0].sets[1].completed = true;
  const value = { ...blankState('jorge'), version, workouts: [completedWorkout()], activeWorkout: workout };
  // Include the existing display default so the compatibility assertion can
  // compare the entire History record without conflating UI normalization.
  if (version !== 5) {
    value.workouts.forEach(entry => entry.exercises.forEach(exercise => { exercise.collapsed = true; }));
    value.weights = [{ weight: 0, date: '2026-10-12T12:00:00.000Z' }];
  }
  await page.context().route('**/*', route => new URL(route.request().url()).origin === new URL(test.info().project.use.baseURL).origin ? route.continue() : route.abort());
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
