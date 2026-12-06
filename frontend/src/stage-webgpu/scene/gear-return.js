import { Euler, MathUtils, Quaternion, Vector3 } from 'three/webgpu';
import { GEAR_CIRCLE_LIFTOFF, GEAR_CIRCLE_REPEAT_SECONDS } from '../bear/gear-circle.js';
import { MAT_TOP_Y, TABLE_Y } from './brew-layout.js';

export const GEAR_RETURN_SECONDS = 4.6 + GEAR_CIRCLE_REPEAT_SECONDS;
export const GEAR_FLIGHT_SECONDS = 4.48 + GEAR_CIRCLE_REPEAT_SECONDS;

// The lesson sampler restores each object's resting transform before this take.
export function createGearReturn({gear, pivot, bed}) {
  const filter = [gear.dripper, gear.paper, bed];
  const center = new Vector3(), shift = new Vector3(), rotation = new Quaternion(), angles = new Euler();
  const focus = new Vector3(-.42,1.63,-.04), cameraOffset = new Vector3(.88,2.02,9.0);
  function move(parts, height, offset, pitch, yaw, roll) {
    center.copy(parts[0].position).y += height;
    rotation.setFromEuler(angles.set(MathUtils.degToRad(pitch),MathUtils.degToRad(yaw),MathUtils.degToRad(roll),'YXZ'));
    for (const part of parts) {
      part.position.sub(center).applyQuaternion(rotation).add(center).add(offset);
      part.quaternion.premultiply(rotation);
      part.updateWorldMatrix(true,true);
    }
  }
  return (elapsed, rest, gearFlight = false) => {
    const gestureTime = gearFlight ? elapsed : elapsed - .26;
    // The carafe is the first mover; its lift curve begins at t = .07.
    const t = gestureTime - GEAR_CIRCLE_LIFTOFF + .07;
    const beat = (start,end) => MathUtils.smootherstep(t,start,end);

    const jugTravel = beat(.38,1.24), jugLift = beat(.07,.45), jugBrake = beat(.83,1.23);
    const jugTurn = beat(.77,1.25)-beat(1.24,1.53);
    shift.set(1.35*(1-jugTravel)-.035*jugTurn,
      (TABLE_Y-MAT_TOP_Y)*(1-jugTravel)+.25*(jugLift-jugBrake)+.43*(beat(.33,.81)-beat(.88,1.35))+.134*(beat(.20,.59)-beat(1.31,1.64)),
      .36*(1-jugTravel)+.18*(beat(.24,.77)-beat(.78,1.28)));
    move([gear.carafe],.45,shift,4*(jugLift-jugBrake),-27*(jugLift-beat(.90,1.53)),12*(jugLift-jugBrake)-6*jugTurn);

    const kettleTravel = beat(.83,1.68), kettleLift = beat(.51,.91), kettleBrake = beat(1.17,1.73);
    const kettleTurn = beat(1.28,1.66)-beat(1.66,1.95);
    // The wider ceramic mat occupies the old takeoff point. Keep the kettle
    // foot on bare wood until it rises above that front corner.
    const outsideMat = 1-beat(.76,1.13);
    shift.set(.66*(1-kettleTravel)-.14*(beat(.9,1.43)-beat(1.46,1.87))-.15*outsideMat,
      .19*(kettleLift-beat(1.52,1.99))+.36*(beat(.83,1.23)-beat(1.28,1.81)),
      1-kettleTravel+.075*(kettleLift-kettleBrake)+.12*outsideMat);
    move([pivot],.26,shift,-6*(kettleLift-kettleBrake)+3*kettleTurn,-35*(kettleLift-beat(1.22,1.94)),5*(kettleLift-kettleBrake)-5*kettleTurn);

    const travel = beat(1.57,2.46), lift = beat(1.03,1.58), lead = beat(1.20,1.62)-beat(1.70,2.02);
    const bank = beat(1.60,1.98)-beat(2.04,2.41), level = beat(2.04,2.43)-beat(2.46,2.77);
    shift.set(-2.53*(1-travel)+.06*level,
      (TABLE_Y-gear.dripper.position.y)*(1-lift)+.33*(lift-beat(2.29,2.65))+.45*(beat(1.48,1.92)-beat(2.07,2.46))+.17*(lift-beat(2.79,3.12)),
      .24*(1-travel)+.31*(beat(1.60,2.13)-beat(2.04,2.50)));
    move(filter,.28,shift,4*lead-8*bank,-13*lead+40*bank+5*level,9*lead-15*bank+7*level);
    return {label:'器具归位', beat:t<0?0:t<3.12?1:2, shot:gearFlight?'flight':'work',
      focus, cameraOffset:gearFlight?undefined:cameraOffset,
      t:elapsed, pourState:{...rest, gearReturnTime:gestureTime}};
  };
}
