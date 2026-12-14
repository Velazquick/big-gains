import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { execFile } from 'node:child_process';

const lane = process.env.QUALIFICATION_LANE;
const directory = 'qualification-data';
const file = directory + '/' + lane;
const write = (path, value) => writeFileSync(path, JSON.stringify(value) + '\n');
function identify(test) {
  return {
    project: test.parent.project().name,
    file: relative('tests', test.location.file).split(sep).join('/'),
    title: test.titlePath().slice(3).join(' › '),
    index: test.repeatEachIndex
  };
}

export default class Reporter {
  onBegin(config, suite) {
    mkdirSync(directory, { recursive: true });
    const inventory = suite.allTests().map(identify);
    write(file + '-inventory.json', inventory);
    if (lane === 'inventory') return;
    this.cases = [];
    writeFileSync(file + '.jsonl', '');
    this.record({ event: 'begin', count: inventory.length, workers: config.workers, node: process.version });
    // A failed process may never reach onEnd. Stream per-case data to disk and
    // a compact heartbeat to the job log even if the artifact step cannot run.
    this.sample();
    this.timer = setInterval(() => this.sample(), 60000);
    this.timer.unref();
  }
  record(event) {
    appendFileSync(file + '.jsonl', JSON.stringify({ at: Date.now(), ...event }) + '\n');
  }
  sample() {
    const completed = this.cases.length;
    if (process.platform === 'win32') return;
    execFile('ps', ['-Ao', 'pid,ppid,rss,comm'], { timeout: 5000 }, (error, stdout) => {
      const browsers = stdout.split('\n').filter(line => /webkit|chrome|chromium|playwright/i.test(line));
      const rssKiB = browsers.reduce((sum, row) => sum + Number(row.trim().split(/\s+/)[2]), 0);
      const heartbeat = { lane, completed, processes: browsers.length, rssKiB, sampled: !error };
      this.record({ event: 'sample', ...heartbeat });
      console.log('Qualification heartbeat ' + JSON.stringify(heartbeat));
    });
  }
  onTestBegin(test, result) {
    this.record({ event: 'start', ...identify(test), worker: result.workerIndex });
  }
  onStepEnd(test, result, step) {
    if (step.category === 'test.step' || step.category === 'hook' || step.error) {
      this.record({ event: 'step', worker: result.workerIndex, step: step.title.slice(0, 150), ms: step.duration, failed: !!step.error });
    }
  }
  onTestEnd(test, result) {
    const item = { ...identify(test), status: result.status, expected: test.expectedStatus, retry: result.retry };
    this.cases.push(item);
    this.record({ event: 'end', ...item, worker: result.workerIndex, ms: result.duration });
  }
  onEnd(result) {
    if (!this.cases) return;
    clearInterval(this.timer);
    this.record({ event: 'finish', status: result.status, ms: result.duration });
    write(file + '-finished.json', { status: result.status, cases: this.cases });
  }
}
