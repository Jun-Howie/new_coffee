import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createCoffeeAvatar} from '../src/coffee_helper/static/coffee-avatar.js';

test('the avatar follows speech amplitude and closes its mouth when interrupted', () => {
  const node = {dataset: {}, style: {setProperty(name, value) {this[name] = value;}}};
  let frameId = 0, clock = 0;
  const frames = new Map();
  const avatar = createCoffeeAvatar(node, {
    schedule: callback => {frames.set(++frameId, callback); return frameId;},
    cancel: id => frames.delete(id),
  });
  const tick = () => {
    const [id, callback] = frames.entries().next().value;
    frames.delete(id);
    callback();
  };
  const samples = new Float32Array(4800);
  samples.fill(.12, 500, 2200);
  avatar.play({length:samples.length,sampleRate:4800,getChannelData:()=>samples},()=>clock);
  assert.equal(node.dataset.speaking, 'true');
  assert.equal(Number(node.style['--mouth-open']), 0);
  clock = .15;
  tick();
  assert.ok(Number(node.style['--mouth-open']) > .5);
  avatar.setQuiet(true);
  assert.equal(Number(node.style['--mouth-open']), 0);
  avatar.setQuiet(false);
  tick();
  assert.ok(Number(node.style['--mouth-open']) > .5);
  avatar.stop();
  assert.equal(node.dataset.speaking, 'false');
  assert.equal(Number(node.style['--mouth-open']), 0);
  assert.equal(frames.size, 0);
});

