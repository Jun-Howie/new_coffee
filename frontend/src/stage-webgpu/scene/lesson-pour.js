import { carafeFootprint } from './carafe-profile.js';
import { carafeHeight, getPourDuration, getPourTiming, pourOutflow, POUR_STREAM_ONSET, samplePour } from './first-pour.js';

// Foam activity subsides after cutoff. The independent free-surface height
// is carried at the top of the pour into the lesson's drawdown step.
export const POUR_END_DRAIN = .32;
export const WAIT_END_DRAIN = .84;
const BLOOM_POOL_FILL = .35;
const DEFAULT_BLOOM_SECONDS = 30;
const BLOOM_DOSE = samplePour(getPourDuration(1), 1).waterGrams;

function partiallyWetted(bed) {
  return (bed.bedWaterGrams ?? bed.waterGrams) < BLOOM_DOSE;
}

function smooth(a, b, t) {
  const u = Math.max(0, Math.min(1, (t-a)/(b-a)));
  return u*u*(3-2*u);
}

// Only water that has landed can connect the first puddles across the bed.
export function firstPoolSpread(landedGrams) {
  return smooth(.44, 1, landedGrams / BLOOM_DOSE);
}

export function pourTake(round, rounds = 3) {
  if (round <= 1) return 1;
  return round >= rounds ? 3 : 2;
}

function referenceCarafeMl(round, take) {
  return take === 1 ? 0 : getPourTiming(take).receivedBefore + 72 * (round - take);
}

export function remainingBloomFilm(fill, startFill = 0, startMix = 1) {
  const fadeStart = Math.max(.32, startFill);
  return startMix * (1 - smooth(fadeStart, Math.max(.72, fadeStart + .01), fill));
}

// The recipe selects an opening, zero or more middle pours, and a closing
// pour. The physical reference takes retain their kettle path and discharge.
export function sampleLessonPour(progress, round = 1, rounds = 3, state = {}, startingBed, bloomSeconds = DEFAULT_BLOOM_SECONDS, startingCarafeMl) {
  const take = pourTake(round, rounds);
  const t = progress * getPourDuration(take);
  samplePour(t, take, state);
  const timing = getPourTiming(take);
  if (take !== 1 && rounds !== 3) {
    const extraMiddlePours = round - take;
    state.carafeMillilitres += 72 * extraMiddlePours;
    state.level = carafeHeight(state.carafeMillilitres);
    state.waterGrams += 93 * extraMiddlePours;
    state.bedTime += getPourDuration(2) * extraMiddlePours;
    state.scaleSeconds += 28 * extraMiddlePours;
    // The final take in a two-pour recipe starts with the bloom's high bed.
    // Repeated middle takes start with the lower bed left by the previous one.
    const previousPond = round === 2 ? .75 : .54;
    const referencePond = take === 2 ? .75 : .54;
    state.bloom += (previousPond - referencePond) * (1 - Math.min(1, t / 2.8));
  }
  if (Number.isFinite(startingCarafeMl)) {
    const receivedThisPour = state.carafeMillilitres - referenceCarafeMl(round, take);
    state.carafeMillilitres = startingCarafeMl + receivedThisPour;
    state.carafeFilled = Math.min(1, state.carafeMillilitres / 10);
    state.level = carafeHeight(state.carafeMillilitres, carafeFootprint(state.carafeMillilitres));
  }
  const rewet = smooth(2.75, 4.65, state.t - state.flight);
  // A standalone second pour enters with the same shallow film and collapsed
  // crown as a complete bloom. Adjacent stages carry the surface actually seen.
  const prior = startingBed ?? (round === 2 ? completedBloom : null);
  // The cone widens towards the lip. Equal increments of landed water raise
  // a shallow pool faster than a deep one; the last loop sustains the peak.
  state.foamOffset = prior?.foamOffset ?? 0;
  const startFill = prior?.bedFill ?? 0;
  const dose = Math.min(1, state.filled / .94);
  const landedVolume = round === 2 ? dose + dose * dose * (1 - dose) : smooth(0, 1, dose);
  const radiusRatio = 1.6;
  const fraction = Math.min(1, (Math.cbrt(1 + (radiusRatio ** 3 - 1) * landedVolume) - 1) / (radiusRatio - 1));
  state.bedFill = round === 1 ? BLOOM_POOL_FILL * firstPoolSpread(state.roundWaterGrams) : startFill + (1 - startFill) * fraction;
  state.bedDrain = (round > 1 ? (prior?.bedDrain ?? WAIT_END_DRAIN) * (1 - rewet) : 0)
    + POUR_END_DRAIN * smooth(timing.drops.at(-1) + state.flight, timing.duration, state.t);
  state.bedBloomMix = round === 1 ? 1 : remainingBloomFilm(state.bedFill, startFill, prior?.bedBloomMix ?? 0);
  state.bedWaterGrams = state.waterGrams;
  if (round > 1 && prior) {
    const contact = POUR_STREAM_ONSET + state.flight;
    const wettingTime = Math.max(prior.bedTime, Math.min(state.t, contact)) + Math.max(0, state.t - contact);
    const bloomClockAdjustment = startingBed ? 0 : bloomSeconds - DEFAULT_BLOOM_SECONDS;
    state.bedTime = partiallyWetted(prior) ? wettingTime : prior.bedTime + bloomClockAdjustment + state.t;
    state.bloom = prior.bloom + (state.bloom - prior.bloom) * rewet;
    state.wetness = prior.wetness + (state.wetness - prior.wetness) * rewet;
    state.bedWaterGrams = prior.waterGrams + state.roundWaterGrams;
  }
  return state;
}

// A manually closed kettle still deposits the thread in flight and a short,
// diminishing tail. Integrate that tail on the original wetting timeline.
export function loopDoseTime(clock, exit) {
  if (!exit) return clock;
  const tail = .95;
  const u = Math.min(1, exit.elapsed / tail);
  return exit.startedAt + tail * (u - u**3 + .5*u**4);
}

export function sampleLoopLiquids(state, liquid, round, rounds, ctx) {
  const clock = ctx.loopMonoTime;
  state.waterTime = undefined;
  state.filterCloseOffset = 0;
  state.bloomClock = undefined;
  state.looping = false;
  if (!Number.isFinite(clock)) return;

  const take = pourTake(round, rounds);
  const timing = getPourTiming(take);
  const exit = ctx.loopExit;
  const doseTime = loopDoseTime(clock, exit);
  sampleLessonPour(Math.min(1, doseTime / timing.duration), round, rounds, liquid, ctx.startingBed, ctx.bloomSeconds, ctx.startingCarafeMl);
  for (const key of ['filled', 'bedFill', 'bedBloomMix', 'waterGrams', 'bedWaterGrams', 'roundWaterGrams', 'wetness']) {
    state[key] = liquid[key];
  }
  state.looping = ctx.looping === true;
  state.waterTime = clock;
  const extraTime = clock - Math.min(doseTime, timing.duration);
  state.scaleSeconds = liquid.scaleSeconds + extraTime;
  state.bedTime = liquid.bedTime + (partiallyWetted(liquid) ? 0 : extraTime);
  state.bloomClock = state.bedTime;
  // Once the recipe dose is reached, water still transports foam during the
  // repeated gesture. Keep that travel separate from the measured dose.
  const excess = Math.max(0, doseTime - timing.streamBreak);
  const rampTime = Math.min(1, excess);
  state.foamOffset = liquid.foamOffset + 6 * (excess - rampTime + .5*rampTime*rampTime);

  const from = exit?.from;
  const fullBloom = take === 1 ? smooth(.025, .62, liquid.filled) : smooth(2.8, 6.8, doseTime);
  state.bloom = Math.max(liquid.bloom, fullBloom);
  state.bedDrain = liquid.bedDrain - POUR_END_DRAIN * smooth(timing.drops.at(-1) + liquid.flight, timing.duration, liquid.t);
  state.carafeMillilitres = liquid.carafeMillilitres;
  if (exit) {
    // Translate the outflow and its ripple history together when the pose
    // cuts straight to the authored wrist recovery.
    state.filterCloseOffset = clock - state.t;
    if (from) {
      const settle = smooth(timing.drops.at(-1) + state.flight, timing.duration, state.t);
      const tailBloom = take === 1 ? .75 : timing.pondAfter;
      state.bloom += (Math.min(state.bloom, tailBloom) - state.bloom) * settle;
      state.bedDrain = from.bedDrain + (POUR_END_DRAIN - from.bedDrain) * settle;
      const before = ctx.startingCarafeMl ?? referenceCarafeMl(round, take);
      const capacity = take === 1 ? 10 : timing.receivedDuring;
      const received = Math.max(from.carafeMillilitres, before + capacity * liquid.filled);
      const remaining = exit.elapsed + timing.duration - state.t;
      const drain = smooth(0, Math.max(.01, remaining), exit.elapsed);
      state.carafeMillilitres = from.carafeMillilitres + (received - from.carafeMillilitres) * drain;
    }
  }
  state.carafeFilled = Math.min(1, state.carafeMillilitres / 10);
  state.level = carafeHeight(state.carafeMillilitres, carafeFootprint(state.carafeMillilitres));
  state.outflow = pourOutflow(clock, take, state.filterCloseOffset, state.looping);
}

export function recedeBed(state, prior, seconds, recession, step) {
  const start = prior ?? state;
  // A bloom still holds liquid between the swollen grounds. Only a fraction
  // of the film that actually formed can remain after an interrupted pour.
  const retained = step === 'bloom' ? .72 : 0;
  state.bedFill = (start.bedFill ?? 0) * (1 - (1 - retained) * recession);
  const final = step === 'drawdown';
  state.bedDrain = start.bedDrain + ((final ? 1 : WAIT_END_DRAIN) - start.bedDrain) * recession;
  state.bedTime = start.bedTime + (partiallyWetted(start) ? 0 : seconds);
  state.bloom = start.bloom * (1 - (final ? .55 : .47) * recession);
  state.wetness = start.wetness;
  state.bedWaterGrams = start.bedWaterGrams ?? start.waterGrams;
  state.bedBloomMix = start.bedBloomMix;
  state.foamOffset = start.foamOffset ?? 0;
  state.bedFlow = 0;
  return state;
}

// Static frames and stage changes carry only the surface state. Liquid in
// the carafe and the kettle's motion still use their own clocks and doses.
export function restingBed({round, bedTime, bedBloomMix, bloom, wetness, bedDrain, bedFill, waterGrams, bedWaterGrams, foamOffset = 0}) {
  return {round, bedTime, bedBloomMix, bloom, wetness, bedDrain, bedFill, waterGrams: bedWaterGrams ?? waterGrams, ...(foamOffset ? { foamOffset } : {})};
}

const completedBloom = restingBed(recedeBed(sampleLessonPour(1), null, DEFAULT_BLOOM_SECONDS, 1, 'bloom'));
