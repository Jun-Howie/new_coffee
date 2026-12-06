// The bear, the working sheet and the fallback film share a 12-second take.
// Ease from the quick rack pickup to a slower release without skipping baked poses.
export const PAPER_TAKE_SECONDS = 12;
const pickupRate = 4, seatingRate = 2;
const fastEnd = 1.5, rampEnd = 2;
const deceleration = (pickupRate - seatingRate) / (rampEnd - fastEnd);
const fastTakeEnd = pickupRate * fastEnd;
const rampTakeEnd = fastTakeEnd + (pickupRate + seatingRate) / 2 * (rampEnd - fastEnd);
export const PAPER_PLAY_SECONDS = rampEnd + (PAPER_TAKE_SECONDS - rampTakeEnd) / seatingRate;

export function paperPlaybackRate(elapsed) {
  return pickupRate - deceleration * Math.min(rampEnd - fastEnd, Math.max(0, elapsed - fastEnd));
}

export function paperTakeTime(elapsed) {
  if (elapsed <= fastEnd) return pickupRate * Math.max(0, elapsed);
  if (elapsed >= rampEnd) return Math.min(PAPER_TAKE_SECONDS, rampTakeEnd + (elapsed - rampEnd) * seatingRate);
  const u = elapsed - fastEnd;
  return fastTakeEnd + pickupRate * u - .5 * deceleration * u * u;
}

// Map a cue in the baked take back to the lesson clock, e.g. to pause on touchdown.
export function paperPlayTime(takeSeconds) {
  if (takeSeconds <= fastTakeEnd) return Math.max(0, takeSeconds) / pickupRate;
  if (takeSeconds >= rampTakeEnd) return Math.min(PAPER_PLAY_SECONDS, rampEnd + (takeSeconds - rampTakeEnd) / seatingRate);
  const rate = Math.sqrt(pickupRate ** 2 - 2 * deceleration * (takeSeconds - fastTakeEnd));
  return fastEnd + (pickupRate - rate) / deceleration;
}
