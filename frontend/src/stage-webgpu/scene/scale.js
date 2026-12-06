import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { texture } from 'three/tsl';
import matUrl from '../assets/lizi-ceramic-mat.glb?url';
import { embeddedImages } from '../bear/embedded-images.js';
import { BREWER_SCALE, MAT_TOP_Y, TABLE_Y } from './brew-layout.js';

export { MAT_TOP_Y, TABLE_Y } from './brew-layout.js';

export async function installBrewMat(T, roots, { signal, carafeContact }) {
  const ownedImages = [];
  const surfaceMaps = new Set();
  function dispose() {
    for (const map of surfaceMaps) map.dispose();
    surfaceMaps.clear();
    for (const image of ownedImages) {
      image.dispose();
      image.image?.close?.();
    }
    ownedImages.length = 0;
  }

  try {
    const loader = new GLTFLoader().register(embeddedImages(ownedImages, signal));
    const url = new URL(matUrl, import.meta.url);
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`陶瓷垫模型加载失败（HTTP ${response.status}）`);
    const bytes = await response.arrayBuffer();
    signal?.throwIfAborted();
    const { scene: model } = await loader.parseAsync(bytes, new URL('.', url).href);
    signal?.throwIfAborted();
    model.name = 'Lizi brew mat';
    model.traverse(object => {
      if (!object.isMesh) return;
      const glaze = object.material;
      const surface = new T.MeshPhysicalNodeMaterial({
        roughness: glaze.roughness,
        metalness: glaze.metalness,
        ior: glaze.ior,
        clearcoat: glaze.clearcoat,
        clearcoatRoughness: glaze.clearcoatRoughness,
      });
      surface.name = glaze.name;
      glaze.map.anisotropy = 8;
      surfaceMaps.add(glaze.map);
      surface.colorNode = texture(glaze.map).rgb.mul(carafeContact.ceramicIrradiance(MAT_TOP_Y));
      glaze.dispose();
      object.material = surface;
      // Its contact with the desktop has already been baked from this mesh.
      object.castShadow = false;
      object.receiveShadow = true;
    });
    for (const child of roots.scale.children) child.visible = false;
    model.position.y = TABLE_Y;
    model.scale.setScalar(BREWER_SCALE);
    roots.scale.add(model);
    return { model, tableY:TABLE_Y, topY:MAT_TOP_Y, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
