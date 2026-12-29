(() => {
  'use strict';

  const body = document.body;
  const activePanel = document.getElementById('activePanel');
  const returnBar = document.getElementById('workoutReturnBar');
  const returnType = document.getElementById('workoutReturnType');
  const returnElapsed = document.getElementById('workoutReturnElapsed');
  const pet = document.getElementById('trainingPetCard');
  const petHome = document.getElementById('trainingPetHome');
  const petSlot = document.getElementById('workoutPetSlot');
  const completionPetSlot = document.getElementById('completionPetSlot');
  const exitStorageKey = 'big-gains-workout-mode-exit';
  let initialized = false;
  let elapsedTicker = null;

  function session() {
    return typeof active !== 'undefined' && active ? active : null;
  }

  function exitMarker() {
    try { return sessionStorage.getItem(exitStorageKey); } catch { return null; }
  }

  function markerFor(workout) {
    return workout ? `${PROFILE.id}:${workout.id}` : '';
  }

  function wasExplicitlyExited(workout = session()) {
    return Boolean(workout) && exitMarker() === markerFor(workout);
  }

  function setExplicitExit(workout) {
    try { sessionStorage.setItem(exitStorageKey, markerFor(workout)); } catch {}
  }

  function clearExplicitExit(workout = session()) {
    if (!workout || !wasExplicitlyExited(workout)) return;
    try { sessionStorage.removeItem(exitStorageKey); } catch {}
  }

  function formatElapsed(workout) {
    const seconds = Math.max(0, Math.floor((Date.now() - new Date(workout.startedAt).getTime()) / 1000));
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const remaining = seconds % 60;
    return hours
      ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(remaining).padStart(2, '0')}`
      : `${String(minutes).padStart(2, '0')}:${String(remaining).padStart(2, '0')}`;
  }

  function movePet(inWorkoutMode) {
    if (typeof PRESENTATION !== 'undefined' && PRESENTATION?.petEnabled === false) return;
    const target = body.classList.contains('workout-completion-open') ? completionPetSlot : (inWorkoutMode ? petSlot : petHome);
    if (pet && target && pet.parentElement !== target) target.appendChild(pet);
  }

  function renderReturnBar() {
    const workout = session();
    const visible = Boolean(workout) && !body.classList.contains('workout-mode');
    returnBar?.classList.toggle('hidden', !visible);
    if (!visible) return;
    if (returnType) returnType.textContent = typeof displayWorkout === 'function' ? displayWorkout(workout.type) : workout.type;
    if (returnElapsed) returnElapsed.textContent = formatElapsed(workout);
  }

  function enter({ clearExit = true, showView = true } = {}) {
    const workout = session();
    if (!workout) return false;
    if (clearExit) clearExplicitExit(workout);
    body.classList.add('workout-mode');
    body.classList.add('workout-focus');
    movePet(true);
    renderReturnBar();
    if (typeof window.trainingPet?.render === 'function') window.trainingPet.render(true);
    if (showView && body.dataset.view !== 'train') {
      window.bigGainsViewShell?.showView('train', { instant: true, workout: false });
    }
    return true;
  }

  function suspend() {
    body.classList.remove('workout-mode');
    body.classList.remove('workout-focus');
    movePet(false);
    renderReturnBar();
    if (typeof window.trainingPet?.render === 'function') window.trainingPet.render(true);
  }

  function exit() {
    const workout = session();
    if (!workout) return false;
    setExplicitExit(workout);
    suspend();
    window.bigGainsViewShell?.showView('today', { workout: false });
    return true;
  }

  function browse(event) {
    if (!session()) return false;
    return window.openLibraryExercisePicker?.({ trigger: event?.currentTarget }) || false;
  }

  function returnToWorkout() {
    if (!session()) return false;
    clearExplicitExit();
    window.bigGainsViewShell?.showView('train', { workout: false, resume: true, scroll: false });
    enter({ clearExit: false, showView: false });
    return true;
  }

  function sync() {
    const workout = session();
    if (!workout) {
      if (body.classList.contains('workout-mode') || body.classList.contains('workout-focus')) suspend();
      else movePet(false);
      returnBar?.classList.add('hidden');
      return;
    }
    if (body.dataset.view === 'train' && !wasExplicitlyExited(workout)) enter({ clearExit: false, showView: false });
    else renderReturnBar();
  }

  // The expanded dial reflects the controller's current run, including failed saves.
  // Never start a second clock or write a deadline from the presentation.
  function initializeRestDial() {
    const dialog = document.getElementById('restDial');
    const card = document.getElementById('timerCard');
    const display = document.getElementById('timerDisplay');
    const expand = document.getElementById('restExpand');
    const skip = document.getElementById('dialSkip');
    const controller = window.workoutTimerController;
    const presets = document.getElementById('dialPresets');
    let workoutId;
    for (const preset of document.querySelectorAll('#timerPresets [data-timer-preset]')) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = preset.textContent;
      button.className = 'secondary';
      button.addEventListener('click', () => {
        if (currentRun()) controller.selectPreset(Number(preset.dataset.timerPreset));
        refresh();
      });
      presets.append(button);
    }

    function currentRun() {
      const status = controller.getStatus();
      return dialog.open && status.lifecycle === 'running' && status.activeWorkoutId === workoutId
        && status.deadline > Date.now() && document.body.dataset.view === 'train';
    }
    function minimize() {
      if (!dialog.open) return;
      dialog.close();
      if (!expand.getClientRects().length && document.body.dataset.view === 'train') {
        document.getElementById('reorderWorkout').focus({ preventScroll: true });
      }
    }
    function refresh() {
      const status = controller.getStatus();
      expand.hidden = status.lifecycle !== 'running';
      if (!dialog.open) return;
      if (!currentRun()) return minimize();
      document.getElementById('dialTime').textContent = display.textContent;
      // Minute hand. Restored deadlines have no guaranteed original duration.
      const sweep = status.remainingSeconds % 60 || 60;
      dialog.style.setProperty('--sweep', sweep * 6 + 'deg');
      document.getElementById('dialMessage').textContent = document.getElementById('timerNext').textContent;
      const error = document.getElementById('timerSaveError');
      const detail = document.getElementById('dialError');
      const message = error.hidden ? '' : error.textContent;
      if (detail.textContent !== message) detail.textContent = message;
    }
    expand.addEventListener('click', () => {
      const status = controller.getStatus();
      if (status.lifecycle !== 'running' || dialog.open) return;
      workoutId = status.activeWorkoutId;
      const row = activePanel.querySelector('.active-exercise.is-active .set-line.is-current');
      const movement = row?.closest('.active-exercise').querySelector('h3')?.textContent;
      const next = document.getElementById('dialNext');
      next.hidden = !movement;
      next.textContent = movement ? movement + ' · ' + row.querySelector('.set-row-meta strong').textContent : '';
      dialog.showModal();
      refresh();
    });
    skip.addEventListener('click', () => {
      if (currentRun()) controller.skip();
      refresh();
    });
    document.getElementById('restMinimize').addEventListener('click', minimize);
    document.addEventListener('big-gains-boot-concealed', minimize);
    document.addEventListener('big-gains-boot-recovery', minimize);
    const observer = new MutationObserver(refresh);
    observer.observe(card, { attributes: true, attributeFilter: ['data-timer-state'], childList:true, subtree:true });
    observer.observe(body, { attributes:true, attributeFilter:['data-view'] });
    refresh();
  }

  function initialize() {
    if (initialized) return false;
    initialized = true;
    initializeRestDial();
    document.getElementById('exitWorkoutMode')?.addEventListener('click', exit);
    document.getElementById('addMovementShortcut')?.addEventListener('click', browse);
    document.getElementById('browseWorkoutLibrary')?.addEventListener('click', browse);
    document.getElementById('returnToWorkout')?.addEventListener('click', returnToWorkout);
    if (activePanel) new MutationObserver(sync).observe(activePanel, { attributes: true, attributeFilter: ['class'] });
    elapsedTicker = window.setInterval(renderReturnBar, 1000);
    const workout = session();
    if (workout && !wasExplicitlyExited(workout)) enter({ clearExit: false, showView: false });
    else renderReturnBar();
    return true;
  }

  window.bigGainsWorkoutMode = Object.freeze({
    initialize,
    enter,
    exit,
    browse,
    suspend,
    sync,
    returnToWorkout,
    wasExplicitlyExited,
    isActive: () => body.classList.contains('workout-mode')
  });
})();
