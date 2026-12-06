/**
 * Breathing idle poses, loopable pouring/rinsing time remapper, and multi-owner
 * interaction overlays (dialogue, confirm lock, safety warnings, micro-hints).
 *
 * All overlays preserve the constant FACE_TO_FACE_VIEW main camera and respect
 * physical safety (stopping any active water stream on warnings or Q&A).
 */
import { DRIPPER_Y0, FACE_TO_FACE_VIEW } from './brew-layout.js';

function clamp01(x) {
  return Math.max(0, Math.min(1, x));
}

function ease(x) {
  const u = clamp01(x);
  return u * u * (3 - 2 * u);
}

function pulse(start, peak, end, t) {
  return ease((t - start) / Math.max(1e-4, peak - start))
    * (1 - ease((t - peak) / Math.max(1e-4, end - peak)));
}

// Verified seamless integer-revolution loop windows inside first-pour.js / rinse takes.
export const LOOP_WINDOWS = Object.freeze({
  // One full turn of the paper-wall trace. At these symmetric instants its
  // 1.08-turn smoothstep reaches .04 and 1.04 turns at the same speed.
  rinse:  Object.freeze({ loopStart: 3.534455, loopEnd: 7.998341 }),
  pour_1: Object.freeze({ loopStart: 4.75, loopEnd: 7.32 }),
  pour_2: Object.freeze({ loopStart: 6.79, loopEnd: 10.42 }),
  pour_3: Object.freeze({ loopStart: 7.35, loopEnd: 11.22 }),
});

/**
 * Map linear wall-clock elapsed time onto a pour/rinse take with an optional
 * seamless looping middle section until `exitElapsed` is signalled.
 *
 * Returns both `sampleTime` (cyclic kettle/arm trajectory) and `monoTime`
 * (monotonic physical clock so carafe liquid, wetting, and outflow never rewind).
 */
export function mapLoopableTime(elapsed, {
  duration, loopStart, loopEnd, looping = false, exitElapsed = null, stopTime,
  enteredAt = 0, phaseOffset = 0,
}) {
  const t = Math.max(0, Number.isFinite(elapsed) ? elapsed : 0);
  if (!looping || !Number.isFinite(loopStart) || !Number.isFinite(loopEnd) || loopEnd <= loopStart) {
    const sampleTime = Math.min(duration, t);
    return { sampleTime, monoTime: sampleTime, done: t >= duration, inLoop: false };
  }
  const period = loopEnd - loopStart;
  const phaseAt = clock => loopStart + (((clock - loopStart + phaseOffset) % period) + period) % period;
  const join = Math.max(enteredAt, loopStart);
  const blendSeconds = .55;
  if (exitElapsed === null || t < exitElapsed) {
    const inLoop = t >= join;
    const entryAge = t - join;
    return { sampleTime: inLoop ? phaseAt(t) : t, monoTime: t, done: false, inLoop,
      loopEntry: inLoop && entryAge < blendSeconds ? { sourceTime: t, mix: ease(entryAge / blendSeconds) } : undefined };
  }
  // Join the authored cutoff directly. A separate sample continues the live
  // orbit during the handover instead of racing through omitted circles.
  const sourceLoop = exitElapsed >= join;
  const source = sourceLoop ? phaseAt(exitElapsed) : exitElapsed;
  const age = t - exitElapsed;
  const sampleTime = Math.max(source, stopTime ?? source) + age;
  return {
    sampleTime: Math.min(duration, sampleTime),
    monoTime: t,
    done: sampleTime >= duration,
    inLoop: false,
    loopExit: {
      sourceTime: source + age, sourceLoop, startedAt: exitElapsed, elapsed: age, mix: ease(age / blendSeconds),
      entryMix: sourceLoop ? ease((t - join) / blendSeconds) : 0,
      enterMixAtExit: sourceLoop ? ease((exitElapsed - join) / blendSeconds) : 0,
      entrySourceTime: exitElapsed + age,
    },
  };
}

export const INTERACTION_SPECS = Object.freeze({
  confirm_lock:      Object.freeze({ priority: 100, defaultDuration: Infinity, stopsWater: true,  hardBlockInset: true,  dialogue: false, label: '等待确认当前进度' }),
  warn_stabilize:    Object.freeze({ priority:  90, defaultDuration: 5.0,      stopsWater: true,  hardBlockInset: true,  dialogue: false, label: '请先扶稳器具' }),
  warn_stop_water:   Object.freeze({ priority:  80, defaultDuration: 4.8,      stopsWater: true,  hardBlockInset: false, dialogue: false, label: '请先停水' }),
  warn_missing_gear: Object.freeze({ priority:  75, defaultDuration: 4.8,      stopsWater: true,  hardBlockInset: false, dialogue: false, label: '请先检查滤杯内器具' }),
  fix_paper:         Object.freeze({ priority:  70, defaultDuration: 5.2,      stopsWater: true,  hardBlockInset: false, dialogue: false, label: '请检查并整理滤纸' }),
  nod_resume:        Object.freeze({ priority:  30, defaultDuration: 1.5,      stopsWater: false, hardBlockInset: false, dialogue: false, label: '进度已恢复，继续当前步骤' }),
  answering:         Object.freeze({ priority:  25, defaultDuration: 6.6,      stopsWater: true,  hardBlockInset: false, dialogue: true,  label: '正在回答你的问题' }),
  listening:         Object.freeze({ priority:  20, defaultDuration: 6.6,      stopsWater: true,  hardBlockInset: false, dialogue: true,  label: '正在认真听你说' }),
  ask_last_drip:     Object.freeze({ priority:  15, defaultDuration: 4.5,      stopsWater: false, hardBlockInset: false, dialogue: false, label: '看看最后几滴落完了吗？' }),
  hint_carafe:       Object.freeze({ priority:  12, defaultDuration: 3.4,      stopsWater: false, hardBlockInset: false, dialogue: false, label: '记得倒掉分享壶里的润纸水哦' }),
  nudge:             Object.freeze({ priority:  10, defaultDuration: 3.2,      stopsWater: false, hardBlockInset: false, dialogue: false, label: '准备好就可以继续这一步啦' }),
});

/**
 * Multi-owner priority stack for orthogonal stage interactions.
 * Keeps voice, safety alerts, confirm-lock, and micro-hints cleanly isolated.
 */
export function createInteractionStack() {
  const entries = new Map(); // owner -> entry
  const FADE_IN = 0.32;
  const FADE_OUT = 0.42;

  function set(kind, { owner = 'default', held = false, focusTarget = null, now = 0, duration } = {}) {
    if (!Object.hasOwn(INTERACTION_SPECS, kind)) {
      throw new Error(`Unknown interaction kind: ${kind}`);
    }
    const spec = INTERACTION_SPECS[kind];
    const existing = entries.get(owner);
    if (existing && existing.kind === kind && existing.release === Infinity && held) {
      existing.focusTarget = focusTarget ?? existing.focusTarget;
      return existing;
    }
    const len = Number.isFinite(duration) ? duration : spec.defaultDuration;
    const entry = {
      kind,
      owner,
      priority: spec.priority,
      start: now,
      release: held || !Number.isFinite(len) ? Infinity : now + len,
      focusTarget,
      spec,
    };
    entries.set(owner, entry);
    return entry;
  }

  function clear(owner, now = 0) {
    if (owner === undefined) {
      for (const entry of entries.values()) {
        entry.release = Math.min(entry.release, now);
      }
      return;
    }
    const entry = entries.get(owner);
    if (entry) entry.release = Math.min(entry.release, now);
  }

  function clearImmediate(owner) {
    if (owner === undefined) entries.clear();
    else entries.delete(owner);
  }

  function resolve(now = 0) {
    let best = null;
    for (const [owner, entry] of entries) {
      const fade = entry.release === Infinity ? 0 : clamp01((now - entry.release) / FADE_OUT);
      if (fade >= 1) {
        entries.delete(owner);
        continue;
      }
      const time = Math.max(0, now - entry.start);
      const mix = ease(time / FADE_IN) * (1 - ease(fade));
      if (!best || entry.priority > best.priority || (entry.priority === best.priority && entry.start > best.start)) {
        best = { ...entry, time, mix, fading: fade > 0 };
      }
    }
    return best;
  }

  function activeOwners() {
    return [...entries.keys()];
  }

  return { set, clear, clearImmediate, resolve, activeOwners };
}

/**
 * Generate a gentle, living face-to-face breathing idle frame (eliminates frozen end-frames).
 */
export function sampleIdleFrame(T, elapsed = 0, {
  lookAt = 'viewer',
  smilingFinish = false,
  label = '准备开始',
  beat = 0,
} = {}) {
  const t = Math.max(0, Number.isFinite(elapsed) ? elapsed : 0);
  const viewer = new T.Vector3(...FACE_TO_FACE_VIEW.target).add(new T.Vector3(...FACE_TO_FACE_VIEW.offset));
  const brewer = new T.Vector3(0, DRIPPER_Y0 + 0.30, 0);
  const breathWave = Math.sin(t * 1.45);
  const gentleDrift = 0.5 + 0.5 * Math.sin(t * 0.42);
  const gaze = lookAt === 'brewer'
    ? brewer.clone().lerp(viewer, 0.22 * gentleDrift)
    : viewer.clone().lerp(brewer, lookAt === 'gentle_check' ? 0.40 * gentleDrift : 0.08 * gentleDrift);
  const sway = Math.sin(t * 0.72);
  const happyNod = smilingFinish ? 0.032 * Math.sin(t * 1.15) : 0.010 * breathWave;

  return {
    t,
    shot: 'wide',
    look: gaze,
    upright: 0.22 + 0.06 * breathWave,
    beat,
    label,
    posture: {
      side: 'left',
      shoulderSweep: smilingFinish ? 0.08 : 0,
      eyeContact: lookAt === 'brewer' ? 0.35 : 0.92,
      nod: happyNod,
      tilt: (smilingFinish ? 0.032 : 0.016) * sway,
      torsoTurn: 0.022 * Math.sin(t * 0.55),
      breath: 0.016 * breathWave + 0.004 * Math.sin(t * 0.8),
    },
  };
}

/**
 * Overlay a resolved interaction onto any lesson/idle frame without moving the main camera.
 */
export function applyStageInteraction(T, baseFrame, active, landmarks = {}) {
  if (!active || active.mix <= 0.001) return baseFrame;
  const v = (x, y, z) => new T.Vector3(x, y, z);
  const viewer = v(...FACE_TO_FACE_VIEW.target).add(v(...FACE_TO_FACE_VIEW.offset));
  const dripperTop = landmarks.dripperTop ?? v(0, DRIPPER_Y0 + 0.50, 0);
  const carafeCenter = landmarks.carafeCenter ?? v(0, 0.18, 0);
  const focusPoint = (active.focusTarget && landmarks[active.focusTarget]) || dripperTop;

  const { kind, time: t, mix: strength } = active;
  const out = {
    ...baseFrame,
    shot: 'wide',
    guidanceWeight: Math.max(baseFrame.guidanceWeight ?? 0, strength),
    interactionKind: kind,
  };

  // Safe water cutoff when warning or dialogue interrupts an active pour.
  if (active.spec.stopsWater && out.pourState) {
    const blend = strength;
    const base = out.pourState;
    out.pourState = {
      ...base,
      flow: base.flow * (1 - blend),
      bedFlow: (base.bedFlow ?? base.flow) * (1 - blend),
      kettleTilt: base.kettleTilt * (1 - 0.92 * blend),
      spoutHeight: base.spoutHeight + 0.075 * (base.traverse ?? 0) * blend,
    };
  }

  const busyRight = Boolean(out.pourState || (out.right?.point && (out.right.weight ?? 1) > 0 && !out.right.free));
  const busyLeft = Boolean(out.left?.point && (out.left.weight ?? 1) > 0 && !out.left.free);
  const freeSide = busyLeft ? (busyRight ? null : 'right') : 'left';
  const sign = freeSide === 'left' ? 1 : -1;
  const baseLook = out.look ? out.look.clone() : dripperTop.clone();
  const breath = Math.sin(t * 1.45);

  const audiencePalm = v(-0.22 * sign, 0.41, 0.89).normalize();

  if (kind === 'warn_stop_water') {
    // Clear, friendly halt gesture: open palm facing viewer/kettle + attentive head up.
    out.look = baseLook.lerp(viewer, 0.88 * strength);
    out.upright = T.MathUtils.lerp(out.upright ?? 0.2, 0.78, strength);
    out.posture = {
      side: freeSide || 'left',
      shoulderSweep: 0.72 * strength,
      eyeContact: 0.95 * strength,
      nod: -0.025 * strength + 0.012 * Math.sin(t * 4.2) * strength,
      tilt: 0.03 * sign * strength,
      torsoTurn: 0.05 * sign * strength,
      breath: 0.015 * breath * strength,
    };
    if (freeSide) {
      out[freeSide] = {
        point: v(sign * 0.82 - 0.10, 1.78 + 0.04 * Math.sin(t * 3.2), -0.42),
        weight: strength,
        free: true,
        mode: 'present',
        gestureTime: Math.min(t, 3.0),
        palmNormal: v(-0.08 * sign, 0.14, 0.98).normalize(),
        direction: v(0.08 * sign, 0.98, -0.14).normalize(),
        approach: v(0, 0, -1),
        curl: 0.06,
        thumbFlex: 0.45,
      };
    }
  } else if (kind === 'warn_stabilize') {
    // Both free paws raised palms-down/forward in calming stabilize gesture.
    out.look = baseLook.lerp(viewer.clone().lerp(carafeCenter, 0.35), strength);
    out.upright = T.MathUtils.lerp(out.upright ?? 0.2, 0.65, strength);
    out.posture = {
      side: 'left',
      shoulderSweep: 0.55 * strength,
      eyeContact: 0.85 * strength,
      nod: -0.02 * strength,
      tilt: 0,
      torsoTurn: 0,
      breath: 0.014 * breath * strength,
    };
    for (const side of ['left', 'right']) {
      if ((side === 'left' && busyLeft) || (side === 'right' && busyRight)) continue;
      const s = side === 'left' ? 1 : -1;
      out[side] = {
        point: v(s * 0.92 - 0.12, 1.48 + 0.04 * Math.sin(t * 2.8), -0.48),
        weight: strength * 0.88,
        free: true,
        mode: 'present',
        gestureTime: Math.min(t, 2.8),
        palmNormal: v(0, -0.92, 0.38).normalize(),
        direction: v(-0.15 * s, 0.25, 0.95).normalize(),
        approach: v(0, 1, 0),
        curl: 0.10,
        thumbFlex: 0.55,
      };
    }
  } else if (kind === 'warn_missing_gear' || kind === 'fix_paper') {
    const targetPt = focusPoint.clone();
    const glance = ease(t / 1.1) * (1 - 0.55 * pulse(1.5, 2.4, 3.6, t));
    out.look = baseLook.lerp(targetPt.clone().lerp(viewer, glance), strength);
    out.upright = T.MathUtils.lerp(out.upright ?? 0.2, 0.62, strength);
    out.posture = {
      side: freeSide || 'left',
      shoulderSweep: 0.65 * strength,
      eyeContact: 0.78 * strength,
      nod: 0.03 * pulse(0.7, 1.3, 2.0, t) * strength,
      tilt: 0.04 * sign * strength,
      torsoTurn: 0.05 * sign * strength,
      breath: 0.014 * breath * strength,
    };
    if (freeSide) {
      const pt = targetPt.clone().add(v(sign * 0.68, 0.22 + 0.04 * Math.sin(t * 2.6), -0.32));
      out[freeSide] = {
        point: pt,
        weight: strength * 0.92,
        free: true,
        mode: 'point',
        gestureTime: Math.min(t, 3.2),
        palmNormal: v(-0.28 * sign, 0.88, 0.10).normalize(),
        direction: targetPt.clone().sub(pt).normalize(),
        approach: pt.clone().sub(targetPt).normalize(),
        curl: 0.14,
        thumbFlex: 0.85,
      };
    }
  } else if (kind === 'confirm_lock' || kind === 'listening' || kind === 'answering') {
    const isAnswer = kind === 'answering';
    const isConfirm = kind === 'confirm_lock';
    const reach = ease((t-.14)/(isAnswer ? 1.10 : .86));
    const offer = pulse(1.20,2.29,4.08,t);
    const gather = ease((t-4.05)/1.67);
    const gesture = strength * reach * (1 - (isAnswer ? .81 : .74)*gather);
    const nodWave = isAnswer
      ? 0.045 * pulse(0.6, 1.1, 1.6, t) + 0.04 * pulse(2.4, 2.9, 3.5, t)
      : 0.055 * pulse(0.8, 1.25, 1.8, t) + 0.035 * Math.sin(t * 0.9);
    out.look = baseLook.lerp(viewer, (isConfirm ? 0.95 : 0.88) * strength);
    // A spoken pause does not unload a pot or bring both carrying shoulders
    // upright. Keep the working arm's base and let the head and free paw reply.
    if (!busyLeft && !busyRight) {
      out.upright = T.MathUtils.lerp(out.upright ?? 0.2, isConfirm ? 0.68 : 0.72, strength);
    }
    out.posture = {
      side: freeSide || 'left',
      shoulderSweep: (isConfirm ? .28*strength : (isAnswer ? .66 : .42)*gesture),
      eyeContact: 0.95 * strength,
      nod: (nodWave + 0.012 * breath) * strength,
      tilt: (isAnswer ? 0.025 : 0.048) * sign * strength,
      torsoTurn: (isAnswer ? 0.055 : 0.030) * sign * strength,
      breath: 0.015 * breath * strength,
    };
    if (freeSide && !isConfirm) {
      const pt = isAnswer
        ? v(sign*(.82+.14*offer)-.10, 1.68+.11*offer+.024*breath, -.58+.16*offer)
        : v(sign * 0.90 - 0.10, 1.54 + 0.025 * breath, -0.76);
      out[freeSide] = {
        point: pt,
        weight: gesture * (isAnswer ? .85 : .56),
        free: true,
        mode: 'present',
        gestureTime: t,
        motionGesture: kind,
        motionStrength: strength,
        palmNormal: audiencePalm,
        direction: v(0.20 * sign, 0.85, 0.35).normalize(),
        approach: v(-0.2 * sign, 0.2, -0.9).normalize(),
        curl: isAnswer ? 0.14 : 0.20,
        thumbFlex: 0.72,
      };
    }
  } else if (kind === 'nod_resume') {
    const doubleNod = 0.085 * pulse(0.08, 0.38, 0.68, t) + 0.070 * pulse(0.62, 0.92, 1.28, t);
    out.look = baseLook.lerp(viewer, 0.90 * strength);
    out.posture = {
      side: 'left',
      shoulderSweep: 0.10 * strength,
      eyeContact: 0.95 * strength,
      nod: doubleNod * strength,
      tilt: 0.02 * strength,
      torsoTurn: 0,
      breath: 0.012 * breath * strength,
    };
  } else if (kind === 'ask_last_drip') {
    const glance = ease(t / 0.8) * (1 - 0.6 * pulse(1.2, 2.2, 3.3, t));
    out.look = baseLook.lerp(carafeCenter.clone().lerp(viewer, glance), strength);
    out.upright = T.MathUtils.lerp(out.upright ?? 0.2, 0.45, strength);
    out.posture = {
      side: freeSide || 'left',
      shoulderSweep: 0.35 * strength,
      eyeContact: 0.80 * strength,
      nod: 0.04 * pulse(0.9, 1.4, 2.0, t) * strength,
      tilt: 0.055 * sign * strength,
      torsoTurn: 0.04 * sign * strength,
      breath: 0.014 * breath * strength,
    };
    if (freeSide) {
      const pt = carafeCenter.clone().add(v(sign * 0.74, 0.22, -0.35));
      out[freeSide] = {
        point: pt,
        weight: strength * 0.72,
        free: true,
        mode: 'point',
        gestureTime: Math.min(t, 2.6),
        palmNormal: v(-0.28 * sign, 0.88, 0.10).normalize(),
        direction: carafeCenter.clone().sub(pt).normalize(),
        approach: pt.clone().sub(carafeCenter).normalize(),
        curl: 0.14,
        thumbFlex: 0.82,
      };
    }
  } else if (kind === 'hint_carafe') {
    out.look = baseLook.lerp(carafeCenter.clone().lerp(viewer, 0.55), strength);
    out.posture = {
      side: freeSide || 'left',
      shoulderSweep: 0.32 * strength,
      eyeContact: 0.75 * strength,
      nod: 0.03 * pulse(0.5, 1.0, 1.6, t) * strength,
      tilt: 0.03 * sign * strength,
      torsoTurn: 0.03 * sign * strength,
      breath: 0.012 * breath * strength,
    };
    if (freeSide) {
      const pt = carafeCenter.clone().add(v(sign * 0.76, 0.18, -0.32));
      out[freeSide] = {
        point: pt,
        weight: strength * 0.78,
        free: true,
        mode: 'point',
        gestureTime: Math.min(t, 2.2),
        palmNormal: v(-0.28 * sign, 0.88, 0.10).normalize(),
        direction: carafeCenter.clone().sub(pt).normalize(),
        approach: pt.clone().sub(carafeCenter).normalize(),
        curl: 0.14,
        thumbFlex: 0.82,
      };
    }
  } else if (kind === 'nudge') {
    out.look = baseLook.lerp(viewer, 0.88 * strength);
    out.posture = {
      side: 'left',
      shoulderSweep: 0.15 * strength,
      eyeContact: 0.90 * strength,
      nod: 0.055 * pulse(0.4, 0.9, 1.5, t) * strength,
      tilt: 0.045 * Math.sin(t * 1.2) * strength,
      torsoTurn: 0.025 * strength,
      breath: 0.014 * breath * strength,
    };
  }

  // Forward guidance frame into pourState so firstPourPose blends head + free paw cleanly.
  if (out.pourState) {
    out.pourState = {
      ...out.pourState,
      guidanceWeight: strength,
      guidanceFrame: {
        look: out.look,
        left: out.left,
        right: out.right,
        posture: out.posture,
      },
    };
  }

  return out;
}
