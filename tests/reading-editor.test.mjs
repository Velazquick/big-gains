import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';

const window = {};
runInNewContext(readFileSync(new URL('../measurement-units.js', import.meta.url), 'utf8'), { window });
const units = window.BigGainsUnits;
const now = '2026-08-08T01:00:00.000Z';
function profile() {
  return {
    profileId: 'independent-fixture',
    weights: [{weight: 181.23456789,date:'2026-08-05T01:00:00Z'}, {weight:170,date:'2026-08-01T01:00:00Z'}],
    workouts: [{id:'saved'}], activeWorkout: {id:'active'}, restTimerEndsAt: 1786100000000
  };
}
function fixture() {
  const f = { state:profile(), owned:true, time:now, commits:0 };
  f.editor = units.createReadingEditor({
    getState:()=>f.state, canWrite:()=>f.owned, now:()=>f.time, persist:()=>{
      if (f.fault) return f.fault();
      f.commits++;
      f.saved = structuredClone(f.state);
      return {committed:true};
    }
  });
  return f;
}
for (const [failure,fault] of Object.entries({
  exception:()=>{throw new DOMException('Synthetic quota','QuotaExceededError')},
  refusal:()=>({committed:false}),missing:()=>undefined
})) {
  for (const [operation,action,raw] of [
    ['create','save','182.5'],['edit','save','182.5'],['delete','delete'],['preference','unit','kg']
  ]) test(operation+' survives '+failure+' and retry without adopting changes twice',()=>{
    const f=fixture(), state=f.state, before=structuredClone(state);
    const {weights,activeWorkout,workouts}=state, refs=weights.slice();
    const intent=f.editor.begin(['edit','delete'].includes(operation)?weights[0]:null);
    f.fault=()=>{workouts.push({id:'independent'}); return fault()};
    assert.equal(intent.commit(action,raw),'failed');
    before.workouts.push({id:'independent'});
    assert.deepEqual(state,before);
    assert.equal(state.activeWorkout,activeWorkout);
    assert.equal(state.workouts,workouts);
    assert.equal(state.weights,weights);
    refs.forEach((row,i)=>assert.equal(weights[i],row));
    assert.equal(f.commits,0);
    f.time='2026-08-09T01:00:00.000Z';
    f.fault=null;
    assert.equal(intent.commit(action,raw),'saved');
    assert.equal(intent.commit(action,raw),'stale');
    assert.equal(f.commits,1);
    assert.equal(f.saved.workouts[1].id,'independent');
    if(operation==='create')assert.deepEqual(f.saved.weights[0],{weight:182.5,date:now});
    if(operation==='edit'){
      assert.equal(weights[0],refs[0]);
      assert.equal(f.saved.weights[0].date,before.weights[0].date);
      assert.equal(f.saved.weights[0].weight,182.5);
    }
    if(operation==='delete')assert.deepEqual(f.saved.weights,[before.weights[1]]);
    if(operation==='preference')assert.equal(f.saved.unitPreferences.weightUnit,'kg');
  });
}
test('intent cannot mutate a retired owner, restored profile, edited row, changed units or replaced collection',()=>{
  for(const change of [
    f=>{f.owned=false}, f=>{f.state=structuredClone(f.state)}, f=>{f.state.weights[0].weight++},
    f=>{f.state.weights=[...f.state.weights]}, f=>{f.state.unitPreferences=units.preference({weightUnit:'kg'})},
    f=>{f.state.weights.shift()}, (f,intent)=>intent.cancel()
  ]){
    const f=fixture(),intent=f.editor.begin(f.state.weights[0]);
    change(f,intent);
    const before=structuredClone(f.state);
    assert.equal(intent.commit('delete'),'stale');
    assert.deepEqual(structuredClone(f.state),before);
    assert.equal(f.commits,0);
  }
});
test('no-op metric edits retain every bit of historical precision, new entries honor the physical column',()=>{
  const f=fixture(),original=structuredClone(f.state.weights);
  for(const unit of ['kg','lb','kg']){
    assert.equal(f.editor.begin().commit('unit',unit),'saved');
    const entry=f.state.weights[0];
    const edited=f.editor.begin(entry);
    assert.equal(edited.commit('save',String(units.inputValue(entry.weight,f.state))),'unchanged');
    assert.deepEqual(f.state.weights,original);
  }
  assert.equal(units.readingPounds('100',f.state),220.462);
  assert.equal(units.toCanonicalPounds('100','kg'),220.46226218);
  for(const bad of ['',null,undefined,0,-1,false,'0.00000001','0x55','88kg','1e2',Infinity,99999999])
    assert.equal(units.readingPounds(bad,f.state),null);
  assert.equal(f.editor.begin().commit('save','100'),'saved');
  assert.equal(f.editor.begin().commit('save','100'),'saved');
  assert.equal(f.saved.weights.length,4);
  assert.deepEqual(f.saved.weights.slice(0,2),[{weight:220.462,date:now},{weight:220.462,date:now}]);
});
