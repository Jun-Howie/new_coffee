// Carry the final Blender bed into the first pour. All times are measured on
// the lesson clock, so pausing, seeking and entering a chapter directly agree.
import { attribute, mix, positionGeometry, positionLocal, smoothstep, uniform, vec3 } from 'three/tsl';
import { POUR_STREAM_BREAK, POUR_STREAM_ONSET, sampleFirstPour } from './first-pour.js';
import { DOSE_SECONDS } from './dose-motion.js';
import { bloomArrival } from './bloom-profile.js';
import { linerContour } from './paper-surface.js';

let firstContact = POUR_STREAM_ONSET;
for (let i = 0; i < 8; i++) firstContact = POUR_STREAM_ONSET + sampleFirstPour(firstContact).flight;
const hits = [];
for (let t = firstContact; t <= POUR_STREAM_BREAK; t += 1 / 30) {
  const {bedX, bedZ} = sampleFirstPour(t);
  hits.push({t, x: bedX, z: bedZ});
}

// x and z in bed radii. Earlier deposits continue to soak outwards while
// later turns of the jet can reach another patch directly.
export function groundsWetArrival(x, z) {
  let arrival = Infinity;
  for (const hit of hits) {
    if (hit.t >= arrival) break;
    const dx = x - hit.x, dz = z - hit.z;
    const distance = Math.sqrt(dx * dx + dz * dz);
    arrival = Math.min(arrival, hit.t + distance * (1.25 + 1.6 * distance));
  }
  return arrival;
}

// Seconds after local coverage begins for the wet bed to finish rising
// through the baked particles. Coordinates are in dry-bed radii.
export const WET_BED_RISE = .82;
export function groundCoverTime(x, z, arrival = groundsWetArrival(x, z)) {
  return Math.max(arrival + .42, bloomArrival(x, z));
}

export function createGroundWetting(T, dose, cache, bed, gear) {
  dose.sample(DOSE_SECONDS);
  const grains = dose.mesh, matrices = grains.instanceMatrix.array;
  const size = 65, edge = size - 1, {radius, surfaceY} = cache;
  const gridAt = p => T.MathUtils.clamp((p / radius + 1) * .5 * edge, 0, edge);
  const top = new Float32Array(size * size).fill(surfaceY - .12);
  const anchors = new Float32Array(grains.count * 4);
  const coveredAt = new Float32Array(grains.count);
  let complete = firstContact;
  for (let i = 0; i < grains.count; i++) {
    const k = i * 16, x = matrices[k + 12], y = matrices[k + 13], z = matrices[k + 14];
    const arrival = groundsWetArrival(x / radius, z / radius);
    anchors.set([x, y, z, arrival], i * 4);
    // Recessed fines disappear first; taller fragments remain above the
    // encroaching foam. Keep a damp granular band outside the swollen cap.
    const exposed = T.MathUtils.smoothstep(y, surfaceY - .065, surfaceY + .009);
    coveredAt[i] = groundCoverTime(x/radius, z/radius, arrival) + .12 + .52*exposed;
    complete = Math.max(complete, coveredAt[i]);
    // Rasterize the upper envelope of the chips, including their vertical extent.
    const height = y + Math.hypot(matrices[k + 1], matrices[k + 5], matrices[k + 9]);
    const ix = Math.floor(gridAt(x)), iz = Math.floor(gridAt(z));
    for (let j = iz; j <= Math.min(iz + 1, edge); j++) {
      for (let h = ix; h <= Math.min(ix + 1, edge); h++) {
        top[j * size + h] = Math.max(top[j * size + h], height);
      }
    }
  }
  const setGrainCount = installWetDrawRange(T, dose, anchors, coveredAt);
  dose.sample(0);
  const clock = uniform(0);
  const anchor = attribute('settledGrain', 'vec4');
  const age = clock.sub(anchor.w);
  const damp = smoothstep(0, .42, age);
  const submerged = smoothstep(-.40, 0, clock.sub(attribute('settledCoverTime', 'float')));
  grains.material.colorNode = mix(vec3(1), vec3(.39, .31, .26), damp);
  grains.material.roughnessNode = mix(.95, .62, damp);
  // Retire each chip in place only after its own patch has taken on water.
  grains.material.positionNode = mix(positionLocal, anchor.xyz, submerged);

  const pos = bed.geometry.attributes.position;
  gear.setPaperWet(1);
  const rim=linerContour(T,gear,surfaceY), upperRim=linerContour(T,gear,surfaceY+.04);
  gear.setPaperWet(0);
  const surfaceData = new Float32Array(pos.count * 4);
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i) * bed.scale.x, z = pos.getZ(i) * bed.scale.z;
    const gx = gridAt(x), gz = gridAt(z), ix = Math.floor(gx), iz = Math.floor(gz);
    const nextX = Math.min(ix + 1, edge), nextZ = Math.min(iz + 1, edge);
    const near = T.MathUtils.lerp(top[iz * size + ix], top[iz * size + nextX], gx - ix);
    const far = T.MathUtils.lerp(top[nextZ * size + ix], top[nextZ * size + nextX], gx - ix);
    const powderY = T.MathUtils.lerp(near, far, gz - iz);
    const capTime = groundCoverTime(x/radius,z/radius);
    complete = Math.max(complete, capTime + WET_BED_RISE);
    const angle=Math.atan2(z,x), wall=rim(angle);
    const edgeWeight=T.MathUtils.smoothstep(Math.hypot(x,z)/radius,.70,1);
    surfaceData[4 * i] = capTime;
    surfaceData[4 * i + 1] = (powderY - bed.position.y - .025) / bed.scale.y - pos.getY(i);
    surfaceData[4 * i + 2] = edgeWeight*((wall-.001)/radius-1);
    surfaceData[4 * i + 3] = edgeWeight*(upperRim(angle)-wall)/(.04*radius);
  }
  bed.geometry.setAttribute('powderSurface', new T.BufferAttribute(surfaceData, 4));
  const powder = attribute('powderSurface', 'vec4');
  const surfaceAge = clock.sub(powder.x);
  const rise = smoothstep(-.18, WET_BED_RISE, surfaceAge);
  bed.material.maskNode = surfaceAge.greaterThan(-.18);
  const wetPosition=bed.material.positionNode.toVar();
  const wetY=wetPosition.y.add(powder.y.mul(rise.oneMinus()));
  const aboveBed=wetY.mul(bed.scale.y).add(bed.position.y-surfaceY);
  const expand=powder.z.add(powder.w.mul(aboveBed)).mul(rise);
  const wetXZ=positionGeometry.xz.mul(expand.add(1));
  bed.material.positionNode = vec3(wetXZ.x,wetY,wetXZ.y);

  return {
    setTime(t = complete) {
      clock.value = t;
      setGrainCount(t);
    },
    firstContact,
  };
}

// Keep the still-visible chips in one contiguous draw range. The dose animation
// uses these same slots, preserving each chip's colour and trajectory on seeks.
function installWetDrawRange(T, dose, anchors, coveredAt) {
  const {mesh} = dose;
  const order = Uint32Array.from({length: mesh.count}, (_, i) => i);
  order.sort((a, b) => coveredAt[b] - coveredAt[a]);
  const sortedAnchors = new Float32Array(anchors.length);
  const endTimes = new Float32Array(order.length);
  for (let slot = 0; slot < order.length; slot++) {
    const chip = order[slot];
    sortedAnchors.set(anchors.subarray(chip * 4, chip * 4 + 4), slot * 4);
    endTimes[slot] = coveredAt[chip];
  }
  dose.setDrawOrder(order);
  mesh.geometry.setAttribute('settledGrain', new T.InstancedBufferAttribute(sortedAnchors, 4));
  mesh.geometry.setAttribute('settledCoverTime', new T.InstancedBufferAttribute(endTimes, 1));
  return function setGrainCount(time) {
    let lo = 0, hi = endTimes.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (endTimes[mid] > time) lo = mid + 1;
      else hi = mid;
    }
    mesh.count = lo;
  };
}
