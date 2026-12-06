/**
 * Render the instructor's two photographic poses from the actual speech buffer.
 * Playback remains on the app's existing audio bus.
 */
export function createCoffeeAvatar(element, {
  schedule = globalThis.requestAnimationFrame,
  cancel = globalThis.cancelAnimationFrame,
  onLevel = null,
} = {}) {
  let animation = null;
  let opening = 0;
  let quiet = false;

  function render(value) {
    element.style.setProperty('--mouth-open', value.toFixed(3));
    if (typeof onLevel === 'function') onLevel(value);
  }

  function stop() {
    if (animation !== null) cancel(animation);
    animation = null;
    opening = 0;
    quiet = false;
    element.dataset.speaking = 'false';
    render(0);
  }

  function play(buffer, clock) {
    stop();
    if (!schedule || !buffer?.length || !buffer.sampleRate || typeof buffer.getChannelData !== 'function') return;
    const samples = buffer.getChannelData(0);
    const rate = buffer.sampleRate;
    const started = clock();
    element.dataset.speaking = 'true';

    function frame() {
      const sample = Math.max(0, Math.floor((clock() - started) * rate));
      if (sample >= samples.length) { stop(); return; }
      const windowSize = Math.max(1, Math.floor(rate * .028));
      const end = Math.min(samples.length, sample + windowSize);
      const stride = Math.max(1, Math.floor(windowSize / 80));
      let squared = 0;
      let count = 0;
      for (let i = sample; i < end; i += stride) {
        squared += samples[i] ** 2;
        count += 1;
      }
      const rms = Math.sqrt(squared / count);
      const target = quiet ? 0 : Math.min(1, Math.max(0, (rms - .007) * 15));
      opening += (target - opening) * (target > opening ? .72 : .52);
      render(opening);
      animation = schedule(frame);
    }

    frame();
  }

  return {
    play,
    stop,
    setQuiet(value) {
      quiet = value;
      if (quiet) { opening = 0; render(0); }
    },
  };
}
