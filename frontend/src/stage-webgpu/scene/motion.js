import {
  cameraProjectionMatrix, cameraWorldMatrix, float, mix, modelWorldMatrix, normalLocal, normalView,
  positionGeometry, positionView, positionViewDirection, screenUV, sin, smoothstep,
  transformNormalToView, uniform, uv, varying, vec3, vec4, viewportOpaqueMipTexture, wgslFn
} from 'three/tsl';
import {
  createFirstPourTrajectory, firstPourSpeed, getPourTiming, limitPourFlow, pourOutflow, samplePour, POUR_STREAM_ONSET,
} from './first-pour.js';
import { CARAFE_Y0, TABLE_Y } from './brew-layout.js';

const smooth = (a, b, x) => {
  const f = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return f * f * (3 - 2 * f);
};
const lerp = (a, b, u) => a + (b - a) * u;
const positiveMod = (x, n) => ((x % n) + n) % n;

const streamSection = wgslFn(`
fn streamSection(st: vec2<f32>, source: vec3<f32>, launch: vec3<f32>, impact: vec3<f32>,
                 inlet: f32, flight: f32, start: f32, end: f32, flow: f32, clock: f32, outputPart: f32) -> vec3<f32> {
  // Negative travel is inside the metal tube. The free jet and the wetted
  // length share a tangent at the foremost lip, regardless of kettle tilt.
  let upstream = mix(-inlet / max(length(launch),0.001), 1.0, start);
  let travel = mix(upstream, end, st.y);
  let u = max(0.0,travel);
  let accel = impact - source - launch;
  let derivative = launch + 2.0 * u * accel;
  let tangent = normalize(derivative);
  let across = normalize(cross(tangent, vec3<f32>(0.0,0.0,1.0)));
  let lateral = normalize(cross(across,tangent));
  let emitted = clock - u * flight;
  let wave = 6.2831853 * 8.6 * emitted + 0.65 * sin(13.0 * emitted);
  let ellipse = 0.17 * exp(-3.0 * u) + 0.037 * sin(wave * 0.56);
  let corrugation = (0.052 * sin(wave) + 0.025 * sin(wave * 1.52 + 1.1)) * smoothstep(0.0,0.18,u);
  let breakup = 1.0 - smoothstep(0.83,1.0,end);
  var radius = mix(0.0045,0.0155,sqrt(flow)) * sqrt(length(launch) / max(length(derivative),0.001));
  radius *= smoothstep(0.0,0.012,flow);
  let pinchPhase = (st.y - 0.85) * 13.0;
  radius *= (1.0 + corrugation) * (1.0 + breakup * (0.28 * exp(-pinchPhase*pinchPhase) - 0.95*smoothstep(0.91,1.0,st.y)));
  // Round the upstream tip after pinch-off. The downstream end stays at
  // the bed until this last piece of water has completed its flight.
  let cap = sqrt(smoothstep(0.0,0.055,st.y));
  radius *= mix(1.0,cap,smoothstep(0.0,0.075,start)) * (1.0-smoothstep(0.93,1.0,start));
  let a = st.x * 6.2831853 + u * 0.81;
  let radial = across * cos(a) * (1.0 + ellipse) + lateral * sin(a) / (1.0 + ellipse);
  let lower = smoothstep(0.27,0.98,u);
  let lobe = 2.0*a + 0.82*wave + 4.0*u;
  radius *= 1.0 + 0.074*lower*sin(lobe);
  if (outputPart == 1.0) {
    let n = normalize(across*cos(a)/(1.0+ellipse) + lateral*sin(a)*(1.0+ellipse));
    let angularSlope = 0.148*lower*cos(lobe)*(-across*sin(a)+lateral*cos(a));
    let slope = radius * 6.2831853 * 8.6 * flight * 0.08 / max(length(derivative),0.05);
    return normalize(n - angularSlope + tangent * slope * cos(wave));
  }
  if (outputPart == 2.0) { return tangent; }
  if (outputPart == 3.0) { return vec3<f32>(radius); }
  let bend = sin(3.141593 * u) * (across * (0.0040 * sin(wave * 0.44)) + lateral * (0.0032 * sin(wave * 0.33 + 0.8)));
  return source + travel * launch + u * u * accel + bend + radius * radial;
}
`);

const waterRoom = wgslFn(`
fn waterRoom(d: vec3f) -> vec3f {
  let side = smoothstep(0.58,0.94,-d.x)*(1.0-smoothstep(0.41,0.83,abs(d.y-0.12)));
  let edge = smoothstep(0.91,0.996,dot(d,normalize(vec3f(0.94,0.08,0.32))));
  let back = smoothstep(0.87,0.986,dot(d,normalize(vec3f(-0.25,0.36,-0.90))));
  let room = mix(vec3f(0.13,0.13,0.12),vec3f(0.29,0.29,0.30),smoothstep(-0.25,0.7,d.y));
  return room + side*vec3f(1.44,1.41,1.34)
     + edge*vec3f(1.78,1.82,1.88) + back*vec3f(1.04,1.02,0.98);
}`);

const waterProjection = wgslFn(`
fn waterProjection(pos: vec3<f32>, n: vec3<f32>, axis: vec3<f32>, r: f32,
                   cameraToWorld: mat4x4<f32>, projection: mat4x4<f32>, screen: vec2<f32>, isDrop: f32, background: f32) -> vec3<f32> {
  let incident = normalize(pos);
  let inside = refract(incident,n,1.0/1.333);
  let radialRay = select(inside-axis*dot(inside,axis), inside, isDrop > 0.5);
  let chord = max(0.0,-2.0*r*dot(radialRay,n)/max(dot(radialRay,radialRay),0.02));
  let back = normalize(n + chord*radialRay/max(r,0.0005));
  var outgoing = refract(inside,-back,1.333);
  if (dot(outgoing,outgoing) < 0.01) { outgoing=reflect(inside,-back); }
  let origin = pos + inside * chord;
  let worldPoint = (cameraToWorld * vec4<f32>(origin,1.0)).xyz;
  let worldRay = (cameraToWorld * vec4<f32>(outgoing,0.0)).xyz;
  if (background > 0.5) { return waterRoom(normalize(worldRay)); }
  // Limit the screen-space lookup to the two opaque surfaces behind this jet.
  var travel = 2.8;
  if (worldRay.z < -0.001) { travel=min(travel,(-3.30-worldPoint.z)/worldRay.z); }
  if (worldRay.y < -0.001) { travel=min(travel,(-0.2923-worldPoint.y)/worldRay.y); }
  let clip = projection * vec4<f32>(origin + outgoing*clamp(travel,0.035,2.8),1.0);
  let projected = vec2<f32>(0.5,-0.5) * clip.xy/max(clip.w,0.05) + 0.5;
  let reach = min(projected,1.0-projected);
  let offscreen = 1.0-smoothstep(-0.10,0.06,min(reach.x,reach.y));
  let sampleUV = clamp(screen + clamp(projected-screen,vec2<f32>(-0.23),vec2<f32>(0.23)),vec2<f32>(0.002),vec2<f32>(0.998));
  return vec3f(sampleUV,offscreen);
}
`,[waterRoom]);

const outletSection = wgslFn(`
fn outletSection(p: vec3<f32>, n: vec3<f32>, strength: f32, fall: f32, clock: f32, outputPart: f32) -> vec3<f32> {
  let u = clamp(0.5 - p.y,0.0,1.0);
  let speed = sqrt(0.22 + 14.0*u*fall);
  let seed = clock - (speed-sqrt(0.22))/7.0;
  let surge = 0.90+0.08*sin(25.0*seed)+0.05*sin(41.7*seed);
  let capillary = 0.5+0.5*sin(61.0*seed+0.6*sin(19.0*seed));
  let breakup = smoothstep(0.2,1.0,u) * (1.0-0.5*strength);
  let r = 0.0145*sqrt(strength/speed)*surge*mix(1.0,mix(0.12,1.75,capillary*capillary),breakup);
  if (outputPart == 2.0) { return vec3f(r); }
  if (outputPart > 0.5) { return normalize(n + vec3<f32>(0.0,breakup*0.26*cos(61.0*seed),0.0)); }
  let center = sin(3.141593*u)*vec2<f32>(0.0048*sin(9.0*seed),0.0041*cos(7.0*seed));
  return vec3<f32>(center.x+r*p.x,-u*fall,center.y+r*p.z);
}
`);

function buildKettleMaterials(THREE, pivot) {
  const st = uv();
  const line = sin(st.y.mul(8800).add(sin(st.x.mul(37)).mul(1.7)));
  const broad = sin(st.y.mul(71).add(st.x.mul(0.6)));
  const steel = new THREE.MeshPhysicalNodeMaterial({ metalness: 0.97, side: THREE.DoubleSide });
  steel.colorNode = vec3(0.72,0.73,0.72).mul(broad.mul(0.01).add(0.99));
  steel.roughnessNode = broad.mul(0.007).add(line.mul(0.005)).add(0.32);

  const veinsAt = st.x.mul(65).add(sin(st.y.mul(9).add(sin(st.x.mul(12)).mul(1.6))).mul(2.7));
  const veins = smoothstep(0.58,1,sin(veinsAt)).mul(0.5)
    .add(smoothstep(0.75,1,sin(veinsAt.mul(2.3))).mul(0.14));
  const wood = new THREE.MeshPhysicalNodeMaterial({ specularIntensity: 0.72, side: THREE.DoubleSide });
  wood.colorNode = mix(vec3(0.124,0.062,0.026),vec3(0.052,0.023,0.009),veins);
  wood.roughnessNode = veins.mul(0.13).add(0.36);
  pivot.traverse((node) => {
    if (!node.isMesh) return;
    const name = node.userData.godotName || node.name;
    if (['Brushed body','Spun lid','Seamless swan neck'].includes(name)) node.material = steel;
    if (['Turned walnut finial','Carved walnut grip'].includes(name)) node.material = wood;
  });
}

function buildWater(THREE, controls, isDrop) {
  const water = new THREE.MeshPhysicalNodeMaterial({
    color: 0x000000, ior: 1.333, roughness: 0.046, specularIntensity: 1.0,
    transparent: true, opacity: 1, depthWrite: true, side: THREE.FrontSide
  });
  const section = part => streamSection(uv(), controls.source, controls.launch, controls.impact,
    controls.inlet, controls.flight, controls.start, controls.end, controls.flow, controls.clock, float(part));
  let n, axis, radius;
  if (isDrop) {
    n = normalView.normalize();
    axis = transformNormalToView(vec3(0,1,0)).normalize();
    radius = modelWorldMatrix.element(0).xyz.length();
  } else {
    water.positionNode = section(0);
    n = varying(transformNormalToView(section(1))).normalize();
    axis = varying(transformNormalToView(section(2))).normalize();
    radius = varying(section(3).x);
    water.normalNode = n;
  }
  const rayArgs = [positionView,n,axis,radius,cameraWorldMatrix,cameraProjectionMatrix,screenUV,float(isDrop ? 1 : 0)];
  const sample = waterProjection(...rayArgs,float(0));
  const offscreenColor = waterProjection(...rayArgs,float(1));
  const transmitted = mix(viewportOpaqueMipTexture(sample.xy,float(0)).rgb,offscreenColor,sample.z);
  const reflected = cameraWorldMatrix.mul(vec4(positionViewDirection.negate().reflect(n),0)).xyz.normalize();
  const fresnel = n.dot(positionViewDirection).clamp(0,1).oneMinus().pow(5).mul(0.9796).add(0.0204);
  water.emissiveNode = transmitted.mul(fresnel.oneMinus()).add(waterRoom(reflected).mul(fresnel).mul(0.63));
  return water;
}

export function setupMotion(THREE, {kettle,outlet}, dripperPool) {
  const bindings = new Map();
  for (const root of [kettle, outlet]) root.traverse(o => {
    if (o.userData.role) bindings.set(o.userData.role, o);
  });
  const requireRole = role => {
    const node = bindings.get(role);
    if (!node) throw new Error('Missing motion binding: ' + role);
    return node;
  };
  const indexed = (role, count) => Array.from({length:count},(_,i)=>requireRole(role+':'+i));
  const pivot = requireRole('kettlePivot');
  const jet = requireRole('pourStream');
  const drops = indexed('pourDrop',2);
  const filter = requireRole('outletThread');
  const filterDrops = indexed('outletDrop',5);
  const useNewGear = Boolean(kettle.userData.useNewGear);
  if (!useNewGear) buildKettleMaterials(THREE, pivot);
  const up = new THREE.Vector3(0,1,0);
  const mouth = new THREE.Vector3(...(kettle.userData.spoutMouth || [-1.296,0.371,0.129]));
  const direction = new THREE.Vector3(...(kettle.userData.mouthDirection || [-0.756,-0.655,0])).normalize();
  const u = {
    source: uniform(new THREE.Vector3()), launch: uniform(new THREE.Vector3()),
    impact: uniform(new THREE.Vector3()), inlet: uniform(kettle.userData.spoutInletLength ?? 0),
    flight: uniform(0.24), start: uniform(0), end: uniform(1),
    flow: uniform(1), clock: uniform(1),
    outflow: uniform(0), fall: uniform(0.4)
  };
  jet.material = buildWater(THREE,u,false);
  jet.frustumCulled = false;
  jet.castShadow = false;
  jet.renderOrder = 1;
  const dropMaterial = buildWater(THREE,u,true);
  for (const drop of drops) {
    drop.material = dropMaterial;
    drop.castShadow = false;
    drop.renderOrder = 1;
  }

  const coffee = new THREE.MeshPhysicalNodeMaterial({ roughness:0.082, specularIntensity:0.96 });
  const section = part => outletSection(positionGeometry,normalLocal,u.outflow,u.fall,u.clock,float(part));
  const coffeeNormal = varying(transformNormalToView(section(1))).normalize();
  const chord = coffeeNormal.dot(positionViewDirection).clamp(0,1);
  const thickness = varying(section(2).x).mul(100).mul(chord.max(0.12));
  coffee.positionNode = section(0);
  coffee.normalNode = coffeeNormal;
  coffee.colorNode = vec3(0.036,0.016,0.007);
  coffee.emissiveNode = vec3(-2.32,-3.70,-5.40).mul(thickness).exp().mul(vec3(0.40,0.235,0.09));
  filter.material = coffee;
  filter.castShadow = false;
  filter.frustumCulled = false;
  const accel = new THREE.Vector3(), dropDir = new THREE.Vector3();
  const releasedPose = new THREE.Object3D();
  const releasedOrigin = new THREE.Vector3(), releasedLaunch = new THREE.Vector3();
  const outletPos = filter.position.clone();
  const geometry = kettle.userData.firstPourGeometry;
  const sampleKettlePose = createFirstPourTrajectory(THREE, {
    mouth, direction, tableY: TABLE_Y, bottomY: geometry?.bottomY ?? -.48,
    bedCenter: new THREE.Vector3(...(geometry?.bedCenter ?? [0, 1.477, 0])),
    bedRadius: geometry?.bedRadius ?? .5,
  });
  const releasedState = {};
  function sampleRelease(releaseTime, live) {
    samplePour(releaseTime, live.round ?? 1, releasedState);
    // A repeated orbit may have spent much longer over the bed than the take.
    // Reconstruct the lip at emission using that same wet-bed clock.
    releasedState.bloomClock = (live.bloomClock ?? live.t) - (live.t - releaseTime);
    if (live.bloomClock != null) releasedState.bloom = live.bloom;
    limitPourFlow(releasedState, live.releaseFlowLimit);
    return releasedState;
  }
  return function update(state, paperImpact, instruction) {
    const { t, flow, outflow, level, round = 1 } = state;
    const timing = getPourTiming(round);
    sampleKettlePose(pivot, state, u.impact.value, paperImpact);
    if (t < timing.streamBreak) {
      u.source.value.copy(mouth).applyMatrix4(pivot.matrix);
      u.flight.value = state.flight;
      u.launch.value.copy(direction).applyQuaternion(pivot.quaternion).multiplyScalar(firstPourSpeed(flow) * state.flight);
      u.start.value = 0;
      // Advance the first thread from the spout to the paper in flight order.
      u.end.value = Math.max(0,Math.min(1,(t-POUR_STREAM_ONSET)/state.flight));
      u.flow.value = flow;
      jet.visible = flow > 0.0001;
      if (instruction) {
        // The lesson clock freezes during an aside. Finish the last flight on
        // the conversation clock, then grow a new jet from the lip on return.
        const holdAge = instruction.holdTime ?? instruction.time;
        const releaseAge = instruction.releaseAge ?? 0;
        const heldAfterCut = holdAge - releaseAge - .50;
        if (heldAfterCut >= 0) {
          const tailAge = holdAge - .50;
          if (tailAge < state.flight || instruction.releaseAge == null) {
            u.start.value = Math.min(1, tailAge / state.flight);
            jet.visible = jet.visible && u.start.value < 1;
          } else {
            const restart = releaseAge - Math.max(0,state.flight-heldAfterCut) - .04;
            u.end.value = Math.min(u.end.value,Math.max(0,restart/state.flight));
            jet.visible = jet.visible && restart > 0;
          }
        }
      }
    } else if (t < timing.streamBreak + .25) {
      // Once pinched off, the tail follows its own release parabola.
      const release = sampleRelease(timing.streamBreak, state);
      sampleKettlePose(releasedPose, release, u.impact.value, paperImpact);
      u.source.value.copy(mouth).applyMatrix4(releasedPose.matrix);
      u.launch.value.copy(direction).applyQuaternion(releasedPose.quaternion)
        .multiplyScalar(firstPourSpeed(release.flow) * release.flight);
      u.flight.value = release.flight;
      u.start.value = Math.min(1, (t - timing.streamBreak) / release.flight);
      u.end.value = 1;
      u.flow.value = release.flow;
      jet.visible = release.flow > .0001 && u.start.value < 1;
    } else jet.visible = false;
    // Intersect the jet with the water after solving the hand and kettle pose.
    // Its last drops land in the same depression as the incoming thread.
    const surfaceY = !paperImpact && state.bedFill > 0 && dripperPool
      ? dripperPool.heightAt(state.bedFill) - .004 : -Infinity;
    u.impact.value.y = Math.max(u.impact.value.y, surfaceY);
    const waterTime = state.waterTime ?? t;
    u.clock.value = waterTime;
    drops.forEach((drop,i)=>{
      // Both residual drops detach at their own lip poses after the jet breaks.
      const releaseTime = timing.drops[i];
      const age = t - releaseTime;
      if (age < 0 || age > .25) { drop.visible = false; return; }
      const emitted = sampleRelease(releaseTime, state).flow;
      const releaseContinuous = smooth(0.12,0.39,emitted), releaseFlight = releasedState.flight;
      const progress = age/releaseFlight;
      drop.visible = emitted>0.006 && releaseContinuous<0.999 && progress<1;
      if (!drop.visible) return;
      sampleKettlePose(releasedPose, releasedState, accel, paperImpact);
      accel.y = Math.max(accel.y, surfaceY);
      releasedOrigin.copy(mouth).applyMatrix4(releasedPose.matrix);
      releasedLaunch.copy(direction).applyQuaternion(releasedPose.quaternion).multiplyScalar(firstPourSpeed(emitted)*releaseFlight);
      accel.sub(releasedOrigin).sub(releasedLaunch);
      drop.position.copy(releasedOrigin).addScaledVector(releasedLaunch,progress).addScaledVector(accel,progress*progress);
      dropDir.copy(releasedLaunch).addScaledVector(accel,2*progress).normalize();
      drop.quaternion.setFromUnitVectors(up,dropDir);
      const radius = lerp(0.011,0.019,smooth(0,0.22,emitted))*(1-releaseContinuous*0.65);
      const stretch = 1+0.55*Math.exp(-age*9)*Math.cos(24*age);
      drop.scale.set(radius/Math.sqrt(stretch),radius*stretch,radius/Math.sqrt(stretch));
    });

    const fall = outletPos.y - (CARAFE_Y0 + level);
    filter.visible = outflow>0.17;
    u.outflow.value = outflow*smooth(0.17,0.42,outflow);
    u.fall.value = fall+0.016;
    filterDrops.forEach((drop,i)=>{
      const age = positiveMod(waterTime-timing.filter[0]-i*0.16,0.16*filterDrops.length);
      const emitted = pourOutflow(waterTime - age, round, state.filterCloseOffset, state.looping);
      const dropScale = (1-smooth(0.17,0.53,emitted))*smooth(0,0.08,emitted);
      const distance = 0.09*age+0.5*9.81*age*age;
      drop.visible = dropScale>0.06 && distance<fall;
      if (!drop.visible) return;
      drop.position.copy(outletPos);
      drop.position.x += 0.001*Math.sin(i*2.3);
      drop.position.y -= distance;
      const radius = (0.01+0.003*Math.sin(i*7))*dropScale;
      drop.scale.set(radius,radius*(1.25+age),radius);
    });

  };
}
