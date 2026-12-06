/** Projects authoritative Coffee state and heard RTC events onto the visual stage. */
const STAGES = {
  choose_bean: 'idle', acquire: 'place_dripper', dripper: 'place_dripper',
  paper: 'place_paper', rinse: 'rinse', discard_rinse: 'discard_rinse',
  grounds: 'add_grounds', first_pour: 'pour', pouring: 'pour',
  wait: 'bloom', intermediate_wait: 'wait_level', next_pour: 'pour',
  drawdown: 'drawdown', done: 'serve',
};
const LESSON_TEXT = {
  choose_bean: /今天想喝|选.*豆|喝.*咖啡/,
  acquire: /分享壶|滤杯/, dripper: /分享壶|滤杯/, paper: /滤纸/,
  rinse: /润湿|润纸|贴好|贴壁/, discard_rinse: /润纸水|倒掉|放回/,
  grounds: /咖啡粉|加粉|粉床/, first_pour: /注水|水流|粉床/,
  pouring: /注水|水流|停水/, wait: /闷蒸|倒计时|等待/,
  intermediate_wait: /水位|水面|等待/, next_pour: /注水|水位/,
  drawdown: /滴滤|最后一滴|等待/, done: /完成|品尝|出杯/,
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
  let playing = null, voiceStatus = 'idle', safetyKind = null, paperPinned = false;
  const retired = new Set();

  function syncPaperInset() {
    const pin = safetyKind === 'fix_paper' || playing?.warning === 'fix_paper';
    if (pin === paperPinned) return;
    paperPinned = pin;
    if (pin) stage.setInset?.('paper_wall', {mode: 'pinned'});
    else stage.setInset?.(null, {mode: 'auto'});
  }

  function interaction() {
    if (!active || blocked) {
      stage.clearInteraction('rtc-voice');
      return;
    }
    if (voiceStatus === 'listening') {
      stage.setInteraction('listening', {owner: 'rtc-voice', held: true});
    } else if (playing) {
      if (playing.held) stage.setInteraction('listening', {owner: 'rtc-voice', held: true});
      else if (playing.teaching) stage.clearInteraction('rtc-voice');
      else stage.setInteraction('answering', {owner: 'rtc-voice', held: true});
    } else if (['listening', '正在倾听'].includes(voiceStatus)) {
      stage.setInteraction('listening', {owner: 'rtc-voice', held: true});
    } else {
      stage.clearInteraction('rtc-voice');
    }
  }

  function reset() {
    generation++;
    active = false; blocked = false; snapshot = {}; stateOptions = {}; stageKey = null; lastStage = null;
    playing = null; voiceStatus = 'idle'; safetyKind = null; retired.clear();
    stage.clearInteraction('rtc-voice'); stage.clearInteraction('safety');
    stage.clearInteraction('playback-safety');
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
      stageKey = null;
      stage.setInteraction('confirm_lock', {owner: 'confirm-lock', held: true});
      interaction();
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
    // paper_checked is an ordinary pending check, not evidence of a bad filter.
    stage.updateTelemetry({remaining: finite(state.remaining) ? state.remaining : undefined,
      stepElapsed: finite(state.step_elapsed) ? state.step_elapsed : undefined});
    const id = STAGES[phase];
    if (!id) return;
    const rounds = finite(state.target_pours) ? Math.max(2, state.target_pours) : 2;
    const completed = finite(state.pours) ? state.pours : 0;
    const round = phase === 'pouring' ? Math.max(1, completed)
      : phase === 'next_pour' ? Math.min(rounds, completed + 1) : Math.max(1, completed);
    const flowing = phase === 'pouring';
    const pending = Array.isArray(state.pending_actions) ? state.pending_actions : [];
    const unsafePour = id === 'pour' && (pending.includes('next_ready')
      || state.voice_preparation_pending || pending.includes('paper_checked'));
    const hold = Boolean(warning || playing?.warning || unsafePour);
    const mode = hold ? 'hold' : 'play';
    const options = {round, rounds, mode, loopMiddle: flowing && !hold,
      startFrom: phase === 'pouring' ? 'mid_flow' : key === 'return_dripper' ? 'return_only' : 'begin',
      transition: stageKey === null ? 'instant' : 'auto',
      remaining: finite(state.remaining) ? state.remaining : undefined,
      bloomSeconds: finite(state.bloom_seconds) ? state.bloom_seconds : 20};
    if (phase === 'first_pour') options.round = 1;
    if (phase === 'pouring' && finite(state.step_elapsed)) options.observedPourSeconds = state.step_elapsed;
    const nextKey = [id, options.round, rounds, mode, options.loopMiddle, options.startFrom].join(':');
    if (nextKey !== stageKey) {
      stageKey = nextKey;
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
    interaction();
  }

  function demonstrate(stageId, options = {}) {
    if (stopped || blocked || !Object.values(STAGES).includes(stageId)) return;
    // Always replay, including the stage already on screen. stageKey stays on
    // the authoritative phase: a clock update must not cancel the bear, and a
    // later Coach.phase change still enters because its key is different.
    generation += 1;
    lastStage = stageId;
    return Promise.resolve(stage.enterStage(stageId, {
      round: 1, rounds: 2, mode: 'play', loopMiddle: false,
      startFrom: 'begin', transition: 'auto', ...options,
    })).catch(() => {});
  }

  function applyPlayback(event) {
    if (stopped || !event || typeof event.playbackId !== 'string') return;
    if (event.type === 'start') {
      if (retired.has(event.playbackId)) return;
      if (playing && playing.id !== event.playbackId) retired.add(playing.id);
      const phase = snapshot.choosing_bean ? 'choose_bean' : snapshot.phase;
      const expected = LESSON_TEXT[phase];
      const teaching = event.kind === 'guidance' || event.kind === 'preview'
        || Boolean(expected && expected.test(event.text || '') && !/[？?]/.test(event.text || ''));
      const warning = SAFETY[event.key] || null;
      playing = {id: event.playbackId, teaching, warning};
      if (warning) stage.setInteraction(warning, {owner:'playback-safety', held:true});
      else stage.clearInteraction('playback-safety');
      syncPaperInset();
      if (active) applyServerState(snapshot, stateOptions);
      else interaction();
    } else if (event.type === 'hold') {
      if (playing?.id !== event.playbackId) return;
      playing.held = event.held === true;
      interaction();
    } else if (event.type === 'end') {
      retired.add(event.playbackId);
      if (retired.size > 128) retired.delete(retired.values().next().value);
      if (playing?.id !== event.playbackId) return;
      playing = null;
      stage.clearInteraction('playback-safety');
      syncPaperInset();
      if (event.reason !== 'completed') voiceStatus = 'listening';
      if (active) applyServerState(snapshot, stateOptions);
      else interaction();
    }
  }

  function applyVoiceStatus(status) {
    if (stopped) return;
    if (status && typeof status === 'object' && 'input' in status) {
      applyVoiceState(status);
      return;
    }
    voiceStatus = typeof status === 'string' ? status : status?.status || 'idle';
    interaction();
  }
  function applyVoiceState(value) {
    if (stopped || !value || typeof value !== 'object') return;
    voiceStatus = value.input === 'speaking' ? 'listening' : 'idle';
    interaction();
  }
  return {applyServerState, applyPlayback, applyVoiceStatus, applyVoiceState, demonstrate, reset,
    getState: () => ({stageId:lastStage, active, blocked, playbackId:playing?.id || null}),
    dispose() {reset(); stopped = true;}};
}
