import assert from 'node:assert/strict';
import {test} from 'node:test';
import {APR1_HEADER_BYTES, NativePacketTimeline, WMP2_HEADER_BYTES, Wmp2Clock, Wmp2PacketWriter,
  Wmp2VideoUplink, opusPacketSamples, packApr1Payload, packWmp2Packet} from '../src/coffee_helper/static/wmp2-uplink.js';

const text = (bytes, start, length) => String.fromCharCode(...bytes.slice(start, start + length));

test('WMP2 uses the fixed 28-byte big-endian header', () => {
  const packet = new Uint8Array(packWmp2Packet({stream:'audio.pair', codec:'opus', seq:0x01020304,
    captureServerWallMs:1234.5, mediaTimestampMs:0x05060708, durationMs:20, deadlineOffsetMs:850},
  new Uint8Array([9,8,7])));
  const view = new DataView(packet.buffer);
  assert.equal(packet.length, WMP2_HEADER_BYTES + 3);
  assert.equal(text(packet,0,4),'WMP2');
  assert.deepEqual([...packet.slice(4,10)],[3,1,1,2,3,4]);
  assert.equal(view.getFloat64(10,false),1234.5);
  assert.equal(view.getUint32(18,false),0x05060708);
  assert.equal(view.getFloat32(22,false),20);
  assert.equal(view.getUint16(26,false),850);
  assert.deepEqual([...packet.slice(28)],[9,8,7]);
});

test('APR1 atomically contains mic and reference Opus payloads', () => {
  const payload = new Uint8Array(packApr1Payload(new Uint8Array([1,2]),new Uint8Array([3,4,5]),
    {refCaptureSkewMs:-7}));
  const view = new DataView(payload.buffer);
  assert.equal(payload.length,APR1_HEADER_BYTES+5);
  assert.equal(text(payload,0,4),'APR1');
  assert.equal(view.getUint8(4),1);
  assert.equal(view.getUint16(5,false),2);
  assert.equal(view.getUint16(7,false),3);
  assert.equal(view.getInt16(9,false),-7);
  assert.deepEqual([...payload.slice(11)],[1,2,3,4,5]);
});

test('APR1 explicit silence cannot also carry a reference', () => {
  const silent = new DataView(packApr1Payload(new Uint8Array([1]),null,{refSilence:true}));
  assert.equal(silent.getUint8(4),2);
  assert.throws(()=>packApr1Payload(new Uint8Array([1]),new Uint8Array([2]),{refSilence:true}),/present and silent/);
});

test('packet writer owns an independent sequence per media stream and applies clock offset', () => {
  const sent=[];
  const writer=new Wmp2PacketWriter({send:value=>sent.push(value),clockOffset:()=>12.5});
  const timing={captureWallMs:1000,mediaTimestampMs:40,durationMs:20};
  writer.audioPair(new Uint8Array([1]),new Uint8Array([2]),timing);
  writer.video(new Uint8Array([3]),{...timing,durationMs:1000});
  writer.audioPair(new Uint8Array([4]),new Uint8Array([5]),{...timing,mediaTimestampMs:60});
  const views=sent.map(value=>new DataView(value));
  assert.deepEqual(views.map(view=>view.getUint32(6,false)),[0,0,1]);
  assert.deepEqual(views.map(view=>view.getUint8(4)),[3,2,3]);
  assert.ok(views.every(view=>view.getFloat64(10,false)===1012.5));
  assert.deepEqual(views.map(view=>view.getUint16(26,false)),[850,420,850]);
});

test('packet validation rejects unsafe sizes and timestamps', () => {
  const base={stream:'video',codec:'h264',seq:0,captureServerWallMs:1,
    mediaTimestampMs:0,durationMs:1,deadlineOffsetMs:1};
  assert.throws(()=>packWmp2Packet(base,new Uint8Array()),/must not be empty/);
  assert.throws(()=>packWmp2Packet({...base,seq:-1},new Uint8Array([1])),/seq/);
  assert.throws(()=>packApr1Payload(new Uint8Array(),null),/must not be empty/);
});

test('native packet timeline preserves normal Opus PTS and corrects a clamped priming PTS', () => {
  const run = samples => {
    const output = [];
    const timeline = new NativePacketTimeline(packet => output.push(packet.sample));
    for (const sample of samples) timeline.push({sample, duration: 320});
    timeline.finish();
    return output;
  };
  assert.deepEqual(run([0, 320, 640]), [0, 320, 640]);
  assert.deepEqual(run([0, 216, 536]), [-104, 216, 536]);
  assert.deepEqual(run([-104, 216, 536]), [-104, 216, 536]);
});

test('packet writer normalizes the first timestamp independently for audio and video', () => {
  const sent = [];
  const writer = new Wmp2PacketWriter({send: packet => sent.push(new DataView(packet))});
  const base = {captureWallMs: 1000, durationMs: 20};
  writer.audioPair(Uint8Array.of(8), Uint8Array.of(8), {...base, mediaTimestampMs: -6.5});
  writer.video(Uint8Array.of(1), {...base, mediaTimestampMs: 731, durationMs: 1000});
  writer.audioPair(Uint8Array.of(8), Uint8Array.of(8), {...base, mediaTimestampMs: 13.5});
  writer.video(Uint8Array.of(1), {...base, mediaTimestampMs: 1731, durationMs: 1000});
  assert.deepEqual(sent.map(view => view.getUint32(18, false)), [0, 0, 20, 1000]);
});

test('Opus TOC validates actual packet duration instead of trusting WebCodecs metadata', () => {
  assert.equal(opusPacketSamples(Uint8Array.of(0x08)), 320, 'one 20ms frame');
  assert.equal(opusPacketSamples(Uint8Array.of(0x18)), 960, 'one 60ms frame');
  assert.equal(opusPacketSamples(Uint8Array.of(0x09)), 640, 'two 20ms frames');
  assert.throws(() => opusPacketSamples(Uint8Array.of(0x1b)), /Truncated/);
  assert.throws(() => opusPacketSamples(Uint8Array.of(0x1b, 3)), /Invalid/);
  assert.throws(() => opusPacketSamples(new Uint8Array()), /Empty/);
});

test('clock sends five strictly increasing samples serially and ignores reversed timestamps', async () => {
  const sent = [], ready = [];
  let reads = 0;
  const clock = new Wmp2Clock({send: event => sent.push(event),
    onReady: offset => ready.push(offset), now: () => 1000.4 + reads++ * 30,
    sampleSpacingMs: 1, timeoutMs: 50, intervalMs: 100000});
  clock.start();
  assert.equal(sent.length, 1);
  const first = sent[0];
  clock.accept({type:'clock.sync.ack', client_send_wall_ms:first.client_send_wall_ms,
    server_recv_wall_ms:1100, server_send_wall_ms:1099});
  assert.equal(sent.length, 1, 'the next sample waits for a valid acknowledgement');
  assert.equal(ready.length, 0, 'malformed acknowledgement must not consume the sample');
  clock.accept({type:'clock.sync.ack', client_send_wall_ms:first.client_send_wall_ms,
    server_recv_wall_ms:first.client_send_wall_ms + 2,
    server_send_wall_ms:first.client_send_wall_ms + 3});
  assert.equal(sent.length, 2);
  for (let index = 1; index < 5; index++) {
    const event = sent[index];
    clock.accept({type:'clock.sync.ack', client_send_wall_ms:event.client_send_wall_ms,
      server_recv_wall_ms:event.client_send_wall_ms + 2,
      server_send_wall_ms:event.client_send_wall_ms + 3});
    assert.equal(sent.length, Math.min(5, index + 2));
  }
  assert.ok(sent.every(event => Number.isSafeInteger(event.client_send_wall_ms)));
  assert.equal(new Set(sent.map(event => event.client_send_wall_ms)).size, 5);
  assert.ok(sent.every((event, index) => index === 0 ||
    event.client_send_wall_ms > sent[index - 1].client_send_wall_ms));
  assert.equal(ready.length, 1);
  clock.close();
});

test('Wmp2VideoUplink requests an IDR keyframe when dynamic ROI shifts', () => {
  const writer = new Wmp2PacketWriter({send() {}});
  const uplink = new Wmp2VideoUplink({writer});
  uplink.needsKeyframe = false;
  uplink.setRoi([0.2, 0.1, 0.5, 0.6]);
  assert.equal(uplink.needsKeyframe, true);
  assert.deepEqual(uplink.roi, [0.2, 0.1, 0.5, 0.6]);
  uplink.needsKeyframe = false;
  uplink.setRoi([0.2, 0.1, 0.5, 0.6]);
  assert.equal(uplink.needsKeyframe, false, 'unchanged ROI must not force extra keyframe');
  uplink.setRoi(null);
  assert.equal(uplink.needsKeyframe, true);
});
