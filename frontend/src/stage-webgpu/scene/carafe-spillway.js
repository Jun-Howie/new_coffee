import { attribute, bool, cameraPosition, float, modelWorldMatrixInverse, normalGeometry,
  normalWorldGeometry, positionGeometry, positionWorld, uniform, vec4 } from 'three/tsl';
import { createBrewRadiance } from './brewer-shaders.js';
import { profile } from './carafe-profile.js';
import { carafeJetRadius } from './carafe-jet.js';

// Sample meridians from the *inside* of the actual pinched spout, then trace
// over its rounded bead. +X is the pouring direction in the authored GLB.
function readLip(T,carafe) {
  const wall=carafe.children.find(part => /wave.lip/i.test(part.name));
  const {position,normal}=wall.geometry.attributes;
  const rays=new Map(), p=new T.Vector3(), n=new T.Vector3();
  for(let i=0;i<position.count;i++) {
    p.fromBufferAttribute(position,i);n.fromBufferAttribute(normal,i);
    const theta=Math.atan2(p.z,p.x);
    if(theta<-.00001 || theta>.46 || p.y<.018)continue;
    const radial=p.x*n.x+p.z*n.z;
    if(p.y<=.119 && radial>=0)continue;
    const key=Math.round(theta*10000);
    if(!rays.has(key))rays.set(key,new Map());
    rays.get(key).set([p.x,p.y,p.z].join(','),p.clone());
  }
  const meridians=[...rays].sort((a,b)=>a[0]-b[0]).map(([key,map])=>{
    const samples=[...map.values()];
    const upright=samples.filter(p=>p.y<=.119).sort((a,b)=>a.y-b.y);
    const roll=samples.filter(p=>p.y>.119).sort((a,b)=>a.x-b.x);
    return {theta:key/10000,points:[...upright,...roll]};
  });
  const axis=meridians[0].points, distance=[0];
  for(let i=1;i<axis.length;i++)distance.push(distance[i-1]+axis[i-1].distanceTo(axis[i]));
  return {axis,distance,meridians};
}

const columns=9,rows=30;
export function createCarafeSpillway(T,carafe,group) {
  const {axis,distance,meridians}=readLip(T,carafe);
  const last=axis.length-1, end=distance[last], scale=carafe.scale.x;
  const geometry=new T.BufferGeometry(), positions=new T.Float32BufferAttribute(rows*columns*3,3).setUsage(T.DynamicDrawUsage);
  const normals=new T.Float32BufferAttribute(rows*columns*3,3).setUsage(T.DynamicDrawUsage);
  const thickness=new T.Float32BufferAttribute(rows*columns,1).setUsage(T.DynamicDrawUsage);
  const indices=[];
  for(let i=1;i<rows;i++) for(let j=1;j<columns;j++) {
    const d=i*columns+j,c=d-1,b=d-columns,a=b-1;
    indices.push(a,b,c,b,d,c);
  }
  geometry.setIndex(indices);geometry.setAttribute('position',positions);geometry.setAttribute('normal',normals);geometry.setAttribute('filmDepth',thickness);
  const material=new T.MeshBasicNodeMaterial({side:T.DoubleSide});
  const water=uniform(false,'bool');
  const eye=modelWorldMatrixInverse.mul(vec4(cameraPosition,1)).xyz;
  const ray=positionGeometry.sub(eye).normalize(), outerNormal=normalGeometry.normalize();
  const fromAir=outerNormal.dot(ray).lessThan(0);
  const normal=fromAir.select(outerNormal,outerNormal.negate());
  // Through the side of the glass the glass/water interface is almost
  // index-matched. At a grazing angle the view then crosses a longer chord.
  const inward=fromAir.select(ray.refract(normal,float(1/1.333)),ray);
  // Inside the glass a thin sheet transmits the same scene as the main pool.
  const path=attribute('filmDepth','float').div(inward.dot(normal).abs().max(.30));
  material.colorNode=createBrewRadiance({
    point:positionGeometry,ray,normal,height:float(0),surface:fromAir,thinFlow:bool(true),water,
    worldNormal:fromAir.select(normalWorldGeometry,normalWorldGeometry.negate()).normalize(),
    worldView:cameraPosition.sub(positionWorld).normalize(),pathOverride:vec4(inward.mul(path),path.mul(scale)),
  });
  const mesh=new T.Mesh(geometry,material);
  mesh.name='Carafe inner spillway flow';mesh.frustumCulled=false;mesh.renderOrder=2;mesh.visible=false;
  group.add(mesh);
  const vec=()=>new T.Vector3(), at=vec(), next=vec(), wallNormal=vec(), up=vec(), direction=vec(), center=vec();
  const exitDirection=vec(), exitAcross=vec(), outlet=vec();
  const exit=axis[last], inverse=new T.Quaternion();
  function crest(c,s) {
    // Start on the rising side of the belly. The limiting height for flow is
    // the highest point still to cross, which moves up the neck as tilt varies.
    let index=0;
    for(let i=1;i<axis.length && axis[i].y<.080;i++)
      if(axis[i].y*c-axis[i].x*s<axis[index].y*c-axis[index].x*s)index=i;
    for(let i=index+1;i<axis.length;i++)
      if(axis[i].y*c-axis[i].x*s>axis[index].y*c-axis[index].x*s)index=i;
    return index;
  }
  const stageAxis=axis.map(p=>p.clone().multiplyScalar(scale));
  // Once even the steepest inner shoulder slopes downhill, the remaining
  // water is already in the channel. There is no deeper pool to tip out.
  let drainTilt=Math.PI/2;
  for(let i=1;i<axis.length && axis[i].y<.11;i++)
    drainTilt=Math.max(drainTilt,Math.atan2(axis[i].y-axis[i-1].y,axis[i].x-axis[i-1].x));
  function section(s) {
    let j=0;
    while(j<last-1 && distance[j+1]<s)j++;
    return [j,T.MathUtils.clamp((s-distance[j])/(distance[j+1]-distance[j]),0,1)];
  }
  function wallPoint(j,f,theta,target) {
    const angle=Math.abs(theta);
    let k=0;
    while(k<meridians.length-2 && meridians[k+1].theta<angle)k++;
    const a=meridians[k],b=meridians[k+1],q=T.MathUtils.clamp((angle-a.theta)/(b.theta-a.theta),0,1);
    target.lerpVectors(a.points[j],a.points[j+1],f);
    target.lerp(next.lerpVectors(b.points[j],b.points[j+1],f),q);
    if(theta<0)target.z=-target.z;
    return target;
  }
  function poolRadius(y) {
    let j=1;
    while(j<profile.length-2 && profile[j+1][1]<y*scale)j++;
    const [r0,y0]=profile[j],[r1,y1]=profile[j+1];
    return (r0+(r1-r0)*T.MathUtils.clamp((y*scale-y0)/(y1-y0),0,1))/scale;
  }
  function update(height, rate, timeSinceOnset, isWater, poolCenter, launch) {
    const travel=.12;
    const front=T.MathUtils.clamp(1+timeSinceOnset/travel,0,1);
    const opening=timeSinceOnset<.20;
    mesh.visible=Number.isFinite(height) && (opening ? front>0 : rate>.0001);
    const bands=Math.ceil(front*(rows-1));
    geometry.setDrawRange(0,mesh.visible ? bands*(columns-1)*6 : 0);
    if(!mesh.visible)return;
    water.value=isWater;
    carafe.getWorldPosition(mesh.position);carafe.getWorldQuaternion(mesh.quaternion);mesh.scale.setScalar(scale);
    up.set(0,1,0).applyQuaternion(inverse.copy(mesh.quaternion).invert());
    exitDirection.copy(launch).applyQuaternion(inverse);
    exitAcross.set(0,0,1).addScaledVector(exitDirection,-exitDirection.z).normalize();
    const controlling=crest(up.y,-up.x);
    // Overlap the first row with the bulk. Its meridian is a rotational fit;
    // the GLB channel has an extra pinch, which grows towards the bead.
    const surfaceX=p=>(height/scale-p.y*up.y)/up.x;
    let entry=Math.max(0,controlling-1);
    while(entry>0 && (poolRadius(axis[entry].y)-surfaceX(axis[entry])<.0045 ||
      distance[controlling]-distance[entry]<.008))entry--;
    const shallow=entry===0;
    if(shallow) {
      // At the end of the rinse the last shallow pool moves into the neck.
      // Follow its triangulated free surface as the shoulder runs dry.
      while(entry<last-1 && axis[entry+1].y*scale<poolCenter.y)entry++;
    }
    const begin=distance[entry];
    for(let i=0;i<rows;i++) {
      // Each section of the channel wets before the next. The leading edge
      // reaches the glass tip at the instant the first parcel leaves it.
      const sectionEnd=i===rows-2 ? Math.max(i/(rows-1),1-.0015/(end-begin)) : i/(rows-1);
      const t=Math.min(sectionEnd,front),s=begin+(end-begin)*t;
      const age=timeSinceOnset+(1-t)*travel;
      const root=Math.sqrt(opening ? T.MathUtils.smoothstep(age,0,.20) : rate);
      const [j,f]=section(s);
      center.lerpVectors(axis[j],axis[j+1],f);
      direction.subVectors(axis[j+1],axis[j]).normalize();
      wallNormal.set(-direction.y,direction.x,0);
      const width=(.00345+.0039*(1-t))*root;
      const depth=(.00325+.00045*(1-t))*root;
      const nearPool=1-T.MathUtils.smoothstep(t,0,.35);
      const contactDepth=Math.max(0,(height/scale-center.dot(up))/Math.max(.2,up.dot(wallNormal)));
      const tip=T.MathUtils.smoothstep(s,end-.0055,end-.0018);
      for(let k=0;k<columns;k++){
        const side=(k-(columns-1)/2)/((columns-1)/2);
        wallPoint(j,f,side*width/center.x,at);
        const dome=Math.sqrt(Math.max(0,1-side*side));
        const d=(depth+(Math.min(contactDepth,.0045)-depth)*nearPool)*dome;
        // Wider shoulders blend into the horizontal pool. Only the wetted
        // concave meridian crosses the bead, narrowing to the departing jet.
        at.addScaledVector(wallNormal,d);
        if(nearPool>0 && shallow) {
          at.x+=(poolCenter.x/scale-at.x)*nearPool;
          at.y+=(poolCenter.y/scale-at.y)*nearPool;
          at.z+=poolCenter.z/scale*nearPool;
        } else if(nearPool>0) {
          const shore=Math.sqrt(Math.max(0,poolRadius(at.y)**2-at.z**2));
          const immersedX=Math.min(shore-.0001,surfaceX(at)+.00085/Math.max(.25,-up.x));
          at.x+=(immersedX-at.x)*nearPool;
        }
        if(tip>0){
          const span=carafeJetRadius(isWater)*1.22*root/scale;
          // Leave the curved glass along the same tangent and section as the
          // first airborne parcel, so the flow does not fold back at the bead.
          outlet.copy(exit).addScaledVector(exitDirection,s-end).addScaledVector(exitAcross,side*span);
          at.lerp(outlet,tip);
        }
        const id=i*columns+k;
        positions.setXYZ(id,at.x,at.y,at.z);
        thickness.setX(id,Math.max(.00004,d));
      }
    }
    positions.needsUpdate=thickness.needsUpdate=true;geometry.computeVertexNormals();
  }
  return {mesh,lip:exit.clone().multiplyScalar(scale),drainTilt,
    crestAt:(c,s)=>stageAxis[crest(c,s)],update};
}
