import { uniform, uv, vec2 } from 'three/tsl';
import { volumePerMl } from './carafe-profile.js';
import print from '../assets/rinse-pail-print.json' with { type: 'json' };

// Stage units. Keep the wide face towards the learner and the short sides
// along the flight corridor between the paper rack and the dosing cup.
const halfWidth = .430, halfDepth = .262, corner = .068;
export const PAIL_RIM_Y = .700;
const trayInset = .028, trayY = .672, drainY = .535;
const slotHalfSegment = .107, slotRadius = .049;
const sideBottom = [.047,.044], sideTop = [.016,.674]; // inset and elevation

export function pailFootprintDistance(x, z, inset = 0) {
  const qx = Math.abs(x) - (halfWidth - corner);
  const qz = Math.abs(z) - (halfDepth - corner);
  return Math.hypot(Math.max(qx,0),Math.max(qz,0)) + Math.min(Math.max(qx,qz),0) - corner + inset;
}

export function pailDrainDistance(x, z) {
  return Math.hypot(Math.max(0, Math.abs(x) - slotHalfSegment), z) - slotRadius;
}

export function pailTrayHeight(x, z) {
  const fromSlot = Math.max(0, pailDrainDistance(x,z));
  const toEdge = Math.max(0, -pailFootprintDistance(x,z,trayInset));
  const u = fromSlot / (fromSlot + toEdge);
  return drainY + (trayY - drainY) * u * (.67 + .33*u);
}

// Each closed outline uses the same samples along its straight edges and its
// four corner arcs. This gives the rolled lip a constant gauge even at a bend.
function outline(inset) {
  const cx = halfWidth-corner, cz = halfDepth-corner, r = corner-inset;
  const points = [];
  for (let quadrant=0; quadrant<4; quadrant++) {
    const x=quadrant===0 || quadrant===3 ? cx : -cx;
    const z=quadrant<2 ? cz : -cz;
    const start=quadrant*Math.PI/2, end=start+Math.PI/2;
    for (let i=0; i<=12; i++) {
      const a=start+i*Math.PI/24;
      points.push([x+r*Math.cos(a),z+r*Math.sin(a)]);
    }
    for (let i=1; i<16; i++) {
      const f=1-2*i/16;
      const ex=quadrant%2===0 ? x*f : x, ez=quadrant%2===0 ? z : z*f;
      points.push([ex+r*Math.cos(end),ez+r*Math.sin(end)]);
    }
  }
  return points;
}

function ringGeometry(T, rows, upward, capped = false) {
  const positions = [], colors = [], indices = [];
  const count=rows[0].length;
  for (const row of rows) {
    for (const [x,y,z,shade=1] of row) {
      positions.push(x,y,z);
      colors.push(shade,shade,shade);
    }
  }
  for (let j=1; j<rows.length; j++) {
    for (let i=0; i<count; i++) {
      const a=(j-1)*count+i, b=(j-1)*count+(i+1)%count;
      if (upward) indices.push(a,b,a+count,b,b+count,a+count);
      else indices.push(a,a+count,b,b,a+count,b+count);
    }
  }
  if (capped) {
    for (const row of [0,rows.length-1]) {
      const center=positions.length/3, start=row*count;
      const [,y,,shade=1]=rows[row][0];
      positions.push(0,y,0); colors.push(shade,shade,shade);
      for(let i=0;i<count;i++) {
        const a=start+i,b=start+(i+1)%count;
        if(row===0) indices.push(center,a,b);
        else indices.push(center,b,a);
      }
    }
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position',new T.Float32BufferAttribute(positions,3));
  geometry.setAttribute('color',new T.Float32BufferAttribute(colors,3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function wallGeometry(T, profile, capped = false) {
  return ringGeometry(T,profile.map(([inset,y,light]) =>
    outline(inset).map(([x,z]) => [x,y,z,light])),false,capped);
}

function trayGeometry(T) {
  const bands=20, rows=Array.from({length:bands+5},()=>[]);
  for (const [x,z] of outline(trayInset)) {
    const limit=Math.hypot(x,z), dx=x/limit, dz=z/limit;
    // Intersection of this radial line with the stadium-shaped drain.
    const r = slotRadius*Math.abs(dx) <= slotHalfSegment*Math.abs(dz)
      ? slotRadius/Math.abs(dz)
      : slotHalfSegment*Math.abs(dx) + Math.sqrt(slotRadius**2 - (slotHalfSegment*dz)**2);
    rows[0].push([(r-.006)*dx,drainY-.053,(r-.006)*dz,.17]);
    rows[1].push([(r-.006)*dx,drainY-.016,(r-.006)*dz,.39]);
    rows[2].push([(r-.005)*dx,drainY-.007,(r-.005)*dz,.69]);
    rows[3].push([(r-.003)*dx,drainY-.002,(r-.003)*dz,.90]);
    for (let j=0; j<=bands; j++) {
      const rad=r+(limit-r)*j/bands;
      rows[j+4].push([rad*dx,pailTrayHeight(rad*dx,rad*dz),rad*dz,1]);
    }
  }
  return ringGeometry(T,rows,true);
}

function labelGeometry(T, artwork) {
  const positions = [], normals = [];
  const slope = (sideBottom[0]-sideTop[0])/(sideTop[1]-sideBottom[1]);
  const length = Math.hypot(1,slope);
  for (let i=0; i<artwork.points.length; i+=2) {
    const x=artwork.points[i]*.0001, y=artwork.points[i+1]*.0001;
    positions.push(x,y,halfDepth-sideBottom[0]+(y-sideBottom[1])*slope+.00065);
    normals.push(0,-slope/length,1/length);
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position',new T.Float32BufferAttribute(positions,3));
  geometry.setAttribute('normal',new T.Float32BufferAttribute(normals,3));
  geometry.setIndex(artwork.triangles);
  return geometry;
}

export function createRinsePail(T) {
  const pail = new T.Group();
  pail.name = 'Rinse waste pail';
  function glaze(name, color, roughness, vertexColors = false) {
    const material = new T.MeshPhysicalMaterial({
      color, roughness, metalness: .025, clearcoat: .5, clearcoatRoughness: .20,
      vertexColors,
    });
    material.name = name;
    return material;
  }
  function add(name, geometry, material) {
    const mesh = new T.Mesh(geometry,material);
    mesh.name = name;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    pail.add(mesh);
    return mesh;
  }
  const shell=wallGeometry(T,[
    [.063,0],[.057,0],[.052,.003],[.048,.010],[.047,.020],sideBottom,sideTop,
    [.015,.680],[.019,.687],[.025,.687],[trayInset,.680],[trayInset,.662],
    [.055,.054,.18],[.058,.046,.15],[.063,.042,.15],
  ],true);
  add('Enamel pail shell',shell,glaze('Ivory fired enamel',0xf1e1c6,.30,true));
  const rim = [];
  for (let i=0; i<=24; i++) {
    const a=i*2*Math.PI/24;
    rim.push([.015*(1-Math.cos(a)),PAIL_RIM_Y-.014+.014*Math.sin(a)]);
  }
  add('Forest green rolled rim',wallGeometry(T,rim),glaze('Forest green enamel',0x28432a,.21));
  add('Sloped drain tray',trayGeometry(T),glaze('Ivory drain pan',0xf2e3ca,.28,true));
  add('Orange droplet and arrow',labelGeometry(T,print.orange),glaze('Transfer orange ink',0xd46c18,.34)).castShadow = false;
  add('润纸废水',labelGeometry(T,print.green),glaze('Transfer forest ink',0x365335,.34)).castShadow = false;
  return pail;
}

export function createPailContact(T,pail,tableY) {
  const material=new T.MeshBasicNodeMaterial({color:0x493c31,transparent:true,depthWrite:false});
  const contact=uniform(1);
  const width=2*halfWidth+.18, depth=2*halfDepth+.18;
  const q=uv().sub(.5).mul(vec2(width,depth)).abs().sub(vec2(halfWidth-corner,halfDepth-corner));
  const distance=q.max(0).length().add(q.x.max(q.y).min(0)).sub(corner-sideBottom[0]);
  material.opacityNode=distance.smoothstep(-.026,.055).oneMinus().mul(.34).mul(contact);
  const mesh=new T.Mesh(new T.PlaneGeometry(width,depth),material);
  mesh.name='Enamel box foot contact';
  pail.add(mesh);
  const flat=new T.Quaternion().setFromAxisAngle(new T.Vector3(1,0,0),-Math.PI/2);
  const up=new T.Vector3(0,1,0), inverse=new T.Quaternion();
  return () => {
    const lift=Math.max(0,pail.position.y-tableY);
    contact.value=1-T.MathUtils.smoothstep(lift,0,.18);
    mesh.visible=contact.value>0;
    if(!mesh.visible) return;
    inverse.copy(pail.quaternion).invert();
    mesh.position.set(.011,.0008-lift,-.008).applyQuaternion(inverse);
    mesh.quaternion.setFromAxisAngle(up,pail.rotation.y).multiply(flat).premultiply(inverse);
  };
}

export function createReservoirWater(T, material) {
  // The surface meets the straight walls of the reservoir just below the tray.
  const inset=.055, width=halfWidth-inset, depth=halfDepth-inset;
  const area=4*width*depth-(4-Math.PI)*(corner-inset)**2;
  const geometry=new T.ShapeGeometry(new T.Shape(outline(inset).map(([x,z])=>new T.Vector2(x,-z))));
  geometry.rotateX(-Math.PI/2);
  const mesh=new T.Mesh(geometry,material);
  mesh.name='Collected rinse water';
  function fill(ml) {
    mesh.visible=ml>.1;
    const rise=Math.max(0,ml)*volumePerMl/area;
    mesh.position.y=.043+rise;
    const widening=rise*(inset-trayInset)/(.662-.054);
    mesh.scale.set(1+widening/width,1,1+widening/depth);
  }
  return {mesh,fill};
}
