import {
  attribute, bool, cameraPosition, cameraProjectionMatrix, cameraViewMatrix, cameraWorldMatrix,
  exp, float, max, min, modelWorldMatrix, normalGeometry, positionGeometry, positionLocal, select,
  positionView, positionWorld, transformNormalToView, uniform, uv, varying, vec3,
  viewportOpaqueMipTexture, vec4,
} from 'three/tsl';
import {
  createBrewRadiance, bedAppearance, bedNormal, bedPosition, glassExit, grainNormal,
  poolRelief, profile, surfaceNormal, surfacePosition, wetWindow, coffeeBubbles,
} from './brewer-shaders.js';

import { getPourTiming } from './first-pour.js';
import { firstPoolSpread, remainingBloomFilm } from './lesson-pour.js';
import { firstBloomProfile } from './bloom-profile.js';
import { CARAFE_Y0 } from './brew-layout.js';
import { carafeFootprint } from './carafe-profile.js';

function radiusAt(height) {
  for (let i = 2; i < profile.length; i++) {
    const [r, y] = profile[i];
    if (height <= y) {
      const [previousRadius, previousY] = profile[i - 1];
      return previousRadius + (r - previousRadius) * (height - previousY) / (y - previousY);
    }
  }
  return profile[profile.length - 1][0];
}

function glassMaterial(THREE, level, solidHandle) {
  const material = new THREE.MeshBasicNodeMaterial({
    transparent: true, depthWrite: true, reflectivity: 0, side: THREE.FrontSide,
  });
  material.name = solidHandle ? 'Refractive solid handle' : 'Borosilicate shell';
  // Trace visible studio lights at both interfaces. This preserves thin,
  // feathered diffusers without a second copy baked into a cubemap.
  const mvp = cameraProjectionMatrix.mul(cameraViewMatrix).mul(modelWorldMatrix);
  const opticalPath = glassExit(positionGeometry, normalGeometry, cameraPosition, uv(), level, bool(solidHandle), mvp).toVar();
  const exit = opticalPath.element(0);
  const reflection = opticalPath.element(1).rgb;
  const attenuation = exp(vec3(-0.68, -0.18, -0.31).mul(min(exit.w, 0.30)));
  material.colorNode = viewportOpaqueMipTexture(exit.xy, 0).rgb.mul(exit.z).mul(attenuation).add(reflection);
  return material;
}

export function setupBrewer(THREE, root, dripperPool) {
  const level = uniform(profile[0][1]);
  const radius = uniform(profile[1][0]);
  const rimHeight = uniform(profile[0][1]);
  const footprint = uniform(1);
  const firstFiltrate = uniform(1);
  const outflow = uniform(0);
  const time = uniform(0);
  const filterTimes = uniform(new THREE.Vector4());
  const filterPeak = uniform(.34);
  const tailAges = uniform(new THREE.Vector2(-1,-1));
  const bedParams = uniform(new THREE.Vector4());
  const bloomCap = uniform(new THREE.Vector4());
  const foamTravel = uniform(0);
  const impact = uniform(new THREE.Vector2());

  const glass = glassMaterial(THREE, level, false);
  const grip = glassMaterial(THREE, level, true);
  const wall = new THREE.MeshBasicNodeMaterial({ reflectivity: 0 });
  // Collapse the dry rings to the current contact line. This joins the wall
  // to the raised meniscus and gives even the initial puddle a closed edge.
  const ringRadius = positionGeometry.xz.length();
  const wetRadius = select(positionGeometry.y.greaterThan(rimHeight),radius,min(radius,ringRadius.mul(footprint)));
  const wetXZ = positionGeometry.xz.mul(wetRadius.div(max(.00001,ringRadius)));
  wall.positionNode = vec3(wetXZ.x,min(positionGeometry.y,rimHeight),wetXZ.y);
  const liquidRay = positionWorld.sub(cameraPosition).normalize();
  wall.colorNode = createBrewRadiance({point:positionWorld.sub(vec3(0,CARAFE_Y0,0)),ray:liquidRay,normal:normalGeometry.normalize(),
    height:level,footprint,firstFiltrate,surface:bool(false)});

  const surface = new THREE.MeshBasicNodeMaterial({ reflectivity: 0 });
  surface.positionNode = surfacePosition(positionGeometry, radius, level, outflow, time, filterTimes, filterPeak, tailAges);
  const liquidNormal = varying(surfaceNormal(positionGeometry.xz.mul(radius), radius, level, outflow, time, filterTimes, filterPeak, tailAges)).normalize();
  surface.colorNode = createBrewRadiance({point:positionWorld.sub(vec3(0,CARAFE_Y0,0)),ray:liquidRay,normal:liquidNormal,
    height:level,footprint,firstFiltrate,surface:bool(true)})
    .add(coffeeBubbles(positionWorld.xz,radius,time,filterTimes,filterPeak));

  function coatGroundsOrWater(material, isWater, radial, baseNormal, displacement = float(0)) {
    // Both meshes share the bed's horizontal axes. Sample after the wet edge
    // expands against the paper so foam stays registered across the waterline.
    const appearance = bedAppearance(positionLocal.xz, bedParams, impact, bloomCap, foamTravel, bool(isWater), radial).toVar();
    const coating = appearance.element(1);
    material.normalNode = grainNormal(positionView, baseNormal, coating.y.add(displacement));
    const worldNormal = cameraWorldMatrix.mul(vec4(material.normalNode,0)).xyz.normalize();
    material.emissiveNode = wetWindow(worldNormal,cameraPosition.sub(positionWorld).normalize()).mul(appearance.element(2).x);
    material.colorNode = appearance.element(0);
    material.roughnessNode = max(coating.x, 0.12);
    material.iorNode = coating.z;
  }
  const bed = new THREE.MeshPhysicalNodeMaterial({ envMapIntensity: 1.15 });
  bed.positionNode = bedPosition(positionGeometry, bedParams, impact, bloomCap);
  const baseNormal = transformNormalToView(varying(bedNormal(positionGeometry.xz, bedParams, impact, bloomCap))).normalize();
  coatGroundsOrWater(bed, false, float(0), baseNormal);
  if (dripperPool) {
    const coffee = new THREE.MeshPhysicalNodeMaterial({ name: 'Coffee above the grounds', envMapIntensity: 1.15 });
    const radial = attribute('poolRadius', 'float');
    const relief = poolRelief(positionGeometry.xz, radial, bedParams, impact);
    coffee.positionNode = positionGeometry.add(vec3(0,relief,0));
    coatGroundsOrWater(coffee, true, radial, transformNormalToView(normalGeometry).normalize(), relief);
    dripperPool.mesh.material = coffee;
  }

  const liquidMeshes = [];
  root.traverse(mesh => {
    if (!mesh.isMesh) return;
    const name = (mesh.userData.sourceName || mesh.name).toLowerCase();
    if (name.startsWith('blown glass')) {
      mesh.material = glass; mesh.renderOrder = 3; mesh.castShadow = false;
    } else if (name.startsWith('fused solid glass')) {
      mesh.material = grip; mesh.renderOrder = 4; mesh.castShadow = false;
    } else if (name.startsWith('amber coffee')) {
      mesh.material = wall; mesh.renderOrder = 2; mesh.castShadow = false;
      liquidMeshes.push(mesh);
    } else if (name.startsWith('coffee surface')) {
      mesh.material = surface; mesh.renderOrder = 2; mesh.castShadow = false; mesh.frustumCulled = false;
      liquidMeshes.push(mesh);
    } else if (name.startsWith('blooming wet')) {
      mesh.material = bed;
    } else if (name.startsWith('printed capacity')) {
      mesh.material.transparent = true; mesh.renderOrder = 5; mesh.castShadow = false;
    }
  });
  return ({ t, flow, outflow: draining, level: liquidY, carafeFilled, carafeMillilitres = 10*carafeFilled, bedX, bedZ, wetness, bloom,
    round = 1, bedFlow = flow, bedTime = t, bedDrain = 0, bedFill = 0, bedBloomMix, waterGrams = 0, bedWaterGrams = waterGrams,
    tailDropAges, waterTime = t, foamOffset = 0, filterCloseOffset = 0, looping = false }) => {
    level.value = liquidY;
    dripperPool?.update(bedFill, firstPoolSpread(bedWaterGrams), bedTime);
    for (const mesh of liquidMeshes) mesh.visible = carafeFilled > .001;
    const base = profile[0][1];
    const visibleLevel = Math.max(base + .0008, liquidY);
    footprint.value = carafeFootprint(carafeMillilitres);
    firstFiltrate.value = 1 - THREE.MathUtils.smoothstep(carafeMillilitres,10,45);
    const poolRadius = radiusAt(visibleLevel) * footprint.value;
    const contactRise = Math.min(.0065,.6*(visibleLevel-base)) * THREE.MathUtils.smoothstep(poolRadius,.015,.13);
    rimHeight.value = visibleLevel + contactRise;
    radius.value = radiusAt(rimHeight.value) * footprint.value;
    time.value = waterTime;
    outflow.value = draining;
    const timing = getPourTiming(round);
    if (looping) {
      filterTimes.value.set(timing.filter[0], timing.filter[1], 1e5, 1e5 + 1);
    } else {
      const [rise, steady, close, end] = timing.filter;
      filterTimes.value.set(rise, steady, close + filterCloseOffset, end + filterCloseOffset);
    }
    filterPeak.value = timing.filterPeak;
    tailAges.value.set(tailDropAges?.[0] ?? -1,tailDropAges?.[1] ?? -1);
    // The powder mesh has a local radius of 0.5 before the gear scale is applied.
    impact.value.set(.5 * bedX, .5 * bedZ);
    bedParams.value.set(bedTime, bedFlow, wetness, bloom);
    foamTravel.value = bedWaterGrams + foamOffset;
    const skin = bedBloomMix ?? (round === 1 ? 1 : round === 2 ? remainingBloomFilm(bedFill) : 0);
    if (skin > 0) {
      const [coverage, height] = firstBloomProfile(bedTime,bloom);
      bloomCap.value.set(coverage,height,skin,bedDrain);
    } else bloomCap.value.set(0,0,0,bedDrain);
  };
}
