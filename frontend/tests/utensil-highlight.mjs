import assert from 'node:assert/strict';
import {test} from 'node:test';
import {sampleHighlight} from '../src/stage-webgpu/scene/carafe-highlight.js';

test('the glint overlaps both the exposure change and the contour, then the cue fully restores the scene', () => {
  const between = (value, min = 0, max = 1) => assert.ok(value > min && value < max, String(value));
  assert.equal(sampleHighlight(0).dim, 0);
  const entry = sampleHighlight(240);
  between(entry.dim);
  between(entry.glint);

  const handoff = sampleHighlight(1100);
  assert.equal(handoff.dim, 1);
  between(handoff.glint);
  between(handoff.rim);
  assert.ok(sampleHighlight(1140).glint < handoff.glint);
  assert.ok(sampleHighlight(1140).rim > handoff.rim);

  for (const ms of [1300, 1640, 1979]) {
    const hold = sampleHighlight(ms);
    assert.deepEqual([hold.rim, hold.dim, hold.glint, hold.nextFrameMs], [1, 1, 0, 1980 - ms]);
  }
  const exit = sampleHighlight(2230);
  between(exit.dim);
  between(exit.rim);
  for (const ms of [2480, 10000]) {
    const done = sampleHighlight(ms);
    assert.deepEqual([done.dim, done.glint, done.rim, done.nextFrameMs], [0, 0, 0, Infinity]);
  }
});

test('adjacent display frames never introduce a cut in the lighting', () => {
  for (let ms = 0; ms < 2500; ms += 16) {
    const a = sampleHighlight(ms), b = sampleHighlight(ms + 16);
    for (const key of ['dim','glint','rim']) assert.ok(Math.abs(b[key] - a[key]) < .1, key + ' at ' + ms);
  }
});
