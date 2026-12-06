import { BREWER_SCALE } from './brew-layout.js';

const mm = BREWER_SCALE / 1000;
const volumePerMl = 1000 * mm**3;

// Inner cupstock meridian from the supplied GLB, measured in millimetres
// from the foot. The first ring is the edge of the recessed paper floor.
const inner = [
  [4.42,25.96],[4.47,26.92],[4.67,27.68],[5.03,27.97],[6.40,28.20],[8.00,28.37],
  [81.50,39.27],[83.30,39.43],[83.91,39.52],[84.39,39.84],[84.67,40.26],[84.73,40.78],
].map(([height,radius]) => ({height:height*mm, radius:radius*mm}));
const bottom = inner[0], lip = inner.at(-1);
export const TASTING_RIM_HEIGHT = lip.height;

function radiusAt(y) {
  for (let i=1; i<inner.length; i++) {
    const b=inner[i], a=inner[i-1];
    if (y<=b.height) {
      const u=Math.max(0,(y-a.height)/(b.height-a.height));
      return a.radius+(b.radius-a.radius)*u;
    }
  }
  return lip.radius;
}

// An upright pour fills successive conical frusta. Inverting each volume
// keeps the visible waterline on the wall even for the first arriving drop.
export function tastingCoffeeHeight(ml) {
  let volume=Math.max(0,ml)*volumePerMl;
  for (let i=1;i<inner.length;i++) {
    const a=inner[i-1], b=inner[i], dy=b.height-a.height;
    const capacity=Math.PI*dy*(a.radius*a.radius+a.radius*b.radius+b.radius*b.radius)/3;
    if (volume>capacity) { volume-=capacity; continue; }
    const slope=(b.radius-a.radius)/dy;
    const r=Math.cbrt(a.radius**3+3*slope*volume/Math.PI);
    return a.height+3*volume/(Math.PI*(a.radius*a.radius+a.radius*r+r*r));
  }
  return lip.height;
}

// Integrate each frustum over just the elevations intersected by the free
// surface. This remains continuous even when the tilt is almost zero and
// the partially wetted band is much thinner than a millimetre.
const abscissae=[-.90617985,-.53846931,0,.53846931,.90617985];
const weights=[.23692689,.47862867,.56888889,.47862867,.23692689];
function tiltedVolume(level, cos, sin, crest) {
  let volume=0;
  for (let i=1; i<inner.length && inner[i].height<=crest.height; i++) {
    const a=inner[i-1], b=inner[i], dy=b.height-a.height, dr=b.radius-a.radius;
    const fullA=level-a.height*cos-a.radius*sin, fullB=level-b.height*cos-b.radius*sin;
    const wetA=level-a.height*cos+a.radius*sin, wetB=level-b.height*cos+b.radius*sin;
    if (wetA<=0 && wetB<=0) continue;
    const cuts=[0,1];
    if (fullA*fullB<0) cuts.push(fullA/(fullA-fullB));
    if (wetA*wetB<0) cuts.push(wetA/(wetA-wetB));
    cuts.sort((x,y)=>x-y);
    for (let j=1; j<cuts.length; j++) {
      const l=cuts[j-1], r=cuts[j], mid=(l+r)/2, half=(r-l)/2;
      if (wetA+(wetB-wetA)*mid<=0) continue;
      if (fullA+(fullB-fullA)*mid>=0) {
        const r0=a.radius+l*dr, r1=a.radius+r*dr;
        volume+=Math.PI*(r-l)*dy*(r0*r0+r0*r1+r1*r1)/3;
        continue;
      }
      for (let k=0;k<weights.length;k++) {
        const u=mid+half*abscissae[k], radius=a.radius+dr*u;
        const cut=Math.max(-1,Math.min(1,(level-(a.height+dy*u)*cos)/(radius*sin)));
        volume+=half*dy*weights[k]*radius*radius*(Math.PI-Math.acos(cut)+cut*Math.sqrt(1-cut*cut));
      }
    }
  }
  return volume;
}

// The drink has to pass the crest of the rolled lip in the gravity frame.
// Which part of the roll forms that crest changes as the bear tips the cup.
export function tastingRimContact(angle) {
  const cos=Math.cos(angle), sin=Math.sin(angle);
  let crest=lip;
  for (let i=6;i<inner.length;i++) {
    const ring=inner[i];
    if (ring.height*cos-ring.radius*sin>crest.height*cos-crest.radius*sin) crest=ring;
  }
  return crest;
}

function tiltedLevel(ml,cos,sin,crest) {
  if (sin<.0001) return tastingCoffeeHeight(ml)*cos;
  let lo=bottom.height*cos-bottom.radius*sin, hi=crest.height*cos-crest.radius*sin;
  const volume=ml*volumePerMl;
  for (let i=0;i<18;i++) {
    const mid=(lo+hi)/2;
    if (tiltedVolume(mid,cos,sin,crest)<volume) lo=mid;
    else hi=mid;
  }
  return (lo+hi)/2;
}

// Intersect the hydrostatic plane with the two meridians in the direction
// of tilt. At a steep sip one end can cross the flat floor instead of a wall.
function sectionBounds(level, cos, sin, crest) {
  const atTop=crest.height*cos, atBase=bottom.height*cos;
  const ends=[];
  for (const direction of [-1,1]) {
    for (let i=1; i<inner.length && inner[i].height<=crest.height; i++) {
      const a=inner[i-1], b=inner[i];
      const lo=a.height*cos+direction*a.radius*sin;
      const hi=b.height*cos+direction*b.radius*sin;
      if (level<Math.min(lo,hi) || level>Math.max(lo,hi) || hi===lo) continue;
      ends.push(direction*(a.radius+(b.radius-a.radius)*(level-lo)/(hi-lo)));
    }
  }
  if (sin>0 && Math.abs(level-atBase)<=bottom.radius*sin) ends.push((level-atBase)/sin);
  if (sin>0 && Math.abs(level-atTop)<=crest.radius*sin) ends.push((level-atTop)/sin);
  return [Math.min(...ends),Math.max(...ends)];
}

export function createTastingCoffee(T, cup) {
  const rows=65, cols=17, geometry=new T.BufferGeometry(), indices=[];
  const positions=new T.Float32BufferAttribute(rows*cols*3,3).setUsage(T.DynamicDrawUsage);
  const normals=new T.Float32BufferAttribute(rows*cols*3,3).setUsage(T.DynamicDrawUsage);
  geometry.setAttribute('position',positions);
  geometry.setAttribute('normal',normals);
  for (let i=1;i<rows;i++) for (let j=1;j<cols;j++) {
    const k=i*cols+j;
    indices.push(k-cols-1,k-cols,k-1,k-cols,k,k-1);
  }
  geometry.setIndex(indices);
  const material=new T.MeshPhysicalMaterial({
    color:0x42200f,roughness:.18,ior:1.333,clearcoat:.65,clearcoatRoughness:.14,
  });
  const mesh=new T.Mesh(geometry,material);
  mesh.name='Coffee in the tasting cup';
  mesh.visible=false;
  mesh.frustumCulled=false;
  cup.add(mesh);
  const quaternion=new T.Quaternion(),up=new T.Vector3();
  const fractions=Array.from({length:rows},(_,i)=>(1-Math.cos(Math.PI*i/(rows-1)))*.5);
  function update(ml,impact=0,clock=0) {
    mesh.visible=ml>.002;
    if (!mesh.visible) { mesh.position.set(0,bottom.height,0); return; }
    cup.getWorldQuaternion(quaternion);
    up.set(0,1,0).applyQuaternion(quaternion.invert());
    const sin=Math.hypot(up.x,up.z), cos=up.y;
    const ax=sin>.000001?up.x/sin:1, az=sin>.000001?up.z/sin:0;
    const crest=tastingRimContact(Math.atan2(sin,cos));
    const level=tiltedLevel(ml,cos,sin,crest);
    const [lo,hi]=sectionBounds(level,cos,sin,crest);
    const mid=(lo+hi)/2;
    mesh.position.set(mid*ax,(level-mid*sin)/cos,mid*az);
    for (let i=0;i<rows;i++) {
      const q=lo+(hi-lo)*fractions[i], y=(level-q*sin)/cos;
      const radius=radiusAt(y), halfWidth=Math.sqrt(Math.max(0,radius*radius-q*q));
      for (let j=0;j<cols;j++) {
        const w=halfWidth*(2*j/(cols-1)-1), x=q*ax-w*az, z=q*az+w*ax;
        const k=i*cols+j;
        positions.setXYZ(k,x-mesh.position.x,y-mesh.position.y,z-mesh.position.z);
        // Ripples travel away from the arriving jet while the mean surface
        // remains level. In the raised cup the ripples have settled.
        const radial=Math.hypot(x,z);
        const slope=impact*.12*Math.sin(92*radial-29*clock)*Math.exp(-7*radial)/Math.max(.015,radial);
        normals.setXYZ(k,up.x+x*slope,up.y,up.z+z*slope);
      }
    }
    positions.needsUpdate=normals.needsUpdate=true;
  }
  return {mesh,height:tastingCoffeeHeight,update};
}
