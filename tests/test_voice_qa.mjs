import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {VoiceQA, voicePriority, readVoiceResponse, VOICE_LINE_LIMIT, VOICE_TOTAL_LIMIT} from '../src/coffee_helper/static/voice-qa.js';
import {RTCVoice, RTCPreview, monitorMicrophone} from '../src/coffee_helper/static/rtc-voice.js';
import {completionTiming} from '../src/coffee_helper/static/brew-timing.js';
import {HttpTransport, SmartTransport} from '../src/coffee_helper/static/http-transport.js';

const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return {promise, resolve, reject}; };
const tick = () => new Promise(resolve => setImmediate(resolve));
const speechFrame = value => new Float32Array(320).fill(value);
function rig({grant, module, aec = true, supported = true, recordingDestination} = {}) {
  const state = {available: true, session: 's', phase: 'rinse', pours: 0, timer_deadline: null};
  const requests = [], grants = [], items = [], views = [], nodes = [], sources = [], sinks = [], timers = new Map();
  let clock = 0, timerId = 0, constraints, moduleOptions;
  const makeStream = () => {
    const track = {stopped: false, getSettings: () => ({echoCancellation: aec}), stop() { this.stopped = true; }};
    return {track, getTracks: () => [track]};
  };
  class Worklet {
    constructor() { this.port = {postMessage: value => { this.gate = value; }}; nodes.push(this); }
    connect(to) { this.to = to; }
    disconnect() { this.disconnected = true; }
  }
  const context = {destination: {speaker: true},
    audioWorklet: {addModule: (path, options) => { assert.equal(path, '/static/voice-capture-processor.js'); moduleOptions = options; return module?.promise || Promise.resolve(); }},
    createMediaStreamSource: stream => { const source = {stream, connections: [], connect(to) { this.to = to; if (to.reject) throw Error('closed recording destination'); this.connections.push(to); }, disconnect() { this.disconnected = true; this.connections.length = 0; }}; sources.push(source); return source; },
    createGain: () => { const sink = {gain: {value: 1}, connect(to) { this.to = to; }, disconnect() { this.disconnected = true; }}; sinks.push(sink); return sink; },
  };
  const voice = new VoiceQA({snapshot: () => state, request: (path, options) => {
    const request = {...deferred(), path, ...options}; requests.push(request); return request.promise;
  }, enqueue: item => items.push(item), drop: () => { items.length = 0; }, render: view => views.push(view),
  context: () => context, recordingDestination, Worklet, media: {getSupportedConstraints: () => ({echoCancellation: supported}), getUserMedia: options => {
    constraints = options; const stream = makeStream(); grants.push(stream); return grant?.promise || Promise.resolve(stream);
  }}, now: () => clock, later: (callback, delay) => { const id = ++timerId; timers.set(id, {callback, at: clock + delay}); return id; }, cancelLater: id => timers.delete(id)});
  const advance = ms => { clock += ms; for (const [id, timer] of timers) if (timer.at <= clock) { timers.delete(id); timer.callback(); } };
  const feed = (value, count = 1, epoch) => { const node = nodes.at(-1); for (let i = 0; i < count; i++) node.port.onmessage?.({data: {samples: speechFrame(value), epoch: epoch ?? node.gate.epoch}}); };
  const turn = () => { feed(.04, 20); feed(0, 32); };
  const reply = (index, audio = 'YQ==') => requests[index].resolve({question: '怎么注水？', answer: '缓慢注水', audio_b64: audio, context: {...state}});
  return {voice, state, requests, grants, items, views, nodes, sources, sinks, context, feed, turn, reply, advance,
    configure: () => voice.configure({enabled: true, max_seconds: 12, input_format: 'wav'}),
    get constraints() { return constraints; }, get moduleOptions() { return moduleOptions; }};
}

// The same microphone capture feeds questions and an opted-in recording.
// Closing capture disconnects both paths, and each reopen attaches once.
{
  const destination = {recording: true}, r = rig({recordingDestination: () => destination});
  r.configure(); await r.voice.start();
  assert.equal(r.grants.length, 1);
  assert.deepEqual(r.sources[0].connections, [r.nodes[0], destination]);
  assert.ok(!r.sources[0].connections.includes(r.context.destination));
  r.voice.outputChanged(true); assert.equal(r.sources[0].connections.length, 2, 'record user speech during assistant playback');
  r.voice.outputChanged(false);
  for (const [close, reopen] of [
    [() => r.voice.toggleMute(), () => r.voice.toggleMute()],
    [() => r.voice.setHidden(true), () => r.voice.setHidden(false)],
    [() => {r.state.available = false; return r.voice.sync();}, () => {r.state.available = true; return r.voice.sync();}],
  ]) {
    const previous = r.sources.at(-1), count = r.grants.length;
    await close(); assert.ok(previous.disconnected); assert.deepEqual(previous.connections, []);
    await reopen(); assert.equal(r.grants.length, count + 1);
    assert.deepEqual(r.sources.at(-1).connections, [r.nodes.at(-1), destination]);
  }
  const last = r.sources.at(-1); r.voice.stop();
  assert.ok(last.disconnected); assert.deepEqual(last.connections, []);
  assert.ok(r.grants.every(stream => stream.track.stopped));
}
{
  const r = rig(); r.configure(); await r.voice.start();
  assert.deepEqual(r.sources[0].connections, [r.nodes[0]], 'no opt-in means no recording branch'); r.voice.stop();
  const unavailable = rig({recordingDestination: () => ({reject: true})});
  unavailable.configure(); await unavailable.voice.start();
  assert.equal(unavailable.voice.status, 'listening');
  unavailable.turn(); assert.equal(unavailable.requests.length, 1); unavailable.voice.stop();
  const grant = deferred(), denied = rig({grant, recordingDestination: () => ({recording: true})});
  denied.configure(); const opening = denied.voice.start(); grant.reject(Error('denied')); await opening;
  assert.equal(denied.sources.length, 0); assert.equal(denied.voice.status, 'unavailable');
  const module = deferred(), cancelled = rig({module, recordingDestination: () => ({recording: true})});
  cancelled.configure(); const pending = cancelled.voice.start(); await tick(); cancelled.voice.stop();
  module.resolve(); await pending; assert.equal(cancelled.sources.length, 0);
}

{
  const r = rig(); r.configure(); await tick(); assert.equal(r.grants.length, 0);
  await r.voice.start(); assert.equal(r.voice.status, 'listening');
  assert.equal(r.constraints.audio.channelCount, 1); assert.equal(r.moduleOptions.credentials, 'same-origin');
  assert.equal(r.sources[0].to, r.nodes[0]); assert.equal(r.nodes[0].to, r.sinks[0]);
  assert.equal(r.sinks[0].gain.value, 0); assert.equal(r.sinks[0].to, r.context.destination);
  const renders = r.views.length; r.feed(0, 100); assert.equal(r.views.length, renders);
  r.turn(); assert.equal(r.requests.length, 1); assert.equal(r.voice.status, 'thinking');
  assert.equal(r.requests[0].path, '/api/live/s/voice'); assert.equal(r.requests[0].headers['Content-Type'], 'audio/wav');
  const wav = new DataView(await r.requests[0].body.arrayBuffer()); assert.equal(wav.getUint32(24, true), 16000);
  assert.ok(wav.getUint32(40, true) <= 12 * 32000);
  r.turn(); assert.equal(r.requests.length, 1);
  r.reply(0); await tick(); assert.equal(r.items.length, 1);
  const first = r.items[0].turn;
  r.voice.outputChanged(true); r.voice.speaking(first); r.turn(); assert.equal(r.requests.length, 1);
  r.voice.outputChanged(false); r.voice.ended(first); r.turn(); assert.equal(r.requests.length, 1);
  r.advance(319); r.turn(); assert.equal(r.requests.length, 1);
  r.advance(1); r.turn(); assert.equal(r.requests.length, 2);
  r.reply(1, null); await tick(); r.advance(320); assert.equal(r.voice.status, 'listening');
  assert.equal(r.grants.length, 1); r.voice.stop(); assert.ok(r.grants[0].track.stopped);
  assert.equal(r.voice.capture, null); assert.equal(r.voice.detector.frames.length, 0);
  assert.ok(r.views.some(view => view.clear));
}
{
  const r = rig(); await r.voice.start(); assert.equal(r.grants.length, 0);
  r.configure(); await tick(); assert.equal(r.grants.length, 1); assert.equal(r.voice.status, 'listening');
  await r.voice.toggleMute(); assert.ok(r.grants[0].track.stopped);
  r.state.available = false; await r.voice.sync(); r.state.available = true; await r.voice.sync();
  assert.equal(r.grants.length, 1); assert.equal(r.voice.status, 'muted');
  await r.voice.toggleMute(); assert.equal(r.grants.length, 2);
  await r.voice.setHidden(true); assert.ok(r.grants[1].track.stopped);
  await r.voice.setHidden(false); assert.equal(r.grants.length, 3);
  r.state.available = false; await r.voice.sync(); assert.ok(r.grants[2].track.stopped);
  r.state.available = true; await r.voice.sync(); assert.equal(r.grants.length, 4);
  r.voice.stop();
}
for (const cancel of [r => r.voice.stop(), r => r.voice.setHidden(true), r => r.voice.toggleMute(), r => {r.state.available = false; return r.voice.sync();}]) {
  const grant = deferred(), r = rig({grant}); r.configure(); const starting = r.voice.start();
  await cancel(r); grant.resolve(r.grants[0]); await starting;
  assert.ok(r.grants[0].track.stopped); assert.equal(r.nodes.length, 0); assert.equal(r.voice.capture, null);
}
{
  const module = deferred(), r = rig({module}); r.configure(); const starting = r.voice.start(); await tick();
  assert.ok(!r.grants[0].track.stopped); r.voice.stop();
  assert.ok(r.grants[0].track.stopped, 'stop while Worklet module is loading');
  module.resolve(); await starting; assert.equal(r.nodes.length, 0);
}
{
  const grant = deferred(), r = rig({grant}); r.configure(); const starting = r.voice.start();
  r.state.session = 'new'; const next = r.voice.sync(); grant.resolve(r.grants[0]); await starting; await next;
  assert.equal(r.voice.capture.session, 'new'); r.voice.stop();
}
{
  const r = rig(); r.configure(); await r.voice.start();
  const epoch = r.nodes[0].gate.epoch; r.feed(.04, 10); assert.equal(r.voice.capturing, true);
  r.voice.invalidate(); r.voice.outputChanged(true); r.feed(.04, 100, epoch); assert.equal(r.voice.capturing, false);
  r.voice.outputChanged(false); r.advance(320); r.turn(); assert.equal(r.requests.length, 1);
  const pending = r.requests[0]; r.voice.invalidate(); assert.ok(pending.signal.aborted);
  r.reply(0); await tick(); assert.equal(r.items.length, 0);
  r.turn(); assert.equal(r.requests.length, 2);
  r.state.phase = 'grounds'; r.reply(1); await tick(); assert.equal(r.items.length, 1);
  r.state.phase = 'first_pour'; await r.voice.sync(); assert.equal(r.items.length, 0);
  r.turn(); const request = r.requests.at(-1); await r.voice.setHidden(true); assert.ok(request.signal.aborted);
  r.reply(r.requests.length - 1); await tick(); assert.equal(r.items.length, 0);
  r.voice.stop();
}
{
  const grant = deferred(), r = rig({grant}); r.configure();
  let wakes = 0; r.voice.wake = () => {wakes++;};
  const starting = r.voice.start(); await tick();
  assert.equal(r.voice.canStartReminder(), false, 'reminders wait while microphone capture is opening');
  grant.resolve(r.grants[0]); await starting;
  assert.equal(r.voice.canStartReminder(), false, 'reminders wait for the first quiet observation after capture opens');
  r.advance(239); assert.equal(r.voice.canStartReminder(), false);
  r.advance(1); assert.equal(r.voice.canStartReminder(), true); assert.equal(wakes, 1, 'quiet gate wakes queued reminders');
  r.feed(.04); assert.equal(r.voice.canStartReminder(), false);
  r.voice.stop();
}
{
  const grant = deferred(), r = rig({grant}); r.configure(); const start = r.voice.start(); grant.reject(Error('denied')); await start;
  assert.equal(r.voice.status, 'unavailable'); await r.voice.sync(); assert.equal(r.grants.length, 1);
  const unsupported = rig(); unsupported.voice.Worklet = null; unsupported.configure(); await unsupported.voice.start();
  assert.equal(unsupported.grants.length, 0);
  const legacy = rig(); legacy.voice.configure({enabled: true, input_format: 'webm'}); await legacy.voice.start();
  assert.equal(legacy.grants.length, 0);
}

const elements = new Map();
const element = id => { if (!elements.has(id)) elements.set(id, {textContent: '', disabled: false, dataset: {},
  children: [], lastElementChild: {}, pause() {}, querySelectorAll: () => [], querySelector: () => null, prepend(row) {this.children.unshift(row);}, setAttribute() {}}); return elements.get(id); };
const source = readFileSync(new URL('../src/coffee_helper/static/app.js', import.meta.url), 'utf8');
const code = source.replace(/^import .*;\n/gm, '').replace('const booted=boot();', 'const booted=Promise.resolve();').split('function button(label,handler)')[0];
const ctx = vm.createContext({createStageLiveView:()=>null,VoiceQA, RTCVoice, RTCPreview, monitorMicrophone, completionTiming, HttpTransport, SmartTransport, voicePriority, location: {search: '', protocol: 'https:', host: 'testserver'}, URLSearchParams, document: {getElementById: element, createElement: () => ({textContent: ''}), querySelectorAll: () => [], hidden: false}, navigator: {},
  setTimeout, setInterval, clearTimeout, clearInterval, queueMicrotask, AbortController, atob, Uint8Array, performance: {now: () => 0}, WebSocket: {OPEN: 1}, console});
vm.runInContext(code + `
async function refreshRecordings() {}
globalThis.h={voice,receiveSpeech,playNext,
 setup(context){active=true;sessionId='s';sourceKind='camera';startAt=0;currentState={phase:'rinse',pours:0};audioContext=context;audioBus={bus:true};speechReady.add('clip');speechBuffers.set('clip',Promise.resolve({}));},
 playing:()=>playing,queue:()=>queue,bus:()=>audioBus,api,state,haltPlaying,appendEvent,
 captureSends(fn){const prior=send;send=fn;return ()=>{send=prior;};},
 recorder(value){recording=value;},destination(value){audioDestination=value;},
 startFailure(promise){active=false;selectedBeanId='ethiopia_74110';library={};identity={};prepareAudio=()=>promise;return start();},
  stop,session(value){sessionId=value;void voice.sync();},
 initial(value){currentState=value;},current:()=>currentState,
 clock(t){startAt=-t*1000;},
 invalidateState(){currentState.phase='grounds';void voice.sync();},
 csrf(value){identity={csrf:value};},
 cacheAudio(url,buffer){speechBuffers.set(url,buffer);speechReady.add(url);},
 reset(){voice.stop();haltPlaying('stopped');voice.detector.reset();queue=[];heard.clear();},
 addVoice(){voice.enabled=true;voice.started=true;voice.failed=false;voice.turn={session:'s',replyVersion:JSON.stringify(['s','rinse',0,null]),pending:1,received:true,final:true};queue.push({kind:'voice',turn:voice.turn,audio:'YQ=='});},
};`, ctx);
const h = ctx.h;
const speech = (key, priority = 0, payload = {}) => ({event: {key, priority, phase: 'rinse', t: 0, payload}, expires_at: 100, audio: {url: 'clip'}});
function playbackContext(decode, {startError = false} = {}) {
  const nodes = [];
  return {nodes, currentTime: 0, destination: {speaker: true}, decodeAudioData: () => decode?.promise || Promise.resolve({}),
    createGain: () => ({connections: [], gain: {value: 1, cancelScheduledValues() {}, setValueAtTime(v) {this.value=v;}, linearRampToValueAtTime(v) {this.value=v;}},
      connect(to) {this.connections.push(to);}, disconnect() {this.disconnected=true;}}),
    createBufferSource: () => {const node = {connections: [], connect(to) {this.connections.push(to);}, disconnect() {}, start() {if (startError) throw Error('source failed'); this.started = true;}, stop() {this.stopped = true;}}; nodes.push(node); return node;}};
}
{
  const context = playbackContext(); h.setup(context); h.addVoice(); await h.playNext();
  assert.deepEqual(context.nodes[0].connections, [h.bus()]); assert.equal(h.voice.output, true);
  h.reset(); h.receiveSpeech(speech('shared-coach')); await tick();
  assert.equal(context.nodes[1].connections[0], h.playing().gain);
  assert.deepEqual(h.playing().gain.connections, [h.bus()]);
  h.reset(); h.voice.enabled = true; h.voice.started = true; h.voice.status = 'listening';
  h.receiveSpeech(speech('idle-listening')); await tick(); assert.equal(h.playing().item.event.key, 'idle-listening');
}
for (const mode of ['onset', 'active', 'thinking', 'decoded', 'playing']) {
  h.reset(); const decode = mode === 'decoded' ? deferred() : null, context = playbackContext(decode); h.setup(context);
  h.voice.enabled = true; h.voice.started = true;
  let old;
  if (['decoded', 'playing'].includes(mode)) {h.addVoice(); old = h.playNext(); if (mode === 'playing') await old;}
  else if (mode === 'onset') h.voice.detector.push(speechFrame(.04));
  else if (mode === 'active') {h.voice.detector.active = true; h.voice.detector.frames = [speechFrame(.04)]; h.voice.status = 'speech';}
  else {h.voice.turn = {session: 's', controller: new AbortController()}; h.voice.status = 'thinking';}
  const pending = h.voice.turn?.controller;
  h.queue().push(speech('routine-behind'));
  h.receiveSpeech(speech(`critical-${mode}`, 2)); await tick();
  assert.ok(h.voice.blocking); assert.ok(!h.playing() || h.playing().item.kind === 'voice');
  if (pending) assert.equal(pending.signal.aborted, false);
  if (decode) {decode.resolve({}); await old; assert.equal(context.nodes.length, 1);}
  const answer = h.playing(); for (let i = 0; i < 10; i++) h.receiveSpeech(speech(`bounded-${mode}-${i}`));
  assert.equal(h.queue().filter(q => q.kind !== 'voice').length, 3); assert.equal(h.playing(), answer);
}
{
  h.reset(); const decode = deferred(), context = playbackContext(); h.setup(context);
  const pending = speech('coach-pending'); pending.audio.url = 'pending'; h.cacheAudio('pending', decode.promise); h.queue().push(pending);
  const old = h.playNext(); h.receiveSpeech(speech('coach-critical', 3)); await tick(); const critical = h.playing();
  decode.reject(Error('bad stale decode')); await old; assert.equal(h.playing(), critical); assert.equal(context.nodes.length, 1);
  const answer = '保留文字回答'; element('voiceAnswer').textContent = answer;
  h.receiveSpeech(speech('preserve-caption', 3)); assert.equal(element('voiceAnswer').textContent, answer);
  h.reset();
}

const encoder = new TextEncoder();
const part = (index = 0, final = false, extra = {}) => ({type: 'audio', index, final,
  question: '怎么注水？', answer: '缓慢注水', context: {session: 's', phase: 'rinse', pours: 0, timer_deadline: null}, audio_b64: 'YQ==', ...extra});
function wire(type = 'application/x-ndjson') {
  let controller, cancelled = false;
  const response = new Response(new ReadableStream({start(value) {controller = value;}, cancel() {cancelled = true;}}), {headers: {'Content-Type': type}});
  return {response, send: value => controller.enqueue(encoder.encode(typeof value === 'string' ? value : JSON.stringify(value) + '\n')),
    close: () => controller.close(), get cancelled() {return cancelled;}};
}

// Drive the actual fetch helper and the actual single-bus playback queue.
for (const gap of [false, true]) {
  h.reset(); const context = playbackContext(); h.setup(context);
  h.voice.enabled = true; h.voice.started = true; h.voice.failed = false;
  const stream = wire(); let fetched;
  ctx.fetch = async (path, options) => {fetched = {path, ...options}; return stream.response;};
  h.csrf('test-csrf');
  const submitting = h.voice.submit(speechFrame(.04));
  await tick(); stream.send(part()); await tick();
  assert.equal(context.nodes.length, 1); assert.equal(context.nodes[0].started, true, 'first clip plays before final arrives');
  assert.equal(fetched.headers.Accept, 'application/x-ndjson'); assert.equal(fetched.headers['X-CSRF-Token'], 'test-csrf');
  assert.equal(fetched.credentials, 'same-origin');
  const turn = h.voice.turn;
  if (gap) {
    context.nodes[0].onended(); await tick();
    assert.equal(h.voice.turn, turn); assert.equal(h.voice.blocking, true);
    h.receiveSpeech(speech('routine-during-gap')); await tick(); assert.equal(h.playing(), null);
  }
  stream.send(part(1, true)); stream.close(); await submitting; await tick();
  assert.equal(h.voice.turn, turn, 'EOF does not release a pending last clip');
  if (!gap) {
    assert.equal(context.nodes.length, 1, 'no overlapping speakers');
    assert.equal(h.queue().filter(value => value.kind === 'voice').length, 1);
    context.nodes[0].onended(); await tick();
  }
  assert.equal(context.nodes.length, 2); assert.equal(context.nodes[1].started, true);
  assert.equal(h.playing().item.index, 1);
  assert.ok(context.nodes.every(node => node.connections[0] === h.bus()));
  context.nodes[1].onended(); await tick(); assert.equal(h.voice.turn, null);
  h.reset();
}

// Every reminder, including a timer, defers across decode and streaming gaps.
for (const mode of ['playing', 'gap', 'decode']) {
  h.reset(); const decode = mode === 'decode' ? deferred() : null, context = playbackContext(decode); h.setup(context);
  h.voice.enabled = true; h.voice.started = true; h.voice.failed = false;
  const stream = wire(); ctx.fetch = async () => stream.response;
  const submitting = h.voice.submit(speechFrame(.04)); await tick(); stream.send(part()); await tick();
  const turn = h.voice.turn;
  if (mode === 'gap') {context.nodes[0].onended(); await tick();}
  h.receiveSpeech(speech(`stream-critical-${mode}`, 3));
  h.receiveSpeech(speech(`stream-timer-${mode}`, 2, {timer_deadline: null})); await tick();
  assert.equal(turn.controller.signal.aborted, false); assert.equal(stream.cancelled, false);
  assert.equal(h.voice.turn, turn);
  if (decode) {decode.resolve({}); await tick();}
  stream.send(part(1, true)); stream.close(); await submitting; await tick();
  if (mode !== 'gap') {context.nodes[0].onended(); await tick();}
  assert.equal(h.playing().item.kind, 'voice');
  context.nodes[1].onended(); await tick();
  assert.equal(h.voice.turn, null); assert.equal(h.playing().item.event.key, `stream-critical-${mode}`);
  h.reset();
}

// Capture gate stays closed across gaps, EOF, and the last clip's echo tail.
{
  const r = rig(); r.configure(); await r.voice.start(); r.turn();
  const request = r.requests[0]; request.onPart(part()); const turn = r.voice.turn;
  assert.equal(r.nodes[0].gate.enabled, false);
  r.voice.outputChanged(true); r.voice.outputChanged(false); r.voice.ended(turn);
  r.advance(1000); assert.equal(r.nodes[0].gate.enabled, false);
  request.onPart(part(1, true)); request.resolve({streamed: true}); await tick();
  r.voice.outputChanged(true); assert.equal(r.nodes[0].gate.enabled, false);
  r.voice.outputChanged(false); r.voice.ended(turn); r.advance(319);
  assert.equal(r.nodes[0].gate.enabled, false); r.advance(1); assert.equal(r.nodes[0].gate.enabled, true);
  r.voice.stop();
}

// Streaming framing, UTF-8 boundaries, legacy JSON, limits and cancellation.
{
  const parts = [], controller = new AbortController();
  const bytes = encoder.encode(JSON.stringify(part(0, true)) + '\n');
  // Use a byte stream to split Chinese characters across arbitrary fetch reads.
  const response = new Response(new ReadableStream({start(c) {for (const byte of bytes) c.enqueue(Uint8Array.of(byte)); c.close();}}), {headers: {'Content-Type': 'application/x-ndjson; charset=utf-8'}});
  await readVoiceResponse(response, {signal: controller.signal, onPart: value => parts.push(value)});
  assert.equal(parts[0].question, part().question);
  const legacy = wire('application/json'); const old = readVoiceResponse(legacy.response, {signal: controller.signal, onPart: () => assert.fail()});
  legacy.send(JSON.stringify(part(0, true))); legacy.close(); assert.equal((await old).audio_b64, 'YQ==');
}
for (const records of [
  [part(1, true)], [part(), part()], [part(0, true), part(1, true)], [part(), part(1, false)],
  [part()], [part(0, true, {audio_b64: '@@@@'})], [part(0, true, {final: 'true'})],
  ['{bad json}\n'], ['\n'], [part(), {type: 'error', status: 503}],
]) {
  const stream = wire(); const reading = readVoiceResponse(stream.response, {signal: new AbortController().signal, onPart() {}});
  const rejection = assert.rejects(reading);
  records.forEach(record => stream.send(record)); stream.close(); await rejection; assert.equal(stream.cancelled || !stream.response.body.locked, true);
}
for (const size of [VOICE_LINE_LIMIT + 1, VOICE_TOTAL_LIMIT + 1]) {
  const stream = wire(); const reading = readVoiceResponse(stream.response, {signal: new AbortController().signal, onPart() {}});
  const rejection = assert.rejects(reading, /过大/); stream.send('x'.repeat(size)); await rejection; assert.equal(stream.cancelled, true);
}
{
  const stream = wire(), controller = new AbortController();
  const reading = readVoiceResponse(stream.response, {signal: controller.signal, onPart() {assert.fail();}});
  controller.abort(); await assert.rejects(reading, {name: 'AbortError'}); assert.equal(stream.cancelled, true);
}
for (const change of [value => {value.context.session = 'other';}, value => {value.context.phase = 'done';}, value => {value.index = 1;}]) {
  const r = rig(); r.configure(); await r.voice.start(); r.turn(); const value = part(); change(value);
  assert.throws(() => r.requests[0].onPart(value));
  assert.equal(r.voice.turn, null); assert.equal(r.items.length, 0); assert.equal(r.requests[0].signal.aborted, true);
  r.voice.stop();
}

// Explicit cancellation after final has arrived removes every pending clip.
for (const cancel of [() => h.voice.invalidate(), () => h.voice.stop(), () => h.voice.setHidden(true), () => h.voice.toggleMute(),
  () => {h.initial({...h.current(), connection_gap: true}); return h.voice.sync();}, () => h.session('other')]) {
  h.reset(); const context = playbackContext(); h.setup(context);
  h.voice.enabled = true; h.voice.started = true; h.voice.failed = false; h.voice.hidden = false; h.voice.muted = false;
  h.voice.capture = {session: 's', node: {port: {postMessage() {}}, disconnect() {}}};
  const stream = wire(); ctx.fetch = async () => stream.response;
  const submitting = h.voice.submit(speechFrame(.04)); await tick(); stream.send(part()); await tick();
  stream.send(part(1, true)); stream.close(); await submitting;
  const turn = h.voice.turn, ended = context.nodes[0].onended;
  assert.equal(h.queue().filter(value => value.kind === 'voice').length, 1);
  cancel(); await tick(); ended(); await tick();
  assert.equal(turn.controller.signal.aborted, true); assert.equal(context.nodes[0].stopped, true);
  assert.equal(h.voice.turn, null); assert.equal(h.queue().filter(value => value.kind === 'voice').length, 0);
  assert.ok(context.nodes.length <= 2, 'a late ended callback cannot replay a cancelled part');
  h.reset();
}

// Once the first source starts, visual progress cannot cut off either part or
// the streaming gap. Only reminders relevant after the full answer may play.
for (const mode of ['playing', 'gap']) {
  h.reset(); const context = playbackContext(); h.setup(context);
  h.voice.enabled = true; h.voice.started = true; h.voice.failed = false; h.voice.hidden = false; h.voice.muted = false;
  h.voice.capture = {session: 's', node: {port: {postMessage() {}}, disconnect() {}}};
  const stream = wire(); ctx.fetch = async () => stream.response;
  const submitting = h.voice.submit(speechFrame(.04)); await tick(); stream.send(part()); await tick();
  const turn = h.voice.turn;
  assert.equal(turn.playbackStarted, true);
  h.queue().push(speech('old-phase-reminder'));
  if (mode === 'gap') {context.nodes[0].onended(); await tick();}
  const advance = (phase, pours, deadline, prefix) => {
    h.clock(deadline);
    h.state({phase, pours, label: phase, remaining: 0, target_pours: 2,
      timer: {deadline, key: `${prefix}-timer`}, valid_reminders: [`${prefix}-critical`, `${prefix}-timer`]});
    const critical = speech(`${prefix}-critical`, 3); critical.event.phase = phase;
    const timer = speech(`${prefix}-timer`, 2, {timer_deadline: deadline}); timer.event.phase = phase; timer.event.t = deadline;
    h.receiveSpeech(critical); h.receiveSpeech(timer);
  };
  advance('grounds', 1, 0, 'first-progress'); await tick();
  assert.equal(h.voice.turn, turn); assert.equal(turn.controller.signal.aborted, false);
  assert.equal(stream.cancelled, false);
  if (mode === 'playing') assert.equal(context.nodes[0].stopped, undefined);
  assert.ok(!h.playing() || h.playing().item.kind === 'voice');
  stream.send(part(1, true)); stream.close(); await submitting; await tick();
  if (mode === 'playing') {context.nodes[0].onended(); await tick();}
  assert.equal(h.playing().item.index, 1); assert.equal(context.nodes.length, 2);
  advance('first_pour', 2, 5, 'final-progress'); await tick();
  assert.equal(h.voice.turn, turn); assert.equal(context.nodes[1].stopped, undefined);
  assert.equal(h.playing().item.kind, 'voice'); assert.equal(context.nodes.length, 2);
  context.nodes[1].onended(); await tick();
  await new Promise(resolve => setTimeout(resolve, 250)); await h.playNext();
  assert.equal(h.voice.turn, null); assert.equal(h.playing().item.event.key, 'final-progress-critical');
  context.nodes[2].onended(); await tick();
  assert.equal(h.playing().item.event.key, 'final-progress-timer');
  h.reset();
}

// Progress still invalidates queued or decoding replies before source.start.
for (const mode of ['queued', 'decoding', 'start-failed']) {
  h.reset(); const decode = deferred(), context = playbackContext(mode === 'start-failed' ? null : decode, {startError: mode === 'start-failed'}); h.setup(context);
  h.addVoice(); const turn = h.voice.turn;
  if (mode === 'start-failed') await h.playNext();
  const pending = mode === 'decoding' ? h.playNext() : null;
  h.invalidateState(); await tick(); decode.resolve({}); if (pending) await pending;
  assert.equal(turn.playbackStarted, undefined); assert.equal(h.voice.turn, null);
  assert.equal(context.nodes.length, mode === 'start-failed' ? 1 : 0);
  assert.ok(context.nodes.every(node => !node.started)); assert.equal(h.queue().filter(item => item.kind === 'voice').length, 0);
  h.reset();
}

// A terminal state conflict after a visual advance drains only audio already
// accepted for the speaking turn. An absent final part is never invented.
for (const mode of ['playing', 'gap']) {
  h.reset(); const context = playbackContext(); h.setup(context);
  h.voice.enabled = true; h.voice.started = true; h.voice.failed = false;
  h.voice.capture = {session: 's', node: {port: {postMessage() {}}, disconnect() {}}};
  const stream = wire(); ctx.fetch = async () => stream.response;
  const submitting = h.voice.submit(speechFrame(.04)); await tick(); stream.send(part()); await tick();
  const turn = h.voice.turn;
  if (mode === 'gap') {context.nodes[0].onended(); await tick();}
  h.invalidateState();
  const reminder = speech(`conflict-${mode}`, 3); reminder.event.phase = 'grounds'; h.receiveSpeech(reminder);
  stream.send({type: 'error', status: 409}); await submitting; await tick();
  assert.equal(turn.final, false); assert.equal(turn.received, true); assert.equal(turn.controller.signal.aborted, false);
  assert.equal(context.nodes.length, mode === 'gap' ? 2 : 1);
  assert.equal(h.queue().filter(item => item.kind === 'voice').length, 0);
  if (mode === 'playing') {
    assert.equal(h.voice.turn, turn); assert.equal(context.nodes[0].stopped, undefined);
    assert.equal(h.playing().item.kind, 'voice');
    context.nodes[0].onended(); await tick();
  }
  await new Promise(resolve => setTimeout(resolve, 250)); await h.playNext();
  assert.equal(h.voice.turn, null); assert.equal(h.playing().item.event.key, `conflict-${mode}`);
  assert.equal(context.nodes.length, 2); h.reset();
}

for (const failure of ['terminal', 'unchanged-409', 'decode', 'context', 'session', 'index', 'final', 'action']) {
  h.reset(); const decode = failure === 'decode' ? deferred() : null, context = playbackContext(decode); h.setup(context);
  h.voice.enabled = true; h.voice.started = true; h.voice.failed = false;
  h.voice.capture = {session: 's', node: {port: {postMessage() {}}, disconnect() {}}};
  const stream = wire(); ctx.fetch = async () => stream.response;
  const submitting = h.voice.submit(speechFrame(.04)); await tick(); stream.send(part()); await tick();
  const turn = h.voice.turn;
  if (!['decode', 'unchanged-409'].includes(failure)) h.invalidateState();
  if (failure === 'decode') decode.reject(Error('invalid audio'));
  else if (failure === 'terminal') stream.send({type: 'error', status: 503});
  else if (failure === 'unchanged-409') stream.send({type: 'error', status: 409});
  else if (failure === 'context' || failure === 'session') stream.send(part(1, true, {context: {...part().context, [failure === 'context' ? 'phase' : 'session']: 'stale'}}));
  else if (failure === 'index') stream.send(part(0, true));
  else if (failure === 'final') stream.send(part(1, false));
  else stream.send(part(1, true, {action: {type: 'grounds_added', id: turn.id, from: 'grounds', to: 'first_pour'}}));
  await submitting; await tick();
  assert.equal(h.voice.turn, null); assert.equal(turn.controller.signal.aborted, true);
  assert.equal(stream.cancelled, true); assert.equal(h.playing(), null);
  assert.equal(h.queue().filter(value => value.kind === 'voice').length, 0);
  if (failure !== 'decode') assert.equal(context.nodes[0].stopped, true);
  h.reset();
}

// A state change before the next part also closes the old turn without relying
// on the caller to run sync first.
{
  const r = rig(); r.configure(); await r.voice.start(); r.turn();
  r.requests[0].onPart(part()); r.state.phase = 'grounds';
  assert.throws(() => r.requests[0].onPart(part(1, true)));
  assert.equal(r.voice.turn, null); assert.equal(r.items.length, 0); assert.equal(r.requests[0].signal.aborted, true);
  r.voice.stop();
}

// Request abort/timeout retain their signal wiring until the reader finishes,
// then remove the listener and clear the timer on success and failure.
{
  const originalSet = ctx.setTimeout, originalClear = ctx.clearTimeout;
  for (const mode of ['success', 'abort', 'timeout', 'remaining-timeout', 'terminal-error']) {
    const scheduled = new Map(); let id = 0;
    ctx.setTimeout = (callback, delay) => {const handle = ++id; scheduled.set(handle, {callback, delay}); return handle;};
    ctx.clearTimeout = handle => scheduled.delete(handle);
    const stream = wire(), controller = new AbortController(); let fetchSignal, listeners = 0;
    const signal = {get aborted() {return controller.signal.aborted;},
      addEventListener(...args) {listeners++; controller.signal.addEventListener(...args);},
      removeEventListener(...args) {listeners--; controller.signal.removeEventListener(...args);}};
    ctx.fetch = async (_path, options) => {fetchSignal = options.signal; return stream.response;};
    const request = h.api('/api/live/s/voice', {signal, timeout: mode === 'remaining-timeout' ? 53000 : undefined, onPart() {}});
    const result = mode === 'success' ? request : assert.rejects(request);
    await tick(); assert.equal(listeners, 1); assert.equal(scheduled.size, 1);
    if (mode === 'success') {stream.send(part(0, true)); stream.close();}
    if (mode === 'abort') controller.abort();
    if (mode === 'timeout') {const timer = [...scheduled.values()][0]; assert.equal(timer.delay, 60000); timer.callback();}
    if (mode === 'remaining-timeout') {const timer = [...scheduled.values()][0]; assert.equal(timer.delay, 53000); timer.callback();}
    if (mode === 'terminal-error') stream.send({type: 'error', status: 503});
    await result; assert.equal(listeners, 0); assert.equal(scheduled.size, 0);
    if (['abort', 'timeout', 'remaining-timeout'].includes(mode)) {assert.equal(fetchSignal.aborted, true); assert.equal(stream.cancelled, true);}
  }
  ctx.setTimeout = originalSet; ctx.clearTimeout = originalClear;
}
// Onset during coach decode releases its reservation before the decode settles.
{
  h.reset(); const decode = deferred(), context = playbackContext(); h.setup(context);
  h.voice.enabled = true; h.voice.started = true; h.voice.failed = false;
  const pending = speech('slow-coach'); pending.audio.url = 'slow'; h.cacheAudio('slow', decode.promise);
  h.receiveSpeech(pending); await tick(); assert.ok(h.playing());
  h.voice.detector.push(speechFrame(.04)); h.voice.reserve();
  assert.equal(h.playing(), null); assert.equal(h.queue().length, 1);
  h.addVoice(); h.voice.detector.reset(); h.queue().sort((a,b) => voicePriority(b)-voicePriority(a));
  await h.playNext(); const answer = h.playing();
  decode.resolve({}); await tick(); assert.equal(h.playing(), answer);
  assert.equal(context.nodes.length, 1); h.reset();
}
// Expired and irrelevant queued reminders disappear; a valid coach follows Q&A.
{
  h.reset(); const context = playbackContext(); h.setup(context); h.addVoice(); await h.playNext();
  const expired = speech('expired', 3); expired.expires_at = 1;
  const irrelevant = speech('irrelevant', 3); irrelevant.event.phase = 'done'; irrelevant.event.priority = 0;
  h.receiveSpeech(expired); h.receiveSpeech(irrelevant); h.receiveSpeech(speech('still-valid', 2));
  h.clock(2); context.nodes[0].onended(); await tick();
  assert.equal(h.playing().item.event.key, 'still-valid'); h.reset();
}

async function appRig(options = {}) {
  h.reset(); const r = rig(options), context = {...r.context, ...playbackContext()}; h.setup(context);
  for (const key of ['media', 'Worklet', 'now', 'later', 'cancelLater']) h.voice[key] = r.voice[key];
  h.voice.configure({enabled: true, input_format: 'wav', max_seconds: 12}); await h.voice.start();
  r.advance(240);
  const sends = []; ctx.fetch = async (path, options) => {
    if (!path.endsWith('/voice')) return new Response(new Uint8Array([0]));
    sends.push(options); return new Response(JSON.stringify(part(0, true)), {headers: {'Content-Type': 'application/json'}});
  };
  const feed = (value, count = 1, epoch) => {for (let i = 0; i < count; i++) {r.advance(20); r.feed(value, 1, epoch);}};
  h.receiveSpeech(speech('barge-coach')); await tick();
  assert.ok(h.playing(), 'barge coach must start after quiet observation');
  return {...r, context, sends, feed};
}
{
  const r = await appRig(), coach = h.playing();
  h.clock(101); // Admission expiry must not disable interruption of a live source.
  r.feed(0, 5); r.feed(.03125); r.feed(.04, 7);
  assert.ok(h.voice.confirmation); assert.equal(coach.gain.gain.value, 0);
  const oldEpoch = r.nodes[0].gate.epoch - 1;
  r.feed(.9, 10, oldEpoch); assert.equal(h.voice.coachPre.length, 13);
  r.feed(.04, 25);
  assert.equal(coach.node.stopped, true); assert.equal(h.playing(), null); assert.equal(h.voice.capturing, true);
  r.feed(.04, 10); r.feed(0, 24); await tick();
  assert.equal(r.sends.length, 1);
  const wav = new DataView(await r.sends[0].body.arrayBuffer());
  assert.equal(wav.getInt16(44 + 5 * 320 * 2, true), 1024, 'first syllable marker survives confirmation');
  assert.ok(wav.getUint32(40, true) <= 12 * 32000);
  assert.equal(h.playing().item.kind, 'voice'); assert.equal(r.nodes[0].gate.enabled, false);
  r.feed(.1, 100); assert.equal(r.sends.length, 1, 'Q&A is never bargeable');
  assert.deepEqual(h.playing().node.connections, [h.bus()]);
  assert.deepEqual(coach.gain.connections, [h.bus()]); h.reset();
}
{
  const r = await appRig(), coach = h.playing();
  for (let retry = 0; retry < 2; retry++) {
    r.feed(.1, 8); assert.ok(h.voice.confirmation);
    r.feed(.1, 17); r.feed(0, 33);
    assert.equal(r.sends.length, 0); assert.equal(h.playing(), coach);
    assert.equal(coach.node.stopped, undefined); assert.equal(coach.gain.gain.value, 1);
    assert.equal(h.voice.coachPre.length, 0); r.advance(1500);
  }
  r.feed(.1, 100); assert.equal(h.voice.confirmation, null);
  assert.equal(r.nodes[0].gate.enabled, false); assert.equal(r.sends.length, 0); h.reset();
}
for (const options of [{aec: false}, {aec: undefined, supported: false}, {aec: true, supported: false}]) {
  const r = await appRig(options), coach = h.playing();
  assert.equal(r.nodes[0].gate.enabled, false); assert.equal(element('voiceStatus').textContent, '播报');
  r.feed(.1, 200); assert.equal(h.playing(), coach); assert.equal(r.sends.length, 0); h.reset();
}
for (const mode of ['replace', 'mute', 'hidden', 'obsolete']) {
  const r = await appRig(), coach = h.playing(); r.feed(.04, 8); assert.ok(h.voice.confirmation);
  if (mode === 'replace') {h.haltPlaying('interrupted'); h.receiveSpeech(speech('replacement', 3));}
  if (mode === 'mute') await h.voice.toggleMute();
  if (mode === 'hidden') await h.voice.setHidden(true);
  if (mode === 'obsolete') {h.invalidateState(); r.feed(.04);}
  await tick(); assert.equal(h.voice.confirmation, null); assert.equal(h.voice.coachPre.length, 0);
  if (mode === 'replace') {
    for (let i = 0; i < 10 && !h.voice.canStartReminder(); i++) {r.advance(240); await tick();}
    await h.playNext();
  }
  const replacement = h.playing(); r.advance(1500);
  assert.equal(h.playing(), replacement); assert.equal(r.sends.length, 0);
  if (mode === 'replace') {
    assert.ok(replacement, 'queued reminder resumes after the quiet gate');
    assert.equal(replacement.gain.gain.value, 1);
  }
  h.reset(); h.voice.hidden = false;
}

for (const stage of ['candidate', 'confirmation']) {
  const r = await appRig(), coach = h.playing();
  h.receiveSpeech(speech(`after-natural-${stage}`));
  r.feed(0, 5); r.feed(.03125); r.feed(.04, stage === 'candidate' ? 6 : 7);
  if (stage === 'confirmation') r.feed(.04, 10);
  coach.node.onended(); await tick();
  assert.equal(h.playing(), null); assert.ok(h.voice.blocking); assert.ok(h.voice.settling);
  r.feed(.04, stage === 'candidate' ? 25 : 15);
  assert.equal(h.voice.settling, null); assert.equal(h.voice.capturing, true);
  r.feed(.04, 10); r.feed(0, 24); await tick();
  assert.equal(r.sends.length, 1); assert.equal(h.playing().item.kind, 'voice');
  const wav = new DataView(await r.sends[0].body.arrayBuffer());
  assert.equal(wav.getInt16(44 + 5 * 320 * 2, true), 1024, 'natural end preserves onset marker');
  h.reset();
}
for (const stage of ['candidate', 'confirmation']) {
  const r = await appRig(), coach = h.playing();
  h.receiveSpeech(speech(`after-echo-${stage}`)); r.feed(.1, stage === 'candidate' ? 7 : 8);
  coach.node.onended(); await tick(); assert.equal(h.playing(), null);
  r.feed(.1, 17); r.feed(0, 33); await tick();
  assert.equal(r.sends.length, 0); assert.equal(h.voice.settling, null);
  assert.equal(h.playing().item.event.key, `after-echo-${stage}`);
  assert.equal(h.playing().gain.gain.value, 1); h.reset();
}
for (const cancel of ['mute', 'hidden', 'stop', 'state']) {
  const r = await appRig(); r.feed(.04, 8); h.playing().node.onended();
  assert.ok(h.voice.settling);
  if (cancel === 'mute') await h.voice.toggleMute();
  if (cancel === 'hidden') await h.voice.setHidden(true);
  if (cancel === 'stop') h.voice.stop();
  if (cancel === 'state') h.invalidateState();
  assert.equal(h.voice.settling, null); assert.equal(h.voice.coachPre.length, 0);
  r.advance(1500); await tick(); assert.equal(r.sends.length, 0);
  h.reset(); h.voice.hidden = false;
}
{
  const r = await appRig(); r.feed(.04, 8);
  for (let i = 0; i < 200; i++) r.nodes[0].port.onmessage({data: {samples: speechFrame(.04), epoch: r.nodes[0].gate.epoch}});
  assert.equal(h.voice.coachPre.length, 100, 'candidate prerecord remains bounded under buffered delivery');
  assert.equal(r.sends.length, 0, 'sample count cannot bypass the wall-clock echo guard');
  h.reset();
}

for (const capped of [false, true]) {
  const r = await appRig();
  r.feed(.0625, 5); r.feed(0, 125);
  r.feed(.015625);
  for (let i = 0; i < 6; i++) {r.feed(.012, 4); r.feed(0, 2);}
  r.feed(.012, 3); assert.equal(h.voice.confirmation, null);
  r.feed(.04, 8); assert.ok(h.voice.confirmation); r.feed(.04, 25);
  assert.equal(h.voice.capturing, true);
  if (capped) r.feed(.04, 600);
  else {r.feed(.04, 10); r.feed(0, 24);}
  await tick(); assert.equal(r.sends.length, 1);
  const wav = new DataView(await r.sends[0].body.arrayBuffer());
  assert.equal(wav.getInt16(44 + 5 * 320 * 2, true), 512, '800ms quiet syllabic onset survives stronger late trigger');
  assert.ok(wav.getUint32(40, true) <= 12 * 32000);
  if (capped) assert.equal(wav.getUint32(40, true), 12 * 32000);
  for (let offset = 44; offset < wav.byteLength; offset += 2) assert.notEqual(wav.getInt16(offset, true), 2048, 'earlier separated coach echo is excluded');
  h.reset();
}

const staleError = () => Object.assign(Error('冲煮状态已变化，请重新提问'), {status: 409});
{
  const r = rig(); r.configure(); await r.voice.start(); r.turn(); const turn = r.voice.turn;
  r.advance(1200); r.state.phase = 'grounds'; r.requests[0].reject(staleError()); await tick();
  assert.equal(r.requests.length, 2); assert.equal(r.voice.turn, turn);
  assert.equal(r.requests[1].body, r.requests[0].body); assert.equal(r.requests[1].signal, r.requests[0].signal);
  assert.equal(r.requests[1].timeout, 58800); assert.equal(r.voice.text, '正在重新处理…');
  assert.equal(r.nodes[0].gate.enabled, false); assert.equal(r.voice.blocking, true);
  r.reply(1); await tick(); assert.equal(r.items.length, 1); assert.equal(r.items[0].turn, turn);
  r.voice.stop();
}
{
  const r = rig(); r.configure(); await r.voice.start(); r.turn();
  const views = r.views.length;
  r.requests[0].reject(staleError()); await tick(); r.requests[1].reject(staleError()); await tick();
  assert.equal(r.requests.length, 2); assert.equal(r.voice.turn, null); assert.equal(r.items.length, 0);
  assert.ok(r.views.some(view => view.warning === '冲煮进度已变化，请重新提问。'));
  assert.ok(r.views.slice(views).every(view => !view.clear), 'stale exhaustion preserves existing answer captions');
  r.advance(320); assert.equal(r.nodes[0].gate.enabled, true); assert.equal(r.voice.blocking, false); r.voice.stop();
}
{
  const r = rig(); r.configure(); await r.voice.start(); r.turn(); const turn = r.voice.turn;
  const error = Object.assign(Error('temporary'), {status: 502});
  r.requests[0].reject(error); await tick();
  assert.equal(r.requests.length, 2);
  assert.equal(r.requests[1].body, r.requests[0].body);
  assert.equal(r.requests[1].signal, r.requests[0].signal);
  assert.equal(r.requests[1].headers['X-Coffee-Turn-Id'], turn.id);
  assert.equal(r.voice.text, '正在重新处理…');
  r.reply(1); await tick(); assert.equal(r.items.length, 1); r.voice.stop();
}
{
  const r = rig(); r.configure(); await r.voice.start(); r.turn();
  const views = r.views.length;
  r.requests[0].reject(Object.assign(Error('temporary'), {status: 502})); await tick();
  r.requests[1].reject(Object.assign(Error('temporary'), {status: 502})); await tick();
  assert.equal(r.requests.length, 2); assert.equal(r.voice.turn, null);
  assert.ok(r.views.slice(views).some(view => view.warning === '语音服务暂时不可用，请重新提问。'));
  r.voice.stop();
}
{
  const r = rig(); r.configure(); await r.voice.start(); r.turn();
  const views = r.views.length;
  const error = Object.assign(Error('unheard'), {status: 422, detail: '没听清，请再说一次'});
  r.requests[0].reject(error); await tick();
  assert.equal(r.requests.length, 1); assert.equal(r.voice.turn, null);
  assert.ok(r.views.slice(views).some(view => view.warning === '没听清，请再说一次'));
  r.voice.stop();
}
{
  const r = rig(); r.configure(); await r.voice.start(); r.turn();
  const turn = r.voice.turn;
  r.requests[0].onPart(part(0, false, {state_bound: false})); await tick();
  assert.equal(r.items.length, 1); assert.equal(turn.stateBound, false);
  r.state.phase = 'grounds'; await r.voice.sync();
  assert.equal(r.voice.turn, turn); assert.equal(r.voice.valid(turn), true);
  assert.equal(r.items.length, 1, 'knowledge audio survives visual progress');
  r.voice.stop();
}
{
  const r = rig(); r.configure(); await r.voice.start(); r.turn();
  r.requests[0].onPart(part(0, false, {state_bound: false}));
  assert.throws(() => r.requests[0].onPart(part(1, true, {state_bound: true})));
  assert.equal(r.voice.turn, null); assert.equal(r.items.length, 0); r.voice.stop();
}
for (const mode of ['stop', 'mute', 'reconnect', 'deadline', 'unknown409', '401', '404', '429', 'transport', 'audio']) {
  const r = rig(); r.configure(); await r.voice.start(); r.turn();
  if (mode === 'stop') r.voice.stop();
  if (mode === 'mute') await r.voice.toggleMute();
  if (mode === 'reconnect') {r.state.available = false; await r.voice.sync();}
  if (mode === 'deadline') r.advance(8000);
  if (mode === 'audio') r.requests[0].onPart(part());
  const error = mode === 'unknown409' ? Object.assign(Error('other conflict'), {status: 409}) :
    ['401', '404', '429'].includes(mode) ? Object.assign(Error('denied'), {status: Number(mode)}) :
    mode === 'transport' ? Error('network') : staleError();
  r.requests[0].reject(error); await tick(); assert.equal(r.requests.length, 1, `no retry: ${mode}`);
  r.voice.stop();
}

const groundsState = () => ({phase: 'grounds', pours: 0, timer_deadline: null});
const targetState = () => ({phase: 'first_pour', pours: 0, timer_deadline: null});
const actionReply = id => part(0, true, {question: '我加入咖啡粉了', answer: '请开始首次注水',
  context: {session: 's', ...targetState()}, action: {type: 'grounds_added', id, from: 'grounds', to: 'first_pour'}});
const ids = new Set();
// Use actual HTTP parsing, state() and the playback queue in the VM. The action
// ID always echoes the random request ID, never a deterministic test fixture.
for (const format of ['application/json', 'application/x-ndjson']) for (const order of ['state-first', 'voice-first']) {
  h.reset(); const r = rig(), context = {...r.context, ...playbackContext()}; h.setup(context);
  for (const key of ['media', 'Worklet', 'now', 'later', 'cancelLater']) h.voice[key] = r.voice[key];
  h.voice.configure({enabled: true, input_format: 'wav'}); await h.voice.start();
  const origin = groundsState(); h.initial(origin);
  const stream = wire(format); let headers;
  ctx.fetch = async (_path, options) => {headers = options.headers; return stream.response;};
  const submitting = h.voice.submit(speechFrame(.04)); await tick();
  const id = headers['X-Coffee-Turn-Id'];
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.ok(!ids.has(id)); ids.add(id); assert.equal(headers['X-Coffee-Input-Phase'], 'grounds');
  const target = {...targetState(), timer: null, remaining: null, label: '首次注水', target_pours: 2};
  const old = speech('grounds-reminder'); old.event.phase = 'grounds'; h.queue().push(old);
  if (order === 'state-first') h.state(target);
  const reply = actionReply(id);
  const before = element('voiceAnswer').textContent;
  stream.send(format === 'application/json' ? JSON.stringify(reply) : reply); stream.close();
  await submitting; await tick();
  if (order === 'voice-first') {
    assert.equal(h.current(), origin, 'voice response never writes app state');
    assert.equal(context.nodes.length, 0); assert.equal(element('voiceAnswer').textContent, before);
    assert.ok(h.voice.turn.held); assert.equal(h.voice.turn.pending, 0); assert.ok(h.voice.blocking);
    h.state(target); await tick();
  }
  assert.equal(h.current(), target); assert.equal(context.nodes.length, 1);
  assert.equal(context.nodes[0].started, true); assert.equal(element('voiceAnswer').textContent, reply.answer);
  assert.equal(h.queue().length, 0, 'phase update removes old reminders');
  h.state(target); await tick(); assert.equal(context.nodes.length, 1, 'repeated state never duplicates audio');
  context.nodes[0].onended(); await tick(); assert.equal(h.voice.turn, null); h.reset();
}

for (const change of [
  v => {v.action.id = 'wrong';}, v => {v.action.from = 'rinse';}, v => {v.action.to = 'done';},
  v => {v.action.type = 'other';}, v => {v.context.session = 'other';},
  v => {v.context.phase = 'grounds';}, v => {v.context.pours = 1;},
  v => {v.context.timer_deadline = 5;}, v => {delete v.context.timer_deadline;},
  v => {v.final = false;}, v => {delete v.action;},
]) {
  const r = rig(); Object.assign(r.state, groundsState()); r.configure(); await r.voice.start(); r.turn();
  const turn = r.voice.turn, reply = actionReply(turn.id); change(reply);
  assert.throws(() => r.requests[0].onPart(reply));
  assert.equal(r.voice.turn, null); assert.equal(r.items.length, 0); assert.equal(turn.controller.signal.aborted, true);
  r.voice.stop();
}
for (const mode of ['onset-phase', 'beyond', 'session']) {
  const r = rig(); r.configure(); await r.voice.start();
  if (mode !== 'onset-phase') Object.assign(r.state, groundsState());
  r.turn(); const turn = r.voice.turn;
  Object.assign(r.state, mode === 'beyond' ? {phase: 'pouring', pours: 1} : targetState());
  if (mode === 'session') r.state.session = 'new';
  assert.throws(() => r.requests[0].onPart(actionReply(turn.id)));
  assert.equal(r.items.length, 0); assert.equal(r.voice.turn, null); r.voice.stop();
}
for (const mode of ['mute', 'hidden', 'stop', 'disconnect', 'timeout', 'beyond', 'session', 'request-error']) {
  const r = rig(); Object.assign(r.state, groundsState()); r.configure(); await r.voice.start(); r.turn();
  const turn = r.voice.turn;
  r.requests[0].onPart(actionReply(turn.id));
  if (mode === 'request-error') r.requests[0].reject(Error('stream failed'));
  else r.requests[0].resolve({streamed: true});
  await tick();
  if (mode === 'mute') await r.voice.toggleMute();
  if (mode === 'hidden') await r.voice.setHidden(true);
  if (mode === 'stop') r.voice.stop();
  if (mode === 'disconnect') {r.state.available = false; await r.voice.sync();}
  if (mode === 'timeout') r.advance(3000);
  if (mode === 'beyond') {r.state.phase = 'pouring'; await r.voice.sync();}
  if (mode === 'session') {r.state.session = 'other'; await r.voice.sync();}
  assert.equal(r.voice.turn, null); assert.equal(turn.held, null); assert.equal(turn.controller.signal.aborted, true);
  Object.assign(r.state, targetState()); await r.voice.sync(); r.advance(5000);
  assert.equal(r.items.length, 0); assert.ok(!r.views.some(v => v.answer === '请开始首次注水')); r.voice.stop();
}
// Phase binds at first accepted onset, even if the server state changes before
// the recording ends or the stale-jitter retry is sent.
{
  const r = rig(); Object.assign(r.state, groundsState()); r.configure(); await r.voice.start();
  r.feed(.04); Object.assign(r.state, targetState()); r.feed(.04, 19); r.feed(0, 32);
  assert.equal(r.requests[0].headers['X-Coffee-Input-Phase'], 'grounds');
  r.requests[0].reject(staleError()); await tick();
  assert.equal(r.requests[1].headers['X-Coffee-Turn-Id'], r.requests[0].headers['X-Coffee-Turn-Id']);
  assert.equal(r.requests[1].headers['X-Coffee-Input-Phase'], 'grounds'); r.voice.stop();
}
{
  const r = await appRig();
  h.playing().item.event.phase = 'grounds';
  h.initial(groundsState()); r.feed(.04, 8); assert.ok(h.voice.confirmation);
  r.feed(.04, 25); assert.equal(h.voice.capturing, true);
  h.initial(targetState());
  r.feed(.04, 10); r.feed(0, 24); await tick();
  assert.equal(r.sends[0].headers['X-Coffee-Input-Phase'], 'grounds'); h.reset();
}
{
  const r = rig(); Object.assign(r.state, groundsState()); r.configure(); await r.voice.start(); r.turn();
  Object.assign(r.state, targetState());
  const reply = actionReply('wrong-id');
  assert.throws(() => r.requests[0].onPart(reply), 'invalid action is rejected even when context matches current state');
  assert.equal(r.items.length, 0); r.voice.stop();
}

// Authoritative user confirmation replaces the current instruction immediately,
// while obsolete delayed reminders remain in history and the recording log.
{
  h.reset(); const context = playbackContext(); h.setup(context); h.voice.enabled = false;
  h.initial(groundsState()); const logs = [];
  h.recorder({log: (type, value) => logs.push({type, value})});
  const event = (key, t, text, phase = 'grounds') => ({kind: 'speech', key, t, text, phase, priority: 1});
  h.appendEvent(event('grounds', 201, '接下来加入咖啡粉…'));
  assert.equal(element('message').textContent, '接下来加入咖啡粉…');
  const history = [...element('events').children];
  const target = {...targetState(), observed_steps: {grounds: 'user_reported'}, label: '首次注水',
    timer: null, remaining: null, target_pours: 2, pending_actions: ['paper_checked']};
  h.state(target);
  assert.equal(h.current(), target); assert.equal(element('phase').textContent, '首次注水');
  assert.equal(element('message').textContent, '已按你的确认记录加粉完成。');
  assert.equal(element('pendingActions').textContent, '请检查滤纸主要纸面已润湿并撑开');
  assert.deepEqual(element('events').children, history);
  assert.equal(logs.at(-1).type, 'assistant.phase'); assert.equal(logs.at(-1).value.state, target);
  for (const [i, key] of ['grounds', 'grounds_wait'].entries()) {
    const late = event(key, 202 + i, '仍在等待加粉');
    const logCount = logs.length, historyCount = element('events').children.length;
    h.appendEvent(late);
    assert.equal(element('message').textContent, '已按你的确认记录加粉完成。');
    assert.equal(element('events').children.length, historyCount + 1);
    assert.ok(element('events').children[0].textContent.includes(late.text));
    assert.equal(logs.length, logCount + 1); assert.equal(logs.at(-1).type, 'assistant.event');
    assert.equal(logs.at(-1).value.event, late);
    h.appendEvent(late);
    assert.equal(logs.length, logCount + 1, 'existing event deduplication is preserved');
    assert.equal(element('events').children.length, historyCount + 1);
  }
  h.appendEvent(event('first', 204, '请准备首次注水', 'first_pour'));
  assert.equal(element('message').textContent, '请准备首次注水');
  h.state(target); assert.equal(element('message').textContent, '请准备首次注水', 'repeated state preserves relevant instruction');
  h.appendEvent(event('start', 205, '欢迎开始冲煮', 'acquire'));
  assert.equal(element('message').textContent, '欢迎开始冲煮', 'initial greeting remains visible');
  h.appendEvent({kind: 'diagnostic', key: 'check', t: 206});
  assert.equal(logs.at(-1).type, 'assistant.event'); assert.equal(element('message').textContent, '欢迎开始冲煮');
  assert.equal(context.nodes.length, 0, 'state and text events never create unsolicited audio');
  h.recorder(null); h.reset();
  for (const [from, observed] of [['grounds', 'observed'], ['rinse', 'user_reported']]) {
    h.initial({...groundsState(), phase: from}); element('message').textContent = '保留相关提示';
    h.state({...target, observed_steps: {grounds: observed}});
    assert.equal(element('message').textContent, '保留相关提示');
  }
  h.initial(groundsState());
  h.appendEvent(event('grounds_wait', 207, '请加入咖啡粉'));
  assert.equal(element('message').textContent, '请加入咖啡粉', 'grounds reminders remain visible during grounds');
  h.initial({...target, phase: 'wait', pours: 1});
  element('message').textContent = '闷蒸中';
  h.appendEvent(event('grounds_wait', 208, '请加入咖啡粉'));
  assert.equal(element('message').textContent, '闷蒸中', 'confirmed progress also protects later steps from delayed text');
  h.reset();
}

assert.equal((source.match(/createMediaStreamDestination\(/g) || []).length, 1);
assert.ok(source.includes('audioStream:audioDestination.stream'));
{
  const destination = {recording: true}; h.destination(destination);
  for (const metadata of [undefined, {}, {microphone_opt_in: false}, {microphone_opt_in: true}]) {
    h.recorder(metadata ? {meta: metadata} : null);
    assert.equal(h.voice.recordingDestination(), metadata?.microphone_opt_in ? destination : null);
  }
  h.recorder(null);
}
assert.ok(source.includes('voice.setHidden(document.hidden)'));
{
  h.reset(); h.recorder(null);
  for (const save of [true, false]) {
    element('saveData').checked = save; element('recordMic').checked = true;
    const audio = deferred(), starting = h.startFailure(audio.promise); await tick();
    assert.equal(element('saveData').disabled, true); assert.equal(element('recordMic').disabled, true);
    audio.reject(Error('audio initialization failed')); await starting;
    assert.equal(element('saveData').disabled, false);
    assert.equal(element('recordMic').disabled, !save, 'startup failure restores the recording controls');
  }
  element('saveData').checked = true; element('recordMic').disabled = true;
  await h.stop(); assert.equal(element('recordMic').disabled, false, 'normal stop restores microphone option');
}
assert.ok(!/voiceStart|voiceSend/.test(source));
const html = readFileSync(new URL('../src/coffee_helper/static/index.html', import.meta.url), 'utf8');
assert.match(html, /id="recordMic"[^>]*>同时录入麦克风/);
assert.match(html.match(/<input[^>]*id="recordMic"[^>]*>/)[0], /checked/);
assert.ok(!/开始提问|结束并发送/.test(html));
console.log('Voice QA: absolute Q&A priority, onset/decode/stream races, bounded coaches, AEC confirmation/prerecord/echo-only/retry/lifecycle, shared bus and cancellation passed');

{
  const context = playbackContext();
  h.setup(context);
  const phase = {phase:'acquire', pours:0, target_pours:3, remaining:null,
    pending_actions:[], proactive_context:{phase_since:0, turn:0}};
  h.initial(phase);
  const payload = {proactive:true, phase_since:0, turn:0, pours:0, pending_actions:[]};
  const opening = speech('start', 2, payload);
  opening.event.phase='acquire';
  h.receiveSpeech(opening);
  await tick();
  assert.equal(h.playing().item.event.payload.proactive, true);
  h.state({...phase, phase:'paper', proactive_context:{phase_since:1, turn:0}});
  assert.equal(h.playing(), null, 'a proactive welcome is invalidated by a phase change');
  h.receiveSpeech(opening);
  assert.equal(h.queue().length, 0);

  const followup = speech('paper', 2, {...payload, phase_since:1});
  followup.event.phase='paper';
  h.receiveSpeech(followup);
  await tick();
  assert.ok(h.playing());
  h.voice.reserve();
  assert.equal(h.playing(), null, 'user onset stops a proactive follow-up');
  assert.equal(h.queue().length, 0);
  h.state({...phase, phase:'paper', proactive_context:{phase_since:1, turn:1}});
  h.receiveSpeech(followup);
  assert.equal(h.queue().length, 0, 'the preceding conversation turn stays discarded');
  h.reset();
}


for (const key of ['early', 'overflow']) {
  const context = playbackContext();
  h.setup(context);
  const phase = {phase:'pouring', pours:1, pending_actions:[], valid_reminders:[key],
    proactive_context:{phase_since:3, turn:0}};
  h.initial(phase);
  const warning = speech(key, 3, {proactive:true, correction:true,
    phase_since:3, turn:0, pours:1, pending_actions:[]});
  warning.event.phase = 'pouring';
  h.queue().push(warning);
  h.state({...phase, valid_reminders:[]});
  await h.playNext();
  assert.equal(h.playing(), null, 'resolved same-phase correction is discarded from the queue');
  assert.equal(context.nodes.length, 0);
  h.initial(phase);
  h.receiveSpeech(warning);
  await tick();
  assert.equal(h.playing()?.item.event.key, key, 'current correction can play');
  h.state({...phase, valid_reminders:[]});
  assert.equal(h.playing(), null, 'resolved same-phase correction stops during playback');
  h.reset();
}

{
  h.setup(playbackContext());
  const phase={phase:'paper',pours:0,target_pours:3,remaining:null,pending_actions:[],
    visual_health:{status:'lost',revision:7},proactive_context:{phase_since:1,turn:0,visual_revision:7}};
  h.initial(phase);
  const warning=speech('visual-alert',2,{proactive:true,visual_alert:true,phase_since:1,turn:0,pours:0,pending_actions:[],visual_revision:7});
  warning.event.phase='paper';
  h.receiveSpeech(warning);await tick();
  assert.ok(h.playing(),'current visual alert can play');
  h.state({...phase,visual_health:{status:'ok',revision:8},proactive_context:{phase_since:1,turn:0,visual_revision:8}});
  assert.equal(h.playing(),null,'recovered visual health cancels old warning audio');
  h.receiveSpeech(warning);
  assert.equal(h.queue().length,0,'old visual revision cannot replay');
  h.reset();
}

{
  h.setup(playbackContext());
  const phase={phase:'rinse',pours:0,target_pours:3,remaining:null,pending_actions:[],
    visual_health:{status:'lost',revision:4},proactive_context:{phase_since:0,turn:0,visual_revision:4}};
  h.initial(phase);
  h.voice.hidden=false;h.voice.muted=false;
  h.voice.capture={session:'s',listening:false,stream:{getTracks:()=>[]},node:{disconnect(){},port:{postMessage(){}}}};
  h.addVoice();
  await h.playNext();
  const current=h.playing();
  const alert=speech('visual-alert-during-answer',2,{proactive:true,visual_alert:true,phase_since:0,turn:0,pours:0,pending_actions:[],visual_revision:4});
  h.receiveSpeech(alert);
  assert.equal(h.playing(),current,'a visual alert must not interrupt the user answer');
  assert.ok(h.queue().some(item=>item.event?.key==='visual-alert-during-answer'),'retain visual alert until answer finishes');
  h.state({...phase,visual_health:{status:'ok',revision:5},proactive_context:{phase_since:0,turn:0,visual_revision:5}});
  assert.equal(h.playing(),current,'visual recovery must not interrupt the user answer');
  assert.equal(h.queue().filter(item=>item.event?.payload?.visual_alert).length,0,'discard obsolete queued alert after recovery');
  h.reset();
}

{
  const receipts=[];
  const restoreSend=h.captureSends(value=>receipts.push(value));
  h.setup(playbackContext());
  const phase={phase:'rinse',pours:0,target_pours:3,remaining:null,pending_actions:[],
    visual_health:{status:'lost',revision:10},proactive_context:{phase_since:0,turn:0,visual_revision:10}};
  h.initial(phase);
  const alert=(id)=>speech('visual-lost',2,{proactive:true,visual_alert:true,visual_alert_id:id,
    phase_since:0,turn:0,pours:0,pending_actions:[],visual_revision:10});
  h.voice.hidden=false;h.voice.muted=false;
  h.voice.capture={session:'s',listening:false,stream:{getTracks:()=>[]},node:{disconnect(){},port:{postMessage(){}}}};
  h.addVoice();await h.playNext();
  h.receiveSpeech(alert('queued-visual-alert'));
  h.voice.reserve();
  assert.equal(receipts.filter(r=>r.speech_id==='queued-visual-alert'&&r.state==='discarded').length,1);
  h.receiveSpeech(alert('queued-visual-alert'));
  assert.equal(h.queue().length,0,'discarded alert ID is not replayed');
  h.reset();
  h.setup(playbackContext());h.initial(phase);
  h.receiveSpeech(alert('played-visual-alert'));await tick();
  h.haltPlaying('ended');
  assert.deepEqual(receipts.filter(r=>r.visual_alert_id==='played-visual-alert').map(r=>r.state),['started','ended']);
  h.receiveSpeech(alert('played-visual-alert'));await tick();
  assert.equal(h.playing(),null);
  h.reset();restoreSend();
}
