import { positionLocal } from 'three/tsl';
import { DOSE_SECONDS, sampleDoseVessels } from './dose-motion.js';

const COMPONENTS = 7;
const TICKS = 8192;

export async function loadDoseCache(signal) {
  const url=new URL('../assets/ground-dose.bin.gz',import.meta.url);
  const response=await fetch(url,{signal});
  if(!response.ok)throw new Error(`咖啡粉物理缓存加载失败（HTTP ${response.status}）`);
  let buffer=await response.arrayBuffer();
  // Some static hosts already supply Content-Encoding for a .gz asset.
  if(new Uint8Array(buffer)[0]===0x1f){
    const stream=new Blob([buffer]).stream().pipeThrough(new DecompressionStream('gzip'));
    buffer=await new Response(stream).arrayBuffer();
  }
  signal?.throwIfAborted();
  const header=new DataView(buffer);
  const count=header.getUint32(4,true), frames=header.getUint32(8,true), fps=header.getUint32(12,true);
  const stride=count*COMPONENTS, offset=16+4*count;
  if(header.getUint32(0)!==0x444f5331 || !count || frames!==DOSE_SECONDS*fps+1 ||
     buffer.byteLength!==offset+frames*stride*2)throw new Error('咖啡粉物理缓存格式错误');
  const radii=new Float32Array(buffer,16,count), poses=new Int16Array(buffer,offset);
  for(let i=stride;i<poses.length;i++)poses[i]+=poses[i-stride];
  // Fit the brewing surface to the settled bed, so the first jet strikes
  // the same grounds that the user saw in the previous chapter.
  const heights=[],extents=[];
  for(let i=0;i<count;i++){
    const a=(frames-1)*stride+i*COMPONENTS;
    heights.push(poses[a+1]/TICKS+radii[i]);
    extents.push(Math.hypot(poses[a],poses[a+2])/TICKS+radii[i]);
  }
  heights.sort((a,b)=>a-b);extents.sort((a,b)=>a-b);
  return {count,frames,fps,radii,poses,surfaceY:heights[Math.floor(count*.96)],radius:extents[Math.floor(count*.985)]};
}

const CHIPS=24;

// A different subframe of the measured trajectory is used for each size of
// chip in free flight. In contact they recover the baked parcel transform.
export function createBakedDose(T,cache) {
  const {count,frames,fps,radii,poses}=cache;
  const material=new T.MeshStandardNodeMaterial({vertexColors:false,roughness:.95});
  material.positionNode=positionLocal;
  const shape=new T.IcosahedronGeometry(1,0);
  const mesh=new T.InstancedMesh(shape,material,count*CHIPS);
  mesh.name='Blender baked ground coffee';
  mesh.matrixAutoUpdate=false;
  mesh.frustumCulled=false;mesh.castShadow=mesh.receiveShadow=true;
  mesh.instanceMatrix.setUsage(T.DynamicDrawUsage);
  let seed=3937;
  const random=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296);
  const light=new T.Color(0x805338),dark=new T.Color(0x402a1c),tint=new T.Color();
  const chips=Array.from({length:CHIPS},(_,j)=>{
    const h=1-2*(j+.5)/CHIPS, r=Math.sqrt(1-h*h), phi=j*2.39996;
    const center=new T.Vector3(r*Math.cos(phi),h,r*Math.sin(phi)).multiplyScalar(.64);
    return {center, phase:(j+.5)/CHIPS-.5,size:.24+.14*random()};
  });
  for(let i=0;i<mesh.count;i++)mesh.setColorAt(i,tint.copy(dark).lerp(light,random()**1.8));
  const cup=new T.Object3D(),inverseCup=new T.Matrix4(),local=new T.Vector3();
  sampleDoseVessels(0,cup);
  const inverseRestCup=cup.matrix.clone().invert();
  const particle=new T.Object3D(),orientation=new T.Quaternion(),next=new T.Quaternion();
  const point=new T.Vector3(),travel=new T.Vector3();
  const drawSlot=Uint32Array.from({length:mesh.count},(_,i)=>i);
  let previous=-1;
  function setDrawOrder(chipsBySlot) {
    const colors=mesh.instanceColor.array.slice();
    for (let slot=0;slot<chipsBySlot.length;slot++) {
      const chip=chipsBySlot[slot];
      drawSlot[chip]=slot;
      tint.fromArray(colors,chip*3);
      mesh.setColorAt(slot,tint);
    }
    mesh.instanceColor.needsUpdate=true;
    previous=-1;
  }
  function sample(seconds, carryingCup) {
    // The cup and grains share a scene parent. The cache stores particles in
    // that parent's space, so remove the baked cup pose before applying the live one.
    if (carryingCup) {
      carryingCup.updateMatrix();
      mesh.matrix.multiplyMatrices(carryingCup.matrix,inverseRestCup);
    } else {
      mesh.matrix.identity();
    }
    mesh.matrixWorldNeedsUpdate=true;
    const time=Math.min(frames-1,Math.max(0,seconds*fps));
    if(previous===time)return;
    previous=time;
    const frame=Math.floor(time), t=time-frame, following=Math.min(frame+1,frames-1);
    sampleDoseVessels(time/(fps*DOSE_SECONDS),cup);
    inverseCup.copy(cup.matrix).invert();
    for(let i=0;i<count;i++){
      const a=(frame*count+i)*COMPONENTS,b=(following*count+i)*COMPONENTS;
      point.set((poses[a]+(poses[b]-poses[a])*t)/TICKS,(poses[a+1]+(poses[b+1]-poses[a+1])*t)/TICKS,
        (poses[a+2]+(poses[b+2]-poses[a+2])*t)/TICKS);
      orientation.fromArray(poses,a+3).normalize();
      if(t>0)orientation.slerp(next.fromArray(poses,b+3).normalize(),t);
      local.copy(point).applyMatrix4(inverseCup);
      const outside=Math.max(local.y-.40,Math.hypot(local.x,local.z)-.221);
      const before=(Math.max(0,frame-1)*count+i)*COMPONENTS;
      const after=(Math.min(frames-1,following+1)*count+i)*COMPONENTS;
      travel.set(poses[after]-poses[before],poses[after+1]-poses[before+1],poses[after+2]-poses[before+2])
        .multiplyScalar(fps/(30*TICKS));
      const airborne=T.MathUtils.smoothstep(outside,0,.045)*T.MathUtils.smoothstep(travel.length(),.025,.093);
      travel.multiplyScalar(.52*airborne).clampLength(0,.14);
      particle.quaternion.copy(orientation);
      for(let j=0;j<CHIPS;j++){
        const chip=chips[j], size=radii[i]*chip.size;
        particle.position.copy(chip.center).multiplyScalar(radii[i]*(1+airborne*.65))
          .applyQuaternion(orientation).add(point).addScaledVector(travel,chip.phase);
        particle.scale.set(size*1.16,size*.73,size);
        particle.updateMatrix();
        mesh.setMatrixAt(drawSlot[i*CHIPS+j],particle.matrix);
      }
    }
    mesh.instanceMatrix.needsUpdate=true;
  }
  sample(0);
  return {mesh,sample,setDrawOrder};
}
