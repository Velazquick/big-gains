import assert from 'node:assert/strict';
import { availableParallelism } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { checkInventory, equalCases, nodeFiles, nodeFloors, needsExtended, plan, suites, verifyGate } from './plan.mjs';

const root = 'qualification-data';
const cli = 'node_modules/playwright/cli.js';
const reporter = './scripts/qualification/reporter.mjs';
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const git = (...args) => execFileSync('git', args, {encoding:'utf8'}).trim();
const [mode, name] = process.argv.slice(2);
const ci = process.env.GITHUB_ACTIONS === 'true';
const receipts = root + '/receipts';
mkdirSync(receipts, { recursive: true });

function identify() {
  const sha = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  const candidate = process.env.QUALIFICATION_HEAD || sha;
  const dirty = git('status', '--porcelain', '--untracked-files=normal') !== '';
  if (ci) {
    assert.equal(sha, process.env.GITHUB_SHA, 'Wrong workflow checkout');
    assert.equal(git('rev-parse', '--is-shallow-repository'), 'false');
    assert.match(candidate, /^[0-9a-f]{40}$/);
    assert.equal(git('rev-parse', candidate + '^{tree}'), tree, 'PR tree differs from candidate. Refresh the branch.');
    assert.equal(dirty, false, 'Checkout changed');
  }
  return {sha, tree, candidate, dirty, run: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT};
}

function execute(command, args, { capture = false, env = {} } = {}) {
  const child = spawnSync(command, args, {
    env: {...process.env, ...env}, encoding:'utf8', maxBuffer: 64 * 1024 * 1024,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit'
  });
  if (capture) {
    process.stdout.write(child.stdout || '');
    process.stderr.write(child.stderr || '');
  }
  if (child.error) throw child.error;
  assert.equal(child.status, 0, command + ' exited ' + (child.signal || child.status));
  return child;
}

function discover() {
  const path = root + '/inventory-inventory.json';
  rmSync(path, {force:true});
  execute(process.execPath, [cli, 'test', '--list', '--reporter=' + reporter],
    { env: { BIG_GAINS_WEBKIT_QA: 'true', QUALIFICATION_LANE: 'inventory' } });
  const inventory = read(path);
  checkInventory(inventory);
  return inventory;
}

function publish(lane, identity, result) {
  assert.deepEqual(identify(), identity);
  const receipt = {lane, identity, ...result};
  writeFileSync(receipts + '/' + lane + '.json', JSON.stringify(receipt) + '\n');
  console.log('Verified ' + lane + ' ' + (result.count ?? result.cases.length) + ' ' + JSON.stringify(identity));
}

function browser(lane, inventory) {
  const identity = identify();
  const {engines = ['chromium'], grep, repeat, parallel} = suites[lane];
  const cases = plan(inventory, lane);
  const path = root + '/' + lane;
  const list = path + '-files.txt';
  writeFileSync(list, [...new Set(cases.map(t => t.file))].sort().join('\n') + '\n');
  for (const f of [path + '-finished.json', receipts + '/' + lane + '.json']) rmSync(f, {force:true});
  const args = [cli, 'test', ...engines.map(e => '--project=' + e), '--test-list', list,
    '--reporter=' + (ci ? 'line' : 'list') + ',html,' + reporter, '--output=test-results/' + lane];
  // Leave three minutes for reporter flush before the external step watchdog.
  if (ci && lane === 'webkit') args.push('--global-timeout=2100000');
  if (!parallel) args.push('--workers=1');
  // Three Windows four-worker runs saw 60–176 second cleanup stalls.
  // Keep parallel isolation, but bound concurrent native browser lifetimes.
  else if (!ci && process.platform === 'win32' && availableParallelism() >= 4) args.push('--workers=2');
  if (grep) args.push('--grep', grep);
  if (repeat) args.push('--repeat-each=' + repeat);
  execute(process.execPath, args, {env: {
    BIG_GAINS_WEBKIT_QA: engines.includes('webkit') ? 'true' : 'false',
    PLAYWRIGHT_HTML_OPEN: 'never', PLAYWRIGHT_HTML_OUTPUT_DIR: 'playwright-report/' + lane,
    QUALIFICATION_LANE: lane
  }});
  const actual = read(path + '-finished.json');
  assert.equal(actual.status, 'passed');
  equalCases(actual.cases, cases, lane);
  for (const item of actual.cases) {
    assert.ok(item.status === 'passed' && item.expected === 'passed' && item.retry === 0, 'Unexpected outcome ' + JSON.stringify(item));
  }
  publish(lane, identity, actual);
}

function contracts(lane) {
  assert.ok(Object.hasOwn(nodeFloors, lane));
  const identity = identify();
  rmSync(receipts + '/' + lane + '.json', {force:true});
  let appearanceChecks;
  if (lane === 'postgres') {
    const sql = execute('psql', ['-h', 'localhost', '-U', 'postgres', '-d', 'appearance_test',
      '-v', 'ON_ERROR_STOP=1', '-f', 'tests/appearance-contract.sql'], {capture:true});
    assert.match(sql.stderr, /14 appearance contract checks passed/);
    appearanceChecks = 14;
  }
  const files = nodeFiles(lane);
  const args = lane === 'contracts' ? ['scripts/run-unit-tests.mjs'] :
    ['--test', '--test-reporter=tap', ...files.map(f => 'tests/' + f)];
  const { stdout } = execute(process.execPath, args, {capture:true, env:{ QUALIFICATION_TAP:'true' }});
  if (lane === 'contracts') {
    assert.deepEqual(JSON.parse(/^Node files (.+)$/m.exec(stdout)?.[1]), files);
  }
  const total = metric => {
    const lines = [...stdout.matchAll(new RegExp('^# ' + metric + ' ([0-9]+)\\r?$', 'gm'))];
    assert.equal(lines.length, 1, 'Missing or duplicate TAP ' + metric);
    return Number(lines[0][1]);
  };
  const count = total('tests'), passed = total('pass');
  assert.ok(count >= nodeFloors[lane] && count === passed, 'Incomplete Node run');
  for (const field of ['fail', 'cancelled', 'skipped', 'todo']) assert.equal(total(field), 0);
  publish(lane, identity, {status:'passed', count, passed, files, appearanceChecks});
}

if (mode === 'browser') {
  browser(name, discover());
} else if (mode === 'node') {
  contracts(name);
} else if (mode === 'local' && (name || process.env.BIG_GAINS_WEBKIT_QA === 'true')) {
  // Preserve explicit local Playwright flags and opt-in two-engine invocations.
  execute(process.execPath, [cli, 'test', ...process.argv.slice(3)]);
} else if (mode === 'local') {
  const inventory = discover();
  // Always run both groups, preserving the first non-zero outcome. Fresh
  // one-worker lifetime for the four files with recurrent download stalls.
  for (const lane of ['local-downloads', 'local-normal']) {
    try { browser(lane, inventory); } catch (error) { console.error(error); process.exitCode = 1; }
  }
} else if (mode === 'gate') {
  const identity = identify();
  const jobs = JSON.parse(process.env.QUALIFICATION_JOBS);
  assert.notEqual(process.env.QUALIFICATION_DIAGNOSTIC, 'true', 'Marked workers cannot qualify');
  const extended = needsExtended(process.env.GITHUB_EVENT_NAME, process.env.GITHUB_REF);
  const results = [];
  for (const dir of readdirSync('proof')) {
    const path = 'proof/' + dir + '/receipts';
    if (!existsSync(path)) throw Error('No completion receipts in ' + dir);
    for (const file of readdirSync(path)) results.push(read(path + '/' + file));
  }
  verifyGate({ jobs, extended, identity: JSON.parse(JSON.stringify(identity)), inventory: discover(), receipts: results });
  console.log('Every required suite passed', identity, results.map(r => [r.lane, r.count ?? r.cases.length]));
} else {
  throw Error('Expected browser <lane>, node <lane>, local or gate');
}
