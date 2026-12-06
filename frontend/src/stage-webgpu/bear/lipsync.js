// The RTC client owns playback and its MediaStreamTrack. This graph only reads
// the teacher's voice; a zero-gain output keeps the analyser active on WebKit.
export function createLipsync(setMouth) {
  let track = null;
  let context = null, source = null, analyser = null, silent = null;
  let speaking = false, opening = 0;
  const samples = new Float32Array(512);

  function closeMouth() {
    opening = 0;
    setMouth(0);
  }
  function disconnect() {
    track?.removeEventListener('ended', disconnect);
    track = null;
    source?.disconnect();
    analyser?.disconnect();
    silent?.disconnect();
    if (context && context.state !== 'closed') void context.close().catch(() => {});
    context = source = analyser = silent = null;
    closeMouth();
  }
  function setTrack(next) {
    const live = next?.kind === 'audio' && next.readyState !== 'ended' ? next : null;
    if (live === track) return;
    disconnect();
    if (!live) return;
    try {
      track = live;
      track.addEventListener('ended', disconnect);
      context = new AudioContext();
      source = context.createMediaStreamSource(new MediaStream([track]));
      analyser = context.createAnalyser();
      analyser.fftSize = samples.length;
      silent = context.createGain();
      silent.gain.value = 0;
      source.connect(analyser).connect(silent).connect(context.destination);
      void context.resume().catch(() => {});
    } catch {
      disconnect();
    }
  }
  return {
    setTrack,
    setSpeaking(active) {
      speaking = Boolean(active);
      if (!speaking) closeMouth();
    },
    update(deltaSeconds) {
      if (!speaking || !track) return false;
      if (context.state !== 'running') return true;
      analyser.getFloatTimeDomainData(samples);
      let energy = 0;
      for (const sample of samples) energy += sample * sample;
      const rms = Math.sqrt(energy / samples.length);
      const target = Math.min(1, Math.max(0, (rms - .008) * 9));
      const response = target > opening ? 28 : 14;
      opening += (target - opening) * (1 - Math.exp(-response * deltaSeconds));
      setMouth(opening);
      return true;
    },
    dispose: disconnect,
  };
}
