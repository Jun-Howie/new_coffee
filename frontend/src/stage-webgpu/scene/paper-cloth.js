// Transfer the baked, low-resolution cloth deformation to the original paper
// by material coordinates. UV seams in the cone and both strips share a rail.
function bindMesh(T,mesh,sectors,levels) {
  const original=mesh.geometry, uv=original.attributes.uv;
  const impression=/crimp.impressions/i.test(mesh.name), margin=/crimped.paper.margin/i.test(mesh.name);
  const simulation=new T.BufferGeometry();
  simulation.setIndex(original.index);
  simulation.setAttribute('uv',uv);
  simulation.setAttribute('paperMoisture',original.attributes.paperMoisture);
  // Retain the GPU morph layout when switching the position buffer. The
  // WebGPU pipeline and the CPU grip query must apply the same three keys.
  simulation.morphAttributes=original.morphAttributes;
  simulation.morphTargetsRelative=true;
  for (const name of ['position','normal']) {
    simulation.setAttribute(name,original.attributes[name].clone().setUsage(T.DynamicDrawUsage));
  }
  // The original sphere encloses all source morphs, including the flat filter.
  original.computeBoundingSphere();
  simulation.boundingSphere=original.boundingSphere.clone();
  simulation.boundingSphere.radius+=.02;
  const count=uv.count;
  const corners=new Uint16Array(count*4), weights=new Float32Array(count*4);
  for(let i=0;i<count;i++){
    const u=impression||margin ? 0 : uv.getX(i);
    const v=impression ? uv.getX(i)/63 : 1-uv.getY(i);
    const col=(u-Math.floor(u))*sectors, row=Math.max(0,Math.min(levels,v*levels));
    const ix=Math.floor(col), iy=Math.min(levels-1,Math.floor(row));
    const du=col-ix,dv=row-iy, a=iy*sectors+ix,b=iy*sectors+(ix+1)%sectors;
    corners.set([3*a,3*b,3*(a+sectors),3*(b+sectors)],4*i);
    weights.set([(1-du)*(1-dv),du*(1-dv),(1-du)*dv,du*dv],4*i);
  }
  const base=original.attributes.position.array;
  const morph=original.morphAttributes.position.map(attr=>attr.array);
  const result=simulation.attributes.position;
  return {
    apply(field,normalMix) {
      const influences=mesh.morphTargetInfluences, data=result.array;
      for(let i=0;i<count;i++){
        const j=4*i, a=corners[j], b=corners[j+1], c=corners[j+2], d=corners[j+3];
        for(let axis=0;axis<3;axis++){
          const k=3*i+axis;
          let position=base[k];
          for(let key=0;key<morph.length;key++) position+=influences[key]*morph[key][k];
          data[k]=position+weights[j]*field[a+axis]+weights[j+1]*field[b+axis]
            +weights[j+2]*field[c+axis]+weights[j+3]*field[d+axis];
        }
      }
      result.needsUpdate=true;
      simulation.computeVertexNormals();
      const normals=simulation.attributes.normal.array, source=original.attributes.normal.array;
      const morphNormals=original.morphAttributes.normal;
      for(let i=0;i<normals.length;i++){
        let delta=0,normalDelta=0;
        for(let key=0;key<morph.length;key++){
          delta+=influences[key]*morph[key][i];
          normalDelta+=influences[key]*morphNormals[key].array[i];
        }
        data[i]-=delta;
        normals[i]=source[i]+normalMix*(normals[i]-normalDelta-source[i]);
      }
      mesh.geometry=simulation;
    },
    restore(){ mesh.geometry=original; },
    dispose(){ mesh.geometry=original; simulation.dispose(); },
  };
}

export function createPaperCloth(T,paper,cache) {
  const {start,fps,frames,sectors,levels,metresPerUnit}=cache;
  const stride=3*sectors*(levels+1);
  const decoded=atob(cache.data), packed=new Int16Array(stride*frames);
  if(cache.version!==1 || decoded.length!==2*packed.length) throw new Error('滤纸物理缓存格式有误');
  for(let i=0;i<packed.length;i++) packed[i]=decoded.charCodeAt(2*i)|(decoded.charCodeAt(2*i+1)<<8);
  const field=new Float32Array(stride);
  const parts=paper.children.filter(mesh=>mesh.morphTargetDictionary?.Seated!==undefined)
    .map(mesh=>bindMesh(T,mesh,sectors,levels));
  let previous=null;
  return {
    sample(time) {
      const f=(time-start)*fps;
      const active=Number.isFinite(time) && f>0 && f<frames-1;
      if(!active){
        if(previous!==null) for(const part of parts) part.restore();
        previous=null;
        return;
      }
      if(time===previous) return;
      previous=time;
      const i=Math.floor(f), blend=f-i, a=i*stride, b=a+stride;
      for(let j=0;j<stride;j++) field[j]=(packed[a+j]+blend*(packed[b+j]-packed[a+j]))*metresPerUnit;
      const normalMix=T.MathUtils.smoothstep(Math.min(f,frames-1-f),0,4);
      for(const part of parts) part.apply(field,normalMix);
    },
    dispose(){ for(const part of parts) part.dispose(); },
  };
}
