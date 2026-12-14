import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

// Run the real browser adapter and both gates. Never resolve the native call
// by default. None of the boot transitions below can await worker readiness.
function fixture({ controlled = false, beforeLoad, denied = false } = {}) {
  const calls = [];
  const serviceWorker = Object.assign(new EventTarget(), {
    controller: controlled ? {} : null,
    register(url, options) {
      calls.push([url, options.scope, options.updateViaCache]);
      if (denied) return Promise.reject(new Error('registration denied'));
      return new Promise(() => {});
    }
  });
  const document = Object.assign(new EventTarget(), {
    documentElement: { dataset: {} }, visibilityState: 'visible',
    getElementById: () => null, querySelectorAll: () => []
  });
  const window = Object.assign(new EventTarget(), {
    document, navigator: { serviceWorker }, BIG_GAINS_ASSET_MANIFEST: { release: 'test' }
  });
  const context = vm.createContext({ window, document, navigator: window.navigator,
    CustomEvent, console: { error() {} }, setInterval() {} });
  function load(file) {
    vm.runInContext(readFileSync(new URL('../' + file, import.meta.url), 'utf8'), context);
  }
  load('runtime-interactivity-gate.js');
  load('boot-render-gate.js');
  beforeLoad?.(window.BigGainsBootGate);
  load('pwa-update.js');
  return { window, document, calls, boot: window.BigGainsBootGate, runtime: window.BigGainsRuntimeGate,
    pwa: window.bigGainsPwaUpdate };
}

const initial = [['./service-worker.js', './', 'none']];

test('unresolved clients cannot start a registration via resume, visibility or a forced check', () => {
  const f = fixture();
  f.boot.beginTransition();
  f.runtime.begin();
  for (const name of ['focus', 'pageshow', 'online']) f.window.dispatchEvent(new Event(name));
  f.document.dispatchEvent(new Event('visibilitychange'));
  void f.pwa.check(true);
  assert.deepEqual(f.calls, []);
  f.boot.authorize();
  f.runtime.markInteractive();
  f.window.dispatchEvent(new Event('focus'));
  assert.deepEqual(f.calls, initial);
  assert.ok(f.boot.canRender() && f.runtime.canInteract());
  assert.equal(f.pwa.status().available, false);
});

for (const [name, settle] of [
  ['signed-out', f => f.boot.recover('Sign in', 'signed-out')],
  ['stopped startup', f => f.runtime.fail('asset-failure')],
  ['failed profile restore', f => f.boot.recover('Review', 'profile-recovery-failed')]
]) {
  test(name + ' can start installation without authorizing the profile', () => {
    const f = fixture();
    assert.deepEqual(f.calls, []);
    settle(f);
    assert.deepEqual(f.calls, initial);
    assert.equal(f.boot.canRender(), false);
    assert.equal(f.runtime.canInteract(), false);
  });
}

test('controlled clients, already verified and already stopped documents check on load', () => {
  assert.deepEqual(fixture({ controlled: true }).calls, initial);
  assert.deepEqual(fixture({ beforeLoad: gate => gate.authorize() }).calls, initial);
  assert.deepEqual(fixture({ beforeLoad: gate => gate.recover() }).calls, initial);
});

test('native rejection leaves the profile usable and a later explicit check can retry', async () => {
  const f = fixture({ denied: true });
  f.boot.authorize();
  f.runtime.markInteractive();
  await f.pwa.check();
  assert.equal(f.pwa.status().error, 'check-unavailable');
  assert.deepEqual(f.calls, initial);
  assert.ok(f.boot.canRender() && f.runtime.canInteract());
  await f.pwa.check(true);
  assert.deepEqual(f.calls, [...initial, ...initial]);
  assert.equal(f.pwa.status().available, false);
});

test('precache requires a readable successful response for every URL after the batch resolves', async () => {
  const context = { URL, Request };
  vm.runInNewContext(readFileSync(new URL('../service-worker-core.js', import.meta.url), 'utf8'), context);
  const origin = 'https://example.test/fitness/';
  const coreAssets = ['./index.html', './auth-setup.html', './main.js?v=release'];
  const calls = [];
  let unreadable = null;
  const cache = {
    async addAll(requests) {
      calls.push(requests.map(request => [request.url, request.cache]));
    },
    async match(request) {
      return request.url.endsWith('auth-setup.html') ? unreadable : new Response('cached');
    }
  };
  const worker = context.BigGainsServiceWorkerCore.createRuntime({
    manifest: { cacheName: 'current', coreAssets, styles: [], scripts: [] },
    cacheStorage: { async open(name) { assert.equal(name, 'current'); return cache; } },
    baseUrl: origin + 'service-worker.js'
  });
  await assert.rejects(worker.precache(), /Required asset missing.*auth-setup\.html/);
  assert.deepEqual(calls, [coreAssets.map(path => [new URL(path, origin).href, 'reload'])]);
  unreadable = new Response('', { status: 503 });
  await assert.rejects(worker.precache(), /Required asset missing.*auth-setup\.html/);
  unreadable = new Response('ready');
  await worker.precache();
  assert.equal(calls.length, 3);
});
