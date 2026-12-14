import assert from 'node:assert/strict';
import test from 'node:test';
import minimums from '../scripts/qualification/minimums.json' with { type: 'json' };
import { needsExtended, nodeFiles, nodeFloors, plan, verifyGate } from '../scripts/qualification/plan.mjs';

// Synthetic discovery uses the full file floors. The gate separately collects
// real project/file/title/repetition identities from the immutable checkout.
const inventory = ['chromium', 'webkit'].flatMap(project =>
  Object.entries(minimums).flatMap(([file, count]) =>
    Array.from({ length: count }, (_, i) => ({
      file, project, index: 0, title: (file === 'pwa-update.spec.js'
        ? ['real waiting worker: idle approval', 'new shell with older worker'][i]
        : file === 'astra-physical-acceptance.spec.js' && !i ? 'blank workout gets' : '') || String(i)
    }))));
const identity = { sha: 'checkout', tree: 'tree', candidate: 'head', run: 'run', attempt: '1' };

function fixture(extended = true) {
  const jobs = Object.fromEntries(['contracts', 'database', 'chromium', 'webkit', 'astra', 'train', 'journal']
    .map((job, i) => [job, { result: extended || i < 4 ? 'success' : 'skipped' }]));
  const lanes = ['contracts', 'postgres', 'chromium-a', 'chromium-b', 'webkit', 'pwa-repeat'];
  if (extended) lanes.push('astra-node', 'astra-mobile', 'astra-webkit', 'train', 'picker-repeat', 'journal', 'journal-postgres');
  const receipts = lanes.map(lane => ({
    lane, identity: { ...identity }, status: 'passed',
    ...(nodeFloors[lane]
      ? { files: nodeFiles(lane), count: nodeFloors[lane], passed: nodeFloors[lane], appearanceChecks: 14 }
      : { cases: plan(inventory, lane).map(t => ({ ...t, status: 'passed', expected: 'passed', retry: 0 })) })
  }));
  return { jobs, identity, inventory, receipts, extended };
}

test('qualification requires all PR, stack and main suites and the original push collection', () => {
  assert.equal(needsExtended('push', 'refs/heads/topic'), false);
  assert.equal(needsExtended('push', 'refs/heads/main'), true);
  assert.equal(needsExtended('push', 'refs/heads/codex/qualification-stack-001'), true);
  assert.equal(needsExtended('pull_request', 'refs/pull/1/merge'), true);
  assert.throws(() => needsExtended('unknown', 'main'));
  verifyGate(fixture(true));
  verifyGate(fixture(false));
});

test('no unfinished or skipped prerequisite can pass, including a hidden matrix child', () => {
  const f = fixture();
  for (const job of Object.keys(f.jobs)) {
    for (const result of ['cancelled', 'skipped', 'failure', 'in_progress', undefined]) {
      assert.throws(() => verifyGate({ ...f, jobs: { ...f.jobs, [job]: { result } } }));
    }
  }
  for (const receipt of f.receipts) {
    assert.throws(() => verifyGate({ ...f, receipts: f.receipts.filter(r => r !== receipt) }), /Missing results/);
  }
  assert.throws(() => verifyGate({ ...f, receipts: f.receipts.concat(f.receipts[0]) }), /duplicate/);
});

test('exact candidate, run, attempt, engine, case and repeat identity required', () => {
  const f = fixture();
  for (const field of Object.keys(identity)) {
    assert.throws(() => verifyGate({ ...f, identity: { ...identity, [field]: 'different' } }), /wrong candidate/);
  }
  const lane = f.receipts.find(r => r.lane === 'pwa-repeat');
  assert.equal(lane.cases.length, 20);
  const first = lane.cases[0];
  for (const change of [{status:'skipped'}, {status:'failed'}, {status:'interrupted'}, {expected:'failed'},
    {retry:1}, {project:'chromium'}, {title:'other'}, {index:1}]) {
    lane.cases[0] = { ...first, ...change };
    assert.throws(() => verifyGate(f), /non-pass|unexpected or duplicate/);
  }
  lane.cases[0] = first;
  lane.cases.pop();
  assert.throws(() => verifyGate(f), /missing/);
});

test('incomplete discovery, partial Node and missing SQL evidence fail closed', () => {
  const f = fixture();
  assert.throws(() => verifyGate({ ...f, inventory: inventory.slice(1) }), /below main/);
  f.receipts[1].appearanceChecks = 13;
  assert.throws(() => verifyGate(f));
  f.receipts[1].appearanceChecks = 14;
  const file = f.receipts[0].files.pop();
  assert.throws(() => verifyGate(f), /file mismatch/);
  f.receipts[0].files.push(file);
  f.receipts[0].passed--;
  assert.throws(() => verifyGate(f));
  f.receipts[0].count--;
  assert.throws(() => verifyGate(f), /incomplete/);
});
