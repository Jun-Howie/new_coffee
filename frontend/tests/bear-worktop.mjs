// Run with node frontend/tests/bear-worktop.mjs. Positions are in stage units.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { register } from 'node:module';
import * as T from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createFirstPourPose, placeBearista } from '../src/stage-webgpu/bear/first-pour-pose.js';
import { createLessonPose } from '../src/stage-webgpu/bear/lesson-pose.js';
import { getPourDuration, getPourTiming, limitPourFlow, samplePour } from '../src/stage-webgpu/scene/first-pour.js';
import { applyLessonPourMotion } from '../src/stage-webgpu/scene/loop-pour-motion.js';
import { LOOP_WINDOWS } from '../src/stage-webgpu/scene/stage-interactions.js';
import { embeddedImages } from '../src/stage-webgpu/bear/embedded-images.js';
import { createSpoutClearance } from './helpers/spout-face.mjs';
import { startTeachingPause, teachingPose } from '../../src/coffee_helper/static/teaching-pause.js';
import { paperPlayTime } from '../../src/coffee_helper/static/paper-timing.js';

// Resolve the same Vite asset imports in Node. Texture pixels never enter skinning.
register('data:text/javascript,' + encodeURIComponent(`
  export async function load(url, context, next) {
    if (!url.endsWith('?url')) return next(url, context);
    return {format:'module', source:'export default '+JSON.stringify(url.slice(0,-4)), shortCircuit:true};
  }`));
globalThis.createImageBitmap = async () => ({close() {}});
globalThis.fetch = async url => new Response(await readFile(new URL(url)));
const { loadGeometry } = await import('../src/stage-webgpu/scene/geometry.js');
const { installBrewGear } = await import('../src/stage-webgpu/scene/gear.js');
const { setupMotion } = await import('../src/stage-webgpu/scene/motion.js');
const { setupBrewer } = await import('../src/stage-webgpu/scene/brewer.js');
const { createLesson, lessonDuration } = await import('../src/stage-webgpu/scene/lesson.js');
const { placeWorktop } = await import('../src/stage-webgpu/scene/studio.js');
const roots = await loadGeometry(T);
const gear = await installBrewGear(T, roots, {materialLibrary: {fromMaterial: mat => mat.clone()}});
const updateKettle = setupMotion(T, roots, gear.dripperPool);
let pivot;
roots.kettle.traverse(node => { if (node.userData.role === 'kettlePivot') pivot = node; });

const table = placeWorktop(roots.studio);
roots.studio.updateMatrixWorld(true);
const solid = new T.Box3().setFromObject(table, true);
// This test uses a finite box for the worktop. Verify it still matches the asset.
const corners = new Set();
const tableVertices = table.geometry.attributes.position;
for (let i=0; i<tableVertices.count; i++) {
  const p = new T.Vector3().fromBufferAttribute(tableVertices,i).applyMatrix4(table.matrixWorld);
  const corner = ['x','y','z'].map(axis => {
    if (Math.abs(p[axis]-solid.min[axis]) < 1e-6) return 0;
    assert.ok(Math.abs(p[axis]-solid.max[axis]) < 1e-6, 'Use the new worktop shape for collisions');
    return 1;
  });
  corners.add(corner.join(''));
}
assert.equal(corners.size,8);

const stage = new URL('../src/stage-webgpu/', import.meta.url);
const asset = await readFile(new URL('assets/bearista.vrm', stage));
const loader = new GLTFLoader().register(embeddedImages([]));
const {scene: model, parser} = await loader.parseAsync(asset.buffer.slice(asset.byteOffset, asset.byteOffset + asset.byteLength), stage.href);
placeBearista(model);
const humanoid = parser.json.extensions.VRMC_vrm.humanoid.humanBones;
const bones = Object.fromEntries(await Promise.all(Object.entries(humanoid).map(async ([name, {node}]) =>
  [name, await parser.getDependency('node', node)])));
const grip = await parser.getDependency('node', parser.json.nodes.findIndex(n => n.name === 'Grip.R'));
const clips = await Promise.all(['first-pour-body','first-pour-elbow','second-pour-elbow','third-pour-elbow'].map(async name =>
  JSON.parse(await readFile(new URL('bear/'+name+'.json', stage)))));
const grips = {right:grip,left:await parser.getDependency('node', parser.json.nodes.findIndex(n => n.name === 'Grip.L'))};
const pose = createFirstPourPose(model, bones, pivot, grip, gear.handleGrip, clips[0], clips[1], {2:clips[2],3:clips[3]},grips.left);
// Measure the retargeted mitten, including its offset from the animated wrist.
{
  const rest = samplePour(0, 1), hand = [], elbow = [], wrist = [];
  const take = JSON.parse(await readFile(new URL('bear/gear-circle.json', stage)));
  const lap = take.loopEndFrame - take.loopStartFrame;
  for (let frame = 0; frame < take.frames.length + lap; frame++) {
    pose({...rest, gearReturnTime:frame / take.fps}, {nod:0, wave:0, listen:0});
    hand.push(grips.left.getWorldPosition(new T.Vector3()));
    elbow.push(bones.leftLowerArm.getWorldPosition(new T.Vector3()));
    wrist.push(bones.leftHand.getWorldPosition(new T.Vector3()));
    const fingers = bones.leftMiddleProximal.getWorldPosition(new T.Vector3()).sub(wrist.at(-1)).normalize();
    const forearm = wrist.at(-1).clone().sub(elbow.at(-1));
    assert.ok(forearm.angleTo(fingers) < T.MathUtils.degToRad(32), `wrist folds at cue frame ${frame}`);
    if (frame >= take.loopStartFrame && frame <= take.releaseFrame + lap) {
      assert.ok(fingers.y > Math.cos(T.MathUtils.degToRad(35)) && fingers.x > .08,
        'left mitten points upward and slightly away from the face through the circle and release');
    }
  }
  const duringLoop = points => points.slice(take.loopStartFrame, take.loopEndFrame + lap + 1);
  const loop = duringLoop(hand);
  const bounds = new T.Box3().setFromPoints(loop);
  const diameter = bounds.max.x - bounds.min.x;
  assert.ok(diameter > .15 && diameter < .36, 'mitten draws a small visible circle beside the shoulder');
  for (const joint of [elbow, wrist]) {
    assert.ok(new T.Box3().setFromPoints(duringLoop(joint)).getSize(new T.Vector3()).length() < diameter * .48,
      'the planted elbow and wrist pivot travel less than half the mitten diameter');
  }
  const center = bounds.getCenter(new T.Vector3());
  const angles = loop.map(p => Math.atan2(center.z - p.z, p.x - center.x));
  for (const start of [0, lap]) {
    let turn = 0;
    for (let i = start + 1; i <= start + lap; i++) {
      const step = angles[i] - angles[i - 1];
      const delta = Math.atan2(Math.sin(step), Math.cos(step));
      assert.ok(delta > 0 && delta < Math.PI / 3, 'mitten keeps circling forward across the join');
      turn += delta;
    }
    assert.ok(Math.abs(turn - 2 * Math.PI) < .2, 'each stroke makes one full circle viewed from above');
  }
  assert.ok(bounds.min.y > hand[0].y + .6, 'circle stays above the resting hand');
  assert.ok(hand[0].distanceTo(hand.at(-1)) < .001, 'cue returns to the resting pose');
}
const teach = createLessonPose(model,bones,grips);
const feet = [bones.leftFoot, bones.rightFoot].map(foot => [foot, foot.getWorldPosition(new T.Vector3())]);
model.updateMatrixWorld(true);
const faceClearance = await createSpoutClearance(parser,bones.head,gear.kettle);
const faceMargin = .075; // Greater than a centimetre at the brewer's 7.4 world units per metre.
const indicationTolerance = .12; // The free paw indicates a location in space.

// The VRM's source node names distinguish the two paw meshes, which share a material.
const regions = ['right paw/arm','right sleeve','apron','body/legs','collar','left sleeve','left paw/arm'];
const parts = [];
for (const [i, name] of regions.entries()) {
  const node = await parser.getDependency('node', parser.json.nodes.findIndex(n => n.name === 'model_part'+i));
  node.traverse(mesh => {
    if (!mesh.isSkinnedMesh) return;
    const count = mesh.geometry.attributes.position.count;
    parts.push({name, mesh, positions: new Float64Array(count*3)});
  });
}
assert.deepEqual(new Set(parts.map(p => p.name)), new Set(regions));

// For each triangle, compute its clearance as the smallest axis-aligned expansion
// of the actual table box that touches it (L-infinity distance). A triangle can
// cross the rear top edge even when all three of its vertices lie outside the box.
const point = new T.Vector3(), triangle = new T.Triangle(), expanded = new T.Box3();
const resolution = 1e-4;
function scan({mesh,positions}, closest) {
  for (let i=0; i<positions.length/3; i++) {
    mesh.getVertexPosition(i,point).applyMatrix4(mesh.matrixWorld).toArray(positions,3*i);
    if (!Number.isFinite(point.x+point.y+point.z)) throw Error(`Non-finite vertex in ${mesh.name}`);
  }
  const indices = mesh.geometry.index.array;
  for (let i=0; i<indices.length; i+=3) {
    const a=3*indices[i], b=3*indices[i+1], c=3*indices[i+2];
    const lo = solid.min, hi = solid.max;
    if (Math.max(positions[a+1],positions[b+1],positions[c+1]) < lo.y-closest ||
        Math.min(positions[a+1],positions[b+1],positions[c+1]) > hi.y+closest ||
        Math.max(positions[a+2],positions[b+2],positions[c+2]) < lo.z-closest) continue;
    triangle.a.fromArray(positions,a); triangle.b.fromArray(positions,b); triangle.c.fromArray(positions,c);
    if (!expanded.copy(solid).expandByScalar(closest).intersectsTriangle(triangle)) continue;
    if (solid.intersectsTriangle(triangle)) return 0;
    let lower = 0, upper = closest;
    while (upper-lower > resolution) {
      const middle = (lower+upper)/2;
      if (expanded.copy(solid).expandByScalar(middle).intersectsTriangle(triangle)) upper = middle;
      else lower = middle;
    }
    closest = upper;
  }
  return closest;
}

const fps = 24, requiredGap = .01, pinTolerance = 1e-5;
const errors = [];
for (const round of [1,2,3]) {
  const closest = Object.fromEntries(regions.map(name => [name,{gap:1,time:null}]));
  let worstGrip = 0, worstFoot = 0, spoutGap = 1, kettleGap = 1;
  function sample(t, wave = 0) {
    const state = samplePour(t,round);
    updateKettle(state);
    pose(state, {nod:0,listen:0,wave});
    model.updateMatrixWorld(true);
    const [spout,body] = faceClearance();
    spoutGap=Math.min(spoutGap,spout); kettleGap=Math.min(kettleGap,body);
    if (state.contact === 1) {
      const target = gear.handleGrip.clone().applyMatrix4(pivot.matrixWorld);
      worstGrip = Math.max(worstGrip, grip.getWorldPosition(point).distanceTo(target));
      const wrist = bones.rightHand.getWorldPosition(new T.Vector3());
      const forearm = wrist.clone().sub(bones.rightLowerArm.getWorldPosition(point));
      const fingers = bones.rightMiddleProximal.getWorldPosition(point).sub(wrist);
      assert.ok(forearm.angleTo(fingers) < T.MathUtils.degToRad(80),
        `round ${round} at ${t}s folded the loaded wrist over the handle`);
    }
    for (const [foot, anchor] of feet) worstFoot = Math.max(worstFoot,foot.getWorldPosition(point).distanceTo(anchor));
    for (const part of parts) {
      const prev = closest[part.name];
      const gap = scan(part,prev.gap);
      if (gap < prev.gap) closest[part.name] = {gap, time:t, wave};
    }
  }
  const duration = getPourDuration(round);
  for (let i=0; i<=Math.ceil(duration*fps); i++) sample(Math.min(duration,i/fps));
  // Bearista's Wave rises and falls over 1.8 s. Hold the pour at its reach pose.
  for (let i=0; i<=18; i++) sample(1.3, Math.sin(Math.PI*i/18));
  for (const [name,{gap,time,wave}] of Object.entries(closest)) {
    if (!(gap-resolution >= requiredGap)) errors.push(`round ${round}, ${name}, ${time}s, wave ${wave}, clearance ${gap}`);
  }
  if (!(worstGrip <= pinTolerance && worstFoot <= pinTolerance)) errors.push(`round ${round} lost a contact`);
  if (Math.min(spoutGap,kettleGap)<faceMargin) errors.push(`round ${round} face clearance: spout ${spoutGap}, kettle ${kettleGap}`);
  console.log(`Round ${round}`, Object.fromEntries(Object.entries(closest).map(([name,v])=>[name,v.time === null ? '>=1' : +v.gap.toFixed(4)])),
    `grip ${worstGrip.toExponential(2)}, feet ${worstFoot.toExponential(2)}, face clearance ${spoutGap.toFixed(3)} / ${kettleGap.toFixed(3)}`);
}
// Run the public choreography on the same assets, including the real carried props.
const scene = new T.Scene();
scene.add(...Object.values(roots));
const lesson = createLesson(T,{scene,roots,gear,updateMotion:updateKettle,updateBrewer:setupBrewer(T,roots.brewer, gear.dripperPool)});
const bed = roots.brewer.getObjectByName('Blooming wet coffee bed');
const home = new Map([gear.carafe,gear.dripper,gear.paper,bed].map(node => [node,{
  position: node.position.clone(), rotation: node.quaternion.clone(), scale: node.scale.clone(),
}]));
updateKettle(samplePour(0,1));
const parked = {position:pivot.position.clone(),rotation:pivot.quaternion.clone()};
// Reaching sideways for the folded filter used to push the muzzle into the
// empty glass at 1.43 s in the take while the hand remained pinned to the rack.
const glassFaceClearance=await createSpoutClearance(parser,bones.head,gear.dripper,/spiral.cone/i);
for (let i=0; i<=60; i++) {
  const t=i/24;
  teach(lesson('paper',paperPlayTime(t)/lessonDuration('paper')));
  assert.ok(glassFaceClearance()[0]>.037,`chin within 5 mm of the dripper at pickup frame ${i}`);
}
const handled = new Set(['dripper','paper','grounds','discard','serve']);
const teachingSteps = [
  ['dripper',{}], ['paper',{}], ['rinse',{}], ['discard',{}], ['grounds',{}],
  ['bloom',{bloomSeconds:30}], ['next_pour',{round:2,waiting:true}],
  ['drawdown',{phase:'drawdown'}], ['drawdown',{phase:'done'}],
];
for (const [step, context] of teachingSteps) {
  const id = context.phase === 'done' ? 'serve' : step;
  const duration = lessonDuration(step,context);
  let maxGrip = 0, maxIndication = 0, maxFoot = 0, maxWristTurn = 0;
  const wrist = new T.Quaternion();
  const previousWrist = {left: new T.Quaternion(), right: new T.Quaternion()};
  const loaded = new Set(), intersections = new Set();
  for (let i=0; i<=Math.ceil(duration*fps); i++) {
    const time = Math.min(duration,i/fps);
    const frame = lesson(step,time/duration,context);
    if (frame.pourState) pose(frame.pourState,{nod:0,wave:0,listen:0});
    else teach(frame);
    model.updateMatrixWorld(true);
    if (id==='rinse' && Math.min(...faceClearance())<faceMargin)
      errors.push(`rinse at ${time}s brought kettle within the face clearance band`);
    if (frame.pourState?.contact===1) {
      const handle = gear.handleGrip.clone().applyMatrix4(pivot.matrixWorld);
      loaded.add('right');
      maxGrip = Math.max(maxGrip,grips.right.getWorldPosition(point).distanceTo(handle));
    }
    for (const side of ['left','right']) {
      bones[side+'Hand'].getWorldQuaternion(wrist);
      if (i) maxWristTurn = Math.max(maxWristTurn,previousWrist[side].angleTo(wrist));
      previousWrist[side].copy(wrist);
      const target = frame[side];
      if (target?.weight !== 1) continue;
      const distance = grips[side].getWorldPosition(point).distanceTo(target.point);
      if (target.free) maxIndication = Math.max(maxIndication,distance);
      else {
        loaded.add(side);
        maxGrip = Math.max(maxGrip,distance);
      }
    }
    for (const [foot,anchor] of feet) maxFoot = Math.max(maxFoot,foot.getWorldPosition(point).distanceTo(anchor));
    // Every frame checks both hands and feet. Moving teaching shots need a
    // 12 Hz skin scan; observation shots have only head movement and breathing.
    const stride = handled.has(id) || id==='rinse' ? 2 : fps;
    if (i%stride === 0 || time === duration) {
      for (const part of parts) {
        if (intersections.has(part.name)) continue;
        if (scan(part,requiredGap+2*resolution) < requiredGap+resolution) {
          intersections.add(part.name);
          errors.push(`${id} at ${time}s, ${part.name} touched the worktop clearance band`);
        }
      }
    }
  }
  if (handled.has(id) && loaded.size!==2) errors.push(`${id} did not exercise both prop grips`);
  if (id==='rinse' && !loaded.has('right')) errors.push('rinse did not exercise the kettle grip');
  if (maxGrip>pinTolerance || maxFoot>pinTolerance) errors.push(`${id} lost a contact`);
  if (maxIndication>indicationTolerance) errors.push(`${id} missed the indicated position by ${maxIndication}`);
  if (handled.has(id) && maxWristTurn>Math.PI/4) errors.push(`${id} wrist turned more than 45 degrees in one frame`);
  console.log(`Lesson ${id}: grip ${maxGrip.toExponential(2)}, indication ${maxIndication.toFixed(3)}, feet ${maxFoot.toExponential(2)}`);
}
const atHome = (node, paperState = 'wet') => {
  const reference = home.get(node);
  assert.ok(node.visible, node.name+' hidden at its working position');
  assert.ok(node.position.distanceTo(reference.position)<1e-6, node.name+' position');
  assert.ok(node.quaternion.angleTo(reference.rotation)<1e-6, node.name+' rotation');
  assert.ok(node.scale.distanceTo(reference.scale)<1e-6, node.name+' scale');
  if (node===gear.paper) node.traverse(mesh => {
    if (!mesh.isMesh) return;
    if (paperState === 'dry') {
      const key = mesh.morphTargetDictionary.DryOpen;
      assert.equal(mesh.morphTargetInfluences[key], 1, 'freshly placed paper must be an open dry cone');
    } else {
      const moisture = mesh.geometry.getAttribute('paperMoisture');
      assert.ok(moisture && moisture.getX(0) > .95, 'the rinsed paper lost its wet surface');
    }
  });
};
for (const step of ['dripper','paper','grounds']) {
  lesson(step,1);
  atHome(gear.carafe);
  atHome(gear.dripper);
  if (step!=='dripper') atHome(gear.paper,step==='paper'?'dry':'wet');
  assert.equal(bed.visible,false);
  assert.equal(scene.getObjectByName('Blender baked ground coffee').visible,step==='grounds');
}
const jets = [];
roots.kettle.traverse(node => {
  if (/^pour(Stream|Drop:\d+)$/.test(node.userData.role)) jets.push(node);
});
assert.equal(jets.length,3);
for (const p of [0,.5,1]) {
  for (const action of ['drain_wait','check_last_drip']) {
    lesson('drawdown',p,{phase:'drawdown',action});
    atHome(gear.carafe); atHome(gear.dripper); atHome(gear.paper);
  }
  for (const [step,ctx] of [['bloom',{bloomSeconds:30}],['next_pour',{round:2,waiting:true}]]) {
    lesson(step,p,ctx);
    assert.ok(pivot.position.distanceTo(parked.position)<1e-6 && pivot.quaternion.angleTo(parked.rotation)<1e-6);
    assert.ok(jets.every(node => !node.visible),step+' emitted water from the resting kettle');
  }
}
const cup = gear.tastingCup;
assert.equal(cup.name,'Ochre tasting cup');
assert.equal(scene.getObjectById(cup.id),cup,'the approved paper cup must be installed in the lesson');
for (const context of [{phase:'done',action:'serve'},{preview:true}]) {
  lesson('drawdown',1,context);
  assert.ok(gear.dripper.position.distanceTo(home.get(gear.dripper).position)>.5,'filter still on carafe');
  const offset = node => node.position.clone().sub(home.get(node).position);
  assert.ok(offset(gear.dripper).distanceTo(offset(gear.paper))<1e-6);
  for (let node=cup;node;node=node.parent) assert.ok(node.visible,'hidden serving cup');
}
// Freeze at several working positions, stop the stream, respond and roll back
// to the original pour. Test the actual animated kettle, including its raised lip.
for (const [step,context] of [['rinse',{}],['first_pour',{}],['next_pour',{round:2}],['next_pour',{round:3}]]) {
  let indicated = false, looked = false, maxIndication = 0;
  for (const progress of [.22,.35,.60,.73,.82]) {
    const base = lesson(step,progress,context).pourState;
    pose(base,{nod:0,wave:0,listen:0}); model.updateMatrixWorld(true);
    const resting = grips.left.getWorldPosition(new T.Vector3());
    const originalGaze = bones.head.getWorldQuaternion(new T.Quaternion());
    for (const time of [0,.15,.30,.46,.62,1.25,2.30,3.65,4.56,6.25,6.6]) {
      const mix = 1-T.MathUtils.smoothstep(time,5.8,6.6);
      const frame = lesson(step,progress,{...context,instruction:{kind:'answer',time,mix}});
      pose(frame.pourState,{nod:0,wave:0,listen:0}); model.updateMatrixWorld(true);
      if (time === 4.56) {
        // Back from indicating the brewer, the bear addresses the lens even
        // when the frozen pouring shoulder is still lower on one side.
        const head = bones.head.matrixWorld.elements;
        assert.ok(Math.abs(Math.atan2(head[1],head[0])) < .06, 'head still banked with the kettle');
        const forward = new T.Vector3(head[8],0,head[10]);
        const audience = frame.focus.clone().add(frame.cameraOffset).sub(bones.head.getWorldPosition(point));
        audience.y = 0;
        assert.ok(forward.angleTo(audience) < .04, 'bear looks past the audience');
      }
      const clearance = Math.min(...faceClearance());
      assert.ok(clearance>=faceMargin,`${step} held answer at ${progress}, ${time}s: face gap ${clearance}`);
      const handle = gear.handleGrip.clone().applyMatrix4(pivot.matrixWorld);
      assert.ok(grips.right.getWorldPosition(point).distanceTo(handle)<pinTolerance,'lost held kettle during answer');
      for (const [foot,anchor] of feet) assert.ok(foot.getWorldPosition(point).distanceTo(anchor)<pinTolerance);
      const movement = grips.left.getWorldPosition(point).distanceTo(resting);
      const leftCue=frame.pourState.guidanceFrame?.left;
      if (leftCue?.free && leftCue.weight===1) maxIndication=Math.max(maxIndication,point.distanceTo(leftCue.point));
      const turn = bones.head.getWorldQuaternion(new T.Quaternion()).angleTo(originalGaze);
      if (time===0 || mix===0) assert.ok(movement<1e-5 && turn<1e-5,'answer boundary changed pose');
      indicated ||= movement>.22;
      looked ||= turn>.06;
    }
  }
  assert.ok(indicated && looked,step+' held answer did not move the free paw and gaze');
  assert.ok(maxIndication<=indicationTolerance,`${step} held answer missed the indicated position by ${maxIndication}`);
  console.log(`Held ${step} round ${context.round??1}: indication ${maxIndication.toFixed(3)}`);
}
// A pinned Grip marker alone does not guarantee contact with the paw surface.
function padVertices(side, joint) {
  const mesh = parts.find(part => part.name === side+' paw/arm').mesh;
  const {skinIndex,skinWeight} = mesh.geometry.attributes;
  const jointIndex = mesh.skeleton.bones.indexOf(bones[side+joint]);
  const vertices = [];
  for (let i=0; i<skinIndex.count; i++) {
    let influence = 0;
    for (let k=0; k<4; k++) {
      if (skinIndex.getComponent(i,k)===jointIndex) influence += skinWeight.getComponent(i,k);
    }
    if (influence>=.65) vertices.push(mesh.getVertexPosition(i,new T.Vector3()).applyMatrix4(mesh.matrixWorld));
  }
  return vertices;
}
const openedPaper = lesson('paper',paperPlayTime(6.6)/lessonDuration('paper'));
teach(openedPaper);
model.updateMatrixWorld(true);
for (const side of ['left','right']) {
  for (const joint of ['ThumbMetacarpal','MiddleProximal']) {
    const gap = Math.min(...padVertices(side,joint).map(p => p.distanceTo(openedPaper[side].point)));
    assert.ok(gap<.0222,`${side} ${joint} is over 3 mm from the filter pinch`);
  }
}
// At serving tilt the left thumb should wrap against the glass loop itself.
const serving = {phase:'done',rounds:3};
const handle = gear.carafe.children.find(node => /fused.glass.loop/i.test(node.name));
assert.ok(handle,'missing glass carafe handle');
const millimetre = .0074; // Stage units.
const handleVertices = handle.geometry.attributes.position;
const handleIndices = handle.geometry.index;
for (const t of [7.6,8.77,9.06,9.25,9.4,9.51,10.33]) {
  teach(lesson('drawdown',t/lessonDuration('drawdown',serving),serving));
  model.updateMatrixWorld(true);
  handle.updateWorldMatrix(true,false);
  const pads = ['ThumbMetacarpal','MiddleProximal'].map(joint=>padVertices('left',joint));
  const bounds = new T.Box3().setFromPoints(pads.flat()).expandByScalar(millimetre);
  const nearby = [];
  for (let i=0;i<handleIndices.count;i+=3) {
    const tri = new T.Triangle();
    for (const [k,corner] of [tri.a,tri.b,tri.c].entries()) {
      corner.fromBufferAttribute(handleVertices,handleIndices.getX(i+k)).applyMatrix4(handle.matrixWorld);
    }
    if (bounds.intersectsTriangle(tri)) nearby.push(tri);
  }
  for (const vertices of pads) {
    const touching = vertices.filter(p=>nearby.some(tri=>
      tri.closestPointToPoint(p,point).distanceToSquared(p)<=millimetre**2));
    assert.ok(touching.length>=5,`the paw pad lost the glass loop at ${t} s`);
  }
}
// In a held answer the free arm only partly adopts its gesture. Interpolating
// along the shortest quaternion arc can flip that wrist as it turns to listen.
for (const [step, progress, side] of [['grounds',1,'left'],['first_pour',.445,'left'],['dripper',.27,'right']]) {
  const previous = new T.Quaternion(), wrist = new T.Quaternion();
  const thumb = bones[side+'ThumbMetacarpal'];
  function applyInstruction(instruction) {
    const frame = lesson(step,progress,{instruction});
    if (frame.pourState) pose(frame.pourState,{nod:0,wave:0,listen:0});
    else teach(frame);
  }
  applyInstruction(null);
  const restingThumb = thumb.quaternion.clone();
  let turn = 0, minThumb = Infinity, maxThumb = -Infinity;
  for (let i=0; i<=396; i++) {
    const time = i/60;
    applyInstruction({kind:'answer',time,conversation:true});
    bones[side+'Hand'].getWorldQuaternion(wrist);
    if (i) turn = Math.max(turn,previous.angleTo(wrist));
    previous.copy(wrist);
    if (time>=2.3 && time<=4.6) {
      minThumb = Math.min(minThumb,thumb.rotation.x);
      maxThumb = Math.max(maxThumb,thumb.rotation.x);
    }
  }
  assert.ok(turn<Math.PI/18,step+' answer changed wrist orientation over 10° in one frame');
  assert.ok(maxThumb-minThumb>.07,step+' thumb stayed fixed from indication to invitation');
  // Interrupt mid-indication, then seek into the answer and straight back to work.
  const pause = startTeachingPause('answer',0,progress,'teacher',true);
  pause.release = 2.7;
  applyInstruction(teachingPose(pause,pause.release));
  const indicatedThumb = thumb.quaternion.clone();
  previous.copy(indicatedThumb);
  for (let i=1; i<=Math.ceil(60*pause.releaseDuration); i++) {
    applyInstruction(teachingPose(pause,pause.release+i/60));
    assert.ok(previous.angleTo(thumb.quaternion)<.06,step+' thumb snapped shut on early release');
    previous.copy(thumb.quaternion);
  }
  assert.ok(restingThumb.angleTo(thumb.quaternion)<1e-6,step+' thumb did not return to operation');
  applyInstruction(teachingPose(pause,pause.release));
  assert.ok(indicatedThumb.angleTo(thumb.quaternion)<1e-6,step+' interrupted thumb depends on previous frame');
  applyInstruction(null);
  assert.ok(restingThumb.angleTo(thumb.quaternion)<1e-6,step+' resuming left the thumb out of pose');
}
const paperThumb = time => {
  const context = {inspect:'paper'};
  const frame = lesson('rinse',time/lessonDuration('rinse',context),context);
  teach(frame);
  const side = frame.left?.free ? 'left' : 'right';
  assert.ok(frame[side]?.free);
  return bones[side+'ThumbMetacarpal'].rotation.x;
};
assert.ok(paperThumb(3.15)-paperThumb(4.55)>.1,'thumb should open as the paper indication turns to the learner');
assert.equal(errors.length, 0, errors.join('\n'));

// A pin tolerance alone cannot catch a glass vessel that starts moving before
// the paw has gripped it, or a gaze that jumps across the counter in one frame.
const placements = [];
const placementFrames = Math.ceil(60*lessonDuration('dripper'));
for (let i=0; i<=placementFrames; i++) {
  const frame = lesson('dripper',i/placementFrames);
  const snapshot = [gear.carafe,gear.dripper].map(o => o.position.toArray().concat(o.quaternion.toArray()));
  const previous = placements.at(-1);
  if (previous) {
    for (const [index,side] of ['left','right'].entries()) {
      const moved = snapshot[index].some((value,j) => Math.abs(value-previous.parts[index][j])>1e-9);
      if (moved) {
        assert.equal(frame[side].weight,1,'moving vessel lost its planted paw');
        assert.ok(frame[side].close>.8,'moving vessel was lifted before the paw closed');
      }
    }
    assert.ok(previous.look.distanceTo(frame.look)<.14,'gaze jumped between the pitcher and cone');
  }
  placements.push({parts:snapshot,look:frame.look.clone()});
}
for (let i=placementFrames; i>=0; i-=15) {
  const frame = lesson('dripper',i/placementFrames);
  assert.deepEqual([gear.carafe,gear.dripper].map(o => o.position.toArray().concat(o.quaternion.toArray())),
    placements[i].parts,'placing vessels depends on the direction of playback');
  assert.ok(frame.look.distanceTo(placements[i].look)<1e-12);
}

// A closed jet target alone does not close the keyed elbow and torso poses.
// Measure the actual VRM and the rigid kettle on both sides of each wrapped frame.
{
  gear.setPaperWet(1);
  const nodes = [pivot, bones.rightShoulder, bones.rightLowerArm, bones.rightHand, bones.leftHand, bones.head];
  for (const [take, window] of [['rinse', LOOP_WINDOWS.rinse], ...[1,2,3].map(n => [n, LOOP_WINDOWS['pour_' + n]])]) {
    const sample = (t, clock) => {
      const s = samplePour(t, take === 'rinse' ? 1 : take);
      applyLessonPourMotion(s, take, window, {looping:true, loopMonoTime:clock});
      let wall;
      if (take === 'rinse') {
        wall = gear.paperWallPoint(s.rinseU, s.rinseH, new T.Vector3());
        const {bedCenter, bedRadius} = roots.kettle.userData.firstPourGeometry;
        s.bedX = (wall.x - bedCenter[0]) / bedRadius;
        s.bedZ = (wall.z - bedCenter[2]) / bedRadius;
        s.paperRinse = true;
      }
      s.bloomClock = clock;
      s.bloom = 1;
      updateKettle(s, wall);
      pose(s, {nod:0, wave:0, listen:0});
      return nodes.map(node => ({position:node.getWorldPosition(new T.Vector3()),
        rotation:node.getWorldQuaternion(new T.Quaternion())}));
    };
    const dt = .0001, clock = 18;
    const before = sample(window.loopEnd - dt, clock - dt), end = sample(window.loopEnd, clock);
    const start = sample(window.loopStart, clock), after = sample(window.loopStart + dt, clock + dt);
    for (let i = 0; i < nodes.length; i++) {
      const name = take + ' ' + nodes[i].name;
      assert.ok(end[i].position.distanceTo(start[i].position) < .00001, name + ' position jump');
      assert.ok(end[i].rotation.angleTo(start[i].rotation) < .00001, name + ' rotation jump');
      const outgoing = end[i].position.clone().sub(before[i].position).divideScalar(dt);
      const incoming = after[i].position.clone().sub(start[i].position).divideScalar(dt);
      assert.ok(outgoing.distanceTo(incoming) < .002, name + ' turn speed jumps');
      const rotationOut = end[i].rotation.clone().multiply(before[i].rotation.clone().invert());
      const rotationIn = after[i].rotation.clone().multiply(start[i].rotation.clone().invert());
      assert.ok(rotationOut.angleTo(rotationIn) / dt < .004, name + ' angular speed jumps');
    }
  }
  gear.setPaperWet(0);
}
// The end of a prolonged bloom has a different lip height than the authored
// nine-second take. Each of the two final drops must start at the actual lip.
for (const [i, time] of getPourTiming(1).drops.entries()) {
  const state = samplePour(time, 1);
  state.bloomClock = 28;
  state.releaseFlowLimit = .16;
  limitPourFlow(state, state.releaseFlowLimit);
  updateKettle(state);
  const drop = roots.kettle.getObjectsByProperty('isMesh', true).find(m => m.userData.role === 'pourDrop:' + i);
  assert.ok(drop?.visible);
  const lip = gear.spoutMouth.clone().applyMatrix4(pivot.matrix);
  assert.ok(drop.position.distanceTo(lip) < .000001, 'residual drop must detach from the actual lip');
}
