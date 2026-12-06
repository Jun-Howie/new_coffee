import { attribute, float, modelWorldMatrix, normalGeometry, normalView, positionGeometry, positionView, vec3, wgsl, wgslFn } from 'three/tsl';

// GLB positions are in metres. For the bent handle, unroll each swept cross
// section about its centreline before sampling the wood. Its underside, ends
// and outer curve then cut through the same fibres.
function handleStock(T, geometry) {
  const { position, uv } = geometry.attributes;
  const sections = new Map();
  for (let i = 0; i < position.count; i++) {
    const u = uv.getX(i);
    if (!sections.has(u)) sections.set(u, new T.Box2());
    const box = sections.get(u);
    const x = position.getX(i), y = position.getY(i);
    box.min.x = Math.min(box.min.x, x); box.max.x = Math.max(box.max.x, x);
    box.min.y = Math.min(box.min.y, y); box.max.y = Math.max(box.max.y, y);
  }
  const keys = [...sections.keys()].sort((a,b) => a-b);
  const centres = keys.map(u => sections.get(u).getCenter(new T.Vector2()));
  let length = 0;
  const frames = new Map();
  for (let j = 0; j < keys.length; j++) {
    if (j) length += centres[j].distanceTo(centres[j-1]);
    const direction = centres[Math.min(j+1,keys.length-1)].clone()
      .sub(centres[Math.max(j-1,0)]).normalize();
    frames.set(keys[j], { centre: centres[j], direction, length });
  }
  const stock = new T.Float32BufferAttribute(new Float32Array(position.count*3),3);
  for (let i = 0; i < position.count; i++) {
    const { centre, direction, length } = frames.get(uv.getX(i));
    const across = (position.getX(i)-centre.x)*direction.y - (position.getY(i)-centre.y)*direction.x;
    stock.setXYZ(i,length*1000,across*1000,position.getZ(i)*1000);
  }
  geometry.setAttribute('handleWoodPosition', stock);
  return attribute('handleWoodPosition','vec3');
}

const noise = wgsl(`
fn wood_cell(c:vec2f) -> f32 {
  var h=fract(c.xyx*vec3f(.1031,.1030,.0973));
  h+=dot(h,h.yzx+33.33);
  return fract((h.x+h.y)*h.z);
}
fn wood_noise(p:vec2f) -> f32 {
  let i=floor(p);
  let f=fract(p);
  let t=f*f*(3.0-2.0*f);
  return mix(mix(wood_cell(i),wood_cell(i+vec2f(1,0)),t.x),
             mix(wood_cell(i+vec2f(0,1)),wood_cell(i+vec2f(1,1)),t.x),t.y);
}
fn wood_detail(p:vec2f) -> f32 {
  let footprint=fwidth(p);
  let contrast=1.0-smoothstep(.35,1.35,max(footprint.x,footprint.y));
  return (wood_noise(p)-.5)*contrast;
}`);

const grain = wgslFn(`fn utensil_grain(stock:vec3f,beech:f32) -> vec3f {
  // A board intersects growth rings about a pith outside the stock. An
  // oblique cut produces a broader figure on its face and ring arcs on the end.
  let along=stock.x;
  let broad=wood_noise(stock.xy*vec2f(.019,.048)+vec2f(6.5,2.3));
  let meander=wood_noise(stock.xy*vec2f(.048,.070)+vec2f(21.6,8.4));
  let crossgrain=stock.y+.035*along+5.1*(broad-.5)+1.9*(meander-.5);
  let depth=stock.z+.09*along+1.7*(broad-.5);
  let radial=length(vec2f(crossgrain,depth));
  let rings=radial/mix(3.65,2.85,beech);
  let phase=rings+1.34*wood_noise(vec2f(.38*rings,7.3))+.31*wood_noise(vec2f(.91*rings,18.5));
  let sector=fract(phase);
  let strength=wood_cell(vec2f(floor(phase),24.0));
  let width=.15+.17*strength;
  let ringAA=fwidth(phase);
  let shoulder=.047+min(ringAA,.25)*.42;
  let latewood=smoothstep(.61-width-shoulder,.61-width+shoulder,sector)
              *(1.0-smoothstep(.61-shoulder,.61+2.3*shoulder,sector));
  let ribbon=(latewood-.22)*(.42+strength*.82)*(1.0-smoothstep(.25,.85,ringAA));
  let lane=crossgrain+.57*depth+.23*(meander-.5);
  let strands=wood_detail(vec2f(along*.083,lane*.54));
  let fibre=wood_detail(vec2f(along*.56,lane*3.7));
  let shortGrain=wood_detail(vec2f(along*.23,lane*1.19+strands*.31));
  let pores=wood_detail(vec2f(along*.72+1.7,lane*5.3+.26*strands));
  let vessel=smoothstep(.11,.40,pores);
  let patches=wood_noise(vec2f(along*.046+11.2,lane*.15+8.8))-.5;
  // Pores and rays interrupt the perceptible growth bands, especially on
  // diffuse-porous beech. Most of the figure comes from the fibres themselves.
  let figured=.12+.88*smoothstep(-.26,.23,patches+.54*strands);
  let ray=smoothstep(.13,.37,shortGrain);
  let value=.35*(broad-.5)+.29*patches+.33*strands+.18*fibre+.12*shortGrain
            -mix(.19,.145,beech)*ribbon*figured-mix(.18,.085,beech)*vessel-.12*ray;
  let roughness=mix(.44,.49,beech)+.095*strands+.11*vessel+.055*shortGrain;
  let relief=.017*strands+.009*fibre-.029*vessel-.018*ray;
  return vec3f(value,roughness,relief);
}`,[noise]);

const woodNormal = wgslFn(`fn utensil_wood_normal(n:vec3f,p:vec3f,height:f32) -> vec3f {
  let dx=dpdx(p);
  let dy=dpdy(p);
  let across=cross(dy,n);
  let up=cross(n,dx);
  let determinant=dot(dx,across);
  let slope=(across*dpdx(height)+up*dpdy(height))/max(abs(determinant),1e-10);
  return normalize(n-sign(determinant)*slope);
}`);

export function createWoodFinish(T,source,mesh) {
  const handle=source.name==='Pale beech handle';
  const walnut=source.name==='Oiled wooden base';
  let stock;
  if (handle) {
    stock=handleStock(T,mesh.geometry).add(vec3(0,6,10));
  } else {
    const p=positionGeometry.mul(1000);
    // Rotate the grain across the disk; the foot and saucer share one board
    // coordinate system. The small lid button is cut from a separate blank.
    stock=vec3(p.x.mul(.901).add(p.z.mul(.434)),
      p.z.mul(.901).sub(p.x.mul(.434)).add(walnut?9.6:3.2),
      p.y.add(walnut?33:-116.5));
  }
  const sample=grain(stock,float(walnut?0:1)).toVar();
  const material=new T.MeshPhysicalNodeMaterial({
    name:source.name, metalness:0, side:source.side, ior:1.47,
    clearcoat:walnut?.13:.085, clearcoatRoughness:walnut?.37:.43,
  });
  const albedo=walnut ? vec3(.141,.068,.034) : vec3(.415,.272,.174);
  const endGrain=handle ? float(0) : normalGeometry.dot(vec3(.901,0,.434)).abs().pow(2);
  material.colorNode=albedo.mul(vec3(1).add(sample.x.mul(vec3(.91,1.07,1.19))))
    .mul(endGrain.mul(-.085).add(1));
  material.roughnessNode=sample.y.add(endGrain.mul(.045));
  const mmToWorld=modelWorldMatrix.element(0).xyz.length().mul(.001);
  material.normalNode=woodNormal(normalView,positionView,sample.z.mul(mmToWorld));
  material.positionNode=positionGeometry;
  return material;
}
