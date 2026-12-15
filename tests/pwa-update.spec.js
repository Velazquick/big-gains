import { test, expect } from '@playwright/test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { installLocalStorageFixture } from './fixtures/local-storage.js';
import { createSyncSafetyFixture } from './helpers/sync-safety.mjs';
import { clickCentered, waitForAppRuntime } from './helpers/app.js';

const RELEASE = 'v125-integrity-foundation';
const V103 = 'v103-rc-hardening-pass-1';
function aggregatePwaFailures(errors, label) {
  // Playwright serializes message/stack/cause, not AggregateError.errors.
  return new AggregateError(errors, `${label}: ${errors.map(error => String(error)).join(' | ')}`,
    { cause: errors[0] });
}
test.setTimeout(60000);
// Exact v103 core from e728f76; shell reduced to its load-only registration and
// marker. This models real worker lifecycle, not every historical v103 UI asset.
async function harness(browser, { legacy = false, pathPrefix = '', firstInstall = null } = {}) {
  let refuse = firstInstall;
  let version = legacy ? V103 : RELEASE, down = false, redirect = null, failWorker = false;
  const root = new URL('../', import.meta.url);
  const server = createServer(async (req, res) => {
    if (down) { req.socket.destroy(); return; }
    if (redirect) { res.writeHead(301, { Location: redirect + req.url }).end(); return; }
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname === '/__activation_observer.html') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      res.end('<title>Uncontrolled activation observer</title>'); return;
    }
    const path = pathname.slice(pathPrefix.length + 1) || 'index.html';
    if (refuse && path === 'auth-setup.html') {
      const hold = refuse;
      refuse = null;
      await hold();
      res.writeHead(503, { 'Cache-Control': 'no-store' }).end();
      return;
    }
    if (failWorker && path === 'service-worker.js') { res.writeHead(503).end(); return; }
    const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
    try {
      let body;
      if (version === V103) {
        if (path === 'index.html') body = `<title>v103 fixture</title><p id="legacy">${V103}</p><script>window.addEventListener('load',()=>navigator.serviceWorker.register('./service-worker.js',{updateViaCache:'none'}).catch(console.warn));</script>`;
        else if (path === 'service-worker-core.js') body = await readFile(new URL('tests/fixtures/v103-service-worker-core.js', root));
        else if (path === 'service-worker.js') body = `importScripts('./asset-manifest.js?v=${V103}-config-925e766c1b907250','./service-worker-core.js');const runtime=BigGainsServiceWorkerCore.createRuntime({manifest:BIG_GAINS_ASSET_MANIFEST,cacheStorage:caches,fetcher:request=>fetch(request),baseUrl:self.location.href,clientApi:self.clients});self.addEventListener('install',event=>event.waitUntil(runtime.precache()));self.addEventListener('activate',event=>event.waitUntil(runtime.activate()));self.addEventListener('fetch',event=>{const response=runtime.handle(event.request);if(response)event.respondWith(response);});`;
        else if (path === 'asset-manifest.js') body = `self.BIG_GAINS_ASSET_MANIFEST={release:'${V103}',coreAssets:['./index.html'],styles:[],scripts:[],cachePrefix:'big-gains-shell-',runtimeCachePrefix:'big-gains-runtime-',legacyCacheNames:[],cacheName:'big-gains-shell-${V103}',runtimeCacheName:'big-gains-runtime-${V103}'};`;
        else body = await readFile(new URL(path, root));
      } else {
        body = await readFile(new URL(path, root));
        if (['.html', '.js'].includes(extname(path))) body = body.toString().replaceAll(RELEASE, version);
      }
      res.writeHead(200, { 'Content-Type': mime[extname(path)] || 'application/octet-stream', 'Cache-Control': 'no-store' }); res.end(body);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}${pathPrefix ? `${pathPrefix}/` : ''}`;
  const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await installLocalStorageFixture(page, 'blankJorge');
  if (!firstInstall) {
    await page.goto(origin);
    await controlled(page);
    if (!legacy) await waitForAppRuntime(page);
    // Finish the baseline check before mutating the synthetic deployment.
    if (!legacy) await page.evaluate(() => bigGainsPwaUpdate.check(true));
  }
  return { page, context, origin, deploy: value => { version = value; }, offline: value => { down = value; },
    redirect: value => { redirect = value; }, failWorker: value => { failWorker = value; },
    close: async () => {
      const errors = [];
      try { await context.close(); } catch (error) { errors.push(error); }
      try { server.closeAllConnections(); } catch (error) { errors.push(error); }
      try { await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
      catch (error) { errors.push(error); }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw aggregatePwaFailures(errors, 'Context and owned server cleanup failed');
    } };
}

// Hold one required response until the real installing worker is observable.
// The recovery navigation is independent of the original managed-member test.
test('a rejected precache leaves no partial shell and the next document installs offline', async ({ browser }) => {
  let release;
  const refusal = new Promise(resolve => { release = resolve; });
  let faults = 0;
  const h = await harness(browser, { firstInstall: async () => {
    faults++;
    await refusal;
  } });
  try {
    const { page } = h;
    await page.goto(h.origin);
    await waitForAppRuntime(page);
    await expect.poll(() => faults, { message: 'first required asset request', timeout: 15000 }).toBe(1);
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      const worker = registration.installing;
      if (worker?.state !== 'installing') throw new Error('Missing held install');
      window.firstInstaller = worker;
    });
    release();
    await expect.poll(() => page.evaluate(() => window.firstInstaller.state), {
      message: 'failed install must become redundant', timeout: 15000
    }).toBe('redundant');
    const inventory = () => page.evaluate(async () => {
      const { cacheName, coreAssets } = BIG_GAINS_ASSET_MANIFEST;
      const hits = await Promise.all(coreAssets.map(async path =>
        (await caches.match(new URL(path, location.href).href, { cacheName }))?.ok === true));
      return { controlled: !!navigator.serviceWorker.controller, total: hits.length, hits: hits.filter(Boolean).length };
    });
    const failed = await inventory();
    expect.soft(failed.controlled).toBe(false);
    expect.soft(failed.hits).toBe(0);
    await page.goto(h.origin + '/index.html');
    await waitForAppRuntime(page);
    await controlled(page);
    const recovered = await inventory();
    expect(recovered.total).toBeGreaterThan(0);
    expect.soft(recovered).toEqual({ controlled: true, total: failed.total, hits: failed.total });
    expect(faults).toBe(1);
    h.offline(true);
    await page.reload();
    await waitForAppRuntime(page);
    await expect(page.locator('#quickStartSession')).toBeVisible();
    expect(await inventory()).toEqual({ controlled: true, total: failed.total, hits: failed.total });
  } finally {
    release();
    await h.close();
  }
});

async function controlled(page) {
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) await new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
  });
}
async function offer(h) {
  h.deploy('v107-synthetic-update');
  await h.page.evaluate(() => bigGainsPwaUpdate.check(true));
  await expect(h.page.locator('#pwaUpdate')).toBeVisible({ timeout: 15000 });
}

for(const historical of ['blocked','conflict'])test(`real waiting worker: verified ${historical} recovery enables Update now`,async({browser})=>{
  const h=await harness(browser);
  try{
    await h.page.evaluate(async({builder,source,historical})=>{
      const build=new Function(`return (${builder})`)();
      const f=build(ctx=>new Function('window','document','navigator','localStorage',source)(ctx.window,ctx.document,ctx.navigator,ctx.localStorage));
      window.syntheticSync=f;window.BigGainsCloudSync=f.api;
      if(historical==='blocked')await f.reconcile();
      else{f.controls.recovery={ok:true};await f.reconcile();f.controls.pending=[{id:'synthetic'}];await f.api.applyRemoteFastForward();f.controls.pending=[];}
    },{builder:createSyncSafetyFixture.toString(),source:await readFile(new URL('../cloud-sync.js',import.meta.url),'utf8'),historical});
    await offer(h);
    await expect(h.page.locator('#pwaUpdateNow')).toBeDisabled();
    await h.page.evaluate(async()=>{syntheticSync.controls.recovery={ok:true};await syntheticSync.reconcile();});
    await expect(h.page.locator('#pwaUpdateNow')).toBeEnabled();
    expect(await h.page.evaluate(()=>[syntheticSync.storage.get('queue'),syntheticSync.storage.get('synthetic-recovery-journal')])).toEqual(['preserve-durable-envelope','preserve']);
  }finally{await h.close();}
});
test('real waiting worker: idle approval updates once, preserves data and launches offline', async ({ browser }, testInfo) => {
  const h = await harness(browser);
  try {
    await h.page.evaluate(() => localStorage.setItem('pwa-proof-sentinel', 'unchanged'));
    await offer(h);
    await expect(h.page.locator('#pwaUpdateNow')).toBeEnabled();
    const before = await h.page.evaluate(() => localStorage.getItem('big-gains-v2'));
    await h.page.getByRole('button', { name: 'Update now', exact: true }).focus();
    await Promise.all([h.page.waitForEvent('framenavigated', frame => frame === h.page.mainFrame()), h.page.keyboard.press('Enter')]);
    await h.page.waitForLoadState('load'); await waitForAppRuntime(h.page);
    await expect.poll(() => h.page.evaluate(() => window.BIG_GAINS_ASSET_MANIFEST?.release)).toBe('v107-synthetic-update');
    await controlled(h.page);
    expect(await h.page.evaluate(() => localStorage.getItem('pwa-proof-sentinel'))).toBe('unchanged');
    expect(await h.page.evaluate(() => localStorage.getItem('big-gains-v2'))).toBe(before);
    await expect(h.page.locator('#pwaUpdate')).toBeHidden();
    h.offline(true); await h.page.reload();
    await expect(h.page.locator('#quickStartSession')).toBeVisible();
    expect(await h.page.evaluate(() => BIG_GAINS_ASSET_MANIFEST.release)).toBe('v107-synthetic-update');
  } catch (error) {
    // Failure-only, read-only evidence from this synthetic context. Do not warm
    // caches before the offline assertion or turn a failed launch into a retry.
    const evidence = await h.page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      const result = { controller: navigator.serviceWorker.controller?.scriptURL,
        active: registration?.active?.state, waiting: registration?.waiting?.state, caches: [] };
      for (const name of await caches.keys()) {
        const cache = await caches.open(name), entries = [];
        for (const request of await cache.keys()) {
          try {
            const response = await cache.match(request);
            entries.push({ url: request.url, status: response?.status, type: response?.type,
              bytes: response ? (await response.arrayBuffer()).byteLength : null });
          } catch (failure) { entries.push({ url: request.url, error: String(failure) }); }
        }
        result.caches.push({ name, entries });
      }
      return result;
    }).catch(failure => ({ diagnosticError: String(failure) }));
    await testInfo.attach('offline-cache-evidence', { body: JSON.stringify(evidence, null, 2), contentType: 'application/json' });
    console.log('PWA offline cache evidence:', JSON.stringify(evidence));
    throw error;
  } finally { await h.close(); }
});
test('real active workout defers update; Later preserves session across background and offline reopen', async ({ browser }) => {
  const h = await harness(browser);
  try {
    await h.page.locator('#quickStartSession').click();
    await expect.poll(() => h.page.evaluate(() => JSON.parse(localStorage.getItem('big-gains-v2')).activeWorkout?.id)).toBeTruthy();
    const before = await h.page.evaluate(() => JSON.parse(localStorage.getItem('big-gains-v2')).activeWorkout);
    await offer(h); await expect(h.page.locator('#pwaUpdateNow')).toBeDisabled();
    await h.page.locator('#pwaUpdateLater').click();
    await h.page.evaluate(() => { dispatchEvent(new Event('focus')); dispatchEvent(new Event('pageshow')); });
    await expect(h.page.locator('#pwaUpdate')).toBeHidden();
    expect(await h.page.evaluate(() => BIG_GAINS_ASSET_MANIFEST.release)).toBe(RELEASE);
    h.offline(true); await h.page.reload();
    expect(await h.page.evaluate(() => JSON.parse(localStorage.getItem('big-gains-v2')).activeWorkout)).toEqual(before);
    await expect(h.page.locator('#activePanel')).toBeVisible();
  } finally { await h.close(); }
});

test('new shell with older worker and failed install has no false restart offer; recovery updates normally', async ({ browser }) => {
  const h = await harness(browser);
  try {
    h.deploy('v107-synthetic-update'); h.failWorker(true);
    await h.page.reload(); await waitForAppRuntime(h.page);
    await h.page.evaluate(() => bigGainsPwaUpdate.check(true));
    await expect.poll(() => h.page.evaluate(() => window.bigGainsPwaUpdate?.status().workerRelease)).toBe(RELEASE);
    expect(await h.page.evaluate(() => BIG_GAINS_ASSET_MANIFEST.release)).toBe('v107-synthetic-update');
    await expect(h.page.locator('#pwaUpdate')).toBeHidden();
    expect(await h.page.evaluate(() => bigGainsPwaUpdate.accept())).toBe(false);
    h.failWorker(false);
    await h.page.evaluate(() => bigGainsPwaUpdate.check(true));
    await expect(h.page.locator('#pwaUpdate')).toBeVisible({ timeout: 15000 });
    await Promise.all([h.page.waitForEvent('framenavigated', frame => frame === h.page.mainFrame()), h.page.locator('#pwaUpdateNow').click()]);
    await h.page.waitForLoadState('load'); await waitForAppRuntime(h.page);
    await expect.poll(() => h.page.evaluate(() => window.bigGainsPwaUpdate?.status().workerRelease)).toBe('v107-synthetic-update');
    await expect(h.page.locator('#pwaUpdate')).toBeHidden();
  } finally { await h.close(); }
});
for (const [name, setup, cleanup, reason] of [
  ['rest', () => { state.restTimerEndsAt = Date.now() + 60000; }, () => { state.restTimerEndsAt = null; }, 'rest'],
  ['durable queue', () => localStorage.setItem('big-gains-cloud-sync-queue-v1-proof', JSON.stringify({ version: 1, pending: [{}] })), () => localStorage.removeItem('big-gains-cloud-sync-queue-v1-proof'), 'queue'],
  ['Program queue', () => localStorage.setItem('big-gains-program-domain-queue-v1-proof', JSON.stringify({ version: 1, pending: [{}] })), () => localStorage.removeItem('big-gains-program-domain-queue-v1-proof'), 'queue'],
  ['malformed queue', () => localStorage.setItem('big-gains-cloud-sync-queue-v1-proof', '{'), () => localStorage.removeItem('big-gains-cloud-sync-queue-v1-proof'), 'unknown'],
  ['Appearance pending', () => localStorage.setItem('big-gains-appearance-v1-proof', JSON.stringify({ accepted: null, pending: { id: 'proof', value: { accent: 'cobalt', version: 1 }, base: null } })), () => localStorage.removeItem('big-gains-appearance-v1-proof'), 'appearance'],
  ['recovery journal', () => localStorage.setItem(BigGainsManagedProfileRecovery.adoptionKey, '{}'), () => localStorage.removeItem(BigGainsManagedProfileRecovery.adoptionKey), 'recovery'],
  ['open editor', () => document.querySelector('#routineDialog').showModal(), () => document.querySelector('#routineDialog').close(), 'editor']
]) test(`production guard defers ${name} and becomes safe after resolution`, async ({ page }) => {
  await installLocalStorageFixture(page, 'blankJorge'); await page.goto('/'); await waitForAppRuntime(page);
  await expect.poll(() => page.evaluate(() => BigGainsPwaUpdate.safety().safe)).toBe(true);
  await page.evaluate(setup);
  expect(await page.evaluate(() => BigGainsPwaUpdate.safety())).toEqual({ safe: false, reason });
  await page.evaluate(cleanup);
  await expect.poll(() => page.evaluate(() => BigGainsPwaUpdate.safety().safe)).toBe(true);
});
test('another open controlled client blocks forced worker activation', async ({ browser }) => {
  const h = await harness(browser);
  try {
    const other = await h.context.newPage(); await other.goto(h.origin); await controlled(other);
    await offer(h); await h.page.locator('#pwaUpdateNow').click();
    await expect(h.page.locator('#pwaUpdateDetail')).toContainText('Close other');
    expect(await h.page.evaluate(() => BIG_GAINS_ASSET_MANIFEST.release)).toBe(RELEASE);
    await other.close();
    await Promise.all([h.page.waitForEvent('framenavigated', frame => frame === h.page.mainFrame()), h.page.locator('#pwaUpdateNow').click()]);
    await h.page.waitForLoadState('load'); await waitForAppRuntime(h.page);
    await expect.poll(() => h.page.evaluate(() => BIG_GAINS_ASSET_MANIFEST.release)).toBe('v107-synthetic-update');
  } finally { await h.close(); }
});
test('startup and each resume event request an update; bursts are coalesced', async ({ page }) => {
  await installLocalStorageFixture(page, 'blankJorge');
  await page.addInitScript(() => {
    window.updateChecks = 0; window.updateClock = 0;
    const update = ServiceWorkerRegistration.prototype.update;
    ServiceWorkerRegistration.prototype.update = function () { window.updateChecks++; return update.call(this); };
    const now = Date.now; Date.now = () => now() + window.updateClock;
  });
  await page.goto('/'); await waitForAppRuntime(page);
  await expect.poll(() => page.evaluate(() => window.updateChecks)).toBeGreaterThan(0);
  await page.evaluate(() => bigGainsPwaUpdate.check());
  for (const event of ['focus', 'pageshow', 'visibilitychange', 'online']) {
    const before = await page.evaluate(() => window.updateChecks);
    await page.evaluate(name => {
      window.updateClock += 16000;
      (name === 'visibilitychange' ? document : window).dispatchEvent(new Event(name));
    }, event);
    await expect.poll(() => page.evaluate(() => window.updateChecks)).toBe(before + 1);
    await page.evaluate(() => bigGainsPwaUpdate.check());
  }
});
for (const conflict of ['sameEntityConflict', 'remoteFastForward', 'lastResult']) {
  test(`unresolved ${conflict} port blocks restart`, async ({ page }) => {
    await installLocalStorageFixture(page, 'blankJorge'); await page.goto('/'); await waitForAppRuntime(page);
    await expect.poll(() => page.evaluate(() => BigGainsPwaUpdate.safety().safe)).toBe(true);
    expect(await page.evaluate(key => {
      const original = BigGainsCloudSync;
      window.BigGainsCloudSync = { ...original, status: () => ({ ...original.status(), [key]: { eligible: true, conflict: true } }) };
      const result = BigGainsPwaUpdate.safety(); window.BigGainsCloudSync = original; return result;
    }, conflict)).toEqual({ safe: false, reason: 'recovery' });
  });
}
test('unsubmitted visible form input and unavailable safety state defer restart', async ({ page }) => {
  await installLocalStorageFixture(page, 'blankJorge'); await page.goto('/'); await waitForAppRuntime(page);
  await expect.poll(() => page.evaluate(() => BigGainsPwaUpdate.safety().safe)).toBe(true);
  await page.evaluate(() => { const input = document.createElement('input'); input.id = 'draft-proof'; input.value = 'unsaved'; document.body.append(input); });
  expect(await page.evaluate(() => BigGainsPwaUpdate.safety())).toEqual({ safe: false, reason: 'editor' });
  await page.evaluate(() => { document.getElementById('draft-proof').remove(); window.BigGainsCloudSync = null; });
  expect(await page.evaluate(() => BigGainsPwaUpdate.safety().safe)).toBe(false);
});
test('a selected hidden restore file blocks restart until the existing writer clears it', async ({ page }) => {
  await installLocalStorageFixture(page, 'blankJorge'); await page.goto('/'); await waitForAppRuntime(page);
  await expect.poll(() => page.evaluate(() => BigGainsPwaUpdate.safety().safe)).toBe(true);
  await page.evaluate(() => {
    const input = document.getElementById('importData');
    input.style.display = 'none';
    const transfer = new DataTransfer(); transfer.items.add(new File(['{}'], 'pending-restore.json', { type: 'application/json' }));
    input.files = transfer.files; // Do not dispatch change: no restore/data mutation in this test.
  });
  expect(await page.evaluate(() => BigGainsPwaUpdate.safety())).toEqual({ safe: false, reason: 'editor' });
  await page.evaluate(() => { document.getElementById('importData').value = ''; });
  expect(await page.evaluate(() => BigGainsPwaUpdate.safety().safe)).toBe(true);
});
test('v103 same-origin close/reopen permits natural activation without any skipWaiting message', async ({ browser }) => {
  const h = await harness(browser, { legacy: true, pathPrefix: '/app' });
  try {
    await h.page.evaluate(() => localStorage.setItem('close-proof', 'kept'));
    h.deploy(RELEASE);
    await h.page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).update());
    await expect.poll(() => h.page.evaluate(async () => Boolean((await navigator.serviceWorker.getRegistration()).waiting))).toBe(true);
    // Observe actual natural activation outside the worker's scope. Reopening
    // inside it before teardown completes can create another legacy client.
    const observer = await h.context.newPage();
    await observer.goto(new URL('/__activation_observer.html', h.origin).href);
    expect(await observer.evaluate(() => navigator.serviceWorker.controller)).toBeNull();
    await observer.evaluate(async scope => {
      const worker = (await navigator.serviceWorker.getRegistration(scope)).waiting;
      window.activationProof = new Promise((resolve, reject) => {
        worker.addEventListener('statechange', () => { if (worker.state === 'activated') resolve(true); });
        AbortSignal.timeout(5000).addEventListener('abort', () => reject(new Error('Natural activation did not complete.')), { once: true });
      });
    }, h.origin);
    await h.page.close();
    expect(await observer.evaluate(() => window.activationProof)).toBe(true);
    expect(await observer.evaluate(() => navigator.serviceWorker.controller)).toBeNull();
    const reopened = await h.context.newPage(); await reopened.goto(h.origin);
    await waitForAppRuntime(reopened); await controlled(reopened);
    await expect(reopened.locator('#quickStartSession')).toBeVisible();
    await expect.poll(() => reopened.evaluate(() => bigGainsPwaUpdate.status().workerRelease)).toBe(RELEASE);
    expect(await reopened.evaluate(() => localStorage.getItem('close-proof'))).toBe('kept');
  } finally { await h.close(); }
});
test('v103 same-origin: can discover waiting worker but cannot activate it; new navigation bootstraps update UI', async ({ browser }) => {
  const h = await harness(browser, { legacy: true });
  try {
    await h.page.evaluate(() => localStorage.setItem('v103-sentinel', 'preserved'));
    h.deploy(RELEASE);
    await h.page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).update());
    await expect.poll(() => h.page.evaluate(async () => Boolean((await navigator.serviceWorker.getRegistration()).waiting))).toBe(true);
    await expect(h.page.locator('#legacy')).toHaveText(V103);
    await h.page.reload();
    await expect(h.page.locator('#quickStartSession')).toBeVisible();
    await expect(h.page.locator('#pwaUpdate')).toBeVisible();
    await Promise.all([h.page.waitForEvent('framenavigated', frame => frame === h.page.mainFrame()), h.page.locator('#pwaUpdateNow').click()]);
    await h.page.waitForLoadState('load'); await waitForAppRuntime(h.page);
    await expect.poll(() => h.page.evaluate(() => bigGainsPwaUpdate.status().workerRelease)).toBe(RELEASE);
    expect(await h.page.evaluate(() => localStorage.getItem('v103-sentinel'))).toBe('preserved');
  } finally { await h.close(); }
});
test('v103 legacy-origin: redirected worker update fails and old cached shell remains; no cross-origin data movement', async ({ browser }) => {
  const old = await harness(browser, { legacy: true });
  const current = await harness(browser);
  try {
    await old.page.evaluate(() => localStorage.setItem('legacy-origin-sentinel', 'preserved'));
    old.redirect(current.origin);
    expect(await old.page.evaluate(async () => {
      try { await (await navigator.serviceWorker.getRegistration()).update(); return 'unexpected'; } catch { return 'rejected'; }
    })).toBe('rejected');
    await old.page.reload();
    await expect(old.page.locator('#legacy')).toHaveText(V103);
    expect(await old.page.evaluate(() => localStorage.getItem('legacy-origin-sentinel'))).toBe('preserved');
    expect(await current.page.evaluate(() => localStorage.getItem('legacy-origin-sentinel'))).toBeNull();
  } finally { await old.close(); await current.close(); }
});

test('waiting banner reevaluates each safety owner and exposes a bounded blocker', async ({ browser }) => {
  test.setTimeout(120000);
  const h = await harness(browser);
  try {
    await offer(h);
    await expect(h.page.locator('#pwaUpdateNow')).toBeEnabled();
    await h.page.evaluate(() => {
      window.proofSync = {};
      window.proofProgram = true;
      window.proofAppearance = true;
      window.proofRecovery = true;
      window.proofMigration = false;
      const sync = BigGainsCloudSync;
      window.BigGainsCloudSync = { ...sync, status: () => ({ ...sync.status(), ...window.proofSync }) };
      window.BigGainsProgramPortability = { updateSafety: () => window.proofProgram };
      window.BigGainsAppearance = { updateSafety: () => window.proofAppearance };
      window.BigGainsManagedProfileRecovery = { updateSafety: () => window.proofRecovery };
      window.BigGainsControlledMigration = { status: () => ({ busy: window.proofMigration }) };
    });
    const cases = [
      ['sync', { proofSync: { pending: 1 } }], ['sync', { proofSync: { busy: true } }],
      ['sync', { proofSync: { comparing: true } }], ['sync', { proofSync: { capturePending: 1 } }],
      ['sync', { proofSync: { reconciliationInFlight: true } }],
      ['recovery', { proofSync: { lastResult: { blocked: true } } }],
      ['recovery', { proofSync: { lastResult: { conflict: true } } }],
      ['recovery', { proofSync: { lastComparison: { parity: false } } }],
      ['recovery', { proofSync: { sameEntityConflict: { eligible: true } } }],
      ['recovery', { proofSync: { remoteFastForward: { conflict: true } } }],
      ['recovery', { proofRecovery: false }], ['program', { proofProgram: false }],
      ['appearance', { proofAppearance: false }], ['migration', { proofMigration: true }],
      ['unknown', { proofProgram: null }]
    ];
    for (const [reason, values] of cases) {
      await h.page.evaluate(values => Object.assign(window, values), values);
      await expect(h.page.locator('#pwaUpdateNow')).toBeDisabled();
      await expect(h.page.locator('#diagnosticUpdateBlocker')).toHaveText(`Update blocked: ${reason}`);
      await h.page.evaluate(() => Object.assign(window, { proofSync: {}, proofProgram: true, proofAppearance: true, proofRecovery: true, proofMigration: false }));
      await expect(h.page.locator('#pwaUpdateNow')).toBeEnabled();
      await expect(h.page.locator('#pwaUpdate')).toBeVisible();
    }
    for (const event of ['focus', 'pageshow', 'visibilitychange', 'online']) {
      await h.page.evaluate(() => { window.proofProgram = false; });
      await expect(h.page.locator('#pwaUpdateNow')).toBeDisabled();
      await h.page.evaluate(name => { window.proofProgram = true; (name === 'visibilitychange' ? document : window).dispatchEvent(new Event(name)); }, event);
      await expect(h.page.locator('#pwaUpdateNow')).toBeEnabled();
    }
  } finally { await h.close(); }
});

test('hidden stale UI is ignored but visible and off-screen unsaved work stays protected', async ({ page }) => {
  await installLocalStorageFixture(page, 'blankJorge'); await page.goto('/'); await waitForAppRuntime(page);
  await expect.poll(() => page.evaluate(() => BigGainsPwaUpdate.safety().safe)).toBe(true);
  await page.evaluate(() => {
    const div = document.createElement('div'); div.id = 'hidden-proof';
    div.innerHTML = '<dialog open hidden><input value="old"></dialog><div role="dialog" style="display:none"></div><input style="visibility:hidden"><textarea style="display:none"></textarea>';
    document.body.append(div);
    div.querySelector('input').value = 'stale'; div.querySelector('textarea').value = 'stale';
    div.querySelector('input[style]').value = 'stale';
  });
  expect(await page.evaluate(() => BigGainsPwaUpdate.safety())).toEqual({ safe: true, reason: null });
  await page.evaluate(() => { document.querySelector('#hidden-proof').remove(); const input = document.createElement('input'); input.id = 'offscreen-proof'; input.style.position = 'absolute'; input.style.top = '5000px'; input.value = 'unsaved'; document.body.append(input); });
  expect(await page.evaluate(() => BigGainsPwaUpdate.safety())).toEqual({ safe: false, reason: 'editor' });
});

test('durable queue drains and malformed records recover on the same visible banner', async ({ browser }) => {
  const h = await harness(browser);
  try {
    await offer(h);
    for (const key of ['big-gains-cloud-sync-queue-v1-proof', 'big-gains-program-domain-queue-v1-proof', 'big-gains-appearance-v1-proof']) {
      const appearance = key.includes('appearance');
      for (const [value, reason] of [['{', 'unknown'], [JSON.stringify({ version: 9, pending: null }), 'unknown'], [JSON.stringify(appearance ? { accepted: null, pending: { id: 'proof', value: { accent: 'cobalt', version: 1 }, base: null } } : { version: 1, pending: [{}] }), appearance ? 'appearance' : 'queue']]) {
        await h.page.evaluate(([key, value]) => localStorage.setItem(key, value), [key, value]);
        await expect(h.page.locator('#pwaUpdateNow')).toBeDisabled();
        await expect(h.page.locator('#diagnosticUpdateBlocker')).toHaveText(`Update blocked: ${reason}`);
        await h.page.evaluate(([key, appearance]) => localStorage.setItem(key, JSON.stringify(appearance ? { accepted: null, pending: null } : { version: 1, pending: [] })), [key, appearance]);
        await expect(h.page.locator('#pwaUpdateNow')).toBeEnabled();
      }
    }
    await h.page.evaluate(() => localStorage.setItem('unrelated-malformed-proof', '{'));
    await expect(h.page.locator('#pwaUpdateNow')).toBeEnabled();
    await expect(h.page.locator('#diagnosticUpdateBlocker')).toHaveText('Update safe');
    await h.page.locator('#pwaUpdateLater').click(); await expect(h.page.locator('#pwaUpdate')).toBeHidden();
  } finally { await h.close(); }
});

test('Advanced diagnostics shows the live blocker in the actual Settings view', async ({ browser }, info) => {
  const h = await harness(browser);
  let inputEvidenceStarted = false, inputEvidenceAttached = false;
  let failure;
  try {
    await offer(h);
    await h.page.locator('#pwaUpdateLater').click();
    await h.page.locator('.bottom-nav [data-view="more"]').click();
    await h.page.locator('#openSettings').click();
    await h.page.evaluate(() => {
      window.__pwaDisclosureHits = [];
      const capture = event => {
        const target = event.target?.closest?.('#advancedDiagnostics summary, #pwaCheckUpdate');
        const rect = target?.getBoundingClientRect();
        window.__pwaDisclosureHits.push({ type: event.type, trusted: event.isTrusted,
          kind: target?.id === 'pwaCheckUpdate' ? 'check' : target ? 'summary' : 'other',
          inside: Boolean(rect && event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom),
          x: event.clientX, y: event.clientY, rect: rect ? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom } : null,
          path: event.composedPath().slice(0, 6).map(node => ({ tag: node.tagName ?? null, id: node.id ?? null })),
          openBeforeDefault: document.querySelector('#advancedDiagnostics')?.open });
      };
      window.__stopPwaDisclosureHits = () => { for (const type of ['pointerdown', 'click']) document.removeEventListener(type, capture, true); };
      for (const type of ['pointerdown', 'click']) document.addEventListener(type, capture, true);
    });
    inputEvidenceStarted = true;
    await clickCentered(h.page.locator('#advancedDiagnostics summary'));
    await expect(h.page.locator('#advancedDiagnostics')).toHaveAttribute('open', '');
    await h.page.locator('#pwaCheckUpdate').click();
    await expect(h.page.locator('#diagnosticUpdateBlocker')).toBeVisible();
    await expect(h.page.locator('#diagnosticUpdateBlocker')).toHaveText('Update safe');
    await expect(h.page.locator('#pwaUpdateNow')).toBeEnabled();
    await h.page.evaluate(() => localStorage.setItem('big-gains-cloud-sync-queue-v1-proof', JSON.stringify({ version: 1, pending: [{}] })));
    await expect(h.page.locator('#diagnosticUpdateBlocker')).toHaveText('Update blocked: queue');
    await expect(h.page.locator('#pwaUpdateNow')).toBeDisabled();
    await h.page.evaluate(() => localStorage.setItem('big-gains-cloud-sync-queue-v1-proof', JSON.stringify({ version: 1, pending: [] })));
    await expect(h.page.locator('#pwaUpdateNow')).toBeEnabled();
    const hits = await h.page.evaluate(() => { window.__stopPwaDisclosureHits(); return window.__pwaDisclosureHits; });
    await info.attach('pwa-disclosure-native-hits', { contentType: 'application/json', body: Buffer.from(JSON.stringify(hits, null, 2)) });
    inputEvidenceAttached = true;
    expect(hits.map(({ type, trusted, kind, inside }) => ({ type, trusted, kind, inside }))).toEqual(
      ['summary', 'check'].flatMap(kind => ['pointerdown', 'click'].map(type => ({ type, trusted: true, kind, inside: true }))));
  } catch (error) { failure = error; throw error; } finally {
    try {
      if (inputEvidenceStarted && !inputEvidenceAttached) {
        let hits;
        try { hits = await h.page.evaluate(() => { window.__stopPwaDisclosureHits?.(); return window.__pwaDisclosureHits; }); }
        catch (error) { hits = { snapshotUnavailable: String(error) }; }
        await info.attach('pwa-disclosure-failed-native-hits', { contentType: 'application/json', body: Buffer.from(JSON.stringify(hits, null, 2)) });
      }
    } catch (error) {
      failure = failure ? aggregatePwaFailures([failure, error], 'PWA assertion and evidence capture failed') : error;
      throw failure;
    } finally {
      try { await h.close(); }
      catch (error) {
        if (failure) throw aggregatePwaFailures([failure, error], 'PWA assertion and owned cleanup failed');
        throw error;
      }
    }
  }
});
