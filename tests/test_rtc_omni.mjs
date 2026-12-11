import assert from 'node:assert/strict';
import {test} from 'node:test';
import {OmniClient, decodePCM} from '../src/coffee_helper/static/rtc-omni.js';

function fixture() {
  const client = new OmniClient({});
  const sent = [], messages = [], events = [];
  client.epoch = 1;
  client.node = {port: {postMessage: event => messages.push(event)}};
  client.socket = {readyState: 1, send: event => sent.push(JSON.parse(event))};
  client.context = {currentTime: 2, getOutputTimestamp: () => ({contextTime: 2})};
  for (const name of ['audioStart','audioEnd','playbackStarted','playbackEnded','chat'])
    client.on(name, event => events.push({name,...event}));
  return {client,sent,messages,events};
}

test('WMP2 session.init echo does not complete the initial configuration', () => {
  const client = new OmniClient({});
  client.requireWmp2 = true;
  client.videoEnableSent = false;
  client.initialConfigUpdated = false;
  const errors = [];
  client.on('error', event => errors.push(event));
  client.fail = error => { throw error; };
  client.handle({type: 'session.updated', session: {video_enabled: true}});
  assert.equal(client.initialConfigUpdated, false);
  client.handle({type: 'session.updated', session: {video_enabled: false}});
  assert.equal(client.initialConfigUpdated, true);
  client.initialConfigUpdated = false;
  client.handle({type: 'session.updated', session: {system_prompt: 'brew'}});
  assert.equal(client.initialConfigUpdated, true);
  client.handle({type: 'error', message: 'tool rejected'});
  assert.deepEqual(errors, [{message: 'tool rejected', recoverable: true}]);
  assert.throws(() => client.handle({type: 'error', code: 'session_preparation_failed', message: 'down'}));
});

test('audio receipt is emitted only after the rendered clock reaches the output samples', () => {
  const {client,sent,events} = fixture();
  client.handle({type:'response.utterance', utterance_id:'u',response_id:'r',text:'你好'});
  client.handle({type:'response.audio.delta',epoch:1,utterance_id:'u',response_id:'r',sample_offset:0,sampling_rate:22050,audio:'AQACAA=='});
  assert.equal(sent.length,0);
  client.pendingAcks.set('u',[{played_samples:2,context_end:3}]);
  client.flushAcks(); assert.equal(sent.length,0);
  client.context.getOutputTimestamp = () => ({contextTime:4});
  client.flushAcks();
  assert.deepEqual(sent,[{type:'playback.ack',epoch:1,utterance_id:'u',played_samples:2}]);
  assert.equal(events.filter(x=>x.name==='playbackStarted').length,1);
  client.handle({type:'response.done',response_id:'r'});
  assert.equal(events.filter(x=>x.name==='playbackEnded').length,0);
  client.handle({type:'playback.completed',utterance_id:'u'});
  assert.equal(events.filter(x=>x.name==='playbackEnded'&&x.reason==='completed').length,1);
});

test('clear drops old audio and prevents late chunks from reviving an interrupted utterance', () => {
  const {client,messages,events} = fixture();
  client.handle({type:'response.utterance',utterance_id:'u',response_id:'r',text:'现在注水'});
  const unit=client.units.get('u');unit.started=true;unit.rate=22050;
  client.handle({type:'playback.clear',epoch:2,response_ids:['r']});
  client.handle({type:'response.audio.delta',epoch:1,utterance_id:'u',response_id:'r',sample_offset:0,sampling_rate:22050,audio:'AQACAA=='});
  assert.equal(messages.filter(x=>x.type==='audio').length,0);
  assert.equal(client.units.size,0);
  assert.equal(events.filter(x=>x.name==='playbackEnded'&&x.reason==='interrupted').length,1);
});

test('PCM16 decodes signed little endian samples', () => {
  assert.deepEqual([...decodePCM('AIAAQP9/')],[-1,.5,32767/32768]);
  assert.throws(()=>decodePCM('AQ=='),/Invalid PCM16/);
});

test('committed native ASR exposes immutable text and item identity to the coffee conversation', () => {
  const {client,events} = fixture();
  client.handle({type:'input_audio_transcription.committed',item_id:'asr-1',turn_id:'turn-1',
    record:{current:{text:'我选柑橘绿茶',rejected:false}}});
  const chat = events.find(event=>event.name==='chat');
  assert.deepEqual(chat, {name:'chat',0:{id:'asr-1',role:'user',content:'我选柑橘绿茶'}});
});

function captionFixture() {
  const box = fixture();
  box.captions = [];
  box.client.on('userCaption', event => box.captions.push(event));
  return box;
}

function finalized(text, start, end, {seq = 1, revision = 3, epoch = 1} = {}) {
  const current = {text, rejected: false};
  if (start != null) Object.assign(current, {start_sample: start, end_sample: end});
  return {type:'input_audio_transcription.finalized', sequence: seq, epoch,
    source_identity:{epoch, input_revision: revision}, record:{current}};
}

test('updated previews replace one another before finalization without committing a turn', () => {
  const {client, captions, events} = captionFixture();
  const update = {type: 'input_audio_transcription.updated'};
  client.handle({...update, text: '我选'});
  client.handle({...update, provisional_text: '我选杏子', text: '旧候选'});
  client.handle({...update, provisional_text: '被拒绝', rejected: true});
  client.handle({...update, provisional_text: '  '});
  assert.deepEqual(captions.map(event => event.text), ['我选', '我选杏子']);
  client.handle(finalized('我选杏子红茶', 0, 640));
  assert.equal(captions.at(-1).text, '我选杏子红茶');
  assert.equal(events.some(event => event.name === 'chat'), false);
});

test('finalized fragments stitch, then a covering span replaces them, and commit clears the buffer', () => {
  const {client, captions, events} = captionFixture();
  client.handle(finalized('我今天想喝', 353408, 420000, {seq:1}));
  client.handle(finalized('埃塞俄比亚', 420000, 490000, {seq:2}));
  client.handle(finalized('这一支', 490000, 547328, {seq:3}));
  assert.deepEqual(captions.map(item => item.text), [
    '我今天想喝', '我今天想喝埃塞俄比亚', '我今天想喝埃塞俄比亚这一支',
  ]);
  assert.ok(captions.every(item => item.provisional === true));
  client.handle(finalized('埃塞俄比亚这一支。', 420000, 547328, {seq:8}));
  assert.equal(captions.at(-1).text, '我今天想喝埃塞俄比亚这一支。');
  client.handle(finalized('我今天想喝埃塞俄比亚这一支。', 353408, 547328, {seq:9}));
  assert.equal(captions.at(-1).text, '我今天想喝埃塞俄比亚这一支。');
  client.handle({type:'input_audio_transcription.committed', item_id:'asr-9',
    record:{current:{text:'我今天想喝埃塞俄比亚这一支。', rejected:false}}});
  assert.equal(events.find(event => event.name === 'chat')[0].content, '我今天想喝埃塞俄比亚这一支。');
  client.handle(finalized('下一句', 600000, 610000, {seq:1}));
  assert.equal(captions.at(-1).text, '下一句');
});

test('caption scope follows epoch and input revision, and playback.clear drops the buffer', () => {
  const {client, captions} = captionFixture();
  client.handle(finalized('我今天想喝', 1, 10));
  client.handle({type:'input_audio_transcription.finalized', sequence:2,
    source_identity:{epoch:1, input_revision:3},
    record:{current:{text:'噪声', rejected:true, start_sample:10, end_sample:20}}});
  client.handle({type:'input_audio_transcription.finalized', sequence:3,
    source_identity:{epoch:1, input_revision:3},
    record:{current:{text:'', rejected:false, start_sample:20, end_sample:30}}});
  client.handle(finalized('埃塞', 10, 20, {seq:4}));
  assert.deepEqual(captions.map(item => item.text), ['我今天想喝', '我今天想喝埃塞']);
  client.handle(finalized('换一支', 1, 8, {seq:1, revision:4}));
  assert.equal(captions.at(-1).text, '换一支');
  client.handle(finalized('新一轮', 1, 8, {seq:1, revision:4, epoch:2}));
  assert.equal(captions.at(-1).text, '新一轮');
  client.handle({type:'playback.clear', epoch:2, response_id:'r'});
  client.handle(finalized('重新说', 1, 8, {seq:2, revision:4, epoch:2}));
  assert.equal(captions.at(-1).text, '重新说');
});

test('workflow task_cancelled and barge-in playback.clear preserve in-progress provisional captions', () => {
  const {client, captions} = captionFixture();
  client.epoch = 3;
  client.handle(finalized('我已经放入', 100, 200, {seq:1, revision:5, epoch:3}));
  client.handle({type:'playback.clear', epoch:3, response_id:'workflow-1', reason:'task_cancelled'});
  client.handle({type:'playback.clear', epoch:3, response_id:'workflow-2', reason:'assistant_listening'});
  client.handle({type:'input_audio_transcription.finalized', sequence:2, epoch:3,
    source_identity:{epoch:3, input_revision:5},
    record:{current:{text:'好滤纸了', start_sample:200, end_sample:320}}});
  assert.equal(captions.at(-1).text, '我已经放入好滤纸了');
  // Hotword hallucinations remain filtered from updated/finalized previews.
  const before = captions.length;
  client.handle({type:'input_audio_transcription.updated', provisional_text:'滤纸，滤杯，分享壶，润纸水，手冲胡'});
  assert.equal(captions.length, before);
});

test('finalized text without sample bounds replaces the caption and the joined text stays within 300 characters', () => {
  const {client, captions} = captionFixture();
  client.handle(finalized('我今天想喝', 1, 10));
  client.handle(finalized('我今天想喝埃塞俄比亚这一支。'));
  assert.equal(captions.at(-1).text, '我今天想喝埃塞俄比亚这一支。');
  client.handle(finalized('。'));
  assert.equal(captions.at(-1).text, '。');
  client.handle(finalized('甲'.repeat(200), 1, 10, {seq:1, revision:8}));
  client.handle(finalized('乙'.repeat(200), 10, 20, {seq:2, revision:8}));
  assert.equal(captions.at(-1).text.length, 300);
  assert.equal(captions.at(-1).text, '甲'.repeat(200) + '乙'.repeat(100));
});

function camera(client) {
  const draws = [];
  client.videoTrack = {readyState: 'live'};
  client.video = {videoWidth: 1280, videoHeight: 720, readyState: 2};
  client.canvas = {
    getContext: () => ({fillRect: (...args) => draws.push(['background', ...args]),
      drawImage: (...args) => draws.push(['frame', ...args.slice(1)])}),
    toBlob: callback => callback(new Blob([new Uint8Array([255,216,255,217])], {type:'image/jpeg'})),
  };
  return draws;
}

test('video bootstrap precedes readiness and later video uses the audio capture clock', async () => {
  const {client,sent,messages} = fixture();
  const draws = camera(client);
  client.handle({type:'session.updated',epoch:1});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(sent.length,1);
  assert.deepEqual(sent[0],{type:'input_video_frame.append',capture_us:0,jpeg:'/9j/2Q=='});
  assert.deepEqual(draws[1],['frame',0,0,960,540]);
  assert.equal(messages.length,0,'bootstrap must not begin microphone capture');
  client.handle({type:'session.updated',epoch:1});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(sent.length,1,'only one successful bootstrap is sent');
  client.handle({type:'session.ready',epoch:1});
  assert.equal(messages.at(-1).type,'start');
  client.active=true;client.origin=performance.now()-1100;
  await client.captureVideo();
  assert.ok(sent[1].capture_us>=1100000);
});

test('camera encoding drops stale frames and yields to an audio backlog', async () => {
  const {client,sent} = fixture();
  camera(client);client.active=true;client.origin=performance.now()-1000;
  client.captureQueue.push({}, {}, {}, {});
  await client.captureVideo();assert.equal(sent.length,0);
  client.captureQueue=[];
  let finish;
  client.canvas.toBlob=callback=>{finish=callback;};
  const capture=client.captureVideo();
  await client.captureVideo();
  client.origin=performance.now()-1800;
  finish(new Blob([new Uint8Array([255,216,255,217])]));
  await capture;
  assert.equal(sent.length,0,'an aged frame is dropped after async encoding');
  assert.equal(client.frameBusy,false);
});

test('normal scheduled audio packets do not starve ongoing video', async () => {
  const {client,sent} = fixture();
  camera(client);client.active=true;client.origin=performance.now()-1000;
  for (let i=0; i<5; i++) client.captureQueue.push({start_sample: 17600 + i*320, mic: new Float32Array(320)});
  await client.captureVideo();
  assert.equal(sent.length,1);
  assert.equal(sent[0].type,'input_video_frame.append');
  assert.ok(sent[0].capture_us>=1000000);
  assert.equal(client.captureQueue.length,5,'camera keeps the scheduled audio packets intact');
  client.socket.bufferedAmount=32769;
  await client.captureVideo();
  assert.equal(sent.length,1,'queued socket bytes still suppress another video frame');
});

test('openVideo encodes a 960 by 540 frame and later frames yield while audio units are active', async () => {
  const previous = {document: globalThis.document, MediaStream: globalThis.MediaStream};
  const qualities = [];
  const video = {
    readyState: 2, videoWidth: 1280, videoHeight: 720, srcObject: null,
    async play() {},
  };
  const canvas = {
    width: 0, height: 0,
    getContext: () => ({fillStyle: '', fillRect() {}, drawImage() {}}),
    toBlob(callback, _type, quality) {
      qualities.push(quality);
      callback(new Blob([Uint8Array.of(255, 216, 255, 217)], {type: 'image/jpeg'}));
    },
  };
  globalThis.MediaStream = class { constructor(tracks) { this.tracks = tracks; } };
  globalThis.document = {createElement: tag => tag === 'canvas' ? canvas : video};
  const {client, sent} = fixture();
  try {
    await client.openVideo({readyState: 'live'});
    assert.equal(canvas.width, 960);
    assert.equal(canvas.height, 540);
    assert.deepEqual(qualities, [0.78]);
    client.active = true;
    client.origin = performance.now() - 1000;
    client.units.set('speaking', {});
    await client.captureVideo(true);
    assert.deepEqual(sent, [{type: 'input_video_frame.append', capture_us: 0, jpeg: '/9j/2Q=='}]);
    await client.captureVideo(false);
    assert.equal(sent.length, 1);
    assert.deepEqual(qualities, [0.78], 'a busy audio unit must not encode another frame');
    client.units.clear();
    await client.captureVideo(false);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].type, 'input_video_frame.append');
    assert.ok(sent[1].capture_us >= 1000000);
    assert.deepEqual(qualities, [0.78, 0.78]);
  } finally {
    if (previous.document === undefined) delete globalThis.document;
    else globalThis.document = previous.document;
    if (previous.MediaStream === undefined) delete globalThis.MediaStream;
    else globalThis.MediaStream = previous.MediaStream;
  }
});

test('encodeJpeg steps from 0.78 to 0.42 and rejects a frame above 240 KiB', async () => {
  const {client} = fixture();
  const qualities = [];
  const sizes = [];
  client.video = {videoWidth: 1280, videoHeight: 720, readyState: 2};
  client.canvas = {
    getContext: () => ({fillStyle: '', fillRect() {}, drawImage() {}}),
    toBlob(callback, _type, quality) {
      qualities.push(quality);
      const size = sizes[qualities.length - 1];
      callback({size, async arrayBuffer() { return Uint8Array.of(255, 216, 255, 217).buffer; }});
    },
  };
  sizes.push(130 * 1024, 130 * 1024, 80 * 1024);
  await client.encodeJpeg();
  assert.deepEqual(qualities, [0.78, 0.6, 0.42]);
  qualities.length = 0;
  sizes.length = 0;
  sizes.push(250 * 1024, 250 * 1024, 250 * 1024);
  await assert.rejects(() => client.encodeJpeg(), /编码失败/);
  assert.deepEqual(qualities, [0.78, 0.6, 0.42]);
});

test('Omni crops only its encoded frames and restores full framing when focus is reset', async () => {
  const {client} = fixture();
  const drawn = [];
  client.video = {videoWidth: 1920, videoHeight: 1080, readyState: 2};
  client.canvas = {
    getContext: () => ({fillRect() {}, drawImage(_video, ...coords) {drawn.push(coords);}}),
    toBlob(callback) {
      callback(new Blob([Uint8Array.of(255, 216, 255, 217)], {type: 'image/jpeg'}));
    },
  };
  client.bootstrapJpeg = 'old-frame';
  const region = [.25, .25, .5, .5];
  client.setVideoRoi(region);
  region[0] = 0;
  assert.equal(client.bootstrapJpeg, null);
  await client.encodeJpeg();
  client.setVideoRoi(null);
  await client.encodeJpeg();
  assert.deepEqual(drawn, [
    [480, 270, 960, 540, 0, 0, 960, 540],
    [0, 0, 960, 540],
  ]);
});

test('disconnect abandons pending image encoding and releases only owned preview elements', async () => {
  const {client,sent} = fixture();
  let stopped=0,paused=0,closed=0;
  camera(client);client.active=true;client.origin=performance.now();
  client.videoTrack.stop=()=>stopped++;
  client.video.pause=()=>paused++;
  client.lastVideoSentAt = 50;
  client.context={state:'running',close:async()=>closed++};
  client.node.disconnect=()=>{};
  client.socket.close=()=>{};
  let finish;client.canvas.toBlob=callback=>{finish=callback;};
  const pending=client.captureVideo();
  await client.disconnect();
  finish(new Blob([new Uint8Array([255,216,255,217])]));
  await pending;
  assert.equal(stopped,0,'shared camera track belongs to the page');
  assert.equal(paused,1);assert.equal(closed,1);
  assert.equal(client.video.srcObject,null);assert.equal(sent.length,0);
  assert.equal(client.lastVideoSentAt, null);
});

test('the camera continues its one-second cadence while Omni speaks', async () => {
  const {client, sent} = fixture();
  camera(client);
  client.active = true;
  client.origin = performance.now() - 1000;
  client.units.set('speaking', {});
  client.lastVideoSentAt = null;
  await client.captureVideo(false);
  assert.equal(sent.length, 1, 'a missing timestamp must not starve the first frame');
  const stamped = client.lastVideoSentAt;
  assert.equal(typeof stamped, 'number');
  await client.captureVideo(false);
  assert.equal(sent.length, 1, 'duplicate frames within one tick are skipped');
  assert.equal(client.lastVideoSentAt, stamped);
  client.lastVideoSentAt = performance.now() - 1000;
  await client.captureVideo(false);
  assert.equal(sent.length, 2, 'the next camera tick is forwarded during speech');
  assert.equal(sent[1].type, 'input_video_frame.append');
  assert.ok(sent[1].capture_us >= 1000000);
  await client.captureVideo(false);
  assert.equal(sent.length, 2, 'the second tick produces only one frame');
});

function installBrowser() {
  const previous = {};
  for (const key of ['AudioContext', 'AudioWorkletNode', 'MediaStream', 'WebSocket', 'document', 'location',
    'AudioEncoder', 'AudioData', 'VideoEncoder', 'VideoFrame'])
    previous[key] = globalThis[key];
  const sockets = [];
  let addModule = () => Promise.resolve();
  globalThis.MediaStream = class { constructor(tracks) { this.tracks = tracks; } };
  globalThis.AudioWorkletNode = class {
    constructor() { this.port = {postMessage() {}, onmessage: null}; }
    connect() {}
    disconnect() {}
  };
  globalThis.AudioContext = class {
    constructor() {
      this.state = 'running'; this.destination = {};
      this.audioWorklet = {addModule: (...args) => addModule(...args)};
    }
    resume() { return Promise.resolve(); }
    createMediaStreamSource() { return {connect() {}, disconnect() {}}; }
    createMediaStreamDestination() { return {stream: {getAudioTracks: () => [{}]}}; }
    close() { this.state = 'closed'; return Promise.resolve(); }
  };
  globalThis.AudioData = class {
    constructor(options) { Object.assign(this, options); }
    close() {}
  };
  globalThis.AudioEncoder = class {
    static async isConfigSupported(config) { return {supported: true, config}; }
    constructor({output}) { this.output = output; this.state = 'unconfigured'; this.encodeQueueSize = 0; }
    configure() { this.state = 'configured'; }
    encode(frame) {
      const bytes = Uint8Array.of(0x08);
      this.output({timestamp: frame.timestamp, duration: 20000, byteLength: bytes.length,
        copyTo: target => target.set(bytes)},
      {decoderConfig: {codec: 'opus', sampleRate: 16000, numberOfChannels: 1}});
    }
    async flush() {}
    close() { this.state = 'closed'; }
  };
  globalThis.VideoFrame = class {
    constructor(_source, options) { Object.assign(this, options); }
    close() {}
  };
  globalThis.VideoEncoder = class {
    static async isConfigSupported(config) { return {supported: true, config}; }
    constructor({output}) { this.output = output; this.state = 'unconfigured'; this.encodeQueueSize = 0; }
    configure(config) { this.config = config; this.state = 'configured'; }
    encode(frame) {
      const bytes = Uint8Array.of(0, 0, 0, 1, 0x65);
      this.output({timestamp: frame.timestamp, duration: frame.duration, byteLength: bytes.length,
        copyTo: target => target.set(bytes)});
    }
    close() { this.state = 'closed'; }
  };
  globalThis.WebSocket = class {
    constructor(url) {
      this.url = String(url); this.readyState = 1; this.sent = [];
      sockets.push(this);
    }
    send(data) { this.sent.push(typeof data === 'string' ? JSON.parse(data) : data); }
    close() { this.readyState = 3; }
  };
  globalThis.location = {href: 'https://coffee.example/'};
  return {
    sockets,
    setAddModule(fn) { addModule = fn; },
    restore() {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete globalThis[key];
        else globalThis[key] = value;
      }
    },
  };
}

async function readyWmp2(socket, epoch = 1, {updated = true} = {}) {
  if (updated) socket.onmessage({data: JSON.stringify({
    type: 'session.updated', epoch, session: {video_enabled: false},
  })});
  socket.onmessage({data: JSON.stringify({type: 'session.ready', epoch, media_protocol: 'wmp2'})});
  for (let index = 0; index < 5; index++) {
    await nextTurn();
    const message = socket.sent.filter(value => value?.type === 'clock.sync')[index];
    assert.ok(message, `clock sample ${index + 1} is sent after the previous ack`);
    const sent = message.client_send_wall_ms;
    socket.onmessage({data: JSON.stringify({type: 'clock.sync.ack', client_send_wall_ms: sent,
      server_recv_wall_ms: sent + 2, server_send_wall_ms: sent + 2})});
  }
  await nextTurn();
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return {promise, resolve, reject, settled: false, finish(value) { this.settled = true; resolve(value); }};
}

async function nextTurn() {
  await new Promise(resolve => setImmediate(resolve));
}

test('connect requests the relay token while the audio worklet module is still loading', async () => {
  const browser = installBrowser();
  const moduleGate = deferred(), tokenGate = deferred();
  const order = [];
  browser.setAddModule(() => { order.push('module'); return moduleGate.promise; });
  const client = new OmniClient({
    endpoint: 'https://coffee.example/api/live/cup/rtc',
    tokenProvider: () => { order.push('token'); return tokenGate.promise; },
  });
  const connecting = client.connect({audio: {readyState: 'live'}});
  await nextTurn();
  assert.deepEqual(order, ['token', 'module']);
  assert.equal(moduleGate.settled, false);
  assert.equal(tokenGate.settled, false);
  tokenGate.finish('relay-token');
  moduleGate.finish();
  await nextTurn();
  const socket = browser.sockets[0];
  assert.match(socket.url, /^wss:\/\/coffee\.example\/api\/live\/cup\/rtc\/omni\?token=relay-token$/);
  await readyWmp2(socket);
  assert.deepEqual(await connecting, {protocolId: 'rt-261021-b573f6970e5d'});
  await client.disconnect();
  browser.restore();
});

test('direct JSON capture starts on the first ready barrier without Opus or a second session update', async () => {
  const browser = installBrowser();
  delete globalThis.AudioEncoder;
  const client = new OmniClient({endpoint: 'https://coffee.example/api/live/cup/rtc',
    sessionProvider: () => ({sessionConfig: {mediaProtocol: 'json'}}),
    tokenProvider: () => Promise.resolve('relay-token')});
  try {
    const connecting = client.connect({audio: {readyState: 'live'}});
    await nextTurn();
    const socket = browser.sockets[0];
    socket.onmessage({data: JSON.stringify({type: 'session.ready', epoch: 1})});
    await connecting;
    assert.equal(client.requireWmp2, false);
    assert.equal(client.mediaStarted, true);
    assert.equal(client.videoEnableSent, false);
  } finally {
    await client.disconnect();
    browser.restore();
  }
});

test('connect fails visibly instead of falling back when WebCodecs Opus is unavailable', async () => {
  const browser = installBrowser();
  delete globalThis.AudioEncoder;
  const client = new OmniClient({endpoint: 'https://coffee.example/api/live/cup/rtc',
    tokenProvider: () => Promise.resolve('relay-token')});
  try {
    await assert.rejects(client.connect({audio: {readyState: 'live'}}), /does not support native WebCodecs Opus/);
    assert.equal(browser.sockets.length, 0);
  } finally {
    await client.disconnect();
    browser.restore();
  }
});

test('connect rejects a ready event that did not negotiate WMP2', async () => {
  const browser = installBrowser();
  const client = new OmniClient({endpoint: 'https://coffee.example/api/live/cup/rtc',
    tokenProvider: () => Promise.resolve('relay-token')});
  try {
    const connecting = client.connect({audio: {readyState: 'live'}});
    await nextTurn();
    browser.sockets[0].onmessage({data: JSON.stringify({type: 'session.ready', epoch: 1})});
    await assert.rejects(connecting, /did not negotiate WMP2/);
  } finally {
    await client.disconnect();
    browser.restore();
  }
});

test('socket opens while H264 prepares and waits for the video readiness barrier', async () => {
  const browser = installBrowser();
  const playGate = deferred();
  const video = {
    readyState: 2, videoWidth: 1280, videoHeight: 720, srcObject: null,
    play() { return playGate.promise; }, pause() { this.paused = true; },
  };
  const canvas = {
    width: 0, height: 0,
    getContext: () => ({fillStyle: '', fillRect() {}, drawImage() {}}),
  };
  globalThis.document = {createElement: tag => tag === 'canvas' ? canvas : video};
  const client = new OmniClient({
    endpoint: 'https://coffee.example/api/live/cup/rtc',
    tokenProvider: () => Promise.resolve('relay-token'),
  });
  try {
    const connecting = client.connect({audio: {readyState: 'live'}, video: {readyState: 'live'}});
    await nextTurn();
    const socket = browser.sockets[0];
    socket.bufferedAmount = 0;
    assert.ok(socket, 'socket opens without waiting for camera encoder readiness');
    assert.deepEqual(socket.sent.filter(value => value?.type === 'input_video_frame.append'), [],
      'WMP2 mode never emits a JSON/JPEG bootstrap');
    await readyWmp2(socket);
    client.worklet({type: 'started'});
    for (const start_sample of [0, 320]) client.worklet({type: 'capture', start_sample,
      mic: new Float32Array(320).fill(.1).buffer,
      reference: new Float32Array(320).fill(.2).buffer, acks: []});
    await nextTurn();
    assert.deepEqual(socket.sent.find(value => value?.type === 'session.update'),
      {type: 'session.update', session: {video_enabled: true}},
      'the first paired audio starts the documented video preparation epoch');
    socket.onmessage({data: JSON.stringify({type: 'session.updated', epoch: 2, ready: false,
      session: {video_enabled: true}})});
    let settled = false;
    connecting.then(() => { settled = true; });
    await nextTurn();
    assert.equal(settled, false, 'requested video is part of media readiness');
    playGate.finish();
    await client.videoTask;
    await nextTurn();
    assert.ok(socket.sent.some(value => value instanceof ArrayBuffer && new Uint8Array(value)[4] === 2),
      'the first decodable H264 frame is sent before final readiness');
    socket.onmessage({data: JSON.stringify({type: 'session.ready', epoch: 2})});
    await connecting;
    await client.disconnect();
    assert.equal(client.bootstrapJpeg, null);
    assert.equal(video.paused, true);
    assert.equal(video.srcObject, null);
  } finally {
    await client.disconnect();
    browser.restore();
  }
});

test('camera WMP2 uses audio, video bootstrap, and final ready in documented order', async () => {
  const browser = installBrowser();
  const video = {
    readyState: 2, videoWidth: 1280, videoHeight: 720, srcObject: null,
    play() { return Promise.resolve(); }, pause() { this.paused = true; },
  };
  const canvas = {
    width: 0, height: 0,
    getContext: () => ({fillStyle: '', fillRect() {}, drawImage() {}}),
  };
  globalThis.document = {createElement: tag => tag === 'canvas' ? canvas : video};
  const client = new OmniClient({
    endpoint: 'https://coffee.example/api/live/cup/rtc',
    tokenProvider: () => Promise.resolve('relay-token'),
  });
  const capture = start_sample => client.worklet({type: 'capture', start_sample,
    mic: new Float32Array(320).fill(.1).buffer,
    reference: new Float32Array(320).fill(.2).buffer, acks: []});
  const streams = socket => socket.sent.filter(value => value instanceof ArrayBuffer)
    .map(value => new Uint8Array(value)[4]);
  try {
    const connecting = client.connect({audio: {readyState: 'live'}, video: {readyState: 'live'}});
    await nextTurn();
    const socket = browser.sockets[0];
    socket.bufferedAmount = 0;
    await client.videoTask;
    assert.equal(socket.sent.some(value => value?.type === 'clock.sync'), false,
      'media cannot begin before ready');
    await readyWmp2(socket);
    assert.equal(client.clockReady, true, 'ready clock samples were acknowledged');
    client.worklet({type: 'started'});
    capture(0); capture(320);
    await nextTurn();
    assert.ok(streams(socket).includes(3), 'the first paired audio packet establishes media time zero');
    assert.deepEqual(socket.sent.find(value => value?.type === 'session.update'),
      {type: 'session.update', session: {video_enabled: true}});
    socket.onmessage({data: JSON.stringify({type: 'session.updated', epoch: 2, ready: false,
      session: {video_enabled: true}})});
    await nextTurn();
    assert.ok(streams(socket).includes(2), 'one H264 keyframe warms video before the second ready');
    assert.equal(client.videoGateReady, true, 'video stays open for 1 Hz warmup retries until second ready');
    assert.equal(client.audioGateReady, false, 'audio stays paused while video is preparing');
    const audioBeforeMoreCapture = streams(socket).filter(stream => stream === 3).length;
    capture(640); capture(960);
    assert.equal(streams(socket).filter(stream => stream === 3).length, audioBeforeMoreCapture,
      'audio stays paused while video is preparing');
    socket.onmessage({data: JSON.stringify({type: 'session.ready', epoch: 2})});
    await connecting;
    capture(1280); capture(1600);
    assert.ok(streams(socket).filter(stream => stream === 3).length > audioBeforeMoreCapture,
      'paired audio resumes only after the final ready');
  } finally {
    await client.disconnect();
    browser.restore();
  }
});

test('worklet capture becomes an APR1 WMP2 binary packet without JSON/base64 audio fallback', async () => {
  const browser = installBrowser();
  const client = new OmniClient({
    endpoint: 'https://coffee.example/api/live/cup/rtc',
    tokenProvider: () => Promise.resolve('relay-token'),
  });
  try {
    const connecting = client.connect({audio: {readyState: 'live'}});
    await nextTurn();
    const socket = browser.sockets[0];
    await readyWmp2(socket);
    await connecting;
    client.worklet({type: 'started'});
    for (const start_sample of [0, 320]) client.worklet({type: 'capture', start_sample,
      mic: new Float32Array(320).fill(.1).buffer,
      reference: new Float32Array(320).fill(.2).buffer, acks: []});
    const packet = socket.sent.find(value => value instanceof ArrayBuffer);
    assert.ok(packet, 'encoded microphone/reference packet is binary');
    const bytes = new Uint8Array(packet);
    assert.equal(String.fromCharCode(...bytes.slice(0, 4)), 'WMP2');
    assert.equal(bytes[4], 3, 'atomic audio pair stream');
    assert.equal(String.fromCharCode(...bytes.slice(28, 32)), 'APR1');
    assert.equal(socket.sent.some(value => value?.type === 'input_audio_buffer.append'), false);
  } finally {
    await client.disconnect();
    browser.restore();
  }
});

async function processor() {
  const {readFile} = await import('node:fs/promises');
  const vm = await import('node:vm');
  let Processor;
  const events=[];
  const scope = vm.createContext({sampleRate:16000, currentFrame:0, Float32Array, Float64Array,
    AudioWorkletProcessor:class {constructor(){this.port={postMessage:value=>events.push(value)};}},
    registerProcessor:(_, value)=>{Processor=value;},
  });
  vm.runInContext(await readFile(new URL('../src/coffee_helper/static/omni-audio-worklet.js',import.meta.url),'utf8'),scope);
  const instance=new Processor();
  const send=data=>instance.port.onmessage({data});
  const render=()=>{
    const output = new Float32Array(320);
    instance.process([[new Float32Array(320)]],[[output]]);
    scope.currentFrame+=320;
    return output;
  };
  return {instance,send,render,events};
}

for (const level of [0, .00001]) test(`rendered samples at level ${level} advance acknowledgments through EOS`,async()=>{
  const {send,render,events}=await processor();
  send({type:'start'});
  send({type:'audio',id:'quiet',response_id:'r',rate:16000,offset:0,samples:new Float32Array(320).fill(level).buffer});
  send({type:'done',id:'quiet'});
  render();
  const capture=events.find(x=>x.type==='capture');
  assert.equal(capture.acks[0].played_samples,320);
  assert.equal(capture.acks[0].id,'quiet');
});

test('output mute uses the same zero samples for speaker, recording and AEC reference',async()=>{
  const {send,render,events}=await processor();
  send({type:'start'});
  send({type:'outputMuted',muted:true});
  send({type:'audio',id:'muted',response_id:'r',rate:16000,offset:0,samples:new Float32Array(640).fill(.75).buffer});
  send({type:'done',id:'muted'});
  assert.ok(render().every(value=>value===0));
  let capture=events.filter(x=>x.type==='capture').at(-1);
  assert.ok(new Float32Array(capture.reference).every(value=>value===0));
  assert.equal(capture.acks[0].played_samples,320);
  send({type:'outputMuted',muted:false});
  assert.ok(render().some(value=>value===.75));
  capture=events.filter(x=>x.type==='capture').at(-1);
  assert.ok(new Float32Array(capture.reference).some(value=>value===.75));
  assert.equal(capture.acks[0].played_samples,640);
});

function playingFixture() {
  const f=fixture();
  for (const [utterance_id,response_id] of [['old','r-old'],['next','r-next']]) {
    f.client.handle({type:'response.utterance',epoch:1,utterance_id,response_id,text:utterance_id});
    Object.assign(f.client.units.get(utterance_id),{started:utterance_id==='old',rate:16000});
  }
  return f;
}

test('local speech holds until relay accepts and retires only the interrupted response',()=>{
  const {client,sent,messages}=playingFixture();
  client.worklet({type:'playback.interrupt',epoch:1,id:'old',response_id:'r-old'});
  assert.deepEqual(sent.at(-1),{type:'coffee.playback.interrupt',epoch:1,utterance_id:'old',response_id:'r-old'});
  assert.equal(client.units.has('old'),true,'pending authority retains resumable audio');
  client.handle({type:'coffee.playback.interrupt.result',epoch:1,utterance_id:'old',response_id:'r-old',accepted:true});
  assert.equal(client.units.has('old'),false);assert.equal(client.units.has('next'),true);
  client.pendingAcks.set('old',[{played_samples:600,context_end:1}]);client.flushAcks();
  client.handle({type:'response.utterance',epoch:1,utterance_id:'late',response_id:'r-old',text:'stale'});
  client.handle({type:'response.audio.delta',epoch:1,utterance_id:'old',response_id:'r-old',sampling_rate:16000,sample_offset:0,audio:'AQACAA=='});
  assert.equal(client.units.has('late'),false);
  assert.equal(sent.filter(e=>e.type==='playback.ack').length,0);
  assert.deepEqual(messages.at(-1),{type:'clear',response_ids:['r-old']});
});

test('rejected or stale local interrupts preserve audio and unrelated result cannot unlock hold',()=>{
  const {client,sent,messages}=playingFixture();
  client.worklet({type:'playback.interrupt',epoch:1,id:'next',response_id:'r-next'});
  client.worklet({type:'playback.interrupt',epoch:0,id:'old',response_id:'r-old'});
  assert.equal(sent.length,0);
  client.worklet({type:'playback.interrupt',epoch:1,id:'old',response_id:'r-old'});
  client.handle({type:'coffee.playback.interrupt.result',epoch:1,utterance_id:'next',response_id:'r-next',accepted:true});
  assert.ok(client.pendingInterrupt);
  client.handle({type:'coffee.playback.interrupt.result',epoch:1,utterance_id:'old',response_id:'r-old',accepted:false});
  assert.equal(client.pendingInterrupt,null);assert.equal(client.units.size,2);
  assert.equal(messages.at(-1).type,'resume');
  client.worklet({type:'playback.interrupt',epoch:1,id:'old',response_id:'r-old'});
  client.releaseInterrupt();assert.equal(client.units.size,2);
});

test('native epoch change clears every old response without restarting microphone capture',()=>{
  const {client,messages}=playingFixture();
  client.handle({type:'playback.clear',epoch:2,response_id:'r-old',reason:'client_cancelled'});
  assert.equal(client.units.size,0);assert.equal(client.epoch,2);
  assert.deepEqual(messages.at(-1),{type:'clear',response_ids:null});
  assert.equal(messages.some(m=>m.type==='stop'||m.type==='start'),false);
});

async function speechProcessor() {
  const f=await processor();
  f.send({type:'start'});
  f.send({type:'audio',id:'speech',response_id:'r',epoch:1,rate:16000,offset:0,samples:new Float32Array(16000).fill(.1).buffer});
  return f;
}
function voicedFrame(f, voiced=true) {
  const input=Float32Array.from({length:320},(_,i)=>voiced?.09*Math.sin(2*Math.PI*300*i/16000):0);
  const output=new Float32Array(320);
  f.instance.process([[input]],[[output]]);
  return output;
}

test('sustained speech freezes position and ACK while microphone/reference continue, then confirms',async()=>{
  const f=await speechProcessor();
  for(let i=0;i<4;i++)voicedFrame(f);
  const position=f.instance.units.get('speech').position;
  const count=f.events.filter(e=>e.type==='capture').length;
  for(let i=0;i<8;i++)assert.ok(voicedFrame(f).every(x=>x===0));
  assert.equal(f.instance.units.get('speech').position,position);
  const captures=f.events.filter(e=>e.type==='capture').slice(count);
  assert.ok(captures.length>=8);
  assert.ok(captures.every(e=>e.acks.length===0));
  assert.ok(captures.some(e=>new Float32Array(e.mic).some(x=>Math.abs(x)>.01)));
  assert.equal(f.events.filter(e=>e.type==='playback.interrupt').length,1);
  f.send({type:'clear',response_ids:['r']});
  assert.equal(f.instance.hold,null);
});

test('brief noise pulse never holds, speaker echo that decays during hold resumes playback',async()=>{
  const pulse=await speechProcessor();
  voicedFrame(pulse);voicedFrame(pulse,false);
  assert.equal(pulse.instance.hold,null);
  const echo=await speechProcessor();
  for(let i=0;i<4;i++)voicedFrame(echo);
  assert.ok(echo.instance.hold);
  for(let i=0;i<12;i++)voicedFrame(echo,false);
  assert.equal(echo.instance.hold,null);
  assert.equal(echo.events.some(e=>e.type==='playback.interrupt'),false);
  assert.ok(voicedFrame(echo,false).some(x=>x!==0));
});

test('same epoch native clear is scoped and older clear cannot regress epoch',()=>{
  const {client,messages}=playingFixture();
  client.handle({type:'playback.clear',epoch:1,response_ids:['r-old']});
  assert.equal(client.units.has('next'),true);
  client.handle({type:'playback.clear',epoch:0});
  assert.equal(client.epoch,1);assert.equal(client.units.has('next'),true);
  client.handle({type:'response.audio.delta',epoch:1,utterance_id:'next',response_id:'r-old',sampling_rate:16000,sample_offset:0,audio:'AQACAA=='});
  assert.equal(messages.some(e=>e.type==='audio'),false);
});

for (const reason of ['awaiting_native_input','awaiting_native_clear']) test(`${reason} extends only a reversible hold within the original deadline`,t=>{
  const timers=[];
  t.mock.method(globalThis,'setTimeout',(fn,delay)=>{const timer={fn,delay};timers.push(timer);return timer;});
  t.mock.method(globalThis,'clearTimeout',()=>{});
  const {client,messages}=playingFixture();
  client.worklet({type:'playback.interrupt',epoch:1,id:'old',response_id:'r-old'});
  const deadline=client.interruptDeadline;
  client.handle({type:'coffee.playback.interrupt.result',epoch:1,utterance_id:'old',response_id:'r-old',accepted:false,reason});
  assert.ok(timers.at(-1).delay>1400&&timers.at(-1).delay<=1800);
  assert.equal(client.retiredResponses.size,0);assert.equal(client.units.size,2);
  assert.equal(messages.some(m=>m.type==='clear'),false);
  client.handle({type:'coffee.playback.interrupt.result',epoch:1,utterance_id:'old',response_id:'r-old',accepted:false,reason});
  assert.equal(client.interruptDeadline,deadline,'repeated pending results never extend the deadline');
  timers.at(-1).fn();
  assert.equal(client.pendingInterrupt,null);assert.equal(client.units.size,2);
  assert.equal(messages.at(-1).type,'resume');
});

test('sustained non-speech candidate cannot retire output without native authority',async()=>{
  const f=await speechProcessor();
  for(let i=0;i<15;i++)voicedFrame(f);
  const candidate=f.events.find(e=>e.type==='playback.interrupt');
  assert.ok(candidate,'an acoustic candidate alone is provisional');
  const {client,messages}=playingFixture();
  client.worklet({...candidate,id:'old',response_id:'r-old'});
  client.handle({type:'coffee.playback.interrupt.result',epoch:1,utterance_id:'old',response_id:'r-old',accepted:false,reason:'no_speech'});
  assert.equal(client.units.size,2);assert.equal(client.retiredResponses.size,0);
  assert.equal(messages.at(-1).type,'resume');
});

test('worklet holds report only the matching audible unit and do not acknowledge playback', () => {
  const {client, sent} = fixture();
  const events = [];
  client.on('playbackHold', event => events.push(event));
  client.units.set('u', {started:true, utterance_id:'u', generation:0, played:100, rate:22050});
  client.worklet({type:'playback.hold', id:'stale', held:true});
  client.worklet({type:'playback.hold', id:'u', held:true});
  client.worklet({type:'playback.hold', id:'u', held:false});
  assert.deepEqual(events.map(({playbackId, held}) => ({playbackId, held})),
    [{playbackId:'u', held:true}, {playbackId:'u', held:false}]);
  assert.deepEqual(sent, []);
});

test('Chromium Opus 48 kHz decoderConfig and 13.5 ms primed first chunk encode without error', async () => {
  const browser = installBrowser();
  let calls = 0;
  globalThis.AudioEncoder = class {
    static async isConfigSupported(config) {
      return {supported: true, config: {codec: config.codec, sampleRate: 16000, numberOfChannels: 1}};
    }
    constructor({output}) { this.output = output; this.state = 'unconfigured'; this.encodeQueueSize = 0; this.emitted = 0; }
    configure() { this.state = 'configured'; }
    encode(frame) {
      calls++;
      const bytes = Uint8Array.of(0x08);
      const first = this.emitted++ === 0;
      this.output({
        timestamp: first ? -6500 : frame.timestamp - 6500,
        duration: first ? 13500 : 20000,
        byteLength: bytes.length,
        copyTo: target => target.set(bytes),
      }, {decoderConfig: {codec: 'opus', sampleRate: 48000, numberOfChannels: 1}});
    }
    async flush() {}
    close() { this.state = 'closed'; }
  };
  const errors = [];
  const client = new OmniClient({
    endpoint: 'https://coffee.example/api/live/cup/rtc',
    tokenProvider: () => Promise.resolve('relay-token'),
  });
  client.on('error', event => errors.push(event));
  try {
    const connecting = client.connect({audio: {readyState: 'live'}});
    await nextTurn();
    const socket = browser.sockets[0];
    socket.bufferedAmount = 0;
    await readyWmp2(socket);
    await connecting;
    client.worklet({type: 'started'});
    client.worklet({type: 'capture', start_sample: 0,
      mic: new Float32Array(320).fill(.1).buffer,
      reference: new Float32Array(320).fill(.2).buffer, acks: []});
    assert.equal(errors.length, 0);
    assert.equal(calls, 2);
    const audioPackets = socket.sent.filter(value => value instanceof ArrayBuffer && new Uint8Array(value)[4] === 3);
    assert.equal(audioPackets.length, 1, 'first 20ms frame emits APR1 immediately via FIFO pairing');
  } finally {
    await client.disconnect();
    browser.restore();
  }
});

test('WMP2 camera bootstrap retries until video element reaches readyState >= 2', async () => {
  const browser = installBrowser();
  const video = {
    readyState: 1, videoWidth: 0, videoHeight: 0, srcObject: null,
    play() { return Promise.resolve(); }, pause() { this.paused = true; },
  };
  const canvas = {
    width: 0, height: 0,
    getContext: () => ({fillStyle: '', fillRect() {}, drawImage() {}}),
  };
  globalThis.document = {createElement: tag => tag === 'canvas' ? canvas : video};
  const client = new OmniClient({
    endpoint: 'https://coffee.example/api/live/cup/rtc',
    tokenProvider: () => Promise.resolve('relay-token'),
  });
  try {
    const connecting = client.connect({audio: {readyState: 'live'}, video: {readyState: 'live'}});
    await nextTurn();
    const socket = browser.sockets[0];
    socket.bufferedAmount = 0;
    await client.videoTask;
    await readyWmp2(socket);
    client.worklet({type: 'started'});
    client.worklet({type: 'capture', start_sample: 0,
      mic: new Float32Array(320).fill(.1).buffer,
      reference: new Float32Array(320).fill(.2).buffer, acks: []});
    await nextTurn();
    socket.onmessage({data: JSON.stringify({type: 'session.updated', epoch: 2, ready: false,
      session: {video_enabled: true}})});
    await nextTurn();
    assert.equal(socket.sent.some(value => value instanceof ArrayBuffer && new Uint8Array(value)[4] === 2), false);
    video.readyState = 2; video.videoWidth = 1280; video.videoHeight = 720;
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(socket.sent.some(value => value instanceof ArrayBuffer && new Uint8Array(value)[4] === 2), true,
      'bootstrap retry sends H264 keyframe once video element is ready');
    socket.onmessage({data: JSON.stringify({type: 'session.ready', epoch: 2})});
    await connecting;
  } finally {
    await client.disconnect();
    browser.restore();
  }
});

test('WMP2 camera warmup falls back to audio-only when second session.ready times out', async () => {
  const browser = installBrowser();
  const video = {
    readyState: 2, videoWidth: 1280, videoHeight: 720, srcObject: null,
    play() { return Promise.resolve(); }, pause() { this.paused = true; },
  };
  const canvas = {
    width: 0, height: 0,
    getContext: () => ({fillStyle: '', fillRect() {}, drawImage() {}}),
  };
  globalThis.document = {createElement: tag => tag === 'canvas' ? canvas : video};
  const drops = [];
  const client = new OmniClient({
    endpoint: 'https://coffee.example/api/live/cup/rtc',
    tokenProvider: () => Promise.resolve('relay-token'),
  });
  client.on('mediaDrop', event => drops.push(event));
  try {
    const connecting = client.connect({audio: {readyState: 'live'}, video: {readyState: 'live'}});
    await nextTurn();
    const socket = browser.sockets[0];
    socket.bufferedAmount = 0;
    await client.videoTask;
    await readyWmp2(socket);
    client.worklet({type: 'started'});
    client.worklet({type: 'capture', start_sample: 0,
      mic: new Float32Array(320).fill(.1).buffer,
      reference: new Float32Array(320).fill(.2).buffer, acks: []});
    await nextTurn();
    socket.onmessage({data: JSON.stringify({type: 'session.updated', epoch: 2, ready: false,
      session: {video_enabled: true}})});
    await nextTurn();
    assert.ok(client.videoWarmupFallbackTimer, 'fallback timer is scheduled during video warmup');
    client.fallbackToAudioOnly();
    assert.deepEqual(socket.sent.at(-1), {type: 'session.update', session: {video_enabled: false}});
    assert.ok(drops.some(item => item.reason === 'warmup_timeout_audio_fallback'));
    socket.onmessage({data: JSON.stringify({type: 'session.updated', epoch: 3, ready: false,
      session: {video_enabled: false}})});
    socket.onmessage({data: JSON.stringify({type: 'session.ready', epoch: 3})});
    await connecting;
    assert.equal(client.audioGateReady, true);
    assert.equal(client.videoRequested, false);
  } finally {
    await client.disconnect();
    browser.restore();
  }
});

test('high RTT after clock sync skips video warmup and activates audio immediately on Epoch 2', async () => {
  const browser = installBrowser();
  const video = {
    readyState: 2, videoWidth: 1280, videoHeight: 720, srcObject: null,
    play() { return Promise.resolve(); }, pause() { this.paused = true; },
  };
  const canvas = {
    width: 0, height: 0,
    getContext: () => ({fillStyle: '', fillRect() {}, drawImage() {}}),
  };
  globalThis.document = {createElement: tag => tag === 'canvas' ? canvas : video};
  const drops = [];
  const client = new OmniClient({
    endpoint: 'https://coffee.example/api/live/cup/rtc',
    tokenProvider: () => Promise.resolve('relay-token'),
  });
  client.on('mediaDrop', event => drops.push(event));
  try {
    const connecting = client.connect({audio: {readyState: 'live'}, video: {readyState: 'live'}});
    await nextTurn();
    const socket = browser.sockets[0];
    socket.bufferedAmount = 0;
    await client.videoTask;
    socket.onmessage({data: JSON.stringify({type: 'session.updated', epoch: 2, session: {video_enabled: false}})});
    socket.onmessage({data: JSON.stringify({type: 'session.ready', epoch: 2, media_protocol: 'wmp2'})});
    for (let index = 0; index < 5; index++) {
      await nextTurn();
      const message = socket.sent.filter(value => value?.type === 'clock.sync')[index];
      const sent = message.client_send_wall_ms;
      // Report arrival 800ms after send (RTT = 800ms > 650ms).
      client.clock.now = () => sent + 800;
      socket.onmessage({data: JSON.stringify({type: 'clock.sync.ack', client_send_wall_ms: sent,
        server_recv_wall_ms: sent + 400, server_send_wall_ms: sent + 400})});
    }
    await connecting;
    assert.equal(client.audioGateReady, true);
    assert.equal(client.videoRequested, false);
    assert.equal(socket.sent.some(value => value?.type === 'session.update' && value.session?.video_enabled === true), false);
    assert.deepEqual(socket.sent.find(value => value?.type === 'session.update'),
      {type: 'session.update', session: {video_enabled: false}});
    assert.ok(drops.some(item => item.reason === 'high_rtt_audio_fallback'));
  } finally {
    await client.disconnect();
    browser.restore();
  }
});

test('camera warmup keeps vision when network.feedback accepts frames and degrades early only when all frames drop', async t => {
  const timers = [];
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, delay) => {
    const entry = {fn, delay, cleared: false};
    timers.push(entry);
    return entry;
  });
  t.mock.method(globalThis, 'clearTimeout', entry => { if (entry) entry.cleared = true; });
  const browser = installBrowser();
  const video = {
    readyState: 2, videoWidth: 1280, videoHeight: 720, srcObject: null,
    play() { return Promise.resolve(); }, pause() { this.paused = true; },
  };
  const canvas = {
    width: 0, height: 0,
    getContext: () => ({fillStyle: '', fillRect() {}, drawImage() {}}),
  };
  globalThis.document = {createElement: tag => tag === 'canvas' ? canvas : video};
  const client = new OmniClient({
    endpoint: 'https://coffee.example/api/live/cup/rtc',
    tokenProvider: () => Promise.resolve('relay-token'),
  });
  try {
    const connecting = client.connect({audio: {readyState: 'live'}, video: {readyState: 'live'}});
    await nextTurn();
    const socket = browser.sockets[0];
    socket.bufferedAmount = 0;
    await client.videoTask;
    await readyWmp2(socket);
    client.worklet({type: 'started'});
    client.worklet({type: 'capture', start_sample: 0,
      mic: new Float32Array(320).fill(.1).buffer,
      reference: new Float32Array(320).fill(.2).buffer, acks: []});
    await nextTurn();
    socket.onmessage({data: JSON.stringify({type: 'session.updated', epoch: 2, ready: false,
      session: {video_enabled: true}})});
    await nextTurn();
    assert.equal(client.wmp2Video.warming, true, 'camera starts at 5 fps burst warmup');
    socket.onmessage({data: JSON.stringify({type: 'network.feedback',
      video: {received: 3, accepted: 3, dropped: 0}})});
    const firstCheck = timers.find(item => !item.cleared && item.delay === 4000);
    assert.ok(firstCheck, '4s feedback-aware check is scheduled');
    firstCheck.fn();
    assert.equal(client.videoRequested, true, 'accepted frames keep camera warmup alive past 4s');
    assert.ok(timers.some(item => !item.cleared && item.delay === 8000), 'extends warmup to 12s total');
    socket.onmessage({data: JSON.stringify({type: 'session.ready', epoch: 2})});
    await connecting;
    assert.equal(client.wmp2Video.warming, false, 'drops back to 1 fps steady-state after ready');
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    await client.disconnect();
    browser.restore();
  }
});

test('deferred camera connects immediately on Epoch 2 and activates video only on relay signal', async () => {
  const browser = installBrowser();
  const video = {
    readyState: 2, videoWidth: 1280, videoHeight: 720, srcObject: null,
    play() { return Promise.resolve(); }, pause() { this.paused = true; },
  };
  const canvas = {
    width: 0, height: 0,
    getContext: () => ({fillStyle: '', fillRect() {}, drawImage() {}}),
  };
  globalThis.document = {createElement: tag => tag === 'canvas' ? canvas : video};
  const client = new OmniClient({
    endpoint: 'https://coffee.example/api/live/cup/rtc',
    tokenProvider: () => Promise.resolve('relay-token'),
  });
  try {
    const connecting = client.connect({audio: {readyState: 'live'}, video: {readyState: 'live'}, deferVideo: true});
    await nextTurn();
    const socket = browser.sockets[0];
    socket.bufferedAmount = 0;
    await client.videoTask;
    await readyWmp2(socket);
    await connecting;
    assert.equal(client.audioGateReady, true);
    assert.equal(client.videoDeferred, true);
    client.worklet({type: 'started'});
    client.worklet({type: 'capture', start_sample: 0,
      mic: new Float32Array(320).fill(.1).buffer,
      reference: new Float32Array(320).fill(.2).buffer, acks: []});
    await nextTurn();
    assert.equal(socket.sent.some(value => value?.type === 'session.update'), false,
      'audio streams on Epoch 2 without triggering video_enabled=true during bean selection');
    socket.onmessage({data: JSON.stringify({type: 'coffee.video.activate'})});
    assert.deepEqual(socket.sent.find(value => value?.type === 'session.update'),
      {type: 'session.update', session: {video_enabled: true}});
    assert.equal(client.audioGateReady, false);
    socket.onmessage({data: JSON.stringify({type: 'session.updated', epoch: 3, ready: false,
      session: {video_enabled: true}})});
    await nextTurn();
    assert.ok(socket.sent.some(value => value instanceof ArrayBuffer && new Uint8Array(value)[4] === 2));
    socket.onmessage({data: JSON.stringify({type: 'session.ready', epoch: 3})});
    assert.equal(client.audioGateReady, true);
    assert.equal(client.wmp2Video.warming, false);
  } finally {
    await client.disconnect();
    browser.restore();
  }
});

test('playback.speech_end shortens post-speech hold and superseding response.utterance clears held broadcast', async (t) => {
  const f = await speechProcessor();
  for (let i = 0; i < 12; i++) voicedFrame(f, true);
  assert.equal(f.events.filter(e => e.type === 'playback.interrupt').length, 1);
  for (let i = 0; i < 45; i++) voicedFrame(f, false);
  const endEvent = f.events.find(e => e.type === 'playback.speech_end');
  assert.ok(endEvent, 'worklet emits playback.speech_end after ~900ms post-speech silence');

  const timers = [];
  t.mock.method(globalThis, 'setTimeout', (fn, delay) => { const timer = {fn, delay}; timers.push(timer); return timer; });
  t.mock.method(globalThis, 'clearTimeout', () => {});
  const {client, messages} = playingFixture();
  client.worklet({type: 'playback.interrupt', epoch: 1, id: 'old', response_id: 'r-old'});
  client.handle({type: 'coffee.playback.interrupt.result', epoch: 1, utterance_id: 'old', response_id: 'r-old', accepted: false, reason: 'awaiting_native_input'});
  client.worklet({type: 'playback.speech_end', epoch: 1, id: 'old', response_id: 'r-old'});
  assert.ok(timers.at(-1).delay <= 350, 'caps post-speech hold wait to <=350ms');

  client.handle({type: 'response.utterance', epoch: 1, response_id: 'r-fresh', utterance_id: 'u-fresh', text: '我听到了'});
  assert.equal(client.units.has('old'), false, 'superseding response.utterance clears held stale response');
  assert.equal(client.units.has('u-fresh'), true);
  assert.ok(messages.some(m => m.type === 'clear' && Array.isArray(m.response_ids) && m.response_ids.includes('r-old')));
});

test('deferred video activation schedules warmup fallback before session.updated and recovers audio gate on timeout', async t => {
  const timers = [];
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, delay) => {
    const entry = {fn, delay, cleared: false};
    timers.push(entry);
    return entry;
  });
  t.mock.method(globalThis, 'clearTimeout', entry => { if (entry) entry.cleared = true; });
  const browser = installBrowser();
  const video = {
    readyState: 2, videoWidth: 1280, videoHeight: 720, srcObject: null,
    play() { return Promise.resolve(); }, pause() { this.paused = true; },
  };
  const canvas = {
    width: 0, height: 0,
    getContext: () => ({fillStyle: '', fillRect() {}, drawImage() {}}),
  };
  globalThis.document = {createElement: tag => tag === 'canvas' ? canvas : video};
  const drops = [];
  const client = new OmniClient({
    endpoint: 'https://coffee.example/api/live/cup/rtc',
    tokenProvider: () => Promise.resolve('relay-token'),
  });
  client.on('mediaDrop', event => drops.push(event));
  try {
    const connecting = client.connect({audio: {readyState: 'live'}, video: {readyState: 'live'}, deferVideo: true});
    await nextTurn();
    const socket = browser.sockets[0];
    socket.bufferedAmount = 0;
    await client.videoTask;
    await readyWmp2(socket);
    await connecting;
    client.worklet({type: 'started'});
    // Trigger deferred video activation without any upstream session.updated reply.
    socket.onmessage({data: JSON.stringify({type: 'coffee.video.activate'})});
    assert.equal(client.audioGateReady, false);
    assert.deepEqual(socket.sent.at(-1), {type: 'session.update', session: {video_enabled: true}});
    const warmupTimer = timers.find(item => !item.cleared && item.delay === 4000);
    assert.ok(warmupTimer, 'warmup fallback timer is scheduled immediately when audio gate closes');

    // First 4s timeout fires with !videoUpdateSeen -> falls back to audio-only immediately.
    warmupTimer.fn();
    assert.deepEqual(socket.sent.at(-1), {type: 'session.update', session: {video_enabled: false}});
    assert.equal(client.videoFallbackPending, true);
    assert.equal(client.audioGateReady, false);
    assert.ok(drops.some(item => item.reason === 'warmup_timeout_audio_fallback'));

    // Second 4s timeout fires without session.ready -> force-reopens audio gate.
    const gateTimer = timers.findLast(item => !item.cleared && item.delay === 4000 && item !== warmupTimer);
    assert.ok(gateTimer, 'audio gate fallback timer is scheduled during audio-only fallback');
    gateTimer.fn();
    assert.equal(client.videoFallbackPending, false);
    assert.equal(client.audioGateReady, true);
    assert.ok(drops.some(item => item.reason === 'audio_gate_timeout_recovered'));

    const beforeAudio = socket.sent.filter(value => value instanceof ArrayBuffer && new Uint8Array(value)[4] === 3).length;
    client.worklet({type: 'capture', start_sample: 0,
      mic: new Float32Array(320).fill(.1).buffer,
      reference: new Float32Array(320).fill(.2).buffer, acks: []});
    await nextTurn();
    const afterAudio = socket.sent.filter(value => value instanceof ArrayBuffer && new Uint8Array(value)[4] === 3).length;
    assert.equal(afterAudio, beforeAudio + 1, 'microphone audio resumes after audio gate timeout recovery');
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    await client.disconnect();
    browser.restore();
  }
});

test('low-level speaker echo or room noise never triggers local playback hold', async () => {
  const f = await speechProcessor();
  const echo = Float32Array.from({length: 320}, (_, i) => .03 * Math.sin(2 * Math.PI * 300 * i / 16000));
  const out = new Float32Array(320);
  for (let i = 0; i < 12; i++) f.instance.process([[echo]], [[out]]);
  assert.equal(f.instance.hold, null);
  assert.equal(f.events.some(e => e.type === 'playback.hold' || e.type === 'playback.interrupt'), false);
});

test('provisional and committed ASR captions suppress custom_words hallucination dumps', () => {
  const {client} = fixture();
  const captions = [];
  const chats = [];
  client.on('userCaption', event => captions.push(event.text));
  client.on('chat', messages => chats.push(...messages));

  const dump = '滤纸，滤杯，分享壶，润纸水，手冲壶，咖啡粉，润湿滤纸，闷蒸，这支，柑橘绿茶，杏子红茶，水洗埃塞俄比亚，日晒埃塞俄比亚，邦比处理站，基拉卡处理站，平衡坚果，蜜处理巴西，达特拉庄园，黄卡杜艾，小熊';
  client.handle({
    type: 'input_audio_transcription.finalized',
    epoch: 2,
    source_identity: {epoch: 2, input_revision: 1},
    record: {current: {start_sample: 0, end_sample: 16000, rejected: false, text: dump}},
  });
  client.handle({
    type: 'input_audio_transcription.committed',
    epoch: 2,
    item_id: 'hallucination-1',
    text: dump,
  });
  assert.deepEqual(captions, [], 'hotword dump never renders in userCaption');
  assert.deepEqual(chats, [], 'hotword dump never emits user chat');

  client.handle({
    type: 'input_audio_transcription.finalized',
    epoch: 2,
    source_identity: {epoch: 2, input_revision: 2},
    record: {current: {start_sample: 16000, end_sample: 32000, rejected: false, text: '我想喝柑橘绿茶，水洗埃塞俄比亚'}},
  });
  assert.deepEqual(captions, ['我想喝柑橘绿茶，水洗埃塞俄比亚']);
});

test('worklet fast-forwards long trailing TTS silence and seamlessly starts next utterance', async () => {
  const {send, render, events} = await processor();
  send({type: 'start'});
  // 0.2s voiced (3200 samples @ 16kHz) + 3.0s trailing silence (48000 samples) = 51200 samples
  const u1 = new Float32Array(51200);
  u1.fill(0.25, 0, 3200);
  send({type: 'audio', id: 'u1', response_id: 'r', epoch: 1, rate: 16000, offset: 0, samples: u1.buffer});
  send({type: 'done', id: 'u1'});
  const u2 = new Float32Array(3200).fill(0.4);
  send({type: 'audio', id: 'u2', response_id: 'r', epoch: 1, rate: 16000, offset: 0, samples: u2.buffer});
  send({type: 'done', id: 'u2'});

  // Render at most 30 frames (0.60s total): 0.20s voiced + ~0.28s tail -> skips 2.7s silence & starts u2!
  let sawU2 = false;
  let u1FinalAck = 0;
  for (let frame = 0; frame < 30; frame++) {
    const out = render();
    if (out.some(v => Math.abs(v - 0.4) < 0.01)) sawU2 = true;
  }
  for (const ev of events) {
    if (ev.type !== 'capture') continue;
    for (const ack of ev.acks) {
      if (ack.id === 'u1') u1FinalAck = Math.max(u1FinalAck, ack.played_samples);
    }
  }
  assert.equal(u1FinalAck, 51200, 'u1 must acknowledge full sample count through EOS');
  assert.equal(sawU2, true, 'u2 must begin playing within 0.6s instead of waiting 3.2s');
});

test('worklet compresses long mid-sentence silence without clipping resumed speech', async () => {
  const {send, render} = await processor();
  send({type: 'start'});
  // 0.1s voiced (1600) + 1.5s silence (24000) + 0.1s voiced (1600) @ 16kHz
  const buf = new Float32Array(1600 + 24000 + 1600);
  buf.fill(0.2, 0, 1600);
  buf.fill(0.5, 1600 + 24000);
  send({type: 'audio', id: 'mid', response_id: 'r', epoch: 1, rate: 16000, offset: 0, samples: buf.buffer});
  send({type: 'done', id: 'mid'});

  let sawSecondWord = false;
  for (let frame = 0; frame < 30; frame++) { // 0.60s total (< 1.6s raw!)
    const out = render();
    if (out.some(v => Math.abs(v - 0.5) < 0.01)) sawSecondWord = true;
  }
  assert.equal(sawSecondWord, true, 'resumed word after 1.5s gap should play within 0.6s');
});
