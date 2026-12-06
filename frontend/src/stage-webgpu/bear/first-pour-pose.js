import * as T from 'three/webgpu';
import { applyGuidanceHead, createFreePaw, prepareFreeShoulder } from './free-paw.js';
import { createGearCircle, GEAR_CIRCLE_SECONDS } from './gear-circle.js';
import { createHandlingMotion } from './lesson-motion.js';
import { BEAR_X } from '../scene/brew-layout.js';

const vec = (x, y, z) => new T.Vector3(x, y, z);

export function placeBearista(model) {
  model.scale.setScalar(4.45);
  model.position.set(BEAR_X, -1.97, -1.75);
}

export function palmFrame(fingerAxis, palmUp) {
  const x = fingerAxis.normalize();
  const z = new T.Vector3().crossVectors(x, palmUp).normalize();
  const y = new T.Vector3().crossVectors(z, x);
  return new T.Quaternion().setFromRotationMatrix(new T.Matrix4().makeBasis(x, y, z));
}

// The elbow (or knee) stays in the plane defined by its pole. Bone lengths
// come from the resting bear, independently of the human reference skeleton.
export function twoBoneIK(upper, lower, end, scale, pole, { armSide = 0 } = {}) {
  const upperAxis = lower.position.clone().normalize(), lowerAxis = end.position.clone().normalize();
  const a = lower.position.length() * scale, b = end.position.length() * scale;
  const origin = new T.Vector3(), axis = new T.Vector3(), bend = new T.Vector3();
  const elbow = new T.Vector3(), direction = new T.Vector3(), inverseParent = new T.Quaternion();
  const modelBend = new T.Vector3(), fallbackBend = new T.Vector3();
  const dirUpper = new T.Vector3(), dirLower = new T.Vector3();
  const bendNormal = new T.Vector3(), bendCross = new T.Vector3(), handAxisW = new T.Vector3();
  const qParent = new T.Quaternion(), qUpperWorld = new T.Quaternion(), qBend = new T.Quaternion();
  const qLowerZero = new T.Quaternion(), qLowerMatch = new T.Quaternion(), qLowerWorld = new T.Quaternion();
  const qTwistDelta = new T.Quaternion(), qRoll = new T.Quaternion();
  const qAxisOffset = new T.Quaternion().setFromUnitVectors(lowerAxis, upperAxis);
  const prevDirUpper = new T.Vector3(), prevDirLower = new T.Vector3();
  let prevTwist = null;
  function aim(bone, localAxis, worldAxis) {
    bone.parent.getWorldQuaternion(inverseParent).invert();
    bone.quaternion.setFromUnitVectors(localAxis, worldAxis.applyQuaternion(inverseParent).normalize());
  }
  return (target, orientation, swivel = 0, modelWeight = 0, elbowPole = pole) => {
    upper.getWorldPosition(origin);
    axis.subVectors(target, origin);
    const distance = T.MathUtils.clamp(axis.length(), Math.abs(a - b) + .00001, a + b - .00001);
    axis.normalize();
    const along = (a*a - b*b + distance*distance) / (2*distance);
    bend.copy(elbowPole).addScaledVector(axis, -elbowPole.dot(axis));
    const poleLen = bend.length();
    if (armSide && poleLen < .14) {
      // Only intervene near true pole collinearity so legitimately high elbows (e.g. dosing cup tip) stay untouched.
      const k = 1 - T.MathUtils.smoothstep(poleLen, .02, .14);
      fallbackBend.set(armSide * .85, -.35, -.35);
      fallbackBend.addScaledVector(axis, -fallbackBend.dot(axis));
      if (fallbackBend.lengthSq() > 1e-6) {
        fallbackBend.normalize();
        if (poleLen > 1e-6) bend.divideScalar(poleLen).lerp(fallbackBend, k);
        else bend.copy(fallbackBend);
      }
    }
    bend.normalize();
    if (modelWeight > 0) {
      // Express the human elbow's swivel in the bear's shoulder–wrist plane.
      modelBend.set(0, -1, 0).addScaledVector(axis, axis.y).normalize().applyAxisAngle(axis, swivel);
      bend.lerp(modelBend, modelWeight).normalize();
    }
    elbow.copy(origin).addScaledVector(axis, along).addScaledVector(bend, Math.sqrt(Math.max(0, a*a - along*along)));
    if (!armSide) {
      aim(upper, upperAxis, direction.subVectors(elbow, origin));
      aim(lower, lowerAxis, direction.copy(origin).addScaledVector(axis, distance).sub(elbow));
      end.parent.getWorldQuaternion(inverseParent).invert();
      end.quaternion.copy(inverseParent).multiply(orientation);
      return distance;
    }

    dirUpper.subVectors(elbow, origin).normalize();
    dirLower.copy(origin).addScaledVector(axis, distance).sub(elbow).normalize();

    // 1) Aim upper arm cleanly (shoulder swing stays well away from 180°).
    upper.parent.getWorldQuaternion(qParent);
    inverseParent.copy(qParent).invert();
    upper.quaternion.setFromUnitVectors(upperAxis, direction.copy(dirUpper).applyQuaternion(inverseParent).normalize());
    qUpperWorld.copy(qParent).multiply(upper.quaternion);

    // 2) Pure hinge-bend lower arm around bendNormal = normalize(axis × bend) —
    // unit length at all bend angles, eliminating the 180° setFromUnitVectors flip.
    bendNormal.crossVectors(axis, bend).normalize();
    bendCross.crossVectors(dirUpper, dirLower);
    const bendAngle = Math.atan2(bendCross.dot(bendNormal), T.MathUtils.clamp(dirUpper.dot(dirLower), -1, 1));
    qBend.setFromAxisAngle(bendNormal, bendAngle);
    qLowerZero.copy(qBend).multiply(qUpperWorld).multiply(qAxisOffset);

    // 3) Match hand roll along dirLower and share axial twist evenly across
    // shoulder (36%), elbow (36%), and wrist (28%) so no LBS seam pinches.
    // Unwrapping across ±π eliminates branch-cut whips while resetting on seeks.
    handAxisW.copy(lowerAxis).applyQuaternion(orientation);
    qLowerMatch.setFromUnitVectors(handAxisW, dirLower).multiply(orientation);
    qTwistDelta.copy(qLowerZero).invert().multiply(qLowerMatch);
    let twDot = qTwistDelta.x * lowerAxis.x + qTwistDelta.y * lowerAxis.y + qTwistDelta.z * lowerAxis.z;
    let twW = qTwistDelta.w;
    if (twW < 0) { twDot = -twDot; twW = -twW; }
    const rawTwist = 2 * Math.atan2(twDot, twW);
    let totalTwist = rawTwist;
    if (prevTwist !== null && dirUpper.dot(prevDirUpper) > .65 && dirLower.dot(prevDirLower) > .65) {
      let delta = rawTwist - prevTwist;
      delta -= 2 * Math.PI * Math.round(delta / (2 * Math.PI));
      const candidate = prevTwist + delta;
      if (Math.abs(candidate) <= 5.05) totalTwist = candidate;
    }
    prevTwist = totalTwist;
    prevDirUpper.copy(dirUpper);
    prevDirLower.copy(dirLower);

    const upperRoll = .36 * totalTwist;
    const elbowRoll = .36 * totalTwist;

    qRoll.setFromAxisAngle(upperAxis, upperRoll);
    upper.quaternion.multiply(qRoll);
    qUpperWorld.copy(qParent).multiply(upper.quaternion);

    qRoll.setFromAxisAngle(lowerAxis, upperRoll + elbowRoll);
    qLowerWorld.copy(qLowerZero).multiply(qRoll);
    lower.quaternion.copy(qUpperWorld).invert().multiply(qLowerWorld);
    end.quaternion.copy(qLowerWorld).invert().multiply(orientation);
    return distance;
  };
}

export function arm(model, bones, side, pole) {
  const left = side === 'left';
  const upper = bones[side+'UpperArm'], lower = bones[side+'LowerArm'], hand = bones[side+'Hand'];
  const solve = twoBoneIK(upper, lower, hand, model.scale.x, pole, { armSide: left ? 1 : -1 });
  const a = lower.position.length()*model.scale.x, b = hand.position.length()*model.scale.x;
  const thumb = bones[side+'ThumbMetacarpal'], fingers = bones[side+'MiddleProximal'];
  const shape = left ? 'elbowBendLeft' : 'elbowBendRight';
  const correctives = [];
  model.traverse(mesh => {
    const index = mesh.morphTargetDictionary?.[shape];
    if (index !== undefined) correctives.push([mesh, index]);
  });
  const limit = 110 * Math.PI / 180, normalizer = 1 / Math.cos(limit/2) - 1;
  return (wrist, orientation, curl, swivel = 0, modelWeight = 0, elbowPole) => {
    const distance = solve(wrist, orientation, swivel, modelWeight,elbowPole);
    const flex = Math.acos(T.MathUtils.clamp((distance*distance - a*a - b*b) / (2*a*b), -1, 1));
    const weight = (1 / Math.cos(Math.min(flex, limit)/2) - 1) / normalizer;
    for (const [mesh, index] of correctives) mesh.morphTargetInfluences[index] = weight;
    fingers.rotation.z = left ? -curl : curl;
    thumb.rotation.x = .85 * curl;
  };
}

export function createFirstPourPose(model, bones, pivot, rightGrip, handle, clip, firstElbow, laterElbows = {}, leftGrip) {
  const rightPole = vec(-.90,-.65,-.60);
  const right = arm(model, bones, 'right', rightPole);
  const leftPole = vec(.80,-.15,-.67);
  const left = arm(model, bones, 'left', leftPole);
  const shoulderRest = bones.rightShoulder.quaternion.clone();
  const leftShoulderRest = bones.leftShoulder.quaternion.clone();
  const hipsRest = bones.hips.position.clone();
  const feet = ['left', 'right'].map(side => {
    const foot = bones[side+'Foot'];
    return {
      solve: twoBoneIK(bones[side+'UpperLeg'], bones[side+'LowerLeg'], foot, model.scale.x, vec(0,0,1)),
      position: foot.getWorldPosition(new T.Vector3()),
      orientation: foot.getWorldQuaternion(new T.Quaternion()),
    };
  });
  const bodyTracks = clip.joints.map(name => bones[name]);
  const nextRotation = new T.Quaternion(), otherRotation = new T.Quaternion();
  function bodyRotation(out, frame, j) {
    const i = Math.floor(frame), next = Math.min(clip.frames.length - 1, i + 1);
    return out.fromArray(clip.frames[i][j]).slerp(nextRotation.fromArray(clip.frames[next][j]), frame - i);
  }
  // The mitten wraps around the wooden shaft from the bear's side. These
  // axes clear the spun steel shell with the fingers fully curled.
  const handOnHandle = palmFrame(vec(-.3285,.8734,.3596), vec(.7872,.0428,.6153));
  const fingerAxis = bones.rightMiddleProximal.position.clone().normalize();
  const rightRest = palmFrame(vec(-.04,.76,-.65), vec(-.92,.28,.26));
  const leftRest = palmFrame(vec(-.04,-.76,.65), vec(.92,.28,.26));
  const besideBrewer = palmFrame(vec(-.44,-.40,.80), vec(.82,-.53,.18));
  const freePalm = leftRest.clone();
  const gearCircle = createGearCircle(bones, model.scale.x, left, leftPole);
  const palm = new T.Quaternion(), wrist = new T.Vector3(), gripWrist = new T.Vector3(), offset = new T.Vector3();
  const armSpan = (bones.rightLowerArm.position.length()+bones.rightHand.position.length())*model.scale.x;
  const chest = new T.Vector3(), chestToWrist = new T.Vector3(), shoulder = new T.Vector3(), tangent = new T.Vector3();
  const lean = new T.Quaternion(), chestRotation = new T.Quaternion(), chestParent = new T.Quaternion();
  const freeLeft = leftGrip && createFreePaw(model,bones,'left',leftGrip,freePalm,left,leftPole,.13);
  const freeShoulder = createHandlingMotion(bones);
  const gaze = new T.Vector3();

  return function pose({t, round = 1, bodyTime = t, loopPoseSamples, motionBreathTime = t, flow, contact, stance, bedX, bedZ, wristRecovery, withdraw, paperRinse, guidanceFrame, guidanceWeight = 0, gearReturnTime}, {nod, wave, listen}) {
    const frame = Math.min(clip.frames.length - 1, bodyTime * clip.fps);
    for (let j = 0; j < bodyTracks.length; j++) {
      const rotation = bodyTracks[j].quaternion;
      if (!loopPoseSamples) { bodyRotation(rotation, frame, j); continue; }
      let total = 0;
      for (const sample of loopPoseSamples) {
        const key = Math.min(clip.frames.length - 1, sample.bodyTime * clip.fps);
        bodyRotation(otherRotation, key, j);
        total += sample.weight;
        if (total === sample.weight) rotation.copy(otherRotation);
        else rotation.slerp(otherRotation, sample.weight / total);
      }
    }
    bones.hips.position.copy(hipsRest);
    bones.hips.position.x -= .16 * stance / model.scale.x;
    bones.hips.position.y -= .28 * stance / model.scale.y;
    // Let the torso reach over the worktop while the pelvis stays behind its back edge.
    const reach = 1 - (1 - contact) * (1 - stance);
    // Rise from the low handle as the kettle lifts. The shoulder takes the
    // reach while the muzzle stays above and behind the swept steel spout.
    const carrying = T.MathUtils.smoothstep(bodyTime,1.38,2.48)
      * (1-T.MathUtils.smoothstep(bodyTime,9.55,10.82));
    bones.hips.position.z += .05 * stance / model.scale.z;
    bones.spine.rotateX(.045 * stance + .23 * reach - .19 * carrying);
    bones.spine.rotateY(.12 * reach);
    bones.spine.rotateZ(.04 * (stance - reach));
    const breath = Math.sin(2 * Math.PI * motionBreathTime / 5.5);
    bones.chest.rotateX(.03 * stance + .004 * breath + .08 * reach - .07 * carrying);
    bones.chest.rotateZ(.025 * stance);
    // A stopped rinse can hold the upright spout against the far paper wall.
    const rinsePause = paperRinse ? guidanceWeight : 0;
    bones.neck.rotateX(-(.14 + .12 * rinsePause) * carrying);
    bones.neck.rotateZ(-.15 * carrying);
    bones.head.rotateX(-.10 * reach + .03 * carrying + .075 * nod - .065 * listen * (1-flow));
    // The bear watches the landing point. Its shoulder carries the outward
    // arc; the wrist rolls the pot upright before the elbow comes back in.
    const overBed = T.MathUtils.smoothstep(bodyTime, 2.05, 3.45) * (1 - withdraw);
    const rolling = wristRecovery - withdraw;
    bones.head.rotateX(overBed * (.060 - .035 * bedZ));
    bones.head.rotateY(overBed * .085 * bedX);
    bones.rightShoulder.quaternion.copy(shoulderRest);
    bones.leftShoulder.quaternion.copy(leftShoulderRest);
    bones.rightShoulder.rotateY(overBed * (.075 + .16 * bedZ) - .35 * carrying);
    bones.rightShoulder.rotateZ(-.035 * overBed - .055 * rolling);
    rightPole.set(-.90 - .14 * overBed,
      -.65 + .20 * overBed + .19 * rolling, -.60 + .16 * bedZ * overBed);
    for (const foot of feet) foot.solve(foot.position, foot.orientation);
    // Match both the grip marker and the orientation of the palm to the rigid
    // handle. Keep the pot on the counter during approach and finger release.
    pivot.getWorldQuaternion(palm).multiply(handOnHandle);
    gripWrist.copy(handle).applyMatrix4(pivot.matrixWorld)
      .sub(offset.copy(rightGrip.position).multiplyScalar(model.scale.x).applyQuaternion(palm));
    bones.rightUpperArm.getWorldPosition(wrist);
    if ((paperRinse || carrying>0) && contact===1 && wrist.distanceTo(gripWrist)>armSpan-.0001) {
      // Rotate the chest just enough to put the shoulder within arm's reach
      // of the handle at the far side. Both legs keep their original stance.
      bones.chest.getWorldPosition(chest);
      chestToWrist.subVectors(gripWrist,chest);
      shoulder.subVectors(wrist,chest);
      const distance = chestToWrist.length(), radius = shoulder.length();
      chestToWrist.divideScalar(distance); shoulder.divideScalar(radius);
      tangent.copy(shoulder).addScaledVector(chestToWrist,-shoulder.dot(chestToWrist)).normalize();
      const span = armSpan-.0001;
      const cosine = T.MathUtils.clamp((distance*distance+radius*radius-span*span)/(2*distance*radius),-1,1);
      const newShoulder = tangent.multiplyScalar(Math.sqrt(1-cosine*cosine)).addScaledVector(chestToWrist,cosine);
      lean.setFromUnitVectors(shoulder,newShoulder);
      bones.chest.getWorldQuaternion(chestRotation).premultiply(lean);
      bones.chest.parent.getWorldQuaternion(chestParent).invert();
      bones.chest.quaternion.copy(chestParent).multiply(chestRotation);
      bones.rightUpperArm.getWorldPosition(wrist);
    }
    if (guidanceFrame?.look && guidanceWeight>0) {
      bones.head.worldToLocal(gaze.copy(guidanceFrame.look));
      const yaw = T.MathUtils.clamp(Math.atan2(gaze.x,gaze.z),-.56,.56);
      const pitch = T.MathUtils.clamp(Math.atan2(-gaze.y,Math.hypot(gaze.x,gaze.z)),-.29,.12);
      bones.head.rotateY(yaw * guidanceWeight);
      bones.head.rotateX(pitch * guidanceWeight);
    }
    if (guidanceWeight>0) {
      applyGuidanceHead(bones,guidanceFrame?.posture);
      prepareFreeShoulder(bones,'left',guidanceFrame?.posture);
      const cue = guidanceFrame?.left;
      freeShoulder.sample(cue?.motionGesture,cue?.gestureTime,guidanceWeight*.65);
      freeShoulder.rotateBody(bones.leftShoulder);
    }
    wrist.add(offset.set(-.47, -1.11, .40)).lerp(gripWrist, contact);
    // Approach the exposed side of the handle before moving toward the pot.
    wrist.addScaledVector(offset.set(0, .12, -.45), Math.sin(Math.PI * contact));
    palm.slerp(rightRest, 1 - contact);
    // The mitt has a fixed grip on the shaft. Rotate the elbow plane around the
    // shoulder–wrist axis so the forearm approaches the back of the palm.
    // The curled fingers then follow the weight without folding the wrist sideways.
    rightPole.addScaledVector(offset.copy(fingerAxis).applyQuaternion(palm), -2 * contact);
    let swivel = 0, modelWeight = 0;
    const elbowClip = round === 1 ? firstElbow : laterElbows[round];
    if (elbowClip) {
      const {start, fps, swivelRadians} = elbowClip;
      const last = swivelRadians.length - 1;
      for (const sample of loopPoseSamples ?? [{t, weight: 1}]) {
        const frame = T.MathUtils.clamp((sample.t - start) * fps, 0, last), i = Math.floor(frame);
        const angle = T.MathUtils.lerp(swivelRadians[i], swivelRadians[Math.min(i + 1, last)], frame - i);
        const weight = .24 * sample.weight * T.MathUtils.smoothstep(frame, 0, .35 * fps)
          * T.MathUtils.smoothstep(last - frame, 0, .40 * fps);
        modelWeight += weight;
        swivel += angle * weight;
      }
      if (modelWeight > 0) swivel /= modelWeight;
    }
    right(wrist, palm, .09 + .55 * T.MathUtils.smoothstep(contact, .68, 1), swivel, modelWeight);

    // In the frontal reference the free hand settles beside the brewer after
    // pickup; in the side view it withdraws ahead of the kettle's set-down.
    // The bear's thick mitt clears the glass while following those two beats.
    bones.leftUpperArm.getWorldPosition(wrist);
    wrist.add(offset.set(.47 + wave*.35, -1.11 + wave*1.3, .40 - .31*reach + wave*.26));
    const support = T.MathUtils.smootherstep(bodyTime,1.04,2.70)
      * (1 - T.MathUtils.smootherstep(bodyTime,9.32,10.42)) * (1 - wave);
    wrist.add(offset.set(-.02 * support, .39 * support, .43 * support));
    freePalm.slerpQuaternions(leftRest,besideBrewer,support);
    const indication = guidanceFrame?.left;
    if (gearReturnTime > 0 && gearReturnTime < GEAR_CIRCLE_SECONDS) {
      gearCircle(gearReturnTime, wrist, freePalm);
    } else if (freeLeft && indication?.free && indication.weight>0 && guidanceWeight>0) {
      // The lesson cue already eases the paw's own weight on entry and exit.
      freeLeft(indication,wrist);
    } else left(wrist, freePalm, .13);
  };
}
