import {createBrewDemo as createLegacyDemo} from './brew-demo.js';
import {createImmersiveStageAdapter} from './immersive-stage-adapter.js';

/** Keep the live stage independent from the voice connection and preview controls. */
export function createBrewDemo(host, options = {}) {
  const {preview = false, loadStage = () => import('./stage-webgpu/index.js'),
    createAdapter = createImmersiveStageAdapter, createLegacy = createLegacyDemo,
    supportsWebGPU = () => globalThis.isSecureContext && Boolean(globalThis.navigator?.gpu),
    ...legacyOptions} = options;
  if (preview || !supportsWebGPU()) return createLegacy(host, {...legacyOptions,
    onStatus: event => {
      if (event.status === 'ready') host.dataset.rigRenderer = 'webgl';
      options.onStatus?.(event);
    }});

  let legacy = null, stage = null, adapter = null, loading = null, generation = 0;
  let state = null, stateOptions = {}, track = null, speaking = 0, mood = null;
  let lastPlayback = null, lastHold = null, voiceStatus = null, held = false;
  let lipMode = null, lipFrame = null, lipWeights = null;
  let motionContext = {}, lastShown = null;
  let pendingStage = null;
  let pendingStageDemo = null;
  const fallback = () => {
    if (!legacy) {
      legacy = createLegacy(host, {...legacyOptions, onStatus: event => {
        if (event.status === 'ready') host.dataset.rigRenderer = 'webgl';
        options.onStatus?.({...event, fallback: true});
      }});
      legacy.setLipsyncTrack?.(track);
      legacy.setSpeaking?.(speaking);
      if (mood) legacy.setMood?.(mood);
    }
    return legacy;
  };
  function status(value) {
    host.dataset.rigStatus = value;
    options.onStatus?.({status: value, fallback: value === 'unavailable'});
  }
  async function ensure() {
    if (stage || legacy) return stage || legacy;
    if (loading) return loading;
    const own = generation;
    status('loading');
    loading = (async () => {
      let candidate;
      try {
        const module = await loadStage();
        if (own !== generation) return null;
        candidate = module.createBrewStage(host, {fitViewport: true});
        pendingStage = candidate;
        await candidate.ready;
        if (own !== generation) return null;
        pendingStage = null;
        stage = candidate;
        const enterStage = stage.enterStage.bind(stage);
        stage.enterStage = (id, options) => {
          host.dataset.stage = id;
          return enterStage(id, options);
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
            add_grounds:'grounds',pour:state?.phase === 'first_pour' ? 'first_pour' : 'next_pour',
            wait_level:'next_pour',serve:'drawdown'})[stageId] || stageId;
          options.onMotion?.({step, context: motionContext, label, camera: 'wide'});
        });
        if (state) adapter.applyServerState(state, stateOptions);
        if (pendingStageDemo) {
          const queued = pendingStageDemo;
          pendingStageDemo = null;
          adapter.demonstrate?.(queued.stageId, queued.options);
        }
        if (lastPlayback) adapter.applyPlayback(lastPlayback);
        if (lastHold) adapter.applyPlayback(lastHold);
        if (voiceStatus) forwardVoiceStatus(voiceStatus);
        status('ready');
        return stage;
      } catch (_) {
        if (own !== generation) return null;
        candidate?.dispose?.();
        pendingStage = null;
        stage = adapter = null;
        status('unavailable');
        const model = fallback();
        if (state) model.show?.(legacyStep(state), {});
        return model;
      } finally {
        if (own === generation) loading = null;
      }
    })();
    return loading;
  }
  function forwardVoiceStatus(value) {
    if (value && typeof value === 'object' && ('input' in value || 'output' in value))
      adapter?.applyVoiceState?.(value);
    else adapter?.applyVoiceStatus?.(value);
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
  function legacyStep(snapshot) {
    return ({acquire:'dripper',dripper:'dripper',paper:'paper',rinse:'rinse',
      discard_rinse:'discard',grounds:'grounds',first_pour:'first_pour',
      pouring:snapshot.pours > 1 ? 'next_pour' : 'first_pour',wait:'bloom',
      intermediate_wait:'next_pour',next_pour:'next_pour',drawdown:'drawdown',done:'drawdown'})[snapshot.phase] || 'dripper';
  }
  return {
    prepareStart() {
      clearLipFrame();
      if (stage) return 'webgpu';
      generation++;
      pendingStage?.dispose(); pendingStage = null;
      loading = null;
      const model = fallback();
      if (lastShown) model.show(lastShown.step, lastShown.context);
      else if (state) model.show?.(legacyStep(state), motionContext);
      return 'webgl';
    },
    applyServerState(next, nextOptions = {}) {
      state = next; stateOptions = {...nextOptions, interrupted: nextOptions.interrupted || Boolean(globalThis.document?.hidden)};
      if (adapter) adapter.applyServerState(next, stateOptions);
      else if (!legacy && nextOptions.active !== false) void ensure();
    },
    applyPlayback(event) {
      if (event.type === 'start') {
        lastPlayback = event; lastHold = null; held = false;
        host.dataset.rigSpeaking = String(speaking > 0);
        stage?.setSpeaking(speaking);
      }
      else if (event.type === 'end' && lastPlayback?.playbackId === event.playbackId) {
        lastPlayback = lastHold = null;
      }
      if (event.type === 'hold') {
        lastHold = event;
        held = event.held === true;
        host.dataset.rigSpeaking = String(!held && speaking > 0);
        stage?.setSpeaking(held ? 0 : speaking);
        if (held) clearLipFrame();
      } else if (event.type === 'end') held = false;
      adapter?.applyPlayback(event);
    },
    show(step, context) {
      lastShown = {step, context};
      if (legacy) return legacy.show(step, context);
      if (!state?.phase && stateOptions.active !== false) void ensure();
    },
    play(step, settings) {
      lastShown = {step, context: settings?.context || motionContext};
      if (legacy) return legacy.play(step, settings);
      if (!state?.phase && stateOptions.active !== false) void ensure();
      return Promise.resolve({reason: 'completed'});
    },
    applyVoiceStatus(value) { voiceStatus = value; forwardVoiceStatus(value); },
    demonstrateStage(stageId, options = {}) {
      if (adapter?.demonstrate) return adapter.demonstrate(stageId, options);
      if (legacy) return;
      pendingStageDemo = {stageId, options};
      if (stateOptions.active !== false) void ensure();
    },
    replay() { return stage?.replay(); },
    stop() { legacy?.stop(); },
    pause() {
      clearLipFrame();
      legacy?.stop();
      if (state && adapter) adapter.applyServerState(state, {...stateOptions, interrupted: true});
    },
    setContext(context) { motionContext = {...context}; legacy?.setContext?.(context); },
    setLipsyncTrack(value) {
      track = value?.readyState === 'ended' ? null : value;
      stage?.setLipsyncTrack(track); legacy?.setLipsyncTrack?.(track);
    },
    setSpeaking(value) {
      speaking = Math.max(0, Math.min(1, Number(value) || 0));
      host.dataset.rigSpeaking = String(!held && speaking > 0);
      stage?.setSpeaking(held ? 0 : speaking); legacy?.setSpeaking?.(held ? 0 : speaking);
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
    highlight(target, options) {
      if (stage?.highlight) return stage.highlight(target, options);
      return false;
    },
    setMood(value, holdMs) { mood = value; stage?.setMood(value, holdMs); legacy?.setMood?.(value, holdMs); },
    setPaperCue(value) { legacy?.setPaperCue?.(value); },
    dispose() {
      generation++;
      clearLipFrame();
      pendingStage?.dispose(); pendingStage = null;
      adapter?.dispose?.(); stage?.dispose(); legacy?.dispose();
      stage = adapter = legacy = loading = null; pendingStageDemo = null;
      state = lastPlayback = lastHold = track = voiceStatus = null; motionContext = {}; lastShown = null; speaking = 0; held = false;
      delete host.dataset.rigRenderer;
      delete host.dataset.stage;
      host.dataset.rigSpeaking = 'false';
      status('stopped');
    },
  };
}
