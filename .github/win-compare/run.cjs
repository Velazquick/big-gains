'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),cp=require('node:child_process');
const assert=require('node:assert/strict');
const q='qualification-data/';
const identity=JSON.parse(fs.readFileSync(q+'eligible.json','utf8'));
assert.equal(identity.sha,'964d11f0d7ae9f7bbba0ba3889a672f93f4c7708');
const boundary=require('./boundary.cjs');
const controls=[boundary(994,true),boundary(11994,true),boundary(11994,false)];
fs.writeFileSync(q+'clock.json',JSON.stringify(controls,null,2));
const sample=()=>fs.appendFileSync(q+'host.jsonl',JSON.stringify({
  at:Date.now(),free:os.freemem(),cpu:os.cpus().map(c=>c.times),tmpFree:Number(fs.statfsSync(os.tmpdir()).bavail)*fs.statfsSync(os.tmpdir()).bsize
})+'\n');
const timer=setInterval(sample,5000);
sample();
function execute(args,env) {
  return new Promise((resolve,reject)=>{
    const child=cp.spawn(process.execPath,args,{env:{...process.env,...env},stdio:'inherit',windowsHide:true});
    child.once('error',reject);
    child.once('close',(code,signal)=>resolve({code,signal}));
  });
}
async function run() {
  const outcomes=[];
  for(const [lane,workers] of [['local-downloads',1],['local-normal',2]]){
    const start=Date.now();
    const result=await execute(['node_modules/playwright/cli.js','test','--project=chromium',
      '--test-list',q+lane+'-files.txt',
      '--reporter=list,html,./scripts/qualification/reporter.mjs,'+path.join(__dirname,'steps.cjs'),
      '--output=test-results/'+lane,'--workers='+workers],{
        DEBUG:'pw:browser',DEBUG_COLORS:'0',BIG_GAINS_WEBKIT_QA:'false',QUALIFICATION_LANE:lane,
        PLAYWRIGHT_HTML_OPEN:'never',PLAYWRIGHT_HTML_OUTPUT_DIR:'playwright-report/'+lane
      });
    const verify=await execute([path.join(__dirname,'check.cjs'),'result',lane],{});
    outcomes.push({lane,workers,start,end:Date.now(),result,verify});
    fs.writeFileSync(q+'outcomes.json',JSON.stringify(outcomes,null,2));
  }
  assert.ok(outcomes.length===2 && outcomes.every(x=>x.result.code===0&&x.verify.code===0));
}
run().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{clearInterval(timer);sample();});
