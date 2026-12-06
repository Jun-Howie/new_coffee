import {createHandlingMotion} from './lesson-motion.js';
import {MathUtils, Matrix4, Quaternion, Vector3} from 'three/webgpu';

const {clamp, lerp, smoothstep} = MathUtils;

export function applyGuidanceHead(bones, posture) {
  if (!posture) return;
  // A loaded shoulder can bank the whole head. As the bear meets the
  // listener's eyes, ease that roll out around its own sight line.
  bones.head.updateWorldMatrix(true,false);
  const basis = bones.head.matrixWorld.elements;
  const roll = Math.atan2(basis[1],basis[5]);
  bones.head.rotateZ(-clamp(roll,-.40,.40)*.86*(posture.eyeContact ?? 0));
  const nod = clamp(posture.nod ?? 0,-.15,.18);
  const tilt = clamp(posture.tilt ?? 0,-.095,.095);
  bones.neck.rotateX(.38*nod);
  bones.neck.rotateZ(.45*tilt);
  bones.head.rotateX(.62*nod);
  bones.head.rotateZ(.55*tilt);
}

export function prepareFreeShoulder(bones, side, posture) {
  if (posture?.side !== side) return;
  const sweep = clamp(posture.shoulderSweep ?? 0,0,1);
  const sign = side === 'left' ? 1 : -1;
  const shoulder = bones[side+'Shoulder'];
  shoulder.rotateY(-sign*.14*sweep);
  shoulder.rotateZ(sign*.095*sweep);
}

/** Pose the free arm around its palm marker. Contact arms use their own prop IK. */
export function createFreePaw(model, bones, side, grip, restRotation, solve, restPole, restCurl) {
  const sign = side === 'left' ? 1 : -1;
  const upper = bones[side+'UpperArm'], lower = bones[side+'LowerArm'];
  const hand = bones[side+'Hand'], thumb = bones[side+'ThumbMetacarpal'];
  const gestureMotion = createHandlingMotion(bones);
  const span = model.scale.x*(lower.position.length()+hand.position.length());
  const gripOffset = grip.position.clone().multiplyScalar(model.scale.x);
  const normal = new Vector3(), fingers = new Vector3(), neutral = new Vector3();
  const x = new Vector3(), y = new Vector3(), z = new Vector3();
  const center = new Vector3(), offset = new Vector3(), wrist = new Vector3();
  const shoulder = new Vector3(), forearm = new Vector3(), elbow = new Vector3();
  const handAxis = new Vector3(), hinge = new Vector3();
  const elbowPole = new Vector3(), armAxis = new Vector3(), outward = new Vector3();
  const restingElbow = new Vector3(), hangingElbow = new Vector3();
  const matrix = new Matrix4(), pose = new Quaternion(), rotation = new Quaternion(), correction = new Quaternion();
  // From a hanging paw to a palm-up explanation, lead through this handshake
  // orientation. A direct shortest-arc slerp can switch sides of 180° when
  // the hand is only half raised during a held-kettle conversation.
  x.set(-sign*.43,-.20,.88).normalize().multiplyScalar(sign);
  y.set(sign*.50,-.84,-.15);
  z.crossVectors(x,y).normalize();
  y.crossVectors(z,x);
  const midway = new Quaternion().setFromRotationMatrix(matrix.makeBasis(x,y,z));
  const middleSign = midway.dot(restRotation)<0 ? -1 : 1;
  return function poseArm(target, restWrist, propReach = 0) {
    const w = clamp(target.weight ?? 1,0,1);
    const t = target.gestureTime ?? 0;
    // The upper arm leads the open palm. On the way back the palm finishes
    // turning after the elbow has already started dropping to the apron.
    const returnBeat = smoothstep(t,4.60,5.22);
    const inFlight = w*(1-w);
    const wristWeight = w+lerp(-.42,.32,returnBeat)*inFlight;
    const emphasis = smoothstep(t,1.75,2.65)*(1-smoothstep(t,3.10,3.75));
    const invitation = smoothstep(t,3.48,4.42)*(1-smoothstep(t,4.95,5.68));
    const curl = lerp(restCurl,target.curl ?? .14,w)
      + inFlight*(.30-.14*returnBeat) + w*(.055*emphasis-.045*invitation);
    // Fold the short pad toward the mitten on its original opposition axis.
    // It gathers during the indication and opens again as the paw turns up.
    const thumbFlex = lerp(.85*restCurl,target.thumbFlex ?? .90,w)
      + w*(.13*emphasis-.11*invitation) + .16*inFlight;
    const elbowWeight = (.78+.11*invitation-.07*emphasis)*(w+.46*inFlight);
    gestureMotion.sample(target.motionGesture,t,target.motionStrength ?? 0,side==='right');
    const swivel = sign*(.12+.16*emphasis-.14*invitation) + gestureMotion.swivel(side);

    // Local ±X follows the real mitten fingers. Its soft palm faces −Y.
    normal.set(0,.35,1);
    if (target.palmNormal?.lengthSq()>1e-8) normal.copy(target.palmNormal);
    normal.normalize();
    neutral.set(.42*sign,.91,.12);
    if (target.direction?.lengthSq()>1e-8) fingers.copy(target.direction);
    else if (target.approach?.lengthSq()>1e-8) fingers.copy(target.approach).normalize().negate();
    else fingers.copy(neutral);
    fingers.addScaledVector(normal,-fingers.dot(normal));
    if (fingers.lengthSq()<.03) {
      neutral.addScaledVector(normal,-neutral.dot(normal));
      if (neutral.lengthSq()<.04) neutral.set(sign,0,0).addScaledVector(normal,-sign*normal.x);
      fingers.addScaledVector(neutral,1-smoothstep(fingers.lengthSq(),0,.03));
    }
    x.copy(fingers).normalize().multiplyScalar(sign);
    y.copy(normal).negate();
    z.crossVectors(x,y).normalize();
    y.crossVectors(z,x);
    pose.setFromRotationMatrix(matrix.makeBasis(x,y,z));
    if (target.orientation) pose.copy(target.orientation);
    if (!Number.isFinite(target.gestureTime)) {
      // Recipe inspections keep their short, direct indication with the same
      // framed palm silhouette. Only conversational turns use the phrased arm.
      rotation.slerpQuaternions(restRotation,pose,w);
      wrist.copy(target.point).sub(offset.copy(gripOffset).applyQuaternion(pose)).lerp(restWrist,1-w);
      wrist.y += .07*Math.sin(Math.PI*w);
      solve(wrist,rotation,lerp(restCurl,target.curl ?? .14,w),0,.86*w);
      thumb.rotation.x = lerp(.85*restCurl,target.thumbFlex ?? .80,w);
      return;
    }
    const u = wristWeight, rest = (1-u)**2, middle = 2*u*(1-u)*middleSign;
    const end = u*u*(midway.dot(pose)<0 ? -middleSign : middleSign);
    rotation.set(rest*restRotation.x+middle*midway.x+end*pose.x,
      rest*restRotation.y+middle*midway.y+end*pose.y,
      rest*restRotation.z+middle*midway.z+end*pose.z,
      rest*restRotation.w+middle*midway.w+end*pose.w).normalize();

    center.copy(restWrist).add(offset.copy(gripOffset).applyQuaternion(restRotation)).lerp(target.point,w);
    center.x += sign*.16*inFlight;
    center.y += .32*inFlight;
    center.z -= .20*inFlight;
    upper.getWorldPosition(shoulder);
    // Solve on the actual forearm. A tall palm in front of a low object can
    // otherwise fold more than 120° back over the wrist. Turn about the palm
    // marker, retaining the indicated point and leaving a little bend at the elbow.
    for (let i=0; i<3; i++) {
      wrist.copy(center).sub(offset.copy(gripOffset).applyQuaternion(rotation));
      offset.subVectors(wrist,shoulder).clampLength(.47*span+.05*w,span-.042*w);
      wrist.copy(shoulder).add(offset);
      if (propReach>0) {
        // Reaching across a carried filter puts the free wrist under the
        // shoulder. Keep its elbow outside the body as gravity's projection
        // vanishes there, instead of flipping the forearm across the torso.
        armAxis.subVectors(wrist,shoulder).normalize();
        outward.set(sign,0,0).addScaledVector(armAxis,-sign*armAxis.x).normalize();
        restingElbow.copy(restPole).addScaledVector(armAxis,-restPole.dot(armAxis)).normalize();
        hangingElbow.set(0,-1,0).addScaledVector(armAxis,armAxis.y);
        const projection = hangingElbow.length();
        hangingElbow.applyAxisAngle(armAxis,swivel).divideScalar(Math.max(.35*propReach,projection,1e-5));
        elbowPole.lerpVectors(restingElbow,hangingElbow,elbowWeight);
        elbowPole.addScaledVector(outward,Math.max(0,.40*propReach-elbowPole.dot(outward))*w);
        solve(wrist,rotation,curl,0,0,elbowPole);
      } else {
        solve(wrist,rotation,curl,swivel,elbowWeight);
      }
      if (i===2 || target.orientation || !w) break;
      forearm.subVectors(wrist,lower.getWorldPosition(elbow)).normalize();
      handAxis.set(sign,0,0).applyQuaternion(rotation);
      const angle = handAxis.angleTo(forearm);
      const excess = angle - (target.mode === 'point' ? 1.50 : 1.24);
      if (excess<.008) break;
      hinge.crossVectors(handAxis,forearm);
      if (hinge.lengthSq()<1e-6) break;
      correction.setFromAxisAngle(hinge.normalize(),Math.min(.60,excess*.82)*smoothstep(w,0,.55));
      rotation.premultiply(correction);
    }
    thumb.rotation.x = thumbFlex;
  };
}
