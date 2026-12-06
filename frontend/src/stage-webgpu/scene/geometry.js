import sceneUrl from '../assets/scene.json?url';
import geometryUrl from '../assets/geometry.bin?url';

export async function loadGeometry(T, signal) {
  const [manifest, geometry] = await Promise.all([
    fetch(sceneUrl, { signal }), fetch(geometryUrl, { signal }),
  ]);
  if (!manifest.ok || !geometry.ok) {
    throw new Error(`场景几何加载失败（HTTP ${manifest.status}/${geometry.status}）`);
  }
  const [description, binary] = await Promise.all([manifest.json(), geometry.arrayBuffer()]);
  const geometries = description.geometry.map(surfaces => surfaces.map(s => {
    const g = new T.BufferGeometry();
    for (const [name, count] of [['position',3],['normal',3],['uv',2]]) {
      if (s[name]) g.setAttribute(name, new T.BufferAttribute(new Float32Array(binary, s[name][0], s[name][1] / 4), count));
    }
    g.setIndex(new T.BufferAttribute(new Uint32Array(binary,s.index[0],s.index[1]/4),1));
    return g;
  }));
  const color = rgb => new T.Color().setRGB(...rgb, T.SRGBColorSpace);
  function standard(m) {
    return new T.MeshStandardMaterial({
      color: color(m.albedo || [.50,.50,.50]), roughness: m.roughness ?? .5, metalness:m.metalness ?? 0,
      emissive:color(m.emissive || [0,0,0]), emissiveIntensity:m.emissiveIntensity ?? 1,
      side:m.doubleSided ? T.DoubleSide : T.FrontSide
    });
  }
  function node(d) {
    let out;
    if (d.mesh !== undefined) {
      const parts = geometries[d.mesh].map((g,i) => {
        const m = new T.Mesh(g,standard(d.materials[i] || {}));
        m.castShadow = d.castShadow;
        m.receiveShadow = true;
        return m;
      });
      if (parts.length === 1) out = parts[0];
      else { out = new T.Group(); out.add(...parts); }
    } else out = new T.Group();
    out.name = d.name;
    out.userData = {godotName:d.name, role:d.role, godotLayers:d.godotLayers, spoutMouth:d.spoutMouth, mouthDirection:d.mouthDirection};
    const matrix = new T.Matrix4().fromArray(d.basis.flatMap((column,i)=>[...column,i === 3 ? 1 : 0]));
    matrix.decompose(out.position,out.quaternion,out.scale);
    out.visible = d.visible && d.godotLayers !== 4;
    for (const child of d.children) out.add(node(child));
    return out;
  }
  return Object.fromEntries(Object.entries(description.roots).map(([k,d])=>[k,node(d)]));
}
