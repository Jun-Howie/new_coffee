import { loadDoseCache } from './baked-dose.js';
import { abs, clamp, dot, exp, float, normalView, positionGeometry, positionViewDirection, screenUV, vec2, vec3, viewportOpaqueMipTexture } from 'three/tsl';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import gearUrl from '../assets/brew-gear.glb?url';
import tastingCupUrl from '../assets/tasting-cup.glb?url';
import standUrl from '../assets/filter-stand-seamless.glb?url';
import dripperStandUrl from '../assets/dripper-stand-c.glb?url';
import stockUrl from '../assets/folded-filter-stock.glb?url';
import paperClothUrl from '../assets/paper-cloth.json?url';
import { embeddedImages } from '../bear/embedded-images.js';
import { profile as carafeInnerProfile } from './brewer-shaders.js';
import {createPaperSurface} from './paper-surface.js';
import {createPaperCloth} from './paper-cloth.js';
import {createRigidPaper} from './paper-rigid.js';
import { dressFilterStand } from './filter-stand.js';
import { fitDripperStand } from './dripper-stand.js';
import { createDripperPool } from './dripper-pool.js';
import { createWoodFinish } from './wood-finish.js';
import { createSteelFinish } from './steel-finish.js';
import { KETTLE_BORE_AXIS } from './first-pour.js';

import {BREWER_SCALE, CARAFE_Y0, DRIPPER_Y0, PAPER_Y0} from './brew-layout.js';
export {BREWER_SCALE, CARAFE_Y0, DRIPPER_Y0, PAPER_Y0};
export const KETTLE_SCALE = 7.75;
export const KETTLE_LOCAL_Y = -0.378;

function makeStudioGlassMaterial(T, sourceMat, meshName, isCarafe) {
  const isHandle = meshName.toLowerCase().includes('loop');
  const clearWall = isCarafe && !isHandle;
  // RenderPipeline's pass() populates viewportOpaqueMipTexture for transparent materials.
  // Combine PBR studio softbox/specular reflections (diffuse=0) with physical 3D-normal
  // screen-space refraction + smoked Beer-Lambert attenuation in emissiveNode.
  const glass = new T.MeshPhysicalNodeMaterial({
    color: 0x000000,
    roughness: Math.max(0.036, sourceMat.roughness ?? 0.040),
    ior: sourceMat.ior || 1.49,
    metalness: 0,
    specularIntensity: 1.0,
    envMapIntensity: clearWall ? 1.0 : (isHandle ? 2.15 : 1.95),
    transparent: true,
    opacity: 1,
    depthWrite: true,
    side: T.FrontSide,
  });
  glass.name = sourceMat.name || 'Brew gear glass';
  const n = normalView.normalize();
  const ndotv = abs(dot(n, positionViewDirection.normalize())).clamp(0, 1);
  const grazing = float(1).sub(ndotv);
  const fresnel = float(0.040).add(float(0.960).mul(grazing.pow(5)));

  // A thin, smooth front wall transmits nearly straight through to the coffee drops.
  const refractAmt = clearWall ? 0.003 : 0.014;
  const offset = vec2(n.x.negate(), n.y).mul(refractAmt);
  const sampleUV = clamp(screenUV.add(offset), vec2(0.002), vec2(0.998));
  const backdrop = viewportOpaqueMipTexture(sampleUV, 0).rgb;

  // The thicker loop and grazing edges retain more of the glass tint.
  const opticalPath = float(1.0).add(grazing.pow(2.0).mul(isHandle ? 1.4 : 2.1));
  const absorb = isCarafe
    ? (isHandle ? vec3(-0.38, -0.35, -0.32) : vec3(-0.055, -0.042, -0.037))
    : vec3(-0.22, -0.20, -0.18);
  const tint = exp(absorb.mul(opticalPath));
  glass.emissiveNode = backdrop.mul(tint).mul(fresnel.oneMinus());
  return glass;
}

function findRoot(asset, name) {
  const alt = name.replaceAll(' ', '_');
  const hit = asset.children.find(c => c.userData.name === name || c.name === name || c.name === alt);
  if (!hit) throw new Error('器具模型缺少根节点：' + name);
  return hit;
}

export async function installBrewGear(T, roots, { signal, materialLibrary, paperPhysics, includeDose = true } = {}) {
  const ownedImages = [];
  const replacedMaterials = new Set();
  let paperCloth, paperSurface;

  function dispose() {
    paperCloth?.dispose();
    paperSurface?.dispose();
    for (const mat of replacedMaterials) mat.dispose();
    replacedMaterials.clear();
    for (const texture of ownedImages) {
      texture.dispose();
      texture.image?.close?.();
    }
    ownedImages.length = 0;
  }

  try {
    const loader = new GLTFLoader().register(embeddedImages(ownedImages, signal));
    const url = new URL(gearUrl, import.meta.url);
    const rigid=paperPhysics!=='cloth';
    const physicsUrl=rigid ? new URL('../assets/paper-rigid.json',import.meta.url) : new URL(paperClothUrl,import.meta.url);
    const cupUrl = new URL(tastingCupUrl, import.meta.url);
    const rackUrl = new URL(standUrl, import.meta.url);
    const stockAssetUrl = new URL(stockUrl, import.meta.url);
    const dripperStandAssetUrl = new URL(dripperStandUrl, import.meta.url);
    const [response,physicsResponse,cupResponse,rackResponse,stockResponse,dripperStandResponse] = await Promise.all([
      fetch(url,{signal}),fetch(physicsUrl,{signal}),fetch(cupUrl,{signal}),fetch(rackUrl,{signal}),fetch(stockAssetUrl,{signal}),
      fetch(dripperStandAssetUrl,{signal}),
    ]);
    if (!response.ok) throw new Error(`器具模型加载失败（HTTP ${response.status}）`);
    if (!physicsResponse.ok) throw new Error(`滤纸物理缓存加载失败（HTTP ${physicsResponse.status}）`);
    if (!cupResponse.ok) throw new Error(`品尝杯模型加载失败（HTTP ${cupResponse.status}）`);
    if (!rackResponse.ok) throw new Error(`滤纸架模型加载失败（HTTP ${rackResponse.status}）`);
    if (!stockResponse.ok) throw new Error(`滤纸叠模型加载失败（HTTP ${stockResponse.status}）`);
    if (!dripperStandResponse.ok) throw new Error(`滤杯架模型加载失败（HTTP ${dripperStandResponse.status}）`);
    const [bytes,physicsData,doseCache,cupBytes,rackBytes,stockBytes,dripperStandBytes] = await Promise.all([
      response.arrayBuffer(),physicsResponse.json(),includeDose ? loadDoseCache(signal) : null,cupResponse.arrayBuffer(),rackResponse.arrayBuffer(),stockResponse.arrayBuffer(),
      dripperStandResponse.arrayBuffer(),
    ]);
    signal?.throwIfAborted();
    const [gltf,cupAsset,rackAsset,stockAsset,dripperStandAsset] = await Promise.all([
      loader.parseAsync(bytes, new URL('.',url).href),
      loader.parseAsync(cupBytes, new URL('.',cupUrl).href),
      loader.parseAsync(rackBytes, new URL('.',rackUrl).href),
      loader.parseAsync(stockBytes, new URL('.',stockAssetUrl).href),
      loader.parseAsync(dripperStandBytes, new URL('.',dripperStandAssetUrl).href),
    ]);
    signal?.throwIfAborted();

    const asset = gltf.scene;
    const tastingCup = findRoot(cupAsset.scene, 'Ochre tasting cup');
    tastingCup.name = 'Ochre tasting cup';
    tastingCup.traverse(mesh => {
      if (!mesh.isMesh) return;
      mesh.castShadow = mesh.receiveShadow = true;
      const paperStock = mesh.material;
      paperStock.roughness = .94;
      paperStock.specularIntensity = .17;
      if (paperStock.name === 'Unbleached white cupstock') {
        // The turned-under foot is shaded by the overhanging wall. Keep the
        // exposed lip and the inside of the cup in their original white stock.
        const positions = mesh.geometry.getAttribute('position');
        const colors = new Float32Array(positions.count * 3);
        for (let i = 0; i < positions.count; i++) {
          const exposed = T.MathUtils.smoothstep(positions.getY(i), 0, .010);
          colors.fill(.52 + .48 * exposed, 3 * i, 3 * i + 3);
        }
        mesh.geometry.setAttribute('color', new T.BufferAttribute(colors, 3));
        paperStock.vertexColors = true;
      }
    });
    const carafe = findRoot(asset, 'Carafe');
    const dripper = findRoot(asset, 'Dripper');
    const dripperStand = fitDripperStand(T, findRoot(dripperStandAsset.scene,'C · Y-foot dripper stand'));
    const paper = findRoot(asset, 'Filter paper');
    const filterStand = dressFilterStand(T, findRoot(rackAsset.scene,'Trapezoid filter paper stand'),
      findRoot(stockAsset.scene,'Folded filters remaining in stand'),
      paper.children.find(mesh => /folded.cone/i.test(mesh.name)).material);
    const kettle = findRoot(asset, 'Kettle');

    // Resolve KHR_materials_variants "Damp paper" so seated filter shows wet 16-rib contact streaks.
    const variants = gltf.parser.json.extensions?.KHR_materials_variants?.variants || [];
    const dampIdx = variants.findIndex(v => v.name === 'Damp paper');
    const dampMap = new Map();
    if (dampIdx >= 0) {
      for (const child of paper.children) {
        const mappings = child.userData.gltfExtensions?.KHR_materials_variants?.mappings || [];
        const hit = mappings.find(entry => entry.variants.includes(dampIdx));
        if (hit) {
          const wetMat = await gltf.parser.getDependency('material', hit.material);
          signal?.throwIfAborted();
          // Keep damp filter paper in opaque pass so transmissive glass dripper refracts it.
          wetMat.transmission = 0;
          wetMat.transparent = false;
          wetMat.side = T.DoubleSide;
          wetMat.roughness = Math.max(0.58, wetMat.roughness ?? 0.68);
          dampMap.set(child, wetMat);
        }
      }
    }

    // Hide old placeholder carafe/dripper/paper in roots.brewer while keeping liquid & blooming bed.
    const KEEP_BREWER = ['amber coffee', 'coffee surface', 'blooming wet'];
    let coffeeColumnMesh = null;
    let coffeeBedMesh = null;
    for (const child of [...roots.brewer.children]) {
      const lname = (child.name || '').toLowerCase();
      if (KEEP_BREWER.some(prefix => lname.startsWith(prefix))) {
        if (lname.startsWith('amber coffee')) coffeeColumnMesh = child;
        if (!lname.startsWith('blooming wet')) child.position.y += CARAFE_Y0;
        if (lname.startsWith('blooming wet')) coffeeBedMesh = child;
        continue;
      }
      child.visible = false;
    }

    if (coffeeColumnMesh) {
      coffeeColumnMesh.geometry.dispose();
      // Match the coffee wall to the same smooth section used by its surface and optics.
      const meridian = carafeInnerProfile.map(([radius, height]) => new T.Vector2(radius, height));
      coffeeColumnMesh.geometry = new T.LatheGeometry(meridian, 120);
      coffeeColumnMesh.renderOrder = 0;
    }
    // A level bed is about 75 mm above the wooden foot. The physics cache
    // supplies the exact surface height when the grounds are present.
    const bedCenter = new T.Vector3(0, DRIPPER_Y0 + .0752 * BREWER_SCALE, 0);
    let bedRadius = .335;
    if (coffeeBedMesh) {
      coffeeBedMesh.scale.set(0.67, 1.0, 0.67);
      coffeeBedMesh.geometry.computeBoundingBox();
      const bounds = coffeeBedMesh.geometry.boundingBox;
      coffeeBedMesh.position.set(0,(doseCache?.surfaceY ?? bedCenter.y)-bounds.min.y*coffeeBedMesh.scale.y,0);
      if(doseCache) {
        coffeeBedMesh.scale.x=coffeeBedMesh.scale.z=2*doseCache.radius/(bounds.max.x-bounds.min.x);
      }
      bedCenter.set((bounds.min.x + bounds.max.x) / 2, bounds.min.y, (bounds.min.z + bounds.max.z) / 2)
        .multiply(coffeeBedMesh.scale).add(coffeeBedMesh.position);
      bedRadius = .5 * Math.min((bounds.max.x - bounds.min.x) * coffeeBedMesh.scale.x,
        (bounds.max.z - bounds.min.z) * coffeeBedMesh.scale.z);
    }

    // Mount the smooth glass carafe (rotate PI so glass C-handle faces +X, spout faces -X).
    carafe.position.set(0, CARAFE_Y0, 0);
    carafe.rotation.set(0, Math.PI, 0);
    carafe.scale.setScalar(BREWER_SCALE);

    // The walnut saucer sits on the glass carafe mouth during brewing.
    dripper.position.set(0, DRIPPER_Y0, 0);
    dripper.rotation.set(0, 0, 0);
    dripper.scale.setScalar(BREWER_SCALE);

    // Keep the nominal wet mount before the dry rigid cone settles in the glass.
    paper.position.set(0, PAPER_Y0, 0);
    paper.rotation.set(0, 0.65, 0);
    paper.scale.setScalar(BREWER_SCALE);
    paper.updateMatrix();
    const nominalPose=paper.matrix.clone();
    for(const mesh of paper.children) {
      if(!mesh.isMesh)continue;
      mesh.castShadow=mesh.receiveShadow=true;
      mesh.material.side=T.DoubleSide;
      replacedMaterials.add(mesh.material);
      const wet=dampMap.get(mesh);
      if(wet)replacedMaterials.add(wet);
    }
    const paperRigid=rigid ? createRigidPaper(T,paper,dripper,physicsData) : null;
    paperSurface=createPaperSurface(T,{paper,dripper,nominalPose,dampMap,materialLibrary,
      dryKey:rigid?'DryOpen':'Seated'});
    if (!rigid) paperCloth=createPaperCloth(T,paper,physicsData);

    let walnutFinish;
    const configureBrewerMesh = (root, glassOrder) => {
      root.traverse(o => {
        if (!o.isMesh) return;
        const m = o.material;
        if (m && (m.transmission || 0) > 0.5) {
          replacedMaterials.add(m);
          o.material = makeStudioGlassMaterial(T, m, o.name, root === carafe);
          o.castShadow = false;
          o.receiveShadow = false;
          o.renderOrder = o.name.toLowerCase().includes('loop') ? glassOrder + 1 : glassOrder;
        } else {
          if (m.name === 'Oiled wooden base') {
            walnutFinish ??= createWoodFinish(T, m, o);
            replacedMaterials.add(m);
            o.material = walnutFinish;
          }
          o.castShadow = true;
          o.receiveShadow = true;
          o.renderOrder = 0;
        }
      });
    };
    configureBrewerMesh(carafe, 3);
    configureBrewerMesh(dripper, 5);

    roots.brewer.add(carafe, dripper, paper);

    // Replace old placeholder kettle inside kettlePivot with new brushed stainless + beech gooseneck kettle.
    let pivot = null;
    roots.kettle.traverse(o => {
      if (o.userData.role === 'kettlePivot') pivot = o;
    });
    if (!pivot) throw new Error('水壶模型缺少握持定位点');
    for (const child of [...pivot.children]) {
      child.visible = false;
    }

    kettle.position.set(0, KETTLE_LOCAL_Y, 0);
    kettle.rotation.set(0, 0, 0);
    kettle.scale.setScalar(KETTLE_SCALE);
    kettle.traverse(o => {
      if (!o.isMesh) return;
      o.castShadow = true;
      o.receiveShadow = true;
      const source = o.material;
      if (source.metalness > .5) {
        o.material = createSteelFinish(T, source, o);
      } else if (source.name.includes('beech')) {
        o.material = createWoodFinish(T, source, o);
      } else {
        o.material = materialLibrary.fromMaterial(source);
        // All rigid parts must refresh their per-object transforms on the
        // first draw after a seek or camera cut, including stationary frames.
        o.material.positionNode = positionGeometry;
      }
      replacedMaterials.add(source);
    });
    pivot.add(kettle);
    pivot.updateMatrixWorld(true);

    const pourOrigin = kettle.getObjectByName('Pour origin') || kettle.getObjectByName('Pour_origin');
    const spoutMouth = new T.Vector3(-0.1518 * KETTLE_SCALE, 0.1189 * KETTLE_SCALE + KETTLE_LOCAL_Y, 0);
    if (pourOrigin) {
      spoutMouth.copy(pourOrigin.position).multiplyScalar(KETTLE_SCALE);
      spoutMouth.y += KETTLE_LOCAL_Y;
    }
    // Blender's marker is the foremost vertex of the steel, at the *outside*
    // of the low tip. At that x the inner floor is 0.9 mm higher. Leave room
    // above it for the radius of the water as it clears the bevel.
    spoutMouth.y += 0.00385 * KETTLE_SCALE;
    const mouthDirection = new T.Vector3(...KETTLE_BORE_AXIS);
    // The cut spans 8.45 mm along x. Include the sheltered bore behind it.
    roots.kettle.userData.spoutInletLength = 0.010 * KETTLE_SCALE;
    // Wrap Bearista's right paw comfortably around the mid-shaft of the pale beech handle.
    const handleGrip = new T.Vector3(0.083 * KETTLE_SCALE, 0.060 * KETTLE_SCALE + KETTLE_LOCAL_Y, 0.002);

    roots.kettle.userData.spoutMouth = [spoutMouth.x, spoutMouth.y, spoutMouth.z];
    roots.kettle.userData.mouthDirection = [mouthDirection.x, mouthDirection.y, mouthDirection.z];
    roots.kettle.userData.useNewGear = true;
    // The steel body's lowest mesh vertex is at y=0 in kettle-local space.
    roots.kettle.userData.firstPourGeometry = { bottomY: KETTLE_LOCAL_Y, bedCenter: bedCenter.toArray(), bedRadius };

    // Align outlet drip stream directly beneath the seated wet filter paper tip.
    roots.outlet.traverse(o => {
      if (o.userData.role === 'outletThread') {
        o.position.set(0, PAPER_Y0 + 0.0110 * BREWER_SCALE, 0);
      }
    });

    const gear = {
      carafe,
      dripper,
      dripperStand,
      paper,
      paperRigid,
      filterStand,
      doseCache,
      samplePaperCloth(time){paperCloth?.sample(time);},
      setPaperWet(amount){if(amount<=0)paperSurface.setDry();else paperSurface.sample(12.5*amount);},
      samplePaperRinse:paperSurface.sample,
      paperWallPoint:paperSurface.wallPoint,
      kettle, tastingCup,
      spoutMouth,
      mouthDirection,
      handleGrip,
      dispose,
    };
    if (coffeeBedMesh && doseCache) {
      gear.dripperPool = createDripperPool(T, gear, coffeeBedMesh, coffeeBedMesh.material);
    }
    return gear;
  } catch (error) {
    dispose();
    throw error;
  }
}
