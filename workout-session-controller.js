((scope) => {
  'use strict';

  function buildExercise({ definition, prescription = null, previousPerformance = null, createId }) {
    if (!definition || typeof definition.id !== 'string' || typeof createId !== 'function') {
      throw new TypeError('WorkoutSessionController exercise construction requires a catalog definition and ID generator.');
    }
    const prior = Array.isArray(previousPerformance?.workingSets) ? previousPerformance.workingSets : [];
    const working = prior[0] ? Number(prior[0].weight) || 0 : 0;
    const warmupWeight = working ? Math.round(working * .6 / 5) * 5 : 0;
    const workingSets = Number(prescription?.workingSets) || 3;
    const targetReps = typeof prescription?.targetReps === 'string' ? prescription.targetReps : '';
    const measurement = definition.measurement || null;
    const trackingModel = measurement?.trackingModel || 'load_reps';
    const usesLoad = ['load_reps', 'assistance_reps', 'load_duration', 'load_distance'].includes(trackingModel);
    const usesReps = ['load_reps', 'reps_only', 'assistance_reps'].includes(trackingModel);
    const usesDistance = ['distance_duration', 'load_distance', 'distance_only'].includes(trackingModel);
    const usesDuration = ['duration', 'distance_duration', 'load_duration'].includes(trackingModel);
    const seed = (priorSet, field, fallback = '') => {
      const value = priorSet?.[field];
      return value === '' || value == null || !Number.isFinite(Number(value)) ? fallback : Number(value);
    };
    const makeSet = (priorSet, warmup = false) => ({
      id: createId(),
      weight: usesLoad ? seed(priorSet, 'weight', warmup ? warmupWeight : working) : 0,
      reps: usesReps ? seed(priorSet, 'reps', warmup ? 10 : '') : 0,
      ...(usesDistance ? { distance: seed(priorSet, 'distance', '') } : {}),
      ...(usesDuration ? { duration: seed(priorSet, 'duration', '') } : {}),
      warmup,
      completed: false
    });
    const supportsWarmup = ['load_reps', 'assistance_reps'].includes(trackingModel);
    return {
      id: definition.id,
      name: definition.name,
      muscle: definition.muscle,
      equipment: definition.equipment,
      collapsed: true,
      ...(prescription ? {
        targetWorkingSets: workingSets,
        ...(targetReps ? { targetReps } : {})
      } : {}),
      sets: [
        ...(supportsWarmup ? [makeSet(null, true)] : []),
        ...Array.from({ length: workingSets }, (_, index) => makeSet(prior[index], false))
      ]
    };
  }

  function defaultLoadMode(exercise) {
    return exercise?.equipment === 'Bodyweight' ? 'bodyweight' : 'external';
  }

  function measurementFor(exercise, contract = null) {
    if (contract && typeof contract === 'object') return contract;
    if (typeof contract === 'string') return {
      trackingModel: 'load_reps',
      loadSemantics: { resistanceSemantics: contract === 'bodyweight' ? 'bodyweight_plus_external' : 'external' },
      ui: { loadMayBeZero: contract === 'bodyweight' }
    };
    return exercise?.measurement || {
      trackingModel: 'load_reps',
      loadSemantics: {
        resistanceSemantics: defaultLoadMode(exercise) === 'bodyweight' ? 'bodyweight_plus_external' : 'external'
      },
      ui: { loadMayBeZero: defaultLoadMode(exercise) === 'bodyweight' }
    };
  }

  // EKF-4.4/9.5: validation follows the canonical tracking model, never a per-set override.
  function isCompletableSet(exercise, set, contract = null) {
    const measurement = measurementFor(exercise, contract);
    const model = measurement?.trackingModel || 'load_reps';
    const reps = Number(set?.reps);
    const weight = Number(set?.weight);
    const distance = Number(set?.distance);
    const duration = Number(set?.duration ?? set?.durationSeconds);
    if (['load_reps', 'reps_only', 'assistance_reps'].includes(model) && (!Number.isFinite(reps) || reps <= 0)) return false;
    if (['load_reps', 'assistance_reps', 'load_duration', 'load_distance'].includes(model)) {
      if (!Number.isFinite(weight)) return false;
      const mayBeZero = measurement?.ui?.loadMayBeZero === true
        || ['bodyweight_plus_external', 'assistance'].includes(measurement?.loadSemantics?.resistanceSemantics);
      if (mayBeZero ? weight < 0 : weight <= 0) return false;
    }
    if (['distance_duration', 'load_distance', 'distance_only'].includes(model) && (!Number.isFinite(distance) || distance <= 0)) return false;
    if (['duration', 'distance_duration', 'load_duration'].includes(model) && (!Number.isFinite(duration) || duration <= 0)) return false;
    return true;
  }

  function incompleteWorking(exercise) {
    return (exercise?.sets || []).filter(set => !set.warmup).some(set => !set.completed);
  }

  function resolveActiveIndex(activeWorkout) {
    const preferred = activeWorkout.exercises.findIndex(exercise => exercise.id === activeWorkout.focusedExerciseId && incompleteWorking(exercise));
    const index = preferred >= 0 ? preferred : activeWorkout.exercises.findIndex(incompleteWorking);
    const focusChanged = index >= 0 && activeWorkout.focusedExerciseId !== activeWorkout.exercises[index].id;
    activeWorkout.focusedExerciseId = index >= 0 ? activeWorkout.exercises[index].id : null;
    if (focusChanged) activeWorkout.exercises[index].collapsed = false;
    return index;
  }

  function isCollapsed(exercise) {
    return exercise.collapsed !== false;
  }

  function openOnly(activeWorkout, index) {
    if (!activeWorkout?.exercises?.[index]) return false;
    activeWorkout.exercises.forEach((exercise, exerciseIndex) => {
      exercise.collapsed = exerciseIndex !== index;
    });
    activeWorkout.focusedExerciseId = activeWorkout.exercises[index].id;
    return true;
  }

  function toggleExerciseState(activeWorkout, index) {
    const exercise = activeWorkout?.exercises?.[index];
    if (!exercise) return false;
    if (!incompleteWorking(exercise)) {
      const expanding = isCollapsed(exercise);
      if (expanding) activeWorkout.exercises.forEach(item => { item.collapsed = true; });
      exercise.collapsed = !expanding;
    }
    else if (isCollapsed(exercise)) openOnly(activeWorkout, index);
    else exercise.collapsed = true;
    return true;
  }

  function moveExerciseState(activeWorkout, from, direction) {
    if (!activeWorkout?.exercises) return false;
    const to = Number.isInteger(direction) ? direction : direction === 'up' ? from - 1 : from + 1;
    if (!Number.isInteger(from) || from === to || from < 0 || from >= activeWorkout.exercises.length || to < 0 || to >= activeWorkout.exercises.length) return false;
    const [exercise] = activeWorkout.exercises.splice(from, 1);
    activeWorkout.exercises.splice(to, 0, exercise);
    return true;
  }

  function workingSetsComplete(exercise) {
    const working = (exercise?.sets || []).filter(set => !set.warmup);
    return working.length > 0 && working.every(set => set.completed);
  }

  function advanceAfterCompletion(activeWorkout, exerciseIndex) {
    const exercise = activeWorkout?.exercises?.[exerciseIndex];
    if (!workingSetsComplete(exercise)) return { advanced: false, nextIndex: -1 };
    exercise.collapsed = true;
    activeWorkout.focusedExerciseId = null;
    const nextIndex = resolveActiveIndex(activeWorkout);
    return { advanced: true, nextIndex };
  }

  function create({
    getState,
    getActiveWorkout,
    canResolveSession = () => true,
    setActiveWorkout,
    getSelectedDay,
    setSelectedDay,
    routineEngine,
    exerciseCatalog,
    resolveLoadMode = defaultLoadMode,
    resolveMeasurement = exercise => exerciseCatalog?.measurementFor?.(exercise) || exercise?.measurement || null,
    metricsForSet = null,
    derivePerformanceRecords = null,
    previousPerformance,
    estimate1RM,
    createId,
    persist,
    prepareExercise = ({ exercise }) => exercise,
    now = () => Date.now(),
    deactivateTimer = () => {},
    clearWorkoutTicker = () => {},
    setPetState = () => {},
    onRuntimeCleared = () => {},
    onPersistenceFailed = () => {},
    onSetFeedback = () => {},
    renderActiveSession = () => {},
    renderLoadedSession = () => {},
    renderActiveMutation = () => {},
    renderLibraryMutation = () => {},
    renderHero = () => {},
    enterWorkoutMode = () => {},
    acknowledgeTimerReady = () => {},
    startRestTimer = () => {},
    scheduleAfterCompletion = callback => callback(),
    advanceProgramSequence = () => null,
    onCompletionAdvanced = () => {},
    onCompleted = () => {},
    onDiscarded = () => {}
  }) {
    const requiredFunctions = [
      getState, getActiveWorkout, setActiveWorkout, getSelectedDay, setSelectedDay,
      previousPerformance, estimate1RM, createId, persist
    ];
    if (requiredFunctions.some(port => typeof port !== 'function')
      || !routineEngine || !exerciseCatalog || typeof exerciseCatalog.getById !== 'function') {
      throw new TypeError('WorkoutSessionController requires live state/session ports, routine and catalog APIs, analytics, IDs, and persistence.');
    }

    function observe(name, trainingMode = 'unknown') {
      try { scope.BigGainsTelemetry?.emit(name, { surface: 'train', training_mode: trainingMode }); } catch {}
    }

    function makeExercise(definition, prescription = null, context = {}) {
      const exercise = buildExercise({
        definition,
        prescription,
        previousPerformance: previousPerformance(definition.id),
        createId
      });
      return prepareExercise({
        exercise,
        definition,
        prescription,
        evidenceCutoff: getActiveWorkout()?.startedAt,
        ...context
      }) || exercise;
    }

    function begin(day, programOrigin = null) {
      setSelectedDay(day);
      const next = {
        id: createId(),
        type: day,
        startedAt: new Date(now()).toISOString(),
        exercises: [],
        ...(programOrigin ? { programOrigin } : {})
      };
      setActiveWorkout(next);
      return next;
    }

    function appendRoutine(day) {
      const current = getActiveWorkout();
      if (!current) return 0;
      const before = current.exercises.length;
      routineEngine.getRoutine(day).forEach(id => {
        const definition = exerciseCatalog.getById(id);
        if (definition && !current.exercises.some(exercise => exercise.id === definition.id)) {
          current.exercises.push(makeExercise(definition, routineEngine.getPrescription(day, id), { source: 'saved_routine', day }));
        }
      });
      return current.exercises.length - before;
    }

    let completionGeneration = 0;

    function persistActiveMutation() {
      completionGeneration++;
      persist();
      renderHero();
    }

    function focusExercise(index) {
      const current = getActiveWorkout();
      const exercise = current?.exercises?.[index];
      if (!exercise) return false;
      completionGeneration++;
      current.focusedExerciseId = exercise.id;
      exercise.collapsed = false;
      return true;
    }

    function clearRuntime(hideActive = true) {
      setActiveWorkout(null);
      getState().restTimerEndsAt = null;
      clearWorkoutTicker();
      deactivateTimer();
      setPetState(null);
      onRuntimeCleared({ hideActive });
    }

    function clearCommittedRuntime(hideActive = true) {
      // The saved profile already has no active session. Presentation or
      // timer cleanup errors cannot turn that durable success into a failure.
      for (const cleanup of [clearWorkoutTicker, deactivateTimer, () => setPetState(null), () => onRuntimeCleared({ hideActive })]) {
        try { cleanup(); } catch (error) { console.warn('Workout committed; runtime cleanup failed.', error); }
      }
    }

    function start(day = getSelectedDay(), { loadRoutine: shouldLoad = true, scroll = true } = {}) {
      if (getActiveWorkout()) return resume(scroll);
      begin(day);
      if (shouldLoad) appendRoutine(day);
      persistActiveMutation();
      observe('workout_started', 'freeform');
      renderActiveSession(scroll);
      return getActiveWorkout();
    }

    function startProgram(materialization, { scroll = true } = {}) {
      if (getActiveWorkout()) return resume(scroll);
      const routineVersion = materialization?.routineVersion;
      const programOrigin = materialization?.programOrigin;
      const day = routineVersion?.source?.routineType;
      const prescriptions = Array.isArray(routineVersion?.exercises) ? routineVersion.exercises : [];
      const definitions = prescriptions.map(prescription => exerciseCatalog.getById(prescription.exerciseId));
      if (!programOrigin || typeof day !== 'string' || !day || !prescriptions.length
        || definitions.some(definition => !definition)) {
        throw new Error('A Program session requires one complete pinned Routine materialization.');
      }
      const current = begin(day, programOrigin);
      definitions.forEach((definition, index) => {
        current.exercises.push(makeExercise(definition, prescriptions[index], {
          source: 'program_routine',
          day,
          programOrigin
        }));
      });
      persistActiveMutation();
      observe('workout_started', 'program');
      renderActiveSession(scroll);
      return current;
    }

    function resume(scroll = true, { enterMode = true } = {}) {
      const current = getActiveWorkout();
      if (!current) return null;
      renderActiveSession(scroll);
      if (enterMode) enterWorkoutMode();
      return current;
    }

    function replace(day = getSelectedDay(), { loadRoutine: shouldLoad = true, scroll = true } = {}) {
      if (!getActiveWorkout()) return start(day, { loadRoutine: shouldLoad, scroll });
      const previous = getActiveWorkout(), previousDay = getSelectedDay(), state = getState(), previousDeadline = state.restTimerEndsAt;
      let replacement;
      try {
        replacement = begin(day);
        if (shouldLoad) appendRoutine(day);
        state.restTimerEndsAt = null;
        if (persist()?.committed !== true) throw new Error('Replacement was not committed.');
      } catch (error) {
        setActiveWorkout(previous);
        setSelectedDay(previousDay);
        state.restTimerEndsAt = previousDeadline;
        onPersistenceFailed(error);
        return false;
      }
      clearCommittedRuntime(false);
      renderHero();
      renderActiveSession(scroll);
      return replacement;
    }

    function loadRoutine(day = getSelectedDay(), { scroll = true } = {}) {
      if (!getActiveWorkout()) return start(day, { loadRoutine: true, scroll });
      appendRoutine(day);
      persistActiveMutation();
      renderLoadedSession(scroll);
      return getActiveWorkout();
    }

    function repairEmpty(session = getActiveWorkout(), { scroll = false } = {}) {
      const current = getActiveWorkout();
      if (session !== current || !session || !Array.isArray(session.exercises)
        || session.exercises.length || !routineEngine.hasRoutine(session.type)) return false;
      const added = appendRoutine(session.type);
      if (!added) return false;
      persistActiveMutation();
      renderLoadedSession(scroll);
      return true;
    }

    function addExercise(id, { scroll = true } = {}) {
      const definition = exerciseCatalog.getById(id);
      if (!definition) return getActiveWorkout();
      const created = !getActiveWorkout();
      if (created) begin(getSelectedDay());
      const current = getActiveWorkout();
      if (current.exercises.some(exercise => exercise.id === id)) return current;
      current.exercises.push(makeExercise(definition, null, { source: 'current_workout', day: current.type }));
      persistActiveMutation();
      if (created) renderActiveSession(scroll);
      else renderLoadedSession(scroll);
      return current;
    }

    function moveExercise(from, direction) {
      if (!moveExerciseState(getActiveWorkout(), from, direction)) return false;
      persistActiveMutation();
      renderActiveMutation();
      return true;
    }

    function toggleExercise(index) {
      if (!toggleExerciseState(getActiveWorkout(), index)) return false;
      persistActiveMutation();
      renderActiveMutation();
      return true;
    }

    function removeExercise(index, { confirmed = false } = {}) {
      const current = getActiveWorkout();
      const exercise = current?.exercises?.[index];
      if (!exercise) return { removed: false, confirmationRequired: false };
      if (exercise.sets?.some(setHasEnteredData) && !confirmed) {
        return { removed: false, confirmationRequired: true, exerciseId: exercise.id || null };
      }
      current.exercises.splice(index, 1);
      persistActiveMutation();
      renderActiveMutation();
      renderLibraryMutation();
      return { removed: true, confirmationRequired: false, exerciseId: exercise.id || null };
    }

    function requiresExerciseSwapConfirmation(index) {
      const exercise = getActiveWorkout()?.exercises?.[index];
      return Boolean(exercise?.sets?.some(setHasEnteredData));
    }

    function swapExercise(index, id, { confirmed = false } = {}) {
      const current = getActiveWorkout();
      const exercise = current?.exercises?.[index];
      const definition = exerciseCatalog.getById(id);
      if (!exercise || !definition || !canResolveSession()) return { swapped: false, confirmationRequired: false };
      const requestedCanonicalId = exerciseCatalog.canonicalIdFor(definition.id);
      const duplicate = current.exercises.some((item, itemIndex) => itemIndex !== index
        && exerciseCatalog.canonicalIdFor(item.id) === requestedCanonicalId);
      if (duplicate || exerciseCatalog.canonicalIdFor(exercise.id) === requestedCanonicalId) {
        return { swapped: false, confirmationRequired: false, duplicate };
      }
      if (requiresExerciseSwapConfirmation(index) && !confirmed) {
        return { swapped: false, confirmationRequired: true, exerciseId: exercise.id || null };
      }
      const workingSets = Math.max(1, exercise.sets?.filter(set => !set.warmup).length || Number(exercise.targetWorkingSets) || 3);
      const replacement = buildExercise({ definition, createId, prescription: {
        workingSets, ...(exercise.targetReps && ['load_reps', 'assistance_reps', 'reps_only'].includes(definition.measurement?.trackingModel) ? { targetReps: exercise.targetReps } : {})
      } });
      replacement.sets.forEach(set => { if (set.warmup) set.reps = ''; });
      // Unit preference belongs to this slot; loads/sets and guidance do not transfer.
      if (['lb', 'kg'].includes(exercise.displayUnitOverride)) replacement.displayUnitOverride = exercise.displayUnitOverride;
      replacement.collapsed = exercise.collapsed;
      current.exercises.splice(index, 1, replacement);
      if (current.focusedExerciseId === exercise.id) current.focusedExerciseId = replacement.id;
      persistActiveMutation();
      renderActiveMutation();
      renderLibraryMutation();
      observe('exercise_swapped');
      return { swapped: true, confirmationRequired: false, exerciseId: replacement.id, replacedExerciseId: exercise.id };
    }

    function addSet(exerciseIndex) {
      const exercise = getActiveWorkout()?.exercises?.[exerciseIndex];
      if (!exercise) return null;
      const working = exercise.sets.filter(set => !set.warmup);
      const recent = working.at(-1);
      const valid = value => value !== '' && Number.isFinite(Number(value)) && Number(value) >= 0;
      focusExercise(exerciseIndex);
      acknowledgeTimerReady();
      const set = {
        id: createId(),
        weight: valid(recent?.weight) ? Number(recent.weight) : '',
        reps: valid(recent?.reps) ? Number(recent.reps) : '',
        ...(Object.hasOwn(recent || {}, 'distance') ? { distance: valid(recent.distance) ? Number(recent.distance) : '' } : {}),
        ...(Object.hasOwn(recent || {}, 'duration') ? { duration: valid(recent.duration) ? Number(recent.duration) : '' } : {}),
        warmup: false,
        completed: false
      };
      exercise.sets.push(set);
      persistActiveMutation();
      renderActiveMutation();
      return set;
    }

    // Session-only addition: never read or write Routine/Program prescription.
    function addWarmupSet(exerciseIndex) {
      const exercise = getActiveWorkout()?.exercises?.[exerciseIndex];
      if (!exercise || !['load_reps', 'assistance_reps'].includes(measurementFor(exercise, resolveMeasurement(exercise)).trackingModel)) return null;
      const previous = exercise.sets.filter(set => set.warmup).at(-1);
      const copy = value => value !== '' && value != null && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : '';
      const set = { id: createId(), weight: copy(previous?.weight), reps: copy(previous?.reps), warmup: true, completed: false };
      const lastWarmup = exercise.sets.findLastIndex(item => item.warmup);
      exercise.sets.splice(lastWarmup + 1, 0, set);
      focusExercise(exerciseIndex);
      acknowledgeTimerReady();
      persistActiveMutation();
      renderActiveMutation();
      return set;
    }

    function setHasEnteredData(set) {
      return set?.completed === true || ['weight', 'reps', 'distance', 'duration', 'durationSeconds']
        .some(field => set?.[field] !== '' && set?.[field] != null && Number(set[field]) !== 0);
    }

    function removeSet(exerciseIndex, setIndex, { confirmed = false } = {}) {
      const current = getActiveWorkout();
      const exercise = current?.exercises?.[exerciseIndex];
      const set = exercise?.sets?.[setIndex];
      if (!set) return { removed: false, confirmationRequired: false };
      if (setHasEnteredData(set) && !confirmed) return { removed: false, confirmationRequired: true, setId: set.id || null };
      exercise.sets.splice(setIndex, 1);
      resolveActiveIndex(current);
      acknowledgeTimerReady();
      persistActiveMutation();
      renderActiveMutation();
      return { removed: true, confirmationRequired: false, setId: set.id || null };
    }

    function updateSet(exerciseIndex, setIndex, field, value) {
      const set = getActiveWorkout()?.exercises?.[exerciseIndex]?.sets?.[setIndex];
      if (!set) return false;
      focusExercise(exerciseIndex);
      acknowledgeTimerReady();
      set[field] = value === '' ? '' : Number(value);
      persistActiveMutation();
      return true;
    }

    function adjustSet(exerciseIndex, setIndex, field, adjustment) {
      const set = getActiveWorkout()?.exercises?.[exerciseIndex]?.sets?.[setIndex];
      if (!set) return false;
      focusExercise(exerciseIndex);
      acknowledgeTimerReady();
      set[field] = Math.max(0, (Number(set[field]) || 0) + Number(adjustment));
      persistActiveMutation();
      renderActiveMutation();
      return true;
    }

    function setFeedback(message, options) {
      try { onSetFeedback(message, options); }
      catch (error) { console.warn('Set feedback unavailable.', error); }
    }

    // The synchronous profile writer reads the live session. Keep a field-level
    // undo log so a refusal cannot replace the workout or discard other edits.
    function commitSetMutation(fields, change, failure, retry = 'Check device storage and try again.') {
      const previous = fields.map(([target, key]) => ({ target, key, present: Object.hasOwn(target, key), value: target[key] }));
      try {
        // The profile writer enforces ownership and recovery. Local logging
        // remains available without the optional backup client.
        change();
        if (persist()?.committed !== true) throw new Error('Set change was not committed.');
      } catch (error) {
        for (const { target, key, present, value } of previous) {
          if (present) target[key] = value;
          else delete target[key];
        }
        const protectedSave = String(error?.code).startsWith('local-');
        setFeedback(failure + (protectedSave
          ? ' Reopen your saved workout after recovery or close the other tab.'
          : ' ' + retry));
        return false;
      }
      return true;
    }

    function afterSetCommit(effect) {
      try { effect(); }
      catch (error) {
        console.warn('Set saved; follow-up failed.', error);
        setFeedback('Set change saved. Reopen the workout to refresh the display.', { checkControls: effect === renderActiveMutation });
      }
    }

    function toggleSetCompleted(exerciseIndex, setIndex) {
      const current = getActiveWorkout();
      const exercise = current?.exercises?.[exerciseIndex];
      const set = exercise?.sets?.[setIndex];
      if (!set) return false;
      const measurement = resolveMeasurement(exercise);
      if (!isCompletableSet(exercise, set, measurement || resolveLoadMode(exercise))) return false;
      const completing = !set.completed;
      const usesLoad = ['load_reps', 'assistance_reps', 'load_duration', 'load_distance'].includes(measurement?.trackingModel || 'load_reps');
      const normalizeBlank = !usesLoad || ['bodyweight_plus_external', 'assistance'].includes(measurement?.loadSemantics?.resistanceSemantics);
      const generation = ++completionGeneration;
      const committed = commitSetMutation([
        [current, 'focusedExerciseId'], [exercise, 'collapsed'], [set, 'weight'], [set, 'completed']
      ], () => {
        current.focusedExerciseId = exercise.id;
        exercise.collapsed = false;
        if (completing && normalizeBlank && (set.weight === '' || set.weight == null)) set.weight = 0;
        set.completed = completing;
      }, completing ? 'Set not saved.' : 'Undo not saved. Set is still complete.');
      if (!committed) return false;

      setFeedback('');
      afterSetCommit(acknowledgeTimerReady);
      afterSetCommit(renderHero);
      afterSetCommit(renderActiveMutation);
      if (!completing) return true;

      let restFailed = false;
      afterSetCommit(() => {
        restFailed = startRestTimer(exerciseIndex) === false;
        if (restFailed) setFeedback('Set saved. New rest timer could not start. Time this rest manually.');
      });
      const ownerId = current.id, exerciseId = exercise.id, setId = set.id;
      afterSetCommit(() => scheduleAfterCompletion(() => {
        const live = getActiveWorkout();
        if (generation !== completionGeneration || live !== current || live.id !== ownerId
          || live.focusedExerciseId !== exerciseId || exercise.collapsed
          || live.exercises?.[exerciseIndex] !== exercise || exercise.id !== exerciseId
          || exercise.sets?.[setIndex] !== set || set.id !== setId || !set.completed) return;
        completionGeneration++;
        if (!workingSetsComplete(exercise)) return;
        // Advancement owns only presentation state, never the accepted set or rest.
        let result;
        const fields = [[live, 'focusedExerciseId'], ...live.exercises.map(item => [item, 'collapsed'])];
        if (!commitSetMutation(fields, () => { result = advanceAfterCompletion(live, exerciseIndex); },
          restFailed ? 'Set saved. Time this rest manually. Exercise position not saved.' : 'Set saved. Exercise position not saved.',
          'Open the next exercise manually.')) return;
        const advancedGeneration = completionGeneration;
        const isCurrent = () => completionGeneration === advancedGeneration && getActiveWorkout() === live;
        afterSetCommit(renderHero);
        afterSetCommit(renderActiveMutation);
        afterSetCommit(() => onCompletionAdvanced(result, isCurrent));
      }));
      return true;
    }

    function complete() {
      const current = getActiveWorkout();
      if (!current || !canResolveSession()) return false;
      const completed = current.exercises
        .map(({ displayUnitOverride: ignoredExerciseUnit, ...exercise }) => ({ ...exercise, sets: exercise.sets.filter(set => set.completed) }))
        .filter(exercise => exercise.sets.length);
      if (!completed.length) return false;
      const completedAt = new Date(now()).toISOString();
      const durationSeconds = Math.floor((now() - new Date(current.startedAt)) / 1000);
      const { displayUnitOverride: ignoredDisplayUnitOverride, ...completedWorkout } = current;
      const workout = { ...completedWorkout, completedAt, durationSeconds, exercises: completed };
      const state = getState();
      // Never prepend a second completed identity or silently replace its facts.
      if (state.workouts.some(item => item.id === current.id)) {
        onPersistenceFailed();
        return false;
      }
      const previous = {
        workouts: state.workouts,
        prs: state.prs,
        programCapture: state.programCapture,
        restTimerEndsAt: state.restTimerEndsAt
      };
      let nextPrs = { ...state.prs };
      let nextWorkouts = [workout, ...state.workouts];
      let newPRs = 0;
      if (typeof derivePerformanceRecords === 'function') {
        const derived = derivePerformanceRecords(nextWorkouts);
        nextPrs = { ...derived.records };
        newPRs = Number(derived.workoutRecordCounts[workout.id] || 0);
        workout.prs = newPRs;
      } else {
        completed.forEach(exercise => exercise.sets.filter(set => !set.warmup).forEach(set => {
          const interpreted = typeof metricsForSet === 'function' ? metricsForSet(exercise, set) : null;
          const score = interpreted ? interpreted.estimated1RM : estimate1RM(Number(set.weight), Number(set.reps));
          if (score === null) return;
          if (score > ((nextPrs[exercise.id] && nextPrs[exercise.id].estimated1RM) || 0)) {
            nextPrs[exercise.id] = {
              exercise: exercise.name,
              estimated1RM: score,
              weight: Number(set.weight),
              reps: Number(set.reps),
              date: completedAt,
              ...(interpreted?.formulaId ? { formulaId: interpreted.formulaId, formulaVersion: interpreted.formulaVersion, e1rmLoadBasis: interpreted.e1rm?.loadBasis } : {})
            };
            newPRs += 1;
          }
        }));
        workout.prs = newPRs;
      }
      const savedWorkout = nextWorkouts.find(item => item.id === workout.id) || workout;
      let sequenceResult = null;
      try {
        sequenceResult = advanceProgramSequence({ activeWorkout: current, completedWorkout: savedWorkout, completedAt });
        state.workouts = nextWorkouts;
        state.prs = nextPrs;
        if (sequenceResult?.capture) state.programCapture = sequenceResult.capture;
        // Stage only the data. Timer, ticker, focus and controls remain usable
        // until the single profile snapshot has committed.
        setActiveWorkout(null);
        state.restTimerEndsAt = null;
        if (persist()?.committed !== true) throw new Error('Workout was not committed.');
      } catch (error) {
        state.workouts = previous.workouts;
        state.prs = previous.prs;
        state.programCapture = previous.programCapture;
        state.restTimerEndsAt = previous.restTimerEndsAt;
        setActiveWorkout(current);
        renderHero();
        renderActiveMutation();
        onPersistenceFailed(error);
        return false;
      }
      clearCommittedRuntime();
      observe('workout_completed', current.programOrigin ? 'program' : 'freeform');
      try { onCompleted({ workout: savedWorkout, newPRs }); }
      catch (error) { console.warn('Workout committed; completion presentation failed.', error); }
      return true;
    }

    function discard() {
      const current = getActiveWorkout();
      if (!current || !canResolveSession()) return false;
      const state = getState(), previousDeadline = state.restTimerEndsAt;
      try {
        setActiveWorkout(null);
        state.restTimerEndsAt = null;
        if (persist()?.committed !== true) throw new Error('Discard was not committed.');
      } catch (error) {
        setActiveWorkout(current);
        state.restTimerEndsAt = previousDeadline;
        onPersistenceFailed(error);
        return false;
      }
      clearCommittedRuntime();
      try { onDiscarded(); }
      catch (error) { console.warn('Discard committed; presentation failed.', error); }
      return true;
    }

    return Object.freeze({
      start,
      startProgram,
      resume,
      replace,
      loadRoutine,
      repairEmpty,
      addExercise,
      focusExercise,
      moveExercise,
      toggleExercise,
      requiresExerciseSwapConfirmation,
      swapExercise,
      removeExercise,
      addSet,
      addWarmupSet,
      removeSet,
      updateSet,
      adjustSet,
      toggleSetCompleted,
      complete,
      discard
    });
  }

  const api = Object.freeze({
    buildExercise,
    isCompletableSet,
    moveExercise: moveExerciseState,
    toggleExercise: toggleExerciseState,
    advanceAfterCompletion,
    create
  });
  Object.defineProperty(scope, 'BigGainsWorkoutSessionController', { value: api, enumerable: true });
  Object.defineProperty(scope, 'bigGainsWorkoutSessionController', { value: api, enumerable: true });
})(window);
