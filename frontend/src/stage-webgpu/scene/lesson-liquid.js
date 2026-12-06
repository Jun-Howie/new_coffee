import { attribute, cameraPosition, modelWorldMatrix, modelWorldMatrixInverse, normalGeometry,
  positionGeometry, positionWorld, uniform, vec4, wgslFn } from 'three/tsl';
import { createBrewRadiance } from './brewer-shaders.js';
import { carafeFootprint, carafeHeight, profile, volumePerMl } from './carafe-profile.js';

const TAU = 2 * Math.PI;
function circularSlices(outline) {
  const slices=[];
  for (let i=1;i<outline.length;i++) {
    const [ra,ya]=outline[i-1],[rb,yb]=outline[i];
    if(yb===ya)continue;
    for(let k=0;k<3;k++){
      const f=(k+.5)/3;
      slices.push({y:ya+(yb-ya)*f,r:ra+(rb-ra)*f,dy:(yb-ya)/3});
    }
  }
  return slices;
}
const slices=circularSlices(profile);

// Integrate the circular segments below a horizontal free surface through the tilted pot.
function volumeBelow(height, upY, side, endHeight=Infinity) {
  let volume = 0;
  if (side < 1e-5 && upY > 0) {
    for (let i=1;i<profile.length;i++) {
      const [a,lo]=profile[i-1], [b,hi]=profile[i];
      if(hi<=lo || height<=lo) continue;
      const dy=Math.min(height,hi)-lo, r=a+(b-a)*dy/(hi-lo);
      volume+=Math.PI*dy*(a*a+a*r+r*r)/3;
    }
    return volume;
  }
  for (const {y,r,dy} of slices) {
    if(y>endHeight)break;
    const cut = (height-y*upY)/Math.max(1e-8,r*side);
    if (cut <= -1) continue;
    const area = cut >= 1 ? Math.PI : Math.PI-Math.acos(cut)+cut*Math.sqrt(1-cut*cut);
    volume += area*r*r*dy;
  }
  return volume;
}

export function pouringAngle(ml, spillway, rate) {
  let lo = 0, hi = spillway.drainTilt;
  for (let i = 0; i < 13; i++) {
    const tilt = (lo+hi)/2, c = Math.cos(tilt), s = Math.sin(tilt);
    const crest=spillway.crestAt(c,s), h=crest.y*c-crest.x*s+.008*Math.sqrt(rate);
    // Volume downstream of the saddle is already draining through the spout.
    if (volumeBelow(h,c,s,crest.y) > ml*volumePerMl) lo = tilt;
    else hi = tilt;
  }
  return (lo+hi)/2;
}

const surfaceSlope = wgslFn(`fn rinse_normal(p:vec3f,n:vec3f,ages:vec2f,top:bool)->vec3f {
    if (!top) { return n; }
    let r=length(p.xz);
    var slope=0.0;
    for (var i=0; i<2; i++) {
      let t=ages[i];
      if(t<0.0 || t>0.95) { continue; }
      let width=.020+.022*t;
      let z=(r-.72*t)/width;
      slope+=.15*z*exp(-z*z-3.2*t)*smoothstep(.0,.025,t);
    }
    return normalize(n-vec3f(p.x,0,p.z)*slope/max(.002,r));
}`);

function footprintScale(ml,upY) {
  // A few initial drops wet a patch of the flat floor before they reach the heel.
  // Taper this correction out when the vessel is tilted and the water runs to one side.
  const upright=Math.min(1,Math.max(0,(upY-.992)/.008));
  return 1-upright*(1-carafeFootprint(ml));
}

function liquidHeight(ml, upY, width) {
  const side=Math.sqrt(Math.max(0,1-upY*upY))*width;
  let lo=-1,hi=1.1;
  for(let i=0;i<18;i++) {
    const h=(lo+hi)/2;
    if(volumeBelow(h,upY,side)*width*width<ml*volumePerMl) lo=h; else hi=h;
  }
  return (lo+hi)/2;
}

export function uprightCarafeLevel(ml) {
  return carafeHeight(ml,carafeFootprint(ml));
}

// Clip the actual inner profile in vessel space. Only the narrow contact band
// curves up the wall; the rest of the free surface stays horizontal in the room.
export function createCarafeLiquid(T, parent) {
  const count=72, points=[], triangles=[], wallNormals=[];
  const vector=(x=0,y=0,z=0)=>new T.Vector3(x,y,z);
  for (let i=0;i<profile.length;i++) {
    const [r,y]=profile[i], prior=profile[Math.max(0,i-1)], next=profile[Math.min(profile.length-1,i+1)];
    const angle=Math.atan2(next[0]-prior[0],next[1]-prior[1]);
    for (let j=0;j<count;j++) {
      const x=Math.cos(TAU*j/count),z=Math.sin(TAU*j/count);
      points.push(vector(r*x,y,r*z));
      wallNormals.push(vector(x*Math.cos(angle),-Math.sin(angle),z*Math.cos(angle)));
    }
  }
  for (let i=1;i<profile.length;i++) for(let j=0;j<count;j++) {
    const a=(i-1)*count+j,b=(i-1)*count+(j+1)%count;
    triangles.push([a,a+count,b],[a+count,b+count,b]);
  }

  const geometry=new T.BufferGeometry(), capacity=triangles.length*21;
  function buffer(name,size) {
    const a=new T.BufferAttribute(new Float32Array(capacity*size),size).setUsage(T.DynamicDrawUsage);
    geometry.setAttribute(name,a);
    return a;
  }
  const coords=buffer('position',3), normals=buffer('normal',3), top=buffer('freeSurface',1);
  const water=uniform(false),plane=uniform(0),footprint=uniform(1),up=uniform(vector(0,1,0)),ages=uniform(new T.Vector2(-1,-1));
  const surface=attribute('freeSurface','float').greaterThan(.5);
  const localNormal=surfaceSlope(positionGeometry,normalGeometry.normalize(),ages,surface);
  const eye=modelWorldMatrixInverse.mul(vec4(cameraPosition,1)).xyz;
  const material=new T.MeshBasicNodeMaterial({side:T.FrontSide,depthWrite:true});
  material.colorNode=createBrewRadiance({
    point:positionGeometry,ray:positionGeometry.sub(eye).normalize(),normal:localNormal,
    up,height:plane,surface,water,footprint,worldNormal:modelWorldMatrix.mul(vec4(localNormal,0)).xyz.normalize(),
    worldView:cameraPosition.sub(positionWorld).normalize(),
  });
  const mesh=new T.Mesh(geometry,material);
  mesh.name='Carafe liquid during handling';mesh.frustumCulled=false;mesh.renderOrder=2;parent.add(mesh);
  const inverse=new T.Quaternion(), previousUp=vector(), distance=new Float64Array(points.length);
  const scaled=points.map(p=>p.clone()),u=vector(),v=vector(),center=vector();
  let previousMl=-1,used=0;
  function vertex(p,n,isSurface) {
    coords.setXYZ(used,p.x,p.y,p.z); normals.setXYZ(used,n.x,n.y,n.z); top.setX(used,Number(isSurface)); used++;
  }
  const intersections=[vector(),vector()], intersectNormals=[vector(),vector()];
  return (carafe,ml,isWater,impactAges,poolCenter) => {
    mesh.visible=ml>.00001;
    carafe.getWorldPosition(mesh.position);carafe.getWorldQuaternion(mesh.quaternion);
    up.value.set(0,1,0).applyQuaternion(inverse.copy(mesh.quaternion).invert());
    water.value=isWater;ages.value.set(impactAges?.[0]??-1,impactAges?.[1]??-1);
    if(!mesh.visible){previousMl=-1;geometry.setDrawRange(0,0);return;}
    if(previousMl===ml && previousUp.distanceToSquared(up.value)<1e-15){
      poolCenter?.copy(center);return plane.value;
    }
    previousMl=ml;previousUp.copy(up.value);
    const width=footprintScale(ml,up.value.y);
    const h=up.value.y>.99999999 ? carafeHeight(ml,width) : liquidHeight(ml,up.value.y,width);
    plane.value=h;footprint.value=width;
    const wet=Math.min(1,Math.max(0,(ml-2)/3));
    const rise=.0045*wet;
    for(let i=0;i<points.length;i++) {
      const p=scaled[i].copy(points[i]);p.x*=width;p.z*=width;
      distance[i]=p.dot(up.value)-h-rise;
    }
    const rim=[],poly=[],norm=[];
    used=0;
    for(const ids of triangles) {
      if(distance[ids[0]]>0 && distance[ids[1]]>0 && distance[ids[2]]>0)continue;
      poly.length=norm.length=0;let cross=0;
      for(let j=0;j<3;j++) {
        const a=ids[j],b=ids[(j+1)%3], da=distance[a],db=distance[b];
        if(da<=0){poly.push(scaled[a]);norm.push(wallNormals[a]);}
        if((da<0)!==(db<0)) {
          const t=da/(da-db);
          const p=intersections[cross].lerpVectors(scaled[a],scaled[b],t);
          const n=intersectNormals[cross++].lerpVectors(wallNormals[a],wallNormals[b],t).normalize();
          poly.push(p);norm.push(n);
          if(da<0)rim.push(p.clone());
        }
      }
      for(let k=2;k<poly.length;k++) {
        vertex(poly[0],norm[0],false);vertex(poly[k-1],norm[k-1],false);vertex(poly[k],norm[k],false);
      }
    }
    if(rim.length>=3) {
      center.set(0,0,0);for(const p of rim)center.add(p);center.divideScalar(rim.length);
      u.set(0,0,1).cross(up.value).normalize();v.crossVectors(up.value,u);
      const cu=center.dot(u),cv=center.dot(v),angle=p=>Math.atan2(p.dot(v)-cv,p.dot(u)-cu);
      rim.sort((a,b)=>angle(a)-angle(b));
      center.addScaledVector(up.value,-rise);
      const rimBand=rim.map(p=>{
        const inward=center.clone().sub(p);inward.addScaledVector(up.value,-inward.dot(up.value));
        const width=Math.min(.016,inward.length()*.18);
        inward.normalize();
        return {
          p,edgeNormal:up.value.clone().addScaledVector(inward,.40*wet).normalize(),
          inner:p.clone().addScaledVector(inward,width).addScaledVector(up.value,-rise),
        };
      });
      for(let j=0;j<rimBand.length;j++) {
        const a=rimBand[j],b=rimBand[(j+1)%rimBand.length],flat=up.value;
        vertex(center,flat,true);vertex(a.inner,flat,true);vertex(b.inner,flat,true);
        vertex(a.inner,flat,true);vertex(a.p,a.edgeNormal,true);vertex(b.p,b.edgeNormal,true);
        vertex(a.inner,flat,true);vertex(b.p,b.edgeNormal,true);vertex(b.inner,flat,true);
      }
    }
    geometry.setDrawRange(0,used);
    for(const attr of [coords,normals,top]) {
      attr.clearUpdateRanges();attr.addUpdateRange(0,used*attr.itemSize);attr.needsUpdate=true;
    }
    poolCenter?.copy(center);
    return h;
  };
}
