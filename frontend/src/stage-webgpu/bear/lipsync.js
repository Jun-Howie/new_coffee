import { arkitArrayToVrmVowels } from './arkit-vowels.js';

const VOWEL_KEYS = ['aa', 'ee', 'ih', 'oh', 'ou'];
const NATIVE_STALE_SECONDS = 0.35;

function blankVowels() {
  return { aa: 0, ee: 0, ih: 0, oh: 0, ou: 0 };
}

function clamp01(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function clampVowels(input) {
  const vowels = blankVowels();
  if (!input || typeof input !== 'object') return vowels;
  for (const key of VOWEL_KEYS) vowels[key] = clamp01(input[key]);
  return vowels;
}

function copyVowels(vowels) {
  return { aa: vowels.aa, ee: vowels.ee, ih: vowels.ih, oh: vowels.oh, ou: vowels.ou };
}

function vowelEnergy(vowels) {
  return vowels.aa + vowels.ee + vowels.ih + vowels.oh + vowels.ou;
}

function isFrame52(values) {
  return (Array.isArray(values) || ArrayBuffer.isView(values)) && values.length === 52;
}

// The RTC client owns playback and its MediaStreamTrack. This graph only reads
// the teacher's voice; a zero-gain output keeps the analyser active on WebKit.
// Native ARKit-52 / five-vowel targets override RMS until they go stale.
export function createLipsync(applyMouth) {
  let track = null;
  let context = null, source = null, analyser = null, silent = null;
  let speaking = false;
  let target = null;
  let nativeAge = Infinity;
  let nativeAt = 0;
  const current = blankVowels();
  const samples = new Float32Array(512);

  function deliver(vowels) {
    for (const key of VOWEL_KEYS) current[key] = vowels[key];
    try {
      applyMouth(copyVowels(current));
    } catch {
      applyMouth(Math.min(1, Math.max(current.aa, current.ee, current.ih, current.oh, current.ou, 0)));
    }
  }

  function closeMouth() {
    deliver(blankVowels());
  }

  function markNative() {
    nativeAge = 0;
    nativeAt = performance.now();
  }

  function nativeFresh() {
    return Boolean(target)
      && nativeAge <= NATIVE_STALE_SECONDS
      && performance.now() - nativeAt <= NATIVE_STALE_SECONDS * 1000;
  }

  function clearNative() {
    target = null;
    nativeAge = Infinity;
    if (!(speaking && track)) closeMouth();
  }

  function disconnect() {
    track?.removeEventListener('ended', disconnect);
    track = null;
    source?.disconnect();
    analyser?.disconnect();
    silent?.disconnect();
    if (context && context.state !== 'closed') void context.close().catch(() => {});
    context = source = analyser = silent = null;
    if (!target) closeMouth();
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

  function approach(goal, dt, attack, release) {
    if (!(dt > 0)) return;
    for (const key of VOWEL_KEYS) {
      const rate = goal[key] > current[key] ? attack : release;
      const next = current[key] + (goal[key] - current[key]) * (1 - Math.exp(-rate * dt));
      current[key] = next < 1e-4 ? 0 : next;
    }
    deliver(current);
  }

  function rmsTarget() {
    if (!analyser || context?.state !== 'running') return null;
    analyser.getFloatTimeDomainData(samples);
    let energy = 0;
    for (const sample of samples) energy += sample * sample;
    const rms = Math.sqrt(energy / samples.length);
    return Math.min(1, Math.max(0, (rms - .008) * 9));
  }

  return {
    setTrack,
    setSpeaking(active) {
      speaking = Boolean(active);
      if (!speaking && !target) closeMouth();
    },
    setLipWeights(vowels) {
      if (vowels == null) {
        clearNative();
        return;
      }
      target = clampVowels(vowels);
      markNative();
    },
    setLipFrame52(values52) {
      if (values52 == null || !isFrame52(values52)) {
        clearNative();
        return;
      }
      target = arkitArrayToVrmVowels(values52);
      markNative();
    },
    update(deltaSeconds) {
      const elapsed = Math.max(0, Math.min(Number(deltaSeconds) || 0, 1));
      const dt = Math.min(elapsed, .2);
      const fresh = nativeFresh();
      nativeAge += elapsed;
      if (fresh) {
        approach(target, dt, 36, 20);
        return true;
      }
      if (speaking && track) {
        if (context?.state !== 'running') return true;
        const opening = rmsTarget();
        if (opening == null) return true;
        approach({ aa: opening, ee: 0, ih: 0, oh: 0, ou: 0 }, dt, 28, 14);
        return true;
      }
      if (vowelEnergy(current) <= 1e-4) return false;
      approach(blankVowels(), dt, 28, 18);
      return vowelEnergy(current) > 1e-4;
    },
    dispose: disconnect,
  };
}
