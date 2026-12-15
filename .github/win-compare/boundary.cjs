'use strict';
// Synthetic ports, unchanged controller. No browser run or wall-clock sleeps.
const assert = require('node:assert/strict');
const vm = require('node:vm');
const source = require('node:fs').readFileSync('timer-controller.js', 'utf8');
module.exports = function boundary(resumeMs, deliver) {
  let clock = 0, tick, onVisibility, writes = 0;
  const elements = {
    timerCard:{dataset:{}, classList:{remove(){},add(){}}},
    timerSkip:{addEventListener(){}}, timerDisplay:{}
  };
  const doc = {visibilityState:'visible',addEventListener(name,fn){
    if (name === 'visibilitychange') onVisibility = fn;
  }};
  const w = {addEventListener(){}};
  const state = {restTimerEndsAt:150000, timerPreferences:{sound:false,vibration:false}};
  vm.runInNewContext(source,{window:w},{timeout:2000});
  const c = w.BigGainsTimerController.create({
    getState:()=>state,getActiveWorkout:()=>({id:'synthetic'}),
    getElement:id=>elements[id],persist(){writes++;},setPetState(){},
    now:()=>clock,resolveRestDuration:()=>150,formatTime:String,
    windowTarget:w,documentTarget:doc,navigatorTarget:{},
    scheduleInterval(cb,ms){assert.equal(ms,1000);tick=cb;return 1;},
    cancelInterval(){tick=null;},cancelTimeout(){}
  });
  c.initialize();
  c.reconcile();
  const first = tick;
  doc.visibilityState='hidden';
  onVisibility();
  clock=resumeMs;
  doc.visibilityState='visible';
  if (deliver) onVisibility();
  function sample(t) {
    clock=t;
    const s=c.getStatus();
    assert.equal(s.deadline,150000);
    assert.equal(s.lifecycle,'running');
    assert.equal(s.tickerActive,true);
    assert.equal(elements.timerSkip.disabled,false);
    assert.equal(Number(elements.timerDisplay.textContent),s.remainingSeconds);
    assert.equal(writes,0);
    const bound=Math.ceil((s.deadline-t)/1000);
    return {t,remaining:s.remainingSeconds,bound,originalUpperBoundPass:s.remainingSeconds<=bound};
  }
  const same=sample(resumeMs);
  assert.equal(same.remaining===same.bound,deliver);
  assert.equal(tick!==first,deliver);
  const early=sample(resumeMs+5), late=sample(resumeMs+179);
  assert.equal(early.originalUpperBoundPass,deliver);
  assert.equal(late.originalUpperBoundPass,false);
  let next;
  if (deliver) {
    clock=resumeMs+1000;
    tick();
    next=sample(clock);
    assert.equal(next.remaining,next.bound);
  }
  return {resumeMs,deliver,same,early,late,next,writes};
};
