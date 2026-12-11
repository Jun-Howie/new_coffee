/** Native Lizi Omni transport behind the authenticated Coffee Helper relay. */
import { LipTimeline } from './lip-timeline.js';
import { Wmp2AudioUplink, Wmp2Clock, Wmp2PacketWriter, Wmp2VideoUplink, wallNow } from './wmp2-uplink.js';

const LEGACY_PROTOCOL = 'rt-261021-b573f6970e5d';
const AUDIO_BACKPRESSURE_BYTES = 8 * 1024;
const VIDEO_BACKPRESSURE_BYTES = 512 * 1024;
const KNOWN_HOTWORDS = new Set([
  '滤纸', '滤杯', '分享壶', '润纸水', '手冲壶', '咖啡粉', '润湿滤纸', '闷蒸',
  '这支', '第一款', '第二款', '第三款', '水洗埃塞', '日晒埃塞', '蜜处理', '柑橘绿茶', '杏子红茶',
  '水洗埃塞俄比亚', '日晒埃塞俄比亚', '邦比处理站', '基拉卡处理站',
  '平衡坚果', '蜜处理巴西', '达特拉庄园', '黄卡杜艾', '小熊',
]);

function isHotwordHallucination(text) {
  if (typeof text !== 'string') return false;
  const tokens = text.trim().split(/[，,、。；;！!？?\s]+/).filter(Boolean);
  if (tokens.length < 4) return false;
  let matched = 0;
  for (const token of tokens) {
    if (KNOWN_HOTWORDS.has(token)) matched++;
  }
  return matched >= 4 && (matched / tokens.length >= 0.75 || matched >= 6);
}

function pcm(values) {
  const bytes = new Uint8Array(values.length * 2);
  const view = new DataView(bytes.buffer);
  values.forEach((value, index) => view.setInt16(index * 2,
    Math.max(-32768, Math.min(32767, Math.round(value * 32768))), true));
  let text = '';
  for (let offset = 0; offset < bytes.length; offset += 8192)
    text += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(text);
}

export function decodePCM(value) {
  const bytes = Uint8Array.from(atob(value), char => char.charCodeAt(0));
  if (bytes.length % 2) throw Error('Invalid PCM16 payload');
  const view = new DataView(bytes.buffer);
  const samples = new Float32Array(bytes.length / 2);
  for (let index = 0; index < samples.length; index++)
    samples[index] = view.getInt16(index * 2, true) / 32768;
  return samples;
}

export class OmniClient {
  constructor(options) {
    this.options = options;
    this.listeners = new Map();
    this.units = new Map();
    this.pendingAcks = new Map();
    this.generation = 0;
    this.connected = false;
    this.closed = false;
    this.captureQueue = [];
    this.retiredResponses = new Set();
    this.captionScope = null;
    this.captionParts = [];
    this.lastVideoSentAt = null;
    this.videoRoi = null;
    this.setVideoRoi(options.videoRoi);
    this.lipTimeline = new LipTimeline();
  }
  on(name, listener) {
    const values = this.listeners.get(name) || new Set();
    values.add(listener); this.listeners.set(name, values);
    return () => values.delete(listener);
  }
  emit(name, value) {
    for (const listener of this.listeners.get(name) || []) listener(value);
  }
  send(value) {
    if (!this.socket || this.socket.readyState !== 1 || this.closed) return;
    this.socket.send(JSON.stringify(value));
  }
  sendBinary(value) {
    if (!this.socket || this.socket.readyState !== 1 || this.closed) return;
    const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    const stream = bytes[4];
    if (stream === 3 && !this.audioGateReady) return;
    if (stream === 2 && !this.videoGateReady) { this.wmp2Video?.requestKeyframe?.(); return; }
    const limit = stream === 2 ? VIDEO_BACKPRESSURE_BYTES : AUDIO_BACKPRESSURE_BYTES;
    if (this.socket.bufferedAmount + bytes.byteLength > limit) {
      if (stream === 2) this.wmp2Video?.requestKeyframe?.();
      return;
    }
    const fields = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const captureServerWallMs = fields.getFloat64(10, false);
    const deadlineOffsetMs = fields.getUint16(26, false);
    if (wallNow() + (this.clock?.offset ?? 0) > captureServerWallMs + deadlineOffsetMs) {
      if (stream === 2) this.wmp2Video?.requestKeyframe?.();
      return;
    }
    this.socket.send(value);
    if (stream === 3 && this.videoRequested && !this.videoDeferred && !this.videoEnableSent) {
      // The public protocol uses the first timed audio pair to establish the
      // media origin. Pause subsequent audio while video is prepared.
      this.videoEnableSent = true;
      this.audioGateReady = false;
      this.send({type: 'session.update', session: {video_enabled: true}});
      this.scheduleVideoWarmupFallback();
    } else if (stream === 2 && this.videoBootstrapPending && !this.videoBootstrapSent) {
      // Keep videoGateReady open so 1 Hz H.264 IDR frames continue while waiting
      // for the second readiness barrier (matching omni-web-sdk under high RTT).
      this.videoBootstrapSent = true;
      this.videoBootstrapPending = false;
      clearTimeout(this.wmp2BootstrapTimer);
      this.wmp2BootstrapTimer = null;
      this.maybeCompleteVideoStartup();
    }
  }
  fail(error) {
    if (this.closed) return;
    this.rejectConnect?.(error);
    this.emit('error', {message: error.message, recoverable: false});
    void this.disconnect();
  }
  async connect({audio, video = false, deferVideo = false}) {
    const abort = new AbortController();
    this.tokenAbort = abort;
    let tokenTask, audioTask, videoTask;
    try {
      tokenTask = this.options.tokenProvider({signal: abort.signal});
      this.track = audio;
      this.context = new AudioContext({latencyHint: 'interactive'});
      this.requireWmp2 = this.options.sessionProvider?.()?.sessionConfig?.mediaProtocol !== 'json';
      this.initialConfigUpdated = false; this.initialReady = false;
      this.wmp2Negotiated = false; this.finalReadySeen = false;
      this.clockReady = false; this.mediaStarted = false;
      this.videoRequested = !!video;
      this.videoDeferred = !!(video && deferVideo);
      this.videoEnableSent = false; this.videoUpdateSeen = false;
      this.videoBootstrapPending = false; this.videoBootstrapSent = false;
      this.videoFallbackPending = false;
      this.audioGateFallbackTimer = null;
      this.videoFeedbackAccepted = 0; this.videoFeedbackDropped = 0;
      this.audioGateReady = false;
      this.videoGateReady = !video;
      this.mediaStartup = null;
      if (this.requireWmp2) {
        this.writer = new Wmp2PacketWriter({
          send: value => this.sendBinary(value),
          clockOffset: () => this.clock?.offset ?? 0,
        });
        this.wmp2Audio = new Wmp2AudioUplink({
          writer: this.writer,
          onError: error => this.fail(error),
          onDrop: reason => this.emit('mediaDrop', {kind: 'audio', reason}),
        });
        audioTask = Promise.all([this.openAudio(audio), this.wmp2Audio.start()]);
        videoTask = video ? this.openWmp2Video(video) : null;
      } else {
        audioTask = this.openAudio(audio);
        videoTask = video ? this.openVideo(video) : null;
      }
      this.videoTask = videoTask;
      // Camera encoder negotiation does not block the authenticated socket.
      videoTask?.catch(error => this.fail(error));
      const secret = (await Promise.all([tokenTask, audioTask]))[0];
      if (this.closed) throw Error('Connection cancelled');
      const url = new URL(this.options.endpoint, location.href);
      url.pathname = url.pathname.replace(/\/$/, '') + '/omni';
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      url.searchParams.set('token', secret);
      const ready = new Promise((resolve, reject) => {
        this.resolveConnect = resolve; this.rejectConnect = reject;
      });
      this.socket = new WebSocket(url);
      this.socket.binaryType = 'arraybuffer';
      this.socket.onmessage = ({data}) => {
        try {
          if (typeof data !== 'string' || data.length > 4 * 1024 * 1024) throw Error('Invalid Omni message');
          this.handle(JSON.parse(data));
        } catch (error) { this.fail(error); }
      };
      this.socket.onerror = () => this.fail(Error('Omni connection failed'));
      this.socket.onclose = event => {
        this.rejectConnect?.(Error('Omni connection closed'));
        if (!this.closed) {
          this.emit('closed', {code: event.code, reason: event.reason});
          void this.disconnect();
        }
      };
      this.timeout = setTimeout(() => this.fail(Error('Omni readiness timeout')), 120000);
      this.ackTimer = setInterval(() => this.flushAcks(), 20);
      return await ready;
    } catch (error) {
      // close() owns worklet/camera/encoders. Do not await browser permission,
      // play(), codec-probe, or credential promises that may never settle.
      await this.disconnect();
      throw error;
    }
  }
  async openAudio(audio) {
    await this.context.resume();
    await this.context.audioWorklet.addModule(new URL('./omni-audio-worklet.js', import.meta.url));
    if (this.closed) throw Error('Connection cancelled');
    this.node = new AudioWorkletNode(this.context, 'duplex-audio', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
      processorOptions: {serverInterrupts: this.requireWmp2 === false},
    });
    this.source = this.context.createMediaStreamSource(new MediaStream([audio]));
    this.source.connect(this.node);
    this.node.port.postMessage({type: 'outputMuted', muted: !!this.outputMuted});
    this.node.connect(this.context.destination);
    this.mix = this.context.createMediaStreamDestination(); this.node.connect(this.mix);
    this.emit('lipsyncTrack', {track: this.mix.stream.getAudioTracks()[0]});
    this.node.port.onmessage = ({data}) => this.worklet(data);
  }
  async openWmp2Video(video) {
    if (video.readyState === 'ended') throw Error('摄像头连接已结束，请重新开始体验');
    this.videoTrack = video;
    this.wmp2Video = new Wmp2VideoUplink({
      writer: this.writer,
      onError: error => this.fail(error),
      // Video is intentionally lossy under pressure; audio remains mandatory.
      onDrop: () => {},
      shouldCapture: () => this.active
        && !this.closed && this.socket?.readyState === 1
        && this.videoGateReady
        && this.socket.bufferedAmount <= VIDEO_BACKPRESSURE_BYTES,
    });
    this.wmp2Video.setRoi(this.videoRoi);
    if (Number.isFinite(this.origin)) this.wmp2Video.setOrigin(this.origin);
    await this.wmp2Video.attach(video);
    if (this.closed) return;
    this.video = this.wmp2Video.video;
    if (this.active) this.wmp2Video.capture();
  }
  // The direct JSON gateway uses the same JPEG bootstrap as its live web client.
  async openVideo(video) {
    if (video.readyState === 'ended') throw Error('摄像头连接已结束，请重新开始体验');
    this.videoTrack = video;
    this.video = document.createElement('video');
    this.video.muted = true; this.video.playsInline = true;
    this.video.srcObject = new MediaStream([video]);
    await this.video.play();
    if (this.closed) throw Error('Connection cancelled');
    this.canvas = document.createElement('canvas');
    this.canvas.width = 960; this.canvas.height = 540;
    await this.preencodeBootstrap();
  }
  async previewReady() {
    const video = this.video;
    const ready = () => video.videoWidth > 0 && video.videoHeight > 0 && video.readyState >= 2;
    if (ready() || this.closed) return ready();
    await new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        video.removeEventListener?.('loadeddata', finish);
        video.removeEventListener?.('resize', finish);
        resolve();
      };
      const timer = setTimeout(finish, 300);
      video.addEventListener?.('loadeddata', finish);
      video.addEventListener?.('resize', finish);
    });
    return !this.closed && ready();
  }
  setVideoRoi(box) {
    const valid = Array.isArray(box) && box.length === 4 && box.every(Number.isFinite)
      && box[0] >= 0 && box[1] >= 0 && box[2] >= .05 && box[3] >= .05
      && box[0] + box[2] <= 1.000001 && box[1] + box[3] <= 1.000001;
    const region = valid ? [...box] : null;
    if (this.videoRoi === region || region?.every((value, index) => value === this.videoRoi?.[index])) return;
    this.videoRoi = region;
    this.wmp2Video?.setRoi(region);
    this.bootstrapJpeg = null;
  }
  async encodeJpeg() {
    const context = this.canvas.getContext('2d');
    const {videoWidth, videoHeight} = this.video;
    const [x, y, w, h] = this.videoRoi || [0, 0, 1, 1];
    const sourceWidth = Math.min(w, 1 - x) * videoWidth;
    const sourceHeight = Math.min(h, 1 - y) * videoHeight;
    const scale = Math.min(960 / sourceWidth, 540 / sourceHeight);
    const width = sourceWidth * scale, height = sourceHeight * scale;
    context.fillStyle = 'black'; context.fillRect(0, 0, 960, 540);
    const destination = [(960 - width) / 2, (540 - height) / 2, width, height];
    if (this.videoRoi) {
      context.drawImage(this.video, x * videoWidth, y * videoHeight, sourceWidth, sourceHeight, ...destination);
    } else {
      context.drawImage(this.video, ...destination);
    }
    let blob = await new Promise(resolve => this.canvas.toBlob(resolve, 'image/jpeg', .78));
    if (blob && blob.size > 120 * 1024)
      blob = await new Promise(resolve => this.canvas.toBlob(resolve, 'image/jpeg', .60));
    if (blob && blob.size > 120 * 1024)
      blob = await new Promise(resolve => this.canvas.toBlob(resolve, 'image/jpeg', .42));
    if (!blob || blob.size > 240 * 1024) throw Error('摄像头画面编码失败，请重新开始体验');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 8192)
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    return btoa(binary);
  }
  async preencodeBootstrap() {
    if (this.closed || !this.video || !this.canvas || !await this.previewReady()) return;
    try {
      const region = this.videoRoi;
      const jpeg = await this.encodeJpeg();
      if (!this.closed && region === this.videoRoi) this.bootstrapJpeg = jpeg;
    } catch (_) { /* session.updated falls back to captureVideo */ }
  }
  worklet(message) {
    if (this.closed) return;
    if (message.type === 'started') {
      const contextDeltaMs = Number.isFinite(message.context_start) && Number.isFinite(this.context?.currentTime)
        ? (message.context_start - this.context.currentTime) * 1000 : 0;
      this.origin = performance.now() + contextDeltaMs;
      this.captureWallOrigin = wallNow() + contextDeltaMs;
      this.active = true;
      if (this.requireWmp2) {
        this.wmp2Video?.setOrigin?.(this.origin);
        if (this.videoBootstrapPending && !this.videoBootstrapSent) this.tryWmp2VideoBootstrap();
        else this.wmp2Video?.capture();
      } else if (this.video) {
        this.videoTimer = setInterval(() => {void this.captureVideo();}, 1000);
        void this.captureVideo();
      }
    } else if (message.type === 'capture') {
      if (this.requireWmp2) {
        const microphone = new Float32Array(message.mic);
        const reference = new Float32Array(message.reference);
        if (microphone.length !== 320 || reference.length !== 320)
          return this.fail(Error('Invalid 20ms audio capture frame'));
        if (this.inputMuted) microphone.fill(0);
        const captureWallMs = Number.isFinite(message.context_end) && Number.isFinite(this.context?.currentTime)
          ? wallNow() + (message.context_end - this.context.currentTime) * 1000
          : this.captureWallOrigin + (message.start_sample + 320) / 16;
        try {
          this.wmp2Audio.encode({mic: microphone, reference,
            startSample: message.start_sample, captureWallMs});
        } catch (error) { return this.fail(error); }
      } else {
        const lead = this.origin + (message.start_sample + message.mic.byteLength / 4) / 16 - performance.now();
        if (lead > 200 || this.captureQueue.length >= 25) return this.fail(Error('Audio capture backlog'));
        this.captureQueue.push(message);
        if (!this.captureTimer) this.flushCapture();
      }
      for (const ack of message.acks) {
        const unit = this.units.get(ack.id);
        if (!unit) continue;
        const queue = this.pendingAcks.get(ack.id) || [];
        queue.push(ack); this.pendingAcks.set(ack.id, queue);
      }
    } else if (message.type === 'playback.hold') {
      this.playbackHeld = message.held;
      const unit = this.units.get(message.id);
      if (unit?.started) this.emit('playbackHold', {...this.playbackEvent(unit), held: message.held});
      if (message.held === true) this.emit('lipFrame', {utteranceId: null, blendshapes: null});
    } else if (message.type === 'playback.interrupt') {
      const unit = this.units.get(message.id);
      if (!unit?.started || message.epoch !== this.epoch || unit.response_id !== message.response_id) {
        this.node?.port.postMessage({type: 'resume'}); return;
      }
      if (this.pendingInterrupt) return;
      this.pendingInterrupt = {epoch: this.epoch, response_id: unit.response_id, utterance_id: message.id};
      this.interruptDeadline = performance.now() + 1800;
      this.send({type: 'coffee.playback.interrupt', epoch: this.epoch,
        response_id: unit.response_id, utterance_id: message.id});
      this.interruptTimer = setTimeout(() => this.releaseInterrupt(), 1200);
    } else if (message.type === 'playback.speech_end') {
      const pending = this.pendingInterrupt;
      if (!pending || pending.epoch !== message.epoch
          || pending.response_id !== message.response_id
          || pending.utterance_id !== message.id) return;
      clearTimeout(this.interruptTimer);
      const remaining = Math.min(Math.max(0, this.interruptDeadline - performance.now()), 250);
      if (remaining <= 0) this.releaseInterrupt();
      else this.interruptTimer = setTimeout(() => this.releaseInterrupt(), remaining);
    } else if (message.type === 'error') this.fail(Error(message.message));
  }
  cameraUploadBusy() {
    if (!this.socket || this.socket.readyState !== 1 || this.socket.bufferedAmount > 32768) return true;
    if (this.captureQueue.length <= 3) return false;
    // Packets ahead of the audio clock are deliberately held until due.
    const first = this.captureQueue[0];
    const due = this.origin + (first.start_sample + first.mic?.byteLength / 4) / 16;
    return !Number.isFinite(due) || due <= performance.now();
  }
  async captureVideo(bootstrap = false) {
    if (this.closed || !this.video || this.frameBusy || (!bootstrap && !this.active)) return;
    if (bootstrap && this.bootstrapSent) return;
    if (this.videoTrack.readyState === 'ended') {
      this.fail(Error('摄像头连接已结束，请重新开始体验')); return;
    }
    // Keep the 1 Hz camera clock during speech. A congested socket still yields to audio below.
    if (!bootstrap && this.units.size && this.lastVideoSentAt != null && performance.now() - this.lastVideoSentAt < 900) return;
    if (bootstrap && this.bootstrapJpeg) {
      if (this.cameraUploadBusy()) {
        this.retryBootstrap();
        return;
      }
      this.send({type: 'input_video_frame.append', capture_us: 0, jpeg: this.bootstrapJpeg});
      this.bootstrapSent = true;
      this.lastVideoSentAt = performance.now();
      return;
    }
    if (!this.video.videoWidth || !this.video.videoHeight || this.video.readyState < 2) {
      if (bootstrap) this.retryBootstrap();
      return;
    }
    // A few scheduled 20ms packets are normal. Backlog suppresses video, but a
    // continuously active microphone must not starve all frames after bootstrap.
    if (this.cameraUploadBusy()) {
      if (bootstrap) this.retryBootstrap();
      return;
    }
    this.frameBusy = true;
    const capture = bootstrap ? 0 : Math.max(1, Math.floor((performance.now() - this.origin) * 1000));
    try {
      const region = this.videoRoi;
      const jpeg = await this.encodeJpeg();
      if (this.closed || (!bootstrap && !this.active)) return;
      if (region !== this.videoRoi || this.cameraUploadBusy() ||
          (!bootstrap && performance.now() - this.origin - capture / 1000 > 500)) {
        if (bootstrap) this.retryBootstrap();
        return;
      }
      this.send({type: 'input_video_frame.append', capture_us: capture, jpeg});
      this.lastVideoSentAt = performance.now();
      if (bootstrap) this.bootstrapSent = true;
    } catch (error) {
      this.fail(error);
    } finally {
      this.frameBusy = false;
    }
  }
  retryBootstrap() {
    if (this.closed || this.bootstrapSent || this.bootstrapTimer) return;
    this.bootstrapRetries = (this.bootstrapRetries || 0) + 1;
    if (this.bootstrapRetries > 50) {
      this.fail(Error('无法取得摄像头首帧，请检查镜头权限后重试')); return;
    }
    this.bootstrapTimer = setTimeout(() => {
      this.bootstrapTimer = null;
      void this.captureVideo(true);
    }, 100);
  }
  flushCapture() {
    this.captureTimer = null;
    while (this.captureQueue.length && !this.closed) {
      const frame = this.captureQueue[0];
      const wait = this.origin + (frame.start_sample + frame.mic.byteLength / 4) / 16 - performance.now();
      if (wait > 0) {
        this.captureTimer = setTimeout(() => this.flushCapture(), Math.ceil(wait)); return;
      }
      this.captureQueue.shift();
      if (this.socket?.bufferedAmount > 256000) return this.fail(Error('Audio upload backlog'));
      const microphone = new Float32Array(frame.mic);
      if (this.inputMuted) microphone.fill(0);
      this.send({type: 'input_audio_buffer.append', start_sample: frame.start_sample,
        audio: pcm(microphone), playback_reference: pcm(new Float32Array(frame.reference))});
    }
  }
  playbackEvent(unit) {
    return {playbackId: unit.utterance_id, utteranceId: unit.utterance_id,
      ...(unit.coffee_turn ? {coffeeTurn: unit.coffee_turn} : {}),
      generation: unit.generation, positionMs: (unit.played || 0) / unit.rate * 1000};
  }
  flushAcks() {
    if (this.closed || !this.context) return;
    const stamp = this.context.getOutputTimestamp?.();
    const heard = stamp?.contextTime > 0 ? stamp.contextTime
      : this.context.currentTime - (this.context.baseLatency || .02) - (this.context.outputLatency || .02);
    for (const [id, queue] of this.pendingAcks) {
      const unit = this.units.get(id);
      if (!unit) {this.pendingAcks.delete(id); continue;}
      let ack;
      while (queue.length && queue[0].context_end <= heard) ack = queue.shift();
      if (!ack || ack.played_samples <= (unit.played || 0)) continue;
      unit.played = ack.played_samples;
      if (!unit.started) {
        unit.started = true;
        this.emit('audioStart', {});
        this.emit('playbackStarted', this.playbackEvent(unit));
      }
      this.send({type: 'playback.ack', epoch: this.epoch, utterance_id: id, played_samples: unit.played});
      this.emit('playbackProgress', this.playbackEvent(unit));
      const frame = this.lipTimeline.sample(id, unit.played);
      if (frame) this.emit('lipFrame', {utteranceId: id, blendshapes: frame});
      if (!queue.length) this.pendingAcks.delete(id);
    }
  }
  clear(responses) {
    if (this.pendingInterrupt && (!responses || responses.includes(this.pendingInterrupt.response_id))) {
      clearTimeout(this.interruptTimer); this.pendingInterrupt = null;
    }
    this.node?.port.postMessage({type: 'clear', response_ids: responses});
    for (const [id, unit] of this.units) {
      if (responses && !responses.includes(unit.response_id)) continue;
      if (unit.started) {
        this.emit('playbackEnded', {...this.playbackEvent(unit), reason: 'interrupted'});
        this.emit('lipFrame', {utteranceId: id, blendshapes: null});
      }
      this.units.delete(id); this.pendingAcks.delete(id);
    }
    if (!this.units.size) this.emit('audioEnd', {});
  }
  releaseInterrupt() {
    clearTimeout(this.interruptTimer); this.pendingInterrupt = null;
    this.node?.port.postMessage({type: 'resume'});
  }
  resetCaption() {
    this.captionScope = null;
    this.captionParts = [];
  }
  provisionalCaption(event) {
    const current = event.record?.current;
    const rejected = current?.rejected ?? event.rejected;
    const rawText = typeof current?.text === 'string' ? current.text : event.text;
    if (rejected === true || typeof rawText !== 'string' || !rawText) return;
    if (isHotwordHallucination(rawText)) return;
    const identity = event.source_identity;
    const epoch = identity?.epoch ?? event.epoch ?? this.epoch;
    const scope = `${epoch}:${identity?.input_revision}`;
    if (this.captionScope !== scope) {
      this.captionScope = scope;
      this.captionParts = [];
    }
    const start = current?.start_sample ?? event.start_sample;
    const end = current?.end_sample ?? event.end_sample;
    if (Number.isInteger(start) && Number.isInteger(end)) {
      const part = {start, end, text: rawText};
      let placed = false;
      const next = [];
      for (const prev of this.captionParts) {
        if (Number.isInteger(prev.start) && Number.isInteger(prev.end) && start <= prev.start && end >= prev.end) {
          if (!placed) { next.push(part); placed = true; }
        } else next.push(prev);
      }
      if (!placed) next.push(part);
      this.captionParts = next;
    } else this.captionParts = [{text: rawText}];
    const text = this.captionParts.map(part => part.text).join('').slice(0, 300);
    if (text) this.emit('userCaption', {text, provisional: true});
  }
  handle(event) {
    if (this.closed) return;
    this.emit('omniEvent', event);
    if (event.type === 'clock.sync.ack') {
      this.clock?.accept(event);
    } else if (event.type === 'coffee.video.activate') {
      this.activateDeferredVideo();
    } else if (event.type === 'coffee.playback.interrupt.result') {
      const pending = this.pendingInterrupt;
      if (!pending || ['epoch','response_id','utterance_id'].some(key => event[key] !== pending[key])) return;
      if (event.accepted) {
        this.retiredResponses.add(`${pending.epoch}:${pending.response_id}`);
        this.clear([pending.response_id]);
      } else if (event.reason === 'awaiting_native_input' || event.reason === 'awaiting_native_clear') {
        // Native input/target evidence is being resolved by the relay. Keep a
        // reversible pause, bounded from the original request (not each update).
        clearTimeout(this.interruptTimer);
        const remaining = this.interruptDeadline - performance.now();
        if (remaining <= 0) this.releaseInterrupt();
        else this.interruptTimer = setTimeout(() => this.releaseInterrupt(), remaining);
      } else this.releaseInterrupt();
    } else if (event.type === 'session.created') this.epoch = event.epoch;
    else if (event.type === 'session.updated') {
      if (this.requireWmp2) {
        const videoEnabled = event.session?.video_enabled;
        if (this.videoFallbackPending && videoEnabled === false) {
          if (event.ready === true) {
            this.clearAudioGateFallback();
            this.videoFallbackPending = false;
            this.audioGateReady = true;
            this.activateWmp2();
          }
          return;
        }
        if (!this.videoEnableSent) {
          // session.init echoes video_enabled:true before the audio-only target.
          if (videoEnabled === false || event.session?.system_prompt != null) {
            this.initialConfigUpdated = true;
          }
        } else if (videoEnabled === false) {
          this.initialConfigUpdated = true;
        } else if (this.videoRequested && videoEnabled === true) {
          this.videoUpdateSeen = true;
          if (event.ready === true) this.finalReadySeen = true;
          else this.scheduleVideoWarmupFallback();
          void Promise.resolve(this.videoTask).then(() => {
            if (this.closed || this.videoBootstrapSent) return;
            this.wmp2BootstrapRetries = 0;
            this.videoBootstrapPending = true;
            this.tryWmp2VideoBootstrap();
          }).catch(error => this.fail(error));
        }
        this.maybeStartWmp2();
        this.maybeCompleteVideoStartup();
      } else if (this.video && !this.bootstrapSent) {
        void Promise.resolve(this.videoTask).then(() => {
          if (!this.closed && !this.bootstrapSent) return this.captureVideo(true);
        }).catch(error => this.fail(error));
      }
    } else if (event.type === 'session.ready') {
      this.epoch = event.epoch ?? this.epoch;
      if (this.requireWmp2) {
        if (!this.wmp2Negotiated && event.media_protocol !== 'wmp2')
          throw Error('Omni session did not negotiate WMP2');
        if (event.media_protocol && event.media_protocol !== 'wmp2')
          throw Error('Omni session changed media protocol');
        this.wmp2Negotiated = true;
        if (!this.mediaStarted) {
          this.initialReady = true;
          this.ensureWmp2Clock();
          this.maybeStartWmp2();
        } else if (this.videoRequested && this.videoEnableSent) {
          this.finalReadySeen = true;
          this.maybeCompleteVideoStartup();
        } else if (this.videoFallbackPending) {
          this.clearAudioGateFallback();
          this.videoFallbackPending = false;
          this.audioGateReady = true;
          this.activateWmp2();
        }
      } else this.activateWmp2();
    } else if (event.type === 'response.utterance') {
      if (event.epoch != null && event.epoch !== this.epoch) return;
      if (this.retiredResponses.has(`${event.epoch ?? this.epoch}:${event.response_id}`)) return;
      if (this.pendingInterrupt && this.pendingInterrupt.epoch === (event.epoch ?? this.epoch)
          && this.pendingInterrupt.response_id !== event.response_id) {
        const staleId = this.pendingInterrupt.response_id;
        this.retiredResponses.add(`${this.pendingInterrupt.epoch}:${staleId}`);
        this.clear([staleId]);
      }
      if (this.units.size >= 64) throw Error('Omni playback queue limit');
      this.units.set(event.utterance_id, {...event, generation: this.generation, played: 0});
      this.emit('chat', [{id: event.utterance_id, role: 'assistant', content: event.text}]);
    } else if (event.type === 'response.audio.delta') {
      const unit = this.units.get(event.utterance_id);
      if (!unit || event.epoch !== this.epoch || event.response_id !== unit.response_id) return;
      unit.rate = event.sampling_rate;
      const samples = decodePCM(event.audio);
      this.node.port.postMessage({type: 'audio', id: event.utterance_id, response_id: event.response_id, epoch: event.epoch,
        offset: event.sample_offset, rate: event.sampling_rate, samples: samples.buffer}, [samples.buffer]);
    } else if (event.type === 'response.audio.done') {
      if (!this.units.has(event.utterance_id) || (event.epoch != null && event.epoch !== this.epoch)) return;
      this.node.port.postMessage({type: 'done', id: event.utterance_id});
    } else if (event.type === 'response.lip.delta') {
      this.lipTimeline.observe(event);
    } else if (event.type === 'response.lip.failed') {
      this.lipTimeline.observe(event);
      const unit = this.units.get(event.utterance_id);
      if (unit?.started) this.emit('lipFrame', {utteranceId: event.utterance_id, blendshapes: null});
    } else if (event.type === 'playback.completed') {
      this.lipTimeline.observe(event);
      const unit = this.units.get(event.utterance_id);
      if (unit) {
        if (unit.started) this.emit('lipFrame', {utteranceId: event.utterance_id, blendshapes: null});
        this.emit('playbackEnded', {...this.playbackEvent(unit), reason: 'completed'});
        this.units.delete(event.utterance_id); this.pendingAcks.delete(event.utterance_id);
        if (!this.units.size) this.emit('audioEnd', {});
      }
    } else if (event.type === 'playback.clear') {
      if (event.epoch != null && event.epoch < this.epoch) return;
      this.lipTimeline.observe(event);
      const changedEpoch = event.epoch != null && event.epoch !== this.epoch;
      const preserveCaption = !changedEpoch
        && ['task_cancelled', 'assistant_listening', 'direct_media_interrupt'].includes(event.reason);
      if (!preserveCaption) this.resetCaption();
      if (changedEpoch) this.retiredResponses.clear();
      else for (const id of event.response_ids || (event.response_id ? [event.response_id]
        : [...this.units.values()].map(unit => unit.response_id))) this.retiredResponses.add(`${this.epoch}:${id}`);
      this.epoch = event.epoch ?? this.epoch;
      if (changedEpoch) this.lipTimeline.clear();
      this.clear(changedEpoch ? null : event.response_ids || (event.response_id ? [event.response_id] : null));
      this.generation++;
    } else if (event.type === 'input_audio_transcription.updated') {
      const text = event.provisional_text ?? event.text ?? event.record?.current?.text;
      const rejected = event.rejected ?? event.record?.current?.rejected;
      if (!rejected && typeof text === 'string' && text.trim() && !isHotwordHallucination(text)) {
        this.emit('userCaption', {text: text.trim().slice(0, 300), provisional: true});
      }
    } else if (event.type === 'input_audio_transcription.finalized') {
      this.provisionalCaption(event);
    } else if (event.type === 'input_audio_transcription.committed') {
      this.resetCaption();
      const text = event.text || event.transcript || event.record?.current?.text;
      if (typeof text === 'string' && !isHotwordHallucination(text)) this.emit('chat', [{id: event.item_id || event.turn_id || event.utterance_id || event.id, role: 'user', content: text}]);
    } else if (event.type === 'chat.state') {
      const status = event.input === 'speaking' ? '正在倾听'
        : event.output === 'preparing' || event.output === 'tool' ? '思考中'
        : event.output === 'speaking' || event.output === 'queued' ? '动作中' : '待机';
      this.emit('status', {aiStatus: status, input: event.input, output: event.output});
    } else if (event.type === 'network.feedback') {
      const accepted = event.video?.accepted, dropped = event.video?.dropped;
      if (Number.isFinite(accepted)) this.videoFeedbackAccepted = accepted;
      if (Number.isFinite(dropped)) this.videoFeedbackDropped = dropped;
    } else if (event.type === 'error') {
      if (event.code != null) this.fail(Error(event.message || 'Omni error'));
      else this.emit('error', {message: event.message || 'Omni error', recoverable: true});
    }
  }
  maybeStartWmp2() {
    if (!this.initialConfigUpdated || !this.initialReady || !this.clockReady || this.mediaStartup) return;
    this.mediaStartup = this.finishWmp2Startup().catch(error => this.fail(error));
  }
  async finishWmp2Startup() {
    // First barrier: establish the shared WMP2 clock and start paired audio.
    // When video is deferred until after bean selection, start audio immediately
    // on Epoch 2 and wait for the relay's coffee.video.activate signal.
    if (this.closed) return;
    if (this.videoDeferred) {
      if (!this.mediaStarted) {
        this.mediaStarted = true;
        this.audioGateReady = true;
        this.node?.port.postMessage({type: 'start'});
      }
      this.activateWmp2();
      return;
    }
    // When RTT already exceeds the platform's 420ms video age budget, skip the
    // doomed camera warmup round-trip and activate audio immediately on Epoch 2.
    if (this.videoRequested && Number.isFinite(this.clock?.lastRtt) && this.clock.lastRtt > 650) {
      this.wmp2Video?.close();
      this.wmp2Video = null;
      this.videoRequested = false;
      this.videoBootstrapPending = false;
      this.videoGateReady = false;
      this.emit('mediaDrop', {kind: 'video', reason: 'high_rtt_audio_fallback', rttMs: Math.round(this.clock.lastRtt)});
      this.send({type: 'session.update', session: {video_enabled: false}});
      if (!this.mediaStarted) {
        this.mediaStarted = true;
        this.audioGateReady = true;
        this.node?.port.postMessage({type: 'start'});
      }
      this.activateWmp2();
      return;
    }
    if (!this.mediaStarted) {
      this.mediaStarted = true;
      this.audioGateReady = true;
      this.node?.port.postMessage({type: 'start'});
    }
    if (!this.videoRequested) this.activateWmp2();
  }
  tryWmp2VideoBootstrap() {
    if (this.closed || this.videoBootstrapSent || !this.videoBootstrapPending) return;
    this.videoGateReady = true;
    const sent = this.wmp2Video?.capture?.() === true;
    if (!sent && !this.videoBootstrapSent && !this.wmp2BootstrapTimer) {
      this.wmp2BootstrapRetries = (this.wmp2BootstrapRetries || 0) + 1;
      if (this.wmp2BootstrapRetries > 50) {
        this.fail(Error('无法取得摄像头首帧，请检查镜头权限后重试'));
        return;
      }
      this.wmp2BootstrapTimer = setTimeout(() => {
        this.wmp2BootstrapTimer = null;
        this.tryWmp2VideoBootstrap();
      }, 100);
    }
  }
  activateDeferredVideo() {
    if (this.closed || !this.videoDeferred || this.videoEnableSent || !this.videoRequested) return;
    this.videoDeferred = false;
    if (Number.isFinite(this.clock?.lastRtt) && this.clock.lastRtt > 650) {
      this.wmp2Video?.close();
      this.wmp2Video = null;
      this.videoRequested = false;
      this.videoBootstrapPending = false;
      this.videoGateReady = false;
      this.emit('mediaDrop', {kind: 'video', reason: 'high_rtt_audio_fallback', rttMs: Math.round(this.clock.lastRtt)});
      this.send({type: 'session.update', session: {video_enabled: false}});
      return;
    }
    this.videoEnableSent = true;
    this.audioGateReady = false;
    this.finalReadySeen = false;
    this.videoUpdateSeen = false;
    this.videoFeedbackAccepted = 0;
    this.videoFeedbackDropped = 0;
    this.send({type: 'session.update', session: {video_enabled: true}});
    this.scheduleVideoWarmupFallback();
  }
  scheduleVideoWarmupFallback() {
    if (this.closed || this.finalReadySeen || !this.videoRequested || this.videoWarmupFallbackTimer) return;
    this.videoWarmupFallbackTimer = setTimeout(() => {
      this.videoWarmupFallbackTimer = null;
      if (this.closed || this.finalReadySeen || !this.videoRequested) return;
      // Degrade early at 4s when session.updated has not even arrived yet, or when
      // the platform is actively dropping all video frames (deadline_expired / transport_late).
      // When session.updated arrived and frames are accepted, allow GPU visual workflow
      // warmup up to 12s total so healthy direct connections keep vision.
      if (!this.videoUpdateSeen || (this.videoFeedbackDropped > 0 && this.videoFeedbackAccepted === 0)) {
        this.fallbackToAudioOnly();
        return;
      }
      this.videoWarmupFallbackTimer = setTimeout(() => {
        this.videoWarmupFallbackTimer = null;
        this.fallbackToAudioOnly();
      }, 8000);
    }, 4000);
  }
  clearAudioGateFallback() {
    clearTimeout(this.audioGateFallbackTimer);
    this.audioGateFallbackTimer = null;
  }
  scheduleAudioGateFallback() {
    this.clearAudioGateFallback();
    if (this.closed || !this.videoFallbackPending) return;
    this.audioGateFallbackTimer = setTimeout(() => {
      this.audioGateFallbackTimer = null;
      if (this.closed || !this.videoFallbackPending) return;
      this.videoFallbackPending = false;
      this.audioGateReady = true;
      this.emit('mediaDrop', {kind: 'video', reason: 'audio_gate_timeout_recovered'});
      this.activateWmp2();
    }, 4000);
  }
  fallbackToAudioOnly() {
    if (this.closed || this.finalReadySeen || !this.videoRequested) return;
    clearTimeout(this.videoWarmupFallbackTimer);
    this.videoWarmupFallbackTimer = null;
    clearTimeout(this.wmp2BootstrapTimer);
    this.wmp2BootstrapTimer = null;
    this.wmp2Video?.close();
    this.wmp2Video = null;
    this.videoRequested = false;
    this.videoBootstrapPending = false;
    this.videoGateReady = false;
    this.audioGateReady = false;
    this.videoFallbackPending = true;
    this.emit('mediaDrop', {kind: 'video', reason: 'warmup_timeout_audio_fallback'});
    this.send({type: 'session.update', session: {video_enabled: false}});
    this.scheduleAudioGateFallback();
  }
  maybeCompleteVideoStartup() {
    if (this.closed || !this.videoRequested || !this.videoBootstrapSent || !this.finalReadySeen) return;
    clearTimeout(this.videoWarmupFallbackTimer);
    this.videoWarmupFallbackTimer = null;
    this.clearAudioGateFallback();
    this.audioGateReady = true;
    this.videoGateReady = true;
    this.wmp2Video?.setWarming?.(false);
    this.activateWmp2();
  }
  ensureWmp2Clock() {
    if (this.clock) return;
    this.clock = new Wmp2Clock({send: value => this.send(value),
      onReady: () => {
        this.clockReady = true;
        this.maybeStartWmp2();
      }, onError: error => this.fail(error)});
    this.clock.start();
  }
  activateWmp2() {
    if (this.closed || this.connected) return;
    if (!this.mediaStarted) {
      this.mediaStarted = true;
      this.node?.port.postMessage({type: 'start'});
    }
    this.connected = true; clearTimeout(this.timeout);
    this.emit('mediaState', {state: 'ready'});
    this.resolveConnect?.({protocolId: LEGACY_PROTOCOL});
  }
  getPlaybackSnapshot() {
    return {playback: [...this.units.values()].some(unit => unit.started),
      output: {suspended: this.context?.state === 'suspended', blocked: false}};
  }
  setInputMuted(muted) {
    this.inputMuted = muted;
    this.node?.port.postMessage({type: 'inputMuted', muted: !!muted});
  }
  setOutputMuted(muted) {
    this.outputMuted = muted;
    this.node?.port.postMessage({type: 'outputMuted', muted: !!muted});
  }
  async resumeMedia() {
    if (this.closed) return;
    await this.context?.resume?.();
    if (this.video?.paused) await this.video.play();
  }
  sendRawMessage() {throw Error('Native Omni speech is generated by its conversation model');}
  sendPlatformText() {throw Error('Native Omni context is owned by the server relay');}
  async disconnect() {
    if (this.closed) return;
    this.closed = true; this.connected = false;
    this.emit('lipFrame', {utteranceId: null, blendshapes: null});
    this.lipTimeline.clear();
    this.tokenAbort?.abort(); this.tokenAbort = null;
    this.clock?.close(); this.clock = null;
    this.wmp2Audio?.close(); this.wmp2Audio = null;
    this.wmp2Video?.close(); this.wmp2Video = null;
    this.bootstrapJpeg = null;
    this.lastVideoSentAt = null;
    this.rejectConnect?.(Error('Omni connection closed')); this.rejectConnect = null;
    clearTimeout(this.timeout); clearTimeout(this.captureTimer); clearInterval(this.ackTimer);
    clearTimeout(this.interruptTimer);
    clearTimeout(this.bootstrapTimer); clearTimeout(this.wmp2BootstrapTimer);
    clearTimeout(this.videoWarmupFallbackTimer); this.clearAudioGateFallback(); clearInterval(this.videoTimer);
    this.bootstrapTimer = this.wmp2BootstrapTimer = this.videoWarmupFallbackTimer = this.videoTimer = null;
    this.video?.pause?.();
    if (this.video) this.video.srcObject = null;
    this.clear(null); this.captureQueue = [];
    this.node?.port.postMessage({type: 'stop'});
    this.socket?.close(); this.source?.disconnect(); this.node?.disconnect();
    if (this.context && this.context.state !== 'closed') await this.context.close();
  }
}

export const createRealtimeClient = options => new OmniClient(options);
