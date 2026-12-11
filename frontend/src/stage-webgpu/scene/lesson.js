import { createBakedDose } from './baked-dose.js';
import { createGroundWetting } from './grounds-wetting.js';
import { DOSE_SECONDS, sampleDoseVessels } from './dose-motion.js';
import { ASSEMBLY_DRIPPER_START, createPreparation, makeDoseCup, preparationDuration } from './preparation.js';
import { createDripperTake } from './dripper-take.js';
import dripperTake from '../assets/dripper-take.json' with { type: 'json' };
import { createExtraction, extractionDuration } from './extraction.js';
import { FINAL_POUR_DROPS, POUR_STREAM_ONSET, getPourDuration, getPourTiming, samplePour } from './first-pour.js';
import { carafeFootprint, carafeHeight } from './carafe-profile.js';
import { LOOP_WINDOWS } from './stage-interactions.js';
import { applyLessonPourMotion } from './loop-pour-motion.js';
import { pourTake, sampleLessonPour, sampleLoopLiquids } from './lesson-pour.js';
import { FACE_TO_FACE_VIEW } from './brew-layout.js';
import { DOCK_DRIPPER_Y, DOCK_Y0 } from './stage-formations.js';
import { createGuidance, GUIDANCE_DURATION } from './guidance.js';
import { createGearReturn, GEAR_RETURN_SECONDS, GEAR_FLIGHT_SECONDS } from './gear-return.js';

const preparationSteps = new Set(['dripper', 'paper', 'grounds', 'present_utensil']);
const pouring = (step, context) => step === 'first_pour' || (step === 'next_pour' && !context.waiting);
const roundNumber = (step, context) => step === 'first_pour' ? 1 : context.round || 2;
export function lessonDuration(step, context = {}) {
  if (step === 'idle') return 6;
  if (step === 'present_utensil') return Number(context.duration) > 0 ? Number(context.duration) : 2.5;
  if (step === 'gear_return') return context.gearFlight ? GEAR_FLIGHT_SECONDS : GEAR_RETURN_SECONDS;
  if (context.inspect) return GUIDANCE_DURATION;
  if (pouring(step, context)) return getPourDuration(pourTake(roundNumber(step, context), context.rounds));
  if (preparationSteps.has(step)) return preparationDuration(step, context);
  return extractionDuration(step, context);
}

export function lessonStartTime(step, context = {}) {
  if (context.preview || context.inspect) return 0;
  if (step === 'rinse' && context.action === 'finish_rinse') return 3.45;
  if (context.phase !== 'pouring' || !pouring(step, context)) return 0;
  const take = pourTake(roundNumber(step, context), context.rounds);
  const elapsed = Number.isFinite(context.stepElapsed) ? Math.max(0, context.stepElapsed) : 0;
  return Math.min(3.45 + elapsed, getPourTiming(take).streamBreak - .65);
}

const pourCues = {
  reach: ['看向壶柄，伸爪握稳', 0, 'work'], lift: ['提壶，对准粉床中心', 0, 'hands'],
  start: ['轻轻倾壶，开始注水', 1, 'bed'], circle: ['绕小圈，润湿粉面', 1, 'bed'],
  cutoff: ['回正壶身，收住水流', 2, 'hands'], hold: ['停水，稳住手冲壶', 2, 'glass'],
  setDown: ['放回台面', 2, 'work'], release: ['松开壶柄，观察粉床', 2, 'work'],
};

export function createLesson(T, { scene, roots, gear, updateMotion, updateBrewer }) {
  const bed = roots.brewer.getObjectByName('Blooming wet coffee bed');
  const liquid = ['Amber coffee column','Coffee surface and meniscus'].map(name => roots.brewer.getObjectByName(name));
  const pivot = gear.kettle.parent;
  const prepExtras = new T.Group(), extractionExtras = new T.Group();
  scene.add(prepExtras, extractionExtras);
  const dose=createBakedDose(T,gear.doseCache);
  const wetting=createGroundWetting(T,dose,gear.doseCache,bed,gear);
  const cup=makeDoseCup(T);
  scene.add(dose.mesh,cup);
  const kit = {scene, roots, gear, bed, liquid, pivot, updateMotion, updateBrewer, dose, cup};
  const preparation = createPreparation(T, {...kit, extras: prepExtras, dripperTake: createDripperTake(dripperTake)});
  const extraction = createExtraction(T, {...kit, extras: extractionExtras});
  // The drip catcher is shared by preparation and extraction.
  const parkingDock = extraction.props.dock;
  scene.add(parkingDock);
  const gearReturn = createGearReturn(kit);
  const teach = createGuidance(T, kit);
  const frontFocus = new T.Vector3(...FACE_TO_FACE_VIEW.target);
  const frontOffset = new T.Vector3(...FACE_TO_FACE_VIEW.offset);
  const streams = [];
  roots.kettle.traverse(node => {
    if (/^pour(Stream|Drop:\d+)$/.test(node.userData.role)) streams.push(node);
  });
  const rack = [gear.carafe, gear.dripper, gear.paper, bed, ...liquid].map(mesh => ({
    mesh, position: mesh.position.clone(), quaternion: mesh.quaternion.clone(), scale: mesh.scale.clone(),
  }));
  const rest = samplePour(0, 1);
  const state = {};
  const monoState = {};

  function uncoverDryGrains(time) {
    wetting.setTime(time);
    dose.mesh.visible = dose.mesh.count > 0;
    if (dose.mesh.visible) dose.sample(DOSE_SECONDS);
    bed.visible = time > wetting.firstContact;
  }

  function applyStaticPose(mesh, pose) {
    if (!mesh || !pose) return;
    mesh.position.set(pose.x, pose.y, pose.z);
    mesh.rotation.set(pose.pitch || 0, pose.yaw || 0, pose.roll || 0, 'YXZ');
  }

  function applyPersistentTabletop(step, context, frame) {
    const poses = context.worldPoses;
    if (!poses) return frame;
    const { rack: paperRack } = preparation.props;
    const { waste, dock, cup: tastingCup, collectRinseWater, cupCoffee } = extraction.props;
    prepExtras.visible = true;
    extractionExtras.visible = true;

    // Keep all tabletop utensils continuously visible on their 3-1-3 lanes.
    paperRack.visible = true;
    waste.visible = true;
    dock.visible = true;
    tastingCup.visible = true;
    cup.visible = true;

    const movingRack = false;
    if (!movingRack) applyStaticPose(paperRack, poses.rack);
    if (step !== 'discard' && step !== 'rinse') {
      applyStaticPose(waste, poses.pail);
      collectRinseWater(context.worldContents?.pailMl ?? 0);
    } else {
      applyStaticPose(waste, poses.pail);
    }
    if (step !== 'drawdown') {
      applyStaticPose(dock, poses.dock);
      applyStaticPose(tastingCup, poses.cup);
      cupCoffee.update(context.worldContents?.tastingMl ?? 0);
    } else if (!context.preview && context.phase !== 'done') {
      applyStaticPose(dock, poses.dock);
      applyStaticPose(tastingCup, poses.cup);
      cupCoffee.update(0);
    }
    if (step !== 'grounds') {
      applyStaticPose(cup, poses.dose_cup);
      if (['dripper', 'paper', 'rinse', 'discard', 'present_utensil'].includes(step)) {
        wetting.setTime(0);
        dose.mesh.visible = dose.mesh.count > 0;
        dose.sample(0, cup);
      }
    }
    // Kettle sits at Formation D's parked L2 slot during drawdown/serve.
    if ((step === 'drawdown' || step === 'idle') && poses.kettle) {
      const bottomY = roots.kettle.userData.firstPourGeometry.bottomY;
      pivot.position.set(poses.kettle.x, poses.kettle.y - bottomY, poses.kettle.z);
      pivot.rotation.set(poses.kettle.pitch || 0, poses.kettle.yaw ?? 2.79, poses.kettle.roll || 0, 'YXZ');
    }

    // Lock main camera strictly to FACE_TO_FACE_VIEW.
    frame.shot = 'wide';
    frame.focus = frontFocus;
    frame.cameraOffset = frontOffset;
    delete frame.cameraFrom;

    // Clean 2-preset PiP: 'paper_wall' for rinse, 'coffee_bed' for grounds..wait_level, else null.
    const continuous = Boolean(context.insetContinuous);
    if (step === 'rinse') {
      const t = frame.pourState?.t ?? frame.t ?? 0;
      const w = continuous ? 1 : T.MathUtils.smoothstep(t, 2.35, 2.85);
      frame.inset = { preset: 'paper_wall', opacity: w };
    } else if (step === 'grounds') {
      const p = frame.t / Math.max(0.001, DOSE_SECONDS);
      const w = continuous ? 1 : T.MathUtils.smoothstep(p, 0.25, 0.35);
      frame.inset = { preset: 'coffee_bed', opacity: w };
    } else if (step === 'first_pour') {
      const t = frame.pourState?.t ?? 0;
      const w = continuous
        ? 1
        : T.MathUtils.smoothstep(t, POUR_STREAM_ONSET - 0.42, POUR_STREAM_ONSET);
      frame.inset = { preset: 'coffee_bed', opacity: w };
    } else if (step === 'bloom' || (step === 'next_pour' && context.waiting)) {
      frame.inset = { preset: 'coffee_bed', opacity: 1 };
    } else if (step === 'next_pour') {
      const round = roundNumber(step, context);
      const rounds = context.rounds ?? 3;
      const isFinal = round >= rounds;
      const t = frame.pourState?.t ?? 0;
      const take = pourTake(round, rounds);
      const timing = getPourTiming(take);
      const fadeOut = isFinal && !context.looping
        ? 1 - T.MathUtils.smoothstep(t, timing.streamBreak + 0.55, timing.streamBreak + 1.25)
        : 1;
      const fadeIn = continuous ? 1 : T.MathUtils.smoothstep(t, POUR_STREAM_ONSET - 0.42, POUR_STREAM_ONSET);
      frame.inset = { preset: 'coffee_bed', opacity: fadeIn * fadeOut };
    } else {
      frame.inset = { preset: null, opacity: 0 };
    }
    return frame;
  }

  function sample(step, progress, context = {}) {
    parkingDock.visible = step === 'dripper' && !context.carafeOnMat;
    if (parkingDock.visible) parkingDock.position.set(ASSEMBLY_DRIPPER_START.x,DOCK_Y0,ASSEMBLY_DRIPPER_START.z);
    let p = T.MathUtils.clamp(Number.isFinite(progress) ? progress : 0, 0, 1);
    for (const {mesh, position, quaternion, scale} of rack) {
      mesh.position.copy(position);
      mesh.quaternion.copy(quaternion);
      mesh.scale.copy(scale);
      mesh.visible = true;
    }
    roots.outlet.visible = roots.kettle.visible = true;
    dose.mesh.visible=false;
    cup.visible=false;
    wetting.setTime();
    if (step === 'gear_return') {
      prepExtras.visible = extractionExtras.visible = false;
      gear.samplePaperCloth(null);
      gear.setPaperWet(1);
      updateMotion(rest);
      updateBrewer(rest);
      return gearReturn(p * lessonDuration(step, context), rest, context.gearFlight);
    }
    const originalStep = step;
    const inspect = context.inspect;
    const elapsed = p * lessonDuration(step, context);
    if (inspect === 'paper') { step = 'rinse'; p = 1; }
    else if (inspect === 'assembly') { step = 'discard'; p = 1; }
    else if (inspect === 'view' && (step === 'dripper' || step === 'paper')) p = 1;
    else if (inspect) p = 0;
    if(step!=='paper') gear.samplePaperCloth(null);
    const prep = preparationSteps.has(step);
    const pour = pouring(step, context);
    cup.visible=step==='grounds' || pour || step==='bloom' || step==='next_pour';
    if (cup.visible && step!=='grounds') sampleDoseVessels(1,cup);
    prepExtras.visible = prep;
    extractionExtras.visible = !prep && !pour;
    // The rinse samples its own water footprint. A direct seek into a later
    // chapter restores the same paper that the rinse left in the dripper.
    if (step !== 'rinse') gear.setPaperWet(['dripper', 'paper', 'present_utensil'].includes(step) ? 0 : 1);
    let frame;
    if (step === 'present_utensil' && context.utensil === 'kettle') {
      const bell = T.MathUtils.smoothstep(p, 0.04, 0.38) * (1 - T.MathUtils.smoothstep(p, 0.62, 0.96));
      const s = samplePour(2.10 * bell, 1);
      s.flow = 0; s.bedFlow = 0;
      updateMotion(s);
      updateBrewer(rest);
      preparation.props.foldedOnRack();
      preparation.props.shape(0, 0, 0);
      const dockPose = context.worldPoses?.dock;
      if (dockPose) {
        gear.dripper.position.set(dockPose.x, DOCK_DRIPPER_Y, dockPose.z);
        gear.dripper.rotation.set(0, -0.45, 0, 'YXZ');
      }
      for (const stream of streams) stream.visible = false;
      roots.outlet.visible = false;
      const kettleLook = new T.Vector3(
        gear.kettle.parent.position.x + 0.15,
        gear.kettle.parent.position.y + 0.35,
        gear.kettle.parent.position.z + 0.10,
      );
      frame = { label: '展示手冲壶', beat: 0, shot: 'wide', pourState: s, look: kettleLook };
    } else if (pour) {
      const round = roundNumber(step, context);
      const rounds = context.rounds;
      const take = pourTake(round, rounds);
      sampleLessonPour(p, round, rounds, state, context.startingBed, context.bloomSeconds, context.startingCarafeMl);
      sampleLoopLiquids(state, monoState, round, rounds, context);
      applyLessonPourMotion(state, take, LOOP_WINDOWS['pour_' + take], context);

      const targetCarafeMl = state.carafeMillilitres;
      if (Number.isFinite(context.carafeMlOverride)) {
        state.carafeMillilitres = Math.max(0, context.carafeMlOverride);
        state.carafeFilled = Math.min(1, state.carafeMillilitres / 10);
        state.level = carafeHeight(state.carafeMillilitres, carafeFootprint(state.carafeMillilitres));
      }

      updateMotion(state);
      updateBrewer(state);
      if (step==='first_pour') uncoverDryGrains(state.bedTime);
      else if (context.startingBed) uncoverDryGrains(state.bedTime);
      const [text, beat, camera] = pourCues[state.phase];
      let label = text, shot = camera;
      if (state.round === 3 && state.phase === 'start') label = '先在中心稳住水流';
      if (state.phase === 'circle') {
        if (state.round === 2) label = '第二段绕大圈，逐渐收窄';
        if (state.round === 3) label = '缓缓绕开，再收回';
        if (state.bodyTime > 6.8 && state.bodyTime < 8.25) shot = 'glass';
      }
      if (state.round === 3 && context.round === 3 && state.phase === 'start') label = '第三段先在中心稳住水流';
      if (state.round === 2 && context.round > 2 && state.phase === 'circle') label = '绕大圈，逐渐收窄';
      frame = {label, beat, shot, pourState: state, targetCarafeMl};
      if (step === 'first_pour') {
        frame.shot = 'wide';
        const lastDrop = FINAL_POUR_DROPS.at(-1);
        frame.powderCloseup = T.MathUtils.smoothstep(state.t, POUR_STREAM_ONSET-.42, POUR_STREAM_ONSET)
          * (1-T.MathUtils.smoothstep(state.t, lastDrop+.38, lastDrop+.98));
      }
    } else {
      if (step==='grounds') wetting.setTime(0);
      updateMotion(rest);
      const overrideMl = context.persistentMode && prep && Number.isFinite(context.carafeMlOverride) && context.carafeMlOverride > 0.05
        ? context.carafeMlOverride : 0;
      if (overrideMl > 0) {
        updateBrewer({
          ...rest,
          carafeMillilitres: overrideMl,
          carafeFilled: Math.min(1, overrideMl / 10),
          level: carafeHeight(overrideMl, carafeFootprint(overrideMl)),
        });
      } else {
        updateBrewer(rest);
      }
      frame = (prep ? preparation : extraction)(step, p, context);
      if (step==='bloom' && frame.restingBed && context.startingBed) {
        uncoverDryGrains(frame.restingBed.bedTime);
      }
      if (step==='grounds' && p>.95 && !context.instruction && !inspect && !context.persistentMode) {
        frame.pickupPose=rest;
        frame.pickupBlend=T.MathUtils.smootherstep(p,.95,1);
      }
    }
    frame.t = elapsed;
    let instruction = context.instruction;
    if (!instruction && inspect) {
      instruction = {kind:inspect, time:elapsed};
    } else if (!instruction && !context.persistentMode) {
      // Leave a close-up on either side of the teacher's gesture. The recipe
      // clock, water level and final-drip gate still run on their original time.
      const waiting = step === 'bloom' || (step === 'next_pour' && context.waiting);
      const finalDrips = step === 'drawdown' && (context.preview || context.phase !== 'done');
      const window = waiting ? Math.min(GUIDANCE_DURATION, lessonDuration(step,context)-1.1)
        : finalDrips ? (context.preview ? 3.6 : 5.1) : 0;
      const local = elapsed - (step === 'bloom' ? 2.1 : .75);
      if (window>1 && local>=0 && local<window) {
        instruction = {kind:step === 'bloom' ? 'bloom' : finalDrips ? 'drip' : 'level',
          time:local*GUIDANCE_DURATION/window, mix:1-T.MathUtils.smoothstep(local/window,.88,1)};
      }
    }
    if (instruction) {
      const baseLabels = {
        paper:'检查湿滤纸的杯壁和上沿', assembly:'检查空壶和滤杯是否复位',
        view:'把滤杯内侧和分享壶放进镜头', pause:'等待确认当前进度', water:'停水，检查器具是否平稳',
      };
      if (baseLabels[instruction.kind]) frame.label = baseLabels[instruction.kind];
      if (frame.pourState && context.instruction) {
        const base = frame.pourState;
        const blend = instruction.holdBlend ?? T.MathUtils.smoothstep(instruction.holdTime ?? instruction.time,0,.62)*(instruction.mix ?? 1);
        if (instruction.kind==='answer' && base.flow>.006) {
          frame.label = instruction.mix<.8 ? '准备接着注水' : blend<.96 ? '回正壶身，收住水流' : '握稳壶，保持停水';
        }
        const held = {...base, flow:base.flow*(1-blend), bedFlow:base.bedFlow*(1-blend),
          kettleTilt:base.kettleTilt*(1-.92*blend), spoutHeight:base.spoutHeight+.075*base.traverse*blend};
        updateMotion(held, frame.paperImpact, instruction);
        if (!held.paperRinse) updateBrewer(held);
        if (blend>.999) {
          for (const stream of streams) stream.visible=false;
          roots.outlet.visible=false;
        }
        frame.pourState=held;
      }
      // An inspection is performed with the pot resting on the counter.
      if (frame.pourState?.contact === 0 && !context.instruction) delete frame.pourState;
      const guided = teach(frame, {...instruction, step:originalStep});
      guided.beat=frame.beat;
      if (instruction.conversation || instruction.kind==='answer') {
        guided.cameraFrom={shot:frame.shot,focus:frame.focus,offset:frame.cameraOffset,
          blend:instruction.cameraBlend ?? T.MathUtils.smoothstep(instruction.time,0,1.1)*(instruction.mix ?? 1)};
      }
      if (guided.pourState) {
        const {look,left,right,posture,guidanceWeight} = guided;
        guided.pourState={...guided.pourState,guidanceWeight,guidanceFrame:{look,left,right,posture}};
      }
      if (step === 'first_pour') {
        guided.shot = 'wide';
        guided.focus = frontFocus;
        guided.cameraOffset = frontOffset;
        delete guided.cameraFrom;
        guided.powderCloseup = frame.powderCloseup * (1-(guided.guidanceWeight ?? 0));
      }
      return context.persistentMode ? applyPersistentTabletop(step, context, guided) : guided;
    }
    return context.persistentMode ? applyPersistentTabletop(step, context, frame) : frame;
  }

  sample.stageKit = {
    gear, roots, bed, liquid, pivot, dose, doseCup: cup, wetting,
    prepExtras, extractionExtras,
    preparation, extraction,
    updateMotion, updateBrewer, rest, streams, rackDefaults: rack,
    utensils: {
      carafe: gear.carafe,
      dripper: gear.dripper,
      paper: gear.paper,
      kettle: gear.kettle,
      dock: extraction.props.dock,
      rack: preparation.props.rack,
      pail: extraction.props.waste,
      dose_cup: cup,
      cup: extraction.props.cup,
    },
  };
  return sample;
}
