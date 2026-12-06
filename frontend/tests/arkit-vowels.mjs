import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BIAS,
  EXP135_BLENDSHAPE_NAMES,
  MOUTH_FEATURE_GROUPS,
  VRM_MOUTH_VISEMES,
  W,
  arkitArrayToVrmVowels,
  arkitDictToVrmVowels,
  combinedMouthOpenness,
  createMultiVowelApplier,
  normalizeVowelAperture,
} from '../src/stage-webgpu/bear/arkit-vowels.js';
import { createLipsync } from '../src/stage-webgpu/bear/lipsync.js';

const dominant = vowels => Object.entries(vowels).sort((left, right) => right[1] - left[1])[0][0];

test('EXP135 keeps 52 channels with adjacent left/right pairs', () => {
  assert.equal(EXP135_BLENDSHAPE_NAMES.length, 52);
  assert.equal(new Set(EXP135_BLENDSHAPE_NAMES).size, 52);
  assert.equal(EXP135_BLENDSHAPE_NAMES[19], 'jawOpen');
  assert.equal(EXP135_BLENDSHAPE_NAMES[40], 'mouthPucker');
  assert.equal(EXP135_BLENDSHAPE_NAMES[41], 'mouthFunnel');
  assert.deepEqual(VRM_MOUTH_VISEMES, ['aa', 'ee', 'ih', 'oh', 'ou']);
  assert.equal(MOUTH_FEATURE_GROUPS.length, 17);
  assert.equal(W.length, 17);
  assert.ok(W.every(row => row.length === 5));
  assert.equal(BIAS.length, 5);
  for (let index = 0; index < EXP135_BLENDSHAPE_NAMES.length; index += 1) {
    const name = EXP135_BLENDSHAPE_NAMES[index];
    if (!name.endsWith('Left')) continue;
    assert.equal(EXP135_BLENDSHAPE_NAMES[index + 1], `${name.slice(0, -4)}Right`);
  }
  assert.equal(EXP135_BLENDSHAPE_NAMES[EXP135_BLENDSHAPE_NAMES.indexOf('jawLeft') + 1], 'jawRight');
});

test('silence and invalid frames stay closed', () => {
  assert.deepEqual(arkitDictToVrmVowels({}), { aa: 0, ee: 0, ih: 0, oh: 0, ou: 0 });
  assert.deepEqual(arkitArrayToVrmVowels(new Array(52).fill(0)), { aa: 0, ee: 0, ih: 0, oh: 0, ou: 0 });
  for (const value of [null, undefined, [], new Array(51).fill(1), 'mouth', {}]) {
    if (value && !Array.isArray(value) && typeof value === 'object') continue;
    assert.deepEqual(arkitArrayToVrmVowels(value), { aa: 0, ee: 0, ih: 0, oh: 0, ou: 0 });
  }
  assert.deepEqual(arkitDictToVrmVowels(null), { aa: 0, ee: 0, ih: 0, oh: 0, ou: 0 });
  const loud = new Array(52).fill(Number.NaN);
  loud[19] = Number.POSITIVE_INFINITY;
  assert.deepEqual(arkitArrayToVrmVowels(loud), { aa: 0, ee: 0, ih: 0, oh: 0, ou: 0 });
});

test('jaw, pucker, funnel, and smile drive aa, ou, oh, and ee/ih', () => {
  const jaw = arkitDictToVrmVowels({ jawOpen: 1 });
  assert.equal(dominant(jaw), 'aa');
  assert.ok(jaw.aa > jaw.oh && jaw.aa > 0.5);

  const pucker = arkitDictToVrmVowels({ mouthPucker: 1 });
  assert.equal(dominant(pucker), 'ou');
  assert.ok(pucker.ou > pucker.oh && pucker.ou > 0.5);

  const funnel = arkitDictToVrmVowels({ mouthFunnel: 1 });
  assert.equal(dominant(funnel), 'oh');
  assert.ok(funnel.oh > funnel.ou && funnel.oh > funnel.aa);

  const smile = arkitDictToVrmVowels({ mouthSmileLeft: 1, mouthSmileRight: 1 });
  assert.ok(smile.ee > smile.aa && smile.ih > smile.aa);
  assert.ok(smile.ee > smile.oh && smile.ih > smile.ou);
  assert.ok(smile.ih >= smile.ee && smile.ih > 0.5);

  const clamped = new Array(52).fill(0);
  clamped[19] = 4;
  assert.deepEqual(arkitArrayToVrmVowels(clamped), jaw);
});

test('normalizeVowelAperture scales every vowel when the mouth is not that open', () => {
  const vowels = { aa: 1, ee: 1, ih: 1, oh: 1, ou: 1 };
  const before = 0.5 + 0.2 + 0.06 + 0.45 + 0.2;
  normalizeVowelAperture({ jawOpen: 0.1 }, vowels);
  const scale = 0.1 / before;
  for (const name of VRM_MOUTH_VISEMES) assert.ok(Math.abs(vowels[name] - scale) < 1e-12);
  const mixed = arkitDictToVrmVowels({ jawOpen: 0.05, mouthSmileLeft: 1, mouthSmileRight: 1 });
  const pure = arkitDictToVrmVowels({ mouthSmileLeft: 1, mouthSmileRight: 1 });
  assert.ok(mixed.ee < pure.ee && mixed.ih < pure.ih);
  assert.ok(mixed.ih > mixed.aa && mixed.ee > mixed.ou);
  assert.equal(combinedMouthOpenness(mixed), Math.min(1, Math.max(mixed.aa, mixed.ee, mixed.ih, mixed.oh, mixed.ou)));
});

test('closed-mouth ink uses one combined opening instead of the last vowel', () => {
  const aa = [0];
  const ee = [0];
  const oh = [0];
  const material = { opacity: 1 };
  const samples = [];
  const apply = createMultiVowelApplier(
    [
      { name: 'aa', bindings: [{ values: aa, index: 0, weight: 1 }] },
      { name: 'ee', bindings: [{ values: ee, index: 0, weight: 1 }] },
      { name: 'oh', bindings: [{ values: oh, index: 0, weight: 1 }] },
    ],
    [{ material, original: 1, target: 0 }],
    (from, to, t) => {
      samples.push(t);
      return from + (to - from) * t;
    },
  );
  const openness = apply({ aa: 0.15, ee: 0.45, ih: 0.05, oh: 0.8, ou: 0.25 });
  assert.deepEqual(samples, [0.8]);
  assert.equal(openness, 0.8);
  assert.ok(Math.abs(material.opacity - 0.2) < 1e-12);
  assert.equal(aa[0], 0.15);
  assert.equal(ee[0], 0.45);
  assert.equal(oh[0], 0.8);
  apply(0.4);
  assert.deepEqual(samples, [0.8, 0.4]);
  assert.equal(aa[0], 0.4);
  assert.equal(ee[0], 0);
  assert.equal(material.opacity, 0.6);
});

test('native vowels ease toward a frame and a cleared target closes the mouth', () => {
  const frames = [];
  const lipsync = createLipsync(value => frames.push({ ...value }));
  const weights = new Array(52).fill(0);
  weights[19] = 1;
  lipsync.setLipFrame52(weights);
  lipsync.update(0.1);
  const spoken = frames.at(-1);
  assert.ok(spoken.aa > spoken.ee && spoken.aa > spoken.ou && spoken.aa > 0.4);
  lipsync.setLipWeights({ aa: 0, ee: 0, ih: 0, oh: 0, ou: 1 });
  lipsync.update(0.4);
  const rounded = frames.at(-1).ou;
  assert.ok(rounded > 0.8);
  lipsync.update(0.2);
  assert.ok(frames.at(-1).ou < rounded);
  lipsync.setLipWeights(null);
  assert.deepEqual(frames.at(-1), { aa: 0, ee: 0, ih: 0, oh: 0, ou: 0 });
  lipsync.setLipFrame52([1, 2, 3]);
  assert.deepEqual(frames.at(-1), { aa: 0, ee: 0, ih: 0, oh: 0, ou: 0 });
});
