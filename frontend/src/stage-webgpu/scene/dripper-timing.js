import { CubicInterpolant } from 'three/webgpu';
export const DRIPPER_SOURCE_SECONDS = 6.8;

// Columns correspond to start, load, clear the kettle, approach the rim, seat, release.
// Sample the prop, both arms and gaze at the same source time to preserve their contacts.
const beatSeconds = [0, .55, 1.02, 1.75, 2.45, 3.20];
const sourceSeconds = [0, 1.15, 2.55, 3.85, 5.10, DRIPPER_SOURCE_SECONDS];
export const DRIPPER_TAKE_SECONDS = beatSeconds.at(-1);
const timing = new CubicInterpolant(beatSeconds, sourceSeconds, 1, new Float64Array(1));

export function dripperTakeProgress(seconds) {
  return timing.evaluate(seconds)[0] / DRIPPER_SOURCE_SECONDS;
}
