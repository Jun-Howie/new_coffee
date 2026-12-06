import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LipTimeline } from '../src/coffee_helper/static/lip-timeline.js';
import { OmniClient } from '../src/coffee_helper/static/rtc-omni.js';
import { createImmersiveStageAdapter } from '../src/coffee_helper/static/immersive-stage-adapter.js';
import { createBrewDemo } from '../src/coffee_helper/static/immersive-brew-demo.js';

function frame(value) {
  return Array.from({ length: 52 }, () => value);
}

function delta(utteranceId, responseId, offsets, shapes) {
  return {
    type: 'response.lip.delta',
    utterance_id: utteranceId,
    response_id: responseId,
    layout: 'mouth-native52',
    sample_offsets: offsets,
    blendshapes: shapes,
  };
}

test('LipTimeline follows the sample clock, evicts clears, and stays bounded', () => {
  const timeline = new LipTimeline({ maxUnits: 2, maxFrames: 2 });
  timeline.observe(delta('u1', 'r1', [0, 10, 30], [frame(1), frame(2), frame(3)]));
  assert.equal(timeline.sample('u1', 10)[0], 2);
  assert.equal(timeline.sample('u1', 12)[0], 2, 'held frame stays until a later offset is reached');
  assert.equal(timeline.sample('u1', 0), null, 'superseded frames are pruned');
  assert.equal(timeline.sample('u1', 30)[0], 3);
  timeline.observe(delta('u1', 'r1', [5], [frame(9)]));
  assert.equal(timeline.sample('u1', 40)[0], 3, 'older offsets do not rewind a monotonic timeline');

  timeline.observe({ type: 'response.lip.delta', utterance_id: 'bad', layout: 'viseme',
    sample_offsets: [0], blendshapes: [frame(1)] });
  timeline.observe({ type: 'response.lip.delta', layout: 'mouth-native52',
    sample_offsets: [0], blendshapes: [frame(1)] });
  timeline.observe({ type: 'response.lip.delta', utterance_id: 'bad', layout: 'mouth-native52',
    sample_offsets: [0, 1], blendshapes: [frame(1)] });
  assert.equal(timeline.sample('bad', 10), null);

  timeline.observe(delta('u2', 'r2', [0], [frame(4)]));
  timeline.observe(delta('u3', 'r3', [0], [frame(5)]));
  assert.equal(timeline.sample('u1', 30), null, 'oldest unit is evicted at maxUnits');
  assert.equal(timeline.sample('u3', 0)[0], 5);

  timeline.observe({ type: 'playback.clear', response_ids: ['r3'] });
  assert.equal(timeline.sample('u3', 0), null);
  assert.equal(timeline.sample('u2', 0)[0], 4);
  timeline.observe({ type: 'response.lip.failed', utterance_id: 'u2' });
  assert.equal(timeline.sample('u2', 0), null);
  timeline.observe(delta('u4', 'r4', [0, 8], [frame(6), frame(7)]));
  timeline.observe({ type: 'playback.completed', utterance_id: 'u4' });
  assert.equal(timeline.sample('u4', 8), null);
  timeline.observe(delta('u5', 'r5', [0], [frame(8)]));
  timeline.observe({ type: 'playback.clear', response_id: 'r5' });
  assert.equal(timeline.sample('u5', 0), null);
  timeline.observe(delta('u6', 'r6', [0], [frame(1)]));
  timeline.clear();
  assert.equal(timeline.sample('u6', 0), null);
});

function omni() {
  const client = new OmniClient({});
  const lips = [];
  client.epoch = 1;
  client.node = { port: { postMessage() {} } };
  client.socket = { readyState: 1, send() {} };
  client.context = { currentTime: 2, getOutputTimestamp: () => ({ contextTime: 4 }) };
  client.on('lipFrame', event => lips.push(event));
  return { client, lips };
}

test('acked playback samples the viseme and failure, clear, hold, and disconnect close the mouth', async () => {
  const { client, lips } = omni();
  client.handle({ type: 'response.utterance', utterance_id: 'u', response_id: 'r', text: '你好' });
  client.handle(delta('u', 'r', [0, 100, 240], [frame(0.1), frame(0.5), frame(0.9)]));
  client.pendingAcks.set('u', [{ played_samples: 100, context_end: 1 }]);
  client.flushAcks();
  assert.equal(lips.at(-1).utteranceId, 'u');
  assert.equal(lips.at(-1).blendshapes[0], 0.5);
  client.handle({ type: 'response.lip.failed', utterance_id: 'u' });
  assert.equal(lips.at(-1).blendshapes, null);
  assert.equal(client.lipTimeline.sample('u', 100), null);

  const next = omni();
  next.client.handle({ type: 'response.utterance', utterance_id: 'done', response_id: 'r2', text: '好' });
  next.client.units.get('done').started = true;
  next.client.handle(delta('done', 'r2', [0], [frame(0.3)]));
  next.client.handle({ type: 'playback.completed', utterance_id: 'done' });
  assert.equal(next.lips.at(-1).blendshapes, null);
  assert.equal(next.client.units.has('done'), false);

  const held = omni();
  held.client.units.set('u', { started: true, utterance_id: 'u', generation: 0, played: 10, rate: 16000 });
  held.client.worklet({ type: 'playback.hold', id: 'u', held: true });
  assert.deepEqual(held.lips.at(-1), { utteranceId: null, blendshapes: null });

  const cleared = omni();
  cleared.client.handle({ type: 'response.utterance', utterance_id: 'live', response_id: 'keep', text: '还在' });
  cleared.client.units.get('live').started = true;
  cleared.client.handle(delta('live', 'keep', [0], [frame(0.4)]));
  cleared.client.handle({ type: 'response.utterance', utterance_id: 'old', response_id: 'drop', text: '停' });
  cleared.client.units.get('old').started = true;
  cleared.client.handle(delta('old', 'drop', [0], [frame(0.8)]));
  cleared.client.handle({ type: 'playback.clear', epoch: 1, response_ids: ['drop'] });
  assert.equal(cleared.client.lipTimeline.sample('old', 10), null);
  assert.ok(Math.abs(cleared.client.lipTimeline.sample('live', 0)[0] - 0.4) < 1e-6);
  assert.ok(cleared.lips.some(event => event.utteranceId === 'old' && event.blendshapes === null));

  const ending = omni();
  ending.client.context = { state: 'running', close: async () => {} };
  ending.client.node.disconnect = () => {};
  ending.client.socket.close = () => {};
  await ending.client.disconnect();
  assert.deepEqual(ending.lips.at(-1), { utteranceId: null, blendshapes: null });
});

function stageFixture(finish = () => Promise.resolve()) {
  const calls = [];
  const stage = Object.fromEntries(['enterStage', 'updateTelemetry', 'setHardBlocked', 'setInteraction', 'clearInteraction', 'setInset'].map(name =>
    [name, (...args) => { calls.push([name, ...args]); return Promise.resolve(); }]));
  stage.finishCurrentAction = () => { calls.push(['finishCurrentAction']); return finish(); };
  return { adapter: createImmersiveStageAdapter(stage), calls };
}

const entered = calls => calls.filter(call => call[0] === 'enterStage');

test('the immersive stage walks every brew step, stops water, and pins the paper wall only while it is wrong', async () => {
  const { adapter, calls } = stageFixture();
  const steps = [
    [{ phase: 'choose_bean', choosing_bean: true }, 'idle'],
    [{ phase: 'dripper' }, 'place_dripper'],
    [{ phase: 'paper' }, 'place_paper'],
  ];
  for (const [state, stageId] of steps) {
    adapter.applyServerState(state);
    assert.equal(entered(calls).at(-1)[1], stageId);
  }
  adapter.applyServerState({ phase: 'paper', step_elapsed: 2 });
  assert.equal(entered(calls).length, steps.length, 'clock updates do not restart the same stage');
  assert.equal(calls.filter(call => call[0] === 'updateTelemetry').at(-1)[1].stepElapsed, 2);

  adapter.applyServerState({ phase: 'rinse' });
  assert.equal(entered(calls).at(-1)[1], 'rinse');
  adapter.applyServerState({ phase: 'discard_rinse' });
  assert.ok(calls.some(call => call[0] === 'finishCurrentAction'));
  await Promise.resolve();
  assert.equal(entered(calls).at(-1)[1], 'discard_rinse');
  adapter.applyServerState({ phase: 'grounds' });
  adapter.applyServerState({ phase: 'first_pour', pours: 0, target_pours: 3 });
  adapter.applyServerState({ phase: 'pouring', pours: 1, step_elapsed: 3 });
  assert.equal(entered(calls).at(-1)[2].startFrom, 'mid_flow');
  assert.equal(entered(calls).at(-1)[2].loopMiddle, true);
  adapter.applyServerState({ phase: 'wait', pours: 1, remaining: 12, step_elapsed: 1 });
  assert.ok(calls.filter(call => call[0] === 'finishCurrentAction').length >= 2);
  await Promise.resolve();
  assert.equal(entered(calls).at(-1)[1], 'bloom');
  assert.deepEqual(calls.filter(call => call[0] === 'updateTelemetry').at(-1)[1], { remaining: 12, stepElapsed: 1 });
  adapter.applyServerState({ phase: 'intermediate_wait', pours: 1 });
  adapter.applyServerState({ phase: 'next_pour', pours: 1, target_pours: 3 });
  assert.equal(entered(calls).at(-1)[1], 'pour');
  adapter.applyServerState({ phase: 'drawdown' });
  await Promise.resolve();
  assert.equal(entered(calls).at(-1)[1], 'drawdown');
  adapter.applyServerState({ phase: 'done', pours: 3 });
  assert.equal(entered(calls).at(-1)[1], 'serve');
  assert.deepEqual(entered(calls).map(call => call[1]), [
    'idle', 'place_dripper', 'place_paper', 'rinse', 'discard_rinse', 'add_grounds',
    'pour', 'pour', 'bloom', 'wait_level', 'pour', 'drawdown', 'serve',
  ]);

  const safety = stageFixture();
  safety.adapter.applyServerState({ phase: 'pouring', pours: 1,
    rtc_progress: { phase: 'pouring', fresh: true, next_action: { key: 'stop_water' } } });
  assert.equal(entered(safety.calls).at(-1)[2].mode, 'hold');
  assert.ok(safety.calls.some(call => call[0] === 'setInteraction' && call[1] === 'warn_stop_water' && call[2].owner === 'safety'));
  safety.adapter.applyVoiceStatus({ input: 'speaking', output: 'idle' });
  safety.adapter.applyPlayback({ type: 'start', playbackId: 'overflow', kind: 'guidance', key: 'overflow', text: '先停水。' });
  assert.equal(entered(safety.calls).at(-1)[2].mode, 'hold');
  assert.ok(safety.calls.some(call => call[0] === 'setInteraction' && call[1] === 'warn_stop_water' && call[2].owner === 'playback-safety'));
  const beforeClear = safety.calls.length;
  safety.adapter.applyServerState({ phase: 'pouring', pours: 1, step_elapsed: 4 });
  const tail = safety.calls.slice(beforeClear);
  assert.ok(tail.some(call => call[0] === 'clearInteraction' && call[1] === 'safety'));
  assert.ok(!tail.some(call => call[0] === 'clearInteraction' && call[1] === 'rtc-voice'));
  assert.ok(tail.some(call => call[0] === 'setInteraction' && call[1] === 'listening' && call[2].owner === 'rtc-voice'));

  const paper = stageFixture();
  paper.adapter.applyServerState({ phase: 'paper',
    rtc_progress: { phase: 'paper', fresh: true, next_action: { key: 'paper_fit' } } });
  assert.ok(paper.calls.some(call => call[0] === 'setInteraction' && call[1] === 'fix_paper' && call[2].owner === 'safety'));
  assert.deepEqual(paper.calls.find(call => call[0] === 'setInset'), ['setInset', 'paper_wall', { mode: 'pinned' }]);
  paper.adapter.applyServerState({ phase: 'paper', step_elapsed: 1,
    rtc_progress: { phase: 'paper', fresh: true, next_action: { key: 'place_paper' } } });
  assert.deepEqual(paper.calls.filter(call => call[0] === 'setInset').at(-1), ['setInset', null, { mode: 'auto' }]);
});

test('brew demo forwards lip frames and closes them on hold, pause, prepare, and dispose', async () => {
  const calls = [];
  const stage = {
    ready: Promise.resolve(), on() {}, getState: () => ({ acting: false }),
    setLipsyncTrack() {}, setSpeaking() {}, setMood() {}, enterStage() {},
    setLipFrame52: values => calls.push(['lip', values]),
    setLipWeights: vowels => calls.push(['weights', vowels]),
    highlight: target => { calls.push(['highlight', target]); return target === 'kettle'; },
    dispose: () => calls.push(['dispose']),
  };
  const host = { dataset: {} };
  const demo = createBrewDemo(host, { supportsWebGPU: () => true,
    loadStage: async () => ({ createBrewStage: () => stage }),
    createAdapter: () => ({ applyServerState() {}, applyPlayback() {}, applyVoiceStatus() {}, dispose() {} }) });
  demo.applyServerState({ phase: 'paper' }, { active: true });
  await new Promise(resolve => setImmediate(resolve));
  const weights = new Array(52).fill(0);
  weights[40] = 1;
  demo.setLipFrame52(weights);
  demo.setLipWeights({ aa: 0.1, ee: 0, ih: 0, oh: 0.2, ou: 0.7 });
  assert.equal(calls.find(call => call[0] === 'weights')[1].ou, 0.7);
  assert.equal(demo.highlight('kettle', { selection: true }), true);
  assert.equal(demo.highlight('nope'), false);
  demo.applyPlayback({ type: 'start', playbackId: 'heard' });
  demo.applyPlayback({ type: 'hold', playbackId: 'heard', held: true });
  assert.equal(calls.filter(call => call[0] === 'lip').at(-1)[1], null);
  demo.pause();
  assert.equal(calls.filter(call => call[0] === 'lip').at(-1)[1], null);
  demo.prepareStart();
  assert.equal(calls.filter(call => call[0] === 'lip').at(-1)[1], null);
  demo.dispose();
  assert.equal(calls.at(-1)[0], 'dispose');
  assert.ok(calls.filter(call => call[0] === 'lip').at(-1)[1] === null);
});
