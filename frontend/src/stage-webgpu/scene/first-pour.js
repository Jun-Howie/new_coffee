import { carafeFootprint, carafeHeight } from './carafe-profile.js';
import { firstBloomLift } from './bloom-profile.js';
import { KETTLE_REST_X, KETTLE_REST_Z } from './brew-layout.js';
export { carafeHeight };

export const FIRST_POUR_DURATION = 12.5;
export const POUR_STREAM_ONSET = 2.75;

// Centreline tangent at the final section of the Blender gooseneck, in its
// upright local frame. The slanted saw face has a different normal.
const boreSlope = .16;
export const KETTLE_BORE_AXIS = [-1, boreSlope, 0].map(v => v / Math.hypot(1,boreSlope));
export const firstPourSpeed = flow => .48 + 1.32 * flow;
function flightFromLip(tilt, flow, height) {
  const [x,y] = KETTLE_BORE_AXIS;
  const downward = -firstPourSpeed(flow) * (x*Math.sin(tilt) + y*Math.cos(tilt));
  const gravity = 9.81 * 7.4;
  return (Math.sqrt(downward*downward + 2*gravity*height) - downward) / gravity;
}

// Releasing a small stream cannot reopen the valve to the reference take's
// full discharge. The remaining thread keeps the speed of the actual flow.
export function limitPourFlow(state, limit) {
  if (!Number.isFinite(limit)) return;
  if (state.flow > limit) {
    state.flow = limit;
    state.flight = flightFromLip(state.kettleTilt, state.flow, state.spoutHeight);
  }
  state.bedFlow = Math.min(state.bedFlow, limit);
}

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const lerp = (a, b, u) => a + (b - a) * u;
const ramp = (a, b, x) => {
  const u = clamp((x - a) / (b - a), 0, 1);
  return u * u * (3 - 2 * u);
};

// Integral of the smoothstep valve. It gives the scale a continuous dose
// whose rate follows the stream, including both shoulders of the pour.
export function rampIntegral(a, b, x) {
  const u = clamp((x - a) / (b - a), 0, 1);
  return (b - a) * u * u * u * (1 - u / 2) + Math.max(0, x - b);
}

// A small reduction as the final loop narrows, then the short actual cutoff.
const valve = [[POUR_STREAM_ONSET, 3.45, 1], [8.37, 8.84, -.29], [8.78, 9.045, -.71]];
export const POUR_STREAM_BREAK = 8.90;
export const FINAL_POUR_DROPS = [8.95, 9.005];
function inlet(t, curve) {
  return valve.reduce((value, [a, b, weight]) => value + weight * curve(a, b, t), 0);
}
const totalDoseArea = inlet(FIRST_POUR_DURATION, rampIntegral);

// Smoothly interpolate measured beats, preserving reversals and the bounds of
// each interval. Tangents are shared between adjacent intervals.
function motionCurve(keys) {
  const secants = keys.slice(1).map(([t, y], i) => (y - keys[i][1]) / (t - keys[i][0]));
  const tangents = keys.map((_, i) => {
    const before = secants[i - 1], after = secants[i];
    return before * after > 0 ? 2 * before * after / (before + after) : 0;
  });
  return t => {
    for (let i = 1; i < keys.length; i++) {
      const [b, y1] = keys[i], [a, y0] = keys[i - 1];
      if (t > b) continue;
      const dt = b - a, u = clamp((t - a) / dt, 0, 1), v = 1 - u;
      return v*v*(1 + 2*u)*y0 + u*u*(3 - 2*u)*y1
        + dt * u*v*(v*tangents[i - 1] - u*tangents[i]);
    }
    return keys[keys.length - 1][1];
  };
}

// BV167sm6YEVC first pour, 30 fps: 572, 610, 648, 687, 707, 721 mark
// alternating projected spout excursions. The last rightward excursion is
// visibly smaller. Those times guide this target-space path; the hidden depth
// and its handedness are authored for the bear, not reconstructed from video.
const loopPhase = motionCurve([
  [2.75, .18], [3.49, .48], [4.75, .97], [6.02, 1.48], [7.32, 1.98],
  [7.99, 2.46], [8.45, 2.90], [8.77, 3.14], [9.03, 3.23],
]);
const loopRadius = motionCurve([
  [2.75, .015], [3.49, .28], [4.75, .42], [6.02, .40], [7.32, .44],
  [7.99, .34], [8.45, .19], [8.77, .11], [9.03, .075],
]);

export const FILTER_DRAIN_START = 4.45;
const filterSteady = 6.45, filterClosing = 9.45, filterEnd = 12.05;
export function firstPourOutflow(t) {
  return .34 * (ramp(FILTER_DRAIN_START, filterSteady, t) - ramp(filterClosing, filterEnd, t));
}

const phases = [
  [1.35, 'reach'], [2.75, 'lift'], [3.45, 'start'], [8.48, 'circle'],
  [9.08, 'cutoff'], [9.65, 'hold'], [11.25, 'setDown'], [FIRST_POUR_DURATION, 'release'],
];

export function sampleFirstPour(seconds, state = {}) {
  const t = clamp(Number.isFinite(seconds) ? seconds : 0, 0, FIRST_POUR_DURATION);
  const flow = clamp(inlet(t, ramp), 0, 1);
  const radius = loopRadius(t), turns = loopPhase(t), angle = 2 * Math.PI * turns;
  // The first-pour close-up (frames 732–736) shows the lip lifting before
  // the long thread breaks. The wide Starbucks shot (5073–5083) separates
  // the wrist rolling back from the release and lateral withdrawal.
  const recovery = .21*ramp(8.48, 8.82, t) + .79*ramp(8.76, 9.11, t);
  const lift = ramp(8.77, 9.08, t);
  const withdraw = ramp(8.93, 9.34, t);
  const traverse = ramp(1.57, 2.75, t) * (1 - ramp(9.65, 10.97, t));
  state.t = t;
  state.phase = phases.find(([end]) => t < end)?.[1] ?? 'release';
  state.flow = flow;
  state.circleTurns = turns;
  state.circleRadius = radius;
  state.wristRecovery = recovery;
  state.spoutLift = lift;
  state.withdraw = withdraw;
  state.traverse = traverse;
  state.kettleTilt = traverse*(.12 - .08*recovery)
    + (.34 + .025*radius*Math.sin(angle))*ramp(2.54, 3.32, t)*(1 - recovery);
  state.spoutHeight = .49 - .115*ramp(2.65, 3.4, t) + .245*lift - .045*ramp(9.14, 9.48, t);
  // Gravity in this set's 7.4 scene units/metre. As the kettle rolls upright
  // and rises, the flight time follows the nozzle's height and exit velocity.
  state.flight = flightFromLip(state.kettleTilt, flow, state.spoutHeight);
  const landedTime = t - state.flight;
  const landed = landedTime >= valve[valve.length - 1][1] ? 1
    : clamp(inlet(landedTime, rampIntegral) / totalDoseArea, 0, 1);
  state.bedX = radius*Math.cos(angle) - .11*ramp(7.95, 8.82, t) - .12*withdraw;
  state.bedZ = .83*radius*Math.sin(angle) + .025*ramp(7.95, 8.82, t);
  state.filled = landed;
  // The reference uses 40 g of water for 20 g of grounds in the first pour.
  // Keep the recipe accounting independent of the physical support.
  state.scaleSeconds = Math.max(0, t - 2.75);
  state.waterGrams = 40 * landed;
  state.outflow = firstPourOutflow(t);
  // About .4 s from the filter tip to the inner floor. Integrate the
  // filter outflow so that receiving the coffee lags pouring the water.
  const arrived = t - .4;
  const drainArea = (filterEnd + filterClosing - filterSteady - FILTER_DRAIN_START) / 2;
  state.carafeFilled = clamp((rampIntegral(FILTER_DRAIN_START, filterSteady, arrived)
    - rampIntegral(filterClosing, filterEnd, arrived)) / drainArea, 0, 1);
  state.carafeMillilitres = 10 * state.carafeFilled;
  state.level = carafeHeight(state.carafeMillilitres, carafeFootprint(state.carafeMillilitres));
  state.wetness = ramp(0, .43, landed);
  state.bloom = ramp(.025, .62, landed) * (1 - .25 * ramp(9.5, 12.5, t));
  state.contact = ramp(.20, 1.22, t) * (1 - ramp(11.34, 12.28, t));
  state.stance = ramp(0, 1.15, t) * (1 - ramp(1.45, 2.70, t))
    + ramp(9.76, 11.13, t) * (1 - ramp(11.45, 12.45, t));
  return state;
}

// Later pours use the same mug and kettle as the first shot. These times are
// in seconds of the fixed-camera BV167sm6YEVC recording; only the projected
// sideways reversals are measured. Depth and radius are set for this dripper.
const laterPours = {
  2: {
    referenceStart: 42.13, referenceBreak: 55.43,
    turns: [[42.13,.18],[43.36,.50],[44.05,1],[45.00,1.5],[46.17,2],[47.25,2.5],
      [48.17,3],[49.00,3.5],[49.80,4],[50.50,4.5],[51.30,5],[52.05,5.5],
      [52.80,6],[53.37,6.5],[53.83,7],[54.23,7.5],[54.92,7.82],[55.43,7.94]],
    radius: [[42.13,.055],[43.36,.25],[45,.48],[47.25,.50],[49.80,.46],
      [52.05,.38],[52.80,.36],[53.37,.235],[53.83,.22],[54.23,.17],[54.92,.09],[55.43,.055]],
    startGrams: 40, addGrams: 93, clockAtOnset: 30,
    receivedBefore: 10, receivedDuring: 72, pondBefore: .75, pondAfter: .54,
    steadyHeight: .39, openTilt: .355, depthRatio: .84, peak: .94,
    filter: [3.35,5.05,16.35,19.13], filterPeak: .67,
  },
  3: {
    referenceStart: 70.40, referenceBreak: 83.93,
    turns: [[70.40,.42],[71.90,.46],[73.03,1],[74.20,1.5],[75.00,2],
      [76.00,2.5],[76.87,3],[77.87,3.5],[78.87,4],[80.03,4.5],[80.97,5],
      [81.83,5.5],[82.63,6],[83.00,6.5],[83.52,6.83],[83.93,6.91]],
    radius: [[70.40,.045],[71.90,.055],[73.03,.30],[74.20,.36],[76,.37],
      [77.87,.39],[78.87,.40],[80.03,.445],[80.97,.43],[81.83,.31],
      [82.63,.285],[83.00,.20],[83.52,.10],[83.93,.06]],
    startGrams: 133, addGrams: 100.1, clockAtOnset: 58,
    receivedBefore: 82, receivedDuring: 90, pondBefore: .54, pondAfter: .42,
    steadyHeight: .35, openTilt: .37, depthRatio: .81, peak: 1,
    filter: [3.24,4.76,16.78,19.43], filterPeak: .71,
  },
};

const firstTiming = { duration: FIRST_POUR_DURATION, streamBreak: POUR_STREAM_BREAK,
  drops: FINAL_POUR_DROPS, filter: [FILTER_DRAIN_START,filterSteady,filterClosing,filterEnd], filterPeak: .34 };
for (const pour of Object.values(laterPours)) {
  const stop = Number((2.75 + pour.referenceBreak - pour.referenceStart).toFixed(3));
  pour.streamBreak = stop;
  pour.duration = Number((stop + FIRST_POUR_DURATION - POUR_STREAM_BREAK).toFixed(3));
  pour.drops = [stop + .050, stop + .105];
  pour.loop = motionCurve(pour.turns);
  pour.width = motionCurve(pour.radius);
  // Ease down a fraction during the last small excursion. The valve then
  // pinches at the lip while the wrist is still rolling back.
  pour.valve = [[2.75,3.41,pour.peak],[stop-.88,stop-.18,-.26*pour.peak],
    [stop-.15,stop+.145,-.74*pour.peak]];
  pour.doseArea = valveAt(pour.valve,pour.duration,rampIntegral);
}

function valveAt(curve, t, fn) {
  return curve.reduce((sum, [a,b,weight]) => sum + weight*fn(a,b,t), 0);
}

function laterPour(round) {
  return Number(round) === 2 ? laterPours[2] : Number(round) === 3 ? laterPours[3] : undefined;
}
export const getPourTiming = round => laterPour(round) ?? firstTiming;
export const getPourDuration = (round = 1) => getPourTiming(round).duration;

function filterAt(t, timing, curve) {
  const [a,b,c,d] = timing.filter;
  return timing.filterPeak*(curve(a,b,t) - curve(c,d,t));
}

export function pourOutflow(t, round = 1, closeOffset = 0, looping = false) {
  const timing = getPourTiming(round);
  const [rise, steady, close, end] = timing.filter;
  const cutoff = looping ? 0 : ramp(close + closeOffset, end + closeOffset, t);
  return timing.filterPeak * ramp(rise, steady, t) * (1 - cutoff);
}

export function samplePour(seconds, round = 1, state = {}) {
  const pour = laterPour(round);
  if (!pour) {
    sampleFirstPour(seconds,state);
    state.round = 1;
    state.bodyTime = state.t;
    state.roundWaterGrams = state.waterGrams;
    state.bedFlow = state.flow;
    state.bedTime = state.t;
    return state;
  }

  const t = clamp(Number.isFinite(seconds) ? seconds : 0, 0, pour.duration);
  const stop = pour.streamBreak;
  const extendedBy = stop - POUR_STREAM_BREAK;
  // Sample the contact, lift, observation and set-down in the established
  // body performance. Only its middle circling beat needs a longer time base.
  const bodyTime = t === pour.duration ? FIRST_POUR_DURATION : t <= 3.45 ? t : t < stop-.53
    ? lerp(3.45,8.37,(t-3.45)/(stop-.53-3.45)) : t - extendedBy;
  sampleFirstPour(bodyTime,state);
  state.t = t;
  state.round = Number(round);
  state.bodyTime = bodyTime;

  const sourceTime = t + pour.referenceStart - 2.75;
  const turns = pour.loop(sourceTime), radius = pour.width(sourceTime);
  const angle = 2*Math.PI*turns;
  state.circleTurns = turns;
  state.circleRadius = radius;
  state.bedX = radius*Math.cos(angle) - .055*ramp(stop-.79,stop-.06,t) - .10*state.withdraw;
  state.bedZ = pour.depthRatio*radius*Math.sin(angle) + .023*ramp(stop-.70,stop-.10,t);
  state.flow = clamp(valveAt(pour.valve,t,ramp),0,1);
  const recovery = state.wristRecovery;
  state.kettleTilt = state.traverse*(.12 - .08*recovery)
    + (pour.openTilt + .021*radius*Math.sin(angle))*ramp(2.54,3.32,t)*(1-recovery);
  state.spoutHeight = .49 + (pour.steadyHeight-.49)*ramp(2.65,3.4,t)
    + .245*state.spoutLift - .045*ramp(stop+.24,stop+.58,t);
  state.flight = flightFromLip(state.kettleTilt, state.flow, state.spoutHeight);
  const arrived = t - state.flight;
  state.filled = arrived >= stop+.145 ? 1 : clamp(valveAt(pour.valve,arrived,rampIntegral)/pour.doseArea,0,1);
  state.roundWaterGrams = pour.addGrams*state.filled;
  state.waterGrams = pour.startGrams + state.roundWaterGrams;
  state.scaleSeconds = pour.clockAtOnset + t - 2.75;

  state.outflow = filterAt(t,pour,ramp);
  const fraction = clamp(filterAt(t-.4,pour,rampIntegral)/filterAt(pour.duration-.4,pour,rampIntegral),0,1);
  const received = pour.receivedBefore + pour.receivedDuring*fraction;
  state.level = carafeHeight(received);
  state.carafeFilled = 1;
  state.carafeMillilitres = received;
  state.wetness = 1;
  state.bloom = pour.pondBefore + (1-pour.pondBefore)*ramp(2.8,6.8,t)
    - (1-pour.pondAfter)*ramp(stop-.25,pour.duration,t);
  state.bedFlow = clamp(valveAt(pour.valve,arrived,ramp),0,1);
  state.bedTime = FIRST_POUR_DURATION + (state.round === 3 ? laterPours[2].duration : 0) + t;
  return state;
}

// All points are in the brewing station's coordinate system. At either end
// the kettle is upright on the worktop. In the pouring section its lip is
// positioned relative to the coffee bed, then the grip follows the rigid pot.
export function createFirstPourTrajectory(T, { mouth, direction, bottomY, tableY, bedCenter, bedRadius }) {
  const lip = new T.Vector3();
  const axis = new T.Vector3();
  const table = new T.Vector3(KETTLE_REST_X, tableY - bottomY, KETTLE_REST_Z);
  return function sampleKettlePose(object, state, impact, paperWall) {
    const { t, flow, bedX, bedZ, traverse } = state;
    const bodyTime = state.bodyTime ?? t;
    const raised = ramp(1.35, 2.65, bodyTime) * (1 - ramp(9.72, 11.25, bodyTime));
    // Clear the scale laterally before the base descends to the counter.
    const yaw = lerp(2.79, 3.06, traverse);
    object.rotation.set(0, yaw, state.kettleTilt, 'YXZ');
    axis.copy(direction).applyQuaternion(object.quaternion);
    lip.copy(mouth).applyQuaternion(object.quaternion);
    if (paperWall) {
      impact.copy(paperWall);
    } else {
      impact.copy(bedCenter);
      impact.x += bedX * bedRadius;
      impact.z += bedZ * bedRadius;
      // Follow the expanding crown at this landing point. The spout keeps
      // its authored clearance above it, including at release of the tail.
      if ((state.round ?? 1) === 1) impact.y += firstBloomLift(bedX, bedZ, state.bloomClock ?? t, state.bloom);
      impact.y -= .010 * flow;
    }
    // The horizontal part of the emitted velocity carries the water from
    // the lip to the target during its flight. Do not aim the lip at a
    // second independently animated circle.
    const travel = state.flight * firstPourSpeed(flow);
    object.position.set(
      lerp(table.x, impact.x - axis.x * travel - lip.x - .17*state.withdraw, traverse)
        - .40 * Math.sin(Math.PI * traverse),
      lerp(table.y, impact.y + state.spoutHeight - lip.y, raised),
      lerp(table.z, impact.z - axis.z * travel - lip.z, traverse)
    );
    object.updateMatrix();
  };
}

