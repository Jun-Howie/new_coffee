import { doseCupProfile, DOSE_SECONDS, sampleDoseVessels } from './dose-motion.js';
import { MAT_TOP_Y, TABLE_Y } from './brew-layout.js';
import { foldedPaperPose, samplePaperMotion } from './paper-motion.js';
import { PAPER_PLAY_SECONDS, PAPER_TAKE_SECONDS, paperTakeTime } from '../../../../src/coffee_helper/static/paper-timing.js';
import { DRIPPER_SOURCE_SECONDS, DRIPPER_TAKE_SECONDS, dripperTakeProgress } from './dripper-timing.js';
import { graspDripper } from './dripper-take.js';

import { DOCK_DRIPPER_Y, FORMATIONS } from './stage-formations.js';

const durations = { dripper: 11.5, paper: PAPER_PLAY_SECONDS, grounds: DOSE_SECONDS };
export const GROUNDS_INSPECTION_OFFSET = [-.58, 2.09, 1.94];
// The wide assembly shot also stages the pitcher on the right. Park the
// cone a little closer than L2 so the bear can reach both at the same time.
export const ASSEMBLY_DRIPPER_START = {x:-2.56, y:DOCK_DRIPPER_Y, z:.09};
export function preparationDuration(step, ctx = {}) {
  if (step === 'dripper' && ctx.carafeOnMat) return ctx.dripperSourceTime ? DRIPPER_SOURCE_SECONDS : DRIPPER_TAKE_SECONDS;
  return durations[step];
}

function ease(a, b, p) {
  const u = Math.max(0, Math.min(1, (p - a) / (b - a)));
  return u * u * (3 - 2 * u);
}
function held(p, a, b, c, d) { return ease(a, b, p) * (1 - ease(c, d, p)); }
const mix = (a, b, u) => a + (b - a) * u;

// Pin the same paper fibres throughout the unfolding, carrying and release.
function rimVertex(T, mesh, shape, x, z) {
  const geom = mesh.geometry, base = geom.attributes.position;
  const morph = geom.morphAttributes.position[mesh.morphTargetDictionary[shape]];
  const v = new T.Vector3(), delta = new T.Vector3(), goal = new T.Vector3(x, .094, z);
  let best = Infinity, index = 0;
  for (let i = 0; i < base.count; i++) {
    v.fromBufferAttribute(morph, i);
    if (geom.morphTargetsRelative) v.add(delta.fromBufferAttribute(base, i));
    const distance = v.distanceToSquared(goal);
    if (distance < best) { best = distance; index = i; }
  }
  return index;
}

export function makeDoseCup(T) {
  const cup = new T.Group();
  cup.name = 'Pre-weighed coffee dosing cup';
  // Revolve the return inside the cup as well, so its empty interior is visible after tipping.
  const stoneware = new T.MeshStandardMaterial({ color: 0xe6d7ba, roughness: .42, metalness: .015 });
  const clay = new T.Mesh(new T.LatheGeometry(doseCupProfile.map(([x,y]) => new T.Vector2(x,y)), 72), stoneware);
  clay.castShadow = clay.receiveShadow = true; cup.add(clay);
  const foot = new T.Mesh(new T.TorusGeometry(.163,.008,8,64), new T.MeshStandardMaterial({color:0xa97d55,roughness:.73}));
  foot.rotation.x = Math.PI/2; foot.position.y = .012; cup.add(foot);
  return cup;
}

export function createPreparation(T, kit) {
  const {gear, extras, bed, dose, cup} = kit;
  const {carafe, dripper, paper} = gear;
  const rack=gear.filterStand;
  extras.add(rack);
  const homeCarafe=carafe.position.clone(), homeDripper=dripper.position.clone(), homePaper=paper.position.clone();
  const paperYaw=paper.rotation.y, homeBed=bed.position.clone();
  const sheetMeshes=[];
  paper.traverse(o=>{if(o.morphTargetDictionary?.Seated!==undefined)sheetMeshes.push(o);});
  const sheet=sheetMeshes.find(o=>/folded.cone/i.test(o.name)) ?? sheetMeshes.at(-1);
  const rigid=gear.paperRigid;
  const cone=rigid ? 'DryOpen' : 'Seated';
  const leftPin=rimVertex(T,sheet,cone,.007,.052), rightPin=rimVertex(T,sheet,cone,-.038,-.034);
  const rigidPins=rigid && [leftPin,rightPin].map(index=>{
    const target=sheet.geometry.morphAttributes.position[sheet.morphTargetDictionary.DryOpen];
    const point=new T.Vector3().fromBufferAttribute(target,index);
    if (sheet.geometry.morphTargetsRelative) point.add(new T.Vector3().fromBufferAttribute(sheet.geometry.attributes.position,index));
    return paper.worldToLocal(sheet.localToWorld(point));
  });
  // Track neighboring material points instead of cutting a straight chord through the cone.
  const pressRim = Array.from({length: 9}, (_, i) => {
    if (!i) return rightPin;
    const angle = mix(Math.atan2(-.034,-.038), -Math.PI / 2 + .019, i / 8);
    return rimVertex(T, sheet, cone, .052 * Math.cos(angle), .052 * Math.sin(angle));
  });
  const V=(x,y,z)=>new T.Vector3(x,y,z);
  const backLeft=V(.64,.25,-.72).normalize(), backRight=V(-.65,.31,-.69).normalize();
  const down=V(-.28,.75,-.56).normalize();
  const claw=(point,weight,mode,approach)=>({point,weight,mode,approach});
  const world=(node,x,y,z)=>node.localToWorld(V(x,y,z));
  const atRim=index=>sheet.localToWorld(sheet.getVertexPosition(index,new T.Vector3()));
  const seatPose=rigid?.guideSeat ?? {...homePaper,yaw:paperYaw};
  function positionRack(pose) {
    rack.position.set(pose.x,pose.y,pose.z);
    rack.rotation.set(pose.pitch ?? 0,pose.yaw,pose.roll ?? 0,'YXZ');
  }
  positionRack(FORMATIONS.A.rack);
  const foldedMount=()=>foldedPaperPose({...rack.position,pitch:rack.rotation.x,yaw:rack.rotation.y,roll:rack.rotation.z});
  function foldedOnRack() {
    const place=foldedMount();
    paper.position.set(place.x,place.y,place.z);
    paper.rotation.set(place.pitch,place.yaw,place.roll,'YXZ');
  }
  function shape(half,open,seated,dry=0) {
    for(const mesh of sheetMeshes){
      const keys=mesh.morphTargetDictionary, weights=mesh.morphTargetInfluences;
      weights[keys.HalfOpen]=half; weights[keys.Open]=open; weights[keys.Seated]=seated;
      weights[keys.DryOpen]=dry;
    }
  }

  const yAxis = V(0, 1, 0), carryTurnQ = new T.Quaternion(), idQ = new T.Quaternion();
  const dripperElbowPole = V(-.95, .14, -.28).normalize();
  const dripperClearance = V(-.24, .26, -.14);

  function placeBrewer(p) {
    foldedOnRack(); shape(0,0,0);
    const t = p * durations.dripper;
    // These overlaps have zero velocity and acceleration at their endpoints.
    // The horizontal carry starts as the vessel clears the obstacle below it.
    const travel = (from,to) => {
      const u = Math.max(0,Math.min(1,(t-from)/(to-from)));
      return u*u*u*(10+u*(6*u-15));
    };
    const liftJug = travel(1.48,2.69), carryJug = travel(1.99,3.71);
    const setJug = travel(3.14,4.26);
    const jugArc = 4*carryJug*(1-carryJug);
    const jugBank = liftJug*(1-setJug)*jugArc;
    // Start the whole glass heel on the wood, outside the ceramic edge.
    carafe.position.set(mix(1.18,homeCarafe.x,carryJug),
      mix(TABLE_Y+homeCarafe.y-MAT_TOP_Y,homeCarafe.y+.23,liftJug)-.23*setJug,
      mix(.45,homeCarafe.z,carryJug)+.075*jugArc);
    carafe.rotation.set(.030*jugBank,mix(-1.77,-Math.PI,travel(1.85,3.82)),.025*jugBank,'YXZ');

    // Pick up outside the kettle handle. The wooden foot rises above the
    // parked kettle before the arm carries it across to the carafe.
    const liftCone = travel(5.50,6.44), carryCone = travel(6.14,8.56);
    const towardRim = travel(6.42,8.60), seatCone = travel(8.60,9.39);
    const coneArc = 4*carryCone*(1-carryCone);
    const coneBank = liftCone*(1-seatCone)*coneArc;
    dripper.position.set(mix(ASSEMBLY_DRIPPER_START.x,homeDripper.x,carryCone),
      mix(ASSEMBLY_DRIPPER_START.y,ASSEMBLY_DRIPPER_START.y+.25,liftCone)
        -(ASSEMBLY_DRIPPER_START.y+.25-homeDripper.y)*seatCone,
      mix(ASSEMBLY_DRIPPER_START.z,homeDripper.z,towardRim)+.27*coneArc);
    dripper.rotation.set(-.052*coneBank,-.72*(1-carryCone)-.046*coneBank,-.039*coneBank,'YXZ');

    // Hold the jug by its actual glass loop. The grip axis rotates with the
    // loop, with a lighter hand after landing and a firmer brace at seating.
    const jugHandle = world(carafe,-.076,.076,.001);
    const left = claw(jugHandle,travel(.18,1.31)*(1-travel(10.16,11.20)),'carry',
      V(-.86,.32,.44).applyQuaternion(carafe.quaternion).normalize());
    left.close = travel(1.01,1.40)*(1-.17*travel(4.19,4.65)+.13*travel(7.69,8.53))
      *(1-travel(9.98,10.34));
    left.thumbFlex = 1.12;
    left.clearance = V(.13,.045,-.035);
    left.withdrawing = t>=9.98;

    const coneGrip = world(dripper,-.049,.012,-.027);
    const right = graspDripper(dripper,travel(3.82,5.33)*(1-travel(9.63,10.66)));
    right.close = travel(4.94,5.43)*(1-travel(9.49,9.83));
    right.clearance = V(-.15,.07,-.045);
    right.withdrawing = t>=9.49;

    const look = jugHandle.clone().lerp(V(homeCarafe.x,homeCarafe.y+.16,homeCarafe.z),travel(1.08,2.20));
    look.lerp(coneGrip,travel(3.44,4.26))
      .lerp(V(homeDripper.x,homeDripper.y+.035,homeDripper.z),travel(6.29,7.42))
      .lerp(world(dripper,0,.084,0),travel(9.41,10.65));
    const beat = t<4.26 ? 0 : t<9.39 ? 1 : 2;
    const overhead = t>=10.73;
    const upright = .57*travel(5.52,7.12)*(1-travel(9.88,11.05));
    return {left,right,look,upright,shot:overhead?'layout':'work',focus:overhead?V(0,homeDripper.y+.23,0):V(-.31,1.28,-.15),
      cameraOffset:overhead?undefined:V(1.82,1.54,7.48),
      beat,label:['将分享壶放在陶瓷垫中央','从桌边架提起滤杯，将木托对准壶口','木托落稳，松爪撤回'][beat]};
  }

  // Lift from the side tripod and seat the wooden collar on the carafe lip.
  function placeDripperOnly(p, ctx = {}) {
    foldedOnRack(); shape(0, 0, 0);
    const t = (ctx.dripperSourceTime ? p : dripperTakeProgress(p * DRIPPER_TAKE_SECONDS)) * DRIPPER_SOURCE_SECONDS;
    const travel = (from, to) => {
      const u = Math.max(0, Math.min(1, (t - from) / (to - from)));
      return u * u * u * (10 + u * (6 * u - 15));
    };
    const startDock = ctx.dripperStart ?? FORMATIONS.A.dock;
    const startX = startDock.x, startY = DOCK_DRIPPER_Y, startZ = startDock.z;

    const liftCone = travel(1.15, 2.18), carryCone = travel(1.68, 4.10);
    const towardRim = travel(1.95, 4.30), seatCone = travel(4.30, 5.10);
    const coneArc = 4 * carryCone * (1 - carryCone);
    const coneBank = liftCone * (1 - seatCone) * coneArc;

    // Carafe remains completely stationary at homeCarafe (0, CARAFE_Y0, 0).
    dripper.position.set(
      mix(startX, homeDripper.x, carryCone),
      mix(startY, startY + .25, liftCone) - (startY + .25 - homeDripper.y) * seatCone,
      mix(startZ, homeDripper.z, towardRim) + .08 * coneArc,
    );
    dripper.rotation.set(-.048 * coneBank, -.45 * (1 - carryCone) - .04 * coneBank, -.035 * coneBank, 'YXZ');

    // Left paw lightly steadies the seated carafe handle while the dripper lands.
    const jugHandle = world(carafe, -.076, .076, .001);
    const left = claw(jugHandle, travel(2.20, 3.30) * (1 - travel(5.30, 6.20)), 'carry',
      V(-.86, .32, .44).applyQuaternion(carafe.quaternion).normalize());
    left.close = travel(2.90, 3.40) * (1 - travel(5.15, 5.55));
    left.thumbFlex = 1.05;
    left.clearance = V(.13, .045, -.035);
    left.withdrawing = t >= 5.15;

    const coneGrip = world(dripper, -.049, .012, -.027);
    const right = graspDripper(dripper,travel(.20, 1.15) * (1 - travel(5.25, 6.25)));
    right.close = travel(.85, 1.25) * (1 - travel(5.10, 5.45));
    right.clearance = V(-.15, .07, -.045);
    right.withdrawing = t >= 5.10;

    const look = coneGrip.clone()
      .lerp(V(homeDripper.x, homeDripper.y + .06, homeDripper.z), travel(1.85, 3.60))
      .lerp(world(dripper, 0, .084, 0), travel(4.90, 6.00));
    const beat = t < 1.85 ? 0 : t < 5.10 ? 1 : 2;
    const upright = .48 * travel(1.20, 2.50) * (1 - travel(5.35, 6.35));
    const frame = {
      left, right, look, upright,
      shot: 'wide',
      beat,
      label: ['握住木托，从桌边托环提起滤杯', '将木托对准分享壶口，缓缓放下', '滤杯落稳，松爪撤回'][beat],
    };
    const sampleTake = ctx.dripperSourceTime ? ctx.sampleDripperTake : kit.dripperTake;
    if (sampleTake) {
      sampleTake(t, dripper, frame);
      // Turn the axisymmetric 16-rib dripper by 2 rib periods (+45°) during the carry
      // so the right hand approaches cleanly between the apron and the parked kettle.
      const carryU = ease(2.05, 4.25, t);
      if (carryU > 0) {
        dripper.quaternion.premultiply(carryTurnQ.setFromAxisAngle(yAxis, (Math.PI / 4) * carryU));
        dripper.updateMatrixWorld(true);
      }
      Object.assign(frame.right, graspDripper(dripper, right.weight));
      // Keep the elbow outboard and use procedural reach/withdrawal so the arm stays clear of the apron.
      frame.right.useProceduralTransit = true;
      frame.right.elbowPole = dripperElbowPole;
      frame.right.clearance = dripperClearance;
      // Ease the baked mid-carry forward hunch so the right elbow never folds near 180°.
      const relax = .35 * ease(2.05, 3.20, t) * (1 - ease(3.95, 4.85, t));
      if (frame.bodyRotations && relax > 0) {
        for (const [name, q] of frame.bodyRotations) {
          q.slerp(idQ, name === 'head' || name === 'neck' ? .5 * relax : relax);
        }
      }
    }
    return frame;
  }

  function placePaper(p) {
    const rest=foldedMount();
    const t=paperTakeTime(p*PAPER_PLAY_SECONDS), motion=samplePaperMotion(t,rest,seatPose);
    // Both takes share the rack, pickup and opening grip. For the rigid take,
    // finish rounding the dry sheet above the cup before the body takes over.
    const roundFrom=6+11/24;
    if (rigid && t>=roundFrom) {
      const round=ease(roundFrom,rigid.start,t);
      const opening=motion.open+motion.seated;
      shape(motion.half*(1-round),opening*(1-round),0,round);
      rigid.apply(t);
    } else {
      shape(motion.half,motion.open,motion.seated);
      paper.position.set(motion.x,motion.y,motion.z);
      paper.rotation.set(motion.pitch,motion.yaw,motion.roll,'YXZ');
      gear.samplePaperCloth(t);
    }
    // As each pinch opens, keep its target at its own last contact. Chasing
    // the falling rim with the fingertips would keep the loose cone attached.
    const rightRelease=rigid?.release ?? Infinity, leftRelease=rightRelease-.10;
    const leftPoint=t>leftRelease ? rigid.materialPointAt(rigidPins[0],leftRelease) : atRim(leftPin);
    const stroke=rigid ? 0 : (pressRim.length-1)*motion.stroke;
    const segment=Math.floor(stroke);
    const rightPoint=t>rightRelease ? rigid.materialPointAt(rigidPins[1],rightRelease) :
      atRim(pressRim[segment]).lerp(atRim(pressRim[segment+1]),stroke-segment);
    if (rigid) {
      motion.leftWeight*=1-ease(leftRelease,leftRelease+1.04,t);
      motion.rightWeight*=1-ease(rightRelease,rightRelease+1.22,t);
      motion.leftClose*=1-ease(leftRelease-.07,leftRelease+.19,t);
      motion.rightClose*=1-ease(rightRelease-.12,rightRelease+.12,t);
    }
    // Grip.L is inside the thick mitt. Put its lower pads on the exposed
    // rim of the loose sheet, above the shorter stack, during the draw.
    const onRack=1-ease(2.68,4.68,t);
    const leftMarker=leftPoint.clone().addScaledVector(V(0,.276,-.044).applyAxisAngle(V(0,1,0),rest.yaw),onRack);
    const left=claw(leftMarker,motion.leftWeight,'pinch',backLeft);
    left.close=motion.leftClose; left.curl=.39; left.thumbFlex=1.45;
    left.clearance=V(.13,.045+.18*onRack,0);
    const pressing=rigid ? 0 : motion.press;
    const right=claw(rightPoint,motion.rightWeight,pressing<.5?'pinch':'press',
      backRight.clone().lerp(down,pressing).normalize());
    right.close=motion.rightClose;
    right.curl=mix(.39,.10,pressing); right.thumbFlex=mix(1.45,.42,pressing);
    right.clearance=V(-.26,.06,.14);
    const beat=t<4.98?0:t<(rigid?rightRelease:8.05)?1:2;
    const watchRim=rigid ? atRim(leftPin).lerp(atRim(rightPin),.5) : rightPoint;
    const look=leftPoint.clone().lerp(rightPoint,ease(3.39,4.95,t))
      .lerp(world(dripper,0,.084,0),ease(5.94,6.93,t))
      .lerp(watchRim,ease(8.20,8.94,t));
    // Reach sideways to the rack, keeping the chin behind the glass rim.
    const upright=(.76*ease(.08,.75,t)+.24*ease(2.00,3.60,t))*(1-ease(10.32,11.76,t));
    const leanBack=rigid ? .10*ease(5.80,6.94,t)*(1-ease(7.66,8.54,t)) : 0;
    const wide=t<.20*PAPER_TAKE_SECONDS;
    return {motionTake:'place_paper',motionSeconds:t,left,right,look,shot:wide?'work':'hands',focus:wide?undefined:V(mix(.74,0,motion.align),homeDripper.y+.687,.09),
      cameraOffset:wide?undefined:V(-.42,2.81+1.13*motion.seated,3.38),upright,leanBack,beat,
      label:['夹住纸边，提起滤纸','两爪分开纸边，对准滤杯放入',rigid?'松开纸边，让滤纸落稳':'沿杯边轻按贴合'][beat]};
  }

  bed.geometry.computeBoundingBox();
  const bedY=bed.geometry.boundingBox.min.y*bed.scale.y+homeBed.y;
  function addGrounds(p,ctx) {
    const shake=sampleDoseVessels(p,cup);
    dripper.position.x=homeDripper.x+shake;
    paper.position.x=homePaper.x+shake;
    dose.mesh.visible=true;
    dose.sample(p*DOSE_SECONDS);
    const lift=held(p,.145,.25,.76,.867);
    const tip=ease(0,1.65,cup.rotation.z);
    const grasp=world(cup,mix(.153,-.04,tip),mix(mix(.347,.18,lift),.05,tip),mix(-.134,-.15,tip));
    const cupOutside=V(.62,.30,-.73).applyQuaternion(cup.quaternion).normalize()
      .lerp(V(.88,.05,-.47).normalize(),tip).normalize();
    const left=claw(grasp,held(p,.015,.113,.887,.975),'hold',cupOutside);
    left.close=held(p,.072,.113,.872,.910); left.thumbFlex=1.02;
    left.elbowPole=V(.92,-.32,-.22).normalize();
    const right=graspDripper(dripper,held(p,.267,.38,.855,.948),45*Math.PI/180);
    right.close=held(p,.32,.38,.853,.89); right.withdrawing=p>=.853;
    right.elbowPole=dripperElbowPole;
    right.clearance=V(-.26,.22,-.02);
    const grams=Number(ctx?.grams)>0?Number(ctx.grams):20;
    const beat=p<.36?0:p<.701?1:2;
    const surface=V(homeBed.x,bedY,homeBed.z);
    const look=left.point.clone().lerp(surface,ease(.28,.42,p));
    const levelView=ease(.65,.73,p);
    return {motionTake:'add_grounds',motionSeconds:p*DOSE_SECONDS,left,right,look,shot:beat===0?'work':'hands',
      focus:beat===0?undefined:surface.clone().addScaledVector(V(.13,.19,.06),1-levelView),
      cameraOffset:beat===0?undefined:V(-1.88,2.10,2.58).lerp(V(...GROUNDS_INSPECTION_OFFSET),levelView),
      upright:held(p,.19,.32,.86,.95),beat,
      label:p>=.865?'检查粉面是否铺平，准备注水':p>=.74?'轻抖滤杯，让高处的粉滑开':
        p>=.65?'回正粉杯，让余粉落稳':p>=.46?`倒入预先称好的 ${grams} 克咖啡粉`:
        p>=.36?'缓缓倾斜粉杯':'粉杯对准滤纸'};
  }

  function presentUtensil(p, ctx = {}) {
    foldedOnRack(); shape(0, 0, 0);
    const startDock = ctx.dripperStart ?? FORMATIONS.A.dock;
    const bell = ease(0.06, 0.34, p) * (1 - ease(0.68, 0.96, p));
    const reach = ease(0.02, 0.24, p) * (1 - ease(0.74, 0.98, p));
    dripper.position.set(startDock.x, DOCK_DRIPPER_Y, startDock.z);
    dripper.rotation.set(0, -0.45, 0, 'YXZ');
    carafe.position.copy(homeCarafe);
    carafe.rotation.set(0, Math.PI, 0, 'YXZ');

    if (ctx.utensil === 'carafe') {
      carafe.position.set(homeCarafe.x - 0.14 * bell, homeCarafe.y + 0.34 * bell, homeCarafe.z + 0.18 * bell);
      carafe.rotation.set(0.06 * bell, Math.PI - 0.22 * bell, 0.04 * bell, 'YXZ');
      const jugHandle = world(carafe, -.076, .076, .001);
      const left = claw(jugHandle, reach, 'carry', V(-.86, .32, .44).applyQuaternion(carafe.quaternion).normalize());
      left.close = ease(0.14, 0.28, p) * (1 - ease(0.70, 0.82, p));
      left.thumbFlex = 1.08;
      left.clearance = V(.13, .05, -.035);
      left.withdrawing = p >= 0.72;
      const look = jugHandle.clone().lerp(V(carafe.position.x, carafe.position.y + .14, carafe.position.z + .25), bell * .55);
      return { left, look, upright: 0.26 * reach, shot: 'wide', beat: 0, label: '展示分享壶' };
    }
    if (ctx.utensil === 'dripper') {
      dripper.position.set(
        mix(startDock.x, startDock.x + 0.62, bell),
        DOCK_DRIPPER_Y + 0.38 * bell,
        mix(startDock.z, startDock.z + 0.26, bell),
      );
      dripper.rotation.set(0.14 * bell, -0.45 + 0.32 * bell, -0.06 * bell, 'YXZ');
      const right = graspDripper(dripper, reach);
      right.close = ease(0.14, 0.28, p) * (1 - ease(0.70, 0.82, p));
      right.withdrawing = p >= 0.72;
      right.useProceduralTransit = true;
      right.elbowPole = dripperElbowPole;
      right.clearance = dripperClearance;
      const look = world(dripper, 0, .08, .10);
      return { right, look, upright: 0.32 * reach, shot: 'wide', beat: 0, label: '展示滤杯' };
    }
    if (ctx.utensil === 'paper') {
      const rest = foldedMount();
      const t = 4.35 * (ease(0.04, 0.44, p) * (1 - ease(0.56, 0.96, p)));
      const motion = samplePaperMotion(t, rest, seatPose);
      shape(motion.half * 0.5, 0, 0, 0);
      paper.position.set(motion.x, motion.y, motion.z);
      paper.rotation.set(motion.pitch, motion.yaw, motion.roll, 'YXZ');
      gear.samplePaperCloth(t);
      const onRack = 1 - ease(2.68, 4.35, t);
      const leftPoint = atRim(leftPin);
      const leftMarker = leftPoint.clone().addScaledVector(V(0, .276, -.044).applyAxisAngle(V(0, 1, 0), rest.yaw), onRack);
      const left = claw(leftMarker, motion.leftWeight, 'pinch', backLeft);
      left.close = motion.leftClose; left.curl = .39; left.thumbFlex = 1.45;
      left.clearance = V(.13, .045 + .18 * onRack, 0);
      return {
        motionTake: 'place_paper', motionSeconds: t, left, look: leftPoint,
        upright: 0.35 * ease(0.05, 0.35, p) * (1 - ease(0.65, 0.95, p)),
        shot: 'wide', beat: 0, label: '展示滤纸',
      };
    }
    return { look: V(0, homeCarafe.y + .2, 0), upright: 0, shot: 'wide', beat: 0, label: '准备开始' };
  }

  const sample = (step, p, ctx = {}) => {
    const grounds = step === 'grounds';
    positionRack(ctx.worldPoses?.rack ?? FORMATIONS.A.rack);
    rack.visible = !grounds;
    bed.visible = false; paper.visible = true; dripper.visible = true; carafe.visible = true;
    if (step === 'present_utensil') return presentUtensil(p, ctx);
    if (step === 'dripper') return ctx.carafeOnMat ? placeDripperOnly(p, ctx) : placeBrewer(p);
    if (step === 'paper') return placePaper(p);
    return addGrounds(p, ctx);
  };
  sample.props = { rack, shape, foldedOnRack, sheetMeshes };
  return sample;
}
