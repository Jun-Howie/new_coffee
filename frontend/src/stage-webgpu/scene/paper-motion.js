import { BREWER_SCALE } from './brew-layout.js';
import { Euler, Quaternion, Vector3 } from 'three';

export { PAPER_TAKE_SECONDS as PAPER_SECONDS } from '../../../../src/coffee_helper/static/paper-timing.js';
// Centre of the single working sheet relative to the approved stand, in metres.
// The crimp adds 6 mm to the left edge. Its tangent and the opposite fold
// meet the two 1.75 mm shafts at x = ±38 mm, y = 71.6 mm.
export const FOLDED_SHEET = Object.freeze({x:.004305, y:.04190, z:-.0086, pitch:.055});
const sheetRotation = new Quaternion().setFromAxisAngle(new Vector3(1,0,0),FOLDED_SHEET.pitch);
const offset = new Vector3(), rackRotation = new Quaternion(), angles = new Euler(0,0,0,'YXZ');

export function foldedPaperPose(rack) {
  rackRotation.setFromEuler(angles.set(rack.pitch ?? 0,rack.yaw,rack.roll ?? 0,'YXZ'));
  offset.copy(FOLDED_SHEET).multiplyScalar(BREWER_SCALE).applyQuaternion(rackRotation);
  angles.setFromQuaternion(rackRotation.multiply(sheetRotation),'YXZ');
  return {x:rack.x+offset.x,y:rack.y+offset.y,z:rack.z+offset.z,
    pitch:angles.x,yaw:angles.y,roll:angles.z,mount:'rack'};
}

function ease(a,b,t) {
  const u=Math.max(0,Math.min(1,(t-a)/(b-a)));
  return u*u*(3-2*u);
}
const mix=(a,b,u)=>a+(b-a)*u;

// Shared by the animation and the cloth bake. The translation is in stage
// coordinates; the rotation is a YXZ Euler on the GLTF paper's local basis.
export function samplePaperMotion(t,rack,seat) {
  const carry=ease(2.55,4.35,t), align=ease(3.60,5.76,t);
  const lift=ease(1.48,3.40,t), clearRim=ease(3.50,4.77,t);
  // The folded margin meets the tapered wall first. Keep the last fifth of
  // the descent for the fingertip press, as the paper takes the inner shape.
  const insert=.80*ease(6.70,8.73,t)+.20*ease(8.20,10.00,t);
  // Lift from the table-mounted rack to the opening clearance above the cup.
  const rise=mix(rack.y,seat.y+.59564,lift)+.18*clearRim;
  const opening=ease(5.80,7.24,t), seated=ease(7.05,10.00,t);
  // The second paw is already on the opposite leaf before the cone opens.
  // The first few percent are the two dry layers springing apart off the rack.
  const half=.08*ease(2.65,3.65,t)+.92*ease(5.03,5.99,t);
  return {
    x:mix(mix(rack.x,.77,carry),seat.x,align),
    y:mix(rise,seat.y,insert),
    z:mix(mix(rack.z,.16,carry),seat.z,align),
    pitch:rack.pitch*(1-carry),yaw:mix(mix(rack.yaw,-.35,carry),seat.yaw,align),
    roll:(rack.roll ?? 0)*(1-carry)-.17*Math.sin(Math.PI*carry)*(1-align),
    half:half*(1-opening),open:opening*(1-seated),seated,
    align,press:ease(7.54,8.70,t),stroke:.78*ease(8.70,10.14,t),
    leftWeight:ease(.14,1.40,t)*(1-ease(10.20,11.63,t)),
    leftClose:ease(.89,1.39,t)*(1-ease(10.05,10.47,t)),
    rightWeight:ease(3.53,4.95,t)*(1-ease(10.54,11.86,t)),
    rightClose:ease(4.42,4.98,t)*(1-ease(10.22,10.77,t)),
  };
}
