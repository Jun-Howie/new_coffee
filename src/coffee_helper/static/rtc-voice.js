export const RTC_PROTOCOL = 'rt-261021-b573f6970e5d';

const stopped = () => new DOMException('Session ended', 'AbortError');

/** Reads the already-attached microphone locally; never captures or uploads another stream. */
export function monitorMicrophone(track, report, context = null) {
  let owned = false, source, analyser, silent, timer;
  try {
    if (!context) {context = new AudioContext({latencyHint: 'interactive'}); owned = true;}
    source = context.createMediaStreamSource(new MediaStream([track]));
    analyser = context.createAnalyser(); analyser.fftSize = 1024;
    silent = context.createGain(); silent.gain.value = 0;
    source.connect(analyser); analyser.connect(silent); silent.connect(context.destination);
    const samples = new Float32Array(analyser.fftSize);
    timer = setInterval(() => {
      if (context.state !== 'running' || track.readyState === 'ended') {report({available: false, quiet: false}); return;}
      analyser.getFloatTimeDomainData(samples);
      const rms = Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length);
      report({available: true, quiet: rms < .012});
    }, 50);
    void context.resume().catch(() => {});
  } catch (_) {report({available: false, quiet: false});}
  return {dispose() {
    clearInterval(timer);
    for (const node of [source, analyser, silent]) {try {node?.disconnect();} catch (_) {}}
    if (owned) {try {void context?.close().catch(() => {});} catch (_) {}}
  }};
}

/** Full-duplex Omni session. The relay owns tools, guidance, and interruption. */
export class RTCVoice {
  constructor({request, render = () => {}, onPlayback = () => {}, onReplyEvent = () => {}, onVoiceStatus = () => {}, onCaption = () => {}, onRecovery = () => {}, onLipFrame = () => {}, monotonic = () => performance.now(), recordInput = () => {}, recordOutput = () => {}, available = () => true, media = globalThis.navigator?.mediaDevices, watchInput = () => ({dispose() {}}),
    loadClient = () => import('./rtc-omni.js'), origin = () => globalThis.location?.origin, now = () => Date.now(), timeoutMs = 20000}) {
    Object.assign(this, {request, render, onPlayback, onReplyEvent, onVoiceStatus, onCaption, onRecovery, onLipFrame, monotonic, recordInput, recordOutput, available, media, watchInput, loadClient, origin, now, timeoutMs});
    this.current = null; this.serial = 0; this.status = 'idle'; this.muted = false; this.session = null;
    this.videoRoi = null;
    this.recoveryAttempts = 0;
    this.lastError = null;
  }
  setVideoRoi(box) {
    this.videoRoi = Array.isArray(box) ? [...box] : null;
    this.current?.client?.setVideoRoi?.(this.videoRoi);
  }
  configure(config) {
    this.config = null;
    try {
      const url = new URL(config?.endpoint);
      const transport = config?.transport === undefined ? 'websocket' : config.transport;
      if (config?.enabled !== true || config.provider !== 'omni' || config.protocolId !== RTC_PROTOCOL ||
          url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
          transport !== 'websocket') return;
      this.config = {endpoint: url.origin, protocolId: RTC_PROTOCOL, transport: 'websocket', provider: 'omni',
        sameOriginRelay: config.sameOriginRelay === true, voiceBeanSelection: config.voiceBeanSelection === true};
    } catch (_) { /* Invalid Omni configuration never opens a socket. */ }
  }
  show(status) {
    this.status = status;
    const text = {idle: 'RTC 语音待连接', connecting: '正在连接实时语音…', connected: '实时语音 · 聆听',
      speaking: '实时语音 · 播报', muted: '实时语音 · 已静音', paused: '实时语音已暂停 · 点击重连',
      failed: '实时语音连接失败 · 点击重连', stopping: '正在停止实时语音…'}[status];
    this.render({status, text, muted: this.muted, reconnect: ['failed', 'paused'].includes(status)});
  }
  valid(token) {return !!token && this.current === token && !token.controller.signal.aborted && this.available();}
  async operation(token, signal, milliseconds, action) {
    const controller = new AbortController(), sources = [token.controller.signal, signal].filter(Boolean);
    let timer, rejectAbort;
    const aborted = new Promise((_, reject) => {rejectAbort = reject;});
    const cancel = () => {controller.abort(); rejectAbort(stopped());};
    sources.forEach(source => source.addEventListener('abort', cancel, {once: true}));
    timer = setTimeout(cancel, milliseconds);
    try {
      if (!this.valid(token) || sources.some(source => source.aborted)) throw stopped();
      const result = await Promise.race([Promise.resolve().then(() => action(controller.signal)), aborted]);
      if (!this.valid(token) || controller.signal.aborted) throw stopped();
      return result;
    } finally {
      clearTimeout(timer); sources.forEach(source => source.removeEventListener('abort', cancel));
    }
  }
  prepare() {
    this.stop('idle');
    const token = {serial: ++this.serial, controller: new AbortController(), stream: null, client: null, unsubscribe: [], chat: new Map()};
    this.current = token; this.muted = false; this.show('connecting');
    // Dynamic module loading used to begin only after the camera/session setup
    // had finished.  Start it under the same user gesture as the microphone so
    // start() can reuse the in-flight promise instead of paying that cost later.
    if (this.config) {
      try {token.sdk = Promise.resolve(this.loadClient());}
      catch (error) {token.sdk = Promise.reject(error);}
      token.sdk.catch(() => {});
    }
    try {
      const pending = this.config && this.media?.getUserMedia
        ? this.media.getUserMedia({audio: {channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: false}, video: false})
        : Promise.reject(Error('RTC unavailable'));
      token.media = Promise.resolve(pending).then(stream => {
        if (this.current !== token || token.controller.signal.aborted) {stream.getTracks().forEach(track => track.stop()); throw stopped();}
        token.stream = stream; return stream;
      });
    } catch (error) {token.media = Promise.reject(error);}
    token.media.catch(() => {});
    return token;
  }
  relayEndpoint(session) {
    let endpoint = this.config.endpoint;
    if (!this.config.sameOriginRelay) return endpoint;
    const origin = new URL(this.origin());
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname);
    if (!(origin.protocol === 'https:' || origin.protocol === 'http:' && loopback) || origin.username || origin.password ||
        origin.pathname !== '/' || origin.search || origin.hash) throw Error('Invalid relay origin');
    return new URL(`/api/live/${encodeURIComponent(session)}/rtc`, origin.origin).href;
  }
  async start(session, sessionConfig, prepared = null, opening = null, cameraTrack = null) {
    if (this.session?.id !== session) {
      this.recoveryAttempts = 0;
      this.workflowRefreshes = 0;
    }
    this.session = {id: session, config: sessionConfig, opening, cameraTrack};
    const token = prepared && this.current === prepared ? prepared : this.prepare();
    token.session = session;
    try {
      if (typeof session !== 'string' || !session || session.length > 256 || !sessionConfig || typeof sessionConfig !== 'object' || Array.isArray(sessionConfig)) throw Error('Missing RTC session');
      if (!this.config || this.config.provider !== 'omni') throw Error('Omni voice is not configured');
      const endpoint = this.relayEndpoint(session);
      const [sdk, stream] = await this.operation(token, null, this.timeoutMs,
        () => Promise.all([token.sdk || this.loadClient(), token.media]));
      const track = stream.getAudioTracks()[0];
      if (!track || track.readyState === 'ended') throw Error('Microphone unavailable');
      token.monitor = this.watchInput?.(track, state => {token.inputAvailable = state?.available === true;});
      try {token.inputRelease = this.recordInput(track);} catch (_) { /* Optional local recording. */ }
      track.onended = () => {if (this.current === token) this.fail(token);};
      const client = sdk.createRealtimeClient({endpoint, protocolId: this.config.protocolId, transport: 'websocket',
        videoRoi: this.videoRoi,
        sessionProvider: () => ({sessionConfig}),
        tokenProvider: ({signal}) => this.token(token, signal),
        logger: {debug() {}, log() {}, warn() {}, error() {}},
      });
      token.client = client;
      if (this.muted) track.enabled = false;
      const listen = (name, callback) => token.unsubscribe.push(client.on(name, callback));
      listen('omniEvent', event => {
        // Recovery text is caption-only here. All audible speech remains owned
        // by the duplex model's response audio track.
        if (this.valid(token) && (event.type === 'coffee.reply.pending' || event.type === 'coffee.reply.blocked' ||
            event.type === 'response.utterance' && event.coffee_turn)) this.onReplyEvent(event);
      });
      listen('status', event => this.remoteStatus(token, event));
      listen('mediaState', event => {if (this.current === token) token.mediaReady = event.state === 'ready';});
      listen('playbackStarted', event => this.playbackEvent(token, 'start', event));
      listen('playbackProgress', event => this.playbackEvent(token, 'progress', event));
      listen('playbackHold', event => {
        if (!this.valid(token)) return;
        try {this.onPlayback({...event, type: 'hold', kind: 'voice'});} catch (_) {}
      });
      listen('playbackEnded', event => this.playbackEvent(token, 'end', event));
      listen('chat', messages => this.assistantChat(token, messages));
      listen('userCaption', event => {
        if (this.valid(token) && typeof event?.text === 'string' && event.text) this.userCaption(token, event.text, event.text !== token.latestUserCaption);
      });
      listen('closed', event => this.closed(token, event));
      listen('error', event => {if (this.current === token && !event?.recoverable) {this.lastError = event?.message || 'omni_error'; this.fail(token);}});
      listen('lipsyncTrack', ({track: output}) => {
        if (!this.valid(token)) return;
        try {token.outputRelease?.(); token.outputRelease = this.recordOutput(output);} catch (_) {}
      });
      listen('lipFrame', event => {
        if (!this.valid(token)) return;
        const frame = this.muted ? {utteranceId: event?.utteranceId ?? null, blendshapes: null} : event;
        try {this.onLipFrame(frame);} catch (_) {}
      });
      listen('audioStart', () => {if (this.valid(token)) {token.speaking = true; this.show(this.muted ? 'muted' : 'speaking');}});
      listen('audioEnd', () => {if (this.valid(token)) {
        token.speaking = false; token.playbackActive = false;
        // playback.clear may emit audioEnd while the WMP2 handshake is still
        // pending. Only client.connect() is allowed to leave "connecting".
        if (token.connected) this.show(this.muted ? 'muted' : 'connected');
      }});
      const video = sessionConfig.videoEnabled === true ? cameraTrack : false;
      const deferVideo = sessionConfig.deferVideoUntilBean === true && !!video;
      const connectOptions = deferVideo ? {audio: track, video, deferVideo: true} : {audio: track, video};
      const connected = await this.operation(token, null, Math.max(this.timeoutMs, 120000), () => Promise.resolve(client.connect(connectOptions)).then(info => {
        if (!this.valid(token)) {try {Promise.resolve(client.disconnect()).catch(() => {});} catch (_) {}}
        return info;
      }));
      if (connected?.protocolId !== RTC_PROTOCOL) throw Error('RTC protocol mismatch');
      token.connected = true;
      if (this.muted) client.setInputMuted(true);
      this.show(this.muted ? 'muted' : token.speaking ? 'speaking' : 'connected');
      return true;
    } catch (error) {
      this.lastError = error?.message || String(error);
      if (this.current === token) this.fail(token);
      return false;
    }
  }
  async token(token, signal) {
    return this.operation(token, signal, this.timeoutMs, async scopedSignal => {
      let data, gatewayFailures = 0, rateLimitRetries = 0;
      const started = this.monotonic();
      for (let attempt = 0; attempt < 7; attempt++) {
        try {
          data = await this.request(`/api/live/${encodeURIComponent(token.session)}/rtc/token`,
            {method: 'POST', cache: 'no-store', signal: scopedSignal, timeout: this.timeoutMs});
          break;
        } catch (error) {
          const retryGateway = error.status === 502 && gatewayFailures++ < 2;
          const retryRateLimit = error.status === 429 && rateLimitRetries++ < 1;
          const delay = retryRateLimit
            ? Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0 ? Math.max(1000, error.retryAfterMs) : 5000
            : 1000;
          if (!token.resuming || !(error.status === 409 || retryGateway || retryRateLimit) || attempt === 6 ||
              scopedSignal.aborted || !this.valid(token) || delay >= this.timeoutMs - (this.monotonic() - started) - 250) throw error;
          await new Promise((resolve, reject) => {
            const cancel = () => {clearTimeout(timer); reject(stopped());};
            const timer = setTimeout(() => {scopedSignal.removeEventListener('abort', cancel); resolve();}, delay);
            scopedSignal.addEventListener('abort', cancel, {once: true});
          });
        }
      }
      const secret = data?.client_secret, sessionId = data?.session_id, now = this.now() / 1000;
      if (typeof secret?.value !== 'string' || !secret.value.trim() || /\s/.test(secret.value) || secret.value.length > 8192 ||
          typeof sessionId !== 'string' || !sessionId.trim() || /\s/.test(sessionId) || sessionId.length > 256 ||
          !Number.isFinite(secret.expires_at) || secret.expires_at <= now || secret.expires_at > now + 3600)
        throw Error('Invalid short-lived credential');
      token.platformSessionId = sessionId;
      return secret.value;
    });
  }
  remoteStatus(token, event) {
    if (this.current !== token) return;
    token.aiStatus = event?.aiStatus;
    try {this.onVoiceStatus(event);} catch (_) {}
  }
  emitCaption(event) {
    try {this.onCaption(event);} catch (_) {}
  }
  userCaption(token, text, newTurn = false) {
    const same = text === token.latestUserCaption;
    token.latestUserCaption = text;
    this.emitCaption({role: 'user', text, clearAnswer: newTurn || !same});
  }
  callbackCaption(message) {
    const token = this.current;
    if (!token || !this.valid(token) || message?.session !== token.session ||
        !Number.isSafeInteger(message.sequence) || message.sequence < 1 ||
        message.sequence <= (token.callbackCaptionSequence || 0) ||
        typeof message.text !== 'string' || !message.text || message.text.length > 2000) return;
    token.callbackCaptionSequence = message.sequence;
    if (message.text !== token.latestUserCaption) this.userCaption(token, message.text);
  }
  assistantChat(token, messages) {
    if (!this.valid(token) || !Array.isArray(messages)) return;
    token.chat ??= new Map();
    for (const message of messages) {
      if (!['user', 'assistant'].includes(message?.role) || typeof message.content !== 'string') continue;
      const text = message.content.slice(0, 32768);
      if (message.id) {
        if (token.chat.size >= 32 && !token.chat.has(message.id)) token.chat.delete(token.chat.keys().next().value);
        token.chat.set(message.id, text.slice(0, 4000));
      }
      this.emitCaption({role: message.role, text, clearAnswer: message.role === 'user'});
    }
  }
  playbackEvent(token, type, event) {
    if (!this.valid(token) || typeof event?.playbackId !== 'string') return;
    if (type === 'start') {
      token.playbacks ??= new Map();
      if (token.playbacks.has(event.playbackId)) return;
      token.playbacks.set(event.playbackId, {startedAt: this.monotonic(), utteranceId: event.utteranceId});
      token.playbackActive = true; token.speaking = true;
      this.show(this.muted ? 'muted' : 'speaking');
    }
    const row = token.playbacks?.get(event.playbackId);
    const output = {type, playbackId: event.playbackId, kind: 'voice'};
    if (typeof event.coffeeTurn === 'string') output.coffeeTurn = event.coffeeTurn;
    if (typeof event.utteranceId === 'string' && event.utteranceId) output.utteranceId = event.utteranceId;
    else if (typeof row?.utteranceId === 'string' && row.utteranceId) output.utteranceId = row.utteranceId;
    const text = token.chat?.get(output.utteranceId);
    if (typeof text === 'string' && text) output.text = text;
    if (Number.isFinite(event.positionMs) && event.positionMs >= 0) output.positionMs = event.positionMs;
    if (type === 'end') {
      output.reason = event.reason;
      if (row) output.playbackDurationMs = Math.max(0, this.monotonic() - row.startedAt);
      token.playbackActive = false;
      if (event.reason !== 'completed') token.speaking = false;
    }
    try {this.onPlayback(output);} catch (_) {}
  }
  offerGuidance() {}
  offerProgress() {}
  flushGuidance() {}
  noteBeanSelected() {}
  release(token) {
    if (!token) return;
    try {this.onLipFrame?.({utteranceId: null, blendshapes: null});} catch (_) {}
    try {this.onVoiceStatus({input: 'idle', output: 'idle', aiStatus: '待机'});} catch (_) {}
    token.controller.abort();
    try {token.monitor?.dispose();} catch (_) {}
    try {token.inputRelease?.();} catch (_) {}
    try {token.outputRelease?.();} catch (_) {}
    token.inputRelease = token.outputRelease = null;
    token.unsubscribe.splice(0).forEach(unsubscribe => {try {unsubscribe?.();} catch (_) {}});
    token.stream?.getTracks().forEach(track => {track.onended = null; track.stop();}); token.stream = null;
    const client = token.client; token.client = null;
    try {client?.setInputMuted(true); client?.setOutputMuted(true);} catch (_) {}
    try {Promise.resolve(client?.disconnect()).catch(() => {});} catch (_) {}
  }
  closed(token, event) {
    if (this.current !== token) return;
    const transient = event?.byUser !== true &&
      ([1001, 1006, 1012, 1013, 4401, 4408].includes(event?.code) ||
       event?.code === undefined && event?.reason === 'transport' &&
       event?.recoverable === true && event?.recoveryAction === 'retry_connection');
    // 1013 is the platform's explicit pre-exchange retry signal. It may arrive
    // before client.connect() resolves, so there is no connected token yet.
    // All other startup failures remain terminal. A retry creates a new client
    // and calls tokenProvider again; the consumed local relay handle is never
    // reused. Clear an older resume promise first so an immediate onRecovery
    // callback cannot accidentally return the connection that is being torn
    // down instead of starting the next bounded attempt.
    const earlyPlatformRetry = !token.connected && event?.byUser !== true &&
      [1001, 1013, 4401].includes(event?.code);
    const workflowRefresh = token.connected && event?.code === 1012 &&
      event?.reason === 'workflow_registry_refresh';
    const retryAllowed = workflowRefresh
      ? (this.workflowRefreshes || 0) < 24
      : (this.recoveryAttempts || 0) < 2;
    if ((token.connected && transient || earlyPlatformRetry) && retryAllowed) {
      if (workflowRefresh) this.workflowRefreshes = (this.workflowRefreshes || 0) + 1;
      else this.recoveryAttempts = (this.recoveryAttempts || 0) + 1;
      if (earlyPlatformRetry && this.resumePending) this.resumePending = null;
      this.pause();
      try {this.onRecovery();} catch (_) {}
      return;
    }
    this.fail(token);
  }
  fail(token) {if (this.current !== token) return; this.current = null; this.release(token); this.show('failed');}
  stop(status = 'idle') {
    const token = this.current; this.current = null; this.serial++; this.release(token); this.muted = false;
    this.emitCaption({clear: true}); this.show(status);
  }
  pause() {
    const muted = this.muted;
    this.stop('paused');
    this.muted = muted;
  }
  resume() {
    if (this.resumePending) return this.resumePending;
    if (this.status !== 'paused' || !this.session || !this.available()) return Promise.resolve(false);
    const session = this.session, muted = this.muted, prepared = this.prepare();
    prepared.resuming = true;
    this.muted = muted;
    const pending = this.start(session.id, session.config, prepared, session.opening, session.cameraTrack);
    this.resumePending = pending;
    pending.finally(() => {if (this.resumePending === pending) this.resumePending = null;});
    return pending;
  }
  toggleMute() {
    if (['failed', 'paused'].includes(this.status) && this.session && this.available()) {
      const prepared = this.prepare();
      return this.start(this.session.id, this.session.config, prepared, this.session.opening, this.session.cameraTrack);
    }
    if (!this.current?.client || !['connected', 'speaking', 'muted'].includes(this.status)) return;
    this.muted = !this.muted;
    this.current.client.setInputMuted(this.muted);
    if (this.muted) {try {this.onLipFrame?.({utteranceId: null, blendshapes: null});} catch (_) {}}
    this.show(this.muted ? 'muted' : this.current.speaking ? 'speaking' : 'connected');
  }
  resumeMedia() {
    try {return Promise.resolve(this.current?.client?.resumeMedia?.()).catch(() => false);} catch (_) {return Promise.resolve(false);}
  }
}
