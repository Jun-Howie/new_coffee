/**
 * 3-1-3 symmetric single-row tabletop formations and declarative target world states.
 *
 * Every utensil occupies an exclusive X lane with zero longitudinal (front-back) overlap
 * in FACE_TO_FACE_VIEW, stays continuously visible across the entire brewing workflow,
 * and preserves all baked physics/dosing/rinse/tasting coordinates.
 */
import {
  CARAFE_Y0, DRIPPER_Y0, KETTLE_REST_X, KETTLE_REST_Z, PAPER_Y0, TABLE_Y,
} from './brew-layout.js';
import { foldedPaperPose } from './paper-motion.js';
import { STAND_SEAT_HEIGHT } from './dripper-stand.js';
export { foldedPaperPose };

export const DOCK_Y0 = TABLE_Y;
export const DOCK_SEAT_OFFSET_Y = STAND_SEAT_HEIGHT;
export const DOCK_DRIPPER_Y = DOCK_Y0 + DOCK_SEAT_OFFSET_Y;
export const KETTLE_REST_YAW = 2.79;
export const RACK_WORK_YAW = -1.20;
export const PAPER_SEAT_YAW = 0.65;

export const UTENSIL_IDS = Object.freeze([
  'carafe', 'dripper', 'paper', 'kettle', 'dock', 'rack', 'pail', 'dose_cup', 'cup',
]);

export const FORMATION_IDS = Object.freeze(['A', 'B', 'C', 'D']);

export const STAGE_IDS = Object.freeze([
  'idle',
  'place_dripper',
  'place_paper',
  'rinse',
  'discard_rinse',
  'add_grounds',
  'pour',
  'bloom',
  'wait_level',
  'drawdown',
  'serve',
]);

// Canonical X-lane coordinates (stage units, 7.40 units/m).
// Left (-X, bear right hand) | Center C0 (0, 0) | Right (+X, bear left hand).
export const FORMATIONS = Object.freeze({
  // Steps 0-2: idle -> place_dripper -> place_paper
  A: Object.freeze({
    cup:      Object.freeze({ x: -3.82, y: TABLE_Y,   z:  0.00, yaw: 0 }),
    dock:     Object.freeze({ x: -2.85, y: DOCK_Y0,   z:  0.05, yaw: 0 }),
    kettle:   Object.freeze({ x: KETTLE_REST_X, y: TABLE_Y, z: KETTLE_REST_Z, yaw: KETTLE_REST_YAW }),
    carafe:   Object.freeze({ x:  0.00, y: CARAFE_Y0, z:  0.00, yaw: Math.PI }),
    dose_cup: Object.freeze({ x:  1.12, y: TABLE_Y,   z: -0.13, yaw: 0 }),
    rack:     Object.freeze({ x:  1.76, y: TABLE_Y,   z: -0.10, yaw: RACK_WORK_YAW }),
    pail:     Object.freeze({ x:  2.58, y: TABLE_Y,   z:  0.10, yaw: 0 }),
  }),
  // Steps 3-4: rinse -> discard_rinse (Flight #1: rack <-> pail swap)
  B: Object.freeze({
    cup:      Object.freeze({ x: -3.82, y: TABLE_Y,   z:  0.00, yaw: 0 }),
    dock:     Object.freeze({ x: -2.85, y: DOCK_Y0,   z:  0.05, yaw: 0 }),
    kettle:   Object.freeze({ x: KETTLE_REST_X, y: TABLE_Y, z: KETTLE_REST_Z, yaw: KETTLE_REST_YAW }),
    carafe:   Object.freeze({ x:  0.00, y: CARAFE_Y0, z:  0.00, yaw: Math.PI }),
    dose_cup: Object.freeze({ x:  1.12, y: TABLE_Y,   z: -0.13, yaw: 0 }),
    pail:     Object.freeze({ x:  1.82, y: TABLE_Y,   z:  0.25, yaw: 0 }),
    rack:     Object.freeze({ x:  2.68, y: TABLE_Y,   z: -0.05, yaw: RACK_WORK_YAW }),
  }),
  // Steps 5-8: add_grounds -> pour -> bloom -> wait_level (Flight #2: pail + rack shift right)
  C: Object.freeze({
    cup:      Object.freeze({ x: -3.82, y: TABLE_Y,   z:  0.00, yaw: 0 }),
    dock:     Object.freeze({ x: -2.85, y: DOCK_Y0,   z:  0.05, yaw: 0 }),
    kettle:   Object.freeze({ x: KETTLE_REST_X, y: TABLE_Y, z: KETTLE_REST_Z, yaw: KETTLE_REST_YAW }),
    carafe:   Object.freeze({ x:  0.00, y: CARAFE_Y0, z:  0.00, yaw: Math.PI }),
    dose_cup: Object.freeze({ x:  1.12, y: TABLE_Y,   z: -0.13, yaw: 0 }),
    pail:     Object.freeze({ x:  2.42, y: TABLE_Y,   z:  0.12, yaw: 0 }),
    rack:     Object.freeze({ x:  3.22, y: TABLE_Y,   z: -0.05, yaw: RACK_WORK_YAW }),
  }),
  // Step 9b (serve): Flight #3 moves kettle<->dock on left, dose_cup<->cup cross-table
  D: Object.freeze({
    dose_cup: Object.freeze({ x: -4.10, y: TABLE_Y,   z: -0.08, yaw: 0 }),
    kettle:   Object.freeze({ x: -3.05, y: TABLE_Y,   z: -0.04, yaw: KETTLE_REST_YAW }),
    dock:     Object.freeze({ x: -1.35, y: DOCK_Y0,   z:  0.05, yaw: 0 }),
    carafe:   Object.freeze({ x:  0.00, y: CARAFE_Y0, z:  0.00, yaw: Math.PI }),
    cup:      Object.freeze({ x:  1.36, y: TABLE_Y,   z:  0.20, yaw: 0 }),
    pail:     Object.freeze({ x:  2.42, y: TABLE_Y,   z:  0.12, yaw: 0 }),
    rack:     Object.freeze({ x:  3.22, y: TABLE_Y,   z: -0.05, yaw: RACK_WORK_YAW }),
  }),
});

// Semantic slot aliases for imperative repositionUtensils({ pail: 'R2', rack: 'R3' }).
export const LANE_SLOTS = Object.freeze({
  L3:     Object.freeze({ x: -3.82, z:  0.00 }),
  L3_out: Object.freeze({ x: -4.10, z: -0.08 }),
  L2:     Object.freeze({ x: -2.85, z:  0.05 }),
  L2_kettle: Object.freeze({ x: -3.05, z: -0.04 }),
  L1:     Object.freeze({ x: -1.61, z: -0.04 }),
  L1_dock: Object.freeze({ x: -1.35, z: 0.05 }),
  C0:     Object.freeze({ x:  0.00, z:  0.00 }),
  R1:     Object.freeze({ x:  1.12, z: -0.13 }),
  R1_cup: Object.freeze({ x:  1.36, z:  0.20 }),
  R2:     Object.freeze({ x:  1.82, z:  0.25 }),
  R2_rack: Object.freeze({ x: 1.76, z: -0.10 }),
  R2_out: Object.freeze({ x:  2.42, z:  0.12 }),
  R3:     Object.freeze({ x:  2.68, z: -0.05 }),
  R3_pail: Object.freeze({ x: 2.58, z:  0.10 }),
  R3_out: Object.freeze({ x:  3.22, z: -0.05 }),
});

export const STAGE_SPECS = Object.freeze({
  idle:          Object.freeze({ formation: 'A', lessonStep: 'idle',       defaultInset: null,         label: '准备开始' }),
  place_dripper: Object.freeze({ formation: 'A', lessonStep: 'dripper',    defaultInset: null,         label: '摆好滤杯' }),
  place_paper:   Object.freeze({ formation: 'A', lessonStep: 'paper',      defaultInset: null,         label: '放入滤纸' }),
  rinse:         Object.freeze({ formation: 'B', lessonStep: 'rinse',      defaultInset: 'paper_wall', label: '润湿滤纸' }),
  discard_rinse: Object.freeze({ formation: 'B', lessonStep: 'discard',    defaultInset: null,         label: '倒掉润纸水' }),
  add_grounds:   Object.freeze({ formation: 'C', lessonStep: 'grounds',    defaultInset: 'coffee_bed', label: '加入咖啡粉' }),
  pour:          Object.freeze({ formation: 'C', lessonStep: 'first_pour', defaultInset: 'coffee_bed', label: '正在注水' }),
  bloom:         Object.freeze({ formation: 'C', lessonStep: 'bloom',      defaultInset: 'coffee_bed', label: '等待闷蒸' }),
  wait_level:    Object.freeze({ formation: 'C', lessonStep: 'next_pour',  defaultInset: 'coffee_bed', label: '等待水面下降' }),
  drawdown:      Object.freeze({ formation: 'C', lessonStep: 'drawdown',   defaultInset: null,         label: '等待滴滤' }),
  serve:         Object.freeze({ formation: 'D', lessonStep: 'drawdown',   defaultInset: null,         label: '滴滤完成 · 出杯' }),
});

export function seatedPaperPose(dripperPose, seatOffset = null) {
  return {
    x: dripperPose.x + (seatOffset ? seatOffset.dx : 0),
    y: dripperPose.y + (seatOffset ? seatOffset.dy : (PAPER_Y0 - DRIPPER_Y0)),
    z: dripperPose.z + (seatOffset ? seatOffset.dz : 0),
    pitch: seatOffset ? seatOffset.pitch : 0,
    yaw: seatOffset ? seatOffset.yaw : PAPER_SEAT_YAW,
    roll: seatOffset ? seatOffset.roll : 0,
    mount: 'dripper',
  };
}

function estimateCarafeCoffeeMl(completedRounds, rounds = 3) {
  const done = Math.max(0, Math.min(completedRounds, rounds));
  if (done <= 0) return 0;
  if (done === 1) return 10;
  if (done < rounds) return 10 + 72 * (done - 1);
  return 10 + 72 * Math.max(0, rounds - 2) + 90;
}

/**
 * Resolve a full declarative TargetWorldState for any stage & mode ('play' | 'hold').
 *
 * - mode === 'play': returns the exact ENTRY state expected at progress = 0 of that stage's action.
 * - mode === 'hold': returns the SETTLED state after that stage's action completes.
 */
export function targetWorldState(stageId, options = {}) {
  const spec = STAGE_SPECS[stageId] ?? STAGE_SPECS.idle;
  const mode = options.mode === 'hold' ? 'hold' : 'play';
  const round = Math.max(1, Math.round(Number(options.round) || 1));
  const rounds = Math.max(2, Math.round(Number(options.rounds) || 3));
  const formation = spec.formation;
  const base = FORMATIONS[formation];

  const poses = {
    carafe:   { ...base.carafe,   pitch: 0, roll: 0, mount: 'mat' },
    kettle:   { ...base.kettle,   pitch: 0, roll: 0, mount: 'table' },
    dock:     { ...base.dock,     pitch: 0, roll: 0, mount: 'table' },
    rack:     { ...base.rack,     pitch: 0, roll: 0, mount: 'table' },
    pail:     { ...base.pail,     pitch: 0, roll: 0, mount: 'table' },
    dose_cup: { ...base.dose_cup, pitch: 0, roll: 0, mount: 'table' },
    cup:      { ...base.cup,      pitch: 0, roll: 0, mount: 'table' },
    dripper:  null,
    paper:    null,
  };

  // The side tripod catches the dripper before and after brewing. During
  // brewing the walnut foot sits directly on the carafe mouth at centre.
  const dripperOnStartDock = stageId === 'idle' || (stageId === 'place_dripper' && mode === 'play');
  const dripperOnEndDock = stageId === 'serve' && mode === 'hold';
  if (dripperOnStartDock || dripperOnEndDock) {
    poses.dripper = {
      x: poses.dock.x,
      y: poses.dock.y + DOCK_SEAT_OFFSET_Y,
      z: poses.dock.z,
      pitch: 0,
      yaw: 0,
      roll: 0,
      mount: 'dock',
    };
  } else {
    poses.dripper = {
      x: 0,
      y: DRIPPER_Y0,
      z: 0,
      pitch: 0,
      yaw: 0,
      roll: 0,
      mount: 'carafe',
    };
  }

  // Determine paper mount: folded on rack vs seated inside dripper.
  const paperOnRack = stageId === 'idle'
    || stageId === 'place_dripper'
    || (stageId === 'place_paper' && mode === 'play');
  poses.paper = paperOnRack
    ? foldedPaperPose(poses.rack)
    : seatedPaperPose(poses.dripper, options.paperSeatOffset ?? null);

  // Determine contents (wetness, grounds bed, vessel liquids).
  const contents = {
    paperWet: 0,
    grounds: 'in_cup', // 'in_cup' | 'dry_bed' | 'wet_bloom' | 'submerged' | 'spent'
    carafeMl: 0,
    carafeWater: false,
    pailMl: 0,
    tastingMl: 0,
  };

  if (options.paperWet !== undefined) {
    contents.paperWet = options.paperWet ? 1 : 0;
  } else if (stageId === 'rinse') {
    contents.paperWet = mode === 'hold' ? 1 : 0;
  } else if (['discard_rinse', 'add_grounds', 'pour', 'bloom', 'wait_level', 'drawdown', 'serve'].includes(stageId)) {
    contents.paperWet = 1;
  }

  if (stageId === 'rinse' && mode === 'hold') {
    contents.carafeMl = 43;
    contents.carafeWater = true;
  } else if (stageId === 'discard_rinse') {
    if (mode === 'play' && options.startFrom !== 'return_only' && options.carafeEmpty !== true) {
      contents.carafeMl = 43;
      contents.carafeWater = true;
    } else {
      contents.pailMl = 43;
    }
  } else if (['add_grounds', 'pour', 'bloom', 'wait_level', 'drawdown', 'serve'].includes(stageId)) {
    contents.pailMl = 43;
  }

  if (stageId === 'add_grounds') {
    contents.grounds = mode === 'hold' ? 'dry_bed' : 'in_cup';
  } else if (stageId === 'pour') {
    if (round <= 1) {
      contents.grounds = mode === 'hold' ? 'wet_bloom' : 'dry_bed';
      contents.carafeMl = mode === 'hold' ? estimateCarafeCoffeeMl(1, rounds) : 0;
    } else {
      contents.grounds = 'wet_bloom';
      contents.carafeMl = estimateCarafeCoffeeMl(mode === 'hold' ? round : round - 1, rounds);
    }
  } else if (stageId === 'bloom') {
    contents.grounds = 'wet_bloom';
    contents.carafeMl = estimateCarafeCoffeeMl(1, rounds);
  } else if (stageId === 'wait_level') {
    contents.grounds = 'submerged';
    contents.carafeMl = estimateCarafeCoffeeMl(Math.max(1, round - 1), rounds);
  } else if (stageId === 'drawdown') {
    contents.grounds = 'spent';
    contents.carafeMl = estimateCarafeCoffeeMl(rounds, rounds);
  } else if (stageId === 'serve') {
    contents.grounds = 'spent';
    const fullMl = estimateCarafeCoffeeMl(rounds, rounds);
    if (mode === 'hold') {
      const served = Math.min(58, fullMl * 0.72);
      contents.carafeMl = Math.max(0, fullMl - served);
      contents.tastingMl = served;
    } else {
      contents.carafeMl = fullMl;
    }
  }

  return {
    stageId,
    formation,
    mode,
    round,
    rounds,
    poses,
    contents,
  };
}

/**
 * Resolve imperative target overrides (formation ID or per-utensil lane/coordinate map)
 * into a complete target poses map based on the current world poses.
 */
export function resolveRepositionTargets(currentPoses, targets, { paperSeatOffset = null } = {}) {
  const next = {};
  for (const id of UTENSIL_IDS) {
    if (currentPoses[id]) next[id] = { ...currentPoses[id] };
  }

  if (typeof targets === 'string') {
    const key = targets.replace(/^formation_/i, '').toUpperCase();
    const formation = FORMATIONS[key];
    if (!formation) throw new Error(`Unknown formation: ${targets}`);
    for (const [id, slot] of Object.entries(formation)) {
      if (id === 'carafe') continue;
      next[id] = { ...next[id], ...slot, pitch: 0, roll: 0 };
    }
  } else if (targets && typeof targets === 'object') {
    for (const [id, spec] of Object.entries(targets)) {
      if (!next[id]) continue;
      if (typeof spec === 'string') {
        const lane = LANE_SLOTS[spec];
        if (!lane) throw new Error(`Unknown lane slot: ${spec}`);
        next[id] = { ...next[id], x: lane.x, z: lane.z, pitch: 0, roll: 0 };
      } else if (spec && typeof spec === 'object') {
        next[id] = {
          ...next[id],
          ...(Number.isFinite(spec.x) ? { x: spec.x } : {}),
          ...(Number.isFinite(spec.y) ? { y: spec.y } : {}),
          ...(Number.isFinite(spec.z) ? { z: spec.z } : {}),
          ...(Number.isFinite(spec.yaw) ? { yaw: spec.yaw } : {}),
          ...(spec.mount ? { mount: spec.mount } : {}),
          pitch: 0,
          roll: 0,
        };
      }
    }
  }

  // Keep mounted children synced if their parent moved without explicit child override.
  const explicitDripper = typeof targets === 'object' && targets && Object.hasOwn(targets, 'dripper');
  const explicitPaper = typeof targets === 'object' && targets && Object.hasOwn(targets, 'paper');
  if (!explicitDripper && next.dripper?.mount === 'dock' && next.dock) {
    next.dripper = { ...next.dripper, x: next.dock.x, y: next.dock.y + DOCK_SEAT_OFFSET_Y, z: next.dock.z };
  }
  if (!explicitPaper && next.paper) {
    if (next.paper.mount === 'rack' && next.rack) next.paper = foldedPaperPose(next.rack);
    else if (next.paper.mount === 'dripper' && next.dripper) next.paper = seatedPaperPose(next.dripper, paperSeatOffset);
  }
  return next;
}
