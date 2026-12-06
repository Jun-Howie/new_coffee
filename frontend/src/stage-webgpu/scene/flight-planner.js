/**
 * Declarative diff & poised Disney-inspired flight planner for arbitrary stage jumps.
 *
 * Balances effortless magic (`gear-return.js` feel) with restraint:
 *  1. First lift halfway through Bearista's first wrist circle
 *  2. Clean vertical lift off the wood before horizontal glide (no sideways dragging)
 *  3. Gentle center-of-mass banking & single-curve yaw turn-in + soft braking cushion landing
 *  4. Rigid carrier-passenger attachment: paper stays locked inside a moving rack,
 *     dripper stays locked on a moving dock, and paper stays locked inside a moving dripper
 */
import { DRIPPER_Y0 } from './brew-layout.js';
import { GEAR_CIRCLE_LIFTOFF, GEAR_CIRCLE_RELEASE, GEAR_CIRCLE_SECONDS } from '../bear/gear-circle.js';
import { UTENSIL_IDS } from './stage-formations.js';

const DEG = Math.PI / 180;
const DRIPPER_CLEARANCE_Y = DRIPPER_Y0 + 0.88; // Safely clears dripper rim (1.267) by +0.23 units

// Approximate center-of-mass heights above each utensil's local origin for smooth mid-air pivoting.
const PIVOT_HEIGHT = Object.freeze({
  carafe:   0.40,
  dripper:  0.30,
  paper:    0.26,
  kettle:   0.32,
  dock:     0.22,
  rack:     0.14,
  pail:     0.38,
  dose_cup: 0.20,
  cup:      0.24,
});

function clamp01(x) {
  return Math.max(0, Math.min(1, x));
}

function smootherstep(x) {
  const u = clamp01(x);
  return u * u * u * (u * (6 * u - 15) + 10);
}

function beat(u, a, b) {
  return smootherstep((u - a) / Math.max(1e-5, b - a));
}

function lerp(a, b, u) {
  return a + (b - a) * u;
}

function shortestAngleDelta(from, to) {
  let d = (to - from) % (2 * Math.PI);
  if (d > Math.PI) d -= 2 * Math.PI;
  if (d < -Math.PI) d += 2 * Math.PI;
  return d;
}

function horizDist(a, b) {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

function poseDist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

// Exact Three.js YXZ rotation matrix helpers (Ry(yaw) * Rx(pitch) * Rz(roll)) for rigid passenger riding.
function matFromYXZ(pitch = 0, yaw = 0, roll = 0) {
  const cx = Math.cos(pitch), sx = Math.sin(pitch);
  const cy = Math.cos(yaw),   sy = Math.sin(yaw);
  const cz = Math.cos(roll),  sz = Math.sin(roll);
  return [
    cy * cz + sy * sx * sz, sy * sx * cz - cy * sz, sy * cx,
    cx * sz,                cx * cz,               -sx,
    cy * sx * sz - sy * cz, cy * sx * cz + sy * sz, cy * cx,
  ];
}

function matTranspose(m) {
  return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
}

function matMul(a, b) {
  return [
    a[0] * b[0] + a[1] * b[3] + a[2] * b[6], a[0] * b[1] + a[1] * b[4] + a[2] * b[7], a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
    a[3] * b[0] + a[4] * b[3] + a[5] * b[6], a[3] * b[1] + a[4] * b[4] + a[5] * b[7], a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
    a[6] * b[0] + a[7] * b[3] + a[8] * b[6], a[6] * b[1] + a[7] * b[4] + a[8] * b[7], a[6] * b[2] + a[7] * b[5] + a[8] * b[8],
  ];
}

function matVec(m, x, y, z) {
  return [
    m[0] * x + m[1] * y + m[2] * z,
    m[3] * x + m[4] * y + m[5] * z,
    m[6] * x + m[7] * y + m[8] * z,
  ];
}

function yxzFromMat(m) {
  const m23 = Math.max(-1, Math.min(1, m[5]));
  const pitch = Math.asin(-m23);
  if (Math.abs(m23) < 0.9999999) {
    return { pitch, yaw: Math.atan2(m[2], m[8]), roll: Math.atan2(m[3], m[4]) };
  }
  return { pitch, yaw: Math.atan2(-m[6], m[0]), roll: 0 };
}

function captureRigidBinding(childPose, parentPose) {
  const parentInv = matTranspose(matFromYXZ(parentPose.pitch, parentPose.yaw, parentPose.roll));
  const localPos = matVec(
    parentInv,
    childPose.x - parentPose.x,
    childPose.y - parentPose.y,
    childPose.z - parentPose.z,
  );
  const localRot = matMul(parentInv, matFromYXZ(childPose.pitch, childPose.yaw, childPose.roll));
  return { localPos, localRot, mount: childPose.mount };
}

function applyRigidBinding(parentPose, binding) {
  const pMat = matFromYXZ(parentPose.pitch, parentPose.yaw, parentPose.roll);
  const [wx, wy, wz] = matVec(pMat, binding.localPos[0], binding.localPos[1], binding.localPos[2]);
  const { pitch, yaw, roll } = yxzFromMat(matMul(pMat, binding.localRot));
  return {
    x: parentPose.x + wx,
    y: parentPose.y + wy,
    z: parentPose.z + wz,
    pitch,
    yaw,
    roll,
    mount: binding.mount,
  };
}

/**
 * Compare current world poses against target world poses and return only utensils that moved.
 */
export function diffWorldPoses(currentPoses, targetPoses, threshold = 0.03) {
  const moved = [];
  for (const id of UTENSIL_IDS) {
    const from = currentPoses?.[id];
    const to = targetPoses?.[id];
    if (!from || !to) continue;
    const distance = poseDist(from, to);
    const angle = Math.max(
      Math.abs(shortestAngleDelta(from.yaw || 0, to.yaw || 0)),
      Math.abs(shortestAngleDelta(from.pitch || 0, to.pitch || 0)),
      Math.abs(shortestAngleDelta(from.roll || 0, to.roll || 0)),
    );
    if (distance > threshold || angle > 0.05) {
      const dx = to.x - from.x;
      const crossCenter = (from.x < -0.75 && to.x > 0.75)
        || (from.x > 0.75 && to.x < -0.75)
        || (Math.abs(from.x) > 0.85 && Math.abs(to.x) < 0.25)
        || (Math.abs(to.x) > 0.85 && Math.abs(from.x) < 0.25);
      moved.push({
        id,
        from: { x: from.x, y: from.y, z: from.z, pitch: from.pitch || 0, yaw: from.yaw || 0, roll: from.roll || 0, mount: from.mount },
        to:   { x: to.x,   y: to.y,   z: to.z,   pitch: to.pitch || 0,   yaw: to.yaw || 0,   roll: to.roll || 0,   mount: to.mount },
        dx,
        distance,
        crossCenter,
      });
    }
  }
  return moved;
}

/**
 * Evaluate the smooth 3-wave buoyant lift envelope at normalized item progress `u`.
 */
function flightLiftEnvelope(u, crossCenter) {
  const wakeHover = beat(u, 0.00, 0.24) - beat(u, 0.76, 0.99);
  const soarCrest = beat(u, 0.16, 0.50) - beat(u, 0.54, 0.86);
  const floatTail = beat(u, 0.10, 0.35) - beat(u, 0.78, 1.00);
  if (crossCenter) {
    const raw = Math.max(0, 0.44 * wakeHover + 0.42 * soarCrest + 0.18 * floatTail);
    return Math.min(1.06, Math.pow(raw, 0.62));
  }
  return Math.max(0, 0.34 * wakeHover + 0.50 * soarCrest + 0.18 * floatTail);
}

/**
 * Plan a collision-free, poised magical flight schedule for any subset of moving utensils.
 */
export function planUtensilFlight(currentPoses, targetPoses, options = {}) {
  const allMoved = diffWorldPoses(currentPoses, targetPoses);
  const speed = options.speed === 'fast' ? 'fast' : 'normal';
  const fromContents = options.fromContents ?? null;
  const toContents = options.toContents ?? null;

  if (!allMoved.length) {
    return {
      empty: true,
      duration: 0,
      leadIn: 0,
      items: [],
      riders: [],
      staticPoses: { ...targetPoses },
      fromContents,
      toContents,
    };
  }

  // Detect rigid passengers that stay mounted on a moving carrier (never fly separately!):
  //  - dripper riding on dock (`dock -> dock`)
  //  - paper riding on rack (`rack -> rack`) or inside dripper (`dripper -> dripper`)
  const movedById = new Map(allMoved.map(m => [m.id, m]));
  const riders = []; // ordered parent-before-child so 2-level dock -> dripper -> paper chains cleanly
  const riderIds = new Set();

  const dripperMove = movedById.get('dripper');
  if (dripperMove && dripperMove.from.mount === 'dock' && dripperMove.to.mount === 'dock' && movedById.has('dock')) {
    riders.push({
      id: 'dripper',
      parentId: 'dock',
      binding: captureRigidBinding(dripperMove.from, movedById.get('dock').from),
      to: dripperMove.to,
    });
    riderIds.add('dripper');
  }

  const paperMove = movedById.get('paper');
  if (paperMove && paperMove.from.mount === 'rack' && paperMove.to.mount === 'rack' && movedById.has('rack')) {
    riders.push({
      id: 'paper',
      parentId: 'rack',
      binding: captureRigidBinding(paperMove.from, movedById.get('rack').from),
      to: paperMove.to,
    });
    riderIds.add('paper');
  } else if (paperMove && paperMove.from.mount === 'dripper' && paperMove.to.mount === 'dripper' && movedById.has('dripper')) {
    riders.push({
      id: 'paper',
      parentId: 'dripper',
      binding: captureRigidBinding(paperMove.from, movedById.get('dripper').from),
      to: paperMove.to,
    });
    riderIds.add('paper');
  }

  const moved = allMoved.filter(m => !riderIds.has(m.id));

  const fast = speed === 'fast';
  const count = moved.length;
  const gestureRate = fast ? GEAR_CIRCLE_RELEASE / .30 : 1.25;
  const leadIn = GEAR_CIRCLE_LIFTOFF / gestureRate;
  const seatDelay = fast ? 0.08 : 0.24;
  const laneDelay = fast ? 0.06 : 0.17;
  const waveDelay = fast ? 0.04 : 0.11;

  // Compute start delays respecting seat-yield, outer-first cascade, gentle wave phrase, and mount dependencies.
  const delays = new Map(moved.map(m => [m.id, 0]));

  // 1) Seat-yield: if B lands close to A's takeoff spot (and A is leaving), A rises first and B follows.
  for (const b of moved) {
    for (const a of moved) {
      if (a === b) continue;
      if (horizDist(b.to, a.from) < 0.68) {
        const mutual = horizDist(a.to, b.from) < 0.68;
        if (!mutual || (b.dx < a.dx) || (b.dx === a.dx && b.id > a.id)) {
          delays.set(b.id, Math.max(delays.get(b.id), seatDelay));
        }
      }
    }
  }

  // 2) Same-direction non-crossing shifts: outermost item wakes up first, inner item glides after.
  for (const dir of [1, -1]) {
    const group = moved.filter(m => Math.sign(m.dx) === dir && !m.crossCenter && delays.get(m.id) === 0);
    if (group.length > 1) {
      group.sort((a, b) => (dir > 0 ? b.from.x - a.from.x : a.from.x - b.from.x));
      group.forEach((m, index) => {
        delays.set(m.id, Math.max(delays.get(m.id), index * laneDelay));
      });
    }
  }

  // 3) Gentle phrase stagger among remaining zero-delay items.
  const simultaneous = moved
    .filter(m => delays.get(m.id) === 0)
    .sort((a, b) => (b.crossCenter ? 0 : 1) - (a.crossCenter ? 0 : 1) || (a.from.x - b.from.x));
  if (simultaneous.length > 1) {
    simultaneous.forEach((m, index) => {
      delays.set(m.id, index * waveDelay);
    });
  }

  // 4) Mount dependencies (enforced AFTER cascade so child always arrives cleanly after moving parent).
  for (const m of moved) {
    if (m.id === 'dripper' && m.to.mount === 'dock') {
      const dockMoving = moved.find(other => other.id === 'dock');
      if (dockMoving) delays.set('dripper', Math.max(delays.get('dripper'), delays.get('dock') + seatDelay));
    }
  }
  for (const m of moved) {
    if (m.id === 'paper' && m.to.mount === 'dripper') {
      const dripperMoving = moved.find(other => other.id === 'dripper');
      if (dripperMoving) delays.set('paper', Math.max(delays.get('paper'), delays.get('dripper') + seatDelay));
    }
  }

  // Budget the airborne motion separately from the paw's lead-in.
  const rawItems = moved.map((m, index) => {
    const baseDur = fast
      ? (m.crossCenter ? 0.42 : 0.34)
      : (m.crossCenter ? 1.54 : m.distance > 1.0 ? 1.28 : 1.12);
    return { m, index, delay: delays.get(m.id), baseDur };
  });

  const rawEnd = Math.max(...rawItems.map(r => r.delay + r.baseDur));
  const maxTravel = fast ? .32 : count <= 2 ? 1.39 : 1.79;
  const timeScale = Math.min(1, maxTravel / rawEnd);

  const swapPailAndRack = currentPoses.pail && currentPoses.rack && targetPoses.pail && targetPoses.rack
    && (currentPoses.pail.x-currentPoses.rack.x)*(targetPoses.pail.x-targetPoses.rack.x)<0;
  const swapDockAndKettle = currentPoses.dock && currentPoses.kettle && targetPoses.dock && targetPoses.kettle
    && (currentPoses.dock.x-currentPoses.kettle.x)*(targetPoses.dock.x-targetPoses.kettle.x)<0;
  const items = rawItems.map(({ m, index, delay, baseDur }) => {
    const rightward = m.dx >= 0;
    const bankDir = Math.sign(m.dx) || 1;
    const shortHop = !m.crossCenter && m.distance < 0.85;

    let arcZ = rightward ? -0.22 : 0.24;
    let arcY = rightward ? 0.56 : 0.40;

    if (m.crossCenter) {
      const baseY = Math.max(m.from.y, m.to.y);
      const span = Math.abs(m.from.x) + Math.abs(m.to.x);
      const frac = span > 1e-4 ? clamp01(Math.abs(m.from.x) / span) : 0.5;
      const uCross = 0.14 + 0.64 * frac;
      const crossLift = Math.max(0.62, flightLiftEnvelope(uCross, true));
      const targetClearY = DRIPPER_CLEARANCE_Y + (rightward ? 0.14 : 0.02);
      const needed = (targetClearY - baseY) / crossLift;
      arcY = Math.max(arcY, needed);
      arcZ = rightward ? -0.20 : 0.28;
    } else if (shortHop) {
      arcY = 0.29;
      arcZ *= 0.58;
    }

    // Get the long edges into separate depth lanes before exchanging X lanes.
    const passRack = swapPailAndRack && (m.id === 'pail' || m.id === 'rack');
    if (passRack) arcZ = m.id === 'pail' ? .49 : -.49;
    const passKettle = swapDockAndKettle && (m.id === 'kettle' || m.id === 'dock');
    if (passKettle) arcZ = m.id === 'dock' ? .66 : -.35;
    const staggerLift = (index % 3) * 0.045;
    const reachScale = clamp01(m.distance / 1.6) * 0.55 + 0.45;
    const paperTransition = m.id === 'paper' && m.from.mount !== m.to.mount
      ? (m.to.mount === 'dripper' ? 'unfold' : 'fold')
      : null;

    return {
      id: m.id,
      from: m.from,
      to: m.to,
      delay: leadIn + delay * timeScale,
      duration: baseDur * timeScale,
      arcY: arcY + staggerLift,
      arcZ, separateBeforeCrossing: passRack || passKettle,
      bankDir,
      pivotY: PIVOT_HEIGHT[m.id] ?? 0.24,
      overshootX: fast ? 0.01 : (shortHop ? 0.020 : 0.036) * reachScale,
      liftPitch:  3.2 * reachScale * DEG,
      bankPitch: -4.2 * reachScale * DEG,
      brakePitch: 3.4 * reachScale * DEG,
      bankRoll:   9.5 * reachScale * DEG,
      brakeRoll:  4.5 * reachScale * DEG,
      bankYaw:   (m.crossCenter ? 22.0 : 15.0) * reachScale * DEG,
      crossCenter: m.crossCenter,
      paperTransition,
    };
  });

  const duration = Math.max(GEAR_CIRCLE_SECONDS / gestureRate, ...items.map(it => it.delay + it.duration));
  const staticPoses = {};
  const activeSet = new Set([...items.map(it => it.id), ...riderIds]);
  for (const id of UTENSIL_IDS) {
    if (!activeSet.has(id) && targetPoses[id]) {
      staticPoses[id] = { ...targetPoses[id] };
    }
  }

  return {
    empty: false,
    speed,
    gestureRate,
    leadIn,
    duration,
    items,
    riders,
    staticPoses,
    fromContents,
    toContents,
  };
}

/**
 * Sample every utensil's poised 3D pose, rigid riders, paper fold morph, content blend, and Bearista gaze.
 */
export function sampleFlight(plan, elapsed) {
  const t = Math.max(0, Math.min(plan.duration, Number.isFinite(elapsed) ? elapsed : 0));
  const poses = {};
  for (const [id, pose] of Object.entries(plan.staticPoses)) {
    poses[id] = { ...pose };
  }

  let paperMorph = null; // null | { half, open, seated, dry }
  let focusX = 0, focusY = 0.72, focusZ = 0, activeWeight = 0;

  for (const item of plan.items) {
    const u = clamp01((t - item.delay) / item.duration);
    const dir = item.bankDir;

    // Clean, understated 4-beat cadence (lift -> glide & bank -> gentle brake -> feather settle).
    const travel = beat(u, 0.14, 0.78);
    const liftLead = beat(u, 0.02, 0.24) - beat(u, 0.28, 0.50);
    const bank = beat(u, 0.16, 0.50) - beat(u, 0.56, 0.82);
    const brake = beat(u, 0.68, 0.84) - beat(u, 0.85, 0.98);

    const lift = flightLiftEnvelope(u, item.crossCenter);
    const zArc = item.separateBeforeCrossing
      ? beat(u, .025, .25) - beat(u, .70, .96)
      : beat(u, .12, .48) - beat(u, .56, .92);

    let x = lerp(item.from.x, item.to.x, travel) + item.overshootX * dir * brake;
    let y = lerp(item.from.y, item.to.y, travel) + item.arcY * lift;
    let z = lerp(item.from.z, item.to.z, travel) + item.arcZ * zArc;

    const deltaPitch = item.liftPitch * liftLead + item.bankPitch * bank + item.brakePitch * brake;
    const deltaRoll  = dir * (-item.bankRoll * bank + item.brakeRoll * brake);
    const deltaYaw   = dir * (item.bankYaw * bank);

    const yawDelta = shortestAngleDelta(item.from.yaw, item.to.yaw);
    const yaw   = item.from.yaw   + yawDelta * travel + deltaYaw;
    const pitch = lerp(item.from.pitch, item.to.pitch, travel) + deltaPitch;
    const roll  = lerp(item.from.roll,  item.to.roll,  travel) + deltaRoll;

    // Pivot mid-air tilt smoothly around center of mass (vanishes cleanly to 0 at u=0 and u=1).
    const h = item.pivotY;
    const sinR = Math.sin(deltaRoll), cosR = Math.cos(deltaRoll);
    const sinP = Math.sin(deltaPitch), cosP = Math.cos(deltaPitch);
    x -= -h * sinR;
    y += h - h * cosR * cosP;
    z -= h * cosR * sinP;

    poses[item.id] = { x, y, z, pitch, yaw, roll, mount: travel < 0.5 ? item.from.mount : item.to.mount };

    if (item.paperTransition === 'unfold') {
      const open = smootherstep((u - 0.22) / 0.52);
      paperMorph = { half: open * (1 - open) * 2, open: 0, seated: 0, dry: open };
    } else if (item.paperTransition === 'fold') {
      const close = smootherstep((u - 0.18) / 0.52);
      paperMorph = { half: close * (1 - close) * 2, open: 0, seated: 0, dry: 1 - close };
    }

    if (lift > 0.02) {
      focusX += x * lift;
      focusY += (y + h) * lift;
      focusZ += z * lift;
      activeWeight += lift;
    }
  }

  // Update rigid passengers (e.g. folded paper inside moving rack, dripper on dock, paper in dripper).
  for (const rider of plan.riders || []) {
    const parentPose = poses[rider.parentId];
    if (parentPose) {
      poses[rider.id] = t >= plan.duration - 1e-6
        ? { ...rider.to }
        : applyRigidBinding(parentPose, rider.binding);
    }
  }

  const clearBlend = plan.duration > 0 ? smootherstep((t - plan.leadIn) / Math.min(0.28, plan.duration * 0.32)) : 1;
  const arriveWindow = Math.min(0.34, plan.duration * 0.32);
  const arriveBlend = plan.duration > 0
    ? smootherstep((t - (plan.duration - arriveWindow)) / Math.max(0.05, arriveWindow))
    : 1;

  const progress = plan.duration > 0 ? clamp01(t / plan.duration) : 1;
  return {
    t,
    progress,
    travelProgress: plan.duration > plan.leadIn ? clamp01((t - plan.leadIn) / (plan.duration - plan.leadIn)) : 1,
    done: t >= plan.duration - 1e-6,
    poses,
    paperMorph,
    clearBlend,
    arriveBlend,
    lookTarget: activeWeight > 0.01
      ? [focusX / activeWeight, Math.max(0.45, focusY / activeWeight), focusZ / activeWeight]
      : [0, 0.85, 0],
    gestureWeight: beat(progress, 0.0, 0.15) * (1 - beat(progress, 0.84, 1.0)),
  };
}
