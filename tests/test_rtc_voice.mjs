import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {RTCVoice, monitorMicrophone, RTC_PROTOCOL} from '../src/coffee_helper/static/rtc-voice.js';

const deferred = () => {let resolve, reject; const promise = new Promise((a, b) => {resolve = a; reject = b;}); return {promise, resolve, reject};};
const tick = () => new Promise(resolve => setImmediate(resolve));
const config = {enabled: true, endpoint: 'https://rtc.example.test', protocolId: RTC_PROTOCOL, provider: 'omni', transport: 'websocket'};
const sessionConfig = {videoEnabled: false};

function rig({media, loader, connecting, request, recordInput, recordOutput, origin = () => 'https://coffee.example.test', timeoutMs = 100, onLipFrame = () => {}, onCaption = () => {}, onPlayback = () => {}, onReplyEvent = () => {}, onRecovery = () => {}, onVoiceStatus = () => {}, monotonic} = {}) {
  let track, stream;
  const fresh = () => {
    track = {readyState: 'live', enabled: true, stopped: 0, stop() {this.stopped++; this.readyState = 'ended';}};
    stream = {getAudioTracks: () => [track], getTracks: () => [track]};
    return stream;
  };
  fresh();
  const calls = [], views = [], events = new Map();
  let options, connectOptions, disconnected = 0, mediaCalls = 0, loadCalls = 0, issued = 0, connectCalls = 0;
  const client = {
    on(name, fn) {events.set(name, fn); return () => events.delete(name);},
    async connect(value) {
      connectOptions = value;
      await options.tokenProvider({signal: new AbortController().signal});
      connectCalls++;
      return typeof connecting === 'function' ? connecting(connectCalls)
        : connecting ? connecting.promise : {protocolId: RTC_PROTOCOL};
    },
    async disconnect() {disconnected++;},
    setInputMuted(value) {calls.push(['inputMuted', value]);},
    setOutputMuted(value) {calls.push(['outputMuted', value]);},
  };
  const rtc = new RTCVoice({
    recordInput, recordOutput, origin, now: () => 100000, timeoutMs, monotonic,
    onLipFrame, onCaption, onPlayback, onReplyEvent, onRecovery, onVoiceStatus,
    render: value => views.push(value),
    media: {getUserMedia(value) {mediaCalls++; calls.push(['media', value]); if (media?.promise) return media.promise; issued++; return Promise.resolve(issued === 1 ? stream : fresh());}},
    loadClient: () => {loadCalls++; return loader?.promise ?? Promise.resolve({createRealtimeClient(value) {options = value; return client;}});},
    request: async (path, opts) => {
      calls.push(['request', path, opts]);
      if (request) return request(path, opts);
      return {client_secret: {value: 'short-lived-test', expires_at: 200}, session_id: 'platform-test'};
    },
  });
  rtc.configure(config);
  return {rtc, track, stream, client, calls, views, events, get options() {return options;}, get connectOptions() {return connectOptions;}, get disconnected() {return disconnected;}, get mediaCalls() {return mediaCalls;}, get loadCalls() {return loadCalls;}, get connectCalls() {return connectCalls;}};
}

{
  const r = rig();
  const prepared = r.rtc.prepare();
  assert.equal(r.mediaCalls, 1, 'gesture starts the microphone before the Omni client');
  assert.equal(r.loadCalls, 1, 'gesture starts loading the Omni client alongside the microphone');
  assert.equal(r.calls.find(call => call[0] === 'media')[1].audio.autoGainControl, false);
  assert.equal(await r.rtc.start('session / id', sessionConfig, prepared), true);
  assert.equal(r.loadCalls, 1, 'start reuses the client module loaded by prepare');
  assert.equal(r.options.endpoint, config.endpoint);
  assert.equal(r.options.protocolId, RTC_PROTOCOL);
  assert.equal(r.options.transport, 'websocket');
  assert.equal(r.options.codecOptions, undefined);
  assert.deepEqual(r.connectOptions, {audio: r.track, video: false});
  const call = r.calls.find(entry => entry[0] === 'request');
  assert.equal(call[1], '/api/live/session%20%2F%20id/rtc/token');
  assert.equal(call[2].json, undefined);
  assert.equal(call[2].cache, 'no-store');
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
  const connecting = deferred(), r = rig({connecting});
  const started = r.rtc.start('early-playback-clear', sessionConfig);
  await tick();
  assert.equal(r.rtc.status, 'connecting');
  r.events.get('audioEnd')();
  assert.equal(r.rtc.status, 'connecting',
    'an audioEnd emitted by pre-ready playback.clear must not claim the session is connected');
  connecting.resolve({protocolId: RTC_PROTOCOL});
  assert.equal(await started, true);
  assert.equal(r.rtc.status, 'connected');
  r.rtc.stop();
}

{
  const lips = [], captions = [], playbacks = [];
  const r = rig({onLipFrame: event => lips.push(event), onCaption: event => captions.push(event), onPlayback: event => playbacks.push(event)});
  await r.rtc.start('captions', sessionConfig);
  r.events.get('userCaption')({text: '我选柑橘绿茶'});
  r.events.get('chat')([{id: 'u1', role: 'assistant', content: '好，先放滤杯。'}]);
  r.events.get('playbackStarted')({playbackId: 'u1', utteranceId: 'u1', positionMs: 0});
  r.events.get('playbackEnded')({playbackId: 'u1', utteranceId: 'u1', reason: 'interrupted', positionMs: 40});
  r.events.get('lipFrame')({utteranceId: 'u1', blendshapes: [1]});
  r.rtc.callbackCaption({session: 'captions', sequence: 1, text: '我选水洗埃塞俄比亚柑橘绿茶'});
  r.rtc.callbackCaption({session: 'captions', sequence: 1, text: '忽略旧字幕'});
  assert.equal(captions.find(event => event.role === 'user').text, '我选柑橘绿茶');
  assert.equal(captions.find(event => event.role === 'assistant').text, '好，先放滤杯。');
  assert.equal(captions.at(-1).text, '我选水洗埃塞俄比亚柑橘绿茶');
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
  const recoveries = [];
  let r;
  r = rig({onRecovery: () => recoveries.push(r.rtc.resume())});
  assert.equal(await r.rtc.start('credential-refresh', sessionConfig), true);
  r.events.get('closed')({code: 4401, byUser: false});
  await tick();
  assert.equal(recoveries.length, 1);
  assert.equal(await recoveries[0], true);
  assert.equal(r.calls.filter(call => call[0] === 'request').length, 2,
    '4401 reconnect obtains a fresh one-use credential');
  r.events.get('closed')({code: 4005, byUser: false});
  assert.equal(r.rtc.status, 'failed', '4005 revocation is terminal');
}

{
  // A two-workflow session deliberately reconnects when the persisted brew
  // phase needs a different continuation graph. These refreshes have their
  // own bounded budget and must not consume the two transport retries.
  const refreshes = [];
  let r;
  r = rig({onRecovery: () => refreshes.push(r.rtc.resume())});
  assert.equal(await r.rtc.start('workflow-refresh', sessionConfig), true);
  for (let index = 0; index < 3; index++) {
    r.events.get('closed')({code: 1012, reason: 'workflow_registry_refresh', byUser: false});
    await tick();
    assert.equal(refreshes.length, index + 1);
    assert.equal(await refreshes[index], true);
  }
  assert.equal(r.rtc.workflowRefreshes, 3);
  assert.equal(r.rtc.recoveryAttempts, 0);
  assert.equal(r.rtc.status, 'connected');
  r.rtc.stop();
}

{
  // A platform 1013 may close the relay before client.connect() resolves. Each
  // retry must mint a fresh ticket, including when the close happens inside an
  // existing resumePending attempt; the third close is terminal.
  const gates = [deferred(), deferred(), deferred()];
  const retries = [];
  let r;
  r = rig({
    connecting: call => gates[call - 1].promise,
    onRecovery: () => retries.push(r.rtc.resume()),
  });
  const initial = r.rtc.start('early-1013', sessionConfig);
  await tick();
  r.events.get('closed')({code: 1013, byUser: false});
  await tick();
  assert.equal(r.rtc.status, 'connecting');
  assert.equal(retries.length, 1);
  assert.equal(r.connectCalls, 2);
  r.events.get('closed')({code: 1013, byUser: false});
  await tick();
  assert.equal(retries.length, 2, 'a 1013 inside resumePending starts a new attempt');
  assert.equal(r.connectCalls, 3);
  r.events.get('closed')({code: 1013, byUser: false});
  await tick();
  assert.equal(r.rtc.status, 'failed');
  assert.equal(retries.length, 2, 'early platform recovery remains bounded');
  assert.equal(r.calls.filter(call => call[0] === 'request').length, 3,
    'every attempt obtains a fresh relay ticket');
  assert.equal(await initial, false);
  assert.deepEqual(await Promise.all(retries), [false, false]);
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
  const r = rig({request: async () => ({client_secret: {value: 'bad', expires_at: 99}, session_id: 'platform-expired'})});
  assert.equal(await r.rtc.start('expired', sessionConfig), false);
  assert.ok(r.track.stopped);
  assert.equal(r.rtc.status, 'failed');
}

{
  const r = rig({request: async () => ({client_secret: {value: 'valid', expires_at: 200}})});
  assert.equal(await r.rtc.start('missing-platform-session', sessionConfig), false);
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
  const replies = [];
  const r = rig({onReplyEvent: event => replies.push(event)});
  await r.rtc.start('reply-status', sessionConfig);
  r.events.get('omniEvent')({type:'coffee.reply.pending', text:'后端正在生成语音'});
  r.events.get('omniEvent')({type:'coffee.reply.blocked', text:'后端语音暂不可用'});
  r.events.get('omniEvent')({type:'response.utterance', coffee_turn:7, text:'后端双工模型回复'});
  r.events.get('omniEvent')({type:'response.utterance', text:'非咖啡回合'});
  assert.deepEqual(replies.map(event => event.type),
    ['coffee.reply.pending', 'coffee.reply.blocked', 'response.utterance']);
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
  const page = readFileSync(new URL('../src/coffee_helper/static/index.html', import.meta.url), 'utf8');
  const guide = JSON.parse(readFileSync(new URL('../src/coffee_helper/static/brew-guide.json', import.meta.url), 'utf8'));
  const beans = JSON.parse(readFileSync(new URL('../src/coffee_helper/static/beans.json', import.meta.url), 'utf8'));
  assert.equal(source.includes('VoiceQA'), false);
  assert.equal(source.includes('guidePreview'), false);
  assert.equal(source.includes('/api/speech/catalog'), false);
  assert.equal(source.includes('/voice\''), false);
  assert.equal(source.includes('coffee-avatar.js'), false);
  assert.equal(source.includes('startup-audio.js'), false);
  assert.equal(source.includes('speechSynthesis'), false);
  assert.equal(source.includes('SpeechSynthesisUtterance'), false);
  assert.equal(existsSync(new URL('../src/coffee_helper/static/stage-reply.js', import.meta.url)), false);
  assert.ok(source.includes('bean.productName'));
  assert.ok(source.includes('bean.productNameEn'));
  assert.ok(source.includes('bean.originEn'));
  assert.ok(source.includes('bean.processEn'));
  assert.ok(source.includes('bean.producerLabel'));
  assert.ok(source.includes('bean.producer'));
  assert.ok(source.includes('bean.variety'));
  assert.ok(source.includes('bean.altitude'));
  assert.ok(source.includes('bean.roastLevel'));
  assert.ok(source.includes('bean.roastLevelEn'));
  assert.ok(source.includes('bean.description'));
  assert.ok(source.includes("description.className='bean-card-description'"));
  assert.equal(source.includes("title.textContent='品名｜'+bean.name"), false);
  assert.deepEqual(beans.map(bean => bean.id), [
    'ethiopia_bensa_washed_74158',
    'ethiopia_bensa_natural_74158',
    'brazil_daterra_honey_yellow_catuai',
  ]);
  assert.deepEqual(beans.map(bean => [bean.roastLevel, bean.roastLevelEn]), [
    ['浅烘焙', 'Light roasted'],
    ['浅烘焙', 'Light roasted'],
    ['浅烘焙', 'Medium roasted'],
  ]);
  assert.match(page, /id="pours" type="hidden" value="3"/);
  assert.doesNotMatch(page, /<select id="pours">/);
  assert.deepEqual(guide.recipe, {grams:15, waterTemperatureC:90, totalWaterGrams:240,
    bloomSeconds:20, pours:3, maxBrewSeconds:150});
  for (const value of ['15g', '90°C', '240g', '三段注水', '20 秒', '2:30']) assert.ok(page.includes(value));
  assert.match(page, /V60陶瓷滤杯/);
  assert.match(page, /Mola低速滤纸/);
  const firstPour = guide.steps.find(step => step.id === 'first_pour');
  assert.match(firstPour.instruction, /90°C/);
  assert.match(firstPour.instruction, /大水流快速、均匀注水/);
  assert.match(firstPour.instruction, /累计到 50g 后停水/);
  const nextPour = guide.steps.find(step => step.id === 'next_pour');
  assert.match(nextPour.instruction, /第二段用大水流注入 120g，累计 170g/);
  assert.match(nextPour.instruction, /第三段水流更大、更快，注入 70g，累计 240g 后停水/);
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
