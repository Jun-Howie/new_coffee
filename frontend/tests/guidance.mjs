import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { register } from 'node:module';
import { test } from 'node:test';
import * as T from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { embeddedImages } from '../src/stage-webgpu/bear/embedded-images.js';
import { placeBearista } from '../src/stage-webgpu/bear/first-pour-pose.js';
import { FACE_TO_FACE_VIEW } from '../src/stage-webgpu/scene/brew-layout.js';
import { createGuidance, GUIDANCE_DURATION } from '../src/stage-webgpu/scene/guidance.js';
import { extractionDuration } from '../src/stage-webgpu/scene/extraction.js';
import { pausePoint } from '../../src/coffee_helper/static/teaching-pause.js';

register('data:text/javascript,' + encodeURIComponent(`
  export async function load(url, context, next) {
    if (!url.endsWith('?url')) return next(url, context);
    return {format:'module', source:'export default '+JSON.stringify(url.slice(0,-4)), shortCircuit:true};
  }`));
globalThis.createImageBitmap = async () => ({close() {}});
globalThis.fetch = async url => new Response(await readFile(new URL(url)));

test('a question during service waits for the stream to end on the current lesson clock', () => {
  for (const context of [{phase:'done'}, {preview:true}]) {
    const wait = context.preview ? 5 : 0;
    const duration = extractionDuration('drawdown',context);
    const at = seconds => (wait + seconds) / duration;
    assert.equal(pausePoint('drawdown',at(7.8),context),at(9.55));
    assert.equal(pausePoint('drawdown',at(10.25),context),at(10.25));
    assert.equal(pausePoint('drawdown',1,context),1);
  }
});
const { loadGeometry } = await import('../src/stage-webgpu/scene/geometry.js');
const { installBrewGear } = await import('../src/stage-webgpu/scene/gear.js');
const roots = await loadGeometry(T);
const gear = await installBrewGear(T, roots, {materialLibrary:{fromMaterial:mat => mat.clone()}});
for (const root of Object.values(roots)) root.updateMatrixWorld(true);
const bed = roots.brewer.getObjectByName('Blooming wet coffee bed');
const sample = createGuidance(T, {gear, bed});
const base = {look:new T.Vector3(0, 1.4, 0), label:'保持当前操作', shot:'bed', beat:0};
const hold = {point:new T.Vector3(.58, 1.16, -.34), weight:1};

test('face-to-face and guidance put the lens opposite the neutral VRM eyes', async () => {
  const bytes = await readFile(new URL('../src/stage-webgpu/assets/bearista.vrm', import.meta.url));
  const loader = new GLTFLoader().register(embeddedImages([]));
  const {scene, parser} = await loader.parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '');
  placeBearista(scene);
  scene.updateMatrixWorld(true);
  const [left, right, nose] = await Promise.all(['Bear_Eye.L', 'Bear_Eye.R', 'Bear_Nose'].map(async name => {
    const mesh = await parser.getDependency('node', parser.json.nodes.findIndex(node => node.name === name));
    return new T.Box3().setFromObject(mesh, true).getCenter(new T.Vector3());
  }));
  const midpoint = left.clone().lerp(right, .5);
  const guidance = sample(base, {kind:'pause', time:3, conversation:true});
  for (const [focus, offset] of [
    [new T.Vector3(...FACE_TO_FACE_VIEW.target), new T.Vector3(...FACE_TO_FACE_VIEW.offset)],
    [guidance.focus, guidance.cameraOffset],
  ]) {
    const camera = new T.PerspectiveCamera();
    camera.position.copy(focus).add(offset);
    camera.lookAt(focus);
    camera.updateMatrixWorld(true);
    assert.ok(Math.abs(camera.position.y - midpoint.y) < .015, 'eye-level lens');
    assert.ok(camera.position.z > nose.z && nose.z > midpoint.z, 'lens in front of the nose');
    const l = left.clone().project(camera), r = right.clone().project(camera);
    assert.ok(Math.abs(l.x + r.x) < 1e-5 && Math.abs(l.y - r.y) < 1e-5, 'eyes centred and level');
    assert.ok(Math.abs(nose.clone().project(camera).x) < 1e-5, 'nose on camera centreline');
  }
});

test('all guidance cues play once, can be sought, and leave the brewer still', () => {
  for (const kind of ['paper','assembly','view','pause','water','bloom','level','drip','answer']) {
    const frame = time => sample(base, {kind, step:'rinse', time});
    const frozen = [gear.carafe, gear.dripper, gear.paper, gear.kettle].map(o => o.matrix.toArray());
    const poses = [0, 1.4, 3, 4.8].map(frame);
    assert.deepEqual(poses.map(p => p.beat), [0, 1, 2, 3]);
    for (const p of poses) {
      assert.equal(p.shot, 'work');
      assert.ok(p.focus.equals(poses[0].focus) && p.cameraOffset.equals(poses[0].cameraOffset));
      assert.ok(p.label.includes(base.label));
    }
    const open = poses[2].left || poses[2].right;
    assert.ok(open.free && open.weight === 1 && open.point.distanceTo(poses[2].guidanceTarget) > .3);
    assert.deepEqual(frame(GUIDANCE_DURATION + 15), frame(GUIDANCE_DURATION));
    assert.deepEqual(frame(3), poses[2]);
    assert.deepEqual([gear.carafe, gear.dripper, gear.paper, gear.kettle].map(o => o.matrix.toArray()), frozen);
  }
});

test('the gesture reserves the kettle hand, keeps occupied paws, and fades back to the base', () => {
  const cue = {kind:'answer', step:'first_pour', time:3};
  const pour = {contact:1};
  const duringPour = sample({...base, pourState:pour}, cue);
  assert.equal(duringPour.pourState, pour);
  assert.ok(duringPour.left.free && !duringPour.right);
  const rightOnly = sample({...base, left:hold}, cue);
  assert.equal(rightOnly.left, hold);
  assert.ok(rightOnly.right.free);
  const both = sample({...base, left:hold, right:hold}, cue);
  assert.equal(both.left, hold);
  assert.equal(both.right, hold);
  const off = sample(base, {...cue, mix:0});
  assert.equal(off.look, base.look);
  assert.equal(off.shot, base.shot);
  assert.ok(!off.left && !off.right);
  const listening = {kind:'pause', time:3, mix:1};
  const previous = sample({...base, right:hold}, listening);
  const next = sample({...base, right:hold}, {...cue, time:0, from:listening});
  assert.deepEqual(next.left, previous.left);
  assert.equal(next.right, hold);
  assert.ok(next.look.equals(previous.look));
});

test('conversation looks up before the arm rises and keeps moving through an explanation', () => {
  const held = {...base, right:hold};
  const pose = (kind, time, options = {}) => sample(held, {kind, time, conversation:true, ...options});
  const eyes = pose('answer', .25), shoulder = pose('answer', .55);
  assert.ok(eyes.look.distanceTo(base.look) > .01);
  assert.equal(eyes.posture.shoulderSweep, 0);
  assert.ok(shoulder.posture.shoulderSweep > .015 && !shoulder.left);
  const indicating = pose('answer', 2.35), explained = pose('answer', 3.28);
  assert.equal(indicating.right, hold);
  assert.ok(explained.left.point.distanceTo(indicating.left.point) > .09);
  assert.ok(explained.left.weight < .8 && explained.left.weight > .6);
  const listening = pose('pause', 2.35);
  assert.ok(listening.left.weight < indicating.left.weight);
  assert.ok(listening.left.palmNormal.angleTo(explained.left.palmNormal) > .05);
  assert.equal(pose('answer', 5.2).right, hold);
  assert.equal(pose('answer', GUIDANCE_DURATION).left, undefined);
  for (const kind of ['answer','pause']) {
    for (const time of [0,.55,2.35,4.25,5.75,GUIDANCE_DURATION]) {
      assert.deepEqual(pose(kind,time), pose(kind,time,{sustained:true}));
    }
    const after = pose(kind,10.7,{sustained:true}), later = pose(kind,12.1,{sustained:true});
    assert.ok(Math.abs(later.posture.breath - after.posture.breath) > .004);
    assert.ok(later.left.weight < .17 && later.left.weight > 0);
    assert.deepEqual(later, pose(kind,12.1,{sustained:true}));
  }
  assert.equal(sample(held,{kind:'paper',time:2.5}).posture, undefined);
});

test('a reply carries an already raised listening paw across the speaker change', () => {
  const held = {...base, pourState:{contact:1}};
  const listening = {kind:'pause', time:2.6, conversation:true, sustained:true};
  const start = sample(held,listening);
  const reply = time => sample(held,{kind:'answer', time, conversation:true, from:listening});
  assert.deepEqual(reply(0).left, start.left);
  assert.deepEqual(reply(0).posture, start.posture);
  assert.ok(reply(0).look.equals(start.look));
  for (const t of [.2,.55,.9,1.35,1.68]) {
    const next = reply(t);
    assert.equal(next.pourState, held.pourState);
    assert.ok(next.left.weight > .28);
  }
  const middle = {kind:'answer', time:.2, conversation:true, from:listening};
  const interrupted = sample(held,middle);
  const back = sample(held,{kind:'pause', time:0, conversation:true, from:middle});
  assert.deepEqual(back.left, interrupted.left);
  assert.deepEqual(back.posture, interrupted.posture);
  assert.ok(back.look.equals(interrupted.look));
});

test('a rinse drop lands while teaching and the original frame can be resumed', async () => {
  const { createExtraction } = await import('../src/stage-webgpu/scene/extraction.js');
  const extras = new T.Group();
  const extract = createExtraction(T, {roots, gear, bed, extras, liquid:[],
    updateMotion() {}, setPaperWet() {}});
  const drops = extras.getObjectByName('Drops from filter outlet');
  const visible = () => drops.children.filter(m => m.visible).map(m => m.position.y);
  const progress = 3.75 / 12.5; // the first drop leaves at 3.72 s
  extract('rinse', progress);
  const original = visible();
  assert.equal(original.length, 1);
  extract('rinse', progress, {instruction:{time:.04, mix:1}});
  assert.ok(visible()[0] < original[0]);
  extract('rinse', progress, {instruction:{time:1.8, mix:1}});
  assert.deepEqual(visible(), []);
  extract('rinse', progress, {instruction:{time:0, holdTime:1.8, mix:1}});
  assert.deepEqual(visible(), []);
  extract('rinse', progress, {instruction:{time:2, mix:0}});
  assert.deepEqual(visible(), original);
});

test('the rinse jet hits the moving paper after a seek or teaching pause', async () => {
  const { createExtraction }=await import('../src/stage-webgpu/scene/extraction.js');
  const { setupMotion }=await import('../src/stage-webgpu/scene/motion.js');
  const extract=createExtraction(T,{roots, gear, bed, extras:new T.Group(), liquid:[],
    updateMotion:setupMotion(T,roots, gear.dripperPool)});
  const sheet=gear.paper.children.find(mesh=>/folded.cone.filter/i.test(mesh.name));
  const pivot=gear.kettle.parent, lip=new T.Vector3();
  const ray=new T.Raycaster(), checkpoints=new Map();
  const times=[3.15,3.85,4.7,5.58,6.64,7.81,8.38];
  for(const t of [...times,...times.toReversed()]) {
    const frame=extract('rinse',t/12.5),point=frame.paperImpact.clone();
    sheet.updateWorldMatrix(true,false);
    ray.ray.origin.set(0,point.y,0);
    ray.ray.direction.copy(point).sub(ray.ray.origin).normalize();
    const hit=ray.intersectObject(sheet)[0];
    assert.ok(hit && hit.point.distanceTo(point)<.001,'the jet must hit the deformed GLB surface');
    pivot.updateWorldMatrix(true,false);
    lip.copy(gear.spoutMouth).applyMatrix4(pivot.matrixWorld);
    assert.ok(Math.abs((lip.y-point.y)-frame.pourState.spoutHeight)<1e-5,'the kettle tracks the actual paper height');
    const held=extract('rinse',t/12.5,{instruction:{time:2,mix:1}});
    assert.ok(point.distanceTo(held.paperImpact)<1e-7,'answering must preserve the wet paper');
    if(checkpoints.has(t))assert.ok(point.distanceTo(checkpoints.get(t))<1e-7,'scrubbing restores the same contact');
    else checkpoints.set(t,point);
  }
});

test('the last filter drops disturb the coffee only after they reach its surface', async () => {
  const { createExtraction, extractionDuration } = await import('../src/stage-webgpu/scene/extraction.js');
  let state;
  const extras=new T.Group();
  const extract=createExtraction(T,{roots,gear,bed,extras,liquid:[],updateBrewer(s){state=s;}});
  const drops=extras.getObjectByName('Drops from filter outlet');
  for(const [step,secondRelease] of [['bloom',.65],['drawdown',.59]]) {
    const time=t=>extract(step,t/extractionDuration(step),{});
    time(0);
    const outlet=roots.outlet.children.find(node=>node.userData.role==='outletThread');
    const distance=outlet.getWorldPosition(new T.Vector3()).y - (gear.carafe.position.y+state.level);
    const fall=Math.sqrt(2*distance/(9.81*gear.carafe.scale.y));
    time(.18+fall-.001);
    assert.ok(drops.children.some(drop=>drop.visible));
    assert.deepEqual(state.tailDropAges,[-1,-1]);
    time(.18+fall+.02);
    assert.ok(!drops.children.some(drop=>drop.visible));
    assert.ok(Math.abs(state.tailDropAges[0]-.02)<1e-8);
    time(secondRelease+fall+.03);
    assert.ok(Math.abs(state.tailDropAges[0]-.03)<1e-8);
    assert.ok(Math.abs(state.tailDropAges[1]-(secondRelease-.18+.03))<1e-8);
    time(6.4);
    assert.deepEqual(state.tailDropAges,[-1,-1]);
    time(.18+fall-.001);
    assert.deepEqual(state.tailDropAges,[-1,-1]);
  }
});
