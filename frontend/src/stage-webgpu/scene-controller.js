import * as THREE from 'three/webgpu';
import { loadBearista } from './bear/bearista.js';
import { setupBrewer } from './scene/brewer.js';
import { installBrewGear } from './scene/gear.js';
import { loadGeometry } from './scene/geometry.js';
import { setupMotion } from './scene/motion.js';
import { PAPER_PLAY_SECONDS, paperPlayTime } from '../../../src/coffee_helper/static/paper-timing.js';
import { createLesson } from './scene/lesson.js';
import { getPourDuration, getPourTiming } from './scene/first-pour.js';
import { targetWorldState } from './scene/stage-formations.js';
import { FACE_TO_FACE_VIEW, MAT_TOP_Y } from './scene/brew-layout.js';
import { installBrewMat } from './scene/scale.js';
import { loadCarafeContact } from './scene/carafe-contact.js';
import { createStudioPipeline, setupStudio } from './scene/studio.js';

// Motion and material curves share this authored time axis. The host supplies
// progress; rendering another frame must never advance the lesson on its own.
const VIEWS = {
  flight:   { target: [-.42, 1.63, -.04], offset: [.67, 1.54, 6.84], fov: 44, minAspect: 1.22 },
  wide:     FACE_TO_FACE_VIEW,
  side:     { target: [-.85, 1.28, -.48], offset: [-5.30, 1.20, 3.65], fov: 39, minAspect: 1.25 },
  top:      { target: [-.16, 1.28, .02], offset: [.35, 3.9, 2.5], fov: 33, minAspect: 1.3 },
  bed:      { target: [.09, 1.36, 0], offset: [.88, 1.56, 3], fov: 32.5, minAspect: 1 },
  glass:    { target: [.09, .42, 0], offset: [.54, .31, 2.19], fov: 28.5, minAspect: 1.2 },
  portrait: { target: [0, 3.65, -1.15], offset: [.10, .12, 5.8], fov: 33, minAspect: 1.3 },
  cloth:    { target: [.22, 1.65, -1.05], offset: [.9, .48, 4.50], fov: 28, minAspect: 1.55 },
  work:     { target: [-.12, 1.38, -.23], offset: [1.0, 1.27, 7.3], fov: 34, minAspect: 1.22 },
  hands:    { target: [-.16, .94, -.08], offset: [2.8, 1.72, 4.45], fov: 35, minAspect: 1.32 },
  layout:   { target: [0, .60, -.12], offset: [.42, 4.92, 3.14], fov: 44, minAspect: 1.3 },
};
const UP = new THREE.Vector3(0, 1, 0);

export async function createPourScene(canvas, { signal, fitViewport = false, paperPhysics, insetAnchor = 'top-right', lockFaceToFace = false } = {}) {
  signal?.throwIfAborted();
  if (!navigator.gpu) throw new Error('当前浏览器未提供 WebGPU。');

  const renderer = new THREE.WebGPURenderer({ canvas, antialias: true, samples: 4 });
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(36, 1, .035, 65);
  const target = new THREE.Vector3();
  const offset = new THREE.Vector3();
  const sourceTarget = new THREE.Vector3();
  const sourceOffset = new THREE.Vector3();
  const resources = new Set();
  let studio, bear, gear, mat, carafeContact, pipeline, updateBrewer, updateMotion;
  let observer, frame = null, effectTimer, lastStamp, disposed = false, inView = true;
  let shot = lockFaceToFace ? 'wide' : 'film', sampleLesson, teachingFrame, sceneDirty = true;
  let customInset = null;
  let viewportWidth = 1, viewportHeight = 1, windowWidth = 1, windowHeight = 1;
  const liveStage = canvas.closest?.('#stageLive');

  function collect(root) {
    root.traverse(object => {
      if (object.isInstancedMesh) resources.add(object);
      if (object.geometry) resources.add(object.geometry);
      if (object.material) {
        const materials = Array.isArray(object.material) ? object.material : [object.material];
        for (const material of materials) resources.add(material);
      }
      if (object.shadow) resources.add(object.shadow);
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(frame);
    clearTimeout(effectTimer);
    observer?.disconnect();
    document.removeEventListener('visibilitychange', syncVisibility);
    signal?.removeEventListener('abort', dispose);
    bear?.dispose();
    collect(scene);
    pipeline?.dispose();
    for (const resource of resources) resource.dispose();
    resources.clear();
    mat?.dispose();
    gear?.dispose();
    studio?.dispose();
    carafeContact?.dispose();
    scene.clear();
    renderer.dispose();
  }

  function resize(width, height, pixelRatio = 1) {
    if (disposed || width <= 0 || height <= 0) return;
    renderer.setDrawingBufferSize(width, height, pixelRatio);
    viewportWidth = width;
    viewportHeight = height;
    if (liveStage && document.fullscreenElement === liveStage) {
      windowWidth = Number(liveStage.dataset.windowedWidth) || width;
      windowHeight = Number(liveStage.dataset.windowedHeight) || height;
    } else if (!liveStage || !window.matchMedia('(display-mode: fullscreen)').matches || windowHeight <= 1) {
      windowWidth = width;
      windowHeight = height;
    }
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    schedule();
  }

  function setBrewFrame(step, progress, context) {
    teachingFrame = sampleLesson(step, progress, context);
    schedule();
    const camera = shot === 'film' ? (teachingFrame.guidanceWeight>0 ? 'teacher' : teachingFrame.shot) : shot;
    return {label: teachingFrame.label, beat: teachingFrame.beat, camera, inset: teachingFrame.inset ?? null};
  }

  function setCustomFrame(nextFrame, insetSpec = null) {
    teachingFrame = nextFrame;
    customInset = insetSpec;
    schedule();
    return { label: nextFrame?.label ?? '', beat: nextFrame?.beat ?? 0, camera: 'wide', inset: insetSpec };
  }

  function setInsetOverride(insetSpec) {
    customInset = insetSpec;
    schedule(false);
  }

  function readFraming(view, focus, cameraOffset, target, offset) {
    const pose = VIEWS[view];
    if (focus) target.copy(focus);
    else {
      target.fromArray(pose.target);
      if (['top','bed','glass','layout','hands'].includes(view)) target.y += MAT_TOP_Y;
    }
    offset.fromArray(pose.offset);
    if (cameraOffset) offset.copy(cameraOffset);
    if (teachingFrame.pourState && ['bed', 'glass', 'portrait', 'cloth'].includes(view)) {
      const {t, round} = teachingFrame.pourState;
      offset.applyAxisAngle(UP, .036 * Math.sin(2 * Math.PI * t / getPourDuration(round)));
    }
  }

  function updateScene(delta) {
    gear.kettle.getWorldPosition(studio.kettleBase);
    gear.tastingCup.getWorldPosition(studio.cupBase);
    for (let part = gear.tastingCup; part; part = part.parent) {
      if (!part.visible) {
        studio.cupBase.y = 10;
        break;
      }
    }
    carafeContact.sync(gear.carafe);
    const characterMoving = teachingFrame.pourState
      ? bear.update(teachingFrame.pourState, delta) : bear.updateLesson(teachingFrame, delta);
    const film = shot === 'film';
    const view = film ? teachingFrame.shot : shot;
    const from = film && teachingFrame.cameraFrom;
    studio.setView(view,from?.shot,from?.blend);
    studio.setViewport(viewportWidth, viewportHeight, windowWidth, windowHeight);
    readFraming(view,film && teachingFrame.focus,film && teachingFrame.cameraOffset,target,offset);
    let {fov,minAspect} = VIEWS[view];
    if (from && from.blend < 1) {
      readFraming(from.shot,from.focus,from.offset,sourceTarget,sourceOffset);
      target.lerp(sourceTarget,1-from.blend);
      offset.lerp(sourceOffset,1-from.blend);
      fov=THREE.MathUtils.lerp(VIEWS[from.shot].fov,fov,from.blend);
      minAspect=THREE.MathUtils.lerp(VIEWS[from.shot].minAspect,minAspect,from.blend);
    }
    camera.position.copy(target).add(offset);
    // Hold the subject's horizontal framing as a full-window viewport narrows.
    const fittedHeight = fitViewport ? Math.min(viewportHeight, viewportWidth / minAspect) : viewportHeight;
    const windowedHeight = fitViewport ? Math.min(windowHeight, windowWidth / minAspect) : windowHeight;
    const zoom = Math.min(fittedHeight, windowedHeight) / viewportHeight;
    camera.lookAt(target);
    if (camera.fov !== fov || camera.zoom !== zoom) {
      camera.fov = fov;
      camera.zoom = zoom;
      camera.updateProjectionMatrix();
    }
    return characterMoving;
  }

  function schedule(sceneChanged = true) {
    if (sceneChanged) sceneDirty = true;
    if (pipeline && !disposed && !document.hidden && inView && frame === null) {
      clearTimeout(effectTimer);
      frame = requestAnimationFrame(animate);
    }
  }

  function animate(stamp) {
    frame = null;
    if (sceneDirty) {
      sceneDirty = updateScene(lastStamp === undefined ? 0 : Math.min((stamp - lastStamp) / 1000, .1));
      lastStamp = sceneDirty ? stamp : undefined;
    }
    const automatic = shot === 'film' || shot === 'wide';
    const insetSpec = customInset !== null
      ? customInset
      : (automatic
          ? (teachingFrame.inset ?? (teachingFrame.powderCloseup > 0
              ? { preset: 'coffee_bed', opacity: teachingFrame.powderCloseup }
              : 0))
          : 0);
    const nextEffectMs = pipeline.render(insetSpec);
    if (sceneDirty || nextEffectMs === 0) schedule(false);
    else if (Number.isFinite(nextEffectMs)) effectTimer = setTimeout(() => schedule(false), nextEffectMs);
  }

  function syncVisibility() {
    cancelAnimationFrame(frame);
    clearTimeout(effectTimer);
    frame = null;
    lastStamp = undefined;
    schedule();
  }

  try {
    resize(canvas.clientWidth || 1, canvas.clientHeight || 1, window.devicePixelRatio || 1);
    await renderer.init();
    signal?.throwIfAborted();
    if (!renderer.backend.isWebGPUBackend) throw new Error('无法使用 WebGPU 渲染设备。');

    const roots = await loadGeometry(THREE, signal);
    carafeContact = await loadCarafeContact(THREE, signal);
    [gear, mat] = await Promise.all([
      installBrewGear(THREE, roots, { signal, materialLibrary: renderer.library, paperPhysics }),
      installBrewMat(THREE, roots, { signal, carafeContact }),
    ]);
    signal?.throwIfAborted();
    scene.add(...Object.values(roots));
    // Some authored materials are uploaded for the reflection probe before they
    // are replaced by the water, glass and wood shaders.
    collect(scene);
    studio = await setupStudio(THREE, renderer, scene, roots.studio, { signal, carafeContact });
    signal?.throwIfAborted();
    bear = await loadBearista(scene, roots.kettle, { signal, gripTarget: gear.handleGrip });
    signal?.throwIfAborted();
    updateBrewer = setupBrewer(THREE, roots.brewer, gear.dripperPool);
    updateMotion = setupMotion(THREE, roots, gear.dripperPool);
    sampleLesson = createLesson(THREE, {scene, roots, gear, updateMotion, updateBrewer});
    studio.applyGearEnvironment(roots.brewer, gear.kettle);
    pipeline = createStudioPipeline(THREE, renderer, scene, camera, roots.kettle.userData.firstPourGeometry.bedCenter, { insetAnchor });
    // Pre-compile WebGPU pipelines for both main MRT and HalfFloat PiP passes across
    // all lazy water, rinsed-paper, coffee-bed, and liquid shaders before showing the stage.
    const timing1 = getPourTiming(1);
    const warmupCtx = (stageId, extra = {}) => {
      const world = targetWorldState(stageId, { mode: 'play', ...extra });
      return { persistentMode: lockFaceToFace, worldPoses: world.poses, worldContents: world.contents, ...extra };
    };
    const warmupFrames = [
      ['dripper',    0,                                           warmupCtx('place_dripper'),                          { preset: 'paper_wall', opacity: 1 }],
      ['rinse',      4.05 / 12.5,                                 warmupCtx('rinse'),                                  { preset: 'paper_wall', opacity: 1 }],
      ['first_pour', 6.25 / timing1.duration,                     warmupCtx('pour', { round: 1 }),                     { preset: 'coffee_bed', opacity: 1 }],
      ['first_pour', (timing1.drops[0] + .03) / timing1.duration, warmupCtx('pour', { round: 1 }),                     { preset: 'coffee_bed', opacity: 1 }],
      ['next_pour',  0.25,                                        warmupCtx('wait_level', { round: 3, waiting: true }), { preset: 'coffee_bed', opacity: 1 }],
      ['discard',    5.2 / 11,                                    warmupCtx('discard_rinse'),                          { preset: 'coffee_bed', opacity: 1 }],
      ['drawdown',   0.75,                                        warmupCtx('serve', { phase: 'done' }),               { preset: 'coffee_bed', opacity: 1 }],
    ];
    for (const [step, progress, ctx, insetSpec] of warmupFrames) {
      // Let RTC capture, playback receipts and browser input run between
      // pipeline samples. The WebGPU poses and warmup order stay identical.
      await new Promise(resolve => setTimeout(resolve, 0));
      signal?.throwIfAborted();
      teachingFrame = sampleLesson(step, progress, ctx);
      updateScene(0);
      pipeline.render(insetSpec);
    }
    signal?.throwIfAborted();
    teachingFrame = sampleLesson('dripper', 0);
    updateScene(0);
    pipeline.render(0);

    observer = new IntersectionObserver(([entry]) => {
      inView = entry.isIntersecting;
      syncVisibility();
    });
    observer.observe(canvas);
    document.addEventListener('visibilitychange', syncVisibility);
    signal?.addEventListener('abort', dispose, { once: true });
    syncVisibility();

    const kit = sampleLesson.stageKit;
    const targets = {
      carafe: gear.carafe,
      dripper: gear.dripper,
      kettle: gear.kettle,
      paper: gear.paper,
      mat: mat.model,
      dock: kit.utensils.dock,
      rack: kit.utensils.rack,
      pail: kit.utensils.pail,
      dose_cup: kit.utensils.dose_cup,
      cup: kit.utensils.cup,
    };
    function highlight(target, options) {
      if (disposed || !Object.hasOwn(targets, target)) return false;
      pipeline.highlight(targets[target], options);
      schedule(false);
      return true;
    }
    return {
      rig: bear.rig,
      stageKit: kit,
      THREE,
      sampleLesson,
      paperDropWindow:gear.paperRigid ? {
        from:paperPlayTime(gear.paperRigid.release)/PAPER_PLAY_SECONDS,
        until:paperPlayTime(gear.paperRigid.seat)/PAPER_PLAY_SECONDS,
      } : null,
      resize,
      setBrewFrame,
      setCustomFrame,
      setInsetOverride,
      setInsetAnchor(anchor) { pipeline.setInsetAnchor(anchor); schedule(false); },
      highlight,
      setShot(value) {
        if (lockFaceToFace) return;
        if (value === 'film' || Object.hasOwn(VIEWS, value)) {
          shot = value;
          schedule();
        }
      },
      setMaterials(value) {
        bear.setMaterials(value);
        schedule();
      },
      setSpeaking(value) {
        bear.setSpeaking(value);
        schedule();
      },
      setLipsyncTrack(track) {
        bear.setLipsyncTrack(track);
        schedule();
      },
      setLipWeights(vowels) {
        bear.setLipWeights?.(vowels);
        schedule();
      },
      setLipFrame52(values) {
        bear.setLipFrame52?.(values);
        schedule();
      },
      gesture(name) {
        bear.gesture(name);
        schedule();
      },
      blendPose(duration) {
        bear.blendPose(duration);
        schedule();
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
