import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import minimums from './minimums.json' with { type: 'json' };

// Keep each spec intact. In particular, keep the complete protected native
// prefix in one worker, in Playwright's existing file and declaration order.
const webkit = new Set([
  'ci-readiness', 'workout-integrity', 'reliability-import', 'reliability-finish',
  'train-premium-pass02', 'operator', 'operator-diagnostics', 'swap-reorder-ux',
  'body-map-swap', 'custom-domain-transition', 'ios-home-screen-auth',
  'fresh-device-recovery', 'pwa-update', 'utility-recovery', 'cross-device-remote-fast-forward',
  'phase4h-managed-profile-access', 'retrospective-workout', 'startup-interactivity',
  'history-v2-workout-management', 'goals-v1-1', 'workout-receipt'
]);
const mobile = new Set([
  'appearance-v1', 'active-workout-units', 'workout-controls', 'jorge-train-ui-refresh',
  'phase3-workout-hierarchy', 'workout-session-controller', 'settings-units', 'set-removal',
  'progress', 'exercise-picker', 'workout-mode', 'routines', 'program-plan-bridge',
  'history-plan-nav-migration', 'shells', 'phase4g-independent-user', 'goals-1c',
  'ekf2-workout-cards', 'session-controller', 'szw-presentation-library', 'szw-six-day-routines'
]);
const mobileWebkit = new Set([
  'astra-pass3', 'astra-position', 'astra-workout', 'astra-picker', 'astra-navigation',
  'astra-startup', 'active-workout-units', 'set-removal'
]);
const downloads = new Set(['fresh-device-recovery', 'storage', 'user-data-export', 'workout-integrity']);
const train = name => name === 'astra-physical-acceptance';
const both = ['chromium', 'webkit'];

// Minimum counts are floors from the main baseline, never truncation targets.
// The oracle independently enumerates the current checkout, including new cases.
export const suites = {
  'chromium-a': { files: name => name < 'program' },
  'chromium-b': { files: name => name >= 'program' },
  webkit: { engines: ['webkit'], files: name => webkit.has(name), floor: 284 },
  'pwa-repeat': {
    engines: ['webkit'], files: name => name === 'pwa-update', repeat: 10, floor: 20,
    grep: 'real waiting worker: idle approval|new shell with older worker'
  },
  'astra-mobile': { files: name => name.startsWith('astra-') || mobile.has(name), floor: 212 },
  'astra-webkit': { engines: ['webkit'], files: name => mobileWebkit.has(name), floor: 53 },
  train: { engines: both, files: train, floor: 14 },
  'picker-repeat': { engines: both, files: train, repeat: 5, grep: 'blank workout gets', floor: 10 },
  'local-normal': { files: name => !downloads.has(name), parallel: true },
  'local-downloads': { files: name => downloads.has(name) }
};

export const nodeFloors = {
  contracts: 560, postgres: 96, 'astra-node': 26, journal: 17, 'journal-postgres': 96
};

export function nodeFiles(lane) {
  const local = readdirSync('tests').filter(f => f.endsWith('.test.mjs')).sort();
  switch (lane) {
    case 'contracts': return local.filter(f => f !== 'operator-db.test.mjs');
    case 'astra-node': return local.filter(f => f.startsWith('astra-'));
    case 'journal': return ['migration-journal.node.mjs', 'migration-journal-db.node.mjs'];
    case 'postgres':
    case 'journal-postgres':
      return ['operator-db.test.mjs', 'product-telemetry.test.mjs', 'conflict-resolution-retry.test.mjs', 'public-telemetry.test.mjs'];
    default: throw Error('Unknown contract suite ' + lane);
  }
}

export function plan(inventory, lane) {
  const { files, engines = ['chromium'], repeat = 1, floor = 1, grep } = suites[lane];
  const chosen = inventory.filter(({file, project, title}) =>
    engines.includes(project) && files(file.replace(/\.spec\.js$/, '')) && (!grep || new RegExp(grep).test(title)));
  const cases = chosen.flatMap(item => Array.from({ length: repeat }, (_, index) => ({ ...item, index })));
  assert.ok(cases.length >= floor, lane + ' below inventory minimum: ' + cases.length);
  return cases;
}

export const key = ({ project, file, title, index }) => JSON.stringify([project, file, title, index]);

export function equalCases(actual, expected, label) {
  const want = new Set(expected.map(key));
  assert.equal(want.size, expected.length, label + ' duplicate inventory entry');
  for (const item of actual) assert.ok(want.delete(key(item)), label + ' unexpected or duplicate ' + key(item));
  assert.equal(want.size, 0, label + ' missing ' + [...want].slice(0, 3).join(', '));
}

export function checkInventory(inventory) {
  const chromium = inventory.filter(item => item.project === 'chromium');
  const counts = new Map();
  for (const {file} of chromium) counts.set(file, (counts.get(file) || 0) + 1);
  for (const [file, minimum] of Object.entries(minimums)) {
    assert.ok(counts.get(file) >= minimum, file + ' below main inventory of ' + minimum);
  }
  equalCases(inventory.filter(item => item.project === 'webkit'),
    chromium.map(item => ({ ...item, project: 'webkit' })), 'WebKit discovery');
  assert.equal(inventory.length, 2 * chromium.length, 'Unplanned engine');
  for (const pair of [['chromium-a', 'chromium-b'], ['local-normal', 'local-downloads']]) {
    equalCases(pair.flatMap(lane => plan(inventory, lane)), chromium, pair.join(' + '));
  }
}

export function needsExtended(event, ref) {
  assert.ok(['pull_request', 'push', 'workflow_dispatch'].includes(event) && ref, 'Unknown event or ref');
  return event === 'pull_request' || ref === 'refs/heads/main' || ref.startsWith('refs/heads/codex/qualification-stack-');
}

// Only the pre-existing PR suites are inapplicable on non-main branch pushes.
// Main pushes must also pass them before calling the existing deployment workflow.
export function verifyGate({ jobs, extended, identity, inventory, receipts }) {
  const required = ['contracts', 'database', 'chromium', 'webkit'];
  const extra = ['astra', 'train', 'journal'];
  assert.deepEqual(Object.keys(jobs).sort(), [...required, ...extra].sort(), 'Unexpected workflow graph');
  for (const job of required) assert.equal(jobs[job].result, 'success', job + ' must succeed');
  for (const job of extra) assert.equal(jobs[job].result, extended ? 'success' : 'skipped', job + ' wrong disposition');

  checkInventory(inventory);
  const pending = new Set(['contracts', 'postgres', 'chromium-a', 'chromium-b', 'webkit', 'pwa-repeat']);
  if (extended) for (const lane of ['astra-node', 'astra-mobile', 'astra-webkit', 'train', 'picker-repeat', 'journal', 'journal-postgres']) pending.add(lane);
  for (const receipt of receipts) {
    const {lane} = receipt;
    assert.ok(pending.delete(lane), 'Unexpected or duplicate result ' + lane);
    assert.deepEqual(receipt.identity, identity, lane + ' wrong candidate or attempt');
    assert.equal(receipt.status, 'passed', lane + ' did not pass');
    if (Object.hasOwn(nodeFloors, lane)) {
      assert.ok(Number.isSafeInteger(receipt.count) && receipt.count >= nodeFloors[lane], lane + ' incomplete');
      assert.equal(receipt.count, receipt.passed);
      assert.deepEqual(receipt.files, nodeFiles(lane), lane + ' file mismatch');
      if (lane === 'postgres') assert.equal(receipt.appearanceChecks, 14);
    } else {
      equalCases(receipt.cases, plan(inventory, lane), lane);
      for (const t of receipt.cases) {
        assert.ok(t.status === 'passed' && t.expected === 'passed' && t.retry === 0, lane + ' non-pass ' + key(t));
      }
    }
  }
  assert.equal(pending.size, 0, 'Missing results: ' + [...pending].join(', '));
}
