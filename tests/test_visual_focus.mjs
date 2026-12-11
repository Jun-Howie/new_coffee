import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  loadStageVisualFocus,
  normalizedVisualFocus,
  restoreStageVisualFocus,
  saveStageVisualFocus,
  STAGE_VISUAL_FOCUS_KEY,
} from '../src/coffee_helper/static/visual-focus.js';

function storage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
    value: key => values.get(key),
  };
}

test('stage visual focus persists a normalized independent copy', () => {
  const store = storage();
  const input = [.18, .12, .58, .76];
  const saved = saveStageVisualFocus(input, store);
  input[0] = .9;
  assert.deepEqual(saved, [.18, .12, .58, .76]);
  assert.equal(store.value(STAGE_VISUAL_FOCUS_KEY), '[0.18,0.12,0.58,0.76]');
  assert.deepEqual(loadStageVisualFocus(store), [.18, .12, .58, .76]);
});

test('clearing focus removes it and invalid persisted boxes fail closed', () => {
  const store = storage({[STAGE_VISUAL_FOCUS_KEY]: '[0.9,0.1,0.5,0.5]'});
  assert.equal(loadStageVisualFocus(store), null);
  saveStageVisualFocus([.1, .1, .6, .7], store);
  saveStageVisualFocus(null, store);
  assert.equal(store.value(STAGE_VISUAL_FOCUS_KEY), undefined);
  assert.equal(loadStageVisualFocus(store), null);
  assert.equal(normalizedVisualFocus([0, 0, .04, .8]), null);
});

test('blocked browser storage never prevents visual focus use', () => {
  const blocked = {
    getItem() { throw Error('blocked'); },
    setItem() { throw Error('blocked'); },
    removeItem() { throw Error('blocked'); },
  };
  assert.equal(loadStageVisualFocus(blocked), null);
  assert.deepEqual(saveStageVisualFocus([.2, .2, .5, .5], blocked), [.2, .2, .5, .5]);
});

test('restoring focus configures RTC before it creates a live client', () => {
  const store = storage({[STAGE_VISUAL_FOCUS_KEY]: '[0.2,0.15,0.55,0.7]'});
  const configured = [];
  const focus = restoreStageVisualFocus({setVideoRoi: value => configured.push(value)}, store);
  assert.deepEqual(focus, [.2, .15, .55, .7]);
  assert.deepEqual(configured, [[.2, .15, .55, .7]]);
});
