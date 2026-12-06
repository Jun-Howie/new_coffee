import assert from 'node:assert/strict';
import { Box3, Matrix4, Vector3 } from 'three/webgpu';

// Keep a box around each patch of real triangles. Distances between disjoint
// boxes are conservative lower bounds on the surfaces, including face edges.
function patches(mesh, parent, speechBinds = []) {
  const inverse = parent.matrixWorld.clone().invert();
  const count = mesh.geometry.attributes.position.count;
  function skin() {
    return Array.from({length:count},(_,i) => mesh.getVertexPosition(i,new Vector3())
      .applyMatrix4(mesh.matrixWorld).applyMatrix4(inverse));
  }
  const points = skin();
  const saved = speechBinds.map(({index}) => mesh.morphTargetInfluences[index]);
  for (const {index,weight} of speechBinds) mesh.morphTargetInfluences[index] = weight;
  const open = speechBinds.length ? skin() : points;
  speechBinds.forEach(({index},i) => { mesh.morphTargetInfluences[index] = saved[i]; });
  const bounds = new Box3().setFromPoints(points);
  const size = bounds.getSize(new Vector3());
  const cell = Math.max(size.x,size.y,size.z)/18;
  const index = mesh.geometry.index.array, center = new Vector3(), edge = new Vector3(), normal = new Vector3();
  const bins = new Map();
  for (let i=0;i<index.length;i+=3) {
    const a=index[i], b=index[i+1], c=index[i+2];
    center.copy(points[a]).add(points[b]).add(points[c]).multiplyScalar(1/3).sub(bounds.min);
    const key = Math.floor(center.x/cell)+32*Math.floor(center.y/cell)+1024*Math.floor(center.z/cell);
    let patch = bins.get(key);
    if (!patch) { patch = {bounds:new Box3(),points:new Set(),normal:new Vector3()}; bins.set(key,patch); }
    patch.points.add(points[a]).add(points[b]).add(points[c]).add(open[a]).add(open[b]).add(open[c]);
    patch.normal.add(normal.subVectors(points[b],points[a]).cross(edge.subVectors(points[c],points[a])));
  }
  for (const patch of bins.values()) {
    patch.points = [...patch.points];
    patch.bounds.setFromPoints(patch.points);
    patch.normal.normalize();
  }
  return [...bins.values()];
}

function tree(boxes) {
  const bounds = new Box3();
  for (const patch of boxes) bounds.union(patch.bounds);
  const extent = bounds.getSize(new Vector3());
  const axis = extent.x>extent.y && extent.x>extent.z ? 'x' : extent.y>extent.z ? 'y' : 'z';
  const node = {bounds,extent:extent[axis],world:new Box3(),stamp:0};
  if (boxes.length>1) {
    boxes.sort((a,b) => a.bounds.min[axis]+a.bounds.max[axis]-b.bounds.min[axis]-b.bounds.max[axis]);
    const mid = Math.floor(boxes.length/2);
    node.left = tree(boxes.slice(0,mid)); node.right = tree(boxes.slice(mid));
  } else node.patch=boxes[0];
  return node;
}

function distanceSquared(a,b) {
  const x = Math.max(0,a.min.x-b.max.x,b.min.x-a.max.x);
  const y = Math.max(0,a.min.y-b.max.y,b.min.y-a.max.y);
  const z = Math.max(0,a.min.z-b.max.z,b.min.z-a.max.z);
  return x*x+y*y+z*z;
}

export async function createSpoutClearance(parser, head, kettle, primaryPart = /gooseneck/i) {
  const headPatches = [], spout = [], body = [];
  const speech = parser.json.extensions.VRMC_vrm.expressions.preset.aa.morphTargetBinds;
  for (const name of ['Bear_Head','Bear_Nose','Muzzle','Bear_Eye.L','Bear_Eye.R','Bear_Ear.L','Bear_Ear.R',
    'Brow.L','Brow.R','MouthCrease','OralCavity']) {
    const index = parser.json.nodes.findIndex(n => n.name===name);
    assert.notEqual(index,-1,name);
    const node = await parser.getDependency('node',index);
    node.updateWorldMatrix(true,true);
    node.traverse(mesh => {
      if (!mesh.isSkinnedMesh) return;
      const {skinWeight, skinIndex} = mesh.geometry.attributes;
      for (let i=0;i<skinWeight.count;i++) for (let j=0;j<4;j++) {
        if (skinWeight.getComponent(i,j)>1e-6)
          assert.equal(mesh.skeleton.bones[skinIndex.getComponent(i,j)],head,'head surface no longer bound to head alone');
      }
      headPatches.push(...patches(mesh,head,speech.filter(b => b.node===index)));
    });
  }
  kettle.updateWorldMatrix(true,true);
  kettle.traverse(mesh => {
    if (mesh.isMesh) (primaryPart.test(mesh.name) ? spout : body).push(...patches(mesh,kettle));
  });
  assert.ok(headPatches.length && spout.length && body.length);
  return measurePatchGaps(head,kettle,headPatches,[spout,body]);
}

export function createPropClearance(reference, prop) {
  function geometry(root) {
    const pieces=[];
    root.updateWorldMatrix(true,true);
    root.traverse(mesh => { if (mesh.isMesh) pieces.push(...patches(mesh,root)); });
    assert.ok(pieces.length);
    return pieces;
  }
  const measure=measurePatchGaps(reference,prop,geometry(reference),[geometry(prop)]);
  return maximum=>measure(maximum)[0];
}

function measurePatchGaps(reference,prop,referencePatches,groups) {
  const referenceTree = tree(referencePatches), propTrees = groups.map(tree);
  const relative = new Matrix4(), size = new Vector3(), center = new Vector3(), axis = new Vector3();
  const localAxis = new Vector3(), translation = new Vector3();
  let stamp = 0, propScale = 1;
  // A curved or diagonal patch often occupies only one corner of its box.
  // Project its actual triangle vertices onto a second separating plane.
  function projectedGap(face,part,dir) {
    let amin=Infinity,amax=-Infinity,bmin=Infinity,bmax=-Infinity;
    const m=relative.elements;
    localAxis.set(dir.x*m[0]+dir.y*m[1]+dir.z*m[2],dir.x*m[4]+dir.y*m[5]+dir.z*m[6],dir.x*m[8]+dir.y*m[9]+dir.z*m[10]);
    const shift=translation.dot(dir);
    for (const p of face.points) { const x=p.dot(dir); amin=Math.min(amin,x); amax=Math.max(amax,x); }
    for (const p of part.points) { const x=p.dot(localAxis)+shift; bmin=Math.min(bmin,x); bmax=Math.max(bmax,x); }
    return Math.max(0,bmin-amax,amin-bmax);
  }
  function nearest(face,part,limit) {
    if (part.stamp!==stamp) {
      part.world.copy(part.bounds).applyMatrix4(relative);
      part.stamp=stamp;
    }
    const gap=distanceSquared(face.bounds,part.world);
    if (gap>=limit) return limit;
    if (!face.left && !part.left) {
      axis.copy(part.world.getCenter(center)).sub(face.bounds.getCenter(center)).normalize();
      const bound=Math.max(projectedGap(face.patch,part.patch,axis),projectedGap(face.patch,part.patch,face.patch.normal));
      return Math.min(limit,Math.max(gap,bound*bound));
    }
    if (face.left && (!part.left || face.extent>=part.extent*propScale)) {
      limit=nearest(face.left,part,limit);
      return nearest(face.right,part,limit);
    }
    limit=nearest(face,part.left,limit);
    return nearest(face,part.right,limit);
  }
  return function clearance(maximum=.75) {
    reference.updateWorldMatrix(true,false); prop.updateWorldMatrix(true,false);
    const scale=reference.getWorldScale(size).x;
    relative.copy(reference.matrixWorld).invert().multiply(prop.matrixWorld);
    translation.setFromMatrixPosition(relative);
    propScale=prop.getWorldScale(size).x/scale;
    stamp++;
    return propTrees.map(root => scale*Math.sqrt(nearest(referenceTree,root,(maximum/scale)**2)));
  };
}
