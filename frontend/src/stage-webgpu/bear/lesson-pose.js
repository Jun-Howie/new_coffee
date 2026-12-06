import * as T from 'three/webgpu';
import { createHandlingMotion } from './lesson-motion.js';
import { arm, palmFrame, twoBoneIK } from './first-pour-pose.js';
import { applyGuidanceHead, createFreePaw, prepareFreeShoulder } from './free-paw.js';

const clamp = T.MathUtils.clamp;
const v = (x = 0, y = 0, z = 0) => new T.Vector3(x,y,z);
const isFree = target => Boolean(target?.free || target?.mode === 'present');
const contactWeight = target => target?.point && !isFree(target) ? clamp(target.weight ?? 1, 0, 1) : 0;
const freeWeight = target => target?.point && isFree(target) ? clamp(target.weight ?? 1, 0, 1) : 0;

/** Match the two authored local grip markers to world-space points on lesson props. */
export function createLessonPose(model, bones, grips) {
  const hipsRest = bones.hips.position.clone();
  const torso = ['spine','chest','neck','head','rightShoulder','leftShoulder'];
  const rotations = torso.map(name => bones[name].quaternion.clone());
  const feet = ['right','left'].map(side => {
    const foot = bones[side+'Foot'];
    return { point: foot.getWorldPosition(v()), orientation: foot.getWorldQuaternion(new T.Quaternion()),
      solve: twoBoneIK(bones[side+'UpperLeg'],bones[side+'LowerLeg'],foot,model.scale.x,v(0,0,1)) };
  });
  const hands = ['right','left'].map(side => {
    const sign = side === 'left' ? 1 : -1;
    const shoulder = bones[side+'UpperArm'];
    const offset = grips[side].position.clone().multiplyScalar(model.scale.x);
    const rest = sign < 0 ? palmFrame(v(-.04,.76,-.65),v(-.92,.28,.26))
      : palmFrame(v(-.04,-.76,.65),v(.92,.28,.26));
    const pole = v(sign*.86,-.43,-.64);
    const upper = bones[side+'LowerArm'].position.length()*model.scale.x;
    const lower = bones[side+'Hand'].position.length()*model.scale.x;
    const solve = arm(model,bones,side,pole);
    return { side, sign, shoulder, origin:shoulder.getWorldPosition(v()), offset, pole, rest,
      wristBone:bones[side+'Hand'], fingerAxis:bones[side+'MiddleProximal'].position.clone().normalize(),
      freePaw: createFreePaw(model,bones,side,grips[side],rest,solve,pole,.11), thumb:bones[side+'ThumbMetacarpal'],
      minReach: Math.abs(upper-lower)+.018, maxReach:upper+lower-.018,
      localGrip: palmFrame(offset.clone(),v(0,0,1)).invert(), solve };
  });
  const toward = v(), secondary = v(), shoulder = v(), restingWrist = v(), wrist = v(), offset = v();
  const xAxis = v(), yAxis = v(), zAxis = v(), matrix = new T.Matrix4();
  const rotation = new T.Quaternion();
  const forward = v(0,0,1), defaultThumb = v(), transport = new T.Quaternion();
  const adjust = new T.Quaternion(), toShoulder = v(), tangent = v(), corrected = v();
  const look = v(), elbowPole = v();
  const handling = createHandlingMotion(bones), gesture = createHandlingMotion(bones);

  return function pose(frame, {wave = 0, nod = 0, listen = 0, sampleMotion = true} = {}) {
    const leftContact = contactWeight(frame.left), rightContact = contactWeight(frame.right);
    const activity = Math.max(leftContact, rightContact);
    const upright = clamp(frame.upright ?? 0,0,1);
    const weight = clamp(activity,0,1);
    let sideways = 0, depth = 0, low = 0, total = 0;
    for (const hand of hands) {
      const target = frame[hand.side];
      const w = contactWeight(target);
      if (!w) continue;
      sideways += (target.point.x-hand.origin.x)*w;
      depth += (target.point.z-hand.origin.z)*w;
      low += Math.max(0,1.25-target.point.y)*w;
      total += w;
    }
    const denom = Math.max(.0001,total);
    sideways = clamp(sideways/denom,-1,1);
    depth = clamp(depth/denom,0,2.25);
    low = clamp(low/denom,0,1.45);
    for (let i=0;i<torso.length;i++) bones[torso[i]].quaternion.copy(rotations[i]);
    bones.hips.position.copy(hipsRest);
    bones.hips.position.x += .20*weight*sideways/model.scale.x;
    bones.hips.position.y -= (.085+.22*low)*weight/model.scale.y;
    bones.hips.position.z += .032*weight/model.scale.z;
    const bend = weight*((.115+.13*depth+.09*low)*(1-.68*upright)-clamp(frame.leanBack ?? 0,0,.17));
    bones.spine.rotateX(bend);
    bones.spine.rotateZ(-.12*weight*sideways);
    const farHand = leftContact - rightContact;
    bones.chest.rotateY(-.10*farHand);
    const openTurn = freeWeight(frame.left) - freeWeight(frame.right);
    bones.chest.rotateY(-.05*openTurn*(1-activity));
    const posture = frame.posture;
    if (posture && activity===0) {
      bones.chest.rotateY(clamp(posture.torsoTurn ?? 0,-.11,.11));
      bones.chest.rotateX(clamp(posture.breath ?? 0,-.035,.035));
    }
    const breath = .005*Math.sin(2*Math.PI*(frame.t ?? 0)/5.5)*(1-weight);
    bones.chest.rotateX(.27*bend + breath);
    for (const hand of hands) {
      const grip = frame[hand.side];
      const reach = .47*upright + (grip?.shoulderReach ?? 0);
      bones[hand.side+'Shoulder'].rotateY(-hand.sign*reach*contactWeight(grip));
      if (!contactWeight(frame[hand.side])) prepareFreeShoulder(bones,hand.side,posture);
    }
    if (frame.look) {
      look.copy(frame.look);
      bones.head.parent.worldToLocal(look).sub(bones.head.position);
      const pitch = clamp(Math.atan2(-look.y,Math.hypot(look.x,look.z)), -.32,.55);
      const yaw = clamp(Math.atan2(look.x,look.z),-.65,.65);
      bones.neck.rotateY(.15*yaw);
      bones.head.rotateY(.55*yaw);
      bones.head.rotateX(.48*pitch*(1-.60*upright));
    }
    bones.head.rotateX((.07*nod-.045*listen));
    applyGuidanceHead(bones,posture);
    if (frame.bodyRotations) {
      for (const [name, orientation] of frame.bodyRotations) {
        const q = bones[name].quaternion;
        if ((name==='head' || name==='neck') && frame.guidanceWeight>0) {
          q.slerp(orientation,1-frame.guidanceWeight);
        } else q.copy(orientation);
      }
    }
    // Retain the gesture's gaze while a question interrupts a handling beat.
    const talking = frame.guidanceWeight ?? 0;
    let reachMargin = 1;
    for (const hand of hands) {
      const target = frame[hand.side];
      if (!contactWeight(target)) continue;
      const origin = hand.shoulder.getWorldPosition(shoulder);
      const remaining = target.orientation
        ? hand.maxReach-origin.distanceTo(wrist.copy(target.point).sub(offset.copy(hand.offset).applyQuaternion(target.orientation)))
        : hand.maxReach+hand.offset.length()-origin.distanceTo(target.point);
      reachMargin = Math.min(reachMargin,1-contactWeight(target)*(1-T.MathUtils.smoothstep(remaining,.08,.31)));
    }
    const motionWeight = sampleMotion ? 1-talking*(1-activity) : 0;
    const fitWeight = frame.motionTake==='place_paper' ? motionWeight*reachMargin : motionWeight;
    handling.sample(frame.motionTake,frame.motionSeconds,motionWeight*reachMargin,false,fitWeight);
    handling.rotateBody(null,1-talking);
    const gesturingSide = frame.left?.free ? 'left' : frame.right?.free ? 'right' : null;
    const gestureTime = frame[gesturingSide]?.gestureTime;
    const gestureTake = frame.interactionKind ?? frame.gestureTake;
    gesture.sample(gestureTake,gestureTime,sampleMotion && gesturingSide ? talking*.65 : 0,gesturingSide==='right');
    if (gesturingSide) gesture.rotateBody(activity>.01 || frame.bodyRotations ? bones[gesturingSide+'Shoulder'] : null);
    for (const foot of feet) foot.solve(foot.point,foot.orientation);

    for (const hand of hands) {
      const {sign,side} = hand, target = frame[side];
      const w = target?.point ? clamp(target.weight ?? 1,0,1) : 0;
      const carrying = target?.mode === 'carry';
      const withdrawing = target?.withdrawing === true;
      const inTransit = carrying ? 4*w*(1-w) : 0;
      hand.shoulder.getWorldPosition(shoulder);
      const freeWave = sign>0 ? wave*(1-w) : 0;
      const idleOnly = (1-weight)*(1-w);
      const idleT = frame.t ?? 0;
      const armBreath = idleOnly*Math.sin(idleT*1.45-.35);
      const armSway = idleOnly*Math.sin(idleT*.72);
      restingWrist.copy(shoulder).add(offset.set(
        sign*(.47+.012*armBreath+.28*freeWave),
        -1.11+.018*armBreath+.19*weight+1.25*freeWave,
        .40+.015*sign*armSway-.42*weight+.22*freeWave,
      ));
      if (isFree(target)) {
        hand.freePaw(target,restingWrist,activity);
        continue;
      }
      rotation.copy(hand.rest);
      wrist.copy(restingWrist);
      if (w > 0) {
        if (target.orientation) {
          rotation.copy(target.orientation);
        } else {
          // The grip marker sits between the thumb and fingers. Aim it into
          // the object from its exposed side and keep the thumb mostly up.
          if (target.approach) toward.copy(target.approach);
          else toward.copy(shoulder).sub(target.point);
          // Turn the palm over low handles to keep the fingers above the deck.
          const nearDeck = 1-T.MathUtils.smoothstep(target.point.y,.20,.90);
          toward.y += .52*nearDeck;
          if (toward.lengthSq()<.00001) toward.set(sign,.25,-1);
          xAxis.copy(toward).normalize().negate();
          if (target.up) secondary.copy(target.up).normalize();
          else secondary.set(.04*sign,.94,.35-1.35*nearDeck).normalize();
          // Keep thumb roll continuous when a handle turns the palm past vertical.
          defaultThumb.set(0,1,0).applyQuaternion(transport.setFromUnitVectors(forward,xAxis));
          secondary.addScaledVector(defaultThumb,.55);
          zAxis.crossVectors(xAxis,secondary);
          if (zAxis.lengthSq()<1e-8) zAxis.crossVectors(xAxis,defaultThumb);
          zAxis.normalize();
          yAxis.crossVectors(zAxis,xAxis);
          rotation.setFromRotationMatrix(matrix.makeBasis(xAxis,yAxis,zAxis)).multiply(hand.localGrip);
        }
        wrist.copy(target.point).sub(offset.copy(hand.offset).applyQuaternion(rotation));
        // Very close targets can fold the forearm past its length limit.
        // Roll the palm about its contact marker, preserving a fixed prop grip.
        if (!target.orientation) {
          const distance = wrist.distanceTo(shoulder);
          const permitted = clamp(distance,hand.minReach,hand.maxReach);
          if (Math.abs(distance-permitted)>.0001) {
            toShoulder.subVectors(shoulder,target.point);
            const span = toShoulder.length(), radius = hand.offset.length();
            if (span>.001) {
              toShoulder.divideScalar(span);
              toward.subVectors(wrist,target.point).normalize();
              const cosine = clamp((span*span+radius*radius-permitted*permitted)/(2*span*radius),-1,1);
              tangent.copy(toward).addScaledVector(toShoulder,-toward.dot(toShoulder));
              if (distance < hand.minReach && span < hand.minReach + .10) {
                // When the prop grip itself crowds inside the shoulder's dead-zone,
                // keep the rolling wrist arcing outboard/above instead of through the chest.
                const crowd = T.MathUtils.smoothstep(hand.minReach + .10 - span, 0, .18);
                tangent.x += hand.sign * .90 * crowd;
                tangent.y += .55 * crowd;
                tangent.addScaledVector(toShoulder, -tangent.dot(toShoulder));
              }
              if (tangent.lengthSq()<.0001) {
                tangent.set(hand.sign,.32,.08);
                tangent.addScaledVector(toShoulder,-tangent.dot(toShoulder));
              }
              corrected.copy(toShoulder).multiplyScalar(cosine)
                .addScaledVector(tangent.normalize(),Math.sqrt(Math.max(0,1-cosine*cosine)));
              rotation.premultiply(adjust.setFromUnitVectors(toward,corrected));
              wrist.copy(target.point).addScaledVector(corrected,radius);
            }
          }
        }
        wrist.lerpVectors(restingWrist,wrist,w);
        // Approach from above and from the bear's side of the counter.
        const lift = Math.sin(Math.PI*w);
        wrist.y += .16*lift;
        wrist.z -= .18*lift;
        if (target.clearance) wrist.addScaledVector(target.clearance,lift);
        if (carrying) {
          // First clear the side of the vessel. After unloading, draw the
          // elbow home and let the open paw clear the handle on a lower arc.
          wrist.x += sign*(withdrawing ? .13 : .065)*inTransit;
          wrist.y += (withdrawing ? -.035 : .085)*inTransit;
          wrist.z -= (withdrawing ? .085 : .018)*inTransit;
        }
        const turn=w+inTransit*(withdrawing ? .075 : .10);
        rotation.slerp(hand.rest,1-turn);
      }
      const curl = target?.mode==='point' || target?.mode==='press' ? .10
        : (target?.mode==='pinch' ? .39 : .53);
      const closing = clamp(target?.close ?? w,0,1);
      const idleCurl = .14+.022*Math.sin(idleT*1.45-.65)*idleOnly;
      const gripCurl=T.MathUtils.lerp(.11,idleCurl,idleOnly)+closing*((target?.curl ?? curl)-.11);
      // Spread the short padded thumb before closing the grip. Both this
      // opening and the outward elbow sweep disappear at full contact.
      elbowPole.copy(hand.pole);
      elbowPole.x += sign*.23*inTransit;
      elbowPole.y += (withdrawing ? -.09 : .065)*inTransit;
      handling.adjustArm(side,elbowPole,shoulder,wrist,rotation,hand.offset,w,target?.orientation);
      // Keep reaching/withdrawing paws clear of the shoulder's |upper-lower| dead-zone
      // so the elbow never collapses to 180° during transit arcs (zero effect at w=0 or w=1).
      const useBaked = Boolean(target?.bakedWrist && !target.useProceduralTransit);
      const inFlight = 4 * w * (1 - w);
      if (inFlight > 0.001 && !useBaked) {
        offset.subVectors(wrist, shoulder);
        const dist = offset.length();
        const safeMin = hand.minReach + 0.145 * inFlight;
        if (dist < safeMin && dist > 1e-4) {
          wrist.copy(shoulder).addScaledVector(offset, safeMin / dist);
        }
      }
      if (useBaked) {
        // A rotating prop and a linearly interpolated wrist can separate
        // between bake samples. Lock the loaded pad to the live wood.
        const bakedWeight = target.orientation ? 1-T.MathUtils.smoothstep(w,.90,1) : 1;
        wrist.lerp(target.bakedWrist.position,bakedWeight);
        rotation.slerp(target.bakedWrist.orientation,bakedWeight);
        elbowPole.copy(target.bakedWrist.pole);
      } else if (target?.elbowPole) {
        elbowPole.lerp(target.elbowPole, T.MathUtils.smoothstep(w, 0, .35)).normalize();
      }
      hand.solve(wrist,rotation,gripCurl-.055*inTransit*(1-closing),0,0,elbowPole);
      // As a grip opens, the pad can turn with the withdrawing forearm. At
      // contact its orientation belongs entirely to the object's fitted grasp.
      const airborne = frame.motionTake && !(frame.motionTake==='place_paper' && frame.motionSeconds<2.65)
        && !target?.orientation && !target?.bakedWrist && sampleMotion
        ? T.MathUtils.smoothstep(w,.05,.40)*(1-T.MathUtils.smoothstep(w,.68,.99)) : 0;
      if (airborne>0) {
        const forearm = hand.wristBone.parent;
        toward.subVectors(hand.wristBone.getWorldPosition(wrist),forearm.getWorldPosition(offset)).normalize();
        secondary.copy(hand.fingerAxis).applyQuaternion(rotation);
        xAxis.crossVectors(secondary,toward);
        const excess = secondary.angleTo(toward)-1.15;
        const axisStrength = T.MathUtils.smoothstep(xAxis.lengthSq(),0,.040);
        if (excess>0 && axisStrength>0) {
          rotation.premultiply(adjust.setFromAxisAngle(xAxis.normalize(),Math.min(.72,excess)*airborne*axisStrength));
          hand.wristBone.quaternion.copy(forearm.getWorldQuaternion(adjust).invert()).multiply(rotation);
        }
      }
      // The rig has one padded finger block and one opposable thumb. A thin sheet
      // needs the thumb to meet the fingers; a round handle leaves a wider pocket.
      if (target?.thumbFlex !== undefined) {
        hand.thumb.rotation.x=T.MathUtils.lerp(.085,target.thumbFlex,closing);
      }
      if (carrying) hand.thumb.rotation.x -= .10*inTransit*(1-closing);
    }
  };
}
