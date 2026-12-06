import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { register } from 'node:module';
import { test } from 'node:test';
import * as T from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { embeddedImages } from '../src/stage-webgpu/bear/embedded-images.js';
import { createLessonPose } from '../src/stage-webgpu/bear/lesson-pose.js';
import { placeBearista } from '../src/stage-webgpu/bear/first-pour-pose.js';
import { createPropClearance, createSpoutClearance } from './helpers/spout-face.mjs';
import { createCarafeLiquid, uprightCarafeLevel } from '../src/stage-webgpu/scene/lesson-liquid.js';
import { carafeFootprint, carafeHeight, volumePerMl } from '../src/stage-webgpu/scene/carafe-profile.js';
import { DOSE_SECONDS, sampleDoseVessels } from '../src/stage-webgpu/scene/dose-motion.js';

register('data:text/javascript,' + encodeURIComponent(`
  export async function load(url, context, next) {
    if (!url.endsWith('?url')) return next(url, context);
    return {format:'module', source:'export default '+JSON.stringify(url.slice(0,-4)), shortCircuit:true};
  }`));
globalThis.createImageBitmap = async () => ({close() {}});
globalThis.fetch = async url => new Response(await readFile(new URL(url)));
const { loadGeometry } = await import('../src/stage-webgpu/scene/geometry.js');
const { installBrewGear } = await import('../src/stage-webgpu/scene/gear.js');
const { setupMotion } = await import('../src/stage-webgpu/scene/motion.js');
const { setupBrewer } = await import('../src/stage-webgpu/scene/brewer.js');
const { createLesson, lessonDuration } = await import('../src/stage-webgpu/scene/lesson.js');
const roots = await loadGeometry(T);
const gear = await installBrewGear(T, roots, {materialLibrary:{fromMaterial:mat => mat.clone()}});
const scene = new T.Scene();
scene.add(...Object.values(roots));
const sample = createLesson(T, {scene, roots, gear, updateMotion:setupMotion(T,roots, gear.dripperPool), updateBrewer:setupBrewer(T,roots.brewer, gear.dripperPool)});
const stream = scene.getObjectByName('Stream from the carafe lip');
const waste = scene.getObjectByName('Collected rinse water');
const pail = scene.getObjectByName('Rinse waste pail');
const trayImpact = scene.getObjectByName('Rinse water impact on tray');
const cup = scene.getObjectByName('Coffee in the tasting cup');
const dripperHome = gear.dripper.position.clone();
const serving = {phase:'done', rounds:3};
const v = () => new T.Vector3();
const inspect = (step, t, ctx = {}) => sample(step, t / lessonDuration(step,ctx), ctx);
const close = (a,b,eps=1e-6) => assert.ok(a.distanceTo(b)<eps,`gap ${a.distanceTo(b)}`);
const glass=gear.carafe.children.find(part=>/wave.lip/i.test(part.name));
const glassPoints=glass.geometry.attributes.position;
const bead=v();
for(let i=0;i<glassPoints.count;i++) {
  const p=v().fromBufferAttribute(glassPoints,i);
  if(p.y>.118 && Math.abs(p.z)<1e-6 && p.x>bead.x)bead.copy(p);
}
const glassTip=()=>glass.localToWorld(bead.clone());

function ringCenter(start) {
  const positions = stream.geometry.attributes.position;
  const point = v();
  for (let i=0; i<8; i++) point.add(v().fromBufferAttribute(positions, start+i));
  return stream.localToWorld(point.divideScalar(8));
}

test('placing the brewer seats the actual glass foot, dry grounds end with an inspection of the bed', async () => {
  const {MAT_TOP_Y, TABLE_Y} = await import('../src/stage-webgpu/scene/brew-layout.js');
  for (const [progress,supportY] of [[0,TABLE_Y],[1,MAT_TOP_Y]]) {
    sample('dripper',progress);
    const foot = new T.Box3().setFromObject(gear.carafe,true).min.y;
    assert.ok(Math.abs(foot-supportY)<1e-6,`glass foot at ${foot}, support at ${supportY}`);
  }
  const bed=roots.brewer.getObjectByName('Blooming wet coffee bed');
  const target = v();
  bed.geometry.computeBoundingBox();
  target.y=bed.geometry.boundingBox.min.y;
  const full=sample('grounds',.55,{grams:18});
  assert.match(full.label,/18 克/);
  for (let i=0;i<=48;i++) {
    const p=i/48, f=sample('grounds',p,{grams:18});
    assert.notEqual(f.right.mode,'press');
    assert.doesNotMatch(f.label,/秤|去皮|归零/);
    if (p>=.95) {
      assert.equal(f.right.weight,0);
      assert.match(f.label,/粉面/);
      close(f.look,bed.localToWorld(target.clone()));
      close(f.focus,f.look);
    }
  }
  const frozen=sample('grounds',1,{instruction:{kind:'answer',time:3,mix:1}});
  close(frozen.guidanceTarget,bed.localToWorld(target.clone()));
  const outlet=roots.outlet.children.find(node=>node.userData.role==='outletThread');
  for (const part of ['Amber coffee column','Coffee surface and meniscus']) {
    const liquid=roots.brewer.getObjectByName(part);
    assert.ok(Math.abs(liquid.getWorldPosition(v()).y-gear.carafe.position.y)<1e-7);
  }
  assert.ok(Math.abs(outlet.getWorldPosition(v()).y - gear.dripper.position.y
    - (.0110-.0066)*gear.dripper.scale.y)<1e-6);
});

test('the dosing cup clears the filter on entry, through the pour and on withdrawal', () => {
  sample('grounds',0);
  const dosingCup=scene.getObjectByName('Pre-weighed coffee dosing cup');
  const clearance=createPropClearance(gear.dripper,dosingCup);
  const steps=DOSE_SECONDS*120;
  for(let i=0;i<=steps;i++){
    gear.dripper.position.x=sampleDoseVessels(i/steps,dosingCup);
    assert.ok(clearance(.12)>.055,`dosing cup too close to the filter at ${i/120}s`);
  }
});

test('baked dosing keeps its settled grains across shaking, seeking and the first pour', () => {
  const grains=scene.getObjectByName('Blender baked ground coffee');
  const cup=scene.getObjectByName('Pre-weighed coffee dosing cup');
  const bed=roots.brewer.getObjectByName('Blooming wet coffee bed');
  function snapshot(t) {
    sample('grounds',t/13);
    assert.ok(grains.visible && !bed.visible);
    return grains.instanceMatrix.array.slice();
  }
  const atRest=snapshot(0);
  cup.updateWorldMatrix(true,false);
  for(let i=0;i<grains.count;i++){
    const local=cup.worldToLocal(v().fromArray(atRest,16*i+12));
    assert.ok(local.y>.04 && local.y<.407 && Math.hypot(local.x,local.z)<.213,'grains start inside the dosing cup');
  }
  const pouring=snapshot(6.7);
  const before=snapshot(9.55), after=snapshot(11.45);
  let displaced=0;
  for(let i=0;i<grains.count;i++){
    const start=v().fromArray(before,16*i+12), end=v().fromArray(after,16*i+12);
    assert.ok(Math.hypot(end.x,end.z)<.42 && end.y>.64 && end.y<1.28,'grains settle inside the filter');
    if(start.distanceTo(end)>.003)displaced++;
  }
  assert.ok(displaced>grains.count*.1,'the taps must redistribute the settled grains');
  const last=snapshot(13);
  sample('first_pour',0);
  assert.ok(grains.visible && !bed.visible);
  assert.deepEqual(grains.instanceMatrix.array,last);
  sample('first_pour',1);
  assert.ok(!grains.visible && bed.visible);
  assert.deepEqual(snapshot(6.7),pouring);
});

test('first water reaches the settled bed locally under a fixed wide shot and a timed insert', () => {
  const grains=scene.getObjectByName('Blender baked ground coffee');
  const dosingCup=scene.getObjectByName('Pre-weighed coffee dosing cup');
  const bed=roots.brewer.getObjectByName('Blooming wet coffee bed');
  sample('grounds',1);
  const cupEnd=dosingCup.position.clone(), bedEnd=bed.position.clone();
  for (const [seconds, visible] of [[0,0],[4.25,1],[9.32,1],[10.4,0],[2.55,.5],[9.7,.5]]) {
    const frame=sample('first_pour',seconds/12.5);
    assert.equal(frame.shot,'wide');
    assert.equal(frame.cameraOffset,undefined);
    if (visible===.5) assert.ok(frame.powderCloseup>0 && frame.powderCloseup<1);
    else assert.equal(frame.powderCloseup,visible);
  }
  const arrival=grains.geometry.getAttribute('settledGrain');
  let first=Infinity, last=0;
  for(let i=0;i<arrival.count;i++){
    first=Math.min(first,arrival.getW(i));
    last=Math.max(last,arrival.getW(i));
  }
  const contact=inspect('first_pour',first).pourState;
  assert.ok(first>=2.75+contact.flight-.005 && first<2.95);
  assert.ok(last-first>1,'the first jet must leave dry grains around the damp spot');
  for(const t of [4.4,2.6,3.9,4.4]){
    inspect('first_pour',t);
    assert.ok(dosingCup.visible && grains.visible);
    close(dosingCup.position,cupEnd);
    close(bed.position,bedEnd);
    assert.equal(grains.position.y,0);
    assert.equal(bed.visible,t>first);
  }
});

test('the first jet and its last drops meet the raised local coffee bed', async () => {
  const {firstBloomLift}=await import('../src/stage-webgpu/scene/bloom-profile.js');
  const {getPourTiming,samplePour}=await import('../src/stage-webgpu/scene/first-pour.js');
  const {bedCenter,bedRadius}=roots.kettle.userData.firstPourGeometry;
  const pivot=gear.kettle.parent;
  function landing(s) {
    return v().fromArray(bedCenter).add(new T.Vector3(
      s.bedX*bedRadius,firstBloomLift(s.bedX,s.bedZ,s.t,s.bloom)-.010*s.flow,s.bedZ*bedRadius
    ));
  }
  for(const t of [3.1,4.3,6.0,8.88,5.1]){
    const s=inspect('first_pour',t).pourState;
    const lip=pivot.localToWorld(gear.spoutMouth.clone());
    assert.ok(Math.abs(lip.y-s.spoutHeight-landing(s).y)<1e-6,`floating jet at ${t}s`);
    if (t===8.88) assert.ok(lip.y-s.spoutHeight>bedCenter[1]+.025,'the trailing jet still targets the dry bed');
  }
  const {drops}=getPourTiming(1);
  const beads=[];
  roots.kettle.traverse(part=>{
    const role=part.userData.role;
    if (role?.startsWith('pourDrop:')) beads[Number(role.split(':')[1])]=part;
  });
  drops.forEach((release,i)=>{
    const s=samplePour(release,1);
    inspect('first_pour',release+s.flight-.00001);
    assert.ok(beads[i].visible);
    close(beads[i].position,landing(s),.001);
  });
});

test('first-pour draw calls exclude submerged grains and restore them on rewind', () => {
  const grains=scene.getObjectByName('Blender baked ground coffee');
  const endTimes=grains.geometry.getAttribute('settledCoverTime').array;
  const anchors=grains.geometry.getAttribute('settledGrain').array;
  const total=endTimes.length;
  sample('grounds',1);
  assert.equal(grains.count,total);
  const settled=grains.instanceMatrix.array;
  for(let i=0;i<total;i++){
    assert.ok(!i || endTimes[i]<=endTimes[i-1]);
    for(let axis=0;axis<3;axis++) assert.equal(settled[16*i+12+axis],anchors[4*i+axis]);
  }
  for(const time of [0,endTimes[total>>>1]+.00001,endTimes[0]+.01,endTimes[total>>>2]+.00001,0]){
    inspect('first_pour',time);
    assert.equal(grains.count,endTimes.filter(t=>t>time).length);
    assert.equal(grains.visible,grains.count>0);
  }
  inspect('first_pour',endTimes[0]+.01);
  sample('grounds',.5);
  assert.equal(grains.count,total);
  assert.ok(grains.visible);
});

test('the ceramic mat leaves room for the moving carafe and the side stand', async () => {
  const {installBrewMat} = await import('../src/stage-webgpu/scene/scale.js');
  const mat = await installBrewMat(T,roots,{carafeContact:{ceramicIrradiance:()=>1}});
  const ceramic = mat.model.children.find(object => object.isMesh).material;
  assert.equal(ceramic.isMeshPhysicalNodeMaterial, true);
  assert.ok(Math.abs(ceramic.roughness-.40)<1e-6 && Math.abs(ceramic.clearcoat-.22)<1e-6
    && Math.abs(ceramic.clearcoatRoughness-.28)<1e-6);
  try {
    // Include the rounded corners in the forbidden volume for a conservative test.
    // The upper face may support the glass once it has been set down.
    const solid = new T.Box3().setFromObject(mat.model,true);
    solid.max.y -= 1e-5;
    const rack = scene.getObjectByName('Maple filter-paper stand');
    const clearRack = createPropClearance(gear.carafe,rack);
    const triangle = new T.Triangle(), bounds = new T.Box3();
    const glassParts = [];
    gear.carafe.traverse(mesh => {
      if (!mesh.isMesh) return;
      mesh.geometry.computeBoundingBox();
      glassParts.push(mesh);
    });
    assert.ok(glassParts.length);
    for (let i=0; i<=Math.ceil(4.3*60); i++) {
      inspect('dripper',i/60);
      assert.ok(clearRack(.025)>.012,`glass too close to the filter-paper rack at ${i}/60 s`);
      gear.carafe.updateWorldMatrix(true,true);
      for (const {geometry,matrixWorld,name} of glassParts) {
        if (!bounds.copy(geometry.boundingBox).applyMatrix4(matrixWorld).intersectsBox(solid)) continue;
        const vertices = Array.from({length:geometry.attributes.position.count},(_,j) =>
          v().fromBufferAttribute(geometry.attributes.position,j).applyMatrix4(matrixWorld));
        const indices = geometry.index.array;
        for (let j=0; j<indices.length; j+=3) {
          triangle.set(vertices[indices[j]],vertices[indices[j+1]],vertices[indices[j+2]]);
          assert.ok(!solid.intersectsTriangle(triangle),`${name} crosses the ceramic edge at ${i}/60 s`);
        }
      }
    }

    inspect('drawdown',0,serving);
    const dock = gear.dripperStand;
    const foot = new T.Box3().setFromObject(dock,true);
    const support=dock.getObjectByName('Dripper_support_ring');
    const lipBounds=new T.Box3().setFromObject(support,true);
    assert.ok(Math.abs(foot.min.y-mat.tableY)<1e-6,'the foot of the stand must touch the desktop');
    assert.ok(createPropClearance(dock,mat.model)(.05)>.015,'the side stand must clear the mat');
    const clearKettle = createPropClearance(gear.dripper,gear.kettle);
    for (let i=0; i<=3.6*60; i++) {
      inspect('drawdown',i/60,serving);
      assert.ok(clearKettle(.05)>.02,`filter too close to the parked kettle at ${i}/60 s`);
    }
    gear.dripper.updateWorldMatrix(true,true);
    const ring = gear.dripper.getObjectByName('Wooden_foot_ring');
    const size=lipBounds.getSize(v());
    const rimRadius=(size.x-size.y)/2;
    const up = new T.Raycaster(v(),v().set(0,1,0),0,.002);
    const down = new T.Raycaster(v(),v().set(0,-1,0),0,.002);
    for (const [dx,dz] of [[1,0],[-1,0],[0,1],[0,-1]]) {
      up.ray.origin.set(dock.position.x+dx*rimRadius,lipBounds.max.y-.001,dock.position.z+dz*rimRadius);
      down.ray.origin.copy(up.ray.origin).y += .002;
      const wood=up.intersectObject(ring,false)[0], steel=down.intersectObject(support,false)[0];
      assert.ok(wood && steel && Math.abs(wood.point.y-steel.point.y)<1e-5,
        'the side stand ring must support each quadrant of the removed filter’s wooden foot');
    }
  } finally {
    mat.model.removeFromParent();
    mat.dispose();
  }
});

test('the wooden saucer returns to the carafe lip after the rinse water is discarded', () => {
  sample('discard',1);
  const saucer=gear.dripper.getObjectByName('Turned_wooden_saucer');
  const base=new T.Box3().setFromObject(saucer,true).min.y;
  const centre=gear.carafe.getWorldPosition(v());
  const up=new T.Raycaster(v(),v().set(0,1,0),0,.15), down=new T.Raycaster(v(),v().set(0,-1,0),0,.15);
  for(const [dx,dz] of [[1,0],[-1,0],[0,1],[0,-1]]) {
    let touches=false;
    for(let j=0;j<=55 && !touches;j++) {
      const r=.27+.16*j/55;
      up.ray.origin.set(centre.x+dx*r,base-.025,centre.z+dz*r);
      down.ray.origin.copy(up.ray.origin).y=base+.10;
      const wood=up.intersectObject(saucer,false)[0], rim=down.intersectObject(glass,false)[0];
      touches=wood && rim && Math.abs(wood.point.y-rim.point.y)<.002;
    }
    assert.ok(touches,'a quadrant of the wooden saucer is not supported by the actual glass rim');
  }
});

test('the filter drains into the glass mouth on rinse and drawdown', () => {
  const outlet=roots.outlet.children.find(part=>part.userData.role==='outletThread');
  const drops=scene.getObjectByName('Drops from filter outlet');
  const down=new T.Vector3(0,-1,0);
  for(const [step,ctx] of [['rinse',{}],['drawdown',{phase:'drawdown'}]]) {
    inspect(step,0,ctx);
    const origin=outlet.getWorldPosition(v());
    const glassBounds=new T.Box3().setFromObject(glass,true);
    assert.ok(origin.y>glassBounds.max.y);
    const ray=new T.Raycaster(origin,down);
    const floor=ray.intersectObject(glass,false)[0];
    assert.ok(floor && floor.point.y<glassBounds.min.y+.07,'the drop axis must enter the open glass mouth');
    const passed={above:false,inside:false};
    for(let i=0;i<=Math.floor(lessonDuration(step,ctx)*60);i++) {
      inspect(step,i/60,ctx);
      for(const droplet of drops.children.filter(o=>o.visible)) {
        const p=droplet.getWorldPosition(v());
        assert.ok(Math.hypot(p.x-origin.x,p.z-origin.z)<.005);
        if(p.y>glassBounds.max.y) passed.above=true;
        if(p.y<glassBounds.max.y-.03) passed.inside=true;
      }
    }
    assert.deepEqual(passed,{above:true,inside:true},step);
  }
});

test('carafe pours join the moving glass lip to the tray or the rising coffee in the cup', () => {
  for (const [step, ctx, start, end, receiver] of [
    ['discard',{},4.68,6.23,trayImpact], ['drawdown',serving,7.08,8.77,cup],
  ]) {
    let beforeHeight = -Infinity;
    for (let i=2; i<=15; i++) {
      const frame = inspect(step, start+(end-start)*i/16, ctx);
      assert.ok(stream.visible);
      const rim = glassTip();
      close(ringCenter(0),rim);
      const surface = receiver.getWorldPosition(v());
      close(ringCenter(stream.geometry.attributes.position.count-8),surface);
      const level = (step==='discard'?waste:cup).getWorldPosition(v()).y;
      if (step==='drawdown') assert.ok(level>beforeHeight);
      else assert.ok(level>=beforeHeight && level<surface.y);
      beforeHeight = level;
      assert.equal(frame.left.weight, 1);
      assert.equal(frame.left.close, 1);
      close(frame.left.point, gear.carafe.localToWorld(v().set(-.083,.078,0)));
    }
    inspect(step,end+.22,ctx);
    assert.equal(stream.visible,false);
  }
});

test('the stream grows from the lip, lands in the cup, then drains after the wrist rolls back', () => {
  const start=7.08, stop=8.77;
  const bottom=stream.geometry.attributes.position.count-8;
  const paperCup=gear.tastingCup;
  const ray=new T.Raycaster();
  const size=paperCup.getWorldScale(v()).x;
  // Integrate the real GLB cavity in metres, independently of the liquid solver.
  function cupVolume() {
    if(!cup.visible) return 0;
    scene.updateMatrixWorld(true);
    const surface=paperCup.worldToLocal(cup.getWorldPosition(v())).y;
    ray.ray.set(paperCup.localToWorld(v().set(0,.10,0)),v().set(0,-1,0));
    const floor=paperCup.worldToLocal(ray.intersectObject(paperCup,true)[0].point).y;
    const dz=(surface-floor)/32;
    let volume=0;
    for(let i=0;i<32;i++){
      ray.ray.set(paperCup.localToWorld(v().set(0,floor+(i+.5)*dz,0)),v().set(1,0,0));
      const radius=ray.intersectObject(paperCup,true)[0].distance/size;
      volume+=Math.PI*radius*radius*dz*1e6;
    }
    return volume;
  }
  inspect('drawdown',start+.035,serving);
  assert.ok(stream.visible);
  close(ringCenter(0),glassTip());
  assert.ok(ringCenter(bottom).y>cup.getWorldPosition(v()).y+.05);
  assert.ok(Math.abs(cupVolume())<1e-7);

  const first=ringCenter(bottom);
  inspect('drawdown',start+.060,serving);
  assert.ok(ringCenter(bottom).y<first.y);
  inspect('drawdown',start+.30,serving);
  close(ringCenter(bottom),cup.getWorldPosition(v()));
  assert.ok(cupVolume()>0);

  inspect('drawdown',stop,serving);
  const lastLip=ringCenter(0), atCutoff=cupVolume();
  inspect('drawdown',stop+.045,serving);
  const tail=ringCenter(0), afterCutoff=cupVolume();
  assert.ok(stream.visible && tail.y<lastLip.y-.05);
  close(ringCenter(bottom),cup.getWorldPosition(v()));
  assert.ok(afterCutoff>atCutoff && afterCutoff<58);
  inspect('drawdown',stop+.16,serving);
  assert.equal(stream.visible,false);
  assert.ok(Math.abs(cupVolume()-58)<.15,'the paper cup must hold the full 58 ml serving');

  inspect('drawdown',stop+.045+5,{preview:true,rounds:3});
  close(ringCenter(0),tail);
  assert.ok(Math.abs(cupVolume()-afterCutoff)<1e-7);
  inspect('drawdown',lessonDuration('drawdown',serving),serving);
  assert.ok(Math.abs(cupVolume()-58)<.15,'the cup must keep the full serving after the glass is seated');
});

test('the glass clears the paper cup and its stream crosses inside the rolled rim', context => {
  inspect('drawdown',0,serving);
  const paperCup=gear.tastingCup;
  const clearance=createPropClearance(paperCup,gear.carafe);
  const water=stream.geometry.attributes.position;
  let minGap=Infinity, at=0, crossings=0;
  for(let i=0;i<=11.15*60;i++) {
    const t=i/60;
    inspect('drawdown',t,serving);
    const gap=clearance(.25);
    if(gap<minGap) {minGap=gap;at=t;}
    if(!stream.visible || !stream.parent.visible) continue;
    // Check every generator of the jet against the inside edge of the GLB
    // roll. Its wall turns into the lip at 81.5 mm, with a 39.27 mm radius.
    for(let k=8;k<water.count;k++) {
      const a=paperCup.worldToLocal(stream.localToWorld(v().fromBufferAttribute(water,k-8)));
      const b=paperCup.worldToLocal(stream.localToWorld(v().fromBufferAttribute(water,k)));
      if(a.y>=.0815 && b.y<.0815) {
        const p=a.lerp(b,(a.y-.0815)/(a.y-b.y));
        assert.ok(Math.hypot(p.x,p.z)<.03927,`jet touches the roll at ${t}s`);
        crossings++;
      }
    }
  }
  context.diagnostic(`glass / paper cup at least ${(minGap/.0074).toFixed(1)} mm at ${at.toFixed(2)}s`);
  assert.ok(crossings>400,'the stream must traverse the mouth throughout the pour');
  assert.ok(minGap>.02,'glass should remain clear even as it swings back after pouring');
});

test('rinse water hits the physical tray before running through its single open drain', async () => {
  const { pailDrainDistance, PAIL_RIM_Y } = await import('../src/stage-webgpu/scene/rinse-pail.js');
  const tray=pail.getObjectByName('Sloped drain tray');
  const runoff=pail.getObjectByName('Rinse runoff into drain');
  const ray=new T.Raycaster(v(),v().set(0,-1,0));
  function hitTray(x,z) {
    ray.ray.origin.copy(pail.localToWorld(v().set(x,PAIL_RIM_Y+.1,z)));
    return ray.intersectObject(tray,false)[0];
  }
  inspect('discard',5.5);
  scene.updateMatrixWorld(true);
  // Near all four corners of the oblong tray there must be enamel under
  // the lip. A circular pan would leave these corners open above the tank.
  for (const x of [-.372,.372]) for(const z of [-.203,.203]) {
    assert.ok(hitTray(x,z), 'the sloping tray must extend into each corner');
  }
  assert.ok(!hitTray(0,.30), 'the front face is shallower than the old circular pail');
  const {x,z}=trayImpact.position;
  assert.ok(pailDrainDistance(x,z)>.05,'the jet needs a run of enamel before it reaches the slot');
  assert.ok(!hitTray(0,0),'the centre slot must be an opening in the tray');
  const contact=hitTray(x,z).point;
  close(ringCenter(stream.geometry.attributes.position.count-8),contact,.002);
  assert.ok(waste.getWorldPosition(v()).y<contact.y-.10);
  assert.ok(runoff.visible);
  const points=runoff.geometry.attributes.position;
  let reachesSlot=false;
  let closest=Infinity;
  for(let i=0;i<points.count;i++){
    const p=pail.worldToLocal(runoff.localToWorld(v().fromBufferAttribute(points,i)));
    closest=Math.min(closest,p.distanceTo(trayImpact.position));
    if(pailDrainDistance(p.x,p.z)<0 && p.y<trayImpact.position.y-.01) reachesSlot=true;
  }
  assert.ok(closest<.03 && reachesSlot,'the film must connect the impact to the lower drain opening');
  const wet=points.array.slice();
  inspect('discard',4.681); // Still airborne, including after a reverse seek.
  assert.ok(stream.visible && !runoff.visible);
  inspect('discard',6.32);
  assert.ok(runoff.visible,'the last water on the slope must finish draining');
  inspect('discard',7.1);
  assert.ok(!stream.visible && !runoff.visible);
  inspect('discard',5.5);
  assert.deepEqual(points.array,wet);
  inspect('rinse',2);
  assert.ok(!runoff.visible,'restarting the rinse must restore a dry tray');
});

test('the shoulder connects along the glass channel to the falling stream for rinse water and coffee', () => {
  const film=scene.getObjectByName('Carafe inner spillway flow');
  const pool=scene.getObjectByName('Carafe liquid during handling');
  const source=glass.geometry.attributes.position;
  const glassMeridian=[];
  for(let i=0;i<source.count;i++) {
    const p=v().fromBufferAttribute(source,i);
    if(Math.abs(p.z)<1e-6 && p.x>0 && p.y>.06) glassMeridian.push(p);
  }
  assert.ok(glassMeridian.length>10);
  const down=new T.Raycaster(v(),v().set(0,-1,0));
  const positions=film.geometry.attributes.position,columns=9,rows=positions.count/columns;
  const mid=row=>film.localToWorld(v().fromBufferAttribute(positions,row*columns+4));
  const checkJoin=()=>{
    const lip=ringCenter(0);
    close(mid(rows-1),lip,.001);
    const channel=mid(rows-1).sub(mid(rows-2)).normalize();
    const jet=ringCenter(8).sub(lip).normalize();
    assert.ok(channel.dot(jet)>.95,'the sheet and first airborne parcel must leave the glass in the same direction');
  };
  inspect('drawdown',6.90,serving);
  assert.ok(!film.visible && !stream.visible);
  let previousGap=Infinity;
  for(const t of [6.98,7.02,7.06,7.079]) {
    inspect('drawdown',t,serving);
    assert.ok(film.visible && !stream.visible);
    const indices=film.geometry.index, lastIndex=film.geometry.drawRange.count-1;
    const wetRow=Math.floor(indices.getX(lastIndex)/columns);
    const tip=glassTip();
    const gap=mid(wetRow).distanceTo(tip);
    assert.ok(gap>0 && gap<previousGap,'the wet front should advance along the spout before coffee leaves it');
    previousGap=gap;
  }
  for(const rounds of [2,3,4,5]) {
    for(const t of [7.11,7.32,7.86,8.38,8.72]) {
      inspect('drawdown',t,{phase:'done',rounds});
      scene.updateMatrixWorld(true);
      assert.ok(film.visible && stream.visible && pool.visible);

      // Cast onto the actual free surface. The start of the sheet has to
      // overlap the pool even when the recipe changes the amount in the pot.
      const inlet=mid(0);
      down.ray.origin.copy(inlet).y+=1;
      pool.geometry.computeBoundingSphere();
      const top=down.intersectObject(pool,false)[0];
      assert.ok(top && top.point.y>=inlet.y-.003,`dry inlet at ${rounds} pours / ${t}s`);

      // Audit the thin portion over the rolled GLB lip in the source metre scale.
      for(let row=Math.ceil(.7*rows);row<rows;row++) {
        const local=glass.worldToLocal(mid(row));
        const nearest=Math.min(...glassMeridian.map(point=>point.distanceTo(local)));
        assert.ok(nearest<.0035,`floating sheet ${nearest} m from glass`);
      }
      checkJoin();
    }
  }
  inspect('drawdown',9.5,serving);
  assert.ok(!film.visible && !stream.visible);

  let lastTilt;
  for(let frame=-6;frame<=92;frame++) {
    const t=4.68+frame/60;
    inspect('discard',t);
    scene.updateMatrixWorld(true);
    assert.ok(film.visible && pool.visible);
    assert.equal(stream.visible,frame>0);
    if(frame>0)checkJoin();
    down.ray.origin.copy(mid(0)).y+=1;
    pool.geometry.computeBoundingSphere();
    const hit=down.intersectObject(pool,false)[0];
    assert.ok(hit && hit.point.y>=mid(0).y-.003,`dry waste-water inlet at ${t}s`);
    const tilt=gear.carafe.rotation.z;
    if(lastTilt!==undefined)assert.ok(Math.abs(tilt-lastTilt)<.04,`jump in carafe tilt at ${t}s`);
    lastTilt=tilt;
  }
});

test('the first drops and carried coffee retain their volume and a level free surface', () => {
  const liquid=new T.Group(), carafe=new T.Group(), update=createCarafeLiquid(T,liquid);
  const mesh=liquid.getObjectByName('Carafe liquid during handling'), g=mesh.geometry;
  const positions=g.attributes.position, surface=g.attributes.freeSurface, normals=g.attributes.normal;
  const [a,b,c,normal]=Array.from({length:4},v);
  for(const [ml,degrees] of [[.3,0],[3,0],[10,0],[43,0],[82,0],[172,0],[43,25],[172,35],[133,68],[43,86]]) {
    carafe.rotation.z=-T.MathUtils.degToRad(degrees);
    update(carafe,ml,ml<=43);
    let volume=0,min=Infinity,max=-Infinity;
    for(let i=0;i<g.drawRange.count;i+=3) {
      a.fromBufferAttribute(positions,i); b.fromBufferAttribute(positions,i+1); c.fromBufferAttribute(positions,i+2);
      volume+=a.dot(b.cross(c))/6;
      if(surface.getX(i) && normal.fromBufferAttribute(normals,i).applyQuaternion(mesh.quaternion).y>.999999) {
        const y=a.applyQuaternion(mesh.quaternion).y;
        min=Math.min(min,y);max=Math.max(max,y);
      }
    }
    assert.ok(Math.abs(volume/volumePerMl-ml)<.25,`triangulated volume at ${ml} mL, ${degrees}°`);
    assert.ok(Number.isFinite(min) && max-min<1e-6);
    if(degrees===0) {
      const receivingLevel=carafeHeight(ml,carafeFootprint(ml));
      assert.ok(Math.abs(min-receivingLevel)<1e-6);
      assert.equal(uprightCarafeLevel(ml),receivingLevel);
    }
  }
  update(carafe,0,true);
  assert.equal(mesh.visible,false);
});

test('the dripper lifts clear, follows an arc, and seats before the paw lets go', () => {
  inspect('discard',2);
  const lifted = gear.dripper.position.clone();
  inspect('discard',1.3);
  const chord = new T.Line3(dripperHome,lifted);
  const gap = chord.closestPointToPoint(gear.dripper.position,true,v()).distanceTo(gear.dripper.position);
  assert.ok(gap>.1,'the rim must clear the pot before traversing sideways');
  for (const [t, property] of [[.78,'close'],[9.75,'weight']]) {
    const frame = inspect('discard',t);
    assert.equal(frame.right[property],1);
    close(gear.dripper.position,dripperHome);
  }
  assert.ok(inspect('discard',9.99).right.withdrawing);
  assert.ok(gear.dripper.quaternion.angleTo(new T.Quaternion())<1e-6);
  inspect('drawdown',2.31,serving);
  const from = gear.dripper.position.clone();
  inspect('drawdown',2.62,serving);
  const aligned = gear.dripper.position.clone(), dock = gear.dripperStand.position;
  assert.ok(aligned.x<from.x-.03 && Math.abs(aligned.y-from.y)<1e-6);
  assert.ok(Math.hypot(aligned.x-dock.x,aligned.z-dock.z)<1e-6,'align above the side ring before descending');
  inspect('drawdown',3.01,serving);
  assert.ok(gear.dripper.position.y<aligned.y-.10);
  assert.ok(Math.hypot(gear.dripper.position.x-dock.x,gear.dripper.position.z-dock.z)<1e-6);
  const placed = inspect('drawdown',3.19,serving);
  assert.equal(placed.right.close,1);
  const atStand = gear.dripper.position.clone();
  const open = inspect('drawdown',3.52,serving);
  assert.equal(open.right.close,0);
  assert.ok(open.right.withdrawing);
  close(gear.dripper.position,atStand);
});

test('the carafe can leave and return underneath the supported filter', context => {
  inspect('discard',0);
  const distance=createPropClearance(gear.dripper,gear.carafe);
  let min=Infinity,at=0;
  for (let i=0; i<=350; i++) {
    const t=2.40+i/60;
    inspect('discard',t);
    const gap=distance(.5);
    if (gap<min) { min=gap; at=t; }
  }
  context.diagnostic(`moving carafe / filter minimum ${(min/7.4*100).toFixed(2)} cm at ${at.toFixed(2)}s`);
  assert.ok(min>.04,`carafe and raised filter too close at ${at}s`);
});

test('return-only and reverse seeks reproduce the exact filter pose and drained water', () => {
  const returned = {action:'return_dripper'};
  for (const p of [.80,.03,1,.36,0]) {
    inspect('discard',8.50+2.50*p);
    const position = gear.dripper.position.clone(), rotation = gear.dripper.quaternion.clone();
    const level = waste.getWorldPosition(v());
    inspect('drawdown',7.55,serving);
    const frame = sample('discard',p,returned);
    close(gear.dripper.position,position);
    assert.ok(gear.dripper.quaternion.angleTo(rotation)<1e-6);
    close(waste.getWorldPosition(v()),level);
    assert.equal(frame.left.weight,0);
    assert.equal(stream.visible,false);
  }
});

async function loadLessonBear() {
  const url = new URL('../src/stage-webgpu/assets/bearista.vrm',import.meta.url);
  const data = await readFile(url);
  const {scene:model,parser} = await new GLTFLoader().register(embeddedImages([]))
    .parseAsync(data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength),url.href);
  placeBearista(model);
  const joints = parser.json.extensions.VRMC_vrm.humanoid.humanBones;
  const bones = Object.fromEntries(await Promise.all(Object.entries(joints).map(async ([key,{node}]) =>
    [key,await parser.getDependency('node',node)])));
  const marker = name => parser.getDependency('node',parser.json.nodes.findIndex(n => n.name===name));
  const grips = {left:await marker('Grip.L'),right:await marker('Grip.R')};
  const pose = createLessonPose(model,bones,grips);
  model.updateMatrixWorld(true);
  return {pose,model,parser,bones,grips};
}

test('the filter cone and wooden collar clear the skinned face throughout both transfers', async context => {
  const {pose,model,parser,bones} = await loadLessonBear();
  const distance = await createSpoutClearance(parser,bones.head,gear.dripper,/spiral.cone/i);
  for (const [step,ctx,last] of [['discard',{},11],['drawdown',serving,3.8]]) {
    let min = Infinity,at = 0;
    for (let i=0; i<=Math.ceil(last*60); i++) {
      const t=Math.min(i/60,last), frame=inspect(step,t,ctx);
      pose(frame);
      model.updateMatrixWorld(true);
      const gap=Math.min(...distance(.75));
      if (gap<min) { min=gap; at=t; }
    }
    context.diagnostic(`${step} minimum face gap ${(min/7.4*100).toFixed(2)} cm at ${at.toFixed(2)}s`);
    assert.ok(min>.065,`${step} filter/face clearance ${min} at ${at}s`);
  }
});

test('the right paw grips the wood from the open side and clears the tripod while carrying', async context => {
  const {pose,model,parser,bones,grips} = await loadLessonBear();
  const arm = await parser.getDependency('node',parser.json.nodes.findIndex(n=>n.name==='model_part0'));
  let paw;
  arm.traverse(mesh=>{if(mesh.isSkinnedMesh)paw=mesh;});
  const {position,skinIndex,skinWeight}=paw.geometry.attributes;
  const padBones=['rightThumbMetacarpal','rightMiddleProximal'].map(k=>paw.skeleton.bones.indexOf(bones[k]));
  const pads=Array.from({length:position.count},(_,i)=>{
    for(let k=0;k<4;k++) if(skinWeight.getComponent(i,k)>.65) return padBones.indexOf(skinIndex.getComponent(i,k));
    return -1;
  });
  const ring=gear.dripperStand.getObjectByName('Dripper_support_ring');
  const post=gear.dripperStand.getObjectByName('Upright');
  const center=v(), postBox=new T.Box3();
  const wood=gear.dripper.getObjectByName('Turned_wooden_saucer');
  const foot=gear.dripper.getObjectByName('Wooden_foot_ring'), footBounds=new T.Box3();
  const rim=ring.geometry.boundingBox; // dimensions in GLB metres
  const tube=(rim.max.y-rim.min.y)/2, radius=rim.max.x-tube;
  const local=new T.Matrix4(), p=v(), q=v(), scale=wood.getWorldScale(v()).x;
  // The actual lathed wood includes a wide flat top. A nearest-vertex test
  // would report a gap at the middle of that face even if a pad touches it.
  const woodPoints=wood.geometry.attributes.position,indices=wood.geometry.index;
  const meridian=[];
  for(let i=0;i<indices.count;i+=3)for(let k=0;k<3;k++){
    const a=v().fromBufferAttribute(woodPoints,indices.getX(i+k));
    const b=v().fromBufferAttribute(woodPoints,indices.getX(i+(k+1)%3));
    if(a.x>0 && b.x>0 && Math.abs(a.z)<1e-6 && Math.abs(b.z)<1e-6 && !a.equals(b)) {
      meridian.push(new T.Line3(a,b));
    }
  }
  const nearest=v();
  const {targetWorldState}=await import('../src/stage-webgpu/scene/stage-formations.js');
  const fixedParts=['Upright','Arm_ferrule','Round_horizontal_arm'];
  const hardwareGaps=fixedParts.map(name=>createPropClearance(gear.dripper,gear.dripperStand.getObjectByName(name)));
  const glassToRing=createPropClearance(gear.dripper.children.find(m=>/spiral.cone/i.test(m.name)),ring);
  const standToKettle=createPropClearance(gear.dripperStand,gear.kettle);
  for(const [stage,step,until] of [['place_dripper','dripper',3.2],['discard_rinse','discard',11],['serve','drawdown',3.72],['wide','dripper',11.5]]) {
    const world=targetWorldState(stage==='wide'?'idle':stage);
    const ctx=stage==='wide'?{}:{carafeOnMat:true,persistentMode:true,worldPoses:world.poses,worldContents:world.contents,
      dockHome:world.poses.dock,phase:stage==='serve'?'done':undefined};
    let minMetal=Infinity,minFilter=Infinity,worstContact=0;
    for(let i=0;i<=until*24;i++){
      const t=i/24,frame=inspect(step,t,ctx);
      pose(frame);model.updateMatrixWorld(true);wood.updateWorldMatrix(true,false);
      ring.getWorldPosition(center); postBox.setFromObject(post,true);
      if (i===0) assert.ok(standToKettle(.05)>.02,'the tripod feet crowd the parked kettle');
      if (stage==='place_dripper' && t<.75) {
        const underside=footBounds.setFromObject(foot,true).min.y;
        assert.ok(underside>=center.y+tube*scale-1e-5,'the foot tips into steel before lifting clear');
      }
      minFilter=Math.min(minFilter,glassToRing(.10),hardwareGaps[0](.10));
      for(const gap of hardwareGaps.slice(1)) assert.ok(gap(.025)>.003,`the wooden foot grazes the fixed arm at ${t}s during ${stage}`);
      local.copy(wood.matrixWorld).invert();
      const held=frame.right?.weight===1 && frame.right.close>.999;
      if (held) close(grips.right.getWorldPosition(p),frame.right.point,1e-5);
      const gap=[Infinity,Infinity];
      for(let j=0;j<position.count;j++){
        paw.getVertexPosition(j,p).applyMatrix4(paw.matrixWorld);
        const tubeGap=Math.hypot(Math.hypot(p.x-center.x,p.z-center.z)-radius*scale,p.y-center.y)-tube*scale;
        minMetal=Math.min(minMetal,tubeGap,postBox.distanceToPoint(p));
        if(!held || pads[j]<0)continue;
        q.copy(p).applyMatrix4(local);
        q.set(Math.hypot(q.x,q.z),q.y,0);
        for(const edge of meridian)gap[pads[j]]=Math.min(gap[pads[j]],edge.closestPointToPoint(q,true,nearest).distanceTo(q)*scale);
      }
      if(held)worstContact=Math.max(worstContact,...gap);
    }
    context.diagnostic(`${stage}: minimum paw/ring or post gap ${(minMetal/scale*1000).toFixed(1)} mm; farthest loaded pad ${(worstContact/scale*1000).toFixed(1)} mm from wood`);
    assert.ok(minMetal>.055,'the reaching or loaded paw crowds the support');
    assert.ok(minFilter>.018,`the filter crowds the tripod in ${stage} (gap ${(minFilter/scale*1000).toFixed(1)} mm)`);
    assert.ok(worstContact<.018,'both loaded pads should touch the wooden edge');
  }
});

test('both paws and the carafe clear the pail throughout lift, pour and return', async context => {
  const { pailFootprintDistance, PAIL_RIM_Y } = await import('../src/stage-webgpu/scene/rinse-pail.js');
  const {pose,model,parser,grips} = await loadLessonBear();
  const paws=[];
  for(const name of ['model_part0','model_part6']) {
    const node=await parser.getDependency('node',parser.json.nodes.findIndex(n=>n.name===name));
    node.traverse(mesh=>{
      if(mesh.isSkinnedMesh) paws.push({mesh, vertices:Array.from(
        {length:mesh.geometry.attributes.position.count},v)});
    });
  }
  assert.equal(paws.length,2);
  inspect('discard',0);
  const center=pail.getWorldPosition(v()), rimY=center.y+PAIL_RIM_Y;
  const greenLip=createPropClearance(pail.getObjectByName('Forest green rolled rim'),gear.carafe);
  const shell=createPropClearance(pail.getObjectByName('Enamel pail shell'),gear.carafe);
  const min=[Infinity,Infinity,Infinity], at=[0,0,0];
  let gripError=0;
  for(let i=0;i<=11*60;i++) {
    const t=i/60, frame=inspect('discard',t);
    const glass=Math.min(greenLip(.5),shell(.5));
    if(glass<min[2]) {min[2]=glass; at[2]=t;}
    if(i%2) continue;
    pose(frame);
    model.updateMatrixWorld(true);
    if(frame.left.weight===1) gripError=Math.max(gripError,grips.left.getWorldPosition(v()).distanceTo(frame.left.point));
    for(const [side,{mesh,vertices}] of paws.entries()) {
      for(let j=0;j<vertices.length;j++) mesh.getVertexPosition(j,vertices[j]).applyMatrix4(mesh.matrixWorld);
      const ix=mesh.geometry.index.array;
      // Bound each deformed triangle against the rounded box enclosing the whole
      // pail. A vertex-only test could miss a palm grazing the green roll.
      for(let j=0;j<ix.length;j+=3) {
        const a=vertices[ix[j]], b=vertices[ix[j+1]], c=vertices[ix[j+2]];
        const dy=Math.max(0,Math.min(a.y,b.y,c.y)-rimY);
        if(dy>=min[side]) continue;
        const dx=Math.max(0,Math.min(a.x,b.x,c.x)-center.x,center.x-Math.max(a.x,b.x,c.x));
        const dz=Math.max(0,Math.min(a.z,b.z,c.z)-center.z,center.z-Math.max(a.z,b.z,c.z));
        const horizontal=Math.max(0,pailFootprintDistance(dx,dz));
        const gap=Math.hypot(horizontal,dy);
        if(gap<min[side]) {min[side]=gap; at[side]=t;}
      }
    }
  }
  for(const [i,part] of ['right paw','left paw','glass'].entries()) {
    context.diagnostic(`${part} / pail clearance at least ${(min[i]/7.4*100).toFixed(2)} cm at ${at[i].toFixed(2)}s`);
  }
  context.diagnostic(`maximum loaded grip error ${(gripError/7.4*100).toFixed(3)} cm`);
  assert.ok(min.every(gap=>gap>.035),'pail clearance fell below the contact margin');
  assert.ok(gripError<1e-5,'left paw must stay on the glass handle');
});

test('the shoulder and elbow recover the carafe together, leaving the full cup on the worktop', async context => {
  const {model,pose,grips,bones}=await loadLessonBear();
  const {MAT_TOP_Y,TABLE_Y}=await import('../src/stage-webgpu/scene/brew-layout.js');
  const paperCup=gear.tastingCup, cupPose=new T.Matrix4();
  const upper=bones.leftUpperArm, forearm=bones.leftLowerArm, wrist=bones.leftHand;
  const position=node=>node.getWorldPosition(v());
  const rotation=node=>node.getWorldQuaternion(new T.Quaternion());
  for(const ctx of [serving, {preview:true,rounds:3}]) {
    const wait=ctx.preview?5:0, end=lessonDuration('drawdown',ctx);
    assert.equal(end,11.14+wait);
    inspect('drawdown',wait,ctx);
    paperCup.updateWorldMatrix(true,false);
    cupPose.copy(paperCup.matrixWorld);
    assert.ok(Math.abs(new T.Box3().setFromObject(paperCup,true).min.y-TABLE_Y)<1e-5);
    let maxGripError=0, peakFlex=0, shoulderAtCutoff, elbowAtCutoff, wristAt925;
    let previousWrist, largestWristStep=0;
    for(let i=0;i<=Math.ceil(11.14*60);i++){
      const t=Math.min(i/60,11.14);
      const frame=inspect('drawdown',t+wait,ctx);
      pose(frame);model.updateMatrixWorld(true);paperCup.updateWorldMatrix(true,false);
      assert.ok(paperCup.matrixWorld.equals(cupPose),'the serving cup moved from its footprint');
      if(frame.left.weight===1){
        maxGripError=Math.max(maxGripError,position(grips.left).distanceTo(frame.left.point));
        if(t>=8.77 && t<=9.51){
          const hand=position(wrist);
          const flex=T.MathUtils.radToDeg(position(bones.leftMiddleProximal).sub(hand).angleTo(hand.sub(position(forearm))));
          peakFlex=Math.max(peakFlex,flex);
          const handRotation=rotation(wrist);
          if(previousWrist) {
            largestWristStep=Math.max(largestWristStep,T.MathUtils.radToDeg(previousWrist.angleTo(handRotation)));
          }
          previousWrist=handRotation;
          if(t===9.25) wristAt925=flex;
          shoulderAtCutoff??=rotation(bones.leftShoulder);
          elbowAtCutoff??=position(forearm).sub(position(upper));
        }
      }
      if(i===Math.floor(9.51*60)) {
        const shoulderSwing=T.MathUtils.radToDeg(shoulderAtCutoff.angleTo(rotation(bones.leftShoulder)));
        const elbowTravel=elbowAtCutoff.distanceTo(position(forearm).sub(position(upper)));
        assert.ok(shoulderSwing>8 && elbowTravel>.18,'the shoulder and elbow must participate in returning the glass');
        context.diagnostic(`${ctx.preview?'preview':'serve'} wrist at 9.25 s ${wristAt925.toFixed(1)}°, peak ${peakFlex.toFixed(1)}°, shoulder sweep ${shoulderSwing.toFixed(1)}°`);
      }
      if(t>=10.65) {
        assert.ok(Math.abs(new T.Box3().setFromObject(gear.carafe,true).min.y-MAT_TOP_Y)<1e-5);
        assert.ok(Math.abs(gear.carafe.rotation.z)<1e-7,'the returned glass must stand upright');
        assert.equal(stream.visible,false);
      }
      if(t===11.14) {
        assert.equal(frame.left.weight,0);
        assert.equal(frame.right.weight,0);
        assert.equal(frame.left.close,0);
        assert.ok(cup.visible,'the serving disappears when the paw lets go of the pitcher');
      }
    }
    assert.ok(peakFlex<82 && wristAt925<52,'the bearing wrist folds back during recovery');
    assert.ok(largestWristStep<8,`the wrist jumps ${largestWristStep.toFixed(1)} degrees between recovery frames`);
    assert.ok(maxGripError<1e-5,'the loaded paw slipped off the glass handle');
  }
});

test('arm IK shares axial twist across shoulder, elbow and wrist without elbow collapse or chest whip', async () => {
  const {model,pose,bones,parser} = await loadLessonBear();
  const {sampleIdleFrame} = await import('../src/stage-webgpu/scene/stage-interactions.js');
  const getMesh = async idx => {
    const node = await parser.getDependency('node', parser.json.nodes.findIndex(n => n.name === `model_part${idx}`));
    let found = null; node.traverse(o => { if (o.isSkinnedMesh) found = o; }); return found;
  };
  const [rPaw, apron, body, lPaw] = await Promise.all([0, 2, 3, 6].map(getMesh));
  const axes = {
    left: { u: bones.leftLowerArm.position.clone().normalize(), l: bones.leftHand.position.clone().normalize() },
    right: { u: bones.rightLowerArm.position.clone().normalize(), l: bones.rightHand.position.clone().normalize() },
  };
  const twistDeg = (q, axis) => {
    let dot = q.x*axis.x + q.y*axis.y + q.z*axis.z, w = q.w;
    if (w < 0) { dot = -dot; w = -w; }
    return Math.abs(2 * Math.atan2(dot, w)) * 180 / Math.PI;
  };
  const a = v(), b = v(), c = v(), d1 = v(), d2 = v();
  for (const [label, step, ctx] of [
    ['dripper', 'dripper', {}],
    ['paper', 'paper', {}],
    ['discard', 'discard', {}],
    ['grounds', 'grounds', {}],
    ['serve', 'drawdown', serving],
  ]) {
    const dur = lessonDuration(step, ctx);
    let maxElbow = 0, maxUpperTw = 0, maxLowerTw = 0, maxHandTw = 0, minServeLeftElbowX = Infinity;
    for (let t = 0; t <= dur + 1e-6; t += 0.05) {
      const frame = inspect(step, Math.min(t, dur), ctx);
      pose(frame);
      model.updateMatrixWorld(true);
      for (const side of ['left', 'right']) {
        const u = bones[side+'UpperArm'], l = bones[side+'LowerArm'], h = bones[side+'Hand'];
        u.getWorldPosition(a); l.getWorldPosition(b); h.getWorldPosition(c);
        d1.subVectors(b, a).normalize(); d2.subVectors(c, b).normalize();
        maxElbow = Math.max(maxElbow, Math.acos(T.MathUtils.clamp(d1.dot(d2), -1, 1)) * 180 / Math.PI);
        maxUpperTw = Math.max(maxUpperTw, twistDeg(u.quaternion, axes[side].u));
        maxLowerTw = Math.max(maxLowerTw, twistDeg(l.quaternion, axes[side].l));
        maxHandTw = Math.max(maxHandTw, twistDeg(h.quaternion, axes[side].l));
        if (label === 'serve' && side === 'left') minServeLeftElbowX = Math.min(minServeLeftElbowX, b.x);
      }
    }
    assert.ok(maxElbow < 172, `${label}: elbow collapsed to ${maxElbow.toFixed(1)}°`);
    assert.ok(maxUpperTw < 105, `${label}: upperArm twist reached ${maxUpperTw.toFixed(1)}°`);
    assert.ok(maxLowerTw < 105, `${label}: lowerArm twist reached ${maxLowerTw.toFixed(1)}°`);
    assert.ok(maxHandTw < 85, `${label}: hand twist reached ${maxHandTw.toFixed(1)}°`);
    if (label === 'serve') {
      assert.ok(minServeLeftElbowX > -0.05, `serve left elbow crossed chest to x=${minServeLeftElbowX.toFixed(2)}`);
    }
  }
  // Idle breathing pose keeps both paws clear of Bearista's apron/body hull.
  for (let t = 0; t <= 8; t += 2) {
    pose(sampleIdleFrame(T, t, { lookAt: 'viewer' }));
    model.updateMatrixWorld(true);
    const hip = bones.hips.getWorldPosition(a);
    const hull = new Map();
    for (const m of [apron, body]) {
      for (let i = 0; i < m.geometry.attributes.position.count; i += 4) {
        m.getVertexPosition(i, b).applyMatrix4(m.matrixWorld);
        const key = `${Math.round(b.y * 20)}:${Math.floor((Math.atan2(b.z - hip.z, b.x - hip.x) + Math.PI) / (2 * Math.PI) * 36)}`;
        const r = Math.hypot(b.x - hip.x, b.z - hip.z);
        if (!hull.has(key) || r > hull.get(key)) hull.set(key, r);
      }
    }
    for (const [side, mesh] of [['right', rPaw], ['left', lPaw]]) {
      for (let i = 0; i < mesh.geometry.attributes.position.count; i += 4) {
        mesh.getVertexPosition(i, b).applyMatrix4(mesh.matrixWorld);
        const key = `${Math.round(b.y * 20)}:${Math.floor((Math.atan2(b.z - hip.z, b.x - hip.x) + Math.PI) / (2 * Math.PI) * 36)}`;
        const hR = hull.get(key);
        if (hR !== undefined) {
          assert.ok(Math.hypot(b.x - hip.x, b.z - hip.z) >= hR, `idle ${side} paw clips apron at t=${t}s`);
        }
      }
    }
  }
});
