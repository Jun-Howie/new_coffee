// A single demonstration plays once. Holding the last frame waits for the learner.
import {CONVERSATION_HANDOFF, GUIDANCE_DURATION} from '../../../../src/coffee_helper/static/teaching-pause.js';
import { GUIDANCE_FRAMING } from './brew-layout.js';
export {GUIDANCE_DURATION};

const cues = {
  paper: ['先停水，看看滤纸', '看这段纸边', '沿杯壁看一圈，有没有干处或折叠？', '你那边的滤纸贴好了吗？'],
  assembly: ['先让器具放稳', '看木托和分享壶口的接合处', '木托要平稳架在壶口上', '可以看清壶口了吗？'],
  view: ['我们先看一下桌面', '把滤杯和分享壶一起放进镜头', '从这里能看到杯内，也能看到壶身', '画面摆好了吗？'],
  pause: ['先停在这里', '我们核对一下进度', '你刚刚做到哪一步了？', '我听你说'],
  water: ['先停水，稳住器具', '看一下壶嘴和滤杯', '确认壶嘴已经停水，滤杯也放稳了', '现在稳住了吗？'],
  bloom: ['放稳壶，让粉床闷蒸', '看粉面上的小气泡', '留意气泡慢慢散开，等闷蒸计时结束', '你看到粉面有什么变化？'],
  level: ['先停水，观察粉面', '留意滤杯里的水位', '等水面慢慢回落，再判断下一轮', '你那边的水面降下来了吗？'],
  drip: ['滤杯先留在壶口', '看滤杯下方', '留意最后几滴有没有落完', '你那里还在滴吗？'],
  answer: ['我听到了', '我们一起看这里', '对照眼前的器具看一眼', '还有哪里想问？'],
};

function ease(start, end, time) {
  const u = Math.max(0, Math.min(1, (time - start) / (end - start)));
  return u * u * (3 - 2 * u);
}

function pulse(start, crest, end, time) {
  return ease(start, crest, time) * (1 - ease(crest, end, time));
}

export function createGuidance(T, { gear, bed }) {
  const v = (x, y, z) => new T.Vector3(x, y, z);
  bed.geometry.computeBoundingBox();
  const bedLocal = bed.geometry.boundingBox.getCenter(v());
  bedLocal.y = bed.geometry.boundingBox.min.y;
  const bedSurface = () => bed.localToWorld(bedLocal.clone());
  const joint = () => gear.dripper.localToWorld(v(0, .003, 0));
  const rim = () => gear.dripper.localToWorld(v(0, .08795, 0));
  const lastDrop = () => joint().add(v(0, -.13, 0));
  const spout = gear.kettle.children.find(part => part.name === 'Pour_origin' || part.userData.name === 'Pour origin');
  // Use an actual folded-paper vertex so the same landmark follows a folded or seated filter.
  const sheet = gear.paper.children.find(part => part.morphTargetDictionary?.Seated !== undefined
    && (part.name.startsWith('Folded') || part.userData.name?.startsWith('Folded')));
  let edgeIndex = 0;
  if (sheet) {
    const vertex = v(), count = sheet.geometry.attributes.position.count;
    let highest = -Infinity;
    for (let i = 0; i < count; i++) {
      sheet.getVertexPosition(i, vertex);
      const score = vertex.y + .12 * vertex.x - .08 * vertex.z;
      if (score > highest) { highest = score; edgeIndex = i; }
    }
  }
  const paperEdge = () => sheet ? sheet.localToWorld(sheet.getVertexPosition(edgeIndex, v())) : rim();

  function subject(kind, step, frame) {
    if (kind === 'paper') return paperEdge();
    if (kind === 'assembly') return joint();
    if (kind === 'drip') return lastDrop();
    if (kind === 'water') return spout ? spout.getWorldPosition(v()) : rim();
    if (kind === 'view') return joint().lerp(rim(), .50);
    if (kind === 'level' || kind === 'bloom') return bedSurface();
    if (frame.look) return frame.look.clone();
    if (step === 'paper' || step === 'rinse') return paperEdge();
    if (step === 'dripper' || step === 'discard') return joint();
    if (step === 'drawdown') return lastDrop();
    return bedSurface();
  }

  function pose(frame, { kind = 'answer', step, time = 0, mix = 1, conversation = false, sustained = false } = {}) {
    if (!Object.hasOwn(cues, kind)) kind = 'answer';
    const dialogue = kind === 'answer' || (kind === 'pause' && conversation);
    const listening = kind === 'pause';
    const t = Math.max(0, dialogue && sustained ? time : Math.min(time, GUIDANCE_DURATION));
    const object = subject(kind, step, frame);
    const strength = ease(0, .40, t) * Math.max(0, Math.min(1, mix));
    const busyRight = Boolean(frame.pourState || (frame.right?.point && (frame.right.weight ?? 1) > 0));
    const busyLeft = Boolean(frame.left?.point && (frame.left.weight ?? 1) > 0);
    const side = busyLeft ? 'right' : busyRight ? 'left' : object.x < -.15 ? 'right' : 'left';
    const sign = side === 'left' ? 1 : -1;
    // One eye-level teaching frame fits the face, the indicating paw and the working surface.
    const focus = v(...GUIDANCE_FRAMING.target);
    const cameraOffset = v(...GUIDANCE_FRAMING.offset);
    const viewer = focus.clone().add(cameraOffset);
    let gaze = ease(.42, 1.30, t);
    gaze *= 1 - .93 * ease(1.68, 2.30, t) * (1 - ease(3.65, 4.56, t));
    if (kind === 'pause') gaze = ease(.42, 1.30, t);
    const baseLook = frame.look || object;
    let lessonLook = baseLook.clone().lerp(object, ease(1.3, 1.8, t)).lerp(viewer, gaze);
    if (dialogue) {
      // Interpolate the sight line, so the more distant audience doesn't pull the
      // eyes abruptly off a nearby object as soon as its blend becomes nonzero.
      const eye = v(-.15, 3.03, -.77);
      const toViewer = viewer.clone().sub(eye);
      const from = baseLook.clone().lerp(object, ease(.70, 1.45, t)).sub(eye);
      const length = from.length();
      gaze = ease(.08, .83, t);
      if (!listening) gaze *= 1 - .86 * ease(1.55, 2.43, t) * (1 - ease(3.16, 4.24, t));
      lessonLook = from.normalize().lerp(toViewer.clone().normalize(), gaze).normalize()
        .multiplyScalar(T.MathUtils.lerp(length, toViewer.length(), gaze)).add(eye);
    }
    const look = baseLook.clone().lerp(lessonLook, strength);
    const beat = t < .78 ? 0 : t < 1.82 ? 1 : t < 4.49 ? 2 : 3;
    const caption = cues[kind][beat];
    const label = frame.label && frame.label !== caption ? `${frame.label} · ${caption}` : caption;
    const out = {...frame, gestureTake: dialogue ? (listening ? 'listening' : 'answering') : undefined, t, look, shot: 'work', focus, cameraOffset, beat, label,
      guidanceWeight: strength, guidanceTarget: object};
    if (mix <= 0) return {...frame, guidanceWeight: 0, guidanceTarget: object};
    const occupied = busyRight || busyLeft;
    let lift = 0, settle = 0, carry = 0, breathing = 0;
    if (dialogue) {
      // The shoulder anticipates the forearm. A listening acknowledgement is smaller
      // than a spoken explanation, and the paw stays closer when the other one holds a pot.
      lift = ease(.66, listening ? 1.78 : 2.08, t);
      settle = ease(listening ? 3.65 : 4.71, listening ? 5.53 : 6.38, t);
      const late = ease(6.6, 8.8, t);
      const breathPhase = t * 1.36 + .34 * Math.sin(.51 * t);
      breathing = Math.sin(breathPhase);
      carry = lift * (1 - settle) + late * (listening ? .065 : .13) * (1 + .12 * breathing);
      const engage = ease(.12, .88, t);
      const agreement = listening
        ? .072 * pulse(.95, 1.32, 1.83, t) + .052 * pulse(3.70, 4.15, 4.82, t)
        : .041 * pulse(.68, .99, 1.44, t) + .058 * pulse(2.48, 2.94, 3.62, t);
      const laterNod = (listening ? .046 : .036) * pulse(8.1, 8.60, 9.37, t)
        + .030 * pulse(14.32, 14.83, 15.61, t);
      const shoulder = ease(.31, 1.20, t) * (1 - settle) + late * .09;
      out.posture = {
        side, shoulderSweep: busyLeft && busyRight ? 0 : strength * shoulder * (listening ? .43 : occupied ? .60 : .86),
        eyeContact: strength * gaze,
        nod: strength * (agreement + laterNod + .011 * breathing * engage),
        tilt: strength * sign * engage * ((listening ? .054 : .024) * (1 - .65 * settle)
          + late * .012 * Math.sin(.76 * t)),
        torsoTurn: strength * sign * shoulder * (listening ? .030 : .066),
        breath: strength * engage * (.014 * breathing + .004 * Math.sin(.77 * t)),
      };
    }
    // The two original grip targets and the pouring IK belong to the interrupted operation.
    if (busyRight && busyLeft) return out;

    const invitation = v(sign * .88 - .10, 1.77, -.64);
    const low = 1 - ease(1.22, 1.43, object.y);
    const audiencePalm = v(-.22 * sign, .41, .89).normalize();
    if (dialogue) {
      const reach = ease(1.28, 2.91, t);
      const offer = ease(3.08, 4.47, t);
      const cradle = v(sign * .99 - .10, 1.44, -.98);
      const front = object.clone();
      front.x = sign * Math.max(.76, sign * front.x + .72);
      front.y = Math.max(.99, front.y + .14 + .07 * low);
      front.z = Math.min(-.41, front.z - .31 - .10 * low);
      if (occupied) front.lerp(cradle, .24);
      const target = cradle.clone().lerp(listening ? invitation : front, reach * (listening ? .48 : 1));
      if (!listening) target.lerp(invitation, .80 * offer);
      target.y += (listening ? .038 : .09) * pulse(.75, 1.76, 2.68, t)
        - (listening ? .019 : .061) * pulse(2.52, 3.18, 3.85, t) + .014 * breathing;
      target.z -= .061 * Math.sin(Math.PI * lift) + .10 * settle;
      target.x += sign * (.052 * Math.sin(Math.PI * reach) + .012 * breathing);
      const hold = carry * strength * (listening ? occupied ? .47 : .64 : occupied ? .71 : 1);
      if (hold > 0) {
        const under = v(-.26 * sign, .90, .24).normalize();
        const toObject = object.clone().sub(target).normalize();
        const welcome = v(-.62 * sign, .32, .73).normalize();
        const indicate = listening ? .12 : reach * (1 - .82 * offer);
        const direction = welcome.clone().lerp(toObject, indicate * .88).normalize();
        out[side] = {point:target, weight:hold, free:true, gestureTime:t, motionGesture:out.gestureTake, motionStrength:strength, mode:'present',
          palmNormal:under.lerp(audiencePalm, listening ? .47 : .36 + .41 * offer).normalize(),
          direction, approach:toObject.negate(),
          curl:.18 - .078 * lift + .045 * settle + .017 * Math.sin(1.34 * t + .5)};
      }
      if (!occupied) out.upright = T.MathUtils.lerp(frame.upright ?? 0, .09 + .70 * gaze, strength);
      return out;
    }

    const emphasis = ease(2.38, 3.15, t);
    const invite = ease(3.76, 4.54, t);
    // Stay outside the glass even when pointing down its side. The paw faces the subject;
    // the offset leaves the paper, bubbles and last drop visible to the viewer.
    const point = object.clone();
    point.x += sign * (kind === 'paper' ? .59 : .76);
    point.x = sign * Math.max(.74, sign * point.x);
    point.z = Math.min(-.24, point.z - .25);
    point.y += .12;
    // The wrist describes what to watch while the material continues moving.
    // Scoop beside the swelling bed, descend beside the receding level, or
    // follow one drop below the outlet. The gaze is free to lead these cues.
    const observation = kind === 'bloom' || kind === 'level' || kind === 'drip';
    if (observation) {
      const follow = ease(2.25, kind === 'drip' ? 2.84 : 3.45, t);
      const release = ease(3.62, 4.54, t);
      const crest = pulse(1.55, 2.27, 3.08, t);
      const motion = follow * (1-release);
      point.x += sign*(.11*crest - .045*motion);
      point.z += .07*crest - .06*motion;
      point.y += kind === 'bloom' ? .115*motion : .18 - (kind === 'drip' ? .22 : .17)*motion;
      out.posture = {side, shoulderSweep:strength*.42*ease(.61,1.78,t)*(1-ease(4.18,5.92,t))};
    }
    if (kind === 'drip') {
      // Indicate the outlet from above and behind the carafe's glass wall.
      point.y += .11 * low;
      point.z -= .22;
    }
    if (kind === 'paper') point.z -= .13 * emphasis;
    if (kind === 'view' || kind === 'assembly') {
      point.x += sign * .11 * emphasis;
      point.y += .12 * emphasis;
    }
    // A conversational palm comes up beside the apron for a question and turns back
    // to the learner after indicating the object. Neither movement crosses the cup.
    if (kind === 'pause' || kind === 'answer') point.lerp(invitation, kind === 'pause' ? 1 : .55);
    point.lerp(invitation, .37 * invite);
    // Indicate a low outlet from the bear's side of the glass.
    point.y += .07 * low;
    point.z -= .10 * low;
    const outward = point.clone().sub(object).normalize();
    const present = ['pause','answer','view','water'].includes(kind);
    const normal = present ? audiencePalm : v(-.28 * sign, .88, .10).normalize();
    const weight = strength * ease(1.03, 2.23, t) * (1 - ease(4.75, 6.25, t));
    if (weight > 0) {
      const hand = {point, weight, mode: present ? 'present' : 'point', free: true,
        approach: outward, palmNormal: normal, curl: present ? .14 : .12,
        thumbFlex: present ? .77 + .07*emphasis - .12*invite : .87 + .11*emphasis - .19*invite};
      if (present) {
        const open = v(.20 * sign, .95, .12).normalize();
        hand.direction = kind === 'water' || kind === 'view'
          ? v(-.55 * sign, .70, .15).normalize().lerp(open, invite).normalize() : open;
      }
      out[side] = hand;
    }
    if (!busyLeft && !busyRight) out.upright = T.MathUtils.lerp(frame.upright ?? 0, .08 + .74*gaze, strength);
    return out;
  }

  return function sample(frame, cue = {}) {
    const current = pose(frame, cue);
    if (!cue.from || cue.mix === 0) return current;
    const conversation = (cue.kind === 'answer' || cue.conversation)
      && (cue.from.kind === 'answer' || cue.from.conversation);
    const duration = conversation ? CONVERSATION_HANDOFF : .4;
    const time = cue.time ?? 0;
    if (time >= duration) return current;
    const previous = sample(frame, {...cue.from, step:cue.step,
      time:(cue.from.time ?? 0) + (conversation ? time : 0), mix:(cue.from.mix ?? 1) * (cue.mix ?? 1)});
    const blend = ease(0, duration, time);
    const gazeBlend = conversation ? ease(.22, 1.17, time) : blend;
    current.look = (previous.look ?? current.look).clone().lerp(current.look, gazeBlend);
    current.guidanceWeight = T.MathUtils.lerp(previous.guidanceWeight, current.guidanceWeight, blend);
    current.upright = T.MathUtils.lerp(previous.upright ?? 0, current.upright ?? 0, blend);
    if (previous.posture || current.posture) {
      const prior = previous.posture, next = current.posture;
      const posture = {side:blend < .5 ? prior?.side ?? next.side : next?.side ?? prior.side};
      for (const key of ['shoulderSweep','eyeContact','nod','tilt','torsoTurn','breath']) {
        posture[key] = T.MathUtils.lerp(prior?.[key] ?? 0, next?.[key] ?? 0, blend);
      }
      current.posture = posture;
    }
    // Keep the listening paw up until the answer's forearm has arrived. The
    // gesturing side may change, but both sides keep their own occupied grips.
    const handBlend = conversation ? ease(.70, duration, time) : blend;
    for (const side of ['left','right']) {
      const from = previous[side], to = current[side];
      if (!from?.free || (to?.weight && !to.free)) continue;
      if (time === 0) { current[side] = from; continue; }
      const hand = {...from, weight:T.MathUtils.lerp(from.weight, to?.weight ?? 0, handBlend)};
      if (to?.free) {
        hand.point = from.point.clone().lerp(to.point, blend);
        for (const key of ['direction','palmNormal','approach']) {
          if (from[key] && to[key]) hand[key] = from[key].clone().lerp(to[key], blend).normalize();
        }
        hand.curl = T.MathUtils.lerp(from.curl ?? .12, to.curl ?? .12, blend);
        if (from.thumbFlex !== undefined || to.thumbFlex !== undefined) {
          hand.thumbFlex = T.MathUtils.lerp(from.thumbFlex ?? .90, to.thumbFlex ?? .90, blend);
        }
        if (Number.isFinite(to.gestureTime)) {
          hand.gestureTime = T.MathUtils.lerp(Math.min(from.gestureTime ?? 0, GUIDANCE_DURATION), to.gestureTime, blend);
        }
      }
      current[side] = hand;
    }
    return current;
  };
}
