// Allow the resumed output/recording path to settle before the first syllable.
// This gate is used only for startup, not for ordinary reminders or brew timers.
export async function waitForStartupAudio(context,isCurrent,{
  settleMs=800, timeoutMs=4000,
  now=()=>performance.now(),
  sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),
}={}) {
  if(!isCurrent())return null;
  await context.resume();
  const began=now(),audioBegan=context.currentTime;
  while(isCurrent()) {
    const waited=now()-began,advanced=context.currentTime-audioBegan;
    if(context.state==='running'&&waited>=settleMs&&advanced>=.25)
      return {wait_ms:waited,audio_clock_advanced_seconds:advanced};
    if(waited>=timeoutMs)throw Error('音频输出尚未就绪，请重新启用助手。');
    await sleep(25);
  }
  return null;
}
