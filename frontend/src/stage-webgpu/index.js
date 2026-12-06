import { createPourScene } from './scene-controller.js';
import { applyUtensilPosesToScene } from './brew-stage.js';
import { lessonDuration, lessonStartTime } from './scene/lesson.js';
export { createBrewStage } from './brew-stage.js';
export { createServerStateAdapter } from './server-state-adapter.js';
export { FORMATIONS, LANE_SLOTS, STAGE_IDS, STAGE_SPECS, targetWorldState } from './scene/stage-formations.js';
export { diffWorldPoses, planUtensilFlight, sampleFlight } from './scene/flight-planner.js';
export { INSET_PRESETS, resolveInsetState } from './scene/detail-inset.js';
export { INTERACTION_SPECS, LOOP_WINDOWS, createInteractionStack, mapLoopableTime } from './scene/stage-interactions.js';

/** Legacy + teaching timeline adapter used by brew-demo.js and the standalone React preview. */
export async function createRiggedBearista(host, { signal, fitViewport = false,
  paperPhysics = new URLSearchParams(window.location.search).get('paperPhysics'),
  insetAnchor = 'top-right', lockFaceToFace = false, initialWorld } = {}) {
  const canvas = document.createElement('canvas');
  canvas.dataset.renderer = 'webgpu';
  canvas.setAttribute('aria-label', '小熊手冲教学演示');
  host.append(canvas);
  let scene;
  let observer;

  function resize() {
    const { width, height } = canvas.getBoundingClientRect();
    if (width && height) scene.resize(width, height, window.devicePixelRatio || 1);
  }

  function dispose() {
    observer?.disconnect();
    window.removeEventListener('resize', resize);
    scene?.dispose();
    canvas.remove();
  }

  try {
    scene = await createPourScene(canvas, { signal, fitViewport, paperPhysics, insetAnchor, lockFaceToFace });
    signal?.throwIfAborted();
    if (initialWorld) applyUtensilPosesToScene(scene.stageKit, initialWorld.poses, initialWorld.contents);
    observer = new ResizeObserver(resize);
    observer.observe(host);
    window.addEventListener('resize', resize);
    resize();
  } catch (error) {
    dispose();
    throw error;
  }

  return {
    rig: scene.rig,
    paperDropWindow:scene.paperDropWindow,
    actionDurationMs(step, context) { return lessonDuration(step, context) * 1000; },
    actionStartMs(step, context) { return lessonStartTime(step, context) * 1000; },
    setBrewFrame: scene.setBrewFrame,
    setCustomFrame: scene.setCustomFrame,
    setInsetOverride: scene.setInsetOverride,
    setInsetAnchor: scene.setInsetAnchor,
    setLipsyncTrack: scene.setLipsyncTrack,
    setSpeaking: scene.setSpeaking,
    setLipWeights: vowels => scene.setLipWeights(vowels),
    setLipFrame52: values => scene.setLipFrame52(values),
    gesture: scene.gesture,
    setShot: scene.setShot,
    highlight: scene.highlight,
    setMaterials: scene.setMaterials,
    dispose,
  };
}
