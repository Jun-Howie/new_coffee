export class PCMResampler {
  constructor(rate) { this.ratio = rate / 16000; this.reset(); }
  reset() { this.area = 0; this.weight = 0; this.frame = []; }
  push(channels, emit) {
    if (!channels.length) return;
    for (let i = 0; i < channels[0].length; i++) {
      let sample = 0;
      for (const channel of channels) sample += channel[i] / channels.length;
      let remaining = 1;
      while (remaining > 1e-9) {
        const take = Math.min(remaining, this.ratio - this.weight);
        this.area += sample * take; this.weight += take; remaining -= take;
        if (this.weight >= this.ratio - 1e-9) {
          this.frame.push(this.area / this.ratio); this.area = 0; this.weight = 0;
          if (this.frame.length === 320) { emit(new Float32Array(this.frame)); this.frame = []; }
        }
      }
    }
  }
}

if (typeof AudioWorkletProcessor !== 'undefined') {
  class VoiceCaptureProcessor extends AudioWorkletProcessor {
    constructor() {
      super(); this.converter = new PCMResampler(sampleRate); this.enabled = false; this.epoch = 0;
      this.port.onmessage = ({data}) => {
        if (data.stop) { this.stopped = true; this.enabled = false; this.converter.reset(); return; }
        this.enabled = data.enabled; this.epoch = data.epoch; this.converter.reset();
      };
    }
    process(inputs, outputs) {
      for (const output of outputs) for (const channel of output) channel.fill(0);
      if (this.enabled) this.converter.push(inputs[0] || [], samples => {
        this.port.postMessage({samples, epoch: this.epoch}, [samples.buffer]);
      });
      return !this.stopped;
    }
  }
  registerProcessor('voice-capture', VoiceCaptureProcessor);
}
