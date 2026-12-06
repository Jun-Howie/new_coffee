import * as T from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import modelUrl from '../assets/bearista.vrm?url';
import { embeddedImages } from './embedded-images.js';
import { createLipsync } from './lipsync.js';
import { createMultiVowelApplier } from './arkit-vowels.js';
import { prepareBearMaterials } from './bear-materials.js';
import { createFirstPourPose, placeBearista } from './first-pour-pose.js';
import { createLessonPose } from './lesson-pose.js';
import bodyClip from './first-pour-body.json';
import elbowClip from './first-pour-elbow.json';
import secondElbow from './second-pour-elbow.json';
import thirdElbow from './third-pour-elbow.json';

function disposeModel(model) {
  const geometries = new Set(), materials = new Set(), textures = new Set(), skeletons = new Set();
  model.removeFromParent();
  model.traverse(object => {
    if (!object.isMesh) return;
    geometries.add(object.geometry);
    if (object.skeleton) skeletons.add(object.skeleton);
    for (const material of [].concat(object.material)) {
      materials.add(material);
      for (const value of Object.values(material)) if (value?.isTexture) textures.add(value);
    }
  });
  for (const texture of textures) texture.dispose();
  for (const material of materials) material.dispose();
  for (const geometry of geometries) geometry.dispose();
  for (const skeleton of skeletons) skeleton.dispose();
}

const MOUTH_PRESETS = ['aa', 'ee', 'ih', 'oh', 'ou'];

async function mouthExpressions(parser, model, presets) {
  const drivers = [];
  const alphaBinds = [];
  const seenMaterials = new Set();
  for (const name of MOUTH_PRESETS) {
    const preset = presets?.[name];
    if (!preset) continue;
    const bindings = [];
    for (const bind of preset.morphTargetBinds ?? []) {
      const node = await parser.getDependency('node', bind.node);
      node.traverse(mesh => {
        if (mesh.morphTargetInfluences && bind.index < mesh.morphTargetInfluences.length) {
          bindings.push({values: mesh.morphTargetInfluences, index: bind.index, weight: bind.weight});
        }
      });
    }
    if (bindings.length) drivers.push({name, bindings});
    // aa/ee/ih/oh/ou share one closed-mouth ink. Keep the first target per material.
    for (const bind of preset.materialColorBinds ?? []) {
      if (bind.type !== 'color' || !bind.targetValue) continue;
      const materials = new Set();
      model.traverse(mesh => {
        if (mesh.isMesh && parser.associations.get(mesh.material)?.materials === bind.material) materials.add(mesh.material);
      });
      for (const material of materials) {
        if (seenMaterials.has(material)) continue;
        seenMaterials.add(material);
        alphaBinds.push({material, original: material.opacity, target: bind.targetValue[3]});
      }
    }
  }
  return createMultiVowelApplier(drivers, alphaBinds, T.MathUtils.lerp);
}

export { createMultiVowelApplier };

export async function loadBearista(scene, kettle, {signal, gripTarget} = {}) {
  const images = [];
  let model, materials, lipsync;
  function dispose() {
    lipsync?.dispose();
    materials?.dispose();
    if (model) disposeModel(model);
    for (const texture of images) {
      texture.dispose();
      texture.image.close();
    }
    model = materials = lipsync = null;
    images.length = 0;
  }
  try {
    const loader = new GLTFLoader().register(embeddedImages(images, signal));
    const url = new URL(modelUrl, import.meta.url);
    const response = await fetch(url, {signal});
    if (!response.ok) throw new Error(`小熊模型加载失败（HTTP ${response.status}）`);
    const bytes = await response.arrayBuffer();
    signal?.throwIfAborted();
    const gltf = await loader.parseAsync(bytes, new URL('.', url).href);
    model = gltf.scene;
    signal?.throwIfAborted();
    const parser = gltf.parser;
    const vrm = parser.json.extensions.VRMC_vrm;
    const humanoid = vrm.humanoid.humanBones;
    const bones = Object.fromEntries(await Promise.all(Object.entries(humanoid).map(async ([key, binding]) =>
      [key, await parser.getDependency('node', binding.node)])));
    const [rightGrip, leftGrip] = await Promise.all(['Grip.R','Grip.L'].map(name =>
      parser.getDependency('node', parser.json.nodes.findIndex(n => n.name === name))));
    let pivot;
    kettle.traverse(node => { if (node.userData.role === 'kettlePivot') pivot = node; });
    if (!pivot) throw new Error('水壶模型缺少握持定位点');

    model.name = 'Bearista';
    placeBearista(model);
    model.traverse(mesh => {
      if (!mesh.isMesh) return;
      mesh.castShadow = mesh.receiveShadow = true;
      if (mesh.isSkinnedMesh) mesh.frustumCulled = false;
    });
    const applyMouth = await mouthExpressions(parser, model, vrm.expressions.preset);
    signal?.throwIfAborted();
    lipsync = createLipsync(applyMouth);
    materials = await prepareBearMaterials(model, parser, signal);
    signal?.throwIfAborted();
    scene.add(model);
    const pose = createFirstPourPose(model, bones, pivot, rightGrip,
      gripTarget || new T.Vector3(.768, .126, .005), bodyClip, elbowClip, {2: secondElbow, 3: thirdElbow}, leftGrip);
    const lessonPose = createLessonPose(model,bones,{right:rightGrip,left:leftGrip});
    const joints=Object.values(bones);
    const inspectionRotations=joints.map(()=>new T.Quaternion());
    const inspectionHips=new T.Vector3();
    const blendFromRotations=joints.map(()=>new T.Quaternion());
    const blendFromHips=new T.Vector3();
    let poseBlend=null, hasPose=false;
    function blendPose(duration = 0.28) {
      if (!(duration > 0)) {
        poseBlend = null;
        return;
      }
      if (!hasPose) return;
      joints.forEach((joint, i) => blendFromRotations[i].copy(joint.quaternion));
      blendFromHips.copy(bones.hips.position);
      poseBlend = { elapsed: 0, duration };
    }
    function preparationPose(frame, gestures) {
      lessonPose(frame,gestures);
      if (!frame.pickupPose) return;
      // Both utensils are on the table. Ease the released paws and the gaze
      // into the exact first frame of the kettle take, also on a direct seek.
      joints.forEach((joint,i)=>inspectionRotations[i].copy(joint.quaternion));
      inspectionHips.copy(bones.hips.position);
      pose(frame.pickupPose,gestures);
      const remaining=1-frame.pickupBlend;
      joints.forEach((joint,i)=>joint.quaternion.slerp(inspectionRotations[i],remaining));
      bones.hips.position.lerp(inspectionHips,remaining);
    }

    let gesture = 'Idle', gestureAge = 0;
    function updatePose(applyPose, state, deltaSeconds = 0) {
      const dt = Math.max(0, Math.min(deltaSeconds, .2));
      gestureAge += dt;
      const nod = gesture === 'Nod' && gestureAge < 1 ? Math.sin(gestureAge * Math.PI * 2) : 0;
      const wave = gesture === 'Wave' && gestureAge < 1.8 ? Math.sin(gestureAge * Math.PI / 1.8) : 0;
      const listen = gesture === 'Listen' ? 1 : 0;
      applyPose(state, {nod, wave, listen});
      hasPose = true;
      let blending = false;
      if (poseBlend) {
        poseBlend.elapsed += dt;
        if (poseBlend.elapsed < poseBlend.duration) {
          const remaining = 1 - T.MathUtils.smootherstep(poseBlend.elapsed / poseBlend.duration, 0, 1);
          joints.forEach((joint, i) => joint.quaternion.slerp(blendFromRotations[i], remaining));
          bones.hips.position.lerp(blendFromHips, remaining);
          blending = true;
        } else {
          poseBlend = null;
        }
      }
      const speaking = lipsync.update(dt);
      return blending || speaking || (gesture === 'Nod' && gestureAge < 1) || (gesture === 'Wave' && gestureAge < 1.8);
    }

    return {
      update: (state, dt) => updatePose(pose, state, dt),
      updateLesson: (frame, dt) => updatePose(preparationPose, frame, dt),
      blendPose,
      rig: {
        joints: Object.keys(bones).length,
        clips: gltf.animations.map(clip => clip.name),
        morphs: Object.keys(vrm.expressions.preset),
      },
      setMaterials: materials.setEnabled,
      setSpeaking: lipsync.setSpeaking,
      setLipsyncTrack: lipsync.setTrack,
      setLipWeights: vowels => lipsync?.setLipWeights(vowels),
      setLipFrame52: values => lipsync?.setLipFrame52(values),
      gesture(name) { gesture = name; gestureAge = 0; },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
