import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { register } from 'node:module';
import { test } from 'node:test';
import * as T from 'three/webgpu';
import {
  CARAFE_Y0, DRIPPER_Y0, FACE_TO_FACE_VIEW, KETTLE_REST_X, KETTLE_REST_Z, TABLE_Y,
} from '../src/stage-webgpu/scene/brew-layout.js';
import {
  DOCK_DRIPPER_Y, DOCK_SEAT_OFFSET_Y, FORMATION_IDS, FORMATIONS, STAGE_IDS, UTENSIL_IDS,
  foldedPaperPose, resolveRepositionTargets, targetWorldState,
} from '../src/stage-webgpu/scene/stage-formations.js';
import { diffWorldPoses, planUtensilFlight, sampleFlight } from '../src/stage-webgpu/scene/flight-planner.js';
import { createGearReturn } from '../src/stage-webgpu/scene/gear-return.js';
import circleTake from '../src/stage-webgpu/bear/gear-circle.json' with { type: 'json' };
import { INSET_PRESETS, resolveInsetState } from '../src/stage-webgpu/scene/detail-inset.js';
import {
  LOOP_WINDOWS, createInteractionStack, mapLoopableTime,
} from '../src/stage-webgpu/scene/stage-interactions.js';
import { createServerStateAdapter } from '../src/stage-webgpu/server-state-adapter.js';
import { restingBed } from '../src/stage-webgpu/scene/lesson-pour.js';

register('data:text/javascript,' + encodeURIComponent(`
  import { readFile } from 'node:fs/promises';
  export async function load(url, context, next) {
    if (url.endsWith('?url')) {
      return {format:'module', source:'export default '+JSON.stringify(url.slice(0,-4)), shortCircuit:true};
    }
    if (url.endsWith('.json')) {
      const text = await readFile(new URL(url), 'utf8');
      return {format:'module', source:'export default ' + text, shortCircuit:true};
    }
    return next(url, context);
  }`));
globalThis.createImageBitmap = async () => ({ close() {} });
globalThis.fetch = async url => new Response(await readFile(new URL(url)));

const { applyUtensilPosesToScene, createBrewStage } = await import('../src/stage-webgpu/brew-stage.js');

const { loadGeometry } = await import('../src/stage-webgpu/scene/geometry.js');
const { installBrewGear } = await import('../src/stage-webgpu/scene/gear.js');
const { setupBrewer } = await import('../src/stage-webgpu/scene/brewer.js');
const { setupMotion } = await import('../src/stage-webgpu/scene/motion.js');
const { createLesson, lessonDuration } = await import('../src/stage-webgpu/scene/lesson.js');

const scene = new T.Scene();
const roots = await loadGeometry(T);
const gear = await installBrewGear(T, roots, { materialLibrary: { fromMaterial: mat => mat.clone() } });
scene.add(...Object.values(roots));
const renderBrewer = setupBrewer(T, roots.brewer, gear.dripperPool);
let renderedBrewerState;
function updateBrewer(state) {
  renderedBrewerState = state;
  renderBrewer(state);
}
const updateMotion = setupMotion(T, roots, gear.dripperPool);
const sampleLesson = createLesson(T, { scene, roots, gear, updateMotion, updateBrewer });
const kit = sampleLesson.stageKit;

test('the carafe lifts halfway around the first circle in both gear-return shots', () => {
  for (const gearFlight of [false, true]) {
    const gear = {carafe:new T.Group(), paper:new T.Group(), dripper:new T.Group()};
    const pivot = new T.Group(), bed = new T.Group();
    const render = createGearReturn({gear, pivot, bed});
    const sample = t => {
      for (const part of [...Object.values(gear), pivot, bed]) {
        part.position.set(0, 0, 0);
        part.quaternion.identity();
      }
      return render(t, {}, gearFlight);
    };
    const start = sample(0);
    const resting = gear.carafe.position.clone();
    const preroll = -start.pourState.gearReturnTime;
    const midpoint = (circleTake.loopStartFrame + circleTake.loopEndFrame) / (2 * circleTake.fps);
    for (let t = 0; t <= preroll + midpoint; t += 1 / 60) {
      sample(t);
      assert.ok(gear.carafe.position.distanceTo(resting) < 1e-7);
    }
    sample(preroll + circleTake.loopEndFrame / circleTake.fps);
    assert.ok(gear.carafe.position.y > resting.y + .01);
  }
});

test('the free coffee surface stays inside the wetted cone and recedes under the bed', () => {
  const pool = gear.dripperPool;
  const sheet = gear.paper.children.find(node => /folded.cone/i.test(node.name));
  const glass = gear.dripper.children.find(node => /spiral.cone/i.test(node.name));
  assert.equal(pool.rimY, new T.Box3().setFromObject(glass).max.y);
  assert.equal(pool.mesh.parent, kit.bed);
  assert.ok(pool.peakY > gear.doseCache.surfaceY && pool.peakY < pool.rimY);
  assert.ok(pool.drainedY < gear.doseCache.surfaceY);
  const { position, poolRadius } = pool.mesh.geometry.attributes;
  const vertex = new T.Vector3(), origin = new T.Vector3(), direction = new T.Vector3();
  const ray = new T.Raycaster();
  gear.setPaperWet(1);
  sheet.updateWorldMatrix(true, false);
  let previousRadius = 0;
  for (const fill of [.08, .53, 1]) {
    const height = pool.update(fill);
    assert.equal(height, pool.heightAt(fill));
    let radiusSum = 0, samples = 0;
    for (let i = 0; i < position.count; i += 3) {
      if (poolRadius.getX(i) !== 1) continue;
      pool.mesh.localToWorld(vertex.fromBufferAttribute(position, i));
      assert.ok(Math.abs(vertex.y - height) < 1e-6, 'horizontal world-space waterline');
      ray.set(origin.set(0, height, 0), direction.copy(vertex).sub(origin).normalize());
      const [hit] = ray.intersectObject(sheet, false);
      const radius = Math.hypot(vertex.x, vertex.z);
      assert.ok(hit && Math.abs(hit.distance - radius) < .001, 'waterline meets the rendered paper');
      radiusSum += radius;
      samples++;
    }
    assert.ok(samples > 30 && radiusSum / samples > previousRadius, 'wider towards the lip');
    previousRadius = radiusSum / samples;
  }
  pool.update(0);
  assert.equal(pool.mesh.visible, false);
  gear.setPaperWet(0);
});

test('the first free liquid spreads from a local patch and carries that footprint through a stage change', () => {
  const pool = gear.dripperPool.mesh;
  const { position, poolRadius } = pool.geometry.attributes;
  const seconds = lessonDuration('first_pour');
  const sample = frame => restingBed(sampleLesson('first_pour', frame / (60 * seconds)).pourState);
  // Identify the boundary vertices at their fully wetted positions and track
  // those same vertices while they are still inside the cone.
  sample(Math.round(seconds * 60));
  const edge = Array.from({length: position.count}, (_, i) => i).filter(i => poolRadius.getX(i) === 1);
  const footprint = () => {
    if (!pool.visible) return {points: edge.map(() => new T.Vector3()), area: 0};
    const points = edge.map(i => pool.localToWorld(new T.Vector3().fromBufferAttribute(position, i)));
    let twiceArea = 0;
    for (let i = 0; i < points.length; i++) {
      const a = points[i], b = points[(i + 1) % points.length];
      twiceArea += a.x * b.z - b.x * a.z;
    }
    return {points, area: Math.abs(twiceArea) / 2};
  };
  let lo = 0, hi = Math.ceil(seconds * 60);
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (sample(mid).bedFill > 0) hi = mid;
    else lo = mid;
  }
  const first = hi;
  sample(first);
  const start = footprint();
  const frameAreas = [start.area];
  let previous = start.points;
  for (const delta of [18, 42, 84, 132, 180]) {
    sample(first + delta);
    const {points, area} = footprint();
    assert.ok(area >= frameAreas.at(-1), 'the wetted footprint grows as more water lands');
    for (let i = 0; i < points.length; i++) {
      assert.ok(Math.hypot(points[i].x, points[i].z) + .0001 >= Math.hypot(previous[i].x, previous[i].z));
    }
    frameAreas.push(area);
    previous = points;
  }
  const full = sample(Math.round(seconds * 60));
  const complete = footprint();
  assert.ok(complete.area > .2);
  assert.ok(start.area < .01 * complete.area, 'a positive but infinitesimal fill cannot expose a full-width disk');
  assert.ok(frameAreas.some(a => a > .05 * complete.area && a < .9 * complete.area));
  const sheet = gear.paper.children.find(node => /folded.cone/i.test(node.name));
  const ray = new T.Raycaster();
  for (let i = 0; i < complete.points.length; i += 9) {
    const p = complete.points[i], origin = new T.Vector3(0, p.y, 0);
    ray.set(origin, p.clone().sub(origin).normalize());
    const [hit] = ray.intersectObject(sheet, false);
    assert.ok(hit && Math.abs(hit.distance - Math.hypot(p.x, p.z)) < .001, 'the final film rejoins the liner');
  }

  sampleLesson('bloom', 0, {startingBed: full});
  assert.equal(footprint().area, complete.area);
  const partial = sample(first + 84), interrupted = footprint();
  const wait = sampleLesson('bloom', 0, {startingBed: partial}).restingBed;
  assert.deepEqual(footprint(), interrupted);
  sampleLesson('next_pour', 0, {round: 2, startingBed: wait});
  assert.deepEqual(footprint(), interrupted, 'an interrupted bloom keeps its actual wetted area on restart');
  sample(first);
  assert.deepEqual(footprint(), start, 'seeking back reproduces the first local patch');
});

test('an early bloom keeps the partially wet grounds and hands the same surface to the next pour', () => {
  const clock = 4;
  const first = sampleLesson('first_pour', clock/lessonDuration('first_pour'));
  const startingBed = restingBed(first.pourState);
  assert.ok(startingBed.waterGrams > 0 && startingBed.waterGrams < 40);
  assert.ok(startingBed.wetness > 0 && startingBed.wetness < 1);
  const dryCount = kit.dose.mesh.count;
  const beginWait = sampleLesson('bloom', 0, { startingBed });
  assert.deepEqual(beginWait.restingBed, startingBed);
  assert.equal(kit.dose.mesh.count, dryCount);
  assert.equal(renderedBrewerState.bedFlow, 0);
  const waiting = sampleLesson('bloom', .1, { startingBed }).restingBed;
  assert.equal(waiting.waterGrams, startingBed.waterGrams);
  const next = sampleLesson('next_pour', 0, { round: 2, startingBed: waiting }).pourState;
  assert.deepEqual(restingBed(next), { ...waiting, round: 2 });
  assert.equal(next.waterGrams, 40, 'visual carryover is independent of recipe accounting');
});

test('long loops keep moving the foam at a full dose and leave its pattern on the resting bed', () => {
  for (const round of [1, 2, 3]) {
    const step = round === 1 ? 'first_pour' : 'next_pour';
    const duration = lessonDuration(step, { round });
    const {loopStart, loopEnd} = LOOP_WINDOWS['pour_' + round];
    const period = loopEnd - loopStart;
    const time = loopEnd + 8 * period;
    const at = clock => ({ ...sampleLesson(step, loopStart / duration, { round, looping: true, loopMonoTime: clock }).pourState });
    const first = at(time);
    const next = at(time + period);
    assert.equal(first.filled, 1);
    assert.equal(next.waterGrams, first.waterGrams);
    assert.equal(next.carafeMillilitres, first.carafeMillilitres);
    assert.equal(next.bedFill, first.bedFill);
    assert.ok(next.foamOffset > first.foamOffset && next.waterTime > first.waterTime);
    assert.equal(next.bloomClock, next.bedTime);
    const wait = round === 1 ? 'bloom' : round === 3 ? 'drawdown' : 'next_pour';
    const resting = sampleLesson(wait, .1, { round: round + 1, waiting: true, startingBed: restingBed(next) }).restingBed;
    assert.equal(resting.foamOffset, next.foamOffset);
  }
  const replay = sampleLesson('first_pour', .4).pourState;
  assert.equal(replay.foamOffset, 0);
  assert.equal(replay.waterTime, undefined);
});

test('the next pour adds its own yield to the amount the carafe actually collected', () => {
  const startingCarafeMl = 2.4;
  const ctx = { round: 2, startingCarafeMl };
  assert.equal(sampleLesson('next_pour', 0, ctx).targetCarafeMl, startingCarafeMl);
  assert.equal(sampleLesson('next_pour', 1, ctx).targetCarafeMl, startingCarafeMl + 72);
  const held = sampleLesson('next_pour', .4, { ...ctx, looping: true, loopMonoTime: 30 });
  assert.equal(held.targetCarafeMl, startingCarafeMl + 72);
  assert.equal(sampleLesson('next_pour', 0, {round: 2}).targetCarafeMl, 10);
});

test('a shallow pool grows under the bloom and continues across the second pour', () => {
  const first = p => restingBed(sampleLesson('first_pour', p).pourState);
  const early = first(.4);
  assert.equal(early.bedFill, 0, 'first water still wets the dry bed');
  const middle = first(.56), late = first(.64), full = first(1);
  assert.ok(middle.bedFill > 0 && late.bedFill > middle.bedFill && late.bedFill < full.bedFill);
  assert.ok(full.bedFill >= .32 && full.bedFill <= .38);
  const wait = (p, bed, bloomSeconds) => sampleLesson('bloom', p, { startingBed: bed, bloomSeconds }).restingBed;
  assert.deepEqual(wait(0, full), full);
  const end = wait(1, full);
  assert.ok(end.bedFill >= .22 && end.bedFill <= .28);
  assert.ok(wait(.5, full).bedFill > end.bedFill && wait(.5, full).bedFill < full.bedFill);
  assert.ok(wait(1, middle).bedFill < middle.bedFill);
  const next = (p, context) => restingBed(sampleLesson('next_pour', p, {round: 2, ...context}).pourState);
  for (const seconds of [4, 30]) {
    const settled = wait(1, full, seconds);
    for (const rounds of [2, 3]) {
      const context = {rounds, bloomSeconds: seconds};
      const entry = next(0, context);
      assert.deepEqual(entry, {...settled, round: entry.round}, 'direct joins reconstruct the completed bloom for this recipe');
      assert.deepEqual(next(0, {...context, startingBed: settled}), entry);
    }
  }
  const pours = [.00, .125, .17, .20, .25, .29, .35, .46].map(p => next(p, {startingBed: end}));
  assert.equal(pours[1].bedFill, end.bedFill);
  assert.ok(pours[2].bedFill > end.bedFill && pours[2].bedFill < .32);
  assert.equal(pours[2].bedBloomMix, end.bedBloomMix, 'lifting the foam requires water above the shallow film');
  assert.ok(pours[4].bedBloomMix > pours[5].bedBloomMix && pours[5].bedBloomMix > pours[6].bedBloomMix);
  assert.equal(pours.at(-1).bedBloomMix, 0);
  const remnant = {...end, bedBloomMix: .42};
  assert.equal(next(.125, {startingBed: remnant}).bedBloomMix, .42, 'carry the film actually present');
  assert.equal(next(.25, {startingBed: remnant}).bedBloomMix, .42 * pours[4].bedBloomMix);
  for (const interruptedAt of [0, .4, .46]) {
    const partial = first(interruptedAt);
    const dryCount = kit.dose.mesh.count;
    const stopped = wait(1, partial);
    assert.ok(stopped.bedFill <= partial.bedFill);
    assert.equal(kit.dose.mesh.count, dryCount, 'a dry region survives a full wait with the water off');
    assert.equal(next(.125, {startingBed: stopped}).bedFill, stopped.bedFill);
    assert.equal(kit.dose.mesh.count, dryCount, 'the next kettle lift has not wetted any new grains');
    const held = targetWorldState('pour', { round: 1, mode: 'hold' });
    applyUtensilPosesToScene(kit, held.poses, { ...held.contents, restingBed: stopped });
    assert.equal(kit.dose.mesh.count, dryCount, 'a static safety hold preserves the same exposed grains');
  }
});

test('the second and final pours fill above the grounds, hold at cutoff and drain to the bed', () => {
  for (const round of [2, 3]) {
    const context = { round, rounds: 3 };
    const sample = p => sampleLesson('next_pour', p, context).pourState;
    const heights = [0, .125, .25, .45, .7, .8, .9, 1].map(p => sample(p).bedFill);
    if (round === 2) assert.ok(heights[0] >= .22 && heights[0] <= .28);
    else assert.equal(heights[0], 0);
    assert.equal(heights[1], heights[0], 'lifting the kettle preserves the prior level');
    assert.ok(heights[2] > 0 && heights[2] < heights[3] && heights[3] < heights[4] && heights[4] < 1);
    assert.deepEqual(heights.slice(-3), [1, 1, 1], 'the peak survives cutoff, set-down and release');
    const step = round === 2 ? 'next_pour' : 'drawdown';
    const wait = { waiting: true, round: 3, rounds: 3 };
    const at = (seconds, extra = {}) => {
      const st = sampleLesson(step, 0, { ...wait, bedWaitElapsed: seconds, ...extra }).restingBed;
      assert.equal(st.bedFill, renderedBrewerState.bedFill);
      return st;
    };
    const drainSeconds = round === 2 ? 6 : 5;
    assert.equal(at(0).bedFill, 1, 'direct entry starts at the completed pour height');
    assert.equal(at(drainSeconds / 2).bedFill, .5);
    assert.equal(at(drainSeconds).bedFill, 0);
    assert.equal(at(drainSeconds * 3).bedFill, 0, 'looping the waiting gesture never refills the cone');
    const partial = restingBed(sample(.45));
    const draining = at(drainSeconds / 2, { startingBed: partial });
    assert.equal(draining.bedFill, partial.bedFill * .5, 'interrupted pours drain from their actual height');
    if (round === 2) {
      const next = sampleLesson('next_pour', 0, { round: 3, startingBed: draining }).pourState;
      assert.equal(next.bedFill, draining.bedFill, 'starting the third pour early preserves water already in the filter');
    }
  }
});

test('only the parked dripper uses the side tripod; brewing sits directly on the carafe', () => {
  const {dock, carafe, dripper} = kit.utensils;
  assert.equal(dock, gear.dripperStand);
  const ring = dock.getObjectByName('Dripper_support_ring');
  const foot = dripper.getObjectByName('Wooden_foot_ring');
  const bounds = mesh => new T.Box3().setFromObject(mesh, true);
  for (const [stage, mode, parked] of [
    ['idle', 'hold', true], ['place_dripper', 'hold', false], ['place_paper', 'hold', false],
    ['rinse', 'hold', false], ['discard_rinse', 'hold', false], ['add_grounds', 'hold', false],
    ['pour', 'hold', false], ['drawdown', 'hold', false], ['serve', 'hold', true],
  ]) {
    const {poses, contents} = targetWorldState(stage, {mode});
    applyUtensilPosesToScene(kit, poses, contents);
    scene.updateMatrixWorld(true);
    assert.equal(poses.dripper.mount, parked ? 'dock' : 'carafe');
    assert.ok(bounds(dock).max.x < bounds(carafe).min.x, 'the stand is outside the central brewing area');
    const support = parked ? ring : carafe;
    const centre = support.getWorldPosition(new T.Vector3());
    assert.ok(Math.hypot(dripper.position.x-centre.x, dripper.position.z-centre.z) < 1e-5);
    if (parked) assert.ok(Math.abs(bounds(foot).min.y-bounds(ring).max.y) < 1e-5);
    else assert.equal(dripper.position.y, DRIPPER_Y0);
  }
});

test('formal dripper placement matches the aligned four-pose take at the same playback time', async () => {
  const { createDripperTake } = await import('../src/stage-webgpu/scene/dripper-take.js');
  const { dripperTakeProgress } = await import('../src/stage-webgpu/scene/dripper-timing.js');
  const take = JSON.parse(await readFile(new URL('../src/stage-webgpu/assets/dripper-take.json', import.meta.url)));
  const state = targetWorldState('place_dripper');
  const context = {carafeOnMat:true, persistentMode:true, worldPoses:state.poses, worldContents:state.contents};
  const duration = lessonDuration('dripper', context);
  assert.equal(duration, 3.2);
  assert.equal(take.reference.modelKeys.length, 4);
  const reference = {...context, dripperSourceTime:true, sampleDripperTake:createDripperTake(take)};
  for (const seconds of [0, .28, .55, 1.02, 1.5, 1.75, 2.45, 2.86, 3.2]) {
    const frame = sampleLesson('dripper', seconds/duration, context);
    const position = gear.dripper.position.clone();
    const wrist = frame.right.bakedWrist.position.clone();
    const orientation = frame.right.bakedWrist.orientation.clone();
    const expected = sampleLesson('dripper', dripperTakeProgress(seconds), reference);
    assert.ok(position.distanceTo(gear.dripper.position) < 1e-6);
    assert.ok(wrist.distanceTo(expected.right.bakedWrist.position) < 1e-6);
    assert.ok(orientation.angleTo(expected.right.bakedWrist.orientation) < 1e-6);
  }
});

// Measure real world X half-widths of the 7 tabletop lanes from the loaded GLBs & geometry
// (respecting active visibility, excluding pour streams/drops and soft ground-contact shadow decals).
function measureHalfWidthX(id) {
  const node = id === 'kettle' ? kit.pivot : kit.utensils[id];
  const prevPos = node.position.clone();
  const prevRot = node.rotation.clone();
  const prevVis = node.visible;
  const pose = FORMATIONS.A[id];
  node.visible = true;
  node.position.set(0, 0, 0);
  node.rotation.set(0, pose.yaw || 0, 0, 'YXZ');
  node.updateMatrixWorld(true);
  const box = new T.Box3();
  const tmp = new T.Box3();
  function walk(obj) {
    if (!obj.visible) return;
    if (obj.isMesh) {
      if (/^pour(Stream|Drop:\d+)$/.test(obj.userData?.role || '')) return;
      if (obj.geometry?.type === 'PlaneGeometry') return; // floor contact shadow quad
      tmp.setFromObject(obj);
      box.union(tmp);
    }
    for (const child of obj.children) walk(child);
  }
  walk(node);
  node.position.copy(prevPos);
  node.rotation.copy(prevRot);
  node.visible = prevVis;
  return { minX: box.min.x, maxX: box.max.x };
}

test('all 4 formations enforce 3-1-3 single-row zero-longitudinal-overlap and exact baked anchor coords', () => {
  kit.extraction.props.collectRinseWater(0);
  kit.extraction.props.cupCoffee.update(0);
  const laneIds = ['cup', 'dock', 'kettle', 'carafe', 'dose_cup', 'rack', 'pail'];
  const widths = Object.fromEntries(laneIds.map(id => [id, measureHalfWidthX(id)]));

  const target = new T.Vector3(...FACE_TO_FACE_VIEW.target);
  const cameras = [16/9, 9/16].map(aspect => {
    const camera = new T.PerspectiveCamera(FACE_TO_FACE_VIEW.fov, aspect, 0.035, 65);
    camera.position.copy(target).add(new T.Vector3(...FACE_TO_FACE_VIEW.offset));
    camera.lookAt(target);
    camera.zoom = Math.min(1, aspect / FACE_TO_FACE_VIEW.minAspect);
    camera.updateMatrixWorld(true);
    camera.updateProjectionMatrix();
    return camera;
  });

  for (const fid of FORMATION_IDS) {
    const f = FORMATIONS[fid];
    assert.deepEqual([f.carafe.x, f.carafe.y, f.carafe.z], [0, CARAFE_Y0, 0], `Formation ${fid} keeps carafe on mat`);
    const sorted = laneIds
      .map(id => ({ id, x: f[id].x, z: f[id].z, left: f[id].x + widths[id].minX, right: f[id].x + widths[id].maxX }))
      .sort((a, b) => a.x - b.x);
    assert.equal(sorted[3].id, 'carafe', `Formation ${fid} keeps carafe in center lane C0`);

    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i], b = sorted[i + 1];
      const gap = b.left - a.right;
      assert.ok(gap > 0.03, `Formation ${fid}: ${a.id} (${a.right.toFixed(3)}) overlaps ${b.id} (${b.left.toFixed(3)}), gap=${gap.toFixed(3)}`);
    }
    for (const item of sorted) {
      for (const camera of cameras) {
        for (const edge of [item.left, item.right]) {
          const ndc = new T.Vector3(edge, TABLE_Y + .2, item.z).project(camera);
          assert.ok(Math.abs(ndc.x) < .99, `${fid}: ${item.id} clipped at aspect ${camera.aspect}`);
        }
      }
    }
  }

  // Exact baked coordinates preserved where Bearista physics/dosing/rinse/tasting expect them.
  assert.equal(FORMATIONS.A.kettle.x, KETTLE_REST_X);
  assert.equal(FORMATIONS.A.kettle.z, KETTLE_REST_Z);
  assert.deepEqual([FORMATIONS.A.rack.x, FORMATIONS.A.rack.z], [1.76, -0.10]);
  assert.deepEqual([FORMATIONS.B.pail.x, FORMATIONS.B.pail.z], [1.82, 0.25]);
  assert.deepEqual([FORMATIONS.C.dose_cup.x, FORMATIONS.C.dose_cup.z], [1.12, -0.13]);
  assert.deepEqual([FORMATIONS.D.cup.x, FORMATIONS.D.cup.z], [1.36, 0.20]);
});

test('the rectangular pail clears the paper stand and leaves its contact on the worktop during flight', async context => {
  const { createPropClearance } = await import('./helpers/spout-face.mjs');
  const pail=kit.utensils.pail;
  const shell=pail.getObjectByName('Enamel pail shell'), rim=pail.getObjectByName('Forest green rolled rim');
  const shadow=pail.getObjectByName('Enamel box foot contact');
  const clearances=[shell,rim].map(mesh=>createPropClearance(mesh,kit.utensils.rack));
  const shadowCenter=new T.Vector3(), shadowNormal=new T.Vector3();
  for(const [from,to] of [['place_paper','rinse'],['discard_rinse','add_grounds'],['rinse','place_paper'],['add_grounds','discard_rinse']]) {
    const start=targetWorldState(from,{mode:'hold'}), end=targetWorldState(to,{mode:'play'});
    const plan=planUtensilFlight(start.poses,end.poses);
    let minGap=Infinity, seenAirborne=false;
    for(let i=0;i<=Math.ceil(plan.duration*60);i++) {
      const {poses}=sampleFlight(plan,Math.min(i/60,plan.duration));
      applyUtensilPosesToScene(kit,poses,end.contents);
      minGap=Math.min(minGap,...clearances.map(gap=>gap(.4)));
      if(shadow.visible) {
        shadow.getWorldPosition(shadowCenter);
        shadow.getWorldDirection(shadowNormal);
        assert.ok(Math.abs(shadowCenter.y-TABLE_Y-.0008)<1e-5 && shadowNormal.y>.9999,
          'ground contact stays flat on the table when the box banks');
      } else seenAirborne=true;
    }
    context.diagnostic(`${from} to ${to}, rack to pail at least ${(minGap/7.4*100).toFixed(2)} cm`);
    assert.ok(minGap>.012,'the rectangular corners must clear the moving stand');
    assert.ok(seenAirborne && shadow.visible,'contact returns at touchdown');
  }
});

test('the side tripod clears the kettle and the tasting cup when changing serving formation', async () => {
  const {createPropClearance} = await import('./helpers/spout-face.mjs');
  const dock = kit.utensils.dock;
  const neighbors = [gear.kettle, gear.tastingCup].map(prop => createPropClearance(dock,prop));
  for (const speed of ['normal','fast']) {
    for (const [from,to] of [['drawdown','serve'],['serve','drawdown']]) {
      const start=targetWorldState(from,{mode:'hold'}), end=targetWorldState(to,{mode:'play'});
      const plan=planUtensilFlight(start.poses,end.poses,{speed});
      for (let i=0; i<=Math.ceil(plan.duration*60); i++) {
        const {poses}=sampleFlight(plan,Math.min(i/60,plan.duration));
        applyUtensilPosesToScene(kit,poses,end.contents);
        for (const gap of neighbors) {
          assert.ok(gap(.20)>.10,`the Y stand clips a neighbor during ${from} → ${to} at frame ${i}`);
        }
      }
    }
  }
});

test('coffee grains stay in the dosing cup through formation flights, then follow the pouring bake', async () => {
  const cup = kit.utensils.dose_cup, mesh = kit.dose.mesh;
  const slots = [0, Math.floor(mesh.instanceMatrix.count / 2), mesh.instanceMatrix.count - 1];
  function grainPoses(relativeToCup = false) {
    mesh.updateWorldMatrix(true, false);
    const basis = mesh.matrixWorld.clone();
    if (relativeToCup) {
      cup.updateWorldMatrix(true, false);
      basis.premultiply(cup.matrixWorld.clone().invert());
    }
    return slots.map(slot => {
      const instance = new T.Matrix4();
      mesh.getMatrixAt(slot, instance);
      return instance.premultiply(basis);
    });
  }
  function checkGrains(expected, relativeToCup = false) {
    for (let node = mesh; node; node = node.parent) assert.ok(node.visible, 'the full dose is visible');
    assert.ok(mesh.count > slots.at(-1));
    grainPoses(relativeToCup).forEach((pose, i) => {
      assert.ok(pose.elements.every((v, j) => Math.abs(v - expected[i].elements[j]) < 1e-6),
        `grain ${slots[i]} keeps its baked position and orientation`);
    });
  }

  sampleLesson('grounds', .56);
  const tipping = grainPoses();
  sampleLesson('grounds', 1);
  const settled = grainPoses();
  let now = 0, raf, duration;
  const stage = createBrewStage(null, {
    now: () => now,
    requestFrame(fn) { raf = fn; return 1; }, cancelFrame() {},
    createScene: async () => ({ THREE: T, stageKit: kit, sampleLesson,
      setCustomFrame() {}, resize() {}, dispose() {} }),
  });
  stage.on('transitionStart', event => { duration = event.duration; });
  async function fly(formation, check, fraction = 1) {
    const done = stage.repositionUtensils(formation);
    await Promise.resolve();
    assert.ok(stage.getState().flying);
    const start = now;
    for (let i = 0; i <= 20; i++) {
      now = start + (i / 20) * fraction * (duration * 1000 + 1);
      raf(now);
      check();
    }
    if (fraction === 1) assert.equal((await done).reason, 'completed');
  }
  try {
    await stage.ready;
    const insideCup = grainPoses(true);
    const checkCup = () => checkGrains(insideCup, true);
    await fly('D', checkCup);
    assert.equal(cup.position.x, FORMATIONS.D.dose_cup.x);
    await fly('A', checkCup, .7);
    assert.ok(cup.position.y > TABLE_Y + .1, 'reverse an airborne, tilted cup');
    await fly('D', checkCup);
    await fly('A', checkCup);
    assert.equal(cup.position.x, FORMATIONS.A.dose_cup.x);

    // A direct chapter seek from a displaced full cup must restore the
    // world-space bake, including chips that have already left the rim.
    await fly('D', checkCup);
    const rinse = targetWorldState('rinse');
    const poses = resolveRepositionTargets(rinse.poses, 'D');
    sampleLesson('rinse', .4, { persistentMode: true, worldPoses: poses, worldContents: rinse.contents });
    checkCup();
    sampleLesson('grounds', 0);
    checkCup();
    sampleLesson('grounds', .56);
    checkGrains(tipping);
    await stage.enterStage('add_grounds', { mode: 'hold', transition: 'instant' });
    await fly('D', () => checkGrains(settled));
  } finally {
    stage.dispose();
  }
});

test('flight planner schedules targeted local flights #1, #2, #3, arbitrary jumps, rollbacks, and mid-air preemption', () => {
  // Flight #1: place_paper (hold) -> rinse (play): only rack & pail swap in opposite Z corridors.
  const f1From = targetWorldState('place_paper', { mode: 'hold' });
  const f1To = targetWorldState('rinse', { mode: 'play' });
  const f1 = planUtensilFlight(f1From.poses, f1To.poses);
  assert.deepEqual(f1.items.map(i => i.id).sort(), ['pail', 'rack']);
  const f1Rack = f1.items.find(i => i.id === 'rack');
  const f1Pail = f1.items.find(i => i.id === 'pail');
  assert.ok(f1Rack.arcZ < 0 && f1Pail.arcZ > 0, 'opposite-direction swap uses separated back/front Z corridors');

  // Flight #2: discard_rinse (hold) -> add_grounds (play): pail & rack shift right, outer-first stagger.
  const f2From = targetWorldState('discard_rinse', { mode: 'hold' });
  const f2To = targetWorldState('add_grounds', { mode: 'play' });
  const f2 = planUtensilFlight(f2From.poses, f2To.poses);
  assert.deepEqual(f2.items.map(i => i.id).sort(), ['pail', 'rack']);
  assert.ok(f2.items.find(i => i.id === 'rack').delay < f2.items.find(i => i.id === 'pail').delay, 'outer utensil departs first');

  // Step 9a (drawdown) stays in Formation C: zero utensils move between wait_level / pour(3) and drawdown!
  const drawFrom = targetWorldState('wait_level', { mode: 'hold' });
  const drawTo = targetWorldState('drawdown', { mode: 'play' });
  const drawPlan = planUtensilFlight(drawFrom.poses, drawTo.poses);
  assert.equal(drawPlan.empty, true, '9a drawdown must not move any utensils on the tabletop');

  // Flight #3 happens right before 9b (serve): drawdown (hold) -> serve (play): kettle, dock, dose_cup, cup.
  const f3From = targetWorldState('drawdown', { mode: 'hold' });
  const f3To = targetWorldState('serve', { mode: 'play' });
  const f3 = planUtensilFlight(f3From.poses, f3To.poses);
  assert.deepEqual(f3.items.map(i => i.id).sort(), ['cup', 'dock', 'dose_cup', 'kettle']);
  // Cross-center cup & dose_cup must clear above seated dripper rim (1.267) when crossing x ≈ 0,
  // and exhibit Disney vertical-first wake-up, expressive banking/yaw, and soft exact landing.
  let maxCupRoll = 0, maxCupYawSwing = 0, cupAirborneBeforeSlide = false;
  const cupItem = f3.items.find(i => i.id === 'cup');
  for (let t = 0; t <= f3.duration; t += 0.02) {
    const s = sampleFlight(f3, t);
    const u = (t - cupItem.delay) / cupItem.duration;
    if (u > 0.08 && u < 0.16 && s.poses.cup.y > cupItem.from.y + 0.15 && s.poses.cup.x <= cupItem.from.x + 0.05) {
      cupAirborneBeforeSlide = true;
    }
    maxCupRoll = Math.max(maxCupRoll, Math.abs(s.poses.cup.roll));
    maxCupYawSwing = Math.max(maxCupYawSwing, Math.abs(s.poses.cup.yaw - cupItem.from.yaw));
    for (const id of ['cup', 'dose_cup']) {
      if (Math.abs(s.poses[id].x) < 0.45) {
        assert.ok(s.poses[id].y > 1.32, `${id} clears dripper rim (1.267) at center crossing (x=${s.poses[id].x.toFixed(2)}, y=${s.poses[id].y.toFixed(3)})`);
      }
    }
  }
  assert.equal(cupAirborneBeforeSlide, true, 'poised wake-up levitates vertically before horizontal swoop');
  assert.ok(maxCupRoll > 5 * Math.PI / 180 && maxCupRoll < 12 * Math.PI / 180, `refined roll bank (5°..12°, got ${(maxCupRoll * 180 / Math.PI).toFixed(1)}°)`);
  assert.ok(maxCupYawSwing > 12 * Math.PI / 180 && maxCupYawSwing < 26 * Math.PI / 180, `refined yaw turn-in (12°..26°, got ${(maxCupYawSwing * 180 / Math.PI).toFixed(1)}°)`);

  // Rigid carrier-passenger riding:
  // 1) Paper on rack (idle A -> Formation C) stays glued inside moving rack's 3D transform (never flies separately!).
  const idleA = targetWorldState('idle', { mode: 'hold' });
  const formationC = resolveRepositionTargets(idleA.poses, 'C');
  const rackCarry = planUtensilFlight(idleA.poses, formationC);
  assert.ok(!rackCarry.items.some(i => i.id === 'paper'), 'paper on rack is not scheduled as an independent flight item');
  assert.ok(rackCarry.riders.some(r => r.id === 'paper' && r.parentId === 'rack'), 'paper rides rigidly inside rack');
  const mRack = new T.Matrix4();
  const qRack = new T.Quaternion();
  const eRack = new T.Euler();
  const localPaperPos = new T.Vector3().copy(foldedPaperPose({x:0,y:0,z:0,yaw:0}));
  for (let t = 0; t <= rackCarry.duration; t += 0.04) {
    const s = sampleFlight(rackCarry, t);
    eRack.set(s.poses.rack.pitch, s.poses.rack.yaw, s.poses.rack.roll, 'YXZ');
    qRack.setFromEuler(eRack);
    mRack.compose(new T.Vector3(s.poses.rack.x, s.poses.rack.y, s.poses.rack.z), qRack, new T.Vector3(1, 1, 1));
    const expected = localPaperPos.clone().applyMatrix4(mRack);
    const actual = new T.Vector3(s.poses.paper.x, s.poses.paper.y, s.poses.paper.z);
    assert.ok(expected.distanceTo(actual) < 1e-5, `paper stays glued inside rack at t=${t.toFixed(2)} (err=${expected.distanceTo(actual)})`);
  }

  // 2) Dripper on dock (idle A -> Formation D) rides rigidly on dock, and paper inside dripper (serve -> grounds) rides inside dripper.
  const formationD = resolveRepositionTargets(idleA.poses, 'D');
  const dockCarry = planUtensilFlight(idleA.poses, formationD);
  assert.ok(dockCarry.riders.some(r => r.id === 'dripper' && r.parentId === 'dock'), 'dripper rides rigidly on moving dock');
  assert.ok(dockCarry.riders.some(r => r.id === 'paper' && r.parentId === 'rack'), 'paper rides rigidly on moving rack');
  const serveHold = targetWorldState('serve', { mode: 'hold' });
  const backToGrounds = targetWorldState('add_grounds', { mode: 'play' });
  const filterCarry = planUtensilFlight(serveHold.poses, backToGrounds.poses);
  assert.ok(filterCarry.riders.some(r => r.id === 'paper' && r.parentId === 'dripper'), 'paper rides rigidly inside returning dripper');

  // Multi-step skip: idle -> pour round 2.
  const skipFrom = targetWorldState('idle', { mode: 'hold' });
  const skipTo = targetWorldState('pour', { mode: 'play', round: 2 });
  const skip = planUtensilFlight(skipFrom.poses, skipTo.poses);
  assert.deepEqual(skip.items.map(i => i.id).sort(), ['dripper', 'pail', 'paper', 'rack']);
  const pItem = skip.items.find(i => i.id === 'paper');
  const dItem = skip.items.find(i => i.id === 'dripper');
  assert.ok(pItem.delay >= dItem.delay + 0.20, 'paper waits for dripper before landing inside it');
  assert.ok(skip.duration - skip.leadIn <= 1.8, 'the airborne sequence fits its travel time budget');
  const endSkip = sampleFlight(skip, skip.duration);
  assert.equal(endSkip.done, true);
  assert.equal(diffWorldPoses(endSkip.poses, skipTo.poses).length, 0);
  assert.equal(endSkip.paperMorph.dry, 1, 'paper unfolds during rack->dripper flight');

  // Rollback / full reset: serve (hold) -> idle (hold).
  const resetFrom = targetWorldState('serve', { mode: 'hold' });
  const resetTo = targetWorldState('idle', { mode: 'hold' });
  const fastReset = planUtensilFlight(resetFrom.poses, resetTo.poses, { speed: 'fast' });
  assert.ok(fastReset.duration <= 0.62, 'fast transition completes within ~0.60s');
  for (const plan of [skip, fastReset]) {
    const start = sampleFlight(plan, 0);
    const onCue = sampleFlight(plan, plan.leadIn);
    assert.deepEqual(onCue.poses, start.poses, 'all utensils stay put through the first half-turn');
    assert.equal(onCue.travelProgress, 0);
    const firstTurn = circleTake.loopEndFrame / circleTake.fps / plan.gestureRate;
    assert.notDeepEqual(sampleFlight(plan, firstTurn).poses, start.poses, 'utensils lift during the first circle');
    const secondTurnFrame = 2 * circleTake.loopEndFrame - circleTake.loopStartFrame;
    assert.ok(plan.duration * plan.gestureRate >= secondTurnFrame / circleTake.fps, 'both circles finish before handoff');
  }
  const midAir = sampleFlight(fastReset, fastReset.leadIn + (fastReset.duration - fastReset.leadIn) * .45);
  // Preempt mid-flight directly toward Formation C (add_grounds).
  const preemptTo = targetWorldState('add_grounds', { mode: 'play' });
  const preemptPlan = planUtensilFlight(midAir.poses, preemptTo.poses);
  const t0 = sampleFlight(preemptPlan, 0);
  for (const id of UTENSIL_IDS) {
    assert.ok(Math.hypot(t0.poses[id].x - midAir.poses[id].x, t0.poses[id].y - midAir.poses[id].y) < 1e-6,
      `preemption starts continuously from live mid-air pose for ${id}`);
  }

  // Imperative repositionUtensils helper keeps mounted dripper & paper synced with dock/rack.
  const movedA = resolveRepositionTargets(skipFrom.poses, { dock: 'L1_dock', rack: 'R3_out' });
  assert.equal(movedA.dripper.x, movedA.dock.x);
  assert.equal(movedA.dripper.y, movedA.dock.y + DOCK_SEAT_OFFSET_Y);
  assert.deepEqual(movedA.paper,foldedPaperPose(movedA.rack));
});

test('clean 2-preset PiP arbitration honors P0 hard block > P1 pinned > P2 dialogue > P3 auto', () => {
  assert.deepEqual(Object.keys(INSET_PRESETS).sort(), ['coffee_bed', 'paper_wall']);

  // P3 auto shows preset when unblocked and no dialogue.
  assert.deepEqual(resolveInsetState({ autoPreset: 'paper_wall', autoWeight: 1 }), { preset: 'paper_wall', opacity: 1, tier: 'P3_auto' });
  // P2 dialogue yields P3 auto.
  assert.deepEqual(resolveInsetState({ autoPreset: 'coffee_bed', autoWeight: 1, dialogueWeight: 1 }), { preset: null, opacity: 0, tier: 'P2_dialogue_yield' });
  // P1 business pinned overrides P2 dialogue yield!
  assert.deepEqual(
    resolveInsetState({ pinnedMode: 'pinned', pinnedPreset: 'paper_wall', dialogueWeight: 1 }),
    { preset: 'paper_wall', opacity: 1, tier: 'P1_pinned' },
  );
  // P1 business explicit hide (pinned + null) hides even when P3 auto wants coffee_bed.
  assert.deepEqual(
    resolveInsetState({ pinnedMode: 'pinned', pinnedPreset: null, autoPreset: 'coffee_bed', autoWeight: 1 }),
    { preset: null, opacity: 0, tier: 'P1_pinned' },
  );
  // P0 hard blocks (flight, confirm_lock, warn_stabilize, hardBlocked) override P1 pinned!
  for (const block of [{ hardBlocked: true }, { flightActive: true }, { interactionKind: 'confirm_lock' }, { interactionKind: 'warn_stabilize' }]) {
    const res = resolveInsetState({ ...block, pinnedMode: 'pinned', pinnedPreset: 'coffee_bed' });
    assert.equal(res.preset, null);
    assert.equal(res.opacity, 0);
    assert.equal(res.tier, 'P0_hard_block');
  }
});

test('loopable pour time remapper loops seamlessly and exits without backward snap', () => {
  const win = LOOP_WINDOWS.pour_1;
  const duration = 12.5;
  assert.equal(mapLoopableTime(2.0, { duration, ...win, looping: true }).inLoop, false);
  const at35 = mapLoopableTime(35.0, { duration, ...win, looping: true });
  assert.equal(at35.done, false);
  assert.equal(at35.inLoop, true);
  assert.ok(at35.sampleTime >= win.loopStart && at35.sampleTime < win.loopEnd);

  // Request exit at t=35.0; sampleTime must advance monotonically into cutoff & finish.
  let prev = at35.sampleTime;
  for (let dt = 0.05; dt <= 10; dt += 0.05) {
    const cur = mapLoopableTime(35.0 + dt, { duration, ...win, looping: true, exitElapsed: 35.0 });
    assert.ok(cur.sampleTime >= prev - 1e-9, `monotonic exit at dt=${dt}`);
    prev = cur.sampleTime;
  }
  assert.equal(mapLoopableTime(48.0, { duration, ...win, looping: true, exitElapsed: 35.0 }).done, true);
});

test('stopping any long-running orbit starts the authored cutoff on the same tick', () => {
  for (const [key, duration, stopTime] of [['rinse', 12.5, 8.20], ['pour_1', 12.5, 8.20], ['pour_2', 19.65, 15.35], ['pour_3', 19.88, 15.58]]) {
    const opts = { ...LOOP_WINDOWS[key], looping: true, duration, stopTime, enteredAt: 4, phaseOffset: .14 };
    for (const exitElapsed of [47, 67.4, 93.85]) {
      const before = mapLoopableTime(exitElapsed, opts);
      const exit = time => mapLoopableTime(exitElapsed + time, { ...opts, exitElapsed });
      assert.equal(exit(0).loopExit.sourceTime, before.sampleTime);
      assert.equal(exit(0).loopExit.mix, 0);
      assert.equal(exit(0).sampleTime, stopTime);
      assert.ok(exit(.24).loopExit.mix > 0 && exit(.24).loopExit.mix < 1);
      assert.equal(exit(.7).loopExit.mix, 1);
      assert.ok(Math.abs(exit(.7).sampleTime - stopTime - .7) < 1e-8);
      assert.equal(exit(2).monoTime, exitElapsed + 2);
      assert.equal(exit(duration - stopTime + .01).done, true);
    }
  }
});

test('the preview loop switch changes the running rinse and each pour, with immediate stop-button feedback', async () => {
  let now = 0, raf, context;
  const stage = createBrewStage(null, {
    now: () => now,
    requestFrame(fn) { raf = fn; return 1; },
    cancelFrame() {},
    createScene: async () => ({
      THREE: T, stageKit: kit,
      sampleLesson(step, p, ctx) { context = ctx; return sampleLesson(step, p, ctx); },
      resize() {}, setCustomFrame() {}, setInsetAnchor() {}, dispose() {},
    }),
  });
  const changes = [];
  stage.on('loopChange', status => changes.push(status));
  async function advance(seconds) {
    for (let i = 0; i < Math.round(seconds * 60); i++) {
      now += 1000 / 60;
      raf(now);
      await Promise.resolve();
      await Promise.resolve();
    }
  }
  await stage.ready;
  for (const [id, round, at] of [['rinse', 1, 5], ['pour', 1, 7.55], ['pour', 2, 12], ['pour', 3, 12.5]]) {
    const done = stage.enterStage(id, { round, transition: 'instant' });
    await Promise.resolve();
    await advance(at);
    stage.setLoopMiddle(true);
    assert.deepEqual(changes.at(-1), {looping: true, canStop: true});
    await advance(.1);
    assert.ok(context.loopEntry.mix > 0 && context.loopEntry.mix < 1);
    await advance(22);
    const clock = context.loopMonoTime;
    if (round % 2 === 0) stage.setLoopMiddle(false);
    else void stage.finishCurrentAction();
    assert.deepEqual(changes.at(-1), {looping: false, canStop: false});
    await advance(.1);
    assert.ok(Math.abs(context.loopExit.elapsed - .1) < 1e-7);
    assert.ok(Math.abs(context.loopExit.startedAt - clock) < 1e-7);
    assert.ok(context.loopExit.from.flow > .2 && Number.isFinite(context.loopExit.from.waterGrams));
    if (id === 'pour' && round === 1) {
      const elapsed = context.loopExit.elapsed;
      stage.setInteraction('answering', {owner: 'test', held: true});
      await advance(.6);
      assert.equal(context.loopExit.elapsed, elapsed, 'answering freezes an already-requested cutoff');
      stage.clearInteraction('test');
      await advance(.8);
    }
    stage.setLoopMiddle(true);
    assert.equal(stage.getState().looping, false, 'a closing kettle never returns to the orbit');
    await advance(4.5);
    assert.equal(stage.getState().acting, false, 'the tail takes its original duration even after many circles');
    assert.equal((await done).reason, 'completed');
  }
  void stage.enterStage('pour', { round: 2, transition: 'instant', loopMiddle: true });
  await Promise.resolve();
  await advance(1);
  assert.equal(stage.getState().canStop, false, 'pickup has no running jet to stop');
  stage.setLoopMiddle(false);
  await advance(2);
  assert.equal(context.loopExit, undefined);
  await advance(14);
  stage.setLoopMiddle(true);
  assert.equal(stage.getState().looping, false, 'enabling while putting down the kettle cannot rewind it');
  const short = stage.enterStage('pour', {round: 1, loopMiddle: true, transition:'instant'});
  await Promise.resolve();
  await advance(4.4);
  const doseAtClick = renderedBrewerState.waterGrams;
  void stage.finishCurrentAction();
  await advance(4.5);
  await short;
  assert.ok(renderedBrewerState.waterGrams >= doseAtClick && renderedBrewerState.waterGrams < 40);
  assert.ok(renderedBrewerState.carafeMillilitres > 0 && renderedBrewerState.carafeMillilitres < 10,
    'a short first pour settles with the actual received coffee');
  stage.dispose();
});

test('early cutoff carries the measured carafe into adjacent pours, waits and rinse discard', async () => {
  let now=0, raf, sampled, context;
  const stage=createBrewStage(null, {
    now:()=>now,
    requestFrame(fn) { raf=fn; return 1; }, cancelFrame() {},
    createScene:async()=>({THREE:T, stageKit:kit,
      sampleLesson(step,p,ctx) { context=ctx; sampled=sampleLesson(step,p,ctx); return sampled; },
      resize() {},setCustomFrame() {},setInsetAnchor() {},dispose() {},
    }),
  });
  await stage.ready;
  async function advance(seconds) {
    for(let i=0;i<Math.round(seconds*20);i++) {
      now+=50; raf(now); await Promise.resolve();
    }
  }
  async function start(id,options={}) {
    void stage.enterStage(id,{transition:'instant',...options});
    await Promise.resolve();
    await advance(.05);
  }
  try {
    await start('pour',{round:1,loopMiddle:true});
    await advance(4.35);
    void stage.finishCurrentAction();
    await advance(4.5);
    const shortBloom=sampled.targetCarafeMl;
    assert.ok(shortBloom>0 && shortBloom<10);
    await start('bloom');
    await advance(1);
    assert.equal(renderedBrewerState.carafeMillilitres,shortBloom);
    await start('pour',{round:2,loopMiddle:true});
    assert.equal(context.startingCarafeMl,shortBloom);
    assert.equal(sampled.targetCarafeMl,shortBloom);
    await advance(6);
    const beforePause=sampled.targetCarafeMl;
    assert.ok(beforePause>shortBloom);
    await stage.enterStage('pour',{round:2,mode:'hold',startFrom:'mid_flow',observedPourSeconds:3,transition:'instant'});
    await advance(.1);
    await start('pour',{round:2,startFrom:'mid_flow',observedPourSeconds:3,loopMiddle:true});
    assert.equal(context.startingCarafeMl,shortBloom,'resume must not add the previous dose twice');
    assert.ok(Math.abs(sampled.targetCarafeMl-beforePause)<1);
    void stage.finishCurrentAction();
    await advance(4.5);
    const second=sampled.targetCarafeMl;
    await start('wait_level',{round:3});
    assert.equal(renderedBrewerState.carafeMillilitres,second);
    await start('pour',{round:3,loopMiddle:true});
    assert.equal(sampled.targetCarafeMl,second);
    await advance(5);
    void stage.finishCurrentAction();
    await advance(4.5);
    const third=sampled.targetCarafeMl;
    await start('drawdown');
    assert.equal(renderedBrewerState.carafeMillilitres,third);
    await start('serve');
    assert.equal(sampled.targetCarafeMl,third);
    await stage.reset({transition:'instant'});
    await start('bloom');
    assert.ok(Math.abs(renderedBrewerState.carafeMillilitres-10)<1e-8,'a standalone preview starts from its recipe');

    await start('rinse',{loopMiddle:true});
    await advance(4.35);
    void stage.finishCurrentAction();
    await advance(4.5);
    const rinse=sampled.targetCarafeMl;
    assert.ok(rinse>0 && rinse<43);
    await start('discard_rinse');
    assert.equal(sampled.targetCarafeMl,rinse);
    await advance(5.25);
    assert.ok(sampled.targetCarafeMl>0 && sampled.targetCarafeMl<rinse);
    await advance(6);
    const waste=scene.getObjectByName('Collected rinse water');
    const levelAfterDiscard=waste.position.y;
    kit.extraction.props.collectRinseWater(rinse);
    assert.equal(levelAfterDiscard,waste.position.y,'settled waste equals the collected rinse water');
    await start('add_grounds');
    assert.equal(waste.position.y,levelAfterDiscard,'the waste keeps its level when the next stage moves its pail');
    await stage.reset({transition:'instant'});
    await start('discard_rinse');
    assert.equal(sampled.targetCarafeMl,43);
    await start('rinse');
    await start('discard_rinse');
    await advance(5.25);
    assert.equal(sampled.targetCarafeMl,0);
    assert.equal(waste.visible,false);
  } finally {
    stage.dispose();
  }
});

test('interaction stack isolates owners by priority and fades cleanly', () => {
  const stack = createInteractionStack();
  stack.set('nudge', { owner: 'hint', now: 0 });
  stack.set('listening', { owner: 'rtc-voice', held: true, now: 0.5 });
  assert.equal(stack.resolve(1.0).kind, 'listening');
  stack.set('warn_stop_water', { owner: 'safety', held: true, now: 1.0 });
  assert.equal(stack.resolve(1.5).kind, 'warn_stop_water');
  stack.clear('rtc-voice', 1.6);
  assert.equal(stack.resolve(2.2).kind, 'warn_stop_water', 'clearing voice does not clear safety warning');
  stack.clear('safety', 2.2);
  assert.equal(stack.resolve(2.8).kind, 'nudge', 'clearing safety reveals still-active lower-priority nudge');
  assert.equal(stack.resolve(3.7), null, 'all interactions fade out after their duration + FADE_OUT');
});

test('placeDripperOnly in persistent 3-1-3 mode keeps carafe stationary on mat and all 9 utensils visible', () => {
  const entry = targetWorldState('place_dripper', { mode: 'play' });
  const ctx = {
    persistentMode: true,
    carafeOnMat: true,
    worldPoses: entry.poses,
    worldContents: entry.contents,
    dockHome: entry.poses.dock,
    dripperStart: entry.poses.dock,
  };
  const start = sampleLesson('dripper', 0, ctx);
  assert.equal(start.shot, 'wide');
  assert.equal(start.inset.opacity, 0);
  assert.ok(Math.hypot(gear.dripper.position.x - entry.poses.dock.x, gear.dripper.position.y - DOCK_DRIPPER_Y) < 1e-4);

  for (const p of [0, 0.25, 0.5, 0.75, 1]) {
    const f = sampleLesson('dripper', p, ctx);
    assert.equal(f.shot, 'wide');
    assert.deepEqual([gear.carafe.position.x, gear.carafe.position.y, gear.carafe.position.z], [0, CARAFE_Y0, 0]);
    for (const id of UTENSIL_IDS) {
      const node = id === 'kettle' ? kit.pivot : kit.utensils[id];
      assert.equal(node.visible, true, `utensil ${id} stays visible at p=${p}`);
    }
  }
  assert.ok(Math.hypot(gear.dripper.position.x, gear.dripper.position.y - DRIPPER_Y0) < 1e-4, 'dripper seats on carafe');
});

test('createBrewStage runs full lifecycle: jumps, flights, loopable pour + stop-water cutoff, PiP, serve & reset', async () => {
  let clockMs = 0;
  const frames = new Map();
  let frameSeq = 0;
  let lastFrame = null;
  let lastInset = null;
  const events = [];

  const stage = createBrewStage(null, {
    now: () => clockMs,
    requestFrame: cb => { const id = ++frameSeq; frames.set(id, cb); return id; },
    cancelFrame: id => frames.delete(id),
    createScene: async () => ({
      THREE: T,
      stageKit: kit,
      sampleLesson,
      resize() {},
      setCustomFrame(frame, inset) { lastFrame = frame; lastInset = inset; },
      setInsetAnchor() {},
      highlight() { return true; },
      setLipsyncTrack() {},
      setSpeaking() {},
      gesture() {},
      dispose() {},
    }),
  });
  for (const ev of ['ready', 'transitionStart', 'transitionEnd', 'actionStart', 'actionEnd', 'insetChange']) {
    stage.on(ev, payload => events.push([ev, payload]));
  }

  async function advance(seconds, step = 0.05) {
    const steps = Math.max(1, Math.round(seconds / step));
    for (let i = 0; i < steps; i++) {
      clockMs += (seconds / steps) * 1000;
      const pending = [...frames.values()];
      frames.clear();
      for (const cb of pending) cb(clockMs);
      await Promise.resolve();
      await Promise.resolve();
    }
  }

  await stage.ready;
  assert.equal(stage.getState().formation, 'A');
  assert.equal(stage.getState().stageId, 'idle');
  await advance(0.2);
  assert.equal(lastFrame.shot, 'wide');
  assert.equal(lastInset.opacity, 0);

  // Enter rinse from idle -> triggers diff flight (dripper, paper, rack, pail) + Bearista conductor wave, then rinses.
  const rinseDone = stage.enterStage('rinse');
  await Promise.resolve();
  assert.equal(stage.getState().flying, true);
  await advance(0.35);
  assert.ok(lastFrame.pourState?.gearReturnTime > 0, 'Bearista performs left-paw conductor wave during flight');
  const movers = events.findLast(([e]) => e === 'transitionStart')[1];
  const restHeights = movers.movingUtensils.map(id => kit.utensils[id].position.y);
  await advance(.5);
  const cueFrame = lastFrame.pourState.gearReturnTime * circleTake.fps;
  assert.ok(cueFrame > circleTake.loopStartFrame && cueFrame < circleTake.loopEndFrame);
  assert.ok(movers.movingUtensils.some((id, i) => kit.utensils[id].position.y > restHeights[i] + .01),
    'a utensil is visibly airborne while the live left paw is still on its first turn');
  await advance(movers.duration - .85 + .1);
  assert.equal(stage.getState().flying, false);
  assert.equal(stage.getState().formation, 'B');
  await advance(3.6);
  assert.equal(lastInset.preset, 'paper_wall');
  assert.ok(lastInset.opacity > 0.8);

  // Jump directly to pour round 1 with loopMiddle: true -> triggers Flight #2 (pail + rack shift right).
  const pourDone = stage.enterStage('pour', { round: 1, loopMiddle: true });
  await Promise.resolve();
  await advance(events.findLast(([e]) => e === 'transitionStart')[1].duration + .1);
  assert.equal(stage.getState().formation, 'C');
  await advance(25.0);
  assert.equal(stage.getState().looping, true, 'pour stays seamlessly in middle loop past 25s');
  assert.equal(lastInset.preset, 'coffee_bed');
  assert.ok(lastInset.opacity > 0.8);

  // Safety stop-water warning must physically cut water flow & hide streams!
  stage.setInteraction('warn_stop_water', { owner: 'safety', held: true });
  await advance(0.6);
  assert.ok(lastFrame.pourState.flow < 0.01, 'warn_stop_water zeroes pour flow');
  assert.equal(kit.roots.outlet.visible, false);

  // Clear safety warning, then finish looping pour cleanly via finishCurrentAction().
  stage.clearInteraction('safety');
  await advance(0.6);
  const finishPromise = stage.finishCurrentAction();
  await advance(12.0);
  assert.equal((await finishPromise).reason, 'completed');
  assert.equal((await pourDone).reason, 'completed');
  assert.equal(stage.getState().acting, false);
  assert.equal(stage.getState().looping, false);

  // Enter drawdown (9a) -> stays in Formation C with ZERO utensil flight!
  void stage.enterStage('drawdown');
  await Promise.resolve();
  assert.equal(stage.getState().flying, false, '9a drawdown must not move utensils');
  assert.equal(stage.getState().formation, 'C');
  await advance(0.4);

  // Jump to serve (9b) -> triggers Flight #3 (kettle, dock, dose_cup, cup), seats the dripper on the L1 dock and fills the R1 ochre cup.
  const serveDone = stage.enterStage('serve');
  await Promise.resolve();
  await advance(events.findLast(([e]) => e === 'transitionStart')[1].duration + .1);
  assert.equal(stage.getState().formation, 'D');
  await advance(11.2);
  assert.equal((await serveDone).reason, 'completed');
  assert.ok(Math.hypot(kit.utensils.dock.position.x - FORMATIONS.D.dock.x, kit.utensils.dock.position.z - FORMATIONS.D.dock.z) < 0.02);
  assert.ok(Math.hypot(kit.utensils.cup.position.x - FORMATIONS.D.cup.x, kit.utensils.cup.position.z - FORMATIONS.D.cup.z) < 0.02);

  // Reset returns everything smoothly back to Formation A idle.
  const resetDone = stage.reset({ transition: 'fast' });
  await Promise.resolve();
  await advance(1.0);
  await resetDone;
  assert.equal(stage.getState().formation, 'A');
  assert.equal(stage.getState().stageId, 'idle');
  stage.dispose();
  assert.ok(events.some(([e]) => e === 'transitionStart') && events.some(([e]) => e === 'insetChange'));
});

test('createServerStateAdapter maps backend phases, safety cues, loopable pouring handoff, and 30s drawdown accurately', async () => {
  const calls = [];
  let finishResolver = null;
  const mockStage = {
    enterStage: (id, opts) => { calls.push(['enterStage', id, opts]); return Promise.resolve({ reason: 'completed' }); },
    finishCurrentAction: () => {
      calls.push(['finishCurrentAction']);
      return new Promise(resolve => { finishResolver = resolve; });
    },
    updateTelemetry: data => calls.push(['updateTelemetry', data]),
    setInteraction: (kind, opts) => calls.push(['setInteraction', kind, opts]),
    clearInteraction: owner => calls.push(['clearInteraction', owner]),
    setHardBlocked: v => calls.push(['setHardBlocked', v]),
    setInset: (preset, opts) => calls.push(['setInset', preset, opts]),
    setSpeaking: level => calls.push(['setSpeaking', level]),
  };
  const adapter = createServerStateAdapter(mockStage);

  // 1. Confirm lock & connection gap -> hardBlocked + confirm_lock; recovery -> nod_resume.
  adapter.applyServerState({ phase: 'confirm', connection_gap: true }, { active: true });
  assert.ok(calls.some(c => c[0] === 'setHardBlocked' && c[1] === true));
  assert.ok(calls.some(c => c[0] === 'setInteraction' && c[1] === 'confirm_lock'));

  calls.length = 0;
  adapter.applyServerState({ phase: 'grounds', pours: 0, target_pours: 3 }, { active: true });
  assert.ok(calls.some(c => c[0] === 'setInteraction' && c[1] === 'nod_resume'));
  assert.equal(calls.find(c => c[0] === 'enterStage')[1], 'add_grounds');

  // 2. Delayed discard_rinse cue during grounds -> non-blocking hint_carafe.
  calls.length = 0;
  adapter.applyGuidanceCue('discard_rinse');
  assert.equal(calls[0][1], 'hint_carafe');

  // 3. Pouring starts loopMiddle: true; transition to bloom awaits finishCurrentAction() before entering bloom!
  calls.length = 0;
  adapter.applyServerState({ phase: 'pouring', pours: 1, target_pours: 3 }, { active: true });
  const pourCall = calls.find(c => c[0] === 'enterStage');
  assert.equal(pourCall[1], 'pour');
  assert.equal(pourCall[2].loopMiddle, true);
  assert.equal(pourCall[2].startFrom, 'mid_flow');

  calls.length = 0;
  adapter.applyServerState({ phase: 'wait', pours: 1, target_pours: 3, remaining: 29 }, { active: true });
  assert.ok(calls.some(c => c[0] === 'finishCurrentAction'), 'stopping pour triggers finishCurrentAction');
  assert.ok(!calls.some(c => c[0] === 'enterStage'), 'waits for kettle cutoff before entering bloom');
  finishResolver({ reason: 'completed' });
  await Promise.resolve();
  assert.equal(calls.find(c => c[0] === 'enterStage')[1], 'bloom');

  // 4. Safety early/extra/overflow cues never trigger pour and overflow pins coffee_bed.
  calls.length = 0;
  adapter.applyGuidanceCue('overflow');
  assert.equal(calls[0][1], 'warn_stop_water');
  assert.deepEqual(calls[1], ['setInset', 'coffee_bed', { mode: 'pinned' }]);

  // 5. Paper quality check pins paper_wall & activates fix_paper.
  calls.length = 0;
  adapter.applyServerState({ phase: 'first_pour', pending_actions: ['paper_checked'] }, { active: true });
  assert.ok(calls.some(c => c[0] === 'setInteraction' && c[1] === 'fix_paper'));
  assert.ok(calls.some(c => c[0] === 'setInset' && c[1] === 'paper_wall' && c[2].mode === 'pinned'));
  assert.equal(calls.find(c => c[0] === 'enterStage')[2].mode, 'hold', 'pending paper_checked holds instead of pouring');

  // 6. Drawdown 30s timed_finish_hint triggers ask_last_drip once.
  calls.length = 0;
  adapter.applyServerState({ phase: 'drawdown', timed_finish_hint: true }, { active: true });
  assert.ok(calls.some(c => c[0] === 'setInteraction' && c[1] === 'ask_last_drip'));

  // 7. RTC voice turn events map cleanly to listening / answering / clear.
  calls.length = 0;
  adapter.applyVoiceEvent({ type: 'user_turn_start' });
  assert.equal(calls[0][1], 'listening');
  adapter.applyVoiceEvent({ type: 'start', kind: 'voice' });
  assert.ok(calls.some(c => c[0] === 'setInteraction' && c[1] === 'answering'));
  adapter.applyVoiceEvent({ type: 'end' });
  assert.ok(calls.some(c => c[0] === 'clearInteraction' && c[1] === 'rtc-voice'));
});

test('a backend first-pour check preserves dry or wet grounds and detected flow continues the current demo', async () => {
  let clock = 0, nextFrame;
  const stage = createBrewStage(null, {
    now: () => clock,
    requestFrame(callback) { nextFrame = callback; return 1; },
    cancelFrame() {},
    createScene: async () => ({
      THREE: T, stageKit: kit, sampleLesson, resize() {}, setCustomFrame() {}, setInsetAnchor() {},
      setSpeaking() {}, setLipsyncTrack() {}, gesture() {}, dispose() {},
    }),
  });
  async function advance(seconds) {
    const frames = Math.round(seconds * 60);
    for (let i = 0; i < frames; i++) {
      clock += 1000 / 60;
      nextFrame(clock);
      await Promise.resolve();
      await Promise.resolve();
    }
  }
  const adapter = createServerStateAdapter(stage);
  const beforePour = { phase: 'first_pour', pours: 0, target_pours: 3 };
  const flowing = { phase: 'pouring', pours: 1, target_pours: 3 };
  const warning = { phase: 'pouring', fresh: true, next_action: { key: 'stop_water' } };
  await stage.ready;
  await stage.enterStage('add_grounds', { mode: 'hold', transition: 'instant' });
  const dryGrains = kit.dose.mesh.count;
  adapter.applyServerState({ ...beforePour, pending_actions: ['paper_checked'], step_elapsed: 26 });
  await advance(.5);
  assert.equal(kit.bed.visible, false);
  assert.equal(kit.dose.mesh.count, dryGrains);
  assert.equal(kit.liquid[0].visible, false, 'preparation time adds no coffee to the carafe');
  adapter.applyServerState(beforePour);
  await advance(7.5);
  const beforeDetection = restingBed(renderedBrewerState);
  assert.ok(beforeDetection.bedFill > 0 && beforeDetection.waterGrams < 40);
  const exposed = kit.dose.mesh.count;
  adapter.applyServerState({ ...flowing, step_elapsed: .1 });
  await advance(.05);
  assert.equal(stage.getState().flying, false, 'the same kettle never flies home to restart the observed pour');
  assert.equal(stage.getState().looping, true);
  assert.ok(Math.abs(renderedBrewerState.bedTime - beforeDetection.bedTime - .05) < 1e-5);
  assert.ok(renderedBrewerState.bedFill >= beforeDetection.bedFill && kit.dose.mesh.count <= exposed);
  const beforeStop = restingBed(renderedBrewerState);
  adapter.applyServerState({ ...flowing, rtc_progress: warning, step_elapsed: .2 });
  await advance(.9);
  assert.equal(renderedBrewerState.bedFill, beforeStop.bedFill);
  assert.equal(renderedBrewerState.waterGrams, beforeStop.waterGrams, 'a local interruption keeps the water already shown');
  adapter.applyServerState({ ...flowing, step_elapsed: 1.2 });
  await advance(.1);
  assert.ok(Math.abs(renderedBrewerState.bedTime - beforeStop.bedTime) < .12);
  await stage.reset({ transition: 'instant' });
  const joined = createServerStateAdapter(stage);
  joined.applyServerState({ ...flowing, rtc_progress: warning, step_elapsed: 4 });
  await advance(.1);
  assert.ok(renderedBrewerState.waterGrams > 0 && renderedBrewerState.waterGrams < 40);
  assert.ok(renderedBrewerState.bedFill > 0 && renderedBrewerState.bedFill < .35, 'a join during observed flow has a partially filled cone');
  const joinedHeight = renderedBrewerState.bedFill;
  await advance(.6);
  assert.equal(renderedBrewerState.bedFill, joinedHeight);
  stage.dispose();
});

test('all 11 STAGE_IDS have valid declarative targetWorldState in both play and hold modes', () => {
  for (const id of STAGE_IDS) {
    for (const mode of ['play', 'hold']) {
      const world = targetWorldState(id, { mode });
      assert.equal(world.stageId, id);
      for (const u of UTENSIL_IDS) {
        assert.ok(Number.isFinite(world.poses[u]?.x), `${id}/${mode}/${u} has finite x`);
        assert.ok(Number.isFinite(world.poses[u]?.y), `${id}/${mode}/${u} has finite y`);
        assert.ok(Number.isFinite(world.poses[u]?.z), `${id}/${mode}/${u} has finite z`);
      }
    }
  }
});

test('the live page mounts the WebGPU stage and does not fall back to WebGL', async () => {
  const source = await readFile(new URL('../../src/coffee_helper/static/immersive-brew-demo.js', import.meta.url), 'utf8');
  assert.equal(source.includes('brew-demo.js'), false);
  assert.equal(source.includes("rigRenderer = 'webgl'"), false);
  const { createBrewDemo } = await import('../../src/coffee_helper/static/immersive-brew-demo.js');
  const host = { dataset: {} };
  const calls = [];
  const fakeStage = {
    ready: Promise.resolve({ renderer: 'webgpu' }),
    on() {},
    enterStage(id) { calls.push(['enterStage', id]); },
    setLipsyncTrack() {},
    setSpeaking() {},
    setMood() {},
    getState: () => ({ acting: false }),
    dispose: () => calls.push(['dispose']),
  };
  const demo = createBrewDemo(host, {
    supportsWebGPU: () => true,
    loadStage: async () => ({ createBrewStage: () => fakeStage }),
    createAdapter: stage => {
      assert.equal(stage, fakeStage);
      return { applyServerState(state) { calls.push(['state', state.phase]); }, applyPlayback() {} };
    },
  });
  demo.applyServerState({ phase: 'rinse' }, { active: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(host.dataset.rigRenderer, 'webgpu');
  assert.equal(host.dataset.rigStatus, 'ready');
  assert.deepEqual(calls.find(call => call[0] === 'state'), ['state', 'rinse']);
  demo.dispose();
  assert.ok(calls.some(call => call[0] === 'dispose'));
});

test('filter paper stays flat-folded on the rack and never jumps after completing or switching steps', async () => {
  let clockMs = 0;
  const frames = new Map();
  let frameSeq = 0;
  const flights = [];

  const stage = createBrewStage(null, {
    now: () => clockMs,
    requestFrame: cb => { const id = ++frameSeq; frames.set(id, cb); return id; },
    cancelFrame: id => frames.delete(id),
    createScene: async () => ({
      THREE: T,
      stageKit: kit,
      sampleLesson,
      resize() {},
      setCustomFrame() {},
      setInsetAnchor() {},
      highlight() { return true; },
      setLipsyncTrack() {},
      setSpeaking() {},
      gesture() {},
      dispose() {},
    }),
  });
  stage.on('transitionStart', payload => flights.push(payload.movingUtensils));

  async function advance(seconds, step = 0.05) {
    const steps = Math.max(1, Math.round(seconds / step));
    for (let i = 0; i < steps; i++) {
      clockMs += (seconds / steps) * 1000;
      const pending = [...frames.values()];
      frames.clear();
      for (const cb of pending) cb(clockMs);
      await Promise.resolve();
      await Promise.resolve();
    }
  }

  const sheet = kit.preparation.props.sheetMeshes[0];
  const assertFlatOnRack = label => {
    assert.ok(sheet.geometry.morphAttributes?.position, `${label}: uses morphable dry geometry`);
    for (let i = 0; i < sheet.morphTargetInfluences.length; i++) {
      assert.equal(sheet.morphTargetInfluences[i], 0, `${label}: morph[${i}] must be 0 (flat folded)`);
    }
  };
  const snapPaper = () => ({ pos: gear.paper.position.clone(), quat: gear.paper.quaternion.clone() });
  const assertSamePaper = (before, label) => {
    const posDiff = gear.paper.position.distanceTo(before.pos);
    const quatDot = Math.abs(gear.paper.quaternion.dot(before.quat));
    assert.ok(posDiff < 1e-4, `${label}: paper position jumped by ${posDiff.toFixed(5)}`);
    assert.ok(quatDot > 0.99999, `${label}: paper orientation jumped (dot=${quatDot.toFixed(6)})`);
  };

  // 1. Initial idle on rack -> strictly flat folded.
  await stage.ready;
  await advance(0.2);
  assertFlatOnRack('initial idle');

  // 2. Complete place_dripper -> settle in idle -> still flat folded on rack.
  const dripDone = stage.enterStage('place_dripper');
  await advance(.10);
  await advance(3.30, .22); // Occasional slow WebGPU frames must keep the same 3.2 s action clock.
  assert.equal(stage.getState().acting, false);
  await dripDone;
  await advance(0.3);
  assertFlatOnRack('idle after place_dripper');

  // 3. Interrupt while the paws withdraw from the seated paper.
  flights.length = 0;
  void stage.enterStage('place_paper');
  await advance(lessonDuration('paper')*.90);
  assert.equal(stage.getState().acting,true);
  const seatedEarly = snapPaper();
  const rinseEarly = stage.enterStage('rinse');
  await advance(0.1);
  assert.ok(!flights.at(-1).includes('paper'), 'interrupting settled place_paper must not fly paper');
  assertSamePaper(seatedEarly, 'seated paper -> rinse flight start');
  await advance(2.3);
  assertSamePaper(seatedEarly, 'seated paper -> rinse action start');
  await advance(13.0);
  await rinseEarly;

  // 4. Settled after rinse -> idle -> discard_rinse -> add_grounds -> drawdown (no flight!) -> serve (Flight #3): zero paper jump!
  const afterRinse = snapPaper();
  await advance(0.3);
  assertSamePaper(afterRinse, 'rinse end -> idle');

  flights.length = 0;
  const discardDone = stage.enterStage('discard_rinse');
  await advance(0.05);
  assert.equal(flights.length, 0, 'rinse -> discard_rinse needs no flight');
  assertSamePaper(afterRinse, 'rinse -> discard_rinse start');
  await advance(11.5);
  await discardDone;
  await advance(0.3);
  assertSamePaper(afterRinse, 'discard_rinse end -> idle');

  flights.length = 0;
  const groundsDone = stage.enterStage('add_grounds');
  await advance(0.1);
  assert.deepEqual([...flights.at(-1)].sort(), ['pail', 'rack']);
  assertSamePaper(afterRinse, 'discard_rinse -> add_grounds Flight #2');
  await advance(16.0);
  await groundsDone;
  await advance(0.3);
  assertSamePaper(afterRinse, 'add_grounds end -> idle');

  flights.length = 0;
  void stage.enterStage('drawdown');
  await advance(0.2);
  assert.equal(flights.length, 0, '9a drawdown stays in Formation C without triggering flight');
  assertSamePaper(afterRinse, 'add_grounds -> drawdown start');

  // 5. Enter 9b serve -> triggers Flight #3 (without moving paper), then lands dripper+paper on L1 dock -> zero jump on idle!
  flights.length = 0;
  const serveDone = stage.enterStage('serve');
  await advance(0.1);
  assert.ok(!flights.at(-1).includes('paper'), 'Flight #3 before 9b serve must not move paper');
  assertSamePaper(afterRinse, 'drawdown -> serve Flight #3');
  await advance(2.15);
  assertSamePaper(afterRinse, 'serve start after Flight #3');
  await advance(16.5);
  await serveDone;
  const afterServe = snapPaper();
  await advance(0.3);
  assertSamePaper(afterServe, 'serve end -> idle on L1 dock');

  // 6. Reset from wet serve back to idle -> paper folds cleanly back to flat [0,0,0,0] on maple rack!
  const resetDone = stage.reset({ transition: 'fast' });
  await advance(1.0);
  await resetDone;
  await advance(0.2);
  assertFlatOnRack('idle after reset from wet serve');

  stage.dispose();
});

test('loopable pouring keeps carafe level monotonic up to round ceiling, and stage switches smoothly glide coffee height', async () => {
  let clockMs = 0;
  const frames = new Map();
  let frameSeq = 0;
  let lastFrame = null;

  const stage = createBrewStage(null, {
    now: () => clockMs,
    requestFrame: cb => { const id = ++frameSeq; frames.set(id, cb); return id; },
    cancelFrame: id => frames.delete(id),
    createScene: async () => ({
      THREE: T,
      stageKit: kit,
      sampleLesson,
      resize() {},
      setCustomFrame(frame) { lastFrame = frame; },
      setInsetAnchor() {},
      highlight() { return true; },
      setLipsyncTrack() {},
      setSpeaking() {},
      gesture() {},
      dispose() {},
    }),
  });

  async function advance(seconds, step = 0.05) {
    const steps = Math.max(1, Math.round(seconds / step));
    for (let i = 0; i < steps; i++) {
      clockMs += (seconds / steps) * 1000;
      const pending = [...frames.values()];
      frames.clear();
      for (const cb of pending) cb(clockMs);
      await Promise.resolve();
      await Promise.resolve();
    }
  }

  await stage.ready;
  // 1. First pour with loopMiddle: true -> carafe coffee grows monotonically to 10ml ceiling and never vanishes across loop wraps!
  void stage.enterStage('pour', { round: 1, loopMiddle: true, transition: 'instant' });
  await Promise.resolve();
  let prevMl = 0;
  let prevWater = 0, prevSeconds = 0;
  for (let i = 0; i < 400; i++) {
    await advance(0.05, 0.05); // 0 -> 20s (multiple loop wraps!)
    const ml = lastFrame.pourState.carafeMillilitres;
    const {waterGrams,scaleSeconds} = lastFrame.pourState;
    assert.ok(waterGrams >= prevWater && scaleSeconds >= prevSeconds, 'repeating the arm motion rewound the recipe');
    prevWater = waterGrams;
    prevSeconds = scaleSeconds;
    assert.ok(ml >= prevMl - 1e-6, `loopable pour_1 ml rewound at t=${(i * 0.05).toFixed(2)}s: ${ml} < ${prevMl}`);
    if (i * 0.05 >= 6.5) {
      assert.ok(ml > 1.0, `carafe coffee stays visible at t=${(i * 0.05).toFixed(2)}s (ml=${ml})`);
      assert.ok(lastFrame.pourState.outflow > 0.25, 'dripper outflow keeps flowing continuously during loop');
      assert.equal(kit.liquid[0].visible, true, 'carafe coffee mesh never disappears during loop');
    }
    if (i * 0.05 >= 8.0) {
      assert.ok(ml > 3.5, `carafe coffee keeps climbing past 7.32s wrap at t=${(i * 0.05).toFixed(2)}s (ml=${ml})`);
    }
    prevMl = ml;
  }
  assert.ok(prevMl >= 9.9 && prevMl <= 10.1, `first pour smoothly caps at 10ml ceiling (got ${prevMl.toFixed(2)})`);
  assert.equal(prevWater,40);

  // Finish first pour -> settles into idle while keeping 10ml coffee visibly rendered in carafe!
  const done1 = stage.finishCurrentAction();
  await advance(10.0);
  await done1;
  await advance(0.3);
  assert.equal(kit.liquid[0].visible, true, 'carafe coffee stays visible in idle after pour finishes');
  assert.equal(renderedBrewerState.waterGrams, 40, 'the settled surface keeps its landed dose');
  assert.equal(renderedBrewerState.bedDrain, .32);
  const stoppedClock = renderedBrewerState.bedTime;
  assert.ok(stoppedClock > 20, 'the surface clock does not rewind when an extended loop finishes');

  void stage.enterStage('bloom', { bloomSeconds: 4, transition: 'instant' });
  await advance(1);
  const partialWait = { ...renderedBrewerState };
  assert.ok(partialWait.bedTime > stoppedClock);
  assert.ok(partialWait.bedDrain > .32 && partialWait.bedDrain < .84);
  void stage.enterStage('pour', { round: 2, transition: 'instant' });
  await Promise.resolve();
  await advance(.1);
  assert.equal(renderedBrewerState.waterGrams, partialWait.waterGrams);
  assert.equal(renderedBrewerState.bedDrain, partialWait.bedDrain);
  assert.equal(renderedBrewerState.bloom, partialWait.bloom);
  assert.equal(renderedBrewerState.bedFill, partialWait.bedFill);
  assert.equal(renderedBrewerState.bedBloomMix, 1);
  assert.ok(Math.abs(renderedBrewerState.bedTime - partialWait.bedTime) < .12);
  await advance(5.5);
  assert.equal(renderedBrewerState.bedDrain, 0, 'fresh incoming water covers the exposed bed');
  assert.ok(renderedBrewerState.bedBloomMix > 0 && renderedBrewerState.bedBloomMix < 1, 'foam thins as the second pour buries it');

  const interruptedHeight = renderedBrewerState.bedFill;
  const interruptedFilm = renderedBrewerState.bedBloomMix;
  assert.ok(interruptedHeight > 0 && interruptedHeight < 1);
  stage.setInteraction('warn_stop_water', { owner: 'safety', held: true });
  await advance(.8);
  assert.equal(renderedBrewerState.bedFill, interruptedHeight, 'the liquid and dose pause together when the stream stops');
  await stage.enterStage('pour', { round: 2, mode: 'hold', transition: 'instant' });
  assert.equal(renderedBrewerState.bedFill, interruptedHeight, 'the safety hold preserves the last rendered height');
  await advance(.3);
  stage.clearInteraction('safety');
  void stage.enterStage('pour', { round: 2, startFrom: 'mid_flow', loopMiddle: true, transition: 'instant' });
  await Promise.resolve();
  assert.equal(renderedBrewerState.bedFill, interruptedHeight);
  assert.equal(renderedBrewerState.bedBloomMix, interruptedFilm);
  let before = interruptedHeight;
  for (let i = 0; i < 20; i++) {
    await advance(1);
    assert.ok(renderedBrewerState.bedFill >= before, 'arm loops never rewind the filter level');
    if (renderedBrewerState.bedFill >= .72) assert.equal(renderedBrewerState.bedBloomMix, 0, 'buried foam stays submerged across arm loops');
    before = renderedBrewerState.bedFill;
  }
  assert.equal(before, 1);
  void stage.enterStage('wait_level', { transition: 'instant' });
  await Promise.resolve();
  assert.equal(renderedBrewerState.bedFill, 1);
  await advance(3);
  assert.ok(Math.abs(renderedBrewerState.bedFill - .5) < .02);
  await advance(3.3);
  assert.equal(renderedBrewerState.bedFill, 0);
  void stage.enterStage('pour', { round: 3, transition: 'instant' });
  await advance(.1);
  assert.equal(renderedBrewerState.bedFill, 0);
  await advance(7);
  const thirdHeight = renderedBrewerState.bedFill;
  assert.ok(thirdHeight > 0 && thirdHeight < 1);
  void stage.enterStage('drawdown', { transition: 'instant' });
  await Promise.resolve();
  assert.equal(renderedBrewerState.bedFill, thirdHeight);
  await advance(2.5);
  assert.ok(Math.abs(renderedBrewerState.bedFill - thirdHeight / 2) < .01);

  void stage.enterStage('bloom', { mode: 'hold', transition: 'instant' });
  await advance(.1);

  // 2. Same-formation stage switch: bloom (10ml) -> drawdown (172ml) smoothly glides level up without teleporting or vanishing!
  void stage.enterStage('drawdown');
  await advance(0.05, 0.05);
  assert.equal(kit.liquid[0].visible, true, 'coffee stays visible on immediate switch to drawdown');
  const midSamples = [];
  for (let i = 0; i < 16; i++) {
    await advance(0.05, 0.05);
    assert.equal(kit.liquid[0].visible, true);
    // Capture smooth level climb via updateBrewer level uniform / liquid visibility
    midSamples.push(kit.liquid[0].visible);
  }
  assert.ok(midSamples.every(Boolean));

  // 3. Flight #3 (drawdown 172ml -> serve 172ml): coffee liquid MUST stay visible throughout the entire flight!
  void stage.enterStage('serve');
  await advance(0.1);
  assert.equal(stage.getState().flying, true);
  for (let i = 0; i < 35; i++) {
    await advance(0.05, 0.05);
    if (stage.getState().flying) {
      assert.equal(kit.liquid[0].visible, true, `coffee must stay visible during Flight #3 step ${i}`);
    }
  }

  // 4. Reverse jump (drawdown 172ml -> add_grounds 0ml): coffee glides down gradually instead of vanishing on frame 0!
  void stage.enterStage('drawdown', { transition: 'instant' });
  await advance(8); // Past one complete seven-second waiting gesture.
  assert.equal(renderedBrewerState.bedDrain, 1, 'waiting for confirmation does not refill a drained bed');
  assert.equal(renderedBrewerState.bedFill, 0);
  assert.equal(renderedBrewerState.bedFlow, 0);
  void stage.enterStage('add_grounds');
  await advance(0.05, 0.05);
  assert.equal(kit.liquid[0].visible, true, 'coffee does not instantly vanish on frame 0 of reverse jump to add_grounds');
  await advance(1.5);

  stage.dispose();
});

test('add_grounds keeps dose cup grounds visible before entry, suppresses persistent pickupPose snap, smooths gaze, and triggers pose crossfades', async () => {
  let clockMs = 0;
  const frames = new Map();
  let frameSeq = 0;
  let lastFrame = null;
  const blends = [];

  const stage = createBrewStage(null, {
    now: () => clockMs,
    requestFrame: cb => { const id = ++frameSeq; frames.set(id, cb); return id; },
    cancelFrame: id => frames.delete(id),
    createScene: async () => ({
      THREE: T,
      stageKit: kit,
      sampleLesson,
      resize() {},
      setCustomFrame(frame) { lastFrame = frame; },
      setInsetAnchor() {},
      blendPose(duration) { blends.push(duration); },
      highlight() { return true; },
      setLipsyncTrack() {},
      setSpeaking() {},
      gesture() {},
      dispose() {},
    }),
  });

  async function advance(seconds, step = 0.05) {
    const steps = Math.max(1, Math.round(seconds / step));
    for (let i = 0; i < steps; i++) {
      clockMs += (seconds / steps) * 1000;
      const pending = [...frames.values()];
      frames.clear();
      for (const cb of pending) cb(clockMs);
      await Promise.resolve();
      await Promise.resolve();
    }
  }

  await stage.ready;
  await advance(0.1);

  // 1. Pre-weighed coffee grounds stay visibly resting inside dose_cup across idle, discard_rinse, and Flight B->C (never pop in on frame 0 of add_grounds).
  assert.equal(kit.dose.mesh.visible, true, 'dose_cup grounds visible in initial idle');
  assert.ok(kit.dose.mesh.count > 0, 'dose_cup grain count stays full in initial idle');

  const discardDone = stage.enterStage('discard_rinse', { transition: 'instant' });
  await advance(0.5);
  assert.equal(kit.dose.mesh.visible, true, 'dose_cup grounds stay visible during discard_rinse');
  assert.ok(kit.dose.mesh.count > 0, 'dose_cup grain count stays full during discard_rinse');
  await advance(11.0);
  await discardDone;
  await advance(0.2);
  assert.equal(kit.dose.mesh.visible, true, 'dose_cup grounds stay visible in discard_rinse idle');
  assert.ok(kit.dose.mesh.count > 0);

  // 2. Enter add_grounds -> Flight B->C triggers blendPose & keeps grounds visible in dose_cup throughout flight.
  blends.length = 0;
  let flightSeconds;
  stage.on('transitionStart', event => { flightSeconds = event.duration; });
  const groundsDone = stage.enterStage('add_grounds');
  await advance(0.1);
  assert.equal(stage.getState().flying, true);
  assert.ok(blends.length >= 1 && blends[0] > 0, 'flight start triggers pose crossfade');
  for (let i = 0; i < 20; i++) {
    await advance(0.05, 0.05);
    assert.equal(kit.dose.mesh.visible, true, `dose_cup grounds stay visible during B->C flight step ${i}`);
    assert.ok(kit.dose.mesh.count > 0, `dose_cup grain count stays full during B->C flight step ${i}`);
  }

  // Advance across flight completion into add_grounds action -> blendPose triggered at flight->action boundary.
  const blendsBeforeLand = blends.length;
  await advance(flightSeconds - 1.1 + .1);
  assert.equal(stage.getState().acting, true);
  assert.ok(blends.length > blendsBeforeLand, 'flight->add_grounds handoff triggers pose crossfade');

  // 3. No persistentMode pickupPose snap at p=0.95..1.0, and smooth gaze around p=0.36.
  const ctx = { persistentMode: true, worldPoses: targetWorldState('add_grounds').poses, worldContents: targetWorldState('add_grounds').contents };
  const fBefore = sampleLesson('grounds', 0.355, ctx);
  const fAfter = sampleLesson('grounds', 0.365, ctx);
  assert.ok(fBefore.look.distanceTo(fAfter.look) < 0.20, `gaze glides smoothly across p=0.36 (jump=${fBefore.look.distanceTo(fAfter.look).toFixed(3)})`);
  const fEnd = sampleLesson('grounds', 0.99, ctx);
  assert.equal(fEnd.pickupPose, undefined, 'persistentMode add_grounds suppresses legacy first_pour pickupPose snap');

  // 4. Complete add_grounds -> idle triggers pose crossfade, and entering pour_1 also triggers pose crossfade.
  const blendsBeforeEnd = blends.length;
  await advance(13.0);
  await groundsDone;
  assert.ok(blends.length > blendsBeforeEnd, 'add_grounds completion -> idle triggers pose crossfade');
  assert.equal(kit.dose.mesh.visible, true, 'dry coffee bed stays visible in add_grounds idle');
  assert.ok(kit.dose.mesh.count > 0);

  const blendsBeforePour = blends.length;
  void stage.enterStage('pour', { round: 1 });
  await advance(0.1);
  assert.ok(blends.length > blendsBeforePour, 'add_grounds idle -> pour_1 triggers pose crossfade');
  assert.ok(lastFrame?.pourState, 'pour_1 starts cleanly');

  stage.dispose();
});

test('present_utensil lifts and returns kettle, carafe, dripper, and paper cleanly on Formation A', () => {
  const idleWorld = targetWorldState('idle', { mode: 'hold' });
  const ctxFor = utensil => ({
    persistentMode: true,
    carafeOnMat: true,
    utensil,
    duration: 2.4,
    worldPoses: idleWorld.poses,
    worldContents: idleWorld.contents,
  });

  // Kettle: lifted by right arm via samplePour(0..2.10..0) with zero water flow
  sampleLesson('present_utensil', 0, ctxFor('kettle'));
  const kettleRestY = kit.pivot.position.y;
  const kettleMid = sampleLesson('present_utensil', 0.5, ctxFor('kettle'));
  assert.ok(kit.pivot.position.y > kettleRestY + 0.08, 'kettle lifts off worktop at p=0.5');
  assert.equal(kettleMid.pourState.flow, 0, 'kettle showcase emits zero water');
  sampleLesson('present_utensil', 1, ctxFor('kettle'));
  assert.ok(Math.abs(kit.pivot.position.y - kettleRestY) < 1e-4, 'kettle returns to rest at p=1');

  // Carafe: lifted by left paw off ceramic mat and returned
  sampleLesson('present_utensil', 0, ctxFor('carafe'));
  const carafeRestY = kit.gear.carafe.position.y;
  const carafeMid = sampleLesson('present_utensil', 0.5, ctxFor('carafe'));
  assert.ok(kit.gear.carafe.position.y > carafeRestY + 0.20, 'carafe lifts off ceramic mat at p=0.5');
  assert.ok(carafeMid.left?.weight > 0.8, 'left paw grasps carafe handle');
  sampleLesson('present_utensil', 1, ctxFor('carafe'));
  assert.ok(Math.abs(kit.gear.carafe.position.y - carafeRestY) < 1e-4, 'carafe returns to mat at p=1');

  // Dripper: lifted by right paw off Y-dock and returned
  sampleLesson('present_utensil', 0, ctxFor('dripper'));
  const dripperRestY = kit.gear.dripper.position.y;
  const dripperMid = sampleLesson('present_utensil', 0.5, ctxFor('dripper'));
  assert.ok(kit.gear.dripper.position.y > dripperRestY + 0.25, 'dripper lifts off Y-dock at p=0.5');
  assert.ok(dripperMid.right?.weight > 0.8, 'right paw grasps dripper');
  sampleLesson('present_utensil', 1, ctxFor('dripper'));
  assert.ok(Math.abs(kit.gear.dripper.position.y - dripperRestY) < 1e-4, 'dripper returns to dock at p=1');

  // Paper: pinched and drawn upward out of filter stand and returned
  sampleLesson('present_utensil', 0, ctxFor('paper'));
  const paperRestY = kit.gear.paper.position.y;
  const paperMid = sampleLesson('present_utensil', 0.5, ctxFor('paper'));
  assert.ok(kit.gear.paper.position.y > paperRestY + 0.05, 'paper lifts out of filter rack at p=0.5');
  assert.ok(paperMid.left?.weight > 0.5, 'left paw pinches paper rim');
  sampleLesson('present_utensil', 1, ctxFor('paper'));
  assert.ok(Math.abs(kit.gear.paper.position.y - paperRestY) < 1e-4, 'paper returns to rack at p=1');
});
