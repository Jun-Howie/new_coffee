import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {createBrewGuide} from '../src/coffee_helper/static/brew-guide.js';
import {createBrewDemo} from '../src/coffee_helper/static/brew-demo.js';

const content = JSON.parse(await readFile(
  new URL('../src/coffee_helper/static/brew-guide.json', import.meta.url), 'utf8'
));

function element() {
  return {
    children: [],
    dataset: {},
    style: {setProperty() {}},
    classList: {toggle() {}, add() {}, remove() {}},
    getContext() {return null;},
    setAttribute() {},
    removeAttribute() {},
    append(...children) {this.children.push(...children);},
    replaceChildren(...children) {this.children = children;},
  };
}

test('live guide waits for physical confirmations before showing an action', async () => {
  const elements = new Map();
  const byId = id => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const frames = new Set();
  let frame = 0;
  globalThis.document = {getElementById: byId, querySelectorAll: () => [], createElement: element};
  globalThis.window = {matchMedia: () => ({matches: false})};
  globalThis.requestAnimationFrame = () => {
    frames.add(++frame);
    return frame;
  };
  globalThis.cancelAnimationFrame = id => frames.delete(id);
  globalThis.fetch = async () => ({ok: true, json: async () => content});
  const guide = await createBrewGuide();
  const active = {active: true};
  assert.equal(frames.size, 0);

  guide.update({phase: 'paper'}, active);
  assert.match(byId('guideInstruction').textContent, /放入滤纸并撑开/);
  assert.match(byId('guideCheck').textContent, /^请检查/);
  assert.equal(byId('guideBeats').children[2].textContent, '看边缘，轻按有缝的地方');
  guide.update({phase: 'paper'}, active);
  assert.equal(byId('guideTitle').textContent, '放入滤纸');

  guide.update({phase: 'first_pour', pending_actions: ['paper_checked']}, active);
  assert.match(byId('guideInstruction').textContent, /先检查滤纸/);
  assert.equal(byId('guideReplay').disabled, true);
  byId('guideReplay').onclick();

  guide.update({phase: 'first_pour', pending_actions: []}, active);
  assert.match(byId('guideInstruction').textContent, /缓缓注水/);
  assert.equal(byId('guideReplay').disabled, false);
  byId('guideWhy').onclick();
  guide.update({phase: 'first_pour', visibility: 'clear', pending_actions: []}, active);
  assert.equal(byId('guideExplanation').hidden, false);

  guide.update({phase: 'wait', remaining: 17.2}, active);
  assert.match(byId('guideInstruction').textContent, /有没有小气泡/);
  assert.match(byId('guideInstruction').textContent, /还剩 18 秒/);
  guide.update({phase: 'wait', remaining: 4}, active);
  assert.match(byId('guideInstruction').textContent, /还剩 4 秒/);
  assert.equal(byId('guideTitle').textContent, '等待闷蒸');

  guide.update({phase: 'intermediate_wait', pours: 1, target_pours: 5}, active);
  assert.match(byId('guideInstruction').textContent, /先放下水壶/);
  guide.update({phase: 'next_pour', pours: 1, target_pours: 5, pending_actions: ['next_ready']}, active);
  assert.equal(byId('guideReplay').disabled, true);
  guide.update({phase: 'next_pour', pours: 1, target_pours: 5, pending_actions: []}, active);
  assert.match(byId('guideProgress').textContent, /第 2 \/ 5 轮注水/);

  const nextPourInstruction = byId('guideInstruction').textContent;
  guide.update({phase:'next_pour',pours:1,target_pours:5,visual_health:{status:'checking',reason:'judgment_unavailable'}},active);
  assert.equal(byId('visualHealth').textContent,'正在核实器具…');
  assert.equal(byId('guideInstruction').textContent,nextPourInstruction);
  assert.equal(byId('guideReplay').disabled,false);

  guide.update({phase:'next_pour',pours:1,target_pours:5,visual_health:{status:'checking',reason:'camera_moved'}},active);
  assert.equal(byId('guideReplay').disabled,true);
  guide.update({phase:'next_pour',pours:1,target_pours:5,visual_health:{status:'checking',reason:'judgment_unavailable'}},active);
  assert.equal(byId('guideReplay').disabled,false);

  guide.update({phase:'next_pour',pours:1,target_pours:5,visual_health:{status:'lost',reason:'camera_moved',revision:2}},active);
  assert.equal(byId('guideReplay').disabled,true);
  assert.match(byId('visualHealth').textContent,/镜头/);
  guide.update({phase:'next_pour',pours:1,target_pours:5,visual_health:{status:'ok',reason:null,revision:3}},active);
  assert.equal(byId('guideReplay').disabled,false);
  assert.equal(byId('visualHealth').hidden,true);

  guide.update({phase: 'drawdown'}, active);
  assert.equal(byId('guideTitle').textContent, '等待滴滤');
  guide.update({phase: 'done'}, active);
  assert.equal(byId('guideState').textContent, '冲煮完成');
  assert.equal(byId('guideReplay').disabled, false);
});

test('3D brew demo tracks paper rim cue and beat timeline without auto-advancing step', async () => {
  const frames = new Map();
  const beats = [];
  const poses = [];
  let nextFrame = 0;
  let currentNow = 0;
  const host = {dataset: {}};
  const demo = createBrewDemo(host, {
    now: () => currentNow,
    requestFrame: callback => {frames.set(++nextFrame, callback); return nextFrame;},
    cancelFrame: id => frames.delete(id),
    onBeat: (beat, playing) => beats.push([beat, playing]),
    loadRenderer: async () => ({
      createRiggedBearista: async () => ({
        rig: 'test-rig',
        setLipsyncTrack() {},
        setSpeaking() {},
        gesture() {},
        setBrewFrame(step, progress) {poses.push([step, Number(progress.toFixed(2))]); return {label: step, camera: 'front'};},
        dispose() {},
      }),
    }),
  });
  function tick(time) {
    currentNow = time;
    const [id, callback] = frames.entries().next().value;
    frames.delete(id);
    callback(time);
  }
  const done = demo.play('paper');
  await new Promise(resolve => setImmediate(resolve));
  demo.setPaperCue(true);
  assert.equal(host.dataset.paperCue, 'true');
  assert.deepEqual(beats.at(-1), [0, true]);
  tick(2500);
  assert.deepEqual(beats.at(-1), [1, true]);
  demo.setPaperCue(false);
  assert.equal(host.dataset.paperCue, 'false');
  tick(4700);
  assert.deepEqual(beats.at(-1), [2, true]);
  tick(6600);
  assert.deepEqual((await done).reason, 'completed');
  assert.deepEqual(beats.at(-1), [2, false]);
  assert.equal(frames.size, 0);
  assert.equal(poses.at(-1)[0], 'paper');
});

