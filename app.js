const DEFAULT_REST=150;
const workoutControlsApi=window.workoutControls;
const notesApi=window.workoutNotes;
const progressApi=window.workoutProgress;
const analyticsApi=window.BigGainsAnalytics;
const userExportApi=window.BigGainsUserDataExport;
const unitsApi=window.BigGainsUnits;
const WEEK_PLAN=PROFILE.weekPlan;
const exerciseCatalog=window.BigGainsExerciseCatalog;
const CATALOG_EXERCISES=exerciseCatalog.exercises;
const $=id=>document.getElementById(id);
const uid=()=>crypto.randomUUID?crypto.randomUUID():`${Date.now()}-${Math.random().toString(16).slice(2)}`;
const routineVariantSelections={};
let state;
const routineEngine=BigGainsRoutineEngine.create({profile:PROFILE,exerciseCatalog,getState:()=>state,getVariantSelections:()=>routineVariantSelections});
window.workoutRoutineEngine=routineEngine;
const DEFAULT_ROUTINES=routineEngine.defaultRoutines;
const LIBRARY_ROUTINE_TYPES=routineEngine.libraryRoutineTypes;
const statePersistenceApi=bigGainsStatePersistence.create({account:ACCOUNT,profile:PROFILE,profileConfig:PROFILE_CONFIG,validWorkoutTypes:Object.keys(DEFAULT_ROUTINES),createId:uid,slug:exerciseCatalog.idForName,exerciseCatalog});
const hadStoredState=statePersistenceApi.hasStoredState();
state=statePersistenceApi.load();
if(bigGainsAccounts.runtime.kind==='independent'&&bigGainsAccounts.runtime.newlyProvisioned&&!hadStoredState&&statePersistenceApi.status().writable){
  state.onboarding={contractVersion:1,status:'in_progress',lastStage:'welcome',completedAt:null,skippedAt:null};
  statePersistenceApi.save(state,null);
  bigGainsAccounts.completeIndependentBootstrap(bigGainsAccounts.runtime.authUserId);
}
let selectedDay=(state.activeWorkout&&state.activeWorkout.type)||(todaysWorkout()==='Rest'?PROFILE.capabilities.restFallbackWorkout:todaysWorkout());
let active=state.activeWorkout||null;
let workoutTicker=null,deferredPrompt=null,cancelArmedUntil=0,setRemovalArmed=null,setRemovalTimer=null,exerciseRemovalArmed=null,exerciseRemovalTimer=null,exerciseSwapArmed=null,exerciseSwapTimer=null,routineResetArmedUntil=0,routineResetTimer=null;
let routineDraftDay=selectedDay,routineDraft=[];
let quickCompatExerciseId=null,routineCompatExerciseId=null;
let completionReceipt=null;
// v110 persists only session start, not set completion/activity time. Never backdate.
const staleSessionHours=6;
let staleResume=null,staleDiscardOwner=null,staleClearedWorkout=null;
function staleSessionCondition(workout,now=Date.now()){
  const start=Date.parse(workout?.startedAt);
  if(!workout||workout.completedAt||!Number.isFinite(start)||start>now)return false;
  const day=value=>{const date=new Date(value);return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;};
  return day(start)!==day(now)||now-start>=staleSessionHours*3600000;
}
function staleRecoverySafety(){
  const blocked=reason=>({safe:false,reason});
  try{
    if(!window.BigGainsRuntimeGate?.canInteract()||!window.BigGainsBootGate?.canRender())return blocked('unknown');
    const sync=window.BigGainsCloudSync?.status();
    if(!sync||!Number.isSafeInteger(sync.pending)||sync.pending<0
      ||!Number.isSafeInteger(sync.capturePending)||sync.capturePending<0
      ||['busy','comparing','reconciliationInFlight'].some(key=>typeof sync[key]!=='boolean'))return blocked('unknown');
    // Outbound work and unverified backup parity do not own the local workout.
    // Actual conflicting recovery/replacement still fails closed.
    if(sync.sameEntityConflict?.eligible||(sync.remoteFastForward?.conflict&&sync.remoteFastForward.reason!=='local-queue-not-empty'))return blocked('recovery');
    if(statePersistenceApi.status().writable!==true)return blocked('recovery');
    for(const [owner,reason,port] of [[window.BigGainsManagedProfileRecovery,'recovery','updateSafety'],[window.BigGainsProgramPortability,'program','localMutationSafety']]){
      const safe=owner?.[port]?.();
      if(safe!==true)return blocked(safe===false?reason:'unknown');
    }
    const migration=window.BigGainsControlledMigration?.status?.();
    if(typeof migration?.busy!=='boolean')return blocked('unknown');
    return migration.busy?blocked('migration'):{safe:true,reason:null};
  }catch{return blocked('unknown');}
}
function staleRecoveryWritable(){return staleRecoverySafety().safe;}
function observeSupport({workout=active,action=null,presented=false}={}){
  try{
    const read=fn=>{try{return fn();}catch{return undefined;}};
    const sync=read(()=>window.BigGainsCloudSync?.status?.()),safety=staleRecoverySafety(),stale=staleSessionCondition(active);
    const completionCount=action==='finish'?state.workouts.filter(w=>w.id===workout?.id).length:null;
    const comparison=sync?.lastComparison,program=read(()=>window.BigGainsProgramPortability?.status?.());
    const conflict=typeof sync?.sameEntityConflict?.eligible==='boolean'||typeof sync?.remoteFastForward?.conflict==='boolean'
      ?Boolean(sync.sameEntityConflict?.eligible||sync.remoteFastForward?.conflict):undefined;
    window.BigGainsTelemetry?.support?.({
      active_unfinished:Boolean(active&&!active.completedAt),stale,
      finish_permitted:Boolean(active&&safety.safe&&!hasPendingEdits(active)&&active.exercises.some(e=>e.sets.some(s=>s.completed))),
      discard_permitted:Boolean(active&&safety.safe),blocker:safety.safe?'none':safety.reason,
      reconciliation:!sync||['comparing','reconciliationInFlight'].some(k=>typeof sync[k]!=='boolean')||!Number.isSafeInteger(sync.pending)?'unknown':sync.reconciliationInFlight||sync.comparing||sync.capturePending?'checking':sync.pending?'pending':sync.lastResult?.blocked||comparison?.parity===false?'blocked':sync.backupVerified===true?'verified':'idle',
      pending_sync:sync?.pending,conflict_open:conflict,program_state:program?.status,
      parity_verified_at:sync?.backupVerified===true?comparison.comparedAt:undefined,
      completion_observed:action==='finish'?(completionCount===1?'once':completionCount>1?'multiple':'unknown'):'none'
    },{sessionKey:workout?.id||'idle',action,presented});
  }catch{}
}
function renderStaleRecovery(){
  const card=$('staleWorkoutRecovery');if(!card)return;
  const now=Date.now(),owner=active?`${ACCOUNT.storageNamespace}:${active.id}`:null;
  const stale=staleSessionCondition(active,now),safety=staleRecoverySafety(),writable=safety.safe;
  const diagnostic=$('diagnosticStaleRecovery');
  if(diagnostic)diagnostic.textContent=!stale?'No stale session':safety.safe?'Recovery safe':`Recovery blocked: ${safety.reason}`;
  $('cancelWorkout').disabled=!writable;
  const pending = hasPendingEdits(active);
  $('findUnsavedEdit').hidden = !pending;
  $('finishWorkout').disabled=pending||!writable||!active?.exercises.some(exercise=>exercise.sets.some(set=>set.completed));
  const acknowledged=staleResume?.owner===owner&&now>=staleResume.at&&now-staleResume.at<staleSessionHours*3600000;
  card.hidden=!stale||(acknowledged&&writable);
  observeSupport({presented:!card.hidden});
  if(card.hidden){staleDiscardOwner=null;return;}
  const start=new Date(active.startedAt),yesterday=new Date(now);yesterday.setDate(yesterday.getDate()-1);
  const day=start.toDateString()===new Date(now).toDateString()?'today':start.toDateString()===yesterday.toDateString()?'yesterday':start.toLocaleDateString();
  $('staleWorkoutContext').textContent=`${displayWorkout(active.type)} started ${day} at ${start.toLocaleTimeString([],{hour:'numeric',minute:'2-digit'})}.`;
  $('staleWorkoutFinish').hidden=!active.exercises.some(exercise=>exercise.sets.some(set=>set.completed));
  $('staleWorkoutFinish').disabled=pending||!writable;
  $('staleWorkoutDiscard').disabled=!writable;
  $('staleWorkoutGuard').hidden=writable;
  const discard=$('staleWorkoutDiscard');
  const label=staleDiscardOwner===owner&&now<cancelArmedUntil?'Tap again to discard':'Discard workout';
  // Replacing the pressed text node between mousedown and mouseup can
  // suppress WebKit's click. Keep the target intact across clock ticks.
  if(discard.textContent!==label)discard.textContent=label;
}
let preparedUserExport=null;
const exercisePicker=BigGainsExercisePicker.create({catalog:exerciseCatalog,getState:()=>state,getProfileId:()=>PROFILE.id});
window.bigGainsExercisePicker=exercisePicker;
const goalsApi=BigGainsGoals.create({
  account:ACCOUNT,
  profile:PROFILE,
  catalog:exerciseCatalog,
  analytics:analyticsApi,
  analyticsOptions,
  getState:()=>state,
  persist:saveState,
  units:unitsApi,
  createId:uid,
  escapeHtml,
  picker:exercisePicker,
  scheduledExposuresPerWeek,
  previewGuidance: context => goalsTrainGuidance.previewGoal({ ...context, routine: goalRoutineStructure(context.goal.exerciseId) })
});
window.bigGainsGoals=goalsApi;
const goalsTrainGuidance=BigGainsGoalsTrainGuidance.create({
  account:ACCOUNT,
  profile:PROFILE,
  catalog:exerciseCatalog,
  analytics:analyticsApi,
  analyticsOptions,
  getState:()=>state,
  units:unitsApi,
  createId:uid
});
window.bigGainsGoalsTrainGuidance=goalsTrainGuidance;
const localDateKey=value=>{const date=value instanceof Date?value:new Date(value);return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;};
const calendarSavedKey=bigGainsAccounts.registry.sessionKey(ACCOUNT,'calendar-date');
let calendarSelectedKey=(()=>{try{return sessionStorage.getItem(calendarSavedKey);}catch{return null;}})()||localDateKey(new Date());
let calendarMonth=(()=>{const [year,month]=calendarSelectedKey.split('-').map(Number);return new Date(year,month-1,1);})();
let historyEditReturnView=null,historyDetailTrigger=null;
const retrospectiveApi=window.bigGainsRetrospective.create({
  profile:PROFILE,routineEngine,exercises:CATALOG_EXERCISES,createId:uid,slug:exerciseCatalog.idForName,escapeHtml,
  picker:exercisePicker,catalog:exerciseCatalog,
  units:unitsApi,
  localDateKey,lastPerformance,estimate1RM,workoutLabel:completionWorkoutLabel,loadModeFor:exerciseCatalog.loadModeFor,measurementFor:exerciseCatalog.measurementFor,inputFieldsFor:exerciseCatalog.inputFieldsFor,
  canCompleteSet:isCompletableSet,metricsForSet:(exercise,set)=>analyticsApi.metricsForSet(set,{...analyticsOptions(),exercise}),
  getState:()=>state,getSelectedDateKey:()=>calendarSelectedKey,saveState:()=>saveState(),derivePersonalRecords,
  afterSave:(dateKey,workoutId)=>{calendarSelectedKey=dateKey;calendarMonth=new Date(`${dateKey}T12:00:00`);try{sessionStorage.setItem(calendarSavedKey,dateKey);}catch{}renderAll();document.dispatchEvent(new CustomEvent('big-gains-workout-saved',{detail:{workoutId,entryMethod:'retrospective'}}));window.bigGainsViewShell?.showView('progress',{workout:false,historyView:'calendar'});},
  afterUpdate:(dateKey,workoutId)=>{calendarSelectedKey=dateKey;calendarMonth=new Date(`${dateKey}T12:00:00`);try{sessionStorage.setItem(calendarSavedKey,dateKey);}catch{}renderAll();const returnView=historyEditReturnView;historyEditReturnView=null;if(returnView)window.bigGainsViewShell?.showView('progress',{workout:false,historyView:returnView});openHistory(workoutId,returnView);document.dispatchEvent(new CustomEvent('big-gains-workout-updated',{detail:{workoutId}}));}
});
function setWorkoutPetState(next){if(next)document.body.dataset.workoutPetState=next;else delete document.body.dataset.workoutPetState;if(typeof window.trainingPet?.render==='function')window.trainingPet.render(true);}
function saveState(){
  return commitState(state,active);
}
function commitState(value,workout,options={}){
  if((bigGainsAccounts.runtime.kind==='managed-member'&&!statePersistenceApi.hasStoredState())
    ||window.BigGainsManagedProfileRecovery?.suppressingLocalSave(value,workout)){
    throw Object.assign(new Error('Saved training is protected while recovery is pending.'),{code:'local-save-protected'});
  }
  statePersistenceApi.save(value,workout,options);
  // The profile write is the local commit. Optional backup setup and capture
  // must never turn an already committed workout into a rollback.
  try{
    const snapshot=JSON.parse(JSON.stringify(value));
    const finishCloudMutation=window.BigGainsCloudSync?.beginLocalMutation?.();
    queueMicrotask(async()=>{
      try{await Promise.all([
        window.BigGainsCloudSync?.captureLocalSnapshot?.(PROFILE.id,{tracked:true}),
        window.BigGainsProgramPortability?.captureLocalSnapshot?.(PROFILE.id,{stateSnapshot:snapshot})
      ]);}catch(error){console.warn('Workout saved locally; backup capture could not finish.',error);}
      finally{try{finishCloudMutation?.();}catch(error){console.warn('Backup tracking could not finish.',error);}}
    });
  }catch(error){console.warn('Workout saved locally; backup setup could not finish.',error);}
  return Object.freeze({committed:true});
}
const timerController=BigGainsTimerController.create({
  getState:()=>state,
  getActiveWorkout:()=>active,
  canUseTimer:()=>window.BigGainsBootGate.canRender()&&bigGainsStatePersistence.writerStatus()==='owned',
  persist:()=>saveState(),
  resolveRestDuration:options=>notesApi.resolveRestDuration(options),
  setPetState:setWorkoutPetState,
  getElement:$,
  formatTime:fmtTime,
  defaultRest:DEFAULT_REST
});
window.workoutTimerController=timerController;
window.workoutTimerFeedback=timerController.feedback;
function autosave(){saveState();renderHero();}
function todaysWorkout(){return WEEK_PLAN[new Date().getDay()];}
function routineFor(day){return routineEngine.getRoutine(day);}
function routinePrescription(day,exerciseId){return routineEngine.getPrescription(day,exerciseId);}
function goalRoutineStructure(exerciseId){
  const canonical=exerciseCatalog.canonicalIdFor(exerciseId);
  const candidates=Object.keys(DEFAULT_ROUTINES).flatMap(day=>routineFor(day)
    .filter(id=>exerciseCatalog.canonicalIdFor(id)===canonical)
    .map(id=>routinePrescription(day,id)));
  // Without one unambiguous saved structure, only Train can resolve its context.
  if(!candidates.length||candidates.some(value=>!value))return null;
  const first=candidates[0];
  if(candidates.some(value=>value.workingSets!==first.workingSets||value.targetReps!==first.targetReps))return null;
  return {exerciseId:canonical,workingSetCount:first.workingSets,targetReps:first.targetReps,source:'saved_routine'};
}
function scheduledExposuresPerWeek(exerciseId){const canonical=exerciseCatalog.canonicalIdFor(exerciseId);if(!canonical)return null;const count=Object.values(WEEK_PLAN).filter(day=>day&&day!=='Rest').filter(day=>routineFor(day).some(id=>exerciseCatalog.canonicalIdFor(id)===canonical)).length;return count||null;}
function selectRoutineVariant(day,exerciseId){const selection=routineEngine.resolveVariantSelection(day,exerciseId);if(!selection)return false;routineVariantSelections[day]=selection;return true;}
function fmtDate(iso){return new Intl.DateTimeFormat('en-US',{month:'short',day:'numeric',year:'numeric'}).format(new Date(iso));}
function fmtDateLong(iso){return new Intl.DateTimeFormat('en-US',{weekday:'long',month:'long',day:'numeric',year:'numeric'}).format(new Date(iso));}
function fmtTime(seconds){seconds=Math.max(0,Math.floor(seconds));return `${String(Math.floor(seconds/60)).padStart(2,'0')}:${String(seconds%60).padStart(2,'0')}`;}
function escapeHtml(v){return String(v).replace(/[&<>'"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]));}
function startOfWeek(){const d=new Date();d.setHours(0,0,0,0);d.setDate(d.getDate()-d.getDay());return d;}
function analyticsOptions(){return {bodyweight:analyticsApi.profileBodyweight(state.weights),weights:state.weights,loadModeFor:exerciseCatalog.loadModeFor,measurementFor:exerciseCatalog.measurementFor};}
function derivePersonalRecords(workouts=state.workouts){return analyticsApi.derivePersonalRecords(workouts,analyticsOptions());}
function currentPerformanceRecordCount(){return Object.values(derivePersonalRecords().currentRecordStates||{}).reduce((total,families)=>total+Object.keys(families).length,0);}
function volumeForWorkout(w){return analyticsApi.workoutSummary(w,analyticsOptions()).workingSetVolume;}
function volumeForExercise(e){return analyticsApi.setSummary(e,analyticsOptions()).workingSetVolume;}
function formatAnalyticsVolume(value,kind=null){return value===null?'—':unitsApi.formatWorkload(value,state,{kind});}
function estimate1RM(w,r){return analyticsApi.estimate1RM(w,r);}
function isCompletableSet(exercise,set){return BigGainsWorkoutSessionController.isCompletableSet(exercise,set,exerciseCatalog.measurementFor(exercise));}
function effectiveExerciseUnit(exercise){return unitsApi.effectiveUnitFor(exercise,state);}
function formatLoggedField(field,value,measurement,unit=null){
  if(field.name!=='weight')return `${value}${field.unit?` ${field.unit}`:''}${field.name==='reps'?' reps':''}`;
  const {resistanceSemantics,loadBasis}=measurement?.loadSemantics||{};
  if(resistanceSemantics==='bodyweight_plus_external')return value>0?`Bodyweight + ${unitsApi.formatLoad(value,state,{unit})}`:'Bodyweight';
  if(resistanceSemantics==='assistance')return `${unitsApi.formatLoad(value,state,{unit})} assistance`;
  const suffix=loadBasis==='per_hand'?' per hand':loadBasis==='per_side'?' per side':'';
  return unitsApi.formatLoad(value,state,{unit,suffix});
}
function formatLoggedSet(exercise,set){return formatHistoricalSet(exercise,set);}
function performanceSetCaption(set,partial=false){
  // Timed and distance work has no strength ranking. Assistance needs a known system load.
  if(!Number.isFinite(set?.reps)||(set.resistanceSemantics==='assistance'&&!Number.isFinite(set.effectiveLoad)))return 'Recorded set';
  return partial?'Best measured set':'Best set';
}
function fmtWorkoutContext(iso){return new Intl.DateTimeFormat('en-US',{weekday:'long',month:'long',day:'numeric',year:'numeric',hour:'numeric',minute:'2-digit'}).format(new Date(iso));}
function displayWorkout(day){return day==='Legs'?'Legs + Core':(DEFAULT_ROUTINES[day]?.label||day);}
function completionWorkoutLabel(day){return PROFILE.routines?.[day]?.label||({Legs:'Legs + Core',FullBody:'Full Body',Cardio:'Conditioning',PilatesPull:'Pilates + Pull',LegsLowImpact:'Legs + Low-Impact Class',PilatesCardioAccessory:'Pilates + Cardio + Accessories',Optional:'Optional Movement'})[day]||day;}
function renderGreeting(){const h=new Date().getHours(),selector=$('profileSelect'),switcher=selector?.closest('.profile-switcher');$('greeting').textContent=bigGainsAccounts.runtime.kind==='guest'?'Welcome to Big Gains.':`Good ${h<12?'morning':h<18?'afternoon':'evening'}, ${ACCOUNT.displayName}.`;if(selector){selector.innerHTML=bigGainsAccounts.registry.accounts.map(account=>`<option value="${escapeHtml(account.profileId)}">${escapeHtml(account.displayName)}</option>`).join('');selector.value=PROFILE.id;}if(switcher)switcher.hidden=!bigGainsAccounts.runtime.switcherVisible;const today=todaysWorkout();$('nextWorkout').textContent=displayWorkout(today);document.body.classList.toggle('alexa-mode',PROFILE.capabilities.wellnessPresentation);document.querySelectorAll('[data-profile-only]').forEach(el=>el.hidden=el.dataset.profileOnly!==PROFILE.id);}
function renderHero(){renderStaleRecovery();const button=$('startWorkout'),note=$('heroNote'),today=todaysWorkout(),wellness=PROFILE.capabilities.wellnessPresentation;if(active){button.disabled=false;button.textContent=`Resume ${displayWorkout(active.type)}`;note.textContent=`Workout in progress · ${active.exercises.length} exercises saved`;return;}if(today==='Rest'){button.disabled=true;button.textContent='Recovery day';note.textContent=wellness?'Rest is part of your plan. Your garden is still safe.':'Recovery supports the work.';return;}button.disabled=false;button.textContent=wellness?'Begin today’s movement':'Start planned workout';note.textContent=wellness?'A gentle plan is ready whenever you are.':'Your plan is ready. Tap once and train.';}
function renderStats(){$('weeklyWorkouts').textContent=state.workouts.filter(w=>new Date(w.completedAt)>=startOfWeek()).length;$('trainingVolume').innerHTML=progressApi.workloadFamiliesMarkup(state.workouts);$('prCount').textContent=currentPerformanceRecordCount();const latest=analyticsApi.profileBodyweight(state.weights);$('latestWeight').textContent=latest===null?'—':unitsApi.formatBodyweight(latest,state);}

function renderSettings(){
  const unit=unitsApi.unitFor(state);
  $('weightEntryUnit').textContent='('+unit+')';
  const unitChoice=document.querySelector(`#weightUnitChoice input[value="${unit}"]`);
  if(unitChoice)unitChoice.checked=true;
  if($('settingsProfileName'))$('settingsProfileName').textContent=ACCOUNT.displayName;
  if($('settingsTimerSound'))$('settingsTimerSound').checked=state.timerPreferences?.sound!==false;
  if($('settingsTimerVibration'))$('settingsTimerVibration').checked=state.timerPreferences?.vibration!==false;
  if($('diagnosticAppVersion'))$('diagnosticAppVersion').textContent=window.BIG_GAINS_ASSET_MANIFEST?.release||'unknown';
  if($('diagnosticProfileId'))$('diagnosticProfileId').textContent=PROFILE.id;
  if($('diagnosticWeightUnit'))$('diagnosticWeightUnit').textContent=unit==='kg'?'Kilograms (kg)':'Pounds (lb)';
  if($('bodyweight')){$('bodyweight').placeholder=unit==='kg'?'100.0':'220.0';$('bodyweight').setAttribute('aria-label',`Bodyweight in ${unit}`);}
}
function libraryEligibleExercises(){const knownRoutine=new Set(routineFor(selectedDay));return CATALOG_EXERCISES.filter(e=>PROFILE.capabilities.allExercises||e.day===selectedDay||selectedDay==='Other'||knownRoutine.has(e.id));}
function renderSelectors(){const tabs=$('dayTabs');tabs.innerHTML=LIBRARY_ROUTINE_TYPES.map(type=>`<button data-day="${escapeHtml(type)}" type="button" class="${type===selectedDay?'active':''}">${escapeHtml(DEFAULT_ROUTINES[type]?.label||type)}</button>`).join('');const custom=state.customRoutines&&state.customRoutines[selectedDay],variant=!custom&&routineEngine.getVariant(selectedDay),select=$('routineSelect');if(variant){select.dataset.variantFor=selectedDay;select.innerHTML=variant.choices.map(choice=>`<option value="${choice.id}" ${choice.id===variant.selectedId?'selected':''}>${escapeHtml(DEFAULT_ROUTINES[selectedDay].label)} · ${escapeHtml(choice.name)}</option>`).join('');}else{delete select.dataset.variantFor;select.innerHTML=`<option value="${selectedDay}">${escapeHtml(routineEngine.getLabel(selectedDay))}</option>`;}const list=BigGainsExercisePicker.sortExercises(libraryEligibleExercises());$('quickExerciseSelect').innerHTML=list.map(e=>`<option value="${e.id}">${escapeHtml(e.name)} — ${escapeHtml(e.equipment)}</option>`).join('');}
function renderEquipment(){const equipment=$('equipmentFilter'),muscle=$('muscleFilter');if(equipment.options.length===1)[...new Set(CATALOG_EXERCISES.map(e=>e.equipment))].sort().forEach(value=>equipment.add(new Option(value,value)));if(muscle.options.length===1)[...new Set(CATALOG_EXERCISES.map(e=>e.muscle))].sort().forEach(value=>muscle.add(new Option(value,value)));}
function renderLibrary(){renderSelectors();const term=$('exerciseSearch').value,searching=Boolean(exerciseCatalog.normalizeTerm(term)),scoped=!PROFILE.capabilities.allExercises&&selectedDay!=='Other'&&!searching;$('libraryScopeLabel').textContent=scoped?`${displayWorkout(selectedDay)} exercises A–Z`:searching?'All matching exercises':'All exercises A–Z';$('libraryScopeChange').hidden=!scoped;const list=BigGainsExercisePicker.filterExercises({catalog:exerciseCatalog,exercises:searching?CATALOG_EXERCISES:libraryEligibleExercises(),term,muscle:$('muscleFilter').value,equipment:$('equipmentFilter').value});$('exerciseLibrary').innerHTML=list.length?list.map(exercise=>BigGainsExercisePicker.resultMarkup(exercise,{mode:'library',added:Boolean(active?.exercises.some(item=>item.id===exercise.id))})).join(''):'<div class="no-results">No matching exercises.</div>';$('clearLibraryFilters').hidden=!term&&$('muscleFilter').value==='all'&&$('equipmentFilter').value==='all';progressApi.afterLibraryRender();}
function suggestionIdsForDay(day){return BigGainsExercisePicker.sortExercises(CATALOG_EXERCISES.filter(exercise=>exercise.day===day)).slice(0,10).map(exercise=>exercise.canonicalId);}
function openLibraryExercisePicker({trigger=null}={}){
  const eligible=new Set(CATALOG_EXERCISES.map(exercise=>exercise.canonicalId));
  const owner=active?{namespace:ACCOUNT.storageNamespace,workout:active,workoutId:active.id}:null;
  const sameOwner=()=>owner&&owner.namespace===ACCOUNT.storageNamespace&&owner.workout===active&&owner.workoutId===active?.id;
  return exercisePicker.open({
    title:active?'Add exercise to workout':'Choose an exercise',
    prompt:active?'Choose an exercise for this workout.':'Choose the exact movement to start your workout.',
    excludedExerciseIds:active?.exercises.map(exercise=>exercise.id)||[],
    eligibilityPredicate:exercise=>eligible.has(exercise.canonicalId),
    suggestionIds:suggestionIdsForDay(selectedDay),suggestionLabel:`Suggested for ${displayWorkout(selectedDay)}`,
    returnFocus:trigger || (()=>$(owner?'browseWorkoutLibrary':'addSelectedExercise')),
    onCancel:()=>{if(sameOwner())window.bigGainsTrainPosition?.requestRestore();},
    onSelect:canonicalId=>{
      if(owner?!sameOwner():Boolean(active))return;
      const definition=exerciseCatalog.getById(canonicalId);
      if(!definition)return;
      if(!workoutSessionController.addExercise(definition.id,{scroll:!owner}))return;
      window.bigGainsViewShell?.showView('train',{scroll:!owner});
      if(owner)window.bigGainsTrainPosition?.requestRestore();
    }
  });
}
function closestSwapIds(currentExerciseId,excludedExerciseIds=[]){return BigGainsExercisePicker.closestAlternatives({catalog:exerciseCatalog,currentExerciseId,excludedExerciseIds}).map(exercise=>exercise.canonicalId);}
function openActiveExerciseSwap(index){
  const exercise=active?.exercises?.[index];if(!exercise)return false;
  const owner={namespace:ACCOUNT.storageNamespace,workout:active,exercise,workoutId:active.id,exerciseId:exercise.id,index,sets:JSON.stringify(exercise.sets)};
  const sameOwner=()=>owner.namespace===ACCOUNT.storageNamespace&&owner.workout===active&&owner.workoutId===active?.id&&active.exercises[index]===owner.exercise
    &&active?.exercises?.[owner.index]?.id===owner.exerciseId&&JSON.stringify(active.exercises[owner.index].sets)===owner.sets;
  const excluded=active.exercises.filter((_,itemIndex)=>itemIndex!==index).map(item=>item.id);
  return exercisePicker.open({
    title:`Swap ${exercise.name}`,prompt:'Choose a replacement. New sets start empty. This changes only this workout.',
    currentExerciseId:exercise.id,excludedExerciseIds:[exercise.id,...excluded],
    suggestionIds:closestSwapIds(exercise.id,excluded),suggestionLabel:'Closest alternatives',
    recentExerciseIds:false,browseAllInitially:false,
    returnFocus:()=>{
      const button=document.querySelector(`[data-swap-exercise="${owner.index}"]`);
      return button?.getClientRects().length?button:button?.closest('.active-exercise')?.querySelector('.exercise-toggle');
    },
    onCancel:()=>{if(sameOwner())window.bigGainsTrainPosition?.requestRestore();},
    onSelect:canonicalId=>{
      if(!sameOwner())return;
      const definition=exerciseCatalog.getById(canonicalId);if(!definition)return;
      const result=workoutSessionController.swapExercise(owner.index,definition.id,{confirmed:true});
      if(result.swapped){window.bigGainsTrainPosition?.capture(definition.id);window.bigGainsTrainPosition?.requestRestore();}
    }
  });
}
function lastPerformance(exerciseId){return analyticsApi.previousPerformance(state.workouts,exerciseId,analyticsOptions());}
function renderActiveSession(scroll=true){if(!active)return;selectedDay=active.type;$('activePanel').classList.remove('hidden');$('cancelWorkout').classList.remove('hidden');$('cancelWorkout').textContent='Cancel';$('activeWorkoutTitle').textContent=displayWorkout(active.type);if($('activeWorkoutMeta'))$('activeWorkoutMeta').textContent=`${active.exercises.length} movement${active.exercises.length===1?'':'s'} · In progress`;if($('firstWorkoutGuidance'))$('firstWorkoutGuidance').hidden=!(state.onboarding&&state.workouts.length===0);clearInterval(workoutTicker);workoutTicker=setInterval(renderWorkoutClock,1000);renderWorkoutClock();renderActive();renderLibrary();timerController.renderPreferences();timerController.reconcile();if(scroll)window.bigGainsTrainPosition?.requestRestore({fallback:true});}
const recordedReceiptNumber=analyticsApi.recordedNumber;
const recordedReceiptField=analyticsApi.recordedField;
function formatHistoricalSet(exercise,set,unit=null){
  const measurement=exerciseCatalog.measurementFor(exercise);
  const fields=exerciseCatalog.inputFieldsFor(exercise);
  const reps=fields.find(field=>field.name==='reps');
  const measurements=fields.filter(field=>field!==reps).map(field=>{
    const value=recordedReceiptField(set,field,measurement);
    return {field,value};
  });
  const values=measurements.map(({field,value})=>value===null
    ?`${({weight:'Load',distance:'Distance',duration:'Duration'})[field.name]} not recorded`
    :formatLoggedField(field,value,measurement,unit));
  const additionalValues=['distance','duration'].filter(name=>!fields.some(field=>field.name===name)).flatMap(name=>{
    const value=recordedReceiptField(set,{name});
    if(value===null)return [];
    if(name==='duration'&&set.duration==null)return [`Duration ${value} sec`];
    return [`${name==='distance'?'Distance':'Duration'} ${value} (unit unavailable)`];
  });
  if(!measurement){
    // Keep the entered facts for unresolvable names without assigning a catalog model.
    const load=recordedReceiptNumber(set.weight),repetitions=recordedReceiptField(set,reps);
    const entered=[
      ...(load===null?[]:[unitsApi.formatLoad(load,state,{unit})]),
      ...(repetitions===null?[]:[`${repetitions} reps`]),
      ...additionalValues
    ];
    return entered.join(' · ')||'Set measurements not recorded.';
  }
  if(reps){
    const value=recordedReceiptField(set,reps);
    if(!values.length)values.push('Bodyweight');
    if(value!==null&&measurements.every(item=>item.value!==null))values[values.length-1]+=` × ${value}`;
    else values.push(value===null?'Reps not recorded':`${value} reps`);
  }
  return [...values,...additionalValues].join(' · ');
}
function receiptMetrics(workout){
  const options=analyticsOptions();
  const limited=workout.exercises.some(exercise=>exercise.sets.some(set=>
    set.completed&&!set.warmup&&(!exerciseCatalog.measurementFor(exercise)||
      !analyticsApi.hasRecordedMeasurements(exercise,set,options))));
  // Analyze the real rows, keeping missing measurements visible and indexes stable.
  return {limited,events:derivePersonalRecords().workoutRecordEvents?.[workout.id]||[]};
}
function renderReceiptContents(workout,{historical=false}={}){
  const detail=$('completionDetail');
  // Establish a usable saved-state presentation before any enhanced formatting.
  $('completionHeadingLabel').textContent=historical?'Completed workout':'Your workout receipt';
  $('workoutCompletionTitle').textContent=historical?'WORKOUT RECEIPT':'WORKOUT COMPLETE';
  $('completionWorkoutType').textContent=workout.type||'Workout';
  $('completionDate').textContent='';
  $('completionDate').removeAttribute('datetime');
  $('completionReceiptCopy').textContent='Saved on this device';
  $('completionReceiptCopy').hidden=historical;
  $('completionHistoryBack').hidden=!historical;
  $('completionReview').hidden=historical;
  $('completionDone').textContent=historical?'Back to workout details':'Done';
  $('completionPrCopy').hidden=true;
  $('completionWorkloadNote').hidden=true;
  detail.hidden=true;
  $('completionExercisesList').replaceChildren();
  $('completionWorkoutNote').replaceChildren();
  try{
    const {limited,events}=receiptMetrics(workout);
    const exercisesInWorkout=workout.exercises||[];
    const completedSets=exercisesInWorkout.flatMap(exercise=>(exercise.sets||[]).filter(set=>set.completed===true));
    const warmups=completedSets.filter(set=>set.warmup===true).length;
    const seconds=analyticsApi.durationSeconds(workout);
    const hours=Math.floor(seconds/3600);
    $('completionWorkoutType').textContent=completionWorkoutLabel(workout.type);
    $('completionDate').textContent=fmtWorkoutContext(workout.completedAt);
    $('completionDate').dateTime=workout.completedAt;
    $('completionDuration').textContent=seconds===null?'Not recorded':hours?`${hours}:${String(Math.floor(seconds%3600/60)).padStart(2,'0')}:${String(seconds%60).padStart(2,'0')}`:fmtTime(seconds);
    $('completionDuration').classList.toggle('is-unavailable',seconds===null);
    $('completionExercises').textContent=String(exercisesInWorkout.length);
    $('completionWorkingSets').textContent=String(completedSets.length-warmups);
    $('completionWarmups').textContent=String(warmups);
    // This existing renderer keeps external, indicated and modeled workloads separate.
    $('completionVolume').innerHTML=progressApi.workloadFamiliesMarkup([workout]);
    $('completionWorkloadNote').hidden=!limited;
    $('completionPrCount').textContent=String(events.length);
    $('completionPrCopy').textContent=events.length?`${events.length} new record${events.length===1?'':'s'}.`:'';
    $('completionPrCopy').hidden=historical||!events.length;
    const node=(tag,className,text)=>{const element=document.createElement(tag);element.className=className;if(text!==undefined)element.textContent=String(text);return element;};
    const appendNote=(container,label,text)=>{if(!text)return;const note=node('div','completion-note');note.append(node('span','label',label),node('p','',text));container.append(note);};
    appendNote($('completionWorkoutNote'),'Workout note',workout.note);
    const exercises=document.createDocumentFragment();
    exercisesInWorkout.forEach((exercise,exerciseIndex)=>{
      const card=node('article','completion-exercise');
      card.dataset.exerciseId=exercise.definitionId||exercise.id;
      const heading=node('header','completion-exercise-head');
      heading.append(node('span','completion-order',String(exerciseIndex+1).padStart(2,'0')),node('h3','',exercise.name));
      card.append(heading);
      const metadata=[exercise.muscle,exercise.equipment].filter(Boolean);
      if(metadata.length)card.append(node('p','completion-exercise-meta',metadata.join(' · ')));
      const sets=node('ol','completion-sets');
      let workingIndex=0,warmupIndex=0;
      (exercise.sets||[]).forEach((set,setIndex)=>{
        if(!set.completed)return;
        const label=set.warmup===true?`Warm-up ${++warmupIndex}`:`Working ${++workingIndex}`;
        const value=historical?formatHistoricalSet(exercise,set):formatLoggedSet(exercise,set);
        const row=node('li',`completion-set${set.warmup===true?' is-warmup':''}`);
        row.append(node('span','completion-set-label',label),node('strong','completion-set-value',value));
        const badges=node('span','completion-set-badges');
        events.filter(event=>event.source?.exerciseIndex===exerciseIndex&&event.source?.setIndex===setIndex).forEach(event=>badges.append(node('span','completion-record',event.shortLabel)));
        if(badges.childElementCount)row.append(badges);
        sets.append(row);
      });
      card.append(sets.childElementCount?sets:node('p','completion-exercise-meta','No completed sets recorded.'));
      appendNote(card,'Exercise note',exercise.note);
      exercises.append(card);
    });
    $('completionExercisesList').replaceChildren(exercisesInWorkout.length?exercises:node('p','completion-exercise-meta','No exercises were recorded for this workout.'));
    detail.hidden=false;
  }catch(error){
    $('completionPrCopy').hidden=true;
    $('completionReceiptCopy').hidden=false;
    $('completionReceiptCopy').textContent=historical?'Receipt details are unavailable.':'Saved on this device. Full details are available in History.';
    console.warn('Workout receipt details could not render.',error);
  }
}
function renderCompletion(workout){
  if(!workout)return false;
  const background=completionReceipt?.background||[document.querySelector('main'),$('top'),document.querySelector('.bottom-nav')].filter(Boolean).map(element=>({element,inert:element.inert}));
  completionReceipt={workoutId:workout.id,workout,background};
  const receipt=$('workoutCompletion');
  renderReceiptContents(workout);
  // Let the normal workout-mode shell finish its own teardown first.
  window.bigGainsViewShell?.showView('today',{instant:true,scroll:false,workout:false});
  document.body.classList.add('workout-completion-open');
  receipt.classList.remove('hidden');
  receipt.scrollTop=0;
  background.forEach(({element})=>{element.inert=true;});
  $('workoutCompletionTitle').focus({preventScroll:true});
  return true;
}
function dismissCompletion(){
  if(!completionReceipt)return false;
  completionReceipt.background.forEach(({element,inert})=>{element.inert=inert;});
  completionReceipt=null;
  document.body.classList.remove('workout-completion-open');
  $('workoutCompletion').classList.add('hidden');
  window.bigGainsViewShell?.showView('today',{workout:false});
  const returnFocus=$('quickStartSession')||document.querySelector('.bottom-nav [data-view="today"]');
  returnFocus?.focus({preventScroll:true});
  $('top').scrollIntoView({behavior:'instant'});
  return true;
}
function reviewCompletedWorkout(){if(!completionReceipt)return false;window.bigGainsViewShell?.showView('progress',{workout:false,historyView:'list'});openHistory(completionReceipt.workoutId,'list');return true;}
function openHistoryReceipt(){
  const history=$('historyDialog'),dialog=$('historyReceiptDialog');
  if(!history.open||dialog.open)return false;
  const workout=state.workouts.find(item=>item.id===history.dataset.workoutId);
  if(!workout)return false;
  const receipt=$('workoutCompletion');
  if(completionReceipt)completionReceipt.scrollTop=receipt.scrollTop;
  renderReceiptContents(workout,{historical:true});
  dialog.append(receipt);
  receipt.classList.remove('hidden');
  dialog.showModal();
  document.body.classList.add('history-receipt-open');
  receipt.scrollTop=0;
  $('workoutCompletionTitle').focus({preventScroll:true});
  return true;
}
function closeHistoryReceipt(){
  const dialog=$('historyReceiptDialog');
  if(!dialog.open)return false;
  dialog.close();
  document.body.classList.remove('history-receipt-open');
  const receipt=$('workoutCompletion');
  receipt.classList.toggle('hidden',!completionReceipt);
  dialog.before(receipt);
  if(completionReceipt){
    renderReceiptContents(completionReceipt.workout);
    receipt.scrollTop=completionReceipt.scrollTop;
  }
  $('viewHistoryReceipt').focus({preventScroll:true});
  return true;
}

function updateOnboarding(status,lastStage){
  if(!state.onboarding)return false;
  const now=new Date().toISOString();
  state.onboarding={contractVersion:1,status,lastStage,completedAt:status==='completed'?now:null,skippedAt:status==='skipped'?now:null};
  saveState();
  renderFirstRunOnboarding();
  return true;
}
function renderFirstRunOnboarding(){const panel=$('firstRunOnboarding');if(!panel)return;const visible=state.onboarding?.status==='in_progress',wasHidden=panel.hidden;panel.hidden=!visible;document.body.classList.toggle('first-run-open',visible);if(visible&&wasHidden)requestAnimationFrame(()=>$('firstRunTitle')?.focus({preventScroll:true}));}
function startBlankWorkout(){window.bigGainsViewShell?.showView('train',{workout:false});if(!active)workoutSessionController.start(selectedDay,{loadRoutine:false,scroll:true});else workoutSessionController.resume(true);const owner=active,ownerId=active?.id;window.setTimeout(()=>{if(owner&&active===owner&&active.id===ownerId)openLibraryExercisePicker();},80);}
// Uncommitted text belongs to the editor only. Never copy it into a profile,
// an export, a receipt, or a later incidental save.
const editDrafts = new Set();
function hasPendingEdits(workout) {
  return !!workout && [...editDrafts].some(draft => draft.owner === workout);
}

function editTarget(input) {
  const { ei, si, field, sessionNote, savedCue } = input.dataset;
  const index = Number(ei ?? sessionNote ?? savedCue);
  const exercise = active?.exercises?.[index];
  if (!exercise) return null;
  const set = field ? exercise.sets[Number(si)] : null;
  if (field && !set) return null;
  const name = field || (sessionNote !== undefined ? 'note' : 'cue');
  const value = set ? (name === 'duration' ? set.duration ?? set.durationSeconds : set[name]) : name === 'note' ? exercise.note : state.exercisePreferences[exercise.id]?.cue;
  const unit = name === 'weight' ? effectiveExerciseUnit(exercise) : null;
  const accepted = unit ? unitsApi.inputValue(value, state, { unit }) : value;
  return { owner: active, exercise, set, index, setIndex: Number(si), name, value, unit, accepted: String(accepted ?? '') };
}

function matchesEdit(draft, target) {
  return target && draft.owner === target.owner && draft.exercise === target.exercise
    && draft.set === target.set && draft.name === target.name;
}

function saveWorkoutInput(target, text) {
  const { index, setIndex, name, unit } = target;
  const updateExercise = workoutSessionController.updateExercise;
  if (name === 'note') return notesApi.saveSessionNote({ index, value: text, updateExercise });
  if (name === 'cue') return notesApi.saveCue({ index, value: text, updateExercise });
  const value = unit && text !== '' ? unitsApi.toCanonicalPounds(text, unit) : text;
  return value !== null && workoutSessionController.updateSet(index, setIndex, name, value);
}

function editDraftLabel(draft) {
  const status = draft.invalid ? 'Incomplete number' : 'Unsaved ' + draft.name;
  return status + ' · Saved ' + (draft.accepted || 'blank') + (draft.unit ? ' ' + draft.unit : '');
}

function showEditDraft(input, draft) {
  input.setAttribute('aria-invalid', 'true');
  const row = input.closest('.set-line') || input.closest('label');
  const panel = document.createElement('div');
  panel.dataset.editDraft = draft.name;
  panel.setAttribute('role', 'group');
  panel.setAttribute('aria-label', 'Unsaved ' + (input.getAttribute('aria-label') || draft.name));
  const label = document.createElement('span');
  label.textContent = editDraftLabel(draft);
  draft.label = label;
  const retry = document.createElement('button'), restore = document.createElement('button');
  retry.type = restore.type = 'button';
  retry.className = 'primary compact';
  restore.className = 'ghost compact';
  retry.dataset.retryEdit = '';
  restore.dataset.restoreEdit = '';
  retry.textContent = 'Retry save';
  restore.textContent = 'Restore';
  panel.append(label, retry, restore);
  if (row.tagName === 'LABEL') row.after(panel);
  else row.append(panel);
  panel.addEventListener('click', event => {
    event.stopPropagation();
    if (![retry, restore].includes(event.target) || !editDrafts.has(draft) || !input.isConnected) return;
    const target = editTarget(input);
    if (!matchesEdit(draft, target)) return;
    if (event.target === retry) {
      if (target.unit !== draft.unit || !Object.is(target.value, draft.value)) {
        $('setSaveFeedback').textContent = 'Saved value changed. Restore the current value before editing.';
        return;
      }
      if (input.validity.badInput || draft.invalid) {
        $('setSaveFeedback').textContent = 'Enter a complete number or restore the saved value.';
        input.focus({ preventScroll: true });
        return;
      }
      if (!saveWorkoutInput(target, draft.text)) return;
    } else {
      input.value = target.accepted;
      $('setSaveFeedback').textContent = '';
    }
    editDrafts.delete(draft);
    input.removeAttribute('aria-invalid');
    panel.remove();
    input.focus({ preventScroll: true });
    renderStaleRecovery();
  });
}

function editWorkoutInput(input) {
  const target = editTarget(input);
  if (!target) return;
  const draft = [...editDrafts].find(item => matchesEdit(item, target));
  if (draft) {
    draft.text = input.value;
    draft.invalid = input.validity.badInput;
    draft.label.textContent = editDraftLabel(draft);
    return;
  }
  // Native number controls expose unfinished numbers as an empty string.
  // Keep the unresolved flag across redraws so Retry cannot clear the saved value.
  const invalid = input.validity.badInput;
  if (!invalid && saveWorkoutInput(target, input.value)) return;
  const pending = { ...target, text: input.value, invalid };
  editDrafts.add(pending);
  showEditDraft(input, pending);
  renderStaleRecovery();
}

function restoreEditControls() {
  const box = $('activeExercises');
  disarmWorkoutConfirmations();
  box.inert = false;
  for (const draft of editDrafts) {
    if (draft.owner !== active) { editDrafts.delete(draft); continue; }
    const input = [...box.querySelectorAll('input[data-field],textarea[data-saved-cue],textarea[data-session-note]')]
      .find(control => matchesEdit(draft, editTarget(control)));
    if (!input) continue;
    input.value = draft.text;
    const details = input.closest('details');
    if (details) details.open = true;
    showEditDraft(input, draft);
  }
}

const workoutSessionController=BigGainsWorkoutSessionController.create({
  hasPendingEdits,
  applyGuidance:exercise=>goalsTrainGuidance.useForToday(exercise),
  getState:()=>state,
  getActiveWorkout:()=>active,
  canResolveSession:()=>staleRecoveryWritable(),
  setActiveWorkout:next=>{if(active&&!next)staleClearedWorkout=staleSessionCondition(active)?{id:active.id}:null;active=next;state.activeWorkout=next;},
  getSelectedDay:()=>selectedDay,
  setSelectedDay:next=>{selectedDay=next;},
  routineEngine,
  exerciseCatalog,
  resolveLoadMode:exerciseCatalog.loadModeFor,
  resolveMeasurement:exerciseCatalog.measurementFor,
  metricsForSet:(exercise,set)=>analyticsApi.metricsForSet(set,{...analyticsOptions(),exercise}),
  derivePerformanceRecords:workouts=>analyticsApi.derivePerformanceRecords(workouts,analyticsOptions()),
  previousPerformance:lastPerformance,
  estimate1RM,
  createId:uid,
  persist:saveState,
  prepareExercise:context=>goalsTrainGuidance.prepareExercise(context),
  deactivateTimer:()=>timerController.deactivate(),
  clearWorkoutTicker:()=>clearInterval(workoutTicker),
  setPetState:setWorkoutPetState,
  onRuntimeCleared:({hideActive})=>{editDrafts.clear();$('setSaveFeedback').textContent='';window.bigGainsTrainPosition?.clear();if(hideActive)$('activePanel').classList.add('hidden');$('cancelWorkout').classList.add('hidden');$('cancelWorkout').textContent='Cancel';cancelArmedUntil=0;setRemovalArmed=null;clearTimeout(setRemovalTimer);},
  onSetFeedback:(message,{checkControls=false}={})=>{
    $('setSaveFeedback').textContent=message;
    const startError=$('workoutStartError');
    startError.hidden=!!active||!message;
    if(!startError.hidden)startError.querySelector('span').textContent=message;
    if(checkControls){
      // A stale row index after a committed removal could target a different set.
      $('activeExercises').inert=true;
      for(const button of $('activeExercises').querySelectorAll('button'))button.disabled=true;
    }
    if(message)renderStaleRecovery();
  },
  onPersistenceFailed:()=>{$('heroNote').textContent='This action was not saved. Your workout is still here. Check device storage and try again.';},
  renderActiveSession,
  renderLoadedSession:scroll=>{renderActive();renderLibrary();if(scroll)window.bigGainsTrainPosition?.requestRestore({fallback:true});},
  renderActiveMutation:renderActive,
  renderLibraryMutation:renderLibrary,
  renderHero,
  enterWorkoutMode:()=>window.bigGainsWorkoutMode?.enter(),
  acknowledgeTimerReady:()=>timerController.acknowledgeReady(),
  startRestTimer:exerciseIndex=>timerController.start(exerciseIndex),
  scheduleAfterCompletion:callback=>requestAnimationFrame(callback),
  advanceProgramSequence:({activeWorkout,completedAt})=>activeWorkout?.programOrigin?BigGainsProgramOrigin.advanceCaptureForCompletion({capture:state.programCapture,programOrigin:activeWorkout.programOrigin,workoutId:activeWorkout.id,accountId:ACCOUNT.accountId,profileId:PROFILE.id,catalog:exerciseCatalog,completedAt}):null,
  onCompletionAdvanced:({nextIndex},isCurrent)=>{const owner=active,ownerId=active?.id,next=active?.exercises?.[nextIndex];if(next)window.bigGainsTrainPosition?.capture(next.id,next.sets.find(set=>!set.completed)?.id||null);if(nextIndex>=0&&!matchMedia('(prefers-reduced-motion: reduce)').matches)requestAnimationFrame(()=>{if(isCurrent()&&active===owner&&active?.id===ownerId&&active?.exercises?.[nextIndex]===next)document.querySelectorAll('#activeExercises .active-exercise')[nextIndex]?.scrollIntoView({behavior:'smooth',block:'nearest'});});},
  onCompleted:({workout,newPRs})=>{if(staleSessionCondition({...workout,completedAt:null}))observeSupport({workout,action:'finish'});try{updateOnboarding('completed','first_success');}catch(error){console.warn('Workout saved; onboarding could not finish.',error);}$('heroNote').textContent=`Workout saved${newPRs?` · ${newPRs} new record${newPRs===1?'':'s'}`:''}.`;renderAll();renderCompletion(workout);},
  onDiscarded:()=>{if(staleClearedWorkout)observeSupport({workout:staleClearedWorkout,action:'discard'});staleClearedWorkout=null;renderHero();renderLibrary();$('workoutPanel').scrollIntoView({behavior:'smooth'});}
});
window.workoutSessionController=workoutSessionController;
window.bigGainsTrainPosition=BigGainsTrainPosition.create({getContext:()=>window.BigGainsBootGate.canRender()?({namespace:ACCOUNT.storageNamespace,accountId:ACCOUNT.accountId,profileId:PROFILE.id,workout:active}):null});
function showActive(scroll=true){return workoutSessionController.resume(scroll,{enterMode:false});}
function startWorkout(day=selectedDay,load=true){return workoutSessionController.start(day,{loadRoutine:load,scroll:true});}
function addExercise(id,scroll=true){return workoutSessionController.addExercise(id,{scroll});}
function loadRoutine(day = selectedDay, scroll = true) {
  if (active && active.type === day && active.exercises.length === 0) {
    // A refused repair must not fall through into a second write.
    return workoutSessionController.repairEmpty(active, { scroll }) ? active : null;
  }
  return workoutSessionController.loadRoutine(day, { scroll });
}
function renderWorkoutClock(){renderStaleRecovery();if(active)$('workoutClock').textContent=fmtTime((Date.now()-new Date(active.startedAt))/1000);}
function stepper(field,ei,si,value,step,options){return workoutControlsApi.renderStepper(field,ei,si,value,step,options);}
function unitStepper(field,exerciseIndex,setIndex,value,step,options={}){if(field!=='weight')return stepper(field,exerciseIndex,setIndex,value,step,options);const unit=effectiveExerciseUnit(active?.exercises?.[exerciseIndex]);return stepper(field,exerciseIndex,setIndex,unitsApi.inputValue(value,state,{unit}),unitsApi.inputStep(step,state,{unit}),{...options,unit,adjustStep:step});}
function performanceDeltaForDisplay(current,previous){const result=analyticsApi.performanceDelta(current,previous,analyticsOptions());if(result?.improvement?.kind!=='weight')return result;return {...result,improvement:{...result.improvement,label:`+${unitsApi.formatLoad(result.improvement.value,state,{unit:effectiveExerciseUnit(current)})}`}};}
function renderActive(){const result=workoutControlsApi.renderActive({activeWorkout:active,box:$('activeExercises'),finishButton:$('finishWorkout'),summaryBox:$('workoutSummary'),lastPerformance,performanceSetCaption,formatSet:(exercise,set)=>formatHistoricalSet(exercise,set,effectiveExerciseUnit(exercise)),performanceDelta:performanceDeltaForDisplay,estimate1RM,escapeHtml,stepper:unitStepper,loadModeFor:exerciseCatalog.loadModeFor,inputFieldsFor:exerciseCatalog.inputFieldsFor,setSummaryFor:exercise=>analyticsApi.setSummary(exercise,analyticsOptions()),unitFor:effectiveExerciseUnit,supportsWarmup:exercise=>['load_reps','assistance_reps'].includes(exerciseCatalog.measurementFor(exercise)?.trackingModel),formatLoad:(value,exercise)=>unitsApi.formatLoad(value,state,{unit:effectiveExerciseUnit(exercise)}),formatWorkload:(value,kind,exercise)=>unitsApi.formatWorkload(value,state,{kind,unit:effectiveExerciseUnit(exercise)}),guidanceMarkupFor:exercise=>goalsTrainGuidance.render(exercise,escapeHtml,effectiveExerciseUnit(exercise))});notesApi.renderActiveNotes({activeWorkout:active,box:$('activeExercises'),state,defaultRest:DEFAULT_REST,escapeHtml});restoreEditControls();progressApi.afterActiveRender({activeWorkout:active});window.bigGainsTrainPosition?.afterRender();renderStaleRecovery();return result;}
function startRestTimer(exerciseIndex){return timerController.start(exerciseIndex);}
function acknowledgeTimerReady(){return timerController.acknowledgeReady();}
function discardWorkout(){return workoutSessionController.discard();}
function finishWorkout(){return workoutSessionController.complete();}
function historyProgramOriginLabel(workout){const origin=BigGainsProgramOrigin.normalize(workout?.programOrigin,{accountId:ACCOUNT.accountId,profileId:PROFILE.id});if(!origin)return '';const capture=BigGainsProgramModel.normalizeCapture(state.programCapture,{accountId:ACCOUNT.accountId,profileId:PROFILE.id,catalog:exerciseCatalog}),program=capture.programVersions.find(version=>version.programVersionId===origin.programVersionId),routine=capture.routineVersions.find(version=>version.routineVersionId===origin.routineVersionId);return `${program?.name||'Program session'}${program?.versionNumber?` v${program.versionNumber}`:''} · ${routine?.label||'Pinned Routine'} · Cycle ${origin.cycleNumber} · Slot ${origin.slotIndex+1}`;}
function historyDuration(seconds){return seconds===null?'Not recorded':fmtTime(seconds);}
function historyWorkload(summary){
  if(summary.workingSetVolume===null&&Number.isFinite(summary.knownWorkload))return `${formatAnalyticsVolume(summary.knownWorkload,summary.workingSetVolumeKind)} known subtotal`;
  return formatAnalyticsVolume(summary.workingSetVolume,summary.workingSetVolumeKind);
}
function renderHistory(){const box=$('history');if(!state.workouts.length){box.className='history-list empty';box.textContent='Your completed workouts will appear here.';return;}const recordCounts=derivePersonalRecords().workoutRecordCounts;box.className='history-list';box.innerHTML=state.workouts.slice(0,20).map(w=>{const summary=analyticsApi.workoutSummary(w,analyticsOptions()),recordCount=Number(recordCounts[w.id]||0);return `<button type="button" class="history-item" data-history-id="${w.id}"><div><strong>${escapeHtml(completionWorkoutLabel(w.type))}</strong><small>${fmtDate(w.completedAt)} · ${summary.workingSetCount} working sets · ${historyDuration(summary.durationSeconds)}</small>${w.entryMethod==='retrospective'?'<span class="entered-later">Entered later</span>':''}<div class="history-open">View full workout →</div></div><div class="history-meta"><strong>${historyWorkload(summary)}</strong><small>${(w.exercises||[]).length} exercises${recordCount?` · ${recordCount} record${recordCount===1?'':'s'}`:''}</small></div></button>`;}).join('');}
function calendarWorkoutsByDay(){return state.workouts.reduce((days,workout)=>{const key=localDateKey(workout.completedAt);(days[key]||(days[key]=[])).push(workout);return days;},{});}
function renderCalendar(){if(!$('trainingCalendar'))return;const byDay=calendarWorkoutsByDay(),year=calendarMonth.getFullYear(),month=calendarMonth.getMonth(),first=new Date(year,month,1),gridStart=new Date(year,month,1-first.getDay()),todayKey=localDateKey(new Date()),monthLabel=new Intl.DateTimeFormat('en-US',{month:'long',year:'numeric'}).format(first);$('calendarMonthHeading').textContent=monthLabel;$('logRetrospectiveWorkout').hidden=calendarSelectedKey>todayKey;$('trainingCalendar').innerHTML=Array.from({length:42},(_,index)=>{const date=new Date(gridStart);date.setDate(gridStart.getDate()+index);const key=localDateKey(date),workouts=byDay[key]||[],label=new Intl.DateTimeFormat('en-US',{weekday:'long',month:'long',day:'numeric',year:'numeric'}).format(date);return `<button type="button" class="calendar-date${date.getMonth()!==month?' other-month':''}" role="gridcell" data-calendar-date="${key}" aria-label="${escapeHtml(label)}${workouts.length?`, ${workouts.length} workout${workouts.length===1?'':'s'}`:', no training logged'}" aria-selected="${key===calendarSelectedKey}"${key===todayKey?' aria-current="date"':''}><span>${date.getDate()}</span><span class="calendar-marker" aria-hidden="true">${workouts.slice(0,3).map(()=>'<i></i>').join('')}${workouts.length>3?`<small class="calendar-count">+${workouts.length-3}</small>`:''}</span></button>`;}).join('');renderCalendarDay(byDay[calendarSelectedKey]||[]);}
function renderCalendarDay(workouts){const [year,month,day]=calendarSelectedKey.split('-').map(Number),date=new Date(year,month-1,day);$('calendarDayHeading').textContent=new Intl.DateTimeFormat('en-US',{weekday:'long',month:'long',day:'numeric',year:'numeric'}).format(date);const box=$('calendarDayWorkouts');if(!workouts.length){box.className='calendar-empty';box.textContent='No training logged';return;}const recordCounts=derivePersonalRecords().workoutRecordCounts;box.className='calendar-day-list';box.innerHTML=workouts.slice().sort((a,b)=>new Date(a.completedAt)-new Date(b.completedAt)).map(workout=>{const summary=analyticsApi.workoutSummary(workout,analyticsOptions()),recordCount=Number(recordCounts[workout.id]||0);const time=new Intl.DateTimeFormat('en-US',{hour:'numeric',minute:'2-digit'}).format(new Date(workout.completedAt));return `<button type="button" class="calendar-day-workout" data-history-id="${workout.id}"><span><strong>${escapeHtml(completionWorkoutLabel(workout.type))}</strong>${workout.entryMethod==='retrospective'?'<span class="entered-later">Entered later</span>':''}<small>${escapeHtml(time)} · ${historyDuration(summary.durationSeconds)} · ${summary.exerciseCount} exercises · ${summary.workingSetCount} working sets</small><small>${recordCount} record${recordCount===1?'':'s'} · View full workout →</small></span><span class="calendar-workout-volume"><strong>${historyWorkload(summary)}</strong><small>workload</small></span></button>`;}).join('');}
function openHistory(id,originView=null){
  const w=state.workouts.find(x=>x.id===id);
  if(!w)return;
  if(!$('historyDialog').open)historyDetailTrigger=document.activeElement;
  const historicalOptions=analyticsApi.optionsForWorkout(w,analyticsOptions()),title=completionWorkoutLabel(w.type),summary=analyticsApi.workoutSummary(w,historicalOptions),historyView=originView||progressApi.currentHistoryView?.(),archiveOpen=Boolean(historyView),recordDerivation=derivePersonalRecords(),workoutEvents=recordDerivation.workoutRecordEvents?.[w.id]||[];
  $('historyDialogTitle').textContent=title;
  $('historyDialogDate').textContent=fmtWorkoutContext(w.completedAt);
  const closeButton=$('closeHistoryDialog');
  closeButton.textContent=historyView==='calendar'?'← Calendar':archiveOpen?'← History':'Close';
  closeButton.setAttribute('aria-label',historyView==='calendar'?'Back to History Calendar':archiveOpen?'Back to workout history':'Close workout detail');
  const exercises=(w.exercises||[]).map((e,exerciseIndex)=>{
    const exerciseId=e.definitionId||e.id,exerciseSummary=analyticsApi.setSummary(e,historicalOptions),best=exerciseSummary.bestWorkingSet;
    let workingSetIndex=0;
    const sets=(e.sets||[]).map((s,setIndex)=>{
      if(s.completed!==true)return '';
      const isWarmup=s.warmup===true;
      if(!isWarmup)workingSetIndex+=1;
      const setLabel=isWarmup?'Warm-up':`Set ${workingSetIndex}`;
      const setValue=formatHistoricalSet(e,s);
      const [,load,reps]=/^(.*) × (\d+(?:\.\d+)?)$/.exec(setValue)||[];
      const valueMarkup=reps?`<strong>${escapeHtml(load)}</strong> <strong><span aria-hidden="true">× </span>${escapeHtml(reps)}<small> reps</small></strong>`:`<strong>${escapeHtml(setValue)}</strong>`;
      const recordEvents=workoutEvents.filter(event=>event.source?.exerciseIndex===exerciseIndex&&event.source?.setIndex===setIndex);
      const badges=[...(best&&best.id===s.id&&!isWarmup&&best.estimated1RM!==null?['<span class="best-chip">BEST</span>']:[]),...recordEvents.map(event=>`<span class="record-chip ${event.recordType==='indicated_load'?'is-load':'is-e1rm'}">${escapeHtml(event.shortLabel)}</span>`)].join('');
      return `<div class="history-set ${isWarmup?'is-warmup':'is-working'}" aria-label="${escapeHtml(`${setLabel}, ${setValue}`)}"><span class="history-set-type">${setLabel}</span><div class="history-set-value">${valueMarkup}</div><span class="history-set-status">${badges}</span></div>`;
    }).join('');
    const workloadLabel=exerciseSummary.workingSetVolumeKind==='indicated_load'?'indicated workload':exerciseSummary.workingSetVolumeKind==='external_load'?'external-load volume':exerciseSummary.workingSetVolumeKind==='modeled_system_load'?'modeled system volume':'workload';
    return `<article class="history-exercise" data-exercise-id="${escapeHtml(exerciseId)}"><div class="history-exercise-head"><div><span class="exercise-order">Exercise ${String(exerciseIndex+1).padStart(2,'0')}</span><h3>${escapeHtml(e.name)}</h3><p>${escapeHtml(e.muscle||'Exercise')} · ${escapeHtml(e.equipment||'Movement')}</p></div><div class="history-exercise-volume"><strong>${historyWorkload(exerciseSummary)}</strong><span>${workloadLabel}</span></div></div><div class="history-set-columns" aria-hidden="true"><span>Type</span><span>Entered values</span><span></span></div><div class="history-sets">${sets||'<div class="history-sets-empty">No completed sets recorded.</div>'}</div></article>`;
  }).join('');
  const content=$('historyDialogContent');
  const programOriginLabel=historyProgramOriginLabel(w);
  const recordSummary=workoutEvents.map(event=>`<span><strong>${escapeHtml(event.exerciseName)}</strong> · ${escapeHtml(event.shortLabel)}: ${escapeHtml(unitsApi.formatLoad(event.observedValue,state))}</span>`).join('');
  content.innerHTML=`${w.entryMethod==='retrospective'?'<div class="history-origin-chip">Entered later</div>':''}${programOriginLabel?`<div class="history-origin-chip">${escapeHtml(programOriginLabel)}</div>`:''}<div class="history-summary-grid"><div><span>Duration</span><strong>${historyDuration(summary.durationSeconds)}</strong></div><div><span>Exercises</span><strong>${summary.exerciseCount}</strong></div><div><span>Working sets</span><strong>${summary.workingSetCount}</strong></div></div><section class="session-workload-detail" aria-label="Session workload">${progressApi.workloadFamiliesMarkup([w])}</section>${workoutEvents.length?`<div class="history-pr-callout"><span class="pr-badge">${workoutEvents.length} record${workoutEvents.length===1?'':'s'}</span><div class="history-record-list">${recordSummary}</div></div>`:''}${w.note?`<div class="history-note history-workout-note"><span>Workout note</span><p>${escapeHtml(w.note)}</p></div>`:''}<div class="history-detail-heading"><span class="label">Exercise breakdown</span><h3>${(w.exercises||[]).length} movement${(w.exercises||[]).length===1?'':'s'}, in workout order</h3></div><div class="history-detail-list">${exercises||'<div class="history-detail-empty">No exercises were recorded for this workout.</div>'}</div>`;
  notesApi.renderHistoryNotes({workout:w,container:content,escapeHtml});
  const dialog=$('historyDialog');
  dialog.dataset.workoutId=w.id;
  dialog.dataset.returnToHistory=archiveOpen?'true':'false';
  dialog.dataset.historyView=historyView||'';
  $('historyWorkoutActions').hidden=false;
  $('deleteWorkoutConfirmation').hidden=true;
  $('deleteWorkoutError').textContent='';
  $('confirmDeleteCompletedWorkout').disabled=false;
  if(dialog.showModal&&!dialog.open)dialog.showModal();else dialog.setAttribute('open','');
  closeButton.focus();
}
function closeHistory(){closeHistoryReceipt();const dialog=$('historyDialog');if(dialog.close)dialog.close();else dialog.removeAttribute('open');}
function requestDeleteCompletedWorkout(){const id=$('historyDialog').dataset.workoutId,w=state.workouts.find(item=>item.id===id);if(!w)return false;$('historyWorkoutActions').hidden=true;$('deleteWorkoutConfirmation').hidden=false;$('deleteWorkoutConfirmationText').textContent=`Delete ${completionWorkoutLabel(w.type)} from ${fmtDateLong(w.completedAt)}? It will be removed from history and analytics on every synced device.`;$('confirmDeleteCompletedWorkout').focus();return true;}
function cancelDeleteCompletedWorkout(){$('deleteWorkoutConfirmation').hidden=true;$('historyWorkoutActions').hidden=false;$('deleteWorkoutError').textContent='';$('requestDeleteCompletedWorkout').focus();}
function deleteCompletedWorkout(){const id=$('historyDialog').dataset.workoutId,index=state.workouts.findIndex(workout=>workout.id===id);if(index<0)return false;const previousWorkouts=state.workouts,previousPrs=state.prs,remaining=previousWorkouts.filter(workout=>workout.id!==id),derived=derivePersonalRecords(remaining);$('confirmDeleteCompletedWorkout').disabled=true;state.workouts=remaining;state.prs={...derived.records};try{saveState();}catch(error){state.workouts=previousWorkouts;state.prs=previousPrs;$('confirmDeleteCompletedWorkout').disabled=false;$('deleteWorkoutError').textContent='The workout could not be deleted from this device. Nothing changed.';console.warn('Could not delete completed workout',error);return false;}closeHistory();renderAll();document.dispatchEvent(new CustomEvent('big-gains-workout-deleted',{detail:{workoutId:id}}));return true;}
function editCompletedWorkout(){const dialog=$('historyDialog'),id=dialog.dataset.workoutId;if(!state.workouts.some(workout=>workout.id===id))return false;historyEditReturnView=dialog.dataset.historyView||null;closeHistory();return retrospectiveApi.openWorkout(id);}
function openRoutineEditor(){routineDraftDay=selectedDay;routineDraft=routineEngine.getDraft(routineDraftDay);$('routineEditorTitle').textContent=`Edit ${displayWorkout(routineDraftDay)}`;renderRoutineEditor();const d=$('routineDialog');if(d.showModal)d.showModal();else d.setAttribute('open','');}
function renderRoutineEditor(){const list=$('routineEditorList'),used=new Set(routineDraft.map(entry=>exerciseCatalog.canonicalIdFor(entry.exerciseId))),sorted=BigGainsExercisePicker.sortExercises(CATALOG_EXERCISES);list.innerHTML=routineDraft.length?routineDraft.map((entry,i)=>{const e=exerciseCatalog.getById(entry.exerciseId);if(!e)return '';const exerciseOptions=sorted.filter(option=>option.canonicalId===e.canonicalId||!used.has(option.canonicalId)).map(option=>`<option value="${escapeHtml(option.id)}" ${option.canonicalId===e.canonicalId?'selected':''}>${escapeHtml(option.name)} — ${escapeHtml(option.equipment)}</option>`).join('');return `<article class="routine-prescription-row" data-routine-index="${i}"><div class="routine-prescription-head"><span class="routine-order">${i+1}</span><div><strong>${escapeHtml(e.name)}</strong><small>${escapeHtml(e.muscle)} · ${escapeHtml(e.equipment)}</small></div><div class="routine-row-actions"><button type="button" data-routine-move="up" data-index="${i}" ${i===0?'disabled':''} aria-label="Move ${escapeHtml(e.name)} up">↑</button><button type="button" data-routine-move="down" data-index="${i}" ${i===routineDraft.length-1?'disabled':''} aria-label="Move ${escapeHtml(e.name)} down">↓</button><button type="button" data-routine-remove="${i}" aria-label="Remove ${escapeHtml(e.name)}">✕</button></div></div><div class="routine-prescription-fields"><label><span>Exercise</span><button type="button" class="exercise-picker-trigger" data-routine-choose="${i}"><span>${escapeHtml(e.name)} — ${escapeHtml(e.equipment)}</span><small>Swap exercise</small></button><select class="exercise-picker-compat" data-routine-field="exerciseId" data-index="${i}" aria-hidden="true" tabindex="-1">${exerciseOptions}</select></label><label><span>Working sets</span><input type="number" min="1" max="12" step="1" inputmode="numeric" data-routine-field="workingSets" data-index="${i}" value="${entry.workingSets}"></label><label><span>Target reps</span><input type="text" maxlength="20" list="targetRepPresets" placeholder="8–10" data-routine-field="targetReps" data-index="${i}" value="${escapeHtml(entry.targetReps)}"></label></div></article>`;}).join(''):'<div class="empty">This routine is empty. Add an exercise below.</div>';const available=sorted.filter(e=>!used.has(e.canonicalId));$('routineExerciseSelect').innerHTML=available.map(e=>`<option value="${escapeHtml(e.id)}">${escapeHtml(e.name)} — ${escapeHtml(e.equipment)}</option>`).join('');$('addRoutineExercise').disabled=!available.length;}
function openRoutineExercisePicker(index=null){const current=index===null?null:routineDraft[index]?.exerciseId,definition=current?exerciseCatalog.getById(current):null;const excluded=routineDraft.filter((_,itemIndex)=>itemIndex!==index).map(entry=>entry.exerciseId);const swapping=index!==null;return exercisePicker.open({title:swapping?`Swap ${definition?.name||'routine exercise'}`:'Add exercise to routine',prompt:swapping?'Choose a replacement, then Save to keep your routine changes.':'This changes only the future routine draft. Active and completed workouts stay unchanged.',currentExerciseId:current,excludedExerciseIds:swapping?[current,...excluded]:excluded,suggestionIds:swapping?closestSwapIds(current,excluded):suggestionIdsForDay(routineDraftDay),suggestionLabel:swapping?'Closest alternatives':`Suggested for ${displayWorkout(routineDraftDay)}`,recentExerciseIds:swapping?false:undefined,browseAllInitially:!swapping,returnFocus:()=>index===null?$('addRoutineExercise'):document.querySelector(`[data-routine-choose="${index}"]`),onSelect:canonicalId=>{const selected=exerciseCatalog.getById(canonicalId);if(!selected)return;if(index===null)routineDraft.push({exerciseId:selected.id,workingSets:3,targetReps:'8–10'});else routineDraft[index].exerciseId=selected.id;renderRoutineEditor();}});}
function closeRoutineEditor(){const d=$('routineDialog');if(d.close)d.close();else d.removeAttribute('open');}
function saveRoutine(){state.customRoutines[routineDraftDay]=routineDraft.map(entry=>({exerciseId:entry.exerciseId,workingSets:Math.min(12,Math.max(1,Math.round(Number(entry.workingSets)||3))),targetReps:String(entry.targetReps||'').trim().slice(0,20)}));saveState();renderLibrary();closeRoutineEditor();}
function resetRoutine(){const button=$('resetRoutine'),now=Date.now(),customized=Object.hasOwn(state.customRoutines||{},routineDraftDay);if(customized&&now>=routineResetArmedUntil){routineResetArmedUntil=now+3500;button.textContent='Tap again to restore';button.classList.add('danger','is-confirming');button.setAttribute('aria-label',`Confirm: Restore the original ${displayWorkout(routineDraftDay)} routine?`);clearTimeout(routineResetTimer);routineResetTimer=setTimeout(()=>{if(Date.now()>=routineResetArmedUntil){routineResetArmedUntil=0;button.textContent='Restore original';button.classList.remove('danger','is-confirming');button.removeAttribute('aria-label');}},3600);return false;}routineResetArmedUntil=0;clearTimeout(routineResetTimer);delete state.customRoutines[routineDraftDay];delete routineVariantSelections[routineDraftDay];routineDraft=routineEngine.getDraft(routineDraftDay);saveState();renderRoutineEditor();renderLibrary();button.textContent='Restore original';button.classList.remove('danger','is-confirming');button.removeAttribute('aria-label');return true;}
const readingEditor=unitsApi.createReadingEditor({
  getState:()=>state,
  canWrite:()=>window.BigGainsBootGate.canRender()&&window.BigGainsRuntimeGate.canInteract()
    &&bigGainsStatePersistence.writerStatus()==='owned',
  persist:()=>saveState()
});
let weightDraft=null,editedReading=null,renderedWeights=null,weightOwner=null,renderedUnit=null,allReadings=false;

function currentWeightView(){
  return weightOwner===state&&renderedWeights===state.weights&&renderedUnit===unitsApi.unitFor(state);
}

function readingError(result){
  if(result==='stale')return 'The saved profile changed. Reopen this profile before making changes.';
  if(result==='invalid')return 'Enter a positive weight with up to three decimal places.';
  return 'Check device storage and try again.';
}
function resetWeightDraft(){
  weightDraft?.cancel();
  weightDraft=null;
  $('weightMessage').textContent='';
}
function closeReadingEditor(){
  editedReading?.cancel();
  editedReading=null;
  if($('weightEditor').open)$('weightEditor').close();
}
function renderWeights(){
  const rows=state.weights,box=$('weightHistory'),more=$('weightHistoryMore');
  if(!currentWeightView()){
    resetWeightDraft();
    $('bodyweight').value='';
    closeReadingEditor();
    $('weightUnitError').textContent='';
    renderedWeights=rows;
    weightOwner=state;
    renderedUnit=unitsApi.unitFor(state);
    allReadings=false;
  }
  more.hidden=rows.length<=5;
  more.textContent=allReadings?'Show recent weigh-ins':'Show all weigh-ins';
  box.className=rows.length?'mini-list':'mini-list empty';
  box.textContent=rows.length?'':'No weigh-ins yet.';
  const fragment=document.createDocumentFragment();
  const ordered=rows.slice().sort(analyticsApi.compareReadings);
  for(const entry of allReadings?ordered:ordered.slice(0,5)){
    const row=document.createElement('div'),info=document.createElement('div');
    const weight=document.createElement('strong'),date=document.createElement('small');
    row.className='weight-row';
    weight.textContent=unitsApi.formatBodyweight(entry.weight,state);
    date.textContent=fmtWorkoutContext(entry.date);
    info.append(weight,date);
    const button=document.createElement('button');
    button.type='button';
    button.className='ghost compact';
    button.textContent='Edit';
    button.setAttribute('aria-label','Edit weigh-in, '+weight.textContent+', '+date.textContent);
    button.addEventListener('click',()=>{
      if(button.isConnected&&currentWeightView()&&rows===state.weights&&rows.includes(entry))openReadingEditor(entry);
    });
    row.append(info,button);
    fragment.append(row);
  }
  box.append(fragment);
}
function presentMeasurementChange(message){
  try{renderAll();}
  catch(error){
    console.warn('Saved locally. Measurement display could not refresh.',error);
    message+=' Reload to refresh the display.';
  }
  $('weightMessage').textContent=message;
}
function openReadingEditor(entry){
  const dialog=$('weightEditor'),input=$('weightEditValue');
  const edit=editedReading=readingEditor.begin(entry);
  const finish=(action)=>{
    if(editedReading!==edit||!dialog.open)return;
    const result=edit.commit(action,input.value);
    if(result!=='saved'&&result!=='unchanged'){
      $('weightEditError').textContent='Change not saved. '+readingError(result);
      return;
    }
    closeReadingEditor();
    if(result==='saved'){
      presentMeasurementChange(action==='delete'?'Weigh-in deleted.':'Weigh-in updated.');
      $('bodyweight').focus({preventScroll:true});
    }
  };
  $('weightEditorDate').textContent=fmtWorkoutContext(entry.date);
  $('weightEditLabel').querySelector('span').textContent='Bodyweight in '+edit.unit;
  input.value=unitsApi.inputValue(entry.weight,state);
  $('weightEditError').textContent='';
  const confirm=deleting=>{
    $('weightEditLabel').hidden=$('weightEditSave').hidden=$('weightEditDelete').hidden=deleting;
    $('weightConfirmDelete').hidden=$('weightDeletePrompt').hidden=!deleting;
    input.disabled=deleting;
  };
  confirm(false);
  $('weightEditForm').onsubmit=e=>{
    e.preventDefault();
    if(!input.disabled)finish('save');
  };
  $('weightEditDelete').onclick=()=>{
    if(edit!==editedReading||!dialog.open)return;
    $('weightEditError').textContent='';
    confirm(true);
    $('weightEditCancel').focus();
  };
  $('weightConfirmDelete').onclick=()=>{
    if(!$('weightConfirmDelete').hidden)finish('delete');
  };
  dialog.showModal();
  input.focus();
}
// Presentation priority reads the existing authorities; it never materializes a session.
function renderTodayPriority(){
  const stage=document.querySelector('.today-stage');if(!stage)return;
  const next=window.BigGainsProgramSetup?.nextSessionPresentation();
  const selection=window.sessionSelector?.selection();
  const priority=active?'resume':next?'program':selection?.isSelected&&selection.count?'routine':'freeform';
  stage.dataset.priority=priority;
  $('sessionAlternatives').hidden = Boolean(active) || priority === 'freeform';
  const today = new Date();
  $('todayDate').dateTime = localDateKey(today);
  $('todayDate').textContent = today.toLocaleDateString('en-US', { weekday:'short', month:'short', day:'numeric' });
  $('todayBlankCard').hidden=priority!=='freeform';
  const primary=priority==='program'?$('todayPlanCard'):priority==='freeform'?$('todayBlankCard'):$('sessionTypeSelector');
  stage.querySelectorAll('.is-priority').forEach(card=>card.classList.remove('is-priority'));
  primary.classList.add('is-priority');if(stage.firstElementChild!==primary)stage.prepend(primary);
  const movementMetric=$('todayMovementMetric');if(movementMetric&&primary.nextElementSibling!==movementMetric)primary.after(movementMetric);
  const start=$('todayPlanActions')?.querySelector('[data-start-program-session]');if(start)start.hidden=Boolean(active);
}
window.renderTodayPriority=renderTodayPriority;
function renderAll(){if(window.BigGainsBootGate&&!window.BigGainsBootGate.canRender())return false;renderGreeting();renderHero();renderStats();renderEquipment();renderLibrary();renderHistory();renderCalendar();renderWeights();renderSettings();goalsApi.render();window.BigGainsProgramSetup?.render();timerController.renderPreferences();if(active)showActive(false);else timerController.deactivate();progressApi.afterFullRender({activeWorkout:active});renderFirstRunOnboarding();renderTodayPriority();return true;}
function bind(id,event,handler){const el=$(id);if(el)el.addEventListener(event,handler);}
timerController.initialize();
goalsApi.initialize();
bind('dayTabs','click',e=>{const b=e.target.closest('[data-day]');if(!b)return;selectedDay=b.dataset.day;$('muscleFilter').value='all';$('equipmentFilter').value='all';$('exerciseSearch').value='';renderLibrary();});
bind('startWorkout','click',()=>{const today=todaysWorkout();if(active)workoutSessionController.resume(true);else if(today!=='Rest')workoutSessionController.start(today,{loadRoutine:true,scroll:true});});
bind('trainBlankStart','click',startBlankWorkout);
bind('todayBlankStart','click',startBlankWorkout);
bind('todayFreeStart','click',startBlankWorkout);
bind('todayLineup','click',()=>window.bigGainsViewShell.showView('train'));
bind('todayHistory','click',()=>window.bigGainsViewShell.showView('history'));
bind('recentSessions','click',event=>{
  const row=event.target.closest('[data-recent-session]');
  if(row) openHistory(row.dataset.recentSession);
});
bind('firstRunTrain','click',()=>{updateOnboarding('completed','train');startBlankWorkout();});
bind('firstRunExplore','click',()=>{updateOnboarding('skipped','explore');window.bigGainsViewShell?.showView('today',{workout:false});});
bind('profileSelect','change',e=>switchProfile(e.target.value));
bind('routineSelect','change',e=>{const day=e.target.dataset.variantFor;if(day)selectRoutineVariant(day,e.target.value);});
function reviewRoutineLoad() {
  const day = selectedDay, session = active;
  const error = $('libraryLoadError');
  error.hidden = true;
  function returnToTrain(result) {
    if (result) return window.bigGainsViewShell.showView('train', { scroll: false });
    error.hidden = false;
    error.textContent = 'Could not load the routine. Check device storage and try again.';
  }
  if (!session) return returnToTrain(loadRoutine(day));
  const dialog = $('routineDecision');
  if (dialog.open) return;
  const selectedExercises = () => [...new Set(routineFor(day))].map(id => exerciseCatalog.getById(id)).filter(Boolean);
  const exercises = selectedExercises();
  const present = item => session.exercises.some(ex => ex.id === item.id);
  const missing = exercises.filter(item => !present(item));
  const names = list => list.map(item => item.name).join(', ') || 'None';
  function fingerprint() {
    const runtime = bigGainsAccounts.runtime;
    return JSON.stringify([ACCOUNT.storageKey, PROFILE.id, runtime.storageNamespace, runtime.authUserId,
      bigGainsAccounts.registry.loadActive().profileId, active, selectedDay, state.restTimerEndsAt,
      selectedExercises().map(item => [item.id, routinePrescription(day, item.id)])]);
  }
  const readStored = () => bigGainsStatePersistence.readRawOwnedState(ACCOUNT.storageKey);
  let captured, stored;
  try {
    captured = fingerprint();
    stored = readStored();
  } catch {
    alert('Could not verify this workout. Check device storage and try again.');
    return;
  }
  const title = displayWorkout(session.type);
  const selected = routineEngine.getLabel(day);
  const count = session.exercises.flatMap(ex => ex.sets).filter(set => set.completed).length;
  const warning = () => 'Discard ' + title + ' and its ' + count + ' logged set' + (count === 1 ? '' : 's')
    + (state.restTimerEndsAt > Date.now() ? ', stop rest' : '') + ' and start ' + selected + '? Nothing will be added to History.';
  const cancel = $('keepRoutine');
  const add = $('appendRoutine');
  const replace = $('replaceRoutine');
  const confirm = $('confirmRoutine');
  const info = $('routineDecisionInfo');
  $('routineDecisionTitle').textContent = selected + ' · ' + title + ' active';
  info.textContent = 'To add · ' + names(missing) + '\nAlready in workout · ' + names(exercises.filter(present));
  add.disabled = !missing.length;
  add.textContent = missing.length ? 'Add to current workout' : 'Already in workout';
  replace.disabled = !exercises.length;
  add.hidden = replace.hidden = false;
  confirm.hidden = true;
  function valid() {
    if (!dialog.open) return false;
    try {
      if (session === active && window.BigGainsRuntimeGate.canInteract()
        && captured === fingerprint() && stored === readStored()) return true;
    } catch {
      // An unreadable owner or workout cannot authorize either operation.
    }
    dialog.close();
    alert('The workout could not be verified. Reload and review the current workout before continuing.');
    return false;
  }
  let armConfirmation;
  dialog.onclose = () => {
    clearTimeout(armConfirmation);
    if (dialog.open) return;
    cancel.onclick = add.onclick = replace.onclick = confirm.onclick = dialog.onclose = null;
  };
  function keepCurrent() { dialog.close(); }
  cancel.onclick = keepCurrent;
  add.onclick = () => {
    if (!valid() || !missing.length) return;
    dialog.close();
    returnToTrain(loadRoutine(day));
  };
  replace.onclick = () => {
    if (!valid()) return;
    info.textContent = warning();
    add.hidden = replace.hidden = true;
    // The dialog shrinks here. A second tap may land on the new destructive action.
    confirm.disabled = true;
    confirm.hidden = false;
    armConfirmation = setTimeout(() => {
      if (dialog.open && cancel.onclick === keepCurrent) confirm.disabled = false;
    }, 650);
    cancel.focus();
  };
  confirm.onclick = () => {
    if (confirm.disabled || confirm.hidden || !valid() || !exercises.length) return;
    dialog.close();
    returnToTrain(workoutSessionController.replace(day,{loadRoutine:true,scroll:true}));
  };
  dialog.showModal();
  cancel.focus();
}
bind('loadRoutine','click',reviewRoutineLoad);
bind('editRoutine','click',openRoutineEditor);
bind('quickExerciseSelect','change',e=>{quickCompatExerciseId=e.target.value;});
bind('addSelectedExercise','click',()=>{if(quickCompatExerciseId){const id=quickCompatExerciseId;quickCompatExerciseId=null;workoutSessionController.addExercise(id,{scroll:true});window.bigGainsViewShell?.showView('train');return;}openLibraryExercisePicker();});
bind('libraryScopeChange','click',()=>$('workoutPanel').scrollIntoView({block:'start',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'}));
bind('librarySections','click',event=>{const target=event.target.closest('[data-library-jump]')?.dataset.libraryJump;if(['libraryInventory','workoutPanel'].includes(target))$(target)?.scrollIntoView({block:'start',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});});
bind('exerciseSearch','input',renderLibrary);bind('muscleFilter','change',renderLibrary);bind('equipmentFilter','change',renderLibrary);bind('clearLibraryFilters','click',()=>{$('exerciseSearch').value='';$('muscleFilter').value='all';$('equipmentFilter').value='all';renderLibrary();$('exerciseSearch').focus();});bind('exerciseLibrary','click',e=>{const b=e.target.closest('[data-add]');if(b)workoutSessionController.addExercise(b.dataset.add,{scroll:true});});
bind('cancelWorkout','click',()=>{const now=Date.now();if(now<cancelArmedUntil){workoutSessionController.discard();return;}cancelArmedUntil=now+2500;$('cancelWorkout').textContent='Tap again to discard';setTimeout(()=>{if(active&&Date.now()>=cancelArmedUntil)$('cancelWorkout').textContent='Cancel';},2600);});
function focusActiveExercise(index){return workoutSessionController.focusExercise(index);}
function disarmWorkoutConfirmations(){
  setRemovalArmed=exerciseRemovalArmed=exerciseSwapArmed=null;
  clearTimeout(setRemovalTimer);
  clearTimeout(exerciseRemovalTimer);
  clearTimeout(exerciseSwapTimer);
  for(const button of $('activeExercises').querySelectorAll('button.is-confirming')){
    button.classList.remove('is-confirming');
    if(button.hasAttribute('data-remove-set')){
      button.innerHTML='<span aria-hidden="true">✕</span>';
      button.setAttribute('aria-label',`Remove ${button.closest('.set-line')?.querySelector('.set-row-meta strong')?.textContent||'set'}`);
    }else{
      const swap=button.hasAttribute('data-swap-exercise');
      const exercise=active?.exercises[button.dataset.swapExercise??button.dataset.removeExercise];
      button.textContent=swap?'Swap':'✕';
      button.setAttribute('aria-label',(swap?'Swap ':'Remove ')+(exercise?.name||'exercise'));
    }
  }
}
function toggleRenderedExercise(index,target){
  const card=target?.closest('.active-exercise');
  return workoutSessionController.toggleExercise(index,{expanded:!!card&&!card.classList.contains('is-collapsed')&&active?.exercises[index]?.collapsed!==false});
}
$('workoutStartError').querySelector('button').addEventListener('click',()=>{$('workoutStartError').hidden=true;});
bind('findUnsavedEdit','click',()=>{
  const field=$('activeExercises').querySelector('[aria-invalid="true"]');
  if(!field)return;
  const details=field.closest('details');
  if(details)details.open=true;
  field.focus({preventScroll:true});
  field.scrollIntoView({behavior:'instant',block:'center'});
});
bind('activeExercises','input',e=>{
  if(active&&e.target.matches('input[data-field],textarea[data-session-note],textarea[data-saved-cue]')){
    disarmWorkoutConfirmations();
    editWorkoutInput(e.target);
  }
});
bind('activeExercises','change',e=>{
  const rest=e.target.closest('[data-rest-seconds]');
  if(!rest)return;
  const index=Number(rest.dataset.restSeconds),exercise=active?.exercises[index];
  if(!exercise)return;
  const saved=notesApi.saveRest({index,value:rest.value,defaultRest:DEFAULT_REST,updateExercise:workoutSessionController.updateExercise,
    summary:document.querySelector(`[data-note-block="${index}"] summary span`)});
  if(!saved)rest.value=String(exercise.restSeconds||state.exercisePreferences[exercise.id]?.restSeconds||DEFAULT_REST);
});
bind('activeExercises','click',e=>{
  if(!active)return;
  const unitButton=e.target.closest('[data-exercise-unit]');
  if(unitButton){
    const index=Number(unitButton.dataset.ei),unit=unitButton.dataset.exerciseUnit,exercise=active.exercises[index];
    if(!exercise||!['lb','kg'].includes(unit))return;
    if(!workoutSessionController.updateExercise(index,'displayUnitOverride',unit))return;
    // Rerender replaces buttons: retain keyboard focus and disarm stale removal confirmation.
    exerciseRemovalArmed=null;clearTimeout(exerciseRemovalTimer);
    exerciseSwapArmed=null;clearTimeout(exerciseSwapTimer);
    setRemovalArmed=null;clearTimeout(setRemovalTimer);
    document.querySelector(`[data-exercise-unit="${unit}"][data-ei="${index}"]`)?.focus({preventScroll:true});
    return;
  }
  const reviewRoutine=e.target.closest('[data-goal-review-routine]');
  if(reviewRoutine){e.preventDefault();openRoutineEditor();return;}
  const useToday=e.target.closest('[data-goal-use-today]');
  if(useToday){e.preventDefault();const card=useToday.closest('.active-exercise'),index=[...document.querySelectorAll('#activeExercises .active-exercise')].indexOf(card);if(index>=0)workoutSessionController.updateExercise(index,'goalGuidance');return;}
  const move=e.target.closest('[data-move-exercise]');
  if(move){e.preventDefault();workoutSessionController.moveExercise(Number(move.dataset.index),move.dataset.moveExercise);return;}
  const toggle=e.target.closest('[data-toggle-exercise]');
  if(toggle){e.preventDefault();toggleRenderedExercise(Number(toggle.dataset.toggleExercise),toggle);return;}
  const quiet=e.target.closest('.active-exercise.is-collapsed');
  if(quiet&&!e.target.closest('button,input,select,textarea,a,summary')){e.preventDefault();toggleRenderedExercise([...$('activeExercises').children].indexOf(quiet),quiet);return;}
  const head=e.target.closest('[data-exercise-head]');
  if(head&&!e.target.closest('button,input,select,textarea,a')){e.preventDefault();toggleRenderedExercise(Number(head.dataset.exerciseHead),head);return;}
  const t=e.target.closest('button');
  if(!t)return;
  if(t.dataset.swapExercise!==undefined){const exerciseIndex=Number(t.dataset.swapExercise),exercise=active.exercises[exerciseIndex],key=exercise?`${active.id}:${exercise.id||exerciseIndex}`:'';if(workoutSessionController.requiresExerciseSwapConfirmation(exerciseIndex)&&exerciseSwapArmed!==key){exerciseSwapArmed=key;clearTimeout(exerciseSwapTimer);t.classList.add('is-confirming');t.textContent='Sure?';t.setAttribute('aria-label',`Confirm: choose a replacement for ${exercise?.name||'this exercise'} and reset its entered sets in this workout`);exerciseSwapTimer=setTimeout(()=>{if(exerciseSwapArmed===key){exerciseSwapArmed=null;t.classList.remove('is-confirming');t.textContent='Swap';t.setAttribute('aria-label',`Swap ${exercise?.name||'exercise'}`);}},3500);return;}exerciseSwapArmed=null;clearTimeout(exerciseSwapTimer);t.classList.remove('is-confirming');t.textContent='Swap';t.setAttribute('aria-label','Swap '+exercise.name);openActiveExerciseSwap(exerciseIndex);return;}
  if(t.dataset.removeExercise!==undefined){const exerciseIndex=Number(t.dataset.removeExercise),exercise=active.exercises[exerciseIndex],key=exercise?`${active.id}:${exercise.id||exerciseIndex}`:'';const result=workoutSessionController.removeExercise(exerciseIndex,{confirmed:key&&exerciseRemovalArmed===key});if(result.confirmationRequired){exerciseRemovalArmed=key;clearTimeout(exerciseRemovalTimer);t.classList.add('is-confirming');t.textContent='Sure?';t.setAttribute('aria-label',`Confirm: Remove ${exercise?.name||'this exercise'} and its entered sets from this workout?`);exerciseRemovalTimer=setTimeout(()=>{if(exerciseRemovalArmed===key){exerciseRemovalArmed=null;t.classList.remove('is-confirming');t.textContent='✕';t.setAttribute('aria-label',`Remove ${exercise?.name||'exercise'}`);}},3500);}else{
      disarmWorkoutConfirmations();
    }
    return;
  }
  if(t.dataset.setAdjustments!==undefined){const ei=Number(t.dataset.ei),si=Number(t.dataset.setAdjustments),exercise=active.exercises[ei],set=exercise?.sets[si];if(set){workoutControlsApi.toggleAdjustments(active.id,exercise.id,set.id);renderActive();document.querySelector(`[data-set-adjustments="${si}"][data-ei="${ei}"]`)?.focus({preventScroll:true});}return;}
  if(t.dataset.addWarmup!==undefined){const index=Number(t.dataset.addWarmup),set=workoutSessionController.addWarmupSet(index);if(set)window.bigGainsTrainPosition?.capture(active.exercises[index].id,set.id);return;}
  if(t.dataset.addSet!==undefined){const index=Number(t.dataset.addSet),set=workoutSessionController.addSet(index);if(set)window.bigGainsTrainPosition?.capture(active.exercises[index].id,set.id);return;}
  if(t.dataset.removeSet!==undefined){
    const exerciseIndex=Number(t.dataset.ei),setIndex=Number(t.dataset.si),set=active.exercises[exerciseIndex]?.sets?.[setIndex],key=set?`${active.id}:${set.id||`${exerciseIndex}:${setIndex}`}`:'';
    const result=workoutSessionController.removeSet(exerciseIndex,setIndex,{confirmed:key&&setRemovalArmed===key});
    if(result.confirmationRequired){
      setRemovalArmed=key;
      clearTimeout(setRemovalTimer);
      t.classList.add('is-confirming');
      t.textContent='Sure?';
      t.setAttribute('aria-label','Confirm: Remove this set from this workout?');
      setRemovalTimer=setTimeout(()=>{if(setRemovalArmed===key){setRemovalArmed=null;t.classList.remove('is-confirming');t.innerHTML='<span aria-hidden="true">✕</span>';t.setAttribute('aria-label',`Remove ${t.closest('.set-line')?.querySelector('.set-row-meta strong')?.textContent||'set'}`);}},3500);
    }else{
      disarmWorkoutConfirmations();
    }
    return;
  }
  if(t.dataset.adjust!==undefined){workoutSessionController.adjustSet(Number(t.dataset.ei),Number(t.dataset.si),t.dataset.field,t.dataset.adjust);return;}
  if(t.dataset.completeSet)workoutSessionController.toggleSetCompleted(Number(t.dataset.ei),Number(t.dataset.si));
});
bind('finishWorkout','click',()=>workoutSessionController.complete());
bind('staleWorkoutResume','click',()=>{
  if(!active||!staleSessionCondition(active))return;
  staleResume={owner:`${ACCOUNT.storageNamespace}:${active.id}`,at:Date.now()};
  staleDiscardOwner=null;cancelArmedUntil=0;
  renderStaleRecovery();workoutSessionController.resume();
  observeSupport({action:'resume'});
});
bind('staleWorkoutFinish','click',()=>{
  if(!active||!staleSessionCondition(active)||!staleRecoveryWritable()){renderStaleRecovery();return;}
  workoutSessionController.complete();renderStaleRecovery();
});
bind('staleWorkoutDiscard','click',()=>{
  if(!active||!staleSessionCondition(active)||!staleRecoveryWritable()){staleDiscardOwner=null;cancelArmedUntil=0;renderStaleRecovery();return;}
  const owner=`${ACCOUNT.storageNamespace}:${active.id}`;
  if(staleDiscardOwner!==owner)cancelArmedUntil=0;
  staleDiscardOwner=owner;
  // Reuse the existing two-tap confirmation and discard path.
  $('cancelWorkout').click();renderStaleRecovery();

});
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')renderStaleRecovery();});
window.addEventListener('pageshow',renderStaleRecovery);
document.addEventListener('big-gains-runtime-state-changed',renderStaleRecovery);
bind('history','click',e=>{const b=e.target.closest('[data-history-id]');if(b)openHistory(b.dataset.historyId);});
bind('calendarDayWorkouts','click',e=>{const b=e.target.closest('[data-history-id]');if(b)openHistory(b.dataset.historyId,'calendar');});
bind('logRetrospectiveWorkout','click',()=>retrospectiveApi.open());
bind('trainingCalendar','click',e=>{const button=e.target.closest('[data-calendar-date]');if(!button)return;calendarSelectedKey=button.dataset.calendarDate;const [year,month]=calendarSelectedKey.split('-').map(Number);calendarMonth=new Date(year,month-1,1);try{sessionStorage.setItem(calendarSavedKey,calendarSelectedKey);}catch{}renderCalendar();document.querySelector(`[data-calendar-date="${calendarSelectedKey}"]`)?.focus();});
bind('trainingCalendar','keydown',e=>{const button=e.target.closest('[data-calendar-date]');if(!button||!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(e.key))return;e.preventDefault();const delta={ArrowLeft:-1,ArrowRight:1,ArrowUp:-7,ArrowDown:7}[e.key],date=new Date(`${button.dataset.calendarDate}T12:00:00`);if(e.key==='Home')date.setDate(date.getDate()-date.getDay());else if(e.key==='End')date.setDate(date.getDate()+(6-date.getDay()));else date.setDate(date.getDate()+delta);calendarSelectedKey=localDateKey(date);calendarMonth=new Date(date.getFullYear(),date.getMonth(),1);try{sessionStorage.setItem(calendarSavedKey,calendarSelectedKey);}catch{}renderCalendar();document.querySelector(`[data-calendar-date="${calendarSelectedKey}"]`)?.focus();});
bind('calendarPrevious','click',()=>{calendarMonth=new Date(calendarMonth.getFullYear(),calendarMonth.getMonth()-1,1);renderCalendar();});
bind('calendarNext','click',()=>{calendarMonth=new Date(calendarMonth.getFullYear(),calendarMonth.getMonth()+1,1);renderCalendar();});
bind('calendarToday','click',()=>{const today=new Date();calendarSelectedKey=localDateKey(today);calendarMonth=new Date(today.getFullYear(),today.getMonth(),1);try{sessionStorage.setItem(calendarSavedKey,calendarSelectedKey);}catch{}renderCalendar();});
bind('closeHistoryDialog','click',closeHistory);bind('historyDialog','click',e=>{if(e.target===$('historyDialog'))closeHistory();});
bind('historyDialog','close',()=>{const trigger=historyDetailTrigger;historyDetailTrigger=null;requestAnimationFrame(()=>{if(trigger?.isConnected)trigger.focus({preventScroll:true});});});
bind('editCompletedWorkout','click',editCompletedWorkout);bind('requestDeleteCompletedWorkout','click',requestDeleteCompletedWorkout);bind('cancelDeleteCompletedWorkout','click',cancelDeleteCompletedWorkout);bind('confirmDeleteCompletedWorkout','click',deleteCompletedWorkout);
bind('viewHistoryReceipt','click',openHistoryReceipt);
bind('historyReceiptDialog','cancel',event=>{event.preventDefault();closeHistoryReceipt();});
bind('completionHistoryBack','click',closeHistoryReceipt);
bind('completionDone','click',()=>{if(!closeHistoryReceipt())dismissCompletion();});
bind('completionReview','click',reviewCompletedWorkout);
bind('routineEditorList','click',e=>{const b=e.target.closest('button');if(!b)return;if(b.dataset.routineChoose!==undefined)return openRoutineExercisePicker(Number(b.dataset.routineChoose));const i=Number(b.dataset.index);if(b.dataset.routineMove==='up'&&i>0)[routineDraft[i-1],routineDraft[i]]=[routineDraft[i],routineDraft[i-1]];else if(b.dataset.routineMove==='down'&&i<routineDraft.length-1)[routineDraft[i+1],routineDraft[i]]=[routineDraft[i],routineDraft[i+1]];else if(b.dataset.routineRemove!==undefined)routineDraft.splice(Number(b.dataset.routineRemove),1);renderRoutineEditor();});
bind('routineEditorList','input',e=>{const field=e.target.dataset.routineField,index=Number(e.target.dataset.index),entry=routineDraft[index];if(!entry)return;if(field==='workingSets')entry.workingSets=Math.min(12,Math.max(1,Math.round(Number(e.target.value)||3)));else if(field==='targetReps')entry.targetReps=e.target.value.slice(0,20);});
bind('routineEditorList','change',e=>{const field=e.target.dataset.routineField,index=Number(e.target.dataset.index),entry=routineDraft[index];if(!entry||!field)return;if(field==='exerciseId'){const id=e.target.value;if(id&&!routineDraft.some((item,itemIndex)=>itemIndex!==index&&item.exerciseId===id))entry.exerciseId=id;renderRoutineEditor();}else if(field==='workingSets'){entry.workingSets=Math.min(12,Math.max(1,Math.round(Number(e.target.value)||3)));e.target.value=String(entry.workingSets);}else if(field==='targetReps'){entry.targetReps=e.target.value.trim().slice(0,20);e.target.value=entry.targetReps;}});
bind('routineExerciseSelect','change',e=>{routineCompatExerciseId=e.target.value;});
bind('addRoutineExercise','click',()=>{if(routineCompatExerciseId){const id=routineCompatExerciseId;routineCompatExerciseId=null;if(id&&!routineDraft.some(entry=>exerciseCatalog.canonicalIdFor(entry.exerciseId)===exerciseCatalog.canonicalIdFor(id))){routineDraft.push({exerciseId:id,workingSets:3,targetReps:'8–10'});renderRoutineEditor();}return;}openRoutineExercisePicker();});
bind('saveRoutine','click',saveRoutine);bind('resetRoutine','click',resetRoutine);bind('cancelRoutineDialog','click',closeRoutineEditor);bind('closeRoutineDialog','click',closeRoutineEditor);bind('routineDialog','click',e=>{if(e.target===$('routineDialog'))closeRoutineEditor();});
bind('bodyweight','input',()=>{
  resetWeightDraft();
  if(currentWeightView()&&$('bodyweight').value)weightDraft=readingEditor.begin();
});
bind('bodyweight','invalid',()=>{
  $('weightMessage').textContent='Enter a positive weight with up to three decimal places.';
});
bind('weightForm','submit',e=>{
  e.preventDefault();
  const field=$('bodyweight');
  if(!field.value||!field.checkValidity())return;
  if(!currentWeightView()){
    $('weightMessage').textContent='Weigh-in not saved. '+readingError('stale');
    return;
  }
  weightDraft??=readingEditor.begin();
  const result=weightDraft.commit('save',field.value);
  if(result!=='saved'){
    $('weightMessage').textContent='Weigh-in not saved. '+readingError(result);
    field.focus({preventScroll:true});
    return;
  }
  weightDraft=null;
  field.value='';
  presentMeasurementChange('Weigh-in saved.');
});
bind('weightHistoryMore','click',()=>{allReadings=!allReadings;renderWeights();});
bind('weightEditCancel','click',closeReadingEditor);
bind('weightEditor','cancel',closeReadingEditor);
bind('weightUnitChoice','change',e=>{
  if(e.target.name!=='weightUnit')return;
  const unit=e.target.value;
  const dirty=$('bodyweight').value!==''||$('bodyweight').validity.badInput;
  const activeEdits=hasPendingEdits(active);
  const result=!currentWeightView()?'stale'
    :dirty||activeEdits||$('weightEditor').open?'draft':readingEditor.begin().commit('unit',unit);
  const error=$('weightUnitError');
  error.textContent='';
  if(result==='saved'){
    try{renderAll();}
    catch(cause){
      console.warn('Weight unit saved. Display could not refresh.',cause);
      // Never leave a live pounds control wired to a kilograms writer.
      if(active){
        try{renderActive();}
        catch(error){
          $('activeExercises').inert=true;
          $('setSaveFeedback').textContent='Unit saved. Reload before editing this workout.';
        }
      }
      try{renderSettings();renderWeights();}catch(error){console.warn('Reload to update units.',error);}
      error.textContent='Unit saved. Reload to refresh the display.';
    }
    return;
  }
  renderSettings();
  if(result==='draft')error.textContent=dirty?'Save or clear the weigh-in in Progress before changing units.':'Finish the current measurement edit before changing units.';
  else if(result!=='unchanged')error.textContent='Unit not saved. '+readingError(result);
});
function prepareUserExport(){return userExportApi.prepare({state,profile:{id:PROFILE.id,displayName:ACCOUNT.displayName,presentation:window.BigGainsAppearance?.presentation()||PRESENTATION},catalog:exerciseCatalog,appVersion:window.BIG_GAINS_ASSET_MANIFEST?.release,workoutLabel:completionWorkoutLabel,exportedAt:new Date().toISOString()});}
function openUserExportDialog(message=''){const dialog=$('userDataExportDialog');$('userDataExportStatus').textContent=message;dialog.showModal();requestAnimationFrame(()=>$('userDataExportTitle').focus({preventScroll:true}));}
function closeUserExportDialog(){$('userDataExportDialog').close();preparedUserExport=null;}
bind('exportMyData','click',async()=>{preparedUserExport=prepareUserExport();if(userExportApi.canShareFiles(preparedUserExport)){const result=await userExportApi.share(preparedUserExport);if(result.ok||result.reason==='cancelled')return;openUserExportDialog('Sharing was unavailable. Download either private file below.');return;}openUserExportDialog();});
bind('downloadCompletedSets','click',()=>{if(preparedUserExport&&userExportApi.download(preparedUserExport.csv))$('userDataExportStatus').textContent='Completed sets CSV downloaded.';});
bind('downloadPersonalData','click',()=>{if(preparedUserExport&&userExportApi.download(preparedUserExport.json))$('userDataExportStatus').textContent='Personal data JSON downloaded.';});
bind('closeUserDataExport','click',closeUserExportDialog);bind('userDataExportDialog','click',e=>{if(e.target===$('userDataExportDialog'))closeUserExportDialog();});
bind('exportData','click',()=>{const backup=statePersistenceApi.prepareExport(state),blob=new Blob([backup.json],{type:'application/json'}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=backup.filename;a.click();URL.revokeObjectURL(url);});
bind('importData','change',async e=>{
  const file=e.target.files[0];if(!file)return;
  const ownerState=state,ownerWorkout=active;
  let validated=false;
  try{
    const runtime=bigGainsAccounts.runtime;
    const identity=()=>JSON.stringify([ACCOUNT.accountId,PROFILE.id,ACCOUNT.storageKey,bigGainsAccounts.runtime.storageNamespace,bigGainsAccounts.runtime.authUserId,bigGainsAccounts.registry.loadActive().profileId]);
    const live=()=>JSON.stringify({...state,activeWorkout:active});
    const ownerIdentity=identity(),ownerLive=live(),ownerRaw=bigGainsStatePersistence.readRawOwnedState(ACCOUNT.storageKey);
    const ownerGeneration=window.BigGainsCloudSync?.status?.().lifecycleGeneration;
    const imported=JSON.parse(await file.text()),result=statePersistenceApi.validateImport(imported);
    if(!result.ok){
      if(result.reason==='profile-mismatch'){alert(`This backup belongs to ${result.profileName}, not ${ACCOUNT.displayName}. Switch profiles before restoring it.`);return;}
      throw new Error('Invalid backup');
    }
    validated=true;
    if(state!==ownerState||active!==ownerWorkout||bigGainsAccounts.runtime!==runtime||identity()!==ownerIdentity||live()!==ownerLive
      ||window.BigGainsCloudSync?.status?.().lifecycleGeneration!==ownerGeneration
      ||bigGainsStatePersistence.readRawOwnedState(ACCOUNT.storageKey)!==ownerRaw){alert('Your training changed while the backup was being read. Choose the backup again.');return;}
    const nextActive=result.state.activeWorkout||null;
    // Persist the candidate before changing any live state or timer ports.
    commitState(result.state,nextActive,{expectedRaw:ownerRaw});
    state=result.state;active=nextActive;
    // Even a backup with the same workout ID and deadline owns a new runtime.
    try{timerController.deactivate();}catch(error){console.warn('Backup restored. Timer cleanup failed.',error);}
    const today=todaysWorkout();selectedDay=(active&&active.type)||(today==='Rest'?PROFILE.capabilities.restFallbackWorkout:today);
    try{renderAll();}catch(error){
      console.warn('Backup restored; presentation failed.',error);
      try{timerController.reconcile();}catch(timerError){console.warn('Restored timer could not render.',timerError);}
    }
    alert('Backup restored for '+ACCOUNT.displayName+'.');
  }catch{alert(validated?'Backup could not be saved. Your existing training is unchanged.':'That file is not a valid Big Gains backup.');}
  finally{e.target.value='';}
});
window.addEventListener('beforeinstallprompt',e=>{e.preventDefault();deferredPrompt=e;$('installButton').classList.remove('hidden');});
bind('installButton','click',async()=>{if(!deferredPrompt)return;deferredPrompt.prompt();await deferredPrompt.userChoice;deferredPrompt=null;$('installButton').classList.add('hidden');});
function saveBackgroundState(){try{saveState();}catch(error){console.warn('Background save refused; retained training was not replaced.',error);}}
window.addEventListener('pagehide',saveBackgroundState);document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden')saveBackgroundState();});
// ./service-worker.js registration is owned by pwa-update.js, including late startup.
notesApi.initialize({state,saveState});
progressApi.initialize({getState:()=>state,getAnalyticsOptions:analyticsOptions,exercises:CATALOG_EXERCISES,analytics:analyticsApi,fmtDate,escapeHtml,formatSet:formatHistoricalSet,performanceSetCaption,workoutLabel:completionWorkoutLabel,openHistory,closeHistory,closeRoutineEditor});
retrospectiveApi.initialize();
document.addEventListener('big-gains-boot-authorized',renderAll);
function offerRecoveryDownload(raw){
  const button=document.createElement('button'),status=document.createElement('p');
  button.id='downloadRecoveryData';
  button.type='button';
  button.className='ghost';
  button.textContent='Download saved data for recovery';
  status.id='recoveryDownloadStatus';
  button.setAttribute('aria-describedby',status.id);
  // A click is not a consumption acknowledgement. Keep one immutable URL
  // for this recovery view, including repeated attempts. The document owns
  // it until a gate transition, retirement or normal document destruction.
  let url=null;
  function refresh(){
    const gate=window.BigGainsBootGate.status();
    const available=gate.state==='recovery'&&gate.reason==='local-state-unreadable'
      &&bigGainsStatePersistence.writerStatus()==='owned';
    button.hidden=status.hidden=!available;
    if(!available){
      status.textContent='';
      if(url!==null)URL.revokeObjectURL(url);
      url=null;
    }
    return available;
  }
  button.addEventListener('click',()=>{
    if(!refresh())return;
    try{
      if(url===null)url=URL.createObjectURL(new Blob([raw],{type:'application/json'}));
      const link=document.createElement('a');
      link.href=url;
      link.download=`big-gains-recovery-${PROFILE.id}.json`;
      link.click();
      status.textContent='Check Downloads or Files for the recovery file. If it is missing, try again.';
    }catch{
      status.textContent=url===null
        ?'We could not prepare the recovery file. Try again. Your saved data is unchanged.'
        :'We could not start the download. Try again. Your saved data is unchanged.';
    }
  });
  for(const event of ['big-gains-boot-concealed','big-gains-boot-authorized','big-gains-boot-recovery']){
    document.addEventListener(event,refresh);
  }
  window.addEventListener('pagehide',event=>{if(event.persisted)refresh();});
  $('bootShellDetail').parentElement.append(button,status);
  refresh();
}
function preparePersistence(){
  if(statePersistenceApi.status().writable)return true;
  const raw=statePersistenceApi.originalRaw();
  window.BigGainsBootGate.recover(raw===null
    ?'Saved training could not be read. Check site storage access and reload. The original data is unchanged.'
    :'Saved training could not be read safely. The original data is unchanged. Download it for recovery before making any changes.','local-state-unreadable');
  $('bootRetry')?.removeAttribute('hidden');
  if(raw!==null&&!$('downloadRecoveryData'))offerRecoveryDownload(raw);
  return false;
}
window.BigGainsAppRuntime=Object.freeze({initialized:true,profileId:PROFILE.id,preparePersistence,updateSafety:()=>{
  if(active||state.activeWorkout)return {safe:false,reason:'workout'};
  if(state.restTimerEndsAt||timerController.getStatus().deadline)return {safe:false,reason:'rest'};
  for(const account of bigGainsAccounts.registry.accounts){
    const snapshot=bigGainsStatePersistence.readProfileSnapshot(account.profileId);
    if(!snapshot.ok&&snapshot.reason!=='missing-local-profile')return {safe:false,reason:'storage'};
    if(snapshot.ok&&(!snapshot.value||snapshot.value.version!==5))return {safe:false,reason:'storage'};
    if(snapshot.value?.activeWorkout||snapshot.value?.restTimerEndsAt)return {safe:false,reason:'workout'};
  }
  return {safe:true,reason:null};
}});
if(!window.BigGainsSupabase?.configured)window.BigGainsBootGate?.authorize('local-config-unavailable');
else renderAll();
// The dialog resolves each move by stable identity against its original owner.
let reorderOwner = null;
let reorderDrag = null;
function reorderEntries() {
  if (!reorderOwner) return [];
  if (reorderOwner.kind === 'active') return active === reorderOwner.owner ? active.exercises.map(e => ({id:e.id,name:e.name})) : [];
  return routineDraft === reorderOwner.owner ? routineDraft.map(e => ({id:e.exerciseId,name:exerciseCatalog.getById(e.exerciseId)?.name || e.exerciseId})) : [];
}
function renderReorder(focusId, control='select') {
  const entries = reorderEntries();
  $('reorderList').innerHTML = entries.map((entry,index) => `<li data-reorder-id="${escapeHtml(entry.id)}"><button type="button" class="reorder-handle ghost compact" aria-label="Drag ${escapeHtml(entry.name)}" aria-describedby="reorderHelp">⠿</button><span><strong>${escapeHtml(entry.name)}</strong><small>Position ${index+1} of ${entries.length}</small></span><select aria-label="Move ${escapeHtml(entry.name)} to position">${entries.map((_,i)=>`<option value="${i}" ${i===index?'selected':''}>${i+1}</option>`).join('')}</select></li>`).join('');
  if(focusId) [...$('reorderList').children].find(row=>row.dataset.reorderId===focusId)?.querySelector(control)?.focus({preventScroll:true});
}
function openReorder(kind) {
  const owner = kind === 'active' ? active : routineDraft;
  if (!owner) return;
  reorderOwner = {kind,owner,trigger:$(kind==='active'?'reorderWorkout':'reorderRoutine')};
  $('reorderTitle').textContent = kind === 'active' ? 'Reorder workout' : 'Reorder routine draft';
  $('reorderAnnouncement').textContent = '';
  renderReorder();
  $('reorderDialog').showModal();
}
function moveReorder(id,to,control='select') {
  const entries = reorderEntries(), from = entries.findIndex(e=>e.id===id);
  if(from<0 || !Number.isInteger(to) || to<0 || to>=entries.length || from===to) return;
  if(reorderOwner.kind==='active'){
    if(!workoutSessionController.moveExercise(from,to)){
      renderReorder(id,control);
      $('reorderAnnouncement').textContent=$('setSaveFeedback').textContent||'Order not saved. Check the workout and try again.';
      return;
    }
  }
  else { const [entry]=routineDraft.splice(from,1);routineDraft.splice(to,0,entry);renderRoutineEditor(); }
  renderReorder(id,control);
  $('reorderAnnouncement').textContent = `${entries[from].name} moved to position ${to+1} of ${entries.length}.`;
}
bind('reorderWorkout','click',()=>openReorder('active'));
bind('reorderRoutine','click',()=>openReorder('routine'));
bind('closeReorder','click',()=>$('reorderDialog').close());
bind('reorderDialog','close',()=>{
  clearReorderDrag();
  const owner=reorderOwner;reorderOwner=null;
  owner?.trigger?.focus({preventScroll:true});
  if(owner?.kind==='active' && active===owner.owner) window.bigGainsTrainPosition?.requestRestore();
});
bind('reorderList','change',event=>{
  const row=event.target.closest('[data-reorder-id]');
  if(row && event.target.matches('select')) moveReorder(row.dataset.reorderId,Number(event.target.value));
});
function clearReorderDrag() {
  if(reorderDrag) cancelAnimationFrame(reorderDrag.frame);
  reorderDrag=null;
  $('reorderList').querySelectorAll('.is-dragging,.is-drop-target').forEach(row=>row.classList.remove('is-dragging','is-drop-target'));
}
function updateReorderTarget() {
  if(!reorderDrag) return;
  const rows=[...$('reorderList').children], box=$('reorderList').getBoundingClientRect();
  if(reorderDrag.y<box.top+45) $('reorderList').scrollTop-=8;
  else if(reorderDrag.y>box.bottom-45) $('reorderList').scrollTop+=8;
  const targetY=Math.max(box.top+1,Math.min(box.bottom-1,reorderDrag.y));
  const row=rows.find(row=>{const rect=row.getBoundingClientRect();return targetY>=rect.top && targetY<=rect.bottom;});
  if(row) reorderDrag.to=rows.indexOf(row);
  rows.forEach((row,i)=>row.classList.toggle('is-drop-target',i===reorderDrag.to));
  reorderDrag.frame=requestAnimationFrame(updateReorderTarget);
}
bind('reorderList','pointerdown',event=>{
  const handle=event.target.closest('.reorder-handle');
  if(!handle || event.button!==0 || reorderDrag) return;
  const row=handle.closest('[data-reorder-id]');
  handle.setPointerCapture(event.pointerId);
  reorderDrag={id:row.dataset.reorderId,to:[...row.parentNode.children].indexOf(row),y:event.clientY,pointerId:event.pointerId};
  row.classList.add('is-dragging');
  updateReorderTarget();
});
bind('reorderList','pointermove',event=>{if(reorderDrag && event.pointerId===reorderDrag.pointerId)reorderDrag.y=event.clientY;});
bind('reorderList','pointerup',event=>{
  if(!reorderDrag || event.pointerId!==reorderDrag.pointerId)return;
  const {id,to}=reorderDrag;clearReorderDrag();moveReorder(id,to,'button');
});
bind('reorderList','pointercancel',clearReorderDrag);
bind('reorderList','lostpointercapture',clearReorderDrag);
