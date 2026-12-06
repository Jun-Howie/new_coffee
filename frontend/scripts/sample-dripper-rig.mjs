// Supply the offline SOMA bake with stage-space measurements from the actual lesson and VRM.
import { readFile, writeFile } from 'node:fs/promises';
import { register } from 'node:module';
import * as T from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { embeddedImages } from '../src/stage-webgpu/bear/embedded-images.js';
import { placeBearista } from '../src/stage-webgpu/bear/first-pour-pose.js';
import { createLessonPose } from '../src/stage-webgpu/bear/lesson-pose.js';
import { targetWorldState } from '../src/stage-webgpu/scene/stage-formations.js';
import { DRIPPER_SOURCE_SECONDS } from '../src/stage-webgpu/scene/dripper-timing.js';

register('data:text/javascript,' + encodeURIComponent(`
  import {readFile} from 'node:fs/promises';
  export async function load(url, context, next) {
    if (url.endsWith('?url')) return {format:'module', source:'export default '+JSON.stringify(url.slice(0,-4)), shortCircuit:true};
    if (url.endsWith('.json')) return {format:'module', source:'export default '+await readFile(new URL(url),'utf8'), shortCircuit:true};
    return next(url, context);
  }`));
globalThis.createImageBitmap = async () => ({ close() {} });
globalThis.fetch = async url => new Response(await readFile(new URL(url)));
const { loadGeometry } = await import('../src/stage-webgpu/scene/geometry.js');
const { installBrewGear } = await import('../src/stage-webgpu/scene/gear.js');
const { setupBrewer } = await import('../src/stage-webgpu/scene/brewer.js');
const { setupMotion } = await import('../src/stage-webgpu/scene/motion.js');
const { createLesson } = await import('../src/stage-webgpu/scene/lesson.js');
const scene = new T.Scene(), roots = await loadGeometry(T);
const gear = await installBrewGear(T, roots, { materialLibrary: { fromMaterial: mat => mat.clone() } });
scene.add(...Object.values(roots));
const lesson = createLesson(T, { scene, roots, gear,
  updateMotion: setupMotion(T, roots, gear.dripperPool), updateBrewer: setupBrewer(T, roots.brewer, gear.dripperPool) });

const asset = await readFile(new URL('../src/stage-webgpu/assets/bearista.vrm', import.meta.url));
const { scene: model, parser } = await new GLTFLoader().register(embeddedImages([]))
  .parseAsync(asset.buffer.slice(asset.byteOffset, asset.byteOffset + asset.byteLength), '');
placeBearista(model);
const bindings = parser.json.extensions.VRMC_vrm.humanoid.humanBones;
const bones = Object.fromEntries(await Promise.all(Object.entries(bindings)
  .map(async ([name, {node}]) => [name, await parser.getDependency('node', node)])));
const grip = async suffix => parser.getDependency('node', parser.json.nodes.findIndex(n => n.name === 'Grip.' + suffix));
const grips = {right: await grip('R'), left: await grip('L')};
const pose = createLessonPose(model, bones, grips);
const names = ['hips','spine','chest','neck','head', ...['right','left'].flatMap(side =>
  ['Shoulder','UpperArm','LowerArm','Hand','MiddleProximal'].map(part => side+part))];
const joint = n => ({p: n.getWorldPosition(new T.Vector3()).toArray(),
  q: n.getWorldQuaternion(new T.Quaternion()).toArray(), offset: n.position.toArray()});
const skeleton = () => Object.fromEntries(names.map(name => [name, joint(bones[name])]));
const rest = skeleton(), samples = [];
// The same scene, scale and world-space VRM measurements drive every lesson bake.
if (process.argv[4] === '--lesson') {
  const {applyStageInteraction, INTERACTION_SPECS, sampleIdleFrame} = await import('../src/stage-webgpu/scene/stage-interactions.js');
  const {lessonDuration} = await import('../src/stage-webgpu/scene/lesson.js');
  const {STAGE_SPECS} = await import('../src/stage-webgpu/scene/stage-formations.js');
  const stages = JSON.parse(await readFile(process.argv[3], 'utf8')), clips = {};
  for (const [stage, times] of Object.entries(stages)) {
    const gesture = stage === 'listening' || stage === 'answering';
    const step = STAGE_SPECS[stage]?.lessonStep;
    const world = targetWorldState(gesture ? 'idle' : stage, {mode:'play'});
    const context = {persistentMode:true, worldPoses:world.poses, worldContents:world.contents,
      carafeOnMat:true, dockHome:world.poses.dock, phase: stage === 'serve' ? 'done' : undefined};
    clips[stage] = times.map(t => {
      const frame = gesture ? applyStageInteraction(T, sampleIdleFrame(T,t), {
        kind:stage, time:t, mix:T.MathUtils.smoothstep(t,0,.32), spec:INTERACTION_SPECS[stage],
      }) : lesson(step,t/lessonDuration(step,context),context);
      // Always sample the contact-constrained guide, including when replacing an earlier bake.
      for (const side of ['left','right']) {
        if (frame[side]?.motionGesture) frame[side] = {...frame[side], motionStrength:0};
      }
      pose(frame, {sampleMotion:false});
      const rotations = Object.fromEntries(Object.entries(skeleton()).map(([k,j]) => [k,j.q]));
      for (const side of ['left','right']) {
        const hand = frame[side];
        rotations[side] = hand?.point && !hand.free ? hand.weight ?? 1 : 0;
        rotations[side+'FixedRoll'] = Boolean(hand?.orientation);
      }
      return rotations;
    });
  }
  await writeFile(process.argv[2], JSON.stringify({rest, scale:model.scale.x, grips:{left:grips.left.position.toArray(),right:grips.right.position.toArray()}, clips}));
} else {
  const state = targetWorldState('place_dripper', {mode:'play'});
  const context = {carafeOnMat:true, persistentMode:true, dripperSourceTime:true, worldPoses:state.poses, worldContents:state.contents,
    dripperStart:state.poses.dock, dockHome:state.poses.dock};
  const count = Math.round(DRIPPER_SOURCE_SECONDS * 30);
  const times = process.argv[3] ? JSON.parse(await readFile(process.argv[3], 'utf8'))
    : Array.from({length:count+1}, (_,tick) => tick/30);
  for (const seconds of times) {
    const frame = lesson('dripper', seconds/DRIPPER_SOURCE_SECONDS, context);
    pose(frame);
    samples.push({j:skeleton(), prop:joint(gear.dripper)});
  }
  await writeFile(process.argv[2], JSON.stringify({rest, grip:grips.right.position.toArray(), scale:model.scale.x, samples}));
}
