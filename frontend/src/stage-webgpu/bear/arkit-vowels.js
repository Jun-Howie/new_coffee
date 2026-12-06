// ARKit 52 (EXP135, adjacent Left/Right pairs) -> VRM AEIOU.
// Fold the mouth into 17 symmetric features, fit Wᵀ·f − bias, then keep the
// predicted opening from exceeding the observed jaw/funnel aperture.

export const EXP135_BLENDSHAPE_NAMES = Object.freeze([
  'eyeBlinkLeft', 'eyeBlinkRight', 'eyeSquintLeft', 'eyeSquintRight',
  'eyeLookDownLeft', 'eyeLookDownRight', 'eyeLookInLeft', 'eyeLookInRight',
  'eyeWideLeft', 'eyeWideRight', 'eyeLookOutLeft', 'eyeLookOutRight',
  'eyeLookUpLeft', 'eyeLookUpRight', 'browDownLeft', 'browDownRight',
  'browInnerUp', 'browOuterUpLeft', 'browOuterUpRight', 'jawOpen',
  'mouthClose', 'jawLeft', 'jawRight', 'jawForward',
  'mouthUpperUpLeft', 'mouthUpperUpRight', 'mouthLowerDownLeft', 'mouthLowerDownRight',
  'mouthRollUpper', 'mouthRollLower', 'mouthSmileLeft', 'mouthSmileRight',
  'mouthDimpleLeft', 'mouthDimpleRight', 'mouthStretchLeft', 'mouthStretchRight',
  'mouthFrownLeft', 'mouthFrownRight', 'mouthPressLeft', 'mouthPressRight',
  'mouthPucker', 'mouthFunnel', 'mouthLeft', 'mouthRight',
  'mouthShrugLower', 'mouthShrugUpper', 'noseSneerLeft', 'noseSneerRight',
  'cheekPuff', 'cheekSquintLeft', 'cheekSquintRight', 'tongueOut',
]);

export const VRM_MOUTH_VISEMES = Object.freeze(['aa', 'ee', 'ih', 'oh', 'ou']);

export const MOUTH_FEATURE_GROUPS = Object.freeze([
  Object.freeze(['jawOpen']),
  Object.freeze(['mouthClose']),
  Object.freeze(['jawForward']),
  Object.freeze(['mouthFunnel']),
  Object.freeze(['mouthPucker']),
  Object.freeze(['mouthSmileLeft', 'mouthSmileRight']),
  Object.freeze(['mouthFrownLeft', 'mouthFrownRight']),
  Object.freeze(['mouthDimpleLeft', 'mouthDimpleRight']),
  Object.freeze(['mouthStretchLeft', 'mouthStretchRight']),
  Object.freeze(['mouthRollLower']),
  Object.freeze(['mouthRollUpper']),
  Object.freeze(['mouthShrugLower']),
  Object.freeze(['mouthShrugUpper']),
  Object.freeze(['mouthPressLeft', 'mouthPressRight']),
  Object.freeze(['mouthLowerDownLeft', 'mouthLowerDownRight']),
  Object.freeze(['mouthUpperUpLeft', 'mouthUpperUpRight']),
  Object.freeze(['cheekPuff']),
]);

// Columns are [aa, ee, ih, oh, ou]. Rows follow MOUTH_FEATURE_GROUPS.
export const W = Object.freeze([
  Object.freeze([0.9615, 0.3471, 0.0, 0.4369, 0.0]),
  Object.freeze([0.0, 0.0, 0.4295, 0.0669, 0.4135]),
  Object.freeze([0.0, 0.314, 0.0, 0.0, 0.0]),
  Object.freeze([0.0, 0.0, 0.0, 0.9233, 1.0243]),
  Object.freeze([0.0, 0.058, 0.0, 0.1743, 1.2532]),
  Object.freeze([0.0, 1.2902, 1.4973, 0.0, 0.0]),
  Object.freeze([0.0, 0.0, 0.0, 0.1722, 0.2277]),
  Object.freeze([0.0, 0.1107, 0.1073, 0.0, 0.0]),
  Object.freeze([0.16, 0.4357, 0.0, 0.0, 0.0]),
  Object.freeze([0.0, 0.0, 0.2479, 0.0, 0.0]),
  Object.freeze([0.0, 0.0, 0.0, 0.0, 0.0]),
  Object.freeze([0.0, 0.0, 0.5806, 0.0, 0.4967]),
  Object.freeze([0.0, 0.0, 0.087, 0.036, 0.0531]),
  Object.freeze([0.0, 0.0337, 0.0, 0.0, 0.2223]),
  Object.freeze([0.3343, 0.83, 0.0, 0.0, 0.0]),
  Object.freeze([0.0, 0.0875, 0.0, 0.0874, 0.0]),
  Object.freeze([0.0, 0.0, 0.0009, 0.0, 0.3313]),
]);

export const BIAS = Object.freeze([0.1263, 0.5537, 0.2429, 0.2306, 0.2201]);

export const VOWEL_OPEN_COEF = Object.freeze({ aa: 0.5, ee: 0.2, ih: 0.06, oh: 0.45, ou: 0.2 });

const SILENCE = Object.freeze({ aa: 0, ee: 0, ih: 0, oh: 0, ou: 0 });

function clamp01(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function channel(source, name) {
  const value = source?.[name];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function pair(source, left, right) {
  return (channel(source, left) + channel(source, right)) / 2;
}

export function silenceVowels() {
  return { aa: 0, ee: 0, ih: 0, oh: 0, ou: 0 };
}

export function extractMouthShape(arkit) {
  const open = clamp01(
    channel(arkit, 'jawOpen')
    + pair(arkit, 'mouthLowerDownLeft', 'mouthLowerDownRight') * 0.6
    + pair(arkit, 'mouthUpperUpLeft', 'mouthUpperUpRight') * 0.1
    - channel(arkit, 'mouthClose'),
  );
  const wide = clamp01(pair(arkit, 'mouthSmileLeft', 'mouthSmileRight'));
  const stretch = clamp01(pair(arkit, 'mouthStretchLeft', 'mouthStretchRight'));
  const pucker = clamp01(channel(arkit, 'mouthPucker'));
  const funnel = clamp01(channel(arkit, 'mouthFunnel'));
  const energy = clamp01(Math.max(open, wide, stretch, pucker, funnel));
  return { open, wide, stretch, pucker, funnel, energy };
}

export function normalizeVowelAperture(arkit, vowels) {
  if (!vowels || typeof vowels !== 'object') return vowels;
  const shape = extractMouthShape(arkit);
  const apertureIn = clamp01(shape.open + 0.5 * shape.funnel);
  let aperturePred = 0;
  for (const name of VRM_MOUTH_VISEMES) {
    const weight = vowels[name];
    aperturePred += VOWEL_OPEN_COEF[name] * (typeof weight === 'number' && Number.isFinite(weight) ? weight : 0);
  }
  if (aperturePred > apertureIn && aperturePred > 0) {
    const scale = apertureIn / aperturePred;
    for (const name of VRM_MOUTH_VISEMES) {
      const weight = vowels[name];
      if (typeof weight === 'number' && Number.isFinite(weight)) vowels[name] = weight * scale;
    }
  }
  return vowels;
}

export function combinedMouthOpenness(vowels) {
  const weights = VRM_MOUTH_VISEMES.map(name => {
    const value = vowels?.[name];
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  });
  return Math.min(1, Math.max(0, ...weights));
}

function dictionaryFrom(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || ArrayBuffer.isView(input)) return null;
  const dict = {};
  for (const name of EXP135_BLENDSHAPE_NAMES) dict[name] = clamp01(input[name]);
  return dict;
}

function projectVowels(dict) {
  const features = MOUTH_FEATURE_GROUPS.map(group => {
    let sum = 0;
    for (const name of group) sum += dict[name] ?? 0;
    return sum / group.length;
  });
  const vowels = silenceVowels();
  for (let column = 0; column < VRM_MOUTH_VISEMES.length; column += 1) {
    let value = -BIAS[column];
    for (let row = 0; row < features.length; row += 1) value += W[row][column] * features[row];
    vowels[VRM_MOUTH_VISEMES[column]] = Math.max(0, value);
  }
  return vowels;
}

// The fitted funnel column also loads `ou`. A pure funnel should read as oh,
// and a pure pucker as ou, before the opening guard runs.
function disambiguateRoundVowels(shape, vowels) {
  if (shape.funnel > shape.pucker && vowels.ou > vowels.oh) {
    if (vowels.oh > 0) vowels.ou = Math.min(vowels.ou, vowels.oh * 0.5);
    else {
      vowels.oh = vowels.ou;
      vowels.ou = 0;
    }
  } else if (shape.pucker > shape.funnel && vowels.oh > vowels.ou) {
    if (vowels.ou > 0) vowels.oh = Math.min(vowels.oh, vowels.ou * 0.5);
    else {
      vowels.ou = vowels.oh;
      vowels.oh = 0;
    }
  }
}

function finishVowels(vowels) {
  const out = silenceVowels();
  for (const name of VRM_MOUTH_VISEMES) out[name] = clamp01(vowels[name]);
  return out;
}

export function arkitDictToVrmVowels(arkit) {
  const dict = dictionaryFrom(arkit);
  if (!dict) return silenceVowels();
  const shape = extractMouthShape(dict);
  const vowels = projectVowels(dict);
  disambiguateRoundVowels(shape, vowels);
  const projected = { ...vowels };
  normalizeVowelAperture(dict, vowels);
  // A closed jaw still has to show smile and pucker. The opening guard would
  // otherwise scale those visemes to zero because their aperture is 0.
  const apertureIn = clamp01(shape.open + 0.5 * shape.funnel);
  if (shape.energy > 0 && apertureIn === 0) {
    for (const name of VRM_MOUTH_VISEMES) vowels[name] = projected[name];
  }
  return finishVowels(vowels);
}

function isWeightFrame(values) {
  return (Array.isArray(values) || ArrayBuffer.isView(values)) && values.length === EXP135_BLENDSHAPE_NAMES.length;
}

export function arkitArrayToVrmVowels(values52) {
  if (!isWeightFrame(values52)) return silenceVowels();
  const dict = {};
  for (let index = 0; index < EXP135_BLENDSHAPE_NAMES.length; index += 1) {
    const value = values52[index];
    dict[EXP135_BLENDSHAPE_NAMES[index]] = typeof value === 'number' && Number.isFinite(value) ? clamp01(value) : 0;
  }
  return arkitDictToVrmVowels(dict);
}

const defaultLerp = (from, to, t) => from + (to - from) * t;

/**
 * Apply five viseme morphs independently and fade the shared closed-mouth ink
 * once, from the combined opening. A later 0-weight vowel must not paint the
 * ink back to opaque.
 */
export function createMultiVowelApplier(drivers, alphaBinds, lerp = defaultLerp) {
  return function applyMouth(value) {
    const vowels = typeof value === 'number'
      ? { aa: clamp01(value), ee: 0, ih: 0, oh: 0, ou: 0 }
      : {
        aa: clamp01(value?.aa),
        ee: clamp01(value?.ee),
        ih: clamp01(value?.ih),
        oh: clamp01(value?.oh),
        ou: clamp01(value?.ou),
      };
    for (const driver of drivers ?? []) {
      const weight = vowels[driver.name] ?? 0;
      for (const bind of driver.bindings ?? []) {
        if (bind?.values && bind.index < bind.values.length) bind.values[bind.index] = weight * (bind.weight ?? 1);
      }
    }
    const openness = combinedMouthOpenness(vowels);
    for (const bind of alphaBinds ?? []) {
      bind.material.opacity = lerp(bind.original, bind.target, openness);
    }
    return openness;
  };
}

export { SILENCE };
