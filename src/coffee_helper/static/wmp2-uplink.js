/** Browser-native WMP2 uplink for Lizi Omni.
 *
 * Control and assistant downlink events remain JSON.  Only microphone/AEC
 * reference and camera media use the binary WMP2 wire format.
 */

export const WMP2_HEADER_BYTES = 28;
export const APR1_HEADER_BYTES = 11;
export const AUDIO_SAMPLE_RATE = 16000;
export const AUDIO_FRAME_SAMPLES = 320;
export const AUDIO_FRAME_MS = 20;

const STREAM_IDS = Object.freeze({'audio.mic': 1, video: 2, 'audio.pair': 3});
const CODEC_IDS = Object.freeze({opus: 1, h264: 2});
const REF_PRESENT = 1;
const REF_SILENCE = 2;
const H264_CODECS = ['avc1.42001f', 'avc1.42e01f', 'avc1.4d001f', 'avc1.64001f',
  'avc1.42001E', 'avc1.42E01E', 'avc1.4D401E', 'avc1.64001F'];

const asBytes = value => value instanceof Uint8Array
  ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  : value instanceof ArrayBuffer
    ? new Uint8Array(value)
    : ArrayBuffer.isView(value)
      ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      : null;

function integer(value, min, max, name) {
  if (!Number.isInteger(value) || value < min || value > max)
    throw new RangeError(`${name} out of range`);
}

function magic(target, text) {
  for (let index = 0; index < text.length; index++) target[index] = text.charCodeAt(index);
}

export function wallNow() {
  return (globalThis.performance?.timeOrigin ?? Date.now() - (globalThis.performance?.now?.() ?? 0))
    + (globalThis.performance?.now?.() ?? 0);
}

/** Maintains the service wall-clock offset used by WMP2 capture timestamps. */
export class Wmp2Clock {
  constructor({send, onReady = () => {}, onError = () => {}, now = wallNow,
    intervalMs = 30000, timeoutMs = 2000, sampleCount = 5, sampleSpacingMs = 30}) {
    if (typeof send !== 'function') throw new TypeError('WMP2 clock send is required');
    Object.assign(this, {send, onReady, onError, now, intervalMs, timeoutMs,
      sampleCount, sampleSpacingMs});
    this.offset = null; this.lastRtt = null; this.pending = new Set(); this.best = null; this.closed = false;
  }
  start() {
    if (this.closed || this.interval) return;
    this.round();
    this.interval = setInterval(() => this.round(), this.intervalMs);
  }
  round() {
    if (this.closed) return;
    clearTimeout(this.timeout);
    this.pending.clear(); this.best = null;
    const generation = (this.generation || 0) + 1;
    this.generation = generation; this.remainingSends = this.sampleCount;
    this.sendNext(generation);
  }
  sendNext(generation = this.generation) {
    if (this.closed || generation !== this.generation || this.remainingSends <= 0) return;
    let sent = Math.round(this.now());
    if (Number.isSafeInteger(this.lastSent) && sent <= this.lastSent) sent = this.lastSent + 1;
    this.lastSent = sent;
    this.pending.add(sent); this.remainingSends--;
    this.send({type: 'clock.sync', client_send_wall_ms: sent});
    clearTimeout(this.timeout);
    this.timeout = setTimeout(() => this.complete(), this.timeoutMs);
  }
  accept(event) {
    if (this.closed) return;
    const sent = event?.client_send_wall_ms;
    const received = event?.server_recv_wall_ms;
    const replied = event?.server_send_wall_ms;
    if (!Number.isSafeInteger(sent) || sent <= 0 || !Number.isFinite(received) || received <= 0
        || !Number.isFinite(replied) || replied < received || !this.pending.delete(sent)) return;
    const arrived = this.now();
    const sample = {
      rtt: Math.max(0, arrived - sent - Math.max(0, replied - received)),
      offset: (received - sent + replied - arrived) / 2,
    };
    if (!this.best || sample.rtt < this.best.rtt) this.best = sample;
    if (this.remainingSends) this.sendNext();
    else if (!this.pending.size) this.complete();
  }
  complete() {
    clearTimeout(this.timeout); this.timeout = null; this.pending.clear();
    if (!this.best) {
      if (this.offset === null) this.onError(new Error('WMP2 clock synchronization timed out'));
      return;
    }
    const first = this.offset === null;
    this.lastRtt = this.best.rtt;
    this.offset = first ? this.best.offset
      : this.offset + Math.max(-25, Math.min(25, this.best.offset - this.offset));
    if (first) this.onReady(this.offset);
  }
  close() {
    this.closed = true; clearInterval(this.interval); clearTimeout(this.timeout);
    this.interval = this.timeout = null; this.pending.clear();
  }
}

export function packWmp2Packet(header, payload) {
  const bytes = asBytes(payload);
  if (!bytes?.byteLength) throw new Error('WMP2 payload must not be empty');
  const stream = STREAM_IDS[header.stream], codec = CODEC_IDS[header.codec];
  if (!stream || !codec) throw new Error('Unsupported WMP2 stream or codec');
  integer(header.seq, 0, 0xffffffff, 'seq');
  integer(header.mediaTimestampMs, 0, 0xffffffff, 'mediaTimestampMs');
  integer(header.deadlineOffsetMs, 0, 0xffff, 'deadlineOffsetMs');
  if (!Number.isFinite(header.captureServerWallMs) || header.captureServerWallMs <= 0)
    throw new RangeError('captureServerWallMs must be positive');
  if (!Number.isFinite(header.durationMs) || header.durationMs <= 0)
    throw new RangeError('durationMs must be positive');
  const result = new Uint8Array(WMP2_HEADER_BYTES + bytes.byteLength);
  magic(result, 'WMP2');
  const view = new DataView(result.buffer);
  view.setUint8(4, stream); view.setUint8(5, codec);
  view.setUint32(6, header.seq, false);
  view.setFloat64(10, header.captureServerWallMs, false);
  view.setUint32(18, header.mediaTimestampMs, false);
  view.setFloat32(22, header.durationMs, false);
  view.setUint16(26, header.deadlineOffsetMs, false);
  result.set(bytes, WMP2_HEADER_BYTES);
  return result.buffer;
}

export function packApr1Payload(micPayload, refPayload = null, {
  refSilence = false, refCaptureSkewMs = 0,
} = {}) {
  const mic = asBytes(micPayload), ref = refPayload == null ? null : asBytes(refPayload);
  if (!mic?.byteLength) throw new Error('APR1 mic payload must not be empty');
  integer(mic.byteLength, 1, 0xffff, 'mic payload length');
  integer(ref?.byteLength ?? 0, 0, 0xffff, 'ref payload length');
  if (ref?.byteLength && refSilence) throw new Error('APR1 reference cannot be present and silent');
  const skew = Math.round(refCaptureSkewMs);
  integer(skew, -0x8000, 0x7fff, 'refCaptureSkewMs');
  const result = new Uint8Array(APR1_HEADER_BYTES + mic.byteLength + (ref?.byteLength ?? 0));
  magic(result, 'APR1');
  const view = new DataView(result.buffer);
  view.setUint8(4, (ref?.byteLength ? REF_PRESENT : 0) | (refSilence ? REF_SILENCE : 0));
  view.setUint16(5, mic.byteLength, false);
  view.setUint16(7, ref?.byteLength ?? 0, false);
  view.setInt16(9, skew, false);
  result.set(mic, APR1_HEADER_BYTES);
  if (ref?.byteLength) result.set(ref, APR1_HEADER_BYTES + mic.byteLength);
  return result.buffer;
}

/** Owns independent sequence numbers for each WMP2 stream. */
export class Wmp2PacketWriter {
  constructor({send, clockOffset = () => 0}) {
    if (typeof send !== 'function') throw new TypeError('WMP2 send is required');
    this.send = send; this.clockOffset = clockOffset;
    this.sequence = {'audio.pair': 0, video: 0};
    this.mediaBase = {'audio.pair': null, video: null};
  }
  packet(stream, codec, payload, timing, deadlineOffsetMs) {
    const seq = this.sequence[stream];
    if (!Number.isInteger(seq)) throw new Error('Unsupported WMP2 stream');
    this.sequence[stream] = (seq + 1) >>> 0;
    const rawMediaTimestampMs = Number(timing.mediaTimestampMs);
    if (!Number.isFinite(rawMediaTimestampMs)) throw new RangeError('mediaTimestampMs must be finite');
    let mediaTimestampMs;
    if (timing.sharedOrigin === true) {
      mediaTimestampMs = Math.max(0, Math.min(0xffffffff, Math.round(rawMediaTimestampMs)));
    } else {
      const base = this.mediaBase[stream];
      if (base === null) this.mediaBase[stream] = rawMediaTimestampMs;
      mediaTimestampMs = Math.max(0, Math.min(0xffffffff,
        Math.round(rawMediaTimestampMs - this.mediaBase[stream])));
    }
    const packet = packWmp2Packet({stream, codec, seq,
      captureServerWallMs: timing.captureWallMs + Number(this.clockOffset() || 0),
      mediaTimestampMs,
      durationMs: timing.durationMs, deadlineOffsetMs}, payload);
    this.send(packet);
    return packet;
  }
  audioPair(mic, ref, timing, options = {}) {
    return this.packet('audio.pair', 'opus', packApr1Payload(mic, ref, options), timing, 850);
  }
  video(payload, timing) {
    return this.packet('video', 'h264', payload, timing, 420);
  }
}

/** WebCodecs Opus may expose decoder priming by shifting/clamping its first PTS.
 * Delay the first packet until the second establishes the actual 20 ms cadence,
 * matching the official SDK's NativePacketTimeline behavior.
 */
export class NativePacketTimeline {
  constructor(output) {
    if (typeof output !== 'function') throw new TypeError('timeline output is required');
    this.output = output; this.first = null; this.started = false;
  }
  push(packet) {
    if (!this.started && !this.first) { this.first = packet; return; }
    if (!this.started) {
      const first = this.first;
      const delta = packet.sample - first.sample;
      if (first.sample === 0 && delta > 0 && delta < first.duration)
        first.sample = packet.sample - first.duration;
      this.first = null; this.started = true; this.output(first);
    }
    this.output(packet);
  }
  finish() {
    if (!this.first) return;
    const first = this.first;
    this.first = null; this.started = true; this.output(first);
  }
}

function audioDataInput(value, name) {
  if (value instanceof Float32Array && value.length === AUDIO_FRAME_SAMPLES)
    return {format: 'f32', data: value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)};
  if (value instanceof Int16Array && value.length === AUDIO_FRAME_SAMPLES)
    return {format: 's16', data: value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)};
  throw new TypeError(`${name} must contain 320 mono samples`);
}

export function opusPacketSamples(value, sampleRate = AUDIO_SAMPLE_RATE) {
  const bytes = asBytes(value);
  if (!bytes) throw new TypeError('Opus packet must be bytes');
  if (!bytes.length) throw new Error('Empty Opus packet');
  const toc = bytes[0];
  const frameMs = toc & 0x80 ? 2.5 * (1 << ((toc >> 3) & 3))
    : (toc & 0x60) === 0x60 ? (toc & 8 ? 20 : 10)
      : [10, 20, 40, 60][(toc >> 3) & 3];
  const code = toc & 3;
  if (code === 3 && bytes.length < 2) throw new Error('Truncated Opus frame count');
  const count = code === 0 ? 1 : code === 3 ? bytes[1] & 63 : 2;
  if (!count || count * frameMs > 120) throw new Error('Invalid Opus packet duration');
  return Math.round(sampleRate * count * frameMs / 1000);
}

async function opusConfig() {
  const Encoder = globalThis.AudioEncoder;
  if (typeof Encoder?.isConfigSupported !== 'function' || typeof globalThis.AudioData !== 'function')
    throw new Error('This browser does not support native WebCodecs Opus');
  const candidates = [
    {codec: 'opus', sampleRate: AUDIO_SAMPLE_RATE, numberOfChannels: 1,
      bitrate: 24000, opus: {format: 'opus', frameDuration: AUDIO_FRAME_MS * 1000}},
    {codec: 'opus', sampleRate: AUDIO_SAMPLE_RATE, numberOfChannels: 1,
      bitrate: 24000, opus: {frameDuration: AUDIO_FRAME_MS * 1000}},
  ];
  for (const requested of candidates) {
    const support = await Encoder.isConfigSupported(requested).catch(() => null);
    if (!support?.supported) continue;
    const config = support.config;
    if (config && ((config.codec && config.codec !== 'opus')
        || (config.numberOfChannels != null && config.numberOfChannels !== 1)))
      continue;
    return {...requested, ...(config || {}), sampleRate: AUDIO_SAMPLE_RATE, numberOfChannels: 1};
  }
  throw new Error('This browser cannot encode 16 kHz Opus');
}

/** Encodes the existing 20 ms PCM mic/reference blocks as atomic APR1 packets. */
export class Wmp2AudioUplink {
  constructor({writer, onError = () => {}, onDrop = () => {}}) {
    if (!(writer instanceof Wmp2PacketWriter)) throw new TypeError('WMP2 writer is required');
    Object.assign(this, {writer, onError, onDrop});
    this.queues = {mic: [], ref: []}; this.closed = false;
  }
  async start() {
    if (this.mic) return;
    const config = await opusConfig();
    if (this.closed) return;
    const output = channel => (chunk, metadata) => this.output(channel, chunk, metadata);
    const error = value => { if (!this.closed) this.onError(value instanceof Error ? value : new Error(String(value))); };
    try {
      this.mic = new AudioEncoder({output: output('mic'), error});
      this.ref = new AudioEncoder({output: output('ref'), error});
      this.mic.configure(config); this.ref.configure(config);
    } catch (error) {
      if (this.mic?.state !== 'closed') this.mic?.close();
      if (this.ref?.state !== 'closed') this.ref?.close();
      this.mic = this.ref = null;
      throw error;
    }
  }
  encode({mic, reference, startSample, captureWallMs = wallNow(), refCaptureSkewMs = 0}) {
    if (this.closed || !this.mic || !this.ref) throw new Error('WMP2 audio encoder is not ready');
    integer(startSample, 0, Number.MAX_SAFE_INTEGER, 'startSample');
    if (this.queues.mic.length >= 25 || this.queues.ref.length >= 25 ||
        this.mic.encodeQueueSize >= 10 || this.ref.encodeQueueSize >= 10) {
      this.onDrop('audio_encoder_queue'); return false;
    }
    const micInput = audioDataInput(mic, 'mic');
    const refInput = audioDataInput(reference, 'reference');
    const timestamp = Math.round(startSample * 1_000_000 / AUDIO_SAMPLE_RATE);
    const frame = {startSample, captureWallMs, mediaTimestampMs: startSample / 16,
      refCaptureSkewMs, mic: null, ref: null};
    const feed = (encoder, input) => {
      const data = new AudioData({format: input.format, sampleRate: AUDIO_SAMPLE_RATE,
        numberOfFrames: AUDIO_FRAME_SAMPLES, numberOfChannels: 1, timestamp, data: input.data});
      try { encoder.encode(data); } finally { data.close(); }
    };
    let micPushed = false, refPushed = false;
    try {
      this.queues.mic.push(frame); micPushed = true;
      this.queues.ref.push(frame); refPushed = true;
      feed(this.mic, micInput);
      feed(this.ref, refInput);
    } catch (error) {
      if (micPushed && this.queues.mic.at(-1) === frame) this.queues.mic.pop();
      if (refPushed && this.queues.ref.at(-1) === frame) this.queues.ref.pop();
      throw error;
    }
    return true;
  }
  output(channel, chunk, metadata) {
    if (this.closed) return;
    const decoder = metadata?.decoderConfig;
    if (decoder && ((decoder.codec != null && decoder.codec !== 'opus')
        || (decoder.numberOfChannels != null && decoder.numberOfChannels !== 1)
        || (decoder.sampleRate != null && decoder.sampleRate !== AUDIO_SAMPLE_RATE
            && decoder.sampleRate !== 48000))) {
      this.onError(new Error('Opus encoder output format differs from 16 kHz mono')); return;
    }
    const bytes = new Uint8Array(chunk.byteLength); chunk.copyTo(bytes);
    let duration;
    try { duration = opusPacketSamples(bytes); }
    catch (error) { this.onError(error); return; }
    if (duration !== AUDIO_FRAME_SAMPLES) {
      this.onError(new Error('Opus encoder returned a non-20ms frame')); return;
    }
    const frame = this.queues[channel].shift();
    if (!frame) { this.onDrop('audio_encoder_output_unmatched'); return; }
    frame[channel] = bytes;
    if (frame.mic && frame.ref) {
      this.writer.audioPair(frame.mic, frame.ref, {
        captureWallMs: frame.captureWallMs,
        mediaTimestampMs: frame.mediaTimestampMs,
        durationMs: AUDIO_FRAME_MS,
      }, {refCaptureSkewMs: frame.refCaptureSkewMs});
    }
  }
  async finish() {
    if (this.closed) return;
    await Promise.all([this.mic?.flush(), this.ref?.flush()]);
    if (this.queues.mic.length || this.queues.ref.length)
      throw new Error('Unmatched Opus mic/reference frames');
  }
  close() {
    if (this.closed) return;
    this.closed = true; this.queues.mic.length = 0; this.queues.ref.length = 0;
    if (this.mic?.state !== 'closed') this.mic?.close();
    if (this.ref?.state !== 'closed') this.ref?.close();
  }
}

function fit(sourceWidth, sourceHeight, width = 960, height = 540) {
  const scale = Math.min(1, width / sourceWidth, height / sourceHeight);
  const w = Math.max(1, Math.round(sourceWidth * scale)), h = Math.max(1, Math.round(sourceHeight * scale));
  return {x: (width - w) / 2, y: (height - h) / 2, width: w, height: h};
}

/** Captures a MediaStreamTrack as H.264 Annex-B on a fixed 960x540 canvas. */
export class Wmp2VideoUplink {
  constructor({writer, onError = () => {}, onDrop = () => {}, shouldCapture = () => true,
    maxFps = 2, warmupFps = 5, bitrateBps = 500000}) {
    if (!(writer instanceof Wmp2PacketWriter)) throw new TypeError('WMP2 writer is required');
    Object.assign(this, {writer, onError, onDrop, shouldCapture, maxFps, warmupFps, bitrateBps});
    this.pending = new Map(); this.closed = false; this.lastKey = -Infinity; this.needsKeyframe = true;
    this.warming = true; this.origin = null; this.roi = null;
  }
  currentFps() {
    return this.warming ? Math.max(this.maxFps, this.warmupFps || 5) : this.maxFps;
  }
  resetTimer() {
    clearInterval(this.timer);
    this.timer = setInterval(() => this.capture(), 1000 / this.currentFps());
  }
  setWarming(warming) {
    const next = !!warming;
    if (this.warming === next) return;
    this.warming = next;
    if (!this.closed && this.encoder) this.resetTimer();
  }
  setOrigin(originMs) {
    this.origin = Number.isFinite(originMs) ? originMs : null;
  }
  requestKeyframe() {
    this.needsKeyframe = true;
  }
  setRoi(value) {
    const next = Array.isArray(value) && value.length === 4 && value.every(Number.isFinite) ? [...value] : null;
    const same = next === this.roi || (next && this.roi && next.every((v, i) => v === this.roi[i]));
    this.roi = next;
    if (!same) this.needsKeyframe = true;
  }
  async attach(track) {
    if (this.closed) return;
    if (typeof globalThis.VideoEncoder?.isConfigSupported !== 'function' || typeof globalThis.VideoFrame !== 'function')
      throw new Error('This browser does not support native WebCodecs H.264');
    const base = {width: 960, height: 540, bitrate: this.bitrateBps,
      framerate: Math.max(this.maxFps, this.warmupFps || 5), latencyMode: 'realtime', avc: {format: 'annexb'}};
    let config;
    for (const codec of H264_CODECS) {
      const candidate = {...base, codec};
      const support = await VideoEncoder.isConfigSupported(candidate).catch(() => null);
      if (this.closed) return;
      if (support?.supported) {
        config = {...(support.config || candidate), ...base,
          codec: support.config?.codec || codec, avc: {format: 'annexb'}};
        break;
      }
    }
    if (!config) throw new Error('This browser cannot encode H.264 Annex-B');
    if (this.closed) return;
    this.video = document.createElement('video'); this.video.muted = true; this.video.playsInline = true;
    this.video.srcObject = new MediaStream([track]); await this.video.play();
    if (this.closed) return;
    this.canvas = document.createElement('canvas'); this.canvas.width = 960; this.canvas.height = 540;
    this.encoder = new VideoEncoder({output: chunk => this.output(chunk), error: error => this.onError(error)});
    this.encoder.configure(config); this.started = null;
    this.resetTimer();
  }
  capture() {
    if (this.closed || !this.shouldCapture() || this.encoder?.state !== 'configured' ||
        this.encoder.encodeQueueSize >= 2 || this.video?.readyState < 2 || !this.video.videoWidth) {
      if (this.encoder?.encodeQueueSize >= 2) this.onDrop('video_encoder_queue');
      return false;
    }
    const context = this.canvas.getContext('2d', {alpha: false});
    context.fillStyle = '#000'; context.fillRect(0, 0, 960, 540);
    const [rx, ry, rw, rh] = this.roi || [0, 0, 1, 1];
    const sw = this.video.videoWidth * rw, sh = this.video.videoHeight * rh;
    const target = fit(sw, sh);
    context.drawImage(this.video, this.video.videoWidth * rx, this.video.videoHeight * ry, sw, sh,
      target.x, target.y, target.width, target.height);
    const now = performance.now();
    const base = this.origin ?? (this.started ??= now);
    const mediaTimestampMs = Math.max(0, now - base);
    const fps = this.currentFps();
    const timestamp = Math.round(mediaTimestampMs * 1000), durationMs = 1000 / fps;
    const keyFrame = this.needsKeyframe || fps <= 1 || mediaTimestampMs - this.lastKey >= 1000;
    if (keyFrame) { this.lastKey = mediaTimestampMs; this.needsKeyframe = false; }
    this.pending.set(timestamp, {captureWallMs: wallNow(), mediaTimestampMs, durationMs,
      sharedOrigin: this.origin != null});
    const frame = new VideoFrame(this.canvas, {timestamp, duration: Math.round(durationMs * 1000)});
    try { this.encoder.encode(frame, {keyFrame}); return true; }
    catch (error) { this.needsKeyframe = true; this.pending.delete(timestamp); this.onError(error); return false; }
    finally { frame.close(); }
  }
  output(chunk) {
    if (this.closed) return;
    const timing = this.pending.get(chunk.timestamp);
    if (!timing) return;
    this.pending.delete(chunk.timestamp);
    const payload = new Uint8Array(chunk.byteLength); chunk.copyTo(payload);
    this.writer.video(payload, timing);
  }
  close() {
    if (this.closed) return;
    this.closed = true; clearInterval(this.timer); this.pending.clear();
    if (this.encoder?.state !== 'closed') this.encoder?.close();
    if (this.video) { this.video.pause(); this.video.srcObject = null; }
  }
}

