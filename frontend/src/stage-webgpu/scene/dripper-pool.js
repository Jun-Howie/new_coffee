import { BREWER_SCALE } from './brew-layout.js';
import { groundCoverTime, WET_BED_RISE } from './grounds-wetting.js';
import { linerContour } from './paper-surface.js';

const SECTORS = 128;
const LEVELS = 8;
const RINGS = [...Array.from({ length: 23 }, (_, i) => (i + 1) / 24), .975, .990, 1];

// Trace the connected wet patch outwards from the first impact. Cache when
// each patch of grounds rises through the particles along a radial section.
function wettingSection(angle) {
  const steps = 24;
  const times = new Float64Array(steps + 1);
  const dx = Math.cos(angle), dz = Math.sin(angle);
  times[0] = groundCoverTime(0, 0) + WET_BED_RISE;
  for (let i = 1; i <= steps; i++) {
    const r = i / steps;
    const wet = groundCoverTime(r * dx, r * dz) + WET_BED_RISE;
    // An isolated patch wetted by an outer turn still needs to connect to
    // the pool. Give the front finite travel time between neighbouring rings.
    times[i] = Math.max(wet, times[i - 1] + WET_BED_RISE / steps);
  }
  return times;
}

function wetRadiusFraction(times, time) {
  let lo = 0, hi = times.length - 1;
  if (time <= times[lo]) return 0;
  if (time >= times[hi]) return 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (time < times[mid]) hi = mid; else lo = mid;
  }
  return (lo + (time - times[lo]) / (times[hi] - times[lo])) / (times.length - 1);
}

// The cylinder of a level liquid would cut through a conical paper filter as
// it drains. Measure the fully wet liner at several elevations and interpolate
// its cross-section. No wall or particle queries are needed during playback.
export function createDripperPool(T, gear, bed, material) {
  const glass = gear.dripper.children.find(o => /spiral.cone/i.test(o.name));
  const rimY = new T.Box3().setFromObject(glass).max.y;
  const bedY = gear.doseCache.surfaceY;
  const drainedY = bedY - .005;
  const referenceY = rimY - .05 * BREWER_SCALE;
  // With the current dose the glass lip is only 30.7 mm above the grounds.
  // Use the reference headroom when possible, otherwise fill half the space
  // above the bed, leaving the paper wall visible on this shorter dripper.
  const peakY = referenceY >= bedY + .008 * BREWER_SCALE
    ? referenceY : (bedY + rimY) / 2;
  const heightAt = fill => T.MathUtils.lerp(drainedY, peakY, T.MathUtils.clamp(fill, 0, 1));
  const angles = Array.from({ length: SECTORS }, (_, i) => -Math.PI + i * 2 * Math.PI / SECTORS);
  const wetSections = angles.map(wettingSection);
  const firstWet = wetSections[0][0];
  const lastWet = Math.max(...wetSections.map(times => times.at(-1)));
  gear.setPaperWet(1);
  const sections = Array.from({ length: LEVELS + 1 }, (_, i) => {
    const radius = linerContour(T, gear, heightAt(i / LEVELS), SECTORS);
    return angles.map(angle => radius(angle));
  });
  gear.setPaperWet(0);

  const count = 1 + SECTORS * RINGS.length;
  const positions = new T.BufferAttribute(new Float32Array(count * 3), 3);
  positions.setUsage(T.DynamicDrawUsage);
  const normals = new Float32Array(count * 3);
  const radial = new Float32Array(count);
  normals[1] = 1;
  const indices = [];
  for (let ring = 0; ring < RINGS.length; ring++) {
    for (let i = 0; i < SECTORS; i++) {
      const current = 1 + ring * SECTORS + i;
      const next = 1 + ring * SECTORS + (i + 1) % SECTORS;
      normals[3 * current + 1] = 1;
      radial[current] = RINGS[ring];
      if (ring === 0) indices.push(0, next, current);
      else indices.push(current - SECTORS, next, current, current - SECTORS, next - SECTORS, next);
    }
  }
  const geometry = new T.BufferGeometry();
  geometry.setIndex(indices);
  geometry.setAttribute('position', positions);
  geometry.setAttribute('normal', new T.BufferAttribute(normals, 3));
  const radialAttribute = new T.BufferAttribute(radial, 1).setUsage(T.DynamicDrawUsage);
  geometry.setAttribute('poolRadius', radialAttribute);
  const mesh = new T.Mesh(geometry, material);
  mesh.name = 'Dripper coffee pool';
  mesh.receiveShadow = bed.receiveShadow;
  const origin = bed.worldToLocal(new T.Vector3(0, drainedY, 0));
  const scale = bed.getWorldScale(new T.Vector3());
  const dx = angles.map(angle => Math.cos(angle) / scale.x);
  const dz = angles.map(angle => Math.sin(angle) / scale.z);
  mesh.position.copy(origin);
  bed.add(mesh);
  let lastSection = -1, lastFront = -Infinity;
  function update(amount = 0, spread = 1, wettingTime = Infinity) {
    const fill = T.MathUtils.clamp(amount, 0, 1);
    const y = heightAt(fill);
    const front = Math.min(wettingTime, T.MathUtils.lerp(firstWet, lastWet, spread));
    mesh.position.y = origin.y + (y - drainedY) / scale.y;
    mesh.visible = fill > 0 && front > firstWet;
    if (!mesh.visible || (fill === lastSection && front === lastFront)) return y;
    const updateRadial = front < lastWet || lastFront < lastWet;
    lastFront = front;
    lastSection = fill;
    const level = fill * LEVELS;
    const index = Math.min(Math.floor(level), LEVELS - 1);
    const below = sections[index], above = sections[index + 1];
    for (let i = 0; i < SECTORS; i++) {
      // Add 0.05 mm to seal the gap between the two triangulated edges.
      const wall = T.MathUtils.lerp(below[i], above[i], level - index) + .0004;
      const wet = front >= lastWet ? 1 : wetRadiusFraction(wetSections[i], front);
      // Use the dry bed's footprint as the starting point. Only its outer
      // bank expands to the conical liner, as it does in createGroundWetting.
      const radius = wet * T.MathUtils.lerp(gear.doseCache.radius, wall, T.MathUtils.smoothstep(wet, .70, 1));
      const x = radius * dx[i], z = radius * dz[i];
      for (let ring = 0; ring < RINGS.length; ring++) {
        const id = 1 + ring * SECTORS + i;
        positions.setXYZ(id, RINGS[ring] * x, 0, RINGS[ring] * z);
        // Only contact with paper gets a raised meniscus.
        if (updateRadial) radial[id] = RINGS[ring] * radius / wall;
      }
    }
    positions.needsUpdate = true;
    if (updateRadial) radialAttribute.needsUpdate = true;
    return y;
  }
  // The peak bounds enclose every subsequent cross-section.
  update(1);
  geometry.computeBoundingSphere();
  update(0);
  return { mesh, rimY, drainedY, peakY, heightAt, update };
}
