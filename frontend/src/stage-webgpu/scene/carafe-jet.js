import { attribute, bool, cameraPosition, normalGeometry, positionWorld, transformNormalToView, uniform, wgslFn } from 'three/tsl';
import { createBrewRadiance } from './brewer-shaders.js';
import { rampIntegral } from './first-pour.js';

const shoulder = .20;       // seconds to open or close the sheet at the lip
const launchSpeed = 2.25;   // downward scene units per second, at the lip
const gravity = 9.81 * 7.4;
const clamp = n => Math.max(0,Math.min(1,n));
const ease = n => { const u=clamp(n); return u*u*(3-2*u); };

export const carafeJetRadius = isWater => isWater ? .019 : .021;

export function carafeDischarge(t,onset,cutoff) {
  return ease((t-onset)/shoulder) - ease((t-cutoff+shoulder)/shoulder);
}

export function carafeReleased(t,onset,cutoff) {
  const area = rampIntegral(onset,onset+shoulder,t) - rampIntegral(cutoff-shoulder,cutoff,t);
  return clamp(area/(cutoff-onset-shoulder));
}

export function carafeJetFlight(dropHeight) {
  const h = Math.max(0,dropHeight);
  return 2*h/(launchSpeed+Math.sqrt(launchSpeed*launchSpeed+2*gravity*h));
}

// Refract through the elliptical section into the real set behind the jet.
// A thin stream has a bright transmitting centre against the white wall, and
// picks up the darker apron at its sides as the exit normal turns away.
const jetInterface = wgslFn(`fn carafe_jet_interface(p:vec3f,wide:vec3f,deep:vec3f,radial:vec3f)->vec4f {
    let axis=normalize(cross(wide,deep));
    let face=cross(dpdx(p),dpdy(p));
    let mouth=abs(dot(face,axis))>0.82*length(face);
    return vec4f(normalize(select(radial,-axis,mouth)),select(0.0,1.0,mouth));
}`);
const jetPath = wgslFn(`fn carafe_jet_path(p:vec3f,ray:vec3f,surface:vec4f,wide:vec3f,deep:vec3f,section:vec4f) -> vec4f {
    let rw=max(section.z,0.0001);
    let rd=max(section.w,0.0001);
    let through=refract(ray,surface.xyz,1.0/1.333);
    if (surface.w>0.5) {
        let depth=2.0*rd*sqrt(max(0.0,1.0-dot(section.xy,section.xy)));
        return vec4f(through*depth,depth);
    }
    let c=normalize(section.xy);
    let slope=vec2f(dot(through,wide)/rw,dot(through,deep)/rd);
    let thickness=clamp(-2.0*dot(c,slope)/max(dot(slope,slope),0.0001),0.0,0.14);
    let exit=c+thickness*slope;
    let back=normalize(exit.x*wide/rw+exit.y*deep/rd);
    var outgoing=refract(through,-back,1.333);
    if (dot(outgoing,outgoing)<0.01) { outgoing=reflect(through,-back); }
    // The nearest background along the exiting ray is the receiving vessel
    // or the counter. Its distance, not the jet's diameter, drives distortion.
    let exitHeight=p.y+through.y*thickness;
    var travel=0.70;
    if (outgoing.y < -0.001) { travel=clamp((-0.2923-exitHeight)/outgoing.y,0.04,travel); }
    let shift=(outgoing-ray)*travel;
    return vec4f(through*thickness+shift,thickness);
}`);
const jetGlints = wgslFn(`fn carafe_jet_glints(ray:vec3f,n:vec3f)->vec3f {
    let d=reflect(ray,n);
    let side=smoothstep(0.59,0.95,-d.x)*(1.0-smoothstep(0.41,0.85,abs(d.y-0.11)));
    let rim=smoothstep(0.85,0.995,dot(d,normalize(vec3f(0.94,0.10,0.32))));
    let back=smoothstep(0.82,0.986,dot(d,normalize(vec3f(-0.25,0.36,-0.90))));
    let f=0.0204+0.9796*pow(1.0-clamp(dot(-ray,n),0.0,1.0),5.0);
    return (side*vec3f(1.44,1.41,1.34)+rim*vec3f(1.78,1.82,1.88)+back*vec3f(1.04,1.02,0.98))*f;
}`);

export function createJet(T,group) {
  const rings=25, sides=8, geometry=new T.BufferGeometry();
  function buffer(name,size) {
    const attr=new T.Float32BufferAttribute(new Float32Array(rings*sides*size),size);
    attr.setUsage(T.DynamicDrawUsage);geometry.setAttribute(name,attr);
    return attr;
  }
  const coords=buffer('position',3), normals=buffer('normal',3);
  const widthAxis=buffer('flowAcross',3), depthAxis=buffer('flowDeep',3), section=buffer('flowSection',4);
  const indices=[], cs=[], sn=[];
  for(let i=0;i<sides;i++) {
    cs.push(Math.cos(2*Math.PI*i/sides));sn.push(Math.sin(2*Math.PI*i/sides));
  }
  for(let j=1;j<rings;j++) for(let i=0;i<sides;i++) {
    const a=(j-1)*sides+i,b=(j-1)*sides+(i+1)%sides;
    indices.push(a,b,a+sides,b,b+sides,a+sides);
  }
  // The flat film feeds the middle of this oval. Viewed from above, both
  // halves of the departing strand need a wet face across the join.
  for(let i=1;i<sides-1;i++) indices.push(0,i+1,i);
  geometry.setIndex(indices);
  const water=uniform(false,'bool');
  const ray=positionWorld.sub(cameraPosition).normalize();
  const w=attribute('flowAcross','vec3').normalize(),d=attribute('flowDeep','vec3').normalize();
  const face=jetInterface(positionWorld,w,d,normalGeometry).toVar(),normal=face.xyz;
  const path=jetPath(positionWorld,ray,face,w,d,attribute('flowSection','vec4'));
  const material=new T.MeshPhysicalNodeMaterial({color:0x000000,ior:1.333,roughness:.075,specularIntensity:.85});
  material.positionNode=attribute('position','vec3');
  material.normalNode=transformNormalToView(normal).normalize();
  material.emissiveNode=createBrewRadiance({point:positionWorld,ray,normal,surface:bool(true),water,pathOverride:path,thinFlow:bool(true)})
    .add(jetGlints(ray,normal));
  const mesh=new T.Mesh(geometry,material);
  mesh.name='Stream from the carafe lip';mesh.frustumCulled=false;mesh.renderOrder=2;group.add(mesh);

  const center=new T.Vector3(),launch=new T.Vector3(),tangent=new T.Vector3(),wide=new T.Vector3(),deep=new T.Vector3(),n=new T.Vector3();
  return function jet(start,end,rate,isWater,t,{onset,cutoff,flight,across,amountScale=1}) {
    const dx=end.x-start.x,dz=end.z-start.z,drop=start.y-end.y;
    const initialFall=launchSpeed*flight, accelerationFall=drop-initialFall;
    launch.set(dx,-initialFall,dz).normalize();
    mesh.visible = amountScale>0 && t>onset && t<cutoff+flight && flight>.0001;
    if(!mesh.visible) return launch;
    water.value=isWater;
    const head=clamp((t-onset)/flight),tail=clamp((t-cutoff)/flight);
    for(let j=0;j<rings;j++) {
      const u=tail+(head-tail)*j/(rings-1), emission=t-u*flight;
      const discharge=u===0 ? rate : amountScale*carafeDischarge(emission,onset,cutoff);
      const dy=initialFall+2*accelerationFall*u;
      center.set(start.x+dx*u,start.y-u*(initialFall+accelerationFall*u),start.z+dz*u);
      tangent.set(dx,-dy,dz).normalize();
      wide.copy(across).addScaledVector(tangent,-across.dot(tangent)).normalize();
      deep.crossVectors(tangent,wide);
      // The sheet lies across the rolled rim, curls into a round strand, and
      // narrows as gravity accelerates it. Variations travel with their parcel.
      const speedRatio=Math.hypot(dx,initialFall,dz)/Math.max(.001,Math.hypot(dx,dy,dz));
      const capillary=1+.024*Math.sin(29*emission)*Math.sin(Math.PI*u);
      const r=carafeJetRadius(isWater)*Math.sqrt(discharge*speedRatio)*capillary;
      const flat=1-ease(u/.32), a=r*(1+.22*flat), b=r*(1-.27*flat);
      const aspect=(1+.22*flat)/(1-.27*flat);
      for(let i=0;i<sides;i++) {
        const k=j*sides+i,x=cs[i],y=sn[i];
        coords.setXYZ(k,center.x+a*x*wide.x+b*y*deep.x,center.y+a*x*wide.y+b*y*deep.y,
          center.z+a*x*wide.z+b*y*deep.z);
        n.copy(wide).multiplyScalar(x).addScaledVector(deep,y*aspect).normalize();
        normals.setXYZ(k,n.x,n.y,n.z);widthAxis.setXYZ(k,wide.x,wide.y,wide.z);
        depthAxis.setXYZ(k,deep.x,deep.y,deep.z);section.setXYZW(k,x,y,a,b);
      }
    }
    coords.needsUpdate=normals.needsUpdate=widthAxis.needsUpdate=depthAxis.needsUpdate=section.needsUpdate=true;
    return launch;
  };
}
