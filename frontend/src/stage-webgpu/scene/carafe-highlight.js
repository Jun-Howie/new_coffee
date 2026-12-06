import {
  float, ivec2, mix, normalView, pass, perspectiveDepthToViewZ, positionView, positionViewDirection, positionWorld,
  screenSize, textureLoad, uniform, uv, vec2, vec3, vec4,
} from 'three/tsl';

const holdStart = 1300, restoreStart = holdStart + 680, end = restoreStart + 500;

function ramp(ms, from, to) {
  const t = Math.min(1, Math.max(0, (ms - from) / (to - from)));
  return t * t * t * (t * (6 * t - 15) + 10);
}

// The highlight has its own clock. During the hold a paused lesson only needs
// to wake for the start of the fade.
export function sampleHighlight(ms) {
  const travel = Math.min(1, Math.max(0, (ms - 100) / 1140));
  const exposure = ramp(ms, 0, 380) * (1 - ramp(ms, restoreStart, end));
  return {
    // Interpolating in exposure stops keeps the last part of the dim smooth.
    dim: (1 - Math.pow(.15, exposure)) / .85,
    sweep: -.075 + 1.30 * (.55 * travel + .45 * ramp(ms, 100, 1240)),
    glint: ramp(ms, 100, 410) * (1 - ramp(ms, 970, 1280)),
    rim: ramp(ms, 620, holdStart) * (1 - ramp(ms, restoreStart + 40, end - 40)),
    nextFrameMs: ms >= end ? Infinity : ms >= holdStart && ms < restoreStart ? restoreStart - ms : 0,
  };
}

// The proxy pass stores coverage, the sweep coordinate, depth and the surface's
// response to a strip light. All meshes of a utensil share one local sweep plane.
function createMask(T, camera, distance, pixel, sweep) {
  const scene = new T.Scene();
  scene.background = new T.Color(0);
  const material = new T.MeshBasicNodeMaterial();
  const worldToTarget = uniform(new T.Matrix4());
  const axis = new T.Vector3(.34, 1, -.18);
  const local = new T.Matrix4(), point = new T.Vector3();
  const surfaces = [];
  const planeMin = uniform(0), planeSpan = uniform(1);
  let target;
  function setTarget(next) {
    if (target === next) return;
    target = next;
    scene.clear();
    surfaces.length = 0;
    let min = Infinity, max = -Infinity;
    target.updateWorldMatrix(true, true);
    worldToTarget.value.copy(target.matrixWorld).invert();
    target.traverse(source => {
      if (!source.isMesh) return;
      const geometry = source.geometry;
      if (!geometry.boundingBox) geometry.computeBoundingBox();
      const box = geometry.boundingBox;
      local.multiplyMatrices(worldToTarget.value, source.matrixWorld);
      for (let corner = 0; corner < 8; corner++) {
        point.set(corner & 1 ? box.max.x : box.min.x, corner & 2 ? box.max.y : box.min.y, corner & 4 ? box.max.z : box.min.z);
        const projection = point.applyMatrix4(local).dot(axis);
        min = Math.min(min, projection);
        max = Math.max(max, projection);
      }
      const proxy = new T.Mesh(geometry, material);
      proxy.matrixAutoUpdate = false;
      proxy.morphTargetInfluences = source.morphTargetInfluences;
      scene.add(proxy);
      surfaces.push({source, proxy});
    });
    planeMin.value = min;
    planeSpan.value = Math.max(.0001, max - min);
  }
  const plane = worldToTarget.mul(vec4(positionWorld, 1)).xyz.dot(vec3(axis.x, axis.y, axis.z))
    .sub(planeMin).div(planeSpan);
  const normal = normalView.normalize();
  const facing = normal.dot(positionViewDirection).abs().saturate();
  const reflection = positionViewDirection.negate().reflect(normal);
  const stripLight = reflection.dot(vec3(-.64, .28, .72).normalize()).saturate().pow(6);
  const response = facing.oneMinus().pow(1.7).mul(.66).add(stripLight.mul(.74)).add(.17).saturate();
  material.fragmentNode = vec4(1, plane.add(.3), positionView.z.negate(), response);
  const maskPass = pass(scene, camera);
  const mask = maskPass.getTextureNode();
  const coord = uv();
  const tolerance = distance.mul(.001).max(.003);
  function visible(sample) {
    const front = sample.b.div(sample.r.max(.0001));
    return sample.r.mul(front.lessThanEqual(distance.add(tolerance)));
  }
  const center = mask.sample(coord);
  const inside = visible(center);
  let low = float(1), high = float(0), planeSum = center.g, coverage = center.r;
  for (const [x, y] of [[1, 0], [-1, 0], [0, 1], [0, -1], [.707, .707], [-.707, .707], [.707, -.707], [-.707, -.707]]) {
    const offset = vec2(x, y).mul(pixel.mul(1.15)).div(screenSize);
    const sample = mask.sample(coord.add(offset));
    low = low.min(sample.r);
    high = high.max(visible(sample));
    planeSum = planeSum.add(sample.g);
    coverage = coverage.add(sample.r);
  }
  const edge = inside.mul(low.oneMinus()).max(inside.oneMinus().mul(high));
  const edgePlane = planeSum.div(coverage.max(.0001)).sub(.3);
  // Give the outer half of the outline the local position of its covered
  // neighbors, so it catches the light just behind the moving reflection.
  const litEdge = edge.mul(sweep.sub(edgePlane).smoothstep(-.045, .14));
  const travel = center.g.div(center.r.max(.0001)).sub(.3).sub(sweep);
  const pearl = travel.div(.013).pow2().negate().exp();
  const feather = travel.add(.026).div(.052).pow2().negate().exp();
  const reflectedLight = vec3(1.45, 1.15, .76).mul(pearl)
    .add(vec3(.55, .36, .19).mul(feather)).mul(center.a).mul(inside);
  return {
    inside, litEdge, reflectedLight, setTarget,
    sync() {
      target.updateWorldMatrix(true, true);
      worldToTarget.value.copy(target.matrixWorld).invert();
      for (const {source, proxy} of surfaces) {
        proxy.geometry = source.geometry;
        proxy.matrix.copy(source.matrixWorld);
        proxy.matrixWorldNeedsUpdate = true;
        proxy.visible = true;
        for (let parent = source; parent; parent = parent.parent) {
          if (!parent.visible) { proxy.visible = false; break; }
        }
      }
    },
    dispose() { maskPass.dispose(); material.dispose(); scene.clear(); },
  };
}

export function createUtensilHighlight(T, renderer, camera, sceneDepth, beauty) {
  const pipeline = new T.RenderPipeline(renderer);
  const pixel = uniform(1), sweep = uniform(0), dim = uniform(0), rim = uniform(0), glint = uniform(0);
  const depthPixel = ivec2(uv().mul(screenSize).clamp(0, screenSize.sub(1)));
  const distance = perspectiveDepthToViewZ(textureLoad(sceneDepth.value, depthPixel, 0).r, camera.near, camera.far).negate();
  const warmth = vec3(1.8, .71, .15);
  let mask;
  function ensureMask() {
    if (mask) return mask;
    mask = createMask(T, camera, distance, pixel, sweep);
    const gray = beauty.rgb.dot(vec3(.2126, .7152, .0722));
    const dimmed = mix(mix(vec3(gray), beauty.rgb, .70).mul(.15), beauty.rgb, mask.inside);
    let color = mix(beauty.rgb, dimmed, dim);
    color = mix(color, warmth, mask.litEdge.mul(rim).mul(.95)).add(mask.reflectedLight.mul(glint));
    pipeline.outputNode = vec4(color, beauty.a);
    pipeline.needsUpdate = true;
    return mask;
  }
  const queue = [];
  let start;
  return {
    play(target, {selection = false} = {}) {
      // A quickly browsed picker needs only its latest pending choice. Direct
      // highlight calls and explicit replays keep their original FIFO order.
      const last = queue.at(-1);
      if (selection && last?.selection && (queue.length > 1 || start === undefined)) last.target = target;
      else queue.push({target, selection});
    },
    render(time, basePipeline) {
      let nextFrameMs = Infinity;
      if (queue.length) {
        start ??= time;
        const state = sampleHighlight(time - start);
        nextFrameMs = state.nextFrameMs;
        dim.value = state.dim;
        sweep.value = state.sweep;
        glint.value = state.glint;
        rim.value = state.rim;
        if (nextFrameMs === Infinity) {
          queue.shift();
          start = undefined;
          if (queue.length) nextFrameMs = 0;
        }
      }
      const target = queue[0]?.target;
      if (!target) {
        basePipeline.render();
        return Infinity;
      }
      const activeMask = ensureMask();
      activeMask.setTarget(target);
      pixel.value = renderer.getPixelRatio();
      activeMask.sync();
      pipeline.render();
      return nextFrameMs;
    },
    dispose() {
      pipeline.dispose();
      mask?.dispose();
      queue.length = 0;
    },
  };
}
