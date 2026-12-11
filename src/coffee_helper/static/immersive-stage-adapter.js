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
const HIGHLIGHT_BY_PHASE = {
  dripper: 'dripper',
  paper: 'paper',
  rinse: 'kettle',
  discard_rinse: 'pail',
  grounds: 'dose_cup',
  done: 'cup',
};
const HIGHLIGHT_BY_TEXT = [
  ['dose_cup', /粉杯|豆杯|咖啡粉|倒粉|加粉/],
  ['pail', /废水桶|倒水桶|垃圾桶|倒掉.*水/],
  ['rack', /滤纸架|纸架/],
  ['dock', /暂放架|滤杯架(?!在)|放回.*架/],
  ['mat', /陶瓷垫|防滑垫|底座垫|杯垫/],
  ['paper', /滤纸/],
  ['dripper', /滤杯/],
  ['carafe', /分享壶|下壶|玻璃壶/],
  ['kettle', /手冲壶|细口壶|水壶|注水/],
  ['cup', /品尝杯|品鉴杯|纸杯|咖啡杯|出杯/],
];
const ACTION_STAGES = new Set([
  'place_dripper', 'place_paper', 'rinse', 'discard_rinse', 'add_grounds', 'pour', 'serve',
]);
const SPEECH_STAGE_PATTERNS = {
  place_dripper: /(?:分享壶|下壶).*(?:放稳|放好|摆好)|(?:放好|放稳|摆好).*(?:分享壶|下壶)|滤杯.*(?:架|放稳|放好|摆好)|(?:架上|架好|架稳|放好|放稳|摆好).*滤杯/,
  place_paper: /滤纸.*(?:撑开|放进|放入|放好|贴合|贴住|折)|(?:撑开|放进|放入|折好).*滤纸/,
  rinse: /(?:润湿|冲湿|打湿|淋湿|绕圈冲).*滤纸|(?:细水流|热水).*(?:润湿|滤纸)/,
  discard_rinse: /倒掉.*(?:润纸水|滤纸水|洗纸水|分享壶里的水)|(?:润纸水|滤纸水|洗纸水).*倒掉/,
  add_grounds: /咖啡粉.*(?:倒进|倒入|加入|放进|加好|平整)|(?:倒进|倒入|加入|倒入称好).*咖啡粉/,
  pour: /(?:开始|继续|进行|直接开始).*(?:第[一二三123][段轮])?注水|(?:大水流|细水流|画圈|绕圈).*注水|注水.*(?:累计到|看到).*(?:克|停)/,
  serve: /(?:移开|取下).*滤杯|滤杯.*(?:移开|取下)|(?:手冲就做好了|冲煮完成|享用吧)/,
};
const finite = value => typeof value === 'number' && Number.isFinite(value);

export function speechMentionsStage(text, stageId) {
  if (typeof text !== 'string' || !text.trim() || !ACTION_STAGES.has(stageId)) return false;
  if (/如果不|如果没|不放|不要|不能|先别|还没|尚未|[?？]/.test(text)) return false;
  return Boolean(SPEECH_STAGE_PATTERNS[stageId]?.test(text));
}

const INTRO_UTENSIL_PATTERNS = [
  ['kettle', /手冲壶|细口壶|水壶/],
  ['carafe', /分享壶|下壶|玻璃壶/],
  ['dripper', /滤杯/],
  ['paper', /滤纸/],
];
const INTRO_CUE = /这是|认识|介绍|手边|桌上|用到|用来|用于|负责/;

export function introUtensilsForSpeech(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  if (/如果不|如果没|不放|不要|不能|先别|[?？]/.test(text)) return [];
  if (speechMentionsStage(text, 'place_dripper') && !/这是/.test(text)) return [];
  if (!INTRO_CUE.test(text)) return [];
  const cutoff = text.search(/(?:现在|接下来|准备\d+|准备九十).*(?:先把|把).*(?:分享壶|滤杯)|(?:放好|放稳|摆好)(?:玻璃)?分享壶/);
  const scope = cutoff >= 0 ? text.slice(0, cutoff) : text;
  const found = [];
  for (const [id, pattern] of INTRO_UTENSIL_PATTERNS) {
    const idx = scope.search(pattern);
    if (idx >= 0) found.push([idx, id]);
  }
  found.sort((a, b) => a[0] - b[0]);
  return found.map(item => item[1]);
}

export function highlightTargetForPhase(phase) {
  return HIGHLIGHT_BY_PHASE[phase] || null;
}

export function highlightTargetForText(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  for (const [target, pattern] of HIGHLIGHT_BY_TEXT) {
    if (pattern.test(text)) return target;
  }
  return null;
}

export function createImmersiveStageAdapter(stage) {
  let snapshot = {}, stateOptions = {}, active = false, blocked = false, stopped = false;
  let stageKey = null, generation = 0, lastStage = null;
  let safetyKind = null, paperPinned = false;
  let demonstration = null, currentOptions = null;
  let motionToken = null, introToken = null, acquireSpeechReleased = false;
  let voiceStatus = 'idle', activePlayback = null;

  function isActionPlaying() {
    if (demonstration !== null || motionToken !== null || introToken !== null) return true;
    const live = stage.getState?.();
    return Boolean(live && ACTION_STAGES.has(live.stageId) && (live.acting || live.flying));
  }

  function syncVoiceInteraction() {
    if (!active || blocked) {
      stage.clearInteraction('rtc-voice');
      return;
    }
    if (voiceStatus === 'listening') {
      stage.setInteraction('listening', {owner: 'rtc-voice', held: true});
    } else if (voiceStatus === 'speaking') {
      if (isActionPlaying()) stage.clearInteraction('rtc-voice');
      else stage.setInteraction('answering', {owner: 'rtc-voice', held: true});
    } else if (activePlayback) {
      if (activePlayback.held) {
        stage.setInteraction('listening', {owner: 'rtc-voice', held: true});
      } else if (activePlayback.kind === 'voice') {
        if (isActionPlaying()) stage.clearInteraction('rtc-voice');
        else stage.setInteraction('answering', {owner: 'rtc-voice', held: true});
      } else {
        stage.clearInteraction('rtc-voice');
      }
    } else {
      stage.clearInteraction('rtc-voice');
    }
  }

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
    motionToken = null; introToken = null; acquireSpeechReleased = false;
    voiceStatus = 'idle'; activePlayback = null;
    stage.clearInteraction('rtc-voice');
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
      motionToken = null;
      introToken = null;
      stageKey = null;
      stage.setInteraction('confirm_lock', {owner: 'confirm-lock', held: true});
      syncVoiceInteraction();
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
    if (phase === 'choose_bean') acquireSpeechReleased = false;
    const deferAcquire = phase === 'acquire' && state.bean_selection_source === 'voice' && !acquireSpeechReleased;
    const id = deferAcquire ? 'idle' : STAGES[phase];
    if (!id) return;
    const rounds = finite(state.target_pours) ? Math.max(1, state.target_pours) : 3;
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
    const options = {round, rounds, grams: finite(state.dose_grams) ? state.dose_grams : 15, mode, loopMiddle: flowing && !hold,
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
      introToken = null;
      const token = ++generation;
      const previousStage = lastStage;
      lastStage = id;
      const graceful = ['pour', 'rinse'].includes(previousStage)
        && ['bloom', 'wait_level', 'drawdown', 'discard_rinse'].includes(id);
      const enter = () => {
        if (!stopped && active && !blocked && generation === token) {
          const playingAction = ACTION_STAGES.has(id) && options.mode !== 'hold';
          motionToken = playingAction ? token : null;
          syncVoiceInteraction();
          const pending = Promise.resolve(stage.enterStage(id, options)).catch(() => {});
          if (playingAction) {
            pending.finally(() => {
              if (motionToken === token) {
                motionToken = null;
                syncVoiceInteraction();
              }
            });
          }
        }
      };
      if (graceful) Promise.resolve(stage.finishCurrentAction()).then(enter, enter);
      else enter();
    }
    if (state.timed_finish_hint && !previous.timed_finish_hint && phase === 'drawdown')
      stage.setInteraction('ask_last_drip', {owner:'hint'});
    syncVoiceInteraction();
  }

  function applyVoiceStatus(status) {
    if (stopped) return;
    const previousVoice = voiceStatus;
    if (status && typeof status === 'object') {
      voiceStatus = status.input === 'listening' ? 'listening' : (status.output === 'speaking' ? 'speaking' : 'idle');
    } else if (typeof status === 'string') {
      voiceStatus = status;
    } else {
      voiceStatus = 'idle';
    }
    if (previousVoice === 'speaking' && voiceStatus !== 'speaking'
        && active && !blocked && snapshot.phase === 'acquire'
        && snapshot.bean_selection_source === 'voice' && !acquireSpeechReleased) {
      acquireSpeechReleased = true;
      applyServerState(snapshot, stateOptions);
      return;
    }
    syncVoiceInteraction();
  }

  function applyPlayback(event) {
    if (stopped || !event || typeof event.playbackId !== 'string') return;
    if (event.type === 'start') {
      activePlayback = {id: event.playbackId, kind: event.kind || 'voice', held: false};
      syncVoiceInteraction();
    } else if (event.type === 'hold' && activePlayback?.id === event.playbackId) {
      activePlayback = {...activePlayback, held: event.held === true};
      syncVoiceInteraction();
    } else if (event.type === 'end' && activePlayback?.id === event.playbackId) {
      activePlayback = null;
      syncVoiceInteraction();
    }
  }

  function demonstrate(stageId = 'current', options = {}) {
    const currentStage = STAGES[snapshot.choosing_bean ? 'choose_bean' : snapshot.phase];
    const id = stageId === 'current' ? currentStage : stageId;
    if (!active || stopped || blocked || safetyKind || !Object.values(STAGES).includes(id)) return;
    if (id === 'pour' && currentOptions?.mode === 'hold') return;
    const token = ++generation;
    demonstration = token;
    introToken = null;
    syncVoiceInteraction();
    // Returning to a different action, or rejoining observed water flow, requires
    // a fresh entry. A completed replay of the same ordinary step can stay settled.
    if (id !== currentStage || currentOptions?.loopMiddle || lastStage !== currentStage) stageKey = null;
    lastStage = id;
    return Promise.resolve(stage.enterStage(id, {
      round: options.round ?? currentOptions?.round ?? 1,
      rounds: snapshot.target_pours ?? 3, grams: snapshot.dose_grams ?? 15, bloomSeconds: snapshot.bloom_seconds ?? 20,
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

  function presentUtensils(items) {
    const list = (Array.isArray(items) ? items : [items]).filter(Boolean);
    if (!list.length || !active || stopped || blocked || safetyKind) return false;
    if (typeof stage.presentUtensil !== 'function') {
      stage.highlight?.(list[0], {selection: true});
      return true;
    }
    const token = ++generation;
    introToken = token;
    syncVoiceInteraction();
    const perItem = list.length > 1 ? 1.75 : 2.35;
    (async () => {
      for (const item of list) {
        if (stopped || !active || blocked || introToken !== token) return;
        await Promise.resolve(stage.presentUtensil(item, {duration: perItem, highlight: true})).catch(() => {});
      }
    })().finally(() => {
      if (introToken === token) {
        introToken = null;
        syncVoiceInteraction();
      }
    });
    return true;
  }

  function syncSpeechStage(text) {
    if (!active || stopped || blocked || safetyKind || typeof text !== 'string') return false;
    const phase = snapshot.choosing_bean ? 'choose_bean' : snapshot.phase;
    if (phase === 'acquire' && snapshot.bean_selection_source === 'voice' && !acquireSpeechReleased) {
      if (!speechMentionsStage(text, 'place_dripper')) {
        const introItems = introUtensilsForSpeech(text);
        if (introItems.length > 0) return presentUtensils(introItems);
        return false;
      }
      introToken = null;
      acquireSpeechReleased = true;
      applyServerState(snapshot, stateOptions);
      return true;
    }
    if (phase === 'dripper' && !speechMentionsStage(text, 'place_dripper')) {
      const introItems = introUtensilsForSpeech(text);
      if (introItems.length > 0 && motionToken === null && demonstration === null) {
        return presentUtensils(introItems);
      }
    }
    const currentStage = STAGES[phase];
    if (!ACTION_STAGES.has(currentStage) || !speechMentionsStage(text, currentStage)) return false;
    if (isActionPlaying()) {
      syncVoiceInteraction();
      return false;
    }
    void demonstrate(currentStage);
    return true;
  }

  return {applyServerState, applyVoiceStatus, applyPlayback, demonstrate, presentUtensils, syncSpeechStage, reset,
    getState: () => ({stageId:lastStage, active, blocked}),
    dispose() {reset(); stopped = true;}};
}
