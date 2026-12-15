import { test, expect } from '@playwright/test';
import { blankState, STORAGE_KEYS } from './fixtures/local-storage.js';
import { openApp, reloadApp } from './helpers/app.js';

const clientId = 'independent-bodyweight';
const accountId = '85a00000-0000-0000-0000-000000000001';
const profileId = '85b00000-0000-0000-0000-000000000001';
const owner = {
  authUserId: '85000000-0000-0000-0000-000000000001',
  account: { id: accountId }, profiles: { [clientId]: { id: profileId } }
};
const storageKey = `big-gains-cloud-${accountId}-${profileId}-v1`;
const measured = '2026-12-01T12:00:00.000Z';

async function openIndependent(page) {
  await page.addInitScript(({ owner, clientId, profile, storageKey, sentinel }) => {
    if (localStorage.getItem(storageKey)) return;
    const { authUserId } = owner;
    localStorage.setItem('big-gains-runtime-accounts-v1', JSON.stringify({
      version: 1, activeAuthUserId: authUserId, accounts: { [authUserId]: {
        kind: 'independent', authUserId, clientId, displayName: 'Test',
        cloudAccountId: owner.account.id, cloudProfileId: owner.profiles[clientId].id
      } }
    }));
    localStorage.setItem(storageKey, JSON.stringify(profile));
    localStorage.setItem(sentinel, 'untouched');
  }, { owner, clientId, profile: { ...blankState(clientId), unitPreferences: { contractVersion: 1, weightUnit: 'kg' } },
    storageKey, sentinel: STORAGE_KEYS.jorge });
  await openApp(page, { profileId: clientId });
  // Adopt an empty weight history with the profile's actual preference rows.
  const rows = await page.evaluate(async ({ owner, clientId }) => {
    const shadow = BigGainsCloudShadow;
    const entries = await shadow.localRecords(clientId, state);
    const preferences = entries.filter(r => r.table === 'preferences').map(r => ({
      id: r.clientId, account_id: owner.account.id, profile_id: owner.profiles[clientId].id,
      client_id: r.clientId, payload: shadow.envelopeFor(r), version: 1,
      updated_at: '2026-11-01T00:00:00.000Z', idempotency_key: 'base-' + r.clientId
    }));
    const cloud = await shadow.reconstructCloud({ rowsByTable: { preferences },
      profiles: owner.profiles, accountId: owner.account.id });
    localStorage.setItem(BigGainsCloudSync.catalogKey, JSON.stringify(shadow.catalogFromCloud({ cloud, owner })));
    return { preferences, bodyweight_entries: [], tombstones: [] };
  }, { owner, clientId });
  await reloadApp(page, { profileId: clientId });
  return rows;
}

async function saveReadings(page, weights, alreadyPending = 0) {
  const immediate = await page.evaluate(({ weights, storageKey }) => {
    state.weights = weights;
    const receipt = saveState();
    return { committed: receipt.committed, stored: JSON.parse(localStorage.getItem(storageKey)).weights,
      pending: BigGainsCloudSync.queue.pending().length };
  }, { weights, storageKey });
  expect(immediate).toEqual({ committed: true, stored: weights, pending: alreadyPending });
  await page.waitForFunction(() => BigGainsCloudSync.status().capturePending === 0);
  return page.evaluate(() => BigGainsCloudSync.queue.pending());
}

// Only the network-facing table client is synthetic. The production transport
// performs owner checks, conditional writes, readback and idempotent retry.
async function flush(page, rows, fault = null) {
  return page.evaluate(async ({ rows, fault, owner, clientId }) => {
    const client = { from(table) {
      const filters = {};
      const matchingRow = () => rows[table].find(row => Object.entries(filters).every(([k,v]) => row[k] === v));
      let values, updating = false;
      return {
        select() { return this; },
        eq(name, value) { filters[name] = value; return this; },
        async maybeSingle() {
          return { data: structuredClone(matchingRow() ?? null), error: null };
        },
        insert(row) { values = row; return this; },
        update(row) { values = row; updating = true; return this; },
        async single() {
          if (table === 'bodyweight_entries') {
            if (fault === 'refuse') throw Error('Insert refused before commit');
            // Simulate numeric(10,3) on the bounded positive fixture values.
            values.weight_value = Number(values.weight_value.toFixed(3));
          }
          if (updating) {
            const row = matchingRow();
            if (!row) throw Error('No matching revision');
            return { data: Object.assign(row, values), error: null };
          }
          const data = { ...values, id: table + '-' + (rows[table].length + 1) };
          rows[table].push(data);
          if (table === 'bodyweight_entries' && fault === 'lost') throw Error('Insert response lost after commit');
          if (table === 'tombstones' && fault?.loseDelete === values.entity_id) throw Error('Delete response lost after commit');
          return { data, error: null };
        }
      };
    } };
    const sync = BigGainsCloudSync, shadow = BigGainsCloudShadow;
    const transport = sync.createProductionTransport({ client, owner });
    const result = await sync.createSyncRuntime({ durableQueue: sync.queue, transport }).flush();
    const cloud = await shadow.reconstructCloud({ rowsByTable: rows, tombstones: rows.tombstones,
      profiles: owner.profiles, accountId: owner.account.id });
    const recovered = await shadow.schemaV5FromCloud({ cloud, profileClientId: clientId });
    return { result, rows, recovered: recovered.state.weights, queue: sync.queue.snapshot() };
  }, { rows, fault, owner, clientId });
}

test('a failed bodyweight edit keeps the previous reading recoverable until the new insert succeeds', async ({ page }) => {
  const rows = await openIndependent(page);
  const old = { date: measured, weight: 205.5 };
  const edited = { ...old, weight: 205.75 };
  const [first] = await saveReadings(page, [old]);
  const baseline = await flush(page, rows);
  expect(baseline.recovered).toEqual([old]);
  const pending = await saveReadings(page, [edited]);
  expect(pending).toMatchObject([
    { entityType: 'bodyweight_entries', mutation: 'upsert', version: 1 },
    { entityType: 'bodyweight_entries', mutation: 'delete', entityId: first.entityId, version: 2 }
  ]);
  expect(pending[0].entityId).not.toBe(first.entityId);
  const refused = await flush(page, baseline.rows, 'refuse');
  expect(refused.recovered).toEqual([old]);
  expect(refused.rows.tombstones).toEqual([]);
  expect(refused.result).toMatchObject({ failed: 1, sent: 0, deferred: 1, pending: 2, reason: 'remote-write-failed' });
  expect(refused.queue.pending).toEqual([{ ...pending[0], attempts: 1 }, pending[1]]);
  await reloadApp(page, { profileId: clientId });
  expect(await page.evaluate(() => state.weights)).toEqual([edited]);
  const retry = await flush(page, refused.rows);
  expect(retry.result).toMatchObject({ ok: true, sent: 2, pending: 0 });
  expect(retry.rows.bodyweight_entries).toHaveLength(2);
  expect(retry.rows.tombstones).toMatchObject([{ entity_id: first.entityId, version: 2 }]);
  expect(retry.recovered).toEqual([edited]);
});

test('a lost delete response during A to B to A retains B until A can be recreated', async ({ page }) => {
  const rows = await openIndependent(page);
  const a = { date: measured, weight: 205.5 };
  const b = { ...a, weight: 205.75 };
  const [first] = await saveReadings(page, [a]);
  const baseline = await flush(page, rows);
  expect(baseline.recovered).toEqual([a]);
  const [second] = await saveReadings(page, [b]);
  const pending = await saveReadings(page, [a], 2);
  expect(pending).toMatchObject([
    { mutation: 'upsert', entityId: second.entityId, version: 1 },
    { mutation: 'delete', entityId: first.entityId, version: 2 },
    { mutation: 'upsert', entityId: first.entityId, version: 3, allowRecreation: true },
    { mutation: 'delete', entityId: second.entityId, version: 2 }
  ]);
  const lost = await flush(page, baseline.rows, { loseDelete: first.entityId });
  expect(lost.recovered).toEqual([b]);
  expect(lost.rows.tombstones).toMatchObject([{ entity_id: first.entityId, version: 2 }]);
  expect(lost.result).toMatchObject({ failed: 1, sent: 1, deferred: 2, pending: 3, reason: 'remote-write-failed' });
  expect(lost.queue.pending).toEqual([{ ...pending[1], attempts: 1 }, pending[2], pending[3]]);
  await reloadApp(page, { profileId: clientId });
  expect(await page.evaluate(() => state.weights)).toEqual([a]);
  const retry = await flush(page, lost.rows);
  expect(retry.result).toMatchObject({ ok: true, sent: 3, pending: 0 });
  expect(retry.rows.bodyweight_entries).toMatchObject([
    { client_id: first.entityId, version: 3 }, { client_id: second.entityId, version: 1 }
  ]);
  expect(retry.rows.tombstones).toMatchObject([
    { entity_id: first.entityId, version: 2 }, { entity_id: second.entityId, version: 2 }
  ]);
  expect(retry.recovered).toEqual([a]);
});

test('a lost kg response retries one identity while an intentional identical reading gets its own', async ({ page }) => {
  const rows = await openIndependent(page);
  const weight = await page.evaluate(() => BigGainsUnits.readingPounds('100', state));
  expect(weight).toBe(220.462);
  const entry = { date: measured, weight };
  const [first] = await saveReadings(page, [entry]);
  expect(first).toMatchObject({
    owner: { accountId, profileId }, entityType: 'bodyweight_entries', mutation: 'upsert', attempts: 0,
    payload: { profileClientId: clientId, data: { measuredAt: measured, weightValue: weight, unit: 'lb' } }
  });
  expect(first.entityId).toMatch(/^bodyweight:[a-f0-9]{64}:1$/);
  const lost = await flush(page, rows, 'lost');
  expect(lost.result).toMatchObject({ ok: false, sent: 0, failed: 1, pending: 1 });
  expect(lost.queue.pending).toEqual([{ ...first, attempts: 1 }]);
  expect(lost.queue.acknowledgements).toEqual([]);
  expect(lost.recovered).toEqual([entry]);
  await reloadApp(page, { profileId: clientId });
  expect(await page.evaluate(() => BigGainsCloudSync.queue.pending())).toEqual(lost.queue.pending);
  const retry = await flush(page, lost.rows);
  expect(retry.result).toMatchObject({ ok: true, sent: 1, pending: 0 });
  expect(retry.rows.bodyweight_entries).toEqual(lost.rows.bodyweight_entries);
  expect(retry.queue.acknowledgements).toMatchObject([{
    idempotencyKey: first.idempotencyKey, remoteId: lost.rows.bodyweight_entries[0].id, remoteVersion: 1
  }]);
  expect(retry.recovered).toEqual([entry]);

  const [second] = await saveReadings(page, [entry, entry]);
  expect(second.entityId).toBe(first.entityId.replace(/:1$/, ':2'));
  expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
  const added = await flush(page, retry.rows);
  expect(added.recovered).toEqual([entry, entry]);
  const [deletion] = await saveReadings(page, [entry]);
  expect(deletion).toMatchObject({ mutation: 'delete', entityId: second.entityId, version: 2 });
  const deleted = await flush(page, added.rows);
  expect(deleted.result).toMatchObject({ ok: true, pending: 0 });
  expect(deleted.rows.bodyweight_entries).toHaveLength(2);
  expect(deleted.rows.tombstones).toMatchObject([{ entity_id: second.entityId, version: 2 }]);
  expect(deleted.recovered).toEqual([entry]);
  expect(await page.evaluate(key => localStorage.getItem(key), STORAGE_KEYS.jorge)).toBe('untouched');
});

test('failed weight upsert defers only subsequent owned weight deletes and their dependent revisions', async ({ page }) => {
  await openIndependent(page);
  const result = await page.evaluate(() => {
    const queue = BigGainsCloud.createMemoryQueue();
    const push = (entityId, mutation, accountId = 'a', profileId = 'p', entityType = 'bodyweight_entries', version = 1) => {
      queue.enqueue(BigGainsCloud.createOperation({
        owner: { accountId, profileId }, entityType, entityId, mutation, version, updatedAt: '2026-12-01T12:00:00Z'
      }));
    };
    push('new', 'upsert');
    push('old', 'delete');
    push('old', 'upsert', 'a', 'p', 'bodyweight_entries', 2);
    push('other-profile', 'delete', 'a', 'other');
    push('other-account', 'delete', 'other');
    push('workout', 'delete', 'a', 'p', 'workouts');
    push('another-reading', 'upsert');
    // Every send fails, so attempts distinguish actual sends from deferrals.
    const transport = { enabled: true, send() { throw Error('Synthetic outage'); } };
    return BigGainsCloudSync.createSyncRuntime({ durableQueue: queue, transport }).flush()
      .then(status => ({ deferred: status.deferred, attempts: queue.pending().map(op => op.attempts) }));
  });
  expect(result).toEqual({ deferred: 2, attempts: [1, 0, 0, 1, 1, 1, 1] });
});

test('independent profile submits, corrects and deletes through the form without synchronizing rejected drafts',async({page})=>{
  const cloud=await openIndependent(page);
  const settle=async()=>{
    await page.waitForFunction(()=>BigGainsCloudSync.status().capturePending===0);
    return page.evaluate(({storageKey,managed})=>({
      rows:JSON.parse(localStorage.getItem(storageKey)).weights,
      managed:localStorage.getItem(managed),
      queue:BigGainsCloudSync.queue.pending().filter(op=>op.entityType==='bodyweight_entries')
    }),{storageKey,managed:STORAGE_KEYS.jorge});
  };
  await page.locator('.bottom-nav [data-view="progress"]').click();
  const input=page.locator('#bodyweight');
  const save=page.locator('#weightForm button[type=submit]');
  await input.fill('100');
  await page.evaluate(()=>{window.realSave=saveState;saveState=()=>({committed:false})});
  await save.click();
  await expect(input).toHaveValue('100');
  await page.evaluate(()=>{saveState=realSave;saveState()});
  expect(await settle()).toEqual({rows:[],managed:'untouched',queue:[]});
  await save.click();
  const accepted=await settle();
  expect(accepted.rows).toEqual([{date:expect.any(String),weight:220.462}]);
  expect(accepted.queue).toHaveLength(1);
  const initial=await flush(page,cloud);
  expect(initial.recovered).toEqual(accepted.rows);
  await page.locator('#weightHistory button').click();
  await page.locator('#weightEditValue').fill('100.1');
  await page.locator('#weightEditSave').click();
  const corrected=await settle();
  expect(corrected.rows).toEqual([{date:accepted.rows[0].date,weight:220.683}]);
  expect(corrected.queue.map(op=>op.mutation)).toEqual(['upsert','delete']);
  const second=await flush(page,initial.rows);
  expect(second.recovered).toEqual(corrected.rows);
  await page.locator('#weightHistory button').click();
  await page.locator('#weightEditDelete').click();
  await page.locator('#weightConfirmDelete').click();
  const removed=await settle();
  expect(removed.rows).toEqual([]);
  expect(removed.queue.map(op=>op.mutation)).toEqual(['delete']);
  const last=await flush(page,second.rows);
  expect(last.recovered).toEqual([]);
  expect(await settle()).toEqual({rows:[],managed:'untouched',queue:[]});
});
