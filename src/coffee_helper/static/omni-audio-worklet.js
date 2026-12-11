/* Duplex audio on the audio thread: actual output -> reference, continuous mic. */
class DuplexAudio extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.serverInterrupts = options?.processorOptions?.serverInterrupts === true;
    this.units = new Map(); this.order = []; this.acks = new Map();
    this.active = false; this.captureSamples = 0; this.packetSize = 320;
    this.outputGain = 1;
    this.speechEnergy = 0; this.speechSamples = 0; this.speechRun = 0;
    this.noiseFloor = .002; this.cooldown = 0; this.hold = null;
    this.micPrevious = 0; this.micHighpass = 0;
    this.packetMic = new Float32Array(320); this.packetRef = new Float32Array(320); this.fill = 0;
    this.nativeIndex = 0; this.nextCapture = sampleRate / 16000 - 1;
    this.previousMic = this.previousRef = 0;
    // Anti-alias both mic and the actual rendered reference before16kHz capture.
    const count = sampleRate > 16000 ? 31 : 1;
    this.taps = new Float64Array(count); this.historyMic = new Float64Array(count);
    this.historyRef = new Float64Array(count); this.write = 0;
    const cutoff = .45 * 16000 / sampleRate;
    let sum = 0;
    for (let i = 0; i < count; i++) {
      const x = i - (count - 1) / 2;
      this.taps[i] = count === 1 ? 1 : (x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x))
        * (.5 - .5 * Math.cos(2 * Math.PI * i / (count - 1)));
      sum += this.taps[i];
    }
    for (let i = 0; i < count; i++) this.taps[i] /= sum;
    this.port.onmessage = ({data: m}) => {
      if (m.type === 'start') {
        this.active = true; this.startPending = true;
      } else if (m.type === 'outputMuted') {
        this.outputGain = m.muted ? 0 : 1;
      } else if (m.type === 'inputMuted') {
        this.inputMuted = m.muted;
      } else if (m.type === 'resume') {
        this.resume();
      } else if (m.type === 'stop') {
        this.active = false; this.flush(); this.units.clear(); this.order = [];
        this.port.postMessage({type: 'stopped'});
      } else if (m.type === 'clear') {
        const head = this.order[0];
        for (const id of this.order) {
          const u = this.units.get(id);
          if (!m.response_ids || m.response_ids.includes(u.response_id)) {
            this.units.delete(id); this.acks.delete(id);
          }
        }
        this.order = this.order.filter(id => this.units.has(id));
        if (this.hold && (!m.response_ids || m.response_ids.includes(this.hold.response_id))) this.resume();
        if (!this.units.has(head)) this.starved = false;
      } else if (m.type === 'audio') {
        let u = this.units.get(m.id);
        if (!u) {
          u = {id: m.id, response_id: m.response_id, epoch: m.epoch, rate: m.rate,
            chunks: [], received: 0, position: 0, done: false, audible: false, tailSilence: 0};
          this.units.set(m.id, u); this.order.push(m.id);
        }
        const samples = new Float32Array(m.samples);
        if (m.offset !== u.received || u.rate !== m.rate || u.done) {
          this.port.postMessage({type: 'error', message: 'Non-contiguous output audio'}); return;
        }
        const bufferedSeconds = this.order.reduce((n, id) => {
          const row = this.units.get(id); return n + (row.received - row.position) / row.rate;
        }, 0);
        if (bufferedSeconds + samples.length / m.rate > 45) {
          this.port.postMessage({type: 'error', message: 'Playback exceeds45second capacity'}); return;
        }
        u.chunks.push({offset: m.offset, samples}); u.received += samples.length;
      } else if (m.type === 'done') {
        const u = this.units.get(m.id);
        if (u) u.done = true;
      }
    };
  }
  read(u, index) {
    for (let i = 0; i < Math.min(2, u.chunks.length); i++) {
      const c = u.chunks[i], offset = index - c.offset;
      if (offset >= 0 && offset < c.samples.length) return c.samples[offset];
    }
    return undefined;
  }
  skipExcessSilence(u, contextEnd) {
    // Upstream TTS occasionally appends 2-8s of trailing silence after speech.
    // Once real speech was rendered and >= 0.28s of near-silence has played,
    // jump cleanly past buffered silence while keeping playback.ack monotonic.
    const threshold = 0.004;
    const minPause = u.rate * 0.28;
    if (!u.audible || u.tailSilence < minPause) return false;
    const start = Math.floor(u.position);
    if (start >= u.received) return false;
    let voicedAt = -1;
    for (let ci = 0; ci < u.chunks.length; ci++) {
      const c = u.chunks[ci];
      const end = c.offset + c.samples.length;
      if (end <= start) continue;
      const from = Math.max(0, start - c.offset);
      for (let i = from; i < c.samples.length; i += 8) {
        if (Math.abs(c.samples[i]) >= threshold) {
          voicedAt = c.offset + i;
          break;
        }
      }
      if (voicedAt >= 0) break;
    }
    const target = voicedAt >= 0
      ? Math.max(start, voicedAt - Math.floor(u.rate * 0.02))
      : u.received;
    if (target <= start) return false;
    u.position = target;
    if (voicedAt >= 0) u.tailSilence = 0;
    this.acks.set(u.id, {id: u.id, played_samples: Math.floor(u.position), context_end: contextEnd});
    return true;
  }
  render(contextEnd) {
    if (this.hold) return 0;
    while (this.order.length) {
      const u = this.units.get(this.order[0]);
      if (u.done && u.position >= u.received) {
        this.units.delete(u.id); this.order.shift(); this.starved = false; continue;
      }
      if (this.skipExcessSilence(u, contextEnd)) {
        if (u.done && u.position >= u.received) {
          this.units.delete(u.id); this.order.shift(); this.starved = false; continue;
        }
        if (Math.floor(u.position) >= u.received) return 0;
      }
      // Looking up the next interpolation sample must not retire the previous
      // chunk: several output frames may still use its final source sample.
      while (u.chunks.length > 1 && Math.floor(u.position) >= u.chunks[0].offset + u.chunks[0].samples.length) u.chunks.shift();
      const index = Math.floor(u.position), first = this.read(u, index);
      if (first === undefined) {
        if (u.audible && u.tailSilence >= u.rate * 0.28) return 0;
        return this.underflow(u, contextEnd);
      }
      let second = this.read(u, index + 1);
      if (second === undefined && !u.done) {
        if (u.audible && u.tailSilence >= u.rate * 0.28) return 0;
        return this.underflow(u, contextEnd);
      }
      if (second === undefined) second = first;
      if (this.starved) {
        this.port.postMessage({type: 'playback.resumed', id: u.id, context_time: contextEnd}); this.starved = false;
      }
      const value = first + (second - first) * (u.position - index);
      const step = u.rate / sampleRate;
      u.position = Math.min(u.position + step, u.received);
      if (Math.abs(value) >= .00316) {
        u.audible = true;
        u.tailSilence = 0;
      } else if (u.audible) {
        u.tailSilence += step;
      }
      this.acks.set(u.id, {id: u.id, played_samples: Math.floor(u.position), context_end: contextEnd});
      return value;
    }
    return 0;
  }
  underflow(u, contextEnd) {
    if (u.audible && !this.starved) {
      this.starved = true;
      this.port.postMessage({type: 'playback.underrun', id: u.id, context_time: contextEnd});
    }
    return 0;
  }
  resume() {
    if (this.hold) this.port.postMessage({type: 'playback.hold', id: this.hold.id, held: false});
    this.hold = null; this.speechRun = 0; this.cooldown = 50;
  }
  inspectSpeech(input) {
    // High-pass energy after browser AEC rejects DC/rumble. A candidate only
    // pauses playback; speech must persist after speaker echo has decayed.
    this.micHighpass = input - this.micPrevious + .97 * this.micHighpass;
    this.micPrevious = input;
    this.speechEnergy += this.micHighpass * this.micHighpass;
    if (++this.speechSamples < sampleRate * .02) return;
    const rms = Math.sqrt(this.speechEnergy / this.speechSamples);
    this.speechEnergy = 0; this.speechSamples = 0;
    const speech = !this.inputMuted && rms > Math.max(.035, this.noiseFloor * 4);
    if (this.hold) {
      if (this.hold.confirmed) {
        this.hold.silence = speech ? 0 : (this.hold.silence || 0) + 1;
        if (!this.hold.speechEnded && this.hold.silence >= 25) {
          this.hold.speechEnded = true;
          this.port.postMessage({type: 'playback.speech_end', id: this.hold.id,
            response_id: this.hold.response_id, epoch: this.hold.epoch});
        }
        return;
      }
      this.hold.windows++;
      if (this.hold.windows <= 4) return; // 80 ms acoustic echo decay.
      this.hold.speech = speech ? this.hold.speech + 1 : 0;
      if (this.hold.speech >= 4) {
        this.hold.confirmed = true;
        this.port.postMessage({type: 'playback.interrupt', id: this.hold.id,
          response_id: this.hold.response_id, epoch: this.hold.epoch});
      } else if (this.hold.windows >= 12) this.resume();
      return;
    }
    if (this.cooldown) {this.cooldown--; return;}
    const unit = this.units.get(this.order[0]);
    if (!unit?.audible || !this.outputGain || this.starved || this.inputMuted) {
      if (!speech) this.noiseFloor = .98 * this.noiseFloor + .02 * Math.min(rms, .02);
      this.speechRun = 0; return;
    }
    this.speechRun = speech ? this.speechRun + 1 : 0;
    if (this.speechRun >= 4) {
      this.hold = {id: unit.id, response_id: unit.response_id, epoch: unit.epoch, windows: 0, speech: 0};
      this.port.postMessage({type: 'playback.hold', id: unit.id, held: true});
    }
  }
  flush() {
    if (!this.fill) return;
    const mic = this.packetMic.slice(0, this.fill), reference = this.packetRef.slice(0, this.fill);
    this.port.postMessage({type: 'capture', start_sample: this.captureSamples,
      context_end: this.captureEnd,
      mic: mic.buffer, reference: reference.buffer, acks: [...this.acks.values()]}, [mic.buffer, reference.buffer]);
    this.captureSamples += this.fill; this.fill = 0; this.acks.clear();
  }
  process(inputs, outputs) {
    const output = outputs[0][0], input = inputs[0] && inputs[0][0];
    if (this.active && this.startPending) {
      this.startPending = false;
      this.port.postMessage({type: 'started', context_start: currentFrame / sampleRate});
    }
    for (let i = 0; i < output.length; i++) {
      const value = this.active ? this.render((currentFrame + i + 1) / sampleRate) * this.outputGain : 0;
      output[i] = value;
      if (!this.active) continue;
      if (!this.serverInterrupts) this.inspectSpeech(input ? input[i] : 0);
      this.historyMic[this.write] = input ? input[i] : 0; this.historyRef[this.write] = value;
      let mic = 0, reference = 0;
      for (let k = 0; k < this.taps.length; k++) {
        const index = (this.write - k + this.taps.length) % this.taps.length;
        mic += this.taps[k] * this.historyMic[index]; reference += this.taps[k] * this.historyRef[index];
      }
      this.write = (this.write + 1) % this.taps.length;
      if (this.nativeIndex + 1e-9 >= this.nextCapture) {
        const f = Math.min(1, Math.max(0, this.nextCapture - this.nativeIndex + 1));
        this.packetMic[this.fill] = this.previousMic + f * (mic - this.previousMic);
        this.packetRef[this.fill++] = this.previousRef + f * (reference - this.previousRef);
        this.nextCapture += sampleRate / 16000;
        if (this.fill === this.packetSize) {
          this.captureEnd = (currentFrame + i + 1) / sampleRate;
          this.flush();
        }
      }
      this.previousMic = mic; this.previousRef = reference; this.nativeIndex++;
    }
    return true;
  }
}
registerProcessor('duplex-audio', DuplexAudio);
