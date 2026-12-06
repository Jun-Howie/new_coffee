// Inner radii and heights of the glass carafe, in stage units.
export const profile = [
  [0,0.05032],[0.30192,0.05032],[0.32190,0.05106],[0.34410,0.05476],
  [0.36408,0.06512],[0.37740,0.07992],[0.3855,0.0999],
  [0.3927,0.1369],[0.3985,0.1887],[0.3990,0.2479],[0.3900,0.3182],[0.3727,0.3996],
  [0.3461,0.4884],[0.3185,0.5772],[0.2919,0.6660],[0.2796,0.7437],[0.2856,0.8103],
  [0.2975,0.8569],[0.3040,0.8750],[0.3078,0.8865]
];

export const volumePerMl = 7.4 ** 3 / 1e6;

// The first few drops spread across the floor before reaching the curved heel.
export function carafeFootprint(millilitres) {
  const fraction = Math.max(0, Math.min(1, millilitres / 3));
  return Math.sqrt(fraction * (2 - fraction));
}

export function carafeHeight(millilitres, footprint = 1) {
  if (millilitres <= 0 || footprint <= 0) return profile[0][1];
  let remaining = millilitres * volumePerMl / (footprint * footprint);
  for (let i = 2; i < profile.length; i++) {
    const [a, lower] = profile[i - 1], [b, upper] = profile[i];
    const height = upper - lower;
    const capacity = Math.PI * height * (a*a + a*b + b*b) / 3;
    if (remaining > capacity) {
      remaining -= capacity;
      continue;
    }
    // Invert the volume of a partial conical frustum. This form also
    // handles a vertical wall without dividing by the slope.
    const slope = (b - a) / height;
    const r = Math.cbrt(a*a*a + 3 * slope * remaining / Math.PI);
    return lower + 3 * remaining / (Math.PI * (a*a + a*r + r*r));
  }
  return profile.at(-1)[1];
}
