import { float, mix, positionWorld, smoothstep, texture, uniform, vec2, vec3, vec4 } from 'three/tsl';
import { BREWER_SCALE } from './brew-layout.js';

// The original 20 cm footprint is used on the tabletop. The 24 cm Cycles
// receiver on the ceramic contains RGB illumination gain, including values >1.
const TABLE_FOOTPRINT_WIDTH = .20;
const CERAMIC_RECEIVER_WIDTH = .24;
const HEEL_Y = .00020;
const FULL_LIFT = .024;

async function loadMask(T, url, signal) {
  const response = await fetch(url, {signal});
  if (!response.ok) throw new Error(`接触阴影加载失败（HTTP ${response.status}）`);
  const image = await createImageBitmap(await response.blob(), {colorSpaceConversion:'none'});
  if (signal?.aborted) {
    image.close();
    signal.throwIfAborted();
  }
  const map = new T.Texture(image);
  map.flipY = false;
  map.colorSpace = T.NoColorSpace;
  map.anisotropy = 4;
  map.needsUpdate = true;
  return map;
}

export async function loadCarafeContact(T, signal) {
  const carafe = await loadMask(T, new URL('../assets/tabletop/carafe-contact.png', import.meta.url), signal);
  const maps = [carafe];
  function dispose() {
    for (const map of maps) {
      map.dispose();
      map.image.close();
    }
  }
  let mat, irradiance;
  try {
    mat = await loadMask(T, new URL('../assets/tabletop/lizi-mat-contact.png', import.meta.url), signal);
    maps.push(mat);
    irradiance = await loadMask(T, new URL('../assets/tabletop/carafe-pad-irradiance.png', import.meta.url), signal);
    maps.push(irradiance);
  } catch (error) {
    dispose();
    throw error;
  }
  const inverse = uniform(new T.Matrix4());
  const baseY = uniform(100);
  const fadeHeight = uniform(1);
  const local = inverse.mul(vec4(positionWorld, 1));
  function contactWeight(receiverY) {
    const onFace = smoothstep(.001, .012, positionWorld.y.sub(receiverY).abs()).oneMinus();
    const lift = baseY.sub(receiverY);
    return smoothstep(0, fadeHeight, lift).oneMinus().mul(smoothstep(-.008, -.001, lift)).mul(onFace);
  }

  return {
    sync(vessel) {
      vessel.updateWorldMatrix(true, false);
      const transform = vessel.matrixWorld;
      inverse.value.copy(transform).invert();
      baseY.value = vessel.visible ? transform.elements[13] + HEEL_Y * transform.elements[5] : 100;
      fadeHeight.value = FULL_LIFT * transform.getMaxScaleOnAxis();
    },
    visibility(receiverY) {
      const uv = local.xz.div(TABLE_FOOTPRINT_WIDTH).add(.5);
      return float(1).sub(texture(carafe, uv).r.mul(contactWeight(receiverY)));
    },
    ceramicIrradiance(receiverY) {
      const uv = local.xz.div(CERAMIC_RECEIVER_WIDTH).add(.5);
      const gain = texture(irradiance, uv).rgb.mul(255 / 128);
      return mix(vec3(1), gain, contactWeight(receiverY));
    },
    matOnWorktop() {
      const uv = positionWorld.xz.sub(vec2(0,.022 * BREWER_SCALE)).div(.27 * BREWER_SCALE).add(.5);
      return texture(mat, uv).r.oneMinus();
    },
    dispose,
  };
}
