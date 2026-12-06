import { Quaternion, Vector3 } from 'three/webgpu';
import take from '../assets/dripper-take.json' with {type:'json'};
import { BREWER_SCALE } from './brew-layout.js';

// The pads meet opposite faces of the wood at this fitted wrist orientation.
// Grip.R is inside the mitten, so its marker is outside the wood itself.
const collarMarker = new Vector3(...take.reference.gripMarker).divideScalar(BREWER_SCALE);
const collarWrist = new Quaternion(...take.reference.gripRotation).normalize();
const upAxis = new Vector3(0, 1, 0), yawQuat = new Quaternion(), yawMarker = new Vector3();
export function graspDripper(dripper, weight, yawOffset = 0) {
  const marker = yawOffset
    ? yawMarker.copy(collarMarker).applyAxisAngle(upAxis, yawOffset)
    : collarMarker;
  const orientation = yawOffset
    ? dripper.quaternion.clone().multiply(yawQuat.setFromAxisAngle(upAxis, yawOffset)).multiply(collarWrist)
    : dripper.quaternion.clone().multiply(collarWrist);
  return {
    point: dripper.localToWorld(marker.clone()),
    orientation,
    mode: 'carry', weight, thumbFlex: 1.25,
    clearance: new Vector3(-.12,.08,-.08),
  };
}

// Reference-guided takes store the corresponding lesson time for each model frame.
function frameAtLessonTime(times, seconds) {
  let low = 0, high = times.length-1;
  while (high-low>1) {
    const mid = Math.floor((low+high)/2);
    if (times[mid] <= seconds) low = mid;
    else high = mid;
  }
  return low+(seconds-times[low])/(times[high]-times[low]);
}

export function createDripperTake(take) {
  const body = take.joints.map(name => [name, new Quaternion()]);
  const wrist = {position: new Vector3(), orientation: new Quaternion(), pole: new Vector3()};
  const nextPoint = new Vector3(), nextRotation = new Quaternion();
  return (time, dripper, frame) => {
    const cursor = Math.max(0, Math.min(take.frames.length-1, take.lessonSeconds ? frameAtLessonTime(take.lessonSeconds,time) : time*take.fps));
    const index = Math.floor(cursor), mix = cursor-index;
    const a = take.frames[index], b = take.frames[Math.min(index+1,take.frames.length-1)];
    const vector = (out, offset) => out.fromArray(a,offset).lerp(nextPoint.fromArray(b,offset),mix);
    const rotation = (out, offset) => out.fromArray(a,offset).slerp(nextRotation.fromArray(b,offset),mix).normalize();
    vector(dripper.position,0);
    vector(wrist.position,3);
    rotation(wrist.orientation,6);
    vector(wrist.pole,10).normalize();
    body.forEach(([,q],i) => rotation(q,13+4*i));
    if (take.lessonSeconds) rotation(dripper.quaternion,13+4*body.length);
    frame.bodyRotations = body;
    frame.right.bakedWrist = wrist;
  };
}
