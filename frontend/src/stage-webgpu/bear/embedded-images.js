// GLTFLoader still applies the glTF sampler, KHR_texture_transform and color space.
// Seed its image cache before material creation so embedded VRM images decode in
// memory under the host's same-origin CSP.
import { Texture } from 'three/webgpu';

export function embeddedImages(ownedImages, signal) {
  return parser => ({
    // The owning Bearista loader reads the required VRM humanoid and expression
    // bindings from this parser immediately after the scene is constructed.
    name: 'VRMC_vrm',
    async beforeRoot() {
      const results = await Promise.allSettled((parser.json.images ?? []).map(async (image, index) => {
        if (image.bufferView === undefined) return;
        const bytes = await parser.getDependency('bufferView', image.bufferView);
        signal?.throwIfAborted();
        const bitmap = await createImageBitmap(new Blob([bytes], {type: image.mimeType}), {
          premultiplyAlpha: 'none',
          colorSpaceConversion: 'none',
        });
        const texture = new Texture(bitmap);
        texture.needsUpdate = true;
        texture.userData.mimeType = image.mimeType;
        ownedImages.push(texture);
        signal?.throwIfAborted();
        parser.sourceCache[index] = Promise.resolve(texture);
      }));
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
    },
  });
}
