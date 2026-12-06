import { float, mix, mx_noise_float, positionGeometry, smoothstep, texture, uv, vec3 } from 'three/tsl';

// U follows each revolution on the turned parts and wraps across the drawn
// tube. The broader specular lobe lies across, rather than along, the grain.
export function createSteelFinish(T, source, mesh) {
  const body = source.name === 'Brushed stainless steel | body';
  const lid = source.name === 'Satin stainless steel';
  const spout = source.name === 'Drawn satin stainless steel';
  const joint = source.name === 'Darkened steel';
  const turned = body || lid;
  const material = new T.MeshPhysicalNodeMaterial({
    name: source.name,
    color: new T.Color(.60, .605, .61),
    metalness: 1,
    roughness: spout ? .23 : .34,
    anisotropy: joint ? 0 : turned ? .36 : spout ? .20 : .24,
    anisotropyRotation: turned ? Math.PI / 2 : 0,
    envMapIntensity: spout ? .71 : .82,
    side: T.DoubleSide,
  });
  material.positionNode = positionGeometry;
  if (joint) {
    material.color.copy(source.color);
    material.metalness = source.metalness;
    material.roughness = source.roughness;
    return material;
  }
  // Unit tangents keep the anisotropic lobe stable as the camera crosses the
  // cylindrical UV seam or the cut tip passes across a grazing angle.
  if (!mesh.geometry.hasAttribute('tangent')) mesh.geometry.computeTangents();
  const brush = mx_noise_float(positionGeometry.mul(vec3(78, 32, 78))).mul(.027);
  if (turned) {
    // Retain the baked stamping, machining normals and roughness grain. The
    // two albedo maps have different sRGB base levels; calibrate them to the
    // same uncoated steel reflectance in linear light.
    material.colorNode = texture(source.map).rgb.mul(body ? vec3(2.08, 1.92, 1.76) : vec3(1.95, 1.81, 1.68));
    material.roughnessNode = texture(source.roughnessMap).g.mul(.83).add(body ? .079 : .064).add(brush);
    material.normalMap = source.normalMap;
    material.normalScale.copy(source.normalScale).multiplyScalar(2);
  } else {
    material.roughnessNode = float(material.roughness).add(brush);
    if (spout) {
      // The returned half of the UV strip lines the hollow bore. Its deep
      // surface sees little of the room; the sawn edge still catches light.
      material.aoNode = mix(.16, 1, smoothstep(.40, .49, uv().y));
    }
  }
  return material;
}
