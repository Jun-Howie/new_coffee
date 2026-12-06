import * as T from 'three/webgpu';
import cottonUrl from '../assets/bear-materials/cotton.png?url';
import twillUrl from '../assets/bear-materials/twill.png?url';
import { float, materialColor, materialNormal, normalGeometry, normalView,
  positionGeometry, positionView, positionViewDirection, texture, uv, varying,
  vec2, wgslFn } from 'three/tsl';

// The frontend VRM provides the matte cream skin, facial markings and expression shapes.
// Only garment materials receive a weave, anchored in rest space as the elbow bends.
const profiles = new Map([
  [11, { tile: 'cotton', normal: .72, contrast: .54, rough: .90, sheen: .30 }],
  [12, { tile: 'twill', repeats: [7.5, 7.5], normal: .90, contrast: .74, rough: .84, sheen: .31 }],
  [13, { tile: 'cotton', repeats: [2, 3], normal: .29, contrast: .25, rough: .9, sheen: .24 }]
]);

// Construct the two surface gradients from *deformed* positions. This also works
// on the original UV-less cuffs, including mirrored texture projections.
const yarnSlope = wgslFn(`
fn yarnSlope(p:vec3f, n:vec3f, coord:vec2f, texel:vec2f)->vec3f {
  let dx=dpdx(p); let dy=dpdy(p);
  let rx=cross(dy,n); let ry=cross(n,dx);
  let du=dpdx(coord); let dv=dpdy(coord);
  let t=rx*du.x+ry*dv.x; let b=rx*du.y+ry*dv.y;
  let slope=(texel*2.-1.)*sign(dot(dx,rx));
  return t*inverseSqrt(max(1.e-18,dot(t,t)))*slope.x
       + b*inverseSqrt(max(1.e-18,dot(b,b)))*slope.y;
}`);

function textileSample(tile, profile) {
  function sample(coord) {
    const data = texture(tile, coord);
    const slope = yarnSlope({ p: positionView, n: normalView, coord, texel: data.rg });
    return { data, slope };
  }
  if (profile.repeats) {
    const [u, v] = profile.repeats;
    return sample(uv().mul(vec2(u, v)));
  }
  const p = varying(positionGeometry).mul(7.1);
  const axes = varying(normalGeometry).abs().pow(6);
  const weights = axes.div(axes.x.add(axes.y).add(axes.z).max(.00001));
  const x = sample(p.zy), y = sample(p.xz), z = sample(p.xy);
  const blend = key => x[key].mul(weights.x).add(y[key].mul(weights.y)).add(z[key].mul(weights.z));
  return { data: blend('data'), slope: blend('slope') };
}

function makeMaterial(original, tile, profile) {
  const m = new T.MeshPhysicalNodeMaterial();
  m.name = original.name + ' · textile';
  m.color.copy(original.color);
  m.map = original.map;
  m.vertexColors = original.vertexColors;
  m.side = original.side;
  m.metalness = 0;
  m.roughness = profile.rough;
  m.specularIntensity = profile.tile === 'twill' ? .35 : .23;
  m.normalMap = original.normalMap;
  if (m.normalMap) m.normalScale.copy(original.normalScale).multiplyScalar(.46);
  const { data, slope } = textileSample(tile, profile);
  const modulation = data.b.sub(.5);
  m.normalNode = materialNormal.add(slope.mul(profile.normal)).normalize();
  m.roughnessNode = float(profile.rough).sub(modulation.mul(.11)).clamp(.7, .98);
  // Keep the fabric sheen in the lit diffuse response. The native sheen lobe
  // produces black samples along steep, overlapping skinned surfaces on Metal.
  const grazing = normalView.dot(positionViewDirection).abs().saturate().oneMinus();
  const nap = grazing.pow(2.5).mul(profile.sheen * .30).add(1);
  m.colorNode = materialColor.rgb.mul(modulation.mul(profile.contrast).add(1)).mul(nap);
  return m;
}

export async function prepareBearMaterials(model, parser, signal) {
  const tileUrls = { cotton: cottonUrl, twill: twillUrl };
  const tiles = {};
  const surfaces = [], variants = new Map();
  function setEnabled(enabled) {
    for (const { mesh, original, enhanced } of surfaces) mesh.material = enabled ? enhanced : original;
  }
  function dispose() {
    setEnabled(false);
    for (const material of variants.values()) material.dispose();
    for (const map of Object.values(tiles)) {
      map.dispose();
      map.image.close();
    }
  }
  try {
    const results = await Promise.allSettled(Object.entries(tileUrls).map(async ([name, url]) => {
      const response = await fetch(url, {signal});
      if (!response.ok) throw new Error(`小熊材质加载失败（HTTP ${response.status}）`);
      const blob = await response.blob();
      signal?.throwIfAborted();
      // These packed RGBA channels store yarn slopes and density, including
      // nonzero data where alpha is zero. Decode without color conversion.
      const bitmap = await createImageBitmap(blob, {colorSpaceConversion: 'none', premultiplyAlpha: 'none'});
      const map = new T.Texture(bitmap);
      tiles[name] = map;
      signal?.throwIfAborted();
      map.colorSpace = T.NoColorSpace;
      map.flipY = false;
      map.wrapS = map.wrapT = T.RepeatWrapping;
      map.minFilter = T.LinearMipmapLinearFilter;
      map.anisotropy = 8;
      map.needsUpdate = true;
    }));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    model.traverse(mesh => {
      if (!mesh.isMesh) return;
      const original = mesh.material;
      const profile = profiles.get(parser.associations.get(original)?.materials);
      if (!profile) return;
      let enhanced = variants.get(original);
      if (!enhanced) {
        enhanced = makeMaterial(original, tiles[profile.tile], profile);
        variants.set(original, enhanced);
      }
      surfaces.push({ mesh, original, enhanced });
    });
    setEnabled(true);
    return {setEnabled, dispose};
  } catch (error) {
    dispose();
    throw error;
  }
}
