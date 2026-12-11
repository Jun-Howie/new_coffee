import {createImmersiveStageAdapter} from './immersive-stage-adapter.js';

/** WebGPU stage only. A missing GPU or a failed scene never mounts a WebGL rig. */
export function createBrewDemo(host, options = {}) {
  const {loadStage = () => import('./stage-webgpu/index.js'),
    createAdapter = createImmersiveStageAdapter,
    supportsWebGPU = () => globalThis.isSecureContext && Boolean(globalThis.navigator?.gpu),
  } = options;

  let stage = null, adapter = null, loading = null, generation = 0;
  let state = null, stateOptions = {}, track = null, speaking = 0, mood = null;
  let lastPlayback = null, voiceStatus = null, held = false;
  let lipMode = null, lipFrame = null, lipWeights = null;
  let motionContext = {}, displayedOptions = {}, replayContext = null;
  let pendingStage = null;
  let pendingStageDemo = null;
  let unavailable = false;

  function status(value) {
    host.dataset.rigStatus = value;
    options.onStatus?.({status: value, fallback: false});
  }
  function markUnavailable() {
    unavailable = true;
    status('unavailable');
  }
  if (!supportsWebGPU()) markUnavailable();

  async function ensure() {
    if (unavailable || stage) return stage;
    if (loading) return loading;
    const own = generation;
    status('loading');
    loading = (async () => {
      let candidate;
      try {
        const module = await loadStage();
        if (own !== generation || unavailable) return null;
        candidate = module.createBrewStage(host, {fitViewport: true});
        pendingStage = candidate;
        await candidate.ready;
        if (own !== generation || unavailable) return null;
        pendingStage = null;
        stage = candidate;
        const enterStage = stage.enterStage.bind(stage);
        stage.enterStage = (id, stageOptions) => {
          host.dataset.stage = id;
          displayedOptions = stageOptions || {};
          replayContext = displayedOptions.singlePass ? {...motionContext} : null;
          return enterStage(id, stageOptions);
        };
        adapter = createAdapter(stage);
        host.dataset.rigRenderer = 'webgpu';
        stage.setLipsyncTrack(track);
        stage.setSpeaking(held ? 0 : speaking);
        applyLip();
        if (mood) stage.setMood(mood);
        stage.on('beat', ({stage: stageId, beatIndex, label}) => {
          options.onBeat?.(beatIndex, Boolean(stage.getState().acting));
          const step = ({place_dripper:'dripper',place_paper:'paper',discard_rinse:'discard',
            add_grounds:'grounds',pour:(displayedOptions.round ?? motionContext.round) === 1 ? 'first_pour' : 'next_pour',
            wait_level:'next_pour',serve:'drawdown'})[stageId] || stageId;
          const context = {...(replayContext || motionContext)};
          if (displayedOptions.round != null) context.round = displayedOptions.round;
          options.onMotion?.({step, context, label, camera: 'wide'});
        });
        if (state) adapter.applyServerState(state, stateOptions);
        if (voiceStatus) adapter.applyVoiceStatus?.(voiceStatus);
        if (pendingStageDemo) {
          const queued = pendingStageDemo;
          pendingStageDemo = null;
          adapter.demonstrate?.(queued.stageId, queued.options);
        }
        status('ready');
        return stage;
      } catch (_) {
        if (own !== generation) return null;
        try { candidate?.dispose?.(); } catch (_) {}
        pendingStage = null;
        stage = adapter = null;
        markUnavailable();
        return null;
      } finally {
        if (own === generation) loading = null;
      }
    })();
    return loading;
  }
  function applyLip() {
    if (!stage || !lipMode) return;
    if (lipMode === 'frame') stage.setLipFrame52?.(lipFrame);
    else stage.setLipWeights?.(lipWeights);
  }
  function clearLipFrame() {
    lipMode = 'frame';
    lipFrame = null;
    stage?.setLipFrame52?.(null);
    pendingStage?.setLipFrame52?.(null);
  }
  return {
    prepareStart() {
      clearLipFrame();
      if (unavailable) return 'unavailable';
      return 'webgpu';
    },
    applyServerState(next, nextOptions = {}) {
      state = next;
      if (nextOptions.active === false) pendingStageDemo = null;
      stateOptions = {...nextOptions, interrupted: nextOptions.interrupted || Boolean(globalThis.document?.hidden)};
      if (adapter) adapter.applyServerState(next, stateOptions);
      else if (!unavailable && nextOptions.active !== false) void ensure();
    },
    applyPlayback(event) {
      if (event.type === 'start') {
        lastPlayback = event; held = false;
        host.dataset.rigSpeaking = String(speaking > 0);
        stage?.setSpeaking(speaking);
      } else if (event.type === 'end' && lastPlayback?.playbackId === event.playbackId) {
        lastPlayback = null;
      }
      if (event.type === 'hold') {
        if (lastPlayback?.playbackId !== event.playbackId) return;
        held = event.held === true;
        host.dataset.rigSpeaking = String(!held && speaking > 0);
        stage?.setSpeaking(held ? 0 : speaking);
        if (held) clearLipFrame();
      } else if (event.type === 'end' && !lastPlayback) held = false;
    },
    applyVoiceStatus(value) {
      voiceStatus = value ?? null;
      adapter?.applyVoiceStatus?.(voiceStatus);
    },
    show() {
      if (unavailable) return;
      if (!state?.phase && stateOptions.active !== false) void ensure();
    },
    play() {
      if (!unavailable && !state?.phase && stateOptions.active !== false) void ensure();
      return Promise.resolve({reason: unavailable ? 'unavailable' : 'completed'});
    },
    demonstrateStage(stageId, stageOptions = {}) {
      if (unavailable) return;
      if (adapter?.demonstrate) return adapter.demonstrate(stageId, stageOptions);
      pendingStageDemo = {stageId, options: stageOptions};
      if (stateOptions.active !== false) void ensure();
    },
    syncSpeechStage(text) {
      return adapter?.syncSpeechStage?.(text) ?? false;
    },
    presentUtensils(items) {
      return adapter?.presentUtensils?.(items) ?? false;
    },
    highlight(target, highlightOptions) {
      if (stage?.highlight) return stage.highlight(target, highlightOptions);
      return false;
    },
    replay() { return adapter?.demonstrate('current'); },
    pause() {
      clearLipFrame();
      if (state && adapter) adapter.applyServerState(state, {...stateOptions, interrupted: true});
    },
    stop() {},
    setContext(context) { motionContext = {...context}; },
    setLipsyncTrack(value) {
      track = value?.readyState === 'ended' ? null : value;
      stage?.setLipsyncTrack(track);
    },
    setSpeaking(value) {
      speaking = Math.max(0, Math.min(1, Number(value) || 0));
      host.dataset.rigSpeaking = String(!held && speaking > 0);
      stage?.setSpeaking(held ? 0 : speaking);
    },
    setLipFrame52(values) {
      lipMode = 'frame';
      lipFrame = values ?? null;
      stage?.setLipFrame52?.(lipFrame);
      pendingStage?.setLipFrame52?.(lipFrame);
    },
    setLipWeights(vowels) {
      lipMode = 'weights';
      lipWeights = vowels ?? null;
      stage?.setLipWeights?.(lipWeights);
      pendingStage?.setLipWeights?.(lipWeights);
    },
    setMood(value, holdMs) { mood = value; stage?.setMood(value, holdMs); },
    setPaperCue() {},
    dispose() {
      generation++;
      clearLipFrame();
      pendingStage?.dispose(); pendingStage = null;
      adapter?.dispose?.(); stage?.dispose();
      stage = adapter = loading = null;
      pendingStageDemo = null;
      state = lastPlayback = voiceStatus = track = null;
      motionContext = {}; speaking = 0; held = false;
      delete host.dataset.rigRenderer;
      delete host.dataset.stage;
      host.dataset.rigSpeaking = 'false';
      status('stopped');
    },
  };
}
