import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { register } from 'node:module';
import { test } from 'node:test';
import * as T from 'three/webgpu';
import { PAPER_TAKE_SECONDS, paperPlayTime } from '../../src/coffee_helper/static/paper-timing.js';

register('data:text/javascript,' + encodeURIComponent(`
  export async function load(url, context, next) {
    if (!url.endsWith('?url')) return next(url, context);
    return {format:'module', source:'export default '+JSON.stringify(url.slice(0,-4)), shortCircuit:true};
  }`));
globalThis.createImageBitmap = async () => ({close() {}});
globalThis.fetch = async url => new Response(await readFile(new URL(url)));
const { loadGeometry } = await import('../src/stage-webgpu/scene/geometry.js');
const { installBrewGear } = await import('../src/stage-webgpu/scene/gear.js');
const { createLesson, lessonDuration } = await import('../src/stage-webgpu/scene/lesson.js');
const { setupBrewer } = await import('../src/stage-webgpu/scene/brewer.js');
const { setupMotion } = await import('../src/stage-webgpu/scene/motion.js');
async function placement(options = {}) {
  const roots = await loadGeometry(T);
  const gear = await installBrewGear(T,roots,{...options,materialLibrary:{fromMaterial:mat => mat.clone()}});
  const scene = new T.Scene();
  scene.add(...Object.values(roots));
  const sample = createLesson(T,{scene,roots,gear,updateBrewer:setupBrewer(T,roots.brewer, gear.dripperPool),updateMotion:setupMotion(T,roots, gear.dripperPool)});
  const papers = gear.paper.children.filter(mesh => mesh.isMesh);
  const glass = gear.dripper.children.find(mesh => /spiral.cone/i.test(mesh.name));
  assert.ok(glass && papers.length>=3,'missing glass, paper or crimped edges');
  return {scene,gear,sample,papers,glass};
}
const rigid=await placement(), cloth=await placement({paperPhysics:'cloth'});

test('the short pickup keeps the pinch, then plays the released cone at double speed', () => {
  const {gear,sample,scene}=rigid;
  const duration=lessonDuration('paper'), {release,seat,materialPointAt}=gear.paperRigid;
  assert.equal(duration,4.25);
  const at=elapsed=>sample('paper',elapsed/duration);
  at(0);
  const rest=gear.paper.position.clone();
  const grip=at(.35);
  assert.equal(grip.left.close,1);
  assert.ok(gear.paper.position.distanceTo(rest)<1e-6,'pinch the edge before lifting');
  at(.5);
  assert.ok(gear.paper.position.y>rest.y,'the folded sheet should already be rising');
  const releaseTime=paperPlayTime(release);
  assert.equal(releaseTime,2.625);
  assert.ok(Math.abs(paperPlayTime(seat)-releaseTime-(seat-release)/2)<1e-6);
  const rim=new T.Vector3(.034,.09,0);
  for (const takeTime of [release,release+.10,release+.30,seat]) {
    at(releaseTime+(takeTime-release)/2);
    scene.updateMatrixWorld(true);
    assert.ok(gear.paper.localToWorld(rim.clone()).distanceTo(materialPointAt(rim,takeTime))<1e-6);
  }
});

test('one folded sheet rests on both steel rods and clears the stand before carrying sideways', () => {
  const {gear,sample,scene,papers}=rigid, stand=gear.filterStand.children[0];
  const stock=stand.getObjectByName('Folded filters remaining in stand');
  const supports=stand.children.filter(mesh=>/upper_filter_support/.test(mesh.name));
  assert.equal(supports.length,2);
  assert.equal(stock.userData.sheetCount,16);
  const point=new T.Vector3();
  const rodGap=[Infinity,Infinity], pose=new T.Matrix4();
  let previousY=-Infinity, start, stockPose;
  for(const t of [0,1.4,1.65,2,2.3,2.55,3.1]){
    sample('paper',paperPlayTime(t)/lessonDuration('paper'));
    scene.updateMatrixWorld(true);
    start ??= gear.paper.position.clone();
    if(t<=2.55){
      assert.ok(Math.hypot(gear.paper.position.x-start.x,gear.paper.position.z-start.z)<1e-6);
      assert.ok(gear.paper.position.y>=previousY);
      previousY=gear.paper.position.y;
    } else assert.ok(Math.abs(gear.paper.position.x-start.x)>.05);
    let tip=Infinity;
    for(const mesh of papers) {
      pose.copy(stand.matrixWorld).invert().multiply(mesh.matrixWorld);
      const vertices=Array.from({length:mesh.geometry.attributes.position.count},(_,i)=>
        mesh.getVertexPosition(i,new T.Vector3()).applyMatrix4(pose));
      for(const v of vertices) {
        tip=Math.min(tip,v.y);
        if(t<=2.55 && v.y<=.076) assert.ok(Math.abs(v.z)<.015,'paper entered a wooden frame');
      }
      if(t!==0) continue;
      // A shaft runs along Z. Measure the projected triangle edges against its
      // cross-section; sparse vertex distances alone miss the tangent contact.
      const indices=mesh.geometry.index.array;
      for(let i=0;i<indices.length;i+=3) for(let edge=0;edge<3;edge++) {
        const a=vertices[indices[i+edge]], b=vertices[indices[i+(edge+1)%3]];
        const dx=b.x-a.x, dy=b.y-a.y, length=dx*dx+dy*dy;
        for(const [j,rod] of supports.entries()) {
          point.copy(rod.position).sub(a);
          const u=length ? T.MathUtils.clamp((point.x*dx+point.y*dy)/length,0,1) : 0;
          rodGap[j]=Math.min(rodGap[j],Math.hypot(point.x-u*dx,point.y-u*dy)-.00175);
        }
      }
    }
    if(t===0) assert.ok(tip>.025 && tip<.060,'paper tip must hang between the frames');
    if(t===2.55) assert.ok(tip>.080,'bottom of sheet must clear wood and steel before turning');
    stockPose ??= stock.matrixWorld.clone();
    assert.ok(stockPose.equals(stock.matrixWorld),'remaining sheets moved during pickup');
  }
  for(const gap of rodGap) assert.ok(gap>=-.00004 && gap<.0002,`paper-to-rod gap ${gap} m`);
});

test('fixed kraft sheets retain their baked layer shading after the outer sheet is removed', () => {
  const stock = rigid.gear.filterStand.getObjectByName('Folded filters remaining in stand');
  const {position, normal, color} = stock.geometry.attributes;
  assert.ok(stock.material.vertexColors && stock.material.map && color.count === position.count);
  assert.ok(rigid.papers.every(mesh => !mesh.geometry.attributes.color));
  // Sample a small patch well clear of every cut edge. Along the stack's depth
  // its two exposed faces should be brighter than the faces inside the stack.
  const patch = [];
  for (let i = 0; i < position.count; i++) {
    if (Math.abs(position.getX(i) - .0043) < .003 && Math.abs(position.getY(i) - .1065) < .004
        && Math.abs(normal.getZ(i)) > .99) patch.push({z:position.getZ(i), shade:color.getX(i)});
  }
  patch.sort((a,b) => a.z-b.z);
  assert.ok(patch.length >= 32);
  assert.ok(patch[0].shade > .95 && patch.at(-1).shade > .95);
  assert.ok(patch[Math.floor(patch.length/2)].shade < .68);
});

// Cast a horizontal ray from the central axis onto the actual glass triangles.
// Index by azimuth and height so the check covers ribs and the rolled lip.
function glassCrossSection(geometry) {
  const sectors=192, layers=96;
  geometry.computeBoundingBox();
  const {min,max} = geometry.boundingBox;
  const sector = p => Math.floor((Math.atan2(p.z,p.x)/(2*Math.PI)+1)*sectors)%sectors;
  const layer = y => Math.min(layers-1, Math.max(0,Math.floor((y-min.y)/(max.y-min.y)*layers)));
  const cells = Array.from({length:layers*sectors},() => []);
  const vertices = Array.from({length:geometry.attributes.position.count},(_,i) =>
    new T.Vector3().fromBufferAttribute(geometry.attributes.position,i));
  const indices=geometry.index.array;
  for (let i=0; i<indices.length; i+=3) {
    const tri = new T.Triangle(vertices[indices[i]],vertices[indices[i+1]],vertices[indices[i+2]]);
    const corners = [tri.a,tri.b,tri.c];
    const azimuths = corners.map(sector);
    // A triangle over the seam occupies the cells on either side of zero.
    if (Math.max(...azimuths)-Math.min(...azimuths)>sectors/2) {
      for (let j=0; j<3; j++) if (azimuths[j]<sectors/2) azimuths[j]+=sectors;
    }
    const rows=corners.map(p => layer(p.y));
    for (let row=Math.min(...rows); row<=Math.max(...rows); row++) {
      for (let col=Math.min(...azimuths); col<=Math.max(...azimuths); col++) cells[row*sectors+col%sectors].push(tri);
    }
  }
  const ray = new T.Ray(), hit = new T.Vector3();
  return (p,radius,section,measureContact) => {
    if (p.y<min.y || p.y>max.y || radius<1e-8) return false;
    ray.origin.set(0,p.y,0);
    ray.direction.set(p.x/radius,0,p.z/radius);
    section.inner=Infinity;
    section.outer=0;
    const row=layer(p.y), col=sector(p);
    for (const tri of cells[row*sectors+col]) {
      if (!ray.intersectTriangle(tri.a,tri.b,tri.c,false,hit)) continue;
      const distance=ray.direction.dot(hit);
      section.inner=Math.min(section.inner,distance);
      section.outer=Math.max(section.outer,distance);
    }
    // A horizontal ray can overstate the gap to a slanting rib. For the
    // seated pose, also measure directly to nearby glass triangles.
    if (measureContact && Math.abs(section.inner-radius)<.01) {
      for (let y=Math.max(0,row-1); y<=Math.min(layers-1,row+1); y++) {
        for (let x=col-1; x<=col+1; x++) {
          for (const tri of cells[y*sectors+(x+sectors)%sectors]) {
            section.closest=Math.min(section.closest,tri.closestPointToPoint(p,hit).distanceToSquared(p));
          }
        }
      }
    }
    return Number.isFinite(section.inner);
  };
}

test('rinsed paper rests on the rib crests, spans the channels and receives water on its visible triangles', () => {
  const {gear,glass,scene,sample,papers}=rigid, sheet=papers.find(mesh=>/folded.cone/i.test(mesh.name));
  const section=glassCrossSection(glass.geometry),hit={closest:Infinity};
  const point=new T.Vector3(),relative=new T.Matrix4(),ray=new T.Raycaster();
  const gaps=[];
  for(const time of [0,3.12,4.85,6.1,8.7,12.5]){
    sample('rinse',time/12.5);scene.updateMatrixWorld(true);
    const upper=[];
    for(const mesh of papers){
      relative.copy(glass.matrixWorld).invert().multiply(mesh.matrixWorld);
      const uv=mesh.geometry.attributes.uv;
      for(let i=0;i<uv.count;i+=3){
        mesh.getVertexPosition(i,point).applyMatrix4(relative);
        const r=Math.hypot(point.x,point.z);
        if(!section(point,r,hit,false))continue;
        const distance=hit.inner-r;
        assert.ok(distance>-.0001,'the wetting front pierced the glass');
        if(mesh===sheet && uv.getY(i)>.1 && uv.getY(i)<.56)upper.push(distance);
      }
    }
    upper.sort((a,b)=>a-b);
    gaps.push([upper[0],upper[Math.floor(upper.length/2)],upper.at(-1)]);
    for(const [u,h] of [[.18,.74],[.537,.81],[.998,.68]]){
      gear.paperWallPoint(u,h,point);
      ray.ray.origin.set(0,point.y,0);
      ray.ray.direction.copy(point).sub(ray.ray.origin).normalize();
      assert.ok(ray.intersectObject(sheet,false).some(row=>row.point.distanceTo(point)<1e-6),
        'the water target must lie on a rendered paper triangle');
    }
  }
  const dry=gaps[0],wet=gaps.at(-1);
  assert.ok(wet[0]<.0008 && wet[1]<dry[1]-.002,'the softened paper reaches the rib crests');
  assert.ok(wet[2]>.002,'the paper bridges the deeper grooves');
});

function verifyWallClearance({glass,scene,gear,sample,papers}) {
  const crossSection = glassCrossSection(glass.geometry);
  const relative=new T.Matrix4(), point=new T.Vector3(), section={closest:Infinity};
  const duration=lessonDuration('paper');
  let worst=0, worstTime=0, worstMesh='';
  const origin = new T.Vector3();
  const lastFrame=48*PAPER_TAKE_SECONDS;
  for (let frame=0; frame<=lastFrame; frame++) {
    const time=paperPlayTime(frame/48);
    sample('paper',time/duration);
    scene.updateMatrixWorld(true);
    glass.worldToLocal(gear.paper.getWorldPosition(origin));
    const centered = Math.hypot(origin.x,origin.z)<.015;
    for (const mesh of papers) {
      relative.copy(glass.matrixWorld).invert().multiply(mesh.matrixWorld);
      for (let i=0; i<mesh.geometry.attributes.position.count; i++) {
        mesh.getVertexPosition(i,point).applyMatrix4(relative);
        const radius=Math.hypot(point.x,point.z);
        if (!crossSection(point,radius,section,frame===lastFrame)) continue;
        // Once the paper is seated, a sheet protruding beyond even the outer
        // wall must fail too. Earlier the folded sheet approaches from outside.
        const depth = centered ? radius-section.inner :
          Math.min(radius-section.inner,section.outer-radius);
        if (depth>worst) { worst=depth; worstTime=time; worstMesh=mesh.name; }
      }
    }
  }
  assert.ok(worst<.0001,`${worstMesh} overshot the glass by ${(worst*1000).toFixed(2)} mm at ${worstTime.toFixed(2)} s`);
  assert.ok(section.closest<.001**2,`gap between paper and glass at rest: ${(Math.sqrt(section.closest)*1000).toFixed(2)} mm`);
}

function verifyContinuity({scene,sample,papers}) {
  function capture(step,progress,context) {
    sample(step,progress,context);
    scene.updateMatrixWorld(true);
    const state=[];
    for (const mesh of papers) {
      state.push(...mesh.matrixWorld.elements);
      for (let i=0; i<mesh.geometry.attributes.position.count; i+=19) {
        state.push(...mesh.getVertexPosition(i,new T.Vector3()).toArray());
      }
    }
    return state;
  }
  const times=[0,.31,.47,.54,.61,.68,.75,.84,.92,1];
  const forward=times.map(t => capture('paper',t));
  assert.deepEqual(capture('paper',.68,{instruction:{kind:'answer',time:3.1,mix:1}}),forward[5]);
  assert.deepEqual(capture('rinse',0),forward.at(-1),'paper jumps when rinsing starts');
  for (let i=times.length-1; i>=0; i--) assert.deepEqual(capture('paper',times[i]),forward[i]);
  assert.deepEqual(capture('dripper',1),forward[0],'folded paper jumps on the rack between steps');
}
for (const [mode,stage] of [['explicit cloth',cloth],['default rigid',rigid]]) {
  test(mode+' paper and both crimp strips clear the glass wall during insertion and seating', () => verifyWallClearance(stage));
  test(mode+' paper holds its shape during questions, reverse seeks and the handoff to rinsing', () => verifyContinuity(stage));
  test(mode+' paper leaves separate without turning through one another', () => verifyOpening(stage));
}

function verifyOpening({sample,papers}) {
  sample('paper',0);
  const sheet=papers.find(mesh => /folded.cone/i.test(mesh.name));
  const uv=sheet.geometry.attributes.uv;
  const key=(u,v) => u.toFixed(5)+','+v.toFixed(5);
  const vertices=new Map(), pairs=[];
  for (let i=0; i<uv.count; i++) vertices.set(key(uv.getX(i),uv.getY(i)),i);
  for (let i=0; i<uv.count; i++) {
    const u=uv.getX(i), v=uv.getY(i);
    if (u<=0 || u>=.5 || v>=1) continue;
    const opposite=vertices.get(key(1-u,v));
    if (opposite!==undefined) pairs.push([i,opposite]);
  }
  assert.ok(pairs.length>uv.count*.4);
  // In the dry Folded/HalfOpen/Open shapes, corresponding material points
  // lie on opposite sides of the local XY crease plane.
  const front=new T.Vector3(), back=new T.Vector3();
  for (let frame=4*48; frame<=7*48; frame++) {
    const time=frame/48;
    sample('paper',paperPlayTime(time)/lessonDuration('paper'));
    for (const [i,j] of pairs) {
      const gap=sheet.getVertexPosition(i,front).z-sheet.getVertexPosition(j,back).z;
      assert.ok(gap>=-1e-6,`paper leaves crossed by ${(-1000*gap).toFixed(2)} mm at ${time.toFixed(2)} s`);
    }
  }
}

test('explicit cloth applies the baked flex to the visible sheet and both crimp strips', () => {
  const {sample,papers}=cloth;
  sample('paper',0);
  const originals=papers.map(mesh => mesh.geometry);
  sample('paper',paperPlayTime(7.75)/lessonDuration('paper'));
  for (const [i,mesh] of papers.entries()) {
    const source=originals[i], base=new T.Vector3(), delta=new T.Vector3(), posed=new T.Vector3();
    let flexed=0, count=0;
    for (let v=0; v<source.attributes.position.count; v+=9) {
      base.fromBufferAttribute(source.attributes.position,v);
      source.morphAttributes.position.forEach((target,key) => {
        base.addScaledVector(delta.fromBufferAttribute(target,v),mesh.morphTargetInfluences[key]);
      });
      if (mesh.getVertexPosition(v,posed).distanceTo(base)>.00025) flexed++;
      count++;
    }
    assert.ok(flexed>count*.2,mesh.name+' is missing the baked paper flex');
  }
});

test('by default the opened cone, rim and seam keep one rigid shape while they drop and settle', () => {
  const {gear,papers,sample,scene}=rigid;
  const duration=lessonDuration('paper');
  assert.ok(gear.paperRigid,'the default stage did not load the rigid-body take');
  const lock=paperPlayTime(gear.paperRigid.start), release=paperPlayTime(gear.paperRigid.release);
  function seek(t) {
    sample('paper',t/duration);
    scene.updateMatrixWorld(true);
  }
  seek(0);
  assert.ok(papers.every(mesh=>mesh.morphTargetInfluences.every(n=>n===0)), 'rack must hold the folded sheet');
  seek(lock);
  for (const mesh of papers) {
    const keys=mesh.morphTargetDictionary, weights=mesh.morphTargetInfluences;
    assert.equal(weights[keys.DryOpen],1,'the fully opened sheet must use the dry cone');
    assert.equal(weights[keys.Seated],0,'the wet fit appeared while the paper was in the air');
  }
  const sheet=papers.find(mesh => /folded.cone/i.test(mesh.name));
  const rim=[], tip=new T.Vector3(), uv=sheet.geometry.attributes.uv;
  for (let i=0; i<uv.count; i++) {
    if (uv.getY(i)<1e-6) rim.push(sheet.getVertexPosition(i,new T.Vector3()));
    if (uv.getY(i)>1-1e-6) sheet.getVertexPosition(i,tip);
  }
  assert.ok(rim.length>=24);
  const center=new T.Box3().setFromPoints(rim).getCenter(new T.Vector3());
  const radii=rim.map(p => Math.hypot(p.x-center.x,p.z-center.z));
  assert.ok(Math.max(...radii)/Math.min(...radii)<1.15,'opened rim is still flattened');
  assert.ok(center.y-tip.y>Math.max(...radii),'tip has not opened into a cone');
  function localVertices(mesh) {
    const relative=gear.paper.matrixWorld.clone().invert().multiply(mesh.matrixWorld);
    const points=[];
    for (let i=0; i<mesh.geometry.attributes.position.count; i+=23) {
      points.push(mesh.getVertexPosition(i,new T.Vector3()).applyMatrix4(relative));
    }
    return points;
  }
  const reference=papers.map(localVertices), scale=gear.paper.getWorldScale(new T.Vector3());
  for (let frame=Math.ceil(lock*48); frame<=duration*48; frame++) {
    seek(frame/48);
    assert.ok(gear.paper.getWorldScale(new T.Vector3()).distanceTo(scale)<1e-8);
    for (const [i,mesh] of papers.entries()) {
      const points=localVertices(mesh);
      assert.ok(points.every((p,j) => p.distanceToSquared(reference[i][j])<1e-12),
        mesh.name+' deformed after the cone opened at '+frame/48+' s');
    }
  }
  const tipAt=t => {
    seek(t);
    return sheet.localToWorld(tip.clone());
  };
  const released=tipAt(release), landed=tipAt(duration);
  const unit=scale.y;
  assert.ok((released.y-landed.y)/unit>.001,'releasing the cone did not let it drop at least 1 mm');
  assert.ok(tipAt(duration-.25).distanceTo(landed)/unit<.0002,'paper is still drifting at the handoff');
});

test('the default lesson carries the settled Bullet pose through inspection, rinsing and serving', async () => {
  const {sample,gear,scene}=rigid;
  const cache=JSON.parse(await readFile(new URL('../src/stage-webgpu/assets/paper-rigid.json',import.meta.url),'utf8'));
  const landed=cache.frames.at(-1);
  const rest=new T.Matrix4().compose(new T.Vector3().fromArray(landed),
    new T.Quaternion().fromArray(landed,3).normalize(),new T.Vector3(1,1,1));
  const steps=[
    ['paper',1], ['rinse',0], ['rinse',.45], ['rinse',.6,{inspect:'paper'}],
    ['discard',.45], ['discard',.85,{action:'return_dripper'}], ['grounds',.70],
    ['first_pour',.65], ['bloom',.5,{bloomSeconds:30}],
    ['next_pour',.5,{round:2,waiting:true}], ['drawdown',.5,{phase:'drawdown'}],
    ['drawdown',.11,{phase:'done'}], ['drawdown',1,{phase:'done'}],
  ];
  for (const [step,progress,context] of steps) {
    sample(step,progress,context);
    scene.updateMatrixWorld(true);
    const mounted=gear.dripper.matrixWorld.clone().invert().multiply(gear.paper.matrixWorld);
    assert.ok(mounted.elements.every((n,i)=>Math.abs(n-rest.elements[i])<1e-6),
      `${step} at ${progress} lost the paper's offset or tilt relative to the dripper`);
  }
});

test('the mounted sheet retains its shape and moisture across chapters and backward seeks', () => {
  const {papers,sample} = rigid;
  const vertex = new T.Vector3();
  function surface(step, progress, context) {
    sample(step, progress, context);
    const samples = [];
    for (const mesh of papers) {
      const moisture = mesh.geometry.getAttribute('paperMoisture');
      for (let i = 0; i < mesh.geometry.attributes.position.count; i += 17) {
        mesh.getVertexPosition(i, vertex);
        samples.push([vertex.x, vertex.y, vertex.z, moisture?.getX(i) ?? 0]);
      }
    }
    return samples;
  }
  const landed = surface('paper', 1);
  const dry = surface('rinse', 0);
  assert.ok(dry.every((p,i) => p[3] === 0 && p.slice(0,3).every((n,k) => Math.abs(n-landed[i][k]) < 1e-7)));
  const halfway = surface('rinse', .41);
  const wet = surface('rinse', 1);
  assert.ok(halfway.some(p => p[3] > .2) && halfway.some(p => p[3] < .02));
  assert.ok(wet.some((p,i) => p[3] > .8 && Math.hypot(p[0]-dry[i][0], p[2]-dry[i][2]) > .0008));
  for (const [step, progress, context] of [
    ['rinse', .2, {inspect:'paper'}], ['discard', .5], ['grounds', .65],
    ['first_pour', .4], ['bloom', .5], ['next_pour', .65, {round:3}],
    ['drawdown', .72, {phase:'done'}],
  ]) {
    assert.deepEqual(surface(step, progress, context), wet, step + ' lost the final rinse surface');
  }
  surface('dripper', 0);
  assert.deepEqual(surface('rinse', .41), halfway);
  assert.deepEqual(surface('rinse', 0), dry);
});
