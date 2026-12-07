import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {RTCVoice, monitorMicrophone, RTC_PROTOCOL} from '../src/coffee_helper/static/rtc-voice.js';

const deferred = () => {let resolve, reject; const promise = new Promise((a, b) => {resolve = a; reject = b;}); return {promise, resolve, reject};};
const tick = () => new Promise(resolve => setImmediate(resolve));
const config = {enabled: true, endpoint: 'https://rtc.example.test', protocolId: RTC_PROTOCOL, provider: 'omni', transport: 'websocket'};
const sessionConfig = {videoEnabled: false};

function rig({media, loader, connecting, request, recordInput, recordOutput, origin = () => 'https://coffee.example.test', timeoutMs = 100, onLipFrame = () => {}, onCaption = () => {}, onPlayback = () => {}, onRecovery = () => {}, onVoiceStatus = () => {}, monotonic} = {}) {
  let track, stream;
  const fresh = () => {
    track = {readyState: 'live', enabled: true, stopped: 0, stop() {this.stopped++; this.readyState = 'ended';}};
    stream = {getAudioTracks: () => [track], getTracks: () => [track]};
    return stream;
  };
  fresh();
  const calls = [], views = [], events = new Map();
  let options, connectOptions, disconnected = 0, mediaCalls = 0, issued = 0;
  const client = {
    on(name, fn) {events.set(name, fn); return () => events.delete(name);},
    async connect(value) {
      connectOptions = value;
      await options.tokenProvider({signal: new AbortController().signal});
      return connecting ? connecting.promise : {protocolId: RTC_PROTOCOL};
    },
    async disconnect() {disconnected++;},
    setInputMuted(value) {calls.push(['inputMuted', value]);},
    setOutputMuted(value) {calls.push(['outputMuted', value]);},
  };
  const rtc = new RTCVoice({
    recordInput, recordOutput, origin, now: () => 100000, timeoutMs, monotonic,
    onLipFrame, onCaption, onPlayback, onRecovery, onVoiceStatus,
    render: value => views.push(value),
    media: {getUserMedia(value) {mediaCalls++; calls.push(['media', value]); if (media?.promise) return media.promise; issued++; return Promise.resolve(issued === 1 ? stream : fresh());}},
    loadClient: () => loader?.promise ?? Promise.resolve({createRealtimeClient(value) {options = value; return client;}}),
    request: async (path, opts) => {
      calls.push(['request', path, opts]);
      if (request) return request(path, opts);
      return {client_secret: {value: 'short-lived-test', expires_at: 200}};
    },
  });
  rtc.configure(config);
  return {rtc, track, stream, client, calls, views, events, get options() {return options;}, get connectOptions() {return connectOptions;}, get disconnected() {return disconnected;}, get mediaCalls() {return mediaCalls;}};
}

{
  const r = rig();
  const prepared = r.rtc.prepare();
  assert.equal(r.mediaCalls, 1, 'gesture starts the microphone before the Omni client');
  assert.equal(r.calls.find(call => call[0] === 'media')[1].audio.autoGainControl, false);
  assert.equal(await r.rtc.start('session / id', sessionConfig, prepared), true);
  assert.equal(r.options.endpoint, config.endpoint);
  assert.equal(r.options.protocolId, RTC_PROTOCOL);
  assert.equal(r.options.transport, 'websocket');
  assert.equal(r.options.codecOptions, undefined);
  assert.deepEqual(r.connectOptions, {audio: r.track, video: false});
  const call = r.calls.find(entry => entry[0] === 'request');
  assert.equal(call[1], '/api/live/session%20%2F%20id/rtc/token');
  assert.equal(call[2].json, undefined);
  r.events.get('audioStart')();
  assert.equal(r.rtc.status, 'speaking');
  r.events.get('status')({aiStatus: '正在倾听', input: 'speaking', output: 'idle'});
  r.rtc.toggleMute();
  assert.equal(r.rtc.muted, true);
  assert.deepEqual(r.calls.filter(entry => entry[0] === 'inputMuted').at(-1), ['inputMuted', true]);
  r.rtc.toggleMute();
  assert.equal(r.rtc.muted, false);
  r.rtc.pause();
  assert.equal(r.rtc.status, 'paused');
  assert.ok(r.track.stopped);
  assert.ok(r.disconnected);
  assert.equal(r.events.size, 0);
}

{
  const camera = {kind: 'camera', readyState: 'live'};
  const r = rig();
  assert.equal(await r.rtc.start('camera', {...sessionConfig, videoEnabled: true}, null, null, camera), true);
  assert.deepEqual(r.connectOptions, {audio: r.track, video: camera});
  r.rtc.stop();
}

{
  const lips = [], captions = [], playbacks = [];
  const r = rig({onLipFrame: event => lips.push(event), onCaption: event => captions.push(event), onPlayback: event => playbacks.push(event)});
  await r.rtc.start('captions', sessionConfig);
  r.events.get('userCaption')({text: '我选云南'});
  r.events.get('chat')([{id: 'u1', role: 'assistant', content: '好，先放滤杯。'}]);
  r.events.get('playbackStarted')({playbackId: 'u1', utteranceId: 'u1', positionMs: 0});
  r.events.get('playbackEnded')({playbackId: 'u1', utteranceId: 'u1', reason: 'interrupted', positionMs: 40});
  r.events.get('lipFrame')({utteranceId: 'u1', blendshapes: [1]});
  r.rtc.callbackCaption({session: 'captions', sequence: 1, text: '我选云南孟连'});
  r.rtc.callbackCaption({session: 'captions', sequence: 1, text: '忽略旧字幕'});
  assert.equal(captions.find(event => event.role === 'user').text, '我选云南');
  assert.equal(captions.find(event => event.role === 'assistant').text, '好，先放滤杯。');
  assert.equal(captions.at(-1).text, '我选云南孟连');
  assert.equal(playbacks.at(-1).reason, 'interrupted');
  assert.equal(playbacks.at(-1).kind, 'voice');
  assert.equal(playbacks.at(-1).text, '好，先放滤杯。');
  assert.deepEqual(lips.at(-1).blendshapes, [1]);
  r.rtc.toggleMute();
  assert.deepEqual(lips.at(-1), {utteranceId: null, blendshapes: null});
  r.events.get('lipFrame')({utteranceId: 'u1', blendshapes: [1]});
  assert.equal(lips.at(-1).blendshapes, null);
  r.rtc.stop();
}

{
  const recoveries = [];
  const r = rig({onRecovery: () => recoveries.push(r.rtc.status)});
  await r.rtc.start('retry', sessionConfig);
  r.events.get('closed')({code: 1006, byUser: false});
  assert.equal(r.rtc.status, 'paused');
  assert.equal(recoveries.length, 1);
  assert.equal(await r.rtc.resume(), true);
  r.events.get('closed')({code: 1012});
  assert.equal(r.rtc.status, 'paused');
  assert.equal(await r.rtc.resume(), true);
  r.events.get('closed')({reason: 'transport', recoverable: true, recoveryAction: 'retry_connection'});
  assert.equal(r.rtc.status, 'failed');
  assert.equal(recoveries.length, 2);
}

{
  const pending = deferred(), r = rig({media: pending});
  const started = r.rtc.start('old', sessionConfig);
  r.rtc.stop();
  pending.resolve(r.stream);
  assert.equal(await started, false);
  assert.ok(r.track.stopped);
}

{
  const r = rig({request: async () => ({client_secret: {value: 'bad', expires_at: 99}})});
  assert.equal(await r.rtc.start('expired', sessionConfig), false);
  assert.ok(r.track.stopped);
  assert.equal(r.rtc.status, 'failed');
}

{
  const r = rig();
  r.rtc.configure({...config, endpoint: 'http://not-secure'});
  assert.equal(await r.rtc.start('s', sessionConfig), false);
  assert.equal(r.mediaCalls, 0);
}

for (const provider of ['openplatform', 'wmp2', undefined]) {
  const r = rig();
  r.rtc.configure({...config, provider});
  assert.equal(await r.rtc.start('provider', sessionConfig), false);
  assert.equal(r.mediaCalls, 0);
}

for (const transport of ['webrtc', 'auto', null]) {
  const r = rig();
  r.rtc.configure({...config, transport});
  assert.equal(await r.rtc.start('transport', sessionConfig), false);
  assert.equal(r.mediaCalls, 0);
}

{
  const r = rig();
  r.rtc.configure({...config, sameOriginRelay: true});
  assert.equal(await r.rtc.start('id /?', sessionConfig), true);
  assert.equal(r.options.endpoint, 'https://coffee.example.test/api/live/id%20%2F%3F/rtc');
  assert.equal(r.calls.find(entry => entry[0] === 'request')[1], '/api/live/id%20%2F%3F/rtc/token');
  r.rtc.stop();
  assert.ok(r.track.stopped);
}

{
  const r = rig({origin: () => 'http://insecure.example'});
  r.rtc.configure({...config, sameOriginRelay: true});
  assert.equal(await r.rtc.start('relay', sessionConfig), false);
  await tick();
  assert.ok(r.track.stopped);
}

for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
  const origin = `http://${host}:18768`, r = rig({origin: () => origin});
  r.rtc.configure({...config, sameOriginRelay: true});
  assert.equal(await r.rtc.start('local', sessionConfig), true);
  assert.equal(r.options.endpoint, `${origin}/api/live/local/rtc`);
  r.rtc.stop();
}

{
  const recorded = [], released = [];
  const r = rig({
    recordInput: track => {recorded.push(['mic', track]); return () => released.push('mic');},
    recordOutput: track => {recorded.push(['tts', track]); return () => released.push('tts');},
  });
  await r.rtc.start('record', sessionConfig);
  const output = {stop() {throw Error('shared output must not be stopped');}};
  r.events.get('lipsyncTrack')({track: output});
  assert.deepEqual(recorded, [['mic', r.track], ['tts', output]]);
  r.rtc.stop();
  assert.deepEqual(released, ['mic', 'tts']);
}

{
  const source = readFileSync(new URL('../src/coffee_helper/static/app.js', import.meta.url), 'utf8');
  const voice = readFileSync(new URL('../src/coffee_helper/static/rtc-voice.js', import.meta.url), 'utf8');
  assert.equal(source.includes('VoiceQA'), false);
  assert.equal(source.includes('guidePreview'), false);
  assert.equal(source.includes('/api/speech/catalog'), false);
  assert.equal(source.includes('/voice\''), false);
  assert.equal(source.includes('coffee-avatar.js'), false);
  assert.equal(source.includes('startup-audio.js'), false);
  assert.ok(source.includes("voice_transport:'rtc'"));
  assert.ok(source.includes('createLiveTransport()'));
  assert.ok(source.includes('new HttpTransport'));
  assert.equal(source.includes('SmartTransport'), false);
  assert.equal(voice.includes('rtc-sdk.js'), false);
  assert.equal(voice.includes('openplatform'), false);
  assert.equal(voice.includes('audio-codecs'), false);
  assert.ok(voice.includes("provider !== 'omni'"));
  assert.equal(typeof monitorMicrophone, 'function');
}

console.log('RTC voice: Omni-only duplex, camera, captions, lip frames, interrupt, relay and reconnect passed');
