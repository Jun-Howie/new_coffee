import { Euler, MathUtils, Quaternion, Vector3 } from 'three/webgpu';
import take from './gear-circle.json' with { type: 'json' };

// Repeat just the circular stroke. Skip its first sample at the join so the
// mitten keeps moving, then play the original wrist stop and lowering once.
const lap = take.frames.slice(take.loopStartFrame + 1, take.loopEndFrame + 1);
const frames = [...take.frames.slice(0, take.loopEndFrame + 1), ...lap, ...take.frames.slice(take.loopEndFrame + 1)];
const releaseFrame = take.releaseFrame + lap.length;
export const GEAR_CIRCLE_REPEAT_SECONDS = lap.length / take.fps;
export const GEAR_CIRCLE_LIFTOFF = (take.loopStartFrame + lap.length / 2) / take.fps;
export const GEAR_CIRCLE_RELEASE = releaseFrame / take.fps;
export const GEAR_CIRCLE_SECONDS = (frames.length - 1) / take.fps;

// Positions are relative to the performing shoulder, in units of the source arm span.
// The clip also carries the generated elbow direction and world-space wrist rotation.
export function createGearCircle(bones, scale, poseLeft, restPole) {
  const span = (bones.leftLowerArm.position.length() + bones.leftHand.position.length()) * scale;
  const point = new Vector3(), next = new Vector3(), origin = new Vector3(), pole = new Vector3();
  const orientation = new Quaternion(), nextOrientation = new Quaternion();
  // Pitch up first, then lean toward the bear's left (+X in the stage frame).
  const pawTilt = new Quaternion().setFromEuler(new Euler(MathUtils.degToRad(-55), 0, MathUtils.degToRad(-8), 'ZXY'));
  const tilt = new Quaternion();
  // Tuck the elbow under the raised wrist so the short forearm supports the mitten.
  const raisedElbowPole = new Vector3(-.35, -1, .12).normalize();
  return (seconds, wrist, restPalm) => {
    const frame = MathUtils.clamp(seconds * take.fps, 0, frames.length - 1);
    const i = Math.floor(frame), mix = frame - i;
    const a = frames[i], b = frames[Math.min(i + 1, frames.length - 1)];
    const weight = MathUtils.smootherstep(seconds, 0, .31)
      * MathUtils.smootherstep(GEAR_CIRCLE_SECONDS - seconds, 0, .32);
    bones.leftUpperArm.getWorldPosition(origin);
    point.fromArray(a).lerp(next.fromArray(b), mix).multiplyScalar(span).add(origin);
    wrist.lerp(point, weight);
    point.fromArray(a, 3).lerp(next.fromArray(b, 3), mix);
    pole.copy(restPole).lerp(point, weight);
    orientation.fromArray(a, 6).slerp(nextOrientation.fromArray(b, 6), mix);
    const lift = MathUtils.smootherstep(frame, 3, take.loopStartFrame)
      * (1 - MathUtils.smootherstep(frame, releaseFrame + 2, frames.length - 1));
    pole.lerp(raisedElbowPole, lift);
    orientation.premultiply(tilt.identity().slerp(pawTilt, lift));
    nextOrientation.copy(restPalm).slerp(orientation, weight);
    poseLeft(wrist, nextOrientation, .13 + .05 * weight, 0, 0, pole);
  };
}
