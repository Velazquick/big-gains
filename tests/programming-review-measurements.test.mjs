import assert from 'node:assert/strict';
import test from 'node:test';
import '../exercise-catalog.js';
import '../program-origin.js';
import '../programming-review.js';

const catalog = globalThis.BigGainsExerciseCatalog;
const exerciseId = catalog.canonicalIdFor('barbell-bench-press');

function review(lastSet) {
  const scope = { accountId: 'test-account', profileId: 'test-profile' };
  const slot = { slotId: 'slot', routineId: 'routine', routineVersionId: 'routine-v1' };
  const version = { programId: 'program', programVersionId: 'program-v1' };
  const programVersion = { ...scope, ...version, slots: [slot], priorityGoalIds: ['goal'] };
  const decision = { decisionId: 'retained', selectedExposureIds: ['session'], reasonCode: 'HOLD_PARTIAL', issuedAt: '2026-08-03' };
  const adjustment = { decisionId: 'earlier', reasonCode: 'ADJUST_REPEATED_MISS', issuedAt: '2026-08-01' };
  const goal = {
    ...scope, goalId: 'goal', status: 'active', metric: 'one_rep_max', exerciseId,
    progressionState: { current: decision, trace: [adjustment] }
  };
  const workouts = [{
    id: 'session', completedAt: '2026-08-02',
    programOrigin: { ...scope, ...version, ...slot, contract: globalThis.BigGainsProgramOrigin.contract,
      slotIndex: 0, cycleNumber: 1, materializedAt: '2026-08-02' },
    exercises: [{ definitionId: exerciseId, sets: [
      { completed: true, warmup: true }, { completed: true, weight: 95, reps: 5 }, { completed: true, ...lastSet }
    ] }]
  }];
  const before = structuredClone(workouts);
  const input = globalThis.BigGainsProgrammingReview.buildInput({ programVersion, goals: [goal], workouts, catalog });
  assert.deepEqual(workouts, before);
  const [exposure] = input.performanceEvidence.exposures;
  assert.equal(exposure.programProvenance.cycleCompleted, true);
  return { comparable: exposure.comparable, opportunities: input.goalProgressionEvidence.postAdjustmentOpportunities.length };
}

test('a retained decision cannot make missing strength measurements count as a post-adjustment opportunity', () => {
  for (const set of [
    { reps: 5 }, { weight: 95 }, { weight: null, reps: 5 }, { weight: ' ', reps: 5 },
    { weight: 0, reps: 5 }, { weight: true, reps: 5 }, { weight: 95, reps: 0 }, { weight: 95, reps: 4.5 }
  ]) {
    assert.deepEqual(review(set), { comparable: false, opportunities: 0 }, JSON.stringify(set));
  }
});

test('complete strength evidence survives optional warm-up gaps while unchecked sets remain excluded', () => {
  assert.deepEqual(review({ weight: '95', reps: '5' }), { comparable: true, opportunities: 1 });
  assert.deepEqual(review({ weight: 95, reps: 5, completed: false }), { comparable: false, opportunities: 0 });
});
