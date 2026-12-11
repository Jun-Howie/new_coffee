/**
 * High-level business-facing 3D stage controller (`createBrewStage`).
 *
 * Unifies:
 *  - Constant FACE_TO_FACE_VIEW main framing
 *  - 3-1-3 symmetric persistent tabletop (all 9 utensils always visible, 0 Z-overlap)
 *  - Declarative diff & collision-free layered flight engine (arbitrary jumps, rollbacks, resets)
 *  - Clean 2-preset frameless PiP ('paper_wall' | 'coffee_bed', 4-tier priority)
 *  - Living breathing idle, loopable pour/rinse middle, and multi-owner safety/dialogue interactions
 */
import { createPourScene } from './scene-controller.js';
import { lessonDuration } from './scene/lesson.js';
import { DOSE_SECONDS } from './scene/dose-motion.js';
import { pourTake, restingBed, sampleLessonPour, WAIT_END_DRAIN } from './scene/lesson-pour.js';
import { getPourTiming, POUR_STREAM_ONSET } from './scene/first-pour.js';
import { matchPourLoopTime } from './scene/loop-pour-motion.js';
import { carafeFootprint, carafeHeight } from './scene/carafe-profile.js';
import { DRIPPER_Y0, PAPER_Y0 } from './scene/brew-layout.js';
import {
  DOCK_SEAT_OFFSET_Y,
  foldedPaperPose,
  STAGE_IDS,
  STAGE_SPECS,
  UTENSIL_IDS,
  resolveRepositionTargets,
  targetWorldState,
} from './scene/stage-formations.js';
import { planUtensilFlight, sampleFlight } from './scene/flight-planner.js';
import { resolveInsetState } from './scene/detail-inset.js';
import {
  LOOP_WINDOWS,
  applyStageInteraction,
  createInteractionStack,
  mapLoopableTime,
  sampleIdleFrame,
} from './scene/stage-interactions.js';

const CONTINUOUS_BED_STAGES = new Set(['add_grounds', 'pour', 'bloom', 'wait_level']);
const DEFAULT_RESTING_BEDS = {
  wet_bloom: restingBed(sampleLessonPour(1)),
  submerged: { ...restingBed(sampleLessonPour(1, 2)), bedFill: 0, bedDrain: WAIT_END_DRAIN },
  spent: { ...restingBed(sampleLessonPour(1, 3)), bedFill: 0, bedDrain: 1 },
};

function clonePoses(poses) {
  const out = {};
  for (const id of UTENSIL_IDS) {
    if (poses?.[id]) out[id] = { ...poses[id] };
  }
  return out;
}

function computePaperSeatOffset(kit, T) {
  const dripHome = kit?.rackDefaults?.[1]?.position;
  const paperHome = kit?.rackDefaults?.[2]?.position;
  const paperQuat = kit?.rackDefaults?.[2]?.quaternion;
  if (!dripHome || !paperHome || !paperQuat || !T?.Euler) return null;
  const euler = new T.Euler().setFromQuaternion(paperQuat, 'YXZ');
  return {
    dx: paperHome.x - dripHome.x,
    dy: paperHome.y - dripHome.y,
    dz: paperHome.z - dripHome.z,
    pitch: euler.x,
    yaw: euler.y,
    roll: euler.z,
  };
}

function captureLivePoses(kit, reference, T, paperSeatOffset = null) {
  if (!kit?.utensils) return clonePoses(reference);
  const out = clonePoses(reference);
  const bottomY = kit.roots?.kettle?.userData?.firstPourGeometry?.bottomY ?? 0;
  const euler = T?.Euler ? new T.Euler(0, 0, 0, 'YXZ') : null;
  for (const id of UTENSIL_IDS) {
    const node = id === 'kettle' ? kit.pivot : kit.utensils[id];
    if (!node) continue;
    const base = out[id] ?? { x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, mount: 'table' };
    let pitch = node.rotation?.x ?? 0;
    let yaw = node.rotation?.y ?? 0;
    let roll = node.rotation?.z ?? 0;
    if (euler && node.quaternion) {
      euler.setFromQuaternion(node.quaternion, 'YXZ');
      pitch = euler.x;
      yaw = euler.y;
      roll = euler.z;
    }
    out[id] = {
      ...base,
      x: node.position.x,
      y: id === 'kettle' ? node.position.y + bottomY : node.position.y,
      z: node.position.z,
      pitch,
      yaw,
      roll,
    };
  }
  // Infer true physical mount from live coordinates so interrupting near the end of
  // place_dripper / place_paper / serve never misreports stale entry mounts.
  if (out.dripper && out.dock) {
    const dCarafe = Math.hypot(out.dripper.x, out.dripper.y - DRIPPER_Y0, out.dripper.z);
    const dDock = Math.hypot(
      out.dripper.x - out.dock.x,
      out.dripper.y - (out.dock.y + DOCK_SEAT_OFFSET_Y),
      out.dripper.z - out.dock.z,
    );
    if (dCarafe < 0.15) out.dripper.mount = 'carafe';
    else if (dDock < 0.15) out.dripper.mount = 'dock';
  }
  if (out.paper && out.dripper && out.rack) {
    const seatDx = paperSeatOffset ? paperSeatOffset.dx : 0;
    const seatDy = paperSeatOffset ? paperSeatOffset.dy : (PAPER_Y0 - DRIPPER_Y0);
    const seatDz = paperSeatOffset ? paperSeatOffset.dz : 0;
    const dDripper = Math.hypot(
      out.paper.x - (out.dripper.x + seatDx),
      out.paper.y - (out.dripper.y + seatDy),
      out.paper.z - (out.dripper.z + seatDz),
    );
    const folded=foldedPaperPose(out.rack);
    const dRack=Math.hypot(out.paper.x-folded.x,out.paper.y-folded.y,out.paper.z-folded.z);
    if (dDripper < 0.15) out.paper.mount = 'dripper';
    else if (dRack < 0.02) out.paper.mount = 'rack';
    else out.paper.mount = 'free';
  }
  return out;
}

export function applyUtensilPosesToScene(kit, poses, contents, paperMorph = null) {
  if (!kit?.utensils) return;
  const { utensils, pivot, roots, bed, dose, wetting, preparation, extraction, liquid, streams } = kit;
  const bottomY = roots.kettle.userData.firstPourGeometry.bottomY;

  kit.prepExtras.visible = true;
  kit.extractionExtras.visible = true;
  for (const id of UTENSIL_IDS) {
    const node = id === 'kettle' ? pivot : utensils[id];
    const pose = poses[id];
    if (!node || !pose) continue;
    node.visible = true;
    node.position.set(pose.x, id === 'kettle' ? pose.y - bottomY : pose.y, pose.z);
    node.rotation.set(pose.pitch || 0, pose.yaw || 0, pose.roll || 0, 'YXZ');
  }
  roots.kettle.visible = true;
  roots.outlet.visible = false;
  for (const stream of streams) stream.visible = false;
  extraction.props.jetGroup.visible = false;
  extraction.props.drops.visible = false;
  extraction.props.spillway.mesh.visible = false;

  // Sync paper wetness FIRST (setPaperWet(0) resets DryOpen=1 on the dry morphable mesh),
  // THEN apply folded/unfolding morph weights so paper on the rack stays flat-folded.
  kit.gear.samplePaperCloth(null);
  const paperOnRack = poses.paper?.mount === 'rack';
  const wetAmount = (paperMorph || paperOnRack) ? 0 : (contents?.paperWet ?? 0);
  kit.gear.setPaperWet(wetAmount);
  if (paperMorph) {
    preparation.props.shape(paperMorph.half, paperMorph.open, paperMorph.seated, paperMorph.dry);
  } else if (paperOnRack) {
    preparation.props.shape(0, 0, 0, 0);
  } else if (wetAmount <= 0) {
    preparation.props.shape(0, 0, 0, 1);
  }

  // Sync coffee grounds & wet bed.
  const grounds = contents?.grounds ?? 'in_cup';
  if (grounds === 'in_cup') {
    bed.visible = false;
    wetting.setTime(0);
    dose.mesh.visible = dose.mesh.count > 0;
    dose.sample(0, utensils.dose_cup);
  } else if (grounds === 'dry_bed') {
    bed.visible = false;
    wetting.setTime(0);
    dose.mesh.visible = dose.mesh.count > 0;
    if (dose.mesh.visible) dose.sample(DOSE_SECONDS);
  } else {
    const wettingTime = contents?.restingBed?.bedTime;
    wetting.setTime(wettingTime);
    dose.mesh.visible = wettingTime != null && dose.mesh.count > 0;
    if (dose.mesh.visible) dose.sample(DOSE_SECONDS);
    bed.visible = (poses.dripper?.mount !== 'dock' || grounds === 'spent')
      && (wettingTime == null || wettingTime > wetting.firstContact);
    if (bed.visible && poses.dripper) {
      const dripHome = kit.rackDefaults?.[1]?.position;
      const bedHome = kit.rackDefaults?.[3]?.position;
      const bedQuat = kit.rackDefaults?.[3]?.quaternion;
      if (dripHome && bedHome) {
        bed.position.set(
          poses.dripper.x + (bedHome.x - dripHome.x),
          poses.dripper.y + (bedHome.y - dripHome.y),
          poses.dripper.z + (bedHome.z - dripHome.z),
        );
      } else {
        bed.position.set(poses.dripper.x, poses.dripper.y + (PAPER_Y0 - DRIPPER_Y0) + 0.62, poses.dripper.z);
      }
      if (bedQuat) bed.quaternion.copy(bedQuat);
    }
  }

  // Sync liquids (carafe, pail, tasting cup) & brewer wet-bed shader uniforms.
  const carafeMl = Math.max(0, contents?.carafeMl ?? 0);
  const bedState = contents?.restingBed ?? DEFAULT_RESTING_BEDS[grounds];
  if (carafeMl > 0.05) {
    if (contents?.carafeWater) {
      extraction.props.hideNativeLiquid();
      extraction.props.liquidGroup.visible = true;
      extraction.props.drawLiquid(utensils.carafe, carafeMl, true);
    } else {
      extraction.props.liquidGroup.visible = false;
      for (const m of liquid) m.visible = true;
      kit.updateBrewer({
        ...kit.rest,
        ...bedState,
        level: carafeHeight(carafeMl, carafeFootprint(carafeMl)),
        carafeMillilitres: carafeMl,
        carafeFilled: Math.min(1, carafeMl / 10),
        outflow: 0,
        bedFlow: 0,
      });
    }
  } else {
    if (bed.visible) {
      kit.updateBrewer({
        ...kit.rest,
        ...bedState,
        level: 0,
        carafeMillilitres: 0,
        carafeFilled: 0,
        outflow: 0,
        bedFlow: 0,
      });
    }
    extraction.props.hideNativeLiquid();
    extraction.props.liquidGroup.visible = false;
  }

  extraction.props.collectRinseWater(Math.max(0, contents?.pailMl ?? 0));
  extraction.props.cupCoffee.update(Math.max(0, contents?.tastingMl ?? 0));
}

function interpolateContents(from, to, clearBlend, arriveBlend, progress = arriveBlend) {
  if (!from || !to) return to ?? from;
  const fromWater = Boolean(from.carafeWater);
  const toWater = Boolean(to.carafeWater);
  const fromMl = Math.max(0, from.carafeMl ?? 0);
  const toMl = Math.max(0, to.carafeMl ?? 0);

  let carafeMl;
  let carafeWater;
  if (!fromWater && !toWater) {
    // Smoothly glide coffee surface height across the entire transition (never drop to 0 in between!).
    carafeMl = fromMl + (toMl - fromMl) * progress;
    carafeWater = false;
  } else if (fromWater && toWater) {
    carafeMl = fromMl + (toMl - fromMl) * progress;
    carafeWater = true;
  } else if (fromWater && !toWater) {
    // Rinse water -> coffee or empty: drain water out smoothly first, then bring in coffee if any.
    if (progress < 0.45) {
      carafeMl = fromMl * (1 - progress / 0.45);
      carafeWater = true;
    } else {
      carafeMl = toMl * ((progress - 0.45) / 0.55);
      carafeWater = false;
    }
  } else {
    // Coffee -> rinse water: glide coffee out smoothly first, then bring in rinse water if any.
    if (progress < 0.45) {
      carafeMl = fromMl * (1 - progress / 0.45);
      carafeWater = false;
    } else {
      carafeMl = toMl * ((progress - 0.45) / 0.55);
      carafeWater = true;
    }
  }

  const pailMl = (to.pailMl ?? 0) < (from.pailMl ?? 0)
    ? (from.pailMl ?? 0) * (1 - clearBlend) + (to.pailMl ?? 0) * clearBlend
    : (from.pailMl ?? 0) + ((to.pailMl ?? 0) - (from.pailMl ?? 0)) * arriveBlend;

  const tastingMl = (to.tastingMl ?? 0) < (from.tastingMl ?? 0)
    ? (from.tastingMl ?? 0) * (1 - clearBlend) + (to.tastingMl ?? 0) * clearBlend
    : (from.tastingMl ?? 0) + ((to.tastingMl ?? 0) - (from.tastingMl ?? 0)) * arriveBlend;

  const bedContents = arriveBlend >= 0.5 || (clearBlend > 0.6 && to.grounds === 'in_cup') ? to : from;
  return {
    paperWet: (from.paperWet ?? 0) + ((to.paperWet ?? 0) - (from.paperWet ?? 0)) * arriveBlend,
    grounds: bedContents.grounds,
    restingBed: bedContents.restingBed,
    carafeMl,
    carafeWater,
    pailMl,
    tastingMl,
  };
}

/**
 * Create a clean, business-facing BrewStage controller mounted inside `host`.
 */
export function createBrewStage(host, {
  renderer = 'auto',
  insetAnchor = 'top-right',
  recipe: initialRecipe = { grams: 20, rounds: 3, bloomSeconds: 30 },
  paperPhysics,
  fitViewport = true,
  createScene,
  now = () => performance.now(),
  requestFrame = cb => requestAnimationFrame(cb),
  cancelFrame = id => cancelAnimationFrame(id),
} = {}) {
  const listeners = new Map();
  function emit(event, payload) {
    const set = listeners.get(event);
    if (!set) return;
    for (const handler of [...set]) {
      try { handler(payload); } catch (_) { /* Isolate subscriber errors. */ }
    }
  }

  let disposed = false;
  let canvas = null;
  let resizeObserver = null;
  let scene = null;
  let rendererKind = 'webgpu';
  let rafId = null;
  let lastTickMs = null;
  function resetFrameClock() { lastTickMs = null; }
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', resetFrameClock);

  const recipe = {
    grams: Number(initialRecipe?.grams) > 0 ? Number(initialRecipe.grams) : 20,
    rounds: Number(initialRecipe?.rounds) >= 2 ? Number(initialRecipe.rounds) : 3,
    bloomSeconds: Number.isFinite(initialRecipe?.bloomSeconds) ? Number(initialRecipe.bloomSeconds) : 30,
  };

  let paperSeatOffset = null;
  let currentWorld = targetWorldState('idle', { mode: 'hold', ...recipe });
  let currentStageId = 'idle';
  let currentStageOptions = { ...recipe };
  let pausedPour = null;
  let displayedBed = null;
  let telemetry = { remaining: null, stepElapsed: 0 };

  let flight = null; // { plan, startedMs, resolve, onDone }
  let action = null; // { id, stageId, lessonStep, options, startedMs, duration, offset, loopWindow, looping, exitElapsed, resolve, settledWorld }
  let lastCanStop = false;
  let lastLooping = false;
  let idleClock = 0;
  let smilingFinish = false;

  const interactions = createInteractionStack();
  let hardBlocked = false;
  let pinnedInsetMode = 'auto'; // 'auto' | 'pinned'
  let pinnedInsetPreset = null; // 'paper_wall' | 'coffee_bed' | null
  let currentAnchor = insetAnchor;
  let smoothedInsetOpacity = 0;
  let smoothedInsetPreset = null;
  let lastEmittedInset = { preset: null, visible: false };
  let lastBeatKey = '';

  let speakingLevel = 0;
  let lipsyncTrack = null;
  let pendingLip = null;
  let mood = null;
  let moodTimer = null;
  let runToken = 0;
  let smoothedLook = null;
  let lastRenderMode = 'idle';
  // Live displayed carafe coffee/water state so level transitions glide smoothly across stages.
  const displayedCarafe = { ml: 0, isWater: false };
  let coffeeGlideActive = false;

  function dampCoffeeToward(targetMl, delta) {
    if (!coffeeGlideActive) {
      displayedCarafe.ml = targetMl;
      displayedCarafe.isWater = false;
      return targetMl;
    }
    const diff = targetMl - displayedCarafe.ml;
    if (Math.abs(diff) <= 0.35 || delta <= 0) {
      displayedCarafe.ml = targetMl;
      displayedCarafe.isWater = false;
      coffeeGlideActive = false;
      return targetMl;
    }
    const alpha = 1 - Math.exp(-delta * 6.0);
    displayedCarafe.ml += diff * alpha;
    displayedCarafe.isWater = false;
    return displayedCarafe.ml;
  }

  function resolveStageActionSpec(stageId, options) {
    const spec = STAGE_SPECS[stageId] ?? STAGE_SPECS.idle;
    const round = Math.max(1, Math.round(Number(options.round) || 1));
    const rounds = Math.max(2, Math.round(Number(options.rounds) || recipe.rounds));
    const grams = Number(options.grams) > 0 ? Number(options.grams) : recipe.grams;
    const bloomSeconds = Number.isFinite(options.bloomSeconds) ? Number(options.bloomSeconds) : recipe.bloomSeconds;
    const remaining = Number.isFinite(options.remaining) ? Number(options.remaining) : telemetry.remaining;

    let lessonStep = spec.lessonStep;
    const context = {
      persistentMode: true,
      carafeOnMat: true,
      grams,
      rounds,
      round,
      bloomSeconds,
      remaining: stageId === 'bloom' ? remaining : undefined,
      waiting: stageId === 'wait_level' || stageId === 'drawdown',
      phase: stageId === 'serve' ? 'done' : stageId === 'pour' ? 'pouring' : stageId === 'drawdown' ? 'drawdown' : undefined,
      action: stageId === 'discard_rinse' && options.startFrom === 'return_only' ? 'return_dripper' : undefined,
      preview: false,
    };
    if (stageId === 'pour') {
      lessonStep = round <= 1 ? 'first_pour' : 'next_pour';
      context.waiting = false;
    }
    const duration = lessonDuration(lessonStep, context);

    let offset = 0;
    if (options.startFrom === 'mid_flow' && (stageId === 'rinse' || stageId === 'pour')) {
      offset = Math.min(3.45, duration * 0.4);
      if (stageId === 'pour' && Number.isFinite(options.observedPourSeconds)) {
        offset = Math.min(duration, offset + options.observedPourSeconds);
      }
    }

    const take = pourTake(round, rounds);
    const loopWindow = stageId === 'rinse' ? LOOP_WINDOWS.rinse : stageId === 'pour' ? LOOP_WINDOWS[`pour_${take}`] : null;
    return { spec, lessonStep, context, duration, offset, loopWindow, round, rounds, grams, bloomSeconds,
      loopTake: stageId === 'rinse' ? 'rinse' : take,
      stopTime: loopWindow ? getPourTiming(stageId === 'rinse' ? 1 : take).streamBreak - .70 : null };
  }

  function buildLandmarks() {
    const kit = scene?.stageKit;
    const T = scene?.THREE;
    if (!kit || !T) return {};
    const v = (x, y, z) => new T.Vector3(x, y, z);
    const out = {
      dripperTop: v(0, DRIPPER_Y0 + 0.50, 0),
      carafeCenter: v(0, 0.18, 0),
    };
    for (const [id, mesh] of Object.entries(kit.utensils)) {
      if (mesh?.position) out[id] = mesh.position.clone().add(v(0, 0.25, 0));
    }
    return out;
  }

  function applyMoodGesture() {
    if (!scene) return;
    scene.setLipsyncTrack?.(lipsyncTrack);
    scene.setSpeaking?.(speakingLevel > 0);
    applyPendingLip();
    const map = {
      listening: 'Listen', alert: 'Listen',
      happy: 'Nod', excited: 'Wave', playful: 'Wave', warm: 'Idle',
    };
    const active = Boolean(action || flight || speakingLevel > 0);
    scene.gesture?.(active ? 'Idle' : (map[mood] ?? 'Idle'));
  }

  function stopFlight(reason = 'replaced') {
    if (!flight) return;
    const old = flight;
    flight = null;
    old.resolve?.({ reason });
  }

  function stopActiveAction(reason = 'replaced') {
    if (!action) return;
    const old = action;
    action = null;
    publishLoopState();
    emit('actionEnd', { stage: old.stageId, round: old.round, reason });
    old.resolve?.({ reason, stage: old.stageId });
  }

  function tick(stampMs) {
    rafId = null;
    if (disposed || !scene) return;
    const elapsed = lastTickMs === null ? 0 : Math.max(0, (stampMs - lastTickMs) / 1000);
    const delta = Math.min(.1, elapsed);
    lastTickMs = stampMs;
    const nowSec = stampMs / 1000;
    const T = scene.THREE;
    const kit = scene.stageKit;

    let baseFrame = null;
    let autoInsetPreset = null;
    let autoInsetWeight = 0;

    if (flight) {
      const elapsed = Math.max(0, (stampMs - flight.startedMs) / 1000);
      const sample = sampleFlight(flight.plan, elapsed);
      const contents = interpolateContents(
        flight.plan.fromContents,
        flight.plan.toContents,
        sample.clearBlend,
        sample.arriveBlend,
        sample.travelProgress,
      );
      displayedCarafe.ml = contents?.carafeMl ?? 0;
      displayedCarafe.isWater = Boolean(contents?.carafeWater);
      coffeeGlideActive = false;
      currentWorld = { ...currentWorld, poses: sample.poses, contents };
      applyUtensilPosesToScene(kit, sample.poses, contents, sample.paperMorph);
      displayedBed = contents?.restingBed ?? DEFAULT_RESTING_BEDS[contents?.grounds];

      const [lx, ly, lz] = sample.lookTarget;
      const lookVec = new T.Vector3(lx, ly, lz);
      const flightPosture = {
        side: 'left',
        shoulderSweep: 0.25 * sample.gestureWeight,
        eyeContact: 0.20,
        nod: 0.032 * Math.sin(Math.PI * sample.progress),
        tilt: 0.036 * Math.sin(Math.PI * sample.progress),
        torsoTurn: 0.055 * Math.sin(Math.PI * sample.progress),
        breath: 0.012 * Math.sin(elapsed * 2.2),
      };
      baseFrame = {
        t: elapsed,
        shot: 'wide',
        look: lookVec,
        upright: 0.32 + 0.24 * sample.gestureWeight,
        beat: 0,
        label: '器具归位中',
        posture: flightPosture,
        pourState: kit?.rest ? {
          ...kit.rest,
          gearReturnTime: elapsed * flight.plan.gestureRate,
          guidanceWeight: sample.gestureWeight,
          guidanceFrame: {
            look: lookVec,
            posture: flightPosture,
          },
        } : undefined,
      };

      if (sample.done) {
        const finished = flight;
        flight = null;
        currentWorld = {
          ...currentWorld,
          formation: finished.targetFormation ?? currentWorld.formation,
          poses: clonePoses(finished.targetPoses),
          contents: finished.plan.toContents ? { ...finished.plan.toContents } : currentWorld.contents,
        };
        scene?.blendPose?.(0.28);
        emit('transitionEnd', { stage: currentStageId, formation: currentWorld.formation });
        finished.resolve?.({ reason: 'completed' });
        finished.onDone?.();
      }
    } else if (action) {
      const activeInteraction = interactions.resolve(nowSec);
      const freezeClock = Boolean(activeInteraction?.kind === 'confirm_lock' || activeInteraction?.spec?.stopsWater);
      if (!freezeClock && (typeof document === 'undefined' || !document.hidden)) {
        // A missed render frame must not stretch the motion or shift its contact beats.
        action.elapsed += Math.min(elapsed, Math.max(0, (stampMs - action.startedMs) / 1000));
      }
      const mapped = mapLoopableTime(action.offset + action.elapsed, {
        duration: action.duration,
        ...action.loopClock,
        stopTime: action.stopTime,
        looping: action.looping,
        exitElapsed: action.exitElapsed,
      });
      const progress = action.duration > 0 ? Math.min(1, mapped.sampleTime / action.duration) : 1;
      const activelyLooping = Boolean(action.loopWindow && action.looping && action.exitElapsed === null);
      const carafeOwnedByTransfer = action.stageId === 'serve' || action.stageId === 'discard_rinse' || action.stageId === 'rinse';
      let carafeMlOverride;
      if (!carafeOwnedByTransfer && coffeeGlideActive && !displayedCarafe.isWater) {
        const expectedMl = Number.isFinite(action.expectedCarafeMl) ? action.expectedCarafeMl : 0;
        carafeMlOverride = dampCoffeeToward(expectedMl, delta);
      }
      const ctx = {
        ...action.context,
        bedWaitElapsed: action.waitElapsed + action.elapsed,
        looping: activelyLooping,
        loopMonoTime: action.loopClock ? mapped.monoTime : undefined,
        loopClock: action.loopClock,
        loopEntry: mapped.loopEntry,
        loopExit: mapped.loopExit && { ...mapped.loopExit, from: action.exitFrom },
        carafeMlOverride,
        remaining: action.stageId === 'bloom' && Number.isFinite(telemetry.remaining)
          ? telemetry.remaining
          : action.context.remaining,
        worldPoses: currentWorld.poses,
        worldContents: currentWorld.contents,
        dockHome: currentWorld.poses.dock,
        dripperStart: currentWorld.poses.dock,
        insetContinuous: action.insetContinuous,
      };
      baseFrame = scene.sampleLesson(action.lessonStep, progress, ctx);
      displayedBed = baseFrame.restingBed ?? baseFrame.pourState;
      action.visiblePour = baseFrame.pourState;
      if (Number.isFinite(baseFrame.targetPailMl)) currentWorld.contents.pailMl = baseFrame.targetPailMl;
      if (Number.isFinite(baseFrame.targetCarafeMl)) {
        action.expectedCarafeMl = baseFrame.targetCarafeMl;
        if (carafeOwnedByTransfer || !coffeeGlideActive) {
          displayedCarafe.ml = baseFrame.targetCarafeMl;
          displayedCarafe.isWater = action.stageId === 'rinse' || action.stageId === 'discard_rinse';
          if (carafeOwnedByTransfer) coffeeGlideActive = false;
        }
      } else if (action.stageId === 'rinse') {
        const monoT = action.loopWindow ? Math.max(mapped.sampleTime, mapped.monoTime) : mapped.sampleTime;
        const u = Math.max(0, Math.min(1, (Math.min(10.6, monoT) - 3.50) / (10.6 - 3.50)));
        displayedCarafe.ml = 43 * u * u * (3 - 2 * u);
        displayedCarafe.isWater = true;
        coffeeGlideActive = false;
      } else if (action.stageId === 'discard_rinse') {
        displayedCarafe.ml = progress > 0.57 ? 0 : 43;
        displayedCarafe.isWater = true;
        coffeeGlideActive = false;
      } else if (action.stageId === 'serve') {
        displayedCarafe.ml = progress > 0.55 ? action.settledWorld.contents.carafeMl : currentWorld.contents.carafeMl;
        displayedCarafe.isWater = false;
        coffeeGlideActive = false;
      } else if (!coffeeGlideActive) {
        displayedCarafe.ml = 0;
        displayedCarafe.isWater = false;
      }
      autoInsetPreset = baseFrame.inset?.preset ?? null;
      autoInsetWeight = baseFrame.inset?.opacity ?? 0;

      const beatKey = `${action.stageId}:${baseFrame.beat}:${baseFrame.label}`;
      if (beatKey !== lastBeatKey) {
        lastBeatKey = beatKey;
        emit('beat', { stage: action.stageId, beatIndex: baseFrame.beat ?? 0, label: baseFrame.label ?? '' });
      }

      // Check completion (non-continuous actions settle cleanly into breathing idle).
      const continuousWait = action.stageId === 'bloom' || action.stageId === 'wait_level' || action.stageId === 'drawdown';
      if (mapped.done && !continuousWait) {
        const finished = action;
        action = null;
        currentWorld = finished.settledWorld;
        if (finished.stageId === 'pour' && displayedBed) currentWorld.contents.restingBed = restingBed(displayedBed);
        if (finished.stageId === 'pour' || (finished.stageId === 'rinse' && finished.exitElapsed !== null)) {
          currentWorld.contents.carafeMl = displayedCarafe.ml;
        }
        displayedCarafe.ml = finished.settledWorld.contents.carafeMl;
        displayedCarafe.isWater = Boolean(finished.settledWorld.contents.carafeWater);
        coffeeGlideActive = false;
        smilingFinish = finished.stageId === 'serve';
        idleClock = 0;
        scene?.blendPose?.(0.28);
        emit('actionEnd', { stage: finished.stageId, round: finished.round, reason: 'completed' });
        finished.resolve?.({ reason: 'completed', stage: finished.stageId });
      } else if (mapped.done && continuousWait) {
        // Loop the character's waiting gesture while the bed keeps draining.
        action.waitElapsed += action.elapsed;
        action.elapsed = 0;
      }
    } else {
      // Living breathing idle on current settled 3-1-3 world state.
      idleClock += delta;
      if (currentStageId === 'bloom' || currentStageId === 'wait_level' || currentStageId === 'drawdown') {
        const spec = resolveStageActionSpec(currentStageId, currentStageOptions);
        const loopP = (idleClock % spec.duration) / spec.duration;
        const targetMl = currentWorld.contents?.carafeMl ?? 0;
        const override = coffeeGlideActive && !displayedCarafe.isWater
          ? dampCoffeeToward(targetMl, delta)
          : undefined;
        baseFrame = scene.sampleLesson(spec.lessonStep, loopP, {
          ...spec.context,
          startingBed: currentWorld.contents?.restingBed,
          startingCarafeMl: targetMl,
          bedWaitElapsed: idleClock,
          carafeMlOverride: override,
          worldPoses: currentWorld.poses,
          worldContents: currentWorld.contents,
          dockHome: currentWorld.poses.dock,
          insetContinuous: true,
        });
        displayedBed = baseFrame.restingBed;
        if (!coffeeGlideActive) {
          displayedCarafe.ml = targetMl;
          displayedCarafe.isWater = false;
        }
        autoInsetPreset = baseFrame.inset?.preset ?? null;
        autoInsetWeight = baseFrame.inset?.opacity ?? 0;
      } else {
        const targetContents = currentWorld.contents;
        let renderContents = targetContents;
        if (!targetContents?.carafeWater && !displayedCarafe.isWater && coffeeGlideActive) {
          const ml = dampCoffeeToward(targetContents?.carafeMl ?? 0, delta);
          renderContents = { ...targetContents, carafeMl: ml, carafeWater: false };
        } else {
          displayedCarafe.ml = targetContents?.carafeMl ?? 0;
          displayedCarafe.isWater = Boolean(targetContents?.carafeWater);
        }
        applyUtensilPosesToScene(kit, currentWorld.poses, renderContents);
        displayedBed = renderContents?.restingBed ?? DEFAULT_RESTING_BEDS[renderContents?.grounds];
        const spec = STAGE_SPECS[currentStageId] ?? STAGE_SPECS.idle;
        baseFrame = sampleIdleFrame(T, idleClock, {
          lookAt: currentStageId === 'idle' || smilingFinish ? 'viewer' : 'gentle_check',
          smilingFinish,
          label: spec.label,
        });
        // Keep inset softly alive during settled wet-paper or grounds/pour wait holds.
        if (spec.defaultInset) {
          autoInsetPreset = spec.defaultInset;
          autoInsetWeight = 1;
        }
      }
    }

    // Apply orthogonal interaction overlay (dialogue, safety warnings, confirm lock, hints).
    const activeInteraction = interactions.resolve(nowSec);
    const finalFrame = activeInteraction
      ? applyStageInteraction(T, baseFrame, activeInteraction, buildLandmarks())
      : baseFrame;

    // Physically straighten the kettle & stop streams when a safety/dialogue interaction cuts water
    // during an active pour/rinse action (never override an active utensil flight).
    if (!flight && activeInteraction?.spec?.stopsWater && finalFrame.pourState && kit) {
      kit.updateMotion(finalFrame.pourState, finalFrame.paperImpact, activeInteraction);
      if (!finalFrame.pourState.paperRinse) kit.updateBrewer(finalFrame.pourState);
      if (activeInteraction.mix > 0.98) {
        for (const stream of kit.streams) stream.visible = false;
        kit.roots.outlet.visible = false;
      }
    }

    // Smooth head gaze across flight <-> action <-> idle boundaries so Bearista never snaps.
    const renderMode = flight ? 'flight' : action ? 'action' : 'idle';
    if (finalFrame.look && typeof finalFrame.look.clone === 'function') {
      if (!smoothedLook) {
        smoothedLook = finalFrame.look.clone();
      } else {
        const blendRate = renderMode !== lastRenderMode ? 7.5 : 14;
        const alpha = delta > 0 ? 1 - Math.exp(-delta * blendRate) : 1;
        smoothedLook.lerp(finalFrame.look, alpha);
      }
      finalFrame.look = smoothedLook.clone();
      if (finalFrame.pourState?.guidanceFrame) {
        finalFrame.pourState = {
          ...finalFrame.pourState,
          guidanceFrame: {
            ...finalFrame.pourState.guidanceFrame,
            look: finalFrame.look,
          },
        };
      }
    }
    lastRenderMode = renderMode;
    if (action && finalFrame.pourState) action.visiblePour = finalFrame.pourState;
    publishLoopState();

    // 4-tier PiP arbitration + smooth opacity damping.
    const insetGoal = resolveInsetState({
      hardBlocked,
      flightActive: Boolean(flight),
      interactionKind: activeInteraction?.kind ?? null,
      dialogueWeight: activeInteraction?.spec?.dialogue ? activeInteraction.mix : 0,
      pinnedMode: pinnedInsetMode,
      pinnedPreset: pinnedInsetPreset,
      autoPreset: autoInsetPreset,
      autoWeight: autoInsetWeight,
    });
    const targetOp = insetGoal.opacity;
    const rate = targetOp > smoothedInsetOpacity ? (delta / 0.30) : (delta / 0.38);
    if (delta === 0) smoothedInsetOpacity = targetOp;
    else if (smoothedInsetOpacity < targetOp) smoothedInsetOpacity = Math.min(targetOp, smoothedInsetOpacity + rate);
    else smoothedInsetOpacity = Math.max(targetOp, smoothedInsetOpacity - rate);
    if (insetGoal.preset) smoothedInsetPreset = insetGoal.preset;
    else if (smoothedInsetOpacity <= 0.001) smoothedInsetPreset = null;

    const insetSpec = {
      preset: smoothedInsetPreset ?? 'coffee_bed',
      opacity: smoothedInsetOpacity,
      anchor: currentAnchor,
    };
    const visible = smoothedInsetOpacity > 0.01 && Boolean(smoothedInsetPreset);
    if (lastEmittedInset.preset !== (visible ? smoothedInsetPreset : null) || lastEmittedInset.visible !== visible) {
      lastEmittedInset = { preset: visible ? smoothedInsetPreset : null, visible };
      emit('insetChange', { ...lastEmittedInset });
    }

    scene.setCustomFrame(finalFrame, insetSpec);
    rafId = requestFrame(tick);
  }

  function ensureLoop() {
    if (!disposed && scene && rafId === null) {
      lastTickMs = null;
      rafId = requestFrame(tick);
    }
  }

  // Mount WebGPU scene (locked to FACE_TO_FACE_VIEW).
  const controller = new AbortController();
  const ready = (async () => {
    if (typeof document !== 'undefined' && host && !createScene) {
      canvas = document.createElement('canvas');
      canvas.dataset.renderer = 'webgpu';
      canvas.setAttribute('aria-label', 'Bearista 3D 手冲舞台');
      canvas.style.display = 'block';
      canvas.style.width = '100%';
      canvas.style.height = '100%';
      host.append(canvas);
    }
    const factory = createScene ?? (async () => {
      if (renderer === 'webgl') throw new Error('WebGL fallback requested');
      return createPourScene(canvas, {
        signal: controller.signal,
        fitViewport,
        paperPhysics,
        insetAnchor,
        lockFaceToFace: true,
      });
    });
    scene = await factory();
    if (disposed) {
      scene?.dispose?.();
      scene = null;
      return { renderer: rendererKind };
    }
    if (canvas && typeof ResizeObserver !== 'undefined') {
      const syncSize = () => {
        const rect = canvas.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          scene?.resize(rect.width, rect.height, window.devicePixelRatio || 1);
        }
      };
      resizeObserver = new ResizeObserver(syncSize);
      resizeObserver.observe(host);
      syncSize();
    }
    // Capture the exact settled rigid-body paper pose offset from the loaded scene,
    // and mount cleanly at Formation A idle state (flat-folded paper on maple rack).
    paperSeatOffset = computePaperSeatOffset(scene.stageKit, scene.THREE);
    currentWorld = targetWorldState('idle', { mode: 'hold', ...recipe, paperSeatOffset });
    applyUtensilPosesToScene(scene.stageKit, currentWorld.poses, currentWorld.contents);
    applyMoodGesture();
    ensureLoop();
    const info = { renderer: rendererKind };
    emit('ready', info);
    return info;
  })();

  function startFlightTo(targetPoses, { speed = 'normal', targetFormation, toContents, onDone } = {}) {
    stopFlight('replaced');
    const livePoses = captureLivePoses(scene?.stageKit, currentWorld.poses, scene?.THREE, paperSeatOffset);
    const liveFromContents = {
      ...currentWorld.contents,
      restingBed: displayedBed ? restingBed(displayedBed) : currentWorld.contents?.restingBed,
      carafeMl: displayedCarafe.ml,
      carafeWater: displayedCarafe.isWater,
    };
    if (liveFromContents.grounds === 'dry_bed' && liveFromContents.restingBed?.waterGrams > 0) {
      liveFromContents.grounds = 'wet_bloom';
    }
    const plan = planUtensilFlight(livePoses, targetPoses, {
      speed,
      fromContents: liveFromContents,
      toContents: toContents ?? liveFromContents,
    });
    if (plan.empty) {
      const nextContents = toContents ? { ...toContents } : currentWorld.contents;
      // No utensil flight occurred: enable smooth coffee height glide if coffee level differs.
      const prevCoffee = !displayedCarafe.isWater && displayedCarafe.ml > 0.05;
      const nextCoffee = !nextContents?.carafeWater && (nextContents?.carafeMl ?? 0) > 0.05;
      if ((prevCoffee || nextCoffee) && !nextContents?.carafeWater && !displayedCarafe.isWater
          && Math.abs(displayedCarafe.ml - (nextContents?.carafeMl ?? 0)) > 0.35) {
        coffeeGlideActive = true;
      } else if (nextContents?.carafeWater !== displayedCarafe.isWater) {
        displayedCarafe.ml = nextContents?.carafeMl ?? 0;
        displayedCarafe.isWater = Boolean(nextContents?.carafeWater);
        coffeeGlideActive = false;
      }
      currentWorld = {
        ...currentWorld,
        formation: targetFormation ?? currentWorld.formation,
        poses: clonePoses(targetPoses),
        contents: nextContents,
      };
      onDone?.();
      return Promise.resolve({ reason: 'completed', moved: [] });
    }
    scene?.blendPose?.(speed === 'fast' ? 0.18 : 0.26);
    emit('transitionStart', {
      fromStage: currentStageId,
      movingUtensils: plan.items.map(it => it.id),
      duration: plan.duration,
    });
    return new Promise(resolve => {
      flight = {
        plan,
        startedMs: now(),
        targetPoses,
        targetFormation,
        resolve,
        onDone,
      };
      ensureLoop();
    });
  }

  /**
   * Declaratively enter any brewing stage (adjacent, skip/jump, rollback, mid-brew join).
   */
  async function enterStage(stageId, options = {}) {
    if (!STAGE_IDS.includes(stageId)) throw new Error(`Unknown stageId: ${stageId}`);
    await ready;
    if (disposed) return { reason: 'disposed', stage: stageId };

    const token = ++runToken;
    const prevStageId = currentStageId;
    const previousRound = currentStageOptions.round ?? 1;
    const priorBed = displayedBed && restingBed(displayedBed);
    const mode = options.mode === 'hold' ? 'hold' : 'play';
    const transition = options.transition ?? 'auto';
    const merged = { ...recipe, ...options, mode };
    if (stageId === 'wait_level' && options.round == null) {
      merged.round = Math.min(merged.rounds, prevStageId === 'pour' ? previousRound + 1 : 3);
    }
    const spec = resolveStageActionSpec(stageId, merged);
    const samePour = prevStageId === 'pour' && stageId === 'pour' && previousRound === spec.round;
    const livePour = stageId === 'pour' && Number.isFinite(options.observedPourSeconds);
    const joinsDemo = livePour && samePour && mode === 'play' && options.startFrom === 'mid_flow'
      && currentStageOptions.mode === 'play' && currentStageOptions.startFrom === 'begin';
    if (joinsDemo && action?.stageId === 'pour') {
      // Flow detection can arrive while the tutor is already demonstrating
      // this round. Keep the take running and repeat its middle from here.
      currentStageOptions = { ...merged, startingCarafeMl: action.context.startingCarafeMl };
      setLoopMiddle(merged.loopMiddle);
      return action.completion;
    }
    const completedPour = samePour && !action && !flight && currentStageOptions.mode === 'play' && priorBed;
    if (joinsDemo && completedPour) spec.offset = spec.duration;
    const resume = samePour && mode === 'play' && (livePour || options.startFrom === 'mid_flow') ? pausedPour : null;
    if (samePour && mode === 'hold' && action?.stageId === 'pour') {
      pausedPour = { clock: action.offset + action.elapsed, startingBed: action.context.startingBed,
        loopClock: action.loopClock, exitElapsed: action.exitElapsed, exitFrom: action.exitFrom };
    } else if (!samePour || mode !== 'hold') {
      pausedPour = null;
    }

    stopActiveAction('replaced');
    stopFlight('replaced');

    const entryWorld = targetWorldState(stageId, { ...merged, mode, paperSeatOffset });
    const settledWorld = targetWorldState(stageId, { ...merged, mode: 'hold', paperSeatOffset });
    const continueBed = (stageId === 'pour' && spec.round > 1 && (
      (prevStageId === 'wait_level' && previousRound === spec.round)
      || (prevStageId === 'bloom' && spec.round === 2)
      || (prevStageId === 'pour' && previousRound === spec.round - 1)
    )) || (prevStageId === 'pour' && (
      (stageId === 'bloom' && previousRound === 1)
      || (stageId === 'wait_level' && previousRound === Math.max(1, spec.round - 1))
      || (stageId === 'drawdown' && previousRound === spec.rounds)
    ));
    if (continueBed && priorBed) spec.context.startingBed = priorBed;
    // Carry a measured volume only across adjacent stages. Within one pour
    // the baseline stays fixed while real time and the displayed dose advance.
    if ((continueBed || (stageId === 'serve' && prevStageId === 'drawdown')) && !displayedCarafe.isWater) {
      spec.context.startingCarafeMl = displayedCarafe.ml;
    } else if (stageId === prevStageId && previousRound === spec.round) {
      spec.context.startingCarafeMl = currentStageOptions.startingCarafeMl;
    } else if (stageId === 'discard_rinse' && prevStageId === 'rinse') {
      spec.context.startingCarafeMl = displayedCarafe.isWater ? displayedCarafe.ml : 0;
    }
    const startingMl = spec.context.startingCarafeMl;
    merged.startingCarafeMl = startingMl;
    const carriesWaste = continueBed || (prevStageId === 'discard_rinse' && stageId === 'add_grounds')
      || (prevStageId === 'add_grounds' && stageId === 'pour' && spec.round === 1)
      || (prevStageId === 'drawdown' && stageId === 'serve')
      || (prevStageId === stageId && entryWorld.contents.pailMl > 0 && stageId !== 'discard_rinse');
    if (carriesWaste) entryWorld.contents.pailMl = settledWorld.contents.pailMl = currentWorld.contents.pailMl;
    if (resume) {
      spec.offset = resume.clock;
      spec.context.startingBed = resume.startingBed;
    }
    if (stageId === 'pour') {
      const settled = sampleLessonPour(1, spec.round, spec.rounds, {}, spec.context.startingBed, spec.bloomSeconds, startingMl);
      settledWorld.contents.restingBed = restingBed(settled);
      settledWorld.contents.carafeMl = settled.carafeMillilitres;
      const entry = sampleLessonPour(Math.min(1, spec.offset / spec.duration), spec.round, spec.rounds, {}, spec.context.startingBed, spec.bloomSeconds, startingMl);
      const shown = samePour && priorBed;
      entryWorld.contents.restingBed = (mode === 'hold' || resume) && shown ? shown
        : mode === 'hold' && !livePour ? settledWorld.contents.restingBed : restingBed(entry);
      if (Number.isFinite(startingMl)) entryWorld.contents.carafeMl = mode === 'hold' ? settled.carafeMillilitres : entry.carafeMillilitres;
      if (livePour) {
        if (mode === 'hold') {
          // A safety pause can precede the first drop or interrupt a wet bed.
          pausedPour ??= { clock: completedPour ? spec.duration : spec.offset,
            startingBed: spec.context.startingBed };
        }
        entryWorld.contents.carafeMl = (mode === 'hold' || resume) && shown ? displayedCarafe.ml : entry.carafeMillilitres;
        if (spec.round === 1) entryWorld.contents.grounds = entryWorld.contents.restingBed.waterGrams > 0 ? 'wet_bloom' : 'dry_bed';
      }
    } else if (stageId === 'bloom' || stageId === 'wait_level' || stageId === 'drawdown') {
      const precedingRound = stageId === 'drawdown' ? spec.rounds : stageId === 'bloom' ? 1 : Math.max(1, spec.round - 1);
      entryWorld.contents.restingBed = spec.context.startingBed ?? restingBed(sampleLessonPour(1, precedingRound, spec.rounds));
      if (Number.isFinite(startingMl)) entryWorld.contents.carafeMl = settledWorld.contents.carafeMl = startingMl;
    } else if (stageId === 'discard_rinse' && Number.isFinite(startingMl)) {
      settledWorld.contents.pailMl = startingMl;
      if (entryWorld.contents.carafeWater) entryWorld.contents.carafeMl = startingMl;
      else entryWorld.contents.pailMl = startingMl;
    } else if (stageId === 'serve') {
      const spent = { ...restingBed(sampleLessonPour(1, spec.rounds, spec.rounds)), bedFill: 0, bedDrain: 1 };
      entryWorld.contents.restingBed = settledWorld.contents.restingBed = spent;
      if (Number.isFinite(startingMl)) {
        const served = Math.min(58, startingMl * .72);
        settledWorld.contents.carafeMl = startingMl - served;
        settledWorld.contents.tastingMl = served;
        entryWorld.contents.carafeMl = mode === 'hold' ? startingMl - served : startingMl;
        entryWorld.contents.tastingMl = mode === 'hold' ? served : 0;
      }
    }
    const prevInset = STAGE_SPECS[prevStageId]?.defaultInset;
    const nextInset = STAGE_SPECS[stageId]?.defaultInset;
    const insetContinuous = Boolean(
      prevInset && prevInset === nextInset
      && CONTINUOUS_BED_STAGES.has(prevStageId)
      && CONTINUOUS_BED_STAGES.has(stageId)
      && transition !== 'instant',
    );

    currentStageId = stageId;
    currentStageOptions = merged;
    smilingFinish = stageId === 'serve' && mode === 'hold';
    if (Number.isFinite(options.remaining)) telemetry.remaining = options.remaining;

    const launchAction = () => {
      if (disposed || token !== runToken) return Promise.resolve({ reason: 'replaced', stage: stageId });
      if (transition !== 'instant') scene?.blendPose?.(transition === 'fast' ? 0.18 : 0.28);
      if (mode === 'hold' || stageId === 'idle') {
        idleClock = 0;
        const renderContents = (!entryWorld.contents.carafeWater && !displayedCarafe.isWater && coffeeGlideActive)
          ? { ...entryWorld.contents, carafeMl: displayedCarafe.ml, carafeWater: false }
          : entryWorld.contents;
        applyUtensilPosesToScene(scene.stageKit, entryWorld.poses, renderContents);
        return Promise.resolve({ reason: 'completed', stage: stageId });
      }
      const completion = new Promise(resolve => {
        action = {
          stageId,
          startedMs: now(),
          lessonStep: spec.lessonStep,
          context: spec.context,
          duration: spec.duration,
          offset: spec.offset,
          elapsed: 0,
          waitElapsed: 0,
          loopWindow: spec.loopWindow,
          loopTake: spec.loopTake, stopTime: spec.stopTime,
          looping: Boolean(resume?.loopClock), loopClock: resume?.loopClock ?? null,
          exitElapsed: resume?.exitElapsed ?? null, exitFrom: resume?.exitFrom ?? null,
          round: spec.round,
          settledWorld,
          expectedCarafeMl: entryWorld.contents.carafeWater ? 0 : entryWorld.contents.carafeMl,
          insetContinuous,
          resolve,
        };
      });
      action.completion = completion;
      // A fresh join can land many cycles into a live pour. A locally shown
      // set-down or a paused cutoff must finish on its original trajectory.
      if (merged.loopMiddle && !action.loopClock && !(joinsDemo && completedPour)) {
        enableLoop(action, !resume && !joinsDemo);
      }
      publishLoopState();
      emit('actionStart', { stage: stageId, round: spec.round });
      applyMoodGesture();
      ensureLoop();
      return completion;
    };

    if (transition === 'instant') {
      scene?.blendPose?.(0);
      currentWorld = entryWorld;
      displayedCarafe.ml = entryWorld.contents.carafeMl;
      displayedCarafe.isWater = Boolean(entryWorld.contents.carafeWater);
      coffeeGlideActive = false;
      applyUtensilPosesToScene(scene.stageKit, entryWorld.poses, entryWorld.contents);
      displayedBed = entryWorld.contents.restingBed ?? DEFAULT_RESTING_BEDS[entryWorld.contents.grounds];
      emit('transitionEnd', { stage: stageId, formation: entryWorld.formation });
      return launchAction();
    }

    const flightRes = await startFlightTo(entryWorld.poses, {
      speed: transition === 'fast' ? 'fast' : 'normal',
      targetFormation: entryWorld.formation,
      toContents: entryWorld.contents,
    });
    if (disposed || token !== runToken || flightRes.reason !== 'completed') {
      return { reason: 'interrupted', stage: stageId };
    }
    return launchAction();
  }

  function enableLoop(current, freshJoin = false) {
    if (!current.loopWindow || current.loopClock || current.exitElapsed !== null) return;
    const clock = current.offset + current.elapsed;
    if (clock >= current.stopTime && !freshJoin) return;
    const joinVisible = !freshJoin && clock >= current.loopWindow.loopStart;
    const phaseOffset = joinVisible ? matchPourLoopTime(current.loopTake, clock, current.loopWindow) - clock : 0;
    current.loopClock = { ...current.loopWindow, enteredAt: freshJoin ? 0 : clock, phaseOffset };
    current.looping = true;
  }

  function startCutoff() {
    if (!action?.looping || action.exitElapsed !== null) return;
    const clock = action.offset + action.elapsed;
    if (clock <= POUR_STREAM_ONSET) {
      // Unchecking during pickup disarms the repeat; the original take plays.
      action.looping = false;
      action.loopClock = null;
    } else {
      action.exitElapsed = clock;
      action.exitFrom = action.visiblePour && { ...action.visiblePour, carafeMillilitres: displayedCarafe.ml };
    }
    publishLoopState();
  }

  function setLoopMiddle(enabled) {
    currentStageOptions.loopMiddle = Boolean(enabled);
    if (!action?.loopWindow) return;
    if (enabled) enableLoop(action);
    else startCutoff();
    publishLoopState();
  }

  function loopStatus() {
    const looping = Boolean(action?.looping && action.exitElapsed === null);
    return { looping, canStop: looping && (action.visiblePour?.flow ?? 0) > .001 };
  }

  function publishLoopState() {
    const status = loopStatus();
    if (lastLooping === status.looping && lastCanStop === status.canStop) return;
    lastLooping = status.looping;
    lastCanStop = status.canStop;
    emit('loopChange', status);
  }

  function finishCurrentAction() {
    if (!action) return Promise.resolve({ reason: 'idle' });
    startCutoff();
    return action.completion;
  }

  function updateTelemetry({ remaining, stepElapsed } = {}) {
    if (Number.isFinite(remaining)) telemetry.remaining = remaining;
    if (Number.isFinite(stepElapsed)) telemetry.stepElapsed = stepElapsed;
  }

  function replay(options = {}) {
    return enterStage(currentStageId, {
      ...currentStageOptions,
      ...options,
      mode: 'play',
    });
  }

  function reset({ transition = 'auto' } = {}) {
    interactions.clearImmediate();
    hardBlocked = false;
    pinnedInsetMode = 'auto';
    pinnedInsetPreset = null;
    telemetry = { remaining: null, stepElapsed: 0 };
    return enterStage('idle', { transition, mode: 'hold' });
  }

  /**
   * Imperatively trigger local utensil flight to a formation ('A'|'B'|'C'|'D') or custom lane map.
   */
  async function repositionUtensils(targets, { speed = 'normal' } = {}) {
    await ready;
    if (disposed) return { reason: 'disposed' };
    stopActiveAction('interrupted');
    const livePoses = captureLivePoses(scene?.stageKit, currentWorld.poses, scene?.THREE, paperSeatOffset);
    const nextPoses = resolveRepositionTargets(livePoses, targets, { paperSeatOffset });
    const formation = typeof targets === 'string'
      ? targets.replace(/^formation_/i, '').toUpperCase()
      : currentWorld.formation;
    return startFlightTo(nextPoses, { speed, targetFormation: formation });
  }

  const PRESENTABLE_UTENSILS = new Set(['kettle', 'carafe', 'dripper', 'paper']);

  async function presentUtensil(utensil, { duration = 2.4, highlight: pulse = true } = {}) {
    if (!PRESENTABLE_UTENSILS.has(utensil)) return { reason: 'unsupported', utensil };
    await ready;
    if (disposed) return { reason: 'disposed', utensil };
    if (currentStageId !== 'idle' || flight) {
      await enterStage('idle', { transition: 'instant', mode: 'hold' });
      if (disposed) return { reason: 'disposed', utensil };
    }
    const token = ++runToken;
    stopActiveAction('replaced');
    const dur = Number(duration) > 0.6 ? Number(duration) : 2.4;
    const settledWorld = targetWorldState('idle', { ...recipe, mode: 'hold', paperSeatOffset });
    scene?.blendPose?.(0.22);
    if (pulse) highlight(utensil, { selection: true });
    const completion = new Promise(resolve => {
      action = {
        stageId: 'idle',
        startedMs: now(),
        lessonStep: 'present_utensil',
        context: { persistentMode: true, carafeOnMat: true, utensil, duration: dur },
        duration: dur,
        offset: 0,
        elapsed: 0,
        waitElapsed: 0,
        loopWindow: null,
        loopTake: null,
        stopTime: null,
        looping: false,
        loopClock: null,
        exitElapsed: null,
        exitFrom: null,
        round: 1,
        settledWorld,
        expectedCarafeMl: 0,
        insetContinuous: false,
        resolve: result => resolve({ ...result, utensil }),
      };
    });
    action.completion = completion;
    ensureLoop();
    return token === runToken ? completion : { reason: 'replaced', utensil };
  }

  function highlight(target, options) {
    return Boolean(scene?.highlight?.(target, options));
  }

  function setInset(preset, { mode = 'pinned', anchor } = {}) {
    if (anchor === 'top-right' || anchor === 'top-left') {
      currentAnchor = anchor;
      scene?.setInsetAnchor?.(anchor);
    }
    if (mode === 'auto') {
      pinnedInsetMode = 'auto';
      pinnedInsetPreset = null;
    } else {
      pinnedInsetMode = 'pinned';
      pinnedInsetPreset = preset;
    }
  }

  function setInteraction(kind, { owner = 'default', held = false, focusTarget = null, duration } = {}) {
    interactions.set(kind, { owner, held, focusTarget, duration, now: now() / 1000 });
    ensureLoop();
  }

  function clearInteraction(owner) {
    interactions.clear(owner, now() / 1000);
  }

  function setHardBlocked(value) {
    hardBlocked = Boolean(value);
  }

  function setLipsyncTrack(track) {
    lipsyncTrack = track?.readyState === 'ended' ? null : track;
    applyMoodGesture();
  }

  function setSpeaking(level) {
    speakingLevel = Math.max(0, Math.min(1, Number(level) || 0));
    applyMoodGesture();
  }

  function applyPendingLip() {
    if (!scene || !pendingLip) return;
    if (pendingLip.kind === 'frame') scene.setLipFrame52?.(pendingLip.value);
    else scene.setLipWeights?.(pendingLip.value);
  }

  function setLipWeights(vowels) {
    pendingLip = { kind: 'weights', value: vowels ?? null };
    applyPendingLip();
    ensureLoop();
  }

  function setLipFrame52(values) {
    pendingLip = { kind: 'frame', value: values ?? null };
    applyPendingLip();
    ensureLoop();
  }

  function setMood(nextMood, holdMs = 3600) {
    mood = nextMood || null;
    clearTimeout(moodTimer);
    moodTimer = null;
    applyMoodGesture();
    if (mood && holdMs > 0) {
      moodTimer = setTimeout(() => {
        mood = null;
        moodTimer = null;
        applyMoodGesture();
      }, holdMs);
    }
  }

  function on(event, handler) {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(handler);
    return () => listeners.get(event)?.delete(handler);
  }

  function resize(width, height) {
    if (disposed || !scene) return;
    if (width && height) {
      scene.resize(width, height, typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1);
    } else if (canvas) {
      const rect = canvas.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        scene.resize(rect.width, rect.height, window.devicePixelRatio || 1);
      }
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', resetFrameClock);
    controller.abort();
    if (rafId !== null) cancelFrame(rafId);
    rafId = null;
    clearTimeout(moodTimer);
    moodTimer = null;
    stopActiveAction('disposed');
    stopFlight('disposed');
    resizeObserver?.disconnect();
    resizeObserver = null;
    scene?.dispose?.();
    scene = null;
    canvas?.remove?.();
    canvas = null;
    listeners.clear();
  }

  return {
    ready,
    resize,
    dispose,
    enterStage,
    setLoopMiddle,
    finishCurrentAction,
    updateTelemetry,
    replay,
    reset,
    repositionUtensils,
    presentUtensil,
    highlight,
    pulseHighlight: highlight,
    setInset,
    setInteraction,
    clearInteraction,
    setHardBlocked,
    setLipsyncTrack,
    setSpeaking,
    setLipWeights,
    setLipFrame52,
    setMood,
    on,
    // Read-only diagnostic snapshot for testing & debugging.
    getState: () => ({
      stageId: currentStageId,
      formation: currentWorld.formation,
      flying: Boolean(flight),
      acting: Boolean(action),
      ...loopStatus(),
      inset: { ...lastEmittedInset, pinnedMode: pinnedInsetMode, pinnedPreset: pinnedInsetPreset },
      interactions: interactions.activeOwners(),
    }),
  };
}
