// Stage coordinates use 7.4 units per metre of brewing equipment.
export const BREWER_SCALE = 7.40;
export const TABLE_Y = -.2923;
export const KETTLE_REST_X = -1.61, KETTLE_REST_Z = -.04;
export const MAT_THICKNESS = .005; // metres
export const MAT_TOP_Y = TABLE_Y + MAT_THICKNESS * BREWER_SCALE;
// The lowest vertex of the GLB glass foot sits 0.20 mm above its origin.
export const CARAFE_Y0 = MAT_TOP_Y - .00020 * BREWER_SCALE;
export const DRIPPER_Y0 = CARAFE_Y0 + .118 * BREWER_SCALE;
export const PAPER_Y0 = DRIPPER_Y0 - .0066 * BREWER_SCALE;

export const BEAR_X = -.19;
// The neutral VRM's eyes are at y=3.09 on stage and face +Z. Keep the lens on
// their centreline even when the bear looks down or leans over a utensil.
function frontFraming(targetY, targetZ, distance) {
  return {target: [BEAR_X, targetY, targetZ], offset: [0, 3.09 - targetY, distance]};
}

// Fit the outer table lanes, including the side tripod, on narrow canvases.
export const FACE_TO_FACE_VIEW = {...frontFraming(1.94, -.10, 10.55), fov: 29.5, minAspect: 1.55};
export const GUIDANCE_FRAMING = frontFraming(1.98, -.37, 9.15);
