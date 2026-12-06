export const GUIDANCE_DURATION = 6.6;
export const GUIDANCE_RELEASE = .55;
export const ANSWER_RELEASE = .88;
export const CONVERSATION_HANDOFF = 1.8;
export const SERVE_SECONDS = 11.14;
export const PREVIEW_DRAWDOWN_SECONDS = 5;

function ease(progress) {
  const t = Math.max(0, Math.min(1, progress));
  return t*t*(3-2*t);
}

// A spoken aside has its own clock. Allow ongoing gravity-driven transfers
// to finish, then keep the demonstration at that exact, resumable frame.
export function pausePoint(step, progress, context, paperDropWindow) {
  if (context.inspect || step === 'bloom' || context.waiting) return progress;
  if (step==='paper' && paperDropWindow && progress>=paperDropWindow.from && progress<paperDropWindow.until)
    return paperDropWindow.until;
  if (step === 'grounds' && progress > .30 && progress < .72) return .72;
  if (step === 'discard' && context.action !== 'return_dripper' && progress > .33 && progress < .66) return .66;
  if (step === 'drawdown' && (context.preview || context.phase === 'done')) {
    const wait = context.preview ? PREVIEW_DRAWDOWN_SECONDS : 0, duration = wait + SERVE_SECONDS;
    const serving = progress * duration - wait;
    if (serving > 6.05 && serving < 9.55) return (wait + 9.55) / duration;
  }
  return progress;
}

export function startTeachingPause(kind, start, stopAt, owner, held = false) {
  const conversation = kind === 'answer' || (kind === 'pause' && owner === 'listener');
  return {kind, start, holdStart:start, stopAt, owner, conversation, sustained:held && conversation,
    releaseDuration:conversation ? ANSWER_RELEASE : GUIDANCE_RELEASE, release:held ? Infinity : start + GUIDANCE_DURATION};
}

export function teachingPose(pause, now) {
  if (!pause) return null;
  const fade = Math.max(0, Math.min(1, (now - pause.release) / pause.releaseDuration));
  if (fade === 1) return null;
  let time=Math.max(0,now-pause.start);
  const mix=1-ease(fade);
  const holdStart=pause.from?.holdBlend ?? 0;
  const cameraStart=pause.from?.cameraBlend ?? 0;
  const holdBlend=(holdStart+(1-holdStart)*ease(time/.62))*mix;
  const cameraBlend=pause.conversation ? (cameraStart+(1-cameraStart)*ease(time/1.1))*mix : mix;
  // Keep the gesture's velocity on interruption, then settle as its influence
  // fades. An early release should not start the next emphatic beat.
  if (pause.conversation && fade>0) time -= pause.releaseDuration*fade**3*(1-.5*fade);
  const handoff=pause.conversation && pause.from?.conversation ? CONVERSATION_HANDOFF : .4;
  return {kind:pause.kind, time, holdTime:Math.max(0,now-pause.holdStart),
    releaseAge:now >= pause.release ? now-pause.release : undefined,
    conversation:pause.conversation, sustained:pause.sustained, holdBlend, cameraBlend,
    from:time<handoff ? pause.from : undefined, mix};
}
