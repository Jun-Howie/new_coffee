import {MathUtils, Quaternion, Vector3} from 'three/webgpu';
import takes from './lesson-takes.json' with {type:'json'};

// Small joint-local rotations are stored as rotation vectors. Swivel is about
// the actual shoulder-to-wrist axis, so it cannot pull a loaded paw off a prop.
export function createHandlingMotion(bones) {
  const joints = takes.joints.map(name => bones[name]);
  const tracks = takes.tracks, unit = 1/takes.units;
  const axis = new Vector3(), rotation = new Quaternion(), delta = new Vector3();
  let a, b, mix, weight, gripWeight, mirror;
  function read(i) { return (a[i] + (b[i]-a[i])*mix)*unit; }

  return {
    sample(name, time, amplitude=1, reflected=false, fittedAmplitude=amplitude) {
      const track = Object.hasOwn(tracks,name) ? tracks[name] : null;
      const active = track && Number.isFinite(time);
      weight = active ? MathUtils.clamp(amplitude,0,1) : 0;
      gripWeight = active ? MathUtils.clamp(fittedAmplitude,0,1) : 0;
      if (!weight && !gripWeight) return;
      const tick = MathUtils.clamp(time*takes.fps,0,track.frames.length-1);
      const i = Math.floor(tick);
      a = track.frames[i];
      b = track.frames[Math.min(i+1,track.frames.length-1)];
      mix = tick-i;
      mirror = reflected ? -1 : 1;
    },
    rotateBody(onlyShoulder, gazeMix=1) {
      if (!weight) return;
      for (let j=0;j<joints.length;j++) {
        const name = takes.joints[j];
        const bone = mirror===-1 && name.endsWith('Shoulder')
          ? bones[name.startsWith('left') ? 'rightShoulder' : 'leftShoulder'] : joints[j];
        if (onlyShoulder && bone!==onlyShoulder) continue;
        const i=3*j;
        axis.set(read(i),mirror*read(i+1),mirror*read(i+2));
        const angle = axis.length();
        const gaze = name==='head' || name==='neck' ? gazeMix : 1;
        if (angle>1e-6) bone.quaternion.multiply(rotation.setFromAxisAngle(axis.divideScalar(angle),weight*gaze*angle));
      }
    },
    swivel(side) {
      if (!weight) return 0;
      const left = mirror===1 ? side==='left' : side==='right';
      return weight*mirror*read(3*joints.length + (left ? 4 : 0));
    },
    adjustArm(side, elbowPole, shoulder, wrist, orientation, grip, contact, fixedRoll) {
      if (!weight && !gripWeight) return;
      const left = mirror===1 ? side==='left' : side==='right';
      const i = 3*joints.length + (left ? 4 : 0);
      // Match the in-between FK arc only while reaching/releasing. At full
      // contact the grip orientation and the actual vessel own the wrist.
      delta.set(mirror*read(i+1),read(i+2),read(i+3));
      wrist.addScaledVector(delta,weight*(1-contact));
      axis.subVectors(wrist,shoulder).normalize();
      const fit = 3*joints.length+8+(left ? 2 : 0);
      const fitted = gripWeight*MathUtils.smoothstep(contact,0,.12);
      elbowPole.applyAxisAngle(axis,mirror*(weight*read(i)+fitted*read(fit)));
      if (fixedRoll) return;
      axis.copy(grip).applyQuaternion(orientation).normalize();
      orientation.premultiply(rotation.setFromAxisAngle(axis,fitted*mirror*read(fit+1)));
    },
  };
}
