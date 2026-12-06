/**
 * Thin adapter mapping backend Coach.snapshot() / rtc_progress / rtc_guidance /
 * RTC playback events directly onto the clean BrewStage API.
 *
 * Handles all state-machine nuances cleanly:
 *  - Mid-brew jumps & manual overrides (auto diff flight)
 *  - Pouring with loopMiddle: true + finishCurrentAction() on flow stop
 *  - Early/extra/overflow/tipped/missing_paper/missing_grounds safety interactions
 *    (never erroneously plays a pour animation during early/extra warnings!)
 *  - Confirm safety lock & connection_gap + nod_resume recovery
 *  - Paper quality correction (fix_paper + pinned paper_wall PiP)
 *  - Drawdown 30s timed_finish_hint (ask_last_drip) & delayed discard_rinse (hint_carafe)
 */

const PHASE_TO_STAGE = Object.freeze({
  acquire:           'idle',
  dripper:           'place_dripper',
  paper:             'place_paper',
  rinse:             'rinse',
  discard_rinse:     'discard_rinse',
  grounds:           'add_grounds',
  first_pour:        'pour',
  pouring:           'pour',
  wait:              'bloom',
  intermediate_wait: 'wait_level',
  next_pour:         'pour',
  drawdown:          'drawdown',
  done:              'serve',
});

export function createServerStateAdapter(stage) {
  let lastStageKey = null;
  let lastPhase = null;
  let wasPouring = false;
  let wasGap = false;
  let askedLastDrip = false;
  let safetyInsetPinned = false;
  let handoffToken = 0;

  function clearSafetyInset() {
    if (safetyInsetPinned) {
      safetyInsetPinned = false;
      stage.setInset(null, { mode: 'auto' });
    }
  }

  /**
   * Consume a backend Coach.snapshot() payload (the `state` field of WS/poll state messages).
   */
  function applyServerState(state, { active = true, interrupted = false } = {}) {
    if (!state || typeof state !== 'object') return;
    if (!active) {
      handoffToken += 1;
      lastStageKey = null;
      wasPouring = false;
      askedLastDrip = false;
      stage.clearInteraction();
      clearSafetyInset();
      return;
    }

    const phase = state.phase;
    const actionKey = state.rtc_progress?.phase === phase && state.rtc_progress?.fresh === true
      ? state.rtc_progress?.next_action?.key
      : null;
    const pending = Array.isArray(state.pending_actions) ? state.pending_actions : [];
    const gap = Boolean(interrupted || state.connection_gap);

    // 1. Confirm lock & connection gap handling.
    if (phase === 'confirm' || gap) {
      handoffToken += 1;
      wasGap = gap;
      stage.setHardBlocked(true);
      stage.setInteraction('confirm_lock', { owner: 'confirm-lock', held: true });
      lastPhase = phase;
      return;
    }
    stage.setHardBlocked(false);
    stage.clearInteraction('confirm-lock');
    if (wasGap) {
      wasGap = false;
      stage.setInteraction('nod_resume', { owner: 'hint' });
    }

    // 2. Visual occlusion / emergency stop-water / paper-quality overlays.
    const visualLost = state.visual_health?.status === 'lost' || actionKey === 'check_view';
    if (actionKey === 'stop_water') {
      stage.setInteraction('warn_stop_water', { owner: 'safety', held: true });
    } else if (visualLost) {
      stage.setHardBlocked(true);
      stage.setInteraction('listening', { owner: 'safety', held: true });
    } else if (pending.includes('paper_checked') || actionKey === 'check_paper') {
      stage.setInteraction('fix_paper', { owner: 'safety', held: true, focusTarget: 'paper' });
      stage.setInset('paper_wall', { mode: 'pinned' });
      safetyInsetPinned = true;
    } else {
      stage.clearInteraction('safety');
      clearSafetyInset();
    }

    // 3. Always update real-time countdown telemetry (bloom remaining seconds, step elapsed).
    stage.updateTelemetry({
      remaining: Number.isFinite(state.remaining) ? state.remaining : undefined,
      stepElapsed: Number.isFinite(state.step_elapsed) ? state.step_elapsed : undefined,
    });

    // 4. Drawdown 30s timed_finish_hint -> gentle ask_last_drip micro-interaction.
    if (phase === 'drawdown' && (state.timed_finish_hint || actionKey === 'check_last_drip')) {
      if (!askedLastDrip) {
        askedLastDrip = true;
        stage.setInteraction('ask_last_drip', { owner: 'hint', focusTarget: 'carafe' });
      }
    } else if (phase !== 'drawdown') {
      askedLastDrip = false;
    }

    // 5. Resolve target stage & options.
    const stageId = PHASE_TO_STAGE[phase];
    if (!stageId) return;

    const rounds = Number(state.target_pours) >= 2 ? Number(state.target_pours) : 3;
    const isPouring = phase === 'pouring';
    const round = isPouring
      ? Math.max(1, Number(state.pours) || 1)
      : phase === 'first_pour'
        ? 1
        : Math.min(rounds, Math.max(2, (Number(state.pours) || 1) + 1));

    // Determine mode & startFrom.
    let mode = 'play';
    let startFrom = 'begin';
    let loopMiddle = false;

    if (stageId === 'idle') {
      mode = 'hold';
    } else if (stageId === 'rinse' && actionKey === 'finish_rinse') {
      startFrom = 'mid_flow';
      loopMiddle = true;
    } else if (stageId === 'discard_rinse' && actionKey === 'return_dripper') {
      startFrom = 'return_only';
    } else if (stageId === 'pour') {
      if (isPouring) startFrom = 'mid_flow';
      // Do NOT play a pouring demo while safety warning or pending check is active.
      if (actionKey === 'stop_water' || pending.includes('paper_checked') || pending.includes('next_ready')) {
        mode = 'hold';
      } else if (isPouring) {
        loopMiddle = true;
      }
    }

    const stageKey = [stageId, round, mode, startFrom, loopMiddle].join(':');
    const stoppingPour = wasPouring && !isPouring;
    wasPouring = isPouring;

    if (stageKey !== lastStageKey) {
      const fast = isPouring || actionKey === 'stop_water';
      const firstInit = lastStageKey === null;
      lastStageKey = stageKey;
      const token = ++handoffToken;
      const enterOptions = {
        transition: firstInit ? 'instant' : fast ? 'fast' : 'auto',
        mode,
        startFrom,
        loopMiddle,
        round,
        rounds,
        remaining: Number.isFinite(state.remaining) ? state.remaining : undefined,
      };
      if (stageId === 'pour') {
        // The backend reports elapsed time in the observed pouring phase.
        // Time spent preparing for a first/next pour does not add water.
        enterOptions.observedPourSeconds = isPouring && Number.isFinite(state.step_elapsed)
          ? Math.max(0, state.step_elapsed) : 0;
      }
      const gracefulPourExit = stoppingPour
        && !actionKey
        && ['bloom', 'wait_level', 'drawdown'].includes(stageId);
      if (gracefulPourExit) {
        void stage.finishCurrentAction().then(result => {
          if (token === handoffToken && result?.reason !== 'disposed') {
            void stage.enterStage(stageId, enterOptions);
          }
        });
      } else {
        if (stoppingPour) void stage.finishCurrentAction();
        void stage.enterStage(stageId, enterOptions);
      }
    } else if (stoppingPour) {
      void stage.finishCurrentAction();
    }
    lastPhase = phase;
  }

  /**
   * Handle high-priority backend safety/guidance speech keys (Coach Event / rtc_guidance).
   */
  function applyGuidanceCue(key) {
    if (!key) return;
    if (['early', 'extra', 'overflow', 'pour_long'].includes(key)) {
      stage.setInteraction('warn_stop_water', { owner: 'safety' });
      if (key === 'overflow') {
        stage.setInset('coffee_bed', { mode: 'pinned' });
        safetyInsetPinned = true;
      }
    } else if (key === 'tipped') {
      stage.setInteraction('warn_stabilize', { owner: 'safety' });
    } else if (key === 'missing_paper' || key === 'missing_grounds') {
      stage.setInteraction('warn_missing_gear', { owner: 'safety', focusTarget: 'dripper' });
    } else if (['paper_open', 'paper_fit', 'paper_partial', 'paper_quality_check'].includes(key)) {
      stage.setInteraction('fix_paper', { owner: 'safety', focusTarget: 'paper' });
      stage.setInset('paper_wall', { mode: 'pinned' });
      safetyInsetPinned = true;
    } else if (['discard_rinse', 'discard_check'].includes(key) && (lastPhase === 'grounds' || lastPhase === 'first_pour')) {
      stage.setInteraction('hint_carafe', { owner: 'hint', focusTarget: 'carafe' });
    } else if (key === 'done_timer') {
      stage.setInteraction('ask_last_drip', { owner: 'hint', focusTarget: 'carafe' });
    } else if (['setup_wait', 'paper_wait', 'rinse_wait', 'grounds_wait', 'first_wait', 'late', 'next_check', 'drain_long'].includes(key)) {
      stage.setInteraction('nudge', { owner: 'hint' });
    }
  }

  /**
   * Handle RTC voice playback & user turn events.
   */
  function applyVoiceEvent(event) {
    if (!event) return;
    if (event.type === 'user_turn_start') {
      stage.setInteraction('listening', { owner: 'rtc-voice', held: true });
    } else if (event.type === 'user_turn_end') {
      stage.clearInteraction('rtc-voice');
    } else if (event.type === 'start') {
      if (event.kind === 'voice') {
        stage.setInteraction('answering', { owner: 'rtc-voice', held: true });
      } else if (event.kind === 'guidance' && event.key) {
        applyGuidanceCue(event.key);
      }
      stage.setSpeaking(0.55);
    } else if (event.type === 'end') {
      stage.clearInteraction('rtc-voice');
      stage.setSpeaking(0);
    }
  }

  return {
    applyServerState,
    applyGuidanceCue,
    applyVoiceEvent,
  };
}
