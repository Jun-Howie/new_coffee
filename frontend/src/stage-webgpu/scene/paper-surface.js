import { attribute, float, mix, normalMap, positionGeometry, texture } from 'three/tsl';
import { FIRST_PAPER_CONTACT, paperRinseArrival, paperWetAt } from './paper-rinse.js';

const TAU=2*Math.PI;
const wrap=u=>u-Math.floor(u);
const RINSE_END=12.5;

// The glass GLB is a lathe whose UV rows run from the bore, over the rolled
// lip and back down the outside. Read the inner radius of each actual flute.
function innerGlassRadius(glass) {
  const {uv,position}=glass.geometry.attributes;
  const columns=new Set(), rows=new Map();
  for(let i=0;i<uv.count;i++) columns.add(uv.getX(i));
  const sectors=columns.size-1;
  for(let i=0;i<uv.count;i++) {
    const key=uv.getY(i);
    if(!rows.has(key)) rows.set(key,{y:position.getY(i),r:new Float32Array(sectors+1)});
    rows.get(key).r[Math.round(uv.getX(i)*sectors)]=Math.hypot(position.getX(i),position.getZ(i));
  }
  const inside=[];
  for(const [,row] of [...rows].sort((a,b)=>a[0]-b[0])) {
    if(inside.length && row.y<inside.at(-1).y) break;
    row.crest=Math.min(...row.r);
    inside.push(row);
  }
  return (p,section)=>{
    let lo=0,hi=inside.length-1;
    while(hi-lo>1) {
      const mid=(lo+hi)>>1;
      if(inside[mid].y<=p.y)lo=mid;else hi=mid;
    }
    const a=inside[lo], b=inside[hi];
    const h=Math.max(0,Math.min(1,(p.y-a.y)/(b.y-a.y)));
    const u=wrap(Math.atan2(-p.z,p.x)/TAU)*sectors;
    const i=Math.min(sectors-1,Math.floor(u)),f=u-i;
    section.wall=(a.r[i]*(1-f)+a.r[i+1]*f)*(1-h)+(b.r[i]*(1-f)+b.r[i+1]*f)*h;
    section.crest=a.crest*(1-h)+b.crest*h;
  };
}

function surfaceMaterial(T,library,dry,wet) {
  const mat=library.fromMaterial(dry);
  const water=attribute('paperMoisture','float').clamp(0,1);
  const color=m=>m.map ? texture(m.map).rgb.mul(m.color) : m.color;
  const rough=m=>m.roughnessMap ? texture(m.roughnessMap).g.mul(m.roughness) : float(m.roughness);
  mat.name='Rinsed '+dry.name;
  // Retain a little of the warm dry fibre colour through the thin water film.
  mat.colorNode=mix(color(dry),color(wet),water.mul(.87));
  mat.roughnessNode=mix(rough(dry),rough(wet),water);
  if(dry.normalMap && wet.normalMap) {
    mat.normalNode=normalMap(mix(texture(dry.normalMap),texture(wet.normalMap),water),
      mix(dry.normalScale,wet.normalScale,water));
  }
  mat.transmission=0;mat.transparent=false;mat.side=T.DoubleSide;
  return mat;
}

// Retrieve the triangle actually drawn at a material point, including the
// single tip fan and the reversal of the authored diagonals at the far seam.
function surfacePoint(T,mesh) {
  const uv=mesh.geometry.attributes.uv,us=new Set(),vs=new Set();
  for(let i=0;i<uv.count;i++){us.add(uv.getX(i));vs.add(uv.getY(i));}
  const cols=us.size-1,rows=vs.size-1;
  const grid=new Uint16Array((cols+1)*(rows+1));
  for(let i=0;i<uv.count;i++){
    const row=Math.round((1-uv.getY(i))*rows);
    if(row===0)grid.fill(i,0,cols+1);
    else grid[row*(cols+1)+Math.round(uv.getX(i)*cols)]=i;
  }
  const tmp=new T.Vector3();
  return (u,h,out)=>{
    const x=wrap(u)*cols,y=Math.max(0,Math.min(1,h))*rows;
    const col=Math.min(cols-1,Math.floor(x)),row=Math.min(rows-1,Math.floor(y));
    const dx=x-col,dy=y-row;
    const a=row*(cols+1)+col,b=a+1,d=a+cols+1,c=d+1;
    out.set(0,0,0);
    const add=(j,w)=>out.addScaledVector(mesh.getVertexPosition(grid[j],tmp),w);
    if(row===0){add(a,1-dy);add(d,dy*(1-dx));add(c,dy*dx);}
    else if(col<cols/2) {
      if(dx>dy){add(a,1-dx);add(b,dx-dy);add(c,dy);}
      else{add(a,1-dy);add(c,dx);add(d,dy-dx);}
    }else if(dx+dy<1){add(a,1-dx-dy);add(b,dx);add(d,dy);}
    else{add(b,1-dy);add(c,dx+dy-1);add(d,1-dx);}
    return mesh.localToWorld(out);
  };
}

// Polar cross-section of the actual seated sheet, including the wet flutes.
// Both grounds and free liquid use the same inner wall in the brewing pose.
export function linerContour(T, gear, height, samples = 96) {
  const points = [], point = new T.Vector3();
  for (let i=0; i<samples; i++) {
    let lo=0, hi=1;
    for (let j=0; j<12; j++) {
      const h=(lo+hi)*.5;
      gear.paperWallPoint(i/samples,h,point);
      if (point.y<height) lo=h; else hi=h;
    }
    points.push({angle:Math.atan2(point.z,point.x), radius:Math.hypot(point.x,point.z)});
  }
  points.sort((a,b)=>a.angle-b.angle);
  const first=points[0], last=points.at(-1);
  points.unshift({angle:last.angle-2*Math.PI,radius:last.radius});
  points.push({angle:first.angle+2*Math.PI,radius:first.radius});
  return angle=>{
    let lo=0, hi=points.length-1;
    while (hi-lo>1) {
      const mid=(lo+hi)>>1;
      if (points[mid].angle<=angle) lo=mid; else hi=mid;
    }
    const a=points[lo], b=points[hi];
    return T.MathUtils.lerp(a.radius,b.radius,(angle-a.angle)/(b.angle-a.angle));
  };
}

export function createPaperSurface(T,{paper,dripper,nominalPose,dryKey,dampMap,materialLibrary}) {
  const glass=dripper.children.find(o=>/spiral.cone/i.test(o.name));
  const sheet=paper.children.find(o=>/folded.cone/i.test(o.name));
  const radiusAt=innerGlassRadius(glass);
  const wallPoint=surfacePoint(T,sheet);
  const materials=new Map(), parts=[];
  const point=new T.Vector3(),delta=new T.Vector3(),section={};
  for(const mesh of paper.children) {
    const keys=mesh.morphTargetDictionary;
    if(!keys)continue;
    const source=mesh.geometry,dry=mesh.material,wet=dampMap.get(mesh);
    if(!materials.has(dry)){
      // The folded sheet uses GLB morph buffers. Wet coordinates already
      // include the deformation and need their own WebGPU pipeline.
      const folded=surfaceMaterial(T,materialLibrary,dry,wet);
      const rinsed=surfaceMaterial(T,materialLibrary,dry,wet);
      rinsed.positionNode=positionGeometry;
      materials.set(dry,{folded,rinsed});
    }
    const dryId=keys[dryKey];
    const surface=new T.BufferGeometry();
    surface.setIndex(source.index);surface.setAttribute('uv',source.attributes.uv);
    const base=source.attributes.position, uv=source.attributes.uv;
    const positions=new Float32Array(3*base.count),dryPositions=new Float32Array(positions.length);
    const dryNormals=new Float32Array(positions.length),contact=new Float32Array(base.count);
    const displacement=new Float32Array(positions.length),arrival=new Float32Array(base.count);
    const moisture=new Float32Array(base.count);
    source.setAttribute('paperMoisture',new T.BufferAttribute(new Float32Array(base.count),1));
    const posAttr=new T.BufferAttribute(positions,3).setUsage(T.DynamicDrawUsage);
    const wetAttr=new T.BufferAttribute(moisture,1).setUsage(T.DynamicDrawUsage);
    surface.setAttribute('position',posAttr);surface.setAttribute('paperMoisture',wetAttr);
    surface.setAttribute('normal',new T.Float32BufferAttribute(positions.length,3).setUsage(T.DynamicDrawUsage));
    // 'Seated' was authored in an upright nominal mount. The dry cone can
    // settle a little off-centre; express the wet endpoint in that same
    // settled object's local frame so the filter moves as one piece later.
    mesh.updateMatrix();glass.updateWorldMatrix(true,false);mesh.updateWorldMatrix(true,false);
    const toGlass=glass.matrixWorld.clone().invert().multiply(nominalPose).multiply(mesh.matrix);
    const toPaper=mesh.matrixWorld.clone().invert().multiply(glass.matrixWorld);
    const impression=/crimp.impressions/i.test(mesh.name);
    for(let i=0;i<base.count;i++){
      point.fromBufferAttribute(source.attributes.normal,i)
        .add(delta.fromBufferAttribute(source.morphAttributes.normal[dryId],i)).normalize().toArray(dryNormals,3*i);
      point.fromBufferAttribute(base,i).add(delta.fromBufferAttribute(source.morphAttributes.position[dryId],i));
      point.toArray(dryPositions,3*i);
      point.fromBufferAttribute(base,i).add(delta.fromBufferAttribute(source.morphAttributes.position[keys.Seated],i));
      const h=impression?uv.getX(i)/63:1-uv.getY(i);
      const u=mesh===sheet ? uv.getX(i) : wrap(Math.atan2(point.z,-point.x)/TAU);
      arrival[i]=paperRinseArrival(u,h);
      point.applyMatrix4(toGlass);
      const r=Math.hypot(point.x,point.z);
      // The tip drains through the outlet. Higher up the flexible wet paper
      // rests on the rib crests and bridges part of the intervening valleys.
      if(r>1e-7){
        const engagement=T.MathUtils.smoothstep(h,.12,.36);
        const clearance=mesh===sheet?.00048:.00030;
        radiusAt(point,section);
        // A sheet of wet pulp spans the space between two ribs under tension.
        // It sags only part of the groove depth; it cannot wrap both flanks.
        const pressed=section.crest+.13*(section.wall-section.crest)-clearance;
        const fitted=Math.min(section.wall-clearance,r+engagement*(pressed-r));
        point.x*=fitted/r;point.z*=fitted/r;
      }
      point.applyMatrix4(toPaper);
      displacement[3*i]=point.x-dryPositions[3*i];
      displacement[3*i+1]=point.y-dryPositions[3*i+1];
      displacement[3*i+2]=point.z-dryPositions[3*i+2];
    }
    parts.push({mesh,source,surface,...materials.get(dry),dryId,dryPositions,dryNormals,contact,displacement,
      arrival,positions,moisture,posAttr,wetAttr});
  }
  let previous=null;
  function setDry() {
    for(const {mesh,source,folded,dryId} of parts){
      mesh.geometry=source;mesh.material=folded;
      mesh.morphTargetInfluences.fill(0);mesh.morphTargetInfluences[dryId]=1;
    }
  }
  function sample(time) {
    if(time<=FIRST_PAPER_CONTACT){setDry();return;}
    time=Math.min(time,RINSE_END);
    for(const part of parts) {
      const {mesh,surface,rinsed,dryPositions,dryNormals,contact,displacement,positions,arrival,moisture}=part;
      mesh.geometry=surface;mesh.material=rinsed;
      if(time===previous)continue;
      for(let i=0;i<arrival.length;i++){
        moisture[i]=paperWetAt(time,arrival[i]);
        // Water darkens the fibres before they relax onto the flutes.
        const fit=T.MathUtils.smoothstep(time-arrival[i],.16,1.18);
        contact[i]=fit;
        for(let axis=0;axis<3;axis++){
          const j=3*i+axis;
          positions[j]=dryPositions[j]+fit*displacement[j];
        }
      }
      part.posAttr.needsUpdate=true;part.wetAttr.needsUpdate=true;
      surface.computeVertexNormals();
      // Unreached paper must keep the dry GLB's authored shading, including
      // across its two-sided fold. Ease into the fitted surface normal locally.
      const normals=surface.attributes.normal.array;
      for(let i=0;i<contact.length;i++){
        for(let axis=0;axis<3;axis++){
          const j=3*i+axis;
          normals[j]=dryNormals[j]+contact[i]*(normals[j]-dryNormals[j]);
        }
      }
      surface.computeBoundingSphere();
    }
    previous=time;
  }
  setDry();
  return {setDry,sample,wallPoint,dispose(){
    for(const {surface,source} of parts){surface.dispose();source.dispose();}
    for(const {folded,rinsed} of materials.values()){folded.dispose();rinsed.dispose();}
  }};
}
