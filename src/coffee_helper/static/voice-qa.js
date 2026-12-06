export const voiceVersion = value => JSON.stringify([value.session, value.phase, value.pours, value.timer_deadline ?? null]);
export const voicePriority = item => item.kind === 'voice' ? Infinity : (item.event.priority || 0);

export const VOICE_LINE_LIMIT = 4 * 1024 * 1024;
export const VOICE_TOTAL_LIMIT = 8 * 1024 * 1024;
export async function readVoiceResponse(response, {signal, onPart}) {
  const streaming = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() === 'application/x-ndjson';
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', {fatal: true});
  let total = 0, lineBytes = 0, text = '', index = 0, final = false, complete = false;
  const check = () => { if (signal.aborted) throw new DOMException('Aborted', 'AbortError'); };
  const cancel = () => { void reader.cancel().catch(() => {}); };
  const part = line => {
    check();
    const value = JSON.parse(line);
    if (value?.type === 'error' && Number.isInteger(value.status)) {
      const error = Error('语音请求失败'); error.status = value.status;
      if (typeof value.message === 'string') error.detail = value.message;
      throw error;
    }
    if (value?.type !== 'audio' || value.index !== index || index > 1 || final ||
        typeof value.final !== 'boolean' || (index === 1 && !value.final) ||
        typeof value.question !== 'string' || typeof value.answer !== 'string' ||
        !value.context || typeof value.context !== 'object' ||
        typeof value.audio_b64 !== 'string' || !value.audio_b64.length ||
        value.audio_b64.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value.audio_b64))
      throw Error('无效的语音分段');
    index++; final = value.final; onPart(value);
  };
  signal.addEventListener('abort', cancel, {once: true});
  try {
    check();
    while (true) {
      const {value, done} = await reader.read(); check();
      if (done) break;
      total += value.byteLength;
      if (total > VOICE_TOTAL_LIMIT) throw Error('语音响应过大');
      let start = 0;
      for (let end = 0; end <= value.length; end++) {
        if (end !== value.length && (!streaming || value[end] !== 10)) continue;
        lineBytes += end - start;
        if (lineBytes > VOICE_LINE_LIMIT) throw Error('语音分段过大');
        text += decoder.decode(value.subarray(start, end), {stream: true});
        if (end < value.length) {
          text += decoder.decode(); part(text); text = ''; lineBytes = 0;
        }
        start = end + 1;
      }
    }
    text += decoder.decode();
    if (streaming) {
      if (text.length) part(text);
      if (!final) throw Error('语音响应不完整');
      complete = true; return {streamed: true};
    }
    const reply = JSON.parse(text); complete = true; return reply;
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!complete) cancel();
    reader.releaseLock();
  }
}

export function encodeWav(samples) {
  const bytes = new ArrayBuffer(44 + samples.length * 2), view = new DataView(bytes);
  const text = (offset, value) => [...value].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
  text(0, 'RIFF'); view.setUint32(4, bytes.byteLength - 8, true); text(8, 'WAVE'); text(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true);
  view.setUint16(34, 16, true); text(36, 'data'); view.setUint32(40, samples.length * 2, true);
  samples.forEach((sample, i) => view.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, sample)) * (sample < 0 ? 32768 : 32767)), true));
  return new Blob([bytes], {type: 'audio/wav'});
}

const frameRms = samples => Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);

export class VoiceDetector {
  constructor(maxSeconds = 12) { this.limit = Math.floor(maxSeconds * 16000); this.reset(); }
  reset() { this.pre = []; this.frames = []; this.count = 0; this.onset = 0; this.voiced = 0; this.silence = 0; this.active = false; }
  seed(frames) {
    this.reset(); this.active = true;
    for (const samples of frames) {
      const frame = samples.subarray(0, this.limit - this.count);
      if (!frame.length) break;
      this.frames.push(frame); this.count += frame.length;
    }
    this.voiced = this.count;
    if (this.count < this.limit) return null;
    const result = new Float32Array(this.count); let offset = 0;
    for (const frame of this.frames) { result.set(frame, offset); offset += frame.length; }
    this.reset(); return result;
  }
  push(samples, rms = frameRms(samples)) {
    if (!this.active) {
      this.pre.push(samples); if (this.pre.length > 10) this.pre.shift();
      this.onset = rms >= .018 ? this.onset + samples.length : 0;
      if (this.onset < 960) return null;
      this.active = true; this.frames = this.pre; this.pre = [];
      this.count = this.frames.reduce((sum, frame) => sum + frame.length, 0); this.voiced = this.onset;
      return null;
    }
    const frame = samples.subarray(0, this.limit - this.count);
    this.frames.push(frame); this.count += frame.length;
    if (rms >= .009) { this.voiced += frame.length; this.silence = 0; } else this.silence += frame.length;
    if (this.count < this.limit && this.silence < 7680) return null;
    const result = this.voiced >= 3840 ? new Float32Array(this.count) : null;
    if (result) { let offset = 0; for (const part of this.frames) { result.set(part, offset); offset += part.length; } }
    this.reset(); return result;
  }
}

export class VoiceQA {
  static readResponse = readVoiceResponse;
  constructor({snapshot, request, enqueue, drop, render, reserve = () => {}, context = () => null, recordingDestination = () => null,
    telemetry = () => {}, media = globalThis.navigator?.mediaDevices, Worklet = globalThis.AudioWorkletNode,
    later = (callback, delay) => setTimeout(callback, delay), cancelLater = handle => clearTimeout(handle), now = () => performance.now()}) {
    Object.assign(this, {snapshot, request, enqueue, drop, render, reserve, context, recordingDestination, telemetry, media, Worklet, later, cancelLater, now});
    this.enabled = false; this.started = false; this.muted = false; this.hidden = false; this.failed = false;
    this.turn = null; this.capture = null; this.opening = null; this.serial = 0; this.output = false; this.tailUntil = 0;
    this.lastVoicedFrameAt = null;
    this.detector = new VoiceDetector(); this.show('unavailable', '语音提问未开启');
  }
  show(status, text, extra = {}) {
    const latency = this.turn?.timing?.playback ?? null;
    if (this.renderedLatency === latency && this.status === status && this.text === text && this.renderedMuted === this.muted && this.renderedEnabled === this.enabled && !Object.keys(extra).length) return;
    this.renderedLatency = latency;
    this.status = status; this.text = text; this.renderedMuted = this.muted; this.renderedEnabled = this.enabled;
    this.render({status, text, latency, muted: this.muted, enabled: this.enabled, ...extra});
  }
  configure(config) {
    this.enabled = config.enabled === true && config.input_format === 'wav' && !!this.media?.getUserMedia && !!this.Worklet;
    this.detector = new VoiceDetector(Math.min(12, Math.max(1, Number(config.max_seconds) || 12)));
    this.sync();
  }
  get capturing() { return this.detector.active; }
  get blocking() { return this.capturing || this.detector.onset > 0 || this.coachAttack != null || !!this.turn || !!this.confirmation || !!this.settling; }
  eligible() { return this.enabled && this.started && !this.muted && !this.hidden && !this.failed && this.snapshot().available; }
  valid(turn) {
    const current = this.snapshot();
    return this.turn === turn && this.eligible() && turn.session === current.session &&
      (turn.stateBound === false || turn.playbackStarted || !turn.replyVersion ||
        turn.replyVersion === voiceVersion(current) ||
        (!!turn.held && turn.originVersion === voiceVersion(current)));
  }
  start() { this.started = true; this.muted = false; this.failed = false; return this.sync(); }
  stop() {
    this.started = false; this.reminderGateUntil = 0; this.cancelLater(this.reminderGateTimer);
    this.close(); this.invalidate(true); this.refresh();
  }
  setHidden(hidden) { this.hidden = hidden; return this.sync(); }
  toggleMute() { this.muted = !this.muted; this.failed = false; return this.sync(); }
  release(capture) {
    capture.stream?.getTracks().forEach(track => track.stop());
    capture.stream = null;
    if (capture.node) {
      capture.node.port.onmessage = null; capture.node.port.postMessage({stop: true});
      capture.node.port.close?.(); capture.node.disconnect();
    }
    capture.source?.disconnect(); capture.sink?.disconnect();
  }
  close() {
    this.serial++;
    const opening = this.opening, capture = this.capture; this.opening = null; this.capture = null;
    if (opening?.capture) this.release(opening.capture);
    if (capture) this.release(capture);
  }
  invalidate(clear = false) {
    const turn = this.turn; this.turn = null; turn?.controller?.abort();
    this.cancelLater(turn?.waitTimer); if (turn) turn.held = null;
    this.inputState = null; this.lastVoicedFrameAt = null;
    this.resetBarge();
    this.detector.reset(); this.drop(); this.updateGate(); this.refresh(clear ? {clear: true} : {}); this.wake();
  }
  canStartReminder() {
    if (!this.enabled || !this.started || this.muted || this.hidden || this.failed) return true;
    return !this.blocking && !this.opening && this.now() >= (this.reminderGateUntil || 0);
  }
  async sync() {
    if (!this.eligible()) {
      this.close(); this.invalidate(true); this.refresh(); return;
    }
    if (this.turn && !this.valid(this.turn)) this.invalidate();
    const turn = this.turn;
    if (turn?.held && turn.replyVersion === voiceVersion(this.snapshot())) {
      const reply = turn.held; turn.held = null; this.cancelLater(turn.waitTimer);
      this.publishPart(turn, reply); this.finish(turn);
    }
    if (this.settling && this.settling !== voiceVersion(this.snapshot())) { this.resetBarge(); this.wake(); }
    if (this.opening && this.opening.session !== this.snapshot().session) this.close();
    if (this.capture && this.capture.session !== this.snapshot().session) { this.close(); this.invalidate(); }
    if (!this.capture && !this.opening) await this.open();
    this.updateGate(); this.refresh();
  }
  async open() {
    const context = this.context();
    if (!context?.audioWorklet) { this.failed = true; this.refresh(); return; }
    const token = {serial: ++this.serial, session: this.snapshot().session}; this.opening = token;
    const current = () => this.opening === token && this.serial === token.serial && this.eligible() && token.session === this.snapshot().session;
    const capture = token.capture = {session: token.session};
    this.show('granting', '正在开启麦克风…');
    try {
      capture.stream = await this.media.getUserMedia({audio: {channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true}, video: false});
      if (!current()) { this.release(capture); return; }
      capture.aec = this.media.getSupportedConstraints?.().echoCancellation === true &&
        capture.stream.getTracks().some(track => track.getSettings?.().echoCancellation === true);
      await context.audioWorklet.addModule('/static/voice-capture-processor.js', {credentials: 'same-origin'});
      if (!current()) { this.release(capture); return; }
      capture.node = new this.Worklet(context, 'voice-capture', {numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1]});
      capture.source = context.createMediaStreamSource(capture.stream); capture.sink = context.createGain(); capture.sink.gain.value = 0;
      capture.source.connect(capture.node); capture.node.connect(capture.sink); capture.sink.connect(context.destination);
      try {
        const destination = this.recordingDestination();
        if (destination) capture.source.connect(destination);
      } catch (_) { /* Recording availability must not interrupt voice questions. */ }
      this.capture = capture; capture.epoch = 0;
      capture.node.port.onmessage = ({data}) => {
        if (this.capture !== capture || !this.eligible() || !capture.listening || data.epoch !== capture.epoch) return;
        if (this.output || this.settling) { this.monitorCoach(data.samples); return; }
        const rms = frameRms(data.samples);
        if (rms >= (this.detector.active ? .009 : .018)) this.lastVoicedFrameAt = this.now();
        const wasBlocking = this.blocking, samples = this.detector.push(data.samples, rms);
        if (!this.inputState && (this.detector.onset > 0 || this.detector.active)) this.inputState = {...this.snapshot()};
        if (samples) { void this.submit(samples); return; }
        if (!this.detector.active && this.detector.onset === 0) this.inputState = null;
        if (!wasBlocking && this.blocking) this.reserve();
        this.refresh();
        if (wasBlocking && !this.blocking) this.wake();
      };
      for (const track of capture.stream.getTracks()) track.onended = () => {
        if (this.capture === capture) { this.failed = true; void this.sync(); }
      };
      this.opening = null; this.updateGate(); this.refresh();
    } catch (_) {
      this.release(capture);
      if (current()) { this.opening = null; this.failed = true; this.refresh(); }
    }
  }
  refresh(extra = {}) {
    if (!this.enabled) this.show('unavailable', '语音不可用 · 继续画面指导', extra);
    else if (this.muted) this.show('muted', '静音', extra);
    else if (this.failed) this.show('unavailable', '麦克风不可用 · 继续画面指导，可切换麦克风重试', extra);
    else if (!this.started || this.hidden || !this.snapshot().available) this.show('paused', '麦克风已暂停', extra);
    else if (this.confirmation) this.show('speaking', '正在确认提问…', extra);
    else if (this.output || this.now() < this.tailUntil) this.show('speaking',
      this.output && this.canMonitorCoach() && this.now() >= this.coachRetryAt ? '提醒播报 · 可直接提问' : '播报', extra);
    else if (this.turn) this.show('thinking', this.turn.retrying ? '正在重新处理…' : '思考', extra);
    else if (this.capturing) this.show('speech', '正在说话', extra);
    else if (this.capture) this.show('listening', '聆听', extra);
    else this.show('granting', '正在开启麦克风…', extra);
  }
  updateGate() {
    const capture = this.capture;
    const listening = this.eligible() && !this.turn && (!!this.settling || (this.output ? this.canMonitorCoach() : this.now() >= this.tailUntil));
    if (capture && capture.listening !== listening) {
      capture.listening = listening; capture.epoch++; this.detector.reset();
      if (listening) {
        this.lastVoicedFrameAt = null;
        this.reminderGateUntil = this.now() + 240;
        this.cancelLater(this.reminderGateTimer);
        this.reminderGateTimer = this.later(() => {this.reminderGateTimer = null; this.wake();}, 240);
      }
      capture.node.port.postMessage({enabled: listening, epoch: capture.epoch});
    }
  }
  canMonitorCoach() {
    return !!this.coach && this.capture?.aec === true && (this.coachAttempts < 2 || !!this.confirmation) && !this.turn;
  }
  resetBarge() {
    this.cancelLater(this.confirmTimer);
    if (this.confirmation) this.coach?.duck(false);
    this.confirmation = null; this.coachOnset = 0; this.coachPre = []; this.settling = null;
    this.coachInputState = null;
    this.coachAttack = null; this.coachQuiet = 0; this.coachSamples = 0;
  }
  awaitConfirmation() {
    this.cancelLater(this.confirmTimer);
    const confirmation = this.confirmation, coach = this.coach;
    this.confirmTimer = this.later(() => {
      if (this.confirmation !== confirmation) return;
      if (!this.settling && coach && !coach.valid()) { coach.cancel('obsolete'); return; }
      this.resetBarge(); this.coachRetryAt = this.now() + 1500;
      this.updateGate(); this.refresh(); this.wake();
    }, 1000);
  }
  monitorCoach(samples) {
    const coach = this.coach;
    if (this.settling && this.settling !== voiceVersion(this.snapshot())) { this.resetBarge(); this.updateGate(); this.refresh(); this.wake(); return; }
    if (!this.settling && !coach.valid()) { coach.cancel('obsolete'); return; }
    if (!this.settling && !this.canMonitorCoach()) { this.resetBarge(); this.updateGate(); this.refresh(); return; }
    if (!this.confirmation && this.now() < this.coachRetryAt) return;
    const rms = frameRms(samples);
    if (rms >= .009) this.lastVoicedFrameAt = this.now();
    const start = this.coachSamples; this.coachSamples += samples.length;
    this.coachPre.push(samples);
    while (this.coachPre.length > 100) this.coachPre.shift();
    if (!this.confirmation) {
      if (rms >= .009) {
        if (this.coachAttack === null) { this.coachAttack = start; this.coachInputState = {...this.snapshot()}; }
        this.coachQuiet = 0;
      } else this.coachQuiet += samples.length;
      if (this.coachQuiet >= 5600) { this.coachAttack = null; this.coachOnset = 0; }
      else if (rms >= .025) this.coachOnset += samples.length;
      else if (this.coachQuiet >= 1280) this.coachOnset = 0;
      else if (rms >= .009) this.coachOnset = Math.max(0, this.coachOnset - samples.length / 2);
      if (this.coachOnset < 2560) { this.refresh(); return; }
      this.coachAttempts++;
      this.confirmation = {tail: 0, count: 0, after: this.now() + 340};
      coach.duck(true);
      this.capture.epoch++;
      this.capture.node.port.postMessage({enabled: true, epoch: this.capture.epoch});
      this.awaitConfirmation();
      this.refresh(); return;
    }
    const confirmation = this.confirmation;
    confirmation.tail += samples.length;
    if (confirmation.tail <= 5440 || this.now() < confirmation.after) return;
    if (rms < .018) { confirmation.count = 0; return; }
    confirmation.count += samples.length;
    if (confirmation.count < 2560) return;
    const historyStart = this.coachSamples - this.coachPre.reduce((sum, frame) => sum + frame.length, 0);
    const offset = Math.max(0, Math.floor((this.coachAttack - 1600 - historyStart) / 320));
    const prerecord = this.coachPre.slice(offset);
    const inputState = this.coachInputState, lastVoicedFrameAt = this.lastVoicedFrameAt;
    const settled = !!this.settling;
    this.cancelLater(this.confirmTimer); this.confirmation = null;
    if (settled) this.resetBarge();
    else if (!coach.cancel()) { coach.duck(false); this.resetBarge(); this.updateGate(); this.refresh(); return; }
    this.tailUntil = 0; this.cancelLater(this.tailTimer); this.updateGate();
    this.inputState = inputState; this.lastVoicedFrameAt = lastVoicedFrameAt;
    const complete = this.detector.seed(prerecord);
    if (complete) { void this.submit(complete); return; }
    this.refresh();
  }
  outputChanged(playing, coach = null, reason = null) {
    if (!playing && reason === 'ended' && this.coach && this.eligible() &&
        this.capture?.aec && (this.confirmation || this.coachAttack != null)) {
      this.settling = voiceVersion(this.snapshot()); this.output = false; this.coach = null;
      this.tailUntil = this.now() + 320;
      this.cancelLater(this.tailTimer);
      this.tailTimer = this.later(() => { this.updateGate(); this.refresh(); this.wake(); }, 320);
      if (!this.confirmation) {
        this.confirmation = {tail: 0, count: 0, after: this.now() + 320};
        this.capture.epoch++;
        this.capture.node.port.postMessage({enabled: true, epoch: this.capture.epoch});
      }
      this.awaitConfirmation(); this.updateGate(); this.refresh(); return;
    }
    this.resetBarge(); this.coach = playing ? coach : null;
    this.coachAttempts = 0; this.coachRetryAt = 0;
    this.output = playing; this.detector.reset(); this.inputState = null; this.lastVoicedFrameAt = null;
    this.cancelLater(this.tailTimer);
    if (!playing) {
      this.tailUntil = this.now() + 320;
      this.tailTimer = this.later(() => { this.updateGate(); this.refresh(); this.wake(); }, 320);
    }
    this.updateGate(); this.refresh();
  }
  wake() {}
  // Browser-only metadata. Receipt/scheduling times are approximations, not acoustic timestamps.
  timingEvent(turn, event, at = this.now()) {
    const timing = turn.timing;
    if (!timing) return null;
    if (event === 'request_start') { timing.attempt++; timing.requestAt = at; }
    if (event === 'first_audio_accepted') {
      if (timing.firstAudioAt !== null) return null;
      timing.firstAudioAt = at;
    }
    if (event === 'playback_scheduled' && timing.playback) return null;
    const round = value => value === null ? null : Math.round(value * 10) / 10;
    const metric = Object.freeze({event, turn_id: turn.id, attempt: timing.attempt,
      at_ms: round(at), last_voiced_frame_at_ms: round(timing.lastVoicedAt),
      since_last_voiced_frame_ms: timing.lastVoicedAt === null ? null : round(Math.max(0, at - timing.lastVoicedAt)),
      request_started_at_ms: round(timing.requestAt),
      since_request_ms: timing.requestAt === null ? null : round(Math.max(0, at - timing.requestAt)),
    });
    if (event === 'playback_scheduled') timing.playback = metric;
    try { this.telemetry(metric); } catch (_) { /* Diagnostics must never interrupt a turn. */ }
    return metric;
  }
  async submit(samples) {
    if (!this.eligible() || this.turn || this.output) return;
    const origin = this.inputState || {...this.snapshot()}; this.inputState = null;
    if (origin.session !== this.snapshot().session) return;
    const turn = {id: globalThis.crypto.randomUUID(), inputPhase: origin.phase, originVersion: voiceVersion(origin),
      session: origin.session, controller: new AbortController(), pending: 0, next: 0, final: false, received: false, sentAt: this.now(),
      timing: {lastVoicedAt: this.lastVoicedFrameAt, requestAt: null, firstAudioAt: null, attempt: 0, playback: null}}; this.turn = turn;
    const blob = encodeWav(samples); samples = null; this.detector.reset(); this.updateGate(); this.refresh();
    try {
      const options = {
        method: 'POST', headers: {'Content-Type': 'audio/wav', Accept: 'application/x-ndjson',
          'X-Coffee-Turn-Id': turn.id, 'X-Coffee-Input-Phase': turn.inputPhase}, body: blob, signal: turn.controller.signal,
        onPart: part => this.acceptPart(turn, part),
      };
      let reply;
      for (let attempt = 0; ; attempt++) {
        options.timeout = Math.max(1, 60000 - (this.now() - turn.sentAt));
        this.timingEvent(turn, 'request_start');
        try { reply = await this.request(`/api/live/${encodeURIComponent(turn.session)}/voice`, options); break; }
        catch (error) {
          if (!this.valid(turn) || turn.controller.signal.aborted) throw error;
          const stale = error.status === 409 && (error.detail ?? error.message) === '冲煮状态已变化，请重新提问';
          const retryable = stale || error.status === 502;
          if (retryable && attempt === 0 && turn.next === 0 && this.now() - turn.sentAt < 8000) {
            turn.retrying = true; this.refresh(); continue;
          }
          if (stale && turn.next === 0) this.refresh({warning: '冲煮进度已变化，请重新提问。'});
          throw error;
        }
      }
      if (!this.valid(turn)) { if (this.turn === turn) this.invalidate(); return; }
      if (!reply.streamed) this.acceptPart(turn, {...reply, type: 'audio', index: 0, final: true});
      if (!this.valid(turn)) return;
      if (!turn.final) throw Error('语音响应不完整');
      turn.received = true; this.finish(turn);
    } catch (error) {
      if (error?.status === 409 && turn.playbackStarted && this.valid(turn) && !turn.controller.signal.aborted &&
          turn.replyVersion !== voiceVersion(this.snapshot())) {
        turn.received = true; this.finish(turn); return;
      }
      if (this.turn === turn) {
        this.invalidate(); this.outputChanged(false);
        const warning = this.failureMessage(error);
        if (warning) this.refresh({warning});
      }
    }
  }
  failureMessage(error) {
    if (error?.status === 409) return '冲煮进度已变化，请重新提问。';
    if (error?.status === 422) return typeof error.detail === 'string' ? error.detail : '没听清，请再说一次。';
    if (error?.status === 429) return '上一问仍在处理中，请稍后再问。';
    if (error?.status === 502) return '语音服务暂时不可用，请重新提问。';
    if (error?.status === 504) return '语音回答超时，请重新提问。';
    if (error?.status === 401 || error?.status === 404) return '当前会话已结束，请重新开始。';
    if (!error?.status) return '网络连接异常，请重新提问。';
    return '语音请求失败，请重新提问。';
  }
  acceptPart(turn, reply) {
    if (this.turn !== turn) return;
    if (!this.valid(turn)) { this.invalidate(); throw Error('过期的语音分段'); }
    const context = reply.context;
    const version = context && voiceVersion({...context, session: turn.session});
    const stateBound = reply.state_bound !== false;
    if (typeof reply.state_bound !== 'undefined' && typeof reply.state_bound !== 'boolean') {
      this.invalidate(); throw Error('无效的状态绑定');
    }
    if (typeof turn.stateBound !== 'undefined' && turn.stateBound !== stateBound) {
      this.invalidate(); throw Error('同一回复的状态绑定不一致');
    }
    turn.stateBound = stateBound;
    const action = reply.action;
    const applied = action?.type === 'grounds_added' && typeof action.id === 'string' && action.id === turn.id &&
      action.from === 'grounds' && action.to === 'first_pour' && turn.inputPhase === 'grounds' &&
      turn.originVersion === voiceVersion({session: turn.session, phase: 'grounds', pours: 0, timer_deadline: null}) &&
      context?.phase === 'first_pour' && context.pours === 0 && context.timer_deadline === null &&
      reply.index === 0 && reply.final === true;
    const currentVersion = voiceVersion(this.snapshot());
    if (reply.type !== 'audio' || reply.index !== turn.next || turn.next > 1 || turn.final ||
        typeof reply.final !== 'boolean' || (reply.index === 1 && !reply.final) ||
        (action !== undefined && !applied) ||
        !version ||
        (version !== currentVersion && turn.stateBound && !(turn.playbackStarted && version === turn.replyVersion) &&
          !(applied && turn.originVersion === currentVersion)) ||
        (context.session !== undefined && context.session !== turn.session) ||
        (turn.replyVersion && turn.replyVersion !== version) ||
        typeof reply.question !== 'string' || typeof reply.answer !== 'string') {
      this.invalidate(); throw Error('过期或无效的语音分段');
    }
    turn.retrying = false; turn.replyVersion = version; turn.next++; turn.final = reply.final;
    if (reply.audio_b64) this.timingEvent(turn, 'first_audio_accepted');
    if (applied && version !== currentVersion) {
      turn.held = reply;
      turn.waitTimer = this.later(() => { if (this.turn === turn && turn.held) this.invalidate(); },
        Math.max(1, Math.min(3000, 60000 - (this.now() - turn.sentAt))));
      return;
    }
    this.publishPart(turn, reply);
  }
  publishPart(turn, reply) {
    this.refresh({question: reply.question, answer: reply.answer});
    if (reply.audio_b64) {
      turn.pending++;
      this.enqueue({kind: 'voice', turn, index: reply.index, audio: reply.audio_b64});
    }
  }
  finish(turn) {
    if (this.turn === turn && !turn.held && turn.received && turn.pending === 0) {
      this.turn = null; this.outputChanged(false); this.wake();
    }
  }
  speaking(turn, scheduledAt = this.now()) {
    if (this.valid(turn)) { turn.playbackStarted = true; this.timingEvent(turn, 'playback_scheduled', scheduledAt); this.refresh(); }
  }
  ended(turn, reason = 'ended') {
    if (this.turn !== turn) return;
    if (reason !== 'ended') { this.invalidate(); return; }
    turn.pending = Math.max(0, (turn.pending ?? 1) - 1);
    this.finish(turn);
  }
}
