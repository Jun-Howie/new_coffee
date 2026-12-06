import { limitPourFlow, samplePour } from './first-pour.js';
import { paperRinseAim } from './paper-rinse.js';

const wrap = x => x - Math.floor(x);
const turnDelta = (a, b) => wrap(b - a + .5) - .5;
const smoother = t => t * t * t * (10 + t * (-15 + 6 * t));
const motionFields = [
  'bedX', 'bedZ', 'circleRadius', 'kettleTilt', 'spoutHeight', 'flight',
  'traverse', 'spoutLift', 'wristRecovery', 'withdraw', 'stance', 'contact', 'flow', 'bedFlow',
];

function setAim(state) {
  const {u, h} = paperRinseAim(state.t);
  state.rinseU = u;
  state.rinseH = h;
}

function authored(take, time) {
  const state = samplePour(time, take === 'rinse' ? 1 : take);
  if (take === 'rinse') setAim(state);
  return state;
}

function poseSamples(state) {
  return state.loopPoseSamples ?? [{ t: state.t, bodyTime: state.bodyTime, weight: 1 }];
}

function blendMotion(state, other, mix) {
  if (mix <= 0) return;
  // Blend the sampled bone rotations at playback, rather than winding a
  // time cursor backwards through the pickup or the elbow's recovery take.
  state.loopPoseSamples = [
    ...poseSamples(state).map(p => ({...p, weight: p.weight * (1 - mix)})),
    ...poseSamples(other).map(p => ({...p, weight: p.weight * mix})),
  ].filter(p => p.weight > 0);
  state.bodyTime += (other.bodyTime - state.bodyTime) * mix;
  for (const k of motionFields) state[k] += (other[k] - state[k]) * mix;
  state.circleTurns += turnDelta(state.circleTurns, other.circleTurns) * mix;
  if (other.rinseU != null) {
    state.rinseU = wrap(state.rinseU + turnDelta(state.rinseU, other.rinseU) * mix);
    state.rinseH += (other.rinseH - state.rinseH) * mix;
  }
}

function closeCycle(state, take, {loopStart, loopEnd}) {
  const overlap = Math.min(.84, (loopEnd - loopStart) * .24);
  const remaining = loopEnd - state.t;
  if (remaining < 0 || remaining >= overlap) return;
  // The lead-in to the first frame has its exact tangent and angular speed.
  // Ease toward that motion during the last part of the measured orbit.
  const {rinseU, rinseH} = state;
  blendMotion(state, authored(take, loopStart - remaining), smoother(1 - remaining / overlap));
  // The paper trace already closes at equal UV and speed. Preserve the
  // exact material point whose fibres receive each deposit in the rinse.
  if (take === 'rinse') { state.rinseU = rinseU; state.rinseH = rinseH; }
}

function exitSource(take, window, exit, elapsed) {
  const clock = exit.sourceTime - exit.elapsed + elapsed;
  const duration = window.loopEnd - window.loopStart;
  const t = exit.sourceLoop ? window.loopStart + duration * wrap((clock - window.loopStart) / duration) : clock;
  const source = authored(take, t);
  if (exit.sourceLoop) closeCycle(source, take, window);
  const entryMix = elapsed === 0 ? (exit.enterMixAtExit ?? exit.entryMix) : exit.entryMix;
  if (exit.sourceLoop && exit.entrySourceTime != null && entryMix < 1) {
    const originalTime = exit.entrySourceTime - exit.elapsed + elapsed;
    blendMotion(source, authored(take, originalTime), 1 - entryMix);
  }
  return source;
}

// Change only the performer and the incoming stream. The lesson owns the dose,
// clock, liquid level and particles and may already have sampled them separately.
export function applyLessonPourMotion(state, take, window, context) {
  state.loopPoseSamples = null;
  state.releaseFlowLimit = undefined;
  state.motionBreathTime = context.loopMonoTime ?? state.t;
  if (take === 'rinse') setAim(state);
  const exit = context.loopExit;
  if (exit) {
    if (take === 'rinse') {
      // Stop over the same side of the cone where the teacher was pouring.
      // Moving the authored tail around the paper also keeps detached drops
      // and the carrying arm near that point until the pot is withdrawn.
      const atStop = exit.from?.rinseU != null ? exit.from : exitSource(take, window, exit, 0);
      const target = paperRinseAim(state.t - exit.elapsed);
      state.rinseU = wrap(state.rinseU + turnDelta(target.u, atStop.rinseU));
      state.rinseH += atStop.rinseH - target.h;
    }
    if (exit.mix < 1) {
      const source = exit.elapsed === 0 && exit.from ? exit.from : exitSource(take, window, exit, exit.elapsed);
      blendMotion(state, source, 1 - exit.mix);
    }
    state.releaseFlowLimit = exit.from?.flow ?? exitSource(take, window, exit, 0).flow;
    limitPourFlow(state, state.releaseFlowLimit);
  } else if (context.looping) {
    closeCycle(state, take, window);
    const entry = context.loopEntry;
    if (entry) blendMotion(state, authored(take, entry.sourceTime), 1 - entry.mix);
  }
  return state;
}

// When the button is pressed late in an authored take, enter whichever of
// the loop's measured turns is closest to the current point on the bed.
export function matchPourLoopTime(take, sourceTime, window) {
  const {loopStart, loopEnd} = window;
  if (sourceTime >= loopStart && sourceTime < loopEnd) return sourceTime;
  const query = authored(take, sourceTime);
  const score = time => {
    const s = authored(take, time);
    closeCycle(s, take, window);
    if (take === 'rinse') return turnDelta(s.rinseU, query.rinseU) ** 2 + (s.rinseH - query.rinseH) ** 2;
    return (s.bedX - query.bedX) ** 2 + (s.bedZ - query.bedZ) ** 2;
  };
  const step = (loopEnd - loopStart) / 96;
  let best = loopStart, error = score(best);
  for (let i = 1; i < 96; i++) {
    const t = loopStart + i * step, value = score(t);
    if (value < error) { best = t; error = value; }
  }
  return best;
}
