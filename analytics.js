((scope) => {
  'use strict';

  const DAY_MS = 24 * 60 * 60 * 1000;
  const list = value => Array.isArray(value) ? value : [];
  // Preserve recorded numeric strings, including an explicit zero. Missing fields,
  // blanks and non-numeric JSON values must never acquire a measurement via Number().
  function recordedNumber(value) {
    if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }

  function recordedField(set, field, measurement) {
    const raw = field.name === 'duration' ? set?.duration ?? set?.durationSeconds : set?.[field.name];
    const value = recordedNumber(raw);
    // Train permits an explicitly stored zero for added load or assistance.
    const zeroLoad = field.name === 'weight'
      && ['bodyweight_plus_external', 'assistance'].includes(measurement?.loadSemantics?.resistanceSemantics);
    return value === 0 && !field.mayBeZero && !zeroLoad ? null : value;
  }

  const number = value => recordedNumber(value) ?? 0;
  const positive = value => recordedNumber(value) || null;
  const timestamp = value => {
    if (value == null || typeof value === 'boolean') return null;
    const parsed = new Date(value).getTime();
    return Number.isFinite(parsed) ? parsed : null;
  };
  const catalog = () => scope.BigGainsExerciseCatalog || scope.bigGainsExerciseCatalog || null;

  function compareReadings(a, b) {
    // Match cloud-shadow's recovery order when two dates coincide. No
    // insertion order survives remote reconstruction of content identities.
    return timestamp(b.date) - timestamp(a.date) || Number(b.weight) - Number(a.weight);
  }
  const profileBodyweight = weights => {
    const entries = list(weights).filter(item => positive(item?.weight) !== null);
    const dated = entries.filter(entry => timestamp(entry.date) !== null);
    const latest = dated.reduce((best, entry) => !best || compareReadings(entry,best) < 0 ? entry : best, null);
    return positive((latest || entries[0])?.weight);
  };
  const bodyweightFrom = options => positive(options?.bodyweight);

  function bodyweightAt(weights, at) {
    const cutoff = timestamp(at);
    if (cutoff === null) return null;
    let winner = null;
    let winnerTime = -Infinity;
    list(weights).forEach(entry => {
      const measuredAt = timestamp(entry?.date);
      const weight = positive(entry?.weight);
        if (measuredAt === null || weight === null || measuredAt > cutoff || measuredAt < winnerTime) return;
        if (measuredAt === winnerTime && weight <= winner) return;
      winner = weight;
      winnerTime = measuredAt;
    });
    return winner;
  }

  function optionsForWorkout(workout, options = {}) {
    if (timestamp(workout?.completedAt) === null || !Array.isArray(options.weights)) return options;
    return { ...options, bodyweight: bodyweightAt(options.weights, workout.completedAt) };
  }

  function estimate1RM(weight, reps) {
    const safeWeight = positive(weight);
    const safeReps = positive(reps);
    return safeWeight !== null && safeReps !== null ? Math.round(safeWeight * (1 + safeReps / 30)) : null;
  }

  function isWorkingSet(set) {
    return Boolean(set) && typeof set === 'object' && set.completed === true && set.warmup !== true;
  }

  function workingSets(source) {
    const sets = Array.isArray(source) ? source : source?.sets;
    return list(sets).filter(isWorkingSet);
  }

  function definitionFor(exercise) {
    return catalog()?.definitionFor?.(exercise) || null;
  }

  function fallbackMeasurement(exercise, options = {}) {
    return {
      trackingModel: 'load_reps',
      loadSemantics: { loadBasis: 'unknown', resistanceSemantics: 'unknown' },
      repSemantics: 'unknown',
      laterality: 'not_applicable',
      bodyweightModel: null,
      analytics: { e1rmPermitted: false, e1rmLoadBasis: null },
      contentRevision: null,
      canonicalExerciseId: null
    };
  }

  function measurementFor(exercise, options = {}) {
    if (options.measurement) return options.measurement;
    const supplied = typeof options.measurementFor === 'function' ? options.measurementFor(exercise) : null;
    if (supplied) return supplied;
    return definitionFor(exercise)?.measurement || fallbackMeasurement(exercise, options);
  }

  function loadModeFor(exercise, options = {}) {
    const resistance = measurementFor(exercise, options)?.loadSemantics?.resistanceSemantics;
    return ['bodyweight_only', 'bodyweight_plus_external'].includes(resistance) ? 'bodyweight' : 'external';
  }

  function repEventCount(measurement, enteredReps, set) {
    if (enteredReps === null || ['not_applicable', 'unknown'].includes(measurement.repSemantics)) return null;
    if (measurement.repSemantics !== 'reps_per_side') return enteredReps;
    return enteredReps * (positive(set?.sideCount) || 2);
  }

  function loadUnitsPerEvent(measurement) {
    const explicit = positive(measurement.loadUnitsPerEvent);
    if (explicit !== null) return explicit;
    const basis = measurement.loadSemantics?.loadBasis;
    if (basis === 'total') return 1;
    if (!['per_hand', 'per_side'].includes(basis)) return null;
    if (measurement.repSemantics === 'bilateral_cycle' && ['bilateral', 'independent_bilateral'].includes(measurement.laterality)) return 2;
    if (['unilateral', 'alternating'].includes(measurement.laterality)) return 1;
    return null;
  }

  function workloadFamilyFor(exercise, options = {}) {
    const measurement = measurementFor(exercise, options);
    const resistance = measurement.loadSemantics?.resistanceSemantics;
    if (!['load_reps', 'assistance_reps'].includes(measurement.trackingModel)
      || ['not_applicable', 'unknown'].includes(measurement.repSemantics)
      || loadUnitsPerEvent(measurement) === null) return null;
    if (resistance === 'machine_indicated') return 'machine_indicated';
    if (['bodyweight_plus_external', 'assistance'].includes(resistance) && measurement.bodyweightModel === 'full_system') return 'modeled_system_load';
    if (resistance === 'external') return 'external_load';
    return null;
  }

  function e1rmFor({ measurement, set, enteredLoad, enteredReps, combinedExternalLoad, effectiveSystemLoad }) {
    const rule = measurement.analytics || {};
    if (!rule.e1rmPermitted || !isWorkingSet(set) || !Number.isInteger(enteredReps) || enteredReps < 1 || enteredReps > 12) return null;
    const values = { entered_load: enteredLoad, combined_external_load: combinedExternalLoad, effective_system_load: effectiveSystemLoad };
    const value = values[rule.e1rmLoadBasis];
    if (!Number.isFinite(value) || value <= 0) return null;
    return {
      value: estimate1RM(value, enteredReps), formulaId: 'epley', formulaVersion: 1,
      canonicalExerciseId: measurement.canonicalExerciseId || null,
      contentRevision: measurement.contentRevision ?? null,
      loadBasis: rule.e1rmLoadBasis,
      quality: rule.e1rmLoadBasis === 'effective_system_load' ? 'modeled' : 'exact_arithmetic'
    };
  }

  // Read each quantity independently. A partial set can still report a distance
  // or rep count, without becoming a complete performance or a record candidate.
  function recordedMeasurements(set, measurement) {
    const model = measurement.trackingModel;
    const hasLoad = ['load_reps', 'assistance_reps', 'load_duration', 'load_distance'].includes(model);
    const hasReps = ['load_reps', 'reps_only', 'assistance_reps'].includes(model);
    const hasTime = ['duration', 'load_duration', 'distance_duration'].includes(model);
    const hasDistance = ['distance_only', 'load_distance', 'distance_duration'].includes(model);
    const enteredLoad = hasLoad ? recordedField(set, { name: 'weight', mayBeZero: measurement.ui?.loadMayBeZero }, measurement) : null;
    const enteredReps = hasReps ? recordedField(set, { name: 'reps' }) : null;
    const duration = hasTime ? recordedField(set, { name: 'duration' }) : null;
    const distance = hasDistance ? recordedField(set, { name: 'distance' }) : null;
    const measurementsRecorded = (hasLoad || hasReps || hasTime || hasDistance)
      && measurement.loadSemantics?.resistanceSemantics !== 'unknown'
      && (!hasLoad || enteredLoad !== null) && (!hasReps || enteredReps !== null)
      && (!hasTime || duration !== null) && (!hasDistance || distance !== null);
    return { enteredLoad, enteredReps, duration, distance, measurementsRecorded };
  }

  function hasRecordedMeasurements(exercise, set, options = {}) {
    return recordedMeasurements(set, measurementFor(exercise, options)).measurementsRecorded;
  }

  // EKF-4.2/4.3/4.13: interpret entered schema-v5 facts without mutating them.
  function metricsForSet(set, options = {}) {
    if (!set) return null;
    const exercise = options.exercise || null;
    const measurement = measurementFor(exercise, options);
    const { enteredLoad, enteredReps, duration, distance, measurementsRecorded } = recordedMeasurements(set, measurement);
    const events = repEventCount(measurement, enteredReps, set);
    const loadUnits = loadUnitsPerEvent(measurement);
    const resistance = measurement.loadSemantics?.resistanceSemantics;
    const model = measurement.trackingModel;
    const combined = enteredLoad !== null && loadUnits !== null ? enteredLoad * loadUnits : null;
    const combinedExternalLoad = ['external', 'bodyweight_plus_external'].includes(resistance) ? combined : null;
    const combinedIndicatedLoad = resistance === 'machine_indicated' ? combined : null;
    const bodyweight = bodyweightFrom(options);
    const effectiveSystemLoad = measurement.bodyweightModel === 'full_system' && bodyweight !== null
      ? resistance === 'bodyweight_plus_external' && enteredLoad !== null ? bodyweight + enteredLoad
        : resistance === 'assistance' && enteredLoad !== null ? Math.max(bodyweight - enteredLoad, 0)
          : resistance === 'bodyweight_only' ? bodyweight : null
      : null;
    const repVolumeEligible = measurementsRecorded && ['load_reps', 'assistance_reps'].includes(model) && events !== null;
    const externalLoadVolume = repVolumeEligible && combinedExternalLoad !== null ? combinedExternalLoad * events : null;
    const indicatedLoadVolume = repVolumeEligible && combinedIndicatedLoad !== null ? combinedIndicatedLoad * events : null;
    const effectiveSystemLoadVolume = repVolumeEligible && effectiveSystemLoad !== null ? effectiveSystemLoad * events : null;
    const externalLoadDistance = model === 'load_distance' && distance !== null && combinedExternalLoad !== null ? combinedExternalLoad * distance : null;
    const indicatedLoadDistance = model === 'load_distance' && distance !== null && combinedIndicatedLoad !== null ? combinedIndicatedLoad * distance : null;
    const e1rm = measurementsRecorded ? e1rmFor({ measurement, set, enteredLoad, enteredReps, combinedExternalLoad, effectiveSystemLoad }) : null;
    const requiresBodyweightContext = ['bodyweight_plus_external', 'assistance'].includes(resistance);
    const volumeKind = resistance === 'machine_indicated' && indicatedLoadVolume !== null ? 'indicated_load'
      : requiresBodyweightContext ? (effectiveSystemLoadVolume !== null ? 'modeled_system_load' : null)
        : externalLoadVolume !== null ? 'external_load' : null;
    const volume = volumeKind === 'indicated_load' ? indicatedLoadVolume
      : volumeKind === 'modeled_system_load' ? effectiveSystemLoadVolume
        : volumeKind === 'external_load' ? externalLoadVolume : null;
    const effectiveLoad = requiresBodyweightContext
      ? effectiveSystemLoad
      : effectiveSystemLoad ?? combinedExternalLoad ?? combinedIndicatedLoad ?? enteredLoad;
    return {
      ...set, weight: enteredLoad, reps: enteredReps, enteredLoad, enteredReps, duration, distance, measurementsRecorded,
      trackingModel: model, loadMode: loadModeFor(exercise, { ...options, measurement }),
      loadBasis: measurement.loadSemantics?.loadBasis, resistanceSemantics: resistance,
      repSemantics: measurement.repSemantics, laterality: measurement.laterality,
      repEventCount: events, loadUnitsPerEvent: loadUnits,
      combinedExternalLoad, combinedIndicatedLoad, effectiveSystemLoad, effectiveLoad,
      externalLoadVolume, indicatedLoadVolume, effectiveSystemLoadVolume,
      externalLoadDistance, indicatedLoadDistance, volume, volumeKind,
      estimated1RM: e1rm?.value ?? null, e1rm,
      formulaId: e1rm?.formulaId ?? null, formulaVersion: e1rm?.formulaVersion ?? null
    };
  }

  function betterSet(candidate, winner) {
    if (!winner) return true;
    const candidateHasEstimate = candidate.estimated1RM !== null && Number.isFinite(Number(candidate.estimated1RM));
    const winnerHasEstimate = winner.estimated1RM !== null && Number.isFinite(Number(winner.estimated1RM));
    if (candidateHasEstimate !== winnerHasEstimate) return candidateHasEstimate;
    if (candidateHasEstimate && candidate.estimated1RM !== winner.estimated1RM) return candidate.estimated1RM > winner.estimated1RM;
    const candidateLoad = candidate.effectiveLoad === null ? candidate.weight : candidate.effectiveLoad;
    const winnerLoad = winner.effectiveLoad === null ? winner.weight : winner.effectiveLoad;
    if (candidateLoad !== winnerLoad) return candidateLoad > winnerLoad;
    return candidate.reps > winner.reps;
  }

  // Inputs are already interpreted in each session's historical bodyweight context.
  function bestMeasuredSet(sets) {
    return sets.reduce((winner, candidate) =>
      isWorkingSet(candidate) && candidate.measurementsRecorded && betterSet(candidate, winner) ? candidate : winner, null);
  }

  function bestWorkingSet(source, options = {}) {
    const exercise = Array.isArray(source) ? options.exercise : source;
    return bestMeasuredSet(workingSets(source).map(set => metricsForSet(set, { ...options, exercise })));
  }

  function sumMetric(sets, key) {
    let sum = null;
    for (const set of sets) if (Number.isFinite(set[key])) sum = (sum ?? 0) + set[key];
    return sum;
  }

  function totalReps(sets) {
    const counted = sets.filter(set => ['load_reps', 'assistance_reps', 'reps_only'].includes(set.trackingModel));
    return counted.some(set => set.reps === null) ? null : sumMetric(counted, 'reps');
  }

  // A same-family subtotal can be shown with a gap notice. Comparisons and
  // complete-session totals require evidence for every working set.
  function workingSummary(sets, kinds) {
    const knownWorkload = kinds.size === 1 ? sumMetric(sets, 'volume') : null;
    const volumeKnown = knownWorkload !== null && sets.every(set => Number.isFinite(set.volume));
    return {
      workingSets: sets, workingSetCount: sets.length,
      missingMeasurementCount: sets.filter(set => !set.measurementsRecorded).length,
      knownWorkload, workingSetVolume: volumeKnown ? knownWorkload : null,
      workingSetVolumeKind: kinds.size === 1 ? [...kinds][0] : kinds.size > 1 ? 'mixed' : null,
      externalLoadVolume: sumMetric(sets, 'externalLoadVolume'), indicatedLoadVolume: sumMetric(sets, 'indicatedLoadVolume'),
      effectiveSystemLoadVolume: sumMetric(sets, 'effectiveSystemLoadVolume'), externalLoadDistance: sumMetric(sets, 'externalLoadDistance'),
      indicatedLoadDistance: sumMetric(sets, 'indicatedLoadDistance'), totalReps: totalReps(sets),
      bestWorkingSet: bestMeasuredSet(sets), effectiveLoadKnown: volumeKnown
    };
  }

  function setSummary(source, options = {}) {
    const exercise = Array.isArray(source) ? options.exercise : source;
    const sets = workingSets(source).map(set => metricsForSet(set, { ...options, exercise }));
    const kinds = new Set(sets.map(set => set.volumeKind).filter(Boolean));
    const contractFamily = workloadFamilyFor(exercise, options);
    const contractKind = contractFamily === 'machine_indicated' ? 'indicated_load' : contractFamily;
    if (sets.length && !kinds.size && contractKind) kinds.add(contractKind);
    return {
      ...workingSummary(sets, kinds), loadMode: loadModeFor(exercise, options),
      duration: sumMetric(sets, 'duration'), distance: sumMetric(sets, 'distance')
    };
  }

  function durationSeconds(workout) {
    // Retrospective workouts store zero when no elapsed duration was supplied.
    const stored = positive(workout?.durationSeconds);
    if (stored !== null) return Math.round(stored);
    const started = timestamp(workout?.startedAt);
    const completed = timestamp(workout?.completedAt);
    return started !== null && completed !== null && completed > started ? Math.floor((completed - started) / 1000) : null;
  }

  function workoutSummary(workout, options = {}) {
    const exercises = list(workout?.exercises);
    const workoutOptions = optionsForWorkout(workout, options);
    const exerciseSummaries = exercises.map(exercise => setSummary(exercise, workoutOptions));
    const working = exerciseSummaries.flatMap(summary => summary.workingSets);
    const kinds = new Set(exerciseSummaries.map(summary => summary.workingSetVolumeKind).filter(Boolean));
    return {
      ...workingSummary(working, kinds),
      durationSeconds: durationSeconds(workout), prCount: Math.round(number(workout?.prs)),
      exerciseCount: exerciseSummaries.filter(summary => summary.workingSetCount).length
    };
  }

  function completedWorkouts(workouts) {
    return list(workouts).filter(workout => timestamp(workout?.completedAt) !== null).slice().sort((left, right) => timestamp(right.completedAt) - timestamp(left.completedAt));
  }

  function canonicalExerciseId(exercise) {
    const definition = definitionFor(exercise);
    return definition?.canonicalId || definition?.id || (typeof exercise?.definitionId === 'string' && exercise.definitionId ? exercise.definitionId : exercise?.id);
  }

  function legacyRecordKey(exercise) {
    const definition = definitionFor(exercise);
    return definition?.id || (typeof exercise?.definitionId === 'string' && exercise.definitionId ? exercise.definitionId : exercise?.id);
  }

  function indicatedLoadRecordFor(metrics, measurement) {
    const loadBasis = measurement?.loadSemantics?.loadBasis;
    const unit = typeof measurement?.ui?.loadUnit === 'string' ? measurement.ui.loadUnit.trim() : '';
    if (!isWorkingSet(metrics)
      || measurement?.trackingModel !== 'load_reps'
      || measurement?.loadSemantics?.resistanceSemantics !== 'machine_indicated'
      || !loadBasis || ['unknown', 'not_applicable'].includes(loadBasis)
      || !unit || !Number.isFinite(metrics.enteredLoad) || metrics.enteredLoad <= 0) return null;
    return {
      recordType: 'indicated_load', recordLabel: 'Indicated Load Record', shortLabel: 'Load record',
      observedValue: metrics.enteredLoad, unit, loadBasis, quality: 'limited_comparison'
    };
  }

  function e1rmRecordFor(metrics, measurement) {
    if (metrics?.estimated1RM === null || !Number.isFinite(Number(metrics?.estimated1RM))) return null;
    return {
      recordType: 'e1rm', recordLabel: 'e1RM Record', shortLabel: 'e1RM record',
      observedValue: Number(metrics.estimated1RM), unit: measurement?.ui?.loadUnit || 'lb',
      loadBasis: metrics.e1rm?.loadBasis || null, quality: metrics.e1rm?.quality || 'exact_arithmetic',
      formulaId: metrics.formulaId, formulaVersion: metrics.formulaVersion
    };
  }

  function derivePerformanceRecords(workouts, options = {}) {
    const records = {};
    const currentRecordStates = {};
    const recordEvents = [];
    const workoutRecordEvents = {};
    const workoutRecordCounts = {};
    completedWorkouts(workouts).reverse().forEach(workout => {
      const workoutEvents = [];
      const workoutOptions = optionsForWorkout(workout, options);
      list(workout.exercises).forEach((exercise, exerciseIndex) => {
        const exerciseId = canonicalExerciseId(exercise);
        if (!exerciseId) return;
        const measurement = measurementFor(exercise, workoutOptions);
        list(exercise.sets).forEach((set, setIndex) => {
          if (!isWorkingSet(set)) return;
          const metrics = metricsForSet(set, { ...workoutOptions, exercise });
          if (!metrics.measurementsRecorded) return;
          const candidates = [e1rmRecordFor(metrics, measurement), indicatedLoadRecordFor(metrics, measurement)].filter(Boolean);
          candidates.forEach(candidate => {
            const familyKey = candidate.recordType === 'e1rm' ? 'e1rm' : 'indicatedLoad';
            const current = currentRecordStates[exerciseId]?.[familyKey];
            if (current && candidate.observedValue <= current.observedValue) return;
            const event = {
              eventId: `${workout.id}:${exerciseIndex}:${set.id || setIndex}:${candidate.recordType}`,
              workoutId: workout.id, exerciseId, exerciseName: exercise.name || '',
              source: { setId: typeof set.id === 'string' && set.id ? set.id : null, exerciseIndex, setIndex },
              date: workout.completedAt, weight: metrics.weight, reps: metrics.reps,
              ...candidate
            };
            if (!currentRecordStates[exerciseId]) currentRecordStates[exerciseId] = {};
            currentRecordStates[exerciseId][familyKey] = event;
            recordEvents.push(event);
            workoutEvents.push(event);
            if (candidate.recordType === 'e1rm') {
              const recordKey = legacyRecordKey(exercise);
              if (recordKey) records[recordKey] = {
                exercise: exercise.name || '', estimated1RM: metrics.estimated1RM, weight: metrics.weight, reps: metrics.reps,
                date: workout.completedAt, formulaId: metrics.formulaId, formulaVersion: metrics.formulaVersion,
                e1rmLoadBasis: metrics.e1rm?.loadBasis,
                ...(metrics.effectiveLoad !== metrics.weight ? { effectiveLoad: metrics.effectiveLoad } : {})
              };
            }
          });
        });
      });
      workoutRecordEvents[workout.id] = workoutEvents;
      workoutRecordCounts[workout.id] = workoutEvents.length;
    });
    return Object.freeze({
      records: Object.freeze(records),
      currentRecordStates: Object.freeze(currentRecordStates),
      recordEvents: Object.freeze(recordEvents),
      workoutRecordEvents: Object.freeze(workoutRecordEvents),
      workoutRecordCounts: Object.freeze(workoutRecordCounts),
      workoutPrCounts: Object.freeze(workoutRecordCounts)
    });
  }

  const derivePersonalRecords = derivePerformanceRecords;

  function performanceDelta(current, previous, options = {}) {
    if (!current || !previous) return null;
    const latest = Object.hasOwn(current, 'bestWorkingSet') ? current : setSummary(current, options);
    const prior = Object.hasOwn(previous, 'bestWorkingSet') ? previous : setSummary(previous, options);
    const currentBest = latest.bestWorkingSet;
    const previousBest = prior.bestWorkingSet;
    if (latest.missingMeasurementCount || prior.missingMeasurementCount || !currentBest || !previousBest
      || currentBest.trackingModel !== previousBest.trackingModel || currentBest.resistanceSemantics !== previousBest.resistanceSemantics
      || !Number.isFinite(currentBest.reps) || !Number.isFinite(previousBest.reps)) return null;
    const hasLoads = Number.isFinite(currentBest.weight) && Number.isFinite(previousBest.weight);
    const weightDelta = hasLoads ? currentBest.weight - previousBest.weight : null;
    const repsDelta = currentBest.reps - previousBest.reps;
    const estimatesKnown = Number.isFinite(currentBest.estimated1RM) && Number.isFinite(previousBest.estimated1RM);
    const estimated1RMDelta = estimatesKnown ? currentBest.estimated1RM - previousBest.estimated1RM : null;
    let improvement = null;
    if (weightDelta > 0 && repsDelta >= 0 && currentBest.resistanceSemantics !== 'assistance') improvement = { kind: 'weight', value: weightDelta, label: `+${weightDelta} lb` };
    else if ((weightDelta === 0 || currentBest.trackingModel === 'reps_only') && repsDelta > 0) improvement = { kind: 'reps', value: repsDelta, label: `+${repsDelta} rep${repsDelta === 1 ? '' : 's'}` };
    return { currentBest, previousBest, weightDelta, repsDelta, estimated1RMDelta, improvement };
  }

  function exerciseHistory(workouts, exerciseId, options = {}) {
    if (typeof exerciseId !== 'string' || !exerciseId) return [];
    const requestedDefinition = catalog()?.getById?.(exerciseId);
    const requested = requestedDefinition?.canonicalId || requestedDefinition?.id || exerciseId;
    const sessions = completedWorkouts(workouts).flatMap(workout => {
      const exercise = list(workout.exercises).find(item => canonicalExerciseId(item) === requested);
      if (!exercise) return [];
      const workoutOptions = optionsForWorkout(workout, options);
      const summary = setSummary(exercise, workoutOptions);
      if (!summary.workingSetCount) return [];
      const workloadFamily = workloadFamilyFor(exercise, workoutOptions);
      return [{
        workoutId: workout.id, date: workout.completedAt, exerciseId: requested, exerciseName: exercise.name || '',
        muscle: exercise.muscle || '', equipment: exercise.equipment || '', displayUnitOverride: exercise.displayUnitOverride, workloadFamily,
        workload: workloadFamily ? summary.workingSetVolume : null, ...summary
      }];
    });
    return sessions.map((session, index) => ({ ...session, delta: performanceDelta(session, sessions[index + 1], options) }));
  }

  // Read-only workload evidence. Adjacent gaps are never skipped to create a comparison.
  function exerciseWorkloadTrend(workouts, exerciseId, options = {}) {
    const sessions = exerciseHistory(workouts, exerciseId, options);
    const current = sessions[0] || null;
    const previous = sessions[1] || null;
    const comparable = Boolean(current?.workloadFamily && previous?.workloadFamily === current.workloadFamily
      && Number.isFinite(current.workload) && Number.isFinite(previous.workload));
    const change = comparable ? current.workload - previous.workload : null;
    return { exerciseId: current?.exerciseId || exerciseId, sessions, current, previous,
      change, percentage: comparable && previous.workload > 0 ? change / previous.workload * 100 : null };
  }

  function recentWorkloadMovement(workouts, options = {}) {
    const inspected = new Set();
    for (const workout of completedWorkouts(workouts)) {
      // Last eligible movement in the newest completed workout; stored order breaks ties.
      for (const exercise of list(workout.exercises).slice().reverse()) {
        const exerciseId = canonicalExerciseId(exercise);
        if (!definitionFor(exercise) || inspected.has(exerciseId)) continue;
        inspected.add(exerciseId);
        const workoutOptions = optionsForWorkout(workout, options);
        if (!workloadFamilyFor(exercise, workoutOptions) || !Number.isFinite(setSummary(exercise, workoutOptions).workingSetVolume)) continue;
        const trend = exerciseWorkloadTrend(workouts, exerciseId, options);
        if (trend.current?.workoutId === workout.id && trend.current.workloadFamily
          && Number.isFinite(trend.current.workload)) return trend;
      }
    }
    return null;
  }

  function lifetimeWorkload(workouts, options = {}) {
    return workloadWindow(workouts, { ...options, since: -8640000000000000, through: 8640000000000000 });
  }

  function previousPerformance(workouts, exerciseId, options = {}) { return exerciseHistory(workouts, exerciseId, options)[0] || null; }

  function exerciseTrend(workouts, exerciseId, options = {}) {
    const sessions = exerciseHistory(workouts, exerciseId, options);
    const best = bestMeasuredSet(sessions.map(session => session.bestWorkingSet));
    return {
      exerciseId, sessions, latest: sessions[0] || null, previous: sessions[1] || null, bestWorkingSet: best,
      workloadFamily: sessions.find(session => session.workloadFamily)?.workloadFamily || null,
      points: sessions.slice().reverse().map(session => ({
        workoutId: session.workoutId, date: session.date, weight: session.bestWorkingSet?.weight ?? null, reps: session.bestWorkingSet?.reps ?? null,
        estimated1RM: session.bestWorkingSet?.estimated1RM ?? null, workingSetVolume: session.workingSetVolume,
        workload: session.workload, workloadFamily: session.workloadFamily, totalReps: session.totalReps
      }))
    };
  }

  function muscleNames(value) {
    return String(value || '').split(/\s*(?:\/|,|&)\s*/).map(name => name.trim()).filter(Boolean);
  }

  function addTotals(target, key, summary) {
    if (!target[key]) {
      target[key] = { workingSets: 0, workingSetVolume: 0, totalReps: 0 };
      Object.defineProperty(target[key], '_volumeKind', { value: null, writable: true });
    }
    const totals = target[key];
    const incomingKind = summary.workingSetVolumeKind || null;
    const incompatibleKinds = totals._volumeKind && incomingKind && totals._volumeKind !== incomingKind;
    totals.workingSets += summary.workingSetCount;
    totals.workingSetVolume = totals.workingSetVolume === null || summary.workingSetVolume === null || incompatibleKinds
      ? null
      : totals.workingSetVolume + summary.workingSetVolume;
    totals.totalReps = totals.totalReps === null || summary.totalReps === null ? null : totals.totalReps + summary.totalReps;
    totals._volumeKind = incompatibleKinds ? 'mixed' : totals._volumeKind || incomingKind;
  }

  function muscleTotals(workouts, options = {}) {
    const primary = {};
    const secondary = {};
    completedWorkouts(workouts).forEach(workout => list(workout.exercises).forEach(exercise => {
      const summary = setSummary(exercise, optionsForWorkout(workout, options));
      if (!summary.workingSetCount) return;
      const roles = definitionFor(exercise)?.muscleRoles;
      const primaryNames = roles?.primary?.length ? roles.primary : muscleNames(exercise.muscle);
      primaryNames.forEach(muscle => addTotals(primary, muscle, summary));
      list(roles?.secondary).forEach(muscle => addTotals(secondary, muscle, summary));
    }));
    return { ...primary, primary, secondary };
  }

  function recentMuscleWorkload(workouts, { now = Date.now(), days = 7, ...options } = {}) {
    const through = timestamp(now);
    const safeThrough = through === null ? Date.now() : through;
    const safeDays = Math.max(1, Math.round(number(days) || 1));
    const since = safeThrough - safeDays * DAY_MS;
    const recent = completedWorkouts(workouts).filter(workout => {
      const completedAt = timestamp(workout.completedAt);
      return completedAt > since && completedAt <= safeThrough;
    });
    const totals = muscleTotals(recent, options);
    return { days: safeDays, since: new Date(since).toISOString(), through: new Date(safeThrough).toISOString(), workoutCount: recent.length, muscles: totals.primary, secondaryMuscles: totals.secondary };
  }

  function muscleWorkloadWindows(workouts, { now = Date.now(), ...options } = {}) {
    return { sevenDay: recentMuscleWorkload(workouts, { now, days: 7, ...options }), thirtyDay: recentMuscleWorkload(workouts, { now, days: 30, ...options }) };
  }

  function exerciseFamilyTotals(workouts, exercises, options = {}) {
    const definitions = new Map(list(exercises).flatMap(exercise => [[exercise.id, exercise], ...(exercise.canonicalId ? [[exercise.canonicalId, exercise]] : [])]));
    const totals = {};
    completedWorkouts(workouts).forEach(workout => list(workout.exercises).forEach(exercise => {
      const summary = setSummary(exercise, optionsForWorkout(workout, options));
      if (!summary.workingSetCount) return;
      const exerciseId = canonicalExerciseId(exercise);
      const definition = definitions.get(exerciseId) || definitionFor(exercise);
      addTotals(totals, definition?.family || definition?.id || exerciseId, summary);
    }));
    return totals;
  }

  const WORKLOAD_FAMILIES = Object.freeze(['external_load', 'machine_indicated', 'modeled_system_load']);

  function emptyWorkloadFamily() {
    return { total: 0, workingSetCount: 0, sessionCount: 0, gapCount: 0, gapSessionCount: 0 };
  }

  function workloadWindow(workouts, { since, through, ...options }) {
    const families = Object.fromEntries(WORKLOAD_FAMILIES.map(family => [family, emptyWorkloadFamily()]));
    const contributingSessions = Object.fromEntries(WORKLOAD_FAMILIES.map(family => [family, new Set()]));
    const gapSessions = Object.fromEntries(WORKLOAD_FAMILIES.map(family => [family, new Set()]));
    const included = completedWorkouts(workouts).filter(workout => {
      const completedAt = timestamp(workout.completedAt);
      return completedAt > since && completedAt <= through;
    });
    included.forEach(workout => {
      const workoutOptions = optionsForWorkout(workout, options);
      list(workout.exercises).forEach(exercise => {
        const family = workloadFamilyFor(exercise, workoutOptions);
        if (!family) return;
        workingSets(exercise).forEach(set => {
          const metrics = metricsForSet(set, { ...workoutOptions, exercise });
          if (metrics.volume === null) {
            const totals = families[family];
            totals.gapCount += 1;
            gapSessions[family].add(workout.id);
            if (!metrics.measurementsRecorded) totals.missingMeasurementCount = (totals.missingMeasurementCount || 0) + 1;
            return;
          }
          families[family].total += Number(metrics.volume);
          families[family].workingSetCount += 1;
          contributingSessions[family].add(workout.id);
        });
      });
    });
    WORKLOAD_FAMILIES.forEach(family => {
      if (families[family].gapCount && !families[family].workingSetCount) families[family].total = null;
      families[family].sessionCount = contributingSessions[family].size;
      families[family].gapSessionCount = gapSessions[family].size;
    });
    return {
      since: new Date(since).toISOString(), through: new Date(through).toISOString(),
      workoutCount: included.length, families
    };
  }

  function trainingWorkloadWindows(workouts, { now = Date.now(), days = 7, ...options } = {}) {
    const parsedThrough = timestamp(now);
    const through = parsedThrough === null ? Date.now() : parsedThrough;
    const safeDays = Math.max(1, Math.round(number(days) || 1));
    const span = safeDays * DAY_MS;
    const currentSince = through - span;
    const previousSince = currentSince - span;
    const current = workloadWindow(workouts, { since: currentSince, through, ...options });
    const previous = workloadWindow(workouts, { since: previousSince, through: currentSince, ...options });
    const families = Object.fromEntries(WORKLOAD_FAMILIES.map(family => [family, {
      current: current.families[family], previous: previous.families[family]
    }]));
    return { days: safeDays, through: new Date(through).toISOString(), current, previous, families };
  }

  scope.BigGainsAnalytics = Object.freeze({
    recordedNumber, recordedField, hasRecordedMeasurements, bestMeasuredSet, compareReadings,
    bestWorkingSet, bodyweightAt, derivePerformanceRecords, derivePersonalRecords, durationSeconds, estimate1RM, exerciseFamilyTotals,
    exerciseHistory, exerciseTrend, exerciseWorkloadTrend, recentWorkloadMovement, lifetimeWorkload, isWorkingSet, measurementFor, metricsForSet, muscleNames,
    muscleTotals, muscleWorkloadWindows, optionsForWorkout, performanceDelta, profileBodyweight, previousPerformance,
    recentMuscleWorkload, setSummary, trainingWorkloadWindows, workingSets, workloadFamilyFor, workoutSummary
  });
})(typeof window === 'object' ? window : globalThis);
