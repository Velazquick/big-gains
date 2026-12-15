'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const assert=require('node:assert/strict'),{execFileSync}=require('node:child_process');
const crypto=require('node:crypto');
const root=process.cwd();
const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim();
const hash=(data,algo='sha256')=>crypto.createHash(algo).update(data).digest('hex').toUpperCase();
const q='qualification-data/';
fs.mkdirSync(q,{recursive:true});
const save=(name,data)=>fs.writeFileSync(q+name+'.json',JSON.stringify(data,null,2)+'\n');
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const id={
  sha:git('rev-parse','HEAD'),tree:git('rev-parse','HEAD^{tree}'),
  node:process.version,arch:process.arch,os:os.release(),cpus:os.availableParallelism(),
  ram:os.totalmem(),cpuModel:os.cpus()[0].model,
  tool:read('node_modules/@playwright/test/package.json').version,
  core:read('node_modules/playwright-core/package.json').version,
  runner:read('node_modules/playwright/package.json').version
};
function clean() {
  assert.equal(git('rev-parse','--is-shallow-repository'),'false');
  assert.equal(git('status','--porcelain','--untracked-files=normal'),'');
  const records=git('ls-tree','-r','-z','HEAD').split('\0').filter(Boolean);
  for(const row of records) {
    const [meta,file]=row.split('\t'),buf=fs.readFileSync(file);
    const actual=hash(Buffer.concat([Buffer.from('blob '+buf.length+'\0'),buf]),'sha1');
    assert.equal(actual,meta.split(' ')[2].toUpperCase(),file);
  }
  return records.length;
}
const lanes={'local-downloads':[83,1,'94A8161D13FB9578B37A5F793CEC3DB91E334FC50D303519DA4BD6FE537575DA'],
  'local-normal':[716,2,'E3D20F4C9F0D17DEC54F39E33038D4641A4244949B19FA458414CE6439632AED']};
async function main() {
  const plan=await import(require('node:url').pathToFileURL(path.join(root,'scripts/qualification/plan.mjs')));
  assert.equal(id.sha,'964d11f0d7ae9f7bbba0ba3889a672f93f4c7708');
  assert.equal(id.tree,'c102bc2dcdd7016e30d80c87ffc13290a1b01fea');
  id.files=clean();
  if (process.argv[2]==='result') {
    const lane=process.argv[3], [count,workers,digest]=lanes[lane];
    assert.equal(hash(fs.readFileSync(q+lane+'-inventory.json')),digest);
    const stream=fs.readFileSync(q+lane+'.jsonl','utf8').trim().split('\n').map(s=>JSON.parse(s));
    assert.equal(stream[0].workers,workers);
    assert.equal(stream[0].count,count);
    const actual=read(q+lane+'-finished.json');
    plan.equalCases(actual.cases,read(q+lane+'-inventory.json'),lane);
    assert.equal(actual.status,'passed');
    for(const test of actual.cases) assert.ok(test.status==='passed'&&test.expected==='passed'&&test.retry===0);
    return;
  }
  assert.equal(process.platform,'win32');
  assert.equal(id.arch,'arm64');
  assert.equal(id.node,'v24.16.0');
  assert.ok(id.cpus>=4);
  for(const v of [id.tool,id.core,id.runner])assert.equal(v,'1.62.1');
  assert.equal(process.env.CI,'true');
  for(const name of ['PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH','NODE_OPTIONS','BIG_GAINS_WEBKIT_QA','QUALIFICATION_LANE','PORT','HOST']) assert.ok(!process.env[name],name);
  const pw=require(path.resolve('node_modules/playwright'));
  const chrome=pw.chromium.executablePath(),base=path.resolve(path.dirname(chrome),'../..');
  id.hashes={};
  function pin(key,file,expected) {
    id.hashes[key]=hash(fs.readFileSync(file));
    assert.equal(id.hashes[key],expected,key);
  }
  pin('node',process.execPath,'6694C2553F41D6B7CD6E396536E9AD5A9F4E1B898D59E4E0EC5DE127096EB6DB');
  pin('lock','package-lock.json','15B863EA88BBE3DDC9D63888C62496728973A13E0B91037BCB304C1224FCF6E7');
  pin('manifest','node_modules/playwright-core/browsers.json','F306EED529599B1EAF2F8A85DB9DE2B23E1A3FE36C2B66434B7C9434FB627A99');
  pin('chrome',chrome,'409805A16D6416087E6B2F778DF1CF8F7BBB267D6B99F6B5BB0A618EACE234F2');
  pin('shell',path.join(base,'chromium_headless_shell-1234/chrome-headless-shell-win64/chrome-headless-shell.exe'),'CE4635CD0E5DC0E21494542A701F347E91C1F1D821970578D97ED8DF4CED50EF');
  pin('video',path.join(base,'ffmpeg-1011/ffmpeg-win64.exe'),'5B8F3F59BA61685828939FF3C833109748ADBDEA2FFF4B4AE570C9FC0FC1FF4D');
  id.browser=read('node_modules/playwright-core/browsers.json').browsers.find(b=>b.name==='chromium-headless-shell');
  save('machine',id);
  console.log(JSON.stringify(id));
  // Collection only. Zero test bodies execute before both lane orders match.
  execFileSync(process.execPath,['node_modules/playwright/cli.js','test','--list','--reporter=./scripts/qualification/reporter.mjs'],
    {env:{...process.env,BIG_GAINS_WEBKIT_QA:'true',QUALIFICATION_LANE:'inventory'},stdio:'inherit'});
  pin('inventory',q+'inventory-inventory.json','2B65E5FBE9E230FB58B2595C33ABD8FB09CC8E9AF965F8F652965B568014DA9D');
  const inv=read(q+'inventory-inventory.json');
  plan.checkInventory(inv);
  for(const [lane,[count,,digest]] of Object.entries(lanes)) {
    const cases=plan.plan(inv,lane);
    assert.equal(cases.length,count);
    assert.equal(hash(JSON.stringify(cases)+'\n'),digest);
    fs.writeFileSync(q+lane+'-files.txt',[...new Set(cases.map(t=>t.file))].sort().join('\n')+'\n');
    id.hashes[lane]=digest;
  }
  save('eligible',id);
  console.log('Eligible inventory and binaries');
}
main().catch(e=>{console.error(e);process.exitCode=1;});
