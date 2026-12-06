import { samplePour } from './first-pour.js';
import { loopDoseTime, recedeBed, restingBed, sampleLessonPour } from './lesson-pour.js';
import { createCarafeLiquid, pouringAngle, uprightCarafeLevel } from './lesson-liquid.js';
import { carafeFootprint, carafeHeight } from './carafe-profile.js';
import { createCarafeSpillway } from './carafe-spillway.js';
import { BREWER_SCALE, FACE_TO_FACE_VIEW, TABLE_Y } from './brew-layout.js';
import { createJet, carafeDischarge, carafeReleased, carafeJetFlight } from './carafe-jet.js';
import { applyLessonPourMotion } from './loop-pour-motion.js';
import { LOOP_WINDOWS } from './stage-interactions.js';
import { createPailContact, createReservoirWater, createRinsePail, pailTrayHeight, PAIL_RIM_Y } from './rinse-pail.js';
import { createRinseRunoff, runoffTravel } from './rinse-runoff.js';
import { createTastingCoffee, TASTING_RIM_HEIGHT } from './tasting-cup.js';
import { graspDripper } from './dripper-take.js';
import { DOCK_SEAT_OFFSET_Y } from './stage-formations.js';
import { SERVE_SECONDS, PREVIEW_DRAWDOWN_SECONDS } from '../../../../src/coffee_helper/static/teaching-pause.js';

const clamp = x => Math.max(0,Math.min(1,x));
const ease = (a,b,t) => { const u=clamp((t-a)/(b-a)); return u*u*(3-2*u); };
const active = (t,a,b,c,d) => ease(a,b,t)*(1-ease(c,d,t));
const TAU = 2*Math.PI;
const discardOnset = 4.68, discardCutoff = 6.23;
const tastingPortion = ml => Math.min(58,ml*.72);

export function extractionDuration(step,ctx={}) {
  if(step==='rinse') return 12.5;
  if(step==='discard') return !ctx.preview && ctx.action==='return_dripper' ? 2.6 : 11;
  if(step==='bloom') {
    const seconds=Number(ctx.bloomSeconds??30);
    return Number.isFinite(seconds)?Math.max(.001,seconds):30;
  }
  if(step==='drawdown') return ctx.preview ? PREVIEW_DRAWDOWN_SECONDS+SERVE_SECONDS : ctx.phase==='done' ? SERVE_SECONDS : 7;
  return 6;
}

export function createExtraction(T,kit) {
  const {gear,extras,roots,bed}=kit, v=(x=0,y=0,z=0)=>new T.Vector3(x,y,z);
  const clear=new T.MeshPhysicalMaterial({color:0xaccccb,transparent:true,opacity:.63,roughness:.13,side:T.DoubleSide});
  const coffee=new T.MeshPhysicalMaterial({color:0x45210f,roughness:.16,side:T.DoubleSide});
  const waste=createRinsePail(T),dock=gear.dripperStand,cup=new T.Group();
  const cupHome=v(1.36,TABLE_Y,.20), wasteHome=v(1.82,TABLE_Y,.25), dockHome=v(-1.35,TABLE_Y,.80);
  waste.position.copy(wasteHome);dock.position.copy(dockHome);
  const updatePailContact=createPailContact(T,waste,TABLE_Y);
  updatePailContact();
  const trayImpact=new T.Object3D();
  trayImpact.name='Rinse water impact on tray';
  trayImpact.position.set(-.18,pailTrayHeight(-.18,.14),.14);
  waste.add(trayImpact);
  const runoff=createRinseRunoff(T,waste,trayImpact.position);
  const drainTime=runoffTravel(trayImpact.position.x,trayImpact.position.z);
  cup.name='Tasting cup on the worktop';
  gear.tastingCup.scale.setScalar(BREWER_SCALE);
  cup.add(gear.tastingCup);
  const cupCoffee=createTastingCoffee(T,cup);
  const {mesh:wasteWater,fill:fillReservoir}=createReservoirWater(T,clear);
  waste.add(wasteWater);
  const jetGroup=new T.Group(),liquidGroup=new T.Group(),drops=new T.Group();
  drops.name='Drops from filter outlet';
  const dropShape=new T.SphereGeometry(1,12,8);
  for(let i=0;i<4;i++){const m=new T.Mesh(dropShape,coffee);drops.add(m);}
  extras.add(waste,dock,cup,jetGroup,liquidGroup,drops);
  const flowFromCarafe=createJet(T,jetGroup),drawLiquid=createCarafeLiquid(T,liquidGroup);
  const body=gear.carafe,dripper=gear.dripper,paper=gear.paper;
  const bodyHome=body.position.clone(),dripHome=dripper.position.clone(),paperHome=paper.position.clone();
  const dripperRest=dripper.quaternion.clone(),paperRest=paper.quaternion.clone(),bedRest=bed.quaternion.clone();
  const bedHome=bed.position.clone(),bedHeight=roots.kettle.userData.firstPourGeometry.bedCenter[1],center=v(0,bedHeight,0),eyes=v(0,bedHeight,-.12);
  const spillway=createCarafeSpillway(T,body,liquidGroup), lip=spillway.lip, poolCenter=v();
  const carafeGrip=v(-.083,.078,0);
  const sourceState={}, rinseDose={};
  const learner=v(...FACE_TO_FACE_VIEW.target).add(v(...FACE_TO_FACE_VIEW.offset));
  const outletLook=v(dripHome.x,dripHome.y-.10,dripHome.z);
  function watchExtraction(progress, duration, watchOutlet) {
    // A glance follows the bed down to the glass. The head starts back toward
    // the learner before the ribcage follows, with both paws resting throughout.
    const cycles=Math.max(1,Math.round(duration/11));
    const phase=(progress*cycles)%1;
    const down=active(phase,.08,.24,.48,.63);
    const glance=active(phase,.48,.67,.77,.96);
    const settle=active(phase,.55,.72,.82,.99);
    return {
      look:(watchOutlet ? outletLook : eyes).clone().lerp(watchOutlet ? eyes : outletLook,down)
        .lerp(learner,glance*.69),
      upright:.20+.16*settle,
      posture:{side:'left',tilt:.037*down, torsoTurn:.047*settle,
        nod:.027*down, breath:.014*Math.sin(TAU*phase)},
    };
  }
  const basin=roots.kettle.userData.firstPourGeometry;
  function target(object,local,weight,approach) {
    return {point:object.localToWorld(local.clone()),weight,approach,mode:'carry'};
  }
  function collectRinseWater(ml) {
    updatePailContact();
    fillReservoir(ml);
    // Static poses and interrupted flights carry only the collected water.
    runoff(0,discardOnset,discardCutoff,0);
  }
  function hideNativeLiquid() { for(const m of kit.liquid)m.visible=false; }
  const landedAges = [-1,-1];
  const outlet = roots.outlet.children.find(node=>node.userData.role==='outletThread');
  const dropOrigin = outlet.getWorldPosition(v());
  function falling(t,onsets,level,water,instruction) {
    drops.visible=true;
    const height=dropOrigin.y-(bodyHome.y+level),travel=Math.sqrt(2*Math.max(.01,height)/(9.81*7.40));
    const mix=clamp(instruction?.mix??1),age=Math.max(0,instruction?.holdTime??instruction?.time??0);
    // The brewer clock is held while answering. An airborne drop finishes its fall.
    // On return, the drop at the resumed instant comes back from the outlet.
    const returning=Boolean(instruction && mix<1 && age>=travel);
    const clock=instruction ? t+(returning ? -travel*mix : age*mix) : t;
    landedAges.fill(-1);
    for(const drop of drops.children) drop.visible=false;
    for(let i=0;i<onsets.length;i++) {
      const release=onsets[i];
      if(instruction && (release>t || (returning && release<t-travel)))continue;
      const flight=clock-release;
      if(flight<0)continue;
      if(flight>=travel) {
        const age=flight-travel;
        if(age<=1.05) { landedAges[1]=landedAges[0];landedAges[0]=age; }
        continue;
      }
      const drop=drops.children[i%drops.children.length];
      drop.material=water?clear:coffee;drop.visible=true;
      drop.position.copy(dropOrigin);drop.position.y-=height*(flight/travel)**2;drop.scale.set(.014,.021+flight*.04,.014);
    }
    return landedAges;
  }
  function rinse(p,ctx) {
    waste.visible=true;collectRinseWater(0);
    const s=samplePour(p*12.5,1,sourceState);
    const hasMono = Number.isFinite(ctx.loopMonoTime);
    const clock = ctx.loopMonoTime ?? s.t;
    const doseTime = loopDoseTime(clock, ctx.loopExit);
    gear.samplePaperRinse(Math.min(12.5, doseTime));
    applyLessonPourMotion(s, 'rinse', LOOP_WINDOWS.rinse, ctx);
    const wall=gear.paperWallPoint(s.rinseU,s.rinseH,v());
    s.bedX=(wall.x-basin.bedCenter[0])/basin.bedRadius;s.bedZ=(wall.z-basin.bedCenter[2])/basin.bedRadius;
    if (hasMono) {
      samplePour(doseTime,1,rinseDose);
      s.filled = rinseDose.filled;
      s.scaleSeconds = Math.max(0, clock - 2.75);
    }
    s.outflow=0;s.waterGrams=43*s.filled;s.roundWaterGrams=s.waterGrams;
    kit.updateMotion({...s, waterTime:clock},wall);bed.visible=false;hideNativeLiquid();roots.outlet.visible=false;
    let received=43*ease(3.50,10.6,doseTime);
    const exit=ctx.loopExit;
    if (exit?.from) {
      const from=exit.from.carafeMillilitres;
      const drained=ease(0,Math.max(.01,exit.elapsed+12.5-s.t),exit.elapsed);
      received=from+(Math.max(from,s.waterGrams)-from)*drained;
    }
    let dropOnsets = [3.72,4.02,4.32,4.61,4.91,5.21,5.52,5.83,6.13,6.43,6.73,7.02,7.33,7.65,7.98,8.33,8.71,9.16,9.73,10.41];
    if (hasMono) {
      // Sample one continuous train across arm wraps. Keep drops already
      // in flight on release, then increase the spacing of the last drops.
      const until = exit ? exit.startedAt + .7 : clock;
      const last = Math.floor((Math.min(clock, until) - 3.72) / .30);
      dropOnsets = [];
      for (let i = Math.max(0,last-6); i <= last; i++) dropOnsets.push(3.72 + .30*i);
      if (exit && clock >= until && s.waterGrams > .1) {
        const lastDrop = 3.72 + .30*last;
        for (const lag of [.38,.83,1.42,2.18]) dropOnsets.push(lastDrop + lag);
      }
    }
    const impacts=falling(clock,dropOnsets,uprightCarafeLevel(received),true,ctx.instruction);
    liquidGroup.visible=true;drawLiquid(body,received,true,impacts);
    const close=s.t>=2.8;
    return {targetCarafeMl:received,pourState:{...s,waterTime:clock,carafeMillilitres:received,paperRinse:true},paperImpact:wall,look:center,shot:close?'top':'work',
      focus:close?center:undefined,cameraOffset:close?v(.33,2.17,1.66):undefined,beat:s.t<2.8?0:s.t<9?1:2,
      label:s.t<2.8?'露出滤纸，握稳手冲壶':s.t<9?'沿纸壁润湿一周':'停水，检查折边与贴合'};
  }
  function waitCarafe(state,ctx,glide=true) {
    const targetMl=ctx.startingCarafeMl ?? state.carafeMillilitres;
    const ml=glide && Number.isFinite(ctx.carafeMlOverride) ? ctx.carafeMlOverride : targetMl;
    if(ml!==state.carafeMillilitres) {
      state.carafeMillilitres=Math.max(0,ml);
      state.carafeFilled=clamp(state.carafeMillilitres/10);
      state.level=carafeHeight(state.carafeMillilitres,carafeFootprint(state.carafeMillilitres));
    }
    return targetMl;
  }
  function observe(step,p,ctx) {
    const rounds=ctx.rounds??3, previous=step==='bloom'?1:Math.max(1,(ctx.round??Math.min(3,rounds))-1);
    const s=sampleLessonPour(1,previous,rounds,sourceState);
    const duration=extractionDuration(step,ctx), clock=Number(ctx.remaining);
    const timedBloom=step==='bloom'&&!ctx.preview&&ctx.remaining!=null&&Number.isFinite(clock);
    const progress=timedBloom?clamp(1-clock/duration):p;
    const t=duration*progress;
    const bedWait=timedBloom ? t : (ctx.bedWaitElapsed ?? t);
    const recession=ease(0,duration,bedWait);
    recedeBed(s,ctx.startingBed,bedWait,recession,step);
    s.t+=t;s.outflow=0;
    const targetMl=waitCarafe(s,ctx);
    const tailDropAges=falling(t,[.18,.65,1.29,2.10,3.22,4.85],s.level,false);
    kit.updateBrewer({...s,tailDropAges});roots.outlet.visible=false;
    const bloom=step==='bloom';
    return {...watchExtraction(p,duration,false),restingBed:restingBed(s),shot:p<.86?'bed':'hands',beat:p<.20?0:p<.83?1:2,targetCarafeMl:targetMl,
      label:bloom?(progress<.94?'放下壶，观察粉床排气':'检查闷蒸倒计时，再进行下一步'):'等粉床上方水面回落，确认后再注水'};
  }
  function stageFilter(offset,yaw,withBed) {
    const swivel=new T.Quaternion().setFromAxisAngle(v(0,1,0),yaw);
    dripper.position.copy(dripHome).add(offset);
    paper.position.copy(paperHome).sub(dripHome).applyQuaternion(swivel).add(dripper.position);
    dripper.quaternion.copy(swivel).multiply(dripperRest);
    paper.quaternion.copy(swivel).multiply(paperRest);
    if(withBed){
      bed.position.copy(bedHome).sub(dripHome).applyQuaternion(swivel).add(dripHome).add(offset);
      bed.quaternion.copy(swivel).multiply(bedRest);
    }
  }
  function alignedCarafeOrigin(destination,lipOffset,minimumY) {
    const origin=destination.clone().add(v(-.035,.02,-.015)).sub(lipOffset);
    const gap=origin.y-minimumY;
    origin.y=minimumY+.5*(gap+Math.hypot(gap,.030));
    return origin;
  }
  function transfer(t, serving, priorMl) {
    const lift=serving?active(t,3.55,4.23,9.73,10.65):active(t,2.42,3.17,7.19,8.15);
    const move=serving?active(t,5.26,6.76,9.06,10.33):active(t,2.78,4.16,6.63,7.97);
    // Unwind the handle as the jet detaches so the wrist stays outboard of
    // the elbow. The slower final yaw settles with the glass over the mat.
    const turn=serving?ease(5.06,6.97,t)*(1-.88*ease(8.77,9.38,t)-.12*ease(8.94,10.56,t))
      :active(t,2.49,4.48,6.37,8.10);
    const prime=serving?active(t,6.05,7.08,8.77,9.51):active(t,3.63,discardOnset,discardCutoff,6.92);
    const pourStart=serving?7.08:discardOnset,pourEnd=serving?8.77:discardCutoff;
    const quantity=serving?tastingPortion(priorMl):priorMl;
    const poured=quantity*carafeReleased(t,pourStart,pourEnd), remaining=priorMl-poured;
    const amountScale=clamp(quantity/(serving?58:43));
    const rate=amountScale*carafeDischarge(t,pourStart,pourEnd);
    const fullAngle=pouringAngle(remaining,spillway,rate);
    const tilt=fullAngle*prime, swivel=serving?2.46:2.62, finalYaw=Math.PI+swivel;
    body.rotation.set(0,Math.PI+swivel*turn,-tilt,'YXZ');
    const destination=serving ? cupHome.clone().add(v(0,TASTING_RIM_HEIGHT+.14,0))
      : trayImpact.getWorldPosition(v());
    if(!serving) {
      // Pour just inside the rim. A small forward throw lands on the visible
      // slope and leaves a path across the enamel to the drain.
      destination.x-=.085;destination.z-=.045;
      destination.y=wasteHome.y+PAIL_RIM_Y+.22;
    }
    // Approach the receiver's near rim without orbiting the carafe around its lip
    // while the wrist is still turning. At pour time this is its actual orientation.
    const pouringLip=lip.clone().applyEuler(new T.Euler(0,finalYaw,-tilt,'YXZ'));
    const start=v(.13,.42,-.17).multiplyScalar(lift).add(bodyHome);
    // The tall pail also needs clearance below the heel as the bear rolls
    // the carafe upright. Lower the glass once it travels back to the mat.
    const minimumY=destination.y;
    const aligned=alignedCarafeOrigin(destination,pouringLip,minimumY);
    body.position.copy(start).lerp(aligned,move);
    const carryArc=4*move*(1-move);
    body.position.y+=carryArc*(t<pourEnd?.12:.075);
    // Keep the turning carafe handle clear of Bearista's left shoulder/apron during discard carry arcs.
    body.position.z+=serving ? -carryArc*(t<pourEnd?.14:.09) : carryArc*(t<pourEnd?.20:.22);
    if(serving) {
      // Keep enough clearance between the wrist and the bear's shoulder as
      // the handle turns through the body's midline; approach the mat in an arc.
      body.position.z+=.20*active(t,8.77,9.20,9.49,10.30);
      const swirl=active(t,4.02,4.24,5.17,5.48),phase=TAU*(t-4.02)*1.55;
      body.position.x+=.055*swirl*Math.sin(phase);body.position.z+=.057*swirl*(Math.cos(phase)-1);
      body.rotateZ(.045*swirl*Math.sin(phase));
    }
    body.updateWorldMatrix(true,false);
    const worldLip=lip.clone().applyQuaternion(body.quaternion).add(body.position);
    // Once the tail has detached it falls from the lip's last pouring pose,
    // even as the bear rolls the glass upright.
    let releasePoint=worldLip;
    if(t>pourEnd) {
      const lastOffset=lip.clone().applyEuler(new T.Euler(0,finalYaw,-fullAngle,'YXZ'));
      releasePoint=alignedCarafeOrigin(destination,lastOffset,minimumY).add(lastOffset);
    }
    const hit=serving?cupHome.clone():trayImpact.getWorldPosition(v());
    let received=poured,flight;
    if(serving) {
      // The coffee rises in the open cup as the stream lands.
      for(let i=0;i<3;i++) {
        hit.y=cupHome.y+cupCoffee.height(received);
        flight=carafeJetFlight(releasePoint.y-hit.y);
        received=quantity*carafeReleased(t-flight,pourStart,pourEnd);
      }
      hit.y=cupHome.y+cupCoffee.height(received);
      cupCoffee.update(received,amountScale*carafeDischarge(t-flight,pourStart,pourEnd),t);
    } else {
      flight=carafeJetFlight(releasePoint.y-hit.y);
      received=quantity*carafeReleased(t-flight-drainTime,pourStart,pourEnd);
      collectRinseWater(received);
      runoff(t,pourStart,pourEnd,flight,amountScale);
    }
    const across=v(0,0,1).applyQuaternion(body.quaternion);
    jetGroup.visible=quantity>0;
    const launch=flowFromCarafe(releasePoint,hit,rate,!serving,t,{onset:pourStart,cutoff:pourEnd,flight,across,amountScale});
    liquidGroup.visible=true;
    const poolLevel=drawLiquid(body,remaining,!serving,undefined,poolCenter);
    spillway.update(poolLevel,rate,t-pourStart,!serving,poolCenter,launch);
    const handleApproach=v(-1,.25,serving?-.12:.34).applyQuaternion(body.quaternion).normalize();
    const hand=target(body,carafeGrip,serving?active(t,2.98,3.46,10.73,11.14):active(t,1.70,2.30,8.24,8.64),handleApproach);
    hand.close=serving?active(t,3.23,3.53,10.68,10.93):active(t,2.02,2.39,8.18,8.44);
    // Reach over the cup with the shoulder. Retracting the loaded shoulder
    // as the heel drops lets the elbow carry the glass back toward the mat.
    if(serving) hand.shoulderReach=.65*active(t,5.35,7.08,8.77,10.06);
    hand.withdrawing=t>=(serving?10.68:8.18);
    // The high, tipped loop bears against the short thumb. Ease the thumb
    // open a little as the loop comes upright against the fingers again.
    hand.thumbFlex=1.08+(serving?.17*prime:0);
    return {hand,remaining,received};
  }
  function discard(p,ctx) {
    const returnOnly=!ctx.preview && ctx.action==='return_dripper';
    const t=returnOnly ? 8.50+2.50*p : 11*p;
    waste.visible=true;bed.visible=false;roots.outlet.visible=false;hideNativeLiquid();
    const clear=active(t,.78,1.48,9.15,9.75),side=active(t,1.14,1.93,8.50,9.15);
    const brace=active(t,2.37,3.22,6.59,8.02),reachArc=4*side*(1-side);
    stageFilter(v(-.80*side-.048*brace,.38*clear-.043*brace+.035*reachArc,.12*side+.04*reachArc-.024*brace),
      -.095*side+.025*brace,false);
    const right=graspDripper(dripper,active(t,.09,.70,9.94,10.48),40*Math.PI/180);
    right.close=active(t,.43,.76,9.78,10.06);right.withdrawing=t>=9.78;
    right.elbowPole=v(-.95,.14,-.28).normalize();
    right.clearance=v(-.24,.24,-.10);
    const {hand:left,remaining,received}=transfer(t,false,ctx.startingCarafeMl ?? 43);
    if(returnOnly) left.weight=0;
    const gripLook=bodyHome.clone().add(v(.45,.64,-.05));
    const impact=trayImpact.getWorldPosition(v());
    const look=eyes.clone().lerp(gripLook,ease(1.18,1.89,t)).lerp(impact,ease(2.77,3.74,t))
      .lerp(gripLook,ease(6.54,7.50,t)).lerp(eyes,ease(8.02,8.69,t));
    const closeUp=t>=3.30&&t<6.70;
    const focus=wasteHome.clone().add(v(-.18,.72,0)),offset=v(.76,1.66,2.45);
    const frame={motionTake:'discard_rinse',motionSeconds:t,targetCarafeMl:remaining,targetPailMl:received,left,right,look,upright:.95*active(t,.20,.84,9.35,10.2),beat:t<2.45?0:t<8.45?1:2,
      shot:closeUp?'hands':'work',label:t<2.45?'从壶口提起滤杯，给分享壶留出空间':t<6.5?'将润纸水倒进废水桶，让水顺内盘流入排水口':t<8.45?'回正分享壶，放稳空壶':'对准壶口，放回滤杯和湿滤纸'};
    if(closeUp) {
      frame.focus=focus;frame.cameraOffset=offset;
      if(t<4.35) frame.cameraFrom={shot:'work',blend:ease(3.30,4.35,t)};
    } else if(t>=6.70&&t<7.65) {
      frame.cameraFrom={shot:'hands',focus,offset,blend:ease(6.70,7.65,t)};
    }
    return frame;
  }
  function finish(p,ctx) {
    const rounds=ctx.rounds??3,s=sampleLessonPour(1,rounds,rounds,sourceState);
    const mayServe=ctx.preview||ctx.phase==='done', total=extractionDuration('drawdown',ctx);
    const elapsed=total*p, t=elapsed-(ctx.preview?PREVIEW_DRAWDOWN_SECONDS:0);
    const bedWait=mayServe && !ctx.preview ? PREVIEW_DRAWDOWN_SECONDS+elapsed : (ctx.bedWaitElapsed ?? elapsed);
    const recession=ease(0,PREVIEW_DRAWDOWN_SECONDS,bedWait);
    recedeBed(s,ctx.startingBed,bedWait,recession,'drawdown');
    s.outflow=0;
    const targetMl=waitCarafe(s,ctx,!mayServe||t<0);
    const tailDropAges=(!mayServe||t<0) ? falling(elapsed,[.18,.59,1.12,1.81,2.76,3.83],s.level,false) : undefined;
    kit.updateBrewer({...s,tailDropAges});roots.outlet.visible=false;
    dock.visible=cup.visible=true;
    cup.position.copy(cupHome);
    cup.rotation.set(0,0,0);
    if(!mayServe||t<0){
      cupCoffee.update(0);
      const wait=mayServe ? PREVIEW_DRAWDOWN_SECONDS : total;
      return {...watchExtraction(elapsed/wait,wait,true),restingBed:restingBed(s),beat:elapsed<.9?0:1,shot:elapsed<4.05?'glass':'work',targetCarafeMl:targetMl,label:elapsed<3.85?'保持滤杯在壶口，等最后几滴落下':'检查滴滤是否结束，等待确认'};
    }
    dock.visible=true;hideNativeLiquid();
    const targetDock = ctx.dockHome
      ? v(ctx.dockHome.x, ctx.dockHome.y, ctx.dockHome.z)
      : dockHome;
    dock.position.copy(targetDock);
    const lift=ease(.84,1.55,t), side=ease(1.18,2.62,t), settle=ease(2.62,3.18,t);
    const arc=4*side*(1-side);
    const rise=Math.max(.27,targetDock.y+DOCK_SEAT_OFFSET_Y-dripHome.y+.36);
    const offset=v(targetDock.x*side-.063*arc,rise*lift+(targetDock.y+DOCK_SEAT_OFFSET_Y-dripHome.y-rise)*settle,
      targetDock.z*side+.19*arc);
    stageFilter(offset,-.10*arc,true);
    // Keep the wooden collar grasp outboard of the apron on the carafe, rotate
    // forward (+45°) at the close Formation-D stand (z=0.05), and ease back to 0°
    // when reaching out to the far-forward legacy dock (z=0.80).
    const farForward=ease(.15,.72,targetDock.z);
    const graspYaw=(28+(17*(1-farForward)-28*farForward)*side)*Math.PI/180;
    const right=graspDripper(dripper,active(t,.10,.75,3.30,3.72),graspYaw);
    right.shoulderReach=.20*ease(.05,.72,targetDock.z)*active(t,1.90,2.94,3.34,3.7);
    right.close=active(t,.48,.81,3.21,3.47);right.withdrawing=t>=3.21;
    right.elbowPole=v(-.80,.48,-.36).normalize();
    right.clearance=v(-.12,.36,-.12);
    const {hand:left,remaining}=transfer(t,true,s.carafeMillilitres);
    let shot='work',focus,cameraOffset,cameraFrom;
    if(t>4.05&&t<5.44){shot='hands';focus=v(.22,.80,-.10);}
    if(t>=5.94&&t<10.05) {
      // Look over the near roll to see the first coffee hit the paper floor.
      const aim=cupHome.clone().add(v(-.17,.61,0)), offset=v(.79,2.92,1.11);
      if(t<9.12) {
        shot='hands';focus=aim;cameraOffset=offset;
        if(t<6.95) cameraFrom={shot:'work',blend:ease(5.94,6.95,t)};
      } else cameraFrom={shot:'hands',focus:aim,offset,blend:ease(9.12,10.05,t)};
    }
    const look=eyes.clone().lerp(targetDock.clone().add(v(0,.61,0)),ease(1.16,2.31,t))
      .lerp(bodyHome.clone().add(v(.32,.65,0)),ease(2.52,3.34,t))
      .lerp(cupHome.clone().setY(.33),ease(5.21,6.37,t)).lerp(bodyHome.clone().add(v(0,.42,0)),ease(9.04,10.36,t))
      .lerp(cupHome,ease(10.60,SERVE_SECONDS,t));
    return {motionTake:'serve',motionSeconds:t,targetCarafeMl:remaining,left,right,look,
      upright:active(t,.06,.55,2.95,3.72),leanBack:.17*active(t,.06,.55,1.50,2.30),
      shot,focus,cameraOffset,cameraFrom,beat:2,
      label:t<3.5?'滴滤完成，移走滤杯':t<5.6?'轻轻旋动分享壶，使咖啡均匀':t<9?'将咖啡倒入品尝杯':t<10.68?'收住水流，放稳分享壶':'松开壶柄，出杯完成'};
  }
  const sample = (step,p,ctx={})=>{
    for(const object of [waste,dock,cup,jetGroup,liquidGroup,drops,spillway.mesh])object.visible=false;
    waste.position.copy(wasteHome);
    dock.position.copy(ctx.dockHome ? v(ctx.dockHome.x, ctx.dockHome.y, ctx.dockHome.z) : dockHome);
    if(step==='rinse')return rinse(p,ctx);
    if(step==='discard')return discard(p,ctx);
    if(step==='drawdown')return finish(p,ctx);
    return observe(step,p,ctx);
  };
  sample.props = {
    waste, dock, cup, wasteWater, cupCoffee,
    collectRinseWater, drawLiquid, hideNativeLiquid, stageFilter,
    jetGroup, liquidGroup, drops, spillway,
    wasteHome, dockHome, cupHome,
  };
  return sample;
}
