// First-pour footage BV1bL411c7Jt, 30–40s: the central cap forms after the
// initial dark spot, then spreads to the wall. Times follow the lesson clock.
const start = 3.05, spreadSeconds = 6.15, fullRadius = 1.16;
function smooth(a, b, t) {
  const u = Math.max(0, Math.min(1, (t - a) / (b - a)));
  return u * u * (3 - 2 * u);
}

// Apply the same slightly off-axis contour to the jet target, wet surface
// normals and the boundary at which discrete grounds become submerged.
function bloomRadius(x, z) {
  const contour = 1 + .037 * Math.sin(7*x + 2*z) + .023 * Math.sin(8*z - 3*x);
  return Math.hypot((x + .024) * 1.025, (z - .015) * .973) * contour;
}

export function bloomArrival(x, z) {
  const radius = Math.min(1, bloomRadius(x, z) / fullRadius);
  return start + spreadSeconds * (1 - (1 - radius) ** (1 / 1.42));
}

export function firstBloomProfile(t, bloom) {
  const u = Math.max(0, Math.min(1, (t - start) / spreadSeconds));
  const radius = fullRadius * (1 - (1 - u) ** 1.42);
  const height = (.027 + .046 * bloom) * smooth(start, 4.85, t) * (1 - smooth(10.8, 20, t));
  return [radius, height];
}

export function firstBloomLift(x, z, t, bloom) {
  const [extent, height] = firstBloomProfile(t, bloom);
  const q = bloomRadius(x, z) / Math.max(extent, .001);
  return height * Math.max(0, 1 - q*q) ** 1.35;
}

export const bloomLiftWGSL = `
fn firstBloomRadius(p:vec2f) -> f32 {
  let contour = 1.0 + .037*sin(7*p.x+2*p.y) + .023*sin(8*p.y-3*p.x);
  return length((p+vec2f(.024,-.015))*vec2f(1.025,.973))*contour;
}
fn firstBloomHeight(p:vec2f, cap:vec2f) -> f32 {
  let q = firstBloomRadius(p) / max(cap.x,.001);
  return cap.y * pow(max(0.0,1-q*q),1.35);
}`;
