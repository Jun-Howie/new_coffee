/**
 * Clean, frameless-label 2-preset WebGPU Picture-in-Picture detail inset.
 *
 * Presets:
 *  - 'paper_wall' : overhead angled view of the V60 filter wall & rim (rinse / dry-patch inspection)
 *  - 'coffee_bed' : tight overhead view of the coffee bed & water level (dosing / pours / bloom / wait)
 *
 * Zero text overlays, warm cream rounded bezel, zero GPU cost when opacity <= 0.
 */
import { float, min, mix, screenSize, screenUV, texture, uniform, vec2, vec3, vec4 } from 'three/tsl';
import { DRIPPER_Y0 } from './brew-layout.js';

export const INSET_PRESETS = Object.freeze({
  paper_wall: Object.freeze({
    focusOffset: Object.freeze([0, DRIPPER_Y0 + 0.42, 0]),
    useAbsoluteFocus: true,
    cameraOffset: Object.freeze([0.16, 1.50, 1.24]),
    fov: 33.0,
  }),
  coffee_bed: Object.freeze({
    focusOffset: Object.freeze([0, 0.06, 0]),
    useAbsoluteFocus: false, // Relative to bedCenter
    cameraOffset: Object.freeze([0.12, 1.36, 1.04]),
    fov: 32.5,
  }),
});

export const HARD_BLOCK_INTERACTIONS = new Set([
  'confirm_lock',
  'warn_stabilize',
  'occluded',
]);

export const DIALOGUE_INTERACTIONS = new Set([
  'listening',
  'answering',
]);

/**
 * 4-tier PiP arbitration:
 *   P0 Hard block (confirm lock, connection gap, utensil flight, tipped/occluded) -> hidden
 *   P1 Business pinned (explicitly pinned preset or null)                         -> pinned wins (even during dialogue!)
 *   P2 Pure dialogue yield (listening/answering with no pin)                      -> smooth fade by (1 - dialogueWeight)
 *   P3 Automatic stage choreography ('paper_wall' for rinse, 'coffee_bed' for grounds..wait_level)
 */
export function resolveInsetState({
  hardBlocked = false,
  flightActive = false,
  interactionKind = null,
  dialogueWeight = 0,
  pinnedMode = 'auto',   // 'auto' | 'pinned'
  pinnedPreset = null,   // 'paper_wall' | 'coffee_bed' | null
  autoPreset = null,     // 'paper_wall' | 'coffee_bed' | null
  autoWeight = 0,        // 0..1
} = {}) {
  // P0: Hard block always suppresses the inset cleanly.
  if (hardBlocked || flightActive || HARD_BLOCK_INTERACTIONS.has(interactionKind)) {
    return { preset: null, opacity: 0, tier: 'P0_hard_block' };
  }
  // P1: Business explicit pin overrides both dialogue yield and stage automation.
  if (pinnedMode === 'pinned') {
    const valid = pinnedPreset && Object.hasOwn(INSET_PRESETS, pinnedPreset) ? pinnedPreset : null;
    return { preset: valid, opacity: valid ? 1 : 0, tier: 'P1_pinned' };
  }
  // P3 base with P2 dialogue yield modulation.
  const validAuto = autoPreset && Object.hasOwn(INSET_PRESETS, autoPreset) ? autoPreset : null;
  if (!validAuto || autoWeight <= 0) {
    return { preset: null, opacity: 0, tier: 'P3_auto' };
  }
  const yieldScale = DIALOGUE_INTERACTIONS.has(interactionKind) || dialogueWeight > 0
    ? Math.max(0, 1 - Math.max(0, Math.min(1, dialogueWeight)))
    : 1;
  const opacity = Math.max(0, Math.min(1, autoWeight * yieldScale));
  return {
    preset: opacity > 0.001 ? validAuto : null,
    opacity,
    tier: yieldScale < 1 ? 'P2_dialogue_yield' : 'P3_auto',
  };
}

/**
 * WebGPU offscreen RenderTarget + TSL composite node for the clean 2-preset inset.
 * Backward compatible with numeric render(weight) calls (defaults to 'coffee_bed').
 */
export function createDetailInset(T, renderer, scene, bedCenter, { anchor = 'top-right' } = {}) {
  const width = 0.30, margin = 0.025, top = 0.11, aspect = 1.5;
  const target = new T.RenderTarget(1, 1, { type: T.HalfFloatType });
  const camera = new T.PerspectiveCamera(32.5, aspect, 0.035, 65);
  const bedOrigin = new T.Vector3(...bedCenter);

  const presetViews = {};
  for (const [key, spec] of Object.entries(INSET_PRESETS)) {
    const focus = spec.useAbsoluteFocus
      ? new T.Vector3(...spec.focusOffset)
      : bedOrigin.clone().add(new T.Vector3(...spec.focusOffset));
    const position = focus.clone().add(new T.Vector3(...spec.cameraOffset));
    presetViews[key] = { focus, position, fov: spec.fov };
  }

  let activePreset = 'coffee_bed';
  let prevOpacity = 0;
  const currentFocus = presetViews.coffee_bed.focus.clone();
  const currentPos = presetViews.coffee_bed.position.clone();
  let currentFov = presetViews.coffee_bed.fov;
  camera.position.copy(currentPos);
  camera.lookAt(currentFocus);

  const opacity = uniform(0);
  const anchorLeft = uniform(anchor === 'top-left' ? margin : 1 - margin - width);
  const size = new T.Vector2();

  function setAnchor(next) {
    anchorLeft.value = next === 'top-left' ? margin : 1 - margin - width;
  }

  function applyPreset(preset, blend = 1) {
    const key = Object.hasOwn(presetViews, preset) ? preset : 'coffee_bed';
    activePreset = key;
    const goal = presetViews[key];
    const k = Math.max(0, Math.min(1, blend));
    currentFocus.lerp(goal.focus, k);
    currentPos.lerp(goal.position, k);
    currentFov = currentFov + (goal.fov - currentFov) * k;
    camera.position.copy(currentPos);
    camera.lookAt(currentFocus);
    if (Math.abs(camera.fov - currentFov) > 1e-4) {
      camera.fov = currentFov;
      camera.updateProjectionMatrix();
    }
  }

  return {
    setAnchor,
    composite(main) {
      const extent = vec2(width, screenSize.x.div(screenSize.y).mul(width / aspect));
      const local = screenUV.sub(vec2(anchorLeft, top)).div(extent);
      const pixels = extent.mul(screenSize);
      const halfPx = pixels.mul(0.5);
      const radius = pixels.x.mul(0.036);
      const pPx = local.sub(0.5).mul(pixels);

      // Rounded-box SDF for the floating card.
      const q = pPx.abs().sub(halfPx).add(radius);
      const distance = q.max(0).length().add(q.x.max(q.y).min(0)).sub(radius);
      const coverage = float(1).sub(distance.smoothstep(-1.0, 0.5)).mul(opacity);

      // Layered ambient + tight contact drop shadow so the PiP clearly floats above the 3D backdrop.
      const qShadow = pPx.sub(vec2(0, pixels.x.mul(0.022))).abs().sub(halfPx).add(radius);
      const shadowDist = qShadow.max(0).length().add(qShadow.x.max(qShadow.y).min(0)).sub(radius);
      const ambientShadow = shadowDist.max(0).negate().div(pixels.x.mul(0.055)).exp().mul(0.46);
      const contactShadow = distance.max(0).negate().div(pixels.x.mul(0.013)).exp().mul(0.36);
      const shadowStrength = min(float(0.64), ambientShadow.add(contactShadow)).mul(opacity);
      const backdrop = main.rgb.mul(float(1).sub(shadowStrength));

      // Double-tone elevated studio frame: dark espresso outer rim -> crisp ivory bezel -> subtle dark inner seam.
      const outerStroke = pixels.x.mul(0.0045);
      const bezelEnd = pixels.x.mul(0.0165);
      const innerSeamEnd = pixels.x.mul(0.0205);
      const aa = float(1.1);

      const darkRim = vec3(0.045, 0.034, 0.026);
      const ivoryBezel = vec3(1.18, 1.12, 1.02);

      // Subtle optical edge vignette inside the lens so the closeup pops cleanly against the ivory bezel.
      const radial = local.sub(0.5).mul(vec2(1.0, 1.0)).length();
      const vignette = float(1).sub(radial.smoothstep(0.42, 0.78).mul(0.14));
      const picture = texture(target.texture, local.clamp(0, 1)).rgb.mul(vignette);

      const innerMix = distance.smoothstep(innerSeamEnd.negate().sub(aa), innerSeamEnd.negate());
      const bezelMix = distance.smoothstep(bezelEnd.negate().sub(aa), bezelEnd.negate());
      const outerMix = distance.smoothstep(outerStroke.negate().sub(aa), outerStroke.negate());

      let framed = mix(picture, darkRim, innerMix);
      framed = mix(framed, ivoryBezel, bezelMix);
      framed = mix(framed, darkRim, outerMix);

      return vec4(mix(backdrop, framed, coverage), main.a);
    },
    render(spec = 0) {
      const weight = typeof spec === 'number' ? spec : (spec?.opacity ?? 0);
      const preset = typeof spec === 'object' && spec?.preset ? spec.preset : 'coffee_bed';
      if (typeof spec === 'object' && spec?.anchor) setAnchor(spec.anchor);

      const clamped = Math.max(0, Math.min(1, Number.isFinite(weight) ? weight : 0));
      const wasHidden = prevOpacity <= 0;
      prevOpacity = clamped;
      opacity.value = clamped;
      if (clamped <= 0) return false;

      // Snap cleanly when opening from hidden; glide smoothly if switching presets live.
      applyPreset(preset, wasHidden ? 1 : 0.22);

      renderer.getDrawingBufferSize(size);
      const w = Math.max(1, Math.round(size.x * width));
      target.setSize(w, Math.max(1, Math.round(w / aspect)));
      const previous = renderer.getRenderTarget();
      renderer.setRenderTarget(target);
      try { renderer.render(scene, camera); }
      finally { renderer.setRenderTarget(previous); }
      return true;
    },
    dispose() { target.dispose(); },
  };
}
