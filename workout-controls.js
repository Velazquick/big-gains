(() => {
  const sessionDomain = window.BigGainsWorkoutSessionController;
  let expandedAdjustment = null;
  const adjustmentKey = (workoutId, exerciseId, setId) => JSON.stringify([workoutId, exerciseId, setId]);
  function toggleAdjustments(workoutId, exerciseId, setId) {
    const key = adjustmentKey(workoutId, exerciseId, setId);
    expandedAdjustment = expandedAdjustment === key ? null : key;
  }

  function controlLabel(field, { loadMode = 'external', label = null } = {}) {
    if (label) return label;
    if (field === 'weight') return loadMode === 'bodyweight' ? 'Added weight' : 'Weight';
    if (field === 'duration') return 'Duration';
    if (field === 'distance') return 'Distance';
    return 'Reps';
  }

  function renderStepper(field, exerciseIndex, setIndex, value, step, options = {}) {
    const safeValue = value === '' ? '' : Number(value);
    const label = controlLabel(field, options);
    const unit = options.unit ? `<span class="stepper-unit">${options.unit}</span>` : '';
    const className = `stepper ${field}-stepper`;
    return `
      <div class="${className}">
        <span class="stepper-label">${options.compact ? controlLabel(field) : label}${options.compact ? ` ${unit}` : ''}</span>
        <div class="stepper-control">
          ${options.compact ? '' : `<button type="button" data-adjust="-${options.adjustStep ?? step}" data-field="${field}" data-ei="${exerciseIndex}" data-si="${setIndex}" aria-label="Decrease ${label}">−</button>`}
          <div class="stepper-value">
            <input data-field="${field}" data-ei="${exerciseIndex}" data-si="${setIndex}" type="number" min="0" step="${step}" inputmode="decimal" value="${safeValue}" placeholder="${options.mayBeZero ? '0' : '—'}" aria-label="${label}${options.compact && options.unit ? ` (${options.unit})` : ''}">
            ${options.compact ? '' : unit}
          </div>
          ${options.compact ? '' : `<button type="button" data-adjust="${options.adjustStep ?? step}" data-field="${field}" data-ei="${exerciseIndex}" data-si="${setIndex}" aria-label="Increase ${label}">+</button>`}
        </div>
      </div>
    `;
  }

  function summaryFor(exercise, estimate1RM, summarize = null, formatLoad = value => String(Number(value)), formatWorkload = (value, kind) => `${Math.round(value).toLocaleString('en-US')} ${kind === 'indicated_load' ? 'indicated lb' : 'lb volume'}`, formatBest = set => `Best ${formatLoad(set.weight)} × ${Number(set.reps)}`) {
    const working = (exercise.sets || []).filter(set => !set.warmup);
    const completed = working.filter(set => set.completed);
    const semantic = typeof summarize === 'function' ? summarize(exercise) : null;
    const best = semantic ? semantic.bestWorkingSet : completed.reduce((winner, set) => {
      if (!winner) return set;
      return estimate1RM(Number(set.weight), Number(set.reps)) > estimate1RM(Number(winner.weight), Number(winner.reps)) ? set : winner;
    }, null);
    const volume = semantic ? semantic.workingSetVolume : completed.reduce((total, set) => total + Number(set.weight || 0) * Number(set.reps || 0), 0);
    const volumeLabel = semantic?.workingSetVolume === null ? 'Workload unavailable' : formatWorkload(volume, semantic?.workingSetVolumeKind);
    return {
      complete: working.length > 0 && completed.length === working.length,
      completed: completed.length,
      total: working.length,
      progress: working.length ? `Set ${Math.min(completed.length + 1, working.length)} of ${working.length}` : 'No working sets',
      status: working.length ? `${completed.length}/${working.length} working sets` : 'No working sets',
      best: best ? formatBest(best, semantic?.missingMeasurementCount) : completed.length ? 'Measured set unavailable' : 'Tap to open and start',
      volume: volumeLabel
    };
  }

  function isCollapsed(exercise) {
    return exercise.collapsed !== false;
  }

  function incompleteWorking(exercise) {
    return (exercise?.sets || []).filter(set => !set.warmup).some(set => !set.completed);
  }

  function activeIndexForRender(activeWorkout) {
    const preferred = activeWorkout.exercises.findIndex(exercise => exercise.id === activeWorkout.focusedExerciseId && incompleteWorking(exercise));
    return preferred >= 0 ? preferred : activeWorkout.exercises.findIndex(incompleteWorking);
  }

  function setPosition(exercise, set) {
    if (set.warmup) return 'Warm-up';
    const working = exercise.sets.filter(item => !item.warmup);
    const position = working.indexOf(set) + 1;
    return `Set ${position} of ${working.length}`;
  }

  function renderSessionSummary(workout, box) {
    if (!box) return;
    const working = workout.exercises.map(exercise => (exercise.sets || []).filter(set => !set.warmup));
    const total = working.reduce((count, sets) => count + sets.length, 0);
    const completed = working.reduce((count, sets) => count + sets.filter(set => set.completed).length, 0);
    const exercises = working.filter(sets => sets.length > 0 && sets.every(set => set.completed)).length;
    box.querySelector('[data-workout-exercises]').textContent = `${exercises}/${working.length}`;
    box.querySelector('[data-workout-sets]').textContent = `${completed}/${total}`;
    box.querySelector('[data-workout-percent]').textContent = `${total ? Math.round(completed / total * 100) : 0}%`;
    const progress = box.querySelector('[data-workout-progress]');
    progress.max = Math.max(1, total);
    progress.value = completed;
    progress.setAttribute('aria-label', `${completed} of ${total} working sets completed`);
  }

  function equipmentIcon(equipment) {
    const shapes = {
      barbell: '<path d="M5 12h14M5 6v12M2 9v6M19 6v12M22 9v6"/>',
      dumbbells: '<path d="m7 7 10 10M4 4l5 5M2 6l4-4M15 15l5 5M18 22l4-4"/>',
      cable: '<path d="M5 21V3h14v18M8 17h8M8 13h8M12 3v6m-3 0h6"/>',
      machine: '<path d="M4 21V4h8v10h7v7M4 14h8M12 9h7M7 21h14"/>',
      bodyweight: '<circle cx="12" cy="4" r="2"/><path d="M5 8h14M12 6v8m0 0-5 7m5-7 5 7"/>',
      kettlebell: '<path d="M8 9V6a4 4 0 0 1 8 0v3"/><circle cx="12" cy="15" r="7"/>',
      other: '<circle cx="12" cy="12" r="8"/><path d="M8 12h8m-4-4v8"/>'
    };
    const key = String(equipment || '').toLowerCase();
    const shapeKey = key === 'dumbbell' ? 'dumbbells' : key;
    const shape = Object.hasOwn(shapes, shapeKey) ? shapes[shapeKey] : shapes.other;
    return `<svg class="exercise-equipment-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${shape}</svg>`;
  }

  function renderActive({ activeWorkout, box, finishButton, summaryBox = null, lastPerformance, formatSet = null, performanceSetCaption = () => 'Best', performanceDelta, estimate1RM, escapeHtml, stepper, loadModeFor = exercise => exercise?.equipment === 'Bodyweight' ? 'bodyweight' : 'external', inputFieldsFor = () => null, setSummaryFor = null, formatLoad = value => String(Number(value)), formatWorkload = null, guidanceMarkupFor = () => '', unitFor = () => 'lb', supportsWarmup = () => false }) {
    if (!activeWorkout) return;
    renderSessionSummary(activeWorkout, summaryBox);
    if (!activeWorkout.exercises.length) {
      box.innerHTML = '<div class="empty">Choose a routine or an exercise above.</div>';
      finishButton.disabled = true;
      return;
    }

    const activeIndex = activeIndexForRender(activeWorkout);
    const explicitOpen = activeWorkout.exercises.map((exercise,index) => exercise.collapsed === false ? index : -1).filter(index => index >= 0);
    const persistedFocus = activeWorkout.focusedExerciseId === activeWorkout.exercises[activeIndex]?.id;
    const expandedIndex = explicitOpen.includes(activeIndex) ? activeIndex : (explicitOpen[0] ?? (persistedFocus ? -1 : activeIndex));

    box.innerHTML = activeWorkout.exercises.map((exercise, exerciseIndex) => {
      const loadMode = loadModeFor(exercise);
      const inputFields = inputFieldsFor(exercise) || [
        { name: 'weight', label: loadMode === 'bodyweight' ? 'Added weight' : 'Weight', unit: 'lb', step: 5, mayBeZero: loadMode === 'bodyweight' },
        { name: 'reps', label: 'Reps', unit: '', step: 1, mayBeZero: false }
      ];
      const exerciseLoad = value => formatLoad(value, exercise);
      const exerciseWorkload = formatWorkload ? (value, kind) => formatWorkload(value, kind, exercise) : undefined;
      const unit = unitFor(exercise);
      const unitChoice = inputFields.some(field => field.name === 'weight')
        ? `<div class="active-exercise-unit-choice" role="group" aria-label="${escapeHtml(exercise.name)} weight unit">${['lb', 'kg'].map(choice => `<button type="button" data-exercise-unit="${choice}" data-ei="${exerciseIndex}" aria-pressed="${choice === unit}" aria-label="${choice === 'lb' ? 'Pounds' : 'Kilograms'}${choice === unit ? ' selected' : ''}"><span aria-hidden="true" class="unit-selected-mark">${choice === unit ? '✓' : ''}</span>${choice}</button>`).join('')}</div>`
        : '';
      const last = lastPerformance(exercise.id);
      const setLabel = set => formatSet ? formatSet(exercise, set) : `${exerciseLoad(set.weight)} × ${set.reps}`;
      const previousSet = last?.bestWorkingSet ?? last?.workingSets?.[0];
      const previous = previousSet ? setLabel(previousSet) : 'First time logged';
      const previousSets = last?.workingSets?.length > 1
        ? last.workingSets.map(setLabel).join(' · ')
        : '';
      const improvement = performanceDelta(exercise, last)?.improvement || null;
      const summary = summaryFor(exercise, estimate1RM, setSummaryFor, exerciseLoad, exerciseWorkload,
        (set, partial) => `${performanceSetCaption(set, partial)} ${setLabel(set)}`);
      const collapsed = exerciseIndex !== expandedIndex;
      const isActive = !collapsed;
      const exerciseState = summary.complete ? 'completed' : isActive ? 'current' : 'upcoming';
      const firstIncomplete = exercise.sets.findIndex(set => !set.completed);
      const currentIndex = firstIncomplete >= 0 ? firstIncomplete : Math.max(0, exercise.sets.length - 1);

      const renderSet = (set, setIndex) => {
        const current = setIndex === currentIndex && !set.completed;
        const upcoming = !set.completed && setIndex > currentIndex;
        const setState = set.completed ? 'completed' : current ? 'current' : 'upcoming';
        const label = setPosition(exercise, set);
        const adjustmentOpen = expandedAdjustment === adjustmentKey(activeWorkout.id, exercise.id, set.id);
        const adjustmentId = `set-adjustments-${exerciseIndex}-${setIndex}`;
        return `
          <div class="set-line compact-set ${set.completed ? 'completed' : ''} ${current ? 'is-current' : ''} ${upcoming ? 'is-upcoming' : ''}" data-set-state="${setState}" data-set-id="${escapeHtml(set.id || '')}">
            <div class="set-row-meta sr-only">
              <span>${set.completed ? 'Logged' : current ? 'Current set' : 'Up next'}</span>
              <strong>${label}</strong>
            </div>
            <span class="set-number">${set.warmup ? 'W' : exercise.sets.filter(item => !item.warmup).indexOf(set) + 1}</span>
            ${inputFields.map(field => stepper(field.name, exerciseIndex, setIndex, (field.name === 'duration' ? set.duration ?? set.durationSeconds : set[field.name]) ?? '', field.step, { ...field, mayBeZero: field.mayBeZero && set[field.name] != null, loadMode, compact: true })).join('')}
            <button type="button" class="set-done" aria-pressed="${set.completed === true}" data-complete-set="1" data-ei="${exerciseIndex}" data-si="${setIndex}" aria-label="${set.completed ? 'Mark set incomplete' : `Complete ${label}`}">
              <span class="set-done-icon" aria-hidden="true">${set.completed ? '✓' : current ? '→' : '○'}</span>
              <span class="set-done-text">${set.completed ? 'Done' : current ? 'Log' : 'Complete'}</span>
            </button>
            <button type="button" class="set-adjustment-toggle" data-set-adjustments="${setIndex}" data-ei="${exerciseIndex}" aria-expanded="${adjustmentOpen}" aria-controls="${adjustmentId}" aria-label="Adjust ${label}">±</button>
            <button type="button" class="set-remove" data-remove-set="1" data-ei="${exerciseIndex}" data-si="${setIndex}" aria-label="Remove ${label}"><span aria-hidden="true">✕</span></button>
            <div class="set-adjustments" id="${adjustmentId}" ${adjustmentOpen ? '' : 'hidden'}>
              ${inputFields.map(field => `<div><span>${escapeHtml(field.label || controlLabel(field.name))}</span><button type="button" data-adjust="-${field.step}" data-field="${field.name}" data-ei="${exerciseIndex}" data-si="${setIndex}" aria-label="Decrease ${escapeHtml(field.label || controlLabel(field.name))}">−</button><button type="button" data-adjust="${field.step}" data-field="${field.name}" data-ei="${exerciseIndex}" data-si="${setIndex}" aria-label="Increase ${escapeHtml(field.label || controlLabel(field.name))}">+</button></div>`).join('')}
            </div>
          </div>
        `;
      };
      const warmups = exercise.sets.map((set,index) => set.warmup ? renderSet(set,index) : '').join('');
      const workingSets = exercise.sets.map((set,index) => !set.warmup ? renderSet(set,index) : '').join('');

      return `
        <article class="active-exercise ${collapsed ? 'is-collapsed' : ''} ${summary.complete ? 'is-complete' : ''} ${isActive ? 'is-active' : 'is-upcoming'}" data-exercise-state="${exerciseState}" data-exercise-id="${escapeHtml(exercise.id)}" aria-current="${isActive ? 'step' : 'false'}">
          <div class="exercise-head" data-exercise-head="${exerciseIndex}">
            <div class="exercise-heading-copy">
              <span class="exercise-ordinal" aria-hidden="true">${exerciseIndex + 1}</span>
              <div class="exercise-kickers">${equipmentIcon(exercise.equipment)}<span class="exercise-state-label">${exerciseState === 'current' ? 'Current' : exerciseState === 'completed' ? 'Completed' : 'Up next'}</span><span class="exercise-muscle">${escapeHtml(exercise.muscle)}</span></div>
              <h3>${escapeHtml(exercise.name)}</h3>
              <p>${escapeHtml(exercise.equipment)}${inputFields.find(field => field.name === 'weight')?.label ? ` · ${escapeHtml(inputFields.find(field => field.name === 'weight').label)}` : ''} · ${escapeHtml(summary.complete ? `${summary.completed} of ${summary.total} complete` : summary.progress)}</p>
            </div>
            <div class="exercise-head-actions">
              <button type="button" class="swap-exercise ghost compact" data-swap-exercise="${exerciseIndex}" aria-label="Swap ${escapeHtml(exercise.name)}" title="Swap exercise">Swap</button>
                <button type="button" class="exercise-toggle" data-toggle-exercise="${exerciseIndex}" aria-expanded="${!collapsed}" aria-controls="exercise-body-${exerciseIndex}" aria-label="${collapsed ? 'Expand' : 'Collapse'} ${escapeHtml(exercise.name)}"><span class="exercise-toggle-chevron" aria-hidden="true">⌄</span></button>
            </div>
          </div>
          ${unitChoice}
          <div class="active-exercise-body" id="exercise-body-${exerciseIndex}">
            ${guidanceMarkupFor(exercise)}
            <div class="exercise-context">
              <div class="exercise-context-cell"><span>Last</span><strong data-previous-performance="${escapeHtml(exercise.id)}">${escapeHtml(previous)}</strong></div>
              <div class="exercise-context-cell"><span>Target</span>${exercise.targetReps ? `<strong class="exercise-target" data-target-reps="${escapeHtml(exercise.targetReps)}">${escapeHtml(exercise.targetReps)}${inputFields.some(field => field.name === 'reps') && /^\d+(?:\s*[-–—]\s*\d+)?$/.test(String(exercise.targetReps).trim()) ? ' reps' : ''}</strong>` : '<strong class="context-unavailable">Not set</strong>'}</div>
              <div class="exercise-context-cell"><span>Improvement</span>${improvement ? `<strong class="exercise-delta" data-improvement-delta="${escapeHtml(improvement.kind)}">${escapeHtml(improvement.label)}</strong>` : '<strong class="context-unavailable" aria-label="Improvement unavailable">—</strong>'}</div>
              ${previousSets ? `<small class="previous-working-sets">${escapeHtml(previousSets)}</small>` : ''}
            </div>
            ${supportsWarmup(exercise) || warmups ? `<section class="set-section" aria-label="Warmup"><div class="set-section-heading"><h4>Warmup</h4>${supportsWarmup(exercise) ? `<button type="button" data-add-warmup="${exerciseIndex}" aria-label="Add warmup set to ${escapeHtml(exercise.name)}">+ Add warmup</button>` : ''}</div><div class="set-grid">${warmups}</div></section>` : ''}
            <section class="set-section" aria-label="Working sets"><div class="set-section-heading"><h4>Working sets</h4></div><div class="set-grid">${workingSets}</div></section>
            <button type="button" class="add-set" data-add-set="${exerciseIndex}">+ Add working set</button>
            <details class="exercise-management"><summary>Exercise options</summary>
              <button type="button" class="remove-exercise" data-remove-exercise="${exerciseIndex}" aria-label="Remove ${escapeHtml(exercise.name)}">✕</button></details>
          </div>
          <div class="collapsed-summary">
            <div><strong>${escapeHtml(summary.status)}</strong><small>${escapeHtml(summary.best === 'Tap to open and start' ? `Last ${previous}` : summary.best)}</small></div>
            <span>${summary.complete ? 'Complete' : 'Open →'}<small>${escapeHtml(summary.volume)}</small></span>
          </div>
        </article>
      `;
    }).join('');

    finishButton.disabled = !activeWorkout.exercises.some(exercise => exercise.sets.some(set => set.completed));
  }

  window.workoutControls = Object.freeze({
    advanceAfterCompletion: sessionDomain.advanceAfterCompletion,
    moveExercise: sessionDomain.moveExercise,
    renderActive,
    renderStepper,
    toggleAdjustments,
    toggleExercise: sessionDomain.toggleExercise
  });
})();
