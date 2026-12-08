/** Projects authoritative Coffee state and explicit demonstration requests onto the stage. */
const STAGES = {
  choose_bean: 'idle', acquire: 'place_dripper', dripper: 'place_dripper',
  paper: 'place_paper', rinse: 'rinse', discard_rinse: 'discard_rinse',
  grounds: 'add_grounds', first_pour: 'pour', pouring: 'pour',
  wait: 'bloom', intermediate_wait: 'wait_level', next_pour: 'pour',
  drawdown: 'drawdown', done: 'serve',
};
const SAFETY = {
  early: 'warn_stop_water', extra: 'warn_stop_water', overflow: 'warn_stop_water',
  tipped: 'warn_stabilize', missing_paper: 'warn_missing_gear', missing_grounds: 'warn_missing_gear',
  paper_partial: 'fix_paper', paper_fit: 'fix_paper', paper_quality_check: 'fix_paper',
};
const finite = value => typeof value === 'number' && Number.isFinite(value);

export function createImmersiveStageAdapter(stage) {
  let snapshot = {}, stateOptions = {}, active = false, blocked = false, stopped = false;
  let stageKey = null, generation = 0, lastStage = null;
  let safetyKind = null, paperPinned = false;
  let demonstration = null, currentOptions = null;

  function syncPaperInset() {
    const pin = safetyKind === 'fix_paper';
    if (pin === paperPinned) return;
    paperPinned = pin;
    if (pin) stage.setInset?.('paper_wall', {mode: 'pinned'});
    else stage.setInset?.(null, {mode: 'auto'});
  }

  function reset() {
    generation++;
    active = false; blocked = false; snapshot = {}; stateOptions = {}; stageKey = null; lastStage = null;
    safetyKind = null; demonstration = null; currentOptions = null;
    stage.clearInteraction('safety');
    stage.clearInteraction('confirm-lock'); stage.setHardBlocked(false);
    if (paperPinned) {
      paperPinned = false;
      stage.setInset?.(null, {mode: 'auto'});
    }
  }

  function applyServerState(state, {active: enabled = true, interrupted = false} = {}) {
    if (stopped || !state || typeof state !== 'object') return;
    if (!enabled) {
      reset();
      return;
    }
    const previous = snapshot;
    snapshot = state; stateOptions = {active: enabled, interrupted}; active = true;
    const phase = state.choosing_bean ? 'choose_bean' : state.phase;
    const userConfirmed = state.voice_confirmation?.source === 'user'
      && state.voice_confirmation.phase === state.phase;
    const lostView = state.visual_health?.status === 'lost' && !userConfirmed;
    blocked = Boolean(interrupted || state.connection_gap || phase === 'confirm' || lostView);
    stage.setHardBlocked(blocked);
    if (blocked) {
      generation++;
      demonstration = null;
      stageKey = null;
      stage.setInteraction('confirm_lock', {owner: 'confirm-lock', held: true});
      return;
    }
    stage.clearInteraction('confirm-lock');
    const progress = state.rtc_progress;
    const key = progress?.fresh === true && progress.phase === state.phase
      ? progress.next_action?.key : null;
    const warning = SAFETY[key] || (key === 'stop_water' ? 'warn_stop_water' : null);
    safetyKind = warning;
    if (warning) stage.setInteraction(warning, {owner: 'safety', held: true});
    else stage.clearInteraction('safety');
    syncPaperInset();
    const id = STAGES[phase];
    if (!id) return;
    const rounds = finite(state.target_pours) ? Math.max(2, state.target_pours) : 2;
    const counted = finite(state.pours) ? state.pours : 0;
    const completed = finite(state.completed_pours) ? state.completed_pours : counted;
    const round = phase === 'pouring' ? Math.max(1, state.active_pour ?? counted)
      : ['next_pour', 'intermediate_wait'].includes(phase) ? Math.min(rounds, completed + 1) : Math.max(1, completed);
    const flowing = phase === 'pouring';
    const pending = Array.isArray(state.pending_actions) ? state.pending_actions : [];
    const unsafePour = id === 'pour' && (pending.includes('next_ready')
      || state.voice_preparation_pending || pending.includes('paper_checked'));
    const hold = Boolean(warning || unsafePour);
    const mode = hold ? 'hold' : 'play';
    const options = {round, rounds, grams: state.dose_grams, mode, loopMiddle: flowing && !hold,
      startFrom: phase === 'pouring' ? 'mid_flow' : key === 'return_dripper' ? 'return_only' : 'begin',
      transition: stageKey === null ? 'instant' : 'auto',
      remaining: finite(state.remaining) ? state.remaining : undefined,
      bloomSeconds: finite(state.bloom_seconds) ? state.bloom_seconds : 20};
    if (phase === 'first_pour') options.round = 1;
    if (phase === 'pouring' && finite(state.step_elapsed)) options.observedPourSeconds = state.step_elapsed;
    const nextKey = [id, options.round, rounds, options.grams, mode, options.loopMiddle, options.startFrom].join(':');
    currentOptions = options;
    if (demonstration !== null && !hold) return;
    // paper_checked is an ordinary pending check, not evidence of a bad filter.
    stage.updateTelemetry({remaining: finite(state.remaining) ? state.remaining : undefined,
      stepElapsed: finite(state.step_elapsed) ? state.step_elapsed : undefined});
    if (nextKey !== stageKey || demonstration !== null) {
      stageKey = nextKey;
      demonstration = null;
      const token = ++generation;
      const previousStage = lastStage;
      lastStage = id;
      const graceful = ['pour', 'rinse'].includes(previousStage)
        && ['bloom', 'wait_level', 'drawdown', 'discard_rinse'].includes(id);
      const enter = () => {
        if (!stopped && active && !blocked && generation === token) {
          Promise.resolve(stage.enterStage(id, options)).catch(() => {});
        }
      };
      if (graceful) Promise.resolve(stage.finishCurrentAction()).then(enter, enter);
      else enter();
    }
    if (state.timed_finish_hint && !previous.timed_finish_hint && phase === 'drawdown')
      stage.setInteraction('ask_last_drip', {owner:'hint'});
  }

  function demonstrate(stageId = 'current', options = {}) {
    const currentStage = STAGES[snapshot.choosing_bean ? 'choose_bean' : snapshot.phase];
    const id = stageId === 'current' ? currentStage : stageId;
    if (!active || stopped || blocked || safetyKind || !Object.values(STAGES).includes(id)) return;
    if (id === 'pour' && currentOptions?.mode === 'hold') return;
    const token = ++generation;
    demonstration = token;
    // Returning to a different action, or rejoining observed water flow, requires
    // a fresh entry. A completed replay of the same ordinary step can stay settled.
    if (id !== currentStage || currentOptions?.loopMiddle || lastStage !== currentStage) stageKey = null;
    lastStage = id;
    return Promise.resolve(stage.enterStage(id, {
      round: options.round ?? currentOptions?.round ?? 1,
      rounds: snapshot.target_pours ?? 2, grams: snapshot.dose_grams, bloomSeconds: snapshot.bloom_seconds ?? 20,
      mode: 'play', loopMiddle: false, singlePass: true, transition: 'auto',
      startFrom: options.startFrom ?? (id === currentStage ? currentOptions?.startFrom : 'begin'),
    })).catch(() => {
      if (demonstration === token) stageKey = null;
    }).finally(() => {
      if (demonstration !== token) return;
      demonstration = null;
      applyServerState(snapshot, stateOptions);
    });
  }

  return {applyServerState, demonstrate, reset,
    getState: () => ({stageId:lastStage, active, blocked}),
    dispose() {reset(); stopped = true;}};
}
