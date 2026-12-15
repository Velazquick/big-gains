'use strict';
// Playwright's own step timestamps. Retain only three target files and recovery operations.
const fs=require('node:fs'),path=require('node:path');
module.exports=class {
  onBegin(config) {
    this.file='qualification-data/'+process.env.QUALIFICATION_LANE+'-steps.jsonl';
    fs.writeFileSync(this.file,JSON.stringify({workers:config.workers,fullyParallel:config.fullyParallel,
      timeout:config.projects[0].timeout,retries:config.projects[0].retries})+'\n');
  }
  record(t,r,step,phase) {
    const file=path.basename(t.location.file);
    if (!['alexa-timer-stuck-skip','appearance-v1','jorge-train-ui-refresh','fresh-device-recovery',
          'storage','user-data-export','workout-integrity'].includes(file.split('.')[0])) return;
    if (step.category==='test.attach') return;
    fs.appendFileSync(this.file,JSON.stringify({file,title:t.title,worker:r.workerIndex,phase,
      step:step.title.slice(0,130),category:step.category,at:Date.now(),start:+step.startTime,
      ms:step.duration,failed:!!step.error})+'\n');
  }
  onStepBegin(t,r,s){this.record(t,r,s,'begin');}
  onStepEnd(t,r,s){this.record(t,r,s,'end');}
};
